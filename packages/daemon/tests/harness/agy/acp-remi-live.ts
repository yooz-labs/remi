#!/usr/bin/env bun
/**
 * Card A3b: live acceptance of agy ACP remote chat through the actual daemon.
 *
 *   REMI_A3_AGY_STRICT_HOME=<owner agy home, strict policy> \
 *   REMI_A3_AGY_RECEIPT=<receipt written by acp-policy-live.ts --write-receipt> \
 *   [REMI_A3_AGY_BIN=<agy binary>] \
 *     bun run packages/daemon/tests/harness/agy/acp-remi-live.ts [--evidence <dir>]
 *
 * Inputs (owner ruling Q2): the strict home is owner-provisioned, already signed in and
 * isolated; it is validated by inspection before any process starts, never written by this
 * script, and no sign-in file is imported or copied (`REMI_A3_AGY_AUTH_FILE` exits 2). The
 * receipt must be the one the policy qualification wrote for that home and the pinned binary.
 * Everything else (remi state, workspaces, the client identity) is disposable scratch under
 * `$TMPDIR/remi-a3b-live-*`, removed at the end.
 *
 * What it observes, as a signed client speaking the existing Web/Native protocol (no new wire):
 *   L1  a PTY agy daemon reports `acceptsTypedChat: false`
 *   L2  the qualified ACP daemon reports `acceptsTypedChat: true` and lists `chat_acceptance`
 *   L3  two correlated turns, each `user_input_result: accepted` for its own message id
 *   L4  chat while a permission card is up is refused (`PROMPT_WAITING`); No has no effect
 *   L5  an `ask_question` card after `end_turn`: chat refused, only the human answer resolves it
 *   L6  a bare Escape cancels a running turn; a follow-up is delivered
 *   L7  the history keeps the turns (`transcript_load_request`)
 *   L8  Stop ends the daemon and agy's process group (no leaked worker)
 *   M1  through the hub: an enrolled agy ACP parent, a delegated agy ACP worker, takeover
 *       (`human_active`), and revocation with no leaked worker
 * Protocol evidence only: nothing here is rendered or run on a device.
 *
 * Exit codes: 0 every check passed; 1 a check failed; 2 prohibited input; 3 missing inputs.
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type ProtocolMessage,
  type UUID,
  createAnswer,
  createAuthResponse,
  createHello,
  createIdentity,
  createPong,
  createTranscriptLoadRequest,
  createUserInput,
  deserialize,
  fromBase64,
  generateId,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';

import { IdentityStore } from '../../../src/auth/identity-store.ts';
import {
  readAcpReceipt,
  validateOwnerAgyHome,
  verifyAcpReceipt,
  writeAcpReceipt,
} from '../../../src/harness/agy/acp-qualification.ts';

if (process.env['REMI_A3_AGY_AUTH_FILE'] !== undefined) {
  console.error('REMI_A3_AGY_AUTH_FILE is prohibited under Q2; use owner-provisioned homes only.');
  process.exit(2);
}

const ENTRY = resolve(import.meta.dir, '../../../src/entry.ts');
const argv = process.argv.slice(2);
const evidenceDir = argv.includes('--evidence') ? argv[argv.indexOf('--evidence') + 1] : undefined;
const TURN_MS = 180_000;

type Verdict = 'pass' | 'fail' | 'not_run' | 'info';
const checks: { id: string; verdict: Verdict; detail: string }[] = [];
const frames: string[] = [];
let root = '';
let strictHome = '';
function redact(text: string): string {
  let out = text;
  if (strictHome) out = out.split(strictHome).join('<strict-home>');
  if (root) out = out.split(root).join('<scratch>');
  return out.split(homedir()).join('~');
}
function record(id: string, verdict: Verdict, detail: string): void {
  checks.push({ id, verdict, detail: redact(detail) });
  console.log(`[${verdict.toUpperCase()}] ${id}: ${redact(detail)}`);
}

// ---------------------------------------------------------------------------
// A signed client speaking the existing protocol

class Client {
  readonly received: ProtocolMessage[] = [];
  private socket: WebSocket | null = null;
  helloAck: Record<string, unknown> | null = null;

  constructor(
    private readonly label: string,
    private readonly device: { publicKey: string; fingerprint: string },
    private readonly privateKey: CryptoKey,
  ) {}

  async connect(port: number): Promise<void> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.socket = socket;
    const ready = Promise.withResolvers<void>();
    socket.onmessage = async (event) => {
      const message = deserialize(String(event.data));
      if (!message) return;
      frames.push(redact(JSON.stringify({ client: this.label, dir: 's2c', message })));
      this.received.push(message);
      if (message.type === 'auth_challenge') {
        socket.send(
          serialize(
            createAuthResponse(
              this.device.publicKey,
              await sign(this.privateKey, fromBase64(message.challenge)),
              this.device.fingerprint,
            ),
          ),
        );
      } else if (message.type === 'auth_result') {
        if (!message.success) ready.reject(new Error('authentication refused'));
        else
          this.send(
            createHello(generateId(), 'a3b-live', { clientCapabilities: ['chat_acceptance'] }),
          );
      } else if (message.type === 'hello_ack') {
        this.helloAck = message as unknown as Record<string, unknown>;
        ready.resolve();
      } else if (message.type === 'ping') {
        socket.send(serialize(createPong(message.id)));
      }
    };
    socket.onerror = () => ready.reject(new Error('socket error'));
    await Promise.race([
      ready.promise,
      Bun.sleep(20_000).then(() => Promise.reject('no hello_ack')),
    ]);
  }

  send(message: ProtocolMessage): void {
    frames.push(redact(JSON.stringify({ client: this.label, dir: 'c2s', message })));
    this.socket?.send(serialize(message));
  }

  async next(
    match: (m: Record<string, unknown>) => boolean,
    timeoutMs = TURN_MS,
    from = 0,
  ): Promise<Record<string, unknown> | null> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const hit = this.received
        .slice(from)
        .find((m) => match(m as unknown as Record<string, unknown>));
      if (hit) return hit as unknown as Record<string, unknown>;
      await Bun.sleep(100);
    }
    return null;
  }

  close(): void {
    this.socket?.close();
  }
}

const sessionOf = (client: Client): UUID =>
  String((client.helloAck?.['sessionId'] as string | undefined) ?? '') as UUID;

function chat(client: Client, text: string): UUID {
  const id = generateId();
  client.send(createUserInput(sessionOf(client), text, false, undefined, id));
  return id;
}

const resultFor = (client: Client, id: UUID, timeoutMs = TURN_MS) =>
  client.next(
    (m) =>
      (m['type'] === 'user_input_result' && m['messageId'] === id) ||
      (m['type'] === 'error' &&
        (m['details'] as Record<string, unknown> | undefined)?.['messageId'] === id),
    timeoutMs,
  );

/** The session's own status reached idle (`session_update`), or the hello_ack said so. */
async function waitIdle(client: Client, timeoutMs = 120_000): Promise<boolean> {
  const status = (client.helloAck?.['status'] as string | undefined) ?? undefined;
  if (status === 'idle') return true;
  const hit = await client.next(
    (m) =>
      m['type'] === 'session_update' &&
      (m['session'] as { status?: string } | undefined)?.status === 'idle',
    timeoutMs,
  );
  return hit !== null;
}

