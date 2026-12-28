/**
 * WebSocket Server - Manages WebSocket connections from clients.
 *
 * Uses Bun's built-in WebSocket server for high performance.
 * Handles connection lifecycle, message routing, and broadcasting.
 */

import { randomUUID } from 'node:crypto';
import {
  isChatMediaCandidate,
  isComposerCandidate,
  isComposerClearCandidate,
  isFileDownloadCandidate,
  isImageInsertionCandidate,
  isImageStagingCandidate,
  isStructuredChatCandidate,
  isTerminalViewCandidate,
} from '@remi/shared';
import { createError, generateId } from '@remi/shared';
import type { ProtocolMessage, UUID } from '@remi/shared';
import { isBrowserLinkCandidate } from '@remi/shared';
import { CAPABILITY_HEADER, capabilityTokenMatches } from '../auth/capability-token.ts';
import {
  RELAY_CHAT_AUTHORITY_HEADER,
  decodeRelayChatAuthority,
} from '../auth/relay-chat-authority';
import { LOCAL_KEEP_AWAKE_PATH } from '../cli/handlers/keep-awake-http.ts';
import type { SecurePushAuthority } from '../notifications/secure-push-store';
import {
  type LocalDaemonEndpoint,
  publishLocalDaemonEndpoint,
  releaseLocalDaemonEndpoint,
} from '../storage/local-daemon-endpoints.ts';
import {
  type ClientMessageEventsWithConnectionId,
  bindConnectionId,
} from './client-message-events.ts';
import { Connection, type ConnectionConfig, type ConnectionEvents } from './connection.ts';
import { corsHeadersForOrigin, isAllowedOrigin, rejectionNotice } from './origin-policy.ts';
import { shouldSkipAuthForPeer } from './peer-helpers.ts';
export interface RelayLocalControl {
  open(id: string, send: (text: string) => void): void;
  message(id: string, text: string): void;
  close(id: string): void;
}

/** Server configuration */
export interface ServerConfig {
  readonly relayControl?: RelayLocalControl;
  readonly keepAwakeControl?: (request: Request) => Promise<Response>;
  /** Port to listen on */
  readonly port: number;

  /** Host to bind to */
  readonly host?: string;

  /** Optional PEM contents for HTTPS/WSS on this listener (#1170). */
  readonly tls?: {
    readonly key: string;
    readonly cert: string;
  };

  /** Optional capability-only loopback listener and restricted local record (#1170). */
  readonly localControl?: { readonly home: string };

  /** Path for WebSocket connections */
  readonly path?: string;

  /** Maximum number of concurrent connections */
  readonly maxConnections?: number;

  /** Connection configuration */
  readonly connection?: Partial<ConnectionConfig>;

  /**
   * Extra browser origins permitted to reach this daemon, beyond the built-in
   * defaults (#535). For a self-hosted web client. See `origin-policy.ts`.
   */
  readonly allowedOrigins?: readonly string[];

  /** Where the origin-rejection notice goes. Defaults to `console.warn`. */
  readonly logFn?: (msg: string) => void;

  /**
   * The local capability token this daemon accepts (#869). Empty disables the
   * capability path entirely, leaving the Ed25519 challenge as the only proof.
   */
  readonly capabilityToken?: string;
}

type OptionalServerConfig = 'relayControl' | 'tls' | 'localControl' | 'keepAwakeControl';

/**
 * Server events. The per-message portion (`onUserInput`, `onAnswer`, ...) is
 * declared once in `client-message-events.ts` (#900) and inherited here with
 * `connectionId` first -- one server serves many peers.
 */
export interface ServerEvents extends ClientMessageEventsWithConnectionId {
  /** Invoked only after the actual-loopback and private capability gates. */
  onLocalPushForward?: (request: Request) => Promise<Response>;
  /** Server started listening */
  onStart: (port: number) => void;

  /** Server stopped */
  onStop: () => void;

  /** Client connected */
  onClientConnect: (connection: Connection) => void;

  /** Client disconnected */
  onClientDisconnect: (connectionId: UUID, reason: string) => void;

  /**
   * Connection-independent answer relay over HTTP POST /answer (#575, P4a).
   * Resolves to a structured outcome so the route can report delivered / stale /
   * session-not-found. Distinct from `onAnswer` because the HTTP path has no
   * connection to reply on and must surface the result in the HTTP response.
   */
  onAnswerRelay: (
    sessionId: UUID,
    questionId: UUID,
    answer: string,
    claudeSessionId?: UUID,
  ) => Promise<'delivered' | 'session-not-found' | 'stale-binding' | 'stale'>;

