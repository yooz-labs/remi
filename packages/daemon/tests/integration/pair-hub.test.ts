/**
 * Pairing end to end (#1275, ADR 0037), with no stand-ins: a real hub from source with
 * authentication on, the `remi pair` flow over the hub's own identity store, and a real WebSocket
 * client that reads the link, checks the machine's key, answers the challenge with the code, waits
 * while the person decides, and then lists sessions.
 */
import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAuthResponse,
  createHello,
  createIdentity,
  createSessionListRequest,
  decodePairingLink,
  deserialize,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import type { AuthResultMessage, ProtocolMessage } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { pairFlow } from '../../src/cli/cmd-pair.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const CLI = path.resolve(import.meta.dir, '../../src/cli.ts');
const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const proc of procs.splice(0)) {
    proc.kill('SIGTERM');
    await proc.exited;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function wait(check: () => boolean, what: string, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/**
 * The hub is bound to loopback and the phone dials it there. `hosts` is what the code carries: none
 * means the host is 127.0.0.1, which a v2 code refuses, so the default falls back to v1 (#1794; that
 * fallback is reachable only through pairFlow, since `remi pair` itself refuses a loopback bind).
 */
async function pairThroughHub(hosts?: readonly string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-pair-hub-'));
  dirs.push(dir);
  const remiHome = path.join(dir, '.remi');
  const port = await reserveRange(1);
  const hub = Bun.spawn(
    [
      process.execPath,
      CLI,
      'serve',
      '--port',
      String(port),
      '--no-mdns',
      '--no-relay',
      '--no-telegram',
    ],
    {
      env: {
        ...NO_AGENT_STATE,
        HOME: dir,
        REMI_HOME: remiHome,
        PATH: '/usr/bin:/bin',
        NODE_ENV: 'test',
      },
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  procs.push(hub);
  await wait(
    // Ready once it says how it is bound: the status file can be written before that (#1281 review).
    () => {
      if (hub.exitCode !== null) return true;
      const file = path.join(remiHome, 'daemon-status.json');
      if (!fs.existsSync(file)) return false;
      try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')).bind !== undefined;
      } catch {
        return false;
      }
    },
    'the hub',
  );
  expect(hub.exitCode).toBeNull();
  // What `remi pair` reads to decide whether a phone could reach this hub.
  const status = JSON.parse(fs.readFileSync(path.join(remiHome, 'daemon-status.json'), 'utf-8'));
  expect(status).toMatchObject({ mode: 'hub', bind: '127.0.0.1', auth: true });

  // The terminal side: `remi pair` over the hub's own store.
  const store = new IdentityStore(remiHome);
  const machine = store.load();
  if (!machine) throw new Error('the hub made no identity');
  const out: string[] = [];
  let decided = false;
  // The phone, made before the code is shown; the person types its fingerprint's start to approve.
  const phoneIdentity = await createIdentity();
  const flow = pairFlow({
    store,
    machineKey: machine.publicKey,
    machineFingerprint: machine.fingerprint,
    name: 'integration-mac',
    host: '127.0.0.1',
    port,
    write: (text) => out.push(text),
    ask: async () => {
      decided = true;
      return phoneIdentity.fingerprint.slice(0, 4);
    },
    pollMs: 50,
    ...(hosts !== undefined && { hosts }),
  });
  await wait(() => out.join('').includes('remi://pair#'), 'the link');
  const line =
    out
      .join('')
      .split('\n')
      .find((l) => l.includes('remi://pair#')) ?? '';
  const decoded = decodePairingLink(line.slice(line.indexOf('remi://pair#')).trim());
  if (!decoded.ok) throw new Error(`the link was refused: ${decoded.error}`);
  if (hosts === undefined) {
    if (decoded.code.v !== 1)
      throw new Error(`expected the v1 fallback pairing link, found v${decoded.code.v}`);
    expect(out.join('')).toContain(
      'Using a version 1 pairing code: an address cannot go in a version 2 pairing code.',
    );
  } else {
    if (decoded.code.v !== 2)
      throw new Error(`expected the default v2 pairing link, found v${decoded.code.v}`);
    expect(decoded.code.hosts).toEqual([...hosts]);
    expect(out.join('')).not.toContain('Using a version 1');
  }

  // The phone.
  const phone = await unlockIdentity(phoneIdentity);
  const dial = decoded.code.v === 1 ? decoded.code.host : '127.0.0.1';
  const ws = new WebSocket(`ws://${dial}:${decoded.code.port}/ws`);
  sockets.push(ws);
  const messages: ProtocolMessage[] = [];
  let keyMatched: boolean | null = null;
  ws.addEventListener('message', async (event) => {
    const message = deserialize(String(event.data));
    if (!message) return;
    messages.push(message);
    if (message.type === 'auth_challenge') {
      keyMatched = message.serverPublicKey === decoded.code.key;
      if (!keyMatched) return;
      ws.send(
        serialize(
          createAuthResponse(
            phone.publicKeyRaw,
            await sign(phone.privateKey, fromBase64(message.challenge)),
            phone.fingerprint,
            undefined,
            { nonce: decoded.code.nonce, label: 'Integration phone' },
          ),
        ),
      );
    }
    if (message.type === 'auth_result' && message.success) {
      ws.send(serialize(createHello('pair-test', '1.0.0')));
    }
    if (message.type === 'hello_ack') ws.send(serialize(createSessionListRequest(false)));
  });

  await wait(
    () => messages.some((m) => m.type === 'session_list_response'),
    'the session list',
    30000,
  );
  expect(keyMatched as boolean | null).toBe(true);
  expect(decided).toBe(true);
  expect(await flow).toBe(0);
  const result = messages.find((m): m is AuthResultMessage => m.type === 'auth_result');
  expect(result?.success).toBe(true);
  expect(messages.some((m) => m.type === 'hello_ack')).toBe(true);
  expect(new IdentityStore(remiHome).listAuthorizedKeys().map((k) => k.label)).toContain(
    'Integration phone',
  );
}

test('scan, claim, approve at the terminal, then hello_ack: the default falls back to v1 for a loopback host', async () => {
  await pairThroughHub();
}, 60000);

test('the same pairing over a default v2 code against the real hub (#1794)', async () => {
  await pairThroughHub(['192.0.2.10']);
}, 60000);
