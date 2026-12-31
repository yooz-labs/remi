import { afterEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import type { SessionTerminalInput, TerminalViewMessage, UUID } from '@remi/shared';
import {
  createAuthResponse,
  createHello,
  createIdentity,
  createPing,
  createPong,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { CAPABILITY_HEADER } from '../../src/auth/capability-token.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { createConnectionHello } from '../../src/cli/handlers/connection-events.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import type { WebSocketServer } from '../../src/server/websocket-server.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import {
  InterprocessFileLockError,
  withInterprocessFileLockNonblocking,
} from '../../src/storage/interprocess-file-lock.ts';
import { TerminalCaptureHost } from '../../src/terminal/capture-host.ts';
import type { TerminalSendSlot } from '../../src/terminal/send-slot.ts';
import { TerminalViewService } from '../../src/terminal/view-service.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { headlessLaunch } from '../helpers/headless-launch.ts';
import {
  type TerminalServiceFixture,
  terminalServiceFixture,
  until,
} from '../helpers/terminal-service-fixture.ts';
import { findTestPort } from '../integration/hub-test-utils.ts';

const fixtures: TerminalServiceFixture[] = [];
async function fixture(options: Parameters<typeof terminalServiceFixture>[0] = {}) {
  const f = await terminalServiceFixture(options);
  fixtures.push(f);
  return f;
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

const records = (f: TerminalServiceFixture) =>
  Reflect.get(f.service, 'records') as Map<object, unknown>;
const views = (f: TerminalServiceFixture) =>
  (
    JSON.parse(fs.readFileSync(join(f.files.home, 'terminal-view/reservations.json'), 'utf8'))
      .records as { kind: string }[]
  ).filter((row) => row.kind === 'view');

test('a session without a terminal is refused before its capture context or runtime is read (A3a)', async () => {
  const f = await fixture();
  const peer = await f.client();
  expect(f.service.isAvailable(peer.id)).toBe(true);
  // The same id and attachment, now a launch with no terminal behind it.
  f.registry.handlePTYExit(f.sessionId);
  const launch = headlessLaunch(4242);
  f.registry.registerSession(
    f.sessionId,
    f.files.work,
    launch,
    new MessageAPI({ sessionId: f.sessionId }),
    true,
  );
  f.registry.attachConnection(f.sessionId, peer.id);
  // Both terminal-dependent reads recorded; each still runs the real lookup.
  const reads: string[] = [];
  const contextFor = f.capture.contextFor.bind(f.capture);
  f.capture.contextFor = (id) => {
    reads.push('contextFor');
    return contextFor(id);
  };
  const headless = new TerminalViewService({
    identityStore: f.trust,
    sessions: f.registry,
    bindings: f.bindings,
    capture: f.capture,
    directAdapter: () => f.adapter,
    runtimeFor: () => {
      reads.push('runtimeFor');
      return {};
    },
  });
  try {
    expect(headless.isAvailable(peer.id)).toBe(false);
    headless.handle(peer.id, { kind: 'request', request: peer.open() });
    await Bun.sleep(40);
    expect(reads).toEqual([]);
    expect(peer.frames.some((frame) => frame.type === 'session_terminal_opened')).toBe(false);
    expect(launch.runtime.closeCalls).toBe(0);
  } finally {
    f.capture.contextFor = contextFor;
    headless.close();
  }
});

test('a headless agy (ACP) session with a valid agy binding is refused; its PTY launch is admitted', async () => {
  const f = await fixture({ harness: 'agy' });
  const peer = await f.client();
  // The agy PTY launch: a real terminal behind an agy binding is available.
  expect(f.service.isAvailable(peer.id)).toBe(true);
  // The same agy binding, now an ACP launch with no terminal behind it.
  f.registry.handlePTYExit(f.sessionId);
  const launch = headlessLaunch(4243);
  f.registry.registerSession(
    f.sessionId,
    f.files.work,
    launch,
    new MessageAPI({ sessionId: f.sessionId }),
    true,
  );
  f.registry.attachConnection(f.sessionId, peer.id);
  expect(f.bindings.getIdentity(f.sessionId)?.harness).toBe('agy');
  expect(f.service.isAvailable(peer.id)).toBe(false);
  const request = peer.open();
  f.service.handle(peer.id, { kind: 'request', request });
  await Bun.sleep(40);
  expect(peer.frames.some((frame) => frame.type === 'session_terminal_opened')).toBe(false);
  expect(views(f)).toHaveLength(0);
  expect(launch.runtime.closeCalls).toBe(0);
});

test('overdue actual maintenance preserves a new Open until its first native response', async () => {
  const f = await fixture();
  const peer = await f.client();
  const original = f.service.handle;
  let delayed = false;
  // Make the existing250ms interval overdue before Open creates its later0ms job.
  // Both callbacks and the incoming signedWSS request remain real.
  f.service.handle = (id, ingress) => {
    if (
      !delayed &&
      ingress.kind === 'request' &&
      ingress.request.type === 'session_terminal_open'
    ) {
      delayed = true;
      Bun.sleepSync(275);
    }
    return original.call(f.service, id, ingress);
  };
  try {
    const opened = await peer.submit(peer.open());
    expect(delayed).toBe(true);
    expect(opened.type).toBe('session_terminal_opened');
    expect(records(f).size).toBe(1);
  } finally {
    f.service.handle = original;
  }
});

test('an actual reopen preserves read spacing for the same reserved connection view', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual packet TLS peer');
  const recordForPeer = () =>
    records(f).get(peer.connection() as object) as {
      lastRead: number;
      slot: { busy: boolean };
    };
  const settle = async () => {
    await until(packet.hasPendingPong, 'actual reopen-rate native receipt');
    packet.confirmPong();
    await until(() => !recordForPeer().slot.busy, 'actual reopen-rate receipt settled');
  };
  const first = await peer.submit(peer.open());
  if (first.type !== 'session_terminal_opened') throw new Error('Expected first owned view');
  await settle();
  const read = await peer.submit(peer.read(first.viewId));
  expect(read.type).toBe('session_terminal_snapshot');
  const previousRead = recordForPeer().lastRead;
  await settle();
  const reopened = await peer.submit(peer.open());
  if (reopened.type !== 'session_terminal_opened') throw new Error('Expected new owned view');
  expect(reopened.viewId).not.toBe(first.viewId);
  await settle();
  expect(performance.now() - previousRead).toBeLessThan(500);
  const second = await peer.submit(peer.read(reopened.viewId));
  expect(second).toMatchObject({ type: 'session_terminal_refused', code: 'busy' });
  expect(recordForPeer().lastRead).toBe(previousRead);
  await settle();
});

async function grantLock(
  f: TerminalServiceFixture,
  run: () => Promise<void>,
  storePath: unknown = Reflect.get(f.trust, 'authorizedKeysPath'),
) {
  const prefix = join(f.files.home, `held-grant-${randomUUID()}`);
  const path = storePath;
  if (typeof path !== 'string') throw new Error('Expected actual grant store path');
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      resolve(import.meta.dir, '../helpers/terminal-store-lock-holder.ts'),
      path,
      prefix,
    ],
    {
      cwd: f.files.directory,
      env: f.files.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  try {
    await until(
      () => fs.existsSync(`${prefix}.ready`) || child.exitCode !== null,
      'actual external grant owner',
    );
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(fs.readFileSync(`${prefix}.ready`, 'utf8')).pid).toBe(child.pid);
    await run();
  } finally {
    fs.writeFileSync(`${prefix}.go`, 'release');
    const timeout = setTimeout(() => child.kill('SIGTERM'), 3000);
    try {
      await child.exited;
    } finally {
      clearTimeout(timeout);
    }
    expect(child.exitCode, await stderr).toBe(0);
    expect(await stdout).toBe('');
    expect(await stderr).toBe('');
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  }
}

test('another Open waits for an explicit new request after the shared native owner settles', async () => {
  const f = await fixture();
  const first = await f.client(false, true);
  const second = await f.client(true, true);
  assert(first.packet && second.packet);
  const opened = await first.submit(first.open());
  expect(opened.type).toBe('session_terminal_opened');
  await until(first.packet.hasPendingPong, 'first actual Open receipt remains owned');
  const pressured = second.open();
  second.ws.send(encodeTerminalViewFrame(pressured));
  const ping = createPing();
  second.ws.send(serialize(ping));
  await until(
    () => second.received.some((m) => m.type === 'pong' && m['pingId'] === ping.id),
    'second actual Open processed under shared native pressure',
  );
  const record = records(f).get(second.connection() as object) as {
    viewId: string;
    slot: { busy: boolean };
    intent: unknown;
  };
  expect(record.viewId).toBe('');
  expect(record.slot.busy).toBe(false);
  expect(record.intent).toBeNull();
  expect(second.frames).toEqual([]);
  first.packet.confirmPong();
  await until(
    () => [...records(f).values()].every((r) => !(r as { slot: { busy: boolean } }).slot.busy),
    'prior actual Open receipt settled',
  );
  await Bun.sleep(30);
  expect(second.frames).toEqual([]);
  const fresh = second.open();
  expect(fresh.id).not.toBe(pressured.id);
  expect((await second.submit(fresh)).type).toBe('session_terminal_opened');
});

