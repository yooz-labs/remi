import { createHash } from 'node:crypto';
import {
  readUsageFile,
  usageDirectoryIdentity,
  withUsageChild,
  withUsageDirectory,
  withUsageLock,
  writeUsageFile,
} from './usage-key.ts';

export type UsageField<T> = { value: T; observedAt: number };
export type ClaudeWindow = { usedPercentage: number; resetsAt?: number; capturedAt: number };
export type ClaudeWindows = { fiveHour?: ClaudeWindow; sevenDay?: ClaudeWindow };
export type CodexWindow = {
  usedPercent?: UsageField<number>;
  windowDurationMins?: UsageField<number>;
  resetsAt?: UsageField<number>;
};
export type CodexPatch = {
  primary?: CodexWindow | undefined;
  secondary?: CodexWindow | undefined;
  buckets?: Record<
    string,
    { primary?: CodexWindow | undefined; secondary?: CodexWindow | undefined }
  >;
  ordinaryUsageAllowed?: UsageField<boolean | null>;
  rateLimitReachedType?: UsageField<string | null>;
  accountType?: UsageField<string>;
  planType?: UsageField<string>;
};
type StoredCodex = CodexPatch & { fingerprint?: string; establishedAt?: number };
type RefreshClaim = { nonce: string; startedAt: number; completed?: true };
type WarningClaim = {
  revision: number;
  observedAt: number;
  reset?: number | undefined;
  knownClaimed: boolean;
  unknownClaimed: boolean;
  lastClaim?: 'known' | 'unknown' | undefined;
};
type Data = {
  version: 1;
  claudeGeneration: number;
  claudeCutoff: number;
  claudeChangedAt?: number;
  claudeWatermarks?: { fiveHour?: number; sevenDay?: number } | undefined;
  claude?: ClaudeWindows | undefined;
  codexGeneration: number;
  codexChangedAt?: number;
  codex?: StoredCodex | undefined;
  accountChangedAt?: number;
  refresh?: RefreshClaim;
  refreshedAt?: number;
};
export type UsageSnapshot = {
  claude?: ClaudeWindows;
  codex?: CodexPatch;
  claudeGeneration: number;
  codexGeneration: number;
  claudeChangedAt?: number;
  codexChangedAt?: number;
  accountChangedAt?: number;
  refreshedAt?: number;
};
export type UsageAvailability = 'observed' | 'unknown' | 'not_reported' | 'not_applicable';
export type UsageBilling = 'subscription' | 'per_request' | 'unknown';

/** A harness name alone never implies a provider or a window. */
export function classifyUsage(
  expectation: string | undefined,
  observed: boolean,
  accountType?: string,
): { billing: UsageBilling; availability: UsageAvailability } {
  if (expectation === 'api_key' || accountType === 'apiKey')
    return { billing: 'per_request', availability: 'not_applicable' };
  const billing: UsageBilling = expectation === 'subscription' ? 'subscription' : 'unknown';
  if (observed) return { billing, availability: 'observed' };
  if (expectation !== undefined && expectation !== 'subscription')
    return { billing, availability: 'not_reported' };
  return { billing, availability: 'unknown' };
}

const empty = (): Data => ({
  version: 1,
  claudeGeneration: 0,
  claudeCutoff: 0,
  codexGeneration: 0,
});
const validId = (id: string): boolean => /^[a-z0-9][a-z0-9-]{0,31}$/.test(id) && /[a-z]/.test(id);
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const keysOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key));
const integer = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;
const percent = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const field = (value: unknown, valid: (input: unknown) => boolean): boolean =>
  object(value) &&
  keysOnly(value, ['value', 'observedAt']) &&
  timestamp(value['observedAt']) &&
  valid(value['value']);
const windowValid = (value: unknown): boolean =>
  object(value) &&
  keysOnly(value, ['usedPercent', 'windowDurationMins', 'resetsAt']) &&
  (value['usedPercent'] === undefined || field(value['usedPercent'], percent)) &&
  (value['windowDurationMins'] === undefined || field(value['windowDurationMins'], integer)) &&
  (value['resetsAt'] === undefined || field(value['resetsAt'], integer));
const codexBucketValid = (value: unknown): boolean =>
  object(value) &&
  keysOnly(value, ['primary', 'secondary']) &&
  (value['primary'] === undefined || windowValid(value['primary'])) &&
  (value['secondary'] === undefined || windowValid(value['secondary']));
