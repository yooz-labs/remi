import { afterEach, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sweepSessionUsage } from '../../src/profiles/session-usage-sweep.ts';
import { ClaudeSessionUsage } from '../../src/profiles/session-usage.ts';
import { usageDirectoryEntries, withUsageDirectory } from '../../src/profiles/usage-key.ts';
import { UsageRefreshMailbox, refreshNonce } from '../../src/profiles/usage-refresh-mailbox.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const cli = path.resolve(import.meta.dir, '../../src/cli.ts');
const usageModule = path.resolve(import.meta.dir, '../../src/profiles/session-usage.ts');
const keyModule = path.resolve(import.meta.dir, '../../src/profiles/usage-key.ts');
const storeModule = path.resolve(import.meta.dir, '../../src/profiles/usage-store.ts');
const homes: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await child.exited;
  }
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-usage-sweep-')));
  homes.push(home);
  const sessions = path.join(home, 'profile-usage', 'sessions');
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  return { home, sessions, old: new Date(Date.now() - 11 * 60 * 1000) };
}

function spawn(home: string, args: string[]) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: home,
    env: {
      ...NO_AGENT_STATE,
      HOME: home,
      REMI_HOME: home,
      PATH: '/usr/bin:/bin',
      NODE_ENV: 'test',
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  children.push(child);
  return child;
}

async function until(check: () => boolean, child: ReturnType<typeof spawn>, description: string) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(
        `Process exited before ${description}: ${await new Response(child.stderr).text()}`,
      );
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(10);
  }
}

async function bootHub(home: string) {
  const status = path.join(home, 'daemon-status.json');
  const port = await reserveRange(1, 50, '127.0.0.1');
  const hub = spawn(home, [
    cli,
    'serve',
    '--bind',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-mdns',
    '--no-relay',
    '--no-telegram',
  ]);
  await until(
    () => fs.existsSync(status) && JSON.parse(fs.readFileSync(status, 'utf8')).pid === hub.pid,
    hub,
    'hub boot',
  );
  return hub;
}

async function startOwner(home: string, id: string) {
  const ready = path.join(home, `ready-${id}`);
  const owner = spawn(home, [
    '-e',
    `
    import { writeFileSync } from 'node:fs';
    import { ClaudeSessionUsage } from ${JSON.stringify(usageModule)};
    import { UsageStore } from ${JSON.stringify(storeModule)};
    const home = process.env.REMI_HOME;
    const [id, ready] = process.argv.slice(1);
    const usage = new ClaudeSessionUsage(home, 'default', id, new UsageStore(home));
    writeFileSync(ready, usage.destination);
    setInterval(() => {}, 1000);
  `,
    id,
    ready,
  ]);
  await until(
    () => fs.existsSync(ready) && fs.statSync(ready).size > 0,
    owner,
    'owner publication',
  );
  return owner;
}

