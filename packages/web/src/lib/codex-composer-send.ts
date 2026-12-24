import { type ReplyContext, formatReplyMessage } from '@/lib/reply-format';
import { type ChatSubmitHandoff, localChatSubmitRefusalReason } from '@/lib/structured-chat';
import type { UIMessage } from '@/types';
import { type UUID, validChatSubmitText } from '@remi/shared';

export interface CodexSendRefusal {
  readonly sessionId: UUID;
  readonly message: string;
  readonly kind: 'local' | 'route';
  /** The agent was working. Offer to send again once it is idle; nothing sends by itself. */
  readonly sendAgain?: boolean;
}

/** Prepare the wire intent, then publish UI changes only if the controller takes ownership. */
export function beginCodexComposerSend(
  target: Pick<UIMessage, 'sessionId' | 'connectionId' | 'id' | 'timestamp'>,
  content: string,
  reply: ReplyContext | undefined,
  submit: (wireContent: string, id: UUID) => ChatSubmitHandoff,
) {
  const wireContent = reply && content ? formatReplyMessage(reply, content) : content;
  if (!validChatSubmitText(wireContent)) {
    return {
      started: false,
      refusal: {
        sessionId: target.sessionId,
        message: localChatSubmitRefusalReason(wireContent, Boolean(reply)),
        kind: 'local',
      } satisfies CodexSendRefusal,
    } as const;
  }

  const handoff = submit(wireContent, target.id);
  if (!handoff.started) {
    return {
      started: false,
      refusal: {
        sessionId: target.sessionId,
        message: handoff.reason,
        kind: 'route',
      } satisfies CodexSendRefusal,
    } as const;
  }

  const optimisticMessage: UIMessage = {
    ...target,
    sender: 'user',
    content: wireContent,
    state: 'sending',
    isEditing: false,
    source: 'optimistic',
    chatSubmission: { outcome: 'pending', label: 'Sending to Codex…' },
  };
  return {
    started: true,
    optimisticMessage,
    clearReply: reply !== undefined,
    result: handoff.result,
  } as const;
}

/** Legacy sends may return void. Only an explicit refusal keeps the original draft. */
export function composerDraftAfterSend(draft: string, handoff: boolean | void) {
  const accepted = handoff !== false;
  return { accepted, draft: accepted ? '' : draft };
}
