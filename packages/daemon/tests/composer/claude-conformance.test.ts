import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isReportedAs } from '../../src/harness/claude-input.ts';
import { conformance, written } from './conformance.ts';
import { Fixtures, type Launched, paste, refused, report, uncertain, until } from './fixture.ts';

conformance('claude');

describe('claude: its own cases', () => {
  let fixtures: Fixtures;
  let it: Launched;
  beforeEach(async () => {
    fixtures = new Fixtures();
    it = await fixtures.launch('claude', { composerOptions: { queueWhenBusy: false } });
  });
  afterEach(() => fixtures.close());

  const accepted = (delivery: 'started' | 'pty_submitted') => ({
    outcome: 'accepted' as const,
    delivery,
  });
  const clearDraft = async () => {
    const context = it.driver.context();
    if (!context || !it.driver.clear) throw new Error('No clear driver');
    return it.driver.clear(context, {
      current: () => true,
      commit: (effect) => {
        effect();
        return true;
      },
    });
  };
  const transcript = () => path.join(path.dirname(it.directory), 'transcript.jsonl');
  const entry = (type: string, blocks: string[], at = Date.now() + 5, more = {}) =>
    `${JSON.stringify({ type, timestamp: new Date(at).toISOString(), message: { content: blocks.map((block) => ({ type: block })) }, ...more })}\n`;
  /** The composer's send, with the Enter on its way to the program. */
  const entered = async (text: string) => {
    const before = it.bytes().length;
    const sent = it.send(text);
    await until(() => it.bytes().slice(before).endsWith('\r'), 'the Enter');
    return sent;
  };

  test('any later hook of this Claude is a start signal too', async () => {
    // A delegated worker registers no `SessionStart`.
    await it.hook('Notification', { notification_type: 'idle_prompt', message: '' });
    expect(it.driver.readiness()).toBe('ready');
  });

  test("another Claude's hook is none", async () => {
    await it.hook('Notification', { notification_type: 'auth_success', message: '' });
    const other = await fixtures.launch('claude');
    await other.hook('SessionStart', { source: 'startup', session_id: 'someone-else' });
    expect(await other.send('hello')).toEqual(refused('starting'));
  });

  test('4. a message during a reported turn is typed at once', async () => {
    await it.start();
    await it.took('from the terminal');
    expect(await it.send('more')).toEqual(accepted('pty_submitted'));
    expect(await it.send('and more')).toEqual(accepted('pty_submitted'));
    expect(await written(it)).toEqual([`${paste('more', false)}\r${paste('and more', false)}\r`]);
  });

  test('4. a claimed turn that no hook reported is busy', async () => {
    await it.start();
    expect(await it.send('hello')).toEqual(accepted('pty_submitted'));
    expect(await it.send('again')).toEqual(refused('busy'));
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test('4. the paste claims the turn, before its Enter', async () => {
    await it.start();
    let between: unknown;
    it.beforeEnter(() => {
      between = [it.driver.readiness(), it.driver.turn?.()];
    });
    await entered('hello');
    expect(between).toEqual(['busy', 'running']);
  });

  test('every other check holds for a message that joins a turn', async () => {
    await it.start();
    await it.took('from the terminal');
    await it.print(report('blocked:kind=permission'));
    expect(await it.send('more')).toEqual(refused('prompt_up'));
    await it.print(report('working'));
    it.beforeEnter(() => it.print(report('blocked:kind=permission')));
    expect(await it.send('more')).toEqual(uncertain('partial_input'));
    await it.print(report('working'));
    expect(await it.send('more')).toEqual(refused('tui_busy'));
    // The first Ctrl-C only stops the turn, and the box is cleared by the next.
    await it.type('\x03');
    expect(await it.send('more')).toEqual(refused('tui_busy'));
    await it.type('\x03');
    await it.took('from the terminal');
    it.beforeEnter(() => it.prompt());
    expect(await it.send('more')).toEqual(uncertain('partial_input'));
    expect(await written(it)).toEqual([`${paste('more', false)}\x03\x03${paste('more', false)}`]);
  });

  test('a turn that a subagent reports is not the main one', async () => {
    await it.start();
    await it.took('from the terminal');
    await it.hook('SubagentStop', { agent_id: 'a', agent_type: 't' });
    await it.hook('Stop', { agent_id: 'a', stop_hook_active: false });
    expect(it.driver.turn?.()).toBe('running');
    await it.hook('StopFailure', { error: 'rate_limit' });
    expect(it.driver.turn?.()).toBe('idle');
  });

  test('a Stop hook can let the turn go on, and the last Stop ends it', async () => {
    await it.start();
    await it.took('from the terminal');
    await it.hook('Stop', { stop_hook_active: false });
    await it.hook('PreToolUse', { tool_name: 'Read', tool_input: {} });
    expect(it.driver.turn?.()).toBe('idle');
    await it.hook('Stop', { stop_hook_active: true });
    expect(it.driver.turn?.()).toBe('idle');
  });

  for (const ending of ['escape', 'Stop'] as const) {
    for (const event of ['PostToolUse', 'PostToolUseFailure'] as const) {
      test(`${event} after ${ending} leaves Claude idle`, async () => {
        await it.start();
        const sent = await it.send('claimed message');
        expect(sent).toEqual(accepted('pty_submitted'));
        await it.print(report('working'));
        if (ending === 'escape') {
          await it.type('\x1b');
          await it.print(report('idle'));
        } else {
          await it.took('claimed message');
          await it.ended();
        }
        await it.hook(event, { tool_name: 'Read', tool_input: {}, is_interrupt: true });
        expect(it.driver.turn?.()).toBe('idle');
        await it.type('draft');
        await it.type('\x03');
        expect(it.pty.input.state).toBe('clean');
        const next = entered('next message');
        await until(() => it.bytes().endsWith(`${paste('next message')}\r`), 'the next message');
        await it.took('next message');
        expect(await next).toEqual(accepted('started'));
      }, 15_000);
    }
  }

  for (const ending of [
    'Stop',
    'StopFailure',
    'continued',
    'compact',
    'clear',
    'resume',
  ] as const) {
    test(`done authorizes Clear after ${ending}`, async () => {
      await it.start();
      if (ending === 'compact' || ending === 'clear' || ending === 'resume') {
        await it.type(`/${ending}\r`);
        await it.hook('SessionStart', { source: ending });
      } else {
        await it.took('first turn');
        if (ending === 'continued') {
          await it.ended();
          await it.hook('PreToolUse', { tool_name: 'Read', tool_input: {} });
        }
        if (ending === 'StopFailure') {
          await it.print(report('done'));
          await it.hook('StopFailure', { error: 'rate_limit' });
        } else {
          await it.hook('Stop', { stop_hook_active: ending === 'continued' });
        }
      }
      if (ending !== 'StopFailure') await it.print(report('done'));
      await it.type('draft');
      expect(await clearDraft()).toEqual({ outcome: 'refused', code: 'busy' });
      await Bun.sleep(1_000);
      expect(await clearDraft()).toEqual({ outcome: 'cleared' });
    }, 15_000);
  }

  test('an old done still waits a second after a newer Stop', async () => {
    await it.start();
    await it.took('first turn');
    await it.print(report('done'));
    await Bun.sleep(1_000);
    await it.ended();
    await it.type('draft');
    expect(await clearDraft()).toEqual({ outcome: 'refused', code: 'busy' });
    await Bun.sleep(1_000);
    expect(await clearDraft()).toEqual({ outcome: 'cleared' });
  }, 15_000);

  test('/compact and /clear start no turn; SessionStart ends the claim and its Enter', async () => {
    await it.start();
    for (const source of ['compact', 'clear']) {
      expect(await it.send(`/${source}`)).toEqual(accepted('pty_submitted'));
      expect(await it.send('hello')).toEqual(refused('busy'));
      await it.hook('SessionStart', { source });
      expect(it.driver.readiness()).toBe('ready');
    }
    // No Enter is left waiting that would take the next message's report.
    await it.type('from the terminal\r');
    await it.took('from the terminal');
    expect(it.pty.input.state).toBe('clean');
  });

  test('a command that ends with an idle report is retired once', async () => {
    await it.start();
    await it.send('/compact');
    await it.print(report('working') + report('idle'));
    expect(it.driver.readiness()).toBe('ready');
    await it.type('mine\r');
    // The same command's second signal must not count for the person's Enter.
    await it.hook('SessionStart', { source: 'compact' });
    expect(it.pty.input.state).toBe('draft');
    await it.took('mine');
    expect(it.pty.input.state).toBe('clean');
  });

  test('a compaction that Claude starts by itself does not end the turn', async () => {
    await it.start();
    await it.took('from the terminal');
    await it.hook('SessionStart', { source: 'compact' });
    expect(it.driver.turn?.()).toBe('running');
  });

  test('/clear replaces the context that a sender was admitted against', async () => {
    await it.start();
    const before = it.driver.context();
    expect(it.driver.context()).toBe(before);
    await it.hook('SessionStart', { source: 'clear' });
    expect(it.driver.context()).not.toBe(before);
  });

  test('a queued message that Claude took into its turn leaves no Enter behind', async () => {
    await it.start();
    await it.took('from the terminal');
    fs.writeFileSync(transcript(), '');
    await it.hook('PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't' });
    expect(await it.send('more')).toEqual(accepted('pty_submitted'));
    // As Claude writes a message it took from its queue (#1838).
    const at = new Date().toISOString();
    const line = JSON.stringify({
      type: 'attachment',
      uuid: 'queued',
      timestamp: at,
      attachment: {
        type: 'queued_command',
        prompt: 'more',
        commandMode: 'prompt',
        origin: { kind: 'human' },
        timestamp: at,
      },
    });
    await it.type('mine\r');
    expect(it.pty.input.state).toBe('draft');
    // The daemon has read the empty file, so the next line is a live one.
    await until(() => it.transcriptRead() === 0, 'the transcript to be read');
    fs.appendFileSync(transcript(), `${line}\n`);
    await until(() => it.transcriptRead() === 1, 'the queued message to be read');
    await it.took('mine');
    expect(it.pty.input.state).toBe('clean');
  }, 15_000);

  describe('11. an Escape during a turn', () => {
    beforeEach(async () => {
      await it.start();
      await it.took('from the terminal');
      fs.writeFileSync(transcript(), entry('assistant', ['text']));
    });

    test('ends with an idle report', async () => {
      await it.print(report('working'));
      await it.type('\x1b');
      expect(await it.send('hello')).toEqual(refused('tui_busy'));
      await it.print(report('idle'));
      await until(() => it.driver.readiness() === 'ready', 'the check of the transcript', 500);
      expect(it.driver.turn?.()).toBe('idle');
      expect(await entered('hello')).toEqual(accepted('pty_submitted'));
    });

    test('an idle report without work before it says nothing', async () => {
      await it.print(report('idle'));
      expect(it.driver.turn?.()).toBe('running');
    });

    test('without any report: refused before two seconds, accepted after', async () => {
      await it.type('\x1b');
      await until(() => it.driver.readiness() === 'busy', 'the check of the transcript', 500);
      await Bun.sleep(1_300);
      expect(await it.send('hello')).toEqual(refused('busy'));
      await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 1_500);
      expect(it.driver.turn?.()).toBe('interrupted');
      expect(await entered('hello')).toEqual(accepted('pty_submitted'));
    });

    test('a hook within two seconds shows that the turn goes on', async () => {
      await it.type('\x1b');
      await it.hook('PreToolUse', { tool_name: 'Read', tool_input: {}, tool_use_id: 't' });
      expect(it.driver.turn?.()).toBe('running');
      await Bun.sleep(2_200);
      expect(it.driver.turn?.()).toBe('running');
    });

    test('an idle report changes nothing while a prompt is up or a draft is open', async () => {
      await it.print(report('working'));
      await it.type('\x1b');
      await it.type('mine');
      await it.print(report('idle'));
      expect(await it.send('hello')).toEqual(refused('tui_busy'));
      await it.type('\x03');
      await until(() => it.driver.readiness() === 'ready', 'an empty box', 500);
      await it.prompt();
      await it.print(report('working') + report('idle'));
      expect(await it.send('hello')).toEqual(refused('prompt_up'));
      expect(await written(it)).toEqual(['\x1bmine\x03']);
    });
  });

  describe('12. the message that Claude puts back', () => {
    const escapeTurn = async () => {
      await it.type('\x1b');
      await it.print(report('idle'));
      expect(await it.send('hello')).toEqual(refused('tui_busy'));
    };
    beforeEach(async () => {
      await it.start();
      // An answer of the turn before, written late.
      fs.writeFileSync(transcript(), entry('assistant', ['text'], Date.now() - 1_000));
      await it.took('from the terminal');
      await it.print(report('working'));
    });

    test('counts as a draft when the answer had not begun', async () => {
      fs.appendFileSync(
        transcript(),
        entry('assistant', ['text'], Date.now() - 1_000) +
          entry('user', ['text']) +
          entry('assistant', ['thinking']) +
          entry('assistant', ['text'], undefined, { isSidechain: true }),
      );
      await escapeTurn();
      await Bun.sleep(1_200);
      expect(await it.send('hello')).toEqual(refused('tui_busy'));
      expect(it.pty.input.state).toBe('draft');
      await it.type('\x03');
      expect(it.driver.readiness()).toBe('ready');
    });

    test('is none when the answer had begun, also when that is written after the Escape', async () => {
      await escapeTurn();
      fs.appendFileSync(transcript(), entry('assistant', ['text']));
      await until(() => it.driver.readiness() === 'ready', 'the answer to be found', 500);
      expect(it.pty.input.state).toBe('clean');
    });

    test('may be one that waited for its turn, whatever the answer shows', async () => {
      fs.appendFileSync(transcript(), entry('assistant', ['text']));
      expect(await it.send('more')).toEqual(accepted('pty_submitted'));
      await escapeTurn();
      expect(it.pty.input.state).toBe('draft');
    });
  });

  describe('an Escape before Claude reported the message', () => {
    beforeEach(() => it.start());

    for (const [what, goesOn] of [
      ['a tool', () => it.hook('PreToolUse', { tool_name: 'Read', tool_input: {} })],
      ['a working report', () => it.print(report('working'))],
    ] as const) {
      test(`${what} after it does not let another message join the turn`, async () => {
        expect(await it.send('/model')).toEqual(accepted('pty_submitted'));
        await it.type('\x1b');
        await goesOn();
        expect(it.pty.input.state).toBe('clean'); // So nothing but the turn holds the next one back.
        expect(it.driver.turn?.()).toBe('running');
        expect(await it.send('more')).toEqual(refused('busy'));
        expect(await written(it)).toEqual([`${paste('/model')}\r\x1b`]);
        // Claude's own report of a message is what opens the turn.
        await it.took('hello');
        expect(await it.send('more')).toEqual(accepted('pty_submitted'));
      });
    }

    // A skill is a prompt too, and a path is no command.
    for (const text of ['hello', '/review this', '/model/file is wrong']) {
      test(`"${text}" may be back in the box, however long ago it was sent`, async () => {
        expect(await it.send(text)).toEqual(accepted('pty_submitted'));
        await Bun.sleep(50); // More than two seconds after the Enter.
        await it.type('\x1b');
        expect(it.pty.input.state).toBe('draft');
        expect(await it.send('next')).toEqual(refused('tui_busy'));
        await Bun.sleep(2_100);
        expect(await it.send('next')).toEqual(refused('tui_busy'));
        // Neither the turn nor the message that was never reported may be what they stop.
        for (let press = 0; press < 3; press++) await it.type('\x03');
        // Each of them may have stopped a turn, as an Escape does.
        await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 3_000);
        expect(await written(it)).toEqual([`${paste(text)}\r\x1b\x03\x03\x03`]);
      }, 10_000);
    }

    test('a command does not hide a message that still waits', async () => {
      await it.legacy('hello');
      await it.legacy('/model');
      await it.type('\x1b');
      expect(it.pty.input.state).toBe('draft');
    });

    test('a command that an older client appended to a draft is a message', async () => {
      await it.type('mine');
      await it.legacy('/model');
      await it.type('\x1b');
      await until(() => it.driver.turn?.() === 'interrupted', 'two seconds of silence', 3_000);
      expect(await it.send('next')).toEqual(refused('tui_busy'));
      expect(await written(it)).toEqual(['mine/model\r\x1b']);
      for (let press = 0; press < 3; press++) await it.type('\x03');
      await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 3_000);
    });

    test('a command typed while a message may be back in the box is a message', async () => {
      fs.writeFileSync(transcript(), '');
      await it.took('from the terminal');
      await it.print(report('working'));
      await it.type('\x1b');
      await it.print(report('idle'));
      expect(it.driver.readiness()).toBe('tui_busy'); // Not known yet, and no draft so far.
      expect(it.pty.input.state).toBe('clean');
      await it.legacy('/model');
      await it.type('\x1b');
      expect(it.pty.input.state).toBe('draft');
      expect(await it.send('next')).toEqual(refused('tui_busy'));
    });
  });

  test('a picker that a command opened is released by an Escape, not taken for a draft', async () => {
    await it.start();
    await it.print(report('idle'));
    expect(await it.send('/model')).toEqual(accepted('pty_submitted'));
    await Bun.sleep(50);
    await it.type('\x1b');
    expect(it.driver.readiness()).toBe('busy');
    await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 2_500);
    expect(it.pty.input.state).toBe('clean');
  });

  test('the Enter of a command that an Escape ended is not left waiting', async () => {
    await it.start();
    await it.legacy('/model');
    await it.type('\x1b');
    await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 2_500);
    await it.legacy('/model');
    await it.type('\x1b');
    expect(it.pty.input.state).toBe('clean');
    await until(() => it.driver.readiness() === 'ready', 'two seconds of silence', 2_500);
  });
});

describe('claude: whether the reported text is the sent one', () => {
  // The wrapper as Claude Code 2.1.357 sent it (`claude-03-inline`).
  const wrap = (text: string, end = '6271') =>
    `\n\n<pasted_content id="6271">\n${text}\n</pasted_content id="${end}">\n`;

  test('allows for tabs and for the wrapper of a long paste, and nothing else', () => {
    expect(isReportedAs('a\r\n\tb', 'a\n    b')).toBe(true);
    expect(isReportedAs('one\n\ttwo', wrap('one\n    two'))).toBe(true);
    for (const [sent, reported] of [
      ['a', 'a '],
      ['a', 'A'],
      ['a  b', 'a b'],
      ['a', wrap('b')],
      ['a', wrap('a', '6272')],
      ['a', `x${wrap('a')}`],
      ['a', `${wrap('a')}x`],
    ] as const) {
      expect(isReportedAs(sent, reported)).toBe(false);
    }
  });
});
