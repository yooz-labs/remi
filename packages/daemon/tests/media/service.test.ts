/** Who gets the images of a history, and for how long (ADR 0054), on real sockets. */
import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaItem,
  type ChatMediaMessage,
  type UnlockedIdentity,
  createDetachSession,
  createHello,
} from '@remi/shared';
import { CAPABILITY_HEADER, loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import {
  RELAY_CHAT_AUTHORITY_HEADER,
  encodeRelayChatAuthority,
} from '../../src/auth/relay-chat-authority.ts';
import type { HarnessMedia } from '../../src/harness/types.ts';
import type { ChatMediaService } from '../../src/media/service.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import {
  History,
  type HistoryImage,
  imageBlock,
  jpeg,
  jpegOf,
  png,
  pngOf,
} from '../helpers/chat-media-history.ts';
import {
  type ComposerClient,
  type DirectOptions,
  connectDirect,
  newDevice,
} from '../helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../helpers/composer-fixture.ts';
import { grantLockProcess } from '../helpers/grant-lock-process.ts';

const TIMEOUT = 30_000;
const ASKS = [CHAT_MEDIA_CAPABILITY];
/** Each changes this process's environment, so the last one gives it back first. */
const fixtures: ComposerFixture[] = [];
afterEach(async () => {
  for (const running of fixtures.splice(0).reverse()) await running.stop();
}, TIMEOUT);

function fileOf(child: ComposerChild): string {
  if (!child.transcript) throw new Error('No transcript');
  return child.transcript.file;
}
/** Write the history, and wait until the session's own watcher has read it. */
async function write(child: ComposerChild, history: History) {
  writeFileSync(fileOf(child), history.text);
  // The first hook that finds the file starts the watcher.
  await child.launched.hook('PreToolUse', { tool_name: 'x', tool_input: {}, tool_use_id: 'x' });
  await read(child, history.entries.length);
}
async function read(child: ComposerChild, entries: number) {
  const deadline = Date.now() + 8000;
  while ((child.launched.transcriptRead() ?? 0) < entries) {
    if (Date.now() > deadline) throw new Error('The transcript was not read');
    await Bun.sleep(5);
  }
}

async function start(options: Partial<ComposerFixtureOptions> = {}, history = new History()) {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'direct-tls',
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
    liveHistory: true,
    chatMedia: true,
    ...options,
  });
  fixtures.push(running);
  const child = running.child('claude');
  await write(child, history);
  return { running, device, child, history };
}
async function connected(images: readonly HistoryImage[], options: DirectOptions = {}) {
  const history = new History();
  history.says('before');
  if (images.length > 0) history.step(images);
  const it = await start({}, history);
  const client = await connectDirect(it.running, it.child, {
    device: it.device,
    clientCapabilities: ASKS,
    ...options,
  });
  const items = (await client.history()).flatMap((frame) => [...frame.items]);
  return { ...it, client, items, ref: items[0]?.ref ?? '' };
}
const malformedRead = (
  transferId: string,
  seq: number,
  receivedBytes: number,
  sessionId: string,
) => ({
  type: 'chat_media_fetch_read',
  id: crypto.randomUUID() as string,
  timestamp: '2026-12-24T12:00:00.000Z',
  sessionId,
  transferId,
  seq,
  receivedBytes,
});
/** Holds the service at the next images that it reads, and counts them. The bytes stay real. */
function holdReads(child: ComposerChild) {
  const histories = Reflect.get(child.media as object, 'histories') as Map<
    string,
    { loaded?: HarnessMedia }
  >;
  const media = histories.get(child.sessionId)?.loaded;
  if (!media) throw new Error('No history was loaded');
  const gate = Promise.withResolvers<void>();
  const held = { reads: 0, go: () => gate.resolve() };
  const read = media.read.bind(media);
  media.read = async (ref) => {
    held.reads += 1;
    await gate.promise;
    return read(ref);
  };
  return held;
}
const openTransfers = (child: ComposerChild) =>
  (Reflect.get(child.media as object, 'transfers') as Set<unknown>).size;
const refusal = (code: string) => expect.objectContaining({ type: 'chat_media_refused', code });
const chunk = () => expect.objectContaining({ type: 'chat_media_fetch_chunk' });
const accepted = () => expect.objectContaining({ type: 'chat_media_fetch_accepted' });
const big = () => pngOf(png(100, 100, 100_000));

