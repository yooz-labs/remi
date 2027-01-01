import { isContextUsage } from '@remi/shared';
import type { StoredSession } from '../../session/session-store.ts';
import { readCodexBrief } from './codex-brief.ts';
/**
 * The Codex launch behind the harness seam (epic #1175; phase 3 #1177 launched
 * it and reported its status, phase 4 #1178 added the approvals, phase 6 #1180
 * the turn events and the chat): it spawns
 * `codex --no-alt-screen <validated arguments>` in a PTY, learns which thread of
 * the shared app-server is the session's, reports that thread's status, shows
 * the thread's approval requests as phone cards (`CodexDecisions`), reports how
 * each turn ended to the turn-event sink (`createCodexTurns`, `deps.turnEvents`)
 * and serves the thread's chat (`createCodexChat`: `HarnessSession.chat` for the
 * history, `sendAndRecord` for the live messages).
 *
 * remi RELAYS an approval; Codex decides. Nothing is ever typed into the PTY for an
 * answer: a phone answer goes to the app-server as the request's result, and
 * chat text typed from a client (the phone, Telegram, the relay) is refused with
 * `PROMPT_WAITING` (`acceptsTypedChat: false`), because the TUI cannot be read and
 * a typed message and its Enter could land on a modal. The child's stdin sees only
 * what is typed at the terminal and raw input (an attach client's keystrokes, the
 * Escape button, `/interrupt`), which the client marks `raw` and the daemon cannot
 * tell from a script.
 * Structured remote input instead uses CodexTextWriter through HarnessSession.input, which the
 * session's composer calls; its RPC never types into this PTY and the direct host supplies the final grant commit (#1207).
 *
 * When a headless Codex dies at startup (a flag error, exit 2) the first and last 1 KB of what it
 * printed go to the log once, redacted and escaped (`startup-output.ts`, the log's one exception
 * to "no cwd, no full thread id"). A wrapper session's terminal already shows the error, so it
 * captures nothing.
 *
 * Order of the state-changing steps (`createCodexSession`):
 * 1. `validateCodexArgs`: a refusal exits 2. (The working directory must also exist
 *    and be searchable, after the gate: exit 1.)
 * 2. The older-daemon gate (`deps.legacyWriters`, `findLegacyWriters`): a live
 *    process older than the identity shim would erase `harness` and
 *    `harnessSessionId` the next time it writes `sessions.json`, so while one
 *    exists the launch refuses (exit 1) BEFORE any non-Claude record is written.
 *    The gate narrows that hazard, it does not close it: an older binary started
 *    AFTER this launch (any `remi --sessions`, `--resume`, wrapper start or a
 *    LaunchAgent hub restarting on an old binary) can still rewrite the file,
 *    and one registered nowhere is never seen. When a remi binary or
 *    recorded writer with an older or unknown/unparsable version is found on the
 *    machine, the launch warns the user (`olderRemiNotice`). `findLegacyWriters`
 *    is not read-only: its
 *    `listLive()` deletes live-sessions entries whose pid is dead or whose JSON
 *    is invalid.
 * 3. `preAssign` of `{harness: 'codex', claudeSessionId: null, harnessSessionId:
 *    <thread id or null>}`.
 * 4. The PTY, then the app-server client. The PTY goes first because the TUI
 *    starts the shared daemon.
 *
 * remi NEVER starts, stops, restarts or upgrades the shared Codex daemon: it is
 * shared with the user's other Codex windows. The client polls the socket with
 * backoff; if no connection is ready 30 s after the spawn (or after a drop that
 * stays), one log line and one system message say so, and the session carries on
 * as a plain terminal session. The message is emitted as a system-sender
 * `structured_agent_output` notice; the web client surfaces Codex system notices
 * in the session view.
 */

import { generateId, now } from '@remi/shared';
import type { AgentStatus, Message, ResolvedBy, UUID } from '@remi/shared';

import {
  type PtyOutputSink,
  createPtySessionForSession,
} from '../../cli/session-phases/pty-session-setup.ts';
import type { TurnEventSink } from '../../notifications/turn-events.ts';
import {
  IDENTITY_SHIM_MIN_VERSION,
  type LegacyWriter,
  type OlderRemiFinding,
  formatOlderRemiNotice,
} from '../../session/legacy-writers.ts';
import type { SessionBindingStore } from '../../session/session-binding-store.ts';
import type { SessionRegistryFile } from '../../session/session-registry-file.ts';
import type { SessionRegistry } from '../../session/session-registry.ts';
import {
  AmbiguousSessionIdentityError,
  type SessionStore,
  isClaudeRecord,
} from '../../session/session-store.ts';
import { shellQuote } from '../../session/shell-quote.ts';
import type {
  CodexUsageSink,
  CompactionGuardResult,
  CompactionOutcome,
  CompactionRequest,
  DecisionChannel,
  HarnessLaunchContext,
  HarnessSession,
} from '../types.ts';
import { createAccountUsage } from './account-usage.ts';
import {
  AppServerClient,
  type AppServerClientOptions,
  AppServerRpcError,
} from './app-server-client.ts';
import { parseResolved } from './approval-cards.ts';
import { CodexAsyncQuestions } from './async-questions.ts';
import { localAttachCommand } from './attach-hint.ts';
import { resolveCodexWorkingDirectory, validateCodexArgs } from './codex-args.ts';
import { createCodexChat } from './codex-chat.ts';
import { CodexDecisions, type CodexDecisionsDeps } from './codex-decisions.ts';
import { createCodexInput } from './codex-input.ts';
import { UntrustedSocketError, resolveCodexSocketPath } from './codex-socket.ts';
import { CodexTextWriter } from './codex-text-writer.ts';
import { createCodexTurns } from './codex-turns.ts';
import { codexSessionControls } from './session-controls.ts';
import { STARTUP_PIECE_CHARS, StartupOutput } from './startup-output.ts';
import { TERMINAL, type TerminalWords, attachWords } from './terminal-words.ts';
import type { ThreadStatus } from './thread-protocol.ts';
import { ThreadClaimedError, ThreadTracker, type ThreadTrackerDeps } from './thread-tracker.ts';

