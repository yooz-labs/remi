/** Terminal views and bounded interactive input (ADR 0047 amendment) on eligible signed direct routes and verified Relay children. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  type TerminalHistoryPosition,
  type TerminalUnavailable,
  type TerminalViewBinding,
  type TerminalViewMessage,
  type TerminalViewRefusalCode,
  type TerminalViewRequest,
  decodeTerminalInputData,
  encodeTerminalViewFrame,
} from '@remi/shared';
import { WebSocketAdapter } from '../adapters/websocket-adapter.ts';
import type { IdentityStore } from '../auth/identity-store.ts';
import {
  connectionDeviceIdentity,
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../auth/relay-chat-authority.ts';
import type { SessionRuntime, TerminalHandle } from '../harness/types.ts';
import type { SecurePushAuthority, SecurePushStore } from '../notifications/secure-push-store.ts';
import type { Connection } from '../server/connection.ts';
import { isProtectedDirectTerminalTransport } from '../server/peer-helpers.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import type { ManagedSession, SessionRegistry } from '../session/session-registry.ts';
import { InterprocessFileLockError } from '../storage/interprocess-file-lock.ts';
import type {
  BorrowedTerminalFrame,
  TerminalCaptureContext,
  TerminalCaptureHost,
  TerminalCaptureView,
} from './capture-host.ts';
import type { TerminalCorrelation, TerminalIngress } from './ingress.ts';
import { terminalRefusal } from './relay-view.ts';
import { TerminalReservationError } from './reservations.ts';
import { TerminalSendSlot } from './send-slot.ts';

export interface TerminalViewServiceHost {
  readonly identityStore: IdentityStore;
  readonly relayAuthority?: SecurePushStore;
  readonly sessions: SessionRegistry;
  readonly bindings: SessionBindingStore;
  readonly capture: TerminalCaptureHost;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  readonly runtimeFor: (sessionId: string) => object | undefined;
  /** Startup pane kill switch (#1641); defaults true for standalone fixture callers. */
  readonly enabled?: () => boolean;
  /** The person's setting alone, so an ack does not blame it for disabled authentication (T1b). */
  readonly turnedOff?: () => boolean;
}
interface Authority {
  readonly connection: Connection;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly epoch: string;
  readonly proxy: SecurePushAuthority | null;
  readonly session: ManagedSession;
  /** The launch the view was opened against (A3a), compared by reference. */
  readonly sessionRuntime: SessionRuntime;
  readonly terminal: TerminalHandle;
  readonly attachment: object;
  readonly runtime: object;
  readonly context: TerminalCaptureContext;
  readonly binding: TerminalViewBinding;
}
interface Record {
  authority: Authority;
  readonly view: TerminalCaptureView;
  readonly slot: TerminalSendSlot;
  unsubscribe: () => void;
  viewId: string;
  until: number;
  expiresAt: string;
  lastRead: number;
  historyHead?: TerminalHistoryPosition | undefined;
  historyBefore?: TerminalHistoryPosition | undefined;
  previousPage?: TerminalHistoryPosition | undefined;
  intent: TerminalIngress | null;
  borrowing: boolean;
  inputPending: number;
  inputFrameTokens: number;
  inputByteTokens: number;
  inputTokenAt: number;
  state: 'open' | 'receipt' | 'retired';
  reason: TerminalViewRefusalCode | 'closed';
}
type Response = Exclude<TerminalViewMessage, TerminalViewRequest>;
const INPUT_PENDING_LIMIT = 4;
const INPUT_FRAME_CAPACITY = 32;
const INPUT_FRAME_REFILL_PER_SEC = 30;
const INPUT_BYTE_CAPACITY = 4096;
const INPUT_BYTE_REFILL_PER_SEC = 4096;
const grantWasBusy = (error: unknown, entered: boolean): boolean =>
  !entered && error instanceof InterprocessFileLockError && error.retryable;
const sameBinding = (a: TerminalViewBinding, b: TerminalViewBinding) =>
  a.harness === b.harness && a.harnessSessionId === b.harnessSessionId;
