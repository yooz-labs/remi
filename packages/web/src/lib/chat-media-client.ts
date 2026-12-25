/**
 * Protocol client for ADR 0054 (`chat_media_*`) on one connection (direct or relay).
 *
 * Pure state machine with no React or DOM dependency. Enforces capability gating (both hub and
 * session over the relay), transfer concurrency (1 over relay, 2 over direct), priority yielding
 * so messages and answers go ahead of the next read, strict accepted-metadata, length, sequence,
 * and SHA-256 verification, and cancellation/cleanup on every lifecycle boundary.
 */
import {
  CHAT_MEDIA_CAPABILITY,
  CHAT_MEDIA_LIMITS,
  type ChatMediaBinding,
  type ChatMediaFetchAccepted,
  type ChatMediaFetchChunk,
  type ChatMediaItem,
  type ChatMediaItems,
  type ChatMediaRefusalCode,
  type ChatMediaRefused,
  type ChatMediaRequest,
  type ChatMediaResponse,
  type ChatMediaType,
  type HelloAckMessage,
  type HubSupportAck,
  generateId,
  hubSupport,
  now,
} from '@remi/shared';

import type { ImageMemoryBudget } from './image-memory-budget';

const DEFAULT_REPLY_TIMEOUT_MS = 15_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;
const DEFAULT_BUSY_BASE_MS = 50;
const DEFAULT_BUSY_MAX_MS = 1_000;
const DEFAULT_MAX_BUSY_RETRIES = 20;
const DEFAULT_PRIORITY_CAP_MS = 5_000;
const MAX_EXPIRED_RESTARTS = 1;

export type ChatMediaFinalRefusal = 'gone' | 'unsupported' | 'too_large';
export type ChatMediaFetchStatus = 'idle' | 'loading' | ChatMediaFinalRefusal | 'failed';

export interface ChatMediaFetched {
  readonly ref: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: ChatMediaType;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  /** Budget reservation ID held by the transfer; call `claimReservation()` synchronously to keep it. */
  readonly reservationId: string | null;
  readonly claimReservation: () => void;
}

export interface ChatMediaBatchUpdate {
  readonly kind: 'load' | 'list' | 'live';
  readonly items: readonly ChatMediaItem[];
  readonly final: boolean;
  readonly more: boolean;
  readonly requestId: string | null;
}

export interface ChatMediaClientTransport {
  readonly mode: 'direct' | 'relay';
  readonly send: (request: ChatMediaRequest) => boolean;
}

export interface ChatMediaClientOptions {
  readonly replyTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly busyBaseMs?: number;
  readonly maxBusyRetries?: number;
  readonly priorityCapMs?: number;
  readonly budget?: ImageMemoryBudget;
}

export interface ChatMediaClientEvents {
  readonly onItems?: (sessionId: string, update: ChatMediaBatchUpdate) => void;
  readonly onLoadRefused?: (
    sessionId: string,
    requestId: string,
    code: ChatMediaRefusalCode,
  ) => void;
  readonly onListState?: (
    sessionId: string,
    state: { readonly loading: boolean; readonly error?: boolean; readonly gone?: boolean },
  ) => void;
  readonly onFetchStatus?: (sessionId: string, ref: string, status: ChatMediaFetchStatus) => void;
  readonly onFetched?: (sessionId: string, fetched: ChatMediaFetched) => void;
  readonly onSessionReset?: (sessionId: string, reason: 'rotated' | 'ended') => void;
  readonly onDisconnected?: () => void;
  readonly onSessionReady?: (sessionId: string) => void;
}

interface PendingLoad {
  readonly id: string;
  readonly generation: object;
}

interface PendingList {
  id: string;
  readonly before: string;
  readonly generation: object;
  busyAttempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  waitingForPriority: boolean;
}

interface SessionRoute {
  capabilities: readonly string[];
  protocolVersion: unknown;
  binding: ChatMediaBinding | null;
  attachState: 'attached' | 'queued' | null;
  left: boolean;
  openLoad: PendingLoad | null;
  activeList: PendingList | null;
  readonly finalRefusals: Map<string, ChatMediaFinalRefusal>;
}

interface QueuedFetch {
  readonly key: string;
  readonly sessionId: string;
  readonly ref: string;
  priority: boolean;
  order: number;
  estimatedBytes: number;
}

