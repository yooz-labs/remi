import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { decodeRateLimits } from '../../../src/harness/codex/account-usage.ts';
import type { CodexLaunchDeps } from '../../../src/harness/codex/codex-session.ts';
import { CodexHarness } from '../../../src/harness/codex/codex.ts';
import type { CodexUsageSink, HarnessSession } from '../../../src/harness/types.ts';
import { usageFingerprint, usageKey } from '../../../src/profiles/usage-key.ts';
import { UsageStore } from '../../../src/profiles/usage-store.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { threadStartedFrame, turnCompletedFrame } from '../../helpers/codex-threads.ts';
import { FakeAppServer } from '../../helpers/fake-app-server.ts';

const usageFixturePath = path.resolve(
  import.meta.dir,
  '../../fixtures/codex-usage/usage-synthetic-from-schema.jsonl',
);

/** Exact fictional values are allowed; unknown fields and values fail closed. */
function isInventedUsageFixture(value: unknown, key = ''): boolean {
  const scalars: Record<string, readonly unknown[]> = {
    client: ['S'],
    label: ['synthetic-from-schema'],
    dir: ['in'],
    id: [201, 202],
    accountId: ['synthetic-account'],
    limitId: ['codex'],
    usedPercent: [0, 25, 30, 50],
    windowDurationMins: [300, 10080],
    resetsAt: [1700000000],
    ordinaryUsageAllowed: [false],
    type: ['apiKey'],
    requiresOpenaiAuth: [true],
    authMode: [null],
    planType: [null],
    method: ['account/rateLimits/updated', 'account/updated'],
  };
  if (Object.hasOwn(scalars, key)) return scalars[key]?.includes(value) === true;
  if (key === '' && Array.isArray(value))
    return value.every((item) => isInventedUsageFixture(item, 'root'));
  if ((key === 'primary' || key === 'secondary') && value === null) return true;
  const containers = new Set([
    'root',
    'frame',
    'result',
    'params',
    'rateLimits',
    'rateLimitsByLimitId',
    'codex',
    'primary',
    'secondary',
    'account',
  ]);
  if (!containers.has(key) || typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  return Object.entries(value).every(([child, item]) => isInventedUsageFixture(item, child));
}

type FixtureRow = { frame: Record<string, unknown> };
function loadUsageFixture(): [FixtureRow, FixtureRow, FixtureRow, FixtureRow] {
  const rows: FixtureRow[] = fs
    .readFileSync(usageFixturePath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  if (rows.length !== 4) throw new Error('unexpected fixture length');
  return rows as [FixtureRow, FixtureRow, FixtureRow, FixtureRow];
}

test('usage fixture contains only explicitly invented identities and times', () => {
  const fixture = loadUsageFixture();
  expect(fixture).toHaveLength(4);
  expect(isInventedUsageFixture(fixture)).toBe(true);
  for (const [index, keys, plantedValue] of [
    [0, ['id'], 987654321],
    [0, ['result', 'accountId'], 'acct-real-looking'],
    [0, ['result', 'rateLimits', 'primary', 'resetsAt'], 1734567890],
    [3, ['params', 'planType'], 'enterprise'],
    [2, ['result', 'account', 'email'], 'person@example.invalid'],
  ] as const) {
    const planted = structuredClone(fixture);
    let object = planted[index].frame;
    for (const key of keys.slice(0, -1)) object = object[key] as Record<string, unknown>;
    object[keys[keys.length - 1] as string] = plantedValue;
    expect(isInventedUsageFixture(planted)).toBe(false);
  }
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 7000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
}

describe('Codex session usage', () => {
  let root: string;
  let work: string;
  let savedPath: string | undefined;
  let server: FakeAppServer;
  let registry: SessionRegistry;
  let session: HarnessSession | undefined;
  let store: UsageStore;
  let logs: string[];
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-')));
    work = path.join(root, 'work');
    fs.mkdirSync(work);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'codex'),
      '#!/bin/sh\nwhile [ ! -e "$FAKE_AGENT_DIR/release" ]; do sleep 0.1; done\n',
      { mode: 0o755 },
    );
    savedPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:/usr/bin:/bin`;
    process.env['FAKE_AGENT_DIR'] = root;
    server = FakeAppServer.start();
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    store = new UsageStore(root);
    logs = [];
  });
  afterEach(async () => {
    fs.writeFileSync(path.join(root, 'release'), '');
    if (session?.pty.isRunning) session.pty.signal('SIGKILL');
    session?.dispose();
    await server.stop();
    await registry.shutdown();
    await until(() => !session?.pty.isRunning, 'child exit');
    process.env['PATH'] = savedPath ?? '/usr/bin:/bin';
    Reflect.deleteProperty(process.env, 'FAKE_AGENT_DIR');
    fs.rmSync(root, { recursive: true, force: true });
    session = undefined;
  });

  test('the decode boundary discards account and free-form fields', () => {
    const decoded = decodeRateLimits(
      {
        accountId: 'private_account_marker',
        privateField: 'private_payload_marker',
        ordinaryUsageAllowed: null,
        rateLimits: {
          limitId: 'codex',
          limitName: 'private_name_marker',
          primary: { usedPercent: 0 },
        },
      },
      10,
    );
    expect(decoded?.primary?.usedPercent?.value).toBe(0);
    expect(JSON.stringify(decoded)).not.toContain('private_');
    expect(JSON.stringify(decoded)).not.toContain('accountId');
  });

  test('bucket selection stays bounded and sparse updates do not invent zero', () => {
    const buckets = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `bucket${index}`,
        {
          limitId: `bucket${index}`,
          primary: { usedPercent: index },
          limitName: 'private_display_marker',
        },
      ]),
    );
    const decoded = decodeRateLimits(
      {
        ordinaryUsageAllowed: null,
        rateLimits: { limitId: 'fallback', primary: { usedPercent: 4 } },
        rateLimitsByLimitId: {
          codex: { limitId: 'codex', primary: { usedPercent: 9 }, secondary: null },
          ...buckets,
        },
      },
      100,
    );
    expect(decoded?.primary?.usedPercent?.value).toBe(9);
    expect(decoded?.secondary).toBeUndefined();
    expect(decoded?.ordinaryUsageAllowed?.value).toBeNull();
    expect(Object.keys(decoded?.buckets ?? {})).toHaveLength(16);
    expect(JSON.stringify(decoded)).not.toContain('private_display_marker');
    const fallback = decodeRateLimits({ rateLimits: { primary: { usedPercent: 4 } } }, 101);
    expect(fallback?.primary?.usedPercent?.value).toBe(4);
    const sparse = decodeRateLimits(
      { rateLimits: { limitId: 'bucket0', primary: null } },
      102,
      true,
    );
    expect(sparse?.primary).toBeUndefined();
    expect(sparse?.buckets?.['bucket0']?.primary).toBeUndefined();
  });

  test('an authoritative read clears a previously reached limit', () => {
    const reached = decodeRateLimits(
      { rateLimits: { rateLimitReachedType: 'rate_limit_reached' } },
      100,
    );
    if (!reached) throw new Error('missing synthetic read');
    store.mergeCodexRead('work', 0, 100, undefined, reached);
    expect(store.read('work').codex?.rateLimitReachedType?.value).toBe('rate_limit_reached');
    const sparse = decodeRateLimits({ rateLimits: { rateLimitReachedType: null } }, 101, true);
    expect(sparse?.rateLimitReachedType).toBeUndefined();
    const cleared = decodeRateLimits({ rateLimits: {} }, 102);
    if (!cleared) throw new Error('missing synthetic read');
    store.mergeCodexRead('work', 0, 102, undefined, cleared);
    expect(store.read('work').codex?.rateLimitReachedType).toEqual({
      value: null,
      observedAt: 102,
    });
  });

  test('real session reads at attach, reattach and main turn and fences account changes', async () => {
    const [readRow, updateRow, accountRow, changedRow] = loadUsageFixture();
    const readFrame = readRow.frame;
    const updateFrame = updateRow.frame;
    const accountFrame = accountRow.frame;
    const changedFrame = changedRow.frame;
    let response = structuredClone(readFrame['result']) as Record<string, unknown>;
    response['privateField'] = 'private_marker_payload';
    let reads = 0;
    let accountReads = 0;
    let held: ((value: unknown) => void) | undefined;
    const takeHeld = (): ((value: unknown) => void) => {
      if (!held) throw new Error('missing held read');
      const resolve = held;
      held = undefined;
      return resolve;
    };
    let delay = false;
    server.onRequest('account/rateLimits/read', () => {
      reads++;
      return delay
        ? new Promise((resolve) => {
            held = resolve;
          })
        : structuredClone(response);
    });
    server.onRequest('account/read', (params) => {
      expect(params).toEqual({ refreshToken: false });
      accountReads++;
      return {
        ...(accountFrame['result'] as Record<string, unknown>),
        account: { type: 'apiKey', email: 'private_marker_email' },
      };
    });
    const settled: string[] = [];
    const key = usageKey(root, store.rootIdentity());
    const sink: CodexUsageSink = {
      onTurnReadSettled: (sessionId) => settled.push(sessionId),
      generation: () => store.read('work').codexGeneration,
      invalidate: () => store.invalidateCodex('work'),
      fingerprint: (id) => usageFingerprint(key, 'codex', id),
      read: (generation, at, fingerprint, patch, current) =>
        store.mergeCodexRead('work', generation, at, fingerprint, patch, current),
      update: (generation, patch) => store.mergeCodexUpdate('work', generation, patch),
    };
    const disk = new SessionStore(path.join(root, 'sessions.json'));
    const live = new SessionRegistryFile(path.join(root, 'live-sessions'));
    fs.mkdirSync(live.dirPath);
    const id = registry.createSessionId();
    const messageApi = new MessageAPI({ sessionId: id }, {});
    const deps: CodexLaunchDeps = {
      sessionRegistry: registry,
      sessionStore: disk,
      bindingStore: new SessionBindingStore(disk),
      liveSessionsRegistry: live,
      currentPort: () => 19999,
      wsPort: () => 19999,
      cleanup: () => new Promise<void>(() => {}),
      env: () => ({ CODEX_HOME: server.codexHome }),
      legacyWriters: () => [],
      remiVersion: 'test',
      onQuestionResolved: () => {},
      log: (line) => logs.push(line),
      appServer: { backoff: { initialMs: 10, maxMs: 40 } },
      tracker: { retryMs: 40, ambiguityMs: 100 },
      usage: sink,
      turnEvents: { turnCompleted: () => {}, turnFailed: () => {}, turnSucceeded: () => {} },
    };
    session = new CodexHarness(deps).createSession({
      sessionId: id,
      workingDirectory: work,
      extraArgs: [],
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendAndRecord: () => {},
      sendMessage: () => {},
    });
    registry.registerSession(id, work, session.pty, messageApi);
    await session.start();
    await until(() => server.clientIds().length === 1, 'connection');
    const thread = crypto.randomUUID();
    server.createRollout(thread);
    server.emit(
      threadStartedFrame('tui', {
        id: thread,
        cwd: work,
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    await until(() => reads === 1 && accountReads === 1, 'initial reads');
    expect(store.read('work').codex?.ordinaryUsageAllowed?.value).toBe(false);
    expect(store.read('work').codex?.primary?.usedPercent?.value).toBe(25);
    expect(store.read('work').codex?.accountType?.value).toBe('apiKey');
    const firstBilling = session.usage?.billing?.();
    expect(firstBilling?.mode).toBe('api_key');
    expect(settled).toEqual([]);
    store.mergeCodexRead(
      'other',
      0,
      Date.now(),
      usageFingerprint(key, 'codex', 'synthetic-account'),
      {},
    );
    expect(store.compareCodex('work', 'other')).toBe(true);

    await sleep(5);
    server.emit(updateFrame, { broadcast: true });
    await until(
      () => store.read('work').codex?.primary?.usedPercent?.value === 30,
      'sparse update',
    );
    expect(store.read('work').codex?.primary?.windowDurationMins?.value).toBe(300);
    delay = true;
    server.emit(turnCompletedFrame(thread, { turnId: 'one' }), { broadcast: true });
    await until(() => reads === 2 && held !== undefined, 'turn read');
    expect(settled).toEqual([]);
    takeHeld()(structuredClone(response));
    delay = false;
    await until(() => settled.length === 1, 'turn read settlement');
    expect(settled).toEqual([id]);
    server.emit(turnCompletedFrame(thread, { turnId: 'one' }), { broadcast: true });
    server.emit(turnCompletedFrame(crypto.randomUUID(), { turnId: 'other' }), { broadcast: true });
    await sleep(100);
    expect(reads).toBe(2);

    const oldClient = server.clientIds()[0];
    if (oldClient === undefined) throw new Error('missing client');
    server.dropClient(oldClient);
    await until(() => reads === 3 && accountReads === 2, 'reattach reads');
    expect(session.usage?.billing?.()?.mode).toBe('api_key');
    expect(session.usage?.billing?.()).not.toBe(firstBilling);
    expect(settled).toEqual([id]);

    delay = true;
    const delayed = session.usage?.read(performance.now() + 5000, () => true);
    await until(() => held !== undefined, 'older read');
    await sleep(10);
    server.emit(
      {
        method: 'account/rateLimits/updated',
        params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 47 } } },
      },
      { broadcast: true },
    );
    await until(
      () => store.read('work').codex?.primary?.usedPercent?.value === 47,
      'newer sparse update',
    );
    takeHeld()(structuredClone(response));
    expect(await delayed).toBe(true);
    expect(store.read('work').codex?.primary?.usedPercent?.value).toBe(47);

    let current = true;
    const beforeCancellation = logs.length;
    const pending = session.usage?.read(performance.now() + 5000, () => current);
    await until(() => held !== undefined, 'delayed read');
    current = false;
    takeHeld()({ ...response, ordinaryUsageAllowed: null });
    expect(await pending).toBe(false);
    expect(
      logs
        .slice(beforeCancellation)
        .filter((line) => line.includes('usage observation unavailable')),
    ).toEqual([]);
    expect(store.read('work').codex?.ordinaryUsageAllowed?.value).toBe(false);
    const oldRead = session.usage?.read(performance.now() + 5000, () => true);
    await until(() => held !== undefined, 'old account read');
    const releaseOld = takeHeld();
    delay = false;
    response = { ...response, accountId: 'synthetic-other-account', ordinaryUsageAllowed: true };
    server.emit(changedFrame, { broadcast: true });
    await until(
      () => reads === 7 && store.compareCodex('work', 'other') === false,
      'new account read',
    );
    releaseOld({ ...(readFrame['result'] as Record<string, unknown>) });
    expect(await oldRead).toBe(false);
    expect(store.compareCodex('work', 'other')).toBe(false);
    expect(store.read('work').codex?.ordinaryUsageAllowed?.value).toBe(true);

    response = { ...response, accountId: null, ordinaryUsageAllowed: null };
    server.emit(changedFrame, { broadcast: true });
    await until(() => reads === 8, 'account-change read');
    await until(
      () => store.read('work').codex?.ordinaryUsageAllowed?.value === null,
      'unknown permission',
    );
    expect(store.compareCodex('work', 'other')).toBeUndefined();
    const beforeExpired = reads;
    expect(await session.usage?.read(performance.now() - 1, () => true)).toBe(false);
    expect(reads).toBe(beforeExpired);
    store.invalidateCodex('work');
    server.emit(updateFrame, { broadcast: true });
    await until(
      () => reads === beforeExpired + 1 && store.read('work').codex !== undefined,
      'generation refresh',
    );
    await sleep(50);
    expect(reads).toBe(beforeExpired + 1);
    const previous = store.read('work');
    for (const reason of ['read-failed', 'decode-rejected', 'timeout'] as const) {
      server.onRequest('account/rateLimits/read', () => {
        if (reason === 'read-failed') throw { code: -32000, message: 'private_marker_failure' };
        if (reason === 'decode-rejected') return { unknown: 'private_marker_shape' };
        return new Promise(() => {});
      });
      const beforeLogs = logs.length;
      expect(await session.usage?.read(performance.now() + 100, () => true)).toBe(false);
      expect(
        logs.slice(beforeLogs).filter((line) => line.includes('usage observation unavailable')),
      ).toEqual([`[Codex] usage observation unavailable (${reason})`]);
      expect(store.read('work')).toEqual(previous);
      expect(session.pty.isRunning).toBe(true);
      expect(server.clientIds()).toHaveLength(1);
    }
    const bytes = fs.readFileSync(
      path.join(root, 'profile-usage', 'snapshots', 'work.json'),
      'utf8',
    );
    expect(bytes).not.toContain('private_marker');
    expect(bytes).not.toContain('synthetic-account');
    expect(logs.join('\n')).not.toContain('private_marker');
  }, 30000);
});
