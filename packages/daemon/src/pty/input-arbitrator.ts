/**
 * Says whether the agent's message box may hold text that nobody has sent yet, and so who may write
 * into it (`mayWrite`).
 *
 * It reads the raw bytes a person types, at the local terminal or through an attached one. When it
 * is unsure it says `draft`, and no timeout ever clears one. What was typed since the last Enter is
 * kept, in memory only and while it is plain typing, to compare it with the agent's report.
 *
 * **What ends a draft.** Only these, and only for what they prove:
 * - A report of the agent that it took a message, for the oldest Enter that waits for one. If it is
 *   exactly what was typed for an Enter, everything before that Enter is gone too.
 * - Ctrl-C with no prompt up. Claude's documentation says that it "interrupts a running operation"
 *   and "if nothing is running, the first press clears the prompt input". So it counts at the first
 *   press only when the agent is known to rest and no Enter waits, and otherwise at a later one of the
 *   same run (`interrupt`). agy only warns that it will exit, so there it never counts.
 * - Ctrl-U and Backspace with no prompt up, for text that was plainly typed on one line.
 * - The proof that a number key chose the option of a prompt (`noteChosen`).
 *
 * **Prompts.** A key that a person pressed while a prompt was up went to that prompt, or did not: the
 * signal can outlast its prompt, because a No in the terminal is reported by nothing. So such a key
 * can make a draft and never ends one, and an Enter is `unsure`. It counts once the agent reports
 * exactly what the person had typed. Where nobody can say whether a prompt is up, one counts as up.
 *
 * **Text of Remi.** What Remi wrote and did not send (`noteUnsent`) is a draft until the agent
 * reports it, or until a Ctrl-C. For a Stop only the report counts.
 *
 * A terminal also answers the agent's queries on the same input. Focus changes, cursor reports,
 * device attributes, mode reports, mouse events and operating system command (OSC) or device
 * control string (DCS) replies are not typing, so they change nothing here.
 *
 * Such a reply can arrive in two reads, and its first two bytes are also what Alt and a key send.
 * When a write ends there, the decision waits for the next one. What follows counts as a draft until
 * it has proved to be a complete reply, or a key that cannot be typed text.
 */

import { startsWithShellCommand } from '@remi/shared';
import {
  type BoxClearPolicy,
  type BoxClearRefusal,
  CTRL_C_CLEAR,
  type ClearRestBlocker,
} from './clear-box.ts';

export type TerminalInputOrigin = 'local' | 'attach';
export type DraftState = 'clean' | 'draft';
export type BareEscapeListener = (origin: TerminalInputOrigin) => void;
export const CLEAR_COOLDOWN_MS = 5_000;

/**
 * Who asks to write a text and an Enter.
 * - `message`: anyone whose Enter may send nothing but his own text.
 * - `appended`: an older client's typed chat. It takes a person's draft and an inserted image along,
 *   as it always did, and never a message that Remi left.
 * - `exit`: a Stop. It can close the session without typing, so it wants the strictest proof.
 */
export type BoxWriter = 'message' | 'appended' | 'exit';

/** What the terminal knows about the program. Left out, or when one throws, the worst is assumed. */
export interface ProgramSignals {
  /** A prompt is up, by the one signal that all writers of this program read. */
  readonly promptUp?: (() => boolean) | undefined;
  /** Nothing is running in the program. */
  readonly atRest?: (() => boolean) | undefined;
  /** False for a program that leaves its box as it is on Ctrl-C and only warns that it will exit. */
  readonly interruptClears?: boolean | undefined;
  /** Whether the program has enabled bracketed paste and its message box is live. */
  readonly boxLive?: (() => boolean) | undefined;
  /** The width of the terminal. */
  readonly columns?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
}

const ESC = '\x1b';
const PASTE_END = '\x1b[201~';
const MAX_SEQUENCE = 256;
/** Of a longer draft the text is not kept. */
const MAX_TEXT = 16 * 1024;
/** Bare commands that can precede a turn report of a later Enter. */
const NON_REPORTING_COMMANDS = new Set(['/clear', '/compact', '/help', '/model', '/status']);
/** So many Enters before a clear are remembered. */
const MAX_OVERTAKEN = 32;
/** The message box is so much narrower than the terminal, at most. */
const BOX_MARGIN = 12;
/** Ctrl with a letter that edits the text in the box, and brings none into an empty one. */
const EDITING_CONTROLS = /^[\x00-\x02\x04\x08\x0b\x0c\x14\x17\x1a]$/;
/** A reply this long has lost its end. What follows may be typing, so it counts as a draft. */
const MAX_STRING = 64 * 1024;

/** One Backspace deletes one of these. An emoji or a combining mark may differ, so it is left out. */
const SIMPLE_CHARACTER = /^[\x20-\x7e]$|^\p{L}$|^\p{N}$/u;
const isSimpleCharacter = (character: string): boolean =>
  character.length === 1 && SIMPLE_CHARACTER.test(character);

/** Kitty keyboard protocol modifiers, without Caps Lock (64) and Num Lock (128). */
const LOCK_MODIFIERS = 64 | 128;
const SHIFT = 1;
const ALT = 2;
const CTRL = 4;
const EXTRA_MODIFIERS = 8 | 16 | 32; // Super, Hyper, Meta.
/** The protocol's reserved range, for keypad, media and modifier keys. Emoji lie above it. */
const FUNCTIONAL_KEYS_START = 57344;
const FUNCTIONAL_KEYS_END = 63743;

/** What can follow a reply's two-byte introducer. After any other character it was Alt and a key. */
const REPLY_START: Readonly<Record<string, RegExp>> = {
  '[': /^[0-9<=>?IOM]/,
  ']': /^[0-9]/,
  P: /^[0-9!$+=>|]/,
  _: /^G/,
};

type ParserState =
  | 'ground'
  | 'escape'
  | 'csi'
  | 'ss3'
  | 'string'
  | 'string-escape'
  | 'paste'
  | 'mouse';

