/**
 * Delivery of a chat message sent to an Antigravity ACP session (A3b), for the web client.
 *
 * The daemon's `ack` is receipt only: it says the daemon read the frame, not that agy took the
 * prompt. The daemon reports delivery with `user_input_result` (`accepted`) after agy settled
 * that exact prompt, and only to the connection that sent it and only when that connection
 * listed `chat_acceptance` (`packages/daemon/src/cli/handlers/agy-acp-ingress.ts`). A refusal
 * or agy's own error arrives as an error naming the message id. An uncertain outcome is silent.
 *
 * So an ACP send stays pending through its receipt and settles only on: the matching result
 * (`accepted`), the matching error (`refused`, with the daemon's reason), or the loss of the
 * only connection the result could arrive on (`uncertain`). A machine that did not list
 * `chat_acceptance` can never report acceptance, so its receipt settles the send as uncertain.
 * Nothing here ever reads a receipt as delivered, and an unsettled send is never replayed
 * (`handleRetryMessage` skips any message with a `chatSubmission`).
 *
 * Pure updates over `UIMessage`; App.tsx applies them, so tests drive the code App runs.
 */

import { markInputReceipt } from '@/lib/input-refusal';
import type { ConnectionState, UIMessage, UISession } from '@/types';
import { CHAT_ACCEPTANCE_CAPABILITY, type UserInputResultMessage } from '@remi/shared';

export const ACP_CHAT_LABELS = {
  accepted: 'Taken by Antigravity',
  noAcceptance:
    'The machine received this message but cannot report whether Antigravity took it. Check the conversation before sending again.',
  lost: 'The connection closed before Antigravity confirmed this message. Check the conversation before sending again.',
  noReceipt:
    'The machine did not confirm it received this message. Check the conversation before sending again.',
} as const;

/** Whether a send to this session is an ACP prompt: an `agy` session with a chat writer. */
export function sendsAsAcpChat(
  session: Pick<UISession, 'harness' | 'acceptsTypedChat'> | undefined,
): boolean {
  return session?.harness === 'agy' && session.acceptsTypedChat === true;
}

/** A new ACP send's settlement fields: pending until the daemon says how it ended. */
export function acpPendingFields(): Pick<UIMessage, 'acpChat' | 'chatSubmission'> {
  return { acpChat: true, chatSubmission: { outcome: 'pending', label: '' } };
}

/** Is this an ACP send that has not settled yet? */
export function awaitingAcpSettlement(message: UIMessage): boolean {
  return (
    message.acpChat === true &&
    message.sender === 'user' &&
    message.chatSubmission?.outcome === 'pending'
  );
}

/** Whether this connection's latest `hello_ack` listed `chat_acceptance`. */
export function connectionListsAcceptance(
  connection: Pick<ConnectionState, 'capabilities'> | undefined,
): boolean {
  return connection?.capabilities?.includes(CHAT_ACCEPTANCE_CAPABILITY) === true;
}

function settle(
  message: UIMessage,
  outcome: 'accepted' | 'refused' | 'uncertain',
  label: string,
): UIMessage {
  return {
    ...message,
    state: outcome === 'accepted' ? 'delivered' : 'failed',
    chatSubmission: { outcome, label },
  };
}

/**
 * The daemon's receipt `ack` for an ACP send. Never delivered: with `chat_acceptance` listed it
 * stays pending (state `sent`) for the result; without it no result can come, so it is uncertain.
 */
export function acpReceipt(message: UIMessage, acceptanceListed: boolean): UIMessage {
  if (!awaitingAcpSettlement(message)) return message;
  return acceptanceListed
    ? { ...message, state: 'sent' }
    : settle(message, 'uncertain', ACP_CHAT_LABELS.noAcceptance);
}

/** A `user_input_result` for an ACP send on `connectionId`: delivered only on an exact match. */
export function applyAcpResult(
  messages: readonly UIMessage[],
  result: Pick<UserInputResultMessage, 'sessionId' | 'messageId' | 'outcome'>,
  connectionId: string,
): UIMessage[] {
  return messages.map((m) =>
    result.outcome === 'accepted' &&
    awaitingAcpSettlement(m) &&
    m.id === result.messageId &&
    m.sessionId === result.sessionId &&
    m.connectionId === connectionId
      ? settle(m, 'accepted', ACP_CHAT_LABELS.accepted)
      : m,
  );
}

/** The daemon refused the ACP send, or agy answered it with an error: say why, never delivered. */
export function acpRefused(message: UIMessage, reason: string): UIMessage {
  return awaitingAcpSettlement(message) ? settle(message, 'refused', reason) : message;
}

/** The ack never arrived after the retry: the send may or may not have reached the daemon. */
export function acpNoReceipt(message: UIMessage): UIMessage {
  return awaitingAcpSettlement(message)
    ? settle(message, 'uncertain', ACP_CHAT_LABELS.noReceipt)
    : message;
}

/**
 * Settle as uncertain every ACP send whose socket is gone: its connection is missing or not
 * connected, or a new socket replaced the one it went out on (`sentOn`, the connection's
 * `socket` at send time). The daemon sends the result only to the sending socket, so it can no
 * longer arrive.
 */
export function settleLostAcpSends(
  messages: UIMessage[],
  connections: readonly Pick<ConnectionState, 'connectionId' | 'status' | 'socket'>[],
  sentOn: ReadonlyMap<string, object | null | undefined>,
): UIMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    if (!awaitingAcpSettlement(m)) return m;
    const connection = connections.find((c) => c.connectionId === m.connectionId);
    const socket = sentOn.get(m.id);
    const live =
      connection?.status === 'connected' &&
      (socket === undefined || socket === null || connection.socket === socket);
    if (live) return m;
    changed = true;
    return settle(m, 'uncertain', ACP_CHAT_LABELS.lost);
  });
  return changed ? next : messages;
}

/**
 * The daemon's receipt `ack` for any user message: an ACP send stays pending (or, without
 * `chat_acceptance`, becomes uncertain); every other send reads delivered as before (#663).
 */
export function receiptFor(message: UIMessage, acceptanceListed: boolean): UIMessage {
  return awaitingAcpSettlement(message)
    ? acpReceipt(message, acceptanceListed)
    : markInputReceipt(message);
}

/** A refusal naming this user message: an ACP send says why; every other send fails as before. */
export function refusalFor(message: UIMessage, reason: string): UIMessage {
  return awaitingAcpSettlement(message)
    ? acpRefused(message, reason)
    : { ...message, state: 'failed' };
}

/** No receipt after the one retry: an ACP send is uncertain; every other send fails as before. */
export function noReceiptFor(message: UIMessage): UIMessage {
  return awaitingAcpSettlement(message) ? acpNoReceipt(message) : { ...message, state: 'failed' };
}
