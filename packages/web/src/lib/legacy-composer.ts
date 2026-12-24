/**
 * The message box for a daemon or a hub that does not list `unified_composer` (ADR 0053): v0.9.7 and
 * older. Which frame such a daemon takes depends on the harness's name, so every rule that reads the
 * name to decide how a message or an image goes out is in this file, unchanged from v0.9.7. A session
 * on the unified path never gets here (`composerPathOf`).
 *
 * Explicit wire `chatMode` wins, except that `agy` is always read-only. `legacySessionChatMode` fills
 * in when `chatMode` is omitted (older daemon) or unrecognized.
 */

import { composerPathOf } from '@/lib/composer-routes';
import type { ImageUploadContext } from '@/lib/image-upload';
import { harnessLabel } from '@/lib/session-display';
import {
  type ChatSubmitHandoff,
  type StructuredChatController,
  chatSubmissionLabel,
  refusedHandoff,
} from '@/lib/structured-chat';
import type { ConnectionState, UISession } from '@/types';
import {
  type ChatSubmitOutcome,
  type ComposerBinding,
  type HarnessId,
  STRUCTURED_CHAT_CAPABILITY,
  type SessionChatMode,
  type UUID,
  hubSupport,
  isSessionChatMode,
  legacySessionChatMode,
} from '@remi/shared';
import { IMAGE_STAGING_CAPABILITY } from '../../../shared/src/image-staging.ts';

/** The binding on an ack or a row. A daemon before #1179 names no harness, which means Claude. */
export function harnessBindingOf(named: {
  readonly harness?: string | undefined;
  readonly harnessSessionId?: string | null | undefined;
  readonly claudeSessionId?: string | null | undefined;
}): ComposerBinding {
  const harness = named.harness ?? 'claude';
  return {
    harness,
    harnessSessionId:
      named.harnessSessionId ?? (harness === 'claude' ? (named.claudeSessionId ?? null) : null),
  };
}

/** Whether an older daemon takes this session's messages as `chat_submit_request`. */
export function usesStructuredChat(
  session: { readonly harness?: string | undefined } | null | undefined,
): boolean {
  return session?.harness === 'codex';
}

/** Whether an older daemon can put an image into this session's draft (ADR 0042). */
export function takesImageDraft(session: { readonly harness?: string | undefined }): boolean {
  return session.harness === undefined || session.harness === 'claude';
}

/** The upload contexts that `image_staging` covers in v0.9.x: signed Direct and Claude. */
export function legacyImageContext(context: ImageUploadContext): boolean {
  return (
    context.transport === 'direct' &&
    context.binding.harness === 'claude' &&
    hubSupport({ protocolVersion: context.protocolVersion, capabilities: context.capabilities }, [
      IMAGE_STAGING_CAPABILITY,
    ]).supported
  );
}

export type CodexComposerUnavailableReason =
  | 'read_only'
  | 'queued'
  | 'offline'
  | 'unsupported'
  | 'wrong_child'
  | 'binding_mismatch';

/** Projected composer readiness for a Codex session on a concrete connection. */
export type CodexComposerReadiness =
  | { readonly status: 'connecting'; readonly message: string; readonly stalledMessage?: string }
  | {
      readonly status: 'waiting_for_thread';
      readonly message: string;
      readonly stalledMessage: string;
    }
  | {
      readonly status: 'submitting';
      readonly message: string;
      readonly forCurrentSession: boolean;
    }
  | { readonly status: 'ready'; readonly threadId: string }
  | { readonly status: 'needs_reconnect'; readonly message: string }
  | {
      readonly status: 'unavailable';
      readonly reason: CodexComposerUnavailableReason;
      readonly message: string;
      readonly canCheckSession?: boolean;
    };

export type CodexComposerSession = Pick<
  UISession,
  | 'id'
  | 'connectionId'
  | 'harness'
  | 'harnessSessionId'
  | 'acceptsTypedChat'
  | 'attachState'
  | 'connectionStatus'
  | 'source'
>;

export type CodexComposerConnection = Pick<
  ConnectionState,
  | 'connectionId'
  | 'status'
  | 'mode'
  | 'sessionId'
  | 'attachState'
  | 'capabilities'
  | 'protocolVersion'
  | 'signedDirect'
  | 'harness'
  | 'harnessSessionId'
  | 'structuredChatNeedsReconnect'
  | 'structuredChatPending'
  | 'structuredChatRelayResumingSessionId'
  | 'structuredChatRelayChildren'
>;

/** Keep send-time refusals consistent with the selected composer's projected route. */
export function codexReadinessRefusal(
  readiness: Exclude<CodexComposerReadiness, { status: 'ready' }>,
): Extract<ChatSubmitHandoff, { started: false }> {
  let code: Extract<ChatSubmitOutcome, { outcome: 'refused' }>['code'] = 'unavailable';
  if (readiness.status === 'submitting' || readiness.status === 'needs_reconnect') code = 'busy';
  if (readiness.status === 'unavailable') {
    if (readiness.reason === 'binding_mismatch') code = 'binding_changed';
    if (readiness.reason === 'unsupported' || readiness.reason === 'read_only') code = 'unsupported';
  }
  return refusedHandoff(code, readiness.message);
}

