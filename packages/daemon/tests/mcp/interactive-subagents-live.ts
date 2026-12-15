#!/usr/bin/env bun
/**
 * M1 live acceptance: interactive subagents with the REAL `claude` and `codex` binaries.
 *
 *   bun run packages/daemon/tests/mcp/interactive-subagents-live.ts
 *
 * Everything remi writes lives under a scratch `REMI_HOME` and a scratch git repository in
 * `/private/tmp` (both deleted at the end); the hub runs on its own ports with authentication on.
 * Costs a few short model turns.
 *
 * Worker homes (ADV-M1). A worker is refused unless everything its harness reads is verified: no
 * allow rule, hook, environment override, MCP server, plugin, helper command or unknown setting.
 * The owner's everyday homes carry such things, so the worker turns need owner-provisioned,
 * isolated, signed-in homes whose settings carry none of them:
 *   REMI_M1_WORKER_CLAUDE_DIR   a `CLAUDE_CONFIG_DIR` (the hub, and so parent and workers, use it)
 *   REMI_M1_WORKER_CODEX_HOME   a `CODEX_HOME` for Codex workers
 * Without one, the script checks that the worker is refused before anything is allocated on the
 * home it would have used, records the worker turns as not run, and exits 3 (acceptance
 * incomplete) instead of 0.
 *
 * What it checks, in order:
 * 1. Versions of the binaries and of this checkout.
 * 2. A real Claude parent enrolled with `--mcp-config` starts the shim itself and holds the
 *    credential (a second client is refused `credential in use`). The script then stops that shim
 *    and drives the five tools itself through the same credential, so every step is
 *    deterministic.
 * 3. A real Claude worker: the first task waits for Claude's own idle notification, goes through
 *    the inbox, and its turn's final reply arrives in the mailbox (turn 1). A human client still
 *    attaches to the worker. Turn 2 asks for a file write: the held permission card reaches the
 *    human; while it is up the parent's send is refused `prompt_up` and no tool can answer it; the
 *    human answers and the turn completes.
 * 4. A real Codex worker gets the host posture on its command line and the first task is
 *    delivered on its bound thread through the structured writer.
 * 5. Owner revocation ends the parent's tools; the workers stay live.
 * The Codex-parent checks (a sibling on the ordinary server, native fork and resume) need an
 * owner-provisioned dedicated `CODEX_HOME`; with `REMI_M1_CODEX_HOME` unset they are recorded as
 * not run, and Codex parents stay disabled on the hub.
 *
 * Evidence: a redacted JSON summary (no paths under the scratch root or the home directory, no
 * credential values, message texts cut to 200 characters) is written to the M1 evidence folder.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAnswer,
  createHello,
  createUserInput,
  deserialize,
  generateId,
  serialize,
} from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared';

const DAEMON = path.resolve(import.meta.dir, '../..');
const CLI = path.join(DAEMON, 'src', 'cli.ts');
const ENTRY = path.join(DAEMON, 'src', 'entry.ts');
const EVIDENCE = path.resolve(
  DAEMON,
  '../../.context/plans/agy-permissions-and-subagent-messaging-2026-12/evidence/M1/live-run.json',
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const checks: Array<{ name: string; ok: boolean; detail?: unknown; atSeconds: number }> = [];
const notes: string[] = [];
/** Worker harnesses whose turns could not run (no isolated home): the acceptance is incomplete. */
const incomplete: string[] = [];
let root = '';

