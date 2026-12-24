/** READY authorization waits are ordered, bounded, and off the hub event loop (#1224). */
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPing,
  createPong,
  createSessionListRequest,
  createSessionListResponse,
  createSessionUpdate,
  deserialize,
  relayV2,
  serialize,
} from '@remi/shared';
import { until } from '../../packages/daemon/tests/helpers/browser-link-service-fixture.ts';
import { grantLockProcess } from '../../packages/daemon/tests/helpers/grant-lock-process.ts';
import { resumedHub } from '../../packages/daemon/tests/remote/hub-relay-fixture.ts';
import { MESSAGE_WAIT_MS, resumed } from './relay-r3-fixture.ts';

test('a real busy authority writer preserves outbound data without blocking the hub event loop (#1224)', async () => {
  const owned = await resumed();
  const holder = await grantLockProcess(owned.dir);
  try {
    const grants = join(owned.dir, 'authorized_keys.json');
    const before = readFileSync(grants);
    await holder.lock();
    const lockPath = `${grants}.lock`;
    const lock = readFileSync(lockPath);
    try {
      const started = performance.now();
      const tick = Bun.sleep(1).then(() => performance.now() - started);
      const reply = createPong('owned-outbound');
      expect(owned.relay.sendRaw(owned.cid, reply)).toBe(true);
      const data = await owned.channel.receive(await owned.socket.binary(MESSAGE_WAIT_MS));
      expect(data && deserialize(new TextDecoder().decode(data))).toEqual(reply);
      expect(await tick).toBeLessThan(500);
      expect(readFileSync(lockPath)).toEqual(lock);
      expect(readFileSync(grants)).toEqual(before);
      expect(owned.relay.hasConnection(owned.cid)).toBe(true);
    } finally {
      await holder.release();
    }
  } finally {
    await holder.close();
    await owned.cleanup();
  }
}, 20_000);

for (const trigger of ['inbound', 'connection-count', 'connection-presence'] as const) {
  test(`a ${trigger} authority check tolerates a real busy writer and retires only on sustained contention (#1224)`, async () => {
    const owned = await resumedHub({}, { notificationOnly: true });
    const holder = await grantLockProcess(owned.dir);
    try {
      // A notification-only scope still takes the lock for its authority look.
      const peers = Reflect.get(owned.relay, 'peers') as Map<
        string,
        { authorityUnknownSince?: number }
      >;
      const entry = [...peers.entries()][0];
      if (!entry) throw new Error('READY notification peer missing');
      const [cid, peer] = entry;
      const check = async (ping: ReturnType<typeof createPing>) => {
        if (trigger === 'inbound') await owned.send(ping);
        else if (trigger === 'connection-count') expect(owned.relay.connectionCount).toBe(1);
        else expect(owned.relay.hasConnection(cid)).toBe(true);
      };
      const ping = createPing();
      await holder.lock();
      try {
        const started = performance.now();
        const tick = Bun.sleep(1).then(() => performance.now() - started);
        await check(ping);
        await until(
          () => owned.logs.some((line) => line.includes('authority lock busy')),
          'busy look',
        );
        expect(await tick).toBeLessThan(500);
        expect(await owned.quiet(100)).toBe(true);
        expect(owned.relay.hasConnection(cid)).toBe(true);
      } finally {
        await holder.release();
      }
      if (trigger !== 'inbound') await owned.send(ping);
      expect(await owned.receive()).toMatchObject({ type: 'pong', pingId: ping.id });

      expect(owned.relay.hasConnection(cid)).toBe(true);
      expect(peer.authorityUnknownSince).toBeUndefined();
      await holder.lock();
      const started = performance.now();
      const tick = Bun.sleep(1).then(() => performance.now() - started);
      try {
        await check(createPing());
        expect(await tick).toBeLessThan(500);
        expect(await owned.quiet(500)).toBe(true);
        expect(owned.relay.hasConnection(cid)).toBe(true);
        const unknownSince = peer.authorityUnknownSince;
        if (unknownSince === undefined) throw new Error('The held lock was not observed');
        expect(await owned.receive()).toBeNull(); // Authenticated BYE.
        expect(performance.now() - unknownSince).toBeGreaterThanOrEqual(1950);
        expect(owned.relay.hasConnection(cid)).toBe(false);
        expect(owned.logs.some((line) => line.includes('no longer current'))).toBe(false);
        await owned.channel.bye();
        expect((await owned.closed).code).toBe(1000);
      } finally {
        await holder.release();
      }
      const fresh = await owned.connect();
      const next = createPing();
      expect(await fresh.exchange(next)).toMatchObject({ type: 'pong', pingId: next.id });
    } finally {
      await holder.close();
      await owned.cleanup();
    }
  }, 25_000);
}