test('a scheduled Open omitted by actual grant contention requires a fresh explicit request', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  assert(peer.packet);
  const service = f.service as unknown as {
    admit: (...args: unknown[]) => { slot: TerminalSendSlot } | null;
  };
  const admit = service.admit;
  let blocked = false;
  service.admit = (...args) => {
    const record = admit.apply(service, args);
    if (!record) return record;
    const schedule = record.slot.schedule;
    record.slot.schedule = (operation) =>
      schedule.call(record.slot, (deliver) => {
        if (!blocked) {
          blocked = true;
          return withInterprocessFileLockNonblocking(
            Reflect.get(f.trust, 'authorizedKeysPath') as string,
            () => operation(deliver),
          );
        }
        return operation(deliver);
      });
    return record;
  };
  try {
    const pressured = peer.open();
    peer.ws.send(encodeTerminalViewFrame(pressured));
    await until(() => blocked, 'actual scheduled Open enters held original grant');
    const record = records(f).get(peer.connection() as object) as {
      viewId: string;
      slot: TerminalSendSlot;
      intent: unknown;
    };
    expect(record.viewId).toBe('');
    expect(record.slot.busy).toBe(false);
    expect(record.intent).toBeNull();
    expect(peer.frames).toEqual([]);
    await Bun.sleep(30);
    expect(peer.frames).toEqual([]);
    const fresh = peer.open();
    expect(fresh.id).not.toBe(pressured.id);
    expect((await peer.submit(fresh)).type).toBe('session_terminal_opened');
  } finally {
    service.admit = admit;
  }
});

test('a pending reader gets the next native turn before a just-served reader repeats', async () => {
  const f = await fixture();
  const peers = [await f.client(false, true), await f.client(true, true)];
  const leases: string[] = [];
  for (const peer of peers) {
    const opened = await peer.submit(peer.open());
    assert(opened.type === 'session_terminal_opened' && peer.packet);
    leases.push(opened.viewId);
    await until(peer.packet.hasPendingPong, 'actual fair-reader Open receipt');
    peer.packet.confirmPong();
    await until(
      () => [...records(f).values()].every((r) => !(r as { slot: { busy: boolean } }).slot.busy),
      'actual fair-reader Open settled',
    );
  }
  const [first, second] = peers;
  assert(first?.packet && second?.packet && leases[0] && leases[1]);
  const initial = await first.submit(first.read(leases[0]));
  assert(initial.type === 'session_terminal_snapshot');
  await until(first.packet.hasPendingPong, 'actual fair-reader projection held');
  const repeat = first.read(leases[0]);
  const waiting = second.read(leases[1]);
  first.ws.send(encodeTerminalViewFrame(repeat));
  second.ws.send(encodeTerminalViewFrame(waiting));
  await until(
    () => [...records(f).values()].every((r) => !!Reflect.get(r as object, 'intent')),
    'both real reads await shared model disposal',
  );
  const nativeOrder: string[] = [];
  const originals = peers.map((peer) => {
    const native = Reflect.get(peer.connection() as object, 'ws') as { send(text: string): number };
    const send = native.send;
    native.send = (text) => {
      const frame = JSON.parse(text);
      if (typeof frame.requestId === 'string') nativeOrder.push(frame.requestId);
      return send.call(native, text);
    };
    return { native, send };
  });
  try {
    first.packet.confirmPong();
    await until(() => nativeOrder.length > 0, 'next actual native response entered');
    expect(nativeOrder[0]).toBe(waiting.id);
  } finally {
    for (const { native, send } of originals) native.send = send;
  }
});

test('actual grant contention during maintenance retains an admitted view without data', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(
    () => [...records(f).values()].every((r) => !(r as { slot: { busy: boolean } }).slot.busy),
    'actual Open receipt settled',
  );
  const maintain = Reflect.get(f.service, 'maintain') as () => void;
  let observed = 0;
  Reflect.set(f.service, 'maintain', () => {
    const result = maintain.call(f.service);
    observed++;
    return result;
  });
  try {
    await grantLock(f, async () => {
      const before = observed;
      await until(() => observed > before, 'actual maintenance runs while grant is held');
      expect(records(f).size).toBe(1);
    });
    expect((await peer.submit(peer.read(opened.viewId))).type).toBe('session_terminal_snapshot');
  } finally {
    Reflect.set(f.service, 'maintain', maintain);
  }
});

test('actual grant contention preserves one first-time read before its protected effect', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(
    () => [...records(f).values()].every((r) => !(r as { slot: { busy: boolean } }).slot.busy),
    'actual Open receipt settled',
  );
  const read = peer.read(opened.viewId);
  const actual = f.service.handle;
  let received = false;
  f.service.handle = (id, ingress) => {
    const value = actual.call(f.service, id, ingress);
    if (ingress.kind === 'request' && ingress.request.id === read.id) received = true;
    return value;
  };
  try {
    await grantLock(f, async () => {
      peer.ws.send(encodeTerminalViewFrame(read));
      await until(() => received, 'actual read reaches held original grant');
      expect(records(f).size).toBe(1);
      expect(peer.frames.some((frame) => 'requestId' in frame && frame.requestId === read.id)).toBe(
        false,
      );
    });
    await until(
      () =>
        peer.frames.some(
          (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
        ),
      'first-time read enters only after actual lock release',
    );
    expect(
      peer.frames.filter((frame) => 'requestId' in frame && frame.requestId === read.id),
    ).toHaveLength(1);
  } finally {
    f.service.handle = actual;
  }
});

test('two actual reads under a held grant occupy only one unentered intent', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  assert(peer.packet);
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  await until(peer.packet.hasPendingPong, 'actual burst Open native receipt');
  peer.packet.confirmPong();
  const record = records(f).get(peer.connection() as object) as {
    intent: { request: { id: string } } | null;
    slot: TerminalSendSlot;
  };
  await until(() => !record.slot.busy, 'actual burst Open settled');
  const first = peer.read(opened.viewId);
  const second = peer.read(opened.viewId);
  await grantLock(f, async () => {
    assert(peer.packet);
    peer.packet.sendBatch([encodeTerminalViewFrame(first), encodeTerminalViewFrame(second)]);
    const ping = createPing();
    peer.ws.send(serialize(ping));
    await until(
      () =>
        peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
      'both actual reads processed while the original grant stays held',
    );
    expect(record.intent?.request.id).toBe(first.id);
    expect(record.slot.busy).toBe(false);
    expect(peer.frames.some((frame) => frame.type === 'session_terminal_snapshot')).toBe(false);
  });
  await until(
    () => peer.frames.some((frame) => 'requestId' in frame && frame.requestId === first.id),
    'first actual read enters after grant release',
  );
  await until(peer.packet.hasPendingPong, 'first actual read owns its native receipt');
  expect(record.intent).toBeNull();
  expect(peer.frames.some((frame) => 'requestId' in frame && frame.requestId === second.id)).toBe(
    false,
  );
  peer.packet.confirmPong();
});

test('actual grant contention before a scheduled callback retains its unentered read once', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  const record = records(f).get(peer.connection() as object) as { slot: TerminalSendSlot };
  await until(() => !record.slot.busy, 'actual Open native receipt settled');
  const schedule = record.slot.schedule;
  let first = true;
  record.slot.schedule = (operation) =>
    schedule.call(record.slot, (deliver) => {
      if (first) {
        first = false;
        return withInterprocessFileLockNonblocking(
          Reflect.get(f.trust, 'authorizedKeysPath') as string,
          () => operation(deliver),
        );
      }
      return operation(deliver);
    });
  try {
    const read = peer.read(opened.viewId);
    const response = await peer.submit(read);
    expect(first).toBe(false);
    expect(response.type).toBe('session_terminal_snapshot');
    expect(
      peer.frames.filter((frame) => 'requestId' in frame && frame.requestId === read.id),
    ).toHaveLength(1);
  } finally {
    record.slot.schedule = schedule;
  }
});

test('an actual Close during grant contention cancels a held read before any later data', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual native packet peer');
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(packet.hasPendingPong, 'actual Open native receipt held');
  const read = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(read));
  await until(
    () => [...records(f).values()].some((r) => !!Reflect.get(r as object, 'intent')),
    'actual first read held',
  );
  const close = peer.finish(opened.viewId);
  const actual = f.service.handle;
  let received = false;
  f.service.handle = (id, ingress) => {
    const result = actual.call(f.service, id, ingress);
    if (ingress.kind === 'request' && ingress.request.id === close.id) received = true;
    return result;
  };
  try {
    await grantLock(f, async () => {
      peer.ws.send(encodeTerminalViewFrame(close));
      await until(() => received, 'actual Close reaches held original grant');
    });
    packet.confirmPong();
    await until(() => records(f).size === 0, 'actual Close retires held read');
    expect(
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
      ),
    ).toBe(false);
  } finally {
    f.service.handle = actual;
  }
});

test('actual quota contention holds a read while its same capture remains current', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  const record = records(f).get(peer.connection() as object) as {
    slot: TerminalSendSlot;
    intent: unknown;
  };
  await until(() => !record.slot.busy, 'actual Open receipt settled');
  const read = peer.read(opened.viewId);
  await grantLock(
    f,
    async () => {
      peer.ws.send(encodeTerminalViewFrame(read));
      await until(
        () => records(f).size === 0 || record.intent !== null,
        'actual quota lookup meets held file lock',
      );
      expect(f.capture.contextFor(f.sessionId)?.available).toBe(true);
      expect(records(f).size).toBe(1);
      expect(peer.frames.some((frame) => 'requestId' in frame && frame.requestId === read.id)).toBe(
        false,
      );
    },
    join(f.files.home, 'terminal-view', 'reservations.json'),
  );
  await until(
    () =>
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
      ),
    'same original view sends after actual quota lock release',
  );
  expect(
    peer.frames.filter((frame) => 'requestId' in frame && frame.requestId === read.id),
  ).toHaveLength(1);
});

