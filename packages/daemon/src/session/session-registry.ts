/**
 * SessionRegistry - Manages a single session per daemon.
 *
 * Key concepts:
 * - One daemon = one session = one port
 * - Sessions survive connection drops (orphaned state)
 * - Orphaned sessions timeout after configurable period (default 5 minutes)
 * - Locally-owned sessions (wrapper mode) are exempt from orphan timeout
 * - Connections can resume the session within the timeout window
 * - Message history is tracked for replay on reconnect
 * - Any attached (non-query) connection can read AND write (#795): there is
 *   no more single exclusive writer, no FIFO queue, no same-device reclaim.
 *   Concurrent-write safety instead comes from PTYSession's own write
 *   serialization (see pty-session.ts).
 */

import type {
  AgentStatus,
  DiscoverableSession,
  ProtocolMessage,
  Question,
  SessionGitWorkspace,
  Timestamp,
  UUID,
} from '@remi/shared';
import { generateId, now } from '@remi/shared';
import type { MessageAPI } from '../api/message-api.ts';
import type {
  HarnessSession,
  HeadlessHarnessSession,
  RegisteredHarnessSession,
  SessionLaunch,
  SessionRuntime,
  TerminalHandle,
} from '../harness/types.ts';
import type { PTYSession } from '../pty/pty-session.ts';
import { QuestionStore } from './question-store.ts';
import { generateSessionName } from './session-name.ts';

/** Configuration for SessionRegistry */
export interface SessionRegistryConfig {
  /** How long orphaned sessions stay alive (ms). Default: 5 minutes */
  readonly orphanTimeoutMs?: number;
  /**
   * The workspace of a session directory for its list entry (#1236 phase B): a
   * `WorkspaceCache`'s `get` in production, which answers without waiting on git.
   * Asked once at registration, so the first read starts then.
   */
  readonly workspaceOf?: ((directory: string) => SessionGitWorkspace | undefined) | undefined;
  /** Maximum messages to keep for replay. Default: 1000 */
  readonly maxReplayHistory?: number;
  /**
   * Leave a pending question's text out of the registry's log lines (#1178). A Codex approval
   * card's text is the command Codex asks to run, which a log must not carry. Default: false.
   */
  readonly redactQuestionLogs?: boolean;
}

/** Result of attempting to attach a connection to a session */
export interface AttachResult {
  /** Whether attachment succeeded */
  readonly success: boolean;
  /** Whether this is a resume (vs new session) */
  readonly isResume: boolean;
  /** Messages to replay to the client */
  readonly replayMessages: readonly ProtocolMessage[];
  /** Current agent status */
  readonly currentStatus: AgentStatus;
  /** Currently pending questions (multiple can be in flight: main + subagent). */
  readonly currentQuestions: readonly Question[];
  /** Next bullet ID for continuation */
  readonly nextBulletId: number;
  /** Error message if attachment failed */
  readonly error?: string;
  /**
   * Always 'attached' on success now that there is no exclusive write lock to
   * queue behind (#795) — every non-query connection that attaches can read
   * and write immediately. Undefined only on the failure path (session not
   * found). Kept as a union (not narrowed to the literal) so the wire type
   * (`HelloAckMessage.attachState`) does not need to change: older clients
   * that still branch on `'queued'` simply never see it from a new daemon.
   */
  readonly attachState?: 'attached' | 'queued';
}

