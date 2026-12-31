/** ADR0047 structural screen codec only; shape validity grants no authority or view lease. */
import {
  type Guard,
  IMAGE_WIRE_LIMITS,
  date,
  encoded,
  exact,
  imageWireValue,
  integer,
  scalar,
  scalarJson,
  uuid,
  uuid4,
} from './image-wire.ts';
import { fromB64u, utf8 } from './relay/bytes.ts';

export const TERMINAL_VIEW_LIMITS = {
  frameBytes: IMAGE_WIRE_LIMITS.frameBytes,
  textBytes: 32768,
  cellBytes: 64,
  minimumColumns: 2,
  columns: 240,
  rows: 60,
  pageRows: 30,
  bindingBytes: IMAGE_WIRE_LIMITS.bindingBytes,
  inputBytes: 256,
} as const;
export const TERMINAL_VIEW_OPERATIONS = [
  'session_terminal_open',
  'session_terminal_read',
  'session_terminal_read_styled',
  'session_terminal_read_history',
  'session_terminal_input',
  'session_terminal_close',
] as const;
export const TERMINAL_STYLED_CAPABILITY = 'terminal_view_styled';
export const TERMINAL_HISTORY_CAPABILITY = 'terminal_view_history';
export const TERMINAL_INPUT_CAPABILITY = 'terminal_input';
export type TerminalViewOperation = (typeof TERMINAL_VIEW_OPERATIONS)[number];
export const TERMINAL_VIEW_REFUSAL_CODES = [
  'malformed',
  'unavailable',
  'busy',
  'expired',
  'binding_changed',
  'unsupported_screen',
] as const;
export type TerminalViewRefusalCode = (typeof TERMINAL_VIEW_REFUSAL_CODES)[number];
/**
 * The harnesses whose launch runs in a real PTY the view can capture. A session without a
 * terminal is refused by the daemon before the binding is compared (`TerminalViewService.actor`,
 * A3a).
 */
