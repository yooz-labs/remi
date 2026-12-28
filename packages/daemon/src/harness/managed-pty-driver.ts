/**
 * Sends a message to an agent's real terminal program: one bracketed paste, then one Enter.
 *
 * It knows no harness. An adapter tells it when the program is up, what the program reports about its
 * turns, and what else must hold at a write. The screen's text is never read here.
 *
 * Both writes check everything again in the synchronous step that writes, inside the sender's
 * `commit`. That step cannot be atomic with the program: a dialog that opens between the last byte
 * Remi read and the Enter is not seen (`docs/unified-composer-characterization.md`, "What this does
 * not show").
 *
 * What a turn is:
 * - `idle`: a positive signal ended the last turn, or none has begun.
 * - `claimed`: Remi pressed Enter and the program has not reported the message yet.
 * - `running`: the program reported it.
 * - `stopping`: an Escape reached the terminal during a turn. Nothing has said what it did.
 * - `interrupted`: two seconds later still nothing did. A person's Send is allowed again.
 */

import {
  type ComposerModelSelection,
  startsWithShellCommand,
  validComposerText,
} from '@remi/shared';
import { promptUpFor } from '../cli/handlers/prompt-up.ts';
import { log } from '../cli/logger.ts';
import type { BoxClearPolicy, ClearRestBlocker } from '../pty/clear-box.ts';
import type { InputPhase, PTYSession } from '../pty/index.ts';
import type {
  DecisionChannel,
  HarnessInputDriver,
  InputAdmission,
  InputAttachments,
  InputOutcome,
  InputReadiness,
  InputRefusal,
} from './types.ts';

export { AGY_ESCAPE_CLEAR } from '../pty/clear-box.ts';

/** How long a submit waits for the program to report the message. */
const CONFIRM_MS = 2_000;
/** How long after an Escape silence counts as "the turn is over", for a person's Send only. */
const ESCAPE_MS = 2_000;
/** Another process can hold the grant's lock for a moment, which is no revocation. */
const ENTER_COMMIT_MS = 250;

/** The signal that chat and Stop read too, for the driver and for the terminal's own `input`. */
export const isPromptUp = (decisions: DecisionChannel): boolean =>
  promptUpFor(decisions, decisions.screen) !== null;

type Turn = 'idle' | 'claimed' | 'running' | 'stopping' | 'interrupted';

export interface ManagedPtyOptions {
  readonly pty: PTYSession;
  /** Read through `promptUpFor`, the signal that chat and Stop read (ADR 0031). */
  readonly decisions: DecisionChannel;
  /** The program is past its startup and trust dialogs. Bracketed paste alone never says so. */
  readonly started: () => boolean;
  /** The program's id of its main conversation, null while it has none. May throw. */
  readonly conversation: () => string | null;
  /** What this program needs besides the common conditions, at each of the two writes. */
  readonly blocked?: (phase: InputPhase) => Exclude<InputReadiness, 'ready'> | null;
  /** Formats a validated per-message choice. Undefined means this adapter cannot take it. */
  readonly modelPrompt?: (model: ComposerModelSelection, text: string) => string | undefined;
  /** Extra positive idle signal required at the Enter boundary for a selected message. */
  readonly modelPromptIdle?: () => boolean;
  /** A message may be typed into a running turn that the program itself reported. */
  readonly joinsRunningTurn?: boolean;
  /**
   * Whether `text` is a command that the program runs by itself: it starts no turn, is never
   * reported as a message and never comes back into the box. Default: never.
   */
  readonly isCommand?: (text: string) => boolean;
  /** Whether `reported` is `sent`, as the program reports what it took. Default: equal. */
  readonly sameText?: (sent: string, reported: string) => boolean;
  /**
   * After an Escape during a reported turn: whether the program put its message back into the box.
   * Until it answers the box counts as a draft. Left out for a program that does not do this.
   */
  readonly putBack?: () => Promise<boolean>;
  /** How this program's message names an image file. Left out for a program that takes none. */
  readonly imageReference?: (path: string) => string;
  /** This adapter has verified a clear sequence and can tell when the program is at rest. */
  readonly clearSignals?: {
    readonly restBlocker: () => ClearRestBlocker | null;
    readonly observed: () => object;
    readonly policy: BoxClearPolicy;
  };
}

