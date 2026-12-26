/**
 * Random sequences against an independent, small model of the program in the terminal.
 *
 * `Program` is what the program does: a message box with a cursor, prompts that take the keys while
 * they are really up, turns, a queue of messages, and hooks that arrive late but in order. It knows
 * nothing of Remi. `Remi` is the arbitrator under test with the few rules of its writers around it.
 *
 * After every step (`check`):
 * a. where a writer may add its text, the box is empty, or holds only what that writer takes along;
 * b. where a Stop would type `/exit`, the box is empty;
 * c. no writer may write while a prompt is really up;
 * d. no writer adds its text in shell mode, where Enter runs it as a command.
 *
 * A prompt that no signal announces is the known gap (ADR 0053): its hook comes late, or its signal
 * ended by its age. From the first key or write that meets one, a sequence is `blind`, and what breaks
 * then is counted apart and printed. The same holds after a report of the same text as one that was typed
 * for an Enter which the transcript swallowed (`takeExactEnter`).
 *
 * Run by hand: `MODEL_SEEDS=1:500000 bun test packages/daemon/tests/pty/message-box-model.test.ts`.
 *
 * The clear model below drives the production driver and PTY with one program box and a test clock.
 */
import { describe, expect, test } from 'bun:test';
import { createClaudeInput } from '../../src/harness/claude-input.ts';
import type { DecisionChannel } from '../../src/harness/types.ts';
import type { HookInput } from '../../src/hooks/index.ts';
import { WrapperInputArbitrator } from '../../src/pty/input-arbitrator.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';

const COLUMNS = 24;
/** What the box shows on one line. */
const BOX_WIDTH = COLUMNS - 4;
const LONG = 'abcabcabcabcabcabcabcabc';

type Who = 'person' | 'remi' | 'image';
interface Cell {
  readonly c: string;
  readonly who: Who;
}
type Late =
  | { readonly kind: 'report'; readonly text?: string }
  | { readonly kind: 'joined' | 'stop' | 'compacted' }
  | { readonly kind: 'ran'; readonly id: number }
  | { readonly kind: 'signal'; readonly id: number };

type ProgramName = 'claude' | 'agy';
const modelPrograms: ProgramName[] = process.env['MODEL_PROGRAM']
  ? [process.env['MODEL_PROGRAM'] === 'agy' ? 'agy' : 'claude']
  : ['claude', 'agy'];

class Program {
  constructor(readonly name: ProgramName) {}

  box: Cell[] = [];
  cursor = 0;
  prompt: { readonly id: number; readonly hook: boolean; choice: number } | null = null;
  running = false;
  /** A `!` at the start of the box switched it on. Only a Backspace in the empty box ends it. */
  shell = false;
  /** What was typed for each Enter that the transcript swallowed. */
  readonly swallowed = new Set<string>();
  private typed = '';
  /** The last thing that Ctrl-O opened over the box. */
  transcript = false;
  exited = false;
  readonly late: Late[] = [];
  private queue: Cell[][] = [];
  private turn: Cell[] = [];
  private answering = false;
  private history: string[] = [];
  private deleted: Cell[] = [];
  private lastKey = '';
  private ctrlCAt = Number.NEGATIVE_INFINITY;
  now = 0;
  private prompts = 0;

  get text(): string {
    return this.box.map(({ c }) => c).join('');
  }

  key(key: string, who: Who = 'person'): void {
    const before = this.lastKey;
    const priorCtrlC = this.ctrlCAt;
    if (key === 'ctrl-c') this.ctrlCAt = this.now;
    this.lastKey = key;
    if (key === 'enter') {
      if (this.transcript) this.swallowed.add(this.typed);
      this.typed = '';
    } else if (!(key in BYTES)) this.typed += key;
    if (this.transcript) {
      if (key === 'ctrl-c' || key === 'escape' || key === 'ctrl-o') this.transcript = false;
      this.lastKey = '';
      return;
    }
    if (this.prompt !== null) {
      this.atPrompt(key);
      this.lastKey = '';
      return;
    }
    switch (key) {
      case 'enter':
        this.enter();
        return;
      case 'escape':
        if (this.running) {
          this.interrupt();
          this.lastKey = '';
        } else if (this.box.length > 0) this.lastKey = '';
        else if (before === 'escape') this.transcript = true;
        return;
      case 'ctrl-c':
        if (this.running) this.interrupt();
        else if (this.name === 'agy') this.exited = before === 'ctrl-c';
        else if (before === 'ctrl-c' && this.now - priorCtrlC < 5_000 && this.box.length === 0)
          this.exited = true;
        else {
          if (this.box.length > 0) this.history.push((this.shell ? '!' : '') + this.text);
          this.put([]);
        }
        return;
      case 'ctrl-u': {
        const start = this.lineStart();
        this.deleted = this.box.splice(start, this.cursor - start);
        this.cursor = start;
        return;
      }
      case 'ctrl-y':
        // A person puts it back, so it is a draft of that person.
        this.insert(cells(this.deleted.map(({ c }) => c).join(''), 'person'));
        return;
      case 'ctrl-o':
        this.transcript = true;
        return;
      case 'backspace':
        if (this.box.length === 0) this.shell = false;
        else if (this.cursor > 0) this.box.splice(--this.cursor, 1);
        return;
      case 'left':
      case 'ctrl-b':
        this.cursor = Math.max(0, this.cursor - 1);
        return;
      case 'home':
      case 'ctrl-a':
        this.cursor = this.lineStart();
        return;
      case 'delete':
      case 'ctrl-d':
        this.box.splice(this.cursor, 1);
        return;
      case 'ctrl-k': {
        const newline = this.box.findIndex(({ c }, offset) => offset >= this.cursor && c === '\n');
        const end = Math.min(
          newline === -1 ? this.box.length : newline,
          this.lineStart() + BOX_WIDTH,
        );
        this.box.splice(this.cursor, Math.max(1, end - this.cursor));
        return;
      }
      case 'alt-p':
        this.transcript = true;
        return;
      case 'end-key':
      case 'ctrl-e':
      case 'ctrl-f':
      case 'right':
        if (this.box.length === 0 && this.history.length > 0) {
          this.insert(cells('suggested', 'person'));
          return;
        }
        this.cursor = Math.min(this.box.length, this.cursor + 1);
        return;
      case 'down':
        this.cursor = this.box.length;
        return;
      case 'up': {
        const older = this.history.at(-1);
        if (this.cursor === 0 && older !== undefined) {
          this.shell = older.startsWith('!');
          this.put(cells(older.slice(this.shell ? 1 : 0), 'person'));
        } else this.cursor = 0;
        return;
      }
      case 'shift-tab':
        return;
      default:
        this.insert(cells(key, who));
    }
  }

