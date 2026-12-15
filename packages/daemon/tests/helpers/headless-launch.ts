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

export class HeadlessRuntime implements SessionRuntime {
  /** Every `close()` call, including repeated ones. */
  closeCalls = 0;
  private running = true;

  constructor(readonly childPid: number | null = null) {}

  get isRunning(): boolean {
    return this.running;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.running = false;
  }
}

/** A runtime and no terminal. */
export function headlessLaunch(
  childPid: number | null = null,
): SessionLaunch & { readonly runtime: HeadlessRuntime } {
  return { runtime: new HeadlessRuntime(childPid) };
}
