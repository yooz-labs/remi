/**
 * The images in one Claude transcript (ADR 0054). It keeps where each one is, and none of its bytes:
 * the entry is parsed anyway while the history is read, and `read` goes back to that one line.
 */
import { randomBytes } from 'node:crypto';
import { constants, type BigIntStats, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  CHAT_MEDIA_LIMITS,
  CHAT_MEDIA_TYPES,
  type ChatMediaItem,
  type ChatMediaType,
} from '@remi/shared';
import { opaqueId } from '@remi/shared/image-wire';
import type { HarnessMedia, HarnessMediaRead } from '../harness/types.ts';
import { imageHeader } from '../media/image-header.ts';
import { queuedCommandEntry } from './queued-command.ts';
import type { AssistantEntry, TranscriptLine, UserEntry } from './types.ts';
import { isWrappedNonHumanText } from './user-entry-provenance.ts';

/** The longest line that is read back for one image. */
export const MAX_MEDIA_LINE_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = [1024, 65536];
const ENTRY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_INDEX = 0xfffe;

type Entry = UserEntry | AssistantEntry;
type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' ? (value as Fields) : {};
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** An id that the contract takes. */
const idOf = (value: unknown): string | undefined =>
  opaqueId(value) ? (value as string) : undefined;

interface Image {
  readonly ref: string;
  readonly mediaType: ChatMediaType;
  /** Base64, as the transcript has it. */
  readonly data: string;
  readonly byteLength: number;
  /** The tool result that holds it. Null for an image of the message itself. */
  readonly result: Fields | null;
}

/** The entry's id and the image's position in it: 20 bytes, and room for nothing else. */
function refOf(uuid: string, block: number, nested: number): string {
  const bytes = Buffer.alloc(20);
  bytes.write(uuid.replaceAll('-', ''), 'hex');
  bytes.writeUInt16BE(block, 16);
  bytes.writeUInt16BE(nested, 18);
  return bytes.toString('base64url');
}

/** Every PNG and JPEG of an entry, in its order. Total over whatever a line can hold. */
function imagesOf(entry: Entry): Image[] {
  const { uuid } = entry;
  if (typeof uuid !== 'string' || !ENTRY_ID.test(uuid)) return [];
  const images: Image[] = [];
  const take = (value: unknown, block: number, nested: number, result: Fields | null) => {
    if (block > MAX_INDEX || nested > MAX_INDEX || fields(value)['type'] !== 'image') return;
    const source = fields(fields(value)['source']);
    const { type, media_type: named, data } = source;
    const mediaType = CHAT_MEDIA_TYPES.find((each) => each === named);
    if (type !== 'base64' || !mediaType || typeof data !== 'string') return;
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const byteLength = Math.floor(((data.length - padding) * 3) / 4);
    if (byteLength > 0)
      images.push({ ref: refOf(uuid, block, nested), mediaType, data, byteLength, result });
  };
  list(fields(entry.message)['content']).forEach((block, at) => {
    take(block, at, 0, null);
    const result = fields(block);
    if (result['type'] === 'tool_result')
      list(result['content']).forEach((nested, inner) => take(nested, at, inner + 1, result));
  });
  return images;
}

/** What the bridge never shows, and a subagent's own steps. */
function isHidden(entry: Entry): boolean {
  if (entry.isMeta === true || entry.isSidechain === true) return true;
  const text = list(fields(entry.message)['content'])
    .map((block) => fields(block)['text'])
    .find((each) => typeof each === 'string');
  return entry.type === 'user' && typeof text === 'string' && isWrappedNonHumanText(text);
}

function sizeOf(image: Image, only: boolean, entry: Entry) {
  const known = (width: unknown, height: unknown) =>
    [width, height].every(
      (side) => Number.isInteger(side) && Number(side) > 0 && Number(side) < 2 ** 31,
    )
      ? { width: width as number, height: height as number }
      : null;
  for (const bytes of HEADER_BYTES) {
    const start = Buffer.from(image.data.slice(0, Math.ceil(bytes / 3) * 4), 'base64');
    const header = imageHeader(start);
    if (header) return known(header.width, header.height);
    if (start.length < bytes) break;
  }
  // `Read` says how large the image is that it gave to the model.
  const file = fields(fields((entry as { toolUseResult?: unknown }).toolUseResult)['file']);
  const { displayWidth, displayHeight } = fields(file['dimensions']);
  return only ? known(displayWidth, displayHeight) : null;
}

/** What the clients may see of an entry. The index and the reading of one image both ask this. */
const shownImagesOf = (entry: Entry): Image[] => {
  const images = imagesOf(entry);
  return images.length > 0 && isHidden(entry) ? [] : images;
};

