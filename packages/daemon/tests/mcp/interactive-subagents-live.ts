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
 *   REMI_M1_EVIDENCE            fresh absolute JSON path where the redacted receipt is written
 * All three must be supplied and valid (homes isolated from everyday ~/.claude and ~/.codex,
 * fresh evidence destination outside the historical M1 directory) before checking binaries,
 * touching homes or starting processes; missing inputs exit 3 and explicit invalid paths exit 1.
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

import { Mcp } from './stdio-mcp-client.ts';

const DAEMON = path.resolve(import.meta.dir, '../..');
const CLI = path.join(DAEMON, 'src', 'cli.ts');
const ENTRY = path.join(DAEMON, 'src', 'entry.ts');
const HISTORICAL_EVIDENCE_DIR = path.resolve(
  DAEMON,
  '../../.context/plans/agy-permissions-and-subagent-messaging-2026-12/evidence/M1',
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const checks: Array<{ name: string; ok: boolean; detail?: unknown; atSeconds: number }> = [];
const notes: string[] = [];
/** Worker harnesses whose turns could not run: kept for receipt schema compatibility. */
const incomplete: string[] = [];
let root = '';

class OwnerGateExit extends Error {}

function sanitizeText(text: string): string {
  const home = os.homedir();
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    // keep lexical home
  }
  return text.split(realHome).join('~').split(home).join('~');
}

function sameOrNestedPath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return (
    normA === normB ||
    normA.startsWith(`${normB}${path.sep}`) ||
    normB.startsWith(`${normA}${path.sep}`)
  );
}

function realOrResolved(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      return path.join(realOrResolved(parent), path.basename(resolved));
    }
    return resolved;
  }
}

function resolveExistingDirectory(
  name: string,
  rawPath: string,
): { lexical: string; real: string } {
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`${name} must be an absolute path: ${sanitizeText(rawPath)}`);
  }
  const lexical = path.resolve(rawPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lexical);
  } catch {
    throw new Error(`${name} does not exist or is unreadable: ${sanitizeText(rawPath)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${name} must point to a directory: ${sanitizeText(rawPath)}`);
  }
  return { lexical, real: fs.realpathSync(lexical) };
}

interface LiveInputs {
  isolatedClaude: string;
  isolatedCodex: string;
  evidencePath: string;
}

