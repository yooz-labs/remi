/** Signed direct and capability-proved relay child chat; receipts confer no authority (#1207). */
import { randomUUID } from 'node:crypto';
import type { UUID } from '@remi/shared';
import type { ChatSubmitOutcome, ChatSubmitRequest, ChatSubmitResult } from '@remi/shared';
import { WebSocketAdapter } from '../../adapters/websocket-adapter';
import type { IdentityStore } from '../../auth/identity-store';
import {
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
} from '../../auth/relay-chat-authority';
import { type SessionComposer, composerOf } from '../../composer/index';
import type { AnswerCommit, AnswerCommitResult } from '../../harness/decision';
import { SubmissionSequence } from '../../harness/submission-sequence';
import type { InputOutcome, RegisteredHarnessSession, SessionRuntime } from '../../harness/types';
import type { SecurePushAuthority, SecurePushStore } from '../../notifications/secure-push-store';
import type { Connection } from '../../server/connection';
import type { SessionBindingStore } from '../../session/session-binding-store';
import type { ManagedSession, SessionRegistry } from '../../session/session-registry';

export type AuthorizationEpochAcquirer = <T>(
  publicKey: string,
  operation: (current: string | null) => T,
  migrate?: boolean,
) => T;

interface Host {
  readonly identityStore: IdentityStore;
  readonly sessions: SessionRegistry;
  readonly bindings: SessionBindingStore;
  readonly harnessFor: (sessionId: UUID) => RegisteredHarnessSession | undefined;
  readonly directAdapter: () => WebSocketAdapter | undefined;
  readonly relayAuthority?: SecurePushStore;
  /**
   * A delegated worker's inbox (M1): the human send runs in the inbox's turn order and sets its
   * `human_active` latch first. Absent, the send runs as before.
   */
  readonly humanChat?: (effect: () => Promise<ChatSubmitOutcome>) => Promise<ChatSubmitOutcome>;
}
interface Authority {
  readonly connection: Connection;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly grant: string;
  readonly session: ManagedSession;
  /**
   * The launch the send was admitted against (A3a). Structured input needs no terminal, but a
   * replaced runtime is a different incarnation, so the send is refused.
   */
  readonly sessionRuntime: SessionRuntime;
  readonly attachment: object;
  readonly composer: SessionComposer;
  /** The composer's context at admission: another link, thread or runtime has another one. */
  readonly runtime: object;
  readonly threadId: string;
  readonly proxy: SecurePushAuthority | null;
}
interface Pair {
  readonly sequence: SubmissionSequence;
  authority: Authority | null;
}
const refused = (): ChatSubmitOutcome => ({ outcome: 'refused', code: 'unavailable' });
function same(a: Authority | null, b: Authority | null): boolean {
  return (
    a === b ||
    !!(
      a &&
      b &&
      a.connection === b.connection &&
      a.publicKey === b.publicKey &&
      a.fingerprint === b.fingerprint &&
      a.grant === b.grant &&
      a.proxy === b.proxy &&
      a.session === b.session &&
      a.sessionRuntime === b.sessionRuntime &&
      a.attachment === b.attachment &&
      a.composer === b.composer &&
      a.runtime === b.runtime &&
      a.threadId === b.threadId
    )
  );
}
function response(request: ChatSubmitRequest, outcome: ChatSubmitOutcome): ChatSubmitResult {
  return {
    ...outcome,
    type: 'chat_submit_result',
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId: request.sessionId,
    requestId: request.id,
    seq: request.seq,
  };
}

/** The composer's outcome in this frame's older codes. Codex has no others: it steers. */
function chatOutcome(result: InputOutcome | { readonly outcome: 'queued' }): ChatSubmitOutcome {
  switch (result.outcome) {
    case 'accepted':
      return result.turnId === undefined || result.delivery === 'pty_submitted'
        ? { outcome: 'uncertain', code: 'delivery_unknown' }
        : {
            outcome: 'accepted',
            method: result.delivery === 'started' ? 'turn/start' : 'turn/steer',
            turnId: result.turnId,
          };
    case 'refused':
      switch (result.code) {
        case 'malformed':
        case 'binding_changed':
        case 'prompt_up':
        case 'busy':
          return { outcome: 'refused', code: result.code };
        default:
          return refused();
      }
    default:
      return { outcome: 'uncertain', code: 'delivery_unknown' };
  }
}

export class StructuredChatService {
  // Never evict a live pair: forgetting its high-water mark would permit old input again.
  private readonly connections = new Map<UUID, Map<UUID, Pair>>();
  private closed = false;
  constructor(private readonly host: Host) {}

  private direct(id: UUID): Connection | null {
    const adapter = this.host.directAdapter();
    const connection = adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : null;
    return connection?.isConnected &&
      ((connection.connectionClientPublicKey && connection.connectionClientFingerprint) ||
        connection.structuredChatProxyAuthority)
      ? connection
      : null;
  }

  private publicKey(connection: Connection | null): string | null {
    return connection ? connectionDeviceKey(connection) : null;
  }

  /** Called only while this device's original grant lock is held. */
  private identity(connection: Connection, grant: string | null) {
    return connectionDeviceIdentityInsideLock(connection, grant, this.host.relayAuthority);
  }