  /** Error occurred */
  onError: (error: Error) => void;
}

const DEFAULT_PORT = 3847; // REMI on phone keypad
const DEFAULT_HOST = 'localhost';
const DEFAULT_PATH = '/ws';
const DEFAULT_MAX_CONNECTIONS = 100;

/**
 * Seconds of socket-level inactivity before Bun force-closes the raw
 * WebSocket (#662). A backstop behind the app-level pong reaper in
 * connection.ts: if that reaper is ever bypassed (event loop stall, an
 * unhandled exception in the ping tick), a truly wedged peer must still
 * eventually lose the connection rather than hold the session's exclusive
 * write lock forever. Set comfortably above the ping interval
 * (Connection's DEFAULT_PING_INTERVAL, 30s) so the pong reaper normally
 * fires first.
 */
const WS_IDLE_TIMEOUT_SECONDS = 120;

/** Cap on distinct refused origins remembered for log de-duplication (#535). */
const MAX_REFUSED_ORIGINS_TRACKED = 64;

/** WebSocket data attached to each connection */
interface WSData {
  /** Survives logical removal until actual native close. */
  nativeConnection?: Connection | undefined;
  readonly listenerTransport: import('./connection.ts').ConnectionListenerTransport;
  relayChatAuthority?: SecurePushAuthority;
  relayControl?: boolean;
  connectionId: UUID;
  /** Peer IP captured at upgrade time (used to skip auth for loopback). */
  peerAddress: string | null;
  /**
   * Whether this peer presented a valid capability token on the upgrade
   * (#869). Decided once, at upgrade, because the header only exists there.
   */
  hasCapability: boolean;
}

/**
 * WebSocket server for client connections.
 *
 * Usage:
 * ```ts
 * const server = new WebSocketServer({
 *   port: 3847,
 *   onClientConnect: (conn) => console.log('Client connected:', conn.id),
 *   onUserInput: (connId, sessionId, content) => {
 *     // Forward to PTY session
 *   }
 * });
 *
 * await server.start();
 * ```
 */
export class WebSocketServer {
  private readonly config: Required<Omit<ServerConfig, OptionalServerConfig>> &
    Pick<ServerConfig, OptionalServerConfig>;
  private readonly events: Partial<ServerEvents>;
  private readonly connections: Map<UUID, Connection> = new Map();

  private readonly controls = new Map<string, { close(code?: number, reason?: string): void }>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private localServer: ReturnType<typeof Bun.serve> | null = null;
  private localEndpoint: LocalDaemonEndpoint | null = null;
  private isRunning = false;

  /**
   * Origins already refused once. A rejected page typically retries in a loop,
   * and the notice is several lines long; without this the log becomes unusable
   * exactly when someone is trying to read it. Bounded because the set is keyed
   * by attacker-controlled input.
   */
  private readonly refusedOrigins: Set<string> = new Set();

  constructor(config: Partial<ServerConfig> = {}, events: Partial<ServerEvents> = {}) {
    this.config = {
      port: config.port ?? DEFAULT_PORT,
      host: config.host ?? DEFAULT_HOST,
      path: config.path ?? DEFAULT_PATH,
      maxConnections: config.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
      connection: config.connection ?? {},
      allowedOrigins: config.allowedOrigins ?? [],
      logFn: config.logFn ?? ((msg: string) => console.warn(msg)),
      capabilityToken: config.capabilityToken ?? '',
      ...(config.tls !== undefined && { tls: config.tls }),
      ...(config.localControl !== undefined && { localControl: config.localControl }),
      ...(config.relayControl && { relayControl: config.relayControl }),
      ...(config.keepAwakeControl && { keepAwakeControl: config.keepAwakeControl }),
    };
    this.events = events;
  }