export const TERMINAL_VIEW_HARNESSES = ['claude', 'codex', 'agy'] as const;
export type TerminalViewHarness = (typeof TERMINAL_VIEW_HARNESSES)[number];
export function isTerminalViewHarness(value: unknown): value is TerminalViewHarness {
  return TERMINAL_VIEW_HARNESSES.some((harness) => harness === value);
}
export interface TerminalViewBinding {
  readonly harness: TerminalViewHarness;
  readonly harnessSessionId: string;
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
export interface SessionTerminalOpen extends Envelope<'session_terminal_open'> {
  readonly binding: TerminalViewBinding;
}
export interface SessionTerminalOpened extends Response<'session_terminal_opened'> {
  readonly viewId: string;
  readonly expiresAt: string;
}
export interface SessionTerminalRead extends Envelope<'session_terminal_read'> {
  readonly viewId: string;
  readonly afterRevision: number | null;
}
export interface SessionTerminalSnapshot extends Response<'session_terminal_snapshot'> {
  readonly viewId: string;
  readonly revision: number;
  readonly columns: number;
  readonly rows: number;
  readonly lines: readonly string[];
  readonly cursor: { readonly row: number; readonly column: number } | null;
}
export interface TerminalPictureRow {
  readonly text: string;
  /** Base64url bytes: [column, 64 * (width - 1) + Unicode scalar count - 1]. */
  readonly geometry: string;
  /** Base64url, 32-bit little-endian palette values: indexed 1...256, RGB 257...16777472. */
  readonly palette: string;
  /** Base64url, little-endian words: 8-bit column, two 9-bit palette indexes, inverse bit. */
  readonly runs: string;
}
export interface TerminalHistoryPosition {
  readonly generation: number;
  readonly before: number;
}
export interface SessionTerminalReadStyled extends Envelope<'session_terminal_read_styled'> {
  readonly viewId: string;
  readonly afterRevision: number | null;
}
export interface SessionTerminalReadHistory extends Envelope<'session_terminal_read_history'> {
  readonly viewId: string;
  readonly position: TerminalHistoryPosition;
}
export interface SessionTerminalStyledSnapshot
  extends Response<'session_terminal_styled_snapshot'> {
  readonly viewId: string;
  readonly revision: number;
  readonly columns: number;
  readonly rows: number;
  readonly lines: readonly TerminalPictureRow[];
  readonly cursor: SessionTerminalSnapshot['cursor'];
  readonly history: TerminalHistoryPosition;
}
export interface SessionTerminalHistoryPage extends Response<'session_terminal_history_page'> {
  readonly viewId: string;
  readonly position: TerminalHistoryPosition;
  /** Rows are consecutive, with the first identified by start. */
  readonly start: number;
  readonly columns: number;
  readonly earlier: boolean;
  readonly expired: boolean;
  readonly lines: readonly TerminalPictureRow[];
}
export interface SessionTerminalUnchanged extends Response<'session_terminal_unchanged'> {
  readonly viewId: string;
  readonly revision: number;
}
export interface SessionTerminalClose extends Envelope<'session_terminal_close'> {
  readonly viewId: string;
}
export interface SessionTerminalClosed extends Response<'session_terminal_closed'> {
  readonly viewId: string;
}
export interface SessionTerminalInput extends Envelope<'session_terminal_input'> {
  readonly viewId: string;
  readonly data: string;
}
export interface SessionTerminalInputResult extends Response<'session_terminal_input_result'> {
  readonly viewId: string;
  readonly acceptedBytes: number;
}
export interface SessionTerminalRefused extends Response<'session_terminal_refused'> {
  readonly operation: TerminalViewOperation;
  readonly code: TerminalViewRefusalCode;
}
export type TerminalViewMessage =
  | SessionTerminalOpen
  | SessionTerminalOpened
  | SessionTerminalRead
  | SessionTerminalReadStyled
  | SessionTerminalReadHistory
  | SessionTerminalStyledSnapshot
  | SessionTerminalHistoryPage
  | SessionTerminalSnapshot
  | SessionTerminalUnchanged
  | SessionTerminalInput
  | SessionTerminalInputResult
  | SessionTerminalClose
  | SessionTerminalClosed
  | SessionTerminalRefused;
export type TerminalViewRequest = Extract<TerminalViewMessage, { type: TerminalViewOperation }>;

export const TERMINAL_VIEW_DIRECTIONS = {
  session_terminal_open: 'c2d',
  session_terminal_opened: 'd2c',
  session_terminal_read: 'c2d',
  session_terminal_read_styled: 'c2d',
  session_terminal_read_history: 'c2d',
  session_terminal_snapshot: 'd2c',
  session_terminal_styled_snapshot: 'd2c',
  session_terminal_history_page: 'd2c',
  session_terminal_unchanged: 'd2c',
  session_terminal_input: 'c2d',
  session_terminal_input_result: 'd2c',
  session_terminal_close: 'c2d',
  session_terminal_closed: 'd2c',
  session_terminal_refused: 'd2c',
} as const satisfies Record<TerminalViewMessage['type'], 'c2d' | 'd2c'>;

export type TerminalReadRequest = Extract<
  TerminalViewRequest,
  {
    type:
      | 'session_terminal_read'
      | 'session_terminal_read_styled'
      | 'session_terminal_read_history';
  }
>;
export type TerminalReadReply = Extract<
  TerminalViewMessage,
  {
    type:
      | 'session_terminal_snapshot'
      | 'session_terminal_styled_snapshot'
      | 'session_terminal_history_page'
      | 'session_terminal_unchanged'
      | 'session_terminal_refused';
  }
>;
export function isTerminalRead(
  operation: TerminalViewOperation,
): operation is TerminalReadRequest['type'] {
  return (
    operation === 'session_terminal_read' ||
    operation === 'session_terminal_read_styled' ||
    operation === 'session_terminal_read_history'
  );
}
export function terminalReadMatches(
  request: TerminalReadRequest,
  reply: TerminalReadReply,
): boolean {
  if (reply.requestId !== request.id || reply.sessionId !== request.sessionId) return false;
  if (reply.type === 'session_terminal_refused') return reply.operation === request.type;
  if (reply.viewId !== request.viewId) return false;
  if (reply.type === 'session_terminal_history_page')
    return (
      request.type === 'session_terminal_read_history' &&
      reply.position.generation === request.position.generation &&
      reply.position.before === request.position.before
    );
  if (request.type === 'session_terminal_read_history') return false;
  if (reply.type === 'session_terminal_unchanged') return reply.revision === request.afterRevision;
  return (
    reply.type ===
      (request.type === 'session_terminal_read'
        ? 'session_terminal_snapshot'
        : 'session_terminal_styled_snapshot') &&
    (request.afterRevision === null || reply.revision > request.afterRevision)
  );
}
export function isTerminalPicture(type: string): boolean {
  return (
    type === 'session_terminal_snapshot' ||
    type === 'session_terminal_styled_snapshot' ||
    type === 'session_terminal_history_page'
  );
}
export function terminalReadCapabilities(type: TerminalViewOperation): readonly string[] {
  if (type === 'session_terminal_read_history')
    return [TERMINAL_STYLED_CAPABILITY, TERMINAL_HISTORY_CAPABILITY];
  return type === 'session_terminal_read_styled' ? [TERMINAL_STYLED_CAPABILITY] : [];
}
export function terminalOperationCapabilities(type: TerminalViewOperation): readonly string[] {
  if (type === 'session_terminal_input') return [TERMINAL_INPUT_CAPABILITY];
  return terminalReadCapabilities(type);
}

const terminalInputDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_TERMINAL_INPUT_B64U = Math.ceil((TERMINAL_VIEW_LIMITS.inputBytes * 4) / 3);
const C1_CONTROL = /[\u0080-\u009f]/u;

/** Decode and validate bounded UTF-8 terminal input bytes; rejects NUL and C1 controls. */
export function decodeTerminalInputData(encodedData: string): Uint8Array | null {
  if (
    typeof encodedData !== 'string' ||
    encodedData.length === 0 ||
    encodedData.length > MAX_TERMINAL_INPUT_B64U
  )
    return null;
  let bytes: Uint8Array;
  try {
    bytes = fromB64u(encodedData);
  } catch {
    return null;
  }
  if (bytes.length < 1 || bytes.length > TERMINAL_VIEW_LIMITS.inputBytes) return null;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return null;
  }
  let text: string;
  try {
    text = terminalInputDecoder.decode(bytes);
  } catch {
    return null;
  }
  if (C1_CONTROL.test(text)) return null;
  return bytes;
}

