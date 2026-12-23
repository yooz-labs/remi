import { describe, expect, test } from 'bun:test';
import { VtModeObserver } from '../../src/pty/vt-mode-observer.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

function read(...chunks: string[]) {
  const observer = new VtModeObserver();
  for (const chunk of chunks) observer.observe(bytes(chunk));
  return {
    paste: observer.bracketedPaste,
    alternate: observer.alternateScreen,
    generation: observer.generation,
  };
}

describe('VtModeObserver', () => {
  test('starts with both modes off', () => {
    expect(read()).toEqual({ paste: false, alternate: false, generation: 0 });
  });

  test('follows bracketed paste and every form of the alternate screen', () => {
    expect(read('\x1b[?2004h').paste).toBe(true);
    expect(read('\x1b[?2004h\x1b[?2004l').paste).toBe(false);
    for (const mode of ['1049', '1047', '47']) {
      expect(read(`\x1b[?${mode}h`).alternate).toBe(true);
      expect(read(`\x1b[?${mode}h\x1b[?${mode}l`).alternate).toBe(false);
    }
  });

  test('follows the cursor without counting it as a mode change', () => {
    const cursor = (...chunks: string[]) => {
      const observer = new VtModeObserver();
      for (const chunk of chunks) observer.observe(bytes(chunk));
      return [observer.cursorVisible, observer.generation];
    };
    expect(cursor()).toEqual([true, 0]);
    expect(cursor('\x1b[?25l')).toEqual([false, 0]);
    expect(cursor('\x1b[?2', '5l', '\x1b[?25h')).toEqual([true, 0]);
    expect(cursor('\x1b[?25;2004l')).toEqual([false, 0]);
    for (const reset of ['\x1bc', '\x1b[!p']) expect(cursor('\x1b[?25l', reset)[0]).toBe(true);
    for (const other of ['\x1b[25l', '\x1b[?250l', '\x1b[?25$p']) {
      expect(cursor(other)).toEqual([true, 0]);
    }
  });

  test('reads several modes from one sequence', () => {
    expect(read('\x1b[?25;2004;1049h')).toEqual({ paste: true, alternate: true, generation: 2 });
    expect(read('\x1b[?2004;1049h\x1b[?1004;2004;1049l')).toEqual({
      paste: false,
      alternate: false,
      generation: 4,
    });
  });

  test('reads a parameter by its value, so leading zeros change nothing', () => {
    // A paste, the zero-padded reset, and the check before Enter: the mode has to read as off.
    expect(read('\x1b[?2004h', '\x1b[?02004l')).toEqual({
      paste: false,
      alternate: false,
      generation: 2,
    });
    expect(read('\x1b[?0025;0002004;01049h')).toEqual({
      paste: true,
      alternate: true,
      generation: 2,
    });
    expect(read('\x1b[?047h').alternate).toBe(true);
    expect(read('\x1b[?2004h', '\x1b[?;20040;0l').paste).toBe(true);
  });

  test('the generation counts changes, not repeats', () => {
    expect(read('\x1b[?2004h\x1b[?2004h\x1b[?2004h').generation).toBe(1);
  });

  test('a full reset ends both modes', () => {
    expect(read('\x1b[?2004;1049h\x1bc')).toEqual({
      paste: false,
      alternate: false,
      generation: 4,
    });
  });

  test('a soft reset ends bracketed paste and keeps the alternate screen', () => {
    expect(read('\x1b[?2004;1049h\x1b[!p')).toEqual({
      paste: false,
      alternate: true,
      generation: 3,
    });
  });

  test('other sequences change nothing', () => {
    const on = '\x1b[?2004h';
    for (const other of [
      '\x1b[2004l', // no private marker
      '\x1b[?2004$p', // a mode query
      '\x1b[?20040l',
      '\x1b(c', // a character set, not a reset
      'c',
      '\x1b[?2004\x18l', // abandoned
      `\x1b[?${'1;'.repeat(200)}2004l`, // longer than any real one
      '\x1b]0;[?2004l\x07',
    ]) {
      expect(read(on, other)).toEqual({ paste: true, alternate: false, generation: 1 });
    }
  });

  test('sequences split at every byte give the same state', () => {
    for (const stream of [
      'a\x1b[?2004hb',
      'x\x1b[?25;2004;1049h\x1b[?1049ly',
      '\x1b[?2004;1049h\x1bc',
      '\x1b[?2004;1049h\x1b[!pz',
    ]) {
      const whole = read(stream);
      for (let at = 1; at < stream.length; at++) {
        expect(read(stream.slice(0, at), stream.slice(at))).toEqual(whole);
      }
      expect(read(...stream)).toEqual(whole);
    }
  });
});
