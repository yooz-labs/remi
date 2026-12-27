/**
 * Text that Remi left in the message box without an Enter, and everything that could send it by
 * accident: Stop first, then the other paths that type a text and an Enter. The PTY, the Stop
 * handler and the harness are the daemon's own; the program records every byte it receives.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { promptUpFor } from '../../src/cli/handlers/prompt-up.ts';
import { written } from './conformance.ts';
import { Fixtures, type Launched, paste, refused, report, uncertain, until } from './fixture.ts';

let fixtures: Fixtures;
let it: Launched;
beforeEach(async () => {
  fixtures = new Fixtures();
  it = await fixtures.launch('claude');
  await it.start();
});
afterEach(() => fixtures.close());

/** The program has read this. A forced close would otherwise end it first. */
const arrived = (bytes: string) => until(() => it.bytes().endsWith(bytes), 'the bytes');

const acked = { type: 'kill_session_response', success: true };

/** A Send whose sender loses its authority after the paste, so that its Enter is never written. */
async function leave(text: string, during: () => unknown = () => {}, reset = true): Promise<void> {
  const grant = await fixtures.grant();
  it.beforeEnter(async () => {
    await arrived(paste(text, reset));
    await grant.revoke();
    await during();
  });
  expect(await it.send(text, grant.admission)).toEqual(uncertain('partial_input'));
}

/** The session ended without one more byte. */
async function closedWith(bytes: string): Promise<void> {
  await until(() => !it.pty.isRunning, 'the program to end');
  expect(it.bytes()).toBe(bytes);
  expect(it.registry.getSession(it.sessionId)).toBeUndefined();
  expect(it.replies).toMatchObject([acked]);
}

/** The exit input was typed, and nothing was forced. */
async function exitTyped(after: string): Promise<void> {
  await until(() => it.bytes().endsWith('/exit\r'), 'the exit input');
  expect(it.bytes()).toBe(`${after}/exit\r`);
  expect(it.registry.getSession(it.sessionId)).toBeDefined();
}

describe('a Stop', () => {
  test('queued behind a Send that then leaves its text types nothing', async () => {
    await leave('delete it', () => it.stop());
    await closedWith(paste('delete it'));
  });

  test('pressed later types nothing', async () => {
    await leave('delete it');
    expect(await it.settled()).toBe(paste('delete it'));
    it.stop();
    await closedWith(paste('delete it'));
  });

  test('types its exit input after a Send that was sent, and into an empty box', async () => {
    const sent = it.send('hello');
    await until(() => it.bytes().endsWith('\r'), 'the Enter');
    await it.took('hello');
    await sent;
    it.stop();
    await exitTyped(`${paste('hello')}\r`);
  });

  test('types nothing after an Enter whose write failed, which may have arrived', async () => {
    const terminal = Reflect.get(Reflect.get(it.pty, 'process'), 'terminal');
    const write = terminal.write;
    it.beforeEnter(async () => {
      await arrived(paste('hello'));
      terminal.write = () => {
        throw new Error('gone');
      };
    });
    expect(await it.send('hello')).toEqual(uncertain('delivery_unknown'));
    terminal.write = write;
    it.stop();
    await closedWith(paste('hello'));
  });

  test('types nothing over an inserted image or a draft of a person', async () => {
    const image = ' @"/private/image" ';
    await it.pty.insertText(image, () => true);
    await arrived(image);
    it.stop();
    await closedWith(`\x7f${image}`);
    it = await fixtures.launch('claude');
    await it.start();
    await it.type('mine');
    await arrived('mine');
    it.stop();
    await closedWith('mine');
  });

  test('types nothing while a message may be coming back into the box after an Escape', async () => {
    const sent = it.send('hello');
    await until(() => it.bytes().endsWith('\r'), 'the Enter');
    await it.took('hello');
    await sent;
    await it.type('\x1b');
    await arrived('\x1b');
    it.stop();
    await closedWith(`${paste('hello')}\r\x1b`);
  });
});

