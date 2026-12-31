/**
 * The harness seam (epic #1161, phase 2 #1163): what the daemon asks of the
 * agent CLI it wraps, behind one descriptor so a second harness has a place to
 * plug in. Claude Code (`ClaudeHarness`) is the default implementation, and wiring
 * it in changed nothing the daemon does or emits (ADR 0032); Codex
 * (`CodexHarness`: status and approval cards, no typed chat) is the second (ADR 0033).
 *
 * One daemon hosts one session, so the harness is a per-daemon singleton: it
 * is constructed once in `cli.ts` and handed to the handler factories as a
 * dependency, never looked up per session.
 *
 * This file is harness-neutral: it must not import a Claude-specific module
 * (`hooks/`, `permission-relay/`, `parser/`, `transcript/`);
 * `tests/harness/harness-boundary.test.ts` enforces it. Every member below
 * has a production caller; members that nothing calls yet (a launch command,
 * the harness id) are added by the phase that first needs them, not before.
 */

import type {
  ChatMediaItem,
  ChatMediaType,
  CompactResultCode,
  CompactResultOutcome,
  ComposerClearOutcome,
  ComposerModelSelection,
  ProtocolMessage,
  QuestionOption,
  SessionControls,
  SessionControlsAppliedOn,
  SessionControlsUpdateCode,
  SessionControlsUpdateOutcome,
  SessionModelChoice,
  TranscriptContentMessage,
  UUID,
} from '@remi/shared';
import type { ChatSubmitOutcome, ChatSubmitRequest } from '@remi/shared';

import type { MessageAPI } from '../api/message-api.ts';
import type { CodexPatch } from '../profiles/usage-store.ts';
import type { PTYSession } from '../pty/index.ts';
export type { CodexPatch, CodexWindow } from '../profiles/usage-store.ts';
import type { AnswerCommit, AnswerValidity, HeldAnswer, HeldAnswerOutcome } from './decision.ts';

/**
 * Everything one session launch needs from the neutral shell in `cli.ts`
 * (`createNewSession`), which builds the message API first because it is not
 * the harness's: the harness wires its own detection into it. Phase 3, #1164.
 */
export interface HarnessLaunchContext {
  /** The remi session id this launch is for (not the harness's own id). */
  readonly sessionId: UUID;
  readonly workingDirectory: string;
  /** CLI arguments for the harness's command, before any binding injection. */
  readonly extraArgs: string[];
  /** True when the PTY is attached to a local terminal (wrapper mode). */
  readonly passThrough: boolean;
  /** Rows the wrapper reserves for its status bar; 0 gives the child all of them. */
  readonly reservedRows: number;
  readonly messageApi: MessageAPI;
  /** Send a message to clients and record it for replay under the primary session id. */
  readonly sendAndRecord: (message: ProtocolMessage) => void;
  /** Forward an outgoing message to the connection layer. */
  readonly sendMessage: (sessionId: UUID, message: ProtocolMessage) => void;
  /** Wrapper teardown hook run on local terminal write failure (#1885). */
  readonly onLocalWriteDetach?: () => void;
  /**
   * Harness arguments the HOST adds after the caller's arguments were validated (M1: a delegated
   * parent's MCP wiring and posture flags, a delegated worker's posture flags). They arrive over
   * the hub's private launch channel, never from a client request.
   */
  readonly hostArgs?: readonly string[] | undefined;
  /** The harness's decoded terminal output, for a delegated worker's readiness read (M1). */
  readonly observeOutput?: ((text: string) => void) | undefined;
}

/**
 * What the daemon reads off a harness's rendered screen to guard an answer it
 * is about to type (Claude: the `QuestionPresenceTracker`). The
 * `ScreenObserver` and `PromptUpScreen` reads in `cli/handlers/` are the
 * consumers; this declares the same three methods from the harness side.
 */
export interface DecisionScreen {
  isPromptCurrent(questionId: string, ptyText?: string): boolean;
  isPromptObservedOnPTY(): boolean;
  observedPromptOptions(): readonly QuestionOption[] | null;
}

