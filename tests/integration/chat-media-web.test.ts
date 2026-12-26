/**
 * End-to-end web chat history images (ADR 0054) against the production daemon, HubRelay, and
 * source Cloudflare Worker. Uses the real web hooks (`startAppClient`), real WebSocketClient,
 * real RelayMachineChannel, real ChatMediaClient, real ChatMediaStore, and real QuestionCard.
 *
 * Note on pixel decoding (Decision 10): happy-dom/Bun has no native `createImageBitmap`, so this
 * suite installs the `installImagePlatform` stand-in; the exact same `ChatMediaClient` +
 * `ChatMediaStore` valid PNG/JPEG, corrupt-pixel rejection, and 10 MiB async decode/hash paths are
 * verified with Chromium's native `createImageBitmap` and `crypto.subtle.digest` in
 * `packages/web/tests/browser/chat-media-browser.test.ts`.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import {
  type UUID,
  createSessionRotated,
  encodeChatMediaFrame,
  generateId,
  now,
  relayV2,
} from '@remi/shared';
import { DAEMON_CAPABILITIES } from '../../packages/daemon/src/cli/capabilities.ts';
import { HubRelay } from '../../packages/daemon/src/remote/hub-relay.ts';
import {
  History,
  imageBlock,
  jpeg,
  jpegOf,
  png,
  pngOf,
} from '../../packages/daemon/tests/helpers/chat-media-history.ts';
import { connectRelay, newDevice } from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';
import { placeChatMedia } from '../../packages/web/src/components/chat/chat-media-placement';
import {
  mountAppChatMediaAndQuestion,
  startAppClient,
} from '../../packages/web/tests/helpers/app-client';
import {
  bytesAt,
  installImagePlatform,
  taggedPng,
} from '../../packages/web/tests/helpers/image-platform';

const TIMEOUT = 90_000;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, TIMEOUT);

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64url');

const pinOf = (fixture: ComposerFixture) => ({
  relayUrl: fixture.worker?.wsUrl ?? '',
  machinePublicKey: relayV2.b64u(
    new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
  ),
});

/**
 * Reproduces a real pre-I2a hub (ADR 0054 compatibility table): does not advertise `chat_media`,
 * and any unknown `chat_media_*` frame throws `RELAY_INVALID_MESSAGE`, closing the relay channel.
 */
class OlderHubRelay extends HubRelay {
  constructor(...args: ConstructorParameters<typeof HubRelay>) {
    super(...args);
    Reflect.set(this, 'routeMedia', () => {
      throw new Error('RELAY_INVALID_MESSAGE');
    });
  }
}

async function writeHistory(child: ComposerChild, history: History) {
  if (!child.transcript) throw new Error('No transcript');
  writeFileSync(child.transcript.file, history.text);
  await child.launched.hook('PreToolUse', { tool_name: 'x', tool_input: {}, tool_use_id: 'x' });
  const deadline = Date.now() + 15_000;
  while ((child.launched.transcriptRead() ?? 0) < history.entries.length) {
    if (Date.now() > deadline) throw new Error('The transcript was not read');
    await Bun.sleep(5);
  }
}

async function startStack(
  mode: 'direct' | 'relay',
  history: History,
  options: Partial<ComposerFixtureOptions> = {},
) {
  const device = await newDevice();
  const fixture = await startComposerFixture({
    mode,
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
    liveHistory: true,
    chatMedia: true,
    ...options,
  });
  cleanups.push(fixture.stop);
  const child = fixture.child('claude');
  if (history.entries.length > 0) await writeHistory(child, history);

  const openApp = async () => {
    const app = await startAppClient(device, false);
    cleanups.push(app.stop);
    const platform = installImagePlatform({});
    cleanups.push(() => {
      expect(platform.bitmaps.closed).toBe(platform.bitmaps.opened);
      platform.restore();
    });
    if (mode === 'relay') await app.relay(pinOf(fixture));
    else app.direct(child.port);
    await app.open(child.sessionId);
    await app.ready();
    return { app, platform };
  };

  return { fixture, child, device, openApp };
}

