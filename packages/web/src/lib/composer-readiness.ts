/**
 * Unified composer readiness projection across Claude (`pty_guarded`), Codex (`structured`),
 * Antigravity ACP (`acp_prompt`), and read-only (`read_only`) sessions on Direct and Relay routes.
 *
 * Resolves explicit wire `chatMode` first, falling back to `legacySessionChatMode` only when
 * `chatMode` is omitted (older daemon) or unrecognized (newer daemon).
 */

import { harnessLabel } from '@/lib/session-display';
import {
  type CodexComposerConnection,
  type CodexComposerSession,
  type CodexComposerUnavailableReason,
  projectCodexComposerReadiness,
} from '@/lib/structured-chat';
import type { ConnectionState, UISession } from '@/types';
import {
  STRUCTURED_CHAT_CAPABILITY,
  type SessionChatMode,
  hubSupport,
  isSessionChatMode,
  legacySessionChatMode,
} from '@remi/shared';

/** Notice for a legacy Relay `agy` session whose `chatMode` was omitted (CP-FINAL seam finding 2). */
export const AGY_RELAY_CHAT_UNAVAILABLE =
  'Antigravity chat is not available over the relay. Connect directly with a signed device to chat with an ACP session, or reply in its terminal.';

/** Notice for an explicit headless `agy` ACP session (`chatMode === 'acp_prompt'`) reached over Relay. */
export const AGY_ACP_RELAY_CHAT_UNAVAILABLE =
  'Antigravity ACP chat is not available over the relay. Connect directly with a signed device to chat with this session.';

/** Notice for an `agy` ACP session whose writer is closed/fenced or whose host has auth disabled. */
export const AGY_ACP_CHAT_UNAVAILABLE =
  'Antigravity ACP chat is unavailable on this session. Connect with authentication enabled or start a new session.';

/** Notice for an `agy` ACP session on an unauthenticated Direct connection. */
export const AGY_ACP_DIRECT_AUTH_REQUIRED =
  'Antigravity ACP chat requires an authenticated direct connection.';

export type ComposerRouteMode = 'direct' | 'relay' | 'offline';

export type UnifiedComposerUnavailableReason =
  | CodexComposerUnavailableReason
  | 'relay_not_supported'
  | 'direct_unsigned'
  | 'acp_closed';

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

function hasLiveStructuredCapability(
  session: Pick<UISession, 'id' | 'connectionId'>,
  connection:
    | Pick<
        ConnectionState,
        | 'connectionId'
        | 'status'
        | 'mode'
        | 'sessionId'
        | 'capabilities'
        | 'protocolVersion'
        | 'structuredChatRelayChildren'
      >
    | null
    | undefined,
): boolean {
  if (!connection || connection.status !== 'connected') return false;
  if (connection.connectionId && session.connectionId && connection.connectionId !== session.connectionId) {
    return false;
  }
  if (connection.mode === 'relay') {
    const child = connection.structuredChatRelayChildren?.find(
      (entry) => entry.sessionId === session.id,
    );
    return child?.capabilitySupported === true;
  }
  if (connection.sessionId !== session.id || connection.capabilities === undefined) return false;
  return hubSupport(
    { protocolVersion: connection.protocolVersion, capabilities: connection.capabilities },
    [STRUCTURED_CHAT_CAPABILITY],
  ).supported;
}

/** Resolve the explicit wire `chatMode` when known, else fall back to legacy harness/flag rules. */
export function resolveSessionChatMode(
  session: Pick<UISession, 'id' | 'connectionId' | 'harness' | 'acceptsTypedChat' | 'chatMode'>,
  connection?:
    | Pick<
        ConnectionState,
        | 'connectionId'
        | 'status'
        | 'mode'
        | 'sessionId'
        | 'chatMode'
        | 'capabilities'
        | 'protocolVersion'
        | 'structuredChatRelayChildren'
      >
    | null,
): { readonly chatMode: SessionChatMode; readonly explicit: boolean } {
  if (isSessionChatMode(session.chatMode)) {
    return { chatMode: session.chatMode, explicit: true };
  }
  const connectionMatchesSession =
    connection != null &&
    connection.mode !== 'relay' &&
    connection.sessionId !== null &&
    connection.sessionId === session.id &&
    (!connection.connectionId || connection.connectionId === session.connectionId);
  if (connectionMatchesSession && isSessionChatMode(connection.chatMode)) {
    return { chatMode: connection.chatMode, explicit: true };
  }
  if (
    session.harness === 'codex' &&
    session.acceptsTypedChat === false &&
    hasLiveStructuredCapability(session, connection)
  ) {
    return { chatMode: 'structured', explicit: false };
  }
  return {
    chatMode: legacySessionChatMode(session.harness, session.acceptsTypedChat),
    explicit: false,
  };
}

/**
 * Project one unified composer readiness state for any session and route.
 */
export function projectComposerReadiness(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): UnifiedComposerReadiness {
  const { chatMode, explicit } = resolveSessionChatMode(session, connection);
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

  if (chatMode === 'acp_prompt') {
    if (routeMode === 'relay') {
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'relay_not_supported',
        message: explicit ? AGY_ACP_RELAY_CHAT_UNAVAILABLE : AGY_RELAY_CHAT_UNAVAILABLE,
      };
    }
    if (session.source === 'transcript') {
      return {
        status: 'read_only',
        chatMode,
        routeMode,
        message: 'This Antigravity session is not attached to a live daemon.',
      };
    }
    if (session.acceptsTypedChat === false) {
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'acp_closed',
        message: AGY_ACP_CHAT_UNAVAILABLE,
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
    if (!connection) {
      if (
        session.connectionStatus === 'connecting' ||
        session.connectionStatus === 'authenticating' ||
        session.connectionStatus === 'reconnecting'
      ) {
        return { status: 'connecting', chatMode, routeMode, message: 'Connecting to Antigravity…' };
      }
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'offline',
        message: 'Antigravity connection is offline. Reconnect the host connection to send.',
      };
    }
    if (
      connection.status === 'connecting' ||
      connection.status === 'authenticating' ||
      connection.status === 'reconnecting'
    ) {
      return { status: 'connecting', chatMode, routeMode, message: 'Connecting to Antigravity…' };
    }
    if (connection.status !== 'connected') {
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'offline',
        message: 'Antigravity connection is offline. Reconnect the host connection to send.',
      };
    }
    if (connection.signedDirect !== true) {
      return {
        status: 'unavailable',
        chatMode,
        routeMode,
        reason: 'direct_unsigned',
        message: AGY_ACP_DIRECT_AUTH_REQUIRED,
      };
    }
    return { status: 'ready', chatMode, routeMode };
  }

  if (chatMode === 'pty_guarded') {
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

  // `read_only`: legacy relay daemons mask `acceptsTypedChat: false` on agy ACP without sending
  // `chatMode`, so keep the neutral relay notice when `chatMode` was omitted.
  if (!explicit && session.harness === 'agy' && routeMode === 'relay') {
    return {
      status: 'unavailable',
      chatMode,
      routeMode,
      reason: 'relay_not_supported',
      message: AGY_RELAY_CHAT_UNAVAILABLE,
    };
  }
  return {
    status: 'read_only',
    chatMode,
    routeMode,
    message: `This ${harnessLabel(session.harness) ?? 'Claude'} session is read-only from Remi; reply in the terminal.`,
  };
}
