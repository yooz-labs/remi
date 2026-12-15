/**
 * A launch without a terminal (A3a), for the absent-terminal paths no production harness
 * produces yet. It is a `SessionLaunch` with a runtime and no `terminal`, registered with the
 * real `SessionRegistry` and driven through the real handlers, so a test sees exactly what a
 * handler does when the session has no PTY: refuse or do nothing, before any PTY call.
 *
 * The runtime has no process behind it. `close()` ends it once and counts every call, so a test
 * can tell the registry's close from the exit path (which does not close) and a repeated close
 * from a first one.
 */

import type { SessionLaunch, SessionRuntime } from '../../src/harness/types.ts';

/**
 * What a test can make a headless runtime's `close()` do: `onClose` runs synchronously inside the
 * call (a runtime that reports its exit from within close), and `settle` is awaited before close
 * resolves (a close still in flight).
 */
export interface HeadlessRuntimeHooks {
  readonly onClose?: () => void;
  readonly settle?: Promise<void>;
}

export class HeadlessRuntime implements SessionRuntime {
  /** Every `close()` call, including repeated ones. */
  closeCalls = 0;
  private running = true;

  constructor(
    readonly childPid: number | null = null,
    private readonly hooks: HeadlessRuntimeHooks = {},
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.running = false;
    this.hooks.onClose?.();
    await this.hooks.settle;
  }
}

/** A runtime and no terminal. */
export function headlessLaunch(
  childPid: number | null = null,
  hooks: HeadlessRuntimeHooks = {},
): SessionLaunch & { readonly runtime: HeadlessRuntime } {
  return { runtime: new HeadlessRuntime(childPid, hooks) };
}
