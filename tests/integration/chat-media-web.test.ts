/**
 * End-to-end web chat history images (ADR 0054) against the production daemon, HubRelay, and
 * source Cloudflare Worker. Uses the real web hooks (`startAppClient`), real WebSocketClient,
 * real RelayMachineChannel, real ChatMediaClient, and real ChatMediaStore.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { type UUID, createSessionRotated, relayV2 } from '@remi/shared';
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
import { newDevice } from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';
import { placeChatMedia } from '../../packages/web/src/components/chat/chat-media-placement';
import { startAppClient } from '../../packages/web/tests/helpers/app-client';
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
const isLoaded = () => (loadavg()[0] ?? 0) > availableParallelism();

const pinOf = (fixture: ComposerFixture) => ({
  relayUrl: fixture.worker?.wsUrl ?? '',
  machinePublicKey: relayV2.b64u(
    new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
  ),
});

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
  await writeHistory(child, history);

  const openApp = async () => {
    const app = await startAppClient(device, false);
    cleanups.push(app.stop);
    const platform = installImagePlatform(document);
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

      // Wait for all 4 announced images
      const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
      await app.until(
        () => (sessionMedia()?.items.length ?? 0) === 4,
        '4 announced images',
        15_000,
      );

      // Mark visible as the chat list does -> client fetches and verifies all 4
      for (const view of sessionMedia()?.items ?? []) {
        app.now().manager.setChatMediaVisible(child.sessionId, view.ref, true);
      }
      await app.until(
        () => sessionMedia()?.items.every((v) => v.phase === 'ready' && v.url !== null),
        'all 4 images ready',
        20_000,
      );

      const views = sessionMedia()?.items ?? [];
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
        sessionMedia(),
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
      await app.until(
        () => sessionMedia()?.items.find((v) => v.ref === liveRef)?.phase === 'ready',
        'live image fetched',
        15_000,
      );
      const liveView = sessionMedia()?.items.find((v) => v.ref === liveRef);
      expect(digest(await bytesAt(liveView?.url))).toBe(digest(livePng));

      // Removing session revokes all object URLs
      app.now().manager.forgetChatMediaSession(child.sessionId);
      expect(platform.urls.size).toBe(0);

      // Fresh client (reload): person's own images appear again without local SentImages
      const reloaded = await openApp();
      const reloadedMedia = () => reloaded.app.now().manager.chatMedia.get(child.sessionId);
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
        () =>
          personItems.every(
            (p) => reloadedMedia()?.items.find((v) => v.ref === p.ref)?.phase === 'ready',
          ),
        'reloaded person images ready',
        15_000,
      );
      const readyPerson = (reloadedMedia()?.items ?? []).filter((v) => v.item.origin === 'person');
      expect(digest(await bytesAt(readyPerson[0]?.url))).toBe(digest(ownA));
      expect(digest(await bytesAt(readyPerson[1]?.url))).toBe(digest(ownB));
      reloaded.app.now().manager.forgetChatMediaSession(child.sessionId);
      expect(reloaded.platform.urls.size).toBe(0);
    },
    TIMEOUT,
  );
}

test(
  'a "No" during a 10 MiB image load over the relay arrives within a second',
  async () => {
    const busy = [isLoaded()];
    const bigBytes = 10 * 1024 * 1024 - 4096;
    const bigPng = png(100, 100, bigBytes);
    const history = new History();
    history.says('before');
    history.step([pngOf(bigPng)]);

    const { child, openApp } = await startStack('relay', history);
    const { app } = await openApp();

    const sessionMedia = () => app.now().manager.chatMedia.get(child.sessionId);
    await app.until(
      () => (sessionMedia()?.items.length ?? 0) === 1,
      '10 MiB image announced',
      15_000,
    );
    const bigRef = sessionMedia()?.items[0]?.ref;
    if (!bigRef) throw new Error('Expected 10 MiB ref');

    // Hold a permission question before or while transferring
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

    // Start the 10 MiB transfer
    app.now().manager.setChatMediaVisible(child.sessionId, bigRef, true);
    await app.until(
      () => sessionMedia()?.items[0]?.phase === 'loading',
      'transfer started',
      10_000,
    );
    // Let a few chunks start moving
    await Bun.sleep(40);
    expect(sessionMedia()?.items[0]?.phase).toBe('loading');

    // Person clicks "No" while the 10 MiB transfer is in flight
    const started = performance.now();
    app.now().chat.handleAnswer(question, '2');
    await app.until(
      () => {
        const q = [...app.now().session.questions.values()].find((each) => each.id === question.id);
        return !q || q.deliveryOutcome === 'delivered';
      },
      'No answer delivered over relay',
      15_000,
    );
    const answerMs = performance.now() - started;
    busy.push(isLoaded());
    console.log(
      `[chat-media-web] No answer during 10 MiB relay load: ${answerMs.toFixed(0)} ms, load ${loadavg()[0]?.toFixed(1)} on ${availableParallelism()} cores`,
    );
    // Transfer still finishes completely with exact verified bytes after the answer
    await app.until(
      () => sessionMedia()?.items[0]?.phase === 'ready',
      '10 MiB transfer finished',
      45_000,
    );
    expect(digest(await bytesAt(sessionMedia()?.items[0]?.url))).toBe(digest(bigPng));
    if (!busy.includes(true)) expect(answerMs).toBeLessThan(1000);
  },
  TIMEOUT,
);

test(
  'multi-frame load and Show older images paginate cleanly over the relay with ping pacing',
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
    // Duplicate click while in flight asks for nothing extra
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
  'older hub and older session: nothing is asked, channel stays open, chat works as today',
  async () => {
    const history = new History();
    history.says('hello');
    history.step([pngOf(png(32, 32))]);

    // Older hub (does not advertise chat_media)
    const oldHub = await startStack('relay', history, {
      hub: { relay: HubRelay, capabilities: DAEMON_CAPABILITIES },
    });
    const { app: appOldHub } = await oldHub.openApp();
    expect(appOldHub.now().manager.chatMedia.get(oldHub.child.sessionId)).toBeUndefined();
    expect(appOldHub.send('still works over old hub')).toBe(true);
    await appOldHub.until(
      () => appOldHub.rows[0]?.chatSubmission?.outcome === 'accepted',
      'chat works over older hub',
      10_000,
    );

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
    await app.until(() => (sessionMedia()?.items.length ?? 0) === 1, 'old image announced', 15_000);
    const oldRef = sessionMedia()?.items[0]?.ref;
    if (!oldRef) throw new Error('Expected old ref');
    app.now().manager.setChatMediaVisible(child.sessionId, oldRef, true);
    await app.until(
      () => sessionMedia()?.items[0]?.phase === 'loading',
      'transfer started',
      10_000,
    );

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