test('a real retryable lock failure after the guarded callback never replays its entered read', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual packet peer');
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(packet.hasPendingPong, 'actual Open ping');
  packet.confirmPong();
  const record = records(f).get(peer.connection() as object) as {
    slot: TerminalSendSlot;
    intent: unknown;
    state: string;
  };
  await until(() => !record.slot.busy, 'actual Open receipt settled');
  const originalGrant = f.trust.withAuthorizationEpochNonblocking;
  const grant = originalGrant.bind(f.trust);
  const schedule = record.slot.schedule;
  let insideFuture = false;
  f.trust.withAuthorizationEpochNonblocking = <T>(
    key: string,
    operation: (epoch: string | null) => T,
    migrate = false,
  ): T =>
    grant(
      key,
      (epoch) => {
        const result = operation(epoch);
        if (insideFuture)
          withInterprocessFileLockNonblocking(
            Reflect.get(f.trust, 'authorizedKeysPath') as string,
            () => {},
          );
        return result;
      },
      migrate,
    );
  record.slot.schedule = (operation) =>
    schedule.call(record.slot, (deliver) => {
      insideFuture = true;
      try {
        return operation(deliver);
      } finally {
        insideFuture = false;
      }
    });
  try {
    const read = peer.read(opened.viewId);
    expect((await peer.submit(read)).type).toBe('session_terminal_snapshot');
    expect(record.state).toBe('retired');
    expect(record.intent).toBeNull();
    await until(packet.hasPendingPong, 'actual entered snapshot ping');
    packet.confirmPong();
    await until(
      () => records(f).size === 0,
      'entered operation retires after actual native disposal',
    );
    expect(
      peer.frames.filter((frame) => 'requestId' in frame && frame.requestId === read.id),
    ).toHaveLength(1);
  } finally {
    f.trust.withAuthorizationEpochNonblocking = originalGrant;
    record.slot.schedule = schedule;
  }
});

test('an actual Close cancels a held first read before native export', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual packet TLS peer');
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(packet.hasPendingPong, 'actual Open receipt is held');
  const read = peer.read(opened.viewId);
  const close = peer.finish(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(read));
  peer.ws.send(encodeTerminalViewFrame(close));
  const ping = createPing();
  peer.ws.send(serialize(ping));
  await until(
    () => peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
    'actual Close ingress precedes native progress',
  );
  packet.confirmPong();
  await until(
    () =>
      peer.frames.some(
        (frame) =>
          'requestId' in frame && (frame.requestId === read.id || frame.requestId === close.id),
      ),
    'actual held operation after native progress',
  );
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
    ),
  ).toBe(false);
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_closed' && frame.requestId === close.id,
    ),
  ).toBe(true);
  await until(packet.hasPendingPong, 'actual Close reply receipt');
  packet.confirmPong();
});

test('an actual Close precedes a queued native read and prevents its snapshot', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual packet TLS peer');
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(packet.hasPendingPong, 'actual Open ping');
  packet.confirmPong();
  const record = records(f).get(peer.connection() as object) as { slot: { busy: boolean } };
  await until(() => !record.slot.busy, 'actual Open native ownership settled');
  const read = peer.read(opened.viewId);
  const close = peer.finish(opened.viewId);
  const actual = f.service.handle;
  let closeBeforeNativeEntry = false;
  // Observe two real frames in one TLS write; every ingress still reaches the real handler.
  f.service.handle = (id, ingress) => {
    if (ingress.kind === 'request' && ingress.request.id === close.id)
      closeBeforeNativeEntry = Reflect.get(record.slot, 'operationPending') === true;
    return actual.call(f.service, id, ingress);
  };
  try {
    packet.sendBatch([encodeTerminalViewFrame(read), encodeTerminalViewFrame(close)]);
    await until(() => {
      if (packet.hasPendingPong()) packet.confirmPong();
      return peer.frames.some(
        (frame) =>
          (frame.type === 'session_terminal_snapshot' && frame.requestId === read.id) ||
          (frame.type === 'session_terminal_closed' && frame.requestId === close.id),
      );
    }, 'actual result after Close precedes native entry');
    expect(closeBeforeNativeEntry).toBe(true);
    expect(
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
      ),
    ).toBe(false);
    expect(
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_closed' && frame.requestId === close.id,
      ),
    ).toBe(true);
    await until(() => {
      if (packet.hasPendingPong()) packet.confirmPong();
      return !record.slot.busy;
    }, 'actual control-only native ownership settled');
  } finally {
    f.service.handle = actual;
  }
});

test('a pending model frame keeps another admitted view and its first read', async () => {
  const f = await fixture();
  const first = await f.client(false, true);
  const second = await f.client(false, true);
  if (!first.packet || !second.packet) throw new Error('Expected actual packet TLS peers');
  const openedFirst = await first.submit(first.open());
  if (openedFirst.type !== 'session_terminal_opened') throw new Error('Expected first view');
  await until(first.packet.hasPendingPong, 'first actual Open ping');
  first.packet.confirmPong();
  const firstRecord = records(f).get(first.connection() as object) as { slot: { busy: boolean } };
  await until(() => !firstRecord.slot.busy, 'first Open native ownership settled');
  const openedSecond = await second.submit(second.open());
  if (openedSecond.type !== 'session_terminal_opened') throw new Error('Expected second view');
  await until(second.packet.hasPendingPong, 'second actual Open ping');
  second.packet.confirmPong();
  const secondRecord = records(f).get(second.connection() as object) as { slot: { busy: boolean } };
  await until(() => !secondRecord.slot.busy, 'second Open native ownership settled');
  expect((await first.submit(first.read(openedFirst.viewId))).type).toBe(
    'session_terminal_snapshot',
  );
  await until(first.packet.hasPendingPong, 'first actual snapshot keeps the shared model borrowed');
  const read = second.read(openedSecond.viewId);
  second.ws.send(encodeTerminalViewFrame(read));
  const ping = createPing();
  second.ws.send(serialize(ping));
  await until(
    () =>
      second.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
    'second actual read reached its owner',
  );
  await until(
    () => !Reflect.get(secondRecord.slot, 'operationPending'),
    'second first-time scheduling attempt returned',
  );
  expect(records(f).size).toBe(2);
  first.packet.confirmPong();
  await until(
    () =>
      second.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
      ),
    'second admitted view completes its first read after genuine shared disposal',
  );
  await until(second.packet.hasPendingPong, 'second actual snapshot ping');
  second.packet.confirmPong();
  expect(second.connection()?.isConnected).toBe(true);
});

test('one actual next read waits for the native TLS receipt without retaining a second frame', async () => {
  const f = await fixture();
  const peer = await f.client(false, true);
  const packet = peer.packet;
  if (!packet) throw new Error('Expected actual packet TLS peer');
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  await until(packet.hasPendingPong, 'actual ordered ping after opened');
  const record = records(f).get(peer.connection() as object) as {
    slot: { busy: boolean };
    intent: { request: { id: string } } | null;
  };
  expect(record.slot.busy).toBe(true);
  const first = peer.read(opened.viewId);
  const excess = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(first));
  peer.ws.send(encodeTerminalViewFrame(excess));
  const ping = createPing();
  peer.ws.send(serialize(ping));
  await until(
    () => peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
    'ordinary protocol processed after both actual next reads',
  );
  expect(record.intent?.request.id).toBe(first.id);
  expect(record.slot.busy).toBe(true);
  expect(peer.frames.some((frame) => 'requestId' in frame && frame.requestId === first.id)).toBe(
    false,
  );
  packet.confirmPong();
  await until(
    () =>
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === first.id,
      ),
    'first-time held read completes after the actual receipt',
  );
  expect(record.intent).toBeNull();
  expect(peer.frames.some((frame) => 'requestId' in frame && frame.requestId === excess.id)).toBe(
    false,
  );
  await until(packet.hasPendingPong, 'actual ordered ping after snapshot');
  packet.confirmPong();
  await until(() => !record.slot.busy, 'snapshot native ownership settled');
  expect(peer.connection()?.isConnected).toBe(true);
});

for (const change of ['grant', 'binding', 'runtime', 'attachment', 'retirement'] as const) {
  test(`a held first-time read rechecks original ${change} before any new native effect`, async () => {
    const f = await fixture();
    const peer = await f.client(false, true);
    const packet = peer.packet;
    if (!packet) throw new Error('Expected actual packet TLS peer');
    const opened = await peer.submit(peer.open());
    if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
    await until(packet.hasPendingPong, 'actual opened receipt held');
    const read = peer.read(opened.viewId);
    peer.ws.send(encodeTerminalViewFrame(read));
    await until(() => {
      const record = records(f).get(peer.connection() as object) as
        | { intent: { request: { id: string } } | null }
        | undefined;
      return record?.intent?.request.id === read.id;
    }, 'actual first read admitted as one bounded intent');
    if (change === 'grant')
      expect(f.trust.removeAuthorizedKey(peer.identity.fingerprint)).toBe(true);
    else if (change === 'binding') f.rotateBinding();
    else if (change === 'runtime') f.rotateRuntime();
    else if (change === 'attachment') {
      f.registry.detachConnection(peer.id);
      f.registry.attachConnection(f.sessionId, peer.id);
    } else f.service.forgetSession(f.sessionId);
    packet.confirmPong();
    await until(() => {
      // A refusal can have its own real native receipt; it carries no screen.
      if (packet.hasPendingPong()) packet.confirmPong();
      return records(f).size === 0 && views(f).length === 0;
    }, 'old record and physical ledger retire after genuine native completion');
    expect(
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
      ),
    ).toBe(false);
    expect(views(f)).toHaveLength(0);
  });
}

test('oversized original native binary ingress is rejected before any text decoding copy', async () => {
  const f = await fixture();
  const peer = await f.client();
  const raw = new Uint8Array(65537);
  raw.fill(32);
  raw.set(new TextEncoder().encode(encodeTerminalViewFrame(peer.open())));
  const decode = TextDecoder.prototype.decode;
  let oversizedDecodes = 0;
  // Observe actual native decoding without substituting data, return values or transport.
  TextDecoder.prototype.decode = function (this: TextDecoder, input, options) {
    if (ArrayBuffer.isView(input) && input.byteLength > 65536) oversizedDecodes++;
    return decode.call(this, input, options);
  };
  try {
    peer.ws.send(raw);
    const ping = createPing();
    peer.ws.send(serialize(ping));
    await until(
      () =>
        peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
      'ordinary protocol after oversized native ingress',
    );
    await Bun.sleep(30);
    expect(oversizedDecodes).toBe(0);
    expect(peer.frames).toEqual([]);
    expect(peer.connection()?.isConnected).toBe(true);
  } finally {
    TextDecoder.prototype.decode = decode;
  }
});

