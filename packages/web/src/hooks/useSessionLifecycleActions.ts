import { parseConnectionId } from '@/hooks';
import type { useChatState } from '@/hooks/useChatActions';
import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import type { useProfilePanelModel } from '@/hooks/useProfilePanelState';
import type { useProtocolRefs } from '@/hooks/useProtocolMessageHandler';
import type { usePushState } from '@/hooks/useSecurePushEffects';
import { awaitAck } from '@/lib/ack-waiter';
import { LOCALSTORAGE_CONNECTIONS_KEY } from '@/lib/app-storage';
import {
  type CodexNoticeStore,
  type PendingCreateRequestStore,
  createEmptyCodexNoticeStore,
  createEmptyPendingCreateRequests,
  dropPendingCreateRequestsForConnection,
  evictCodexNoticesForConnection,
  trackPendingCreateRequest,
} from '@/lib/codex-startup-notice';
import { dedupeConnectionUrls } from '@/lib/connection-id';
import { getIdentityRevision, loadIdentity, unlockStoredIdentity } from '@/lib/identity-client';
import { nativeHubUrlToConnect } from '@/lib/native-host';
import { sendNewSessionRequest } from '@/lib/profile-requests';
import {
  PROFILE_CONNECTION_CLOSED,
  PROFILE_LOOKUP_FAILURE,
  runProfileCreateIfAllowed,
} from '@/lib/profile-sheet-state';
import { legacyPushPreferences } from '@/lib/push-preferences';
import { type PendingFollow } from '@/lib/resume-follow';
import type { ConnectionId, ConnectionState, UIMessage, UIQuestion, UISession } from '@/types';
import { type HarnessId } from '@remi/shared';
import {
  createDetachSession,
  createKillSessionRequest,
  createRegisterDeviceToken,
  createUnregisterDeviceToken,
  generateId,
} from '@remi/shared/protocol.ts';
import type { UUID } from '@remi/shared/types.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export function useSessionState() {
  const [sessions, setSessions] = useState<UISession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<UUID | null>(null);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  // Keyed by `${sessionId}#${agentId}` so concurrent main + subagent prompts
  // coexist; see lib/question-collection (#437).
  const [questions, setQuestions] = useState<Map<string, UIQuestion>>(new Map());

  const [resumingSession, setResumingSession] = useState<string | null>(null);

  const [codexNotices, setCodexNotices] = useState<CodexNoticeStore>(createEmptyCodexNoticeStore);
  const pendingCreateRequestsRef = useRef<PendingCreateRequestStore>(
    createEmptyPendingCreateRequests(),
  );
  const previousConnectionStatusesRef = useRef<Map<ConnectionId, ConnectionState['status']>>(
    new Map(),
  );

  const activeSessionIdRef = useRef<UUID | null>(null);
  const resumingSessionRef = useRef<string | null>(null);
  /** A resume through a hub started a child daemon on another port (#1129): the session to open
   *  when that connection says hello, if the person has not moved on. */
  const pendingFollowRef = useRef<PendingFollow | null>(null);
  /** The session the person was on when they tapped Resume: a follow lands only if they are still
   *  there. Captured at the tap, not at the answer, because a hub answers only once the child has
   *  registered, seconds later, and the person may have gone elsewhere meanwhile (#688). */
  const resumeAskedFromRef = useRef<UUID | null>(null);

  const messagesRef = useRef(messages);
  const questionsRef = useRef(questions);

  const sessionsRef = useRef<UISession[]>([]);

  const pendingKillsRef = useRef<
    Map<UUID, { sessionId: UUID; timeoutId: ReturnType<typeof setTimeout> }>
  >(new Map());

  return {
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    messages,
    setMessages,
    questions,
    setQuestions,
    resumingSession,
    setResumingSession,
    codexNotices,
    setCodexNotices,
    pendingCreateRequestsRef,
    previousConnectionStatusesRef,
    activeSessionIdRef,
    resumingSessionRef,
    pendingFollowRef,
    resumeAskedFromRef,
    messagesRef,
    questionsRef,
    sessionsRef,
    pendingKillsRef,
  };
}

