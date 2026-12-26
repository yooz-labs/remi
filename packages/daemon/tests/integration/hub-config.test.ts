/**
 * Hub settings and level 1 status (#1805, ADR 0052) against the real hub from source: an isolated
 * `HOME` and `REMI_HOME` in a minimal environment, a reserved loopback port, real device keys
 * answering the real challenge, the real `remi keys grant|revoke` CLI, and the real live-sessions
 * registry file. No stand-in for the hub, the loader, the writer or the key store.
 */

import { afterAll, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ConfigReadResponseMessage,
  type ConfigWriteResponseMessage,
  type HelloAckMessage,
  type HubStatusMessage,
  type ProtocolMessage,
  type UnlockedIdentity,
  createAuthResponse,
  createConfigReadRequest,
  createConfigWriteRequest,
  createHello,
  createIdentity,
  deserialize,
  fromBase64,
  generateId,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { CAPABILITY_HEADER } from '../../src/auth/capability-token.ts';
import { IdentityStore, type SettingsAuthority } from '../../src/auth/identity-store.ts';
import {
  createConfigEventHandlers,
  isActualLoopbackPeer,
  settingsRoute,
} from '../../src/cli/handlers/config-events.ts';
import { LOCAL_KEEP_AWAKE_PATH } from '../../src/cli/handlers/keep-awake-http.ts';
import { DEFAULT_CONFIG, MAX_MINUTES_AS_SAFE_MS } from '../../src/config/config.ts';
import { SETTINGS_AUDIT_FILE } from '../../src/config/settings-audit.ts';
import { newRevisionKey, readSettings } from '../../src/config/settings-writer.ts';
import { LEVEL2_SETTING_KEYS } from '../../src/power/level2-settings.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { installFakeAgents, recordedArgv } from '../helpers/fake-agent-clis.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';
import { occupyEphemeral, reserveRange } from '../session/port-test-helpers.ts';
import { CLI_TS, makeIsolatedDirs, pollUntil } from './hub-test-utils.ts';

const SENTINEL = 'sentinel-not-a-token';
const processes: Bun.Subprocess[] = [];
const sockets: WebSocket[] = [];
const homes: string[] = [];

afterAll(async () => {
  for (const ws of sockets) ws.close();
  for (const proc of processes) {
    if (proc.exitCode === null) proc.kill('SIGKILL');
    await proc.exited;
  }
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

test('isActualLoopbackPeer recognizes IP loopback addresses reported by the listener', () => {
  for (const ip of ['127.0.0.1', '127.53.0.255', '::1', '0:0:0:0:0:0:0:1', '::FFFF:127.0.0.2']) {
    expect(isActualLoopbackPeer(ip), ip).toBe(true);
  }
  for (const ip of [
    null,
    'localhost',
    '192.168.1.1',
    '::2',
    '::ffff:192.168.1.1',
    '127.1',
    '127.0.0.256',
    '127.00.0.1',
    '::ffff:127.0.-1.1',
  ]) {
    expect(isActualLoopbackPeer(ip), String(ip)).toBe(false);
  }
});

type RouteConnection = NonNullable<Parameters<typeof settingsRoute>[0]>;
const directPeer = {
  isConnected: true,
  connectionMode: undefined,
  connectionListenerTransport: 'public-plain',
  connectionPeerAddress: '127.0.0.1',
  connectionClientPublicKey: 'device-public-key',
  connectionClientFingerprint: '0123456789abcdef',
  structuredChatProxyAuthority: null,
} satisfies RouteConnection;

test('settingsRoute requires a signed direct loopback connection on a public hub listener', () => {
  const hub = { serveMode: true, authEnabled: true };
  for (const listener of ['public-plain', 'public-tls'] as const) {
    const connection = { ...directPeer, connectionListenerTransport: listener };
    expect(settingsRoute(connection, hub)).toEqual({
      connection,
      publicKey: directPeer.connectionClientPublicKey,
      fingerprint: directPeer.connectionClientFingerprint,
    });
  }
  const proxy = {
    publicKey: directPeer.connectionClientPublicKey,
    fingerprint: directPeer.connectionClientFingerprint,
    authorizationEpoch: 'proxy-device-generation',
    enrollmentEpoch: 'proxy-enrollment-generation',
  };
  for (const denied of [
    undefined, // relay has no direct Connection
    { ...directPeer, connectionListenerTransport: 'private-control' as const },
    { ...directPeer, structuredChatProxyAuthority: proxy },
    { ...directPeer, connectionPeerAddress: '192.168.1.1' },
    { ...directPeer, connectionMode: 'query' as const },
    { ...directPeer, connectionClientPublicKey: null },
    { ...directPeer, connectionClientFingerprint: null },
    { ...directPeer, isConnected: false },
  ]) {
    expect(settingsRoute(denied, hub)).toBeNull();
  }
  expect(settingsRoute(directPeer, { ...hub, serveMode: false })).toBeNull();
  expect(settingsRoute(directPeer, { ...hub, authEnabled: false })).toBeNull();
});

function makeWriteHandler(
  beforeEffect?: (
    connection: RouteConnection,
    authority: SettingsAuthority,
  ) => { connection: RouteConnection; authority: SettingsAuthority },
) {
  const { home, work } = makeIsolatedDirs();
  homes.push(home, work);
  const configPath = path.join(home, 'config.toml');
  const original = '[awake]\nttl_minutes = 25\n';
  fs.writeFileSync(configPath, original, { mode: 0o600 });
  const revisionKey = newRevisionKey();
  const revision = readSettings({ configPath, revisionKey, canWrite: true }).revision;
  const connectionId = generateId();
  const peer = { ...directPeer, isConnected: true };
  const grant = {
    fingerprint: peer.connectionClientFingerprint,
    label: 'Remi for Mac',
    authorizationEpoch: 'device-generation',
    settingsGrant: 'settings-generation',
  };
  let connection: RouteConnection = peer;
  let authority: SettingsAuthority = grant;
  let authorityReads = 0;
  const sent: ProtocolMessage[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const handler = createConfigEventHandlers({
    serveMode: true,
    authEnabled: true,
    connectionFor: (id) => (id === connectionId ? connection : undefined),
    identityStore: {
      withSettingsAuthority: (publicKey, operation) => {
        expect(publicKey).toBe(peer.connectionClientPublicKey);
        authorityReads++;
        if (authorityReads === 2 && beforeEffect) {
          // Change what the handler sees inside its second authority callback, after admission.
          ({ connection, authority } = beforeEffect(peer, grant));
        }
        return operation(authority);
      },
    },
    configPath: () => configPath,
    remiDirectory: () => home,
    revisionKey,
    send: (id, message) => {
      expect(id).toBe(connectionId);
      sent.push(message);
    },
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
  });
  const request = createConfigWriteRequest(revision, [{ key: 'awake.ttl_minutes', value: 30 }]);
  return {
    home,
    configPath,
    original,
    revision,
    revisionKey,
    request,
    sent,
    logs,
    errors,
    authorityReads: () => authorityReads,
    submit: () => handler.onConfigRequest(connectionId, request),
  };
}

test.each([
  ['settings revoked', { settingsGrant: null }],
  ['settings re-granted', { settingsGrant: 'new-settings-generation' }],
  ['device reauthorized', { authorizationEpoch: 'new-device-generation' }],
  ['connection replaced', {}],
  ['connection closed', {}],
] as const)('settings write rechecks authority inside the lock when %s', async (change, patch) => {
  const setup = makeWriteHandler((connection, authority) => {
    if (change === 'connection closed') Object.assign(connection, { isConnected: false });
    return {
      connection: change === 'connection replaced' ? { ...connection } : connection,
      authority: { ...authority, ...patch },
    };
  });
  await setup.submit();
  expect(setup.authorityReads()).toBe(2);
  expect(setup.sent).toHaveLength(1);
  expect(setup.sent[0]).toMatchObject({
    type: 'config_write_response',
    requestId: setup.request.id,
    ok: false,
    errors: [{ code: 'CONFIG_NOT_PERMITTED' }],
  });
  expect(fs.readFileSync(setup.configPath, 'utf8')).toBe(setup.original);
  expect(fs.existsSync(path.join(setup.home, SETTINGS_AUDIT_FILE))).toBe(false);
  expect(setup.logs).toEqual([]);
});

test('settings write returns its committed revision when the audit log cannot be written', async () => {
  const setup = makeWriteHandler();
  const target = path.join(setup.home, 'audit-target');
  fs.writeFileSync(target, 'leave alone');
  fs.symlinkSync(target, path.join(setup.home, SETTINGS_AUDIT_FILE));
  await setup.submit();
  const revision = readSettings({
    configPath: setup.configPath,
    revisionKey: setup.revisionKey,
    canWrite: true,
  }).revision;
  expect(revision).not.toBe(setup.revision);
  expect(fs.readFileSync(setup.configPath, 'utf8')).toBe('[awake]\nttl_minutes = 30\n');
  expect(fs.readFileSync(target, 'utf8')).toBe('leave alone');
  expect(setup.logs).toEqual(['[Config] Remi for Mac 01234567 set awake.ttl_minutes 25 -> 30']);
  expect(setup.errors).toEqual([expect.stringContaining('[Config] audit fault')]);
  expect(setup.sent).toHaveLength(1);
  expect(setup.sent[0]).toMatchObject({
    type: 'config_write_response',
    requestId: setup.request.id,
    ok: true,
    revision,
  });
});

/** The config the hub starts with: a token, a profile and an unknown key all carry the sentinel. */
function sentinelConfig(): string {
  return [
    '# a hand-written comment that must survive',
    '[telegram]',
    'enabled = false',
    `bot_token = "${SENTINEL}"`,
    '',
    '[profiles.work]',
    `label = "Work ${SENTINEL}"`,
    '[profiles.work.claude]',
    'expects = "subscription"',
    '',
    '[display]',
    'max_bullet_length = 200 # my own note',
    `future_option = "${SENTINEL}"`,
    '',
    '[awake]',
    'question_hold_minutes = 30',
    'level2 = false',
    `foreign_holder_ignore = ["${SENTINEL}"]`,
    '',
  ].join('\n');
}

interface Hub {
  readonly home: string;
  readonly work: string;
  readonly directory: string;
  readonly port: number;
  readonly env: Record<string, string>;
  readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  output(): string;
}

async function startHub(options: { auth: boolean; daemon?: boolean }): Promise<Hub> {
  const { home, work } = makeIsolatedDirs();
  homes.push(home, work);
  const directory = path.join(home, '.remi');
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'config.toml'), sentinelConfig(), { mode: 0o600 });
  const port = await reserveRange(1, 50, DEFAULT_CONFIG.daemon.bind);
  // env -i style: nothing from the developer's shell but a PATH without remi or agents on it.
  // A standalone daemon starts its agent at once, so it gets the repository's fake agents.
  const agents = options.daemon ? installFakeAgents(home).env : {};
  const env: Record<string, string> = {
    ...NO_AGENT_STATE,
    HOME: home,
    REMI_HOME: directory,
    TMPDIR: home,
    PATH: '/usr/bin:/bin',
    ...agents,
  };
  if (options.auth) await new IdentityStore(directory).generate();
  const args = [
    process.execPath,
    CLI_TS,
    ...(options.daemon ? ['--daemon'] : ['serve']),
    '--port',
    String(port),
    '--no-relay',
    '--no-mdns',
    '--no-telegram',
    ...(options.auth ? [] : ['--no-auth']),
  ];
  const proc = Bun.spawn(args, { cwd: work, env, stdout: 'pipe', stderr: 'pipe' });
  processes.push(proc);
  let text = '';
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  void drain(proc.stdout);
  void drain(proc.stderr);
  const statusFile = options.daemon ? `status-${port}.json` : 'daemon-status.json';
  await pollUntil(
    () => {
      if (proc.exitCode !== null) throw new Error(`process exited early: ${text.slice(-800)}`);
      return fs.existsSync(path.join(directory, statusFile));
    },
    20000,
    'readiness',
  );
  return { home, work, directory, port, env, proc, output: () => text };
}

interface Client {
  readonly ws: WebSocket;
  readonly frames: string[];
  readonly messages: ProtocolMessage[];
  readonly ack: HelloAckMessage;
}

async function connect(
  hub: Hub,
  options: {
    identity?: UnlockedIdentity;
    mode?: 'query';
    headers?: Record<string, string>;
  } = {},
): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, {
    headers: options.headers ?? {},
  } as never);
  sockets.push(ws);
  const frames: string[] = [];
  const messages: ProtocolMessage[] = [];
  const hello = () =>
    ws.send(
      serialize(createHello(generateId(), '1.0.0', options.mode ? { mode: options.mode } : {})),
    );
  ws.onmessage = async (event) => {
    const text = String(event.data);
    frames.push(text);
    const frame = deserialize(text);
    if (!frame) return;
    messages.push(frame);
    if (frame.type === 'auth_challenge' && options.identity) {
      const identity = options.identity;
      ws.send(
        serialize(
          createAuthResponse(
            identity.publicKeyRaw,
            await sign(identity.privateKey, fromBase64(frame.challenge)),
            identity.fingerprint,
          ),
        ),
      );
    }
    if (frame.type === 'auth_result' && frame.success) hello();
  };
  if (!options.identity) ws.onopen = hello;
  await pollUntil(() => messages.some((m) => m.type === 'hello_ack'), 10000, 'hello_ack');
  const ack = messages.find((m) => m.type === 'hello_ack') as HelloAckMessage;
  return { ws, frames, messages, ack };
}