describe('what shows that the text is gone', () => {
  test("the agent's report of it, after an Enter", async () => {
    await leave('delete\tit');
    // A report without an Enter since is of another message.
    await it.took('delete it');
    expect(it.pty.input.mayWrite('exit')).toBe(false);
    await it.type('\r');
    expect(it.pty.input.mayWrite('exit')).toBe(false);
    await it.took('delete    it');
    expect(it.pty.input.mayWrite('exit')).toBe(true);
    it.stop();
    await exitTyped(`${paste('delete\tit')}\r`);
  });

  test('not a report of an Enter from before it, although that holds the same words', async () => {
    // Exercise two immediate writes within one turn to put the earlier Enter ahead of the draft.
    it = await fixtures.launch('claude', { composerOptions: { queueWhenBusy: false } });
    await it.start();
    await it.took('from the terminal');
    await it.send('please delete it');
    await leave('delete it', undefined, false);
    await it.took('please delete it');
    expect(it.pty.input.mayWrite('exit')).toBe(false);
    await it.type('\r');
    await it.took('something else');
    expect(it.pty.input.mayWrite('exit')).toBe(false);
  });

  test('not a Ctrl-C, but the report of a later message that Remi sent', async () => {
    await leave('delete it');
    await it.type('\x03');
    expect([it.pty.input.mayWrite('message'), it.pty.input.mayWrite('exit')]).toEqual([
      true,
      false,
    ]);
    await it.ended();
    const sent = it.send('hello');
    await until(() => it.bytes().endsWith('\r'), 'the Enter');
    await it.took('hello');
    expect(await sent).toMatchObject({ outcome: 'accepted' });
    expect(it.pty.input.mayWrite('exit')).toBe(true);
  });
});

describe('a key that went to a prompt', () => {
  test('gives no writer the box back, and a later one in the box does', async () => {
    await leave('delete it');
    await it.prompt();
    await it.type('\x03');
    await it.type('\x03');
    await it.promptClosed();
    const left = `${paste('delete it')}\x03\x03`;
    expect(await it.send('next')).toEqual(refused('tui_busy'));
    await it.legacy('next');
    expect(it.replies).toMatchObject([{ type: 'error', code: 'INPUT_NOT_DELIVERED' }]);
    expect(await it.session.compact?.({}, () => ({ ok: true }))).toMatchObject({
      outcome: 'refused',
      code: 'rejected',
    });
    expect(await it.settled()).toBe(left);
    await it.type('\x03');
    await it.legacy('next');
    expect(await it.settled()).toBe(`${left}\x03\x7fnext\r`);
  });

  test('is no Enter that sent the text, although a report then holds the same words', async () => {
    await leave('delete it');
    await it.prompt();
    await it.type('\r');
    // It ends the prompt too, as in production.
    await it.took('delete it');
    await it.promptClosed();
    expect(it.pty.input.mayWrite('exit')).toBe(false);
    expect(await it.send('next')).toEqual(refused('tui_busy'));
    it.replies.length = 0;
    it.stop();
    await closedWith(`${paste('delete it')}\r`);
  });
});

describe('a person says No in the terminal, sends a message there and leaves', () => {
  // The No is reported by nothing, so the prompt still counts as up while the message is typed.
  const DOWN = '\x1b[B';
  const NO = { 'arrows and Enter': [DOWN, DOWN, '\r'], 'a number': ['3'], both: ['3', '\r'] };
  const type = async (...keys: string[]) => {
    for (const key of keys) await it.type(key);
  };
  const accepted = async () => {
    await it.ended();
    const sent = it.send('from the phone');
    const all = `${paste('from the phone')}\r`;
    await until(() => it.bytes().endsWith(all), 'the message of the phone');
    await it.took('from the phone');
    expect(await sent).toMatchObject({ outcome: 'accepted' });
  };

  for (const [name, keys] of Object.entries(NO))
    for (const held of [true, false])
      test(`the phone can send: ${name}, ${held ? 'held' : 'released'}`, async () => {
        await it.took('from the terminal');
        await it.prompt();
        if (!held) it.session.decisions.forceRelease('test');
        await type(...keys, ...'fix it', '\r');
        expect(it.driver.readiness()).toBe('prompt_up');
        await it.took('fix it');
        // The report also ends the prompt.
        expect(it.driver.readiness()).not.toBe('prompt_up');
        expect(it.pty.input.mayWrite('exit')).toBe(true);
        await accepted();
      });

  test('a late report of an earlier message with the same words is not of this one', async () => {
    await type(...'go', '\r');
    await it.prompt();
    await type(DOWN, '\r', ...'go', '\r');
    await it.took('go');
    await it.ended();
    expect(await it.send('from the phone')).toEqual(refused('tui_busy'));
    await it.took('go');
    await accepted();
  });

  test('not while Remi left a text in the box', async () => {
    await leave('delete it');
    await it.prompt();
    await type(DOWN, '\r', ...'fix it', '\r');
    await it.took('fix it');
    await it.ended();
    expect(await it.send('from the phone')).toEqual(refused('tui_busy'));
    expect(it.pty.input.mayWrite('appended')).toBe(false);
  });
});

