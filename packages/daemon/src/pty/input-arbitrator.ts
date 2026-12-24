/**
 * Says whether the agent's message box may hold text that nobody has sent yet.
 *
 * It reads the raw bytes a person types, at the local terminal or through an attached one. When it
 * is unsure it says `draft`, and no timeout ever clears one. What was typed since the last Enter is
 * kept, in memory only and while it is plain typing, to compare it with the agent's report (below).
 *
 * Text that Remi itself wrote and did not send (`noteUnsent`) is kept, in memory only, because the
 * agent's own report of that text is the one proof that it left the box. It is a draft until then, or
 * until a person clears the box. For a Stop only the proof counts (`mayHoldText`).
 *
 * A key that a person pressed while a prompt was up went to that prompt. It can make a draft here, and
 * never ends one: no Ctrl-C, Ctrl-U or Backspace clears anything then. Where nobody can say whether a
 * prompt is up, one counts as up.
 *
 * That signal can last longer than its prompt: a No in the terminal is reported by nothing. So an
 * Enter of a person at such a time is `unsure`. It counts once the agent reports exactly what that
 * person had typed before it. An older Enter that still waits takes a report first. With a text of
 * Remi in the box no unsure Enter counts.
 *
 * A terminal also answers the agent's queries on the same input. Focus changes, cursor reports,
 * device attributes, mode reports, mouse events and operating system command (OSC) or device
 * control string (DCS) replies are not typing, so they change nothing here.
 *
 * Such a reply can arrive in two reads, and its first two bytes are also what Alt and a key send.
 * When a write ends there, the decision waits for the next one. What follows counts as a draft until
 * it has proved to be a complete reply, or a key that cannot be typed text.
 */

export type TerminalInputOrigin = 'local' | 'attach';
export type DraftState = 'clean' | 'draft';
export type BareEscapeListener = (origin: TerminalInputOrigin) => void;

const ESC = '\x1b';
const PASTE_END = '\x1b[201~';
const MAX_SEQUENCE = 256;
/** Of a longer draft the text is not kept. */
const MAX_TEXT = 16 * 1024;
/** A reply this long has lost its end. What follows may be typing, so it counts as a draft. */
const MAX_STRING = 64 * 1024;

/** One Backspace deletes one of these. An emoji or a combining mark may differ, so it is left out. */
const SIMPLE_CHARACTER = /^[\x20-\x7e]$|^\p{L}$|^\p{N}$/u;

/** Kitty keyboard protocol modifiers, without Caps Lock (64) and Num Lock (128). */
const LOCK_MODIFIERS = 64 | 128;
const SHIFT = 1;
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
  /** All that was typed, or null once it cannot be told: a paste, a cursor key, a completion. */
  text: string | null;
  /** So many of its first characters are digits, each pressed alone while a prompt was up. */
  digits: number;
}

/** Text that Remi wrote into the box without an Enter that certainly followed. */
interface UnsentText {
  /** Counts up, from 1. */
  readonly number: number;
  readonly text: string;
  /** `insertion` waits there on purpose, such as an image, for the message that takes it along. */
  readonly kind: 'message' | 'insertion';
  /** A person pressed Ctrl-C or Ctrl-U in the box since. That may have left a part of it. */
  readonly cleared: boolean;
}

/** An Enter that no submit signal has confirmed yet. */
interface PendingEnter {
  /** Whether it left a person's draft open. */
  readonly draft: boolean;
  /** Set when it may have gone to a prompt: the box as a person had filled it. */
  readonly unsure: Box | null;
  /** The last of Remi's texts that were in the box before it, by number; 0 for none. */
  readonly after: number;
  /** Remi's own message of this Enter, kept only when a text before it needs it as proof. */
  readonly message: string;
}