/** One submit that waits for the program to report its text. */
interface Confirmation {
  readonly text: string;
  readonly context: object;
  readonly model?: ComposerModelSelection;
  readonly confirmed: Promise<{ readonly model?: ComposerModelSelection } | null>;
  readonly settle: (confirmed: { readonly model?: ComposerModelSelection } | null) => void;
}

export class ManagedPtyWrapperDriver implements HarnessInputDriver {
  readonly tier = 'managed_pty';
  readonly steers = false;
  readonly takesImages: boolean;
  get modelSelectionMode(): 'message' | undefined {
    return this.options.modelPrompt ? 'message' : undefined;
  }

  readonly clear: HarnessInputDriver['clear'];

  private state: Turn = 'idle';
  /** The program reported `working` or `blocked` since the last turn ended or was claimed. */
  private active = false;
  /** Any state was reported since the last claim. */
  private reported = false;
  /** The program reported the current turn's message. A command that starts no turn never is. */
  private confirmed = false;
  /** The current claim's Enter sent a command (`isCommand`) and nothing else. */
  private command = false;
  /** Enters that Remi pressed and the program has not reported. */
  private unreported = 0;
  /** The last claim ended without a report, and its Enter was retired with it. */
  private retired = false;
  private confirmation: Confirmation | null = null;
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while it is not known whether a message is back in the box. */
  private putBackCheck: object | null = null;

  private epoch: object = {};
  private conversation: string | null = null;
  private closed = false;
  private readonly removers: Array<() => void>;

  constructor(private readonly options: ManagedPtyOptions) {
    const { pty } = options;
    this.takesImages = options.imageReference !== undefined;
    const signals = options.clearSignals;
    if (signals) {
      this.clear = async (context, admission) => {
        const result = await pty.clearBox(
          (effect) => admission.commit(effect),
          signals.observed,
          () => {
            if (this.context() !== context) return 'contextChanged';
            if (!options.started()) return pty.modes.alternateScreen ? 'altScreen' : 'notStarted';
            return this.takesPaste() ? null : '!bracketedPaste';
          },
          () => {
            if (this.unreported !== 0) return 'unreportedEnters';
            return this.state === 'idle' ? signals.restBlocker() : 'turnActive';
          },
          signals.policy,
        );
        if (result.outcome !== 'refused') return result;
        const { code, reason } = result;
        const cursor = reason === 'promptUp' && !pty.modes.cursorVisible ? ' (!cursorVisible)' : '';
        log(`[composer] clear refused (${code}): ${reason}${cursor}`);
        return { outcome: 'refused', code };
      };
    }
    this.removers = [
      pty.onMessageEnter((text, alone) => this.messageEntered(text, alone)),
      pty.input.onBareEscape(() => this.escaped()),
      // A Ctrl-C stops a turn as an Escape does, and reports as little.
      pty.input.onInterrupt(() => this.escaped()),
      pty.onAgentState(({ state }) => {
        this.reported = true;
        if (state === 'working' || state === 'blocked') {
          this.active = true;
          if (state === 'working' && this.state === 'stopping') this.continued();
        } else if (state === 'idle') {
          if (this.active && this.state !== 'idle') this.idleReported();
          this.active = false;
        }
      }),
    ];
  }

  // --- What the adapter reports -----------------------------------------------------------------

  /** The program took a message, from Remi or from a person: a turn runs. */
  turnStarted(text: string | undefined, rootModel?: { readonly id: string | undefined }): void {
    this.settleEscape();
    this.unreported = Math.max(0, this.unreported - 1);
    this.state = 'running';
    this.confirmed = true;
    const waiting = this.confirmation;
    if (waiting === null) return;
    if (waiting.model) {
      // Only the first invocation of the bound root can identify a selected send.
      if (!rootModel) return;
      waiting.settle(
        this.context() === waiting.context && waiting.text === text
          ? rootModel.id === waiting.model.model
            ? { model: { model: rootModel.id } }
            : {}
          : null,
      );
    } else if (
      text !== undefined &&
      (this.options.sameText ?? ((a, b) => a === b))(waiting.text, text)
    ) {
      waiting.settle({});
    }
  }