interface ActiveTransfer {
  readonly key: string;
  readonly reservationId: string;
  readonly sessionId: string;
  readonly ref: string;
  readonly generation: object;
  readonly binding: ChatMediaBinding;
  readonly priority: boolean;
  readonly order: number;
  state: 'beginning' | 'reading' | 'verifying' | 'busy_wait';
  beginId: string;
  transferId: string | null;
  pendingReadId: string | null;
  mediaType: ChatMediaType | null;
  byteLength: number;
  width: number;
  height: number;
  digest: string | null;
  bytes: Uint8Array<ArrayBuffer> | null;
  received: number;
  nextSeq: number;
  busyAttempts: number;
  expiredRestarts: number;
  waitingForPriority: 'begin' | 'read' | null;
  replyTimer: ReturnType<typeof setTimeout> | null;
  totalTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

function transferKey(sessionId: string, ref: string): string {
  return `${sessionId}\0${ref}`;
}

function isFinalRefusal(code: ChatMediaRefusalCode): code is ChatMediaFinalRefusal {
  return code === 'gone' || code === 'unsupported' || code === 'too_large';
}

function sameBinding(a: ChatMediaBinding | null, b: ChatMediaBinding | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.harness === b.harness && a.harnessSessionId === b.harnessSessionId;
}

/** Strict unpadded base64url decode. Returns null on any invalid character or padding. */
export function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (input.length === 0 || input.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded =
    input.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** SHA-256 encoded as unpadded base64url, matching `packages/daemon/src/media/service.ts`. */
export async function sha256Base64Url(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  let binary = '';
  for (const byte of new Uint8Array(hash)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export class ChatMediaClient {
  private readonly transport: ChatMediaClientTransport;
  private readonly events: ChatMediaClientEvents;
  private readonly maxTransfers: number;
  private readonly replyTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly busyBaseMs: number;
  private readonly maxBusyRetries: number;
  private readonly priorityCapMs: number;
  private readonly budget: ImageMemoryBudget | null;
  private readonly unsubBudget: (() => void) | null;

  private generation: object | null = null;
  private hubAck: HubSupportAck | null = null;
  private readonly sessions = new Map<string, SessionRoute>();
  private readonly active = new Map<string, ActiveTransfer>();
  private readonly queue: QueuedFetch[] = [];

  private readonly priorityTokens = new Map<symbol, ReturnType<typeof setTimeout>>();
  private priorityYieldUntil = 0;
  private priorityYieldTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    transport: ChatMediaClientTransport,
    events: ChatMediaClientEvents = {},
    options: ChatMediaClientOptions = {},
  ) {
    this.transport = transport;
    this.events = events;
    this.maxTransfers = transport.mode === 'relay' ? 1 : 2;
    this.replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.busyBaseMs = options.busyBaseMs ?? DEFAULT_BUSY_BASE_MS;
    this.maxBusyRetries = options.maxBusyRetries ?? DEFAULT_MAX_BUSY_RETRIES;
    this.priorityCapMs = options.priorityCapMs ?? DEFAULT_PRIORITY_CAP_MS;
    this.budget = options.budget ?? null;
    this.unsubBudget = this.budget ? this.budget.onRoomChanged(() => this.pump()) : null;
  }

  /** Number of currently active transfers on this connection. */
  get activeCount(): number {
    return this.active.size;
  }

  /** Number of queued (not yet begun) fetches on this connection. */
  get queuedCount(): number {
    return this.queue.length;
  }

  /** Whether this connection may send `chat_media_*` requests for `sessionId` right now. */
  canRequest(sessionId: string): boolean {
    if (this.disposed || this.generation === null) return false;
    if (this.transport.mode === 'relay') {
      if (!this.hubAck || !hubSupport(this.hubAck, [CHAT_MEDIA_CAPABILITY]).supported) return false;
    }
    const route = this.sessions.get(sessionId);
    if (!route) return false;
    if (route.left || route.attachState === 'queued') return false;
    if (!route.binding || !route.binding.harness || !route.binding.harnessSessionId) return false;
    return hubSupport(
      { protocolVersion: route.protocolVersion, capabilities: route.capabilities },
      [CHAT_MEDIA_CAPABILITY],
    ).supported;
  }

  /** Whether inbound frames for `sessionId` belong to a current, open, attached session route. */
  private isOpenRoute(sessionId: string): SessionRoute | null {
    if (!this.canRequest(sessionId)) return null;
    return this.sessions.get(sessionId) ?? null;
  }

  /** Record a `hello_ack` from the hub (relay, sessionId null) or a session. */
  hello(
    message: Pick<HelloAckMessage, 'sessionId' | 'protocolVersion' | 'capabilities' | 'attachState'>,
    binding: ChatMediaBinding | null,
    generation: object | null,
  ): void {
    if (this.disposed) return;
    if (generation !== this.generation) {
      if (this.generation !== null) this.disconnect();
      this.generation = generation;
    }
    const caps = Array.isArray(message.capabilities)
      ? message.capabilities.filter((c): c is string => typeof c === 'string')
      : [];
    if (!message.sessionId) {
      if (this.transport.mode !== 'relay') return;
      const wasHubCapable =
        this.hubAck !== null && hubSupport(this.hubAck, [CHAT_MEDIA_CAPABILITY]).supported;
      this.hubAck = { protocolVersion: message.protocolVersion, capabilities: caps };
      const nowHubCapable = hubSupport(this.hubAck, [CHAT_MEDIA_CAPABILITY]).supported;
      if (!wasHubCapable && nowHubCapable) {
        for (const sid of this.sessions.keys()) {
          if (this.canRequest(sid)) this.events.onSessionReady?.(sid);
        }
        this.pump();
      }
      return;
    }

    const sessionId = message.sessionId;
    const prev = this.sessions.get(sessionId);
    const wasCapable = this.canRequest(sessionId);
    if (prev?.binding && binding && !sameBinding(prev.binding, binding)) {
      this.resetConversation(sessionId, prev);
    }
    const route: SessionRoute = prev ?? {
      capabilities: caps,
      protocolVersion: message.protocolVersion,
      binding,
      attachState: message.attachState ?? null,
      left: false,
      openLoad: null,
      activeList: null,
      finalRefusals: new Map(),
    };
    route.capabilities = caps;
    route.protocolVersion = message.protocolVersion;
    route.binding = binding;
    route.attachState = message.attachState ?? null;
    route.left = false;
    this.sessions.set(sessionId, route);

    if (route.attachState === 'queued') {
      this.cancelSession(sessionId, false);
      return;
    }
    if (!wasCapable && this.canRequest(sessionId)) {
      this.events.onSessionReady?.(sessionId);
    }
    this.pump();
  }

  /** Re-open a session route that was previously left (without dropping announced metadata). */
  enterSession(sessionId: string): void {
    if (this.disposed) return;
    const route = this.sessions.get(sessionId);
    if (!route || !route.left) return;
    route.left = false;
    if (this.canRequest(sessionId)) {
      this.events.onSessionReady?.(sessionId);
      this.pump();
    }
  }

  /** Update a session's binding (from `session_rotated` or `session_list_response`). */
  bind(sessionId: string, binding: ChatMediaBinding | null): void {
    if (this.disposed) return;
    const route = this.sessions.get(sessionId);
    if (!route) return;
    if (sameBinding(route.binding, binding)) return;
    const hadBinding = route.binding !== null;
    route.binding = binding;
    if (hadBinding) {
      this.resetConversation(sessionId, route);
    }
    if (this.canRequest(sessionId)) {
      this.events.onSessionReady?.(sessionId);
      this.pump();
    }
  }

  /** Record the `id` of an outbound `transcript_load_request`; closes any previous load for this session. */
  noteTranscriptLoad(sessionId: string, requestId: string): void {
    if (this.disposed || this.generation === null) return;
    let route = this.sessions.get(sessionId);
    if (!route) {
      route = {
        capabilities: [],
        protocolVersion: undefined,
        binding: null,
        attachState: null,
        left: false,
        openLoad: null,
        activeList: null,
        finalRefusals: new Map(),
      };
      this.sessions.set(sessionId, route);
    }
    route.left = false;
    route.openLoad = { id: requestId, generation: this.generation };
  }

  /**
   * Hold off sending the next `chat_media_*` request while a higher-priority user action
   * (answer, message) is in flight. Returns a release function.
   */
  beginPriority(): () => void {
    const token = Symbol('priority');
    const timer = setTimeout(() => {
      if (!this.priorityTokens.delete(token)) return;
      this.pump();
    }, this.priorityCapMs);
    this.priorityTokens.set(token, timer);
    return () => {
      const existing = this.priorityTokens.get(token);
      if (!existing) return;
      clearTimeout(existing);
      this.priorityTokens.delete(token);
      this.pump();
    };
  }

  /** Yield briefly after sending a direct user action so it goes ahead of the next read. */
  yieldPriority(ms = 25): void {
    if (this.disposed) return;
    const until = performance.now() + ms;
    if (until > this.priorityYieldUntil) this.priorityYieldUntil = until;
    if (this.priorityYieldTimer) clearTimeout(this.priorityYieldTimer);
    this.priorityYieldTimer = setTimeout(() => {
      this.priorityYieldTimer = null;
      this.pump();
    }, ms);
  }

  private isPriorityPaused(): boolean {
    return this.priorityTokens.size > 0 || performance.now() < this.priorityYieldUntil;
  }

  /** Ask for one page of older images before `before`. Returns false if not possible or busy. */
  requestList(sessionId: string, before: string): boolean {
    if (!this.canRequest(sessionId) || !this.generation) return false;
    const route = this.sessions.get(sessionId);
    if (!route || route.activeList) return false;
    const list: PendingList = {
      id: generateId(),
      before,
      generation: this.generation,
      busyAttempts: 0,
      timer: null,
      retryTimer: null,
      waitingForPriority: false,
    };
    route.activeList = list;
    this.events.onListState?.(sessionId, { loading: true });
    this.dispatchList(sessionId, route, list);
    return true;
  }

  /** Queue or start fetching `ref` for `sessionId`. */
  requestFetch(
    sessionId: string,
    ref: string,
    options: { readonly priority?: boolean; readonly order?: number; readonly estimatedBytes?: number } = {},
  ): boolean {
    if (this.disposed) return false;
    const route = this.sessions.get(sessionId);
    const final = route?.finalRefusals.get(ref);
    if (final) {
      this.events.onFetchStatus?.(sessionId, ref, final);
      return false;
    }
    const key = transferKey(sessionId, ref);
    if (this.active.has(key)) return true;

    const existing = this.queue.find((each) => each.key === key);
    if (existing) {
      if (options.priority) existing.priority = true;
      if (options.order !== undefined) existing.order = options.order;
      if (options.estimatedBytes !== undefined) existing.estimatedBytes = options.estimatedBytes;
      this.pump();
      return true;
    }

    this.queue.push({
      key,
      sessionId,
      ref,
      priority: options.priority ?? false,
      order: options.order ?? 0,
      estimatedBytes: options.estimatedBytes ?? 0,
    });
    this.pump();
    return true;
  }

  /** Remove `ref` from the unstarted queue. Does not abort an already-begun transfer. */
  unrequestFetch(sessionId: string, ref: string): void {
    const key = transferKey(sessionId, ref);
    const idx = this.queue.findIndex((each) => each.key === key);
    if (idx >= 0) this.queue.splice(idx, 1);
  }

  /** Cancel active transfers (sending `chat_media_fetch_cancel` if connected), close open requests, and drop queued work. */
  cancelSession(sessionId: string, markLeft = true): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.sessionId === sessionId) this.queue.splice(i, 1);
    }
    for (const transfer of [...this.active.values()]) {
      if (transfer.sessionId !== sessionId) continue;
      this.abortTransfer(transfer, true, 'idle');
    }
    const route = this.sessions.get(sessionId);
    if (route) {
      if (markLeft) route.left = true;
      route.openLoad = null;
      if (route.activeList) {
        this.clearList(route);
        this.events.onListState?.(sessionId, { loading: false });
      }
    }
    this.pump();
  }

