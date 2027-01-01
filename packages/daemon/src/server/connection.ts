import type { HandoffBriefRequest } from '@remi/shared';
/**
 * WebSocket Connection - Wraps a WebSocket with protocol handling.
 *
 * Features:
 * - Authentication state machine (challenge-response before hello)
 * - Message serialization/deserialization
 * - Message ID tracking for deduplication
 * - Acknowledgment handling
 * - Ping/pong keep-alive
 *
 * State transitions:
 *   With auth:    authenticating -> connecting (post-auth) -> connected -> disconnected
 *   Without auth: connecting -> connected -> disconnected
 */

import { SESSION_CONTROLS_CAPABILITY, forSessionControlsClient } from '@remi/shared';
import {
  MessageIdTracker,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  TERMINAL_VIEW_LIMITS,
  chatMediaCorrelation,
  createAck,
  createAnswerResult,
  createAuthResult,
  createCompactResult,
  createConfigReadResponse,
  createConfigWriteResponse,
  createError,
  createHelloAck,
  createNotificationHostResponse,
  createPing,
  createPong,
  createSecurePushRegisterResponse,
  createSecurePushUnregisterResponse,
  createSessionControlsUpdateResult,
  createSubagentControlResult,
  decodeChatMediaIngress,
  decodeComposerClearFrame,
  decodeComposerFrame,
  decodeFileDownloadIngress,
  decodeImageInsertionIngress,
  decodeImageStagingIngress,
  decodeStructuredChatFrame,
  deserialize,
  encodeChatMediaFrame,
  extractImageInsertionRefusalCorrelation,
  extractImageStagingRefusalCorrelation,
  generateId,
  isChatMediaCandidate,
  isComposerCandidate,
  isComposerClearCandidate,
  isFileDownloadCandidate,
  isImageInsertionCandidate,
  isImageStagingCandidate,
  isStructuredChatCandidate,
  isTerminalViewCandidate,
  now,
  sanitizeClientCapabilities,
  serialize,
} from '@remi/shared';
import type {
  Acknowledgment,
  AnswerExtras,
  AnswerMessage,
  AuthResponseMessage,
  BulletExpandRequestMessage,
  ChatMediaResponse,
  CompactRequestMessage,
  ComposerSubmitOutcome,
  ConfigReadRequestMessage,
  ConfigWriteRequestMessage,
  CreateSessionRequestMessage,
  DetachSessionMessage,
  HelloMessage,
  KillSessionRequestMessage,
  NativeAnswerMessage,
  PingMessage,
  ProtocolMessage,
  RecentRepositoriesRequestMessage,
  RegisterDeviceTokenMessage,
  ResumeSessionRequestMessage,
  SessionControlsUpdateRequestMessage,
  SessionHistoryRequestMessage,
  SessionListRequestMessage,
  SubagentControlRequestMessage,
  TerminalResizeMessage,
  TranscriptLoadRequestMessage,
  UUID,
  UnregisterDeviceTokenMessage,
  UserInputMessage,
} from '@remi/shared';
import {
  type BrowserLinkMessage,
  type BrowserLinkReceiverRequest,
  decodeBrowserLinkFrame,
  encodeBrowserLinkFrame,
} from '@remi/shared';
import { isBrowserLinkCandidate } from '@remi/shared';
import {
  type FileDownloadMessage,
  type FileFetchBegin,
  type FileFetchCancel,
  type FileFetchComplete,
  type FileFetchRead,
  encodeFileDownloadFrame,
} from '@remi/shared';
import type { Authenticator } from '../auth/authenticator.ts';
import { composerClearResult, composerResult } from '../harness/submission-sequence.ts';
import type { SecurePushAuthority } from '../notifications/secure-push-store';
import { ActionRequestIds } from '../session/action-request-ids.ts';
import { terminalIngress } from '../terminal/ingress.ts';
import type { NativeTerminalTransport } from '../terminal/send-slot.ts';
import { AnswerResults } from './answer-results.ts';
import {
  type ClientMessageEvents,
  type SessionChoiceAuthority,
  createSessionExtra,
} from './client-message-events.ts';
import { isProtectedDirectTerminalTransport } from './peer-helpers.ts';
import { type ClientMessageHandlers, routeClientMessage } from './route-client-message.ts';

/** Internal actual listener provenance, never a client assertion or wire field. */
export type ConnectionListenerTransport = 'public-tls' | 'public-plain' | 'private-control';

/** Connection state */
export type ConnectionState = 'connecting' | 'authenticating' | 'connected' | 'disconnected';
/** Optional resource owner, installed only after its own bounded admission (#1643). */
export interface NativeSocketObserver {
  drain(): void;
  pong(data: Uint8Array): void;
  closed(): void;
  retire(): void;
}
export interface ConnectionTransport {
  readonly readyState: number;
  send(data: string): unknown;
  close(): void;
  getBufferedAmount?(): number;
  ping?(data: Uint8Array): unknown;
}

/**
 * Events emitted by a connection. The per-message portion (`onUserInput`,
 * `onAnswer`, ...) is declared once in `client-message-events.ts` (#900) and
 * inherited here without a `connectionId` -- a `Connection` is already
 * scoped to one peer.
 */
export interface ConnectionEvents extends ClientMessageEvents {
  /** Connection established */
  onConnect: (sessionId: UUID) => void;

  /** Connection closed */
  onDisconnect: (reason: string) => void;

  /** Authentication succeeded */
  onAuthSuccess: (clientFingerprint: string) => void;

  /** Authentication failed */
  onAuthFailed: (error: string, clientFingerprint?: string) => void;

  /** Error occurred */
  onError: (error: Error) => void;
}

/** Connection configuration */
export interface ConnectionConfig {
  /** Server version to report */
  readonly serverVersion: string;

  /** Ping interval in ms */
  readonly pingInterval?: number;

  /** Connection timeout in ms */
  readonly connectionTimeout?: number;

  /**
   * Skip sending HelloAck from Connection (let daemon handle it). The production daemon always sets
   * it: the ack Connection would send carries no `daemonVersion`, no `harnesses` and no harness
   * identity (#1179), so it never reaches a client in production.
   */
  readonly skipHelloAck?: boolean;
  /** Full peer grant, supplied only by the authenticated hub relay. */
  readonly profileUsageRelayCurrent?: () => boolean;
  readonly sessionChoicesRelayAuthority?: SessionChoiceAuthority;

  /** Authenticator instance (if set, authentication is required) */
  readonly authenticator?: Authenticator | undefined;

  /**
   * Startup `[daemon.panes].native_images` gate (#1313). Must be explicitly `true` to admit
   * callers that opted into `native_image_ingress`; `false` or `undefined` fail closed at the
   * connection boundary before full decoding, while unmarked web callers keep their existing path.
   */
  readonly nativeImageIngressEnabled?: boolean | undefined;
}

const DEFAULT_PING_INTERVAL = 30000;
const DEFAULT_CONNECTION_TIMEOUT = 10000;
const DEFAULT_AUTH_CONNECTION_TIMEOUT = 60000;
const SERVER_VERSION = '0.1.0';

/**
 * Consecutive ping ticks allowed to pass with no pong before a connection is
 * force-closed as dead (#662). A transport that dies without a clean close
 * (iOS backgrounding, cellular NAT drop) never fires the WebSocket 'close'
 * event, so without this a stale connection would stay in the session's
 * attached set forever (#795) — never freeing the orphan timeout and
 * lingering as a phantom recipient of broadcasts/fan-out. At the default 30s
 * ping interval this reaps an unresponsive peer after 2-3 intervals (60-90s),
 * comfortably inside the Bun-level idleTimeout backstop in websocket-server.ts.
 */
const MAX_MISSED_PONGS = 2;

/**
 * Represents a single WebSocket connection from a client.
 */
