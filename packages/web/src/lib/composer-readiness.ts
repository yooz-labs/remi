/**
 * Unified composer readiness projection across Claude (`pty_guarded`), Codex (`structured`),
 * and read-only (`read_only`) sessions on Direct and Relay routes.
 *
 * Enforces `read_only` for `agy` sessions first (regardless of conflicting wire fields), then
 * resolves explicit wire `chatMode`, falling back to `legacySessionChatMode` only when `chatMode`
 * is omitted (older daemon) or unrecognized (newer daemon).
 */

import { harnessLabel } from '@/lib/session-display';
import {
  type ChatSubmitHandoff,
  type CodexComposerConnection,
  type CodexComposerSession,
  type CodexComposerUnavailableReason,
  projectCodexComposerReadiness,
} from '@/lib/structured-chat';
import type { ChatSubmitOutcome } from '@remi/shared';
import type { ConnectionState, UISession } from '@/types';
import {
  type SessionChatMode,
  isSessionChatMode,
  legacySessionChatMode,
} from '@remi/shared';

export type ComposerRouteMode = 'direct' | 'relay' | 'offline';

export type UnifiedComposerUnavailableReason = CodexComposerUnavailableReason;

export type UnifiedComposerReadiness =
  | {
      readonly status: 'ready';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly threadId?: string;
    }
  | {
      readonly status: 'connecting';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly message: string;
      readonly stalledMessage?: string;
    }
  | {
      readonly status: 'waiting_for_thread';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly message: string;
      readonly stalledMessage: string;
    }
  | {
      readonly status: 'submitting';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly message: string;
      readonly forCurrentSession: boolean;
    }
  | {
      readonly status: 'needs_reconnect';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly message: string;
    }
  | {
      readonly status: 'read_only';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly message: string;
    }
  | {
      readonly status: 'unavailable';
      readonly chatMode: SessionChatMode;
      readonly routeMode: ComposerRouteMode;
      readonly reason: UnifiedComposerUnavailableReason;
      readonly message: string;
      readonly canCheckSession?: boolean;
    };

export type ComposerSession = CodexComposerSession & Pick<UISession, 'chatMode'>;

export type ComposerConnection = CodexComposerConnection & Pick<ConnectionState, 'chatMode'>;

/** Resolve the explicit wire `chatMode` when known, else fall back to legacy harness/flag rules. */
export function resolveSessionChatMode(
  session: Pick<UISession, 'id' | 'connectionId' | 'harness' | 'acceptsTypedChat' | 'chatMode'>,
  connection?:
    | Pick<
        ConnectionState,
        | 'connectionId'
        | 'mode'
        | 'sessionId'
        | 'harness'
        | 'chatMode'
        | 'structuredChatRelayChildren'
      >
    | null,
): { readonly chatMode: SessionChatMode; readonly explicit: boolean } {
  const connectionMatchesSession =
    connection != null &&
    connection.mode !== 'relay' &&
    connection.sessionId !== null &&
    connection.sessionId === session.id &&
    (!connection.connectionId || connection.connectionId === session.connectionId);
  const relayChild =
    connection?.mode === 'relay'
      ? connection.structuredChatRelayChildren?.find((entry) => entry.sessionId === session.id)
      : undefined;
  const isAgy =
    session.harness === 'agy' ||
    (connectionMatchesSession && session.harness === undefined && connection.harness === 'agy') ||
    (session.harness === undefined && relayChild?.harness === 'agy');
  if (isAgy) {
    return {
      chatMode: 'read_only',
      explicit:
        session.chatMode === 'read_only' ||
        relayChild?.chatMode === 'read_only' ||
        (connectionMatchesSession && connection.chatMode === 'read_only'),
    };
  }
  if (isSessionChatMode(session.chatMode)) {
    return { chatMode: session.chatMode, explicit: true };
  }
  if (relayChild && isSessionChatMode(relayChild.chatMode)) {
    return { chatMode: relayChild.chatMode, explicit: true };
  }
  if (connectionMatchesSession && isSessionChatMode(connection.chatMode)) {
    return { chatMode: connection.chatMode, explicit: true };
  }
  return {
    chatMode: legacySessionChatMode(session.harness, session.acceptsTypedChat),
    explicit: false,
  };
}