/** One per origin: a sequence split across two writes of one terminal is never mixed with another. */
interface InputParser {
  state: ParserState;
  sequence: string;
  count: number;
  /** The introducer that ended a write, until what follows says whether it was a reply or a key. */
  introducer: string | null;
  /** Bounded paste body and closing marker, or null when its contents cannot be tracked. */
  paste: string | null;
  /** Bytes since that introducer. They count as typed if it was no reply. */
  undecided: number;
  readonly decoder: TextDecoder;
  readonly origin: TerminalInputOrigin;
}

interface Box {
  draft: boolean;
  /** UTF-16 offset in known text. */
  cursor: number;
  /** Each character takes one cursor step, and the draft has no explicit line breaks. */
  simple: boolean;
  /**
   * What the box holds if every character that was typed reached it, or null once that cannot be told:
   * an unknown paste, an unsupported edit, a completion. It is only ever compared with a report.
   */
  text: string | null;
  /** The first character is a number key that was the first key at a prompt. */
  choice: boolean;
}

/** Text that Remi wrote into the box without an Enter that certainly followed. */
interface UnsentText {
  /** Counts up, from 1. */
  readonly number: number;
  readonly text: string;
  /** `insertion` waits there on purpose, such as an image, for the message that takes it along. */
  readonly kind: 'message' | 'insertion';
  /** A person pressed Ctrl-C in the box since. */
  readonly cleared: boolean;
}

/** An Enter that no submit signal has confirmed yet. */
interface PendingEnter {
  /** Whether it left a person's draft open. */
  readonly draft: boolean;
  /** It may have gone to a prompt. */
  readonly unsure: boolean;
  /** What it sent, as in `Box`. */
  readonly text: string | null;
  readonly choice: boolean;
  /** The last of Remi's texts that were in the box before it, by number; 0 for none. */
  readonly after: number;
  /** Grows with every key and every text of Remi, to tell what came before this Enter. */
  readonly at: number;
  /** Remi's own message of this Enter, kept only when a text before it needs it as proof. */
  readonly message: string;
}

const emptyBox = (): Box => ({
  draft: false,
  cursor: 0,
  simple: true,
  text: '',
  choice: false,
});

const newParser = (origin: TerminalInputOrigin): InputParser => ({
  origin,
  state: 'ground',
  sequence: '',
  count: 0,
  introducer: null,
  paste: null,
  undecided: 0,
  decoder: new TextDecoder('utf-8', { fatal: false }),
});

export class WrapperInputArbitrator {
  /** What was typed since the last Enter. */
  private current = emptyBox();
  /**
   * The box may be in shell mode, which outlives its text: a `!` was typed, or text came in that is not
   * known, since the box was last known to be out of it.
   */
  private shell = false;
  /**
   * The Enters that no submit signal has confirmed yet, oldest first: a person's, when something was
   * typed before it, and every one with which Remi sent a message.
   */
  private pendingEnters: PendingEnter[] = [];
  private unsent: readonly UnsentText[] = [];
  private lastUnsent = 0;
  /** Whether a prompt was up when the write that is being read reached the terminal. */
  private toPrompt = true;
  /** No key was pressed since the prompt signal was last seen down. */
  private untouched = true;
  /** The key that is being read is the first one at a prompt. */
  private firstAtPrompt = false;
  /** `generation` right after the number key of `Box.choice`. */
  private chosenAt = -1;
  /**
   * When a key was pressed that can open something else than a prompt over the box, such as a search,
   * and when `uncounted` last grew: in `PendingEnter.at`. 0 for never.
   */
  private elsewhere = 0;
  /** Last context-changing key outside the shortcuts verified for agy Clear. */
  private unverifiedElsewhere = 0;
  private uncountedAt = 0;
  /** Enters that may have sent the box and wait for no report. */
  private uncounted = 0;
  /** What Enters before a clear had sent, oldest first. Their reports can be late. */
  private overtaken: Sent[] = [];
  /** The Ctrl-C presses in a row, and how many it takes. */
  private presses = 0;
  private pressesNeeded = 0;
  /** The last write was a Ctrl-C, by a person and past any prompt. */
  private lastWasInterrupt = false;
  private afterInterrupt = false;
  /** A message may be coming back into the box; the driver is finding out. */
  private mayComeBack = false;
  private humanBytes = 0;
  private lastClearAttempt = Number.NEGATIVE_INFINITY;
  clearing = false;
  lastEnterAt = Number.NEGATIVE_INFINITY;
  /** agy's known no-turn keys can leave its previous idle report in force. */
  lastPossibleTurnEnterAt = Number.NEGATIVE_INFINITY;
  private lastEscapeAt = -1;
  private readonly parsers: Record<TerminalInputOrigin, InputParser> = {
    local: newParser('local'),
    attach: newParser('attach'),
  };
  private readonly escapeListeners = new Set<BareEscapeListener>();
  private readonly interruptListeners = new Set<() => void>();
  /** How often a person cleared the box. */
  clears = 0;

  constructor(private readonly program: ProgramSignals = {}) {}

  clearRefusal(
    restBlocker: ClearRestBlocker | null,
    policy: BoxClearPolicy,
  ): BoxClearRefusal | null {
    if (this.isPromptUp()) return { outcome: 'refused', code: 'prompt_up', reason: 'promptUp' };
    if (this.now() - this.lastClearAttempt < CLEAR_COOLDOWN_MS)
      return { outcome: 'refused', code: 'too_soon', reason: 'clearCooldown' };
    const reason = this.clearInputBlocker(policy);
    if (reason !== null) return { outcome: 'refused', code: 'busy', reason };
    if (this.mayWrite('message'))
      return { outcome: 'refused', code: 'not_needed', reason: 'boxClean' };
    const blocker = restBlocker ?? this.clearBoxBlocker();
    if (blocker !== null) return { outcome: 'refused', code: 'busy', reason: blocker };
    return null;
  }

  private clearInputBlocker(policy: BoxClearPolicy): BoxClearRefusal['reason'] | null {
    if ((policy.clearAfterOverlay ? this.unverifiedElsewhere : this.elsewhere) > 0)
      return 'elsewhere';
    if (this.uncounted > 0) return 'uncounted';
    if (!policy.retireStaleEnters && this.pendingEnters.length > 0) return 'pendingEnters';
    return null;
  }

