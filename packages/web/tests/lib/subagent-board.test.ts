/**
 * The web Board's delegated-worker state (M2), through the real session-list updates App.tsx runs
 * (`applyHelloAckSession`, `discoveredSessions`, `mergeSessionList`, `applySubagentSessionState`)
 * and the real `SubagentBoard`, fed the shared golden fixtures where the wire has one.
 */

import { describe, expect, test } from 'bun:test';
import {
  type HelloAckMessage,
  type SessionListResponseMessage,
  type SubagentAttentionMessage,
  type SubagentControlResultMessage,
  type SubagentSessionStateMessage,
  createHello,
  isValidMessage,
} from '@remi/shared';
import legacyAck from '../../../shared/tests/fixtures/protocol/hello_ack_accepts_typed_chat.json';
import goldenAck from '../../../shared/tests/fixtures/protocol/hello_ack_subagent.json';
import goldenList from '../../../shared/tests/fixtures/protocol/session_list_response_subagent.json';
import goldenAttention from '../../../shared/tests/fixtures/protocol/subagent_attention.json';
import goldenResult from '../../../shared/tests/fixtures/protocol/subagent_control_result.json';
import goldenRefused from '../../../shared/tests/fixtures/protocol/subagent_control_result_refused.json';
import goldenState from '../../../shared/tests/fixtures/protocol/subagent_session_state.json';
import goldenCleared from '../../../shared/tests/fixtures/protocol/subagent_session_state_cleared.json';
import {
  applyHelloAckSession,
  discoveredSessions,
  mergeSessionList,
} from '../../src/lib/session-list-state';
import {
  CONTROL_NOTICES,
  DELEGATED_WORKER_LABEL,
  SubagentBoard,
  WEB_CLIENT_CAPABILITIES,
  applySubagentSessionState,
  attentionLabel,
  delegationBadge,
  nextBoardAttachment,
  setWorkerHumanActive,
  subagentControlView,
} from '../../src/lib/subagent-board';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';

const HOST = 'fixture-host:18765' as ConnectionId;
const WORKER_CONN = 'fixture-host:19924' as ConnectionId;
const OTHER_MACHINE = 'elsewhere:18765' as ConnectionId;

/** A golden fixture, checked to be a valid wire message first. */
function wire<T>(fixture: unknown): T {
  expect(isValidMessage(fixture)).toBe(true);
  return fixture as T;
}

const row = (id: string, overrides: Partial<UISession> = {}): UISession => ({
  id: id as UISession['id'],
  name: 'fixture-host/fixture-project/main',
  connectionId: WORKER_CONN,
  createdAt: '2026-12-15T00:00:00.000Z',
  lastActiveAt: '2026-12-15T00:00:00.000Z',
  status: 'idle',
  connectionStatus: 'connected',
  unreadCount: 0,
  source: 'daemon',
  ...overrides,
});

/** One attachment and one socket of the worker's connection, as the connection manager sets them. */
const ATTACHMENT = Object.freeze({});
const SOCKET = Object.freeze({});

const connection = (overrides: Partial<ConnectionState> = {}): ConnectionState => ({
  connectionId: WORKER_CONN,
  url: 'ws://fixture-host:19924/ws',
  status: 'connected',
  mode: 'direct',
  needsPassphrase: false,
  serverFingerprint: null,
  error: null,
  sessionId: 'fixture-session-id',
  attachState: 'attached',
  capabilities: ['subagent_board'],
  protocolVersion: 1,
  signedDirect: true,
  boardAttachment: ATTACHMENT,
  socket: SOCKET,
  imageUploadState: { phase: 'idle' },
  imageUploadEnabled: false,
  ...overrides,
});

const ackUpdate = (message: HelloAckMessage) => ({
  connectionId: WORKER_CONN,
  sessionId: 'fixture-session-id',
  relayConnection: false,
  claudeSessionId: undefined,
  transcriptPath: undefined,
  profileDisplay: undefined,
  message,
});

