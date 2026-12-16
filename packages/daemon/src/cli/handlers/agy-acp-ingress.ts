/**
 * Card A3b: authenticated human chat into an Antigravity ACP session, through the session's one
 * idle-gated prompt writer instead of a terminal.
 *
 * Only a signed direct connection qualifies. The authority it was admitted with (the device's
 * original grant, the connection, its attachment, the session's runtime, the ACP binding and the
 * writer's incarnation) is captured first and checked again under the same device grant lock
 * that holds through the synchronous frame write, with no await between them. A relay or
 * proxied connection is refused here: no relay route yet preserves those semantics at the
 * effect.
 *
 * The transport ack the client already has is receipt only. Delivery is reported
 * (`user_input_result`, `accepted`) only after agy settled that exact prompt with a stop reason,
 * and only to the connection that sent it. A refusal says why and writes nothing. An uncertain
 * outcome is reported to that connection as `user_input_result` (`uncertain`), never delivered,
 * so its sender can stop waiting without resending; the writer is fenced. A repeated
 * message id on the same runtime is never written twice: written ids are remembered for the
 * runtime's whole life (never evicted), and forgotten only when a new runtime replaces it.
 */

import {
  INPUT_NOT_DELIVERED_ERROR_CODE,
  PROMPT_WAITING_ERROR_CODE,
  type UUID,
  type UserInputResultOutcome,
  createError,
  createUserInputResult,
} from '@remi/shared';

import type { IdentityStore } from '../../auth/identity-store';
import {
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
} from '../../auth/relay-chat-authority';
import type { AnswerCommit, AnswerCommitResult } from '../../harness/decision';
import type {
  HarnessPromptWriter,
  PromptSendOutcome,
  PromptSendStart,
  PromptWriterRefusal,
  RegisteredHarnessSession,
  SessionRuntime,
} from '../../harness/types';
import type { Connection } from '../../server/connection';
import type { SessionBindingStore } from '../../session/session-binding-store';
import type { ManagedSession, SessionRegistry } from '../../session/session-registry';
import type { SendToConnection } from './trivial-events';

/** The longest chat text sent as one prompt. */
export const ACP_CHAT_MAX_BYTES = 64 * 1024;

export const ACP_REFUSAL_MESSAGES: Readonly<Record<PromptWriterRefusal | 'route', string>> = {
  busy: 'Antigravity is still working on the last message; wait for it to finish (or cancel it), then send again.',
  prompt_up: 'Antigravity is waiting for an answer on its card; answer the card first.',
  hook_present:
    'The workspace now has Antigravity hooks or plugins, so remi did not send this. Remove them to chat from here.',
  unavailable: 'Antigravity chat is not available for this session right now; nothing was sent.',
  route: 'Antigravity chat needs a signed, direct connection to this session; nothing was sent.',
};

/** What a sender hears when agy answered the prompt with an error. */
export const ACP_REJECTED_MESSAGE =
  'Antigravity answered this message with an error, so it is not confirmed; part of the turn may have run. Check the conversation before sending again.';

export interface AcpIngressDeps {
  readonly identityStore: Pick<IdentityStore, 'withAuthorizationEpochNonblocking'>;
  readonly sessions: Pick<
    SessionRegistry,
    'getSessionForConnection' | 'getAttachmentToken' | 'getSession'
  >;
  readonly bindings: Pick<SessionBindingStore, 'getIdentity'>;
  readonly harnessFor: (sessionId: UUID) => RegisteredHarnessSession | undefined;
  readonly directConnection: (connectionId: UUID) => Connection | undefined;
  readonly send: SendToConnection;
  /** Whether the connection negotiated `chat_acceptance`. */
  readonly canReceiveAcceptance: (connectionId: UUID) => boolean;
  /** A delegated worker's `human_active` latch, set before the effect (M1). */
  readonly noteHuman?: (sessionId: UUID) => void;
  readonly log: (message: string) => void;
}

interface Authority {
  readonly connection: Connection;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly grant: string;
  readonly session: ManagedSession;
  readonly runtime: SessionRuntime;
  readonly attachment: object;
  readonly writer: HarnessPromptWriter;
  readonly incarnation: string;
  readonly binding: string;
}

interface Remembered {
  readonly attachment: object;
  readonly connectionId: UUID;
  settled: PromptSendOutcome | null;
}

function same(a: Authority, b: Authority | null): boolean {
  return (
    b !== null &&
    a.connection === b.connection &&
    a.publicKey === b.publicKey &&
    a.fingerprint === b.fingerprint &&
    a.grant === b.grant &&
    a.session === b.session &&
    a.runtime === b.runtime &&
    a.attachment === b.attachment &&
    a.writer === b.writer &&
    a.incarnation === b.incarnation &&
    a.binding === b.binding
  );
}

export class AcpChatIngress {
  /** Message ids written on `rememberedIncarnation`, never evicted while it lives. */
  private readonly remembered = new Map<string, Remembered>();
  private rememberedIncarnation: string | null = null;