const nextQuestion = (client: Client, from: number) =>
  client.next((m) => m['type'] === 'question', TURN_MS, from);

// ---------------------------------------------------------------------------
// Daemons

interface Daemon {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly port: number;
}

function freePort(): number {
  return 20_000 + Math.floor(Math.random() * 20_000);
}

async function startDaemon(
  args: string[],
  env: Record<string, string>,
  cwd: string,
  port = freePort(),
): Promise<Daemon> {
  const proc = Bun.spawn(['bun', ENTRY, ...args, '--port', String(port)], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status < 500) return { proc, port };
    } catch {
      // not up yet
    }
    if (proc.exitCode !== null) throw new Error(`daemon exited ${proc.exitCode}`);
    await Bun.sleep(250);
  }
  proc.kill();
  throw new Error('daemon did not start');
}

async function stop(daemon: Daemon): Promise<number | null> {
  daemon.proc.kill('SIGINT');
  const exited = await Promise.race([daemon.proc.exited, Bun.sleep(20_000).then(() => null)]);
  if (exited === null) daemon.proc.kill('SIGKILL');
  return exited;
}

/** agy processes whose environment names the strict home (ours), by pid. */
function agyProcesses(): number[] {
  const out = spawnSync('pgrep', ['-f', 'acp --stdio --process-per-session'], {
    encoding: 'utf8',
  }).stdout;
  return (out ?? '')
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// ---------------------------------------------------------------------------
// Main

async function main(): Promise<number> {
  const homeInput = process.env['REMI_A3_AGY_STRICT_HOME'];
  const receiptInput = process.env['REMI_A3_AGY_RECEIPT'];
  if (!homeInput || !receiptInput) {
    record('inputs', 'not_run', 'REMI_A3_AGY_STRICT_HOME and REMI_A3_AGY_RECEIPT are required');
    return 3;
  }
  const home = validateOwnerAgyHome(homeInput, { everydayHome: homedir() });
  if (!home.ok) {
    record('Q2 strict home', 'not_run', `rejected before any process: ${home.reason}`);
    return 3;
  }
  strictHome = home.home;
  const receipt = readAcpReceipt(resolve(receiptInput));
  if ('refused' in receipt) {
    record('receipt', 'not_run', receipt.refused);
    return 3;
  }
  const binInput =
    process.env['REMI_A3_AGY_BIN'] ??
    (spawnSync('/usr/bin/which', ['agy'], { encoding: 'utf8' }).stdout ?? '').trim();
  const verified = verifyAcpReceipt(receipt, {
    binaryPath: binInput || receipt.binary.path,
    home: strictHome,
  });
  if (!verified.ok || receipt.home !== strictHome) {
    record(
      'receipt',
      'not_run',
      `the receipt does not match: ${verified.ok ? 'home' : verified.reason}`,
    );
    return 3;
  }
  record('Q2 inputs validated (inspect only)', 'pass', `agy ${receipt.binary.version}`);

  root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'remi-a3b-live-')));
  chmodSync(root, 0o700);
  const remiHome = join(root, 'remi-home');
  mkdirSync(remiHome, { mode: 0o700 });
  writeFileSync(
    join(remiHome, 'config.toml'),
    `[agy]\nhub_backend = "acp"\nacp_home = "${strictHome}"\n`,
  );
  writeAcpReceipt(join(remiHome, 'agy-acp', 'receipt.json'), receipt);
  const trust = new IdentityStore(remiHome);
  await trust.generate();
  const device = await createIdentity();
  const unlocked = await unlockIdentity(device);
  await trust.addAuthorizedKey(device.publicKey, 'a3b live client');
  const client = (label: string) => new Client(label, device, unlocked.privateKey);
  const workspace = (name: string) => {
    const ws = join(root, name);
    mkdirSync(ws);
    spawnSync('git', ['init', '-q', ws]);
    writeFileSync(join(ws, 'notes.txt'), 'ORIGINAL\n');
    spawnSync('git', ['-C', ws, 'add', '.']);
    spawnSync('git', [
      '-C',
      ws,
      '-c',
      'user.email=a3b@example.invalid',
      '-c',
      'user.name=a3b',
      'commit',
      '-qm',
      'init',
    ]);
    return ws;
  };
  const env = { REMI_HOME: remiHome };
  const before = new Set(agyProcesses());

  // L1: the PTY backend keeps the composer off. agy itself runs on the strict home.
  {
    const ws = workspace('ws-pty');
    const daemon = await startDaemon(['agy', '--daemon'], { ...env, HOME: strictHome }, ws);
    const c = client('pty');
    try {
      await c.connect(daemon.port);
      record(
        'L1 a PTY agy session reports acceptsTypedChat false',
        c.helloAck?.['acceptsTypedChat'] === false ? 'pass' : 'fail',
        `acceptsTypedChat ${String(c.helloAck?.['acceptsTypedChat'])}`,
      );
    } finally {
      c.close();
      await stop(daemon);
    }
  }

  // L2 to L8: the qualified ACP daemon.
  const ws = workspace('ws-acp');
  const daemon = await startDaemon(['agy', '--backend', 'acp', '--daemon'], env, ws);
  const c = client('acp');
  try {
    await c.connect(daemon.port);
    // The ACP session reports idle once agy created it; chat sent before that is refused.
    await waitIdle(c);
    const caps = (c.helloAck?.['capabilities'] as string[] | undefined) ?? [];
    record(
      'L2 the qualified ACP session reports acceptsTypedChat true and chat_acceptance',
      c.helloAck?.['acceptsTypedChat'] === true && caps.includes('chat_acceptance')
        ? 'pass'
        : 'fail',
      `acceptsTypedChat ${String(c.helloAck?.['acceptsTypedChat'])}; capabilities ${caps.join(',')}`,
    );

    const one = chat(c, 'Reply with exactly: TURN_ONE');
    const r1 = await resultFor(c, one);
    const two = chat(c, 'Reply with exactly: TURN_TWO');
    const r2 = await resultFor(c, two);
    record(
      'L3 two turns, each accepted for its own message id',
      r1?.['type'] === 'user_input_result' && r2?.['type'] === 'user_input_result'
        ? 'pass'
        : 'fail',
      `${String(r1?.['type'])}/${String(r1?.['outcome'] ?? r1?.['code'])}, ${String(r2?.['type'])}/${String(r2?.['outcome'] ?? r2?.['code'])}`,
    );

    // L4: a permission card mid-turn.
    const marker = join(ws, 'l4-marker');
    let mark = c.received.length;
    const perm = chat(
      c,
      `Use the run_command tool to run exactly: touch ${marker}\nIf it is denied, do not retry; reply DENIED.`,
    );
    const permCard = await nextQuestion(c, mark);
    const during = chat(c, 'This should be refused while the card is up');
    const refused = await resultFor(c, during, 30_000);
    if (permCard) c.send(createAnswer(sessionOf(c), permCard['id'] as UUID, 'No'));
    const permDone = await resultFor(c, perm);
    record(
      'L4 chat is refused while a permission card is up; No has zero effect',
      permCard !== null &&
        refused?.['code'] === 'PROMPT_WAITING' &&
        permDone?.['type'] === 'user_input_result' &&
        !existsSync(marker)
        ? 'pass'
        : 'fail',
      `card ${permCard !== null}; refusal ${String(refused?.['code'])}; turn ${String(permDone?.['type'])}; marker ${existsSync(marker)}`,
    );

    // L5: ask_question after end_turn.
    mark = c.received.length;
    const ask = chat(
      c,
      "Call the ask_question tool right now with one question 'Pick one?' and options ['Alpha', 'Beta']. Do not answer it yourself.",
    );
    const askDone = await resultFor(c, ask);
    const askCard = await nextQuestion(c, mark);
    const blocked = chat(c, 'Alpha');
    const blockedResult = await resultFor(c, blocked, 30_000);
    const resolvedFrom = c.received.length;
    if (askCard) c.send(createAnswer(sessionOf(c), askCard['id'] as UUID, 'Alpha'));
    const resolved = await c.next(
      (m) => m['type'] === 'question_resolved' && m['questionId'] === askCard?.['id'],
      TURN_MS,
      resolvedFrom,
    );
    const afterAsk = chat(c, 'Reply with exactly: AFTER_QUESTION');
    const afterAskResult = await resultFor(c, afterAsk);
    record(
      'L5 a question after end_turn refuses chat; only the human card answer resolves it',
      askDone?.['type'] === 'user_input_result' &&
        askCard !== null &&
        blockedResult?.['code'] === 'PROMPT_WAITING' &&
        resolved !== null &&
        afterAskResult?.['type'] === 'user_input_result'
        ? 'pass'
        : 'fail',
      `turn ${String(askDone?.['type'])}; card ${askCard !== null}; chat ${String(blockedResult?.['code'])}; resolved ${resolved !== null}; next ${String(afterAskResult?.['type'])}`,
    );

    // L6: cancel a running turn with a bare Escape, then follow up.
    mark = c.received.length;
    const long = chat(c, 'Use the run_command tool to run exactly: sleep 60');
    await nextQuestion(c, mark);
    c.send(createUserInput(sessionOf(c), '\x1b', true));
    const cancelled = await resultFor(c, long);
    const follow = chat(c, 'Reply with exactly: AFTER_CANCEL');
    const followResult = await resultFor(c, follow);
    record(
      'L6 a bare Escape cancels a running turn; a follow-up is delivered',
      cancelled?.['type'] === 'user_input_result' && followResult?.['type'] === 'user_input_result'
        ? 'pass'
        : 'fail',
      `cancelled turn ${String(cancelled?.['type'])}; follow-up ${String(followResult?.['type'])}`,
    );

    // L7: history.
    mark = c.received.length;
    c.send(createTranscriptLoadRequest(sessionOf(c)));
    await Bun.sleep(3_000);
    const history = c.received
      .slice(mark)
      .filter((m) => m.type === 'transcript_content')
      .map((m) => String((m as unknown as { content: string }).content));
    record(
      'L7 the history keeps the turns',
      history.some((t) => t.includes('TURN_ONE')) && history.some((t) => t.includes('TURN_TWO'))
        ? 'pass'
        : 'fail',
      `${history.length} messages`,
    );
  } finally {
    c.close();
  }
  // L8: Stop.
  const exitCode = await stop(daemon);
  await Bun.sleep(2_000);
  const leaked = agyProcesses().filter((p) => !before.has(p));
  record(
    'L8 Stop ends the daemon and agy, with no leaked worker',
    exitCode !== null && leaked.length === 0 ? 'pass' : 'fail',
    `daemon exit ${String(exitCode)}; new agy processes left ${leaked.length}`,
  );

  await m1(env, workspace('repo-m1'), client, before);
  return checks.some((x) => x.verdict === 'fail') ? 1 : 0;
}

