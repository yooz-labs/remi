import { describe, expect, test } from 'bun:test';
import { AgentStateObserver } from '../../src/pty/agent-state-observer.ts';
import { AGY_ESCAPE_CLEAR, CTRL_C_CLEAR, beginBoxClear } from '../../src/pty/clear-box.ts';
import { type ProgramSignals, WrapperInputArbitrator } from '../../src/pty/input-arbitrator.ts';
import { VtModeObserver } from '../../src/pty/vt-mode-observer.ts';

/** Most of these are about typing into the message box, with no prompt over it. */
const noPrompt: ProgramSignals = {
  promptUp: () => false,
  atRest: () => true,
  boxLive: () => true,
  columns: () => 120,
};
/** The same, with a prompt while `up` says so. */
const at = (up: (() => boolean) | undefined): ProgramSignals => ({ ...noPrompt, promptUp: up });

function typed(...writes: string[]): WrapperInputArbitrator {
  const input = new WrapperInputArbitrator(noPrompt);
  for (const write of writes) input.observeWrite(write, 'local');
  return input;
}
const BACKSPACE = '\x7f';
/** Who may write: anyone's own message, an older client, a Stop. */
const may = (input: WrapperInputArbitrator) =>
  [input.mayWrite('message'), input.mayWrite('appended'), input.mayWrite('exit')] as const;
const NOBODY = [false, false, false] as const;

/** Everything a terminal sends by itself on the input. */
const REPLIES: Record<string, string> = {
  'focus in': '\x1b[I',
  'focus out': '\x1b[O',
  'cursor position': '\x1b[12;40R',
  'extended cursor position': '\x1b[?12;40;1R',
  'primary device attributes': '\x1b[?62;22;52c',
  'secondary device attributes': '\x1b[>1;10;0c',
  'device status': '\x1b[0n',
  'color scheme': '\x1b[?997;1n',
  'mode report': '\x1b[?2004;1$y',
  'kitty keyboard flags': '\x1b[?5u',
  'window size': '\x1b[8;40;120t',
  'mouse press': '\x1b[<0;12;4M',
  'mouse release': '\x1b[<0;12;4m',
  'mouse, urxvt form': '\x1b[32;12;4M',
  'mouse, oldest form': '\x1b[M !!',
  'color, BEL': '\x1b]11;rgb:1a1a/1b1b/1c1c\x07',
  'color, ST': '\x1b]11;rgb:1a1a/1b1b/1c1c\x1b\\',
  'agent state answer': '\x1b]7501;?:states=idle,working\x1b\\',
  'terminal version': '\x1bP>|ghostty 1.4.0\x1b\\',
  'graphics answer': '\x1b_Gi=1;OK\x1b\\',
};

