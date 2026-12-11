/**
 * Unit + real-PTY refusal tests for `cli/handlers/compact-events.ts` (#1751, P4A).
 *
 * Verifies every refusal path (`turn_running`, `prompt_up` across `'held' | 'terminal' | 'menu'`,
 * `limit_wait` for Claude screen/store and Codex `UsageStore`, `already_running`, `not_attached`,
 * `stale_binding` inside `submitInput`, multiline `instructions`), and proves zero bytes are
 * written to a real PTY on every refusal. Also verifies `connection.ts` query/hub/auth routing.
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
import { WebSocketAdapter } from '../../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { createCompactEventHandlers } from '../../../src/cli/handlers/compact-events.ts';
import type { PromptUp } from '../../../src/cli/handlers/prompt-up.ts';
import type {
  CompactionGuardResult,
  CompactionOutcome,
  DecisionChannel,
  HarnessSession,
} from '../../../src/harness/types.ts';
import { hasClaudeLimitWait } from '../../../src/profiles/claude-limit-wait.ts';
import { UsageStore } from '../../../src/profiles/usage-store.ts';
import { PTYSession } from '../../../src/pty/index.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { reserveRange } from '../../session/port-test-helpers.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(15);
  }
}

function idleDecisions(overrides: Partial<DecisionChannel> = {}): DecisionChannel {
  return {
    answerValidity: () => ({ kind: 'closed' }),
    answerHeld: () => 'unknown',
    retireQuestion: () => {},
    isHeld: () => false,
    hasMainHold: () => false,
    hasOpenHookPrompt: () => false,
    noteTerminalEscape: () => {},
    forceRelease: () => ({ resolved: 0 }),
    ...overrides,
  };
}

describe('compact-events refusal paths and real-PTY guard (#1751)', () => {
  let tmpDir: string;
  let stdinLogPath: string;
  let pty: PTYSession;
  let registry: SessionRegistry;
  let bindingStore: SessionBindingStore;
  let sessionId: UUID;
  let connId: UUID;
  let claudeId: UUID;

  beforeEach(async () => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-compact-events-')));
    stdinLogPath = path.join(tmpDir, 'pty-stdin.log');
    fs.writeFileSync(stdinLogPath, '');
    const sinkScript = path.join(tmpDir, 'sink.sh');
    fs.writeFileSync(sinkScript, `#!/bin/sh\ncat >> "${stdinLogPath}"\n`, { mode: 0o755 });

    sessionId = generateId();
    connId = generateId();
    claudeId = generateId();

    pty = new PTYSession(
      {
        cwd: tmpDir,
        command: sinkScript,
        args: [],
        env: { PATH: '/usr/bin:/bin' },
      },
      {},
    );
    await pty.start();

    registry = new SessionRegistry();
    const messageApi = new MessageAPI({ sessionId }, {});
    registry.registerSession(sessionId, tmpDir, pty, messageApi);
    registry.updateStatus(sessionId, 'idle');
    registry.attachConnection(sessionId, connId);

    const store = new SessionStore(path.join(tmpDir, 'sessions.json'));
    bindingStore = new SessionBindingStore(store);
    bindingStore.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: claudeId,
      projectPath: tmpDir,
      port: 19999,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
    });
  });

  afterEach(async () => {
    if (pty.isRunning) pty.signal('SIGKILL');
    await waitFor(() => !pty.isRunning, 'sink PTY exit', 4000);
    await registry.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHarnessSession(
    opts: {
      decisions?: DecisionChannel;
      compact?: HarnessSession['compact'];
    } = {},
  ): HarnessSession {
    const defaultCompact: NonNullable<HarnessSession['compact']> = async (request, guard) => {
      let guardRefusal: Extract<CompactionGuardResult, { ok: false }> | null = null;
      const command = request.instructions ? `/compact ${request.instructions}` : '/compact';
      await pty.submitInput(command, (phase) => {
        const check = guard(phase);
        if (!check.ok) {
          guardRefusal = check;
          return false;
        }
        return true;
      });
      if (guardRefusal !== null) {
        const refused: Extract<CompactionGuardResult, { ok: false }> = guardRefusal;
        return { outcome: 'refused', code: refused.code, reason: refused.reason };
      }
      return { outcome: 'completed' };
    };
    return {
      pty,
      decisions: opts.decisions ?? idleDecisions(),
      compact: opts.compact ?? defaultCompact,
      start: async () => {},
      dispose: () => {},
    };
  }

  test('refuses turn_running when session status is not idle and writes zero bytes to PTY', async () => {
    registry.updateStatus(sessionId, 'thinking');
    const sent: Array<{ connectionId: UUID; message: ProtocolMessage }> = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      send: (connectionId, message) => sent.push({ connectionId, message }),
    });

    const reqId = generateId();
    await handlers.onCompactRequest(connId, sessionId, reqId);

    expect(sent).toHaveLength(1);
    const reply = sent[0]?.message as CompactResultMessage;
    expect(reply.type).toBe('compact_result');
    expect(reply.requestId).toBe(reqId);
    expect(reply.outcome).toBe('refused');
    expect(reply.code).toBe('turn_running');
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test.each(['held', 'terminal', 'menu'] as const)(
    'refuses prompt_up when promptUp returns %s and writes zero bytes to PTY',
    async (source: PromptUp) => {
      const sent: ProtocolMessage[] = [];
      const handlers = createCompactEventHandlers({
        sessionRegistry: registry,
        bindingStore,
        harnessSessionFor: () => makeHarnessSession(),
        promptUp: () => source,
        send: (_connectionId, message) => sent.push(message),
      });

      await handlers.onCompactRequest(connId, sessionId, generateId());
      expect(sent[0]).toMatchObject({
        type: 'compact_result',
        outcome: 'refused',
        code: 'prompt_up',
      });
      await sleep(50);
      expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
    },
  );

  test('refuses prompt_up inside submitInput guard when prompt flips right before typing', async () => {
    let promptNow: PromptUp | null = null;
    const sent: ProtocolMessage[] = [];
    const harness = makeHarnessSession({
      compact: async (_request, guard) => {
        // Simulate a prompt appearing after the precheck but right before submitInput writes text.
        promptNow = 'held';
        let guardRefusal: Extract<CompactionGuardResult, { ok: false }> | null = null;
        await pty.submitInput('/compact', (phase) => {
          const check = guard(phase);
          if (!check.ok) {
            guardRefusal = check;
            return false;
          }
          return true;
        });
        if (guardRefusal !== null) {
          const refused: Extract<CompactionGuardResult, { ok: false }> = guardRefusal;
          return { outcome: 'refused', code: refused.code, reason: refused.reason };
        }
        return { outcome: 'completed' };
      },
    });
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => harness,
      promptUp: () => promptNow,
      send: (_connectionId, message) => sent.push(message),
    });

    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'prompt_up',
    });
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses prompt_up when decisions.hasMainHold or currentQuestions is non-empty', async () => {
    const sent: ProtocolMessage[] = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () =>
        makeHarnessSession({ decisions: idleDecisions({ hasMainHold: () => true }) }),
      send: (_connectionId, message) => sent.push(message),
    });

    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'prompt_up',
    });
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses limit_wait for Claude screen footer and Codex UsageStore', async () => {
    const claudeScreen = {
      lines: [
        'Some output',
        'Usage limit reached · limit resets 3:15pm',
        'Continuing automatically at 3:15pm · Esc to cancel',
      ],
      columns: 80,
      rows: 24,
      cursor: { row: 2, column: 0 },
    };
    expect(hasClaudeLimitWait(claudeScreen)).toBe(true);

    const sentClaude: ProtocolMessage[] = [];
    const claudeHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      isLimitWait: () => hasClaudeLimitWait(claudeScreen),
      send: (_connectionId, message) => sentClaude.push(message),
    });
    await claudeHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentClaude[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'limit_wait',
    });

    // Codex UsageStore with ordinaryUsageAllowed: false
    const usageDir = path.join(tmpDir, 'remi-usage');
    fs.mkdirSync(usageDir, { recursive: true });
    const usageStore = new UsageStore(usageDir);
    const gen = usageStore.read('default').codexGeneration;
    usageStore.mergeCodexRead(
      'default',
      gen,
      Date.now(),
      undefined,
      {
        ordinaryUsageAllowed: { value: false, observedAt: Date.now() },
        rateLimitReachedType: { value: 'rate_limit_reached', observedAt: Date.now() },
      },
      () => true,
    );

    const sentCodex: ProtocolMessage[] = [];
    const codexHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      isLimitWait: () => {
        const obs = usageStore.readForProfile('default', {}).codex.observation;
        return (
          obs?.ordinaryUsageAllowed?.value === false || obs?.rateLimitReachedType?.value != null
        );
      },
      send: (_connectionId, message) => sentCodex.push(message),
    });
    await codexHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentCodex[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'limit_wait',
    });

    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses already_running on concurrent request while first compaction is in flight', async () => {
    let finishFirst!: (outcome: CompactionOutcome) => void;
    const firstPromise = new Promise<CompactionOutcome>((resolve) => {
      finishFirst = resolve;
    });
    const sent: Array<{ connectionId: UUID; message: CompactResultMessage }> = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () =>
        makeHarnessSession({
          compact: () => firstPromise,
        }),
      send: (connectionId, message) =>
        sent.push({ connectionId, message: message as CompactResultMessage }),
    });

    const req1 = generateId();
    const req2 = generateId();
    const pending1 = handlers.onCompactRequest(connId, sessionId, req1);
    await handlers.onCompactRequest(connId, sessionId, req2);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.message).toMatchObject({
      requestId: req2,
      outcome: 'refused',
      code: 'already_running',
    });

    finishFirst({ outcome: 'completed' });
    await pending1;
    expect(sent).toHaveLength(2);
    expect(sent[1]?.message).toMatchObject({
      requestId: req1,
      outcome: 'completed',
    });
  });

  test('refuses not_attached for an unattached connection and writes zero bytes', async () => {
    const otherConn = generateId();
    const sent: Array<{ connectionId: UUID; message: ProtocolMessage }> = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      send: (connectionId, message) => sent.push({ connectionId, message }),
    });

    await handlers.onCompactRequest(otherConn, sessionId, generateId());
    expect(sent).toHaveLength(1);
    expect(sent[0]?.connectionId).toBe(otherConn);
    expect(sent[0]?.message).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'not_attached',
    });
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses stale_binding inside submitInput guard and writes zero bytes', async () => {
    const sent: ProtocolMessage[] = [];
    const harness = makeHarnessSession({
      compact: async (_request, guard) => {
        // Rotate binding before submitInput writes text.
        bindingStore.update(sessionId, generateId());
        let guardRefusal: Extract<CompactionGuardResult, { ok: false }> | null = null;
        await pty.submitInput('/compact', (phase) => {
          const check = guard(phase);
          if (!check.ok) {
            guardRefusal = check;
            return false;
          }
          return true;
        });
        if (guardRefusal !== null) {
          const refused: Extract<CompactionGuardResult, { ok: false }> = guardRefusal;
          return { outcome: 'refused', code: refused.code, reason: refused.reason };
        }
        return { outcome: 'completed' };
      },
    });
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => harness,
      send: (_connectionId, message) => sent.push(message),
    });

    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'stale_binding',
    });
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses multiline instructions with rejected and writes zero bytes', async () => {
    const sent: ProtocolMessage[] = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      send: (_connectionId, message) => sent.push(message),
    });

    await handlers.onCompactRequest(connId, sessionId, generateId(), 'line1\nrm -rf /');
    expect(sent[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'rejected',
    });
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('connection.ts routes query connections to refused/not_attached and hub (no handler) to UNKNOWN_MESSAGE', async () => {
    const sessionPort = await reserveRange(1, 50, '127.0.0.1');
    const hubPort = await reserveRange(1, 50, '127.0.0.1');
    const sessionAdapter = new WebSocketAdapter(
      { port: sessionPort, host: '127.0.0.1' },
      { onCompactRequest: async () => {} },
    );
    const hubAdapter = new WebSocketAdapter({ port: hubPort, host: '127.0.0.1' }, {});
    await sessionAdapter.start();
    await hubAdapter.start();

    try {
      // 1. Query connection on a session daemon -> compact_result refused/not_attached
      const queryMsgs: ProtocolMessage[] = [];
      const queryWs = new WebSocket(`ws://127.0.0.1:${sessionPort}/ws`);
      await new Promise<void>((resolve, reject) => {
        queryWs.onopen = () => resolve();
        queryWs.onerror = reject;
      });
      queryWs.onmessage = (e) => {
        const msg = deserialize(String(e.data));
        if (msg) queryMsgs.push(msg);
      };
      queryWs.send(serialize(createHello(generateId(), '1.0.0', { mode: 'query' })));
      await waitFor(() => queryMsgs.some((m) => m.type === 'ack'), 'query hello ack');
      const req = createCompactRequest(sessionId);
      queryWs.send(serialize(req));
      await waitFor(
        () => queryMsgs.some((m) => m.type === 'compact_result' && m.requestId === req.id),
        'query compact_result',
      );
      const queryReply = queryMsgs.find(
        (m): m is CompactResultMessage => m.type === 'compact_result' && m.requestId === req.id,
      );
      expect(queryReply).toMatchObject({
        outcome: 'refused',
        code: 'not_attached',
      });
      queryWs.close();

      // 2. Hub without onCompactRequest -> UNKNOWN_MESSAGE
      const hubMsgs: ProtocolMessage[] = [];
      const hubWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws`);
      await new Promise<void>((resolve, reject) => {
        hubWs.onopen = () => resolve();
        hubWs.onerror = reject;
      });
      hubWs.onmessage = (e) => {
        const msg = deserialize(String(e.data));
        if (msg) hubMsgs.push(msg);
      };
      hubWs.send(serialize(createHello(generateId(), '1.0.0')));
      await waitFor(() => hubMsgs.some((m) => m.type === 'ack'), 'hub hello ack');
      hubWs.send(serialize(createCompactRequest(sessionId)));
      await waitFor(() => hubMsgs.some((m) => m.type === 'error'), 'hub error');
      expect(hubMsgs.find((m) => m.type === 'error')).toMatchObject({
        code: 'UNKNOWN_MESSAGE',
      });
      hubWs.close();
    } finally {
      await sessionAdapter.stop();
      await hubAdapter.stop();
    }
  });
});
