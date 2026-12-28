/**
 * WebSocket Adapter - Wraps WebSocketServer to implement ConnectionAdapter.
 *
 * This adapter provides backward compatibility with the existing WebSocket
 * implementation while conforming to the adapter interface.
 */

import type { AgentStatus, Message, ProtocolMessage, UUID } from '@remi/shared';
import { createAgentOutput, createSessionUpdate } from '@remi/shared';
import type { Authenticator } from '../auth/authenticator.ts';
import { pickClientMessageEvents } from '../server/client-message-events.ts';
import type { Connection } from '../server/connection.ts';
import {
  type ServerConfig,
  type ServerEvents,
  WebSocketServer,
} from '../server/websocket-server.ts';
import type {
  AdapterConfig,
  AdapterEvents,
  AdapterMetadata,
  ConnectionAdapter,
} from './connection-adapter.ts';

/** WebSocket adapter configuration */
export interface WebSocketAdapterConfig extends AdapterConfig {
  readonly relayControl?: ServerConfig['relayControl'];
  readonly keepAwakeControl?: ServerConfig['keepAwakeControl'];
  /** Port to listen on */
  readonly port: number;

  /** Host to bind to */
  readonly host?: string;

  /** Optional PEM contents for HTTPS/WSS on the existing listener (#1170). */
  readonly tls?: ServerConfig['tls'];

  /** Optional private capability listener and record owned by the same server. */
  readonly localControl?: ServerConfig['localControl'];

  /** Path for WebSocket connections */
  readonly path?: string;

  /** Maximum concurrent connections */
  readonly maxConnections?: number;

  /** Authenticator instance (enables SSH-style auth) */
  readonly authenticator?: Authenticator | undefined;

  /** Extra browser origins allowed to reach the daemon (#535). */
  readonly allowedOrigins?: readonly string[];

  /** Local capability token this daemon accepts (#869). */
  readonly capabilityToken?: string;

  /** Startup `[daemon.panes].native_images` gate forwarded into each Connection (#1313). */
  readonly nativeImageIngressEnabled?: boolean;
}

const DEFAULT_PORT = 8765;

/**
 * WebSocket adapter implementation.
 *
 * Wraps the existing WebSocketServer to implement ConnectionAdapter.
 */
export class WebSocketAdapter implements ConnectionAdapter {
  readonly type = 'websocket';

  private readonly config: WebSocketAdapterConfig;
  private readonly events: Partial<AdapterEvents>;
  private server: WebSocketServer | null = null;
  private running = false;

  constructor(config: Partial<WebSocketAdapterConfig> = {}, events: Partial<AdapterEvents> = {}) {
    this.config = {
      enabled: config.enabled ?? true,
      port: config.port ?? DEFAULT_PORT,
      ...(config.host && { host: config.host }),
      ...(config.tls !== undefined && { tls: config.tls }),
      ...(config.localControl !== undefined && { localControl: config.localControl }),
      ...(config.path && { path: config.path }),
      ...(config.maxConnections !== undefined && { maxConnections: config.maxConnections }),
      ...(config.authenticator && { authenticator: config.authenticator }),
      ...(config.allowedOrigins && { allowedOrigins: config.allowedOrigins }),
      ...(config.capabilityToken && { capabilityToken: config.capabilityToken }),
      ...(config.relayControl && { relayControl: config.relayControl }),
      ...(config.keepAwakeControl && { keepAwakeControl: config.keepAwakeControl }),
      ...(config.nativeImageIngressEnabled !== undefined && {
        nativeImageIngressEnabled: config.nativeImageIngressEnabled,
      }),
    } as WebSocketAdapterConfig;
    this.events = events;
  }

  get connectionCount(): number {
    return this.server?.connectionCount ?? 0;
  }

