/**
 * The images of a session's chat history (ADR 0054): who learns of them, and who gets their bytes.
 * The session's harness knows where an image is. This service keeps no path and writes no file.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  CHAT_MEDIA_CAPABILITY,
  CHAT_MEDIA_LIMITS,
  type ChatMediaCorrelation,
  type ChatMediaFetchBegin,
  type ChatMediaFetchRead,
  type ChatMediaIngress,
  type ChatMediaItem,
  type ChatMediaItems,
  type ChatMediaListRequest,
  type ChatMediaRefusalCode,
  type UUID,
  chatMediaCorrelation,
} from '@remi/shared';
import { WebSocketAdapter } from '../adapters/websocket-adapter.ts';
import type { IdentityStore } from '../auth/identity-store.ts';
import {
  type ConnectionDeviceIdentity,
  connectionDeviceIdentity,
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../auth/relay-chat-authority.ts';
import type { HarnessMedia, HarnessMediaRead, SessionRuntime } from '../harness/types.ts';
import type { SecurePushStore } from '../notifications/secure-push-store.ts';
import type { Connection } from '../server/connection.ts';
import { isLoopbackAddress } from '../server/peer-helpers.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import type { ManagedSession, SessionRegistry } from '../session/session-registry.ts';
import { imageHeader } from './image-header.ts';

const TOTAL_MS = 300_000;
const IDLE_MS = 30_000;
const DEVICE_TRANSFERS = 2;
const PROCESS_TRANSFERS = 8;
const PROCESS_BYTES = 64 * 1024 * 1024;
/** What a frame of items needs beside its items. */
const ITEMS_ENVELOPE_BYTES = 512;

export interface ChatMediaServiceHost {
  /** The daemon's own setting. That a connection has no authenticator never says so. */
  readonly authEnabled: boolean;
  readonly identityStore: IdentityStore;
  readonly relayAuthority?: SecurePushStore;
  readonly sessions: SessionRegistry;
  readonly bindings: SessionBindingStore;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  /**
   * Whether a history load of this session, by a client, would read this history now. It throws when
   * that could not be read.
   */
  readonly reads: (sessionId: UUID, media: HarnessMedia) => boolean;
  readonly log: (line: string) => void;
}

/** `signed`: a device over its own socket. `relay`: a hub's proved child socket. `local`: no auth. */
type Route = 'signed' | 'relay' | 'local';

interface Owner {
  readonly connection: Connection;
  readonly route: Route;
  /** Null only on `local`. */
  readonly device: ConnectionDeviceIdentity | null;
  readonly grant: string | null;
  readonly session: ManagedSession;
  readonly runtime: SessionRuntime;
  readonly attachment: object;
  readonly harness: string;
  readonly harnessSessionId: string;
}

interface Transfer {
  readonly beginId: string;
  readonly owner: Owner;
  readonly media: HarnessMedia;
  readonly byteLength: number;
  readonly until: number;
  idleUntil: number;
  /** Set together, once the image was read and checked. */
  id: string | null;
  bytes: Uint8Array | null;
  sequence: number;
  sent: number;
  /** What a request that still waits is told when the transfer has ended. Null: nothing. */
  ended: 'expired' | 'unavailable' | null;
  /** Lets a begin that still waits for its image go on at once. */
  readonly settle: () => void;
}

/** The newest reading of a session's history, and what its live watcher has read. */
interface Histories {
  loaded?: HarnessMedia;
  live?: HarnessMedia;
}

/** A history load has no operation of its own here, so its refusal names this one. */
const LOAD = { operation: 'chat_media_list_request' } as const;
const isCode = (value: unknown): value is ChatMediaRefusalCode => typeof value === 'string';
const deviceOf = ({ device }: Owner): string => device?.publicKey ?? 'local';
const isOver = ({ until, idleUntil }: Transfer): boolean =>
  performance.now() >= Math.min(until, idleUntil);
const envelope = (sessionId: string) => ({
  id: randomUUID() as string,
  timestamp: new Date().toISOString(),
  sessionId,
});

export class ChatMediaService {
  private readonly histories = new Map<UUID, Histories>();
  private readonly transfers = new Set<Transfer>();
  /** One image is read and decoded at a time. */
  private reading: Promise<void> = Promise.resolve();
  /** Whose image is read, or waits for that. Each keeps its place until then, also when it ended. */
  private readonly readers = new Set<Transfer>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(private readonly host: ChatMediaServiceHost) {}

  // --- Who --------------------------------------------------------------------------------------

  private connection(id: UUID): Connection | null {
    return this.closed ? null : this.connected(id);
  }

