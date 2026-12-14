/**
 * Outer-PTY `OPOST` management for raw PTY byte pass-through (#1885).
 *
 * `process.stdin.setRawMode(true)` in Bun/Node puts input into raw mode while
 * leaving `OPOST | ONLCR` enabled on the outer PTY slave. Child TUIs that
 * disable `OPOST` on their own inner PTY (such as `agy`, Bubble Tea v2 /
 * `ultraviolet`) emit bare `\n` (`0x0A`) expecting the terminal cursor to move
 * down one row while keeping its current column, followed by relative `CUF`/`CUB`
 * escapes. When the outer PTY still has `OPOST | ONLCR` active, every bare `\n`
 * is rewritten to `\r\n`, snapping the cursor back to column 1 and garbling
 * line redraws and input echoing.
 *
 * This helper invokes `stty` with stdin redirected to the target terminal file
 * descriptor (`Bun.file(fd)`), which works identically across macOS (BSD `stty`)
 * and Linux (GNU/BusyBox `stty`) without platform-specific `stty -f` / `-F`
 * flags or FFI `termios` struct-layout assumptions.
 *
 * Ordering invariant: callers that also use `process.stdin.setRawMode(true)`
 * must call `enter()` AFTER `setRawMode(true)` so Bun/libuv snapshots the
 * original termios with `opost` intact; otherwise `setRawMode(false)` on exit
 * or suspend would restore `-opost`.
 */

import * as fs from 'node:fs';
import * as tty from 'node:tty';
import { errorToString } from '@remi/shared';

const STTY_CANDIDATE_PATHS = ['/bin/stty', '/usr/bin/stty'] as const;
const STTY_TIMEOUT_MS = 1000;
const OPOST_ON_RE = /(?:^|\s)opost(?:\s|$)/;
const OPOST_OFF_RE = /(?:^|\s)-opost(?:\s|$)/;

export interface TtyRawOutputOptions {
  /** Target terminal file descriptor. Defaults to `1` (stdout). */
  readonly fd?: number;
  /** Override `stty` executable path (defaults to `/bin/stty`, `/usr/bin/stty`, or PATH). Pass `null` to simulate missing `stty`. */
  readonly sttyPath?: string | null;
  /** Optional callback invoked if `stty` fails on a live TTY. */
  readonly onError?: (err: Error) => void;
}

export interface TtyRawOutput {
  /** Disable `OPOST` on the target TTY if it is currently enabled. Safe no-op on non-TTYs. */
  enter(): boolean;
  /** Re-enable `OPOST` if this controller disabled it. Idempotent and safe on non-TTYs. */
  restore(): boolean;
  /** True while this controller holds `OPOST` disabled. */
  readonly isActive: boolean;
}

/**
 * Parse `OPOST` state from `stty -a` output (POSIX/BSD/GNU format).
 * Returns `true` if `opost` is set, `false` if `-opost` is set, or `null` if
 * neither token is present.
 */
export function parseOpostEnabled(sttyOutput: string): boolean | null {
  if (OPOST_OFF_RE.test(sttyOutput)) return false;
  if (OPOST_ON_RE.test(sttyOutput)) return true;
  return null;
}

function resolveSttyPath(override: string | null | undefined): string | null {
  if (override !== undefined) return override;
  for (const candidate of STTY_CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return Bun.which('stty');
}

function isLiveTty(fd: number): boolean {
  if (!Number.isInteger(fd) || fd < 0) return false;
  try {
    return tty.isatty(fd);
  } catch {
    return false;
  }
}

interface SttyRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly error?: Error;
}

function runStty(sttyPath: string, fd: number, args: readonly string[]): SttyRunResult {
  try {
    const result = Bun.spawnSync([sttyPath, ...args], {
      stdin: Bun.file(fd),
      stdout: 'pipe',
      stderr: 'pipe',
      env: { LC_ALL: 'C' },
      timeout: STTY_TIMEOUT_MS,
    });
    const stdout = result.stdout ? Buffer.from(result.stdout).toString('utf8') : '';
    if (result.exitCode === 0) {
      return { ok: true, stdout };
    }
    const stderr = result.stderr ? Buffer.from(result.stderr).toString('utf8').trim() : '';
    const detail = stderr || `exit code ${result.exitCode ?? result.signalCode ?? 'unknown'}`;
    return {
      ok: false,
      stdout,
      error: new Error(`stty ${args.join(' ')} failed on fd ${fd}: ${detail}`),
    };
  } catch (err) {
    return {
      ok: false,
      stdout: '',
      error: new Error(`stty ${args.join(' ')} failed on fd ${fd}: ${errorToString(err)}`),
    };
  }
}

/**
 * Create a fail-safe controller that disables `OPOST` during raw PTY byte
 * pass-through and restores it on detach, suspend, or exit.
 */
export function createTtyRawOutput(options: TtyRawOutputOptions = {}): TtyRawOutput {
  const fd = options.fd ?? 1;
  const sttyOverride = options.sttyPath;
  const onError = options.onError;

  let active = false;

  function reportError(err: Error): void {
    try {
      onError?.(err);
    } catch {
      // Never allow an error logger to crash terminal cleanup.
    }
  }

  return {
    get isActive(): boolean {
      return active;
    },

    enter(): boolean {
      if (active) return true;
      if (!isLiveTty(fd)) return false;

      const sttyPath = resolveSttyPath(sttyOverride);
      if (!sttyPath) {
        reportError(new Error(`stty executable not found; leaving OPOST unchanged on fd ${fd}`));
        return false;
      }

      const inspected = runStty(sttyPath, fd, ['-a']);
      if (!inspected.ok) {
        if (inspected.error) reportError(inspected.error);
        return false;
      }

      // Only disable OPOST if it was enabled before we entered raw mode, so a
      // caller that started with `-opost` does not get `opost` turned on on exit.
      if (parseOpostEnabled(inspected.stdout) !== true) {
        return false;
      }

      const disabled = runStty(sttyPath, fd, ['-opost']);
      if (!disabled.ok) {
        if (disabled.error) reportError(disabled.error);
        return false;
      }

      active = true;
      return true;
    },

    restore(): boolean {
      if (!active) return true;
      active = false;
      if (!isLiveTty(fd)) return true;

      const sttyPath = resolveSttyPath(sttyOverride);
      if (!sttyPath) {
        reportError(new Error(`stty executable not found; could not restore OPOST on fd ${fd}`));
        return false;
      }

      const restored = runStty(sttyPath, fd, ['opost']);
      if (!restored.ok) {
        if (restored.error) reportError(restored.error);
        return false;
      }

      return true;
    },
  };
}