/** Events emitted by SessionRegistry */
export interface SessionRegistryEvents {
  /** Session was created */
  onSessionCreated?: (sessionId: UUID) => void;
  /** Session was closed (timeout or PTY exit) */
  /**
   * The session closed. `pendingQuestionIds` are the cards it still held,
   * snapshotted before the session was cleared (#1223): by the time this fires
   * the registry no longer has them, so whoever must dismiss them on clients
   * and lock screens reads them from here.
   */
  onSessionClosed?: (
    sessionId: UUID,
    reason: 'timeout' | 'pty_exit' | 'forced',
    pendingQuestionIds: readonly UUID[],
  ) => void;
  /** The session's last attached connection detached, leaving it with none.
   *  Fires for ALL such detach reasons, not only genuine orphans: a plain
   *  non-locally-owned, non-persistent session becomes orphaned (orphan
   *  timeout armed), while locally-owned, persistent, and explicitly-detached
   *  sessions stay alive with no timeout. Inspect the session flags
   *  (locallyOwned / persistent / explicitlyDetached) to tell which case
   *  fired. Does NOT fire when one of several attached connections detaches
   *  while others remain (#795). */
  onSessionOrphaned?: (sessionId: UUID) => void;
  /** Session was resumed: a connection attached after the session had zero
   *  attached connections (as opposed to a second connection joining one
   *  that already has an attached connection, which is not a "resume"). */
  onSessionResumed?: (sessionId: UUID, connectionId: UUID) => void;
  /**
   * `attachedConnections` changed — a connection attached or detached (#1038).
   *
   * Distinct from `onSessionResumed`/`onSessionOrphaned`, which fire only on
   * the zero<->nonzero EDGES. This fires on every membership change, because
   * the status snapshot's `attached`/`queuedCount` are derived from the set
   * itself and a consumer cannot reconstruct them from edges alone.
   *
   * Emitted from the two lines that own the mutation (`attachConnection`,
   * `detachConnection`), not from their callers, which is what makes it total
   * over every attach path — `connection-events`, `resume-session-events`,
   * `session-events`, the orphan timeout, and anything added later — without
   * anyone having to remember to wire it. That totality requirement is
   * [ADR 0020](../../../../.context/decisions/0020-client-status-cue-totality.md);
   * before it existed, `StatusWriter` learned about an attach only when some
   * unrelated status change happened to trigger a flush, so a connected phone
   * read as "no clients" on the bar, in `status-<PORT>.json`, in the attach
   * client and in the app.
   */
  onAttachStateChanged?: (sessionId: UUID) => void;
  /**
   * The session's pending-question set changed: one was added, one was
   * resolved (from any surface — terminal, push, web), or all were cleared
   * (#786/#787). Fires with the FULL current set (not a delta) from
   * `addQuestion`/`removeQuestion`/`clearQuestions`, so a caller mirroring
   * this into another store (the live-sessions registry file, for the hub
   * census) can always overwrite rather than merge.
   */
  onQuestionsChanged?: (sessionId: UUID, questions: readonly Question[]) => void;
}

/** A managed session with all its runtime state */
export interface ManagedSession {
  /** Unique session ID */
  readonly sessionId: UUID;
  /** Human-readable session name (e.g. "hostname:dirname/branch") */
  readonly name: string;
  /** When session was created */
  readonly createdAt: Timestamp;
  /** Working directory for Claude Code */
  readonly workingDirectory: string;

  /**
   * The launch's lifecycle and identity (A3a): liveness, the child pid and closing. The same
   * instance for the session's whole life, so an authority check compares it by reference.
   */
  readonly runtime: SessionRuntime;
  /**
   * The launch's terminal, for terminal operations only (raw input, resize, attach, capture,
   * leases). Absent for a launch without one; every terminal operation then refuses or does
   * nothing.
   */
  readonly terminal?: TerminalHandle | undefined;
  /** Message API for structured messages */
  messageApi: MessageAPI;

  /** When session last had activity (message, status change) */
  lastActivityAt: Timestamp;

  /**
   * Connections currently attached to this session (#795). Any attached
   * (non-query) connection can read AND write — there is no more single
   * exclusive writer, so this is a set rather than one slot. Empty means
   * nobody is attached (orphaned/detached).
   */
  attachedConnections: Set<UUID>;
  /** When the session last had ZERO attached connections (null while at
   *  least one connection is attached). */
  lastDisconnectedAt: Timestamp | null;
  /** Timeout handle for orphan cleanup */
  orphanTimeoutId: ReturnType<typeof setTimeout> | null;

  /** Message history for replay */
  messageHistory: ProtocolMessage[];
  /** Index of last message delivered to client (-1 if none) */
  lastDeliveredIndex: number;

