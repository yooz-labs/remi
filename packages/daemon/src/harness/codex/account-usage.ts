import type { CodexPatch, CodexUsageBilling, CodexUsageSink, CodexWindow } from '../types.ts';
import { type AppServerClient, AppServerTimeoutError } from './app-server-client.ts';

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
const types = new Set(['apiKey', 'chatgpt', 'amazonBedrock', 'gcp']);
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const token = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(v);
// Fractional epoch milliseconds preserve issue/receipt order within one millisecond.
const observedNow = (): number => performance.timeOrigin + performance.now();

function window(value: unknown, at: number): CodexWindow | undefined {
  if (!record(value)) return undefined;
  const output: CodexWindow = {};
  if (
    typeof value['usedPercent'] === 'number' &&
    Number.isFinite(value['usedPercent']) &&
    value['usedPercent'] >= 0 &&
    value['usedPercent'] <= 100
  )
    output.usedPercent = { value: value['usedPercent'], observedAt: at };
  if (integer(value['windowDurationMins']))
    output.windowDurationMins = { value: value['windowDurationMins'], observedAt: at };
  if (integer(value['resetsAt'])) output.resetsAt = { value: value['resetsAt'], observedAt: at };
  return Object.keys(output).length ? output : undefined;
}
function bucket(
  value: unknown,
  at: number,
): { primary?: CodexWindow | undefined; secondary?: CodexWindow | undefined } {
  if (!record(value)) return {};
  return { primary: window(value['primary'], at), secondary: window(value['secondary'], at) };
}

/** Decode only schema fields approved for persistence. Never retain display or account strings. */
export function decodeRateLimits(
  value: unknown,
  at: number,
  notification = false,
): CodexPatch | null {
  if (!record(value) || !record(value['rateLimits'])) return null;
  const byId =
    !notification && record(value['rateLimitsByLimitId'])
      ? value['rateLimitsByLimitId']
      : undefined;
  const preferred = byId && record(byId['codex']) ? byId['codex'] : value['rateLimits'];
  const result: CodexPatch = { ...bucket(preferred, at) };
  if (
    !notification &&
    (value['ordinaryUsageAllowed'] === null || typeof value['ordinaryUsageAllowed'] === 'boolean')
  )
    result.ordinaryUsageAllowed = { value: value['ordinaryUsageAllowed'], observedAt: at };
  const source = preferred;
  if (typeof source['planType'] === 'string' && plans.has(source['planType']))
    result.planType = { value: source['planType'], observedAt: at };
  if (
    typeof source['rateLimitReachedType'] === 'string' &&
    reached.has(source['rateLimitReachedType'])
  )
    result.rateLimitReachedType = { value: source['rateLimitReachedType'], observedAt: at };
  else if (
    !notification &&
    (source['rateLimitReachedType'] === null || source['rateLimitReachedType'] === undefined)
  )
    result.rateLimitReachedType = { value: null, observedAt: at };
  if (byId) {
    const buckets: NonNullable<CodexPatch['buckets']> = {};
    for (const item of Object.values(byId)) {
      if (!record(item) || !token(item['limitId']) || item['limitId'] === 'codex') continue;
      if (Object.keys(buckets).length >= 16) break;
      buckets[item['limitId']] = bucket(item, at);
    }
    result.buckets = buckets;
  } else if (notification && token(source['limitId']) && source['limitId'] !== 'codex') {
    result.buckets = { [source['limitId']]: bucket(source, at) };
    result.primary = undefined;
    result.secondary = undefined;
  }
  return result;
}

