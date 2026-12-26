/** Actual encrypted peers, HubRelay and local Worker/DO exercise scope at ingress and egress. */
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  createError,
  createPing,
  createSecurePushRegisterRequest,
  createSecurePushUnregisterRequest,
  createSessionListRequest,
  createSessionUpdate,
  relayV2,
  serialize,
} from '@remi/shared';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { grantLockProcess, revokeGrantInProcess } from '../helpers/grant-lock-process.ts';
import { resumedHub } from './hub-relay-fixture.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function start() {
  const hub = await resumedHub({}, { notificationOnly: true });
  cleanup.push(hub.cleanup);
  return hub;
}

test('notification-only encrypted channel registers and unregisters without application Hello', async () => {
  const hub = await start();
  const pair = await relayV2.generateEcPair();
  expect(
    await hub.exchange(
      createSecurePushRegisterRequest({
        token: 'ab'.repeat(32),
        environment: 'sandbox',
        pushPublicKey: relayV2.b64u(pair.publicKey),
        keyVersion: 1,
      }),
    ),
  ).toMatchObject({ type: 'secure_push_register_response', success: true });
  expect(new SecurePushStore(hub.dir, hub.trust).listCurrent()).toHaveLength(1);
  const malformed = createSecurePushRegisterRequest({
    token: 'ab'.repeat(32),
    environment: 'sandbox',
    pushPublicKey: relayV2.b64u(pair.publicKey),
    keyVersion: 1,
    pushPrefs: { usageWarning: 'true' as unknown as boolean },
  });
  expect(await hub.exchange(malformed)).toMatchObject({
    type: 'secure_push_register_response',
    success: false,
    error: 'INVALID_SUBSCRIPTION',
  });
  expect(await hub.exchange(createSecurePushUnregisterRequest())).toMatchObject({
    type: 'secure_push_unregister_response',
    success: true,
  });
  expect(new SecurePushStore(hub.dir, hub.trust).listCurrent()).toEqual([]);
}, 15000);

test('notification-only channel receives no machine broadcasts, including general errors', async () => {
  const hub = await start();
  hub.relay.broadcast(createError('OWNED_BROADCAST', 'PRIVATE_BROADCAST_SENTINEL'));
  const question = await Bun.file(
    new URL('../../../shared/tests/fixtures/protocol/question.json', import.meta.url),
  ).json();
  hub.relay.broadcast(question);
  expect(await hub.quiet(150)).toBe(true);
}, 15000);

test('new full-relay clients can decline expired renewal without breaking older omitted flags', async () => {
  const hub = await resumedHub({ pushLeaseMs: 1000 });
  cleanup.push(hub.cleanup);
  const pair = await relayV2.generateEcPair();
  const registration = {
    token: 'ab'.repeat(32),
    environment: 'sandbox' as const,
    pushPublicKey: relayV2.b64u(pair.publicKey),
    keyVersion: 1,
  };
  expect(await hub.exchange(createSecurePushRegisterRequest(registration))).toMatchObject({
    success: true,
  });
  const file = join(hub.dir, 'secure_push_subscriptions.json');
  const expire = () => {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.subscriptions[0].lastSeenAt = Date.now() - 2000;
    writeFileSync(file, JSON.stringify(data));
  };
  expire();
  expect(
    await hub.exchange({ ...createSecurePushRegisterRequest(registration), renewExpired: false }),
  ).toMatchObject({ success: false, error: 'RENEWAL_REQUIRED' });
  expect(await hub.exchange(createSecurePushRegisterRequest(registration, true))).toMatchObject({
    success: true,
  });
  expire();
  expect(await hub.exchange(createSecurePushRegisterRequest(registration))).toMatchObject({
    success: true,
  });
}, 15000);