  /** End transfers and forget all protocol state for a session that ended or was removed. */
  forgetSession(sessionId: string): void {
    this.cancelSession(sessionId, true);
    const had = this.sessions.delete(sessionId);
    if (had) this.events.onSessionReset?.(sessionId, 'ended');
  }

  /** Handle an inbound strictly decoded `ChatMediaResponse` frame. */
  receive(message: ChatMediaResponse): void {
    if (this.disposed || this.generation === null) return;
    switch (message.type) {
      case 'chat_media_items':
        this.handleItems(message);
        return;
      case 'chat_media_fetch_accepted':
        this.handleAccepted(message);
        return;
      case 'chat_media_fetch_chunk':
        this.handleChunk(message);
        return;
      case 'chat_media_refused':
        this.handleRefused(message);
        return;
    }
  }

  /** Transport dropped or reconnecting. Ends transfers without sending cancel; keeps nothing in flight. */
  disconnect(): void {
    const hadAnything =
      this.generation !== null ||
      this.active.size > 0 ||
      this.queue.length > 0 ||
      this.hubAck !== null;
    this.generation = null;
    this.hubAck = null;
    this.queue.length = 0;
    for (const transfer of [...this.active.values()]) {
      this.abortTransfer(transfer, false, 'idle');
    }
    for (const [sessionId, route] of this.sessions) {
      route.openLoad = null;
      if (route.activeList) {
        this.clearList(route);
        this.events.onListState?.(sessionId, { loading: false });
      }
      route.capabilities = [];
      route.protocolVersion = undefined;
      route.attachState = null;
    }
    this.clearPriority();
    if (hadAnything) this.events.onDisconnected?.();
  }

