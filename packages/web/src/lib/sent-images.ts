/**
 * Small previews of the images that a person sent from this page. They are made here, from the bytes
 * that were staged, and they live in memory only: never in storage, in a log or on the wire.
 *
 * A preview belongs to the request ID of its message, and never to the text. Until a message takes
 * it, it belongs to the draft.
 */

import type { ConnectionId } from '@/types';
import {
  type ImageMemoryBudget,
  KEPT_BYTES,
  decodedPreviewBytes,
} from './image-memory-budget';

export { KEPT_BYTES };

/** The long side of a preview in pixels. A smaller image keeps its size. */
const PREVIEW_SIDE = 640;

/** One image of a message, in the order in which it was sent. */
export interface SentImage {
  readonly id: string;
  /** `waiting` until its preview is made. `lost`: there is none, and there will be none. */
  readonly phase: 'waiting' | 'ready' | 'lost';
  readonly url: string | null;
  /** Of the preview in pixels, 0 until it is ready. */
  readonly width: number;
  readonly height: number;
}

interface Preview {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
}

interface Entry {
  readonly id: string;
  readonly sessionId: string;
  readonly connectionId: ConnectionId;
  /** The message that took it. Null while it is on the draft. */
  requestId: string | null;
  /** Needed only until the preview is made. */
  source: File | null;
  queued: boolean;
  bytes: number;
  view: SentImage;
}

export class SentImages {
  /** Make a preview as soon as an image is staged, so that it is there when the message is sent. */
  eager = true;

  private readonly changed: () => void;
  private readonly most: number;
  private readonly budget: ImageMemoryBudget | null;
  private readonly entries = new Map<string, Entry>();
  /** One at a time: a decoded image is much larger than its file. */
  private work: Promise<void> = Promise.resolve();

  constructor(changed: () => void, most = KEPT_BYTES, budget?: ImageMemoryBudget) {
    this.changed = changed;
    this.most = budget?.limit ?? most;
    this.budget = budget ?? null;
  }

  private budgetKey(id: string): string {
    return `sent:${id}`;
  }

  /** The images of every message that has some here, by request ID. */
  get all(): ReadonlyMap<string, readonly SentImage[]> {
    const all = new Map<string, SentImage[]>();
    for (const { requestId, view } of this.entries.values()) {
      if (requestId === null) continue;
      const images = all.get(requestId);
      if (images) images.push(view);
      else all.set(requestId, [view]);
    }
    return all;
  }

  /** An image was staged for the draft. */
  stage(id: string, connectionId: ConnectionId, sessionId: string, file: File): void {
    this.drop(id);
    const entry: Entry = {
      id,
      sessionId,
      connectionId,
      requestId: null,
      source: file,
      queued: false,
      bytes: file.size,
      view: { id, phase: 'waiting', url: null, width: 0, height: 0 },
    };
    this.entries.set(id, entry);
    if (this.budget) {
      const ok = this.budget.reserveEvicting(this.budgetKey(id), file.size, {
        kind: 'staged',
        pinned: false,
        onEvict: () => this.evictFromBudget(entry),
      });
      if (!ok) this.lose(entry);
    } else {
      this.trim();
    }
    if (this.eager && entry.source) this.make(entry);
    this.changed();
  }