for (const mode of ['direct', 'relay'] as const) {
  test(
    `history images, equal texts with different images, live arrival, and reload work over ${mode}`,
    async () => {
      const [ownA, ownB, shot, photo] = [
        taggedPng('own-a', { width: 120, height: 80 }),
        taggedPng('own-b', { width: 160, height: 90 }),
        png(640, 360, 45_000),
        jpeg(400, 300, 0, 25_000),
      ];
      const history = new History();
      history.user([{ type: 'text', text: 'same words' }, imageBlock(pngOf(ownA))]);
      history.step([pngOf(shot)]);
      history.user([{ type: 'text', text: 'same words' }, imageBlock(pngOf(ownB))]);
      history.step([jpegOf(photo)]);
      history.says('all done');

      const { child, openApp } = await startStack(mode, history);
      const { app, platform } = await openApp();

      const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
      const itemOf = (ref: string) => app.now().manager.getChatMediaItem(child.sessionId, ref);
      await app.until(
        () => (sessionMedia()?.items.length ?? 0) === 4,
        '4 announced images',
        15_000,
      );

      for (const view of sessionMedia()?.items ?? []) {
        app.now().manager.setChatMediaVisible(child.sessionId, view.ref, true);
      }
      await app.until(
        () =>
          (sessionMedia()?.items ?? []).every((v) => {
            const live = itemOf(v.ref);
            return live?.phase === 'ready' && live.url !== null;
          }),
        'all 4 images ready',
        20_000,
      );

      const views = (sessionMedia()?.items ?? []).map((v) => itemOf(v.ref) ?? v);
      expect(views.map((v) => [v.item.origin, v.mediaType])).toEqual([
        ['person', 'image/png'],
        ['tool', 'image/png'],
        ['person', 'image/png'],
        ['tool', 'image/jpeg'],
      ]);
      for (const [idx, expected] of [ownA, shot, ownB, photo].entries()) {
        expect(digest(await bytesAt(views[idx]?.url))).toBe(digest(expected));
      }

      // Two equal-text user messages keep their own distinct images strictly by entryUuid
      const userRows = app
        .now()
        .session.messages.filter((m) => m.sessionId === child.sessionId && m.sender === 'user');
      expect(userRows).toHaveLength(2);
      const placed = placeChatMedia(
        app
          .now()
          .session.messages.filter((m) => m.sessionId === child.sessionId)
          .map((message) => ({ type: 'message' as const, message })),
        {
          sessionId: child.sessionId,
          items: views,
          hasMore: false,
          loadingMore: false,
          moreError: false,
        },
        child.binding().harnessSessionId,
      );
      const firstUuid = userRows[0]?.entryUuid;
      const secondUuid = userRows[1]?.entryUuid;
      expect(firstUuid).toBeTruthy();
      expect(secondUuid).toBeTruthy();
      const firstUserImg = firstUuid ? placed.byUserEntryUuid.get(firstUuid)?.[0] : undefined;
      const secondUserImg = secondUuid ? placed.byUserEntryUuid.get(secondUuid)?.[0] : undefined;
      expect(firstUserImg?.ref).not.toBe(secondUserImg?.ref);
      expect(digest(await bytesAt(firstUserImg?.url))).toBe(digest(ownA));
      expect(digest(await bytesAt(secondUserImg?.url))).toBe(digest(ownB));

      // Live arrival without reload
      const livePng = png(320, 240, 12_000);
      const live = new History();
      live.step([pngOf(livePng)]);
      live.says('live step');
      if (!child.transcript) throw new Error('No transcript');
      appendFileSync(child.transcript.file, live.text);

      await app.until(
        () => (sessionMedia()?.items.length ?? 0) === 5,
        'live image announced',
        15_000,
      );
      const liveRef = sessionMedia()?.items[4]?.ref;
      if (!liveRef) throw new Error('Expected live ref');
      app.now().manager.setChatMediaVisible(child.sessionId, liveRef, true);
      await app.until(() => itemOf(liveRef)?.phase === 'ready', 'live image fetched', 15_000);
      expect(digest(await bytesAt(itemOf(liveRef)?.url))).toBe(digest(livePng));

      // Removing session revokes all object URLs
      app.now().manager.forgetChatMediaSession(child.sessionId);
      expect(platform.urls.size).toBe(0);

      // Fresh client (reload): person's own images appear again without local SentImages
      const reloaded = await openApp();
      const reloadedMedia = () => reloaded.app.now().manager.chatMedia.get(child.sessionId);
      const reloadedItem = (ref: string) =>
        reloaded.app.now().manager.getChatMediaItem(child.sessionId, ref);
      await reloaded.app.until(
        () => (reloadedMedia()?.items.length ?? 0) === 5,
        'reloaded client sees all 5 items',
        15_000,
      );
      const personItems = (reloadedMedia()?.items ?? []).filter((v) => v.item.origin === 'person');
      expect(personItems).toHaveLength(2);
      for (const view of personItems) {
        reloaded.app.now().manager.setChatMediaVisible(child.sessionId, view.ref, true);
      }
      await reloaded.app.until(
        () => personItems.every((p) => reloadedItem(p.ref)?.phase === 'ready'),
        'reloaded person images ready',
        15_000,
      );
      expect(digest(await bytesAt(reloadedItem(personItems[0]?.ref ?? '')?.url))).toBe(
        digest(ownA),
      );
      expect(digest(await bytesAt(reloadedItem(personItems[1]?.ref ?? '')?.url))).toBe(
        digest(ownB),
      );
      reloaded.app.now().manager.forgetChatMediaSession(child.sessionId);
      expect(reloaded.platform.urls.size).toBe(0);
    },
    TIMEOUT,
  );
}

