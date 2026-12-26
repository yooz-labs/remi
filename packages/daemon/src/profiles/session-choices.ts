import { existsSync } from 'node:fs';
import {
  type HarnessId,
  type SessionChoiceSelection,
  type SessionChoicesResponseMessage,
  choiceRecord,
  isSessionChoiceEffort,
  isSessionChoiceText,
  now,
} from '@remi/shared';
import type { HarnessRegistry } from '../harness/registry.ts';
import { withoutRemiSecrets } from '../pty/child-env.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import { type SessionStore, storedHarness } from '../session/session-store.ts';
import type { Profiles } from './profile-config.ts';
import { profileLaunchEnvironment } from './profile-env.ts';
import { type ProfileSidecar, sessionProfileOwner } from './session-owner.ts';
import { isProfileSelectable } from './visibility.ts';

type Observation = Pick<SessionChoicesResponseMessage, 'status' | 'models' | 'observedAt'>;
const LISTED_MS = 10 * 60_000;
const UNLISTED_MS = 15_000;

function empty(status: Observation['status']): Observation {
  return { status, models: [], observedAt: now() };
}

export function createSessionChoices(deps: {
  readonly profiles: () => Profiles;
  readonly harnesses: HarnessRegistry;
  readonly live: Pick<SessionRegistryFile, 'listLive'>;
  readonly sessions: Pick<SessionStore, 'findByRemiSessionId'>;
  readonly sidecar?: () => ProfileSidecar;
  readonly timeoutMs?: number;
  readonly monotonicNow?: () => number;
}) {
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  type ProfileHarness = { profileId: string; harness: HarnessId };
  const cache = new Map<string, ProfileHarness & { expires: number; observation: Observation }>();
  const pending = new Map<
    string,
    ProfileHarness & { abort: AbortController; response: Promise<Observation> }
  >();
  const profileTail = new Map<string, Promise<Observation>>();
  const active = new Set<Promise<void>>();

  function noteProfileCheck(profileId: string, harness: HarnessId) {
    for (const [key, entry] of cache)
      if (entry.profileId === profileId && entry.harness === harness) cache.delete(key);
    for (const [key, entry] of pending) {
      if (entry.profileId !== profileId || entry.harness !== harness) continue;
      pending.delete(key);
      entry.abort.abort();
    }
  }

  async function choices(
    profileId: string,
    harness: HarnessId,
    profiles = deps.profiles(),
  ): Promise<Observation> {
    if ('error' in profiles || !isProfileSelectable(profileId, profiles))
      return empty('unavailable');
    const profile = Object.hasOwn(profiles.entries, profileId)
      ? profiles.entries[profileId]
      : undefined;
    const configured = choiceRecord(choiceRecord(profile)?.[harness]);
    const directory = configured?.['dir'];
    const spec = deps.harnesses.get(harness);
    const list = spec?.listSessionChoices;
    if (!list || (profile && typeof directory !== 'string')) return empty('not_offered');
    const sidecar = deps.sidecar?.() ?? { ok: true, entries: {} };
    const timestamp = monotonicNow();
    for (const [key, entry] of cache) if (timestamp >= entry.expires) cache.delete(key);
    const key = JSON.stringify([profileId, harness, profile?.revision]);
    const existing = cache.get(key);
    if (existing) return existing.observation;
    const inFlight = pending.get(key);
    if (inFlight) return inFlight.response;

    const stillSelectable = () => {
      const latest = deps.profiles();
      return (
        !('error' in latest) &&
        isProfileSelectable(profileId, latest) &&
        latest.entries[profileId]?.revision === profile?.revision
      );
    };
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(deps.timeoutMs ?? 10_000)]);
    const { promise, resolve } = Promise.withResolvers<Observation>();
    const expire = () => resolve(empty('unavailable'));
    signal.addEventListener('abort', expire, { once: true });

    const read = async (): Promise<Observation> => {
      try {
        signal.throwIfAborted();
        if (typeof directory === 'string' && !existsSync(directory)) return empty('signed_out');
        if (
          configured &&
          configured['expects'] !== 'subscription' &&
          configured['expects'] !== 'api_key'
        )
          return empty('unavailable');

        while (active.size >= 2) {
          await Promise.race([...active, promise]);
          signal.throwIfAborted();
        }
        if (!stillSelectable()) return empty('unavailable');
        const slot = Promise.withResolvers<void>();
        active.add(slot.promise);
        try {
          const env = profile
            ? profileLaunchEnvironment(process.env, profileId, profile)
            : withoutRemiSecrets(process.env);
          const command = Bun.which(spec.command, { PATH: env['PATH'] ?? '' });
          if (!command) return empty('unavailable');
          const running = deps.live.listLive().some((entry) => {
            if (entry.harness !== harness || entry.claudeChildExited) return false;
            const session = deps.sessions.findByRemiSessionId(entry.sessionId);
            if (
              session === null ||
              session.exitedAt !== null ||
              typeof session.harnessSessionId !== 'string' ||
              session.profileSnapshot?.revision !== profile?.revision
            )
              return false;
            const owner = sessionProfileOwner(session, sidecar, profiles);
            return owner.owner === 'default'
              ? profileId === 'default'
              : owner.owner === 'profile' && owner.id === profileId;
          });
          const result = await Promise.race([
            list({ command, env, running, signal }),
            // The adapter has one second after abort to reap its process group.
            promise.then(async () => {
              await Bun.sleep(1000);
              return undefined;
            }),
          ]);
          if (!result || signal.aborted || !stillSelectable()) return empty('unavailable');
          return { ...result, observedAt: now() };
        } finally {
          active.delete(slot.promise);
          slot.resolve();
        }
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
    const response = Promise.race([work, promise])
      .then((observation) => {
        if (abort.signal.aborted) return empty('unavailable');
        const ttl = observation.status === 'listed' ? LISTED_MS : UNLISTED_MS;
        cache.set(key, { profileId, harness, expires: monotonicNow() + ttl, observation });
        return observation;
      })
      .finally(() => {
        if (pending.get(key)?.abort === abort) pending.delete(key);
        signal.removeEventListener('abort', expire);
      });
    pending.set(key, { profileId, harness, abort, response });
    return response;
  }
  return Object.assign(choices, { noteProfileCheck });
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
    (effort !== undefined && !isSessionChoiceEffort(effort))
  )
    return false;
  // Effort alone has no model to validate against. The catalog's default can differ from the
  // model configured on the machine, so choosing it implicitly would be a guess.
  const listed = observation.models.find((choice) => choice.id === model);
  return listed !== undefined && (effort === undefined || listed.efforts.includes(effort));
}

