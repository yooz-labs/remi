/** Raw route selection only; strict validation and original authority still belong to the caller. */
import type { ImageStagingOperation } from './image-staging.ts';
import { IMAGE_WIRE_LIMITS, uuid, uuid4 } from './image-wire.ts';

export function isImageStagingCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'image_upload_');
}

export function isImageInsertionCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'image_insert_');
}

export interface BoundedImageStagingRefusalCorrelation {
  readonly operation: ImageStagingOperation;
  readonly requestId: string;
  readonly sessionId: string;
}

export interface BoundedImageInsertionRefusalCorrelation {
  readonly requestId: string;
  readonly sessionId: string;
}

/**
 * Bounded refusal correlation without full JSON parsing, value allocation, or base64 decoding (#1313).
 * Used when the connection boundary refuses image ingress before full decoding.
 */
export function extractImageStagingRefusalCorrelation(
  input: string | Uint8Array,
): BoundedImageStagingRefusalCorrelation | null {
  const fields = scanBoundedEnvelopeCorrelation(input);
  if (!fields) return null;
  const { type, id, sessionId } = fields;
  if (
    type !== 'image_upload_begin' &&
    type !== 'image_upload_chunk' &&
    type !== 'image_upload_complete' &&
    type !== 'image_upload_cancel'
  )
    return null;
  if (!uuid4(id) || !uuid(sessionId)) return null;
  return { operation: type, requestId: id, sessionId };
}

/**
 * Bounded refusal correlation for insertion frames before full decoding (#1313).
 */
export function extractImageInsertionRefusalCorrelation(
  input: string | Uint8Array,
): BoundedImageInsertionRefusalCorrelation | null {
  const fields = scanBoundedEnvelopeCorrelation(input);
  if (!fields || fields.type !== 'image_insert_request') return null;
  if (!uuid4(fields.id) || !uuid(fields.sessionId)) return null;
  return { requestId: fields.id, sessionId: fields.sessionId };
}

const MAX_CORRELATION_VALUE_LEN = 40;
const MAX_CORRELATION_DEPTH = 32;