  /** Current agent status */
  currentStatus: AgentStatus;
  /** Single owner of this session's pending-question state (#888). Only this
   *  store mutates pendingness; `currentQuestions` below is a live read-only
   *  view over its own map, never a second copy. */
  readonly questionStore: QuestionStore;
  /**
   * Currently pending questions, keyed by questionId. Multiple can be in
   * flight at once (e.g. main agent + a subagent since #419), so an answer to
   * one must not invalidate the others. Bounded by MAX_PENDING_QUESTIONS
   * (`question-store.ts`).
   *
   * A derived, read-only view over `questionStore`'s own map (#888) -- NOT a
   * separate store. `ReadonlyMap` so a caller can `.get`/`.has`/`.size`/
   * `.values`/`.keys` exactly as before, but cannot `.set`/`.delete`/`.clear`
   * it directly; every existing read call site keeps working unchanged.
   */
  readonly currentQuestions: ReadonlyMap<UUID, Question>;

  /** Whether this session is owned by the local process (wrapper mode).
   * Locally-owned sessions are never killed by orphan timeout. */
  readonly locallyOwned: boolean;

  /** Whether the last detach was an explicit user request (tmux-style).
   * Explicitly detached sessions skip the orphan timeout entirely. */
  explicitlyDetached: boolean;

  /** Whether this session persists after the last client disconnects
   * (tmux-style). Persistent sessions skip the orphan timeout entirely and
   * stay re-attachable until Claude exits or they are explicitly stopped.
   * Driven by `daemon.persist_sessions` (default true). */
  readonly persistent: boolean;
}

/**
 * SessionRegistry manages a single session per daemon process.
 *
 * This enables:
 * - Sessions surviving temporary disconnects
 * - Message replay on reconnect
 * - Graceful timeout-based cleanup
 */
export class SessionRegistry {
  private session: ManagedSession | null = null;
  /** The session `closeSession` is closing the runtime of, while that close() call runs. */
  private closing: ManagedSession | null = null;
  /** Process-local attachment incarnations; detach/re-attach must not revive a captured effect. */
  private readonly attachmentTokens = new Map<UUID, object>();
  /** Per-session "never evict this question" reads (#1126), see
   *  `setQuestionEvictionGuard`. */
  private readonly evictionGuards = new Map<UUID, (questionId: UUID) => boolean>();
  private readonly events: SessionRegistryEvents;
  private readonly orphanTimeoutMs: number;
  private readonly maxReplayHistory: number;
  /** Buffer for messages received before session registration (from readExisting transcript) */
  private preRegistrationBuffer: ProtocolMessage[] = [];

  private readonly redactQuestionLogs: boolean;
  private readonly workspaceOf: (directory: string) => SessionGitWorkspace | undefined;

  constructor(config: SessionRegistryConfig = {}, events: SessionRegistryEvents = {}) {
    this.orphanTimeoutMs = config.orphanTimeoutMs ?? 5 * 60 * 1000; // 5 minutes
    this.workspaceOf = config.workspaceOf ?? (() => undefined);
    this.maxReplayHistory = config.maxReplayHistory ?? 1000;
    this.redactQuestionLogs = config.redactQuestionLogs ?? false;
    this.events = events;
  }

  /** The current session, if any. */
  get activeSession(): ManagedSession | null {
    return this.session;
  }

