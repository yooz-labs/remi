/**
 * The composer service over real sockets (ADR 0053): what one request writes, who hears about it, and
 * what a lost grant, attachment, binding or connection leaves. The programs are inert.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { ComposerSubmitRequest, UnlockedIdentity } from '@remi/shared';
import { paste, report, turn } from '../../composer/fixture.ts';
import {
  type ComposerClient,
  JPEG,
  PNG,
  connectDirect,
  connectRelay,
  newDevice,
} from '../../helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerHarness,
  type ComposerMode,
  startComposerFixture,
} from '../../helpers/composer-fixture.ts';

const TIMEOUT = 30_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
}, TIMEOUT);

async function start(
  mode: ComposerMode,
  harness: ComposerHarness,
  more: { devices?: number } = {},
) {
  const devices: UnlockedIdentity[] = [];
  for (let i = 0; i < (more.devices ?? 1); i++) devices.push(await newDevice());
  const running = await startComposerFixture({
    mode,
    harnesses: [harness],
    devices: devices.map(({ publicKeyRaw }) => publicKeyRaw),
  });
  fixture = running;
  const child = running.child(harness);
  const connect = async (device = devices[0]): Promise<ComposerClient> => {
    if (!device) throw new Error('No device');
    if (mode === 'relay') return (await connectRelay(running, device)).open(child);
    return connectDirect(running, child, { ...(mode !== 'no-auth' && { device }) });
  };
  return { running, child, devices, connect, client: await connect() };
}

/** What reached the harness: its terminal's bytes, or for Codex its turn requests. */
async function written(child: ComposerChild): Promise<string[]> {
  const bytes = await child.written();
  if (child.harness !== 'codex') return bytes === '' ? [] : [bytes];
  expect(bytes).toBe('');
  return child.turns().map(({ method, input }) => `${method} ${JSON.stringify(input)}`);
}

/** Submits and lets the program report the message, as a real one does. */
async function deliver(client: ComposerClient, request: ComposerSubmitRequest) {
  const { child } = client;
  const before = child.launched.bytes().length;
  const result = client.submit(request);
  if (child.harness !== 'codex') {
    await client.until(() => child.launched.bytes().slice(before).endsWith('\r'), 'the Enter');
    await child.launched.took(request.content);
  }
  return result;
}

const outcome = (code: string) =>
  ['delivery_unknown', 'partial_input', 'receipt_expired'].includes(code)
    ? { outcome: 'uncertain', code }
    : { outcome: 'refused', code };

describe('1. one message and one result', () => {
  for (const mode of ['direct', 'no-auth', 'relay'] as const)
    for (const harness of ['claude', 'codex', 'agy'] as const)
      test(
        `${harness} over ${mode}`,
        async () => {
          const { child, client } = await start(mode, harness);
          expect(client.ack?.capabilities).toContain('unified_composer');
          expect(client.ack?.composer).toEqual({
            input: true,
            attachments: harness !== 'agy' && mode !== 'no-auth',
          });
          // Older clients still read what 0.9.7 said about agy.
          expect(client.ack?.acceptsTypedChat).toBe(harness !== 'agy');
          const request = client.request('one\ntwo');
          expect(await deliver(client, request)).toMatchObject({
            outcome: 'accepted',
            delivery: 'started',
          });
          expect(await written(child)).toEqual([
            harness === 'codex' ? turn('turn/start', 'one\ntwo') : `${paste('one\ntwo')}\r`,
          ]);
          // agy has no conversation id before its first message, and has one now.
          expect(client.results(request)).toHaveLength(1);
        },
        TIMEOUT,
      );
});

