/**
 * Your own image in your message, over the app's own hooks, real sockets and the real daemon service.
 * Only the browser's image decoder is stood in for (`image-platform.ts`).
 */
import { afterEach, expect, test } from 'bun:test';
import { type UUID, generateId } from '@remi/shared';
import {
  createKillSessionRequest,
  createKillSessionResponse,
  createSessionRotated,
  createTranscriptContent,
} from '@remi/shared/protocol.ts';
import { newDevice } from '../../../daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  startComposerFixture,
} from '../../../daemon/tests/helpers/composer-fixture.ts';
import { removeIdentity } from '../../src/lib/identity-client';
import type { SentImage } from '../../src/lib/sent-images';
import type { UIMessage } from '../../src/types';
import { type AppClient, startAppClient } from '../helpers/app-client';
import { bytesAt, installImagePlatform, taggedPng } from '../helpers/image-platform';

const TIMEOUT = 60_000;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, TIMEOUT);

async function start(
  harness: 'claude' | 'codex' | 'opencode' = 'claude',
  stored: Readonly<Record<string, string>> = {},
) {
  const device = await newDevice();
  const fixture = await startComposerFixture({
    devices: [device.publicKeyRaw],
    mode: 'direct',
    harnesses: [harness],
  });
  cleanups.push(fixture.stop);
  const app = await startAppClient(device, false, stored);
  cleanups.push(app.stop);
  const platform = installImagePlatform(document);
  cleanups.push(() => {
    expect(platform.bitmaps.closed).toBe(platform.bitmaps.opened);
    platform.restore();
  });
  const child = fixture.child(harness);
  app.direct(child.port);
  await app.open(child.sessionId);
  await app.ready();
  return { app, platform, child };
}

const outcomeOf = (app: AppClient, row = 0) => app.rows[row]?.chatSubmission?.outcome;
const imagesOf = (app: AppClient, row: UIMessage | undefined): readonly SentImage[] =>
  app.now().manager.sentImages.get(row?.id ?? '') ?? [];
/** The picture that a message shows, or null. */
const shownBy = async (app: AppClient, row: UIMessage | undefined) => {
  const [image] = imagesOf(app, row);
  return image?.url ? bytesAt(image.url) : null;
};
const messages = (app: AppClient) => app.now().session.messages;

/** The history says what was typed, as the daemon tells it to every client. */
function history(child: ComposerChild, text: string) {
  const message = {
    id: generateId(),
    sessionId: child.sessionId as UUID,
    sender: 'user',
    content: text,
    createdAt: new Date().toISOString(),
    state: 'delivered',
    isEditing: false,
    bullets: [],
  } as unknown as Parameters<typeof createTranscriptContent>[4];
  for (const { id } of child.adapter.directConnections())
    child.adapter.sendRaw(
      id,
      createTranscriptContent(child.sessionId as UUID, generateId(), 'user', text, message, false),
    );
}

test(
  'the preview is there before the result, and stays after it and after the history entry',
  async () => {
    const { app, platform, child } = await start();
    await app.add('a.png', taggedPng('a'));
    let answer = () => {};
    child.launched.beforeEnter(() => new Promise<void>((done) => (answer = done)));
    expect(app.send('look')).toBe(true);
    await app.until(() => imagesOf(app, app.rows[0])[0]?.phase === 'ready', 'the preview');
    expect(outcomeOf(app)).toBe('pending');
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));
    const { id } = app.rows[0] as UIMessage;
    await app.until(() => child.requests.composer === 1, 'the request');
    await Bun.sleep(100);
    answer();
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));

    history(child, 'look');
    await app.until(() => messages(app).some((each) => each.entryUuid), 'the history entry');
    const entry = messages(app).find((each) => each.entryUuid);
    expect(entry).toMatchObject({ id, source: 'transcript', imageCount: 1 });
    expect(await shownBy(app, entry)).toEqual(taggedPng('a'));
    expect(platform.urls.size).toBe(1);
  },
  TIMEOUT,
);

