/**
 * An Antigravity ACP chat send on the web (A3b, CP-FINAL seam finding 1): the daemon's receipt
 * `ack` never reads as delivered; only the matching `user_input_result` does. The daemon frames
 * are the real constructors, and the refusal texts are the daemon's own
 * (`packages/daemon/src/cli/handlers/agy-acp-ingress.ts`); the helpers are the ones App.tsx
 * calls on `ack`, `error`, `user_input_result`, the ack timeout and a connection change.
 */

import { describe, expect, test } from 'bun:test';
import {
  INPUT_NOT_DELIVERED_ERROR_CODE,
  PROMPT_WAITING_ERROR_CODE,
  type UUID,
  createError,
  createUserInputResult,
  generateId,
} from '@remi/shared';
import {
  ACP_REFUSAL_MESSAGES,
  ACP_REJECTED_MESSAGE,
} from '../../../daemon/src/cli/handlers/agy-acp-ingress.ts';
import {
  ACP_CHAT_LABELS,
  acpPendingFields,
  applyAcpResult,
  connectionListsAcceptance,
  noReceiptFor,
  receiptFor,
  refusalFor,
  sendsAsAcpChat,
  settleLostAcpSends,
} from '../../src/lib/acp-chat.ts';
import { replaceTranscriptMessage } from '../../src/lib/message-dedup.ts';
import { refusedInputMessageId } from '../../src/lib/input-refusal.ts';
import type { UIMessage } from '../../src/types/index.ts';

const SESSION = generateId();
const CONNECTION = 'conn-a';

function sent(acp: boolean, connectionId = CONNECTION): UIMessage {
  return {
    id: generateId(),
    sessionId: SESSION,
    connectionId: connectionId as never,
    sender: 'user',
    content: 'run the tests',
    timestamp: new Date().toISOString(),
    state: 'sent',
    isEditing: false,
    source: 'optimistic',
    ...(acp && acpPendingFields()),
  };
}

describe('which sends wait for agy', () => {
  test('only an agy session with a chat writer sends as ACP chat', () => {
    expect(sendsAsAcpChat({ harness: 'agy', acceptsTypedChat: true })).toBe(true);
    expect(sendsAsAcpChat({ harness: 'agy', acceptsTypedChat: false })).toBe(false);
    expect(sendsAsAcpChat({ harness: 'agy' })).toBe(false);
    expect(sendsAsAcpChat({ harness: 'claude', acceptsTypedChat: true })).toBe(false);
    expect(sendsAsAcpChat({ acceptsTypedChat: true })).toBe(false);
    expect(sendsAsAcpChat(undefined)).toBe(false);
  });

  test('acceptance is read from the connection hello_ack capabilities', () => {
    expect(connectionListsAcceptance({ capabilities: ['workspaces', 'chat_acceptance'] })).toBe(true);
    expect(connectionListsAcceptance({ capabilities: ['workspaces'] })).toBe(false);
    expect(connectionListsAcceptance({})).toBe(false);
    expect(connectionListsAcceptance(undefined)).toBe(false);
  });
});

describe('the receipt ack', () => {
  test('an ACP send stays pending through its receipt, never delivered', () => {
    const received = receiptFor(sent(true), true);
    expect(received.state).toBe('sent');
    expect(received.chatSubmission?.outcome).toBe('pending');
  });

  test('without chat_acceptance no result can come, so the receipt settles it as uncertain', () => {
    const received = receiptFor(sent(true), false);
    expect(received.state).not.toBe('delivered');
    expect(received.chatSubmission).toEqual({
      outcome: 'uncertain',
      label: ACP_CHAT_LABELS.noAcceptance,
    });
  });

  test('a Claude send still reads delivered on its receipt', () => {
    const received = receiptFor(sent(false), true);
    expect(received.state).toBe('delivered');
    expect(received.chatSubmission).toBeUndefined();
  });
});

