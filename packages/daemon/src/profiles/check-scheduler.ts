import * as os from 'node:os';
import {
  type ProfileStatusHarness,
  errorToString,
  escapeUnsafeText,
  replaceLocalPaths,
} from '@remi/shared';
import { logError } from '../cli/logger.ts';
import { checkLogin } from './login-check.ts';
import type { Profile } from './profile-config.ts';
import { profileLaunchEnvironment } from './profile-env.ts';

interface RevisionCheckState {
  readonly revision: string;
  inFlight?: Promise<readonly ProfileStatusHarness[]> | undefined;
  completedAt?: number;
  harnesses?: readonly ProfileStatusHarness[];
}

export interface ProfileCheckSchedulerOptions {
  readonly cwd?: () => string;
  readonly env?: () => NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly log?: (line: string) => void;
  readonly runCheckLogin?: typeof checkLogin;
  readonly onChanged?: (profileId: string, harness: ProfileStatusHarness['harness']) => void;
}

export interface ProfileCheckScheduler {
  /** Run only if this `(id, profile.revision)` has never been checked (or join an active run). */
  ensureChecked(
    id: string,
    profile: Profile,
    options: { readonly timeoutMs: number },
  ): Promise<readonly ProfileStatusHarness[]>;
  /** Join an in-flight check, return the recent result inside `intervalMs`, or run a new check. */
  check(
    id: string,
    profile: Profile,
    options: { readonly intervalMs: number; readonly timeoutMs: number },
  ): Promise<readonly ProfileStatusHarness[]>;
}

const HARNESS_ORDER: readonly ('claude' | 'codex')[] = ['claude', 'codex'];

export function createCheckScheduler(
  deps: ProfileCheckSchedulerOptions = {},
): ProfileCheckScheduler {
  const getCwd = deps.cwd ?? (() => os.homedir());
  const getEnv = deps.env ?? (() => process.env);
  const now = deps.now ?? (() => Date.now());
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const log = deps.log ?? logError;
  const runCheckLogin = deps.runCheckLogin ?? checkLogin;
  const states = new Map<string, RevisionCheckState>();

  function getOrResetState(id: string, revision: string): RevisionCheckState {
    const existing = states.get(id);
    if (existing && existing.revision === revision) return existing;
    const fresh: RevisionCheckState = { revision };
    states.set(id, fresh);
    return fresh;
  }

  async function executeCheck(
    id: string,
    profile: Profile,
    timeoutMs: number,
  ): Promise<readonly ProfileStatusHarness[]> {
    const configured = HARNESS_ORDER.filter((harness) => profile[harness] !== undefined);
    let env: Record<string, string | undefined>;
    try {
      env = profileLaunchEnvironment(getEnv(), id, profile);
    } catch (error) {
      log(escapeUnsafeText(replaceLocalPaths(errorToString(error))));
      const checkedAt = new Date(now()).toISOString();
      return configured.map((harness) => ({
        harness,
        expects: profile[harness]?.expects ?? '',
        login: 'unknown' as const,
        reason: 'error' as const,
        checkedAt,
      }));
    }
    const cwd = getCwd();
    const safeLog = (line: string) => log(escapeUnsafeText(replaceLocalPaths(line)));
    return Promise.all(
      configured.map(async (harness): Promise<ProfileStatusHarness> => {
        const expects = profile[harness]?.expects ?? '';
        // Unknown billing/auth tokens never spawn probes and never guess from directory absence.
        if (expects !== 'subscription' && expects !== 'api_key') {
          return {
            harness,
            expects,
            login: 'unknown',
            reason: 'not_checked',
            checkedAt: new Date(now()).toISOString(),
          };
        }
        try {
          const outcome = await runCheckLogin({
            harness,
            expects,
            env,
            cwd,
            timeoutMs,
            log: safeLog,
          });
          return {
            harness,
            expects,
            login: outcome.login,
            ...(outcome.source !== undefined && { source: outcome.source }),
            ...(outcome.reason !== undefined && { reason: outcome.reason }),
            checkedAt: new Date(now()).toISOString(),
          };
        } catch (error) {
          safeLog(errorToString(error));
          return {
            harness,
            expects,
            login: 'unknown',
            reason: 'error',
            checkedAt: new Date(now()).toISOString(),
          };
        }
      }),
    );
  }

  function startRun(
    state: RevisionCheckState,
    id: string,
    profile: Profile,
    timeoutMs: number,
  ): Promise<readonly ProfileStatusHarness[]> {
    const run = executeCheck(id, profile, timeoutMs).then(
      (harnesses) => {
        const previous = state.harnesses;
        state.harnesses = harnesses;
        state.completedAt = monotonicNow();
        if (state.inFlight === run) state.inFlight = undefined;
        if (previous && deps.onChanged && states.get(id) === state) {
          for (const { checkedAt: _checkedAt, ...reported } of harnesses) {
            const earlier = previous.find((row) => row.harness === reported.harness);
            if (!earlier) continue;
            const { checkedAt: _earlierAt, ...before } = earlier;
            if (JSON.stringify(before) !== JSON.stringify(reported))
              deps.onChanged(id, reported.harness);
          }
        }
        return harnesses;
      },
      (error) => {
        if (state.inFlight === run) state.inFlight = undefined;
        throw error;
      },
    );
    state.inFlight = run;
    return run;
  }

  return {
    async ensureChecked(id, profile, options) {
      const state = getOrResetState(id, profile.revision);
      if (state.inFlight) return state.inFlight;
      if (state.harnesses !== undefined) return state.harnesses;
      return startRun(state, id, profile, options.timeoutMs);
    },

    async check(id, profile, options) {
      const state = getOrResetState(id, profile.revision);
      if (state.inFlight) return state.inFlight;
      if (
        state.harnesses !== undefined &&
        state.completedAt !== undefined &&
        monotonicNow() - state.completedAt < options.intervalMs
      ) {
        return state.harnesses;
      }
      return startRun(state, id, profile, options.timeoutMs);
    },
  };
}