function stalledWaitGuidance(mode: 'direct' | 'relay'): string {
  if (mode === 'relay') {
    return 'Still waiting for Codex thread. Open the terminal on the host machine to check Codex or dismiss any startup prompt.';
  }
  return 'Still waiting for Codex thread. Open the host terminal (or run remi attach) to check Codex or dismiss any startup prompt.';
}

function projectThreadAndControllerState(
  session: CodexComposerSession,
  connection: CodexComposerConnection,
  routeThreadId: string | null,
): CodexComposerReadiness {
  const sessionThreadId = session.harnessSessionId;
  const normalizedRouteThread = routeThreadId && routeThreadId.length > 0 ? routeThreadId : null;
  if (!normalizedRouteThread) {
    if (typeof sessionThreadId === 'string' && sessionThreadId.length > 0) {
      return {
        status: 'unavailable',
        reason: 'binding_mismatch',
        message: 'Codex thread binding is no longer current; refresh before sending.',
      };
    }
    return {
      status: 'waiting_for_thread',
      message: 'Waiting for Codex thread…',
      stalledMessage: stalledWaitGuidance(connection.mode),
    };
  }
  if (sessionThreadId !== undefined && sessionThreadId !== normalizedRouteThread) {
    return {
      status: 'unavailable',
      reason: 'binding_mismatch',
      message:
        sessionThreadId === null
          ? 'Codex thread binding is out of sync; refresh before sending.'
          : 'Codex thread binding changed; refresh before sending.',
    };
  }
  if (connection.structuredChatPending) {
    const forCurrentSession =
      connection.structuredChatPending.sessionId === session.id &&
      connection.structuredChatPending.threadId === normalizedRouteThread;
    return {
      status: 'submitting',
      forCurrentSession,
      message: forCurrentSession
        ? 'Sending to Codex…'
        : 'Another Codex submission is in progress on this connection…',
    };
  }
  if (connection.structuredChatNeedsReconnect === true) {
    return {
      status: 'needs_reconnect',
      message: 'Delivery unknown. Check the session, then reconnect before sending again.',
    };
  }
  return { status: 'ready', threadId: normalizedRouteThread };
}

/**
 * Shared projection of Codex composer readiness for the selected session, concrete
 * connection/child route, and current thread binding.
 */
export function projectCodexComposerReadiness(
  session: CodexComposerSession,
  connection: CodexComposerConnection | null | undefined,
): CodexComposerReadiness {
  if (session.harness !== 'codex') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Selected session is not a Codex session.',
    };
  }
  if (session.acceptsTypedChat === false) {
    return {
      status: 'unavailable',
      reason: 'read_only',
      message: 'This Codex session is read-only from Remi; reply in the terminal.',
    };
  }
  if (session.source === 'transcript') {
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'This Codex session is not attached to a live daemon.',
    };
  }
  if (!connection || (connection.connectionId && session.connectionId !== connection.connectionId)) {
    if (
      session.connectionStatus === 'connecting' ||
      session.connectionStatus === 'authenticating' ||
      session.connectionStatus === 'reconnecting'
    ) {
      return { status: 'connecting', message: 'Connecting to Codex…' };
    }
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'Codex connection is offline. Reconnect the host connection to send.',
    };
  }
  if (
    connection.status === 'connecting' ||
    connection.status === 'authenticating' ||
    connection.status === 'reconnecting'
  ) {
    return { status: 'connecting', message: 'Connecting to Codex…' };
  }
  if (connection.status !== 'connected') {
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'Codex connection is offline. Reconnect the host connection to send.',
    };
  }
  if (connection.mode === 'relay') {
    const child = connection.structuredChatRelayChildren?.find(
      (entry) => entry.sessionId === session.id,
    );
    if (!child) {
      if (connection.structuredChatRelayResumingSessionId === session.id) {
        return {
          status: 'connecting',
          message: 'Connecting to Codex session…',
          stalledMessage:
            'Still connecting to Codex. Open the terminal on the host machine to check whether the session is running.',
        };
      }
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Not attached to this Codex session over the relay.',
        canCheckSession: true,
      };
    }
    if (child.attachState === 'queued' || session.attachState === 'queued') {
      return {
        status: 'unavailable',
        reason: 'queued',
        message: 'Read-only: another device is attached to this session.',
      };
    }
    if (child.attachState !== 'attached') {
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Not attached to this Codex session over the relay.',
      };
    }
    if (child.harness !== 'codex') {
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Connected child harness does not match Codex.',
      };
    }
    if (!child.capabilitySupported) {
      return {
        status: 'unavailable',
        reason: 'unsupported',
        message: 'Codex structured chat is not available for this child; reply in the host terminal.',
      };
    }
    return projectThreadAndControllerState(session, connection, child.threadId);
  }

  if (connection.capabilities === undefined) {
    return { status: 'connecting', message: 'Connecting to Codex…' };
  }
  if (connection.sessionId !== session.id) {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'This connection is not attached to this Codex session.',
    };
  }
  if (connection.attachState === 'queued' || session.attachState === 'queued') {
    return {
      status: 'unavailable',
      reason: 'queued',
      message: 'Read-only: another device is attached to this session.',
    };
  }
  if (connection.attachState !== 'attached') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Not attached to this Codex session.',
    };
  }
  if (connection.signedDirect !== true) {
    return {
      status: 'unavailable',
      reason: 'unsupported',
      message: 'Codex chat requires an authenticated direct connection.',
    };
  }
  if (connection.harness !== undefined && connection.harness !== 'codex') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Connected session harness does not match Codex.',
    };
  }
  if (
    !hubSupport(
      { protocolVersion: connection.protocolVersion, capabilities: connection.capabilities },
      [STRUCTURED_CHAT_CAPABILITY],
    ).supported
  ) {
    return {
      status: 'unavailable',
      reason: 'unsupported',
      message: 'Codex structured chat is not available on this daemon; reply in the host terminal.',
    };
  }
  return projectThreadAndControllerState(
    session,
    connection,
    connection.harnessSessionId ?? null,
  );
}

