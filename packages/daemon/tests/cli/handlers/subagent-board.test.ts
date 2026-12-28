/**
 * M2, a delegated worker on the Board, through the daemon's real ingress: a real signed
 * `WebSocketAdapter`, `IdentityStore`, `SessionRegistry` with a real PTY launch, a real
 * `DelegatedSession` bound over an in-process hub channel, its real `SessionInbox`, the real
 * `SubagentControlService`, and the real Board module cli.ts wires. Only the harness writer is the
 * test's (it records writes and can hold one open), as in the M1 delegation tests.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  SUBAGENT_BOARD_CAPABILITY,
  type SubagentControlAction,
  type UUID,
  createAuthResponse,
  createHello,
  createIdentity,
  createPong,
  createSubagentControlRequest,
  createSubagentControlResult,
  deserialize,
  fromBase64,
  generateId,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { WebSocketAdapter } from '../../../src/adapters/websocket-adapter';
import { MessageAPI } from '../../../src/api/message-api';
import { Authenticator } from '../../../src/auth/authenticator';
import { IdentityStore } from '../../../src/auth/identity-store';
import {
  createConnectionHandlers,
  createConnectionHello,
} from '../../../src/cli/handlers/connection-events';
import { buildSessionList } from '../../../src/cli/handlers/session-list-entries';
import { createSubagentBoard } from '../../../src/cli/handlers/subagent-board-events';
import { SubagentControlService } from '../../../src/cli/handlers/subagent-control-events';
import { __resetSessionStateForTests, setPrimarySessionId } from '../../../src/cli/session-state';
import type { LaunchFrame } from '../../../src/mcp/child-channel';
import { DelegatedSession, type IpcPort } from '../../../src/mcp/delegated-session';
import { PTYSession } from '../../../src/pty';
import type { InboxWriter } from '../../../src/session/session-inbox';
import { SessionRegistry } from '../../../src/session/session-registry';
import { findTestPort, pollUntil } from '../../integration/hub-test-utils';

const NONCE = 'launch-nonce';
const PARENT = '22222222-2222-4222-8222-222222222222' as UUID;

/** The daemon's end of the hub channel: what it sends is recorded, what the hub sends is delivered. */
class Port extends EventEmitter implements IpcPort {
  readonly sent: Array<Record<string, unknown>> = [];
  connected = true;
  send = (message: unknown): boolean => {
    this.sent.push(message as Record<string, unknown>);
    return true;
  };
  disconnect = (): void => {
    this.connected = false;
  };
  deliver(message: Record<string, unknown>): void {
    this.emit('message', message);
  }
}

const launch = (role: 'parent' | 'child'): LaunchFrame => ({
  t: 'launch',
  v: 1,
  nonce: NONCE,
  role,
  hostArgs: [],
});

