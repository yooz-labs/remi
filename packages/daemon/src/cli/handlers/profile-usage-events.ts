import {
  type ProfileUsageResponseMessage,
  type ProfileUsageRow,
  type ProfileUsageWindow,
  type UUID,
  createError,
  generateId,
  now,
} from '@remi/shared';
import {
  DEFAULT_USAGE_THRESHOLDS,
  type Profile,
  type Profiles,
} from '../../profiles/profile-config.ts';
import {
  type RefreshCandidate,
  type UsageRefresh,
  selectCodexRefresh,
} from '../../profiles/usage-refresh.ts';
import type { UsageStore } from '../../profiles/usage-store.ts';
import { isProfileHidden } from '../../profiles/visibility.ts';
import type { SendToConnection } from './trivial-events.ts';

type Store = UsageStore;
type CodexWindow = NonNullable<NonNullable<ReturnType<Store['read']>['codex']>['primary']>;
type Observation = ReturnType<Store['readForProfile']>;
type Refresher = Pick<UsageRefresh, 'refresh'>;
type Source = ProfileUsageWindow['source'];

function codexWindow(
  id: string,
  window: CodexWindow | undefined,
  forWarning: boolean,
): ProfileUsageWindow[] {
  if (!window) return [];
  const observedAt =
    window.usedPercent?.observedAt ??
    window.resetsAt?.observedAt ??
    window.windowDurationMins?.observedAt;
  if (observedAt === undefined) return [];
  const use = window.usedPercent;
  const resets = window.resetsAt;
  // A fresh reset-only patch cannot turn an old percentage into a new-period warning.
  const percent =
    forWarning && use && resets && resets.observedAt > use.observedAt ? undefined : use;
  return [
    {
      id: `codex:${id}`,
      source: 'codex',
      observedAt,
      ...(percent && { usedPercent: percent.value }),
      ...(window.resetsAt && { resetsAt: window.resetsAt.value }),
      ...(window.windowDurationMins && { lengthMinutes: window.windowDurationMins.value }),
    },
  ];
}

export function usageWindows(
  observation: Observation,
  forWarning = false,
): {
  windows: ProfileUsageWindow[];
  buckets: { id: string; windows: ProfileUsageWindow[] }[];
} {
  const claude = observation.claude.windows;
  const codex = observation.codex.observation;
  const windows: ProfileUsageWindow[] = [];
  for (const [field, minutes] of [
    ['fiveHour', 300],
    ['sevenDay', 10080],
  ] as const) {
    const reading = claude?.[field];
    if (reading)
      windows.push({
        id: `claude:${field}`,
        source: 'claude',
        lengthMinutes: minutes,
        usedPercent: reading.usedPercentage,
        observedAt: reading.capturedAt,
        ...(reading.resetsAt !== undefined && { resetsAt: reading.resetsAt }),
      });
  }
  windows.push(
    ...codexWindow('primary', codex?.primary, forWarning),
    ...codexWindow('secondary', codex?.secondary, forWarning),
  );
  const buckets = Object.entries(codex?.buckets ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, bucket]) => ({
      id,
      windows: [
        ...codexWindow(`bucket:${id}:primary`, bucket.primary, forWarning),
        ...codexWindow(`bucket:${id}:secondary`, bucket.secondary, forWarning),
      ],
    }));
  return { windows, buckets };
}

export function profileObservation(store: Store, id: string, entry: Profile | undefined) {
  return store.readForProfile(id, {
    ...(entry?.claude && { claude: entry.claude.expects }),
    ...(entry?.codex && { codex: entry.codex.expects }),
  });
}

function codexSubscription(observation: Observation, entry: Profile | undefined): boolean {
  return (
    observation.codex.availability !== 'not_applicable' &&
    (entry?.codex?.expects === 'subscription' ||
      observation.codex.availability === 'observed' ||
      observation.codex.observation?.accountType?.value === 'chatgpt')
  );
}

function visibleEntries(profiles: Profiles): [string, Profile | undefined][] {
  if ('error' in profiles) return [];
  return [
    ['default', undefined],
    ...Object.entries(profiles.entries).filter(([id]) => !isProfileHidden(id, profiles)),
  ];
}

function projectRow(
  store: Store,
  candidates: readonly RefreshCandidate[],
  id: string,
  entry: Profile | undefined,
  account: { same: string[]; compared: boolean } | undefined,
): ProfileUsageRow {
  const observation = profileObservation(store, id, entry);
  const codex = observation.codex.observation;
  const { windows, buckets } = usageWindows(observation);
  const subscription = codexSubscription(observation, entry);
  const claudeObserved = observation.claude.availability === 'observed';
  const codexOwner = selectCodexRefresh(candidates);
  const refreshSource: Source | null = codexOwner
    ? 'codex'
    : claudeObserved
      ? 'claude'
      : subscription
        ? 'codex'
        : null;
  const billing =
    subscription || codexOwner || entry?.claude?.expects === 'subscription' || claudeObserved
      ? 'subscription'
      : observation.claude.billing === 'per_request' || observation.codex.billing === 'per_request'
        ? 'api_key'
        : observation.claude.availability === 'not_reported' ||
            observation.codex.availability === 'not_reported' ||
            codex?.accountType?.value === 'amazonBedrock' ||
            codex?.accountType?.value === 'gcp'
          ? 'unreported'
          : 'unknown';
  const relation = observation.codex.availability !== 'not_applicable' ? account : undefined;
  const { refreshedAt, accountChangedAt } = store.read(id);
  return {
    id,
    label: entry?.label ?? 'Default sign-in',
    billing,
    refreshSource,
    windows,
    ...(buckets.length > 0 && { buckets }),
    ...(codex?.ordinaryUsageAllowed && { ordinaryUsageAllowed: codex.ordinaryUsageAllowed.value }),
    ...(codex?.rateLimitReachedType && { limitReached: codex.rateLimitReachedType.value }),
    ...(codex?.planType && { plan: codex.planType.value }),
    ...(entry?.claude?.expects === 'subscription' && { planDeclared: 'subscription' }),
    ...(relation?.same.length && { sameAccountAs: relation.same }),
    ...(relation?.compared && { sameAccount: relation.same.length > 0 }),
    ...(accountChangedAt !== undefined && { accountChangedAt }),
    ...(refreshedAt !== undefined && { refreshedAt }),
    thresholds: entry?.thresholds ?? DEFAULT_USAGE_THRESHOLDS,
  };
}