  /**
   * Gate a request on its `Origin` (#535). Returns true when the request may
   * proceed. Logs the first refusal per origin, naming the fix.
   */
  private originAllowed(origin: string | null): boolean {
    if (isAllowedOrigin(origin, this.config.allowedOrigins)) return true;
    const key = origin ?? '';
    if (!this.refusedOrigins.has(key)) {
      if (this.refusedOrigins.size >= MAX_REFUSED_ORIGINS_TRACKED) {
        // Keep logging correctness over log-spam suppression: forget the old
        // keys rather than going silent for the rest of the process's life.
        this.refusedOrigins.clear();
      }
      this.refusedOrigins.add(key);
      this.config.logFn(rejectionNotice(key));
    }
    return false;
  }

  /** Get number of active connections */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** Get all connections */
  get allConnections(): readonly Connection[] {
    return Array.from(this.connections.values());
  }

  /** Check if server is running */
  get running(): boolean {
    return this.isRunning;
  }

  /** The held OS-assigned port when running, including an ephemeral port request (#1232). */
  get port(): number {
    return this.server?.port ?? this.config.port;
  }

  /** Internal held control port; never added to protocol or public status. */
  get localControlPort(): number | null {
    return this.localServer?.port ?? null;
  }

  /**
   * Get a connection by ID.
   */
  getConnection(id: UUID): Connection | undefined {
    return this.connections.get(id);
  }