async function killOwner(home: string, id: string) {
  const owner = await startOwner(home, id);
  owner.kill('SIGKILL');
  await owner.exited;
  expect(owner.signalCode).toBe('SIGKILL');
  expect(() => process.kill(owner.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  return owner.pid;
}

function readMarker(directory: string) {
  return JSON.parse(fs.readFileSync(path.join(directory, 'owner.json'), 'utf8'));
}

function age(directory: string, old: Date, change: Record<string, unknown> = {}) {
  const marker = path.join(directory, 'owner.json');
  if (fs.existsSync(marker)) {
    const contents = { ...readMarker(directory), createdAtMs: old.getTime(), ...change };
    fs.writeFileSync(marker, JSON.stringify(contents));
    fs.utimesSync(marker, old, old);
  }
  fs.utimesSync(directory, old, old);
}

function transient(sessions: string, kind: 'starting' | 'retired', id = randomUUID()) {
  const directory = path.join(sessions, `${id}.${kind}-${'a'.repeat(24)}`);
  fs.mkdirSync(directory, { mode: 0o700 });
  return { id, directory };
}

function sweep(home: string): string[] {
  const reports: string[] = [];
  sweepSessionUsage(home, false, (message) => reports.push(message));
  return reports;
}

test('publishes a complete marker, fences replacement, disposes, and rolls back a failed stage', () => {
  const { home, sessions } = fixture();
  const id = randomUUID();
  const store = new UsageStore(home);
  const first = new ClaudeSessionUsage(home, 'default', id.toUpperCase(), store);
  const directory = path.join(sessions, id);
  const marker = readMarker(directory);
  expect(marker).toEqual({
    version: 1,
    owner: first.owner,
    profile: 'default',
    harness: 'claude',
    sessionId: id,
    pid: process.pid,
    createdAtMs: expect.any(Number),
  });
  expect(first.destination).toBe(path.join(directory, 'claude.json'));
  expect(fs.statSync(path.join(directory, `owner-${first.owner}`)).isDirectory()).toBe(true);
  const lock = path.join(sessions, `.lock-${id}`);
  const inode = fs.statSync(lock).ino;
  const replacement = new ClaudeSessionUsage(home, 'default', id, store);
  first.close();
  expect(readMarker(directory).owner).toBe(replacement.owner);
  replacement.close();
  expect(fs.existsSync(directory)).toBe(false);
  expect(fs.statSync(lock).ino).toBe(inode);

  fs.writeFileSync(directory, 'unexpected canonical file');
  expect(() => new ClaudeSessionUsage(home, 'default', id, store)).toThrow();
  expect(fs.readdirSync(sessions).sort()).toEqual([`.lock-${id}`, id].sort());
  expect(fs.readFileSync(directory, 'utf8')).toBe('unexpected canonical file');
  fs.rmSync(path.dirname(sessions), { recursive: true });
  replacement.close();
  expect(fs.existsSync(path.dirname(sessions))).toBe(false);
});

test('hub boot on a 0755 Remi home retains a fresh crash, then reaps it after every grace clock ages', async () => {
  const { home, sessions, old } = fixture();
  fs.chmodSync(home, 0o755);
  const id = randomUUID();
  const directory = path.join(sessions, id);
  const pid = await killOwner(home, id);
  expect(readMarker(directory).pid).toBe(pid);
  const firstHub = await bootHub(home);
  expect(fs.existsSync(directory)).toBe(true);
  firstHub.kill('SIGTERM');
  await firstHub.exited;

  const marker = path.join(directory, 'owner.json');
  const future = new Date(Date.now() + 60_000);
  age(directory, old, { createdAtMs: future.getTime() });
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(directory)).toBe(true);
  age(directory, old);
  fs.utimesSync(marker, future, future);
  sweep(home);
  expect(fs.existsSync(directory)).toBe(true);
  age(directory, old);
  fs.utimesSync(directory, future, future);
  sweep(home);
  expect(fs.existsSync(directory)).toBe(true);
  age(directory, old);
  await bootHub(home);
  expect(fs.existsSync(directory)).toBe(false);
  expect(fs.existsSync(path.join(sessions, `.lock-${id}`))).toBe(true);
}, 20000);

test('keeps an unregistered running owner while reclaiming a crashed neighbor', async () => {
  const { home, sessions, old } = fixture();
  const runningId = randomUUID();
  const crashedId = randomUUID();
  const running = await startOwner(home, runningId);
  await killOwner(home, crashedId);
  const runningDir = path.join(sessions, runningId);
  const crashedDir = path.join(sessions, crashedId);
  age(runningDir, old);
  age(crashedDir, old);
  expect(fs.existsSync(path.join(home, 'live-sessions'))).toBe(false);
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(runningDir)).toBe(true);
  expect(fs.existsSync(crashedDir)).toBe(false);
  expect(running.exitCode).toBeNull();
}, 15000);

test('a real live registry row vetoes retirement and an ESRCH row clears the veto without mutating it', async () => {
  const { home, sessions, old } = fixture();
  const id = randomUUID();
  const directory = path.join(sessions, id);
  const pid = await killOwner(home, id);
  age(directory, old);
  const registry = new SessionRegistryFile(path.join(home, 'live-sessions'));
  const row = {
    sessionId: id,
    pid: process.pid,
    name: 'usage sweep',
    projectPath: home,
    wsPort: 18765,
    hookPort: 0,
    startedAt: old.toISOString(),
  };
  registry.register(row);
  const file = path.join(registry.dirPath, `${id}.json`);
  const unrelated = path.join(registry.dirPath, `${randomUUID()}.json`);
  fs.writeFileSync(unrelated, 'torn row');
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(directory)).toBe(true);
  registry.register({ ...row, pid });
  const snapshot = fs.readFileSync(file);
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(directory)).toBe(false);
  expect(fs.readFileSync(file)).toEqual(snapshot);
  expect(fs.readFileSync(unrelated, 'utf8')).toBe('torn row');
}, 15000);

