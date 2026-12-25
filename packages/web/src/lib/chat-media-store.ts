/**
 * In-memory store for chat history images (ADR 0054).
 *
 * Holds announced item metadata, decoded object URLs bounded by KEPT_BYTES (64 MB, shared constant
 * with SentImages), LRU eviction, viewport visibility with a leave grace window, and per-session /
 * per-connection / sign-out cleanup. Never writes to localStorage, sessionStorage, IndexedDB, or
 * logs. No React imports.
 */
import type { ConnectionId } from '@/types';
import type { ChatMediaItem, ChatMediaType } from '@remi/shared';
import type {
  ChatMediaBatchUpdate,
  ChatMediaClient,
  ChatMediaFetchStatus,
  ChatMediaFetched,
} from './chat-media-client';
import { KEPT_BYTES } from './sent-images';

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
  readonly leaveGraceMs?: number;
  /** Optional custom pixel-decode check (defaults to createImageBitmap + close). */
  readonly verifyPixels?: (blob: Blob) => Promise<boolean>;
}

interface HeldUrl {
  readonly key: string;
  readonly sessionId: string;
  readonly ref: string;
  readonly url: string;
  readonly bytes: number;
}

interface Entry {
  item: ChatMediaItem;
  phase: ChatMediaPhase;
  url: string | null;
  width: number;
  height: number;
  mediaType: ChatMediaType;
  loadingSince: number | null;
  /** Generation token incremented on revoke/reset to invalidate in-flight async decodes. */
  decodeToken: number;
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
  /** Open batches keyed by requestId, assembling newest-frame-first pages in history order. */
  readonly batches: Map<string, { readonly kind: 'load' | 'list'; refs: string[] }>;
  /** Refs currently on or near screen. */
  readonly visible: Set<string>;
  /** Pending timers to unrequest refs that left the viewport. */
  readonly leaveTimers: Map<string, ReturnType<typeof setTimeout>>;
}

