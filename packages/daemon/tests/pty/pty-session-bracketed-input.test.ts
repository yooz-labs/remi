/**
 * `submitBracketedInput`, the input origin and the OSC 7501 answer, on a real PTY.
 *
 * The program in the PTY is inert: it puts the terminal in raw mode, turns bracketed paste on and
 * writes every byte it receives to a file. Every assertion about bytes reads that file.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createIdentity } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import {
  type InputCommit,
  type InputPhase,
  PTYSession,
  type PTYSessionConfig,
  type PTYSessionEvents,
} from '../../src/pty/pty-session.ts';

const paste = (text: string, reset = true) => `${reset ? '\x7f' : ''}\x1b[200~${text}\x1b[201~`;
/** The answer that U0 sent and that Claude accepted. Written out, so that a changed byte fails. */
const QUERY_REPLY =
  '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
const always: InputCommit = (_phase, write) => {
  write();
  return true;
};

let directory: string;
let file: string;
const sessions: PTYSession[] = [];

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-bracketed-'));
  file = path.join(directory, 'input');
  fs.writeFileSync(file, '');
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close(1000)));
  fs.rmSync(directory, { recursive: true, force: true });
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(5);
  }
}

const terminalOf = (session: PTYSession) =>
  (session as unknown as { process: { terminal: { close(): void } } }).process.terminal;

const received = () => fs.readFileSync(file, 'utf8');
const returns = () => received().split('\r').length - 1;

/** `after` is shell code that runs once `afterBytes` bytes have arrived. */
async function open(
  options: {
    submitDelay?: () => Promise<void>;
    config?: PTYSessionConfig;
    events?: Partial<PTYSessionEvents>;
    startup?: string;
    after?: { bytes: number; run: string };
    paste?: boolean;
  } = {},
): Promise<PTYSession> {
  const then = options.after
    ? `head -c ${options.after.bytes} > "$FILE"; ${options.after.run}; cat >> "$FILE"`
    : 'exec cat > "$FILE"';
  const on = options.paste === false ? '' : '\\033[?2004h';
  const script = `stty raw -echo; printf '${on}${options.startup ?? ''}READY'; ${then}`;
  let output = '';
  const session = new PTYSession(
    {
      command: '/bin/sh',
      args: ['-c', script],
      env: { FILE: file },
      promptUp: () => false,
      atRest: () => true,
      ...options.config,
    },
    {
      ...options.events,
      onData: (data) => {
        output += data;
      },
    },
    options.submitDelay ? { submitDelay: options.submitDelay } : {},
  );
  sessions.push(session);
  await session.start();
  await until(() => output.includes('READY'), 'the program to start');
  return session;
}

/** Everything written so far has arrived once this marker has. */
async function settled(session: PTYSession): Promise<string> {
  await session.write('<END>');
  await until(() => received().endsWith('<END>'), 'the end marker');
  return received().slice(0, -'<END>'.length);
}

