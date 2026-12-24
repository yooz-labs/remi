/**
 * ADR 0054: the images that belong to a session's chat history. This is the codec alone: a valid
 * shape grants no session, no transfer and no route.
 *
 * The family stays out of `ProtocolMessageMap`. `deserialize` answers null for it, so no dispatcher
 * that does not know it can take a frame by accident; who speaks it calls the decoders here.
 */
import {
  type Guard,
  IMAGE_WIRE_LIMITS,
  binding,
  date,
  encoded,
  exact,
  imageWireValue,
  integer,
  opaqueId,
  scalarJson,
  uuid,
  uuid4,
} from './image-wire.ts';
import { utf8 } from './relay/bytes.ts';

export const CHAT_MEDIA_CAPABILITY = 'chat_media';

export const CHAT_MEDIA_LIMITS = {
  frameBytes: IMAGE_WIRE_LIMITS.frameBytes,
  /** One `chat_media_items` frame. */
  itemsBytes: 32768,
  itemsPerFrame: 32,
  /** What one load or one `chat_media_list_request` announces, over as many frames as it needs. */
  itemsPerBatch: 64,
  refBytes: 200,
  imageBytes: 10485760,
  imageSide: 8192,
  imagePixels: 32_000_000,
  chunkBytes: 32768,
  maxSequence: 319,
} as const;

/** The requests of a client. `chat_media_fetch_cancel` has no answer unless it is malformed. */
export const CHAT_MEDIA_OPERATIONS = [
  'chat_media_list_request',
  'chat_media_fetch_begin',
  'chat_media_fetch_read',
  'chat_media_fetch_cancel',
] as const;
export type ChatMediaOperation = (typeof CHAT_MEDIA_OPERATIONS)[number];

/**
 * - `gone`: the history that a load would read now has no such image. Final for this `ref`.
 * - `unsupported`: the bytes are not the PNG or JPEG that the history says. Final.
 * - `too_large`: over a limit of {@link CHAT_MEDIA_LIMITS}, or its line is. Final.
 * - `busy`: try the same request again later. A transfer that was open stays open.
 * - `expired`: this transfer is over, or never was. Begin again.
 * - `unavailable`: not for this connection, now.
 * - `malformed`: a bad frame, or a read out of order, which also ends the transfer.
 */
export const CHAT_MEDIA_REFUSAL_CODES = [
  'gone',
  'unsupported',
  'too_large',
  'busy',
  'expired',
  'unavailable',
  'malformed',
] as const;
export type ChatMediaRefusalCode = (typeof CHAT_MEDIA_REFUSAL_CODES)[number];

export const CHAT_MEDIA_ORIGINS = ['person', 'tool', 'agent'] as const;
export type ChatMediaOrigin = (typeof CHAT_MEDIA_ORIGINS)[number];
export const CHAT_MEDIA_TYPES = ['image/png', 'image/jpeg'] as const;
export type ChatMediaType = (typeof CHAT_MEDIA_TYPES)[number];

export interface ChatMediaBinding {
  readonly harness: string;
  readonly harnessSessionId: string;
}

/** One image as the history describes it. Nothing here was checked against its bytes. */
export interface ChatMediaItem {
  /** Opaque, and no permission. */
  readonly ref: string;
  readonly entryUuid: string;
  readonly at: string;
  readonly origin: ChatMediaOrigin;
  readonly mediaType: ChatMediaType;
  readonly byteLength: number;
  /** Both or neither. */
  readonly width?: number;
  readonly height?: number;
  readonly toolUseId?: string;
  /** The last visible entry before this one: the place of an image whose entry has no text row. */
  readonly afterEntryUuid?: string;
}

interface Envelope<T extends string> {
  readonly type: T;
  readonly id: string;
  readonly timestamp: string;
  readonly sessionId: string;
}
interface Response<T extends string> extends Envelope<T> {
  readonly requestId: string;
}

/**
 * Items in history order, the newest frame of a batch first. `requestId` names the
 * `transcript_load_request` or the `chat_media_list_request`, and is null for a live image.
 */