  private clearBoxBlocker(): BoxClearRefusal['reason'] | null {
    if (!this.boxLive()) return '!boxLive';
    if (this.mayComeBack) return 'mayComeBack';
    if (this.keyPending) return 'keyPending';
    return null;
  }

  /** Record an attempted remote clear or Ctrl-C, even if the write fails. */
  noteClearAttempt(): void {
    this.lastClearAttempt = this.now();
  }

  /**
   * With no intervening signal, the clear emptied the draft. A policy that admits stale Enters
   * retires them here so their late reports cannot confirm newer Enters. Keep the shell reset.
   */
  finishClear(unchanged: boolean, policy: BoxClearPolicy = CTRL_C_CLEAR): boolean {
    if (!unchanged || this.clearInputBlocker(policy) !== null) {
      this.markDraft(false);
      return false;
    }
    this.current = emptyBox();
    this.unsent = [];
    if (policy.retireStaleEnters) this.overtakeEnters();
    this.lastWasInterrupt = false;
    this.clears += 1;
    return true;
  }

  private overtakeEnters(): void {
    // Keep just the tail even if a long-running session accumulated many Enters.
    const uncounted = Math.min(this.uncounted, MAX_OVERTAKEN);
    this.overtaken.push(...this.pendingEnters.slice(-MAX_OVERTAKEN));
    for (let at = 0; at < uncounted; at++) this.overtaken.push({ text: null, choice: false });
    this.overtaken = this.overtaken.slice(-MAX_OVERTAKEN);
    this.pendingEnters = [];
    this.uncounted = 0;
    this.elsewhere = 0;
    this.unverifiedElsewhere = 0;
  }

  private now(): number {
    return this.program.now?.() ?? performance.now();
  }

  /** The one question before the first byte of a text and its Enter, inside the queued write. */
  mayWrite(writer: BoxWriter): boolean {
    // Added to a draft in shell mode, the text would run as a command.
    if (writer === 'appended')
      return (
        !this.clearing &&
        this.unsentKind !== 'message' &&
        !this.keyPending &&
        !(this.shell && this.beforeText === '')
      );
    if (this.refusalReason('message') !== null) return false;
    return writer === 'message' || this.unsent.length === 0;
  }

  /** The first active blocker for a message, without exposing the contents of the box. */
  refusalReason(
    _writer: 'message',
  ):
    | 'clearing'
    | 'current'
    | 'pending'
    | 'unsure'
    | 'elsewhere'
    | 'unsent'
    | 'key_pending'
    | 'may_come_back'
    | null {
    if (this.clearing) return 'clearing';
    if (this.keyPending) return 'key_pending';
    if (this.elsewhere) return 'elsewhere';
    if (this.unsentKind !== null) return 'unsent';
    if (this.current.draft) return 'current';
    if (this.pendingEnters.some((enter) => enter.draft && !enter.unsure)) return 'pending';
    if (this.pendingEnters.some((enter) => enter.draft)) return 'unsure';
    return this.mayComeBack ? 'may_come_back' : null;
  }

  /**
   * A prefix for the next text. A `!` puts the box of Claude Code and agy into shell mode, and
   * there Enter runs the text as a command, without a permission check. The mode outlives the text: a
   * clear key can empty the box without leaving the mode. One Backspace in an empty box ends the
   * mode and does nothing in a normal empty box (Claude Code 2.1.358, agy 1.6.4).
   */
  get beforeText(): string {
    return this.state === 'clean' &&
      !this.mayComeBack &&
      (this.shell || (this.pendingEnters.length === 0 && this.isResting()))
      ? '\x7f'
      : '';
  }

  /** The write starting with the Backspace prefix completed. */
  noteShellReset(): void {
    this.shell = false;
  }

  get state(): DraftState {
    const open = this.current.draft || this.pendingEnters.some((enter) => enter.draft);
    return this.keyPending || open || this.elsewhere || this.unsentKind !== null
      ? 'draft'
      : 'clean';
  }

  private get keyPending(): boolean {
    return Object.values(this.parsers).some((parser) => parser.state !== 'ground');
  }

  /** What Remi left in the box and nobody cleared since. */
  private get unsentKind(): UnsentText['kind'] | null {
    const left = this.unsent.filter((each) => !each.cleared);
    if (left.length === 0) return null;
    return left.some((each) => each.kind === 'message') ? 'message' : 'insertion';
  }

  /**
   * Increases with every byte a person typed. Terminal replies do not count, and bytes that may
   * still be one count once they have turned out not to be.
   */
  get generation(): number {
    return this.humanBytes;
  }

  /**
   * Report every write that is exactly one Escape key press, as `ESC` or in its kitty form
   * (`CSI 27 u`). An arrow key and any other longer sequence is not one. Returns the remover.
   */
  onBareEscape(listener: BareEscapeListener): () => void {
    this.escapeListeners.add(listener);
    return () => {
      this.escapeListeners.delete(listener);
    };
  }

  /** Report a Ctrl-C that may have interrupted the agent instead of clearing the box. */
  onInterrupt(listener: () => void): () => void {
    this.interruptListeners.add(listener);
    return () => {
      this.interruptListeners.delete(listener);
    };
  }

  /** One raw write that reached the terminal. */
  observeWrite(data: string | Uint8Array, origin: TerminalInputOrigin): void {
    this.toPrompt = this.isPromptUp();
    const parser = this.parsers[origin];
    const text = typeof data === 'string' ? data : parser.decoder.decode(data, { stream: true });
    if (text === '') return;
    const other = this.parsers[origin === 'local' ? 'attach' : 'local'];
    if (other.state === 'paste') {
      // Bytes reached the same PTY during another origin's open paste.
      other.paste = null;
      this.markDraft();
    }
    if (parser.state === 'paste' && !this.canEdit()) parser.paste = null;
    if (parser.introducer !== null && parser.undecided === 0) this.resumeIntroducer(parser, text);
    const between = parser.state === 'ground' || parser.state === 'escape';
    if (parser.state === 'escape' && !/^[[O\]P_^X]/.test(text)) {
      this.bareEscape(parser);
    }
    if (between && /^\x1b[^\x1b[\]P_]$/.test(text)) {
      // Alt and a key, written alone. Reading on would take what is typed next for a sequence.
      this.human(text);
      parser.state = 'ground';
      this.altKey(text.slice(1));
      return;
    }
    for (const character of text) this.step(parser, character, character === text);
    if (
      parser.state === 'escape' &&
      (text === ESC || text.endsWith(ESC + ESC) || this.lastEscapeAt === this.humanBytes)
    )
      this.bareEscape(parser);
    else if (parser.state === 'csi' && parser.sequence === '') parser.introducer = '[';
    else if (parser.state === 'string' && parser.count === 0) parser.introducer = parser.sequence;
  }

