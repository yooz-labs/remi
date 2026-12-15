/**
 * A delegated worker on the Board, and a parent's worker attention (M2).
 *
 * The host (cli.ts) hands this module its current delegation through a structural view, so this
 * harness-neutral handler imports nothing from `mcp/`. What it serves:
 * - a worker's Board fields (`parentSessionId` only when the parent's owner is visible to
 *   devices, and `humanActive`) for its session-list entry and session-bearing ack;
 * - `subagent_session_state` to opted-in (`subagent_board`) connections when the worker's
 *   delegation binds, its latch changes, and its delegation ends (both fields absent then);
 * - one agent-attributed transcript row per accepted parent message, kept (bounded) for replay to
 *   an attaching opted-in connection and for history loads, under the same entry id;
 * - `subagent_attention` to the parent's opted-in connections, once per event id;
 * - the worker as a takeover target for `SubagentControlService`.
 * A legacy connection (no `subagent_board`) gets none of the pushed messages or rows, and every
 * recipient's device grant is checked again before each push (a revoked idle socket is closed,
 * not sent to). Every callback from a delegation that is no longer the host's current one is ignored.
 */

import {
  type ProtocolMessage,
  SUBAGENT_BOARD_CAPABILITY,
  type SubagentAttentionReason,
  type TranscriptContentMessage,
  type UUID,
  createSubagentAttention,
  createSubagentSessionState,
  createTranscriptContent,
  generateId,
  now,
} from '@remi/shared';
import type { InboxControlCommit, InboxResult } from '../../session/session-inbox.ts';
import type { SubagentBoardFields } from './session-list-entries.ts';
import type { SubagentControlTarget } from './subagent-control-events.ts';

/** What this module reads of the host's delegation (`DelegatedSession`, structurally). */
export interface BoardDelegation {
  readonly sessionId: string;
  readonly role: 'parent' | 'child';
  readonly active: boolean;
  boardState(): { readonly parentSessionId: string | null; readonly humanActive: boolean } | null;
  currentIncarnation(): string | null;
  readonly inbox: {
    takeOver(commit?: InboxControlCommit): Promise<InboxResult>;
    handBack(commit?: InboxControlCommit): Promise<InboxResult>;
    readonly isHumanActive: boolean;
  } | null;
}

/** One connection the host can push to. */
export interface BoardConnection {
  readonly id: UUID;
  readonly isConnected: boolean;
  readonly connectionClientCapabilities: readonly string[];
  /**
   * The connection's current route authority (its device grant), checked again before every push;
   * false closes a revoked connection and sends it nothing.
   */
  routeStillAuthorized(): boolean;
}

export interface SubagentBoardDeps {
  /** The host's current delegation, or null. */
  readonly delegation: () => BoardDelegation | null;
  /** Every direct connection of this daemon. */
  readonly connections: () => readonly BoardConnection[];
  /** The session a connection is attached to, if any. */
  readonly sessionOfConnection: (connectionId: UUID) => string | undefined;
  /** Whether a session's owner is hidden from devices (#1749). */
  readonly isHidden: (sessionId: string) => boolean;
  readonly send: (connectionId: UUID, message: ProtocolMessage) => void;
}

/** Agent rows kept per daemon (one session) for replay and history loads. */
export const AGENT_ROW_LIMIT = 64;
/** Attention event ids a parent remembers having shown. */
export const ATTENTION_SEEN_LIMIT = 256;