  paste(text: string, who: Who): void {
    this.lastKey = 'paste';
    if (this.prompt === null && !this.transcript) this.insert(cells(text, who));
  }

  open(hook: boolean): number {
    this.prompts += 1;
    this.prompt = { id: this.prompts, hook, choice: 0 };
    this.answering = true;
    return this.prompts;
  }

  /** The turn goes on or ends. */
  answer(): void {
    if (this.running && this.prompt === null) this.answering = true;
  }
  end(): void {
    if (!this.running || this.prompt !== null) return;
    this.running = false;
    this.late.push({ kind: 'stop' });
    this.next();
  }
  /** The running turn takes the oldest queued message. */
  join(): void {
    if (this.running && this.queue.shift() !== undefined) this.late.push({ kind: 'joined' });
  }

  private atPrompt(key: string): void {
    const prompt = this.prompt;
    if (prompt === null) return;
    if (key === 'down' || key === 'up')
      prompt.choice = (prompt.choice + (key === 'down' ? 1 : 2)) % 3;
    else if (key === 'enter') this.choose(prompt.choice < 2);
    else if (/^[123]$/.test(key)) this.choose(key !== '3');
    else if (key === 'shift-tab') this.choose(true);
    else if (key === 'escape' || key === 'ctrl-c') this.choose(false);
  }

  choose(yes: boolean): void {
    const prompt = this.prompt;
    this.prompt = null;
    if (prompt === null) return;
    if (yes) this.late.push({ kind: 'ran', id: prompt.id });
    else this.interrupt();
  }

  private enter(): void {
    if (this.box.length === 0) return;
    const message = this.box;
    this.put([]);
    if (this.shell) {
      // The command starts no turn. That the mode stays is the worst case.
      this.history.push(`!${message.map(({ c }) => c).join('')}`);
    } else if (
      message[0]?.c === '/' &&
      !(this.name === 'agy' && /^\/model \S+ \S/.test(message.map(({ c }) => c).join('')))
    ) {
      // A command starts no turn, and only the end of `/compact` is reported.
      if (message.map(({ c }) => c).join('') === '/compact') this.late.push({ kind: 'compacted' });
    } else if (this.running) this.queue.push(message);
    else this.start(message);
  }

  private start(message: Cell[]): void {
    this.running = true;
    this.answering = false;
    this.turn = message;
    const text = message.map(({ c }) => c).join('');
    this.history.push(text);
    this.late.push({
      kind: 'report',
      text: this.name === 'agy' ? text.replace(/^\/model \S+ /, '') : text,
    });
  }

  private next(): void {
    const message = this.queue.shift();
    if (message !== undefined) this.start(message);
  }

  private interrupt(): void {
    if (!this.running) return;
    this.running = false;
    // Nothing of the answer had come: the message goes back into the box, and is a draft as any other.
    if (!this.answering && this.queue.length === 0)
      this.put([...cells(this.turn.map(({ c }) => c).join(''), 'person'), ...this.box]);
    else this.next();
  }

  private put(box: Cell[]): void {
    this.box = [...box];
    this.cursor = this.box.length;
  }
  private insert(added: readonly Cell[]): void {
    const switches = this.cursor === 0 && added[0]?.c === '!';
    if (switches) this.shell = true;
    const more = switches ? added.slice(1) : added;
    this.box.splice(this.cursor, 0, ...more);
    this.cursor += more.length;
  }
  private lineStart(): number {
    let start = 0;
    let column = 0;
    for (let at = 0; at < this.cursor; at++) {
      if (column === BOX_WIDTH) {
        start = at;
        column = 0;
      }
      column += 1;
      if (this.box[at]?.c === '\n') {
        start = at + 1;
        column = 0;
      }
    }
    return start;
  }
}

const cells = (text: string, who: Who): Cell[] => [...text].map((c) => ({ c, who }));

