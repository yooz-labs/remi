/**
 * Framing for the hub's private subagent socket and the MCP stdio shim (M1): one JSON value per
 * line, each line at most 128 KiB. A line over the limit, or one that is not a JSON object, ends
 * the connection (the reader reports it once and stops): no partial frame is ever acted on.
 */

export const FRAME_LIMIT_BYTES = 128 * 1024;
/** The private protocol's version, in the first frame of every connection. */
export const SUBAGENT_PROTOCOL = 'remi-subagents/1';

export type Frame = Record<string, unknown>;

export class LineDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private failed = false;

  /**
   * Feed bytes; returns the complete frames, or `'overflow'`/`'malformed'` once (and nothing
   * after it).
   */
  push(chunk: Uint8Array): Frame[] | 'overflow' | 'malformed' {
    if (this.failed) return [];
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    const frames: Frame[] = [];
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) {
        if (this.buffer.length > FRAME_LIMIT_BYTES) {
          this.failed = true;
          return 'overflow';
        }
        return frames;
      }
      if (newline > FRAME_LIMIT_BYTES) {
        this.failed = true;
        return 'overflow';
      }
      const line = this.buffer.subarray(0, newline).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (line.length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        this.failed = true;
        return 'malformed';
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        this.failed = true;
        return 'malformed';
      }
      frames.push(value as Frame);
    }
  }
}

/** One frame as a line, or null when it would exceed the limit. */
export function encodeFrame(frame: Frame): string | null {
  const line = `${JSON.stringify(frame)}\n`;
  return Buffer.byteLength(line, 'utf8') > FRAME_LIMIT_BYTES ? null : line;
}

export const isString = (v: unknown, max = 4096): v is string =>
  typeof v === 'string' && v.length <= max;

/** Identifiers the private protocol carries: short, URL-safe. */
export const isIdent = (v: unknown, max = 128): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9._:-]+$/.test(v);