describe('what the session is doing', () => {
  test(
    'Claude takes a message into its running turn, and none while a prompt is up',
    async () => {
      const { child, client } = await start('direct', 'claude');
      await child.command('busy');
      expect(await client.submit(client.request('more'))).toMatchObject({
        outcome: 'accepted',
        delivery: 'pty_submitted',
      });
      await child.launched.print(report('blocked:kind=permission'));
      expect(await client.submit(client.request('no'))).toMatchObject(outcome('prompt_up'));
      await child.launched.print(report('working'));
      await child.command('hold');
      expect(await client.submit(client.request('no'))).toMatchObject(outcome('prompt_up'));
      expect(await written(child)).toEqual([`${paste('more')}\r`]);
    },
    TIMEOUT,
  );

  test(
    'agy takes one only while it waits, and the first gives it its conversation id',
    async () => {
      const { child, client } = await start('direct', 'agy');
      await child.command('busy');
      const unbound = client.request('while busy');
      expect(unbound.binding).toEqual({ harness: 'agy', harnessSessionId: null });
      // The turn that a person started bound the conversation, so null is an old binding.
      expect(await client.submit(unbound)).toMatchObject(outcome('binding_changed'));
      const bound = { binding: child.binding() };
      expect(bound.binding.harnessSessionId).not.toBeNull();
      expect(await client.submit(client.request('while busy', bound))).toMatchObject(
        outcome('busy'),
      );
      await child.command('idle');
      expect(await deliver(client, client.request('now', bound))).toMatchObject({
        delivery: 'started',
      });
      expect(await written(child)).toEqual([`${paste('now')}\r`]);
    },
    TIMEOUT,
  );

  test(
    '12. text that starts with ! is a shell command for Claude and text for Codex',
    async () => {
      const claude = await start('direct', 'claude');
      expect(await claude.client.submit(claude.client.request(' !ls'))).toMatchObject(
        outcome('shell_text'),
      );
      expect(await written(claude.child)).toEqual([]);
      await fixture?.stop();
      const codex = await start('direct', 'codex');
      expect(await codex.client.submit(codex.client.request(' !ls'))).toMatchObject({
        outcome: 'accepted',
      });
      expect(await written(codex.child)).toEqual([turn('turn/start', ' !ls')]);
    },
    TIMEOUT,
  );

  test(
    'another harness or another conversation in the binding is refused',
    async () => {
      const { client, child } = await start('direct', 'claude');
      const { harnessSessionId } = child.binding();
      for (const binding of [
        { harness: 'codex', harnessSessionId },
        { harness: 'claude', harnessSessionId: null },
        { harness: 'claude', harnessSessionId: `${harnessSessionId}x` },
      ])
        expect(await client.submit(client.request('no', { binding }))).toMatchObject(
          outcome('binding_changed'),
        );
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'requests sent together keep their order, and only the first one runs',
    async () => {
      const { child, client } = await start('direct', 'codex');
      const requests = ['one', 'two', 'three'].map((text) => client.request(text));
      const results = await Promise.all(requests.map((request) => client.submit(request)));
      expect(results).toMatchObject([{ outcome: 'accepted' }, outcome('busy'), outcome('busy')]);
      expect(await client.submit(client.request('five', { seq: 5 }))).toMatchObject(
        outcome('sequence'),
      );
      expect(await written(child)).toEqual([turn('turn/start', 'one')]);
    },
    TIMEOUT,
  );
});

describe('3. authority that is gone before the paste writes nothing', () => {
  const changes = {
    grant: ({ running }: { running: ComposerFixture }) => running.revoke(),
    attachment: ({ child, id }: { child: ComposerChild; id: string }) =>
      child.launched.registry.detachConnection(id),
    binding: ({ child }: { child: ComposerChild }) =>
      child.harness === 'codex'
        ? child.bindings.updateHarnessIdentity(child.sessionId, 'codex', 'another-thread')
        : child.bindings.update(child.sessionId, crypto.randomUUID()),
  };
  for (const [what, change] of Object.entries(changes))
    test(
      `${what}, for Codex in the read before its request`,
      async () => {
        const { running, child, client } = await start('direct', 'codex');
        const [connection] = child.adapter.directConnections();
        child.launched.beforeEnter(() => change({ running, child, id: connection?.id ?? '' }));
        expect(await client.submit(client.request('no'))).toMatchObject(outcome('unavailable'));
        expect(await written(child)).toEqual([]);
      },
      TIMEOUT,
    );

  for (const mode of ['direct', 'no-auth', 'relay'] as const)
    for (const [what, change] of Object.entries(changes)) {
      if (mode === 'no-auth' && what === 'grant') continue;
      test(
        `${what} over ${mode}, for Claude while another message goes first`,
        async () => {
          const { running, child, devices, connect, client } = await start(mode, 'claude', {
            devices: 2,
          });
          const [connection] = child.adapter.directConnections();
          const first = await connect(devices[1]);
          const waiting = client.request('waiting');
          child.launched.beforeEnter(async () => {
            const seen = child.requests.composer;
            void client.send(waiting);
            await client.until(() => child.requests.composer > seen, 'the second request');
            await Bun.sleep(50);
            change({ running, child, id: connection?.id ?? '' });
          });
          await first.submit(first.request('first'));
          await client.until(
            () => child.results.some(({ requestId }) => requestId === waiting.id),
            'its result',
          );
          expect(child.results.find(({ requestId }) => requestId === waiting.id)).toMatchObject(
            outcome('unavailable'),
          );
          expect((await written(child)).join('')).not.toContain('waiting');
        },
        TIMEOUT,
      );
    }
});

describe('4. a grant that ends between the paste and the Enter', () => {
  for (const mode of ['direct', 'relay'] as const)
    for (const again of [false, true])
      test(
        `over ${mode}${again ? ', and is given again' : ''}`,
        async () => {
          const { running, child, client } = await start(mode, 'claude');
          let changed = false;
          child.launched.beforeEnter(async () => {
            running.revoke();
            if (again) await running.regrant();
            changed = true;
          });
          const request = client.request('half');
          void client.send(request);
          await client.until(() => child.results[0], 'the result');
          expect(changed).toBe(true);
          expect(child.results).toHaveLength(1);
          expect(child.results[0]).toMatchObject(outcome('partial_input'));
          expect(child.results[0]).not.toHaveProperty('turnId');
          expect(await written(child)).toEqual([paste('half')]);
        },
        TIMEOUT,
      );

  test(
    'an accepted message is not confirmed to a sender whose grant ended',
    async () => {
      const { running, child, client } = await start('direct', 'claude');
      const request = client.request('hello');
      const result = client.submit(request);
      await client.until(() => child.launched.bytes().endsWith('\r'), 'the Enter');
      running.revoke();
      await child.launched.took('hello');
      expect(await result).toMatchObject(outcome('delivery_unknown'));
      expect(client.results(request)).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    'a turn id never reaches a sender whose grant ended',
    async () => {
      const { running, child, client } = await start('direct', 'codex');
      child.launched.server?.onRequest('turn/start', () => {
        running.revoke();
        return { turn: { id: '019e0000-0000-7000-8000-0000000000bb' } };
      });
      const result = await client.submit(client.request('hello'));
      expect(result).toMatchObject(outcome('delivery_unknown'));
      expect(result).not.toHaveProperty('turnId');
      expect(await written(child)).toHaveLength(1);
    },
    TIMEOUT,
  );
});

/** A running turn and a message that waits for its end. */
async function queue(mode: ComposerMode) {
  const started = await start(mode, 'opencode');
  const { child, client } = started;
  await child.command('busy');
  const request = client.request('later');
  expect(await client.submit(request)).toMatchObject({ outcome: 'accepted', delivery: 'queued' });
  return { ...started, request };
}

describe('5 and 6. receipts', () => {
  test(
    'a queued send is settled once, and a duplicate gets the receipt it has at that time',
    async () => {
      const { child, client, request } = await queue('direct');
      expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
      expect(await client.submit({ ...request, content: 'other' })).toMatchObject({
        outcome: 'uncertain',
        code: 'conflict',
      });
      expect(await client.submit(client.request('new', { id: request.id }))).toMatchObject(
        outcome('conflict'),
      );
      // Forty newer receipts do not push it out.
      const binding = { harness: 'other', harnessSessionId: null };
      for (let i = 0; i < 40; i++)
        expect(await client.submit(client.request('x', { binding }))).toMatchObject(
          outcome('binding_changed'),
        );
      expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
      expect(await written(child)).toEqual([]);

      const before = client.results(request).length;
      await child.command('idle');
      await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued message');
      await child.launched.took('later');
      expect(await client.result(request, before)).toMatchObject({ delivery: 'started' });
      await Bun.sleep(300);
      expect(client.results(request)).toHaveLength(before + 1);
      expect(await client.submit(request)).toMatchObject({ delivery: 'started' });

      for (let i = 0; i < 40; i++) await client.submit(client.request('x', { binding }));
      expect(await client.submit(request)).toMatchObject(outcome('receipt_expired'));
      expect(await written(child)).toEqual([`${paste('later')}\r`]);
    },
    TIMEOUT,
  );

  test(
    'a queued send that can never go out is settled with zero bytes',
    async () => {
      const { child, client, request } = await queue('no-auth');
      await child.launched.hook('SessionStart', { source: 'clear' });
      expect(await client.result(request, 1)).toMatchObject({ outcome: 'refused' });
      await child.command('idle');
      await Bun.sleep(300);
      expect(client.results(request)).toHaveLength(2);
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe('7. the connection closes while a message waits', () => {
  for (const mode of ['relay', 'no-auth'] as const)
    test(
      `over ${mode} it is dropped`,
      async () => {
        const { child, client } = await queue(mode);
        client.close();
        await client.until(() => child.adapter.connectionCount === 0, 'the child socket to close');
        await child.command('idle');
        await Bun.sleep(400);
        expect(await written(child)).toEqual([]);
        expect(child.results).toHaveLength(1);
      },
      TIMEOUT,
    );

  test(
    'over signed Direct it is written once, and nobody gets a result',
    async () => {
      const { child, client, connect } = await queue('direct');
      client.close();
      await client.until(() => child.adapter.connectionCount === 0, 'the socket to close');
      const other = await connect();
      await child.command('idle');
      await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued message');
      await child.launched.took('later');
      await child.command('idle');
      await Bun.sleep(400);
      expect(await written(child)).toEqual([`${paste('later')}\r`]);
      expect(child.results).toHaveLength(1);
      expect(other.received.some(({ type }) => type === 'composer_submit_result')).toBe(false);
    },
    TIMEOUT,
  );

  const ends: Record<string, (it: { running: ComposerFixture; child: ComposerChild }) => unknown> =
    {
      'a revocation': ({ running }) => running.revoke(),
      'a new grant': async ({ running }) => {
        running.revoke();
        await running.regrant();
      },
      'a new conversation': ({ child }) => child.launched.hook('SessionStart', { source: 'clear' }),
      'the end of the service': ({ child }) => child.service.close(),
    };
  for (const [what, change] of Object.entries(ends))
    test(
      `${what} drops it`,
      async () => {
        const { running, child, client } = await queue('direct');
        client.close();
        await client.until(() => child.adapter.connectionCount === 0, 'the socket to close');
        await change({ running, child });
        await child.command('idle');
        await Bun.sleep(400);
        expect(await written(child)).toEqual([]);
      },
      TIMEOUT,
    );

  test(
    'a detach before the close drops it too',
    async () => {
      const { child, client } = await queue('direct');
      const [connection] = child.adapter.directConnections();
      const id = connection?.id ?? '';
      await client.send({
        type: 'detach_session',
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: child.sessionId,
      });
      await client.until(
        () => child.launched.registry.getAttachmentToken(id) === undefined,
        'the detach',
      );
      client.close();
      await client.until(() => child.adapter.connectionCount === 0, 'the socket to close');
      await child.command('idle');
      await Bun.sleep(400);
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );
});

test(
  '8. an old request id is refused after a reconnect, queued or settled',
  async () => {
    const { child, client, connect, request } = await queue('direct');
    client.close();
    await client.until(() => child.adapter.connectionCount === 0, 'the socket to close');
    const again = await connect();
    expect(await again.submit(again.request('later', { id: request.id }))).toMatchObject(
      outcome('conflict'),
    );
    await child.command('idle');
    await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued message');
    await child.launched.took('later');
    await child.command('idle');
    expect(await again.submit(again.request('later', { id: request.id }))).toMatchObject(
      outcome('conflict'),
    );
    expect(await written(child)).toEqual([`${paste('later')}\r`]);
  },
  TIMEOUT,
);

describe('9 and 11. images', () => {
  for (const mode of ['direct', 'relay'] as const) {
    test(
      `Claude gets each image once over ${mode}`,
      async () => {
        const { child, client } = await start(mode, 'claude');
        const staged = [await client.upload(PNG), await client.upload(JPEG)];
        const attachments = staged.map(({ artifactId }) => artifactId);
        const request = client.request('look', { attachments });
        expect(await client.submit(request)).toMatchObject({ outcome: 'accepted' });
        const bytes = (await written(child)).join('');
        const files = [...bytes.matchAll(/ @"([^"]+)" /g)].map(([, file]) => file ?? '');
        expect(bytes).toBe(`${paste(`look @"${files[0]}"  @"${files[1]}" `)}\r`);
        expect(await Promise.all(files.map((file) => Bun.file(file).bytes()))).toEqual([
          new Uint8Array(PNG),
          new Uint8Array(JPEG),
        ]);
        await child.command('idle');
        expect(await client.submit(client.request('again', { attachments }))).toMatchObject(
          outcome('attachment_unavailable'),
        );
        expect((await written(child)).join('')).toBe(bytes);
      },
      TIMEOUT,
    );

    test(
      `Codex gets one localImage item over ${mode}, also without text and into a turn`,
      async () => {
        const { child, client } = await start(mode, 'codex');
        const { artifactId } = await client.upload(PNG);
        const attachments = [artifactId];
        expect(await client.submit(client.request('', { attachments }))).toMatchObject({
          outcome: 'accepted',
          delivery: 'started',
        });
        await child.command('busy');
        const second = await client.upload(JPEG);
        expect(
          await client.submit(client.request('and', { attachments: [second.artifactId] })),
        ).toMatchObject({ delivery: 'steered' });
        const file = expect.stringMatching(/^\/.*\.(png|jpg)$/);
        expect(child.turns()).toEqual([
          { method: 'turn/start', input: [{ type: 'localImage', path: file }] },
          {
            method: 'turn/steer',
            input: [
              { type: 'text', text: 'and' },
              { type: 'localImage', path: file },
            ],
          },
        ]);
        expect(await client.submit(client.request('no', { attachments }))).toMatchObject(
          outcome('attachment_unavailable'),
        );
        expect(child.turns()).toHaveLength(2);
      },
      TIMEOUT,
    );
  }

  test(
    'agy takes none, and nothing is taken without authentication',
    async () => {
      const attachments = ['AAAAAAAAAAAAAAAAAAAAAA'];
      const agy = await start('direct', 'agy');
      expect(await agy.client.submit(agy.client.request('x', { attachments }))).toMatchObject(
        outcome('unsupported'),
      );
      expect(await written(agy.child)).toEqual([]);
      await fixture?.stop();
      const open = await start('no-auth', 'claude');
      expect(await open.client.submit(open.client.request('x', { attachments }))).toMatchObject(
        outcome('attachment_unavailable'),
      );
      expect(await written(open.child)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'a refused message gives its images back',
    async () => {
      const { child, client } = await start('direct', 'claude');
      const { artifactId } = await client.upload(PNG);
      const attachments = [artifactId];
      await child.command('hold');
      expect(await client.submit(client.request('one', { attachments }))).toMatchObject(
        outcome('prompt_up'),
      );
      await child.command('release');
      expect(await client.submit(client.request('two', { attachments }))).toMatchObject({
        outcome: 'accepted',
      });
      // One message with an image that is gone takes none of the others.
      const kept = await client.upload(JPEG);
      await child.launched.took('two');
      const mixed = [kept.artifactId, artifactId];
      expect(await client.submit(client.request('three', { attachments: mixed }))).toMatchObject(
        outcome('attachment_unavailable'),
      );
      expect(
        await client.submit(client.request('four', { attachments: [kept.artifactId] })),
      ).toMatchObject({ outcome: 'accepted' });
    },
    TIMEOUT,
  );

  test(
    'the relay lists no older image capability and refuses an insertion',
    async () => {
      const { child, client } = await start('relay', 'claude');
      const { artifactId } = await client.upload(PNG);
      for (const name of ['image_staging', 'image_insertion', 'native_image_ingress'])
        expect(client.ack?.capabilities).not.toContain(name);
      const id = crypto.randomUUID();
      await client.send({
        type: 'image_insert_request',
        id,
        timestamp: new Date().toISOString(),
        sessionId: child.sessionId,
        binding: { harness: 'claude', harnessSessionId: child.binding().harnessSessionId ?? '' },
        artifactId,
      });
      expect(await client.reply(id, 'the refusal')).toMatchObject({
        type: 'image_insert_result',
        ...outcome('unavailable'),
      });
      expect(await written(child)).toEqual([]);
      // That refusal took nothing from the composer.
      expect(await client.submit(client.request('x', { attachments: [artifactId] }))).toMatchObject(
        { outcome: 'accepted' },
      );
    },
    TIMEOUT,
  );
});