test('a held session-list response survives a real busy writer and transient unreadable authority (#1224)', async () => {
  let release: (() => boolean) | undefined;
  const owned = await resumed({
    onSessionListRequest: (cid, id) => {
      release = () => owned.relay.sendRaw(cid, createSessionListResponse([], id));
    },
  });
  const holder = await grantLockProcess(owned.dir);
  try {
    const request = createSessionListRequest();
    await owned.channel.send(new TextEncoder().encode(serialize(request)));
    await until(() => !!release, 'held local response');
    const grants = join(owned.dir, 'authorized_keys.json');
    const original = readFileSync(grants);
    await holder.lock();
    try {
      writeFileSync(grants, '{');
      expect(release?.()).toBe(false);
      await until(
        () => owned.logs.some((line) => line.includes('store unreadable; waiting')),
        'session list authority wait',
      );
      expect(await owned.socket.quiet(100)).toBe(true);
      expect(owned.relay.hasConnection(owned.cid)).toBe(true);
    } finally {
      writeFileSync(grants, original);
      await holder.release();
    }
    const frame = await owned.socket.binary(MESSAGE_WAIT_MS);
    expect(frame[0]).toBe(relayV2.TYPE_DATA);
    const data = await owned.channel.receive(frame);
    expect(data && deserialize(new TextDecoder().decode(data))).toMatchObject({
      type: 'session_list_response',
      requestId: request.id,
    });
    expect(owned.relay.hasConnection(owned.cid)).toBe(true);
  } finally {
    await holder.close();
    await owned.cleanup();
  }
}, 20_000);

test('a list invalidation during unreadable authority refreshes on recovery without a new request', async () => {
  let requests = 0;
  const owned = await resumed({
    onSessionListRequest: (cid, id) => {
      requests++;
      owned.relay.sendRaw(cid, createSessionListResponse([], id));
    },
  });
  const file = join(owned.dir, 'authorized_keys.json');
  const original = readFileSync(file);
  try {
    const peers = Reflect.get(owned.relay, 'peers') as Map<string, { listDirty: boolean }>;
    const peer = peers.get(owned.cid);
    if (!peer) throw new Error('Missing ready peer');
    writeFileSync(file, '{');
    peer.listDirty = true;
    const refresh = Reflect.get(owned.relay, 'refreshSessionList') as (peer: object) => void;
    refresh.call(owned.relay, peer);
    expect(await owned.socket.quiet(100)).toBe(true);
    expect(requests).toBe(0);
    writeFileSync(file, original);
    const frame = await owned.socket.binary(MESSAGE_WAIT_MS);
    const data = await owned.channel.receive(frame);
    expect(data && deserialize(new TextDecoder().decode(data))).toMatchObject({
      type: 'session_list_response',
    });
    expect(requests).toBe(1);
  } finally {
    writeFileSync(file, original);
    await owned.cleanup();
  }
}, 20_000);

test('a revoked grant closes the peer and is logged as a revocation (#1201)', async () => {
  const owned = await resumed();
  try {
    expect(owned.trust.removeAuthorizedKey(owned.device.fingerprint)).toBe(true);
    owned.relay.broadcast(createSessionUpdate('owned-session', 'idle'));
    expect((await owned.socket.closed).code).toBeGreaterThan(0);
    expect(owned.logs.filter((line) => line.startsWith('Relay authority'))).toEqual([
      'Relay authority no longer current; failing closed',
    ]);
    expect(owned.logs.some((line) => line.includes('unreadable'))).toBe(false);
  } finally {
    await owned.cleanup();
  }
}, 25000);
