/**
 * Unit tests for ChatMediaStore and the shared 64 MB ImageMemoryBudget:
 * multi-frame load/list/live batch ordering, unified budget across history/sent/transfers/decodes,
 * per-ref notifications without structural re-renders, pixel-decode failure, failed no-auto-retry,
 * Clear Messages hiding, detachAll, viewport visibility, One line mode, and reconnect recovery.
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
import { ImageMemoryBudget } from '../../src/lib/image-memory-budget';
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
    reservationId: null,
    claimReservation: () => {},
    ...more,
  };
}

function makeRig(
  options: {
    maxBytes?: number;
    budget?: ImageMemoryBudget;
    leaveGraceMs?: number;
    mode?: 'direct' | 'relay';
  } = {},
) {
  const sent: ChatMediaRequest[] = [];
  let changes = 0;
  const store = new ChatMediaStore(() => changes++, {
    ...(options.maxBytes !== undefined && { maxBytes: options.maxBytes }),
    ...(options.budget !== undefined && { budget: options.budget }),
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
    { budget: store.budget },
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
  test('assembles multi-frame load, older list, and multi-frame live bursts in true history order with more', () => {
    const { store, client, sent } = makeRig();
    // 1. Multi-frame live burst with NO prior load (65 images -> 2 frames newest-first + more: true).
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('live3'), item('live4')],
      final: false,
      more: false,
    });
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('live1'), item('live2')],
      final: true,
      more: true,
    });
    const afterBurst = store.snapshot.get(SESSION);
    expect(afterBurst?.items.map((each) => each.ref)).toEqual(['live1', 'live2', 'live3', 'live4']);
    expect(afterBurst?.hasMore).toBe(true);
    // "Show older images" asks before live1 (oldest of the burst).
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[0]).toMatchObject({ type: 'chat_media_list_request', before: 'live1' });

    // Older list completes through client.receive -> prepends before live1 and clears hasMore.
    const listId = sent[0]?.id ?? generateId();
    client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: SESSION,
      requestId: listId,
      items: [item('live0')],
      final: true,
      more: false,
    });
    const afterList = store.snapshot.get(SESSION);
    expect(afterList?.items.map((each) => each.ref)).toEqual([
      'live0',
      'live1',
      'live2',
      'live3',
      'live4',
    ]);
    expect(afterList?.hasMore).toBe(false);

    // 2. Subsequent multi-frame live burst with more: true preserves earlier items and makes gap reachable.
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('b3'), item('b4')],
      final: false,
      more: false,
    });
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('b1'), item('b2')],
      final: true,
      more: true,
    });
    const afterSecondBurst = store.snapshot.get(SESSION);
    expect(afterSecondBurst?.items.map((each) => each.ref)).toEqual([
      'live0',
      'live1',
      'live2',
      'live3',
      'live4',
      'b1',
      'b2',
      'b3',
      'b4',
    ]);
    expect(afterSecondBurst?.hasMore).toBe(true);
    expect(store.loadOlder(SESSION)).toBe(true);
    expect(sent[1]).toMatchObject({ type: 'chat_media_list_request', before: 'b1' });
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
    // Per-ref phase/URL updates MUST NOT fire structural changed() (which re-renders MessageList)!
    expect(rig.changes).toBe(structChangesBefore);
    expect(goodNotifications).toBe(2);
    expect(badNotifications).toBe(0);

    // Corrupt pixels (passes SHA-256 on wire, fails browser decode) -> unsupported, no URL.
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

  test('large screenshots on one screen all load: the budget counts files, not pixels', async () => {
    const size = { width: 5120, height: 2880 };
    const sample = taggedPng('screen', size);
    const { store } = makeRig({ budget: new ImageMemoryBudget() });
    const refs = ['w1', 'w2', 'w3', 'w4'];
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: refs.map((ref) => item(ref, { byteLength: sample.length, ...size })),
      final: true,
      more: false,
    });
    for (const ref of refs) {
      store.setVisible(SESSION, ref, true);
      await store.applyFetched(CONN, SESSION, fetchedOf(ref, new Uint8Array(sample), size));
    }
    expect(refs.map((ref) => store.getItem(SESSION, ref)?.phase)).toEqual(refs.map(() => 'ready'));
  });

  test('one shared 64 MB budget covers history previews, SentImages, running transfers, and decoding files', async () => {
    const sample = taggedPng('a', { width: 20, height: 20 });
    const perPreview = sample.length;
    const limit = perPreview * 2;
    const budget = new ImageMemoryBudget(limit);

    let sentChanges = 0;
    const sentImages = new SentImages(() => sentChanges++, limit, budget);
    const { store, client, sent } = makeRig({ budget });
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [
        item('h1', { byteLength: sample.length, width: 20, height: 20 }),
        item('h2', { byteLength: sample.length, width: 20, height: 20 }),
        item('h3', { byteLength: sample.length, width: 20, height: 20 }),
      ],
      final: true,
      more: false,
    });

    // 1. SentImages preview counts toward the SAME shared budget as history previews.
    sentImages.stage('s1', CONN, SESSION, new File([new Uint8Array(sample)], 's1', { type: 'image/png' }));
    sentImages.take('req-1', ['s1']);
    await Bun.sleep(20);
    expect(sentImages.all.get('req-1')?.[0]?.phase).toBe('ready');
    expect(budget.bytesHeld).toBe(perPreview);

    // 2. While h1 is decoding (held), h2 fits (2 * perPreview <= limit), h3 MUST WAIT until room frees.
    let releaseDecode = () => {};
    platform.hold(new Promise<void>((resolve) => (releaseDecode = resolve)));
    const decodingH1 = store.applyFetched(
      CONN,
      SESSION,
      fetchedOf('h1', new Uint8Array(sample), { width: 20, height: 20 }),
    );
    await Bun.sleep(5);
    // Peak while h1 is decoding + s1 is held == limit (never over!)
    expect(budget.bytesHeld).toBe(perPreview * 2);

    // h2 is visible -> evicts unpinned sent preview s1 BEFORE sending chat_media_fetch_begin!
    store.setVisible(SESSION, 'h2', true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'h2' });
    expect(sentImages.all.get('req-1')?.[0]?.phase).toBe('lost');
    expect(budget.bytesHeld).toBeLessThanOrEqual(limit);

    // Release h1 decode -> h1 becomes ready and pinned (mark visible first).
    store.setVisible(SESSION, 'h1', true);
    releaseDecode();
    await decodingH1;
    expect(store.getItem(SESSION, 'h1')?.phase).toBe('ready');
    expect(budget.bytesHeld).toBeLessThanOrEqual(limit);

    // Complete h2 via its open transfer reservation so BOTH h1 and h2 are ready & pinned on screen.
    const h2ResId = `transfer:${SESSION}\0h2`;
    await store.applyFetched(
      CONN,
      SESSION,
      fetchedOf('h2', new Uint8Array(sample), { width: 20, height: 20, reservationId: h2ResId }),
    );
    client.cancelSession(SESSION);
    client.enterSession(SESSION);
    store.setVisible(SESSION, 'h1', true);
    store.setVisible(SESSION, 'h2', true);
    expect(store.urlCount).toBe(2);
    expect(budget.bytesHeld).toBe(perPreview * 2);

    // Now h3 becomes visible while BOTH h1 and h2 are pinned on screen -> h3 MUST WAIT!
    const sentBeforeH3 = sent.length;
    store.setVisible(SESSION, 'h3', true);
    expect(sent.length).toBe(sentBeforeH3);
    expect(client.activeCount).toBe(0);

    // Once h1 leaves screen (past leaveGraceMs), h1 unpins -> budget evicts h1 and h3 starts!
    const urlH1 = store.getItem(SESSION, 'h1')?.url;
    store.setVisible(SESSION, 'h1', false);
    await Bun.sleep(40);
    expect(sent.length).toBe(sentBeforeH3 + 1);
    expect(sent.at(-1)).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'h3' });
    expect(platform.urls.has(urlH1 ?? '')).toBe(false);
    expect(store.getItem(SESSION, 'h1')?.phase).toBe('idle');
    expect(budget.bytesHeld).toBeLessThanOrEqual(limit);
    sentImages.clear();
    store.clear();
    expect(sentChanges).toBeGreaterThan(0);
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

    // Opening or navigating to a failed image does NOT start a fetch.
    store.loadNow(SESSION, 'f1');
    expect(sent).toEqual([]);

    // Explicit "Try again" (`retry: true`) starts a fetch.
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

  test('Clear Messages hides images of cleared rows while allowing subsequent live images', async () => {
    const { store } = makeRig();
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: generateId(),
      items: [item('old1')],
      final: true,
      more: true,
    });
    await store.applyFetched(CONN, SESSION, fetchedOf('old1', new Uint8Array(taggedPng('old1'))));
    expect(platform.urls.size).toBe(1);
    expect(store.snapshot.get(SESSION)?.items).toHaveLength(1);

    store.clearShownItems(SESSION);
    expect(platform.urls.size).toBe(0);
    expect(store.snapshot.get(SESSION)).toBeUndefined();

    // New live image arriving after Clear Messages shows up normally.
    store.applyItems(CONN, SESSION, {
      kind: 'live',
      requestId: null,
      items: [item('new1')],
      final: true,
      more: false,
    });
    expect(store.snapshot.get(SESSION)?.items.map((v) => v.ref)).toEqual(['new1']);
    expect(store.snapshot.get(SESSION)?.items[0]?.anchorSettled).toBe(false);
    store.noteTranscriptLoadComplete(CONN, SESSION);
    expect(store.snapshot.get(SESSION)?.items[0]?.anchorSettled).toBe(true);
  });

  test('reconnect re-asks for visible open tiles automatically', () => {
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

    client.disconnect();
    expect(store.getItem(SESSION, 'r1')?.phase).toBe('idle');

    const gen2 = Object.freeze({ g: 2 });
    client.hello(
      { sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] },
      null,
      gen2,
    );
    client.hello(
      {
        sessionId: SESSION,
        protocolVersion: 1,
        capabilities: [CHAT_MEDIA_CAPABILITY],
        attachState: 'attached',
      },
      BINDING,
      gen2,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: 'chat_media_fetch_begin', ref: 'r1' });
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

    // Mid-decode detachAll leaves zero URLs, zero bytes, and zero retained clients.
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