test('the actual native send executes while the original grant lock is held', async () => {
  const f = await fixture();
  const peer = await f.client();
  const connection = peer.connection();
  if (!connection) throw new Error('Expected actual connection');
  const native = Reflect.get(connection, 'ws') as { send(text: string): unknown };
  const original = native.send;
  let terminalCalls = 0;
  let lockWasHeld = false;
  native.send = (text: string) => {
    if (text.includes('session_terminal_')) {
      terminalCalls++;
      try {
        withInterprocessFileLockNonblocking(
          join(f.files.home, 'auth/authorized_keys.json'),
          () => {},
        );
      } catch (error) {
        if (!(error instanceof InterprocessFileLockError) || !error.retryable) throw error;
        lockWasHeld = true;
      }
    }
    return original.call(native, text);
  };
  try {
    expect((await peer.submit(peer.open())).type).toBe('session_terminal_opened');
  } finally {
    native.send = original;
  }
  expect(terminalCalls).toBe(1);
  expect(lockWasHeld).toBe(true);
});

test('shared device quota omits an uncharged terminal reply and keeps ordinary protocol alive', async () => {
  const f = await fixture();
  const first = await f.client();
  const second = await f.client();
  expect((await first.submit(first.open())).type).toBe('session_terminal_opened');
  expect((await second.submit(second.open())).type).toBe('session_terminal_opened');
  const third = await f.client();
  const request = third.open();
  third.ws.send(encodeTerminalViewFrame(request));
  const ping = createPing();
  third.ws.send(serialize(ping));
  await until(
    () =>
      third.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
    'ordinary pong after optional refusal',
  );
  await Bun.sleep(30);
  expect(records(f).size).toBe(2);
  expect(views(f).length).toBe(2);
  expect(third.frames).toEqual([]);
  expect(third.connection()?.isConnected).toBe(true);
  expect(
    third.received.some(
      (message) =>
        message.type === 'ack' &&
        (message['ack'] as { messageId?: string } | undefined)?.messageId === request.id,
    ),
  ).toBe(false);
});

test('a different signed device cannot read another connection view', async () => {
  const f = await fixture();
  const owner = await f.client();
  const other = await f.client(true);
  const opened = await owner.submit(owner.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected view');
  expect(await other.submit(other.read(opened.viewId))).toMatchObject({
    type: 'session_terminal_refused',
    code: 'unavailable',
  });
  expect(other.frames.some((frame) => frame.type === 'session_terminal_snapshot')).toBe(false);
});

test('a repeated close receipt remains charged and does not extend its bounded lifetime', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected view');
  expect((await peer.submit(peer.finish(opened.viewId))).type).toBe('session_terminal_closed');
  expect(views(f).length).toBe(1);
  await Bun.sleep(550);
  expect((await peer.submit(peer.finish(opened.viewId))).type).toBe('session_terminal_closed');
  await until(
    () => records(f).size === 0 && views(f).length === 0,
    'closed receipt released',
    2000,
  );
});

test('revocation followed by regrant cannot revive an old view incarnation', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected view');
  expect(f.trust.removeAuthorizedKey(peer.identity.fingerprint)).toBe(true);
  await f.trust.addAuthorizedKey(peer.identity.publicKeyRaw, 'owned renewed grant');
  const read = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(read));
  await Bun.sleep(70);
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
    ),
  ).toBe(false);
  expect(
    peer.received.some(
      (message) =>
        message.type === 'ack' &&
        (message['ack'] as { messageId?: string } | undefined)?.messageId === read.id,
    ),
  ).toBe(false);
});

test('actual native close reaches its observer after logical map removal', async () => {
  const f = await fixture();
  const peer = await f.client();
  const connection = peer.connection();
  if (!connection) throw new Error('Expected actual connection');
  let retired = 0;
  let closed = 0;
  let nativePongs = 0;
  const nonce = randomBytes(16);
  const unsubscribe = connection.observeNativeSocket({
    drain() {},
    pong(data) {
      expect(Buffer.from(data).equals(nonce)).toBe(true);
      nativePongs++;
    },
    retire() {
      retired++;
    },
    closed() {
      expect(f.adapter.getDirectConnection(peer.id)).toBeUndefined();
      closed++;
    },
  });
  expect(unsubscribe).not.toBeNull();
  expect(
    connection.observeNativeSocket({ drain() {}, pong() {}, retire() {}, closed() {} }),
  ).toBeNull();
  const ping = createPing();
  peer.ws.send(serialize(ping));
  await until(
    () => peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping.id),
    'domain pong remains separate from the native receipt callback',
  );
  expect(nativePongs).toBe(0);
  const native = Reflect.get(connection, 'ws') as { ping(data: Uint8Array): unknown };
  native.ping(nonce);
  await until(() => nativePongs === 1, 'actual native pong reaches its admitted observer');
  connection.close('owned native lifecycle control');
  expect(f.adapter.getDirectConnection(peer.id)).toBeUndefined();
  await until(() => closed === 1, 'actual native callback after map removal');
  expect(retired).toBe(1);
  connection.nativeSocketClosed();
  expect(closed).toBe(1);
  expect(
    connection.observeNativeSocket({ drain() {}, pong() {}, retire() {}, closed() {} }),
  ).toBeNull();
});

for (const harness of ['claude', 'codex', 'agy'] as const)
  test(`actual signed WSS ${harness} opens, reads, coalesces and closes its launch-captured PTY`, async () => {
    const f = await fixture({ harness });
    const peer = await f.client();
    const opened = await peer.submit(peer.open());
    expect(opened.type).toBe('session_terminal_opened');
    if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
    const snapshot = await peer.submit(peer.read(opened.viewId));
    expect(snapshot.type).toBe('session_terminal_snapshot');
    if (snapshot.type !== 'session_terminal_snapshot')
      throw new Error('Expected actual complete screen');
    expect(snapshot.lines[0]).toBe('FIRST');
    expect(snapshot.columns).toBe(40);
    expect(snapshot.rows).toBe(4);
    expect((await peer.submit(peer.read(opened.viewId))).type).toBe('session_terminal_refused');
    await Bun.sleep(510);
    expect(await peer.submit(peer.read(opened.viewId, snapshot.revision))).toMatchObject({
      type: 'session_terminal_unchanged',
      revision: snapshot.revision,
    });
    expect(await peer.submit(peer.finish(opened.viewId))).toMatchObject({
      type: 'session_terminal_closed',
      viewId: opened.viewId,
    });
    expect(await peer.submit(peer.finish(opened.viewId))).toMatchObject({
      type: 'session_terminal_closed',
      viewId: opened.viewId,
    });
    expect(peer.received.some((message) => message.type === 'ack')).toBe(false);
  });

test('foreign IDs and malformed original frames have bounded strict refusals without a generic ACK', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
  expect(await peer.submit(peer.read(randomBytes(16).toString('base64url')))).toMatchObject({
    type: 'session_terminal_refused',
    code: 'unavailable',
  });
  const bad = peer.read(opened.viewId);
  peer.ws.send(JSON.stringify({ ...bad, extra: 'not allowed' }));
  await until(
    () => peer.frames.some((frame) => 'requestId' in frame && frame.requestId === bad.id),
    'malformed refusal',
  );
  expect(
    peer.frames.find((frame) => 'requestId' in frame && frame.requestId === bad.id),
  ).toMatchObject({ type: 'session_terminal_refused', code: 'malformed' });
  const duplicate = peer.open();
  peer.ws.send(
    encodeTerminalViewFrame(duplicate).replace('"type":', `"id":"${randomUUID()}","type":`),
  );
  await Bun.sleep(60);
  expect(
    peer.frames.some((frame) => 'requestId' in frame && frame.requestId === duplicate.id),
  ).toBe(false);
  expect(peer.connection()?.isConnected).toBe(true);
  expect(peer.received.some((message) => message.type === 'ack' || message.type === 'error')).toBe(
    false,
  );
});

for (const change of ['runtime', 'attachment', 'binding'] as const)
  test(`original ${change} change cannot produce another terminal snapshot`, async () => {
    const f = await fixture();
    const peer = await f.client();
    const opened = await peer.submit(peer.open());
    if (opened.type !== 'session_terminal_opened') throw new Error('Expected owned view');
    if (change === 'runtime') f.rotateRuntime();
    else if (change === 'binding') f.rotateBinding();
    else {
      f.registry.detachConnection(peer.id);
      f.registry.attachConnection(f.sessionId, peer.id);
    }
    const request = peer.read(opened.viewId);
    peer.ws.send(encodeTerminalViewFrame(request));
    await Bun.sleep(70);
    expect(
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === request.id,
      ),
    ).toBe(false);
    expect(peer.connection()?.isConnected).toBe(true);
  });

test('a session says why nobody can see its terminal, and nothing while it is recorded', async () => {
  const f = await fixture();
  const peer = await f.client();
  let off = true;
  const service = new TerminalViewService({
    identityStore: f.trust,
    sessions: f.registry,
    bindings: f.bindings,
    capture: f.capture,
    directAdapter: () => f.adapter,
    runtimeFor: () => ({}),
    enabled: () => !off,
    turnedOff: () => off,
  });
  const ackOf = (sessionId: string | null) =>
    createConnectionHello(
      {
        harnesses: () => ['claude'],
        remiVersion: '0.0.0',
        terminalUnavailable: (id) => service.whyUnavailable(id),
      },
      peer.id as UUID,
      sessionId as UUID | null,
    );
  try {
    expect(ackOf(f.sessionId).terminalUnavailable).toBe('off');
    expect(ackOf(null)).not.toHaveProperty('terminalUnavailable');
    off = false;
    expect(service.whyUnavailable(f.sessionId)).toBeUndefined();
    expect(ackOf(f.sessionId)).not.toHaveProperty('terminalUnavailable');
    expect(service.whyUnavailable(crypto.randomUUID())).toBeUndefined();

    f.registry.handlePTYExit(f.sessionId);
    expect(service.whyUnavailable(f.sessionId)).toBeUndefined();
    f.registry.registerSession(
      f.sessionId,
      f.files.work,
      headlessLaunch(4244),
      new MessageAPI({ sessionId: f.sessionId }),
      true,
    );
    expect(service.whyUnavailable(f.sessionId)).toBe('no_terminal');
  } finally {
    service.close();
  }
});

