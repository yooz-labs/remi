/** Which images a Claude history gives, where each one is, and what is read back (ADR 0054). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChatMediaItem,
  type TranscriptContentMessage,
  type UUID,
  decodeChatMediaFrame,
} from '@remi/shared';
import { MessageAPI } from '../../src/api/message-api.ts';
import { startTranscriptWatcher } from '../../src/cli/transcript-watcher-setup.ts';
import { createClaudeTranscriptChat } from '../../src/harness/claude-chat.ts';
import type { HarnessMedia } from '../../src/harness/types.ts';
import { imageHeader } from '../../src/media/image-header.ts';
import type { TranscriptWatcher } from '../../src/transcript/index.ts';
import {
  History,
  type HistoryImage,
  imageBlock,
  jpeg,
  jpegOf,
  png,
  pngOf,
} from '../helpers/chat-media-history.ts';

const SESSION = '00112233-4455-4677-8899-aabbccddeeff' as UUID;
let directory: string;
let file: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'remi-transcript-media-'));
  file = join(directory, 'history.jsonl');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function load(text: string) {
  writeFileSync(file, text);
  const messages: TranscriptContentMessage[] = [];
  const chat = createClaudeTranscriptChat(SESSION, file);
  await chat.readHistory((message) => void messages.push(message));
  if (!chat.media) throw new Error('The history has no images');
  return { media: chat.media, messages, shown: messages.map((message) => message.entryUuid) };
}
const only = (media: HarnessMedia): ChatMediaItem => {
  const [item] = media.items;
  if (!item || media.items.length !== 1) throw new Error(`${media.items.length} images`);
  return item;
};
async function bytesOf(media: HarnessMedia, ref: string): Promise<HistoryImage> {
  const read = await media.read(ref);
  if (typeof read === 'string') throw new Error(read);
  return read;
}

describe('the images of a history', () => {
  test('tool results, a message of the person and one of the agent, with their places', async () => {
    const history = new History();
    const [one, two, own, made] = [png(640, 480), jpeg(1280, 720), png(20, 10), png(30, 40)];
    const asked = history.user('look at both');
    const step = history.step([pngOf(one), jpegOf(two)]);
    const call = history.entries[1] as { uuid: string };
    const said = history.says('two images');
    const alone = history.user([imageBlock(pngOf(own))]);
    const captioned = history.assistant([{ type: 'text', text: 'made' }, imageBlock(pngOf(made))]);
    const { media, shown } = await load(history.text);

    expect(shown).toEqual([asked.uuid, call.uuid, said.uuid, captioned.uuid]);
    const tool = (step['message'] as { content: Array<{ tool_use_id: string }> }).content[0]
      ?.tool_use_id;
    const common = { mediaType: 'image/png', ref: expect.any(String) };
    expect(media.items).toEqual([
      {
        ...common,
        entryUuid: step.uuid,
        at: step['timestamp'],
        origin: 'tool',
        byteLength: one.length,
        width: 640,
        height: 480,
        toolUseId: tool,
        afterEntryUuid: call.uuid,
      },
      {
        ...common,
        entryUuid: step.uuid,
        at: step['timestamp'],
        origin: 'tool',
        mediaType: 'image/jpeg',
        byteLength: two.length,
        width: 1280,
        height: 720,
        toolUseId: tool,
        afterEntryUuid: call.uuid,
      },
      {
        ...common,
        entryUuid: alone.uuid,
        at: alone['timestamp'],
        origin: 'person',
        byteLength: own.length,
        width: 20,
        height: 10,
        afterEntryUuid: said.uuid,
      },
      {
        ...common,
        entryUuid: captioned.uuid,
        at: captioned['timestamp'],
        origin: 'agent',
        byteLength: made.length,
        width: 30,
        height: 40,
        afterEntryUuid: said.uuid,
      },
    ] as ChatMediaItem[]);
    const read = await Promise.all(media.items.map(({ ref }) => bytesOf(media, ref)));
    const same = [one, two, own, made].map((bytes, at) =>
      bytes.equals(read[at]?.bytes ?? png(1, 1)),
    );
    expect(same).toEqual([true, true, true, true]);
    expect(new Set(media.items.map(({ ref }) => ref)).size).toBe(4);
  });

  test('a queued message of the person gives its image, and one of another agent does not', async () => {
    const history = new History();
    for (const kind of ['human', 'peer'])
      history.add('attachment', {
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          origin: { kind },
          prompt: [{ type: 'text', text: kind }, imageBlock(pngOf(png(9, 9)))],
        },
      });
    const { media } = await load(history.text);
    expect(only(media)).toMatchObject({ origin: 'person', width: 9 });
    expect((await bytesOf(media, only(media).ref)).bytes.length).toBe(only(media).byteLength);
  });

  test('nothing of an entry that the chat hides', async () => {
    const history = new History();
    const image = imageBlock(pngOf(png(8, 8)));
    history.user([image], { isMeta: true });
    history.step([pngOf(png(8, 8))], { isSidechain: true });
    history.user([{ type: 'text', text: '<system-reminder>x</system-reminder>' }, image]);
    history.user([image], { uuid: 'not-an-id' });
    history.add('summary', { summary: 'x', message: { content: [image] } });
    expect((await load(history.text)).media.items).toEqual([]);
  });

  test('an entry that is written twice counts once', async () => {
    const history = new History();
    history.step([pngOf(png(8, 8))]);
    const { media } = await load(history.text + history.text);
    expect(media.items).toHaveLength(1);
  });

  test('whatever a line holds, the text of the history arrives', async () => {
    const history = new History();
    const strange = [
      null,
      7,
      'x',
      { type: 'image' },
      { type: 'image', source: null },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 7 } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lGODlh' } },
      { type: 'tool_result', content: 'text' },
      { type: 'tool_result', tool_use_id: 7, content: [null, { type: 'image' }] },
    ];
    history.user(strange.slice(3), { timestamp: 'never', toolUseResult: 'x' });
    history.add('user', { message: null });
    const last = history.says('still here');
    const { media, shown } = await load(history.text);
    expect(media.items).toEqual([]);
    expect(shown).toEqual([last.uuid]);
  });

  test('a time that cannot be read is the one before it', async () => {
    const history = new History();
    const before = history.says('a');
    history.step([pngOf(png(8, 8))], { timestamp: 'yesterday' });
    const call = history.entries[1] as { timestamp: string };
    for (const timestamp of [
      '-000001-01-01T00:00:00.000Z',
      '+010000-01-01T00:00:00.000Z',
      null,
      {},
    ])
      history.user([imageBlock(pngOf(png(8, 8)))], { timestamp });
    const { media } = await load(history.text);
    expect(Date.parse(call.timestamp)).toBeGreaterThan(Date.parse(before['timestamp'] as string));
    expect(media.items.map((item) => item.at)).toEqual([
      call.timestamp,
      call.timestamp,
      call.timestamp,
      call.timestamp,
      call.timestamp,
    ]);
  });

  test('every item fits the contract, also with ids that it does not take', async () => {
    const history = new History();
    const image = imageBlock(pngOf(png(8, 8)));
    history.says('shown under an id that the contract does not take');
    (history.entries[0] as { uuid: string }).uuid = 'a\ud800';
    for (const id of ['', 'a\n', 'a\ud800', 'x'.repeat(201), 7, 'toolu_1'])
      history.user([{ type: 'tool_result', tool_use_id: id, content: [image] }]);
    const { media } = await load(history.text);
    expect(media.items.map(({ toolUseId }) => toolUseId)).toEqual([
      ...Array(5).fill(undefined),
      'toolu_1',
    ]);
    expect(media.items.map(({ afterEntryUuid }) => afterEntryUuid)).toEqual(
      Array(6).fill(undefined),
    );
    const frame = JSON.stringify({
      type: 'chat_media_items',
      id: SESSION,
      timestamp: '2026-12-24T12:00:00.000Z',
      sessionId: SESSION,
      requestId: null,
      items: media.items,
      final: true,
      more: false,
    });
    expect(decodeChatMediaFrame(frame)).not.toBeNull();
  });
});

describe('the size of an image', () => {
  test('comes from the first bytes, else from what the step says, else it is not there', async () => {
    const history = new History();
    const dimensions = { originalWidth: 4000, originalHeight: 3000 };
    const says = {
      file: { dimensions: { ...dimensions, displayWidth: 2000, displayHeight: 1500 } },
    };
    history.step([jpegOf(jpeg(300, 200, 50_000))]);
    history.step([jpegOf(jpeg(300, 200, 90_000))]);
    history.step([jpegOf(jpeg(300, 200, 90_000))], { toolUseResult: says });
    history.step([jpegOf(jpeg(300, 200, 90_000)), pngOf(png(5, 6))], { toolUseResult: says });
    // A header can say anything. What does not fit the contract is not announced.
    history.step([pngOf(png(2 ** 32 - 1, 9)), pngOf(png(2 ** 31 - 1, 9))]);
    history.step([jpegOf(jpeg(300, 200, 90_000))], {
      toolUseResult: { file: { dimensions: { displayWidth: 1.5, displayHeight: '2' } } },
    });
    const { media } = await load(history.text);
    expect(media.items.map(({ width, height }) => [width, height])).toEqual([
      [300, 200],
      [undefined, undefined],
      [2000, 1500],
      [undefined, undefined],
      [5, 6],
      [undefined, undefined],
      [2 ** 31 - 1, 9],
      [undefined, undefined],
    ]);
  });

  test('a header is read as far as it goes, and never beyond', () => {
    const whole = { png: png(7, 8), jpeg: jpeg(7, 8) };
    expect(imageHeader(whole.png)).toEqual({ mediaType: 'image/png', width: 7, height: 8 });
    expect(imageHeader(whole.jpeg)).toEqual({ mediaType: 'image/jpeg', width: 7, height: 8 });
    expect(imageHeader(jpeg(7, 8, 200_000))).toEqual({
      mediaType: 'image/jpeg',
      width: 7,
      height: 8,
    });
    for (const [length, bytes] of [
      [33, whole.png], // The end of its IHDR chunk.
      [21, whole.jpeg], // Where its first scan starts.
    ] as const)
      for (let cut = 0; cut < length; cut++) expect(imageHeader(bytes.subarray(0, cut))).toBeNull();
    for (const bytes of [
      png(0, 8),
      jpeg(8, 0),
      Buffer.from('GIF89a, and then some more of it'),
      Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0, 0]),
      Buffer.from([0xff, 0xd8, 0x00, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
    ])
      expect(imageHeader(bytes)).toBeNull();
  });

  test('a JPEG has one frame, and lengths that can be', () => {
    const start = [0xff, 0xd8];
    const frame = (side: number, length = 11, components = 1) => [
      ...[0xff, 0xc0, 0, length, 8, 0, side, 0, side, components, 1, 0x11, 0],
      ...Array(Math.max(0, length - 11)).fill(0),
    ];
    const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 3];
    const of = (...parts: number[][]) => imageHeader(Buffer.from([start, ...parts, scan].flat()));
    const comment = [0xff, 0xfe, 0, 4, 1, 2];
    expect(of(frame(7))).toEqual({ mediaType: 'image/jpeg', width: 7, height: 7 });
    expect(of(comment, frame(7, 17, 3), comment)).toMatchObject({ width: 7 });
    for (const parts of [
      [],
      [frame(1), frame(200)],
      [frame(7, 2)],
      [frame(7, 10)],
      [frame(7, 12)],
      [frame(7, 11, 3)],
      [frame(7, 8, 0)],
      [[0xff, 0xfe, 0, 1], frame(7)],
      [[0xff, 0xfe, 0, 0], frame(7)],
      [[0xff, 0xd8], frame(7)],
      [[0xff, 0xd0], frame(7)],
      [[0xff, 0x01], frame(7)],
      [frame(7), [0xff, 0xd9]],
      ...[0, 1, 2, 6, 7, 9, 65535].map((length) => [
        frame(7),
        [0xff, 0xda, length >> 8, length & 255, 1, 1, 0, 0, 63, 0],
      ]),
      [frame(7), [0xff, 0xda, 0, 6, 0, 0, 63, 0]],
    ])
      expect(of(...parts)).toBeNull();
  });
});

describe('reading one image back', () => {
  test('a made-up ref, one of another history and a path are gone', async () => {
    const other = new History();
    other.step([pngOf(png(8, 8))]);
    const foreign = only((await load(other.text)).media).ref;
    const history = new History();
    history.step([pngOf(png(8, 8))]);
    const { media } = await load(history.text);
    const { ref } = only(media);
    const flipped = Buffer.from(ref, 'base64url');
    flipped.writeUInt16BE(9, 18);
    for (const bad of [foreign, flipped.toString('base64url'), `${ref}A`, '', '/etc/passwd'])
      expect(await media.read(bad)).toBe('gone');
    expect(await bytesOf(media, ref)).toMatchObject({ mediaType: 'image/png' });
  });

  test('a history that was replaced, cut or removed never gives another image', async () => {
    const history = new History();
    history.step([pngOf(png(8, 8, 400))]);
    const { media } = await load(history.text);
    const { ref } = only(media);

    // The same length and the same place, and another entry.
    const other = new History();
    other.entries.push(...history.entries.map((entry) => ({ ...entry })));
    (other.entries[1] as { uuid: string }).uuid = SESSION;
    expect(other.text.length).toBe(history.text.length);
    for (const text of [other.text, `x${history.text}`, history.text.slice(0, -40)]) {
      writeFileSync(file, text);
      expect(await media.read(ref)).toBe('gone');
    }
    // Written again in the same file, what it was made from is still good.
    writeFileSync(file, history.text);
    expect(await bytesOf(media, ref)).toMatchObject({ mediaType: 'image/png' });
    expect(media.isCurrent()).toBe(true);

    // Another file with the same text, a link to the file itself, and a pipe that nobody writes.
    const kept = join(directory, 'kept');
    renameSync(file, kept);
    const swaps = {
      copy: () => writeFileSync(file, history.text),
      link: () => symlinkSync(kept, file),
      directory: () => mkdirSync(file),
      pipe: () => expect(Bun.spawnSync(['mkfifo', file]).exitCode).toBe(0),
    };
    for (const [what, swap] of Object.entries(swaps)) {
      swap();
      expect([what, media.isCurrent()]).toEqual([what, false]);
      expect([what, await media.read(ref)]).toEqual([what, 'gone']);
      rmSync(file, { recursive: true });
      expect(await media.read(ref)).toBe('gone');
    }
    renameSync(kept, file);
    expect(media.isCurrent()).toBe(true);
    expect(await bytesOf(media, ref)).toMatchObject({ mediaType: 'image/png' });
  });

  test('a line of the same length in the same place, with another image or hidden, is gone', async () => {
    const history = new History();
    const step = history.step([pngOf(png(8, 8, 400))]);
    const { media } = await load(history.text);
    const { ref } = only(media);
    const [result] = (step['message'] as { content: [{ content: unknown }] }).content;
    const { content } = result;
    const texts = [history.text.replaceAll('"isSidechain":false', '"isSidechain":true ')];
    result.content = [imageBlock(pngOf(png(8, 8, 400)))];
    texts.push(history.text);
    result.content = content;
    for (const text of texts) {
      expect(text).not.toBe(history.text);
      expect(text.length).toBe(history.text.length);
      writeFileSync(file, text);
      expect(media.isCurrent()).toBe(true);
      expect(await media.read(ref)).toBe('gone');
    }
    writeFileSync(file, history.text);
    expect(await bytesOf(media, ref)).toMatchObject({ mediaType: 'image/png' });
  });

  test('a line that comes in parts is read to its end', async () => {
    const history = new History();
    const bytes = png(8, 8, 40_000);
    history.says('before');
    history.step([pngOf(bytes)]);
    const { media } = await load(history.text);
    const handle = await open(file);
    const methods = Object.getPrototypeOf(handle) as { read: (...args: unknown[]) => unknown };
    await handle.close();
    const { read } = methods;
    let parts = 0;
    // A read may give less than it was asked for.
    methods.read = function (buffer, offset, length, position) {
      parts += 1;
      return read.call(this, buffer, offset, Math.min(Number(length), 5000), position);
    };
    try {
      expect(bytes.equals((await bytesOf(media, only(media).ref)).bytes)).toBe(true);
    } finally {
      methods.read = read;
    }
    expect(parts).toBeGreaterThan(5);
  });

  test('base64 counts only with its padding and its own alphabet', async () => {
    // The lengths of the three images leave 0, 1 and 2 bytes over.
    const images = [0, 1, 2].map((over) => {
      const bytes = png(8, 8, 300);
      return Buffer.concat([bytes, Buffer.alloc(3 - (bytes.length % 3) + over)]);
    });
    const right = images.map((bytes) => bytes.toString('base64'));
    const [none, two, one] = right as [string, string, string];
    expect(right.map((data) => data.match(/=*$/)?.[0])).toEqual(['', '==', '=']);
    const at = (data: string, text: string, skip = 0) =>
      `${data.slice(0, 100)}${text}${data.slice(100 + skip)}`;
    const wrong = [
      ...['!', ' ', '\n', '='].flatMap((text) => right.map((data) => at(data, text))),
      ...['-', '_', '!', '='].flatMap((text) => right.map((data) => at(data, text, 1))),
      `${none}=`,
      `${none}====`,
      two.slice(0, -1),
      two.slice(0, -2),
      one.slice(0, -1),
      `${one}=`,
    ];
    const history = new History();
    for (const data of [...right, ...wrong])
      history.user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]);
    const { media } = await load(history.text);
    const reads = await Promise.all(media.items.map(({ ref }) => media.read(ref)));
    const verdicts: string[] = reads.map((each) => (typeof each === 'string' ? each : 'read'));
    expect(verdicts).toEqual([...right.map(() => 'read'), ...wrong.map(() => 'unsupported')]);
  });

  test('a line over 16 MiB is not read, and one image in it is still announced', async () => {
    const history = new History();
    history.step([pngOf(png(8, 8))], { padding: ' '.repeat(16 * 1024 * 1024) });
    const { media } = await load(history.text);
    expect(await media.read(only(media).ref)).toBe('too_large');
  });

  test('an image over 10 MiB is too large, and text that is not base64 is unsupported', async () => {
    const history = new History();
    history.step([pngOf(png(8, 8, 10 * 1024 * 1024))]);
    const image = imageBlock(pngOf(png(8, 8, 300)));
    const source = image['source'] as { data: string };
    source.data = `${source.data.slice(0, 200)}!!!!${source.data.slice(204)}`;
    history.user([image]);
    const { media } = await load(history.text);
    const [large, broken] = media.items;
    expect(large?.byteLength).toBeGreaterThan(10 * 1024 * 1024);
    expect(await media.read(large?.ref ?? '')).toBe('too_large');
    expect(await media.read(broken?.ref ?? '')).toBe('unsupported');
  });
});

describe('the live history', () => {
  test('gives new images once, after the text of their read, and with the right place', async () => {
    const history = new History();
    const said = history.says('before');
    history.step([pngOf(png(8, 8)), pngOf(png(9, 9))]);
    writeFileSync(file, history.text);
    const order: string[] = [];
    const seen: Array<{ media: HarnessMedia; items: readonly ChatMediaItem[] }> = [];
    const watchers = new Map<UUID, TranscriptWatcher>();
    startTranscriptWatcher(
      {
        transcriptWatchers: watchers,
        onMedia: (sessionId, media, items) => {
          order.push('images');
          seen.push({ media, items });
          expect(sessionId).toBe(SESSION);
        },
      },
      SESSION,
      file,
      new MessageAPI({ sessionId: SESSION }),
      (message) => void order.push(message.type),
    );
    const watcher = watchers.get(SESSION);
    try {
      await Bun.sleep(1);
      const text = 'transcript_content';
      expect(order).toEqual([text, text, 'images']);
      expect(seen[0]?.items.map(({ width }) => width)).toEqual([8, 9]);

      const added = new History();
      const reply = added.says('live');
      added.step([pngOf(png(10, 10))]);
      appendFileSync(file, added.text);
      await watcher?.forceRead();
      await Bun.sleep(1);
      expect(order).toEqual([text, text, 'images', text, text, 'images']);
      expect(seen[1]?.items).toHaveLength(1);
      expect(seen[1]?.items[0]).toMatchObject({
        width: 10,
        afterEntryUuid: added.entries[1]?.['uuid'] as string,
      });
      expect([said.uuid, reply.uuid]).not.toContain(seen[1]?.items[0]?.afterEntryUuid);
      // One index of the whole history, and its places are right behind the first read too.
      const { media } = seen[1] ?? {};
      if (!media) throw new Error('No live history');
      expect(media).toBe(seen[0]?.media as HarnessMedia);
      expect(media.items).toHaveLength(3);
      for (const { ref } of media.items)
        expect((await bytesOf(media, ref)).bytes.length).toBe(media.item(ref)?.byteLength ?? 0);
    } finally {
      watcher?.stop();
    }
  });
});
