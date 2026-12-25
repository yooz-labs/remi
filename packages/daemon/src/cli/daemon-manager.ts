/**
 * Background daemon lifecycle management for remi start/stop/status.
 *
 * Uses child_process.spawn with detached:true to launch the session-less
 * `remi serve` hub in the background (#542). The hub self-writes the PID
 * file (~/.remi/daemon.pid) at boot; stop/status resolve the hub via that
 * file, falling back to daemon-status.json for hubs whose PID file is gone.
 */

import { execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import { remiHome } from '../config/remi-home.ts';
import { type LegacyPushPolicy, legacyChannelOpen } from '../notifications/legacy-push-policy.ts';
import { SessionRegistryFile } from '../session/session-registry-file.ts';
import { readLocalDaemonEndpoint } from '../storage/local-daemon-endpoints.ts';
import {
  legacyPushEligibleReadOnly,
  withLegacyPushEligibility,
} from '../storage/secure-push-activation.ts';
import { rotateIfNeeded } from './log-rotation.ts';
import { resolveExistingDirectory } from './path-resolver.ts';
import { formatVersionDrift } from './version-drift.ts';

// Re-exported for existing importers/tests; the definition moved to
// version-drift.ts so `remi ls` shares the exact wording (#766 review).
export { formatVersionDrift };

export const PROFILE_REFUSED_EXIT_CODE = 78;
export class ProfileRefusedError extends Error {
  constructor() {
    super('The session profile was refused.');
  }
}

const REMI_DIR = remiHome();
export const PID_FILE = path.join(REMI_DIR, 'daemon.pid');
const STATUS_FILE = path.join(REMI_DIR, 'daemon-status.json');
const LOG_FILE = path.join(REMI_DIR, 'daemon.log');

function ensureRemiDir(): void {
  fs.mkdirSync(REMI_DIR, { recursive: true });
}

/**
 * Read the PID file and check whether the process it names is alive.
 * Returns null (and unlinks the file) if the file is missing, malformed, or
 * names a dead process. Used by `remi stop`/`status`, and by a booting hub
 * process to probe/clean up the PID file it is about to self-write.
 */
export function readPidFileLive(): number | null {
  let content: string;
  try {
    content = fs.readFileSync(PID_FILE, 'utf-8').trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error(`Warning: cannot read PID file: ${code ?? err}`);
    }
    return null;
  }

  const pid = Number.parseInt(content, 10);
  if (Number.isNaN(pid) || pid <= 0) return null;

  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    // Process not running; clean up stale PID file
    try {
      fs.unlinkSync(PID_FILE);
    } catch (unlinkErr) {
      const code = (unlinkErr as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.error(`Warning: cannot remove stale PID file: ${code}`);
      }
    }
    return null;
  }
}

/**
 * Fallback for `remi status`/`remi stop` when the PID file is missing (#542).
 * Hubs launched outside `startDaemon()` are the NORM, not the exception: the
 * LaunchAgent/systemd unit runs `remi serve` directly, as can the user. Every
 * hub self-writes the PID file at boot, so this fallback should rarely fire;
 * it covers the window before that write lands and any other split-brain edge
 * case. Reads the PID out of the self-written status file instead and
 * confirms it names a live process.
 */
function readStatusFilePidIfAlive(): number | null {
  const status = readStatus();
  const pid = status?.['pid'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function readStatus(): Record<string, unknown> | null {
  try {
    const content = fs.readFileSync(STATUS_FILE, 'utf-8');
    return JSON.parse(content) as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error(
        `Warning: cannot read status file: ${err instanceof Error ? err.message : err}`,
      );
    }
    return null;
  }
}

/** A hub status whose PID is live and agrees with the status file. */
export function readLiveHub(): {
  pid: number;
  port: number;
  status: Record<string, unknown>;
} | null {
  const pid = readPidFileLive() ?? readStatusFilePidIfAlive();
  if (pid === null) return null;
  const status = readStatus();
  if (status === null || status['pid'] !== pid || status['mode'] !== 'hub') return null;
  const port = status['wsPort'];
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0) return null;
  return { pid, port, status };
}