describe('the web hello opts into the Board wire', () => {
  test('WEB_CLIENT_CAPABILITIES carries the opted-in capabilities into a valid hello', () => {
    const hello = createHello('client' as never, '0.0.1', {
      clientCapabilities: WEB_CLIENT_CAPABILITIES,
    });
    expect(isValidMessage(hello)).toBe(true);
    expect(hello.clientCapabilities).toEqual(['session_context_usage', 'chat_acceptance', 'subagent_board', 'chat_media', 'session_controls']);
  });
});

describe('delegation from the session-bearing hello_ack', () => {
  test('the golden ack sets the parent and the latch on a new and an existing row', () => {
    const ack = wire<HelloAckMessage>(goldenAck);
    const added = applyHelloAckSession([], ackUpdate(ack));
    expect(added[0]?.delegation).toEqual({
      parentSessionId: 'fixture-parent-session-id',
      humanActive: true,
    });
    const patched = applyHelloAckSession([row('fixture-session-id')], ackUpdate(ack));
    expect(patched[0]?.delegation).toEqual({
      parentSessionId: 'fixture-parent-session-id',
      humanActive: true,
    });
  });

  test('a legacy ack has no delegation, and clears what a previous socket showed', () => {
    const ack = wire<HelloAckMessage>(legacyAck);
    expect(applyHelloAckSession([], ackUpdate(ack))[0]?.delegation).toBeUndefined();
    const stale = row('fixture-session-id', { delegation: { humanActive: true } });
    const cleared = applyHelloAckSession([stale], ackUpdate(ack));
    expect(cleared[0]?.delegation).toBeUndefined();
    expect('delegation' in (cleared[0] ?? {})).toBe(false);
  });
});

describe('delegation from the session list', () => {
  const list = wire<SessionListResponseMessage>(goldenList);
  const discovered = discoveredSessions(list.sessions, {
    connectionId: HOST,
    activeSessionId: null,
    helloAckSessionId: null,
    profileDisplay: undefined,
  });
  const byId = (id: string) => discovered.find((s) => s.id === id);

  test('a worker with a visible parent, a worker with a hidden one, and ordinary rows', () => {
    expect(byId('worker-visible-parent')?.delegation).toEqual({
      parentSessionId: 'fixture-parent-session-id',
      humanActive: false,
    });
    expect(byId('worker-hidden-parent')?.delegation).toEqual({ humanActive: true });
    expect(byId('ordinary-session')?.delegation).toBeUndefined();
    expect(byId('fixture-parent-session-id')?.delegation).toBeUndefined();
  });

  test('a reconnect list without the fields clears a stale delegation on that connection', () => {
    const stale = row('w', { connectionId: HOST, delegation: { humanActive: true } });
    const merged = mergeSessionList([stale], {
      connectionId: HOST,
      discovered: [row('w', { connectionId: HOST })],
      evicted: new Set(),
      helloAckSessionId: null,
    });
    expect(merged.find((s) => s.id === 'w')?.delegation).toBeUndefined();
  });
});

describe('subagent_session_state', () => {
  test('sets, then clears, the delegation on every row of that session', () => {
    const state = wire<SubagentSessionStateMessage>(goldenState);
    const cleared = wire<SubagentSessionStateMessage>(goldenCleared);
    const rows = [
      row('fixture-session-id'),
      row('fixture-session-id', { connectionId: HOST }),
      row('other'),
    ];
    const set = applySubagentSessionState(rows, state);
    expect(set.map((s) => s.delegation)).toEqual([
      { parentSessionId: 'fixture-parent-session-id', humanActive: false },
      { parentSessionId: 'fixture-parent-session-id', humanActive: false },
      undefined,
    ]);
    const back = applySubagentSessionState(set, cleared);
    expect(back.every((s) => s.delegation === undefined)).toBe(true);
    expect(applySubagentSessionState(back, cleared)).toBe(back);
  });

  test('never touches a Claude subagent view, whose parentSessionId is a different thing', () => {
    const view = row('fixture-session-id', { isSubagent: true, parentSessionId: 'p' as never });
    const after = applySubagentSessionState([view], wire(goldenState));
    expect(after[0]).toBe(view);
    expect(after[0]?.delegation).toBeUndefined();
    expect(delegationBadge(view, [view])).toBeNull();
  });

  test('setWorkerHumanActive changes only a delegated row', () => {
    const rows = [row('w', { delegation: { humanActive: false } }), row('plain')];
    const next = setWorkerHumanActive(rows, 'w', true);
    expect(next[0]?.delegation).toEqual({ humanActive: true });
    expect(setWorkerHumanActive(rows, 'plain', true)).toBe(rows);
  });
});

