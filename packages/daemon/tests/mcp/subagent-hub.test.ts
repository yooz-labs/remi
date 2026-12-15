/**
 * M1 hub authority, at the hub's own boundary: a real `SubagentHub` on a real Unix socket, real
 * shim and owner clients (`connectHub`), and real IPC children running the daemon side of the
 * channel (`fixtures/delegated-daemon.ts`), so binding, lease expiry and runtime-change
 * revocation run exactly as in a session daemon. The spawn itself is the only thing the test
 * provides: it starts the fixture instead of a whole session daemon.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { connectHub } from '../../src/mcp/hub-client.ts';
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

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function rig(mode = 'normal', over: Partial<SubagentHubDeps> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-hub-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const incarnation = path.join(root, 'incarnation');
  fs.writeFileSync(incarnation, 'p|r1');
  const live = new Map<string, number>();
  const children: Array<ReturnType<typeof spawn>> = [];
  const hub = new SubagentHub({
    remiHome: home,
    startDelegated: async (_directory, _extra, launch) => {
      const sessionId = crypto.randomUUID();
      const child = spawn(process.execPath, [FIXTURE, sessionId, incarnation, mode], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      const pid = child.pid as number;
      live.set(sessionId, pid);
      child.once('exit', () => live.delete(sessionId));
      launch.onSpawn(child, pid);
      return { ok: true, sessionId, port: 0 };
    },
    availableHarnesses: () => ['claude', 'codex'],
    liveSession: (id) => (live.has(id) ? { pid: live.get(id) as number } : null),
    ownerKey: () => OWNER_KEY,
    shimCommand: () => ({ command: process.execPath, args: [] }),
    ordinaryCodexHome: () => path.join(root, 'ordinary-codex'),
    resolveRepository: async () => ({ ok: true, repository: repo }),
    log: () => {},
    ...over,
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

  test('a Codex parent needs a private, dedicated, unshared home', async () => {
    const r = rig('normal', { leaseMs: 60_000, codexParents: true });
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
    const dedicated = path.join(r.root, 'dedicated-codex');
    fs.mkdirSync(dedicated, { mode: 0o700 });
    fs.chmodSync(dedicated, 0o700);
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
  }, 60_000);
});