type Subscriber = { allowed: () => boolean; last: string };

export function createProfileUsageHandlers(deps: {
  profiles: () => Profiles;
  store: () => Store;
  refresh: () => Refresher;
  candidates: (
    profiles: Profiles,
    onError: (error: unknown) => void,
  ) => ReadonlyMap<string, readonly RefreshCandidate[]>;
  send: SendToConnection;
  logFailure?: (error: unknown) => void;
}) {
  const subscribers = new Map<UUID, Subscriber>();
  let timer: ReturnType<typeof setInterval> | undefined;

  let reported = false;
  function report(error: unknown): void {
    if (reported) return;
    reported = true;
    deps.logFailure?.(error);
  }
  function policy(): Exclude<Profiles, { error: string }> | undefined {
    try {
      const current = deps.profiles();
      if (!('error' in current)) return current;
      report(new Error('Profile usage policy unavailable'));
    } catch (error) {
      report(error);
    }
  }

  function snapshot(profiles: Profiles): ProfileUsageRow[] | undefined {
    try {
      const entries = visibleEntries(profiles);
      const store = deps.store();
      const candidates = deps.candidates(profiles, report);
      const accounts = store.compareVisibleCodex(
        entries.filter(([, entry]) => entry?.codex?.expects !== 'api_key').map(([id]) => id),
        report,
      );
      return entries.flatMap(([id, entry]) => {
        try {
          return [projectRow(store, candidates.get(id) ?? [], id, entry, accounts.get(id))];
        } catch (error) {
          report(error);
          return [];
        }
      });
    } catch (error) {
      report(error);
    }
  }

  function refuse(connectionId: UUID, requestId: UUID): void {
    deps.send(
      connectionId,
      createError('PROFILE_UNAVAILABLE', 'Profile usage is unavailable', { requestId }),
    );
  }

  function forget(connectionId: UUID): void {
    subscribers.delete(connectionId);
    if (subscribers.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function tick(): void {
    const current = policy();
    const profiles = current ? snapshot(current) : undefined;
    const encoded = profiles && JSON.stringify(profiles);
    for (const [id, subscriber] of subscribers) {
      if (!subscriber.allowed()) {
        forget(id);
        continue;
      }
      if (!profiles || encoded === undefined || subscriber.last === encoded) continue;
      if (
        deps.send(id, {
          type: 'profile_usage_update',
          id: generateId(),
          timestamp: now(),
          profiles,
        })
      )
        subscriber.last = encoded;
    }
  }

  function reply(
    connectionId: UUID,
    requestId: UUID,
    profiles: ProfileUsageRow[],
    refresh?: ProfileUsageResponseMessage['refresh'],
  ): boolean {
    return deps.send(connectionId, {
      type: 'profile_usage_response',
      id: generateId(),
      timestamp: now(),
      requestId,
      profiles,
      ...(refresh && { refresh }),
    });
  }

  return {
    forget,
    tick,
    onProfileUsageRequest(connectionId: UUID, requestId: UUID, allowed: () => boolean): void {
      if (!allowed()) return;
      const current = policy();
      const profiles = current ? snapshot(current) : undefined;
      if (!allowed()) return;
      if (!profiles) {
        refuse(connectionId, requestId);
        return;
      }
      if (!reply(connectionId, requestId, profiles)) return;
      subscribers.set(connectionId, { allowed, last: JSON.stringify(profiles) });
      timer ??= setInterval(tick, 1000);
      timer.unref();
    },
    async onProfileUsageRefreshRequest(
      connectionId: UUID,
      requestId: UUID,
      id: string,
      allowed: () => boolean,
    ): Promise<void> {
      const available = () => {
        if (!allowed()) return false;
        const current = policy();
        return !!current && !isProfileHidden(id, current);
      };
      if (!allowed()) return;
      const initial = policy();
      if (!initial || isProfileHidden(id, initial)) return refuse(connectionId, requestId);
      let outcome: NonNullable<ProfileUsageResponseMessage['refresh']>['outcome'] = 'error';
      try {
        const entry = initial.entries[id];
        const observation = profileObservation(deps.store(), id, entry);
        outcome = await deps
          .refresh()
          .refresh(
            id,
            codexSubscription(observation, entry),
            observation.claude.availability === 'observed',
            available,
          );
      } catch (error) {
        report(error);
      }
      if (!allowed()) return;
      const current = policy();
      if (!current || isProfileHidden(id, current)) return refuse(connectionId, requestId);
      const profiles = snapshot(current);
      if (!profiles) {
        refuse(connectionId, requestId);
        return;
      }
      reply(connectionId, requestId, profiles, { id, outcome });
    },
  };
}