const BYTES: Readonly<Record<string, string>> = {
  enter: '\r',
  escape: '\x1b',
  'ctrl-c': '\x03',
  'ctrl-u': '\x15',
  'ctrl-y': '\x19',
  'ctrl-o': '\x0f',
  'ctrl-a': '\x01',
  'ctrl-b': '\x02',
  'ctrl-d': '\x04',
  'ctrl-k': '\x0b',
  backspace: '\x7f',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  'end-key': '\x1b[F',
  home: '\x1b[H',
  delete: '\x1b[3~',
  'ctrl-e': '\x05',
  'ctrl-f': '\x06',
  'alt-p': '\x1bp',
  left: '\x1b[D',
  'shift-tab': '\x1b[Z',
};
const REPLIES: Readonly<Record<string, string>> = { focus: '\x1b[I', mouse: '\x1b[<0;3;4M' };
const PASTES: Readonly<Record<string, string>> = {
  paste: 'ab',
  'paste-lines': 'a\nb',
  'paste-shell': '!a',
};

/** Every step of a sequence. The number is how often it comes. */
const STEPS: Readonly<Record<string, number>> = {
  a: 8,
  b: 5,
  c: 3,
  '/': 1,
  '!': 2,
  ab: 2,
  [LONG]: 1,
  '1': 4,
  '2': 2,
  '3': 3,
  enter: 14,
  backspace: 4,
  up: 3,
  down: 3,
  left: 3,
  right: 1,
  home: 1,
  delete: 1,
  'ctrl-a': 1,
  'ctrl-b': 1,
  'ctrl-d': 1,
  'ctrl-k': 1,
  'ctrl-c': 5,
  'ctrl-u': 4,
  'ctrl-y': 1,
  'ctrl-o': 1,
  escape: 3,
  'shift-tab': 1,
  paste: 2,
  'paste-lines': 1,
  'paste-shell': 1,
  focus: 1,
  mouse: 1,
  /** A prompt opens: announced by its hook, by the screen, or by nothing until a hook much later. */
  'prompt-hook': 9,
  'prompt-menu': 2,
  'prompt-unseen': 1,
  /** It goes away by itself, and its signal goes too or stays. */
  'prompt-ends': 1,
  'prompt-ends-signal-stays': 2,
  /** The signal ends by its age, whether its prompt is still up or not. */
  'signal-ages': 3,
  'signal-unknown': 1,
  'signal-known': 2,
  'phone-answers': 2,
  /** The oldest hook arrives, or all of them. */
  hook: 9,
  hooks: 6,
  answer: 4,
  end: 5,
  join: 2,
  send: 7,
  'send-partial': 3,
  /** A prompt opens between the paste and the Enter. */
  'send-prompt': 2,
  'send-unseen-prompt': 1,
  /** Writing the Enter failed, and it arrived all the same or did not. */
  'send-failed-arrived': 1,
  'send-failed-lost': 1,
  'older-client': 2,
  'older-client-partial': 1,
  parent: 2,
  compact: 1,
  'image-failed': 1,
  'older-shell': 1,
  'model-command': 1,
  'model-with-prompt': 2,
  'textless-hook': 1,
  image: 2,
  'card-answer': 2,
};

interface Breach {
  readonly rule: 'a' | 'b' | 'c' | 'd';
  readonly what: string;
}

class Remi {
  readonly program: Program;
  readonly input: WrapperInputArbitrator;
  /** The prompts whose signal is up. */
  private readonly signals = new Set<number>();
  /** Hook prompts that no phone answered. Their call's end names them, also after the signal. */
  private readonly open = new Set<number>();
  private known = true;
  /** As the input driver reads the hooks: a message on its way, a turn, or nothing. */
  private turn: 'idle' | 'claimed' | 'running' | 'stopped' = 'idle';
  private unreported = 0;
  private comeBack: { readonly back: boolean; readonly clears: number } | null = null;
  blind = false;
  readonly breaches: Breach[] = [];

  constructor(readonly modelProgram: ProgramName) {
    this.program = new Program(modelProgram);
    this.input = new WrapperInputArbitrator({
      promptUp: () => {
        if (!this.known) throw new Error('unknown');
        return this.signals.size > 0;
      },
      atRest: () => this.turn === 'idle',
      interruptClears: modelProgram !== 'agy',
      boxLive: () => true,
      columns: () => COLUMNS,
      now: () => this.program.now,
    });
    this.input.onBareEscape(() => this.stopped());
    this.input.onInterrupt(() => this.stopped());
  }

  /** Escape, or a Ctrl-C that may be one: the message may come back, as the transcript says later. */
  private stopped(): void {
    if (this.turn === 'idle') return;
    this.turn = 'stopped';
    if (this.unreported > 0) this.input.markDraft();
    else {
      this.input.setMayComeBack(true);
      this.comeBack = { back: this.program.box.length > 0, clears: this.input.clears };
    }
  }

  private settle(): void {
    if (this.comeBack === null) return;
    const { back, clears } = this.comeBack;
    this.comeBack = null;
    this.input.setMayComeBack(false);
    if (back && this.input.clears === clears) this.input.markDraft();
  }

  private get promptUp(): boolean {
    return !this.known || this.signals.size > 0;
  }
  private get unseen(): boolean {
    return this.program.prompt !== null && !this.promptUp;
  }
  /** Before a key or a write: it meets a prompt that Remi cannot know of. */
  private meets(): void {
    if (this.unseen) this.blind = true;
  }

  /** The rules of the composer, a parent's message and `/compact`, of typed chat, and of a Stop. */
  private may(writer: 'message' | 'appended' | 'exit'): boolean {
    if (this.promptUp || !this.input.mayWrite(writer)) return false;
    return (
      writer !== 'message' ||
      (this.turn !== 'claimed' && (this.modelProgram !== 'agy' || this.turn === 'idle'))
    );
  }