describe('announcing', () => {
  test(
    'a load: after its text, newest first, in frames, and the rest on request',
    async () => {
      const history = new History();
      for (let at = 0; at < 150; at++) history.step([pngOf(png(at + 1, 1))]);
      const { running, child, device } = await start({}, history);
      const client = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      expect(client.ack?.capabilities).toContain(CHAT_MEDIA_CAPABILITY);
      const widths = (frames: Awaited<ReturnType<typeof client.history>>) =>
        frames.map(({ items }) => items.map(({ width }) => width as number));
      const span = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, at) => from + at);

      const first = await client.history();
      expect(widths(first)).toEqual([span(119, 150), span(87, 118)]);
      expect(first.map(({ final, more }) => [final, more])).toEqual([
        [false, false],
        [true, true],
      ]);
      const kinds = client.texts.map((text) => JSON.parse(text).type as string);
      expect(kinds.indexOf('chat_media_items')).toBe(kinds.lastIndexOf('chat_media_items') - 1);
      expect(kinds.indexOf('transcript_load_complete')).toBe(kinds.indexOf('chat_media_items') - 1);

      const next = async (before: string) => {
        const answer = await client.ask({ type: 'chat_media_list_request', before });
        if (answer.type !== 'chat_media_items' || !answer.requestId) throw new Error('No items');
        return client.batch(answer.requestId);
      };
      const oldest = (frames: typeof first) => frames.at(-1)?.items[0]?.ref ?? '';
      const second = await next(oldest(first));
      expect(widths(second)).toEqual([span(55, 86), span(23, 54)]);
      expect(second.at(-1)?.more).toBe(true);
      const third = await next(oldest(second));
      expect(widths(third)).toEqual([span(1, 22)]);
      expect(third.at(-1)).toMatchObject({ final: true, more: false });
      const none = await next(oldest(third));
      expect(none).toMatchObject([{ items: [], final: true, more: false }]);
      expect(await client.ask({ type: 'chat_media_list_request', before: 'AAAA' })).toEqual(
        refusal('gone'),
      );
    },
    TIMEOUT,
  );

  test(
    'a frame holds at most 32 KiB, whatever the ids are',
    async () => {
      const history = new History();
      const image = imageBlock(pngOf(png(8, 8)));
      history.says('under the longest id');
      (history.entries[0] as { uuid: string }).uuid = '"'.repeat(200);
      for (let at = 0; at < 40; at++)
        history.user([
          { type: 'tool_result', tool_use_id: '"'.repeat(200), content: [image, image] },
        ]);
      const { running, child, device } = await start({}, history);
      const client = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const frames = await client.history();
      // The relay lane keeps a place for four of them.
      expect(frames.length).toBeGreaterThan(1);
      expect(frames.length).toBeLessThanOrEqual(4);
      expect(frames.flatMap(({ items }) => items)).toHaveLength(64);
      for (const text of client.texts.filter((each) => each.includes('chat_media_items')))
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32768);
    },
    TIMEOUT,
  );

  test(
    'live: with its entry, and only to who asked',
    async () => {
      const { running, child, device, client, items, history } = await connected([]);
      expect(items).toEqual([]);
      const older = await connectDirect(running, child, { device });
      const more = new History(history.sessionId);
      more.step([pngOf(png(3, 4)), jpegOf(jpeg(5, 6))]);
      appendFileSync(fileOf(child), more.text);
      const [frame] = await client.batch(null);
      expect(frame).toMatchObject({ requestId: null, final: true, more: false });
      expect(frame?.items.map(({ width, height }) => [width, height])).toEqual([
        [3, 4],
        [5, 6],
      ]);
      const bytes = await client.fetchMedia(frame?.items[1] as ChatMediaItem);
      expect(bytes.length).toBe(frame?.items[1]?.byteLength ?? 0);
      await older.until(
        () => older.received.some(({ type }) => type === 'transcript_content'),
        'the text',
      );
      expect(older.media).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    'live: nothing of a session that is hidden from devices',
    async () => {
      const { client, child, history } = await connected([]);
      const add = async (width: number, entries: number) => {
        const more = new History(history.sessionId);
        more.step([pngOf(png(width, 1))]);
        appendFileSync(fileOf(child), more.text);
        await read(child, entries);
      };
      child.hidden.value = true;
      await add(3, 3);
      child.hidden.value = false;
      await add(4, 5);
      const frames = await client.batch(null);
      expect(frames.flatMap(({ items }) => items.map(({ width }) => width))).toEqual([4]);
    },
    TIMEOUT,
  );

  test(
    'a frame that the socket did not take ends the batch with a refusal',
    async () => {
      const history = new History();
      for (let at = 0; at < 70; at++) history.step([pngOf(png(at + 1, 1))]);
      const { running, child, device } = await start({}, history);
      const client = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const connection = child.adapter.directConnections()[0] as unknown as {
        sendChatMediaFrame: (message: ChatMediaMessage) => boolean;
      };
      const send = connection.sendChatMediaFrame.bind(connection);
      // As a socket that is full does.
      connection.sendChatMediaFrame = (message) =>
        !(message.type === 'chat_media_items' && !message.final) && send(message);
      const answer = await client.ask({
        type: 'chat_media_list_request',
        before: (await loadedRef(client, child)) ?? '',
      });
      expect(answer).toEqual(refusal('unavailable'));
      expect(client.media.map(({ type }) => type)).toEqual([
        'chat_media_refused', // The load.
        'chat_media_refused',
      ]);
    },
    TIMEOUT,
  );
  /** Loads the history, and gives the newest image of it as the session has it. */
  async function loadedRef(client: ComposerClient, child: ComposerChild) {
    const id = crypto.randomUUID();
    await client.send({
      type: 'transcript_load_request',
      id,
      timestamp: '2026-12-24T12:00:00.000Z',
      sessionId: child.sessionId,
    });
    const answer = () => client.media.find((each) => 'requestId' in each && each.requestId === id);
    expect(await client.until(answer, 'the end of the load')).toMatchObject({
      type: 'chat_media_refused',
      operation: 'chat_media_list_request',
      code: 'unavailable',
    });
    const histories = Reflect.get(child.media as object, 'histories') as Map<
      string,
      { loaded?: HarnessMedia }
    >;
    return histories.get(child.sessionId)?.loaded?.items.at(-1)?.ref;
  }

  test(
    'an older client gets the frames of today, for a load and live',
    async () => {
      // The same history and the same session, with and without the service.
      const said = async (chatMedia: boolean) => {
        const history = new History();
        history.says('text');
        history.step([big()]);
        const { running, child, device } = await start({ chatMedia }, history);
        const client = await connectDirect(running, child, { device });
        const from = client.texts.length;
        await client.send({
          type: 'transcript_load_request',
          id: '00112233-4455-4677-8899-aabbccddeeff',
          timestamp: '2026-12-24T12:00:00.000Z',
          sessionId: child.sessionId,
        });
        await client.until(
          () => client.received.some(({ type }) => type === 'transcript_load_complete'),
          'the load',
        );
        const live = new History();
        live.step([big()]);
        live.says('the last one');
        appendFileSync(fileOf(child), live.text);
        await client.until(
          () => client.texts.some((text) => text.includes('the last one')),
          'the live entries',
        );
        // A second request shows that nothing came after them.
        await client.send({
          type: 'session_list_request',
          id: '11112233-4455-4677-8899-aabbccddeeff',
          timestamp: '2026-12-24T12:00:00.000Z',
        });
        await client.until(
          () => client.received.some(({ type }) => type === 'session_list_response'),
          'the list',
        );
        const frames = client.texts.slice(from).filter((text) => !text.includes('session_list'));
        // Ids and times are made for each frame.
        return frames.map((text) =>
          text
            .replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID')
            .replaceAll(/toolu_[0-9a-f]{8}/g, 'TOOL')
            .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME'),
        );
      };
      const [without, withIt] = [await said(false), await said(true)];
      expect(withIt).toEqual(without);
      expect(without.filter((text) => text.includes('transcript_content'))).toHaveLength(4);
    },
    TIMEOUT,
  );

  test(
    'a detached connection and another session get nothing',
    async () => {
      const { client, child } = await connected([big()]);
      const before = client.media.length;
      await client.send({
        type: 'transcript_load_request',
        id: '00112233-4455-4677-8899-aabbccddeeff',
        timestamp: '2026-12-24T12:00:00.000Z',
        sessionId: '99112233-4455-4677-8899-aabbccddeeff',
      });
      await client.until(() => client.received.some(({ type }) => type === 'error'), 'the refusal');
      await client.send(createDetachSession(child.sessionId));
      const session = child.launched.registry.getSession(child.sessionId);
      await client.until(
        () =>
          child.adapter
            .directConnections()
            .every(({ id }) => !session?.attachedConnections.has(id)),
        'the detach',
      );
      const more = new History();
      more.step([big()]);
      appendFileSync(fileOf(child), more.text);
      await read(child, 5);
      expect(client.media.length).toBe(before);
    },
    TIMEOUT,
  );
});