  private escaped(origin: TerminalInputOrigin, followsEscape: boolean): void {
    const eligible = !this.toPrompt && this.isResting() && this.mayWrite('message');
    this.lastEscapeAt = this.humanBytes;
    if (followsEscape && eligible) this.otherKey(true);
    else if (
      followsEscape &&
      (this.toPrompt || this.pendingEnters.length > 0 || this.mayComeBack || this.shell)
    )
      this.markDraft();
    this.expectBack();
    for (const listener of [...this.escapeListeners]) listener(origin);
  }

  private bareEscape(parser: InputParser): void {
    const followsEscape = this.lastEscapeAt === this.humanBytes;
    parser.state = 'ground';
    this.human(ESC);
    this.escaped(parser.origin, followsEscape);
  }

  /** Record a message Enter. A dialog Enter waits for no submit report. */
  noteEnter(message = '', mayStartTurn = true): void {
    this.recordEnter(mayStartTurn);
    this.lastWasInterrupt = false;
    this.lastEscapeAt = -1;
    if (startsWithShellCommand(message)) this.shell = true;
    const { draft, text, choice } = this.current;
    // An Enter that went to a prompt sent nothing of what was in the box.
    const after = !this.isPromptUp() ? this.lastUnsent : 0;
    this.pendingEnters.push({
      draft,
      unsure: false,
      text: text === null ? null : text + message,
      choice,
      after,
      at: this.humanBytes + this.lastUnsent,
      message: after > 0 ? message : '',
    });
    this.current = emptyBox();
  }

  isPromptUp(): boolean {
    let up = true;
    try {
      up = this.program.promptUp?.() ?? true;
    } catch {
      // Nobody knows.
    }
    if (!up) this.untouched = true;
    return up;
  }

  private isResting(): boolean {
    try {
      return this.program.atRest?.() === true;
    } catch {
      return false;
    }
  }

