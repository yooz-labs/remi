/**
 * Unit tests for ChatMediaStore: batch ordering, memory budget, object URL lifecycle,
 * pixel-decode failure handling, viewport visibility, One line mode, and reconnect recovery.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaItem,
  type ChatMediaRequest,
  generateId,
} from '@remi/shared';
import { ChatMediaClient } from '../../src/lib/chat-media-client';
import { ChatMediaStore } from '../../src/lib/chat-media-store';
import type { ConnectionId } from '../../src/types';
import {
  type ImagePlatform,
  bytesAt,
  installImagePlatform,
  taggedPng,
} from '../helpers/image-platform';

const CONN = 'host:19500' as ConnectionId;
const CONN_2 = 'other:19500' as ConnectionId;
const SESSION = '00112233-4455-7677-8899-aabbccddeeff';
const SESSION_2 = '99112233-4455-7677-8899-aabbccddeeff';
const BINDING = { harness: 'claude', harnessSessionId: '11112233-4455-7677-8899-aabbccddeeff' };
const GEN = Object.freeze({ g: 1 });

let platform: ImagePlatform;
let hadDocument: PropertyDescriptor | undefined;

beforeEach(() => {
  hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const document = {};
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
  platform = installImagePlatform(document);
});

afterEach(() => {
  expect(platform.bitmaps.closed).toBe(platform.bitmaps.opened);
  platform.restore();
  if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument);
  else Reflect.deleteProperty(globalThis, 'document');
});

const item = (ref: string, more: Partial<ChatMediaItem> = {}): ChatMediaItem => ({
  ref,
  entryUuid: '00000002-4455-4677-8899-aabbccddeeff',
  at: '2026-12-24T12:00:00.000Z',
  origin: 'tool',
  mediaType: 'image/png',
  byteLength: 200,
  width: 640,
  height: 400,
  afterEntryUuid: '00000001-4455-4677-8899-aabbccddeeff',
  ...more,
});

function makeRig(options: { maxBytes?: number; leaveGraceMs?: number; mode?: 'direct' | 'relay' } = {}) {
  const sent: ChatMediaRequest[] = [];
  let changes = 0;
  const store = new ChatMediaStore(() => changes++, {
    ...(options.maxBytes !== undefined && { maxBytes: options.maxBytes }),
    leaveGraceMs: options.leaveGraceMs ?? 20,
  });
  const client = new ChatMediaClient(
    {
      mode: options.mode ?? 'relay',
      send: (req) => {
        sent.push(req);
        return true;
      },
    },
    {
      onItems: (sid, update) => store.applyItems(CONN, sid, update),
      onListState: (sid, state) => store.applyListState(CONN, sid, state),
      onFetchStatus: (sid, ref, status) => store.applyFetchStatus(CONN, sid, ref, status),
      onFetched: (sid, fetched) => {
        void store.applyFetched(CONN, sid, fetched);
      },
      onSessionReset: (sid) => store.handleSessionReset(CONN, sid),
      onDisconnected: () => store.disconnectConnection(CONN),
      onSessionReady: (sid) => store.sessionReady(CONN, sid),
    },
  );
  store.attachClient(CONN, client);
  if ((options.mode ?? 'relay') === 'relay') {
    client.hello({ sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] }, null, GEN);
  }
  client.hello(
    { sessionId: SESSION, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY], attachState: 'attached' },
    BINDING,
    GEN,
  );
  return {
    store,
    client,
    sent,
    get changes() {
      return changes;
    },
  };
}

describe('ChatMediaStore', () => {
  test('assembles multi-frame load, older list, and live items in true history order', () => {
    const { store } = makeRig();
    const loadId = generateId();
    // Load arrives newest frame first: frame 0 has [3, 4], frame 1 has [1, 2] with final: true, more: true.
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: loadId,
      items: [item('r3'), item('r4')],
      final: false,
      more: false,
    });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: loadId,
      items: [item('r1'), item('r2')],
      final: true,
      more: true,
    });
    const afterLoad = store.snapshot.get(SESSION);
    expect(afterLoad?.items.map((each) => each.ref)).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(afterLoad?.hasMore).toBe(true);

    // Live item appends at the end.
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('r5')],
      final: true,
      more: false,
    });
    expect(store.snapshot.get(SESSION)?.items.map((each) => each.ref)).toEqual([
      'r1',
      'r2',
      'r3',
      'r4',
      'r5',
    ]);

    // Older list prepends before r1 and clears hasMore.
    const listId = generateId();
    store.applyItems(CONN, SESSION, {
      kind: 'list',
      requestId: listId,
      items: [item('r0')],
      final: true,
      more: false,
    });
    const afterList = store.snapshot.get(SESSION);
    expect(afterList?.items.map((each) => each.ref)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
    expect(afterList?.hasMore).toBe(false);
  });

  test('stores verified bytes with accepted metadata, and marks corrupt pixels unsupported', async () => {
    const { store } = makeRig();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('good', { width: 10, height: 10, mediaType: 'image/png' }), item('bad')],
      final: true,
      more: false,
    });

    const goodBytes = taggedPng('good');
    await store.applyFetched(CONN, SESSION, {
      ref: 'good',
      bytes: new Uint8Array(goodBytes),
      mediaType: 'image/jpeg',
      width: 1280,
      height: 720,
      byteLength: goodBytes.length,
    });
    const good = store.snapshot.get(SESSION)?.items.find((each) => each.ref === 'good');
    expect(good).toMatchObject({
      phase: 'ready',
      mediaType: 'image/jpeg',
      width: 1280,
      height: 720,
    });
    expect(await bytesAt(good?.url)).toEqual(goodBytes);
    expect(platform.urls.size).toBe(1);

    // Corrupt pixels (passes SHA-256 on wire, fails browser decode) -> unsupported, no URL.
    platform.broken.add('image');
    const badBytes = taggedPng('bad');
    await store.applyFetched(CONN, SESSION, {
      ref: 'bad',
      bytes: new Uint8Array(badBytes),
      mediaType: 'image/png',
      width: 100,
      height: 100,
      byteLength: badBytes.length,
    });
    const bad = store.snapshot.get(SESSION)?.items.find((each) => each.ref === 'bad');
    expect(bad).toMatchObject({ phase: 'unsupported', url: null });
    expect(platform.urls.size).toBe(1);
  });

  test('never holds more than its memory limit and revokes evicted object URLs', async () => {
    const sample = taggedPng('a');
    const { store } = makeRig({ maxBytes: sample.length * 2 });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('a'), item('b'), item('c')],
      final: true,
      more: false,
    });

    for (const ref of ['a', 'b']) {
      const bytes = new Uint8Array(taggedPng(ref));
      await store.applyFetched(CONN, SESSION, {
        ref,
        bytes,
        mediaType: 'image/png',
        width: 100,
        height: 100,
        byteLength: bytes.length,
      });
    }
    const urlA = store.snapshot.get(SESSION)?.items[0]?.url;
    expect(store.urlCount).toBe(2);
    expect(store.bytesHeld).toBeLessThanOrEqual(sample.length * 2);

    // Adding 'c' evicts oldest ('a') and revokes its URL.
    const bytesC = new Uint8Array(taggedPng('c'));
    await store.applyFetched(CONN, SESSION, {
      ref: 'c',
      bytes: bytesC,
      mediaType: 'image/png',
      width: 100,
      height: 100,
      byteLength: bytesC.length,
    });
    expect(store.urlCount).toBe(2);
    expect(store.bytesHeld).toBeLessThanOrEqual(sample.length * 2);
    expect(platform.urls.has(urlA ?? '')).toBe(false);
    expect(store.snapshot.get(SESSION)?.items[0]).toMatchObject({ ref: 'a', phase: 'idle', url: null });
    expect(store.snapshot.get(SESSION)?.items[2]).toMatchObject({ ref: 'c', phase: 'ready' });
  });

  test('One line loads nothing on visibility until an explicit tap', () => {
    const { store, sent } = makeRig();
    store.eager = false;
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('r1')],
      final: true,
      more: false,
    });
    store.setVisible(SESSION, 'r1', true);
    expect(sent).toEqual([]);
    store.loadNow(SESSION, 'r1');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'r1' });
  });

  test('leaving screen for more than a moment stops unstarted queued fetches', async () => {
    const { store, client, sent } = makeRig({ leaveGraceMs: 25, mode: 'relay' });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('r1'), item('r2')],
      final: true,
      more: false,
    });
    // r1 starts immediately (relay limit = 1); r2 waits in queue.
    store.setVisible(SESSION, 'r1', true);
    store.setVisible(SESSION, 'r2', true);
    expect(client.activeCount).toBe(1);
    expect(client.queuedCount).toBe(1);

    // r2 leaves screen and stays away past grace window -> unqueued.
    store.setVisible(SESSION, 'r2', false);
    await Bun.sleep(45);
    expect(client.queuedCount).toBe(0);
    expect(client.activeCount).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test('reconnect re-asks for visible open tiles automatically', async () => {
    const { store, client, sent } = makeRig();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('r1')],
      final: true,
      more: false,
    });
    store.setVisible(SESSION, 'r1', true);
    expect(sent).toHaveLength(1);

    // Disconnect drops transfer and resets to idle.
    client.disconnect();
    expect(store.snapshot.get(SESSION)?.items[0]?.phase).toBe('idle');

    // Reconnect on new generation -> visible open tile asks again!
    const gen2 = Object.freeze({ g: 2 });
    client.hello({ sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] }, null, gen2);
    client.hello(
      { sessionId: SESSION, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY], attachState: 'attached' },
      BINDING,
      gen2,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'r1' });
  });

  test('session removal, machine removal, sign-out and mid-decode removal leave zero object URLs', async () => {
    const { store } = makeRig();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('a')],
      final: true,
      more: false,
    });
    store.applyItems(CONN_2, SESSION_2, {
      kind: 'load',
      requestId: generateId(),
      items: [item('b')],
      final: true,
      more: false,
    });

    for (const [conn, sid, ref] of [
      [CONN, SESSION, 'a'],
      [CONN_2, SESSION_2, 'b'],
    ] as const) {
      const bytes = new Uint8Array(taggedPng(ref));
      await store.applyFetched(conn, sid, {
        ref,
        bytes,
        mediaType: 'image/png',
        width: 100,
        height: 100,
        byteLength: bytes.length,
      });
    }
    expect(platform.urls.size).toBe(2);

    store.forgetSession(SESSION);
    expect(platform.urls.size).toBe(1);
    expect(store.snapshot.has(SESSION)).toBe(false);

    store.forgetConnection(CONN_2);
    expect(platform.urls.size).toBe(0);
    expect(store.bytesHeld).toBe(0);

    // Mid-decode session removal leaves zero URLs.
    let releaseDecode = () => {};
    platform.hold(new Promise<void>((resolve) => (releaseDecode = resolve)));
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('c')],
      final: true,
      more: false,
    });
    const bytesC = new Uint8Array(taggedPng('c'));
    const decoding = store.applyFetched(CONN, SESSION, {
      ref: 'c',
      bytes: bytesC,
      mediaType: 'image/png',
      width: 100,
      height: 100,
      byteLength: bytesC.length,
    });
    await Bun.sleep(10);
    store.clear();
    releaseDecode();
    await decoding;
    expect(platform.urls.size).toBe(0);
    expect(store.bytesHeld).toBe(0);
  });
});
