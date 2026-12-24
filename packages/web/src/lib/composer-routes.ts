/**
 * Which way a session's messages go (ADR 0053): one decision per socket and session, from the acks of
 * that socket. `unified` is `unified-composer.ts`, `legacy` is `legacy-composer.ts`, and `wait` sends
 * nothing.
 */

import type { ConnectionState } from '@/types';
import {
  type ComposerBinding,
  type ComposerPath,
  type ComposerSupport,
  type HelloAckMessage,
  type HubSupportAck,
  composerPath,
} from '@remi/shared';

/** What the session's own daemon said about it on this socket. */
export interface ComposerRoute {
  readonly sessionId: string;
  /** `wait` until the acks decide it. Then it stays for the life of the socket. */
  readonly path: ComposerPath;
  /** The `composer` field of the latest ack. Null: it had none, or not one this build can read. */
  readonly composer: ComposerSupport | null;
  readonly attachState: 'attached' | 'queued' | null;
  readonly binding: ComposerBinding;
}

/** The path of one session. One that no ack named waits, unless the hub is an older one. */
export function composerPathOf(
  connection: Pick<ConnectionState, 'composerRoutes' | 'composerUnnamedPath'> | null | undefined,
  sessionId: string,
): ComposerPath {
  return (
    composerRouteOf(connection, sessionId)?.path ?? connection?.composerUnnamedPath ?? 'wait'
  );
}

export function composerRouteOf(
  connection: Pick<ConnectionState, 'composerRoutes'> | null | undefined,
  sessionId: string,
): ComposerRoute | null {
  return connection?.composerRoutes?.find((route) => route.sessionId === sessionId) ?? null;
}

function supportOf(value: unknown): ComposerSupport | null {
  if (!value || typeof value !== 'object') return null;
  const { input, attachments } = value as Partial<Record<string, unknown>>;
  return typeof input === 'boolean' && typeof attachments === 'boolean'
    ? { input, attachments }
    : null;
}

const MAX_ROUTES = 64;

/** The acks of one socket. A list row can change a binding here, and never a path or `composer`. */
export class ComposerRoutes {
  private readonly mode: 'direct' | 'relay';
  /** Relay only: the hub's own ack on the channel. */
  private hub: HubSupportAck | null = null;
  private readonly entries = new Map<
    string,
    { readonly ack: HubSupportAck; readonly route: ComposerRoute }
  >();

  constructor(mode: 'direct' | 'relay') {
    this.mode = mode;
  }

  get all(): readonly ComposerRoute[] {
    return [...this.entries.values()].map(({ route }) => route);
  }

  get(sessionId: string): ComposerRoute | null {
    return this.entries.get(sessionId)?.route ?? null;
  }

  /** The path of a session that no ack named. An older hub decides it alone. */
  get unnamed(): ComposerPath {
    return composerPath(this.mode, this.hub, null);
  }

  path(sessionId: string): ComposerPath {
    return this.get(sessionId)?.path ?? this.unnamed;
  }

  hello(message: HelloAckMessage, binding: ComposerBinding): void {
    const ack: HubSupportAck = {
      protocolVersion: message.protocolVersion,
      capabilities: message.capabilities,
    };
    const { sessionId } = message;
    // A direct socket is attached to one session at a time.
    if (this.mode === 'direct')
      for (const id of this.entries.keys()) if (id !== sessionId) this.detach(id);
    if (!sessionId) {
      if (this.mode === 'direct') return;
      this.hub = ack;
      for (const [id, { ack: own, route }] of this.entries) this.put(own, this.decided(own, route), id);
      return;
    }
    const previous = this.get(sessionId);
    if (!previous && this.entries.size >= MAX_ROUTES) return;
    const route: ComposerRoute = {
      sessionId,
      path: previous?.path ?? 'wait',
      composer: supportOf(message.composer),
      attachState: message.attachState ?? null,
      binding,
    };
    this.put(ack, this.decided(ack, route), sessionId);
  }

  bind(sessionId: string, binding: ComposerBinding): void {
    this.change(sessionId, { binding });
  }

  /** The session ended, or this connection left it. Its path stays. */
  detach(sessionId: string): void {
    this.change(sessionId, { composer: null, attachState: null });
  }

  /** The socket closed. */
  clear(): void {
    this.hub = null;
    this.entries.clear();
  }

  private decided(ack: HubSupportAck, route: ComposerRoute): ComposerRoute {
    return route.path === 'wait'
      ? { ...route, path: composerPath(this.mode, this.hub, ack) }
      : route;
  }
  private change(sessionId: string, more: Partial<ComposerRoute>): void {
    const entry = this.entries.get(sessionId);
    if (entry) this.put(entry.ack, { ...entry.route, ...more }, sessionId);
  }
  private put(ack: HubSupportAck, route: ComposerRoute, sessionId: string): void {
    this.entries.set(sessionId, { ack, route });
  }
}