export function useConnectModalState() {
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [modalConnectionId, setModalConnectionId] = useState<ConnectionId | null>(null);
  const openConnectModal = useCallback(() => {
    setModalConnectionId(null);
    setShowConnectModal(true);
  }, []);

  return {
    showConnectModal,
    setShowConnectModal,
    modalConnectionId,
    setModalConnectionId,
    openConnectModal,
  };
}

export function useSessionConnectionEffects({
  manager,
  session,
  modal,
}: {
  manager: Pick<UseConnectionManagerReturn, 'connections' | 'requestSessionList'>;
  session: Pick<
    ReturnType<typeof useSessionState>,
    'sessions' | 'activeSessionId' | 'setSessions' | 'setQuestions' | 'setResumingSession'
  >;
  modal: Pick<ReturnType<typeof useConnectModalState>, 'modalConnectionId' | 'setShowConnectModal'>;
}) {
  const { connections, requestSessionList } = manager;
  const { sessions, activeSessionId, setSessions, setQuestions, setResumingSession } = session;
  const { modalConnectionId, setShowConnectModal } = modal;

  // Derived connection status
  const hasAnyConnected = connections.some((c) => c.status === 'connected');
  const isAnyConnecting = connections.some(
    (c) => c.status === 'connecting' || c.status === 'authenticating',
  );

  // Resolve connectionId for the active session
  const getActiveConnectionId = useCallback((): ConnectionId | undefined => {
    const session = sessions.find((s) => s.id === activeSessionId);
    return session?.connectionId;
  }, [sessions, activeSessionId]);

  const modalConnection = connections.find((c) => c.connectionId === modalConnectionId);
  // A healthy sibling must not close another host's connect attempt (#873).
  useEffect(() => {
    if (modalConnection?.status === 'connected') setShowConnectModal(false);
  }, [modalConnection?.status]);

  // Update session connectionStatus when connections change
  useEffect(() => {
    const connMap = new Map(connections.map((c) => [c.connectionId, c.status]));
    setSessions((prev) => {
      let changed = false;
      const next = prev.map((s) => {
        const connStatus = connMap.get(s.connectionId);
        if (
          (connStatus === 'disconnected' || connStatus === 'error') &&
          s.connectionStatus !== 'disconnected'
        ) {
          changed = true;
          return { ...s, connectionStatus: 'disconnected' as const, questionPending: false };
        }
        if (connStatus === 'connected' && s.connectionStatus === 'disconnected') {
          changed = true;
          return { ...s, connectionStatus: 'connected' as const };
        }
        return s;
      });
      return changed ? next : prev;
    });
    // Drop actionable stale cards while keeping delivery receipts after close (#1199).
    if (!hasAnyConnected && !isAnyConnecting) {
      setQuestions(
        (previous) =>
          new Map([...previous].filter(([, question]) => question.awaitingRelayOutcome)),
      );
      setResumingSession(null);
    }
  }, [connections, hasAnyConnected, isAnyConnecting]);

  // Request session list when a connection transitions to 'connected'
  const prevConnectedIdsRef = useRef<Set<ConnectionId>>(new Set());
  const connectedIds = useMemo(
    () => new Set(connections.filter((c) => c.status === 'connected').map((c) => c.connectionId)),
    [connections],
  );
  useEffect(() => {
    for (const id of connectedIds) {
      if (!prevConnectedIdsRef.current.has(id)) {
        // Always include external (transcript-discovered) sessions.
        // Cross-daemon duplicates are handled by the dedup logic in
        // the session_list_response handler.
        requestSessionList(id, true);
      }
    }
    prevConnectedIdsRef.current = connectedIds;
  }, [connectedIds, requestSessionList]);

  return { getActiveConnectionId, modalConnection, connectedIds, hasAnyConnected };
}

