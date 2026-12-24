import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  type UnlockedIdentity,
  createAuthResponse,
  createConfigReadRequest,
  createHello,
  createIdentity,
  deserialize,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { buildHeadlessSystemdUnit } from '../../src/cli/service-templates.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const cli = join(import.meta.dir, '../../src/cli.ts');
const assets = join(import.meta.dir, '../../../../deploy/aws-hub');
let home: string;
let remiHome: string;
const hubs: ReturnType<typeof Bun.spawn>[] = [];
const sockets: WebSocket[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'remi-headless-hub-'));
  remiHome = join(home, '.remi');
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const hub of hubs.splice(0)) {
    if (hub.exitCode === null) hub.kill();
    const deadline = setTimeout(() => hub.kill('SIGKILL'), 2000);
    try {
      await hub.exited;
    } finally {
      clearTimeout(deadline);
    }
  }
  rmSync(home, { recursive: true, force: true });
});

function spawnCli(...args: string[]) {
  return Bun.spawn([process.execPath, cli, ...args], {
    cwd: home,
    env: {
      ...NO_AGENT_STATE,
      HOME: home,
      REMI_HOME: remiHome,
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/sh',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function runCli(...args: string[]) {
  const proc = spawnCli(...args);
  hubs.push(proc);
  const deadline = setTimeout(() => proc.kill('SIGKILL'), 5000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

async function waitFor(condition: () => boolean, label: string) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

function connect(port: number, identity: UnlockedIdentity) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(socket);
  const messages: ProtocolMessage[] = [];
  socket.addEventListener('message', async ({ data }) => {
    const message = deserialize(String(data));
    if (!message) return;
    messages.push(message);
    if (message.type === 'auth_challenge') {
      const signature = await sign(identity.privateKey, fromBase64(message.challenge));
      socket.send(
        serialize(createAuthResponse(identity.publicKeyRaw, signature, identity.fingerprint)),
      );
    }
    if (message.type === 'auth_result' && message.success) {
      socket.send(serialize(createHello('headless-test', '1.0.0')));
    }
  });
  return { socket, messages };
}

test('headless hub serves minimal liveness and admits only authorized devices without desktop routes', async () => {
  const port = await reserveRange(1);
  const device = await createIdentity();
  const publicKeyPath = join(home, 'work-device.json');
  await Bun.write(publicKeyPath, JSON.stringify({ publicKey: device.publicKey }));
  const approved = await runCli('authorize', publicKeyPath, '--label', 'Work device');
  expect(approved.code).toBe(0);
  // Exercise a device that would qualify for desktop settings on a regular hub.
  const settings = await runCli('keys', 'grant', device.fingerprint, 'settings');
  expect(settings.code).toBe(0);

  const hub = spawnCli('serve', '--headless', '--port', String(port));
  hubs.push(hub);
  const stdout = new Response(hub.stdout).text();
  const stderr = new Response(hub.stderr).text();
  await waitFor(
    () => existsSync(join(remiHome, 'daemon-status.json')) || hub.exitCode !== null,
    'headless hub status',
  );
  if (hub.exitCode !== null) throw new Error(await stderr);

  const url = `http://127.0.0.1:${port}/healthz`;
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(url, { method });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(method === 'GET' ? '{"ok":true}' : '');
  }
  const post = await fetch(url, { method: 'POST' });
  expect(post.status).toBe(405);
  expect(post.headers.get('allow')).toBe('GET, HEAD');
  expect(post.headers.get('x-content-type-options')).toBe('nosniff');
  expect((await fetch(url, { headers: { Origin: 'https://hostile.example' } })).status).toBe(403);

  const unknown = connect(port, await unlockIdentity(await createIdentity()));
  await waitFor(() => unknown.socket.readyState === WebSocket.CLOSED, 'unknown device refusal');
  expect(unknown.messages.find((message) => message.type === 'auth_result')).toMatchObject({
    success: false,
    error: 'UNKNOWN_KEY',
  });
  expect(unknown.messages.some((message) => message.type === 'hello_ack')).toBe(false);

  const allowed = connect(port, await unlockIdentity(device));
  await waitFor(
    () => allowed.messages.some((message) => message.type === 'hello_ack'),
    'device hello',
  );
  expect(allowed.messages.find((message) => message.type === 'auth_result')).toMatchObject({
    success: true,
  });
  const ack = allowed.messages.find((message) => message.type === 'hello_ack');
  expect(ack?.protocolVersion).toBe(1);
  expect(ack?.capabilities).toContain('profile_status');
  expect(ack?.capabilities).not.toContain('config');
  expect(ack?.capabilities).not.toContain('keep_awake_status');

  allowed.socket.send(serialize(createConfigReadRequest()));
  await waitFor(
    () => allowed.messages.some((message) => message.type === 'config_read_response'),
    'desktop settings refusal',
  );
  expect(allowed.messages.find((message) => message.type === 'config_read_response')).toMatchObject(
    {
      ok: false,
      error: { code: 'CONFIG_UNSUPPORTED' },
    },
  );

  const challenge = allowed.messages.find((message) => message.type === 'auth_challenge');
  expect(challenge?.serverFingerprint).toMatch(/^[a-f0-9]{16}$/);
  allowed.socket.close();
  hub.kill();
  await hub.exited;
  const logs = await stdout;
  expect(logs).toContain('[mDNS] Not advertising: --no-mdns was passed.');
  expect(logs).toContain(
    `Remi headless hub ready at ws://127.0.0.1:${port}/ws (relay off, machine fingerprint ${challenge?.serverFingerprint}).`,
  );
  expect(logs).toContain("remi authorize <fingerprint> --label '<name>'");
}, 15000);

test('headless non-loopback hubs reject explicit or configured disabled auth', async () => {
  const flags = await runCli('serve', '--headless', '--bind', '0.0.0.0', '--no-auth');
  expect(flags.code).toBe(2);
  expect(flags.stderr).toContain('Headless non-loopback hubs require Ed25519 authentication');
  await Bun.write(
    join(remiHome, 'config.toml'),
    '[daemon]\nbind = "0.0.0.0"\n[auth]\nenabled = false\n',
  );
  const config = await runCli('serve', '--headless');
  expect(config.code).toBe(2);
  expect(config.stderr).toContain('Headless non-loopback hubs require Ed25519 authentication');
  expect(existsSync(join(remiHome, 'daemon-status.json'))).toBe(false);
});

test.each([
  ['ls', '--headless'],
  ['--daemon', '--headless'],
])('rejects headless outside serve (%s %s)', async (command, flag) => {
  const result = await runCli(command, flag);
  expect(result.code).toBe(1);
  expect(result.stderr.trim()).toBe('Error: --headless is only valid with remi serve.');
});

test('checked-in systemd unit matches the hardened generator', async () => {
  expect(await Bun.file(join(assets, 'remi-hub.service')).text()).toBe(buildHeadlessSystemdUnit());
});

test('container recipe uses only the daemon and shared code and starts an authenticated non-root hub', async () => {
  const dockerfile = await Bun.file(join(assets, 'Dockerfile')).text();
  expect(dockerfile).toContain('FROM oven/bun:1.4.2 AS builder');
  expect(dockerfile).toContain('bun install --frozen-lockfile --ignore-scripts');
  expect(dockerfile).toContain('packages/daemon/src/entry.ts');
  expect(dockerfile).toContain('FROM debian:bookworm-slim');
  expect(dockerfile).toMatch(/^USER remi$/m);
  expect(dockerfile).toContain('REMI_HOME=/var/lib/remi/.remi');
  expect(dockerfile).toMatch(/^HEALTHCHECK.*\n.*127\.0\.0\.1:.*\/healthz/m);
  expect(dockerfile).toContain('ENTRYPOINT ["remi"]');
  expect(dockerfile).toContain('CMD ["serve", "--headless"]');
  expect(dockerfile).not.toContain('--no-auth');
  expect(dockerfile).not.toMatch(/packages\/(?:native|web|signaling)\b/);
});
