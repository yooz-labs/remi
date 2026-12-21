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
  CompactResultCode,
  CompactResultOutcome,
  ProtocolMessage,
  QuestionOption,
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
  /** A bare Escape reached the terminal through remi: resolve the main agent's waiting prompts. */
  noteTerminalEscape(): void;
  /** The `remi unstick` escape: resolve and dismiss every open escalation. */
  forceRelease(reason: string): { resolved: number };
  /** The rendered-screen reads, when the harness has a screen to read. */
  readonly screen?: DecisionScreen | undefined;
  /**
   * A3b: why the harness itself just refused or closed an answer to `questionId` (its writer was
   * busy, a permission was held, the workspace gained a hook, the qualified setup changed), for
   * the person; undefined when the answer was refused for a generic reason.
   */
  answerRefusalMessage?(questionId: UUID): string | undefined;
}

/**
 * A session's chat history, for a harness that keeps it somewhere remi reads through the
 * harness and not as a file (Codex: its app-server, #1180). A harness without one (Claude: its
 * transcript file, read by the transcript handler) leaves `HarnessSession.chat` unset.
 *
 * Only history is on the seam. A harness sends its live updates itself, through the launch
 * context's `sendAndRecord`, as Claude's transcript binder does, so a client that is connected
 * sees a new message without asking.
 */
/**
 * Where a replayed history entry's `createdAt` came from (M2, RV-M2-r2 #5). `timed: false` means
 * the history carried no usable time for it and the harness put a stand-in there (Codex uses the
 * reload time), so the entry must not be ordered against other rows by that time. Absent means
 * the time is the entry's own.
 */
export interface HistoryEntryOrigin {
  readonly timed: boolean;
}

export interface HarnessChat {
  /**
   * Replay the session's history oldest first through `emit`, one `transcript_content` per
   * message, as pages arrive. Resolves with the number of messages emitted; rejects when the
   * history cannot be read (what was emitted before stays emitted).
   */
  readHistory(
    emit: (message: TranscriptContentMessage, origin?: HistoryEntryOrigin) => void,
  ): Promise<number>;
}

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

export interface CompactionRequest {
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
   * The session's chat history, when the harness provides it itself (Codex, #1180). Absent means
   * the history is a transcript file the transcript handler reads (Claude). The handler asks for
   * it through `chatFor` when a client sends `transcript_load_request`.
   */
  readonly chat?: HarnessChat | undefined;
  readonly structuredChat?: HarnessStructuredChat | undefined;
  /**
   * A delegated worker's agent input (M1): like `structuredChat`, but it only ever starts a turn
   * on an idle thread and refuses `busy` while one runs, never steering it.
   */
  readonly agentChat?: HarnessStructuredChat | undefined;
  /**
   * A3b: the session's idle-gated prompt writer (agy ACP), when it has one. Set, the chat handler
   * sends authorized typed chat through it instead of a terminal, and a delegated worker's inbox
   * writes through it.
   */
  readonly promptWriter?: HarnessPromptWriter | undefined;
  readonly compact?:
    | ((
        request: CompactionRequest,
        guard: (phase: 'text' | 'enter') => CompactionGuardResult,
      ) => Promise<CompactionOutcome>)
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

/**
 * A3b: the outcome of one prompt a strictly idle-gated writer sent (agy ACP `session/prompt`).
 * `accepted` needs the harness's own correlated settlement of that exact prompt (an ACP
 * `stopReason` for its request id), never a transport write. `rejected` is the harness's own
 * correlated error for it: whether part of the turn ran first is unknown, so it is never reported
 * delivered (a parent hears `uncertain`, a client an explicit not-delivered error). `uncertain` (a
 * deadline, process loss, a broken link) is the same without the harness's answer. Both fence the
 * writer for the rest of the runtime; neither is ever retried.
 */
export type PromptSendOutcome =
  | { readonly kind: 'accepted'; readonly stopReason: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'uncertain' };

/** Why a prompt writer wrote nothing. `hook_present`: a workspace hook was found at the final check. */
export type PromptWriterRefusal = 'busy' | 'prompt_up' | 'unavailable' | 'hook_present';

export type PromptWriterReadiness = 'ready' | 'busy' | 'prompt_up' | 'unavailable';

/** Who a normal prompt is from; an answer to a pending question has its own path (the decisions). */
export type PromptWriterSource = 'human' | 'agent';

export type PromptSendStart =
  | { readonly kind: 'refused'; readonly code: PromptWriterRefusal }
  | { readonly kind: 'sent'; readonly settled: Promise<PromptSendOutcome> };

/**
 * A3b: the single authoritative writer of a headless harness that takes a prompt only while idle
 * (agy ACP). Human chat, a delegating parent's message and a pending question's answer all reach
 * the harness through it, so one synchronous reservation decides between them.
 *
 * `send` is synchronous up to and including the frame write: readiness, the caller's `guard`
 * (its authority checks), the workspace check and the reservation run in one tick with no await,
 * and the reservation is held until the exact prompt settles. Busy, a held permission and a
 * pending question refuse before anything is written.
 */
export interface HarnessPromptWriter {
  /** An opaque key of the current verified runtime and binding; null while none is usable. */
  incarnation(): string | null;
  readiness(): PromptWriterReadiness;
  send(text: string, source: PromptWriterSource, guard: () => boolean): PromptSendStart;
  /** An authorized cancel of the running prompt (ACP `session/cancel`); false when none runs. */
  cancel(): boolean;
  /** True once the writer is fenced or its session ended: it never writes again. */
  retired(): boolean;
  /**
   * The harness session id every prompt is written to (the ACP session id), or null before it is
   * bound. Callers compare it with the durable binding at their effect boundary.
   */
  boundSessionId(): string | null;
}

/**
 * A3b: a session with no terminal at all (agy ACP). It is produced with its runtime instead of a
 * PTY; every terminal operation refuses or does nothing before it would touch one (A3a).
 */
export interface HeadlessHarnessSession extends Omit<HarnessSession, 'pty'> {
  readonly pty?: undefined;
  readonly runtime: SessionRuntime;
}

export interface Harness {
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

  /**
   * Build the session's detection, binding and PTY, in the order the harness
   * needs them, and return it unstarted. May throw (the caller lets it
   * propagate, as the inline code did).
   */
  /** Rejected asynchronous construction owns and joins its not-yet-returned resources. */
  createSession(
    ctx: HarnessLaunchContext,
  ):
    | HarnessSession
    | HeadlessHarnessSession
    | Promise<HarnessSession>
    | Promise<HeadlessHarnessSession>;
}

/**
 * A harness session after `cli.ts` normalized it (A3a): the same object reaches the per-session
 * map and, as its `SessionLaunch`, the session registry, so both see one runtime and one
 * terminal. The producer's `pty` is not carried over; lifecycle reads go through `runtime` and
 * terminal operations through `terminal`.
 */
export interface RegisteredHarnessSession extends Omit<HarnessSession, 'pty'>, SessionLaunch {}
