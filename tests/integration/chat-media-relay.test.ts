/** The images of a chat history over the relay (ADR 0054): real hub, child proxy and source Worker. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaFetchChunk,
  type ChatMediaItem,
  createDetachSession,
  encodeChatMediaFrame,
  now,
  relayV2,
} from '@remi/shared';
import { IdentityStore } from '../../packages/daemon/src/auth/identity-store.ts';
import {
  DAEMON_CAPABILITIES,
  HUB_CAPABILITIES,
} from '../../packages/daemon/src/cli/capabilities.ts';
import type { HarnessMedia } from '../../packages/daemon/src/harness/types.ts';
import { HubRelay } from '../../packages/daemon/src/remote/hub-relay.ts';
import { RelayDeviceStore } from '../../packages/daemon/src/remote/relay-device-store.ts';
import {
  type LiveSessionEntry,
  SessionRegistryFile,
} from '../../packages/daemon/src/session/session-registry-file.ts';
import { SessionStore } from '../../packages/daemon/src/session/session-store.ts';
import {
  History,
  imageBlock,
  jpeg,
  jpegOf,
  png,
  pngOf,
} from '../../packages/daemon/tests/helpers/chat-media-history.ts';
import {
  type ComposerClient,
  connectRelay,
  digest,
  newDevice,
} from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';
import { grantLockProcess } from '../../packages/daemon/tests/helpers/grant-lock-process.ts';
import { noProfilesRelayPolicy } from '../../packages/daemon/tests/helpers/no-profiles-policy.ts';
import { tapWorker } from '../../packages/daemon/tests/helpers/worker-tap.ts';
import { reserveRange } from '../../packages/daemon/tests/session/port-test-helpers.ts';
import { startWorker } from '../../packages/signaling/tests/e2e/harness.ts';

const TIMEOUT = 90_000;
const ASKS = { clientCapabilities: [CHAT_MEDIA_CAPABILITY] };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, TIMEOUT);

const refusal = (code: string) => expect.objectContaining({ type: 'chat_media_refused', code });
const chunk = () => expect.objectContaining({ type: 'chat_media_fetch_chunk' });
const accepted = () => expect.objectContaining({ type: 'chat_media_fetch_accepted' });

async function write(child: ComposerChild, history: History) {
  if (!child.transcript) throw new Error('No transcript');
  writeFileSync(child.transcript.file, history.text);
  // The first hook that finds the file starts the watcher.
  await child.launched.hook('PreToolUse', { tool_name: 'x', tool_input: {}, tool_use_id: 'x' });
  const deadline = Date.now() + 10_000;
  while ((child.launched.transcriptRead() ?? 0) < history.entries.length) {
    if (Date.now() > deadline) throw new Error('The transcript was not read');
    await Bun.sleep(5);
  }
}
async function start(history: History, options: Partial<ComposerFixtureOptions> = {}) {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'relay',
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
    liveHistory: true,
    chatMedia: true,
    ...options,
  });
  cleanups.push(running.stop);
  const child = running.child('claude');
  await write(child, history);
  return { running, device, child };
}
async function connected(history: History, options: Partial<ComposerFixtureOptions> = {}) {
  const it = await start(history, options);
  const channel = await connectRelay(it.running, it.device, ASKS);
  const client = await channel.open(it.child);
  return { ...it, channel, client };
}
const withImage = (bytes = 100_000) => {
  const history = new History();
  history.says('before');
  history.step([pngOf(png(100, 100, bytes))]);
  return history;
};
async function firstItem(client: ComposerClient): Promise<ChatMediaItem> {
  const item = (await client.history())[0]?.items.at(-1);
  if (!item) throw new Error('No image');
  return item;
}

/** Every 32 bytes in a row of `secret`. */
function runsOf(secret: Uint8Array): Set<string> {
  const whole = Buffer.from(secret).toString('latin1');
  const runs = new Set<string>();
  for (let at = 0; at + 32 <= whole.length; at++) runs.add(whole.slice(at, at + 32));
  return runs;
}
function holdsRun(frame: Uint8Array, runs: ReadonlySet<string>): boolean {
  const text = Buffer.from(frame).toString('latin1');
  for (let at = 0; at + 32 <= text.length; at++) if (runs.has(text.slice(at, at + 32))) return true;
  return false;
}
/** No frame at either end of the Worker holds a part of an image or of its base64 text. */
function expectSecret(
  frames: ComposerFixture['workerFrames'],
  images: readonly Uint8Array[],
): void {
  const binary = frames.filter(({ kind }) => kind === 'binary');
  const carried = binary.reduce((sum, { bytes }) => sum + bytes.length, 0);
  expect(carried).toBeGreaterThan(images.reduce((sum, { length }) => sum + (length * 8) / 3, 0));
  for (const image of images)
    for (let at = 0; at < image.length; at += 32768) {
      const part = Buffer.from(image.subarray(at, at + 32768));
      // As the wire has it, and as the history has it.
      const inHistory = Buffer.from(image)
        .toString('base64')
        .slice((at / 3) * 4, (at / 3) * 4 + 44000);
      for (const secret of [
        part,
        Buffer.from(part.toString('base64url')),
        Buffer.from(inHistory),
      ]) {
        const runs = runsOf(secret);
        expect(frames.some(({ bytes }) => holdsRun(bytes, runs))).toBe(false);
        // And the search finds 32 bytes of it in a frame that was sent.
        const spoiled = Uint8Array.from(binary.find(({ bytes }) => bytes.length > 99)?.bytes ?? []);
        spoiled.set(secret.subarray(0, 32), 50);
        expect(holdsRun(spoiled, runs)).toBe(true);
      }
    }
}