  /**
   * Start the WebSocket server.
   */
  async start(): Promise<void> {
    if (this.isRunning || this.server || this.localServer || this.localEndpoint) {
      throw new Error('Server already running');
    }
    if (this.config.localControl && (!this.config.tls || !this.config.capabilityToken)) {
      throw new Error('Local control requires TLS and a local capability');
    }

    try {
      this.server = this.createListener(this.config.port, this.config.host, false);
      if (this.config.localControl) {
        this.localServer = this.createListener(0, '127.0.0.1', true);
        this.localEndpoint = {
          version: 1,
          publicPort: this.port,
          pid: process.pid,
          privatePort: this.localServer.port as number,
          instanceId: randomUUID(),
        };
        // Synchronous bounded transaction: no request-serving await between bind and publication.
        publishLocalDaemonEndpoint(this.localEndpoint, this.config.localControl.home);
      }
      this.isRunning = true;
      this.events.onStart?.(this.port);
    } catch (error) {
      try {
        this.shutdown();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'WebSocket startup and cleanup failed');
      }
      throw error;
    }
  }

  private createListener(
    port: number,
    host: string,
    localControl: boolean,
  ): ReturnType<typeof Bun.serve> {
    const path = this.config.path;
    const self = this;
    const listenerTransport = localControl
      ? 'private-control'
      : this.config.tls
        ? 'public-tls'
        : 'public-plain';

    return Bun.serve<WSData>({
      port,
      hostname: host,
      ...(!localControl && this.config.tls !== undefined && { tls: this.config.tls }),

      fetch(req, server) {
        const url = new URL(req.url);
        const origin = req.headers.get('origin');

        // Origin gate (#535). Checked before ANYTHING else, including the
        // connection limit, so a hostile page cannot even learn whether the
        // daemon is saturated. A page cannot forge this header; a native
        // client sends none and passes.
        if (!self.originAllowed(origin)) {
          return new Response('Forbidden origin', { status: 403 });
        }

        // Private HTTP and upgrades share one gate, even with public auth disabled.
        if (
          localControl &&
          !shouldSkipAuthForPeer(true, server.requestIP(req)?.address, {
            hasCapability: capabilityTokenMatches(
              req.headers.get(CAPABILITY_HEADER),
              self.config.capabilityToken,
            ),
          })
        )
          return new Response('Forbidden', { status: 403 });

        if (url.pathname === LOCAL_KEEP_AWAKE_PATH) {
          if (
            origin !== null ||
            listenerTransport === 'public-tls' ||
            (!localControl &&
              !shouldSkipAuthForPeer(true, server.requestIP(req)?.address, {
                hasCapability: capabilityTokenMatches(
                  req.headers.get(CAPABILITY_HEADER),
                  self.config.capabilityToken,
                ),
              }))
          )
            return new Response('Forbidden', { status: 403 });
          if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
          return (
            self.config.keepAwakeControl?.(req) ?? new Response('Unavailable', { status: 503 })
          );
        }
        if (url.pathname === '/local-secure-push') {
          const allowed = shouldSkipAuthForPeer(true, server.requestIP(req)?.address, {
            hasCapability: capabilityTokenMatches(
              req.headers.get(CAPABILITY_HEADER),
              self.config.capabilityToken,
            ),
          });
          if (!allowed) return new Response('Forbidden', { status: 403 });
          if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
          return (
            self.events.onLocalPushForward?.(req) ?? new Response('Unavailable', { status: 503 })
          );
        }
        if (url.pathname === '/relay-control') {
          const peer = server.requestIP(req)?.address;
          const hasCapability = capabilityTokenMatches(
            req.headers.get(CAPABILITY_HEADER),
            self.config.capabilityToken,
          );
          if (
            self.controls.size >= 16 ||
            !self.config.relayControl ||
            !shouldSkipAuthForPeer(true, peer, { hasCapability })
          )
            return new Response('Forbidden', { status: 403 });
          if (
            server.upgrade(req, {
              data: {
                listenerTransport,
                connectionId: generateId(),
                peerAddress: peer ?? null,
                hasCapability,
                relayControl: true,
              },
            })
          )
            return;
          return new Response('Upgrade required', { status: 426 });
        }

        // Only handle WebSocket upgrade on the configured path
        if (url.pathname === path) {
          // Check connection limit
          if (self.connections.size >= self.config.maxConnections) {
            return new Response('Too many connections', { status: 503 });
          }

          const peer = server.requestIP(req);
          const peerAddress = peer?.address ?? null;
          // The capability token rides the upgrade request, so it can only be
          // read here (#869). A browser cannot set this header, which is the
          // point: it proves the caller read a 0600 file in the user's home.
          const hasCapability = capabilityTokenMatches(
            req.headers.get(CAPABILITY_HEADER),
            self.config.capabilityToken,
          );

          const relayHeader = req.headers.get(RELAY_CHAT_AUTHORITY_HEADER);
          let relayChatAuthority: SecurePushAuthority | null = null;
          if (relayHeader !== null) {
            if (!shouldSkipAuthForPeer(true, peerAddress, { hasCapability }))
              return new Response('Forbidden', { status: 403 });
            relayChatAuthority = decodeRelayChatAuthority(relayHeader);
            if (!relayChatAuthority)
              return new Response('Invalid relay descriptor', { status: 400 });
          }

          // Upgrade to WebSocket
          const success = server.upgrade(req, {
            data: {
              listenerTransport,
              connectionId: generateId(),
              peerAddress,
              hasCapability,
              ...(relayChatAuthority && {
                relayChatAuthority,
              }),
            },
          });

          if (success) {
            return undefined; // Bun handles the response
          }

          return new Response('WebSocket upgrade failed', { status: 400 });
        }

        // CORS headers for HTTP endpoints. Echoes the caller's own origin
        // rather than `*` (#535): every origin reaching this line already
        // passed the allow-list, so echoing is strictly narrower than the
        // wildcard and still lets the Capacitor iOS app (origin
        // `capacitor://localhost`) read /auth-info during port-scan
        // discovery, which is what the wildcard was for (#393/#403).
        const jsonCorsHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          ...corsHeadersForOrigin(origin),
        };

        // Health check endpoint
        if (url.pathname === '/health') {
          return new Response(
            JSON.stringify({
              status: 'ok',
              connections: self.connections.size,
            }),
            { headers: jsonCorsHeaders },
          );
        }

        // Liveness probes deliberately expose no daemon or connection metadata.
        if (url.pathname === '/healthz') {
          const livenessHeaders = { 'X-Content-Type-Options': 'nosniff' };
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return new Response(null, {
              status: 405,
              headers: { ...livenessHeaders, Allow: 'GET, HEAD' },
            });
          }
          return new Response(req.method === 'GET' ? '{"ok":true}' : null, {
            headers: { ...jsonCorsHeaders, ...livenessHeaders, 'Cache-Control': 'no-store' },
          });
        }

        // Auth-info endpoint: lets clients probe whether this daemon will
        // require an Ed25519 challenge before opening the WebSocket. Only actual
        // TCP loopback with a valid daemon capability bypasses configured auth
        // (#873); the probe uses the same boundary as WebSocket admission.
        // See ConnectModal in packages/web for the consumer (#257).
        if (url.pathname === '/auth-info') {
          const peer = server.requestIP(req);
          const authenticator = self.config.connection?.authenticator;
          const authRequired =
            !shouldSkipAuthForPeer(!!authenticator, peer?.address, {
              hasCapability: capabilityTokenMatches(
                req.headers.get(CAPABILITY_HEADER),
                self.config.capabilityToken,
              ),
            }) && !!authenticator;
          return new Response(
            JSON.stringify({
              authRequired,
              fingerprint: authenticator?.serverFingerprint ?? null,
            }),
            { headers: jsonCorsHeaders },
          );
        }

        // Connection-independent answer relay (#575, P4a). Lets a cold-start
        // push tap deliver an answer over HTTP(S) before any WebSocket is
        // warm. Authenticated with the SAME trust model as the WebSocket
        // (loopback bypass + Ed25519 signature over an authorized key); routes
        // through the SAME answer core as the WebSocket `onAnswer`.
        if (url.pathname === '/answer') {
          if (req.method === 'OPTIONS') {
            return new Response(null, {
              status: 204,
              headers: {
                ...corsHeadersForOrigin(origin),
                'Access-Control-Allow-Methods': 'POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type',
              },
            });
          }
          if (req.method !== 'POST') {
            return new Response(JSON.stringify({ result: 'method-not-allowed' }), {
              status: 405,
              headers: jsonCorsHeaders,
            });
          }
          const peer = server.requestIP(req);
          return self.handleAnswerRelay(req, peer?.address ?? null, jsonCorsHeaders);
        }

        return new Response('Not found', {
          status: 404,
          headers: corsHeadersForOrigin(origin),
        });
      },

      websocket: {
        idleTimeout: WS_IDLE_TIMEOUT_SECONDS,

        open(ws) {
          if (ws.data.relayControl) {
            self.controls.set(ws.data.connectionId, ws);
            self.config.relayControl?.open(ws.data.connectionId, (text) => {
              ws.send(text);
            });
            return;
          }
          self.handleOpen(ws);
        },

        message(ws, message) {
          if (ws.data.relayControl) {
            if (typeof message !== 'string' || new TextEncoder().encode(message).length > 4096) {
              ws.close(4400, 'closed');
              return;
            }
            self.config.relayControl?.message(ws.data.connectionId, message);
            return;
          }
          self.handleMessage(ws, message);
        },

        drain(ws) {
          ws.data.nativeConnection?.nativeSocketDrained();
        },

        pong(ws, data) {
          ws.data.nativeConnection?.nativeSocketPong(data);
        },

        close(ws) {
          ws.data.nativeConnection?.nativeSocketClosed();
          ws.data.nativeConnection = undefined;
          if (ws.data.relayControl) {
            self.controls.delete(ws.data.connectionId);
            self.config.relayControl?.close(ws.data.connectionId);
            return;
          }
          self.handleClose(ws);
        },

        // Note: Bun's WebSocket handler doesn't have an error event
        // Errors are handled through the close event or try/catch
      },
    });
  }

  /**
   * Stop the WebSocket server.
   */
  async stop(): Promise<void> {
    this.shutdown();
  }

  private shutdown(): void {
    const wasRunning = this.isRunning;
    this.isRunning = false;
    const failures: unknown[] = [];
    try {
      if (this.localEndpoint && this.config.localControl) {
        releaseLocalDaemonEndpoint(this.localEndpoint, this.config.localControl.home);
        this.localEndpoint = null;
      }
    } catch (error) {
      // Keep the tuple for an explicit retry, but always close both listeners below.
      failures.push(error);
    } finally {
      for (const [id, socket] of this.controls) {
        try {
          this.config.relayControl?.close(id);
        } catch (error) {
          failures.push(error);
        } finally {
          try {
            socket.close(1000);
          } catch (error) {
            failures.push(error);
          }
        }
      }
      this.controls.clear();
      // Close all connections
      for (const connection of this.connections.values()) {
        try {
          connection.close('Server shutting down');
        } catch (error) {
          failures.push(error);
        }
      }
      this.connections.clear();

      for (const server of [this.server, this.localServer]) {
        try {
          server?.stop(!wasRunning);
        } catch (error) {
          failures.push(error);
        }
      }
      this.server = null;
      this.localServer = null;
    }

    if (wasRunning) {
      try {
        this.events.onStop?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'WebSocket cleanup failed');
  }

  /**
   * Broadcast a message to all connected clients.
   */
  broadcast(message: ProtocolMessage, clientCapability?: string): void {
    for (const connection of this.connections.values()) {
      if (clientCapability && !connection.connectionClientCapabilities.includes(clientCapability))
        continue;
      if (
        connection.isConnected &&
        (message.type !== 'session_list_response' || connection.routeStillAuthorized())
      ) {
        connection.send(message);
      }
    }
  }

  /**
   * Send a message to a specific connection.
   */
  sendTo(connectionId: UUID, message: ProtocolMessage): boolean {
    const connection = this.connections.get(connectionId);
    if (connection?.isConnected) {
      connection.send(message);
      return true;
    }
    return false;
  }

  /**
   * Force-close a specific connection (#662: same-device lock reclaim evicts
   * the stale connection this way). Goes through `Connection.close()` so the
   * normal error-frame + disconnect-event path runs, same as any other close.
   */
  closeConnection(connectionId: UUID, reason: string): boolean {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      return false;
    }
    connection.close(reason);
    return true;
  }

  /**
   * Handle a POST /answer relay request (#575, P4a).
   *
   * Auth reuses the WebSocket trust model (#873): only genuine TCP loopback
   * with a valid local capability bypasses Ed25519 verification. Every other
   * peer must sign `sessionId|questionId|answer` with an authorized key.
   * The answer then uses the same handleAnswer routing core as WebSocket
   * onAnswer; this HTTP path has no connection to receive error frames.
   */
  private async handleAnswerRelay(
    req: Request,
    peerAddress: string | null,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    const reply = (status: number, result: string, extra?: Record<string, unknown>): Response =>
      new Response(JSON.stringify({ result, ...extra }), { status, headers: corsHeaders });

    // Defense-in-depth on a LAN-facing endpoint: cap the body before parsing.
    // Bun.serve defaults to a 128MB body limit; a permission answer is tiny, so
    // reject anything over 64KiB outright (before req.json() allocates).
    const MAX_BODY_BYTES = 64 * 1024;
    const contentLength = Number.parseInt(req.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      console.warn(
        `[answer-relay] rejected oversized body (${contentLength} bytes) from peer ${peerAddress ?? 'unknown'}`,
      );
      return reply(413, 'payload-too-large', { error: 'request body too large' });
    }

    let body: {
      sessionId?: unknown;
      questionId?: unknown;
      answer?: unknown;
      claudeSessionId?: unknown;
      auth?: {
        signature?: unknown;
        clientPublicKey?: unknown;
        clientFingerprint?: unknown;
      };
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return reply(400, 'bad-request', { error: 'invalid JSON body' });
    }

    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const questionId = typeof body.questionId === 'string' ? body.questionId : '';
    const answer = typeof body.answer === 'string' ? body.answer : '';
    const claudeSessionId =
      typeof body.claudeSessionId === 'string' ? body.claudeSessionId : undefined;
    if (!sessionId || !questionId || !answer) {
      return reply(400, 'bad-request', {
        error: 'sessionId, questionId, and answer are required',
      });
    }

    // Authenticate with the same trust model as the WebSocket.
    const authenticator = this.config.connection?.authenticator;
    if (
      authenticator &&
      !shouldSkipAuthForPeer(true, peerAddress, {
        hasCapability: capabilityTokenMatches(
          req.headers.get(CAPABILITY_HEADER),
          this.config.capabilityToken,
        ),
      })
    ) {
      const auth = body.auth;
      const signature = typeof auth?.signature === 'string' ? auth.signature : '';
      const clientPublicKey = typeof auth?.clientPublicKey === 'string' ? auth.clientPublicKey : '';
      const clientFingerprint =
        typeof auth?.clientFingerprint === 'string' ? auth.clientFingerprint : '';
      if (!signature || !clientPublicKey || !clientFingerprint) {
        console.warn(
          `[answer-relay] auth rejected: missing signature from peer ${peerAddress ?? 'unknown'}`,
        );
        return reply(401, 'unauthorized', { error: 'missing auth signature' });
      }
      // Bind the signature to this exact answer so it cannot be replayed for a
      // different question. Matches the client-side canonicalization.
      const message = `${sessionId}|${questionId}|${answer}`;
      const ok = await authenticator.verifyDetachedRequest(
        message,
        signature,
        clientPublicKey,
        clientFingerprint,
      );
      if (!ok) {
        console.warn(
          `[answer-relay] auth rejected: signature verification failed from peer ${peerAddress ?? 'unknown'}`,
        );
        return reply(401, 'unauthorized', { error: 'signature verification failed' });
      }
    }

    if (!this.events.onAnswerRelay) {
      return reply(503, 'unavailable', { error: 'answer relay not wired' });
    }

    let outcome: 'delivered' | 'session-not-found' | 'stale-binding' | 'stale';
    try {
      outcome = await this.events.onAnswerRelay(
        sessionId as UUID,
        questionId as UUID,
        answer,
        claudeSessionId as UUID | undefined,
      );
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      return reply(500, 'error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const status = outcome === 'delivered' ? 200 : outcome === 'session-not-found' ? 404 : 409;
    return reply(status, outcome);
  }

  private handleOpen(ws: { data: WSData }): void {
    // The per-message forwarding (onUserInput, onAnswer, ...) is generic:
    // every one of them just needs this connection's id prepended before
    // reaching `this.events` (#900). `bindConnectionId` does that once for
    // every key in `client-message-events.ts`'s single declaration, instead
    // of 13 hand-written closures that each re-implemented the same prepend.
    const connectionEvents: Partial<ConnectionEvents> = {
      onConnect: (_sessionId) => {
        const connection = this.connections.get(ws.data.connectionId);
        if (connection) {
          this.events.onClientConnect?.(connection);
        }
      },

      onDisconnect: (reason) => {
        const connectionId = ws.data.connectionId;
        this.connections.delete(connectionId);
        this.events.onClientDisconnect?.(connectionId, reason);
      },

      onError: (error) => {
        this.events.onError?.(error);
      },

      ...bindConnectionId(ws.data.connectionId, this.events),
    };

    // #873: only a valid capability on actual TCP loopback bypasses identity
    // authentication. Bare loopback remains challenged, including a proxy peer.
    let perConnectionConfig = this.config.connection;
    if (
      shouldSkipAuthForPeer(!!perConnectionConfig?.authenticator, ws.data.peerAddress, {
        hasCapability: ws.data.hasCapability,
      })
    ) {
      perConnectionConfig = { ...perConnectionConfig, authenticator: undefined };
    }

    const connection = new Connection(
      ws as unknown as WebSocket,
      connectionEvents,
      perConnectionConfig,
      ws.data.connectionId,
      ws.data.peerAddress,
      ws.data.relayChatAuthority,
      ws.data.listenerTransport,
    );

    ws.data.nativeConnection = connection;
    this.connections.set(ws.data.connectionId, connection);
  }

  private handleMessage(ws: { data: WSData }, message: string | Buffer): void {
    const connection = this.connections.get(ws.data.connectionId);
    if (connection) {
      if (isTerminalViewCandidate(message)) {
        connection.handleTerminalViewFrame(message);
        return;
      }
      if (typeof message !== 'string' && isChatMediaCandidate(message)) {
        connection.handleChatMediaFrame(message);
        return;
      }
      if (typeof message !== 'string' && isFileDownloadCandidate(message)) {
        connection.handleFileDownloadFrame(message);
        return;
      }
      if (
        this.events.onBrowserLinkReceiver &&
        typeof message !== 'string' &&
        isBrowserLinkCandidate(message)
      ) {
        connection.handleBrowserLinkFrame(message);
        return;
      }
      if (typeof message !== 'string' && isStructuredChatCandidate(message)) {
        connection.handleStructuredChatFrame(message);
        return;
      }
      if (typeof message !== 'string' && isComposerCandidate(message)) {
        connection.handleComposerFrame(message);
        return;
      }
      if (typeof message !== 'string' && isComposerClearCandidate(message)) {
        connection.handleComposerClearFrame(message);
        return;
      }
      if (typeof message !== 'string' && isImageInsertionCandidate(message)) {
        connection.handleImageInsertionFrame(message);
        return;
      }
      if (typeof message !== 'string' && isImageStagingCandidate(message)) {
        connection.handleImageStagingFrame(message);
        return;
      }
      let data: string;
      try {
        // Preserve a leading BOM so strict JSON validation sees the original bytes (#1201).
        data =
          typeof message === 'string'
            ? message
            : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(message);
      } catch {
        connection.send(createError('INVALID_MESSAGE', 'Failed to parse message'));
        return;
      }
      connection.handleMessage(data);
    }
  }

  private handleClose(ws: { data: WSData }): void {
    const connection = this.connections.get(ws.data.connectionId);
    if (connection) {
      connection.handleClose();
    }
  }
}
