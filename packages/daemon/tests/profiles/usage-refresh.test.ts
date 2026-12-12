import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeSessionUsage } from '../../src/profiles/session-usage.ts';
import {
  type RefreshOwner,
  UsageRefreshMailbox,
  refreshNonce,
} from '../../src/profiles/usage-refresh-mailbox.ts';
import {
  UsageRefresh,
  createRefreshDiscoveryPolicy,
  selectCodexRefresh,
} from '../../src/profiles/usage-refresh.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-refresh-'));
  dirs.push(root);
  const store = new UsageStore(root);
  const mailbox = new UsageRefreshMailbox(root);
  const owner: RefreshOwner = {
    sessionId: crypto.randomUUID(),
    runtime: 'A'.repeat(43),
    binding: crypto.randomUUID(),
    epoch: refreshNonce(),
    profile: 'work',
    harness: 'codex',
  };
  return { root, store, mailbox, owner };
}

test('cross-process claim is simultaneous and the exact cooldown boundary is allowed', async () => {
  const { root, store } = fixture();
  const at = Date.now();
  const module = new URL('../../src/profiles/usage-store.ts', import.meta.url).pathname;
  const childScriptPath = path.join(root, 'claim.ts');
  fs.writeFileSync(
    childScriptPath,
    `
import { UsageStore } from ${JSON.stringify(module)};
import { writeFileSync } from 'node:fs';
const store = new UsageStore(process.argv[2]!);
writeFileSync(process.argv[2]! + '/' + process.argv[3]!, '');
await new Response(Bun.stdin.stream()).text();
console.log(store.claimRefresh('work', process.argv[3]!, Number(process.argv[4])));
`,
  );
  const children = ['1', '2'].map((digit) =>
    Bun.spawn([process.execPath, childScriptPath, root, digit.repeat(32), String(at)], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  );
  try {
    const deadline = Date.now() + 3000;
    while (!['1', '2'].every((digit) => fs.existsSync(path.join(root, digit.repeat(32))))) {
      if (Date.now() >= deadline) throw new Error('refresh workers did not reach the barrier');
      await Bun.sleep(10);
    }
    for (const child of children) child.stdin.end();
    const answers = await Promise.all(
      children.map(async (child) => {
        const text = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        return text.trim();
      }),
    );
    expect(answers.sort()).toEqual(['false', 'true']);
    expect(store.claimRefresh('work', refreshNonce(), at + 29_999)).toBe(false);
    expect(store.claimRefresh('work', refreshNonce(), at + 30_000)).toBe(true);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
});

test('Codex selection uses activity, start, then session UUID', () => {
  const { owner } = fixture();
  const first = { owner, activity: 8, startedAt: 12 };
  const latest = { owner: { ...owner, sessionId: 'a' }, activity: 9, startedAt: 5 };
  const tied = { ...latest, owner: { ...owner, sessionId: 'z' } };
  expect(selectCodexRefresh([first, tied, latest])).toEqual(latest);
  expect(selectCodexRefresh([latest, { ...tied, startedAt: 6 }])?.owner.sessionId).toBe('z');
  expect(
    selectCodexRefresh([{ ...latest, owner: { ...owner, harness: 'claude' } }]),
  ).toBeUndefined();
});

test('refresh answers no live subscription, reread, unsupported, success and duplicate with durable ages', async () => {
  const { root, store, mailbox, owner } = fixture();
  const latest = { owner, activity: 9, startedAt: 5 };
  mailbox.publish(owner, latest.activity);
  const claudeOwner = {
    ...owner,
    sessionId: crypto.randomUUID(),
    profile: 'reread',
    harness: 'claude' as const,
  };
  const claude = new ClaudeSessionUsage(root, 'reread', claudeOwner.sessionId, store);
  const capturedAt = Date.now();
  fs.writeFileSync(
    claude.destination,
    JSON.stringify({
      version: 1,
      owner: claude.owner,
      fiveHour: { usedPercentage: 42, capturedAt },
    }),
    { mode: 0o600 },
  );
  mailbox.publish(claudeOwner, capturedAt);
  const refresh = new UsageRefresh(mailbox, store, (profile) => {
    if (profile === 'work') return [latest];
    return profile === 'reread'
      ? [{ owner: claudeOwner, activity: capturedAt, startedAt: capturedAt }]
      : [];
  });
  const allowed = () => true;
  expect(await refresh.refresh('no-live', true, false, allowed)).toBe('no_live_session');
  expect(await refresh.refresh('api-key', false, false, allowed)).toBe('not_applicable');
  const reread = refresh.refresh('reread', false, true, allowed);
  await refresh.tick(
    claudeOwner,
    capturedAt,
    allowed,
    (_deadline, guard) => guard() && claude.reread() !== undefined,
  );
  expect(await reread).toBe('reread');
  expect(store.read('reread').claude?.fiveHour).toEqual({ usedPercentage: 42, capturedAt });
  claude.close();
  expect(store.read('reread').refreshedAt).toBeGreaterThan(0);
  const pending = refresh.refresh('work', true, false, allowed);
  const at = Date.now();
  await refresh.tick(
    owner,
    latest.activity,
    allowed,
    (_deadline, guard) =>
      refresh.commitCodexRead((nonce) =>
        store.mergeCodexRead(
          'work',
          0,
          at,
          undefined,
          {
            primary: { usedPercent: { value: 22, observedAt: at } },
          },
          guard,
          nonce,
        ),
      ) !== undefined,
  );
  expect(await pending).toBe('refreshed');
  expect(await refresh.refresh('work', true, false, allowed)).toBe('too_soon');
  expect(store.read('work')).toMatchObject({
    refreshedAt: expect.any(Number),
    codex: { primary: { usedPercent: { value: 22, observedAt: at } } },
  });
});

test('expired and replayed nonce and replaced owner cannot affect an old snapshot', async () => {
  const { store, mailbox, owner } = fixture();
  const at = Date.now();
  const original = store.read('work');
  const old = refreshNonce();
  expect(store.claimRefresh('work', old, at - 10_001)).toBe(true);
  expect(store.mergeCodexRead('work', 0, at, undefined, {}, () => true, old)).toBeUndefined();
  expect(store.read('work')).toEqual(original);
  mailbox.publish(owner, at);
  expect(mailbox.enqueue(owner, old, at - 1)).toBe(false);
  const nonce = refreshNonce();
  expect(mailbox.enqueue(owner, nonce, at + 5000)).toBe(true);
  const mail = mailbox.consume(owner);
  if (!mail) throw new Error('missing mailbox control');
  expect(mailbox.consume(owner)).toBeUndefined();
  const replacement = { ...owner, epoch: refreshNonce() };
  mailbox.publish(replacement, at);
  expect(mailbox.current(mail)).toBe(false);
  expect(
    mailbox.commit(mail, () => {
      throw new Error('stale commit');
    }),
  ).toBeUndefined();
  expect(mailbox.result(replacement, nonce)).toBeUndefined();
  expect(store.read('work')).toEqual(original);
  const fresh = refreshNonce();
  expect(store.claimRefresh('new-generation', fresh, at)).toBe(true);
  store.invalidateCodex('new-generation');
  const invalidated = store.read('new-generation');
  expect(
    store.mergeCodexRead('new-generation', 0, at, undefined, {}, () => true, fresh),
  ).toBeUndefined();
  expect(store.read('new-generation')).toEqual(invalidated);
  // A work claim can return an error without clearing an earlier observation.
  const error = new UsageRefresh(mailbox, store, () => []);
  expect(await error.refresh('work', true, false, () => false)).toBe('error');
});

test('an unanswered owner reaches timeout without updating values or ages', async () => {
  const { store, mailbox, owner } = fixture();
  const activity = Date.now();
  const candidate = { owner, activity, startedAt: activity };
  mailbox.publish(owner, activity);
  store.mergeCodexRead('work', 0, activity, undefined, {
    primary: { usedPercent: { value: 27, observedAt: activity } },
  });
  const before = store.read('work');
  const refresh = new UsageRefresh(mailbox, store, () => [candidate]);
  expect(await refresh.refresh('work', true, false, () => true)).toBe('timeout');
  expect(store.read('work')).toEqual(before);
}, 15_000);

test('a Claude snapshot with no live owners is not marked refreshed', async () => {
  const { store, mailbox } = fixture();
  store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 50, capturedAt: Date.now() } });
  const before = store.read('work');
  const refresh = new UsageRefresh(mailbox, store, () => []);
  expect(await refresh.refresh('work', false, true, () => true)).toBe('no_live_session');
  expect(store.read('work')).toEqual(before);
});