  /** Also once the service is closed: who asks then is told so. */
  private connected(id: UUID): Connection | null {
    const adapter = this.host.directAdapter();
    const connection = adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : null;
    return connection?.isConnected ? connection : null;
  }

  /** Facts of the upgrade alone: another computer needs a device key, and TLS or the relay. */
  private route(connection: Connection): Route | null {
    // Only a capability-proved loopback upgrade carries this descriptor.
    if (connection.structuredChatProxyAuthority) return 'relay';
    const peer = connection.connectionPeerAddress;
    const loopback = peer !== null && isIP(peer) !== 0 && isLoopbackAddress(peer);
    if (!this.host.authEnabled) return loopback ? 'local' : null;
    const secure = loopback || connection.connectionListenerTransport === 'public-tls';
    return secure && connectionDeviceKey(connection) ? 'signed' : null;
  }

  /**
   * Whether a connection may ask at all. It takes no lock, so that a busy one never hides the
   * capability. The device's grant decides about each request.
   */
  isAvailable(id: UUID): boolean {
    const connection = this.connection(id);
    return connection !== null && this.route(connection) !== null;
  }

  /** `isHeld`: inside the device's grant lock. Else `grant` was just read, or there is none. */
  private owner(
    connection: Connection,
    sessionId: string,
    grant: string | null,
    isHeld: boolean,
  ): Owner | null {
    const route = this.connection(connection.id) === connection ? this.route(connection) : null;
    if (!route) return null;
    const device =
      route === 'local'
        ? null
        : isHeld
          ? connectionDeviceIdentityInsideLock(connection, grant, this.host.relayAuthority)
          : connectionDeviceIdentity(connection, grant);
    const session = this.host.sessions.getSessionForConnection(connection.id);
    const attachment = this.host.sessions.getAttachmentToken(connection.id);
    if (
      (route !== 'local' && !device) ||
      !session ||
      !attachment ||
      session.sessionId !== sessionId ||
      !session.runtime.isRunning
    )
      return null;
    const binding = this.host.bindings.getIdentity(session.sessionId);
    if (!binding?.harnessSessionId) return null;
    const { harness, harnessSessionId } = binding;
    const { runtime } = session;
    return {
      connection,
      route,
      device,
      grant,
      session,
      runtime,
      attachment,
      harness,
      harnessSessionId,
    };
  }

  /**
   * The present owner, for this synchronous step only. It takes no lock and sends nothing. A store
   * that cannot be read takes no permission away, so that is `busy` (ADR 0055).
   */
  private look(connection: Connection, sessionId: string): Owner | 'busy' | 'unavailable' {
    const { identityStore, relayAuthority } = this.host;
    try {
      const grant = readConnectionAuthorizationEpoch(connection, identityStore, relayAuthority);
      return this.owner(connection, sessionId, grant, false) ?? 'unavailable';
    } catch {
      return 'busy';
    }
  }

  /**
   * Runs `effect` with the present owner, in one synchronous step under the grant lock. Another
   * process that holds the lock, or a store that cannot be read, is `busy`.
   */
  private withOwner<T>(
    connection: Connection,
    sessionId: string,
    effect: (owner: Owner) => T,
  ): T | ChatMediaRefusalCode {
    let known = false;
    const step = (grant: string | null, isHeld: boolean) => {
      const owner = this.owner(connection, sessionId, grant, isHeld);
      known = true;
      return owner ? effect(owner) : 'unavailable';
    };
    const key = connectionDeviceKey(connection);
    try {
      return key === null
        ? step(null, false)
        : this.host.identityStore.withAuthorizationEpochNonblocking(key, (grant) =>
            step(grant, true),
          );
    } catch {
      return known ? 'unavailable' : 'busy';
    }
  }

  /** Runs `effect` while the transfer's own owner is unchanged and may read its history. */
  private whileOwned<T>({ owner, media }: Transfer, effect: () => T): T | ChatMediaRefusalCode {
    // It may read files, so it is asked right before the lock. Both are one synchronous step.
    const reads = this.reads(owner.session.sessionId, media);
    if (reads !== true) return reads;
    return this.withOwner(owner.connection, owner.session.sessionId, (now) => {
      const same =
        now.route === owner.route &&
        now.grant === owner.grant &&
        now.device?.publicKey === owner.device?.publicKey &&
        now.device?.fingerprint === owner.device?.fingerprint &&
        now.device?.proxy === owner.device?.proxy &&
        now.session === owner.session &&
        now.runtime === owner.runtime &&
        now.attachment === owner.attachment;
      if (!same) return 'unavailable';
      // Another conversation: a history load would not read this image any more.
      return now.harness === owner.harness && now.harnessSessionId === owner.harnessSessionId
        ? effect()
        : 'gone';
    });
  }