test(
  'images of tools and of the person are announced after the text, and arrive whole and in secret',
  async () => {
    const [shot, photo, own] = [
      png(1280, 720, 70_000),
      jpeg(800, 600, 0, 40_000),
      png(64, 48, 5000),
    ];
    const history = new History();
    history.user([{ type: 'text', text: 'what is this?' }, imageBlock(pngOf(own))]);
    history.step([pngOf(shot)]);
    history.step([jpegOf(photo)]);
    history.says('two images');
    const { running, channel, child, client } = await connected(history, { tapWorker: true });
    expect(channel.hubAck?.capabilities).toContain(CHAT_MEDIA_CAPABILITY);
    expect(client.ack?.capabilities).toContain(CHAT_MEDIA_CAPABILITY);

    const [frame] = await client.history();
    expect(frame?.items.map(({ origin, mediaType }) => [origin, mediaType])).toEqual([
      ['person', 'image/png'],
      ['tool', 'image/png'],
      ['tool', 'image/jpeg'],
    ]);
    const types = channel.texts.map((text) => JSON.parse(text).type as string);
    expect(types.indexOf('chat_media_items')).toBeGreaterThan(
      types.indexOf('transcript_load_complete'),
    );
    for (const [at, image] of [own, shot, photo].entries()) {
      const fetched = await client.fetchMedia(frame?.items[at] as ChatMediaItem);
      expect(digest(fetched)).toBe(digest(image));
    }
    expectSecret(running.workerFrames, [own, shot, photo]);
    // The hub has one line at most for it, and that names no image.
    for (const { ref } of frame?.items ?? []) {
      expect(running.hubLog.join('\n')).not.toContain(ref);
      expect(child.mediaLog.join('\n')).not.toContain(ref);
    }
  },
  TIMEOUT,
);

interface Held {
  pendingApplications: number;
  readonly media: { readonly waiting: boolean };
  readonly proxy: object;
}
function peerOf(running: ComposerFixture): Held {
  const peers = Reflect.get(running.relay as HubRelay, 'peers') as Map<string, Held>;
  const [peer] = peers.values();
  if (!peer) throw new Error('No channel');
  return peer;
}
/** The system had more to run than it has processors, in the mean of the last minute. */
const isLoaded = () => (loadavg()[0] ?? 0) > availableParallelism();