// The exact connection owns an immutable Relay descriptor, checked inside actor().
const sameActor = (a: Authority, b: Authority) =>
  a.connection === b.connection &&
  a.publicKey === b.publicKey &&
  a.fingerprint === b.fingerprint &&
  a.epoch === b.epoch &&
  a.session === b.session &&
  a.sessionRuntime === b.sessionRuntime &&
  a.terminal === b.terminal &&
  a.attachment === b.attachment &&
  a.runtime === b.runtime &&
  a.context === b.context;
const samePosition = (a: TerminalHistoryPosition, b: TerminalHistoryPosition | undefined) =>
  a.generation === b?.generation && a.before === b.before;
const correlation = (ingress: TerminalIngress): TerminalCorrelation =>
  ingress.kind === 'request'
    ? {
        id: ingress.request.id,
        sessionId: ingress.request.sessionId,
        operation: ingress.request.type,
      }
    : ingress.correlation;
const envelope = (request: TerminalCorrelation) => ({
  id: randomUUID(),
  timestamp: new Date().toISOString(),
  sessionId: request.sessionId,
  requestId: request.id,
});

export class TerminalViewService {
  // Only real ledger-admitted views enter this map, including short-lived receipts.
  private readonly records = new Map<Connection, Record>();
  private readonly timer: ReturnType<typeof setInterval>;
  private grantHeld = false;
  private closed = false;

  constructor(private readonly host: TerminalViewServiceHost) {
    this.timer = setInterval(() => this.maintain(), 250);
    this.timer.unref();
  }

  private get isEnabled(): boolean {
    return !this.closed && (this.host.enabled?.() ?? true);
  }

  /**
   * Why nobody can see this session's terminal, for its `hello_ack` (T1b). It names only what this
   * process knows for sure, and nothing about the connection that asks.
   */
  whyUnavailable(sessionId: string): TerminalUnavailable | undefined {
    const session = this.host.sessions.getSession(sessionId);
    if (this.closed || !session?.runtime.isRunning) return undefined;
    if (session.terminal === undefined) return 'no_terminal';
    if (this.host.turnedOff?.() === true) return 'off';
    if (this.host.capture.contextFor(sessionId)) return undefined;
    return this.host.capture.whyMissing(sessionId);
  }

  private direct(id: string): Connection | undefined {
    const adapter = this.host.directAdapter();
    return adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : undefined;
  }

  private grant<T>(key: string, effect: (epoch: string | null) => T, migrate = false): T {
    if (this.grantHeld) throw new Error('Terminal authority unavailable');
    // Every attempt is nonblocking. Only a known refusal before the guarded callback
    // may leave one first-time intent; an entered operation is never replayed.
    return this.host.identityStore.withAuthorizationEpochNonblocking(
      key,
      (epoch) => {
        this.grantHeld = true;
        try {
          return effect(epoch);
        } finally {
          this.grantHeld = false;
        }
      },
      migrate,
    );
  }

  private actor(
    connection: Connection,
    sessionId: string,
    epoch: string | null,
    look = false,
  ): Authority | null {
    const session = this.host.sessions.getSessionForConnection(connection.id);
    // Narrowed first (A3a): a session without a terminal has no capture to resolve, so neither
    // the capture context nor the producer runtime is read for it.
    if (!session || session.sessionId !== sessionId || session.terminal === undefined) return null;
    const identity = look
      ? connectionDeviceIdentity(connection, epoch)
      : connectionDeviceIdentityInsideLock(connection, epoch, this.host.relayAuthority);
    const attachment = this.host.sessions.getAttachmentToken(connection.id);
    const runtime = this.host.runtimeFor(sessionId);
    const context = this.host.capture.contextFor(sessionId);
    const binding = this.host.bindings.getIdentity(sessionId);
    if (
      !this.isEnabled ||
      !epoch ||
      !identity ||
      !connection.isConnected ||
      (identity.proxy
        ? !connection.terminalRelayChild
        : !isProtectedDirectTerminalTransport(connection)) ||
      this.direct(connection.id) !== connection ||
      !session.runtime.isRunning ||
      !attachment ||
      !runtime ||
      !context ||
      !binding?.harnessSessionId ||
      // Only PTY-backed harnesses with a live terminal reach here; any session without a
      // terminal already returned null at the A3a check above.
      (binding.harness !== 'claude' && binding.harness !== 'codex' && binding.harness !== 'agy')
    )
      return null;
    return {
      connection,
      ...identity,
      epoch,
      session,
      sessionRuntime: session.runtime,
      terminal: session.terminal,
      attachment,
      runtime,
      context,
      binding: { harness: binding.harness, harnessSessionId: binding.harnessSessionId },
    };
  }

