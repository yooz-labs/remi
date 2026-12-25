/**
 * The message box over the real daemon service (ADR 0053): the app's own hooks, its real sockets, and
 * U2's composer fixture on Direct and through the real Worker. The programs in the terminals are
 * inert. What the fixture cannot be brought to comes from `scripted-daemon.ts`, over the same wire.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COMPOSER_CLEAR_CAPABILITY,
  COMPOSER_DELIVERIES,
  COMPOSER_REFUSAL_CODES,
  COMPOSER_UNCERTAIN_CODES,
  type ComposerSubmitOutcome,
  type HelloAckMessage,
  type UUID,
  type UnlockedIdentity,
  composerPath,
  createError,
  createHelloAck,
  createIdentity,
  relayV2,
} from '@remi/shared';
import { createSessionRotated, createUserInput } from '@remi/shared/protocol.ts';
import { DAEMON_CAPABILITIES } from '../../../daemon/src/cli/capabilities.ts';
import { HubRelay } from '../../../daemon/src/remote/hub-relay.ts';
import { paste, report } from '../../../daemon/tests/composer/fixture.ts';
import { JPEG, PNG, newDevice } from '../../../daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  type ComposerHarness,
  startComposerFixture,
} from '../../../daemon/tests/helpers/composer-fixture.ts';
import { tapWorker } from '../../../daemon/tests/helpers/worker-tap.ts';
import vectors from '../../../shared/tests/fixtures/composer/vectors.json';
import { draftKeyOf, registerDraftBox } from '../../src/lib/composer-draft';
import { projectComposerReadiness } from '../../src/lib/composer-readiness';
import { ComposerRoutes } from '../../src/lib/composer-routes';
import { COMPUTER_DRAFT, IMAGE_EXPIRED, clearOutcomeText, composerOutcomeText } from '../../src/lib/unified-composer';
import type { ConnectionId, UIMessage } from '../../src/types';
import { type AppClient, startAppClient } from '../helpers/app-client';
import {
  COMPOSER_CAPABILITIES,
  type ScriptedDaemonOptions,
  V097_CAPABILITIES,
  startScriptedDaemon,
} from '../helpers/scripted-daemon';

const TIMEOUT = 60_000;
/** Longer than anything that could still send by itself: the queue looks ten times a second. */
const QUIET = 400;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, TIMEOUT);

type Route = 'direct' | 'relay';
const ROUTES: Route[] = ['direct', 'relay'];

describe('clearing the computer draft', () => {
  for (const mode of ROUTES) {
    test(`preserves the browser draft and waits for Send over ${mode}`, async () => {
      const { fixture, app } = await start({ mode, harnesses: ['claude'] });
      const child = fixture.child('claude');
      await open(app, fixture, child);
      await app.ready();
      await child.launched.print(report('idle'));
      await child.launched.type('computer draft');
      await Bun.sleep(1_000);
      expect(app.send('browser draft')).toBe(true);
      const clear = await app.until(() => app.now().state.sendRefusal?.clear, 'the clear action');
      expect(app.refusal).toBe(COMPUTER_DRAFT);
      expect(app.draft).toBe('browser draft');
      const beforeRefresh = app.connections[0]?.composerRoutes?.find((route) => route.sessionId === child.sessionId);
      const [connection] = child.adapter.directConnections();
      if (!beforeRefresh || !connection) throw new Error('No attached route');
      child.adapter.sendRaw(connection.id, createHelloAck('1.0.0', child.sessionId, {
        attachState: 'attached',
        binding: { identity: child.binding(), transcriptPath: null },
        capabilities: ['unified_composer', COMPOSER_CLEAR_CAPABILITY],
        composer: { input: true, attachments: true },
      }));
      await app.until(() => app.connections[0]?.composerRoutes?.some(
        (route) => route.sessionId === child.sessionId && route !== beforeRefresh,
      ), 'a refreshed hello');
      expect(await clear()).toMatchObject({ outcome: 'cleared' });
      expect(await child.written()).toBe('computer draft\x03');
      expect(app.draft).toBe('browser draft');
      expect(child.requests.composer).toBe(1);
      expect(app.send(app.draft)).toBe(true);
      await app.until(() => child.launched.bytes().endsWith('browser draft\x1b[201~\r'), 'the second Send');
      await child.launched.took('browser draft');
      await app.until(() => outcomeOf(app) === 'accepted', 'the browser message to be accepted');
    }, TIMEOUT);
  }

  test('still offers Clear when the user edited the browser draft before the refusal', async () => {
    let admitted = false;
    let allow: () => void = () => {};
    const boundary = new Promise<void>((resolve) => { allow = resolve; });
    const { fixture, app } = await start({
      mode: 'direct', harnesses: ['claude'],
      beforeClear: () => { admitted = true; return boundary; },
    });
    const child = fixture.child('claude');
    try {
      await open(app, fixture, child);
      await app.ready();
      await child.launched.type('computer draft');
      expect(app.send('first text')).toBe(true);
      await app.until(() => admitted, 'the submitted message at the write lane');
      app.type('new browser draft');
    } finally {
      allow();
    }
    await app.until(() => app.now().state.sendRefusal?.clear, 'Clear for the refused message');
    expect(app.draft).toBe('new browser draft');
    expect(app.rows).toMatchObject([{ state: 'failed', unsent: { text: 'first text' } }]);
  }, TIMEOUT);

  for (const older of ['hub', 'session'] as const) {
    test(`a relay with an older ${older} keeps the original draft notice`, async () => {
      const { fixture, app } = await start({
        mode: 'relay', harnesses: ['claude'],
        ...(older === 'hub' && { hub: { relay: HubRelay, capabilities: DAEMON_CAPABILITIES } }),
      });
      const child = fixture.child('claude');
      if (older === 'session') {
        const send = child.adapter.sendRaw.bind(child.adapter);
        child.adapter.sendRaw = (id, message) => send(id, message.type === 'hello_ack'
          ? { ...message, capabilities: (message.capabilities ?? []).filter((cap) => cap !== COMPOSER_CLEAR_CAPABILITY) }
          : message);
      }
      await open(app, fixture, child);
      await app.ready();
      await child.launched.type('computer draft');
      expect(app.send('browser draft')).toBe(true);
      await app.until(() => app.refusal, 'the refused draft');
      expect(app.refusal).toBe(composerOutcomeText({ outcome: 'refused', code: 'tui_busy' }));
      expect(app.now().state.sendRefusal?.clear).toBeUndefined();
      expect(app.draft).toBe('browser draft');
      expect(await child.written()).toBe('computer draft');
    }, TIMEOUT);
  }

  test('clear outcomes have one plain sentence or dismiss the notice', () => {
    const refused = {
      busy: 'Wait until the agent is idle before clearing its message box.',
      prompt_up: 'Answer the waiting prompt before clearing the message box.',
      too_soon: 'Wait five seconds after Ctrl-C before trying again.',
      not_needed: 'The message box at the computer is already empty.',
      unsupported: 'This agent does not support clearing its message box remotely.',
      unavailable: 'The message box at the computer is unavailable.',
    } as const;
    for (const code of Object.keys(refused) as Array<keyof typeof refused>)
      expect(clearOutcomeText({ outcome: 'refused', code })).toBe(refused[code]);
    expect(clearOutcomeText({ outcome: 'uncertain' })).toBe(
      'Check the computer to see whether its message box cleared.',
    );
    expect(clearOutcomeText({ outcome: 'cleared' })).toBeNull();
  });
});

async function client(device: UnlockedIdentity | null, autoReconnect = false): Promise<AppClient> {
  const app = await startAppClient(device, autoReconnect);
  cleanups.push(app.stop);
  return app;
}

async function start(options: ComposerFixtureOptions) {
  const device = await newDevice();
  const fixture = await startComposerFixture({ devices: [device.publicKeyRaw], ...options });
  cleanups.push(fixture.stop);
  const app = await client(options.mode === 'no-auth' ? null : device);
  return { fixture, app, device };
}

const pinOf = (fixture: ComposerFixture) => ({
  relayUrl: fixture.worker?.wsUrl ?? '',
  machinePublicKey: relayV2.b64u(
    new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
  ),
});

/** Open one session over the fixture's route. */
async function open(app: AppClient, fixture: ComposerFixture, child: { port: number; sessionId: string }) {
  if (fixture.mode === 'relay') await app.relay(pinOf(fixture));
  else app.direct(child.port);
  await app.open(child.sessionId);
}

