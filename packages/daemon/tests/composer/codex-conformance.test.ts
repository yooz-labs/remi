import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateId } from '@remi/shared';
import { conformance, written } from './conformance.ts';
import { Fixtures, type Launched, open, refused, turn } from './fixture.ts';

conformance('codex');

describe('codex: its own cases', () => {
  let fixtures: Fixtures;
  let it: Launched;
  beforeEach(async () => {
    fixtures = new Fixtures();
    it = await fixtures.launch('codex');
    await it.start();
  });
  afterEach(() => fixtures.close());

  test('4. a send during a turn steers it, also with a queue turned on', async () => {
    await it.took('');
    expect(await it.send('more')).toMatchObject({ outcome: 'accepted', delivery: 'steered' });
    const queueing = it.composerWith({ queueWhenBusy: true });
    const context = it.driver.context() ?? {};
    const conversationId = it.bindings.getIdentity(it.sessionId)?.harnessSessionId ?? '';
    const sent = queueing.send({
      id: generateId(),
      text: 'and more',
      context,
      conversationId,
      admission: open(),
    });
    expect(await sent).toMatchObject({ delivery: 'steered' });
    expect(await written(it)).toEqual([turn('turn/steer', 'more'), turn('turn/steer', 'and more')]);
  });

  test('a second send while one is on its way is refused at once, as before', async () => {
    const [first, second] = await Promise.all([it.send('one'), it.send('two')]);
    expect(first).toMatchObject({ outcome: 'accepted', delivery: 'started' });
    expect(second).toEqual(refused('busy'));
    expect(await written(it)).toEqual([turn('turn/start', 'one')]);
  });

  test('a thread other than the live one is refused, with no request at all', async () => {
    const before = it.server?.received.length;
    const other = generateId();
    expect(await it.send('hello', open(), { conversationId: other })).toEqual(
      refused('binding_changed'),
    );
    const context = it.driver.context() ?? {};
    // Without a thread the live one is not assumed.
    const sent = it.composer.send({ id: generateId(), text: 'x', context, admission: open() });
    expect(await sent).toEqual(refused('unavailable'));
    expect(await written(it)).toEqual([]);
    expect(it.server?.received.length).toBe(before);
  });
});