  isAvailable(connectionId: string, heldEpoch?: string | null): boolean {
    try {
      const connection = this.direct(connectionId);
      const key = connection ? connectionDeviceKey(connection) : null;
      const session = this.host.sessions.getSessionForConnection(connectionId);
      if (!this.isEnabled || !connection || !key || !session) return false;
      if (heldEpoch !== undefined) {
        return this.actor(connection, session.sessionId, heldEpoch) !== null;
      }
      const epoch = readConnectionAuthorizationEpoch(
        connection,
        this.host.identityStore,
        this.host.relayAuthority,
      );
      return this.actor(connection, session.sessionId, epoch, true) !== null;
    } catch {
      return false;
    }
  }

  private current(
    record: Record,
    epoch: string | null,
    look = false,
  ): TerminalViewRefusalCode | null {
    const a = record.authority;
    const next = this.actor(a.connection, a.session.sessionId, epoch, look);
    if (!next || !sameActor(a, next)) return 'unavailable';
    return sameBinding(a.binding, next.binding) ? null : 'binding_changed';
  }

  private admit(authority: Authority): Record | null {
    const device = createHash('sha256')
      .update(Buffer.from(authority.publicKey, 'base64'))
      .digest('hex');
    const view = authority.context.reserveView(device, authority.connection.id);
    const transport = authority.connection.terminalTransport();
    if (!transport) {
      view.retire();
      return null;
    }
    const record: Record = {
      authority,
      view,
      // Ordered native WebSocket pong and drain also prove completion on plain WS.
      slot: new TerminalSendSlot(transport, 'tls-receipt'),
      unsubscribe: () => {},
      viewId: '',
      // Admission already owns a control record while its first native job is queued.
      // Maintenance may run before that job; the original one-second lifetime starts here.
      until: performance.now() + 1000,
      expiresAt: '',
      lastRead: Number.NEGATIVE_INFINITY,
      intent: null,
      borrowing: false,
      inputPending: 0,
      inputFrameTokens: INPUT_FRAME_CAPACITY,
      inputByteTokens: INPUT_BYTE_CAPACITY,
      inputTokenAt: performance.now(),
      state: 'receipt',
      reason: 'unavailable',
    };
    const unsubscribe = authority.connection.observeNativeSocket({
      drain: () => {
        record.slot.nativeDrained();
        this.wake(record.authority.context);
      },
      pong: (data) => {
        record.slot.nativePong(data);
        this.wake(record.authority.context);
      },
      closed: () => {
        record.slot.nativeClosed();
        this.retire(record);
      },
      retire: () => this.retire(record),
    });
    if (!unsubscribe) {
      view.retire();
      return null;
    }
    record.unsubscribe = unsubscribe;
    this.records.set(authority.connection, record);
    return record;
  }

  private sendControl(connection: Connection, message: Response): boolean {
    return connection.sendTerminalControl(encodeTerminalViewFrame(message));
  }

  private consumeInputBudget(record: Record, byteLength: number, nowMs: number): boolean {
    const elapsedSec = Math.max(0, (nowMs - record.inputTokenAt) / 1000);
    record.inputFrameTokens = Math.min(
      INPUT_FRAME_CAPACITY,
      record.inputFrameTokens + elapsedSec * INPUT_FRAME_REFILL_PER_SEC,
    );
    record.inputByteTokens = Math.min(
      INPUT_BYTE_CAPACITY,
      record.inputByteTokens + elapsedSec * INPUT_BYTE_REFILL_PER_SEC,
    );
    record.inputTokenAt = nowMs;
    if (
      record.inputPending >= INPUT_PENDING_LIMIT ||
      record.inputFrameTokens < 1 ||
      record.inputByteTokens < byteLength
    )
      return false;
    record.inputFrameTokens -= 1;
    record.inputByteTokens -= byteLength;
    record.inputPending += 1;
    return true;
  }

