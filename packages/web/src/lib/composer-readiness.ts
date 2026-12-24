/**
 * Whether the message box of a session can send, and what it says when it cannot, on every route.
 *
 * The path comes first (`composer-routes.ts`). On the unified path only the connection, the attachment
 * and the `composer` field of the session's own `hello_ack` count: not the harness's name, not
 * `chatMode`, and not a list row. On the legacy path the rules of v0.9.7 count (`legacy-composer.ts`).
 */

import { composerPathOf, composerRouteOf } from '@/lib/composer-routes';
import {
  type ComposerConnection,
  type ComposerRouteMode,
  type ComposerSession,
  type LegacyComposerReadiness,
  projectLegacyComposerReadiness,
} from '@/lib/legacy-composer';
import { harnessName } from '@/lib/session-display';
import { RECONNECT } from '@/lib/unified-composer';

export type { ComposerConnection, ComposerSession } from '@/lib/legacy-composer';

type OfPath = { readonly path: 'unified' | 'wait'; readonly routeMode: ComposerRouteMode };

/** `path` tells it from a legacy readiness, which has none. */
export type RoutedComposerReadiness = OfPath &
  (
    | { readonly status: 'ready' }
    | { readonly status: 'submitting'; readonly message: string; readonly forCurrentSession: boolean }
    | { readonly status: 'needs_reconnect'; readonly message: string }
    | { readonly status: 'read_only'; readonly message: string }
    | { readonly status: 'connecting'; readonly message: string; readonly stalledMessage?: string }
    | {
        readonly status: 'unavailable';
        readonly reason: 'offline' | 'wrong_child';
        readonly message: string;
        readonly canCheckSession?: boolean;
      }
  );

export type ComposerReadiness =
  | RoutedComposerReadiness
  | (LegacyComposerReadiness & { readonly path?: undefined });

export function projectComposerReadiness(
  session: ComposerSession,
  connection: ComposerConnection | null | undefined,
): ComposerReadiness {
  // A transcript without a live daemon has no ack to wait for, and no rule makes it ready.
  if (session.source === 'transcript') return projectLegacyComposerReadiness(session, connection);
  const own =
    connection && (!connection.connectionId || connection.connectionId === session.connectionId)
      ? connection
      : null;
  const route = composerRouteOf(own, session.id);
  if (composerPathOf(own, session.id) === 'legacy')
    return projectLegacyComposerReadiness(session, connection);

  const at: OfPath = {
    path: route?.path === 'unified' ? 'unified' : 'wait',
    routeMode: own?.mode ?? 'offline',
  };
  const status = own?.status ?? session.connectionStatus;
  if (status === 'connecting' || status === 'authenticating' || status === 'reconnecting')
    return { ...at, status: 'connecting', message: 'Connecting…' };
  if (!own || status !== 'connected')
    return { ...at, status: 'unavailable', reason: 'offline', message: 'Not connected.' };

  if (route?.path !== 'unified') {
    if (own.mode === 'relay' && !route && own.structuredChatRelayResumingSessionId !== session.id)
      return {
        ...at,
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Not attached to this session over the relay.',
        canCheckSession: true,
      };
    return {
      ...at,
      status: 'connecting',
      message: 'Connecting to the session…',
      stalledMessage:
        'Still connecting. Check on the host machine whether the session is running.',
    };
  }

  if (route.attachState === 'queued')
    return {
      ...at,
      status: 'read_only',
      message: 'Read-only: another device is attached to this session.',
    };
  if (route.attachState !== 'attached')
    return {
      ...at,
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Not attached to this session.',
      canCheckSession: true,
    };
  if (!route.composer?.input)
    return {
      ...at,
      status: 'read_only',
      message: `${harnessName(route.binding.harness)} takes no messages from Remi in this session. Reply in the terminal.`,
    };
  if (own.composerPending) {
    const forCurrentSession = own.composerPending === session.id;
    return {
      ...at,
      status: 'submitting',
      forCurrentSession,
      message: forCurrentSession
        ? 'Sending…'
        : 'A message to another session is being sent on this connection…',
    };
  }
  if (own.composerNeedsReconnect) return { ...at, status: 'needs_reconnect', message: RECONNECT };
  return { ...at, status: 'ready' };
}