  private boxLive(): boolean {
    try {
      return this.program.boxLive?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * A turn report can retire a terminal Enter without matching the submitted text.
   * Use the oldest Enter that could start that turn, after any known non-reporting commands.
   * A late report or an earlier uncertain Enter cannot prove that a later draft was sent.
   */
  noteHarnessSubmit(reported?: string, stripsModelPrefix = false): void {
    const enter = this.takeEnter(reported, stripsModelPrefix);
    if (enter === undefined || reported === undefined || enter.after === 0) return;
    const before = this.unsent.filter((each) => each.number <= enter.after);
    const texts = [enter.message, ...before.map((each) => each.text)].map(comparable);
    const seen = comparable(reported);
    if (!texts.some((text) => text !== '' && seen.includes(text))) return;
    this.unsent = this.unsent.filter((each) => each.number > enter.after);
  }

  /** The prompt's tool ran. A lone number at the prompt was the choice. */
  noteChosen(): void {
    const { text, choice } = this.current;
    const last = choice && text?.length === 1 && this.chosenAt === this.humanBytes;
    if (last && this.unsentKind === null) this.current = emptyBox();
    this.isPromptUp();
  }

  /**
   * The report is exactly what was typed for one Enter, all of it known. An Enter sends the whole box
   * and leftover text would be part of the report, so the box held nothing else. Whatever came before
   * that Enter is gone: older Enters that nobody reported (`/model`, a shell command), an open menu, a
   * text of Remi that the person had deleted. What came after it stays.
   *
   * This is how a box becomes free again that a Ctrl-C does not clear: one short message, plainly typed.
   *
   * Known limit: two messages of the same text, where something swallowed the second Enter while the
   * report of the first was late. The report of the first then counts for the second.
   */
  noteExactHarnessSubmit(reported: string | undefined, stripsModelPrefix = false): boolean {
    return (
      !this.takeOvertaken(reported, stripsModelPrefix) &&
      this.takeExactEnter(reported, stripsModelPrefix)
    );
  }

  private takeExactEnter(reported: string | undefined, stripsModelPrefix: boolean): boolean {
    const seen = comparable(reported ?? '');
    if (seen === '') return false;
    const at = this.pendingEnters.findIndex(
      ({ unsure, text }) =>
        !unsure && text !== null && matchesSubmittedText(text, seen, stripsModelPrefix),
    );
    const enter = this.pendingEnters[at];
    if (enter === undefined) return false;
    this.pendingEnters.splice(0, at + 1);
    if (this.elsewhere <= enter.at) this.elsewhere = 0;
    if (this.unverifiedElsewhere <= enter.at) this.unverifiedElsewhere = 0;
    if (this.uncountedAt <= enter.at) this.uncounted = 0;
    this.unsent = this.unsent.filter((each) => each.number > enter.after);
    return true;
  }

  private takeOvertaken(reported: string | undefined, stripsModelPrefix: boolean): boolean {
    const seen = comparable(reported ?? '');
    if (seen === '') return false;
    const index = this.overtaken.findIndex(
      ({ text, choice }) =>
        text === null ||
        matchesSubmittedText(text, seen, stripsModelPrefix) ||
        (choice && comparable(text.slice(1)) === seen),
    );
    if (index === -1) return false;
    this.overtaken.splice(0, index + 1);
    return true;
  }

  private takeEnter(
    reported: string | undefined,
    stripsModelPrefix: boolean,
  ): PendingEnter | undefined {
    const enters = this.pendingEnters;
    this.isPromptUp();
    const seen = reported === undefined ? undefined : comparable(reported);
    if (seen === '') return undefined;
    if (
      this.takeOvertaken(reported, stripsModelPrefix) ||
      this.takeExactEnter(reported, stripsModelPrefix)
    )
      return undefined;
    // A number alone chose an option, or was a message of its own. Only then was it reported.
    const first = enters.findIndex(
      (each) => !each.unsure || !isChoiceOnly(each) || isReportOf(each, reported),
    );
    const oldest = enters[first];
    if (oldest === undefined) return undefined;
    if (!oldest.unsure) {
      if (seen !== undefined) {
        for (let at = first; at < enters.length; at++) {
          const entry = enters[at];
          if (!entry || entry.unsure) break;
          const typed = entry.text === null ? null : comparable(entry.text);
          const matches = typed !== null && typed !== '' && seen.includes(typed);
          if (at > first && (typed === null || matches)) return enters.splice(0, at + 1).at(-1);
          // Only skip known slash commands. A mismatching ordinary message can have a late report.
          if (typed === null || matches || !NON_REPORTING_COMMANDS.has(typed)) break;
        }
      }
      return enters.splice(0, first + 1).at(-1);
    }
    if (isReportOf(oldest, reported)) return enters.splice(0, first + 1).at(-1);
    const certain = enters.findIndex(({ unsure }) => !unsure);
    const later = enters[certain];
    if (later === undefined) return undefined;
    // Its own work is done, and what an unsure one before it left is still not known.
    if (reported === undefined || later.text === null) return enters.splice(certain, 1)[0];
    const all = enters.slice(first, certain + 1).map(({ text }) => text);
    const joined = all.includes(null) ? null : all.join('');
    if (
      !isReportOf(later, reported) &&
      !isReportOf({ text: joined, choice: oldest.choice }, reported)
    )
      return undefined;
    return enters.splice(0, certain + 1).at(-1);
  }

  /** Remi wrote this text, and no Enter certainly followed. It is a draft, and more: see `mayWrite`. */
  noteUnsent(text: string, kind: UnsentText['kind'], enterMayHaveArrived = false): void {
    this.lastWasInterrupt = false;
    this.lastEscapeAt = -1;
    this.lastUnsent += 1;
    if (enterMayHaveArrived) this.noteUncounted();
    this.unsent = [...this.unsent, { number: this.lastUnsent, text, kind, cleared: false }];
    if (startsWithShellCommand(text)) this.shell = true;
    this.markDraft(false);
  }

  /** While it is not known whether the agent puts a sent message back into its box. */
  setMayComeBack(open: boolean): void {
    this.mayComeBack = open;
  }

  /** Text that nobody typed here is waiting in the box. */
  markDraft(unknownText = true): void {
    if (unknownText) this.shell = true;
    this.current.draft = true;
    this.current.simple = false;
    this.current.text = null;
  }

  /** The write before this one ended in an introducer: read on, or take it for Alt and a key. */
  private resumeIntroducer(parser: InputParser, text: string): void {
    const introducer = parser.introducer ?? '';
    if (REPLY_START[introducer]?.test(text)) return;
    parser.introducer = null;
    parser.state = 'ground';
    this.human(ESC + introducer);
    this.altKey(introducer);
  }

  /** The sequence is over. If it was undecided and is no reply, all of it was typed. */
  private endSequence(parser: InputParser, isReply: boolean): void {
    parser.state = 'ground';
    if (parser.introducer !== null && !isReply) {
      this.humanBytes += Buffer.byteLength(ESC + parser.introducer) + parser.undecided;
      this.markDraft();
    }
    parser.introducer = null;
    parser.undecided = 0;
  }

  private step(parser: InputParser, character: string, alone = false): void {
    if (parser.introducer !== null) {
      // No reply holds a control character, except the end of a string and an old mouse coordinate.
      if (parser.state !== 'mouse' && /^[\x00-\x06\x08-\x1a\x1c-\x1f\x7f-\x9f]$/.test(character)) {
        this.endSequence(parser, false);
      } else {
        parser.undecided += Buffer.byteLength(character);
      }
    }
    switch (parser.state) {
      case 'ground':
        if (character === ESC) {
          parser.state = 'escape';
          return;
        }
        this.human(character);
        this.key(character, alone);
        return;
      case 'escape':
        this.escapeSequence(parser, character);
        return;
      case 'csi':
        this.controlSequence(parser, character);
        return;
      case 'ss3':
        parser.state = 'ground';
        this.human(`${ESC}O${character}`);
        if (character === 'M') this.enter();
        else if (/^[j-y]$/.test(character)) this.markDraft();
        else this.navigationKey(character);
        return;
      case 'string':
        if (character === '\x07' || character === '\x18' || character === '\x1a') {
          this.endSequence(parser, true);
        } else if (character === ESC) {
          parser.state = 'string-escape';
        } else {
          parser.count += 1;
          if (parser.count > MAX_STRING) {
            this.endSequence(parser, false);
            this.markDraft();
          }
        }
        return;
      case 'string-escape':
        if (character === '\\') {
          this.endSequence(parser, true);
          return;
        }
        if (parser.introducer !== null) {
          // The Escape and this character begin something else, and are counted there.
          parser.undecided -= Buffer.byteLength(ESC + character);
          this.endSequence(parser, false);
        }
        parser.state = 'escape';
        this.step(parser, character);
        return;
      case 'paste':
        this.human(character);
        parser.sequence = (parser.sequence + character).slice(-PASTE_END.length);
        if (parser.paste !== null) {
          parser.paste += character;
          if (parser.paste.length > MAX_TEXT + PASTE_END.length) parser.paste = null;
        }
        if (parser.sequence === PASTE_END) {
          parser.state = 'ground';
          this.finishPaste(parser);
        }
        return;
      case 'mouse':
        parser.count -= 1;
        if (parser.count === 0) this.endSequence(parser, true);
        return;
    }
  }

  private escapeSequence(parser: InputParser, character: string): void {
    switch (character) {
      case ESC:
        this.bareEscape(parser);
        parser.state = 'escape';
        return;
      case '[':
        parser.state = 'csi';
        parser.sequence = '';
        return;
      case 'O':
        parser.state = 'ss3';
        return;
      case ']':
      case 'P':
      case '_':
      case '^':
      case 'X':
        parser.state = 'string';
        parser.sequence = character;
        parser.count = 0;
        return;
      default:
        parser.state = 'ground';
        this.human(ESC + character);
        this.altKey(character);
    }
  }

  private controlSequence(parser: InputParser, character: string): void {
    if (character >= ' ' && character <= '?') {
      parser.sequence += character;
      if (parser.sequence.length > MAX_SEQUENCE) {
        this.endSequence(parser, false);
        this.editingKey();
      }
      return;
    }
    const parameters = parser.sequence;
    if (character < '@' || character > '~') {
      // Not a control sequence after all.
      if (parser.introducer !== null) parser.undecided -= Buffer.byteLength(character);
      this.endSequence(parser, false);
      this.step(parser, character);
      return;
    }
    if (character === 'M' && parameters === '') {
      // The oldest mouse report: three more characters.
      parser.state = 'mouse';
      parser.count = 3;
      return;
    }
    const isReply = isTerminalReply(parameters, character);
    const isPaste = character === '~' && parameters === '200';
    // Alt-[ and typed text can look like a key, so an undecided sequence must be an unmistakable one.
    const isTyped =
      parser.introducer !== null && !isReply && !isPaste && !isCertainKey(parameters, character);
    this.endSequence(parser, !isTyped);
    if (isReply || isTyped) return;
    const followsEscape = this.lastEscapeAt === this.humanBytes;
    this.human(`${ESC}[${parameters}${character}`);
    if (isPaste) {
      parser.state = 'paste';
      parser.sequence = '';
      parser.paste = this.canEdit() && !this.shell && this.current.text !== null ? '' : null;
      this.current.draft = true;
      if (parser.paste === null) this.markDraft();
      return;
    }
    if (character === 'u') {
      const [key = '', modifiers = '', typed = ''] = parameters.split(';');
      const [modifier = '', event = ''] = modifiers.split(':');
      if (event === '3') {
        this.lastWasInterrupt = this.afterInterrupt; // A key release.
        if (followsEscape) this.lastEscapeAt = this.humanBytes;
        return;
      }
      const text = associatedText(typed);
      const [code, shifted, alternate] = key.split(':').map(Number);
      const encodedModifiers = Number(modifier || '1');
      if (code === 27 && ((encodedModifiers - 1) & ~LOCK_MODIFIERS) === 0 && text.length === 0) {
        this.escaped(parser.origin, followsEscape);
        return;
      }
      // Alt with a printable key can be a shortcut even when Kitty includes text.
      if (
        ((encodedModifiers - 1) & EXTRA_MODIFIERS) !== 0 &&
        code !== undefined &&
        isPrintable(code) &&
        !isFunctionalKey(code)
      ) {
        this.markDraft();
      } else if (
        ((encodedModifiers - 1) & ALT) !== 0 &&
        code !== undefined &&
        isPrintable(code) &&
        !isFunctionalKey(code)
      ) {
        this.otherKey();
      } else if (text.length > 0) {
        for (const each of text) this.key(each);
      } else {
        if (shifted === 33 || alternate === 33) this.markDraft();
        this.codedKey(code ?? Number.NaN, encodedModifiers);
      }
      return;
    }
    // xterm's form of the same: CSI 27 ; modifiers ; key ~
    const xterm = character === '~' ? /^27;(\d+);(\d+)$/.exec(parameters) : null;
    if (xterm) this.codedKey(Number(xterm[2]), Number(xterm[1]));
    else if (character === '~') {
      if (parameters === '3') this.editBox('delete');
      else if (parameters === '1' || parameters === '7') this.navigationKey('H');
      else if (parameters === '4' || parameters === '8') this.navigationKey('F');
      else this.editingKey();
    } else if (parameters === '' || parameters === '1') this.navigationKey(character);
    else if (character === 'A' || character === 'C' || character === 'F') this.markDraft();
    else this.editingKey();
  }

  private navigationKey(key: string): void {
    switch (key) {
      case 'A':
        this.recallKey();
        return;
      case 'C':
        this.editBox('right');
        return;
      case 'D':
        this.editBox('left');
        return;
      case 'F':
        this.editBox('end');
        return;
      case 'H':
        this.editBox('home');
        return;
      case 'Z':
        if (!this.canEdit() || this.shell) this.editingKey();
        return;
      default:
        this.editingKey();
    }
  }

  /** A key sent as its code point and modifiers (kitty keyboard protocol). */
  private codedKey(code: number, encodedModifiers: number): void {
    const modifiers = (encodedModifiers - 1) & ~LOCK_MODIFIERS;
    if (code === 27 && modifiers === 0) return;
    if (code === 13 || code === 57414 /* keypad Enter */) {
      if (modifiers === 0) this.enter();
      else this.markDraft(); // A new line in the box.
      return;
    }
    if (code === 9 && modifiers === 0) {
      this.markDraft();
      return;
    }
    if (code === 127 && modifiers === 0) {
      this.backspace();
      return;
    }
    if ((modifiers === 0 && code === 57349) || (code === 57426 && modifiers === 0)) {
      this.editBox('delete');
      return;
    }
    if (modifiers === 0 && code >= 57350 && code <= 57357) {
      this.navigationKey(['D', 'C', 'A', 'B', '5', '6', 'H', 'F'][code - 57350] ?? '');
      return;
    }
    if (modifiers === CTRL && code >= 97 && code <= 122) {
      this.key(String.fromCharCode(code - 96));
      return;
    }
    if (modifiers === 0 && code >= 57417 && code <= 57424) {
      // Kitty keypad Left, Right, Up, Down, Page Up, Page Down, Home, End.
      this.navigationKey(['D', 'C', 'A', 'B', '5', '6', 'H', 'F'][code - 57417] ?? '');
      return;
    }
    if (isPrintable(code) && !isFunctionalKey(code)) {
      if ((modifiers & (ALT | CTRL)) !== 0) this.otherKey();
      else if (modifiers === 0 || (modifiers === SHIFT && code === 33))
        this.key(String.fromCodePoint(code));
      else this.markDraft();
      return;
    }
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) {
      this.markDraft();
      return;
    }
    if (code >= 57399 && code <= 57416)
      this.markDraft(); // Keypad digits and signs.
    else this.editingKey();
  }

  /** `alone`: the write that is being read is this one key. */
  private key(character: string, alone = false): void {
    switch (character) {
      case '\r':
        this.enter();
        return;
      case '\n':
      case '\t':
        this.markDraft();
        return;
      case '\x7f':
        this.backspace();
        return;
      case '\x03':
        this.interrupt();
        return;
      case '\x01':
        this.editBox('home');
        return;
      case '\x02':
        this.editBox('left');
        return;
      case '\x04':
        this.editBox('delete');
        return;
      case '\x05':
        this.editBox('end');
        return;
      case '\x06':
        this.editBox('right');
        return;
      case '\x0b':
        this.editBox('kill-end');
        return;
      case '\x15':
        this.editBox('kill-start');
        return;
      case '\x16': // Ctrl-V pastes, also an image
      case '\x19': // Ctrl-Y puts deleted text back
        this.markDraft();
        return;
    }
    if (character < ' ' || (character >= '\x80' && character <= '\x9f')) {
      if (EDITING_CONTROLS.test(character)) this.editingKey();
      else this.otherKey(character === '\x0f' || character === '\x12');
      return;
    }
    const box = this.current;
    const choice = alone && this.firstAtPrompt && !box.draft && /^\d$/.test(character);
    if (character === '!') this.shell = true;
    this.insertText(character, isSimpleCharacter(character));
    if (choice) {
      box.choice = true;
      this.chosenAt = this.humanBytes;
    }
  }

  private insertText(inserted: string, editable: boolean): void {
    const box = this.current;
    box.draft = true;
    if (box.text === null) return;
    if (box.text.length + inserted.length > MAX_TEXT) {
      this.editingKey();
      return;
    }
    const at = box.cursor;
    if (at === 0) box.choice = false;
    box.text = box.text.slice(0, at) + inserted + box.text.slice(at);
    box.cursor += inserted.length;
    box.simple &&= editable;
  }

  private finishPaste(parser: InputParser): void {
    const text = parser.paste?.slice(0, -PASTE_END.length);
    parser.paste = null;
    // An empty paste can deliver an image. Controls besides line breaks can be interpreted.
    if (!text || !this.canEdit() || /[!\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text)) {
      this.markDraft();
      return;
    }
    this.insertText(text, [...text].every(isSimpleCharacter));
  }

  /** Count an interrupt for every turn or overlay that could still consume it. */
  private interrupt(): void {
    this.noteClearAttempt();
    this.lastWasInterrupt = !this.toPrompt;
    const sent = this.pendingEnters.length + this.uncounted;
    if (!this.toPrompt) {
      if (!this.afterInterrupt) {
        this.presses = 0;
        // An interrupted turn makes way for the next queued message, and each has its own.
        this.pressesNeeded = 1 + (this.elsewhere ? 1 : 0) + sent + (this.isResting() ? 0 : 1);
      }
      this.presses += 1;
      if (
        this.program.interruptClears !== false &&
        this.boxLive() &&
        this.presses >= this.pressesNeeded
      ) {
        this.unsent = this.unsent.map((each) => ({ ...each, cleared: true }));
        this.current = emptyBox();
        this.overtakeEnters();
        this.clears += 1;
        return;
      }
    }
    if (this.current.draft && (this.toPrompt || !this.isResting())) this.markDraft(false);
    this.expectBack();
    for (const listener of [...this.interruptListeners]) listener();
  }

  /** An interruption may put an earlier message back into the box. */
  private expectBack(): void {
    const enters = this.pendingEnters;
    const unseen = enters.length > 0 && this.isResting();
    if (unseen || this.uncounted > 0 || enters.some(({ draft }) => draft)) this.markDraft();
  }

  private canEdit(): boolean {
    return !this.toPrompt && !this.elsewhere && this.boxLive();
  }

  private editBox(
    key: 'left' | 'right' | 'home' | 'end' | 'backspace' | 'delete' | 'kill-start' | 'kill-end',
  ): void {
    const box = this.current;
    const { text, cursor } = box;
    const forward = key === 'right' || key === 'end';
    // A forward key at the end can accept a suggestion. Shell mode consumes the leading bang,
    // so cursor moves there do not prove where the cursor is.
    if (forward && (text === null || !box.simple || cursor === text.length)) {
      this.markDraft();
      return;
    }
    if (!box.draft) return;
    const lineEdit = key === 'home' || key === 'end' || key.startsWith('kill-');
    const shellEdit = key === 'backspace' || key === 'kill-start';
    if (
      !this.canEdit() ||
      text === null ||
      !box.simple ||
      (this.shell && !shellEdit) ||
      (lineEdit && !this.fitsOneLine(text))
    ) {
      this.editingKey();
      return;
    }
    switch (key) {
      case 'left':
        box.cursor = Math.max(0, cursor - 1);
        return;
      case 'right':
        box.cursor = cursor + 1;
        return;
      case 'home':
        box.cursor = 0;
        return;
      case 'end':
        box.cursor = text.length;
        return;
      case 'backspace':
        this.deleteText(Math.max(0, cursor - 1), cursor);
        return;
      case 'delete':
        this.deleteText(cursor, cursor + 1);
        return;
      case 'kill-start':
        this.deleteText(0, cursor);
        return;
      case 'kill-end':
        this.deleteText(cursor, text.length);
    }
  }

  private deleteText(start: number, end: number): void {
    const box = this.current;
    const text = box.text ?? '';
    const remaining = text.slice(0, start) + text.slice(end);
    if (remaining === '') this.current = emptyBox();
    else {
      box.text = remaining;
      box.cursor = start;
      if (start === 0) box.choice = false;
    }
  }

  private fitsOneLine(text: string): boolean {
    let width = 0;
    for (const character of text) width += character <= '~' ? 1 : 2;
    try {
      return width <= (this.program.columns?.() ?? 0) - BOX_MARGIN;
    } catch {
      return false;
    }
  }

  /** The Up key in the box brings an older message back. At a prompt it moves the choice. */
  private recallKey(): void {
    if (!this.toPrompt) this.markDraft();
    this.current.draft = true;
    this.current.simple = false;
    this.shell = true;
  }

  /** It can bring text into the box, such as from the history, or open something over it. */
  private otherKey(verifiedOverlay = false): void {
    this.recallKey();
    this.elsewhere = this.humanBytes + this.lastUnsent;
    if (!verifiedOverlay) this.unverifiedElsewhere = this.elsewhere;
  }

  private altKey(character: string): void {
    if (character === '\r' || character === '\n') this.markDraft();
    else if (/^\p{L}$/u.test(character)) this.otherKey(/^[bfd]$/.test(character));
    else if (character === '!') this.markDraft();
    else this.editingKey();
  }

  /** Moves the cursor or changes the draft in a way that is not counted. Alone, it is no draft. */
  private editingKey(): void {
    if (!this.current.draft) return;
    this.current.simple = false;
    this.current.text = null;
  }

  private backspace(): void {
    if (this.canEdit() && this.mayWrite('message')) this.shell = false;
    const box = this.current;
    if (
      this.toPrompt &&
      this.boxLive() &&
      box.simple &&
      box.text !== null &&
      box.cursor > 0 &&
      box.cursor === box.text.length
    ) {
      // A stale prompt signal may cover ordinary typing. Keep its candidate text for an exact
      // submit report, but the key alone proves nothing left the box.
      box.text = box.text.slice(0, --box.cursor);
      if (box.cursor === 0) box.choice = false;
      return;
    }
    this.editBox('backspace');
  }

  /** Enter does not clear a draft: it may have confirmed a dialog. The harness says what it took. */
  private enter(): void {
    // agy 1.6.4 sends no new idle report for an empty box or the bare /clear command.
    // An untracked edit, overlay, unsent write, or prompt can change what Enter actually does.
    const knownBox =
      this.canEdit() &&
      !this.shell &&
      !this.mayComeBack &&
      this.unsentKind === null &&
      !this.keyPending;
    if (!this.current.draft) {
      this.recordEnter(!knownBox || !this.mayWrite('message'));
      // With nothing typed it most likely confirmed a dialog, and no submit signal follows.
      if (this.mayComeBack) this.noteUncounted();
      return;
    }
    if (!this.toPrompt) {
      this.noteEnter('', !knownBox || this.current.text !== '/clear');
    } else if (this.unsentKind !== null) {
      this.editingKey();
      this.noteUncounted();
    } else {
      this.recordEnter();
      const { text, choice } = this.current;
      this.pendingEnters.push({
        draft: true,
        unsure: true,
        text,
        choice,
        after: 0,
        at: 0,
        message: '',
      });
      this.current = emptyBox();
    }
  }

  private noteUncounted(): void {
    this.recordEnter();
    this.uncounted += 1;
    this.uncountedAt = this.humanBytes + this.lastUnsent;
  }

  private recordEnter(mayStartTurn = true): void {
    this.lastEnterAt = this.now();
    if (mayStartTurn) this.lastPossibleTurnEnterAt = this.lastEnterAt;
  }

  /** Called once for each key, before what the key does. */
  private human(raw: string): void {
    this.humanBytes += Buffer.byteLength(raw);
    this.firstAtPrompt = this.toPrompt && this.untouched;
    if (this.toPrompt) this.untouched = false;
    this.afterInterrupt = this.lastWasInterrupt;
    this.lastWasInterrupt = false;
  }
}

/** Harnesses change tabs and line ends in what they report, so white space is not compared. */
function comparable(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function matchesSubmittedText(text: string, seen: string, stripsModelPrefix: boolean): boolean {
  if (comparable(text) === seen) return true;
  // agy reports the prompt of `/model <id> <prompt>` without the command prefix.
  const prompt = stripsModelPrefix ? /^\/model +\S+ +([\s\S]+)$/.exec(text)?.[1] : undefined;
  return prompt !== undefined && comparable(prompt) === seen;
}

type Sent = Pick<PendingEnter, 'text' | 'choice'>;

/** Nothing but the number key that a prompt may have taken, or nothing at all. */
const isChoiceOnly = ({ text, choice }: Sent): boolean => text?.length === (choice ? 1 : 0);

/** Whether `reported` is all that was typed, perhaps without the number key that a prompt took. */
function isReportOf({ text, choice }: Sent, reported: string | undefined): boolean {
  if (text === null || reported === undefined) return false;
  const seen = comparable(reported);
  if (seen === '') return false;
  return comparable(text) === seen || (choice && comparable(text.slice(1)) === seen);
}

function isPrintable(code: number): boolean {
  return code >= 32 && code <= 0x10ffff && !(code >= 127 && code <= 159);
}

/** The third field of a kitty key: the code points of the text that the key produced. */
function associatedText(field: string): string[] {
  if (field === '') return [];
  return field
    .split(':')
    .map(Number)
    .filter(isPrintable)
    .map((code) => String.fromCodePoint(code));
}

/**
 * Whether a control sequence that was split after `ESC [` is a key for certain. A person can also
 * press Alt-[ and type `5u`, so a key needs a modifier field, or a code that types no character.
 */
function isCertainKey(parameters: string, final: string): boolean {
  if (/^\d[\d:]*;[\d:;]*$/.test(parameters)) return /^[A-HPQSu~]$/.test(final);
  if (final !== 'u' || !/^\d+$/.test(parameters)) return false;
  const code = Number(parameters);
  return [9, 13, 27, 127].includes(code) || isFunctionalKey(code);
}

function isFunctionalKey(code: number): boolean {
  return code >= FUNCTIONAL_KEYS_START && code <= FUNCTIONAL_KEYS_END;
}

function isTerminalReply(parameters: string, final: string): boolean {
  // `CSI ?`, `CSI >`, `CSI =` and `CSI <` introduce replies and mouse reports, never a key.
  if (/^[<=>?]/.test(parameters)) return true;
  // Focus in and out; the same letters with parameters are not sent as keys here.
  if (final === 'I' || final === 'O') return true;
  // Cursor position, device attributes, status, mode, window and terminal parameter reports, and
  // a mouse report in the urxvt form.
  return 'RcnytxMm'.includes(final);
}