  private hasDirectGrant(record: Record): boolean {
    try {
      const a = record.authority;
      if (
        !this.isEnabled ||
        !a.connection.isConnected ||
        this.direct(a.connection.id) !== a.connection
      )
        return false;
      const epoch = readConnectionAuthorizationEpoch(
        a.connection,
        this.host.identityStore,
        this.host.relayAuthority,
      );
      if (!epoch || epoch !== a.epoch) return false;
      const identity = connectionDeviceIdentity(a.connection, epoch);
      return (
        identity !== null &&
        identity.publicKey === a.publicKey &&
        identity.fingerprint === a.fingerprint &&
        !identity.proxy &&
        isProtectedDirectTerminalTransport(a.connection)
      );
    } catch {
      return false;
    }
  }

  private handleInput(
    connection: Connection,
    key: string,
    ingress: TerminalIngress,
    request: TerminalCorrelation,
  ): void {
    const record = this.records.get(connection);
    const sendInputRefusal = (code: TerminalViewRefusalCode): void => {
      this.sendControl(connection, {
        ...envelope(request),
        type: 'session_terminal_refused',
        operation: request.operation,
        code,
      });
    };
    let grantEntered = false;
    let queued:
      | {
          readonly record: Record;
          readonly authority: Authority;
          readonly bytes: Uint8Array;
          readonly viewId: string;
        }
      | undefined;
    try {
      this.grant(key, (epoch) => {
        grantEntered = true;
        const authority = this.actor(connection, request.sessionId, epoch);
        if (!authority) {
          if (record) this.retire(record);
          this.refuseRelay(connection, request, 'unavailable');
          return;
        }
        if (ingress.kind === 'malformed') {
          if (connection.terminalRelayChild) {
            this.refuseRelay(connection, request, 'malformed');
          } else if (record && record.state === 'open' && sameActor(record.authority, authority)) {
            sendInputRefusal('malformed');
          }
          return;
        }
        if (!record) {
          sendInputRefusal('unavailable');
          return;
        }
        if (record.state === 'retired' || !sameActor(record.authority, authority)) {
          this.retire(record);
          this.refuseRelay(connection, request, 'busy');
          return;
        }
        const message = ingress.request;
        if (message.type !== 'session_terminal_input') return;
        if (record.viewId === '' || message.viewId !== record.viewId) {
          sendInputRefusal('unavailable');
          return;
        }
        if (!sameBinding(record.authority.binding, authority.binding)) {
          this.receipt(record, 'binding_changed');
          sendInputRefusal('binding_changed');
          return;
        }
        if (record.view.retired || !record.authority.context.available) {
          this.retire(record);
          sendInputRefusal('unavailable');
          return;
        }
        const nowMs = performance.now();
        if (record.state === 'open' && nowMs >= record.until) {
          this.receipt(record, 'expired');
        }
        if (record.state === 'receipt') {
          sendInputRefusal(record.reason === 'closed' ? 'unavailable' : record.reason);
          return;
        }
        const bytes = decodeTerminalInputData(message.data);
        if (bytes === null) {
          sendInputRefusal('malformed');
          return;
        }
        if (!this.consumeInputBudget(record, bytes.byteLength, nowMs)) {
          sendInputRefusal('busy');
          return;
        }
        queued = { record, authority, bytes, viewId: message.viewId };
      });
    } catch (error) {
      if (grantWasBusy(error, grantEntered)) {
        if (connection.terminalRelayChild) {
          this.refuseRelay(connection, request, 'busy');
        } else if (record && record.state === 'open') {
          try {
            const lookEpoch = readConnectionAuthorizationEpoch(
              connection,
              this.host.identityStore,
              this.host.relayAuthority,
            );
            if (this.current(record, lookEpoch, true) === null) sendInputRefusal('busy');
          } catch {
            // Stay silent on direct peers if read-only authority lookup fails.
          }
        }
        return;
      }
      if (record) this.retire(record);
      this.refuseRelay(connection, request, 'unavailable');
      return;
    }
    if (!queued) return;
    this.commitInput(queued.record, queued.authority, request, queued.viewId, queued.bytes);
  }

