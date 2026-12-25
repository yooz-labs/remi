/**
 * Live Codex thread-binding propagation over Direct and encrypted Relay routes:
 * - Unit tests for `pushHarnessBindingCommit`: per-connection capability scoping,
 *   failure isolation, and mismatched/failed/retired guards.
 * - Real Direct `cli.ts --daemon --harness codex` tests (both `--no-auth` non-TLS and
 *   signed authenticated Direct): already-attached client receives pushed `hello_ack`
 *   and unsolicited `session_list_response` on first bind and rotation without polling;
 *   unauthenticated socket never gains `structured_chat`; rotation revokes old `chatEpoch`,
 *   releases pending approval cards, emits `ROTATION_MESSAGE`, and refuses stale submits.
 * - Real Worker + `cli.ts serve` Relay hub + real `cli.ts --daemon --harness codex` child:
 *   attached Relay peer receives pushed child `hello_ack` automatically without retiring
 *   the child sequence owner; unattached Relay peer receives refreshed aggregate
 *   `session_list_response`; rotation propagates to both peers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type ChatSubmitRequest,
  type ChatSubmitResult,
  type HelloAckMessage,
  type ProtocolMessage,
  type QuestionMessage,
  type QuestionResolvedMessage,
  SESSION_CONTROLS_CAPABILITY,
  STRUCTURED_CHAT_CAPABILITY,
  type SessionListResponseMessage,
  type StructuredAgentOutputMessage,
  type UUID,
  createAuthResponse,
  createCreateSessionRequest,
  createHello,
  createIdentity,
  createSessionChoicesRequest,
  createSessionListRequest,
  deserialize,
  fromBase64,
  generateId,
  relayV2,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { Socket, admit, clientUrl } from '../../../signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../../signaling/tests/e2e/harness.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { createConnectionHello } from '../../src/cli/handlers/connection-events.ts';
import { pushHarnessBindingCommit } from '../../src/cli/handlers/session-list-entries.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';
import {
  commandApprovalRequest,
  threadStartedFrame,
  threadStatusFrame,
} from '../helpers/codex-threads.ts';
import { collect, installFakeAgents } from '../helpers/fake-agent-clis.ts';
import { FakeAppServer } from '../helpers/fake-app-server.ts';
import { revokeGrantInProcess } from '../helpers/grant-lock-process.ts';
import { emptySidecar, noProfiles, noRecord } from '../helpers/no-profiles-policy.ts';
import {
  CLI_TS,
  cleanupHub,
  connectAndHello,
  isolatedEnv,
  makeIsolatedDirs,
  pollUntil,
  spawnDaemon,
} from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const THREAD_A = '01950000-0000-7000-8000-0000000000aa';
const THREAD_B = '01950000-0000-7000-8000-0000000000bb';

const isAck = (m: ProtocolMessage): m is HelloAckMessage => m.type === 'hello_ack';
const isList = (m: ProtocolMessage): m is SessionListResponseMessage =>
  m.type === 'session_list_response';
const isQuestion = (m: ProtocolMessage): m is QuestionMessage => m.type === 'question';
const isResolved = (m: ProtocolMessage): m is QuestionResolvedMessage =>
  m.type === 'question_resolved';
const isSystemNotice = (m: ProtocolMessage): m is StructuredAgentOutputMessage =>
  m.type === 'structured_agent_output' && m.message.sender === 'system';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function chatSubmitRequest(
  sessionId: string,
  threadId: string,
  seq: number,
  content: string,
): ChatSubmitRequest {
  return {
    type: 'chat_submit_request',
    id: generateId(),
    timestamp: new Date().toISOString(),
    sessionId,
    seq,
    binding: { harness: 'codex', harnessSessionId: threadId },
    content,
  };
}

async function connectAuthenticatedDirect(
  port: number,
  device: Awaited<ReturnType<typeof unlockIdentity>>,
  clientCapabilities?: readonly string[],
) {
  const received: ProtocolMessage[] = [];
  const chatResults: ChatSubmitResult[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  let authed = false;
  let helloed = false;

  ws.onmessage = (event) => {
    const raw = String(event.data);
    try {
      const parsed = JSON.parse(raw) as { type?: string };
      if (parsed.type === 'chat_submit_result') {
        chatResults.push(parsed as ChatSubmitResult);
        return;
      }
    } catch {
      // fall through
    }
    const msg = deserialize(raw);
    if (!msg) return;
    received.push(msg);
    if (msg.type === 'auth_challenge') {
      void sign(device.privateKey, fromBase64(msg.challenge)).then((signature) => {
        ws.send(serialize(createAuthResponse(device.publicKeyRaw, signature, device.fingerprint)));
      });
    } else if (msg.type === 'auth_result' && msg.success) {
      authed = true;
      ws.send(serialize(createHello('signed-direct-test', '2.0.0', { clientCapabilities })));
    } else if (msg.type === 'hello_ack') {
      helloed = true;
    }
  };

  await pollUntil(() => authed && helloed, 10000, 'authenticated direct handshake');
  return {
    ws,
    received,
    chatResults,
    sendRaw: (payload: object) => ws.send(JSON.stringify(payload)),
  };
}

function wireStructuredChatHandlers(server: FakeAppServer): { turnStarts: unknown[] } {
  const turnStarts: unknown[] = [];
  server.onRequest('thread/read', (params) => {
    const threadId =
      typeof params === 'object' && params !== null
        ? (params as Record<string, unknown>)['threadId']
        : THREAD_A;
    return {
      thread: {
        id: threadId,
        ephemeral: false,
        parentThreadId: null,
        status: { type: 'idle' },
      },
    };
  });
  server.onRequest('turn/start', (params) => {
    turnStarts.push(params);
    return { turn: { id: generateId() } };
  });
  return { turnStarts };
}

describe('pushHarnessBindingCommit unit guards and scoping', () => {
  test('scopes capabilities per connection, isolates send failures, and skips invalid/retired commits', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-codex-push-')));
    const registry = new SessionRegistry();
    const store = new SessionStore(path.join(root, 'sessions.json'));
    const bindingStore = new SessionBindingStore(store);
    const discovery = new TranscriptDiscovery({ projectsDir: path.join(root, 'transcripts') });
    cleanups.push(async () => {
      await registry.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const sessionId = generateId();
    const connSigned = generateId();
    const connPlain = generateId();
    const connFailing = generateId();
    const sent = new Map<UUID, ProtocolMessage[]>();
    const broadcasts: ProtocolMessage[] = [];

    registry.registerSession(
      sessionId,
      root,
      new PTYSession({ command: '/bin/cat', cwd: root }),
      new MessageAPI({ sessionId }),
      true,
    );
    registry.attachConnection(sessionId, connFailing);
    registry.attachConnection(sessionId, connSigned);
    registry.attachConnection(sessionId, connPlain);

    bindingStore.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: null,
      harness: 'codex',
      harnessSessionId: null,
      projectPath: root,
      port: 18766,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
    });

    const committed = store.updateHarnessIdentity(sessionId, 'codex', THREAD_A);
    expect(committed).not.toBeNull();

    const makeDeps = () => ({
      profiles: noProfiles,
      sidecar: emptySidecar,
      profileOfSession: noRecord,
      withholdTranscriptPaths: false,
      sessionRegistry: registry,
      bindingStore,
      transcriptDiscovery: discovery,
      harness: { transcriptPath: () => null },
      currentOwnedSession: () => {
        const identity = bindingStore.getIdentity(sessionId);
        return identity
          ? { sessionId, claudeSessionId: null, identity, transcriptPath: null }
          : null;
      },
      currentPort: () => 18766,
      getLivePorts: () => [18766, 18770],
      buildHelloAck: (
        connId: UUID,
        sid: UUID,
        current: {
          readonly identity: {
            readonly harness: 'codex' | 'claude' | 'opencode' | 'agy';
            readonly harnessSessionId: string | null;
          };
          readonly transcriptPath: string | null;
        },
      ) =>
        createConnectionHello(
          {
            capabilitiesForConnection: (id: UUID) =>
              id === connSigned ? ['workspaces', STRUCTURED_CHAT_CAPABILITY] : ['workspaces'],
            harnesses: () => ['codex' as const],
            remiVersion: '0.9.6-test',
          },
          connId,
          sid,
          {
            attachState: 'attached',
            binding: { identity: current.identity, transcriptPath: current.transcriptPath },
          },
        ),
      send: (id: UUID, msg: ProtocolMessage) => {
        if (id === connFailing) throw new Error('simulated dead socket');
        const list = sent.get(id) ?? [];
        list.push(msg);
        sent.set(id, list);
        return true;
      },
      broadcast: (msg: ProtocolMessage) => broadcasts.push(msg),
    });

    // Guard checks: null commit, mismatched sessionId, mismatched threadId emit nothing.
    pushHarnessBindingCommit(makeDeps(), sessionId, THREAD_A, null);
    pushHarnessBindingCommit(makeDeps(), sessionId, THREAD_B, committed);
    pushHarnessBindingCommit(makeDeps(), generateId(), THREAD_A, committed);
    expect(sent.size).toBe(0);
    expect(broadcasts).toHaveLength(0);

    // Valid commit: connFailing throws without blocking connSigned, connPlain, or the broadcast.
    expect(() =>
      pushHarnessBindingCommit(makeDeps(), sessionId, THREAD_A, committed),
    ).not.toThrow();

    const signedAcks = (sent.get(connSigned) ?? []).filter(isAck);
    const plainAcks = (sent.get(connPlain) ?? []).filter(isAck);
    expect(signedAcks).toHaveLength(1);
    expect(plainAcks).toHaveLength(1);
    expect(signedAcks[0]).toMatchObject({
      sessionId,
      harness: 'codex',
      harnessSessionId: THREAD_A,
      attachState: 'attached',
    });
    expect(signedAcks[0]?.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);
    expect(plainAcks[0]).toMatchObject({
      sessionId,
      harness: 'codex',
      harnessSessionId: THREAD_A,
      attachState: 'attached',
    });
    expect(plainAcks[0]?.capabilities).not.toContain(STRUCTURED_CHAT_CAPABILITY);

    expect(broadcasts).toHaveLength(1);
    const listBroadcast = broadcasts[0] as SessionListResponseMessage;
    expect(listBroadcast.type).toBe('session_list_response');
    expect(listBroadcast.daemonPorts).toEqual([18770]);
    expect(listBroadcast.sessions[0]).toMatchObject({
      sessionId,
      harness: 'codex',
      harnessSessionId: THREAD_A,
    });

    // Retired/closed session emits nothing.
    sent.clear();
    broadcasts.length = 0;
    await registry.shutdown();
    pushHarnessBindingCommit(makeDeps(), sessionId, THREAD_A, committed);
    expect(sent.size).toBe(0);
    expect(broadcasts).toHaveLength(0);
  });
});

test('a signed Antigravity session pushes model support when its first conversation binds', async () => {
  const { home, work } = makeIsolatedDirs();
  const remiDir = path.join(home, '.remi');
  fs.mkdirSync(remiDir, { recursive: true, mode: 0o700 });
  const trust = new IdentityStore(remiDir);
  await trust.generate();
  const device = await unlockIdentity(await createIdentity());
  await trust.addAuthorizedKey(device.publicKeyRaw, 'model-selection-device');
  const agents = installFakeAgents(home, {});
  const release = path.join(work, 'bind-now');
  const hooked = path.join(work, 'hooked');
  fs.writeFileSync(
    path.join(home, 'fake-bin', 'agy'),
    `#!/usr/bin/env bun
import fs from 'node:fs';
while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(20);
const hooks = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'));
const key = Object.keys(hooks).find((name) => name.startsWith('remi-bridge-'));
const command = hooks[key].SessionStart[0].command;
const id = ${JSON.stringify(THREAD_A)};
const result = Bun.spawnSync(['/bin/sh', '-c', command], {
  stdin: Buffer.from(JSON.stringify({ hookEventName: 'SessionStart', conversationId: id, rootConversationId: id })),
});
fs.writeFileSync(${JSON.stringify(hooked)}, String(result.exitCode));
await Bun.sleep(30000);
`,
    { mode: 0o755 },
  );
  const port = await reserveRange(1, 50, '127.0.0.1');
  const proc = Bun.spawn(
    [
      process.execPath,
      CLI_TS,
      '--daemon',
      '--port',
      String(port),
      '--no-relay',
      '--no-telegram',
      '--no-mdns',
      '--auth',
      '--harness',
      'agy',
    ],
    {
      cwd: work,
      env: isolatedEnv(home, agents.env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const output = { text: '' };
  collect(proc.stdout, output);
  collect(proc.stderr, output);
  cleanups.push(() => cleanupHub({ proc, home, work, port }));
  await pollUntil(
    () => {
      if (proc.exitCode !== null) throw new Error(output.text);
      return (
        fs.existsSync(path.join(work, '.agents', 'hooks.json')) &&
        output.text.includes('WebSocket adapter listening')
      );
    },
    10000,
    'Antigravity session listener and hooks',
  );
  const client = await connectAuthenticatedDirect(port, device, [SESSION_CONTROLS_CAPABILITY]);
  cleanups.push(async () => client.ws.close());
  const initial = client.received.find(isAck);
  expect(initial).toMatchObject({
    harness: 'agy',
    harnessSessionId: null,
    attachState: 'attached',
  });
  expect(initial).not.toHaveProperty('composerModelSelection');

  fs.writeFileSync(release, '');
  await pollUntil(() => fs.existsSync(hooked), 5000, 'SessionStart hook exit');
  expect(fs.readFileSync(hooked, 'utf8')).toBe('0');
  await pollUntil(
    () =>
      client.received.some(
        (message) =>
          isAck(message) &&
          message.harnessSessionId === THREAD_A &&
          message.composerModelSelection === 'message',
      ),
    5000,
    'pushed Antigravity hello_ack with model selection',
  );
}, 30000);

describe('Direct live Codex binding propagation', () => {
  test('non-TLS --no-auth daemon pushes hello_ack + session_list_response on async bind without granting structured_chat', async () => {
    const { home, work } = makeIsolatedDirs();
    const agents = installFakeAgents(home, { codex: true });
    const server = FakeAppServer.start();
    const spawned = await spawnDaemon(home, work, { ...agents.env, CODEX_HOME: server.codexHome }, [
      '--harness',
      'codex',
    ]);
    const output = { text: '' };
    collect(spawned.proc.stdout, output);
    collect(spawned.proc.stderr, output);
    cleanups.push(async () => {
      await cleanupHub({ proc: spawned.proc, home, work, port: spawned.port });
      await server.stop();
    });

    await pollUntil(
      () => {
        const id = server.clientIds()[0];
        return id !== undefined && server.framesFrom(id).some((f) => f['method'] === 'initialized');
      },
      20000,
      'fake app-server initialized',
    );

    const client = await connectAndHello(spawned.port);
    cleanups.push(async () => client.ws.close());

    const initialAck = client.received.find(isAck);
    expect(initialAck).toBeDefined();
    expect(initialAck?.harness).toBe('codex');
    expect(initialAck?.harnessSessionId).toBeNull();
    expect(initialAck?.attachState).toBe('attached');
    expect(initialAck?.capabilities).not.toContain(STRUCTURED_CHAT_CAPABILITY);
    const sessionId = initialAck?.sessionId as string;

    const ackCountBefore = client.received.filter(isAck).length;
    const listCountBefore = client.received.filter(isList).length;

    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_A,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_A);

    await pollUntil(
      () =>
        client.received.filter(isAck).length > ackCountBefore &&
        client.received.filter(isList).length > listCountBefore,
      10000,
      'pushed hello_ack and session_list_response on non-TLS daemon',
    );

    const pushedAck = client.received.filter(isAck).at(-1) as HelloAckMessage;
    expect(pushedAck.sessionId).toBe(sessionId);
    expect(pushedAck.harness).toBe('codex');
    expect(pushedAck.harnessSessionId).toBe(THREAD_A);
    expect(pushedAck.attachState).toBe('attached');
    expect('claudeSessionId' in pushedAck).toBe(false);
    expect(pushedAck.capabilities).not.toContain(STRUCTURED_CHAT_CAPABILITY);

    const pushedList = client.received.filter(isList).at(-1) as SessionListResponseMessage;
    const own = pushedList.sessions.find((s) => s.sessionId === sessionId);
    expect(own).toMatchObject({
      sessionId,
      harness: 'codex',
      harnessSessionId: THREAD_A,
    });
  }, 60000);

  test('signed Direct daemon pushes binding + rotation, scopes structured_chat, releases old cards, and refuses pre-bind and stale-thread submits', async () => {
    const { home, work } = makeIsolatedDirs();
    const remiDir = path.join(home, '.remi');
    fs.mkdirSync(remiDir, { recursive: true, mode: 0o700 });
    const trust = new IdentityStore(remiDir);
    await trust.generate();
    const device = await unlockIdentity(await createIdentity());
    await trust.addAuthorizedKey(device.publicKeyRaw, 'signed-direct-device');

    const agents = installFakeAgents(home, { codex: true });
    const server = FakeAppServer.start();
    const { turnStarts } = wireStructuredChatHandlers(server);
    const port = await reserveRange(1, 50, '127.0.0.1');
    const proc = Bun.spawn(
      [
        process.execPath,
        CLI_TS,
        '--daemon',
        '--port',
        String(port),
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--auth',
        '--harness',
        'codex',
      ],
      {
        cwd: work,
        env: isolatedEnv(home, { ...agents.env, CODEX_HOME: server.codexHome }),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const output = { text: '' };
    collect(proc.stdout, output);
    collect(proc.stderr, output);
    cleanups.push(async () => {
      await cleanupHub({ proc, home, work, port });
      await server.stop();
    });

    await pollUntil(
      () => {
        if (proc.exitCode !== null)
          throw new Error(`Signed daemon exited early (${proc.exitCode}): ${output.text}`);
        const id = server.clientIds()[0];
        return id !== undefined && server.framesFrom(id).some((f) => f['method'] === 'initialized');
      },
      20000,
      'signed daemon initialized',
    );

    const client = await connectAuthenticatedDirect(port, device);
    cleanups.push(async () => client.ws.close());

    const initialAck = client.received.find(isAck) as HelloAckMessage;
    const sessionId = initialAck.sessionId as string;
    expect(initialAck.harness).toBe('codex');
    expect(initialAck.harnessSessionId).toBeNull();
    expect(initialAck.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);

    // Pre-bind submit must be refused with zero turn/start RPCs.
    const preBindReq = chatSubmitRequest(sessionId, THREAD_A, 1, 'before bind');
    client.sendRaw(preBindReq);
    await pollUntil(
      () => client.chatResults.some((r) => r.requestId === preBindReq.id),
      5000,
      'pre-bind refusal',
    );
    expect(client.chatResults.find((r) => r.requestId === preBindReq.id)).toMatchObject({
      outcome: 'refused',
    });
    expect(turnStarts).toHaveLength(0);

    // First bind: automatically pushed.
    const acksBeforeBind = client.received.filter(isAck).length;
    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_A,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_A);

    await pollUntil(
      () => client.received.filter(isAck).length > acksBeforeBind,
      10000,
      'pushed hello_ack on first bind',
    );
    const boundAck = client.received.filter(isAck).at(-1) as HelloAckMessage;
    expect(boundAck.harnessSessionId).toBe(THREAD_A);
    expect(boundAck.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);

    // Wait for attach so approval card can arrive on THREAD_A.
    await pollUntil(
      () => output.text.includes(`attached to thread ${THREAD_A.slice(-8)}`),
      10000,
      'attached to thread A',
    );

    // Valid submit on bound THREAD_A succeeds.
    const boundReq = chatSubmitRequest(sessionId, THREAD_A, 2, 'after bind');
    client.sendRaw(boundReq);
    await pollUntil(
      () => client.chatResults.some((r) => r.requestId === boundReq.id),
      5000,
      'bound submit accepted',
    );
    expect(client.chatResults.find((r) => r.requestId === boundReq.id)).toMatchObject({
      outcome: 'accepted',
      method: 'turn/start',
    });
    expect(turnStarts).toHaveLength(1);

    // Create a pending approval card on THREAD_A before rotating.
    server.request(
      commandApprovalRequest(THREAD_A, 'echo rotate-check', { cwd: fs.realpathSync(work) }),
      THREAD_A,
    );
    await pollUntil(() => client.received.some(isQuestion), 10000, 'approval card on thread A');
    const cardId = (client.received.find(isQuestion) as QuestionMessage).question.id;

    // ThreadTracker refuses rotation while the tracked thread is active; transition to idle first.
    server.emit(threadStatusFrame(THREAD_A, { type: 'idle' }), { threadId: THREAD_A });

    // Rotate THREAD_A -> THREAD_B.
    const acksBeforeRotate = client.received.filter(isAck).length;
    const listsBeforeRotate = client.received.filter(isList).length;
    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_B,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_B);

    await pollUntil(
      () =>
        client.received.filter(isAck).length > acksBeforeRotate &&
        client.received.filter(isList).length > listsBeforeRotate &&
        client.received.some((m) => isResolved(m) && m.questionId === cardId) &&
        client.received.some(
          (m) => isSystemNotice(m) && m.message.content.includes('follows a new Codex thread'),
        ),
      10000,
      'rotation push, card release, and system notice',
    );

    const rotatedAck = client.received.filter(isAck).at(-1) as HelloAckMessage;
    expect(rotatedAck.harnessSessionId).toBe(THREAD_B);
    const resolved = client.received.find((m) => isResolved(m) && m.questionId === cardId) as
      | QuestionResolvedMessage
      | undefined;
    expect(resolved?.resolvedBy).toBe('harness');

    // Stale-thread submit for THREAD_A must be refused with zero additional turn/start RPCs.
    const staleReq = chatSubmitRequest(sessionId, THREAD_A, 3, 'stale thread');
    client.sendRaw(staleReq);
    await pollUntil(
      () => client.chatResults.some((r) => r.requestId === staleReq.id),
      5000,
      'stale-thread refusal',
    );
    expect(client.chatResults.find((r) => r.requestId === staleReq.id)).toMatchObject({
      outcome: 'refused',
    });
    expect(turnStarts).toHaveLength(1);
  }, 60000);

  test('auth-on daemon omits structured_chat on pushed hello_ack when the device grant is revoked before bind', async () => {
    const { home, work } = makeIsolatedDirs();
    const remiDir = path.join(home, '.remi');
    fs.mkdirSync(remiDir, { recursive: true, mode: 0o700 });
    const trust = new IdentityStore(remiDir);
    await trust.generate();
    const device = await unlockIdentity(await createIdentity());
    await trust.addAuthorizedKey(device.publicKeyRaw, 'revoked-before-bind');

    const agents = installFakeAgents(home, { codex: true });
    const server = FakeAppServer.start();
    const port = await reserveRange(1, 50, '127.0.0.1');
    const proc = Bun.spawn(
      [
        process.execPath,
        CLI_TS,
        '--daemon',
        '--port',
        String(port),
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--auth',
        '--harness',
        'codex',
      ],
      {
        cwd: work,
        env: isolatedEnv(home, { ...agents.env, CODEX_HOME: server.codexHome }),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const output = { text: '' };
    collect(proc.stdout, output);
    collect(proc.stderr, output);
    cleanups.push(async () => {
      await cleanupHub({ proc, home, work, port });
      await server.stop();
    });

    await pollUntil(
      () => {
        if (proc.exitCode !== null)
          throw new Error(`Signed daemon exited early (${proc.exitCode}): ${output.text}`);
        const id = server.clientIds()[0];
        return id !== undefined && server.framesFrom(id).some((f) => f['method'] === 'initialized');
      },
      20000,
      'signed daemon initialized',
    );

    const client = await connectAuthenticatedDirect(port, device);
    cleanups.push(async () => client.ws.close());

    const initialAck = client.received.find(isAck) as HelloAckMessage;
    expect(initialAck.harness).toBe('codex');
    expect(initialAck.harnessSessionId).toBeNull();
    expect(initialAck.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);

    // Revoke the device grant before the Codex thread binds.
    revokeGrantInProcess(trust, device.fingerprint);
    const acksBeforeBind = client.received.filter(isAck).length;

    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_A,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_A);

    await pollUntil(
      () => client.received.filter(isAck).length > acksBeforeBind,
      10000,
      'pushed hello_ack after grant revocation',
    );
    const pushedAck = client.received.filter(isAck).at(-1) as HelloAckMessage;
    expect(pushedAck.harness).toBe('codex');
    expect(pushedAck.harnessSessionId).toBe(THREAD_A);
    expect(pushedAck.capabilities).not.toContain(STRUCTURED_CHAT_CAPABILITY);
  }, 60000);
});

describe('Encrypted Relay live Codex binding propagation', () => {
  test('attached Relay peer gets pushed child hello_ack without retiring sequence owner; unattached peer gets refreshed list; rotation propagates', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-relay-codex-bind-'));
    const remiHome = path.join(root, 'state');
    const work = path.join(root, 'work');
    fs.mkdirSync(remiHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });

    const agents = installFakeAgents(root, { codex: true });
    const server = FakeAppServer.start();
    const { turnStarts } = wireStructuredChatHandlers(server);
    server.onRequest('account/read', () => ({ account: null, requiresOpenaiAuth: false }));
    server.onRequest('model/list', () => ({
      data: [
        {
          id: 'configured',
          hidden: false,
          displayName: 'Configured',
          isDefault: true,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        },
      ],
      nextCursor: null,
    }));

    const trust = new IdentityStore(remiHome);
    await trust.generate();
    const devices = new RelayDeviceStore(remiHome, trust);
    const [peer1Key, peer2Key] = await Promise.all([
      relayV2.generateIdentity(),
      relayV2.generateIdentity(),
    ]);
    for (const key of [peer1Key, peer2Key]) {
      const pubB64 = Buffer.from(key.signer.publicKey).toString('base64');
      await trust.addAuthorizedKey(pubB64, 'relay-codex-peer');
      await devices.add(pubB64, 'relay-codex-peer');
    }
    const machineIdentity = await trust.unlock();
    const machineKey = new Uint8Array(Buffer.from(machineIdentity.publicKeyRaw, 'base64'));
    const rid = await relayV2.ridOf(machineKey);

    const worker = await startWorker();
    const hubPort = await reserveRange(1, 50, '127.0.0.1');
    const childPort = await reserveRange(1, 50, '127.0.0.1');
    fs.writeFileSync(
      path.join(remiHome, 'config.toml'),
      `[daemon]\nbase_port = ${hubPort}\n[network]\nrelay = true\nsignaling_url = "${worker.wsUrl}"\n`,
    );

    const baseEnv = {
      ...agents.env,
      HOME: root,
      REMI_HOME: remiHome,
      TMPDIR: os.tmpdir(),
      CODEX_HOME: server.codexHome,
    };

    const hubProc = Bun.spawn(
      [process.execPath, '--no-env-file', CLI_TS, 'serve', '--no-mdns', '--no-telegram'],
      { cwd: work, env: baseEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    const hubOut = { text: '' };
    collect(hubProc.stdout, hubOut);
    collect(hubProc.stderr, hubOut);

    const childProc = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        CLI_TS,
        '--daemon',
        '--port',
        String(childPort),
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--harness',
        'codex',
      ],
      { cwd: work, env: baseEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    const childOut = { text: '' };
    collect(childProc.stdout, childOut);
    collect(childProc.stderr, childOut);

    const sockets: Socket[] = [];
    const channels: relayV2.Channel[] = [];
    cleanups.push(async () => {
      for (const s of sockets) s.close();
      await Promise.all(channels.map((c) => c.transportClosed()));
      for (const p of [childProc, hubProc]) {
        if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM');
      }
      await Promise.race([Promise.all([childProc.exited, hubProc.exited]), Bun.sleep(3000)]);
      for (const p of [childProc, hubProc]) {
        if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
      }
      await Promise.all([childProc.exited, hubProc.exited]);
      await worker.stop();
      await server.stop();
      fs.rmSync(root, { recursive: true, force: true });
    });

    await pollUntil(
      () => hubOut.text.includes('Relay control admitted'),
      15000,
      'hub relay control admitted',
    );
    await pollUntil(
      () => {
        const id = server.clientIds()[0];
        return id !== undefined && server.framesFrom(id).some((f) => f['method'] === 'initialized');
      },
      20000,
      'codex child initialized against fake app-server',
    );

    async function openRelayPeer(signer: relayV2.Signer, label: string, controls = false) {
      const socket = await Socket.open(clientUrl(worker, Buffer.from(rid).toString('hex')));
      sockets.push(socket);
      await admit(socket, { signer, publicKey: signer.publicKey }, 'client', rid);
      await socket.json();
      await socket.json();
      const start = await relayV2.clientStart(
        {
          machinePublicKey: machineKey,
          device: signer,
          mode: 'resume',
          random: relayV2.systemRandom,
        },
        Date.now(),
      );
      socket.sendText(start.hello);
      const auth = await start.onHelloAck(await socket.text(), Date.now());
      socket.sendText(auth.auth);
      const channel = await auth.onReady(await socket.text(), Date.now(), {
        emit: (bytes) => socket.sendBinary(bytes),
        close: (code) => socket.close(code),
      });
      channels.push(channel);
      const received: ProtocolMessage[] = [];
      const chatResults: ChatSubmitResult[] = [];
      const decoder = new TextDecoder();
      void (async () => {
        while (!socket.isClosed) {
          let raw: Uint8Array;
          try {
            raw = await socket.binary();
          } catch {
            break;
          }
          const plain = await channel.receive(raw).catch(() => null);
          if (!plain) break;
          const text = decoder.decode(plain);
          try {
            const parsed = JSON.parse(text) as { type?: string };
            if (parsed.type === 'chat_submit_result') {
              chatResults.push(parsed as ChatSubmitResult);
              continue;
            }
          } catch {
            // fall through
          }
          const msg = deserialize(text);
          if (msg) received.push(msg);
        }
      })();
      const send = async (msg: ProtocolMessage | ChatSubmitRequest) => {
        await channel.send(new TextEncoder().encode(JSON.stringify(msg)));
      };
      await send(
        createHello(label, '2.0.0', {
          ...(controls && { clientCapabilities: [SESSION_CONTROLS_CAPABILITY] }),
        }),
      );
      await pollUntil(
        () => received.some((m) => isAck(m) && m.sessionId === null),
        8000,
        `${label} machine hello_ack`,
      );
      return { socket, channel, received, chatResults, send };
    }

    const peer1 = await openRelayPeer(peer1Key.signer, 'relay-attached', true);
    const peer2 = await openRelayPeer(peer2Key.signer, 'relay-unattached');

    // Both peers discover the live Codex child via session_list_request.
    const listReq1 = createSessionListRequest(false);
    const listReq2 = createSessionListRequest(false);
    await Promise.all([peer1.send(listReq1), peer2.send(listReq2)]);
    await pollUntil(
      () =>
        peer1.received.some(
          (m) => isList(m) && m.requestId === listReq1.id && m.sessions.length > 0,
        ) &&
        peer2.received.some(
          (m) => isList(m) && m.requestId === listReq2.id && m.sessions.length > 0,
        ),
      10000,
      'initial relay session lists',
    );
    const list1 = peer1.received.find(
      (m): m is SessionListResponseMessage => isList(m) && m.requestId === listReq1.id,
    ) as SessionListResponseMessage;
    const codexRow = list1.sessions.find((s) => s.harness === 'codex');
    expect(codexRow).toBeDefined();
    expect(codexRow?.harnessSessionId).toBeUndefined();
    const codexSessionId = codexRow?.sessionId as string;

    // Peer 1 attaches to the Codex child; Peer 2 remains unattached.
    await peer1.send(createHello('relay-attached', '2.0.0', { resumeSessionId: codexSessionId }));
    await pollUntil(
      () => peer1.received.some((m) => isAck(m) && m.sessionId === codexSessionId),
      10000,
      'peer1 initial child hello_ack',
    );
    const peer1InitialAck = peer1.received.find(
      (m): m is HelloAckMessage => isAck(m) && m.sessionId === codexSessionId,
    ) as HelloAckMessage;
    expect(peer1InitialAck.harness).toBe('codex');
    expect(peer1InitialAck.harnessSessionId).toBeNull();
    expect(peer1InitialAck.attachState).toBe('attached');
    expect(peer1InitialAck.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);

    const peer1ChildAcksBefore = peer1.received.filter(
      (m) => isAck(m) && m.sessionId === codexSessionId,
    ).length;
    const peer2ListsBefore = peer2.received.filter(isList).length;

    // Emit first thread bind on FakeAppServer.
    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_A,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_A);

    // Peer 1 gets pushed child hello_ack; Peer 2 gets refreshed aggregate session_list_response.
    await pollUntil(
      () =>
        peer1.received.filter((m) => isAck(m) && m.sessionId === codexSessionId).length >
          peer1ChildAcksBefore &&
        peer2.received
          .filter(isList)
          .slice(peer2ListsBefore)
          .some((l) =>
            l.sessions.some(
              (s) => s.sessionId === codexSessionId && s.harnessSessionId === THREAD_A,
            ),
          ),
      15000,
      'relay async bind propagation to attached and unattached peers',
    );

    expect(peer1.received.find(isAck)?.capabilities).toContain(SESSION_CONTROLS_CAPABILITY);
    const choices = createSessionChoicesRequest('default', 'codex');
    await peer1.send(choices);
    await pollUntil(
      () =>
        peer1.received.some(
          (m) =>
            m.type === 'session_choices_response' &&
            m.requestId === choices.id &&
            m.status === 'listed' &&
            m.models[0]?.id === 'configured',
        ),
      8000,
      'relayed catalog',
    );
    const invalidChoice = createCreateSessionRequest(work, { harness: 'codex', model: 'missing' });
    await peer1.send(invalidChoice);
    await pollUntil(
      () =>
        peer1.received.some(
          (m) =>
            m.type === 'create_session_response' &&
            m.requestId === invalidChoice.id &&
            m.code === 'CHOICE_UNAVAILABLE',
        ),
      8000,
      'relayed choice validation',
    );
    await peer2.send(createSessionChoicesRequest('default', 'codex'));
    await pollUntil(
      () => peer2.received.some((m) => m.type === 'error' && m.code === 'UNSUPPORTED'),
      8000,
      'legacy relay peer cannot ask',
    );
    expect(peer2.received.some((m) => m.type === 'session_choices_response')).toBe(false);

    server.emit(
      {
        method: 'thread/settings/updated',
        params: { threadId: THREAD_A, threadSettings: { model: 'configured', effort: 'low' } },
      },
      { broadcast: true },
    );
    await pollUntil(
      () =>
        peer1.received.some(
          (m) =>
            isList(m) &&
            m.sessions.some((s) => s.sessionId === codexSessionId && s.controls?.effort === 'low'),
        ),
      8000,
      'live configured controls in an aggregate list',
    );
    const acksBeforeReopen = peer1.received.length;
    await peer1.send(createHello('relay-attached', '2.0.0', { resumeSessionId: codexSessionId }));
    await pollUntil(
      () =>
        peer1.received
          .slice(acksBeforeReopen)
          .some((m) => isAck(m) && m.sessionId === codexSessionId),
      8000,
      'hello_ack of the reopened child',
    );
    const reopenedAck = peer1.received
      .slice(acksBeforeReopen)
      .find((m): m is HelloAckMessage => isAck(m) && m.sessionId === codexSessionId);
    expect(reopenedAck?.controls).toEqual({ model: { id: 'configured' }, effort: 'low' });
    const oldListAfterControls = createSessionListRequest(false);
    await peer2.send(oldListAfterControls);
    await pollUntil(
      () =>
        peer2.received.some(
          (m) =>
            isList(m) &&
            m.requestId === oldListAfterControls.id &&
            m.sessions.some((s) => s.sessionId === codexSessionId && s.controls === undefined),
        ),
      8000,
      'legacy relay row without controls',
    );

    const peer1BoundAck = peer1.received
      .filter((m): m is HelloAckMessage => isAck(m) && m.sessionId === codexSessionId)
      .at(-1) as HelloAckMessage;
    expect(peer1BoundAck.harness).toBe('codex');
    expect(peer1BoundAck.harnessSessionId).toBe(THREAD_A);
    expect(peer1BoundAck.attachState).toBe('attached');
    expect(peer1BoundAck.capabilities).toContain(STRUCTURED_CHAT_CAPABILITY);
    // Unattached Peer 2 did NOT receive any child hello_ack.
    expect(peer2.received.some((m) => isAck(m) && m.sessionId === codexSessionId)).toBe(false);

    // Prove the child sequence owner on Peer 1 is intact: submit on the same Relay channel.
    const submit1 = chatSubmitRequest(codexSessionId, THREAD_A, 1, 'relay after auto-bind');
    await peer1.send(submit1);
    await pollUntil(
      () => peer1.chatResults.some((r) => r.requestId === submit1.id),
      8000,
      'relay chat_submit_result after auto-bind',
    );
    expect(peer1.chatResults.find((r) => r.requestId === submit1.id)).toMatchObject({
      outcome: 'accepted',
      method: 'turn/start',
      seq: 1,
    });
    expect(peer1.socket.isClosed).toBe(false);
    expect(turnStarts).toHaveLength(1);

    // Wait for attach to THREAD_A, then transition to idle before rotating.
    await pollUntil(
      () => childOut.text.includes(`attached to thread ${THREAD_A.slice(-8)}`),
      10000,
      'codex child attached to thread A',
    );
    server.emit(threadStatusFrame(THREAD_A, { type: 'idle' }), { threadId: THREAD_A });

    // Rotate THREAD_A -> THREAD_B and verify propagation on Relay without retiring the channel.
    const peer1AcksBeforeRot = peer1.received.filter(
      (m) => isAck(m) && m.sessionId === codexSessionId,
    ).length;
    const peer2ListsBeforeRot = peer2.received.filter(isList).length;

    server.emit(
      threadStartedFrame('tui', {
        id: THREAD_B,
        cwd: fs.realpathSync(work),
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    server.createRollout(THREAD_B);

    await pollUntil(
      () =>
        peer1.received.filter((m) => isAck(m) && m.sessionId === codexSessionId).length >
          peer1AcksBeforeRot &&
        peer1.received.some(
          (m) => isSystemNotice(m) && m.message.content.includes('follows a new Codex thread'),
        ) &&
        peer2.received
          .filter(isList)
          .slice(peer2ListsBeforeRot)
          .some((l) =>
            l.sessions.some(
              (s) => s.sessionId === codexSessionId && s.harnessSessionId === THREAD_B,
            ),
          ),
      15000,
      'relay rotation propagation',
    );

    const peer1RotatedAck = peer1.received
      .filter((m): m is HelloAckMessage => isAck(m) && m.sessionId === codexSessionId)
      .at(-1) as HelloAckMessage;
    expect(peer1RotatedAck.harnessSessionId).toBe(THREAD_B);
    expect(peer1.socket.isClosed).toBe(false);
  }, 60000);
});