export function useDirectConnectionRestore({
  connectedIds,
  manager,
  protocol,
}: {
  connectedIds: Set<ConnectionId>;
  manager: Pick<UseConnectionManagerReturn, 'connectDirect' | 'requestSessionList'>;
  protocol: Pick<ReturnType<typeof useProtocolRefs>, 'connectDirectRef'>;
}) {
  const { connectDirect, requestSessionList } = manager;
  const { connectDirectRef } = protocol;

  connectDirectRef.current ??= connectDirect;
  useEffect(() => {
    connectDirectRef.current = connectDirect;
  }, [connectDirect]);

  useEffect(() => {
    let restored: string[] = [];
    try {
      const stored = localStorage.getItem(LOCALSTORAGE_CONNECTIONS_KEY);
      if (stored) {
        const urls: string[] = JSON.parse(stored);
        // Reconcile aliases persisted under different host spellings (e.g. a
        // 'localhost' URL saved before a later 'ws://127.0.0.1:.../ws'
        // connect) to one entry per daemon (#682): connecting to both would
        // leave a stale duplicate manager entry that can drive a stale error
        // banner even while the deduped survivor is healthy and attached.
        const deduped = dedupeConnectionUrls(urls, parseConnectionId);
        if (deduped.length !== urls.length) {
          localStorage.setItem(LOCALSTORAGE_CONNECTIONS_KEY, JSON.stringify(deduped));
        }
        restored = deduped;
        for (const url of deduped) {
          connectDirectRef.current?.(url);
        }
      }
    } catch (err) {
      console.warn('[App] Failed to restore connections from localStorage:', err);
    }
    // Native-shell handoff (#649): the macOS menu-bar app injects the hub
    // URL it discovered; connect unless the restored set already covers it.
    // If the localStorage read above threw, `restored` stays [] and the
    // handoff always fires — the right fallback (the hub is the seed).
    const nativeUrl = nativeHubUrlToConnect(restored, window.__REMI_NATIVE__, parseConnectionId);
    if (nativeUrl) {
      connectDirectRef.current?.(nativeUrl);
    }
  }, []);

  // Refresh session lists when app resumes from background
  useEffect(() => {
    const handleResume = () => {
      for (const id of connectedIds) {
        requestSessionList(id, true);
      }
    };
    document.addEventListener('app-resume', handleResume);
    return () => document.removeEventListener('app-resume', handleResume);
  }, [connectedIds, requestSessionList]);
}