interface Client {
  readonly id: UUID;
  readonly ws: WebSocket;
  readonly seen: ProtocolMessage[];
  control(action: SubagentControlAction, sessionId?: UUID, requestId?: UUID): UUID;
  result(requestId: UUID): Promise<ProtocolMessage & { type: 'subagent_control_result' }>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function rig(options: { parent?: string | null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'remi-board-')));
  const registry = new SessionRegistry();
  const sessionId = generateId();
  const pty = new PTYSession({ command: '/bin/cat', args: [], cwd: root });
  await pty.start();
  registry.registerSession(sessionId, root, pty, new MessageAPI({ sessionId }), true);
  const trust = new IdentityStore(join(root, 'auth'));
  await trust.generate();
  const device = await createIdentity();
  const unlocked = await unlockIdentity(device);
  await trust.addAuthorizedKey(device.publicKey, 'board device');
  // A second owner-approved device, for a client whose grant stays while the first one's goes.
  const other = await createIdentity();
  const otherUnlocked = await unlockIdentity(other);
  await trust.addAuthorizedKey(other.publicKey, 'other device');

  // The harness writer: ready, records each write, and can hold one write open.
  const writes: string[] = [];
  let hold: PromiseWithResolvers<void> | null = null;
  const outcome = { next: 'accepted' as 'accepted' | 'uncertain' | 'partial' };
  const writer: InboxWriter = {
    incarnation: () => 'writer',
    readiness: () => 'ready',
    write: async (text, guard, claim) => {
      if (guard() !== null) return { kind: 'refused', code: 'unavailable' };
      claim();
      if (hold) await hold.promise;
      writes.push(text);
      if (outcome.next === 'uncertain') throw new Error('the write was lost after its effect');
      if (outcome.next === 'partial') return { kind: 'partial' };
      return { kind: 'accepted', method: 'pty' };
    },
  };
  const hidden = new Set<string>();
  const incarnation = { now: 'p|r1' };
  const port = new Port();
  const holder: { adapter?: WebSocketAdapter } = {};
  let delegation: DelegatedSession | null = null;
  const states: Array<{ parentSessionId: string | null; humanActive: boolean } | null> = [];
  const boardSends: Array<{ connectionId: UUID; message: ProtocolMessage }> = [];
  const board = createSubagentBoard({
    delegation: () => delegation,
    connections: () => holder.adapter?.directConnections() ?? [],
    sessionOfConnection: (id) => registry.getSessionForConnection(id)?.sessionId,
    isHidden: (id) => hidden.has(id),
    send: (id, message) => {
      boardSends.push({ connectionId: id, message });
      holder.adapter?.sendRaw(id, message);
    },
  });
  const session: DelegatedSession = new DelegatedSession({
    port,
    launch: launch('child'),
    sessionId,
    incarnation: () => incarnation.now,
    writer,
    log: () => {},
    onStateChange: () => {
      states.push(session.boardState());
      board.publishState(session);
    },
    onAgentInput: (text, method) => board.recordAgentInput(session, text, method),
  });
  delegation = session;
  const service = new SubagentControlService({
    identityStore: trust,
    sessions: registry,
    directAdapter: () => holder.adapter,
    target: (id) => board.controlTarget(id),
  });
  setPrimarySessionId(sessionId);
  const connectionHandlers = createConnectionHandlers({
    sessionRegistry: registry,
    currentOwnedSession: () => null,
    harnessId: 'claude',
    hubMode: false,
    harnesses: () => [],
    subagentBoard: (id) => board.boardFor(id),
    afterAttach: (id, attachedSessionId) => board.replayAgentRows(id, attachedSessionId),
    trackConnection: () => {},
    untrackConnection: () => {},
    onConnectionAdded: () => {},
    onConnectionRemoved: () => {},
    cancelOrphanTimeout: () => {},
    send: (id, message) => holder.adapter?.sendRaw(id, message) ?? false,
    remiVersion: 'test',
    onConnectionClosed: (id) => {
      service.forgetConnection(id);
    },
  });
  const connected: UUID[] = [];
  const wsPort = await findTestPort();
  const adapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port: wsPort,
      authenticator: new Authenticator({ identity: await trust.unlock(), identityStore: trust }),
    },
    {
      onConnect(id, metadata) {
        void connectionHandlers.onConnect(id, metadata).then(() => {
          connected.push(id);
        });
      },
      onDisconnect(id, reason) {
        void connectionHandlers.onDisconnect(id, reason);
      },
      onSubagentControl: async (id, target, requestId, action) => {
        await service.handle(id, target, requestId, action, (reply) =>
          adapter.sendRaw(
            id,
            createSubagentControlResult(requestId, target, reply.outcome, reply.humanActive),
          ),
        );
      },
    },
  );
  holder.adapter = adapter;
  await adapter.start();
  const sockets: WebSocket[] = [];
  cleanups.push(async () => {
    for (const ws of sockets) ws.close();
    service.close();
    session.close('test end');
    await adapter.stop();
    await pty.close();
    __resetSessionStateForTests();
    rmSync(root, { recursive: true, force: true });
  });

  // Bind, with the hub naming the parent (or not) at its acknowledgment.
  const binding = session.bind(2_000);
  port.deliver({
    t: 'ack',
    nonce: NONCE,
    ...(options.parent !== null && { parentSessionId: options.parent ?? PARENT }),
  });
  expect(await binding).toBe(true);

  async function connect(
    opts: { board?: boolean; mode?: 'query'; signed?: boolean; other?: boolean } = {},
  ): Promise<Client> {
    const key = opts.other ? other : device;
    const privateKey = opts.other ? otherUnlocked.privateKey : unlocked.privateKey;
    const before = connected.length;
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
    sockets.push(ws);
    const seen: ProtocolMessage[] = [];
    ws.onmessage = async (event) => {
      const message = deserialize(String(event.data));
      if (!message) return;
      seen.push(message);
      if (message.type === 'auth_challenge') {
        ws.send(
          serialize(
            createAuthResponse(
              key.publicKey,
              await sign(privateKey, fromBase64(message.challenge)),
              key.fingerprint,
            ),
          ),
        );
      } else if (message.type === 'auth_result') {
        ws.send(
          serialize(
            createHello(generateId(), 'test', {
              ...(opts.board !== false && { clientCapabilities: [SUBAGENT_BOARD_CAPABILITY] }),
              ...(opts.mode && { mode: opts.mode }),
            }),
          ),
        );
      } else if (message.type === 'ping') ws.send(serialize(createPong(message.id)));
    };
    await pollUntil(() => connected.length > before, 5000, 'signed admission');
    const id = connected[connected.length - 1] as UUID;
    return {
      id,
      ws,
      seen,
      control(action, target, requestId) {
        const request = createSubagentControlRequest(target ?? sessionId, action);
        const sent = requestId ? { ...request, id: requestId } : request;
        ws.send(serialize(sent));
        return sent.id;
      },
      async result(requestId) {
        const find = () =>
          seen.find((m) => m.type === 'subagent_control_result' && m.requestId === requestId);
        await pollUntil(() => find() !== undefined, 5000, 'control result');
        return find() as ProtocolMessage & { type: 'subagent_control_result' };
      },
    };
  }

  const send = (requestId: string, text: string) =>
    session.inbox?.sendAgent(requestId, PARENT, text, Date.now() + 10_000);

  return {
    adapter,
    root,
    registry,
    sessionId,
    session,
    port,
    board,
    service,
    trust,
    device,
    writes,
    hidden,
    incarnation,
    states,
    boardSends,
    outcome,
    connect,
    send,
    holdWrites: () => {
      hold = Promise.withResolvers<void>();
      return hold;
    },
  };
}