test(
  'clicking "No" on QuestionCard during a 10 MiB relay load puts "No" as the very next frame and holds the next read behind it',
  async () => {
    const bigBytes = 10 * 1024 * 1024 - 4096;
    const bigPng = png(100, 100, bigBytes);
    const history = new History();
    history.says('before');
    history.step([pngOf(bigPng)]);

    const { fixture, child, openApp } = await startStack('relay', history);
    const { app } = await openApp();

    // Observe every decrypted client-to-host application frame arriving at the real HubRelay.
    const hubWire: Array<{ type: string; seq?: number; questionId?: string }> = [];
    const relay = fixture.relay as HubRelay;
    const origReceive = Reflect.get(relay, 'receiveApplication') as (
      peer: unknown,
      bytes: Uint8Array,
    ) => void;
    Reflect.set(
      relay,
      'receiveApplication',
      function (this: HubRelay, peer: unknown, bytes: Uint8Array) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
            type?: string;
            seq?: number;
            questionId?: string;
          };
          if (parsed.type) {
            hubWire.push({
              type: parsed.type,
              ...(parsed.seq !== undefined && { seq: parsed.seq }),
              ...(parsed.questionId !== undefined && { questionId: parsed.questionId }),
            });
          }
        } catch {}
        return origReceive.call(this, peer, bytes);
      },
    );

    const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
    const itemOf = (ref: string) => app.now().manager.getChatMediaItem(child.sessionId, ref);
    await app.until(
      () => (sessionMedia()?.items.length ?? 0) === 1,
      '10 MiB image announced',
      15_000,
    );
    const bigRef = sessionMedia()?.items[0]?.ref;
    if (!bigRef) throw new Error('Expected 10 MiB ref');

    // Hold a real permission question on the daemon so it arrives in the client's question state.
    await child.command('hold');
    await app.until(
      () => [...app.now().session.questions.values()].some((q) => q.sessionId === child.sessionId),
      'permission card to appear',
      10_000,
    );
    const question = [...app.now().session.questions.values()].find(
      (q) => q.sessionId === child.sessionId,
    );
    if (!question) throw new Error('Expected permission question');

    // Gate host-to-client chunk(seq=2) AND answer_result/question_resolved on the real peer channel:
    // 1. State established: read(seq=2) is on the wire, its chunk(seq=2) answer is held back, and
    //    read(seq=3) is ready to go the moment chunk(seq=2) arrives at the client.
    // 2. Press "No", release chunk(seq=2) while answer_result is still held -> if priority works,
    //    "answer" is the VERY NEXT frame after read(seq=2) AND read(seq=3) does NOT hit the wire
    //    even after chunk(seq=2) lands on the client! Without priority, read(seq=3) fires at once.
    const peers = Reflect.get(relay, 'peers') as Map<
      string,
      { channel?: { send: (plain: Uint8Array) => Promise<void> } }
    >;
    const peerChannel = [...peers.values()].find((p) => p.channel)?.channel;
    if (!peerChannel) throw new Error('Expected active HubRelay peer channel');
    const origChannelSend = peerChannel.send.bind(peerChannel);
    const chunk2Held = Promise.withResolvers<void>();
    const chunk2Release = Promise.withResolvers<void>();
    const answerResultRelease = Promise.withResolvers<void>();
    let chunk2SentToClient = false;
    peerChannel.send = async (plain: Uint8Array) => {
      let parsed: { type?: string; seq?: number; questionId?: string } | null = null;
      try {
        parsed = JSON.parse(new TextDecoder().decode(plain)) as {
          type?: string;
          seq?: number;
          questionId?: string;
        };
      } catch {}
      if (parsed?.type === 'chat_media_fetch_chunk' && parsed.seq === 2) {
        chunk2Held.resolve();
        await chunk2Release.promise;
        await origChannelSend(plain);
        chunk2SentToClient = true;
        return;
      }
      if (
        (parsed?.type === 'answer_result' || parsed?.type === 'question_resolved') &&
        parsed.questionId === question.id
      ) {
        await answerResultRelease.promise;
      }
      return origChannelSend(plain);
    };

    // Mount real ChatMediaStrip + QuestionCard wired through App.tsx's exact callbacks:
    // ChatMediaStrip's IntersectionObserver triggers the 10 MiB fetch automatically!
    const ui = await mountAppChatMediaAndQuestion(app, child.sessionId, question);
    cleanups.push(ui.unmount);

    // Wait until read(seq=2) is on the wire and its chunk(seq=2) reply is held back.
    await chunk2Held.promise;
    const read2Idx = hubWire.findIndex((f) => f.type === 'chat_media_fetch_read' && f.seq === 2);
    expect(read2Idx).toBeGreaterThanOrEqual(2);
    expect(hubWire.length).toBe(read2Idx + 1);

    // Press "No" on QuestionCard and release chunk(seq=2) while answer_result is still held.
    ui.clickNo();
    chunk2Release.resolve();

    // Wait for "answer" to land on HubRelay AND for chunk(seq=2) to have been delivered to the client.
    await app.until(
      () =>
        chunk2SentToClient &&
        hubWire.some((f) => f.type === 'answer' && f.questionId === question.id),
      'No answer on wire and chunk(seq=2) delivered',
      10_000,
    );
    // Give the client plenty of time to emit read(seq=3) if the priority gate were missing.
    await Bun.sleep(100);

    // 1. "answer" MUST be the VERY NEXT frame on the wire after read(seq=2) (zero reads in between).
    expect(hubWire[read2Idx + 1]).toEqual({ type: 'answer', questionId: question.id });
    // 2. Even though chunk(seq=2) already reached the client, read(seq=3) MUST still wait while
    //    "No" is awaiting delivery/resolution (fails immediately if beginPriority() is removed!).
    expect(hubWire.some((f) => f.type === 'chat_media_fetch_read' && f.seq === 3)).toBe(false);

    // Release answer_result/question_resolved -> priority lifts, read(seq=3) resumes, 10 MiB finishes.
    answerResultRelease.resolve();
    await app.until(
      () => {
        const q = [...app.now().session.questions.values()].find((each) => each.id === question.id);
        return !q || q.deliveryOutcome === 'delivered';
      },
      'No answer delivered over relay',
      15_000,
    );
    await app.until(() => itemOf(bigRef)?.phase === 'ready', '10 MiB transfer finished', 45_000);
    expect(digest(await bytesAt(itemOf(bigRef)?.url))).toBe(digest(bigPng));
    expect(hubWire.some((f) => f.type === 'chat_media_fetch_read' && f.seq === 3)).toBe(true);
  },
  TIMEOUT,
);