describe('the worker badge', () => {
  const parent = row('parent', { name: 'fixture-host:fixture-project/feature-x' });
  const worker = row('w', { delegation: { parentSessionId: 'parent', humanActive: false } });

  test('names the visible same-machine parent', () => {
    expect(delegationBadge(worker, [parent, worker])).toBe('Delegated by fixture-project/feature-x');
  });

  test('falls back when the parent is hidden, unknown, or on another machine', () => {
    expect(delegationBadge(row('w', { delegation: { humanActive: true } }), [parent])).toBe(
      DELEGATED_WORKER_LABEL,
    );
    expect(delegationBadge(worker, [worker])).toBe(DELEGATED_WORKER_LABEL);
    const remote = { ...parent, connectionId: OTHER_MACHINE };
    expect(delegationBadge(worker, [remote, worker])).toBe(DELEGATED_WORKER_LABEL);
  });

  test('is null for an ordinary session', () => {
    expect(delegationBadge(parent, [parent])).toBeNull();
  });
});

describe('subagentControlView', () => {
  const worker = row('fixture-session-id', { delegation: { humanActive: false } });

  test('Take over when the latch is off, Hand back when on, on the attached connection', () => {
    expect(subagentControlView(worker, [connection()], false)).toEqual({
      kind: 'ready',
      action: 'take_over',
      label: 'Take over',
      connectionId: WORKER_CONN,
      socket: SOCKET,
      pending: false,
    });
    const taken = row('fixture-session-id', { delegation: { humanActive: true } });
    const view = subagentControlView(taken, [connection()], true);
    expect(view).toMatchObject({ kind: 'ready', action: 'hand_back', pending: true });
  });

  test('read-only when the daemon would refuse', () => {
    const cases: [string, readonly ConnectionState[]][] = [
      ['no attached connection', [connection({ sessionId: 'someone-else' })]],
      ['relay', [connection({ mode: 'relay', signedDirect: false })]],
      ['offline', [connection({ status: 'reconnecting' })]],
      ['no capability', [connection({ capabilities: ['structured_chat'] })]],
      ['unsigned', [connection({ signedDirect: false })]],
      // A hello that names the worker without attaching it: a query, a queued or failed attach.
      ['query ack', [connection({ attachState: null, boardAttachment: null })]],
      ['queued attach', [connection({ attachState: 'queued', boardAttachment: null })]],
      // The attachment ended: detach, the session's end, a stop or a socket drop.
      ['detached', [connection({ boardAttachment: null })]],
      // The route now names another session.
      ['route replaced', [connection({ sessionId: 'another-session' })]],
    ];
    for (const [, conns] of cases) {
      const view = subagentControlView(worker, conns, false);
      expect(view.kind).toBe('read_only');
    }
    expect(subagentControlView(worker, cases[1]?.[1] ?? [], false)).toMatchObject({
      reason: expect.stringContaining('relay'),
    });
  });

  test('none for an ordinary session', () => {
    expect(subagentControlView(row('x'), [connection()], false)).toEqual({ kind: 'none' });
  });
});

