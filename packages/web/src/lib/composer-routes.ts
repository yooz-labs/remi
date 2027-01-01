/**
 * Which way a session's messages go (ADR 0053): one decision per socket and session, from the acks of
 * that socket. `unified` is `unified-composer.ts`, `legacy` is `legacy-composer.ts`, and `wait` sends
 * nothing.
 */

import type { ConnectionState } from '@/types';
import {
  COMPOSER_CLEAR_CAPABILITY,
  HANDOFF_BRIEF_CAPABILITY,
  SESSION_ACTIONS_RELAY_CAPABILITY,
  SESSION_COMPACTION_CAPABILITY,
  type ComposerBinding,
  type ComposerPath,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  UNIFIED_COMPOSER_CAPABILITY,
  type ComposerSupport,
  type ErrorMessage,
  type HelloAckMessage,
  type HubSupportAck,
  composerPath,
  hubSupport,
  sameComposerBinding,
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
  readonly clear?: boolean;
  readonly actionScope?: object | undefined;
  readonly compact?: boolean;
  readonly brief?: boolean;
  readonly controlsUpdate?: boolean;
  readonly modelSelection?:
    | { readonly mode: 'message' | 'thread'; readonly epoch: object }
    | undefined;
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
  readonly attachment?: object;
  readonly ack: HubSupportAck & Pick<HelloAckMessage, 'composerModelSelection'>;
  readonly route: ComposerRoute;
  /** The session ended, or this connection lost or left it. The next hello of it changes that. */
  readonly left?: boolean;
}

/** What a connection says about the sessions that it uses now. */
export interface RouteOwner {
  readonly mode: 'direct' | 'relay';
  readonly sessionId?: string | null;
  readonly relayResumeSessionId?: string | null | undefined;
  readonly composer?: { readonly pendingSession: string | null } | undefined;
}

/**
 * The acks of one socket. A list row can change a binding here, and never a path or `composer`.
 *
 * It holds `MAX_ROUTES` sessions, the one opened longest ago first, and a relay channel can outlive
 * many more. A full table forgets sessions that are not open. A session is open while the person has
 * it selected, while a message to it is on its way, and while this connection is attached to it. So
 * that no hello is refused, the table grows if all of them are open. The hub attaches 32 at most.
 */
export class ComposerRoutes {
  private readonly mode: 'direct' | 'relay';
  /** Relay only: the hub's own ack on the channel. */
  private hub: RouteEntry['ack'] | null = null;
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

  attachment(sessionId: string): object | undefined {
    const entry = this.entries.get(sessionId);
    return entry?.left ? undefined : entry?.attachment;
  }

  path(sessionId: string): ComposerPath {
    return this.get(sessionId)?.path ?? 'wait';
  }

  hello(message: HelloAckMessage, binding: ComposerBinding, owner?: RouteOwner): void {
    const ack: RouteEntry['ack'] = {
      protocolVersion: message.protocolVersion,
      capabilities: message.capabilities,
      composerModelSelection: message.composerModelSelection,
    };
    const { sessionId } = message;
    // A direct socket is attached to one session at a time.
    if (this.mode === 'direct')
      for (const id of this.entries.keys()) if (id !== sessionId) this.detach(id);
    if (!sessionId) {
      if (this.mode === 'direct') return;
      this.hub = ack;
      for (const [id, entry] of this.entries)
        if (!entry.left) this.entries.set(id, { ...entry, route: this.decided(entry.ack, entry.route) });
      return;
    }
    const previous = this.get(sessionId);
    const attachment = message.attachState === 'attached'
      ? (previous && sameComposerBinding(previous.binding, binding) ? this.attachment(sessionId) : undefined) ?? {}
      : undefined;
    if (!previous) this.makeRoom(owner);
    const route: ComposerRoute = {
      sessionId,
      path: previous?.path ?? 'wait',
      composer: supportOf(message.composer),
      attachState: message.attachState ?? null,
      binding,
      actionScope: attachment,
    };
    this.entries.delete(sessionId); // To the end: opened last.
    this.entries.set(sessionId, { ack, route: this.decided(ack, route,
      previous && sameComposerBinding(previous.binding, binding) ? previous.modelSelection : undefined), ...(attachment && { attachment }) });
  }

  private makeRoom(owner: RouteOwner | undefined): void {
    if (this.entries.size < MAX_ROUTES) return;
    const selected = owner?.mode === 'relay' ? owner.relayResumeSessionId : owner?.sessionId;
    const closed = [...this.entries].filter(
      ([id, { left, route }]) =>
        (left || route.attachState !== 'attached') &&
        id !== selected &&
        id !== owner?.composer?.pendingSession,
    );
    const left = closed.filter(([, entry]) => entry.left);
    for (const [id] of left.length > 0 ? left : closed.slice(0, 1)) this.entries.delete(id);
  }