/** The daemon went back to v0.9.7: its later acks do not list the composer, while `older`. */
function olderAcks(child: ComposerChild): { older: boolean } {
  const now = { older: true };
  const sendRaw = child.adapter.sendRaw.bind(child.adapter);
  child.adapter.sendRaw = (id, message) =>
    sendRaw(
      id,
      now.older && message.type === 'hello_ack'
        ? { ...message, capabilities: V097_CAPABILITIES }
        : message,
    );
  return now;
}

/** Everything that reached the harness itself: its terminal, or its server. */
const reached = async (child: ComposerChild) =>
  `${await child.written()}${JSON.stringify(child.turns())}`;
const count = (text: string, part: string) => text.split(part).length - 1;
const outcomeOf = (app: AppClient, row = 0) => app.rows[row]?.chatSubmission?.outcome;

describe.each(ROUTES)('on %s', (mode) => {
  test(
    'one body sends text to every harness that takes it',
    async () => {
      const { fixture, app } = await start({ mode });
      for (const child of fixture.children) {
        await open(app, fixture, child);
        await app.ready();
        expect(app.readiness).toMatchObject({ path: 'unified', routeMode: mode });
        const text = `hello ${child.sessionId}`;
        expect(app.send(text)).toBe(true);
        expect(app.draft).toBe('');
        await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
        expect(app.refusal).toBeNull();
        expect(count(await reached(child), text)).toBe(1);
        expect(child.requests).toMatchObject({ composer: 1, typed: 0, structured: 0 });
      }
    },
    TIMEOUT,
  );

  test(
    'a message that waits for the turn is queued, and one later result settles it',
    async () => {
      const { fixture, app } = await start({ mode, harnesses: ['opencode'] });
      const child = fixture.child('opencode');
      await open(app, fixture, child);
      await app.ready();
      await child.command('busy');
      app.send('later');
      await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
      expect(app.rows[0]?.chatSubmission?.label).toBe('Queued. It will be sent when this turn ends.');
      // The box is free for the next message, and nothing of the first is written yet.
      expect(app.readiness?.status).toBe('ready');
      expect(await child.written()).toBe('');
      await child.command('idle');
      await app.until(() => outcomeOf(app) === 'accepted', 'the queued message to start');
      expect(count(await child.written(), 'later')).toBe(1);

      await child.command('busy');
      expireSoon(child);
      app.send('too late');
      await app.until(() => outcomeOf(app, 1) === 'queued', 'the second one to be queued');
      await app.until(() => app.refusal !== null, 'it to expire');
      expect(app.refusal).toBe(composerOutcomeText({ outcome: 'refused', code: 'queue_expired' }));
      expect(app.draft).toBe('too late');
      expect(app.rows).toHaveLength(1);
      await child.command('idle');
      await Bun.sleep(QUIET);
      expect(await child.written()).not.toContain('too late');
      expect(child.requests.composer).toBe(2);
    },
    TIMEOUT,
  );

  test(
    'a connection lost while a message is queued leaves it unknown, and it is never sent again',
    async () => {
      const { fixture, app } = await start({ mode, harnesses: ['opencode'] });
      const child = fixture.child('opencode');
      await open(app, fixture, child);
      await app.ready();
      await child.command('busy');
      app.send('later');
      await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
      await child.command('close-child');
      await app.until(() => outcomeOf(app) === 'uncertain', 'the row to be settled');
      expect(app.rows[0]?.chatSubmission?.label).toBe(
        'Connection lost while queued. Check the session before you send again.',
      );
      await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
      await open(app, fixture, child);
      await app.ready();
      await Bun.sleep(QUIET);
      expect(child.requests.composer).toBe(1);
      expect(outcomeOf(app)).toBe('uncertain');
      expect(app.draft).toBe('');
    },
    TIMEOUT,
  );

  for (const [harness, image] of [
    ['claude', PNG],
    ['codex', JPEG],
  ] as const)
    test(
      `an image and its text go out in one request: ${harness}`,
      async () => {
        const { fixture, app } = await start({ mode, harnesses: [harness] });
        const child = fixture.child(harness);
        await open(app, fixture, child);
        await app.ready();
        expect(app.picker).toBe(true);
        const adding = app.add('one image', image);
        // A send waits for the image, and keeps the text.
        expect(app.send('look')).toBe(false);
        expect(app.draft).toBe('look');
        await adding;
        expect(app.images).toMatchObject([{ filename: 'one image', phase: 'staged' }]);
        expect(child.requests.composer).toBe(0);
        expect(app.send('look')).toBe(true);
        await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
        expect(app.rows[0]).toMatchObject({ content: 'look', imageCount: 1 });
        expect(app.images).toEqual([]);
        const sent = await reached(child);
        expect(count(sent, 'look')).toBe(1);
        expect(sent).toMatch(/\.(png|jpe?g)/);
        expect(child.requests).toMatchObject({ composer: 1, typed: 0, structured: 0, inserts: 0 });
      },
      TIMEOUT,
    );

  test(
    'a session that takes no images has no picker',
    async () => {
      const { fixture, app } = await start({ mode, harnesses: ['agy'] });
      const child = fixture.child('agy');
      await open(app, fixture, child);
      await app.ready();
      expect(app.picker).toBe(false);
      await app.add('no.png', PNG);
      expect(app.images).toEqual([]);
      expect(child.requests.uploads).toBe(0);
    },
    TIMEOUT,
  );
});

/** The fixture's queue holds a message for half an hour. */
function expireSoon(child: ComposerChild): void {
  const queue = Reflect.get(child.composer, 'queue');
  Reflect.set(Reflect.get(queue, 'deps'), 'lifetimeMs', 300);
}

test(
  'on a daemon without authentication there is text and no picker',
  async () => {
    const { fixture, app } = await start({ mode: 'no-auth', harnesses: ['claude', 'codex'] });
    for (const child of fixture.children) {
      await open(app, fixture, child);
      await app.ready();
      expect(app.picker).toBe(false);
      expect(app.send('hello')).toBe(true);
      await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
      expect(count(await reached(child), 'hello')).toBe(1);
      expect(child.requests).toMatchObject({ composer: 1, uploads: 0, typed: 0, structured: 0 });
    }
  },
  TIMEOUT,
);

describe('during a turn', () => {
  const DURING: ReadonlyArray<readonly [ComposerHarness, string]> = [
    ['claude', 'pty_submitted'],
    ['codex', 'steered'],
  ];
  for (const [harness, delivery] of DURING)
    test(
      `${harness} takes a message into the running turn: ${delivery}`,
      async () => {
        const { fixture, app } = await start({ mode: 'direct', harnesses: [harness] });
        const child = fixture.child(harness);
        await open(app, fixture, child);
        await app.ready();
        await child.command('busy');
        app.send('now');
        await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
        expect(child.results).toMatchObject([{ outcome: 'accepted', delivery }]);
        expect(count(await reached(child), 'now')).toBe(1);
      },
      TIMEOUT,
    );

  test(
    'agy refuses it as busy, the draft stays, and nothing is sent when the turn ends',
    async () => {
      const { fixture, app } = await start({ mode: 'direct', harnesses: ['agy'] });
      const child = fixture.child('agy');
      await open(app, fixture, child);
      await app.ready();
      // The turn gives the session its first conversation, which no ack announces. The first send
      // learns that, and the list tells this client which one it is.
      await child.command('busy');
      app.send('wait');
      await app.until(() => app.refusal !== null, 'the first refusal');
      expect(app.refusal).toContain('Your message was not sent.');
      await app.until(
        () => app.connections[0]?.composerRoutes?.[0]?.binding.harnessSessionId,
        'the conversation to be known',
      );
      expect(app.draft).toBe('wait');
      app.send('wait');
      await app.until(
        () => app.refusal === 'The agent is working. Your message was not sent.',
        'the busy refusal',
      );
      expect(app.offersSendAgain).toBe(true);
      expect(app.draft).toBe('wait');
      expect(app.rows).toEqual([]);
      await child.command('idle');
      await Bun.sleep(QUIET);
      expect(await child.written()).toBe('');
      expect(child.requests).toMatchObject({ composer: 2, typed: 0 });
      // Only the person sends it.
      app.send(app.draft);
      await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
      expect(await child.written()).toBe(`${paste('wait')}\r`);
    },
    TIMEOUT,
  );
});