function scanBoundedEnvelopeCorrelation(
  input: string | Uint8Array,
): { type: string; id: string; sessionId: string } | null {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) return null;
  if (input.length === 0 || input.length > IMAGE_WIRE_LIMITS.frameBytes) return null;
  // For strings, enforce the UTF-8 byte ceiling without copying into a Uint8Array.
  if (typeof input === 'string') {
    let utf8Bytes = 0;
    for (let i = 0; i < input.length; i++) {
      const cu = input.charCodeAt(i);
      if (cu <= 0x7f) utf8Bytes += 1;
      else if (cu <= 0x7ff) utf8Bytes += 2;
      else if (cu >= 0xd800 && cu <= 0xdbff) {
        if (i + 1 >= input.length) return null;
        const low = input.charCodeAt(i + 1);
        if (low < 0xdc00 || low > 0xdfff) return null;
        utf8Bytes += 4;
        i += 1;
      } else if (cu >= 0xdc00 && cu <= 0xdfff) {
        return null;
      } else {
        utf8Bytes += 3;
      }
      if (utf8Bytes > IMAGE_WIRE_LIMITS.frameBytes) return null;
    }
  }
  const len = input.length;
  const code = (index: number): number =>
    typeof input === 'string' ? input.charCodeAt(index) : (input[index] ?? -1);
  const ws = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;
  const hex = (c: number): number =>
    c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;

  let at = 0;
  const skipWs = () => {
    while (at < len && ws(code(at))) at++;
  };

  // Reads a JSON string. When captureLimit > 0, returns the decoded ASCII string if it fits
  // within captureLimit and contains only ASCII printable chars; otherwise returns '' (still valid
  // JSON string skipped) or null on invalid JSON string syntax.
  const readString = (captureLimit: number): string | null => {
    if (code(at) !== 34) return null;
    at++;
    let captured = '';
    let capturing = captureLimit > 0;
    while (at < len) {
      let c = code(at++);
      if (c === 34) return capturing ? captured : '';
      if (c < 0x20) return null;
      if (c === 92) {
        if (at >= len) return null;
        c = code(at++);
        if (c === 117) {
          if (at + 4 > len) return null;
          let decoded = 0;
          for (let d = 0; d < 4; d++) {
            const v = hex(code(at++));
            if (v < 0) return null;
            decoded = decoded * 16 + v;
          }
          c = decoded;
        } else if (c === 98) c = 8;
        else if (c === 102) c = 12;
        else if (c === 110) c = 10;
        else if (c === 114) c = 13;
        else if (c === 116) c = 9;
        else if (c !== 34 && c !== 92 && c !== 47) return null;
      }
      if (capturing) {
        if (captured.length >= captureLimit || c < 0x20 || c > 0x7e) {
          capturing = false;
        } else {
          captured += String.fromCharCode(c);
        }
      }
    }
    return null;
  };

  // Skip any JSON value in-place with bounded depth and zero allocation.
  const skipValue = (depth: number): boolean => {
    if (depth > MAX_CORRELATION_DEPTH || at >= len) return false;
    const c = code(at);
    if (c === 34) return readString(0) !== null;
    if (c === 123) {
      at++;
      skipWs();
      if (at < len && code(at) === 125) {
        at++;
        return true;
      }
      while (at < len) {
        if (readString(0) === null) return false;
        skipWs();
        if (code(at++) !== 58) return false;
        skipWs();
        if (!skipValue(depth + 1)) return false;
        skipWs();
        const next = code(at++);
        if (next === 125) return true;
        if (next !== 44) return false;
        skipWs();
      }
      return false;
    }
    if (c === 91) {
      at++;
      skipWs();
      if (at < len && code(at) === 93) {
        at++;
        return true;
      }
      while (at < len) {
        if (!skipValue(depth + 1)) return false;
        skipWs();
        const next = code(at++);
        if (next === 93) return true;
        if (next !== 44) return false;
        skipWs();
      }
      return false;
    }
    if (c === 116) {
      if (code(at + 1) === 114 && code(at + 2) === 117 && code(at + 3) === 101) {
        at += 4;
        return true;
      }
      return false;
    }
    if (c === 102) {
      if (
        code(at + 1) === 97 &&
        code(at + 2) === 108 &&
        code(at + 3) === 115 &&
        code(at + 4) === 101
      ) {
        at += 5;
        return true;
      }
      return false;
    }
    if (c === 110) {
      if (code(at + 1) === 117 && code(at + 2) === 108 && code(at + 3) === 108) {
        at += 4;
        return true;
      }
      return false;
    }
    // Number
    if (c === 45 || (c >= 48 && c <= 57)) {
      if (c === 45) at++;
      if (at >= len) return false;
      const first = code(at);
      if (first === 48) {
        at++;
      } else if (first >= 49 && first <= 57) {
        at++;
        while (at < len && code(at) >= 48 && code(at) <= 57) at++;
      } else {
        return false;
      }
      if (at < len && code(at) === 46) {
        at++;
        if (at >= len || code(at) < 48 || code(at) > 57) return false;
        while (at < len && code(at) >= 48 && code(at) <= 57) at++;
      }
      if (at < len && (code(at) === 101 || code(at) === 69)) {
        at++;
        if (at < len && (code(at) === 43 || code(at) === 45)) at++;
        if (at >= len || code(at) < 48 || code(at) > 57) return false;
        while (at < len && code(at) >= 48 && code(at) <= 57) at++;
      }
      return true;
    }
    return false;
  };

  skipWs();
  if (code(at++) !== 123) return null;
  skipWs();
  if (at >= len || code(at) === 125) return null;

  let type: string | null = null;
  let id: string | null = null;
  let sessionId: string | null = null;
  let sawType = false;
  let sawId = false;
  let sawSessionId = false;

  while (at < len) {
    const key = readString(16);
    if (key === null) return null;
    skipWs();
    if (code(at++) !== 58) return null;
    skipWs();

    if (key === 'type') {
      if (sawType) return null;
      sawType = true;
      const value = readString(MAX_CORRELATION_VALUE_LEN);
      if (value === null || value.length === 0) return null;
      type = value;
    } else if (key === 'id') {
      if (sawId) return null;
      sawId = true;
      const value = readString(MAX_CORRELATION_VALUE_LEN);
      if (value === null || value.length === 0) return null;
      id = value;
    } else if (key === 'sessionId') {
      if (sawSessionId) return null;
      sawSessionId = true;
      const value = readString(MAX_CORRELATION_VALUE_LEN);
      if (value === null || value.length === 0) return null;
      sessionId = value;
    } else {
      if (!skipValue(1)) return null;
    }

    skipWs();
    const next = code(at++);
    if (next === 125) {
      skipWs();
      if (at !== len) return null;
      if (!type || !id || !sessionId) return null;
      return { type, id, sessionId };
    }
    if (next !== 44) return null;
    skipWs();
  }
  return null;
}

