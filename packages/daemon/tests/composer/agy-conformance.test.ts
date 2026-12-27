import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  sessionChatMode,
  sessionHasChatWriter,
} from '../../src/cli/handlers/session-list-entries.ts';
import { conformance, written } from './conformance.ts';
import { Fixtures, type Launched, paste, refused, report, uncertain, until } from './fixture.ts';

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