const listOf = (r: Awaited<ReturnType<typeof rig>>) =>
  buildSessionList(
    {
      sessionRegistry: r.registry,
      bindingStore: { getIdentity: () => null, get: () => null, listClaudeRecords: () => [] },
      transcriptDiscovery: { discoverProfiledSessions: () => [] },
      harness: { transcriptPath: () => null },
      profiles: () => ({ entries: {} }) as never,
      sidecar: () => ({}) as never,
      profileOfSession: () => null,
      withholdTranscriptPaths: false,
      subagentBoard: (id) => r.board.boardFor(id),
    },
    false,
  ).own;

describe('Board fields on the list and the ack', () => {
  test('a bound worker names its visible parent and latch; a hidden parent is omitted', async () => {
    const r = await rig();
    expect(listOf(r)[0]).toMatchObject({ parentSessionId: PARENT, humanActive: false });
    const ack = createConnectionHello(
      { harnesses: () => [], remiVersion: 'test', subagentBoard: (id) => r.board.boardFor(id) },
      generateId(),
      r.sessionId,
    );
    expect(ack.parentSessionId).toBe(PARENT);
    expect(ack.humanActive).toBe(false);

    r.hidden.add(PARENT);
    const row = listOf(r)[0];
    expect(row?.humanActive).toBe(false);
    expect(row && 'parentSessionId' in row).toBe(false);
  });

  test('a worker bound without a parent id is still a worker, with the fallback for the badge', async () => {
    const r = await rig({ parent: null });
    const row = listOf(r)[0];
    expect(row?.humanActive).toBe(false);
    expect(row && 'parentSessionId' in row).toBe(false);
  });

  test('an orphaned worker (delegation ended) lists as an ordinary session and clears the Board', async () => {
    const r = await rig();
    const client = await r.connect();
    r.session.close('the parent was revoked');
    await pollUntil(
      () => client.seen.some((m) => m.type === 'subagent_session_state' && !('humanActive' in m)),
      5000,
      'cleared state',
    );
    const row = listOf(r)[0];
    expect(row && ('parentSessionId' in row || 'humanActive' in row)).toBe(false);
    expect(r.states.at(-1)).toBeNull();
    const ack = createConnectionHello(
      { harnesses: () => [], remiVersion: 'test', subagentBoard: (id) => r.board.boardFor(id) },
      generateId(),
      r.sessionId,
    );
    expect('humanActive' in ack).toBe(false);
  });
});

