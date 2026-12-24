// Image staging (#1170, ADR 0041) for a signed direct connection and a proved relay child (ADR 0053).
// Staging writes no harness input. This service holds the only state of an artifact, which insertion
// (ADR 0042) and the composer both take through `reserve`.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ImageInsertionCorrelation,
  type ImageInsertionRefusalCode,
  type ImageStagingBinding,
  type ImageStagingCorrelation,
  type ImageStagingMessage,
  type ImageStagingRefusalCode,
  type ImageUploadBegin,
  type ImageUploadCancel,
  type ImageUploadChunk,
  type ImageUploadComplete,
  type UUID,
  decodeImageStagingFrame,
  encodeImageStagingFrame,
  relayV2,
} from '@remi/shared';
import { WebSocketAdapter } from '../adapters/websocket-adapter';
import type { IdentityStore } from '../auth/identity-store';
import {
  type ConnectionDeviceIdentity,
  connectionDeviceIdentity,
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../auth/relay-chat-authority';
import { logError } from '../cli/logger';
import type { SessionRuntime, TerminalHandle } from '../harness/types';
import type { SecurePushStore } from '../notifications/secure-push-store';
import type { Connection } from '../server/connection';
import type { SessionBindingStore } from '../session/session-binding-store';
import type { ManagedSession, SessionRegistry } from '../session/session-registry';
import { InterprocessFileLockError } from '../storage/interprocess-file-lock';
import type { DirectoryRoot } from './admission';
import { admitImage } from './image-admission';
import {
  ImageInsertionError,
  type ImageInsertionLease,
  type ImageReservation,
} from './image-insertion-lease';
import { DecoderProcessError, MAX_DECODE_MS } from './image-process';
import { type ImageDecoder, createImageDecoder } from './image-worker-command';
import type { JournalLease } from './journal-schema';
import {
  type JournalRead,
  type JournalWriter,
  beginJournal,
  settleJournal,
} from './journal-settlement';
import { type ManagedTunnelStorage, openManagedTunnelStorage } from './managed-tunnel-storage';
import type { Reservations } from './reservations';

export type ImageStagingRequest =
  | ImageUploadBegin
  | ImageUploadChunk
  | ImageUploadComplete
  | ImageUploadCancel;
export type ImageStagingResponse = Exclude<ImageStagingMessage, ImageStagingRequest>;
type Delivery = (response: ImageStagingResponse) => void;

export interface ImageStagingServiceHost {
  readonly home: string;
  readonly identityStore: IdentityStore;
  readonly sessionRegistry: SessionRegistry;
  readonly bindingStore: SessionBindingStore;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  /** Whether a message to the session can carry images. Absent: every bound session's can. */
  readonly takesImages?: (sessionId: UUID) => boolean;
  /** Proves a relay child's enrollment. Without it only a signed direct connection may stage. */
  readonly relayAuthority?: SecurePushStore;
  readonly idleLifetimeMs?: number;
  readonly maintainIntervalMs?: number;
}

class StagingFault extends Error {
  constructor(readonly code: ImageStagingRefusalCode) {
    super('Image staging refused');
  }
}
class GrantLockBusy extends StagingFault {
  constructor() {
    super('busy');
  }
}
type Authority = {
  connection: Connection;
  session: ManagedSession;
  /** The launch the upload was admitted against (A3a), compared by reference. */
  sessionRuntime: SessionRuntime;
  /** The terminal an insertion types into; the lease carries this exact PTY. */
  terminal: TerminalHandle;
  publicKey: string;
  fingerprint: string;
  proxy: ConnectionDeviceIdentity['proxy'];
  storageOwner: string;
  epoch: string;
  binding: ImageStagingBinding;
  attachment: object;
};
type Transfer = {
  begin: ImageUploadBegin;
  authority: Authority;
  transferId: string;
  lease: JournalLease;
  writer: JournalWriter;
  reader: JournalRead | undefined;
  writerClosed: boolean;
  retired: boolean;
  state: 'receiving' | 'checking' | 'staged' | 'cancelled' | 'expired' | 'cleanup_failed';
  received: number;
  sequence: number;
  expiresAt: string;
  totalUntil: number;
  idleUntil: number;
  idleWallUntil: number;
  artifact:
    | {
        id: string;
        expiresAt: string;
        until: number;
        /** Who holds it: nobody, one request, or one that has used it up for good. */
        use: 'available' | 'retired' | { readonly request: object };
      }
    | undefined;
  abort: AbortController;
  work: Promise<void> | undefined;
};

const partialLifetime = 5 * 60 * 1000;
const idleLifetime = 30 * 1000;
const defaultMaintainInterval = 1000;
const stagedLifetime = 24 * 60 * 60 * 1000;
const boundedPositiveInt = (
  name: string,
  value: number | undefined,
  fallback: number,
  max: number,
): number => {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new RangeError(`${name} must be an integer between 1 and ${max}`);
  }
  return resolved;
};
const fault = (code: ImageStagingRefusalCode): never => {
  throw new StagingFault(code);
};
/**
 * What a client hears when the check of its image ended without a result (#1993). Only `refused` is
 * about the image. After the others the same image may be sent again, and both codes say so.
 */
