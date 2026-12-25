/**
 * A peer that never answers a Close frame, as the relay Worker does not (#1273). Since Bun 1.4.4 the
 * client's `close` event waits for that answer for 20 s and more, and the hub acted on the event: a
 * hub that gave up its Worker control reconnected that much later.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { type Server, type Socket, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { relayV2 } from '@remi/shared';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { ChildProxy } from '../../src/remote/child-proxy.ts';
import { closeUnanswered } from '../../src/remote/unanswered-close.ts';
import { WorkerControl } from '../../src/remote/worker-control.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { resumedHub } from './hub-relay-fixture.ts';

const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
});

/** Upgrades, then reads and never writes: `received` holds the bytes after the upgrade. */
async function silentPeer(): Promise<{
  url: string;
  received: () => Buffer;
  ended: () => boolean;
}> {
  let received = Buffer.alloc(0);
  let ended = false;
  const server = createServer((socket) => {
    sockets.push(socket);
    let upgraded = false;
    socket.on('error', () => {});
    socket.on('close', () => {
      ended = true;
    });
    socket.on('data', (chunk) => {
      if (upgraded) {
        received = Buffer.concat([received, chunk]);
        return;
      }
      upgraded = true;
      const key = /sec-websocket-key: *(\S+)/i.exec(chunk.toString('latin1'))?.[1] ?? '';
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('peer has no port');
  return { url: `ws://127.0.0.1:${address.port}/`, received: () => received, ended: () => ended };
}

async function open(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((opened, refused) => {
    ws.onopen = () => opened();
    ws.onerror = () => refused(new Error('upgrade refused'));
  });
  return ws;
}

async function until(done: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test('a control that gives up reports it at once, though the Worker never answers the Close', async () => {
  const peer = await silentPeer();
  const pair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const signer = await relayV2.signerFromKey(
    pair.privateKey,
    new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
  );
  let closed = 0;
  const control = new WorkerControl(
    peer.url,
    signer,
    new Uint8Array(32),
    () => {},
    () => {},
    () => {
      closed++;
    },
  );
  const starting = control.start().catch((error: Error) => error.message);
  await until(() => sockets.length === 1, 'the upgrade');
  await Bun.sleep(50);
  control.stop();
  await until(() => closed > 0, 'the control to report its end');
  expect(closed).toBe(1);
  expect(await starting).toBe('RELAY_CONTROL_UNAVAILABLE');
  await until(peer.ended, 'the connection to end');
});

test('a close with a linger delivers the last frame and the Close, then ends the connection', async () => {
  const peer = await silentPeer();
  const ws = await open(peer.url);
  const events: number[] = [];
  ws.onclose = (event) => events.push(event.code);
  ws.send(new Uint8Array(25));
  closeUnanswered(ws, 4400, 'closed', 200);
  await until(() => events.length > 0, 'the close event');
  // One masked binary frame of 25 bytes, then one masked Close with the code and the reason.
  await until(() => peer.received().length === 2 + 4 + 25 + 2 + 4 + 2 + 6, 'both frames');
  expect(peer.received()[0]).toBe(0x82);
  expect(peer.received()[31]).toBe(0x88);
  await until(peer.ended, 'the connection to end');
  expect(events).toHaveLength(1);
});

/** One child registered under a peer that upgrades and never speaks. */
async function silentChild() {
  const peer = await silentPeer();
  const dir = mkdtempSync(join(tmpdir(), 'remi-silent-child-'));
  chmodSync(dir, 0o700);
  loadOrCreateCapabilityToken(join(dir, 'capability.key'));
  const registry = new SessionRegistryFile(join(dir, 'live'));
  registry.register({
    sessionId: 'silent-child',
    pid: process.pid,
    wsPort: Number(new URL(peer.url).port),
    hookPort: 1,
    projectPath: dir,
    name: 'silent',
    startedAt: '2026-01-01T00:00:00Z',
  });
  const failures: string[] = [];
  const proxy = new ChildProxy(
    registry,
    'owned-device',
    () => {},
    (id) => failures.push(id),
    () => true,
    undefined,
    () => {},
    dir,
  );
  const cleanup = () => {
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { peer, proxy, failures, cleanup };
}

test('a child that never answers is dropped with its deadline, not when its Close times out', async () => {
  const child = await silentChild();
  try {
    // The list gives up after its own 5 s, the connection to the child after 10 s.
    await expect(child.proxy.list('silent-child', false)).rejects.toThrow('CHILD_LIST_UNCERTAIN');
    expect(child.failures).toEqual([]);
    await until(() => child.failures.length > 0, 'the child to be dropped', 8000);
    expect(child.failures).toEqual(['silent-child']);
    await until(child.peer.ended, 'the connection to end');
  } finally {
    child.cleanup();
  }
}, 20_000);

test('closing the proxy ends the connection of a child that does not answer', async () => {
  const child = await silentChild();
  try {
    const listing = child.proxy.list('silent-child', false).catch((error: Error) => error.message);
    await until(() => child.peer.received().length > 0, 'the hello to reach the child');
    child.proxy.close();
    await until(child.peer.ended, 'the connection to end');
    expect(await listing).toBe('CHILD_UNAVAILABLE');
    expect(child.failures).toEqual([]);
  } finally {
    child.cleanup();
  }
}, 20_000);

/**
 * Sits between the hub and the real Worker and passes everything on, until `closePipes` sends the
 * hub a Close on its pipe as the far side would and then keeps the connection open in silence, as
 * workerd does for 10 s after a close from its alarm.
 */
function tapPipes(workerUrl: string) {
  const backendPort = Number(new URL(workerUrl).port);
  const pipes: Socket[] = [];
  let silent = false;
  const server = createServer({ allowHalfOpen: true }, (hub) => {
    const backend = connect({ port: backendPort, host: '127.0.0.1', allowHalfOpen: true });
    sockets.push(hub, backend);
    const pass = (from: Socket, to: Socket) => {
      from.on('error', () => {});
      from.on('data', (chunk) => {
        if (from === hub && chunk.toString('latin1').startsWith('GET /v2/pipe/')) pipes.push(hub);
        if (!silent) to.write(chunk);
      });
      from.on('end', () => {
        if (!silent) to.end();
      });
    };
    pass(hub, backend);
    pass(backend, hub);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('tap has no port');
  return {
    url: `ws://127.0.0.1:${address.port}`,
    closePipes() {
      silent = true;
      for (const pipe of pipes)
        pipe.write(Buffer.concat([Buffer.from([0x88, 8, 0x11, 0x30]), Buffer.from('closed')]));
    },
  };
}

for (const first of ['the hub', 'the far side'] as const) {
  test(`a hub ends a pipe whose far side does not finish the close (${first} closes first)`, async () => {
    let tap: ReturnType<typeof tapPipes> | undefined;
    const running = await resumedHub(
      {},
      {
        between: (workerUrl) => {
          tap = tapPipes(workerUrl);
          return tap.url;
        },
      },
    );
    try {
      const peers = (running.relay as unknown as { peers: Map<string, { ws: WebSocket }> }).peers;
      const [entry] = [...peers];
      if (!entry) throw new Error('the hub has no pipe');
      const [id, { ws }] = entry;
      if (first === 'the far side') {
        tap?.closePipes();
        await until(() => ws.readyState >= WebSocket.CLOSING, 'the far side close to arrive');
      }
      const started = performance.now();
      // False on Bun 1.4.2 when the far side closed first: its event came at once there.
      running.relay.closeConnection(id);
      const deadline = started + 10_000;
      while (ws.readyState !== WebSocket.CLOSED && performance.now() < deadline)
        await Bun.sleep(20);
      // At most the 2 s grace after the BYE and the 1 s linger; Bun alone waits 20 s.
      expect(ws.readyState).toBe(WebSocket.CLOSED);
      const closes = running.logs.filter((line) => line.startsWith('Relay pipe closed by '));
      expect(closes).toEqual([
        first === 'the hub'
          ? 'Relay pipe closed by the hub (1000)'
          : 'Relay pipe closed by the far side (4400)',
      ]);
    } finally {
      await running.cleanup();
    }
  }, 30_000);
}
