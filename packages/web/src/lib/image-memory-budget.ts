/**
 * Shared 64 MB in-memory budget for every image the web chat holds (ADR 0054).
 *
 * It counts the files, by their encoded size: shown history images, a person's own previews and
 * staged files, running transfers (reserved before `chat_media_fetch_begin`), and files that are
 * being checked.
 *
 * It does not count the pixels that the browser decodes from them, nor its scratch and graphics
 * buffers. The browser drops and rebuilds those by itself. One screenshot of a 5K display is 59 MB of
 * pixels: counted here, the second one on the same screen would never load.
 */

export const KEPT_BYTES = 64 * 1024 * 1024;

export type ImageBudgetKind = 'preview' | 'staged' | 'transfer' | 'decoding';

export interface ImageBudgetReservation {
  readonly kind: ImageBudgetKind;
  readonly pinned: boolean;
  readonly onEvict?: () => void;
}

interface BudgetEntry {
  readonly id: string;
  bytes: number;
  kind: ImageBudgetKind;
  pinned: boolean;
  onEvict?: (() => void) | undefined;
}

export class ImageMemoryBudget {
  readonly limit: number;
  /** Insertion-ordered LRU map (oldest at front, most recently used at back). */
  private readonly entries = new Map<string, BudgetEntry>();
  private total = 0;
  private readonly roomListeners = new Set<() => void>();
  private notifying = false;

  constructor(limit = KEPT_BYTES) {
    this.limit = limit;
  }

  /** Total accounted bytes across all previews, staged files, active transfers, and decodes. */
  get bytesHeld(): number {
    return this.total;
  }

  /** Number of active reservations in this budget. */
  get entryCount(): number {
    return this.entries.size;
  }

  /** Subscribe to notifications when room becomes available (release or unpin). */
  onRoomChanged(listener: () => void): () => void {
    this.roomListeners.add(listener);
    return () => {
      this.roomListeners.delete(listener);
    };
  }

  /** Check whether `id` is currently tracked in the budget. */
  has(id: string): boolean {
    return this.entries.has(id);
  }

  /**
   * Make room by evicting oldest unpinned entries and reserve `bytes` for `id`.
   * Returns `false` (without evicting anything) if even evicting all unpinned entries cannot fit
   * `bytes` (for example, everything currently held is on screen or actively transferring/decoding).
   */
  tryReserve(id: string, bytes: number, options: ImageBudgetReservation): boolean {
    const size = Math.max(0, bytes);
    if (size > this.limit) return false;

    const existing = this.entries.get(id);
    const currentWithoutSelf = this.total - (existing?.bytes ?? 0);
    const shortage = currentWithoutSelf + size - this.limit;

    if (shortage > 0) {
      let evictable = 0;
      const victims: BudgetEntry[] = [];
      for (const entry of this.entries.values()) {
        if (entry.id === id || entry.pinned) continue;
        victims.push(entry);
        evictable += entry.bytes;
        if (evictable >= shortage) break;
      }
      if (evictable < shortage) {
        return false;
      }
      for (const victim of victims) {
        this.evictEntry(victim);
      }
    }

    this.putEntry(id, size, options);
    return true;
  }

  /**
   * Reserve `bytes` for a newly staged/ready user entry (`SentImages`), evicting oldest unpinned
   * entries first and, if still needed, evicting oldest entries that supply `onEvict`.
   * Returns `false` only if `bytes > limit` or pinned non-evictable transfers/decodes fill the pool.
   */
  reserveEvicting(id: string, bytes: number, options: ImageBudgetReservation): boolean {
    if (this.tryReserve(id, bytes, options)) return true;
    const size = Math.max(0, bytes);
    if (size > this.limit) return false;

    const existing = this.entries.get(id);
    const currentWithoutSelf = this.total - (existing?.bytes ?? 0);
    const shortage = currentWithoutSelf + size - this.limit;
    if (shortage > 0) {
      // First evict all unpinned entries, then oldest evictable pinned entries (e.g. older previews).
      const victims: BudgetEntry[] = [];
      let evictable = 0;
      for (const pass of [false, true]) {
        for (const entry of this.entries.values()) {
          if (entry.id === id || entry.pinned !== pass || !entry.onEvict) continue;
          victims.push(entry);
          evictable += entry.bytes;
          if (evictable >= shortage) break;
        }
        if (evictable >= shortage) break;
      }
      if (evictable < shortage) return false;
      for (const victim of victims) {
        this.evictEntry(victim);
      }
    }

    this.putEntry(id, size, options);
    return true;
  }

  /** Update pinned state (for example when a tile scrolls off screen) and wake waiters if unpinned. */
  setPinned(id: string, pinned: boolean): void {
    const entry = this.entries.get(id);
    if (!entry || entry.pinned === pinned) return;
    entry.pinned = pinned;
    if (!pinned) this.notifyRoomChanged();
  }

  /** Mark `id` as most recently used. */
  touch(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.entries.set(id, entry);
  }

  /** Release `id` and wake waiting transfers. */
  release(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.total -= entry.bytes;
    this.notifyRoomChanged();
  }

  /** Clear all reservations (used on sign-out/teardown). */
  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.total = 0;
    this.notifyRoomChanged();
  }

  private putEntry(id: string, bytes: number, options: ImageBudgetReservation): void {
    const existing = this.entries.get(id);
    if (existing) {
      this.total -= existing.bytes;
      this.entries.delete(id);
    }
    const next: BudgetEntry = {
      id,
      bytes,
      kind: options.kind,
      pinned: options.pinned,
      onEvict: options.onEvict,
    };
    this.entries.set(id, next);
    this.total += bytes;
    if (existing && bytes < existing.bytes) {
      this.notifyRoomChanged();
    }
  }

  private evictEntry(victim: BudgetEntry): void {
    if (this.entries.get(victim.id) !== victim) return;
    this.entries.delete(victim.id);
    this.total -= victim.bytes;
    victim.onEvict?.();
  }

  private notifyRoomChanged(): void {
    if (this.notifying || this.roomListeners.size === 0) return;
    this.notifying = true;
    try {
      for (const listener of [...this.roomListeners]) {
        listener();
      }
    } finally {
      this.notifying = false;
    }
  }
}