for (const harness of ['claude', 'codex', 'agy'] as const)
  test(`isAvailable and startup enabled gate qualify ${harness} on signed WSS and fail closed otherwise`, async () => {
    const f = await fixture({ harness });
    const peer = await f.client();
    let gateEnabled = false;
    const stableRuntime = {};
    f.service.close();
    const gated = new TerminalViewService({
      identityStore: f.trust,
      sessions: f.registry,
      bindings: f.bindings,
      capture: f.capture,
      directAdapter: () => f.adapter,
      runtimeFor: (id) => (id === f.sessionId ? stableRuntime : undefined),
      enabled: () => gateEnabled,
    });
    const peerConnection = peer.connection();
    if (!peerConnection) throw new Error('Expected actual peer connection');
    try {
      expect(gated.isAvailable(peer.id)).toBe(false);
      gated.handle(peer.id, { kind: 'request', request: peer.open() });
      await Bun.sleep(40);
      expect(peer.frames).toEqual([]);
      expect(views(f)).toHaveLength(0);
      expect(peerConnection.isConnected).toBe(true);

      gateEnabled = true;
      expect(gated.isAvailable(peer.id)).toBe(true);
      const clientKey = peerConnection.connectionClientPublicKey;
      if (!clientKey) throw new Error('Expected connected client public key');
      expect(
        f.trust.withAuthorizationEpochNonblocking(
          clientKey,
          (epoch) => {
            expect(gated.isAvailable(peer.id)).toBe(true);
            expect(gated.isAvailable(peer.id, null)).toBe(false);
            return gated.isAvailable(peer.id, epoch);
          },
          true,
        ),
      ).toBe(true);

      gated.handle(peer.id, { kind: 'request', request: peer.open() });
      await until(
        () => peer.frames.some((frame) => frame.type === 'session_terminal_opened'),
        'gated service opens when enabled',
      );
      const opened = peer.frames.find((frame) => frame.type === 'session_terminal_opened');
      if (opened?.type !== 'session_terminal_opened') throw new Error('Expected opened frame');

      // Wait until the Open ping/pong receipt settles before retiring via disabled gate.
      const record = (
        Reflect.get(gated, 'records') as Map<object, { slot: { busy: boolean } }>
      ).get(peerConnection);
      await until(() => !record?.slot.busy, 'gated Open receipt settles');

      // Flipping disabled mid-run withdraws eligibility and retires the view cleanly.
      gateEnabled = false;
      expect(gated.isAvailable(peer.id)).toBe(false);
      gated.handle(peer.id, {
        kind: 'request',
        request: peer.read(opened.viewId),
      });
      await until(
        () =>
          views(f).length === 0 &&
          !peer.frames.some((frame) => frame.type === 'session_terminal_snapshot'),
        'disabled gate retires view',
      );
      expect(peer.frames.some((frame) => frame.type === 'session_terminal_snapshot')).toBe(false);
      expect(peerConnection.isConnected).toBe(true);

      // Re-enabling keeps availability governed by live authority; revoking grant flips false.
      gateEnabled = true;
      expect(gated.isAvailable(peer.id)).toBe(true);
      expect(f.trust.removeAuthorizedKey(peer.identity.fingerprint)).toBe(true);
      expect(gated.isAvailable(peer.id)).toBe(false);
    } finally {
      gated.close();
    }
  });

test('T2 styled and history reads use the existing signed WSS lease and read floor', async () => {
  const f = await fixture({
    initialOutput: 'red\r\n\x1b[31m界e\u0301\r\nmore\r\nrows\r\nlive\r\n',
  });
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const read = {
    ...peer.read(opened.viewId),
    type: 'session_terminal_read_styled' as const,
    afterRevision: null,
  };
  const picture = await peer.submit(read);
  assert(picture.type === 'session_terminal_styled_snapshot');
  expect(picture.history.before).toBeGreaterThan(0);
  const page = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: f.sessionId,
    type: 'session_terminal_read_history' as const,
    viewId: opened.viewId,
    position: picture.history,
  };
  expect(await peer.submit(page)).toMatchObject({ type: 'session_terminal_refused', code: 'busy' });
  await Bun.sleep(520);
  expect(await peer.submit({ ...page, id: randomUUID() })).toMatchObject({
    type: 'session_terminal_history_page',
    lines: [{ text: 'red' }, { text: '界e\u0301' }],
  });
  await Bun.sleep(520);
  expect(
    await peer.submit({
      ...page,
      id: randomUUID(),
      position: { ...page.position, before: page.position.before + 1 },
    }),
  ).toMatchObject({ type: 'session_terminal_refused', code: 'malformed' });
  await Bun.sleep(520);
  const legacy = await peer.submit(peer.read(opened.viewId));
  expect(legacy).toMatchObject({
    type: 'session_terminal_snapshot',
    lines: ['more', 'rows', 'live', ''],
  });
  expect(legacy).not.toHaveProperty('history');
});

test('T3 suspension transitions whyUnavailable, retires pre-suspension views via fresh context, and allows fresh open on recovery', async () => {
  const f = await fixture();
  const peer = await f.client();
  expect(f.service.whyUnavailable(f.sessionId)).toBeUndefined();
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const first = await peer.submit(peer.read(opened.viewId));
  assert(first.type === 'session_terminal_snapshot');
  expect(first.lines[0]).toBe('FIRST');

  const preContext = f.capture.contextFor(f.sessionId);
  expect(preContext).not.toBeNull();
  const preRecord = records(f).get(peer.connection() as object) as
    | { view: { available: boolean } }
    | undefined;
  expect(preRecord?.view.available).toBe(true);

  // Suspend capture via out-of-range geometry resize on the real PTY.
  f.pty.resize({ cols: 240, rows: 80 });
  await until(
    () => f.service.whyUnavailable(f.sessionId) === 'suspended',
    'service reports suspended while geometry is out of bounds',
  );
  expect(f.capture.contextFor(f.sessionId)).toBeNull();
  expect(f.service.isAvailable(peer.id)).toBe(false);
  expect(preRecord?.view.available).toBe(false);

  // Reads against the pre-suspension view produce no snapshot and retire the old record.
  const staleRead = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(staleRead));
  await until(
    () => records(f).size === 0 && views(f).length === 0,
    'pre-suspension record and view reservation retire on suspended read',
  );
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === staleRead.id,
    ),
  ).toBe(false);

  // Recover via resize back into bounds + ESC c full reset.
  f.pty.resize({ cols: 40, rows: 4 });
  fs.writeFileSync(
    `${f.prefix}.next`,
    JSON.stringify({
      sequence: 1,
      kind: 'output',
      output: Buffer.from('\x1bcRECOVERED_VIEW').toString('base64'),
    }),
  );
  fs.renameSync(`${f.prefix}.next`, `${f.prefix}.command`);
  await until(() => {
    if (f.service.whyUnavailable(f.sessionId) !== undefined || !f.service.isAvailable(peer.id))
      return false;
    const frame = f.capture.contextFor(f.sessionId)?.borrow();
    if (!frame) return false;
    const ready = frame.snapshot.lines[0] === 'RECOVERED_VIEW';
    frame.release();
    return ready;
  }, 'service recovers and settles after verifiable full reset');
  const postContext = f.capture.contextFor(f.sessionId);
  expect(postContext).not.toBeNull();
  expect(postContext).not.toBe(preContext);

  // Pre-suspension viewId cannot be read after recovery; opening a new view works cleanly.
  const staleAfterRecover = peer.read(opened.viewId);
  const staleReply = await peer.submit(staleAfterRecover);
  expect(staleReply).toMatchObject({ type: 'session_terminal_refused', code: 'unavailable' });
  await until(() => {
    const r = records(f).get(peer.connection() as object) as
      | { slot: { busy: boolean } }
      | undefined;
    return !r || !r.slot.busy;
  }, 'refusal receipt settles before fresh open');

  const reopened = await peer.submit(peer.open());
  assert(reopened.type === 'session_terminal_opened');
  expect(reopened.viewId).not.toBe(opened.viewId);
  const freshSnap = await peer.submit(peer.read(reopened.viewId));
  assert(freshSnap.type === 'session_terminal_snapshot');
  expect(freshSnap.lines[0]).toBe('RECOVERED_VIEW');
});

test('T3 post-recovery read without mid-suspension read retires stale record via sameActor context check', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const preRecord = records(f).get(peer.connection() as object) as
    | { slot: { busy: boolean } }
    | undefined;
  await until(() => !preRecord?.slot.busy, 'initial Open settles');
  const preContext = f.capture.contextFor(f.sessionId);
  expect(preContext).not.toBeNull();

  // Suspend and recover rapidly without any read while suspended so the old Record stays in service.records.
  f.pty.resize({ cols: 240, rows: 80 });
  await until(() => f.service.whyUnavailable(f.sessionId) === 'suspended', 'suspended');
  f.pty.resize({ cols: 40, rows: 4 });
  fs.writeFileSync(
    `${f.prefix}.next`,
    JSON.stringify({
      sequence: 1,
      kind: 'output',
      output: Buffer.from('\x1bcFRESH_CTX').toString('base64'),
    }),
  );
  fs.renameSync(`${f.prefix}.next`, `${f.prefix}.command`);
  await until(() => {
    const ctx = f.capture.contextFor(f.sessionId);
    if (!ctx || ctx === preContext) return false;
    const frame = ctx.borrow();
    if (!frame) return false;
    const ok = frame.snapshot.lines[0] === 'FRESH_CTX';
    frame.release();
    return ok;
  }, 'recovered with fresh capture.context');

  // Even if maintenance has not run yet, reading with the old viewId retires the stale record via sameActor.
  const staleRead = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(staleRead));
  await until(() => records(f).size === 0 && views(f).length === 0, 'stale record retired');
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === staleRead.id,
    ),
  ).toBe(false);

  const reopened = await peer.submit(peer.open());
  assert(reopened.type === 'session_terminal_opened');
  const snap = await peer.submit(peer.read(reopened.viewId));
  assert(snap.type === 'session_terminal_snapshot');
  expect(snap.lines[0]).toBe('FRESH_CTX');
});