  /**
   * Register a new session with its launch (runtime and optional terminal) and message API.
   * Only one session is allowed per daemon; throws if a session already exists.
   *
   * `cli.ts` passes the normalized harness session, so the registry holds the very runtime the
   * per-session map holds. A bare PTY (a proof script or a test that has only a PTY) gets a
   * runtime of its own through `ptySessionLaunch`; a caller that also keeps the launch elsewhere
   * must pass the launch, or the two would hold different runtimes.
   */
  registerSession(
    sessionId: UUID,
    workingDirectory: string,
    launch: SessionLaunch | PTYSession,
    messageApi: MessageAPI,
    locallyOwned = false,
    persistent = false,
  ): void {
    if (this.session !== null) {
      throw new Error('Session already registered. Only one session per daemon is allowed.');
    }

    const { runtime, terminal } = 'runtime' in launch ? launch : ptySessionLaunch(launch);
    const name = generateSessionName(workingDirectory);
    // Start the workspace read now (#1236 phase B), so the first list usually has it.
    this.workspaceOf(workingDirectory);

    const createdAt = now();
    // #888: constructed BEFORE the session object literal so the
    // `currentQuestions` getter below can close over it directly, rather than
    // reading `this.session.questionStore` (which would not exist yet at
    // getter-definition time inside the same literal).
    const questionStore = new QuestionStore(
      sessionId,
      {
        onQuestionsChanged: (questions) => this.events.onQuestionsChanged?.(sessionId, questions),
      },
      // #1126: read live, so a guard installed before or after this
      // registration (the hook bridge is set up first) applies.
      {
        isPinned: (questionId) => this.evictionGuards.get(sessionId)?.(questionId) ?? false,
        redactText: this.redactQuestionLogs,
      },
    );
    this.session = {
      sessionId,
      name,
      createdAt,
      workingDirectory,
      runtime,
      terminal,
      messageApi,
      lastActivityAt: createdAt,
      attachedConnections: new Set<UUID>(),
      lastDisconnectedAt: null,
      orphanTimeoutId: null,
      messageHistory: [],
      lastDeliveredIndex: -1,
      currentStatus: 'idle',
      questionStore,
      get currentQuestions(): ReadonlyMap<UUID, Question> {
        return questionStore.questions;
      },
      locallyOwned,
      explicitlyDetached: false,
      persistent,
    };

    // Flush pre-registration buffer (messages from readExisting transcript entries)
    if (this.preRegistrationBuffer.length > 0) {
      this.session.messageHistory.push(...this.preRegistrationBuffer);
      this.preRegistrationBuffer = [];
    }

    this.events.onSessionCreated?.(sessionId);
  }

  /**
   * Create a new session ID.
   * The actual session components (PTY, messageApi) must be
   * registered separately via registerSession.
   */
  createSessionId(): UUID {
    return generateId();
  }

  /**
   * Get a session by its ID.
   */
  getSession(sessionId: UUID): ManagedSession | undefined {
    if (this.session !== null && this.session.sessionId === sessionId) {
      return this.session;
    }
    return undefined;
  }

  /**
   * Check if a session exists (has not been cleaned up).
   */
  hasSession(sessionId: UUID): boolean {
    return this.session !== null && this.session.sessionId === sessionId;
  }

  /**
   * Get the session for a given connection, if that connection is currently
   * attached (#795: any attached connection, not just a single exclusive
   * one).
   */
  getSessionForConnection(connectionId: UUID): ManagedSession | undefined {
    if (this.session === null) return undefined;
    if (this.session.attachedConnections.has(connectionId)) return this.session;
    return undefined;
  }

  /** Host-only identity, absent outside a live attachment; never serialized or restored. */
  getAttachmentToken(connectionId: UUID): object | undefined {
    return this.getSessionForConnection(connectionId)
      ? this.attachmentTokens.get(connectionId)
      : undefined;
  }

  /**
   * Check whether a session can be attached/resumed. Now simply "does the
   * session exist" (#795) — attaching a second, third, etc. connection is
   * always allowed, so there is no more "busy" state to distinguish.
   */
  canResume(sessionId: UUID): boolean {
    return this.session !== null && this.session.sessionId === sessionId;
  }