  // --- What there is ----------------------------------------------------------------------------

  /** Asked again after everything that waits: the history or who may see it can be another one. */
  private reads(sessionId: UUID, media: HarnessMedia): true | 'gone' | 'busy' {
    try {
      return media.isCurrent() && this.host.reads(sessionId, media) ? true : 'gone';
    } catch {
      return 'busy'; // Which file a history load reads could not be read now.
    }
  }

  private find(
    sessionId: UUID,
    ref: string,
  ): { media: HarnessMedia; item: ChatMediaItem } | 'gone' | 'busy' {
    const { loaded, live } = this.histories.get(sessionId) ?? {};
    let none: 'gone' | 'busy' = 'gone';
    for (const media of [loaded, live]) {
      const item = media?.item(ref);
      if (!media || !item) continue;
      const reads = this.reads(sessionId, media);
      if (reads === true) return { media, item };
      if (reads === 'busy') none = reads;
    }
    return none;
  }

  /** Whether this connection gets announcements. It is as open as the text of the same history. */
  private listener(id: UUID, sessionId: string): Connection | null {
    const connection = this.connection(id);
    return connection?.connectionClientCapabilities.includes(CHAT_MEDIA_CAPABILITY) &&
      this.route(connection) &&
      this.host.sessions.getSessionForConnection(id)?.sessionId === sessionId
      ? connection
      : null;
  }

  /** A client has the whole text of this history now. */
  loaded(id: UUID, sessionId: UUID, requestId: string, media: HarnessMedia): void {
    const connection = this.listener(id, sessionId);
    if (!connection) return;
    const reads = this.reads(sessionId, media);
    if (reads !== true) {
      this.refuse(connection, { ...LOAD, requestId, sessionId }, reads);
      return;
    }
    const { live } = this.histories.get(sessionId) ?? {};
    // The file was read in one step with this one, so what it does not have is of another history.
    const same = live?.isCurrent() && live.items.every(({ ref }) => media.item(ref));
    this.histories.set(sessionId, { loaded: media, ...(same && { live }) });
    this.announce(connection, sessionId, requestId, media.items);
  }

  /** The live history got these entries, and their text went out. */
  live(sessionId: UUID, media: HarnessMedia, items: readonly ChatMediaItem[]): void {
    const session = this.host.sessions.getSession(sessionId);
    if (this.closed || !session || this.reads(sessionId, media) !== true) return;
    this.histories.set(sessionId, { ...this.histories.get(sessionId), live: media });
    for (const id of session.attachedConnections) {
      const connection = this.listener(id, sessionId);
      if (connection) this.announce(connection, sessionId, null, items);
    }
  }

  /** Announcing must never end a load, or the process: a live history runs it on its own. */
  private announce(...batch: Parameters<ChatMediaService['sendItems']>): void {
    const [connection, sessionId, requestId] = batch;
    try {
      if (this.sendItems(...batch)) return;
    } catch {}
    this.host.log('[Media] not announced');
    // Whoever asked for a batch, or loaded the history, is not left waiting for its last frame.
    if (requestId) this.refuse(connection, { ...LOAD, requestId, sessionId }, 'unavailable');
  }