const plans = new Set([
  'free',
  'go',
  'plus',
  'pro',
  'prolite',
  'promax',
  'team',
  'self_serve_business_prolite',
  'self_serve_business_usage_based',
  'business',
  'ent26',
  'enterprise_cbp_automation',
  'enterprise_cbp_usage_based',
  'enterprise',
  'edu',
  'edu_plus',
  'edu_pro',
  'sci',
  'sci_plus',
  'unknown',
]);
const reached = new Set([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);
const accountTypes = new Set(['apiKey', 'chatgpt', 'amazonBedrock', 'gcp']);
const inSet =
  (set: Set<string>) =>
  (value: unknown): boolean =>
    typeof value === 'string' && set.has(value);
const validRefreshNonce = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const usageTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;

function validData(value: unknown): value is Data {
  if (
    !object(value) ||
    !keysOnly(value, [
      'version',
      'claudeGeneration',
      'claudeCutoff',
      'claudeChangedAt',
      'claudeWatermarks',
      'claude',
      'codexGeneration',
      'codexChangedAt',
      'codex',
      'accountChangedAt',
      'refresh',
      'refreshedAt',
    ]) ||
    value['version'] !== 1 ||
    !integer(value['claudeGeneration']) ||
    !integer(value['codexGeneration']) ||
    !integer(value['claudeCutoff'])
  )
    return false;
  const refresh = value['refresh'];
  if (
    refresh !== undefined &&
    (!object(refresh) ||
      !keysOnly(refresh, ['nonce', 'startedAt', 'completed']) ||
      !validRefreshNonce(refresh['nonce']) ||
      !integer(refresh['startedAt']) ||
      (refresh['completed'] !== undefined && refresh['completed'] !== true))
  )
    return false;
  if (
    (value['accountChangedAt'] !== undefined && !integer(value['accountChangedAt'])) ||
    (value['refreshedAt'] !== undefined && !integer(value['refreshedAt'])) ||
    (value['claudeChangedAt'] !== undefined && !integer(value['claudeChangedAt'])) ||
    (value['codexChangedAt'] !== undefined && !integer(value['codexChangedAt']))
  )
    return false;
  const watermarks = value['claudeWatermarks'];
  if (
    watermarks !== undefined &&
    (!object(watermarks) ||
      !keysOnly(watermarks, ['fiveHour', 'sevenDay']) ||
      Object.values(watermarks).some((stamp) => !integer(stamp)))
  )
    return false;
  const claude = value['claude'];
  if (claude !== undefined) {
    if (!object(claude) || !keysOnly(claude, ['fiveHour', 'sevenDay'])) return false;
    for (const item of Object.values(claude)) {
      if (
        !object(item) ||
        !keysOnly(item, ['usedPercentage', 'resetsAt', 'capturedAt']) ||
        !percent(item['usedPercentage']) ||
        !integer(item['capturedAt']) ||
        (item['resetsAt'] !== undefined && !integer(item['resetsAt']))
      )
        return false;
    }
  }
  const codex = value['codex'];
  if (codex === undefined) return true;
  if (
    !object(codex) ||
    !keysOnly(codex, [
      'fingerprint',
      'establishedAt',
      'primary',
      'secondary',
      'buckets',
      'ordinaryUsageAllowed',
      'rateLimitReachedType',
      'accountType',
      'planType',
    ])
  )
    return false;
  if (
    codex['fingerprint'] !== undefined &&
    (typeof codex['fingerprint'] !== 'string' || !/^[0-9a-f]{64}$/.test(codex['fingerprint']))
  )
    return false;
  if (codex['establishedAt'] !== undefined && !timestamp(codex['establishedAt'])) return false;
  if (codex['primary'] !== undefined && !windowValid(codex['primary'])) return false;
  if (codex['secondary'] !== undefined && !windowValid(codex['secondary'])) return false;
  if (codex['buckets'] !== undefined) {
    if (!object(codex['buckets']) || Object.keys(codex['buckets']).length > 16) return false;
    for (const [id, item] of Object.entries(codex['buckets']))
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) || !codexBucketValid(item)) return false;
  }
  if (
    codex['ordinaryUsageAllowed'] !== undefined &&
    !field(codex['ordinaryUsageAllowed'], (v) => v === null || typeof v === 'boolean')
  )
    return false;
  if (
    codex['rateLimitReachedType'] !== undefined &&
    !field(codex['rateLimitReachedType'], (value) => value === null || inSet(reached)(value))
  )
    return false;
  if (codex['accountType'] !== undefined && !field(codex['accountType'], inSet(accountTypes)))
    return false;
  return codex['planType'] === undefined || field(codex['planType'], inSet(plans));
}