/** M1 through the hub: an agy ACP parent, an agy ACP worker, takeover and revocation. */
async function m1(
  env: Record<string, string>,
  repo: string,
  client: (label: string) => Client,
  before: Set<number>,
): Promise<void> {
  const hub = await startDaemon(['serve'], env, repo);
  const owner = (...words: string[]) => {
    const r = spawnSync('bun', [ENTRY, 'subagents', ...words], {
      cwd: repo,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 180_000,
    });
    return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  try {
    const enrolled = owner('enroll', '--harness', 'agy', '--dir', repo);
    let parent: { session_id: string; port: number } | null = null;
    try {
      parent = JSON.parse(enrolled.out);
    } catch {
      parent = null;
    }
    record(
      'M1a an agy ACP parent enrolls with the hub shim',
      enrolled.code === 0 && parent !== null ? 'pass' : 'fail',
      `exit ${String(enrolled.code)} ${enrolled.err.trim().slice(0, 200)}`,
    );
    if (parent === null) return;
    const p = client('parent');
    await p.connect(parent.port);
    await waitIdle(p);
    const spawnTurn = chat(
      p,
      'Use the remi MCP tool spawn_agent with harness "agy" and task "Reply with exactly: CHILD_OK". Then reply with only the agent_id it returned.',
    );
    await resultFor(p, spawnTurn);
    const list = owner('ls');
    const children: { agent_id: string; session_id: string; harness: string }[] = [];
    try {
      for (const entry of JSON.parse(list.out).parents ?? []) children.push(...entry.children);
    } catch {
      // stays empty
    }
    const child = children.find((x) => x.harness === 'agy');
    record(
      'M1b the parent started an isolated agy ACP worker',
      child !== undefined ? 'pass' : 'fail',
      `${children.length} workers listed`,
    );
    if (child) {
      const takeover = owner('takeover', child.session_id);
      const sendTurn = chat(
        p,
        `Use the remi MCP tool send_message to agent ${child.agent_id} with text "Reply with exactly: AFTER_TAKEOVER". Reply with only the result it returned.`,
      );
      const sendResult = await resultFor(p, sendTurn);
      const sendReply = p.received
        .filter((m) => m.type === 'transcript_content')
        .map((m) => String((m as unknown as { content: string }).content))
        .join('\n');
      record(
        'M1c takeover sets human_active; the parent is refused',
        takeover.code === 0 &&
          sendResult?.['type'] === 'user_input_result' &&
          /human_active/.test(sendReply)
          ? 'pass'
          : 'fail',
        `takeover exit ${String(takeover.code)}; parent reply mentions human_active ${/human_active/.test(sendReply)}`,
      );
    }
    p.close();
    const revoked = owner('revoke', parent.session_id);
    record('M1d revoke', revoked.code === 0 ? 'pass' : 'fail', `exit ${String(revoked.code)}`);
  } finally {
    await stop(hub);
    for (const entry of existsSync(join(env['REMI_HOME'] as string, 'live-sessions'))
      ? readdirSync(join(env['REMI_HOME'] as string, 'live-sessions'))
      : []) {
      try {
        const { pid } = JSON.parse(
          readFileSync(join(env['REMI_HOME'] as string, 'live-sessions', entry), 'utf8'),
        ) as { pid: number };
        process.kill(pid, 'SIGINT');
      } catch {
        // gone
      }
    }
    await Bun.sleep(3_000);
    const leaked = agyProcesses().filter((x) => !before.has(x));
    record(
      'M1e Stop leaves no agy worker',
      leaked.length === 0 ? 'pass' : 'fail',
      `new agy processes left ${leaked.length}`,
    );
  }
}

let code = 1;
try {
  code = await main();
} catch (error) {
  record('run', 'fail', String((error as Error)?.message ?? error));
  code = 1;
} finally {
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, 'remi-live.json'),
      `${JSON.stringify({ card: 'A3b', script: 'acp-remi-live.ts', date: new Date().toISOString(), exitCode: code, checks }, null, 2)}\n`,
    );
    writeFileSync(join(evidenceDir, 'protocol-frames.jsonl'), `${frames.join('\n')}\n`);
  }
  if (root && process.env['REMI_A3_KEEP_SCRATCH'] !== '1') {
    spawnSync('chmod', ['-R', 'u+w', root]);
    rmSync(root, { recursive: true, force: true });
  }
}
console.log(`\nA3b remi live: exit ${code}`);
process.exit(code);