describe('a person answers a prompt with a number key and leaves', () => {
  const CALL = { tool_name: 'Bash', tool_input: { command: 'ls' } };
  const RAN = { ...CALL, tool_response: {} };
  /** As Claude does: the call's own id says later which prompt was answered. */
  const ask = async (tool_use_id = 'one') => {
    await it.hook('PreToolUse', { ...CALL, tool_use_id });
    await it.prompt();
  };
  const ran = (tool_use_id = 'one') => it.hook('PostToolUse', { ...RAN, tool_use_id });
  const phoneSends = async () => {
    const sent = it.send('from the phone');
    await until(() => it.bytes().endsWith(`${paste('from the phone')}\r`), 'the message');
    await it.took('from the phone');
    expect(await sent).toMatchObject({ outcome: 'accepted' });
  };

  for (const held of [true, false])
    for (const [name, over] of [
      ['the tool ran', () => ran()],
      [
        'the tool failed',
        () => it.hook('PostToolUseFailure', { ...CALL, tool_use_id: 'one', error: 'x' }),
      ],
    ] as const)
      test(`the phone can send once ${name}, ${held ? 'held' : 'released'}`, async () => {
        await it.took('from the terminal');
        await ask();
        if (!held) it.session.decisions.forceRelease('test');
        await it.type('1');
        expect(it.pty.input.state).toBe('draft');
        await over();
        expect(it.pty.input.mayWrite('exit')).toBe(true);
        await it.ended();
        await phoneSends();
      });

  test('also after two prompts, each answered with one', async () => {
    await it.took('from the terminal');
    for (const key of ['1', '2']) {
      await ask(key);
      await it.type(key);
      await ran(key);
      expect(it.pty.input.state).toBe('clean');
    }
    await it.ended();
    await phoneSends();
  });

  test('not when only the turn ended, which does not say that a key had answered', async () => {
    await it.took('from the terminal');
    await ask();
    await it.type('1');
    await it.ended();
    expect(it.driver.readiness()).toBe('tui_busy');
  });

  test('not when the prompt only stops being held, nor while another one is up', async () => {
    await it.took('from the terminal');
    await ask();
    await it.type('1');
    await it.promptClosed();
    expect(it.pty.input.state).toBe('draft');
    await ask();
    await it.hook('PostToolUse', { ...RAN, tool_name: 'Read', tool_input: { file_path: '/a' } });
    expect(it.driver.readiness()).toBe('prompt_up');
    expect(it.pty.input.state).toBe('draft');
  });

  for (const [name, before, during] of [
    ['a letter was typed after it', '', ['1', 'a']],
    ['it was pressed in the box, with no prompt up', '1', []],
    ['it follows text in the box', 'a', ['1']],
    // The text is still there: the Ctrl-U went to the prompt, or it did not.
    ['it follows text in the box and a Ctrl-U at the prompt', 'a', ['\x15', '1']],
    ['it follows text in the box and a Ctrl-C at the prompt', 'a', ['\x03', '1']],
    ['another key came before it', '', ['\x1b[B', '1']],
  ] as const)
    test(`not when ${name}`, async () => {
      await it.took('from the terminal');
      if (before !== '') await it.type(before);
      await ask();
      for (const key of during) await it.type(key);
      await ran();
      await it.ended();
      expect(it.driver.readiness()).toBe('tui_busy');
      expect(await it.send('from the phone')).toEqual(refused('tui_busy'));
    });

  test('not while Remi left a text in the box', async () => {
    await leave('delete it');
    await ask();
    await it.type('1');
    await ran();
    await it.ended();
    expect(await it.send('from the phone')).toEqual(refused('tui_busy'));
    expect(it.pty.input.mayWrite('appended')).toBe(false);
  });
});

describe('a prompt that only the program reports', () => {
  for (const name of ['claude', 'agy'] as const)
    test(`${name}: keys, the phone, an older client and Stop read one signal`, async () => {
      it = await fixtures.launch(name);
      await it.start();
      it.beforeEnter(() => it.print(report('blocked:kind=permission')));
      expect(await it.send('left')).toEqual(uncertain('partial_input'));
      expect(promptUpFor(it.session.decisions, it.session.decisions.screen)).toBe('reported');
      // The person's key goes to the dialog, so the text stays where it is.
      await it.type('\x03');
      await it.print(report('working') + report('idle'));
      expect(await it.send('next')).toEqual(refused('tui_busy'));
      expect(await it.settled()).toBe(`${paste('left')}\x03`);
      await it.type('\x03');
      if (name === 'agy') {
        expect(it.driver.readiness()).toBe('tui_busy');
        expect(await it.settled()).toBe(`${paste('left')}\x03\x03`);
        return;
      }
      expect(it.driver.readiness()).toBe('ready');
      await it.print(report('blocked:kind=permission'));
      await it.legacy('next');
      expect(it.replies).toMatchObject([{ code: 'PROMPT_WAITING' }]);
      it.replies.length = 0;
      it.stop();
      await closedWith(`${paste('left')}\x03\x03`);
    });

  test('agy: a hidden cursor counts for the keys too', async () => {
    it = await fixtures.launch('agy');
    await it.start();
    await it.type('a');
    await it.print('\x1b[?25l');
    await it.type('\x03');
    await it.print('\x1b[?25h');
    expect(it.driver.readiness()).toBe('tui_busy');
  });
});

