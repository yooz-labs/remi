import { afterEach, expect, test } from 'bun:test';
import { type ComposerClearRequest, generateId, now } from '@remi/shared';
import {
  type ComposerClient,
  connectDirect,
  connectRelay,
  newDevice,
} from '../helpers/composer-client.ts';
import {
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../helpers/composer-fixture.ts';
import { paste, report } from './fixture.ts';

let fixture: ComposerFixture | undefined;
afterEach(async () => {
  await fixture?.stop();
  fixture = undefined;
}, 30_000);

async function start(
  mode: 'direct' | 'relay',
  beforeClear?: ComposerFixtureOptions['beforeClear'],
) {
  const device = await newDevice();
  const machine = await startComposerFixture({
    mode,
    devices: [device.publicKeyRaw],
    harnesses: ['claude'],
    ...(beforeClear && { beforeClear }),
  });
  fixture = machine;
  const child = machine.child('claude');
  const client =
    mode === 'relay'
      ? await (await connectRelay(machine, device)).open(child)
      : await connectDirect(machine, child, { device });
  let seq = 0;
  return {
    child,
    client,
    machine,
    request: (): ComposerClearRequest => ({
      type: 'composer_clear_request',
      id: generateId(),
      timestamp: now(),
      sessionId: child.sessionId,
      seq: ++seq,
      binding: child.binding(),
    }),
  };
}

async function clear(client: ComposerClient, request: ComposerClearRequest) {
  await client.send(request);
  return client.reply(request.id, 'clear result');
}

for (const mode of ['direct', 'relay'] as const) {
  test(`clear terminal text, a partial paste and an image over ${mode}`, async () => {
    const { child, client, request } = await start(mode);
    expect(client.ack?.capabilities).toContain('composer_clear');
    const { launched } = child;
    const drafts = [
      () => launched.type('local draft'),
      () =>
        launched.pty.submitBracketedInput('partial paste', (phase, write) => {
          if (phase === 'enter') return false;
          write();
          return true;
        }),
      () => launched.pty.insertText(' @"image.png" ', () => true),
    ];
    for (const [index, draft] of drafts.entries()) {
      if (index > 0) await Bun.sleep(5_000);
      await launched.print(report('idle'));
      await draft();
      const refused = await client.submit(client.request('phone draft'));
      expect(refused).toMatchObject({ outcome: 'refused', code: 'tui_busy' });
      const before = await child.written();
      const pending = request();
      await client.send(pending);
      await client.send(pending);
      expect(await client.reply(pending.id, 'the original clear')).toMatchObject({
        type: 'composer_clear_result',
        outcome: 'cleared',
      });
      expect(await child.written()).toBe(`${before}\x03`);
      expect(launched.pty.input.mayWrite('exit')).toBe(true);
      const submit = client.submit(client.request('phone draft'));
      await client.until(
        () => launched.bytes().endsWith(`${paste('phone draft')}\r`),
        'new message',
      );
      await launched.took('phone draft');
      expect(await submit).toMatchObject({ outcome: 'accepted', delivery: 'started' });
      await launched.ended();
    }
  }, 45_000);
}

test('the clear checks the prompt, last Ctrl-C, rest and the observation window', async () => {
  const { client, child, request } = await start('direct');
  const { launched } = child;
  await launched.type('draft before any agent report');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.print(report('done:id=subagent'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.type('\x15');
  await launched.print(report('idle'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'not_needed' });
  await launched.type('\x03draft');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'too_soon' });
  await launched.prompt();
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'prompt_up' });
  await launched.promptClosed();
  await Bun.sleep(5_000);
  await launched.print(report('working'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.print(report('idle'));
  const before = await child.written();
  expect(before).toBe('draft before any agent report\x15\x03draft');
  const pending = clear(client, request());
  await client.until(() => launched.bytes() === `${before}\x03`, 'the clear byte');
  await launched.type('new local draft');
  expect(await pending).toMatchObject({ outcome: 'uncertain' });
  expect(launched.pty.input.mayWrite('message')).toBe(false);
}, 30_000);

for (const change of ['revoke', 'binding', 'detach', 'child loss'] as const) {
  test(`${change} before the write leaves the terminal alone`, async () => {
    let arrived = false;
    const resume = Promise.withResolvers<void>();
    const { child, client, machine, request } = await start(
      change === 'child loss' ? 'relay' : 'direct',
      async () => {
        arrived = true;
        await resume.promise;
      },
    );
    await child.launched.print(report('idle'));
    await child.launched.type('draft');
    const pending = request();
    await client.send(pending);
    try {
      await client.until(() => arrived, 'clear admission');
      const [connection] = child.adapter.directConnections();
      if (!connection) throw new Error('No connection at admission');
      if (change === 'revoke') machine.revoke();
      if (change === 'binding') child.bindings.update(child.sessionId, generateId());
      if (change === 'detach') child.launched.registry.detachConnection(connection.id);
      if (change === 'child loss') await child.command('close-child');
    } finally {
      resume.resolve();
    }
    if (change === 'child loss') await client.until(() => client.closed, 'retired relay channel');
    else
      expect(await client.reply(pending.id, change)).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
    expect(await child.written()).toBe('draft');
  }, 30_000);
}