test(
  'what the terminal is doing refuses a message, and the text, the reply and the image come back',
  async () => {
    const { fixture, app } = await start({ mode: 'direct', harnesses: ['claude'] });
    const child = fixture.child('claude');
    await open(app, fixture, child);
    await app.ready();
    await app.add('kept.png', PNG);
    const refusedAs = async (text: string, message: string) => {
      expect(app.send(text)).toBe(true);
      await app.until(() => app.refusal === message, message);
      expect(app.draft).toBe(text);
      expect(app.rows).toEqual([]);
      expect(app.images).toMatchObject([{ filename: 'kept.png', phase: 'staged' }]);
      expect(app.offersSendAgain).toBe(false);
    };
    await refusedAs(
      '! ls',
      'A message that starts with ! would run as a shell command. Your message was not sent.',
    );
    await child.command('hold');
    await refusedAs('one', 'Answer the waiting prompt first. Your message was not sent.');
    await child.command('release');
    await child.launched.type('x');
    app.now().state.setReplyContexts(
      new Map([[child.sessionId, { messageId: child.sessionId, content: 'quoted' }]]),
    );
    // A tap comes after React's effects, one of which gives the reply to Send.
    await app.until(() => app.now().state.replyContextsRef.current.size > 0, 'the reply');
    await refusedAs(
      'two',
      COMPUTER_DRAFT,
    );
    expect(app.now().chat.sessionReplyContext?.content).toBe('quoted');
    expect(await child.written()).toBe('x');
    expect(child.requests).toMatchObject({ composer: 3, typed: 0, inserts: 0 });
  },
  TIMEOUT,
);

test(
  'an image that the host no longer has expires on the draft, and the text stays',
  async () => {
    const { fixture, app } = await start({ mode: 'direct', harnesses: ['claude'] });
    const child = fixture.child('claude');
    await open(app, fixture, child);
    await app.ready();
    await app.add('gone.png', PNG);
    await child.images?.close();
    app.send('look');
    await app.until(() => app.refusal !== null, 'the refusal');
    expect(app.refusal).toBe(
      composerOutcomeText({ outcome: 'refused', code: 'attachment_unavailable' }),
    );
    expect(app.draft).toBe('look');
    expect(app.images).toMatchObject([{ phase: 'expired', message: IMAGE_EXPIRED }]);
    // The text does not go out alone while the lost image is on the draft.
    expect(app.send('look')).toBe(false);
    expect(await child.written()).toBe('');
    app.now().manager.removeComposerImage(child.sessionId, app.images[0]?.id ?? '');
    await app.until(() => app.images.length === 0, 'the image to be removed');
    expect(app.send('look')).toBe(true);
    await app.until(() => outcomeOf(app) === 'accepted', 'the text to be accepted');
  },
  TIMEOUT,
);

describe('on relay, a lost channel expires the image', () => {
  const LARGE = new Uint8Array(3 * 1024 * 1024);
  LARGE.set(PNG.subarray(0, 64));
  for (const [when, image] of [
    ['during the upload', LARGE],
    ['with a staged chip', PNG],
  ] as const)
    test(
      when,
      async () => {
        const { fixture, app } = await start({ mode: 'relay', harnesses: ['codex'] });
        const child = fixture.child('codex');
        await open(app, fixture, child);
        await app.ready();
        const adding = app.add('image', image);
        if (image === LARGE) {
          await app.until(() => (app.images[0]?.progress ?? 0) > 0, 'the first chunk');
          expect(app.images[0]?.phase).toBe('uploading');
        } else {
          await adding;
          expect(app.images[0]?.phase).toBe('staged');
        }
        app.type('look');
        await child.command('close-child');
        await app.until(() => app.images[0]?.phase === 'expired', 'the image to expire');
        expect(app.images[0]?.message).toBe('Image expired. Add it again.');
        await adding;
        await app.until(() => app.connections[0]?.status !== 'connected', 'the channel to end');
        const { uploads } = child.requests;
        await open(app, fixture, child);
        await app.ready();
        await Bun.sleep(QUIET);
        expect(app.images).toMatchObject([{ phase: 'expired' }]);
        expect(app.draft).toBe('look');
        expect(child.requests).toMatchObject({ composer: 0, uploads });
        // Added again by the person, it replaces the expired one and goes out.
        await app.add('image', PNG);
        expect(app.images).toMatchObject([{ phase: 'staged' }]);
        app.send('look');
        await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
        expect(child.turns()).toHaveLength(1);
      },
      TIMEOUT,
    );
});

test(
  'an image from one route expires when the session is reached over another',
  async () => {
    const { fixture, app, device } = await start({ mode: 'relay', harnesses: ['claude'] });
    const child = fixture.child('claude');
    await open(app, fixture, child);
    await app.ready();
    await app.add('image', PNG);
    expect(app.images).toMatchObject([{ phase: 'staged' }]);
    app.direct(child.port);
    await app.until(
      () =>
        app.now().session.sessions.find((each) => each.id === child.sessionId)?.connectionId ===
        `127.0.0.1:${child.port}`,
      'the session on the direct connection',
    );
    await app.until(() => app.images[0]?.phase === 'expired', 'the image to expire');
    expect(device).toBeDefined();
  },
  TIMEOUT,
);

// --- Which path ---------------------------------------------------------------------------------

async function scripted(options: Omit<ScriptedDaemonOptions, 'state'> & { state?: string }) {
  let { state } = options;
  if (!state) {
    const own = mkdtempSync(join(tmpdir(), 'remi-scripted-'));
    cleanups.push(() => rmSync(own, { recursive: true, force: true }));
    state = own;
  }
  const daemon = await startScriptedDaemon({ ...options, state });
  cleanups.push(daemon.stop);
  return daemon;
}

const V097: Partial<HelloAckMessage> = {
  capabilities: V097_CAPABILITIES,
  acceptsTypedChat: true,
};
const COMPOSER: Partial<HelloAckMessage> = {
  capabilities: COMPOSER_CAPABILITIES,
  composer: { input: true, attachments: true },
  // What an older client decides from, so that a wrong path would send something.
  acceptsTypedChat: true,
};

/** Every text frame that this client sends to a direct daemon from now on. */
function sentTo(port: number) {
  const tap = tapWorker(`ws://127.0.0.1:${port}`);
  cleanups.push(tap.stop);
  return () =>
    tap.frames.filter(({ sent }) => sent).map(({ bytes }) => new TextDecoder().decode(bytes));
}
const plain = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');

describe('the path rule', () => {
  for (const { name, route, hub, session, path } of vectors.paths) {
    // The shared rule lets one older end decide alone. This client also waits for the other one.
    const own = session && (hub || route === 'direct') ? path : 'wait';
    test(`${name} is ${path}${own === path ? '' : ', and waits here'}`, () => {
      const routes = new ComposerRoutes(route as Route);
      const ack = (value: object, sessionId: string | null) =>
        ({ ...value, sessionId }) as unknown as HelloAckMessage;
      const binding = { harness: 'claude', harnessSessionId: null };
      if (session) routes.hello(ack(session, 'one'), binding);
      if (hub) routes.hello(ack(hub, null), binding);
      expect(routes.path('one')).toBe(own as 'wait');
      expect(composerPath(route as Route, hub, session)).toBe(path as 'wait');
    });
  }

  test('is decided once for a socket, and again on the next one', () => {
    const routes = new ComposerRoutes('direct');
    const ack = (capabilities: string[]) =>
      ({ protocolVersion: 1, capabilities, sessionId: 'one' }) as unknown as HelloAckMessage;
    const binding = { harness: 'claude', harnessSessionId: null };
    routes.hello(ack(COMPOSER_CAPABILITIES), binding);
    routes.hello(ack(V097_CAPABILITIES), binding);
    expect(routes.get('one')).toMatchObject({ path: 'unified', composer: null });
    routes.clear();
    routes.hello(ack(V097_CAPABILITIES), binding);
    expect(routes.get('one')?.path).toBe('legacy');
  });

  describe('a full table takes the next hello', () => {
    const binding = { harness: 'claude', harnessSessionId: null };
    const ack = (sessionId: string | null, capabilities: readonly string[] = COMPOSER_CAPABILITIES) =>
      ({
        protocolVersion: 1,
        capabilities,
        sessionId,
        attachState: 'attached',
      }) as unknown as HelloAckMessage;
    const full = () => {
      const routes = new ComposerRoutes('relay');
      routes.hello(ack(null), binding);
      for (let n = 1; n <= 64; n++) routes.hello(ack(`s${n}`), binding);
      expect(routes.all).toHaveLength(64);
      return routes;
    };

    const lost = (sessionId: string) =>
      createError('SESSION_NOT_FOUND', 'Child connection closed; pending delivery uncertain', {
        sessionId,
      });
    /** What the connection manager passes. */
    const relay = (selected?: string, pendingSession: string | null = null) => ({
      mode: 'relay' as const,
      relayResumeSessionId: selected,
      composer: { pendingSession },
    });

    test('and forgets the sessions that ended, were left or were lost before any other', () => {
      const routes = full();
      routes.detach('s5');
      routes.detach('s60');
      routes.bind('s60', binding);
      routes.lost(lost('s61'));
      expect(routes.path('s60')).toBe('unified');
      expect(routes.get('s61')).toMatchObject({ path: 'unified', attachState: 'attached' });
      routes.hello(ack('new'), binding, relay('new'));
      expect(routes.path('new')).toBe('unified');
      expect(routes.all).toHaveLength(62);
      expect(['s1', 's5', 's60', 's61'].map((id) => routes.path(id))).toEqual([
        'unified',
        'wait',
        'wait',
        'wait',
      ]);
    });

    test('and forgets the one opened longest ago of those that never said they are attached', () => {
      const routes = new ComposerRoutes('relay');
      routes.hello(ack(null), binding);
      const queued = (id: string) => ({ ...ack(id), attachState: 'queued' as const });
      for (let n = 1; n <= 64; n++) routes.hello(queued(`s${n}`), binding, relay(`s${n}`));
      routes.hello(queued('s1'), binding, relay('s1')); // Opened again, so `s2` is now the oldest.
      routes.hello(ack('new'), binding, relay('new'));
      expect(routes.all).toHaveLength(64);
      expect(['new', 's1', 's2', 's3'].map((id) => routes.path(id))).toEqual([
        'unified',
        'unified',
        'wait',
        'unified',
      ]);
    });

    test('and never forgets an open one: attached, selected or with a message on its way', () => {
      const routes = full();
      // Only `s1` is still attached. The others closed, and no update said that they ended.
      for (let n = 2; n <= 64; n++) routes.lost(lost(`s${n}`));
      for (let n = 65; n <= 200; n++) {
        routes.hello(ack(`s${n}`), binding, relay('s2', 's3'));
        routes.lost(lost(`s${n}`));
      }
      expect(routes.path('s200')).toBe('unified');
      expect(routes.all.length).toBeLessThanOrEqual(64);
      expect(['s1', 's2', 's3', 's4'].map((id) => routes.path(id))).toEqual([
        'unified',
        'unified',
        'unified',
        'wait',
      ]);
      routes.hello(ack('s1', V097_CAPABILITIES), binding, relay('s1'));
      expect(routes.path('s1')).toBe('unified');
    });

    test('and grows rather than refuse one while all are attached', () => {
      const routes = full();
      routes.hello(ack('new'), binding, relay('new'));
      expect(routes.path('new')).toBe('unified');
      expect(routes.path('s1')).toBe('unified');
      expect(routes.all).toHaveLength(65);
    });
  });
});

