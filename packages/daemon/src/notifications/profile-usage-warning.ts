import { profileObservation, usageWindows } from '../cli/handlers/profile-usage-events.ts';
import { DEFAULT_USAGE_THRESHOLDS, type Profiles } from '../profiles/profile-config.ts';
import type { UsageStore } from '../profiles/usage-store.ts';
import { isProfileHidden } from '../profiles/visibility.ts';
import type { NotificationDispatcher } from './notification-dispatcher.ts';
import { usageWarningCollapseId, warningWindow } from './usage-warning.ts';

export async function deliverProfileUsageWarning(
  profile: string,
  source: 'claude' | 'codex',
  deps: {
    profiles: () => Profiles;
    store: () => UsageStore;
    key: (store: UsageStore) => Uint8Array;
    dispatcher: Pick<NotificationDispatcher, 'pushUsageWarning'>;
  },
): Promise<void> {
  const policy = deps.profiles();
  if ('error' in policy || isProfileHidden(profile, policy)) return;
  const entry = policy.entries[profile];
  const store = deps.store();
  const key = deps.key(store);
  const claimed = store.claimWarning(profile, () => {
    const observation = profileObservation(store, profile, entry);
    const { windows, buckets } = usageWindows(observation, true);
    const eligible = [...windows, ...buckets.flatMap((bucket) => bucket.windows)].filter(
      (window) => window.source === source,
    );
    const warn = entry?.thresholds?.warn ?? DEFAULT_USAGE_THRESHOLDS.warn;
    return { windows: eligible, winner: warningWindow(eligible, warn, Date.now() / 1000), warn };
  });
  if (!claimed || claimed.window.usedPercent === undefined) return;
  const { window, revision } = claimed;
  const usedPercent = claimed.window.usedPercent;
  const release = () => store.releaseWarning(profile, window.id, revision);
  const latest = deps.profiles();
  if (
    'error' in latest ||
    isProfileHidden(profile, latest) ||
    (latest.entries[profile]?.thresholds?.warn ?? DEFAULT_USAGE_THRESHOLDS.warn) > usedPercent
  ) {
    release();
    return;
  }
  const outcome = await deps.dispatcher.pushUsageWarning({
    label: latest.entries[profile]?.label ?? 'Default sign-in',
    window: { ...window, usedPercent },
    collapseId: usageWarningCollapseId(key, profile, window.id),
    revision,
  });
  if (outcome === 'failed' || outcome === 'no_channel') release();
}