describe('fetching', () => {
  test(
    'every image comes back whole, in chunks of 32 KiB',
    async () => {
      const images = [pngOf(png(640, 480, 200_000)), jpegOf(jpeg(1280, 720, 90_000, 32768))];
      const { client, items } = await connected(images);
      for (const [at, item] of items.entries()) {
        const fetched = await client.fetchMedia(item);
        expect(fetched.equals(images[at]?.bytes ?? png(1, 1))).toBe(true);
      }
      // The size of the second one was beyond the first 64 KiB, and the whole image has it.
      expect(items[1]?.width).toBeUndefined();
      expect(client.media).toContainEqual(expect.objectContaining({ width: 1280, height: 720 }));
    },
    TIMEOUT,
  );

  test(
    'a ref of another session, a made-up one and another conversation are gone',
    async () => {
      const other = new History();
      other.step([big()]);
      const { client, ref, child } = await connected([big()]);
      const elsewhere = await start({}, other);
      const stranger = await connectDirect(elsewhere.running, elsewhere.child, {
        device: elsewhere.device,
        clientCapabilities: ASKS,
      });
      const foreign = (await stranger.history())[0]?.items[0]?.ref ?? '';
      expect(await stranger.beginMedia(foreign)).toEqual(accepted());
      expect(await client.beginMedia(foreign)).toEqual(refusal('gone'));
      for (const made of ['AAAA', `${ref.slice(0, -2)}AC`])
        expect(await client.beginMedia(made)).toEqual(refusal('gone'));
      expect(await client.beginMedia(ref, { ...child.binding(), harness: 'codex' })).toEqual(
        refusal('gone'),
      );
      expect(await client.beginMedia(ref)).toEqual(accepted());
    },
    TIMEOUT,
  );

  test(
    'what the history says about an image is not believed',
    async () => {
      const lie = { bytes: jpeg(8, 8), mediaType: 'image/png' };
      const none = { bytes: Buffer.from('just text, and not an image'), mediaType: 'image/png' };
      const { client, items } = await connected([
        lie,
        none,
        pngOf(png(8193, 1)),
        pngOf(png(8192, 3907)),
        pngOf(png(8192, 3906)),
        pngOf(png(8, 8, 10 * 1024 * 1024)),
      ]);
      const answers = [];
      for (const { ref } of items) answers.push(await client.beginMedia(ref));
      expect(answers).toEqual([
        refusal('unsupported'),
        refusal('unsupported'),
        refusal('too_large'),
        refusal('too_large'),
        accepted(),
        refusal('too_large'),
      ]);
    },
    TIMEOUT,
  );

  test(
    'a line over 16 MiB is too large',
    async () => {
      const history = new History();
      history.step([big()], { padding: ' '.repeat(16 * 1024 * 1024) });
      const { running, child, device } = await start({}, history);
      const client = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const [frame] = await client.history();
      expect(await client.beginMedia(frame?.items[0]?.ref ?? '')).toEqual(refusal('too_large'));
    },
    TIMEOUT,
  );

  test(
    'a history that was replaced is gone until it is loaded again',
    async () => {
      const { client, ref, child } = await connected([big()]);
      const other = new History();
      other.says('something else');
      other.step([big()]);
      other.says('and longer than before');
      const file = fileOf(child);
      writeFileSync(`${file}.new`, other.text);
      renameSync(`${file}.new`, file);
      const list = (before: string) => client.ask({ type: 'chat_media_list_request', before });
      expect(await client.beginMedia(ref)).toEqual(refusal('gone'));
      expect(await list(ref)).toEqual(refusal('gone'));
      const item = (await client.history())[0]?.items[0];
      expect(item?.ref).not.toBe(ref);
      expect((await client.fetchMedia(item as ChatMediaItem)).length).toBe(item?.byteLength ?? 0);
      expect(await client.beginMedia(ref)).toEqual(refusal('gone'));
      expect(await list(ref)).toEqual(refusal('gone'));
    },
    TIMEOUT,
  );

  test(
    'a history that was written anew in the same file loses its old images with the next load',
    async () => {
      const { client, ref, child } = await connected([big()]);
      const other = new History();
      other.step([big()]);
      other.says('and longer than before'.repeat(9));
      writeFileSync(fileOf(child), other.text);
      expect((await client.history())[0]?.items[0]?.ref).not.toBe(ref);
      expect(await client.ask({ type: 'chat_media_list_request', before: ref })).toEqual(
        refusal('gone'),
      );
      expect(await client.beginMedia(ref)).toEqual(refusal('gone'));
    },
    TIMEOUT,
  );

  test(
    'an entry that now holds another image is gone',
    async () => {
      const { client, ref, child, history } = await connected([big()]);
      const last = history.entries.at(-1) as { message: { content: Array<{ content: unknown }> } };
      const [result] = last.message.content;
      if (!result) throw new Error('No step');
      result.content = [imageBlock(pngOf(png(100, 100, 100_001)))];
      writeFileSync(fileOf(child), history.text);
      // The same entry in the same place, and its line is longer.
      expect(await client.beginMedia(ref)).toEqual(refusal('gone'));
    },
    TIMEOUT,
  );

  test(
    'a session that is hidden from devices gives none',
    async () => {
      const { client, ref, child } = await connected([big()]);
      child.hidden.value = true;
      expect(await client.beginMedia(ref)).toEqual(refusal('gone'));
      expect(await client.ask({ type: 'chat_media_list_request', before: ref })).toEqual(
        refusal('gone'),
      );
      child.hidden.value = false;
      expect(await client.beginMedia(ref)).toEqual(accepted());
    },
    TIMEOUT,
  );

  test(
    'a session that is hidden during a transfer: no other chunk, and no image that waited',
    async () => {
      const { client, items, running, child, device } = await connected([big(), big(), big()]);
      const refs = items.map((item) => item.ref) as [string, string, string];
      const { transferId } = await client.acceptedMedia(refs[0]);
      expect(await client.readMedia(transferId, 0)).toEqual(chunk());
      child.hidden.value = true;
      expect(await client.readMedia(transferId, 1)).toEqual(refusal('gone'));
      child.hidden.value = false;
      expect(await client.readMedia(transferId, 1)).toEqual(refusal('expired'));

      // One image is being read, and another one waits for it.
      const second = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const held = holdReads(child);
      const answers = [client.beginMedia(refs[1]), second.beginMedia(refs[2])];
      await client.until(() => held.reads === 1 && openTransfers(child) === 2, 'both');
      child.hidden.value = true;
      held.go();
      expect(await Promise.all(answers)).toEqual([refusal('gone'), refusal('gone')]);
      expect(held.reads).toBe(1);
    },
    TIMEOUT,
  );

  test(
    'two transfers for a device, and a third is busy until one ends',
    async () => {
      const { client, items, running, child, device } = await connected([big(), big(), big()]);
      const second = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const refs = items.map((item) => item.ref) as [string, string, string];
      const first = await client.acceptedMedia(refs[0]);
      await second.acceptedMedia(refs[1]);
      expect(await client.beginMedia(refs[2])).toEqual(refusal('busy'));
      expect(await second.beginMedia(refs[2])).toEqual(refusal('busy'));
      // Another device has its own two.
      const other = await newDevice();
      await running.trust.addAuthorizedKey(other.publicKeyRaw, 'another device');
      const stranger = await connectDirect(running, child, {
        device: other,
        clientCapabilities: ASKS,
      });
      expect(await stranger.beginMedia(refs[2])).toEqual(accepted());
      // A cancel has no answer, and only its own connection has it.
      const cancel = (requestId: string) => ({
        type: 'chat_media_fetch_cancel' as const,
        id: '00112233-4455-4677-8899-aabbccddeeff',
        timestamp: '2026-12-24T12:00:00.000Z',
        sessionId: child.sessionId,
        beginId: requestId,
      });
      await second.raw(JSON.stringify(cancel(first.requestId)));
      expect(await client.readMedia(first.transferId, 0)).toEqual(chunk());
      await client.raw(JSON.stringify(cancel(first.requestId)));
      expect(await client.beginMedia(refs[2])).toEqual(accepted());
      expect(await client.readMedia(first.transferId, 1)).toEqual(refusal('expired'));
    },
    TIMEOUT,
  );

  test(
    'a read out of order ends the transfer, and one of another connection does not',
    async () => {
      const { client, ref, running, child, device } = await connected([big()]);
      const second = await connectDirect(running, child, { device, clientCapabilities: ASKS });
      const { transferId } = await client.acceptedMedia(ref);
      expect(await second.readMedia(transferId, 0)).toEqual(refusal('expired'));
      expect(await client.readMedia(transferId, 0)).toEqual(chunk());
      expect(await client.readMedia(transferId, 0)).toEqual(refusal('malformed'));
      expect(await client.readMedia(transferId, 1)).toEqual(refusal('expired'));
      const again = await client.acceptedMedia(ref);
      const wrong = malformedRead(again.transferId, 0, 1, child.sessionId);
      await client.raw(JSON.stringify(wrong));
      const told = () =>
        client.media.find((each) => 'requestId' in each && each.requestId === wrong.id);
      expect(await client.until(told, 'the refusal')).toEqual(refusal('malformed'));
      // That was no read at all. This is one, and not the next one.
      expect(await client.readMedia(again.transferId, 1)).toEqual(refusal('malformed'));
      expect(await client.readMedia(again.transferId, 0)).toEqual(refusal('expired'));
      for (const bad of [{ ref: '/etc/passwd' }, { ref, path: '/etc/passwd' }]) {
        const id = crypto.randomUUID();
        await client.raw(
          JSON.stringify({
            type: 'chat_media_fetch_begin',
            id,
            timestamp: '2026-12-24T12:00:00.000Z',
            sessionId: child.sessionId,
            binding: child.binding(),
            ...bad,
          }),
        );
        const answer = () =>
          client.media.find((each) => 'requestId' in each && each.requestId === id);
        expect(await client.until(answer, 'the refusal')).toEqual(refusal('malformed'));
      }
      // It names no request, so nothing can answer it.
      await client.raw(JSON.stringify({ type: 'chat_media_fetch_begin', id: 'x' }));
      await client.until(() => client.closed, 'the connection to end');
    },
    TIMEOUT,
  );
});

