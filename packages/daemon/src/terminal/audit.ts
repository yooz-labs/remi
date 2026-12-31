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
  let totalBytes = 0;
  let chunkCount = 0;
  let decodedByteOffset = 0;

  for (const chunk of chunks) {
    chunkCount++;
    for (let offset = 0; offset < chunk.byteLength; offset += SCREEN_LIMITS.sliceBytes) {
      const end = Math.min(offset + SCREEN_LIMITS.sliceBytes, chunk.byteLength);
      const slice = chunk.subarray(offset, end);
      const sliceStart = totalBytes;
      totalBytes += slice.byteLength;
      let decoded: string;
      let startOffset = decodedByteOffset;
      let usedReplacement = false;
      try {
        decoded = fatalDecoder.decode(slice, { stream: true });
      } catch {
        record('invalid UTF-8', sliceStart);
        usedReplacement = true;
        fatalDecoder = new TextDecoder('utf-8', { fatal: true });
        decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice);
        startOffset = sliceStart;
      }
      scanScreenText(state, decoded, size.cols, size.rows, {
        emitOutput: false,
        startByteOffset: startOffset,
        metrics,
        onUnsupported: record,
      });
      if (usedReplacement) {
        decodedByteOffset = totalBytes;
      } else {
        decodedByteOffset += Buffer.byteLength(decoded);
      }
    }
  }

  try {
    const tail = fatalDecoder.decode();
    if (tail) {
      scanScreenText(state, tail, size.cols, size.rows, {
        emitOutput: false,
        startByteOffset: decodedByteOffset,
        metrics,
        onUnsupported: record,
      });
    }
  } catch {
    record('invalid UTF-8', totalBytes);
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