describe('user_input_result', () => {
  test('the matching accepted result on the sending connection delivers it', () => {
    const message = receiptFor(sent(true), true);
    const [settled] = applyAcpResult(
      [message],
      createUserInputResult(SESSION, message.id as UUID, 'accepted'),
      CONNECTION,
    );
    expect(settled?.state).toBe('delivered');
    expect(settled?.chatSubmission).toEqual({ outcome: 'accepted', label: ACP_CHAT_LABELS.accepted });
  });

  test('a result for another message, session or connection changes nothing', () => {
    const message = receiptFor(sent(true), true);
    const others = [
      applyAcpResult([message], createUserInputResult(SESSION, generateId(), 'accepted'), CONNECTION),
      applyAcpResult(
        [message],
        createUserInputResult(generateId(), message.id as UUID, 'accepted'),
        CONNECTION,
      ),
      applyAcpResult(
        [message],
        createUserInputResult(SESSION, message.id as UUID, 'accepted'),
        'conn-b',
      ),
    ];
    for (const [after] of others) expect(after).toEqual(message);
  });

  test('a result after the transcript row replaced the optimistic bubble still settles it', () => {
    const message = receiptFor(sent(true), true);
    const row = replaceTranscriptMessage(message, {
      ...message,
      id: generateId(),
      source: 'transcript',
      entryUuid: 'entry-1',
      connectionId: undefined,
      state: 'delivered',
    });
    expect(row.chatSubmission?.outcome).toBe('pending');
    const [settled] = applyAcpResult(
      [row],
      createUserInputResult(SESSION, message.id as UUID, 'accepted'),
      CONNECTION,
    );
    expect(settled?.chatSubmission?.outcome).toBe('accepted');
  });

  test('a Claude send ignores a result', () => {
    const message = receiptFor(sent(false), true);
    const [after] = applyAcpResult(
      [message],
      createUserInputResult(SESSION, message.id as UUID, 'accepted'),
      CONNECTION,
    );
    expect(after).toEqual(message);
  });
});

describe('refusals', () => {
  test.each([
    [PROMPT_WAITING_ERROR_CODE, ACP_REFUSAL_MESSAGES.busy],
    [INPUT_NOT_DELIVERED_ERROR_CODE, ACP_REFUSAL_MESSAGES.route],
    [INPUT_NOT_DELIVERED_ERROR_CODE, ACP_REJECTED_MESSAGE],
  ])('%s refuses the named ACP send with the daemon reason', (code, reason) => {
    const message = receiptFor(sent(true), true);
    const error = createError(code, reason, { sessionId: SESSION, messageId: message.id });
    expect(refusedInputMessageId(error)).toBe(message.id);
    const refused = refusalFor(message, reason);
    expect(refused.state).toBe('failed');
    expect(refused.chatSubmission).toEqual({ outcome: 'refused', label: reason });
  });

  test('a later result cannot revive a refused send', () => {
    const refused = refusalFor(receiptFor(sent(true), true), ACP_REFUSAL_MESSAGES.unavailable);
    const [after] = applyAcpResult(
      [refused],
      createUserInputResult(SESSION, refused.id as UUID, 'accepted'),
      CONNECTION,
    );
    expect(after?.chatSubmission?.outcome).toBe('refused');
  });

  test('a Claude refusal fails as before', () => {
    const refused = refusalFor(receiptFor(sent(false), true), 'no');
    expect(refused.state).toBe('failed');
    expect(refused.chatSubmission).toBeUndefined();
  });
});

describe('lost settlement', () => {
  const socket = {};

  test('a closed connection settles a pending ACP send as uncertain', () => {
    const message = receiptFor(sent(true), true);
    const sentOn = new Map([[message.id, socket]]);
    const live = [{ connectionId: CONNECTION as never, status: 'connected' as const, socket }];
    expect(settleLostAcpSends([message], live, sentOn)[0]).toBe(message);
    const [lost] = settleLostAcpSends(
      [message],
      [{ connectionId: CONNECTION as never, status: 'disconnected', socket: null }],
      sentOn,
    );
    expect(lost?.chatSubmission).toEqual({ outcome: 'uncertain', label: ACP_CHAT_LABELS.lost });
    expect(lost?.state).toBe('failed');
  });

  test('a replacing socket on the same connection settles it as uncertain', () => {
    const message = receiptFor(sent(true), true);
    const [lost] = settleLostAcpSends(
      [message],
      [{ connectionId: CONNECTION as never, status: 'connected', socket: {} }],
      new Map([[message.id, socket]]),
    );
    expect(lost?.chatSubmission?.outcome).toBe('uncertain');
  });

  test('a missing connection settles it; a settled or Claude send is left alone', () => {
    const pending = receiptFor(sent(true), true);
    const [accepted] = applyAcpResult(
      [pending],
      createUserInputResult(SESSION, pending.id as UUID, 'accepted'),
      CONNECTION,
    );
    const claude = receiptFor(sent(false), true);
    const after = settleLostAcpSends([pending, claude], [], new Map());
    expect(after[0]?.chatSubmission?.outcome).toBe('uncertain');
    expect(after[1]).toBe(claude);
    const untouched = [accepted as UIMessage, claude];
    expect(settleLostAcpSends(untouched, [], new Map())).toBe(untouched);
  });

  test('no receipt after the retry: an ACP send is uncertain, a Claude send fails', () => {
    expect(noReceiptFor(sent(true)).chatSubmission).toEqual({
      outcome: 'uncertain',
      label: ACP_CHAT_LABELS.noReceipt,
    });
    const claude = noReceiptFor(sent(false));
    expect(claude.state).toBe('failed');
    expect(claude.chatSubmission).toBeUndefined();
  });
});
