/**
 * sharedEvents handlers for connection lifecycle:
 *   onConnect    - tracks a new connection, sends helloAck (optionally with
 *                  replay), and auto-attaches to the primary session unless
 *                  the client declared query mode. Any non-query connection
 *                  that attaches can read AND write (#795) — there is no
 *                  more exclusive write lock or FIFO queue to land in.
 *   onDisconnect - detaches from the session registry, untracks on the
 *                  AdapterRegistry, and decrements the StatusWriter
 *                  connection count. Device tokens deliberately persist
 *                  (until the push lease runs out, #1254): see the inline
 *                  note for the APNS rationale.
 *
 * The two handlers share the same "who owns a connection" machinery so they
 * live in one module, with a single dep bundle, to keep the wiring in cli.ts
 * consistent.
 */

import { createError, createHelloAck, createReplayBatch } from '@remi/shared';
import type {
  ComposerSupport,
  CreateHelloAckOptions,
  HarnessId,
  MachineDescriptor,
  SessionChatMode,
  TerminalUnavailable,
  UUID,
} from '@remi/shared';

import type { AdapterMetadata } from '../../adapters/index.ts';
import type { SessionRegistry } from '../../session/index.ts';
import { DAEMON_CAPABILITIES } from '../capabilities.ts';
import type { CurrentOwnedSession } from '../current-session.ts';
import { log } from '../logger.ts';
import { getPrimarySessionId } from '../session-state.ts';
import { resendPendingQuestions } from './pending-question-resend.ts';
import type { SubagentBoardFields } from './session-list-entries.ts';
import type { SendToConnection } from './trivial-events.ts';

export interface ConnectionHandlerDeps {
  /** Selected session startup only; false refuses this exact connection without attach/hello. */
  beforeAttach?: (id: UUID) => Promise<boolean>;
  /** Read after identity initialization; undefined when authentication is disabled (#1234). */
  machine?: () => MachineDescriptor | undefined;
  sessionRegistry: SessionRegistry;
  /** Resolves the daemon's current owned session so every hello_ack carries the
   *  authoritative claudeSessionId + transcriptPath the client must follow (#499). */
  currentOwnedSession: () => CurrentOwnedSession | null;
  /**
   * The harness this daemon hosts. A hello_ack names it even when no session
   * record resolves, so a Codex daemon never claims to be Claude (#1179).
   */
  harnessId: HarnessId;
  /**
   * A hub is session-less by design and hosts no harness, so its session-less ack names none. Any
   * other daemon's does, even before its session exists (#1179 review, G9).
   */
  hubMode: boolean;
  /**
   * The harnesses this daemon can start (`HarnessRegistry.available`), read at
   * each ack so a command installed later is offered without a restart (#1179).
   */
  harnesses: () => readonly HarnessId[];
  /**
   * Whether a session has a chat writer (#1881 P2; `sessionHasChatWriter`), named on every ack
   * for that session so a direct client disables its composer before the session list arrives.
   * Undefined (no getter, or no session behind the id) omits the field.
   */
  acceptsTypedChat?: ((sessionId: UUID) => boolean | undefined) | undefined;
  /**
   * Explicit remote chat mode (`sessionChatMode`), named on every ack for that session alongside
   * `acceptsTypedChat`. Undefined omits the field.
   */
  chatMode?: ((sessionId: UUID) => SessionChatMode | undefined) | undefined;
  /** What this connection may send through the composer (`SessionComposerService.supportFor`). */
  contextUsage?: ((sessionId: UUID) => import('@remi/shared').ContextUsage | undefined) | undefined;
  controls?: ((sessionId: UUID) => import('@remi/shared').SessionControls | undefined) | undefined;
  composer?: ((connectionId: UUID, sessionId: UUID) => ComposerSupport | undefined) | undefined;
  composerModelSelection?:
    | ((
        connectionId: UUID,
        sessionId: UUID,
      ) => import('@remi/shared').ComposerModelSelectionMode | undefined)
    | undefined;
  /** Why nobody can see this session's terminal (`TerminalViewService.whyUnavailable`, T1b). */
  terminalUnavailable?: ((sessionId: UUID) => TerminalUnavailable | undefined) | undefined;
  /**
   * M2: a hosted delegated worker's Board fields, named on every ack for that session, as on its
   * session-list entry. Undefined for every other session.
   */
  subagentBoard?: ((sessionId: UUID) => SubagentBoardFields | undefined) | undefined;
  /**
   * M2: called once a connection attached (after its ack, replay and pending questions), so the
   * host can replay what it keeps outside the session's history to that connection.
   */
  afterAttach?: ((connectionId: UUID, sessionId: UUID) => void) | undefined;
  /**
   * The capabilities named on every ack (#1237, ADR 0035): {@link DAEMON_CAPABILITIES} unless a
   * test gives another list to see it reach each ack.
   */
  capabilities?: readonly string[];
  /** Current direct attachment capabilities, evaluated after attachment. */
  capabilitiesForConnection?: (id: UUID) => readonly string[];
  /** Forward to AdapterRegistry.trackConnection. */
  trackConnection: (connectionId: UUID, adapterType: string) => void;
  /** Forward to AdapterRegistry.untrackConnection. */
  untrackConnection: (connectionId: UUID) => void;
  /** Increment StatusWriter connection count. */
  onConnectionAdded: () => void;
  /** Decrement StatusWriter connection count. */
  onConnectionRemoved: () => void;
  /** Cancel the SIGHUP orphan-shutdown timer after a remote client attaches. */
  cancelOrphanTimeout: () => void;
  send: SendToConnection;
  /** The daemon's remi binary version, stamped on connection-time hello_acks
   *  so clients can flag a daemon running older code than the installed
   *  binary (#539). */
  remiVersion: string;
  /**
   * Hub client census hooks (#650): fired after a connection's hello_ack
   * (with the connect metadata for peer classification) and on disconnect.
   * Wired only by hub-mode daemons; undefined everywhere else.
   */
  onPeerConnect?: ((connectionId: UUID, metadata: AdapterMetadata) => void) | undefined;
  onPeerDisconnect?: ((connectionId: UUID) => void) | undefined;
  /**
   * A connection closed and is still attached. A queued composer send outlives only a connection that
   * was attached to the end, and the detach below takes that fact away.
   */
  onConnectionClosing?: ((connectionId: UUID) => void) | undefined;
  /** Any connection closed (#1254): the daemon marks the device behind it as
   *  seen now, so its push lease counts from the moment it left. */
  onConnectionClosed?: ((connectionId: UUID) => void) | undefined;
}

