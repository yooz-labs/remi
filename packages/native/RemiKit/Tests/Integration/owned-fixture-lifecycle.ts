/**
 * Shared process-tree lifecycle, stdin-EOF (parent death) watchdog, signal handling,
 * and scratch-home daemon reaper for native Swift integration test fixtures (#1880).
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export class FixtureStoppedError extends Error {
  constructor(reason: string) {
    super(`Fixture stopped: ${reason}`);
    this.name = 'FixtureStoppedError';
  }
}

export async function stopSubprocess(
  proc: Bun.Subprocess | undefined,
  graceMs = 2500,
  killGraceMs = 1500,
): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Process already exited.
  }
  await Promise.race([proc.exited, Bun.sleep(graceMs)]);
  if (proc.exitCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
    await Promise.race([proc.exited, Bun.sleep(killGraceMs)]);
  }
}

interface ProcessInspection {
  pid: number;
  pgid: number;
  command: string;
}

function inspectProcess(pid: number): ProcessInspection | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const result = Bun.spawnSync(['/bin/ps', '-p', String(pid), '-o', 'pid=,pgid=,command='], {
    stdout: 'pipe',
    stderr: 'ignore',
  });
  if (result.exitCode !== 0) return null;
  const line = new TextDecoder().decode(result.stdout).trim();
  if (!line) return null;
  const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return {
    pid: Number(match[1]),
    pgid: Number(match[2]),
    command: match[3],
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}

function ownPgid(): number {
  return inspectProcess(process.pid)?.pgid ?? -1;
}

function signalVerifiedTarget(target: ProcessInspection, signal: NodeJS.Signals, myPgid: number) {
  const signalOne = (id: number) => {
    try {
      process.kill(id, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        // Ignore EPERM on already-exiting zombies.
      }
    }
  };
  if (target.pgid === target.pid && target.pgid !== myPgid && target.pgid > 1) {
    signalOne(-target.pgid);
  }
  signalOne(target.pid);
}

function readPidFile(filePath: string): number | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

function readJsonPid(filePath: string, keys: readonly string[]): number[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const pids: number[] = [];
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isInteger(value) && value > 1) {
        pids.push(value);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

export interface ReapOptions {
  /** Extra PID files (e.g. consumerPidFile, driver/pid) belonging to this fixture. */
  extraPidFiles?: readonly string[];
  /** Explicit PIDs owned directly by this fixture (e.g. PTYSession.childPid). */
  extraPids?: readonly number[];
  /** Substrings that must appear in `ps -o command=` before signaling a discovered PID. */
  allowedCommandSubstrings: readonly string[];
  /** Grace period after SIGTERM before escalating to SIGKILL. */
  graceMs?: number;
}

/**
 * Terminates any surviving hub, daemon, or fake-agent processes registered under a fixture's
 * private `REMI_HOME` (never touching ambient processes outside `allowedCommandSubstrings`).
 */
export async function reapRemiHomeProcesses(
  remiHome: string | undefined,
  options: ReapOptions,
): Promise<void> {
  const candidates = new Set<number>();
  for (const pid of options.extraPids ?? []) {
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) candidates.add(pid);
  }
  for (const pidFile of options.extraPidFiles ?? []) {
    const pid = readPidFile(pidFile);
    if (pid !== null && pid !== process.pid) candidates.add(pid);
  }
  if (remiHome && fs.existsSync(remiHome)) {
    const daemonPid = readPidFile(join(remiHome, 'daemon.pid'));
    if (daemonPid !== null && daemonPid !== process.pid) candidates.add(daemonPid);

    try {
      for (const name of fs.readdirSync(remiHome)) {
        if (name.startsWith('status-') && name.endsWith('.json')) {
          for (const pid of readJsonPid(join(remiHome, name), ['pid'])) {
            if (pid !== process.pid) candidates.add(pid);
          }
        }
      }
    } catch {
      // Directory may already be removing.
    }

    for (const subdir of ['live-sessions', 'local-endpoints']) {
      const folder = join(remiHome, subdir);
      if (!fs.existsSync(folder)) continue;
      try {
        for (const name of fs.readdirSync(folder)) {
          if (!name.endsWith('.json')) continue;
          for (const pid of readJsonPid(join(folder, name), ['pid', 'claudeChildPid'])) {
            if (pid !== process.pid) candidates.add(pid);
          }
        }
      } catch {
        // Ignore transient directory errors during teardown.
      }
    }
  }

  const targets: ProcessInspection[] = [];
  for (const pid of candidates) {
    const info = inspectProcess(pid);
    if (!info) continue;
    if (options.allowedCommandSubstrings.some((marker) => info.command.includes(marker))) {
      targets.push(info);
    }
  }
  if (targets.length === 0) return;

  const myPgid = ownPgid();
  for (const target of targets) signalVerifiedTarget(target, 'SIGTERM', myPgid);

  const graceMs = options.graceMs ?? 2000;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && targets.some((target) => isAlive(target.pid))) {
    await Bun.sleep(20);
  }

  const survivors = targets.filter((target) => isAlive(target.pid));
  if (survivors.length > 0) {
    for (const target of survivors) signalVerifiedTarget(target, 'SIGKILL', myPgid);
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && survivors.some((target) => isAlive(target.pid))) {
      await Bun.sleep(10);
    }
  }
}

export interface FixtureLifecycle {
  readonly signal: AbortSignal;
  readonly lines: AsyncIterable<string>;
  nextLine(): Promise<string | null>;
  isStopping(): boolean;
  isStdinClosed(): boolean;
  addCleanup(fn: () => Promise<void> | void): void;
  trackSubprocess(proc: Bun.Subprocess | undefined): void;
  stopSubprocess(
    proc: Bun.Subprocess | undefined,
    graceMs?: number,
    killGraceMs?: number,
  ): Promise<void>;
  until(check: () => boolean, label: string, timeoutMs?: number): Promise<void>;
  markInCommandLoop(): void;
  markNormalExit(): void;
  cleanup(): Promise<void>;
}

