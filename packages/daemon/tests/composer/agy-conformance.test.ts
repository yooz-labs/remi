import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  sessionChatMode,
  sessionHasChatWriter,
} from '../../src/cli/handlers/session-list-entries.ts';
import { conformance, written } from './conformance.ts';
import {
  Fixtures,
  type Launched,
  open,
  paste,
  refused,
  report,
  uncertain,
  until,
} from './fixture.ts';

conformance('agy');

describe('agy: the default composer queue', () => {
  let fixtures: Fixtures;
  let it: Launched;
  beforeEach(async () => {
    fixtures = new Fixtures();
    it = await fixtures.launch('agy');
    await it.start();
  });
  afterEach(() => fixtures.close());

  test('queues text on a working report alone and releases it on idle', async () => {
    await it.print(report('working'));
    expect(it.driver.turn?.()).toBe('idle');
    expect(it.driver.readiness()).toBe('busy');
    const waiting = await it.send('hello');
    if (waiting.outcome !== 'queued') throw new Error(`Not queued: ${JSON.stringify(waiting)}`);
    expect(await written(it)).toEqual([]);

    await it.print(report('idle'));
    await until(() => it.bytes().endsWith('\r'), 'the queued Enter');
    await it.took('hello');
    expect(await waiting.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test('sends immediately after root Stop while OSC still reports working', async () => {
    await it.took('from the terminal');
    await it.hook('Stop', { continuationActive: false });
    expect(it.pty.agentState.state).toBe('working');
    expect(it.driver.readiness()).toBe('ready');

    const sent = it.send('hello');
    await until(() => it.bytes().endsWith('\r'), 'the immediate Enter');
    await it.took('hello');
    expect(await sent).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test('releases queued text only on the final root Stop while OSC still reports working', async () => {
    await it.took('from the terminal');
    const waiting = await it.send('hello');
    if (waiting.outcome !== 'queued') throw new Error(`Not queued: ${JSON.stringify(waiting)}`);

    await it.hook('Stop', { continuationActive: false, conversationId: 'background' });
    expect(it.driver.turn?.()).toBe('running');
    expect(it.driver.readiness()).toBe('busy');
    expect(await written(it)).toEqual([]);

    await it.hook('Stop', { continuationActive: true, executionNum: 1 });
    expect(it.driver.turn?.()).toBe('running');
    expect(it.driver.readiness()).toBe('busy');
    expect(await written(it)).toEqual([]);

    await it.hook('Stop', { continuationActive: false, executionNum: 2 });
    expect(it.pty.agentState.state).toBe('working');
    await until(() => it.bytes().endsWith('\r'), 'the queued Enter after root Stop');
    await it.took('hello');
    expect(await waiting.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test.each([false, true])(
    'model send after root Stop with new PTY work before Enter = %s',
    async (newWork) => {
      await it.took('from the terminal');
      await it.hook('Stop', { continuationActive: false });
      const text = 'hello';
      const model = 'gpt-probe-b';
      const selected = paste(`/model ${model} ${text}`);
      if (newWork) it.beforeEnter(() => it.print(report('working')));
      const sent = it.send(text, undefined, { modelSelection: { model } });
      if (newWork) {
        expect(await sent).toEqual(uncertain('partial_input'));
        expect(await written(it)).toEqual([selected]);
      } else {
        await until(() => it.bytes().endsWith('\r'), 'the model prompt Enter');
        await it.hook('PreInvocation', { invocationNum: 0, lastUserInput: text, modelName: model });
        expect(await sent).toEqual({
          outcome: 'accepted',
          delivery: 'started',
          observedModelSelection: { model },
        });
        expect(await written(it)).toEqual([`${selected}\r`]);
      }
    },
  );

  test('refuses a model selection while idle with text still queued', async () => {
    await it.took('from the terminal');
    const waiting = await it.send('first');
    if (waiting.outcome !== 'queued') throw new Error(`Not queued: ${JSON.stringify(waiting)}`);
    await it.print('\x1b[?25l'); // Keep the queued message waiting after the turn ends.
    await it.ended();
    expect(it.driver.turn?.()).toBe('idle');
    expect(it.driver.readiness()).toBe('prompt_up');
    expect(
      await it.send('second', undefined, { modelSelection: { model: 'gpt-probe-b' } }),
    ).toEqual(refused('busy'));
    expect(await written(it)).toEqual([]);

    await it.print('\x1b[?25h');
    await until(() => it.bytes().endsWith('\r'), 'the queued Enter');
    await it.took('first');
    expect(await waiting.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('first')}\r`]);
  });
});

describe('agy: a message only while it waits for one', () => {
  let fixtures: Fixtures;
  let it: Launched;
  beforeEach(async () => {
    fixtures = new Fixtures();
    it = await fixtures.launch('agy', { composerOptions: { queueWhenBusy: false } });
  });
  afterEach(() => fixtures.close());

  test('its process is told to report its state', () => {
    const inert = path.join(path.dirname(it.directory), 'inert');
    expect(fs.readFileSync(path.join(inert, 'osc'), 'utf8')).toBe('on');
  });

  test('older clients still see it as read-only, and their text is refused', async () => {
    await it.start();
    expect(it.session.acceptsTypedChat).toBe(false);
    expect(sessionChatMode(it.session)).toBe('read_only');
    expect(sessionHasChatWriter(it.session)).toBe(false);
    await it.legacy('hello');
    expect(it.replies).toMatchObject([{ type: 'error', code: 'PROMPT_WAITING' }]);
    expect(await written(it)).toEqual([]);
  });

  test('the startup reports, and the trust dialog on the alternate screen, are no start', async () => {
    await it.print(`\x1b[?1049h\x1b[?25l${report('blocked:kind=auth')}`);
    expect(await it.send('hello')).toEqual(refused('starting'));
    await it.print(report('blocked:kind=permission'));
    expect(await it.send('hello')).toEqual(refused('starting'));
    await it.print(report('idle'));
    expect(await it.send('hello')).toEqual(refused('starting'));
    // Leaving the alternate screen does not make the report before it count.
    await it.print('\x1b[?1049l\x1b[?25h');
    expect(await it.send('hello')).toEqual(refused('starting'));
    expect(await written(it)).toEqual([]);
    await it.print(`\x1b[?25l${report('idle')}`);
    expect(await it.send('hello')).toEqual(refused('prompt_up')); // The cursor is hidden.
    await it.print('\x1b[?25h');
    expect(it.driver.readiness()).toBe('ready');
    expect(await written(it)).toEqual([]);
  });

  test('the order inside one read decides whether the idle report counts', async () => {
    await it.print(`\x1b[?1049h${report('idle')}\x1b[?1049l`);
    expect(await it.send('hello')).toEqual(refused('starting'));
    await it.print(`\x1b[?1049h\x1b[?1049l${report('idle')}`);
    expect(it.driver.readiness()).toBe('ready');
    expect(await written(it)).toEqual([]);
  });

  test('4. a turn is refused as busy, and its end makes agy ready', async () => {
    await it.start();
    await it.took('from the terminal');
    expect(await it.send('hello')).toEqual(refused('busy'));
    await it.ended();
    expect(it.driver.readiness()).toBe('ready');
    // A report of work without a hook counts as well.
    await it.print(report('working'));
    expect(await it.send('hello')).toEqual(refused('busy'));
    expect(await written(it)).toEqual([]);
  });

  test.each([
    ['PreInvocation', { invocationNum: 1 }],
    ['PostInvocation', {}],
    ['PostToolUse', { toolCall: { id: 'tool', name: 'run_command' } }],
    ['Stop', { continuationActive: true, executionNum: 1 }],
  ])('%s restores the work guard after root Stop', async (event, fields) => {
    await it.start();
    await it.took('from the terminal');
    await it.hook('Stop', { continuationActive: false });
    expect(it.driver.readiness()).toBe('ready');
    await it.hook(event, fields);
    expect(await it.send('hello')).toEqual(refused('busy'));
    expect(await written(it)).toEqual([]);
  });

  test('a local draft and Enter still guard a remote send after root Stop', async () => {
    await it.start();
    await it.took('previous turn');
    await it.hook('Stop', { continuationActive: false });
    expect(it.driver.readiness()).toBe('ready');
    await it.type('local message');
    expect(await it.send('hello')).toEqual(refused('tui_busy'));
    await it.type('\r');
    expect(await it.send('hello')).toEqual(refused('tui_busy'));
    await it.hook('PreInvocation', { invocationNum: 0, lastUserInput: 'local message' });
    expect(await it.send('hello')).toEqual(refused('busy'));
    expect(await written(it)).toEqual(['local message\r']);
  });

  test('a stale nonzero PreInvocation after OSC idle leaves the root Stop in effect', async () => {
    await it.start();
    await it.took('previous turn');
    await it.print(report('idle'));
    await it.hook('Stop', { continuationActive: false });
    await it.print(report('working'));
    await it.hook('PreInvocation', { invocationNum: 1, lastUserInput: 'previous turn' });
    expect(it.driver.turn?.()).toBe('idle');
    expect(it.driver.readiness()).toBe('ready');
  });

  test('a root permission decision restores the work guard after root Stop', async () => {
    const held = await fixtures.launch('agy', { extraArgs: ['--mode', 'default'] });
    await held.start();
    await held.took('previous turn');
    await held.hook('Stop', { continuationActive: false });
    expect(held.driver.readiness()).toBe('ready');

    const asking = held.hook('PreToolUse', {
      toolCall: { id: 'command', name: 'run_command', args: { CommandLine: 'ls' } },
    });
    await until(() => held.session.decisions.hasOpenHookPrompt(), 'the held permission');
    const [question] = held.registry.getSession(held.sessionId)?.currentQuestions.values() ?? [];
    const no = question?.options.find((option) => option.isNo);
    if (!question || !no) throw new Error('No held permission with a No option');
    expect(held.session.decisions.answerHeld(question.id, { kind: 'option', option: no })).toBe(
      'resolved',
    );
    await asking;
    expect(held.driver.readiness()).toBe('busy');
    expect(await written(held)).toEqual([]);
  });

  test('Clear still requires OSC rest after root Stop', async () => {
    await it.start();
    await it.took('previous turn');
    await it.hook('Stop', { continuationActive: false });
    expect(it.driver.readiness()).toBe('ready');
    await it.type('draft');
    expect(await it.composer.clear('clear-after-stop', it.driver.context() ?? {}, open())).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    expect(await written(it)).toEqual(['draft']);
  });

  test.each([
    [report('blocked:kind=permission'), 'prompt_up'],
    [report('error'), 'unavailable'],
    [report('clear'), 'unavailable'],
    [report('unrecognized'), 'unavailable'],
    ['\x1b[?25l', 'prompt_up'],
    ['\x1b[?1049h', 'starting'],
  ] as const)('retains the %j terminal guard after root Stop (%s)', async (output, code) => {
    await it.start();
    await it.took('from the terminal');
    await it.hook('Stop', { continuationActive: false });
    expect(it.driver.readiness()).toBe('ready');
    await it.print(output);
    expect(await it.send('hello')).toEqual(refused(code));
    if (code === 'unavailable') {
      await it.print(report('working'));
      expect(it.driver.readiness()).toBe('busy');
    }
    expect(await written(it)).toEqual([]);
  });

  test('a hidden cursor or a blocked report stops the text, and then the Enter', async () => {
    await it.start();
    for (const [on, off] of [
      ['\x1b[?25l', '\x1b[?25h'],
      [report('blocked:kind=permission'), report('idle')],
    ] as const) {
      await it.print(on);
      expect(await it.send('hello')).toEqual(refused('prompt_up'));
      await it.print(off);
      expect(it.driver.readiness()).toBe('ready');
    }
    expect(await written(it)).toEqual([]);

    let expected = '';
    for (const [on, off] of [
      ['\x1b[?25l', '\x1b[?25h'],
      [report('blocked:kind=permission'), report('idle')],
    ] as const) {
      it.beforeEnter(() => it.print(on));
      expect(await it.send('hello')).toEqual(uncertain('partial_input'));
      await it.print(off);
      await it.type('\x03');
      expected += `${paste('hello')}\x03`;
      expect(await written(it)).toEqual([expected]);
      expect(await it.send('next')).toEqual(refused('tui_busy'));
      await it.type('\r');
      await it.took('hello');
      await it.ended();
      expected += '\r';
    }
  });

  test('started needs the exact text: the first report can carry the message before', async () => {
    await it.start();
    const sent = it.send('second message');
    await until(() => it.bytes().endsWith('\r'), 'the Enter');
    await it.took('first message');
    expect(await sent).toEqual({ outcome: 'accepted', delivery: 'pty_submitted' });
  });

  test('an Escape ends the turn through the idle report', async () => {
    await it.start();
    await it.took('from the terminal');
    await it.type('\x1b');
    expect(await it.send('hello')).toEqual(refused('busy'));
    await it.print(report('idle'));
    expect(it.driver.readiness()).toBe('ready');
  });
});