describe('a v0.9.7 daemon gets the frames of v0.9.7', () => {
  // Recorded from the v0.9.7 client with this same test.
  const RECORDED = {
    claude:
      '{"type":"user_input","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","content":"hello"}',
    codex:
      '{"type":"chat_submit_request","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":1,"binding":{"harness":"codex","harnessSessionId":"<uuid>"},"content":"hello"}',
  };
  for (const harness of ['claude', 'codex'] as const)
    test(
      harness,
      async () => {
        const device = await newDevice();
        const daemon = await scripted({ harness, ack: V097, device });
        const sent = sentTo(daemon.port);
        const app = await client(device);
        app.direct(daemon.port);
        await app.open(daemon.sessionId);
        await app.ready();
        expect(app.readiness?.path).toBeUndefined();
        expect(app.send('hello')).toBe(true);
        await app.until(() => daemon.received.length > 0, 'the message');
        const messages = sent().filter((text) => text.includes('"content"'));
        expect(messages.map(plain)).toEqual([RECORDED[harness]]);
        expect(sent().join()).not.toContain('composer_submit');
      },
      TIMEOUT,
    );
});

test(
  'a message that failed on the older path is never retried on it once the daemon is a new one',
  async () => {
    const device = await newDevice();
    const daemon = await scripted({ harness: 'claude', ack: V097, device });
    const app = await client(device);
    app.direct(daemon.port);
    await app.open(daemon.sessionId);
    await app.ready();
    app.send('hello');
    await app.until(() => daemon.received.length > 0, 'the typed message');
    const id = app.connections[0]?.connectionId as ConnectionId;
    const retry = () => {
      const [row] = app.rows;
      if (!row) throw new Error('No row');
      app.now().chat.handleRetryMessage(row);
    };
    app.now().manager.disconnect(id);
    await app.until(() => app.connections.length === 0, 'the connection to end');
    retry();
    expect(app.rows).toHaveLength(1);
    // The daemon was updated meanwhile.
    daemon.push(COMPOSER);
    app.direct(daemon.port);
    await app.ready();
    expect(app.readiness?.path).toBe('unified');
    retry();
    await app.until(() => app.rows.length === 0, 'the row to go back to the box');
    expect(app.draft).toBe('hello');
    expect(daemon.families()).toEqual(['user_input']);
  },
  TIMEOUT,
);

test(
  'a message that failed on the older path does not replace the draft of another tab',
  async () => {
    const device = await newDevice();
    const daemon = await scripted({ harness: 'claude', ack: V097, device });
    const app = await client(device);
    app.direct(daemon.port);
    await app.open(daemon.sessionId);
    await app.ready();
    app.send('hello');
    await app.until(() => daemon.received.length > 0, 'the typed message');
    app.now().manager.disconnect(app.connections[0]?.connectionId as ConnectionId);
    await app.until(() => app.connections.length === 0, 'the connection to end');
    daemon.push(COMPOSER);
    app.direct(daemon.port);
    await app.ready();
    expect(app.readiness?.path).toBe('unified');
    const retry = () => {
      const [row] = app.rows;
      if (!row) throw new Error('No row');
      app.now().chat.handleRetryMessage(row);
    };
    // The box on screen is empty, and another tab saved a draft for the same session.
    let shown = '';
    const key = draftKeyOf(daemon.sessionId);
    cleanups.push(
      registerDraftBox(key, {
        read: () => shown,
        show: (text) => {
          shown = text;
        },
      }),
    );
    localStorage.setItem(key, 'from another tab');
    retry();
    await Bun.sleep(50);
    expect(shown).toBe('');
    expect(app.draft).toBe('from another tab');
    expect(app.rows).toHaveLength(1);
    localStorage.removeItem(key);
    retry();
    await app.until(() => app.rows.length === 0, 'the row to go back to the box');
    expect(shown).toBe('hello');
    expect(daemon.families()).toEqual(['user_input']);
  },
  TIMEOUT,
);

test(
  'an image on the draft holds the text back on the older path, until a person removes it',
  async () => {
    const { fixture, app } = await start({ mode: 'direct', harnesses: ['claude'] });
    const child = fixture.child('claude');
    await open(app, fixture, child);
    await app.ready();
    await app.add('image.png', PNG);
    expect(app.images).toMatchObject([{ phase: 'staged' }]);
    app.type('look');
    olderAcks(child);
    await child.command('close-child');
    await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
    await open(app, fixture, child);
    await app.ready();
    expect(app.readiness?.path).toBeUndefined();
    expect(app.images).toMatchObject([{ filename: 'image.png', phase: 'expired' }]);
    expect(app.draft).toBe('look');

    const sent = sentTo(child.port);
    const { uploads } = child.requests;
    // The tap records new sockets only, so this one is opened after it.
    await child.command('close-child');
    await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
    await open(app, fixture, child);
    await app.ready();
    await Bun.sleep(QUIET);
    const before = sent().length;
    expect(app.send('look')).toBe(false);
    await Bun.sleep(QUIET);
    expect(sent()).toHaveLength(before);
    expect(app.draft).toBe('look');
    expect(app.rows).toEqual([]);

    app.now().manager.removeComposerImage(child.sessionId as UUID, app.images[0]?.id ?? '');
    await app.until(() => app.images.length === 0, 'the image to be removed');
    await Bun.sleep(QUIET);
    expect(sent()).toHaveLength(before);
    expect(app.send('look')).toBe(true);
    await app.until(() => child.requests.typed > 0, 'the typed message');
    await Bun.sleep(QUIET);
    const typed = sent()
      .slice(before)
      .map((text) => JSON.parse(text) as { type: string; content?: string; raw?: boolean });
    expect(typed.filter(({ content }) => content !== undefined)).toMatchObject([
      { type: 'user_input', content: 'look' },
    ]);
    expect(typed.some(({ raw }) => raw)).toBe(false);
    expect(child.requests).toMatchObject({ typed: 1, composer: 0, inserts: 0, uploads });
  },
  TIMEOUT,
);