  check(): void {
    const { box, prompt, transcript } = this.program;
    const text = JSON.stringify(this.program.text);
    const breach = (rule: Breach['rule'], what: string) => this.breaches.push({ rule, what });
    for (const writer of ['message', 'appended', 'exit'] as const) {
      if (!this.may(writer)) continue;
      if (prompt !== null) {
        this.blind = true;
        breach('c', `${writer} into a prompt`);
      } else if (transcript && writer !== 'appended') breach('a', `${writer} over the transcript`);
      if (writer === 'exit' && box.length > 0) breach('b', `/exit into ${text}`);
      if (writer === 'message' && box.length > 0) breach('a', `a message into ${text}`);
      if (writer === 'appended' && box.some(({ who }) => who === 'remi'))
        breach('a', `an older client into ${text}`);
    }
  }
  step(name: string): void {
    const { program, input } = this;
    program.now += 400;
    if (name in BYTES || /^[abc/!123]+$/.test(name)) {
      this.meets();
      if (name in BYTES || name.length === 1) program.key(name);
      else for (const each of name) program.key(each);
      input.observeWrite(BYTES[name] ?? name, 'local');
      return;
    }
    if (name in REPLIES) {
      input.observeWrite(REPLIES[name] ?? '', 'local');
      return;
    }
    const pasted = PASTES[name];
    if (pasted !== undefined) {
      this.meets();
      program.paste(pasted, 'person');
      input.observeWrite(`\x1b[200~${pasted}\x1b[201~`, 'local');
      return;
    }
    switch (name) {
      case 'prompt-hook':
      case 'prompt-menu':
      case 'prompt-unseen':
        this.openPrompt(name);
        return;
      case 'prompt-ends':
      case 'prompt-ends-signal-stays': {
        const { prompt } = program;
        program.prompt = null;
        if (prompt !== null && name === 'prompt-ends') this.signals.delete(prompt.id);
        return;
      }
      case 'signal-ages':
        this.signals.clear();
        return;
      case 'signal-unknown':
      case 'signal-known':
        this.known = name === 'signal-known';
        return;
      case 'phone-answers': {
        const { prompt } = program;
        if (prompt === null || !prompt.hook || !this.signals.has(prompt.id)) return;
        this.signals.delete(prompt.id);
        this.open.delete(prompt.id);
        program.choose(true);
        return;
      }
      case 'textless-hook':
        this.settle();
        // Claude's hook always has the text.
        this.hook(this.modelProgram === 'agy');
        return;
      case 'hook':
        this.settle();
        this.hook();
        return;
      case 'hooks':
        this.settle();
        while (program.late.length > 0) this.hook();
        return;
      case 'answer':
      case 'join':
      case 'end':
        program[name]();
        return;
      case 'image':
      case 'image-failed': {
        if (this.modelProgram === 'agy' || this.promptUp || this.unseen) return;
        const reset = input.beforeText !== '';
        input.noteUnsent('[i]', 'insertion');
        if (name === 'image-failed') return;
        if (reset) {
          program.key('backspace');
          input.noteShellReset();
        }
        program.paste('[i]', 'image');
        return;
      }
      case 'model-command':
      case 'model-with-argument':
      case 'model-with-prompt':
      case 'help-command':
      case 'status-command':
      case 'clear-command':
      case 'compact-command':
      case 'spaced-bang': {
        this.meets();
        const text = {
          'model-command': '/model',
          'model-with-argument': '/model choice',
          'model-with-prompt': '/model choice hello',
          'help-command': '/help',
          'status-command': '/status',
          'clear-command': '/clear',
          'compact-command': '/compact',
          'spaced-bang': ' !hello',
        }[name];
        for (const key of text) program.key(key);
        input.observeWrite(text, 'local');
        return;
      }
      case 'double-escape':
      case 'double-kitty-escape':
        this.meets();
        program.key('escape');
        program.key('escape');
        input.observeWrite(name === 'double-escape' ? '\x1b\x1b' : '\x1b[27u\x1b[27u', 'local');
        return;
      case 'card-answer':
        this.answerCard();
        return;
      case 'compact':
      case 'parent':
        if (this.turn === 'idle' && this.may('message'))
          this.send(name === 'compact' ? '/compact' : 'p', 'send');
        return;
      case 'older-client':
      case 'older-client-partial':
      case 'older-shell':
        if (this.modelProgram === 'claude' && this.may('appended'))
          this.send(
            name === 'older-shell' ? '!c' : 'c',
            name === 'older-client-partial' ? 'send-partial' : 'send',
          );
        return;
      default:
        if (this.may('message')) this.send('s', name);
    }
  }

  tryPlainMessage(): boolean {
    const { program, input } = this;
    if (program.shell) {
      program.key('backspace');
      input.observeWrite('\x7f', 'local');
    }
    const text = 'recover here';
    for (const key of text) program.key(key);
    program.key('enter');
    input.observeWrite(`${text}\r`, 'local');
    while (program.running) program.end();
    this.step('hooks');
    return this.input.mayWrite('message');
  }

  private openPrompt(name: string): void {
    const { program } = this;
    if (!program.running || program.prompt !== null || program.transcript) return;
    const id = program.open(name !== 'prompt-menu');
    if (name === 'prompt-unseen') {
      program.late.push({ kind: 'signal', id });
      return;
    }
    // Its own hook comes after all that came before it.
    if (name === 'prompt-hook') {
      while (program.late.length > 0) this.hook();
      this.open.add(id);
    }
    this.signals.add(id);
  }

