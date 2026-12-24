/**
 * sharedEvents handlers for whole-session lifecycle requests:
 *   onSessionListRequest, enumerate daemon + external sessions
 *   onKillSessionRequest, gracefully end a session (type the harness's exit
 *     input, Claude's /exit, with a force-close fallback) and notify any
 *     active client
 *   onDetachSession, release a session's active connection without killing it
 *
 * These three are grouped because they all operate on session records via
 * `sessionRegistry` and speak the kill/detach/list protocol back to the
 * caller. External-session discovery (list) and third-party detach (detach)
 * need a couple of extra injected seams: a port getter (PORT is mutated
 * during port probing in daemon mode), a connection-untrack callback on the
 * AdapterRegistry, and a connection-count decrement callback on the
 * StatusWriter. Everything else flows through `sessionRegistry`.
 */

import {
  createDetachSessionAck,
  createError,
  createKillSessionResponse,
  createSessionListResponse,
  errorToString,
} from '@remi/shared';
import type { MachineDescriptor, UUID } from '@remi/shared';

import type { Harness } from '../../harness/types.ts';
import type {
  SessionBindingStore,
  SessionRegistry,
  SessionRegistryFile,
} from '../../session/index.ts';
import { log, logError } from '../logger.ts';
import type { PromptUp } from './prompt-up.ts';
import { type SessionListDeps, buildSessionList } from './session-list-entries.ts';
import type { SendToConnection } from './trivial-events.ts';

export interface SessionHandlerDeps {
  /** Remote profile policy (#1749), required with no default (see `SessionListDeps`). */
  profiles: SessionListDeps['profiles'];
  sidecar: SessionListDeps['sidecar'];
  profileOfSession: SessionListDeps['profileOfSession'];
  limitWait?: SessionListDeps['limitWait'];
  /** Whether a listed session has a chat writer (#1881 P2), set on its entry. */
  acceptsTypedChat?: SessionListDeps['acceptsTypedChat'];
  /** Explicit remote chat mode for a listed session, set on its entry. */
  chatMode?: SessionListDeps['chatMode'];
  composer?: SessionListDeps['composer'];
  /** A hosted delegated worker's Board fields (M2), set on its entry. */
  subagentBoard?: SessionListDeps['subagentBoard'];
  /** The live ports a device may be told about (`visibleLivePorts` in `session-list-entries.ts`). */
  visibleLivePorts: () => readonly number[];
  machine?: () => MachineDescriptor | undefined;
  withholdTranscriptPaths?: boolean;
  sessionRegistry: SessionRegistry;
  bindingStore: SessionBindingStore;
  /** Typed by shape (`buildSessionList`'s), so this module imports nothing from `transcript/`. */
  transcriptDiscovery: SessionListDeps['transcriptDiscovery'];
  /**
   * What a Stop types (`gracefulExitInput`; null force-closes at once) and
   * how each listed session's transcript path is derived (`transcriptPath`).
   */
  harness: Pick<Harness, 'gracefulExitInput' | 'transcriptPath'>;
  /**
   * The live-sessions census. The list's ports come from `visibleLivePorts` (#1749), which
   * `cli.ts` builds over this registry; kept so every caller names the census it lists.
   */
  liveSessionsRegistry: SessionRegistryFile;
  /** PORT is reassigned during daemon-mode port probing; read lazily. */
  currentPort: () => number;
  /** Untrack a connection on the AdapterRegistry (third-party detach only). */
  untrackConnection: (connectionId: UUID) => void;
  /** Decrement the statusWriter connection count (third-party detach only). */
  onConnectionRemoved: () => void;
  send: SendToConnection;
  /**
   * Is a prompt up on a session's screen (#1140, #1155)? The same signal the
   * chat guard reads (`promptUpDeps`, built once by `cli.ts`): a held main
   * prompt, a hook-backed prompt waiting in the terminal, or a numbered menu
   * the tracker observes. A Stop types `/exit` + Enter, and into a Claude
   * dialog that Enter confirms the highlighted option, usually "1. Yes", so
   * a Stop while a prompt is up does not type and force-closes instead.
   * This stays so even while a `terminal` entry may be stale (its dialog
   * answered No at the terminal, which fires no hook): a forced close types
   * nothing, so it is always safe, only less graceful (#1155 lead decision).
   * Absent, or null (nothing up): `/exit` is typed as before.
   */
  promptUp?: (sessionId: UUID) => PromptUp | null;
  /** Force-close delay after a graceful /exit; injectable for tests. */
  exitFallbackMs?: number;
}

