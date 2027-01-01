import type { useChatState } from '@/hooks/useChatActions';
import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import type { useProfilePanelModel } from '@/hooks/useProfilePanelState';
import type { usePushState } from '@/hooks/useSecurePushEffects';
import type { useSessionState } from '@/hooks/useSessionLifecycleActions';
import { resolveAckWaiter } from '@/lib/ack-waiter';
import {
  LOCALSTORAGE_SESSION_KEY,
  asNonEmptyString,
  asStringArray,
  forgetEvictedSessions,
  rememberSessionDaemon,
} from '@/lib/app-storage';
import {
  clearTransientCodexNoticesOnBind,
  consumePendingCreateRequest,
  evictCodexNoticesForSessions,
  isKnownCodexSession,
  isKnownCodexSessionBound,
  recordCodexCreateNotice,
  recordCodexDaemonNotice,
  resolveCreateNoticeConnectionId,
} from '@/lib/codex-startup-notice';
import { childDaemonUrl } from '@/lib/connection-id';
import {
  markInputReceipt,
  markPartialInput,
  partialInputMessageId,
  refusedInputMessageId,
} from '@/lib/input-refusal';
import { acknowledgeSend, rejectSend } from '@/lib/message-ack-tracker';
import { mergeResyncSurvivors, selectResyncSurvivors } from '@/lib/message-resync';
import { dismissDeliveredNotification } from '@/lib/notifications';
import { sessionControlsHubSupport } from '@/lib/session-choices';
import {
  EMPTY_PROFILE_SHARING_SOURCES,
  deriveProfileDisplay,
  updateProfileSharingSources,
} from '@/lib/profile-sharing';
import { shouldTrackProfileStatusHello } from '@/lib/profile-status';
import { usageConnectionLabel } from '@/lib/profile-usage';
import { promptWaitingRefusedMessageId } from '@/lib/prompt-waiting';
import { helloUsageRegistration } from '@/lib/push-preferences';
import {
  RESOLVED_TRACE_LINGER_MS,
  applyIncomingQuestion,
  clearMainQuestionOnStatus,
  clearSessionQuestions,
  getSessionQuestions,
  isQuestionPending,
  pruneQuestionsNotLive,
  removeQuestionById,
  resolveQuestionCard,
  restoreRefusedAnswer,
} from '@/lib/question-collection';
import { mapQuestionToUIQuestion } from '@/lib/question-mapping';
import { FOLLOW_WINDOW_MS, followLanding, resumeOutcome, startFollow } from '@/lib/resume-follow';
import { applySessionRotation, bindingRotated } from '@/lib/session-binding';
import { shouldEvictCachedSession } from '@/lib/session-eviction';
import {
  applyHelloAckSession,
  discoveredSessions,
  mergeSessionList,
} from '@/lib/session-list-state';
import { autoSelectIfNone, evictIfActive, evictManyIfActive } from '@/lib/session-selection';
import {
  SUBAGENT_CONTROL_TIMEOUT_MS,
  SubagentBoard,
  type SubagentControlSettlement,
  applySubagentSessionState,
  sessionListBoard,
  setWorkerHumanActive,
  subagentControlView,
} from '@/lib/subagent-board';
import { failedTranscriptSessionId, formatDaemonErrorText } from '@/lib/transcript-error';
import {
  applyTranscriptContent,
  transcriptAttribution,
  transcriptHasContent,
  updateSessionActivity,
} from '@/lib/transcript-messages';
import type { ConnectionId, ConnectionState, UIMessage, UIQuestion, UISession } from '@/types';
import {
  type HarnessId,
  type SubagentControlAction,
  assertNever,
  createSubagentControlRequest,
  hubSupport,
  isHarnessId,
  isValidMessage,
} from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared/protocol.ts';
import { createRegisterDeviceToken, generateId } from '@remi/shared/protocol.ts';
import type { DiscoverableSession, UUID } from '@remi/shared/types.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

// A resync wipe (clearSessionForRebind) stashes unconfirmed messages instead
// of dropping them, then waits this long with no further transcript_content
// for the session before flushing them back in (#687). A one-shot
// transcript_load_complete flushes immediately instead of waiting out this
// window; this is the fallback for the live-watcher reload path, which has
// no equivalent "done" signal. Local disk reads finish well under a second,
// so this comfortably covers a real catch-up burst without mistaking a much
// later, genuinely new turn for part of the same resync.
const RESYNC_FLUSH_DEBOUNCE_MS = 1500;
// Hard ceiling on how long survivors can sit stashed (armed once, at the
// first stash for a session -- not reset by the debounce). Without this, a
// session that keeps streaming transcript_content (e.g. a long mid-turn
// response arriving as a live-watcher reload, which never sends
// transcript_load_complete) re-arms RESYNC_FLUSH_DEBOUNCE_MS forever and the
// failed bubble + Retry stay invisible for the whole turn (#687 review).
const RESYNC_MAX_STASH_AGE_MS = 10000;
// How long a delegated worker's notice (refused, unknown, lost) stays on its tile (M2).
const SUBAGENT_NOTICE_MS = 8000;

export function useProtocolRefs() {
  const loadedTranscriptsRef = useRef<Set<string>>(new Set());

  const getSessionIdRef = useRef<((connId: ConnectionId) => string | null) | null>(null);
  // Stable handle so handleMessage (empty deps) can re-fetch a transcript when
  // it follows the daemon to its current session (reconnect adopt + stale
  // redirect), without depending on requestTranscriptLoad's identity (#499).
  const requestTranscriptLoadRef = useRef<
    ((connId: ConnectionId, sessionId: string) => void) | null
  >(null);

  const requestSessionListRef = useRef<UseConnectionManagerReturn['requestSessionList'] | null>(
    null,
  );

  const connectionModeRef = useRef<((id: ConnectionId) => 'direct' | 'relay' | null) | null>(null);
  const directConnectionUrlRef = useRef<((id: ConnectionId) => string | null) | null>(null);
  const connectionsRef = useRef<readonly ConnectionState[]>([]);
  // The connection manager receives the dispatcher before its direct connector is available.
  const connectDirectRef = useRef<UseConnectionManagerReturn['connectDirect'] | null>(null);

  // Unconfirmed messages stashed by clearSessionForRebind, keyed by session
  // id, awaiting re-merge into the freshly reloaded transcript (#687).
  const resyncSurvivorsRef = useRef<Map<UUID, readonly UIMessage[]>>(new Map());
  // Debounced flush: re-armed on every transcript_content for the session.
  const resyncFlushTimersRef = useRef<Map<UUID, ReturnType<typeof setTimeout>>>(new Map());
  // Hard-ceiling flush: armed once, at the first stash, never reset. Whichever
  // of transcript_load_complete / debounce-quiet / this cap fires first wins
  // (flushResyncSurvivors' delete-first guard makes the other two safe no-ops).
  const resyncMaxAgeTimersRef = useRef<Map<UUID, ReturnType<typeof setTimeout>>>(new Map());

  // Flush timers must not outlive the component (React 18 StrictMode
  // double-invokes effects in dev, which would otherwise leak a duplicate
  // set of timers).
  useEffect(() => {
    const flushTimers = resyncFlushTimersRef.current;
    const maxAgeTimers = resyncMaxAgeTimersRef.current;
    return () => {
      for (const timer of flushTimers.values()) {
        clearTimeout(timer);
      }
      flushTimers.clear();
      for (const timer of maxAgeTimers.values()) {
        clearTimeout(timer);
      }
      maxAgeTimers.clear();
    };
  }, []);

  return {
    resyncSurvivorsRef,
    resyncFlushTimersRef,
    resyncMaxAgeTimersRef,
    loadedTranscriptsRef,
    getSessionIdRef,
    requestTranscriptLoadRef,
    requestSessionListRef,
    connectionModeRef,
    directConnectionUrlRef,
    connectionsRef,
    connectDirectRef,
  };
}

export function useSubagentBoardState(
  setSessions: Dispatch<SetStateAction<UISession[]>>,
  requestSessionListRef: ReturnType<typeof useProtocolRefs>['requestSessionListRef'],
) {
  // Board delegated workers (M2, lib/subagent-board): take-over requests in flight, their
  // client deadlines, the short notice a worker shows after a failure, and parents' attention.
  const subagentBoardRef = useRef(new SubagentBoard());
  const [, setSubagentBoardRevision] = useState(0);
  const subagentTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const subagentNoticeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const subagentBoardChanged = useCallback(() => {
    setSubagentBoardRevision(subagentBoardRef.current.revision);
  }, []);
  useEffect(() => {
    const timers = subagentTimersRef.current;
    const noticeTimers = subagentNoticeTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const timer of noticeTimers.values()) clearTimeout(timer);
      noticeTimers.clear();
    };
  }, []);
  /** Act on a settled take-over: apply the latch, or read the worker again (never retry). */
  const settleSubagentControl = useCallback(
    (settlement: SubagentControlSettlement) => {
      const board = subagentBoardRef.current;
      if (settlement.kind === 'ignore') return;
      if (settlement.kind === 'applied' && settlement.humanActive !== null) {
        const humanActive = settlement.humanActive;
        setSessions((prev) => setWorkerHumanActive(prev, settlement.sessionId, humanActive));
      }
      if (settlement.kind === 'reread') {
        requestSessionListRef.current?.(settlement.connectionId, true);
      }
      const sessionId = settlement.sessionId;
      if (board.notice(sessionId) !== null) {
        const timers = subagentNoticeTimersRef.current;
        const previous = timers.get(sessionId);
        if (previous) clearTimeout(previous);
        timers.set(
          sessionId,
          setTimeout(() => {
            timers.delete(sessionId);
            board.dismissNotice(sessionId);
            subagentBoardChanged();
          }, SUBAGENT_NOTICE_MS),
        );
      }
      subagentBoardChanged();
    },
    [subagentBoardChanged],
  );
  const settleSubagentControlRef = useRef(settleSubagentControl);
  settleSubagentControlRef.current = settleSubagentControl;

  return { subagentBoardRef, subagentTimersRef, subagentBoardChanged, settleSubagentControlRef };
}