  /** Must run inside the grant lock. It never re-enters that lock. */
  private authority(id: UUID, sessionId: UUID, grant: string | null): Authority | null {
    if (this.closed || !grant) return null;
    const connection = this.direct(id);
    const session = this.host.sessions.getSessionForConnection(id);
    const attachment = this.host.sessions.getAttachmentToken(id);
    const identity = this.host.bindings.getIdentity(sessionId);
    const harnessSession = this.host.harnessFor(sessionId);
    const composer = harnessSession?.structuredChat ? composerOf(harnessSession) : undefined;
    const runtime = composer?.context();
    const actor = connection ? this.identity(connection, grant) : null;
    if (
      !connection ||
      !actor ||
      !session ||
      session.sessionId !== sessionId ||
      harnessSession?.runtime !== session.runtime ||
      !session.runtime.isRunning ||
      !attachment ||
      identity?.harness !== 'codex' ||
      !identity.harnessSessionId ||
      !composer ||
      !runtime
    )
      return null;
    return {
      connection,
      ...actor,
      grant,
      session,
      sessionRuntime: session.runtime,
      attachment,
      composer,
      runtime,
      threadId: identity.harnessSessionId,
    };
  }

  private capture(id: UUID, sessionId: UUID): Authority | null {
    try {
      const publicKey = this.publicKey(this.direct(id));
      if (!publicKey) return null;
      return this.host.identityStore.withAuthorizationEpochNonblocking(
        publicKey,
        (grant) => this.authority(id, sessionId, grant),
        true,
      );
    } catch {
      return null;
    }
  }

  /** Async question answers reuse this exact signed-device/attachment/runtime authority. */
  decisionCommit(id: UUID, sessionId: UUID): AnswerCommit | null {
    const original = this.capture(id, sessionId);
    if (!original) return null;
    return <T>(effect: () => T): AnswerCommitResult<T> => {
      let invoked = false;
      try {
        return this.host.identityStore.withAuthorizationEpochNonblocking(
          original.publicKey,
          (grant) => {
            if (!same(original, this.authority(id, sessionId, grant))) return { kind: 'refused' };
            invoked = true;
            return { kind: 'committed', value: effect() };
          },
          false,
        );
      } catch (error) {
        if (invoked) throw error;
        return { kind: 'refused' };
      }
    };
  }

  /** Hold the original grant through the operation's synchronous effect/delivery. */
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

  isAvailable(id: UUID, options?: { readonly acquire?: AuthorizationEpochAcquirer }): boolean {
    // Availability describes this actual handler/writer; first-turn binding can
    // arrive after hello. Admission still requires a live exact bound context.
    try {
      const connection = this.direct(id);
      const publicKey = this.publicKey(connection);
      if (this.closed || !connection || !publicKey) return false;
      const acquire: AuthorizationEpochAcquirer =
        options?.acquire ??
        ((key, operation, migrate) =>
          this.host.identityStore.withAuthorizationEpochNonblocking(key, operation, migrate));
      return acquire(
        publicKey,
        (grant) => {
          const session = this.host.sessions.getSessionForConnection(id);
          return !!(
            !this.closed &&
            grant &&
            this.identity(connection, grant) &&
            connection === this.direct(id) &&
            session?.runtime.isRunning &&
            this.host.harnessFor(session.sessionId)?.structuredChat &&
            this.host.sessions.getAttachmentToken(id)
          );
        },
        true,
      );
    } catch {
      return false;
    }
  }

  async handle(
    id: UUID,
    request: ChatSubmitRequest,
    deliver: (result: ChatSubmitResult) => void,
  ): Promise<void> {
    const connection = this.direct(id);
    if (this.closed || !connection) {
      deliver(response(request, refused()));
      return;
    }
    let pairs = this.connections.get(id);
    if (!pairs) {
      if (this.connections.size >= 128) {
        deliver(response(request, refused()));
        return;
      }
      pairs = new Map();
      this.connections.set(id, pairs);
    }
    let pair = pairs.get(request.sessionId);
    const authority = this.capture(id, request.sessionId);
    if (!pair) {
      if (pairs.size >= 64) {
        deliver(response(request, refused()));
        return;
      }
      pair = { sequence: new SubmissionSequence(), authority };
      pairs.set(request.sessionId, pair);
    } else if (!same(pair.authority, authority)) {
      pair.sequence.invalidateReceipts();
      pair.authority = authority;
    }
    const result = await pair.sequence.submit(request, async (value) => {
      if (!authority || !this.own(authority, () => {})) return refused();
      if (authority.threadId !== value.binding.harnessSessionId)
        return { outcome: 'refused', code: 'binding_changed' };
      const submit = async (): Promise<ChatSubmitOutcome> => {
        const outcome = await authority.composer.send({
          id: value.id,
          text: value.content,
          context: authority.runtime,
          conversationId: authority.threadId,
          admission: {
            current: () => this.own(authority, () => {}),
            commit: (send) => this.own(authority, send),
          },
        });
        return chatOutcome(outcome);
      };
      return this.host.humanChat ? this.host.humanChat(submit) : submit();
    });
    // Receipt reuse and fresh writes have the same delivery authority. A changed
    // owner may not receive an old accepted result/turn id, even on this socket.
    if (authority && this.own(authority, () => deliver(result))) return;
    if (connection !== this.direct(id)) return;
    deliver(
      response(
        request,
        result.outcome === 'refused'
          ? refused()
          : { outcome: 'uncertain', code: 'delivery_unknown' },
      ),
    );
  }

  forgetConnection(id: UUID): void {
    for (const pair of this.connections.get(id)?.values() ?? []) pair.sequence.close();
    this.connections.delete(id);
  }
  close(): void {
    this.closed = true;
    for (const id of this.connections.keys()) this.forgetConnection(id);
  }
}
