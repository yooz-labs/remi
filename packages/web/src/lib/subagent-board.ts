/**
 * The Board's delegated-worker state for the web client (M2).
 *
 * A hub-delegated worker is an ordinary session with its own daemon whose session-list row,
 * session-bearing `hello_ack` and `subagent_session_state` carry `parentSessionId` and
 * `humanActive`. This module holds the pure updates App.tsx applies to its session rows, the
 * badge and control a worker tile shows, and {@link SubagentBoard}: the take-over requests in
 * flight and the parents' attention indications. Nothing here sends; App sends and passes the
 * results in, so tests drive the same code App runs.
 */

import { splitSessionName } from '@/lib/session-display';
import type { ConnectionId, ConnectionState, UIDelegation, UISession } from '@/types';
import {
  CHAT_ACCEPTANCE_CAPABILITY,
  CHAT_MEDIA_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
  SUBAGENT_BOARD_CAPABILITY,
  hubSupport,
  type SubagentAttentionMessage,
  type SubagentAttentionReason,
  type SubagentControlAction,
  type SubagentControlResultMessage,
  type SubagentSessionStateMessage,
} from '@remi/shared';

/**
 * Push features the web client opts into in every `hello.clientCapabilities`: `chat_acceptance`
 * for Claude prompt acceptance (`user_input_result`, #1818), `subagent_board` for the Board,
 * `chat_media` for chat history images (ADR 0054), and `session_controls` for model reports (ADR 0056).
 */
export const WEB_CLIENT_CAPABILITIES: readonly string[] = [
  'session_context_usage',
  CHAT_ACCEPTANCE_CAPABILITY,
  SUBAGENT_BOARD_CAPABILITY,
  CHAT_MEDIA_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
];

/** How long a take-over waits for its `subagent_control_result` before it reads the state again. */
export const SUBAGENT_CONTROL_TIMEOUT_MS = 15_000;

/** The most attention event ids remembered for dedupe, and entries kept per parent. */
const MAX_SEEN_ATTENTION_EVENTS = 256;
const MAX_ATTENTION_PER_PARENT = 20;

/** The delegation a wire row or message describes; both fields absent means none. */
export function delegationFrom(fields: {
  readonly parentSessionId?: string | undefined;
  readonly humanActive?: boolean | undefined;
}): UIDelegation | undefined {
  if (fields.parentSessionId === undefined && fields.humanActive === undefined) return undefined;
  return {
    ...(fields.parentSessionId !== undefined && { parentSessionId: fields.parentSessionId }),
    ...(fields.humanActive !== undefined && { humanActive: fields.humanActive }),
  };
}

/** The session with `delegation` set, or removed when `delegation` is undefined. */
export function withDelegation(session: UISession, delegation: UIDelegation | undefined): UISession {
  if (delegation !== undefined) return { ...session, delegation };
  if (session.delegation === undefined) return session;
  const { delegation: _cleared, ...rest } = session;
  return rest;
}

/**
 * Apply a `subagent_session_state` to every row of that session (any connection): set the
 * parent and latch, or clear the delegation when both fields are absent. Claude subagent views
 * (`isSubagent`) are a different thing and are never touched.
 */
export function applySubagentSessionState(
  sessions: UISession[],
  message: Pick<SubagentSessionStateMessage, 'sessionId' | 'parentSessionId' | 'humanActive'>,
): UISession[] {
  const delegation = delegationFrom(message);
  let changed = false;
  const next = sessions.map((s) => {
    if (s.id !== message.sessionId || s.isSubagent) return s;
    const updated = withDelegation(s, delegation);
    if (updated !== s) changed = true;
    return updated;
  });
  return changed ? next : sessions;
}

/** Set a worker's latch from an applied control result; rows that are not workers stay as is. */
export function setWorkerHumanActive(
  sessions: UISession[],
  sessionId: string,
  humanActive: boolean,
): UISession[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.id !== sessionId || s.isSubagent || s.delegation === undefined) return s;
    changed = true;
    return { ...s, delegation: { ...s.delegation, humanActive } };
  });
  return changed ? next : sessions;
}

/** The machine part of a `host:port` connection id. */
function machineOf(connectionId: string): string {
  const colon = connectionId.lastIndexOf(':');
  return colon === -1 ? connectionId : connectionId.slice(0, colon);
}

/** The text the fallback badge shows when the parent is absent, hidden or unknown. */
export const DELEGATED_WORKER_LABEL = 'Delegated worker';

/**
 * The badge of a delegated worker tile: its visible same-machine parent's name, or
 * {@link DELEGATED_WORKER_LABEL}. Null for a session that is not a delegated worker.
 */