function validateInputs(): LiveInputs {
  const rawClaude = process.env['REMI_M1_WORKER_CLAUDE_DIR']?.trim() ?? '';
  const rawCodex = process.env['REMI_M1_WORKER_CODEX_HOME']?.trim() ?? '';
  const rawEvidence = process.env['REMI_M1_EVIDENCE']?.trim() ?? '';

  const missing: string[] = [];
  if (!rawClaude) missing.push('REMI_M1_WORKER_CLAUDE_DIR');
  if (!rawCodex) missing.push('REMI_M1_WORKER_CODEX_HOME');
  if (!rawEvidence) missing.push('REMI_M1_EVIDENCE');
  if (missing.length > 0) {
    throw new OwnerGateExit(
      `M1 live owner gate: export isolated homes and a fresh receipt destination before running (missing: ${missing.join(', ')}).`,
    );
  }

  const claudeDir = resolveExistingDirectory('REMI_M1_WORKER_CLAUDE_DIR', rawClaude);
  const codexDir = resolveExistingDirectory('REMI_M1_WORKER_CODEX_HOME', rawCodex);

  const userHome = path.resolve(os.homedir());
  const userHomeReal = realOrResolved(userHome);
  const everydayHomes = [
    { label: '~/.claude', path: path.join(userHome, '.claude') },
    { label: '~/.codex', path: path.join(userHome, '.codex') },
  ];

  for (const [name, dir] of [
    ['REMI_M1_WORKER_CLAUDE_DIR', claudeDir],
    ['REMI_M1_WORKER_CODEX_HOME', codexDir],
  ] as const) {
    if (dir.lexical === userHome || dir.real === userHomeReal) {
      throw new Error(`${name} must not resolve to the user home directory (~)`);
    }
    for (const everyday of everydayHomes) {
      const everydayReal = realOrResolved(everyday.path);
      if (
        sameOrNestedPath(dir.lexical, everyday.path) ||
        sameOrNestedPath(dir.real, everydayReal)
      ) {
        throw new Error(`${name} must not alias or overlap everyday ${everyday.label}`);
      }
    }
  }

  if (
    sameOrNestedPath(claudeDir.lexical, codexDir.lexical) ||
    sameOrNestedPath(claudeDir.real, codexDir.real)
  ) {
    throw new Error(
      'REMI_M1_WORKER_CLAUDE_DIR and REMI_M1_WORKER_CODEX_HOME must be distinct isolated directories',
    );
  }

  if (!path.isAbsolute(rawEvidence)) {
    throw new Error(`REMI_M1_EVIDENCE must be an absolute path: ${sanitizeText(rawEvidence)}`);
  }
  const lexicalEvidence = path.resolve(rawEvidence);
  const realEvidence = realOrResolved(lexicalEvidence);
  const historicalReal = realOrResolved(HISTORICAL_EVIDENCE_DIR);
  if (
    sameOrNestedPath(lexicalEvidence, HISTORICAL_EVIDENCE_DIR) ||
    sameOrNestedPath(realEvidence, historicalReal)
  ) {
    throw new Error(
      'REMI_M1_EVIDENCE must not target or modify the historical M1 evidence directory',
    );
  }
  if (
    sameOrNestedPath(realEvidence, claudeDir.real) ||
    sameOrNestedPath(realEvidence, codexDir.real)
  ) {
    throw new Error('REMI_M1_EVIDENCE must not reside inside either isolated harness home');
  }
  for (const candidate of [lexicalEvidence, realEvidence]) {
    let exists = false;
    try {
      fs.lstatSync(candidate);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      throw new Error(
        `REMI_M1_EVIDENCE must be a fresh path that does not exist yet: ${sanitizeText(rawEvidence)}`,
      );
    }
  }
  let ancestor = path.dirname(lexicalEvidence);
  while (ancestor !== path.dirname(ancestor)) {
    try {
      const stat = fs.statSync(ancestor);
      if (!stat.isDirectory()) {
        throw new Error(
          `REMI_M1_EVIDENCE parent path is not a directory: ${sanitizeText(ancestor)}`,
        );
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ancestor = path.dirname(ancestor);
        continue;
      }
      throw new Error(`REMI_M1_EVIDENCE parent path is invalid: ${sanitizeText(rawEvidence)}`);
    }
  }

  return {
    isolatedClaude: claudeDir.real,
    isolatedCodex: codexDir.real,
    evidencePath: lexicalEvidence,
  };
}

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

async function main(): Promise<void> {
  const { isolatedClaude, isolatedCodex, evidencePath } = validateInputs();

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
  results['homes'] = {
    claude: 'isolated (REMI_M1_WORKER_CLAUDE_DIR)',
    codex: 'isolated (REMI_M1_WORKER_CODEX_HOME)',
  };
  const env: Record<string, string | undefined> = {
    ...process.env,
    REMI_HOME: remiHome,
    REMI_PORT: String(base),
    CLAUDE_CONFIG_DIR: isolatedClaude,
    CODEX_HOME: isolatedCodex,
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

    let agentId = '';
    let workerId = '';

    // 3. A real Claude worker.
    {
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
    {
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
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    fs.writeFileSync(
      evidencePath,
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
  if (error instanceof OwnerGateExit) {
    console.error(sanitizeText(error.message));
    process.exit(3);
  }
  console.error(
    `M1 live failed: ${sanitizeText(error instanceof Error ? error.message : String(error))}`,
  );
  process.exit(1);
}
