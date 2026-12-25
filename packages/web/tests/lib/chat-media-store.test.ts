/**
 * Unit tests for ChatMediaStore (ADR 0054):
 * - 64 MB history file cache with LRU eviction of off-screen/unopened items, keeping visible and
 *   open-dialog images, separate from SentImages, and stale-decode ownership safety (Decision A)
 * - Open dialog protection, dropped re-fetch, and reconnect once-per-connection fetch (Decision B)
 * - Multi-frame mid-history gap paging across 3 pages + empty-page termination (Decision D)
 * - Anchor settlement requiring both transcript_load_complete and final load frame, plus
 *   Clear Messages keeping pending entries while hiding old/anchorless rows (Decision E)
 * - Per-ref notifications without structural re-renders, One line, and zero URL leaks.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaItem,
  type ChatMediaRequest,
  generateId,
} from '@remi/shared';
import { ChatMediaClient, type ChatMediaFetched } from '../../src/lib/chat-media-client';
import { ChatMediaStore } from '../../src/lib/chat-media-store';
import { SentImages } from '../../src/lib/sent-images';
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

function fetchedOf(
  ref: string,
  bytes: Uint8Array<ArrayBuffer>,
  more: Partial<ChatMediaFetched> = {},
): ChatMediaFetched {
  return {
    ref,
    bytes,
    mediaType: 'image/png',
    width: 100,
    height: 100,
    byteLength: bytes.length,
    ...more,
  };
}

function makeRig(
  options: {
    maxBytes?: number;
    leaveGraceMs?: number;
    mode?: 'direct' | 'relay';
  } = {},
) {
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
      onLoadRefused: (sid, reqId, code) => store.applyLoadRefused(CONN, sid, reqId, code),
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
    client.hello(
      { sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] },
      null,
      GEN,
    );
  }
  client.hello(
    {
      sessionId: SESSION,
      protocolVersion: 1,
      capabilities: [CHAT_MEDIA_CAPABILITY],
      attachState: 'attached',
    },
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
  test('a closed gap leaves the images older than the first one reachable', () => {
    const { store, client, sent } = makeRig();
    const loadId = generateId();
    client.noteTranscriptLoad(SESSION, loadId);
    const apply = (kind: 'load' | 'live' | 'list', refs: string[], more: boolean) =>
      client.receive({
        type: 'chat_media_items',
        id: generateId(),
        timestamp: new Date().toISOString(),
        sessionId: SESSION,
        requestId: kind === 'live' ? null : kind === 'load' ? loadId : (sent.at(-1)?.id ?? ''),
        items: refs.map((ref) => item(ref)),
        final: true,
        more,
      });
    apply('load', ['r10', 'r11'], true);
    apply('live', ['r20', 'r21'], true);
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: 'chat_media_list_request', before: 'r20' });
    apply('list', ['r12', 'r13'], true);
    expect(store.loadOlder(SESSION)).toBe(true);
    // Nothing new: the gap is closed, and the beginning is still open.
    apply('list', ['r10', 'r11'], true);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(true);
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(store.snapshot.get(SESSION)?.items.map(({ ref }) => ref)).toEqual([
      'r10', 'r11', 'r12', 'r13', 'r20', 'r21',
    ]);
    apply('list', ['r8', 'r9'], false);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(false);
    expect(store.snapshot.get(SESSION)?.items[0]?.ref).toBe('r8');
  });

  test('a tile that stays mounted while its session changes the connection still loads', () => {
    const { store } = makeRig();
    const load = (connection: ConnectionId) =>
      store.applyItems(connection, SESSION, {
        kind: 'load', requestId: generateId(), items: [item('a')], final: true, more: false,
      });
    load(CONN);
    let told = 0;
    store.subscribeItem(SESSION, 'a', () => told++);
    store.setVisible(SESSION, 'a', true);
    const other = 'other-connection' as ConnectionId;
    const asked: string[] = [];
    store.attachClient(other, {
      requestFetch: (_session: string, ref: string) => asked.push(ref) > 0,
      cancelSession: () => {},
    } as unknown as ChatMediaClient);
    load(other);
    expect(asked).toEqual(['a']);
    told = 0;
    store.applyFetchStatus(other, SESSION, 'a', 'loading');
    expect(told).toBe(1);
  });

  test('pages a mid-history gap across three multi-frame pages with more to the end, and stops when a page adds nothing new', () => {
    const { store, client, sent } = makeRig();
    const sendListFrames = (
      listReqId: string,
      frames: ReadonlyArray<{ refs: readonly string[]; final: boolean; more: boolean }>,
    ) => {
      for (const frame of frames) {
        client.receive({
          type: 'chat_media_items',
          id: generateId(),
          timestamp: new Date().toISOString(),
          sessionId: SESSION,
          requestId: listReqId,
          items: frame.refs.map((ref) => item(ref)),
          final: frame.final,
          more: frame.more,
        });
      }
    };

    // Initial history: [r1, r2]
    const loadId = generateId();
    client.noteTranscriptLoad(SESSION, loadId);
    client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: loadId,
      items: [item('r1'), item('r2')],
      final: true,
      more: false,
    });

    // Live burst leaves a gap between r2 and r101 (2 frames newest-first, more: true).
    client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: null,
      items: [item('r103'), item('r104')],
      final: false,
      more: false,
    });
    client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: null,
      items: [item('r101'), item('r102')],
      final: true,
      more: true,
    });
    expect(store.snapshot.get(SESSION)?.items.map((v) => v.ref)).toEqual([
      'r1',
      'r2',
      'r101',
      'r102',
      'r103',
      'r104',
    ]);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(true);

    // Page 1: asks before r101, arrives in 2 frames with more: true.
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[0]).toMatchObject({ type: 'chat_media_list_request', before: 'r101' });
    sendListFrames(sent[0]?.id ?? '', [
      { refs: ['r83', 'r84'], final: false, more: false },
      { refs: ['r81', 'r82'], final: true, more: true },
    ]);
    expect(store.snapshot.get(SESSION)?.items.map((v) => v.ref)).toEqual([
      'r1',
      'r2',
      'r81',
      'r82',
      'r83',
      'r84',
      'r101',
      'r102',
      'r103',
      'r104',
    ]);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(true);

    // Page 2: advances cursor to r81 (NOT r101!), arrives in 2 frames with more: true.
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[1]).toMatchObject({ type: 'chat_media_list_request', before: 'r81' });
    sendListFrames(sent[1]?.id ?? '', [
      { refs: ['r63', 'r64'], final: false, more: false },
      { refs: ['r61', 'r62'], final: true, more: true },
    ]);
    expect(store.snapshot.get(SESSION)?.items.map((v) => v.ref)).toEqual([
      'r1',
      'r2',
      'r61',
      'r62',
      'r63',
      'r64',
      'r81',
      'r82',
      'r83',
      'r84',
      'r101',
      'r102',
      'r103',
      'r104',
    ]);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(true);

    // Page 3: advances cursor to r61, closes the gap with more: false.
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[2]).toMatchObject({ type: 'chat_media_list_request', before: 'r61' });
    sendListFrames(sent[2]?.id ?? '', [
      { refs: ['r43', 'r44'], final: false, more: false },
      { refs: ['r41', 'r42'], final: true, more: false },
    ]);
    expect(store.snapshot.get(SESSION)?.items.map((v) => v.ref)).toEqual([
      'r1',
      'r2',
      'r41',
      'r42',
      'r43',
      'r44',
      'r61',
      'r62',
      'r63',
      'r64',
      'r81',
      'r82',
      'r83',
      'r84',
      'r101',
      'r102',
      'r103',
      'r104',
    ]);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(false);

    // A page that brings nothing new (all duplicates) ends "Show older images" even if more: true.
    client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: null,
      items: [item('r201')],
      final: true,
      more: true,
    });
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(true);
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[3]).toMatchObject({ type: 'chat_media_list_request', before: 'r201' });
    sendListFrames(sent[3]?.id ?? '', [{ refs: ['r103', 'r104'], final: true, more: true }]);
    expect(store.snapshot.get(SESSION)?.hasMore).toBe(false);
  });

  test('load refusal ends the batch and exposes Show older images to ask again', () => {
    const { store, sent } = makeRig();
    const loadId = generateId();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: loadId,
      items: [item('p3'), item('p4')],
      final: false,
      more: false,
    });
    store.applyLoadRefused(CONN, SESSION, loadId, 'unavailable');
    const snap = store.snapshot.get(SESSION);
    expect(snap?.hasMore).toBe(true);
    expect(snap?.moreError).toBe(true);
    expect(snap?.loadingMore).toBe(false);
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[0]).toMatchObject({ type: 'chat_media_list_request', before: 'p3' });
  });

  test('stores verified bytes with accepted metadata, marks corrupt pixels unsupported, and does not trigger structural change', async () => {
    const rig = makeRig();
    const { store } = rig;
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('good', { width: 10, height: 10, mediaType: 'image/png' }), item('bad')],
      final: true,
      more: false,
    });
    const structChangesBefore = rig.changes;
    let goodNotifications = 0;
    let badNotifications = 0;
    const unsubGood = store.subscribeItem(SESSION, 'good', () => goodNotifications++);
    const unsubBad = store.subscribeItem(SESSION, 'bad', () => badNotifications++);

    store.applyFetchStatus(CONN, SESSION, 'good', 'loading');
    const goodBytes = taggedPng('good');
    await store.applyFetched(
      CONN,
      SESSION,
      fetchedOf('good', new Uint8Array(goodBytes), {
        mediaType: 'image/jpeg',
        width: 1280,
        height: 720,
      }),
    );
    const good = store.getItem(SESSION, 'good');
    expect(good).toMatchObject({
      phase: 'ready',
      mediaType: 'image/jpeg',
      width: 1280,
      height: 720,
    });
    expect(await bytesAt(good?.url)).toEqual(goodBytes);
    expect(platform.urls.size).toBe(1);
    expect(rig.changes).toBe(structChangesBefore);
    expect(goodNotifications).toBe(2);
    expect(badNotifications).toBe(0);

    platform.broken.add('image');
    const badBytes = taggedPng('bad');
    await store.applyFetched(CONN, SESSION, fetchedOf('bad', new Uint8Array(badBytes)));
    const bad = store.getItem(SESSION, 'bad');
    expect(bad).toMatchObject({ phase: 'unsupported', url: null });
    expect(platform.urls.size).toBe(1);
    expect(rig.changes).toBe(structChangesBefore);
    expect(badNotifications).toBe(1);
    unsubGood();
    unsubBad();
  });

  test('finished history cache drops off-screen LRU above limit, keeps visible and open-dialog images, and stays separate from SentImages', async () => {
    const sample = taggedPng('a', { width: 20, height: 20 });
    const limit = sample.length * 2;
    const sentImages = new SentImages(() => {}, limit);
    const { store, sent } = makeRig({ maxBytes: limit, mode: 'direct' });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('h1'), item('h2'), item('h3'), item('h4')],
      final: true,
      more: false,
    });

    // SentImages has its own independent budget: staging sent previews never drops history images.
    sentImages.stage('s1', CONN, SESSION, new File([new Uint8Array(sample)], 's1', { type: 'image/png' }));
    sentImages.stage('s2', CONN, SESSION, new File([new Uint8Array(sample)], 's2', { type: 'image/png' }));
    sentImages.take('req-1', ['s1', 's2']);
    await Bun.sleep(20);
    expect(sentImages.all.get('req-1')?.map((v) => v.phase)).toEqual(['ready', 'ready']);

    // Finish h1 (off-screen), h2 (on-screen), h3 (open in dialog) -> h1 is dropped, h2 and h3 stay.
    await store.applyFetched(CONN, SESSION, fetchedOf('h1', new Uint8Array(sample)));
    const urlH1 = store.getItem(SESSION, 'h1')?.url;
    await store.applyFetched(CONN, SESSION, fetchedOf('h2', new Uint8Array(sample)));
    store.setVisible(SESSION, 'h2', true);
    await store.applyFetched(CONN, SESSION, fetchedOf('h3', new Uint8Array(sample)));
    store.setDialogOpen(SESSION, 'h3');

    expect(store.getItem(SESSION, 'h1')?.phase).toBe('idle');
    expect(platform.urls.has(urlH1 ?? '')).toBe(false);
    expect(store.getItem(SESSION, 'h2')?.phase).toBe('ready');
    expect(store.getItem(SESSION, 'h3')?.phase).toBe('ready');
    // SentImages previews were NOT evicted by history images.
    expect(sentImages.all.get('req-1')?.map((v) => v.phase)).toEqual(['ready', 'ready']);

    // When all held history images are on screen or open in dialog, adding another on-screen image keeps all of them (never waits, never drops visible/open).
    store.setVisible(SESSION, 'h4', true);
    await store.applyFetched(CONN, SESSION, fetchedOf('h4', new Uint8Array(sample)));
    expect(store.getItem(SESSION, 'h2')?.phase).toBe('ready');
    expect(store.getItem(SESSION, 'h3')?.phase).toBe('ready');
    expect(store.getItem(SESSION, 'h4')?.phase).toBe('ready');
    expect(store.bytesHeld).toBe(sample.length * 3);

    // Closing the dialog unprotects h3 and trims back to limit.
    const urlH3 = store.getItem(SESSION, 'h3')?.url;
    store.setDialogOpen(SESSION, null);
    expect(store.getItem(SESSION, 'h3')?.phase).toBe('idle');
    expect(platform.urls.has(urlH3 ?? '')).toBe(false);
    expect(store.bytesHeld).toBe(limit);

    // Seeing dropped h1 again fetches it again.
    const sentBefore = sent.length;
    store.setVisible(SESSION, 'h1', true);
    expect(sent.length).toBe(sentBefore + 1);
    expect(sent.at(-1)).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'h1' });

    sentImages.clear();
    store.clear();
  });

  test('an old decode that finishes after disconnect and reconnect changes nothing on the new entry', async () => {
    const sample1 = taggedPng('old', { width: 40, height: 40 });
    const sample2 = taggedPng('new', { width: 80, height: 80 });
    let releaseFirst = () => {};
    let decodeCall = 0;
    const store = new ChatMediaStore(() => {}, {
      verifyPixels: async () => {
        decodeCall++;
        if (decodeCall === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return false; // even a failing old decode must not mark the new ready image unsupported!
        }
        return true;
      },
    });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('a')],
      final: true,
      more: false,
    });

    // Start decode #1, then disconnect before it settles.
    const firstDecode = store.applyFetched(CONN, SESSION, fetchedOf('a', new Uint8Array(sample1)));
    await Bun.sleep(5);
    store.disconnectConnection(CONN);
    expect(store.getItem(SESSION, 'a')?.phase).toBe('idle');

    // Reconnect and complete decode #2 before decode #1 settles.
    await store.applyFetched(CONN, SESSION, fetchedOf('a', new Uint8Array(sample2), { width: 80, height: 80 }));
    const readyUrl = store.getItem(SESSION, 'a')?.url;
    expect(readyUrl).toBeTruthy();
    expect(store.getItem(SESSION, 'a')?.phase).toBe('ready');
    expect(store.bytesHeld).toBe(sample2.length);

    // Now old decode #1 finally settles -> MUST change nothing!
    releaseFirst();
    await firstDecode;
    expect(store.getItem(SESSION, 'a')?.phase).toBe('ready');
    expect(store.getItem(SESSION, 'a')?.url).toBe(readyUrl);
    expect(platform.urls.has(readyUrl ?? '')).toBe(true);
    expect(store.bytesHeld).toBe(sample2.length);
    store.clear();
  });

  test('open dialog image in One line mode auto-fetches once per connection after reconnect, and a refusal waits for Try again', () => {
    const { store, client, sent } = makeRig();
    store.eager = false;
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('d1')],
      final: true,
      more: false,
    });

    // Open in One line mode -> fetches immediately.
    store.setDialogOpen(SESSION, 'd1');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'd1' });

    // Refused on connection 1 -> stays failed and waits for Try again (even if sessionReady fires again).
    client.receive({
      type: 'chat_media_refused',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: sent[0]?.id ?? '',
      operation: 'chat_media_fetch_begin',
      code: 'unavailable',
    });
    expect(store.getItem(SESSION, 'd1')?.phase).toBe('failed');
    store.sessionReady(CONN, SESSION);
    expect(sent).toHaveLength(1);

    // Disconnect and reconnect -> open image is fetched automatically once for the new connection.
    client.disconnect();
    expect(store.getItem(SESSION, 'd1')?.phase).toBe('idle');
    const gen2 = Object.freeze({ g: 2 });
    client.hello({ sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] }, null, gen2);
    client.hello(
      { sessionId: SESSION, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY], attachState: 'attached' },
      BINDING,
      gen2,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'd1' });

    // A second sessionReady on the same connection does NOT fetch again; a refusal waits for Try again.
    client.receive({
      type: 'chat_media_refused',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: sent[1]?.id ?? '',
      operation: 'chat_media_fetch_begin',
      code: 'unavailable',
    });
    expect(store.getItem(SESSION, 'd1')?.phase).toBe('failed');
    store.sessionReady(CONN, SESSION);
    expect(sent).toHaveLength(2);

    store.loadNow(SESSION, 'd1', { retry: true });
    expect(sent).toHaveLength(3);
  });

  test('timestamp fallback waits for BOTH transcript_load_complete and the load final frame, and Clear Messages keeps pending entries without showing old or anchorless items', async () => {
    const { store } = makeRig();
    const loadId = generateId();

    // 1. Nonfinal load frame -> NOT settled.
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: loadId,
      items: [item('l2')],
      final: false,
      more: false,
    });
    expect(store.getItem(SESSION, 'l2')?.anchorSettled).toBe(false);

    // 2. Final load frame BEFORE transcript_load_complete -> STILL NOT settled!
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: loadId,
      items: [item('l1')],
      final: true,
      more: true,
    });
    expect(store.getItem(SESSION, 'l1')?.anchorSettled).toBe(false);
    expect(store.getItem(SESSION, 'l2')?.anchorSettled).toBe(false);

    // 3. Older-image list page BEFORE matching transcript load completes -> STILL NOT settled!
    store.applyItems(CONN, SESSION, {
      kind: 'list',
      requestId: generateId(),
      items: [item('l0')],
      final: true,
      more: false,
    });
    expect(store.getItem(SESSION, 'l0')?.anchorSettled).toBe(false);

    // 4. Matching transcript_load_complete arrives -> NOW all settle!
    store.noteTranscriptLoadComplete(CONN, SESSION, loadId);
    expect(store.getItem(SESSION, 'l0')?.anchorSettled).toBe(true);
    expect(store.getItem(SESSION, 'l1')?.anchorSettled).toBe(true);
    expect(store.getItem(SESSION, 'l2')?.anchorSettled).toBe(true);

    // 5. Clear Messages revokes URLs and sets requireVisibleEntry while keeping pending entries!
    await store.applyFetched(CONN, SESSION, fetchedOf('l1', new Uint8Array(taggedPng('l1'))));
    expect(platform.urls.size).toBe(1);
    store.clearShownItems(SESSION);
    expect(platform.urls.size).toBe(0);
    const clearedSnap = store.snapshot.get(SESSION);
    expect(clearedSnap?.requireVisibleEntry).toBe(true);
    expect(clearedSnap?.items.map((v) => v.ref)).toEqual(['l0', 'l1', 'l2']);
    expect(clearedSnap?.hasMore).toBe(false);

    // 6. Next complete load (transcript_load_complete + final load frame) lifts requireVisibleEntry.
    const load2 = generateId();
    store.noteTranscriptLoadComplete(CONN, SESSION, load2);
    expect(store.snapshot.get(SESSION)?.requireVisibleEntry).toBe(true);
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: load2,
      items: [item('l1')],
      final: true,
      more: false,
    });
    expect(store.snapshot.get(SESSION)?.requireVisibleEntry).toBeUndefined();
    expect(store.getItem(SESSION, 'l1')?.anchorSettled).toBe(true);
  });

  test('a failed image waits for explicit retry and never auto-retries on open/navigation', () => {
    const { store, sent } = makeRig();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('f1')],
      final: true,
      more: false,
    });
    store.applyFetchStatus(CONN, SESSION, 'f1', 'failed');
    expect(store.getItem(SESSION, 'f1')?.phase).toBe('failed');

    store.loadNow(SESSION, 'f1');
    expect(sent).toEqual([]);

    store.loadNow(SESSION, 'f1', { retry: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'f1' });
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
    store.setVisible(SESSION, 'r1', true);
    store.setVisible(SESSION, 'r2', true);
    expect(client.activeCount).toBe(1);
    expect(client.queuedCount).toBe(1);

    store.setVisible(SESSION, 'r2', false);
    await Bun.sleep(45);
    expect(client.queuedCount).toBe(0);
    expect(client.activeCount).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test('session removal, machine removal, detachAll, sign-out and mid-decode removal leave zero URLs and clients', async () => {
    const { store } = makeRig();
    expect(store.clientCount).toBe(1);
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
      await store.applyFetched(conn, sid, fetchedOf(ref, new Uint8Array(taggedPng(ref))));
    }
    expect(platform.urls.size).toBe(2);

    store.forgetSession(SESSION);
    expect(platform.urls.size).toBe(1);
    expect(store.snapshot.has(SESSION)).toBe(false);

    store.forgetConnection(CONN_2);
    expect(platform.urls.size).toBe(0);
    expect(store.bytesHeld).toBe(0);

    let releaseDecode = () => {};
    platform.hold(new Promise<void>((resolve) => (releaseDecode = resolve)));
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('c')],
      final: true,
      more: false,
    });
    const decoding = store.applyFetched(CONN, SESSION, fetchedOf('c', new Uint8Array(taggedPng('c'))));
    await Bun.sleep(10);
    store.detachAll();
    expect(store.clientCount).toBe(0);
    releaseDecode();
    await decoding;
    expect(platform.urls.size).toBe(0);
    expect(store.bytesHeld).toBe(0);
  });
});
