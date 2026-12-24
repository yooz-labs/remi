/** The previews of sent images: whose they are, how much is held, and that none is left over. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SentImages } from '../../src/lib/sent-images';
import type { ConnectionId } from '../../src/types';
import {
  type ImagePlatform,
  bytesAt,
  installImagePlatform,
  taggedPng,
} from '../helpers/image-platform';

const HOST = 'host' as ConnectionId;
let platform: ImagePlatform;
let hadDocument: PropertyDescriptor | undefined;
beforeEach(() => {
  hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const document = {};
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
  platform = installImagePlatform(document);
});
afterEach(() => {
  // Whatever became of an image, its full pixels are let go.
  expect(platform.bitmaps.closed).toBe(platform.bitmaps.opened);
  platform.restore();
  if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument);
  else Reflect.deleteProperty(globalThis, 'document');
});

const file = (name: string, bytes: Uint8Array = taggedPng(name)) =>
  new File([new Uint8Array(bytes)], name, { type: 'image/png' });
const settled = () => Bun.sleep(20);
const phases = (images: SentImages, message: string) =>
  images.all.get(message)?.map(({ phase }) => phase);

describe('SentImages', () => {
  test('a draft has none to show, and a message has its own in the order they were sent', async () => {
    const images = new SentImages(() => {});
    for (const name of ['a', 'b', 'c']) images.stage(name, HOST, 's', file(name));
    await settled();
    expect(images.all.size).toBe(0);
    images.take('one', ['a', 'b']);
    images.take('two', ['c']);
    expect(phases(images, 'one')).toEqual(['ready', 'ready']);
    for (const [message, index, name] of [
      ['one', 0, 'a'],
      ['one', 1, 'b'],
      ['two', 0, 'c'],
    ] as const)
      expect(await bytesAt(images.all.get(message)?.[index]?.url)).toEqual(taggedPng(name));
  });

  test('taking an image waits for nothing, and its preview comes later', async () => {
    let decode = () => {};
    platform.hold(new Promise<void>((done) => (decode = done)));
    const images = new SentImages(() => {});
    images.stage('a', HOST, 's', file('a'));
    images.take('one', ['a']);
    expect(phases(images, 'one')).toEqual(['waiting']);
    decode();
    await settled();
    expect(phases(images, 'one')).toEqual(['ready']);
  });

  test('without previews nothing is decoded and no URL is made until a message is opened', async () => {
    const images = new SentImages(() => {});
    images.eager = false;
    images.stage('a', HOST, 's', file('a'));
    images.stage('b', HOST, 's', file('b'));
    images.take('one', ['a']);
    images.take('two', ['b']);
    await settled();
    expect(platform.decoded).toEqual([]);
    expect(platform.urls.size).toBe(0);
    images.load('one');
    images.load('one');
    await settled();
    expect(platform.decoded).toEqual(['a']);
    expect([phases(images, 'one'), phases(images, 'two')]).toEqual([['ready'], ['waiting']]);
  });

  test('an image that cannot be decoded is lost, and the next one is made', async () => {
    platform.broken.add('bad');
    const images = new SentImages(() => {});
    images.stage('bad', HOST, 's', file('bad'));
    images.stage('good', HOST, 's', file('good'));
    images.take('one', ['bad', 'good']);
    await settled();
    expect(phases(images, 'one')).toEqual(['lost', 'ready']);
    expect(platform.urls.size).toBe(1);
  });

  test('an image is decoded to the size of its preview, and let go before it is encoded', async () => {
    const images = new SentImages(() => {});
    const png = (name: string, width: number, height: number) =>
      images.stage(name, HOST, 's', file(name, taggedPng(name, { width, height })));
    png('wide', 8000, 4000);
    png('tall', 1000, 8000);
    png('small', 300, 200);
    // A photo: its size stands behind a long segment and a fill byte.
    const photo = Buffer.alloc(3000);
    photo.writeUInt16BE(0xffd8, 0);
    photo.writeUInt16BE(0xffe1, 2);
    photo.writeUInt16BE(2000, 4);
    photo.writeUInt8(0xff, 2004);
    photo.writeUInt16BE(0xffc2, 2005);
    photo.writeUInt16BE(17, 2007);
    photo.writeUInt16BE(3000, 2010);
    photo.writeUInt16BE(4000, 2012);
    platform.actual.set('photo', { width: 4000, height: 3000 });
    images.stage('photo', HOST, 's', new File([photo], 'photo', { type: 'image/jpeg' }));
    images.take('one', ['wide', 'tall', 'small', 'photo']);
    await settled();
    expect(phases(images, 'one')).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(Object.fromEntries(platform.sizes)).toEqual({
      wide: '640x320',
      tall: '80x640',
      small: '300x200',
      photo: '640x480',
    });
    expect(platform.openAtEncode).toEqual([0, 0, 0, 0]);
  });

  test('an image that is given up while it is decoded lets go of its file, and is not encoded', async () => {
    let decode = () => {};
    platform.hold(new Promise<void>((done) => (decode = done)));
    const images = new SentImages(() => {}, taggedPng('a').length);
    images.stage('a', HOST, 's', file('a'));
    const entry = (Reflect.get(images, 'entries') as Map<string, { source: File | null }>).get('a');
    await settled();
    images.eager = false;
    images.stage('b', HOST, 's', file('b'));
    expect(entry?.source).toBeNull();
    decode();
    await settled();
    expect(platform.decoded).toEqual(['a']);
    expect(platform.bitmaps).toEqual({ opened: 1, closed: 1 });
    expect(platform.openAtEncode).toEqual([]);
  });

  test('over the budget the oldest goes first, and its URL is revoked', async () => {
    const size = taggedPng('a').length;
    let changes = 0;
    const images = new SentImages(() => changes++, size * 2);
    for (const name of ['a', 'b']) images.stage(name, HOST, 's', file(name));
    images.take('one', ['a', 'b']);
    await settled();
    const [oldest] = images.all.get('one') ?? [];
    changes = 0;
    images.stage('c', HOST, 's', file('c'));
    images.take('two', ['c']);
    expect(changes).toBeGreaterThan(0);
    await settled();
    expect(phases(images, 'one')).toEqual(['lost', 'ready']);
    expect(phases(images, 'two')).toEqual(['ready']);
    expect(platform.urls.size).toBe(2);
    expect(platform.urls.has(oldest?.url ?? '')).toBe(false);
  });

  test('a file that left while it waited for its turn is let go, and never decoded', async () => {
    let decode = () => {};
    platform.hold(new Promise<void>((done) => (decode = done)));
    const size = taggedPng('a').length;
    const images = new SentImages(() => {}, size * 2);
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const name of names) images.stage(name, HOST, 's', file(name));
    // What is held is in the budget. The queue has no way to a file but through its entry.
    const held = [...(Reflect.get(images, 'entries') as Map<string, { source: File | null }>)];
    expect(held.filter(([, { source }]) => source).map(([id]) => id)).toEqual(['e', 'f']);
    images.take('one', names);
    decode();
    await settled();
    expect(phases(images, 'one')).toEqual(['lost', 'lost', 'lost', 'lost', 'ready', 'ready']);
    expect(platform.decoded).toEqual(['e', 'f']);
  });

  test('files that wait for a tap count too', () => {
    const images = new SentImages(() => {}, taggedPng('a').length * 2);
    images.eager = false;
    for (const name of ['a', 'b', 'c']) images.stage(name, HOST, 's', file(name));
    images.take('one', ['a', 'b', 'c']);
    expect(phases(images, 'one')).toEqual(['lost', 'waiting', 'waiting']);
  });

  test('an image that is back on the draft belongs to the next message', async () => {
    const images = new SentImages(() => {});
    images.stage('a', HOST, 's', file('a'));
    images.take('one', ['a']);
    images.giveBack(['a']);
    images.forgetMessage('one');
    images.take('two', ['a']);
    await settled();
    expect([...images.all.keys()]).toEqual(['two']);
    expect(phases(images, 'two')).toEqual(['ready']);
    // Only what no message has can leave with the draft.
    images.discard('a');
    expect(platform.urls.size).toBe(1);
    images.giveBack(['a']);
    images.discard('a');
    expect(platform.urls.size).toBe(0);
  });

  test('a message, a session, a connection and everything take their URLs with them', async () => {
    const other = 'other' as ConnectionId;
    const images = new SentImages(() => {});
    images.stage('a', HOST, 's1', file('a'));
    images.stage('b', HOST, 's1', file('b'));
    images.stage('c', HOST, 's2', file('c'));
    images.stage('d', other, 's3', file('d'));
    images.stage('e', other, 's4', file('e'));
    for (const id of ['a', 'b', 'c', 'd', 'e']) images.take(`m-${id}`, [id]);
    await settled();
    const left = () => [...images.all.keys()];
    expect(platform.urls.size).toBe(5);
    images.forgetMessage('m-a');
    expect([platform.urls.size, left()]).toEqual([4, ['m-b', 'm-c', 'm-d', 'm-e']]);
    images.forgetSession('s1');
    expect([platform.urls.size, left()]).toEqual([3, ['m-c', 'm-d', 'm-e']]);
    images.forgetConnection(HOST);
    expect([platform.urls.size, left()]).toEqual([2, ['m-d', 'm-e']]);
    images.clear();
    expect([platform.urls.size, left()]).toEqual([0, []]);
  });

  test('a preview that was still being made when its session went leaves no URL', async () => {
    let decode = () => {};
    platform.hold(new Promise<void>((done) => (decode = done)));
    const images = new SentImages(() => {});
    images.stage('a', HOST, 's', file('a'));
    images.take('one', ['a']);
    await settled();
    images.forgetSession('s');
    decode();
    await settled();
    expect(platform.bitmaps).toEqual({ opened: 1, closed: 1 });
    expect(platform.urls.size).toBe(0);
    expect(images.all.size).toBe(0);
  });
});
