import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_KEEP_AWAKE_PATH,
  createKeepAwakeHttp,
} from '../../src/cli/handlers/keep-awake-http.ts';
import { Level2Controller } from '../../src/power/level2-controller.ts';
import { leasePath, readLease } from '../../src/power/level2-lease.ts';
import type { Level2Readings } from '../../src/power/level2-policy.ts';
import { LEVEL2_DEFAULTS, type Level2Settings } from '../../src/power/level2-settings.ts';
import type { Level2Switch, SwitchResult } from '../../src/power/level2-switch.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';

const fixtures: { home: string; controller: Level2Controller }[] = [];
const wall = 1_800_000_000;
const switched = { ok: true } as const;
const warnings = ['test configuration warning'];
const encoder = new TextEncoder();

afterEach(async () => {
  for (const { controller, home } of fixtures.splice(0)) {
    try {
      await controller.shutdown();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

function setup(overrides: Partial<Level2Settings> = {}) {
  const settings = { ...LEVEL2_DEFAULTS, level2: true, ...overrides };
  const home = mkdtempSync(join(tmpdir(), 'remi-keep-awake-http-'));
  const registry = new SessionRegistryFile(join(home, 'live-sessions'));
  const stamp = new Date(wall * 1000);
  registry.register({
    sessionId: 'wrapper',
    projectPath: home,
    name: 'wrapper',
    pid: process.pid,
    wsPort: 0,
    hookPort: 0,
    startedAt: stamp.toISOString(),
  });
  registry.setAwakeHold('wrapper', 'holding', stamp);
  let flag: Level2Readings['sleepDisabled'] = 'no';
  const boundary = {
    enable: async (): Promise<SwitchResult> => switched,
    disable: async (): Promise<SwitchResult> => switched,
    enableCalls: 0,
  };
  const disable = () => {
    flag = 'no';
    return switched;
  };
  const powerSwitch: Level2Switch = {
    async enable() {
      boundary.enableCalls++;
      const result = await boundary.enable();
      if (result.ok) flag = 'yes';
      return result;
    },
    async disable() {
      const result = await boundary.disable();
      if (result.ok) flag = 'no';
      return result;
    },
    disableSync: disable,
  };
  const controller = new Level2Controller({
    settings,
    remiHome: home,
    registry,
    powerSwitch,
    now: () => 0,
    wallNow: () => wall,
    readFlag: async () => flag,
    read: async () => ({
      sleepDisabled: flag,
      battery: { kind: 'battery', source: 'ac', percent: 100, remainingMinutes: null },
      thermal: 'nominal',
      foreign: { kind: 'ok', blocking: [] },
      passwordOnWake: 'on',
      watchdog: 'loaded',
      clamshell: 'open',
    }),
  });
  fixtures.push({ home, controller });
  const logs: string[] = [];
  const http = createKeepAwakeHttp(controller, settings, warnings, (message) => logs.push(message));
  const command = (action: string, hours?: number) =>
    http.handle(request(JSON.stringify({ v: 1, action, hours })));
  return { home, controller, boundary, http, logs, command };
}

function request(body: BodyInit, headers?: Record<string, string>): Request {
  return new Request(`http://127.0.0.1${LOCAL_KEEP_AWAKE_PATH}`, {
    method: 'POST',
    body,
    ...(headers && { headers }),
  });
}

async function responseBody(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response.json();
}

test('arms, starts for the configured default, extends the lease, and stops', async () => {
  const { command, home, logs } = setup({ level2_default_hours: 2 });

  expect(await responseBody(await command('arm'), 200)).toMatchObject({
    v: 1,
    ok: true,
    status: { state: 'armed', warnings },
  });
  expect(await responseBody(await command('start'), 200)).toMatchObject({
    v: 1,
    ok: true,
    status: { state: 'on', runEnd: wall + 7_200 },
  });
  expect(await responseBody(await command('extend', 1), 200)).toMatchObject({
    v: 1,
    ok: true,
    status: { state: 'on', runEnd: wall + 10_800 },
  });
  expect(readLease(home)).toMatchObject({ kind: 'valid', lease: { expiresAt: wall + 10_800 } });
  expect(await responseBody(await command('stop'), 200)).toMatchObject({
    v: 1,
    ok: true,
    status: { state: 'disarmed', reason: 'stopped', sleepDisabled: 'no' },
  });
  expect(readLease(home)).toEqual({ kind: 'none' });
  expect(logs).toEqual([
    '[Awake2] local arm accepted',
    '[Awake2] local start accepted',
    '[Awake2] local extend accepted',
    '[Awake2] local stop accepted',
  ]);
});

test.each([
  ['sudo-refused', 'sudo-refused'],
  ['read-back-mismatch', 'switch-failed'],
] as const)('reports %s from the power switch as a failed start', async (switchReason, reason) => {
  const { boundary, command, logs } = setup();
  boundary.enable = async () => ({ ok: false, reason: switchReason, leaseCanBeRemoved: true });

  expect(await responseBody(await command('start'), 200)).toMatchObject({
    v: 1,
    ok: false,
    status: { state: 'disarmed', reason, lastRefusal: null },
  });
  expect(logs).toEqual(['[Awake2] local start failed']);
});

test('reports a failed lease write before the power switch as a failed start', async () => {
  const { boundary, command, logs } = setup({ lease_max_bytes: 1 });

  expect(await responseBody(await command('start'), 200)).toMatchObject({
    v: 1,
    ok: false,
    status: { state: 'paused', reason: 'lease-write-failed', lastRefusal: null },
  });
  expect(boundary.enableCalls).toBe(0);
  expect(logs).toEqual(['[Awake2] local start failed']);
});

test('reports an extend that cannot renew its lease as failed and reverts', async () => {
  const { command, home, logs } = setup();
  expect(await responseBody(await command('start'), 200)).toMatchObject({ ok: true });
  rmSync(leasePath(home));

  expect(await responseBody(await command('extend', 1), 200)).toMatchObject({
    v: 1,
    ok: false,
    status: { state: 'paused', lastRevert: 'heartbeat-failed', lastRefusal: null },
  });
  expect(logs.at(-1)).toBe('[Awake2] local extend failed');
});

test('reports a failed stop and keeps the lease until a retry clears the flag', async () => {
  const { boundary, command, home, logs } = setup();
  expect(await responseBody(await command('start'), 200)).toMatchObject({ ok: true });
  boundary.disable = async () => ({ ok: false, reason: 'sudo-refused', leaseCanBeRemoved: false });

  expect(await responseBody(await command('stop'), 200)).toMatchObject({
    v: 1,
    ok: false,
    status: { state: 'reverting', reason: 'stopped', sleepDisabled: 'yes', lastRefusal: null },
  });
  expect(logs.at(-1)).toBe('[Awake2] local stop failed');
  expect(readLease(home)).toMatchObject({ kind: 'valid' });

  boundary.disable = async () => switched;
  expect(await responseBody(await command('stop'), 200)).toMatchObject({
    ok: true,
    status: { state: 'disarmed', sleepDisabled: 'no' },
  });
  expect(readLease(home)).toEqual({ kind: 'none' });
});

test('reports a duplicate start as refused even though the original run is on', async () => {
  const { command, logs } = setup();
  expect(await responseBody(await command('start'), 200)).toMatchObject({ ok: true });

  expect(await responseBody(await command('start'), 200)).toMatchObject({
    v: 1,
    ok: false,
    status: { state: 'on', lastRefusal: 'already-on' },
  });
  expect(logs.at(-1)).toBe('[Awake2] local start refused');
  expect(await responseBody(await command('status'), 200)).toMatchObject({ ok: true });
});

const unavailable = { v: 1, ok: false, error: 'unavailable' };
const invalid = { v: 1, ok: false, error: 'invalid' };

function stalledBody(pull = () => {}) {
  // Zero buffering makes pull observable only if a handler reads the body.
  return new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
}

test('a closed handler returns 503 without reading the body', async () => {
  const { http } = setup();
  const req = request(stalledBody());
  http.close();

  const response = http.handle(req);
  expect(req.body?.locked).toBe(false);
  expect(await responseBody(await response, 503)).toEqual(unavailable);
  expect(req.bodyUsed).toBe(false);
});

test('close during a stalled body read returns 503 when the read deadline elapses', async () => {
  const { http, logs } = setup({ endpoint_read_deadline_ms: 50 });
  const reading = Promise.withResolvers<void>();
  const req = request(stalledBody(reading.resolve));
  const response = http.handle(req);
  await reading.promise;
  http.close();

  expect(await responseBody(await response, 503)).toEqual(unavailable);
  expect(req.body?.locked).toBe(false);
  expect(logs).toEqual([]);
});

test('close while a controller command is pending suppresses its success response', async () => {
  const { http, command, controller, boundary, logs } = setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<SwitchResult>();
  boundary.enable = () => {
    entered.resolve();
    return release.promise;
  };
  const response = command('start');
  // Fail with the command's response if it exits without reaching the boundary.
  await Promise.race([entered.promise, response]);
  http.close();
  release.resolve(switched);

  expect(await responseBody(await response, 503)).toEqual(unavailable);
  expect(controller.status().state).toBe('on');
  expect(logs).toEqual([]);
});

test('decodes UTF-8 when a multibyte BOM spans chunks', async () => {
  const { http } = setup();
  const bytes = encoder.encode('\uFEFF{"v":1,"action":"status"}');
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(bytes.subarray(0, 1));
      stream.enqueue(bytes.subarray(1, 2));
      stream.enqueue(bytes.subarray(2));
      stream.close();
    },
  });

  expect(await responseBody(await http.handle(request(body)), 200)).toMatchObject({
    v: 1,
    ok: true,
  });
});

test('rejects an invalid UTF-8 sequence', async () => {
  const { http } = setup();
  const body = Buffer.concat([
    encoder.encode('{"v":1,"action":"'),
    Uint8Array.of(0xc3, 0x28),
    // A permissive decoder would let the final action replace the malformed value.
    encoder.encode('","action":"status"}'),
  ]);
  expect(await responseBody(await http.handle(request(body)), 400)).toEqual(invalid);
});

test.each([
  '{"v":1,"action":"start","hours":0}',
  '{"v":1,"action":"start","hours":-1}',
  '{"v":1,"action":"start","hours":null}',
  '{"v":1,"action":"extend"}',
  '{"v":2,"action":"status"}',
  '',
])('rejects invalid JSON command body %j', async (body) => {
  const { http } = setup();
  expect(await responseBody(await http.handle(request(body)), 400)).toEqual(invalid);
});

test.each(['65', 'not-a-number', '1e1', '-1'])(
  'rejects declared Content-Length %s before acquiring a body reader',
  async (length) => {
    const { http } = setup({ endpoint_body_max_bytes: 64 });
    const req = request(stalledBody(), { 'Content-Length': length });
    const response = http.handle(req);
    expect(req.body?.locked).toBe(false);
    expect(await responseBody(await response, 400)).toEqual(invalid);
    expect(req.bodyUsed).toBe(false);
  },
);

test.each([undefined, '1'])('enforces the byte limit with Content-Length %s', async (length) => {
  const { http } = setup({ endpoint_body_max_bytes: 32 });
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(encoder.encode('{"v":1,"action":"status"}'));
      stream.enqueue(encoder.encode(' '.repeat(32)));
      stream.close();
    },
  });
  const headers = length === undefined ? undefined : { 'Content-Length': length };
  expect(await responseBody(await http.handle(request(body, headers)), 400)).toEqual(invalid);
});

test('a stalled request with an open handler returns 400 at the body deadline', async () => {
  const { http } = setup({ endpoint_read_deadline_ms: 50 });
  const req = request(stalledBody());
  expect(await responseBody(await http.handle(req), 400)).toEqual(invalid);
  expect(req.body?.locked).toBe(false);
});