const decoderRefusals: Record<DecoderProcessError['code'], ImageStagingRefusalCode> = {
  refused: 'decode_failed',
  expired: 'expired',
  busy: 'expired',
  failed: 'integrity',
  protocol: 'integrity',
  // Only the end of the transfer itself cancels its check.
  cancelled: 'unavailable',
};
const sameBinding = (
  a: ImageStagingBinding,
  b: { readonly harness: string; readonly harnessSessionId: string | null },
): boolean => a.harness === b.harness && a.harnessSessionId === b.harnessSessionId;
const insertionError = (error: unknown): ImageInsertionError => {
  if (error instanceof ImageInsertionError) return error;
  if (error instanceof InterprocessFileLockError && error.retryable)
    return new ImageInsertionError('busy');
  const code = error instanceof Error && 'code' in error ? error.code : null;
  return new ImageInsertionError(
    code === 'binding_changed' || code === 'busy' ? code : 'unavailable',
  );
};
const envelope = (request: ImageStagingRequest) => ({
  id: randomUUID(),
  requestId: request.id,
  timestamp: new Date().toISOString(),
  sessionId: request.sessionId,
});

export class ImageStagingService {
  private readonly transfers = new Map<string, Transfer>();
  private readonly begins = new Map<string, Transfer>();
  private readonly debt = new Set<Transfer>();
  private readonly completions = new Set<Promise<void>>();
  private readonly hub: string;
  private readonly decoder: ImageDecoder;
  private decodeTail: Promise<void> = Promise.resolve();
  /** From the arrival of a completion to its answer. */
  private readonly checkLimitMs = MAX_DECODE_MS;
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private closing: Promise<boolean> | undefined;
  private maintenance: Promise<void> | undefined;

  private readonly store: Reservations;
  private readonly scratch: DirectoryRoot;
  private readonly metadata: DirectoryRoot;
  private readonly idleLifetimeMs: number;
  private readonly maintainIntervalMs: number;

  private constructor(
    private readonly host: ImageStagingServiceHost,
    private readonly storage: ManagedTunnelStorage,
    private readonly workerCwd: string,
  ) {
    this.store = storage.store;
    this.scratch = storage.scratch;
    this.metadata = storage.metadata;
    this.hub = storage.hub;
    this.idleLifetimeMs = boundedPositiveInt(
      'idleLifetimeMs',
      host.idleLifetimeMs,
      idleLifetime,
      idleLifetime,
    );
    this.maintainIntervalMs = boundedPositiveInt(
      'maintainIntervalMs',
      host.maintainIntervalMs,
      defaultMaintainInterval,
      defaultMaintainInterval,
    );
    this.decoder = createImageDecoder(workerCwd);
  }

  static async open(host: ImageStagingServiceHost): Promise<ImageStagingService> {
    // Validate optional timing overrides before opening managed storage.
    boundedPositiveInt('idleLifetimeMs', host.idleLifetimeMs, idleLifetime, idleLifetime);
    boundedPositiveInt(
      'maintainIntervalMs',
      host.maintainIntervalMs,
      defaultMaintainInterval,
      defaultMaintainInterval,
    );
    const storage = await openManagedTunnelStorage(host.home);
    let worker: string | undefined;
    try {
      worker = fs.mkdtempSync(path.join(storage.base, 'worker-'));
      fs.chmodSync(worker, 0o700);
      const service = new ImageStagingService(host, storage, worker);
      storage.recover();
      service.timer = setInterval(() => {
        void service.maintain().catch(() => {});
      }, service.maintainIntervalMs);
      return service;
    } catch (error) {
      storage.close();
      if (worker) fs.rmdirSync(worker);
      throw error;
    }
  }

  private direct(id: UUID): Connection {
    const adapter = this.host.directAdapter();
    const connection =
      adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : undefined;
    if (!connection?.isConnected || !connectionDeviceKey(connection)) return fault('unavailable');
    return connection;
  }

  private currentAuthority(id: UUID, sessionId: string, migrate = true): Authority {
    const connection = this.direct(id);
    const publicKey = connectionDeviceKey(connection);
    if (!publicKey) return fault('unavailable');
    const authority = (epoch: string | null) => {
      const actor = connectionDeviceIdentity(connection, epoch);
      if (!epoch || !actor) return fault('unavailable');
      const session = this.host.sessionRegistry.getSessionForConnection(id);
      const binding = this.host.bindingStore.getIdentity(sessionId as UUID);
      const attachment = this.host.sessionRegistry.getAttachmentToken(id);
      if (
        !session ||
        !attachment ||
        session.sessionId !== sessionId ||
        session.terminal === undefined ||
        !session.runtime.isRunning ||
        this.host.takesImages?.(session.sessionId) === false ||
        !binding?.harnessSessionId
      )
        return fault('unavailable');
      return {
        connection,
        session,
        sessionRuntime: session.runtime,
        terminal: session.terminal,
        ...actor,
        storageOwner: createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex'),
        epoch,
        binding: { harness: binding.harness, harnessSessionId: binding.harnessSessionId },
        attachment,
      };
    };
    const epoch = readConnectionAuthorizationEpoch(
      connection,
      this.host.identityStore,
      this.host.relayAuthority,
    );
    if (epoch || !migrate || connection.structuredChatProxyAuthority) return authority(epoch);
    return this.host.identityStore.withAuthorizationEpochNonblocking(publicKey, authority, true);
  }

