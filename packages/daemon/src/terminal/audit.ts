/**
 * Read-only REMI_PTY_CAPTURE parser and one-pass non-retiring stream auditor.
 *
 * Shares the exact scanner rules and allowlists with BoundedScreen via
 * screen.ts so audit reports cannot drift from production filtering.
 */
import {
  SCREEN_LIMITS,
  createScreenFilterState,
  scanScreenText,
  validScreenSize,
} from './screen.ts';

export interface TerminalAuditReport {
  readonly totalBytes: number;
  readonly chunkCount: number;
  readonly unsupportedCounts: Record<string, number>;
  readonly firstByteOffset: Record<string, number>;
  readonly maxCombiningBytes: number;
  readonly maxControlBytes: number;
  readonly maxStringBytes: number;
}

const encoder = new TextEncoder();

function expectedUtf8Length(b0: number): 0 | 2 | 3 | 4 {
  if (b0 >= 0xc2 && b0 <= 0xdf) return 2;
  if (b0 >= 0xe0 && b0 <= 0xef) return 3;
  if (b0 >= 0xf0 && b0 <= 0xf4) return 4;
  return 0;
}

function isValidUtf8Continuation(b0: number, b1: number, index: number): boolean {
  if (b1 < 0x80 || b1 > 0xbf) return false;
  if (index === 1) {
    if (b0 === 0xe0 && b1 < 0xa0) return false;
    if (b0 === 0xed && b1 > 0x9f) return false;
    if (b0 === 0xf0 && b1 < 0x90) return false;
    if (b0 === 0xf4 && b1 > 0x8f) return false;
  }
  return true;
}

function concatTwo(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.byteLength) return b;
  if (!b.byteLength) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/** Return the 0..3-byte valid incomplete UTF-8 prefix at the end of a byte slice. */
function trailingIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  const limit = Math.min(3, bytes.byteLength);
  for (let len = 1; len <= limit; len++) {
    const start = bytes.byteLength - len;
    const b0 = bytes[start] ?? 0;
    const expected = expectedUtf8Length(b0);
    if (expected === 0 || len >= expected) continue;
    let valid = true;
    for (let j = 1; j < len; j++) {
      if (!isValidUtf8Continuation(b0, bytes[start + j] ?? 0, j)) {
        valid = false;
        break;
      }
    }
    if (valid) return bytes.slice(start);
  }
  return new Uint8Array(0);
}

/**
 * Raw UTF-8 slow path for slices containing invalid sequences. Records each
 * invalid byte at its exact raw stream offset, preserves any valid trailing
 * incomplete UTF-8 prefix for the next slice, and yields valid decoded runs
 * with their exact starting raw byte offset.
 */
function scanRawUtf8(
  bytes: Uint8Array,
  baseOffset: number,
  onValid: (text: string, byteOffset: number) => void,
  onInvalid: (byteOffset: number) => void,
): Uint8Array {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let i = 0;
  let validStart = -1;
  const flushValid = (end: number) => {
    if (validStart !== -1 && end > validStart) {
      onValid(decoder.decode(bytes.subarray(validStart, end)), baseOffset + validStart);
      validStart = -1;
    }
  };
  while (i < bytes.byteLength) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      if (validStart === -1) validStart = i;
      i++;
      continue;
    }
    const len = expectedUtf8Length(b0);
    if (len === 0) {
      flushValid(i);
      onInvalid(baseOffset + i);
      i++;
      continue;
    }
    let valid = true;
    for (let j = 1; j < len; j++) {
      if (i + j >= bytes.byteLength) {
        flushValid(i);
        return bytes.slice(i);
      }
      if (!isValidUtf8Continuation(b0, bytes[i + j] ?? 0, j)) {
        valid = false;
        break;
      }
    }
    if (!valid) {
      flushValid(i);
      onInvalid(baseOffset + i);
      i++;
      continue;
    }
    if (validStart === -1) validStart = i;
    i += len;
  }
  flushValid(bytes.byteLength);
  return new Uint8Array(0);
}

/**
 * Parse a REMI_PTY_CAPTURE transcript (`OUT <ms> <provenance> <json-string>`).
 * Ignores blank lines, `#` comments, and all `IN` lines so keystrokes and
 * secrets are never replayed or parsed.
 */
