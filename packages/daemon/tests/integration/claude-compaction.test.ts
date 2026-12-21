/**
 * End-to-end Claude compaction integration test (#1751, P4A).
 *
 * Uses a real `createClaudeSession` + real PTY running a fake `claude` executable recording stdin +
 * live `HookServer` + real `WebSocketAdapter` with two attached clients to verify:
 * 1. `compact_request` types `/compact` (+ single-line instructions) only when idle,
 * 2. completes on live HTTP `PostCompact` with `summary` delivered ONLY to the requesting socket
 *    (second attached client receives nothing, replay buffer has no `compact_result`),
 * 3. expires as `not_confirmed` with the session still alive and no Esc typed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type CompactResultMessage,
  type ProtocolMessage,
  type UUID,
  createCompactRequest,
  createHello,
  deserialize,
  generateId,
  serialize,
} from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { createCompactEventHandlers } from '../../src/cli/handlers/compact-events.ts';
import { promptUpDeps } from '../../src/cli/handlers/prompt-up.ts';
import { createClaudeSession } from '../../src/harness/claude-session.ts';
import type { HarnessSession, RegisteredHarnessSession } from '../../src/harness/types.ts';
import { ForeignSessionEscalator, HookServer } from '../../src/hooks/index.ts';
import { SubagentAlerter } from '../../src/permission-relay/index.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(15);
  }
}

describe('Claude session compaction integration (#1751)', () => {
  let tmpDir: string;
  let workDir: string;
  let stdinLogPath: string;
  let originalPath: string | undefined;
  let hookServer: HookServer;
  let hookPort: number;
  let wsPort: number;
  let adapter: WebSocketAdapter;
  let registry: SessionRegistry;
  let session: HarnessSession | undefined;
  let sockets: WebSocket[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-claude-compact-')));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir);
    stdinLogPath = path.join(tmpDir, 'claude-stdin.log');
    fs.writeFileSync(stdinLogPath, '');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir);
    const fakeClaude = path.join(binDir, 'claude');
    fs.writeFileSync(fakeClaude, `#!/bin/sh\ncat >> "${stdinLogPath}"\n`, { mode: 0o755 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:/usr/bin:/bin`;
    sockets = [];
  });

  afterEach(async () => {
    for (const ws of sockets) ws.close();
    if (session?.pty.isRunning) session.pty.signal('SIGKILL');
    session?.dispose();
    if (session) {
      await waitFor(() => !session?.pty.isRunning, 'fake claude PTY exit', 5000);
    }
    session = undefined;
    await adapter?.stop();
    hookServer?.stop();
    await registry?.shutdown();
    process.env['PATH'] = originalPath ?? '/usr/bin:/bin';
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function bootRig(compactTimeoutMs = 5000) {
    hookPort = await reserveRange(1, 50, '127.0.0.1');
    wsPort = await reserveRange(1, 50, '127.0.0.1');
    hookServer = new HookServer({ port: hookPort });
    hookServer.start();

    registry = new SessionRegistry();
    const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveSessionsRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
    const sessionId = generateId();
    const replayLog: ProtocolMessage[] = [];
    const messageApi = new MessageAPI({ sessionId }, {});
    const harnessSessions = new Map<UUID, RegisteredHarnessSession>();
    const admitsBySession = new Map<UUID, (input: never) => boolean>();

    session = await createClaudeSession(
      {
        sessionRegistry: registry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        transcriptDiscovery: new TranscriptDiscovery(),
        transcriptWatchers: new Map(),
        transcriptFallbackTimers: new Map(),
        subagentViews: new SubagentViewRegistry(),
        foreignSessionEscalator: new ForeignSessionEscalator({
          liveSessionsRegistry,
          bindingStore,
          deviceTokens: new Map(),
          pushConfig: () => ({ enabled: false, signalingUrl: '' }),
          currentPort: () => wsPort,
        }),
        subagentAlerts: {
          alerter: new SubagentAlerter([]),
          deliver: () => {},
        },
        onQuestionResolved: () => {},
        onHarnessDenied: () => {},
        pushTurnFailed: () => {},
        dismissTurnFailed: () => {},
        prompts: () => ({ hold_seconds: 90, daemon_hold_seconds: 600 }),
        hookServer: () => hookServer,
        currentPort: () => wsPort,
        wsPort: () => wsPort,
        cleanup: () => new Promise<void>(() => {}),
        observeLocalPtyOutput: () => {},
        sessionNotifiers: new Map(),
        compactTimeoutMs,
      },
      {
        sessionId,
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: false,
        reservedRows: 0,
        messageApi,
        sendAndRecord: (msg) => {
          replayLog.push(msg);
          adapter.broadcast(msg);
        },
        sendMessage: () => {},
      },
      admitsBySession as never,
    );

    // Normalized once, as cli.ts does (A3a): the map and the registry share one runtime.
    const registered = normalizeHarnessSession(session);
    harnessSessions.set(sessionId, registered);
    registry.registerSession(sessionId, workDir, registered, messageApi);
    registry.updateStatus(sessionId, 'idle');
    await session.start();

    const claudeId = bindingStore.get(sessionId)?.claudeSessionId;
    if (!claudeId) throw new Error('expected pre-assigned claudeSessionId');

    const compactHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: (id) => harnessSessions.get(id),
      ...promptUpDeps(
        (id) => harnessSessions.get(id)?.decisions,
        (id) => harnessSessions.get(id)?.decisions.screen,
      ),
      send: (connectionId, msg) => adapter.sendRaw(connectionId, msg),
    });

    let attachedCount = 0;
    adapter = new WebSocketAdapter(
      { port: wsPort, host: '127.0.0.1' },
      {
        onConnect: (connectionId) => {
          registry.attachConnection(sessionId, connectionId);
          attachedCount += 1;
        },
        onCompactRequest: compactHandlers.onCompactRequest,
      },
    );
    await adapter.start();

    const connectClient = async () => {
      const targetAttached = attachedCount + 1;
      const received: ProtocolMessage[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = reject;
      });
      ws.onmessage = (e) => {
        const msg = deserialize(String(e.data));
        if (msg) received.push(msg);
      };
      ws.send(serialize(createHello(generateId(), '1.0.0')));
      await waitFor(
        () => attachedCount >= targetAttached && received.some((m) => m.type === 'ack'),
        'client attached',
      );
      return { ws, received };
    };

    return { sessionId, claudeId, replayLog, connectClient };
  }

  test('types /compact with single-line instructions, completes on PostCompact, and delivers ONLY to requester', async () => {
    const { sessionId, claudeId, replayLog, connectClient } = await bootRig(5000);
    const requester = await connectClient();
    const bystander = await connectClient();

    const req = createCompactRequest(sessionId, 'Focus on failing tests');
    requester.ws.send(serialize(req));

    await waitFor(
      () => fs.readFileSync(stdinLogPath, 'utf8').includes('/compact Focus on failing tests'),
      'fake claude stdin to receive /compact',
    );

    // Post documented PostCompact payload to live HookServer
    const resp = await fetch(`http://127.0.0.1:${hookPort}/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: claudeId,
        transcript_path: path.join(workDir, `${claudeId}.jsonl`),
        cwd: workDir,
        hook_event_name: 'PostCompact',
        permission_mode: 'default',
        trigger: 'manual',
        compact_summary: 'Summary kept for requester only.',
      }),
    });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({});

    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'requester compact_result',
    );

    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result).toMatchObject({
      requestId: req.id,
      sessionId,
      outcome: 'completed',
      summary: 'Summary kept for requester only.',
    });

    // Wait briefly to confirm bystander and replay buffer never receive compact_result.
    await sleep(100);
    expect(bystander.received.some((m) => m.type === 'compact_result')).toBe(false);
    expect(replayLog.some((m) => m.type === 'compact_result')).toBe(false);
  }, 20000);

  test('times out as not_confirmed with the session alive and no Esc typed', async () => {
    const { sessionId, connectClient } = await bootRig(250);
    const requester = await connectClient();

    const req = createCompactRequest(sessionId);
    requester.ws.send(serialize(req));

    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'not_confirmed timeout',
      5000,
    );

    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result).toMatchObject({
      requestId: req.id,
      sessionId,
      outcome: 'not_confirmed',
      reason: 'No compaction completion was confirmed within 60 seconds; the outcome is unknown.',
    });
    expect(session?.pty.isRunning).toBe(true);
    const typed = fs.readFileSync(stdinLogPath, 'utf8');
    expect(typed).toContain('/compact');
    expect(typed).not.toContain('\x1b');
  }, 20000);

  test('bounds >32 KiB compact_summary and escapes unsafe control/bidi text', async () => {
    const { sessionId, claudeId, connectClient } = await bootRig(5000);
    const requester = await connectClient();

    const req = createCompactRequest(sessionId);
    requester.ws.send(serialize(req));
    await waitFor(
      () => fs.readFileSync(stdinLogPath, 'utf8').includes('/compact'),
      'fake claude stdin to receive /compact',
    );

    const hugeUnsafe = `\x1b[31m\u202e${'X'.repeat(40 * 1024)}`;
    await fetch(`http://127.0.0.1:${hookPort}/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: claudeId,
        transcript_path: path.join(workDir, `${claudeId}.jsonl`),
        cwd: workDir,
        hook_event_name: 'PostCompact',
        permission_mode: 'default',
        trigger: 'manual',
        compact_summary: hugeUnsafe,
      }),
    });

    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'bounded summary result',
    );
    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result?.outcome).toBe('completed');
    expect(result?.summary).toBeDefined();
    expect(result?.summary?.length ?? 0).toBeLessThanOrEqual(32 * 1024);
    expect(result?.summary).toContain('\\u001B');
    expect(result?.summary).toContain('\\u202E');
    expect(result?.summary).not.toContain('\x1b');
    expect(result?.summary).not.toContain('\u202e');
  }, 20000);

  test('refuses turn_running on real ClaudeSession and writes zero bytes to PTY', async () => {
    const { sessionId, connectClient } = await bootRig(5000);
    registry.updateStatus(sessionId, 'thinking');
    const requester = await connectClient();

    const req = createCompactRequest(sessionId);
    requester.ws.send(serialize(req));

    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'turn_running refusal',
    );
    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result).toMatchObject({
      requestId: req.id,
      sessionId,
      outcome: 'refused',
      code: 'turn_running',
    });
    await sleep(60);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  }, 20000);

  test('settles promptly as failed/unavailable on dispose() while compaction is in flight', async () => {
    const { sessionId, connectClient } = await bootRig(60_000);
    const requester = await connectClient();

    const req = createCompactRequest(sessionId);
    requester.ws.send(serialize(req));
    await waitFor(
      () => fs.readFileSync(stdinLogPath, 'utf8').includes('/compact'),
      'fake claude stdin to receive /compact',
    );

    const t0 = performance.now();
    session?.dispose();
    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'dispose settlement',
    );
    expect(performance.now() - t0).toBeLessThan(2000);
    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result).toMatchObject({
      requestId: req.id,
      sessionId,
      outcome: 'failed',
      code: 'unavailable',
    });
  }, 20000);

  test('settles promptly as failed/unavailable on PTY exit while compaction is in flight', async () => {
    const { sessionId, connectClient } = await bootRig(60_000);
    const requester = await connectClient();

    const req = createCompactRequest(sessionId);
    requester.ws.send(serialize(req));
    await waitFor(
      () => fs.readFileSync(stdinLogPath, 'utf8').includes('/compact'),
      'fake claude stdin to receive /compact',
    );

    const t0 = performance.now();
    session?.pty.signal('SIGKILL');
    await waitFor(
      () => requester.received.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      'PTY exit settlement',
    );
    expect(performance.now() - t0).toBeLessThan(2000);
    const result = requester.received.find(
      (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
    );
    expect(result).toMatchObject({
      requestId: req.id,
      sessionId,
      outcome: 'failed',
      code: 'unavailable',
    });
  }, 20000);
});