test('rediscovery only reparses policy when its file signature changes', () => {
  const { root } = fixture();
  const config = path.join(root, 'fixture.toml');
  let reads = 0;
  const policy = createRefreshDiscoveryPolicy(config, () => ({
    entries: {},
    notices: [String(++reads)],
  }));
  expect(policy()).toBe(policy());
  expect(reads).toBe(1);
  fs.writeFileSync(config, '# fixture');
  expect(policy()).toBe(policy());
  expect(reads).toBe(2);
});

test('disposing the current owner removes the mailbox directory and per-session lock', () => {
  const { root, mailbox, owner } = fixture();
  const claude = { ...owner, harness: 'claude' as const };
  const sessions = path.join(root, 'profile-usage', 'sessions');
  const dir = path.join(sessions, `refresh-${claude.sessionId}`);
  const lock = path.join(sessions, `.lock-refresh-${claude.sessionId}`);
  mailbox.publish(claude, Date.now());
  expect(fs.existsSync(dir)).toBe(true);
  // An in-place upgrade from the preceding P3B implementation can have this lock.
  fs.writeFileSync(lock, '', { mode: 0o600 });
  expect(mailbox.enqueue(claude, refreshNonce(), Date.now() + 3000)).toBe(true);
  mailbox.retire({ ...claude, epoch: refreshNonce() });
  expect(fs.existsSync(dir)).toBe(true);
  expect(fs.existsSync(lock)).toBe(true);
  mailbox.retire(claude);
  expect(mailbox.candidate(claude.sessionId, 'claude')).toBeUndefined();
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.existsSync(lock)).toBe(false);
});