export type ConnectionHandlers = ReturnType<typeof createConnectionHandlers>;

/** Same scoped hello fields for initial attach and an event-driven readiness refresh. */
export function createConnectionHello(
  deps: Pick<
    ConnectionHandlerDeps,
    | 'machine'
    | 'capabilities'
    | 'capabilitiesForConnection'
    | 'harnesses'
    | 'remiVersion'
    | 'acceptsTypedChat'
    | 'chatMode'
    | 'controls'
    | 'contextUsage'
    | 'composer'
    | 'composerModelSelection'
    | 'terminalUnavailable'
    | 'subagentBoard'
  >,
  connectionId: UUID,
  sessionId: UUID | null,
  options: CreateHelloAckOptions = {},
) {
  const selectedCapabilities =
    deps.capabilitiesForConnection?.(connectionId) ?? deps.capabilities ?? DAEMON_CAPABILITIES;
  const descriptor = deps.machine?.();
  const machine = descriptor ? { ...descriptor, capabilities: selectedCapabilities } : undefined;
  const acceptsTypedChat =
    options.acceptsTypedChat ??
    (sessionId === null ? undefined : deps.acceptsTypedChat?.(sessionId));
  const chatMode =
    options.chatMode ?? (sessionId === null ? undefined : deps.chatMode?.(sessionId));
  const board = sessionId === null ? undefined : deps.subagentBoard?.(sessionId);
  return createHelloAck('1.0.0', sessionId, {
    ...(board?.parentSessionId !== undefined && { parentSessionId: board.parentSessionId }),
    ...(board?.humanActive !== undefined && { humanActive: board.humanActive }),
    ...options,
    acceptsTypedChat,
    chatMode,
    contextUsage: sessionId === null ? undefined : deps.contextUsage?.(sessionId),
    controls: sessionId === null ? undefined : deps.controls?.(sessionId),
    composer: sessionId === null ? undefined : deps.composer?.(connectionId, sessionId),
    composerModelSelection:
      sessionId === null ? undefined : deps.composerModelSelection?.(connectionId, sessionId),
    terminalUnavailable: sessionId === null ? undefined : deps.terminalUnavailable?.(sessionId),
    daemonVersion: deps.remiVersion,
    harnesses: machine?.harnesses ?? deps.harnesses(),
    capabilities: selectedCapabilities,
    machine,
  });
}