/** Fail closed on malformed, linked, oversized, or other-user state. */
function readData(dir: number, file: string): Data {
  try {
    const contents = readUsageFile(dir, file, 65536);
    if (!contents) return empty();
    const parsed: unknown = JSON.parse(contents.toString('utf8'));
    if (!validData(parsed)) throw new Error('Usage snapshot unavailable');
    return parsed;
  } catch {
    throw new Error('Usage snapshot unavailable');
  }
}

function mergeWindow(
  old: CodexWindow | undefined,
  patch: CodexWindow | undefined,
): CodexWindow | undefined {
  if (!patch) return old;
  const merged = { ...old };
  for (const name of ['usedPercent', 'windowDurationMins', 'resetsAt'] as const) {
    const next = patch[name];
    const previous = old?.[name];
    if (next && (!previous || next.observedAt > previous.observedAt)) merged[name] = next;
  }
  // A later reset starts a new period (#1790). A percentage from before it is about the period before,
  // also when a late read brings it after it was dropped.
  const { usedPercent, resetsAt } = merged;
  if (
    usedPercent &&
    resetsAt &&
    old?.resetsAt &&
    usedPercent.observedAt < resetsAt.observedAt &&
    (resetsAt.value > old.resetsAt.value || !old.usedPercent)
  )
    // biome-ignore lint/performance/noDelete: the snapshot has no undefined fields
    delete merged.usedPercent;
  return merged;
}
function mergeCodex(old: StoredCodex, patch: CodexPatch): StoredCodex {
  const next: StoredCodex = { ...old };
  for (const name of [
    'ordinaryUsageAllowed',
    'rateLimitReachedType',
    'accountType',
    'planType',
  ] as const) {
    const field = patch[name];
    const previous = old[name];
    if (field && (!previous || field.observedAt > previous.observedAt)) {
      // The fields each carry their own independently checked value type.
      Object.assign(next, { [name]: field });
    }
  }
  next.primary = mergeWindow(old.primary, patch.primary);
  next.secondary = mergeWindow(old.secondary, patch.secondary);
  if (patch.buckets) {
    next.buckets = { ...old.buckets };
    for (const [id, bucket] of Object.entries(patch.buckets)) {
      if (!next.buckets[id] && Object.keys(next.buckets).length >= 16) continue;
      const previous = old.buckets?.[id];
      next.buckets[id] = {
        primary: mergeWindow(previous?.primary, bucket.primary),
        secondary: mergeWindow(previous?.secondary, bucket.secondary),
      };
    }
  }
  return next;
}

