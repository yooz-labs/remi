import type { ProfileUsageRow, ProfileUsageWindow } from '@remi/shared/protocol.ts';
import type { UsageMachine } from '@/lib/profile-usage';
import { useEffect, useState } from 'react';

export function usageAge(time: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr`;
  return `${Math.floor(seconds / 86400)} days`;
}
const localTime = (time: number) => new Date(time).toLocaleString();
function usageLimitName(length: number | undefined): string | undefined {
  if (length === 300) return '5-hour';
  if (length === 10080) return 'Weekly';
  return length ? `${length}-minute` : undefined;
}

export function usageWindowSummary(window: ProfileUsageWindow): string {
  const limit = usageLimitName(window.lengthMinutes);
  const name = limit ? `${limit} limit` : 'Usage window';
  if (window.usedPercent === undefined) return `${name}: Usage unknown`;
  const percent = Math.floor(window.usedPercent);
  return limit ? `${percent}% of the ${name.toLowerCase()} used` : `${name}: ${percent}% used`;
}

function WindowRow({
  window: w,
  now,
}: { readonly window: ProfileUsageWindow; readonly now: number }) {
  const resetsAtMs = w.resetsAt === undefined ? undefined : w.resetsAt * 1000;
  const expired = resetsAtMs !== undefined && resetsAtMs <= now;
  return (
    <div className="min-w-0 break-words">
      <p>
        {expired
          ? `${usageLimitName(w.lengthMinutes) ?? 'Usage window'}: Reset at ${localTime(resetsAtMs)}; no reading since`
          : usageWindowSummary(w)}
      </p>
      {!expired && w.usedPercent !== undefined && (
        <progress aria-hidden="true" max={100} value={w.usedPercent} />
      )}
      <p>
        {w.source === 'claude' ? "Reported by Claude Code's status line" : 'Reported by Codex'};{' '}
        {usageAge(w.observedAt, now)} ago
      </p>
      {!expired && (
        <p>
          {resetsAtMs === undefined
            ? 'Reset time unknown'
            : `Resets ${localTime(resetsAtMs)} (in ${usageAge(now, resetsAtMs)})`}
        </p>
      )}
    </div>
  );
}
function outcomeText(outcome: string | undefined, row: ProfileUsageRow, now: number): string {
  const age = row.windows.length
    ? `; the numbers are from ${usageAge(Math.max(...row.windows.map((w) => w.observedAt)), now)} ago`
    : '';
  switch (outcome) {
    case 'refreshed':
      return 'Refreshed';
    case 'reread':
      return "Showing Claude Code's latest report";
    case 'too_soon':
      return row.refreshedAt === undefined
        ? 'Refresh already requested; try again later'
        : `Refreshed ${usageAge(row.refreshedAt, now)} ago; try again later`;
    case 'no_live_session':
      return `No running Codex session on this profile${age}`;
    case 'not_applicable':
      return 'There is nothing to refresh for this profile';
    case 'timeout':
      return `Codex did not answer in time${age}`;
    case 'refused':
      return `Refresh refused${age}`;
    case 'error':
      return `Could not refresh${age}`;
    default:
      return outcome ? `Could not refresh${age}` : '';
  }
}
export function UsageSection({
  machines,
  onRefresh,
  now: fixedNow,
}: {
  readonly machines: readonly UsageMachine[];
  readonly onRefresh: (connectionId: string, profileId: string) => void;
  readonly now?: number;
}) {
  const [now, setNow] = useState(fixedNow ?? Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [fixedNow]);
  return (
    <section id="settings-usage" className="min-w-0 space-y-3 break-words">
      <h3 className="text-sm font-medium text-[var(--color-text-secondary)]">Usage</h3>
      <p>Usage is per machine, even for the same account.</p>
      {machines.length === 0 && <p>No machines connected.</p>}
      {machines.map((machine) => (
        <div key={machine.connectionId} className="min-w-0 space-y-3">
          <h4>{machine.label}</h4>
          {!machine.connected && <p>Offline; showing the last known readings.</p>}
          {machine.connected && machine.supported && !machine.subscribed && (
            <p>Waiting for usage from this machine.</p>
          )}
          {machine.unsupportedMessage && <p>{machine.unsupportedMessage}</p>}
          {machine.supported &&
            machine.profiles.map((row) => (
              <article key={row.id} className="min-w-0 space-y-1">
                <h5>{row.label}</h5>
                {row.billing === 'api_key' ? (
                  <p>Billed per request; there is nothing to refresh</p>
                ) : row.billing === 'unreported' ? (
                  <p>Usage is not reported for this profile</p>
                ) : (
                  row.windows.length === 0 && (
                    <p>Usage unknown. A running session may report usage.</p>
                  )
                )}
                {row.windows.map((w) => (
                  <WindowRow key={w.id} window={w} now={now} />
                ))}
                {row.ordinaryUsageAllowed === false && <p>Blocked by Codex</p>}
                {row.ordinaryUsageAllowed === null && <p>Codex usage permission unknown</p>}
                {row.plan && <p>Codex plan: {row.plan}</p>}
                {row.planDeclared === 'subscription' && <p>Declared: individual subscription</p>}
                {row.accountChangedAt !== undefined && (
                  <p>
                    Usage cleared because the account under this profile changed at{' '}
                    {localTime(row.accountChangedAt)}
                  </p>
                )}
                {row.sameAccountAs
                  ?.filter((id) => machine.profiles.some((other) => other.id === id))
                  .map((id) => (
                    <p key={id}>
                      Same account as {machine.profiles.find((other) => other.id === id)?.label}
                    </p>
                  ))}
                {row.sameAccount === false && <p>Not the same account as any other profile</p>}
                <p>
                  Warning at {row.thresholds.warn}%, offer at {row.thresholds.offer}%
                </p>
                {!!row.buckets?.length && (
                  <details>
                    <summary>Other limits reported by Codex</summary>
                    <p>The meaning of these limits is not documented.</p>
                    {row.buckets.map((bucket) => (
                      <div key={bucket.id}>
                        <p>{bucket.id}</p>
                        {bucket.windows.map((w) => (
                          <WindowRow key={w.id} window={w} now={now} />
                        ))}
                      </div>
                    ))}
                  </details>
                )}
                {row.refreshSource && row.billing !== 'api_key' && row.billing !== 'unreported' && (
                  <>
                    <button
                      type="button"
                      disabled={
                        !machine.connected ||
                        !machine.subscribed ||
                        !!machine.pending[row.id] ||
                        (machine.attemptedAt[row.id] !== undefined &&
                          now - machine.attemptedAt[row.id] < 30000)
                      }
                      onClick={() => onRefresh(machine.connectionId, row.id)}
                    >
                      Refresh
                    </button>
                    {machine.connected &&
                      machine.attemptedAt[row.id] !== undefined &&
                      now - machine.attemptedAt[row.id] < 30000 &&
                      !machine.pending[row.id] && <p>Refresh available after 30 seconds.</p>}
                    <p>
                      {row.refreshSource === 'claude'
                        ? 'Claude Code reports usage only when a session on this profile runs; this shows its latest report.'
                        : 'Codex refreshes through a running session on this profile.'}
                    </p>
                  </>
                )}
                <p aria-live="polite">
                  {machine.pending[row.id]
                    ? 'Refreshing'
                    : outcomeText(machine.outcomes[row.id], row, now)}
                </p>
              </article>
            ))}
        </div>
      ))}
    </section>
  );
}