  /** Permanently tear down timers and state. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubBudget?.();
    this.generation = null;
    this.hubAck = null;
    this.queue.length = 0;
    for (const transfer of [...this.active.values()]) {
      this.clearTransferTimers(transfer);
      transfer.bytes = null;
      this.budget?.release(transfer.reservationId);
    }
    this.active.clear();
    for (const route of this.sessions.values()) {
      route.openLoad = null;
      this.clearList(route);
    }
    this.sessions.clear();
    this.clearPriority();
  }

  // --- Internal scheduling and handlers ---------------------------------------------------------

  private resetConversation(sessionId: string, route: SessionRoute): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.sessionId === sessionId) this.queue.splice(i, 1);
    }
    for (const transfer of [...this.active.values()]) {
      if (transfer.sessionId !== sessionId) continue;
      this.abortTransfer(transfer, true, 'idle');
    }
    route.openLoad = null;
    if (route.activeList) {
      this.clearList(route);
      this.events.onListState?.(sessionId, { loading: false });
    }
    route.finalRefusals.clear();
    this.events.onSessionReset?.(sessionId, 'rotated');
  }

  private pump(): void {
    if (this.disposed || this.generation === null || this.isPriorityPaused()) return;

    // 1. Resume paused list requests.
    for (const [sessionId, route] of this.sessions) {
      const list = route.activeList;
      if (list && list.waitingForPriority && list.generation === this.generation) {
        list.waitingForPriority = false;
        this.dispatchList(sessionId, route, list);
      }
    }

    // 2. Resume paused reads/begins on active transfers before starting new ones.
    for (const transfer of [...this.active.values()]) {
      if (transfer.waitingForPriority === 'read') {
        transfer.waitingForPriority = null;
        this.sendRead(transfer);
      } else if (transfer.waitingForPriority === 'begin') {
        transfer.waitingForPriority = null;
        this.sendBegin(transfer);
      }
    }

    // 3. Start queued fetches up to the concurrency limit (priority first, then newest first).
    while (this.active.size < this.maxTransfers && this.queue.length > 0) {
      const index = this.pickNextQueued();
      if (index < 0) break;
      const item = this.queue[index];
      if (!item) break;
      const route = this.sessions.get(item.sessionId);
      const final = route?.finalRefusals.get(item.ref);
      if (final) {
        this.queue.splice(index, 1);
        this.events.onFetchStatus?.(item.sessionId, item.ref, final);
        continue;
      }
      if (!route?.binding || !this.canRequest(item.sessionId)) {
        this.queue.splice(index, 1);
        continue;
      }
      const reservationId = `transfer:${item.key}`;
      if (this.budget) {
        const needed = Math.max(0, item.estimatedBytes);
        if (needed > this.budget.limit) {
          this.queue.splice(index, 1);
          route.finalRefusals.set(item.ref, 'too_large');
          this.events.onFetchStatus?.(item.sessionId, item.ref, 'too_large');
          continue;
        }
        // Make room before starting the transfer; if everything held is on screen, wait.
        if (!this.budget.tryReserve(reservationId, needed, { kind: 'transfer', pinned: true })) {
          break;
        }
      }
      this.queue.splice(index, 1);
      this.startTransfer(
        item.sessionId,
        item.ref,
        { ...route.binding },
        reservationId,
        item.priority,
        item.order,
      );
    }
  }

  private pickNextQueued(): number {
    let bestIndex = -1;
    let best: QueuedFetch | null = null;
    for (let i = 0; i < this.queue.length; i++) {
      const candidate = this.queue[i];
      if (!candidate || !this.canRequest(candidate.sessionId)) continue;
      if (
        !best ||
        (candidate.priority && !best.priority) ||
        (candidate.priority === best.priority && candidate.order > best.order)
      ) {
        best = candidate;
        bestIndex = i;
      }
    }
    return bestIndex;
  }

  private dispatchList(sessionId: string, route: SessionRoute, list: PendingList): void {
    if (this.disposed || route.activeList !== list || list.generation !== this.generation) return;
    if (!this.canRequest(sessionId)) {
      this.clearList(route);
      this.events.onListState?.(sessionId, { loading: false, error: true });
      return;
    }
    if (this.isPriorityPaused()) {
      list.waitingForPriority = true;
      return;
    }
    list.id = generateId();
    const request: ChatMediaRequest = {
      type: 'chat_media_list_request',
      id: list.id,
      timestamp: now(),
      sessionId,
      before: list.before,
    };
    this.armListTimer(sessionId, route, list);
    if (!this.safeSend(request)) {
      this.clearList(route);
      this.events.onListState?.(sessionId, { loading: false, error: true });
    }
  }

  private armListTimer(sessionId: string, route: SessionRoute, list: PendingList): void {
    if (list.timer) clearTimeout(list.timer);
    list.timer = setTimeout(() => {
      if (route.activeList !== list) return;
      this.clearList(route);
      this.events.onListState?.(sessionId, { loading: false, error: true });
    }, this.replyTimeoutMs);
  }

  private clearList(route: SessionRoute): void {
    const list = route.activeList;
    if (!list) return;
    if (list.timer) clearTimeout(list.timer);
    if (list.retryTimer) clearTimeout(list.retryTimer);
    route.activeList = null;
  }

  private startTransfer(
    sessionId: string,
    ref: string,
    binding: ChatMediaBinding,
    reservationId: string,
    priority: boolean,
    order: number,
  ): void {
    if (!this.generation) {
      this.budget?.release(reservationId);
      return;
    }
    const key = transferKey(sessionId, ref);
    const transfer: ActiveTransfer = {
      key,
      reservationId,
      sessionId,
      ref,
      generation: this.generation,
      binding,
      priority,
      order,
      state: 'beginning',
      beginId: generateId(),
      transferId: null,
      pendingReadId: null,
      mediaType: null,
      byteLength: 0,
      width: 0,
      height: 0,
      digest: null,
      bytes: null,
      received: 0,
      nextSeq: 0,
      busyAttempts: 0,
      expiredRestarts: 0,
      waitingForPriority: null,
      replyTimer: null,
      totalTimer: null,
      retryTimer: null,
    };
    this.active.set(key, transfer);
    transfer.totalTimer = setTimeout(() => {
      if (this.active.get(key) !== transfer) return;
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
    }, this.totalTimeoutMs);
    this.events.onFetchStatus?.(sessionId, ref, 'loading');
    this.sendBegin(transfer);
  }

  private sendBegin(transfer: ActiveTransfer): void {
    if (this.active.get(transfer.key) !== transfer) return;
    if (!this.canRequest(transfer.sessionId) || transfer.generation !== this.generation) {
      this.abortTransfer(transfer, false, 'failed');
      return;
    }
    if (this.isPriorityPaused()) {
      transfer.waitingForPriority = 'begin';
      return;
    }
    transfer.state = 'beginning';
    transfer.beginId = generateId();
    transfer.transferId = null;
    transfer.pendingReadId = null;
    this.armReplyTimer(transfer);
    const sent = this.safeSend({
      type: 'chat_media_fetch_begin',
      id: transfer.beginId,
      timestamp: now(),
      sessionId: transfer.sessionId,
      binding: transfer.binding,
      ref: transfer.ref,
    });
    if (!sent && this.active.get(transfer.key) === transfer) {
      this.abortTransfer(transfer, false, 'failed');
      this.pump();
    }
  }

  private sendRead(transfer: ActiveTransfer): void {
    if (this.active.get(transfer.key) !== transfer || !transfer.transferId) return;
    if (!this.canRequest(transfer.sessionId) || transfer.generation !== this.generation) {
      this.abortTransfer(transfer, false, 'failed');
      return;
    }
    if (this.isPriorityPaused()) {
      transfer.waitingForPriority = 'read';
      return;
    }
    transfer.state = 'reading';
    const readId = generateId();
    transfer.pendingReadId = readId;
    this.armReplyTimer(transfer);
    const sent = this.safeSend({
      type: 'chat_media_fetch_read',
      id: readId,
      timestamp: now(),
      sessionId: transfer.sessionId,
      transferId: transfer.transferId,
      seq: transfer.nextSeq,
      receivedBytes: transfer.received,
    });
    if (!sent && this.active.get(transfer.key) === transfer) {
      this.abortTransfer(transfer, false, 'failed');
      this.pump();
    }
  }

  private armReplyTimer(transfer: ActiveTransfer): void {
    if (transfer.replyTimer) clearTimeout(transfer.replyTimer);
    transfer.replyTimer = setTimeout(() => {
      if (this.active.get(transfer.key) !== transfer) return;
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
    }, this.replyTimeoutMs);
  }

  private scheduleBusyRetry(transfer: ActiveTransfer, which: 'begin' | 'read'): void {
    if (transfer.busyAttempts >= this.maxBusyRetries) {
      this.abortTransfer(transfer, which === 'read', 'failed');
      this.pump();
      return;
    }
    const delay = Math.min(DEFAULT_BUSY_MAX_MS, this.busyBaseMs * 2 ** transfer.busyAttempts);
    transfer.busyAttempts += 1;
    transfer.state = 'busy_wait';
    if (transfer.replyTimer) {
      clearTimeout(transfer.replyTimer);
      transfer.replyTimer = null;
    }
    transfer.retryTimer = setTimeout(() => {
      transfer.retryTimer = null;
      if (this.active.get(transfer.key) !== transfer) return;
      if (which === 'begin') this.sendBegin(transfer);
      else this.sendRead(transfer);
    }, delay);
  }

  private handleItems(message: ChatMediaItems): void {
    const { sessionId, requestId, items, final, more } = message;
    const route = this.isOpenRoute(sessionId);
    if (!route) return;
    if (requestId === null) {
      this.events.onItems?.(sessionId, { kind: 'live', items, final, more, requestId: null });
      return;
    }
    if (
      route.activeList &&
      route.activeList.id === requestId &&
      route.activeList.generation === this.generation
    ) {
      if (final) {
        this.clearList(route);
        this.events.onListState?.(sessionId, { loading: false });
      } else {
        this.armListTimer(sessionId, route, route.activeList);
      }
      this.events.onItems?.(sessionId, { kind: 'list', items, final, more, requestId });
      return;
    }
    if (
      route.openLoad &&
      route.openLoad.id === requestId &&
      route.openLoad.generation === this.generation
    ) {
      if (final) route.openLoad = null;
      this.events.onItems?.(sessionId, { kind: 'load', items, final, more, requestId });
    }
  }

  private handleAccepted(message: ChatMediaFetchAccepted): void {
    const transfer = [...this.active.values()].find(
      (each) =>
        each.state === 'beginning' &&
        each.beginId === message.requestId &&
        each.sessionId === message.sessionId &&
        each.generation === this.generation,
    );
    if (!transfer) return;
    if (transfer.replyTimer) {
      clearTimeout(transfer.replyTimer);
      transfer.replyTimer = null;
    }
    const { byteLength, width, height, mediaType, digest, transferId } = message;
    if (
      byteLength < 1 ||
      byteLength > CHAT_MEDIA_LIMITS.imageBytes ||
      width < 1 ||
      width > CHAT_MEDIA_LIMITS.imageSide ||
      height < 1 ||
      height > CHAT_MEDIA_LIMITS.imageSide ||
      width * height > CHAT_MEDIA_LIMITS.imagePixels
    ) {
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
      return;
    }
    if (this.budget) {
      if (byteLength > this.budget.limit) {
        this.sessions.get(transfer.sessionId)?.finalRefusals.set(transfer.ref, 'too_large');
        this.abortTransfer(transfer, true, 'too_large');
        this.pump();
        return;
      }
      if (!this.budget.tryReserve(transfer.reservationId, byteLength, { kind: 'transfer', pinned: true })) {
        // Accepted size does not fit right now while on-screen items fill the budget: cancel and wait.
        this.abortTransfer(transfer, true, 'idle');
        this.queue.push({
          key: transfer.key,
          sessionId: transfer.sessionId,
          ref: transfer.ref,
          priority: transfer.priority,
          order: transfer.order,
          estimatedBytes: byteLength,
        });
        return;
      }
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(byteLength);
    } catch {
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
      return;
    }
    transfer.transferId = transferId;
    transfer.mediaType = mediaType;
    transfer.byteLength = byteLength;
    transfer.width = width;
    transfer.height = height;
    transfer.digest = digest;
    transfer.bytes = bytes;
    transfer.received = 0;
    transfer.nextSeq = 0;
    transfer.busyAttempts = 0;
    this.sendRead(transfer);
  }

  private handleChunk(message: ChatMediaFetchChunk): void {
    const transfer = [...this.active.values()].find(
      (each) =>
        each.state === 'reading' &&
        each.pendingReadId === message.requestId &&
        each.sessionId === message.sessionId,
    );
    if (!transfer || !transfer.bytes || !transfer.transferId) return;
    if (transfer.replyTimer) {
      clearTimeout(transfer.replyTimer);
      transfer.replyTimer = null;
    }
    transfer.pendingReadId = null;
    if (message.transferId !== transfer.transferId || message.seq !== transfer.nextSeq) {
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
      return;
    }
    const part = decodeBase64Url(message.data);
    const expected = Math.min(
      CHAT_MEDIA_LIMITS.chunkBytes,
      transfer.byteLength - transfer.received,
    );
    if (!part || part.length !== expected || expected < 1) {
      this.abortTransfer(transfer, true, 'failed');
      this.pump();
      return;
    }
    transfer.bytes.set(part, transfer.received);
    transfer.received += part.length;
    transfer.nextSeq += 1;
    transfer.busyAttempts = 0;
    if (transfer.received < transfer.byteLength) {
      this.sendRead(transfer);
      return;
    }
    transfer.state = 'verifying';
    void this.verifyAndDeliver(transfer);
  }

  private async verifyAndDeliver(transfer: ActiveTransfer): Promise<void> {
    const bytes = transfer.bytes;
    const expectedDigest = transfer.digest;
    const mediaType = transfer.mediaType;
    if (!bytes || !expectedDigest || !mediaType || transfer.received !== transfer.byteLength) {
      this.abortTransfer(transfer, false, 'failed');
      this.pump();
      return;
    }
    let actualDigest: string;
    try {
      actualDigest = await sha256Base64Url(bytes);
    } catch {
      if (this.active.get(transfer.key) === transfer) {
        this.abortTransfer(transfer, false, 'failed');
        this.pump();
      }
      return;
    }
    // Check that nothing ended, rotated, or disconnected while hashing.
    if (
      this.disposed ||
      this.active.get(transfer.key) !== transfer ||
      this.generation !== transfer.generation
    ) {
      return;
    }
    const route = this.sessions.get(transfer.sessionId);
    if (!route || !sameBinding(route.binding, transfer.binding)) {
      this.abortTransfer(transfer, false, 'idle');
      this.pump();
      return;
    }
    if (bytes.length !== transfer.byteLength || actualDigest !== expectedDigest) {
      this.abortTransfer(transfer, false, 'failed');
      this.pump();
      return;
    }
    this.clearTransferTimers(transfer);
    this.active.delete(transfer.key);
    transfer.bytes = null;
    let claimed = false;
    this.events.onFetched?.(transfer.sessionId, {
      ref: transfer.ref,
      bytes,
      mediaType,
      width: transfer.width,
      height: transfer.height,
      byteLength: transfer.byteLength,
      reservationId: this.budget ? transfer.reservationId : null,
      claimReservation: () => {
        claimed = true;
      },
    });
    if (!claimed && this.budget) {
      this.budget.release(transfer.reservationId);
    }
    this.pump();
  }

  private handleRefused(message: ChatMediaRefused): void {
    const { sessionId, requestId, operation, code } = message;
    const route = this.isOpenRoute(sessionId);
    if (!route) return;

    // 1. Check active list request.
    if (
      operation === 'chat_media_list_request' &&
      route.activeList &&
      route.activeList.id === requestId &&
      route.activeList.generation === this.generation
    ) {
      const list = route.activeList;
      if (list.timer) {
        clearTimeout(list.timer);
        list.timer = null;
      }
      if (code === 'busy' && list.busyAttempts < this.maxBusyRetries) {
        const delay = Math.min(DEFAULT_BUSY_MAX_MS, this.busyBaseMs * 2 ** list.busyAttempts);
        list.busyAttempts += 1;
        list.retryTimer = setTimeout(() => {
          list.retryTimer = null;
          if (route.activeList === list) this.dispatchList(sessionId, route, list);
        }, delay);
        return;
      }
      this.clearList(route);
      this.events.onListState?.(sessionId, {
        loading: false,
        gone: code === 'gone',
        error: code !== 'gone',
      });
      return;
    }

    // 1b. Check active transcript load refusal (ends its batch; "Show older images" asks again).
    if (
      operation === 'chat_media_list_request' &&
      route.openLoad &&
      route.openLoad.id === requestId &&
      route.openLoad.generation === this.generation
    ) {
      route.openLoad = null;
      this.events.onLoadRefused?.(sessionId, requestId, code);
      return;
    }

    // 2. Check active fetch begin or read.
    const transfer = [...this.active.values()].find(
      (each) =>
        each.sessionId === sessionId &&
        ((operation === 'chat_media_fetch_begin' &&
          each.state === 'beginning' &&
          each.beginId === requestId) ||
          (operation === 'chat_media_fetch_read' &&
            each.state === 'reading' &&
            each.pendingReadId === requestId)),
    );
    if (!transfer) return;

    if (operation === 'chat_media_fetch_begin') {
      if (code === 'busy') {
        this.scheduleBusyRetry(transfer, 'begin');
        return;
      }
      if (isFinalRefusal(code)) {
        route?.finalRefusals.set(transfer.ref, code);
        this.abortTransfer(transfer, false, code);
        this.pump();
        return;
      }
      if (code === 'expired' && transfer.expiredRestarts < MAX_EXPIRED_RESTARTS) {
        transfer.expiredRestarts += 1;
        this.sendBegin(transfer);
        return;
      }
      this.abortTransfer(transfer, false, 'failed');
      this.pump();
      return;
    }

    // operation === 'chat_media_fetch_read'
    if (code === 'busy') {
      // The open transfer stays open; retry the same chunk.
      this.scheduleBusyRetry(transfer, 'read');
      return;
    }
    if (isFinalRefusal(code)) {
      route?.finalRefusals.set(transfer.ref, code);
      this.abortTransfer(transfer, false, code);
      this.pump();
      return;
    }
    if (code === 'expired' && transfer.expiredRestarts < MAX_EXPIRED_RESTARTS) {
      transfer.expiredRestarts += 1;
      transfer.bytes = null;
      transfer.transferId = null;
      transfer.pendingReadId = null;
      transfer.received = 0;
      transfer.nextSeq = 0;
      transfer.busyAttempts = 0;
      this.sendBegin(transfer);
      return;
    }
    this.abortTransfer(transfer, false, 'failed');
    this.pump();
  }

  private abortTransfer(
    transfer: ActiveTransfer,
    sendCancel: boolean,
    nextStatus: ChatMediaFetchStatus,
  ): void {
    if (this.active.get(transfer.key) !== transfer) return;
    this.clearTransferTimers(transfer);
    this.active.delete(transfer.key);
    transfer.bytes = null;
    if (sendCancel && this.generation === transfer.generation && this.canRequest(transfer.sessionId)) {
      this.safeSend({
        type: 'chat_media_fetch_cancel',
        id: generateId(),
        timestamp: now(),
        sessionId: transfer.sessionId,
        beginId: transfer.beginId,
      });
    }
    this.budget?.release(transfer.reservationId);
    this.events.onFetchStatus?.(transfer.sessionId, transfer.ref, nextStatus);
  }

  private clearTransferTimers(transfer: ActiveTransfer): void {
    if (transfer.replyTimer) clearTimeout(transfer.replyTimer);
    if (transfer.totalTimer) clearTimeout(transfer.totalTimer);
    if (transfer.retryTimer) clearTimeout(transfer.retryTimer);
    transfer.replyTimer = null;
    transfer.totalTimer = null;
    transfer.retryTimer = null;
  }

  private clearPriority(): void {
    for (const timer of this.priorityTokens.values()) clearTimeout(timer);
    this.priorityTokens.clear();
    this.priorityYieldUntil = 0;
    if (this.priorityYieldTimer) {
      clearTimeout(this.priorityYieldTimer);
      this.priorityYieldTimer = null;
    }
  }

  private safeSend(request: ChatMediaRequest): boolean {
    try {
      return this.transport.send(request);
    } catch {
      return false;
    }
  }
}
