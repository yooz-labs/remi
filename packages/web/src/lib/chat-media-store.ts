/**
 * In-memory store for chat history images (ADR 0054).
 *
 * Shares one 64 MB `ImageMemoryBudget` with `SentImages` and running `ChatMediaClient` transfers
 * (counting shown history previews by encoded file size + decoded RGBA pixels, sent previews,
 * in-flight transfer buffers, and files currently being pixel-verified). Separates structural
 * session updates from per-ref phase/URL notifications so `MessageList` never re-renders while a
 * single image loads, decodes, completes, or fails. Never writes to storage or logs. No React imports.
 */
import type { ConnectionId } from '@/types';
import type { ChatMediaItem, ChatMediaRefusalCode, ChatMediaType } from '@remi/shared';
import type {
  ChatMediaBatchUpdate,
  ChatMediaClient,
  ChatMediaFetchStatus,
  ChatMediaFetched,
} from './chat-media-client';
import {
  ImageMemoryBudget,
  KEPT_BYTES,
  decodedPreviewBytes,
} from './image-memory-budget';

const DEFAULT_LEAVE_GRACE_MS = 300;

export type ChatMediaPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'gone'
  | 'unsupported'
  | 'too_large'
  | 'failed';

export interface ChatMediaView {
  readonly ref: string;
  readonly item: ChatMediaItem;
  readonly phase: ChatMediaPhase;
  readonly url: string | null;
  /** Accepted dimensions once ready; announced dimensions (or 0) before. */
  readonly width: number;
  readonly height: number;
  /** Accepted type once ready; announced type before. */
  readonly mediaType: ChatMediaType;
  /** `performance.now()` when loading started, so UI delays the spinner by 400 ms. */
  readonly loadingSince: number | null;
  /**
   * True for items from a transcript load/list or after a subsequent complete load has landed.
   * False for live items whose `afterEntryUuid` has not appeared yet before the next complete load.
   */
  readonly anchorSettled?: boolean;
}

export interface SessionChatMedia {
  readonly sessionId: string;
  readonly items: readonly ChatMediaView[];
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly moreError: boolean;
}

export interface ChatMediaStoreOptions {
  readonly maxBytes?: number;
  readonly budget?: ImageMemoryBudget;
  readonly leaveGraceMs?: number;
  /** Optional custom pixel-decode check (defaults to createImageBitmap + close). */
  readonly verifyPixels?: (blob: Blob) => Promise<boolean>;
  /** Fallback when a transcript load was refused before any item arrived and the user clicks retry. */
  readonly onRetryLoad?: (connectionId: ConnectionId, sessionId: string) => boolean;
}

interface Entry {
  item: ChatMediaItem;
  phase: ChatMediaPhase;
  url: string | null;
  width: number;
  height: number;
  mediaType: ChatMediaType;
  loadingSince: number | null;
  anchorSettled: boolean;
  hidden: boolean;
  /** Generation token incremented on revoke/reset to invalidate in-flight async decodes. */
  decodeToken: number;
  /** Cached immutable snapshot for `useSyncExternalStore`. */
  view: ChatMediaView;
}

interface LiveBatch {
  readonly baseLength: number;
  refs: string[];
}

interface SessionState {
  readonly sessionId: string;
  connectionId: ConnectionId;
  /** Refs in history order (oldest first, newest last). */
  order: string[];
  readonly entries: Map<string, Entry>;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: boolean;
  /** Ref before which `loadOlder` asks when a live burst skipped older items mid-session. */
  olderBefore: string | null;
  /** Active `list` request's `before` anchor so pages insert in history order before it. */
  activeListBefore: string | null;
  /** Open load/list batches keyed by requestId. */
  readonly batches: Map<string, { readonly kind: 'load' | 'list'; refs: string[] }>;
  /** Open multi-frame live batch (newest frame first -> assembled in history order). */
  liveBatch: LiveBatch | null;
  /** Refs currently on or near screen. */
  readonly visible: Set<string>;
  /** Pending timers to unrequest refs that left the viewport. */
  readonly leaveTimers: Map<string, ReturnType<typeof setTimeout>>;
}

