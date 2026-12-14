/**
 * Shared process-tree lifecycle, stdin-EOF (parent death) watchdog, signal handling,
 * and owned subprocess tracking for native Swift integration test fixtures (#1880).
 *
 * Cleanup signals ONLY Bun.Subprocess handles directly spawned and tracked by this
 * fixture (never scanning PID files or matching external command substrings).
 */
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

export interface FixtureLifecycle {
  readonly signal: AbortSignal;
  readonly lines: AsyncIterable<string>;
  nextLine(): Promise<string | null>;
  isStopping(): boolean;
  isStdinClosed(): boolean;
  checkParentAlive(): Promise<boolean>;
  addCleanup(fn: () => Promise<void> | void): void;
  spawnTracked<T extends Bun.Subprocess>(spawn: () => T): T;
  stopSubprocess(
    proc: Bun.Subprocess | undefined,
    graceMs?: number,
    killGraceMs?: number,
  ): Promise<void>;
  stopTrackedSubprocesses(graceMs?: number, killGraceMs?: number): Promise<void>;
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
 * an abortable `until` helper, owned subprocess tracking, and idempotent singleton `cleanup()`.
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

  const stopTrackedSubprocesses = async (graceMs = 2500, killGraceMs = 1500): Promise<void> => {
    const active = [...trackedSubprocesses];
    trackedSubprocesses.clear();
    await Promise.all(active.map((proc) => stopSubprocess(proc, graceMs, killGraceMs)));
  };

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
      await stopTrackedSubprocesses();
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
    async checkParentAlive() {
      if (stopping || stdinClosed) return false;
      // Yield one macrotask so the runtime polls stdin and delivers any already-pending EOF.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return !stopping && !stdinClosed;
    },
    addCleanup(fn) {
      cleanups.push(fn);
    },
    spawnTracked<T extends Bun.Subprocess>(spawn: () => T): T {
      if (stopping || stdinClosed || controller.signal.aborted) {
        throw new FixtureStoppedError('spawn refused after shutdown began');
      }
      const proc = spawn();
      trackedSubprocesses.add(proc);
      void proc.exited.finally(() => {
        trackedSubprocesses.delete(proc);
      });
      return proc;
    },
    stopSubprocess,
    stopTrackedSubprocesses,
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
