/**
 * PTY Session - Manages a single Claude Code terminal session.
 *
 * Uses Bun's native Terminal API (Bun.spawn with terminal option)
 * to create and manage a pseudo-terminal for Claude Code.
 */

import { generateId, now } from '@remi/shared';
import type { AgentStatus, Timestamp, UUID } from '@remi/shared';
import { AGENT_STATE_QUERY_REPLY, AgentStateObserver } from './agent-state-observer.ts';
import type { AgentStateReport } from './agent-state-observer.ts';
import { withoutRemiSecrets } from './child-env.ts';
import {
  type BoxClearOutcome,
  type BoxClearPolicy,
  CLEAR_OBSERVATION_MS,
  CTRL_C_CLEAR,
  type ClearRestBlocker,
  type ClearUnavailableReason,
  beginBoxClear,
} from './clear-box.ts';
import { WrapperInputArbitrator } from './input-arbitrator.ts';
import type { TerminalInputOrigin } from './input-arbitrator.ts';
import { ptyCapture } from './pty-capture.ts';
import { VtModeObserver } from './vt-mode-observer.ts';

/** Terminal dimensions */
export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

/** One launch-time local observer; no input or native-resize methods are handed to it. */
export interface PTYReadObserver {
  starting(size: TerminalSize): void;
  output(bytes: Uint8Array): void;
  resized(size: TerminalSize): void;
  ended(): void;
  unavailable(): void;
}
export interface PTYObservation {
  readonly active: boolean;
  readonly running: boolean;
  dispose(): void;
}

/** Events emitted by PTY session */
export interface PTYSessionEvents {
  /** Raw output data from terminal (decoded to string) */
  onData: (data: string) => void;

  /** Raw bytes from terminal, before text decoding. Use for direct pass-through. */
  onRawData?: (data: Uint8Array) => void;

  /** Session status changed */
  onStatusChange: (status: AgentStatus) => void;

  /** Session exited */
  onExit: (exitCode: number | null, signal: string | null) => void;

  /** Error occurred */
  onError: (error: Error) => void;
}

/** Session configuration */
export interface PTYSessionConfig {
  /** Command to run (default: 'claude') */
  readonly command?: string;

  /** Command arguments */
  readonly args?: readonly string[];

  /** Working directory */
  readonly cwd?: string;

  /** Environment variables */
  readonly env?: Readonly<Record<string, string | undefined>>;

  /** True: env is the whole environment and process.env is not inherited; remi's own secrets are still removed by withoutRemiSecrets. */
  readonly completeEnv?: boolean;

  /** Initial terminal size */
  readonly size?: TerminalSize;

  /**
   * Whether a local terminal shows this session's output now and so answers the program's queries.
   * Only `false` lets the session answer the OSC 7501 query itself. It is read at each query, after
   * the output that holds it was passed on, because a terminal can detach. Default: always true.
   */
  readonly hasLocalTerminal?: () => boolean;

  /**
   * Whether a prompt is up in the program, by the signal that chat and Stop read. It decides whether a
   * person's key reached the message box (`input`). Left out, a prompt counts as up.
   */
  readonly promptUp?: () => boolean;

  /** Whether nothing runs in the program, so that a Ctrl-C clears its box. Left out, something may. */
  readonly atRest?: () => boolean;

  /** False when a Ctrl-C never clears the program's box. */
  readonly interruptClears?: boolean;
}

/** Injectable scheduling boundary for the text-to-Enter pause. Production uses a 50 ms delay. */
export interface PTYSessionDependencies {
  readonly now?: () => number;
  readonly submitDelay?: () => Promise<void>;
  readonly clearDelay?: (ms: number) => void | Promise<void>;
}

/** Synchronous caller validity at each queued submission effect (#1488). */
export type SubmitInputGuard = (phase: 'text' | 'enter') => boolean;

/**
 * What the Enter of `submitInput` acts on. `message` sends one, which the harness then reports.
 * `dialog` answers a prompt on the screen, which it never reports as a message.
 */
export type SubmitTarget = 'message' | 'dialog';