export function isStructuredChatCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'chat_submit_');
}

export function isComposerCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'composer_submit_');
}

export function isComposerClearCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'composer_clear_');
}

/** Optional browser service raw routing only; no registry or availability claim. */
export function isBrowserLinkCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'browser_link_');
}

/** Optional download route selection only; strict framing and authority remain separate. */
export function isFileDownloadCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'file_fetch_');
}

/** Terminal route selection only; shape and authority stay separate. */
export function isTerminalViewCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'session_terminal_');
}

/** Selects the route of ADR 0054's family; shape and authority stay separate. */
export function isChatMediaCandidate(input: string | Uint8Array): boolean {
  return imageOperationCandidate(input, 'chat_media_');
}

function imageOperationCandidate(
  input: string | Uint8Array,
  prefix:
    | 'image_upload_'
    | 'image_insert_'
    | 'chat_submit_'
    | 'composer_submit_'
    | 'composer_clear_'
    | 'browser_link_'
    | 'file_fetch_'
    | 'session_terminal_'
    | 'chat_media_',
): boolean {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) return false;
  // Read the received units directly: no input-sized copy, UTF-8/JSON/base64 conversion or cutoff.
  const code = (index: number): number =>
    typeof input === 'string' ? input.charCodeAt(index) : (input[index] ?? -1);
  const whitespace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;
  const hex = (c: number): number =>
    c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
  let at = 0;
  while (at < input.length && whitespace(code(at))) at++;
  if (code(at++) !== 123) return false;
  // Match only fixed ASCII tokens. All other string content is traversed without being retained.
  const string = (expected: string, prefix = false): boolean => {
    at++; // Opening quote.
    let length = 0;
    let matches = true;
    while (at < input.length) {
      let c = code(at++);
      if (c === 34) return expected.length > 0 && matches && length === expected.length;
      if (c === 92) {
        c = code(at++);
        if (c === 117) {
          let decoded = 0;
          let valid = true;
          for (let digit = 0; digit < 4; digit++) {
            const value = hex(code(at++));
            if (value < 0) valid = false;
            decoded = decoded * 16 + value;
          }
          c = valid ? decoded : -1;
        } else if (c === 98) c = 8;
        else if (c === 102) c = 12;
        else if (c === 110) c = 10;
        else if (c === 114) c = 13;
        else if (c === 116) c = 9;
        else if (c !== 34 && c !== 92 && c !== 47) c = -1;
      }
      if (length >= expected.length || c !== expected.charCodeAt(length)) matches = false;
      length++;
      // A recognizable partial value still routes to strict rejection, never legacy parsing.
      if (prefix && matches && length === expected.length) return true;
    }
    return false;
  };
  let depth = 1;
  let member = 0; // Root key, colon, value, or consumed value (0, 1, 2, 3).
  let typeKey = false;
  while (at < input.length && depth > 0) {
    const c = code(at);
    if (c === 34) {
      if (depth === 1 && member === 0) {
        typeKey = string('type');
        member = 1;
      } else {
        if (string(depth === 1 && member === 2 && typeKey ? prefix : '', true)) return true;
        if (depth === 1) member = 3;
      }
      continue;
    }
    at++;
    if (c === 123 || c === 91) {
      if (depth === 1) member = 3;
      depth++;
    } else if (c === 125 || c === 93) depth--;
    else if (depth === 1 && c === 44) {
      member = 0;
      typeKey = false;
    } else if (depth === 1 && member === 1 && c === 58) member = 2;
  }
  return false;
}