  get isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running || this.server) {
      throw new Error('WebSocket adapter already running');
    }

    if (!this.config.enabled) {
      console.log('WebSocket adapter disabled');
      return;
    }

    const serverEvents: Partial<ServerEvents> = {
      onLocalPushForward: (request) =>
        this.events.onLocalPushForward?.(request) ??
        Promise.resolve(new Response('Unavailable', { status: 503 })),
      onStart: (port) => {
        console.log(`WebSocket adapter listening on port ${port}`);
      },

      onStop: () => {
        console.log('WebSocket adapter stopped');
      },

      onClientConnect: (connection) => {
        const metadata: AdapterMetadata = {
          adapterType: this.type,
          displayName: `ws-${connection.id.slice(0, 8)}`,
          platformData: {
            kind: 'websocket',
            directory: connection.connectionDirectory,
            resumeSessionId: connection.connectionResumeSessionId,
            mode: connection.connectionMode,
            deviceId: connection.connectionDeviceId,
            clientFingerprint: connection.connectionClientFingerprint,
            peerAddress: connection.connectionPeerAddress,
          },
        };
        this.events.onConnect?.(connection.id, metadata);
      },

      onClientDisconnect: (connectionId, reason) => {
        this.events.onDisconnect?.(connectionId, reason);
      },

      onAnswerRelay: async (sessionId, questionId, answer, claudeSessionId) =>
        // No relay handler wired => behave like an unknown session rather than
        // throwing inside the HTTP route.
        (await this.events.onAnswerRelay?.(sessionId, questionId, answer, claudeSessionId)) ??
        'session-not-found',

      onError: (error) => {
        // For server-level errors, use a dummy connection ID
        this.events.onError?.('server' as UUID, error);
      },

      // Every per-message event (onUserInput, onAnswer, ...) is an identical
      // connectionId-prefixed forward from `ServerEvents` to `AdapterEvents`
      // (#900) -- both derive from the same declaration in
      // `client-message-events.ts`, so this one call replaces what used to
      // be 13 hand-written one-line forwarders.
      ...pickClientMessageEvents(this.events),
    };

    const serverConfig: Partial<ServerConfig> = {
      port: this.config.port,
      ...(this.config.host && { host: this.config.host }),
      ...(this.config.tls !== undefined && { tls: this.config.tls }),
      ...(this.config.localControl !== undefined && { localControl: this.config.localControl }),
      ...(this.config.path && { path: this.config.path }),
      ...(this.config.maxConnections !== undefined && {
        maxConnections: this.config.maxConnections,
      }),
      ...(this.config.allowedOrigins && { allowedOrigins: this.config.allowedOrigins }),
      ...(this.config.capabilityToken && { capabilityToken: this.config.capabilityToken }),
      ...(this.config.relayControl && { relayControl: this.config.relayControl }),
      ...(this.config.keepAwakeControl && { keepAwakeControl: this.config.keepAwakeControl }),
      // Let daemon handle HelloAck to include resume info
      connection: {
        skipHelloAck: true,
        ...(this.config.authenticator && { authenticator: this.config.authenticator }),
        ...(this.config.nativeImageIngressEnabled !== undefined && {
          nativeImageIngressEnabled: this.config.nativeImageIngressEnabled,
        }),
      },
    };

    const server = new WebSocketServer(serverConfig, serverEvents);
    this.server = server;
    try {
      await server.start();
      if (this.server !== server || !server.running) {
        throw new Error('WebSocket adapter start cancelled');
      }
      this.running = true;
    } catch (error) {
      if (this.server === server) {
        this.running = false;
      }
      try {
        await server.stop();
      } catch (cleanupError) {
        // A retained endpoint tuple still needs this exact server for a later stop retry.
        throw new AggregateError([error, cleanupError], 'WebSocket adapter startup cleanup failed');
      }
      if (this.server === server) this.server = null;
      throw error;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }

    this.running = false;
    // Failed retirement closes the sockets but retains the server's owned tuple.
    // Keep that reference, and block starts, until explicit cleanup succeeds.
    await server.stop();
    if (this.server === server) {
      this.server = null;
      this.running = false;
    }
  }

  sendMessage(connectionId: UUID, message: Message): boolean {
    if (!this.server) {
      return false;
    }

    const protocolMessage = createAgentOutput(message);
    return this.server.sendTo(connectionId, protocolMessage);
  }

  sendStatus(connectionId: UUID, status: AgentStatus, context?: string): boolean {
    if (!this.server) {
      return false;
    }

    // Get session ID from connection
    const connection = this.server.getConnection(connectionId);
    if (!connection?.connectionSessionId) {
      return false;
    }

    const protocolMessage = createSessionUpdate(connection.connectionSessionId, status, context);
    return this.server.sendTo(connectionId, protocolMessage);
  }

  sendRaw(connectionId: UUID, message: ProtocolMessage): boolean {
    if (!this.server) {
      return false;
    }
    return this.server.sendTo(connectionId, message);
  }

  broadcast(message: ProtocolMessage, clientCapability?: string): void {
    this.server?.broadcast(message, clientCapability);
  }

  hasConnection(connectionId: UUID): boolean {
    return this.server?.getConnection(connectionId) !== undefined;
  }

  /** Every connection the owned direct server holds (M2: the Board's pushed worker state). */
  directConnections(): readonly Connection[] {
    return this.server?.allConnections ?? [];
  }

  /** Owned direct server lookup; adapter metadata and virtual relay peers cannot supply this object. */
  getDirectConnection(connectionId: UUID): Connection | undefined {
    return this.server?.getConnection(connectionId);
  }

  closeConnection(connectionId: UUID, reason: string): boolean {
    return this.server?.closeConnection(connectionId, reason) ?? false;
  }
}