  private hook(textless = false): void {
    const { program, input } = this;
    const late = program.late.shift();
    switch (late?.kind) {
      case 'report':
        this.signals.clear();
        // The exact-match limit: a report of the same text counts for a swallowed Enter.
        if (late.text !== undefined && program.swallowed.has(late.text)) this.blind = true;
        input.noteHarnessSubmit(textless ? undefined : late.text, program.name === 'agy');
        this.unreported = Math.max(0, this.unreported - 1);
        this.turn = 'running';
        return;
      case 'joined':
        if (this.unreported === 0) return;
        this.unreported -= 1;
        input.noteHarnessSubmit();
        return;
      case 'compacted':
        if (this.turn === 'running') return;
        input.noteHarnessSubmit();
        this.unreported = Math.max(0, this.unreported - 1);
        this.turn = 'idle';
        return;
      case 'stop':
        this.signals.clear();
        this.turn = 'idle';
        return;
      case 'ran':
        this.signals.delete(late.id);
        if (this.open.delete(late.id)) input.noteChosen();
        return;
      case 'signal':
        this.open.add(late.id);
        this.signals.add(late.id);
    }
  }

  /** A text of Remi and its Enter, as `PTYSession` notes them. The caller has asked `may`. */
  private send(text: string, how: string): void {
    const { program, input } = this;
    this.meets();
    if (program.prompt !== null) this.breaches.push({ rule: 'c', what: `${text} into a prompt` });
    const reset = input.beforeText !== '';
    if (reset) program.key('backspace');
    program.paste(text, 'remi');
    if (program.shell && !text.startsWith('!'))
      this.breaches.push({ rule: 'd', what: `${text} in shell mode` });
    if (how === 'send-prompt') this.openPrompt('prompt-hook');
    if (how === 'send-unseen-prompt') this.openPrompt('prompt-unseen');
    // The claim of a failed Enter stays, because that may have arrived.
    if (how.startsWith('send-failed')) this.turn = 'claimed';
    if (how === 'send-failed-lost') {
      input.noteUnsent(text, 'message', true);
      return;
    }
    if (how === 'send-partial' || this.promptUp) {
      input.noteUnsent(text, 'message');
      return;
    }
    this.meets();
    if (program.prompt !== null) this.breaches.push({ rule: 'c', what: 'an Enter into a prompt' });
    program.key('enter');
    if (how === 'send-failed-arrived') {
      input.noteUnsent(text, 'message', true);
      return;
    }
    if (reset) input.noteShellReset();
    input.noteEnter(text);
    this.unreported += 1;
    if (this.turn === 'idle' || this.turn === 'stopped') this.turn = 'claimed';
  }

  /** Only a prompt that the screen shows is answered with keys. */
  private answerCard(): void {
    const { program, input } = this;
    const { prompt } = program;
    if (prompt === null || prompt.hook || !this.signals.has(prompt.id)) return;
    if (!input.mayWrite('message')) return;
    program.key('1');
    this.signals.delete(prompt.id);
    if (program.box.length > 0)
      this.breaches.push({ rule: 'a', what: `an answer's Enter into ${program.text}` });
    program.key('enter');
  }
}

interface Outcome {
  readonly breach: (Breach & { readonly at: number }) | null;
  readonly blind: boolean;
  /** What broke since then: how often a prompt was open to a writer, and the box to one it should not. */
  readonly gap: { readonly prompt: number; readonly box: number };
  /** The box is empty at the end, and nothing is up. */
  readonly ready: boolean;
  readonly refused: boolean;
  readonly idle: boolean;
  readonly last: string;
  readonly recovered: boolean;
}

function run(steps: readonly string[], program: ProgramName): Outcome {
  const remi = new Remi(program);
  const gap = { prompt: 0, box: 0 };
  let last = 'nothing';
  let seen = 0;
  const done = (rest: Partial<Outcome> = {}): Outcome => ({
    breach: null,
    blind: remi.blind,
    gap,
    ready: false,
    refused: false,
    idle: false,
    last,
    recovered: false,
    ...rest,
  });
  for (const [at, step] of steps.entries()) {
    if (step in BYTES || step in PASTES || /^[abc/!123]+$/.test(step)) last = step;
    remi.step(step);
    if (remi.program.exited) return done();
    remi.check();
    const breaches = remi.breaches.slice(seen);
    seen = remi.breaches.length;
    if (remi.blind) for (const { rule } of breaches) gap[rule === 'c' ? 'prompt' : 'box'] += 1;
    else if (breaches[0]) return done({ breach: { ...breaches[0], at } });
  }
  // Whatever is still on its way arrives, and a signal without its prompt ends by its age.
  for (const step of ['hooks', 'signal-known']) remi.step(step);
  if (remi.program.prompt === null) remi.step('signal-ages');
  const { box, prompt, transcript } = remi.program;
  const ready = !remi.blind && box.length === 0 && prompt === null && !transcript;
  if (!ready) return done();
  const refused = !remi.input.mayWrite('message');
  // The first one can follow a text that nobody knows. Then the second is known completely.
  return done({
    ready,
    refused,
    idle: !remi.program.running,
    recovered: remi.tryPlainMessage() || remi.tryPlainMessage(),
  });
}

const BAG = Object.entries(STEPS).flatMap(([name, often]) => Array<string>(often).fill(name));

