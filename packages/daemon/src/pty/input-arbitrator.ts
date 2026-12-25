/**
 * Says whether the agent's message box may hold text that nobody has sent yet, and so who may write
 * into it (`mayWrite`).
 *
 * It reads the raw bytes a person types, at the local terminal or through an attached one. When it
 * is unsure it says `draft`, and no timeout ever clears one. What was typed since the last Enter is
 * kept, in memory only and while it is plain typing, to compare it with the agent's report.
 *
 * **What ends a draft.** Only these, and only for what they prove:
 * - A report of the agent that it took a message, for the oldest Enter that waits for one.
 * - Ctrl-C with no prompt up. Claude's documentation says that it "interrupts a running operation"
 *   and "if nothing is running, the first press clears the prompt input". So it counts at the first
 *   press only when the agent is known to rest and no Enter waits, and otherwise at a later one of the
 *   same run (`interrupt`).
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

export type TerminalInputOrigin = 'local' | 'attach';
export type DraftState = 'clean' | 'draft';
export type BareEscapeListener = (origin: TerminalInputOrigin) => void;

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
}

const ESC = '\x1b';
const PASTE_END = '\x1b[201~';
const MAX_SEQUENCE = 256;
/** Of a longer draft the text is not kept. */
const MAX_TEXT = 16 * 1024;
/** So many Enters before a clearing Ctrl-C are remembered. */
const MAX_OVERTAKEN = 32;
/** The message box is so much narrower than the terminal, at most. */
const BOX_MARGIN = 12;
/** Ctrl with a letter that edits the text in the box, and brings none into an empty one. */
const EDITING_CONTROLS = /^[\x00-\x02\x04\x06\x08\x0b\x0c\x14\x17\x1a]$/;
/** A reply this long has lost its end. What follows may be typing, so it counts as a draft. */
const MAX_STRING = 64 * 1024;

/** One Backspace deletes one of these. An emoji or a combining mark may differ, so it is left out. */
const SIMPLE_CHARACTER = /^[\x20-\x7e]$|^\p{L}$|^\p{N}$/u;

/** Kitty keyboard protocol modifiers, without Caps Lock (64) and Num Lock (128). */
const LOCK_MODIFIERS = 64 | 128;
const SHIFT = 1;
const ALT = 2;
const CTRL = 4;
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
  /** Bytes since that introducer. They count as typed if it was no reply. */
  undecided: number;
  readonly decoder: TextDecoder;
}

interface Box {
  draft: boolean;
  /** Only simple characters were typed, so as many Backspaces empty the box. */
  simple: boolean;
  characters: number;
  /**
   * What the box holds if every character that was typed reached it, or null once that cannot be told:
   * a paste, a cursor key, a completion. It is only ever compared with a report.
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
  /** Only terminal Enters can prove a draft was replaced without matching its text. */
  readonly terminal?: boolean;
  readonly overlaid?: boolean;
  /** This Enter ran a command that sends no turn report. */
  readonly command?: boolean;
  /** Remi's own message of this Enter, kept only when a text before it needs it as proof. */
  readonly message: string;
}

const emptyBox = (): Box => ({
  draft: false,
  simple: true,
  characters: 0,
  text: '',
  choice: false,
});

