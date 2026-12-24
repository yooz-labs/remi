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
  /** `wait` until every ack that decides it is here. Then it stays for the life of the socket. */
  readonly path: ComposerPath;
  /** The `composer` field of the latest ack. Null: it had none, or not one this build can read. */
  readonly composer: ComposerSupport | null;
  readonly attachState: 'attached' | 'queued' | null;
  readonly binding: ComposerBinding;
}

/** The path of one session. One that no ack named waits. */
export function composerPathOf(
  connection: Pick<ConnectionState, 'composerRoutes'> | null | undefined,
  sessionId: string,
): ComposerPath {
  return composerRouteOf(connection, sessionId)?.path ?? 'wait';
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

interface RouteEntry {
  readonly ack: HubSupportAck;
  readonly route: ComposerRoute;
  /** The session ended, or this connection left it. The next hello of it changes that. */
  readonly left?: boolean;
}

/**
 * The acks of one socket. A list row can change a binding here, and never a path or `composer`.
 *
 * It holds `MAX_ROUTES` sessions, the longest unopened first. A relay channel can outlive many more,
 * and nothing says that each of them ended. A full table forgets, and never refuses a hello: the
 * session of that hello would wait for it until the socket closes.
 */
export class ComposerRoutes {
  private readonly mode: 'direct' | 'relay';
  /** Relay only: the hub's own ack on the channel. */
  private hub: HubSupportAck | null = null;
  private readonly entries = new Map<string, RouteEntry>();

  constructor(mode: 'direct' | 'relay') {
    this.mode = mode;
  }

  get all(): readonly ComposerRoute[] {
    return [...this.entries.values()].map(({ route }) => route);
  }

  get(sessionId: string): ComposerRoute | null {
    return this.entries.get(sessionId)?.route ?? null;
  }

  path(sessionId: string): ComposerPath {
    return this.get(sessionId)?.path ?? 'wait';
  }

  /** `isOpen` names the sessions that keep their entry, and so their path, also in a full table. */
  hello(
    message: HelloAckMessage,
    binding: ComposerBinding,
    isOpen: (sessionId: string) => boolean = () => false,
  ): void {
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
      for (const [id, entry] of this.entries)
        this.entries.set(id, { ...entry, route: this.decided(entry.ack, entry.route) });
      return;
    }
    const previous = this.get(sessionId);
    if (!previous) this.makeRoom(isOpen);
    const route: ComposerRoute = {
      sessionId,
      path: previous?.path ?? 'wait',
      composer: supportOf(message.composer),
      attachState: message.attachState ?? null,
      binding,
    };
    this.entries.delete(sessionId); // To the end: opened last.
    this.entries.set(sessionId, { ack, route: this.decided(ack, route) });
  }

  private makeRoom(isOpen: (sessionId: string) => boolean): void {
    if (this.entries.size < MAX_ROUTES) return;
    const closed = [...this.entries].filter(([id]) => !isOpen(id));
    const left = closed.filter(([, entry]) => entry.left);
    for (const [id] of left.length > 0 ? left : closed.slice(0, 1)) this.entries.delete(id);
  }

  bind(sessionId: string, binding: ComposerBinding): void {
    const entry = this.entries.get(sessionId);
    if (entry) this.entries.set(sessionId, { ...entry, route: { ...entry.route, binding } });
  }

  /** The session ended, or this connection left it. Its path stays until a full table forgets it. */
  detach(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    const route = { ...entry.route, composer: null, attachState: null };
    this.entries.set(sessionId, { ack: entry.ack, route, left: true });
  }

  /** The socket closed. */
  clear(): void {
    this.hub = null;
    this.entries.clear();
  }

  /**
   * `composerPath` can answer `legacy` from one older end alone. This waits for the other end too:
   * until the session has said hello, nothing shows that this channel reaches it.
   */
  private decided(ack: HubSupportAck, route: ComposerRoute): ComposerRoute {
    if (route.path !== 'wait' || (this.mode === 'relay' && !this.hub)) return route;
    return { ...route, path: composerPath(this.mode, this.hub, ack) };
  }
}