describe('what is held in memory', () => {
  /** Moves this process's clock, which the service reads. The test restores it. */
  async function later(ms: number, effect: () => Promise<void>) {
    const now = performance.now;
    performance.now = () => now.call(performance) + ms;
    try {
      await effect();
    } finally {
      performance.now = now;
    }
  }
  async function devices(it: Awaited<ReturnType<typeof connected>>, count: number) {
    const clients: ComposerClient[] = [];
    for (let at = 0; at < count; at++) {
      const device = await newDevice();
      await it.running.trust.addAuthorizedKey(device.publicKeyRaw, `device ${at}`);
      clients.push(await connectDirect(it.running, it.child, { device }));
    }
    return clients;
  }

  test(
    'eight transfers for the process',
    async () => {
      const it = await connected([big()]);
      const clients = await devices(it, 4);
      for (const client of [...clients, ...clients])
        expect(await client.beginMedia(it.ref)).toEqual(accepted());
      expect(await it.client.beginMedia(it.ref)).toEqual(refusal('busy'));
      clients[0]?.close();
      await it.client.acceptedMedia(it.ref);
    },
    TIMEOUT,
  );

  test(
    '64 MiB for the process, which a transfer has before its image is read',
    async () => {
      const it = await connected([pngOf(png(100, 100, 10 * 1024 * 1024 - 4096))]);
      const clients = await devices(it, 4);
      const answers = await Promise.all(
        [...clients, ...clients].map((client) => client.beginMedia(it.ref)),
      );
      expect(answers.filter(({ type }) => type === 'chat_media_fetch_accepted')).toHaveLength(6);
      expect(answers.filter((answer) => 'code' in answer && answer.code === 'busy')).toHaveLength(
        2,
      );
    },
    TIMEOUT,
  );

  test(
    'a client that stopped: 30 seconds without a read, and five minutes in all',
    async () => {
      const { client, child, ref } = await connected([big()]);
      const idle = await client.acceptedMedia(ref);
      const read = await client.acceptedMedia(ref);
      await later(29_000, async () => {
        expect(await client.readMedia(read.transferId, 0)).toEqual(chunk());
      });
      await later(31_000, async () => {
        expect(await client.readMedia(idle.transferId, 0)).toEqual(refusal('expired'));
        expect(await client.readMedia(read.transferId, 1)).toEqual(chunk());
      });
      const last = await client.acceptedMedia(ref);
      const { transferId } = last;
      const left = Date.parse(last.expiresAt) - Date.now();
      expect(left).toBeGreaterThan(290_000);
      expect(left).toBeLessThanOrEqual(300_000);
      for (const [seq, at] of [29, 58, 87].entries())
        await later(at * 1000, async () => {
          expect(await client.readMedia(transferId, seq)).toEqual(chunk());
        });
      // Nobody asks any more. The service lets go by itself.
      const ended = '[Media] expired: 98304 bytes';
      expect(child.mediaLog).not.toContain(ended);
      await later(300_000, async () => {
        await client.until(() => child.mediaLog.includes(ended), 'the end');
      });
    },
    TIMEOUT,
  );

  test(
    'a cancel before the acceptance: no answer, also when the time is over',
    async () => {
      const { client, child, ref } = await connected([big()]);
      const held = holdReads(child);
      const envelope = { timestamp: '2026-12-24T12:00:00.000Z', sessionId: child.sessionId };
      const id = crypto.randomUUID() as string;
      await client.raw(
        JSON.stringify({
          type: 'chat_media_fetch_begin',
          id,
          ...envelope,
          binding: child.binding(),
          ref,
        }),
      );
      await client.until(() => held.reads === 1, 'the read');
      await client.raw(
        JSON.stringify({
          type: 'chat_media_fetch_cancel',
          id: crypto.randomUUID(),
          ...envelope,
          beginId: id,
        }),
      );
      await client.until(() => openTransfers(child) === 0, 'the cancel');
      await later(301_000, async () => {
        held.go();
        // What was allowed after it has its answer.
        expect(await client.beginMedia(ref)).toEqual(accepted());
      });
      expect(client.media.filter((each) => 'requestId' in each && each.requestId === id)).toEqual(
        [],
      );
      expect(child.mediaLog).toEqual(['[Media] cancelled: 0 bytes']);
    },
    TIMEOUT,
  );

  test(
    'a cancelled begin keeps its place until its read has ended, so eight wait at most',
    async () => {
      const it = await connected([big()]);
      const clients = await devices(it, 4);
      const held = holdReads(it.child);
      const envelope = { timestamp: '2026-12-24T12:00:00.000Z', sessionId: it.child.sessionId };
      const all = [...clients, ...clients];
      for (const client of all) {
        const [id, before] = [crypto.randomUUID() as string, openTransfers(it.child)];
        const begin = { type: 'chat_media_fetch_begin', id, ...envelope, ref: it.ref };
        await client.raw(JSON.stringify({ ...begin, binding: it.child.binding() }));
        await client.until(() => openTransfers(it.child) === before + 1, 'the begin');
        const cancel = { type: 'chat_media_fetch_cancel', id: crypto.randomUUID(), beginId: id };
        await client.raw(JSON.stringify({ ...cancel, ...envelope }));
        await client.until(() => openTransfers(it.child) === before, 'the cancel');
      }
      expect(await it.client.beginMedia(it.ref)).toEqual(refusal('busy'));
      held.go();
      await it.client.acceptedMedia(it.ref);
      // Only the first one was read, and what the next reader waits for holds no image.
      expect(held.reads).toBe(2);
      expect(await Reflect.get(it.child.media as object, 'reading')).toBeUndefined();
    },
    TIMEOUT,
  );

  test(
    'the total does not grow with the reads',
    async () => {
      const { client, ref } = await connected([pngOf(png(100, 100, 600_000))]);
      const { transferId } = await client.acceptedMedia(ref);
      for (let seq = 0; seq < 12; seq++)
        await later(seq * 27_000, async () => {
          expect(await client.readMedia(transferId, seq)).toEqual(chunk());
        });
      await later(11 * 27_000 + 4000, async () => {
        expect(await client.readMedia(transferId, 12)).toEqual(refusal('expired'));
      });
    },
    TIMEOUT,
  );
});