function entryKey(sessionId: string, ref: string): string {
  return `${sessionId}\0${ref}`;
}

function budgetKey(sessionId: string, ref: string): string {
  return `history:${sessionId}\0${ref}`;
}

function buildView(ref: string, entry: Omit<Entry, 'view'>): ChatMediaView {
  return {
    ref,
    item: entry.item,
    phase: entry.phase,
    url: entry.url,
    width: entry.width,
    height: entry.height,
    mediaType: entry.mediaType,
    loadingSince: entry.loadingSince,
    anchorSettled: entry.anchorSettled,
  };
}

async function defaultVerifyPixels(blob: Blob): Promise<boolean> {
  if (typeof createImageBitmap !== 'function') return true;
  try {
    const bitmap = await createImageBitmap(blob);
    bitmap.close();
    return true;
  } catch {
    return false;
  }
}

export class ChatMediaStore {
  readonly budget: ImageMemoryBudget;
  private _eager = true;
  private readonly changed: () => void;
  private readonly leaveGraceMs: number;
  private readonly verifyPixels: (blob: Blob) => Promise<boolean>;
  private readonly onRetryLoad?: (connectionId: ConnectionId, sessionId: string) => boolean;
  private readonly clients = new Map<ConnectionId, ChatMediaClient>();
  private readonly sessions = new Map<string, SessionState>();
  /** Live object URLs owned by this store, keyed by `entryKey`. */
  private readonly urls = new Map<string, string>();
  /** Per-ref subscribers for fine-grained tile/dialog updates without re-rendering MessageList. */
  private readonly itemListeners = new Map<string, Set<() => void>>();

  constructor(changed: () => void, options: ChatMediaStoreOptions = {}) {
    this.changed = changed;
    this.budget = options.budget ?? new ImageMemoryBudget(options.maxBytes ?? KEPT_BYTES);
    this.leaveGraceMs = options.leaveGraceMs ?? DEFAULT_LEAVE_GRACE_MS;
    this.verifyPixels = options.verifyPixels ?? defaultVerifyPixels;
    this.onRetryLoad = options.onRetryLoad;
  }

  /** Total accounted bytes held across the shared 64 MB budget. */
  get bytesHeld(): number {
    return this.budget.bytesHeld;
  }

  /** Number of live object URLs currently held by this store. */
  get urlCount(): number {
    return this.urls.size;
  }

  /** Number of attached connection clients. */
  get clientCount(): number {
    return this.clients.size;
  }

  /** Whether visible tiles load automatically (Small previews) vs only on tap (One line). */
  get eager(): boolean {
    return this._eager;
  }

  set eager(value: boolean) {
    if (this._eager === value) return;
    this._eager = value;
    if (value) {
      for (const session of this.sessions.values()) {
        this.scheduleVisible(session);
      }
    } else {
      for (const session of this.sessions.values()) {
        const client = this.clients.get(session.connectionId);
        if (!client) continue;
        for (const [ref, entry] of session.entries) {
          if (entry.phase === 'idle') client.unrequestFetch(session.sessionId, ref);
        }
      }
    }
  }

  /** Register a connection's protocol client. */
  attachClient(connectionId: ConnectionId, client: ChatMediaClient): void {
    this.clients.set(connectionId, client);
  }

  /** Unregister a connection's protocol client and drop all its sessions and URLs. */
  detachClient(connectionId: ConnectionId): void {
    this.clients.delete(connectionId);
    this.forgetConnection(connectionId);
  }

  /** Unregister every connection's client and drop all sessions, URLs, and timers. */
  detachAll(): void {
    this.clients.clear();
    this.clear();
  }

  /** Subscribe to phase/URL updates for one `(sessionId, ref)` without re-rendering MessageList. */
  subscribeItem(sessionId: string, ref: string, listener: () => void): () => void {
    const key = entryKey(sessionId, ref);
    let set = this.itemListeners.get(key);
    if (!set) {
      set = new Set();
      this.itemListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.itemListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.itemListeners.delete(key);
    };
  }