export type InputPhase = 'text' | 'enter';
/**
 * Calls `write` once, synchronously, or does not call it. Returns whether it called it.
 *
 * What happened to the bytes decides the `BracketedInputResult`, never this return value or an
 * exception, so a failure after the write causes no retry. An exception, and a return value that
 * does not match, are reported through `onError` with the phase and the outcome of the write.
 *
 * For the Enter it may return `retry` instead of calling `write`, to be asked again shortly. Other
 * writes wait meanwhile, so the caller must stop returning it after a short time. After
 * `ENTER_RETRY_LIMIT_MS` the session stops asking, and the Enter is not written.
 */
export type InputCommit = (phase: InputPhase, write: () => void) => boolean | 'retry';
/**
 * - `submitted`: the paste and its Enter were written.
 * - `refused`: nothing was written.
 * - `partial`: no Enter was written, and text may be left in the agent's message box.
 * - `unknown`: writing the Enter failed, so it may or may not have arrived.
 */
export type BracketedInputResult = 'submitted' | 'refused' | 'partial' | 'unknown';

/** See `PTYSession.onMessageEnter`. */
export type MessageEnterListener = (text: string, alone: boolean) => void;

/** NUL, ESC, every other C0 control except tab and newline, DEL, and the C1 controls. */
const UNSAFE_IN_PASTE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

/** How soon an Enter whose `commit` returned `retry` is asked for again. */
const ENTER_RETRY_MS = 10;
/** How long it is asked for again at most, so that no caller holds the write queue for good. */
const ENTER_RETRY_LIMIT_MS = 1_000;

const NO_OUTPUT = new Uint8Array();

/** Default terminal size */
const DEFAULT_SIZE: TerminalSize = {
  cols: 120,
  rows: 40,
};

/** Default command */
const DEFAULT_COMMAND = 'claude';

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** What a log may say of a caller's failure. An error's own text could hold what a person typed. */
function errorName(error: unknown): string {
  return error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : 'unknown';
}

/** Session state */
type SessionState = 'created' | 'running' | 'closing' | 'exited';

/**
 * Manages a PTY session for Claude Code.
 *
 * Lifecycle:
 * 1. Create with new PTYSession(config, events)
 * 2. Start with start()
 * 3. Send input with write()
 * 4. Listen for events (onData, onExit, etc.)
 * 5. Cleanup with close()
 */
export class PTYSession {
  readonly id: UUID;
  readonly createdAt: Timestamp;

  private state: SessionState = 'created';
  private closingPromise: Promise<void> | null = null;
  private readonly config: Required<
    Omit<PTYSessionConfig, 'promptUp' | 'atRest' | 'interruptClears'>
  >;
  private readonly events: Partial<PTYSessionEvents>;
  private readonly submitDelay: () => Promise<void>;
  private readonly clearDelay: NonNullable<PTYSessionDependencies['clearDelay']>;

  private process: ReturnType<typeof Bun.spawn> | null = null;
  private exitCode: number | null = null;
  private exitSignal: string | null = null;
  private readObserver: PTYReadObserver | undefined;
  private observationUsed = false;

  /** The terminal modes the program has set, read from its output. */
  readonly modes = new VtModeObserver();
  /** What a person typed into this terminal and has not sent. */
  readonly input: WrapperInputArbitrator;
  private columns: number;
  /** The state the program reports about itself (OSC 7501). */
  readonly agentState: AgentStateObserver;
  /** The output that `modes` has not read to its end, and how far it has. */
  private modesInput: Uint8Array = NO_OUTPUT;
  private modesRead = 0;
  private readonly agentStateListeners = new Set<(report: AgentStateReport) => void>();
  private readonly messageEnterListeners = new Set<MessageEnterListener>();