/** Hub endpoint for `remi pair`; older hubs may not report bind or auth (#1275). */
export function readHubStatus(): {
  port: number;
  bind?: string;
  auth?: boolean;
  directTls?: true;
} | null {
  const hub = readLiveHub();
  if (!hub) return null;
  const { pid, port, status } = hub;
  const bind = status['bind'];
  const auth = status['auth'];
  const local = readLocalDaemonEndpoint(port, { home: REMI_DIR, expectedPid: pid });
  if (local.kind === 'invalid') throw new Error('Local daemon endpoint unavailable');
  return {
    port,
    ...(typeof bind === 'string' && { bind }),
    ...(typeof auth === 'boolean' && { auth }),
    // A same-PID local routing hint is enough to refuse an incompatible v1 QR.
    // Its absence says nothing about the listener's transport or PID age.
    ...(local.kind === 'found' && { directTls: true as const }),
  };
}

/**
 * Resolve the command and args to invoke remi.
 * Handles both compiled binary and bun/node script execution.
 */
export function resolveRemiCommand(): { command: string; baseArgs: string[] } {
  // In compiled Bun binaries, process.execPath points to the actual binary,
  // while process.argv[0] may report as "bun" (the embedded runtime).
  // #1170: bundled module paths also identify arbitrary-named release/test artifacts.
  const execPath = process.execPath ?? '';
  const argv0 = process.argv[0] ?? '';
  const argv1 = process.argv[1] ?? '';

  if (import.meta.path.startsWith('/$bunfs/')) {
    return { command: execPath, baseArgs: [] };
  }

  // Compiled binary: execPath ends with /remi (the installed binary)
  if (execPath.endsWith('/remi') || execPath.endsWith('\\remi')) {
    return { command: execPath, baseArgs: [] };
  }

  // Compiled binary: argv[0] ends with /remi
  if (argv0.endsWith('/remi') || argv0.endsWith('\\remi')) {
    return { command: argv0, baseArgs: [] };
  }

  // Running via bun/node: argv[0] is the runtime, argv[1] is the script
  if (argv1 && (argv0.includes('bun') || argv0.includes('node'))) {
    return { command: argv0, baseArgs: [argv1] };
  }

  // Fallback: assume 'remi' is on PATH
  return { command: 'remi', baseArgs: [] };
}

export interface StartOptions {
  /** Port for WebSocket server */
  port?: number | undefined;
  /** Extra args to pass to the daemon */
  extraArgs?: string[] | undefined;
  /**
   * The host the spawned daemon will listen on. Required and undefaulted: the
   * free-port probe below has to ask about the host the child actually binds,
   * or it reports "free" for a port the child then fails on (#880).
   */
  bindHost: string;
  basePort?: number | undefined;
  portRange?: number | undefined;
}

import { findAvailableTcpPort } from '../session/port-utils.ts';
import { DEFAULT_BASE_PORT, DEFAULT_PORT_RANGE } from '../session/session-registry-file.ts';

/**
 * Start the remi HUB in the background (#542): a session-less `remi serve`
 * process. Historically this spawned a one-session `--daemon` that launched
 * Claude in the caller's cwd; that junk-conversation behavior is gone.
 * Returns the PID of the spawned process.
 */
