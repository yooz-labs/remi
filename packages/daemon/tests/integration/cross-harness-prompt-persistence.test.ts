/**
 * Antigravity (`agy`) waiting-question persistence and signal-clearing integration tests (Card P1, Gate G1).
 *
 * Exercises real `AgyHarness` sessions (real PTY + real `AgyHooksBridge` + real `SessionRegistry`),
 * real Direct WebSocket connections (`WebSocketAdapter` + `createConnectionHandlers`), and real
 * Relay connections (`HubRelay` + real signaling Worker/DO via `resumedHub`) with zero business
 * logic mocks.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AgentStatus,
  ProtocolMessage,
  Question,
  QuestionMessage,
  QuestionSnapshotMessage,
} from '@remi/shared';
import { createSessionListRequest, createSessionListResponse, generateId } from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { DAEMON_CAPABILITIES } from '../../src/cli/capabilities.ts';
import { makeCurrentSessionResolver } from '../../src/cli/current-session.ts';
import { createConnectionHandlers } from '../../src/cli/handlers/connection-events.ts';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import { setPrimarySessionId } from '../../src/cli/session-state.ts';
import { AGY_INSTANCE_ID_ENV } from '../../src/harness/agy/agy-hook-bridge.ts';
import type { AgyPermissionCardsSetting } from '../../src/harness/agy/agy-hooks.ts';
import { AgyHarness } from '../../src/harness/agy/agy.ts';
import type { HarnessSession } from '../../src/harness/types.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { resumedHub } from '../remote/hub-relay-fixture.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import { connectAndHello, pollUntil } from './hub-test-utils.ts';

const CONVERSATION = '019abcde-1111-7222-8333-444455556666';

const INERT_AGY = [
  '#!/bin/sh',
  'stty raw -echo',
  `printf '%s' "$${AGY_INSTANCE_ID_ENV}" > "$FAKE_AGY_DIR/instance.new"`,
  'mv "$FAKE_AGY_DIR/instance.new" "$FAKE_AGY_DIR/instance"',
  'i=1',
  'while :; do',
  '  while [ ! -f "$FAKE_AGY_DIR/print.$i" ]; do sleep 0.02; done',
  '  cat "$FAKE_AGY_DIR/print.$i"',
  '  i=$((i + 1))',
  'done',
  '',
].join('\n');

interface HookSpec {
  PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
  PostToolUse: Array<{ hooks: Array<{ command: string }> }>;
  PreInvocation: Array<{ command: string }>;
  Stop: Array<{ command: string }>;
}

describe('cross-harness prompt persistence integration (P1)', () => {
  let tmpDir: string;
  let registry: SessionRegistry;
  let sessions: HarnessSession[];
  let cleanups: Array<() => Promise<void>>;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-p1-persistence-')));
    registry = new SessionRegistry({ orphanTimeoutMs: 60_000 });
    sessions = [];
    cleanups = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const session of sessions.splice(0)) {
      if (session.pty.isRunning) session.pty.signal('SIGKILL');
      session.dispose();
    }
    await registry.shutdown();
    __resetLoggerForTests();
    Reflect.deleteProperty(process.env, 'FAKE_AGY_DIR');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function launchAgy(
    options: {
      cards?: AgyPermissionCardsSetting;
      passThrough?: boolean;
      liveRegistryDir?: string;
      wsPort?: () => number;
    } = {},
  ) {
    const work = path.join(tmpDir, `repo-${generateId().slice(0, 6)}`);
    const fake = path.join(tmpDir, `fake-${generateId().slice(0, 6)}`);
    const hooksDir = path.join(tmpDir, `hooks-${generateId().slice(0, 6)}`);
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(fake, { recursive: true });
    const command = path.join(tmpDir, `agy-${generateId().slice(0, 6)}`);
    fs.writeFileSync(command, INERT_AGY, { mode: 0o755 });
    process.env['FAKE_AGY_DIR'] = fake;

    const sessionId = generateId();
    const statuses: AgentStatus[] = [];
    const store = new SessionStore(path.join(tmpDir, `sessions-${sessionId.slice(0, 6)}.json`));
    const liveSessionsRegistry = new SessionRegistryFile(
      options.liveRegistryDir ?? path.join(tmpDir, `live-${sessionId.slice(0, 6)}`),
    );
    const portFn = options.wsPort ?? (() => 18791);
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onQuestion: (question) => {
          registry.addQuestion(sessionId, question);
        },
        onStatusChange: (status) => {
          statuses.push(status);
        },
      },
    );

    const harness = new AgyHarness({
      command,
      hooksDir,
      sessionRegistry: registry,
      sessionStore: store,
      bindingStore: new SessionBindingStore(store),
      liveSessionsRegistry,
      currentPort: portFn,
      wsPort: portFn,
      cleanup: () => new Promise<void>(() => {}),
      env: () => process.env,
      legacyWriters: () => [],
      permissionCards: () => options.cards ?? 'always',
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 60_000,
      maxBulletLength: () => 200,
      onQuestionResolved: () => {},
      log: () => {},
      trustNoticeDelayMs: 60_000,
    });
    const session = harness.createSession({
      sessionId,
      workingDirectory: work,
      extraArgs: [],
      passThrough: options.passThrough ?? false,
      reservedRows: 0,
      messageApi,
      sendMessage: () => {},
      sendAndRecord: () => {},
    });
    sessions.push(session);
    registry.registerSession(sessionId, work, session.pty, messageApi, true, false);
    await session.start();

    const instanceFile = path.join(fake, 'instance');
    await pollUntil(() => fs.existsSync(instanceFile), 5000, 'fake agy startup');
    const instanceId = fs.readFileSync(instanceFile, 'utf8');
    const hooksFile = path.join(work, '.agents', 'hooks.json');
    const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as Record<string, HookSpec>;
    const spec = Object.values(hooks)[0];
    if (!spec) throw new Error('missing agy hooks spec');

    let printCount = 0;
    const print = (text: string): void => {
      printCount += 1;
      const target = path.join(fake, `print.${printCount}`);
      fs.writeFileSync(`${target}.new`, text);
      fs.renameSync(`${target}.new`, target);
    };

    const runHook = async (cmd: string, payload: Record<string, unknown>) => {
      const proc = Bun.spawn(['/bin/sh', '-c', cmd], {
        cwd: work,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, [AGY_INSTANCE_ID_ENV]: instanceId },
      });
      proc.stdin.write(JSON.stringify(payload));
      proc.stdin.end();
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { code, stdout: stdout.trim() };
    };

    const askQuestionCmd = spec.PreToolUse.find((g) => g.matcher === 'ask_question')?.hooks[0]
      ?.command;
    const sideEffectCmd = spec.PreToolUse.find((g) => g.matcher !== 'ask_question')?.hooks[0]
      ?.command;
    const preInvCmd = spec.PreInvocation[0]?.command;
    if (!askQuestionCmd || !preInvCmd) throw new Error('missing expected hook commands');

    return {
      sessionId,
      session,
      harness,
      store,
      statuses,
      print,
      runHook,
      askQuestionCmd,
      sideEffectCmd,
      preInvCmd,
      work,
      currentQuestions: (): Question[] => [
        ...(registry.getSession(sessionId)?.currentQuestions.values() ?? []),
      ],
    };
  }

  test('agy ask_question pins past QuestionStore cap, ignores alt-screen idle, clears on Interactive Terminal Escape, recovers to idle, and spares LiveHold', async () => {
    const agy = await launchAgy({ cards: 'always', passThrough: false });

    // Start a turn so baseStatus is 'thinking' and OSC 7501 reports working.
    agy.print('\x1b]7501;state=working:app=antigravity\x1b\\');
    await pollUntil(() => agy.session.pty.agentState.state === 'working', 5000, 'OSC working');
    const preInv = await agy.runHook(agy.preInvCmd, {
      hookEventName: 'PreInvocation',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      invocationNum: 0,
      lastUserInput: 'run checks',
    });
    expect(preInv.code).toBe(0);
    expect(agy.statuses.at(-1)).toBe('thinking');

    // Present ask_question via the real hook bridge.
    const askRes = await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-pin-1',
        name: 'ask_question',
        args: { questions: [{ question: 'Pick a target?' }] },
      },
    });
    expect(askRes.code).toBe(0);
    expect(JSON.parse(askRes.stdout)).toEqual({ decision: 'allow' });
    await pollUntil(() => agy.currentQuestions().length === 1, 5000, 'ask_question registered');
    const askCard = agy.currentQuestions()[0];
    if (!askCard) throw new Error('missing ask_question card');
    expect(askCard.terminalOnly).toBe(true);
    expect(agy.statuses.at(-1)).toBe('waiting');
    expect(agy.session.decisions.hasOpenHookPrompt()).toBe(true);

    // Flood QuestionStore with 10 unpinned filler cards: ask_question must stay pinned.
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (let i = 0; i < 10; i++) {
        registry.addQuestion(agy.sessionId, {
          id: generateId(),
          text: `unpinned filler ${i}`,
          options: [],
          allowsFreeText: false,
          isAnswered: false,
        });
      }
      const afterFlood = agy.currentQuestions();
      expect(afterFlood).toHaveLength(8);
      expect(afterFlood.some((q) => q.id === askCard.id)).toBe(true);
      expect(afterFlood.some((q) => q.text === 'unpinned filler 0')).toBe(false);
      // Clean up filler cards so only askCard remains.
      for (const q of afterFlood) {
        if (q.id !== askCard.id) registry.removeQuestion(agy.sessionId, q.id, 'test_cleanup');
      }
    } finally {
      console.warn = warn;
    }

    // OSC 7501 idle while on alternate screen must NOT clear ask_question.
    agy.print('\x1b[?1049h\x1b]7501;state=idle:app=antigravity\x1b\\');
    await pollUntil(() => agy.session.pty.modes.alternateScreen, 5000, 'alternate screen entered');
    await Bun.sleep(60);
    expect(agy.currentQuestions().map((q) => q.id)).toEqual([askCard.id]);
    expect(agy.session.decisions.hasOpenHookPrompt()).toBe(true);

    // Leave alternate screen, return to working, then press bare Escape via Interactive Terminal View ('attach').
    agy.print('\x1b[?1049l\x1b]7501;state=working:app=antigravity\x1b\\');
    await pollUntil(
      () =>
        !agy.session.pty.modes.alternateScreen && agy.session.pty.agentState.state === 'working',
      5000,
      'left alt screen and working',
    );
    await agy.session.pty.write('\x1b', undefined, 'attach');
    await pollUntil(
      () => agy.currentQuestions().length === 0 && !agy.session.decisions.hasOpenHookPrompt(),
      5000,
      'ask_question cleared on Interactive Terminal Escape',
    );

    // Now OSC 7501 idle arrives: status must recover to 'idle' (NOT stay stuck in 'thinking').
    agy.print('\x1b]7501;state=idle:app=antigravity\x1b\\');
    await pollUntil(() => agy.statuses.at(-1) === 'idle', 5000, 'status recovered to idle');

    // Direct waiting -> idle transition on OSC 7501 idle (without an intermediate 'thinking' flash).
    agy.print('\x1b]7501;state=working:app=antigravity\x1b\\');
    await pollUntil(() => agy.session.pty.agentState.state === 'working', 5000, 'OSC working 2');
    await agy.runHook(agy.preInvCmd, {
      hookEventName: 'PreInvocation',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      invocationNum: 0,
      lastUserInput: 'second turn',
    });
    expect(agy.statuses.at(-1)).toBe('thinking');
    await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-direct-idle',
        name: 'ask_question',
        args: { questions: [{ question: 'Direct idle transition?' }] },
      },
    });
    await pollUntil(() => agy.statuses.at(-1) === 'waiting', 5000, 'waiting before direct idle');
    const statusIndexBeforeIdle = agy.statuses.length;
    agy.print('\x1b]7501;state=idle:app=antigravity\x1b\\');
    await pollUntil(() => agy.statuses.at(-1) === 'idle', 5000, 'direct waiting -> idle');
    expect(agy.statuses.slice(statusIndexBeforeIdle)).toEqual(['idle']);
    expect(agy.currentQuestions()).toHaveLength(0);

    // LiveHold must remain untouched by bare Escape, PreInvocation, and OSC 7501 idle while ask_question clears.
    if (!agy.sideEffectCmd) throw new Error('missing side-effect command');
    const holdPromise = agy.runHook(agy.sideEffectCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'hold-stay-1',
        name: 'run_command',
        args: { command: 'echo hi' },
      },
    });
    await pollUntil(() => agy.currentQuestions().length === 1, 5000, 'LiveHold presented');
    const holdCard = agy.currentQuestions()[0];
    if (!holdCard) throw new Error('missing LiveHold card');
    expect(agy.session.decisions.isHeld(holdCard.id)).toBe(true);

    // 1) Bare Escape clears ask_question but leaves LiveHold alive.
    await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-beside-hold-esc',
        name: 'ask_question',
        args: { questions: [{ question: 'Beside hold (Escape)?' }] },
      },
    });
    await pollUntil(
      () => agy.currentQuestions().length === 2,
      5000,
      'ask_question beside hold (esc)',
    );
    await agy.session.pty.write('\x1b', undefined, 'local');
    await pollUntil(
      () => agy.currentQuestions().length === 1,
      5000,
      'ask cleared on Escape, hold kept',
    );
    expect(agy.currentQuestions()[0]?.id).toBe(holdCard.id);
    expect(agy.session.decisions.isHeld(holdCard.id)).toBe(true);

    // 2) Main PreInvocation clears ask_question but leaves LiveHold alive.
    await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-beside-hold-preinv',
        name: 'ask_question',
        args: { questions: [{ question: 'Beside hold (PreInvocation)?' }] },
      },
    });
    await pollUntil(
      () => agy.currentQuestions().length === 2,
      5000,
      'ask_question beside hold (preinv)',
    );
    await agy.runHook(agy.preInvCmd, {
      hookEventName: 'PreInvocation',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      invocationNum: 1,
    });
    await pollUntil(
      () => agy.currentQuestions().length === 1,
      5000,
      'ask cleared on PreInvocation, hold kept',
    );
    expect(agy.currentQuestions()[0]?.id).toBe(holdCard.id);
    expect(agy.session.decisions.isHeld(holdCard.id)).toBe(true);

    // 3) OSC 7501 idle clears ask_question but leaves LiveHold alive.
    await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-beside-hold-idle',
        name: 'ask_question',
        args: { questions: [{ question: 'Beside hold (OSC idle)?' }] },
      },
    });
    await pollUntil(
      () => agy.currentQuestions().length === 2,
      5000,
      'ask_question beside hold (idle)',
    );
    agy.print(
      '\x1b]7501;state=working:app=antigravity\x1b\\\x1b]7501;state=idle:app=antigravity\x1b\\',
    );
    await pollUntil(
      () => agy.currentQuestions().length === 1,
      5000,
      'ask cleared on OSC idle, hold kept',
    );
    expect(agy.currentQuestions()[0]?.id).toBe(holdCard.id);
    expect(agy.session.decisions.isHeld(holdCard.id)).toBe(true);

    // Answer LiveHold so the hook process completes cleanly.
    const yes = holdCard.options.find((o) => o.isYes);
    if (!yes) throw new Error('missing Yes option');
    expect(agy.session.decisions.answerHeld(holdCard.id, { kind: 'option', option: yes })).toBe(
      'resolved',
    );
    const holdRes = await holdPromise;
    expect(holdRes.code).toBe(0);
    expect(JSON.parse(holdRes.stdout)).toEqual({ decision: 'allow' });
  }, 30_000);

  test('agy ask_question persists across Direct and Relay disconnect and reconnect with harness identity', async () => {
    // 1. Start a real HubRelay + Worker/DO first so we share its live-sessions registry directory.
    let hubRef: Awaited<ReturnType<typeof resumedHub>> | null = null;
    const hub = await resumedHub(
      {},
      {
        events: {
          onSessionListRequest: (cid, reqId) => {
            hubRef?.relay.sendRaw(cid, createSessionListResponse([], reqId));
          },
        },
      },
    );
    hubRef = hub;
    cleanups.push(() => hub.cleanup());

    // 2. Reserve an isolated port, launch the real AgyHarness session, and start WebSocketAdapter.
    const boundPort = await reserveRange(1, 50, '127.0.0.1');
    const liveDir = path.join(hub.dir, 'live');
    const agy = await launchAgy({
      cards: 'always',
      passThrough: false,
      liveRegistryDir: liveDir,
      wsPort: () => boundPort,
    });
    setPrimarySessionId(agy.sessionId);
    cleanups.push(async () => {
      setPrimarySessionId(null);
    });

    const currentOwnedSession = makeCurrentSessionResolver({
      profiles: () => ({ entries: {}, notices: [] }),
      sidecar: () => ({ ok: true, entries: {} }),
      getPrimarySessionId: () => agy.sessionId,
      sessionStore: agy.store,
      harness: agy.harness,
      harnessId: 'agy',
      withholdTranscriptPath: false,
    });

    const adapterBox: { current: WebSocketAdapter | null } = { current: null };
    const connectionHandlers = createConnectionHandlers({
      hubMode: false,
      harnessId: 'agy',
      harnesses: () => ['agy'],
      capabilities: DAEMON_CAPABILITIES,
      sessionRegistry: registry,
      currentOwnedSession,
      trackConnection: () => {},
      untrackConnection: () => {},
      onConnectionAdded: () => {},
      onConnectionRemoved: () => {},
      cancelOrphanTimeout: () => {},
      send: (connectionId, message) => adapterBox.current?.sendRaw(connectionId, message) ?? false,
      remiVersion: '0.9.17-test',
      acceptsTypedChat: () => false,
      chatMode: () => 'read_only',
    });

    const capabilityToken = loadOrCreateCapabilityToken(path.join(hub.dir, 'capability.key'));
    const adapter = new WebSocketAdapter(
      { port: boundPort, host: '127.0.0.1', capabilityToken },
      {
        onConnect: connectionHandlers.onConnect,
        onDisconnect: connectionHandlers.onDisconnect,
        onSessionListRequest: (cid, reqId) => {
          adapter.sendRaw(cid, createSessionListResponse([], reqId));
        },
      },
    );
    adapterBox.current = adapter;
    await adapter.start();
    cleanups.push(() => adapter.stop());

    // Write the live-sessions record so HubRelay's ChildProxy can discover and attach to this child.
    const liveFile = new SessionRegistryFile(liveDir);
    liveFile.register({
      sessionId: agy.sessionId,
      harness: 'agy',
      wsPort: boundPort,
      hookPort: 0,
      pid: process.pid,
      projectPath: agy.work,
      name: 'agy-p1-test',
      startedAt: new Date().toISOString(),
      pendingQuestions: [],
    });

    // Trigger ask_question via the real hook bridge (this also binds CONVERSATION in SessionBindingStore).
    const askRes = await agy.runHook(agy.askQuestionCmd, {
      hookEventName: 'PreToolUse',
      conversationId: CONVERSATION,
      rootConversationId: CONVERSATION,
      toolCall: {
        id: 'ask-reconnect-1',
        name: 'ask_question',
        args: { questions: [{ question: 'Survive disconnect and reconnect?' }] },
      },
    });
    expect(askRes.code).toBe(0);
    await pollUntil(() => agy.currentQuestions().length === 1, 5000, 'ask_question registered');
    const card = agy.currentQuestions()[0];
    if (!card) throw new Error('missing reconnect ask_question card');

    // 3. Direct client #1 connects, observes ask_question + snapshot, then disconnects.
    const direct1 = await connectAndHello(boundPort);
    try {
      await pollUntil(
        () =>
          direct1.received.some((m) => m.type === 'question' && m.question.id === card.id) &&
          direct1.received.some(
            (m) => m.type === 'question_snapshot' && m.questionIds.includes(card.id),
          ),
        5000,
        'Direct client 1 question + snapshot',
      );
      const q1 = direct1.received.find(
        (m): m is QuestionMessage => m.type === 'question' && m.question.id === card.id,
      );
      expect(q1?.harness).toBe('agy');
      expect(q1?.harnessSessionId).toBe(CONVERSATION);
    } finally {
      direct1.ws.close();
    }

    // 4. Direct client #2 reconnects after client #1 closed and receives the exact live question + snapshot.
    const direct2 = await connectAndHello(boundPort);
    try {
      await pollUntil(
        () =>
          direct2.received.some((m) => m.type === 'question' && m.question.id === card.id) &&
          direct2.received.some(
            (m) => m.type === 'question_snapshot' && m.questionIds.includes(card.id),
          ),
        5000,
        'Direct client 2 resent question + snapshot',
      );
      const q2 = direct2.received.find(
        (m): m is QuestionMessage => m.type === 'question' && m.question.id === card.id,
      );
      expect(q2?.harness).toBe('agy');
      expect(q2?.harnessSessionId).toBe(CONVERSATION);
      const snap2 = direct2.received.find(
        (m): m is QuestionSnapshotMessage => m.type === 'question_snapshot',
      );
      expect(snap2?.questionIds).toEqual([card.id]);
    } finally {
      direct2.ws.close();
    }

    // 5. Relay peer #1 sends session_list_request (the sessionless Relay attach flow),
    //    which attaches ChildProxy to the live child and forwards ask_question + snapshot.
    const collectUntilSnapshot = async (peer: {
      receive: () => Promise<ProtocolMessage | null>;
    }) => {
      const frames: ProtocolMessage[] = [];
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        let msg: ProtocolMessage | null;
        try {
          msg = await Promise.race([
            peer.receive(),
            Bun.sleep(Math.max(50, deadline - Date.now())).then(() => null),
          ]);
        } catch (err) {
          throw new Error(
            `relay receive failed after ${JSON.stringify(frames.map((f) => f.type))}: ${String(err)}`,
          );
        }
        if (!msg) break;
        frames.push(msg);
        if (msg.type === 'question_snapshot') break;
      }
      return frames;
    };

    const relayPeer1 = await hub.connect();
    await relayPeer1.send(createSessionListRequest());
    const relayFrames1 = await collectUntilSnapshot(relayPeer1);
    const relayQ1 = relayFrames1.find(
      (m): m is QuestionMessage => m.type === 'question' && m.question.id === card.id,
    );
    const relaySnap1 = relayFrames1.find(
      (m): m is QuestionSnapshotMessage => m.type === 'question_snapshot',
    );
    expect(relayQ1?.harness).toBe('agy');
    expect(relayQ1?.harnessSessionId).toBe(CONVERSATION);
    expect(relaySnap1?.questionIds).toEqual([card.id]);
    relayPeer1.disconnect();
    await Bun.sleep(100);

    // 6. Relay peer #2 reconnects and requests the session list: still receives the live ask_question + snapshot.
    const relayPeer2 = await hub.connect();
    await relayPeer2.send(createSessionListRequest());
    const relayFrames2 = await collectUntilSnapshot(relayPeer2);
    const relayQ2 = relayFrames2.find(
      (m): m is QuestionMessage => m.type === 'question' && m.question.id === card.id,
    );
    const relaySnap2 = relayFrames2.find(
      (m): m is QuestionSnapshotMessage => m.type === 'question_snapshot',
    );
    expect(relayQ2?.harness).toBe('agy');
    expect(relayQ2?.harnessSessionId).toBe(CONVERSATION);
    expect(relaySnap2?.questionIds).toEqual([card.id]);
    relayPeer2.disconnect();
  }, 45_000);
});