test('T3 direct retired capture view silently retires record without holding as busy', async () => {
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const record = records(f).get(peer.connection() as object) as {
    view: { available: boolean; retire(): void };
    slot: { busy: boolean };
    intent: unknown;
  };
  await until(() => !record.slot.busy, 'Open receipt settles');
  // Retire the underlying capture view while the capture context remains live.
  record.view.retire();
  expect(record.view.available).toBe(false);
  expect(f.capture.contextFor(f.sessionId)?.available).toBe(true);

  const read = peer.read(opened.viewId);
  peer.ws.send(encodeTerminalViewFrame(read));
  await until(() => records(f).size === 0, 'service retires record when view is retired');
  expect(record.intent).toBeNull();
  expect(
    peer.frames.some(
      (frame) => frame.type === 'session_terminal_snapshot' && frame.requestId === read.id,
    ),
  ).toBe(false);
});

test('T3 Relay child retired capture view refuses both open and read with unavailable and retires record', async () => {
  const f = await fixture();
  const device = await createIdentity();
  await f.trust.addAuthorizedKey(device.publicKey, 'relay-retired-view');
  await new RelayDeviceStore(f.files.home, f.trust).add(device.publicKey, 'relay-retired-view');
  const relayAuthority = new SecurePushStore(f.files.home, f.trust);
  const authority = relayAuthority.captureAuthority(device.publicKey);
  if (!authority) throw new Error('Expected enrolled Relay authority');

  const token = randomBytes(32).toString('hex');
  const port = await findTestPort();
  let relayConnectionId: string | undefined;
  let relayService: TerminalViewService | undefined;
  const relayAdapter = new WebSocketAdapter(
    {
      port,
      host: '127.0.0.1',
      capabilityToken: token,
    },
    {
      onConnect(id) {
        relayConnectionId = id;
        f.registry.attachConnection(f.sessionId, id);
      },
      onDisconnect(id) {
        f.registry.detachConnection(id);
        relayService?.forgetConnection(id);
      },
      onTerminalView(id, ingress) {
        relayService?.handle(id, ingress);
      },
    },
  );
  const stableRuntime = {};
  relayService = new TerminalViewService({
    identityStore: f.trust,
    relayAuthority,
    sessions: f.registry,
    bindings: f.bindings,
    capture: f.capture,
    directAdapter: () => relayAdapter,
    runtimeFor: (id) => (id === f.sessionId ? stableRuntime : undefined),
  });
  const relayRecords = () =>
    Reflect.get(relayService as TerminalViewService, 'records') as Map<
      object,
      { view: { available: boolean; retire(): void }; slot: { busy: boolean } }
    >;
  await relayAdapter.start();

  const descriptor = Buffer.from(JSON.stringify(authority)).toString('base64url');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-remi-relay-chat': descriptor, [CAPABILITY_HEADER]: token },
  } as never);
  const frames: TerminalViewMessage[] = [];
  ws.onmessage = (event) => {
    const decoded = decodeTerminalViewFrame(String(event.data));
    if (decoded) frames.push(decoded);
  };
  try {
    await until(() => ws.readyState === WebSocket.OPEN, 'Relay child websocket open');
    ws.send(serialize(createHello(randomUUID(), 'relay-child-test')));
    await until(() => relayConnectionId !== undefined, 'Relay child attached');
    const connId = relayConnectionId as string;
    const binding = f.bindings.getIdentity(f.sessionId);
    if (!binding?.harnessSessionId) throw new Error('Expected session binding');
    const viewBinding = {
      harness: binding.harness as 'claude' | 'codex' | 'agy',
      harnessSessionId: binding.harnessSessionId,
    };

    const submitRelay = async (request: Parameters<typeof encodeTerminalViewFrame>[0]) => {
      ws.send(encodeTerminalViewFrame(request));
      await until(
        () => frames.some((frame) => 'requestId' in frame && frame.requestId === request.id),
        `Relay reply for ${request.type}`,
      );
      const reply = frames.find((frame) => 'requestId' in frame && frame.requestId === request.id);
      if (!reply) throw new Error('Missing Relay reply');
      return reply;
    };

    // Case 1: session_terminal_open with retired view while context remains available.
    const firstOpen = await submitRelay({
      type: 'session_terminal_open',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      binding: viewBinding,
    });
    assert(firstOpen.type === 'session_terminal_opened');
    const conn = relayAdapter.getDirectConnection(connId);
    if (!conn) throw new Error('Expected Relay connection');
    const openRecord = relayRecords().get(conn);
    if (!openRecord) throw new Error('Expected admitted Relay record');
    openRecord.view.retire();
    expect(f.capture.contextFor(f.sessionId)?.available).toBe(true);

    const openRefused = await submitRelay({
      type: 'session_terminal_open',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      binding: viewBinding,
    });
    expect(openRefused).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_open',
      code: 'unavailable',
    });
    await until(() => relayRecords().size === 0, 'Relay open retires record on retired view');

    // Case 2: session_terminal_read with retired view while context remains available.
    const secondOpen = await submitRelay({
      type: 'session_terminal_open',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      binding: viewBinding,
    });
    assert(secondOpen.type === 'session_terminal_opened');
    const readRecord = relayRecords().get(conn);
    if (!readRecord) throw new Error('Expected re-admitted Relay record');
    await until(() => !readRecord.slot.busy, 'Relay second Open settles');
    readRecord.view.retire();
    expect(f.capture.contextFor(f.sessionId)?.available).toBe(true);

    const readRefused = await submitRelay({
      type: 'session_terminal_read',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      viewId: secondOpen.viewId,
      afterRevision: null,
    });
    expect(readRefused).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_read',
      code: 'unavailable',
    });
    await until(() => relayRecords().size === 0, 'Relay read retires record on retired view');
  } finally {
    ws.close();
    relayService.close();
    await relayAdapter.stop();
  }
});

async function interactiveWssFixture() {
  const files = directTlsFixture();
  const sessionId = randomUUID();
  const binding = { harness: 'claude' as const, harnessSessionId: randomUUID() };
  const stdinPath = join(files.home, 'stdin.bin');
  const readyPath = join(files.home, 'ready');
  const registry = new SessionRegistry();
  const bindings = new SessionBindingStore(new SessionStore(join(files.home, 'sessions.json')));
  const capture = new TerminalCaptureHost(files.home);
  const pty = new PTYSession(
    {
      command: process.execPath,
      args: [
        '--no-env-file',
        '-e',
        `const fs = require('node:fs');
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => fs.appendFileSync(${JSON.stringify(stdinPath)}, chunk));
process.stdin.resume();
process.stdout.write('INTERACTIVE_WSS_READY', () => fs.writeFileSync(${JSON.stringify(readyPath)}, 'ok'));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);`,
      ],
      cwd: files.work,
      env: files.env,
      size: { cols: 40, rows: 4 },
    },
    {},
  );
  const trust = new IdentityStore(join(files.home, 'auth'));
  await trust.generate();
  const authenticator = new Authenticator({
    identity: await trust.unlock(),
    identityStore: trust,
  });
  assert(await capture.prepare(sessionId, pty));
  await pty.start();
  await until(() => fs.existsSync(readyPath), 'interactive WSS child ready');
  registry.registerSession(sessionId, files.work, pty, new MessageAPI({ sessionId }), true);
  bindings.preAssign({
    remiSessionId: sessionId,
    harness: binding.harness,
    claudeSessionId: binding.harnessSessionId,
    projectPath: files.work,
    port: 1,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    exitedAt: null,
    exitCode: null,
  });
  await until(() => {
    const frame = capture.contextFor(sessionId)?.borrow();
    frame?.release();
    return Boolean(frame);
  }, 'interactive WSS snapshot ready');

  const connectionIds: string[] = [];
  const adapter = new WebSocketAdapter(
    { port: 0, host: '127.0.0.1', authenticator, tls: files.tls },
    {
      onConnect(id) {
        registry.attachConnection(sessionId, id);
        connectionIds.push(id);
      },
      onDisconnect(id) {
        registry.detachConnection(id);
        service.forgetConnection(id);
      },
      onTerminalView(id, ingress) {
        service.handle(id, ingress);
      },
    },
  );
  const runtime = {};
  const service = new TerminalViewService({
    identityStore: trust,
    sessions: registry,
    bindings,
    capture,
    directAdapter: () => adapter,
    runtimeFor: (id) => (id === sessionId ? runtime : undefined),
  });
  await adapter.start();
  const server = Reflect.get(adapter, 'server') as WebSocketServer;
  const clientIdentity = await unlockIdentity(await createIdentity());
  await trust.addAuthorizedKey(clientIdentity.publicKeyRaw, 'interactive-wss-peer');
  const ws = new WebSocket(`wss://127.0.0.1:${server.port}/ws`, {
    tls: { ca: files.ca },
  } as never);
  const frames: TerminalViewMessage[] = [];
  const waiters = new Map<string, (frame: TerminalViewMessage) => void>();
  let helloAcked = false;
  let helloId = '';
  ws.onmessage = async (event) => {
    const text = String(event.data);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const terminal = decodeTerminalViewFrame(text);
    if (terminal) {
      frames.push(terminal);
      if ('requestId' in terminal) {
        const waiter = waiters.get(terminal.requestId);
        if (waiter) {
          waiters.delete(terminal.requestId);
          waiter(terminal);
        }
      }
    }
    if (parsed['type'] === 'auth_challenge') {
      ws.send(
        serialize(
          createAuthResponse(
            clientIdentity.publicKeyRaw,
            await sign(clientIdentity.privateKey, fromBase64(String(parsed['challenge']))),
            clientIdentity.fingerprint,
          ),
        ),
      );
    } else if (parsed['type'] === 'auth_result' && parsed['success']) {
      const hello = createHello(randomUUID(), 'interactive-wss-client');
      helloId = hello.id;
      ws.send(serialize(hello));
    } else if (
      parsed['type'] === 'ack' &&
      (parsed['ack'] as { messageId?: string } | undefined)?.messageId === helloId
    ) {
      helloAcked = true;
    } else if (parsed['type'] === 'ping') {
      ws.send(serialize(createPong(String(parsed['id']))));
    }
  };
  await until(() => helloAcked && connectionIds.length === 1, 'interactive WSS peer ready');
  const connId = connectionIds[0] as string;
  const submit = async (request: Parameters<typeof encodeTerminalViewFrame>[0]) => {
    const reply = new Promise<TerminalViewMessage>((resolve) => {
      waiters.set(request.id, resolve);
    });
    ws.send(encodeTerminalViewFrame(request));
    return reply;
  };
  const makeInput = (viewId: string, bytes: Uint8Array): SessionTerminalInput => ({
    type: 'session_terminal_input',
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId,
    viewId,
    data: Buffer.from(bytes).toString('base64url'),
  });
  return {
    files,
    sessionId,
    binding,
    stdinPath,
    pty,
    trust,
    capture,
    adapter,
    service,
    ws,
    frames,
    connId,
    connection: () => adapter.getDirectConnection(connId),
    record: () =>
      (
        Reflect.get(service as TerminalViewService, 'records') as Map<
          object,
          {
            state: string;
            reason: string;
            until: number;
            slot: { busy: boolean };
            inputPending: number;
            inputFrameTokens: number;
            inputByteTokens: number;
            inputTokenAt: number;
          }
        >
      ).get(adapter.getDirectConnection(connId) as object),
    submit,
    makeInput,
    readStdin: () => (fs.existsSync(stdinPath) ? fs.readFileSync(stdinPath) : Buffer.alloc(0)),
    async close() {
      ws.close();
      service?.close();
      await adapter.stop();
      await pty.close(1000);
      await capture.closeAll();
      files.cleanup();
    },
  };
}

