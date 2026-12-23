/** Who the composer admits (ADR 0053, the table of admission), on real sockets. */
import { afterEach, describe, expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { ComposerSupport, UnlockedIdentity } from '@remi/shared';
import {
  CAPABILITY_HEADER,
  loadOrCreateCapabilityToken,
} from '../../../src/auth/capability-token.ts';
import {
  RELAY_CHAT_AUTHORITY_HEADER,
  encodeRelayChatAuthority,
} from '../../../src/auth/relay-chat-authority.ts';
import { SecurePushStore } from '../../../src/notifications/secure-push-store.ts';
import { RelayDeviceStore } from '../../../src/remote/relay-device-store.ts';
import {
  type DirectOptions,
  JPEG,
  connectDirect,
  connectRelay,
  newDevice,
} from '../../helpers/composer-client.ts';
import {
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../helpers/composer-fixture.ts';

const TIMEOUT = 30_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
}, TIMEOUT);

async function start(options: Partial<ComposerFixtureOptions> = {}) {
  fixture = await startComposerFixture({ mode: 'direct', harnesses: ['claude'], ...options });
  return { running: fixture, child: fixture.child('claude') };
}
const capability = (running: ComposerFixture) => ({
  [CAPABILITY_HEADER]: loadOrCreateCapabilityToken(join(running.state, 'capability.key')),
});

async function expectRefused(
  running: ComposerFixture,
  options: DirectOptions,
  composer: ComposerSupport = { input: false, attachments: false },
) {
  const child = running.child('claude');
  const client = await connectDirect(running, child, options);
  expect(client.ack?.capabilities).toContain('unified_composer');
  expect(client.ack?.composer).toEqual(composer);
  // The row says what the session takes, for whoever may send.
  expect(child.rows()[0]?.composer?.input).toBe(true);
  expect(await client.submit(client.request('no'))).toMatchObject({
    outcome: 'refused',
    code: 'unavailable',
  });
  expect(await child.written()).toBe('');
}

/** The headers of a hub's child socket for `device`, which is enrolled here. */
async function relayHeaders(running: ComposerFixture, device: UnlockedIdentity) {
  const enrolled = new RelayDeviceStore(running.state, running.trust);
  await enrolled.add(device.publicKeyRaw, 'device');
  const authority = new SecurePushStore(running.state, running.trust).captureAuthority(
    device.publicKeyRaw,
  );
  if (!authority) throw new Error('No relay authority');
  return {
    unenroll: () => enrolled.remove(device.fingerprint),
    headers: {
      ...capability(running),
      [RELAY_CHAT_AUTHORITY_HEADER]: encodeRelayChatAuthority(authority),
    },
  };
}