export function parsePtyCapture(text: string): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (!line.trim() || line.startsWith('#')) continue;
    if (/^IN(?:\s|$)/u.test(line)) continue;
    const match = /^OUT\s+[0-9]+\s+\S+\s+(.+)$/u.exec(line);
    if (!match) {
      if (/^OUT(?:\s|$)/u.test(line)) {
        throw new Error(`Malformed REMI_PTY_CAPTURE OUT line at line ${index + 1}`);
      }
      throw new Error(`Unrecognized REMI_PTY_CAPTURE record at line ${index + 1}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1] ?? '');
    } catch {
      throw new Error(`Invalid JSON payload in REMI_PTY_CAPTURE OUT line at line ${index + 1}`);
    }
    if (typeof parsed !== 'string') {
      throw new Error(`Non-string payload in REMI_PTY_CAPTURE OUT line at line ${index + 1}`);
    }
    chunks.push(encoder.encode(parsed));
  }
  return chunks;
}

/**
 * Scan an entire PTY byte stream in one non-retiring pass using the exact
 * BoundedScreen scanner rules. Returned details are strictly bounded
 * protocol-level identifiers, never terminal text or OSC/DCS payloads.
 */
export function auditTerminalStream(
  chunks: Iterable<Uint8Array>,
  size: { cols: number; rows: number },
): TerminalAuditReport {
  const unsupportedCounts: Record<string, number> = {};
  const firstByteOffset: Record<string, number> = {};
  const metrics = {
    maxCombiningBytes: 0,
    maxControlBytes: 0,
    maxStringBytes: 0,
  };
  const record = (detail: string, byteOffset: number): false => {
    const existing = Object.hasOwn(unsupportedCounts, detail)
      ? (unsupportedCounts[detail] ?? 0)
      : 0;
    unsupportedCounts[detail] = existing + 1;
    if (!Object.hasOwn(firstByteOffset, detail)) {
      firstByteOffset[detail] = byteOffset;
    }
    return false;
  };

  if (!validScreenSize(size.cols, size.rows)) {
    record('initial geometry outside limits', 0);
    return {
      totalBytes: 0,
      chunkCount: 0,
      unsupportedCounts,
      firstByteOffset,
      maxCombiningBytes: 0,
      maxControlBytes: 0,
      maxStringBytes: 0,
    };
  }

  const state = createScreenFilterState();
  let fatalDecoder = new TextDecoder('utf-8', { fatal: true });
  let pending = new Uint8Array(0);
  let totalBytes = 0;
  let chunkCount = 0;
  let decodedByteOffset = 0;
  let bomChecked = false;
  let leadingBytes = new Uint8Array(0);

  const scanValid = (text: string, byteOffset: number): void => {
    if (!text) return;
    scanScreenText(state, text, size.cols, size.rows, {
      emitOutput: false,
      startByteOffset: byteOffset,
      metrics,
      onUnsupported: record,
    });
  };

  for (const chunk of chunks) {
    chunkCount++;
    for (let offset = 0; offset < chunk.byteLength; offset += SCREEN_LIMITS.sliceBytes) {
      const end = Math.min(offset + SCREEN_LIMITS.sliceBytes, chunk.byteLength);
      const slice = chunk.subarray(offset, end);
      totalBytes += slice.byteLength;
      if (!bomChecked && leadingBytes.byteLength < 3) {
        const take = Math.min(3 - leadingBytes.byteLength, slice.byteLength);
        leadingBytes = concatTwo(leadingBytes, slice.subarray(0, take));
      }
      try {
        const decoded = fatalDecoder.decode(slice, { stream: true });
        if (!bomChecked && leadingBytes.byteLength >= 3) {
          bomChecked = true;
          if (
            decoded &&
            leadingBytes[0] === 0xef &&
            leadingBytes[1] === 0xbb &&
            leadingBytes[2] === 0xbf &&
            !decoded.startsWith('\ufeff')
          ) {
            decodedByteOffset += 3;
          }
        }
        scanValid(decoded, decodedByteOffset);
        decodedByteOffset += Buffer.byteLength(decoded);
        const tailSource =
          slice.byteLength >= 3 ? slice.subarray(slice.byteLength - 3) : concatTwo(pending, slice);
        pending = trailingIncompleteUtf8(tailSource);
      } catch {
        const combined = concatTwo(pending, slice);
        const baseOffset = decodedByteOffset;
        if (!bomChecked && leadingBytes.byteLength >= 3) {
          bomChecked = true;
          if (
            leadingBytes[0] === 0xef &&
            leadingBytes[1] === 0xbb &&
            leadingBytes[2] === 0xbf &&
            baseOffset === 0 &&
            combined.byteLength >= 3
          ) {
            // Strip leading UTF-8 BOM matching default TextDecoder behavior.
            decodedByteOffset = 3;
            pending = scanRawUtf8(combined.subarray(3), 3, scanValid, (byteOffset) =>
              record('invalid UTF-8', byteOffset),
            );
            decodedByteOffset = totalBytes - pending.byteLength;
            fatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
            continue;
          }
        } else if (!bomChecked) {
          bomChecked = true;
        }
        pending = scanRawUtf8(combined, baseOffset, scanValid, (byteOffset) =>
          record('invalid UTF-8', byteOffset),
        );
        decodedByteOffset = totalBytes - pending.byteLength;
        fatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      }
    }
  }

  if (pending.byteLength > 0) {
    record('invalid UTF-8', totalBytes - pending.byteLength);
  } else {
    try {
      const tail = fatalDecoder.decode();
      scanValid(tail, decodedByteOffset);
    } catch {
      record('invalid UTF-8', totalBytes);
    }
  }

  return {
    totalBytes,
    chunkCount,
    unsupportedCounts,
    firstByteOffset,
    maxCombiningBytes: metrics.maxCombiningBytes,
    maxControlBytes: metrics.maxControlBytes,
    maxStringBytes: metrics.maxStringBytes,
  };
}