test('signed WSS session_terminal_input writes exact bytes with origin attach and bypasses read throttle and frame borrow', async () => {
  const f = await interactiveWssFixture();
  try {
    const bareEscapes: string[] = [];
    const removeEscape = f.pty.input.onBareEscape((origin) => bareEscapes.push(origin));
    try {
      const opened = await f.submit({
        type: 'session_terminal_open',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: f.sessionId,
        binding: f.binding,
      });
      assert(opened.type === 'session_terminal_opened');

      // Take a snapshot to arm the 500ms read throttle.
      const snap = await f.submit({
        type: 'session_terminal_read',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: f.sessionId,
        viewId: opened.viewId,
        afterRevision: null,
      });
      assert(snap.type === 'session_terminal_snapshot');
      await until(() => !f.record()?.slot.busy, 'snapshot native receipt settles');

      // Hold the single capture frame borrow so any snapshot read would be blocked.
      const borrowed = f.capture.contextFor(f.sessionId)?.borrow();
      assert(borrowed);
      expect(f.capture.contextFor(f.sessionId)?.borrow()).toBeNull();
      try {
        const chunks = [
          Buffer.from('hello 界é\u{10330}', 'utf8'),
          Buffer.from('\x1b', 'utf8'),
          Buffer.from('\x1b[A\r', 'utf8'),
        ];
        for (const chunk of chunks) {
          const result = await f.submit(f.makeInput(opened.viewId, chunk));
          expect(result).toMatchObject({
            type: 'session_terminal_input_result',
            viewId: opened.viewId,
            acceptedBytes: chunk.byteLength,
          });
        }
        const expected = Buffer.concat(chunks);
        await until(
          () => f.readStdin().byteLength >= expected.byteLength,
          'all interactive WSS bytes reach PTY',
        );
        expect(f.readStdin()).toEqual(expected);
        expect(bareEscapes).toEqual(['attach']);
        expect(f.pty.input.state).toBe('draft');
        expect(f.record()?.inputPending).toBe(0);
      } finally {
        borrowed.release();
      }
    } finally {
      removeEscape();
    }
  } finally {
    await f.close();
  }
});

test('session_terminal_input enforces 32-frame, 4096-byte and 4-pending burst limits without retiring view', async () => {
  const f = await interactiveWssFixture();
  try {
    const opened = await f.submit({
      type: 'session_terminal_open',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      binding: f.binding,
    });
    assert(opened.type === 'session_terminal_opened');

    // 1. Concurrency cap: > 4 in-flight PTY writes refuses busy without leaking inputPending or tokens.
    let releaseQueue: (() => void) | undefined;
    const blocker = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const prevChain = Reflect.get(f.pty, 'writeChain') as Promise<void>;
    Reflect.set(
      f.pty,
      'writeChain',
      prevChain.then(() => blocker),
    );
    const queuedIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const req = f.makeInput(opened.viewId, Buffer.from('x'));
      queuedIds.push(req.id);
      f.ws.send(encodeTerminalViewFrame(req));
    }
    await until(() => f.record()?.inputPending === 4, 'four concurrent input writes queued');
    const tokensBeforeOverflow = f.record()?.inputFrameTokens;
    assert(tokensBeforeOverflow !== undefined);
    const overflow = await f.submit(f.makeInput(opened.viewId, Buffer.from('y')));
    expect(overflow).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_input',
      code: 'busy',
    });
    expect(f.record()?.inputPending).toBe(4);
    expect(f.record()?.state).toBe('open');
    expect(f.record()?.inputFrameTokens).toBeGreaterThanOrEqual(tokensBeforeOverflow);
    releaseQueue?.();
    await until(
      () =>
        queuedIds.every((id) =>
          f.frames.some(
            (frame) => frame.type === 'session_terminal_input_result' && frame.requestId === id,
          ),
        ),
      'all four queued writes settled',
    );
    await until(() => f.record()?.inputPending === 0, 'inputPending returns to zero');

    // 2. Frame token cap: burst frames faster than 30/sec refill -> refuses busy while keeping view open.
    const rec = f.record();
    assert(rec);
    rec.inputFrameTokens = 32;
    rec.inputByteTokens = 4096;
    rec.inputTokenAt = performance.now();
    let frameAccepted = 0;
    let frameRefused: TerminalViewMessage | undefined;
    for (let i = 0; i < 64 && !frameRefused; i++) {
      const reply = await f.submit(f.makeInput(opened.viewId, Buffer.from('a')));
      if (reply.type === 'session_terminal_input_result') frameAccepted += 1;
      else frameRefused = reply;
    }
    expect(frameAccepted).toBeGreaterThanOrEqual(32);
    expect(frameRefused).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_input',
      code: 'busy',
    });
    expect(rec.inputFrameTokens).toBeLessThan(1);
    expect(rec.state).toBe('open');
    await until(() => rec.inputPending === 0, 'frame burst inputPending settles');

    // 3. Byte token cap: burst 256-byte frames faster than 4096 bytes/sec -> refuses busy while keeping view open.
    rec.inputFrameTokens = 32;
    rec.inputByteTokens = 4096;
    rec.inputTokenAt = performance.now();
    const maxChunk = Buffer.alloc(256, 0x62);
    let byteAccepted = 0;
    let byteRefused: TerminalViewMessage | undefined;
    for (let i = 0; i < 24 && !byteRefused; i++) {
      const reply = await f.submit(f.makeInput(opened.viewId, maxChunk));
      if (reply.type === 'session_terminal_input_result') {
        expect(reply.acceptedBytes).toBe(256);
        byteAccepted += 1;
      } else {
        byteRefused = reply;
      }
    }
    expect(byteAccepted).toBeGreaterThanOrEqual(16);
    expect(byteRefused).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_input',
      code: 'busy',
    });
    expect(rec.inputByteTokens).toBeLessThan(256);
    expect(rec.state).toBe('open');
    await until(() => rec.inputPending === 0, 'byte burst inputPending settles');
  } finally {
    await f.close();
  }
});