export function useProtocolMessageHandler({
  session,
  protocol,
  profile,
  push,
  chat,
  board,
}: {
  session: Pick<
    ReturnType<typeof useSessionState>,
    | 'setMessages'
    | 'messagesRef'
    | 'setQuestions'
    | 'questionsRef'
    | 'setSessions'
    | 'sessionsRef'
    | 'setCodexNotices'
    | 'activeSessionIdRef'
    | 'setActiveSessionId'
    | 'pendingFollowRef'
    | 'pendingKillsRef'
    | 'pendingCreateRequestsRef'
    | 'resumingSessionRef'
    | 'setResumingSession'
    | 'resumeAskedFromRef'
  >;
  protocol: Pick<
    ReturnType<typeof useProtocolRefs>,
    | 'resyncSurvivorsRef'
    | 'resyncFlushTimersRef'
    | 'resyncMaxAgeTimersRef'
    | 'loadedTranscriptsRef'
    | 'requestTranscriptLoadRef'
    | 'connectionModeRef'
    | 'directConnectionUrlRef'
    | 'connectionsRef'
    | 'getSessionIdRef'
    | 'connectDirectRef'
    | 'requestSessionListRef'
  >;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    | 'connectionProtocolVersionsRef'
    | 'setConnectionHarnesses'
    | 'usageCapabilitiesRef'
    | 'usageSendRef'
    | 'usageRef'
    | 'profileStatusRef'
    | 'profileCapabilitiesRef'
    | 'profileAckCarriesRef'
    | 'profileSharingRef'
    | 'historyTimeoutRef'
    | 'setHistoryLoading'
    | 'setRecentDirectories'
    | 'dispatchProfileSheet'
    | 'choicesRequestsRef'
    | 'composerChoicesRef'
  >;
  push: Pick<ReturnType<typeof usePushState>, 'deviceTokenRef' | 'pushPrefsRef' | 'ackWaitersRef'>;
  chat: Pick<ReturnType<typeof useChatState>, 'pendingSendsRef' | 'lastAnsweredIdRef'>;
  board: Pick<
    ReturnType<typeof useSubagentBoardState>,
    'subagentBoardRef' | 'subagentTimersRef' | 'settleSubagentControlRef' | 'subagentBoardChanged'
  >;
}) {
  const {
    setMessages,
    messagesRef,
    setQuestions,
    questionsRef,
    setSessions,
    sessionsRef,
    setCodexNotices,
    activeSessionIdRef,
    setActiveSessionId,
    pendingFollowRef,
    pendingKillsRef,
    pendingCreateRequestsRef,
    resumingSessionRef,
    setResumingSession,
    resumeAskedFromRef,
  } = session;
  const {
    resyncSurvivorsRef,
    resyncFlushTimersRef,
    resyncMaxAgeTimersRef,
    loadedTranscriptsRef,
    requestTranscriptLoadRef,
    connectionModeRef,
    directConnectionUrlRef,
    connectionsRef,
    getSessionIdRef,
    connectDirectRef,
    requestSessionListRef,
  } = protocol;
  const {
    connectionProtocolVersionsRef,
    setConnectionHarnesses,
    usageCapabilitiesRef,
    usageSendRef,
    usageRef,
    profileStatusRef,
    profileCapabilitiesRef,
    profileAckCarriesRef,
    profileSharingRef,
    historyTimeoutRef,
    setHistoryLoading,
    setRecentDirectories,
    dispatchProfileSheet,
    choicesRequestsRef,
    composerChoicesRef,
  } = profile;
  const sessionControlsCapabilitiesRef = useRef(new Map<ConnectionId, boolean>());
  // Relay children share the hub's connection id. Direct children get their own socket.
  const directControlsHubRef = useRef(new Map<ConnectionId, ConnectionId>());
  const { deviceTokenRef, pushPrefsRef, ackWaitersRef } = push;
  const { pendingSendsRef, lastAnsweredIdRef } = chat;
  const { subagentBoardRef, subagentTimersRef, settleSubagentControlRef, subagentBoardChanged } =
    board;

  // Multi-daemon message handler. Empty deps intentional: state via functional updaters and refs.
  // `inReplay` (#798, mirrors the terminal client's #753 fix) is true only for
  // messages recursively dispatched from the `replay_batch` case below; every
  // external caller (the connection manager's onMessage) always passes a LIVE
  // message and relies on the default.
  const handleMessage = useCallback((connectionId: ConnectionId, message: ProtocolMessage, inReplay = false) => {
    const reportsModelForConnection = () => {
      const hub = directControlsHubRef.current.get(connectionId);
      return sessionControlsCapabilitiesRef.current.get(connectionId) ??
        (hub !== undefined && Boolean(directConnectionUrlRef.current?.(hub)) &&
          sessionControlsCapabilitiesRef.current.get(hub) === true);
    };
    // Cancel and forget both resync timers for `sid`, if any -- shared by
    // flushResyncSurvivors (a trigger just fired) and discardResyncStash (the
    // session is gone, no trigger will ever fire).
    const clearResyncTimers = (sid: UUID) => {
      const flushTimer = resyncFlushTimersRef.current.get(sid);
      if (flushTimer) {
        clearTimeout(flushTimer);
        resyncFlushTimersRef.current.delete(sid);
      }
      const maxAgeTimer = resyncMaxAgeTimersRef.current.get(sid);
      if (maxAgeTimer) {
        clearTimeout(maxAgeTimer);
        resyncMaxAgeTimersRef.current.delete(sid);
      }
    };

    // Re-attach any unconfirmed messages stashed for `sid` by
    // clearSessionForRebind, now that a fresh reload has landed (#687).
    // Cancels both resync timers since this call already IS the flush;
    // idempotent no-op if nothing is pending (safe to call from more than
    // one trigger -- see clearSessionForRebind).
    const flushResyncSurvivors = (sid: UUID) => {
      const survivors = resyncSurvivorsRef.current.get(sid);
      if (!survivors) return;
      resyncSurvivorsRef.current.delete(sid);
      clearResyncTimers(sid);
      setMessages((prev) => {
        const reloaded = prev.filter((m) => m.sessionId === sid);
        const others = prev.filter((m) => m.sessionId !== sid);
        return [...others, ...mergeResyncSurvivors(reloaded, survivors)];
      });
    };

    // The session is gone (kill_session_response success): drop any stashed
    // survivors and their timers without flushing -- there is no message
    // slice left to re-insert them into (#687 review finding 3).
    const discardResyncStash = (sid: UUID) => {
      resyncSurvivorsRef.current.delete(sid);
      clearResyncTimers(sid);
    };

    // (Re)arm the fallback flush: if no further transcript_content for `sid`
    // arrives within the debounce window, flush whatever reloaded so far.
    // The live-watcher reload path (session_rotated / reconnect-mid-rotation)
    // has no explicit "done" signal the way the one-shot transcript_load
    // request/complete pair does, so this is what guarantees survivors are
    // never stuck in the ref forever (#687).
    const scheduleResyncFlush = (sid: UUID) => {
      const existing = resyncFlushTimersRef.current.get(sid);
      if (existing) clearTimeout(existing);
      resyncFlushTimersRef.current.set(
        sid,
        setTimeout(() => flushResyncSurvivors(sid), RESYNC_FLUSH_DEBOUNCE_MS),
      );
    };

    // Drop a session's now-orphaned chat so its (new) transcript re-fetches.
    // Shared by session_rotated (live rotation) and hello_ack
    // (reconnect-mid-rotation, #439): both clear stale messages + questions and
    // forget the loaded-transcript marker so the load gate re-pulls history.
    // Unconfirmed client-only messages (still-sending, unacked, or failed
    // sends and their failure notes) are stashed rather than dropped, so a
    // resync never silently loses what the user typed (#687). Three
    // independent triggers can flush the stash back in (flushResyncSurvivors'
    // delete-first guard makes any of them safe to fire after another already
    // has): transcript_load_complete (explicit "reload done" signal, the
    // one-shot transcript_load_request path), the debounce below (no further
    // transcript_content for a quiet period -- the fallback for the
    // live-watcher reload path, which has no completion signal), and a hard
    // RESYNC_MAX_STASH_AGE_MS cap armed once, here, so an actively-streaming
    // session that keeps re-arming the debounce can't starve the flush
    // indefinitely.
    const clearSessionForRebind = (sid: string) => {
      // Read messagesRef (not a setMessages updater) so the ref mutation +
      // schedule-flush decision below run synchronously against a value we
      // control -- a setState updater's execution is deferred by React (and
      // can run twice under StrictMode), which would make an immediate
      // `resyncSurvivorsRef.current.has(sid)` check after `setMessages(...)`
      // see stale (pre-update) ref state.
      const freshSurvivors = selectResyncSurvivors(messagesRef.current, sid);
      if (freshSurvivors.length > 0) {
        const existing = resyncSurvivorsRef.current.get(sid as UUID) ?? [];
        resyncSurvivorsRef.current.set(sid as UUID, [...existing, ...freshSurvivors]);
      }
      setMessages((prev) => prev.filter((m) => m.sessionId !== sid));
      commitQuestionsIfChanged(clearSessionQuestions(questionsRef.current, sid), sid);
      loadedTranscriptsRef.current.delete(sid);
      if (resyncSurvivorsRef.current.has(sid as UUID)) {
        scheduleResyncFlush(sid as UUID);
        if (!resyncMaxAgeTimersRef.current.has(sid as UUID)) {
          resyncMaxAgeTimersRef.current.set(
            sid as UUID,
            setTimeout(() => flushResyncSurvivors(sid as UUID), RESYNC_MAX_STASH_AGE_MS),
          );
        }
      }
    };

    // Fetch a session's transcript if we haven't already, so that FOLLOWING the
    // daemon to its current session (reconnect adopt, stale redirect) loads the
    // chat automatically instead of waiting for a user tap (#499).
    const ensureTranscriptLoaded = (connId: ConnectionId, sid: string) => {
      if (loadedTranscriptsRef.current.has(sid)) {
        // Already loaded -> intentionally not re-fetched (the content is the
        // current session's). Logged so the skip is diagnosable (#499 review).
        console.debug('[App] ensureTranscriptLoaded: already loaded, skipping', sid);
        return;
      }
      loadedTranscriptsRef.current.add(sid);
      requestTranscriptLoadRef.current?.(connId, sid);
    };

    // Commit a recomputed questions map if it actually changed, recomputing
    // `sid`'s `questionPending` badge from the SAME committed map (#585, P7
    // FIX 3) so concurrent reconciliations never race each other into a stale
    // badge. Shared by every pure question-map reducer below.
    const commitQuestionsIfChanged = (nextQuestions: Map<string, UIQuestion>, sid: string) => {
      if (nextQuestions === questionsRef.current) return;
      const stillPending = getSessionQuestions(nextQuestions, sid).some(isQuestionPending);
      questionsRef.current = nextQuestions;
      setQuestions(nextQuestions);
      setSessions((prev) =>
        prev.map((s) => (s.id === sid ? { ...s, questionPending: stillPending } : s)),
      );
    };

    // Reconcile a session's cards against an authoritative live-question-id
    // set (#798 parts 2/3), shared by the `question_snapshot` broadcast and a
    // `STALE_ANSWER` error's `pendingQuestionIds` -- both carry the same shape.
    const reconcileLiveQuestions = (sid: string, liveQuestionIds: readonly string[]) => {
      commitQuestionsIfChanged(pruneQuestionsNotLive(questionsRef.current, sid, liveQuestionIds), sid);
    };

    switch (message.type) {
      case 'hello_ack': {
        const relayConnection = connectionModeRef.current?.(connectionId) === 'relay';
        const hubSupportsControls = sessionControlsHubSupport(message);
        if (hubSupportsControls !== undefined) {
          sessionControlsCapabilitiesRef.current.set(connectionId, hubSupportsControls);
        } else if (!relayConnection) {
          sessionControlsCapabilitiesRef.current.delete(connectionId);
        }
        // A relay child hello shares its hub's connection id and is not a new machine channel.
        if (shouldTrackProfileStatusHello(connectionModeRef.current?.(connectionId), message)) {
          connectionProtocolVersionsRef.current.set(connectionId, message.protocolVersion);
          const nextHarnesses = Array.isArray(message.harnesses)
            ? message.harnesses.filter((h): h is HarnessId => isHarnessId(h))
            : [];
          dispatchProfileSheet({ type: 'connection-admitted', connectionId, harnesses: nextHarnesses });
          setConnectionHarnesses((prev) => {
            const existing = prev[connectionId];
            if (
              existing &&
              existing.length === nextHarnesses.length &&
              existing.every((item, index) => item === nextHarnesses[index])
            ) {
              return prev;
            }
            return { ...prev, [connectionId]: nextHarnesses };
          });
          const supported = hubSupport(message, ['profile_usage']).supported;
          helloUsageRegistration(usageCapabilitiesRef.current, connectionId, supported, deviceTokenRef.current, pushPrefsRef.current,
            (token, prefs) => { usageSendRef.current(connectionId, createRegisterDeviceToken(token, 'ios', prefs)); });
          const connectionLabel = usageConnectionLabel(connectionModeRef.current?.(connectionId), directConnectionUrlRef.current?.(connectionId), connectionId);
          usageRef.current?.hello(connectionId, message, connectionLabel);
          profileStatusRef.current?.hello(connectionId, message, connectionLabel);
        }
        const sessionProfilesEnabled = hubSupport(message, ['session_profiles']).supported;
        profileCapabilitiesRef.current.set(connectionId, sessionProfilesEnabled);
        profileAckCarriesRef.current.set(connectionId, message.profile !== undefined);
        const profileSources = updateProfileSharingSources(EMPTY_PROFILE_SHARING_SOURCES, {
          type: 'reconnect',
          profile: message.profile,
        });
        profileSharingRef.current.set(connectionId, profileSources);
        const profileDisplay = deriveProfileDisplay(sessionProfilesEnabled, profileSources);
        setSessions((prev) =>
          prev.map((session) =>
            session.connectionId === connectionId ? { ...session, profileDisplay } : session,
          ),
        );
        // The attached session from this daemon. Additional sessions may arrive via session_list_response.
        if (!message.sessionId) {
          // Normal for a session-less hub (#542): its ack carries null and
          // the session list arrives next with the children's daemonPorts.
          console.debug('[App] Session-less hello_ack (hub) from connection:', connectionId);
          break;
        }
        // Narrowed local: `message.sessionId` is `string | null` on the type
        // (a session-less hub ack carries null, #542), but TypeScript does not
        // carry the guard above's narrowing into the closures below. Capture
        // the checked, non-null value once so every use downstream (including
        // inside setSessions/setMessages callbacks) stays a plain string.
        const sessionId = message.sessionId;
        // Phase 2 daemons attach the binding here so the client knows
        // which transcript it's talking to before the first session_list
        // round-trip (#430). Older daemons omit; the field stays undefined.
        const ackClaudeSessionId =
          message.claudeSessionId === undefined || message.claudeSessionId === null
            ? undefined
            : (message.claudeSessionId as string);
        const ackTranscriptPath =
          message.transcriptPath === undefined || message.transcriptPath === null
            ? undefined
            : (message.transcriptPath as string);
        // Capture the binding we held BEFORE this ack so we can detect a
        // rotation that happened while we were disconnected (#439). If Claude
        // rotated (/clear, /resume) while away, the remi session id is
        // unchanged but its claudeSessionId differs from the one we last saw.
        // This read must precede the setSessions enqueue below, which is what
        // overwrites the binding.
        const prevClaudeSessionId = sessionsRef.current.find(
          (s) => s.id === sessionId && s.connectionId === connectionId,
        )?.claudeSessionId;
        // Reconnect-mid-rotation: the binding changed while we were away, so the
        // chat on screen belongs to the OLD Claude session. Clear it first, then
        // let the setSessions below swap the binding. Same effect as a live
        // session_rotated, which also clears before swapping (#439).
        if (bindingRotated(prevClaudeSessionId, ackClaudeSessionId)) {
          clearSessionForRebind(sessionId);
        }
        const reportsModel = reportsModelForConnection();
        setSessions((prev) =>
          applyHelloAckSession(prev, {
            connectionId,
            sessionId,
            relayConnection,
            claudeSessionId: ackClaudeSessionId,
            transcriptPath: ackTranscriptPath,
            profileDisplay,
            reportsModel,
            message,
          }),
        );
        if (typeof message.harnessSessionId === 'string' && message.harnessSessionId.length > 0) {
          setCodexNotices((prev) => clearTransientCodexNoticesOnBind(prev, connectionId, sessionId));
        }
        localStorage.setItem(LOCALSTORAGE_SESSION_KEY, sessionId);

        // Pin sessionId -> daemon URL so cold-start push answers route to the
        // right daemon when multiple are paired. Look up the connection's URL
        // synchronously from the latest snapshot.
        const conn = connectionsRef.current.find((c) => c.connectionId === connectionId);
        if (conn?.url && conn.mode === 'direct') {
          rememberSessionDaemon(sessionId, conn.url);
        }

        // If the chat the user is CURRENTLY viewing belongs to this
        // connection and the daemon came back with a different session id,
        // the `cleaned` filter above already dropped that old session from
        // `sessions` for this connection -- it no longer resolves to
        // anything. Fall back to the session list rather than silently
        // follow into a session the user never picked (#688): a stray
        // reconnect must never swap the user into a different live
        // session's input box. `evictIfActive` is a no-op if the user has
        // since navigated away from `oldActive` on their own. A fresh
        // connect (no chat open) stays on the list either way. Notification
        // deep-links navigate via their own `push-notification-tap` handler,
        // not here.
        const oldActive = activeSessionIdRef.current;
        if (!relayConnection && oldActive && oldActive !== sessionId) {
          const oldSession = sessionsRef.current.find((s) => s.id === oldActive);
          if (oldSession?.connectionId === connectionId) {
            setActiveSessionId(evictIfActive(activeSessionIdRef.current, oldActive));
            setMessages((prev) => prev.filter((m) => m.sessionId !== oldActive));
            commitQuestionsIfChanged(
              clearSessionQuestions(questionsRef.current, oldActive),
              oldActive,
            );
            setCodexNotices((prev) =>
              evictCodexNoticesForSessions(prev, new Set([oldActive]), connectionId),
            );
          }
        }
        // The child daemon a resume through a hub started has said hello (#1129): open its
        // session, unless the person went elsewhere since they asked (#688).
        const landing = followLanding(
          pendingFollowRef.current,
          sessionId,
          activeSessionIdRef.current,
          Date.now(),
        );
        if (landing !== null) {
          pendingFollowRef.current = null;
          setActiveSessionId(landing as UUID);
        }
        break;
      }

      case 'transcript_content': {
        const { sessionId } = message;
        // The message list and the tile preview share one attribution (M2, lib/transcript-messages).
        if (!transcriptHasContent(message)) break;
        const owner = sessionsRef.current.find(
          (s) => s.id === sessionId && s.connectionId === connectionId,
        );
        const conversationId = owner?.harnessSessionId ?? owner?.claudeSessionId ?? undefined;
        setMessages((prev) => applyTranscriptContent(prev, message, connectionId, conversationId));
        setSessions((prev) =>
          updateSessionActivity(
            prev,
            sessionId,
            activeSessionIdRef.current,
            message.message.content,
            transcriptAttribution(message),
          ),
        );
        // A resync wipe is stashing survivors for this session (#687): each
        // arrival re-arms the debounce so the flush waits for the reload
        // burst to actually quiet down instead of firing mid-burst.
        if (resyncSurvivorsRef.current.has(sessionId as UUID)) {
          scheduleResyncFlush(sessionId as UUID);
        }
        break;
      }

      case 'structured_agent_output': {
        // PTY stream: use ONLY for status updates, NOT for message content.
        // All chat messages come from transcript_content (clean JSONL data),
        // except Codex daemon system notices (`sender === 'system'`) which surface
        // as session-scoped diagnostic notices in ChatView.
        const structuredMsg = message.message;
        setSessions((prev) =>
          prev.map((s) =>
            s.id === structuredMsg.sessionId ? { ...s, lastActiveAt: new Date().toISOString() } : s,
          ),
        );
        if (
          structuredMsg.sender === 'system' &&
          typeof structuredMsg.content === 'string' &&
          structuredMsg.content.trim().length > 0 &&
          isKnownCodexSession(
            sessionsRef.current,
            connectionsRef.current,
            connectionId,
            structuredMsg.sessionId,
          )
        ) {
          const isBound = isKnownCodexSessionBound(
            sessionsRef.current,
            connectionsRef.current,
            connectionId,
            structuredMsg.sessionId,
          );
          setCodexNotices((prev) =>
            recordCodexDaemonNotice(
              prev,
              connectionId,
              structuredMsg.sessionId,
              structuredMsg.content,
              { inReplay, isBound },
            ),
          );
        }
        break;
      }

      case 'session_update': {
        const sessionData = message.session;
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionData.id ? { ...s, status: sessionData.status } : s)),
        );
        // If status moved to a non-waiting, non-transient state, the MAIN
        // agent's prompt resolved (auto-approved, answered in terminal, etc.).
        // Session status tracks the main agent only (subagent events don't
        // change it), so clear just the main-agent slot; a concurrent subagent
        // prompt must survive. The transient auto-approve broadcasts
        // ('evaluating'/'approved', #576) must NOT clear a pending card; see
        // statusClearsMainQuestion for the rationale. A freshness gate (#652)
        // additionally protects a just-arrived card from a status update racing
        // it in the same burst (the cause of the "flash and vanish" flicker).
        commitQuestionsIfChanged(
          clearMainQuestionOnStatus(questionsRef.current, sessionData.id, sessionData.status),
          sessionData.id,
        );
        break;
      }

      case 'session_views': {
        // The parent session's subagent chats (#499 phase 3). Surface each as a
        // navigable entry whose id IS the agentId; opening it loads
        // agent-<id>.jsonl through the normal transcript flow. Replace this
        // parent's whole subagent set each push (active first, finished kept).
        const parentId = message.sessionId;
        const subs = message.subagents;
        setSessions((prev) => {
          const parent = prev.find((s) => s.id === parentId);
          const withoutOldSubs = prev.filter(
            (s) =>
              !(s.isSubagent && s.parentSessionId === parentId && s.connectionId === connectionId),
          );
          const subRows: UISession[] = subs.map((v) => {
            const existing = prev.find((s) => s.id === (v.agentId as UUID));
            return {
              id: v.agentId as UUID,
              name: v.agentType,
              connectionId,
              createdAt: existing?.createdAt ?? new Date().toISOString(),
              lastActiveAt: new Date().toISOString(),
              status: 'idle',
              connectionStatus: parent?.connectionStatus ?? 'connected',
              unreadCount: 0,
              isSubagent: true,
              parentSessionId: parentId,
              agentType: v.agentType,
              subagentActive: v.active,
            } satisfies UISession;
          });
          return [...withoutOldSubs, ...subRows];
        });
        break;
      }

      case 'session_rotated': {
        // Atomic rotation (#438): /clear or /resume started a NEW transcript
        // under a new Claude session id (NOT /compact, which keeps the same
        // id). Only applies to a session THIS connection owns. Clear the stale
        // messages + questions, swap the binding, and clear loadedTranscriptsRef
        // so the new transcript re-fetches — otherwise the old chat lingers and
        // the next answer is refused as STALE_BINDING ("not from this session").
        const rotatedId = message.sessionId;
        const owns = sessionsRef.current.some(
          (s) => s.id === rotatedId && s.connectionId === connectionId,
        );
        if (!owns) {
          // Usually a sibling connection's session (not ours) — expected and
          // benign. The rare exception is a rotation arriving in the same tick
          // as the session's hello_ack, before sessionsRef commits; log so that
          // case is diagnosable rather than a silent dropped rotation.
          console.warn(
            `[App] session_rotated for ${rotatedId.slice(0, 8)} not owned by ${connectionId} (sibling, or hello_ack not yet committed)`,
          );
          break;
        }
        clearSessionForRebind(rotatedId);
        setSessions((prev) =>
          prev.map((s) =>
            s.id === rotatedId && s.connectionId === connectionId
              ? applySessionRotation(s, message)
              : s,
          ),
        );
        console.info(
          `[App] session_rotated ${rotatedId.slice(0, 8)} on ${connectionId}: claude=${message.newClaudeSessionId.slice(0, 8)} reason=${message.reason}`,
        );
        break;
      }

      case 'question': {
        // #798 (mirrors the terminal client's #753 fix): replayed history is
        // not trustworthy for pendingness -- `question_resolved` is
        // broadcast-only and never recorded, so an already-answered question
        // replays indistinguishably from a pending one.
        if (inReplay) break;

        // sessionId is mandatory on the wire now (#437); never fall back to
        // the active session (that cross-contaminated when another session or
        // agent had a prompt). Drop a malformed message rather than misroute.
        const questionSessionId = message.sessionId;
        if (!questionSessionId) {
          console.warn('[App] Dropping question with no sessionId');
          break;
        }
        const q = message.question;
        // Dedup only against currently tracked cards for this session so a
        // resent live question after disconnect, reconnect, or state clear is
        // always accepted.
        if (
          getSessionQuestions(questionsRef.current, questionSessionId).some(
            (existing) => existing.id === q.id,
          )
        ) {
          break;
        }

        // Map daemon Question to UIQuestion (pure function, unit-tested in
        // lib/question-mapping.test.ts). #798 part 4: prefer the wire
        // message's own timestamp over local receipt time.
        const uiQuestion = mapQuestionToUIQuestion(q, questionSessionId, message.timestamp);
        // Insert at the composite key (scoped by agent, #419/#425), deferring
        // to the richer-wins guard (#396) when a card is already in that slot
        // -- the daemon emits two questions per prompt cycle (HookEventBridge
        // default 3-set + PTY-parsed multi-choice with full sentences) with
        // different ids, so a same-key second arrival would otherwise
        // overwrite the first regardless of richness. Route through
        // `commitQuestionsIfChanged` so `questionsRef.current` updates
        // synchronously before any same-tick `question_snapshot` or
        // `question_resolved`, and recomputes `questionPending` from that same
        // committed map.
        commitQuestionsIfChanged(
          applyIncomingQuestion(questionsRef.current, uiQuestion, inReplay),
          questionSessionId,
        );

        // Push (APNS) is the notification channel; no local notification from WebSocket
        break;
      }

      case 'question_resolved': {
        // Cross-client dismissal (#585, P7): the question resolved on some
        // channel (answered elsewhere, auto-approved/denied, or cancelled). The
        // message carries no agentId, so locate the card by question id within
        // the session. Rather than vanish instantly (#652 — left a lock-screen
        // answer with no in-app confirmation), flip a still-pending card to a
        // brief "resolved elsewhere" trace, then fade it after the linger window.
        // resolveQuestionCard decides per card: pending => trace+fade, submitting
        // (#627 direct) => removed here, relay receipt => waits for correlation,
        // answered-locally => left to its own timer.
        const resolvedSessionId = message.sessionId;
        const resolvedQuestionId = message.questionId;
        // Compute the next map from the CURRENT committed ref, then drive both
        // setters from that one value (#585, P7 FIX 3): reading the updated map
        // (not the pre-mutation ref) keeps two concurrent resolutions from
        // leaving the badge stuck `questionPending: true`. The ref is the latest
        // committed map (kept in sync by the effect below).
        const { questions: nextQuestions, fade } = resolveQuestionCard(
          questionsRef.current,
          resolvedSessionId,
          resolvedQuestionId,
          message.reason,
        );
        const stillPending = getSessionQuestions(nextQuestions, resolvedSessionId).some(
          isQuestionPending,
        );
        questionsRef.current = nextQuestions;
        setQuestions(nextQuestions);
        setSessions((prev) =>
          prev.map((s) => (s.id === resolvedSessionId ? { ...s, questionPending: stillPending } : s)),
        );
        // Clear the matching delivered lock-screen / in-app notification (native).
        dismissDeliveredNotification(resolvedQuestionId);
        // Fade the trace card we just flipped; remove by id so a newer prompt
        // that took the same slot meanwhile is never wiped. A submitting card was
        // already removed above, and an answered/absent card owns its own removal.
        if (fade) {
          setTimeout(() => {
            commitQuestionsIfChanged(
              removeQuestionById(questionsRef.current, resolvedSessionId, resolvedQuestionId),
              resolvedSessionId,
            );
          }, RESOLVED_TRACE_LINGER_MS);
        }
        break;
      }

      case 'question_snapshot': {
        // #798 parts 2/3: the daemon's authoritative live-question-id set for
        // this session, fired from SessionRegistry.onQuestionsChanged on every
        // add/remove/clear. Backstops the replay gate above -- a reconnect into
        // a QUIET session gets no new question/resolve event to re-sync it, so
        // this snapshot is what actually clears a phantom card there.
        reconcileLiveQuestions(message.sessionId, message.questionIds);
        break;
      }

      case 'replay_batch': {
        // Replay batches arrive on connect/reconnect. Each replayed message is
        // dispatched with inReplay=true (#798) so replay-sensitive cases (currently
        // just 'question', mirroring the terminal client's #753 fix) can skip
        // state mutations that assume LIVE pendingness.
        // Validate each nested message before recursing. `deserialize` checks
        // only the OUTER envelope, so `messages` is `ProtocolMessage[]` by
        // compile-time assertion alone — an older client replaying a batch
        // from a newer daemon can receive a type it has no case for. That
        // would reach `assertNever` in the default and THROW, propagating out
        // through websocket-client's catch and erroring the whole connection.
        // Before exhaustiveness landed this was a silent no-op, and graceful
        // degradation is a stated principle, so skip-and-continue preserves it
        // while keeping the compile-time guarantee for types we do know (#897).
        for (const replayMsg of message.messages) {
          // Browser links are live ephemeral frames; never replay or print their destinations.
          if (replayMsg && typeof replayMsg === 'object' && 'type' in replayMsg &&
            typeof replayMsg.type === 'string' && replayMsg.type.startsWith('browser_link_')) continue;
          if (!isValidMessage(replayMsg)) {
            console.debug('Skipping unknown message type in replay batch', replayMsg);
            continue;
          }
          handleMessage(connectionId, replayMsg, true);
        }
        break;
      }

      case 'session_list_response': {
        // Look up the hello_ack session ID directly from the mutable connection state
        const helloAckSessionId = getSessionIdRef.current?.(connectionId) ?? null;
        const profileSources = updateProfileSharingSources(
          profileSharingRef.current.get(connectionId) ?? EMPTY_PROFILE_SHARING_SOURCES,
          {
            type: 'session-list',
            carriesProfile:
              profileAckCarriesRef.current.get(connectionId) === true ||
              message.sessions.some((session) => session.profile !== undefined),
          },
        );
        profileSharingRef.current.set(connectionId, profileSources);
        const sessionProfilesEnabled = profileCapabilitiesRef.current.get(connectionId) ?? false;
        const profileDisplay = deriveProfileDisplay(sessionProfilesEnabled, profileSources);
        const reportsModel = reportsModelForConnection();
        // Map, filter, and sort DiscoverableSession[] to UISession[]
        const discovered = discoveredSessions(message.sessions, {
          connectionId,
          activeSessionId: activeSessionIdRef.current,
          helloAckSessionId,
          profileDisplay,
          reportsModel,
        });

        // Phantom eviction (#577 Fix A): drop long-dead sessions this daemon no
        // longer knows, which is what stops the recurring NOT_FOUND retry loop
        // for a session purged from sessions.json. Computed from the synchronous
        // sessionsRef snapshot (not inside setSessions) so it stays pure +
        // StrictMode-safe and we can do the localStorage/ref cleanup after.
        //
        // Authoritative known set for THIS connection: the daemon's own
        // daemon-sourced sessions + the attached hello_ack session. mDNS
        // 'transcript' discoveries are excluded — they don't prove this daemon
        // still manages the session, so they must not keep a phantom alive.
        const knownIds = new Set<string>(
          message.sessions
            .filter((ds: DiscoverableSession) => ds.source === 'daemon')
            .map((ds: DiscoverableSession) => ds.sessionId),
        );
        if (helloAckSessionId) knownIds.add(helloAckSessionId);
        const evictionCtx = { knownIds, connectionAuthoritative: connectionId };
        const evictionNow = Date.now();
        // Compute the evicted set ONCE from the synchronous snapshot, then reuse
        // the SAME set for the state filter, the loadedTranscriptsRef cleanup,
        // and the active-session reset so there is no two-snapshot drift (every
        // side effect acts on exactly what the list filter removes).
        const evictedSet = new Set(
          sessionsRef.current
            .filter((s) =>
              shouldEvictCachedSession(
                { id: s.id, lastActiveAt: s.lastActiveAt, connectionId: s.connectionId },
                evictionCtx,
                evictionNow,
              ),
            )
            .map((s) => s.id),
        );
        if (evictedSet.size > 0) {
          const evictedIds = [...evictedSet];
          forgetEvictedSessions(evictedIds);
          for (const id of evictedIds) loadedTranscriptsRef.current.delete(id);
          // If the active session was evicted, clear it so the UI doesn't sit
          // on a dead session and re-request its (gone) transcript. Routed
          // through the same #688 rule as every other selection-changing
          // path: a phantom sweep can only clear the active session, never
          // swap it for a different live one.
          setActiveSessionId(evictManyIfActive(activeSessionIdRef.current, evictedSet));
          setCodexNotices((prev) => evictCodexNoticesForSessions(prev, evictedSet, connectionId));
          console.warn('[App] Evicted stale phantom sessions (#577):', evictedIds);
        }

        const boundSessionIds = message.sessions
          .filter(
            (ds: DiscoverableSession) =>
              ds.source === 'daemon' &&
              typeof ds.harnessSessionId === 'string' &&
              ds.harnessSessionId.length > 0,
          )
          .map((ds: DiscoverableSession) => ds.sessionId);
        if (boundSessionIds.length > 0) {
          setCodexNotices((prev) => {
            let next = prev;
            for (const boundId of boundSessionIds) {
              next = clearTransientCodexNoticesOnBind(next, connectionId, boundId);
            }
            return next;
          });
        }

        // Multi-daemon merge (lib/session-list-state).
        setSessions((prev) =>
          mergeSessionList(prev, { connectionId, discovered, evicted: evictedSet, helloAckSessionId, reportsModel }),
        );

        // Auto-connect to other daemon ports on the same machine.
        // Use setTimeout to run after this handler completes (avoids stale refs).
        const parentUrl = directConnectionUrlRef.current?.(connectionId);
        if (parentUrl && message.daemonPorts && message.daemonPorts.length > 0) {
          const ports = [...message.daemonPorts];
          setTimeout(() => {
            if (directConnectionUrlRef.current?.(connectionId) !== parentUrl) return;
            for (const port of ports) {
              const url = childDaemonUrl(parentUrl, port);
              if (!url) continue;
              const child = connectDirectRef.current?.(url);
              if (child !== undefined && sessionControlsCapabilitiesRef.current.has(connectionId)) {
                directControlsHubRef.current.set(child, connectionId);
              }
            }
          }, 100);
        }
        break;
      }

      case 'session_history_response': {
        // Recent project directories for the new-session sheet (#638).
        if (historyTimeoutRef.current) {
          clearTimeout(historyTimeoutRef.current);
          historyTimeoutRef.current = null;
        }
        setHistoryLoading(false);
        setRecentDirectories(message.directories);
        break;
      }

      case 'kill_session_response': {
        // Resolve against the session we actually asked to stop (not the open
        // chat) and cancel its no-reply timeout.
        const pending = pendingKillsRef.current.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timeoutId);
          pendingKillsRef.current.delete(message.requestId);
        }
        const killedSessionId = pending?.sessionId ?? activeSessionIdRef.current ?? ('' as UUID);
        if (message.success) {
          // Session torn down: drop any resync stash + timers for it rather
          // than let a pending flush re-insert messages into a dead session's
          // slice later (#687 review finding 3).
          if (killedSessionId) {
            discardResyncStash(killedSessionId);
            setCodexNotices((prev) => evictCodexNoticesForSessions(prev, new Set([killedSessionId])));
          }
          // Session torn down; refresh the list so the dead session drops off.
          const reqList = requestSessionListRef.current;
          if (reqList) {
            const conns = connectionsRef.current.filter((c) => c.status === 'connected');
            for (const conn of conns) {
              reqList(conn.connectionId, conns.length === 1);
            }
          }
        } else {
          console.error(`Session kill failed: ${message.error}`);
          const errorMsg: UIMessage = {
            id: generateId(),
            sessionId: killedSessionId,
            connectionId: '' as ConnectionId,
            sender: 'system',
            content: `Failed to exit session: ${message.error || 'unknown error'}`,
            timestamp: new Date().toISOString(),
            state: 'delivered',
            isEditing: false,
          };
          setMessages((prev) => [...prev, errorMsg]);
        }
        break;
      }

      case 'bullet_expand_response': {
        const { bulletId, fullContent } = message;
        setMessages((prev) =>
          prev.map((msg) => {
            if (!msg.bullets) return msg;
            const bulletIndex = msg.bullets.findIndex((b) => b.bulletId === bulletId);
            if (bulletIndex < 0) return msg;

            const updatedBullets = msg.bullets.map((b) =>
              b.bulletId === bulletId
                ? { ...b, fullContent, content: fullContent, isExpanding: false }
                : b,
            );
            return { ...msg, bullets: updatedBullets };
          }),
        );
        break;
      }

      case 'transcript_load_complete': {
        // Mark session as done loading
        setSessions((prev) =>
          prev.map((s) => (s.id === message.sessionId ? { ...s, isLoadingTranscript: false } : s)),
        );
        // Explicit "reload finished" signal (the one-shot transcript_load_request
        // path): flush any stashed survivors now rather than waiting out the
        // debounce (#687).
        if (resyncSurvivorsRef.current.has(message.sessionId as UUID)) {
          flushResyncSurvivors(message.sessionId as UUID);
        }
        break;
      }

      case 'create_session_response': {
        const pendingCreate = consumePendingCreateRequest(
          pendingCreateRequestsRef.current,
          message.requestId,
          connectionId,
        );
        pendingCreateRequestsRef.current = pendingCreate.store;
        if (pendingCreate.matched) {
          dispatchProfileSheet({
            type: 'create-response',
            requestId: message.requestId,
            success: message.success,
            error: message.error,
            code: message.code,
          });
        }
        if (message.success && message.sessionId) {
          if (
            pendingCreate.matched &&
            typeof message.notice === 'string' &&
            message.notice.trim().length > 0
          ) {
            const targetConnectionId = resolveCreateNoticeConnectionId(
              connectionId,
              directConnectionUrlRef.current?.(connectionId),
              message.port,
            );
            const createdSessionId = message.sessionId;
            const createNotice = message.notice;
            setCodexNotices((prev) =>
              recordCodexCreateNotice(prev, targetConnectionId, createdSessionId, createNotice),
            );
          }
          // New session created; it will appear via hello_ack. Refresh session list.
          const reqList = requestSessionListRef.current;
          if (reqList) {
            const conns = connectionsRef.current.filter((c) => c.status === 'connected');
            for (const conn of conns) {
              reqList(conn.connectionId, conns.length === 1);
            }
          }
        } else if (!(pendingCreate.matched && message.code === 'CHOICE_UNAVAILABLE')) {
          console.error(`Session creation failed: ${message.error}`);
          const errorMsg: UIMessage = {
            id: generateId(),
            sessionId: activeSessionIdRef.current ?? ('' as UUID),
            connectionId: '' as ConnectionId,
            sender: 'system',
            content: `Failed to create session: ${message.error || 'unknown error'}`,
            timestamp: new Date().toISOString(),
            state: 'delivered',
            isEditing: false,
          };
          setMessages((prev) => [...prev, errorMsg]);
        }
        break;
      }

      case 'resume_session_response': {
        const targetSessionId = resumingSessionRef.current;
        setResumingSession(null);
        const outcome = resumeOutcome(message);
        if (outcome.kind === 'open') {
          setActiveSessionId(outcome.sessionId as UUID);
        } else if (outcome.kind === 'follow') {
          // A hub started a child daemon on another port (#1129). The session is not in our list
          // and no connection owns it yet, so opening its id now would point the chat at nothing:
          // refresh the list (its `daemonPorts` make us connect to the child, as for a created
          // session) and open the session when that connection says hello, if the person is still
          // where they were when they tapped Resume.
          const pending = startFollow(
            outcome.sessionId,
            resumeAskedFromRef.current,
            Date.now(),
          );
          // The child may already have said hello, if this client was connected to it.
          const here = sessionsRef.current.some(
            (s) => s.id === outcome.sessionId && s.connectionStatus === 'connected',
          );
          const landing = here
            ? followLanding(pending, outcome.sessionId, activeSessionIdRef.current, Date.now())
            : null;
          if (landing !== null) {
            setActiveSessionId(landing as UUID);
          } else {
            pendingFollowRef.current = pending;
            const reqList = requestSessionListRef.current;
            if (reqList) {
              const conns = connectionsRef.current.filter((c) => c.status === 'connected');
              for (const conn of conns) {
                reqList(conn.connectionId, conns.length === 1);
              }
            }
            // A child this client cannot reach (an SSH tunnel that forwards only the hub's port)
            // never says hello: say so when the window ends instead of leaving the person waiting.
            const expiredSessionId = (targetSessionId ?? activeSessionIdRef.current ?? '') as UUID;
            setTimeout(() => {
              if (pendingFollowRef.current !== pending) return;
              pendingFollowRef.current = null;
              setMessages((prev) => [
                ...prev,
                {
                  id: generateId(),
                  sessionId: expiredSessionId,
                  sender: 'system',
                  content:
                    'The resumed session did not appear. It is running on the host; refresh the list, or reconnect if it is on a port this device cannot reach.',
                  timestamp: new Date().toISOString(),
                  state: 'delivered',
                  isEditing: false,
                } satisfies UIMessage,
              ]);
            }, FOLLOW_WINDOW_MS);
          }
        } else {
          console.error(`Failed to resume session: ${outcome.error}`);
          // Use the target session ID so the error appears in the right session's chat
          const errorSessionId = (targetSessionId ?? activeSessionIdRef.current ?? '') as UUID;
          const errorMsg: UIMessage = {
            id: generateId(),
            sessionId: errorSessionId,
            sender: 'system',
            content: `Failed to resume session: ${outcome.error}`,
            timestamp: new Date().toISOString(),
            state: 'delivered',
            isEditing: false,
          };
          setMessages((prev) => [...prev, errorMsg]);
        }
        break;
      }

      case 'detach_session_ack': {
        const detachedMsg: UIMessage = {
          id: generateId(),
          sessionId: message.sessionId,
          sender: 'system',
          content: message.success
            ? 'Session detached. Use "remi attach" or reconnect to resume.'
            : `Failed to detach session: ${message.error ?? 'unknown error'}`,
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, detachedMsg]);
        // On successful detach, clear active session so the UI reflects
        // the detached view. The connection manager invalidates receiver context;
        // the daemon may keep this WebSocket open.
        if (message.success) {
          setActiveSessionId(null);
        }
        break;
      }

      case 'hub_status':
        // Hub connection/session census (#650): consumed by the macOS
        // menu-bar app for its icon state. The web UI has no use for it yet
        // (a "N clients" affordance is a possible follow-up); the explicit
        // case keeps it out of the unhandled-type debug log.
        break;

      case 'daemon_update_available': {
        // Daemon binary updated on disk but the running wrapper still hosts
        // the user's PTY. Surface a system message in every active session so
        // they can restart at a safe checkpoint. Issue #287.
        // Read sessions from the ref (kept in sync below) instead of inside a
        // setState updater — StrictMode runs updaters twice in dev, so nesting
        // setMessages inside setSessions would queue duplicate banners.
        const currentSessions = sessionsRef.current;
        if (currentSessions.length === 0) break;
        const banner =
          `Daemon binary updated on disk (running ${message.currentVersion}). ` +
          `Detach and restart the session to pick up the new version.`;
        const banners = currentSessions.map((s) => ({
          id: generateId(),
          sessionId: s.id,
          connectionId,
          sender: 'system' as const,
          content: banner,
          timestamp: message.timestamp,
          state: 'delivered' as const,
          isEditing: false,
        }));
        setMessages((m) => [...m, ...banners]);
        break;
      }

      case 'error': {
        const requestId = message.details?.['requestId'];
        if (typeof requestId === 'string') {
          const pendingCreate = consumePendingCreateRequest(
            pendingCreateRequestsRef.current,
            requestId,
            connectionId,
          );
          pendingCreateRequestsRef.current = pendingCreate.store;
          const formError = dispatchProfileSheet({
            type: 'request-error',
            connectionId,
            requestId,
            message: message.message,
          });
          const choiceError = choicesRequestsRef.current.get(requestId) === connectionId;
          if (choiceError) choicesRequestsRef.current.delete(requestId);
          if (formError || pendingCreate.matched || choiceError) break;
          if (message.code === 'AUTH_REQUIRED' || message.code === 'PROFILE_UNAVAILABLE') {
            usageRef.current?.refuse(connectionId, requestId, message.code);
          }
          if (
            profileStatusRef.current?.refuse(
              connectionId,
              requestId,
              message.message,
            )
          ) {
            break;
          }
        }
        const errorText = formatDaemonErrorText(message);
        // Suppress auth errors (handled by the connection manager)
        if (errorText.includes('Authentication required') || errorText.includes('AUTH_REQUIRED')) {
          console.debug('[App] Auth error suppressed:', errorText);
          break;
        }
        // STALE_BINDING (#430): the user typed against an old Claude
        // session and the daemon refused. Update our cached binding
        // from the error's details so the next answer routes correctly.
        // The shape mirrors the daemon-side createError call in
        // packages/daemon/src/cli/handlers/input-events.ts:guardBinding;
        // update both ends together if the field names change.
        const errorCode = (message as { code?: string }).code;
        // #627: a daemon older than #1127 could not auto-answer a structured
        // AskUserQuestion (review mismatch / timeout / unexpected variant).
        // Flip the card to the "needs you" state so the user can Cancel or
        // answer in the terminal — the prompt is intentionally left up (never
        // a wrong auto-submit). A current daemon answers through the held
        // hook and never sends this.
        if (errorCode === 'AUQ_AUTOANSWER_FAILED') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const failedQid = asNonEmptyString(details?.['questionId']);
          if (failedQid) {
            const prev = questionsRef.current;
            let changed = false;
            let failedSessionId: string | undefined;
            const next = new Map(prev);
            for (const [k, q] of prev) {
              if (q.id === failedQid) {
                next.set(k, { ...q, submitting: false, autoAnswerFailed: true });
                failedSessionId = q.sessionId;
                changed = true;
              }
            }
            if (changed) {
              if (failedSessionId) {
                commitQuestionsIfChanged(next, failedSessionId);
              } else {
                questionsRef.current = next;
                setQuestions(next);
              }
            }
          }
          break;
        }
        // NOT_FOUND with a current-session redirect (#499): the requested
        // session is stale (the daemon restarted or rotated past it). The
        // daemon's error carries no id for which request this was, so it
        // cannot be correlated to a specific in-flight load (#688) -- only
        // auto-follow when nothing is currently selected (matches the
        // fresh-connect gate above); otherwise this would risk silently
        // swapping whatever live session the user is looking at for the
        // daemon's current one. The upsert below still makes the daemon's
        // current session visible/tappable in the list either way.
        if (errorCode === 'NOT_FOUND') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const currentSessionId = asNonEmptyString(details?.['currentSessionId']) as
            | UUID
            | undefined;
          if (currentSessionId) {
            const currentClaudeSessionId = asNonEmptyString(details?.['currentClaudeSessionId']);
            const currentTranscriptPath = asNonEmptyString(details?.['currentTranscriptPath']);
            const claudePatch = currentClaudeSessionId
              ? { claudeSessionId: currentClaudeSessionId as UUID }
              : {};
            const transcriptPatch = currentTranscriptPath
              ? { transcriptPath: currentTranscriptPath }
              : {};
            // Upsert: patch the binding if the session is already listed, else
            // add a placeholder row (the NOT_FOUND can race ahead of the
            // hello_ack that adds it) so setActiveSessionId has something to
            // render instead of a blank screen (#499 review).
            setSessions((prev) => {
              if (prev.some((s) => s.id === currentSessionId && s.connectionId === connectionId)) {
                return prev.map((s) =>
                  s.id === currentSessionId && s.connectionId === connectionId
                    ? { ...s, ...claudePatch, ...transcriptPatch }
                    : s,
                );
              }
              return [
                ...prev,
                {
                  id: currentSessionId,
                  name: 'Claude Code Session',
                  createdAt: new Date().toISOString(),
                  lastActiveAt: new Date().toISOString(),
                  status: 'idle',
                  connectionStatus: 'connected',
                  connectionId,
                  unreadCount: 0,
                  preview: 'Connected',
                  ...claudePatch,
                  ...transcriptPatch,
                } satisfies UISession,
              ];
            });
            // Do NOT clearSessionForRebind here -- that would wipe the current
            // session's already-rendered messages. ensureTranscriptLoaded gates
            // on the loaded marker, so it fetches only if not already loaded
            // (no wipe, no duplicate append) (#499 review).
            //
            // Refresh and navigate are separate concerns (#688 review): the
            // refresh must happen whenever currentSessionId is present --
            // including when it's already the active session (e.g. a
            // bindingRotated hello_ack cleared its loaded marker without a
            // re-fetch) -- while navigation is gated on autoSelectIfNone so a
            // stale/racy redirect never steals focus from a different
            // explicit selection.
            ensureTranscriptLoaded(connectionId, currentSessionId);
            const nextActive = autoSelectIfNone(activeSessionIdRef.current, currentSessionId);
            if (nextActive !== activeSessionIdRef.current) {
              setActiveSessionId(nextActive);
              console.warn(
                '[App] Stale transcript request; following daemon to current session',
                currentSessionId,
              );
            } else {
              console.warn(
                '[App] Stale transcript request; daemon current session available but not followed (active selection present)',
                currentSessionId,
              );
            }
            break;
          }
        }
        // #1488: the text may have landed before a queued submission was stopped.
        // Remove automatic retries and keep this result even if its receipt ACK is late.
        const partialMessageId = partialInputMessageId(message);
        if (partialMessageId) {
          pendingSendsRef.current = rejectSend(pendingSendsRef.current, partialMessageId);
          setMessages((prev) => {
            const matched = prev.some((m) => m.id === partialMessageId && m.sender === 'user' && m.connectionId === connectionId);
            if (matched) return prev.map((m) => m.id === partialMessageId && m.connectionId === connectionId ? markPartialInput(m) : m);
            // Rotation can remove the optimistic row before this refusal arrives.
            // Keep an independent notice in the error's session instead of hiding it.
            const refusedSession = asNonEmptyString(message.details?.['sessionId']) as UUID | undefined;
            if (!refusedSession) return prev;
            return [...prev, {
              id: message.id,
              sessionId: refusedSession,
              connectionId,
              sender: 'system' as const,
              content: errorText,
              timestamp: message.timestamp,
              state: 'delivered' as const,
              isEditing: false,
              inputMayBePartial: true,
            }];
          });
          break;
        }
        const refusedMessageId = refusedInputMessageId(message);
        if (refusedMessageId) {
          pendingSendsRef.current = rejectSend(pendingSendsRef.current, refusedMessageId);
          setMessages((prev) => prev.map((m) =>
            m.id === refusedMessageId && m.sender === 'user' && m.connectionId === connectionId
              ? { ...m, state: 'failed' as const } : m,
          ));
        }
        // NOT_ACTIVE_CONNECTION (#662/#663): this connection is read-only --
        // another client holds the session's exclusive write lock -- and the
        // input that triggered this error was never delivered to the PTY
        // (the daemon still sent an `ack` for it separately; `ack` only means
        // "the daemon received the frame", not "Claude saw it"). Refresh the
        // persistent read-only banner (ChatView) AND, since #681, the error
        // now carries the rejected input's own messageId -- flip that
        // specific bubble to 'failed' so the user can tell which queued-era
        // message(s) actually landed instead of relying on the banner alone.
        if (errorCode === 'NOT_ACTIVE_CONNECTION') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const queuedSessionId = asNonEmptyString(details?.['sessionId']);
          if (queuedSessionId) {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === queuedSessionId && s.connectionId === connectionId
                  ? { ...s, attachState: 'queued' }
                  : s,
              ),
            );
          }
          // The ack for this same input usually lands first (bubble already
          // at 'delivered') since the daemon acks unconditionally before the
          // async read-only check runs -- this rejection is authoritative
          // and must win over that.
          const rejectedMessageId = asNonEmptyString(details?.['messageId']);
          if (rejectedMessageId) {
            pendingSendsRef.current = rejectSend(pendingSendsRef.current, rejectedMessageId);
            setMessages((prev) =>
              prev.map((m) => (m.id === rejectedMessageId ? { ...m, state: 'failed' as const } : m)),
            );
          }
          console.warn(
            '[App] NOT_ACTIVE_CONNECTION: input not delivered, session is read-only',
            queuedSessionId,
            rejectedMessageId,
          );
          break;
        }
        // SESSION_NOT_FOUND carrying details.messageId (#795): a current
        // daemon no longer queues (there is no more exclusive lock), so this
        // replaces NOT_ACTIVE_CONNECTION as the rejection for "this
        // connection isn't attached to the session" -- e.g. it explicitly
        // detached, or a query-mode connection tried to send input. Same
        // immediate bubble-flip as above (#681) so the sender isn't stuck at
        // 'delivered' until the 5s ack-timeout sweep, but WITHOUT the
        // queued-banner side effect: a new daemon never queues, so there is
        // no read-only state to refresh. SESSION_NOT_FOUND without a
        // messageId (session genuinely missing, resume mismatch, etc.) falls
        // through to the generic error-message handling below, unchanged.
        if (errorCode === 'SESSION_NOT_FOUND') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const rejectedMessageId = asNonEmptyString(details?.['messageId']);
          if (rejectedMessageId) {
            // The ack for this same input usually lands first (bubble already
            // at 'delivered') since the daemon acks unconditionally before
            // this check runs -- this rejection is authoritative and must
            // win over that.
            pendingSendsRef.current = rejectSend(pendingSendsRef.current, rejectedMessageId);
            setMessages((prev) =>
              prev.map((m) => (m.id === rejectedMessageId ? { ...m, state: 'failed' as const } : m)),
            );
            console.warn(
              '[App] SESSION_NOT_FOUND: input not delivered (connection not attached)',
              rejectedMessageId,
            );
            break;
          }
        }
        // PROMPT_WAITING (#1140): Claude is showing a numbered menu, so the
        // daemon typed nothing (text typed into it would confirm the
        // highlighted option). The daemon acked the input before deciding, so
        // flip that one bubble to 'failed' like SESSION_NOT_FOUND above, then
        // fall through so the daemon's message ("Claude is waiting on a
        // prompt. Answer it from its card ...") shows in the chat.
        const promptWaitingRefusedId = promptWaitingRefusedMessageId(
          message as { code?: string; details?: Record<string, unknown> },
        );
        if (promptWaitingRefusedId) {
          pendingSendsRef.current = rejectSend(pendingSendsRef.current, promptWaitingRefusedId);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === promptWaitingRefusedId ? { ...m, state: 'failed' as const } : m,
            ),
          );
          console.warn('[App] PROMPT_WAITING: input not typed, a prompt menu is on screen');
        }
        if (errorCode === 'STALE_BINDING') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const refusedSessionId = asNonEmptyString(details?.['sessionId']) as UUID | undefined;
          const newBound = asNonEmptyString(details?.['boundClaudeSessionId']);
          if (refusedSessionId && newBound) {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === refusedSessionId && s.connectionId === connectionId
                  ? { ...s, claudeSessionId: newBound as UUID }
                  : s,
              ),
            );
            // Un-answer the optimistically-collapsed question so the
            // user can retry against the new binding (#434 review).
            // Without this the QuestionCard stays collapsed showing
            // the rejected answer and the user has no retry path.
            const prev = questionsRef.current;
            let changed = false;
            const next = new Map(prev);
            for (const [key, q] of prev) {
              if (q.sessionId === refusedSessionId && q.answeredWith !== undefined) {
                const restored = { ...q };
                delete (restored as { answeredWith?: string }).answeredWith;
                next.set(key, restored);
                changed = true;
              }
            }
            if (changed) {
              commitQuestionsIfChanged(next, refusedSessionId);
            }
          }
          console.warn(
            '[App] STALE_BINDING: server-side binding rotated; re-keying. Detail:',
            details,
          );
          // Fall through so the user sees the error in chat.
        }
        // STALE_ANSWER (#798 part 3): the daemon already rejected the answer
        // (input-events.ts) because the question is no longer pending, and it
        // attaches the full live-question-id set it rejected against --
        // reconcile through the same pruning path as a `question_snapshot`
        // broadcast so any other phantom card for this session (not just the
        // one this answer targeted) clears too. Falls through unchanged so the
        // user still sees the rejection in chat.
        if (errorCode === 'STALE_ANSWER') {
          const details = (message as { details?: Record<string, unknown> }).details;
          const staleSessionId = asNonEmptyString(details?.['sessionId']);
          const staleQuestionId = asNonEmptyString(details?.['questionId']);
          const pendingQuestionIds = asStringArray(details?.['pendingQuestionIds']);
          // The named question is precisely the one the user just answered,
          // so its card is very likely `submitting: true` -- which
          // pruneQuestionsNotLive deliberately PROTECTS from the
          // reconciliation below (#652/#653). /clear, /resume, and a
          // MAX_PENDING_QUESTIONS eviction all reach STALE_ANSWER without ever
          // firing question_resolved for the dead id, and AUQ_AUTOANSWER_FAILED
          // (above) only clears `submitting` for a different failure path --
          // so without this, the card this error names would stick at
          // "Answering..." forever (#800 review). Force-remove it outright by
          // id first, mirroring resolveQuestionCard's submitting-card branch
          // for question_resolved: no trace, no protection.
          if (staleSessionId && staleQuestionId && !getSessionQuestions(questionsRef.current, staleSessionId)
            .some(question => question.id === staleQuestionId && question.awaitingRelayOutcome)) {
            commitQuestionsIfChanged(
              removeQuestionById(questionsRef.current, staleSessionId, staleQuestionId),
              staleSessionId,
            );
          }
          // #1126: no questionId means the card stayed live (a held card
          // refused an answer it does not offer): un-answer the card this
          // client last answered in that session, so the hold keeps a card
          // instead of the post-answer timer removing it.
          if (staleSessionId && !staleQuestionId && pendingQuestionIds) {
            commitQuestionsIfChanged(
              restoreRefusedAnswer(
                questionsRef.current,
                staleSessionId,
                lastAnsweredIdRef.current.get(staleSessionId),
                pendingQuestionIds,
              ),
              staleSessionId,
            );
          }
          if (staleSessionId && pendingQuestionIds) {
            reconcileLiveQuestions(staleSessionId, pendingQuestionIds);
          }
        }
        // Clear loading state for any session awaiting transcript load, and allow retry.
        // Older daemons omit sessionId from error details, so we clear all loading sessions
        // in addition to any named sessionId on transcript errors.
        const failedSessionId = failedTranscriptSessionId(message);
        if (failedSessionId) {
          loadedTranscriptsRef.current.delete(failedSessionId);
        }
        setSessions((prev) =>
          prev.map((s) => {
            if (s.isLoadingTranscript) {
              loadedTranscriptsRef.current.delete(s.id);
              return { ...s, isLoadingTranscript: false };
            }
            return s;
          }),
        );
        // Show non-auth errors to the user as system messages
        const targetSession = activeSessionIdRef.current;
        if (!targetSession) {
          console.error('[App] Daemon error with no active session:', errorText);
          break;
        }
        const errorMsg: UIMessage = {
          id: message.id ?? generateId(),
          sessionId: targetSession,
          connectionId: connectionId,
          sender: 'system',
          content: errorText,
          timestamp: message.timestamp ?? new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, errorMsg]);
        break;
      }

      // #663: only `user_input` sends are tracked in pendingSendsRef (see
      // handleSend), so an ack for anything else (hello, answer, ...) simply
      // finds no match and no-ops here -- expected, not an error.
      case 'ack': {
        const { pending, matched } = acknowledgeSend(pendingSendsRef.current, message.ack.messageId);
        pendingSendsRef.current = pending;
        if (matched) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === message.ack.messageId && m.sender === 'user'
                ? markInputReceipt(m)
                : m,
            ),
          );
        }
        // #690: resolves handleDisconnect's await on the unregister_device_token
        // ack, if one is pending for this id. No-op otherwise (see ack-waiter.ts).
        resolveAckWaiter(ackWaitersRef.current, message.ack.messageId);
        break;
      }

      case 'remi_status':
        // #754: terminal status-bar snapshot; the web app renders session
        // state from session_update/transcript flows instead. Explicitly
        // ignored so the debounced broadcast doesn't spam the debug log.
        break;

      // c2d per MESSAGE_DIRECTION (packages/shared/src/protocol.ts): this
      // client SENDS every one of these to the daemon; the daemon never
      // sends one back to a client, so handleMessage should never actually
      // observe one arriving here. Grouped as one explicit no-op rather than
      // omitted -- if a future/older daemon ever echoes one, it is silently
      // dropped instead of console.debug-spamming, and the #897 exhaustiveness
      // sweep records that this was decided, not forgotten.
      case 'relay_devices_request':
      case 'relay_device_revoke_request':
      case 'hello':
      case 'user_input':
      case 'answer':
      case 'native_answer':
      case 'bullet_expand_request':
      case 'session_list_request':
      case 'transcript_load_request':
      case 'create_session_request':
      case 'terminal_resize':
      case 'auth_response':
      case 'kill_session_request':
      case 'session_history_request':
      case 'resume_session_request':
      case 'detach_session':
      case 'register_device_token':
      case 'unregister_device_token':
        break;

      // Intercepted in useConnectionManager's createMessageHandler
      // (hooks/useConnectionManager.ts) before it ever calls this handler --
      // 'auth_challenge' drives handleAuthChallenge and 'auth_result' drives
      // handleAuthResult, both returning early. handleMessage never actually
      // observes either; the cases exist only so this switch stays exhaustive
      // against ProtocolMessageMap.
      case 'auth_challenge':
      case 'auth_result':
        break;

      // The insertion client action is a separate gate; its frames never become chat bubbles.
      case 'image_insert_request':
      case 'chat_submit_request':
      case 'chat_submit_result':
      case 'composer_submit_request':
      case 'composer_submit_result':
      case 'composer_clear_request':
      case 'composer_clear_result':
      case 'image_insert_result':
        break;

      // Direct tunnel frames are strictly decoded by WebSocketClient and owned by
      // their connection controllers; they never become chat bubbles.
      case 'session_terminal_open':
      case 'session_terminal_opened':
      case 'session_terminal_read':
      case 'session_terminal_snapshot':
      case 'session_terminal_unchanged':
      case 'session_terminal_close':
      case 'session_terminal_closed':
      case 'session_terminal_refused':
      case 'file_fetch_begin':
      case 'file_fetch_read':
      case 'file_fetch_complete':
      case 'file_fetch_cancel':
      case 'file_fetch_accepted':
      case 'file_fetch_chunk':
      case 'file_fetch_result':
      case 'file_fetch_cancel_result':
      case 'file_fetch_refused':
      case 'browser_link_receiver_request':
      case 'browser_link_receiver_result':
      case 'browser_link_receiver_ended':
      case 'browser_link_candidate':
      case 'image_upload_begin':
      case 'image_upload_chunk':
      case 'image_upload_complete':
      case 'image_upload_cancel':
      case 'image_upload_accepted':
      case 'image_upload_chunk_ack':
      case 'image_upload_result':
      case 'image_upload_cancel_result':
      case 'image_upload_refused':
        break;

      // R5 secure subscription responses are settled by RelayRequests in the
      // connection manager for SecurePushSubscriptions; nothing more to do here (#1200).
      case 'secure_push_register_request':
      case 'secure_push_register_response':
      case 'secure_push_unregister_request':
      case 'secure_push_unregister_response':
        break;

      // R4 encrypted outcomes are routed through the connection coordinator.
      // Its handlers are installed together with the relay channel below.
      case 'answer_result':
      case 'relay_devices_response':
      case 'relay_device_revoke_response':
        break;

      // #1818: a Claude session's prompt acceptance confirmation. Claude web bubbles
      // still read delivered on the daemon's receipt ack.
      case 'user_input_result':
        break;

      // #1751: session compaction wire messages (UI sheet ships separately in A4).
      case 'handoff_brief_request':
      case 'handoff_brief_result':
      case 'compact_request':
      case 'compact_result':
        break;

      // Mid-session model/effort update wire messages (results are intercepted in App.tsx before handleMessage).
      case 'session_controls_update_request':
      case 'session_controls_update_result':
        break;

      // M2: a delegated worker's parent and latch changed, or its delegation ended (both fields
      // absent). A take-over result that was in flight is now older than this state.
      case 'subagent_session_state': {
        subagentBoardRef.current.noteState(message.sessionId);
        setSessions((prev) => applySubagentSessionState(prev, message));
        break;
      }

      // Client to daemon only.
      case 'subagent_control_request':
        break;

      // M2: the outcome of this client's take-over or hand-back, on the socket that asked.
      case 'subagent_control_result': {
        const timer = subagentTimersRef.current.get(message.requestId);
        const settlement = subagentBoardRef.current.result(message, connectionId);
        if (settlement.kind !== 'ignore' && timer) {
          clearTimeout(timer);
          subagentTimersRef.current.delete(message.requestId);
        }
        settleSubagentControlRef.current(settlement);
        break;
      }

      // M2: a worker of a parent this client shows finished a turn or asks a permission. In-app
      // only; a repeated eventId shows once.
      case 'subagent_attention': {
        const parentShown = sessionsRef.current.some(
          (s) => s.id === message.parentSessionId && !s.isSubagent,
        );
        if (subagentBoardRef.current.attend(message, parentShown)) subagentBoardChanged();
        break;
      }

      // Keep-alive, both directions. lib/websocket-client.ts's own
      // `handleMessage` already auto-replies pong to an inbound ping before
      // forwarding it up, and both ping and pong double as proof-of-life for
      // its heartbeat monitor regardless of what happens here -- no
      // application-level handling is needed in the app layer.
      case 'ping':
      case 'pong':
        break;

      // d2c per MESSAGE_DIRECTION, but createAgentOutput (protocol.ts) has no
      // live caller on the WebSocket/relay path today: AdapterRegistry.
      // sendMessage, the only thing that would invoke
      // WebSocketAdapter.sendMessage, is never
      // called anywhere in packages/daemon/src (verified by grep) outside
      // TelegramAdapter's unrelated same-named internal helper. Chat delivery
      // to the web client goes through structured_agent_output and
      // transcript_content instead. Kept as an explicit no-op rather than
      // removed from the union, in case an older daemon or a future adapter
      // starts sending it.
      case 'agent_output':
        break;

      // createEdit (protocol.ts) has zero callers anywhere in this repo --
      // fully dead on the wire today. Explicit no-op rather than removed
      // from the union.
      case 'edit':
        break;

      // Live d2c: packages/daemon/src/cli/handlers/pty-message-fanout.ts
      // sends this to every ATTACHED connection for a session, not just
      // CLI-attach-mode clients, so the web client does receive it. The web
      // UI renders from structured_agent_output/transcript_content instead
      // of raw terminal bytes, so this is intentionally ignored here (the
      // CLI attach client's raw-terminal case is the real consumer).
      case 'raw_pty_output':
        break;

      // #1236 phase C: the native new-session sheet asks for the hub's recent repositories; the
      // web client has no such sheet yet, so it neither sends the request nor reads the answer.
      case 'recent_repositories_request':
      case 'recent_repositories_response':
        break;

      case 'profile_usage_request':
      case 'profile_usage_refresh_request':
        break;
      case 'profile_usage_response':
      case 'profile_usage_update':
        usageRef.current?.receive(connectionId, message);
        break;
      // #1805: hub settings are served to the native Mac app; the web client has no settings
      // page yet (MHW), so it neither sends the requests nor reads the answers.
      case 'config_read_request':
      case 'config_read_response':
      case 'config_write_request':
      case 'config_write_response':
        break;
      case 'session_choices_request':
        break;

      case 'session_choices_response': {
        const composer = composerChoicesRef.current.get(message.requestId);
        if (composer?.connectionId === connectionId) {
          composerChoicesRef.current.delete(message.requestId);
          composer.receive(message);
          break;
        }
        if (choicesRequestsRef.current.get(message.requestId) === connectionId) {
          choicesRequestsRef.current.delete(message.requestId);
        }
        dispatchProfileSheet({
          type: 'choices-response',
          connectionId,
          response: message,
          receivedAt: performance.now(),
        });
        break;
      }

      case 'session_profiles_request':
      case 'profile_status_request':
      case 'profile_check_request':
      case 'profile_settings_request':
      case 'profile_guide_request':
        break;

      case 'profile_status_response':
        profileStatusRef.current?.receiveStatus(connectionId, message);
        break;

      case 'profile_settings_response':
        profileStatusRef.current?.receiveSettings(connectionId, message);
        break;

      case 'profile_guide_response':
        profileStatusRef.current?.receiveGuide(connectionId, message);
        break;

      case 'session_profiles_response': {
        profileStatusRef.current?.receiveFallbackProfiles(connectionId, message);
        const profileSources = updateProfileSharingSources(
          profileSharingRef.current.get(connectionId) ?? EMPTY_PROFILE_SHARING_SOURCES,
          { type: 'lookup', response: message },
        );
        profileSharingRef.current.set(connectionId, profileSources);
        const sessionProfilesEnabled = profileCapabilitiesRef.current.get(connectionId) ?? false;
        const profileDisplay = deriveProfileDisplay(sessionProfilesEnabled, profileSources);
        setSessions((prev) =>
          prev.map((session) =>
            session.connectionId === connectionId
              ? { ...session, profileDisplay }
              : session,
          ),
        );
        dispatchProfileSheet({ type: 'lookup-response', connectionId, response: message });
        break;
      }

      // #1679: paired native clients bootstrap notification-only enrollment.
      // Web secure subscriptions continue to use their existing encrypted path.
      case 'notification_host_request':
      case 'notification_host_response':
        break;

      default:
        assertNever(message);
    }
  }, []);

  return handleMessage;
}