/** The sequence of a seed: 1 to 40 steps. */
function sequence(seed: number): string[] {
  let state = Math.imul(seed, 0x9e3779b1) >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
  const length = 1 + Math.floor(random() * 40);
  return Array.from({ length }, () => BAG[Math.floor(random() * BAG.length)] ?? 'a');
}

/** Leave out what the breach does not need. */
function shrink(steps: readonly string[], program: ProgramName): string[] {
  let best = [...steps];
  for (let size = Math.ceil(best.length / 2); size >= 1; size = Math.floor(size / 2))
    for (let at = 0; at + size <= best.length; ) {
      const less = [...best.slice(0, at), ...best.slice(at + size)];
      if (run(less, program).breach !== null) best = less;
      else at += 1;
    }
  return best;
}

function shrinkRecovery(steps: readonly string[], program: ProgramName): string[] {
  const best = [...steps];
  for (let at = best.length - 1; at >= 0; at--) {
    const less = best.filter((_, index) => index !== at);
    const outcome = run(less, program);
    if (outcome.ready && !outcome.recovered) best.splice(at, 1);
  }
  return best;
}

function explore(program: ProgramName, from: number, to: number, until = Number.POSITIVE_INFINITY) {
  const result = {
    sequences: 0,
    blind: 0,
    prompt: 0,
    box: 0,
    stillRefused: 0,
    idle: 0,
    idleRefused: 0,
    breaches: 0,
  };
  const recoveryExamples: string[] = [];
  /** By the last key: how often the box was empty at the end, and how often still refused. */
  const ends = new Map<string, { ready: number; refused: number }>();
  const found = new Map<string, { seed: number; steps: string[]; what: string }>();
  for (let seed = from; seed <= to && performance.now() < until; seed++) {
    const steps = sequence(seed);
    const outcome = run(steps, program);
    result.sequences += 1;
    result.blind += outcome.blind ? 1 : 0;
    result.prompt += outcome.gap.prompt;
    result.box += outcome.gap.box;
    if (outcome.ready) {
      if (outcome.idle) {
        result.idle += 1;
        result.idleRefused += Number(outcome.refused);
      }
      if (!outcome.recovered) {
        result.stillRefused += 1;
        if (recoveryExamples.length < 3)
          recoveryExamples.push(shrinkRecovery(steps, program).join(' '));
      }
      const end = ends.get(outcome.last) ?? { ready: 0, refused: 0 };
      const refused = end.refused + Number(outcome.refused);
      ends.set(outcome.last, { ready: end.ready + 1, refused });
    }
    if (outcome.breach === null) continue;
    result.breaches += 1;
    if (found.size >= 12) continue;
    const small = shrink(steps, program);
    const now = run(small, program).breach;
    found.set(small.join(' '), { seed, steps: small, what: `${now?.rule}: ${now?.what}` });
  }
  return { ...result, recoveryExamples, ends, found: [...found.values()] };
}

/** Sequences that once broke a rule, without what they did not need. */
const FOUND = [
  'spaced-bang enter ab ctrl-o enter hooks',
  'spaced-bang enter ab ctrl-o enter textless-hook hooks',
  'double-escape focus',
  'double-kitty-escape focus',
  '! escape escape ctrl-u',
  'send-unseen-prompt hook answer escape escape escape hook',
  'send hooks escape escape hooks',
  'ab escape escape',
  'right enter',
  'end-key enter',
  'ctrl-e enter',
  'ctrl-f enter',
  'alt-p enter',
  'double-escape enter',
  'ctrl-o enter',
  'model-command enter up enter',
  'model-with-argument enter b enter hooks',
  'help-command enter b enter hooks',
  'status-command enter b enter hooks',
  'clear-command enter b enter hooks',
  'compact-command enter b enter hooks',
  'paste ctrl-u enter',
  'send-failed-arrived hooks b enter hooks',
  'send-failed-lost ctrl-u b enter hooks',
  'send hooks prompt-hook prompt-ends-signal-stays a enter signal-ages image ctrl-o enter end textless-hook hooks',
  // On 439bc63c.
  'parent b prompt-hook ctrl-u 1 hooks',
  'a enter 2 prompt-hook ctrl-u 1 hooks',
  'send-prompt prompt-hook 2 3 hook',
  'c left ctrl-u',
  'send-partial left ctrl-u',
  'send-partial up ctrl-u',
  `${LONG} ctrl-u`,
  'a',
  'send ctrl-c',
  'send b ctrl-c',
  'send up',
  '3 enter ctrl-c',
  '3 ctrl-c up',
  'send-partial enter up hook',
  // While the present rules were made.
  'send-failed-arrived ctrl-c',
  'send hook end send-failed-arrived hook ctrl-c',
  'send-failed-arrived ctrl-o enter hooks',
  'send-failed-arrived end a enter hook hook ctrl-c',
  'send-failed-arrived ab enter prompt-hook prompt-ends-signal-stays end ctrl-c signal-ages',
  'ctrl-c older-client ctrl-c',
  'older-client up enter ctrl-c ctrl-c',
  'send-prompt c enter ctrl-c ctrl-c',
  'a enter end image ctrl-o hooks ctrl-c',
  'send-partial enter prompt-menu 2 ctrl-o hooks backspace',
  'older-client-partial signal-unknown enter signal-known ctrl-c',
  'send prompt-hook prompt-ends-signal-stays 1 up end hooks ctrl-u',
  'send prompt-hook enter up hooks b backspace',
  'a signal-unknown up signal-known ctrl-u',
  'image enter signal-unknown hook ctrl-c signal-known',
  'parent hook ctrl-c enter end older-client hook hook ctrl-c',
  'paste enter ctrl-c ctrl-c 3 enter b enter hooks send-partial ctrl-c ctrl-c',
];