test(
  'a send does not wait for a preview',
  async () => {
    const { app, platform, child } = await start();
    let decode = () => {};
    platform.hold(new Promise<void>((done) => (decode = done)));
    await app.add('a.png', taggedPng('a'));
    expect(app.send('look')).toBe(true);
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    expect(child.requests.composer).toBe(1);
    expect(imagesOf(app, app.rows[0])).toMatchObject([{ phase: 'waiting', url: null }]);
    decode();
    await app.until(() => imagesOf(app, app.rows[0])[0]?.phase === 'ready', 'the preview');
  },
  TIMEOUT,
);

test(
  'two messages with the same text keep their own image, also when the history replaces them',
  async () => {
    const { app, child } = await start('codex');
    for (const [index, name] of ['first', 'second'].entries()) {
      await app.add(`${name}.png`, taggedPng(name));
      app.send('same words');
      await app.until(() => outcomeOf(app, index) === 'accepted', `the ${name} message`);
    }
    const [first, second] = app.rows.map(({ id }) => id);
    const check = async () => {
      for (const [id, name] of [
        [first, 'first'],
        [second, 'second'],
      ]) {
        const row = messages(app).find((each) => each.id === id);
        expect(await shownBy(app, row)).toEqual(taggedPng(name ?? ''));
      }
    };
    await app.until(() => app.now().manager.sentImages.size === 2, 'both previews');
    await check();
    for (const entries of [1, 2]) {
      history(child, 'same words');
      await app.until(
        () => messages(app).filter((each) => each.entryUuid).length === entries,
        `history entry ${entries}`,
      );
      await check();
    }
    // A third entry with the same words is somebody else's message, and it gets no image.
    history(child, 'same words');
    await app.until(() => messages(app).filter((each) => each.entryUuid).length === 3, 'the third');
    const third = messages(app).find((each) => each.id !== first && each.id !== second);
    expect(imagesOf(app, third)).toEqual([]);
    await check();
  },
  TIMEOUT,
);

test(
  'a refused message on its row keeps its image, and so does the draft it goes back into',
  async () => {
    const { app, platform, child } = await start('opencode');
    await child.command('busy');
    await app.add('a.png', taggedPng('a'));
    app.send('later');
    await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
    app.type('newer');
    for (const entry of Reflect.get(Reflect.get(child.composer, 'queue'), 'entries'))
      Reflect.set(entry, 'expiresAt', 0);
    await app.until(() => outcomeOf(app) === 'refused', 'the row to be refused');
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));

    app.type('');
    app.now().chat.handlePutBackMessage(app.rows[0] as UIMessage);
    await app.until(() => app.images.length === 1 && app.rows.length === 0, 'the draft');
    await app.until(() => app.now().manager.sentImages.size === 0, 'the row to have none');
    await child.command('idle');
    expect(app.send(app.draft)).toBe(true);
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));
    expect(platform.urls.size).toBe(1);
  },
  TIMEOUT,
);

test(
  'a message with an unknown outcome keeps its image',
  async () => {
    const { app, child } = await start('opencode');
    await child.command('busy');
    await app.add('a.png', taggedPng('a'));
    app.send('later');
    await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
    await child.command('close-child');
    await app.until(() => outcomeOf(app) === 'uncertain', 'the outcome to be unknown');
    await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));
  },
  TIMEOUT,
);