  private capture(id: UUID, request: ImageUploadBegin): Authority {
    const authority = this.currentAuthority(id, request.sessionId);
    if (!sameBinding(authority.binding, request.binding)) return fault('unavailable');
    return authority;
  }

  /**
   * Whether `image_staging` holds for this connection, as v0.9.x clients read it: a signed direct one
   * on a bound session. A relay child stages too, and learns that from the ack's `composer`.
   */
  isAvailable(id: UUID): boolean {
    try {
      if (this.closed || !this.direct(id).connectionClientPublicKey) return false;
      const session = this.host.sessionRegistry.getSessionForConnection(id);
      if (!session) return false;
      this.currentAuthority(id, session.sessionId, false);
      return true;
    } catch {
      return false;
    }
  }

  /** Bounded correlation hints may locate authority, but never create transfer authority. */
  refuseMalformed(id: UUID, correlation: ImageStagingCorrelation, deliver: Delivery): void {
    const known =
      correlation.operation === 'image_upload_begin'
        ? this.begins.get(correlation.requestId)
        : correlation.transferId
          ? this.transfers.get(correlation.transferId)
          : undefined;
    let authority: Authority | undefined;
    try {
      if (known) {
        if (
          known.begin.sessionId === correlation.sessionId &&
          this.direct(id) === known.authority.connection
        )
          authority = known.authority;
      } else if (correlation.operation === 'image_upload_begin') {
        authority = this.currentAuthority(id, correlation.sessionId);
      }
    } catch {}
    void this.publishRefusal(
      authority,
      {
        type: 'image_upload_refused',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        requestId: correlation.requestId,
        sessionId: correlation.sessionId,
        operation: correlation.operation,
        code: 'malformed',
      },
      deliver,
      { malformedTransfer: known },
    ).catch(() => {});
  }

  private owner<T>(record: Pick<Transfer, 'authority'>, operation: () => T, binding = true): T {
    let entered = false;
    try {
      return this.host.identityStore.withAuthorizationEpochNonblocking(
        record.authority.publicKey,
        (epoch) => {
          entered = true;
          this.assertOwner(record.authority, epoch, binding);
          return operation();
        },
      );
    } catch (error) {
      if (!entered && error instanceof InterprocessFileLockError && error.retryable)
        throw new GrantLockBusy();
      throw error;
    }
  }

  private look(captured: Authority, binding = true): void {
    const epoch = readConnectionAuthorizationEpoch(
      captured.connection,
      this.host.identityStore,
      this.host.relayAuthority,
    );
    this.assertOwner(captured, epoch, binding, true);
  }

  private assertOwner(
    captured: Authority,
    epoch: string | null,
    binding = true,
    look = false,
  ): void {
    // Every effect and every answer but `unavailable` passes here, also one that waited during `close`.
    if (this.closed) fault('unavailable');
    const current = this.direct(captured.connection.id);
    const actor = look
      ? connectionDeviceIdentity(current, epoch)
      : connectionDeviceIdentityInsideLock(current, epoch, this.host.relayAuthority);
    const session = this.host.sessionRegistry.getSessionForConnection(current.id);
    if (
      epoch !== captured.epoch ||
      current !== captured.connection ||
      actor?.publicKey !== captured.publicKey ||
      actor.fingerprint !== captured.fingerprint ||
      actor.proxy !== captured.proxy ||
      session !== captured.session ||
      session.runtime !== captured.sessionRuntime ||
      session.terminal !== captured.terminal ||
      this.host.sessionRegistry.getAttachmentToken(current.id) !== captured.attachment ||
      !captured.sessionRuntime.isRunning
    )
      fault('unavailable');
    if (!binding) return;
    const currentBinding = this.host.bindingStore.getIdentity(captured.session.sessionId);
    if (!currentBinding?.harnessSessionId) fault('unavailable');
    else if (!sameBinding(captured.binding, currentBinding)) fault('binding_changed');
  }