  private commitInput(
    record: Record,
    authority: Authority,
    request: TerminalCorrelation,
    viewId: string,
    bytes: Uint8Array,
  ): void {
    const connection = authority.connection;
    const sendInputRefusal = (code: TerminalViewRefusalCode): void => {
      this.sendControl(connection, {
        ...envelope(request),
        type: 'session_terminal_refused',
        operation: request.operation,
        code,
      });
    };
    let enteredCommit = false;
    let replied = false;
    const releasePending = () => {
      record.inputPending = Math.max(0, record.inputPending - 1);
    };
    let pending: Promise<'written' | 'aborted'>;
    try {
      pending = authority.terminal.writeCommitted(
        bytes,
        (write) => {
          enteredCommit = true;
          let grantEntered = false;
          let wrote = false;
          try {
            return this.grant(authority.publicKey, (commitEpoch) => {
              grantEntered = true;
              const fault = this.current(record, commitEpoch);
              if (record.state === 'retired' || fault === 'unavailable') {
                this.retire(record);
                this.refuseRelay(connection, request, 'unavailable');
                replied = true;
                return false;
              }
              if (fault === 'binding_changed') {
                this.receipt(record, 'binding_changed');
                sendInputRefusal('binding_changed');
                replied = true;
                return false;
              }
              if (record.viewId === '' || record.viewId !== viewId) {
                sendInputRefusal('unavailable');
                replied = true;
                return false;
              }
              if (record.view.retired || !record.authority.context.available) {
                this.retire(record);
                sendInputRefusal('unavailable');
                replied = true;
                return false;
              }
              const nowMs = performance.now();
              if (record.state === 'open' && nowMs >= record.until) {
                this.receipt(record, 'expired');
              }
              if (record.state === 'receipt') {
                sendInputRefusal(record.reason === 'closed' ? 'unavailable' : record.reason);
                replied = true;
                return false;
              }
              write();
              wrote = true;
              this.sendControl(connection, {
                ...envelope(request),
                type: 'session_terminal_input_result',
                viewId,
                acceptedBytes: bytes.byteLength,
              });
              replied = true;
              return true;
            });
          } catch (error) {
            if (wrote) {
              replied = true;
              return true;
            }
            if (grantWasBusy(error, grantEntered)) {
              if (connection.terminalRelayChild) {
                this.refuseRelay(connection, request, 'busy');
              } else if (record.state === 'open') {
                try {
                  const lookEpoch = readConnectionAuthorizationEpoch(
                    connection,
                    this.host.identityStore,
                    this.host.relayAuthority,
                  );
                  if (this.current(record, lookEpoch, true) === null) sendInputRefusal('busy');
                } catch {
                  // Stay silent on direct peers if read-only authority lookup fails.
                }
              }
              replied = true;
              return false;
            }
            this.retire(record);
            this.refuseRelay(connection, request, 'unavailable');
            replied = true;
            return false;
          }
        },
        'attach',
      );
    } catch {
      releasePending();
      const runtimeEnded = !authority.sessionRuntime.isRunning;
      if (runtimeEnded) this.retire(record);
      if (connection.terminalRelayChild) {
        this.refuseRelay(connection, request, 'unavailable');
      } else if (this.hasDirectGrant(record)) {
        sendInputRefusal('unavailable');
      }
      return;
    }
    void pending
      .then(
        (outcome) => {
          if (outcome === 'aborted' && !enteredCommit && !replied) {
            const runtimeEnded = !authority.sessionRuntime.isRunning;
            if (runtimeEnded) this.retire(record);
            if (connection.terminalRelayChild) {
              this.refuseRelay(connection, request, 'unavailable');
            } else if (this.hasDirectGrant(record)) {
              sendInputRefusal('unavailable');
            }
          }
        },
        () => {
          if (!replied) {
            const runtimeEnded = !authority.sessionRuntime.isRunning;
            if (runtimeEnded) this.retire(record);
            if (connection.terminalRelayChild) {
              this.refuseRelay(connection, request, 'unavailable');
            } else if (this.hasDirectGrant(record)) {
              sendInputRefusal('unavailable');
            }
          }
        },
      )
      .finally(releasePending);
  }

  private refuseRelay(
    connection: Connection,
    request: TerminalCorrelation,
    code: TerminalViewRefusalCode,
  ): void {
    if (connection.terminalRelayChild) connection.send(terminalRefusal(request, code));
  }

