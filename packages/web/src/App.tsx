/**
 * Remi App - Claude Code Session Monitor
 *
 * Main application component wired to real daemon data.
 */

import { ChatView } from '@/components/chat';
import { chatReconnectAvailable, chatUnavailableReason } from '@/components/chat/ChatView';
import { AppLayout } from '@/components/layout';
import { ConnectModal, NewSessionModal, SessionList } from '@/components/session';
import { SettingsPanel } from '@/components/settings';
import { parseConnectionId, useConnectionManager } from '@/hooks';
import { type AckWaiters, awaitAck, resolveAckWaiter } from '@/lib/ack-waiter';
import { probeAuthInfo } from '@/lib/auth-probe';
import { deriveConnectionBannerError } from '@/lib/connection-banner';
import { childDaemonUrl, dedupeConnectionUrls } from '@/lib/connection-id';
import { nativeHubUrlToConnect } from '@/lib/native-host';
import { RelayDevicesPanel } from '@/components/session/RelayDevicesPanel';
import { forgetRelayPin, loadRelayPins } from '@/lib/relay-pins';
import { forgetNativeRelayPin, loadNativeRelayPins } from '@/lib/native-push-trust';
import {
  enableNativeSecurePush,
  prepareNativePushRegistration,
  validateNativePushRegistration,
} from '@/lib/native-push-registration';
import { SecurePushSubscriptions } from '@/lib/secure-push-subscriptions';
import {
  chatSubmissionLabel,
  projectCodexComposerReadiness,
} from '@/lib/structured-chat';
import { type CodexSendRefusal, beginCodexComposerSend } from '@/lib/codex-composer-send';
import {
  acpPendingFields,
  applyAcpResult,
  awaitingAcpSettlement,
  connectionListsAcceptance,
  noReceiptFor,
  receiptFor,
  refusalFor,
  sendsAsAcpChat,
  settleLostAcpSends,
} from '@/lib/acp-chat';
import type { RelayAnswerStatus } from '@/lib/relay-requests';
import { getIdentityRevision, hasIdentity, isIdentityEncrypted, loadIdentity, unlockStoredIdentity } from '@/lib/identity-client';
import {
  acknowledgeSend,
  EMPTY_PENDING_SENDS,
  type PendingSendMap,
  rejectSend,
  sweepTimeouts,
  trackSend,
} from '@/lib/message-ack-tracker';
import { mergeResyncSurvivors, selectResyncSurvivors } from '@/lib/message-resync';
import { clearNativeRoute, setNativeRoute, syncNativeIdentity } from '@/lib/native-bridge';
import { syncNativeStatusBarTheme } from '@/lib/native-theme';
import { setSoundEnabled } from '@/lib/notifications';
import { promptWaitingRefusedMessageId } from '@/lib/prompt-waiting';
import { markPartialInput, partialInputMessageId, refusedInputMessageId } from '@/lib/input-refusal';
import { helloUsageRegistration, legacyPushPreferences, pushPreferencesEqual, pushPreferencesFromSettings } from '@/lib/push-preferences';
import { ProfileUsageState, routeNotificationTap, usageConnectionLabel } from '@/lib/profile-usage';
import { ProfileStatusState, shouldTrackProfileStatusHello } from '@/lib/profile-status';
import { relayAnswerDirect } from '@/lib/push-answer-relay';
import {
  FOLLOW_WINDOW_MS,
  type PendingFollow,
  followLanding,
  resumeOutcome,
  startFollow,
} from '@/lib/resume-follow';
import { resolvePushAnswerTarget } from '@/lib/push-answer-resolver';
import {
  RESOLVED_TRACE_LINGER_MS,
  applyIncomingQuestion,
  clearMainQuestionOnStatus,
  clearSessionQuestions,
  getSessionQuestions,
  isQuestionPending,
  pruneQuestionsNotLive,
  questionKey,
  removeQuestionById,
  removeQuestionByKeyIfId,
  restoreRefusedAnswer,
  resolveQuestionCard,
} from '@/lib/question-collection';
import { dismissDeliveredNotification } from '@/lib/notifications';
import { mapQuestionToUIQuestion } from '@/lib/question-mapping';
import { applySessionRotation, bindingRotated } from '@/lib/session-binding';
import { shouldEvictCachedSession } from '@/lib/session-eviction';
import { autoSelectIfNone, evictIfActive, evictManyIfActive } from '@/lib/session-selection';
import { failedTranscriptSessionId, formatDaemonErrorText } from '@/lib/transcript-error';
import {
  type CodexNoticeStore,
  type PendingCreateRequestStore,
  clearTransientCodexNoticesOnBind,
  consumePendingCreateRequest,
  createEmptyCodexNoticeStore,
  createEmptyPendingCreateRequests,
  dismissCodexSessionNotice,
  dropPendingCreateRequestsForConnection,
  evictCodexNoticesForConnection,
  evictCodexNoticesForSessions,
  isKnownCodexSession,
  isKnownCodexSessionBound,
  recordCodexCreateNotice,
  recordCodexDaemonNotice,
  resolveCreateNoticeConnectionId,
  selectVisibleCodexNotice,
  trackPendingCreateRequest,
} from '@/lib/codex-startup-notice';
import { applyHelloAckSession, discoveredSessions, mergeSessionList } from '@/lib/session-list-state';
import {
  SUBAGENT_CONTROL_TIMEOUT_MS,
  SubagentBoard,
  type SubagentControlSettlement,
  applySubagentSessionState,
  delegationBadge,
  sessionListBoard,
  setWorkerHumanActive,
  subagentControlView,
} from '@/lib/subagent-board';
import {
  applyTranscriptContent,
  transcriptAttribution,
  transcriptHasContent,
  updateSessionActivity,
} from '@/lib/transcript-messages';
import { sendNewSessionRequest } from '@/lib/profile-requests';
import {
  EMPTY_PROFILE_SHARING_SOURCES,
  deriveProfileDisplay,
  removeProfileConnectionState,
  updateProfileSharingSources,
} from '@/lib/profile-sharing';
import {
  PROFILE_CONNECTION_CLOSED,
  PROFILE_LOOKUP_FAILURE,
  createInitialProfileSheetState,
  profileSheetReducer,
  runProfileCreateIfAllowed,
} from '@/lib/profile-sheet-state';
import type { ProfileSharingSources } from '@/lib/profile-sharing';
import { type ReplyContext, formatReplyMessage } from '@/lib/reply-format';
import { parseThemeSetting, resolveEffectiveTheme } from '@/lib/theme';
import type {
  AppSettings,
  ConnectionId,
  ConnectionState,
  UIMessage,
  UIQuestion,
  UISession,
} from '@/types';
import { DEFAULT_SETTINGS } from '@/types';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { ClientSigningIdentity, NativeSigningIdentity } from '@/lib/client-signer';
import { NativeIdentityPanel } from '@/components/settings/NativeIdentityPanel';
import { currentNativeIdentity, inspectNativeIdentity, unlockNativeIdentity, usesNativeIdentity } from '@/lib/native-identity';
import {
  type HarnessId,
  type SubagentControlAction,
  assertNever,
  createSubagentControlRequest,
  hubSupport,
  isHarnessId,
  isValidMessage,
} from '@remi/shared';
import type {
  ProtocolMessage,
  PushPreferences,
  RecentDirectory,
} from '@remi/shared/protocol.ts';
import {
  createAnswer,
  createDetachSession,
  createKillSessionRequest,
  createRegisterDeviceToken,
  createUnregisterDeviceToken,
  generateId,
} from '@remi/shared/protocol.ts';
import type { DiscoverableSession, UUID } from '@remi/shared/types.ts';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';

const LOCALSTORAGE_CONNECTIONS_KEY = 'remi-connections';
const LOCALSTORAGE_SESSION_KEY = 'remi-last-session';
const LOCALSTORAGE_SETTINGS_KEY = 'remi-settings';
// Maps sessionId -> daemon URL last seen serving that session. Read on
// cold-start push answers so multi-daemon users do not silently answer the
// wrong daemon. Issue #389 review.
const LOCALSTORAGE_SESSION_DAEMONS_KEY = 'remi-session-daemons';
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

/**
 * Narrow an unknown JSON value to a non-empty string. Used at the
 * boundary between wire data (Record<string, unknown>) and typed UI
 * state so a daemon that ever sends a malformed STALE_BINDING payload
 * cannot corrupt the cached binding.
 */
function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Validates an unknown JSON value as a string array (an empty array is a
 *  valid result -- e.g. `pendingQuestionIds` when a session has no pending
 *  questions left -- so this must not be confused with `asNonEmptyString`'s
 *  "absent" semantics). Returns undefined only when malformed. */
function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((item) => typeof item === 'string') ? v : undefined;
}

function rememberSessionDaemon(sessionId: string, url: string): void {
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SESSION_DAEMONS_KEY);
    const map = stored ? (JSON.parse(stored) as Record<string, string>) : {};
    if (map[sessionId] === url) return;
    map[sessionId] = url;
    localStorage.setItem(LOCALSTORAGE_SESSION_DAEMONS_KEY, JSON.stringify(map));
  } catch (err) {
    console.warn('[App] Failed to persist session-daemon map:', err);
  }
}

