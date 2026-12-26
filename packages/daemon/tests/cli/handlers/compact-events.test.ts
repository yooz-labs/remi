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
  type HandoffBriefRequest,
  type ProtocolMessage,
  type UUID,
  createCompactRequest,
  createHello,
  createIdentity,
  deserialize,
  generateId,
  now,
  serialize,
  unlockIdentity,
} from '@remi/shared';
import { WebSocketAdapter } from '../../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { Authenticator } from '../../../src/auth/authenticator.ts';
import { IdentityStore } from '../../../src/auth/identity-store.ts';
import { createCompactEventHandlers } from '../../../src/cli/handlers/compact-events.ts';
import type { PromptUp } from '../../../src/cli/handlers/prompt-up.ts';
import type {
  CompactionGuardResult,
  CompactionOutcome,
  DecisionChannel,
  HarnessSession,
  RegisteredHarnessSession,
  SessionRuntime,
} from '../../../src/harness/types.ts';
import { hasClaudeLimitWait } from '../../../src/profiles/claude-limit-wait.ts';
import { readProfileLimitWait } from '../../../src/profiles/session-usage.ts';
import { UsageStore } from '../../../src/profiles/usage-store.ts';
import { PTYSession } from '../../../src/pty/index.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistry, ptySessionLaunch } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { childEnv } from '../../helpers/child-env.ts';
import { headlessLaunch } from '../../helpers/headless-launch.ts';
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
  let launch: ReturnType<typeof ptySessionLaunch>;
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
        env: childEnv(),
      },
      {},
    );
    await pty.start();

    registry = new SessionRegistry();
    const messageApi = new MessageAPI({ sessionId }, {});
    // The launch normalized once, as cli.ts does (A3a): registry and harness share its runtime.
    launch = ptySessionLaunch(pty);
    registry.registerSession(sessionId, tmpDir, launch, messageApi);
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
  ): RegisteredHarnessSession {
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
      ...launch,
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

  test('refuses prompt_up when decisions.hasMainHold, hasOpenHookPrompt, or currentQuestions is non-empty', async () => {
    const sentHold: ProtocolMessage[] = [];
    const holdHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () =>
        makeHarnessSession({ decisions: idleDecisions({ hasMainHold: () => true }) }),
      send: (_connectionId, message) => sentHold.push(message),
    });
    await holdHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentHold[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'prompt_up',
    });

    const sentOpen: ProtocolMessage[] = [];
    const openHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () =>
        makeHarnessSession({ decisions: idleDecisions({ hasOpenHookPrompt: () => true }) }),
      send: (_connectionId, message) => sentOpen.push(message),
    });
    await openHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentOpen[0]).toMatchObject({
      type: 'compact_result',
      outcome: 'refused',
      code: 'prompt_up',
    });

    registry.addQuestion(
      sessionId,
      {
        id: generateId(),
        text: 'Allow Bash?',
        options: [{ label: 'Yes', value: 'y', isRecommended: true, isYes: true, isNo: false }],
        allowsFreeText: false,
        isAnswered: false,
      },
      'permission_request',
    );
    const sentQuestion: ProtocolMessage[] = [];
    const questionHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      send: (_connectionId, message) => sentQuestion.push(message),
    });
    await questionHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentQuestion[0]).toMatchObject({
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

    // Claude wait.json on disk via readProfileLimitWait
    const waitHome = path.join(tmpDir, 'remi-wait-home');
    const waitSessionDir = path.join(waitHome, 'profile-usage', 'sessions', sessionId);
    fs.mkdirSync(waitSessionDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(waitHome, 'profile-usage'), 0o700);
    fs.chmodSync(path.join(waitHome, 'profile-usage', 'sessions'), 0o700);
    fs.writeFileSync(
      path.join(waitSessionDir, 'owner.json'),
      JSON.stringify({ version: 1, harness: 'claude', profile: 'default', owner: 'owner-1' }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(waitSessionDir, 'wait.json'),
      JSON.stringify({
        version: 1,
        owner: 'owner-1',
        binding: claudeId,
        since: Date.now(),
      }),
      { mode: 0o600 },
    );
    expect(readProfileLimitWait(waitHome, sessionId, 'default', claudeId)).toBeDefined();
    const sentWaitFile: ProtocolMessage[] = [];
    const waitFileHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      isLimitWait: () =>
        readProfileLimitWait(waitHome, sessionId, 'default', claudeId) !== undefined,
      send: (_connectionId, message) => sentWaitFile.push(message),
    });
    await waitFileHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentWaitFile[0]).toMatchObject({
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

    // Codex UsageStore with rateLimitReachedType alone (ordinaryUsageAllowed unset/true)
    const usageDir2 = path.join(tmpDir, 'remi-usage-2');
    fs.mkdirSync(usageDir2, { recursive: true });
    const usageStore2 = new UsageStore(usageDir2);
    const gen2 = usageStore2.read('default').codexGeneration;
    usageStore2.mergeCodexRead(
      'default',
      gen2,
      Date.now(),
      undefined,
      {
        ordinaryUsageAllowed: { value: true, observedAt: Date.now() },
        rateLimitReachedType: { value: 'rate_limit_reached', observedAt: Date.now() },
      },
      () => true,
    );
    const sentCodexRateLimit: ProtocolMessage[] = [];
    const codexRateLimitHandlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      isLimitWait: () => {
        const obs = usageStore2.readForProfile('default', {}).codex.observation;
        return (
          obs?.ordinaryUsageAllowed?.value === false || obs?.rateLimitReachedType?.value != null
        );
      },
      send: (_connectionId, message) => sentCodexRateLimit.push(message),
    });
    await codexRateLimitHandlers.onCompactRequest(connId, sessionId, generateId());
    expect(sentCodexRateLimit[0]).toMatchObject({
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

  test('refuses multiline, tab, and C1 control instructions with rejected and writes zero bytes', async () => {
    const sent: ProtocolMessage[] = [];
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => makeHarnessSession(),
      send: (_connectionId, message) => sent.push(message),
    });

    for (const bad of ['line1\nrm -rf /', 'tab\there', 'c1\u0085ctrl', 'ls\u2028sep']) {
      await handlers.onCompactRequest(connId, sessionId, generateId(), bad);
    }
    expect(sent).toHaveLength(4);
    for (const msg of sent) {
      expect(msg).toMatchObject({
        type: 'compact_result',
        outcome: 'refused',
        code: 'rejected',
      });
    }
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses unavailable for a stale runtime and invokes no compaction (A3a)', async () => {
    const sent: ProtocolMessage[] = [];
    let invoked = false;
    // A different runtime over the same PTY: another launch, so not this session's.
    const stale: SessionRuntime = {
      get isRunning() {
        return pty.isRunning;
      },
      get childPid() {
        return pty.childPid;
      },
      close: () => pty.close(),
    };
    const handlers = createCompactEventHandlers({
      sessionRegistry: registry,
      bindingStore,
      harnessSessionFor: () => ({
        ...makeHarnessSession({
          compact: async () => {
            invoked = true;
            return { outcome: 'completed' };
          },
        }),
        runtime: stale,
      }),
      send: (_connectionId, message) => sent.push(message),
    });

    await handlers.onCompactRequest(connId, sessionId, generateId());
    expect(sent[0]).toMatchObject({ outcome: 'refused', code: 'unavailable' });
    expect(invoked).toBe(false);
    await sleep(50);
    expect(fs.readFileSync(stdinLogPath, 'utf8')).toBe('');
  });

  test('refuses unavailable for a session without a terminal and invokes no compaction (A3a)', async () => {
    // The real registry holding a launch with no terminal, and the harness session sharing it.
    const launch = headlessLaunch(4242);
    const headlessRegistry = new SessionRegistry();
    headlessRegistry.registerSession(sessionId, tmpDir, launch, new MessageAPI({ sessionId }, {}));
    headlessRegistry.updateStatus(sessionId, 'idle');
    headlessRegistry.attachConnection(sessionId, connId);
    const sent: ProtocolMessage[] = [];
    let invoked = false;
    const headless: RegisteredHarnessSession = {
      ...launch,
      decisions: idleDecisions(),
      compact: async () => {
        invoked = true;
        return { outcome: 'completed' };
      },
      start: async () => {},
      dispose: () => {},
    };
    const handlers = createCompactEventHandlers({
      sessionRegistry: headlessRegistry,
      bindingStore,
      harnessSessionFor: () => headless,
      send: (_connectionId, message) => sent.push(message),
    });

    try {
      await handlers.onCompactRequest(connId, sessionId, generateId());
      expect(sent[0]).toMatchObject({ outcome: 'refused', code: 'unavailable' });
      expect(invoked).toBe(false);
      expect(launch.runtime.closeCalls).toBe(0);
    } finally {
      await headlessRegistry.shutdown();
    }
  });

  test('both Direct action ledgers keep in-flight IDs and evict the oldest settled IDs', async () => {
    const port = await reserveRange(1, 50, '127.0.0.1');
    const compact: UUID[] = [];
    const handoff: UUID[] = [];
    const errors: Error[] = [];
    const held = Promise.withResolvers<void>();
    const adapter = new WebSocketAdapter(
      { port, host: '127.0.0.1' },
      {
        onCompactRequest: async (_connection, _session, request) => {
          compact.push(request);
          if (compact.length === 1) await held.promise;
          if (compact.length === 2) throw 'compact error';
        },
        onHandoffBrief: async (_connection, request) => {
          handoff.push(request.id);
          if (handoff.length === 1) await held.promise;
          if (handoff.length === 2) throw new Error('handoff error');
        },
        onError: (_connection, error) => errors.push(error),
      },
    );
    await adapter.start();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages: ProtocolMessage[] = [];
    try {
      socket.onmessage = (event) => {
        const message = deserialize(String(event.data));
        if (message) messages.push(message);
      };
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = reject;
      });
      socket.send(serialize(createHello(generateId(), 'test')));
      await waitFor(() => messages.some((message) => message.type === 'ack'), 'hello ack');
      const brief = (): HandoffBriefRequest => ({
        type: 'handoff_brief_request',
        id: generateId(),
        timestamp: now(),
        sessionId,
      });
      for (const [create, dispatched] of [
        [() => createCompactRequest(sessionId), compact],
        [brief, handoff],
      ] as const) {
        const first = create();
        const oldestSettled = create();
        const recent = create();
        const last = create();
        socket.send(serialize(first));
        socket.send(serialize(oldestSettled));
        for (let count = 2; count < 255; count++) socket.send(serialize(create()));
        socket.send(serialize(recent));
        socket.send(serialize(last));
        socket.send(serialize(first));
        socket.send(serialize(recent));
        socket.send(serialize(oldestSettled));
        await waitFor(() => dispatched.length === 258, 'action dispatch after eviction');
        for (const request of [first, recent]) {
          expect(dispatched.filter((id) => id === request.id)).toHaveLength(1);
          expect(messages).toContainEqual(
            expect.objectContaining({
              type: 'error',
              details: { requestId: request.id },
              code: 'REQUEST_REFUSED',
            }),
          );
        }
        expect(dispatched.filter((id) => id === oldestSettled.id)).toHaveLength(2);
        expect(dispatched).toContain(last.id);
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: first.type === 'compact_request' ? 'compact_result' : 'handoff_brief_result',
            requestId: oldestSettled.id,
            code: 'unavailable',
          }),
        );
      }
      expect(errors.map((error) => error.message)).toEqual(['compact error', 'handoff error']);
    } finally {
      held.resolve();
      socket.close();
      await adapter.stop();
    }
  });

  test('connection.ts routes query, hub, and unauthenticated sockets correctly', async () => {
    const sessionPort = await reserveRange(1, 50, '127.0.0.1');
    const hubPort = await reserveRange(1, 50, '127.0.0.1');
    const authPort = await reserveRange(1, 50, '127.0.0.1');
    const sessionAdapter = new WebSocketAdapter(
      { port: sessionPort, host: '127.0.0.1' },
      { onCompactRequest: async () => {} },
    );
    const hubAdapter = new WebSocketAdapter({ port: hubPort, host: '127.0.0.1' }, {});
    const authDir = path.join(tmpDir, 'auth-store');
    fs.mkdirSync(authDir, { recursive: true });
    const daemonIdentity = await unlockIdentity(await createIdentity());
    const authAdapter = new WebSocketAdapter(
      {
        port: authPort,
        host: '127.0.0.1',
        authenticator: new Authenticator({
          identity: daemonIdentity,
          identityStore: new IdentityStore(authDir),
        }),
      },
      { onCompactRequest: async () => {} },
    );
    await sessionAdapter.start();
    await hubAdapter.start();
    await authAdapter.start();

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

      // 3. Unauthenticated connection on an auth-enabled adapter -> AUTH_REQUIRED
      const authMsgs: ProtocolMessage[] = [];
      const authWs = new WebSocket(`ws://127.0.0.1:${authPort}/ws`);
      await new Promise<void>((resolve, reject) => {
        authWs.onopen = () => resolve();
        authWs.onerror = reject;
      });
      authWs.onmessage = (e) => {
        const msg = deserialize(String(e.data));
        if (msg) authMsgs.push(msg);
      };
      await waitFor(() => authMsgs.some((m) => m.type === 'auth_challenge'), 'auth_challenge');
      authWs.send(serialize(createCompactRequest(sessionId)));
      await waitFor(() => authMsgs.some((m) => m.type === 'error'), 'auth error');
      expect(authMsgs.find((m) => m.type === 'error')).toMatchObject({
        code: 'AUTH_REQUIRED',
      });
      authWs.close();
    } finally {
      await sessionAdapter.stop();
      await hubAdapter.stop();
      await authAdapter.stop();
    }
  });
});