  /** Current immutable `ChatMediaView` for one `(sessionId, ref)`. */
  getItem(sessionId: string, ref: string): ChatMediaView | undefined {
    const entry = this.sessions.get(sessionId)?.entries.get(ref);
    if (!entry || entry.hidden) return undefined;
    return entry.view;
  }

  /** Immutable structural snapshot of all sessions with visible announced chat media. */
  get snapshot(): ReadonlyMap<string, SessionChatMedia> {
    const map = new Map<string, SessionChatMedia>();
    for (const session of this.sessions.values()) {
      const items: ChatMediaView[] = [];
      for (const ref of session.order) {
        const entry = session.entries.get(ref);
        if (!entry || entry.hidden) continue;
        items.push(entry.view);
      }
      if (items.length > 0 || session.hasMore || session.loadingMore) {
        map.set(session.sessionId, {
          sessionId: session.sessionId,
          items,
          hasMore: session.hasMore,
          loadingMore: session.loadingMore,
          moreError: session.moreError,
        });
      }
    }
    return map;
  }

  /** Apply an announced batch frame (`load`, `list`, or `live`) from `ChatMediaClient`. */
  applyItems(connectionId: ConnectionId, sessionId: string, update: ChatMediaBatchUpdate): void {
    const session = this.ensureSession(connectionId, sessionId);
    const frameRefs: string[] = [];
    const settled = update.kind !== 'live';

    for (const item of update.items) {
      frameRefs.push(item.ref);
      const existing = session.entries.get(item.ref);
      if (existing) {
        existing.item = item;
        if (settled) existing.anchorSettled = true;
        existing.view = buildView(item.ref, existing);
      } else {
        const base = {
          item,
          phase: 'idle' as const,
          url: null,
          width: item.width ?? 0,
          height: item.height ?? 0,
          mediaType: item.mediaType,
          loadingSince: null,
          anchorSettled: settled,
          hidden: false,
          decodeToken: 0,
        };
        session.entries.set(item.ref, { ...base, view: buildView(item.ref, base) });
      }
    }

    if (update.kind === 'live') {
      // Live batches also arrive newest frame first, with items in history order inside each frame.
      if (!session.liveBatch) {
        session.liveBatch = { baseLength: session.order.length, refs: [] };
      }
      const prefix = session.order.slice(0, session.liveBatch.baseLength);
      const seen = new Set([...prefix, ...session.liveBatch.refs]);
      const fresh = frameRefs.filter((ref) => !seen.has(ref));
      session.liveBatch.refs = [...fresh, ...session.liveBatch.refs];
      session.order = [...prefix, ...session.liveBatch.refs];

      if (update.final) {
        if (update.more) {
          session.hasMore = true;
          if (session.liveBatch.baseLength > 0 && session.liveBatch.refs[0]) {
            session.olderBefore = session.liveBatch.refs[0];
          }
        }
        session.liveBatch = null;
      }
    } else {
      const batchId = update.requestId ?? '__anon__';
      let batch = session.batches.get(batchId);
      if (!batch) {
        batch = { kind: update.kind, refs: [] };
        session.batches.set(batchId, batch);
      }
      batch.refs = [...frameRefs, ...batch.refs];

      if (update.kind === 'list') {
        const anchorRef = session.activeListBefore;
        const insertAt = anchorRef ? session.order.indexOf(anchorRef) : 0;
        this.insertUniqueAt(session, frameRefs, insertAt >= 0 ? insertAt : 0);
      } else {
        this.insertUniqueAt(session, frameRefs, 0);
      }

      if (update.final) {
        session.batches.delete(batchId);
        if (update.kind === 'list') {
          session.loadingMore = false;
          session.moreError = false;
          session.activeListBefore = null;
          if (!update.more) session.olderBefore = null;
          session.hasMore = update.more;
        } else {
          session.hasMore = update.more;
          session.moreError = false;
        }
      }
    }

    this.scheduleVisible(session);
    this.changed();
  }

  /** End an open transcript load batch after a refusal; "Show older images" asks again. */
  applyLoadRefused(
    connectionId: ConnectionId,
    sessionId: string,
    requestId: string,
    code: ChatMediaRefusalCode,
  ): void {
    const session = this.ensureSession(connectionId, sessionId);
    session.batches.delete(requestId);
    session.loadingMore = false;
    session.hasMore = code !== 'gone';
    session.moreError = code !== 'gone';
    this.changed();
  }