describe('Ctrl-U in the box', () => {
  test('leaves what is behind the cursor, and all that Remi left', async () => {
    await leave('leftright');
    await it.type('\x1b[D');
    await it.type('\x15');
    expect(await it.send('next')).toEqual(refused('tui_busy'));
    await it.type('\x03');
    expect(it.driver.readiness()).toBe('ready');
    await it.type('leftright');
    await it.type('\x1b[D');
    await it.type('\x15');
    expect(await it.send('next')).toEqual(refused('tui_busy'));
  });

  test('clears a short line that a person typed', async () => {
    await it.type('mine');
    await it.type('\x15');
    expect(it.driver.readiness()).toBe('ready');
  });
});

describe('ordinary chat after a recovery that proves nothing', () => {
  // Stop still closes without typing then. The session was to end anyway.
  test('a later draft stays after an edited message was sent', async () => {
    await leave('delete it');
    await it.type(' not');
    await it.type('\r');
    await it.type('new draft');
    await it.took('something else');
    await it.ended();
    expect(await it.send('next')).toEqual(refused('tui_busy'));
    await it.type('\x03');
    const sent = it.send('next');
    await until(() => it.bytes().endsWith(`${paste('next')}\r`), 'the message');
    await it.took('next');
    expect(await sent).toMatchObject({ outcome: 'accepted' });
  });

  test('an Enter that arrived although its write failed, once a person clears the box', async () => {
    const terminal = Reflect.get(Reflect.get(it.pty, 'process'), 'terminal');
    const write = terminal.write.bind(terminal);
    it.beforeEnter(() => {
      terminal.write = (data: string) => {
        write(data);
        throw new Error('after the write');
      };
    });
    expect(await it.send('hello')).toEqual(uncertain('delivery_unknown'));
    terminal.write = write;
    await it.took('hello');
    await it.ended();
    expect(await it.send('next')).toEqual(refused('tui_busy'));
    // It is not known whether that Enter began a turn, which the first press then stops.
    await it.type('\x03');
    expect(it.driver.readiness()).toBe('tui_busy');
    await it.type('\x03');
    await it.legacy('next');
    expect(await it.settled()).toBe(`${paste('hello')}\r\x03\x03\x7fnext\r`);
    expect(it.replies).toEqual([]);
  });
});

describe('the other writers of a text and an Enter', () => {
  test("an older client's message is refused, and takes an inserted image along", async () => {
    await leave('delete it');
    await it.legacy('hello');
    expect(it.replies).toMatchObject([{ type: 'error', code: 'INPUT_NOT_DELIVERED' }]);
    expect(await written(it)).toEqual([paste('delete it')]);
    it = await fixtures.launch('claude');
    await it.start();
    await it.pty.insertText(' @"/private/image" ', () => true);
    await it.legacy('look');
    expect(it.replies).toEqual([]);
    expect(await written(it)).toEqual(['\x7f @"/private/image" look\r']);
  });

  test("an older client's own text without its Enter counts the same", async () => {
    it.beforeEnter(() => it.prompt());
    await it.legacy('half');
    await it.promptClosed();
    await it.legacy('again');
    expect(it.replies).toMatchObject([{ code: 'PROMPT_WAITING' }, { code: 'INPUT_NOT_DELIVERED' }]);
    it.replies.length = 0;
    expect(await it.settled()).toBe('\x7fhalf');
    it.stop();
    await closedWith('\x7fhalf');
  });

  test('/compact is refused, also over a draft of a person', async () => {
    await it.type('mine');
    expect(await it.session.compact?.({}, () => ({ ok: true }))).toMatchObject({
      outcome: 'refused',
      code: 'rejected',
    });
    expect(await written(it)).toEqual(['mine']);
    it = await fixtures.launch('claude');
    await it.start();
    await leave('delete it');
    expect(await it.session.compact?.({}, () => ({ ok: true }))).toMatchObject({
      outcome: 'refused',
      code: 'rejected',
    });
    expect(await written(it)).toEqual([paste('delete it')]);
  });

  test('the composer itself refuses the next Send', async () => {
    await leave('delete it');
    expect(await it.send('next')).toEqual(refused('tui_busy'));
  });
});