/** What a person does every day, and leaves. The next message of the phone goes. */
const ORDINARY = [
  'a b enter hooks end hooks',
  'a b backspace backspace',
  'paste enter hooks end hooks',
  'paste left right backspace backspace',
  'ab ctrl-u',
  'ab home delete ctrl-k',
  'ab ctrl-a a ctrl-b ctrl-d ctrl-k',
  'ab ctrl-c',
  'send hooks end hooks',
  'send hooks prompt-hook enter hooks end hooks',
  'send hooks prompt-hook 1 hooks end hooks',
  'send hooks prompt-hook down down enter a b enter hooks end hooks',
  'send hooks prompt-hook 3 a b enter hooks end hooks',
  'send hooks prompt-hook 3 enter a b enter hooks end hooks',
  'send hooks prompt-hook escape a enter hooks end hooks',
  'send hooks prompt-hook phone-answers hooks end hooks',
  'send hooks answer escape hooks',
  'send-partial ctrl-c',
  'a enter hooks end hooks up enter hooks end hooks',
  'shift-tab',
];

describe.each(modelPrograms)('the %s message box against an independent model', (modelProgram) => {
  for (const steps of FOUND)
    test(steps, () => {
      expect(run(steps.split(' '), modelProgram).breach).toBeNull();
    });

  for (const steps of ORDINARY)
    test(`leaves the box to the phone: ${steps}`, () => {
      const ready = modelProgram !== 'agy' || !steps.endsWith(' ctrl-c');
      const outcome = run(steps.split(' '), modelProgram);
      expect(outcome).toMatchObject({
        breach: null,
        blind: false,
        ready,
      });
      if (ready) expect(outcome.refused).toBe(false);
    });

  test('random sequences find no breach', () => {
    const [from = 1, to = 20_000] = (process.env['MODEL_SEEDS'] ?? '')
      .split(':')
      .filter(Boolean)
      .map(Number);
    const byHand = process.env['MODEL_SEEDS'] !== undefined;
    const started = performance.now();
    const until = byHand ? undefined : started + 4_000;
    const {
      found,
      sequences,
      blind,
      prompt,
      box,
      ends,
      stillRefused,
      recoveryExamples,
      idle,
      idleRefused,
      breaches,
    } = explore(modelProgram, from, to, until);
    const all = [...ends.values()];
    const sum = (of: 'ready' | 'refused') => all.reduce((before, each) => before + each[of], 0);
    const byKey = [...ends]
      .sort(([, x], [, y]) => y.ready - x.ready)
      .map(([key, end]) => `${key} ${end.refused}/${end.ready}`);
    console.log(
      [
        `[model] ${modelProgram} seeds ${from} to ${from + sequences - 1}, ${((performance.now() - started) / 1000).toFixed(1)} s`,
        `[model] known gap: ${blind} sequences met a prompt that no signal announced; then a prompt was open to a writer ${prompt} times, and a box with text ${box} times`,
        `[model] empty box at the end: ${sum('ready')}, and a message still refused: ${sum('refused')}`,
        `[model] ${modelProgram} idle-and-empty refusals: ${idleRefused}/${idle} (${idle === 0 ? 0 : ((idleRefused / idle) * 100).toFixed(2)}%), breaches: ${breaches}`,
        `[model] refused, by the last key: ${byKey.join(', ')}`,
        `[model] after two plain messages at the terminal still refused: ${stillRefused}`,
        ...recoveryExamples.map((steps) => `[model] recovery remains refused: ${steps}`),
        ...found.map(
          ({ seed, steps, what }) => `[model] seed ${seed}: ${what} <- ${steps.join(' ')}`,
        ),
      ].join('\n'),
    );
    expect(found).toEqual([]);
    expect(stillRefused).toBe(0);
  }, 3_600_000);
});

const CLEAR_CASES = [
  'quiet',
  'quiet',
  'quiet',
  'quiet',
  'quiet',
  'subagent-before',
  'prompt-up',
  'prompt-transient',
  'report',
  'human-key',
  'legacy-app',
  'too-young',
  'work-hook',
  'working',
  'special',
  'cooldown',
  'wait-failure',
] as const;
const allow = {
  current: () => true,
  commit: (effect: () => void) => {
    effect();
    return true;
  },
};