  /**
   * Attach a connection to the session. Always succeeds when the session
   * exists (#795) — there is no exclusive write lock to queue behind, so
   * every non-query connection ends up attached and able to read/write
   * immediately. `isResume` is true only when the session had ZERO attached
   * connections before this attach (a genuine resume after everyone left),
   * not merely because a second connection is joining an already-attached
   * session.
   */
  attachConnection(sessionId: UUID, connectionId: UUID): AttachResult {
    if (this.session === null || this.session.sessionId !== sessionId) {
      return {
        success: false,
        isResume: false,
        replayMessages: [],
        currentStatus: 'idle',
        currentQuestions: [],
        nextBulletId: 1,
        error: 'Session not found',
      };
    }

    const wasEmpty = this.session.attachedConnections.size === 0;
    const isResume = wasEmpty && this.session.lastDisconnectedAt !== null;

    // Clear orphan timeout if resuming
    if (this.session.orphanTimeoutId !== null) {
      clearTimeout(this.session.orphanTimeoutId);
      this.session.orphanTimeoutId = null;
    }

    if (!this.session.attachedConnections.has(connectionId))
      this.attachmentTokens.set(connectionId, {});
    this.session.attachedConnections.add(connectionId);
    this.session.lastDisconnectedAt = null;
    this.session.explicitlyDetached = false;

    // Always replay the last 200 messages for every new client.
    // Each client needs full context, not just undelivered messages.
    const MAX_REPLAY_MESSAGES = 200;
    const replayMessages =
      this.session.messageHistory.length > MAX_REPLAY_MESSAGES
        ? this.session.messageHistory.slice(-MAX_REPLAY_MESSAGES)
        : [...this.session.messageHistory];

    // Mark all as delivered
    this.session.lastDeliveredIndex = this.session.messageHistory.length - 1;

    // #1038: before the edge-only events below, so a consumer that derives
    // state from the SET (the status snapshot) is current by the time an
    // edge consumer reacts to it.
    this.events.onAttachStateChanged?.(sessionId);

    if (isResume) {
      this.events.onSessionResumed?.(sessionId, connectionId);
    }

    return {
      success: true,
      isResume,
      replayMessages,
      currentStatus: this.session.currentStatus,
      currentQuestions: [...this.session.currentQuestions.values()],
      nextBulletId: this.session.messageApi.bulletCount + 1,
      attachState: 'attached',
    };
  }

  /**
   * Detach a connection from the session. If other connections remain
   * attached, the session stays live (#795: no more FIFO promotion — there
   * is nothing to promote, since everyone attached could already read and
   * write). Only when the LAST attached connection leaves does the session
   * become orphaned and the timeout countdown start (skipped for
   * locally-owned, persistent, and explicitly-detached sessions).
   *
   * When `explicit` is true (tmux-style detach), the orphan timeout is
   * skipped regardless of whether the session is locally owned; the session
   * remains discoverable and re-attachable indefinitely.
   */
  detachConnection(connectionId: UUID, explicit = false): void {
    if (this.session === null || !this.session.attachedConnections.has(connectionId)) {
      return;
    }

    const { sessionId } = this.session;
    this.session.attachedConnections.delete(connectionId);
    this.attachmentTokens.delete(connectionId);

    // #1038: BEFORE the still-attached early return below. A detach that
    // leaves others attached is not an orphan, but it did change the set, and
    // `queuedCount`/`attached` are derived from the set -- returning first
    // would make this event edge-only, which is the bug it exists to fix.
    this.events.onAttachStateChanged?.(sessionId);

    // Other connections are still attached; the session is not orphaned.
    if (this.session.attachedConnections.size > 0) {
      return;
    }

    this.session.lastDisconnectedAt = now();

    // Track explicit detach state for discovery status
    this.session.explicitlyDetached = explicit;

    // Start orphan timeout (skip for locally-owned sessions, persistent
    // (tmux-style) sessions, explicit detaches, and when orphanTimeoutMs === 0).
    // Persistent and explicitly-detached sessions stay alive indefinitely like
    // locally-owned ones — they only end on Claude exit or an explicit stop.
    if (
      !this.session.locallyOwned &&
      !this.session.persistent &&
      !explicit &&
      this.orphanTimeoutMs > 0
    ) {
      this.session.orphanTimeoutId = setTimeout(() => {
        this.closeSession(sessionId, 'timeout');
      }, this.orphanTimeoutMs);
    }

    this.events.onSessionOrphaned?.(sessionId);
  }

  /**
   * Record an outgoing message for potential replay.
   * Call this for every message sent to the client.
   */
  recordOutgoingMessage(sessionId: UUID, message: ProtocolMessage): void {
    if (this.session === null) {
      // Session not yet registered; buffer for later (capped to prevent unbounded growth)
      this.preRegistrationBuffer.push(message);
      if (this.preRegistrationBuffer.length > this.maxReplayHistory) {
        this.preRegistrationBuffer = this.preRegistrationBuffer.slice(-this.maxReplayHistory);
      }
      return;
    }
    if (this.session.sessionId !== sessionId) {
      return;
    }

    this.session.messageHistory.push(message);
    this.session.lastActivityAt = now();

    // If connected, mark as delivered
    if (this.session.attachedConnections.size > 0) {
      this.session.lastDeliveredIndex = this.session.messageHistory.length - 1;
    }

    // Prune history if too large
    this.pruneHistory(this.session);
  }