export interface CodexLaunchDeps {
  selection?: import('@remi/shared').SessionChoiceSelection;
  onContextUsage?: (id: UUID, usage: import('@remi/shared').ContextUsage | undefined) => void;
  onControlsChanged?: (
    id: UUID,
    controls: import('@remi/shared').SessionControls | undefined,
  ) => void;
  /** Fired when standalone session controls readiness changes (e.g. main thread bound & app-server ready, or disconnected). */
  onControlsCapabilityChanged?: ((id: UUID) => void) | undefined;
  usage?: CodexUsageSink;
  profileMetadata?: Pick<StoredSession, 'profile' | 'profileSnapshot'>;
  completeEnv?: boolean;
  sessionRegistry: SessionRegistry;
  sessionStore: SessionStore;
  bindingStore: SessionBindingStore;
  liveSessionsRegistry: SessionRegistryFile;
  currentPort: () => number;
  wsPort: () => number;
  cleanup: () => Promise<void>;
  /** `CODEX_HOME` (where the app-server's control socket is) comes from here. */
  env: () => Readonly<Record<string, string | undefined>>;
  /** The older-daemon gate (`findLegacyWriters`), read before any non-Claude record is written. */
  legacyWriters: () => LegacyWriter[];
  /** remi's own version, sent as the app-server client's version. */
  remiVersion: string;
  /**
   * A card stopped being pending without a phone answer (the TUI answered, the replay did not
   * bring it back): broadcast `question_resolved` and clear its lock-screen push.
   */
  onQuestionResolved: (
    sid: UUID,
    qid: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ) => void;
  log: (message: string) => void;
  /**
   * Where a finished turn is reported (#1180): the daemon's turn-event sink, the one Claude's `Stop`
   * hook ends in too. Left out, the session reports no turn (tests that do not look at turns).
   */
  turnEvents?: TurnEventSink;
  /**
   * Test seams (production leaves them out): the client's reconnect backoff and keepalive, the 30 s link
   * watchdog, the tracker's attach retry period and ambiguity window, and the approval cards'
   * replay window and link grace.
   */
  appServer?: Pick<AppServerClientOptions, 'backoff' | 'keepalive' | 'connect'>;
  linkWatchdogMs?: number;
  linkStableMs?: number;
  /** How soon after the spawn an exit still logs what Codex printed (default 10 s). */
  startupFailureWindowMs?: number;
  tracker?: Pick<ThreadTrackerDeps, 'retryMs' | 'ambiguityMs' | 'noIdentityMs'>;
  decisions?: Pick<CodexDecisionsDeps, 'replayWindowMs' | 'disconnectGraceMs' | 'confirmMs'>;
  /** Override the default 60,000 ms compaction confirmation timeout (tests). */
  compactTimeoutMs?: number;
}

/** A launch remi refuses, with the exit code `cli.ts` ends with (2 for arguments, 1 otherwise). */
export class CodexLaunchRefusal extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2,
  ) {
    super(message);
    this.name = 'CodexLaunchRefusal';
  }
}

export type CodexPreflight =
  | { ok: true; args: string[]; resumeThreadId: string | null; directory: string }
  | { ok: false; exitCode: 1 | 2; message: string };

/**
 * The message and exit code of an error a Codex launch may end in, or null for any other.
 * `cli.ts` prints it on the real stderr (a wrapper's console goes to the log, so a refusal
 * after boot would otherwise leave no trace on screen) and exits with the code.
 */

/**
 * The app-server client a delegated worker's agent input writes through (M1): the same
 * connection, except that it never names an active turn. `CodexTextWriter` lists the thread's
 * turns only to steer the one in progress; an empty list makes it refuse `busy` with nothing
 * sent, so an agent send can start a turn on an idle thread but never steer a running one.
 */
export function startOnlyClient(client: AppServerClient): AppServerClient {
  const startOnly: AppServerClient = Object.create(client);
  startOnly.request = <T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> =>
    method === 'thread/turns/list'
      ? Promise.resolve({ data: [] } as T)
      : client.request<T>(method, params, timeoutMs);
  return startOnly;
}

export function codexLaunchRefusal(error: unknown): { message: string; exitCode: 1 | 2 } | null {
  if (error instanceof CodexLaunchRefusal) {
    return { message: error.message, exitCode: error.exitCode };
  }
  // The store refuses to choose between two records of one thread (a race between two resumes,
  // or a store that already holds the thread twice).
  if (error instanceof AmbiguousSessionIdentityError)
    return { message: error.message, exitCode: 1 };
  return null;
}

/**
 * The command that resumes a Codex session from `remi --sessions`. `remi codex resume` runs
 * Codex in the current directory and the new record takes that directory as its project path,
 * so the line changes into the session's own first; the path and the id are each quoted as
 * one shell word, so pasting the line cannot run anything else (a thread id is a UUID by
 * the time it is stored, but it is printed from a file, so it is quoted anyway).
 */
export function codexResumeCommand(
  projectPath: string,
  threadId: string,
  profile?: string,
): string {
  return `cd ${shellQuote(projectPath)} && remi codex ${profile ? `--remi-profile ${shellQuote(profile)} ` : ''}resume ${shellQuote(threadId)}`;
}

/**
 * What the launch prints when an older remi is found on this machine, so
 * nobody learns the hazard from a lost session id (see the file header).
 */
export function olderRemiNotice(findings?: readonly OlderRemiFinding[]): string {
  return formatOlderRemiNotice(
    `remi codex: the Codex thread id is saved in sessions.json, and a remi older than ${IDENTITY_SHIM_MIN_VERSION} that writes that file later (remi --sessions, remi --resume, a restarted hub on an old binary) erases it, so \`remi codex resume\` could no longer find this session.`,
    findings,
  );
}