/** Map a non-ready or non-structured unified composer readiness state to a structured-send refusal. */
export function composerReadinessRefusal(
  readiness: UnifiedComposerReadiness,
): Extract<ChatSubmitHandoff, { started: false }> {
  let code: Extract<ChatSubmitOutcome, { readonly outcome: 'refused' }>['code'] = 'unavailable';
  if (readiness.status === 'read_only') {
    return { started: false, outcome: { outcome: 'refused', code: 'unsupported' }, reason: readiness.message };
  }
  if (readiness.status === 'ready') {
    return {
      started: false,
      outcome: { outcome: 'refused', code: 'unsupported' },
      reason: 'This session does not accept structured chat.',
    };
  }
  if (readiness.status === 'submitting' || readiness.status === 'needs_reconnect') {
    code = 'busy';
  } else if (readiness.status === 'unavailable') {
    if (readiness.reason === 'binding_mismatch') code = 'binding_changed';
    if (readiness.reason === 'unsupported' || readiness.reason === 'read_only') code = 'unsupported';
  }
  return { started: false, outcome: { outcome: 'refused', code }, reason: readiness.message };
}

/**
 * Project one unified composer readiness state for any session and route.
 */
export function projectComposerReadiness(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): UnifiedComposerReadiness {
  const { chatMode } = resolveSessionChatMode(session, connection);
  const routeMode: ComposerRouteMode = !connection
    ? 'offline'
    : connection.mode === 'relay'
      ? 'relay'
      : 'direct';

  if (chatMode === 'structured') {
    const codex = projectCodexComposerReadiness(session, connection);
    switch (codex.status) {
      case 'ready':
        return { status: 'ready', chatMode, routeMode, threadId: codex.threadId };
      case 'connecting':
        return {
          status: 'connecting',
          chatMode,
          routeMode,
          message: codex.message,
          ...(codex.stalledMessage !== undefined && { stalledMessage: codex.stalledMessage }),
        };
      case 'waiting_for_thread':
        return {
          status: 'waiting_for_thread',
          chatMode,
          routeMode,
          message: codex.message,
          stalledMessage: codex.stalledMessage,
        };
      case 'submitting':
        return {
          status: 'submitting',
          chatMode,
          routeMode,
          message: codex.message,
          forCurrentSession: codex.forCurrentSession,
        };
      case 'needs_reconnect':
        return { status: 'needs_reconnect', chatMode, routeMode, message: codex.message };
      case 'unavailable':
        if (codex.reason === 'read_only' || codex.reason === 'queued') {
          return { status: 'read_only', chatMode, routeMode, message: codex.message };
        }
        return {
          status: 'unavailable',
          chatMode,
          routeMode,
          reason: codex.reason,
          message: codex.message,
          ...(codex.canCheckSession !== undefined && { canCheckSession: codex.canCheckSession }),
        };
    }
  }

  if (chatMode === 'pty_guarded') {
    if (session.acceptsTypedChat === false) {
      return {
        status: 'read_only',
        chatMode,
        routeMode,
        message: `This ${harnessLabel(session.harness) ?? 'Claude'} session is read-only from Remi; reply in the terminal.`,
      };
    }
    if (session.source === 'transcript') {
      return {
        status: 'read_only',
        chatMode,
        routeMode,
        message: `This ${harnessLabel(session.harness) ?? 'Claude'} session is not attached to a live daemon.`,
      };
    }
    if (session.attachState === 'queued' || connection?.attachState === 'queued') {
      return {
        status: 'read_only',
        chatMode,
        routeMode,
        message: 'Read-only: another device is attached to this session.',
      };
    }
    if (connection) {
      if (
        connection.status === 'connecting' ||
        connection.status === 'authenticating' ||
        connection.status === 'reconnecting'
      ) {
        return { status: 'connecting', chatMode, routeMode, message: 'Connecting…' };
      }
      if (connection.status !== 'connected') {
        return {
          status: 'unavailable',
          chatMode,
          routeMode,
          reason: 'offline',
          message: 'Not connected.',
        };
      }
      return { status: 'ready', chatMode, routeMode };
    }
    if (
      session.connectionStatus === 'connecting' ||
      session.connectionStatus === 'authenticating' ||
      session.connectionStatus === 'reconnecting'
    ) {
      return { status: 'connecting', chatMode, routeMode, message: 'Connecting…' };
    }
    if (session.connectionStatus !== 'connected') {
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'offline',
        message: 'Not connected.',
      };
    }
    return { status: 'ready', chatMode, routeMode };
  }

  return {
    status: 'read_only',
    chatMode,
    routeMode,
    message: `This ${harnessLabel(session.harness) ?? 'Claude'} session is read-only from Remi; reply in the terminal.`,
  };
}