describe('authority that ends between two chunks', () => {
  async function reading() {
    const it = await connected([big()]);
    const { transferId } = await it.client.acceptedMedia(it.ref);
    expect(await it.client.readMedia(transferId, 0)).toEqual(chunk());
    return { ...it, next: () => it.client.readMedia(transferId, 1) };
  }
  const sent = (client: ComposerClient) =>
    client.media.filter(({ type }) => type === 'chat_media_fetch_chunk').length;

  test(
    'the grant, also when it is given again',
    async () => {
      const { client, running, next } = await reading();
      running.revoke();
      await running.regrant();
      // The connection has its old proof and the device has a new grant.
      expect(await next()).toEqual(refusal('unavailable'));
      running.revoke();
      await client.raw('{"type":"chat_media_list_request"}');
      await client.until(() => client.closed, 'the connection to end');
      expect(sent(client)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    'the attachment, also when there is a new one',
    async () => {
      const { client, child, ref, next } = await reading();
      await client.send(createDetachSession(child.sessionId));
      expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
      child.launched.registry.attachConnection(
        child.sessionId,
        child.adapter.directConnections()[0]?.id ?? '',
      );
      // Attached again, and the transfer belongs to the attachment that ended. It may be over
      // already: once a second the service lets go of what has no owner.
      const answer = await next();
      expect(answer).toMatchObject({ type: 'chat_media_refused' });
      expect(['unavailable', 'expired']).toContain((answer as { code: string }).code);
      expect(await client.beginMedia(ref)).toEqual(accepted());
      expect(sent(client)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    'the conversation',
    async () => {
      const { client, child, ref, next } = await reading();
      const old = child.binding();
      child.bindings.update(child.sessionId, crypto.randomUUID());
      expect(child.binding()).not.toEqual(old);
      expect(await next()).toEqual(refusal('gone'));
      expect(await client.beginMedia(ref, old)).toEqual(refusal('gone'));
      expect(sent(client)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    'a busy grant lock only delays: the transfer goes on, and a list needs no lock',
    async () => {
      const { client, ref, running, next } = await reading();
      // Another process: the daemon's own calls are synchronous and never meet each other.
      const holder = await grantLockProcess(running.state);
      try {
        await holder.lock();
        try {
          expect(await next()).toEqual(refusal('busy'));
          expect(await client.beginMedia(ref)).toEqual(refusal('busy'));
          expect(await client.ask({ type: 'chat_media_list_request', before: ref })).toMatchObject({
            type: 'chat_media_items',
            final: true,
          });
          // And what the session lists does not depend on it.
          const [connection] = running.child('claude').adapter.directConnections();
          expect(running.child('claude').media?.isAvailable(connection?.id ?? '')).toBe(true);
        } finally {
          await holder.release();
        }
      } finally {
        await holder.close();
      }
      expect(await client.retry(next)).toEqual(chunk());
    },
    TIMEOUT,
  );

  for (const [what, end] of Object.entries({
    'the attachment ends': async (client: ComposerClient, child: ComposerChild) => {
      await client.send(createDetachSession(child.sessionId));
    },
    'the session ends': (_client: ComposerClient, child: ComposerChild) =>
      child.media?.forgetSession(child.sessionId),
    'the service closes': (_client: ComposerClient, child: ComposerChild) => child.media?.close(),
  }))
    test(
      `${what}: who waits for an image hears it at once, although the read never returns`,
      async () => {
        const { client, child, items } = await connected([big(), big()]);
        const held = holdReads(child);
        const begun = items.map(({ ref }) => client.beginMedia(ref));
        await client.until(() => held.reads === 1 && openTransfers(child) === 2, 'both');
        await end(client, child);
        expect(await Promise.all(begun)).toEqual([refusal('unavailable'), refusal('unavailable')]);
        expect(held.reads).toBe(1);
      },
      TIMEOUT,
    );

  test(
    'a connection that is lost during such a read leaves nothing that waits',
    async () => {
      const { client, child, ref } = await connected([big()]);
      const held = holdReads(child);
      const service = child.media as ChatMediaService;
      const handled: Array<Promise<void>> = [];
      const handle = service.handle.bind(service);
      service.handle = (...args) => {
        const done = handle(...args);
        handled.push(done);
        return done;
      };
      void client.beginMedia(ref).catch(() => {});
      await client.until(() => held.reads === 1, 'the read');
      client.close();
      await Promise.all(handled);
      expect(handled).toHaveLength(1);
      expect(openTransfers(child)).toBe(0);
    },
    TIMEOUT,
  );

  test(
    'after the service has closed, every request is unavailable, also a read of a transfer',
    async () => {
      const { client, child, ref } = await connected([big()]);
      const { transferId } = await client.acceptedMedia(ref);
      child.media?.close();
      expect(await client.readMedia(transferId, 0)).toEqual(refusal('unavailable'));
      expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
      expect(await client.ask({ type: 'chat_media_list_request', before: ref })).toEqual(
        refusal('unavailable'),
      );
    },
    TIMEOUT,
  );
});

describe('routes', () => {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((each) => each?.family === 'IPv4' && !each.internal)?.address;

  async function expectNone(running: ComposerFixture, options: DirectOptions) {
    const child = running.child('claude');
    const client = await connectDirect(running, child, { clientCapabilities: ASKS, ...options });
    expect(client.ack?.capabilities).not.toContain(CHAT_MEDIA_CAPABILITY);
    const ref = child.transcript?.watchers.size === 1 ? 'AAAA' : '';
    expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
    await client.send({
      type: 'transcript_load_request',
      id: '00112233-4455-4677-8899-aabbccddeeff',
      timestamp: '2026-12-24T12:00:00.000Z',
      sessionId: child.sessionId,
    });
    await client.until(
      () => client.received.some(({ type }) => type === 'transcript_load_complete'),
      'the load',
    );
    expect(client.media.map(({ type }) => type)).toEqual(['chat_media_refused']);
  }
  async function expectSome(running: ComposerFixture, options: DirectOptions) {
    const child = running.child('claude');
    const client = await connectDirect(running, child, { clientCapabilities: ASKS, ...options });
    expect(client.ack?.capabilities).toContain(CHAT_MEDIA_CAPABILITY);
    const item = (await client.history())[0]?.items[0] as ChatMediaItem;
    expect((await client.fetchMedia(item)).length).toBe(item.byteLength);
  }
  const withImage = () => {
    const history = new History();
    history.step([big()]);
    return history;
  };

  /** A test that cannot try another address says so in its name. */
  const named = (name: string) => (lan ? name : `${name} (NOT TRIED: no other address here)`);
  test(
    named('plain ws: this computer only'),
    async () => {
      const { running, device } = await start({ mode: 'direct', host: '0.0.0.0' }, withImage());
      await expectSome(running, { device });
      if (lan) await expectNone(running, { device, host: lan });
    },
    TIMEOUT,
  );

  test(
    named('without authentication: this computer only'),
    async () => {
      const { running } = await start(
        { mode: 'no-auth', host: '0.0.0.0', devices: [] },
        withImage(),
      );
      await expectSome(running, {});
      if (lan) await expectNone(running, { host: lan });
    },
    TIMEOUT,
  );

  for (const [mode, allowed] of [
    ['direct', false],
    ['no-auth', false],
    ['direct-tls', true],
  ] as const)
    test(
      `${mode}: a connection whose peer has another address gets ${allowed ? 'them' : 'none'}`,
      async () => {
        const { running, device, child } = await start(
          { mode, ...(mode === 'no-auth' && { devices: [] }) },
          withImage(),
        );
        const client = await connectDirect(running, child, {
          ...(mode !== 'no-auth' && { device }),
          clientCapabilities: ASKS,
        });
        const ref = (await client.history())[0]?.items[0]?.ref ?? '';
        const [connection] = child.adapter.directConnections();
        const available = () => child.media?.isAvailable(connection?.id ?? '');
        expect(available()).toBe(true);
        // The rule reads the address of the socket. No other computer is needed for that.
        for (const address of ['192.0.2.7', '::ffff:192.0.2.7', '2001:db8::7', 'localhost']) {
          Object.defineProperty(connection, 'connectionPeerAddress', {
            value: address,
            configurable: true,
          });
          expect(available()).toBe(allowed);
          const answer = await client.beginMedia(ref);
          expect(answer).toEqual(allowed ? accepted() : refusal('unavailable'));
          if (answer.type === 'chat_media_fetch_accepted')
            await client.raw(
              JSON.stringify({
                type: 'chat_media_fetch_cancel',
                id: crypto.randomUUID(),
                timestamp: '2026-12-24T12:00:00.000Z',
                sessionId: child.sessionId,
                beginId: answer.requestId,
              }),
            );
        }
      },
      TIMEOUT,
    );

  const capability = (running: ComposerFixture) => ({
    [CAPABILITY_HEADER]: loadOrCreateCapabilityToken(join(running.state, 'capability.key')),
  });
  test(
    'a local token names no device',
    async () => {
      const { running } = await start({ mode: 'direct' }, withImage());
      await expectNone(running, { headers: capability(running) });
    },
    TIMEOUT,
  );

  test(
    'a hub names an enrolled device, one transfer at a time',
    async () => {
      const { running, device, child } = await start({ mode: 'direct' }, withImage());
      const enrolled = new RelayDeviceStore(running.state, running.trust);
      const headers = await relayHeaders(running, device, enrolled);
      await expectSome(running, { headers });
      const client = await connectDirect(running, child, { headers, clientCapabilities: ASKS });
      const ref = (await client.history())[0]?.items[0]?.ref ?? '';
      const { transferId } = await client.acceptedMedia(ref);
      expect(await client.beginMedia(ref)).toEqual(refusal('busy'));
      // The grant stays as it is. Only the enrollment ends, and then begins again.
      enrolled.remove(device.fingerprint);
      await enrolled.add(device.publicKeyRaw, 'device');
      expect(await client.readMedia(transferId, 0)).toEqual(refusal('unavailable'));
      expect(await client.beginMedia(ref)).toEqual(refusal('unavailable'));
    },
    TIMEOUT,
  );

  test(
    'a store that a hub could not read is busy, and takes nothing away',
    async () => {
      const { running, device, child } = await start({ mode: 'direct' }, withImage());
      const enrolled = new RelayDeviceStore(running.state, running.trust);
      const headers = await relayHeaders(running, device, enrolled);
      const client = await connectDirect(running, child, { headers, clientCapabilities: ASKS });
      const ref = (await client.history())[0]?.items[0]?.ref ?? '';
      const { transferId } = await client.acceptedMedia(ref);
      for (const [seq, name] of ['authorized_keys.json', 'relay_devices.json'].entries()) {
        const file = join(running.state, name);
        const kept = readFileSync(file);
        writeFileSync(file, '{');
        try {
          expect(await client.readMedia(transferId, seq)).toEqual(refusal('busy'));
          expect(await client.beginMedia(ref)).toEqual(refusal('busy'));
          expect(await client.ask({ type: 'chat_media_list_request', before: ref })).toEqual(
            refusal('busy'),
          );
        } finally {
          writeFileSync(file, kept);
        }
        expect(await client.readMedia(transferId, seq)).toEqual(chunk());
      }
    },
    TIMEOUT,
  );

  async function relayHeaders(
    running: ComposerFixture,
    device: UnlockedIdentity,
    enrolled: RelayDeviceStore,
  ) {
    await enrolled.add(device.publicKeyRaw, 'device');
    const authority = new SecurePushStore(running.state, running.trust).captureAuthority(
      device.publicKeyRaw,
    );
    if (!authority) throw new Error('No relay authority');
    return {
      ...capability(running),
      [RELAY_CHAT_AUTHORITY_HEADER]: encodeRelayChatAuthority(authority),
    };
  }
});

test(
  'no log line, error or other frame holds anything of an image, its entry or its step',
  async () => {
    const marker = 'PLANTED_MARKER';
    const history = new History();
    const bytes = Buffer.concat([png(9, 9, 40_000), Buffer.from(marker)]);
    const item = { bytes, mediaType: 'image/png' };
    history.step(
      [item],
      { toolUseResult: { file: { filePath: `/tmp/${marker}.png` } } },
      {
        file_path: `/tmp/${marker}.png`,
      },
    );
    history.step([{ bytes: Buffer.from(`${marker}, and no image`), mediaType: 'image/png' }]);
    const { running, child, device } = await start({}, history);
    const client = await connectDirect(running, child, { device, clientCapabilities: ASKS });
    const [frame] = await client.history();
    const [good, bad] = frame?.items as [ChatMediaItem, ChatMediaItem];
    await client.fetchMedia(good);
    expect(await client.beginMedia(bad.ref)).toEqual(refusal('unsupported'));
    const { transferId, digest } = await client.acceptedMedia(good.ref);
    await client.readMedia(transferId, 9);
    expect(child.mediaLog).toEqual([
      `[Media] complete: ${bytes.length} bytes`,
      '[Media] refused: unsupported',
      '[Media] refused: malformed',
    ]);
    for (const text of child.mediaLog)
      for (const secret of [marker, good.ref, bad.ref, digest, transferId, good.entryUuid])
        expect(text).not.toContain(secret);
    const spelled = [marker, Buffer.from(marker).toString('base64')];
    const isImage = ({ type }: ChatMediaMessage) => type === 'chat_media_fetch_chunk';
    for (const message of client.media.filter((each) => !isImage(each)))
      for (const secret of spelled) expect(JSON.stringify(message)).not.toContain(secret);
    // The step itself is in the chat today.
    expect(client.texts.some((text) => text.includes(marker))).toBe(true);
    expect(readFileSync(fileOf(child), 'utf8')).toContain(marker);
  },
  TIMEOUT,
);

test(
  'a hub answers a direct client that it has no images',
  async () => {
    const { running, device } = await start();
    const child = { ...running.child('claude'), port: running.hubPort ?? 0 };
    const client = await connectDirect(running, child, { device, silent: true });
    await client.until(() => client.received.some(({ type }) => type === 'hello_ack'), 'the hub');
    await client.send(createHello('again', 'fixture client'));
    expect(await client.beginMedia('AAAA')).toEqual(refusal('unavailable'));
  },
  TIMEOUT,
);