export interface ChatMediaItems extends Envelope<'chat_media_items'> {
  readonly requestId: string | null;
  readonly items: readonly ChatMediaItem[];
  /** The last frame of its batch. */
  readonly final: boolean;
  /** Only on a final frame: there are older images, before the oldest one of this batch. */
  readonly more: boolean;
}
export interface ChatMediaListRequest extends Envelope<'chat_media_list_request'> {
  readonly before: string;
}
export interface ChatMediaFetchBegin extends Envelope<'chat_media_fetch_begin'> {
  readonly binding: ChatMediaBinding;
  readonly ref: string;
}
export interface ChatMediaFetchAccepted extends Response<'chat_media_fetch_accepted'> {
  readonly transferId: string;
  readonly mediaType: ChatMediaType;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly digest: string;
  readonly expiresAt: string;
}
export interface ChatMediaFetchRead extends Envelope<'chat_media_fetch_read'> {
  readonly transferId: string;
  readonly seq: number;
  /** Always `seq` full chunks. */
  readonly receivedBytes: number;
}
export interface ChatMediaFetchChunk extends Response<'chat_media_fetch_chunk'> {
  readonly transferId: string;
  readonly seq: number;
  readonly data: string;
}
export interface ChatMediaFetchCancel extends Envelope<'chat_media_fetch_cancel'> {
  readonly beginId: string;
}
export interface ChatMediaRefused extends Response<'chat_media_refused'> {
  readonly operation: ChatMediaOperation;
  readonly code: ChatMediaRefusalCode;
}

export type ChatMediaRequest =
  | ChatMediaListRequest
  | ChatMediaFetchBegin
  | ChatMediaFetchRead
  | ChatMediaFetchCancel;
export type ChatMediaResponse =
  | ChatMediaItems
  | ChatMediaFetchAccepted
  | ChatMediaFetchChunk
  | ChatMediaRefused;
export type ChatMediaMessage = ChatMediaRequest | ChatMediaResponse;

const oneOf =
  (values: readonly unknown[]): Guard =>
  (value) =>
    values.includes(value);
const flag: Guard = (value) => typeof value === 'boolean';
/** The alphabet has no separator, so no path fits in. */
const ref: Guard = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const transferId = encoded(16, 16);
const mediaType = oneOf(CHAT_MEDIA_TYPES);
const size = integer(1, 2 ** 31 - 1);
const side = integer(1, CHAT_MEDIA_LIMITS.imageSide);

const ITEM: Readonly<Record<string, Guard>> = {
  ref,
  entryUuid: opaqueId,
  at: date,
  origin: oneOf(CHAT_MEDIA_ORIGINS),
  mediaType,
  byteLength: size,
};
const ITEM_OPTIONS: Readonly<Record<string, Guard>> = {
  width: size,
  height: size,
  toolUseId: opaqueId,
  afterEntryUuid: opaqueId,
};
const item: Guard = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const present = Object.entries(ITEM_OPTIONS).filter(([key]) => Object.hasOwn(value, key));
  return (
    exact(value, { ...ITEM, ...Object.fromEntries(present) }) &&
    Object.hasOwn(value, 'width') === Object.hasOwn(value, 'height')
  );
};
const items: Guard = (value) =>
  Array.isArray(value) && value.length <= CHAT_MEDIA_LIMITS.itemsPerFrame && value.every(item);

const RESPONSE = { requestId: uuid4 };
/** The members of each message beside its envelope. */
const FIELDS: { readonly [T in ChatMediaMessage['type']]: Readonly<Record<string, Guard>> } = {
  chat_media_items: {
    requestId: (value) => value === null || uuid4(value),
    items,
    final: flag,
    more: flag,
  },
  chat_media_list_request: { before: ref },
  chat_media_fetch_begin: {
    // Never null: a session without a conversation has no image.
    binding,
    ref,
  },
  chat_media_fetch_accepted: {
    ...RESPONSE,
    transferId,
    mediaType,
    byteLength: integer(1, CHAT_MEDIA_LIMITS.imageBytes),
    width: side,
    height: side,
    digest: encoded(32, 32),
    expiresAt: date,
  },
  chat_media_fetch_read: {
    transferId,
    seq: integer(0, CHAT_MEDIA_LIMITS.maxSequence),
    receivedBytes: integer(0, CHAT_MEDIA_LIMITS.imageBytes),
  },
  chat_media_fetch_chunk: {
    ...RESPONSE,
    transferId,
    seq: integer(0, CHAT_MEDIA_LIMITS.maxSequence),
    data: encoded(1, CHAT_MEDIA_LIMITS.chunkBytes),
  },
  chat_media_fetch_cancel: { beginId: uuid4 },
  chat_media_refused: {
    ...RESPONSE,
    operation: oneOf(CHAT_MEDIA_OPERATIONS),
    code: oneOf(CHAT_MEDIA_REFUSAL_CODES),
  },
};