export async function startDaemon(opts: StartOptions): Promise<number> {
  ensureRemiDir();
  const existingPid = readPidFileLive() ?? readStatusFilePidIfAlive();
  if (existingPid) {
    const status = readStatus();
    const port = status?.['wsPort'] ?? 'unknown';
    console.error(`Hub already running (PID ${existingPid}, port ${port}).`);
    console.error('Use `remi stop` to stop it first.');
    process.exit(1);
  }

  // Find a free port before spawning the daemon to avoid EADDRINUSE
  let daemonPort = opts?.port;
  if (!daemonPort) {
    const freePort = await findAvailableTcpPort(
      opts.basePort ?? DEFAULT_BASE_PORT,
      opts.portRange ?? DEFAULT_PORT_RANGE,
      new Set(),
      opts.bindHost,
    );
    if (freePort === null) {
      console.error(
        `All remi ports in range ${opts.basePort ?? DEFAULT_BASE_PORT}-${(opts.basePort ?? DEFAULT_BASE_PORT) + (opts.portRange ?? DEFAULT_PORT_RANGE) - 1} are in use.`,
      );
      console.error('Use --port to specify a different port, or stop an existing remi session.');
      process.exit(1);
    }
    daemonPort = freePort;
  }

  // `remi start` launches the session-less HUB (#542), not a session daemon:
  // no Claude process is spawned in this cwd, no conversation appears in the
  // app. Sessions are created from the app or `remi new`.
  const { command, baseArgs } = resolveRemiCommand();
  const spawnArgs = [...baseArgs, 'serve', '--port', String(daemonPort)];
  if (opts?.extraArgs) {
    spawnArgs.push(...opts.extraArgs);
  }

  rotateIfNeeded(LOG_FILE);
  const logFd = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(logFd, `\n--- Daemon starting at ${new Date().toISOString()} ---\n`);

  // Strip inherited REMI_PORT so the daemon auto-selects a free port
  // (unless the user explicitly passed --port, which is in spawnArgs)
  const childEnv = { ...process.env };
  if (!opts?.port) {
    // biome-ignore lint/performance/noDelete: must truly remove env var from child process
    delete childEnv['REMI_PORT'];
  }

  const child = spawn(command, spawnArgs, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: childEnv,
  });

  const pid = child.pid;
  if (!pid) {
    console.error('Failed to start daemon process.');
    fs.closeSync(logFd);
    process.exit(1);
  }

  // No parent-side PID write: the hub self-writes daemon.pid at boot (#542),
  // which also covers LaunchAgent-launched hubs that never pass through here.
  child.unref();
  fs.closeSync(logFd);

  const failUnexpectedChildExit = (): never => {
    console.error('Hub process exited unexpectedly. Check logs:');
    console.error(`  ${LOG_FILE}`);
    // Remove the hub's self-written PID file only if it actually names the
    // child that just died -- never a concurrently started foreign hub's.
    try {
      const content = fs.readFileSync(PID_FILE, 'utf-8').trim();
      if (Number.parseInt(content, 10) === pid) {
        fs.unlinkSync(PID_FILE);
      }
    } catch (err) {
      // ENOENT expected: the PID file may never have been written or is
      // already cleaned up. Anything else is worth a trace (we're exiting 1
      // anyway; a stale file self-heals via readPidFileLive next start).
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.error(`Warning: could not clean up PID file: ${code ?? err}`);
      }
    }
    process.exit(1);
  };
  const assertChildAlive = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) failUnexpectedChildExit();
    try {
      process.kill(pid, 0);
    } catch {
      failUnexpectedChildExit();
    }
  };

  // Poll until daemon writes daemon-status.json or times out
  const startTime = Date.now();
  const timeout = 5000;
  let port: number | string = 'unknown';

  while (Date.now() - startTime < timeout) {
    const status = readStatus();
    if (status && status['pid'] === pid && status['wsPort']) {
      // #1559: let child exit events drain before accepting same-PID readiness.
      await Bun.sleep(0);
      assertChildAlive();
      const confirmed = readStatus();
      if (confirmed && confirmed['pid'] === pid && confirmed['wsPort']) {
        port = confirmed['wsPort'] as number;
        break;
      }
    }
    assertChildAlive();
    // #1559: sleep asynchronously so Bun can reap a detached child that exits.
    await Bun.sleep(100);
  }

  if (port === 'unknown') {
    // Catch an exit between the final poll and reporting the initializing state.
    await Bun.sleep(0);
    assertChildAlive();
    console.log(`Hub started (PID ${pid}) but did not report its port within ${timeout / 1000}s.`);
    console.log('The hub may still be initializing. Check status with: remi status');
  } else {
    console.log(`Hub started (PID ${pid}, port ${port}).`);
    console.log('Sessions: create from the app or `remi new`.');
  }
  console.log(`Logs: ${LOG_FILE}`);
  return pid;
}