  handle(connectionId: string, ingress: TerminalIngress): void {
    const request = correlation(ingress);
    const connection = this.direct(connectionId);
    const key = connection && connectionDeviceKey(connection);
    if (!connection || !key || !this.isEnabled) {
      if (connection) {
        this.refuseRelay(connection, request, 'unavailable');
        const existing = this.records.get(connection);
        if (existing) this.retire(existing);
      }
      return;
    }
    if (request.operation === 'session_terminal_input') {
      this.handleInput(connection, key, ingress, request);
      return;
    }
    let record = this.records.get(connection);
    let grantEntered = false;
    try {
      this.grant(
        key,
        (epoch) => {
          grantEntered = true;
          const authority = this.actor(connection, request.sessionId, epoch);
          if (!authority) {
            if (record) this.retire(record);
            this.refuseRelay(connection, request, 'unavailable');
            return;
          }
          if (record && (record.state === 'retired' || !sameActor(record.authority, authority))) {
            this.retire(record);
            this.refuseRelay(connection, request, 'busy');
            return; // Never attach old ownership to a fresh grant/runtime/attachment.
          }
          if (!record) {
            try {
              record = this.admit(authority) ?? undefined;
            } catch (error) {
              if (!(error instanceof TerminalReservationError)) throw error;
              this.refuseRelay(connection, request, error.code);
              return;
            }
          }
          if (!record) {
            this.refuseRelay(connection, request, 'unavailable');
            return;
          }
          if (
            authority.proxy &&
            ingress.kind === 'request' &&
            ingress.request.type === 'session_terminal_close'
          ) {
            const close = ingress.request;
            const fault = this.current(record, epoch);
            if (fault || close.viewId !== record.viewId || !record.viewId) {
              this.refuseRelay(connection, request, fault ?? 'unavailable');
            } else {
              this.retire(record);
              connection.send({
                ...envelope(request),
                type: 'session_terminal_closed',
                viewId: close.viewId,
              });
            }
            return;
          }
          if (
            ingress.kind === 'request' &&
            ingress.request.type === 'session_terminal_close' &&
            ingress.request.viewId === record.viewId &&
            record.viewId !== ''
          ) {
            // Closing cancels a held read even when its reply cannot yet be sent.
            // An already scheduled read also sees this state before any native effect.
            record.intent = null;
            if (record.state === 'open') this.receipt(record, 'closed');
          }
          if (record.slot.busy || record.intent !== null || this.modelBorrowed(record)) {
            this.hold(record, ingress);
            return;
          }
          if (authority.proxy && request.operation === 'session_terminal_open') {
            // Open emits control only, but still requires a settled model and a real view.
            const frame = record.view.borrow();
            if (!frame) {
              const live = !record.view.retired && authority.context.available;
              if (!live) this.retire(record);
              this.refuseRelay(connection, request, live ? 'busy' : 'unavailable');
              return;
            }
            try {
              const response = this.response(record, ingress, frame, null);
              if (
                response.type === 'session_terminal_opened' ||
                response.type === 'session_terminal_refused'
              )
                connection.send(response);
            } finally {
              frame.release();
            }
            return;
          }
          this.schedule(record, ingress);
        },
        record === undefined && !connection.structuredChatProxyAuthority,
      );
    } catch (error) {
      if (grantWasBusy(error, grantEntered)) {
        if (connection.terminalRelayChild) {
          this.refuseRelay(connection, request, 'busy');
          return;
        }
        if (record) {
          if (
            ingress.kind === 'request' &&
            ingress.request.type === 'session_terminal_close' &&
            ingress.request.viewId === record.viewId &&
            record.viewId !== ''
          )
            this.retire(record); // Closing cannot leave a held read waiting for later authority.
          else this.hold(record, ingress);
        }
        return; // No admitted view means no pre-admission queue or optional reply.
      }
      if (record) this.retire(record);
      this.refuseRelay(connection, request, 'unavailable');
      // No view/native capacity means no optional reply, ACK, generic queue or connection close.
    }
  }

  private hold(record: Record, ingress: TerminalIngress): void {
    if (record.authority.proxy) {
      this.refuseRelay(record.authority.connection, correlation(ingress), 'busy');
      return;
    }
    if (
      record.state !== 'retired' &&
      record.intent === null &&
      ingress.kind === 'request' &&
      ingress.request.type !== 'session_terminal_open' &&
      ingress.request.viewId === record.viewId &&
      record.viewId !== ''
    )
      record.intent = ingress;
  }

