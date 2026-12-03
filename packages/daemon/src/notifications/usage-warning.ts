import { createHmac } from 'node:crypto';
import { type ProfileUsageWindow, boundedEscape } from '@remi/shared';

export interface UsageWarning {
  readonly label: string;
  readonly window: ProfileUsageWindow & { readonly usedPercent: number };
  readonly collapseId: string;
  readonly revision: number;
}

export function usageWarningCollapseId(key: Uint8Array, profile: string, window: string): string {
  const profileHash = createHmac('sha256', key)
    .update('usage-warning/v1\0profile\0')
    .update(profile)
    .digest();
  return createHmac('sha256', key)
    .update('usage-warning/v1\0collapse\0')
    .update(profileHash)
    .update('\0')
    .update(window)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

/** Shared final strings fit the sealed content as UTF-8 as well as the legacy sender. */
export function buildUsageWarningText(label: string, window: UsageWarning['window']) {
  const harness = window.source === 'claude' ? 'Claude Code' : 'Codex';
  const minutes = window.lengthMinutes;
  const length =
    minutes === undefined || minutes === 0
      ? 'usage'
      : minutes % 1440 === 0
        ? `${minutes / 1440}-day`
        : minutes % 60 === 0
          ? `${minutes / 60}-hour`
          : `${minutes}-minute`;
  const reset = window.resetsAt === undefined ? undefined : new Date(window.resetsAt * 1000);
  const resets =
    reset && Number.isFinite(reset.getTime())
      ? `; resets ${reset.toISOString().replace('T', ' ').slice(0, -5)} UTC`
      : '';
  const suffix = ': usage warning';
  // Bound escaped UTF-8 without dropping the suffix for a multibyte label.
  let budget = 128 - suffix.length;
  let title = boundedEscape(label, budget);
  while (Buffer.byteLength(title + suffix, 'utf8') > 128) {
    budget--;
    title = boundedEscape(label, budget);
  }
  return {
    title: title + suffix,
    body: boundedEscape(
      `${harness} ${length} window ${Math.round(window.usedPercent)}% used${resets}`,
      128,
    ),
  };
}

export function warningWindow(
  windows: readonly ProfileUsageWindow[],
  warn: number,
  nowSeconds: number,
): UsageWarning['window'] | undefined {
  return windows
    .filter(
      (window): window is UsageWarning['window'] =>
        window.usedPercent !== undefined &&
        window.usedPercent >= warn &&
        (window.resetsAt === undefined || window.resetsAt > nowSeconds),
    )
    .sort((a, b) => b.usedPercent - a.usedPercent || (a.id < b.id ? -1 : Number(a.id > b.id)))[0];
}
