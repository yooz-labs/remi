/**
 * In-memory store for chat history images (ADR 0054).
 *
 * Memory model (honest sum):
 * - Finished history image files: at most 64 MB here. When a newly verified image pushes the total
 *   above 64 MB, least recently seen images that are neither on screen nor open in the dialog are
 *   dropped (URL revoked, reset to idle so they fetch again when seen again). If every held image
 *   is on screen or open in the dialog, all stay and the screen bounds it.
 * - The person's own staged/sent previews keep their own separate 64 MB limit in `SentImages`;
 *   neither pool evicts the other.
 * - Running transfers never wait for memory; concurrency bounds what is in flight (at most one
 *   transfer on a relay channel, two direct, up to 10 MiB each).
 * - Browser decode scratch buffers and display/compositor surfaces are not counted.
 *
 * Separates structural session updates from per-ref phase/URL notifications so `MessageList` never
 * re-renders while a single image loads, decodes, completes, or fails. Never writes to storage or
 * logs. No React imports.
 */
import type { ConnectionId } from '@/types';
import type { ChatMediaItem, ChatMediaRefusalCode, ChatMediaType } from '@remi/shared';
import type {
  ChatMediaBatchUpdate,
  ChatMediaClient,
  ChatMediaFetchStatus,
  ChatMediaFetched,
} from './chat-media-client';

export const HISTORY_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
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
  /** True only after a matching transcript load and its final media frame have both completed. */
  readonly anchorSettled?: boolean;
}

export interface SessionChatMedia {
  readonly sessionId: string;
  readonly items: readonly ChatMediaView[];
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly moreError: boolean;
  /** True after Clear Messages until the next complete load or a new conversation. */
  readonly requireVisibleEntry?: boolean;
}

export interface ChatMediaStoreOptions {
  readonly maxBytes?: number;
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
  /** Generation token incremented on revoke/reset so an old decode finishing changes nothing. */
  decodeToken: number;
  /** Cached immutable snapshot for `useSyncExternalStore`. */
  view: ChatMediaView;
}

interface CachedPreview {
  readonly sessionId: string;
  readonly ref: string;
  readonly url: string;
  readonly bytes: number;
}

interface ActiveListState {
  /** Insertion anchor in `session.order`; moves left as older frames of this page arrive. */
  before: string;
  /** True when paging a mid-history gap created by a live burst with `more: true`. */
  readonly isGap: boolean;
  /** Count of newly added refs across all frames of this page. */
  added: number;
  /** Oldest newly added ref in this page (next cursor when `isGap && more`). */
  oldestAdded: string | null;
}

interface SessionState {
  readonly sessionId: string;
  connectionId: ConnectionId;
  /** Refs in history order (oldest first, newest last). */
  order: string[];
  readonly entries: Map<string, Entry>;
  /** There are older images than the first one in `order`. A gap in the middle is `olderBefore`. */
  hasMore: boolean;
  loadingMore: boolean;
  moreError: boolean;
  /** Ref before which `loadOlder` asks when a live burst left a mid-history gap. */
  olderBefore: string | null;
  /** State of the currently open `chat_media_list_request`, kept until its final frame. */
  activeList: ActiveListState | null;
  /** Open multi-frame live batch (newest frame first -> assembled in history order). */
  liveBatch: { readonly baseLength: number; refs: string[] } | null;
  /** Whether a transcript load and its final media frame have both completed. */
  loadSettled: boolean;
  transcriptDoneLoadId: string | null;
  mediaFinalLoadId: string | null;
  /** True after Clear Messages until the next complete load or a new conversation. */
  requireVisibleEntry: boolean;
  /** Refs currently on or near screen. */
  readonly visible: Set<string>;
  /** Ref currently open in the full-screen dialog (counts as on screen). */
  openRef: string | null;
  /** Incremented on connection drop so the open dialog image auto-fetches once per connection. */
  connectionEpoch: number;
  openAutoFetchedEpoch: number;
  /** Pending timers to unrequest refs that left the viewport. */
  readonly leaveTimers: Map<string, ReturnType<typeof setTimeout>>;
}