  /** A message that joined the turn was taken without a turn of its own. */
  messageJoined(): void {
    if (this.unreported === 0) return;
    this.unreported -= 1;
    this.options.pty.input.noteHarnessSubmit();
  }

  /** The program did something in its turn, so an Escape before it did not end the turn. */
  turnContinued(): void {
    if (this.state === 'stopping' || this.state === 'interrupted') this.continued();
  }

  turnEnded(): void {
    this.settleEscape();
    this.state = 'idle';
    this.active = false;
  }

  /** A command that starts no turn has finished, such as `/compact`. */
  commandEnded(): void {
    if (this.state === 'running') return; // The program did it by itself, during a turn.
    this.retireEnter();
    this.turnEnded();
  }

  /** The program replaced its conversation, such as with `/clear`. */
  conversationReplaced(): void {
    this.confirmation?.settle(null);
    this.retireEnter();
    this.unreported = 0;
    this.turnEnded();
    this.epoch = {};
  }

  dispose(): void {
    this.closed = true;
    this.settleEscape();
    this.confirmation?.settle(null);
    for (const remove of this.removers) remove();
  }

  // --- HarnessInputDriver -----------------------------------------------------------------------

  context(): object | null {
    if (this.closed || !this.options.pty.isRunning) return null;
    let conversation: string | null;
    try {
      conversation = this.options.conversation();
    } catch {
      return null;
    }
    if (conversation !== this.conversation) {
      // Learning the first id is no change of conversation.
      if (this.conversation !== null) this.epoch = {};
      this.conversation = conversation;
    }
    return this.epoch;
  }

  readiness(): InputReadiness {
    if (this.context() === null) return 'unavailable';
    return this.condition('text') ?? (this.takesText(false) ? 'ready' : 'busy');
  }

  turn(): 'idle' | 'running' | 'interrupted' {
    return this.state === 'idle' || this.state === 'interrupted' ? this.state : 'running';
  }

