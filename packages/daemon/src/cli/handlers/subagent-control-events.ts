/**
 * Remote takeover and hand-back of a delegated worker (M2, `subagent_control_request`).
 *
 * Only an owner-authorized device on a signed direct connection, currently attached to this live
 * worker, can change the worker's `human_active` latch, and it does so through the same inbox
 * controls (`SessionInbox.takeOver` / `handBack`) as the machine owner's local command. A query
 * connection, a relay proxy, an unauthenticated or capability-only connection, another session's
 * attachment, and authority that changed before the effect are all refused.
 *
 * The authority is captured at the request (device grant, connection, attachment, session
 * runtime, the delegation and its runtime incarnation) and checked again, under the same device
 * grant lock, at the synchronous latch change inside the queued control: nothing is held while
 * the control waits its turn, and a control whose grant, attachment or runtime was replaced
 * meanwhile changes nothing. The result is disclosed only to the caller and only while the same
 * authority still holds; otherwise it is reduced to `refused` or `uncertain`, without the latch.
 *
 * Within one attachment and runtime, a repeated request id with the same action joins the first
 * (one effect, the same result, a refusal included); the same id with another action is refused,
 * also after the first was refused, so an id is never reused for the opposite action.
 */

import type { SubagentControlAction, SubagentControlOutcome, UUID } from '@remi/shared';
import { WebSocketAdapter } from '../../adapters/websocket-adapter';
import type { IdentityStore } from '../../auth/identity-store';
import { connectionDeviceIdentity } from '../../auth/relay-chat-authority';
import type { SessionRuntime } from '../../harness/types';
import type { Connection } from '../../server/connection';
import type { InboxControlCommit, InboxResult } from '../../session/session-inbox';
import type { ManagedSession, SessionRegistry } from '../../session/session-registry';

/** The live delegated worker this daemon hosts, as the host exposes it (a CLI callback). */
export interface SubagentControlTarget {
  /** The delegation itself; a replaced or ended delegation is a different (or no) target. */
  readonly delegation: object;
  /** The runtime incarnation the delegation is bound to, or null when it is not current. */
  incarnation(): string | null;
  takeOver(commit: InboxControlCommit): Promise<InboxResult>;
  handBack(commit: InboxControlCommit): Promise<InboxResult>;
  /** The latch now. */
  humanActive(): boolean;
}

export interface SubagentControlHost {
  readonly identityStore: IdentityStore;
  readonly sessions: SessionRegistry;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  /** The worker behind `sessionId` while its delegation is bound; null for anything else. */
  readonly target: (sessionId: UUID) => SubagentControlTarget | null;
}

export interface SubagentControlReply {
  readonly outcome: SubagentControlOutcome;
  readonly humanActive?: boolean | undefined;
}

interface Authority {
  readonly connection: Connection;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly grant: string;
  readonly session: ManagedSession;
  readonly runtime: SessionRuntime;
  readonly attachment: object;
  readonly target: SubagentControlTarget;
  readonly delegation: object;
  readonly incarnation: string;
}

interface Pending {
  readonly action: SubagentControlAction;
  readonly attachment: object;
  readonly incarnation: string;
  readonly result: Promise<InboxResult>;
}

/** Request ids one connection may have remembered at once. */
const MAX_REQUESTS_PER_CONNECTION = 256;
/** Connections with remembered requests. */
const MAX_CONNECTIONS = 128;

const REFUSED: SubagentControlReply = { outcome: 'refused' };

function same(a: Authority, b: Authority | null): boolean {
  return (
    !!b &&
    a.connection === b.connection &&
    a.publicKey === b.publicKey &&
    a.fingerprint === b.fingerprint &&
    a.grant === b.grant &&
    a.session === b.session &&
    a.runtime === b.runtime &&
    a.attachment === b.attachment &&
    a.delegation === b.delegation &&
    a.incarnation === b.incarnation
  );
}

export class SubagentControlService {
  private readonly requests = new Map<UUID, Map<UUID, Pending>>();
  private closed = false;

  constructor(private readonly host: SubagentControlHost) {}

  /** A signed direct connection: its own device key, no relay proxy context, not query mode. */
  private direct(id: UUID): Connection | null {
    const adapter = this.host.directAdapter();
    const connection = adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : null;
    if (
      !connection?.isConnected ||
      connection.connectionMode === 'query' ||
      connection.structuredChatProxyAuthority !== null ||
      !connection.connectionClientPublicKey ||
      !connection.connectionClientFingerprint
    )
      return null;
    return connection;
  }

