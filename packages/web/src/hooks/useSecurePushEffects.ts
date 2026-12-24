import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import type { useProfilePanelModel } from '@/hooks/useProfilePanelState';
import type { useProtocolRefs } from '@/hooks/useProtocolMessageHandler';
import type { useSessionState } from '@/hooks/useSessionLifecycleActions';
import { type AckWaiters } from '@/lib/ack-waiter';
import {
  LOCALSTORAGE_CONNECTIONS_KEY,
  LOCALSTORAGE_SESSION_DAEMONS_KEY,
  LOCALSTORAGE_SETTINGS_KEY,
  applyTheme,
  loadSettings,
  saveSettingsChange,
} from '@/lib/app-storage';
import { probeAuthInfo } from '@/lib/auth-probe';
import type { ClientSigningIdentity, NativeSigningIdentity } from '@/lib/client-signer';
import { hasIdentity, isIdentityEncrypted, loadIdentity } from '@/lib/identity-client';
import { currentNativeIdentity, usesNativeIdentity } from '@/lib/native-identity';
import {
  prepareNativePushRegistration,
  validateNativePushRegistration,
} from '@/lib/native-push-registration';
import { loadNativeRelayPins } from '@/lib/native-push-trust';
import { setSoundEnabled } from '@/lib/notifications';
import { routeNotificationTap } from '@/lib/profile-usage';
import { relayAnswerDirect } from '@/lib/push-answer-relay';
import { resolvePushAnswerTarget } from '@/lib/push-answer-resolver';
import {
  legacyPushPreferences,
  pushPreferencesEqual,
  pushPreferencesFromSettings,
} from '@/lib/push-preferences';
import { RESOLVED_TRACE_LINGER_MS, removeQuestionById } from '@/lib/question-collection';
import { loadRelayPins } from '@/lib/relay-pins';
import type { RelayAnswerStatus } from '@/lib/relay-requests';
import { SecurePushSubscriptions } from '@/lib/secure-push-subscriptions';
import type { AppSettings, ConnectionId } from '@/types';
import type { PushPreferences } from '@remi/shared/protocol.ts';
import { createAnswer, createRegisterDeviceToken } from '@remi/shared/protocol.ts';
import type { UUID } from '@remi/shared/types.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export function usePushState() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [unlockedIdentity, setUnlockedIdentity] = useState<ClientSigningIdentity | null>(null);
  const [relayIdentityRevision, setRelayIdentityRevision] = useState(0);
  const restoredRelayIdentityRef = useRef<string | null>(null);

  // Send device token to daemons: on new token or new connection
  const deviceTokenRef = useRef<string | null>(null);
  // Push preferences as last sent (#968). Kept in a ref so the two registration
  // effects below read the CURRENT value without taking `settings` as a
  // dependency — that would re-run them (and re-register on every daemon) on an
  // unrelated theme or font-size change.
  const pushPrefsRef = useRef<PushPreferences>(pushPreferencesFromSettings(settings));
  // #690: id -> resolver for a message awaiting its daemon `ack`. Currently
  // used only by handleDisconnect's unregister_device_token wait; see the
  // 'ack' case in handleMessage for the resolving side.
  const ackWaitersRef = useRef<AckWaiters>(new Map());

  // A setting that was changed in another tab holds here too. That tab told its daemons.
  useEffect(() => {
    const changedElsewhere = (event: StorageEvent) => {
      if (event.key !== LOCALSTORAGE_SETTINGS_KEY && event.key !== null) return;
      const next = loadSettings();
      pushPrefsRef.current = pushPreferencesFromSettings(next);
      setSettings(next);
    };
    window.addEventListener('storage', changedElsewhere);
    return () => window.removeEventListener('storage', changedElsewhere);
  }, []);

  return {
    settings,
    setSettings,
    unlockedIdentity,
    setUnlockedIdentity,
    relayIdentityRevision,
    setRelayIdentityRevision,
    restoredRelayIdentityRef,
    deviceTokenRef,
    pushPrefsRef,
    ackWaitersRef,
  };
}