function validated(value: unknown): ChatMediaMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const type = (value as { type?: unknown }).type;
  if (typeof type !== 'string' || !Object.hasOwn(FIELDS, type)) return null;
  const fields = FIELDS[type as ChatMediaMessage['type']];
  const envelope = { type: oneOf([type]), id: uuid4, timestamp: date, sessionId: uuid };
  if (!exact(value, { ...envelope, ...fields })) return null;
  const message = value as unknown as ChatMediaMessage;
  if (message.type === 'chat_media_items' && message.more && !message.final) return null;
  if (
    message.type === 'chat_media_fetch_accepted' &&
    message.width * message.height > CHAT_MEDIA_LIMITS.imagePixels
  )
    return null;
  // Every chunk before the one that is asked for was full.
  if (
    message.type === 'chat_media_fetch_read' &&
    message.receivedBytes !== message.seq * CHAT_MEDIA_LIMITS.chunkBytes
  )
    return null;
  return message;
}

/** Decodes the original frame strictly, as ADR 0045 does. */
export function decodeChatMediaFrame(input: string | Uint8Array): ChatMediaMessage | null {
  try {
    const value = imageWireValue(input);
    const message = scalarJson(value) ? validated(value) : null;
    if (message?.type !== 'chat_media_items') return message;
    const bytes = typeof input === 'string' ? utf8(input).length : input.length;
    return bytes <= CHAT_MEDIA_LIMITS.itemsBytes ? message : null;
  } catch {
    return null;
  }
}

/** An invalid value gives one error, which holds nothing of it. */
export function encodeChatMediaFrame(message: ChatMediaMessage): string {
  const raw = JSON.stringify(message);
  if (typeof raw !== 'string' || !decodeChatMediaFrame(raw))
    throw new Error('Invalid chat media frame');
  return raw;
}

/** What a refusal needs. A lookup hint, never an authority. */
export interface ChatMediaCorrelation {
  readonly operation: ChatMediaOperation;
  readonly requestId: string;
  readonly sessionId: string;
}
export type ChatMediaIngress =
  | { readonly kind: 'request'; readonly request: ChatMediaRequest }
  | { readonly kind: 'malformed'; readonly correlation: ChatMediaCorrelation };

/** What a refusal of this request needs. */
export function chatMediaCorrelation(ingress: ChatMediaIngress): ChatMediaCorrelation {
  if (ingress.kind === 'malformed') return ingress.correlation;
  const { type: operation, id: requestId, sessionId } = ingress.request;
  return { operation, requestId, sessionId };
}

/** Null when the frame cannot be answered: no request, or an envelope that names none. */
export function decodeChatMediaIngress(input: string | Uint8Array): ChatMediaIngress | null {
  try {
    const value = imageWireValue(input);
    if (!value || typeof value !== 'object' || Array.isArray(value) || !scalarJson(value))
      return null;
    const { type, id, timestamp, sessionId } = value as Record<string, unknown>;
    if (!oneOf(CHAT_MEDIA_OPERATIONS)(type) || !uuid4(id) || !uuid(sessionId) || !date(timestamp))
      return null;
    const request = validated(value);
    if (request) return { kind: 'request', request: request as ChatMediaRequest };
    return {
      kind: 'malformed',
      correlation: {
        operation: type as ChatMediaOperation,
        requestId: id as string,
        sessionId: sessionId as string,
      },
    };
  } catch {
    return null;
  }
}