describe('remote takeover and hand-back', () => {
  test('a signed attached device takes over and hands back through the inbox', async () => {
    const r = await rig();
    const client = await r.connect();
    expect(await r.send('a1', 'before')).toEqual({ outcome: 'accepted', method: 'pty' });

    const take = client.control('take_over');
    expect(await client.result(take)).toMatchObject({ outcome: 'applied', humanActive: true });
    expect(r.session.inbox?.isHumanActive).toBe(true);
    // The parent is refused while a person holds the worker.
    expect(await r.send('a2', 'during')).toEqual({ outcome: 'refused', code: 'human_active' });
    // The state push reached the opted-in client.
    await pollUntil(
      () => client.seen.some((m) => m.type === 'subagent_session_state' && m.humanActive === true),
      5000,
      'takeover state',
    );

    const back = client.control('hand_back');
    expect(await client.result(back)).toMatchObject({ outcome: 'applied', humanActive: false });
    // Hand-back allows the parent again, through the normal readiness checks.
    expect(await r.send('a3', 'after')).toEqual({ outcome: 'accepted', method: 'pty' });
    // Neither control wrote anything into the harness.
    expect(r.writes).toEqual(['before', 'after']);
  });

  test('a human chat on the worker sets the latch and pushes the state, like a takeover', async () => {
    const r = await rig();
    const client = await r.connect();
    await r.session.inbox?.runHuman(async () => 'typed');
    expect(await r.send('h1', 'after human')).toEqual({ outcome: 'refused', code: 'human_active' });
    await pollUntil(
      () => client.seen.some((m) => m.type === 'subagent_session_state' && m.humanActive === true),
      5000,
      'human state',
    );
    expect(listOf(r)[0]?.humanActive).toBe(true);
  });

  test('an idle device whose grant is removed gets no Board push when another client changes the latch', async () => {
    const r = await rig();
    const idle = await r.connect();
    const active = await r.connect({ other: true });
    // Both are attached and opted in. The idle one sends nothing more; its grant goes.
    r.trust.removeAuthorizedKey(r.device.fingerprint);
    const idleBefore = idle.seen.length;
    // The other device takes over, then hands back; the parent's message adds an agent row.
    expect(await active.result(active.control('take_over'))).toMatchObject({
      outcome: 'applied',
      humanActive: true,
    });
    expect(await active.result(active.control('hand_back'))).toMatchObject({
      outcome: 'applied',
      humanActive: false,
    });
    expect(await r.send('x1', 'an agent row')).toEqual({ outcome: 'accepted', method: 'pty' });
    await pollUntil(
      () => active.seen.some((m) => m.type === 'transcript_content'),
      5000,
      'the agent row at the active device',
    );
    expect(
      active.seen.filter((m) => m.type === 'subagent_session_state').map((m) => m.humanActive),
    ).toEqual([true, false]);
    // The revoked idle device got neither the latch changes nor the attributed row,
    const pushed = idle.seen
      .slice(idleBefore)
      .filter((m) => m.type === 'subagent_session_state' || m.type === 'transcript_content');
    expect(pushed).toEqual([]);
    // and its socket was closed at the first push, not left open until its next frame.
    await pollUntil(() => idle.ws.readyState === WebSocket.CLOSED, 5000, 'revoked socket closed');
  });

  test('query, sibling and no-delegation requests are refused and change nothing', async () => {
    const r = await rig();
    const query = await r.connect({ mode: 'query' });
    const q = query.control('take_over');
    expect(await query.result(q)).toMatchObject({ outcome: 'refused' });
    expect((await query.result(q)).humanActive).toBeUndefined();

    const attached = await r.connect();
    const sibling = attached.control('take_over', generateId());
    expect(await attached.result(sibling)).toMatchObject({ outcome: 'refused' });
    expect(r.session.inbox?.isHumanActive).toBe(false);

    r.session.close('delegation ended');
    const late = attached.control('take_over');
    expect(await attached.result(late)).toMatchObject({ outcome: 'refused' });
    expect(r.session.inbox?.isHumanActive).toBe(false);
  });

  test('a repeated request id on the wire reaches the service: joined once, a reused id refused', async () => {
    const r = await rig();
    const client = await r.connect();
    const id = generateId();
    const results = () =>
      client.seen.filter((m) => m.type === 'subagent_control_result' && m.requestId === id);
    // Hold a write so the first control waits in the inbox while its repeat arrives.
    const hold = r.holdWrites();
    const write = r.send('w0', 'running');
    await pollUntil(() => r.session.inbox?.pending === 1, 5000, 'write running');
    client.control('take_over', r.sessionId, id);
    await pollUntil(() => r.session.inbox?.pending === 2, 5000, 'control queued');
    client.control('take_over', r.sessionId, id);
    hold.resolve();
    await write;
    // The identical repeat joined the first: two results, one effect.
    await pollUntil(() => results().length === 2, 5000, 'both results');
    expect(results()).toEqual([
      expect.objectContaining({ outcome: 'applied', humanActive: true }),
      expect.objectContaining({ outcome: 'applied', humanActive: true }),
    ]);
    expect(r.states.filter((state) => state?.humanActive === true)).toHaveLength(1);

    // The same id with another action is refused, not acknowledged with a receipt alone.
    client.control('hand_back', r.sessionId, id);
    await pollUntil(() => results().length === 3, 5000, 'the refusal');
    expect(results()[2]).toMatchObject({ outcome: 'refused' });
    expect((results()[2] as { humanActive?: boolean }).humanActive).toBeUndefined();
    expect(r.session.inbox?.isHumanActive).toBe(true);
  });

  test('an id refused once stays bound to its action on the wire: never reused for the opposite one', async () => {
    const r = await rig();
    const client = await r.connect();
    const id = generateId();
    const results = () =>
      client.seen.filter((m) => m.type === 'subagent_control_result' && m.requestId === id);
    // Fill the inbox so the control is refused `busy` within the same attachment and runtime.
    const hold = r.holdWrites();
    const writes = [r.send('w0', 'running')];
    await pollUntil(() => r.session.inbox?.pending === 1, 5000, 'write running');
    for (let i = 1; i < 16; i++) writes.push(r.send(`w${i}`, `queued ${i}`));
    await pollUntil(() => r.session.inbox?.pending === 16, 5000, 'inbox full');
    client.control('take_over', r.sessionId, id);
    await pollUntil(() => results().length === 1, 5000, 'the refusal');
    expect(results()[0]).toMatchObject({ outcome: 'refused' });
    hold.resolve();
    await Promise.all(writes);
    expect(r.session.inbox?.pending).toBe(0);

    // The refused id with the opposite action is refused, not run (RV-M2-r2 #3),
    client.control('hand_back', r.sessionId, id);
    await pollUntil(() => results().length === 2, 5000, 'the reuse refusal');
    expect(results()[1]).toMatchObject({ outcome: 'refused' });
    // and a repeat with the same action gets the same refusal, with no effect.
    client.control('take_over', r.sessionId, id);
    await pollUntil(() => results().length === 3, 5000, 'the repeat');
    expect(results()[2]).toMatchObject({ outcome: 'refused' });
    expect(r.states.some((state) => state?.humanActive === true)).toBe(false);
    expect(r.session.inbox?.isHumanActive).toBe(false);
    // A new attempt takes a new id.
    expect(await client.result(client.control('take_over'))).toMatchObject({
      outcome: 'applied',
      humanActive: true,
    });
  });

  test('the host joins an identical request and refuses an id reused for another action', async () => {
    const r = await rig();
    const client = await r.connect();
    const id = generateId();
    const replies: unknown[] = [];
    const hold = r.holdWrites();
    const write = r.send('w0', 'running');
    await pollUntil(() => r.session.inbox?.pending === 1, 5000, 'write running');
    const first = r.service.handle(client.id, r.sessionId, id, 'take_over', (x) => replies.push(x));
    const second = r.service.handle(client.id, r.sessionId, id, 'take_over', (x) =>
      replies.push(x),
    );
    const other = r.service.handle(client.id, r.sessionId, id, 'hand_back', (x) => replies.push(x));
    await other;
    expect(replies).toEqual([{ outcome: 'refused' }]);
    hold.resolve();
    await Promise.all([write, first, second]);
    expect(replies.slice(1)).toEqual([
      { outcome: 'applied', humanActive: true },
      { outcome: 'applied', humanActive: true },
    ]);
    // One effect for the joined pair.
    expect(r.states.filter((state) => state?.humanActive === true)).toHaveLength(1);
  });

  for (const replaced of ['grant', 'attachment', 'runtime'] as const) {
    test(`a control queued behind a write whose ${replaced} is replaced before its effect changes nothing`, async () => {
      const r = await rig();
      const client = await r.connect();
      const hold = r.holdWrites();
      const write = r.send('w1', 'long write');
      await pollUntil(() => r.session.inbox?.pending === 1, 5000, 'write running');
      const take = client.control('take_over');
      await pollUntil(() => r.session.inbox?.pending === 2, 5000, 'control queued');
      if (replaced === 'grant') r.trust.removeAuthorizedKey(r.device.fingerprint);
      if (replaced === 'attachment') {
        r.registry.detachConnection(client.id);
        r.registry.attachConnection(r.sessionId, client.id);
      }
      if (replaced === 'runtime') r.incarnation.now = 'p|r2';
      hold.resolve();
      expect(await write).toEqual({ outcome: 'accepted', method: 'pty' });
      if (replaced === 'grant') {
        // The accepted write's agent row rechecks the grant before it is pushed and closes the
        // revoked socket, so no result reaches it; the control changed nothing.
        await pollUntil(() => client.ws.readyState === WebSocket.CLOSED, 5000, 'socket closed');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(
          client.seen.some((m) => m.type === 'subagent_control_result' && m.requestId === take),
        ).toBe(false);
        expect(r.states.some((state) => state?.humanActive === true)).toBe(false);
        expect(r.session.inbox?.isHumanActive).toBe(false);
        return;
      }
      const result = await client.result(take);
      expect(result.outcome).toBe('refused');
      expect(result.humanActive).toBeUndefined();
      expect(r.session.inbox?.isHumanActive).toBe(false);
    });
  }
});