const viewId = encoded(16, 16);
const revision = integer(0, Number.MAX_SAFE_INTEGER);
const binding: Guard = (value) =>
  exact(value, {
    harness: isTerminalViewHarness,
    harnessSessionId: (value) =>
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= TERMINAL_VIEW_LIMITS.bindingBytes &&
      scalar(value) &&
      utf8(value).length <= TERMINAL_VIEW_LIMITS.bindingBytes &&
      !/[\u0000-\u001f\u007f-\u009f]/u.test(value),
  });
// Screen text is inert: no row separators, terminal commands or misleading direction controls.
const unsafeText =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u2028-\u202e\u2066-\u2069]|\u200d/u;

function screenLines(value: unknown, columns: number, rows: number): boolean {
  if (!Array.isArray(value) || value.length !== rows) return false;
  let bytes = 0;
  return value.every((line) => {
    if (
      typeof line !== 'string' ||
      line.length > columns * TERMINAL_VIEW_LIMITS.cellBytes ||
      !scalar(line) ||
      unsafeText.test(line)
    )
      return false;
    const length = utf8(line).length;
    bytes += length;
    // This is a cell-storage upper bound, not a font/display-width calculation.
    return (
      length <= columns * TERMINAL_VIEW_LIMITS.cellBytes && bytes <= TERMINAL_VIEW_LIMITS.textBytes
    );
  });
}

const historyPosition: Guard = (value) => exact(value, { generation: revision, before: revision });
const columnsGuard = integer(TERMINAL_VIEW_LIMITS.minimumColumns, TERMINAL_VIEW_LIMITS.columns);
const bool: Guard = (value) => typeof value === 'boolean';