export function delegationBadge(
  session: Pick<UISession, 'delegation' | 'connectionId' | 'isSubagent'>,
  sessions: readonly UISession[],
): string | null {
  if (session.delegation === undefined || session.isSubagent) return null;
  const parentId = session.delegation.parentSessionId;
  if (parentId === undefined) return DELEGATED_WORKER_LABEL;
  const machine = machineOf(session.connectionId);
  const parent = sessions.find(
    (s) => s.id === parentId && !s.isSubagent && machineOf(s.connectionId) === machine,
  );
  if (parent === undefined) return DELEGATED_WORKER_LABEL;
  const { project, branch } = splitSessionName(parent);
  return `Delegated by ${branch ? `${project}/${branch}` : project}`;
}

/**
 * A direct socket's Board attachment after a `hello_ack` (M2). The ack attaches when it names a
 * session with `attachState: 'attached'`; a further attached ack for the session this socket is
 * already attached to (a readiness refresh) keeps the same attachment, and any other attached ack
 * starts a new one. A query, queued or failed attach ends it.
 */
export function nextBoardAttachment(
  current: { readonly attachment: object | undefined; readonly sessionId: string | null; readonly attachState: string | undefined },
  ack: { readonly sessionId: string | null; readonly attachState?: string | undefined },
): object | undefined {
  if (!ack.sessionId || ack.attachState !== 'attached') return undefined;
  const refresh =
    current.attachment !== undefined &&
    current.sessionId === ack.sessionId &&
    current.attachState === 'attached';
  return refresh ? current.attachment : {};
}

/**
 * The connection currently attached to a worker: one whose latest `hello_ack` named it with
 * `attachState: 'attached'` and whose attachment was not ended since (detach, the session's end,
 * a stop, a socket drop). A query ack, a queued or failed attach, and a route that now names
 * another session are not attachments.
 */
export function workerConnection(
  session: Pick<UISession, 'id' | 'connectionId'>,
  connections: readonly ConnectionState[],
): ConnectionState | undefined {
  const attached = (c: ConnectionState): boolean =>
    c.sessionId === session.id &&
    c.attachState === 'attached' &&
    c.boardAttachment !== undefined &&
    c.boardAttachment !== null;
  return (
    connections.find((c) => attached(c) && c.connectionId === session.connectionId) ??
    connections.find(attached)
  );
}

/** What a worker tile or header shows for taking over. */
export type SubagentControlView =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'read_only';
      readonly label: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'ready';
      readonly action: SubagentControlAction;
      readonly label: string;
      readonly connectionId: ConnectionId;
      /** The socket the request goes out on (see {@link ConnectionState.socket}). */
      readonly socket: object | null;
      readonly pending: boolean;
    };

const CONTROL_LABEL: Record<SubagentControlAction, string> = {
  take_over: 'Take over',
  hand_back: 'Hand back',
};

/**
 * Whether a worker can be taken over or handed back from here, and on which connection. A route
 * the daemon would refuse (no current attachment to this worker, offline, relay, no
 * `subagent_board` in the ack, unsigned) is read-only with the reason, rather than a button that
 * always fails.
 */
export function subagentControlView(
  session: Pick<UISession, 'id' | 'connectionId' | 'delegation' | 'isSubagent'>,
  connections: readonly ConnectionState[],
  pending: boolean,
): SubagentControlView {
  if (session.delegation === undefined || session.isSubagent) return { kind: 'none' };
  const action: SubagentControlAction =
    session.delegation.humanActive === true ? 'hand_back' : 'take_over';
  const label = CONTROL_LABEL[action];
  const readOnly = (reason: string): SubagentControlView => ({ kind: 'read_only', label, reason });
  const named =
    connections.find((c) => c.sessionId === session.id && c.connectionId === session.connectionId) ??
    connections.find((c) => c.sessionId === session.id);
  if (named?.mode === 'relay') {
    return readOnly('Taking over a worker needs a direct connection; this relay route is read-only.');
  }
  const connection = workerConnection(session, connections);
  if (connection === undefined) {
    return readOnly('Attach to this worker on a direct connection to take it over.');
  }
  if (connection.mode === 'relay') {
    return readOnly('Taking over a worker needs a direct connection; this relay route is read-only.');
  }
  if (connection.status !== 'connected') return readOnly('This worker is offline.');
  if (
    !hubSupport(
      { protocolVersion: connection.protocolVersion, capabilities: connection.capabilities },
      [SUBAGENT_BOARD_CAPABILITY],
    ).supported
  ) {
    return readOnly("This machine's Remi cannot take over workers; update it first.");
  }
  if (connection.signedDirect !== true) {
    return readOnly('Taking over a worker needs a signed direct connection.');
  }
  return {
    kind: 'ready',
    action,
    label,
    connectionId: connection.connectionId,
    socket: connection.socket ?? null,
    pending,
  };
}