  /** Resolve this direct actor against the supplied grant snapshot. */
  private authority(id: UUID, sessionId: UUID, grant: string | null): Authority | null {
    if (this.closed || !grant) return null;
    const connection = this.direct(id);
    if (!connection) return null;
    const actor = connectionDeviceIdentity(connection, grant);
    const session = this.host.sessions.getSessionForConnection(id);
    const attachment = this.host.sessions.getAttachmentToken(id);
    const target = this.host.target(sessionId);
    const incarnation = target?.incarnation() ?? null;
    if (
      !actor ||
      actor.proxy !== null ||
      !session ||
      session.sessionId !== sessionId ||
      !session.runtime.isRunning ||
      !attachment ||
      !target ||
      incarnation === null
    )
      return null;
    return {
      connection,
      publicKey: actor.publicKey,
      fingerprint: actor.fingerprint,
      grant,
      session,
      runtime: session.runtime,
      attachment,
      target,
      delegation: target.delegation,
      incarnation,
    };
  }

  private capture(id: UUID, sessionId: UUID): Authority | null {
    try {
      const publicKey = this.direct(id)?.connectionClientPublicKey;
      if (!publicKey) return null;
      const epoch = this.host.identityStore.readAuthorizationEpoch(publicKey);
      if (epoch) return this.authority(id, sessionId, epoch);
      return this.host.identityStore.withAuthorizationEpochNonblocking(
        publicKey,
        (grant) => this.authority(id, sessionId, grant),
        true,
      );
    } catch {
      return null;
    }
  }

  /** Run `operation` only while the original authority still holds, under its grant lock. */
  private own(authority: Authority, operation: () => void): boolean {
    try {
      return this.host.identityStore.withAuthorizationEpochNonblocking(
        authority.publicKey,
        (grant) => {
          if (
            !same(
              authority,
              this.authority(authority.connection.id, authority.session.sessionId, grant),
            )
          )
            return false;
          operation();
          return true;
        },
      );
    } catch {
      return false;
    }
  }

  async handle(
    id: UUID,
    sessionId: UUID,
    requestId: UUID,
    action: SubagentControlAction,
    deliver: (reply: SubagentControlReply) => void,
  ): Promise<void> {
    const authority = this.capture(id, sessionId);
    if (!authority) {
      deliver(REFUSED);
      return;
    }
    let pending = this.requests.get(id);
    if (!pending) {
      if (this.requests.size >= MAX_CONNECTIONS) {
        deliver(REFUSED);
        return;
      }
      pending = new Map();
      this.requests.set(id, pending);
    }
    let entry = pending.get(requestId);
    if (entry) {
      // One id, one action, within one attachment and runtime.
      if (
        entry.action !== action ||
        entry.attachment !== authority.attachment ||
        entry.incarnation !== authority.incarnation
      ) {
        deliver(REFUSED);
        return;
      }
    } else {
      if (pending.size >= MAX_REQUESTS_PER_CONNECTION) {
        deliver(REFUSED);
        return;
      }
      const commit: InboxControlCommit = (effect) => this.own(authority, effect);
      const result =
        action === 'take_over'
          ? authority.target.takeOver(commit)
          : authority.target.handBack(commit);
      entry = {
        action,
        attachment: authority.attachment,
        incarnation: authority.incarnation,
        result,
      };
      // Kept whatever the outcome, a refusal included (RV-M2-r2 #3): the id stays bound to its
      // action for this attachment, so it can never be reused for the opposite action. A repeat
      // with the same action gets the same result; a new attempt takes a new id.
      pending.set(requestId, entry);
    }

    let settled: InboxResult;
    try {
      settled = await entry.result;
    } catch {
      settled = { outcome: 'uncertain' };
    }
    const outcome: SubagentControlOutcome =
      settled.outcome === 'accepted'
        ? 'applied'
        : settled.outcome === 'refused'
          ? 'refused'
          : 'uncertain';
    // The latch is disclosed only while the same authority still holds.
    let attempted = false;
    try {
      const delivered = await this.host.identityStore.withAuthorizationEpochAsync(
        authority.publicKey,
        (grant) => {
          if (!same(authority, this.authority(id, sessionId, grant))) return false;
          attempted = true;
          deliver(
            outcome === 'applied'
              ? { outcome, humanActive: authority.target.humanActive() }
              : { outcome },
          );
          return true;
        },
      );
      if (delivered) return;
    } catch {
      if (attempted) return;
    }
    // The authority changed after the request: an applied effect cannot be confirmed to this
    // caller any more, and nothing goes to a connection that is no longer the same one.
    if (this.direct(id) !== authority.connection) return;
    deliver(outcome === 'refused' ? REFUSED : { outcome: 'uncertain' });
  }

  forgetConnection(id: UUID): void {
    this.requests.delete(id);
  }

  close(): void {
    this.closed = true;
    this.requests.clear();
  }
}