  private modelBorrowed(record: Record): boolean {
    for (const other of this.records.values())
      if (other.authority.context === record.authority.context && other.borrowing) return true;
    return false;
  }

  private wake(context: TerminalCaptureContext): void {
    for (const record of this.records.values())
      if (record.authority.context === context) this.advance(record);
  }

  private schedule(owned: Record, ingress: TerminalIngress): void {
    // Only bounded request metadata survives until this first scheduling attempt.
    const connection = owned.authority.connection;
    const request = correlation(ingress);
    const scheduled = owned.slot.schedule((deliver) => {
      let grantEntered = false;
      let answered = false;
      const refuse = (code: TerminalViewRefusalCode) => {
        answered = true;
        this.refuseRelay(connection, request, code);
      };
      try {
        this.grant(owned.authority.publicKey, (currentEpoch) => {
          grantEntered = true;
          const fault = this.current(owned, currentEpoch);
          if (owned.state === 'retired' || fault === 'unavailable') {
            refuse('unavailable');
            this.retire(owned);
            return;
          }
          const frame = owned.view.borrow();
          if (!frame) {
            // Lost quota ownership or suspension retires the view; a live unretired view
            // and original context with no frame is temporary parser/model/ledger pressure.
            if (!owned.view.retired && owned.authority.context.available) {
              answered = owned.authority.proxy !== null;
              this.hold(owned, ingress);
            } else {
              refuse('unavailable');
              this.retire(owned);
            }
            return;
          }
          owned.borrowing = true;
          // The model has one frame owner. Put this served view behind readers
          // already waiting so a repeated read cannot monopolize native turns.
          if (this.records.get(owned.authority.connection) === owned) {
            this.records.delete(owned.authority.connection);
            this.records.set(owned.authority.connection, owned);
          }
          let finished = false;
          const finish = (uncertain: boolean) => {
            if (finished) return;
            finished = true;
            owned.borrowing = false;
            if (uncertain) frame.quarantine();
            else frame.release();
            this.wake(owned.authority.context);
          };
          let entered = false;
          try {
            const response = this.response(owned, ingress, frame, fault);
            answered = true;
            // Relay refusals carry no screen and never have a native receipt behind them.
            if (owned.authority.proxy && response.type === 'session_terminal_refused') {
              connection.send(response);
              return;
            }
            entered = true;
            const outcome = deliver({
              message: response,
              release: () => finish(false),
              quarantine: () => finish(true),
            });
            if (outcome === 'unavailable' && owned.authority.proxy) {
              refuse('busy');
            }
          } finally {
            if (!entered) finish(false);
          }
        });
      } catch (error) {
        if (grantWasBusy(error, grantEntered)) this.hold(owned, ingress);
        else {
          // A fault after native delivery or refusal cannot produce a second reply.
          if (!answered) refuse('unavailable');
          this.retire(owned);
        }
      }
      return undefined;
    });
    if (!scheduled) this.refuseRelay(connection, request, 'busy');
  }

  private advance(record: Record): void {
    this.cleanup(record);
    if (
      record.state === 'retired' ||
      record.slot.busy ||
      !record.intent ||
      this.modelBorrowed(record)
    )
      return;
    const intent = record.intent;
    record.intent = null;
    this.schedule(record, intent);
  }

