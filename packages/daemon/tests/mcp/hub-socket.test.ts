/**
 * M1: the hub's private socket fails one request whose result is too large for a frame, and keeps
 * the connection (a real `HubSocketServer` on a real Unix socket, with the real owner client).
 */

import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FRAME_LIMIT_BYTES } from '../../src/mcp/frames.ts';
import { connectHub } from '../../src/mcp/hub-client.ts';
import { HubSocketServer } from '../../src/mcp/hub-socket.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test('a result too large for one frame fails that request alone; the connection stays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-sock-'));
  const socketPath = path.join(dir, 's.sock');
  const server = new HubSocketServer(socketPath, {
    credentialSecret: () => null,
    claimShim: () => false,
    releaseShim: () => {},
    ownerKey: () => 'owner-key',
    handle: async (_client, op) =>
      op === 'big' ? { text: 'x'.repeat(FRAME_LIMIT_BYTES) } : { small: true },
    log: () => {},
  });
  await server.start();
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = await connectHub(socketPath, 'owner', 'owner-key');
  cleanups.push(() => client.close());
  expect(await client.request('big', {}, 5_000)).toEqual({
    ok: false,
    error: 'the result is too large',
  });
  expect(client.closed).toBe(false);
  expect(await client.request('small', {}, 5_000)).toEqual({ ok: true, result: { small: true } });
});