/** A running session daemon, as recorded in the live-sessions registry. */
export interface SessionDaemon {
  readonly pid: number;
  readonly wsPort: number;
  readonly name: string;
}

/**
 * The session daemons running right now, deduplicated by pid.
 *
 * `stop` and `status` resolve the HUB, via `daemon.pid` / `daemon-status.json`.
 * Session daemons write `status-<PORT>.json` instead and are named in neither,
 * so before this existed both commands would announce "Daemon is not running"
 * while `remi ls` happily listed one (#859). The live-sessions registry is the
 * right source: it already reaps entries whose process is gone, so anything it
 * returns names a pid that was alive a moment ago.
 *
 * The hub deliberately never registers itself here, so it cannot appear twice.
 */
export function listSessionDaemons(
  listLive = () => new SessionRegistryFile().listLive(),
): SessionDaemon[] {
  const byPid = new Map<number, SessionDaemon>();
  for (const entry of listLive()) {
    // One daemon can host several sessions; it is still one process to stop.
    if (!byPid.has(entry.pid)) {
      byPid.set(entry.pid, { pid: entry.pid, wsPort: entry.wsPort, name: entry.name });
    }
  }
  return [...byPid.values()];
}

function describeSessionDaemon(d: SessionDaemon): string {
  return `  PID ${d.pid}  port ${d.wsPort}  ${d.name}`;
}

/**
 * SIGTERM, then SIGKILL if it will not go. Returns whether the process is gone.
 *
 * Used for session daemons, which have no graceful RPC path of their own here —
 * and which, when wedged badly enough to ignore their socket, could previously
 * only be removed with `pkill` (#859).
 */
export interface SignalDeps {
  readonly signal: (pid: number, sig: NodeJS.Signals | 0) => void;
  readonly sleep: (ms: number) => void;
}

const realSignals: SignalDeps = {
  signal: (pid, sig) => process.kill(pid, sig),
  sleep: (ms) => Bun.sleepSync(ms),
};

export function terminatePid(pid: number, graceMs = 3000, deps: SignalDeps = realSignals): boolean {
  try {
    deps.signal(pid, 'SIGTERM');
  } catch (err) {
    // Already gone is success; anything else is not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    try {
      deps.signal(pid, 0);
    } catch {
      return true;
    }
    deps.sleep(100);
  }
  try {
    deps.signal(pid, 'SIGKILL');
  } catch {
    // Raced with its own exit.
  }
  deps.sleep(200);
  try {
    deps.signal(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Stop every session daemon, reporting each. Returns how many are now gone. */
export function stopSessionDaemons(
  daemons: readonly SessionDaemon[],
  deps: SignalDeps = realSignals,
): number {
  let stopped = 0;
  for (const d of daemons) {
    if (terminatePid(d.pid, 3000, deps)) {
      console.log(`Stopped session daemon PID ${d.pid} (port ${d.wsPort}, ${d.name})`);
      stopped++;
    } else {
      console.error(`Could not stop session daemon PID ${d.pid} (port ${d.wsPort}, ${d.name})`);
    }
  }
  return stopped;
}

/**
 * Returns the exit code the CLI should use. Previously `void`, which meant a
 * daemon that survived SIGKILL was still reported as a clean stop -- so
 * `remi stop --all && echo ok` printed `ok` with a daemon still running.
 */
export function stopDaemon(opts: { all?: boolean } = {}): number {
  const pid = readPidFileLive() ?? readStatusFilePidIfAlive();
  const sessions = listSessionDaemons();

  if (!pid) {
    // "No running daemon found" was a lie whenever session daemons existed,
    // and it is the message that sent a user to `pkill` (#859).
    if (sessions.length === 0) {
      console.error('No running daemon found.');
      process.exit(1);
    }
    if (opts.all !== true) {
      console.log('No hub is running, but these session daemons are:');
      for (const d of sessions) console.log(describeSessionDaemon(d));
      console.log('');
      console.log('Stop them with "remi stop --all", or one at a time with "remi kill <name>".');
      // Nothing was stopped, so this is not a success.
      return 1;
    }
    return stopSessionDaemons(sessions) === sessions.length ? 0 : 1;
  }

  console.log(`Stopping daemon (PID ${pid})...`);

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    const msg = errorToString(err);
    console.error(`Failed to send SIGTERM: ${msg}`);
    process.exit(1);
  }

  // Wait up to 5 seconds for graceful exit
  const startTime = Date.now();
  const timeout = 5000;

  while (Date.now() - startTime < timeout) {
    try {
      process.kill(pid, 0);
      Bun.sleepSync(200);
    } catch {
      cleanupFiles(pid);
      console.log('Daemon stopped.');
      return finishSessionDaemons(sessions, opts.all === true);
    }
  }

  console.error('Daemon did not stop gracefully; sending SIGKILL...');
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') {
      const msg = errorToString(err);
      console.error(`Warning: SIGKILL failed: ${msg}`);
      console.error('The daemon process may still be running.');
    }
  }
  Bun.sleepSync(200);
  cleanupFiles(pid);
  console.log('Daemon killed.');
  return finishSessionDaemons(sessions, opts.all === true);
}