/**
 * How long to wait for a graceful `/exit` to land before force-closing the
 * session. Covers a Claude that ignores /exit because it is stuck mid-task.
 */
const EXIT_FALLBACK_MS = 8000;

export type SessionHandlers = ReturnType<typeof createSessionHandlers>;

export function createSessionHandlers(deps: SessionHandlerDeps) {
  const {
    sessionRegistry,
    bindingStore,
    transcriptDiscovery,
    harness,
    currentPort,
    untrackConnection,
    onConnectionRemoved,
    send,
    promptUp,
    exitFallbackMs = EXIT_FALLBACK_MS,
  } = deps;

  // In-flight graceful stops (#641). A Stop types `/exit` and returns; the
  // success ack + SESSION_ENDED notice are deferred to `resolveStopOnClose`
  // (driven by the registry's onSessionClosed) so "success" means the session
  // actually ended — not merely "stop initiated" — and the third-party notice
  // arrives after PTY output has stopped. Keyed by sessionId.
  //
  // `waiters` is a list because a duplicate Stop (a second client confirming
  // Exit before the first /exit lands) joins the in-flight stop rather than
  // starting a second one: every waiter is acked success on close, so neither
  // client sees a misleading "timed out" or "failed" message.
  interface PendingStop {
    // Mutable: a duplicate stop appends itself via waiters.push (see below).
    waiters: Array<{ connectionId: UUID; requestId: UUID }>;
    /** Attached clients (#795: any number, not just one) to notify with
     *  SESSION_ENDED, excluding requesters. */
    readonly notifyConnectionIds: readonly UUID[];
    readonly fallbackTimer: ReturnType<typeof setTimeout>;
  }
  const pendingStops = new Map<UUID, PendingStop>();

  /**
   * Resolve a deferred Stop once the session has actually closed. Call from the
   * registry's onSessionClosed for every close reason; a no-op when the session
   * ended on its own (no pending Stop). Cancels the force-fallback, notifies
   * every third-party attached client, and acks every waiting requester.
   */
  function resolveStopOnClose(sessionId: UUID): void {
    const pending = pendingStops.get(sessionId);
    if (!pending) return;
    pendingStops.delete(sessionId);
    clearTimeout(pending.fallbackTimer);
    for (const notifyConnectionId of pending.notifyConnectionIds) {
      send(notifyConnectionId, createError('SESSION_ENDED', 'Session ended by request'));
    }
    for (const waiter of pending.waiters) {
      send(waiter.connectionId, createKillSessionResponse(true, waiter.requestId));
    }
  }

  return {
    onSessionListRequest: (connectionId: UUID, requestId: UUID, includeExternal: boolean): void => {
      // One builder for the requested list and the live-sessions broadcast (#1274).
      const { own: daemonSessions, external } = buildSessionList(
        {
          sessionRegistry,
          bindingStore,
          transcriptDiscovery,
          harness,
          profiles: deps.profiles,
          sidecar: deps.sidecar,
          profileOfSession: deps.profileOfSession,
          limitWait: deps.limitWait,
          acceptsTypedChat: deps.acceptsTypedChat,
          chatMode: deps.chatMode,
          composer: deps.composer,
          subagentBoard: deps.subagentBoard,
          withholdTranscriptPaths: deps.withholdTranscriptPaths === true,
        },
        includeExternal,
      );
      const allSessions = [...daemonSessions, ...external];

      log(
        `Session list request from ${connectionId}: ${allSessions.length} sessions ` +
          `(${daemonSessions.length} daemon, ${allSessions.length - daemonSessions.length} external)`,
      );
      // Include other daemon ports on this machine so the app can auto-connect.
      const port = currentPort();
      const livePorts = deps.visibleLivePorts().filter((p) => p !== port);
      send(
        connectionId,
        createSessionListResponse(allSessions, requestId, livePorts, deps.machine?.()),
      );
    },

    onKillSessionRequest: (connectionId: UUID, sessionId: UUID, requestId: UUID): void => {
      log(`Stop session request from ${connectionId} for session ${sessionId}`);

      const session = sessionRegistry.getSession(sessionId);
      if (!session) {
        send(
          connectionId,
          createKillSessionResponse(false, requestId, `Session ${sessionId} not found`),
        );
        return;
      }

      // Idempotent: a Stop already in flight just adds this requester as a
      // waiter so it too is acked success on close (no second /exit, no
      // misleading timeout on the duplicate).
      const inFlight = pendingStops.get(sessionId);
      if (inFlight) {
        log(`Stop already in flight for ${session.name}; joining duplicate request`);
        inFlight.waiters.push({ connectionId, requestId });
        return;
      }

      const sessionName = session.name;
      log(`Stopping session: ${sessionName} (${sessionId})`);

      // Graceful stop (#641): type the harness's exit input (Claude: `/exit`) on
      // our own PTY so Claude quits cleanly (flushing its transcript + emitting
      // the resume hint) and the PTY-exit path tears the session down and frees
      // the daemon. Writing to our own PTY avoids the write-lock requirement a
      // client-side input would have. A force-close fallback covers a Claude that
      // ignores /exit (e.g. stuck mid-task). A harness with no exit input
      // (`gracefulExitInput` null) skips the typing and force-closes, the same
      // path a prompt that is up takes.
      //
      // #1140, #1155: not while a prompt is up (`promptUp`: a held main
      // prompt, a hook-backed prompt waiting in the terminal, or a numbered
      // menu on screen). The Enter after "/exit" would confirm the
      // highlighted option (usually "1. Yes"), approving whatever the prompt
      // asks. Nothing is typed then; the session is force-closed below, the
      // same path a failed /exit write takes.
      // The exit input is typed into the terminal; a session without one (A3a) is force-closed
      // through its runtime, the same path a harness with no exit input takes. Read first, so the
      // screen-backed prompt check is never asked about a session that has no screen.
      const terminal = session.terminal;
      const up = terminal === undefined ? null : (promptUp?.(sessionId) ?? null);
      const exitInput = harness.gracefulExitInput;
      let capturedBinding: string | null = null;
      let bindingReadable = true;
      try {
        capturedBinding = bindingStore.getIdentity(sessionId)?.harnessSessionId ?? null;
      } catch {
        bindingReadable = false;
      }
      const forceClose =
        terminal === undefined || up !== null || exitInput === null || !bindingReadable;
      if (terminal === undefined) {
        log(`[Stop] ${sessionName} has no terminal; forcing close`);
      } else if (up !== null) {
        log(
          `[Stop] a prompt is up for ${sessionName} (${up}); not typing ${exitInput ?? 'an exit command'} into it, forcing close`,
        );
      } else if (exitInput === null) {
        log(`[Stop] ${sessionName} has no graceful exit input; forcing close`);
      } else if (!bindingReadable) {
        log(`[Stop] ${sessionName}'s binding cannot be checked; forcing close`);
      } else {
        const runtime = session.runtime;
        // The box is read here, at each write, because a Send that is queued before this Stop can
        // still leave its text there. The Enter would send that text with the exit input after it.
        terminal
          .submitInput(exitInput, () => {
            let valid =
              sessionRegistry.getSession(sessionId) === session &&
              session.runtime === runtime &&
              session.terminal === terminal;
            try {
              valid =
                valid &&
                (bindingStore.getIdentity(sessionId)?.harnessSessionId ?? null) ===
                  capturedBinding &&
                (promptUp?.(sessionId) ?? null) === null;
              if (valid && !terminal.input.mayWrite('exit')) {
                log(
                  `[Stop] ${sessionName}'s message box may hold text that was not sent; not typing ${exitInput} into it, forcing close`,
                );
                valid = false;
              }
            } catch {
              valid = false;
            }
            if (!valid) {
              // Reuse Stop's existing safe close: never type cleanup keys (#1488).
              if (sessionRegistry.getSession(sessionId) === session) {
                sessionRegistry.closeSession(sessionId, 'forced');
              }
            }
            return valid;
          })
          .catch((err) => {
            logError(
              `[Stop] ${exitInput} write failed for ${sessionName}; forcing close: ${errorToString(err)}`,
            );
            if (sessionRegistry.getSession(sessionId) === session) {
              sessionRegistry.closeSession(sessionId, 'forced');
            }
          });
      }
      const fallbackTimer = setTimeout(() => {
        if (sessionRegistry.getSession(sessionId) === session) {
          log(
            `Session ${sessionName} did not exit on ${exitInput ?? 'a forced close'} within ${exitFallbackMs}ms; forcing`,
          );
          sessionRegistry.closeSession(sessionId, 'forced');
        }
      }, exitFallbackMs);
      // Don't let the fallback timer keep the event loop (or process) alive.
      fallbackTimer.unref?.();

      // Defer the ack + the third-party SESSION_ENDED notice until the session
      // actually closes (resolveStopOnClose), so success means done. On the
      // normal /exit path the PTY has already drained before the notice fires;
      // on the rare force-fallback the close races a still-resolving pty.close(),
      // so a third-party client may see a few trailing bytes after SESSION_ENDED.
      const notifyConnectionIds = [...session.attachedConnections].filter(
        (id) => id !== connectionId,
      );
      pendingStops.set(sessionId, {
        waiters: [{ connectionId, requestId }],
        notifyConnectionIds,
        fallbackTimer,
      });
      log(`Session stop initiated: ${sessionName}`);

      // After the pending stop is registered, so the close resolves it: the
      // registry's onSessionClosed drives `resolveStopOnClose`, which acks the
      // requester and notifies the other attached clients.
      if (forceClose) sessionRegistry.closeSession(sessionId, 'forced');
    },

    onDetachSession: (connectionId: UUID, sessionId: UUID, _requestId: UUID): void => {
      log(`Detach session request from ${connectionId} for session ${sessionId}`);

      const session = sessionRegistry.getSession(sessionId);
      if (!session) {
        send(
          connectionId,
          createDetachSessionAck(sessionId, false, `Session ${sessionId} not found`),
        );
        return;
      }

      const attachedConnIds = [...session.attachedConnections];
      if (attachedConnIds.length === 0) {
        send(connectionId, createDetachSessionAck(sessionId, false, 'Session is already detached'));
        return;
      }

      // Send ack to the requesting connection. It may be one of the attached
      // clients itself, or a separate query-mode client (like `remi detach
      // <session>`).
      const ackSent = send(connectionId, createDetachSessionAck(sessionId, true));
      if (!ackSent) {
        log(`Warning: detach ack could not be delivered to ${connectionId}`);
      }

      // Detach EVERY attached connection (#795: there can be more than one
      // now), not just a single active one. Only untrack + decrement for a
      // third-party detach (attachedConnId !== connectionId). For self-detach,
      // onDisconnect will clean up when the WebSocket actually closes.
      for (const attachedConnId of attachedConnIds) {
        // A third-party detach is told to every other attached client too (RV-M2-r2 #4), before it
        // is untracked: its socket stays open, and without this it would keep showing the session
        // as attached (and offering takeover) from its last hello. The ack carries no request id;
        // a client that gets one for its attached session ends that attachment.
        if (attachedConnId !== connectionId) {
          send(attachedConnId, createDetachSessionAck(sessionId, true));
        }
        sessionRegistry.detachConnection(attachedConnId, true);
        if (attachedConnId !== connectionId) {
          untrackConnection(attachedConnId);
          onConnectionRemoved();
        }
      }

      log(
        `Session explicitly detached: ${session.name} (attached connections [${attachedConnIds.join(', ')}] detached)`,
      );
    },

    /** Resolve a deferred Stop on session close; wired to onSessionClosed in cli.ts. */
    resolveStopOnClose,
  };
}
