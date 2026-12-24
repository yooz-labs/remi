/**
 * Small previews of the images that a person sent from this page. They are made here, from the bytes
 * that were staged, and they live in memory only: never in storage, in a log or on the wire.
 *
 * A preview belongs to the request ID of its message, and never to the text. Until a message takes
 * it, it belongs to the draft.
 */

import type { ConnectionId } from '@/types';

/** The long side of a preview in pixels. A smaller image keeps its size. */
const PREVIEW_SIDE = 640;
/** Everything that is held here, in bytes. The oldest goes first. */
export const PREVIEW_BUDGET = 64 * 1024 * 1024;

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
  private readonly budget: number;
  private readonly entries = new Map<string, Entry>();
  /** One at a time: a decoded image can be much larger than its file. */
  private work: Promise<void> = Promise.resolve();

  constructor(changed: () => void, budget = PREVIEW_BUDGET) {
    this.changed = changed;
    this.budget = budget;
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
    this.trim();
    if (this.eager) this.make(entry);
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
    const preview = await makePreview(entry.source).catch(() => null);
    // It can have left while it was decoded.
    if (this.entries.get(id) !== entry || entry.view.phase !== 'waiting') return;
    if (preview) {
      entry.source = null;
      entry.bytes = preview.blob.size;
      entry.view = {
        id,
        phase: 'ready',
        url: URL.createObjectURL(preview.blob),
        width: preview.width,
        height: preview.height,
      };
      this.trim();
    } else this.lose(entry);
    this.changed();
  }

  private trim(): void {
    let held = 0;
    for (const { bytes } of this.entries.values()) held += bytes;
    for (const entry of this.entries.values()) {
      if (held <= this.budget) return;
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
 * Decode, make smaller, and encode again. For a moment this needs the pixels of the full image, which
 * no budget counts. Rejects when this browser cannot read the image.
 */
async function makePreview(file: File): Promise<Preview> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, PREVIEW_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, file.type, 0.85));
    if (!blob) throw new Error('No preview');
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    bitmap.close();
  }
}
