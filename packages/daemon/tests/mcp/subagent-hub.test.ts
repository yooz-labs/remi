/**
 * M1 hub authority, at the hub's own boundary: a real `SubagentHub` on a real Unix socket, real
 * shim and owner clients (`connectHub`), and real IPC children running the daemon side of the
 * channel (`fixtures/delegated-daemon.ts`), so binding, lease expiry and runtime-change
 * revocation run exactly as in a session daemon. The spawn itself is the only thing the test
 * provides: it starts the fixture instead of a whole session daemon (and, as the spawn does,
 * asks the hub's `beforeSpawn` first). A worker's checkout is read from, and its worktree made in,
 * a real git repository by the real `readChildCheckout` and `makeChildWorktree`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeChildWorktree, readChildCheckout } from '../../src/mcp/child-checkout.ts';
import { type HubReply, connectHub } from '../../src/mcp/hub-client.ts';
import { parseCredentialFile } from '../../src/mcp/runtime-dir.ts';
import { SubagentHub, type SubagentHubDeps } from '../../src/mcp/subagent-hub.ts';

const FIXTURE = path.join(import.meta.dir, 'fixtures', 'delegated-daemon.ts');
const OWNER_KEY = 'owner-capability-for-tests';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A successful reply's result; a failed reply fails the test. */
function resultOf(reply: HubReply): Record<string, unknown> {
  if (!reply.ok) throw new Error(`the hub refused: ${reply.error}`);
  return reply.result;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function rig(
  mode = 'normal',
  over: Partial<SubagentHubDeps> | ((root: string) => Partial<SubagentHubDeps>) = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-hub-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hub\n');
  git('add', '.');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const incarnation = path.join(root, 'incarnation');
  fs.writeFileSync(incarnation, 'p|r1');
  const live = new Map<string, number>();
  const children: Array<ReturnType<typeof spawn>> = [];
  const hub = new SubagentHub({
    remiHome: home,
    startDelegated: async (_directory, _extra, launch) => {
      const stop = await launch.beforeSpawn?.();
      if (stop) return { ok: false, error: stop };
      const sessionId = crypto.randomUUID();
      const child = spawn(process.execPath, [FIXTURE, sessionId, incarnation, mode], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      const pid = child.pid as number;
      live.set(sessionId, pid);
      child.once('exit', () => live.delete(sessionId));
      launch.onSpawn(child, pid);
      if (mode === 'refuse-launch' && launch.role === 'child') {
        // As the real spawn does when its daemon exits before registering.
        await new Promise((resolve) => child.once('exit', resolve));
        return { ok: false, error: 'The session could not start.' };
      }
      return { ok: true, sessionId, port: 0 };
    },
    availableHarnesses: () => ['claude', 'codex'],
    liveSession: (id) => (live.has(id) ? { pid: live.get(id) as number } : null),
    ownerKey: () => OWNER_KEY,
    shimCommand: () => ({ command: process.execPath, args: [] }),
    ordinaryCodexHome: () => path.join(root, 'ordinary-codex'),
    ordinaryCodexHomes: () => [path.join(root, 'ordinary-codex'), path.join(root, 'profile-codex')],
    resolveRepository: async () => ({ ok: true, repository: repo, top: repo }),
    childCheckout: (repository, branch) => readChildCheckout(repository, branch),
    makeChildWorktree: (repository, commit, branch, directory, recheck) =>
      makeChildWorktree(repository, commit, branch, directory, recheck),
    // Nothing of the machine running the tests.
    claudeManagedPaths: [],
    codexManagedPaths: [],
    // The Claude user settings of this rig, not of whoever runs the tests.
    env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude-user') },
    log: () => {},
    ...(typeof over === 'function' ? over(root) : over),
  });
  cleanups.push(async () => {
    await hub.stop();
    for (const c of children) c.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { hub, home, repo, incarnation, root, children };
}

async function enroll(r: ReturnType<typeof rig>, extra: Record<string, unknown> = {}) {
  const owner = await connectHub(r.hub.socketPath as string, 'owner', OWNER_KEY);
  cleanups.push(() => owner.close());
  return owner.request(
    'enroll',
    { harness: 'claude', directory: r.repo, args: [], ...extra },
    20_000,
  );
}

function credentialOf(r: ReturnType<typeof rig>) {
  const dir = path.join(path.dirname(r.hub.socketPath as string), 'credentials');
  const files = fs.readdirSync(dir);
  const file = path.join(dir, files[0] as string);
  return { file, credential: parseCredentialFile(fs.readFileSync(file, 'utf8')) };
}

async function shim(r: ReturnType<typeof rig>) {
  const { credential } = credentialOf(r);
  if (!credential) throw new Error('no credential');
  const connection = await connectHub(
    r.hub.socketPath as string,
    'shim',
    credential.secret,
    credential.id,
  );
  cleanups.push(() => connection.close());
  return connection;
}

describe('SubagentHub', () => {
  test('the socket is 0600 in a 0700 directory; a wrong owner key is refused', async () => {
    const r = rig();
    await r.hub.start();
    const socket = r.hub.socketPath as string;
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(socket)).mode & 0o777).toBe(0o700);
    await expect(connectHub(socket, 'owner', 'wrong')).rejects.toThrow('owner proof refused');
  });

  test('a launch is bound to the spawned pid and its nonce', async () => {
    for (const mode of ['wrong-pid', 'wrong-nonce']) {
      const r = rig(mode, { leaseMs: 60_000 });
      await r.hub.start();
      const reply = await enroll(r);
      expect(reply.ok).toBe(false);
      expect(
        fs.readdirSync(path.join(path.dirname(r.hub.socketPath as string), 'credentials')),
      ).toEqual([]);
    }
  }, 30_000);

  test('the credential works for its live parent and dies with the lease', async () => {
    const r = rig('normal', { leaseMs: 1_500 });
    await r.hub.start();
    const reply = await enroll(r);
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    const { file } = credentialOf(r);
    const connection = await shim(r);
    const answer = await connection.request('read_messages', { agent_id: 'agt_nobody' }, 5_000);
    expect(answer).toEqual({ ok: false, error: 'no such agent' });
    await until(() => !fs.existsSync(file), 'the expired credential to be deleted');
    await until(() => connection.closed, 'the shim to be dropped');
    expect(fs.existsSync(file)).toBe(false);
  }, 30_000);

  test('a runtime change in the parent revokes its credential', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const { file, credential } = credentialOf(r);
    const connection = await shim(r);
    // Learning a runtime id for the first time is not a change; replacing one is.
    fs.writeFileSync(r.incarnation, 'p|r2');
    await until(() => connection.closed, 'the shim to be dropped');
    expect(fs.existsSync(file)).toBe(false);
    await expect(
      connectHub(r.hub.socketPath as string, 'shim', credential?.secret as Buffer, credential?.id),
    ).rejects.toThrow('credential refused');
  }, 30_000);

  test('the parent process exiting revokes its credential', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const { file } = credentialOf(r);
    r.children[0]?.kill('SIGKILL');
    await until(() => !fs.existsSync(file), 'the credential of the exited parent');
  }, 30_000);

  test('the host arguments reach the daemon over the channel, after the owner arguments', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r, { args: ['--model', 'opus'] })).ok).toBe(true);
    await until(() => fs.existsSync(`${r.incarnation}.hostArgs`), 'the recorded launch');
    const hostArgs = JSON.parse(fs.readFileSync(`${r.incarnation}.hostArgs`, 'utf8'));
    expect(hostArgs.slice(0, 3)).toEqual(['--model', 'opus', '--mcp-config']);
    expect(hostArgs).toHaveLength(4);
  }, 30_000);

  test('enrollment refuses arguments it cannot compare, and Codex parents unless enabled', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    for (const args of [['--allowedTools', 'Bash'], ['--permission-mode', 'auto'], ['prompt']]) {
      const reply = await enroll(r, { args });
      expect(reply.ok).toBe(false);
    }
    const codex = await enroll(r, {
      harness: 'codex',
      args: ['-a', 'on-request', '-s', 'read-only'],
    });
    expect(codex).toMatchObject({ ok: false });
    expect((codex as { error: string }).error).toContain('not enabled');
    expect(r.children).toHaveLength(0);
  }, 30_000);

  test('a Codex parent needs the verified, private, dedicated, unshared home', async () => {
    const r = rig('normal', (root) => ({
      leaseMs: 60_000,
      codexParentHome: path.join(root, 'dedicated-codex'),
    }));
    await runCodexHomeChecks(r, path.join(r.root, 'dedicated-codex'));
  }, 60_000);
});