describe('agent-attributed rows', () => {
  test('an accepted parent message is one attributed row, kept for replay and history', async () => {
    const r = await rig();
    const board = await r.connect();
    const legacy = await r.connect({ board: false });
    expect(await r.send('m1', 'same text')).toEqual({ outcome: 'accepted', method: 'pty' });
    await pollUntil(
      () => board.seen.some((m) => m.type === 'transcript_content'),
      5000,
      'agent row',
    );
    const row = board.seen.find((m) => m.type === 'transcript_content');
    if (row?.type !== 'transcript_content') throw new Error('no row');
    expect(row.sender).toBe('agent');
    expect(row.role).toBe('user');
    expect(row.content).toBe('same text');
    // A Claude PTY write is submitted, not confirmed.
    expect(row.message.state).toBe('sent');
    expect(row.message.sender).toBe('user');
    expect(row.entryUuid.startsWith('remi-agent-')).toBe(true);
    // A legacy client gets no row and no state.
    expect(
      legacy.seen.some(
        (m) => m.type === 'transcript_content' || m.type === 'subagent_session_state',
      ),
    ).toBe(false);

    // The same text from a person writes, but is never attributed to the agent.
    await r.session.inbox?.runHuman(async () => 'same text');
    expect(r.board.agentRowsFor(board.id, r.sessionId)).toHaveLength(1);

    // Replay to an attaching opted-in connection, and a history load, reuse the entry id.
    const again = await r.connect();
    await pollUntil(
      () => again.seen.some((m) => m.type === 'transcript_content'),
      5000,
      'replayed row',
    );
    const replayed = again.seen.find((m) => m.type === 'transcript_content');
    expect(replayed?.type === 'transcript_content' && replayed.entryUuid).toBe(row.entryUuid);
    expect(r.board.agentRowsFor(legacy.id, r.sessionId)).toEqual([]);
  });

  test('replay sends one original-id agent row only to opted-in clients and leaves legacy clients on ordinary session flow', async () => {
    const r = await rig();
    expect(await r.send('m1', 'queued before connect')).toEqual({
      outcome: 'accepted',
      method: 'pty',
    });
    expect(r.boardSends).toEqual([]);

    // Legacy client connects through the real connection handler (`afterAttach` runs replay).
    const beforeLegacyConnect = r.boardSends.length;
    const legacy = await r.connect({ board: false });
    expect(r.boardSends.slice(beforeLegacyConnect)).toEqual([]);
    expect(r.registry.getSessionForConnection(legacy.id)?.sessionId).toBe(r.sessionId);
    expect(listOf(r)[0]?.sessionId).toBe(r.sessionId);

    await pollUntil(
      () => legacy.seen.some((m) => m.type === 'hello_ack'),
      5000,
      'legacy ordinary session hello_ack',
    );
    const legacyAck = legacy.seen.find((m) => m.type === 'hello_ack');
    expect(legacyAck?.type === 'hello_ack' && legacyAck.sessionId).toBe(r.sessionId);
    expect(
      legacy.seen.some(
        (m) => m.type === 'transcript_content' || m.type === 'subagent_session_state',
      ),
    ).toBe(false);
    expect(r.board.agentRowsFor(legacy.id, r.sessionId)).toEqual([]);

    // Opted-in client connects through the real connection handler (`afterAttach` replays the row).
    const beforeOptedInConnect = r.boardSends.length;
    const optedIn = await r.connect();
    const replaySends = r.boardSends.slice(beforeOptedInConnect);
    expect(replaySends).toHaveLength(1);
    expect(replaySends[0]?.connectionId).toBe(optedIn.id);
    expect(replaySends[0]?.message.type).toBe('transcript_content');

    const buffered = r.board.agentRowsFor(optedIn.id, r.sessionId);
    expect(buffered).toHaveLength(1);
    const originalEntryUuid = buffered[0]?.entryUuid;
    expect(originalEntryUuid?.startsWith('remi-agent-')).toBe(true);
    expect(
      replaySends[0]?.message.type === 'transcript_content' && replaySends[0].message.entryUuid,
    ).toBe(originalEntryUuid as string);

    await pollUntil(
      () =>
        optedIn.seen.some((m) => m.type === 'hello_ack') &&
        optedIn.seen.some((m) => m.type === 'transcript_content'),
      5000,
      'opted-in hello_ack and replayed row',
    );
    const ackIndex = optedIn.seen.findIndex((m) => m.type === 'hello_ack');
    const replayIndex = optedIn.seen.findIndex((m) => m.type === 'transcript_content');
    expect(ackIndex).toBeGreaterThanOrEqual(0);
    expect(replayIndex).toBeGreaterThan(ackIndex);

    const replayedRows = optedIn.seen.filter((m) => m.type === 'transcript_content');
    expect(replayedRows).toHaveLength(1);
    const replayed = replayedRows[0];
    if (replayed?.type !== 'transcript_content') throw new Error('no replayed row');
    expect(replayed.sender).toBe('agent');
    expect(replayed.role).toBe('user');
    expect(replayed.content).toBe('queued before connect');
    expect(replayed.message.state).toBe('sent');
    expect(replayed.message.sender).toBe('user');
    expect(replayed.entryUuid).toBe(originalEntryUuid as string);
  });

  test('the kept rows a history load asks for again at delivery are gone once the grant is', async () => {
    const r = await rig();
    const client = await r.connect();
    expect(await r.send('m1', 'kept')).toEqual({ outcome: 'accepted', method: 'pty' });
    expect(r.board.agentRowsFor(client.id, r.sessionId)).toHaveLength(1);
    r.trust.removeAuthorizedKey(r.device.fingerprint);
    // The real grant check the transcript merger reaches through `extraRows` (RV-M2-r2 #1).
    expect(r.board.agentRowsFor(client.id, r.sessionId)).toEqual([]);
    await pollUntil(() => client.ws.readyState === WebSocket.CLOSED, 5000, 'revoked socket closed');
  });

  test('refused, uncertain and partial parent messages leave no attributed row', async () => {
    const r = await rig();
    const client = await r.connect();
    await r.session.inbox?.takeOver();
    expect(await r.send('r1', 'refused text')).toEqual({
      outcome: 'refused',
      code: 'human_active',
    });
    await r.session.inbox?.handBack();
    r.outcome.next = 'uncertain';
    expect(await r.send('u1', 'lost text')).toEqual({ outcome: 'uncertain' });
    r.outcome.next = 'partial';
    expect(await r.send('p1', 'half text')).toEqual({ outcome: 'uncertain' });
    expect(r.board.agentRowsFor(client.id, r.sessionId)).toEqual([]);
    expect(client.seen.some((m) => m.type === 'transcript_content')).toBe(false);
  });
});