/** One take-over or hand-back in flight. */
interface PendingControl {
  readonly requestId: string;
  readonly sessionId: string;
  readonly connectionId: ConnectionId;
  /** The socket it was sent on; only that socket's closing or replacement loses it. */
  readonly socket: object | null;
  readonly action: SubagentControlAction;
  /** The session's state version when the request was sent. */
  readonly stateVersion: number;
}

/** What App does once a request settles. */
export type SubagentControlSettlement =
  | { readonly kind: 'ignore' }
  /** Applied; `humanActive` is null when a newer state arrived since the request (keep it). */
  | { readonly kind: 'applied'; readonly sessionId: string; readonly humanActive: boolean | null }
  | { readonly kind: 'refused'; readonly sessionId: string }
  /** Unknown effect: read the state again on `connectionId`, never retry. */
  | { readonly kind: 'reread'; readonly sessionId: string; readonly connectionId: ConnectionId };

/** One worker's attention indication on its parent. */
export interface SubagentAttentionEntry {
  readonly eventId: string;
  readonly sessionId: string;
  readonly reason: SubagentAttentionReason;
}

export const CONTROL_NOTICES = {
  refused: 'The daemon refused. Only a signed direct connection attached to this worker can do this.',
  uncertain: 'The result is unknown; reading the worker again. Nothing was retried.',
  timeout: 'No answer in time; reading the worker again. Nothing was retried.',
  lost: 'The connection closed before an answer; the worker is read again when it is back.',
  unsent: 'Not sent: the connection is not open.',
} as const;

/**
 * The Board's mutable client state: per-session state versions, take-over requests in flight,
 * the short notice a worker shows after a failure, and the parents' attention indications.
 * App holds one in a ref and re-renders on {@link SubagentBoard.revision}.
 */
export class SubagentBoard {
  private readonly versions = new Map<string, number>();
  private readonly pending = new Map<string, PendingControl>();
  private readonly notices = new Map<string, string>();
  private readonly attention = new Map<string, SubagentAttentionEntry[]>();
  private readonly seenEvents = new Set<string>();
  private changes = 0;

  /** Increments on every change that affects rendering. */
  get revision(): number {
    return this.changes;
  }

  private changed(): void {
    this.changes += 1;
  }

  /** A `subagent_session_state` arrived for this session: anything in flight is now older. */
  noteState(sessionId: string): void {
    this.versions.set(sessionId, (this.versions.get(sessionId) ?? 0) + 1);
  }

  /** Whether a request for this worker is in flight. */
  isPending(sessionId: string): boolean {
    for (const p of this.pending.values()) if (p.sessionId === sessionId) return true;
    return false;
  }

  /** The connections with a request in flight. */
  pendingConnectionIds(): ConnectionId[] {
    return [...new Set([...this.pending.values()].map((p) => p.connectionId))];
  }

  /** Record a sent request. False (and nothing recorded) when one is already in flight. */
  begin(
    requestId: string,
    sessionId: string,
    connectionId: ConnectionId,
    action: SubagentControlAction,
    socket: object | null = null,
  ): boolean {
    if (this.isPending(sessionId)) return false;
    this.pending.set(requestId, {
      requestId,
      sessionId,
      connectionId,
      socket,
      action,
      stateVersion: this.versions.get(sessionId) ?? 0,
    });
    this.notices.delete(sessionId);
    this.changed();
    return true;
  }

  /** A request could not be sent at all. */
  unsent(sessionId: string): void {
    this.notices.set(sessionId, CONTROL_NOTICES.unsent);
    this.changed();
  }

  /**
   * Settle a `subagent_control_result` from `connectionId`. A result for no request in flight
   * (already settled, timed out, from a socket that closed) or from another connection is ignored.
   */
  result(
    message: Pick<SubagentControlResultMessage, 'requestId' | 'sessionId' | 'outcome' | 'humanActive'>,
    connectionId: ConnectionId,
  ): SubagentControlSettlement {
    const pending = this.pending.get(message.requestId);
    if (
      pending === undefined ||
      pending.connectionId !== connectionId ||
      pending.sessionId !== message.sessionId
    ) {
      return { kind: 'ignore' };
    }
    this.pending.delete(message.requestId);
    this.changed();
    switch (message.outcome) {
      case 'applied': {
        const superseded = (this.versions.get(pending.sessionId) ?? 0) !== pending.stateVersion;
        return {
          kind: 'applied',
          sessionId: pending.sessionId,
          humanActive: superseded || message.humanActive === undefined ? null : message.humanActive,
        };
      }
      case 'refused':
        this.notices.set(pending.sessionId, CONTROL_NOTICES.refused);
        return { kind: 'refused', sessionId: pending.sessionId };
      case 'uncertain':
        this.notices.set(pending.sessionId, CONTROL_NOTICES.uncertain);
        return { kind: 'reread', sessionId: pending.sessionId, connectionId: pending.connectionId };
    }
  }