/** Base64 with its padding, and nothing beside it. `decoded` is what the lenient decoder gave. */
function isStrict(data: string, decoded: Uint8Array, byteLength: number): boolean {
  // The decoder skips what it does not know, which costs a byte, and it takes the URL alphabet.
  return (
    data.length % 4 === 0 &&
    decoded.length === byteLength &&
    !data.includes('-') &&
    !data.includes('_')
  );
}

const SEED = randomBytes(8).readBigUInt64LE();
/**
 * What a line held. It runs over every image of a history while that loads, where SHA-256 would
 * nearly double the time. The seed is this process's own, so nobody can prepare a line that has the
 * digest of another one.
 */
const digestOf = (line: Uint8Array): bigint => Bun.hash.xxHash3(line, SEED);

const isSameFile = (one: BigIntStats | null, other: BigIntStats | null): boolean =>
  one?.isFile() === true &&
  other?.isFile() === true &&
  one.dev === other.dev &&
  one.ino === other.ino;

export class TranscriptMedia implements HarnessMedia {
  readonly items: ChatMediaItem[] = [];
  private readonly lines = new Map<
    string,
    {
      readonly start: number;
      readonly bytes: number;
      readonly digest: bigint;
      readonly at: number;
    }
  >();
  private lastShown: string | undefined;
  private lastTime = new Date(0).toISOString();
  /** The file that the first image was found in. */
  private file: BigIntStats | null | undefined;

  constructor(readonly filePath: string) {}

  /** The bridge gave this entry to the clients. */
  shown(entryUuid: string): void {
    this.lastShown = idOf(entryUuid) ?? this.lastShown;
  }

  /** Call it before the entry goes to the bridge. Gives the images that are new. Never throws. */
  add(entry: Entry, line: TranscriptLine): readonly ChatMediaItem[] {
    const time = new Date(typeof entry.timestamp === 'string' ? entry.timestamp : Number.NaN);
    const year = time.getUTCFullYear();
    if (year >= 0 && year < 10000) this.lastTime = time.toISOString();
    const images = shownImagesOf(entry);
    if (images.length === 0) return [];
    const added = images.map((image): ChatMediaItem => {
      const toolUseId = idOf(image.result?.['tool_use_id']);
      return {
        ref: image.ref,
        entryUuid: entry.uuid,
        at: this.lastTime,
        origin: entry.type === 'assistant' ? 'agent' : image.result ? 'tool' : 'person',
        mediaType: image.mediaType,
        byteLength: image.byteLength,
        ...sizeOf(image, images.length === 1, entry),
        ...(toolUseId !== undefined && { toolUseId }),
        ...(this.lastShown !== undefined && { afterEntryUuid: this.lastShown }),
      };
    });
    if (this.file === undefined) this.file = this.stat();
    const { start, bytes } = line;
    const digest = digestOf(line.raw());
    for (const item of added) {
      this.lines.set(item.ref, { start, bytes, digest, at: this.items.length });
      this.items.push(item);
    }
    return added;
  }

  item(ref: string): ChatMediaItem | undefined {
    const known = this.lines.get(ref);
    return known && this.items[known.at];
  }

  private stat(): BigIntStats | null {
    try {
      return lstatSync(this.filePath, { bigint: true });
    } catch {
      return null;
    }
  }

  isCurrent(): boolean {
    return this.file === undefined || isSameFile(this.file, this.stat());
  }

  /** Only the very line that was indexed gives an image. Any difference is `gone`. */
  async read(ref: string): Promise<HarnessMediaRead> {
    const known = this.lines.get(ref);
    if (!known) return 'gone';
    if (known.bytes > MAX_MEDIA_LINE_BYTES) return 'too_large';
    let image: Image | undefined;
    try {
      const line = await this.line(known.start, known.bytes);
      if (digestOf(line) !== known.digest) return 'gone';
      const entry = JSON.parse(line.toString('utf8')) as unknown;
      image = shownImagesOf(queuedCommandEntry(entry) ?? (entry as Entry)).find(
        (each) => each.ref === ref,
      );
    } catch {
      return 'gone';
    }
    if (!image) return 'gone';
    if (image.byteLength > CHAT_MEDIA_LIMITS.imageBytes) return 'too_large';
    const bytes = Buffer.from(image.data, 'base64');
    if (!isStrict(image.data, bytes, image.byteLength)) return 'unsupported';
    return { bytes, mediaType: image.mediaType };
  }

  private async line(start: number, bytes: number): Promise<Buffer> {
    // Another file may have the name by now: a link, or a pipe that would never open.
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const file = await open(this.filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!isSameFile(this.file ?? null, await file.stat({ bigint: true })))
        throw new Error('Another file');
      const buffer = Buffer.allocUnsafe(bytes);
      let filled = 0;
      while (filled < bytes) {
        const { bytesRead } = await file.read(buffer, filled, bytes - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    } finally {
      await file.close();
    }
  }
}