/**
 * How a session's pending decisions (permission prompts, questions, plan
 * approvals) are answered and watched. The member names are those of the
 * Claude permission gate's handle (`SessionGateHandle`), so the answer, chat
 * and Stop handlers that read them (`gateAnswerDeps`, `promptUpDeps`,
 * `trackerScreenDeps`) take it unchanged. A harness with nothing held reads
 * as: nothing held, nothing to retire, `unknown` for any answer.
 */
export interface DecisionChannel {
  /** The current card's answer window; delivery cannot extend it (#1200). */
  answerValidity(questionId: UUID): AnswerValidity;
  /** Apply a phone answer to a held prompt; `unknown` when none is held for it. */
  answerHeld(
    questionId: UUID,
    answer: HeldAnswer,
    commit?: AnswerCommit,
  ): HeldAnswerOutcome | Promise<HeldAnswerOutcome>;
  /** New async replies require current device authority at their eventual input effect. */
  requiresAnswerCommit?(questionId: UUID): boolean;
  /** Another path already removed and dismissed `questionId`; stop tracking it. */
  retireQuestion(questionId: UUID): void;
  /** Is `questionId`'s prompt held for the phone? */
  isHeld(questionId: UUID): boolean;
  /** Is a main-agent prompt held, with its dialog on screen? */
  hasMainHold(): boolean;
  /** Is a hook-backed dialog on screen, or possibly so (held or waiting in the terminal)? */
  hasOpenHookPrompt(): boolean;
  /** Does the program itself report a prompt, or may its terminal show one? Part of `promptUpFor`. */
  readonly reportsBlocked?: (() => boolean) | undefined;
  /** A bare Escape reached the terminal through remi: resolve the main agent's waiting prompts. */
  noteTerminalEscape(): void;
  /** The `remi unstick` escape: resolve and dismiss every open escalation. */
  forceRelease(reason: string): { resolved: number };
  /** The rendered-screen reads, when the harness has a screen to read. */
  readonly screen?: DecisionScreen | undefined;
}

/**
 * Where a replayed history entry's `createdAt` came from (M2, RV-M2-r2 #5). `timed: false` means
 * the history carried no usable time for it and the harness put a stand-in there (Codex uses the
 * reload time), so the entry must not be ordered against other rows by that time. Absent means
 * the time is the entry's own.
 */
export interface HistoryEntryOrigin {
  readonly timed: boolean;
}

/** The bytes of one image as the history has them, not checked, or why there are none. */
export type HarnessMediaRead =
  | { readonly bytes: Uint8Array; readonly mediaType: ChatMediaType }
  | 'gone'
  | 'unsupported'
  | 'too_large';

/**
 * The images in one reading of a session's history (ADR 0054): what each entry has, and the bytes
 * of one. A `ref` is the harness's own; `read` finds it only in this history and never as a path.
 */
export interface HarnessMedia {
  /** The transcript file, if there is one. This counts only while a history load reads the same. */
  readonly filePath?: string;
  /** Oldest first. It grows while the history is read, and with a live session. */
  readonly items: readonly ChatMediaItem[];
  item(ref: string): ChatMediaItem | undefined;
  /** False once the history that they were found in is another one, or gone. */
  isCurrent(): boolean;
  read(ref: string): Promise<HarnessMediaRead>;
}

/** History from a harness's session or transcript file. The harness sends live updates separately. */
export interface HarnessChat {
  /**
   * Replay the session's history oldest first through `emit`, one `transcript_content` per
   * message, as pages arrive. Resolves with the number of messages emitted; rejects when the
   * history cannot be read (what was emitted before stays emitted).
   */
  readHistory(
    emit: (message: TranscriptContentMessage, origin?: HistoryEntryOrigin) => void,
  ): Promise<number>;
  /** The images of that history, complete once `readHistory` has returned. Absent: none are served. */
  readonly media?: HarnessMedia;
}

export type TranscriptFileReader = (sessionId: UUID, filePath: string) => HarnessChat;

/** Structured input never types an Enter into an unreadable harness modal (#1207). */
export interface HarnessStructuredChat {
  /** Replaced on runtime/link/main-thread change; null while the writer is unavailable. */
  context(): object | null;
  /** The host owns the final synchronous authorization check and actual send together. */
  submit(
    request: ChatSubmitRequest,
    guard: () => boolean,
    commit: (send: () => void) => boolean,
  ): Promise<ChatSubmitOutcome>;
}