describe('SubagentBoard take-over requests', () => {
  const result = (fixture: unknown, requestId: string): SubagentControlResultMessage => ({
    ...wire<SubagentControlResultMessage>(fixture),
    requestId,
  });

  test('applied sets the latch from the result', () => {
    const board = new SubagentBoard();
    expect(board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over')).toBe(true);
    expect(board.isPending('fixture-session-id')).toBe(true);
    expect(board.begin('r2', 'fixture-session-id', WORKER_CONN, 'take_over')).toBe(false);
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toEqual({
      kind: 'applied',
      sessionId: 'fixture-session-id',
      humanActive: true,
    });
    expect(board.isPending('fixture-session-id')).toBe(false);
  });

  test('refused settles with a short notice and changes nothing', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over');
    expect(board.result(result(goldenRefused, 'r1'), WORKER_CONN)).toEqual({
      kind: 'refused',
      sessionId: 'fixture-session-id',
    });
    expect(board.notice('fixture-session-id')).toBe(CONTROL_NOTICES.refused);
  });

  test('uncertain reads the state again and leaves nothing in flight to retry', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'hand_back');
    const uncertain = { ...result(goldenRefused, 'r1'), outcome: 'uncertain' as const };
    expect(board.result(uncertain, WORKER_CONN)).toEqual({
      kind: 'reread',
      sessionId: 'fixture-session-id',
      connectionId: WORKER_CONN,
    });
    expect(board.isPending('fixture-session-id')).toBe(false);
    expect(board.pendingConnectionIds()).toEqual([]);
    expect(board.notice('fixture-session-id')).toBe(CONTROL_NOTICES.uncertain);
  });

  test('a timeout reads again, and the late result is then ignored', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over');
    expect(board.timeout('r1')).toMatchObject({ kind: 'reread', connectionId: WORKER_CONN });
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toEqual({ kind: 'ignore' });
    expect(board.timeout('r1')).toEqual({ kind: 'ignore' });
  });

  test('a result from another connection is ignored; a closed socket loses the request', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over', SOCKET);
    expect(board.result(result(goldenResult, 'r1'), HOST)).toEqual({ kind: 'ignore' });
    expect(board.reconcileSockets([connection({ status: 'reconnecting', socket: null })])).toEqual([
      { kind: 'reread', sessionId: 'fixture-session-id', connectionId: WORKER_CONN },
    ]);
    expect(board.notice('fixture-session-id')).toBe(CONTROL_NOTICES.lost);
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toEqual({ kind: 'ignore' });
    expect(board.reconcileSockets([])).toEqual([]);
  });

  test('a readiness refresh (another hello_ack on the same socket) keeps the request in flight', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over', SOCKET);
    // The refreshed ack re-derives the connection state; its socket is the same one.
    const refreshed = connection({ capabilities: ['subagent_board', 'structured_chat'] });
    expect(board.reconcileSockets([refreshed])).toEqual([]);
    expect(board.isPending('fixture-session-id')).toBe(true);
    // The control stays disabled while the first action is still queued at the daemon.
    const worker = row('fixture-session-id', { delegation: { humanActive: false } });
    expect(
      subagentControlView(worker, [refreshed], board.isPending('fixture-session-id')),
    ).toMatchObject({ kind: 'ready', pending: true });
    // Its valid result then applies.
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toEqual({
      kind: 'applied',
      sessionId: 'fixture-session-id',
      humanActive: true,
    });
  });

  test('a genuine reconnect (a new socket on the same connection id) loses the request', () => {
    const board = new SubagentBoard();
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over', SOCKET);
    const reconnected = connection({ socket: Object.freeze({}) });
    expect(board.reconcileSockets([reconnected])).toEqual([
      { kind: 'reread', sessionId: 'fixture-session-id', connectionId: WORKER_CONN },
    ]);
    expect(board.isPending('fixture-session-id')).toBe(false);
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toEqual({ kind: 'ignore' });
  });

  test('a late applied result never overwrites a newer subagent_session_state', () => {
    const board = new SubagentBoard();
    let rows = [row('fixture-session-id', { delegation: { humanActive: false } })];
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over');
    // The person handed it back on another device; that state arrives first.
    const newer = { ...wire<SubagentSessionStateMessage>(goldenState), humanActive: false };
    board.noteState(newer.sessionId);
    rows = applySubagentSessionState(rows, newer);
    const settled = board.result(result(goldenResult, 'r1'), WORKER_CONN);
    expect(settled).toEqual({ kind: 'applied', sessionId: 'fixture-session-id', humanActive: null });
    expect(rows[0]?.delegation?.humanActive).toBe(false);
  });

  test('a state before the request does not make its result stale', () => {
    const board = new SubagentBoard();
    board.noteState('fixture-session-id');
    board.begin('r1', 'fixture-session-id', WORKER_CONN, 'take_over');
    expect(board.result(result(goldenResult, 'r1'), WORKER_CONN)).toMatchObject({
      humanActive: true,
    });
  });
});