/** The Codex parent home checks, against a rig whose verified home is `verified`. */
async function runCodexHomeChecks(r: ReturnType<typeof rig>, verified: string): Promise<void> {
  {
    await r.hub.start();
    const args = ['-a', 'on-request', '-s', 'read-only'];
    const ordinary = path.join(r.root, 'ordinary-codex');
    fs.mkdirSync(ordinary, { mode: 0o700 });
    const open = path.join(r.root, 'open-codex');
    fs.mkdirSync(open, { mode: 0o755 });
    fs.chmodSync(open, 0o755);
    const busy = path.join(r.root, 'busy-codex');
    fs.mkdirSync(path.join(busy, 'app-server-control'), { recursive: true, mode: 0o700 });
    fs.chmodSync(busy, 0o700);
    fs.writeFileSync(path.join(busy, 'app-server-control', 'app-server-control.sock'), '');
    for (const home of [undefined, ordinary, open, busy, path.join(r.root, 'missing')]) {
      const reply = await enroll(r, { harness: 'codex', args, codex_home: home });
      expect(reply.ok).toBe(false);
    }
    expect((await enroll(r, { harness: 'codex', args: ['-s', 'read-only'] })).ok).toBe(false);
    // Private and apart from the ordinary homes, but not the verified one.
    const other = path.join(r.root, 'other-codex');
    fs.mkdirSync(other, { mode: 0o700 });
    fs.chmodSync(other, 0o700);
    expect((await enroll(r, { harness: 'codex', args, codex_home: other })).ok).toBe(false);
    const dedicated = verified;
    fs.mkdirSync(dedicated, { mode: 0o700 });
    fs.chmodSync(dedicated, 0o700);
    // A rule in the parent's home would not reach its workers: not comparable.
    fs.mkdirSync(path.join(dedicated, 'rules'));
    fs.writeFileSync(
      path.join(dedicated, 'rules', 'x.rules'),
      'prefix_rule(pattern=["rm"], decision="forbidden")\n',
    );
    expect((await enroll(r, { harness: 'codex', args, codex_home: dedicated })).ok).toBe(false);
    fs.rmSync(path.join(dedicated, 'rules'), { recursive: true });
    const ok = await enroll(r, { harness: 'codex', args, codex_home: dedicated });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    await until(() => fs.existsSync(`${r.incarnation}.hostArgs`), 'the recorded launch');
    const hostArgs = JSON.parse(fs.readFileSync(`${r.incarnation}.hostArgs`, 'utf8')) as string[];
    expect(hostArgs.slice(0, 4)).toEqual(args);
    expect(hostArgs.filter((a) => a === '-c')).toHaveLength(2);
    expect(hostArgs.some((a) => a.startsWith('mcp_servers.remi.args='))).toBe(true);
    // One live parent per dedicated home.
    const again = await enroll(r, { harness: 'codex', args, codex_home: dedicated });
    expect(again.ok).toBe(false);
  }
}