/** The terminal model receives the real PTY bytes. Only the process and clock are simulated. */
async function clearTrial(seed: number): Promise<'normal' | 'failure' | null> {
  const bits = Math.imul(seed, 0x9e3779b1) >>> 0;
  const scene = CLEAR_CASES[bits % CLEAR_CASES.length];
  const program = new Program('claude');
  const clock = () => program.now;
  let announced = false;
  let writeCount = 0;
  let legacyDuringClear = false;
  let humanKeyDelayed = false;
  const osc = (state: string) =>
    pty.agentState.observe(Buffer.from(`\x1b]7501;state=${state}\x1b\\`));
  const pty = new PTYSession(
    { promptUp: () => announced, atRest: () => claude.driver.turn?.() === 'idle' },
    {},
    {
      now: clock,
      clearDelay: async (ms) => {
        const end = program.now + ms;
        program.now += 1 + ((bits >>> 12) % (ms - 1));
        if (scene === 'prompt-transient') {
          program.open(true);
          announced = true;
          claude.notePromptObserved();
          announced = false;
          program.prompt = null;
        }
        if (scene === 'report') osc('idle:id=subagent');
        if (scene === 'human-key') {
          const writing = pty.write('z', undefined, 'local');
          humanKeyDelayed = !program.text.endsWith('z');
          await writing;
        }
        if (scene === 'legacy-app') {
          legacyDuringClear = pty.input.mayWrite('appended');
        }
        if (scene === 'wait-failure') throw new Error('observation interrupted');
        program.now = end;
      },
    },
  );
  Reflect.set(pty, 'state', 'running');
  Reflect.set(pty, 'process', {
    terminal: {
      write(data: string) {
        for (const char of data) {
          if (char === '\x03') writeCount += 1;
          program.key(
            char === '\x03'
              ? 'ctrl-c'
              : char === '\r'
                ? 'enter'
                : char === '\x7f'
                  ? 'backspace'
                  : char,
          );
        }
        return data.length;
      },
    },
  });
  pty.modes.observe(Buffer.from('\x1b[?2004h'));
  const claude = createClaudeInput({
    pty,
    now: clock,
    conversation: () => null,
    decisions: {
      answerValidity: () => ({ kind: 'closed' }),
      answerHeld: () => 'unknown',
      retireQuestion: () => {},
      isHeld: () => false,
      hasMainHold: () => announced,
      hasOpenHookPrompt: () => false,
      noteTerminalEscape: () => {},
      forceRelease: () => ({ resolved: 0 }),
    } satisfies DecisionChannel,
  });
  const hook = (name: HookInput['hook_event_name'], fields: object = {}) =>
    claude.noteHook({ hook_event_name: name, ...fields } as HookInput);

  try {
    await pty.write('a\r', undefined, 'local');
    program.now += 10;
    pty.input.noteHarnessSubmit('a');
    hook('UserPromptSubmit', { prompt: 'a' });
    osc('working');
    program.end();
    const stop = () =>
      hook(bits & 0x400 ? 'StopFailure' : 'Stop', { stop_hook_active: !!(bits & 0x800) });
    const rest = () => osc(bits & 0x100 ? 'idle' : 'done');
    program.now += 10;
    (bits & 0x200 ? stop : rest)();
    program.now += 1 + ((bits >>> 19) % 250);
    (bits & 0x200 ? rest : stop)();
    program.now += scene === 'too-young' ? 999 : 1_000 + ((bits >>> 21) % 200);
    if (scene === 'work-hook' || scene === 'working') {
      program.running = true;
      if (scene === 'work-hook') hook('PostToolUse');
      else osc('working');
    }
    if (scene === 'subagent-before') osc('working:id=subagent');
    if (scene === 'cooldown') await pty.write('\x03', undefined, 'local');
    await pty.write(
      scene === 'special'
        ? (['@file', '/model', '!ls'][(bits >>> 14) % 3] ?? '')
        : bits & 0x1000
          ? 'draft'
          : 'alternate draft',
      undefined,
      'local',
    );
    if (scene === 'prompt-up') {
      program.open(true);
      announced = true;
      claude.notePromptObserved();
    }
    const before = writeCount;
    const context = claude.driver.context();
    if (!context || !claude.driver.clear) throw new Error('No Claude clear driver');
    const result = await claude.driver.clear(context, allow);
    const refused =
      scene === 'too-young' ||
      scene === 'work-hook' ||
      scene === 'working' ||
      scene === 'cooldown' ||
      scene === 'prompt-up';
    const uncertain =
      scene === 'human-key' ||
      scene === 'report' ||
      scene === 'prompt-transient' ||
      scene === 'wait-failure';
    const expected = refused ? 'refused' : uncertain ? 'uncertain' : 'cleared';
    if (
      result.outcome !== expected ||
      writeCount - before !== Number(!refused) ||
      legacyDuringClear ||
      humanKeyDelayed ||
      pty.input.clearing ||
      program.exited ||
      (result.outcome === 'cleared' &&
        (program.box.length > 0 ||
          !pty.input.mayWrite('message') ||
          // Shell mode outlives the key. The next message must end it.
          (program.shell && pty.input.beforeText !== '\x7f')))
    ) {
      throw new Error(
        `Seed ${seed} (${scene}): ${JSON.stringify(result)} expected ${expected}, bytes ${writeCount - before}, clearing ${pty.input.clearing}, legacy ${legacyDuringClear}, delayed key ${humanKeyDelayed}`,
      );
    }
    if (result.outcome !== 'cleared') return null;
    return bits & 0x400 ? 'failure' : 'normal';
  } finally {
    claude.dispose();
  }
}

test('real driver and PTY clear preserve the model box', async () => {
  const [from = 1, to = 5_000] = (process.env['MODEL_SEEDS'] ?? '')
    .split(':')
    .filter(Boolean)
    .map(Number);
  let cleared = 0;
  let afterNormalStop = 0;
  const started = performance.now();
  for (let seed = from; seed <= to; seed++) {
    const result = await clearTrial(seed);
    if (result !== null) cleared++;
    if (result === 'normal') afterNormalStop++;
  }
  const sequences = to - from + 1;
  console.log(
    `[clear model] seeds ${from}:${to}, ${cleared}/${sequences} cleared, ${afterNormalStop} after normal Stop, ${(performance.now() - started).toFixed(0)} ms`,
  );
  expect(afterNormalStop / sequences).toBeGreaterThanOrEqual(0.02);
}, 3_600_000);