test('skips a held flock, later clears an abandoned stage, and preserves legacy markers', async () => {
  const { home, sessions, old } = fixture();
  const stage = transient(sessions, 'starting');
  const retired = transient(sessions, 'retired');
  const legacy = new ClaudeSessionUsage(home, 'default', randomUUID(), new UsageStore(home));
  const legacyDir = path.dirname(legacy.destination);
  age(legacyDir, old, { pid: undefined, sessionId: undefined, createdAtMs: undefined });
  age(stage.directory, old);
  age(retired.directory, old);
  const ready = path.join(home, 'lock-ready');
  const release = path.join(home, 'lock-release');
  const holder = spawn(home, [
    '-e',
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import { withUsageDirectory, withUsageLock } from ${JSON.stringify(keyModule)};
    const [id, ready, release] = process.argv.slice(1);
    withUsageDirectory(process.env.REMI_HOME, ['profile-usage', 'sessions'], (fd) =>
      withUsageLock(fd, id, () => {
        writeFileSync(ready, '');
        const deadline = Date.now() + 8000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(release) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
        if (!existsSync(release)) throw new Error('lock release timed out');
      }),
    );
  `,
    stage.id,
    ready,
    release,
  ]);
  await until(() => fs.existsSync(ready), holder, 'session flock');
  const lock = path.join(sessions, `.lock-${stage.id}`);
  const inode = fs.statSync(lock).ino;
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(stage.directory)).toBe(true);
  expect(fs.existsSync(retired.directory)).toBe(false);
  expect(fs.existsSync(legacyDir)).toBe(true);
  fs.writeFileSync(release, '');
  expect(await holder.exited).toBe(0);
  expect(sweep(home)).toEqual([]);
  expect(fs.existsSync(stage.directory)).toBe(false);
  expect(fs.statSync(lock).ino).toBe(inode);
  expect(fs.existsSync(legacyDir)).toBe(true);
}, 15000);

test('preserves malformed records, links, unexpected trees, and profile-level data', async () => {
  const { home, sessions, old } = fixture();
  const id = randomUUID();
  const pid = await killOwner(home, id);
  const good = path.join(sessions, id);
  age(good, old);
  const store = new UsageStore(home);
  const canonical = () =>
    path.dirname(new ClaudeSessionUsage(home, 'default', randomUUID(), store).destination);
  const badMarker = canonical();
  fs.writeFileSync(path.join(badMarker, 'owner.json'), 'torn marker');
  fs.utimesSync(path.join(badMarker, 'owner.json'), old, old);
  fs.utimesSync(badMarker, old, old);
  const missingMarker = canonical();
  fs.unlinkSync(path.join(missingMarker, 'owner.json'));
  age(missingMarker, old);
  const badRow = canonical();
  age(badRow, old, { pid });
  const registry = path.join(home, 'live-sessions');
  fs.mkdirSync(registry, { mode: 0o755 });
  fs.writeFileSync(
    path.join(registry, `${path.basename(badRow)}.json`),
    JSON.stringify({
      sessionId: path.basename(badRow),
      pid,
    }),
  );
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  const sentinel = path.join(outside, 'sentinel');
  fs.writeFileSync(sentinel, 'keep', { mode: 0o600 });
  const candidateLink = path.join(sessions, randomUUID());
  fs.symlinkSync(outside, candidateLink);
  const invalidSuffix = path.join(sessions, `${randomUUID()}.starting-${'A'.repeat(24)}`);
  fs.mkdirSync(invalidSuffix, { mode: 0o700 });
  age(invalidSuffix, old);
  const linkedArtifact = canonical();
  fs.symlinkSync(sentinel, path.join(linkedArtifact, 'wait.json'));
  age(linkedArtifact, old, { pid });
  const wrongToken = canonical();
  fs.rmdirSync(path.join(wrongToken, `owner-${readMarker(wrongToken).owner}`));
  age(wrongToken, old, { pid });
  const wrongSession = canonical();
  age(wrongSession, old, { pid, sessionId: randomUUID() });
  const invalidPid = canonical();
  age(invalidPid, old, { pid: 0x80000000 + pid });
  const tooDeep = transient(sessions, 'retired').directory;
  fs.mkdirSync(path.join(tooDeep, '.writer-retired.aaaa', 'lock', '.writer-lock'), {
    recursive: true,
    mode: 0o700,
  });
  age(tooDeep, old);
  const usageRoot = path.dirname(sessions);
  const mailboxes = new UsageRefreshMailbox(home);
  const activity = old.getTime();
  const refreshOwners = (['claude', 'codex'] as const).map((harness) => ({
    harness,
    sessionId: randomUUID(),
    binding: randomUUID(),
    runtime: randomBytes(32).toString('base64url'),
    epoch: refreshNonce(),
    profile: 'default',
  }));
  for (const owner of refreshOwners) {
    mailboxes.publish(owner, activity);
    expect(mailboxes.enqueue(owner, refreshNonce(), Date.now() + 30_000)).toBe(true);
    const part = owner.harness === 'claude' ? `refresh-${owner.sessionId}` : owner.sessionId;
    age(path.join(sessions, part), old);
  }
  const key = path.join(usageRoot, 'account-key');
  fs.writeFileSync(key, 'keep', { mode: 0o600 });
  const snapshot = path.join(usageRoot, 'snapshots', 'default.json');
  fs.mkdirSync(path.dirname(snapshot), { recursive: true, mode: 0o700 });
  fs.writeFileSync(snapshot, 'keep', { mode: 0o600 });

  for (const [directory, mode] of [
    [home, 0o777],
    [home, 0o775],
    [usageRoot, 0o755],
    [sessions, 0o755],
  ] as const) {
    fs.chmodSync(directory, mode);
    expect(sweep(home)).toHaveLength(1);
    expect(fs.existsSync(good)).toBe(true);
    fs.chmodSync(directory, 0o700);
  }
  expect(sweep(home)).toHaveLength(1);
  expect(fs.existsSync(good)).toBe(false);
  for (const entry of [
    badMarker,
    missingMarker,
    badRow,
    candidateLink,
    invalidSuffix,
    linkedArtifact,
    wrongToken,
    wrongSession,
    invalidPid,
    tooDeep,
  ])
    expect(fs.existsSync(entry)).toBe(true);
  expect(fs.lstatSync(path.join(linkedArtifact, 'wait.json')).isSymbolicLink()).toBe(true);
  for (const owner of refreshOwners) {
    expect(mailboxes.candidate(owner.sessionId, owner.harness)).toEqual({ owner, activity });
    expect(mailboxes.consume(owner)?.owner).toEqual(owner);
    expect(fs.existsSync(path.join(sessions, `.lock-${owner.sessionId}`))).toBe(false);
  }
  for (const file of [sentinel, key, snapshot]) expect(fs.readFileSync(file, 'utf8')).toBe('keep');
  const outsideSessions = path.join(outside, 'sessions');
  fs.renameSync(sessions, outsideSessions);
  const outsideStage = transient(outsideSessions, 'starting').directory;
  age(outsideStage, old);
  fs.symlinkSync(outsideSessions, sessions);
  expect(sweep(home)).toHaveLength(1);
  expect(fs.existsSync(outsideStage)).toBe(true);
  expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
}, 15000);

test('enforces one artifact budget across nested writer directories before removing anything', () => {
  const { home, sessions, old } = fixture();
  const makeTree = (files: number) => {
    const { directory } = transient(sessions, 'retired');
    const lock = path.join(directory, '.writer-retired.aaaa', 'lock');
    fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
    for (let i = 0; i < files; i++)
      fs.writeFileSync(path.join(lock, `.usage.${i}`), '', { mode: 0o600 });
    age(directory, old);
    return { directory, lock };
  };
  const within = makeTree(510);
  fs.chmodSync(path.join(within.lock, '.usage.0'), 0o644);
  const beyond = makeTree(511);
  expect(sweep(home)).toHaveLength(1);
  expect(fs.existsSync(within.directory)).toBe(false);
  expect(fs.readdirSync(beyond.lock)).toHaveLength(511);
});

test('caps attempts at 16, counts raw scan entries, and a real hub continues to EOF', async () => {
  const { home, sessions, old } = fixture();
  const batch = Array.from({ length: 32 }, () => transient(sessions, 'starting').directory);
  for (const directory of batch) age(directory, old);
  expect(sweep(home)).toEqual([]);
  expect(batch.filter((directory) => !fs.existsSync(directory))).toHaveLength(16);

  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(sessions, `ignored-${i}`), '');
  const extras = Array.from({ length: 150 }, () => transient(sessions, 'retired').directory);
  const ordered = withUsageDirectory(home, ['profile-usage', 'sessions'], (fd) =>
    Array.from(usageDirectoryEntries(fd)),
  );
  const early = extras.find((directory) => ordered.indexOf(path.basename(directory)) < 128);
  const late = extras.find((directory) => ordered.indexOf(path.basename(directory)) >= 128);
  // Select the cutoff from the directory's actual order. There are enough
  // extras to guarantee a candidate beyond the cap on any filesystem.
  if (!late) throw new Error('No physical directory entry after the startup scan limit');
  for (const directory of batch)
    if (fs.existsSync(directory)) fs.utimesSync(directory, new Date(), new Date());
  if (early) age(early, old);
  age(late, old);
  expect(sweep(home)).toEqual([]);
  if (early) expect(fs.existsSync(early)).toBe(false);
  expect(fs.existsSync(late)).toBe(true);
  for (const directory of batch) if (fs.existsSync(directory)) age(directory, old);
  for (const directory of extras) if (fs.existsSync(directory)) age(directory, old);
  const hub = await bootHub(home);
  await until(
    () => [...batch, ...extras].every((directory) => !fs.existsSync(directory)),
    hub,
    'backlog sweep through EOF',
  );
  expect(fs.readdirSync(sessions).filter((name) => name.startsWith('ignored-'))).toHaveLength(300);
}, 20000);