describe('with authentication on', () => {
  test(
    'a signed device is admitted, also over TLS',
    async () => {
      const device = await newDevice();
      const { running, child } = await start({
        mode: 'direct-tls',
        devices: [device.publicKeyRaw],
      });
      const client = await connectDirect(running, child, { device });
      expect(client.ack?.composer).toEqual({ input: true, attachments: true });
      expect(await client.submit(client.request('/model'))).toMatchObject({ outcome: 'accepted' });
      expect(await child.written()).toEndWith('\r');
    },
    TIMEOUT,
  );

  test(
    'the capability token alone lets a local peer in, and never sends',
    async () => {
      const { running } = await start();
      await expectRefused(running, { headers: capability(running) });
    },
    TIMEOUT,
  );

  test(
    'the capability token with a relay device sends as that device, while it is enrolled',
    async () => {
      const device = await newDevice();
      const { running, child } = await start({ devices: [device.publicKeyRaw] });
      const { headers, unenroll } = await relayHeaders(running, device);
      const client = await connectDirect(running, child, { headers });
      expect(client.ack?.composer).toEqual({ input: true, attachments: true });
      expect(await client.submit(client.request('/model'))).toMatchObject({ outcome: 'accepted' });
      const before = await child.written();
      unenroll();
      expect(await client.submit(client.request('no'))).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
      expect(await child.written()).toBe(before);
    },
    TIMEOUT,
  );

  test(
    'the enrollment of a relay device is checked again at each chunk of its upload',
    async () => {
      const device = await newDevice();
      const { running, child } = await start({ devices: [device.publicKeyRaw] });
      const { headers, unenroll } = await relayHeaders(running, device);
      const client = await connectDirect(running, child, { headers });
      // The hub ends its channel by itself. This socket has no hub, so only the session can refuse.
      await expect(client.upload(JPEG, (seq) => seq === 0 && unenroll())).rejects.toThrow(
        'image_upload_refused',
      );
      expect(client.closed).toBe(false);
    },
    TIMEOUT,
  );

  test(
    'a peer without any proof stays challenged, and its frame is not decoded',
    async () => {
      const { running, child } = await start();
      const client = await connectDirect(running, child, { silent: true });
      // A frame that the decoder would refuse closes an admitted connection.
      await client.raw('{"type":"composer_submit_request","seq":0}');
      await client.until(
        () =>
          client.received.some((each) => each.type === 'error' && each.code === 'AUTH_REQUIRED'),
        'the refusal',
      );
      await client.send(client.request('no'));
      await Bun.sleep(100);
      expect(client.closed).toBe(false);
      expect(client.ack).toBeNull();
      expect(child.requests.composer).toBe(0);
      expect(await child.written()).toBe('');
    },
    TIMEOUT,
  );

  test(
    'an admitted connection is closed at a frame that the strict decoder refuses',
    async () => {
      const device = await newDevice();
      const { running, child } = await start({ devices: [device.publicKeyRaw] });
      const client = await connectDirect(running, child, { device });
      const text = JSON.stringify(client.request('no'));
      await client.raw(text.replace('"seq":1', '"seq":1,"seq":1'));
      await client.until(() => client.closed, 'the close');
      expect(child.requests.composer).toBe(0);
    },
    TIMEOUT,
  );
});

describe('with authentication off', () => {
  test(
    'a loopback peer sends, without images',
    async () => {
      const { running, child } = await start({ mode: 'no-auth' });
      const client = await connectDirect(running, child);
      expect(client.ack?.composer).toEqual({ input: true, attachments: false });
      expect(child.rows()[0]?.composer).toEqual({ input: true, attachments: false });
      expect(client.ack?.capabilities).not.toContain('structured_chat');
      expect(await client.submit(client.request('/model'))).toMatchObject({ outcome: 'accepted' });
    },
    TIMEOUT,
  );

  test(
    'a relay device keeps its own checks, although its socket is local',
    async () => {
      const device = await newDevice();
      const { running, child } = await start({ mode: 'no-auth', devices: [device.publicKeyRaw] });
      const { headers, unenroll } = await relayHeaders(running, device);
      const client = await connectDirect(running, child, { headers });
      unenroll();
      expect(await client.submit(client.request('no'))).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
      expect(await child.written()).toBe('');
    },
    TIMEOUT,
  );

  const address = Object.values(networkInterfaces())
    .flat()
    .find((each) => each?.family === 'IPv4' && !each.internal)?.address;
  test.skipIf(address === undefined)(
    `a peer from this host's own network address does not${address ? '' : ' (skipped: there is none)'}`,
    async () => {
      const { running } = await start({ mode: 'no-auth', host: '0.0.0.0' });
      // No header makes it local.
      const headers = { 'X-Forwarded-For': '127.0.0.1', ...capability(running) };
      await expectRefused(running, { ...(address && { host: address }), headers });
    },
    TIMEOUT,
  );
});

for (const mode of ['direct', 'no-auth', 'relay'] as const)
  test(
    `a session without a driver says so over ${mode}, and still speaks the contract`,
    async () => {
      const device = await newDevice();
      const { running, child } = await start({
        mode,
        driverless: true,
        devices: [device.publicKeyRaw],
      });
      const client =
        mode === 'relay'
          ? await (await connectRelay(running, device)).open(child)
          : await connectDirect(running, child, { ...(mode === 'direct' && { device }) });
      const none = { input: false, attachments: false };
      expect(client.ack).toMatchObject({ sessionId: child.sessionId, composer: none });
      expect(client.ack?.capabilities).toContain('unified_composer');
      expect(child.rows()[0]?.composer).toEqual(none);
      expect(await client.submit(client.request('no'))).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
      expect(await child.written()).toBe('');
      // One that this daemon does not host is not described at all.
      expect(child.service.supportOf(crypto.randomUUID())).toBeUndefined();
    },
    TIMEOUT,
  );