test('session_terminal_input refuses no-view, unknown viewId, malformed, closed, expired, binding_changed and suspended with 0 PTY bytes', async () => {
  const f = await fixture();
  const peer = await f.client();
  const makeInput = (viewId: string, data = Buffer.from('x').toString('base64url')) => ({
    type: 'session_terminal_input' as const,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: f.sessionId,
    viewId,
    data,
  });

  // 1. Authorized peer with no open view: refuses unavailable, does not auto-admit.
  const noView = await peer.submit(makeInput('AAAAAAAAAAAAAAAAAAAAAA'));
  expect(noView).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'unavailable',
  });
  expect(records(f).size).toBe(0);
  expect(views(f)).toHaveLength(0);

  // Open a real view.
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const rec = records(f).get(peer.connection() as object) as {
    state: string;
    reason: string;
    until: number;
    inputPending: number;
    inputFrameTokens: number;
    slot: { busy: boolean };
  };
  await until(() => !rec.slot.busy, 'Open receipt settles');

  // 2. Unknown viewId refuses unavailable and leaves view open.
  const wrongView = await peer.submit(makeInput(randomBytes(16).toString('base64url')));
  expect(wrongView).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'unavailable',
  });
  expect(rec.state).toBe('open');
  expect(rec.inputPending).toBe(0);

  // 3. Malformed payload (NUL byte) refuses malformed without decrementing tokens or leaking inputPending.
  const tokensBeforeMalformed = rec.inputFrameTokens;
  const malformedId = randomUUID();
  peer.ws.send(
    JSON.stringify({
      type: 'session_terminal_input',
      id: malformedId,
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      viewId: opened.viewId,
      data: 'YQBi',
    }),
  );
  await until(
    () =>
      peer.frames.some(
        (frame) => frame.type === 'session_terminal_refused' && frame.requestId === malformedId,
      ),
    'malformed input refused',
  );
  expect(
    peer.frames.find((frame) => 'requestId' in frame && frame.requestId === malformedId),
  ).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'malformed',
  });
  expect(rec.inputFrameTokens).toBe(tokensBeforeMalformed);
  expect(rec.inputPending).toBe(0);

  // 4. Expired receipt state maps explicitly to expired.
  rec.state = 'receipt';
  rec.reason = 'expired';
  const expiredReceipt = await peer.submit(makeInput(opened.viewId));
  expect(expiredReceipt).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'expired',
  });
  expect(rec.inputPending).toBe(0);

  // 5. Open view past deadline transitions to expired receipt and refuses expired.
  rec.state = 'open';
  rec.until = performance.now() - 1;
  const expiredOpen = await peer.submit(makeInput(opened.viewId));
  expect(expiredOpen).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'expired',
  });
  expect(rec.state).toBe('receipt');
  expect(rec.reason).toBe('expired');
  expect(rec.inputPending).toBe(0);

  // 6. Closed view maps to unavailable.
  const reopened = await peer.submit(peer.open());
  assert(reopened.type === 'session_terminal_opened');
  await until(() => !rec.slot.busy, 'reopen settles');
  const closed = await peer.submit(peer.finish(reopened.viewId));
  assert(closed.type === 'session_terminal_closed');
  await until(() => !rec.slot.busy, 'close settles');
  const afterClose = await peer.submit(makeInput(reopened.viewId));
  expect(afterClose).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'unavailable',
  });
  expect(rec.inputPending).toBe(0);

  // 7. binding_changed refuses binding_changed.
  const reopened2 = await peer.submit(peer.open());
  assert(reopened2.type === 'session_terminal_opened');
  await until(() => !rec.slot.busy, 'reopen2 settles');
  f.rotateBinding();
  const afterBinding = await peer.submit(makeInput(reopened2.viewId));
  expect(afterBinding).toMatchObject({
    type: 'session_terminal_refused',
    operation: 'session_terminal_input',
    code: 'binding_changed',
  });
  expect(rec.inputPending).toBe(0);
  await until(
    () => records(f).size === 0 && views(f).length === 0,
    'binding_changed record and view reservation retired before fresh open',
  );

  // 8. Suspended capture context retires view silently on direct and writes 0 bytes.
  const reopened3 = await peer.submit(peer.open());
  assert(reopened3.type === 'session_terminal_opened');
  const rec3 = records(f).get(peer.connection() as object) as {
    inputPending: number;
    slot: { busy: boolean };
  };
  await until(() => !rec3.slot.busy, 'reopen3 settles');
  f.pty.resize({ cols: 240, rows: 80 });
  await until(() => f.capture.contextFor(f.sessionId) === null, 'capture suspended');
  const suspendedReq = makeInput(reopened3.viewId);
  peer.ws.send(encodeTerminalViewFrame(suspendedReq));
  const ping = createPing();
  peer.ws.send(serialize(ping));
  await until(
    () => peer.received.some((m) => m.type === 'pong' && m['pingId'] === ping.id),
    'ping after suspended input',
  );
  expect(
    peer.frames.some((frame) => 'requestId' in frame && frame.requestId === suspendedReq.id),
  ).toBe(false);
  expect(records(f).size).toBe(0);
  expect(rec3.inputPending).toBe(0);
});

test('revoked grant between enqueue and PTY write writes 0 bytes, stays silent on direct, and refuses unavailable on Relay child', async () => {
  // Part A: Direct WSS peer stays silent when grant is revoked before commit runs.
  const f = await fixture();
  const peer = await f.client();
  const opened = await peer.submit(peer.open());
  assert(opened.type === 'session_terminal_opened');
  const directRec = records(f).get(peer.connection() as object) as {
    inputPending: number;
    slot: { busy: boolean };
  };
  await until(() => !directRec.slot.busy, 'direct Open settles');

  let releaseDirectQueue: (() => void) | undefined;
  const directBlocker = new Promise<void>((resolve) => {
    releaseDirectQueue = resolve;
  });
  const directPrev = Reflect.get(f.pty, 'writeChain') as Promise<void>;
  Reflect.set(
    f.pty,
    'writeChain',
    directPrev.then(() => directBlocker),
  );
  const directInputId = randomUUID();
  peer.ws.send(
    encodeTerminalViewFrame({
      type: 'session_terminal_input',
      id: directInputId,
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
      viewId: opened.viewId,
      data: Buffer.from('secret').toString('base64url'),
    }),
  );
  await until(() => directRec.inputPending === 1, 'direct input enqueued before revocation');
  await f.trust.removeAuthorizedKey(peer.identity.fingerprint);
  releaseDirectQueue?.();
  await until(() => directRec.inputPending === 0, 'direct inputPending released after revocation');
  await Bun.sleep(40);
  expect(
    peer.frames.some((frame) => 'requestId' in frame && frame.requestId === directInputId),
  ).toBe(false);

  // Part B: Relay child receives unavailable when grant is revoked before commit runs.
  const device = await createIdentity();
  await f.trust.addAuthorizedKey(device.publicKey, 'relay-revoke-input');
  await new RelayDeviceStore(f.files.home, f.trust).add(device.publicKey, 'relay-revoke-input');
  const relayAuthority = new SecurePushStore(f.files.home, f.trust);
  const authority = relayAuthority.captureAuthority(device.publicKey);
  assert(authority);

  const token = randomBytes(32).toString('hex');
  const port = await findTestPort();
  let relayConnectionId: string | undefined;
  let relayService: TerminalViewService | undefined;
  const relayAdapter = new WebSocketAdapter(
    { port, host: '127.0.0.1', capabilityToken: token },
    {
      onConnect(id) {
        relayConnectionId = id;
        f.registry.attachConnection(f.sessionId, id);
      },
      onDisconnect(id) {
        f.registry.detachConnection(id);
        relayService?.forgetConnection(id);
      },
      onTerminalView(id, ingress) {
        relayService?.handle(id, ingress);
      },
    },
  );
  const stableRuntime = {};
  relayService = new TerminalViewService({
    identityStore: f.trust,
    relayAuthority,
    sessions: f.registry,
    bindings: f.bindings,
    capture: f.capture,
    directAdapter: () => relayAdapter,
    runtimeFor: (id) => (id === f.sessionId ? stableRuntime : undefined),
  });
  await relayAdapter.start();
  const descriptor = Buffer.from(JSON.stringify(authority)).toString('base64url');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-remi-relay-chat': descriptor, [CAPABILITY_HEADER]: token },
  } as never);
  const relayFrames: TerminalViewMessage[] = [];
  ws.onmessage = (event) => {
    const decoded = decodeTerminalViewFrame(String(event.data));
    if (decoded) relayFrames.push(decoded);
  };
  try {
    await until(() => ws.readyState === WebSocket.OPEN, 'relay revoke test socket open');
    ws.send(serialize(createHello(randomUUID(), 'relay-revoke-peer')));
    await until(() => relayConnectionId !== undefined, 'relay revoke test peer attached');
    const relayOpenId = randomUUID();
    ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: relayOpenId,
        timestamp: new Date().toISOString(),
        sessionId: f.sessionId,
        binding: f.binding(),
      }),
    );
    await until(
      () =>
        relayFrames.some(
          (frame) => frame.type === 'session_terminal_opened' && frame.requestId === relayOpenId,
        ),
      'relay revoke test opened',
    );
    const relayOpened = relayFrames.find(
      (frame) => frame.type === 'session_terminal_opened' && frame.requestId === relayOpenId,
    );
    assert(relayOpened?.type === 'session_terminal_opened');
    const relayConn = relayAdapter.getDirectConnection(relayConnectionId as string);
    assert(relayConn);
    const relayRec = (
      Reflect.get(relayService, 'records') as Map<object, { inputPending: number }>
    ).get(relayConn);
    assert(relayRec);

    let releaseRelayQueue: (() => void) | undefined;
    const relayBlocker = new Promise<void>((resolve) => {
      releaseRelayQueue = resolve;
    });
    const relayPrev = Reflect.get(f.pty, 'writeChain') as Promise<void>;
    Reflect.set(
      f.pty,
      'writeChain',
      relayPrev.then(() => relayBlocker),
    );
    const relayInputId = randomUUID();
    ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_input',
        id: relayInputId,
        timestamp: new Date().toISOString(),
        sessionId: f.sessionId,
        viewId: relayOpened.viewId,
        data: Buffer.from('secret').toString('base64url'),
      }),
    );
    await until(() => relayRec.inputPending === 1, 'relay input enqueued before revocation');
    await f.trust.removeAuthorizedKey(device.fingerprint);
    releaseRelayQueue?.();
    await until(
      () =>
        relayFrames.some(
          (frame) => frame.type === 'session_terminal_refused' && frame.requestId === relayInputId,
        ),
      'relay child receives unavailable refusal after revocation',
    );
    expect(
      relayFrames.find((frame) => 'requestId' in frame && frame.requestId === relayInputId),
    ).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_input',
      code: 'unavailable',
    });
    await until(() => relayRec.inputPending === 0, 'relay inputPending released');
  } finally {
    ws.close();
    relayService.close();
    await relayAdapter.stop();
  }
});