  /**
   * Update session status (from hook events).
   */
  updateStatus(sessionId: UUID, status: AgentStatus): void {
    if (this.session !== null && this.session.sessionId === sessionId) {
      this.session.currentStatus = status;
      this.session.lastActivityAt = now();
    }
  }

  /**
   * Register a pending question. Multiple can coexist (main + subagent); each
   * is tracked by its own id so answering one never invalidates another.
   * Bounded by MAX_PENDING_QUESTIONS (oldest evicted first) so a runaway
   * prompt loop cannot grow the map without limit.
   *
   * Thin adapter over `QuestionStore` (#888) -- signature unchanged so no
   * call site churns; the map mutation + eviction + trace logic that used to
   * live inline here now lives in the one place that owns pendingness.
   */
  addQuestion(sessionId: UUID, question: Question, signal = 'unknown'): void {
    if (this.session === null || this.session.sessionId !== sessionId) return;
    this.session.lastActivityAt = now();
    this.session.questionStore.add(question, signal, 'SessionRegistry.addQuestion');
  }

  /** Remove one answered/resolved question by id. `signal` (#808) names the
   *  event/reason that caused the removal (e.g. 'PostToolUse', 'Stop',
   *  'user_answer') for the opt-in question-lifecycle trace; `toolName`,
   *  when the caller knows it, is carried onto the same record.
   *
   * Thin adapter over `QuestionStore` (#888) -- signature unchanged so no
   * call site churns.
   */
  removeQuestion(
    sessionId: UUID,
    questionId: UUID,
    signal = 'unknown',
    toolName?: string,
    /**
     * Which upstream path asked for the removal (#887).
     *
     * Threaded from the caller, NOT hardcoded here. Every resolution route in
     * `AutoApproveGate` funnels through this one method, so a literal
     * `'SessionRegistry.removeQuestion'` cannot distinguish "one path fired
     * twice" from "two paths raced" -- which is exactly the question the
     * double-removal investigation in #888 needs answered. Callers that know
     * their own identity pass it; the default names the funnel honestly for
     * those that do not yet.
     */
    callSite = 'SessionRegistry.removeQuestion',
  ): void {
    if (this.session === null || this.session.sessionId !== sessionId) return;
    this.session.lastActivityAt = now();
    this.session.questionStore.remove(questionId, signal, toolName, callSite);
  }

  /** Drop all pending questions on Claude session restart (/clear, /resume).
   *  Status-leaving-'waiting' is handled by QuestionPresenceTracker and the
   *  client; this covers the restart path only, so answers to the dying
   *  session's prompts are refused. `signal` (#808) is carried onto one trace
   *  record per cleared question.
   *
   * Thin adapter over `QuestionStore` (#888) -- signature unchanged so no
   * call site churns.
   */
  clearQuestions(sessionId: UUID, signal = 'unknown'): void {
    if (this.session === null || this.session.sessionId !== sessionId) return;
    this.session.lastActivityAt = now();
    this.session.questionStore.clear(signal, 'SessionRegistry.clearQuestions');
  }

  /**
   * Install the read that pins a question against the pending-question cap's
   * eviction (#1126): the permission gate pins every card whose hook it
   * holds. May be called before the session registers. See
   * `QuestionStoreOptions.isPinned`.
   */
  setQuestionEvictionGuard(sessionId: UUID, isPinned: (questionId: UUID) => boolean): void {
    this.evictionGuards.set(sessionId, isPinned);
  }

  /** Look up a pending question by id (null if not awaitable). */
  getQuestion(sessionId: UUID, questionId: UUID): Question | null {
    if (this.session === null || this.session.sessionId !== sessionId) return null;
    return this.session.questionStore.get(questionId);
  }

