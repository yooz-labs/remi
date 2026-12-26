/**
 * The composer contract (ADR 0053): one strict request and result for a message to any harness.
 * Shape validity grants no authority and sends nothing.
 */
import {
  type Guard,
  date,
  encoded,
  exact,
  harnessId,
  integer,
  opaqueId,
  scalar,
  uuid,
  uuid4,
} from './image-wire.ts';
import { type HubSupportAck, hubSupport } from './protocol-version.ts';
import { fromUtf8, utf8 } from './relay/bytes.ts';
import { parseStrictJson } from './relay/strict-json.ts';
import { choiceRecord, isSessionChoiceEffort, isSessionChoiceText } from './session-controls.ts';
import { STRUCTURED_CHAT_LIMITS } from './structured-chat.ts';

export const UNIFIED_COMPOSER_CAPABILITY = 'unified_composer';
export const COMPOSER_CLEAR_CAPABILITY = 'composer_clear';
export const COMPOSER_LIMITS = { ...STRUCTURED_CHAT_LIMITS, attachments: 4 } as const;

export const COMPOSER_DELIVERIES = ['started', 'steered', 'queued', 'pty_submitted'] as const;
export type ComposerDelivery = (typeof COMPOSER_DELIVERIES)[number];
/** Nothing was written. The list is closed: a new code needs a new capability. */
export const COMPOSER_REFUSAL_CODES = [
  'malformed',
  'unavailable',
  'starting',
  'binding_changed',
  'prompt_up',
  'tui_busy',
  'busy',
  'queue_full',
  'queue_expired',
  'conflict',
  'sequence',
  'unsupported',
  'attachment_unavailable',
  'shell_text',
] as const;
export type ComposerRefusalCode = (typeof COMPOSER_REFUSAL_CODES)[number];
/** Something may have been written. Closed, like the list above. */
export const COMPOSER_UNCERTAIN_CODES = [
  'delivery_unknown',
  'partial_input',
  'receipt_expired',
  'conflict',
] as const;
export type ComposerUncertainCode = (typeof COMPOSER_UNCERTAIN_CODES)[number];

export interface ComposerBinding {
  /** An open set, so that a new harness needs no codec change. */
  readonly harness: string;
  /** The harness's own id of its conversation, compared exactly. Null only while it has none. */
  readonly harnessSessionId: string | null;
}

/** Both members code unit for code unit: two spellings that only look alike are two bindings. */
export function sameComposerBinding(a: ComposerBinding, b: ComposerBinding): boolean {
  return a.harness === b.harness && a.harnessSessionId === b.harnessSessionId;
}

interface Envelope<T extends string> {
  readonly type: T;
  readonly id: string;
  readonly timestamp: string;
  readonly sessionId: string;
  /** Starts at one per connection and Remi session. */
  readonly seq: number;
}
export type ComposerModelSelectionMode = 'relay' | 'thread' | 'message';

export interface ComposerModelSelection {
  readonly model: string;
  readonly effort?: string;
}

const modelSelection: Guard = (value) => {
  const fields = choiceRecord(value);
  return (
    fields !== undefined &&
    exact(fields, {
      model: isSessionChoiceText,
      ...(Object.hasOwn(fields, 'effort') && { effort: isSessionChoiceEffort }),
    })
  );
};

export interface ComposerSubmitRequest extends Envelope<'composer_submit_request'> {
  readonly binding: ComposerBinding;
  /** May be blank only with attachments. */
  readonly content: string;
  /** Artifact ids from `image_upload_result`, 1 to 4, all different. */
  readonly attachments?: readonly string[];
  readonly modelSelection?: ComposerModelSelection;
}
export type ComposerSubmitOutcome =
  | {
      readonly outcome: 'accepted';
      /** `queued` is provisional: one later result with the same `requestId` and `seq` settles it. */
      readonly delivery: ComposerDelivery;
      readonly turnId?: string;
      readonly observedModelSelection?: ComposerModelSelection;
    }
  | { readonly outcome: 'refused'; readonly code: ComposerRefusalCode }
  | { readonly outcome: 'uncertain'; readonly code: ComposerUncertainCode };