describe('a daemon that speaks the composer never gets an older frame', () => {
  const LOSSES: ReadonlyArray<readonly [string, Partial<HelloAckMessage>]> = [
    ['input turns false', { ...COMPOSER, composer: { input: false, attachments: false } }],
    ['the composer field goes missing', { ...COMPOSER, composer: undefined }],
    ['the capability goes missing', V097],
    ['the field cannot be read', { ...COMPOSER, composer: { input: 'yes' } as never }],
  ];
  for (const harness of ['claude', 'codex'] as const)
    for (const [name, ack] of LOSSES)
      test(
        `${harness}: ${name}`,
        async () => {
          const device = await newDevice();
          const daemon = await scripted({ harness, ack: COMPOSER, device });
          const app = await client(device);
          app.direct(daemon.port);
          await app.open(daemon.sessionId);
          await app.ready();
          daemon.push(ack);
          await app.until(() => app.readiness?.status === 'read_only', 'the box to close');
          expect(app.readiness?.path).toBe('unified');
          expect(app.send('hello')).toBe(false);
          expect(app.draft).toBe('hello');
          await app.add('image', PNG);
          await Bun.sleep(QUIET);
          expect(daemon.families()).toEqual([]);
        },
        TIMEOUT,
      );

  test(
    'before the first ack it says Connecting, and sends nothing',
    async () => {
      const device = await newDevice();
      const daemon = await scripted({ harness: 'claude', ack: null, device });
      const app = await client(device);
      app.direct(daemon.port);
      await app.open(daemon.sessionId);
      await app.until(() => app.connections[0]?.status === 'connected', 'the connection');
      expect(app.readiness).toMatchObject({ path: 'wait', status: 'connecting' });
      expect(app.send('hello')).toBe(false);
      expect(app.draft).toBe('hello');
      await app.until(() => app.refusal !== null, 'the reason');
      await Bun.sleep(QUIET);
      expect(daemon.families()).toEqual([]);
      daemon.push(COMPOSER);
      await app.ready();
      // The reason is gone with what caused it, and the text is still there.
      await app.until(() => app.refusal === null, 'the reason to go');
      expect(app.draft).toBe('hello');
      await Bun.sleep(QUIET);
      expect(daemon.families()).toEqual([]);
    },
    TIMEOUT,
  );
});

describe('every result code', () => {
  const answered = async (answer: () => ComposerSubmitOutcome | null) => {
    const device = await newDevice();
    const daemon = await scripted({ harness: 'claude', ack: COMPOSER, device, answer });
    const app = await client(device);
    app.direct(daemon.port);
    await app.open(daemon.sessionId);
    await app.ready();
    return { daemon, app };
  };

  test(
    'a refusal keeps the draft, says why, and is never sent again by itself',
    async () => {
      let code: (typeof COMPOSER_REFUSAL_CODES)[number] = 'busy';
      const { daemon, app } = await answered(() => ({ outcome: 'refused', code }));
      const said = new Set<string>();
      for (code of COMPOSER_REFUSAL_CODES) {
        const before = daemon.received.length;
        expect(app.send(`text ${code}`)).toBe(true);
        const text = composerOutcomeText({ outcome: 'refused', code });
        await app.until(() => app.refusal === text, text);
        expect(text).toEndWith('Your message was not sent.');
        said.add(text);
        expect(app.draft).toBe(`text ${code}`);
        expect(app.rows).toEqual([]);
        expect(app.offersSendAgain).toBe(code === 'busy');
        expect(daemon.received).toHaveLength(before + 1);
        if (code !== 'sequence') continue;
        // Only another socket gets the two back into step.
        await app.until(() => app.readiness?.status === 'needs_reconnect', 'the reconnect state');
        await reconnected(app);
      }
      expect(said.size).toBe(COMPOSER_REFUSAL_CODES.length);
      await Bun.sleep(QUIET);
      expect(daemon.families()).toEqual(COMPOSER_REFUSAL_CODES.map(() => 'composer_submit_request'));
    },
    TIMEOUT,
  );

  test(
    'an unknown outcome stays on its row, and only a reconnect allows another message',
    async () => {
      let code: (typeof COMPOSER_UNCERTAIN_CODES)[number] = 'delivery_unknown';
      const { daemon, app } = await answered(() => ({ outcome: 'uncertain', code }));
      let row = 0;
      for (code of COMPOSER_UNCERTAIN_CODES) {
        app.send(`text ${code}`);
        await app.until(() => outcomeOf(app, row) === 'uncertain', code);
        expect(app.rows[row]?.chatSubmission?.label).toBe(
          composerOutcomeText({ outcome: 'uncertain', code }),
        );
        expect(app.draft).toBe('');
        await app.until(() => app.readiness?.status === 'needs_reconnect', 'the reconnect state');
        expect(app.send('more')).toBe(false);
        expect(daemon.received).toHaveLength(row + 1);
        await reconnected(app);
        row += 1;
      }
      // Each socket counts its own messages from one.
      expect(daemon.received.map(({ value }) => (value as { seq: number }).seq)).toEqual(
        COMPOSER_UNCERTAIN_CODES.map(() => 1),
      );
    },
    TIMEOUT,
  );

  test(
    'no answer at all ends as unknown after its own wait, and it was sent exactly once',
    async () => {
      const { daemon, app } = await answered(() => null);
      const sent = () =>
        daemon.received.map(({ value }) => (value as { content: string }).content);
      app.send('silence');
      await app.until(() => daemon.received.length > 0, 'the message');
      expect(app.readiness).toMatchObject({ status: 'submitting', forCurrentSession: true });
      // The daemon got it and says nothing. Only this client's own 15 seconds end the wait.
      await app.until(() => outcomeOf(app) === 'uncertain', 'the wait to end', 25_000);
      expect(app.rows).toMatchObject([
        {
          content: 'silence',
          state: 'failed',
          chatSubmission: {
            label: composerOutcomeText({ outcome: 'uncertain', code: 'delivery_unknown' }),
          },
        },
      ]);
      await app.until(() => app.readiness?.status === 'needs_reconnect', 'the reconnect state');
      expect(app.draft).toBe('');
      expect(app.send('more')).toBe(false);
      await reconnected(app);
      await Bun.sleep(QUIET);
      expect(sent()).toEqual(['silence']);
      expect(outcomeOf(app)).toBe('uncertain');
      // From here on it is the person who sends.
      expect(app.send('more')).toBe(true);
      await app.until(() => daemon.received.length > 1, 'the next message');
      expect(sent()).toEqual(['silence', 'more']);
    },
    TIMEOUT,
  );

  test('has its own sentence, and so has every delivery', () => {
    const accepted = COMPOSER_DELIVERIES.map((delivery) =>
      composerOutcomeText({ outcome: 'accepted', delivery }, 'opencode'),
    );
    expect(accepted).toEqual([
      'Accepted by OpenCode',
      'Added to the current turn',
      'Queued. It will be sent when this turn ends.',
      'Typed into OpenCode',
    ]);
    const uncertain = [...COMPOSER_UNCERTAIN_CODES, 'lost_while_queued' as const].map((code) =>
      composerOutcomeText({ outcome: 'uncertain', code }),
    );
    expect(new Set(uncertain).size).toBe(uncertain.length);
    for (const text of uncertain) expect(text).toContain('before you send again');
    expect(composerOutcomeText({ outcome: 'uncertain', code: 'partial_input' })).toBe(
      'Some text may be in the terminal. Check it before you send again.',
    );
  });
});