test(
  'an image that cannot be decoded leaves the message with its count',
  async () => {
    const { app, platform } = await start();
    platform.broken.add('a.png');
    await app.add('a.png', taggedPng('a'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    expect(app.rows[0]).toMatchObject({ imageCount: 1 });
    expect(imagesOf(app, app.rows[0])).toMatchObject([{ phase: 'lost', url: null }]);
    expect(platform.urls.size).toBe(0);
  },
  TIMEOUT,
);

test(
  'a message keeps its image while another conversation loads and its row is put aside',
  async () => {
    const { app, child } = await start('opencode');
    await child.command('busy');
    await app.add('a.png', taggedPng('a'));
    app.send('later');
    await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
    for (const { id } of child.adapter.directConnections())
      child.adapter.sendRaw(
        id,
        createSessionRotated(child.sessionId as UUID, generateId(), '/fixture/new.jsonl'),
      );
    await app.until(() => app.rows.length === 0, 'the row to be put aside');
    await app.until(() => app.rows.length === 1, 'the row to be back');
    await Bun.sleep(1500);
    expect(await shownBy(app, app.rows[0])).toEqual(taggedPng('a'));
  },
  TIMEOUT,
);

test(
  'after an unknown outcome, equal text shows no image that may belong to the other message',
  async () => {
    const { app, platform, child } = await start('opencode');
    await child.command('busy');
    await app.add('first.png', taggedPng('first'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'queued', 'the first message to be queued');
    // Its result is lost. It may land, now or later, or never.
    await child.command('close-child');
    await app.until(() => outcomeOf(app) === 'uncertain', 'the outcome to be unknown');
    await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
    await child.command('idle');
    app.direct(child.port);
    await app.open(child.sessionId);
    await app.ready();
    await app.add('second.png', taggedPng('second'));
    app.send('look');
    await app.until(() => outcomeOf(app, 1) === 'accepted', 'the second message');
    const [first, second] = app.rows.map(({ id }) => id);
    const row = (id: string | undefined) => messages(app).find((each) => each.id === id);
    await app.until(() => imagesOf(app, row(second))[0]?.phase === 'ready', 'both previews');
    expect(await shownBy(app, row(first))).toEqual(taggedPng('first'));

    // The history of one of them. It takes the first row, and it can be the second message.
    history(child, 'look');
    await app.until(() => row(first)?.entryUuid, 'the first entry');
    expect(row(first)).toMatchObject({ imageCount: 1, entryInDoubt: true });
    await app.until(() => imagesOf(app, row(first)).length === 0, 'its preview to be released');
    expect(platform.urls.size).toBe(1);
    // The other row is still the second message, and nothing else.
    expect(await shownBy(app, row(second))).toEqual(taggedPng('second'));

    // The uncertain one did land as well. Which entry was whose is still not known.
    history(child, 'look');
    await app.until(() => row(second)?.entryUuid, 'the second entry');
    expect(row(second)).toMatchObject({ imageCount: 1, entryInDoubt: true });
    await app.until(() => platform.urls.size === 0, 'the second preview to be released');

    // It ends here: the next message with this text is not in doubt.
    await child.command('idle');
    await app.add('third.png', taggedPng('third'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the third message');
    const { id: third } = app.rows[0] as UIMessage;
    history(child, 'look');
    await app.until(() => row(third)?.entryUuid, 'the third entry');
    expect(await shownBy(app, row(third))).toEqual(taggedPng('third'));
  },
  TIMEOUT,
);

test(
  'a removed row lets its preview go although new messages keep coming',
  async () => {
    const { app, platform } = await start();
    await app.add('a.png', taggedPng('a'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    await app.until(() => platform.urls.size === 1, 'the preview');
    const other = { ...(app.rows[0] as UIMessage), imageCount: undefined };
    app.now().session.setMessages([]);
    await app.until(() => app.rows.length === 0, 'the row to go');
    const removed = Date.now();
    while (platform.urls.size > 0 && Date.now() - removed < 5000) {
      app.now().session.setMessages((all) => [...all, { ...other, id: generateId() } as UIMessage]);
      await Bun.sleep(50);
    }
    expect(platform.urls.size).toBe(0);
    expect(Date.now() - removed).toBeLessThan(2500);
  },
  TIMEOUT,
);

test(
  'with One line from the start nothing is decoded before a person opens it',
  async () => {
    const { app, platform } = await start('claude', {
      'remi-settings': JSON.stringify({ imagesInChat: 'line' }),
    });
    expect(app.now().settings.imagesInChat).toBe('line');
    await app.add('a.png', taggedPng('a'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    await Bun.sleep(200);
    expect(imagesOf(app, app.rows[0])).toMatchObject([{ phase: 'waiting' }]);
    expect([platform.decoded, platform.urls.size]).toEqual([[], 0]);
    app.now().manager.loadSentImages(app.rows[0]?.id ?? '');
    await app.until(() => imagesOf(app, app.rows[0])[0]?.phase === 'ready', 'the image');
    expect(platform.decoded).toEqual(['a.png']);
  },
  TIMEOUT,
);

test(
  'a choice in another tab holds here at once, also for the next image',
  async () => {
    const { app, platform } = await start();
    expect(app.now().settings.imagesInChat).toBe('previews');
    localStorage.setItem('remi-settings', JSON.stringify({ imagesInChat: 'line' }));
    window.dispatchEvent(Object.assign(new Event('storage'), { key: 'remi-settings' }));
    await app.until(() => app.now().settings.imagesInChat === 'line', 'the choice');
    await app.add('a.png', taggedPng('a'));
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    await Bun.sleep(200);
    expect(platform.decoded).toEqual([]);
  },
  TIMEOUT,
);

const REMOVALS: ReadonlyArray<
  readonly [string, (app: AppClient, child: ComposerChild) => unknown]
> = [
  [
    'the session leaves the list',
    (app, child) =>
      app.now().session.setSessions((all) => all.filter(({ id }) => id !== child.sessionId)),
  ],
  [
    'a person stopped the session',
    (app, child) => {
      const request = createKillSessionRequest(child.sessionId as UUID);
      const { connectionId } = app.connections[0] ?? {};
      if (!connectionId) throw new Error('No connection');
      app.now().manager.sendMessage(connectionId, request);
      for (const { id } of child.adapter.directConnections())
        child.adapter.sendRaw(id, createKillSessionResponse(true, request.id));
    },
  ],
  [
    'the machine is removed',
    (app) => {
      for (const { connectionId } of app.connections) app.now().manager.disconnect(connectionId);
    },
  ],
  ['every machine is removed', (app) => app.now().manager.disconnectAll()],
  ['the identity is removed', () => removeIdentity()],
  ['the messages are cleared', (app) => app.now().session.setMessages([])],
];
for (const [name, remove] of REMOVALS)
  test(
    `no object URL is left after ${name}`,
    async () => {
      const { app, platform, child } = await start('codex');
      for (const [index, image] of ['a', 'b'].entries()) {
        await app.add(`${image}.png`, taggedPng(image));
        app.send(`look at ${image}`);
        await app.until(() => outcomeOf(app, index) === 'accepted', `message ${image}`);
      }
      await app.until(() => platform.urls.size === 2, 'both previews');
      await remove(app, child);
      await app.until(() => platform.urls.size === 0, 'every URL to be revoked');
      await app.until(() => app.now().manager.sentImages.size === 0, 'the messages to show none');
    },
    TIMEOUT,
  );

test(
  'an image that is removed from the draft leaves nothing',
  async () => {
    const { app, platform } = await start();
    await app.add('a.png', taggedPng('a'));
    await app.until(() => platform.urls.size === 1, 'the preview');
    const [image] = app.images;
    app.now().manager.removeComposerImage(app.now().session.activeSessionId as UUID, image?.id ?? '');
    expect(platform.urls.size).toBe(0);
  },
  TIMEOUT,
);

test(
  'nothing of a picture is in browser storage',
  async () => {
    const touched: string[] = [];
    const before = ['sessionStorage', 'indexedDB', 'caches'].map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );
    cleanups.push(() => {
      for (const [name, descriptor] of before)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    });
    for (const [name] of before)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          touched.push(name);
          return undefined;
        },
      });
    const { app, platform } = await start();
    const picture = taggedPng('secret-picture');
    await app.add('secret-name.png', picture);
    app.send('look');
    await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    await app.until(() => platform.urls.size === 1, 'the preview');
    const stored = JSON.stringify(
      Array.from({ length: localStorage.length }, (_, index) => {
        const key = localStorage.key(index) ?? '';
        return [key, localStorage.getItem(key)];
      }),
    );
    for (const part of [
      'secret',
      'blob:',
      'data:image',
      Buffer.from(picture).toString('base64').slice(0, 40),
    ])
      expect(stored).not.toContain(part);
    expect(touched).toEqual([]);
  },
  TIMEOUT,
);