describe('parent attention', () => {
  test('a worker notice reaches opted-in connections once; foreign, hidden and late ones do not', async () => {
    const r = await rig();
    const board = await r.connect();
    const legacy = await r.connect({ board: false });
    const worker = generateId();
    const port = new Port();
    let parent: DelegatedSession | null = null;
    const parentBoard = createSubagentBoard({
      delegation: () => parent,
      connections: () => r.adapter.directConnections(),
      sessionOfConnection: (id) => r.registry.getSessionForConnection(id)?.sessionId,
      isHidden: (id) => r.hidden.has(id),
      send: (id, message) => {
        r.adapter.sendRaw(id, message);
      },
    });
    const session: DelegatedSession = new DelegatedSession({
      port,
      launch: launch('parent'),
      sessionId: PARENT,
      incarnation: () => 'p|r1',
      log: () => {},
      onAttention: (event) => parentBoard.showAttention(session, event),
    });
    parent = session;
    const binding = session.bind(2_000);
    port.deliver({ t: 'ack', nonce: NONCE });
    expect(await binding).toBe(true);
    const notice = (eventId: string, extra: Record<string, unknown> = {}) =>
      port.deliver({
        t: 'notify',
        nonce: NONCE,
        kind: 'attention',
        sessionId: worker,
        reason: 'permission',
        eventId,
        ...extra,
      });
    const shown = () => board.seen.filter((m) => m.type === 'subagent_attention');

    notice('permission:q1');
    notice('permission:q1');
    await pollUntil(() => shown().length === 1, 5000, 'one attention');
    expect(shown()[0]).toMatchObject({
      parentSessionId: PARENT,
      sessionId: worker,
      eventId: 'permission:q1',
      reason: 'permission',
    });
    // Another launch's notice, an unknown reason, and a hidden worker are dropped.
    notice('permission:q2', { nonce: 'another-launch' });
    notice('permission:q3', { reason: 'answer' });
    r.hidden.add(worker);
    notice('permission:q4');
    r.hidden.delete(worker);
    // The delegation ended (revoked): nothing more is shown.
    session.close('revoked');
    notice('permission:q5');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(shown()).toHaveLength(1);
    expect(legacy.seen.some((m) => m.type === 'subagent_attention')).toBe(false);
  });

  test('a worker daemon ignores the hub notices only a parent takes', async () => {
    const r = await rig();
    const client = await r.connect();
    r.port.deliver({
      t: 'notify',
      nonce: NONCE,
      kind: 'attention',
      sessionId: generateId(),
      reason: 'completed',
      eventId: 'completed:x',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.seen.some((m) => m.type === 'subagent_attention')).toBe(false);
  });
});