export interface LifecycleOptions {
  /** If true, closing stdin while inside the command loop does NOT force-exit before `finally` runs. */
  allowPostLoopFinally?: boolean;
}

/**
 * Installs parent-death (`stdin` EOF / `stdout` `EPIPE`) detection, `SIGTERM`/`SIGINT` handlers,
 * an abortable `until` helper, subprocess tracking, and idempotent singleton `cleanup()`.
 */
export function createFixtureLifecycle(options: LifecycleOptions = {}): FixtureLifecycle {
  const controller = new AbortController();
  const cleanups: Array<() => Promise<void> | void> = [];
  const trackedSubprocesses = new Set<Bun.Subprocess>();
  const bufferedLines: string[] = [];
  let notifyWaiter: (() => void) | null = null;
  let stdinClosed = false;
  let stopping = false;
  let inCommandLoop = false;
  let normalExitReached = false;
  let cleanupPromise: Promise<void> | undefined;
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined;

  const wake = () => {
    const fn = notifyWaiter;
    notifyWaiter = null;
    fn?.();
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on('line', (line) => {
    bufferedLines.push(line);
    wake();
  });

  const runCleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      stopping = true;
      if (!controller.signal.aborted) {
        controller.abort(new FixtureStoppedError('cleanup'));
      }
      if (forceExitTimer) {
        clearTimeout(forceExitTimer);
        forceExitTimer = undefined;
      }
      try {
        rl.close();
      } catch {
        // Already closed.
      }
      wake();
      for (const fn of cleanups.splice(0).reverse()) {
        try {
          await fn();
        } catch (err) {
          console.error('Owned cleanup warning:', err);
        }
      }
      await Promise.all([...trackedSubprocesses].map((proc) => stopSubprocess(proc)));
      trackedSubprocesses.clear();
    })();
    return cleanupPromise;
  };

  const triggerParentLoss = (reason: string, exitCode: number) => {
    stopping = true;
    if (!controller.signal.aborted) {
      controller.abort(new FixtureStoppedError(reason));
    }
    try {
      rl.close();
    } catch {
      // Already closed.
    }
    wake();

    const exitAfterCleanup = () => {
      void runCleanup().finally(() => {
        if (!normalExitReached) process.exit(exitCode);
      });
    };

    if (!inCommandLoop || !options.allowPostLoopFinally) {
      // Startup or uninterruptible wait: ensure cleanup runs even if startup Promise hangs.
      forceExitTimer ??= setTimeout(exitAfterCleanup, 250);
      forceExitTimer.unref();
      if (!inCommandLoop) exitAfterCleanup();
    }
  };

  const onStdinEnd = () => {
    if (stdinClosed) return;
    stdinClosed = true;
    wake();
    if (!stopping && !normalExitReached) {
      if (!inCommandLoop) {
        triggerParentLoss('stdin closed during startup', 1);
      } else {
        // Even inside the command loop, if a slow handler is mid-flight, bound how long we wait
        // before running cleanup when the parent disappears.
        forceExitTimer ??= setTimeout(() => {
          void runCleanup().finally(() => {
            if (!normalExitReached) process.exit(0);
          });
        }, 5000);
        forceExitTimer.unref();
      }
    }
  };

  rl.once('close', onStdinEnd);
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinEnd);

  const onStdoutError = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      triggerParentLoss('stdout broken pipe', 1);
    }
  };
  process.stdout.on('error', onStdoutError);

  const onSignal = (sig: NodeJS.Signals) => {
    stopping = true;
    if (!controller.signal.aborted) {
      controller.abort(new FixtureStoppedError(sig));
    }
    try {
      rl.close();
    } catch {
      // Already closed.
    }
    wake();
    const code = sig === 'SIGINT' ? 130 : 143;
    void runCleanup().finally(() => {
      process.exit(normalExitReached ? (process.exitCode ?? 0) : code);
    });
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  const nextLine = async (): Promise<string | null> => {
    while (true) {
      if (bufferedLines.length > 0) {
        return bufferedLines.shift() ?? null;
      }
      if (stdinClosed || stopping) return null;
      await new Promise<void>((resolve) => {
        notifyWaiter = resolve;
      });
    }
  };

  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      inCommandLoop = true;
      while (true) {
        const line = await nextLine();
        if (line === null) break;
        yield line;
      }
    },
  };

  return {
    signal: controller.signal,
    lines,
    nextLine,
    isStopping: () => stopping,
    isStdinClosed: () => stdinClosed,
    addCleanup(fn) {
      cleanups.push(fn);
    },
    trackSubprocess(proc) {
      if (proc) trackedSubprocesses.add(proc);
    },
    stopSubprocess,
    async until(check, label, timeoutMs = 15000) {
      const deadline = performance.now() + timeoutMs;
      while (!check()) {
        if (controller.signal.aborted) {
          throw new FixtureStoppedError(`${label} (${String(controller.signal.reason)})`);
        }
        if (performance.now() >= deadline) {
          throw new Error(`Owned fixture timeout: ${label}`);
        }
        await Bun.sleep(10);
      }
    },
    markInCommandLoop() {
      inCommandLoop = true;
    },
    markNormalExit() {
      normalExitReached = true;
      if (forceExitTimer) {
        clearTimeout(forceExitTimer);
        forceExitTimer = undefined;
      }
    },
    cleanup: runCleanup,
  };
}