test('encrypted notification registration requires explicit consent after inactive expiry', async () => {
  const hub = await resumedHub({ pushLeaseMs: 1000 }, { notificationOnly: true });
  cleanup.push(hub.cleanup);
  const pair = await relayV2.generateEcPair();
  const registration = {
    token: 'ab'.repeat(32),
    environment: 'sandbox' as const,
    pushPublicKey: relayV2.b64u(pair.publicKey),
    keyVersion: 1,
  };
  expect(await hub.exchange(createSecurePushRegisterRequest(registration))).toMatchObject({
    success: true,
  });
  const file = join(hub.dir, 'secure_push_subscriptions.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  const epoch = stored.subscriptions[0].subscriptionEpoch;
  stored.subscriptions[0].lastSeenAt = Date.now() - 2000;
  writeFileSync(file, JSON.stringify(stored));
  expect(await hub.exchange(createSecurePushRegisterRequest(registration))).toMatchObject({
    success: false,
    error: 'RENEWAL_REQUIRED',
  });
  expect(JSON.parse(readFileSync(file, 'utf8')).subscriptions[0].leaseExpired).toBe(true);
  expect(await hub.exchange(createSecurePushRegisterRequest(registration, true))).toMatchObject({
    success: true,
  });
  expect(JSON.parse(readFileSync(file, 'utf8')).subscriptions[0].subscriptionEpoch).not.toBe(epoch);
}, 15000);

test('authenticated notification RPCs outlive the normal application Hello deadline', async () => {
  const hub = await start();
  await Bun.sleep(10_100);
  const ping = createPing();
  expect(await hub.exchange(ping)).toMatchObject({ type: 'pong', pingId: ping.id });
}, 15000);

test('damaged notification storage does not disable independently authorized full relay peers', async () => {
  const hub = await resumedHub(
    {},
    {
      prepareDirectory: (directory) => {
        writeFileSync(join(directory, 'notification_devices.json'), 'PRIVATE_PARSER_SENTINEL');
      },
    },
  );
  cleanup.push(hub.cleanup);
  expect(hub.logs).toContain(
    'Notification enrollment store unreadable; notification-only admission unavailable',
  );
  const pair = await relayV2.generateEcPair();
  expect(
    await hub.exchange(
      createSecurePushRegisterRequest({
        token: 'ab'.repeat(32),
        environment: 'sandbox',
        pushPublicKey: relayV2.b64u(pair.publicKey),
        keyVersion: 1,
      }),
    ),
  ).toMatchObject({ success: true });
}, 15000);

test('internal dirty-list refresh cannot bypass a notification channel scope', async () => {
  let requests = 0;
  const hub = await resumedHub(
    {},
    {
      notificationOnly: true,
      events: {
        onSessionListRequest: () => {
          requests++;
        },
      },
    },
  );
  cleanup.push(hub.cleanup);
  // Exercise the real callback's target, not an I/O substitute. A future internal
  // caller must not bypass the same scope boundary enforced on protocol ingress.
  const peers = Reflect.get(hub.relay, 'peers') as Map<string, { listDirty: boolean }>;
  const peer = [...peers.values()][0];
  if (!peer) throw new Error('OWNED_NOTIFICATION_PEER_MISSING');
  peer.listDirty = true;
  Reflect.get(hub.relay, 'refreshSessionList').call(hub.relay, peer);
  await Promise.resolve();
  await expect(
    Reflect.get(hub.relay, 'sessionList').call(hub.relay, peer, createSessionListRequest(false)),
  ).rejects.toThrow('NOTIFICATION_SCOPE');
  expect(requests).toBe(0);
  expect(await hub.quiet(100)).toBe(true);
}, 15000);

for (const name of [
  'hello',
  'session_list_request',
  'profile_usage_request',
  'profile_usage_refresh_request',
  'user_input',
  'answer',
  'create_session_request',
  'transcript_load_request',
  'session_terminal_open',
]) {
  test(`notification-only channel refuses ${name} before any application effect`, async () => {
    const hub = await start();
    const message: ProtocolMessage = await Bun.file(
      new URL(`../../../shared/tests/fixtures/protocol/${name}.json`, import.meta.url),
    ).json();
    await hub.sendApplication(new TextEncoder().encode(serialize(message)));
    const closed = await Promise.race([
      hub.closed,
      Bun.sleep(3000).then(() => {
        throw new Error('NOTIFICATION_SCOPE_CLOSE_DEADLINE');
      }),
    ]);
    expect(closed.code).toBe(relayV2.FAILURE_CLOSE.code);
    expect(new SecurePushStore(hub.dir, hub.trust).listCurrent()).toEqual([]);
  }, 15000);
}

test('full relay sends a frame while a separate process owns the grant lock', async () => {
  const hub = await resumedHub();
  cleanup.push(hub.cleanup);
  const holder = await grantLockProcess(hub.dir);
  try {
    await holder.lock();
    const ping = createPing();
    expect(await hub.exchange(ping)).toMatchObject({ type: 'pong', pingId: ping.id });
    expect(hub.relay.connectionCount).toBe(1);
    await holder.release();
  } finally {
    await holder.close();
  }
}, 30_000);

test('notification relay queues frames in order across a busy grant lock', async () => {
  const hub = await start();
  const holder = await grantLockProcess(hub.dir);
  try {
    await holder.lock();
    const first = createPing();
    const second = createPing();
    await hub.send(first);
    await hub.send(second);
    await waitForAuthorityLog(hub.logs, 'authority lock busy');
    expect(hub.relay.connectionCount).toBe(1);
    await holder.release();
    expect(await hub.receive()).toMatchObject({ type: 'pong', pingId: first.id });
    expect(await hub.receive()).toMatchObject({ type: 'pong', pingId: second.id });
  } finally {
    await holder.close();
  }
}, 30_000);

async function waitForAuthorityLog(logs: string[], expected: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!logs.some((line) => line.includes(expected))) {
    if (performance.now() >= deadline) throw new Error(`Expected ${expected}: ${logs.join(' | ')}`);
    await Bun.sleep(5);
  }
}

