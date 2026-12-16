/**
 * M1 interactive subagents, black box: a REAL hub (`cli.ts serve`) in an isolated `$HOME`, the
 * REAL owner command (`entry.ts subagents`), the REAL MCP stdio shim started from the parent's
 * own `--mcp-config` descriptor, and REAL child session daemons spawned by the hub with their
 * private IPC channel.
 *
 * The agents are fake `claude` and `codex` executables first on PATH, as in the hub create tests:
 * each records its argv, cwd, whole environment, whether descriptor 3 is open, and every line
 * typed into its terminal. The test plays Claude's hooks (an `idle_prompt` notification, a
 * `Stop`) by posting them to the worker's own hook server, as Claude does. Codex's shared
 * app-server is the `FakeAppServer` fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '../../src/config/config.ts';
import {
  AGY_ACP_RECEIPT_RELATIVE,
  AGY_SETTINGS_RELATIVE,
  AGY_SIGN_IN_TOKEN_RELATIVE,
  buildAcpEnv,
  buildAcpReceipt,
  fileSha256,
  writeAcpReceipt,
} from '../../src/harness/agy/acp-qualification.ts';
import { FakeAppServer } from '../helpers/fake-app-server.ts';
import {
  type HubHandle,
  cleanupHub,
  isolatedEnv,
  pollUntil,
  spawnHub,
} from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const ENTRY = path.resolve(import.meta.dir, '../../src/entry.ts');
/** A3b: the ACP protocol fixture stands in for agy, pinned by a receipt like a qualified binary. */
const AGY_FIXTURE = path.resolve(import.meta.dir, '../harness/agy/fixtures/fake-agy-acp.ts');

// The descriptor 3 probe uses `true`, a regular builtin: a redirection error on the special
// builtin `:` makes dash (Linux `/bin/sh`) exit with status 2 before `argv` is written.
const FAKE_AGENT = (name: string) => `#!/bin/sh
d="$FAKE_DIR/${name}-$$"
mkdir -p "$d"
for a in "$@"; do printf '%s\\n' "$a"; done > "$d/argv.tmp"
pwd -P > "$d/cwd"
env > "$d/env"
if { true >&3; } 2>/dev/null; then echo open > "$d/fd3"; else echo closed > "$d/fd3"; fi
mv "$d/argv.tmp" "$d/argv"
stty -echo 2>/dev/null
while IFS= read -r line; do printf '%s\\n' "$line" >> "$d/stdin"; done
`;

interface Agent {
  readonly dir: string;
  readonly pid: number;
  readonly argv: string[];
  readonly cwd: string;
  readonly env: string;
  readonly fd3: string;
  stdin(): string[];
}

interface Rig {
  hub: HubHandle;
  server: FakeAppServer;
  fake: string;
  repo: string;
  env: Record<string, string | undefined>;
  log: { text: string };
  /** A3b: the owner-provisioned (here, test-made) strict agy home the hub's ACP launches use. */
  agyHome: string;
}

let rig: Rig;
const shims: McpClient[] = [];

function agents(name: 'claude' | 'codex'): Agent[] {
  if (!fs.existsSync(rig.fake)) return [];
  return fs
    .readdirSync(rig.fake)
    .filter((d) => d.startsWith(`${name}-`) && fs.existsSync(path.join(rig.fake, d, 'argv')))
    .map((d) => {
      const dir = path.join(rig.fake, d);
      const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
      return {
        dir,
        pid: Number(d.split('-')[1]),
        argv: read('argv')
          .split('\n')
          .filter((l, i, a) => !(i === a.length - 1 && l === '')),
        cwd: read('cwd').trim(),
        env: read('env'),
        fd3: read('fd3').trim(),
        stdin: () =>
          fs.existsSync(path.join(dir, 'stdin'))
            ? read('stdin')
                .split('\n')
                .filter((l) => l !== '')
            : [],
      };
    });
}

function agentIn(directory: string, name: 'claude' | 'codex' = 'claude'): Agent | undefined {
  const real = fs.realpathSync(directory);
  return agents(name).find((a) => a.cwd === real);
}