/**
 * Stop the session daemons too, or — when not asked to — NAME them.
 *
 * Silence here is what made `remi stop` feel broken: it stopped the hub,
 * reported success, and left processes running that the user then had to find
 * with `pkill`. Whatever this does not stop, it says (#859).
 */
function finishSessionDaemons(sessions: readonly SessionDaemon[], all: boolean): number {
  if (sessions.length === 0) return 0;
  if (all) {
    return stopSessionDaemons(sessions) === sessions.length ? 0 : 1;
  }
  console.log('');
  console.log(`${sessions.length} session daemon(s) are still running:`);
  for (const d of sessions) console.log(describeSessionDaemon(d));
  console.log('Stop these too with "remi stop --all".');
  // The hub stopped, which is what was asked for.
  return 0;
}

export function noHubWarning(policy: LegacyPushPolicy): string {
  if (!legacyChannelOpen(policy) || !legacyPushEligibleReadOnly(REMI_DIR)) {
    return 'No remi hub is running, so your phone will not get notifications for this session and sees it only by connecting to its port directly. Start the hub with: remi start';
  }
  return "No remi hub is running, so your phone may not see this session's questions or get its notifications. Start the hub with: remi start";
}

export function showDaemonStatus(installedVersion?: string, policy: LegacyPushPolicy = {}): void {
  const pid = readPidFileLive() ?? readStatusFilePidIfAlive();
  const sessions = listSessionDaemons();
  if (!pid) {
    console.log(noHubWarning(policy));
    // Saying "Daemon is not running" while `remi ls` lists one is how a user
    // ends up reaching for `pkill` (#859). Both statements were about
    // different things; only one of them said so.
    if (sessions.length === 0) {
      console.log('Daemon is not running.');
      return;
    }
    console.log('No hub is running.');
    console.log(`${sessions.length} session daemon(s) running:`);
    for (const d of sessions) console.log(describeSessionDaemon(d));
    console.log('');
    console.log('Start a hub with "remi start"; stop these with "remi stop --all".');
    return;
  }

  const status = readStatus();
  if (status && status['pid'] === pid) {
    console.log(`Daemon running (PID ${pid})`);
    if (status['mode'] === 'hub') {
      console.log('  Mode: hub');
    }
    console.log(`  Port: ${status['wsPort']}`);
    console.log(`  Connections: ${status['connections']}`);
    console.log(`  Status: ${status['sessionStatus']}`);
    const adapters = status['adapters'];
    if (Array.isArray(adapters) && adapters.length > 0) {
      console.log(`  Adapters: ${adapters.join(', ')}`);
    }
    const version = status['version'];
    if (typeof version === 'string' && version.length > 0) {
      console.log(`  Version: ${version}`);
      const drift = formatVersionDrift(version, installedVersion);
      if (drift) {
        console.log(`  WARNING: daemon ${drift}`);
      }
    }
  } else {
    console.log(`Daemon running (PID ${pid}), no status info available.`);
  }

  console.log(`  Logs: ${LOG_FILE}`);

  if (sessions.length > 0) {
    console.log('');
    console.log(`${sessions.length} session daemon(s) running:`);
    for (const d of sessions) console.log(describeSessionDaemon(d));
  }
}