/**
 * Whether a session takes a message now. `busy` is a turn that a message may not join, `prompt_up` a
 * question that waits for an answer, and `tui_busy` text that a person left in the message box.
 */
export type InputReadiness =
  | 'ready'
  | 'starting'
  | 'busy'
  | 'prompt_up'
  | 'tui_busy'
  | 'unavailable';

/** The sender's authority, held by the caller. A driver never learns who the sender is. */
export interface InputAdmission {
  /** A cheap early exit. It never authorizes an effect. */
  current(): boolean;
  /**
   * Runs `effect` synchronously while the sender's original authority is held, or does not run it.
   * Returns whether it ran.
   */
  commit(effect: () => void): boolean;
}

/** Why nothing was written. */
export type InputRefusal =
  | 'malformed'
  | 'unavailable'
  | 'starting'
  | 'binding_changed'
  | 'prompt_up'
  | 'tui_busy'
  | 'busy'
  | 'queue_full'
  | 'queue_expired'
  | 'conflict'
  | 'unsupported'
  | 'attachment_unavailable'
  | 'shell_text';

/**
 * `pty_submitted`: the text and its Enter were written, and no signal said which turn took them.
 * `partial_input`: the text was written and its Enter was not.
 */
export type InputOutcome =
  | {
      readonly outcome: 'accepted';
      readonly delivery: 'started' | 'steered' | 'pty_submitted';
      readonly turnId?: string;
      readonly observedModelSelection?: ComposerModelSelection;
    }
  | { readonly outcome: 'refused'; readonly code: InputRefusal }
  | { readonly outcome: 'uncertain'; readonly code: 'delivery_unknown' | 'partial_input' };

/** The staged images of one message, reserved for it. The paths are the daemon's own files. */
export interface InputAttachments {
  readonly paths: readonly string[];
  /**
   * Check every image again and use all of them up, or none. A driver calls it inside `commit`,
   * after its own checks and right before the write, and writes nothing when it says no.
   */
  retire(): boolean;
}

/**
 * How a message reaches one harness. `SessionComposer` is its only caller. Every effect (a paste, an
 * Enter, a request) runs inside `admission.commit`; a yes from `current()` alone writes nothing.
 */
export interface HarnessInputDriver {
  readonly tier: 'structured' | 'managed_pty';
  /** True when a send during a turn joins that turn and the harness says so (Codex). */
  readonly steers: boolean;
  /** Whether a message to this harness can carry staged images (D6). */
  readonly takesImages: boolean;
  readonly modelSelectionMode?: 'message' | 'thread' | undefined;
  /** Replaced on runtime, link or main-conversation change; null while unavailable. */
  context(): object | null;
  readiness(): InputReadiness;
  /**
   * What is known of the turn, for a driver that does not steer. `idle` rests on a positive signal.
   * `interrupted` is only the guess that an Escape ended the turn: enough for a person's Send, never
   * for a queued one.
   */
  turn?(): 'idle' | 'running' | 'interrupted';
  readonly clear?:
    | ((context: object, admission: InputAdmission) => Promise<ComposerClearOutcome>)
    | undefined;
  submit(
    input: {
      readonly id: string;
      readonly text: string;
      /** The conversation that the sender was admitted for. See `ComposerSend.conversationId`. */
      readonly conversationId?: string;
      /** Write only while `turn()` is `idle`, so that the text never joins a running turn. */
      readonly idleOnly?: boolean;
      /** Only for a driver that `takesImages`. The text may then be blank. */
      readonly attachments?: InputAttachments;
      readonly modelSelection?: ComposerModelSelection;
    },
    admission: InputAdmission,
  ): Promise<InputOutcome>;
}

/** Sanitized usage travels across the harness seam; identity never leaves the host. */
export type CodexUsageBilling = 'subscription' | 'api_key' | 'unreported';
export interface CodexUsageSink {
  onTurnReadSettled?(sessionId: UUID): void;
  generation(): number;
  invalidate(): number;
  fingerprint(accountId: string): string;
  read(
    generation: number,
    issuedAt: number,
    fingerprint: string | undefined,
    patch: CodexPatch,
    current: () => boolean,
  ): number | undefined;
  update(generation: number, patch: CodexPatch): boolean;
}