describe('SubagentHub effects and their authority', () => {
  test('a verified Codex home inside a profile home is still refused', async () => {
    const r = rig('normal', (root) => ({
      leaseMs: 60_000,
      codexParentHome: path.join(root, 'profile-codex', 'inner'),
    }));
    await r.hub.start();
    const inner = path.join(r.root, 'profile-codex', 'inner');
    fs.mkdirSync(inner, { recursive: true, mode: 0o700 });
    fs.chmodSync(inner, 0o700);
    const reply = await enroll(r, {
      harness: 'codex',
      args: ['-a', 'on-request', '-s', 'read-only'],
      codex_home: inner,
    });
    expect(reply).toMatchObject({ ok: false });
    expect((reply as { error: string }).error).toContain('apart from every ordinary');
  }, 30_000);

  test('a parent is enrolled only at the top level of its checkout', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    fs.mkdirSync(path.join(r.repo, 'sub'));
    const reply = await enroll(r, { directory: path.join(r.repo, 'sub') });
    expect(reply).toMatchObject({ ok: false });
    expect((reply as { error: string }).error).toContain('top level');
    expect(r.children).toHaveLength(0);
  }, 30_000);

  test('right before a spawn, the parent daemon itself confirms its runtime', async () => {
    // The parent's poll never runs: only the hub's check can see the rotation.
    const r = rig('slow-poll', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const { file } = credentialOf(r);
    fs.writeFileSync(r.incarnation, 'p|r2');
    const reply = await connection.request('spawn_agent', { harness: 'claude' }, 20_000);
    // The check revokes the parent, which drops its shim before any answer.
    expect(reply).toEqual({ ok: false, error: 'hub connection lost' });
    // No worker process was started, and the credential is gone.
    expect(r.children).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(false);
  }, 30_000);

  test('close_agent and revoke answer once the worker is fenced; closed records are dropped', async () => {
    const r = rig('normal', { leaseMs: 60_000, closedRetentionMs: 300 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const spawned = await connection.request('spawn_agent', { harness: 'claude' }, 20_000);
    expect(spawned).toMatchObject({ ok: true, result: { outcome: 'accepted' } });
    const agentId = String(resultOf(spawned)['agent_id']);
    expect(r.hub.records).toEqual({ parents: 1, children: 1 });
    const closed = await connection.request('close_agent', { agent_id: agentId }, 20_000);
    expect(closed).toEqual({ ok: true, result: { closed: true, fenced: true } });
    await until(() => r.hub.records.children === 0, 'the closed record to be dropped');
    // Still idempotent after the record is gone.
    expect(await connection.request('close_agent', { agent_id: agentId }, 20_000)).toEqual({
      ok: true,
      result: { closed: true, fenced: true },
    });
    const read = await connection.request('read_messages', { agent_id: agentId }, 20_000);
    expect(read).toMatchObject({ ok: true, result: { closed: true } });

    const second = await connection.request('spawn_agent', { harness: 'claude' }, 20_000);
    expect(second).toMatchObject({ ok: true, result: { outcome: 'accepted' } });
    const owner = await connectHub(r.hub.socketPath as string, 'owner', OWNER_KEY);
    cleanups.push(() => owner.close());
    const parents = resultOf(await owner.request('list', {}, 5_000))['parents'] as Array<
      Record<string, unknown>
    >;
    const parentSession = parents[0]?.['session_id'];
    const revoked = await owner.request('revoke', { session_id: parentSession }, 20_000);
    expect(revoked).toEqual({
      ok: true,
      result: { revoked: true, workers: 1, fenced: 1, unconfirmed: 0 },
    });
    await until(
      () => r.hub.records.parents === 0 && r.hub.records.children === 0,
      'records dropped',
    );
  }, 60_000);

  test('send_message needs a stable request id', async () => {
    const r = rig('normal', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const spawned = await connection.request('spawn_agent', { harness: 'claude' }, 20_000);
    const agentId = String(resultOf(spawned)['agent_id']);
    const reply = await connection.request(
      'send_message',
      { agent_id: agentId, message: 'hello' },
      20_000,
    );
    expect(reply).toMatchObject({ ok: true, result: { outcome: 'refused', code: 'malformed' } });
  }, 30_000);

  test("an initial task that never finds the worker ready ends as expired on the worker's handle", async () => {
    const r = rig('never-ready', { leaseMs: 60_000, initialTaskWindowMs: 600 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const spawned = await connection.request(
      'spawn_agent',
      { harness: 'claude', task: 'first task' },
      20_000,
    );
    expect(spawned).toMatchObject({
      ok: true,
      result: { outcome: 'accepted', initial_task: 'pending' },
    });
    const agentId = String(resultOf(spawned)['agent_id']);
    let state = '';
    for (let i = 0; i < 50 && state !== 'expired'; i++) {
      const read = resultOf(
        await connection.request('read_messages', { agent_id: agentId }, 5_000),
      );
      state = String(read['initial_task']);
      if (state !== 'expired') await sleep(100);
    }
    expect(state).toBe('expired');
    const waited = await connection.request(
      'wait_agent',
      { agent_id: agentId, timeout_seconds: 0 },
      5_000,
    );
    expect(waited).toMatchObject({ ok: true, result: { initial_task: 'expired' } });
  }, 30_000);

  test("a revocation joins a concurrent close_agent's fence and counts the unconfirmed", async () => {
    const r = rig('slow-write', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const first = resultOf(await connection.request('spawn_agent', { harness: 'claude' }, 20_000));
    const second = resultOf(await connection.request('spawn_agent', { harness: 'claude' }, 20_000));
    // A write is running in the first worker, so its fence waits for it.
    const sending = connection.request(
      'send_message',
      { agent_id: first['agent_id'], message: 'hello', request_id: 'r1' },
      20_000,
    );
    await sleep(300);
    const closing = connection.request('close_agent', { agent_id: first['agent_id'] }, 20_000);
    await sleep(100);
    // The second worker is gone without the hub ending it: nothing can confirm its fence.
    const secondPid = r.children[2]?.pid as number;
    process.kill(secondPid, 'SIGKILL');
    await sleep(300);
    const owner = await connectHub(r.hub.socketPath as string, 'owner', OWNER_KEY);
    cleanups.push(() => owner.close());
    const parents = resultOf(await owner.request('list', {}, 5_000))['parents'] as Array<
      Record<string, unknown>
    >;
    const revoked = await owner.request(
      'revoke',
      { session_id: parents[0]?.['session_id'] },
      20_000,
    );
    // Both tracked workers are counted: the closing one joined (fenced once its write ended),
    // the gone one unconfirmed.
    expect(revoked).toEqual({
      ok: true,
      result: { revoked: true, workers: 2, fenced: 1, unconfirmed: 1 },
    });
    expect(second['outcome']).toBe('accepted');
    // The revocation dropped the parent's shim, so its own pending calls end with it.
    await Promise.all([sending, closing]);
  }, 60_000);

  test('an initial task on its way when the worker closes keeps its accepted outcome', async () => {
    const r = rig('slow-write', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const spawned = resultOf(
      await connection.request('spawn_agent', { harness: 'claude', task: 'first task' }, 20_000),
    );
    // The task's write is running (1.5 s) when the parent closes the worker.
    await sleep(300);
    expect(
      await connection.request('close_agent', { agent_id: spawned['agent_id'] }, 20_000),
    ).toMatchObject({ ok: true, result: { closed: true, fenced: true } });
    const read = resultOf(
      await connection.request('read_messages', { agent_id: spawned['agent_id'] }, 20_000),
    );
    expect(read).toMatchObject({ closed: true, initial_task: 'accepted' });
    const waited = resultOf(
      await connection.request(
        'wait_agent',
        { agent_id: spawned['agent_id'], timeout_seconds: 0 },
        20_000,
      ),
    );
    expect(waited).toMatchObject({ closed: true, initial_task: 'accepted' });
  }, 60_000);

  test('closure that kept an initial task from being sent reports closed', async () => {
    const r = rig('never-ready', { leaseMs: 60_000, initialTaskWindowMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const spawned = resultOf(
      await connection.request('spawn_agent', { harness: 'claude', task: 'first task' }, 20_000),
    );
    await sleep(300);
    await connection.request('close_agent', { agent_id: spawned['agent_id'] }, 20_000);
    const read = resultOf(
      await connection.request('read_messages', { agent_id: spawned['agent_id'] }, 20_000),
    );
    expect(read).toMatchObject({ closed: true, initial_task: 'closed' });
  }, 60_000);

  test("a worker daemon's refusal of its own launch reaches the parent as posture, with its reason", async () => {
    const r = rig('refuse-launch', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const connection = await shim(r);
    const refusedSpawn = await connection.request('spawn_agent', { harness: 'claude' }, 20_000);
    expect(refusedSpawn).toMatchObject({
      ok: true,
      result: {
        outcome: 'refused',
        code: 'posture',
        reason: 'the user Claude settings carry hooks',
      },
    });
    expect(r.hub.records).toEqual({ parents: 1, children: 0 });
  }, 30_000);
});

describe('SubagentHub, the Board (M2)', () => {
  const readJson = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const attentionOf = (file: string): Array<Record<string, unknown>> => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };

  async function delegated() {
    const r = rig('board', { leaseMs: 60_000 });
    await r.hub.start();
    expect((await enroll(r)).ok).toBe(true);
    const owner = await connectHub(r.hub.socketPath as string, 'owner', OWNER_KEY);
    cleanups.push(() => owner.close());
    const parents = resultOf(await owner.request('list', {}, 5_000))['parents'] as Array<
      Record<string, unknown>
    >;
    const parentSession = String(parents[0]?.['session_id']);
    const connection = await shim(r);
    const spawned = resultOf(
      await connection.request('spawn_agent', { harness: 'claude' }, 20_000),
    );
    const worker = String(spawned['session_id']);
    const agentId = String(spawned['agent_id']);
    return { r, owner, connection, parentSession, worker, agentId };
  }

  test('a worker learns its parent at bind; the owner takeover changes its Board state', async () => {
    const { r, owner, parentSession, worker } = await delegated();
    const board = `${r.incarnation}.board-${worker}`;
    await until(() => readJson(board) !== undefined, 'the bound board state');
    expect(readJson(board)).toEqual({ parentSessionId: parentSession, humanActive: false });
    // The parent is never a worker on the Board.
    expect(readJson(`${r.incarnation}.board-${parentSession}`) ?? null).toBeNull();
    await owner.request('takeover', { session_id: worker }, 10_000);
    await until(
      () => (readJson(board) as { humanActive?: boolean })?.humanActive === true,
      'the takeover state',
    );
    await owner.request('handback', { session_id: worker }, 10_000);
    await until(
      () => (readJson(board) as { humanActive?: boolean })?.humanActive === false,
      'the hand-back state',
    );
  }, 30_000);

  test('a permission card and a completed turn wake the parent once each; a failure does not', async () => {
    const { r, connection, parentSession, worker, agentId } = await delegated();
    const emit = `${r.incarnation}.emit-${worker}`;
    const attention = `${r.incarnation}.attention-${parentSession}`;
    const waiting = connection.request(
      'wait_agent',
      { agent_id: agentId, timeout_ms: 10_000 },
      20_000,
    );
    fs.appendFileSync(emit, 'question:q1\n');
    // The wait wakes on the permission record.
    expect(await waiting).toMatchObject({ ok: true });
    fs.appendFileSync(emit, 'question:q1\nfailed\ncompleted\n');
    await until(() => attentionOf(attention).length >= 2, 'two attention events');
    await sleep(300);
    const events = attentionOf(attention);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      sessionId: worker,
      reason: 'permission',
      eventId: 'permission:q1',
    });
    expect(events[1]).toMatchObject({ sessionId: worker, reason: 'completed' });
    // The worker's own Board file is never told: attention goes to the parent only.
    expect(attentionOf(`${r.incarnation}.attention-${worker}`)).toEqual([]);
    // The mailbox carries one permission record, identity and kind only.
    const read = resultOf(await connection.request('read_messages', { agent_id: agentId }, 5_000));
    const entries = (read['entries'] ?? []) as Array<Record<string, unknown>>;
    const marks = entries.filter((entry) => entry['kind'] === 'attention');
    expect(marks).toHaveLength(1);
    expect(Object.keys(marks[0] ?? {}).sort()).toEqual(['at', 'kind', 'reason', 'seq']);
  }, 30_000);

  test('a closed delegation wakes nobody', async () => {
    const { r, connection, parentSession, worker, agentId } = await delegated();
    const board = `${r.incarnation}.board-${worker}`;
    await until(() => readJson(board) !== undefined, 'the bound board state');
    await connection.request('close_agent', { agent_id: agentId }, 20_000);
    // The orphaned worker clears its Board state and stays an ordinary session.
    await until(() => readJson(board) === null, 'the cleared board state');
    fs.appendFileSync(`${r.incarnation}.emit-${worker}`, 'question:q9\ncompleted\n');
    await sleep(500);
    expect(attentionOf(`${r.incarnation}.attention-${parentSession}`)).toEqual([]);
  }, 30_000);
});