export type ComposerSubmitResult = Envelope<'composer_submit_result'> & {
  readonly requestId: string;
} & ComposerSubmitOutcome;
export type ComposerMessage = ComposerSubmitRequest | ComposerSubmitResult;

export interface ComposerClearRequest extends Envelope<'composer_clear_request'> {
  readonly binding: ComposerBinding;
}

const CLEAR_REFUSAL_CODES = [
  'busy',
  'prompt_up',
  'too_soon',
  'not_needed',
  'unsupported',
  'unavailable',
] as const;
export type ComposerClearRefusal = (typeof CLEAR_REFUSAL_CODES)[number];
export type ComposerClearOutcome =
  | { readonly outcome: 'cleared' }
  | { readonly outcome: 'refused'; readonly code: ComposerClearRefusal }
  | { readonly outcome: 'uncertain' };
export type ComposerClearResult = Envelope<'composer_clear_result'> & {
  readonly requestId: string;
} & ComposerClearOutcome;
export type ComposerClearMessage = ComposerClearRequest | ComposerClearResult;

/**
 * What a session takes through the composer. On a session row it is a fact about the session. On a
 * `hello_ack` it is also about that connection. Short states are results of a send, never here.
 */
export interface ComposerSupport {
  readonly input: boolean;
  readonly attachments: boolean;
}

const artifactId = encoded(16, 16);
const attachments: Guard = (value) =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= COMPOSER_LIMITS.attachments &&
  value.every(artifactId) &&
  new Set(value).size === value.length;
const oneOf =
  (values: readonly string[]): Guard =>
  (value) =>
    values.some((each) => each === value);
const binding: Guard = (value) =>
  exact(value, {
    harness: harnessId,
    harnessSessionId: (id) => id === null || opaqueId(id),
  });

/** The request's content together with its attachments. */
export function validComposerText(value: unknown, hasAttachments: boolean): value is string {
  return (
    typeof value === 'string' &&
    utf8(value).length <= COMPOSER_LIMITS.textBytes &&
    scalar(value) &&
    !value.includes('\0') &&
    (hasAttachments || value.trim() !== '')
  );
}

function validated(value: unknown): ComposerMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(object, key);
  const type = object['type'];
  const envelope: Record<string, Guard> = {
    type: (v) => v === type,
    id: uuid4,
    timestamp: date,
    sessionId: uuid,
    seq: integer(1, COMPOSER_LIMITS.maxSequence),
  };
  if (type === 'composer_submit_request') {
    const withAttachments = has('attachments');
    return exact(object, {
      ...envelope,
      binding,
      ...(withAttachments && { attachments }),
      ...(has('modelSelection') && { modelSelection }),
      content: (v) => validComposerText(v, withAttachments),
    })
      ? (object as unknown as ComposerSubmitRequest)
      : null;
  }
  if (type !== 'composer_submit_result') return null;
  const outcome = object['outcome'];
  const fields: Record<string, Guard> = {
    ...envelope,
    requestId: uuid4,
    outcome: oneOf(['accepted', 'refused', 'uncertain']),
    ...(outcome === 'accepted'
      ? {
          delivery: oneOf(COMPOSER_DELIVERIES),
          ...(has('turnId') && { turnId: opaqueId }),
          ...(object['delivery'] === 'started' &&
            has('observedModelSelection') && {
              observedModelSelection: modelSelection,
            }),
        }
      : { code: oneOf(outcome === 'refused' ? COMPOSER_REFUSAL_CODES : COMPOSER_UNCERTAIN_CODES) }),
  };
  return exact(object, fields) ? (object as unknown as ComposerSubmitResult) : null;
}