export function createConnectionHandlers(deps: ConnectionHandlerDeps) {
  const {
    sessionRegistry,
    currentOwnedSession,
    harnessId,
    hubMode,
    harnesses,
    capabilities = DAEMON_CAPABILITIES,
    trackConnection,
    untrackConnection,
    onConnectionAdded,
    onConnectionRemoved,
    cancelOrphanTimeout,
    send,
    remiVersion,
    onPeerConnect,
    onPeerDisconnect,
    onConnectionClosed,
  } = deps;

  /**
   * Every hello_ack names the daemon's version, the harnesses it can start and its capabilities
   * (#539, #1179, #1237); `createHelloAck` adds the protocol version.
   */
  const ack = (connectionId: UUID, sessionId: UUID | null, options: CreateHelloAckOptions = {}) => {
    const current = currentOwnedSession();
    return createConnectionHello(
      { ...deps, capabilities, harnesses, remiVersion },
      connectionId,
      sessionId,
      {
        ...options,
        ...(current?.sessionId === sessionId && current.profile && { profile: current.profile }),
      },
    );
  };

  /** The current binding for hello_ack: who the session is, and the transcript it writes. */
  const currentBinding = () => {
    const current = currentOwnedSession();
    return {
      identity: current?.identity ?? { harness: harnessId, harnessSessionId: null },
      transcriptPath: current?.transcriptPath ?? null,
    };
  };

  return {
    onConnect: async (connectionId: UUID, metadata: AdapterMetadata): Promise<void> => {
      log(`Client connected: ${connectionId} (${metadata.adapterType})`);

      trackConnection(connectionId, metadata.adapterType);
      onConnectionAdded();
      if (deps.beforeAttach && !(await deps.beforeAttach(connectionId))) return;

      // resumeSessionId and mode are only carried by the websocket adapter.
      // Telegram and relay clients have no equivalent (their adapter selects
      // session ownership differently).
      const platformData = metadata.platformData;
      const resumeSessionId =
        platformData?.kind === 'websocket'
          ? (platformData.resumeSessionId ?? undefined)
          : undefined;
      const currentPrimary = getPrimarySessionId();

      // Unified connection flow: one session per daemon, both modes behave the same.
      // If a resumeSessionId is provided, validate it matches our session.
      if (resumeSessionId && currentPrimary && resumeSessionId !== currentPrimary) {
        log(`Resume ID mismatch: requested ${resumeSessionId}, daemon has ${currentPrimary}`);
        send(
          connectionId,
          createError(
            'SESSION_NOT_FOUND',
            `Session ${resumeSessionId} not found on this daemon. Active session: ${currentPrimary}.`,
          ),
        );
        return;
      }

      // Try to attach to the primary (only) session.
      const isQueryMode = platformData?.kind === 'websocket' && platformData.mode === 'query';
      if (currentPrimary) {
        // Only auto-attach if the client wants to attach, not a utility client like ls/kill.
        if (!isQueryMode) {
          const result = sessionRegistry.attachConnection(currentPrimary, connectionId);
          if (result.success) {
            send(
              connectionId,
              ack(connectionId, currentPrimary, {
                resumeInfo: {
                  isResume: result.replayMessages.length > 0,
                  replayCount: result.replayMessages.length,
                  nextBulletId: result.nextBulletId,
                },
                binding: currentBinding(),
                attachState: result.attachState,
              }),
            );
            onPeerConnect?.(connectionId, metadata);
            if (result.replayMessages.length > 0) {
              send(connectionId, createReplayBatch(currentPrimary, result.replayMessages, true));
            }
            // #753: re-send the authoritative pending set as LIVE question
            // messages after the replay (see pending-question-resend.ts for
            // why replayed history cannot be trusted for pendingness).
            const resent = resendPendingQuestions(
              (m) => send(connectionId, m),
              currentPrimary,
              result.currentQuestions,
              currentBinding().identity,
            );
            if (resent > 0) {
              log(`Re-sent ${resent} pending question(s) to connection ${connectionId}`);
            }
            deps.afterAttach?.(connectionId, currentPrimary);
            cancelOrphanTimeout();
            log(`Attached connection ${connectionId} to session ${currentPrimary}`);
            return;
          }
        }

        // Query mode, or a race where the session closed between the
        // currentPrimary read above and attachConnection (attach otherwise
        // always succeeds when the session exists, #795); send hello_ack
        // without attach so utility clients (ls, kill) can still send
        // requests. Still carry the binding so the client follows the
        // current session (#499).
        send(connectionId, ack(connectionId, currentPrimary, { binding: currentBinding() }));
        onPeerConnect?.(connectionId, metadata);
        log(
          `Connection ${connectionId} connected without attach (${isQueryMode ? 'query mode' : 'attach race'})`,
        );
        return;
      }

      // No session available: still ack the connection with a null sessionId
      // rather than erroring out. This is the normal steady state for a
      // session-less hub daemon (#542) and also covers the brief startup
      // window on an ordinary daemon before its primary session is created,
      // whose ack names its harness: a Codex daemon must not read as Claude.
      send(connectionId, ack(connectionId, null, hubMode ? {} : { harness: harnessId }));
      onPeerConnect?.(connectionId, metadata);
      log(`Connection ${connectionId} connected session-less (no active session)`);
    },

    onDisconnect: async (connectionId: UUID, reason: string): Promise<void> => {
      log(`Client disconnected: ${connectionId}`);
      log(`   Reason: ${reason}`);

      // Device tokens persist across disconnect on purpose: APNS push exists
      // precisely to deliver a notification while the iOS app is suspended
      // (i.e. disconnected). Removing the token on every drop made push a
      // no-op for the suspended-app case (issue #286). Tokens stay until an
      // explicit unregister_device_token message arrives, APNS reports the
      // token as bad, or the push lease runs out (#1254). `onConnectionClosed`
      // below marks the device seen now, so the lease counts from this close.

      deps.onConnectionClosing?.(connectionId);
      sessionRegistry.detachConnection(connectionId);
      untrackConnection(connectionId);
      onConnectionRemoved();
      onPeerDisconnect?.(connectionId);
      onConnectionClosed?.(connectionId);
    },
  };
}