function packed(value: unknown, stride: number, max: number): DataView | null {
  const limit = stride * max;
  if (typeof value !== 'string' || value.length > Math.ceil((limit * 4) / 3)) return null;
  try {
    const bytes = fromB64u(value);
    return bytes.length <= limit && bytes.length % stride === 0
      ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
      : null;
  } catch {
    return null;
  }
}

function pictureLines(value: unknown, columns: number, rows: number): boolean {
  if (!Array.isArray(value) || value.length !== rows) return false;
  let bytes = 0;
  return value.every((row) => {
    if (
      !exact(row, {
        text: (text) => typeof text === 'string' && scalar(text) && !unsafeText.test(text),
        geometry: (field) => typeof field === 'string',
        palette: (field) => typeof field === 'string',
        runs: (field) => typeof field === 'string',
      })
    )
      return false;
    const text = row['text'] as string;
    bytes += utf8(text).length;
    if (bytes > TERMINAL_VIEW_LIMITS.textBytes) return false;
    const geometry = packed(row['geometry'], 2, columns);
    const palette = packed(row['palette'], 4, columns * 2);
    const runs = packed(row['runs'], 4, columns);
    if (!geometry || !palette || !runs) return false;
    const scalars = [...text];
    let index = 0;
    let offset = 0;
    const continuations = new Set<number>();
    for (let column = 0; column < columns; column++) {
      if (offset < geometry.byteLength && geometry.getUint8(offset) < column) return false;
      if (offset < geometry.byteLength && geometry.getUint8(offset) === column) {
        const shape = geometry.getUint8(offset + 1);
        const width = (shape >> 6) + 1;
        const count = (shape & 63) + 1;
        if (
          shape === 0 ||
          width > 2 ||
          column + width > columns ||
          index + count > scalars.length ||
          utf8(scalars.slice(index, index + count).join('')).length > TERMINAL_VIEW_LIMITS.cellBytes
        )
          return false;
        index += count;
        offset += 2;
        if (width === 2) continuations.add(++column);
      } else {
        index += Number(index < scalars.length);
      }
    }
    if (offset !== geometry.byteLength || index !== scalars.length) return false;
    for (let i = 0; i < palette.byteLength; i += 4) {
      const color = palette.getUint32(i, true);
      if (color < 1 || color > 0x1000100) return false;
    }
    let previous = -1;
    for (let i = 0; i < runs.byteLength; i += 4) {
      const word = runs.getUint32(i, true);
      const column = word & 255;
      const count = palette.byteLength / 4;
      if (
        word >>> 27 ||
        column <= previous ||
        column >= columns ||
        continuations.has(column) ||
        ((word >>> 8) & 511) > count ||
        ((word >>> 17) & 511) > count
      )
        return false;
      previous = column;
    }
    return true;
  });
}