describe('a late refusal of a message with a reply and an image', () => {
  /** Queued, so that the draft can change before the refusal. `refuse` ends its lifetime. */
  const expireQueue = (child: ReturnType<ComposerFixture['child']>) => {
    for (const entry of Reflect.get(Reflect.get(child.composer, 'queue'), 'entries'))
      Reflect.set(entry, 'expiresAt', 0);
  };
  const queued = async (
    options: ComposerFixtureOptions = { mode: 'direct', harnesses: ['opencode'] },
  ) => {
    const { fixture, app } = await start(options);
    const child = fixture.child(options.harnesses?.[0] ?? 'opencode');
    app.direct(child.port);
    await app.open(child.sessionId);
    await app.ready();
    await child.command('busy');
    await app.add('older.png', PNG);
    app.now().chat.handleReply(quoted('the older quote'));
    // A tap comes after React's effects, one of which gives the reply to Send.
    await app.until(() => app.now().state.replyContextsRef.current.size > 0, 'the reply');
    expect(app.send('older')).toBe(true);
    await app.until(() => outcomeOf(app) === 'queued', 'the message to be queued');
    expect(draftOf(app)).toEqual(EMPTY);
    return { fixture, app, child, refuse: () => expireQueue(child) };
  };
  /** The message box on screen, in a session that is busy and queues. */
  const boxed = async () => {
    const { fixture, app } = await start({ mode: 'direct', harnesses: ['opencode'] });
    const child = fixture.child('opencode');
    app.direct(child.port);
    await app.open(child.sessionId);
    await app.ready();
    await child.command('busy');
    return { app, child, box: await app.box() };
  };
  const quoted = (content: string) => ({ id: crypto.randomUUID(), content }) as unknown as UIMessage;
  type Draft = { text: string; reply: string | null; images: string[] };
  const draftOf = (app: AppClient): Draft => ({
    text: app.draft,
    reply: app.now().chat.sessionReplyContext?.content ?? null,
    images: app.images.map(({ filename, phase }) => `${filename} ${phase}`),
  });
  const EMPTY: Draft = { text: '', reply: null, images: [] };
  const OLDER: Draft = { text: 'older', reply: 'the older quote', images: ['older.png staged'] };
  const putBack = (app: AppClient) => {
    const [row] = app.rows;
    if (!row) throw new Error('No row');
    app.now().chat.handlePutBackMessage(row);
  };
  const clear = async (app: AppClient) => {
    app.type('');
    app.now().chat.handleClearReply();
    for (const { id } of app.images)
      app.now().manager.removeComposerImage(app.now().session.activeSessionId as UUID, id);
    await app.until(() => Bun.deepEquals(draftOf(app), EMPTY), 'the draft to be empty');
  };

  test(
    'comes back as a whole into a draft that nobody touched',
    async () => {
      const { app, child, refuse } = await queued();
      refuse();
      await app.until(() => app.refusal !== null, 'the refusal');
      await app.until(() => Bun.deepEquals(draftOf(app), OLDER), 'the whole message');
      expect(app.rows).toEqual([]);
      await child.command('idle');
      await Bun.sleep(QUIET);
      expect(child.requests.composer).toBe(1);
    },
    TIMEOUT,
  );

  const TOUCHES: ReadonlyArray<
    readonly [string, (app: AppClient) => unknown, Partial<Draft>]
  > = [
    ['a typed line break', (app) => app.type('\n'), { text: '\n' }],
    [
      'another reply',
      (app) => app.now().chat.handleReply(quoted('the newer quote')),
      { reply: 'the newer quote' },
    ],
    ['another image', (app) => app.add('newer.png', PNG), { images: ['newer.png staged'] }],
    [
      'an image that was added and removed',
      async (app) => {
        await app.add('newer.png', PNG);
        await clear(app);
      },
      {},
    ],
  ];
  for (const [name, touch, change] of TOUCHES)
    test(
      `stays whole on its row after ${name}, until a person puts it back`,
      async () => {
        const { app, child, refuse } = await queued();
        const newer = { ...EMPTY, ...change };
        await touch(app);
        await app.until(() => Bun.deepEquals(draftOf(app), newer), 'the newer draft');
        refuse();
        await app.until(() => outcomeOf(app) === 'refused', 'the row to be refused');
        await Bun.sleep(50);
        expect(draftOf(app)).toEqual(newer);
        expect(app.rows).toMatchObject([{ state: 'failed', imageCount: 1 }]);
        expect(app.rows[0]?.chatSubmission?.label).toBe(
          composerOutcomeText({ outcome: 'refused', code: 'queue_expired' }),
        );
        if (!Bun.deepEquals(newer, EMPTY)) {
          // Not over a newer draft, whatever it holds.
          putBack(app);
          await Bun.sleep(50);
          expect(draftOf(app)).toEqual(newer);
          expect(app.rows).toHaveLength(1);
          await clear(app);
        }
        putBack(app);
        await app.until(() => Bun.deepEquals(draftOf(app), OLDER), 'the whole message');
        expect(app.rows).toEqual([]);
        await child.command('idle');
        await Bun.sleep(QUIET);
        expect(child.requests.composer).toBe(1);
        // Only the person sends it, and all of it goes out.
        expect(app.send(app.draft)).toBe(true);
        await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
        const sent = await child.written();
        for (const part of ['> the older quote', 'older', '.png']) expect(sent).toContain(part);
        expect(child.requests.composer).toBe(2);
      },
      TIMEOUT,
    );

  /** What another tab does: it saves a draft for this session, and this tab hears nothing of it. */
  const elsewhere = (app: AppClient) =>
    localStorage.setItem(draftKeyOf(app.now().session.activeSessionId ?? ''), 'from another tab');

  test(
    'stays on its row when another tab saved a newer draft before this tab sent its older one',
    async () => {
      const { app, child, box } = await boxed();
      await box.type('older');
      elsewhere(app);
      expect(box.text).toBe('older');
      expect(box.send()).toBe(true);
      await app.until(() => outcomeOf(app) === 'queued' && box.text === '', 'the hand-off');
      await Bun.sleep(50); // Longer than the box takes to save itself.
      expect(app.draft).toBe('from another tab');
      expireQueue(child);
      await app.until(() => outcomeOf(app) === 'refused' || app.refusal, 'the refusal');
      await Bun.sleep(50);
      expect(app.draft).toBe('from another tab');
      expect(box.text).toBe('');
      expect(app.rows).toMatchObject([{ state: 'failed', unsent: { text: 'older' } }]);
      // Asked for it, the person sees what is in the way first.
      putBack(app);
      await app.until(() => box.text === 'from another tab', 'the newer draft');
      expect(app.rows).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    'comes back saved in the same step, so a draft that another tab saves next stays',
    async () => {
      const { app, child, box } = await boxed();
      await box.type('older');
      expect(box.send()).toBe(true);
      await app.until(() => outcomeOf(app) === 'queued' && box.text === '', 'the hand-off');
      await box.type('newer');
      expireQueue(child);
      await app.until(() => outcomeOf(app) === 'refused', 'the row to be refused');
      await box.type('');
      putBack(app);
      // Before React runs any effect of this tab.
      expect(app.draft).toBe('older');
      elsewhere(app);
      await app.until(() => box.text === 'older' && app.rows.length === 0, 'the whole message');
      await Bun.sleep(50);
      expect(app.draft).toBe('from another tab');
    },
    TIMEOUT,
  );

  test(
    'leaves no saved draft behind, and comes back into it, when no other tab touched it',
    async () => {
      const { app, child, box } = await boxed();
      await box.type(' older ');
      expect(box.send()).toBe(true);
      await app.until(() => outcomeOf(app) === 'queued' && app.draft === '', 'the hand-off');
      expireQueue(child);
      await app.until(() => box.text === 'older' && app.draft === 'older', 'the message');
      expect(app.rows).toEqual([]);
      // Emptied by the person, the box takes the saved text with it, as before.
      await box.type('');
    },
    TIMEOUT,
  );

  test(
    'stays on its row when another tab saved a draft, and the box is not on screen',
    async () => {
      const { app, refuse } = await queued();
      elsewhere(app);
      refuse();
      await app.until(() => outcomeOf(app) === 'refused' || app.refusal, 'the refusal');
      expect(draftOf(app)).toEqual({ ...EMPTY, text: 'from another tab' });
      expect(app.rows).toMatchObject([{ state: 'failed', chatSubmission: { outcome: 'refused' } }]);
      putBack(app);
      await Bun.sleep(50);
      expect(draftOf(app)).toEqual({ ...EMPTY, text: 'from another tab' });
      await clear(app);
      putBack(app);
      await app.until(() => Bun.deepEquals(draftOf(app), OLDER), 'the whole message');
    },
    TIMEOUT,
  );

  test(
    'stays on its row when another tab saved a draft that the box on screen does not show',
    async () => {
      const { app, refuse } = await queued();
      let shown = '';
      cleanups.push(
        registerDraftBox(draftKeyOf(app.now().session.activeSessionId ?? ''), {
          read: () => shown,
          show: (text) => {
            shown = text;
          },
        }),
      );
      elsewhere(app);
      refuse();
      await app.until(() => outcomeOf(app) === 'refused' || app.refusal, 'the refusal');
      expect(shown).toBe('');
      expect(app.rows).toHaveLength(1);
      // Asked for it, the person sees what is in the way first.
      putBack(app);
      expect(shown).toBe('from another tab');
      await Bun.sleep(50);
      expect(app.rows).toHaveLength(1);
      expect(draftOf(app)).toEqual({ ...EMPTY, text: 'from another tab' });
    },
    TIMEOUT,
  );

  test(
    'stays on its row while the session is on the older path, which sends no images',
    async () => {
      const { fixture, app, child, refuse } = await queued({
        mode: 'direct',
        harnesses: ['claude'],
        queues: () => true,
      });
      const now = olderAcks(child);
      const again = async () => {
        await child.command('close-child');
        await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
        // Nothing says yet what the next connection can show.
        putBack(app);
        await open(app, fixture, child);
        await app.ready();
      };
      app.type('newer');
      refuse();
      await app.until(() => outcomeOf(app) === 'refused', 'the row to be refused');
      app.type('');
      await again();
      expect(app.readiness?.path).toBeUndefined();
      putBack(app);
      await Bun.sleep(50);
      expect(draftOf(app)).toEqual(EMPTY);
      expect(app.rows).toMatchObject([{ state: 'failed', imageCount: 1 }]);

      now.older = false;
      await again();
      expect(app.readiness?.path).toBe('unified');
      putBack(app);
      await app.until(
        () => Bun.deepEquals(draftOf(app), { ...OLDER, images: ['older.png expired'] }),
        'the message with its expired image',
      );
      expect(app.send(app.draft)).toBe(false);
      expect(child.requests).toMatchObject({ composer: 1, typed: 0 });
    },
    TIMEOUT,
  );

  test(
    'comes back with an expired image when the connection of that image is gone',
    async () => {
      const { fixture, app, child, refuse } = await queued();
      app.type('newer');
      refuse();
      await app.until(() => outcomeOf(app) === 'refused', 'the row to be refused');
      await child.command('close-child');
      await app.until(() => app.connections[0]?.status !== 'connected', 'the connection to end');
      await open(app, fixture, child);
      await app.ready();
      expect(draftOf(app)).toEqual({ ...EMPTY, text: 'newer' });
      app.type('');
      putBack(app);
      await app.until(
        () => Bun.deepEquals(draftOf(app), { ...OLDER, images: ['older.png expired'] }),
        'the message with its expired image',
      );
      expect(app.send(app.draft)).toBe(false);
      await Bun.sleep(QUIET);
      expect(child.requests.composer).toBe(1);
    },
    TIMEOUT,
  );
});

describe('a refusal while the session changes its conversation', () => {
  // The rows of the session are off the list then, until the new transcript had time to load.
  for (const newer of ['', 'newer'])
    test(
      newer ? 'is on the row when the row is back' : 'leaves no row behind that still sends',
      async () => {
        const device = await newDevice();
        const daemon = await scripted({
          harness: 'claude',
          ack: COMPOSER,
          device,
          answer: () => null,
        });
        const app = await client(device);
        app.direct(daemon.port);
        await app.open(daemon.sessionId);
        await app.ready();
        app.send('older');
        await app.until(() => daemon.received.length > 0, 'the message');
        if (newer) app.type(newer);
        daemon.send(createSessionRotated(daemon.sessionId, crypto.randomUUID() as UUID, undefined));
        await app.until(() => app.rows.length === 0, 'the rows to be put aside');
        daemon.reply({ outcome: 'refused', code: 'binding_changed' });
        await app.until(() => app.readiness?.status === 'ready', 'the refusal');
        // Twice the pause after which the rows come back without a transcript.
        await Bun.sleep(3000);
        expect(app.draft).toBe(newer || 'older');
        expect(app.rows).toMatchObject(
          newer
            ? [{ content: 'older', state: 'failed', chatSubmission: { outcome: 'refused' } }]
            : [],
        );
        expect(app.rows).toHaveLength(newer ? 1 : 0);
        expect(daemon.families()).toEqual(['composer_submit_request']);
      },
      TIMEOUT,
    );
});

async function reconnected(app: AppClient): Promise<void> {
  const id = app.connections[0]?.connectionId;
  if (!id) throw new Error('No connection');
  app.now().manager.reconnectChat(id);
  await app.until(() => app.readiness?.status !== 'needs_reconnect', 'the socket to close');
  await app.ready();
}

describe('a socket that proved a key which is no longer the one of this device', () => {
  type Frame = { readonly type: string; readonly clientPublicKey?: string };
  const opened = async (devices: readonly UnlockedIdentity[], autoReconnect = false) => {
    const fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['claude'],
      devices: devices.map(({ publicKeyRaw }) => publicKeyRaw),
    });
    cleanups.push(fixture.stop);
    const child = fixture.child('claude');
    const sent = sentTo(child.port);
    const app = await client(devices[0] ?? null, autoReconnect);
    await open(app, fixture, child);
    await app.ready();
    await app.add('image', PNG);
    expect(app.images).toMatchObject([{ phase: 'staged' }]);
    // Let the frames of opening the session go out, so that everything after them counts.
    await Bun.sleep(QUIET);
    const before = sent().length;
    return {
      app,
      child,
      after: () => sent().slice(before).map((text) => JSON.parse(text) as Frame),
    };
  };
  /** Every way there is to send into the session, all in the step in which the key was replaced. */
  const tryEverything = (app: AppClient, sessionId: string) => {
    const { chat, manager } = app.now();
    const id = app.connections[0]?.connectionId as ConnectionId;
    const session = sessionId as UUID;
    expect(app.send('hello')).toBe(false);
    chat.handleEscape();
    expect(manager.sendEscape(id, session)).toBe(false);
    expect(manager.sendInput(id, session, 'typed')).toBe(false);
    expect(manager.sendMessage(id, createUserInput(session, 'raw', true))).toBe(false);
    expect(manager.sendAnswer(id, session, session, 'y')).toBe(false);
  };

  test(
    'sends nothing more, and one new socket proves the new key',
    async () => {
      const [device, other] = [await newDevice(), await newDevice()];
      const { app, child, after } = await opened([device, other]);
      app.now().manager.provideIdentity(app.connections[0]?.connectionId as ConnectionId, other);
      tryEverything(app, child.sessionId);
      expect(after()).toEqual([]);
      await app.until(() => app.readiness?.status === 'connecting', 'the box to close');
      expect(app.images).toMatchObject([{ phase: 'expired' }]);
      expect(app.draft).toBe('hello');

      await app.ready();
      expect(app.connections[0]).toMatchObject({ signedDirect: true });
      const proofs = after().filter(({ type }) => type === 'auth_response');
      expect(proofs.map(({ clientPublicKey }) => clientPublicKey)).toEqual([other.publicKeyRaw]);
      await Bun.sleep(QUIET);
      expect(child.requests).toMatchObject({ composer: 0, typed: 0 });
      expect(app.draft).toBe('hello');
      // The new socket is an ordinary one.
      app.now().manager.removeComposerImage(child.sessionId as UUID, app.images[0]?.id ?? '');
      await app.until(() => app.images.length === 0, 'the image to be removed');
      app.now().chat.handleEscape();
      await app.until(() => child.requests.typed === 1, 'the Escape on the new socket');
      expect(app.send('hello')).toBe(true);
      await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
    },
    TIMEOUT,
  );

  test(
    'tries the new key once when the daemon does not know it',
    async () => {
      const [device, other] = [await newDevice(), await newDevice()];
      const { app, child, after } = await opened([device]);
      app.now().manager.provideIdentity(app.connections[0]?.connectionId as ConnectionId, other);
      tryEverything(app, child.sessionId);
      await app.until(() => app.connections[0]?.status === 'disconnected', 'the refusal');
      // Longer than the pause before a new socket.
      await Bun.sleep(1500);
      expect(after().filter(({ type }) => type === 'auth_response')).toHaveLength(1);
      expect(app.connections[0]?.status).toBe('disconnected');
      expect(child.requests).toMatchObject({ composer: 0, typed: 0 });
    },
    TIMEOUT,
  );

  test(
    'is replaced too when another key is stored, and only closed when the key is removed',
    async () => {
      const [device, stored] = [await newDevice(), await createIdentity()];
      const { app, child, after } = await opened([
        device,
        { ...device, publicKeyRaw: stored.publicKey },
      ]);
      const { removeIdentity, saveIdentity } = await import('../../src/lib/identity-client');
      saveIdentity(stored);
      tryEverything(app, child.sessionId);
      expect(after()).toEqual([]);
      await app.until(() => app.readiness?.status === 'connecting', 'the box to close');
      await app.ready();
      const proofs = () => after().filter(({ type }) => type === 'auth_response');
      expect(proofs().map(({ clientPublicKey }) => clientPublicKey)).toEqual([stored.publicKey]);

      removeIdentity();
      tryEverything(app, child.sessionId);
      await app.until(() => app.connections[0]?.status === 'disconnected', 'the socket to close');
      await Bun.sleep(1500);
      // No new key was made behind the person's back.
      expect(localStorage.getItem('remi-identity')).toBeNull();
      expect(proofs()).toHaveLength(1);
      expect(child.requests).toMatchObject({ composer: 0, typed: 0 });
    },
    TIMEOUT,
  );

  // Longer than the pause of either reconnect, its jitter included.
  const NO_KEY = 3000;
  const removed = async (app: AppClient, after: () => readonly Frame[]) => {
    const { removeIdentity } = await import('../../src/lib/identity-client');
    removeIdentity();
    await app.until(() => app.connections[0]?.status === 'disconnected', 'the end of it');
    await Bun.sleep(NO_KEY);
    expect(localStorage.getItem('remi-identity')).toBeNull();
    expect(app.connections[0]?.status).toBe('disconnected');
    expect(after().filter(({ type }) => type === 'auth_response')).toEqual([]);
  };

  test(
    'is not replaced any more when the new key is removed before the new socket opens',
    async () => {
      const { app, after } = await opened([await newDevice()]);
      const { saveIdentity } = await import('../../src/lib/identity-client');
      saveIdentity(await createIdentity());
      await app.until(() => app.connections[0]?.status === 'reconnecting', 'the pause');
      await removed(app, after);
    },
    TIMEOUT,
  );

  test(
    'is not replaced by an ordinary reconnect when the key is removed after the socket was lost',
    async () => {
      const { app, child, after } = await opened([await newDevice()], true);
      await child.command('close-child');
      await app.until(() => app.connections[0]?.status === 'reconnecting', 'the lost socket');
      await removed(app, after);
    },
    TIMEOUT,
  );
});