async function ask<T extends 'config_read_response' | 'config_write_response'>(
  client: Client,
  request: ProtocolMessage,
  type: T,
): Promise<Extract<ProtocolMessage, { type: T }>> {
  client.ws.send(serialize(request));
  const find = () =>
    client.messages.find(
      (m) => m.type === type && 'requestId' in m && m.requestId === request.id,
    ) as Extract<ProtocolMessage, { type: T }> | undefined;
  await pollUntil(() => find() !== undefined, 10000, type);
  return find() as Extract<ProtocolMessage, { type: T }>;
}

function cli(hub: Hub, ...args: string[]): { code: number; out: string } {
  const result = Bun.spawnSync([process.execPath, CLI_TS, ...args], {
    cwd: hub.work,
    env: hub.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode ?? -1,
    out: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

async function device(hub: Hub, label: string): Promise<UnlockedIdentity> {
  const identity = await unlockIdentity(await createIdentity());
  await new IdentityStore(hub.directory).addAuthorizedKey(identity.publicKeyRaw, label);
  return identity;
}

const read = (client: Client) =>
  ask(
    client,
    createConfigReadRequest(),
    'config_read_response',
  ) as Promise<ConfigReadResponseMessage>;
const write = (
  client: Client,
  revision: string,
  changes: Parameters<typeof createConfigWriteRequest>[1],
  dryRun?: boolean,
) =>
  ask(
    client,
    createConfigWriteRequest(revision, changes, dryRun === undefined ? {} : { dryRun }),
    'config_write_response',
  ) as Promise<ConfigWriteResponseMessage>;

function revisionOf(response: ConfigReadResponseMessage): string {
  if (!response.ok) throw new Error(`read refused: ${response.error.code}`);
  return response.revision;
}

test('hub settings: a signed local device reads, writes only while granted at the terminal, and other routes are refused', async () => {
  const hub = await startHub({ auth: true });
  const configPath = path.join(hub.directory, 'config.toml');
  const original = fs.readFileSync(configPath, 'utf8');
  const app = await device(hub, 'Remi for Mac');
  const other = await device(hub, 'Other phone');

  // The eligible route: signed, loopback, direct, public listener, not query mode.
  const client = await connect(hub, { identity: app });
  expect(client.ack.capabilities).toContain('config');
  expect(client.ack.capabilities).toContain('keep_awake_status');

  const first = await read(client);
  if (!first.ok) throw new Error('read refused');
  expect(first.canWrite).toBe(false);
  expect(first.file).toEqual({ exists: true, valid: true });
  expect(first.settings.map((s) => s.key)).toEqual([
    'awake.level1',
    'awake.question_hold_minutes',
    'awake.idle_grace_seconds',
    'awake.stuck_busy_minutes',
    'awake.ttl_minutes',
    'awake.level1_battery_floor_percent',
    'display.max_bullet_length',
  ]);
  expect(first.settings.every((s) => !s.writable)).toBe(true);
  expect(first.settings.find((s) => s.key === 'display.max_bullet_length')).toMatchObject({
    value: 200,
    setInFile: true,
    modified: true,
    default: 500,
  });
  expect(first.unknownKeys).toEqual(['future_option']);

  // Read only: the write is refused and the file is untouched.
  const refused = await write(client, first.revision, [
    { key: 'awake.question_hold_minutes', value: 45 },
  ]);
  expect(refused).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_NOT_PERMITTED' }] });
  expect(fs.readFileSync(configPath, 'utf8')).toBe(original);

  // The terminal grant, visible in `remi keys`.
  const grant = cli(hub, 'keys', 'grant', app.fingerprint, 'settings');
  expect(grant).toMatchObject({ code: 0 });
  expect(cli(hub, 'keys').out).toContain('Scopes:     settings');
  expect(cli(hub, 'keys', 'grant', app.fingerprint, 'everything').code).toBe(2);

  const granted = await read(client);
  if (!granted.ok) throw new Error('read refused');
  expect(granted.canWrite).toBe(true);
  expect(granted.revision).toBe(first.revision);

  // A dry run validates and writes nothing.
  const mtime = fs.statSync(configPath).mtimeMs;
  const dry = await write(
    client,
    granted.revision,
    [{ key: 'awake.ttl_minutes', value: 30 }],
    true,
  );
  expect(dry).toMatchObject({ ok: true, dryRun: true, revision: granted.revision });
  expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
  expect(fs.statSync(configPath).mtimeMs).toBe(mtime);
  const invalid = await write(
    client,
    granted.revision,
    [{ key: 'awake.ttl_minutes', value: MAX_MINUTES_AS_SAFE_MS + 1 }],
    true,
  );
  expect(invalid).toMatchObject({
    ok: false,
    errors: [{ code: 'CONFIG_VALUE_INVALID', key: 'awake.ttl_minutes' }],
  });
  const outside = await write(client, granted.revision, [{ key: 'telegram.bot_token', value: 1 }]);
  expect(outside).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_KEY_NOT_WRITABLE' }] });
  if (!outside.ok) expect(outside.errors[0]?.key).toBeUndefined();

  // The write: one line changes, every other byte stays.
  const written = await write(client, granted.revision, [
    { key: 'awake.question_hold_minutes', value: 45 },
  ]);
  expect(written).toMatchObject({
    ok: true,
    dryRun: false,
    changes: [{ key: 'awake.question_hold_minutes', value: 45, appliesAt: 'new-session' }],
  });
  const after = fs.readFileSync(configPath, 'utf8');
  expect(after).toBe(original.replace('question_hold_minutes = 30', 'question_hold_minutes = 45'));
  expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);

  // The same revision again is stale.
  const stale = await write(client, granted.revision, [{ key: 'awake.ttl_minutes', value: 30 }]);
  expect(stale).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_CONFLICT' }] });

  // One audit line in the hub log and in config-changes.log, registry values only.
  await pollUntil(
    () => hub.output().includes('set awake.question_hold_minutes 30 -> 45'),
    5000,
    'hub audit line',
  );
  expect(hub.output()).toContain(
    `[Config] Remi for Mac ${app.fingerprint.slice(0, 8)} set awake.question_hold_minutes 30 -> 45`,
  );
  const auditPath = path.join(hub.directory, 'config-changes.log');
  const audit = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
  expect(audit).toHaveLength(1);
  expect(JSON.parse(audit[0] as string)).toMatchObject({
    device: { label: 'Remi for Mac', fingerprint: app.fingerprint },
    changes: [{ key: 'awake.question_hold_minutes', from: 30, to: 45 }],
  });
  expect(fs.statSync(auditPath).mode & 0o777).toBe(0o600);

  // Revoke at the terminal: the same key on the same connection reads but cannot write.
  expect(cli(hub, 'keys', 'revoke', app.fingerprint, 'settings')).toMatchObject({ code: 0 });
  const revoked = await read(client);
  if (!revoked.ok) throw new Error('read refused');
  expect(revoked.canWrite).toBe(false);
  const afterRevoke = await write(client, revisionOf(revoked), [
    { key: 'awake.ttl_minutes', value: 30 },
  ]);
  expect(afterRevoke).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_NOT_PERMITTED' }] });
  expect(fs.readFileSync(configPath, 'utf8')).toBe(after);

  // Another approved device, never granted: reads, cannot write.
  const second = await connect(hub, { identity: other });
  expect((await read(second)).ok).toBe(true);
  expect(
    await write(second, revisionOf(revoked), [{ key: 'awake.ttl_minutes', value: 30 }]),
  ).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_NOT_PERMITTED' }] });

  // Signed query mode and a capability-only client both get typed refusals.
  const query = await connect(hub, { identity: app, mode: 'query' });
  const token = fs.readFileSync(path.join(hub.directory, 'capability.key'), 'utf8').trim();
  const capability = await connect(hub, { headers: { [CAPABILITY_HEADER]: token } });
  for (const denied of [query, capability]) {
    expect(denied.ack.capabilities).not.toContain('config');
    expect(denied.ack.capabilities).not.toContain('keep_awake_status');
    expect(await read(denied)).toMatchObject({
      ok: false,
      error: { code: 'CONFIG_NOT_PERMITTED' },
    });
    expect(
      await write(denied, revisionOf(revoked), [{ key: 'awake.ttl_minutes', value: 30 }]),
    ).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_NOT_PERMITTED' }] });
  }

  // Only the eligible route sees keepAwake; the others keep the old hub_status shape.
  const status = (c: Client) =>
    c.messages.filter((m): m is HubStatusMessage => m.type === 'hub_status');
  await pollUntil(() => status(client).length > 0 && status(query).length > 0, 5000, 'status');
  expect(status(client).every((m) => m.keepAwake !== undefined)).toBe(true);
  for (const denied of [query, capability]) {
    expect(status(denied).every((m) => !('keepAwake' in m))).toBe(true);
  }
  // `second` is eligible for status too: any approved device on the local route reads.
  expect(second.ack.capabilities).toContain('keep_awake_status');
  expect(status(second).every((m) => m.keepAwake !== undefined)).toBe(true);

  // Nothing that left the hub carries the sentinel, another table, or a path.
  const everything = [client, second, query, capability].flatMap((c) => c.frames).join('\n');
  for (const forbidden of [
    SENTINEL,
    'telegram',
    'bot_token',
    'profiles.work',
    hub.home,
    'my own note',
  ]) {
    expect(everything).not.toContain(forbidden);
  }
  for (const key of LEVEL2_SETTING_KEYS) expect(everything).not.toContain(`awake.${key}`);
  expect(hub.output()).not.toContain(SENTINEL);
  expect(fs.readFileSync(auditPath, 'utf8')).not.toContain(SENTINEL);
}, 120_000);

test('hub settings: an auth-off hub and a standalone session daemon never serve settings', async () => {
  const open = await startHub({ auth: false });
  const client = await connect(open);
  expect(client.ack.capabilities).not.toContain('config');
  expect(client.ack.capabilities).not.toContain('keep_awake_status');
  expect(await read(client)).toMatchObject({ ok: false, error: { code: 'CONFIG_NOT_PERMITTED' } });
  expect(
    await write(client, 'x'.repeat(43), [{ key: 'awake.ttl_minutes', value: 30 }]),
  ).toMatchObject({
    ok: false,
    errors: [{ code: 'CONFIG_NOT_PERMITTED' }],
  });

  const daemon = await startHub({ auth: false, daemon: true });
  const localStatus = async (target: Hub, authenticate = true) => {
    const capability = fs
      .readFileSync(path.join(target.directory, 'capability.key'), 'utf8')
      .trim();
    return fetch(`http://127.0.0.1:${target.port}${LOCAL_KEEP_AWAKE_PATH}`, {
      method: 'POST',
      headers: authenticate ? { [CAPABILITY_HEADER]: capability } : {},
      body: JSON.stringify({ v: 1, action: 'status' }),
      signal: AbortSignal.timeout(5000),
    });
  };
  expect((await localStatus(open, false)).status).toBe(403);
  expect((await localStatus(open)).status).toBe(process.platform === 'darwin' ? 200 : 503);
  expect((await localStatus(daemon)).status).toBe(503);
  expect(fs.existsSync(path.join(daemon.directory, 'keep-awake', 'state.json'))).toBe(false);
  const session = await connect(daemon, { mode: 'query' });
  expect(session.ack.capabilities).not.toContain('config');
  expect(await read(session)).toMatchObject({ ok: false, error: { code: 'CONFIG_UNSUPPORTED' } });
  const written = await write(session, 'x'.repeat(43), [{ key: 'awake.ttl_minutes', value: 30 }]);
  expect(written).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_UNSUPPORTED' }] });
  for (const c of [client, session]) {
    expect(c.messages.every((m) => m.type !== 'hub_status' || !('keepAwake' in m))).toBe(true);
  }
}, 120_000);

test('hub keepAwake: level 1 comes from fresh session observations in the real live-sessions registry', async () => {
  const hub = await startHub({ auth: true });
  const app = await device(hub, 'Remi for Mac');
  const live = new SessionRegistryFile(path.join(hub.directory, 'live-sessions'));
  const sleeper = Bun.spawn(['sleep', '120'], { stdout: 'ignore', stderr: 'ignore' });
  processes.push(sleeper);
  const dead = Bun.spawn(['true']);
  await dead.exited;
  const register = (
    name: string,
    pid: number,
    awakeHold?: { state: string; observedAt: string },
  ): string => {
    const sessionId = generateId();
    live.register({
      sessionId,
      pid,
      wsPort: 40000,
      hookPort: 40001,
      projectPath: hub.work,
      name,
      startedAt: new Date().toISOString(),
      ...(awakeHold && { awakeHold: awakeHold as never }),
    });
    return sessionId;
  };
  const darwin = process.platform === 'darwin';
  const client = await connect(hub, { identity: app });
  const latest = () =>
    client.messages.filter((m): m is HubStatusMessage => m.type === 'hub_status').at(-1)?.keepAwake;
  const expectStatus = async (expected: object, what: string) => {
    const want = darwin ? expected : { level1: 'unsupported' };
    await pollUntil(() => JSON.stringify(latest()) === JSON.stringify(want), 15000, what);
  };

  // No sessions: nothing holds, and the default level1 = true says what a new session does.
  await expectStatus({ level1: 'idle', level1Sessions: 0 }, 'no sessions');

  const now = () => new Date().toISOString();
  const holding = register('holding', sleeper.pid, { state: 'holding', observedAt: now() });
  await expectStatus({ level1: 'holding', level1Sessions: 1 }, 'one holding');
  register('idle', sleeper.pid, { state: 'idle', observedAt: now() });
  const deadEntry = register('dead', dead.pid, { state: 'holding', observedAt: now() });
  const census = () =>
    client.messages.find((m): m is HubStatusMessage => m.type === 'hub_status' && m.sessions === 2);
  await pollUntil(() => census() !== undefined, 15000, 'idle ingested and dead pruned');
  expect(fs.existsSync(path.join(live.dirPath, `${deadEntry}.json`))).toBe(false);
  expect(census()?.keepAwake).toEqual(
    darwin ? { level1: 'holding', level1Sessions: 1 } : { level1: 'unsupported' },
  );

  // An older daemon's entry has no observation: the count is no longer known.
  const old = register('old', sleeper.pid);
  await expectStatus({ level1: 'holding' }, 'old entry');
  live.unregister(old);
  live.unregister(holding);
  await expectStatus({ level1: 'idle', level1Sessions: 0 }, 'idle only');

  // A hold claim that stopped being refreshed expires.
  register('stale', sleeper.pid, {
    state: 'holding',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
  });
  await expectStatus({ level1: 'unknown' }, 'stale hold');
  for (const frame of client.frames.filter((f) => f.includes('"keepAwake"'))) {
    const keepAwake = JSON.parse(frame).keepAwake as Record<string, unknown>;
    expect(Object.keys(keepAwake).every((k) => k === 'level1' || k === 'level1Sessions')).toBe(
      true,
    );
  }
}, 120_000);

test.skipIf(process.platform !== 'darwin')(
  'hub keepAwake counts a running wrapper even when its WebSocket listener fails to bind',
  async () => {
    const hub = await startHub({ auth: true });
    const client = await connect(hub, { identity: await device(hub, 'Remi for Mac') });
    const agents = installFakeAgents(hub.home, { claude: true });
    const { server: occupied, port } = await occupyEphemeral(DEFAULT_CONFIG.daemon.bind);
    const wrapper = Bun.spawn(
      [
        process.execPath,
        CLI_TS,
        '--port',
        String(port),
        '--no-relay',
        '--no-mdns',
        '--no-telegram',
        '--no-auth',
      ],
      {
        cwd: hub.work,
        env: { ...hub.env, ...agents.env },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
        timeout: 40_000,
      },
    );
    processes.push(wrapper);
    const live = new SessionRegistryFile(path.join(hub.directory, 'live-sessions'));
    const observation = () =>
      live.listLive({ includeAwakeOnly: true }).find((entry) => entry.pid === wrapper.pid);
    const status = () =>
      client.messages.filter((m): m is HubStatusMessage => m.type === 'hub_status').at(-1);
    try {
      await pollUntil(
        () =>
          observation()?.claudeChildPid !== undefined &&
          fs.existsSync(path.join(agents.claudeDir, 'argv')),
        15_000,
        'the wrapper to start its PTY and register despite the bind failure',
      );
      const entry = observation();
      if (!entry) throw new Error('the wrapper observation disappeared');
      expect(entry).toMatchObject({ wsPort: 0, awakeHold: { state: 'idle' } });
      expect(live.listLive()).toEqual([]);

      // Drive the wrapper through the same hook its agent uses to start a turn.
      const argv = recordedArgv(agents.claudeDir);
      expect(argv).toContain('--session-id');
      const claudeSessionId = argv[argv.indexOf('--session-id') + 1];
      const response = await fetch(`http://127.0.0.1:${entry.hookPort}/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: claudeSessionId,
          cwd: fs.realpathSync(hub.work),
          hook_event_name: 'UserPromptSubmit',
          prompt: 'wrapper fixture turn',
        }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      await pollUntil(
        () => status()?.keepAwake?.level1 === 'holding',
        15_000,
        'the hub to report the wrapper hold',
      );
      expect(observation()?.awakeHold?.state).toBe('holding');
      expect(status()).toMatchObject({
        sessions: 0,
        keepAwake: { level1: 'holding', level1Sessions: 1 },
      });
    } finally {
      fs.writeFileSync(path.join(agents.claudeDir, 'release'), '');
      if (wrapper.exitCode === null) wrapper.kill('SIGTERM');
      await Promise.race([wrapper.exited, Bun.sleep(2000)]);
      if (wrapper.exitCode === null) {
        wrapper.kill('SIGKILL');
        await wrapper.exited;
      }
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
    await pollUntil(
      () => status()?.keepAwake?.level1 === 'idle',
      15_000,
      'the wrapper hold to clear from hub status after exit',
    );
    expect(status()?.keepAwake).toEqual({ level1: 'idle', level1Sessions: 0 });
  },
  60_000,
);