  /** A message takes these images, in this order. */
  take(requestId: string, ids: readonly string[]): void {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) entry.requestId = requestId;
    }
    if (ids.length > 0) this.changed();
  }

  /** Nothing of the message was written, and its images are on the draft again. */
  giveBack(ids: readonly string[]): void {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) entry.requestId = null;
    }
    if (ids.length > 0) this.changed();
  }

  /** Make the previews of one message, if that has not happened. */
  load(requestId: string): void {
    for (const entry of this.entries.values()) if (entry.requestId === requestId) this.make(entry);
  }

  /** An image left the draft, and no message has it. */
  discard(id: string): void {
    if (this.entries.get(id)?.requestId === null) this.drop(id);
  }

  forgetMessage(requestId: string): void {
    this.dropWhere((entry) => entry.requestId === requestId);
  }
  forgetSession(sessionId: string): void {
    this.dropWhere((entry) => entry.sessionId === sessionId);
  }
  forgetConnection(connectionId: ConnectionId): void {
    this.dropWhere((entry) => entry.connectionId === connectionId);
  }
  clear(): void {
    this.dropWhere(() => true);
  }

  private make(entry: Entry): void {
    if (!entry.source || entry.queued) return;
    entry.queued = true;
    // The queue holds the ID and not the file, so that an image that left leaves nothing here.
    const { id } = entry;
    this.work = this.work.then(() => this.makeNow(id));
  }

  private async makeNow(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.source) return;
    if (this.budget) {
      // Pin while decoding so the file stays accounted and cannot be evicted mid-decode.
      const ok = this.budget.reserveEvicting(this.budgetKey(id), entry.bytes, {
        kind: 'decoding',
        pinned: true,
      });
      if (!ok) {
        this.lose(entry);
        this.changed();
        return;
      }
    }
    const preview = await makePreview(entry).catch(() => null);
    // It can have left while it was decoded.
    if (this.entries.get(id) !== entry || entry.view.phase !== 'waiting') return;
    if (preview) {
      entry.source = null;
      const previewBytes = this.budget
        ? decodedPreviewBytes(preview.blob.size, preview.width, preview.height, this.budget.limit)
        : preview.blob.size;
      if (this.budget) {
        const ok = this.budget.reserveEvicting(this.budgetKey(id), previewBytes, {
          kind: 'preview',
          pinned: false,
          onEvict: () => this.evictFromBudget(entry),
        });
        if (!ok) {
          this.lose(entry);
          this.changed();
          return;
        }
      }
      entry.bytes = previewBytes;
      entry.view = {
        id,
        phase: 'ready',
        url: URL.createObjectURL(preview.blob),
        width: preview.width,
        height: preview.height,
      };
      if (!this.budget) this.trim();
    } else this.lose(entry);
    this.changed();
  }

  private evictFromBudget(entry: Entry): void {
    if (this.entries.get(entry.id) !== entry) return;
    if (entry.view.url) URL.revokeObjectURL(entry.view.url);
    entry.source = null;
    entry.bytes = 0;
    entry.view = { id: entry.id, phase: 'lost', url: null, width: 0, height: 0 };
    this.changed();
  }

  private trim(): void {
    let held = 0;
    for (const { bytes } of this.entries.values()) held += bytes;
    for (const entry of this.entries.values()) {
      if (held <= this.most) return;
      held -= entry.bytes;
      this.lose(entry);
    }
  }

  /** The picture goes. The message still knows how many it had. */
  private lose(entry: Entry): void {
    if (entry.view.url) URL.revokeObjectURL(entry.view.url);
    entry.source = null;
    entry.bytes = 0;
    entry.view = { id: entry.id, phase: 'lost', url: null, width: 0, height: 0 };
    this.budget?.release(this.budgetKey(entry.id));
  }

  private drop(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.lose(entry);
    return this.entries.delete(id);
  }

  private dropWhere(gone: (entry: Entry) => boolean): void {
    const ids = [...this.entries.values()].filter(gone).map(({ id }) => id);
    for (const id of ids) this.drop(id);
    if (ids.length > 0) this.changed();
  }
}

/**
 * Decode to the size of a preview, and encode again. The file is read from `held` each time, and no
 * variable here has it, so an image that is given up lets go of it at once. Rejects then, and when
 * this browser cannot read the image.
 */
async function makePreview(held: { readonly source: File | null }): Promise<Preview> {
  const file = () => {
    if (!held.source) throw new Error('Given up');
    return held.source;
  };
  const { type } = file();
  const { width, height } = await imageSize(file);
  const bitmap = await createImageBitmap(file(), {
    ...(Math.max(width, height) > PREVIEW_SIDE &&
      (width >= height ? { resizeWidth: PREVIEW_SIDE } : { resizeHeight: PREVIEW_SIDE })),
    resizeQuality: 'high',
  });
  const canvas = document.createElement('canvas');
  try {
    file();
    // Small already, but for a photo that lies on its side and a browser that ignores the size.
    const scale = Math.min(1, PREVIEW_SIDE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally {
    bitmap.close();
  }
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, 0.85));
  if (!blob) throw new Error('No preview');
  return { blob, width: canvas.width, height: canvas.height };
}

/** The size in the header of a PNG or JPEG file, before anything is decoded. */
async function imageSize(
  file: () => Blob,
): Promise<{ readonly width: number; readonly height: number }> {
  // A read past the end of the file is short, and the reads below throw then.
  const at = async (offset: number, length: number) =>
    new DataView(await file().slice(offset, offset + length).arrayBuffer());
  const start = await at(0, 24);
  if (start.getUint32(0) === 0x89504e47)
    return { width: start.getUint32(16), height: start.getUint32(20) };
  if (start.getUint16(0) !== 0xffd8) throw new Error('Neither PNG nor JPEG');
  // From one JPEG segment to the next, up to the one that says how large the picture is.
  let offset = 2;
  for (;;) {
    const segment = await at(offset, 9);
    const marker = segment.getUint16(0);
    if (marker < 0xffc0) throw new Error('Not a JPEG segment');
    if (marker <= 0xffcf && ![0xffc4, 0xffc8, 0xffcc].includes(marker))
      return { width: segment.getUint16(7), height: segment.getUint16(5) };
    // Fill bytes may stand before a marker.
    offset += marker === 0xffff ? 1 : 2 + segment.getUint16(2);
  }
}