describe('on relay, both ends have to speak the composer', () => {
  test(
    'an older session behind a new hub takes the older path, and only that session',
    async () => {
      const { fixture, app } = await start({ mode: 'relay', harnesses: ['claude'] });
      const older = await scripted({
        harness: 'claude',
        ack: V097,
        state: fixture.state,
        behindHub: true,
      });
      const newer = fixture.child('claude');
      await open(app, fixture, older);
      await app.ready();
      expect(app.readiness?.path).toBeUndefined();
      app.send('hello');
      await app.until(() => older.received.length > 0, 'the typed message');
      expect(older.received).toEqual([{ family: 'user_input', value: 'hello' }]);
      await app.open(newer.sessionId);
      await app.ready();
      expect(app.readiness?.path).toBe('unified');
      app.send('hello');
      await app.until(() => outcomeOf(app) === 'accepted', 'the message to be accepted');
      expect(newer.requests).toMatchObject({ composer: 1, typed: 0 });
      expect(older.families()).toEqual(['user_input']);
    },
    TIMEOUT,
  );

  test(
    'a new session behind an older hub takes the older path, without a composer or image frame',
    async () => {
      const { fixture, app } = await start({
        mode: 'relay',
        harnesses: ['claude'],
        hub: {
          relay: HubRelay,
          capabilities: DAEMON_CAPABILITIES.filter((name) => name !== 'unified_composer'),
        },
      });
      const child = fixture.child('claude');
      await open(app, fixture, child);
      // The session's own ack lists the composer. The hub in front of it does not.
      await app.until(
        () => app.connections[0]?.composerRoutes?.[0]?.composer?.input === true,
        'the ack of the session',
      );
      await app.ready();
      expect(app.readiness?.path).toBeUndefined();
      expect(app.picker).toBe(false);
      await app.add('image', PNG);
      app.send('hello');
      await app.until(() => child.requests.typed > 0, 'the typed message');
      expect(child.requests).toMatchObject({ typed: 1, composer: 0, uploads: 0, structured: 0 });
      expect(app.connections[0]?.status).toBe('connected');
    },
    TIMEOUT,
  );
});