function entryKey(sessionId: string, ref: string): string {
  return `${sessionId}\0${ref}`;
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
  private readonly changed: () => void;
  private readonly maxBytes: number;
  private readonly leaveGraceMs: number;
  private readonly verifyPixels: (blob: Blob) => Promise<boolean>;
  private readonly clients = new Map<ConnectionId, ChatMediaClient>();
  private readonly sessions = new Map<string, SessionState>();
  /** LRU map of currently held object URLs (oldest at front, newest at back). */
  private readonly held = new Map<string, HeldUrl>();
  private heldBytes = 0;

  constructor(changed: () => void, options: ChatMediaStoreOptions = {}) {
    this.changed = changed;
    this.maxBytes = options.maxBytes ?? KEPT_BYTES;
    this.leaveGraceMs = options.leaveGraceMs ?? DEFAULT_LEAVE_GRACE_MS;
    this.verifyPixels = options.verifyPixels ?? defaultVerifyPixels;
  }

  /** Total bytes of object URLs currently held in memory. */
  get bytesHeld(): number {
    return this.heldBytes;
  }

  /** Number of live object URLs currently held in memory. */
  get urlCount(): number {
    return this.held.size;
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

  /** Immutable snapshot of all sessions with announced chat media. */
  get snapshot(): ReadonlyMap<string, SessionChatMedia> {
    const map = new Map<string, SessionChatMedia>();
    for (const session of this.sessions.values()) {
      const items: ChatMediaView[] = [];
      for (const ref of session.order) {
        const entry = session.entries.get(ref);
        if (!entry) continue;
        items.push({
          ref,
          item: entry.item,
          phase: entry.phase,
          url: entry.url,
          width: entry.width,
          height: entry.height,
          mediaType: entry.mediaType,
          loadingSince: entry.loadingSince,
        });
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
    for (const item of update.items) {
      frameRefs.push(item.ref);
      const existing = session.entries.get(item.ref);
      if (existing) {
        existing.item = item;
      } else {
        session.entries.set(item.ref, {
          item,
          phase: 'idle',
          url: null,
          width: item.width ?? 0,
          height: item.height ?? 0,
          mediaType: item.mediaType,
          loadingSince: null,
          decodeToken: 0,
        });
      }
    }

    if (update.kind === 'live') {
      this.appendUnique(session, frameRefs);
    } else {
      const batchId = update.requestId ?? '__anon__';
      let batch = session.batches.get(batchId);
      if (!batch) {
        batch = { kind: update.kind, refs: [] };
        session.batches.set(batchId, batch);
      }
      // Frames of a batch arrive newest frame first; prepend each frame before earlier frames.
      batch.refs = [...frameRefs, ...batch.refs];

      if (update.kind === 'list') {
        this.prependUnique(session, frameRefs);
      } else {
        // Load batch: prepend older frames before newer frames of the same load.
        this.prependUnique(session, frameRefs);
      }

      if (update.final) {
        session.batches.delete(batchId);
        session.hasMore = update.more;
        if (update.kind === 'list') {
          session.loadingMore = false;
          session.moreError = false;
        }
      }
    }

    this.scheduleVisible(session);
    this.changed();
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
    if (state.gone) session.hasMore = false;
    this.changed();
  }

  /** Update one item's fetch status from `ChatMediaClient`. */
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
    this.changed();
  }

  /** Receive verified image bytes from `ChatMediaClient`, check pixel decode, and store URL. */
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

    if (fetched.byteLength > this.maxBytes) {
      this.revokeEntry(sessionId, fetched.ref, entry);
      entry.phase = 'too_large';
      entry.loadingSince = null;
      this.changed();
      return;
    }

    const file = new File([fetched.bytes], 'image', { type: fetched.mediaType });
    const decodable = await this.verifyPixels(file);

    // Re-check lifecycle after async decode: session/connection/entry may have changed or reset.
    const currentSession = this.sessions.get(sessionId);
    if (!currentSession || currentSession.connectionId !== connectionId) return;
    const currentEntry = currentSession.entries.get(fetched.ref);
    if (!currentEntry || currentEntry !== entry || currentEntry.decodeToken !== token) return;

    if (!decodable) {
      this.revokeEntry(sessionId, fetched.ref, currentEntry);
      currentEntry.phase = 'unsupported';
      currentEntry.loadingSince = null;
      this.changed();
      return;
    }

    this.revokeEntry(sessionId, fetched.ref, currentEntry);
    this.trimFor(file.size);
    const url = URL.createObjectURL(file);
    const key = entryKey(sessionId, fetched.ref);
    this.held.set(key, {
      key,
      sessionId,
      ref: fetched.ref,
      url,
      bytes: file.size,
    });
    this.heldBytes += file.size;

    currentEntry.phase = 'ready';
    currentEntry.url = url;
    currentEntry.width = fetched.width;
    currentEntry.height = fetched.height;
    currentEntry.mediaType = fetched.mediaType;
    currentEntry.loadingSince = null;
    this.changed();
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
      if (this._eager) this.requestIfIdle(session, ref, false);
    } else {
      if (!session.visible.has(ref) || existingTimer) return;
      const timer = setTimeout(() => {
        session.leaveTimers.delete(ref);
        session.visible.delete(ref);
        const client = this.clients.get(session.connectionId);
        client?.unrequestFetch(sessionId, ref);
      }, this.leaveGraceMs);
      session.leaveTimers.set(ref, timer);
    }
  }

  /** Explicit user load (tap in One line mode, opening in dialog, or clicking Try again). */
  loadNow(sessionId: string, ref: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const entry = session.entries.get(ref);
    if (!entry) return;
    if (entry.phase === 'gone' || entry.phase === 'unsupported' || entry.phase === 'too_large') {
      return;
    }
    if (entry.phase === 'ready') {
      this.touchLru(sessionId, ref);
      return;
    }
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    client.requestFetch(sessionId, ref, { priority: true, order: order >= 0 ? order : 0 });
  }

  /** Ask for one page of older images before the oldest currently announced item. */
  loadOlder(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.hasMore || session.loadingMore) return false;
    const oldest = session.order[0];
    if (!oldest) return false;
    const client = this.clients.get(session.connectionId);
    if (!client) return false;
    return client.requestList(sessionId, oldest);
  }

  /** Called when a session becomes capable and bound (e.g., after reconnect). */
  sessionReady(connectionId: ConnectionId, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.connectionId !== connectionId) return;
    if (this._eager) this.scheduleVisible(session);
  }

  /**
   * User left the session (switched away or went back): cancel active transfers, revoke previews
   * and reset ready/loading items to idle, while keeping announced item refs so returning asks again.
   */
  leaveSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clients.get(session.connectionId)?.cancelSession(sessionId);
    this.clearLeaveTimers(session);
    session.visible.clear();
    let dirty = false;
    for (const [ref, entry] of session.entries) {
      if (entry.url || entry.phase === 'loading' || entry.phase === 'ready') {
        entry.decodeToken++;
        this.revokeEntry(sessionId, ref, entry);
        entry.phase = 'idle';
        entry.loadingSince = null;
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
      for (const [ref, entry] of session.entries) {
        entry.decodeToken++;
        if (entry.url) {
          this.revokeEntry(session.sessionId, ref, entry);
          dirty = true;
        }
        if (entry.phase === 'ready' || entry.phase === 'loading' || entry.phase === 'failed') {
          entry.phase = 'idle';
          entry.loadingSince = null;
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
    const hadAny = this.sessions.size > 0 || this.held.size > 0;
    for (const session of [...this.sessions.values()]) {
      this.dropSession(session);
    }
    for (const held of this.held.values()) {
      URL.revokeObjectURL(held.url);
    }
    this.held.clear();
    this.heldBytes = 0;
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
        batches: new Map(),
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
    }
    session.entries.clear();
    session.order = [];
    session.batches.clear();
    session.visible.clear();
    this.sessions.delete(session.sessionId);
  }

  private clearLeaveTimers(session: SessionState): void {
    for (const timer of session.leaveTimers.values()) clearTimeout(timer);
    session.leaveTimers.clear();
  }

  private prependUnique(session: SessionState, refs: readonly string[]): void {
    if (refs.length === 0) return;
    const existing = new Set(session.order);
    const fresh: string[] = [];
    for (const ref of refs) {
      if (existing.has(ref)) continue;
      existing.add(ref);
      fresh.push(ref);
    }
    if (fresh.length > 0) session.order = [...fresh, ...session.order];
  }

  private appendUnique(session: SessionState, refs: readonly string[]): void {
    if (refs.length === 0) return;
    const existing = new Set(session.order);
    for (const ref of refs) {
      if (existing.has(ref)) continue;
      existing.add(ref);
      session.order.push(ref);
    }
  }

  private scheduleVisible(session: SessionState): void {
    if (!this._eager) return;
    for (const ref of session.visible) {
      this.requestIfIdle(session, ref, false);
    }
  }

  private requestIfIdle(session: SessionState, ref: string, priority: boolean): void {
    const entry = session.entries.get(ref);
    if (!entry || entry.phase !== 'idle') return;
    const client = this.clients.get(session.connectionId);
    if (!client) return;
    const order = session.order.indexOf(ref);
    client.requestFetch(session.sessionId, ref, { priority, order: order >= 0 ? order : 0 });
  }

  private touchLru(sessionId: string, ref: string): void {
    const key = entryKey(sessionId, ref);
    const item = this.held.get(key);
    if (!item) return;
    this.held.delete(key);
    this.held.set(key, item);
  }

  private trimFor(incomingBytes: number): void {
    for (const [key, item] of this.held) {
      if (this.heldBytes + incomingBytes <= this.maxBytes) return;
      this.held.delete(key);
      this.heldBytes -= item.bytes;
      URL.revokeObjectURL(item.url);
      const session = this.sessions.get(item.sessionId);
      const entry = session?.entries.get(item.ref);
      if (entry && entry.url === item.url) {
        entry.url = null;
        entry.phase = 'idle';
        entry.loadingSince = null;
      }
    }
  }

  private revokeEntry(sessionId: string, ref: string, entry: Entry): void {
    const key = entryKey(sessionId, ref);
    const held = this.held.get(key);
    if (held) {
      this.held.delete(key);
      this.heldBytes -= held.bytes;
      URL.revokeObjectURL(held.url);
    } else if (entry.url) {
      URL.revokeObjectURL(entry.url);
    }
    entry.url = null;
  }
}
