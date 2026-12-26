/**
 * The message-list and tile-preview updates App.tsx applies for `transcript_content`, and the
 * sender attribution both of them show (M2). Pure functions, so the transcript and the session
 * tile read one attribution and tests run the same updates App does.
 */

import { deduplicateMessage, replaceTranscriptMessage } from '@/lib/message-dedup';
import { stripProtocolTags } from '@/lib/message-filter';
import type { ConnectionId, SenderAttribution, UIBullet, UIMessage, UISession } from '@/types';
import type { TranscriptContentMessage } from '@remi/shared';
import type { Bullet, UUID } from '@remi/shared/types.ts';

/**
 * The attribution of a transcript row: a `user` row the delegating parent sent
 * (`sender: 'agent'`) is `agent`, or `agent_submitted` while its nested `message.state` is
 * `sent` (typed into a Claude PTY, harness acceptance not confirmed). Every other row, including
 * one with no `sender` (unknown or historical), has none and renders as before.
 */
export function transcriptAttribution(
  message: Pick<TranscriptContentMessage, 'role' | 'sender'> & {
    readonly message: { readonly state?: string | undefined };
  },
): SenderAttribution | undefined {
  if (message.role !== 'user' || message.sender !== 'agent') return undefined;
  return message.message.state === 'sent' ? 'agent_submitted' : 'agent';
}

/** The visible label and the accessible description of an attribution. */
export function attributionText(attribution: SenderAttribution): {
  readonly label: string;
  readonly description: string;
} {
  return attribution === 'agent_submitted'
    ? {
        label: 'agent · submitted',
        description: 'Submitted by the delegating agent; not yet confirmed',
      }
    : { label: 'agent', description: 'Sent by the delegating agent' };
}

/** Convert shared Bullet[] to UIBullet[] */
export function toBullets(bullets: readonly Bullet[]): UIBullet[] {
  return bullets.map((b) => ({
    bulletId: b.bulletId,
    type: b.type,
    content: b.content,
    originalNumber: b.originalNumber,
    startLine: b.startLine,
    endLine: b.endLine,
    hasCodeBlock: b.hasCodeBlock,
    isTruncated: b.isTruncated,
    fullLength: b.fullLength,
  }));
}

/** Whether a `transcript_content` carries anything to show (an empty or tag-only user row does not). */
export function transcriptHasContent(
  message: Pick<TranscriptContentMessage, 'role' | 'content' | 'isUpdate'> & {
    readonly message: { readonly content: string };
  },
): boolean {
  const rawContent = message.message.content || message.content;
  if (!rawContent || !rawContent.trim()) return false;
  if (!message.isUpdate && message.role === 'user' && !stripProtocolTags(rawContent)) return false;
  return true;
}

/**
 * Apply one `transcript_content` to the message list. Identity is the `entryUuid`: an update
 * patches its row, a replayed row is skipped. A person's row may replace its own optimistic or PTY
 * copy by text, as before; an agent-attributed row never does, so identical text from the parent
 * and from a person stays two entries.
 */
export function applyTranscriptContent(
  prev: UIMessage[],
  message: TranscriptContentMessage,
  connectionId: ConnectionId,
  conversationId?: string,
): UIMessage[] {
  if (!transcriptHasContent(message)) return prev;
  const { sessionId, entryUuid, role, content, isUpdate } = message;
  const structuredMsg = message.message;
  const attribution = transcriptAttribution(message);
  const uiBullets = toBullets(structuredMsg.bullets);

  if (isUpdate) {
    const idx = prev.findIndex((m) => m.entryUuid === entryUuid);
    if (idx >= 0) {
      return prev.map((m, i) =>
        i === idx
          ? {
              ...m,
              content: role === 'user' ? stripProtocolTags(structuredMsg.content) : structuredMsg.content,
              isEditing: structuredMsg.isEditing,
              tool: structuredMsg.tool,
              bullets: uiBullets,
              firstBulletId: structuredMsg.firstBulletId,
              lastBulletId: structuredMsg.lastBulletId,
              ...(attribution !== undefined && { attribution }),
            }
          : m,
      );
    }
  }

  // Already present (dedup on reconnect/replay)
  if (prev.some((m) => m.entryUuid === entryUuid)) return prev;

  const newSender = role === 'user' ? 'user' : 'agent';
  const rawContent = structuredMsg.content || content;
  // Strip protocol/XML tags from user messages (e.g. <local-command-stdout>)
  const resolvedContent = newSender === 'user' ? stripProtocolTags(rawContent) : rawContent;

  // Cross-type dedup by text only for rows a person (or an unknown sender) wrote.
  const dedup =
    attribution === undefined
      ? deduplicateMessage(prev, {
          sessionId,
          sender: newSender,
          content: resolvedContent,
          entryUuid,
          timestamp: structuredMsg.createdAt || message.timestamp,
          source: 'transcript',
        })
      : ({ action: 'add' } as const);
  if (dedup.action === 'skip') return prev;

  const uiMessage: UIMessage = {
    id: structuredMsg.id,
    sessionId,
    connectionId,
    sender: newSender,
    content: resolvedContent,
    timestamp: structuredMsg.createdAt || message.timestamp,
    state: newSender === 'user' ? 'read' : 'delivered',
    isEditing: structuredMsg.isEditing,
    tool: structuredMsg.tool,
    entryUuid,
    ...(conversationId !== undefined && { conversationId }),
    source: 'transcript',
    bullets: uiBullets.length > 0 ? uiBullets : undefined,
    firstBulletId: structuredMsg.firstBulletId,
    lastBulletId: structuredMsg.lastBulletId,
    contentBlocks: message.contentBlocks,
    ...(attribution !== undefined && { attribution }),
  };

  if (dedup.action === 'replace') {
    // Replace the optimistic/PTY duplicate with the transcript version,
    // preserving the original id as React key to prevent remount flicker
    const { replaceIndex, inDoubt } = dedup;
    const replaced = replaceTranscriptMessage(
      prev[replaceIndex] as UIMessage,
      uiMessage,
      inDoubt !== undefined,
    );
    return prev.map((m, i) =>
      i === replaceIndex ? replaced : inDoubt?.has(i) ? { ...m, entryInDoubt: true } : m,
    );
  }
  return [...prev, uiMessage];
}

/** Update a session's last-active time and bump unread if not active.
 *  Does NOT clear questionPending - that's only cleared when the question is answered.
 *  A new preview carries its row's attribution (M2), so the tile labels it as the transcript does. */
export function updateSessionActivity(
  sessions: UISession[],
  sessionId: UUID,
  activeId: UUID | null,
  preview?: string,
  attribution?: SenderAttribution,
): UISession[] {
  return sessions.map((s) => {
    if (s.id !== sessionId) return s;
    const next: UISession = {
      ...s,
      lastActiveAt: new Date().toISOString(),
      unreadCount: s.id === activeId ? s.unreadCount : s.unreadCount + 1,
      preview: preview?.slice(0, 80) || s.preview,
    };
    if (!preview) return next;
    if (attribution !== undefined) return { ...next, previewAttribution: attribution };
    const { previewAttribution: _cleared, ...rest } = next;
    return rest;
  });
}