  async submit(
    input: {
      readonly id: string;
      readonly text: string;
      readonly idleOnly?: boolean;
      readonly attachments?: InputAttachments;
      readonly modelSelection?: ComposerModelSelection;
    },
    admission: InputAdmission,
  ): Promise<InputOutcome> {
    const { attachments: images } = input;
    const { imageReference } = this.options;
    const selection = input.modelSelection && { ...input.modelSelection };
    const idleOnly = selection !== undefined || input.idleOnly === true;
    if (selection && (images || !this.options.modelPrompt)) return refused('unsupported');
    if (images !== undefined && imageReference === undefined) return refused('unsupported');
    if (images === undefined && input.text.trim() === '') return refused('malformed');
    if (startsWithShellCommand(input.text)) return refused('shell_text');
    const references =
      imageReference === undefined ? [] : (images?.paths.map(imageReference) ?? []);
    const prepared = selection ? this.options.modelPrompt?.(selection, input.text) : input.text;
    if (prepared === undefined || (selection && !validComposerText(prepared, false)))
      return refused('malformed');
    const text = prepared + references.join('');
    const reportText = selection ? input.text : text;
    const context = this.context();
    if (context === null || !admission.current()) return refused('unavailable');

    const send: {
      refusal: InputRefusal | null;
      asked: boolean;
      /** `commit` threw, or denied a write that it had made. Its word is worth nothing any more. */
      broken: boolean;
      joined: boolean;
      waiting: Confirmation | null;
      enterDeadline: number;
    } = {
      refusal: null,
      asked: false,
      broken: false,
      joined: false,
      waiting: null,
      enterDeadline: 0,
    };

    const result = await this.options.pty.submitBracketedInput(text, (phase, write) => {
      if (send.broken) return false;
      send.asked = true;
      if (send.enterDeadline !== 0 && performance.now() >= send.enterDeadline) return false;
      let ran = false;
      let wrote = false;
      let kept = false;
      let reason: ReturnType<typeof this.options.pty.input.refusalReason> = null;
      try {
        kept = admission.commit(() => {
          ran = true;
          send.refusal = this.refusalAt(phase, context, idleOnly);
          if (send.refusal === 'tui_busy') reason = this.options.pty.input.refusalReason('message');
          if (send.refusal === null && phase === 'text' && images?.retire() === false) {
            send.refusal = 'attachment_unavailable';
          }
          if (
            send.refusal === null &&
            selection &&
            phase === 'enter' &&
            (this.state !== 'claimed' || this.active || !this.options.modelPromptIdle?.())
          )
            send.refusal = 'busy';
          if (send.refusal !== null) return;
          if (phase === 'text') {
            send.joined = this.state === 'running';
            if (!send.joined) this.claim();
          } else if (!send.joined) {
            // Not before: a report that comes earlier is of another message with the same text.
            send.waiting = this.awaitReport(reportText, context, selection);
          }
          wrote = true;
          write();
        });
      } catch (error) {
        send.broken = true;
        throw error;
      }
      if (reason !== null) log(`[composer] tui_busy: ${reason}`);
      if (ran) {
        send.broken = wrote && !kept;
        return wrote;
      }
      if (phase === 'text') return false;
      if (send.enterDeadline === 0) send.enterDeadline = performance.now() + ENTER_COMMIT_MS;
      return performance.now() < send.enterDeadline ? 'retry' : false;
    });

    try {
      switch (result) {
        case 'refused':
          if (send.refusal !== null) return refused(send.refusal);
          // Never asked, although the terminal takes a paste: the text holds a control character.
          return refused(send.asked || !this.takesPaste() ? 'unavailable' : 'malformed');
        case 'partial':
          // The text is a draft now (`pty.input`), so the claim is not what holds the next send back.
          if (!send.joined && this.state === 'claimed') this.turnEnded();
          return { outcome: 'uncertain', code: 'partial_input' };
        case 'unknown':
          return { outcome: 'uncertain', code: 'delivery_unknown' };
        case 'submitted':
          break;
      }
      if (send.broken) return { outcome: 'uncertain', code: 'delivery_unknown' };
      const report = await send.waiting?.confirmed;
      return {
        outcome: 'accepted',
        delivery: report ? 'started' : 'pty_submitted',
        ...(report?.model && { observedModelSelection: report.model }),
      };
    } finally {
      send.waiting?.settle(null);
    }
  }

  // --- Conditions -------------------------------------------------------------------------------

  /** The conditions that both writes share. */
  private condition(phase: InputPhase): Exclude<InputReadiness, 'ready'> | null {
    const { pty, decisions } = this.options;
    if (this.closed || !pty.isRunning) return 'unavailable';
    if (!this.options.started()) return 'starting';
    if (!this.takesPaste()) return 'unavailable';
    if (isPromptUp(decisions)) return 'prompt_up';
    if (!pty.input.mayWrite('message')) return 'tui_busy';
    return this.options.blocked?.(phase) ?? null;
  }

  private takesText(idleOnly: boolean): boolean {
    if (this.state === 'idle') return true;
    if (idleOnly) return false;
    if (this.state === 'interrupted') return true;
    return this.state === 'running' && this.confirmed && this.options.joinsRunningTurn === true;
  }

  private refusalAt(phase: InputPhase, context: object, idleOnly: boolean): InputRefusal | null {
    const current = this.context();
    if (current === null) return 'unavailable';
    if (current !== context) return 'binding_changed';
    const blocked = this.condition(phase);
    if (blocked !== null) return blocked;
    return phase === 'text' && !this.takesText(idleOnly) ? 'busy' : null;
  }

  private takesPaste(): boolean {
    return this.options.pty.isRunning && this.options.pty.modes.bracketedPaste;
  }

  // --- The turn ---------------------------------------------------------------------------------

