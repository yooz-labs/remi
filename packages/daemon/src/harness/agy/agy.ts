/**
 * Antigravity (`agy`) as a {@link Harness}: descriptor values and session construction
 * behind `packages/daemon/src/harness/agy/` (Card A1).
 *
 * `cli.ts` is the sole importer of this directory (`harness-boundary.test.ts`).
 */

import type { Harness, HarnessLaunchContext, HarnessSession } from '../types.ts';
import {
  type AgyLaunchDeps,
  type AgyPreflight,
  checkAgyLaunch,
  createAgySession,
} from './agy-session.ts';

export class AgyHarness implements Harness {
  readonly gracefulExitInput = null;

  constructor(private readonly launchDeps?: AgyLaunchDeps) {}

  resumeArgs(harnessSessionId: string): string[] {
    return ['--conversation', harnessSessionId];
  }

  /** Antigravity transcript paths are workspace-independent and bound dynamically via hooks. */
  transcriptPath(): null {
    return null;
  }

  preflight(userArgs: readonly string[], workingDirectory: string): AgyPreflight {
    if (!this.launchDeps) {
      throw new Error('AgyHarness was built without launch dependencies; it cannot preflight');
    }
    return checkAgyLaunch(this.launchDeps, userArgs, workingDirectory);
  }

  createSession(ctx: HarnessLaunchContext): HarnessSession {
    if (!this.launchDeps) {
      throw new Error(
        'AgyHarness was built without launch dependencies; it cannot create a session',
      );
    }
    return createAgySession(this.launchDeps, ctx);
  }
}