/** The message of the older-daemon refusal: each writer with its file and pid identity, the minimum version, the fix. */
export function legacyWriterRefusal(writers: readonly LegacyWriter[]): string {
  const lines = writers.map((w) => {
    const version = w.version === undefined ? 'no version recorded' : `version ${w.version}`;
    const file = w.file ?? 'an entry remi cannot name';
    return w.pidIdentity === 'verified'
      ? `  pid ${w.pid} (${w.source}, ${version}), recorded in ${file}`
      : `  pid ${w.pid} (${w.source}, ${version}), recorded in ${file}: unverified, so if that process is no longer a remi, delete ${file}`;
  });
  return [
    'remi codex will not start: an older remi is running, and it would erase the Codex session id from sessions.json the next time it writes that file.',
    ...lines,
    `Run \`remi stop --all\` for the live ones (it also ends interactive remi sessions), then start remi codex again. The first version that keeps the id is ${IDENTITY_SHIM_MIN_VERSION}; a version that does not parse, such as a PR-stamped build, counts as older.`,
  ].join('\n');
}

/**
 * The refusal for a resume of a thread a live remi session already holds, or null. Only an ACTIVE
 * holder matters: the purge in `list()` has already turned a dead process's record into history, and
 * the store refuses two active holders. A lookup that read the exited rows too would see the several
 * rows of one thread that every second resume leaves as an ambiguity, and refuse the third resume
 * until the purge. Used by the launch (`checkCodexLaunch`) and by the hub before it spawns a child for a
 * `resume` (#1179, H2), so the two say the same thing: the child's refusal reached a remote client
 * only as "Daemon process exited unexpectedly".
 */
export function heldThreadRefusal(sessionStore: SessionStore, threadId: string): string | null {
  const held = findHeldThread(sessionStore, threadId);
  if (held === null) return null;
  if (held.kind === 'ambiguous') return held.message;
  // For the person at the machine, with an address that can be pasted into a shell (P9).
  return `Codex thread ${threadId} is already open in remi session ${held.remiSessionId.slice(0, 8)} (port ${held.port}); attach to it with \`${localAttachCommand(held.port, held.remiSessionId)}\` or close it first.`;
}

/** Who holds a thread: a live session, or a store that cannot say (it holds two active records of it). */
export type HeldThread =
  | { readonly kind: 'held'; readonly remiSessionId: string; readonly port: number }
  | { readonly kind: 'ambiguous'; readonly message: string };

/**
 * The live session that holds `threadId`, or null. `heldThreadRefusal` words it for the person
 * at the machine; the hub reads the holder to put it in its own log and tells the client less
 * (#1204 round 2, P4).
 */
export function findHeldThread(sessionStore: SessionStore, threadId: string): HeldThread | null {
  try {
    const owner = sessionStore
      .list()
      .find((s) => s.harness === 'codex' && s.harnessSessionId === threadId && s.exitedAt === null);
    if (owner === undefined) return null;
    return { kind: 'held', remiSessionId: owner.remiSessionId, port: owner.port };
  } catch (error) {
    if (!(error instanceof AmbiguousSessionIdentityError)) throw error;
    return { kind: 'ambiguous', message: error.message };
  }
}

/**
 * Steps 1 and 2 of the launch, the working directory, and for a resume a check
 * that no live remi session already holds the thread: arguments, then the
 * older-daemon gate, then the directory (which must exist and be searchable),
 * with nothing written before any of them passes (the store is purged only
 * after the gate). `directory` in the result is the working directory as
 * `realpath` resolves it, the one identity matching compares against.
 */
export function checkCodexLaunch(
  deps: Pick<CodexLaunchDeps, 'legacyWriters' | 'sessionStore' | 'selection'>,
  userArgs: readonly string[],
  workingDirectory: string,
): CodexPreflight {
  const parsed = validateCodexArgs(userArgs, deps.selection?.model);
  if (!parsed.ok) return { ok: false, exitCode: 2, message: parsed.error };
  const writers = deps.legacyWriters();
  if (writers.length > 0) return { ok: false, exitCode: 1, message: legacyWriterRefusal(writers) };
  const cwd = resolveCodexWorkingDirectory(workingDirectory);
  if (!cwd.ok) return { ok: false, exitCode: 1, message: cwd.error };
  const threadId = parsed.resumeThreadId;
  if (threadId !== null) {
    const held = heldThreadRefusal(deps.sessionStore, threadId);
    if (held !== null) return { ok: false, exitCode: 1, message: held };
  }
  return { ok: true, args: parsed.args, resumeThreadId: threadId, directory: cwd.directory };
}

/**
 * Said at EVERY rotation (a `/new` in the TUI, or a plain codex window in the same directory that
 * looks like one): the session keeps its approval authority across the move, so the person is
 * told, each time, that approvals now come from the new thread. It is not a security boundary
 * (same user, same machine); it is only never silent.
 */
const ROTATION_MESSAGE = 'remi now follows a new Codex thread; approvals come from it';

/** What the link notices say of the session itself: it works in the terminal, or `remi attach` shows it. */
const linkUnavailableMessage = (words: TerminalWords): string =>
  `remi cannot reach the shared Codex app-server, so its status here is not updating; ${words.works}.`;
/** Said instead when the socket was found but refused: the cause is a fixable permission. */
const linkUntrustedMessage = (words: TerminalWords): string =>
  `remi will not connect to the shared Codex app-server: its control directory is not private (the remi log says which); ${words.works}.`;