  /** A malformed envelope can locate its existing owner only; it never acquires an effect lease. */
  insertionMalformedCode(
    id: UUID,
    correlation: ImageInsertionCorrelation,
  ): ImageInsertionRefusalCode {
    try {
      const record = [...this.transfers.values()].find(
        (item) => item.artifact?.id === correlation.artifactId,
      );
      if (
        this.closed ||
        !record ||
        record.retired ||
        record.state !== 'staged' ||
        this.expired(record) ||
        record.begin.sessionId !== correlation.sessionId ||
        this.direct(id) !== record.authority.connection
      )
        return 'unavailable';
      return this.owner(
        record,
        () => {
          const current = this.host.bindingStore.getIdentity(correlation.sessionId);
          if (!current?.harnessSessionId) return 'unavailable';
          return sameBinding(record.authority.binding, current) ? 'malformed' : 'binding_changed';
        },
        false,
      );
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'busy'
        ? 'busy'
        : 'unavailable';
    }
  }

  /**
   * Take all of the artifacts for one request, or none of them. Each must have come from this
   * device, connection, session and binding. The caller holds the device's grant lock, and `epoch`
   * is what it read there; so does the caller of `retire`.
   */
  reserveInsideLock(
    epoch: string | null,
    id: UUID,
    sessionId: UUID,
    binding: ImageStagingBinding,
    artifactIds: readonly string[],
  ): ImageReservation {
    const holder = { request: {} };
    const requested = { ...binding };
    const records = artifactIds.map((artifactId) =>
      [...this.transfers.values()].find((item) => item.artifact?.id === artifactId),
    );
    /** Everything but who holds it: owner, binding, expiry, the held file and its present path. */
    const locate = (record: Transfer | undefined, now: string | null) => {
      try {
        if (
          this.closed ||
          !record ||
          record.begin.sessionId !== sessionId ||
          this.direct(id) !== record.authority.connection
        )
          throw new ImageInsertionError('unavailable');
        this.assertOwner(record.authority, now);
        const { artifact, reader } = record;
        if (record.retired || record.state !== 'staged' || !reader || !artifact)
          throw new ImageInsertionError('unavailable');
        if (this.expired(record)) throw new ImageInsertionError('expired');
        if (!sameBinding(record.authority.binding, requested))
          throw new ImageInsertionError('binding_changed');
        const pathname = reader.referencePath();
        const extension = record.begin.mediaType === 'image/png' ? '.png' : '.jpg';
        if (!pathname.endsWith(extension) || /["\\\u0000-\u001f\u007f-\u009f]/u.test(pathname))
          throw new ImageInsertionError('unavailable');
        return { artifact, pathname, record };
      } catch (error) {
        throw insertionError(error);
      }
    };
    const found = records.map((record) => locate(record, epoch));
    if (new Set(records).size !== records.length) throw new ImageInsertionError('conflict');
    if (found.some(({ artifact }) => artifact.use === 'retired'))
      throw new ImageInsertionError('conflict');
    if (found.some(({ artifact }) => artifact.use !== 'available'))
      throw new ImageInsertionError('busy');
    for (const { artifact } of found) artifact.use = holder;
    return {
      paths: found.map(({ pathname }) => pathname),
      assertCurrent: (now) => {
        for (const record of records) locate(record, now);
      },
      retire: (now) => {
        const current = records.map((record) => locate(record, now));
        if (current.some(({ pathname }, index) => pathname !== found[index]?.pathname))
          throw new ImageInsertionError('unavailable');
        if (current.some(({ artifact }) => artifact.use === 'retired'))
          throw new ImageInsertionError('conflict');
        if (current.some(({ artifact }) => artifact.use !== holder))
          throw new ImageInsertionError('unavailable');
        // All of them BEFORE the write. A write that fails or is uncertain never gives one back.
        for (const { artifact } of current) artifact.use = 'retired';
      },
      release: () => {
        for (const { artifact } of found) if (artifact.use === holder) artifact.use = 'available';
      },
    };
  }

  /** The reservation of one artifact for `image_insert_request`, which holds no lock of its own. */
  prepareInsertion(
    id: UUID,
    sessionId: UUID,
    binding: ImageStagingBinding,
    artifactId: string,
  ): ImageInsertionLease {
    const record = [...this.transfers.values()].find((item) => item.artifact?.id === artifactId);
    const locked = <T>(operation: (epoch: string | null) => T): T => {
      try {
        // v0.9.x inserts over a signed direct connection only, never over the relay.
        if (this.closed || !record || record.authority.proxy !== null)
          throw new ImageInsertionError('unavailable');
        return this.host.identityStore.withAuthorizationEpochNonblocking(
          record.authority.publicKey,
          operation,
        );
      } catch (error) {
        throw insertionError(error);
      }
    };
    const reservation = locked((epoch) =>
      this.reserveInsideLock(epoch, id, sessionId, binding, [artifactId]),
    );
    const [reference = ''] = reservation.paths;
    if (!record?.artifact) throw new ImageInsertionError('unavailable');
    const checkReference = () => {
      try {
        reservation.assertCurrent(
          this.host.identityStore.readAuthorizationEpoch(record.authority.publicKey),
        );
      } catch (error) {
        throw insertionError(error);
      }
    };
    let possibleWrite = false;
    return {
      pty: record.authority.terminal,
      expiresAt: record.artifact.expiresAt,
      get possibleWrite() {
        return possibleWrite;
      },
      assertCurrent: checkReference,
      referencePath: () => {
        checkReference();
        if (record.artifact?.use === 'retired') throw new ImageInsertionError('conflict');
        return reference;
      },
      retire(expectedReference, promptUp) {
        try {
          locked((epoch) => {
            reservation.assertCurrent(epoch);
            if (promptUp()) throw new ImageInsertionError('prompt_up');
            if (reference !== expectedReference) throw new ImageInsertionError('unavailable');
            reservation.retire(epoch);
            possibleWrite = true;
          });
        } catch (error) {
          reservation.release();
          throw error;
        }
      },
      release: reservation.release,
    };
  }

  private partialLifetimeEnded(record: Transfer): boolean {
    return performance.now() >= record.totalUntil || Date.now() >= Date.parse(record.expiresAt);
  }
  private expired(record: Transfer): boolean {
    const now = performance.now();
    return record.state === 'staged'
      ? !record.artifact ||
          now >= record.artifact.until ||
          Date.now() >= Date.parse(record.artifact.expiresAt)
      : this.partialLifetimeEnded(record) ||
          now >= record.idleUntil ||
          Date.now() >= record.idleWallUntil;
  }
  private act<T>(record: Transfer, operation: () => T): T {
    return this.owner(record, () => {
      if (record.retired) return fault('unavailable');
      if (this.expired(record)) return fault(record.state === 'staged' ? 'unavailable' : 'expired');
      return operation();
    });
  }
  private lookActive(record: Transfer): void {
    this.look(record.authority);
    if (record.retired) fault('unavailable');
    if (this.expired(record)) fault(record.state === 'staged' ? 'unavailable' : 'expired');
  }
  private publish(record: Transfer, response: ImageStagingResponse, deliver: Delivery): void {
    this.act(record, () => deliver(response));
  }
  private token(): string {
    let value: string;
    do {
      value = randomBytes(16).toString('base64url');
    } while (
      this.transfers.has(value) ||
      [...this.transfers.values()].some((record) => record.artifact?.id === value)
    );
    return value;
  }
  private acceptance(record: Transfer, request: ImageUploadBegin): ImageStagingResponse {
    return {
      ...envelope(request),
      type: 'image_upload_accepted',
      transferId: record.transferId,
      expiresAt: record.expiresAt,
    };
  }
  private result(record: Transfer, request: ImageUploadComplete): ImageStagingResponse {
    if (!record.artifact) return fault('unavailable');
    return {
      ...envelope(request),
      type: 'image_upload_result',
      transferId: record.transferId,
      outcome: 'staged',
      artifactId: record.artifact.id,
      artifactExpiresAt: record.artifact.expiresAt,
      byteLength: record.begin.byteLength,
      mediaType: record.begin.mediaType,
      digest: record.begin.digest,
    };
  }

  /** Delivery runs at the current-authority decision; integration must perform its synchronous send here. */
  async handle(id: UUID, request: ImageStagingRequest, deliver: Delivery): Promise<void> {
    const valid = decodeImageStagingFrame(encodeImageStagingFrame(request));
    if (
      !valid ||
      ![
        'image_upload_begin',
        'image_upload_chunk',
        'image_upload_complete',
        'image_upload_cancel',
      ].includes(valid.type)
    )
      throw new Error('Invalid image staging request');
    const arrived = performance.now();
    let record: Transfer | undefined;
    let captured: Authority | undefined;
    let checking = false;
    try {
      if (this.closed) return fault('unavailable');
      if (request.type === 'image_upload_begin') {
        const previous = this.begins.get(request.id);
        if (previous) {
          if (this.direct(id) !== previous.authority.connection) return fault('unavailable');
          captured = previous.authority;
          this.look(captured, false);
          record = previous;
          this.owner(record, () => {
            if (record?.state !== 'receiving')
              return fault(record?.state === 'staged' ? 'conflict' : 'unavailable');
            const old = record.begin;
            if (
              old.sessionId !== request.sessionId ||
              old.timestamp !== request.timestamp ||
              !sameBinding(old.binding, request.binding) ||
              old.mediaType !== request.mediaType ||
              old.byteLength !== request.byteLength ||
              old.digest !== request.digest
            )
              return fault('conflict');
          });
          this.publish(record, this.acceptance(record, request), deliver);
          return;
        }
        const authority = this.capture(id, request);
        captured = authority;
        if (this.transfers.size >= 128) return fault('busy');
        const writer = this.owner({ authority }, () => {
          return beginJournal(
            this.store,
            { device: authority.storageOwner, session: request.sessionId, hub: this.hub },
            request.byteLength,
            this.scratch,
            this.metadata,
            this.storage.ops,
            request.mediaType === 'image/png' ? 'png' : 'jpg',
          );
        });
        const now = performance.now();
        record = {
          begin: { ...request, binding: { ...request.binding } },
          authority,
          transferId: this.token(),
          lease: writer.lease,
          writer,
          reader: undefined,
          writerClosed: false,
          retired: false,
          state: 'receiving',
          received: 0,
          sequence: 0,
          expiresAt: new Date(Date.now() + partialLifetime).toISOString(),
          totalUntil: now + partialLifetime,
          idleUntil: now + this.idleLifetimeMs,
          idleWallUntil: Date.now() + this.idleLifetimeMs,
          artifact: undefined,
          abort: new AbortController(),
          work: undefined,
        };
        this.transfers.set(record.transferId, record);
        this.begins.set(request.id, record);
        this.publish(record, this.acceptance(record, request), deliver);
        return;
      }
      const existing = this.transfers.get(request.transferId);
      if (
        !existing ||
        existing.begin.sessionId !== request.sessionId ||
        this.direct(id) !== existing.authority.connection
      )
        return fault('unavailable');
      captured = existing.authority;
      this.look(captured, false);
      record = existing;
      const current = existing;
      this.look(current.authority);
      if (request.id === current.begin.id) return fault('conflict');
      if (request.type === 'image_upload_cancel') {
        if (this.partialLifetimeEnded(current) && current.state !== 'staged')
          return fault('unavailable');
        if (current.state === 'staged') return fault('conflict');
        if (current.state !== 'cancelled') {
          if (!(await this.retireSoon(current, 'cancelled'))) return fault('cleanup_failed');
          // The completion or `maintain` may have settled it first, under its own name.
          current.state = 'cancelled';
        }
        this.owner(current, () =>
          this.store.withRetainedJournalReceipt(current.lease, () =>
            deliver({
              ...envelope(request),
              type: 'image_upload_cancel_result',
              transferId: request.transferId,
              outcome: 'cancelled',
            }),
          ),
        );
        return;
      }
      if (request.type === 'image_upload_chunk') {
        if (current.state === 'staged') return fault('conflict');
        if (current.state !== 'receiving') return fault('unavailable');
        const bytes = Buffer.from(relayV2.fromB64u(request.data));
        if (
          request.seq !== current.sequence ||
          bytes.length !== Math.min(32768, current.begin.byteLength - current.received)
        )
          return fault('sequence');
        this.act(current, () => {
          current.writer.write(bytes);
          current.received += bytes.length;
          current.sequence++;
          current.idleUntil = performance.now() + this.idleLifetimeMs;
          current.idleWallUntil = Date.now() + this.idleLifetimeMs;
          deliver({
            ...envelope(request),
            type: 'image_upload_chunk_ack',
            transferId: request.transferId,
            seq: request.seq,
            receivedBytes: current.received,
          });
        });
        return;
      }
      if (current.state === 'staged') {
        this.act(current, () => {
          if (!current.reader) return fault('unavailable');
          current.reader.retainStaged();
          deliver(this.result(current, request));
        });
        return;
      }
      if (current.state === 'checking') return fault('busy');
      if (current.state !== 'receiving') return fault('unavailable');
      if (current.received !== current.begin.byteLength) return fault('sequence');
      current.state = 'checking';
      checking = true;
      const completion = this.complete(current, request, arrived, deliver);
      current.work = completion;
      this.completions.add(completion);
      try {
        await completion;
      } finally {
        current.work = undefined;
        this.completions.delete(completion);
      }
    } catch (error) {
      let code: ImageStagingRefusalCode =
        record?.retired && request.type === 'image_upload_complete'
          ? // Its time ran out during the check. Whether this client may still know is asked below.
            checking && record.state !== 'cancelled' && this.expired(record)
            ? 'expired'
            : 'unavailable'
          : error instanceof StagingFault
            ? error.code
            : error instanceof Error && 'code' in error && error.code === 'busy'
              ? 'busy'
              : 'unavailable';
      const lockBusy = error instanceof GrantLockBusy;
      if (
        record &&
        !lockBusy &&
        (code === 'binding_changed' || !['staged', 'cancelled'].includes(record.state)) &&
        // `cleanup_failed`: a cancellation has tried it already, and `maintain` goes on.
        (!['busy', 'conflict', 'cleanup_failed'].includes(code) || (checking && code === 'busy'))
      ) {
        if (!(await this.retireSoon(record, code === 'expired' ? 'expired' : 'cleanup_failed')))
          if (code !== 'unavailable') code = 'cleanup_failed';
      }
      const response: ImageStagingResponse = {
        ...envelope(request),
        type: 'image_upload_refused',
        operation: request.type,
        code,
      };
      await this.publishRefusal(captured, response, deliver, { lockBusy });
      if (lockBusy && checking && record) await this.retireSoon(record, 'cleanup_failed');
    }
  }

  private async publishRefusal(
    authority: Authority | undefined,
    response: Extract<ImageStagingResponse, { type: 'image_upload_refused' }>,
    deliver: Delivery,
    options: { lockBusy?: boolean; malformedTransfer?: Transfer | undefined } = {},
  ): Promise<void> {
    // A caller that waits hears that the service ended.
    if (!authority || this.closed) {
      deliver({ ...response, code: 'unavailable' });
      return;
    }
    const id = authority.connection.id;
    const stillAttached = () =>
      this.host.sessionRegistry.getAttachmentToken(id) === authority.attachment &&
      this.direct(id) === authority.connection;
    const busy = () => {
      try {
        if (!stillAttached()) return;
        let code: ImageStagingRefusalCode = 'busy';
        try {
          this.look(authority, false);
        } catch (error) {
          if (!(error instanceof StagingFault)) return;
          code = 'unavailable';
        }
        deliver({ ...response, code });
      } catch {}
    };
    if (options.lockBusy) {
      busy();
      return;
    }
    let entered = false;
    try {
      await this.host.identityStore.withAuthorizationEpochAsync(authority.publicKey, (epoch) => {
        entered = true;
        if (!stillAttached()) return;
        try {
          // A device that lost its grant or enrollment hears `unavailable`, and nothing more.
          this.assertOwner(authority, epoch, false);
        } catch (error) {
          if (!(error instanceof StagingFault)) throw error;
          deliver({ ...response, code: 'unavailable' });
          return;
        }
        const binding = this.host.bindingStore.getIdentity(response.sessionId);
        const transfer = options.malformedTransfer;
        const code =
          !binding?.harnessSessionId || (transfer && (transfer.retired || this.expired(transfer)))
            ? 'unavailable'
            : sameBinding(authority.binding, binding)
              ? response.code
              : 'binding_changed';
        deliver({ ...response, code });
      });
    } catch (error) {
      if (entered && !(error instanceof StagingFault)) throw error;
      if (!entered && error instanceof InterprocessFileLockError && error.retryable) busy();
    }
  }

  private async complete(
    record: Transfer,
    request: ImageUploadComplete,
    arrived: number,
    deliver: Delivery,
  ): Promise<void> {
    const deadline = arrived + this.checkLimitMs;
    // The answer waits for neither the time that is up nor a worker that is still being ended.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    const over = new Promise<never>((_, reject) => {
      abort = () => reject(new DecoderProcessError('cancelled'));
      timer = setTimeout(
        () => reject(new DecoderProcessError('expired')),
        Math.max(0, deadline - performance.now()),
      );
    });
    record.abort.signal.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([this.check(record, deadline), over]);
    } catch (error) {
      if (!(error instanceof DecoderProcessError)) throw error;
      if (error.code !== 'cancelled')
        logError(
          `Image check ended: ${error.code} after ${Math.round(performance.now() - arrived)} ms`,
        );
      return fault(this.expired(record) ? 'expired' : decoderRefusals[error.code]);
    } finally {
      clearTimeout(timer);
      record.abort.signal.removeEventListener('abort', abort);
    }
    // No look at the deadline here: a good image that is a moment late is kept, since the clients wait
    // some seconds longer than that.
    this.act(record, () => {
      const { reader } = record;
      if (record.state !== 'checking' || !reader) return fault('unavailable');
      reader.retainStaged();
      const now = performance.now();
      record.artifact = {
        id: this.token(),
        expiresAt: new Date(Date.now() + stagedLifetime).toISOString(),
        until: now + stagedLifetime,
        use: 'available',
      };
      record.state = 'staged';
      // Keep the read view/intent flock for the artifact lifetime: another live daemon's boot cannot settle it.
      deliver(this.result(record, request));
    });
  }

  /** Read back, digest, admission, the queue and the decode. A retired record goes no further. */
  private async check(record: Transfer, deadline: number): Promise<void> {
    this.act(record, () => {
      record.writer.close();
      record.writerClosed = true;
      record.reader = record.writer.openRead();
    });
    const reader = record.reader;
    if (!reader || reader.byteLength !== record.begin.byteLength) return fault('integrity');
    const bytes = Buffer.alloc(reader.byteLength);
    const digest = createHash('sha256');
    for (let at = 0; at < bytes.length; at += 32768) {
      const block = this.act(record, () => reader.read(at, Math.min(32768, bytes.length - at)));
      block.copy(bytes, at);
      digest.update(block);
      // Let answers, cancellation and attachment/binding changes run between every bounded read/hash.
      await Bun.sleep(0);
      this.lookActive(record);
    }
    if (digest.digest('base64url') !== record.begin.digest) return fault('integrity');
    try {
      admitImage(bytes, record.begin.mediaType);
    } catch {
      return fault('unsupported_media');
    }
    // Admission bounds the waiting work. One owned decoder runs at a time;
    // every queued operation rechecks authority and the original deadline.
    // The next one starts when the worker before it is gone, whatever its upload was told.
    const decoded = this.decodeTail.then(() =>
      this.act(record, () =>
        this.decoder.decode(bytes, record.begin.mediaType, {
          signal: record.abort.signal,
          milliseconds: deadline - performance.now(),
        }),
      ),
    );
    this.decodeTail = decoded.then(
      () => {},
      () => {},
    );
    await decoded;
  }

  /**
   * A worker that could not be started holds the copied lock of the upload until the system has ended
   * it, a moment after `decode` failed. So a cleanup that failed is tried again before anybody hears
   * of it. What still fails stays charged, and `maintain` goes on with it.
   */
  private async retireSoon(
    record: Transfer,
    state: 'cancelled' | 'expired' | 'cleanup_failed',
  ): Promise<boolean> {
    if (record.retired && !this.debt.has(record)) return true;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.retire(record, state);
        return true;
      } catch {
        if (attempt === 10) return false;
        await Bun.sleep(50);
        // `maintain` or `close` may have settled it meanwhile.
        if (!this.debt.has(record)) return true;
      }
    }
  }

  private async retire(
    record: Transfer,
    state: 'cancelled' | 'expired' | 'cleanup_failed',
  ): Promise<void> {
    // Confirmed cancellation already released storage. An evicted receipt must
    // neither recreate cleanup debt nor attempt the old lease again.
    if (record.state === 'cancelled') return;
    record.retired = true;
    record.state = state;
    record.abort.abort();
    // The completion owner performs its own unwind; cancellation can close the copied-input read independently.
    try {
      if (!record.writerClosed) {
        record.writer.close();
        record.writerClosed = true;
      }
      record.reader?.close();
      record.reader = undefined;
      settleJournal(this.store, record.lease, this.scratch, this.metadata, this.storage.ops);
      this.debt.delete(record);
    } catch {
      record.state = 'cleanup_failed';
      this.debt.add(record);
      return fault('cleanup_failed');
    }
  }

  async invalidateConnection(id: UUID): Promise<void> {
    for (const record of this.transfers.values()) {
      if (record.authority.connection.id !== id) continue;
      if (record.artifact && record.artifact.use !== 'retired') record.artifact.use = 'available';
      if (record.state === 'staged') continue;
      try {
        await this.retire(record, 'expired');
      } catch {
        /* Charged owned debt remains. */
      }
    }
  }
  async invalidateSession(id: UUID): Promise<void> {
    for (const record of this.transfers.values()) {
      if (record.begin.sessionId !== id) continue;
      try {
        await this.retire(record, 'expired');
      } catch {
        /* Charged owned debt remains. */
      }
    }
  }
  maintain(): Promise<void> {
    if (this.maintenance) return this.maintenance;
    const pending = this.maintainOwned();
    this.maintenance = pending;
    void pending
      .finally(() => {
        this.maintenance = undefined;
      })
      .catch(() => {});
    return pending;
  }

  private async maintainOwned(): Promise<void> {
    if (this.closed) return;
    for (const record of this.transfers.values()) {
      if (record.state === 'staged') {
        // Completed storage belongs to the captured session until its original deadline.
        // Losing this socket/grant only ends response authority, not the artifact lifetime.
        const session = this.host.sessionRegistry.getSession(record.begin.sessionId as UUID);
        if (
          this.expired(record) ||
          session !== record.authority.session ||
          session.runtime !== record.authority.sessionRuntime ||
          session.terminal !== record.authority.terminal ||
          !record.authority.sessionRuntime.isRunning
        ) {
          try {
            await this.retire(record, 'expired');
          } catch {
            /* Charged debt remains. */
          }
        }
      } else if (['receiving', 'checking'].includes(record.state)) {
        try {
          this.lookActive(record);
        } catch {
          try {
            await this.retire(record, 'expired');
          } catch {
            /* Charged debt remains. */
          }
        }
      }
      if (this.partialLifetimeEnded(record) && record.state !== 'staged') {
        this.transfers.delete(record.transferId);
        this.begins.delete(record.begin.id);
      }
      // Bounded correlations keep their original deadline even if another process
      // temporarily holds the ledger lock. Every replay checks the current row.
    }
    for (const record of this.debt) {
      try {
        await this.retire(record, 'cleanup_failed');
      } catch {
        /* Charged debt remains. */
      }
    }
  }

  /** False means uncertain owned handles/debt must remain until process death; never retry numeric FDs. */
  close(): Promise<boolean> {
    if (!this.closing) this.closing = this.closeOwned();
    return this.closing;
  }

  private async closeOwned(): Promise<boolean> {
    this.closed = true;
    clearInterval(this.timer);
    if (this.maintenance) await this.maintenance;
    for (const record of this.transfers.values()) {
      try {
        await this.retire(record, 'expired');
      } catch {
        /* Preserve debt. */
      }
      if (record.work) await Promise.allSettled([record.work]);
    }
    await Promise.allSettled(this.completions);
    // An answered upload can still have a worker, which runs in `workerCwd`.
    await this.decodeTail;
    // Its lock is free now, and `maintain` no longer runs.
    for (const record of this.debt) {
      try {
        await this.retire(record, 'cleanup_failed');
      } catch {
        /* Charged debt remains. */
      }
    }
    if (this.debt.size) return false;
    this.storage.close();
    fs.rmdirSync(this.workerCwd);
    return true;
  }
}