export interface BriefHistory {
  readonly users: readonly string[];
  readonly final?: string;
  readonly truncated: boolean;
}

export interface CompactionRequest {
  readonly commit?: (effect: () => void) => boolean;
  readonly instructions?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export type CompactionGuardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: CompactResultCode; readonly reason: string };

export interface CompactionOutcome {
  readonly outcome: CompactResultOutcome;
  readonly code?: CompactResultCode | undefined;
  readonly reason?: string | undefined;
  readonly summary?: string | undefined;
}

export interface SessionControlsUpdateRequest {
  readonly model?: string | undefined;
  readonly effort?: string | null | undefined;
  readonly commit?: ((effect: () => void) => boolean) | undefined;
}

export interface SessionControlsUpdateOutcomeResult {
  readonly outcome: SessionControlsUpdateOutcome;
  readonly code?: SessionControlsUpdateCode | undefined;
  readonly reason?: string | undefined;
  readonly appliedOn?: SessionControlsAppliedOn | undefined;
  readonly controls?: SessionControls | undefined;
}

/**
 * The lifecycle and identity of one launch (A3a), apart from whether it has a terminal. The
 * instance itself is the identity: one per launch, created once at registration and never
 * replaced, so an authority check captures it and compares it by reference later. `isRunning`
 * and `childPid` are live reads; `close()` ends the launch, and once it has ended a further
 * `close()` does nothing.
 */
export interface SessionRuntime {
  readonly isRunning: boolean;
  readonly childPid: number | null;
  close(): Promise<void>;
}

/**
 * The real terminal behind a session, for the operations only a terminal has: raw input,
 * resize, attach, capture and view, the PTY transcript and compaction, image insertion and the
 * browser and file tunnels' leases. Today every launch has one, the session's PTY.
 */
export type TerminalHandle = PTYSession;

/**
 * What the session registry holds for one launch: its runtime, and its terminal when it has one.
 * Absent `terminal` means no terminal operation reaches the session; each one refuses or does
 * nothing before it would touch a PTY.
 */
export interface SessionLaunch {
  readonly runtime: SessionRuntime;
  readonly terminal?: TerminalHandle | undefined;
}

/**
 * One launched session as a harness builds it: the PTY (built, not yet started), how its pending
 * decisions are answered, and how to start and end it. `cli.ts` normalizes it once into a
 * `RegisteredHarnessSession` and registers that with the session registry between construction
 * and `start()`, which is why they are separate.
 */