function validated(value: unknown): TerminalViewMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const type = object['type'];
  const envelope = {
    type: (value: unknown) => value === type,
    id: uuid4,
    timestamp: date,
    sessionId: uuid,
  };
  const response = { ...envelope, requestId: uuid4 };
  let valid = false;
  if (type === 'session_terminal_open') valid = exact(object, { ...envelope, binding });
  else if (type === 'session_terminal_opened')
    valid = exact(object, { ...response, viewId, expiresAt: date });
  else if (type === 'session_terminal_read' || type === 'session_terminal_read_styled')
    valid = exact(object, {
      ...envelope,
      viewId,
      afterRevision: (value) => value === null || revision(value),
    });
  else if (type === 'session_terminal_read_history')
    valid = exact(object, { ...envelope, viewId, position: historyPosition });
  else if (type === 'session_terminal_history_page') {
    const { columns, lines, position, start, earlier, expired } = object;
    if (
      !columnsGuard(columns) ||
      !historyPosition(position) ||
      !Array.isArray(lines) ||
      lines.length > TERMINAL_VIEW_LIMITS.pageRows ||
      !revision(start)
    )
      return null;
    const { before } = position as TerminalHistoryPosition;
    if (
      lines.length || !expired
        ? (start as number) + lines.length !== before
        : start !== 0 || earlier !== false
    )
      return null;
    if (earlier === true && (lines.length === 0 || start === 0 || expired === true)) return null;
    valid = exact(object, {
      ...response,
      viewId,
      position: historyPosition,
      start: revision,
      columns: columnsGuard,
      earlier: bool,
      expired: bool,
      lines: (value) => pictureLines(value, columns as number, lines.length),
    });
  } else if (type === 'session_terminal_close') valid = exact(object, { ...envelope, viewId });
  else if (type === 'session_terminal_closed') valid = exact(object, { ...response, viewId });
  else if (type === 'session_terminal_input')
    valid = exact(object, {
      ...envelope,
      viewId,
      data: (value) => typeof value === 'string' && decodeTerminalInputData(value) !== null,
    });
  else if (type === 'session_terminal_input_result')
    valid = exact(object, {
      ...response,
      viewId,
      acceptedBytes: integer(1, TERMINAL_VIEW_LIMITS.inputBytes),
    });
  else if (type === 'session_terminal_unchanged')
    valid = exact(object, { ...response, viewId, revision });
  else if (type === 'session_terminal_refused')
    valid = exact(object, {
      ...response,
      operation: (value) => TERMINAL_VIEW_OPERATIONS.some((operation) => operation === value),
      code: (value) => TERMINAL_VIEW_REFUSAL_CODES.some((code) => code === value),
    });
  else if (type === 'session_terminal_snapshot' || type === 'session_terminal_styled_snapshot') {
    const columns = object['columns'];
    const rows = object['rows'];
    if (
      !integer(TERMINAL_VIEW_LIMITS.minimumColumns, TERMINAL_VIEW_LIMITS.columns)(columns) ||
      !integer(1, TERMINAL_VIEW_LIMITS.rows)(rows)
    )
      return null;
    valid = exact(object, {
      ...response,
      viewId,
      revision,
      columns: (value) => value === columns,
      rows: (value) => value === rows,
      ...(type === 'session_terminal_styled_snapshot' && { history: historyPosition }),
      lines: (value) =>
        type === 'session_terminal_snapshot'
          ? screenLines(value, columns as number, rows as number)
          : pictureLines(value, columns as number, rows as number),
      cursor: (value) =>
        value === null ||
        exact(value, {
          row: integer(0, (rows as number) - 1),
          column: integer(0, (columns as number) - 1),
        }),
    });
  }
  return valid ? (object as unknown as TerminalViewMessage) : null;
}

/** Reject JSON coercions/accessors before validating or serializing an owned runtime value. */
function jsonSafe(value: unknown, ancestors = new Set<object>(), budget = { nodes: 0 }): boolean {
  if (++budget.nodes > 512 || ancestors.size > 8) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object' || 'toJSON' in value) return false;
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false;
  if (Object.getOwnPropertySymbols(value).length || ancestors.has(value)) return false;
  const names = Object.getOwnPropertyNames(value);
  if (array && (value.length > TERMINAL_VIEW_LIMITS.rows || names.length !== value.length + 1))
    return false;
  ancestors.add(value);
  const valid = names.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return false;
    if (array && key === 'length') return true;
    if (array && (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length)) return false;
    return descriptor.enumerable === true && jsonSafe(descriptor.value, ancestors, budget);
  });
  ancestors.delete(value);
  return valid;
}

/** Strict original raw-frame decoding; no authority, revision freshness or lease admission. */
export function decodeTerminalViewFrame(input: string | Uint8Array): TerminalViewMessage | null {
  try {
    const value = imageWireValue(input);
    return scalarJson(value) ? validated(value) : null;
  } catch {
    return null;
  }
}

/** Invalid runtime values produce one payload-free error and invoke no accessors/toJSON. */
export function encodeTerminalViewFrame(message: TerminalViewMessage): string {
  try {
    if (!jsonSafe(message) || !validated(message)) throw new Error();
    const raw = JSON.stringify(message);
    if (!decodeTerminalViewFrame(raw)) throw new Error();
    return raw;
  } catch {
    throw new Error('Invalid terminal view frame');
  }
}