describe('PTYSession.close', () => {
  test('close refuses a queued write while the child ignores SIGTERM', async () => {
    const session = await open({
      config: {
        command: '/bin/sh',
        args: ['-c', 'trap "" TERM; stty raw -echo; printf READY; exec cat > "$FILE"'],
      },
    });
    const queued = session.write('must not arrive');
    const closing = session.close(100);
    expect(session.isRunning).toBe(false);
    expect(session.sessionState).toBe('closing');
    await expect(queued).rejects.toThrow('Cannot write');
    expect(() => session.write('new input')).toThrow('Cannot write');
    const second = session.close(100);
    let finished = false;
    void second.then(() => {
      finished = true;
    });
    await Bun.sleep(20);
    expect(finished).toBe(false);
    await Promise.all([closing, second]);
    expect(session.sessionState).toBe('exited');
    expect(received()).toBe('');
  });

  test('queued input is refused and clear is unavailable', async () => {
    const session = await open();
    const inserted = session.insertText('insert', () => true);
    const submitted = session.submitInput('submit');
    const bracketed = session.submitBracketedInput('paste', always);
    const closing = session.close();
    await expect(inserted).rejects.toThrow('Cannot write');
    await expect(submitted).rejects.toThrow('Cannot write');
    expect(await bracketed).toBe('refused');
    const observation = {};
    expect(
      (
        await session.clearBox(
          (effect) => {
            effect();
            return true;
          },
          () => observation,
          () => true,
          () => true,
        )
      ).outcome,
    ).toBe('refused');
    await closing;
    expect(session.sessionState).toBe('exited');
    expect(received()).toBe('');
  });

  test.each(['typed', 'bracketed'] as const)(
    'close during %s submit delay sends no Enter',
    async (route) => {
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const session = await open({
        submitDelay: () => {
          entered();
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      });
      const submission =
        route === 'typed'
          ? session.submitInput('hello')
          : session.submitBracketedInput('hello', always);
      await waiting;
      await until(() => received().includes('hello'), 'text before close');
      const closing = session.close();
      release();
      if (route === 'typed') await expect(submission).rejects.toThrow('Cannot write');
      else expect(await submission).toBe('partial');
      await closing;
      expect(session.sessionState).toBe('exited');
      expect(returns()).toBe(0);
    },
  );

  test('close during clear observation makes the result uncertain', async () => {
    const session = await open();
    await session.write('draft', undefined, 'local');
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    Reflect.set(session, 'clearDelay', () => {
      entered();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const observation = {};
    const clear = session.clearBox(
      (effect) => {
        effect();
        return true;
      },
      () => observation,
      () => true,
      () => true,
    );
    await waiting;
    const closing = session.close();
    release();
    expect((await clear).outcome).toBe('uncertain');
    await closing;
    expect(session.sessionState).toBe('exited');
  });
});

describe('submitBracketedInput', () => {
  test('a three-line message arrives as one paste and then one carriage return', async () => {
    let atEnter = '';
    const session = await open({
      submitDelay: async () => {
        await until(() => received().endsWith('\x1b[201~'), 'the paste');
        atEnter = received();
      },
    });
    const text = 'first line\n  second "line"\tend\nthird: é 漢 !';
    expect(await session.submitBracketedInput(text, always)).toBe('submitted');
    expect(await settled(session)).toBe(`${paste(text)}\r`);
    expect(atEnter).toBe(paste(text));
    expect(session.input.state).toBe('clean');
  });

  test('CRLF and a lone CR become a new line, so only the last byte submits', async () => {
    const session = await open();
    expect(await session.submitBracketedInput('a\r\nb\rc', always)).toBe('submitted');
    expect(await settled(session)).toBe(`${paste('a\nb\nc')}\r`);
  });

  test('a long message is not cut', async () => {
    const session = await open();
    const text = 'x'.repeat(200_000);
    expect(await session.submitBracketedInput(text, always)).toBe('submitted');
    expect(await settled(session)).toBe(`${paste(text)}\r`);
  });

  test('each refused control character writes zero bytes and never asks the caller', async () => {
    const session = await open();
    const refused = [
      ...Array.from({ length: 0x20 }, (_, code) => code).filter(
        (code) => ![0x09, 0x0a, 0x0d].includes(code),
      ),
      0x7f,
      ...Array.from({ length: 0x20 }, (_, code) => 0x80 + code),
    ];
    let asked = 0;
    for (const code of refused) {
      const result = await session.submitBracketedInput(`a${String.fromCharCode(code)}b`, () => {
        asked += 1;
        return false;
      });
      expect([code, result]).toEqual([code, 'refused']);
    }
    expect(asked).toBe(0);
    expect(await settled(session)).toBe('');
    expect(session.input.state).toBe('clean');
  });

  test('without bracketed paste nothing is written', async () => {
    const session = await open({ paste: false });
    expect(await session.submitBracketedInput('hello', always)).toBe('refused');
    expect(await settled(session)).toBe('');
  });

  test('a session that is not running is refused', async () => {
    const session = new PTYSession({ command: '/bin/cat' });
    expect(await session.submitBracketedInput('hello', always)).toBe('refused');
  });

  // The second is the same reset, zero-padded.
  test.each(['2004', '02004'])(
    'a mode turned off between the paste and Enter gives partial and no carriage return: ?%sl',
    async (mode) => {
      const session: PTYSession = await open({
        after: { bytes: paste('hello').length, run: `printf '\\033[?${mode}l'` },
        submitDelay: () => until(() => !session.modes.bracketedPaste, 'the mode change'),
      });
      const phases: InputPhase[] = [];
      const result = await session.submitBracketedInput('hello', (phase, write) => {
        phases.push(phase);
        write();
        return true;
      });
      expect(result).toBe('partial');
      expect(phases).toEqual(['text']);
      expect(await settled(session)).toBe(paste('hello'));
    },
  );

  test('a program that ends between the paste and Enter gives partial', async () => {
    const session: PTYSession = await open({
      after: { bytes: paste('hello').length, run: 'exit 0' },
      submitDelay: () => until(() => !session.isRunning, 'the exit'),
    });
    expect(await session.submitBracketedInput('hello', always)).toBe('partial');
    expect(received()).toBe(paste('hello'));
  });

  test('a commit that does not write: refused for the text, partial for Enter', async () => {
    const session = await open();
    const no: InputCommit = () => false;
    const fails: InputCommit = () => {
      throw new Error('lock busy');
    };
    expect(await session.submitBracketedInput('one', no)).toBe('refused');
    expect(await session.submitBracketedInput('two', fails)).toBe('refused');
    expect(session.input.state).toBe('clean');
    expect(
      await session.submitBracketedInput('three', (phase, write) =>
        phase === 'text' ? always(phase, write) : fails(phase, write),
      ),
    ).toBe('partial');
    expect(await settled(session)).toBe(paste('three'));
  });

  test('the bytes decide the result, not what commit says afterwards', async () => {
    const errors: string[] = [];
    const session = await open({ events: { onError: (error) => errors.push(error.message) } });
    const result = await session.submitBracketedInput('hello', (phase, write) => {
      write();
      if (phase === 'enter') throw new TypeError('the lock of hello could not be released');
      return false;
    });
    expect(result).toBe('submitted');
    // Both failures are reported, with nothing of the callback's own text.
    expect(errors).toEqual([
      'Bracketed input: phase=text write=written failure=return value',
      'Bracketed input: phase=enter write=written failure=TypeError',
    ]);
    expect(await settled(session)).toBe(`${paste('hello')}\r`);
  });

  test('a failure before the write, or in the delay, is reported without its text', async () => {
    const errors: string[] = [];
    const events = { onError: (error: Error) => errors.push(error.message) };
    const session = await open({ events });
    await session.submitBracketedInput('hello', () => {
      throw 'hello';
    });
    await session.submitBracketedInput('hello', () => true);
    // A plain refusal is no failure.
    await session.submitBracketedInput('hello', () => false);
    const delayed = await open({
      events,
      submitDelay: async () => {
        throw new RangeError('hello');
      },
    });
    expect(await delayed.submitBracketedInput('hello', always)).toBe('partial');
    expect(errors).toEqual([
      'Bracketed input: phase=text write=not-called failure=unknown',
      'Bracketed input: phase=text write=not-called failure=return value',
      'Bracketed input: phase=delay write=not-called failure=RangeError',
    ]);
  });

  test('a reporter that fails does not change the result', async () => {
    const session = await open({
      events: {
        onError: () => {
          throw new Error('reporter');
        },
      },
    });
    expect(
      await session.submitBracketedInput('hello', (_phase, write) => {
        write();
        return false;
      }),
    ).toBe('submitted');
  });

  test('a write kept for later, or called twice, writes nothing', async () => {
    const session = await open();
    let kept: (() => void) | undefined;
    expect(
      await session.submitBracketedInput('late', (_phase, write) => {
        kept = write;
        return true;
      }),
    ).toBe('refused');
    expect(() => kept?.()).toThrow();
    expect(
      await session.submitBracketedInput('twice', (_phase, write) => {
        write();
        write();
        return true;
      }),
    ).toBe('submitted');
    expect(await settled(session)).toBe(`${paste('twice')}\r`);
  });

  test('a failed write: partial for the text, unknown for Enter, and both leave a draft', async () => {
    for (const [failing, expected] of [
      ['text', 'partial'],
      ['enter', 'unknown'],
    ] as const) {
      const session = await open();
      const result = await session.submitBracketedInput('hello', (phase, write) => {
        // The terminal is really gone at this write, before the session has seen its exit.
        if (phase === failing) terminalOf(session).close();
        write();
        return true;
      });
      expect([failing, result, session.input.state]).toEqual([failing, expected, 'draft']);
    }
  });

  test('two concurrent submits and a raw write never interleave', async () => {
    const session = await open();
    const [first, second] = await Promise.all([
      session.submitBracketedInput('AAAA\nAAAA', always),
      session.submitBracketedInput('BBBB\nBBBB', always),
      session.write('X', undefined, 'local'),
    ]);
    expect([first, second]).toEqual(['submitted', 'submitted']);
    expect(await settled(session)).toBe(`${paste('AAAA\nAAAA')}\r${paste('BBBB\nBBBB', false)}\rX`);
    expect(session.input.state).toBe('draft');
  });

  test('after partial the input is a draft, and Ctrl-C makes it clean', async () => {
    const session = await open();
    const result = await session.submitBracketedInput(
      'hello',
      (phase, write) => phase === 'text' && always(phase, write),
    );
    expect(result).toBe('partial');
    expect(session.input.state).toBe('draft');
    await session.write('\x03', undefined, 'local');
    expect(session.input.state).toBe('clean');
  });

  test('submitInput resets a clean box and writes no paste', async () => {
    const session = await open();
    await session.submitInput('/exit');
    expect(await settled(session)).toBe('\x7f/exit\r');
  });

  test('submitInput waits for a submit signal for a message, not for a dialog answer', async () => {
    for (const [target, after] of [
      ['message', 'draft'],
      ['dialog', 'clean'],
    ] as const) {
      const session = await open();
      await session.submitInput('1', undefined, target);
      await session.write('hello\r', undefined, 'local');
      session.input.noteHarnessSubmit();
      expect([target, session.input.state]).toEqual([target, after]);
      expect(await settled(session)).toBe(`${target === 'message' ? '\x7f' : ''}1\rhello\r`);
    }
  });

  test('text of submitInput whose Enter was refused is a draft, unless it went to a dialog', async () => {
    for (const [target, after] of [
      ['message', 'draft'],
      ['dialog', 'clean'],
    ] as const) {
      const session = await open();
      await session.submitInput('hello', (phase) => phase === 'text', target);
      expect([target, session.input.state]).toEqual([target, after]);
      // Refused before the text, there is nothing in the box.
      const other = await open();
      await other.submitInput('hello', () => false, target);
      expect(other.input.state).toBe('clean');
    }
  });

  test('an Enter whose commit asks to be tried again is written once, or never', async () => {
    const session = await open();
    let asked = 0;
    expect(
      await session.submitBracketedInput('hello', (phase, write) => {
        if (phase === 'enter' && ++asked < 3) return 'retry';
        return always(phase, write);
      }),
    ).toBe('submitted');
    expect([asked, await settled(session)]).toEqual([3, `${paste('hello')}\r`]);
    fs.writeFileSync(file, '');
    const other = await open();
    const result = await other.submitBracketedInput('hello', (phase, write) => {
      if (phase === 'enter') return ++asked < 6 ? 'retry' : false;
      return always(phase, write);
    });
    expect([result, other.input.state]).toEqual(['partial', 'draft']);
    expect(await settled(other)).toBe(paste('hello'));
  });

  test('a commit that never stops asking gets no Enter, and frees the write queue', async () => {
    const session = await open();
    let asked = 0;
    const sent = session.submitBracketedInput('hello', (phase, write) => {
      if (phase === 'text') return always(phase, write);
      asked += 1;
      return 'retry';
    });
    const next = session.write('next');
    expect(await Promise.race([sent, Bun.sleep(3_000)])).toBe('partial');
    await next;
    expect(asked).toBeGreaterThan(1);
    expect(session.input.state).toBe('draft');
    expect(await settled(session)).toBe(`${paste('hello')}next`);
  });

  test('each Enter that sends a message is announced after it, and no other write is', async () => {
    const session = await open();
    let enters = 0;
    const texts: string[] = [];
    const remove = session.onMessageEnter((text) => {
      enters += 1;
      texts.push(text);
    });
    await session.submitInput('one');
    await session.submitBracketedInput('two', always);
    expect(enters).toBe(2);
    await session.submitInput('1', undefined, 'dialog');
    await session.submitInput('three', (phase) => phase === 'text');
    await session.write('typed\r', undefined, 'local');
    expect(enters).toBe(2);
    remove();
    await session.submitInput('four');
    expect([enters, texts]).toEqual([2, ['one', 'two']]);
  });

  test('an Enter says whether the box was known to be empty before its message', async () => {
    const session = await open();
    const seen: Array<[string, boolean]> = [];
    session.onMessageEnter((text, alone) => seen.push([text, alone]));
    await session.submitInput('one');
    await session.submitBracketedInput('two', always);
    await session.write('mine', undefined, 'local');
    await session.submitInput('three');
    // The person's draft went along, and no signal has said that it was taken.
    await session.submitInput('four');
    // Four Enters have no report yet, so four presses may only stop turns.
    for (let press = 0; press < 5; press++) await session.write('\x03', undefined, 'local');
    await session.submitInput('five');
    // Something was found to be in the box while the text was on its way.
    const pause = Reflect.get(session, 'submitDelay');
    Reflect.set(session, 'submitDelay', async () => session.input.markDraft());
    await session.submitInput('six');
    Reflect.set(session, 'submitDelay', pause);
    // An earlier message is reported only after the text went in, so the box was not known then.
    for (let press = 0; press < 3; press++) await session.write('\x03', undefined, 'local');
    await session.write('mine\r', undefined, 'local');
    Reflect.set(session, 'submitDelay', async () => session.input.noteHarnessSubmit());
    await session.submitInput('seven');
    Reflect.set(session, 'submitDelay', pause);
    expect(seen).toEqual([
      ['one', true],
      ['two', true],
      ['three', false],
      ['four', false],
      ['five', true],
      ['six', false],
      ['seven', false],
    ]);
  });

  test('a dialog answer leaves a draft that a person has open', async () => {
    const session = await open();
    await session.write('hello', undefined, 'local');
    await session.submitInput('1', undefined, 'dialog');
    session.input.noteHarnessSubmit();
    expect(session.input.state).toBe('draft');
  });

  describe('with a grant held in a real IdentityStore', () => {
    for (const again of [false, true]) {
      test(`the key is revoked${again ? ' and granted again' : ''} in the submit delay`, async () => {
        const store = new IdentityStore(path.join(directory, 'identity'));
        const identity = await createIdentity();
        await store.addAuthorizedKey(identity.publicKey, 'phone');
        const granted = store.captureAuthorizationEpoch(identity.publicKey);
        expect(granted).toBeString();
        // The session catches what the delay throws, so nothing is asserted in there.
        let removed: boolean | undefined;
        let delayFinished = false;
        const session = await open({
          submitDelay: async () => {
            removed = store.removeAuthorizedKey(identity.fingerprint);
            if (again) await store.addAuthorizedKey(identity.publicKey, 'phone');
            delayFinished = true;
          },
        });
        const commits: Array<{ phase: InputPhase; epoch: string | null; wrote: boolean }> = [];
        const result = await session.submitBracketedInput('hello', (phase, write) =>
          store.withAuthorizationEpochNonblocking(identity.publicKey, (epoch) => {
            const wrote = epoch !== null && epoch === granted;
            commits.push({ phase, epoch, wrote });
            if (wrote) write();
            return wrote;
          }),
        );
        expect([removed, delayFinished]).toEqual([true, true]);
        // The Enter was asked for, under the lock, and refused because of the grant it found.
        expect(commits).toEqual([
          { phase: 'text', epoch: granted, wrote: true },
          { phase: 'enter', epoch: again ? expect.any(String) : null, wrote: false },
        ]);
        expect(commits[1]?.epoch).not.toBe(granted);
        expect(result).toBe('partial');
        expect(await settled(session)).toBe(paste('hello'));
        expect(returns()).toBe(0);
        expect(session.input.state).toBe('draft');
      });
    }
  });
});

describe('the origin of a raw write', () => {
  test('changes no byte, and only marked bytes count as typing', async () => {
    const session = await open();
    await session.write('remi');
    expect(session.input.state).toBe('clean');
    await session.write('abc', undefined, 'local');
    await session.write(new Uint8Array([0x64]), undefined, 'attach');
    expect(session.input.state).toBe('draft');
    expect(session.input.generation).toBe(4);
    expect(await settled(session)).toBe('remiabcd');
  });

  test('a write its guard refused is not typing', async () => {
    const session = await open();
    await session.write('abc', () => false, 'attach');
    expect(session.input.state).toBe('clean');
    expect(await settled(session)).toBe('');
  });

  test('a failing Escape listener does not fail the write', async () => {
    const errors: string[] = [];
    const session = await open({ events: { onError: (error) => errors.push(error.message) } });
    session.input.onBareEscape(() => {
      throw new Error('listener');
    });
    await session.write('\x1b', undefined, 'local');
    expect(errors).toEqual(['listener']);
    expect(await settled(session)).toBe('\x1b');
  });
});

describe('the OSC 7501 query', () => {
  const query = '\\033]7501;?\\007';

  test('is answered once per query without a local terminal, and is neither draft nor Escape', async () => {
    let escapes = 0;
    const session = await open({ startup: query, config: { hasLocalTerminal: () => false } });
    session.input.onBareEscape(() => escapes++);
    await until(() => received().length > 0, 'the answer');
    expect(await settled(session)).toBe(QUERY_REPLY);
    expect([session.input.state, session.input.generation, escapes]).toEqual(['clean', 0, 0]);
  });

  test('is left to the local terminal, with zero bytes from Remi', async () => {
    for (const config of [{ hasLocalTerminal: () => true }, {}]) {
      fs.writeFileSync(file, '');
      const session = await open({ startup: query, config });
      expect(await settled(session)).toBe('');
    }
  });

  test('a report reaches the listeners and passes through unchanged', async () => {
    let raw = '';
    const session = await open({
      after: { bytes: 1, run: "printf '\\033]7501;state=idle:app=claude-code\\033\\\\'" },
      events: {
        onRawData: (data) => {
          raw += new TextDecoder().decode(data);
        },
      },
    });
    const seen: string[] = [];
    session.onAgentState((report) => seen.push(report.state));
    expect(session.agentState.hasReported).toBe(false);
    await session.write('x');
    await until(() => seen.length > 0, 'the report');
    expect(seen).toEqual(['idle']);
    expect(session.agentState.state).toBe('idle');
    expect(raw).toContain('\x1b]7501;state=idle:app=claude-code\x1b\\');
  });
});

test('Ctrl-C cannot clear a draft before the PTY enables bracketed paste', async () => {
  const session = await open({ paste: false });
  await session.write('draft\x03', undefined, 'local');
  expect(await settled(session)).toBe('draft\x03');
  expect(session.input.state).toBe('draft');
});

test.each(['typed', 'bracketed'] as const)(
  'a %s submit keeps possible shell mode if Enter is refused',
  async (route) => {
    const session = await open();
    await session.write('!ls\x15', undefined, 'local');
    if (route === 'typed') {
      await session.submitInput('left', (phase) => phase === 'text');
    } else {
      const outcome = await session.submitBracketedInput(
        'left',
        (phase, write) => phase === 'text' && always(phase, write),
      );
      expect(outcome).toBe('partial');
    }
    await session.write('\x03draft', undefined, 'local');
    expect(session.input.mayWrite('appended')).toBe(false);
    const left = route === 'typed' ? '\x7fleft' : paste('left');
    expect(await settled(session)).toBe(`!ls\x15${left}\x03draft`);
  },
);