export function useSessionLifecycleActions({
  connectedIds,
  getActiveConnectionId,
  sessionMessages,
  push,
  manager,
  modal,
  session,
  profile,
  protocol,
  chat,
}: {
  connectedIds: Set<ConnectionId>;
  getActiveConnectionId: () => ConnectionId | undefined;
  sessionMessages: UIMessage[];
  push: Pick<
    ReturnType<typeof usePushState>,
    'setUnlockedIdentity' | 'deviceTokenRef' | 'pushPrefsRef' | 'ackWaitersRef'
  >;
  manager: Pick<
    UseConnectionManagerReturn,
    | 'provideIdentity'
    | 'passphraseConnectionId'
    | 'connectDirect'
    | 'disconnect'
    | 'sendMessage'
    | 'disconnectAll'
    | 'requestBulletExpand'
    | 'requestResumeSession'
    | 'connections'
    | 'requestSessionHistory'
    | 'requestSessionProfiles'
    | 'requestNewSession'
    | 'clearChatMediaMessages'
  >;
  modal: Pick<ReturnType<typeof useConnectModalState>, 'setModalConnectionId'>;
  session: Pick<
    ReturnType<typeof useSessionState>,
    | 'pendingCreateRequestsRef'
    | 'setCodexNotices'
    | 'setSessions'
    | 'setMessages'
    | 'setActiveSessionId'
    | 'setQuestions'
    | 'activeSessionId'
    | 'resumingSession'
    | 'sessions'
    | 'setResumingSession'
    | 'resumeAskedFromRef'
    | 'activeSessionIdRef'
    | 'pendingKillsRef'
    | 'previousConnectionStatusesRef'
  >;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    | 'usageCapabilitiesRef'
    | 'connectionHarnesses'
    | 'dispatchProfileSheet'
    | 'setRecentDirectories'
    | 'historyTimeoutRef'
    | 'setHistoryLoading'
    | 'profileSheetState'
    | 'connectionProtocolVersionsRef'
  >;
  protocol: Pick<ReturnType<typeof useProtocolRefs>, 'connectionsRef'>;
  chat: Pick<ReturnType<typeof useChatState>, 'setReplyContexts'>;
}) {
  const { setUnlockedIdentity, deviceTokenRef, pushPrefsRef, ackWaitersRef } = push;
  const {
    provideIdentity,
    passphraseConnectionId,
    connectDirect,
    disconnect: disconnectConnection,
    sendMessage: cmSendMessage,
    disconnectAll,
    requestBulletExpand,
    requestResumeSession,
    connections,
    requestSessionHistory,
    requestSessionProfiles,
    requestNewSession,
    clearChatMediaMessages,
  } = manager;
  const { setModalConnectionId } = modal;
  const {
    pendingCreateRequestsRef,
    setCodexNotices,
    setSessions,
    setMessages,
    setActiveSessionId,
    setQuestions,
    activeSessionId,
    resumingSession,
    sessions,
    setResumingSession,
    resumeAskedFromRef,
    activeSessionIdRef,
    pendingKillsRef,
    previousConnectionStatusesRef,
  } = session;
  const {
    usageCapabilitiesRef,
    connectionHarnesses,
    dispatchProfileSheet,
    setRecentDirectories,
    historyTimeoutRef,
    setHistoryLoading,
    profileSheetState,
    connectionProtocolVersionsRef,
  } = profile;
  const { connectionsRef } = protocol;
  const { setReplyContexts } = chat;

  const handlePassphraseSubmit = useCallback(
    async (passphrase: string) => {
      try {
        const revision = getIdentityRevision();
        const identity = await unlockStoredIdentity(passphrase);
        if (
          getIdentityRevision() !== revision ||
          loadIdentity()?.publicKey !== identity.publicKeyRaw
        ) {
          throw new Error('Identity changed during unlock. Try again with the current identity.');
        }
        setUnlockedIdentity(identity);
        // Seed the connection manager's identity ref synchronously, even if
        // there is no pending connection yet (preflight path, #257). This
        // avoids a race where the just-unlocked identity hasn't been pushed
        // through useEffect by the time the WebSocket opens and gets
        // challenged.
        provideIdentity(passphraseConnectionId ?? ('' as ConnectionId), identity);
      } catch (err) {
        console.error('Failed to unlock identity:', err);
        throw err;
      }
    },
    [provideIdentity, passphraseConnectionId],
  );

  const handleConnectDirect = useCallback(
    (url: string, directory?: string) => {
      setModalConnectionId(connectDirect(url, directory));
      // Persist connected URLs. Dedupe by normalized connectionId (#682) so
      // reconnecting to the same daemon through a different host alias
      // (e.g. '127.0.0.1' after a previously-stored 'localhost' URL) replaces
      // the old entry instead of accumulating a second string that resolves
      // to the same daemon.
      try {
        const stored = localStorage.getItem(LOCALSTORAGE_CONNECTIONS_KEY);
        const urls: string[] = stored ? JSON.parse(stored) : [];
        const deduped = dedupeConnectionUrls([...urls, url], parseConnectionId);
        localStorage.setItem(LOCALSTORAGE_CONNECTIONS_KEY, JSON.stringify(deduped));
      } catch (err) {
        console.warn('[App] Failed to persist connection URL:', err);
      }
    },
    [connectDirect],
  );

  // Bounded wait for the unregister ack before re-registering siblings (see
  // handleDisconnect). Must stay well under anything a user would notice as
  // "hung" -- a timeout is a normal, self-healing outcome, not a failure.
  const UNREGISTER_ACK_TIMEOUT_MS = 2000;

  // Disconnect a connection and remove from persisted localStorage.
  //
  // Device tokens otherwise persist across disconnect ON PURPOSE (push must
  // keep working while the app is suspended, see the onDisconnect comment in
  // the daemon's connection-events handler). This is the one explicit
  // user-removal path where the token really should stop pushing (#690):
  // best-effort unregister BEFORE closing the socket, tolerating a dead
  // socket — local removal must proceed either way.
  //
  // The shared ~/.remi/device-tokens.json keys entries by TOKEN, not by
  // connection, so several servers running on the SAME machine share one
  // entry. Unregistering with just the removed connection would tombstone
  // that shared entry for every OTHER server on that machine too. So after
  // the unregister, re-send register_device_token to every OTHER
  // still-connected daemon: its fresh `registeredAt` outraces the tombstone
  // the removed daemon just wrote, which is what keeps the token alive for
  // the servers the user did NOT remove (see DeviceTokenStore's reconcile
  // rule).
  //
  // Ordering guarantee: the two sends are two synchronous ws.send()s on
  // SEPARATE connections to SEPARATE daemon processes -- there is no
  // happens-before between them on the wire. If the re-register reached its
  // daemon and committed BEFORE the removed daemon committed its tombstone,
  // the later-but-numerically-newer tombstone would silently win the race
  // and defeat a re-registration the user never asked for. So this AWAITS
  // the unregister's `ack` -- which the daemon deliberately sends only AFTER
  // the tombstone is written to disk (see Connection
  // .handleUnregisterDeviceToken) -- before firing the re-register loop,
  // making "tombstone committed" a real happens-before in the common case.
  // Bounded to UNREGISTER_ACK_TIMEOUT_MS so a slow/unresponsive daemon can
  // never hang this UI action: on timeout (or an immediate send failure),
  // proceed with the re-registers anyway -- the same race as before this
  // fix, which self-heals on the sibling's next connection cycle either way.
  const handleDisconnect = useCallback(
    (connectionId: ConnectionId) => {
      const finish = (): void => {
        pendingCreateRequestsRef.current = dropPendingCreateRequestsForConnection(
          pendingCreateRequestsRef.current,
          connectionId,
        );
        setCodexNotices((prev) => evictCodexNoticesForConnection(prev, connectionId));
        disconnectConnection(connectionId);
        try {
          const stored = localStorage.getItem(LOCALSTORAGE_CONNECTIONS_KEY);
          const urls: string[] = stored ? JSON.parse(stored) : [];
          const filtered = urls.filter((u) => parseConnectionId(u) !== connectionId);
          localStorage.setItem(LOCALSTORAGE_CONNECTIONS_KEY, JSON.stringify(filtered));
        } catch (err) {
          console.warn('[App] Failed to update persisted connections:', err);
        }
      };

      const token = deviceTokenRef.current;
      if (!token) {
        finish();
        return;
      }

      const reregisterSiblings = (): void => {
        for (const id of connectedIds) {
          if (id === connectionId) continue;
          try {
            const ok = cmSendMessage(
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
            if (!ok) {
              console.warn(`[App] Could not re-register device token with ${id}`);
            }
          } catch (err) {
            console.warn('[App] Failed to re-register device token:', err);
          }
        }
      };

      const unregisterMsg = createUnregisterDeviceToken(token);
      let sent = false;
      try {
        sent = cmSendMessage(connectionId, unregisterMsg);
      } catch (err) {
        console.warn('[App] Failed to send unregister_device_token:', err);
      }

      if (!sent) {
        // Nothing to await -- the connection is already unreachable, so
        // there is no ack race to guard against.
        console.warn(
          `[App] Could not notify ${connectionId} (unreachable); it may resume pushing if it comes back`,
        );
        reregisterSiblings();
        finish();
        return;
      }

      void awaitAck(ackWaitersRef.current, unregisterMsg.id, UNREGISTER_ACK_TIMEOUT_MS).then(
        (acked) => {
          if (!acked) {
            console.warn(
              `[App] No unregister ack from ${connectionId} within ${UNREGISTER_ACK_TIMEOUT_MS}ms; re-registering siblings anyway (self-heals on next connection cycle)`,
            );
          }
          reregisterSiblings();
          finish();
        },
      );
    },
    [disconnectConnection, cmSendMessage, connectedIds],
  );

  // Disconnect ALL connections and clear everything (back to connect screen).
  // Same explicit-removal unregister as handleDisconnect, sent to every
  // connection best-effort before disconnectAll() closes the sockets. No
  // re-register here — every server is being removed, so the whole machine's
  // token is meant to go quiet (an accepted limitation: an unreachable
  // connection cannot be notified and may resume pushing if it comes back).
  const handleDisconnectAll = useCallback(() => {
    const token = deviceTokenRef.current;
    if (token) {
      for (const conn of connectionsRef.current) {
        try {
          const sent = cmSendMessage(conn.connectionId, createUnregisterDeviceToken(token));
          if (!sent) {
            console.warn(
              `[App] Could not notify ${conn.connectionId} (unreachable); it may resume pushing if it comes back`,
            );
          }
        } catch (err) {
          console.warn('[App] Failed to send unregister_device_token:', err);
        }
      }
    }
    disconnectAll();
    pendingCreateRequestsRef.current = createEmptyPendingCreateRequests();
    setCodexNotices(createEmptyCodexNoticeStore());
    setSessions([]);
    setMessages([]);
    setActiveSessionId(null);
    setQuestions(new Map());
    setReplyContexts(new Map());
    try {
      localStorage.removeItem(LOCALSTORAGE_CONNECTIONS_KEY);
    } catch (err) {
      console.warn('[App] Failed to clear persisted connections:', err);
    }
  }, [disconnectAll, cmSendMessage]);

  const handleBulletExpand = useCallback(
    (bulletId: number) => {
      if (!activeSessionId) return;

      setMessages((prev) =>
        prev.map((msg) => {
          if (!msg.bullets) return msg;
          const bulletIndex = msg.bullets.findIndex((b) => b.bulletId === bulletId);
          if (bulletIndex < 0) return msg;

          const updatedBullets = msg.bullets.map((b) =>
            b.bulletId === bulletId ? { ...b, isExpanding: true } : b,
          );
          return { ...msg, bullets: updatedBullets };
        }),
      );

      const connId = getActiveConnectionId();
      if (connId) {
        requestBulletExpand(connId, activeSessionId, bulletId);
      } else {
        // Revert expanding state since we can't reach the daemon
        setMessages((prev) =>
          prev.map((msg) => {
            if (!msg.bullets) return msg;
            const updatedBullets = msg.bullets.map((b) =>
              b.bulletId === bulletId ? { ...b, isExpanding: false } : b,
            );
            return { ...msg, bullets: updatedBullets };
          }),
        );
      }
    },
    [activeSessionId, getActiveConnectionId, requestBulletExpand],
  );

  const handleResumeSession = useCallback(
    (sessionId: string) => {
      if (resumingSession) return;
      // Find the connection that owns this session
      const session = sessions.find((s) => s.id === sessionId);
      const connId = session?.connectionId;
      if (!connId) {
        console.warn('[App] Cannot resume session: no connection for session', sessionId);
        return;
      }
      setResumingSession(sessionId);
      resumeAskedFromRef.current = activeSessionIdRef.current;
      const sent = requestResumeSession(connId, sessionId);
      if (!sent) {
        setResumingSession(null);
      }
    },
    [sessions, requestResumeSession, resumingSession],
  );

  // Open the new-session sheet and (re)load recent directories (#638). The "+"
  // button routes here instead of a raw path prompt. Clears stale directories
  // and shows a loading state so an empty list isn't confused with "still
  // loading"; a fallback timer ends the loading state if no response arrives.
  const handleOpenNewSession = useCallback(() => {
    const conn = connections.find((c) => c.status === 'connected');
    if (!conn) return;
    const advertised = connectionHarnesses[conn.connectionId] ?? [];
    const defaultHarness = advertised.includes('claude') ? 'claude' : (advertised[0] ?? 'claude');
    dispatchProfileSheet({ type: 'open', defaultHarness });
    setRecentDirectories([]);
    if (historyTimeoutRef.current) clearTimeout(historyTimeoutRef.current);
    const sent = requestSessionHistory(conn.connectionId);
    if (sent) {
      setHistoryLoading(true);
      historyTimeoutRef.current = setTimeout(() => {
        historyTimeoutRef.current = null;
        setHistoryLoading(false);
      }, 5000);
    } else {
      setHistoryLoading(false);
    }
  }, [connections, connectionHarnesses, requestSessionHistory]);

  const handleRequestSessionProfiles = useCallback(
    (directory: string) => {
      const conn = connections.find((c) => c.status === 'connected');
      if (!conn) {
        dispatchProfileSheet({
          type: 'lookup-failed',
          directory,
          message: PROFILE_CONNECTION_CLOSED,
        });
        return;
      }
      const requestId = requestSessionProfiles(conn.connectionId, directory.trim() || undefined);
      if (!requestId) {
        dispatchProfileSheet({
          type: 'lookup-failed',
          directory,
          message: PROFILE_LOOKUP_FAILURE,
        });
        return;
      }
      dispatchProfileSheet({
        type: 'lookup-started',
        directory,
        requestId,
        connectionId: conn.connectionId,
      });
    },
    [connections, requestSessionProfiles],
  );

  // Start a session in the chosen directory. RecentProjects passes '' for the
  // home/cwd default; map that to undefined so the daemon uses its own default.
  // Close the sheet only when the request was actually sent.
  const handleStartSessionInDir = useCallback(
    (directory: string, profileId?: string, harness?: HarnessId) => {
      let conn: ConnectionState | null = null;
      let requestId: UUID | null = null;
      const chosenHarness = harness ?? profileSheetState.selectedHarness;
      if (profileId !== undefined) {
        const profileStart = runProfileCreateIfAllowed(
          profileSheetState,
          directory,
          profileId,
          () => {
            const profileLookupConnectionId =
              profileSheetState.lookup.status === 'ready'
                ? profileSheetState.lookup.connectionId
                : null;
            conn = profileLookupConnectionId
              ? (connections.find(
                  (connection) =>
                    connection.connectionId === profileLookupConnectionId &&
                    connection.status === 'connected',
                ) ?? null)
              : null;
            if (!conn) {
              dispatchProfileSheet({
                type: 'lookup-failed',
                directory,
                message: PROFILE_CONNECTION_CLOSED,
              });
              return null;
            }
            const targetConn = conn;
            if (chosenHarness !== 'claude') {
              return sendNewSessionRequest(
                {
                  protocolVersion: connectionProtocolVersionsRef.current.get(
                    targetConn.connectionId,
                  ),
                  capabilities: targetConn.capabilities,
                },
                (message) => cmSendMessage(targetConn.connectionId, message),
                directory.trim() || undefined,
                { profile: profileId, harness: chosenHarness },
              );
            }
            return requestNewSession(targetConn.connectionId, directory.trim() || undefined, {
              profile: profileId,
            });
          },
          chosenHarness,
        );
        if (!profileStart.allowed) {
          dispatchProfileSheet({ type: 'create-start-rejected' });
          return;
        }
        requestId = profileStart.result;
      } else {
        conn = connections.find((connection) => connection.status === 'connected') ?? null;
        if (!conn) return;
        const targetConn = conn;
        requestId =
          chosenHarness !== 'claude'
            ? sendNewSessionRequest(
                {
                  protocolVersion: connectionProtocolVersionsRef.current.get(
                    targetConn.connectionId,
                  ),
                  capabilities: targetConn.capabilities,
                },
                (message) => cmSendMessage(targetConn.connectionId, message),
                directory.trim() || undefined,
                { harness: chosenHarness },
              )
            : requestNewSession(targetConn.connectionId, directory.trim() || undefined);
      }
      if (!conn) return;
      if (!requestId) return;
      pendingCreateRequestsRef.current = trackPendingCreateRequest(
        pendingCreateRequestsRef.current,
        requestId,
        conn.connectionId,
      );
      if (profileId !== undefined) {
        dispatchProfileSheet({
          type: 'create-started',
          directory,
          profileId,
          requestId,
          connectionId: conn.connectionId,
        });
      } else {
        dispatchProfileSheet({ type: 'close' });
      }
    },
    [cmSendMessage, connections, profileSheetState, requestNewSession],
  );

  // Surface a system message in a specific session's thread.
  const pushSessionSystemMessage = useCallback((sessionId: UUID, content: string) => {
    const msg: UIMessage = {
      id: generateId(),
      sessionId,
      connectionId: '' as ConnectionId,
      sender: 'system',
      content,
      timestamp: new Date().toISOString(),
      state: 'delivered',
      isEditing: false,
    };
    setMessages((prev) => [...prev, msg]);
  }, []);

  // Stop (kill) a session: tears down the Claude process + its daemon (#637).
  // Persistent sessions never time out, so this is the explicit way to end one.
  const handleKillSession = useCallback(
    (sessionId: UUID, connectionId: ConnectionId, label?: string) => {
      const ok = window.confirm(
        `Exit ${label ? `"${label}"` : 'this session'}? Claude runs /exit and the session closes. You can resume it later from Recent.`,
      );
      if (!ok) return;
      const req = createKillSessionRequest(sessionId);
      const sent = cmSendMessage(connectionId, req);
      if (!sent) {
        pushSessionSystemMessage(sessionId, 'Cannot exit session: not connected to daemon.');
        return;
      }
      // Guard against a daemon that never replies (crash / WS drop): surface a
      // timeout scoped to this session if no kill_session_response lands.
      const timeoutId = setTimeout(() => {
        pendingKillsRef.current.delete(req.id);
        pushSessionSystemMessage(
          sessionId,
          'Exit session timed out; the daemon may be unreachable.',
        );
      }, 12_000);
      pendingKillsRef.current.set(req.id, { sessionId, timeoutId });
    },
    [cmSendMessage, pushSessionSystemMessage],
  );

  const handleEndSession = useCallback(() => {
    if (!activeSessionId) return;
    const connId = getActiveConnectionId();
    if (!connId) {
      pushSessionSystemMessage(
        activeSessionId,
        'Cannot exit session: session is no longer available.',
      );
      return;
    }
    handleKillSession(activeSessionId, connId);
  }, [activeSessionId, getActiveConnectionId, handleKillSession, pushSessionSystemMessage]);

  // Menu actions
  const handleCopyConversation = useCallback(() => {
    const text = sessionMessages.map((m) => `[${m.sender}] ${m.content}`).join('\n\n');
    navigator.clipboard.writeText(text).catch((err) => {
      console.warn('Failed to copy to clipboard:', err);
    });
  }, [sessionMessages]);

  const handleClearMessages = useCallback(() => {
    if (activeSessionId) {
      setMessages((prev) => prev.filter((m) => m.sessionId !== activeSessionId));
      clearChatMediaMessages(activeSessionId);
    }
  }, [activeSessionId, clearChatMediaMessages]);

  const handleDetach = useCallback(() => {
    if (!activeSessionId) return;
    const connId = getActiveConnectionId();
    const sent = connId ? cmSendMessage(connId, createDetachSession(activeSessionId)) : false;
    if (!sent) {
      const errorMsg: UIMessage = {
        id: generateId(),
        sessionId: activeSessionId,
        sender: 'system',
        content: 'Cannot detach: not connected to daemon.',
        timestamp: new Date().toISOString(),
        state: 'delivered',
        isEditing: false,
      };
      setMessages((prev) => [...prev, errorMsg]);
    }
  }, [activeSessionId, getActiveConnectionId, cmSendMessage]);

  const handleExportText = useCallback(() => {
    const text = sessionMessages
      .map((m) => `[${new Date(m.timestamp).toLocaleString()}] [${m.sender}] ${m.content}`)
      .join('\n\n');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `remi-session-${activeSessionId?.slice(0, 8) ?? 'unknown'}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }, [sessionMessages, activeSessionId]);

  useEffect(() => {
    const prevStatuses = previousConnectionStatusesRef.current;
    const currentById = new Map<ConnectionId, ConnectionState['status']>();
    for (const conn of connections) {
      currentById.set(conn.connectionId, conn.status);
    }
    const dropped: ConnectionId[] = [];
    for (const [connId, prevStatus] of prevStatuses) {
      const nextStatus = currentById.get(connId);
      const wentTerminal =
        nextStatus === undefined ||
        nextStatus === 'disconnected' ||
        nextStatus === 'unreachable' ||
        nextStatus === 'error';
      if (prevStatus === 'connected' && wentTerminal) {
        dropped.push(connId);
      }
    }
    previousConnectionStatusesRef.current = currentById;
    if (dropped.length > 0) {
      for (const connId of dropped) {
        pendingCreateRequestsRef.current = dropPendingCreateRequestsForConnection(
          pendingCreateRequestsRef.current,
          connId,
        );
      }
      setCodexNotices((prev) => {
        let next = prev;
        for (const connId of dropped) {
          next = evictCodexNoticesForConnection(next, connId);
        }
        return next;
      });
    }
  }, [connections]);

  return {
    handlePassphraseSubmit,
    handleConnectDirect,
    handleDisconnect,
    handleDisconnectAll,
    handleBulletExpand,
    handleResumeSession,
    handleOpenNewSession,
    handleRequestSessionProfiles,
    handleStartSessionInDir,
    handleKillSession,
    handleEndSession,
    handleCopyConversation,
    handleClearMessages,
    handleDetach,
    handleExportText,
  };
}