  /** The client deadline passed for a request; a late result is then ignored. */
  timeout(requestId: string): SubagentControlSettlement {
    const pending = this.pending.get(requestId);
    if (pending === undefined) return { kind: 'ignore' };
    this.pending.delete(requestId);
    this.notices.set(pending.sessionId, CONTROL_NOTICES.timeout);
    this.changed();
    return { kind: 'reread', sessionId: pending.sessionId, connectionId: pending.connectionId };
  }

  /**
   * Settle as lost every request whose socket is gone: its connection is missing or not
   * connected, or a different socket now serves it (a genuine reconnect). Another `hello_ack` on
   * the same socket (a readiness refresh) changes nothing, so a request still queued at the
   * daemon keeps waiting for its result.
   */
  reconcileSockets(connections: readonly ConnectionState[]): SubagentControlSettlement[] {
    const settlements: SubagentControlSettlement[] = [];
    for (const connectionId of this.pendingConnectionIds()) {
      const connection = connections.find((c) => c.connectionId === connectionId);
      const socket = connection?.status === 'connected' ? (connection.socket ?? null) : null;
      const gone = [...this.pending.values()].filter(
        (p) => p.connectionId === connectionId && (socket === null || p.socket !== socket),
      );
      for (const p of gone) {
        this.pending.delete(p.requestId);
        this.notices.set(p.sessionId, CONTROL_NOTICES.lost);
        settlements.push({ kind: 'reread', sessionId: p.sessionId, connectionId });
      }
    }
    if (settlements.length > 0) this.changed();
    return settlements;
  }

  /** The short message a worker shows after its last request, if any. */
  notice(sessionId: string): string | null {
    return this.notices.get(sessionId) ?? null;
  }

  dismissNotice(sessionId: string): void {
    if (this.notices.delete(sessionId)) this.changed();
  }

  /**
   * Record a `subagent_attention` for a parent this client shows. A repeated `eventId` is shown
   * once. Returns whether it was recorded.
   */
  attend(
    message: Pick<SubagentAttentionMessage, 'parentSessionId' | 'sessionId' | 'eventId' | 'reason'>,
    parentShown: boolean,
  ): boolean {
    if (!parentShown || this.seenEvents.has(message.eventId)) return false;
    this.seenEvents.add(message.eventId);
    if (this.seenEvents.size > MAX_SEEN_ATTENTION_EVENTS) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest !== undefined) this.seenEvents.delete(oldest);
    }
    const entries = this.attention.get(message.parentSessionId) ?? [];
    const next = [
      ...entries,
      { eventId: message.eventId, sessionId: message.sessionId, reason: message.reason },
    ].slice(-MAX_ATTENTION_PER_PARENT);
    this.attention.set(message.parentSessionId, next);
    this.changed();
    return true;
  }

  /** A parent's open attention entries, oldest first. */
  attentionFor(parentSessionId: string): readonly SubagentAttentionEntry[] {
    return this.attention.get(parentSessionId) ?? [];
  }

  /** The person opened this session: clear it as a parent, and as a worker on any parent. */
  opened(sessionId: string): void {
    let changed = this.attention.delete(sessionId);
    for (const [parent, entries] of this.attention) {
      const kept = entries.filter((e) => e.sessionId !== sessionId);
      if (kept.length === entries.length) continue;
      changed = true;
      if (kept.length === 0) this.attention.delete(parent);
      else this.attention.set(parent, kept);
    }
    if (changed) this.changed();
  }
}

/** The tile text for a parent's attention entries, or null when there are none. */
export function attentionLabel(entries: readonly SubagentAttentionEntry[]): string | null {
  if (entries.length === 0) return null;
  const asks = entries.filter((e) => e.reason === 'permission').length;
  const workers = new Set(entries.map((e) => e.sessionId)).size;
  if (asks > 0) return workers === 1 ? 'Worker asks permission' : `${workers} workers ask permission`;
  return workers === 1 ? 'Worker finished' : `${workers} workers finished`;
}

/** The Board state the session tiles and the chat header read (M2). */
export interface SessionListBoard {
  readonly control: (session: UISession) => SubagentControlView;
  readonly notice: (sessionId: string) => string | null;
  readonly attention: (sessionId: string) => string | null;
  readonly onControl: (session: UISession, action: SubagentControlAction) => void;
}

/** Read a {@link SubagentBoard} for rendering, against the current connections. */
export function sessionListBoard(
  board: SubagentBoard,
  connections: readonly ConnectionState[],
  onControl: SessionListBoard['onControl'],
): SessionListBoard {
  return {
    control: (session) => subagentControlView(session, connections, board.isPending(session.id)),
    notice: (sessionId) => board.notice(sessionId),
    attention: (sessionId) => attentionLabel(board.attentionFor(sessionId)),
    onControl,
  };
}
