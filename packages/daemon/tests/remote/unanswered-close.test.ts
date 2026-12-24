/**
 * A peer that never answers a Close frame, as the relay Worker does not (#1273). Since Bun 1.4.4 the
 * client's `close` event waits for that answer for 20 s and more, and the hub acted on the event: a
 * hub that gave up its Worker control reconnected that much later.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { type Server, type Socket, createServer } from 'node:net';
import { relayV2 } from '@remi/shared';
import { closeUnanswered } from '../../src/remote/unanswered-close.ts';
import { WorkerControl } from '../../src/remote/worker-control.ts';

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

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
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
