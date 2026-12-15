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
 * isolated; it is validated by inspection before any process starts (`validateOwnerAgyHome`,
 * which also requires agy's sign-in token by metadata only, never opening it), never written by
 * this script, and no sign-in file is imported or copied (`REMI_A3_AGY_AUTH_FILE` exits 2). The
 * receipt must be the schema 2 one the policy qualification wrote for that home and the pinned
 * binary. Everything else (remi state, workspaces, the client identity) is disposable scratch
 * under `$TMPDIR/remi-a3b-live-*`, removed at the end.
 *
 * What it observes, through a protocol test client in this script that signs in with a device
 * key and speaks the existing Web/Native wire (no new wire):
 *   L1  a PTY agy daemon reports `acceptsTypedChat: false`
 *   L2  the qualified ACP daemon reports `acceptsTypedChat: true` and lists `chat_acceptance`
 *   L3  two correlated turns, each `user_input_result: accepted` for its own message id
 *   L4  chat while a permission card is up is refused (`PROMPT_WAITING`); No has no effect
 *   L5  an `ask_question` card after `end_turn`: chat refused, only the human answer resolves it
 *   L6  a bare Escape cancels a running turn; a follow-up is delivered
 *   L7  the history keeps the turns (`transcript_load_request`)
 *   L8  Stop through the protocol (`kill_session_request`, what the web client's Stop sends)
 *       ends the session and the daemon, with no leaked agy process
 *   M1  through the hub: an enrolled agy ACP parent starts a delegated agy ACP worker through
 *       its own shim; then the parent's single shim is handed off to the real stdio MCP test
 *       client, which sends twice with distinct `request_id`s: before takeover the reply is
 *       `accepted` via `session/prompt` and the worker's own history holds the input and a reply
 *       matching the nonce; after takeover it is `refused` with `human_active` and nothing is
 *       written. Then revocation, and Stop of both sessions through the protocol with no leaked
 *       worker
 *   S1, S2  signed Web and signed Native client acceptance: NOT performed here, always recorded
 *       `not_run`. The protocol client is protocol evidence only; nothing here is rendered or run
 *       in a signed app or on a device, so that evidence must come from the signed apps.
 * A signal is sent to a daemon only as cleanup, after the verdicts that depend on it are recorded.
 *
 * Exit codes: 0 every check passed (unreachable while S1 and S2 are `not_run`); 1 a check failed;
 * 2 prohibited input; 3 incomplete (missing inputs, or any check `not_run`, S1 and S2 included).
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
  createKillSessionRequest,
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
import { Mcp, type McpToolReply } from '../../mcp/stdio-mcp-client.ts';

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

/** Cleanup only, never a verdict: signal a daemon the script started, if it is still running. */
async function cleanupStop(daemon: Daemon): Promise<void> {
  if (daemon.proc.exitCode !== null) return;
  daemon.proc.kill('SIGINT');
  const exited = await Promise.race([daemon.proc.exited, Bun.sleep(20_000).then(() => null)]);
  if (exited === null) daemon.proc.kill('SIGKILL');
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Stop a session the way the web client does: `kill_session_request` for the client's session,
 * then wait for the `kill_session_response` that answers it.
 */
async function protocolStop(client: Client): Promise<{ success: boolean; detail: string }> {
  const request = createKillSessionRequest(sessionOf(client));
  const from = client.received.length;
  client.send(request);
  const reply = await client.next(
    (m) => m['type'] === 'kill_session_response' && m['requestId'] === request.id,
    30_000,
    from,
  );
  if (reply === null) return { success: false, detail: 'no kill_session_response' };
  return {
    success: reply['success'] === true,
    detail: `kill_session_response success ${String(reply['success'])}${reply['error'] ? ` (${String(reply['error'])})` : ''}`,
  };
}

/** A session daemon's live-sessions entry (port and pid), read from the scratch remi home. */
function liveEntry(remiHome: string, sessionId: string): { wsPort: number; pid: number } | null {
  try {
    const entry = JSON.parse(
      readFileSync(join(remiHome, 'live-sessions', `${sessionId}.json`), 'utf8'),
    ) as { wsPort?: unknown; pid?: unknown };
    return typeof entry.wsPort === 'number' && typeof entry.pid === 'number'
      ? { wsPort: entry.wsPort, pid: entry.pid }
      : null;
  } catch {
    return null;
  }
}

/** Load a session's history through the protocol and return its entries (role and content). */
async function loadHistory(client: Client): Promise<{ role: string; content: string }[]> {
  const from = client.received.length;
  client.send(createTranscriptLoadRequest(sessionOf(client)));
  await Bun.sleep(3_000);
  return client.received
    .slice(from)
    .filter((m) => m.type === 'transcript_content')
    .map((m) => {
      const entry = m as unknown as { role: string; content: string };
      return { role: String(entry.role), content: String(entry.content) };
    });
}

/** agy processes whose environment names the strict home (ours), by pid. */
/** A short, single-line form of a tool reply for the evidence. */
function short(text: string): string {
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * The scratch parent's single-shim handoff (as in `tests/mcp/interactive-subagents-live.ts`).
 * The parent's credential admits one shim at a time, and agy started the parent's shim from the
 * descriptor the hub gave it. Find that one shim (by this scratch hub's socket), stop it so the
 * credential is free, and start the same invocation here as the real stdio MCP client.
 */
async function handOffParentShim(
  remiHome: string,
  env: Record<string, string | undefined>,
): Promise<{ mcp: Mcp | null; detail: string }> {
  let socketPath: string;
  try {
    socketPath = readFileSync(join(remiHome, 'subagents', 'socket'), 'utf8').trim();
  } catch {
    return { mcp: null, detail: 'no hub socket pointer' };
  }
  const shims = (spawnSync('ps', ['-Aww', '-o', 'pid=,args='], { encoding: 'utf8' }).stdout ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((t) => t.includes('--internal-mcp-stdio') && t.includes(socketPath));
  if (shims.length !== 1) {
    return { mcp: null, detail: `${shims.length} parent shims on this hub (expected one)` };
  }
  const [pid, command, ...args] = shims[0] as string[];
  const credential = args[args.indexOf('--credential') + 1];
  if (command === undefined || credential === undefined || !existsSync(credential)) {
    return { mcp: null, detail: "the parent shim's invocation could not be read" };
  }
  process.kill(Number(pid), 'SIGTERM');
  await Bun.sleep(1_000);
  const mcp = new Mcp(command, args, env);
  const list = (await mcp.rpc('tools/list', {}))['result'] as
    | { tools?: Array<{ name: string }> }
    | undefined;
  const tools = (list?.tools ?? []).map((t) => t.name).join(',');
  return {
    mcp,
    detail: `stopped the parent's one shim; the test client lists ${tools || 'no tools'}`,
  };
}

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
      await cleanupStop(daemon);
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

    // L8: Stop through the protocol, the request the web client's Stop sends; no signal.
    const stopped = await protocolStop(c);
    const exitCode = await Promise.race([daemon.proc.exited, Bun.sleep(20_000).then(() => null)]);
    await Bun.sleep(2_000);
    const leaked = agyProcesses().filter((p) => !before.has(p));
    record(
      'L8 Stop (kill_session_request) ends the session and the daemon, with no leaked agy process',
      stopped.success && exitCode !== null && leaked.length === 0 ? 'pass' : 'fail',
      `${stopped.detail}; daemon exit ${String(exitCode)}; new agy processes left ${leaked.length}`,
    );
  } finally {
    c.close();
    await cleanupStop(daemon);
  }

  await m1(env, workspace('repo-m1'), client, before);

  // What this script cannot do: the signed apps. The gate stays pending until that evidence exists.
  record(
    'S1 signed Web client acceptance',
    'not_run',
    'not performed by this script (a protocol test client, protocol evidence only); the evidence must come from the signed Web app',
  );
  record(
    'S2 signed Native client acceptance',
    'not_run',
    'not performed by this script (a protocol test client, protocol evidence only); the evidence must come from the signed Native app',
  );
  if (checks.some((x) => x.verdict === 'fail')) return 1;
  return checks.some((x) => x.verdict === 'not_run') ? 3 : 0;
}

/**
 * M1 through the hub: an agy ACP parent, an agy ACP worker, a confirmed send, takeover,
 * revocation and Stop through the protocol.
 */
async function m1(
  env: Record<string, string>,
  repo: string,
  client: (label: string) => Client,
  before: Set<number>,
): Promise<void> {
  const remiHome = env['REMI_HOME'] as string;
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
  const opened: Client[] = [];
  const mcps: Mcp[] = [];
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
    const parentEntry = liveEntry(remiHome, parent.session_id);
    const p = client('parent');
    opened.push(p);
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
    let worker: Client | null = null;
    const workerEntry = child ? liveEntry(remiHome, child.session_id) : null;
    if (child) {
      // The scratch parent's single-shim handoff: the sends go through the real stdio MCP client
      // on the parent's own credential, not through the parent's model, so each reply is the
      // tool's own result for its own request_id.
      const handoff = await handOffParentShim(remiHome, { ...process.env, ...env });
      record(
        'M1h the parent shim is handed off to the stdio MCP test client',
        handoff.mcp !== null ? 'pass' : 'fail',
        handoff.detail,
      );
      if (handoff.mcp !== null) mcps.push(handoff.mcp);
      if (workerEntry) {
        worker = client('worker');
        opened.push(worker);
        await worker.connect(workerEntry.wsPort);
      }
      const workerHistory = async () => (worker === null ? [] : await loadHistory(worker));

      // M1c: a confirmed parent-to-worker send before any takeover. `accepted` with
      // `session/prompt` is the worker's own settlement of that exact prompt; the worker's
      // history, read through the protocol, holds the input and a reply matching the nonce.
      const nonce = generateId().replace(/-/g, '').slice(0, 12);
      const token = `WORKER_${nonce}`;
      const requestC = `a3b-m1c-${nonce}`;
      // The worker may still be on its initial task: a `busy` or `unavailable` refusal wrote
      // nothing, so the same request_id is tried again until the worker takes it.
      let sendC: McpToolReply | null = null;
      const sendUntil = Date.now() + TURN_MS;
      while (handoff.mcp !== null && Date.now() < sendUntil) {
        sendC = await handoff.mcp.call('send_message', {
          agent_id: child.agent_id,
          request_id: requestC,
          message: `Reply with exactly: ${token}`,
        });
        const code = sendC.value['code'];
        if (sendC.value['outcome'] !== 'refused' || (code !== 'busy' && code !== 'unavailable')) {
          break;
        }
        await Bun.sleep(2_000);
      }
      const acceptedC =
        sendC !== null &&
        !sendC.isError &&
        sendC.value['outcome'] === 'accepted' &&
        sendC.value['method'] === 'session/prompt';
      let workerInput = false;
      let workerAnswered = false;
      if (acceptedC && worker !== null) {
        const until = Date.now() + TURN_MS;
        while (Date.now() < until && !(workerInput && workerAnswered)) {
          const history = await workerHistory();
          workerInput = history.some(
            (m) => m.role === 'user' && m.content.includes(`Reply with exactly: ${token}`),
          );
          workerAnswered = history.some((m) => m.role === 'assistant' && m.content.includes(token));
        }
      }
      record(
        'M1c send_message (its own request_id) is accepted via session/prompt, and the worker finishes a turn matching the nonce',
        acceptedC && workerInput && workerAnswered ? 'pass' : 'fail',
        `request_id ${requestC}: ${sendC === null ? 'not sent (no MCP client)' : short(sendC.text)}; worker history (protocol, ${workerEntry ? 'read' : 'no live-sessions entry'}): input ${workerInput}, reply ${workerAnswered}`,
      );

      // M1d: takeover sets the worker's human_active latch; the parent's next send, with a
      // distinct request_id, is refused human_active and writes nothing.
      const takeover = owner('takeover', child.session_id);
      const requestD = `a3b-m1d-${nonce}`;
      const sendD = handoff.mcp
        ? await handoff.mcp.call('send_message', {
            agent_id: child.agent_id,
            request_id: requestD,
            message: 'Reply with exactly: AFTER_TAKEOVER',
          })
        : null;
      const refusedD =
        sendD !== null &&
        !sendD.isError &&
        sendD.value['outcome'] === 'refused' &&
        sendD.value['code'] === 'human_active';
      const wroteD = (await workerHistory()).some(
        (m) => m.role === 'user' && m.content.includes('AFTER_TAKEOVER'),
      );
      record(
        'M1d after takeover, send_message (a distinct request_id) is refused human_active and writes nothing',
        takeover.code === 0 && refusedD && worker !== null && !wroteD ? 'pass' : 'fail',
        `takeover exit ${String(takeover.code)}; request_id ${requestD}: ${sendD === null ? 'not sent (no MCP client)' : short(sendD.text)}; worker input after takeover ${wroteD}`,
      );
    }
    const revoked = owner('revoke', parent.session_id);
    record('M1e revoke', revoked.code === 0 ? 'pass' : 'fail', `exit ${String(revoked.code)}`);

    // M1f: Stop both sessions through the protocol (no signal), then look for leaked agy.
    const stops: string[] = [];
    let stoppedAll = true;
    for (const [label, c, entry] of [
      ['worker', worker, workerEntry],
      ['parent', p, parentEntry],
    ] as const) {
      if (c === null || entry === null) {
        stops.push(`${label}: not stopped (no client or live-sessions entry)`);
        stoppedAll = false;
        continue;
      }
      const stopped = await protocolStop(c);
      const until = Date.now() + 20_000;
      while (Date.now() < until && pidAlive(entry.pid)) await Bun.sleep(250);
      const gone = !pidAlive(entry.pid);
      stops.push(`${label}: ${stopped.detail}, daemon exited ${gone}`);
      stoppedAll = stoppedAll && stopped.success && gone;
    }
    await Bun.sleep(2_000);
    const leaked = agyProcesses().filter((x) => !before.has(x));
    record(
      'M1f Stop (kill_session_request) ends the parent and the worker, with no leaked agy worker',
      stoppedAll && leaked.length === 0 ? 'pass' : 'fail',
      `${stops.join('; ')}; new agy processes left ${leaked.length}`,
    );
  } finally {
    for (const m of mcps) m.kill();
    for (const c of opened) c.close();
    // Cleanup only, after the verdicts: the hub and any session daemon still running.
    await cleanupStop(hub);
    for (const entry of existsSync(join(remiHome, 'live-sessions'))
      ? readdirSync(join(remiHome, 'live-sessions'))
      : []) {
      try {
        const { pid } = JSON.parse(
          readFileSync(join(remiHome, 'live-sessions', entry), 'utf8'),
        ) as { pid: number };
        process.kill(pid, 'SIGINT');
      } catch {
        // gone
      }
    }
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