describe('WrapperInputArbitrator', () => {
  test('is clean until something is typed', () => {
    expect(new WrapperInputArbitrator(noPrompt).state).toBe('clean');
  });

  for (const [name, reply] of Object.entries(REPLIES)) {
    test(`a terminal reply is not typing: ${name}`, () => {
      const input = typed(reply);
      expect(input.state).toBe('clean');
      expect(input.generation).toBe(0);
      // Also in two reads, except after a lone ESC, which is the Escape key.
      for (let at = 2; at < reply.length; at++) {
        const split = typed(reply.slice(0, at), reply.slice(at));
        expect([at, split.state, split.generation]).toEqual([at, 'clean', 0]);
      }
      // And byte by byte after the introducer, which alone could be Alt and a key.
      const bytewise = typed(reply.slice(0, 2), ...reply.slice(2));
      expect([bytewise.state, bytewise.generation]).toEqual(['clean', 0]);
      expect(typed(reply.slice(0, 2), reply.slice(2), 'a', BACKSPACE).state).toBe('clean');
      // It leaves an existing draft and what is typed after it alone.
      expect(typed('a', reply).state).toBe('draft');
      expect(typed(reply, 'a').state).toBe('draft');
      expect(typed('a', reply, BACKSPACE).state).toBe('clean');
    });
  }

  test('a printable character, a paste, Tab and a new line are a draft', () => {
    for (const write of ['a', 'é', '漢', ' ', '/', '@', '!', '#', '\t', '\n', '\x16']) {
      expect(typed(write).state).toBe('draft');
    }
    expect(typed('\x1b[200~hello\x1b[201~').state).toBe('draft');
    // An empty paste is how a terminal hands over an image.
    expect(typed('\x1b[200~\x1b[201~').state).toBe('draft');
    // Kitty forms: Tab, and Shift-Enter for a new line.
    expect(typed('\x1b[9u').state).toBe('draft');
    expect(typed('\x1b[13;2u').state).toBe('draft');
  });

  test('a kitty key above the functional range is a character', () => {
    // An emoji by its code point, in a private-use plane, and the last code point there is.
    for (const key of ['\x1b[128512u', '\x1b[128512;1:1u', '\x1b[983040u', '\x1b[1114111u']) {
      expect([key, typed(key).state]).toEqual([key, 'draft']);
    }
    // Media and modifier keys at both ends of the range type nothing.
    for (const key of ['\x1b[57344u', '\x1b[57441;2u', '\x1b[63743u']) {
      expect([key, typed(key).state]).toEqual([key, 'clean']);
    }
  });

  test('the text that a kitty key carries is typing, whatever the key', () => {
    for (const key of [
      '\x1b[0;;128512u', // text without a known key, from an input method
      '\x1b[97;3;229u', // Alt-a that types a letter
      '\x1b[57399;;48u', // keypad 0
      '\x1b[128512;;128512u',
      '\x1b[0;;104:105u',
    ]) {
      expect([key, typed(key).state]).toEqual([key, 'draft']);
    }
    expect(typed('\x1b[97:65;2;65u', BACKSPACE).state).toBe('clean');
    expect(typed('\x1b[0;;104:105u', BACKSPACE).state).toBe('draft');
    // A release types nothing, and a control character is not text.
    expect(typed('\x1b[97;1:3;97u').state).toBe('clean');
    expect(typed('a', '\x1b[117;5;21u').state).toBe('clean');
  });

  test('typing and as many Backspaces is clean again', () => {
    expect(typed('a', 'b', 'c', BACKSPACE, BACKSPACE).state).toBe('draft');
    expect(typed('a', 'b', 'c', BACKSPACE, BACKSPACE, BACKSPACE).state).toBe('clean');
    expect(typed('/model', BACKSPACE.repeat(6)).state).toBe('clean');
    expect(typed('a', '\x1b[127u').state).toBe('clean');
  });

  test('Backspaces do not clear a draft that is more than simple typing', () => {
    const many = BACKSPACE.repeat(40);
    for (const write of [
      '\x1b[200~a\nb\x1b[201~',
      'a\t',
      'ab\x1b[D',
      'ab\x17',
      'ab\x1bb',
      '👩‍💻',
    ]) {
      expect(typed(write, many).state).toBe('draft');
    }
  });

  test('an editing key without a draft is none, and with one keeps it', () => {
    for (const key of ['\x1b[B', '\x1b[1;5D', '\x1bOB', '\x1b[Z', '\x1b[3~', '\x01']) {
      expect(typed(key).state).toBe('clean');
      expect(typed('a', key).state).toBe('draft');
    }
    // These can bring a text into an empty box.
    for (const key of ['\x1b[A', '\x1bOA', '\x10', '\x12', '\x13', '\x1f', '\x1b[95;5u'])
      expect([key, typed(key).state]).toEqual([key, 'draft']);
  });

  test('Ctrl-C clears a draft in every form a terminal sends', () => {
    for (const clear of ['\x03', '\x1b[99;5u', '\x1b[99;69u', '\x1b[27;5;99~']) {
      expect(typed('hello', clear).state).toBe('clean');
      expect(typed('a\x1b[Db', clear).state).toBe('clean');
      expect(typed('\x1b[200~two\nlines\x1b[201~', clear).state).toBe('clean');
    }
  });

  test('Ctrl-C clears after as many presses in a row as there can be turns to interrupt', () => {
    const C = '\x03';
    // One Enter waits for its report, so that the first press may only stop its turn.
    expect(typed('hello\r', C).state).toBe('draft');
    expect(typed('hello\r', C, C).state).toBe('clean');
    expect(typed('hello\r', C, 'a', C).state).toBe('draft');
    expect(typed('one\r', 'two\r', C, C).state).toBe('draft');
    expect(typed('one\r', 'two\r', C, C, C).state).toBe('clean');
    // The same with a turn, or when nobody knows.
    for (const atRest of [() => false, undefined]) {
      const input = new WrapperInputArbitrator({ ...noPrompt, atRest });
      let interrupts = 0;
      input.onInterrupt(() => interrupts++);
      input.observeWrite('a', 'local');
      input.observeWrite(C, 'local');
      expect([input.state, interrupts]).toEqual(['draft', 1]);
      input.observeWrite(C, 'local');
      expect([input.state, interrupts]).toEqual(['clean', 1]);
    }
    // The first press closes what Ctrl-R or Ctrl-O opened.
    expect(typed('\x12', C).state).toBe('draft');
    expect(typed('\x12', C, C).state).toBe('clean');
    // What Remi writes in between ends the row.
    const input = typed('a\r', C);
    input.noteUnsent('left', 'message');
    input.observeWrite(C, 'local');
    expect(may(input)).toEqual(NOBODY);
  });

  test('a report that comes after such a Ctrl-C is not of a later Enter', () => {
    const input = typed('one\r', '\x03', '\x03', 'two\r');
    input.noteHarnessSubmit('one');
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit('two');
    expect(input.state).toBe('clean');
    // A command is never reported, and takes no report from the next message.
    const command = typed('/model\r', '\x03', '\x03', 'two\r');
    command.noteHarnessSubmit('two');
    expect(command.state).toBe('clean');
  });

  test('Ctrl-U clears only what was plainly typed on one line', () => {
    const U = '\x15';
    for (const clear of [U, '\x1b[117;5u', '\x1b[27;5;117~']) {
      expect(typed('hello', clear).state).toBe('clean');
      expect(typed('hell\u00e9', BACKSPACE, 'o', clear).state).toBe('clean');
    }
    for (const [name, ...keys] of [
      ['the cursor was moved', 'leftright', '\x1b[D'],
      ['another line', 'a', '\n', 'b'],
      ['a multiline paste', '\x1b[200~a\nb\x1b[201~'],
      ['a completion', 'a\t'],
      ['an older message', '\x1b[A'],
      ['as wide as the box may be', 'x'.repeat(109)],
      ['wide characters', '\u5b57'.repeat(55)],
    ] as const)
      expect([name, typed(...keys, U).state]).toEqual([name, 'draft']);
    expect(typed('x'.repeat(108), U).state).toBe('clean');
    // Never what Remi left, nor what an Enter may have left.
    const left = typed('a');
    left.noteUnsent('left', 'message');
    left.observeWrite(U, 'local');
    expect(may(left)).toEqual(NOBODY);
    expect(typed('hello\r', U).state).toBe('draft');
    const unknown = new WrapperInputArbitrator({ ...noPrompt, columns: undefined });
    unknown.observeWrite('a', 'local');
    unknown.observeWrite(U, 'local');
    expect(unknown.state).toBe('draft');
  });

  test('neither a key release nor another key with Ctrl clears', () => {
    expect(typed('a', '\x1b[117;5:3u').state).toBe('draft');
    expect(typed('a', '\x1b[97;5u').state).toBe('draft');
  });

  test('control bytes inside a paste are its content', () => {
    expect(typed('\x1b[200~a\x15', 'b\x1b[2', '01~').state).toBe('draft');
    expect(typed('\x1b[200~a\x1b[201~', '\x03').state).toBe('clean');
  });

  test('Enter alone does not clear a draft; the submit signal does', () => {
    const input = typed('hello', '\r');
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit();
    expect(input.state).toBe('clean');
  });

  test('a submit signal keeps what was typed after the Enter', () => {
    const input = typed('hello', '\r', 'next');
    input.noteHarnessSubmit();
    expect(input.state).toBe('draft');
    input.observeWrite(BACKSPACE.repeat(4), 'local');
    expect(input.state).toBe('clean');

    // The same when Remi wrote the Enter.
    const remi = new WrapperInputArbitrator(noPrompt);
    remi.noteEnter();
    remi.observeWrite('x', 'attach');
    remi.noteHarnessSubmit();
    expect(remi.state).toBe('draft');
  });

  test('a submit signal never clears text that was not entered', () => {
    const input = typed('hello');
    input.noteHarnessSubmit();
    expect(input.state).toBe('draft');
    // Nor does it when an Enter with nothing typed, which confirms a dialog, came before.
    const after = typed('\r', 'hello');
    after.noteHarnessSubmit();
    expect(after.state).toBe('draft');
  });

  test('each submit signal confirms one Enter, oldest first', () => {
    const input = typed('one\r', 'two\r');
    input.noteHarnessSubmit();
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit();
    expect(input.state).toBe('clean');

    // Text after both Enters survives both signals.
    const more = typed('one\r', 'two\r', 'three');
    more.noteHarnessSubmit();
    more.noteHarnessSubmit();
    expect(more.state).toBe('draft');
    more.observeWrite(BACKSPACE.repeat(5), 'local');
    expect(more.state).toBe('clean');
  });

  test("the signal for Remi's own message does not confirm a person's later Enter", () => {
    const input = new WrapperInputArbitrator(noPrompt);
    input.noteEnter();
    expect(input.state).toBe('clean');
    input.observeWrite('two\r', 'local');
    input.noteHarnessSubmit();
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit();
    expect(input.state).toBe('clean');
  });

  test('markDraft stands for text nobody typed, and Ctrl-C clears it', () => {
    const input = new WrapperInputArbitrator(noPrompt);
    input.markDraft();
    expect(input.state).toBe('draft');
    expect(input.generation).toBe(0);
    input.observeWrite(BACKSPACE.repeat(50), 'local');
    input.observeWrite('\x15', 'local');
    expect(input.state).toBe('draft');
    input.observeWrite('\x03', 'local');
    expect(input.state).toBe('clean');
  });

  test('the generation counts every byte a person typed', () => {
    expect(typed('ab').generation).toBe(2);
    expect(typed('é').generation).toBe(2);
    expect(typed('\r').generation).toBe(1);
    expect(typed('\x1b').generation).toBe(1);
    expect(typed('\x1b[A').generation).toBe(3);
    expect(typed('\x1b[200~ab\x1b[201~').generation).toBe(14);
    expect(typed('a', '\x1b[I', 'b').generation).toBe(2);
  });

  test('bytes and text are read alike, also a character split across two writes', () => {
    const input = new WrapperInputArbitrator(noPrompt);
    const bytes = new TextEncoder().encode('é');
    input.observeWrite(bytes.slice(0, 1), 'attach');
    input.observeWrite(bytes.slice(1), 'attach');
    expect(input.state).toBe('draft');
    input.observeWrite(BACKSPACE, 'attach');
    expect(input.state).toBe('clean');
  });

  test('the two origins do not share an unfinished sequence', () => {
    const input = new WrapperInputArbitrator(noPrompt);
    input.observeWrite('\x1b]11;rgb:', 'local');
    input.observeWrite('a', 'attach');
    expect(input.state).toBe('draft');
    input.observeWrite(BACKSPACE, 'attach');
    input.observeWrite('ff/ff/ff\x07', 'local');
    expect(input.state).toBe('clean');
  });

  test('Alt keys that look like the start of a reply do not hide later typing', () => {
    for (const alt of ['\x1b]', '\x1bP', '\x1b[', '\x1bO', '\x1b_']) {
      expect(typed(alt, 'hello').state).toBe('draft');
    }
    expect(typed('\x1b[I\x1b', 'd').state).toBe('draft');
    // Also when what follows could begin a reply: it is a draft until it is one.
    for (const [alt, text] of [
      ['\x1b]', '11 apples'],
      ['\x1bP', '1) first'],
      ['\x1b_', 'Go'],
      ['\x1b[', '5'],
      ['\x1b[', '5 apples'],
    ] as const) {
      const input = typed(alt, ...text);
      expect([alt, text, input.state]).toEqual([alt, text, 'draft']);
      // Enter proves that it was typed, and all of it is counted.
      input.observeWrite('\r', 'local');
      expect([alt, text, input.state]).toEqual([alt, text, 'draft']);
      expect(input.generation).toBe(alt.length + text.length + 1);
      input.noteHarnessSubmit();
      expect([alt, text, input.state]).toEqual([alt, text, 'clean']);
    }
  });

  test('an undecided Alt key blocks writes until its meaning is known', () => {
    for (const alt of ['\x1b]', '\x1bP', '\x1b[', '\x1b_']) {
      expect(typed(alt).state).toBe('draft');
      expect(typed(alt, 'h', BACKSPACE).state).toBe(alt === '\x1bP' ? 'draft' : 'clean');
      expect(typed('a', alt, '\x03').state).toBe(alt === '\x1bP' ? 'draft' : 'clean');
      let escapes = 0;
      const input = typed(alt);
      input.onBareEscape(() => escapes++);
      input.observeWrite('\x1b', 'local');
      expect([alt, escapes, input.generation]).toEqual([alt, 1, 3]);
    }
  });

  test('a paste whose start is split is still one paste', () => {
    const input = typed('\x1b[', '200~a\x15b\x1b[201~');
    expect([input.state, input.generation]).toEqual(['draft', 15]);
    input.observeWrite('\x03', 'local');
    expect(input.state).toBe('clean');
  });

  describe('a key split right after ESC [', () => {
    /** The rest of the sequence in one read, and byte by byte. */
    const rests = (rest: string) => [[rest], [...rest]];

    test('a kitty Enter is still an Enter, which the submit signal confirms', () => {
      for (const enter of ['13u', '13;1u', '13;1:1u', '57414u']) {
        for (const rest of rests(enter)) {
          const input = typed('draft\x1b[', ...rest);
          expect([rest, input.state]).toEqual([rest, 'draft']);
          expect(input.generation).toBe('draft\x1b['.length + enter.length);
          input.noteHarnessSubmit();
          expect([rest, input.state]).toEqual([rest, 'clean']);
        }
      }
      // What is typed after it is the next message.
      const next = typed('draft\x1b[', '13u', 'x');
      next.noteHarnessSubmit();
      expect(next.state).toBe('draft');
      // Shift-Enter is a new line, not an Enter.
      const shift = typed('draft\x1b[', '13;2u');
      shift.noteHarnessSubmit();
      expect(shift.state).toBe('draft');
    });

    test('Ctrl-U and Ctrl-C still clear the draft', () => {
      for (const clear of ['117;5u', '117:85;5u', '117;133u', '99;5u', '27;5;117~']) {
        for (const rest of rests(clear)) {
          expect([rest, typed('draft\x1b[', ...rest).state]).toEqual([rest, 'clean']);
        }
      }
      expect(typed('draft\x1b[', '117;5:3u').state).toBe('draft');
    });

    test('a key that types nothing is no draft', () => {
      for (const key of ['27u', '13u', '13;1:3u', '57441;2u', '1;5D', '3;5~']) {
        for (const rest of rests(key)) {
          expect([rest, typed('\x1b[', ...rest).state]).toEqual([rest, 'clean']);
        }
      }
      expect(typed('a\x1b[', '127u').state).toBe('clean');
    });

    test('what may be Alt-[ and typed text stays a draft', () => {
      for (const text of ['5u', '50u', '5D', '1;2;3]', '10;k']) {
        for (const rest of rests(text)) {
          const input = typed('\x1b[', ...rest, BACKSPACE);
          expect([rest, input.state]).toEqual([rest, 'draft']);
        }
      }
    });
  });

  test('a reply that never ends counts as a draft', () => {
    expect(typed('\x1b]52;c;', 'A'.repeat(65 * 1024)).state).toBe('draft');
  });

  describe('bare Escape', () => {
    const escapes = (...writes: string[]) => {
      const input = new WrapperInputArbitrator(noPrompt);
      const seen: string[] = [];
      input.onBareEscape((origin) => seen.push(origin));
      for (const write of writes) input.observeWrite(write, 'attach');
      return seen;
    };

    test('is reported once in each form', () => {
      for (const form of ['\x1b', '\x1b[27u', '\x1b[27;1u', '\x1b[27;1:1u', '\x1b[27;129u']) {
        expect(escapes(form)).toEqual(['attach']);
      }
      expect(escapes('\x1b', '\x1b')).toEqual(['attach', 'attach']);
    });

    test('an arrow key, a reply, a modified Escape and a release are not one', () => {
      for (const other of [
        '\x1b[A',
        '\x1bOA',
        '\x1b[I',
        '\x1b[27;5u',
        '\x1b[27;1:3u',
        '\x1bb',
        'a\x1b',
        '\x1b[200~\x1b',
      ]) {
        expect(escapes(other)).toEqual([]);
      }
      // The ESC that ends a split reply.
      expect(escapes('\x1b]11;rgb:0', '\x1b', '\\')).toEqual([]);
    });

    test('leaves a draft as it is, and the listener can be removed', () => {
      const input = typed('a');
      let seen = 0;
      const remove = input.onBareEscape(() => seen++);
      input.observeWrite('\x1b', 'local');
      expect([seen, input.state]).toEqual([1, 'draft']);
      remove();
      input.observeWrite('\x1b', 'local');
      expect(seen).toBe(1);
    });
  });

  describe('a key that went to a prompt', () => {
    const CLEARING = {
      'Ctrl-C': '\x03',
      'Ctrl-U': '\x15',
      'Ctrl-U, kitty form': '\x1b[117;5u',
      Backspace: BACKSPACE,
    };
    const UP: Record<string, (() => boolean) | undefined> = {
      'is up': () => true,
      'is not known': undefined,
      'cannot be read': () => {
        throw new Error('no signal');
      },
    };
    for (const [when, promptUp] of Object.entries(UP))
      test(`clears nothing while a prompt ${when}`, () => {
        for (const [name, key] of Object.entries(CLEARING)) {
          const input = new WrapperInputArbitrator(at(promptUp));
          input.observeWrite('a', 'local');
          input.observeWrite(key, 'local');
          input.observeWrite(key, 'local');
          expect([name, input.state]).toEqual([name, 'draft']);
          const left = new WrapperInputArbitrator(at(promptUp));
          left.noteUnsent('left', 'message');
          left.observeWrite(key, 'local');
          expect([name, may(left)]).toEqual([name, NOBODY]);
        }
      });

    test('is told by the prompt at that key, not before or after it', () => {
      let up = true;
      const input = new WrapperInputArbitrator(at(() => up));
      input.noteUnsent('left', 'message');
      input.observeWrite('\x03', 'local');
      up = false;
      expect(may(input)).toEqual(NOBODY);
      input.observeWrite('\x03', 'local');
      up = true;
      // A Stop still wants the proof.
      expect(may(input)).toEqual([true, true, false]);
    });

    test('is no Enter that a report can confirm, whoever pressed it', () => {
      for (const enter of [
        (input: WrapperInputArbitrator) => input.observeWrite('\r', 'local'),
        (input: WrapperInputArbitrator) => input.noteEnter('left'),
      ]) {
        let up = true;
        const input = new WrapperInputArbitrator(at(() => up));
        input.noteUnsent('left', 'message');
        enter(input);
        up = false;
        input.noteHarnessSubmit('left');
        expect(may(input)).toEqual(NOBODY);
        // The next one, in the box, is.
        input.observeWrite('x', 'local');
        input.observeWrite('\r', 'local');
        input.noteHarnessSubmit('leftx');
        expect(may(input)).toEqual([true, true, true]);
      }
    });
  });

  describe('an Enter of a person while a prompt counted as up', () => {
    /** All but `after` is written while the prompt counts as up. */
    const during = (keys: readonly string[], after: readonly string[] = []) => {
      let up = true;
      const input = new WrapperInputArbitrator(at(() => up));
      for (const key of keys) input.observeWrite(key, 'local');
      up = false;
      for (const key of after) input.observeWrite(key, 'local');
      return input;
    };
    const LEFT = '\x1b[D';

    test('counts when the report is all that was typed, and not when it only holds it', () => {
      for (const [keys, reported, state] of [
        [[...'fix it', '\r'], 'fix it', 'clean'],
        [[...'fix it', '\r'], '  fix   it\n', 'clean'],
        [[...'fix it', '\r'], 'please fix it', 'draft'],
        [[...'fix it', '\r'], 'fix', 'draft'],
        [[...'fix it', '\r'], '', 'draft'],
        [[...'fix it', '\r'], undefined, 'draft'],
        // Edits that can be followed.
        [[...'fix ii', BACKSPACE, 't', '\r'], 'fix it', 'clean'],
        // And those that cannot.
        [[...'no', '\x15', ...'fix it', '\r'], 'fix it', 'draft'],
        [[...'no', '\x03', ...'fix it', '\r'], 'fix it', 'draft'],
        [[...'no', '\x15', ...'fix it', '\r'], 'nofix it', 'draft'],
        [[...'fi it', LEFT, 'x', '\r'], 'fi ixt', 'draft'],
        [[...'fix i', '\t', '\r'], 'fix i', 'draft'],
        [['\x1b[200~fix it\x1b[201~', '\r'], 'fix it', 'draft'],
        [[...'fix \u{1f600}', BACKSPACE, '\r'], 'fix', 'draft'],
        // A number key that answered the prompt was not typed into the box, or it was.
        [['3', ...'fix it', '\r'], 'fix it', 'clean'],
        [['3', ...'fix it', '\r'], '3fix it', 'clean'],
        // Only the first key at a prompt surely went to it.
        [['1', '\r', '2', ...'fix it', '\r'], 'fix it', 'draft'],
        [['1', '\r', ...'fix it', '\r'], 'fix it', 'clean'],
        [['1', ...'2 things', '\r'], '2 things', 'clean'],
        [['3', '\r'], '3', 'clean'],
        [['fix it 3', '\r'], 'fix it', 'draft'],
        [['3fix it', '\r'], 'fix it', 'draft'],
      ] as const) {
        const input = during(keys);
        input.noteHarnessSubmit(reported);
        expect([keys, reported, input.state]).toEqual([keys, reported, state]);
      }
    });

    test('waits behind an older one that has no report yet', () => {
      let up = false;
      const input = new WrapperInputArbitrator(at(() => up));
      input.observeWrite('go\r', 'local');
      up = true;
      input.observeWrite('go\r', 'local');
      input.noteHarnessSubmit('go');
      expect(input.state).toBe('draft');
      input.noteHarnessSubmit('go');
      expect(input.state).toBe('clean');
      // Also behind another unsure one, which may have gone to the prompt with its text.
      const two = during([...'one', '\r', ...'two', '\r']);
      two.noteHarnessSubmit('two');
      expect(two.state).toBe('draft');
      two.noteHarnessSubmit('one');
      expect(two.state).toBe('draft');
      two.noteHarnessSubmit('two');
      expect(two.state).toBe('clean');
    });

    test('is passed over by a later certain one, which sent all of the box', () => {
      const input = during([...'fix', '\r'], [...' it', '\r']);
      input.noteHarnessSubmit('fix it');
      expect(input.state).toBe('clean');
      // Or both sent a message, and each has its report.
      const both = during([...'one', '\r'], [...'two', '\r']);
      both.noteHarnessSubmit('one');
      expect(both.state).toBe('draft');
      both.noteHarnessSubmit('two');
      expect(both.state).toBe('clean');
      expect(during([...'fix', '\r'], ['\x03']).state).toBe('draft');
      expect(during([...'fix', '\r'], ['\x03', '\x03']).state).toBe('clean');
    });

    test('keeps what is typed after it, and counts for nothing with a text of Remi in the box', () => {
      const typing = during([...'fix it', '\r'], ['n']);
      typing.noteHarnessSubmit('fix it');
      expect(typing.state).toBe('draft');
      typing.observeWrite(BACKSPACE, 'local');
      expect(typing.state).toBe('clean');
      const left = new WrapperInputArbitrator(at(() => true));
      left.noteUnsent('left', 'message');
      left.observeWrite('fix it\r', 'local');
      for (const reported of ['fix it', 'leftfix it', 'left']) left.noteHarnessSubmit(reported);
      expect(may(left)).toEqual(NOBODY);
    });

    test('counts beside a text of Remi that a person has cleared', () => {
      let up = false;
      const input = new WrapperInputArbitrator(at(() => up));
      input.noteUnsent('left', 'message');
      input.observeWrite('\x03', 'local');
      up = true;
      for (const key of [...'fix it', '\r']) input.observeWrite(key, 'local');
      expect(input.mayWrite('message')).toBe(false);
      input.noteHarnessSubmit('fix it');
      expect(may(input)).toEqual([true, true, false]);
    });
  });

  test('a number key is no draft once it is proved that it chose an option', () => {
    for (const [keys, state] of [
      [['1'], 'clean'],
      [['\x1b[I', '1', '\x1b[O'], 'clean'],
      [['1', '2'], 'draft'],
      [['1', 'a'], 'draft'],
      [['1', 'a', BACKSPACE], 'draft'],
      [['12'], 'draft'],
      [['1', '\r'], 'draft'],
      [['\x1b[B', '1'], 'draft'],
      [['a', '1'], 'draft'],
      // The message went out, and the digit begins the next one.
      [[...'fix it', '\r', '1'], 'draft'],
    ] as const) {
      let up = false;
      const input = new WrapperInputArbitrator(at(() => up));
      input.observeWrite('\x1b[I', 'local'); // Sees that no prompt is up yet.
      up = true;
      for (const key of keys) input.observeWrite(key, 'local');
      input.noteChosen();
      expect([keys, input.state]).toEqual([keys, state]);
    }
    const box = typed('1');
    box.noteChosen();
    expect(box.state).toBe('draft');
  });

  test('what Remi left stays a draft when an Enter is confirmed without its text', () => {
    const input = new WrapperInputArbitrator(noPrompt);
    input.noteUnsent('left', 'message');
    input.observeWrite('\r', 'local');
    input.noteHarnessSubmit(); // As at the end of a command.
    expect(may(input)).toEqual(NOBODY);
    // A person clears the box. Chat goes on, and only a Stop still wants the proof.
    input.observeWrite('\x03', 'local');
    expect(may(input)).toEqual([true, true, false]);
  });

  test('an older client takes a draft and an image along, and nobody else does', () => {
    expect(may(typed('mine'))).toEqual([false, true, false]);
    const image = new WrapperInputArbitrator(noPrompt);
    image.noteUnsent(' @"/a" ', 'insertion');
    expect(may(image)).toEqual([false, true, false]);
    const back = new WrapperInputArbitrator(noPrompt);
    back.setMayComeBack(true);
    expect(may(back)).toEqual([false, true, false]);
  });
});