test('full relay holds ordered frames across a transient unreadable grant store', async () => {
  const hub = await resumedHub();
  cleanup.push(hub.cleanup);
  const grants = join(hub.dir, 'authorized_keys.json');
  const original = readFileSync(grants);
  writeFileSync(grants, 'unreadable fixture');
  const first = createPing();
  const second = createPing();
  await hub.send(first);
  await hub.send(second);
  try {
    await waitForAuthorityLog(hub.logs, 'store unreadable; waiting');
    expect(hub.relay.connectionCount).toBe(1);
  } finally {
    writeFileSync(grants, original);
  }
  expect(await hub.receive()).toMatchObject({ type: 'pong', pingId: first.id });
  expect(await hub.receive()).toMatchObject({ type: 'pong', pingId: second.id });
}, 30_000);

test('persistent unreadable authority ends the channel with a distinct log', async () => {
  const hub = await resumedHub();
  cleanup.push(hub.cleanup);
  writeFileSync(join(hub.dir, 'authorized_keys.json'), 'unreadable fixture');
  await hub.send(createPing());
  await waitForAuthorityLog(hub.logs, 'store unreadable for two seconds');
  expect(hub.relay.connectionCount).toBe(0);
  expect(hub.logs.some((line) => line.includes('authority no longer current'))).toBe(false);
}, 30_000);

test('notification relay closes after sustained unknown authority without logging revocation', async () => {
  const hub = await start();
  const holder = await grantLockProcess(hub.dir);
  try {
    await holder.lock();
    await hub.send(createPing());
    await waitForAuthorityLog(hub.logs, 'authority lock busy');
    await waitForAuthorityLog(hub.logs, 'store unreadable for two seconds');
    expect(hub.relay.connectionCount).toBe(0);
    expect(hub.logs.some((line) => line.includes('authority no longer current'))).toBe(false);
    await holder.release();
  } finally {
    await holder.close();
  }
}, 30_000);