  private claim(): void {
    this.settleEscape();
    this.state = 'claimed';
    this.confirmed = false;
    this.command = false;
    this.active = false;
    this.reported = false;
    this.retired = false;
  }

  /** Remi pressed Enter for a message, through this driver or on a path that does not know it. */
  private messageEntered(text: string, alone: boolean): void {
    // An older path writes whatever is in the box. A draft with a command after it is a message, and
    // so may be one while it is not known whether a message is back. The claim ends that check.
    const command = alone && this.putBackCheck === null && this.options.isCommand?.(text) === true;
    this.unreported += 1;
    if (this.state === 'idle' || this.state === 'interrupted') this.claim();
    if (this.state === 'claimed') this.command = command;
  }

  private awaitReport(text: string, context: object, model?: ComposerModelSelection): Confirmation {
    const { promise, resolve } = Promise.withResolvers<{
      readonly model?: ComposerModelSelection;
    } | null>();
    const settle: Confirmation['settle'] = (confirmed) => {
      clearTimeout(timer);
      if (this.confirmation === waiting) this.confirmation = null;
      resolve(confirmed);
    };
    const timer = setTimeout(() => settle(null), CONFIRM_MS);
    const waiting: Confirmation = {
      text,
      context,
      ...(model && { model }),
      confirmed: promise,
      settle,
    };
    this.confirmation = waiting;
    return waiting;
  }

  private idleReported(): void {
    // A claim that ends like this was a command: a message is reported before its turn ends.
    if (!this.confirmed && this.unreported > 0) {
      this.retireEnter();
      this.retired = true;
    }
    this.unreported = 0;
    // An Escape's own check goes on: `idle` says that the turn ended, not what is in the box.
    clearTimeout(this.escapeTimer);
    this.state = 'idle';
  }

  /** The Enter of a command waits for a report that never comes. Retire it once. */
  private retireEnter(): void {
    if (!this.retired) this.options.pty.input.noteHarnessSubmit();
    this.retired = false;
    this.unreported = Math.max(0, this.unreported - 1);
  }

  /** The turn goes on as what it was: work alone does not say that the message was taken. */
  private continued(): void {
    this.settleEscape();
    this.state = this.confirmed ? 'running' : 'claimed';
  }

  private settleEscape(): void {
    clearTimeout(this.escapeTimer);
    this.setPutBackCheck(null);
  }

  private escaped(): void {
    if (this.state === 'idle' || this.closed) return;
    // Nothing can come back into the box when all that was sent is a command. That no report came is
    // no proof of one: a message that waits, or whose report was lost, looks the same.
    const command = this.command && !this.confirmed && this.unreported <= 1;
    this.settleEscape();
    this.state = 'stopping';
    this.escapeTimer = setTimeout(() => {
      // A claim since which the program reported nothing at all began no turn that could go on.
      const silent =
        !this.options.pty.agentState.hasReported || (!this.confirmed && !this.reported);
      if (this.state !== 'stopping' || !silent) return;
      this.state = 'interrupted';
      if (command) {
        this.retireEnter();
        this.retired = true;
      }
    }, ESCAPE_MS);
    this.escapeTimer.unref?.();
    if (!command) this.checkPutBack();
  }

  /** The terminal's `input` knows of the check too, because a Stop reads only that. */
  private setPutBackCheck(check: object | null): void {
    this.putBackCheck = check;
    this.options.pty.input.setMayComeBack(check !== null);
  }

  private checkPutBack(): void {
    const { pty, putBack } = this.options;
    if (putBack === undefined) return;
    // A message that the program has not reported may still wait in its queue, and come back.
    if (this.unreported > 0) {
      pty.input.markDraft();
      return;
    }
    const check = {};
    const { clears } = pty.input;
    this.setPutBackCheck(check);
    void putBack()
      .catch(() => true)
      .then((back) => {
        if (this.putBackCheck !== check) return;
        this.setPutBackCheck(null);
        if (back && pty.input.clears === clears) pty.input.markDraft();
      });
  }
}

const refused = (code: InputRefusal): InputOutcome => ({ outcome: 'refused', code });