describe('shell mode', () => {
  test.each(['\x03', '\x15'])('a cleared shell line needs Backspace (%j)', (clear) => {
    const input = typed('!ab');
    expect(may(input)).toEqual(NOBODY);
    expect(input.beforeText).toBe('');
    input.observeWrite(clear, 'local');
    expect(input.beforeText).toBe(BACKSPACE);
    expect(may(input)).toEqual([true, true, true]);
    input.observeWrite('mine', 'local');
    expect(may(input)).toEqual(NOBODY);
  });

  test.each(['!', '\x1b[200~!ab\x1b[201~', '\x1b[A', '\x16', '\x19'])(
    'older chat refuses a draft that may be in shell mode (%j)',
    (key) => {
      const input = typed(key);
      expect(may(input)).toEqual(NOBODY);
      input.observeWrite('\x03', 'local');
      input.observeWrite(BACKSPACE, 'local');
      input.observeWrite('mine', 'attach');
      expect(may(input)).toEqual([false, true, false]);
      expect(input.beforeText).toBe('');
    },
  );

  test.each(['\x1b', '\x17'])('an ambiguous clear does not let older chat append (%j)', (clear) => {
    const input = typed('!ab', clear);
    expect(may(input)).toEqual(NOBODY);
    expect(input.beforeText).toBe('');
  });

  test('a draft that may return makes Backspace unsafe', () => {
    const input = typed('!ab', '\x15');
    input.setMayComeBack(true);
    expect(input.beforeText).toBe('');
    expect(may(input)).toEqual(NOBODY);
  });

  test('an insertion whose write is uncertain does not prove the shell box was reset', () => {
    const input = typed('!ab', '\x15');
    input.noteUnsent(' @"/a" ', 'insertion');
    expect(may(input)).toEqual(NOBODY);
  });

  test('agy Ctrl-C preserves a shell draft', () => {
    const input = new WrapperInputArbitrator({ ...noPrompt, interruptClears: false });
    for (const key of ['!ab', '\x03', '\x03']) input.observeWrite(key, 'local');
    expect(input.state).toBe('draft');
    expect(input.beforeText).toBe('');
    expect(input.clears).toBe(0);
    expect(may(input)).toEqual(NOBODY);
  });
});