const emptyBox = (): Box => ({
  draft: false,
  simple: true,
  characters: 0,
  text: '',
  digits: 0,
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
   * The Enters that no submit signal has confirmed yet, oldest first: a person's, when something was
   * typed before it, and every one with which Remi sent a message.
   */
  private pendingEnters: PendingEnter[] = [];
  private unsent: readonly UnsentText[] = [];
  private lastUnsent = 0;
  /** Whether a prompt was up when the write that is being read reached the terminal. */
  private toPrompt = true;
  /** A message may be coming back into the box; the driver is finding out. */
  private mayComeBack = false;
  private humanBytes = 0;
  private readonly parsers: Record<TerminalInputOrigin, InputParser> = {
    local: newParser(),
    attach: newParser(),
  };
  private readonly escapeListeners = new Set<BareEscapeListener>();

  /** `promptUp` is the signal that chat and Stop read. Left out, nobody knows, so one counts as up. */
  constructor(private readonly promptUp: () => boolean = () => true) {}

  get state(): DraftState {
    const undecided = Object.values(this.parsers).some((parser) => parser.undecided > 0);
    const open = this.current.draft || this.pendingEnters.some((enter) => enter.draft);
    return undecided || open || this.unsentKind !== null ? 'draft' : 'clean';
  }

  /**
   * Whether an Enter now could send anything that is in the box. For a Stop, which can close the
   * session without typing: it needs proof that the box is empty, not only `clean`.
   */
  get mayHoldText(): boolean {
    return this.state === 'draft' || this.unsent.length > 0 || this.mayComeBack;
  }

  /**
   * What Remi left in the box, for the other writers of a text and an Enter. Null also when a person
   * cleared the box since: otherwise they could not write again without proof.
   */
  get unsentKind(): UnsentText['kind'] | null {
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

  /** One raw write that reached the terminal. */
  observeWrite(data: string | Uint8Array, origin: TerminalInputOrigin): void {
    this.toPrompt = this.isPromptUp();
    const parser = this.parsers[origin];
    const text = typeof data === 'string' ? data : parser.decoder.decode(data, { stream: true });
    if (text === '') return;
    if (parser.introducer !== null && parser.undecided === 0) this.resumeIntroducer(parser, text);
    const between = parser.state === 'ground' || parser.state === 'escape';
    const bareEscape = between && (text === ESC || isKittyEscape(text));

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
    for (const listener of [...this.escapeListeners]) listener(origin);
  }

  /**
   * Remi itself wrote an Enter that sends a message. Whatever a person types after it belongs to the
   * next one. Not for an Enter that answers a dialog: no submit signal would ever confirm it.
   */
  noteEnter(message = ''): void {
    // An Enter that went to a prompt sent nothing of what was in the box.
    const after = this.unsent.length > 0 && !this.isPromptUp() ? this.lastUnsent : 0;
    this.pendingEnters.push({
      draft: this.current.draft,
      unsure: null,
      after,
      message: after > 0 ? message : '',
    });
    this.current = emptyBox();
  }

  private isPromptUp(): boolean {
    try {
      return this.promptUp();
    } catch {
      return true;
    }
  }

  /**
   * The harness reported that it took a message. That confirms one Enter, the oldest pending one, and
   * nothing else: a later Enter may have acted on a dialog, and text without an Enter was not sent.
   * An unsure Enter is passed over unless the report is its text. One that was passed over went to a
   * prompt, so a later certain Enter sent what it had left.
   *
   * An Enter that the harness never reports, such as one that ran a slash command, stays pending and
   * takes the next signal. The state then stays `draft` until Ctrl-C or Ctrl-U, never `clean` early.
   *
   * `reported` is the message as the harness gives it. An Enter sends all of the box, so what Remi
   * had left there before this Enter is gone if the report is proved to be of this Enter: it holds
   * that text, or the message that Remi sent with the Enter. Without a text nothing is proved.
   */
  noteHarnessSubmit(reported?: string): void {
    const enter = this.takeEnter(reported);
    if (enter === undefined || reported === undefined || enter.after === 0) return;
    const before = this.unsent.filter((each) => each.number <= enter.after);
    const texts = [enter.message, ...before.map((each) => each.text)].map(comparable);
    const seen = comparable(reported);
    if (!texts.some((text) => text !== '' && seen.includes(text))) return;
    this.unsent = this.unsent.filter((each) => each.number > enter.after);
  }

  /**
   * An event of the agent proves that no prompt is up any more. Digits that were pressed alone while
   * one was, with nothing typed since, chose its options, so they are no draft.
   */
  notePromptOver(): void {
    const box = this.current;
    if (box.digits > 0 && isDigits(box) && this.unsent.length === 0) this.current = emptyBox();
  }

  private takeEnter(reported: string | undefined): PendingEnter | undefined {
    const enters = this.pendingEnters;
    // Digits alone answered the prompt, or were a message of their own. Only then were they reported.
    const first = enters.findIndex(
      ({ unsure }) => unsure === null || !isDigits(unsure) || isReportOf(unsure, reported),
    );
    const oldest = enters[first];
    if (oldest === undefined) return undefined;
    const taken =
      oldest.unsure === null || isReportOf(oldest.unsure, reported)
        ? first
        : enters.findIndex(({ unsure }) => unsure === null);
    if (taken < 0) return undefined;
    return enters.splice(0, taken + 1).at(-1);
  }

  /** Remi wrote this text, and no Enter certainly followed. It is a draft, and more: see `mayHoldText`. */
  noteUnsent(text: string, kind: UnsentText['kind']): void {
    this.lastUnsent += 1;
    this.unsent = [...this.unsent, { number: this.lastUnsent, text, kind, cleared: false }];
    this.markDraft();
  }

  /** While it is not known whether the agent puts a sent message back into its box. */
  setMayComeBack(open: boolean): void {
    this.mayComeBack = open;
  }

  /** Text that nobody typed here is waiting in the box. */
  markDraft(): void {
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
        else this.editingKey();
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
      if (event === '3') return; // A key release.
      const text = associatedText(typed);
      // The text is what the key put into the box, whichever key and modifiers it took.
      if (text.length > 0) for (const each of text) this.key(each);
      else this.codedKey(Number(key.split(':')[0]), Number(modifier || '1'));
      return;
    }
    // xterm's form of the same: CSI 27 ; modifiers ; key ~
    const xterm = character === '~' ? /^27;(\d+);(\d+)$/.exec(parameters) : null;
    if (xterm) this.codedKey(Number(xterm[2]), Number(xterm[1]));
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
    if (code === 127 && (modifiers & ~SHIFT) === 0) {
      this.backspace();
      return;
    }
    if (modifiers === CTRL && code >= 97 && code <= 122) {
      this.key(String.fromCharCode(code - 96));
      return;
    }
    if ((modifiers & ~SHIFT) === 0 && isPrintable(code) && !isFunctionalKey(code)) {
      this.key(String.fromCodePoint(code));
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
      case '\x03': // Ctrl-C
      case '\x15': // Ctrl-U
        if (this.toPrompt) {
          // If it did reach the box, all that a report can hold is what is typed from here on.
          this.current.text = '';
          this.current.digits = 0;
          return;
        }
        this.unsent = this.unsent.map((each) => ({ ...each, cleared: true }));
        this.current = emptyBox();
        this.pendingEnters = [];
        return;
      case '\x16': // Ctrl-V pastes, also an image
      case '\x19': // Ctrl-Y puts deleted text back
        this.markDraft();
        return;
    }
    if (character < ' ' || (character >= '\x80' && character <= '\x9f')) {
      this.editingKey();
      return;
    }
    const box = this.current;
    box.draft = true;
    box.characters += 1;
    if (!SIMPLE_CHARACTER.test(character)) box.simple = false;
    if (box.text === null) return;
    // Such a digit chooses an option. If the prompt was gone already, it is typing as any other. After
    // a message that only waits for its report, it more likely was.
    const sent = this.pendingEnters.some(({ unsure }) => unsure !== null && !isDigits(unsure));
    if (alone && this.toPrompt && !sent && /^\d$/.test(character) && isDigits(box)) box.digits += 1;
    box.text = box.text.length < MAX_TEXT ? box.text + character : null;
  }

  private altKey(character: string): void {
    if (character === '\r' || character === '\n') this.markDraft();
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
    if (!box.draft) return;
    // One of these can delete more, or less, than one character of the text.
    if (!box.simple) box.text = null;
    if (box.text !== null) {
      box.text = [...box.text].slice(0, -1).join('');
      box.digits = Math.min(box.digits, box.text.length);
    }
    if (this.toPrompt || !box.simple) return;
    box.characters -= 1;
    if (box.characters === 0) this.current = emptyBox();
  }

  /** Enter does not clear a draft: it may have confirmed a dialog. The harness says what it took. */
  private enter(): void {
    // With nothing typed it most likely confirmed a dialog, and no submit signal follows.
    if (!this.current.draft) return;
    if (!this.toPrompt) {
      this.noteEnter();
    } else if (this.unsent.length > 0) {
      this.current.text = null;
    } else {
      this.pendingEnters.push({ draft: true, unsure: this.current, after: 0, message: '' });
      this.current = emptyBox();
    }
  }

  private human(raw: string): void {
    this.humanBytes += Buffer.byteLength(raw);
  }
}

/** Harnesses change tabs and line ends in what they report, so white space is not compared. */
function comparable(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Nothing but digits that a prompt may have taken, or nothing at all. */
const isDigits = ({ text, digits }: Box): boolean => text !== null && text.length === digits;

/** Whether `reported` is all that was typed, perhaps without the digits that a prompt took. */
function isReportOf({ text, digits }: Box, reported: string | undefined): boolean {
  if (text === null || reported === undefined) return false;
  const seen = comparable(reported);
  if (seen === '') return false;
  for (let taken = 0; taken <= digits; taken++)
    if (comparable(text.slice(taken)) === seen) return true;
  return false;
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
