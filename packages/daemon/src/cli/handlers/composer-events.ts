/**
 * `composer_submit_request` for every harness (ADR 0053): who may send, for how long that holds, and
 * who learns the outcome. `SessionComposer` decides when a message goes out, and a driver writes it.
 *
 * One authority is captured when a request is admitted. It is compared again in the synchronous step
 * of each write and of each result, under the device's grant lock when the sender has a device key.
 */
import { isIP } from 'node:net';
import type {
  ComposerClearRequest,
  ComposerClearResult,
  ComposerModelSelectionMode,
  ComposerSubmitOutcome,
  ComposerSubmitRequest,
  ComposerSubmitResult,
  ComposerSupport,
  UUID,
} from '@remi/shared';
import { SESSION_CONTROLS_CAPABILITY, isHarnessId, sameComposerBinding } from '@remi/shared';
import { WebSocketAdapter } from '../../adapters/websocket-adapter';
import type { IdentityStore } from '../../auth/identity-store';
import {
  type ConnectionDeviceIdentity,
  connectionDeviceIdentity,
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../../auth/relay-chat-authority';
import { type QueuedSend, type SessionComposer, composerOf } from '../../composer/index';
import {
  ComposerClearSequence,
  ComposerSequence,
  composerClearResult,
  composerResult,
} from '../../harness/submission-sequence';
import type { InputOutcome, RegisteredHarnessSession, SessionRuntime } from '../../harness/types';
import type { SecurePushStore } from '../../notifications/secure-push-store';
import {
  type ReadSessionChoices,
  type composerCatalogOwner,
  selectionIsListed,
} from '../../profiles/session-choices';
import type { Connection } from '../../server/connection';
import { isLoopbackAddress } from '../../server/peer-helpers';
import type { SessionBindingStore } from '../../session/session-binding-store';
import type { ManagedSession, SessionRegistry } from '../../session/session-registry';
import { InterprocessFileLockError } from '../../storage/interprocess-file-lock';
import type { ImageReservation } from '../../tunnel/image-insertion-lease';
import type { ImageStagingService } from '../../tunnel/image-staging-service';

const MAX_CONNECTIONS = 128;
const MAX_SESSIONS = 64;
/** Requests of one connection that are not answered yet. Clients send one at a time. */
const MAX_PENDING = 32;
/** Another process can hold the grant's lock for a moment, which is no revocation. */
const LOCK_WAIT_MS = 1000;

export interface ComposerServiceHost {
  /** The daemon's own setting. That a connection has no authenticator never says so. */
  readonly authEnabled: boolean;
  readonly modelCatalog?: {
    readonly owner: (
      sessionId: UUID,
      harness: Parameters<typeof composerCatalogOwner>[2],
      conversationId: string | null,
    ) => ReturnType<typeof composerCatalogOwner>;
    readonly choices: ReadSessionChoices;
  };
  readonly identityStore: IdentityStore;
  readonly relayAuthority?: SecurePushStore;
  readonly sessions: SessionRegistry;
  readonly bindings: SessionBindingStore;
  readonly harnessFor: (sessionId: UUID) => RegisteredHarnessSession | undefined;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  readonly images?: () => ImageStagingService | undefined;
  /** Whether this connection may upload images at all. Absent: any that may send. */
  readonly mayUpload?: (connectionId: UUID) => boolean;
  /**
   * A delegated worker's inbox (M1): the human send runs in the inbox's turn order and sets its
   * `human_active` latch first. Absent, the send runs as it is.
   */
  readonly humanChat?: <T>(
    effect: () => Promise<T>,
  ) => Promise<T | { outcome: 'refused'; code: 'busy' }>;
  /** Test seam for exercising other queue policies. */
  readonly composerFor?: (session: RegisteredHarnessSession) => SessionComposer;
}

export type ControlsUpdateCaptureResult =
  | {
      readonly kind: 'ok';
      readonly authority: NonNullable<ReturnType<SessionComposerService['captureSessionAction']>>;
      readonly harness: import('@remi/shared').HarnessId;
      readonly binding: string;
      readonly owner: { readonly id: string; readonly revision: string | undefined };
      readonly readChoices: () => ReturnType<ReadSessionChoices>;
      readonly isOwnerCurrent: () => boolean;
    }
  | {
      readonly kind: 'refused';
      readonly code: 'not_attached' | 'unsupported';
      readonly reason: string;
      readonly commit: (effect: () => void) => boolean;
    }
  | {
      readonly kind: 'suppress';
    };

/** `signed`: a device over its own socket. `relay`: a hub's proved child socket. `local`: no auth. */
type Route = 'signed' | 'relay' | 'local';

interface Authority {
  readonly connection: Connection;
  readonly route: Route;
  /** Null only on `local`. */
  readonly device: (ConnectionDeviceIdentity & { readonly grant: string }) | null;
  readonly session: ManagedSession;
  readonly runtime: SessionRuntime;
  readonly attachment: object;
  readonly composer: SessionComposer;
  readonly takesImages: boolean;
  /** The driver's context: another link, conversation or program has another one. */
  readonly context: object;
  readonly harness: string;
  readonly harnessSessionId: string | null;
}

interface Queued {
  readonly id: string;
  readonly authority: Authority;
  readonly send: QueuedSend;
  readonly hasImages: boolean;
  /** The connection closed and the send outlives it: its connection and attachment count no more. */
  detached: boolean;
}

/** What one connection has sent that is not answered yet. */
interface Arrivals {
  readonly pending: Set<Pick<ComposerSubmitRequest, 'sessionId' | 'seq'>>;
  readonly clearing: Set<Pick<ComposerClearRequest, 'sessionId' | 'seq'>>;
  /** The capture before the next one: requests keep the order they arrived in. */
  last: Promise<unknown>;
}

interface Pair {
  readonly sequence: ComposerSequence;
  authority: Authority | null;
  clear?: { readonly sequence: ComposerClearSequence; authority: Authority | null };
}

const UNAVAILABLE = { outcome: 'refused', code: 'unavailable' } as const;
const UNKNOWN = { outcome: 'uncertain', code: 'delivery_unknown' } as const;
const refused = (
  code: 'unsupported' | 'attachment_unavailable' | 'binding_changed' | 'unavailable',
) => ({ outcome: 'refused', code }) as const;

/** What a sender may learn after its authority is gone: nothing about the session or its turn. */
function reduced(outcome: ComposerSubmitOutcome): ComposerSubmitOutcome {
  if (outcome.outcome === 'refused') return UNAVAILABLE;
  return outcome.outcome === 'uncertain' && outcome.code === 'partial_input'
    ? { outcome: 'uncertain', code: 'partial_input' }
    : UNKNOWN;
}

export class SessionComposerService {
  // Never evict a live pair: forgetting its high-water mark would permit old input again.
  private readonly connections = new Map<UUID, Map<UUID, Pair>>();
  private readonly queued = new Set<Queued>();
  private readonly arrivals = new Map<UUID, Arrivals>();
  private closed = false;

  constructor(private readonly host: ComposerServiceHost) {}

  // --- What a session and a connection are told -------------------------------------------------

  /** A session row's `composer`: a fact about the session. Undefined for one that is not hosted. */
  supportOf(sessionId: UUID): ComposerSupport | undefined {
    const session = this.host.harnessFor(sessionId);
    if (session === undefined) return undefined;
    return {
      input: session.input !== undefined,
      attachments:
        session.input?.takesImages === true &&
        this.host.authEnabled &&
        this.host.images?.() !== undefined,
    };
  }

  /** A `hello_ack`'s `composer`: the same, for this connection. */
  supportFor(connectionId: UUID, sessionId: UUID): ComposerSupport | undefined {
    const support = this.supportOf(sessionId);
    const connection = this.connection(connectionId);
    const route = connection && this.route(connection);
    if (support === undefined) return undefined;
    if (!route) return { input: false, attachments: false };
    return {
      input: support.input,
      attachments:
        support.attachments && route !== 'local' && this.host.mayUpload?.(connectionId) !== false,
    };
  }

  /** ADR 0056 route eligibility for mid-session model/effort controls (excludes `--no-auth` local). */
  controlsUpdateRouteEligible(connectionId: UUID): boolean {
    const connection = this.connection(connectionId);
    const route = connection && this.route(connection);
    if (!connection || !route || route === 'local' || connection.connectionMode === 'query')
      return false;
    if (
      route === 'signed' &&
      !connection.connectionClientCapabilities.includes(SESSION_CONTROLS_CAPABILITY)
    )
      return false;
    return true;
  }

  /** Whether this connection may send `session_controls_update_request` to `sessionId`. */
  canUpdateControlsFor(connectionId: UUID, sessionId: UUID): boolean {
    if (!this.controlsUpdateRouteEligible(connectionId)) return false;
    const session = this.host.sessions.getSessionForConnection(connectionId);
    const harness = this.host.harnessFor(sessionId);
    const identity = this.host.bindings.getIdentity(sessionId);
    if (
      !session ||
      session.sessionId !== sessionId ||
      !harness ||
      harness.runtime !== session.runtime ||
      !session.runtime.isRunning ||
      !harness.updateSessionControls ||
      harness.canUpdateSessionControls?.() !== true ||
      !identity ||
      identity.harnessSessionId === null ||
      !isHarnessId(identity.harness)
    )
      return false;
    try {
      return (
        this.host.modelCatalog?.owner(sessionId, identity.harness, identity.harnessSessionId) !==
        undefined
      );
    } catch {
      return false;
    }
  }

  /** Capture ADR 0055 authority and profile catalog ownership for `session_controls_update_request`. */
  captureControlsUpdate(connectionId: UUID, sessionId: UUID): ControlsUpdateCaptureResult {
    const connection = this.connection(connectionId);
    const route = connection && this.route(connection);
    if (!connection || !route) return { kind: 'suppress' };
    const isAuthorized = (): boolean => {
      if (!connection.isConnected) return false;
      if (route === 'local') return true;
      const epoch = readConnectionAuthorizationEpoch(
        connection,
        this.host.identityStore,
        this.host.relayAuthority,
      );
      return epoch !== null && connectionDeviceIdentity(connection, epoch) !== null;
    };
    if (!isAuthorized()) return { kind: 'suppress' };
    const authCommit = (effect: () => void): boolean => {
      if (!isAuthorized()) return false;
      effect();
      return true;
    };
    const session = this.host.sessions.getSessionForConnection(connectionId);
    if (connection.connectionMode === 'query' || !session || session.sessionId !== sessionId) {
      return {
        kind: 'refused',
        code: 'not_attached',
        reason: 'This connection is not attached to the requested session.',
        commit: authCommit,
      };
    }
    if (
      route === 'local' ||
      (route === 'signed' &&
        !connection.connectionClientCapabilities.includes(SESSION_CONTROLS_CAPABILITY))
    ) {
      return {
        kind: 'refused',
        code: 'unsupported',
        reason: 'Session model updates require an authenticated session-controls connection.',
        commit: authCommit,
      };
    }
    const authority = this.captureSessionAction(connectionId, sessionId);
    if (!authority) {
      if (!isAuthorized()) return { kind: 'suppress' };
      return {
        kind: 'refused',
        code: 'not_attached',
        reason: 'The current attachment is unavailable.',
        commit: authCommit,
      };
    }
    const identity = this.host.bindings.getIdentity(sessionId);
    if (!identity || identity.harnessSessionId === null || !isHarnessId(identity.harness)) {
      return {
        kind: 'refused',
        code: 'not_attached',
        reason: 'The session binding is not ready.',
        commit: authority.commit,
      };
    }
    const catalog = this.host.modelCatalog;
    if (!catalog) {
      return {
        kind: 'refused',
        code: 'unsupported',
        reason: 'Model catalog is unavailable for this session.',
        commit: authority.commit,
      };
    }
    const harness = identity.harness;
    const binding = identity.harnessSessionId;
    let owner: ReturnType<typeof catalog.owner>;
    try {
      owner = catalog.owner(sessionId, harness, binding);
    } catch {
      owner = undefined;
    }
    if (!owner) {
      return {
        kind: 'refused',
        code: 'unsupported',
        reason: 'Model catalog owner is unavailable for this session.',
        commit: authority.commit,
      };
    }
    return {
      kind: 'ok',
      authority,
      harness,
      binding,
      owner,
      readChoices: () => catalog.choices(owner.id, harness),
      isOwnerCurrent: () => {
        try {
          const current = catalog.owner(sessionId, harness, binding);
          return current?.id === owner.id && current.revision === owner.revision;
        } catch {
          return false;
        }
      },
    };
  }

  modelSelectionFor(connectionId: UUID, sessionId: UUID): ComposerModelSelectionMode | undefined {
    const connection = this.connection(connectionId);
    const route = connection && this.route(connection);
    const session = this.host.sessions.getSessionForConnection(connectionId);
    if (!connection || !route || route === 'local' || session?.sessionId !== sessionId)
      return undefined;
    if (
      route === 'signed' &&
      !connection.connectionClientCapabilities.includes(SESSION_CONTROLS_CAPABILITY)
    )
      return undefined;
    const facts = this.sessionFacts(session);
    if (
      facts &&
      facts.harnessSessionId !== null &&
      isHarnessId(facts.harness) &&
      facts.composer.modelSelectionMode === 'message'
    ) {
      try {
        return this.host.modelCatalog?.owner(sessionId, facts.harness, facts.harnessSessionId)
          ? 'message'
          : undefined;
      } catch {
        return undefined;
      }
    }
    return this.canUpdateControlsFor(connectionId, sessionId) ? 'thread' : undefined;
  }

  canClearFor(id: UUID): boolean {
    const connection = this.connection(id);
    const session = this.host.sessions.getSessionForConnection(id);
    if (!connection || !this.route(connection) || !session) return false;
    const harness = this.host.harnessFor(session.sessionId);
    return harness !== undefined && this.composerFor(harness).canClear;
  }

  // --- Who sends --------------------------------------------------------------------------------

  private connection(id: UUID): Connection | null {
    const adapter = this.host.directAdapter();
    const connection = adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : null;
    return connection?.isConnected ? connection : null;
  }

  /**
   * The same facts as at the upgrade, and no header. A connection without a device key is not a sign
   * that auth is off: a local peer that proved the capability token has none either.
   */
  private route(connection: Connection): Route | null {
    // Only a capability-proved loopback upgrade carries this descriptor.
    if (connection.structuredChatProxyAuthority) return 'relay';
    if (this.host.authEnabled) return connectionDeviceKey(connection) ? 'signed' : null;
    const peer = connection.connectionPeerAddress;
    return peer !== null && isIP(peer) !== 0 && isLoopbackAddress(peer) ? 'local' : null;
  }

  private composerFor(session: RegisteredHarnessSession): SessionComposer {
    return this.host.composerFor?.(session) ?? composerOf(session);
  }

  /** Inside the grant lock, except on `local`, which has none. */
  private authority(
    connection: Connection,
    route: Route,
    sessionId: UUID,
    grant: string | null,
    look = false,
  ): Authority | null {
    const actor =
      route === 'local'
        ? null
        : look
          ? connectionDeviceIdentity(connection, grant)
          : connectionDeviceIdentityInsideLock(connection, grant, this.host.relayAuthority);
    if (route !== 'local' && (!actor || !grant)) return null;
    const session = this.host.sessions.getSessionForConnection(connection.id);
    const attachment = this.host.sessions.getAttachmentToken(connection.id);
    if (!session || !attachment || session.sessionId !== sessionId) return null;
    const known = this.sessionFacts(session);
    return (
      known && {
        connection,
        route,
        device: actor && grant ? { ...actor, grant } : null,
        session,
        attachment,
        ...known,
      }
    );
  }

  private sessionFacts(session: ManagedSession) {
    const harness = this.host.harnessFor(session.sessionId);
    const identity = this.host.bindings.getIdentity(session.sessionId);
    if (
      harness?.input === undefined ||
      harness.runtime !== session.runtime ||
      !session.runtime.isRunning ||
      !identity
    )
      return null;
    const composer = this.composerFor(harness);
    const context = composer.context();
    return (
      context && {
        runtime: session.runtime,
        composer,
        takesImages: harness.input.takesImages,
        context,
        harness: identity.harness as string,
        harnessSessionId: identity.harnessSessionId,
      }
    );
  }

  /** A device's operation under its grant lock. Throws while another process holds the lock. */
  private locked<T>(
    device: string | null,
    operation: (grant: string | null) => T,
    migrate = false,
  ): T {
    return device === null
      ? operation(null)
      : this.host.identityStore.withAuthorizationEpochNonblocking(device, operation, migrate);
  }

  /** The wait counts from the arrival, so requests that came together share one and not a chain. */
  private capture(connection: Connection, route: Route, sessionId: UUID, arrivals: Arrivals) {
    const device = route === 'local' ? null : connectionDeviceKey(connection);
    const arrived = performance.now();
    const captured = arrivals.last.then(() =>
      this.patiently(
        connection,
        () => {
          const grant =
            device === null
              ? null
              : readConnectionAuthorizationEpoch(
                  connection,
                  this.host.identityStore,
                  this.host.relayAuthority,
                );
          if (grant || route !== 'signed')
            return this.authority(connection, route, sessionId, grant, true);
          return this.locked(
            device,
            (epoch) => this.authority(connection, route, sessionId, epoch),
            true,
          );
        },
        arrived,
      ),
    );
    arrivals.last = captured;
    return captured;
  }

  /**
   * Try again while only the lock is busy. Null when it stays so, when `operation` throws, and
   * without another try once the connection has closed.
   */
  private async patiently<T>(
    connection: Connection,
    operation: () => T,
    since = performance.now(),
  ): Promise<T | null> {
    const deadline = since + LOCK_WAIT_MS;
    while (!this.closed && this.connection(connection.id) === connection) {
      try {
        return operation();
      } catch (error) {
        const busy = error instanceof InterprocessFileLockError && error.retryable;
        if (!busy || performance.now() >= deadline) return null;
        await Bun.sleep(5);
      }
    }
    return null;
  }

  /**
   * Whether `authority` still holds. `learned` allows for a conversation that got its first id since:
   * the driver's context stays the same then, and any other change replaces it.
   */
  private current(
    authority: Authority,
    grant: string | null,
    { detached = false, learned = false, look = false } = {},
  ): boolean {
    if (this.closed || (authority.device && authority.device.grant !== grant)) return false;
    let now: Omit<Authority, 'connection' | 'route' | 'device' | 'attachment'> | null;
    if (detached) {
      const session = this.host.sessions.getSession(authority.session.sessionId);
      const facts = session && this.sessionFacts(session);
      now = session && facts ? { session, ...facts } : null;
    } else {
      const connection = this.connection(authority.connection.id);
      const same =
        connection === authority.connection && this.route(connection) === authority.route
          ? this.authority(connection, authority.route, authority.session.sessionId, grant, look)
          : null;
      if (
        same?.attachment !== authority.attachment ||
        same.device?.publicKey !== authority.device?.publicKey ||
        same.device?.fingerprint !== authority.device?.fingerprint ||
        same.device?.proxy !== authority.device?.proxy
      )
        return false;
      now = same;
    }
    return (
      now !== null &&
      now.session === authority.session &&
      now.runtime === authority.runtime &&
      now.composer === authority.composer &&
      now.context === authority.context &&
      now.harness === authority.harness &&
      (now.harnessSessionId === authority.harnessSessionId ||
        (learned && authority.harnessSessionId === null))
    );
  }

  /** Run `operation` while `authority` holds, in one synchronous step. Throws while the lock is busy. */
  private hold(
    authority: Authority,
    operation: (grant: string | null) => void,
    options?: { detached?: boolean; learned?: boolean },
  ): boolean {
    return this.locked(authority.device?.publicKey ?? null, (grant) => {
      if (!this.current(authority, grant, options)) return false;
      operation(grant);
      return true;
    });
  }

  /** Session actions use the same grant rules without reserving composer state. */
  captureSessionAction(id: UUID, sessionId: UUID) {
    try {
      const connection = this.connection(id);
      const route = connection && this.route(connection);
      if (!connection || !route || connection.connectionMode === 'query') return null;
      const key = route === 'local' ? null : connectionDeviceKey(connection);
      const look = () =>
        key &&
        readConnectionAuthorizationEpoch(
          connection,
          this.host.identityStore,
          this.host.relayAuthority,
        );
      const session = this.host.sessions.getSessionForConnection(id);
      const attachment = this.host.sessions.getAttachmentToken(id);
      const harness = this.host.harnessFor(sessionId);
      const identity = this.host.bindings.getIdentity(sessionId);
      const binding = identity?.harnessSessionId;
      const context = harness?.actionContext ? harness.actionContext() : harness?.runtime;
      if (
        !session ||
        session.sessionId !== sessionId ||
        !attachment ||
        !harness ||
        harness.runtime !== session.runtime ||
        !harness.runtime.isRunning ||
        !binding ||
        !context
      )
        return null;

      const grant =
        look() ?? (key && route === 'signed' ? this.locked(key, (epoch) => epoch, true) : null);
      const actor = route === 'local' ? null : connectionDeviceIdentity(connection, grant);
      if (route !== 'local' && (!actor || !grant)) return null;
      const attached = () => {
        const latest = this.host.bindings.getIdentity(sessionId);
        return (
          !this.closed &&
          this.connection(id) === connection &&
          this.route(connection) === route &&
          this.host.sessions.getSessionForConnection(id) === session &&
          this.host.sessions.getAttachmentToken(id) === attachment &&
          this.host.harnessFor(sessionId) === harness &&
          session.runtime === harness.runtime &&
          harness.runtime.isRunning &&
          latest?.harness === identity?.harness &&
          latest?.harnessSessionId === binding &&
          (harness.actionContext ? harness.actionContext() : harness.runtime) === context
        );
      };
      return {
        binding,
        current: (): boolean => {
          try {
            return look() === grant && attached();
          } catch {
            return false;
          }
        },
        commit: (effect: () => void): boolean => {
          try {
            return this.locked(key, (epoch) => {
              if (epoch !== grant || !attached()) return false;
              if (actor) {
                const current = connectionDeviceIdentityInsideLock(
                  connection,
                  epoch,
                  this.host.relayAuthority,
                );
                if (
                  current?.publicKey !== actor.publicKey ||
                  current.fingerprint !== actor.fingerprint ||
                  current.proxy !== actor.proxy
                )
                  return false;
              }
              effect();
              return true;
            });
          } catch (error) {
            if (error instanceof InterprocessFileLockError) return false;
            throw error;
          }
        },
      };
    } catch {
      return null;
    }
  }

  // --- One request ------------------------------------------------------------------------------

  private lookAtClear(authority: Authority, learned = false): boolean {
    try {
      const grant = authority.device
        ? readConnectionAuthorizationEpoch(
            authority.connection,
            this.host.identityStore,
            this.host.relayAuthority,
          )
        : null;
      return this.current(authority, grant, { look: true, learned });
    } catch {
      return false;
    }
  }

  async handleClear(
    id: UUID,
    request: ComposerClearRequest,
    deliver: (result: ComposerClearResult) => void,
  ): Promise<void> {
    const connection = this.connection(id);
    const route = connection && this.route(connection);
    const arrivals = route ? this.arrivalsOf(id) : null;
    const unavailable = () => deliver(composerClearResult(request, UNAVAILABLE));
    if (!connection || !route || !arrivals) return unavailable();
    if (arrivals.pending.size + arrivals.clearing.size >= MAX_PENDING) {
      const clear = this.connections.get(id)?.get(request.sessionId)?.clear;
      const recorded = clear?.sequence.recorded(request);
      if (recorded) {
        try {
          if (
            clear?.authority &&
            this.hold(clear.authority, () => deliver(recorded), { learned: true })
          )
            return;
        } catch {}
        deliver(
          composerClearResult(
            request,
            recorded.outcome === 'refused' ? UNAVAILABLE : { outcome: 'uncertain' },
          ),
        );
      } else {
        const waits = [...arrivals.clearing].some(
          (each) => each.sessionId === request.sessionId && each.seq === request.seq,
        );
        deliver(
          composerClearResult(
            request,
            waits
              ? { outcome: 'uncertain' }
              : {
                  outcome: 'refused',
                  code: 'busy',
                },
          ),
        );
      }
      return;
    }
    const arrival = { sessionId: request.sessionId, seq: request.seq };
    arrivals.clearing.add(arrival);
    try {
      const authority = await this.capture(connection, route, request.sessionId, arrivals);
      const pair = connection === this.connection(id) ? this.pair(id, request.sessionId) : null;
      if (this.closed || !pair) return unavailable();
      pair.clear ??= { sequence: new ComposerClearSequence(), authority: null };
      const clear = pair.clear;
      if (clear.authority && !sameAuthority(clear.authority, authority))
        clear.sequence.invalidateReceipts();
      clear.authority = authority;
      const result = await clear.sequence.submit(request, async ({ binding, id }) => {
        if (!authority || !sameComposerBinding(binding, authority)) return UNAVAILABLE;
        if (!this.lookAtClear(authority)) return UNAVAILABLE;
        let busy = false;
        const commit = (effect: () => void): boolean => {
          let invoked = false;
          try {
            return this.hold(authority, () => {
              invoked = true;
              effect();
            });
          } catch (error) {
            if (invoked) throw error;
            busy = error instanceof InterprocessFileLockError && error.retryable;
            return false;
          }
        };
        const effect = () =>
          authority.composer.clear(id, authority.context, {
            current: () => this.lookAtClear(authority),
            commit,
          });
        const outcome = await (this.host.humanChat ? this.host.humanChat(effect) : effect());
        return busy && outcome.outcome === 'refused'
          ? { outcome: 'refused', code: 'busy' }
          : outcome;
      });
      if (authority) {
        if (
          result.outcome === 'refused' &&
          result.code === 'busy' &&
          this.lookAtClear(authority, true)
        ) {
          // Lock contention itself must still be reportable when the write took no effect.
          deliver(result);
          return;
        }
        if (await this.owned(authority, () => deliver(result))) return;
      }
      if (connection === this.connection(id))
        deliver(
          composerClearResult(
            request,
            result.outcome === 'refused'
              ? UNAVAILABLE
              : {
                  outcome: 'uncertain',
                },
          ),
        );
    } finally {
      arrivals.clearing.delete(arrival);
    }
  }

  async handle(
    id: UUID,
    request: ComposerSubmitRequest,
    deliver: (result: ComposerSubmitResult) => void,
  ): Promise<void> {
    const connection = this.connection(id);
    const route = connection && this.route(connection);
    // Before anything waits or is kept: the limits of a pair count only after the capture.
    const arrivals = route ? this.arrivalsOf(id) : null;
    if (!connection || !route || !arrivals) {
      deliver(composerResult(request, UNAVAILABLE));
      return;
    }
    if (arrivals.pending.size + arrivals.clearing.size >= MAX_PENDING) {
      this.overflow(id, arrivals, request, deliver);
      return;
    }
    // An object of its own for each arrival, so that a repeated request counts again.
    const arrival = { sessionId: request.sessionId, seq: request.seq };
    arrivals.pending.add(arrival);
    try {
      await this.admitted(connection, route, arrivals, request, deliver);
    } finally {
      arrivals.pending.delete(arrival);
    }
  }

  /**
   * One request over the limit. It is answered in this step and nothing of it is kept. `refused` says
   * that nothing was written for its sequence, so only a sequence that never arrived gets that.
   */
  private overflow(
    id: UUID,
    arrivals: Arrivals,
    request: ComposerSubmitRequest,
    deliver: (result: ComposerSubmitResult) => void,
  ): void {
    const { sessionId, seq } = request;
    const pair = this.connections.get(id)?.get(sessionId);
    const recorded = pair?.sequence.recorded(request);
    if (!pair || !recorded) {
      const waits = [...arrivals.pending].some(
        (each) => each.sessionId === sessionId && each.seq === seq,
      );
      deliver(composerResult(request, waits ? UNKNOWN : UNAVAILABLE));
      return;
    }
    const { authority } = pair;
    try {
      // One try: whoever finds the lock busy gets the reduced result and does not wait.
      if (authority && this.hold(authority, () => deliver(recorded), { learned: true })) return;
    } catch {}
    deliver(composerResult(request, reduced(recorded)));
  }

  private arrivalsOf(id: UUID): Arrivals | null {
    let arrivals = this.arrivals.get(id);
    if (!arrivals) {
      if (this.closed || this.arrivals.size >= MAX_CONNECTIONS) return null;
      arrivals = { pending: new Set(), clearing: new Set(), last: Promise.resolve() };
      this.arrivals.set(id, arrivals);
    }
    return arrivals;
  }

  private async admitted(
    connection: Connection,
    route: Route,
    arrivals: Arrivals,
    request: ComposerSubmitRequest,
    deliver: (result: ComposerSubmitResult) => void,
  ): Promise<void> {
    const { id } = connection;
    const authority = await this.capture(connection, route, request.sessionId, arrivals);
    const pair = connection === this.connection(id) ? this.pair(id, request.sessionId) : null;
    if (this.closed || !pair) {
      deliver(composerResult(request, UNAVAILABLE));
      return;
    }
    if (pair.authority !== null && !sameAuthority(pair.authority, authority))
      pair.sequence.invalidateReceipts();
    pair.authority = authority;
    const first = Promise.withResolvers<void>();
    try {
      const result = await pair.sequence.submit(
        request,
        (value) =>
          authority === null ? Promise.resolve(UNAVAILABLE) : this.send(authority, value),
        // The provisional result goes out first, whatever settles the send in between.
        (final) =>
          void first.promise.then(() => this.report(connection, authority, final, deliver)),
      );
      if (result.outcome !== 'accepted' || result.delivery !== 'queued')
        await this.report(connection, authority, result, deliver);
      else if (!authority || !(await this.owned(authority, () => deliver(result))))
        // Whoever may not hear that it waits gets one result only, that it was not sent. A send that
        // outlives its closed connection has nobody to tell, and its write asks for the grant again.
        for (const entry of this.queued)
          if (entry.id === request.id && entry.authority === authority && !entry.detached)
            entry.send.cancel('unavailable');
    } finally {
      first.resolve();
    }
  }

  private pair(id: UUID, sessionId: UUID): Pair | null {
    let pairs = this.connections.get(id);
    if (!pairs) {
      if (this.connections.size >= MAX_CONNECTIONS) return null;
      pairs = new Map();
      this.connections.set(id, pairs);
    }
    let pair = pairs.get(sessionId);
    if (!pair) {
      if (pairs.size >= MAX_SESSIONS) return null;
      pair = { sequence: new ComposerSequence(), authority: null };
      pairs.set(sessionId, pair);
    }
    return pair;
  }

  private async send(authority: Authority, request: ComposerSubmitRequest) {
    const { binding, attachments, modelSelection } = request;
    if (!sameComposerBinding(binding, authority)) return refused('binding_changed');
    let modelOwnerCurrent: (() => boolean) | undefined;
    if (modelSelection) {
      const { modelCatalog } = this.host;
      const { harness, harnessSessionId } = authority;
      const mode = authority.composer.modelSelectionMode;
      if (
        !modelCatalog ||
        mode !== 'message' ||
        harnessSessionId === null ||
        attachments ||
        modelSelection.effort !== undefined ||
        authority.route === 'local' ||
        !isHarnessId(harness) ||
        (authority.route === 'signed' &&
          !authority.connection.connectionClientCapabilities.includes(SESSION_CONTROLS_CAPABILITY))
      )
        return refused('unsupported');
      try {
        const owner = modelCatalog.owner(request.sessionId, harness, harnessSessionId);
        if (!owner) return refused('unavailable');
        const catalog = await modelCatalog.choices(owner.id, harness);
        modelOwnerCurrent = () => {
          try {
            const current = modelCatalog.owner(request.sessionId, harness, harnessSessionId);
            return current?.id === owner.id && current.revision === owner.revision;
          } catch {
            return false;
          }
        };
        if (!modelOwnerCurrent() || !selectionIsListed(modelSelection, catalog))
          return refused('unavailable');
      } catch {
        return refused('unavailable');
      }
    }
    if (attachments && !authority.takesImages) return refused('unsupported');
    const images = attachments ? await this.reserve(authority, attachments) : null;
    if (attachments && !images) return refused('attachment_unavailable');

    const wait: { entry: Queued | null } = { entry: null };
    /** What the lock read, while it is held: only then may the images be used up. */
    let held: { readonly grant: string | null } | null = null;
    let busy = false;
    const commit = (effect: () => void): boolean => {
      busy = false;
      let invoked = false;
      try {
        const kept = this.hold(
          authority,
          (grant) => {
            if (modelOwnerCurrent?.() === false) return;
            held = { grant };
            try {
              invoked = true;
              effect();
            } finally {
              held = null;
            }
          },
          { detached: wait.entry?.detached === true },
        );
        return kept && invoked;
      } catch (error) {
        if (invoked) throw error;
        busy = error instanceof InterprocessFileLockError && error.retryable;
        return false;
      }
    };
    const submit = () =>
      authority.composer.send({
        id: request.id,
        text: request.content,
        context: authority.context,
        ...(authority.harnessSessionId !== null && { conversationId: authority.harnessSessionId }),
        refuseKnownId: true,
        ...(modelSelection && { modelSelection }),
        admission: {
          current: () => {
            if (modelOwnerCurrent?.() === false) return false;
            try {
              const grant = authority.device
                ? readConnectionAuthorizationEpoch(
                    authority.connection,
                    this.host.identityStore,
                    this.host.relayAuthority,
                  )
                : null;
              return this.current(authority, grant, {
                detached: wait.entry?.detached === true,
                look: true,
              });
            } catch {
              return false;
            }
          },
          commit,
        },
        ...(images && {
          attachments: {
            paths: images.paths,
            retire: () => {
              try {
                if (held === null) return false;
                images.retire(held.grant);
                return true;
              } catch {
                return false;
              }
            },
          },
        }),
      });
    let sent: InputOutcome | QueuedSend;
    try {
      sent = await (this.host.humanChat ? this.host.humanChat(submit) : submit());
      if (busy && 'outcome' in sent && sent.outcome === 'refused')
        sent = { outcome: 'refused', code: 'busy' };
    } catch (error) {
      images?.release();
      throw error;
    }
    if (sent.outcome !== 'queued') {
      images?.release();
      return sent;
    }
    const entry: Queued = {
      id: request.id,
      authority,
      send: sent,
      hasImages: images !== null,
      detached: false,
    };
    wait.entry = entry;
    this.queued.add(entry);
    // The connection may have closed on the way here, and then nothing said how it was attached.
    if (this.closed || this.connection(authority.connection.id) !== authority.connection)
      sent.cancel('unavailable');
    const final = sent.final.then((outcome) => {
      this.queued.delete(entry);
      images?.release();
      return busy && outcome.outcome === 'refused'
        ? { outcome: 'refused' as const, code: 'busy' as const }
        : outcome;
    });
    return { outcome: 'queued' as const, final };
  }

  private async reserve(authority: Authority, ids: readonly string[]) {
    const service = this.host.images?.();
    const { harness, harnessSessionId } = authority;
    if (!service || !authority.device || harnessSessionId === null) return null;
    let images: ImageReservation | null = null;
    await this.patiently(authority.connection, () =>
      this.hold(authority, (grant) => {
        images = service.reserveInsideLock(
          grant,
          authority.connection.id,
          authority.session.sessionId,
          { harness, harnessSessionId },
          ids,
        );
      }),
    );
    return images as ImageReservation | null;
  }

  private async owned(authority: Authority, deliver: () => void): Promise<boolean> {
    const held = await this.patiently(authority.connection, () =>
      this.hold(authority, deliver, { learned: true }),
    );
    return held === true;
  }

  /** The result, to the sender it belongs to. Without its authority the socket gets a reduced one. */
  private async report(
    connection: Connection,
    authority: Authority | null,
    result: ComposerSubmitResult,
    deliver: (result: ComposerSubmitResult) => void,
  ): Promise<void> {
    if (authority && (await this.owned(authority, () => deliver(result)))) return;
    if (connection !== this.connection(connection.id)) return;
    const { requestId, sessionId, seq } = result;
    deliver(composerResult({ id: requestId, sessionId, seq }, reduced(result)));
  }

  // --- The end of a connection ------------------------------------------------------------------

  /**
   * Called before the connection is detached. Only a text-only send over a signed direct connection
   * that is still attached outlives it (Q2). Every other queued send is cancelled before this returns,
   * and nobody gets a result.
   */
  forgetConnection(id: UUID): void {
    for (const pair of this.connections.get(id)?.values() ?? []) {
      pair.sequence.close();
      pair.clear?.sequence.close();
    }
    this.connections.delete(id);
    this.arrivals.delete(id);
    for (const entry of [...this.queued]) {
      const { authority } = entry;
      if (authority.connection.id !== id || entry.detached) continue;
      if (
        authority.route === 'signed' &&
        !entry.hasImages &&
        this.host.sessions.getAttachmentToken(id) === authority.attachment
      )
        entry.detached = true;
      else entry.send.cancel('unavailable');
    }
  }

  close(): void {
    this.closed = true;
    for (const id of [...this.connections.keys()]) this.forgetConnection(id);
    this.arrivals.clear();
    for (const entry of [...this.queued]) entry.send.cancel('unavailable');
  }
}

function sameAuthority(a: Authority | null, b: Authority | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.connection === b.connection &&
    a.route === b.route &&
    a.device?.publicKey === b.device?.publicKey &&
    a.device?.fingerprint === b.device?.fingerprint &&
    a.device?.grant === b.device?.grant &&
    a.device?.proxy === b.device?.proxy &&
    a.session === b.session &&
    a.runtime === b.runtime &&
    a.attachment === b.attachment &&
    a.composer === b.composer &&
    a.context === b.context &&
    a.harness === b.harness &&
    (a.harnessSessionId === b.harnessSessionId || a.harnessSessionId === null)
  );
}