export function useRelayAnswerOutcome({
  session,
}: {
  session: Pick<ReturnType<typeof useSessionState>, 'questionsRef' | 'setQuestions'>;
}) {
  const { questionsRef, setQuestions } = session;

  const handleRelayAnswerOutcome = useCallback(
    (_connectionId: ConnectionId, status: RelayAnswerStatus) => {
      const next = new Map(questionsRef.current);
      for (const [key, question] of next) {
        if (question.sessionId !== status.sessionId || question.id !== status.questionId) continue;
        next.set(key, {
          ...question,
          submitting: false,
          awaitingRelayOutcome: true,
          deliveryOutcome: status.outcome,
          ...(status.outcome === 'delivered'
            ? { answeredWith: question.submittedAnswer ?? 'Submitted' }
            : {}),
        });
      }
      questionsRef.current = next;
      setQuestions(next);
      if (status.outcome === 'delivered') {
        setTimeout(() => {
          const remaining = removeQuestionById(
            questionsRef.current,
            status.sessionId,
            status.questionId,
          );
          questionsRef.current = remaining;
          setQuestions(remaining);
        }, RESOLVED_TRACE_LINGER_MS);
      }
    },
    [],
  );

  return handleRelayAnswerOutcome;
}

export function useSettingsAppearance({
  push,
}: {
  push: Pick<ReturnType<typeof usePushState>, 'settings'>;
}) {
  const { settings } = push;

  useEffect(() => {
    applyTheme(settings.theme);

    const fontSizeMap = { small: '14px', medium: '16px', large: '18px' } as const;
    document.documentElement.style.setProperty(
      '--font-size-base',
      fontSizeMap[settings.fontSize] ?? '16px',
    );

    setSoundEnabled(settings.sound);
  }, [settings]);

  // Follow OS theme changes while the user has picked 'system' (#778): the
  // effect above only resamples matchMedia when the SETTINGS change (font
  // size, sound, an explicit theme pick, ...), not on an actual OS-level
  // light/dark flip, so a running app never notices one on its own. Kept
  // as its own effect (rather than folded into the one above) so this
  // listener isn't torn down/rebuilt on those unrelated settings changes.
  useEffect(() => {
    if (settings.theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      applyTheme('system');
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, [settings.theme]);
}

export function useRelayIdentity({
  manager,
  push,
}: {
  manager: Pick<
    UseConnectionManagerReturn,
    'connections' | 'disconnectAll' | 'provideIdentity' | 'reconnect' | 'connectRelay'
  >;
  push: Pick<
    ReturnType<typeof usePushState>,
    | 'setUnlockedIdentity'
    | 'restoredRelayIdentityRef'
    | 'setRelayIdentityRevision'
    | 'unlockedIdentity'
    | 'relayIdentityRevision'
  >;
}) {
  const {
    connections,
    disconnectAll,
    provideIdentity,
    reconnect: reconnectConnection,
    connectRelay,
  } = manager;
  const {
    setUnlockedIdentity,
    restoredRelayIdentityRef,
    setRelayIdentityRevision,
    unlockedIdentity,
    relayIdentityRevision,
  } = push;

  const nativeConnectionsRef = useRef(connections);
  nativeConnectionsRef.current = connections;

  const handleNativeIdentityReady = useCallback(
    (identity: NativeSigningIdentity | null) => {
      setUnlockedIdentity(identity);
      if (!identity) {
        restoredRelayIdentityRef.current = null;
        disconnectAll();
        return;
      }
      provideIdentity('' as ConnectionId, identity);
      for (const connection of nativeConnectionsRef.current) {
        if (connection.status === 'error' || connection.status === 'disconnected')
          reconnectConnection(connection.connectionId);
      }
    },
    [disconnectAll, provideIdentity, reconnectConnection],
  );

  // Restore saved relay connections once their identity is available.
  useEffect(() => {
    const changed = () => {
      restoredRelayIdentityRef.current = null;
      setUnlockedIdentity(null);
      setRelayIdentityRevision((value) => value + 1);
    };
    window.addEventListener('remi:identity-changed', changed);
    return () => window.removeEventListener('remi:identity-changed', changed);
  }, []);
  useEffect(() => {
    const stored = usesNativeIdentity() ? null : loadIdentity();
    const publicKey =
      unlockedIdentity?.publicKeyRaw ??
      (stored && !isIdentityEncrypted() ? stored.publicKey : null);
    if (!publicKey) {
      restoredRelayIdentityRef.current = null;
      return;
    }
    const context = `${relayIdentityRevision}:${publicKey}`;
    if (restoredRelayIdentityRef.current === context) return;
    restoredRelayIdentityRef.current = context;
    let cancelled = false;
    void (async () => {
      const pins =
        unlockedIdentity && 'kind' in unlockedIdentity
          ? await loadNativeRelayPins(unlockedIdentity)
          : loadRelayPins();
      if (cancelled || restoredRelayIdentityRef.current !== context) return;
      for (const pin of pins)
        void connectRelay(pin).catch(() => {
          /* Explicit retry keeps the public native/browser pin. */
        });
    })().catch(() => {
      /* Missing or replaced native authority never imports a browser pin. */
    });
    return () => {
      cancelled = true;
    };
  }, [unlockedIdentity, connectRelay, relayIdentityRevision]);

  return handleNativeIdentityReady;
}

export function useSecurePushEffects({
  connectedIds,
  profile,
  session,
  manager,
  protocol,
  push,
}: {
  connectedIds: Set<ConnectionId>;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    'setShowSettings' | 'usageCapabilitiesRef'
  >;
  session: Pick<ReturnType<typeof useSessionState>, 'setActiveSessionId' | 'sessionsRef'>;
  manager: Pick<
    UseConnectionManagerReturn,
    'sendMessage' | 'disconnect' | 'registerRelayPush' | 'connections'
  >;
  protocol: Pick<ReturnType<typeof useProtocolRefs>, 'connectionsRef' | 'connectDirectRef'>;
  push: Pick<
    ReturnType<typeof usePushState>,
    'deviceTokenRef' | 'pushPrefsRef' | 'setSettings' | 'unlockedIdentity' | 'settings'
  >;
}) {
  const { setShowSettings, usageCapabilitiesRef } = profile;
  const { setActiveSessionId, sessionsRef } = session;
  const {
    sendMessage: cmSendMessage,
    disconnect: disconnectConnection,
    registerRelayPush,
    connections,
  } = manager;
  const { connectionsRef, connectDirectRef } = protocol;
  const { deviceTokenRef, pushPrefsRef, setSettings, unlockedIdentity, settings } = push;

  // Navigate to session when user taps a push notification
  useEffect(() => {
    const handleNotificationTap = (e: Event) => {
      const data = (e as CustomEvent).detail;
      routeNotificationTap(
        data,
        () => {
          setShowSettings(true);
          requestAnimationFrame(() => document.getElementById('settings-usage')?.scrollIntoView());
        },
        (sessionId) => setActiveSessionId(sessionId),
      );
    };
    document.addEventListener('push-notification-tap', handleNotificationTap);
    return () => document.removeEventListener('push-notification-tap', handleNotificationTap);
  }, []);

  // Stable sender for the push-answer handler.
  const pushAnswerSendRef = useRef(cmSendMessage);
  useEffect(() => {
    pushAnswerSendRef.current = cmSendMessage;
  }, [cmSendMessage]);

  // Handle push notification action button taps (lock screen / Apple Watch)
  useEffect(() => {
    /** Notify user that the push answer could not be delivered */
    const notifyFailure = () => {
      console.warn('[App] Answer not delivered: Open Remi to respond to the question.');
    };

    const handlePushAnswer = async (e: Event) => {
      const { sessionId, questionId, answer } = (
        e as CustomEvent<{ sessionId: string; questionId: string; answer: string }>
      ).detail;
      if (!sessionId || !questionId || !answer) return;

      console.debug('[App] handlePushAnswer:', { sessionId, questionId, answer });

      // Thread claudeSessionId so the daemon can refuse if its binding
      // has rotated since the lock-screen notification fired (#430 review
      // #433). Without this the cold-start push-answer path silently
      // bypassed the stale-binding guard. Read from sessionsRef so we
      // see the latest snapshot even when this handler captured an old
      // closure of `sessions`.
      const boundId = sessionsRef.current.find((s) => s.id === sessionId)?.claudeSessionId;
      const answerMsg = createAnswer(
        sessionId as UUID,
        questionId as UUID,
        answer,
        boundId as UUID | undefined,
      );

      // Read the persisted URL list and per-session daemon map once; pass
      // into the pure resolver.
      let storedUrls: string[] = [];
      let sessionUrlMap: Record<string, string> = {};
      try {
        const stored = localStorage.getItem(LOCALSTORAGE_CONNECTIONS_KEY);
        if (stored) storedUrls = JSON.parse(stored) as string[];
        const mapStored = localStorage.getItem(LOCALSTORAGE_SESSION_DAEMONS_KEY);
        if (mapStored) sessionUrlMap = JSON.parse(mapStored) as Record<string, string>;
      } catch {
        // localStorage unavailable or corrupted; resolver treats empty as cold-start.
      }

      const target = resolvePushAnswerTarget({
        sessionId,
        sessions: sessionsRef.current,
        connections: connectionsRef.current,
        storedUrls,
        sessionUrlMap,
      });

      if (target.kind === 'live' && target.connectionId) {
        const sent = pushAnswerSendRef.current(target.connectionId as ConnectionId, answerMsg);
        if (sent) return;
        // Send returned false (dead socket the heartbeat hasn't noticed yet).
        // Tear down the stale connection before reconnecting; otherwise the
        // FIFO exclusive-lock queue holds the duplicate forever.
        console.warn('[App] live send returned false; tearing down dead socket');
        try {
          disconnectConnection(target.connectionId as ConnectionId);
        } catch (err) {
          console.warn('[App] disconnect-before-reconnect failed:', err);
        }
      }

      if (target.kind === 'unreachable' || !target.url) {
        notifyFailure();
        return;
      }

      // Fast path (#575, P4a): deliver the answer over a plain HTTPS POST to the
      // daemon's /answer endpoint, bypassing the WebSocket and its handshake.
      // This is the only reliable path on a cold-start wake where the WS is not
      // warm. Probe whether the daemon requires auth so we can sign when needed
      // (loopback daemons skip the probe-derived signature; the daemon exempts
      // them anyway). probeAuthInfo never throws — it returns null on any
      // failure — so a null probe means "assume no auth" and let the daemon
      // reject if it disagrees (a 401 then falls back to WS).
      const targetUrl = target.url;
      const authInfo = await probeAuthInfo(targetUrl);
      const authRequired = authInfo?.authRequired ?? false;

      const relay = await relayAnswerDirect({
        wsUrl: targetUrl,
        sessionId,
        questionId,
        answer,
        claudeSessionId: boundId,
        authRequired,
      });

      if (relay.kind === 'delivered') return;
      if (relay.kind === 'rejected') {
        // The daemon refused as stale (409) or unknown (404). The WebSocket
        // would refuse identically; tell the user instead of retrying.
        console.warn('[App] direct relay rejected:', relay.result);
        notifyFailure();
        return;
      }
      if (relay.kind === 'needs-passphrase') {
        // No unlocked identity, so neither the relay nor the WebSocket can
        // authenticate without a prompt. Fail fast rather than waiting out the
        // (now longer) deadline on a connection that will never complete.
        console.warn('[App] direct relay blocked: identity needs passphrase');
        notifyFailure();
        return;
      }
      // relay.kind === 'unreachable' (daemon unreachable directly) or
      // 'auth-failed' (HTTP 401 — no/invalid detached signature, but the WS
      // challenge-response may still succeed). Both fall back to the WebSocket
      // reconnect path.
      console.debug(
        `[App] direct relay ${relay.kind}, falling back to WS:`,
        relay.kind === 'unreachable' ? relay.reason : relay.result,
      );

      // If auth is required but there is no usable (unlocked) identity, the
      // WebSocket would stall at auth_challenge forever — fail fast rather than
      // waiting out the 25s deadline. Covers both "no identity" and "encrypted
      // identity" (isIdentityEncrypted() is false when none is stored, so both
      // are checked).
      if (
        authRequired &&
        (usesNativeIdentity() ? !currentNativeIdentity() : !hasIdentity() || isIdentityEncrypted())
      ) {
        console.warn('[App] WS fallback blocked: identity missing or needs passphrase');
        notifyFailure();
        return;
      }

      const targetConnId =
        target.kind === 'pending' && target.connectionId
          ? (target.connectionId as ConnectionId)
          : connectDirectRef.current?.(targetUrl);
      if (!targetConnId) {
        notifyFailure();
        return;
      }

      // Wait for the connection, then send. Raised from 10s to 25s (#575, P4a):
      // a cold-start wake includes process resume + TCP/TLS + the Ed25519
      // handshake, which routinely exceeds 10s; 25s stays within the iOS
      // background-task window. The loop sends the instant status hits
      // 'connected', so a fast connect is not penalized by the larger deadline.
      const ANSWER_TIMEOUT_MS = 25_000;
      const deadline = Date.now() + ANSWER_TIMEOUT_MS;
      const delivered = await new Promise<boolean>((resolve) => {
        const check = setInterval(() => {
          const live = connectionsRef.current.find((c) => c.connectionId === targetConnId);
          if (live?.status === 'connected') {
            clearInterval(check);
            const sent = pushAnswerSendRef.current(targetConnId, answerMsg);
            resolve(sent);
          } else if (Date.now() >= deadline) {
            clearInterval(check);
            resolve(false);
          }
        }, 250);
      });

      if (!delivered) {
        notifyFailure();
      }
    };

    const listener = (e: Event) => {
      handlePushAnswer(e).catch((err) =>
        console.error('[App] push-notification-answer handler error:', err),
      );
    };
    document.addEventListener('push-notification-answer', listener);
    return () => document.removeEventListener('push-notification-answer', listener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tokenSentToRef = useRef<Set<ConnectionId>>(new Set());
  useEffect(() => {
    const handleToken = (e: Event) => {
      const token = (e as CustomEvent<string>).detail;
      if (!token) return;
      deviceTokenRef.current = token;
      for (const id of connectedIds) {
        cmSendMessage(
          id,
          createRegisterDeviceToken(
            token,
            'ios',
            legacyPushPreferences(
              pushPrefsRef.current,
              usageCapabilitiesRef.current.get(id) === true,
            ),
          ),
        );
        tokenSentToRef.current.add(id);
      }
    };
    document.addEventListener('device-token', handleToken);
    return () => document.removeEventListener('device-token', handleToken);
  }, [connectedIds, cmSendMessage]);

  // Send cached device token to newly connected daemons
  useEffect(() => {
    if (!deviceTokenRef.current) return;
    for (const id of connectedIds) {
      if (!tokenSentToRef.current.has(id)) {
        cmSendMessage(
          id,
          createRegisterDeviceToken(
            deviceTokenRef.current,
            'ios',
            legacyPushPreferences(
              pushPrefsRef.current,
              usageCapabilitiesRef.current.get(id) === true,
            ),
          ),
        );
        tokenSentToRef.current.add(id);
      }
    }
    // Clean up disconnected entries
    for (const id of tokenSentToRef.current) {
      if (!connectedIds.has(id)) {
        tokenSentToRef.current.delete(id);
      }
    }
  }, [connectedIds, cmSendMessage]);

  const handleSettingsChange = useCallback(
    (chosen: Partial<AppSettings>) => {
      const newSettings = saveSettingsChange(settings, chosen);
      setSettings(newSettings);

      // Push a notification-preference change to every connected daemon (#968).
      // The daemon is the only thing in the APNS path, so a toggle that is not
      // sent up is a toggle that does nothing. Re-registering the SAME token is
      // the update: `register_device_token` is idempotent and keyed by token, so
      // there is no separate update message and no way for the two to drift.
      const next = pushPreferencesFromSettings(newSettings);
      if (pushPreferencesEqual(pushPrefsRef.current, next)) {
        return;
      }
      pushPrefsRef.current = next;

      const token = deviceTokenRef.current;
      // No token yet (permission not granted, or web): the current value is
      // carried by whatever registration happens first.
      if (!token) return;
      for (const id of connectedIds) {
        try {
          if (
            !cmSendMessage(
              id,
              createRegisterDeviceToken(
                token,
                'ios',
                legacyPushPreferences(next, usageCapabilitiesRef.current.get(id) === true),
              ),
            )
          ) {
            console.warn(`[App] Could not send push preferences to ${id}`);
          }
        } catch (err) {
          console.warn('[App] Failed to send push preferences:', err);
        }
      }
    },
    [connectedIds, cmSendMessage, settings],
  );

  // Secure relay push (#1200): this device subscribes on each natively paired
  // relay machine once the OS has a token, and again on a new token, a
  // reconnect or a preference change. Separate from the plaintext path above,
  // which a relay-paired machine never uses (the daemon's activation latch).
  const nativeIdentity = unlockedIdentity && 'kind' in unlockedIdentity ? unlockedIdentity : null;
  const securePushRef = useRef<SecurePushSubscriptions | null>(null);
  if (!securePushRef.current) {
    securePushRef.current = new SecurePushSubscriptions(
      {
        prepare: async (machinePublicKey) => {
          const identity = currentNativeIdentity();
          if (!identity) throw new Error('Native identity unavailable.');
          const ticket = await prepareNativePushRegistration(identity, machinePublicKey);
          return {
            metadata: ticket.metadata,
            validate: () => validateNativePushRegistration(ticket),
          };
        },
        register: (connectionId, registration) =>
          registerRelayPush(connectionId as ConnectionId, registration),
      },
      (_connectionId, outcome) => {
        // Codes only: nothing here carries a token, key or content.
        if (outcome.kind === 'refused')
          console.warn(`[SecurePush] registration refused: ${outcome.error}`);
        else if (outcome.kind === 'unverified')
          console.warn('[SecurePush] registration outcome unverified');
      },
    );
  }
  useEffect(() => {
    const changed = () => securePushRef.current?.tokenChanged();
    window.addEventListener('remi:native-push-token-changed', changed);
    return () => window.removeEventListener('remi:native-push-token-changed', changed);
  }, []);
  const nativeIdentityKey = nativeIdentity
    ? `${nativeIdentity.publicKeyRaw}:${nativeIdentity.revision}`
    : null;
  useEffect(() => {
    if (nativeIdentityKey !== null) securePushRef.current?.reset();
  }, [nativeIdentityKey]);
  const securePushPrefs = useMemo(() => pushPreferencesFromSettings(settings), [settings]);
  useEffect(() => {
    const targets =
      nativeIdentityKey === null
        ? []
        : connections.flatMap((connection) =>
            connection.mode === 'relay' && connection.status === 'connected' && connection.relayPin
              ? [
                  {
                    connectionId: connection.connectionId,
                    machinePublicKey: connection.relayPin.machinePublicKey,
                  },
                ]
              : [],
          );
    securePushRef.current?.sync(targets, securePushPrefs);
  }, [connections, nativeIdentityKey, securePushPrefs]);
  const hasRelayMachine = connections.some((connection) => connection.mode === 'relay');

  return { handleSettingsChange, nativeIdentity, hasRelayMachine };
}