  constructor(
    config: PTYSessionConfig = {},
    events: Partial<PTYSessionEvents> = {},
    dependencies: PTYSessionDependencies = {},
  ) {
    this.id = generateId();
    this.createdAt = now();
    this.columns = (config.size ?? DEFAULT_SIZE).cols;
    this.agentState = new AgentStateObserver({
      ...(dependencies.now && { now: dependencies.now }),
      onQuery: () => this.answerAgentStateQuery(),
      onReport: (report, end) => {
        this.observeModes(end);
        this.publishAgentState(report);
      },
    });
    this.input = new WrapperInputArbitrator({
      promptUp: config.promptUp,
      atRest: config.atRest,
      interruptClears: config.interruptClears,
      boxLive: () => this.modes.bracketedPaste,
      columns: () => this.columns,
      now: dependencies.now,
    });
    this.events = events;
    this.clearDelay = dependencies.clearDelay ?? Bun.sleep;
    this.submitDelay =
      dependencies.submitDelay ?? (() => new Promise((resolve) => setTimeout(resolve, 50)));

    this.config = {
      command: config.command ?? DEFAULT_COMMAND,
      args: config.args ?? [],
      cwd: config.cwd ?? process.cwd(),
      env: config.env ?? {},
      completeEnv: config.completeEnv ?? false,
      size: config.size ?? DEFAULT_SIZE,
      hasLocalTerminal: config.hasLocalTerminal ?? (() => true),
    };
  }

  /** Get current session state */
  get sessionState(): SessionState {
    return this.state;
  }

  /** Check if session is running */
  get isRunning(): boolean {
    return this.state === 'running';
  }

  /** Get child process PID (null if not started) */
  get childPid(): number | null {
    return this.process?.pid ?? null;
  }

  /** Get exit code (null if not exited or killed by signal) */
  get processExitCode(): number | null {
    return this.exitCode;
  }

  /** Get exit signal (null if not killed by signal) */
  get processExitSignal(): string | null {
    return this.exitSignal;
  }

  /** Predating/replacement observers cannot establish a current screen from an ANSI suffix. */
  observeFromLaunch(observer: PTYReadObserver): PTYObservation | null {
    if (this.state !== 'created' || this.observationUsed) return null;
    this.observationUsed = true;
    this.readObserver = observer;
    const session = this;
    return Object.freeze({
      get active() {
        return session.readObserver === observer && session.state !== 'exited';
      },
      get running() {
        return session.readObserver === observer && session.state === 'running';
      },
      dispose() {
        if (session.readObserver === observer) session.readObserver = undefined;
      },
    });
  }

  private observeRead(operation: (observer: PTYReadObserver) => void): void {
    const observer = this.readObserver;
    if (!observer) return;
    try {
      operation(observer);
    } catch {
      this.readObserver = undefined;
      try {
        observer.unavailable();
      } catch {
        // Optional capture cannot interrupt the agent. Its handle is already
        // inactive, so no reader may mistake a failed observer for a live screen.
      }
    }
  }