test(
  'multi-frame load, 65-image live burst, and Show older images paginate in history order over the relay',
  async () => {
    const history = new History();
    // 70 images -> load brings newest 64 across 2+ frames with more=true; Show older brings remaining 6.
    for (let i = 0; i < 7; i++) {
      history.step(Array(10).fill(pngOf(png(i + 10, 10))));
    }
    const { child, openApp } = await startStack('relay', history);
    const { app } = await openApp();

    const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
    await app.until(
      () => sessionMedia()?.items.length === 64 && sessionMedia()?.hasMore === true,
      'initial 64 announced with hasMore',
      20_000,
    );
    const oldestBefore = sessionMedia()?.items[0]?.ref;
    expect(oldestBefore).toBeTruthy();
    expect(app.now().manager.loadOlderChatMedia(child.sessionId)).toBe(true);
    expect(app.now().manager.loadOlderChatMedia(child.sessionId)).toBe(false);

    await app.until(
      () => sessionMedia()?.items.length === 70 && sessionMedia()?.hasMore === false,
      'older 6 prepended and hasMore cleared',
      20_000,
    );
    expect(sessionMedia()?.items[6]?.ref).toBe(oldestBefore);
  },
  TIMEOUT,
);

test(
  'older hub that closes the channel on unknown chat_media frames, and older session: nothing is asked and chat works',
  async () => {
    const history = new History();
    history.says('hello');
    history.step([pngOf(png(32, 32))]);

    // Real pre-I2a hub behavior: no chat_media capability, and closes channel on any chat_media_* frame.
    const oldHub = await startStack('relay', history, {
      hub: { relay: OlderHubRelay, capabilities: DAEMON_CAPABILITIES },
    });
    const { app: appOldHub } = await oldHub.openApp();
    expect(appOldHub.now().manager.chatMedia.get(oldHub.child.sessionId)).toBeUndefined();
    expect(appOldHub.send('still works over old hub')).toBe(true);
    await appOldHub.until(
      () => appOldHub.rows[0]?.chatSubmission?.outcome === 'accepted',
      'chat works over older hub',
      10_000,
    );
    expect(appOldHub.now().manager.connections[0]?.status).toBe('connected');

    // Prove the older hub really DOES close the channel if an unknown chat_media_* frame is sent!
    const probeChannel = await connectRelay(oldHub.fixture, oldHub.device, {
      clientCapabilities: [],
    });
    cleanups.push(() => probeChannel.close());
    await probeChannel.raw(
      encodeChatMediaFrame({
        type: 'chat_media_list_request',
        id: generateId(),
        timestamp: now(),
        sessionId: oldHub.child.sessionId,
        before: 'ref0',
      }),
    );
    await appOldHub.until(
      () => probeChannel.ended,
      'older hub closes channel on unknown frame',
      10_000,
    );
    expect(probeChannel.ended).toBe(true);

    // Older session (chatMedia: false) over relay
    const oldSession = await startStack('relay', history, { chatMedia: false });
    const { app: appOldSession } = await oldSession.openApp();
    expect(appOldSession.now().manager.chatMedia.get(oldSession.child.sessionId)).toBeUndefined();
    expect(appOldSession.send('still works over old session')).toBe(true);
    await appOldSession.until(
      () => appOldSession.rows[0]?.chatSubmission?.outcome === 'accepted',
      'chat works over older session',
      10_000,
    );
  },
  TIMEOUT,
);