for (const ending of ['recovery', 'revocation', 'orderly close'] as const) {
  test(`a numbered outbound frame waits inside the real emitter: ${ending}`, async () => {
    const hub = await resumedHub();
    cleanup.push(hub.cleanup);
    const peers = Reflect.get(hub.relay, 'peers') as Map<string, { channel: relayV2.Channel }>;
    const peer = [...peers.values()][0];
    if (!peer) throw new Error('Missing READY peer');
    const io = Reflect.get(peer.channel, 'io') as { emit: (frame: Uint8Array) => Promise<void> };
    const emit = io.emit;
    const file = join(hub.dir, 'relay_devices.json');
    const original = readFileSync(file);
    let entered = false;
    io.emit = (frame) => {
      // Change storage after the counter is assigned, immediately before the real emitter.
      if (!entered && frame[0] === relayV2.TYPE_DATA) {
        entered = true;
        writeFileSync(file, '{');
      }
      return emit(frame);
    };
    const update = createSessionUpdate('owned-session', 'idle');
    try {
      hub.relay.broadcast(update);
      await waitForAuthorityLog(hub.logs, 'store unreadable; waiting');
      expect(entered).toBe(true);
      expect(await hub.quiet(100)).toBe(true);
      if (ending === 'revocation') {
        revokeGrantInProcess(hub.trust, hub.device.fingerprint);
        expect((await hub.closed).code).toBe(relayV2.FAILURE_CLOSE.code);
        expect(await hub.channel.transportClosed()).toBe('unclean');
        return;
      }
      if (ending === 'orderly close') {
        await hub.channel.bye();
        const deadline = performance.now() + 1000;
        while (!peer.channel.peerEnded && performance.now() < deadline) await Bun.sleep(5);
        expect(peer.channel.peerEnded).toBe(true);
      }
      writeFileSync(file, original);
      expect(await hub.receive()).toEqual(update);
      if (ending === 'orderly close') {
        expect(await hub.receive()).toBeNull();
        expect((await hub.closed).code).toBe(1000);
      } else {
        const ping = createPing();
        expect(await hub.exchange(ping)).toMatchObject({ type: 'pong', pingId: ping.id });
      }
    } finally {
      io.emit = emit;
      writeFileSync(file, original);
    }
  }, 20_000);
}

test('a request budget counts authority waits and leaves the continuous-fault watch independent', async () => {
  const hub = await resumedHub();
  cleanup.push(hub.cleanup);
  const peers = Reflect.get(hub.relay, 'peers') as Map<string, object>;
  const peer = [...peers.values()][0];
  if (!peer) throw new Error('Missing READY peer');
  const wait = (
    Reflect.get(hub.relay, 'waitForAuthority') as (
      peer: object,
      use: () => void,
      budget: { remainingMs?: number },
    ) => Promise<boolean>
  ).bind(hub.relay, peer, () => {});
  const file = join(hub.dir, 'authorized_keys.json');
  const original = readFileSync(file);
  const budget: { remainingMs?: number } = {};
  const shortWait = async (budget: { remainingMs?: number }) => {
    writeFileSync(file, '{');
    const pending = wait(budget);
    await Bun.sleep(50);
    writeFileSync(file, original);
    return pending;
  };
  try {
    expect(await shortWait(budget)).toBe(true);
    // A child may take longer than the whole authority budget to acknowledge its hello.
    await Bun.sleep(2100);
    expect(await shortWait(budget)).toBe(true);
    expect(budget.remainingMs).toBeGreaterThan(1500);
    expect(budget.remainingMs).toBeLessThan(2000);

    // Model a request that already spent nearly all of its budget in earlier waits.
    expect(await shortWait({ remainingMs: 10 })).toBe(false);
    expect(hub.relay.connectionCount).toBe(1);
    const ping = createPing();
    expect(await hub.exchange(ping)).toMatchObject({ type: 'pong', pingId: ping.id });
  } finally {
    writeFileSync(file, original);
  }
}, 15_000);
