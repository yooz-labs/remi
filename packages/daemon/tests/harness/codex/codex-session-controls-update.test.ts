/**
 * Tests for Codex standalone mid-session `thread/settings/update` controls.
 *
 * Uses the real `codexSessionControls`, real `createCodexSession`, and real `FakeAppServer`
 * over a Unix domain socket (no mocks of business logic).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type SessionControls, generateId } from '@remi/shared';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { createCodexSession } from '../../../src/harness/codex/codex-session.ts';
import type { HarnessSession } from '../../../src/harness/types.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { threadStartedFrame } from '../../helpers/codex-threads.ts';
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
const nowSec = (): number => Math.floor(Date.now() / 1000);

async function until(cond: () => boolean, what: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

describe('Codex standalone mid-session controls update', () => {
  let tmpDir: string;
  let workDir: string;
  let fakeDir: string;
  let originalPath: string | undefined;
  let servers: FakeAppServer[];
  let launched: HarnessSession[];
  let registries: SessionRegistry[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p2-codex-controls-')));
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
    for (const s of launched) {
      if (s.pty.isRunning) s.pty.signal('SIGKILL');
      s.dispose();
    }
    for (const srv of servers) await srv.stop();
    for (const r of registries) await r.shutdown();
    if (originalPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
    else process.env['PATH'] = originalPath;
    Reflect.deleteProperty(process.env, 'FAKE_CODEX_DIR');
    await until(() => launched.every((s) => !s.pty.isRunning), 'fake codex exit', 8000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function bootCodexSession() {
    const server = FakeAppServer.start();
    servers.push(server);
    const threadId = '019a0000-0000-7000-8000-000000000011';
    const sessionId = generateId();
    const store = new SessionStore(path.join(tmpDir, `sessions-${sessionId.slice(0, 6)}.json`));
    let canUpdateAtBind: boolean | undefined;
    const sessionRef: { current?: ReturnType<typeof createCodexSession> } = {};
    const bindings = new SessionBindingStore(store, undefined, {
      beforeWrite: () => {},
      afterCommit: () => {},
      afterHarnessIdentityCommit: (sid) => {
        if (sid === sessionId) {
          canUpdateAtBind = sessionRef.current?.canUpdateSessionControls?.();
        }
      },
    });
    const registry = new SessionRegistry();
    registries.push(registry);
    const live = new SessionRegistryFile(path.join(tmpDir, `live-${sessionId.slice(0, 6)}.json`));
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onStatusChange: (status) => {
          registry.updateStatus(sessionId, status);
        },
      },
    );
    const reports: Array<SessionControls | undefined> = [];
    const logs: string[] = [];
    let capabilityRefreshes = 0;

    let currentModel = 'gpt-6.2-sol';
    let currentEffort = 'low';
    let customUpdateHandler:
      | ((params: Record<string, unknown>, clientId: number) => unknown)
      | undefined;

    server.onRequest('thread/settings/update', (params, clientId) => {
      const record = (params ?? {}) as Record<string, unknown>;
      if (customUpdateHandler) return customUpdateHandler(record, clientId);
      if (typeof record['model'] === 'string') currentModel = record['model'];
      if (typeof record['effort'] === 'string') currentEffort = record['effort'];
      server.emit(
        {
          method: 'thread/settings/updated',
          params: {
            threadId,
            threadSettings: {
              model: currentModel,
              effort: currentEffort,
              serviceTier: 'priority',
              approvalPolicy: 'on-request',
            },
          },
        },
        { broadcast: true },
      );
      return {};
    });

    const session = createCodexSession(
      {
        sessionRegistry: registry,
        sessionStore: store,
        bindingStore: bindings,
        liveSessionsRegistry: live,
        currentPort: () => 19831,
        wsPort: () => 19831,
        cleanup: () => new Promise<void>(() => {}),
        env: () => ({ CODEX_HOME: server.codexHome }),
        legacyWriters: () => [],
        remiVersion: '0.9.17-test',
        onQuestionResolved: () => {},
        onControlsChanged: (_sid, controls) => reports.push(controls),
        onControlsCapabilityChanged: () => {
          capabilityRefreshes += 1;
        },
        log: (m) => logs.push(m),
        appServer: { backoff: { initialMs: 10, maxMs: 40 } },
        tracker: { retryMs: 40, ambiguityMs: 100 },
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
    sessionRef.current = session;
    const registered = normalizeHarnessSession(session);
    registry.registerSession(sessionId, workDir, registered, messageApi);

    await session.start();
    await until(() => server.clientIds().length === 1, 'app-server connection');
    server.emit(threadStartedFrame('tui', { id: threadId, cwd: workDir, createdAtSec: nowSec() }), {
      broadcast: true,
    });
    server.createRollout(threadId);
    await until(() => logs.some((l) => l.includes('attached to thread')), 'Codex thread attach');
    server.emit(
      {
        method: 'thread/status/changed',
        params: { threadId, status: { type: 'idle' } },
      },
      { broadcast: true },
    );
    await until(
      () =>
        session.canUpdateSessionControls?.() === true &&
        registry.getSession(sessionId)?.currentStatus === 'idle',
      'main thread bound, ready, and idle',
    );
    return {
      server,
      threadId,
      session,
      reports,
      getCanUpdateAtBind: () => canUpdateAtBind,
      getCapabilityRefreshes: () => capabilityRefreshes,
      setUpdateHandler: (
        fn: ((params: Record<string, unknown>, clientId: number) => unknown) | undefined,
      ) => {
        customUpdateHandler = fn;
      },
    };
  }

  test('idle and active-turn thread/settings/update succeed, omit serviceTier, and serialize concurrent requests', async () => {
    const f = await bootCodexSession();
    // Initial binding already reports controls capability on the binding-change hello_ack without an extra refresh.
    expect(f.getCanUpdateAtBind()).toBe(true);
    expect(f.getCapabilityRefreshes()).toBe(0);

    // Idle update -> appliedOn: 'immediate'
    const idleResult = await f.session.updateSessionControls?.(
      { model: 'gpt-6-luna', effort: 'high' },
      () => true,
    );
    expect(idleResult).toEqual({
      outcome: 'accepted',
      appliedOn: 'immediate',
      controls: { model: { id: 'gpt-6-luna' }, effort: 'high' },
    });
    const updateCalls = f.server.received.filter(
      ({ frame }) => frame['method'] === 'thread/settings/update',
    );
    expect(updateCalls).toHaveLength(1);
    const params = updateCalls[0]?.frame['params'] as Record<string, unknown>;
    expect(params).toEqual({ threadId: f.threadId, model: 'gpt-6-luna', effort: 'high' });
    expect('serviceTier' in params).toBe(false);
    expect('approvalPolicy' in params).toBe(false);
    expect('sandboxPolicy' in params).toBe(false);

    await until(() => f.reports.at(-1)?.model.id === 'gpt-6-luna', 'thread/settings/updated');
    expect(f.reports.at(-1)).toEqual({ model: { id: 'gpt-6-luna' }, effort: 'high' });

    // Mark main thread active -> active-turn update returns appliedOn: 'next_turn' and serializes concurrent calls.
    f.server.emit(
      {
        method: 'thread/status/changed',
        params: { threadId: f.threadId, status: { type: 'active', activeFlags: [] } },
      },
      { broadcast: true },
    );
    await sleep(30);

    let releaseRpc!: () => void;
    const rpcHeld = new Promise<void>((resolve) => {
      releaseRpc = resolve;
    });
    f.setUpdateHandler(async (record) => {
      await rpcHeld;
      f.server.emit(
        {
          method: 'thread/settings/updated',
          params: {
            threadId: f.threadId,
            threadSettings: { model: record['model'], effort: record['effort'] },
          },
        },
        { broadcast: true },
      );
      return {};
    });

    const first = f.session.updateSessionControls?.(
      { model: 'gpt-6-sol', effort: 'medium' },
      () => true,
    );
    await sleep(25);
    const second = await f.session.updateSessionControls?.(
      { model: 'gpt-6.2-sol', effort: 'low' },
      () => true,
    );
    expect(second).toMatchObject({ outcome: 'refused', code: 'busy' });

    releaseRpc();
    expect(await first).toEqual({
      outcome: 'accepted',
      appliedOn: 'next_turn',
      controls: { model: { id: 'gpt-6-sol' }, effort: 'medium' },
    });
  });

  test('RPC error returns refused/rejected, commit refusal sends zero RPCs, and post-write drop returns uncertain with zero replay', async () => {
    const f = await bootCodexSession();

    // Commit refusal sends zero RPCs.
    const beforeCommitCount = f.server.received.filter(
      ({ frame }) => frame['method'] === 'thread/settings/update',
    ).length;
    const denied = await f.session.updateSessionControls?.(
      { model: 'gpt-6-luna', effort: 'high', commit: () => false },
      () => true,
    );
    expect(denied).toMatchObject({ outcome: 'refused', code: 'not_attached' });
    expect(
      f.server.received.filter(({ frame }) => frame['method'] === 'thread/settings/update'),
    ).toHaveLength(beforeCommitCount);

    // App-server JSON-RPC error -> refused / rejected.
    f.setUpdateHandler(() => {
      throw { code: -32602, message: 'invalid effort' };
    });
    const rejected = await f.session.updateSessionControls?.(
      { model: 'gpt-6-luna', effort: 'ultra' },
      () => true,
    );
    expect(rejected).toMatchObject({ outcome: 'refused', code: 'rejected' });

    // Post-write socket drop -> uncertain / failed, and NEVER replays on reconnect!
    const countBeforeDrop = f.server.received.filter(
      ({ frame }) => frame['method'] === 'thread/settings/update',
    ).length;
    f.setUpdateHandler(async (_record, clientId) => {
      f.server.dropClient(clientId);
      await new Promise(() => {});
    });
    const uncertain = await f.session.updateSessionControls?.(
      { model: 'gpt-6-sol', effort: 'high' },
      () => true,
    );
    expect(uncertain).toMatchObject({ outcome: 'uncertain', code: 'failed' });
    expect(f.session.canUpdateSessionControls?.()).toBe(false);

    // Even if client reconnects, no replay of thread/settings/update occurs.
    f.setUpdateHandler(undefined);
    await until(() => f.server.clientIds().length > 0, 'reconnect');
    await sleep(100);
    expect(
      f.server.received.filter(({ frame }) => frame['method'] === 'thread/settings/update'),
    ).toHaveLength(countBeforeDrop + 1);
  });

  test('sending { model, effort: null } passes effort: null to thread/settings/update and omits effort from controls', async () => {
    const f = await bootCodexSession();
    const res = await f.session.updateSessionControls?.(
      { model: 'gpt-6-luna', effort: null },
      () => true,
    );
    expect(res).toEqual({
      outcome: 'accepted',
      appliedOn: 'immediate',
      controls: { model: { id: 'gpt-6-luna' } },
    });
    const updateCalls = f.server.received.filter(
      ({ frame }) => frame['method'] === 'thread/settings/update',
    );
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.frame['params']).toEqual({
      threadId: f.threadId,
      model: 'gpt-6-luna',
      effort: null,
    });
  });
});