function entryKey(sessionId: string, ref: string): string {
  return `${sessionId}\0${ref}`;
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
  private _eager = true;
  private readonly maxBytes: number;
  private readonly changed: () => void;
  private readonly leaveGraceMs: number;
  private readonly verifyPixels: (blob: Blob) => Promise<boolean>;
  private readonly onRetryLoad?: (connectionId: ConnectionId, sessionId: string) => boolean;
  private readonly clients = new Map<ConnectionId, ChatMediaClient>();
  private readonly sessions = new Map<string, SessionState>();
  /** Finished history image files in LRU order (oldest first, newest last). */
  private readonly cached = new Map<string, CachedPreview>();
  private _bytesHeld = 0;
  /** Per-ref subscribers for fine-grained tile/dialog updates without re-rendering MessageList. */
  private readonly itemListeners = new Map<string, Set<() => void>>();

  constructor(changed: () => void, options: ChatMediaStoreOptions = {}) {
    this.changed = changed;
    this.maxBytes = options.maxBytes ?? HISTORY_IMAGE_MAX_BYTES;
    this.leaveGraceMs = options.leaveGraceMs ?? DEFAULT_LEAVE_GRACE_MS;
    this.verifyPixels = options.verifyPixels ?? defaultVerifyPixels;
    this.onRetryLoad = options.onRetryLoad;
  }

  /** Total bytes of finished history image files currently held in memory. */
  get bytesHeld(): number {
    return this._bytesHeld;
  }

  /** Number of live object URLs currently held by this store. */
  get urlCount(): number {
    return this.cached.size;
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
          if (entry.phase === 'idle' && session.openRef !== ref) {
            client.unrequestFetch(session.sessionId, ref);
          }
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
    return this.sessions.get(sessionId)?.entries.get(ref)?.view;
  }

  /** Immutable structural snapshot of all sessions with announced chat media. */
  get snapshot(): ReadonlyMap<string, SessionChatMedia> {
    const map = new Map<string, SessionChatMedia>();
    for (const session of this.sessions.values()) {
      const items: ChatMediaView[] = [];
      for (const ref of session.order) {
        const entry = session.entries.get(ref);
        if (entry) items.push(entry.view);
      }
      const hasMore = session.hasMore || session.olderBefore !== null;
      if (items.length > 0 || hasMore || session.loadingMore) {
        map.set(session.sessionId, {
          sessionId: session.sessionId,
          items,
          hasMore,
          loadingMore: session.loadingMore,
          moreError: session.moreError,
          ...(session.requireVisibleEntry ? { requireVisibleEntry: true } : {}),
        });
      }
    }
    return map;
  }

  /** Apply an announced batch frame (`load`, `list`, or `live`) from `ChatMediaClient`. */
  applyItems(connectionId: ConnectionId, sessionId: string, update: ChatMediaBatchUpdate): void {
    const session = this.ensureSession(connectionId, sessionId);
    const frameRefs: string[] = [];

    for (const item of update.items) {
      frameRefs.push(item.ref);
      const existing = session.entries.get(item.ref);
      if (existing) {
        existing.item = item;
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
          anchorSettled: false,
          decodeToken: 0,
        };
        session.entries.set(item.ref, { ...base, view: buildView(item.ref, base) });
      }
    }

    if (update.kind === 'live') {
      // Live batches arrive newest frame first, with items in history order inside each frame.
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
          if (session.liveBatch.baseLength > 0 && session.liveBatch.refs[0]) {
            session.olderBefore = session.liveBatch.refs[0];
          } else {
            session.hasMore = true;
          }
        }
        session.liveBatch = null;
      }
    } else if (update.kind === 'list') {
      const list = session.activeList;
      const insertAt = list ? session.order.indexOf(list.before) : 0;
      const added = this.insertUniqueAt(session, frameRefs, insertAt >= 0 ? insertAt : 0);
      if (list && added.length > 0 && added[0]) {
        list.added += added.length;
        list.before = added[0];
        list.oldestAdded = added[0];
      }
      if (update.final) {
        session.activeList = null;
        session.loadingMore = false;
        session.moreError = false;
        // A page that brings nothing new reached what is already here, or the beginning.
        const goesOn = update.more && list?.added !== 0;
        if (list?.isGap) session.olderBefore = goesOn ? list.oldestAdded : null;
        else session.hasMore = goesOn;
        if (session.loadSettled) {
          this.settleAllEntries(session);
        }
      }
    } else {
      // kind === 'load'
      this.insertUniqueAt(session, frameRefs, 0);
      if (update.final) {
        session.hasMore = update.more;
        session.moreError = false;
        session.mediaFinalLoadId = update.requestId;
        if (update.requestId !== null && session.transcriptDoneLoadId === update.requestId) {
          this.finishLoad(session);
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
    _requestId: string,
    code: ChatMediaRefusalCode,
  ): void {
    const session = this.ensureSession(connectionId, sessionId);
    session.loadingMore = false;
    session.hasMore = code !== 'gone';
    session.moreError = code !== 'gone';
    this.changed();
  }

  /** Record `transcript_load_complete`; settles anchors only once the load's final media frame also arrived. */
  noteTranscriptLoadComplete(
    connectionId: ConnectionId,
    sessionId: string,
    requestId?: string,
  ): void {
    const session = this.ensureSession(connectionId, sessionId);
    if (requestId) {
      session.transcriptDoneLoadId = requestId;
      if (session.mediaFinalLoadId === requestId) {
        this.finishLoad(session);
        this.changed();
      }
    } else if (session.mediaFinalLoadId !== null) {
      this.finishLoad(session);
      this.changed();
    }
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
    if (state.gone) {
      if (session.olderBefore === null) session.hasMore = false;
      session.olderBefore = null;
    }
    if (!state.loading) session.activeList = null;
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
      this.revokeEntry(sessionId, ref, entry);
      entry.phase = status;
      entry.loadingSince = null;
    }
    entry.view = buildView(ref, entry);
    this.notifyItem(sessionId, ref);
  }

  /** Receive verified image bytes, decode-check asynchronously, store URL, and trim off-screen LRU over 64 MB. */
  async applyFetched(
    connectionId: ConnectionId,
    sessionId: string,
    fetched: ChatMediaFetched,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    const entry = session.entries.get(fetched.ref);
    if (!entry) return;
    const token = ++entry.decodeToken;

    const file = new File([fetched.bytes], 'image', { type: fetched.mediaType });
    const decodable = await this.verifyPixels(file);

    // An old decode that finishes after disconnect, reset, clear, or a newer decode changes nothing.
    const currentSession = this.sessions.get(sessionId);
    if (!currentSession || currentSession.connectionId !== connectionId) return;
    const currentEntry = currentSession.entries.get(fetched.ref);
    if (currentEntry !== entry || currentEntry.decodeToken !== token) return;

    this.revokeEntry(sessionId, fetched.ref, currentEntry);
    if (!decodable) {
      currentEntry.phase = 'unsupported';
      currentEntry.loadingSince = null;
      currentEntry.view = buildView(fetched.ref, currentEntry);
      this.notifyItem(sessionId, fetched.ref);
      return;
    }

    const url = URL.createObjectURL(file);
    const key = entryKey(sessionId, fetched.ref);
    this.cached.set(key, { sessionId, ref: fetched.ref, url, bytes: file.size });
    this._bytesHeld += file.size;

    currentEntry.phase = 'ready';
    currentEntry.url = url;
    currentEntry.width = fetched.width;
    currentEntry.height = fetched.height;
    currentEntry.mediaType = fetched.mediaType;
    currentEntry.loadingSince = null;
    currentEntry.view = buildView(fetched.ref, currentEntry);
    this.notifyItem(sessionId, fetched.ref);
    this.trim();
  }

  /** Update whether `ref` is on or near screen. */
  setVisible(sessionId: string, ref: string, visible: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const existingTimer = session.leaveTimers.get(ref);
    if (visible) {
      if (existingTimer) {
        clearTimeout(existingTimer);
        session.leaveTimers.delete(ref);
      }
      session.visible.add(ref);
      this.touchCached(sessionId, ref);
      if (this._eager) this.requestIfIdle(session, ref, false);
    } else {
      if (!session.visible.has(ref) || existingTimer) return;
      const timer = setTimeout(() => {
        session.leaveTimers.delete(ref);
        session.visible.delete(ref);
        if (session.openRef !== ref) {
          this.clients.get(session.connectionId)?.unrequestFetch(sessionId, ref);
        }
        this.trim();
      }, this.leaveGraceMs);
      session.leaveTimers.set(ref, timer);
    }
  }

  /**
   * Track which image is open in the full-screen dialog (counts as on screen).
   * If opened on an image that was dropped (`idle`), fetches it immediately; a refusal waits for Try again.
   */
  setDialogOpen(sessionId: string, ref: string | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const prev = session.openRef;
    if (prev === ref) return;
    session.openRef = ref;
    if (prev && !session.visible.has(prev)) {
      this.clients.get(session.connectionId)?.unrequestFetch(sessionId, prev);
    }
    if (ref) {
      session.openAutoFetchedEpoch = 0;
      this.touchCached(sessionId, ref);
      const entry = session.entries.get(ref);
      if (entry?.phase === 'idle') {
        session.openAutoFetchedEpoch = session.connectionEpoch;
        this.requestIfIdle(session, ref, true);
      }
    } else {
      this.trim();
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
    if (!entry) return;
    if (entry.phase === 'gone' || entry.phase === 'unsupported' || entry.phase === 'too_large') {
      return;
    }
    if (entry.phase === 'ready') {
      this.touchCached(sessionId, ref);
      return;
    }
    if (entry.phase === 'failed' && !options.retry) return;
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    if (session.openRef === ref) session.openAutoFetchedEpoch = session.connectionEpoch;
    client.requestFetch(sessionId, ref, { priority: true, order: order >= 0 ? order : 0 });
  }

  /** Ask for one page of older images before the oldest currently announced item (or retry refused load). */
  loadOlder(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.loadingMore) return false;
    if (!session.hasMore && session.olderBefore === null) return false;
    const before = session.olderBefore ?? session.order[0];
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
    const isGap = session.olderBefore !== null;
    session.activeList = { before, isGap, added: 0, oldestAdded: null };
    const started = client.requestList(sessionId, before);
    if (!started) session.activeList = null;
    return started;
  }

  /** Called when a session becomes capable and bound (e.g., after reconnect). */
  sessionReady(connectionId: ConnectionId, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    if (this._eager) this.scheduleVisible(session);
    this.scheduleOpen(session);
  }

  /** Re-enter a previously left session; always reaches protocol clients even with no store entry. */
  enterSession(sessionId: string): void {
    for (const client of this.clients.values()) client.enterSession(sessionId);
  }

  /**
   * User cleared messages from the chat view: cancel active work, revoke previews, and require
   * every shown image's entry to be in the rendered list until the next complete load or rotation.
   */
  clearShownItems(sessionId: string): void {
    for (const client of this.clients.values()) client.cancelSession(sessionId, false);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clearLeaveTimers(session);
    session.visible.clear();
    session.openRef = null;
    session.liveBatch = null;
    session.activeList = null;
    session.hasMore = false;
    session.moreError = false;
    session.loadingMore = false;
    session.olderBefore = null;
    session.loadSettled = false;
    session.transcriptDoneLoadId = null;
    session.mediaFinalLoadId = null;
    session.requireVisibleEntry = true;
    for (const [ref, entry] of session.entries) {
      this.resetToIdle(sessionId, ref, entry, true);
    }
    this.changed();
  }

  /**
   * User left the session: always closes the route on protocol clients (even with no store entry),
   * cancels active transfers, revokes previews, and resets ready/loading items to idle.
   */
  leaveSession(sessionId: string): void {
    for (const client of this.clients.values()) client.cancelSession(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clearLeaveTimers(session);
    session.visible.clear();
    session.openRef = null;
    session.liveBatch = null;
    session.activeList = null;
    let dirty = false;
    for (const [ref, entry] of session.entries) {
      if (entry.url || entry.phase === 'loading' || entry.phase === 'ready') {
        this.resetToIdle(sessionId, ref, entry, false);
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  /** Session rotated, ended, or removed: always reaches protocol clients even with no store entry. */
  forgetSession(sessionId: string): void {
    for (const client of this.clients.values()) client.forgetSession(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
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
   * keeping announced items, visible set, and open dialog ref so they ask again on reconnect.
   */
  disconnectConnection(connectionId: ConnectionId): void {
    let dirty = false;
    for (const session of this.sessions.values()) {
      if (session.connectionId !== connectionId) continue;
      session.connectionEpoch += 1;
      session.loadingMore = false;
      session.liveBatch = null;
      session.activeList = null;
      for (const [ref, entry] of session.entries) {
        entry.decodeToken++;
        if (
          entry.url ||
          entry.phase === 'ready' ||
          entry.phase === 'loading' ||
          entry.phase === 'failed'
        ) {
          this.resetToIdle(session.sessionId, ref, entry, false, true);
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
    const hadAny = this.sessions.size > 0 || this.cached.size > 0;
    for (const session of [...this.sessions.values()]) {
      this.dropSession(session);
    }
    for (const rec of this.cached.values()) {
      URL.revokeObjectURL(rec.url);
    }
    this.cached.clear();
    this._bytesHeld = 0;
    if (hadAny) this.changed();
  }

  // --- Internal helpers -------------------------------------------------------------------------

  private ensureSession(connectionId: ConnectionId, sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    // Tiles that stay mounted while the session moves to another connection report themselves once.
    let visible: ReadonlySet<string> = new Set();
    let openRef: string | null = null;
    if (session && session.connectionId !== connectionId) {
      visible = new Set(session.visible);
      openRef = session.openRef;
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
        activeList: null,
        liveBatch: null,
        loadSettled: false,
        transcriptDoneLoadId: null,
        mediaFinalLoadId: null,
        requireVisibleEntry: false,
        visible: new Set(visible),
        openRef,
        connectionEpoch: 1,
        openAutoFetchedEpoch: 0,
        leaveTimers: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private finishLoad(session: SessionState): void {
    session.loadSettled = true;
    session.requireVisibleEntry = false;
    this.settleAllEntries(session);
  }

  private settleAllEntries(session: SessionState): void {
    for (const [ref, entry] of session.entries) {
      if (!entry.anchorSettled) {
        entry.anchorSettled = true;
        entry.view = buildView(ref, entry);
      }
    }
  }

  private dropSession(session: SessionState): void {
    this.clearLeaveTimers(session);
    for (const [ref, entry] of session.entries) {
      entry.decodeToken++;
      this.revokeEntry(session.sessionId, ref, entry);
    }
    session.entries.clear();
    session.order = [];
    session.liveBatch = null;
    session.activeList = null;
    session.visible.clear();
    session.openRef = null;
    this.sessions.delete(session.sessionId);
  }

  private clearLeaveTimers(session: SessionState): void {
    for (const timer of session.leaveTimers.values()) clearTimeout(timer);
    session.leaveTimers.clear();
  }

  private insertUniqueAt(session: SessionState, refs: readonly string[], index: number): string[] {
    if (refs.length === 0) return [];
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
    return fresh;
  }

  private scheduleVisible(session: SessionState): void {
    if (!this._eager) return;
    for (const ref of session.visible) {
      this.requestIfIdle(session, ref, false);
    }
  }

  private scheduleOpen(session: SessionState): void {
    const ref = session.openRef;
    if (!ref || session.openAutoFetchedEpoch === session.connectionEpoch) return;
    const entry = session.entries.get(ref);
    if (!entry || entry.phase !== 'idle') return;
    session.openAutoFetchedEpoch = session.connectionEpoch;
    this.requestIfIdle(session, ref, true);
  }

  private requestIfIdle(session: SessionState, ref: string, priority: boolean): void {
    const entry = session.entries.get(ref);
    if (!entry || entry.phase !== 'idle') return;
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    client.requestFetch(session.sessionId, ref, { priority, order: order >= 0 ? order : 0 });
  }

  private touchCached(sessionId: string, ref: string): void {
    const key = entryKey(sessionId, ref);
    const rec = this.cached.get(key);
    if (!rec) return;
    this.cached.delete(key);
    this.cached.set(key, rec);
  }

  private trim(): void {
    if (this._bytesHeld <= this.maxBytes) return;
    for (const [key, rec] of [...this.cached]) {
      if (this._bytesHeld <= this.maxBytes) return;
      const session = this.sessions.get(rec.sessionId);
      if (session && (session.visible.has(rec.ref) || session.openRef === rec.ref)) continue;
      this.cached.delete(key);
      this._bytesHeld -= rec.bytes;
      URL.revokeObjectURL(rec.url);
      const entry = session?.entries.get(rec.ref);
      if (entry && entry.url === rec.url) {
        entry.url = null;
        entry.phase = 'idle';
        entry.loadingSince = null;
        entry.view = buildView(rec.ref, entry);
        this.notifyItem(rec.sessionId, rec.ref);
      }
    }
  }

  private resetToIdle(
    sessionId: string,
    ref: string,
    entry: Entry,
    clearSettled: boolean,
    resetFailed = false,
  ): void {
    entry.decodeToken++;
    this.revokeEntry(sessionId, ref, entry);
    if (
      entry.phase === 'ready' ||
      entry.phase === 'loading' ||
      (resetFailed && entry.phase === 'failed')
    ) {
      entry.phase = 'idle';
      entry.loadingSince = null;
    }
    if (clearSettled) entry.anchorSettled = false;
    entry.view = buildView(ref, entry);
    this.notifyItem(sessionId, ref);
  }

  private revokeEntry(sessionId: string, ref: string, entry: Entry): void {
    const key = entryKey(sessionId, ref);
    const rec = this.cached.get(key);
    if (rec) {
      this.cached.delete(key);
      this._bytesHeld -= rec.bytes;
      URL.revokeObjectURL(rec.url);
    } else if (entry.url) {
      URL.revokeObjectURL(entry.url);
    }
    entry.url = null;
  }

  private notifyItem(sessionId: string, ref: string): void {
    const listeners = this.itemListeners.get(entryKey(sessionId, ref));
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }
}