export interface HarnessSession {
  readonly pty: PTYSession;
  readonly decisions: DecisionChannel;
  /**
   * Does this session take chat text typed from a client (web, Telegram, the
   * relay)? Absent means yes. `false` makes the chat handler refuse the text
   * (`PROMPT_WAITING`, naming the message) and type nothing; raw input (an
   * attach client's keystrokes, the Escape button or `/interrupt`, which the
   * client marks `raw`) is never affected. Codex sets it (#1177): it has no screen
   * reads, so nothing can tell remi that its TUI is showing a modal (an update
   * notice, a trust prompt) or an approval it has no card for, which a typed Enter
   * would confirm.
   */
  readonly acceptsTypedChat?: boolean;
  /**
   * The session's chat history, when the harness provides it itself (Codex, #1180; Antigravity).
   * Absent means a client history request falls back to transcript-file lookup and the harness's
   * file reader. The handler asks for this session chat through `chatFor` before looking up any
   * file.
   */
  readonly chat?: HarnessChat | undefined;
  /**
   * Set when the session takes structured chat (Codex). It only says so, and which context a sender
   * was admitted against: the text goes through `input`.
   */
  readonly structuredChat?: Pick<HarnessStructuredChat, 'context'> | undefined;
  /** How the composer sends a message. Absent: the composer refuses every send as `unavailable`. */
  readonly input?: HarnessInputDriver | undefined;
  /** The session was launched as a delegated worker. Its inbox owns turn order. */
  readonly hasInbox?: boolean;
  /**
   * A delegated worker's agent input (M1): like `structuredChat`, but it only ever starts a turn
   * on an idle thread and refuses `busy` while one runs, never steering it.
   */
  readonly agentChat?: HarnessStructuredChat | undefined;
  /** A link-backed harness retires this identity on app-server loss. */
  readonly actionContext?: () => object | null;
  readonly readBrief?: (binding: string, signal: AbortSignal) => Promise<BriefHistory>;
  readonly compactAvailable?: () => boolean;
  readonly compact?:
    | ((
        request: CompactionRequest,
        guard: (phase: 'text' | 'enter') => CompactionGuardResult,
      ) => Promise<CompactionOutcome>)
    | undefined;
  /** Whether standalone mid-session model/effort updates are currently ready for this session. */
  readonly canUpdateSessionControls?: (() => boolean) | undefined;
  /** Apply a standalone mid-session model and/or effort update without PTY command injection. */
  readonly updateSessionControls?:
    | ((
        request: SessionControlsUpdateRequest,
        guard: () => boolean,
      ) => Promise<SessionControlsUpdateOutcomeResult>)
    | undefined;
  /** Optional harness-scoped filter over the profile catalog before validating a controls update. */
  readonly filterSessionControlsChoices?:
    | ((models: readonly SessionModelChoice[]) => readonly SessionModelChoice[])
    | undefined;
  readonly usage?:
    | {
        billing?(): Readonly<{ mode: CodexUsageBilling }> | undefined;
        read(deadline: number, current: () => boolean): Promise<boolean>;
      }
    | undefined;
  /** Spawn the PTY. Rejects when the spawn fails; the caller marks the stored session exited. */
  start(): Promise<void>;
  /**
   * Release what the session holds beyond the PTY itself (Claude: the
   * transcript binder's watcher, fallback timer and rotation poll, and its
   * turn-filter registration). Safe to call twice.
   */
  dispose(): void;
}

export type ListSessionChoices = (context: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly command: string;
  readonly running: boolean;
  readonly signal: AbortSignal;
}) => Promise<{
  readonly status: import('@remi/shared').SessionChoicesStatus;
  readonly models: readonly import('@remi/shared').SessionModelChoice[];
}>;

export interface Harness {
  readonly listSessionChoices?: ListSessionChoices;
  /**
   * What a graceful Stop types into the harness's PTY (followed by Enter), or
   * `null` when the harness has no such input. `null` routes a Stop straight
   * to the force-close path, the same one a Stop takes while a prompt is up.
   * Claude: `/exit`.
   */
  readonly gracefulExitInput: string | null;

  /**
   * The CLI arguments that resume the harness's own session, to prepend to
   * the launch arguments. Claude: `['--resume', id]`.
   */
  resumeArgs(harnessSessionId: string): string[];

  /**
   * Where the harness writes the transcript of one of its sessions, derived
   * from the project path and the harness's own session id. It is the path a
   * session WILL have (or has), not proof the file exists. `null` when the
   * harness has no transcript file remi can name (#1176: Codex's history comes
   * from its app-server, not a file), which every caller reads as "no file".
   * Claude: `<projectsDir>/<project path with every "/" replaced by "-">/<id>.jsonl`.
   */
  transcriptPath(projectPath: string, harnessSessionId: string): string | null;

  /** The histories of this harness give their images: `HarnessChat.media` is there (ADR 0054). */
  readonly chatMedia?: boolean;

  /** Build a history reader for an already resolved transcript file. */
  openTranscriptChat?(sessionId: UUID, filePath: string): HarnessChat;

  /**
   * Build the session's detection, binding and PTY, in the order the harness
   * needs them, and return it unstarted. May throw (the caller lets it
   * propagate, as the inline code did).
   */
  /** Rejected asynchronous construction owns and joins its not-yet-returned resources. */
  createSession(ctx: HarnessLaunchContext): HarnessSession | Promise<HarnessSession>;
}

/**
 * A harness session after `cli.ts` normalized it (A3a): the same object reaches the per-session
 * map and, as its `SessionLaunch`, the session registry, so both see one runtime and one
 * terminal. The producer's `pty` is not carried over; lifecycle reads go through `runtime` and
 * terminal operations through `terminal`.
 */
export interface RegisteredHarnessSession extends Omit<HarnessSession, 'pty'>, SessionLaunch {}