export function showDaemonLogs(lines = 50): void {
  if (!fs.existsSync(LOG_FILE)) {
    console.error(`No daemon log found at ${LOG_FILE}`);
    return;
  }
  try {
    const output = execSync(`tail -n ${lines} "${LOG_FILE}"`, { encoding: 'utf-8' });
    console.log(output);
  } catch (err) {
    const msg = errorToString(err);
    console.error(`Failed to read daemon log: ${msg}`);
  }
}

export interface SpawnResult {
  readonly pid: number;
  readonly port: number;
  readonly sessionId: string;
}

/**
 * Spawn a new remi daemon process on a specific port.
 * Unlike startDaemon(), this does not check for existing daemons or write PID files.
 * Polls the live-sessions registry until the new daemon registers.
 */
/**
 * A delegated launch (M1): the child also gets the hub's private IPC channel on `stdio[3]`, and
 * `onSpawn` receives its process handle right after the spawn, before the child registers, so
 * the hub can send the launch descriptor the child waits for.
 */
export interface DelegatedSpawn {
  readonly onSpawn: (child: ReturnType<typeof spawn>, pid: number) => void;
  /**
   * The hub's authority recheck, run here after every asynchronous step of the spawn's
   * preparation, immediately before `spawn()` (ADV-M1); a reason stops the launch with nothing
   * spawned (`DelegationStoppedError`).
   */
  readonly beforeSpawn?: (() => Promise<string | null>) | undefined;
}

/** A delegated launch the hub's last authority check stopped right before its spawn (M1). */
export class DelegationStoppedError extends Error {
  constructor(readonly reason: string) {
    super(`The delegating parent lost its authority: ${reason}`);
    this.name = 'DelegationStoppedError';
  }
}