test(
  'an answer and a message go ahead of the next chunk of a 10 MiB image',
  async () => {
    const bytes = 10 * 1024 * 1024 - 4096;
    const busy = [isLoaded()];
    const { running, channel, child, client } = await connected(withImage(bytes));
    const item = await firstItem(client);
    expect(item.byteLength).toBeGreaterThan(10_480_000);
    const waits: number[] = [];
    let received = 0;
    const at = (what: string) => channel.texts.findIndex((text) => text.includes(what));
    const holdQuestion = async () => {
      await child.command('hold');
      const session = child.launched.registry.getSession(child.sessionId);
      return [...(session?.currentQuestions.keys() ?? [])][0] ?? '';
    };
    const answerTo = (questionId: string) => ({
      type: 'answer' as const,
      id: crypto.randomUUID(),
      timestamp: now(),
      sessionId: child.sessionId,
      questionId,
      answer: '2',
    });

    // One answer while the image is read and checked. The session starts with that once the hub
    // has the answer, so the acceptance is behind it.
    const first = answerTo(await holdQuestion());
    const histories = Reflect.get(child.media as object, 'histories') as Map<
      string,
      { loaded?: HarnessMedia }
    >;
    const media = histories.get(child.sessionId)?.loaded;
    if (!media) throw new Error('No history was loaded');
    const [reading, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const readImage = media.read.bind(media);
    media.read = async (ref) => {
      reading.resolve();
      await go.promise;
      return readImage(ref);
    };
    const beginning = client.acceptedMedia(item.ref);
    await reading.promise;
    const asked = performance.now();
    void client.send(first);
    const peer = peerOf(running);
    await client.until(
      () => peer.pendingApplications > 0 || at(`"requestId":"${first.id}"`) >= 0,
      'the answer to reach the hub',
    );
    go.resolve();
    expect(await client.reply(first.id, 'the answer result')).toMatchObject({
      type: 'answer_result',
      outcome: 'delivered',
    });
    waits.push(performance.now() - asked);
    const { transferId, byteLength, requestId } = await beginning;
    expect(at(`"requestId":"${first.id}"`)).toBeLessThan(at(`"requestId":"${requestId}"`));
    await child.command('idle');

    const chunks = Math.ceil(byteLength / 32768);
    for (let seq = 0; seq < chunks; seq++) {
      const interrupted = seq === 5 || seq === 100 || seq === 300;
      let question = interrupted ? await holdQuestion() : '';
      // The answer, the message and the read leave this device together.
      const answer = answerTo(question);
      const read = client.retry(async () => {
        const sent = performance.now();
        const answered = interrupted && question ? client.send(answer) : null;
        const reading = client.readMedia(transferId, seq, received);
        if (answered) {
          question = '';
          const result = await client.reply(answer.id, 'the answer result');
          waits.push(performance.now() - sent);
          expect(result).toMatchObject({ type: 'answer_result', outcome: 'delivered' });
        }
        return reading;
      });
      const part = (await read) as ChatMediaFetchChunk;
      expect(part).toMatchObject({ type: 'chat_media_fetch_chunk', seq });
      received += Buffer.from(part.data, 'base64url').length;
      if (!interrupted) continue;
      expect(at(`"requestId":"${answer.id}"`)).toBeGreaterThan(-1);
      expect(at(`"requestId":"${answer.id}"`)).toBeLessThan(at(`"requestId":"${part.requestId}"`));

      // A message: the session has it before it makes the next chunk.
      const request = client.request(`message ${seq}`);
      const composed = child.requests.composer;
      void client.send(request);
      seq += 1;
      const next = (await client.retry(() =>
        client.readMedia(transferId, seq, received),
      )) as ChatMediaFetchChunk;
      expect(child.requests.composer).toBe(composed + 1);
      received += Buffer.from(next.data, 'base64url').length;
      expect(await client.result(request, 0)).toMatchObject({ outcome: 'accepted' });
      await child.launched.took(request.content);
      await child.command('idle');
    }
    expect(received).toBe(byteLength);
    expect(waits).toHaveLength(4);
    busy.push(isLoaded());
    console.log(
      `[chat-media-relay] held answers: ${waits.map((ms) => ms.toFixed(0)).join(', ')} ms, load ${loadavg()[0]?.toFixed(1)} on ${availableParallelism()} processors`,
    );
    // ADR 0045: a held answer takes at most one second beside a transfer. A computer that has too
    // much to run cannot show that, and there the order above is all that counts.
    if (!busy.includes(true)) expect(waits.sort((a, b) => a - b)[2]).toBeLessThan(1000);
  },
  TIMEOUT,
);

test(
  'a load and a list in several frames: one of them is on its way at a time',
  async () => {
    const history = new History();
    // Few rows of text: the queue of a channel holds only so many of those at once.
    for (let at = 0; at < 10; at++) history.step(Array(10).fill(pngOf(png(at + 1, 1))));
    const { channel, client } = await connected(history);
    const loaded = await client.history();
    expect(loaded.map(({ items }) => items.length)).toEqual([32, 32]);
    const oldest = loaded.at(-1)?.items[0]?.ref ?? '';
    const answer = await client.retry(() =>
      client.ask({ type: 'chat_media_list_request', before: oldest }),
    );
    if (answer.type !== 'chat_media_items') throw new Error(JSON.stringify(answer));
    const listed = await client.batch(answer.requestId);
    expect(listed.map(({ items }) => items.length)).toEqual([32, 4]);
    const kinds = () => channel.texts.map((text) => JSON.parse(text).type as string);
    await client.until(() => kinds().at(-1) === 'ping', 'the last ping');
    // This device answers each one, and nothing else of the lane comes between.
    const lane = kinds().filter((type) => type === 'chat_media_items' || type === 'ping');
    expect(lane).toEqual(Array(4).fill(['chat_media_items', 'ping']).flat());
  },
  TIMEOUT,
);

test(
  'a load whose text did not all arrive announces no image',
  async () => {
    const history = new History();
    history.step([pngOf(png(5, 5))]);
    // More than one frame of the relay can hold.
    history.user('x'.repeat(relayV2.MAX_PLAINTEXT));
    const { channel, child, client } = await connected(history);
    const id = crypto.randomUUID();
    await client.send({
      type: 'transcript_load_request',
      id,
      timestamp: now(),
      sessionId: child.sessionId,
    });
    const refused = () => client.media.find((each) => 'requestId' in each && each.requestId === id);
    expect(await client.until(refused, 'the end of the batch')).toMatchObject({
      type: 'chat_media_refused',
      operation: 'chat_media_list_request',
      code: 'unavailable',
    });
    expect(client.media).toHaveLength(1);
    expect(channel.texts.join()).not.toContain('transcript_load_complete');
  },
  TIMEOUT,
);

test(
  'a load whose history is replaced before its images are announced ends with a refusal',
  async () => {
    const { channel, child, client } = await connected(withImage());
    const service = child.media;
    const file = child.transcript?.file;
    if (!service || !file) throw new Error('No images are served');
    const loaded = service.loaded.bind(service);
    service.loaded = (...args) => {
      writeFileSync(`${file}.new`, readFileSync(file));
      renameSync(`${file}.new`, file);
      loaded(...args);
    };
    const id = crypto.randomUUID();
    await client.send({
      type: 'transcript_load_request',
      id,
      timestamp: now(),
      sessionId: child.sessionId,
    });
    const refused = () => client.media.find((each) => 'requestId' in each && each.requestId === id);
    expect(await client.until(refused, 'the end of the batch')).toEqual(refusal('gone'));
    expect(channel.texts.join()).toContain('transcript_load_complete');
  },
  TIMEOUT,
);

/** Ids and times are made for each frame. */
const plain = (text: string) =>
  text
    .replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID')
    .replaceAll(/toolu_[0-9a-f]{8}/g, 'TOOL')
    .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME');

describe('older ends', () => {
  test(
    'a client that does not ask gets the frames of today, for a load and live',
    async () => {
      const said = async (chatMedia: boolean) => {
        const it = await start(withImage(), { chatMedia });
        const channel = await connectRelay(it.running, it.device);
        const client = await channel.open(it.child);
        const from = channel.texts.length;
        await client.send({
          type: 'transcript_load_request',
          id: crypto.randomUUID(),
          timestamp: now(),
          sessionId: it.child.sessionId,
        });
        const loaded = () =>
          channel.texts.some((text) => text.includes('transcript_load_complete'));
        await client.until(loaded, 'the load');
        const live = new History();
        live.step([pngOf(png(5, 5))]);
        live.says('the last one');
        appendFileSync(it.child.transcript?.file ?? '', live.text);
        // The same text comes as an older frame first, and this is the last frame of the entry.
        const last = (text: string) =>
          text.includes('"transcript_content"') && text.includes('the last one');
        await client.until(() => channel.texts.some(last), 'the live entries');
        // The lane of the images keeps its order. Its refusal is behind whatever it had before.
        if (chatMedia)
          expect(await client.ask({ type: 'chat_media_list_request', before: 'AAAA' })).toEqual(
            refusal('gone'),
          );
        return channel.texts
          .slice(from)
          .filter((text) => !text.includes('"chat_media_refused"'))
          .map(plain);
      };
      const [today, withService] = [await said(false), await said(true)];
      expect(withService).toEqual(today);
      expect(today.filter((text) => text.includes('transcript_content'))).toHaveLength(4);
    },
    TIMEOUT,
  );

  test(
    'a hub that does not list the family carries none of it, and chat goes on',
    async () => {
      for (const list of [DAEMON_CAPABILITIES, HUB_CAPABILITIES])
        expect(list.includes(CHAT_MEDIA_CAPABILITY)).toBe(list === HUB_CAPABILITIES);
      const { channel, child, client } = await connected(withImage(), {
        hub: { relay: HubRelay, capabilities: DAEMON_CAPABILITIES },
      });
      expect(channel.hubAck?.capabilities).not.toContain(CHAT_MEDIA_CAPABILITY);
      await client.send({
        type: 'transcript_load_request',
        id: crypto.randomUUID(),
        timestamp: now(),
        sessionId: child.sessionId,
      });
      await client.until(
        () => client.received.some(({ type }) => type === 'transcript_load_complete'),
        'the load',
      );
      await client.raw(
        encodeChatMediaFrame({
          type: 'chat_media_list_request',
          id: crypto.randomUUID(),
          timestamp: now(),
          sessionId: child.sessionId,
          before: 'AAAA',
        }),
      );
      expect(await client.submit(client.request('still here'))).toMatchObject({
        outcome: 'accepted',
      });
      expect(client.media).toEqual([]);
    },
    TIMEOUT,
  );
});

describe('a transfer that loses what it had', () => {
  async function reading(options: Partial<ComposerFixtureOptions> = {}) {
    const it = await connected(withImage(), options);
    const { ref } = await firstItem(it.client);
    const { transferId } = await it.client.acceptedMedia(ref);
    expect(await it.client.readMedia(transferId, 0)).toEqual(chunk());
    return { ...it, ref, transferId };
  }

  for (const [what, end] of Object.entries({
    'the grant': (running: ComposerFixture) => running.revoke(),
    'the enrollment': (running: ComposerFixture) => running.unenroll(),
  }))
    test(
      `${what}: the channel ends, and a new grant gives no part of the old transfer`,
      async () => {
        const { running, device, child, client, ref, transferId } = await reading();
        end(running);
        await client.raw(
          encodeChatMediaFrame({
            type: 'chat_media_fetch_read',
            id: crypto.randomUUID(),
            timestamp: now(),
            sessionId: child.sessionId,
            transferId,
            seq: 1,
            receivedBytes: 32768,
          }),
        );
        await client.until(() => client.closed, 'the channel to end');
        expect(client.media.filter(({ type }) => type === 'chat_media_fetch_chunk')).toHaveLength(
          1,
        );
        await running.regrant();
        const again = await (await connectRelay(running, device, ASKS)).open(child);
        expect(await again.readMedia(transferId, 1)).toEqual(refusal('expired'));
        expect(await again.retry(() => again.beginMedia(ref))).toEqual(accepted());
      },
      TIMEOUT,
    );

  test(
    'the attachment and the session: refused, and the channel goes on',
    async () => {
      const { channel, child, client, ref, transferId } = await reading();
      await client.send(createDetachSession(child.sessionId));
      // The hub let go of the transfer with the attachment.
      expect(await client.readMedia(transferId, 1)).toEqual(refusal('expired'));
      expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
      await child.command('close-child');
      await client.until(
        () => channel.messages.some((each) => each.type === 'error'),
        'the loss of the session',
      );
      expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
      expect(channel.ended).toBe(false);
    },
    TIMEOUT,
  );

  test(
    'the conversation',
    async () => {
      const { child, client, transferId } = await reading();
      child.bindings.update(child.sessionId, crypto.randomUUID());
      expect(await client.readMedia(transferId, 1)).toEqual(refusal('gone'));
    },
    TIMEOUT,
  );

  test(
    'a chunk that waited while another process took the session over is not sent',
    async () => {
      const { running, child, client, transferId } = await reading();
      const peer = peerOf(running);
      // As if an answer were on its way to the session.
      peer.pendingApplications += 1;
      const waiting = client.readMedia(transferId, 1);
      await client.until(() => peer.media.waiting, 'the chunk to wait');
      const live = new SessionRegistryFile(join(running.state, 'live-sessions'));
      const entry = live.listLive().find(({ sessionId }) => sessionId === child.sessionId);
      if (!entry) throw new Error('No live session');
      live.register({ ...entry, startedAt: new Date(0).toISOString() });
      peer.pendingApplications -= 1;
      expect(await waiting).toEqual(refusal('unavailable'));
      expect(client.closed).toBe(false);
    },
    TIMEOUT,
  );
});

/** ADR 0055: that a permission could not be read says nothing about it. */
describe('a permission that cannot be read for a moment', () => {
  const UNREADABLE = 'Relay authority store unreadable; waiting for a fresh read';
  async function open() {
    const history = new History();
    for (let at = 0; at < 4; at++) history.step(Array(20).fill(pngOf(png(9, 9, 70_000))));
    const it = await connected(history);
    const refusals = () =>
      it.client.media.flatMap((each) => (each.type === 'chat_media_refused' ? [each.code] : []));
    /** One of each thing that a client does.. */
    const everything = async (fault: () => Promise<() => Promise<void>>) => {
      const under = async <T>(action: () => Promise<T>): Promise<T> => {
        const end = await fault();
        const done = action();
        await end();
        return done;
      };
      const loaded = await under(() => it.client.history());
      expect(loaded.map(({ items }) => items.length)).toEqual([32, 32]);
      const oldest = loaded.at(-1)?.items[0]?.ref ?? '';
      const listed = await under(() =>
        it.client.retry(() => it.client.ask({ type: 'chat_media_list_request', before: oldest })),
      );
      expect(listed).toMatchObject({ type: 'chat_media_items', final: true, more: false });
      const { transferId, byteLength } = await under(() => it.client.acceptedMedia(oldest));
      const last = Math.ceil(byteLength / 32768) - 1;
      for (let seq = 0; seq <= last; seq++) {
        const read = () => it.client.retry(() => it.client.readMedia(transferId, seq));
        expect(await (seq === 1 ? under(read) : read())).toEqual(chunk());
      }
      expect(it.channel.ended).toBe(false);
      expect(refusals().filter((code) => code !== 'busy')).toEqual([]);
      expect(await it.client.submit(it.client.request('and chat goes on'))).toMatchObject({
        outcome: 'accepted',
      });
    };
    return { ...it, refusals, everything };
  }

  for (const [what, ms] of [
    ['a short lock', 0],
    // The permission can still be read, so this is no unknown one.
    ['a lock of more than two seconds', 2500],
  ] as const)
    test(
      `${what} changes nothing for a load, a list and a transfer`,
      async () => {
        const { running, client, refusals, everything } = await open();
        const holder = await grantLockProcess(running.state);
        cleanups.push(holder.close);
        const { media } = peerOf(running);
        await everything(async () => {
          await holder.lock();
          const [from, before] = [performance.now(), refusals().length];
          return async () => {
            // The hub waits for the lock with what it has. The session says `busy` at once.
            await client.until(
              () => media.waiting || refusals().length > before,
              'the lock to be in the way',
            );
            await client.until(() => performance.now() - from >= ms, 'the end of the lock');
            await holder.release();
          };
        });
      },
      TIMEOUT,
    );

  for (const name of ['authorized_keys.json', 'relay_devices.json'])
    test(
      `an unreadable ${name} of less than two seconds changes nothing either`,
      async () => {
        const { running, client, everything } = await open();
        const file = join(running.state, name);
        await everything(async () => {
          const kept = readFileSync(file);
          const from = running.hubLog.length;
          writeFileSync(file, '{');
          return async () => {
            try {
              await client.until(
                () => running.hubLog.slice(from).includes(UNREADABLE),
                'the hub to see it',
                1500,
              );
            } finally {
              writeFileSync(file, kept);
            }
          };
        });
      },
      TIMEOUT,
    );

  test(
    'a chunk that waits in the hub meanwhile is sent afterwards',
    async () => {
      const { running, client, refusals } = await open();
      const [frame] = await client.history();
      const { transferId } = await client.acceptedMedia(frame?.items[0]?.ref ?? '');
      const peer = peerOf(running);
      for (const [seq, name] of ['authorized_keys.json', 'relay_devices.json'].entries()) {
        await client.until(() => !peer.media.waiting, 'the lane to be empty');
        // As if an answer were on its way to the session.
        peer.pendingApplications += 1;
        const reading = client.readMedia(transferId, seq);
        await client.until(() => peer.media.waiting, 'the chunk to wait');
        const file = join(running.state, name);
        const kept = readFileSync(file);
        const from = running.hubLog.length;
        writeFileSync(file, '{');
        peer.pendingApplications -= 1;
        try {
          await client.until(
            () => running.hubLog.slice(from).includes(UNREADABLE),
            'the hub to see it',
            1500,
          );
        } finally {
          writeFileSync(file, kept);
        }
        expect(await reading).toEqual(chunk());
      }
      expect(refusals()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'after two seconds of it the channel ends, and a new one goes on',
    async () => {
      const { running, device, child, client, refusals } = await open();
      const [frame] = await client.history();
      const { ref } = frame?.items[0] as ChatMediaItem;
      const { transferId } = await client.acceptedMedia(ref);
      const file = join(running.state, 'authorized_keys.json');
      const kept = readFileSync(file);
      writeFileSync(file, '{');
      try {
        void client.readMedia(transferId, 0).catch(() => {});
        await client.until(() => client.closed, 'the channel to end');
      } finally {
        writeFileSync(file, kept);
      }
      expect(running.hubLog).toContain(
        'Relay authority store unreadable for two seconds; closing channel',
      );
      expect(refusals()).toEqual([]);
      expect(client.media.some(({ type }) => type === 'chat_media_fetch_chunk')).toBe(false);
      const again = await (await connectRelay(running, device, ASKS)).open(child);
      expect(await again.retry(() => again.beginMedia(ref))).toEqual(accepted());
    },
    TIMEOUT,
  );

  test(
    'a permission that is taken away meanwhile ends the channel at once',
    async () => {
      const { running, client, refusals } = await open();
      const [frame] = await client.history();
      const { transferId } = await client.acceptedMedia(frame?.items[0]?.ref ?? '');
      const file = join(running.state, 'authorized_keys.json');
      const kept = readFileSync(file);
      const from = running.hubLog.length;
      writeFileSync(file, '{');
      void client.readMedia(transferId, 0).catch(() => {});
      await client.until(
        () => running.hubLog.slice(from).includes(UNREADABLE),
        'the hub to see it',
      );
      writeFileSync(file, kept);
      running.revoke();
      await client.until(() => client.closed, 'the channel to end');
      expect(running.hubLog.slice(from).join()).not.toContain('for two seconds');
      expect(refusals()).toEqual([]);
      expect(client.media.filter(({ type }) => type === 'chat_media_fetch_chunk')).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'a request neither overtakes a message that waits for its session nor waits behind it',
    async () => {
      const { running, channel, child, client } = await open();
      const [frame] = await client.history();
      const { ref } = frame?.items[0] as ChatMediaItem;
      // The ping behind the last frame is the end of what the lane has.
      await client.until(
        () => JSON.parse(channel.texts.at(-1) ?? '{}').type === 'ping',
        'the end of the load',
      );
      const list = () => client.ask({ type: 'chat_media_list_request', before: ref });
      // A message that has no authority yet holds its place in the queue of its session.
      const tails = Reflect.get(peerOf(running).proxy, 'sendTails') as Map<string, Promise<void>>;
      const { promise, resolve } = Promise.withResolvers<void>();
      tails.set(child.sessionId, promise);
      const request = client.request('waits');
      const composed = child.requests.composer;
      void client.send(request);
      // The answer is here while the message still waits.
      expect(await list()).toEqual(refusal('busy'));
      expect(child.requests.composer).toBe(composed);
      expect(client.results(request)).toEqual([]);
      resolve();
      expect(await client.result(request, 0)).toMatchObject({ outcome: 'accepted' });
      expect(await client.retry(list)).toMatchObject({ type: 'chat_media_items' });
      await child.launched.took(request.content);
      await child.command('idle');

      // A message that is on its way, with a result that takes long, holds nothing up.
      const result = Promise.withResolvers<void>();
      child.launched.beforeEnter(() => result.promise);
      const slow = client.request('slow');
      void client.send(slow);
      await client.until(() => child.requests.composer === composed + 2, 'the session to have it');
      // A retry, because the second frame of the list before may still be here.
      expect(await client.retry(list)).toMatchObject({ type: 'chat_media_items' });
      expect(client.results(slow)).toEqual([]);
      result.resolve();
      expect(await client.result(slow, 0)).toMatchObject({ outcome: 'accepted' });
    },
    TIMEOUT,
  );
});

test(
  'one transfer at a time on a channel, over all its sessions',
  async () => {
    // Two Claude sessions: the second one's harness has another name.
    const history = withImage();
    const { running, device, child } = await start(history, {
      harnesses: ['claude', 'opencode'],
    });
    const other = running.child('opencode');
    await write(other, withImage());
    const channel = await connectRelay(running, device, ASKS);
    const [one, two] = [await channel.open(child), await channel.open(other)];
    const [first, second] = [await firstItem(one), await firstItem(two)];
    const { transferId, requestId } = await one.acceptedMedia(first.ref);
    expect(await two.beginMedia(second.ref)).toEqual(refusal('busy'));
    expect(await one.beginMedia(first.ref)).toEqual(refusal('busy'));
    expect(await one.readMedia(transferId, 0)).toEqual(chunk());
    await one.raw(
      encodeChatMediaFrame({
        type: 'chat_media_fetch_cancel',
        id: crypto.randomUUID(),
        timestamp: now(),
        sessionId: child.sessionId,
        beginId: requestId,
      }),
    );
    const whole = await two.fetchMedia(second);
    expect(whole.length).toBe(second.byteLength);
    // The last chunk ends a transfer by itself.
    expect(await one.beginMedia(first.ref)).toEqual(accepted());
    // A bad request with a good envelope is answered, and any other one ends the channel.
    const envelope = { id: crypto.randomUUID(), timestamp: now(), sessionId: child.sessionId };
    await one.raw(JSON.stringify({ type: 'chat_media_list_request', ...envelope, before: '/x' }));
    const answered = () =>
      one.media.find((each) => 'requestId' in each && each.requestId === envelope.id);
    expect(await one.until(answered, 'the refusal')).toEqual(refusal('malformed'));
    await one.raw(JSON.stringify({ type: 'chat_media_list_request', before: 'x' }));
    await one.until(() => one.closed, 'the channel to end');
  },
  TIMEOUT,
);

test(
  'the command-line session daemon announces its images and serves them, for a load and live',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'remi-chat-media-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    chmodSync(root, 0o700);
    const [home, bin, work] = [join(root, 'state'), join(root, 'bin'), join(root, 'work')];
    for (const each of [home, bin, work]) mkdirSync(each, { mode: 0o700 });
    writeFileSync(join(home, 'config.toml'), '[daemon]\nbase_port = 18890\n');
    const worker = await startWorker();
    cleanups.push(() => worker.stop());
    const tap = tapWorker(worker.wsUrl);
    cleanups.push(tap.stop);
    const trust = new IdentityStore(home);
    await trust.generate();
    const identity = await trust.unlock();
    const device = await newDevice();
    await trust.addAuthorizedKey(device.publicKeyRaw, 'device');
    await new RelayDeviceStore(home, trust).add(device.publicKeyRaw, 'device');

    // A program that writes nothing. The test writes the history where Claude would.
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexec cat > /dev/null\n', { mode: 0o755 });
    const port = await reserveRange(1, 50, '127.0.0.1');
    const cli = resolve(import.meta.dir, '../../packages/daemon/src/cli.ts');
    const flags = ['--daemon', '--port', String(port), '--no-relay', '--no-mdns', '--no-telegram'];
    const log = join(root, 'daemon.log');
    const daemon = Bun.spawn([process.execPath, '--no-env-file', cli, ...flags], {
      cwd: work,
      env: {
        HOME: root,
        REMI_HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: tmpdir(),
        REMI_HUB_AUTOSTART: '0',
      },
      stdin: 'ignore',
      stdout: Bun.file(log),
      stderr: 'ignore',
    });
    cleanups.push(async () => {
      daemon.kill('SIGTERM');
      await Promise.race([daemon.exited, Bun.sleep(4000)]);
      if (daemon.exitCode === null) daemon.kill('SIGKILL');
      await daemon.exited;
    });
    const live = new SessionRegistryFile(join(home, 'live-sessions'));
    const records = new SessionStore(join(home, 'sessions.json'));
    let entry: LiveSessionEntry | undefined;
    let conversation: string | null | undefined;
    const deadline = Date.now() + 40_000;
    while (!entry?.hookPort || !conversation) {
      if (daemon.exitCode !== null || Date.now() > deadline)
        throw new Error(`The daemon did not start: ${readFileSync(log, 'utf8').slice(-2000)}`);
      await Bun.sleep(20);
      entry = live.listLive().find(({ pid }) => pid === daemon.pid);
      conversation = entry && records.findByRemiSessionId(entry.sessionId)?.claudeSessionId;
    }
    const { sessionId, projectPath } = entry;
    const binding = { harness: 'claude', harnessSessionId: conversation };
    const session = { sessionId, port, binding: () => binding } as unknown as ComposerChild;

    const [shot, own] = [png(320, 200, 70_000), png(32, 20, 3000)];
    const marker = 'PLANTED_MARKER';
    const history = new History(conversation);
    history.step([pngOf(shot)], { toolUseResult: { file: { filePath: marker } } }, { marker });
    const folder = join(root, '.claude/projects', projectPath.replaceAll('/', '-'));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${conversation}.jsonl`);
    writeFileSync(file, history.text);

    const admitted = Promise.withResolvers<void>();
    const hub: HubRelay = new HubRelay(
      {
        relayUrl: worker.wsUrl,
        identity,
        trust,
        dir: home,
        registry: live,
        remotePolicy: noProfilesRelayPolicy(home),
        log: (line) => {
          if (line === 'Relay control admitted') admitted.resolve();
        },
      },
      {
        onConnect: (id) =>
          hub.sendRaw(id, {
            type: 'hello_ack',
            id: crypto.randomUUID(),
            timestamp: now(),
            serverVersion: '1.0.0',
            sessionId: null,
            protocolVersion: 1,
            capabilities: HUB_CAPABILITIES,
          }),
      },
    );
    cleanups.push(() => hub.stop());
    await hub.start();
    await admitted.promise;
    const channel = await connectRelay(
      { worker, identity } as unknown as ComposerFixture,
      device,
      ASKS,
    );
    const client = await channel.open(session);
    expect(client.ack?.capabilities).toContain(CHAT_MEDIA_CAPABILITY);

    const item = await firstItem(client);
    expect(item).toMatchObject({ origin: 'tool', width: 320, height: 200 });
    expect(digest(await client.fetchMedia(item))).toBe(digest(shot));
    // The daemon's own watcher has found the file by now, or it finds it with the new entry in it.
    const more = new History(conversation);
    more.user([{ type: 'text', text: 'mine' }, imageBlock(pngOf(own))]);
    appendFileSync(file, more.text);
    const isOwn = ({ width }: ChatMediaItem) => width === 32;
    const announced = () =>
      client.media.flatMap((each) =>
        each.type === 'chat_media_items' && each.requestId === null ? each.items.filter(isOwn) : [],
      )[0];
    const added = await client.until(announced, 'the live image', 30_000);
    expect(digest(await client.fetchMedia(added))).toBe(digest(own));
    expectSecret(tap.frames, [shot, own]);

    const text = readFileSync(log, 'utf8');
    expect(text).toContain(`[Media] complete: ${shot.length} bytes`);
    const written = (readdirSync(home, { recursive: true }) as string[])
      .filter((name) => name.endsWith('.log'))
      .map((name) => readFileSync(join(home, name), 'utf8'));
    for (const each of [text, ...written])
      for (const secret of [marker, item.ref, added.ref, digest(shot), digest(own)])
        expect(each).not.toContain(secret);
    expect(relayV2.MAX_FRAME).toBeGreaterThan(65_536);
  },
  TIMEOUT,
);