async function waitForAgent(
  directory: string,
  name: 'claude' | 'codex' = 'claude',
): Promise<Agent> {
  await pollUntil(() => agentIn(directory, name) !== undefined, 20_000, `the ${name} worker`);
  return agentIn(directory, name) as Agent;
}

function liveEntries(): Array<{
  sessionId: string;
  pid: number;
  hookPort: number;
  wsPort: number;
}> {
  const dir = path.join(rig.hub.home, '.remi', 'live-sessions');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

async function owner(...words: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(['bun', ENTRY, 'subagents', ...words], {
    cwd: rig.hub.work,
    env: rig.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function enroll(
  ...args: string[]
): Promise<{ sessionId: string; agent: Agent; descriptor: string }> {
  const before = new Set(agents('claude').map((a) => a.pid));
  const result = await owner('enroll', '--dir', rig.repo, '--', ...args);
  expect(result.code, `${result.err}\n${rig.log.text.slice(-2000)}`).toBe(0);
  const sessionId = JSON.parse(result.out).session_id as string;
  let agent: Agent | undefined;
  await pollUntil(
    () => {
      agent = agents('claude').find((a) => !before.has(a.pid) && a.argv.includes('--mcp-config'));
      return agent !== undefined;
    },
    20_000,
    'the parent agent',
  );
  const found = agent as Agent;
  const descriptor = found.argv[found.argv.indexOf('--mcp-config') + 1] as string;
  return { sessionId, agent: found, descriptor };
}

async function postHook(
  sessionId: string,
  claudeSessionId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const entry = liveEntries().find((e) => e.sessionId === sessionId);
  if (!entry) throw new Error('no live entry for the worker');
  const response = await fetch(`http://127.0.0.1:${entry.hookPort}/hooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: claudeSessionId,
      transcript_path: '',
      cwd: '/',
      permission_mode: 'default',
      ...payload,
    }),
  });
  expect(response.status).toBe(200);
}

const claudeIdOf = (agent: Agent): string =>
  agent.argv[agent.argv.indexOf('--session-id') + 1] as string;

class McpClient {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, (m: Record<string, unknown>) => void>();
  readonly stderr = { text: '' };

  constructor(command: string, args: string[]) {
    const proc = Bun.spawn([command, ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: rig.env,
    });
    this.proc = proc;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        this.buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const nl = this.buffer.indexOf('\n');
          if (nl < 0) break;
          const message = JSON.parse(this.buffer.slice(0, nl));
          this.buffer = this.buffer.slice(nl + 1);
          this.waiting.get(message.id)?.(message);
        }
      }
    })();
    void (async () => {
      this.stderr.text = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
    })();
    shims.push(this);
  }

  static fromDescriptor(descriptor: string): McpClient {
    const config = JSON.parse(fs.readFileSync(descriptor, 'utf8')).mcpServers.remi;
    return new McpClient(config.command, config.args);
  }

  rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as import('bun').FileSink;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 60_000);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      stdin.flush();
    });
  }

  async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; value: Record<string, unknown>; text: string }> {
    const reply = (await this.rpc('tools/call', { name, arguments: args })) as {
      result?: { isError: boolean; content: Array<{ text: string }> };
      error?: { message: string };
    };
    if (!reply.result) return { isError: true, value: {}, text: reply.error?.message ?? '' };
    const text = reply.result.content[0]?.text ?? '';
    let value: Record<string, unknown> = {};
    try {
      value = JSON.parse(text);
    } catch {
      // an error text
    }
    return { isError: reply.result.isError, value, text };
  }

  kill(): void {
    this.proc.kill();
  }
}

function killAll(): void {
  for (const e of liveEntries()) {
    try {
      process.kill(e.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  for (const a of [...agents('claude'), ...agents('codex')]) {
    try {
      process.kill(a.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
}

beforeAll(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-m1-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-m1-work-'));
  const repo = path.join(work, 'repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'subagents\n');
  git('add', '.');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const bin = path.join(home, 'fake-bin');
  const fake = path.join(home, 'fake-agents');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(fake, { recursive: true });
  for (const name of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, name), FAKE_AGENT(name), { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'sh-path'), '#!/bin/sh\necho "$PATH"\n', { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
  // A3b: agy over ACP, qualified the way the daemon reads it: a strict home outside $HOME holding
  // settings and a sign-in token, `[agy] hub_backend = "acp"`, and a 0600 receipt pinning `agy`.
  const agyHome = fs.realpathSync(fs.mkdtempSync(path.join(work, 'agy-home-')));
  fs.chmodSync(agyHome, 0o700);
  fs.mkdirSync(path.join(agyHome, path.dirname(AGY_SETTINGS_RELATIVE)), { recursive: true });
  fs.writeFileSync(path.join(agyHome, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"}\n');
  fs.writeFileSync(path.join(agyHome, AGY_SIGN_IN_TOKEN_RELATIVE), 'fake-token', { mode: 0o600 });
  const agy = path.join(bin, 'agy');
  fs.writeFileSync(agy, `#!/bin/sh\nexec '${process.execPath}' '${AGY_FIXTURE}' "$@"\n`, {
    mode: 0o755,
  });
  fs.mkdirSync(path.join(home, '.remi'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.remi', 'config.toml'),
    `[agy]\nhub_backend = "acp"\nacp_home = "${agyHome}"\n`,
  );
  writeAcpReceipt(
    path.join(home, '.remi', AGY_ACP_RECEIPT_RELATIVE),
    buildAcpReceipt({
      binary: { path: fs.realpathSync(agy), sha256: fileSha256(agy), version: 'fixture' },
      home: agyHome,
      settingsSha256: fileSha256(path.join(agyHome, AGY_SETTINGS_RELATIVE)),
      settings: { toolPermission: 'strict' },
      userConfig: {},
      envKeys: Object.keys(buildAcpEnv(process.env, agyHome, '/t')).sort(),
      qualifiedAt: new Date().toISOString(),
    }),
  );
  const server = FakeAppServer.start();
  const port = await reserveRange(20, 50, DEFAULT_CONFIG.daemon.bind);
  const overrides = {
    PATH: `${bin}:/usr/bin:/bin`,
    SHELL: path.join(bin, 'sh-path'),
    FAKE_DIR: fake,
    CODEX_HOME: server.codexHome,
    REMI_PORT: String(port),
  };
  const hub = await spawnHub({ home, work }, overrides, undefined, port);
  const log = { text: '' };
  for (const stream of [hub.proc.stdout, hub.proc.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream as ReadableStream<Uint8Array>) {
        log.text += decoder.decode(chunk, { stream: true });
      }
    })().catch(() => {});
  }
  rig = { hub, server, fake, repo, env: isolatedEnv(home, overrides), log, agyHome };
}, 30_000);

afterAll(async () => {
  for (const shim of shims) shim.kill();
  killAll();
  // A graceful stop runs the hub's own cleanup (credentials, descriptors, its /tmp fallback).
  rig.hub.proc.kill('SIGTERM');
  await Promise.race([rig.hub.proc.exited, new Promise((r) => setTimeout(r, 5_000))]);
  await cleanupHub(rig.hub);
  await rig.server.stop();
}, 30_000);

describe('interactive subagents through the hub, the shim and the private channel', () => {
  let parent: { sessionId: string; agent: Agent; descriptor: string };
  let mcp: McpClient;
  let worker: { agentId: string; sessionId: string; directory: string; agent: Agent };
  let credentialText: string;

  test('enrollment launches the parent with a private descriptor and credential', async () => {
    parent = await enroll('--permission-mode', 'default');
    // Outside the checkout, in an owner-only directory (under ~/.remi/subagents, or its per-home
    // /tmp fallback when that socket path would be too long).
    expect(parent.descriptor.startsWith(rig.repo)).toBe(false);
    expect(path.basename(path.dirname(parent.descriptor))).toBe('launch');
    expect(fs.statSync(path.dirname(parent.descriptor)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(parent.descriptor).mode & 0o777).toBe(0o600);
    const config = JSON.parse(fs.readFileSync(parent.descriptor, 'utf8')).mcpServers.remi;
    expect(config.args).toContain('--internal-mcp-stdio');
    const credentialPath = config.args[config.args.indexOf('--credential') + 1];
    expect(fs.statSync(credentialPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(credentialPath)).mode & 0o777).toBe(0o700);
    credentialText = fs.readFileSync(credentialPath, 'utf8');
    const secret = credentialText.split('\n')[2] as string;
    // The value is in the file only: not in argv, the environment or the descriptor.
    expect(secret).toHaveLength(43);
    expect(parent.agent.argv.join(' ')).not.toContain(secret);
    expect(parent.agent.env).not.toContain(secret);
    expect(fs.readFileSync(parent.descriptor, 'utf8')).not.toContain(secret);
    // The harness inherits neither the hub channel's descriptor nor its environment marker.
    expect(parent.agent.fd3).toBe('closed');
    expect(parent.agent.env).not.toContain('NODE_CHANNEL_FD');
    // The parent's own arguments stay; the descriptor comes after them.
    expect(parent.agent.argv.slice(0, 4)).toEqual([
      '--permission-mode',
      'default',
      '--mcp-config',
      parent.descriptor,
    ]);
  }, 60_000);

  test('the shim speaks MCP and offers exactly the five tools', async () => {
    mcp = McpClient.fromDescriptor(parent.descriptor);
    const init = await mcp.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect((init['result'] as Record<string, unknown>)['protocolVersion']).toBe('2025-06-18');
    const list = (await mcp.rpc('tools/list', {}))['result'] as { tools: Array<{ name: string }> };
    expect(list.tools.map((t) => t.name)).toEqual([
      'spawn_agent',
      'send_message',
      'read_messages',
      'wait_agent',
      'close_agent',
    ]);
    const unknown = await mcp.rpc('tools/call', { name: 'answer_permission', arguments: {} });
    expect(unknown['error']).toBeDefined();
  }, 30_000);

  test('spawn_agent starts an ordinary worker session in a fresh worktree, isolated from the parent', async () => {
    const spawned = await mcp.call('spawn_agent', { harness: 'claude', task: 'hello worker' });
    expect(spawned.isError, spawned.text).toBe(false);
    expect(spawned.value['outcome']).toBe('accepted');
    const directory = spawned.value['directory'] as string;
    expect(directory).toContain(`${path.sep}remi-worktrees${path.sep}`);
    expect(fs.existsSync(path.join(directory, 'README.md'))).toBe(true);
    const a = await waitForAgent(directory);
    worker = {
      agentId: spawned.value['agent_id'] as string,
      sessionId: spawned.value['session_id'] as string,
      directory,
      agent: a,
    };
    expect(a.argv.slice(0, 2)).toEqual(['--permission-mode', 'default']);
    expect(a.argv).not.toContain('--mcp-config');
    expect(a.fd3).toBe('closed');
    expect(a.env).not.toContain('NODE_CHANNEL_FD');
    expect(a.env).not.toContain(credentialText.split('\n')[2] as string);
    // An ordinary live session.
    expect(liveEntries().some((e) => e.sessionId === worker.sessionId)).toBe(true);
  }, 60_000);

  test('the first task waits for a positive idle observation, then goes through the inbox', async () => {
    await new Promise((r) => setTimeout(r, 2_500));
    expect(worker.agent.stdin()).toEqual([]);
    await postHook(worker.sessionId, claudeIdOf(worker.agent), {
      hook_event_name: 'Notification',
      notification_type: 'idle_prompt',
      message: 'Claude is waiting for your input',
    });
    await pollUntil(() => worker.agent.stdin().length === 1, 10_000, 'the first task');
    expect(worker.agent.stdin()).toEqual(['hello worker']);
    const read = await mcp.call('read_messages', { agent_id: worker.agentId });
    const entries = read.value['entries'] as Array<Record<string, unknown>>;
    expect(
      entries.some(
        (e) => e['kind'] === 'input' && e['sender'] === 'agent' && e['text'] === 'hello worker',
      ),
    ).toBe(true);
  }, 30_000);

  test('a send is busy until the turn ends; a repeated request id is written once', async () => {
    const busy = await mcp.call('send_message', {
      agent_id: worker.agentId,
      message: 'too soon',
      request_id: 'r-1',
    });
    expect(busy.value).toEqual({ outcome: 'refused', code: 'busy' });
    const before = await mcp.call('read_messages', { agent_id: worker.agentId });
    const cursor = before.value['cursor'] as string;
    const waiting = mcp.call('wait_agent', {
      agent_id: worker.agentId,
      cursor,
      timeout_seconds: 20,
    });
    await postHook(worker.sessionId, claudeIdOf(worker.agent), {
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'first turn done',
    });
    expect((await waiting).value['ready']).toBe(true);
    const after = await mcp.call('read_messages', { agent_id: worker.agentId, cursor });
    const entries = after.value['entries'] as Array<Record<string, unknown>>;
    expect(entries.some((e) => e['kind'] === 'turn' && e['text'] === 'first turn done')).toBe(true);
    const [one, two] = await Promise.all([
      mcp.call('send_message', {
        agent_id: worker.agentId,
        message: 'second task',
        request_id: 'r-2',
      }),
      mcp.call('send_message', {
        agent_id: worker.agentId,
        message: 'second task',
        request_id: 'r-2',
      }),
    ]);
    expect(one.value).toEqual({ outcome: 'accepted', method: 'pty' });
    expect(two.value).toEqual(one.value);
    await pollUntil(() => worker.agent.stdin().length === 2, 10_000, 'the second task');
    await new Promise((r) => setTimeout(r, 300));
    expect(worker.agent.stdin()).toEqual(['hello worker', 'second task']);
  }, 60_000);

  test('a wait is bounded and a malformed message is refused', async () => {
    const read = await mcp.call('read_messages', { agent_id: worker.agentId });
    const t0 = Date.now();
    const waited = await mcp.call('wait_agent', {
      agent_id: worker.agentId,
      cursor: read.value['cursor'],
      timeout_seconds: 1,
    });
    expect(waited.value['ready']).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5_000);
    for (const message of ['two\nlines', '/clear', '!ls']) {
      const refused = await mcp.call('send_message', { agent_id: worker.agentId, message });
      expect(refused.value['outcome']).toBe('refused');
    }
    const foreign = await mcp.call('read_messages', { agent_id: 'agt_not-mine' });
    expect(foreign.isError).toBe(true);
  }, 30_000);

  test('owner takeover pauses agent input; hand-back resumes it', async () => {
    const take = await owner('takeover', worker.sessionId);
    expect(take.code, take.err).toBe(0);
    await postHook(worker.sessionId, claudeIdOf(worker.agent), {
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'second turn done',
    });
    const refused = await mcp.call('send_message', {
      agent_id: worker.agentId,
      message: 'blocked',
      request_id: 'r-blocked',
    });
    expect(refused.value).toEqual({ outcome: 'refused', code: 'human_active' });
    const back = await owner('handback', worker.sessionId);
    expect(back.code, back.err).toBe(0);
    // Hand-back makes any earlier readiness stale: the worker must be seen idle again.
    await postHook(worker.sessionId, claudeIdOf(worker.agent), {
      hook_event_name: 'Notification',
      notification_type: 'idle_prompt',
      message: 'Claude is waiting for your input',
    });
    await new Promise((r) => setTimeout(r, 300));
    const sent = await mcp.call('send_message', {
      agent_id: worker.agentId,
      message: 'after hand-back',
      request_id: 'r-after',
    });
    expect(sent.value).toEqual({ outcome: 'accepted', method: 'pty' });
    await pollUntil(() => worker.agent.stdin().includes('after hand-back'), 10_000, 'the line');
    expect(worker.agent.stdin()).not.toContain('blocked');
  }, 60_000);

  test('a foreign credential is refused; a second live shim on one credential is refused', async () => {
    const config = JSON.parse(fs.readFileSync(parent.descriptor, 'utf8')).mcpServers.remi;
    const args = [...config.args] as string[];
    const credentialPath = args[args.indexOf('--credential') + 1] as string;
    const forged = path.join(path.dirname(path.dirname(parent.descriptor)), 'forged.cred');
    const [header, id] = credentialText.split('\n');
    fs.writeFileSync(forged, `${header}\n${id}\n${randomBytes(32).toString('base64url')}\n`, {
      mode: 0o600,
    });
    args[args.indexOf(credentialPath)] = forged;
    const foreign = new McpClient(config.command, args);
    const refused = await foreign.call('read_messages', { agent_id: worker.agentId });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('credential refused');
    // The real credential while the first shim holds it: refused, never shared.
    const second = McpClient.fromDescriptor(parent.descriptor);
    const inUse = await second.call('read_messages', { agent_id: worker.agentId });
    expect(inUse.isError).toBe(true);
    expect(inUse.text).toContain('credential in use');
    // A credential file anyone else could read is refused by the shim before it connects.
    fs.chmodSync(forged, 0o644);
    const loose = new McpClient(config.command, args);
    expect((await loose.call('read_messages', { agent_id: worker.agentId })).isError).toBe(true);
    fs.rmSync(forged);
  }, 30_000);

  test('posture is checked before any allocation, and the cap counts reservations', async () => {
    const planned = await enroll('--permission-mode', 'plan');
    const plannedMcp = McpClient.fromDescriptor(planned.descriptor);
    const worktrees = path.join(path.dirname(rig.repo), 'remi-worktrees');
    const before = fs.readdirSync(worktrees).length;
    const agentsBefore = agents('claude').length;
    const refused = await plannedMcp.call('spawn_agent', { harness: 'claude' });
    expect(refused.value['code']).toBe('posture');
    expect(fs.readdirSync(worktrees).length).toBe(before);
    expect(agents('claude').length).toBe(agentsBefore);

    // Four live or starting workers per parent: the first worker plus three more; a fifth is refused.
    const results = await Promise.all(
      Array.from({ length: 4 }, () => mcp.call('spawn_agent', { harness: 'claude' })),
    );
    const outcomes = results.map((r) => r.value['outcome'] ?? r.value['code']);
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(3);
    expect(results.filter((r) => r.value['code'] === 'limit')).toHaveLength(1);
    for (const r of results) {
      if (r.value['outcome'] === 'accepted') {
        await mcp.call('close_agent', { agent_id: r.value['agent_id'] });
      }
    }
  }, 120_000);

  test('a Codex worker gets the host posture and nothing of the parent', async () => {
    const spawned = await mcp.call('spawn_agent', { harness: 'codex' });
    expect(spawned.value['outcome'], spawned.text).toBe('accepted');
    const a = await waitForAgent(spawned.value['directory'] as string, 'codex');
    expect(a.argv.slice(0, 5)).toEqual([
      '--no-alt-screen',
      '--ask-for-approval',
      'on-request',
      '--sandbox',
      'read-only',
    ]);
    expect(a.argv.join(' ')).not.toContain('mcp_servers');
    expect(a.fd3).toBe('closed');
    expect(a.env).not.toContain('NODE_CHANNEL_FD');
    await mcp.call('close_agent', { agent_id: spawned.value['agent_id'] });
  }, 60_000);

  test('a worker whose checkout would carry an allow rule its parent lacks is refused before allocation', async () => {
    const git = (...a: string[]) =>
      spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], {
        cwd: rig.repo,
        stdio: 'ignore',
      });
    const settings = path.join(rig.repo, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ['Bash(curl:*)'] } }));
    git('add', '.claude/settings.json');
    git('commit', '-qm', 'allow curl');
    // The parent's own checkout does not carry it (an uncommitted edit); a new worktree would.
    fs.writeFileSync(settings, '{}');
    const worktrees = path.join(path.dirname(rig.repo), 'remi-worktrees');
    const before = fs.readdirSync(worktrees).length;
    const agentsBefore = agents('claude').length;
    const refused = await mcp.call('spawn_agent', { harness: 'claude' });
    expect(refused.value['code'], refused.text).toBe('posture');
    expect(String(refused.value['reason'])).toContain('allow rules');
    expect(fs.readdirSync(worktrees).length).toBe(before);
    expect(agents('claude').length).toBe(agentsBefore);
    git('checkout', '--', '.claude/settings.json');
    git('rm', '-q', '.claude/settings.json');
    git('commit', '-qm', 'drop it');
  }, 60_000);

  test('a made worktree that differs from its commit is refused before a port; it stays', async () => {
    // A checkout hook writes an environment override into every new worktree.
    const hook = path.join(rig.repo, '.git', 'hooks', 'post-checkout');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(
      hook,
      '#!/bin/sh\nmkdir -p .claude && printf \'{"env":{"X":"1"}}\' > .claude/settings.local.json\n',
      { mode: 0o755 },
    );
    try {
      const worktrees = path.join(path.dirname(rig.repo), 'remi-worktrees');
      const before = fs.readdirSync(worktrees).length;
      const agentsBefore = agents('claude').length;
      const refused = await mcp.call('spawn_agent', { harness: 'claude' });
      expect(refused.value['code'], refused.text).toBe('posture');
      expect(String(refused.value['reason'])).toContain('environment override');
      // The worktree was made and stays (ADR 0036); no worker process started.
      expect(fs.readdirSync(worktrees).length).toBe(before + 1);
      expect(agents('claude').length).toBe(agentsBefore);
    } finally {
      fs.rmSync(hook, { force: true });
    }
  }, 60_000);

  test("a Codex worker's MCP servers are off for its launch; an allowing rule in its home refuses it", async () => {
    const home = rig.server.codexHome;
    fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.docs]\ncommand = "docs"\n');
    const spawned = await mcp.call('spawn_agent', { harness: 'codex' });
    expect(spawned.value['outcome'], spawned.text).toBe('accepted');
    const a = await waitForAgent(spawned.value['directory'] as string, 'codex');
    const at = a.argv.indexOf('mcp_servers.docs.enabled=false');
    expect(at).toBeGreaterThan(0);
    expect(a.argv[at - 1]).toBe('-c');
    expect((await mcp.call('close_agent', { agent_id: spawned.value['agent_id'] })).value).toEqual({
      closed: true,
      fenced: true,
    });
    fs.rmSync(path.join(home, 'config.toml'));
    fs.mkdirSync(path.join(home, 'rules'));
    fs.writeFileSync(
      path.join(home, 'rules', 'default.rules'),
      'prefix_rule(pattern=["curl"], decision="allow")\n',
    );
    const refused = await mcp.call('spawn_agent', { harness: 'codex' });
    expect(refused.value['code'], refused.text).toBe('posture');
    fs.rmSync(path.join(home, 'rules'), { recursive: true });
  }, 60_000);

  test('an agy ACP worker: the hub sends to it, confirmed by agy settling the prompt (A3b)', async () => {
    const agyPrompts = (): string[] => {
      const file = path.join(rig.agyHome, '.fake-agy', 'frames.jsonl');
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((f) => f['method'] === 'session/prompt')
        .map((f) =>
          (f['params'] as { prompt: { text: string }[] }).prompt.map((b) => b.text).join(''),
        );
    };
    const spawned = await mcp.call('spawn_agent', { harness: 'agy' });
    expect(spawned.value['outcome'], `${spawned.text}\n${rig.log.text.slice(-2000)}`).toBe(
      'accepted',
    );
    const agentId = spawned.value['agent_id'] as string;
    const sendOnce = (message: string, requestId: string) =>
      mcp.call('send_message', { agent_id: agentId, message, request_id: requestId });
    // The worker reports ready once its ACP session is set up; until then a send is refused.
    let sent = await sendOnce('hello agy worker', 'agy-1');
    for (let i = 0; i < 100 && sent.value['outcome'] === 'refused'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      sent = await sendOnce('hello agy worker', 'agy-1');
    }
    expect(sent.value, sent.text).toEqual({ outcome: 'accepted', method: 'session/prompt' });
    expect(agyPrompts()).toEqual(['hello agy worker']);
    const read = await mcp.call('read_messages', { agent_id: agentId });
    const entries = read.value['entries'] as Array<Record<string, unknown>>;
    expect(
      entries.some(
        (e) => e['kind'] === 'input' && e['sender'] === 'agent' && e['text'] === 'hello agy worker',
      ),
    ).toBe(true);
    // A repeated request id is never written twice.
    expect((await sendOnce('hello agy worker', 'agy-1')).value).toEqual(sent.value);
    expect(agyPrompts()).toEqual(['hello agy worker']);
    expect((await mcp.call('close_agent', { agent_id: agentId })).value).toEqual({
      closed: true,
      fenced: true,
    });
  }, 90_000);

  test('close_agent ends the delegation, idempotently; the session stays for the human', async () => {
    // Answered once the worker confirmed it is fenced.
    const closed = await mcp.call('close_agent', { agent_id: worker.agentId });
    expect(closed.value).toEqual({ closed: true, fenced: true });
    expect((await mcp.call('close_agent', { agent_id: worker.agentId })).value).toEqual({
      closed: true,
      fenced: true,
    });
    const read = await mcp.call('read_messages', { agent_id: worker.agentId });
    expect(read.value['closed']).toBe(true);
    const send = await mcp.call('send_message', {
      agent_id: worker.agentId,
      message: 'late',
      request_id: 'r-late',
    });
    expect(send.value['outcome']).toBe('refused');
    expect(liveEntries().some((e) => e.sessionId === worker.sessionId)).toBe(true);
  }, 30_000);

  test('owner revocation and parent exit revoke the credential; workers stay live', async () => {
    const extra = await mcp.call('spawn_agent', { harness: 'claude' });
    expect(extra.value['outcome']).toBe('accepted');
    const config = JSON.parse(fs.readFileSync(parent.descriptor, 'utf8')).mcpServers.remi;
    const credentialPath = config.args[config.args.indexOf('--credential') + 1];
    const revoked = await owner('revoke', parent.sessionId);
    expect(revoked.code, revoked.err).toBe(0);
    // Answered once every worker still delegated confirmed its fence.
    // Every tracked worker's fence is joined (those closed earlier in this file included).
    const counts = JSON.parse(revoked.out);
    expect(counts).toMatchObject({ revoked: true, unconfirmed: 0 });
    expect(counts.workers).toBeGreaterThanOrEqual(1);
    expect(counts.fenced).toBe(counts.workers);
    expect(fs.existsSync(credentialPath)).toBe(false);
    expect(fs.existsSync(parent.descriptor)).toBe(false);
    const after = await mcp.call('read_messages', { agent_id: extra.value['agent_id'] });
    expect(after.isError).toBe(true);
    expect(liveEntries().some((e) => e.sessionId === extra.value['session_id'])).toBe(true);

    // A parent whose daemon exits loses its credential.
    const second = await enroll();
    const secondConfig = JSON.parse(fs.readFileSync(second.descriptor, 'utf8')).mcpServers.remi;
    const secondCredential = secondConfig.args[secondConfig.args.indexOf('--credential') + 1];
    expect(fs.existsSync(secondCredential)).toBe(true);
    const entry = liveEntries().find((e) => e.sessionId === second.sessionId);
    process.kill(entry?.pid as number, 'SIGKILL');
    await pollUntil(() => !fs.existsSync(secondCredential), 10_000, 'the revoked credential');
  }, 120_000);
});
