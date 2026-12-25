/**
 * Codex session compaction tests (#1751, P4A).
 *
 * Uses a real `CodexHarness` / `createCodexSession` against `FakeAppServer` to verify:
 * 1. Calls `thread/compact/start` for `mainThreadId`, ignores `contextCompaction` on foreign/subagent
 *    threads, completes on main-thread `item/completed` `contextCompaction` without summary text.
 * 2. Accepts deprecated `thread/compacted` on the main thread (ignoring foreign threads).
 * 3. Foreign `contextCompaction` without main completion times out as `not_confirmed`.
 * 4. Refuses while a Codex approval is held (`prompt_up`) or `UsageStore` reports
 *    `ordinaryUsageAllowed: false` (`limit_wait`) without sending `thread/compact/start`.
 * 5. App-server RPC rejection settles as `{ outcome: 'failed', code: 'rejected' }`.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type CompactResultMessage,
  type ContextUsage,
  type ProtocolMessage,
  type UUID,
  generateId,
} from '@remi/shared';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { createCompactEventHandlers } from '../../../src/cli/handlers/compact-events.ts';
import { promptUpDeps } from '../../../src/cli/handlers/prompt-up.ts';
import { createCodexSession } from '../../../src/harness/codex/codex-session.ts';
import type { HarnessSession } from '../../../src/harness/types.ts';
import { UsageStore } from '../../../src/profiles/usage-store.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import {
  commandApprovalRequest,
  itemCompletedFrame,
  threadStartedFrame,
} from '../../helpers/codex-threads.ts';
import { FakeAppServer } from '../../helpers/fake-app-server.ts';

const FAKE_CODEX = `#!/bin/sh
d="$FAKE_CODEX_DIR"
i=0
while [ ! -e "$d/release" ] && [ $i -lt 600 ]; do
  sleep 0.1
  i=$((i + 1))
done
`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(cond: () => boolean, what: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('Codex session compaction (#1751)', () => {
  let tmpDir: string;
  let workDir: string;
  let fakeDir: string;
  let originalPath: string | undefined;
  let servers: FakeAppServer[];
  let launched: HarnessSession[];
  let registries: SessionRegistry[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-codex-compact-')));
    workDir = path.join(tmpDir, 'work');
    fakeDir = path.join(tmpDir, 'fake');
    fs.mkdirSync(workDir);
    fs.mkdirSync(fakeDir);
    fs.mkdirSync(path.join(tmpDir, 'bin'));
    fs.writeFileSync(path.join(tmpDir, 'bin', 'codex'), FAKE_CODEX);
    fs.chmodSync(path.join(tmpDir, 'bin', 'codex'), 0o755);
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${path.join(tmpDir, 'bin')}:/usr/bin:/bin`;
    process.env['FAKE_CODEX_DIR'] = fakeDir;
    servers = [];
    launched = [];
    registries = [];
  });

  afterEach(async () => {
    fs.writeFileSync(path.join(fakeDir, 'release'), '');
    for (const session of launched) {
      if (session.pty.isRunning) session.pty.signal('SIGKILL');
      session.dispose();
    }
    for (const server of servers) await server.stop();
    for (const registry of registries) await registry.shutdown();
    process.env['PATH'] = originalPath ?? '/usr/bin:/bin';
    Reflect.deleteProperty(process.env, 'FAKE_CODEX_DIR');
    await until(
      () => launched.every((session) => !session.pty.isRunning),
      'fake codex exit',
      10000,
    );
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function bootCodex(
    opts: {
      compactTimeoutMs?: number;
      rejectCompactRpc?: boolean;
      limitWait?: boolean;
    } = {},
  ) {
    const mainThreadId = '019a0000-0000-7000-8000-000000000001';
    const compactCalls: unknown[] = [];
    const contextReports: Array<ContextUsage | undefined> = [];
    const logs: string[] = [];

    const server = FakeAppServer.start();
    servers.push(server);
    server.onRequest('thread/compact/start', (params) => {
      compactCalls.push(params);
      if (opts.rejectCompactRpc) {
        throw { code: -32000, message: 'compaction rejected' };
      }
      return {};
    });

    const sessionId = generateId();
    const connId = generateId();
    const registry = new SessionRegistry();
    registries.push(registry);
    const sessionStore = new SessionStore(path.join(tmpDir, `sessions-${servers.length}.json`));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveSessionsRegistry = new SessionRegistryFile(
      path.join(tmpDir, `live-${servers.length}.json`),
    );
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onStatusChange: (status) => {
          registry.updateStatus(sessionId, status);
        },
        onQuestion: (question) => {
          registry.addQuestion(sessionId, question, question.source ?? 'unknown');
        },
      },
    );

    const session = createCodexSession(
      {
        sessionRegistry: registry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        currentPort: () => 19991,
        wsPort: () => 19991,
        cleanup: () => new Promise<void>(() => {}),
        env: () => ({ CODEX_HOME: server.codexHome }),
        legacyWriters: () => [],
        onContextUsage: (_, usage) => contextReports.push(usage),
        remiVersion: '0.9.2-test',
        onQuestionResolved: () => {},
        log: (m) => logs.push(m),
        appServer: { backoff: { initialMs: 10, maxMs: 40 } },
        tracker: { retryMs: 40, ambiguityMs: 100 },
        compactTimeoutMs: opts.compactTimeoutMs ?? 5000,
      },
      {
        sessionId,
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: false,
        reservedRows: 0,
        messageApi,
        sendAndRecord: () => {},
        sendMessage: () => {},
      },
    );
    launched.push(session);
    // Normalized once, as cli.ts does (A3a): the registry and the handler share one runtime.
    const registered = normalizeHarnessSession(session);
    registry.registerSession(sessionId, workDir, registered, messageApi);
    registry.attachConnection(sessionId, connId);
    await session.start();
    await until(() => server.clientIds().length === 1, 'app-server client connect');
    server.emit(
      threadStartedFrame('tui', { id: mainThreadId, cwd: workDir, createdAtSec: nowSec() }),
      {
        broadcast: true,
      },
    );
    server.createRollout(mainThreadId);
    await until(() => logs.some((l) => l.includes('attached to thread')), 'Codex thread attach');
    server.emit(
      {
        method: 'thread/status/changed',
        params: { threadId: mainThreadId, status: { type: 'idle' } },
      },
      { broadcast: true },
    );
    await until(
      () =>
        bindingStore.getIdentity(sessionId)?.harnessSessionId === mainThreadId &&
        registry.getSession(sessionId)?.currentStatus === 'idle',
      'Codex main thread attached and idle',
      8000,
    );

    const usageDir = path.join(tmpDir, `usage-${servers.length}`);
    fs.mkdirSync(usageDir, { recursive: true });
    const usageStore = new UsageStore(usageDir);
    if (opts.limitWait) {
      const gen = usageStore.read('default').codexGeneration;
      usageStore.mergeCodexRead(
        'default',
        gen,
        Date.now(),
        undefined,
        { ordinaryUsageAllowed: { value: false, observedAt: Date.now() } },
        () => true,
      );
    }

    const sent: Array<{ connectionId: UUID; message: ProtocolMessage }> = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: (id) => (id === sessionId ? registered : undefined),
      ...promptUpDeps(
        (id) => (id === sessionId ? session.decisions : undefined),
        () => undefined,
      ),
      isLimitWait: () => {
        const obs = usageStore.readForProfile('default', {}).codex.observation;
        return (
          obs?.ordinaryUsageAllowed?.value === false || obs?.rateLimitReachedType?.value != null
        );
      },
      send: (connectionId, message) => sent.push({ connectionId, message }),
    });

    return {
      server,
      session,
      registry,
      sessionId,
      connId,
      mainThreadId,
      compactCalls,
      contextReports,
      sent,
      handlers,
    };
  }

  test('Codex 0.179 reports latest context, clears invalid windows and ignores foreign threads', async () => {
    const { server, session, mainThreadId, contextReports } = await bootCodex();
    // rust-v0.179.0: v2/ThreadTokenUsageUpdatedNotification and v2/ThreadTokenUsage.
    const emit = (threadId: string, totalTokens: number, modelContextWindow: number | null) => {
      const count = (totalTokens: number) => ({
        totalTokens,
        inputTokens: totalTokens,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      });
      server.emit(
        {
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId: 'fixture-turn',
            tokenUsage: { total: count(950_000), last: count(totalTokens), modelContextWindow },
          },
        },
        { broadcast: true },
      );
    };
    emit('foreign-thread', 10, 100);
    emit(mainThreadId, 38_200, 100_000);
    await until(() => contextReports.at(-1)?.usedTokens === 38_200, 'bound context report');
    expect(contextReports.filter(Boolean)).toHaveLength(1);
    emit(mainThreadId, 12_200, 100_000);
    await until(
      () => contextReports.at(-1)?.usedTokens === 12_200,
      'lower context after compaction',
    );
    emit(mainThreadId, 12_200, null);
    await until(() => contextReports.at(-1) === undefined, 'invalid context cleared');
    emit(mainThreadId, 9000, 100_000);
    await until(() => contextReports.at(-1)?.usedTokens === 9000, 'restored report');
    session.dispose();
    expect(contextReports.at(-1)).toBeUndefined();
  });

  test('reads descending Codex items with a bound final answer and cancels the in-flight RPC', async () => {
    const { server, session, mainThreadId, compactCalls } = await bootCodex({ limitWait: true });
    const read = session.readBrief;
    if (!read) throw new Error('Codex brief reader missing');
    const queries: unknown[] = [];
    const user = (id: string, text: string) => ({
      item: {
        type: 'userMessage',
        id,
        content: [
          { type: 'text', text },
          { type: 'image', url: 'ignored' },
        ],
      },
    });
    server.onRequest('thread/items/list', (request) => {
      const { sortDirection } = request as { sortDirection?: string };
      if (sortDirection !== 'desc') return { data: [], nextCursor: null };
      queries.push(request);
      return {
        nextCursor: 'unneeded-page',
        data: [
          user('user-3', 'Newest'),
          {
            item: {
              type: 'agentMessage',
              id: 'commentary',
              phase: 'commentary',
              text: 'Skip commentary',
            },
          },
          { item: { type: 'agentMessage', id: 'unknown', text: 'Skip unclassified' } },
          user('user-2', 'Middle'),
          {
            item: {
              type: 'agentMessage',
              id: 'final',
              phase: 'final_answer',
              text: 'Final answer',
            },
          },
          user('user-1', 'Oldest'),
        ],
      };
    });
    expect(await read(mainThreadId, AbortSignal.timeout(1000))).toEqual({
      users: ['Oldest', 'Middle', 'Newest'],
      final: 'Final answer',
      truncated: false,
    });
    expect(queries).toEqual([{ threadId: mainThreadId, limit: 50, sortDirection: 'desc' }]);
    expect(compactCalls).toEqual([]);
    server.onRequest('thread/items/list', () => new Promise(() => {}));
    const stop = new AbortController();
    const pending = read(mainThreadId, stop.signal);
    stop.abort();
    expect(await pending).toMatchObject({ users: [], truncated: true });
  });

  test('calls thread/compact/start, ignores subagent/foreign contextCompaction, completes on mainThreadId without summary', async () => {
    const { server, sessionId, connId, mainThreadId, compactCalls, sent, handlers } =
      await bootCodex();
    const subagentThreadId = '019a0000-0000-7000-8000-000000000099';
    const foreignThreadId = '019a0000-0000-7000-8000-000000000088';

    // Register a subagent thread so tracker knows its role is 'subagent'.
    server.emit(
      {
        method: 'thread/started',
        params: {
          thread: {
            id: subagentThreadId,
            cwd: workDir,
            createdAt: nowSec(),
            updatedAt: nowSec(),
            status: { type: 'idle' },
            source: { subAgent: { thread_spawn: { parent_thread_id: mainThreadId, depth: 1 } } },
          },
        },
      },
      { broadcast: true },
    );
    await sleep(30);

    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');
    expect(compactCalls[0]).toEqual({ threadId: mainThreadId });
    if (process.env['REMI_SESSION_ACTIONS_ARTIFACTS'])
      fs.appendFileSync(
        path.join(process.env['REMI_SESSION_ACTIONS_ARTIFACTS'], 'daemon-ledger.txt'),
        'Codex: one thread/compact/start RPC on the fixture main thread; no model turn\n',
      );

    // Subagent and foreign contextCompaction events must be ignored.
    server.emit(
      itemCompletedFrame(subagentThreadId, {
        id: 'item-sub',
        type: 'contextCompaction',
        summary: 'should not leak',
      }),
      { broadcast: true },
    );
    server.emit(
      itemCompletedFrame(foreignThreadId, {
        id: 'item-foreign',
        type: 'contextCompaction',
        summary: 'should not leak',
      }),
      { broadcast: true },
    );
    await sleep(80);
    expect(sent).toHaveLength(0);

    server.emit(
      itemCompletedFrame(
        mainThreadId,
        {
          id: 'stale-item',
          type: 'contextCompaction',
        },
        { completedAtMs: Date.now() - 60_000 },
      ),
      { broadcast: true },
    );
    await sleep(40);
    expect(sent).toHaveLength(0);

    // Main-thread contextCompaction completes the request without exposing summary.
    server.emit(
      itemCompletedFrame(
        mainThreadId,
        {
          id: 'item-main',
          type: 'contextCompaction',
          summary: 'internal codex summary',
        },
        { completedAtMs: Date.now() },
      ),
      { broadcast: true },
    );
    await pending;

    expect(sent).toHaveLength(1);
    const reply = sent[0]?.message as CompactResultMessage;
    expect(reply).toMatchObject({
      type: 'compact_result',
      requestId: reqId,
      sessionId,
      outcome: 'completed',
    });
    expect(reply.summary).toBeUndefined();
  }, 15000);

  test('completes on deprecated thread/compacted for mainThreadId only', async () => {
    const { server, sessionId, connId, mainThreadId, compactCalls, sent, handlers } =
      await bootCodex();
    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');

    server.emit(
      {
        method: 'thread/compacted',
        params: { threadId: '019a0000-0000-7000-8000-000000000077' },
      },
      { broadcast: true },
    );
    await sleep(60);
    expect(sent).toHaveLength(0);

    server.emit(
      {
        method: 'thread/compacted',
        params: { threadId: mainThreadId },
      },
      { broadcast: true },
    );
    await pending;
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'completed',
    });
  }, 15000);

  test('foreign contextCompaction without main completion times out as not_confirmed', async () => {
    const { server, sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      compactTimeoutMs: 250,
    });
    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');

    server.emit(
      itemCompletedFrame('019a0000-0000-7000-8000-000000000066', {
        id: 'item-foreign',
        type: 'contextCompaction',
      }),
      { broadcast: true },
    );
    await pending;
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'not_confirmed',
      reason: 'No compaction completion was confirmed within 60 seconds; the outcome is unknown.',
    });
  }, 15000);

  test('a stale completion cannot unlock compaction after its outcome becomes unknown', async () => {
    const { server, sessionId, connId, mainThreadId, compactCalls, sent, handlers } =
      await bootCodex({ compactTimeoutMs: 120 });
    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent.at(-1)?.message).toMatchObject({ outcome: 'not_confirmed' });
    const emit = (id: string, completedAtMs: number) =>
      server.emit(
        itemCompletedFrame(mainThreadId, { id, type: 'contextCompaction' }, { completedAtMs }),
        { broadcast: true },
      );
    emit('stale-after-timeout', Date.now() - 60_000);
    await sleep(50);
    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent.at(-1)?.message).toMatchObject({ outcome: 'refused', code: 'already_running' });
    expect(compactCalls).toHaveLength(1);

    emit('current-after-timeout', Date.now());
    await sleep(50);
    const pending = handlers.onCompactRequest(connId, sessionId, generateId());
    await until(() => compactCalls.length === 2, 'the confirmed thread can compact again');
    emit('next-compaction', Date.now());
    await pending;
    expect(sent.at(-1)?.message).toMatchObject({ outcome: 'completed' });
  }, 15_000);

  test('refuses prompt_up while a Codex approval is held and never calls thread/compact/start', async () => {
    const { server, registry, sessionId, connId, mainThreadId, compactCalls, sent, handlers } =
      await bootCodex();

    // Send a main-thread command execution approval request from app-server.
    server.request(commandApprovalRequest(mainThreadId, 'ls -la'), mainThreadId);
    await until(
      () => (registry.getSession(sessionId)?.currentQuestions.size ?? 0) > 0,
      'Codex main approval held',
    );

    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]?.message).toMatchObject({
      outcome: 'refused',
      code: 'prompt_up',
    });
    expect(compactCalls).toHaveLength(0);
  }, 15000);

  test('refuses limit_wait when UsageStore has ordinaryUsageAllowed false', async () => {
    const { sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      limitWait: true,
    });
    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]?.message).toMatchObject({
      outcome: 'refused',
      code: 'limit_wait',
    });
    expect(compactCalls).toHaveLength(0);
  }, 15000);

  test('app-server RPC rejection settles as failed/rejected', async () => {
    const { sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      rejectCompactRpc: true,
    });
    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(compactCalls).toHaveLength(1);
    expect(sent[0]?.message).toMatchObject({
      outcome: 'failed',
      code: 'rejected',
    });
  }, 15000);

  test('settles promptly as failed/unavailable on dispose() while compaction is in flight', async () => {
    const { session, sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      compactTimeoutMs: 60_000,
    });
    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');

    const t0 = performance.now();
    session.dispose();
    await pending;
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'failed',
      code: 'unavailable',
    });
  }, 15000);

  test('settles promptly as failed/unavailable on PTY exit while compaction is in flight', async () => {
    const { session, sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      compactTimeoutMs: 60_000,
    });
    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');

    const t0 = performance.now();
    session.pty.signal('SIGKILL');
    await pending;
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'failed',
      code: 'unavailable',
    });
  }, 15000);

  test('settles promptly as failed/unavailable on Codex thread rotation while compaction is in flight', async () => {
    const { server, sessionId, connId, compactCalls, sent, handlers } = await bootCodex({
      compactTimeoutMs: 60_000,
    });
    const reqId = generateId();
    const pending = handlers.onCompactRequest(connId, sessionId, reqId);
    await until(() => compactCalls.length === 1, 'thread/compact/start RPC');

    const rotatedThreadId = '019a0000-0000-7000-8000-000000000055';
    const t0 = performance.now();
    server.emit(
      threadStartedFrame('tui', { id: rotatedThreadId, cwd: workDir, createdAtSec: nowSec() }),
      { broadcast: true },
    );
    server.createRollout(rotatedThreadId);
    await pending;
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'failed',
      code: 'unavailable',
    });
  }, 15000);

  test('app-server disconnect during in-flight thread/compact/start is unconfirmed', async () => {
    const { server, sessionId, connId, sent, handlers } = await bootCodex({
      compactTimeoutMs: 60_000,
    });
    // Hold thread/compact/start open and stop the server to trigger disconnect error.
    server.onRequest('thread/compact/start', async () => {
      await server.stop();
      return new Promise(() => {});
    });
    const reqId = generateId();
    await handlers.onCompactRequest(connId, sessionId, reqId);
    expect(sent[0]?.message).toMatchObject({
      requestId: reqId,
      outcome: 'not_confirmed',
    });
  }, 15000);
});