  constructor(private readonly deps: AcpIngressDeps) {}

  /** Does this session take its chat through an ACP writer (and never through a terminal)? */
  handles(session: ManagedSession): boolean {
    const harness = this.deps.harnessFor(session.sessionId);
    return (
      session.terminal === undefined &&
      harness?.promptWriter !== undefined &&
      harness.runtime === session.runtime
    );
  }

  /** Must run inside the device grant lock. */
  private authority(connectionId: UUID, sessionId: UUID, grant: string | null): Authority | null {
    if (!grant) return null;
    const connection = this.deps.directConnection(connectionId);
    // Direct and signed only: a proxied relay connection is not an eligible route here.
    if (!connection?.isConnected || connection.structuredChatProxyAuthority) return null;
    const actor = connectionDeviceIdentityInsideLock(connection, grant);
    if (!actor || actor.proxy !== null) return null;
    const session = this.deps.sessions.getSessionForConnection(connectionId);
    const attachment = this.deps.sessions.getAttachmentToken(connectionId);
    const harness = this.deps.harnessFor(sessionId);
    const writer = harness?.promptWriter;
    const incarnation = writer?.incarnation() ?? null;
    let binding: string | null | undefined;
    try {
      const identity = this.deps.bindings.getIdentity(sessionId);
      binding = identity?.harness === 'agy' ? identity.harnessSessionId : null;
    } catch {
      return null;
    }
    if (
      !session ||
      session.sessionId !== sessionId ||
      this.deps.sessions.getSession(sessionId) !== session ||
      session.terminal !== undefined ||
      !harness ||
      harness.runtime !== session.runtime ||
      !session.runtime.isRunning ||
      !attachment ||
      !writer ||
      incarnation === null ||
      !binding ||
      // The durable binding must be the very ACP session the writer sends to.
      writer.boundSessionId() !== binding
    ) {
      return null;
    }
    return {
      connection,
      publicKey: actor.publicKey,
      fingerprint: actor.fingerprint,
      grant,
      session,
      runtime: session.runtime,
      attachment,
      writer,
      incarnation,
      binding,
    };
  }

  /** Is this connection an eligible route at all (signed, direct, not proxied)? */
  private eligibleRoute(connectionId: UUID): boolean {
    const connection = this.deps.directConnection(connectionId);
    return (
      connection?.isConnected === true &&
      !connection.structuredChatProxyAuthority &&
      connectionDeviceKey(connection) !== null
    );
  }

  private capture(connectionId: UUID, sessionId: UUID): Authority | null {
    const connection = this.deps.directConnection(connectionId);
    const publicKey = connection ? connectionDeviceKey(connection) : null;
    if (!publicKey) return null;
    try {
      return this.deps.identityStore.withAuthorizationEpochNonblocking(
        publicKey,
        (grant) => this.authority(connectionId, sessionId, grant),
        true,
      );
    } catch {
      return null;
    }
  }

  /** Run `effect` only while `original` still holds, under the device grant lock. */
  private underAuthority<T>(
    original: Authority,
    connectionId: UUID,
    sessionId: UUID,
    effect: () => T,
  ): { held: true; value: T } | { held: false } {
    try {
      return this.deps.identityStore.withAuthorizationEpochNonblocking(
        original.publicKey,
        (grant) =>
          same(original, this.authority(connectionId, sessionId, grant))
            ? { held: true as const, value: effect() }
            : { held: false as const },
      );
    } catch {
      return { held: false };
    }
  }

  private refuse(
    connectionId: UUID,
    sessionId: UUID,
    messageId: UUID | undefined,
    code: PromptWriterRefusal | 'route',
  ): void {
    const wire =
      code === 'busy' || code === 'prompt_up'
        ? PROMPT_WAITING_ERROR_CODE
        : INPUT_NOT_DELIVERED_ERROR_CODE;
    this.deps.send(
      connectionId,
      createError(wire, ACP_REFUSAL_MESSAGES[code], {
        sessionId,
        ...(messageId !== undefined && { messageId }),
      }),
    );
  }