export class UsageStore {
  private readonly rootId: string;
  constructor(private readonly home: string) {
    this.rootId = withUsageDirectory(home, ['profile-usage'], (root) => {
      withUsageChild(root, 'snapshots', true, () => {});
      return usageDirectoryIdentity(root);
    });
  }
  rootIdentity(): string {
    return this.rootId;
  }
  private inSnapshots<T>(action: (dir: number) => T, root?: number): T {
    const open = (directory: number): T => {
      if (usageDirectoryIdentity(directory) !== this.rootId)
        throw new Error('Usage snapshot unavailable');
      const result = withUsageChild(directory, 'snapshots', false, (dir) => ({
        value: action(dir),
      }));
      if (result === undefined) throw new Error('Usage snapshot unavailable');
      return result.value;
    };
    return root === undefined ? withUsageDirectory(this.home, ['profile-usage'], open) : open(root);
  }
  private file(id: string): string {
    if (!validId(id)) throw new Error('Usage profile unavailable');
    return `${id}.json`;
  }
  private snapshot(id: string, root?: number): Data {
    const file = this.file(id);
    return this.inSnapshots((dir) => readData(dir, file), root);
  }
  private transact<T>(id: string, action: (state: Data) => T, root?: number): T {
    const file = this.file(id);
    const run = (dir: number) =>
      withUsageLock(dir, id, () => {
        const state = readData(dir, file);
        const before = JSON.stringify(state);
        const result = action(state);
        const after = JSON.stringify(state);
        if (!validData(JSON.parse(after))) throw new Error('Usage snapshot unavailable');
        if (after !== before) writeUsageFile(dir, file, Buffer.from(after));
        return result;
      });
    return this.inSnapshots(run, root);
  }
  read(id: string): UsageSnapshot {
    const state = this.snapshot(id);
    const {
      fingerprint: _fingerprint,
      establishedAt: _establishedAt,
      ...codex
    } = state.codex ?? {};
    return {
      claudeGeneration: state.claudeGeneration,
      codexGeneration: state.codexGeneration,
      ...(state.claude && { claude: state.claude }),
      ...(state.codex && { codex }),
      ...(state.claudeChangedAt !== undefined && { claudeChangedAt: state.claudeChangedAt }),
      ...(state.codexChangedAt !== undefined && { codexChangedAt: state.codexChangedAt }),
      ...(state.accountChangedAt !== undefined && { accountChangedAt: state.accountChangedAt }),
      ...(state.refreshedAt !== undefined && { refreshedAt: state.refreshedAt }),
    };
  }
  readForProfile(
    id: string,
    expectations: { claude?: string; codex?: string },
  ): {
    claude: ReturnType<typeof classifyUsage> & { windows?: ClaudeWindows; changedAt?: number };
    codex: ReturnType<typeof classifyUsage> & { observation?: CodexPatch; changedAt?: number };
  } {
    const snapshot = this.read(id);
    const claudeObserved = !!snapshot.claude?.fiveHour || !!snapshot.claude?.sevenDay;
    const codexObserved =
      !!snapshot.codex?.primary ||
      !!snapshot.codex?.secondary ||
      Object.keys(snapshot.codex?.buckets ?? {}).length > 0;
    const claude = classifyUsage(expectations.claude, claudeObserved);
    const codex = classifyUsage(
      expectations.codex,
      codexObserved,
      snapshot.codex?.accountType?.value,
    );
    return {
      claude: {
        ...claude,
        ...(snapshot.claudeChangedAt !== undefined && { changedAt: snapshot.claudeChangedAt }),
        ...(claude.availability === 'observed' && snapshot.claude && { windows: snapshot.claude }),
      },
      codex: {
        ...codex,
        ...(snapshot.codexChangedAt !== undefined && { changedAt: snapshot.codexChangedAt }),
        ...(codex.availability !== 'not_applicable' &&
          snapshot.codex && { observation: snapshot.codex }),
      },
    };
  }
  claudeAuthority(id: string, root?: number): { generation: number; cutoff: number } {
    const state = this.snapshot(id, root);
    return { generation: state.claudeGeneration, cutoff: state.claudeCutoff };
  }
  compareVisibleCodex(
    ids: readonly string[],
    onError: (error: unknown) => void,
  ): Map<string, { same: string[]; compared: boolean }> {
    const visible = ids.flatMap((id) => {
      try {
        const codex = this.snapshot(id).codex;
        const type = codex?.accountType?.value;
        return [
          [id, type === undefined || type === 'chatgpt' ? codex?.fingerprint : undefined] as const,
        ];
      } catch (error) {
        onError(error);
        return [];
      }
    });
    return new Map(
      visible.map(([id, key]) => {
        const comparable = key
          ? visible.filter(([other, fingerprint]) => other !== id && fingerprint)
          : [];
        return [
          id,
          {
            same: comparable
              .filter(([, fingerprint]) => fingerprint === key)
              .map(([other]) => other),
            compared: comparable.length > 0,
          },
        ];
      }),
    );
  }
  compareCodex(first: string, second: string): boolean | undefined {
    const firstFile = this.file(first);
    const secondFile = this.file(second);
    const [lower, upper] = [first, second].sort();
    if (lower === undefined || upper === undefined) return undefined;
    return this.inSnapshots((dir) => {
      const compare = () => {
        const a = readData(dir, firstFile).codex?.fingerprint;
        const b = readData(dir, secondFile).codex?.fingerprint;
        return a && b ? a === b : undefined;
      };
      return withUsageLock(dir, lower, () =>
        lower === upper ? compare() : withUsageLock(dir, upper, compare),
      );
    });
  }
  invalidateClaude(id: string, now: number, root?: number): number {
    return this.transact(
      id,
      (state) => {
        state.claudeGeneration++;
        state.claudeCutoff = Math.max(state.claudeCutoff, now);
        state.claude = undefined;
        state.claudeWatermarks = undefined;
        state.claudeChangedAt = now;
        state.accountChangedAt = now;
        return state.claudeGeneration;
      },
      root,
    );
  }
  mergeClaude(id: string, generation: number, windows: ClaudeWindows, root?: number): boolean {
    return this.transact(
      id,
      (state) => {
        if (state.claudeGeneration !== generation) return false;
        const next = { ...state.claude };
        const watermarks = { ...state.claudeWatermarks };
        let changed = false;
        for (const key of ['fiveHour', 'sevenDay'] as const) {
          const window = windows[key];
          if (
            window &&
            window.capturedAt > state.claudeCutoff &&
            window.capturedAt > (watermarks[key] ?? next[key]?.capturedAt ?? 0)
          ) {
            watermarks[key] = window.capturedAt;
            if (
              window.usedPercentage !== next[key]?.usedPercentage ||
              window.resetsAt !== next[key]?.resetsAt
            ) {
              next[key] = window;
              changed = true;
            }
          }
        }
        if (Object.keys(watermarks).length) state.claudeWatermarks = watermarks;
        if (changed) {
          state.claude = next;
          state.claudeChangedAt = Date.now();
        }
        return true;
      },
      root,
    );
  }
  invalidateCodex(id: string): number {
    return this.transact(id, (state) => {
      state.codexGeneration++;
      state.codex = undefined;
      state.codexChangedAt = Date.now();
      state.accountChangedAt = state.codexChangedAt;
      return state.codexGeneration;
    });
  }
  mergeCodexRead(
    id: string,
    generation: number,
    issuedAt: number,
    fingerprint: string | undefined,
    patch: CodexPatch,
    current: () => boolean = () => true,
    refreshNonce?: string,
  ): number | undefined {
    return this.transact(id, (state) => {
      if (!current() || state.codexGeneration !== generation) return undefined;
      if (refreshNonce !== undefined && !this.canCompleteRefresh(state, refreshNonce))
        return undefined;
      const old = state.codex;
      if (old?.fingerprint !== fingerprint && old?.establishedAt !== undefined) {
        if (issuedAt <= old.establishedAt) return undefined;
        state.codexGeneration++;
        state.codex = undefined;
        state.accountChangedAt = Date.now();
      }
      const next = mergeCodex(state.codex ?? {}, patch);
      next.establishedAt = Math.max(issuedAt, old?.establishedAt ?? 0);
      if (fingerprint) next.fingerprint = fingerprint;
      state.codex = next;
      if (refreshNonce !== undefined && state.refresh) {
        state.refreshedAt = Date.now();
        state.refresh.completed = true;
      }
      state.codexChangedAt = Date.now();
      return state.codexGeneration;
    });
  }
  claimRefresh(id: string, nonce: string, startedAt: number): boolean {
    if (!validRefreshNonce(nonce)) return false;
    return this.transact(id, (state) => {
      if (state.refresh && startedAt - state.refresh.startedAt < 30_000) return false;
      state.refresh = { nonce, startedAt };
      return true;
    });
  }
  private canCompleteRefresh(state: Data, nonce: string): boolean {
    return (
      state.refresh?.nonce === nonce &&
      !state.refresh.completed &&
      Date.now() < state.refresh.startedAt + 10_000
    );
  }
  private completeRefreshClaim(state: Data, nonce: string): boolean {
    if (!this.canCompleteRefresh(state, nonce) || !state.refresh) return false;
    state.refreshedAt = Date.now();
    state.refresh.completed = true;
    return true;
  }
  completeClaudeRefresh(id: string, nonce: string): boolean {
    return this.transact(id, (state) => this.completeRefreshClaim(state, nonce));
  }
  refreshCompleted(id: string, nonce: string): boolean {
    const claim = this.snapshot(id).refresh;
    return claim?.nonce === nonce && claim.completed === true;
  }
  private warningFile(id: string, window: string): string {
    if (!/^(claude|codex):[a-zA-Z0-9_.:-]{1,82}$/.test(window))
      throw new Error('Usage warning unavailable');
    return `warning-${id}-${createHash('sha256').update(window).digest('hex')}.json`;
  }
  private readWarning(dir: number, file: string): WarningClaim | undefined {
    const bytes = readUsageFile(dir, file, 1024);
    if (!bytes) return;
    const claim: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !object(claim) ||
      !keysOnly(claim, [
        'revision',
        'observedAt',
        'reset',
        'knownClaimed',
        'unknownClaimed',
        'lastClaim',
      ]) ||
      !integer(claim['revision']) ||
      !usageTime(claim['observedAt']) ||
      (claim['reset'] !== undefined && !integer(claim['reset'])) ||
      typeof claim['knownClaimed'] !== 'boolean' ||
      typeof claim['unknownClaimed'] !== 'boolean' ||
      (claim['lastClaim'] !== undefined &&
        claim['lastClaim'] !== 'known' &&
        claim['lastClaim'] !== 'unknown')
    )
      throw new Error('Usage warning unavailable');
    return claim as WarningClaim;
  }
  claimWarning<
    T extends { id: string; observedAt: number; resetsAt?: number; usedPercent?: number },
  >(
    id: string,
    read: () => { windows: readonly T[]; winner: T | undefined; warn: number },
  ): { window: T; revision: number } | undefined {
    this.file(id);
    return this.inSnapshots((dir) =>
      withUsageLock(dir, id, () => {
        const { windows, winner, warn } = read();
        let claimedWarning: { window: T; revision: number } | undefined;
        const ordered = winner
          ? [...windows.filter((window) => window.id !== winner.id), winner]
          : windows;
        for (const window of ordered) {
          const file = this.warningFile(id, window.id);
          const prior = this.readWarning(dir, file);
          const reset = window.resetsAt;
          if (
            prior &&
            (window.observedAt < prior.observedAt ||
              (reset !== undefined && prior.reset !== undefined && reset < prior.reset))
          )
            continue;
          // Known periods stay claimed even after a temporary drop in usage. Unknown
          // periods rearm only on a new below-threshold observation or a known reset.
          const newPeriod = reset !== undefined && reset !== prior?.reset;
          const below =
            reset === undefined &&
            window.usedPercent !== undefined &&
            window.usedPercent < warn &&
            window.observedAt > (prior?.observedAt ?? -1);
          const isWinner = window.id === winner?.id;
          if (!prior && !isWinner) continue;
          const next: WarningClaim = {
            revision: prior?.revision ?? 0,
            observedAt: window.observedAt,
            ...((reset ?? prior?.reset) !== undefined && { reset: reset ?? prior?.reset }),
            knownClaimed: !newPeriod && prior?.knownClaimed === true,
            unknownClaimed: !newPeriod && !below && prior?.unknownClaimed === true,
            ...(!newPeriod && prior?.lastClaim && { lastClaim: prior.lastClaim }),
          };
          const claimed = reset === undefined ? next.unknownClaimed : next.knownClaimed;
          if (isWinner && winner && !claimed) {
            next.lastClaim = reset === undefined ? 'unknown' : 'known';
            if (reset !== undefined) next.knownClaimed = true;
            next.unknownClaimed = true;
            claimedWarning = { window: winner, revision: ++next.revision };
          }
          const encoded = JSON.stringify(next);
          if (encoded !== JSON.stringify(prior)) writeUsageFile(dir, file, Buffer.from(encoded));
        }
        return claimedWarning;
      }),
    );
  }
  releaseWarning(id: string, window: string, revision: number): void {
    this.file(id);
    this.inSnapshots((dir) =>
      withUsageLock(dir, id, () => {
        const file = this.warningFile(id, window);
        const claim = this.readWarning(dir, file);
        if (claim?.revision === revision && claim.lastClaim) {
          if (claim.lastClaim === 'known') claim.knownClaimed = false;
          claim.unknownClaimed = false;
          claim.lastClaim = undefined;
          writeUsageFile(dir, file, Buffer.from(JSON.stringify(claim)));
        }
      }),
    );
  }
  mergeCodexUpdate(id: string, generation: number, patch: CodexPatch): boolean {
    return this.transact(id, (state) => {
      if (state.codexGeneration !== generation || state.codex?.establishedAt === undefined)
        return false;
      state.codex = mergeCodex(state.codex, patch);
      state.codexChangedAt = Date.now();
      return true;
    });
  }
}