test(
  'on relay, a session that the hub has lost is the one that a full table forgets',
  async () => {
    const hub: { tell?: (message: Parameters<HubRelay['sendRaw']>[1]) => void } = {};
    class TellingHub extends HubRelay {
      override sendRaw(...args: Parameters<HubRelay['sendRaw']>): ReturnType<HubRelay['sendRaw']> {
        hub.tell = (message) => void super.sendRaw(args[0], message);
        return super.sendRaw(...args);
      }
    }
    const { fixture, app } = await start({
      mode: 'relay',
      harnesses: ['claude'],
      hub: { relay: TellingHub, capabilities: DAEMON_CAPABILITIES },
    });
    const child = fixture.child('claude');
    await open(app, fixture, child);
    await app.ready();
    const routes = () => app.connections[0]?.composerRoutes ?? [];
    const hello = (n: number) =>
      hub.tell?.(
        createHelloAck('1.0.0', `s${n}` as UUID, {
          attachState: 'attached',
          capabilities: [...COMPOSER_CAPABILITIES],
        }),
      );
    // In small groups: the hub drops what does not fit into its send queue of 64.
    for (let n = 2; n <= 64; n++) {
      hello(n);
      if (n % 16 === 0) await app.until(() => routes().length === n, 'a full table');
    }
    // What the hub sends when a session's own connection closes.
    hub.tell?.(
      createError('SESSION_NOT_FOUND', 'Child connection closed; pending delivery uncertain', {
        sessionId: 's40',
      }),
    );
    hello(65);
    await app.until(() => routes().some((each) => each.sessionId === 's65'), 'the next session');
    const ids = routes().map((each) => each.sessionId);
    expect(ids).toHaveLength(64);
    expect(ids).not.toContain('s40');
    expect(ids).toContain(child.sessionId);
  },
  TIMEOUT,
);

describe('on relay, nothing goes out until the session and the hub have both said hello', () => {
  /** Holds one of the two acks back until `release`: the hub's own, or the session's. */
  function lateHub(late: 'hub' | 'session') {
    let held: (() => void) | null = null;
    let open = false;
    class LateHub extends HubRelay {
      override sendRaw(...args: Parameters<HubRelay['sendRaw']>): ReturnType<HubRelay['sendRaw']> {
        const [, message] = args;
        if (
          !open &&
          message.type === 'hello_ack' &&
          (message.sessionId === null) === (late === 'hub')
        ) {
          held = () => void super.sendRaw(...args);
          return true;
        }
        return super.sendRaw(...args);
      }
    }
    return {
      relay: LateHub,
      release: () => {
        open = true;
        held?.();
      },
    };
  }
  const HUBS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['an older hub', DAEMON_CAPABILITIES.filter((name) => name !== 'unified_composer')],
    ['a new hub', DAEMON_CAPABILITIES],
  ];
  /** Press Send and add an image, and see that no frame of any kind left this device. */
  const nothingLeaves = async (
    app: AppClient,
    fixture: ComposerFixture,
    child: { families: () => string[] },
  ) => {
    const sent = () => fixture.workerFrames.filter((each) => each.peer === 'device' && each.sent);
    // The requests of opening the session are not what this counts.
    let before = -1;
    while (before !== sent().length) {
      before = sent().length;
      await Bun.sleep(QUIET);
    }
    expect(app.readiness).toMatchObject({ path: 'wait', status: 'connecting' });
    expect(app.send('too early')).toBe(false);
    await app.add('image', PNG);
    await Bun.sleep(QUIET);
    expect(app.images).toEqual([]);
    expect(app.draft).toBe('too early');
    expect(sent()).toHaveLength(before);
    expect(child.families()).toEqual([]);
  };

  for (const [name, capabilities] of HUBS)
    for (const first of ['hub', 'session'] as const)
      test(
        `${name}, and the ack of the ${first} comes first`,
        async () => {
          const late = lateHub(first === 'hub' ? 'session' : 'hub');
          const { fixture, app } = await start({
            mode: 'relay',
            harnesses: ['agy'],
            tapWorker: true,
            hub: { relay: late.relay, capabilities },
          });
          const older = await scripted({
            harness: 'claude',
            ack: V097,
            state: fixture.state,
            behindHub: true,
          });
          await open(app, fixture, older);
          if (first === 'session')
            await app.until(
              () => app.connections[0]?.composerRoutes?.[0]?.attachState === 'attached',
              'the ack of the session',
            );
          else
            await app.until(
              () => app.connections[0]?.capabilities !== undefined,
              'the ack of the hub',
            );
          await nothingLeaves(app, fixture, older);
          // Both have said hello now. This session is one of v0.9.7, and it gets the older frame.
          late.release();
          await app.ready();
          expect(app.readiness?.path).toBeUndefined();
          expect(older.received).toEqual([]);
          expect(app.send('hello')).toBe(true);
          await app.until(() => older.received.length > 0, 'the typed message');
          expect(older.received).toEqual([{ family: 'user_input', value: 'hello' }]);
        },
        TIMEOUT,
      );
});

test('a transcript without a live daemon is read-only, and waits for no ack', () => {
  const session = {
    id: crypto.randomUUID(),
    connectionId: 'host:1' as never,
    connectionStatus: 'connected',
    source: 'transcript',
  } as const;
  expect(projectComposerReadiness(session, null)).toMatchObject({ status: 'read_only' });
});