  /**
   * The newest items of `items`, in frames that hold what a frame may. False: the socket did not
   * take one of them, and those after it were not sent.
   */
  private sendItems(
    connection: Connection,
    sessionId: string,
    requestId: string | null,
    items: readonly ChatMediaItem[],
  ): boolean {
    const batch = items.slice(-CHAT_MEDIA_LIMITS.itemsPerBatch);
    const pages: ChatMediaItem[][] = [[]];
    let bytes = ITEMS_ENVELOPE_BYTES;
    for (const item of batch.reverse()) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      let page = pages.at(-1) as ChatMediaItem[];
      if (
        page.length === CHAT_MEDIA_LIMITS.itemsPerFrame ||
        bytes + size > CHAT_MEDIA_LIMITS.itemsBytes
      ) {
        page = [];
        pages.push(page);
        bytes = ITEMS_ENVELOPE_BYTES;
      }
      page.unshift(item);
      bytes += size;
    }
    return pages.every((page, at) => {
      const final = at === pages.length - 1;
      const message: ChatMediaItems = {
        type: 'chat_media_items',
        ...envelope(sessionId),
        requestId,
        items: page,
        final,
        more: final && items.length > batch.length,
      };
      return connection.sendChatMediaFrame(message);
    });
  }

  // --- Requests ---------------------------------------------------------------------------------

  async handle(id: UUID, ingress: ChatMediaIngress): Promise<void> {
    const connection = this.connected(id);
    if (!connection) return;
    const correlation = chatMediaCorrelation(ingress);
    if (ingress.kind === 'malformed') {
      this.refuse(connection, correlation, 'malformed');
      return;
    }
    const { request } = ingress;
    let refusal: ChatMediaRefusalCode | null = null;
    switch (request.type) {
      case 'chat_media_fetch_cancel':
        for (const transfer of this.transfers)
          if (transfer.owner.connection === connection && transfer.beginId === request.beginId)
            this.end(transfer, 'cancelled');
        break;
      case 'chat_media_list_request':
        refusal = this.list(connection, request);
        break;
      case 'chat_media_fetch_begin':
        refusal = await this.begin(connection, request);
        break;
      case 'chat_media_fetch_read':
        refusal = this.read(connection, request);
        break;
    }
    if (refusal) this.refuse(connection, correlation, refusal);
  }

  private refuse(
    connection: Connection,
    { operation, requestId, sessionId }: ChatMediaCorrelation,
    code: ChatMediaRefusalCode,
  ): void {
    this.host.log(`[Media] refused: ${code}`);
    connection.sendChatMediaFrame({
      type: 'chat_media_refused',
      ...envelope(sessionId),
      requestId,
      operation,
      code,
    });
  }

  private list(connection: Connection, request: ChatMediaListRequest): ChatMediaRefusalCode | null {
    // As the text of the same history: whoever may ask gets it, without a lock.
    const owner = this.look(connection, request.sessionId);
    if (isCode(owner)) return owner;
    const { sessionId } = owner.session;
    const found = this.find(sessionId, request.before);
    if (isCode(found)) return found;
    const { items } = found.media;
    this.announce(connection, sessionId, request.id, items.slice(0, items.indexOf(found.item)));
    return null;
  }

  private async begin(
    connection: Connection,
    request: ChatMediaFetchBegin,
  ): Promise<ChatMediaRefusalCode | null> {
    const owner = this.look(connection, request.sessionId);
    if (isCode(owner)) return owner;
    const { harness, harnessSessionId } = request.binding;
    if (harness !== owner.harness || harnessSessionId !== owner.harnessSessionId) return 'gone';
    const found = this.find(owner.session.sessionId, request.ref);
    if (isCode(found)) return found;
    const { byteLength } = found.item;
    if (byteLength > CHAT_MEDIA_LIMITS.imageBytes) return 'too_large';

    const open = [...new Set([...this.transfers, ...this.readers])];
    const held = open.reduce((sum, each) => sum + each.byteLength, 0);
    if (
      open.length >= PROCESS_TRANSFERS ||
      held + byteLength > PROCESS_BYTES ||
      open.filter((each) => deviceOf(each.owner) === deviceOf(owner)).length >= DEVICE_TRANSFERS ||
      open.some(
        (each) =>
          each.owner.connection === connection &&
          (owner.route === 'relay' || each.beginId === request.id),
      )
    )
      return 'busy';

    const until = performance.now() + TOTAL_MS;
    const over = Promise.withResolvers<void>();
    const transfer: Transfer = {
      beginId: request.id,
      owner,
      media: found.media,
      byteLength,
      until,
      idleUntil: until,
      id: null,
      bytes: null,
      sequence: 0,
      sent: 0,
      ended: null,
      settle: over.resolve,
    };
    this.transfers.add(transfer);
    this.readers.add(transfer);
    this.timer ??= setInterval(() => this.maintain(), 1000).unref();
    const { sessionId } = owner.session;
    const read = this.reading
      .then(async (): Promise<HarnessMediaRead | 'busy'> => {
        if (!this.transfers.has(transfer)) return 'gone';
        const reads = this.reads(sessionId, found.media);
        return reads === true ? found.media.read(request.ref) : reads;
      })
      .catch(() => 'unavailable' as const)
      .finally(() => this.readers.delete(transfer));
    // The next reader waits for the end of this one, and holds nothing of its image.
    this.reading = read.then(() => {});
    // The end of the transfer comes first, however long the file takes.
    const image = await Promise.race([read, over.promise]);
    // After a cancel nobody waits for an answer. Whoever lost the session or the service does.
    if (!image || !this.transfers.has(transfer)) return transfer.ended;
    const refusal = isCode(image) ? image : this.accept(transfer, request, image.bytes, image);
    if (refusal) this.end(transfer, null);
    return refusal;
  }

  /** The checks of the image itself, and then the answer. */
  private accept(
    transfer: Transfer,
    request: ChatMediaFetchBegin,
    bytes: Uint8Array,
    { mediaType }: { readonly mediaType: string },
  ): ChatMediaRefusalCode | null {
    if (bytes.length !== transfer.byteLength) return 'gone'; // The history says something else now.
    const header = imageHeader(bytes);
    if (header?.mediaType !== mediaType) return 'unsupported';
    const { width, height } = header;
    const { imageSide, imagePixels } = CHAT_MEDIA_LIMITS;
    if (width > imageSide || height > imageSide || width * height > imagePixels) return 'too_large';
    const id = randomBytes(16).toString('base64url');
    const digest = createHash('sha256').update(bytes).digest('base64url');
    const now = performance.now();
    const sent = this.whileOwned(transfer, () =>
      transfer.owner.connection.sendChatMediaFrame({
        type: 'chat_media_fetch_accepted',
        ...envelope(request.sessionId),
        requestId: request.id,
        transferId: id,
        mediaType: header.mediaType,
        byteLength: bytes.length,
        width,
        height,
        digest,
        expiresAt: new Date(Date.now() + transfer.until - now).toISOString(),
      }),
    );
    if (isCode(sent)) return sent;
    if (!sent) return 'unavailable';
    transfer.id = id;
    transfer.bytes = bytes;
    transfer.idleUntil = now + IDLE_MS;
    return null;
  }

  private read(connection: Connection, request: ChatMediaFetchRead): ChatMediaRefusalCode | null {
    const transfer = [...this.transfers].find(
      ({ id, owner }) =>
        id === request.transferId &&
        owner.connection === connection &&
        owner.session.sessionId === request.sessionId,
    );
    if (transfer && isOver(transfer)) this.end(transfer, null);
    if (!transfer?.bytes) return this.closed ? 'unavailable' : 'expired';
    const { bytes, sequence, sent } = transfer;
    if (request.seq !== sequence) {
      this.end(transfer, null);
      return 'malformed';
    }
    const chunk = bytes.subarray(sent, sent + CHAT_MEDIA_LIMITS.chunkBytes);
    const result = this.whileOwned(transfer, () =>
      connection.sendChatMediaFrame({
        type: 'chat_media_fetch_chunk',
        ...envelope(request.sessionId),
        requestId: request.id,
        transferId: request.transferId,
        seq: sequence,
        data: Buffer.from(chunk).toString('base64url'),
      }),
    );
    // The transfer waits for the same read again: nothing was sent.
    if (result === 'busy' || result === false) return 'busy';
    if (isCode(result)) {
      this.end(transfer, null);
      return result;
    }
    transfer.sequence += 1;
    transfer.sent += chunk.length;
    transfer.idleUntil = performance.now() + IDLE_MS;
    if (transfer.sent === bytes.length) this.end(transfer, 'complete');
    return null;
  }

  // --- The end of a transfer --------------------------------------------------------------------

  /**
   * Lets go of the bytes. `outcome` is for the log, and null when a refusal says it. `ended` is for
   * a begin that still waits.
   */
  private end(transfer: Transfer, outcome: string | null, ended: Transfer['ended'] = null): void {
    if (!this.transfers.delete(transfer)) return;
    transfer.ended = ended;
    transfer.bytes = null;
    transfer.settle();
    if (outcome) this.host.log(`[Media] ${outcome}: ${transfer.sent} bytes`);
    if (this.transfers.size > 0) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private maintain(): void {
    for (const transfer of this.transfers) {
      const { connection, attachment } = transfer.owner;
      if (
        !connection.isConnected ||
        this.host.sessions.getAttachmentToken(connection.id) !== attachment
      )
        this.end(transfer, 'detached', 'unavailable');
      else if (isOver(transfer)) this.end(transfer, 'expired', 'expired');
    }
  }

  forgetConnection(id: UUID): void {
    for (const transfer of this.transfers)
      if (transfer.owner.connection.id === id) this.end(transfer, 'detached', 'unavailable');
  }

  forgetSession(sessionId: UUID): void {
    this.histories.delete(sessionId);
    for (const transfer of this.transfers)
      if (transfer.owner.session.sessionId === sessionId)
        this.end(transfer, 'detached', 'unavailable');
  }

  close(): void {
    this.closed = true;
    this.histories.clear();
    for (const transfer of this.transfers) this.end(transfer, 'closed', 'unavailable');
  }
}
