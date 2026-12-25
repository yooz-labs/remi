import { escapeUnsafeText } from './display-text.ts';
import type { Timestamp, UUID } from './types.ts';
function isWireId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export const HANDOFF_BRIEF_CAPABILITY = 'handoff_brief';
export const SESSION_ACTIONS_RELAY_CAPABILITY = 'session_actions_relay';
export const SESSION_CONTEXT_USAGE_CAPABILITY = 'session_context_usage';
export const MAX_HANDOFF_BYTES = 16 * 1024;

export const HANDOFF_OMISSIONS = [
  'directory',
  'branch',
  'git_status',
  'user_messages',
  'final_answer',
  'history_truncated',
] as const;
export type HandoffOmission = (typeof HANDOFF_OMISSIONS)[number];

export const HANDOFF_REFUSALS = ['not_attached', 'unavailable', 'busy', 'stale_binding'] as const;
export type HandoffRefusal = (typeof HANDOFF_REFUSALS)[number];

export interface ContextUsage {
  readonly usedTokens: number;
  readonly windowTokens: number;
  readonly observedAt: number;
}

export interface HandoffBriefRequest {
  readonly type: 'handoff_brief_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
}

export type HandoffBriefOutcome =
  | {
      readonly outcome: 'ready';
      readonly brief: string;
      readonly omitted: readonly HandoffOmission[];
    }
  | { readonly outcome: 'refused'; readonly code: HandoffRefusal };

export type HandoffBriefResult = Omit<HandoffBriefRequest, 'type'> & {
  readonly type: 'handoff_brief_result';
  readonly requestId: UUID;
} & HandoffBriefOutcome;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

export function isContextUsage(value: unknown): value is ContextUsage {
  const data = record(value);
  return (
    !!data &&
    exact(data, ['usedTokens', 'windowTokens', 'observedAt']) &&
    integer(data['usedTokens'], 0) &&
    integer(data['windowTokens'], 1) &&
    integer(data['observedAt'], 1)
  );
}

const envelope = ['type', 'id', 'timestamp', 'sessionId'];
const response = [...envelope, 'requestId', 'outcome'];
const encoder = new TextEncoder();

export function isHandoffMessage(
  value: unknown,
): value is HandoffBriefRequest | HandoffBriefResult {
  const data = record(value);
  if (
    !data ||
    !isWireId(data['id']) ||
    !isWireId(data['sessionId']) ||
    typeof data['timestamp'] !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(data['timestamp']) ||
    !Number.isFinite(Date.parse(data['timestamp']))
  )
    return false;
  if (data['type'] === 'handoff_brief_request') return exact(data, envelope);
  if (data['type'] !== 'handoff_brief_result' || !isWireId(data['requestId'])) return false;
  if (data['outcome'] === 'refused')
    return (
      exact(data, [...response, 'code']) && HANDOFF_REFUSALS.some((code) => code === data['code'])
    );
  const { brief, omitted } = data;
  return (
    data['outcome'] === 'ready' &&
    exact(data, [...response, 'brief', 'omitted']) &&
    typeof brief === 'string' &&
    encoder.encode(brief).length <= MAX_HANDOFF_BYTES &&
    escapeUnsafeText(brief) === brief &&
    Array.isArray(omitted) &&
    omitted.length <= HANDOFF_OMISSIONS.length &&
    new Set(omitted).size === omitted.length &&
    omitted.every((entry) => HANDOFF_OMISSIONS.some((code) => code === entry))
  );
}