export function useSubagentBoard({
  board,
  manager,
  session,
  protocol,
}: {
  board: Pick<
    ReturnType<typeof useSubagentBoardState>,
    'subagentBoardRef' | 'settleSubagentControlRef' | 'subagentBoardChanged' | 'subagentTimersRef'
  >;
  manager: Pick<UseConnectionManagerReturn, 'connections' | 'sendMessage'>;
  session: Pick<ReturnType<typeof useSessionState>, 'activeSessionId'>;
  protocol: Pick<ReturnType<typeof useProtocolRefs>, 'connectionsRef'>;
}) {
  const { subagentBoardRef, settleSubagentControlRef, subagentBoardChanged, subagentTimersRef } =
    board;
  const { connections, sendMessage: cmSendMessage } = manager;
  const { activeSessionId } = session;
  const { connectionsRef } = protocol;

  // M2: a take-over whose socket closed or was replaced (a genuine reconnect, not another
  // hello_ack on the same socket) is settled as lost: a fresh read when it is back, no retry.
  useEffect(() => {
    for (const settlement of subagentBoardRef.current.reconcileSockets(connections)) {
      settleSubagentControlRef.current(settlement);
    }
  }, [connections]);

  // M2: opening a parent or one of its workers clears the parent's attention indication.
  useEffect(() => {
    if (activeSessionId === null) return;
    subagentBoardRef.current.opened(activeSessionId);
    subagentBoardChanged();
  }, [activeSessionId, subagentBoardChanged]);

  /** Send Take over / Hand back on the connection attached to the worker; one at a time. */
  const handleSubagentControl = useCallback(
    (session: UISession, action: SubagentControlAction) => {
      const board = subagentBoardRef.current;
      const view = subagentControlView(
        session,
        connectionsRef.current,
        board.isPending(session.id),
      );
      if (view.kind !== 'ready' || view.pending || view.action !== action) return;
      const request = createSubagentControlRequest(session.id, action);
      if (!cmSendMessage(view.connectionId, request)) {
        board.unsent(session.id);
        subagentBoardChanged();
        return;
      }
      if (!board.begin(request.id, session.id, view.connectionId, action, view.socket)) return;
      subagentTimersRef.current.set(
        request.id,
        setTimeout(() => {
          subagentTimersRef.current.delete(request.id);
          settleSubagentControlRef.current(subagentBoardRef.current.timeout(request.id));
        }, SUBAGENT_CONTROL_TIMEOUT_MS),
      );
      subagentBoardChanged();
    },
    [cmSendMessage, subagentBoardChanged],
  );
  const boardView = sessionListBoard(subagentBoardRef.current, connections, handleSubagentControl);

  return { boardView, handleSubagentControl };
}