  /**
   * Close the session, cleaning up all resources.
   */
  closeSession(sessionId: UUID, reason: 'timeout' | 'pty_exit' | 'forced'): void {
    // Captured once (A3a review): everything below acts on this session, never on whatever
    // `this.session` holds after the runtime's close() has run.
    const session = this.session;
    if (session === null || session.sessionId !== sessionId) {
      return;
    }
    // A runtime may report its exit synchronously from inside close(), which re-enters here
    // through the exit handler. The outer call is already closing this session and finishes it
    // under its own reason, so the nested one does nothing.
    if (this.closing === session) {
      return;
    }

    // Clear timeout if any
    if (session.orphanTimeoutId !== null) {
      clearTimeout(session.orphanTimeoutId);
    }

    // Close the runtime unless the closure was triggered by its own exit
    if (reason !== 'pty_exit') {
      this.closing = session;
      try {
        session.runtime.close().catch((err) => {
          console.error(`Failed to close PTY for session ${sessionId}:`, err);
        });
      } catch (err) {
        console.error(`Failed to close PTY for session ${sessionId}:`, err);
      } finally {
        this.closing = null;
      }
    }
    if (this.session !== session) {
      return;
    }

    // The cards it still holds, before they go with it (#1223).
    const pendingQuestionIds = [...session.questionStore.questions.keys()];

    // Clear the session
    this.session = null;
    this.attachmentTokens.clear();

    this.events.onSessionClosed?.(sessionId, reason, pendingQuestionIds);
  }

  /**
   * Handle PTY exit event.
   * Should be called from the PTY onExit handler.
   */
  handlePTYExit(sessionId: UUID): void {
    this.closeSession(sessionId, 'pty_exit');
  }

  /**
   * Resolve a session by its human-readable name.
   * Supports exact match and prefix match.
   */
  resolveByName(name: string): ManagedSession | undefined {
    if (this.session === null) {
      return undefined;
    }
    if (this.session.name === name || this.session.name.startsWith(name)) {
      return this.session;
    }
    return undefined;
  }

  /**
   * Get all active session IDs.
   */
  getActiveSessionIds(): UUID[] {
    if (this.session !== null) {
      return [this.session.sessionId];
    }
    return [];
  }

  /**
   * List sessions with metadata for discovery.
   * Returns 0 or 1 sessions (one session per daemon).
   */
  listSessions(): DiscoverableSession[] {
    if (this.session === null) {
      return [];
    }

    const status = this.getDiscoverableStatus(this.session);
    const lastMessage = this.getLastMessagePreview(this.session);
    const workspace = this.workspaceOf(this.session.workingDirectory);

    return [
      {
        sessionId: this.session.sessionId,
        name: this.session.name,
        projectPath: this.session.workingDirectory,
        status,
        createdAt: this.session.createdAt,
        lastActivity: this.session.lastActivityAt,
        messageCount: this.session.messageHistory.length,
        lastMessage,
        source: 'daemon',
        // Always attachable (#795): there is no exclusive slot to be full.
        canAttach: true,
        canResume: false,
        ...(workspace !== undefined && { workspace }),
      },
    ];
  }

  private getDiscoverableStatus(
    session: ManagedSession,
  ): 'active' | 'idle' | 'orphaned' | 'detached' {
    if (session.attachedConnections.size === 0) {
      if (session.locallyOwned) return 'active';
      if (session.explicitlyDetached || session.persistent) return 'detached';
      return 'orphaned';
    }
    if (session.currentStatus === 'idle') {
      return 'idle';
    }
    return 'active';
  }

  private getLastMessagePreview(session: ManagedSession): string | undefined {
    if (session.messageHistory.length === 0) {
      return undefined;
    }

    const lastMsg = session.messageHistory[session.messageHistory.length - 1];
    if (!lastMsg) {
      return undefined;
    }

    let content: string | undefined;
    if (lastMsg.type === 'agent_output') {
      content = lastMsg.message.content;
    } else if (lastMsg.type === 'structured_agent_output') {
      content = lastMsg.message.content;
    } else if (lastMsg.type === 'user_input') {
      content = lastMsg.content;
    }

    if (!content) {
      return undefined;
    }

    return content.length > 100 ? `${content.slice(0, 97)}...` : content;
  }

  get sessionCount(): number {
    return this.session !== null ? 1 : 0;
  }

  get orphanedCount(): number {
    if (
      this.session !== null &&
      this.session.attachedConnections.size === 0 &&
      !this.session.locallyOwned &&
      // Persistent (tmux-style) sessions are intentionally kept alive, not orphaned.
      !this.session.persistent
    ) {
      return 1;
    }
    return 0;
  }

