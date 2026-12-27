/**
 * The composer service over real sockets (ADR 0053): what one request writes, who hears about it, and
 * what a lost grant, attachment, binding or connection leaves. The programs are inert.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { ComposerSubmitRequest, ComposerSubmitResult, UnlockedIdentity } from '@remi/shared';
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
  more: { devices?: number; hasInbox?: boolean } = {},
) {
  const devices: UnlockedIdentity[] = [];
  for (let i = 0; i < (more.devices ?? 1); i++) devices.push(await newDevice());
  const running = await startComposerFixture({
    mode,
    harnesses: [harness],
    devices: devices.map(({ publicKeyRaw }) => publicKeyRaw),
    hasInbox: more.hasInbox,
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

/** Takes the devices' grant lock, as another process of this machine would, and gives its release. */
function holdGrantLock({ state }: ComposerFixture): () => void {
  const file = join(state, 'authorized_keys.json.lock');
  const owner = { version: 1, ownerId: crypto.randomUUID(), pid: process.pid, host: hostname() };
  writeFileSync(file, JSON.stringify({ ...owner, acquiredAt: Date.now() }), {
    flag: 'wx',
    mode: 0o600,
  });
  return () => rmSync(file);
}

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
  for (const harness of ['claude', 'agy'] as const) {
    test(
      `${harness} queues text by default and submits it once the turn ends`,
      async () => {
        const { child, client } = await start('direct', harness);
        await child.command('busy');
        const request = client.request('next turn', { binding: child.binding() });
        expect(await client.submit(request)).toMatchObject({
          outcome: 'accepted',
          delivery: 'queued',
        });
        expect(await written(child)).toEqual([]);
        await child.command('idle');
        await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued Enter');
        await child.launched.took(request.content);
        expect(await client.result(request, 1)).toMatchObject({
          outcome: 'accepted',
          delivery: 'started',
        });
        expect(await written(child)).toEqual([`${paste('next turn')}\r`]);
        expect(client.results(request)).toHaveLength(2);
      },
      TIMEOUT,
    );
  }

  test(
    'a delegated Claude worker refuses with busy during a turn',
    async () => {
      const { child, client } = await start('direct', 'claude', { hasInbox: true });
      await child.command('busy');
      expect(await client.submit(client.request('later'))).toMatchObject(outcome('busy'));
      await child.command('idle');
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'Codex steers its running turn through the default composer',
    async () => {
      const { child, client } = await start('direct', 'codex');
      await child.command('busy');
      const request = client.request('more');
      expect(await client.submit(request)).toMatchObject({
        outcome: 'accepted',
        delivery: 'steered',
      });
      expect(await written(child)).toEqual([turn('turn/steer', 'more')]);
      expect(client.results(request)).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    'Claude refuses while a prompt is up',
    async () => {
      const { child, client } = await start('direct', 'claude');
      await child.command('busy');
      await child.launched.print(report('blocked:kind=permission'));
      expect(await client.submit(client.request('no'))).toMatchObject(outcome('prompt_up'));
      await child.launched.print(report('working'));
      await child.command('hold');
      expect(await client.submit(client.request('no'))).toMatchObject(outcome('prompt_up'));
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'agy refuses a stale unbound send once the first turn gives it a conversation id',
    async () => {
      const { child, client } = await start('direct', 'agy');
      await child.command('busy');
      const unbound = client.request('while busy');
      expect(unbound.binding).toEqual({ harness: 'agy', harnessSessionId: null });
      // The turn that a person started bound the conversation, so null is an old binding.
      expect(await client.submit(unbound)).toMatchObject(outcome('binding_changed'));
      const bound = { binding: child.binding() };
      expect(bound.binding.harnessSessionId).not.toBeNull();
      await child.command('idle');
      expect(await deliver(client, client.request('now', bound))).toMatchObject({
        delivery: 'started',
      });
      expect(await written(child)).toEqual([`${paste('now')}\r`]);
    },
    TIMEOUT,
  );

  test(
    'Claude submits images on the existing path instead of queueing them',
    async () => {
      const { child, client } = await start('direct', 'claude');
      const { artifactId } = await client.upload(PNG);
      await child.command('busy');
      const request = client.request('look', { attachments: [artifactId] });
      expect(await client.submit(request)).toMatchObject({
        outcome: 'accepted',
        delivery: 'pty_submitted',
      });
      expect(await child.written()).toContain('.png');
      expect(client.results(request)).toHaveLength(1);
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
          if (mode === 'direct') {
            // The socket stays open, and the device reads only that much.
            const result = await client.result(request, 0);
            expect(result).toMatchObject(outcome('partial_input'));
            expect(result).not.toHaveProperty('turnId');
            expect(client.closed).toBe(false);
          } else {
            // The hub ends the channel, and the session's result stays behind it.
            await client.until(() => client.closed, 'the channel to end');
            expect(client.received.some(({ type }) => type === 'composer_submit_result')).toBe(
              false,
            );
          }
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
        // The turn still runs: the close itself ends the wait, and no later check of a write does.
        await client.until(() => child.settled.length > 0, 'the cancellation');
        expect(child.settled).toEqual([{ outcome: 'refused', code: 'unavailable' }]);
        expect(child.adapter.connectionCount).toBe(0);
        await child.command('idle');
        await Bun.sleep(400);
        expect(await written(child)).toEqual([]);
        expect(child.results).toHaveLength(1);
      },
      TIMEOUT,
    );

  test(
    'over signed Direct one with an image is dropped at once as well',
    async () => {
      const { child, client } = await start('direct', 'opencode');
      const { artifactId } = await client.upload(PNG);
      await child.command('busy');
      const request = client.request('look', { attachments: [artifactId] });
      expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
      client.close();
      await client.until(() => child.settled.length > 0, 'the cancellation');
      expect(child.settled).toEqual([{ outcome: 'refused', code: 'unavailable' }]);
      await child.command('idle');
      await Bun.sleep(400);
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'over signed Direct it is written once, and nobody gets a result',
    async () => {
      const { child, client, connect } = await queue('direct');
      client.close();
      await client.until(() => child.adapter.connectionCount === 0, 'the socket to close');
      expect(child.settled).toEqual([]);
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

  for (const revoked of [false, true])
    test(
      `also when it closes before the device could hear that it waits${revoked ? ', unless the grant ends' : ''}`,
      async () => {
        const { running, child, client } = await start('direct', 'opencode');
        await child.command('busy');
        const [connection] = child.adapter.directConnections();
        let release = () => {};
        child.onceWaiting(() => {
          // Another process has the lock, so the first result has to wait, and then the socket closes.
          release = holdGrantLock(running);
          setTimeout(() => child.adapter.closeConnection(connection?.id ?? '', 'fixture'), 0);
        });
        void client.send(client.request('later'));
        await client.until(() => client.closed, 'the socket to close');
        await Bun.sleep(300);
        release();
        // Nobody was told anything, and the message still waits.
        expect(child.results).toEqual([]);
        expect(child.settled).toEqual([]);
        if (revoked) running.revoke();
        await child.command('idle');
        if (revoked) {
          await client.until(() => child.settled.length > 0, 'the refusal');
          expect(child.settled).toMatchObject([{ outcome: 'refused' }]);
          expect(await written(child)).toEqual([]);
          return;
        }
        await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued message');
        await child.launched.took('later');
        await client.until(() => child.settled.length > 0, 'the outcome');
        expect(child.settled).toMatchObject([{ outcome: 'accepted' }]);
        expect(await written(child)).toEqual([`${paste('later')}\r`]);
        expect(child.results).toEqual([]);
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
      await client.until(() => child.settled.length > 0, 'the cancellation');
      expect(child.settled).toEqual([{ outcome: 'refused', code: 'unavailable' }]);
      await child.command('idle');
      await Bun.sleep(400);
      expect(await written(child)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe('requests that wait for the grant lock', () => {
  /** A hundred at once from one connection, while another process has the lock. */
  async function flood() {
    const it = await start('direct', 'claude');
    const { running, child, client } = it;
    const id = child.adapter.directConnections()[0]?.id ?? '';
    const { trust } = running;
    const tries = { count: 0 };
    const ask = trust.withAuthorizationEpochNonblocking.bind(trust);
    trust.withAuthorizationEpochNonblocking = (...args) => {
      tries.count += 1;
      return ask(...args);
    };
    const release = holdGrantLock(running);
    const answers: ComposerSubmitResult[] = [];
    const requests = Array.from({ length: 100 }, (_, at) => client.request(`text ${at}`));
    const from = performance.now();
    const all = Promise.all(
      requests.map((request) =>
        child.service.handle(id, request, (result) => answers.push(result)),
      ),
    );
    return { ...it, id, tries, release, answers, all, from };
  }

  test(
    'are 32 at most for one connection, and wait together',
    async () => {
      const { child, connect, release, answers, all, from } = await flood();
      // The others are refused at once and in the same step, so nothing of them is kept.
      expect(answers.map(({ seq }) => seq)).toEqual(Array.from({ length: 68 }, (_, at) => at + 33));
      for (const answer of answers) expect(answer).toMatchObject(outcome('unavailable'));
      await all;
      // One wait of 250 ms for each would be eight seconds.
      expect(performance.now() - from).toBeLessThan(4000);
      expect(answers).toHaveLength(100);
      release();
      expect(await written(child)).toEqual([]);
      const again = await connect();
      expect(await again.submit(again.request('/model'))).toMatchObject({ outcome: 'accepted' });
    },
    TIMEOUT,
  );

  /** Hands requests to the service in one step, as frames that arrive together. */
  function crowd({ child }: Awaited<ReturnType<typeof start>>) {
    const id = child.adapter.directConnections()[0]?.id ?? '';
    const ask = (request: ComposerSubmitRequest) => {
      const answers: ComposerSubmitResult[] = [];
      const done = child.service.handle(id, request, (result) => answers.push(result));
      return { answers, done };
    };
    /** Over the limit there is one answer, in the same step. */
    const over = (request: ComposerSubmitRequest) => {
      const { answers } = ask(request);
      expect(answers).toHaveLength(1);
      return answers[0];
    };
    return { ask, over };
  }

  test(
    'are not refused for the limit while the first of their sequence can still write',
    async () => {
      const it = await start('direct', 'codex');
      const { ask, over } = crowd(it);
      const { child, client, running } = it;
      const first = client.request('first');
      const release = holdGrantLock(running);
      const kept = Array.from({ length: 32 }, () => ask(first));
      // Nothing has its sequence yet: the first of them waits for the lock.
      expect(over(first)).toMatchObject({ ...outcome('delivery_unknown'), requestId: first.id });
      expect(over({ ...first, content: 'other' })).toMatchObject(outcome('delivery_unknown'));
      expect(over(client.request('fresh'))).toMatchObject(outcome('unavailable'));
      for (const { answers } of kept) expect(answers).toEqual([]);
      release();
      await Promise.all(kept.map(({ done }) => done));
      for (const { answers } of kept) expect(answers).toMatchObject([{ outcome: 'accepted' }]);
      expect(await written(child)).toEqual([turn('turn/start', 'first')]);
    },
    TIMEOUT,
  );

  test(
    'get the receipt over the limit once their sequence is settled',
    async () => {
      const it = await start('direct', 'codex');
      const { ask, over } = crowd(it);
      const { child, client, running } = it;
      const settled = client.request('settled');
      const receipt = await client.submit(settled);
      expect(receipt).toMatchObject({ outcome: 'accepted' });
      const wrong = client.request('x', { binding: { harness: 'other', harnessSessionId: null } });
      expect(await client.submit(wrong)).toMatchObject(outcome('binding_changed'));

      // Their captures run in later steps, so all 32 places are taken in this one.
      const kept = Array.from({ length: 32 }, () => ask(settled));
      expect(over(settled)).toEqual(receipt);
      expect(over(wrong)).toMatchObject(outcome('binding_changed'));
      expect(over({ ...settled, content: 'other' })).toMatchObject({
        outcome: 'uncertain',
        code: 'conflict',
      });
      expect(over(client.request('fresh'))).toMatchObject(outcome('unavailable'));
      // Without the lock nobody can say who may read the receipt, and still nothing is refused.
      const release = holdGrantLock(running);
      expect(over(settled)).toMatchObject(outcome('delivery_unknown'));
      release();
      await Promise.all(kept.map(({ done }) => done));
      for (const { answers } of kept) expect(answers).toEqual([receipt]);
      expect(await written(child)).toEqual([turn('turn/start', 'settled')]);
    },
    TIMEOUT,
  );

  test(
    'end with their connection',
    async () => {
      const { child, client, id, tries, release, all } = await flood();
      await client.until(() => tries.count > 1, 'another try');
      child.adapter.closeConnection(id, 'fixture');
      const { count } = tries;
      await all;
      await Bun.sleep(300);
      expect(tries.count).toBe(count);
      release();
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