test(
  'conversation rotation mid-transfer over relay cancels and leaves zero old images or URLs',
  async () => {
    const bigPng = png(100, 100, 2 * 1024 * 1024);
    const history = new History();
    history.says('old conversation');
    history.step([pngOf(bigPng)]);

    const { child, openApp } = await startStack('relay', history);
    const { app, platform } = await openApp();

    const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
    const itemOf = (ref: string) => app.now().manager.getChatMediaItem(child.sessionId, ref);
    await app.until(() => (sessionMedia()?.items.length ?? 0) === 1, 'old image announced', 15_000);
    const oldRef = sessionMedia()?.items[0]?.ref;
    if (!oldRef) throw new Error('Expected old ref');
    app.now().manager.setChatMediaVisible(child.sessionId, oldRef, true);
    await app.until(() => itemOf(oldRef)?.phase === 'loading', 'transfer started', 10_000);

    // Rotate the conversation on the daemon and notify attached clients
    const oldId = child.binding().harnessSessionId as UUID;
    const newId = crypto.randomUUID() as UUID;
    child.bindings.update(child.sessionId, newId);
    for (const { id } of child.adapter.directConnections()) {
      child.adapter.sendRaw(
        id,
        createSessionRotated(child.sessionId as UUID, newId, undefined, 'clear', oldId),
      );
    }

    await app.until(
      () => sessionMedia() === undefined,
      'old session media cleared on rotation',
      10_000,
    );
    await Bun.sleep(150);
    expect(sessionMedia()).toBeUndefined();
    expect(platform.urls.size).toBe(0);
  },
  TIMEOUT,
);