export type ComposerRouteMode = 'direct' | 'relay' | 'offline';

export type LegacyComposerUnavailableReason = CodexComposerUnavailableReason;

export type LegacyComposerReadiness =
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
      readonly reason: LegacyComposerUnavailableReason;
      readonly message: string;
      readonly canCheckSession?: boolean;
    };

export type ComposerSession = CodexComposerSession & Pick<UISession, 'chatMode'>;

export type ComposerConnection = CodexComposerConnection &
  Pick<
    ConnectionState,
    | 'chatMode'
    | 'composerRoutes'
    | 'composerUnnamedPath'
    | 'composerPending'
    | 'composerNeedsReconnect'
  >;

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
  readiness: LegacyComposerReadiness,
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
 * Readiness as v0.9.7 projected it. It does not check the path: `projectComposerReadiness` does.
 */
export function projectLegacyComposerReadiness(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): LegacyComposerReadiness {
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

export function canSendTypedInputWithConnection(
  liveConnection: ComposerConnection,
  sessionId: UUID,
  session?: ComposerSession,
): boolean {
  if (composerPathOf(liveConnection, sessionId) !== 'legacy') return false;
  if (session) {
    const readiness = projectLegacyComposerReadiness(session, liveConnection);
    return readiness.chatMode === 'pty_guarded' && readiness.status === 'ready';
  }
  const relayChild =
    liveConnection.mode === 'relay'
      ? liveConnection.structuredChatRelayChildren?.find((entry) => entry.sessionId === sessionId)
      : undefined;
  const directMatches =
    liveConnection.mode !== 'relay' && liveConnection.sessionId === sessionId;
  const synthetic: ComposerSession = {
    id: sessionId,
    connectionId: liveConnection.connectionId,
    connectionStatus: liveConnection.status,
    source: 'daemon',
    ...(relayChild
      ? {
          harness: relayChild.harness as HarnessId,
          ...(relayChild.chatMode !== undefined && { chatMode: relayChild.chatMode }),
          ...(relayChild.attachState !== undefined && { attachState: relayChild.attachState }),
        }
      : directMatches
        ? {
            ...(liveConnection.harness !== undefined && { harness: liveConnection.harness }),
            ...(liveConnection.chatMode !== undefined && { chatMode: liveConnection.chatMode }),
          }
        : {}),
  };
  const readiness = projectLegacyComposerReadiness(synthetic, liveConnection);
  return readiness.chatMode === 'pty_guarded' && readiness.status === 'ready';
}

export function submitStructuredChatWithConnection(
  liveConnection: ComposerConnection,
  controller: Pick<StructuredChatController, 'beginSubmit'> | undefined,
  session: ComposerSession,
  content: string,
  id: UUID,
): ChatSubmitHandoff {
  if (composerPathOf(liveConnection, session.id) !== 'legacy') return refusedHandoff('unavailable');
  if (!controller) {
    const outcome = { outcome: 'refused', code: 'unsupported' } as const;
    return { started: false, outcome, reason: chatSubmissionLabel(outcome) };
  }
  const readiness = projectLegacyComposerReadiness(session, liveConnection);
  if (
    readiness.status !== 'ready' ||
    readiness.chatMode !== 'structured' ||
    typeof readiness.threadId !== 'string' ||
    readiness.threadId.length === 0
  ) {
    return composerReadinessRefusal(readiness);
  }
  return controller.beginSubmit(session.id, readiness.threadId, content, id);
}