  private response(
    record: Record,
    ingress: TerminalIngress,
    frame: BorrowedTerminalFrame,
    authorityFault: TerminalViewRefusalCode | null,
  ): Response {
    const request = correlation(ingress);
    const header = envelope(request);
    const time = performance.now();
    const refuse = (code: TerminalViewRefusalCode): Response => ({
      ...header,
      type: 'session_terminal_refused',
      operation: request.operation,
      code,
    });
    if (authorityFault) {
      this.receipt(record, authorityFault);
      return refuse(authorityFault);
    }
    if (ingress.kind === 'malformed') {
      this.receipt(record, 'malformed');
      return refuse('malformed');
    }
    const message = ingress.request;
    if (message.type === 'session_terminal_open') {
      if (!sameBinding(message.binding, record.authority.binding)) {
        this.receipt(record, 'binding_changed');
        return refuse('binding_changed');
      }
      let id: string;
      do {
        id = randomBytes(16).toString('base64url');
      } while ([...this.records.values()].some((other) => other.viewId === id));
      record.viewId = id;
      record.until = time + 300000;
      record.expiresAt = new Date(Date.now() + 300000).toISOString();
      // A new lease ID reuses this charged connection view and its read throttle.
      record.state = 'open';
      record.historyHead = undefined;
      record.historyBefore = undefined;
      record.previousPage = undefined;
      return {
        ...header,
        type: 'session_terminal_opened',
        viewId: id,
        expiresAt: record.expiresAt,
      };
    }
    if (message.viewId !== record.viewId) return refuse('unavailable');
    if (record.state === 'open' && time >= record.until) this.receipt(record, 'expired');
    if (record.state === 'receipt')
      return record.reason === 'closed' && message.type === 'session_terminal_close'
        ? { ...header, type: 'session_terminal_closed', viewId: record.viewId }
        : refuse(record.reason === 'closed' ? 'unavailable' : record.reason);
    if (message.type === 'session_terminal_close') {
      this.receipt(record, 'closed');
      return { ...header, type: 'session_terminal_closed', viewId: record.viewId };
    }
    if (message.type === 'session_terminal_input') return refuse('unavailable');
    if (!record.authority.proxy && time - record.lastRead < 500) return refuse('busy');
    record.lastRead = time;
    const { revision, snapshot } = frame;
    if (message.type === 'session_terminal_read_history') {
      const position = message.position;
      if (
        ![record.historyHead, record.historyBefore, record.previousPage].some((issued) =>
          samePosition(position, issued),
        )
      )
        return refuse('malformed');
      const page = frame.page(position);
      if (!page) return refuse('busy');
      record.previousPage = position;
      if (page.earlier)
        record.historyBefore = { generation: position.generation, before: page.start };
      else record.historyBefore = undefined;
      return {
        ...header,
        type: 'session_terminal_history_page',
        viewId: record.viewId,
        position,
        start: page.start,
        columns: page.columns,
        earlier: page.earlier,
        expired: page.expired,
        lines: page.lines,
      };
    }
    if (message.afterRevision !== null && message.afterRevision > revision)
      return refuse('malformed');
    if (message.afterRevision === revision)
      return { ...header, type: 'session_terminal_unchanged', viewId: record.viewId, revision };
    if (message.type === 'session_terminal_read_styled') {
      const lines = frame.picture();
      if (!lines) return refuse('unsupported_screen');
      const history = frame.historyPosition();
      record.historyHead = history;
      return {
        ...header,
        ...snapshot,
        type: 'session_terminal_styled_snapshot',
        viewId: record.viewId,
        revision,
        lines,
        history,
      };
    }
    return {
      ...header,
      ...snapshot,
      type: 'session_terminal_snapshot',
      viewId: record.viewId,
      revision,
    };
  }

  private receipt(record: Record, reason: Record['reason']): void {
    if (record.state !== 'receipt') record.until = performance.now() + 1000;
    // An initial control-only record keeps its original admission deadline.
    record.state = 'receipt';
    record.reason = reason;
  }

  private retire(record: Record): void {
    record.state = 'retired';
    record.intent = null;
    record.slot.retire();
    record.view.retire();
    this.cleanup(record);
  }

  private cleanup(record: Record): void {
    if (record.state !== 'retired' || record.slot.busy) return;
    record.unsubscribe();
    if (this.records.get(record.authority.connection) === record)
      this.records.delete(record.authority.connection);
  }

  private maintain(): void {
    for (const record of this.records.values()) {
      try {
        if (record.state !== 'retired') {
          const epoch = readConnectionAuthorizationEpoch(
            record.authority.connection,
            this.host.identityStore,
            this.host.relayAuthority,
          );
          const fault = this.current(record, epoch, true);
          if (fault) {
            this.retire(record);
            continue;
          }
          if (performance.now() >= record.until) {
            if (record.state === 'open') this.receipt(record, 'expired');
            else this.retire(record);
          }
        }
      } catch {
        this.retire(record);
      }
      this.advance(record);
    }
  }

  forgetConnection(id: string): void {
    for (const record of this.records.values())
      if (record.authority.connection.id === id) this.retire(record);
  }
  forgetSession(id: string): void {
    for (const record of this.records.values())
      if (record.authority.session.sessionId === id) this.retire(record);
  }
  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const record of this.records.values()) this.retire(record);
  }
}