function validatedClear(value: unknown): ComposerClearMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const type = object['type'];
  const envelope = {
    type: (v: unknown) => v === type,
    id: uuid4,
    timestamp: date,
    sessionId: uuid,
    seq: integer(1, COMPOSER_LIMITS.maxSequence),
  };
  if (type === 'composer_clear_request')
    return exact(object, { ...envelope, binding }) ? (value as ComposerClearRequest) : null;
  if (type !== 'composer_clear_result') return null;
  const outcome = object['outcome'];
  return exact(object, {
    ...envelope,
    requestId: uuid4,
    outcome: oneOf(['cleared', 'refused', 'uncertain']),
    ...(outcome === 'refused' && { code: oneOf(CLEAR_REFUSAL_CODES) }),
  })
    ? (value as ComposerClearResult)
    : null;
}

/** Strict bounded decoding of the original text: no duplicate, missing or unknown member. */
export function decodeComposerFrame(input: string | Uint8Array): ComposerMessage | null {
  try {
    if (typeof input !== 'string' && !(input instanceof Uint8Array)) return null;
    if (input.length > COMPOSER_LIMITS.frameBytes) return null;
    const text = typeof input === 'string' ? input : fromUtf8(input);
    if (!scalar(text) || utf8(text).length > COMPOSER_LIMITS.frameBytes) return null;
    return validated(parseStrictJson(text, COMPOSER_LIMITS.frameBytes));
  } catch {
    return null;
  }
}

/** Invalid values produce no frame; the error never includes a message's content. */
export function encodeComposerFrame(message: ComposerMessage): string {
  try {
    if (!validated(message)) throw new Error();
    const text = JSON.stringify(message);
    if (!decodeComposerFrame(text)) throw new Error();
    return text;
  } catch {
    throw new Error('Invalid composer frame');
  }
}

/** Clear uses its own strict pair and never carries text or terminal bytes. */
export function decodeComposerClearFrame(input: string | Uint8Array): ComposerClearMessage | null {
  try {
    if (typeof input !== 'string' && !(input instanceof Uint8Array)) return null;
    if (input.length > COMPOSER_LIMITS.frameBytes) return null;
    const text = typeof input === 'string' ? input : fromUtf8(input);
    if (!scalar(text) || utf8(text).length > COMPOSER_LIMITS.frameBytes) return null;
    return validatedClear(parseStrictJson(text, COMPOSER_LIMITS.frameBytes));
  } catch {
    return null;
  }
}

export function encodeComposerClearFrame(message: ComposerClearMessage): string {
  if (!validatedClear(message)) throw new Error('Invalid composer clear frame');
  const text = JSON.stringify(message);
  if (!decodeComposerClearFrame(text)) throw new Error('Invalid composer clear frame');
  return text;
}

/** Which way a client sends to a session: the new contract, the older one, or not known yet. */
export type ComposerPath = 'unified' | 'legacy' | 'wait';

/**
 * The path rule (ADR 0053). On the relay both ends must list the capability: an older hub closes the
 * whole channel when it is sent a message type that it does not know.
 *
 * `hub` is the hub's own `hello_ack` on the relay channel, which a direct connection has none of.
 * `session` is the `hello_ack` that names the session. Null means that it has not arrived.
 */
export function composerPath(
  route: 'direct' | 'relay',
  hub: HubSupportAck | null,
  session: HubSupportAck | null,
): ComposerPath {
  if (session === null || (route === 'relay' && hub === null)) return 'wait';
  const ends = route === 'relay' && hub !== null ? [hub, session] : [session];
  return ends.every((ack) => hubSupport(ack, [UNIFIED_COMPOSER_CAPABILITY]).supported)
    ? 'unified'
    : 'legacy';
}

/** Whether the first visible character activates a managed PTY shell box. */
export function startsWithShellCommand(text: string): boolean {
  return /^[\s\p{Cf}]*!/u.test(text);
}