export function createSubagentBoard(deps: SubagentBoardDeps) {
  const agentRows: TranscriptContentMessage[] = [];
  const attentionSeen: string[] = [];

  const current = (delegation: BoardDelegation): boolean => delegation === deps.delegation();

  const optedIn = (): readonly BoardConnection[] =>
    deps
      .connections()
      .filter(
        (connection) =>
          connection.isConnected &&
          connection.connectionClientCapabilities.includes(SUBAGENT_BOARD_CAPABILITY) &&
          connection.routeStillAuthorized(),
      );

  const attachedTo = (sessionId: string): readonly BoardConnection[] =>
    optedIn().filter((connection) => deps.sessionOfConnection(connection.id) === sessionId);

  const push = (message: ProtocolMessage, to: readonly BoardConnection[]): void => {
    for (const connection of to) deps.send(connection.id, message);
  };

  /** The Board fields of `sessionId` while it is this daemon's bound delegated worker. */
  function boardFor(sessionId: UUID): SubagentBoardFields | undefined {
    const delegation = deps.delegation();
    if (delegation === null || delegation.sessionId !== sessionId) return undefined;
    const state = delegation.boardState();
    if (state === null) return undefined;
    const parent = state.parentSessionId;
    return {
      humanActive: state.humanActive,
      ...(parent !== null && !deps.isHidden(parent) && { parentSessionId: parent as UUID }),
    };
  }

  /** Push the worker's state, or its clearing once the delegation ended. */
  function publishState(delegation: BoardDelegation): void {
    if (!current(delegation) || delegation.role !== 'child') return;
    const sessionId = delegation.sessionId as UUID;
    if (deps.isHidden(sessionId)) return;
    push(createSubagentSessionState(sessionId, boardFor(sessionId) ?? {}), optedIn());
  }

  /**
   * The parent's text a worker accepted, as one small transcript row with a stable Remi entry id:
   * no harness writer names the transcript entry its input became, so the harness's own echo
   * stays unlabelled and this row carries the attribution. A Claude PTY write (`pty`) is only
   * submitted, so its row's message state is `sent`; a write the harness accepted is `delivered`.
   * Refused, uncertain and partial writes never reach here (the inbox reports accepted ones).
   */
  function recordAgentInput(
    delegation: BoardDelegation,
    text: string,
    method: string | undefined,
  ): void {
    if (!current(delegation) || delegation.role !== 'child') return;
    const sessionId = delegation.sessionId as UUID;
    const at = now();
    const row = createTranscriptContent(
      sessionId,
      `remi-agent-${generateId()}`,
      'user',
      text,
      {
        id: generateId(),
        sessionId,
        sender: 'user',
        content: text,
        createdAt: at,
        state: method === 'pty' ? 'sent' : 'delivered',
        stateChangedAt: at,
        isEditing: false,
        bullets: [],
      },
      false,
      { sender: 'agent' },
    );
    agentRows.push(row);
    if (agentRows.length > AGENT_ROW_LIMIT) agentRows.shift();
    if (!deps.isHidden(sessionId)) push(row, attachedTo(sessionId));
  }

  /** The kept agent rows of `sessionId`, for an opted-in, visible requester only. */
  function agentRowsFor(
    connectionId: UUID,
    sessionId: string,
  ): readonly TranscriptContentMessage[] {
    if (deps.isHidden(sessionId)) return [];
    if (!optedIn().some((connection) => connection.id === connectionId)) return [];
    return agentRows.filter((row) => row.sessionId === sessionId);
  }

  /** An opted-in connection that attached gets the kept rows again (same entry ids). */
  function replayAgentRows(connectionId: UUID, sessionId: UUID): void {
    for (const row of agentRowsFor(connectionId, sessionId)) deps.send(connectionId, row);
  }

  /**
   * One of this parent's workers needs a look: tell the parent's opted-in connections once per
   * event, while this is still the current bound delegation and both sessions are visible.
   */
  function showAttention(
    delegation: BoardDelegation,
    event: {
      readonly sessionId: string;
      readonly reason: SubagentAttentionReason;
      readonly eventId: string;
    },
  ): void {
    if (!current(delegation) || delegation.role !== 'parent' || !delegation.active) return;
    if (attentionSeen.includes(event.eventId)) return;
    attentionSeen.push(event.eventId);
    if (attentionSeen.length > ATTENTION_SEEN_LIMIT) attentionSeen.shift();
    const parentId = delegation.sessionId as UUID;
    if (deps.isHidden(parentId) || deps.isHidden(event.sessionId)) return;
    push(
      createSubagentAttention(parentId, event.sessionId as UUID, event.eventId, event.reason),
      optedIn(),
    );
  }

  /** The live worker behind `sessionId` for a remote takeover; null for anything else. */
  function controlTarget(sessionId: UUID): SubagentControlTarget | null {
    const delegation = deps.delegation();
    const inbox = delegation?.inbox;
    if (!delegation || !inbox || delegation.sessionId !== sessionId) return null;
    if (delegation.role !== 'child' || delegation.boardState() === null) return null;
    return {
      delegation,
      incarnation: () => delegation.currentIncarnation(),
      takeOver: (commit) => inbox.takeOver(commit),
      handBack: (commit) => inbox.handBack(commit),
      humanActive: () => inbox.isHumanActive,
    };
  }

  return {
    boardFor,
    publishState,
    recordAgentInput,
    agentRowsFor,
    replayAgentRows,
    showAttention,
    controlTarget,
  };
}

export type SubagentBoard = ReturnType<typeof createSubagentBoard>;