export async function spawnRemiDaemon(
  port: number,
  directory?: string,
  extraArgs: string[] = [],
  timeoutMs = 10000,
  delegated?: DelegatedSpawn,
  selection?: import('@remi/shared').SessionChoiceSelection,
  allowed?: () => boolean,
): Promise<SpawnResult> {
  ensureRemiDir();
  const { SessionRegistryFile } = await import('../session/session-registry-file.ts');
  const liveRegistry = new SessionRegistryFile();

  const { command, baseArgs } = resolveRemiCommand();
  const spawnArgs = [...baseArgs, '--daemon', '--port', String(port)];
  if (directory) {
    spawnArgs.push('--dir', directory);
  }
  // Before the caller's arguments, which end with `--harness <id> [-- <args>]`.
  if (delegated) spawnArgs.push('--internal-delegation');
  if (selection?.model !== undefined) spawnArgs.push('--internal-session-model', selection.model);
  if (selection?.effort !== undefined)
    spawnArgs.push('--internal-session-effort', selection.effort);
  spawnArgs.push(...extraArgs);

  rotateIfNeeded(LOG_FILE);
  const logFd = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(logFd, `\n--- Spawning daemon on port ${port} at ${new Date().toISOString()} ---\n`);

  const childEnv = { ...process.env };
  // biome-ignore lint/performance/noDelete: must truly remove env var from child process
  delete childEnv['REMI_PORT'];
  // Marks this process as a spawned session child (#542). Any parent daemon
  // (hub or single-session) handling create_session_request spawns children
  // through here; the child's StatusWriter then writes the per-port
  // status-<PORT>.json a wrapper would, instead of clobbering the parent's
  // own ~/.remi/daemon-status.json.
  childEnv['REMI_SPAWNED_CHILD'] = '1';
  // Secure recipients use the capability-proved hub sender. Keep inheritance
  // only for the existing plaintext compatibility path until its latch retires.
  if (!withLegacyPushEligibility(REMI_DIR, () => true).allowed) {
    // biome-ignore lint/performance/noDelete: the credential must be absent from the child
    delete childEnv['REMI_PUSH_SECRET'];
  }

  // #1025: without this, the child inherits OUR cwd (the hub's, for a
  // hub-spawned child), so anything the child reads from process.cwd()
  // before its own --dir chdir logic runs — e.g. gitInfo at module load —
  // names the wrong project.
  const childCwd = resolveExistingDirectory(directory);

  // M1: the delegating parent's authority, after every await above and with none between this
  // check and the spawn.
  if (delegated?.beforeSpawn !== undefined) {
    let reason: string | null;
    try {
      reason = await delegated.beforeSpawn();
    } catch {
      reason = 'the delegating parent could not be confirmed';
    }
    if (reason !== null) {
      fs.closeSync(logFd);
      throw new DelegationStoppedError(reason);
    }
  }

  let child: ReturnType<typeof spawn>;
  try {
    if (allowed && !allowed()) throw new Error('Session launch authorization is no longer current');
    child = spawn(command, spawnArgs, {
      detached: true,
      stdio: delegated ? ['ignore', logFd, logFd, 'ipc'] : ['ignore', logFd, logFd],
      env: childEnv,
      ...(childCwd !== undefined && { cwd: childCwd }),
    });
  } catch (err) {
    fs.closeSync(logFd);
    const msg = errorToString(err);
    throw new Error(`Failed to spawn daemon (command: ${command}): ${msg}`);
  }

  const pid = child.pid;
  if (!pid) {
    fs.closeSync(logFd);
    throw new Error(`Failed to start daemon process (command: ${command})`);
  }

  if (delegated) {
    try {
      delegated.onSpawn(child, pid);
    } catch {
      // The channel closes itself on a failed launch frame; the registration wait still runs.
    }
  }

  let exitCode: number | null | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    });
  });
  child.unref();
  fs.closeSync(logFd);

  // Poll live-sessions registry until the new daemon registers
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (exitCode === PROFILE_REFUSED_EXIT_CODE) {
      throw new ProfileRefusedError();
    }
    if (exitCode !== undefined) {
      throw new Error(`Daemon process exited unexpectedly. Check logs: ${LOG_FILE}`);
    }
    const entries = liveRegistry.listLive();
    const entry = entries.find((e) => e.wsPort === port && e.pid === pid);
    if (entry) {
      return { pid, port, sessionId: entry.sessionId };
    }

    // Check if process is still alive
    try {
      process.kill(pid, 0);
    } catch {
      // Allow the child's exit event to supply its code before classifying it.
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
      if (exitCode === PROFILE_REFUSED_EXIT_CODE) {
        throw new ProfileRefusedError();
      }
      throw new Error(`Daemon process exited unexpectedly. Check logs: ${LOG_FILE}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Daemon did not register within ${timeoutMs / 1000}s. Check logs: ${LOG_FILE}`);
}

/**
 * Remove the hub's PID and status files after `stopDaemon()` confirmed
 * `stoppedPid` died — but only the ones still naming that process. A new hub
 * (LaunchAgent restart, concurrent `remi start`) may have already claimed
 * either file in the stop window; unlinking unconditionally would erase the
 * live hub's record and leave it invisible to `remi stop`/`status` (#740
 * review — same race class as the hub's guarded self-cleanup in cli.ts).
 * Exported for tests.
 */
export function cleanupFiles(stoppedPid: number): void {
  const owners: Array<{ file: string; readOwner: () => number | null }> = [
    {
      file: PID_FILE,
      readOwner: () => {
        const pid = Number.parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
        return Number.isNaN(pid) ? null : pid;
      },
    },
    {
      file: STATUS_FILE,
      readOwner: () => {
        const pid = readStatus()?.['pid'];
        return typeof pid === 'number' ? pid : null;
      },
    },
  ];
  for (const { file, readOwner } of owners) {
    try {
      const owner = readOwner();
      if (owner !== null && owner !== stoppedPid) {
        console.log(`Note: ${path.basename(file)} now names PID ${owner} (a new hub); leaving it.`);
        continue;
      }
      fs.unlinkSync(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.error(`Warning: could not remove ${path.basename(file)}: ${code}`);
      }
    }
  }
}