/**
 * Forget evicted phantom sessions in localStorage so they don't resurface on a
 * cold start (#577). Drops them from the session->daemon map and clears
 * remi-last-session if it points at one. Best-effort; storage errors are logged,
 * never thrown, so a quota/parse hiccup can't break the message handler.
 */
function forgetEvictedSessions(evictedIds: readonly string[]): void {
  if (evictedIds.length === 0) return;
  // Mirror eviction into native storage (#591 P2) so a stale daemon URL can't
  // misdirect a lock-screen answer for a session that no longer exists.
  // Fire-and-forget; no-op off-native, never throws.
  for (const id of evictedIds) void clearNativeRoute(id);
  const evicted = new Set(evictedIds);
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SESSION_DAEMONS_KEY);
    if (stored) {
      const map = JSON.parse(stored) as Record<string, string>;
      let changed = false;
      for (const id of evictedIds) {
        if (id in map) {
          delete map[id];
          changed = true;
        }
      }
      if (changed) localStorage.setItem(LOCALSTORAGE_SESSION_DAEMONS_KEY, JSON.stringify(map));
    }
    const last = localStorage.getItem(LOCALSTORAGE_SESSION_KEY);
    if (last && evicted.has(last)) localStorage.removeItem(LOCALSTORAGE_SESSION_KEY);
  } catch (err) {
    console.warn('[App] Failed to forget evicted sessions:', err);
  }
}

function loadSettings(): AppSettings {
  try {
    const stored = localStorage.getItem(LOCALSTORAGE_SETTINGS_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      // theme flows into resolveEffectiveTheme's AppSettings['theme'] param, so a
      // hand-edited/corrupted stored value must be rejected here rather than
      // trusted through (#778 review).
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        theme: parseThemeSetting(parsed?.theme) ?? DEFAULT_SETTINGS.theme,
      };
    }
  } catch (err) {
    console.warn('Failed to load settings, using defaults:', err);
  }
  return DEFAULT_SETTINGS;
}

function applyTheme(theme: AppSettings['theme']) {
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.setAttribute('data-theme', resolveEffectiveTheme(theme, prefersDark));
}