  /** The hub says that it does not reach a session any more. Its route stays as it was. */
  lost(message: ErrorMessage): void {
    const id = message.details?.['sessionId'];
    if (message.code !== 'SESSION_NOT_FOUND' || typeof id !== 'string') return;
    const entry = this.entries.get(id);
    if (entry)
      this.entries.set(id, {
        ...entry,
        route: {
          ...entry.route,
          actionScope: undefined,
          clear: false,
          compact: false,
          brief: false,
          controlsUpdate: false,
          modelSelection: undefined,
        },
        left: true,
      });
  }

  bind(sessionId: string, binding: ComposerBinding): void {
    const entry = this.entries.get(sessionId);
    if (entry && !entry.left && !sameComposerBinding(entry.route.binding, binding)) {
      const { attachment: _attachment, ...previous } = entry;
      this.entries.set(sessionId, {
        ...previous,
        route: this.decided(entry.ack, {
          ...entry.route,
          binding,
          actionScope: undefined,
          compact: false,
          brief: false,
          controlsUpdate: false,
          modelSelection: undefined,
        }),
      });
    }
  }

  /** The session ended, or this connection left it. Its path stays until a full table forgets it. */
  detach(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    const route = {
      ...entry.route,
      composer: null,
      attachState: null,
      clear: false,
      compact: false,
      brief: false,
      controlsUpdate: false,
      actionScope: undefined,
      modelSelection: undefined,
    };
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
  private decided(
    ack: RouteEntry['ack'],
    route: ComposerRoute,
    previous = route.modelSelection,
  ): ComposerRoute {
    if (this.mode === 'relay' && !this.hub) return route;
    const path = route.path === 'wait' ? composerPath(this.mode, this.hub, ack) : route.path;
    const clear =
      path === 'unified' &&
      hubSupport(ack, [COMPOSER_CLEAR_CAPABILITY]).supported &&
      (this.mode === 'direct' ||
        (this.hub !== null && hubSupport(this.hub, [COMPOSER_CLEAR_CAPABILITY]).supported));
    const actions =
      route.attachState === 'attached' &&
      route.actionScope &&
      (this.mode === 'direct' ||
        (this.hub && hubSupport(this.hub, [SESSION_ACTIONS_RELAY_CAPABILITY]).supported));
    const mode = ack.composerModelSelection;
    let modelSelection: ComposerRoute['modelSelection'];
    if (mode === 'thread') {
      const threadSupported =
        route.attachState === 'attached' &&
        Boolean(route.actionScope) &&
        Boolean(route.binding.harnessSessionId) &&
        hubSupport(ack, [SESSION_CONTROLS_UPDATE_CAPABILITY]).supported &&
        (this.mode === 'direct' ||
          (this.hub?.composerModelSelection === 'relay' &&
            hubSupport(this.hub, [
              SESSION_ACTIONS_RELAY_CAPABILITY,
              SESSION_CONTROLS_UPDATE_CAPABILITY,
              SESSION_CONTROLS_CAPABILITY,
            ]).supported));
      if (threadSupported) {
        modelSelection = previous?.mode === 'thread' ? previous : { mode: 'thread', epoch: {} };
      }
    } else if (mode === 'message') {
      const messageSupported =
        path === 'unified' &&
        route.attachState === 'attached' &&
        route.composer?.input &&
        route.binding.harnessSessionId != null &&
        hubSupport(ack, [UNIFIED_COMPOSER_CAPABILITY]).supported &&
        (this.mode === 'direct' ||
          (this.hub?.composerModelSelection === 'relay' &&
            hubSupport(this.hub, [SESSION_CONTROLS_CAPABILITY, UNIFIED_COMPOSER_CAPABILITY])
              .supported));
      if (messageSupported) {
        modelSelection = previous?.mode === 'message' ? previous : { mode: 'message', epoch: {} };
      }
    }
    const controlsUpdate =
      modelSelection?.mode === 'thread' &&
      Boolean(actions) &&
      hubSupport(ack, [SESSION_CONTROLS_UPDATE_CAPABILITY]).supported;
    return {
      ...route,
      path,
      compact: !!actions && hubSupport(ack, [SESSION_COMPACTION_CAPABILITY]).supported,
      brief: !!actions && hubSupport(ack, [HANDOFF_BRIEF_CAPABILITY]).supported,
      controlsUpdate,
      ...(clear || route.clear !== undefined ? { clear } : {}),
      modelSelection,
    };
  }
}