  /** Send one chat message as a prompt; reports refusal or, after settlement, acceptance. */
  async submit(
    connectionId: UUID,
    sessionId: UUID,
    content: string,
    messageId: UUID | undefined,
  ): Promise<void> {
    const original = this.capture(connectionId, sessionId);
    if (original === null) {
      // A signed direct connection whose session or writer is not usable (still starting, fenced,
      // ended, re-bound) is told so; only an ineligible route hears the route refusal.
      const code = this.eligibleRoute(connectionId) ? 'unavailable' : 'route';
      this.deps.log(`[AgyAcp] chat refused (${code}) before any frame (${content.length} chars)`);
      this.refuse(connectionId, sessionId, messageId, code);
      return;
    }
    if (content.trim().length === 0 || Buffer.byteLength(content, 'utf8') > ACP_CHAT_MAX_BYTES) {
      this.refuse(connectionId, sessionId, messageId, 'unavailable');
      return;
    }
    // A new runtime (a fresh incarnation) can never see the old one's ids again; drop them.
    if (this.rememberedIncarnation !== original.incarnation) {
      this.remembered.clear();
      this.rememberedIncarnation = original.incarnation;
    }
    const key = messageId === undefined ? undefined : `${original.incarnation}\u0000${messageId}`;
    if (key !== undefined) {
      const seen = this.remembered.get(key);
      if (seen !== undefined) {
        // Never written twice. The same attachment hears a known acceptance again; a repeat of
        // a rejected, uncertain or still-running message, or one from another attachment, is
        // dropped without a reply (its first send already has, or will get, its own).
        if (
          seen.attachment === original.attachment &&
          seen.settled?.kind === 'accepted' &&
          messageId !== undefined
        ) {
          this.report(connectionId, sessionId, messageId, 'accepted');
        }
        return;
      }
    }
    // M1: a delegated worker's latch is set before the effect, whatever its outcome.
    try {
      this.deps.noteHuman?.(sessionId);
    } catch {
      this.deps.log('[AgyAcp] the human-input latch could not be set');
    }
    const result = this.underAuthority(original, connectionId, sessionId, () =>
      original.writer.send(content, 'human', () => true),
    );
    const start: PromptSendStart = result.held
      ? result.value
      : { kind: 'refused', code: 'unavailable' };
    if (start.kind === 'refused') {
      // A lost hold (the attachment, grant or runtime changed since admission) is `unavailable`.
      this.deps.log(`[AgyAcp] chat refused (${start.code}), nothing written`);
      this.refuse(connectionId, sessionId, messageId, start.code);
      return;
    }
    const remembered: Remembered | undefined =
      key === undefined
        ? undefined
        : { attachment: original.attachment, connectionId, settled: null };
    if (key !== undefined && remembered !== undefined) this.remember(key, remembered);
    const outcome = await start.settled;
    if (remembered !== undefined) remembered.settled = outcome;
    if (outcome.kind === 'accepted') {
      if (messageId !== undefined) this.report(connectionId, sessionId, messageId, 'accepted');
    } else if (outcome.kind === 'rejected') {
      // agy answered with an error: say so, never "delivered" and never "not sent".
      this.deps.log('[AgyAcp] chat rejected by agy; reported, not delivered');
      this.deps.send(
        connectionId,
        createError(INPUT_NOT_DELIVERED_ERROR_CODE, ACP_REJECTED_MESSAGE, {
          sessionId,
          ...(messageId !== undefined && { messageId }),
        }),
      );
    } else {
      // Uncertain: the sender hears that the outcome is unknown (never delivered), so it stops
      // waiting without a resend; the session's own notice explains that chat is paused.
      this.deps.log('[AgyAcp] chat uncertain; reported unknown, not delivered');
      if (messageId !== undefined) this.report(connectionId, sessionId, messageId, 'uncertain');
    }
  }

  /**
   * A card answer's commit (a held permission, a question's answer prompt): the same signed
   * direct authority, captured now and held again, under the device grant lock, through the
   * answer's exact synchronous effect. Null when the connection is not an eligible route.
   */
  decisionCommit(connectionId: UUID, sessionId: UUID): AnswerCommit | null {
    const original = this.capture(connectionId, sessionId);
    if (original === null) return null;
    return <T>(effect: () => T): AnswerCommitResult<T> => {
      const result = this.underAuthority(original, connectionId, sessionId, effect);
      return result.held ? { kind: 'committed', value: result.value } : { kind: 'refused' };
    };
  }

  /** An authorized cancel of the running prompt (`session/cancel`); false when none ran. */
  cancel(connectionId: UUID, sessionId: UUID): boolean {
    const original = this.capture(connectionId, sessionId);
    if (original === null) return false;
    try {
      this.deps.noteHuman?.(sessionId);
    } catch {
      this.deps.log('[AgyAcp] the human-input latch could not be set');
    }
    const result = this.underAuthority(original, connectionId, sessionId, () =>
      original.writer.cancel(),
    );
    return result.held && result.value;
  }

  /** A settled prompt's `user_input_result`, to a sender that negotiated `chat_acceptance`. */
  private report(
    connectionId: UUID,
    sessionId: UUID,
    messageId: UUID,
    outcome: UserInputResultOutcome,
  ): void {
    if (!this.deps.canReceiveAcceptance(connectionId)) return;
    try {
      this.deps.send(connectionId, createUserInputResult(sessionId, messageId, outcome));
    } catch {
      this.deps.log(`[AgyAcp] the ${outcome} result could not be sent`);
    }
  }

  /** The replay fence: kept for the runtime's lifetime, so an old id is never written again. */
  private remember(key: string, value: Remembered): void {
    this.remembered.set(key, value);
  }
}
