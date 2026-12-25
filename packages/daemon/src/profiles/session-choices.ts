import {
  type HarnessId,
  type SessionChoiceSelection,
  type SessionChoicesResponseMessage,
  isSessionChoiceText,
  now,
} from '@remi/shared';
import type { HarnessRegistry } from '../harness/registry.ts';
import { withoutRemiSecrets } from '../pty/child-env.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionStore } from '../session/session-store.ts';
import type { Profiles } from './profile-config.ts';
import { profileLaunchEnvironment } from './profile-env.ts';
import { isProfileSelectable } from './visibility.ts';

type Observation = Pick<SessionChoicesResponseMessage, 'status' | 'models' | 'observedAt'>;
const CACHE_MS = 10 * 60_000;

function empty(status: Observation['status']): Observation {
  return { status, models: [], observedAt: now() };
}

export function createSessionChoices(deps: {
  readonly profiles: () => Profiles;
  readonly harnesses: HarnessRegistry;
  readonly live: Pick<SessionRegistryFile, 'listLive'>;
  readonly sessions: Pick<SessionStore, 'findByRemiSessionId'>;
  readonly timeoutMs?: number;
}) {
  const cache = new Map<string, Observation>();
  const pending = new Map<string, Promise<Observation>>();
  const profileTail = new Map<string, Promise<Observation>>();
  return async function choices(
    profileId: string,
    harness: HarnessId,
    selectionPolicy?: Profiles,
  ): Promise<Observation> {
    const profiles = deps.profiles();
    if ('error' in profiles || !isProfileSelectable(profileId, profiles))
      return empty('unavailable');
    const profile = Object.hasOwn(profiles.entries, profileId)
      ? profiles.entries[profileId]
      : undefined;
    if (
      selectionPolicy &&
      ('error' in selectionPolicy ||
        selectionPolicy.entries[profileId]?.revision !== profile?.revision)
    )
      return empty('unavailable');
    const spec = deps.harnesses.get(harness);
    const list = spec?.listSessionChoices;
    if (!list) return empty('not_offered');
    if (profile && !Object.hasOwn(profile, harness)) return empty('not_offered');

    const nowMs = Date.now();
    for (const [key, observation] of cache) {
      if (nowMs - Date.parse(observation.observedAt) >= CACHE_MS) cache.delete(key);
    }
    const key = JSON.stringify([profileId, harness, profile?.revision]);
    const existing = cache.get(key);
    if (existing) return existing;
    const inFlight = pending.get(key);
    if (inFlight) return inFlight;

    // A newer profile revision waits for the older child to exit before it can spawn.
    const signal = AbortSignal.timeout(deps.timeoutMs ?? 10_000);
    const read = async (): Promise<Observation> => {
      try {
        signal.throwIfAborted();
        const env = profile
          ? profileLaunchEnvironment(process.env, profileId, profile)
          : withoutRemiSecrets(process.env);
        const command = Bun.which(spec.command, { PATH: env['PATH'] ?? '' });
        if (!command) return empty('unavailable');
        const running = deps.live.listLive().some((entry) => {
          if (entry.harness !== harness || entry.claudeChildExited) return false;
          const session = deps.sessions.findByRemiSessionId(entry.sessionId);
          return (
            session !== null &&
            session.exitedAt === null &&
            typeof session.harnessSessionId === 'string' &&
            (session.profile ?? 'default') === profileId &&
            session.profileSnapshot?.revision === profile?.revision
          );
        });
        const result = await list({ command, env, running, signal });
        const latest = deps.profiles();
        if (
          signal.aborted ||
          'error' in latest ||
          !isProfileSelectable(profileId, latest) ||
          latest.entries[profileId]?.revision !== profile?.revision
        )
          return empty('unavailable');
        const observed = { ...result, observedAt: now() };
        if (result.status === 'listed' || result.status === 'signed_out') cache.set(key, observed);
        return observed;
      } catch {
        return empty('unavailable');
      }
    };
    const work = Promise.resolve(profileTail.get(profileId))
      .then(read)
      .finally(() => {
        if (profileTail.get(profileId) === work) profileTail.delete(profileId);
      });
    profileTail.set(profileId, work);
    // Even a different profile revision queued behind a process must answer within its own budget.
    const { promise, resolve } = Promise.withResolvers<Observation>();
    const expire = () => resolve(empty('unavailable'));
    signal.addEventListener('abort', expire, { once: true });
    const response = Promise.race([work, promise]).finally(() => {
      if (pending.get(key) === response) pending.delete(key);
      signal.removeEventListener('abort', expire);
    });
    pending.set(key, response);
    return response;
  };
}

export type ReadSessionChoices = ReturnType<typeof createSessionChoices>;

export function selectionIsListed(
  selection: SessionChoiceSelection,
  observation: Observation,
): boolean {
  const { model, effort } = selection;
  if (
    observation.status !== 'listed' ||
    (model !== undefined && !isSessionChoiceText(model)) ||
    (effort !== undefined && !isSessionChoiceText(effort))
  )
    return false;
  // Effort alone has no model to validate against. The catalog's default can differ from the
  // model configured on the machine, so choosing it implicitly would be a guess.
  const listed = observation.models.find((choice) => choice.id === model);
  return listed !== undefined && (effort === undefined || listed.efforts.includes(effort));
}