export class Connection {
  readonly id: UUID;
  private state: ConnectionState = 'connecting';
  private sessionId: UUID | null = null;
  private directory: string | null = null;
  private resumeSessionId: UUID | null = null;
  private _mode: 'query' | undefined = undefined;
  private deviceId: string | null = null;
  private clientCapabilities: readonly string[] = [];
  private readonly _peerAddress: string | null;
  private readonly relayChatAuthority: SecurePushAuthority | null;
  /** Authenticated client fingerprint from the Ed25519 challenge-response
   *  (#671), null until `handleAuthResponse` succeeds. Stays null for the
   *  lifetime of the connection when no authenticator is configured (auth
   *  disabled, or this peer was loopback-exempted). */
  private authenticatedFingerprint: string | null = null;
  private authenticatedPublicKey: string | null = null;

  private readonly ws: ConnectionTransport;
  // `Omit` before re-adding `authenticator` so the property isn't inherited
  // from `Required<ConnectionConfig>` and then intersected with the explicit
  // override below: under `exactOptionalPropertyTypes: false`, `Required<>`
  // collapses an already-optional `X | undefined` field down to plain `X`,
  // and intersecting that with `X | undefined` collapses back to `X` --
  // rejecting the `undefined` assignment two lines below. This repo's root
  // tsconfig has the flag on, so this file alone never showed it, but
  // `packages/web`'s stricter-in-other-ways / laxer-here tsconfig checks
  // this file too via the conformance tests (ADR 0014, #946), and the flag
  // is off there. `Omit` sidesteps the collapse regardless of the flag.
  private readonly config: Omit<
    Required<ConnectionConfig>,
    | 'skipHelloAck'
    | 'authenticator'
    | 'profileUsageRelayCurrent'
    | 'nativeImageIngressEnabled'
    | 'sessionChoicesRelayAuthority'
  > & {
    skipHelloAck: boolean;
    authenticator: Authenticator | undefined;
    profileUsageRelayCurrent?: () => boolean;
    sessionChoicesRelayAuthority?: SessionChoiceAuthority;
    nativeImageIngressEnabled?: boolean | undefined;
  };
  private readonly events: Partial<ConnectionEvents>;
  private readonly messageTracker: MessageIdTracker;
  private readonly answerResults = new AnswerResults();

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private nativeObserver: NativeSocketObserver | undefined;
  private nativeEnded = false;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ping ticks since the last pong was received (#662); reset to 0 on pong. */
  private missedPongs = 0;

  constructor(
    ws: ConnectionTransport,
    events: Partial<ConnectionEvents> = {},
    config: Partial<ConnectionConfig> = {},
    id?: UUID,
    peerAddress?: string | null,
    relayChatAuthority?: SecurePushAuthority,
    private readonly listenerTransport: ConnectionListenerTransport = 'public-plain',
  ) {
    this.id = id ?? generateId();
    this.ws = ws;
    this._peerAddress = peerAddress ?? null;
    this.relayChatAuthority = relayChatAuthority ? Object.freeze({ ...relayChatAuthority }) : null;
    this.events = events;
    this.messageTracker = new MessageIdTracker();

    this.config = {
      serverVersion: config.serverVersion ?? SERVER_VERSION,
      pingInterval: config.pingInterval ?? DEFAULT_PING_INTERVAL,
      connectionTimeout:
        config.connectionTimeout ??
        (config.authenticator ? DEFAULT_AUTH_CONNECTION_TIMEOUT : DEFAULT_CONNECTION_TIMEOUT),
      skipHelloAck: config.skipHelloAck ?? false,
      authenticator: config.authenticator,
      ...(config.sessionChoicesRelayAuthority && {
        sessionChoicesRelayAuthority: config.sessionChoicesRelayAuthority,
      }),
      ...(config.profileUsageRelayCurrent && {
        profileUsageRelayCurrent: config.profileUsageRelayCurrent,
      }),
      ...(config.nativeImageIngressEnabled !== undefined && {
        nativeImageIngressEnabled: config.nativeImageIngressEnabled,
      }),
    };

    // Set connection timeout (applies to both auth and hello phases)
    this.connectionTimer = setTimeout(() => {
      if (this.state === 'connecting' || this.state === 'authenticating') {
        this.close('Connection timeout');
      }
    }, this.config.connectionTimeout);

    // If authenticator is configured, send challenge immediately
    if (this.config.authenticator) {
      this.state = 'authenticating';
      const challenge = this.config.authenticator.createChallenge(this.id);
      this.send(challenge);
    }
  }

  /** Get current state */
  get connectionState(): ConnectionState {
    return this.state;
  }

  /** Get session ID (null if not yet connected) */
  get connectionSessionId(): UUID | null {
    return this.sessionId;
  }

  /** Get working directory (null if not specified) */
  get connectionDirectory(): string | null {
    return this.directory;
  }

  /** Get resume session ID (null if not resuming) */
  get connectionResumeSessionId(): UUID | null {
    return this.resumeSessionId;
  }

  /** Connection mode: 'query' for utility clients that should not auto-attach */
  get connectionMode(): 'query' | undefined {
    return this._mode;
  }

  /** Stable per-device identifier from the client's hello, if sent (#662). */
  get connectionDeviceId(): string | null {
    return this.deviceId;
  }

  /**
   * The optional pushed features this client's hello asked for (#1818), such as
   * `chat_acceptance`. Empty for a client that sent none (an older one). Bounded and
   * string-only: it is a request for messages, never an authority.
   */
  get connectionClientCapabilities(): readonly string[] {
    return this.clientCapabilities;
  }

  /** Authenticated client fingerprint, if this connection completed the
   *  Ed25519 challenge-response (#671). Null when unauthenticated. */
  get connectionClientFingerprint(): string | null {
    return this.authenticatedFingerprint;
  }

  /** Internal direct upload identity; absent for capability-only and virtual relay connections. */
  get connectionClientPublicKey(): string | null {
    return this.authenticatedPublicKey;
  }

  /** Machine-asserted relay context, proved locally at upgrade; never a direct signature. */
  get structuredChatProxyAuthority(): SecurePushAuthority | null {
    return this.relayChatAuthority;
  }

  /** TCP peer address captured at upgrade time (server.requestIP), for
   *  local-vs-remote client classification (#650). Null when the transport
   *  did not provide one. */
  get connectionPeerAddress(): string | null {
    return this._peerAddress;
  }

  get connectionListenerTransport(): ConnectionListenerTransport {
    return this.listenerTransport;
  }

  /** Whether this peer opted into native image ingress gating via `hello.clientCapabilities` (#1313). */
  get requestsNativeImageIngress(): boolean {
    return this.clientCapabilities.includes(NATIVE_IMAGE_INGRESS_CAPABILITY);
  }

  /**
   * Native direct image ingress requires an admitted signed direct public-TLS socket (#1313).
   * Plain WS, private control and relay-proxy connections never qualify here.
   */
  get allowsNativeImageIngressTransport(): boolean {
    return (
      this.isConnected &&
      this.listenerTransport === 'public-tls' &&
      this.relayChatAuthority === null &&
      this.authenticatedPublicKey !== null &&
      this.authenticatedFingerprint !== null
    );
  }

  /**
   * Where a native caller may upload an image: the signed public TLS socket above, or a relay child
   * that its hub proved at the upgrade (ADR 0053).
   */
  get allowsNativeImageUpload(): boolean {
    return (
      this.allowsNativeImageIngressTransport ||
      (this.isConnected && this.relayChatAuthority !== null)
    );
  }

  /** True when an opted-in native caller is blocked at the connection boundary (#1313). */
  private isNativeImageIngressRefused(allowed: boolean): boolean {
    if (!this.requestsNativeImageIngress) return false;
    return this.config.nativeImageIngressEnabled !== true || !allowed;
  }

  /** Check if connection is active */
  get isConnected(): boolean {
    return this.state === 'connected';
  }

  /**
   * Handle incoming message.
   * Should be called by the WebSocket server's message handler.
   */
  handleMessage(data: string): void | Promise<void> {
    if (isTerminalViewCandidate(data)) {
      this.handleTerminalViewFrame(data);
      return;
    }
    if (isChatMediaCandidate(data)) {
      this.handleChatMediaFrame(data);
      return;
    }
    if (isFileDownloadCandidate(data)) {
      this.handleFileDownloadFrame(data);
      return;
    }
    if (isBrowserLinkCandidate(data)) {
      if (this.events.onBrowserLinkReceiver) this.handleBrowserLinkFrame(data);
      else if (this.checkAuthorization())
        this.sendError('INVALID_MESSAGE', 'Failed to parse message');
      return;
    }
    if (isStructuredChatCandidate(data)) {
      this.handleStructuredChatFrame(data);
      return;
    }
    if (isComposerCandidate(data)) {
      this.handleComposerFrame(data);
      return;
    }
    if (isComposerClearCandidate(data)) {
      this.handleComposerClearFrame(data);
      return;
    }
    if (isImageInsertionCandidate(data)) {
      this.handleImageInsertionFrame(data);
      return;
    }
    if (isImageStagingCandidate(data)) {
      this.handleImageStagingFrame(data);
      return;
    }
    if (!this.checkAuthorization()) return;
    const message = deserialize(data);
    if (!message) {
      this.sendError('INVALID_MESSAGE', 'Failed to parse message');
      return;
    }

    // Any successfully-parsed message proves the peer is alive (#662 review),
    // not only an explicit 'pong'. The web/mobile client already sends its own
    // keep-alive 'ping' to the server (WebSocketClient's internal heartbeat,
    // 15s default, #664) on top of whatever protocol traffic is flowing, so
    // gating liveness on 'pong' alone force-closed every healthy client
    // connection on a ~60-90s cycle: it never answers the SERVER's ping with a
    // protocol pong. Treating any inbound message as proof-of-life fixes that
    // without depending on the client implementing pong replies correctly.
    this.missedPongs = 0;

    // Hub settings requests (#1805) bypass the generic ACK and de-duplication: the correlated
    // response is the receipt, and a retried write with the same id must still get an answer.
    if (message.type === 'config_read_request' || message.type === 'config_write_request') {
      this.handleConfigRequest(message);
      return;
    }

    // Check for duplicate. A `subagent_control_request` (M2) skips it: its id is the control's
    // request id, and `SubagentControlService` owns repeats (it joins an identical request and
    // refuses an id reused for another action), which a receipt-only answer here would bypass.
    if (
      message.type !== 'native_answer' &&
      message.type !== 'subagent_control_request' &&
      message.type !== 'compact_request' &&
      message.type !== 'handoff_brief_request' &&
      message.type !== 'session_controls_update_request' &&
      this.messageTracker.checkAndMark(message.id)
    ) {
      if (message.type === 'answer') {
        void this.handleAnswer(message, true);
        return;
      }
      // Duplicate - still acknowledge but don't process
      this.sendAck(message.id, 'delivered');
      return;
    }

    // #916: everything below -- the authenticating-state branch AND the
    // connected-state routing -- runs inside one try/catch. A handler is
    // trusted to guard its own throws (most are `async` and unawaited, so a
    // throw there is already a survivable unhandled rejection -- see
    // process-guards.ts). This is the backstop for one that forgets and
    // throws SYNCHRONOUSLY: uncaught, that would escape all the way to
    // `uncaughtException`, whose policy is a fatal exit(1) -- correct for
    // real state corruption, wrong for a client payload. The authenticating
    // branch is in scope too: `handlePing` reaches `this.ws.send` just like
    // any routed handler does, and was not covered before this.
    try {
      // In authenticating state, only accept auth_response
      if (this.state === 'authenticating') {
        if (message.type === 'auth_response') {
          this.routeAuthResponse(message);
        } else if (message.type === 'ping') {
          this.handlePing(message);
        } else {
          this.sendError('AUTH_REQUIRED', 'Authentication required before other messages');
        }
        return;
      }

      // Route by message type (#899): a total map over every client-to-daemon
      // type, so a new registry key breaks this object's compile until it is
      // decided, rather than silently falling through a switch's default.
      const application: { pending?: Promise<void> | undefined } = {};
      const handlers: ClientMessageHandlers = {
        notification_host_request: (message) => {
          if (this.events.onNotificationHostRequest) this.events.onNotificationHostRequest(message);
          else
            this.send(
              createNotificationHostResponse(message.id, { success: false, error: 'UNSUPPORTED' }),
            );
        },
        // Handled by handleTerminalViewFrame before legacy dispatch when TerminalViewService is wired (#1641).
        session_terminal_open: () => this.close('Terminal view unavailable'),
        session_terminal_read: () => this.close('Terminal view unavailable'),
        session_terminal_close: () => this.close('Terminal view unavailable'),

        file_fetch_begin: () => this.close('Invalid file download route'),
        file_fetch_read: () => this.close('Invalid file download route'),
        file_fetch_complete: () => this.close('Invalid file download route'),
        file_fetch_cancel: () => this.close('Invalid file download route'),
        browser_link_receiver_request: () => this.close('Invalid browser link route'),
        chat_submit_request: () => this.close('Invalid structured chat route'),
        composer_submit_request: () => this.close('Invalid composer route'),
        composer_clear_request: () => this.close('Invalid composer clear route'),
        image_insert_request: () => this.close('Invalid image insertion route'),
        // Dedicated raw ingress above owns these, before ordinary deduplication.
        image_upload_begin: () => this.close('Invalid image staging route'),
        image_upload_chunk: () => this.close('Invalid image staging route'),
        image_upload_complete: () => this.close('Invalid image staging route'),
        image_upload_cancel: () => this.close('Invalid image staging route'),
        hello: (m) => this.handleHello(m),
        // Intercepted before this map (handleConfigRequest); reaching here is a routing fault.
        config_read_request: () => this.close('Invalid settings route'),
        config_write_request: () => this.close('Invalid settings route'),
        relay_devices_request: () =>
          this.sendError('UNSUPPORTED', 'Device management requires an enrolled relay channel'),
        relay_device_revoke_request: () =>
          this.sendError('UNSUPPORTED', 'Device management requires an enrolled relay channel'),
        // #1200: only the hub's authenticated, enrolled READY relay peer owns
        // secure registration. Direct transport never infers it from a token.
        secure_push_register_request: (m) =>
          this.send(
            createSecurePushRegisterResponse(m.id, { success: false, error: 'UNSUPPORTED' }),
          ),
        secure_push_unregister_request: (m) =>
          this.send(
            createSecurePushUnregisterResponse(m.id, { success: false, error: 'UNSUPPORTED' }),
          ),
        user_input: (m) => this.handleUserInput(m),
        handoff_brief_request: (m) => this.handleHandoffBrief(m),
        compact_request: (m) => this.handleCompactRequest(m),
        session_controls_update_request: (m) => this.handleSessionControlsUpdateRequest(m),
        subagent_control_request: (m) => this.handleSubagentControlRequest(m),
        answer: (m) => this.handleAnswer(m),
        native_answer: (m) => this.handleNativeAnswer(m),
        bullet_expand_request: (m) => this.handleBulletExpandRequest(m),
        session_list_request: (m) => this.handleSessionListRequest(m),
        recent_repositories_request: (m) => this.handleRecentRepositoriesRequest(m),
        profile_usage_request: (m) => {
          if (this.admitProfileUsage(m.id))
            this.events.onProfileUsageRequest?.(m.id, this.profileUsageAllowed);
        },
        profile_usage_refresh_request: (m) => {
          if (this.admitProfileUsage(m.id))
            void this.events.onProfileUsageRefreshRequest?.(
              m.id,
              m.profileId,
              this.profileUsageAllowed,
            );
        },
        session_profiles_request: (m) => {
          if (!this.events.onSessionProfilesRequest) {
            this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${m.type}`);
            return;
          }
          this.sendAck(m.id, 'delivered');
          this.events.onSessionProfilesRequest(m.id, m.directory);
        },
        session_choices_request: (m) => {
          application.pending = this.runSessionChoice(
            m.id,
            this.events.onSessionChoicesRequest &&
              (() => this.events.onSessionChoicesRequest?.(m, this.sessionChoiceAuthority)),
          );
        },
        profile_status_request: (m) => {
          if (!this.events.onProfileStatusRequest) {
            this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${m.type}`);
            return;
          }
          this.sendAck(m.id, 'delivered');
          this.events.onProfileStatusRequest(m.id);
        },
        profile_check_request: (m) => {
          if (!this.events.onProfileCheckRequest) {
            this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${m.type}`);
            return;
          }
          this.sendAck(m.id, 'delivered');
          this.events.onProfileCheckRequest(m.id, m.profileId);
        },
        profile_settings_request: (m) => {
          if (!this.events.onProfileSettingsRequest) {
            this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${m.type}`);
            return;
          }
          this.sendAck(m.id, 'delivered');
          this.events.onProfileSettingsRequest(m.id, m.profileId);
        },
        profile_guide_request: (m) => {
          if (!this.events.onProfileGuideRequest) {
            this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${m.type}`);
            return;
          }
          this.sendAck(m.id, 'delivered');
          this.events.onProfileGuideRequest(m.id, {
            action: m.action,
            ...(m.profileId !== undefined && { profileId: m.profileId }),
            ...(m.label !== undefined && { label: m.label }),
            ...(m.harnesses !== undefined && { harnesses: m.harnesses }),
            ...(m.expects !== undefined && { expects: m.expects }),
            ...(m.directory !== undefined && { directory: m.directory }),
          });
        },
        transcript_load_request: (m) => this.handleTranscriptLoadRequest(m),
        create_session_request: (m) => {
          const pending = this.handleCreateSessionRequest(m);
          if (pending) application.pending = pending;
        },
        terminal_resize: (m) => this.handleTerminalResize(m),
        kill_session_request: (m) => this.handleKillSessionRequest(m),
        resume_session_request: (m) => this.handleResumeSessionRequest(m),
        session_history_request: (m) => this.handleSessionHistoryRequest(m),
        detach_session: (m) => this.handleDetachSession(m),
        register_device_token: (m) => this.handleRegisterDeviceToken(m),
        unregister_device_token: (m) => this.handleUnregisterDeviceToken(m),
        ping: (m) => this.handlePing(m),
        pong: () => {
          // Explicit protocol-level liveness reply. Redundant with the
          // any-message reset above (kept as documentation of intent and a
          // second line of defense if that reset is ever narrowed).
          this.missedPongs = 0;
        },
        // Client acknowledging our message - just track (no-op). #899's trap:
        // `ack` is tagged 'both' (not 'c2d') precisely because this case is
        // real and accepting, not a forgotten one -- see MESSAGE_DIRECTION's
        // comment on `ack` and ClientToDaemonType's doc comment.
        ack: 'ignore',
        // Reachable only if a client resends auth_response after already
        // completing (or skipping) the handshake -- the authenticating-state
        // branch above intercepts the normal case before this map is ever
        // consulted. Kept as a real handler (not 'ignore') for defense in
        // depth: `handleAuthResponse` itself guards on state and answers
        // INVALID_STATE, a more specific reply than falling through to
        // UNKNOWN_MESSAGE would have given.
        auth_response: (m) => this.routeAuthResponse(m),
      };
      const routed = routeClientMessage(message, handlers);
      if (!routed) {
        this.sendError('UNKNOWN_MESSAGE', `Unknown message type: ${message.type}`);
      }
      return application.pending;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      // Insurance consistent with this guard's own thesis (#916 review): NOT
      // currently reachable -- the wired `onError` (trivial-events.ts) only
      // logs and `send()` guards on `readyState`, so neither throws today --
      // but `onError` is a caller-supplied callback and `ws.send` can still
      // race a closing socket, and a guard whose own report can throw would
      // undermine the reason this try/catch exists. Each half is independent
      // and best-effort; `onError` runs first, so the fault is already
      // logged before the reply is even attempted.
      try {
        this.events.onError?.(error);
      } catch {
        // Nothing left to safely report a throwing onError callback to.
      }
      try {
        this.sendError('INTERNAL_ERROR', `Handler for '${message.type}' failed: ${error.message}`);
      } catch {
        // Socket likely closing; the peer gets no reply instead of a crash.
      }
    }
  }

  /** Original units bypass legacy ACK/dedupe; only the installed service owns effects. */
  handleFileDownloadFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (!this.events.onFileDownload) {
      this.sendError('INVALID_MESSAGE', 'Failed to parse message');
      return;
    }
    const ingress = decodeFileDownloadIngress(data);
    if (ingress.kind === 'uncorrelatable' || !this.isConnected) {
      this.close('Invalid file download frame');
      return;
    }
    this.missedPongs = 0;
    try {
      const pending = this.events.onFileDownload(ingress);
      if (pending) void pending.catch(() => this.close('File download unavailable'));
    } catch {
      this.close('File download unavailable');
    }
  }

  /** ADR 0054. A frame that cannot be answered ends the connection, as in ADR 0045. */
  handleChatMediaFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (this.state === 'authenticating') {
      // Still challenged: nothing of the frame is read.
      this.sendError('AUTH_REQUIRED', 'Authentication required before other messages');
      return;
    }
    const ingress = decodeChatMediaIngress(data);
    if (!ingress || !this.isConnected) {
      this.close('Invalid chat media frame');
      return;
    }
    this.missedPongs = 0;
    if (!this.events.onChatMedia) {
      const { sessionId, requestId, operation } = chatMediaCorrelation(ingress);
      this.sendChatMediaFrame({
        type: 'chat_media_refused',
        id: generateId(),
        timestamp: now(),
        sessionId,
        requestId,
        operation,
        code: 'unavailable',
      });
      return;
    }
    try {
      const pending = this.events.onChatMedia(ingress);
      if (pending) void pending.catch(() => this.close('Chat media unavailable'));
    } catch {
      this.close('Chat media unavailable');
    }
  }

  /**
   * Whether the socket took the frame. A chunk needs an empty one: it never lengthens a queue that
   * an answer would have to wait in, and the client asks for it again.
   */
  sendChatMediaFrame(message: ChatMediaResponse): boolean {
    if (!this.isConnected || this.ws.readyState !== WebSocket.OPEN) return false;
    if (message.type === 'chat_media_fetch_chunk' && this.ws.getBufferedAmount?.() !== 0)
      return false;
    return this.ws.send(encodeChatMediaFrame(message)) !== 0;
  }

  /** No generic ACK/error or approval-connection close for optional terminal pressure. */
  handleTerminalViewFrame(raw: string | Uint8Array): void {
    if (!this.checkAuthorization() || !this.isConnected || !this.events.onTerminalView) return;
    const ingress = terminalIngress(raw);
    if (!ingress) return;
    this.missedPongs = 0;
    try {
      this.events.onTerminalView(ingress);
    } catch {
      // The domain owner retains any entered native ownership; never retry here.
    }
  }

  /** Send one bounded terminal control frame on an eligible protected direct or Relay child socket. */
  sendTerminalControl(raw: string): boolean {
    if (
      !this.isConnected ||
      (!isProtectedDirectTerminalTransport(this) && !this.terminalRelayChild) ||
      this.ws.readyState !== WebSocket.OPEN ||
      Buffer.byteLength(raw) > TERMINAL_VIEW_LIMITS.frameBytes
    )
      return false;
    try {
      return this.ws.send(raw) !== 0;
    } catch {
      return false;
    }
  }

  /** The service admits a real view before creating this narrow native adapter. */
  terminalTransport(): NativeTerminalTransport | null {
    const ws = this.ws;
    const buffered = ws.getBufferedAmount;
    const ping = ws.ping;
    if (
      !this.isConnected ||
      (!isProtectedDirectTerminalTransport(this) && !this.terminalRelayChild) ||
      !buffered ||
      !ping
    )
      return null;
    return {
      get readyState() {
        return ws.readyState;
      },
      getBufferedAmount: () => buffered.call(ws),
      send: (text) => ws.send(text),
      ping: (nonce) => ping.call(ws, nonce),
    };
  }

  /** The upgrade proved the local capability and the Relay descriptor. */
  get terminalRelayChild(): boolean {
    return this.structuredChatProxyAuthority !== null;
  }

  observeNativeSocket(observer: NativeSocketObserver): (() => void) | null {
    if (this.nativeEnded || this.nativeObserver || !this.isConnected) return null;
    this.nativeObserver = observer;
    return () => {
      if (this.nativeObserver === observer) this.nativeObserver = undefined;
    };
  }

  nativeSocketDrained(): void {
    const observer = this.nativeObserver;
    try {
      observer?.drain();
    } catch {
      this.nativeSocketClosed();
    }
  }

  /** Only the actual native callback; never a domain pong or a trust decision. */
  nativeSocketPong(data: Uint8Array): void {
    const observer = this.nativeObserver;
    try {
      observer?.pong(data);
    } catch {
      this.nativeSocketClosed();
    }
  }

  nativeSocketClosed(): void {
    this.nativeEnded = true;
    const observer = this.nativeObserver;
    this.nativeObserver = undefined;
    try {
      observer?.closed();
    } catch {
      /* Unknown ownership remains charged. */
    }
  }

  /** Installed service only: original units bypass ordinary ACK/deduplication. */
  handleBrowserLinkFrame(data: string | Uint8Array): void {
    if (!this.events.onBrowserLinkReceiver || !this.checkAuthorization()) return;
    const request = decodeBrowserLinkFrame(data);
    if (request?.type !== 'browser_link_receiver_request' || !this.isConnected) {
      this.close('Invalid browser link frame');
      return;
    }
    this.missedPongs = 0;
    try {
      const pending = this.events.onBrowserLinkReceiver(request);
      if (pending) void pending.catch(() => this.close('Browser links unavailable'));
    } catch {
      this.close('Browser links unavailable');
    }
  }

  /** Best effort only: a positive send is not an application delivery or Open acknowledgement. */
  sendBrowserLinkFrame(message: Exclude<BrowserLinkMessage, BrowserLinkReceiverRequest>): boolean {
    try {
      if (
        !this.isConnected ||
        this.ws.readyState !== WebSocket.OPEN ||
        !this.ws.getBufferedAmount ||
        this.ws.getBufferedAmount() !== 0
      )
        return false;
      const status = this.ws.send(encodeBrowserLinkFrame(message));
      return typeof status === 'number' && status > 0;
    } catch {
      return false;
    }
  }

  /** One bounded send attempt only; positive status is not client receipt or an OS Save. */
  sendFileDownloadFrame(
    message: Exclude<
      FileDownloadMessage,
      FileFetchBegin | FileFetchRead | FileFetchComplete | FileFetchCancel
    >,
  ): boolean {
    try {
      if (
        !this.isConnected ||
        this.ws.readyState !== WebSocket.OPEN ||
        !this.ws.getBufferedAmount ||
        this.ws.getBufferedAmount() !== 0
      )
        return false;
      const status = this.ws.send(encodeFileDownloadFrame(message));
      return typeof status === 'number' && status > 0;
    } catch {
      return false;
    }
  }

  /** Strict original input bypasses legacy ACK/deduplication; the host owns sequencing. */
  handleStructuredChatFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    const request = decodeStructuredChatFrame(data);
    if (request?.type !== 'chat_submit_request' || !this.isConnected) {
      this.close('Invalid structured chat frame');
      return;
    }
    this.missedPongs = 0;
    const reply = (outcome: import('@remi/shared').ChatSubmitOutcome) =>
      this.send({
        ...outcome,
        type: 'chat_submit_result',
        id: generateId(),
        timestamp: now(),
        requestId: request.id,
        sessionId: request.sessionId,
        seq: request.seq,
      });
    const failed = () => {
      try {
        reply({ outcome: 'uncertain', code: 'delivery_unknown' });
      } catch {
        this.close('Structured chat unavailable');
      }
    };
    try {
      if (!this.events.onStructuredChat) reply({ outcome: 'refused', code: 'unavailable' });
      else void Promise.resolve(this.events.onStructuredChat(request)).catch(failed);
    } catch {
      failed();
    }
  }

  /** Strict original input (ADR 0053); the host owns admission, sequencing and the result. */
  handleComposerFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (this.state === 'authenticating') {
      // Still challenged: nothing of the frame is read.
      this.sendError('AUTH_REQUIRED', 'Authentication required before other messages');
      return;
    }
    const request = decodeComposerFrame(data);
    if (request?.type !== 'composer_submit_request' || !this.isConnected) {
      this.close('Invalid composer frame');
      return;
    }
    this.missedPongs = 0;
    const reply = (outcome: ComposerSubmitOutcome) => {
      try {
        this.send(composerResult(request, outcome));
      } catch {
        this.close('Composer unavailable');
      }
    };
    const failed = () => reply({ outcome: 'uncertain', code: 'delivery_unknown' });
    try {
      if (!this.events.onComposerSubmit) reply({ outcome: 'refused', code: 'unavailable' });
      else void Promise.resolve(this.events.onComposerSubmit(request)).catch(failed);
    } catch {
      failed();
    }
  }

  handleComposerClearFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (this.state === 'authenticating') {
      this.sendError('AUTH_REQUIRED', 'Authentication required before other messages');
      return;
    }
    const request = decodeComposerClearFrame(data);
    if (request?.type !== 'composer_clear_request' || !this.isConnected) {
      this.close('Invalid composer clear frame');
      return;
    }
    this.missedPongs = 0;
    const reply = (outcome: import('@remi/shared').ComposerClearOutcome) => {
      try {
        this.send(composerClearResult(request, outcome));
      } catch {
        this.close('Composer unavailable');
      }
    };
    const failed = () => reply({ outcome: 'uncertain' });
    try {
      if (!this.events.onComposerClear) reply({ outcome: 'refused', code: 'unavailable' });
      else void Promise.resolve(this.events.onComposerClear(request)).catch(failed);
    } catch {
      failed();
    }
  }

  /**
   * Hub settings (#1805, ADR 0052). The frame was decoded strictly by `deserialize`; the installed
   * host decides the route and the grant. Without a host (a session daemon, a standalone process)
   * the answer is `CONFIG_UNSUPPORTED`; a host failure is `CONFIG_READ_FAILED` or
   * `CONFIG_WRITE_FAILED`, never a silent drop.
   */
  private handleConfigRequest(request: ConfigReadRequestMessage | ConfigWriteRequestMessage): void {
    const refuse = (unsupported: boolean) => {
      const message = unsupported
        ? 'This remi process does not serve settings; connect to the hub on this machine.'
        : 'The hub could not answer the settings request.';
      try {
        this.send(
          request.type === 'config_read_request'
            ? createConfigReadResponse(request.id, {
                ok: false,
                error: { code: unsupported ? 'CONFIG_UNSUPPORTED' : 'CONFIG_READ_FAILED', message },
              })
            : createConfigWriteResponse(request.id, {
                ok: false,
                errors: [
                  { code: unsupported ? 'CONFIG_UNSUPPORTED' : 'CONFIG_WRITE_FAILED', message },
                ],
              }),
        );
      } catch {
        this.close('Settings unavailable');
      }
    };
    if (!this.isConnected) {
      this.close('Invalid settings frame');
      return;
    }
    if (!this.events.onConfigRequest) {
      refuse(true);
      return;
    }
    const failed = () => refuse(false);
    try {
      const pending = this.events.onConfigRequest(request);
      if (pending) void pending.catch(failed);
    } catch {
      failed();
    }
  }

  /** Exact original insertion frames bypass ordinary deduplication; retries belong to the coordinator. */
  handleImageInsertionFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (!this.isConnected) {
      this.close('Invalid image insertion frame');
      return;
    }
    const sendUnavailable = (correlation: { requestId: string; sessionId: string }) => {
      try {
        this.send({
          type: 'image_insert_result',
          id: generateId(),
          timestamp: now(),
          requestId: correlation.requestId,
          sessionId: correlation.sessionId,
          outcome: 'refused',
          code: 'unavailable',
        });
      } catch {
        this.close('Image insertion unavailable');
      }
    };
    if (
      this.isNativeImageIngressRefused(this.allowsNativeImageIngressTransport) ||
      !this.events.onImageInsert
    ) {
      const correlation = extractImageInsertionRefusalCorrelation(data);
      if (!correlation) {
        this.close('Invalid image insertion frame');
        return;
      }
      this.missedPongs = 0;
      sendUnavailable(correlation);
      return;
    }
    const ingress = decodeImageInsertionIngress(data);
    if (ingress.kind === 'uncorrelatable') {
      this.close('Invalid image insertion frame');
      return;
    }
    this.missedPongs = 0;
    const correlation =
      ingress.kind === 'request'
        ? { requestId: ingress.request.id, sessionId: ingress.request.sessionId }
        : ingress.correlation;
    const failed = () => sendUnavailable(correlation);
    try {
      const pending = this.events.onImageInsert(ingress);
      if (pending) void pending.catch(failed);
    } catch {
      failed();
    }
  }

  /** Staging bounds and duplicate-member checks run before JSON conversion or ID tracking. */
  handleImageStagingFrame(data: string | Uint8Array): void {
    if (!this.checkAuthorization()) return;
    if (!this.isConnected) {
      this.close('Invalid image staging frame');
      return;
    }
    const sendUnavailable = (correlation: {
      requestId: string;
      sessionId: string;
      operation:
        | 'image_upload_begin'
        | 'image_upload_chunk'
        | 'image_upload_complete'
        | 'image_upload_cancel';
    }) => {
      try {
        this.send({
          type: 'image_upload_refused',
          id: generateId(),
          timestamp: now(),
          requestId: correlation.requestId,
          sessionId: correlation.sessionId,
          operation: correlation.operation,
          code: 'unavailable',
        });
      } catch {
        this.close('Image staging unavailable');
      }
    };
    if (
      this.isNativeImageIngressRefused(this.allowsNativeImageUpload) ||
      !this.events.onImageUpload
    ) {
      const correlation = extractImageStagingRefusalCorrelation(data);
      if (!correlation) {
        this.close('Invalid image staging frame');
        return;
      }
      this.missedPongs = 0;
      sendUnavailable(correlation);
      return;
    }
    const ingress = decodeImageStagingIngress(data);
    if (ingress.kind === 'uncorrelatable') {
      this.close('Invalid image staging frame');
      return;
    }
    this.missedPongs = 0;
    const correlation =
      ingress.kind === 'request'
        ? {
            requestId: ingress.request.id,
            sessionId: ingress.request.sessionId,
            operation: ingress.request.type,
          }
        : ingress.correlation;
    try {
      const pending = this.events.onImageUpload(ingress);
      if (pending)
        void pending.catch(() => {
          // Fixed text: neither diagnostics nor client bytes enter a protocol reply.
          sendUnavailable(correlation);
        });
    } catch {
      sendUnavailable(correlation);
    }
  }

  /** Shared by the authenticating-state branch and the post-connect handler
   *  map: both may see a real `auth_response` (see the map entry's comment
   *  on why the latter is reachable only defensively). */
  private routeAuthResponse(message: AuthResponseMessage): void {
    this.handleAuthResponse(message).catch((err) => {
      this.send(createAuthResult(false, undefined, 'INTERNAL_AUTH_ERROR'));
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      this.close('Authentication error');
    });
  }

  /**
   * Handle connection close.
   * Should be called by the WebSocket server's close handler.
   */
  handleClose(): void {
    this.cleanup('Client disconnected');
  }

  /**
   * Handle connection error.
   * Should be called by the WebSocket server's error handler.
   */
  handleError(error: Error): void {
    this.events.onError?.(error);
  }

  /**
   * Send a protocol message to the client.
   */
  send(message: ProtocolMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      const visible = forSessionControlsClient(message, this.clientCapabilities);
      if (visible) this.ws.send(serialize(visible));
    }
  }

  /**
   * Close the connection.
   *
   * `cleanup()` runs BEFORE `ws.close()` so this reason is the one recorded:
   * closing the raw socket can synchronously re-enter the framework's own
   * 'close' handler (`handleClose()` -> `cleanup('Client disconnected')`)
   * before this call returns, and `cleanup()`'s state guard makes that
   * re-entrant call a no-op (#662) rather than overwriting this reason.
   */
  close(reason = 'Server closing connection'): void {
    if (this.state !== 'disconnected') {
      this.sendError('CLOSING', reason);
      this.cleanup(reason);
      this.ws.close();
    }
  }

  private async handleAuthResponse(message: AuthResponseMessage): Promise<void> {
    if (this.state !== 'authenticating' || !this.config.authenticator) {
      this.sendError('INVALID_STATE', 'Not in authenticating state');
      return;
    }

    const { result, verifiedFingerprint, verifiedPublicKey } =
      await this.config.authenticator.verifyResponse(
        this.id,
        message,
        // A pairing claim held for the person's decision stops waiting once this socket is gone.
        { isOpen: () => this.state !== 'disconnected' && this.ws.readyState === WebSocket.OPEN },
      );
    this.send(result);

    if (result.success) {
      // Auth passed; transition to 'connecting' (waiting for hello). Bind the
      // server-derived fingerprint (#671), never `message.clientFingerprint`
      // — that field is client-claimed and unverified; the Authenticator
      // guarantees `verifiedFingerprint` is set whenever `result.success`.
      this.state = 'connecting';
      this.authenticatedFingerprint = verifiedFingerprint ?? null;
      this.authenticatedPublicKey = verifiedPublicKey ?? null;
      this.events.onAuthSuccess?.(this.authenticatedFingerprint ?? '');
    } else {
      this.events.onAuthFailed?.(result.error ?? 'unknown', message.clientFingerprint);
      this.close(`Authentication failed: ${result.error}`);
    }
  }

  private handleHello(message: HelloMessage): void {
    if (this.state !== 'connecting') {
      this.sendError('INVALID_STATE', 'Already connected');
      return;
    }

    // Clear connection timeout
    if (this.connectionTimer) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    }

    // Use connection ID as session ID for consistency
    // This ensures the same ID is used everywhere
    this.sessionId = this.id;
    this.directory = message.directory ?? null;
    this.resumeSessionId = message.resumeSessionId ?? null;
    this._mode = message.mode === 'query' ? 'query' : undefined;
    this.deviceId = message.deviceId ?? null;
    this.clientCapabilities = sanitizeClientCapabilities(message.clientCapabilities);
    this.state = 'connected';

    // Send hello ack (unless skipHelloAck is set, which lets daemon handle it)
    if (!this.config.skipHelloAck) {
      // No daemonVersion here (#539), no `harnesses` or harness identity (#1179), and an empty
      // `capabilities` (#1237; `createHelloAck` still stamps the protocol version): the production
      // daemon always sets skipHelloAck and acks via connection-events.ts, which stamps them all,
      // so this ack never reaches a client in production. This branch only serves library
      // consumers of WebSocketServer, which must not rely on its capabilities for `hubSupport`.
      this.send(createHelloAck(this.config.serverVersion, this.sessionId));
    }

    // Acknowledge the hello
    this.sendAck(message.id, 'delivered');

    // Start ping timer
    this.startPingTimer();

    // Notify
    this.events.onConnect?.(this.sessionId);
  }

  private handleUserInput(message: UserInputMessage): void {
    if (this.state !== 'connected') {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }

    // Acknowledge receipt
    this.sendAck(message.id, 'delivered');

    // Notify
    this.events.onUserInput?.(
      message.sessionId,
      message.content,
      message.raw,
      message.claudeSessionId,
      message.id,
    );
  }

  /**
   * M2: take over or hand back a delegated worker. The connection refuses only what it can tell
   * alone (not connected, query mode, no host); every authority check is the host's. The receipt
   * ACK settles nothing: the result is the `subagent_control_result` the host sends.
   */
  private handleSubagentControlRequest(message: SubagentControlRequestMessage): void {
    if (this.state !== 'connected') {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }
    if (!this.events.onSubagentControl || this._mode === 'query') {
      this.send(createSubagentControlResult(message.id, message.sessionId, 'refused'));
      return;
    }
    this.sendAck(message.id, 'delivered');
    void Promise.resolve(
      this.events.onSubagentControl(message.sessionId, message.id, message.action),
    ).catch((err) => {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      if (this.state === 'connected') {
        this.send(createSubagentControlResult(message.id, message.sessionId, 'uncertain'));
      }
    });
  }

  private readonly compactRequests = new ActionRequestIds(256);
  private readonly handoffRequests = new ActionRequestIds(256);
  private readonly controlsUpdateRequests = new ActionRequestIds(256);

  private handleSessionControlsUpdateRequest(message: SessionControlsUpdateRequestMessage): void {
    if (!this.isConnected) {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }
    if (!this.events.onSessionControlsUpdate) {
      this.send(
        createSessionControlsUpdateResult(message.id, message.sessionId, 'refused', {
          code: 'unsupported',
          reason: 'Session controls updates are unavailable.',
        }),
      );
      return;
    }
    if (this._mode === 'query') {
      this.send(
        createSessionControlsUpdateResult(message.id, message.sessionId, 'refused', {
          code: 'not_attached',
        }),
      );
      return;
    }
    if (message.id.length > 128 || !this.controlsUpdateRequests.claim(message.id)) {
      this.send(
        createError(
          'REQUEST_REFUSED',
          'Session controls update request already used or capacity reached',
          { requestId: message.id },
        ),
      );
      return;
    }
    this.sendAck(message.id, 'delivered');
    const handle = this.events.onSessionControlsUpdate;
    void Promise.resolve()
      .then(() => handle(message))
      .catch((err) => {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (this.checkAuthorization(true)) {
          this.send(
            createSessionControlsUpdateResult(message.id, message.sessionId, 'failed', {
              code: 'failed',
              reason: 'Session controls update failed unexpectedly.',
            }),
          );
        }
      })
      .finally(() => this.controlsUpdateRequests.settle(message.id));
  }

  private handleCompactRequest(message: CompactRequestMessage): void {
    if (!this.isConnected) {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }
    if (!this.events.onCompactRequest) {
      this.sendError('UNKNOWN_MESSAGE', 'Compaction is unavailable');
      return;
    }
    if (this._mode === 'query') {
      this.send(
        createCompactResult(message.id, message.sessionId, 'refused', { code: 'not_attached' }),
      );
      return;
    }
    if (message.id.length > 128 || !this.compactRequests.claim(message.id)) {
      this.send(
        createError('REQUEST_REFUSED', 'Compaction request already used or capacity reached', {
          requestId: message.id,
        }),
      );
      return;
    }
    this.sendAck(message.id, 'delivered');
    const handle = this.events.onCompactRequest;
    void Promise.resolve()
      .then(() => handle(message.sessionId, message.id, message.instructions))
      .catch((err) => {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
        this.send(
          createCompactResult(message.id, message.sessionId, 'failed', { code: 'unavailable' }),
        );
      })
      .finally(() => this.compactRequests.settle(message.id));
  }

  private handleHandoffBrief(message: HandoffBriefRequest): void {
    if (!this.isConnected) {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }
    if (!this.events.onHandoffBrief || this._mode === 'query') {
      this.send({
        type: 'handoff_brief_result',
        id: generateId(),
        timestamp: now(),
        requestId: message.id,
        sessionId: message.sessionId,
        outcome: 'refused',
        code: this._mode === 'query' ? 'not_attached' : 'unavailable',
      });
      return;
    }
    if (message.id.length > 128 || !this.handoffRequests.claim(message.id)) {
      this.send(
        createError('REQUEST_REFUSED', 'Handoff request already used or capacity reached', {
          requestId: message.id,
        }),
      );
      return;
    }
    this.sendAck(message.id, 'delivered');
    const handle = this.events.onHandoffBrief;
    void Promise.resolve()
      .then(() => handle(message, (result) => this.send(result)))
      .catch((err) => {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
        this.send({
          type: 'handoff_brief_result',
          id: generateId(),
          timestamp: now(),
          requestId: message.id,
          sessionId: message.sessionId,
          outcome: 'refused',
          code: 'unavailable',
        });
      })
      .finally(() => this.handoffRequests.settle(message.id));
  }

  private async handleNativeAnswer(message: NativeAnswerMessage): Promise<void> {
    if (this.state !== 'connected') {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }
    let outcome: import('@remi/shared').AnswerResultOutcome = 'stale';
    try {
      // The proof is itself verified against current child authority. A local
      // capability/connection does not grant an unsigned choice or cache alias.
      outcome = (await this.events.onNativeAnswer?.(message)) ?? 'stale';
    } catch {
      outcome = 'uncertain';
    }
    if (this.state === 'connected')
      this.send(createAnswerResult(message.id, message.sessionId, message.questionId, outcome));
  }

  private async handleAnswer(message: AnswerMessage, recognizedDuplicate = false): Promise<void> {
    if (this.state !== 'connected') {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }

    // Notify. Forward the structured AskUserQuestion parts (#627) when present so
    // the daemon can answer the held hook (selections, #1127) or cancel it, and a
    // "No"'s message for a held permission prompt (#1126).
    const extra: AnswerExtras | undefined =
      message.selections !== undefined ||
      message.cancel !== undefined ||
      message.message !== undefined
        ? { selections: message.selections, cancel: message.cancel, message: message.message }
        : undefined;
    const result = await this.answerResults.run(message, recognizedDuplicate, async () => {
      const outcome = await this.events.onAnswer?.(
        message.sessionId,
        message.questionId,
        message.answer,
        message.claudeSessionId,
        extra,
      );
      return outcome ?? 'uncertain';
    });
    if (this.state === 'connected') this.send(result);
  }

  private handleBulletExpandRequest(message: BulletExpandRequestMessage): void {
    if (this.state !== 'connected') {
      this.sendError('NOT_CONNECTED', 'Connection not established');
      return;
    }

    if (!this.events.onBulletExpandRequest) {
      this.sendError('UNSUPPORTED', 'Bullet expansion not available');
      return;
    }

    // Acknowledge receipt
    this.sendAck(message.id, 'delivered');

    // Notify - the CLI will handle sending the response
    this.events.onBulletExpandRequest(message.sessionId, message.bulletId, message.id);
  }

  private handleRecentRepositoriesRequest(message: RecentRepositoriesRequestMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onRecentRepositoriesRequest?.(message.id, message.limit);
  }

  private handleSessionListRequest(message: SessionListRequestMessage): void {
    // Session list can be requested before full connection (no state check)
    this.sendAck(message.id, 'delivered');
    this.events.onSessionListRequest?.(message.id, message.includeExternal ?? false);
  }

  private handleTranscriptLoadRequest(message: TranscriptLoadRequestMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onTranscriptLoadRequest?.(message.sessionId, message.id);
  }

  private readonly sessionChoiceConnected = () =>
    this.isConnected && this.ws.readyState === WebSocket.OPEN && this.checkAuthorization(true);

  private readonly sessionChoiceAuthority: SessionChoiceAuthority = {
    wait: () =>
      this.sessionChoiceConnected() && (this.config.sessionChoicesRelayAuthority?.wait() ?? true),
    current: () =>
      this.sessionChoiceConnected() &&
      (this.config.sessionChoicesRelayAuthority?.current() ?? true),
  };

  private choiceWindowUntil = 0;
  private choicesInWindow = 0;

  private async runSessionChoice(
    requestId: UUID,
    handle?: () => void | Promise<void>,
  ): Promise<void> {
    if (!this.isConnected) {
      this.send(createError('NOT_CONNECTED', 'Connection not established', { requestId }));
      return;
    }
    if (!handle || !this.clientCapabilities.includes(SESSION_CONTROLS_CAPABILITY)) {
      this.send(createError('UNSUPPORTED', 'Session choices are unavailable', { requestId }));
      return;
    }
    const now = performance.now();
    if (now >= this.choiceWindowUntil) {
      this.choiceWindowUntil = now + 15_000;
      this.choicesInWindow = 0;
    }
    if (this.choicesInWindow >= 8) {
      this.send(createError('BUSY', 'Too many session choice requests', { requestId }));
      return;
    }
    this.choicesInWindow++;
    this.sendAck(requestId, 'delivered');
    try {
      await handle();
    } catch (error) {
      this.events.onError?.(error instanceof Error ? error : new Error(String(error)));
      if (await this.sessionChoiceAuthority.wait())
        this.send(createError('INTERNAL_ERROR', 'Session choices are unavailable', { requestId }));
    }
  }

  private handleCreateSessionRequest(message: CreateSessionRequestMessage): void | Promise<void> {
    const extra = createSessionExtra(message);
    if (message.model !== undefined || message.effort !== undefined) {
      return this.runSessionChoice(
        message.id,
        this.events.onCreateSessionRequest &&
          (() =>
            this.events.onCreateSessionRequest?.(
              message.directory,
              message.id,
              extra,
              this.sessionChoiceAuthority,
            )),
      );
    }
    this.sendAck(message.id, 'delivered');
    void this.events.onCreateSessionRequest?.(message.directory, message.id, extra);
  }

  private handleKillSessionRequest(message: KillSessionRequestMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onKillSessionRequest?.(message.sessionId, message.id);
  }

  private handleResumeSessionRequest(message: ResumeSessionRequestMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onResumeSessionRequest?.(message.sessionId, message.id);
  }

  private handleSessionHistoryRequest(message: SessionHistoryRequestMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onSessionHistoryRequest?.(message.id, message.limit);
  }

  private handleDetachSession(message: DetachSessionMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onDetachSession?.(message.sessionId, message.id);
  }

  private handleRegisterDeviceToken(message: RegisterDeviceTokenMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onRegisterDeviceToken?.(message.token, message.platform, message.pushPrefs);
  }

  /**
   * Deliberate exception to the "ack acknowledges receipt, fires before the
   * domain event" pattern used everywhere else in this class (see
   * handleUserInput, handleRegisterDeviceToken, etc.): the unregister path is
   * fully synchronous all the way down to `fs.writeFileSync` (DeviceTokenStore
   * .unregister -> .persist), so firing the event FIRST and acking AFTER turns
   * this ack into a genuine "tombstone committed to disk" signal. The web
   * client (#690) awaits this exact ack, correlated by message id, before
   * re-registering with sibling connections — without this ordering the ack
   * would only mean "message received", not "safe to race a re-register
   * against", and the two-process race the tombstone design depends on
   * winning would be unguaranteed.
   */
  private handleUnregisterDeviceToken(message: UnregisterDeviceTokenMessage): void {
    this.events.onUnregisterDeviceToken?.(message.token);
    this.sendAck(message.id, 'delivered');
  }

  private handleTerminalResize(message: TerminalResizeMessage): void {
    this.sendAck(message.id, 'delivered');
    this.events.onTerminalResize?.(message.cols, message.rows);
  }

  private handlePing(message: PingMessage): void {
    // Send pong
    this.send(createPong(message.id));
  }

  private sendAck(messageId: UUID, state: Acknowledgment['state']): void {
    const ack: Acknowledgment = {
      messageId,
      state,
      timestamp: now(),
    };
    this.send(createAck(ack));
  }

  private sendError(code: string, message: string): void {
    this.send(createError(code, message));
  }

  private readonly profileUsageAllowed = (): boolean => {
    if (this.state !== 'connected' || this._mode === 'query') return false;
    if (this.config.profileUsageRelayCurrent) return this.config.profileUsageRelayCurrent();
    return (
      this.listenerTransport !== 'private-control' &&
      this.authenticatedPublicKey !== null &&
      this.authenticatedFingerprint !== null &&
      this.checkAuthorization()
    );
  };

  private admitProfileUsage(requestId: UUID): boolean {
    if (!this.profileUsageAllowed()) {
      this.send(
        createError('AUTH_REQUIRED', 'Paired profile usage connection required', { requestId }),
      );
      return false;
    }
    this.sendAck(requestId, 'delivered');
    return true;
  }

  /**
   * M2: whether this connection may still receive a daemon-initiated push. The same grant check as
   * every inbound frame (#1305), so a device whose grant was removed while its socket sat idle is
   * closed here, before the push, instead of at its next frame or heartbeat.
   */
  routeStillAuthorized(): boolean {
    return this.checkAuthorization();
  }

  /** Direct identities keep their grant only while it remains in the shared store (#1305). */
  private checkAuthorization(silent = false): boolean {
    if (this.state === 'disconnected') return false;
    if (
      !this.config.authenticator ||
      !this.authenticatedPublicKey ||
      !this.authenticatedFingerprint
    )
      return true;
    let reason = 'Device authorization removed; local approval required';
    try {
      if (
        this.config.authenticator.isConnectionAuthorized(
          this.authenticatedPublicKey,
          this.authenticatedFingerprint,
        )
      )
        return true;
    } catch {
      reason = 'Device authorization unavailable; reconnect required';
    }
    // Reuse the ordinary visible close and idempotent detach/cleanup. Capability
    // peers have no authenticator; relay peers retain HubRelay's authority gate.
    if (silent) {
      this.cleanup(reason);
      this.ws.close();
    } else this.close(reason);
    return false;
  }

  private startPingTimer(): void {
    this.missedPongs = 0;
    this.pingTimer = setInterval(() => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (!this.checkAuthorization()) return;
      if (this.missedPongs >= MAX_MISSED_PONGS) {
        // Peer stopped answering pings: force-close so the normal disconnect
        // path runs (registry detach + FIFO promotion of any queued
        // connection) instead of holding the session's write lock forever (#662).
        this.close(`Ping timeout: no pong for ${MAX_MISSED_PONGS} consecutive intervals`);
        return;
      }
      this.missedPongs++;
      this.send(createPing());
    }, this.config.pingInterval);
  }

  private cleanup(reason: string): void {
    // Idempotency guard (#662): close() and handleClose() can both reach
    // this in the same disconnect (see the comment on close()) — without
    // this, onDisconnect would fire twice for one logical disconnect,
    // double-decrementing connection counts and re-running detach logic.
    if (this.state === 'disconnected') {
      return;
    }

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    if (this.connectionTimer) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    }

    // Clean up pending auth challenge if connection closes during auth
    this.config.authenticator?.removePendingChallenge(this.id);

    this.state = 'disconnected';
    try {
      this.nativeObserver?.retire();
    } catch {
      this.nativeSocketClosed();
    }
    this.events.onDisconnect?.(reason);
  }
}