function App() {
  const [sessions, setSessions] = useState<UISession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<UUID | null>(null);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  // Keyed by `${sessionId}#${agentId}` so concurrent main + subagent prompts
  // coexist; see lib/question-collection (#437).
  const [questions, setQuestions] = useState<Map<string, UIQuestion>>(new Map());
  // Reply context per session: when set, the InputArea shows a quoted-message
  // banner and outgoing user input is wrapped in a markdown blockquote so
  // Claude Code receives the quoted context (#401).
  const [replyContexts, setReplyContexts] = useState<Map<UUID, ReplyContext>>(new Map());
  const [deviceConnectionId, setDeviceConnectionId] = useState<ConnectionId | null>(null);
  const [relayForgetError, setRelayForgetError] = useState<string | null>(null);
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [modalConnectionId, setModalConnectionId] = useState<ConnectionId | null>(null);
  const openConnectModal = useCallback(() => {
    setModalConnectionId(null);
    setShowConnectModal(true);
  }, []);
  // New-session sheet (#638): recent project directories from the daemon.
  const [profileSheetState, dispatchProfileSheet] = useReducer(
    profileSheetReducer,
    undefined,
    () => createInitialProfileSheetState(),
  );
  const [connectionHarnesses, setConnectionHarnesses] = useState<
    Readonly<Record<string, readonly HarnessId[]>>
  >({});
  const connectionProtocolVersionsRef = useRef<Map<ConnectionId, unknown>>(new Map());
  const [recentDirectories, setRecentDirectories] = useState<readonly RecentDirectory[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [resumingSession, setResumingSession] = useState<string | null>(null);
  const [sendRefusal, setSendRefusal] = useState<CodexSendRefusal | null>(null);
  const [codexNotices, setCodexNotices] = useState<CodexNoticeStore>(createEmptyCodexNoticeStore);
  const pendingCreateRequestsRef = useRef<PendingCreateRequestStore>(
    createEmptyPendingCreateRequests(),
  );
  const previousConnectionStatusesRef = useRef<Map<ConnectionId, ConnectionState['status']>>(
    new Map(),
  );
  const [showSettings, setShowSettings] = useState(false);
  const [usageRevision, setUsageRevision] = useState(0);
  const usageSendRef = useRef<(id: string, message: ProtocolMessage) => boolean>(() => false);
  const usageRef = useRef<ProfileUsageState | null>(null);
  if (!usageRef.current) usageRef.current = new ProfileUsageState(
    (id, message) => usageSendRef.current(id, message),
    () => setUsageRevision((revision) => revision + 1),
  );
  const [profileStatusRevision, setProfileStatusRevision] = useState(0);
  const profileStatusRef = useRef<ProfileStatusState | null>(null);
  if (!profileStatusRef.current) profileStatusRef.current = new ProfileStatusState(
    (id, message) => usageSendRef.current(id, message),
    () => setProfileStatusRevision((revision) => revision + 1),
  );
  const usageCapabilitiesRef = useRef(new Map<string, boolean>());
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [unlockedIdentity, setUnlockedIdentity] = useState<ClientSigningIdentity | null>(null);
  const [relayIdentityRevision, setRelayIdentityRevision] = useState(0);
  const restoredRelayIdentityRef = useRef<string | null>(null);

  const activeSessionIdRef = useRef<UUID | null>(null);
  const resumingSessionRef = useRef<string | null>(null);
  /** A resume through a hub started a child daemon on another port (#1129): the session to open
   *  when that connection says hello, if the person has not moved on. */
  const pendingFollowRef = useRef<PendingFollow | null>(null);
  /** The session the person was on when they tapped Resume: a follow lands only if they are still
   *  there. Captured at the tap, not at the answer, because a hub answers only once the child has
   *  registered, seconds later, and the person may have gone elsewhere meanwhile (#688). */
  const resumeAskedFromRef = useRef<UUID | null>(null);
  const loadedTranscriptsRef = useRef<Set<string>>(new Set());
  const messagesRef = useRef(messages);
  const questionsRef = useRef(questions);
  /** The card this client most recently answered, per session (#1126): a
   *  `STALE_ANSWER` naming no question restores only this one. */
  const lastAnsweredIdRef = useRef<Map<string, string>>(new Map());
  const getSessionIdRef = useRef<((connId: ConnectionId) => string | null) | null>(null);
  // Stable handle so handleMessage (empty deps) can re-fetch a transcript when
  // it follows the daemon to its current session (reconnect adopt + stale
  // redirect), without depending on requestTranscriptLoad's identity (#499).
  const requestTranscriptLoadRef = useRef<
    ((connId: ConnectionId, sessionId: string) => void) | null
  >(null);
  const sessionsRef = useRef<UISession[]>([]);
  const lastQuestionIdRef = useRef<string | null>(null);
  // Mirror replyContexts in a ref so handleSend can read the active
  // session's reply context without taking a dep on the whole Map (#402
  // review). Without this, every reply set/clear in any session would
  // re-create handleSend and bust InputArea memoization.
  const replyContextsRef = useRef<Map<UUID, ReplyContext>>(replyContexts);
  const requestSessionListRef = useRef<typeof requestSessionList | null>(null);
  const profileCapabilitiesRef = useRef<Map<ConnectionId, boolean>>(new Map());
  const profileSharingRef = useRef<Map<ConnectionId, ProfileSharingSources>>(new Map());
  const profileAckCarriesRef = useRef<Map<ConnectionId, boolean>>(new Map());
  const connectionModeRef = useRef<((id: ConnectionId) => 'direct' | 'relay' | null) | null>(null);
  const directConnectionUrlRef = useRef<((id: ConnectionId) => string | null) | null>(null);
  const connectionsRef = useRef<readonly ConnectionState[]>([]);
  // Outstanding user_input sends awaiting their `ack`, keyed by message id
  // (#663). Mutated by handleSend (track), the 'ack' case (acknowledge), and
  // the sweep effect below (retry/fail on timeout). A ref, not state --
  // updated every send/ack/tick and read by an interval, none of which
  // should trigger a re-render on their own.
  const pendingSendsRef = useRef<PendingSendMap>(EMPTY_PENDING_SENDS);
  /** The socket each ACP send went out on (A3b); its result can arrive only there. */
  const acpSentOnRef = useRef(new Map<string, object | null | undefined>());
  // Fallback timer so the new-session sheet leaves its loading state even if the
  // daemon never answers session_history_request (#638 review).
  const historyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // In-flight kill_session_request, keyed by requestId, so kill_session_response
  // (and a no-reply timeout) resolve against the session that was actually
  // stopped — not whatever session happens to be open in the chat (#637 review).
  const pendingKillsRef = useRef<
    Map<UUID, { sessionId: UUID; timeoutId: ReturnType<typeof setTimeout> }>
  >(new Map());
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

  useEffect(() => {
    applyTheme(settings.theme);
    void syncNativeStatusBarTheme();

    const fontSizeMap = { small: '14px', medium: '16px', large: '18px' } as const;
    document.documentElement.style.setProperty(
      '--font-size-base',
      fontSizeMap[settings.fontSize] ?? '16px',
    );

    setSoundEnabled(settings.sound);

    localStorage.setItem(LOCALSTORAGE_SETTINGS_KEY, JSON.stringify(settings));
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
      void syncNativeStatusBarTheme();
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, [settings.theme]);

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
  // Multi-daemon message handler. Empty deps intentional: state via functional updaters and refs.
  // `inReplay` (#798, mirrors the terminal client's #753 fix) is true only for
  // messages recursively dispatched from the `replay_batch` case below; every
  // external caller (the connection manager's onMessage) always passes a LIVE
  // message and relies on the default.
  const handleMessage = useCallback((connectionId: ConnectionId, message: ProtocolMessage, inReplay = false) => {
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
      setQuestions((prev) => clearSessionQuestions(prev, sid));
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
        // A relay child hello shares its hub's connection id and is not a new machine channel.
        if (shouldTrackProfileStatusHello(connectionModeRef.current?.(connectionId), message)) {
          connectionProtocolVersionsRef.current.set(connectionId, message.protocolVersion);
          const nextHarnesses = Array.isArray(message.harnesses)
            ? message.harnesses.filter((h): h is HarnessId => isHarnessId(h))
            : [];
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
        const relayConnection = connectionModeRef.current?.(connectionId) === 'relay';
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
        setSessions((prev) =>
          applyHelloAckSession(prev, {
            connectionId,
            sessionId,
            relayConnection,
            claudeSessionId: ackClaudeSessionId,
            transcriptPath: ackTranscriptPath,
            profileDisplay,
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
          // Store only the public daemon route for the native direct-answer
          // handler. Its signer uses the durable native identity (#1199).
          void setNativeRoute(sessionId, {
            wsUrl: conn.url,
            ...(ackClaudeSessionId !== undefined && { claudeSessionId: ackClaudeSessionId }),
          });
          void syncNativeIdentity();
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
            setQuestions((prev) => clearSessionQuestions(prev, oldActive));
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
        setMessages((prev) => applyTranscriptContent(prev, message, connectionId));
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
        setQuestions((prev) => clearMainQuestionOnStatus(prev, sessionData.id, sessionData.status));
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
        // replays indistinguishably from a pending one. Skip BEFORE touching
        // lastQuestionIdRef too: poisoning it with a replayed id would dedupe
        // away the daemon's live resend of the SAME id that immediately
        // follows the replay batch (pending-question-resend.ts), leaving no
        // card at all for a genuinely still-pending question.
        if (inReplay) break;
        const q = message.question;
        // Dedup: skip if we already have this question (can arrive from multiple connections or hook+PTY)
        if (q.id === lastQuestionIdRef.current) {
          break;
        }
        lastQuestionIdRef.current = q.id;

        // sessionId is mandatory on the wire now (#437); never fall back to
        // the active session (that cross-contaminated when another session or
        // agent had a prompt). Drop a malformed message rather than misroute.
        const questionSessionId = message.sessionId;
        if (!questionSessionId) {
          console.warn('[App] Dropping question with no sessionId');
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
        // overwrite the first regardless of richness. `inReplay` is always
        // false here (the case already broke above otherwise); threaded
        // through so applyIncomingQuestion stays self-contained (#798 part 1,
        // unit-tested in question-collection.test.ts).
        setQuestions((prev) => applyIncomingQuestion(prev, uiQuestion, inReplay));

        // Mark session as having a pending question
        setSessions((prev) =>
          prev.map((s) => (s.id === questionSessionId ? { ...s, questionPending: true } : s)),
        );

        // Push (APNS) is the notification channel — no local notification from WebSocket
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
            setQuestions((prev) =>
              removeQuestionById(prev, resolvedSessionId, resolvedQuestionId),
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
        // Map, filter, and sort DiscoverableSession[] to UISession[]
        const discovered = discoveredSessions(message.sessions, {
          connectionId,
          activeSessionId: activeSessionIdRef.current,
          helloAckSessionId,
          profileDisplay,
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
          mergeSessionList(prev, { connectionId, discovered, evicted: evictedSet, helloAckSessionId }),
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
              if (url) connectDirectRef.current(url);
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
        dispatchProfileSheet({
          type: 'create-response',
          requestId: message.requestId,
          success: message.success,
          error: message.error,
        });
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
        } else {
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
        if (typeof message.details?.['requestId'] === 'string') {
          if (message.code === 'AUTH_REQUIRED' || message.code === 'PROFILE_UNAVAILABLE') {
            usageRef.current?.refuse(connectionId, message.details['requestId'], message.code);
          }
          if (
            profileStatusRef.current?.refuse(
              connectionId,
              message.details['requestId'],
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
            setQuestions((prev) => {
              let changed = false;
              const next = new Map(prev);
              for (const [k, q] of prev) {
                if (q.id === failedQid) {
                  next.set(k, { ...q, submitting: false, autoAnswerFailed: true });
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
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
              ? refusalFor(m, errorText) : m,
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
            setQuestions((prev) => {
              // Un-answer any optimistically-collapsed question for the refused
              // session (across agents) so the user can retry (#434 review).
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
              return changed ? next : prev;
            });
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
          // An ACP send's ack is receipt only; it stays pending for its user_input_result.
          const acceptanceListed = connectionListsAcceptance(
            connectionsRef.current.find((c) => c.connectionId === connectionId),
          );
          setMessages((prev) =>
            prev.map((m) =>
              m.id === message.ack.messageId && m.sender === 'user'
                ? receiptFor(m, acceptanceListed)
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

      // #1818 / A3b: a session's report on a sent chat message. An Antigravity ACP send stays
      // pending until this arrives on its own connection (lib/acp-chat.ts): `accepted` reads
      // delivered, `uncertain` (agy's outcome was lost) reads "Delivery unknown". A Claude
      // bubble still reads delivered on the daemon's receipt ack, so a Claude result matches no
      // pending ACP send and changes nothing.
      case 'user_input_result':
        setMessages((prev) => applyAcpResult(prev, message, connectionId));
        break;

      // #1751: session compaction wire messages (UI sheet ships separately in A4).
      case 'compact_request':
      case 'compact_result':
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
        dispatchProfileSheet({ type: 'lookup-response', response: message });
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

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    setSendRefusal(null);
  }, [activeSessionId]);

  useEffect(() => {
    resumingSessionRef.current = resumingSession;
  }, [resumingSession]);

  // Cleanup of the old Preferences seed is permitted only after verified
  // inward native migration (#1199). The native signer owns its durable key;
  // this call never writes private bytes from JavaScript.
  useEffect(() => {
    void syncNativeIdentity();
  }, []);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    questionsRef.current = questions;
  }, [questions]);

  useEffect(() => {
    replyContextsRef.current = replyContexts;
  }, [replyContexts]);

  const handleRelayAnswerOutcome = useCallback((_connectionId: ConnectionId, status: RelayAnswerStatus) => {
    const next = new Map(questionsRef.current);
    for (const [key, question] of next) {
      if (question.sessionId !== status.sessionId || question.id !== status.questionId) continue;
      next.set(key, { ...question, submitting: false, awaitingRelayOutcome: true, deliveryOutcome: status.outcome,
        ...(status.outcome === 'delivered' ? { answeredWith: question.submittedAnswer ?? 'Submitted' } : {}) });
    }
    questionsRef.current = next; setQuestions(next);
    if (status.outcome === 'delivered') {
      setTimeout(() => {
        const remaining = removeQuestionById(questionsRef.current, status.sessionId, status.questionId);
        questionsRef.current = remaining; setQuestions(remaining);
      }, RESOLVED_TRACE_LINGER_MS);
    }
  }, []);

  // Connection manager: manages N simultaneous WebSocket connections
  const {
    connections,
    connectDirect,
    connectRelay,
    requestSessionAttach,
    listRelayDevices,
    revokeRelayDevice,
    registerRelayPush,
    unregisterRelayPush,
    disconnect: disconnectConnection,
    reconnect: reconnectConnection,
    reconnectChat: reconnectChatConnection,
    disconnectAll,
    sendInput,
    submitStructuredChat,
    sendEscape,
    sendAnswer,
    sendAuqAnswer,
    sendCancelQuestion,
    sendMessage: cmSendMessage,
    requestBulletExpand,
    requestSessionList,
    requestTranscriptLoad,
    requestResumeSession,
    requestNewSession,
    requestSessionProfiles,
    requestSessionHistory,
    needsPassphrase,
    passphraseConnectionId,
    passphraseServerFingerprint,
    provideIdentity,
    getSessionId,
    receiveBrowserLinks, stopBrowserLinks, openBrowserLink,
    downloadFile, cancelFileDownload, dismissFileDownload, saveDownloadedFile,
    releaseFileDownloadSave,
    uploadImage,
    cancelImageUpload,
    dismissImageUpload,
    addImageToDraft,
    takeImageDraftForSend,
    getConnectionMode,
    getDirectConnectionUrl,
    getOwnFingerprint,
  } = useConnectionManager({
    onMessage: handleMessage,
    onAnswerOutcome: handleRelayAnswerOutcome,
    unlockedIdentity,
    clientId: 'remi-web',
    clientVersion: '0.0.1',
    autoReconnect: settings.autoReconnect,
  });

  usageSendRef.current = (id, message) => cmSendMessage(id as ConnectionId, message);
  useEffect(() => {
    usageRef.current?.setOpen(showSettings);
    profileStatusRef.current?.setOpen(showSettings);
  }, [showSettings]);
  useEffect(() => {
    for (const view of usageRef.current?.all() ?? []) {
      const connection = connections.find((c) => c.connectionId === view.connectionId);
      if (!connection) { usageRef.current?.disconnect(view.connectionId); usageCapabilitiesRef.current.delete(view.connectionId); }
      else if (connection.status !== 'connected') { usageRef.current?.disconnect(view.connectionId); usageCapabilitiesRef.current.delete(view.connectionId); }
    }
    for (const view of profileStatusRef.current?.all() ?? []) {
      const connection = connections.find((c) => c.connectionId === view.connectionId);
      if (!connection) {
        profileStatusRef.current?.forget(view.connectionId);
      } else if (connection.status !== 'connected') {
        profileStatusRef.current?.disconnect(view.connectionId);
      }
    }
  }, [connections]);
  const usageMachines = useMemo(() => usageRef.current?.views() ?? [], [usageRevision]);
  const profileStatusMachines = useMemo(
    () => profileStatusRef.current?.views() ?? [],
    [profileStatusRevision],
  );
  const nativeConnectionsRef = useRef(connections);
  nativeConnectionsRef.current = connections;
  connectionModeRef.current = getConnectionMode;
  directConnectionUrlRef.current = getDirectConnectionUrl;

  const handleNativeIdentityReady = useCallback((identity: NativeSigningIdentity | null) => {
    setUnlockedIdentity(identity);
    if (!identity) { restoredRelayIdentityRef.current = null; disconnectAll(); return; }
    provideIdentity('' as ConnectionId, identity);
    for (const connection of nativeConnectionsRef.current) {
      if (connection.status === 'error' || connection.status === 'disconnected') reconnectConnection(connection.connectionId);
    }
  }, [disconnectAll, provideIdentity, reconnectConnection]);


  // Keep refs in sync for use in handleMessage callbacks
  getSessionIdRef.current = getSessionId;
  sessionsRef.current = sessions;
  requestSessionListRef.current = requestSessionList;
  requestTranscriptLoadRef.current = requestTranscriptLoad;
  connectionsRef.current = connections;

  // M2: a take-over whose socket closed or was replaced (a genuine reconnect, not another
  // hello_ack on the same socket) is settled as lost: a fresh read when it is back, no retry.
  useEffect(() => {
    for (const settlement of subagentBoardRef.current.reconcileSockets(connections)) {
      settleSubagentControlRef.current(settlement);
    }
  }, [connections]);

  // A3b: an ACP send whose socket closed or was replaced can no longer hear its result.
  useEffect(() => {
    setMessages((prev) => settleLostAcpSends(prev, connections, acpSentOnRef.current));
    // Forget the socket of every send that has settled or left the list.
    const sentOn = acpSentOnRef.current;
    for (const id of sentOn.keys()) {
      if (!messagesRef.current.some((m) => m.id === id && awaitingAcpSettlement(m))) sentOn.delete(id);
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
      const view = subagentControlView(session, connectionsRef.current, board.isPending(session.id));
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
      setQuestions(previous => new Map([...previous].filter(([, question]) => question.awaitingRelayOutcome)));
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

  // Auto-connect from localStorage on mount (run once)
  useEffect(() => {
    const changed = () => { restoredRelayIdentityRef.current = null; setUnlockedIdentity(null); setRelayIdentityRevision(value => value + 1); };
    window.addEventListener('remi:identity-changed', changed);
    return () => window.removeEventListener('remi:identity-changed', changed);
  }, []);
  useEffect(() => {
    const stored = usesNativeIdentity() ? null : loadIdentity();
    const publicKey = unlockedIdentity?.publicKeyRaw ?? (stored && !isIdentityEncrypted() ? stored.publicKey : null);
    if (!publicKey) { restoredRelayIdentityRef.current = null; return; }
    const context = `${relayIdentityRevision}:${publicKey}`;
    if (restoredRelayIdentityRef.current === context) return;
    restoredRelayIdentityRef.current = context;
    let cancelled = false;
    void (async () => {
      const pins = unlockedIdentity && 'kind' in unlockedIdentity
        ? await loadNativeRelayPins(unlockedIdentity) : loadRelayPins();
      if (cancelled || restoredRelayIdentityRef.current !== context) return;
      for (const pin of pins) void connectRelay(pin).catch(() => { /* Explicit retry keeps the public native/browser pin. */ });
    })().catch(() => { /* Missing or replaced native authority never imports a browser pin. */ });
    return () => { cancelled = true; };
  }, [unlockedIdentity, connectRelay, relayIdentityRevision]);

  const connectDirectRef = useRef(connectDirect);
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
          connectDirectRef.current(url);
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
      connectDirectRef.current(nativeUrl);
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

  // Navigate to session when user taps a push notification
  useEffect(() => {
    const handleNotificationTap = (e: Event) => {
      const data = (e as CustomEvent).detail;
      routeNotificationTap(data, () => {
        setShowSettings(true);
        requestAnimationFrame(() => document.getElementById('settings-usage')?.scrollIntoView());
      }, (sessionId) => setActiveSessionId(sessionId));
    };
    document.addEventListener('push-notification-tap', handleNotificationTap);
    return () => document.removeEventListener('push-notification-tap', handleNotificationTap);
  }, []);

  // Stable refs for push-answer handler (avoids stale closures; connectDirectRef already declared above)
  const pushAnswerSendRef = useRef(cmSendMessage);
  useEffect(() => {
    pushAnswerSendRef.current = cmSendMessage;
  }, [cmSendMessage]);

  // Handle push notification action button taps (lock screen / Apple Watch)
  useEffect(() => {
    /** Notify user that the push answer could not be delivered */
    const notifyFailure = () => {
      LocalNotifications.schedule({
        notifications: [
          {
            title: 'Answer not delivered',
            body: 'Open Remi to respond to the question.',
            id: (Date.now() % 2_000_000_000) + Math.floor(Math.random() * 1000),
            schedule: { at: new Date() },
          },
        ],
      }).catch((err) => {
        // Last-line fallback in the suspended-app path; if scheduling
        // itself fails (permissions revoked, plugin unavailable) the user
        // would otherwise see no signal that the push answer was lost.
        console.error('[App] LocalNotifications.schedule failed:', err);
      });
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
      if (authRequired && (usesNativeIdentity() ? !currentNativeIdentity() : (!hasIdentity() || isIdentityEncrypted()))) {
        console.warn('[App] WS fallback blocked: identity missing or needs passphrase');
        notifyFailure();
        return;
      }

      const targetConnId: ConnectionId =
        target.kind === 'pending' && target.connectionId
          ? (target.connectionId as ConnectionId)
          : connectDirectRef.current(targetUrl);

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

  // Send device token to daemons: on new token or new connection
  const deviceTokenRef = useRef<string | null>(null);
  const tokenSentToRef = useRef<Set<ConnectionId>>(new Set());
  // Push preferences as last sent (#968). Kept in a ref so the two registration
  // effects below read the CURRENT value without taking `settings` as a
  // dependency — that would re-run them (and re-register on every daemon) on an
  // unrelated theme or font-size change.
  const pushPrefsRef = useRef<PushPreferences>(pushPreferencesFromSettings(settings));
  // #690: id -> resolver for a message awaiting its daemon `ack`. Currently
  // used only by handleDisconnect's unregister_device_token wait; see the
  // 'ack' case in handleMessage for the resolving side.
  const ackWaitersRef = useRef<AckWaiters>(new Map());
  useEffect(() => {
    const handleToken = (e: Event) => {
      const token = (e as CustomEvent<string>).detail;
      if (!token) return;
      deviceTokenRef.current = token;
      for (const id of connectedIds) {
        cmSendMessage(id, createRegisterDeviceToken(token, 'ios', legacyPushPreferences(pushPrefsRef.current, usageCapabilitiesRef.current.get(id) === true)));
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
        cmSendMessage(id, createRegisterDeviceToken(deviceTokenRef.current, 'ios', legacyPushPreferences(pushPrefsRef.current, usageCapabilitiesRef.current.get(id) === true)));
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

  // Declared HERE, not up with the other settings state, because it closes over
  // `connectedIds` / `cmSendMessage` / the token refs — all declared above this
  // point. A `useCallback` higher up would evaluate its dependency array during
  // render, before those bindings are initialized.
  const handleSettingsChange = useCallback(
    (newSettings: AppSettings) => {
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
          if (!cmSendMessage(id, createRegisterDeviceToken(token, 'ios', legacyPushPreferences(next, usageCapabilitiesRef.current.get(id) === true)))) {
            console.warn(`[App] Could not send push preferences to ${id}`);
          }
        } catch (err) {
          console.warn('[App] Failed to send push preferences:', err);
        }
      }
    },
    [connectedIds, cmSendMessage],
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
          return { metadata: ticket.metadata, validate: () => validateNativePushRegistration(ticket) };
        },
        register: (connectionId, registration) =>
          registerRelayPush(connectionId as ConnectionId, registration),
      },
      (_connectionId, outcome) => {
        // Codes only: nothing here carries a token, key or content.
        if (outcome.kind === 'refused') console.warn(`[SecurePush] registration refused: ${outcome.error}`);
        else if (outcome.kind === 'unverified') console.warn('[SecurePush] registration outcome unverified');
      },
    );
  }
  useEffect(() => {
    const changed = () => securePushRef.current?.tokenChanged();
    window.addEventListener('remi:native-push-token-changed', changed);
    return () => window.removeEventListener('remi:native-push-token-changed', changed);
  }, []);
  const nativeIdentityKey = nativeIdentity ? `${nativeIdentity.publicKeyRaw}:${nativeIdentity.revision}` : null;
  useEffect(() => {
    if (nativeIdentityKey !== null) securePushRef.current?.reset();
  }, [nativeIdentityKey]);
  const securePushPrefs = useMemo(
    () => pushPreferencesFromSettings(settings),
    [settings],
  );
  useEffect(() => {
    const targets = nativeIdentityKey === null ? [] : connections.flatMap((connection) =>
      connection.mode === 'relay' && connection.status === 'connected' && connection.relayPin
        ? [{ connectionId: connection.connectionId, machinePublicKey: connection.relayPin.machinePublicKey }]
        : [],
    );
    securePushRef.current?.sync(targets, securePushPrefs);
  }, [connections, nativeIdentityKey, securePushPrefs]);
  const hasRelayMachine = connections.some((connection) => connection.mode === 'relay');
  const newSessionConnection = connections.find((connection) => connection.status === 'connected');
  const newSessionProfilesEnabled = newSessionConnection
    ? hubSupport(newSessionConnection, ['session_profiles']).supported
    : false;
  const newSessionHarnesses = newSessionConnection
    ? (connectionHarnesses[newSessionConnection.connectionId] ?? [])
    : [];
  const newSessionProfileStatus = useMemo(
    () =>
      newSessionConnection
        ? profileStatusRef.current?.hubForConnection(newSessionConnection.connectionId)
        : undefined,
    [newSessionConnection, profileStatusRevision],
  );
  useEffect(() => {
    if (profileSheetState.open && newSessionProfileStatus) {
      profileStatusRef.current?.ensureLoaded(newSessionProfileStatus.connectionId);
    }
  }, [profileSheetState.open, newSessionProfileStatus]);

  useEffect(() => {
    const currentConnectionIds = new Set(connections.map((connection) => connection.connectionId));
    for (const connectionId of connectionProtocolVersionsRef.current.keys()) {
      if (!currentConnectionIds.has(connectionId)) {
        connectionProtocolVersionsRef.current.delete(connectionId);
      }
    }
    setConnectionHarnesses((prev) => {
      let changed = false;
      const next: Record<string, readonly HarnessId[]> = {};
      for (const [connectionId, harnesses] of Object.entries(prev)) {
        if (currentConnectionIds.has(connectionId as ConnectionId)) {
          next[connectionId] = harnesses;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    const profileConnectionIds = new Set<ConnectionId>([
      ...profileCapabilitiesRef.current.keys(),
      ...profileSharingRef.current.keys(),
      ...profileAckCarriesRef.current.keys(),
    ]);
    for (const connectionId of profileConnectionIds) {
      if (!currentConnectionIds.has(connectionId)) {
        removeProfileConnectionState(
          connectionId,
          profileCapabilitiesRef.current,
          profileSharingRef.current,
          profileAckCarriesRef.current,
        );
      }
    }
  }, [connections]);

  useEffect(() => {
    const pendingConnectionId =
      profileSheetState.lookup.status === 'loading' || profileSheetState.lookup.status === 'ready'
        ? profileSheetState.lookup.connectionId
        : profileSheetState.create.status === 'pending'
          ? profileSheetState.create.connectionId
          : null;
    if (pendingConnectionId === null) return;
    if (
      connections.some(
        (connection) =>
          connection.connectionId === pendingConnectionId && connection.status === 'connected',
      )
    ) {
      return;
    }
    dispatchProfileSheet({ type: 'connection-lost', connectionId: pendingConnectionId });
  }, [connections, profileSheetState.create, profileSheetState.lookup]);

  // Get active session. Derive connectionStatus from live connection state
  // at render time to avoid stale status from session_list_response merge timing.
  const rawActiveSession = sessions.find((s) => s.id === activeSessionId);
  const activeSession = rawActiveSession
    ? (() => {
        const conn = connections.find((c) => c.connectionId === rawActiveSession.connectionId);
        const connIsLive = conn?.status === 'connected';
        if (connIsLive && rawActiveSession.connectionStatus !== 'connected') {
          return { ...rawActiveSession, connectionStatus: 'connected' as const };
        }
        return rawActiveSession;
      })()
    : undefined;
  const activeConnection = activeSession
    ? connections.find((connection) => connection.connectionId === activeSession.connectionId)
    : undefined;
  const activeImageUploadState =
    activeSession && activeConnection?.imageUploadSessionId === activeSession.id
      ? activeConnection.imageUploadState
      : { phase: 'idle' as const };
  const selectedImageConnectionId = activeSession?.connectionId ?? null;
  const selectedImageSessionId = activeSession?.id ?? null;
  const previousImageAttachmentRef = useRef<{ connectionId: ConnectionId; sessionId: UUID } | null>(null);
  useEffect(() => {
    const previous = previousImageAttachmentRef.current;
    const next = selectedImageConnectionId && selectedImageSessionId
      ? { connectionId: selectedImageConnectionId, sessionId: selectedImageSessionId }
      : null;
    if (
      previous &&
      (previous.connectionId !== next?.connectionId || previous.sessionId !== next?.sessionId)
    ) {
      void cancelImageUpload(previous.connectionId, previous.sessionId).catch(() => {});
    }
    previousImageAttachmentRef.current = next;
  }, [selectedImageConnectionId, selectedImageSessionId, cancelImageUpload]);
  const sessionMessages = messages.filter((m) => m.sessionId === activeSessionId);
  // All pending prompts for the active session (main + any subagents), oldest
  // first; rendered as a stack of cards (#437).
  const sessionQuestions = activeSessionId ? getSessionQuestions(questions, activeSessionId) : [];

  const handleSelectSession = useCallback(
    (id: UUID) => {
      setActiveSessionId(id);
      localStorage.setItem(LOCALSTORAGE_SESSION_KEY, id);

      // Reset unread count for the selected session
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, unreadCount: 0 } : s)));

      // Request transcript history if we haven't already and there are no messages yet.
      // This covers both external transcript sessions and daemon sessions (which use a
      // Remi UUID as their ID — the daemon resolves it via its active watcher).
      const session = sessions.find((s) => s.id === id);
      if (session && connectionModeRef.current?.(session.connectionId) === 'relay') {
        requestSessionAttach(session.connectionId, id);
      }
      const hasMessages = messagesRef.current.some((m) => m.sessionId === id);
      if (session && !hasMessages && !loadedTranscriptsRef.current.has(id)) {
        loadedTranscriptsRef.current.add(id);
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? { ...s, isLoadingTranscript: true } : s)),
        );
        requestTranscriptLoad(session.connectionId, id);
      }
    },
    [sessions, requestTranscriptLoad, requestSessionAttach],
  );

  const handleBack = useCallback(() => {
    setActiveSessionId(null);
  }, []);

  // Answer the active question for the current session. Used by
  // QuestionCard's onAnswer callback. Decoupled from handleSend so the
  // bottom InputArea is no longer hijacked when a question is pending
  // (#401): the user can ask the agent a fresh question without it
  // being treated as an answer to a stale prompt.
  const recordRelaySubmission = useCallback((question: UIQuestion, answer: string) => {
    const key = questionKey(question.sessionId, question.agentId);
    const existing = questionsRef.current.get(key);
    if (!existing || existing.id !== question.id) return;
    const next = new Map(questionsRef.current);
    next.set(key, { ...existing, submitting: true, awaitingRelayOutcome: true, submittedAnswer: answer, deliveryOutcome: undefined });
    // Publish before any decrypt continuation can process a resolution/result.
    questionsRef.current = next; setQuestions(next);
  }, []);

  const handleAnswer = useCallback(
    (question: UIQuestion, content: string) => {
      const sid = question.sessionId;
      // Route by the question's OWN session connection (in a multi-daemon
      // stack it may differ from the active session), not "whatever is active".
      const connId = sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) {
        const systemMsg: UIMessage = {
          id: generateId(),
          sessionId: sid,
          sender: 'system',
          content: 'Cannot send: not connected to daemon',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, systemMsg]);
        return;
      }

      // Carry claudeSessionId so the daemon can refuse if its binding
      // has rotated since the question fired (#430). Route by the question's
      // OWN session/id so answering one of several stacked prompts is precise.
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendAnswer(connId, sid, question.id, content, binding as UUID | undefined);
      if (!sent) {
        const failMsg: UIMessage = {
          id: generateId(),
          sessionId: sid,
          connectionId: connId,
          sender: 'system',
          content: 'Failed to send answer: connection unavailable. Try again.',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, failMsg]);
        return;
      }
      if (connectionModeRef.current?.(connId) === 'relay') {
        recordRelaySubmission(question, content);
        return;
      }
      const key = questionKey(sid, question.agentId);
      const answeredId = question.id;
      // The card a refusal naming no question can be about (#1126).
      lastAnsweredIdRef.current.set(sid, answeredId);
      // Mark this question answered (card shows collapsed state briefly), then
      // remove it; sibling prompts for the session stay in the stack.
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, answeredWith: content });
        return next;
      });
      // Remove by (key, id), not key alone: a newer prompt may have taken this
      // session/agent slot before the timer fires (back-to-back escalations);
      // deleting it would make the new card "flash and vanish" (#652).
      setTimeout(() => {
        setQuestions((prev) => removeQuestionByKeyIfId(prev, key, answeredId));
      }, RESOLVED_TRACE_LINGER_MS);
      // Keep the session flagged while OTHER prompts remain unanswered. Read
      // the ref (latest committed map) rather than the closure so the badge
      // can't get stuck after the dep snapshot goes stale. The ref still holds
      // the pre-answer card for this id, so exclude it explicitly.
      const stillPending = getSessionQuestions(questionsRef.current, sid).some(
        (q) => q.id !== question.id && isQuestionPending(q),
      );
      setSessions((prev) =>
        prev.map((s) => (s.id === sid ? { ...s, questionPending: stillPending } : s)),
      );
      const userMsg: UIMessage = {
        id: generateId(),
        sessionId: sid,
        sender: 'user',
        content,
        timestamp: new Date().toISOString(),
        state: 'sent',
        isEditing: false,
        source: 'optimistic',
      };
      setMessages((prev) => [...prev, userMsg]);
    },
    [getActiveConnectionId, recordRelaySubmission, sendAnswer],
  );

  // #627: submit a structured AskUserQuestion answer. The daemon answers it
  // through the held hook (#1127; an older daemon drove the TUI), so the card
  // flips to "Answering…" and clears on question_resolved (or flips to failed
  // on an older daemon's AUQ_AUTOANSWER_FAILED) — it is NOT removed
  // optimistically here.
  const handleAuqAnswer = useCallback(
    (
      question: UIQuestion,
      selections: { questionIndex: number; optionIndices: number[]; text?: string }[],
    ) => {
      const sid = question.sessionId;
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendAuqAnswer(connId, sid, question.id, selections, binding as UUID | undefined);
      if (!sent) return;
      if (connectionModeRef.current?.(connId) === 'relay') { recordRelaySubmission(question, 'Submitted'); return; }
      // The card a refusal naming no question can be about (#1126): a held
      // AskUserQuestion keeps its hold on an answer it refuses (#1127).
      lastAnsweredIdRef.current.set(sid, question.id);
      const key = questionKey(sid, question.agentId);
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, submitting: true, autoAnswerFailed: false });
        return next;
      });
    },
    [getActiveConnectionId, recordRelaySubmission, sendAuqAnswer],
  );

  // #627: cancel a pending question — the universal unstick. The daemon
  // cancels a held card through its hook (#1127) or sends Esc to the prompt;
  // the card clears on the resulting question_resolved.
  const handleCancelQuestion = useCallback(
    (question: UIQuestion) => {
      const sid = question.sessionId;
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;
      const sent = sendCancelQuestion(connId, sid, question.id, binding as UUID | undefined);
      if (!sent) return;
      if (connectionModeRef.current?.(connId) === 'relay') { recordRelaySubmission(question, 'Cancelled'); return; }
      const key = questionKey(sid, question.agentId);
      setQuestions((prev) => {
        const existing = prev.get(key);
        if (!existing) return prev;
        const next = new Map(prev);
        next.set(key, { ...existing, submitting: true });
        return next;
      });
    },
    [getActiveConnectionId, recordRelaySubmission, sendCancelQuestion],
  );

  // Persistent escape: send a bare Esc to the ACTIVE session at any time — it
  // interrupts Claude's running work and escapes/cancels an on-screen prompt,
  // even before a question card exists. Surfaced as a button in the input row and
  // a long-press on the send button.
  const handleEscape = useCallback(() => {
    if (!activeSessionId) return;
    const connId =
      sessions.find((s) => s.id === activeSessionId)?.connectionId ?? getActiveConnectionId();
    if (!connId) return;
    const binding = sessions.find((s) => s.id === activeSessionId)?.claudeSessionId;
    sendEscape(connId, activeSessionId, binding as UUID | undefined);
  }, [activeSessionId, getActiveConnectionId, sendEscape, sessions]);

  // Send a regular user input message, optionally with a reply context.
  // Codex sends validate formatted wire text and live readiness synchronously before
  // claiming the draft/reply or adding an optimistic row; Claude/agy keep legacy paths (#401).
  const handleSend = useCallback(
    (content: string): boolean => {
      if (!activeSessionId) return false;
      // Subagent views are read-only monitoring: their id is an agentId, not a
      // real daemon session, so input would route nowhere. Block the send
      // (the input is also hidden in ChatView) (#499 phase 3).
      const selected = sessionsRef.current.find((s) => s.id === activeSessionId);
      if (selected?.isSubagent) return false;
      const connId = selected?.connectionId ?? getActiveConnectionId();
      if (!connId) {
        if (selected?.harness === 'codex') {
          setSendRefusal({
            sessionId: activeSessionId,
            message: 'Cannot send: not connected to daemon.',
            kind: 'route',
          });
          return false;
        }
        const systemMsg: UIMessage = {
          id: generateId(),
          sessionId: activeSessionId,
          sender: 'system',
          content: 'Cannot send: not connected to daemon',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
        };
        setMessages((prev) => [...prev, systemMsg]);
        return true;
      }

      if (selected?.harness === 'codex') {
        const messageId = generateId();
        const send = beginCodexComposerSend(
          {
            sessionId: activeSessionId,
            connectionId: connId,
            id: messageId,
            timestamp: new Date().toISOString(),
          },
          content,
          replyContextsRef.current.get(activeSessionId),
          (wireContent, id) => submitStructuredChat(connId, selected, wireContent, id),
        );
        if (!send.started) {
          setSendRefusal(send.refusal);
          return false;
        }
        setSendRefusal(null);
        setMessages((prev) => [...prev, send.optimisticMessage]);
        if (send.clearReply) setReplyContexts((prev) => {
          const next = new Map(prev); next.delete(activeSessionId); return next;
        });
        void send.result.then((outcome) => {
          setMessages((prev) => prev.map((message) => message.id === messageId ? {
            ...message,
            state: outcome.outcome === 'accepted' ? 'delivered' : 'failed',
            chatSubmission: { outcome: outcome.outcome, label: chatSubmissionLabel(outcome) },
          } : message));
        });
        return true;
      }

      // Claim the confirmed image Send once before queuing ordinary input (including an empty image-only turn).
      const messageId = generateId();
      const hasImageDraft = takeImageDraftForSend(connId, activeSessionId, messageId);
      if (!content && !hasImageDraft) return false;
      const reply = replyContextsRef.current.get(activeSessionId);
      const wireContent = reply && content ? formatReplyMessage(reply, content) : content;
      // Same id for the UI bubble AND the wire message (#663): the daemon's
      // `ack.messageId` echoes back whatever id we send, so this is what
      // lets an inbound ack find its bubble. Also what a retry reuses so
      // the daemon's MessageIdTracker dedups it.

      // A3b: an ACP send is pending until its own result, refusal or lost socket settles it.
      const acp = sendsAsAcpChat(selected);
      if (acp) {
        acpSentOnRef.current.set(
          messageId,
          connectionsRef.current.find((c) => c.connectionId === connId)?.socket,
        );
      }
      const newMessage: UIMessage = {
        id: messageId,
        sessionId: activeSessionId,
        connectionId: connId,
        sender: 'user',
        content: wireContent,
        timestamp: new Date().toISOString(),
        state: 'sending',
        isEditing: false,
        source: 'optimistic',
        ...(acp && acpPendingFields()),
      };

      setMessages((prev) => [...prev, newMessage]);

      const activeBinding = sessions.find((s) => s.id === activeSessionId)?.claudeSessionId;
      const success = sendInput(
        connId,
        activeSessionId,
        wireContent,
        activeBinding as UUID | undefined,
        messageId,
      );
      if (success) {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, state: 'sent' } : m)));
        pendingSendsRef.current = trackSend(pendingSendsRef.current, {
          messageId,
          connectionId: connId,
          sessionId: activeSessionId,
          content: wireContent,
          claudeSessionId: activeBinding,
          sentAt: Date.now(),
          // A3b: an ACP send is never resent, even on a reconnected socket; no receipt by the
          // deadline reads "Delivery unknown" (PR #1927 review finding 1).
          ...(acp && { noRetry: true }),
        });
        // Reply context is consumed on send; the next message starts clean
        // unless the user explicitly long-presses another message.
        if (reply) {
          setReplyContexts((prev) => {
            if (!prev.has(activeSessionId)) return prev;
            const next = new Map(prev);
            next.delete(activeSessionId);
            return next;
          });
        }
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, state: 'failed' as const } : m)),
        );
        const errorMsg: UIMessage = {
          id: generateId(),
          sessionId: activeSessionId,
          sender: 'system',
          content: 'Failed to send message: connection unavailable',
          timestamp: new Date().toISOString(),
          state: 'delivered',
          isEditing: false,
          // Ties this note to the failed send so a resync merge (#687) keeps
          // them together -- both survive, or neither does.
          relatedMessageId: messageId,
        };
        setMessages((prev) => [...prev, errorMsg]);
      }
      return true;
    },
    [activeSessionId, getActiveConnectionId, sendInput, submitStructuredChat, sessions, takeImageDraftForSend],
  );

  // Tap-to-retry a 'failed' bubble (#663). Reuses the SAME message id so the
  // daemon's MessageIdTracker dedups it if the original somehow did land.
  // Re-enters the pending-sends tracker so the automatic retry/timeout sweep
  // resumes watching it.
  const handleRetryMessage = useCallback(
    (message: UIMessage) => {
      if (message.inputMayBePartial || message.chatSubmission) return;
      const sid = message.sessionId;
      const connId =
        sessionsRef.current.find((s) => s.id === sid)?.connectionId ?? getActiveConnectionId();
      if (!connId) return;
      const binding = sessionsRef.current.find((s) => s.id === sid)?.claudeSessionId;

      setMessages((prev) =>
        prev.map((m) => (m.id === message.id ? { ...m, state: 'sending' as const } : m)),
      );

      const success = sendInput(
        connId,
        sid,
        message.content,
        binding as UUID | undefined,
        message.id,
      );
      if (success) {
        setMessages((prev) =>
          prev.map((m) => (m.id === message.id ? { ...m, state: 'sent' as const } : m)),
        );
        pendingSendsRef.current = trackSend(pendingSendsRef.current, {
          messageId: message.id,
          connectionId: connId,
          sessionId: sid,
          content: message.content,
          claudeSessionId: binding,
          sentAt: Date.now(),
        });
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === message.id ? { ...m, state: 'failed' as const } : m)),
        );
      }
    },
    [getActiveConnectionId, sendInput],
  );

  // Ack-timeout sweep (#663): messages sent via handleSend/handleRetryMessage
  // that don't get an `ack` within ACK_TIMEOUT_MS get one automatic retry
  // (same message id), then flip to 'failed' if that also times out. An
  // Antigravity ACP send (`noRetry`) is never resent: its first timeout
  // settles it as "Delivery unknown" (A3b). Runs
  // more frequently than the timeout itself so the UI transition lands
  // close to the deadline rather than up to a full tick late.
  useEffect(() => {
    const ACK_SWEEP_INTERVAL_MS = 1000;
    const interval = setInterval(() => {
      const { pending, outcomes } = sweepTimeouts(pendingSendsRef.current, Date.now());
      if (outcomes.length === 0) return;
      pendingSendsRef.current = pending;

      for (const outcome of outcomes) {
        if (outcome.kind === 'failed') {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === outcome.entry.messageId
                ? noReceiptFor(m)
                : m,
            ),
          );
          continue;
        }

        // 'retry': resend with the SAME id. If the transport itself refuses
        // (e.g. disconnected by now), don't wait for a second timeout to
        // say so -- fail immediately, the outcome is already known.
        const { entry } = outcome;
        const resent = sendInput(
          entry.connectionId as ConnectionId,
          entry.sessionId as UUID,
          entry.content,
          entry.claudeSessionId as UUID | undefined,
          entry.messageId as UUID,
        );
        if (!resent) {
          pendingSendsRef.current = acknowledgeSend(
            pendingSendsRef.current,
            entry.messageId,
          ).pending;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === entry.messageId
                ? noReceiptFor(m)
                : m,
            ),
          );
        }
      }
    }, ACK_SWEEP_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [sendInput]);

  // Set the reply context for the current session: long-press on a
  // MessageBubble routes here. The InputArea shows a banner + clear
  // affordance derived from this state.
  const handleReply = useCallback(
    (message: UIMessage) => {
      if (!activeSessionId) return;
      setReplyContexts((prev) => {
        const next = new Map(prev);
        next.set(activeSessionId, { messageId: message.id, content: message.content });
        return next;
      });
    },
    [activeSessionId],
  );

  const handleClearReply = useCallback(() => {
    if (!activeSessionId) return;
    setSendRefusal((prev) => (prev?.sessionId === activeSessionId ? null : prev));
    setReplyContexts((prev) => {
      if (!prev.has(activeSessionId)) return prev;
      const next = new Map(prev);
      next.delete(activeSessionId);
      return next;
    });
  }, [activeSessionId]);

  const handlePassphraseSubmit = useCallback(
    async (passphrase: string) => {
      try {
        const revision = getIdentityRevision();
        const identity = await unlockStoredIdentity(passphrase);
        if (getIdentityRevision() !== revision || loadIdentity()?.publicKey !== identity.publicKeyRaw) {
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
            const ok = cmSendMessage(id, createRegisterDeviceToken(token, 'ios', legacyPushPreferences(pushPrefsRef.current, usageCapabilitiesRef.current.get(id) === true)));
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

      void awaitAck(ackWaitersRef.current, unregisterMsg.id, UNREGISTER_ACK_TIMEOUT_MS).then((acked) => {
        if (!acked) {
          console.warn(
            `[App] No unregister ack from ${connectionId} within ${UNREGISTER_ACK_TIMEOUT_MS}ms; re-registering siblings anyway (self-heals on next connection cycle)`,
          );
        }
        reregisterSiblings();
        finish();
      });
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
              ? connections.find(
                  (connection) =>
                    connection.connectionId === profileLookupConnectionId &&
                    connection.status === 'connected',
                ) ?? null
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
    }
  }, [activeSessionId]);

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

  // Connect feedback belongs only to this sheet's submitted attempt (#873).
  const error = modalConnection?.error ?? null;
  const approvalConnection = modalConnection?.approval ? modalConnection : undefined;

  // Chat-view banner (#682): scoped to the connection serving the ACTIVE
  // session, so an unrelated errored/duplicate connection can't pin a
  // "Connection error" banner (and, via the same session.connectionStatus
  // path the InputArea reads, disable the chat input) while the session on
  // screen is healthy and attached.
  const chatError = deriveConnectionBannerError(connections, activeSession?.connectionId ?? null);

  const effectiveStatus = modalConnection?.status ?? 'disconnected';

  // M2: the open worker's badge and Take over / Hand back in the chat header.
  const activeDelegationLabel = activeSession ? delegationBadge(activeSession, sessions) : null;
  const activeDelegation =
    activeSession && activeDelegationLabel !== null
      ? {
          label: activeDelegationLabel,
          control: boardView.control(activeSession),
          notice: boardView.notice(activeSession.id),
          onControl: (action: SubagentControlAction) => handleSubagentControl(activeSession, action),
        }
      : undefined;

  // Sidebar content
  const sidebar = (
    <SessionList
      sessions={sessions}
      activeSessionId={activeSessionId}
      connections={connections}
      onSelectSession={handleSelectSession}
      onResumeSession={hasAnyConnected ? handleResumeSession : undefined}
      resumingSessionId={resumingSession}
      onConnect={openConnectModal}
      onAddConnection={openConnectModal}
      onDisconnect={handleDisconnect}
      onReconnect={reconnectConnection}
      onManageRelay={setDeviceConnectionId}
      onDisconnectAll={handleDisconnectAll}
      onOpenNewSession={handleOpenNewSession}
      onKillSession={handleKillSession}
      onSettings={() => setShowSettings(true)}
      board={boardView}
    />
  );

  // Compute total unread across non-active sessions
  const totalUnread = sessions.reduce(
    (sum, s) => sum + (s.id === activeSessionId ? 0 : s.unreadCount),
    0,
  );

  const sessionReplyContext = activeSessionId ? (replyContexts.get(activeSessionId) ?? null) : null;
  const activeCodexReadiness = activeSession?.harness === 'codex'
    ? projectCodexComposerReadiness(activeSession, activeConnection)
    : null;
  const activeCodexStatus = activeCodexReadiness?.status ?? null;
  useEffect(() => {
    if (activeCodexStatus === 'ready') {
      setSendRefusal((prev) =>
        prev?.sessionId === activeSessionId && prev.kind === 'route'
          ? null
          : prev,
      );
    }
  }, [activeCodexStatus, activeSessionId]);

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

  const activeCodexNotice = selectVisibleCodexNotice(
    codexNotices,
    activeSession,
    activeConnection?.mode === 'relay' ? 'relay' : 'direct',
  );

  // Main content
  const main = activeSession ? (
    <ChatView
      session={activeSession}
      messages={sessionMessages}
      questions={sessionQuestions}
      error={chatError}
      onSend={handleSend}
      codexReadiness={activeCodexReadiness}
      codexNotice={activeCodexNotice}
      onDismissCodexNotice={() =>
        setCodexNotices((prev) =>
          dismissCodexSessionNotice(prev, activeSession.connectionId, activeSession.id),
        )
      }
      sendRefusal={sendRefusal?.sessionId === activeSession.id ? sendRefusal.message : null}
      onDismissSendRefusal={() => setSendRefusal(null)}
      onDraftChange={() =>
        setSendRefusal((prev) => (prev?.sessionId === activeSession.id ? null : prev))
      }
      onRefreshSession={() => {
        if (activeConnection?.mode === 'relay') {
          requestSessionAttach(activeSession.connectionId, activeSession.id);
        }
        requestSessionList(activeSession.connectionId, true);
      }}
      chatUnavailable={chatUnavailableReason(activeSession, activeConnection)}
      onReconnectChat={activeConnection && chatReconnectAvailable(activeSession, activeConnection)
        ? () => reconnectChatConnection(activeConnection.connectionId) : undefined}
      onAnswer={handleAnswer}
      onAuqAnswer={handleAuqAnswer}
      onCancelQuestion={handleCancelQuestion}
      onCancel={handleEscape}
      onReply={handleReply}
      onRetryMessage={handleRetryMessage}
      replyContext={sessionReplyContext}
      onClearReply={handleClearReply}
      onBack={handleBack}
      totalUnread={totalUnread}
      onCopyConversation={handleCopyConversation}
      onClearMessages={handleClearMessages}
      onExportText={handleExportText}
      onBulletExpand={handleBulletExpand}
      onDetach={handleDetach}
      onEndSession={activeSession?.source === 'daemon' ? handleEndSession : undefined}
      delegation={activeDelegation}
      showTimestamps={settings.showTimestamps}
      browserLinks={{
        state: activeConnection?.mode === 'relay'
          ? activeConnection.relayBrowserLinks?.find((entry) => entry.sessionId === activeSession.id)?.state ?? {phase: 'unavailable', candidates: []}
          : activeConnection?.sessionId === activeSession.id
          ? activeConnection.browserLinks ?? {phase: 'unavailable', candidates: []}
          : {phase: 'unavailable', candidates: []},
        onReceive: () => receiveBrowserLinks(activeSession.connectionId, activeSession.id),
        onStop: () => stopBrowserLinks(activeSession.connectionId, activeSession.id),
        onOpen: (id) => openBrowserLink(activeSession.connectionId, id, activeSession.id),
      }}
      fileDownload={{
        available: activeConnection?.mode === 'relay'
          ? !!activeConnection.relayFileDownloadSessions?.includes(activeSession.id)
          : activeConnection?.sessionId === activeSession.id && !!activeConnection.fileDownloadAvailable,
        unavailableMessage: activeConnection?.mode === 'relay' &&
          activeConnection.relayFileDownloadBusySessionId &&
          activeConnection.relayFileDownloadBusySessionId !== activeSession.id
          ? 'A download is active in another session. Finish or discard it there.' : undefined,
        canCancel: activeConnection?.fileDownloadSessionId === activeSession.id && !!activeConnection.fileDownloadCanCancel,
        state: activeConnection?.fileDownloadSessionId === activeSession.id
          ? activeConnection.fileDownloadState ?? {phase: 'idle'} : {phase: 'idle'},
        saveMessage: activeConnection?.fileDownloadSessionId === activeSession.id ? activeConnection.fileDownloadSaveMessage : null,
        onDownload: (path) => downloadFile(activeSession.connectionId, activeSession.id, path),
        onCancel: () => cancelFileDownload(activeSession.connectionId, activeSession.id),
        onDismiss: () => dismissFileDownload(activeSession.connectionId, activeSession.id),
        onSave: () => saveDownloadedFile(activeSession.connectionId, activeSession.id),
        onReleaseSave: () => releaseFileDownloadSave(activeSession.connectionId),
      }}
      imageUpload={{
        enabled:
          activeConnection?.mode === 'direct' &&
          activeConnection.sessionId === activeSession.id &&
          activeConnection.imageUploadEnabled,
        state: activeImageUploadState,
        onSelect: (file) => {
          void uploadImage(activeSession.connectionId, activeSession.id, file).catch(() => {});
        },
        onCancel: () => {
          void cancelImageUpload(activeSession.connectionId, activeSession.id).catch(() => {});
        },
        onDismiss: () => dismissImageUpload(activeSession.connectionId, activeSession.id),
        onAddToDraft: () => addImageToDraft(activeSession.connectionId, activeSession.id),
        onAbandonDraft: () => dismissImageUpload(activeSession.connectionId, activeSession.id, true),
      }}
    />
  ) : (
    <div className="flex h-full items-center justify-center text-[var(--color-text-muted)]">
      <p>Select a session or connect to a daemon</p>
    </div>
  );

  return (
    <>
      {usesNativeIdentity() && <NativeIdentityPanel gate onReady={handleNativeIdentityReady} />}
      <AppLayout sidebar={sidebar} main={main} showSidebar={!activeSessionId} />
      {relayForgetError && <div role="alert" className="fixed inset-x-3 top-12 z-50 rounded-xl bg-[var(--color-surface)] p-4 shadow-lg">
        <p>{relayForgetError}</p>
        <button type="button" onClick={() => setRelayForgetError(null)}>Dismiss</button>
      </div>}

      <SettingsPanel
        open={showSettings}
        settings={settings}
        usageMachines={usageMachines}
        onUsageRefresh={(connectionId, profileId) => usageRef.current?.refresh(connectionId, profileId)}
        profileMachines={profileStatusMachines}
        onProfileCheck={(connectionId, profileId) => profileStatusRef.current?.check(connectionId, profileId)}
        onProfileRefreshStatus={(connectionId) => profileStatusRef.current?.refreshStatus(connectionId)}
        onProfileRequestSettings={(connectionId, profileId) => profileStatusRef.current?.requestSettings(connectionId, profileId)}
        onProfileRequestGuide={(connectionId, input) => profileStatusRef.current?.requestGuide(connectionId, input)}
        onProfileClearGuide={(connectionId) => profileStatusRef.current?.clearGuide(connectionId)}
        onClose={() => setShowSettings(false)}
        onChange={handleSettingsChange}
        onEnableSecurePush={
          nativeIdentity && hasRelayMachine ? () => enableNativeSecurePush(nativeIdentity) : undefined
        }
      />

      {deviceConnectionId && (() => {
        const connection = connections.find(item => item.connectionId === deviceConnectionId);
        return connection?.relayPin ? <RelayDevicesPanel key={deviceConnectionId} connection={connection}
          ownFingerprint={getOwnFingerprint() ?? undefined}
          list={() => listRelayDevices(deviceConnectionId)}
          revoke={fingerprint => revokeRelayDevice(deviceConnectionId, fingerprint)}
          onClose={() => setDeviceConnectionId(null)}
          forget={async () => {
            const machine = connection.relayPin?.machinePublicKey ?? '';
            setRelayForgetError(null);
            // Best effort: the machine stops sealing pushes to this device. The frame
            // is queued before the close; its outcome is not awaited (#1200).
            if (usesNativeIdentity() && connection.status === 'connected')
              void unregisterRelayPush(deviceConnectionId).catch(() => {});
            // Forget intent ends the actual reconnect/READY lifetime synchronously.
            // Durable removal follows; a storage refusal remains visible afterward.
            disconnectConnection(deviceConnectionId);
            setDeviceConnectionId(null);
            try {
              if (usesNativeIdentity()) {
                const identity = currentNativeIdentity();
                if (!identity) throw new Error('Unlock your identity before forgetting this machine.');
                await forgetNativeRelayPin(identity, machine);
              } else forgetRelayPin(machine);
            } catch {
              setRelayForgetError('Machine disconnected, but its saved trust could not be removed. Unlock your identity and try forgetting it again.');
            }
          }} /> : null;
      })()}

      <ConnectModal
        isOpen={showConnectModal || needsPassphrase}
        onClose={() => {
          if (modalConnection?.mode === 'relay' && modalConnection.status !== 'connected') disconnectConnection(modalConnection.connectionId);
          setShowConnectModal(false);
        }}
        onConnectDirect={handleConnectDirect}
        onConnectRelay={async (token, signal) => {
          const id = await connectRelay(token, signal);
          if (!signal.aborted) setModalConnectionId(id);
          else disconnectConnection(id);
        }}
        onUnlockNative={async () => {
          const state = await inspectNativeIdentity();
          const unlocked = state.kind === 'locked' ? await unlockNativeIdentity(state.native) : state;
          if (unlocked.kind !== 'ready') throw new Error('Native identity requires setup.');
          handleNativeIdentityReady(unlocked.identity);
        }}
        relayConnection={modalConnection?.mode === 'relay' ? modalConnection : undefined}
        connectionStatus={effectiveStatus}
        approvalConnection={approvalConnection}
        onRetryApproval={approvalConnection ? () => reconnectConnection(approvalConnection.connectionId) : undefined}
        error={error}
        needsPassphrase={showConnectModal ? Boolean(modalConnection?.needsPassphrase) : needsPassphrase}
        hasIdentity={usesNativeIdentity() ? unlockedIdentity != null : hasIdentity()}
        hasUnlockedIdentity={unlockedIdentity != null}
        serverFingerprint={showConnectModal ? modalConnection?.serverFingerprint : passphraseServerFingerprint}
        onPassphraseSubmit={handlePassphraseSubmit}
      />

      <NewSessionModal
        open={profileSheetState.open}
        loading={historyLoading}
        onClose={() => dispatchProfileSheet({ type: 'close' })}
        directories={recentDirectories}
        harnesses={newSessionHarnesses}
        selectedHarness={profileSheetState.selectedHarness}
        onSelectHarness={(harness) => dispatchProfileSheet({ type: 'harness-selected', harness })}
        profilesEnabled={newSessionProfilesEnabled}
        profileState={profileSheetState}
        profileStatusMachine={newSessionProfileStatus}
        onProfileAction={dispatchProfileSheet}
        onRequestProfiles={handleRequestSessionProfiles}
        onStartSession={handleStartSessionInDir}
      />
    </>
  );
}

export default App;
