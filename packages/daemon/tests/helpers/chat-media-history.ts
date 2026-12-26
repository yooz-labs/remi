/** Claude histories with images, made by the tests. The shapes are those of Claude Code 2.1. */
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

type Fields = Record<string, unknown>;

export interface HistoryImage {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** A complete PNG of the given size whose pixel data is about `bytes` long. */
export function png(width: number, height: number, bytes = 0): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(Math.max(bytes, 16));
  for (let at = 0; at < rows.length; at += 65536)
    crypto.getRandomValues(rows.subarray(at, Math.min(rows.length, at + 65536)));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 0 })),
    chunk('IEND', new Uint8Array()),
  ]);
}

/** The markers of a JPEG up to its scan, after `before` bytes of application data. */
export function jpeg(width: number, height: number, before = 0, scan = 64): Buffer {
  const parts = [Buffer.from([0xff, 0xd8])];
  for (let left = before; left > 0; left -= 60000) {
    const size = Math.min(left, 60000);
    const segment = Buffer.alloc(size + 4, 0x20);
    segment.set([0xff, 0xe1]);
    segment.writeUInt16BE(size + 2, 2);
    parts.push(segment);
  }
  const frame = Buffer.from([0xff, 0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  frame.writeUInt16BE(height, 6);
  frame.writeUInt16BE(width, 8);
  parts.push(frame, Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]));
  parts.push(Buffer.from(crypto.getRandomValues(Buffer.alloc(scan)).map((byte) => byte & 0x7f)));
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

export const imageBlock = ({ bytes, mediaType }: HistoryImage): Fields => ({
  type: 'image',
  source: {
    type: 'base64',
    media_type: mediaType,
    data: Buffer.from(bytes).toString('base64'),
  },
});
export const pngOf = (bytes: Uint8Array): HistoryImage => ({ bytes, mediaType: 'image/png' });
export const jpegOf = (bytes: Uint8Array): HistoryImage => ({ bytes, mediaType: 'image/jpeg' });

/** One history. Each method gives the entry that it added. */
export class History {
  readonly entries: Fields[] = [];
  private clock = Date.parse('2026-12-24T10:00:00.000Z');

  constructor(readonly sessionId: string = randomUUID()) {}

  add(type: string, fields: Fields): Fields & { readonly uuid: string } {
    this.clock += 1000;
    const entry = {
      parentUuid: this.entries.at(-1)?.['uuid'] ?? null,
      isSidechain: false,
      uuid: randomUUID() as string,
      timestamp: new Date(this.clock).toISOString(),
      sessionId: this.sessionId,
      type,
      ...fields,
    };
    this.entries.push(entry);
    return entry;
  }
  user(content: unknown, more: Fields = {}) {
    return this.add('user', { message: { role: 'user', content }, ...more });
  }
  assistant(content: readonly Fields[], more: Fields = {}) {
    return this.add('assistant', { message: { role: 'assistant', content }, ...more });
  }
  says(text: string) {
    return this.assistant([{ type: 'text', text }]);
  }
  /** A step that gave images. */
  step(images: readonly HistoryImage[], more: Fields = {}, input: unknown = {}) {
    const id = `toolu_${randomUUID().slice(0, 8)}`;
    this.assistant([{ type: 'tool_use', id, name: 'Read', input }]);
    return this.user(
      [{ type: 'tool_result', tool_use_id: id, content: images.map(imageBlock) }],
      more,
    );
  }

  get text(): string {
    return this.entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
  }
}