/** The running session's catalog owner. Re-read this at each selected write. */
export function composerCatalogOwner(
  deps: {
    readonly profiles: () => Profiles;
    readonly sidecar: () => ProfileSidecar;
    readonly sessions: Pick<SessionStore, 'findByRemiSessionId'>;
  },
  sessionId: string,
  harness: HarnessId,
  conversationId: string | null,
): { readonly id: string; readonly revision: string | undefined } | undefined {
  const session = deps.sessions.findByRemiSessionId(sessionId);
  if (
    !session ||
    session.exitedAt !== null ||
    storedHarness(session) !== harness ||
    session.harnessSessionId !== conversationId
  )
    return undefined;
  const profiles = deps.profiles();
  if ('error' in profiles) return undefined;
  const owner = sessionProfileOwner(session, deps.sidecar(), profiles);
  if (owner.owner === 'hidden') return undefined;
  if (owner.owner === 'default') {
    return session.profile === undefined && session.profileSnapshot === undefined
      ? { id: 'default', revision: undefined }
      : undefined;
  }
  const revision = profiles.entries[owner.id]?.revision;
  if (
    !revision ||
    session.profile !== owner.id ||
    session.profileSnapshot?.revision !== revision ||
    !isProfileSelectable(owner.id, profiles)
  )
    return undefined;
  return { id: owner.id, revision };
}