export function createAccountUsage(
  client: AppServerClient,
  sink: CodexUsageSink,
  log: (line: string) => void,
) {
  let epoch = 0;
  let generation = 0;
  let attached = false;
  let established = false;
  let billing: Readonly<{ mode: CodexUsageBilling }> | undefined;
  let closed = false;
  let recovering: { epoch: number; generation: number } | undefined;
  const report = (reason: 'read-failed' | 'decode-rejected' | 'timeout') =>
    log(`usage observation unavailable (${reason})`);
  const read = async (deadline: number, guard: () => boolean): Promise<boolean> => {
    if (closed || !attached) return false;
    const initialEpoch = epoch;
    const initialGeneration = generation;
    const issuedAt = observedNow();
    const authorized = () => {
      if (closed || !attached || epoch !== initialEpoch || generation !== initialGeneration)
        return false;
      try {
        return guard();
      } catch {
        return false;
      }
    };
    const current = () => authorized() && performance.now() < deadline;
    try {
      if (!current()) return false;
      const raw = await client.request<unknown>(
        'account/rateLimits/read',
        undefined,
        Math.max(1, deadline - performance.now()),
      );
      if (!authorized()) return false;
      if (performance.now() >= deadline) {
        report('timeout');
        return false;
      }
      if (!record(raw)) {
        report('decode-rejected');
        return false;
      }
      const patch = decodeRateLimits(raw, issuedAt);
      if (!patch) {
        report('decode-rejected');
        return false;
      }
      const accountId = raw['accountId'];
      const fingerprint =
        typeof accountId === 'string' &&
        accountId.length > 0 &&
        Buffer.byteLength(accountId, 'utf8') <= 1024
          ? sink.fingerprint(accountId)
          : undefined;
      const result = sink.read(initialGeneration, issuedAt, fingerprint, patch, current);
      if (result === undefined) {
        if (authorized() && performance.now() >= deadline) {
          report('timeout');
          return false;
        }
        if (current()) {
          const latest = sink.generation();
          if (latest !== generation) {
            generation = latest;
            established = false;
          }
        }
        return false;
      }
      generation = result;
      established = true;
      return true;
    } catch (error) {
      if (authorized())
        report(
          error instanceof AppServerTimeoutError || performance.now() >= deadline
            ? 'timeout'
            : 'read-failed',
        );
      return false;
    }
  };
  const account = async (initialEpoch: number): Promise<void> => {
    if (closed || !attached || initialEpoch !== epoch) return;
    const issuedAt = observedNow();
    const initialGeneration = generation;
    try {
      const raw = await client.request<unknown>('account/read', { refreshToken: false });
      if (
        closed ||
        !attached ||
        initialEpoch !== epoch ||
        initialGeneration !== generation ||
        !record(raw) ||
        !record(raw['account'])
      )
        return;
      const value = raw['account'];
      const mode =
        value['type'] === 'apiKey'
          ? 'api_key'
          : value['type'] === 'chatgpt'
            ? 'subscription'
            : typeof value['type'] === 'string' && types.has(value['type'])
              ? 'unreported'
              : undefined;
      billing = mode ? Object.freeze({ mode }) : undefined;
      const patch: CodexPatch = {};
      if (typeof value['type'] === 'string' && types.has(value['type']))
        patch.accountType = { value: value['type'], observedAt: issuedAt };
      if (typeof value['planType'] === 'string' && plans.has(value['planType']))
        patch.planType = { value: value['planType'], observedAt: issuedAt };
      if (established) sink.update(generation, patch);
    } catch (error) {
      if (!closed && attached && initialEpoch === epoch && initialGeneration === generation)
        report(error instanceof AppServerTimeoutError ? 'timeout' : 'read-failed');
    }
  };
  const recover = (): void => {
    if (recovering?.epoch === epoch && recovering.generation === generation) return;
    const attempt = { epoch, generation };
    recovering = attempt;
    queueMicrotask(() => {
      const current = () =>
        !closed && attached && epoch === attempt.epoch && generation === attempt.generation;
      if (!current()) {
        if (recovering === attempt) recovering = undefined;
        return;
      }
      void read(performance.now() + 15_000, current).finally(() => {
        if (recovering === attempt) recovering = undefined;
      });
    });
  };
  return {
    attached(): void {
      billing = undefined;
      attached = true;
      established = false;
      epoch++;
      try {
        generation = sink.generation();
      } catch {
        attached = false;
        report('read-failed');
        return;
      }
      const currentEpoch = epoch;
      void read(performance.now() + 15_000, () => true).then(() => account(currentEpoch));
    },
    disconnected(): void {
      billing = undefined;
      attached = false;
      established = false;
      epoch++;
    },
    billing: () => (attached && !closed ? billing : undefined),
    async turnCompleted(): Promise<boolean> {
      const startedEpoch = epoch;
      const startedGeneration = generation;
      const merged = await read(performance.now() + 15_000, () => true);
      return (
        attached &&
        !closed &&
        epoch === startedEpoch &&
        (merged || (generation === startedGeneration && sink.generation() === startedGeneration))
      );
    },
    notification(method: string, params: unknown): void {
      if (!attached || closed) return;
      if (method === 'account/updated') {
        billing = undefined;
        epoch++;
        established = false;
        try {
          generation = sink.invalidate();
        } catch {
          report('read-failed');
          return;
        }
        const currentEpoch = epoch;
        void read(performance.now() + 15_000, () => true).then(() => account(currentEpoch));
      } else if (method === 'account/rateLimits/updated' && established) {
        const patch = decodeRateLimits(params, observedNow(), true);
        if (patch)
          try {
            if (!sink.update(generation, patch)) {
              generation = sink.generation();
              established = false;
              recover();
            }
          } catch {
            report('read-failed');
          }
      }
    },
    read,
    close(): void {
      closed = true;
      billing = undefined;
      attached = false;
      epoch++;
    },
  };
}