  /** Mark pending live anchors as settled once a subsequent complete transcript load finishes. */
  noteTranscriptLoadComplete(connectionId: ConnectionId, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    let dirty = false;
    for (const [ref, entry] of session.entries) {
      if (!entry.anchorSettled) {
        entry.anchorSettled = true;
        entry.view = buildView(ref, entry);
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  /** Update list-older loading / error state from `ChatMediaClient`. */
  applyListState(
    connectionId: ConnectionId,
    sessionId: string,
    state: { readonly loading: boolean; readonly error?: boolean; readonly gone?: boolean },
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    session.loadingMore = state.loading;
    session.moreError = state.error === true;
    if (!state.loading) session.activeListBefore = null;
    if (state.gone) {
      session.hasMore = false;
      session.olderBefore = null;
    }
    this.changed();
  }

  /** Update one item's fetch status from `ChatMediaClient` (notifies only that item, not MessageList). */
  applyFetchStatus(
    connectionId: ConnectionId,
    sessionId: string,
    ref: string,
    status: ChatMediaFetchStatus,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    const entry = session.entries.get(ref);
    if (!entry) return;
    if (status === 'loading') {
      if (entry.phase === 'ready') return;
      entry.phase = 'loading';
      entry.loadingSince ??= performance.now();
    } else if (status === 'idle') {
      if (entry.phase === 'ready') return;
      entry.phase = 'idle';
      entry.loadingSince = null;
    } else {
      // gone, unsupported, too_large, failed
      this.revokeEntry(sessionId, ref, entry);
      entry.phase = status;
      entry.loadingSince = null;
    }
    entry.view = buildView(ref, entry);
    this.notifyItem(sessionId, ref);
  }

  /** Receive verified image bytes, keep them counted in the shared 64 MB budget during decode, and store URL. */
  async applyFetched(
    connectionId: ConnectionId,
    sessionId: string,
    fetched: ChatMediaFetched,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    const entry = session.entries.get(fetched.ref);
    if (!entry || entry.hidden) return;
    const token = ++entry.decodeToken;
    const bKey = budgetKey(sessionId, fetched.ref);

    // Claim the transfer reservation synchronously before any await so no gap opens for another transfer.
    fetched.claimReservation();
    if (fetched.reservationId && fetched.reservationId !== bKey) {
      this.budget.release(fetched.reservationId);
    }

    if (fetched.byteLength > this.budget.limit) {
      this.revokeEntry(sessionId, fetched.ref, entry);
      entry.phase = 'too_large';
      entry.loadingSince = null;
      entry.view = buildView(fetched.ref, entry);
      this.notifyItem(sessionId, fetched.ref);
      return;
    }

    const previewBytes = decodedPreviewBytes(
      fetched.byteLength,
      fetched.width,
      fetched.height,
      this.budget.limit,
    );
    const decodeReserve = Math.max(fetched.byteLength, previewBytes);
    this.revokeEntry(sessionId, fetched.ref, entry);

    if (!this.budget.tryReserve(bKey, decodeReserve, { kind: 'decoding', pinned: true })) {
      // Everything currently held is pinned on screen -> wait until room frees up.
      entry.phase = 'idle';
      entry.loadingSince = null;
      entry.view = buildView(fetched.ref, entry);
      this.notifyItem(sessionId, fetched.ref);
      if (session.visible.has(fetched.ref) && this._eager) {
        this.requestIfIdle(session, fetched.ref, false, decodeReserve);
      }
      return;
    }

    const file = new File([fetched.bytes], 'image', { type: fetched.mediaType });
    const decodable = await this.verifyPixels(file);

    // Re-check lifecycle after async decode: session/connection/entry may have changed or reset.
    const currentSession = this.sessions.get(sessionId);
    if (!currentSession || currentSession.connectionId !== connectionId) {
      this.budget.release(bKey);
      return;
    }
    const currentEntry = currentSession.entries.get(fetched.ref);
    if (
      !currentEntry ||
      currentEntry !== entry ||
      currentEntry.decodeToken !== token ||
      currentEntry.hidden
    ) {
      this.budget.release(bKey);
      return;
    }

    if (!decodable) {
      this.budget.release(bKey);
      this.revokeEntry(sessionId, fetched.ref, currentEntry);
      currentEntry.phase = 'unsupported';
      currentEntry.loadingSince = null;
      currentEntry.view = buildView(fetched.ref, currentEntry);
      this.notifyItem(sessionId, fetched.ref);
      return;
    }

    const url = URL.createObjectURL(file);
    const finalBytes = decodedPreviewBytes(
      file.size,
      fetched.width,
      fetched.height,
      this.budget.limit,
    );
    const pinned = currentSession.visible.has(fetched.ref);
    const reserved = this.budget.tryReserve(bKey, finalBytes, {
      kind: 'preview',
      pinned,
      onEvict: () => this.evictFromBudget(sessionId, fetched.ref, url),
    });
    if (!reserved) {
      URL.revokeObjectURL(url);
      this.budget.release(bKey);
      currentEntry.phase = 'idle';
      currentEntry.loadingSince = null;
      currentEntry.view = buildView(fetched.ref, currentEntry);
      this.notifyItem(sessionId, fetched.ref);
      return;
    }

    this.urls.set(entryKey(sessionId, fetched.ref), url);
    currentEntry.phase = 'ready';
    currentEntry.url = url;
    currentEntry.width = fetched.width;
    currentEntry.height = fetched.height;
    currentEntry.mediaType = fetched.mediaType;
    currentEntry.loadingSince = null;
    currentEntry.view = buildView(fetched.ref, currentEntry);
    this.notifyItem(sessionId, fetched.ref);
  }

  /** Update whether `ref` is on or near screen. */
  setVisible(sessionId: string, ref: string, visible: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const entry = session.entries.get(ref);
    if (entry?.hidden) return;
    const existingTimer = session.leaveTimers.get(ref);
    if (visible) {
      if (existingTimer) {
        clearTimeout(existingTimer);
        session.leaveTimers.delete(ref);
      }
      session.visible.add(ref);
      const bKey = budgetKey(sessionId, ref);
      this.budget.setPinned(bKey, true);
      this.budget.touch(bKey);
      if (this._eager) this.requestIfIdle(session, ref, false);
    } else {
      if (!session.visible.has(ref) || existingTimer) return;
      const timer = setTimeout(() => {
        session.leaveTimers.delete(ref);
        session.visible.delete(ref);
        this.budget.setPinned(budgetKey(sessionId, ref), false);
        const client = this.clients.get(session.connectionId);
        client?.unrequestFetch(sessionId, ref);
      }, this.leaveGraceMs);
      session.leaveTimers.set(ref, timer);
    }
  }

  /**
   * Explicit user action to load one image (opening a tile/One line, moving in dialog, or Try again).
   * A failed image waits for `retry: true` ("Try again") and never auto-retries on open/render.
   */
  loadNow(sessionId: string, ref: string, options: { readonly retry?: boolean } = {}): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const entry = session.entries.get(ref);
    if (!entry || entry.hidden) return;
    if (entry.phase === 'gone' || entry.phase === 'unsupported' || entry.phase === 'too_large') {
      return;
    }
    if (entry.phase === 'ready') {
      this.budget.touch(budgetKey(sessionId, ref));
      return;
    }
    if (entry.phase === 'failed' && !options.retry) {
      return;
    }
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    const estimatedBytes = this.estimatedBytesFor(entry);
    client.requestFetch(sessionId, ref, {
      priority: true,
      order: order >= 0 ? order : 0,
      estimatedBytes,
    });
  }

  /** Ask for one page of older images before the oldest currently announced item (or retry refused load). */
  loadOlder(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.hasMore || session.loadingMore) return false;
    const before = session.olderBefore ?? session.order.find((r) => !session.entries.get(r)?.hidden);
    if (!before) {
      if (this.onRetryLoad) {
        const started = this.onRetryLoad(session.connectionId, sessionId);
        if (started) {
          session.loadingMore = true;
          session.moreError = false;
          this.changed();
        }
        return started;
      }
      return false;
    }
    const client = this.clients.get(session.connectionId);
    if (!client) return false;
    session.activeListBefore = before;
    const started = client.requestList(sessionId, before);
    if (!started) session.activeListBefore = null;
    return started;
  }

  /** Called when a session becomes capable and bound (e.g., after reconnect). */
  sessionReady(connectionId: ConnectionId, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    if (this._eager) this.scheduleVisible(session);
  }

  /** Re-enter a previously left session so live updates and fetches can resume. */
  enterSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clients.get(session.connectionId)?.enterSession(sessionId);
  }

