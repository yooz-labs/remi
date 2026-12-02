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
};
export type UsageSnapshot = {
  claude?: ClaudeWindows;
  codex?: CodexPatch;
  claudeGeneration: number;
  codexGeneration: number;
  claudeChangedAt?: number;
  codexChangedAt?: number;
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
    ]) ||
    value['version'] !== 1 ||
    !integer(value['claudeGeneration']) ||
    !integer(value['codexGeneration']) ||
    !integer(value['claudeCutoff'])
  )
    return false;
  if (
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
  ): number | undefined {
    return this.transact(id, (state) => {
      if (!current() || state.codexGeneration !== generation) return undefined;
      const old = state.codex;
      if (old?.fingerprint !== fingerprint && old?.establishedAt !== undefined) {
        if (issuedAt <= old.establishedAt) return undefined;
        state.codexGeneration++;
        state.codex = undefined;
      }
      const next = mergeCodex(state.codex ?? {}, patch);
      next.establishedAt = Math.max(issuedAt, old?.establishedAt ?? 0);
      if (fingerprint) next.fingerprint = fingerprint;
      state.codex = next;
      state.codexChangedAt = Date.now();
      return state.codexGeneration;
    });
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