/** How long after its start a session with no thread may still be the one a new thread is for. */
const FIRST_THREAD_WINDOW_MS = 60_000;
const DEFAULT_LINK_WATCHDOG_MS = 30_000;
/** A link counts as up, and the watchdog is canceled, once it has stayed up this long (the client's own `stableMs`). */
const DEFAULT_LINK_STABLE_MS = 5_000;
/** How soon after the spawn an exit still counts as a startup failure (`startup-output.ts`). */
const DEFAULT_STARTUP_FAILURE_WINDOW_MS = 10_000;

/** The session's status from its thread and its descendants: waiting beats thinking beats idle. */
function aggregateStatus(statuses: Iterable<ThreadStatus>): AgentStatus {
  let busy = false;
  for (const status of statuses) {
    if (status.type !== 'active') continue;
    if (status.activeFlags.length > 0) return 'waiting';
    busy = true;
  }
  return busy ? 'thinking' : 'idle';
}

export function createCodexSession(
  deps: CodexLaunchDeps,
  ctx: HarnessLaunchContext,
): HarnessSession {
  const { sessionId, workingDirectory, messageApi } = ctx;
  const log = (message: string): void => deps.log(`[Codex] ${message}`);
  // Where the person looks and answers (G12): the terminal of a wrapper session; for one a hub or
  // `remi codex --daemon` runs there is none, and `remi attach` names this session. Read when a
  // message is made, since the port settles after the session is built.
  const words = (): TerminalWords =>
    ctx.passThrough ? TERMINAL : attachWords(deps.wsPort(), sessionId);

  const checked = checkCodexLaunch(deps, ctx.extraArgs, workingDirectory);
  if (!checked.ok) throw new CodexLaunchRefusal(checked.message, checked.exitCode);
  const cwd = { directory: checked.directory };

  try {
    deps.bindingStore.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: null,
      harness: 'codex',
      harnessSessionId: checked.resumeThreadId,
      projectPath: workingDirectory,
      port: deps.currentPort(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      ...deps.profileMetadata,
    });
  } catch (error) {
    // Another session took the thread between the check above and this write: a refusal,
    // not a crash.
    const refusal = codexLaunchRefusal(error);
    if (refusal) throw new CodexLaunchRefusal(refusal.message, refusal.exitCode);
    throw error;
  }

  // The statuses of the tracked thread and its descendants, and the one the session last reported.
  const statuses = new Map<string, ThreadStatus>();
  let reported: AgentStatus | null = null;
  const publish = (): void => {
    const next = link.asyncQuestions?.hasMainHold()
      ? 'waiting'
      : aggregateStatus(statuses.values());
    if (next === reported) return;
    reported = next;
    try {
      messageApi.handleStatusChange(next);
    } catch (error) {
      log(`could not report the status (${error instanceof Error ? error.name : typeof error})`);
    }
  };

  // The tracked thread's id, as far as this session knows it (a resume names it up front).
  let trackedId: string | null = checked.resumeThreadId;
  let chatEpoch: object = {};
  // What a headless Codex printed before this session bound a thread, for the one log line a
  // startup failure gets (`startup-output.ts`: bounded, redacted, escaped, the log's only exception
  // to "no cwd, no full thread id"). A wrapper session's PTY is the person's own terminal, where
  // the error is already on screen, so only a headless one captures.
  const startupOutput = new StartupOutput();
  let identified = false;
  let spawnedAt: number | null = null;
  const startupSink: PtyOutputSink = {
    process: (text) => {
      // #1773: PTY output is activity while the app-server binding is starting.
      messageApi.noteWorkEvent({ type: 'activity' });
      if (!ctx.passThrough && !identified) startupOutput.push(text);
    },
    // Runs when the PTY exits. A stop remi asked for (the registry no longer holds the session) or a
    // dispose that came first is not Codex dying, and a named thread has already emptied the buffer.
    flush: () => {
      const elapsedMs = performance.now() - (spawnedAt ?? Number.NEGATIVE_INFINITY);
      const ours = !disposed && deps.sessionRegistry.getSession(sessionId) !== undefined;
      const inWindow =
        elapsedMs <= (deps.startupFailureWindowMs ?? DEFAULT_STARTUP_FAILURE_WINDOW_MS);
      if (ours && inWindow && !startupOutput.isEmpty()) {
        log(
          `exited with code ${pty.processExitCode} ${Math.round(elapsedMs)} ms after it started, before it named a thread; its first output (the first and last ${STARTUP_PIECE_CHARS} characters, redacted and escaped): ${startupOutput.line([workingDirectory, cwd.directory])}`,
        );
      }
      startupOutput.clear();
    },
  };
  /** Forget what the subagents were doing: the link that told us is gone, or the thread is. */
  const dropDescendantStatuses = (): void => {
    let dropped = false;
    for (const id of [...statuses.keys()]) {
      if (id !== trackedId) dropped = statuses.delete(id) || dropped;
    }
    // Nothing dropped, nothing to say: a first `ready` must not turn "unknown" into "idle".
    if (dropped) publish();
  };

  // The tracker needs the client and the client's events need the tracker, so the events
  // reach it through this holder (nothing arrives before `client.start()`).
  const link: {
    tracker?: ThreadTracker;
    asyncQuestions?: CodexAsyncQuestions;
    pty?: { readonly isRunning: boolean };
  } = {};
  let pendingBinding: string | null = null;
  let lastControlsReady = false;
  const isControlsReady = () =>
    !disposed &&
    (link.pty?.isRunning ?? false) &&
    client.state === 'ready' &&
    ((trackedId !== null && link.tracker?.role(trackedId) === 'main') || pendingBinding !== null);
  const notifyControlsCapabilityIfChanged = () => {
    const next = isControlsReady();
    if (next === lastControlsReady) return;
    lastControlsReady = next;
    deps.onControlsCapabilityChanged?.(sessionId);
  };
  // Set first by dispose(): stopping the client reports a drop, which must not re-arm the watchdog.
  let disposed = false;
  /** Why the last attempt to find the socket failed, to word the watchdog's notice. */
  let socketError: unknown;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  const cancelWatchdog = (): void => {
    clearTimeout(watchdog);
    watchdog = undefined;
  };
  /** A system-sender message to the clients; a failure to send it is logged, never thrown. */
  const sendSystemMessage = (content: string): void => {
    const stamp = now();
    const message: Message = {
      id: generateId(),
      sessionId,
      sender: 'system',
      content,
      createdAt: stamp,
      state: 'sent',
      stateChangedAt: stamp,
      isEditing: false,
    };
    try {
      messageApi.handleMessage(message);
    } catch (error) {
      log(`could not send the notice (${error instanceof Error ? error.name : typeof error})`);
    }
  };
  const armWatchdog = (): void => {
    if (warned || watchdog !== undefined) return;
    watchdog = setTimeout(() => {
      warned = true;
      log(
        'the shared app-server is not reachable; the session continues as a plain terminal session',
      );
      sendSystemMessage(
        socketError instanceof UntrustedSocketError
          ? linkUntrustedMessage(words())
          : linkUnavailableMessage(words()),
      );
    }, deps.linkWatchdogMs ?? DEFAULT_LINK_WATCHDOG_MS);
  };

  const DEFAULT_COMPACT_TIMEOUT_MS = 60_000;
  let unconfirmedCompaction: { threadId: string; dispatchedAt: number } | null = null;
  let modernCompactionObserved = false;
  const completedCompactions = new Set<string>();
  let activeCompaction: {
    readonly threadId: string;
    readonly epoch: object;
    dispatchedAt: number | null;
    settle: (outcome: CompactionOutcome) => void;
    cancel: () => void;
  } | null = null;
  const handleCompactionNotification = (method: string, params: unknown): void => {
    if (method !== 'item/completed' && method !== 'thread/compacted') return;
    if (typeof params !== 'object' || params === null) return;
    const record = params as Record<string, unknown>;
    const threadId = record['threadId'];
    if (typeof threadId !== 'string' || link.tracker?.role(threadId) !== 'main') return;
    const waiter = activeCompaction;
    const unconfirmed = unconfirmedCompaction?.threadId === threadId ? unconfirmedCompaction : null;
    if (method === 'item/completed') {
      const item = record['item'] as { type?: unknown; id?: unknown } | null;
      if (
        item?.type !== 'contextCompaction' ||
        typeof item.id !== 'string' ||
        !item.id ||
        item.id.length > 200 ||
        completedCompactions.has(item.id)
      )
        return;
      modernCompactionObserved = true;
      if (completedCompactions.size >= 128) {
        const first = completedCompactions.values().next();
        if (!first.done) completedCompactions.delete(first.value);
      }
      completedCompactions.add(item.id);
      const completedAt = record['completedAtMs'];
      const dispatchedAt = unconfirmed?.dispatchedAt ?? waiter?.dispatchedAt;
      if (
        dispatchedAt != null &&
        typeof completedAt === 'number' &&
        (!Number.isSafeInteger(completedAt) || completedAt < dispatchedAt)
      )
        return;
    } else if (modernCompactionObserved) {
      // Older app-servers send only the deprecated notification, without an item id.
      return;
    }
    if (unconfirmed) {
      unconfirmedCompaction = null;
      return;
    }
    if (waiter?.dispatchedAt != null && waiter.threadId === threadId && waiter.epoch === chatEpoch)
      waiter.settle({ outcome: 'completed' });
  };

  const client = new AppServerClient(
    {
      socketPath: () => {
        try {
          const found = resolveCodexSocketPath(deps.env());
          socketError = undefined;
          return found;
        } catch (error) {
          socketError = error;
          throw error;
        }
      },
      clientInfo: { name: 'remi', title: null, version: deps.remiVersion },
      log,
      ...deps.appServer,
    },
    (event) => {
      if (disposed) return;
      if (event.type === 'ready') {
        chatEpoch = {};
        dropDescendantStatuses();
        // A link that accepts and drops within a few seconds is not up: only one that stays up
        // for linkStableMs cancels the watchdog, so a flapping link still gets its notice.
        clearTimeout(stableTimer);
        stableTimer = setTimeout(cancelWatchdog, deps.linkStableMs ?? DEFAULT_LINK_STABLE_MS);
        const version = /^[^\s/]+\/(\d[^\s]*)/.exec(event.userAgent)?.[1];
        if (version !== undefined) log(`app-server ${version}`);
        link.tracker?.handleReady();
        controls.ready();
      } else if (event.type === 'disconnected') {
        if (activeCompaction?.dispatchedAt != null)
          unconfirmedCompaction = {
            threadId: activeCompaction.threadId,
            dispatchedAt: activeCompaction.dispatchedAt,
          };
        activeCompaction?.settle({ outcome: 'not_confirmed' });
        deps.onContextUsage?.(sessionId, undefined);
        controls.disconnected();
        usage?.disconnected();
        chatEpoch = {};
        clearTimeout(stableTimer);
        dropDescendantStatuses();
        decisions.handleDisconnected();
        link.asyncQuestions?.forceRelease(false);
        link.tracker?.handleDisconnected();
        notifyControlsCapabilityIfChanged();
        armWatchdog();
      } else if (event.type === 'notification') {
        if (
          event.method === 'thread/tokenUsage/updated' &&
          trackedId &&
          link.tracker?.role(trackedId) === 'main'
        ) {
          const report = event.params as {
            threadId?: unknown;
            tokenUsage?: { last?: { totalTokens?: unknown }; modelContextWindow?: unknown };
          } | null;
          if (report?.threadId === trackedId) {
            const usage = {
              usedTokens: report.tokenUsage?.last?.totalTokens,
              windowTokens: report.tokenUsage?.modelContextWindow,
              observedAt: Date.now(),
            };
            deps.onContextUsage?.(sessionId, isContextUsage(usage) ? usage : undefined);
          }
        }
        controls.notification(event.method, event.params);
        usage?.notification(event.method, event.params);
        // #1773: app-server notifications are Codex's session activity stream.
        messageApi.noteWorkEvent({ type: 'activity' });
        link.tracker?.handleNotification(event.method, event.params);
        link.asyncQuestions?.handleNotification(event.method, event.params);
        turns?.handleNotification(event.method, event.params);
        chat.handleNotification(event.method, event.params);
        handleCompactionNotification(event.method, event.params);
        if (event.method === 'serverRequest/resolved') {
          const resolved = parseResolved(event.params);
          if (resolved !== null) decisions.handleResolved(resolved);
        }
      } else if (event.type === 'serverRequest') {
        // Only `CodexDecisions` may answer one, and only a card's own option.
        decisions.handleServerRequest({ id: event.id, method: event.method, params: event.params });
      }
    },
  );
  const controls = codexSessionControls({
    client,
    effort: deps.selection?.effort,
    publish: (value) => deps.onControlsChanged?.(sessionId, value),
    notice: sendSystemMessage,
  });
  if (checked.resumeThreadId !== null) controls.bind(checked.resumeThreadId);
  const usage = deps.usage ? createAccountUsage(client, deps.usage, log) : undefined;
  const decisions = new CodexDecisions({
    sessionId,
    sessionDirectory: cwd.directory,
    client,
    sessionRegistry: deps.sessionRegistry,
    present: (question) => {
      // Codex takes the answer as a JSON-RPC response; a terminal-only card is stamped none.
      messageApi.handleQuestion(question, { held: true, answerPath: 'structured' });
    },
    onQuestionResolved: deps.onQuestionResolved,
    threadRole: (threadId) => link.tracker?.role(threadId) ?? null,
    log,
    notice: sendSystemMessage,
    terminal: words,
    ...deps.decisions,
  });
  // A card whose request is pending (actionable or terminalOnly) is not evicted by the pending-question cap.
  deps.sessionRegistry.setQuestionEvictionGuard(
    sessionId,
    (id) => decisions.isPinned(id) || link.asyncQuestions?.isHeld(id) === true,
  );
  // The session's chat: its history is read from the app-server on a client's request
  // (`HarnessSession.chat`), and each item that completes on its thread goes to every client.
  const chat = createCodexChat({
    sessionId,
    client,
    threadId: () => trackedId,
    threadRole: (threadId) => link.tracker?.role(threadId) ?? null,
    messageApi,
    // The flag is set first in dispose(), before the chat's own: a send in between is dropped here.
    sendAndRecord: (message) => {
      if (!disposed) ctx.sendAndRecord(message);
    },
    log,
    questionEpoch: () => (!disposed && client.state === 'ready' ? chatEpoch : null),
    onQuestionHistory: (threadId, history) => link.asyncQuestions?.reconcile(threadId, history),
  });
  // How each turn of the session's own thread ended (`turn/completed`), reported to the daemon's sink.
  const turns =
    deps.turnEvents === undefined && usage === undefined
      ? undefined
      : createCodexTurns({
          sessionId,
          // Turn deduplication also drives usage when no notification sink is configured.
          sink: deps.turnEvents ?? {
            turnCompleted: () => {},
            turnFailed: () => {},
            turnSucceeded: () => {},
          },
          threadRole: (threadId) => link.tracker?.role(threadId) ?? null,
          log,
          onMainTurnCompleted: () => {
            if (usage)
              void usage
                .turnCompleted()
                .then((current) => {
                  if (current) deps.usage?.onTurnReadSettled?.(sessionId);
                })
                .catch(() => log('usage turn observer unavailable'));
          },
        });
  const tracker = new ThreadTracker({
    client,
    sessionCwd: cwd.directory,
    // Taken at construction: `start()` follows within milliseconds, and the tracker allows 5 s.
    spawnedAtMs: Date.now(),
    expectedThreadId: checked.resumeThreadId,
    // This session's own record is no special case: a thread it holds is the tracker's own, and the
    // tracker never takes a thread twice.
    claimedByOthers: () =>
      new Set(
        deps.sessionStore
          .list()
          .filter(
            (s) =>
              !isClaudeRecord(s) && s.exitedAt === null && typeof s.harnessSessionId === 'string',
          )
          .map((s) => s.harnessSessionId as string),
      ),
    // A new thread in this directory may be another live session's. A first bind is in the way of
    // a sibling that has no thread yet and is still inside its first-thread window; a rotation
    // is in the way of any sibling, bound or not, because a `/new` frame cannot be attributed.
    // The store's purge (in `list()`) has already dropped the dead.
    siblingInDirectory: (rotating) =>
      deps.sessionStore.list().some((s) => {
        if (isClaudeRecord(s) || s.exitedAt !== null || s.remiSessionId === sessionId) return false;
        const there = resolveCodexWorkingDirectory(s.projectPath);
        if (!(there.ok && there.directory === cwd.directory)) return false;
        if (rotating) return true;
        if (s.harnessSessionId !== undefined && s.harnessSessionId !== null) return false;
        // Fails closed: a start time that cannot be read counts as a start a moment ago.
        return !(Date.now() - Date.parse(s.startedAt) >= FIRST_THREAD_WINDOW_MS);
      }),
    notice: sendSystemMessage,
    terminal: words,
    onIdentity: (threadId) => {
      pendingBinding = threadId;
      try {
        deps.bindingStore.updateHarnessIdentity(sessionId, 'codex', threadId);
      } catch (error) {
        if (error instanceof AmbiguousSessionIdentityError) {
          // Another session took THIS thread between the tracker's check and this write. A refusal
          // over some other thread's two holders is the store's trouble, not a claim on this one.
          if (error.identity === 'codex' && error.value === threadId) {
            throw new ThreadClaimedError(threadId);
          }
          log(`the store refused the write over another record: ${error.message}`);
        }
        throw error;
      } finally {
        pendingBinding = null;
      }
      // What the old thread's descendants were doing says nothing about the new one. On a
      // rotation say so now, since a new thread whose frame carries no status would republish
      // nothing; a first identity has nothing stale to clear, and "unknown" is not "idle".
      const rotating = trackedId !== null;
      trackedId = threadId;
      // updateHarnessIdentity already triggered the scoped hello_ack refresh with pendingBinding set.
      lastControlsReady = !disposed && (link.pty?.isRunning ?? false) && client.state === 'ready';
      deps.onContextUsage?.(sessionId, undefined);
      controls.bind(threadId);
      chatEpoch = {};
      identified = true;
      startupOutput.clear();
      statuses.clear();
      if (rotating) {
        unconfirmedCompaction = null;
        completedCompactions.clear();
        activeCompaction?.settle({
          outcome: 'failed',
          code: 'unavailable',
          reason: 'Session rotated to a new thread before compaction completed.',
        });
        // The old thread's cards are not this session's any more, and must not be answered.
        // The harness moved to a new thread (#1235).
        decisions.forceRelease('the session moved to a new thread', 'harness');
        link.asyncQuestions?.forceRelease();
        sendSystemMessage(ROTATION_MESSAGE);
        publish();
      }
    },
    onStatus: (threadId, status) => {
      // Only an active thread counts, so only an active one is kept.
      if (status.type === 'active') statuses.set(threadId, status);
      else statuses.delete(threadId);
      publish();
    },
    // Live chat items are held from the moment the request is sent, not from its success: the
    // app-server may write an item right behind the response, in one chunk, and the client hands
    // over every frame of a chunk before a callback of the response runs.
    onAttaching: () => {
      usage?.disconnected();
      chat.attaching();
    },
    onAttachFailed: () => chat.attachFailed(),
    onAttached: () => {
      controls.attached();
      usage?.attached();
      notifyControlsCapabilityIfChanged();
      try {
        decisions.handleReattached();
      } finally {
        // What completed before this attach is never announced live (the first prompt of a new
        // thread, anything between a drop and a re-attach): read it once now, and end the hold
        // `onAttaching` began, whatever the line above did. It never rejects.
        void chat.catchUp();
      }
    },
    log,
    ...deps.tracker,
  });
  link.tracker = tracker;

  const chatContext = () =>
    !disposed && client.state === 'ready' && trackedId && tracker.role(trackedId) === 'main'
      ? { threadId: trackedId, epoch: chatEpoch }
      : null;
  const chatBlocked = () =>
    decisions.blocksStructuredChat() || link.asyncQuestions?.hasMainHold() === true;
  const textWriter = new CodexTextWriter({
    client,
    current: chatContext,
    blocked: chatBlocked,
    beforeInput: controls.beforeInput,
  });
  // M1: a delegated worker's agent input starts turns only; the human path keeps `textWriter`.
  const agentWriter = new CodexTextWriter({
    client: startOnlyClient(client),
    beforeInput: controls.beforeInput,
    current: chatContext,
    blocked: chatBlocked,
  });
  const questionWriter = new CodexTextWriter({
    client,
    beforeInput: controls.beforeInput,
    current: chatContext,
    blocked: () => decisions.blocksStructuredChat(),
  });
  const asyncQuestions = new CodexAsyncQuestions({
    sessionId,
    current: chatContext,
    writer: questionWriter,
    registry: deps.sessionRegistry,
    present: (question) =>
      messageApi.handleQuestion(question, { held: true, answerPath: 'structured' }),
    resolved: deps.onQuestionResolved,
    notice: sendSystemMessage,
    log,
    changed: () => {
      if (!disposed) publish();
    },
  });
  link.asyncQuestions = asyncQuestions;
  const decisionChannel: DecisionChannel = {
    requiresAnswerCommit: (id) => asyncQuestions.owns(id),
    answerValidity: (id) =>
      asyncQuestions.owns(id) ? asyncQuestions.answerValidity(id) : decisions.answerValidity(id),
    answerHeld: (id, answer, commit) =>
      asyncQuestions.owns(id)
        ? asyncQuestions.answerHeld(id, answer, commit)
        : decisions.answerHeld(id, answer, commit),
    retireQuestion: (id) => {
      asyncQuestions.retireQuestion(id);
      decisions.retireQuestion(id);
    },
    isHeld: (id) => asyncQuestions.isHeld(id) || decisions.isHeld(id),
    hasMainHold: () => asyncQuestions.hasMainHold() || decisions.hasMainHold(),
    hasOpenHookPrompt: () => asyncQuestions.hasMainHold() || decisions.hasOpenHookPrompt(),
    noteTerminalEscape: () => decisions.noteTerminalEscape(),
    forceRelease: (reason) => ({
      resolved: asyncQuestions.forceRelease().resolved + decisions.forceRelease(reason).resolved,
    }),
  };

  const pty = createPtySessionForSession(
    {
      sessionRegistry: deps.sessionRegistry,
      sessionStore: deps.sessionStore,
      liveSessionsRegistry: deps.liveSessionsRegistry,
      outputSink: startupSink,
      onConsumerEnded: () => {
        activeCompaction?.settle({
          outcome: 'failed',
          code: 'unavailable',
          reason: 'Session exited before compaction completed.',
        });
      },
      wsPort: deps.wsPort(),
      sendMessage: ctx.sendMessage,
      cleanup: deps.cleanup,
      ...(ctx.onLocalWriteDetach !== undefined && {
        onLocalWriteDetach: ctx.onLocalWriteDetach,
      }),
    },
    {
      sessionId,
      workingDirectory,
      // Host arguments (M1) precede the validated ones: those may end with `--` and prompt words.
      extraArgs: [
        '--no-alt-screen',
        ...(ctx.hostArgs ?? []),
        ...(deps.selection?.model === undefined ? [] : [`--model=${deps.selection.model}`]),
        ...checked.args,
      ],
      passThrough: ctx.passThrough,
      // Codex's inline mode manages its own scroll regions; the reserved status row was built for Claude's.
      reservedRows: 0,
      launch: {
        command: 'codex',
        childEnv: deps.completeEnv ? deps.env() : {},
        completeEnv: deps.completeEnv ?? false,
      },
    },
  );
  link.pty = pty;

  return {
    pty,
    decisions: decisionChannel,
    chat,
    ...(usage && { usage: { billing: usage.billing, read: usage.read } }),
    structuredChat: { context: () => chatContext()?.epoch ?? null },
    input: createCodexInput({ writer: textWriter, current: chatContext, blocked: chatBlocked }),
    agentChat: {
      context: () => chatContext()?.epoch ?? null,
      submit: (request, guard, commit) =>
        agentWriter.send(
          { id: request.id, threadId: request.binding.harnessSessionId, text: request.content },
          guard,
          commit,
        ),
    },
    actionContext: () => chatEpoch,
    canUpdateSessionControls: isControlsReady,
    updateSessionControls: (request, guard) => {
      const epoch = chatEpoch;
      const binding = trackedId;
      return controls.update(
        request,
        () =>
          !disposed &&
          pty.isRunning &&
          client.state === 'ready' &&
          epoch === chatEpoch &&
          binding !== null &&
          trackedId === binding &&
          tracker.role(binding) === 'main' &&
          guard(),
        () => binding !== null && statuses.get(binding)?.type === 'active',
      );
    },
    readBrief: (binding, signal) => {
      const epoch = chatEpoch;
      const current = () =>
        !disposed &&
        epoch === chatEpoch &&
        client.state === 'ready' &&
        trackedId === binding &&
        link.tracker?.role(binding) === 'main';
      return readCodexBrief(client, binding, signal, current);
    },
    compact: async (
      request: CompactionRequest,
      guard: (phase: 'text' | 'enter') => CompactionGuardResult,
    ): Promise<CompactionOutcome> => {
      if (
        disposed ||
        !pty.isRunning ||
        client.state !== 'ready' ||
        trackedId === null ||
        tracker.role(trackedId) !== 'main'
      ) {
        return {
          outcome: 'refused',
          code: 'unavailable',
          reason: 'Codex session is not ready for compaction.',
        };
      }
      if (activeCompaction !== null || trackedId === unconfirmedCompaction?.threadId) {
        return {
          outcome: 'refused',
          code: 'already_running',
          reason: 'A compaction is already in progress for this session.',
        };
      }
      const precheck = guard('text');
      if (!precheck.ok) {
        return { outcome: 'refused', code: precheck.code, reason: precheck.reason };
      }
      if (decisions.blocksStructuredChat() || link.asyncQuestions?.hasMainHold() === true) {
        return {
          outcome: 'refused',
          code: 'prompt_up',
          reason:
            'A prompt or approval is waiting in this session; answer or dismiss it before compacting.',
        };
      }
      const targetThreadId = trackedId;
      let resolveWaiter!: (outcome: CompactionOutcome) => void;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const waiterPromise = new Promise<CompactionOutcome>((resolve) => {
        resolveWaiter = resolve;
      });
      const cleanupWaiter = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (activeCompaction === waiter) activeCompaction = null;
      };
      const waiter = {
        threadId: targetThreadId,
        epoch: chatEpoch,
        dispatchedAt: null as number | null,
        settle: (outcome: CompactionOutcome) => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          resolveWaiter(outcome);
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
        },
      };
      activeCompaction = waiter;
      try {
        let rpc: Promise<unknown> | undefined;
        const send = () => {
          const sentAt = Date.now();
          rpc = client.request('thread/compact/start', { threadId: targetThreadId });
          waiter.dispatchedAt = sentAt;
        };
        if (!request.commit) send();
        else if (!request.commit(send)) {
          waiter.cancel();
          return { outcome: 'refused', code: 'not_attached' };
        }
        await rpc;
      } catch (error) {
        if (settled) return waiterPromise;
        waiter.cancel();
        if (error instanceof AppServerRpcError) {
          return {
            outcome: 'failed',
            code: 'rejected',
            reason: 'Codex rejected the compaction request.',
          };
        }
        if (waiter.dispatchedAt !== null)
          unconfirmedCompaction = { threadId: targetThreadId, dispatchedAt: waiter.dispatchedAt };
        return {
          outcome: 'not_confirmed',
          reason: 'Codex app-server disconnected or timed out during compaction.',
        };
      }
      if (!settled) {
        const timeoutMs = request.timeoutMs ?? deps.compactTimeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
        timer = setTimeout(() => {
          if (waiter.dispatchedAt !== null)
            unconfirmedCompaction = { threadId: targetThreadId, dispatchedAt: waiter.dispatchedAt };
          waiter.settle({
            outcome: 'not_confirmed',
            reason:
              'No compaction completion was confirmed within 60 seconds; the outcome is unknown.',
          });
        }, timeoutMs);
        timer.unref?.();
      }
      return waiterPromise;
    },
    acceptsTypedChat: false,
    start: async () => {
      spawnedAt = performance.now();
      await pty.start();
      client.start();
      armWatchdog();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      deps.onContextUsage?.(sessionId, undefined);
      controls.close();
      activeCompaction?.settle({
        outcome: 'failed',
        code: 'unavailable',
        reason: 'Session closed before compaction completed.',
      });
      usage?.close();
      chatEpoch = {};
      textWriter.close();
      agentWriter.close();
      questionWriter.close();
      asyncQuestions.dispose();
      clearTimeout(stableTimer);
      cancelWatchdog();
      tracker.dispose();
      client.stop();
      decisions.dispose();
      // Drops what the chat holds, and stops it from building a message: a message is built through
      // the session's MessageAPI, which sends structured output on a path `disposed` cannot stop.
      chat.dispose();
    },
  };
}