describe('shell-mode review regressions', () => {
  test.each([
    ['shifted alternate', ['\x1b[49:33;2u']],
    ['shifted without text', ['\x1b[49;2u']],
    ['split', ['\x1b[', '33u']],
    ['completion', ['\t']],
    ['unknown code', ['\x1b[1114112u']],
    ['Alt shortcut with associated text', ['\x1b[112;3;112u']],
  ] as const)('%s input may put the box in shell mode', (_name, keys) => {
    expect(typed(...keys).mayWrite('appended')).toBe(false);
  });

  test('the incomplete key blocks older chat until known to be a terminal reply', () => {
    const input = typed('\x1b[');
    expect(input.mayWrite('appended')).toBe(false);
    input.observeWrite('12;40R', 'local');
    expect(input.mayWrite('appended')).toBe(true);
  });

  test.each([false, true])(
    'an older message starting with ! leaves shell mode possible (%j)',
    (partial) => {
      const input = typed();
      if (partial) {
        input.noteUnsent('!ls', 'message');
        input.observeWrite('\x03', 'local');
      } else input.noteEnter('!ls');
      input.observeWrite('mine', 'local');
      expect(input.mayWrite('appended')).toBe(false);
    },
  );

  test.each(['\x1bp', '\x1b[112;3u', '\x1b[C', '\x1b[F', '\x1b[4~', '\x05'])(
    'a shortcut can fill or cover an empty box (%j)',
    (key) => expect(typed(key).mayWrite('message')).toBe(false),
  );

  test('two bare Escapes at rest may open a picker', () => {
    const input = typed('\x1b');
    expect(input.mayWrite('message')).toBe(true);
    input.observeWrite('\x1b[27u', 'local');
    expect(input.mayWrite('message')).toBe(false);
  });

  test('a Kitty key release does not separate two Escapes', () => {
    const input = typed('\x1b[27u', '\x1b[27;1:3u', '\x1b[27u');
    expect(input.mayWrite('message')).toBe(false);
  });

  test('Shift-Backspace does not prove shell mode ended', () => {
    const input = typed('!ls', '\x15', '\x1b[127;2u', 'mine');
    expect(input.mayWrite('appended')).toBe(false);
  });

  test('a running turn only needs the prefix if shell mode is possible', () => {
    let resting = true;
    const input = new WrapperInputArbitrator({ ...noPrompt, atRest: () => resting });
    expect(input.beforeText).toBe(BACKSPACE);
    resting = false;
    expect(input.beforeText).toBe('');
    resting = true;
    for (const key of ['!ls', '\x15']) input.observeWrite(key, 'local');
    resting = false;
    expect(input.beforeText).toBe(BACKSPACE);
  });

  test('before bracketed paste is enabled Ctrl-C proves nothing', () => {
    let live = false;
    const input = new WrapperInputArbitrator({ ...noPrompt, boxLive: () => live });
    input.observeWrite('mine\x03', 'local');
    expect(input.state).toBe('draft');
    live = true;
    input.observeWrite('\x03', 'local');
    expect(input.state).toBe('clean');
  });

  test('agy keeps a simple draft on Ctrl-C and frees it on Ctrl-U', () => {
    const input = new WrapperInputArbitrator({ ...noPrompt, interruptClears: false });
    input.observeWrite('!ls\x03', 'local');
    expect(input.state).toBe('draft');
    input.observeWrite('\x15', 'local');
    expect(input.beforeText).toBe(BACKSPACE);
  });

  test.each(['/model\r', '/model choice\r', '!ls\r'])(
    'exactly reported terminal text can retire preceding input (%j)',
    (before) => {
      const input = typed(before, 'next\r');
      expect(input.state).toBe('draft');
      input.noteHarnessSubmit('next');
      expect(input.state).toBe('clean');
    },
  );

  test('a wrapped paste is matched to its Enter without consuming later typing', () => {
    let up = true;
    const input = new WrapperInputArbitrator(at(() => up));
    input.observeWrite('maybe\r', 'local');
    up = false;
    for (const bytes of ['\x1b[200~first\n', 'second\x1b[20', '1~\r', 'x'])
      input.observeWrite(bytes, 'local');
    input.noteHarnessSubmit('first second');
    expect(input.state).toBe('draft');
    input.observeWrite(BACKSPACE, 'local');
    expect(input.state).toBe('clean');
  });

  test('a report can skip an unreported slash command before an Enter with unknown text', () => {
    const input = typed('/model\r', 'start\t\r', 'after');
    input.noteHarnessSubmit('completed');
    expect(input.state).toBe('draft');
    input.observeWrite('\x15', 'local');
    expect(input.state).toBe('clean');
  });

  test('a report can skip an unreported slash command before a report that contains the prompt', () => {
    const input = typed('/model\r', 'prompt\r');
    input.noteHarnessSubmit('prefix prompt');
    expect(input.state).toBe('clean');
  });

  test.each(['/model gemini hello', '/custom hello'])(
    'a slash entry with a prompt stays in FIFO order (%j)',
    (command) => {
      const input = typed(`${command}\r`, 'follow\t\r');
      input.noteHarnessSubmit('hello');
      expect(input.state).toBe('draft');
      input.noteHarnessSubmit('following');
      expect(input.state).toBe('clean');
    },
  );

  test.each(['/model\r', 'maybe\r'])(
    'an empty report retires neither a known nor an unknown Enter (%j)',
    (first) => {
      let up = first !== '/model\r';
      const input = new WrapperInputArbitrator(at(() => up));
      input.observeWrite(first, 'local');
      up = false;
      input.observeWrite('next\t\r', 'local');
      input.noteHarnessSubmit('');
      expect(input.state).toBe('draft');
      if (first !== '/model\r') {
        input.noteHarnessSubmit('maybe');
        expect(input.state).toBe('draft');
        input.noteHarnessSubmit();
      } else {
        input.noteHarnessSubmit('next completed');
      }
      expect(input.state).toBe('clean');
    },
  );

  test('a whitespace-only Enter cannot match a report past a bare command', () => {
    const input = typed('/model\r', '   \r');
    input.noteHarnessSubmit('unrelated');
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit();
    expect(input.state).toBe('clean');
  });

  test('agy can match a stripped model prompt ahead of an identical plain Enter', () => {
    const input = typed('/model gemini hello\r', 'hello\r');
    input.noteHarnessSubmit('hello', true);
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit('hello', true);
    expect(input.state).toBe('clean');
  });

  test.each([
    ['empty', 'before', ''],
    ['control-containing', '', 'before\x03after'],
    ['overlong', '', 'a'.repeat(16 * 1024 + 1)],
    ['overlong with existing text', 'b', 'a'.repeat(16 * 1024)],
  ])('paste case %s cannot prove an exact Enter', (_name, before, pasted) => {
    const input = typed(before, `\x1b[200~${pasted}\x1b[201~\r`);
    expect(input.noteExactHarnessSubmit(before + pasted)).toBe(false);
    expect(input.state).toBe('draft');
  });

  test('a certain unknown Enter is retired while an earlier unsure Enter stays pending', () => {
    let up = true;
    const input = new WrapperInputArbitrator(at(() => up));
    input.observeWrite('maybe\r', 'local');
    up = false;
    input.observeWrite('\x1b[200~!shell\x1b[201~\r', 'local');
    input.noteHarnessSubmit('pasted');
    expect(input.refusalReason('message')).toBe('unsure');
    input.noteHarnessSubmit('maybe');
    expect(input.state).toBe('clean');
  });

  test('an exact pasted Enter retires an earlier unsure Enter', () => {
    let up = true;
    const input = new WrapperInputArbitrator(at(() => up));
    input.observeWrite('maybe\r', 'local');
    up = false;
    input.observeWrite('\x1b[200~pasted\x1b[201~\r', 'local');
    input.noteHarnessSubmit('pasted');
    expect(input.state).toBe('clean');
  });

  test.each(['\x1b[D', '\x02', '\x1b[57350u'])('Left keeps Backspace local (%j)', (left) => {
    const input = typed('ab', left, BACKSPACE);
    expect(input.state).toBe('draft');
    input.observeWrite('\x1b[3~', 'local');
    expect(input.state).toBe('clean');
  });

  test('Home, insertion, Shift-Tab, Ctrl-D and Ctrl-K keep the submitted text exact', () => {
    let up = true;
    const input = new WrapperInputArbitrator(at(() => up));
    input.observeWrite('maybe\r', 'local');
    up = false;
    input.observeWrite('bc\x01a\x1b[Z\x04\x0b\r', 'local');
    input.noteHarnessSubmit('a');
    expect(input.state).toBe('clean');
  });

  test.each([
    ['insertion', 'x', '1bc', 'x1bc'],
    ['deletion', '\x1b[3~', 'c', 'bc'],
  ])(
    'a choice digit is no longer optional after %s at offset zero',
    (_edit, key, suffix, whole) => {
      let up = true;
      const input = new WrapperInputArbitrator(at(() => up));
      input.observeWrite('1', 'local');
      up = false;
      input.observeWrite(`bc\x1b[H${key}`, 'local');
      up = true;
      input.observeWrite('\r', 'local');
      up = false;
      input.noteHarnessSubmit(suffix);
      expect(input.state).toBe('draft');
      input.noteHarnessSubmit(whole);
      expect(input.state).toBe('clean');
    },
  );

  test.each(['4', '8'])('modified End (CSI %s;5~) does not prove the cursor offset', (key) => {
    expect(typed('ab\x1b[D', `\x1b[${key};5~`, '\x15').state).toBe('draft');
    expect(typed('ab\x1b[D', `\x1b[${key}~`, '\x15').state).toBe('clean');
  });

  test('Ctrl-U clears a simple paste but leaves text to the right of the cursor', () => {
    expect(typed('\x1b[200~hello\x1b[201~', '\x15').state).toBe('clean');
    expect(typed('ab', '\x1b[D', '\x15').state).toBe('draft');
    expect(typed('ab', '\x1b[D', '\x1b[C', '\x15').state).toBe('clean');
  });

  test('cursor edits do not prove a shell draft is empty', () => {
    expect(typed('!ab', '\x1b[H', '\x04', '\x0b').state).toBe('draft');
  });

  test('the diagnostic identifies each blocker used by message admission', () => {
    const cases = [
      ['current', typed('draft')],
      ['pending', typed('draft\r')],
      ['elsewhere', typed('\x0f')],
      ['key_pending', typed('\x1b[')],
    ] as const;
    for (const [reason, input] of cases) {
      expect(input.refusalReason('message')).toBe(reason);
      expect(input.mayWrite('message')).toBe(false);
    }
    const input = typed();
    expect(input.refusalReason('message')).toBeNull();
    input.setMayComeBack(true);
    expect(input.refusalReason('message')).toBe('may_come_back');
    input.noteUnsent('left', 'message');
    expect(input.refusalReason('message')).toBe('unsent');
    input.clearing = true;
    expect(input.refusalReason('message')).toBe('clearing');
  });

  test('remote clear waits for rest and for both input parsers to finish', () => {
    const input = typed('old draft\r');
    expect(input.clearRefusal('!atRest', AGY_ESCAPE_CLEAR)).toMatchObject({
      code: 'busy',
      reason: '!atRest',
    });
    input.observeWrite('\x1b[', 'attach');
    expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toMatchObject({
      code: 'busy',
      reason: 'keyPending',
    });
    input.observeWrite('12;40R', 'attach');
    expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toBeNull();
  });

  test('only possible turns update the possible-turn clock', () => {
    let time = 100;
    const input = new WrapperInputArbitrator({ ...noPrompt, now: () => time });
    input.observeWrite('terminal message\r', 'local');
    expect(input.lastEnterAt).toBe(100);
    expect(input.lastPossibleTurnEnterAt).toBe(100);
    input.noteHarnessSubmit('terminal message');

    for (const keys of ['\r', '/clear\r']) {
      time += 100;
      input.observeWrite(keys, 'local');
      expect(input.lastEnterAt).toBe(time);
      expect(input.lastPossibleTurnEnterAt).toBe(100);
    }

    time += 100;
    input.observeWrite('/clear now\r', 'local');
    expect(input.lastEnterAt).toBe(time);
    expect(input.lastPossibleTurnEnterAt).toBe(time);
  });

  test.each([
    ['shell mode', (input: WrapperInputArbitrator) => input.observeWrite(`!${BACKSPACE}`, 'local')],
    [
      'elsewhere',
      (input: WrapperInputArbitrator) => {
        input.observeWrite('\x0f\r', 'local');
        input.noteShellReset();
      },
    ],
    ['a returning draft', (input: WrapperInputArbitrator) => input.setMayComeBack(true)],
    ['unsent text', (input: WrapperInputArbitrator) => input.noteUnsent('draft', 'insertion')],
    ['a prompt', () => {}],
    ['a pending key', (input: WrapperInputArbitrator) => input.observeWrite('\x1b[', 'attach')],
  ] as const)('empty or bare /clear Enter may start a turn with %s', (blocker, prepare) => {
    for (const keys of ['\r', '/clear\r']) {
      let time = 100;
      const input = new WrapperInputArbitrator({
        ...noPrompt,
        now: () => time,
        promptUp: () => blocker === 'a prompt',
      });
      prepare(input);
      time += 100;
      input.observeWrite(keys, 'local');
      expect(input.lastEnterAt).toBe(time);
      expect(input.lastPossibleTurnEnterAt).toBe(time);
    }
  });

  test.each(['\x1bb', '\x1bf', '\x1bd', '\x1b\x1b', '\x0f', '\x12'])(
    'only agy Clear can retire the verified overlay %j',
    (key) => {
      const input = new WrapperInputArbitrator({ ...noPrompt, now: () => 100 });
      input.observeWrite(key, 'local');
      expect(input.clearRefusal(null, CTRL_C_CLEAR)).toMatchObject({
        code: 'busy',
        reason: 'elsewhere',
      });
      expect(input.finishClear(true, CTRL_C_CLEAR)).toBe(false);
      expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toBeNull();
      expect(input.finishClear(true, AGY_ESCAPE_CLEAR)).toBe(true);
      expect(input.mayWrite('message')).toBe(true);
    },
  );

  test('Alt+Backspace can leave a draft without marking a context change', () => {
    const input = new WrapperInputArbitrator({ ...noPrompt, now: () => 100 });
    input.observeWrite('two words\x1b\x7f', 'local');
    expect(input.refusalReason('message')).toBe('current');
    expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toBeNull();
    expect(input.finishClear(true, AGY_ESCAPE_CLEAR)).toBe(true);
  });

  test.each(['\x07', '\x1b[103;5u', '\x1bx', '\x1b[98;4u'])(
    'unverified shortcut %j blocks both policies even after a verified shortcut',
    (key) => {
      const input = new WrapperInputArbitrator({ ...noPrompt, now: () => 100 });
      for (const write of [key, '\x0f']) {
        input.observeWrite(write, 'local');
        for (const policy of [CTRL_C_CLEAR, AGY_ESCAPE_CLEAR]) {
          expect(input.clearRefusal(null, policy)).toMatchObject({
            code: 'busy',
            reason: 'elsewhere',
          });
          expect(input.finishClear(true, policy)).toBe(false);
        }
      }
      input.observeWrite('\rterminal message\r', 'local');
      input.noteHarnessSubmit('terminal message');
      expect(input.mayWrite('message')).toBe(true);
    },
  );

  test('the Clear refusal records the cursor visibility at commit', () => {
    const input = new WrapperInputArbitrator(at(() => true));
    const modes = new VtModeObserver();
    const result = beginBoxClear(
      input,
      {
        observed: () => ({}),
        unavailable: () => null,
        restBlocker: () => null,
        cursorVisible: () => modes.cursorVisible,
        activity: () => modes.generation,
      },
      AGY_ESCAPE_CLEAR,
      (effect) => {
        modes.observe(Buffer.from('\x1b[?25l'));
        effect();
        modes.observe(Buffer.from('\x1b[?25h'));
        return true;
      },
      () => {
        throw new Error('Clear wrote at a prompt');
      },
    );
    expect(modes.cursorVisible).toBe(true);
    expect(result).toEqual({
      outcome: 'refused',
      code: 'prompt_up',
      reason: 'promptUp',
      cursorVisible: false,
    });
  });

  test('an uncertain Enter requires a new idle report', () => {
    let time = 0;
    const now = () => time;
    const reports = new AgentStateObserver({ now });
    const input = new WrapperInputArbitrator({ ...noPrompt, now });
    const atRest = () => reports.restingAfter(input.lastEnterAt, Number.NEGATIVE_INFINITY);
    const idle = Buffer.from('\x1b]7501;state=idle\x1b\\');
    reports.observe(idle);
    time += 1_000;
    expect(atRest()).toBe(true);
    input.noteUnsent('possibly entered', 'message', true);
    expect(input.lastEnterAt).toBe(time);
    expect(input.lastPossibleTurnEnterAt).toBe(time);
    expect(atRest()).toBe(false);
    time += 1;
    reports.observe(idle);
    time += 1_000;
    expect(atRest()).toBe(true);
    expect(input.clearRefusal(atRest() ? null : '!atRest', AGY_ESCAPE_CLEAR)).toMatchObject({
      code: 'busy',
      reason: 'uncounted',
    });
  });

  test.each(['exact', 'normal'] as const)(
    'a late agy model prompt report through the %s path leaves the newer Enter pending',
    (path) => {
      const input = new WrapperInputArbitrator({ ...noPrompt, now: () => 100 });
      input.observeWrite('/model gemini-3-pro same text\r', 'local');
      expect(input.clearRefusal(null, CTRL_C_CLEAR)).toMatchObject({
        code: 'busy',
        reason: 'pendingEnters',
      });
      expect(input.finishClear(true, CTRL_C_CLEAR)).toBe(false);
      expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toBeNull();
      expect(input.finishClear(true, AGY_ESCAPE_CLEAR)).toBe(true);
      expect(may(input)).toEqual([true, true, true]);
      input.observeWrite('same text\r', 'local');
      if (path === 'exact') expect(input.noteExactHarnessSubmit('same text', true)).toBe(false);
      else input.noteHarnessSubmit('same text', true);
      expect(input.refusalReason('message')).toBe('pending');
      expect(input.noteExactHarnessSubmit('same text', true)).toBe(true);
      expect(input.mayWrite('message')).toBe(true);
    },
  );

  test('a report of exactly what was typed ends a search and an Enter before it', () => {
    const input = typed('\x12\r', 'next\r');
    input.noteHarnessSubmit('next');
    expect(input.state).toBe('clean');
  });

  test('an exact report retires only context changes that preceded its Enter', () => {
    const input = typed('first\r', '\x07\r', 'second\r', '\x0f');
    input.noteHarnessSubmit('first');
    expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toMatchObject({
      code: 'busy',
      reason: 'elsewhere',
    });
    input.noteHarnessSubmit('second');
    expect(input.clearRefusal(null, AGY_ESCAPE_CLEAR)).toBeNull();
    expect(input.clearRefusal(null, CTRL_C_CLEAR)).toMatchObject({
      code: 'busy',
      reason: 'elsewhere',
    });
  });

  test('it ends a pasted Enter that nobody reported', () => {
    const input = typed('\x1b[200~!ls\x1b[201~\r', 'next\r');
    input.noteHarnessSubmit('next');
    expect(input.state).toBe('clean');
  });
  test('text that was left in the box is part of the report, so nothing ends', () => {
    const input = typed('left', '\x0f', '\r', 'next\r');
    input.noteHarnessSubmit('leftnext');
    expect(input.state).toBe('draft');
  });
  test('what was typed after that Enter stays', () => {
    const input = typed('/model\r', 'next\r', 'more');
    input.noteHarnessSubmit('next');
    expect(input.state).toBe('draft');
  });
  test('the same short message works twice', () => {
    const input = typed('yes\r');
    input.noteHarnessSubmit('yes');
    for (const key of ['/model\r', 'yes\r']) input.observeWrite(key, 'local');
    input.noteHarnessSubmit('yes');
    expect(input.state).toBe('clean');
  });

  test('known limit: a second report of the same text counts for a swallowed Enter', () => {
    const input = typed('same\r');
    input.noteHarnessSubmit('same');
    for (const key of ['\x0f', '\r', 'same\r']) input.observeWrite(key, 'local');
    input.noteHarnessSubmit('same');
    expect(input.state).toBe('clean');
  });

  test('reports do not erase a later overlay or a later write', () => {
    const input = typed('one\r', 'two\r', '\x0f');
    input.noteHarnessSubmit('one');
    expect(input.state).toBe('draft');
    input.noteUnsent('new Remi text', 'message');
    input.noteHarnessSubmit('two');
    expect(may(input)).toEqual(NOBODY);
  });

  test('equal reports confirm the oldest Enter one at a time', () => {
    const input = typed('same\r', 'same\r', 'newer');
    input.noteHarnessSubmit('same');
    input.observeWrite('\x15', 'local');
    expect(input.state).toBe('draft');
    input.noteHarnessSubmit('same');
    expect(input.state).toBe('clean');
  });

  test('an old report cannot retire a later draft behind a transcript', () => {
    const input = typed(' !hello\r', 'draft', '\x0f', '\r');
    input.noteHarnessSubmit('!hello');
    expect(input.state).toBe('draft');
  });

  test('a report without text cannot prove an insertion reached an Enter', () => {
    let prompt = true;
    const input = new WrapperInputArbitrator(at(() => prompt));
    input.observeWrite('a\r', 'local');
    prompt = false;
    input.noteUnsent('image', 'insertion');
    input.observeWrite('\x0f\r', 'local');
    input.noteHarnessSubmit();
    expect(input.mayWrite('exit')).toBe(false);
    expect(input.state).toBe('draft');
  });

  test.each(['\x1b\x1b', '\x1b[27u\x1b[27u'])('coalesced Escapes open a menu (%j)', (keys) => {
    const input = typed(keys, '\x1b[I');
    expect(input.state).toBe('draft');
    const running = new WrapperInputArbitrator({ ...noPrompt, atRest: () => false });
    running.observeWrite(keys, 'local');
    expect(running.state).toBe('clean');
  });

  test.each([
    '\x1b[57418u',
    '\x1b[57419u',
    '\x1b[57424u',
    '\x1b[33;9u',
    '\x1b[33;17u',
    '\x1b[33;33u',
    '\x06',
  ])('key %j can leave unknown text in the box', (key) => expect(typed(key).state).toBe('draft'));

  test.each(['\x15', BACKSPACE])('a dead box does not clear with %j', (key) => {
    const input = new WrapperInputArbitrator({
      ...noPrompt,
      boxLive: () => {
        throw new Error('unavailable');
      },
    });
    input.observeWrite(`a${key}`, 'local');
    expect(input.state).toBe('draft');
  });

  test('rest alone does not allow Backspace after an unreported message', () => {
    const input = typed();
    input.noteEnter('queued');
    expect(input.beforeText).toBe('');
    input.noteHarnessSubmit('queued');
    expect(input.beforeText).toBe(BACKSPACE);
  });
});