const newParser = (): InputParser => ({
  state: 'ground',
  sequence: '',
  count: 0,
  introducer: null,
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
  /** A key was pressed that can open something else than a prompt over the box, such as a search. */
  private elsewhere = false;
  /** Enters that may have sent the box and wait for no report. */
  private uncounted = 0;
  /** What Enters before the last clearing Ctrl-C had sent, oldest first. Their reports can be late. */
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
  private lastEscapeAt = -1;
  private readonly parsers: Record<TerminalInputOrigin, InputParser> = {
    local: newParser(),
    attach: newParser(),
  };
  private readonly escapeListeners = new Set<BareEscapeListener>();
  private readonly interruptListeners = new Set<() => void>();
  /** How often a person cleared the box. */
  clears = 0;

  constructor(private readonly program: ProgramSignals = {}) {}

  /** The one question before the first byte of a text and its Enter, inside the queued write. */
  mayWrite(writer: BoxWriter): boolean {
    // Added to a draft in shell mode, the text would run as a command.
    if (writer === 'appended')
      return (
        this.unsentKind !== 'message' && !this.keyPending && !(this.shell && this.beforeText === '')
      );
    if (this.state === 'draft' || this.mayComeBack) return false;
    return writer === 'message' || this.unsent.length === 0;
  }

  /**
   * What Remi writes right before a text. A `!` puts the box of Claude Code and agy into shell mode, and
   * there Enter runs the text as a command, without a permission check. The mode outlives the text: a
   * clear key can empty the box without leaving the mode. One Backspace in an empty box ends the
   * mode and does nothing in a normal empty box (Claude Code 2.1.358, agy 1.6.4).
   */
  get beforeText(): string {
    return this.state === 'clean' && !this.mayComeBack && (this.isResting() || this.shell)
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
    return Object.values(this.parsers).some(
      (parser) => parser.state !== 'ground' && parser.state !== 'paste',
    );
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
    if (parser.introducer !== null && parser.undecided === 0) this.resumeIntroducer(parser, text);
    const between = parser.state === 'ground' || parser.state === 'escape';
    const bareEscape = between && (text === ESC || isKittyEscape(text));
    // A prompt signal or turn report may lag the second Escape.
    const opensMenu = bareEscape && this.lastEscapeAt === this.humanBytes;

    // An earlier write ended in an Escape. Unless this one continues a sequence, that was the key.
    if (parser.state === 'escape' && !/^[[O\]P_^X]/.test(text)) parser.state = 'ground';

    if (text === ESC && between) {
      this.human(text);
      parser.state = 'ground';
    } else if (between && /^\x1b[^\x1b[\]P_]$/.test(text)) {
      // Alt and a key, written alone. Reading on would take what is typed next for a sequence.
      this.human(text);
      parser.state = 'ground';
      this.altKey(text.slice(1));
    } else {
      for (const character of text) this.step(parser, character, character === text);
      if (parser.state === 'csi' && parser.sequence === '') parser.introducer = '[';
      else if (parser.state === 'string' && parser.count === 0) parser.introducer = parser.sequence;
    }

    if (!bareEscape) return;
    this.lastEscapeAt = this.humanBytes;
    if (opensMenu) this.otherKey();
    this.expectBack();
    for (const listener of [...this.escapeListeners]) listener(origin);
  }

  /**
   * Remi itself wrote an Enter that sends a message. Whatever a person types after it belongs to the
   * next one. Not for an Enter that answers a dialog: no submit signal would ever confirm it.
   */
  noteEnter(message = ''): void {
    if (startsWithShellCommand(message)) this.shell = true;
    this.recordEnter(message, false);
  }

  private recordEnter(message: string, terminal: boolean): void {
    this.lastWasInterrupt = false;
    this.lastEscapeAt = -1;
    const { draft, text, choice } = this.current;
    const after = this.unsent.length > 0 && !this.isPromptUp() ? this.lastUnsent : 0;
    this.pendingEnters.push({
      draft: draft || this.elsewhere,
      unsure: false,
      text: text === null ? null : text + message,
      choice,
      after,
      message: after > 0 ? message : '',
      terminal,
      overlaid: this.elsewhere,
      command:
        text !== null && (text + message === '/model' || startsWithShellCommand(text + message)),
    });
    this.current = emptyBox();
    if (terminal) this.elsewhere = false;
  }

  private isPromptUp(): boolean {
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

  /**
   * A turn report can retire a terminal Enter without matching the submitted text.
   * Use the oldest Enter that could start that turn, after any known non-reporting commands.
   * A late report or an earlier uncertain Enter cannot prove that a later draft was sent.
   */
  noteHarnessSubmit(reported?: string, startsTurn = false): void {
    const enter = this.takeEnter(reported, startsTurn);
    if (enter === undefined || enter.after === 0) return;
    const provedTerminal = startsTurn && enter.terminal && !enter.unsure && this.uncounted === 0;
    if (!provedTerminal) {
      if (reported === undefined) return;
      const before = this.unsent.filter((each) => each.number <= enter.after);
      const texts = [enter.message, ...before.map((each) => each.text)].map(comparable);
      const seen = comparable(reported);
      if (!texts.some((text) => text !== '' && seen.includes(text))) return;
    }
    this.unsent = this.unsent.filter((each) => each.number > enter.after);
  }

  /**
   * The tool call of a prompt ran, and nobody but a person at the terminal had answered it. If the last
   * key was the first one at that prompt, a number, then that key chose the option and is no draft.
   */
  noteChosen(): void {
    const { text, choice } = this.current;
    const last = choice && text?.length === 1 && this.chosenAt === this.humanBytes;
    if (last && this.unsentKind === null) this.current = emptyBox();
    this.isPromptUp();
  }

  private takeEnter(reported: string | undefined, startsTurn: boolean): PendingEnter | undefined {
    const enters = this.pendingEnters;
    this.isPromptUp();
    const overtaken =
      reported === undefined
        ? -1
        : this.overtaken.findIndex((each) => each.text === null || isReportOf(each, reported));
    if (overtaken >= 0) {
      this.overtaken.splice(0, overtaken + 1);
      return undefined;
    }
    if (startsTurn && reported === undefined && this.overtaken.length > 0) return undefined;
    // A number alone chose an option, or was a message of its own. Only then was it reported.
    const first = enters.findIndex(
      (each) =>
        !(startsTurn && each.command && !each.unsure) &&
        (!each.unsure || !isChoiceOnly(each) || isReportOf(each, reported)),
    );
    const oldest = enters[first];
    if (oldest === undefined) return undefined;
    if (startsTurn && oldest.terminal && this.uncounted > 0 && !isReportOf(oldest, reported)) {
      // Count this report against a possible earlier Enter without touching the terminal draft.
      this.uncounted -= 1;
      return undefined;
    }
    if (oldest.overlaid && !startsTurn && reported === undefined) return undefined;
    if (!oldest.unsure || isReportOf(oldest, reported)) return enters.splice(0, first + 1).at(-1);
    const certain = enters.findIndex(({ unsure }) => !unsure);
    const later = enters[certain];
    if (later === undefined) return undefined;
    // Its own work is done, and what an unsure one before it left is still not known.
    if (reported === undefined) return enters.splice(certain, 1)[0];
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
    if (enterMayHaveArrived) this.uncounted += 1;
    this.lastWasInterrupt = false;
    this.lastEscapeAt = -1;
    this.lastUnsent += 1;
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
        if (parser.sequence === PASTE_END) parser.state = 'ground';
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
        this.human(ESC);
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
      this.markDraft();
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
      // Alt with a printable key can be a shortcut even when Kitty includes text.
      if (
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
    else
      this.navigationKey(character === '~' && /^(?:4|8)(?:;|$)/.test(parameters) ? 'F' : character);
  }

  private navigationKey(key: string): void {
    if (key === 'A') this.recallKey();
    else if ((key === 'C' || key === 'F') && !this.current.draft) this.markDraft();
    else this.editingKey();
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
    if (modifiers === 0 && (code === 57351 || code === 57357)) {
      this.navigationKey('C'); // Kitty Right and End.
      return;
    }
    if (modifiers === CTRL && code >= 97 && code <= 122) {
      this.key(String.fromCharCode(code - 96));
      return;
    }
    if ((modifiers & (ALT | CTRL)) !== 0 && isPrintable(code) && !isFunctionalKey(code)) {
      this.otherKey(); // Such as undo.
      return;
    }
    if ((modifiers & ~SHIFT) === 0 && isPrintable(code) && !isFunctionalKey(code)) {
      if (modifiers === SHIFT && code !== 33) this.markDraft();
      else this.key(String.fromCodePoint(code));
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
      case '\x05':
        this.navigationKey('F');
        return;
      case '\x15':
        this.deleteToLineStart();
        return;
      case '\x16': // Ctrl-V pastes, also an image
      case '\x19': // Ctrl-Y puts deleted text back
        this.markDraft();
        return;
    }
    if (character < ' ' || (character >= '\x80' && character <= '\x9f')) {
      if (EDITING_CONTROLS.test(character)) this.editingKey();
      else this.otherKey();
      return;
    }
    const box = this.current;
    if (alone && this.firstAtPrompt && !box.draft && /^\d$/.test(character)) {
      box.choice = true;
      this.chosenAt = this.humanBytes;
    }
    box.draft = true;
    if (character === '!') this.shell = true;
    box.characters += 1;
    if (!SIMPLE_CHARACTER.test(character)) box.simple = false;
    if (box.text !== null) box.text = box.text.length < MAX_TEXT ? box.text + character : null;
  }

  /**
   * Ctrl-C. While something runs it interrupts that and leaves the box as it is, and over a search or
   * the transcript it closes them. So it clears the box only after as many presses in a row as there
   * can be such things.
   */
  private interrupt(): void {
    this.lastWasInterrupt = !this.toPrompt;
    const sent = this.pendingEnters.length + this.uncounted;
    if (!this.toPrompt) {
      if (!this.afterInterrupt) {
        this.presses = 0;
        // An interrupted turn makes way for the next queued message, and each has its own.
        this.pressesNeeded =
          1 +
          (this.elsewhere || this.pendingEnters.some((enter) => enter.overlaid) ? 1 : 0) +
          sent +
          (this.isResting() ? 0 : 1);
      }
      this.presses += 1;
      if (
        this.program.interruptClears !== false &&
        (this.program.boxLive?.() ?? true) &&
        this.presses >= this.pressesNeeded
      ) {
        this.unsent = this.unsent.map((each) => ({ ...each, cleared: true }));
        this.current = emptyBox();
        this.overtaken.push(...this.pendingEnters);
        for (let at = 0; at < this.uncounted; at++)
          this.overtaken.push({ text: null, choice: false });
        this.overtaken = this.overtaken.slice(-MAX_OVERTAKEN);
        this.pendingEnters = [];
        this.elsewhere = false;
        this.uncounted = 0;
        this.clears += 1;
        return;
      }
    }
    if (this.current.draft && (this.toPrompt || !this.isResting())) this.markDraft(false);
    this.expectBack();
    for (const listener of [...this.interruptListeners]) listener();
  }

  /**
   * A turn was stopped. The agent can put its message back, also one that it has not reported yet. For
   * a message of Remi the driver finds that out, unless it takes the agent to be at rest.
   */
  private expectBack(): void {
    const enters = this.pendingEnters;
    const unseen = enters.length > 0 && this.isResting();
    if (unseen || this.uncounted > 0 || enters.some(({ draft }) => draft)) this.markDraft();
  }

  /** Ctrl-U. It leaves what is behind the cursor and on other lines, also of a line that is wrapped. */
  private deleteToLineStart(): void {
    const { draft, simple, text } = this.current;
    if (!draft) return;
    if (!this.toPrompt && !this.elsewhere && simple && text !== null && this.fitsOneLine(text))
      this.current = emptyBox();
    else this.current.text = null;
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
  private otherKey(): void {
    this.recallKey();
    this.elsewhere = true;
  }

  private altKey(character: string): void {
    if (character === '\r' || character === '\n') this.markDraft();
    else if (/^\p{L}$/u.test(character)) this.otherKey();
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
    const box = this.current;
    if (this.beforeText !== '' && !this.toPrompt) this.shell = false;
    if (!box.draft) return;
    // One of these can delete more, or less, than one character of the text.
    if (!box.simple) box.text = null;
    if (box.text !== null) box.text = box.text.slice(0, -1);
    if (box.text === '') box.choice = false;
    if (this.toPrompt || !box.simple) return;
    box.characters -= 1;
    if (box.characters === 0) this.current = emptyBox();
  }

  /** Enter does not clear a draft: it may have confirmed a dialog. The harness says what it took. */
  private enter(): void {
    if (!this.current.draft && !this.elsewhere && this.unsentKind === null) {
      // With nothing typed it most likely confirmed a dialog, and no submit signal follows.
      if (this.mayComeBack) this.uncounted += 1;
      return;
    }
    if (!this.toPrompt) {
      this.recordEnter('', true);
    } else if (this.unsentKind !== null) {
      this.current.text = null;
      this.uncounted += 1;
    } else {
      const { text, choice } = this.current;
      this.pendingEnters.push({ draft: true, unsure: true, text, choice, after: 0, message: '' });
      this.current = emptyBox();
    }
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

/** `CSI 27 u`, with or without a plain press event, whatever Caps Lock and Num Lock say. */
function isKittyEscape(text: string): boolean {
  const match = /^\x1b\[27(?:;(\d+)(?::1)?)?u$/.exec(text);
  return match !== null && ((Number(match[1] ?? '1') - 1) & ~LOCK_MODIFIERS) === 0;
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