  private pruneHistory(session: ManagedSession): void {
    if (session.messageHistory.length <= this.maxReplayHistory) {
      return;
    }

    const toRemove = session.messageHistory.length - this.maxReplayHistory;
    session.messageHistory.splice(0, toRemove);

    session.lastDeliveredIndex = Math.max(-1, session.lastDeliveredIndex - toRemove);
  }

  /**
   * Shutdown the session.
   * Call this on daemon shutdown.
   */
  async shutdown(): Promise<void> {
    // Captured before the await (A3a review): the session can exit and a new one register while
    // its runtime closes, and that new session and its attachments are not this shutdown's.
    const session = this.session;
    if (session === null) {
      return;
    }
    if (session.orphanTimeoutId !== null) {
      clearTimeout(session.orphanTimeoutId);
    }
    try {
      await session.runtime.close();
    } catch (err) {
      console.error('Failed to close PTY during shutdown:', err);
    }
    if (this.session === session) {
      this.session = null;
      this.attachmentTokens.clear();
    }
  }
}

/**
 * The launch of a PTY-backed session (A3a): a runtime whose reads and `close()` are the PTY's,
 * and the PTY itself as the terminal. `cli.ts` calls it once per launch, so the registry and the
 * per-session map share the one runtime. Overlapping `close()` calls share one teardown, and
 * `PTYSession.close()` returns at once after the child has exited, which makes a repeated
 * `close()` safe.
 */
export function ptySessionLaunch(pty: PTYSession): SessionLaunch & {
  readonly terminal: TerminalHandle;
} {
  // One teardown at a time (A3a review): overlapping closes (Stop's force-close, the orphan
  // timeout, shutdown) share the close in flight rather than each signalling the child and
  // closing its terminal. Once it settles, a later close() reaches `PTYSession.close()` again,
  // which returns at once for an exited child.
  let inFlight: Promise<void> | null = null;
  const runtime: SessionRuntime = {
    get isRunning() {
      return pty.isRunning;
    },
    get childPid() {
      return pty.childPid;
    },
    close: () => {
      inFlight ??= pty.close().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
  return { runtime, terminal: pty };
}

/**
 * Normalize a harness's session once, at launch (A3a): its PTY becomes the launch's runtime and
 * terminal, and every other member is carried over as the harness built it. The result is what
 * `cli.ts` keeps per session and registers, so both hold one runtime and one terminal.
 */
export function normalizeHarnessSession(
  produced: HarnessSession,
): RegisteredHarnessSession & { readonly terminal: TerminalHandle };
/** A3b: a headless session (agy ACP) keeps its own runtime and gets no terminal. */
export function normalizeHarnessSession(
  produced: HeadlessHarnessSession,
): RegisteredHarnessSession & { readonly terminal?: undefined };
export function normalizeHarnessSession(
  produced: HarnessSession | HeadlessHarnessSession,
): RegisteredHarnessSession;
export function normalizeHarnessSession(
  produced: HarnessSession | HeadlessHarnessSession,
): RegisteredHarnessSession {
  if (produced.pty === undefined) {
    const { pty: _none, ...rest } = produced as HeadlessHarnessSession;
    return { ...rest, terminal: undefined };
  }
  const { pty, ...rest } = produced as HarnessSession;
  return { ...rest, ...ptySessionLaunch(pty) };
}

/**
 * The launch a delegation was bound to (A3a review), read fresh at each use: the per-session map's
 * entry, only while both that map and the registry still hold the runtime pinned at bind. A launch
 * that replaced it is never the delegation's, even with the same child pid and binding, so the
 * incarnation and every writer read refuse it rather than delivering into it.
 */
export function pinnedLaunch<T extends SessionLaunch>(
  launches: ReadonlyMap<UUID, T>,
  registry: SessionRegistry,
  sessionId: UUID,
  pinned: SessionRuntime,
): T | undefined {
  const launch = launches.get(sessionId);
  return launch !== undefined &&
    launch.runtime === pinned &&
    registry.getSession(sessionId)?.runtime === pinned
    ? launch
    : undefined;
}
