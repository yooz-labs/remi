/**
 * Small, self-contained sharedEvents handlers that operate on isolated pieces
 * of daemon state. Each handler has a single input/output surface and no
 * cross-handler coupling, which is why they extract cleanly as a group.
 */

import { createSessionHistoryResponse, errorToString } from '@remi/shared';
import type { ProtocolMessage, PushPreferences, UUID } from '@remi/shared';

import {
  type ResolvedPushPreferences,
  sanitizePushPreferences,
} from '../../notifications/push-preferences.ts';
import type { Profiles } from '../../profiles/profile-config.ts';
import { type ProfileSidecar, sessionProfileOwner } from '../../profiles/session-owner.ts';
import { hiddenDirectoryPredicate } from '../../profiles/visibility.ts';
import type { SessionRegistry, SessionStore } from '../../session/index.ts';
import { log, logError } from '../logger.ts';
import { getRecentDirectories } from '../recent-client.ts';

export interface DeviceTokenEntry {
  token: string;
  platform: string;
  registeredAt: number;
  connectionId: UUID;
  /**
   * Which push classes this device wants (#968). Absent on entries registered
   * before #968, and on any client that sends none — both mean "wants
   * everything" (`push-preferences.ts` owns that default). Persisted with the
   * token so the preference survives a daemon restart and is shared across
   * every local daemon, exactly like the token itself.
   */
  pushPrefs?: ResolvedPushPreferences;
  /**
   * When this device was last seen (#1254): set by every registration (the app
   * re-registers on each connection), when its connection closes, and while it
   * stays connected. Past the push lease without a sighting, the device gets no
   * push. Absent on entries written before #1254, which count from
   * `registeredAt`.
   */
  lastSeenAt?: number;
}

export type SendToConnection = (connectionId: UUID, message: ProtocolMessage) => boolean;

export interface TrivialHandlerDeps {
  profiles: () => Profiles;
  sidecar: () => ProfileSidecar;
  /**
   * Register a device token (epic #603 Phase 6). The `DeviceTokenStore` owns the
   * map: it does the #585 rotation prune (a re-registration from the same
   * connection drops that connection's OTHER, now-rotated token) and persists.
   */
  registerDeviceToken: (
    token: string,
    platform: string,
    connectionId: UUID,
    pushPrefs: ResolvedPushPreferences,
  ) => void;
  /**
   * Unregister a device token (#690) — the store deletes it and marks it
   * `removed` so a concurrent daemon's stale copy is not re-adopted. Fires
   * ONLY from an explicit user-removal action (web `handleDisconnect` /
   * `handleDisconnectAll`), never from a mere disconnect or app suspension.
   */
  unregisterDeviceToken: (token: string) => void;
  sessionStore: SessionStore;
  sessionRegistry: SessionRegistry;
  send: SendToConnection;
}

export type TrivialHandlers = ReturnType<typeof createTrivialHandlers>;

export function createTrivialHandlers(deps: TrivialHandlerDeps) {
  const { registerDeviceToken, unregisterDeviceToken, sessionStore, sessionRegistry, send } = deps;

  return {
    onRegisterDeviceToken: (
      connectionId: UUID,
      token: string,
      platform: string,
      pushPrefs?: PushPreferences,
    ): void => {
      // Sanitize at the boundary (#968): `pushPrefs` arrives on a client
      // message, so the stored value is a resolved, definitely-boolean pair and
      // nothing downstream has to re-decide what a missing field means.
      const resolved = sanitizePushPreferences(pushPrefs);
      log('[DeviceTokens] registration requested');
      registerDeviceToken(token, platform, connectionId, resolved);
    },

    onUnregisterDeviceToken: (_connectionId: UUID, token: string): void => {
      log('[DeviceTokens] removal requested');
      unregisterDeviceToken(token);
    },

    onSessionHistoryRequest: (
      connectionId: UUID,
      requestId: UUID,
      limit: number | undefined,
    ): void => {
      log(`Session history request from ${connectionId}, limit: ${limit ?? 'default'}`);
      try {
        const clampedLimit = Math.max(1, limit ?? 20);
        const profiles = deps.profiles();
        const sidecar = deps.sidecar();
        const hiddenDirectory = hiddenDirectoryPredicate(profiles);
        const directories = getRecentDirectories(
          sessionStore,
          clampedLimit,
          (session) =>
            sessionProfileOwner(session, sidecar, profiles).owner !== 'hidden' &&
            !hiddenDirectory(session.projectPath),
        );
        send(connectionId, createSessionHistoryResponse(directories, requestId));
      } catch (err) {
        log(`Failed to get recent directories: ${errorToString(err)}`);
        send(connectionId, createSessionHistoryResponse([], requestId));
      }
    },

    onTerminalResize: (connectionId: UUID, cols: number, rows: number): void => {
      // #795: any attached connection can resize; there is no negotiation
      // between multiple attached clients' terminal sizes, so this is
      // last-writer-wins by design — whichever resize lands last sets the
      // PTY's dimensions for everyone.
      const session = sessionRegistry.getSessionForConnection(connectionId);
      if (!session) {
        log(`Terminal resize ignored: no session for connection ${connectionId}`);
        return;
      }
      // A session without a terminal has nothing to resize (A3a).
      if (!session.terminal) {
        log(`Terminal resize ignored: session ${session.sessionId} has no terminal`);
        return;
      }
      try {
        session.terminal.resize({ cols, rows });
      } catch (err) {
        log(`Failed to resize PTY for connection ${connectionId}: ${errorToString(err)}`);
      }
    },

    onError: (connectionId: UUID, error: Error): void => {
      logError(`Error from ${connectionId}:`, error);
    },
  };
}