  /**
   * Start the PTY session.
   * Throws if already started or closed.
   */
  async start(): Promise<void> {
    if (this.state !== 'created') {
      throw new Error(`Cannot start session in state: ${this.state}`);
    }

    try {
      const cmd = [this.config.command, ...this.config.args];
      const size = { cols: this.config.size.cols, rows: this.config.size.rows };
      this.observeRead((observer) => observer.starting(Object.freeze({ ...size })));

      this.process = Bun.spawn(cmd, {
        cwd: this.config.cwd,
        // The agent never sees remi's own secrets (#1249, `child-env.ts`).
        env: withoutRemiSecrets({
          ...(this.config.completeEnv ? {} : process.env),
          ...this.config.env,
          // Force color output
          FORCE_COLOR: '1',
          // Set TERM for proper terminal behavior
          TERM: process.env['TERM'] ?? 'xterm-256color',
        }),
        terminal: {
          cols: size.cols,
          rows: size.rows,
          data: (_terminal, data) => {
            this.handleData(data);
          },
        },
      });

      this.state = 'running';

      // Handle process exit
      this.process.exited
        .then((exitCode) => {
          this.handleExit(exitCode, null);
        })
        .catch((error) => {
          this.handleError(error);
        });
    } catch (error) {
      this.observeRead((observer) => observer.unavailable());
      this.readObserver = undefined;
      this.handleError(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  /**
   * Per-session write serialization (#795). Every write-ish entry point
   * (`write`, `insertText`, `submitInput`) chains its terminal writes onto this promise so
   * only one write sequence is ever in flight — one submit's full multi-step
   * sequence (text, delay, CR) always completes before the next one starts.
   *
   * This is the safety property that removing the exclusive session lock
   * requires: with any attached connection now able to submit input,
   * concurrent submits are possible where previously only one connection
   * could ever write at all. `390898b` allowed exactly this (queued
   * connections could send input too) without adding this serialization, and
   * `588afde` reverted it because "queued resize/answer/input would race the
   * active client's session" — two concurrent `submitInput()` calls could
   * interleave their text/CR writes and corrupt each other's input. This
   * queue is what makes removing the lock safe this time.
   */
  private writeChain: Promise<void> = Promise.resolve();
  private writesPending = 0;
  private clearPending = false;
  private writes = 0;

  /**
   * Queue `fn` to run only after every previously-queued write has settled
   * (whether it succeeded or failed). Returns a promise for `fn`'s own
   * outcome so the caller can still await/catch it; a failure never poisons
   * the chain for writes queued after it.
   */
  private enqueueWrite<T>(fn: () => Promise<T> | T): Promise<T> {
    this.writesPending += 1;
    const run = this.writeChain.then(fn).finally(() => {
      this.writesPending -= 1;
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Write data to the terminal.
   * Throws synchronously if the session is not currently running. The actual
   * byte write is then queued (see `enqueueWrite`) so a single-shot write can
   * never land in the middle of another connection's in-flight `submitInput`
   * sequence (#795). An optional guard runs inside that queue immediately
   * before the byte effect; false writes nothing (#1570).
   *
   * `origin` marks bytes a person typed, here or through an attached terminal, for `input`. It
   * changes neither the bytes nor their order. Remi's own writes leave it out.
   */
  write(
    data: string | Uint8Array,
    guard?: () => boolean,
    origin?: TerminalInputOrigin,
  ): Promise<void> {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }
    const write = () => {
      // Re-check: the session may have exited while this write was queued
      // behind another one (mirrors submitInput's re-check).
      if (this.state !== 'running' || !this.process?.terminal) {
        throw new Error(`Cannot write to session in state: ${this.state}`);
      }
      // Card Cancel must validate the exact prompt at the byte write, not
      // before an earlier queued submission finishes (#1570).
      if (guard && !guard()) return;
      this.termWrite(data);
      if (origin !== undefined) this.isolate(() => this.input.observeWrite(data, origin));
    };
    if (this.input.clearing && origin !== undefined) {
      write();
      return Promise.resolve();
    }
    return this.enqueueWrite(write);
  }

  /**
   * Write interactive terminal bytes only while `commit` holds current authority.
   * Always serializes through `enqueueWrite` so remote input never interleaves
   * with `submitInput` or `clearBox`, and observes written bytes under `origin`.
   */
  writeCommitted(
    data: Uint8Array,
    commit: (write: () => void) => boolean,
    origin: TerminalInputOrigin,
  ): Promise<'written' | 'aborted'> {
    if (this.state !== 'running' || !this.process?.terminal) {
      return Promise.resolve('aborted');
    }
    return this.enqueueWrite<'written' | 'aborted'>(() => {
      if (this.state !== 'running' || !this.process?.terminal) {
        return 'aborted';
      }
      let written = false;
      let open = true;
      const write = (): void => {
        if (!open) throw new Error('Terminal input commit may write once');
        open = false;
        this.termWrite(data);
        written = true;
        this.isolate(() => this.input.observeWrite(data, origin));
      };
      try {
        const committed = commit(write);
        return committed && written ? 'written' : 'aborted';
      } finally {
        open = false;
      }
    });
  }

  /**
   * Insert literal text without submitting a turn (#1170). The required guard
   * runs at the serialized write, after earlier input has settled. A true result
   * confirms the terminal write only; it does not establish harness consumption.
   * The caller owns authorization, prompt checks and possible-write retirement.
   *
   * The text waits in the agent's message box for an Enter, so `input` counts it as a draft.
   */
  insertText(text: string, guard: () => boolean): Promise<boolean> {
    // Control bytes could submit or operate a dialog, rather than insert text.
    if (!text || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
      throw new Error('Insertion requires nonempty text without control characters');
    }
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }
    return this.enqueueWrite(() => {
      if (this.state !== 'running' || !this.process?.terminal) {
        throw new Error(`Cannot write to session in state: ${this.state}`);
      }
      if (!guard()) return false;
      const before = this.input.beforeText;
      // Before the write, because a write that fails may have left a part of the text.
      this.input.noteUnsent(text, 'insertion');
      this.termWrite(before + text);
      if (before !== '') this.input.noteShellReset();
      return true;
    });
  }

  /**
   * The single sink for every byte sent to the child's terminal. Routes the
   * input through the optional capture (#627) so a keystroke recording sees the
   * exact bytes, then writes them. Callers must have already checked `running`
   * and must only call this from inside `enqueueWrite` (#795).
   */
  private termWrite(data: string | Uint8Array): void {
    this.writes += 1;
    if (typeof data === 'string' ? data.includes('\x03') : data.includes(3))
      this.input.noteClearAttempt();
    ptyCapture.in(data);
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (this.process?.terminal?.write(data) !== bytes) throw new Error('Incomplete PTY write');
  }

  /** Write the adapter's clear sequence once, after checking authority and the box. */
  async clearBox(
    commit: (effect: () => void) => boolean,
    observed: () => object,
    unavailable: () => ClearUnavailableReason | null,
    restBlocker: () => ClearRestBlocker | null,
    policy: BoxClearPolicy = CTRL_C_CLEAR,
  ): Promise<BoxClearOutcome> {
    if (this.clearPending) return { outcome: 'refused', code: 'busy', reason: 'clearPending' };
    if (this.writesPending !== 0)
      return { outcome: 'refused', code: 'busy', reason: 'writesPending' };
    this.clearPending = true;
    try {
      return await this.enqueueWrite(async () => {
        const result = beginBoxClear(
          this.input,
          {
            observed,
            restBlocker,
            cursorVisible: () => this.modes.cursorVisible,
            activity: () => this.writes + this.agentState.generation + this.modes.generation,
            unavailable: () =>
              this.state === 'running' && this.process?.terminal ? unavailable() : 'ptyClosed',
          },
          policy,
          commit,
          (bytes) => {
            this.input.noteClearAttempt();
            this.termWrite(bytes);
          },
        );
        if (typeof result !== 'function') return result;
        try {
          await this.clearDelay(CLEAR_OBSERVATION_MS);
        } catch {
          return result(false);
        }
        return result();
      });
    } finally {
      this.clearPending = false;
    }
  }

  /**
   * Write text and submit with Enter key.
   * IMPORTANT: Writes text first, then CR separately after a small delay.
   * This matches how real keyboard input works and is required for Claude Code.
   * Queued (#795) so the text-then-CR sequence always completes atomically
   * with respect to any other queued write (another submit, or a raw write)
   * for this session.
   *
   * With the target `dialog`, `input` does not wait for a submit signal for this Enter. Otherwise
   * the next message's signal would be taken for it, and that message would stay a draft (U1a).
   * A message whose text was written and whose Enter was not is noted there as unsent.
   */
  async submitInput(
    text: string,
    guard?: SubmitInputGuard,
    target: SubmitTarget = 'message',
    commit: (effect: () => void) => boolean = (effect) => {
      effect();
      return true;
    },
  ): Promise<void> {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }

    await this.enqueueWrite(async () => {
      // Re-check: the session may have exited while this submit was queued
      // behind another one.
      if (this.state !== 'running' || !this.process?.terminal) {
        throw new Error(`Cannot write to session in state: ${this.state}`);
      }

      // The caller's attachment/binding/prompt can change while queued (#1488).
      if (guard && !guard('text')) return;
      const wasEmpty = this.input.state === 'clean';
      let tried = false;
      let pasted = false;
      let entered = false;
      const before = target === 'message' ? this.input.beforeText : '';
      try {
        // Write the text first. A write that fails may have left a part of it.
        if (
          !commit(() => {
            pasted = true;
            this.termWrite(before + text);
          })
        )
          return;
        // Small delay to let Claude Code process the text
        await this.submitDelay();

        if (this.state !== 'running' || !this.process?.terminal) {
          throw new Error(`Cannot write to session in state: ${this.state}`);
        }
        // A prompt can also appear during the text-to-Enter delay (#1488).
        if (guard && !guard('enter')) return;
        // Send CR (Enter key) separately
        commit(() => {
          tried = true;
          this.termWrite('\r');
          entered = true;
        });
      } finally {
        if (target === 'message') {
          if (entered) this.noteMessageEnter(text, wasEmpty, before !== '');
          else if (pasted) this.input.noteUnsent(text, 'message', tried);
        }
      }
    });
  }

  /**
   * Write `text` as one bracketed paste, then one carriage return (U1a).
   *
   * The caller owns each write: `commit` runs it, or does not, while it holds whatever authorizes
   * it. A boolean answered beforehand would not be enough for a device's grant, because another
   * process can revoke that between the answer and the write. Between the checks, `commit` and the
   * write there is no `await`.
   *
   * When `commit` returns `retry` for the Enter, nothing was written yet, and it is called again
   * every `ENTER_RETRY_MS` for at most `ENTER_RETRY_LIMIT_MS`. An Enter that was written, or whose
   * write failed, is never written again.
   *
   * The paste starts with Backspace when the box is known to be empty.
   * If the Enter is uncertain, `input` records the text as unsent.
   * The caller must refuse the next message while that draft remains.
   */
  async submitBracketedInput(text: string, commit: InputCommit): Promise<BracketedInputResult> {
    const body = text.replace(/\r\n?/g, '\n');
    if (UNSAFE_IN_PASTE.test(body)) return 'refused';
    return this.enqueueWrite(async () => {
      const wasEmpty = this.input.state === 'clean';
      const before = this.input.beforeText;
      const bracketed = `${before}\x1b[200~${body}\x1b[201~`;
      const paste = this.commitWrite('text', bracketed, commit);
      if (paste === 'not-called') return 'refused';
      if (paste === 'written') {
        let waited = true;
        try {
          await this.submitDelay();
        } catch (error) {
          waited = false;
          this.reportInputFailure('delay', 'not-called', errorName(error));
        }
        let enter = waited ? this.commitWrite('enter', '\r', commit) : 'not-called';
        const giveUpAt = performance.now() + ENTER_RETRY_LIMIT_MS;
        while (enter === 'retry') {
          await Bun.sleep(ENTER_RETRY_MS);
          if (performance.now() >= giveUpAt) break;
          enter = this.commitWrite('enter', '\r', commit);
        }
        if (enter === 'written') {
          this.noteMessageEnter(text, wasEmpty, before !== '');
          return 'submitted';
        }
        if (enter === 'failed') {
          // The Enter may have arrived. Only a report of a later Enter would say so.
          this.input.noteUnsent(text, 'message', true);
          return 'unknown';
        }
      }
      this.input.noteUnsent(text, 'message');
      return 'partial';
    });
  }

  /**
   * Let `commit` do one terminal write. The result says what happened to the bytes, whatever
   * `commit` returned or threw afterwards.
   */
  private commitWrite(
    phase: InputPhase,
    data: string,
    commit: InputCommit,
  ): 'written' | 'failed' | 'not-called' | 'retry' {
    if (this.state !== 'running' || !this.process?.terminal || !this.modes.bracketedPaste) {
      return 'not-called';
    }
    let result: 'written' | 'failed' | 'not-called' = 'not-called';
    let open = true;
    const write = (): void => {
      if (!open) throw new Error('An input commit may write once, and only before it returns');
      open = false;
      result = 'failed';
      this.termWrite(data);
      result = 'written';
    };
    try {
      const called = commit(phase, write);
      if (called === 'retry' && phase === 'enter' && open) return 'retry';
      if ((called === true) === open) this.reportInputFailure(phase, result, 'return value');
    } catch (error) {
      this.reportInputFailure(phase, result, errorName(error));
    } finally {
      open = false;
    }
    return result;
  }

  private reportInputFailure(phase: InputPhase | 'delay', outcome: string, cause: string): void {
    try {
      this.handleError(
        new Error(`Bracketed input: phase=${phase} write=${outcome} failure=${cause}`),
      );
    } catch {
      // A failing reporter must not change what is said about the bytes.
    }
  }

  /** Call `listener` for every OSC 7501 report. Returns the remover. */
  onAgentState(listener: (report: AgentStateReport) => void): () => void {
    this.agentStateListeners.add(listener);
    return () => {
      this.agentStateListeners.delete(listener);
    };
  }

  /**
   * Call `listener` after each Enter with which Remi sent a message, on every path: `submitInput`
   * with the target `message`, and `submitBracketedInput`. It gets the message, which it must not
   * keep, and `alone`: whether the box was known to be empty before that text, so that the Enter
   * sent the text and nothing else. Returns the remover.
   */
  onMessageEnter(listener: MessageEnterListener): () => void {
    this.messageEnterListeners.add(listener);
    return () => {
      this.messageEnterListeners.delete(listener);
    };
  }

  private noteMessageEnter(text: string, wasEmpty: boolean, resetShell: boolean): void {
    if (resetShell) this.input.noteShellReset();
    // Read again: what an Escape put back may have been found while the text was on its way.
    const alone = wasEmpty && this.input.state === 'clean';
    this.input.noteEnter(text);
    for (const listener of [...this.messageEnterListeners]) {
      this.isolate(() => listener(text, alone));
    }
  }

  /** Let `modes` read the present output up to `end`. */
  private observeModes(end: number): void {
    if (end <= this.modesRead) return;
    this.modes.observe(this.modesInput.subarray(this.modesRead, end));
    this.modesRead = end;
  }

  private publishAgentState(report: AgentStateReport): void {
    for (const listener of [...this.agentStateListeners]) {
      this.isolate(() => listener(report));
    }
  }

  /**
   * Without a local terminal nothing else answers, and the program then never reports. The answer is
   * a terminal reply: it has no origin, so it is neither a draft nor an Escape.
   */
  private answerAgentStateQuery(): void {
    if (this.config.hasLocalTerminal()) return;
    void this.enqueueWrite(() => {
      if (this.state === 'running' && this.process?.terminal) {
        this.termWrite(AGENT_STATE_QUERY_REPLY);
      }
    }).catch((error) => this.handleError(asError(error)));
  }

  /** A listener's failure must not reach the terminal's own work. */
  private isolate(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      this.handleError(asError(error));
    }
  }

  /**
   * Write text with Enter key (CR) to submit input.
   * This sends the text followed by a carriage return as raw bytes.
   * @deprecated Use submitInput() instead - it works better with Claude Code
   */
  writeLineAsBytes(text: string): void {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }

    // Convert text to bytes and append CR (0x0D)
    const encoder = new TextEncoder();
    const textBytes = encoder.encode(text);
    const crByte = new Uint8Array([0x0d]); // CR - Enter key

    // Concatenate text + CR
    const combined = new Uint8Array(textBytes.length + 1);
    combined.set(textBytes, 0);
    combined.set(crByte, textBytes.length);

    if (this.input.clearing) throw new Error('The terminal message box is being cleared');
    this.termWrite(combined);
  }

  /**
   * Write text with LF (newline) - matches Muxer's approach.
   */
  writeLineWithLF(text: string): void {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }

    const encoder = new TextEncoder();
    const textBytes = encoder.encode(text);
    const lfByte = new Uint8Array([0x0a]); // LF - newline

    const combined = new Uint8Array(textBytes.length + 1);
    combined.set(textBytes, 0);
    combined.set(lfByte, textBytes.length);

    if (this.input.clearing) throw new Error('The terminal message box is being cleared');
    this.termWrite(combined);
  }

  /**
   * Write text with CRLF (Windows-style line ending).
   */
  writeLineWithCRLF(text: string): void {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot write to session in state: ${this.state}`);
    }

    const encoder = new TextEncoder();
    const textBytes = encoder.encode(text);
    const crlfBytes = new Uint8Array([0x0d, 0x0a]); // CR + LF

    const combined = new Uint8Array(textBytes.length + 2);
    combined.set(textBytes, 0);
    combined.set(crlfBytes, textBytes.length);

    if (this.input.clearing) throw new Error('The terminal message box is being cleared');
    this.termWrite(combined);
  }

  /**
   * Resize the terminal.
   * Throws if session is not running.
   */
  resize(size: TerminalSize): void {
    if (this.state !== 'running' || !this.process?.terminal) {
      throw new Error(`Cannot resize session in state: ${this.state}`);
    }

    const actual = { cols: size.cols, rows: size.rows };
    this.process.terminal.resize(actual.cols, actual.rows);
    this.columns = actual.cols;
    this.observeRead((observer) => observer.resized(Object.freeze(actual)));
  }

  /**
   * Send a signal to the process.
   * Common signals: 'SIGINT' (Ctrl+C), 'SIGTERM', 'SIGKILL'
   */
  signal(sig: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void {
    if (this.state !== 'running' || !this.process) {
      throw new Error(`Cannot signal session in state: ${this.state}`);
    }

    this.process.kill(sig);
  }

  /**
   * Close the session gracefully.
   * Sends SIGTERM, waits for exit, then SIGKILL if needed.
   */
  close(timeoutMs = 5000): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    if (this.state !== 'running' || !this.process) {
      if (this.state === 'created') {
        this.observeRead((observer) => observer.unavailable());
        this.readObserver = undefined;
      }
      return Promise.resolve();
    }

    this.state = 'closing';
    const child = this.process;
    this.closingPromise = Promise.resolve()
      .then(async () => {
        try {
          child.kill('SIGTERM');
          const result = await Promise.race([
            child.exited,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
          ]);
          if (result === null && this.state === 'closing') {
            child.kill('SIGKILL');
            await child.exited;
          }
        } finally {
          child.terminal?.close();
        }
      })
      .finally(() => {
        this.closingPromise = null;
      });
    return this.closingPromise;
  }

  /** Text decoder with streaming mode to handle multi-byte UTF-8 across chunks */
  private textDecoder = new TextDecoder('utf-8', { fatal: false });

  /** Handle data from terminal */
  private handleData(data: Uint8Array): void {
    // #627: record the rendered frame for the optional keystroke-capture diagnostic
    // (no-op unless REMI_PTY_CAPTURE is set), before any decode/processing.
    ptyCapture.out(data);
    this.observeRead((observer) => observer.output(data));
    // Emit raw bytes first for direct terminal pass-through (no decode/encode).
    // Isolate so a throw here does not prevent text processing from running.
    try {
      this.events.onRawData?.(data);
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
    // `observeFromLaunch` has one observer, which terminal capture uses, so these read here. After
    // the pass-through, which can find out that the local terminal is gone: a query in this chunk is
    // then Remi's to answer. A report's listeners see the modes as they were at the report, also
    // when this chunk changes them after it.
    this.modesInput = data;
    this.modesRead = 0;
    this.agentState.observe(data);
    this.observeModes(data.length);
    this.modesInput = NO_OUTPUT;
    // Then decode for text processing (stream: true handles split UTF-8)
    const text = this.textDecoder.decode(data, { stream: true });
    if (text.length > 0) {
      this.events.onData?.(text);
    }
  }

  /** Handle process exit */
  private handleExit(exitCode: number, signal: string | null): void {
    // Flush any remaining bytes buffered by the streaming TextDecoder
    const remaining = this.textDecoder.decode();
    if (remaining.length > 0) {
      this.events.onData?.(remaining);
    }
    this.state = 'exited';
    this.exitCode = exitCode;
    this.exitSignal = signal;
    this.observeRead((observer) => observer.ended());
    this.readObserver = undefined;
    this.events.onExit?.(exitCode, signal);
  }

  /** Handle errors */
  private handleError(error: Error): void {
    this.events.onError?.(error);
  }
}