describe('SubagentBoard attention', () => {
  const attention = wire<SubagentAttentionMessage>(goldenAttention);

  test('a repeated eventId shows once, and only for a parent this client shows', () => {
    const board = new SubagentBoard();
    expect(board.attend(attention, false)).toBe(false);
    expect(board.attend(attention, true)).toBe(true);
    expect(board.attend(attention, true)).toBe(false);
    expect(board.attentionFor('fixture-parent-session-id')).toEqual([
      { eventId: 'fixture-event-id', sessionId: 'fixture-session-id', reason: 'permission' },
    ]);
    expect(attentionLabel(board.attentionFor('fixture-parent-session-id'))).toBe(
      'Worker asks permission',
    );
  });

  test('opening the parent or the worker clears it', () => {
    const board = new SubagentBoard();
    board.attend(attention, true);
    board.attend({ ...attention, eventId: 'e2', sessionId: 'w2', reason: 'completed' }, true);
    expect(attentionLabel(board.attentionFor('fixture-parent-session-id'))).toBe(
      '2 workers ask permission',
    );
    board.opened('fixture-session-id');
    expect(attentionLabel(board.attentionFor('fixture-parent-session-id'))).toBe(
      'Worker finished',
    );
    board.opened('fixture-parent-session-id');
    expect(board.attentionFor('fixture-parent-session-id')).toEqual([]);
    expect(attentionLabel([])).toBeNull();
  });

  test('the dedupe set is bounded', () => {
    const board = new SubagentBoard();
    for (let i = 0; i < 300; i++) board.attend({ ...attention, eventId: `e${i}` }, true);
    expect(board.attentionFor('fixture-parent-session-id').length).toBe(20);
    // The oldest ids aged out of the dedupe set, the newest are still deduped.
    expect(board.attend({ ...attention, eventId: 'e299' }, true)).toBe(false);
    expect(board.attend({ ...attention, eventId: 'e0' }, true)).toBe(true);
  });
});

describe('nextBoardAttachment', () => {
  const none = { attachment: undefined, sessionId: null, attachState: undefined };

  test('an attached ack starts an attachment; a refresh of the same one keeps it', () => {
    const first = nextBoardAttachment(none, { sessionId: 'w', attachState: 'attached' });
    expect(first).toBeDefined();
    const refreshed = nextBoardAttachment(
      { attachment: first, sessionId: 'w', attachState: 'attached' },
      { sessionId: 'w', attachState: 'attached' },
    );
    expect(refreshed).toBe(first as object);
  });

  test('another session, or an attach after a queued one, is a new attachment', () => {
    const first = nextBoardAttachment(none, { sessionId: 'w', attachState: 'attached' });
    const other = nextBoardAttachment(
      { attachment: first, sessionId: 'w', attachState: 'attached' },
      { sessionId: 'x', attachState: 'attached' },
    );
    expect(other).toBeDefined();
    expect(other).not.toBe(first as object);
    const afterQueued = nextBoardAttachment(
      { attachment: first, sessionId: 'w', attachState: 'queued' },
      { sessionId: 'w', attachState: 'attached' },
    );
    expect(afterQueued).not.toBe(first as object);
  });

  test('a query, queued or sessionless ack is no attachment', () => {
    const first = nextBoardAttachment(none, { sessionId: 'w', attachState: 'attached' });
    const current = { attachment: first, sessionId: 'w', attachState: 'attached' };
    expect(nextBoardAttachment(current, { sessionId: 'w' })).toBeUndefined();
    expect(nextBoardAttachment(current, { sessionId: 'w', attachState: 'queued' })).toBeUndefined();
    expect(nextBoardAttachment(current, { sessionId: null, attachState: 'attached' })).toBeUndefined();
  });
});