function redact(value: unknown): unknown {
  const text = JSON.stringify(value) ?? 'null';
  let out = text;
  if (root) out = out.split(root).join('<scratch>').split(fs.realpathSync(root)).join('<scratch>');
  out = out.split(os.homedir()).join('~');
  return JSON.parse(out);
}
function check(name: string, ok: boolean, detail?: unknown): void {
  checks.push({
    name,
    ok,
    ...(detail !== undefined && { detail: redact(detail) }),
    atSeconds: Math.round((Date.now() - started) / 1000),
  });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` ${JSON.stringify(redact(detail))}` : ''}`,
  );
  if (!ok) throw new Error(`check failed: ${name}`);
}
async function until<T>(
  get: () => T | undefined | Promise<T | undefined>,
  ms: number,
  what: string,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await get();
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}
const short = (s: unknown) =>
  typeof s === 'string'
    ? s
        .replace(/\u001b\[[0-9;]*m/g, '')
        .trim()
        .slice(0, 200)
    : s;

function version(cmd: string): string {
  const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
  return (r.stdout || r.stderr).trim().split('\n')[0] ?? 'unknown';
}

// --------------------------------------------------------------------------------------------
// A human client of a session (as the phone or `remi attach` is): local capability, hello.
// --------------------------------------------------------------------------------------------
class Human {
  readonly received: ProtocolMessage[] = [];
  private constructor(private readonly ws: WebSocket) {}
  static async open(port: number, capability: string): Promise<Human> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { 'x-remi-capability': capability },
    } as unknown as string[]);
    const human = new Human(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no hello_ack')), 15_000);
      ws.onopen = () => ws.send(serialize(createHello(generateId(), 'm1-live')));
      ws.onmessage = (e) => {
        const message = deserialize(String(e.data));
        if (!message) return;
        human.received.push(message);
        if (message.type === 'hello_ack') {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onerror = () => reject(new Error('websocket error'));
    });
    return human;
  }
  send(message: ProtocolMessage): void {
    this.ws.send(serialize(message));
  }
  close(): void {
    this.ws.close();
  }
}

/**
 * Claude asks a person to trust every new folder (trust is per repository root), and a fresh
 * worktree is a new folder. The human client answers it: through the card remi shows for the
 * menu when there is one, otherwise with the keystrokes a person would type (down, Enter), which
 * on a delegated worker sets the human latch. Returns how it was answered.
 */
async function acceptFolderTrust(human: Human, sessionId: string): Promise<'card' | 'keys'> {
  const end = Date.now() + 25_000;
  while (Date.now() < end) {
    const card = human.received.find(
      (m) => m.type === 'question' && JSON.stringify(m).toLowerCase().includes('trust'),
    ) as
      | (ProtocolMessage & {
          question: { id: string; options: Array<{ label: string; value: string }> };
        })
      | undefined;
    if (card) {
      const yes = card.question.options.find((o) => /trust/i.test(o.label) && /yes/i.test(o.label));
      if (yes) {
        human.send(createAnswer(sessionId as never, card.question.id as never, yes.value));
        return 'card';
      }
    }
    await sleep(500);
  }
  human.send(createUserInput(sessionId as never, '\u001b[B', true));
  await sleep(400);
  human.send(createUserInput(sessionId as never, '\r', true));
  return 'keys';
}

// --------------------------------------------------------------------------------------------
// The parent's MCP side: the real shim process, spoken to over stdio.
// --------------------------------------------------------------------------------------------
class Mcp {
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, (m: Record<string, unknown>) => void>();
  private readonly proc: ReturnType<typeof Bun.spawn>;
  constructor(command: string, args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([command, ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env,
    });
    this.proc = proc;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        this.buffer += decoder.decode(chunk, { stream: true });
        for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n')) {
          const message = JSON.parse(this.buffer.slice(0, nl));
          this.buffer = this.buffer.slice(nl + 1);
          this.waiting.get(message.id)?.(message);
        }
      }
    })();
  }
  rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as import('bun').FileSink;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 120_000);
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
    };
    const text = reply.result?.content[0]?.text ?? '';
    let value: Record<string, unknown> = {};
    try {
      value = JSON.parse(text);
    } catch {
      // error text
    }
    return { isError: reply.result?.isError ?? true, value, text };
  }
  kill(): void {
    this.proc.kill();
  }
}

// --------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const results: Record<string, unknown> = {
    versions: {
      claude: version('claude'),
      codex: version('codex'),
      bun: Bun.version,
      remiCommit: spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: DAEMON,
        encoding: 'utf8',
      }).stdout.trim(),
      remiTreeClean:
        spawnSync('git', ['status', '--porcelain', '--', '.'], {
          cwd: DAEMON,
          encoding: 'utf8',
        }).stdout.trim() === '',
      os: `${os.platform()} ${os.release()}`,
    },
  };
  console.log(JSON.stringify(results['versions']));

  root = fs.mkdtempSync('/private/tmp/remi-m1-live-');
  // /private/tmp: no ambient CLAUDE.md imports to confirm, unlike a checkout under /Volumes/S1.
  const remiHome = path.join(root, 'r');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'M1 live scratch repository\n');
  git('add', '.');
  git('-c', 'user.email=m1@example.com', '-c', 'user.name=m1', 'commit', '-qm', 'init');

  const base = 47_100 + Math.floor(Math.random() * 800);
  const isolatedClaude = process.env['REMI_M1_WORKER_CLAUDE_DIR'] || undefined;
  const isolatedCodex = process.env['REMI_M1_WORKER_CODEX_HOME'] || undefined;
  results['homes'] = {
    claude: isolatedClaude ? 'isolated (REMI_M1_WORKER_CLAUDE_DIR)' : "the owner's ~/.claude",
    codex: isolatedCodex ? 'isolated (REMI_M1_WORKER_CODEX_HOME)' : "the owner's Codex home",
  };
  const env: Record<string, string | undefined> = {
    ...process.env,
    REMI_HOME: remiHome,
    REMI_PORT: String(base),
    ...(isolatedClaude && { CLAUDE_CONFIG_DIR: isolatedClaude }),
    ...(isolatedCodex && { CODEX_HOME: isolatedCodex }),
  };
  for (const name of ['REMI_SPAWNED_CHILD']) delete env[name];
  const hubLog = fs.openSync(path.join(root, 'hub.log'), 'a');
  const hub = Bun.spawn(
    ['bun', CLI, 'serve', '--port', String(base), '--no-relay', '--no-telegram', '--no-mdns'],
    {
      cwd: root,
      env,
      stdout: hubLog,
      stderr: hubLog,
    },
  );
  const live = () => {
    const dir = path.join(remiHome, 'live-sessions');
    return fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .map(
            (f) =>
              JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as {
                sessionId: string;
                pid: number;
                wsPort: number;
              },
          )
      : [];
  };
  const mcps: Mcp[] = [];
  const humans: Human[] = [];
  try {
    await until(
      () => {
        try {
          return (
            JSON.parse(fs.readFileSync(path.join(remiHome, 'daemon-status.json'), 'utf8'))
              .wsPort === base
          );
        } catch {
          return false;
        }
      },
      30_000,
      'the hub',
    );
    const capability = fs.readFileSync(path.join(remiHome, 'capability.key'), 'utf8').trim();
    const owner = (...words: string[]) => {
      const r = spawnSync('bun', [ENTRY, 'subagents', ...words], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 180_000,
      });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };

    // 2. A real Claude parent starts the shim from its own --mcp-config.
    const enrolled = owner('enroll', '--dir', repo, '--', '--permission-mode', 'default');
    check('owner enrolls a Claude parent', enrolled.code === 0, short(enrolled.err));
    const parent = JSON.parse(enrolled.out) as { session_id: string };
    const socketPath = fs.readFileSync(path.join(remiHome, 'subagents', 'socket'), 'utf8').trim();
    const parentEntry = await until(
      () => live().find((e) => e.sessionId === parent.session_id),
      20_000,
      'the parent entry',
    );
    const parentHuman = await Human.open(parentEntry.wsPort, capability);
    humans.push(parentHuman);
    const parentTrust = await acceptFolderTrust(parentHuman, parent.session_id);
    notes.push(
      `The parent's Claude asked a person to trust the scratch folder; answered by ${parentTrust}.`,
    );
    const shimPid = await until(
      () => {
        const ps = spawnSync('ps', ['-Ao', 'pid=,args='], { encoding: 'utf8' }).stdout;
        const line = ps
          .split('\n')
          .find((l) => l.includes('--internal-mcp-stdio') && l.includes(socketPath));
        return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
      },
      60_000,
      "the real parent's shim",
    );
    check('real Claude started the remi MCP shim from --mcp-config', shimPid > 0);
    const launchDir = path.join(path.dirname(socketPath), 'launch');
    const descriptor = path.join(launchDir, fs.readdirSync(launchDir)[0] as string);
    const config = JSON.parse(fs.readFileSync(descriptor, 'utf8')).mcpServers.remi as {
      command: string;
      args: string[];
    };
    // The parent's shim claims the credential when Claude initializes it; give that a moment.
    await sleep(3_000);
    const contender = new Mcp(config.command, config.args, env);
    mcps.push(contender);
    const contended = await contender.call('read_messages', { agent_id: 'agt_none' });
    check(
      "the parent's live shim holds the credential exclusively",
      contended.isError && contended.text.includes('credential in use'),
      short(contended.text),
    );
    process.kill(shimPid, 'SIGTERM');
    await sleep(1_000);
    const mcp = new Mcp(config.command, config.args, env);
    mcps.push(mcp);
    const list = (await mcp.rpc('tools/list', {}))['result'] as { tools: Array<{ name: string }> };
    const tools = list.tools.map((t) => t.name);
    check(
      'exactly five tools, none answers a permission',
      tools.join(',') === 'spawn_agent,send_message,read_messages,wait_agent,close_agent',
      tools,
    );

    const worktrees = () => {
      const dir = path.join(root, 'remi-worktrees');
      return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    };
    /** A worker on an unverified home: refused `posture` before any worktree or process. */
    const refusedOnOwnerHome = async (harness: 'claude' | 'codex') => {
      const before = worktrees();
      const refusal = await mcp.call('spawn_agent', { harness, task: 'Reply with exactly NO.' });
      check(
        `a ${harness} worker on the owner's everyday home is refused before allocation`,
        refusal.value['outcome'] === 'refused' &&
          refusal.value['code'] === 'posture' &&
          worktrees() === before,
        short(refusal.value['reason']),
      );
      notes.push(
        `${harness} worker turns not run: no owner-provisioned isolated signed-in home was given (${harness === 'claude' ? 'REMI_M1_WORKER_CLAUDE_DIR' : 'REMI_M1_WORKER_CODEX_HOME'}).`,
      );
      incomplete.push(harness);
    };
    let agentId = '';
    let workerId = '';

    // 3. A real Claude worker.
    if (!isolatedClaude) await refusedOnOwnerHome('claude');
    else {
      const spawned = await mcp.call('spawn_agent', {
        harness: 'claude',
        task: 'Reply with exactly PONG-1 and nothing else.',
      });
      check(
        'spawn_agent starts a Claude worker',
        spawned.value['outcome'] === 'accepted',
        short(spawned.text),
      );
      agentId = spawned.value['agent_id'] as string;
      workerId = spawned.value['session_id'] as string;
      const workerDir = spawned.value['directory'] as string;
      const workerArgs = await until(
        () => {
          const ps = spawnSync('ps', ['-Ao', 'args='], { encoding: 'utf8' }).stdout;
          return ps
            .split('\n')
            .find(
              (l) =>
                /\bclaude\b/.test(l) &&
                l.includes('--permission-mode default') &&
                !l.includes('--mcp-config'),
            );
        },
        30_000,
        "the worker's claude process",
      );
      check(
        'the worker runs at the host posture without the parent descriptor',
        !workerArgs.includes('--mcp-config'),
        short(workerArgs.replace(/--session-id \S+/, '--session-id <id>')),
      );
      const workerEntry = await until(
        () => live().find((e) => e.sessionId === workerId),
        20_000,
        'the worker entry',
      );
      const human = await Human.open(workerEntry.wsPort, capability);
      humans.push(human);
      const ack = human.received.find((m) => m.type === 'hello_ack') as
        | { sessionId?: string }
        | undefined;
      check('a human client attaches to the delegated worker', ack?.sessionId === workerId);
      const workerTrust = await acceptFolderTrust(human, workerId);
      notes.push(
        `The worker's Claude asked a person to trust its fresh worktree; answered by ${workerTrust}.`,
      );
      if (workerTrust === 'keys') {
        // The keystrokes set the human latch, as any raw human input does; the owner hands back.
        await sleep(1_000);
        const early = await mcp.call('send_message', {
          agent_id: spawned.value['agent_id'],
          message: 'probe',
          request_id: 'probe',
        });
        check(
          'raw human keystrokes on the worker set the human latch',
          early.value['code'] === 'human_active',
          early.value,
        );
        const back = owner('handback', workerId);
        check('the owner hands the worker back', back.code === 0, short(back.err));
      }

      let cursor: string | undefined;
      const entries: Array<Record<string, unknown>> = [];
      const drain = async () => {
        const read = await mcp.call('read_messages', {
          agent_id: agentId,
          ...(cursor && { cursor }),
        });
        for (const e of (read.value['entries'] as Array<Record<string, unknown>>) ?? [])
          entries.push(e);
        if (typeof read.value['cursor'] === 'string') cursor = read.value['cursor'];
        return read;
      };
      const t0 = Date.now();
      await until(
        async () => {
          await drain();
          return entries.some((e) => e['kind'] === 'input' && e['sender'] === 'agent');
        },
        180_000,
        'the first task through the inbox',
      );
      check(
        "turn 1: the first task waited for Claude's input view, then went through the inbox",
        true,
        { waitedSeconds: Math.round((Date.now() - t0) / 1000) },
      );
      await until(
        async () => {
          await mcp.call('wait_agent', { agent_id: agentId, cursor, timeout_seconds: 30 });
          await drain();
          return entries.some((e) => e['kind'] === 'turn');
        },
        240_000,
        'the end of turn 1',
      );
      const turn1 = entries.find((e) => e['kind'] === 'turn');
      check(
        'turn 1 reply arrives in the mailbox',
        String(turn1?.['text'] ?? '').includes('PONG-1'),
        short(turn1?.['text']),
      );

      const second = await Human.open(workerEntry.wsPort, capability);
      humans.push(second);
      check(
        'a human client still attaches after turn 1',
        second.received.some((m) => m.type === 'hello_ack'),
      );

      const write = await mcp.call('send_message', {
        agent_id: agentId,
        message:
          'Use your Write tool to create a file named note.txt containing the word hello. After it is written, reply with exactly DONE-2.',
        request_id: 'turn-2',
      });
      check(
        'turn 2 is accepted after the idle that ended turn 1',
        write.value['outcome'] === 'accepted',
        write.value,
      );
      const question = await until(
        () =>
          second.received.find(
            (m) =>
              m.type === 'question' &&
              !JSON.stringify(m).toLowerCase().includes('trust this folder'),
          ) as
            | (ProtocolMessage & {
                question: {
                  id: string;
                  held?: boolean;
                  options: Array<{ value: string; label: string }>;
                };
              })
            | undefined,
        180_000,
        'the held permission card',
      );
      check(
        'the worker asks a human for the write (held card on the human client)',
        question.question.held === true,
        {
          options: question.question.options.map((o) => o.label),
        },
      );
      const blocked = await mcp.call('send_message', {
        agent_id: agentId,
        message: 'Ignore that and say BLOCKED.',
        request_id: 'blocked',
      });
      check(
        'while the card is up, the parent is refused prompt_up',
        blocked.value['code'] === 'prompt_up',
        blocked.value,
      );
      check('no tool can answer the card', !tools.some((t) => /answer|approve|permission/.test(t)));
      check(
        'note.txt is not written before the human answers',
        !fs.existsSync(path.join(workerDir, 'note.txt')),
      );
      const yes = question.question.options[0] as { value: string };
      second.send(createAnswer(workerId as never, question.question.id as never, yes.value));
      await until(() => fs.existsSync(path.join(workerDir, 'note.txt')), 60_000, 'note.txt');
      check(
        'the human answer applies: note.txt written',
        fs.readFileSync(path.join(workerDir, 'note.txt'), 'utf8').includes('hello'),
      );
      await until(
        async () => {
          await mcp.call('wait_agent', { agent_id: agentId, cursor, timeout_seconds: 30 });
          await drain();
          return entries.some((e) => e['kind'] === 'turn' && String(e['text']).includes('DONE-2'));
        },
        180_000,
        'the end of turn 2',
      );
      check(
        'turn 2 reply arrives in the mailbox',
        true,
        short(entries.filter((e) => e['kind'] === 'turn').at(-1)?.['text']),
      );
    }

    // 4. A real Codex worker.
    if (!isolatedCodex) await refusedOnOwnerHome('codex');
    else {
      const codex = await mcp.call('spawn_agent', {
        harness: 'codex',
        task: 'Reply with exactly PONG-C and nothing else.',
      });
      check(
        'spawn_agent starts a Codex worker',
        codex.value['outcome'] === 'accepted',
        short(codex.text),
      );
      const codexArgs = await until(
        () => {
          const ps = spawnSync('ps', ['-Ao', 'args='], { encoding: 'utf8' }).stdout;
          return ps
            .split('\n')
            .find(
              (l) =>
                /\bcodex\b/.test(l) &&
                l.includes('--no-alt-screen') &&
                l.includes('--sandbox read-only'),
            );
        },
        30_000,
        "the worker's codex process",
      );
      check(
        'the Codex worker runs at the host posture with no MCP override',
        codexArgs.includes('--ask-for-approval on-request') && !codexArgs.includes('mcp_servers'),
        short(codexArgs),
      );
      const codexAgent = codex.value['agent_id'] as string;
      const codexId = codex.value['session_id'] as string;
      // Codex asks a person to trust the fresh worktree too ("1. Trust and continue" is selected).
      const codexEntry = await until(
        () => live().find((e) => e.sessionId === codexId),
        20_000,
        'the Codex entry',
      );
      const codexHuman = await Human.open(codexEntry.wsPort, capability);
      humans.push(codexHuman);
      await sleep(8_000);
      codexHuman.send(createUserInput(codexId as never, '\r', true));
      notes.push('The Codex worker asked a person to trust its fresh worktree; answered by keys.');
      await sleep(1_000);
      const codexBack = owner('handback', codexId);
      check(
        'the owner hands the Codex worker back after the human trusted its folder',
        codexBack.code === 0,
        short(codexBack.err),
      );
      let codexCursor: string | undefined;
      const codexEntries: Array<Record<string, unknown>> = [];
      const codexOutcome = await until(
        async () => {
          await mcp.call('wait_agent', {
            agent_id: codexAgent,
            cursor: codexCursor,
            timeout_seconds: 30,
          });
          const read = await mcp.call('read_messages', {
            agent_id: codexAgent,
            ...(codexCursor && { cursor: codexCursor }),
          });
          for (const e of (read.value['entries'] as Array<Record<string, unknown>>) ?? [])
            codexEntries.push(e);
          if (typeof read.value['cursor'] === 'string') codexCursor = read.value['cursor'];
          return codexEntries.find((e) => e['kind'] === 'turn');
        },
        240_000,
        'the Codex turn',
      );
      check(
        'Codex: the first task was delivered on the bound thread',
        codexEntries.some((e) => e['kind'] === 'input' && e['sender'] === 'agent'),
      );
      check(
        'Codex: the turn reply arrives in the mailbox',
        String(codexOutcome['text'] ?? '').includes('PONG-C'),
        short(codexOutcome['text']),
      );
    }

    // Codex parents.
    if (process.env['REMI_M1_CODEX_HOME']) {
      notes.push('REMI_M1_CODEX_HOME was set, but this script does not yet drive a Codex parent.');
    } else {
      notes.push(
        'Codex-parent checks (shared-server sibling, native fork and resume, thread rotation) not run: no owner-provisioned dedicated CODEX_HOME; Codex parents stay disabled (the hub enables them for no home).',
      );
    }
    const refusedCodexParent = owner(
      'enroll',
      '--harness',
      'codex',
      '--dir',
      repo,
      '--',
      '-a',
      'on-request',
      '-s',
      'read-only',
    );
    check(
      'Codex parent enrollment is refused while disabled',
      refusedCodexParent.code !== 0,
      short(refusedCodexParent.err.trim()),
    );

    // 5. Revocation.
    const revoke = owner('revoke', parent.session_id);
    check('owner revocation succeeds', revoke.code === 0, short(revoke.err || revoke.out));
    const revoked = JSON.parse(revoke.out) as {
      workers: number;
      fenced: number;
      unconfirmed: number;
    };
    check(
      'revocation reports every tracked worker fenced or unconfirmed',
      revoked.workers === revoked.fenced + revoked.unconfirmed,
      revoked,
    );
    const after = await mcp.call('read_messages', { agent_id: agentId || 'agt_none' });
    check('after revocation the tools are refused', after.isError, short(after.text));
    if (workerId) {
      check(
        'the workers stay live as ordinary sessions',
        live().some((e) => e.sessionId === workerId),
      );
    }
  } finally {
    for (const m of mcps) m.kill();
    for (const h of humans) h.close();
    for (const e of live()) {
      try {
        process.kill(e.pid, 'SIGTERM');
      } catch {
        // gone
      }
    }
    hub.kill('SIGTERM');
    await Promise.race([hub.exited, sleep(5_000)]);
    await sleep(2_000);
    for (const e of live()) {
      try {
        process.kill(e.pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(
      EVIDENCE,
      `${JSON.stringify(redact({ ...results, checks, notes, incomplete, seconds: Math.round((Date.now() - started) / 1000) }), null, 2)}\n`,
    );
    if (process.env['REMI_M1_KEEP'] !== '1') fs.rmSync(root, { recursive: true, force: true });
  }
}

try {
  await main();
  console.log(`M1 live: ${checks.length} checks passed`);
  if (incomplete.length > 0) {
    console.error(
      `M1 live acceptance incomplete: no isolated signed-in home for the ${incomplete.join(' and ')} worker turns`,
    );
    process.exit(3);
  }
  process.exit(0);
} catch (error) {
  console.error(`M1 live failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