  /**
   * User cleared messages from the chat view: hide currently known images for the cleared rows,
   * revoke their previews, and cancel unstarted fetches while keeping the session open for new ones.
   */
  clearShownItems(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const client = this.clients.get(session.connectionId);
    let dirty = session.hasMore || session.moreError;
    for (const [ref, entry] of session.entries) {
      if (entry.hidden) continue;
      entry.hidden = true;
      entry.decodeToken++;
      client?.unrequestFetch(sessionId, ref);
      this.revokeEntry(sessionId, ref, entry);
      entry.phase = 'idle';
      entry.loadingSince = null;
      entry.view = buildView(ref, entry);
      dirty = true;
    }
    this.clearLeaveTimers(session);
    session.visible.clear();
    session.hasMore = false;
    session.moreError = false;
    session.olderBefore = null;
    if (dirty) this.changed();
  }

  /**
   * User left the session (switched away or went back): cancel active transfers, close open
   * requests, revoke previews and reset ready/loading items to idle while keeping announced refs.
   */
  leaveSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clients.get(session.connectionId)?.cancelSession(sessionId);
    this.clearLeaveTimers(session);
    session.visible.clear();
    session.batches.clear();
    session.liveBatch = null;
    session.activeListBefore = null;
    let dirty = false;
    for (const [ref, entry] of session.entries) {
      if (entry.url || entry.phase === 'loading' || entry.phase === 'ready') {
        entry.decodeToken++;
        this.revokeEntry(sessionId, ref, entry);
        entry.phase = 'idle';
        entry.loadingSince = null;
        entry.view = buildView(ref, entry);
        this.notifyItem(sessionId, ref);
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  /** Session rotated, ended, or removed: cancel transfers and drop everything for it. */
  forgetSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clients.get(session.connectionId)?.forgetSession(sessionId);
    this.dropSession(session);
    this.changed();
  }

  /** Handle a session reset notification from `ChatMediaClient` (rotation or end). */
  handleSessionReset(connectionId: ConnectionId, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    this.dropSession(session);
    this.changed();
  }

  /**
   * Connection dropped or reconnecting: revoke previews and reset non-final items to idle,
   * keeping announced items and visible set so open tiles ask again after reconnect.
   */
  disconnectConnection(connectionId: ConnectionId): void {
    let dirty = false;
    for (const session of this.sessions.values()) {
      if (session.connectionId !== connectionId) continue;
      session.loadingMore = false;
      session.batches.clear();
      session.liveBatch = null;
      session.activeListBefore = null;
      for (const [ref, entry] of session.entries) {
        entry.decodeToken++;
        if (entry.url) {
          this.revokeEntry(session.sessionId, ref, entry);
          dirty = true;
        }
        if (entry.phase === 'ready' || entry.phase === 'loading' || entry.phase === 'failed') {
          entry.phase = 'idle';
          entry.loadingSince = null;
          entry.view = buildView(ref, entry);
          this.notifyItem(session.sessionId, ref);
          dirty = true;
        }
      }
    }
    if (dirty) this.changed();
  }

  /** Machine removed: drop all sessions and revoke all URLs for that connection. */
  forgetConnection(connectionId: ConnectionId): void {
    let dirty = false;
    for (const session of [...this.sessions.values()]) {
      if (session.connectionId !== connectionId) continue;
      this.dropSession(session);
      dirty = true;
    }
    if (dirty) this.changed();
  }

  /** Sign-out or unmount: revoke every URL, cancel every timer, drop everything. */
  clear(): void {
    const hadAny = this.sessions.size > 0 || this.urls.size > 0;
    for (const session of [...this.sessions.values()]) {
      this.dropSession(session);
    }
    for (const url of this.urls.values()) {
      URL.revokeObjectURL(url);
    }
    this.urls.clear();
    if (hadAny) this.changed();
  }

  // --- Internal helpers -------------------------------------------------------------------------

  private ensureSession(connectionId: ConnectionId, sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (session && session.connectionId !== connectionId) {
      this.dropSession(session);
      session = undefined;
    }
    if (!session) {
      session = {
        sessionId,
        connectionId,
        order: [],
        entries: new Map(),
        hasMore: false,
        loadingMore: false,
        moreError: false,
        olderBefore: null,
        activeListBefore: null,
        batches: new Map(),
        liveBatch: null,
        visible: new Set(),
        leaveTimers: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private dropSession(session: SessionState): void {
    this.clearLeaveTimers(session);
    for (const [ref, entry] of session.entries) {
      entry.decodeToken++;
      this.revokeEntry(session.sessionId, ref, entry);
      this.itemListeners.delete(entryKey(session.sessionId, ref));
    }
    session.entries.clear();
    session.order = [];
    session.batches.clear();
    session.liveBatch = null;
    session.visible.clear();
    this.sessions.delete(session.sessionId);
  }

  private clearLeaveTimers(session: SessionState): void {
    for (const timer of session.leaveTimers.values()) clearTimeout(timer);
    session.leaveTimers.clear();
  }

  private insertUniqueAt(session: SessionState, refs: readonly string[], index: number): void {
    if (refs.length === 0) return;
    const existing = new Set(session.order);
    const fresh: string[] = [];
    for (const ref of refs) {
      if (existing.has(ref)) continue;
      existing.add(ref);
      fresh.push(ref);
    }
    if (fresh.length > 0) {
      session.order.splice(index, 0, ...fresh);
    }
  }

  private estimatedBytesFor(entry: Entry): number {
    return Math.max(
      entry.item.byteLength,
      decodedPreviewBytes(
        entry.item.byteLength,
        entry.item.width ?? 0,
        entry.item.height ?? 0,
        this.budget.limit,
      ),
    );
  }

  private scheduleVisible(session: SessionState): void {
    if (!this._eager) return;
    for (const ref of session.visible) {
      this.requestIfIdle(session, ref, false);
    }
  }

  private requestIfIdle(
    session: SessionState,
    ref: string,
    priority: boolean,
    overrideBytes?: number,
  ): void {
    const entry = session.entries.get(ref);
    if (!entry || entry.hidden || entry.phase !== 'idle') return;
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    client.requestFetch(session.sessionId, ref, {
      priority,
      order: order >= 0 ? order : 0,
      estimatedBytes: overrideBytes ?? this.estimatedBytesFor(entry),
    });
  }

  private evictFromBudget(sessionId: string, ref: string, expectedUrl: string): void {
    const key = entryKey(sessionId, ref);
    if (this.urls.get(key) === expectedUrl) {
      this.urls.delete(key);
    }
    URL.revokeObjectURL(expectedUrl);
    const session = this.sessions.get(sessionId);
    const entry = session?.entries.get(ref);
    if (entry && entry.url === expectedUrl) {
      entry.url = null;
      entry.phase = 'idle';
      entry.loadingSince = null;
      entry.view = buildView(ref, entry);
      this.notifyItem(sessionId, ref);
    }
  }

  private revokeEntry(sessionId: string, ref: string, entry: Entry): void {
    const key = entryKey(sessionId, ref);
    const storedUrl = this.urls.get(key);
    if (storedUrl) {
      this.urls.delete(key);
      URL.revokeObjectURL(storedUrl);
    } else if (entry.url) {
      URL.revokeObjectURL(entry.url);
    }
    entry.url = null;
    this.budget.release(budgetKey(sessionId, ref));
  }

  private notifyItem(sessionId: string, ref: string): void {
    const listeners = this.itemListeners.get(entryKey(sessionId, ref));
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }
}
