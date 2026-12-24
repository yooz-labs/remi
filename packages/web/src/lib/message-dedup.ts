/**
 * Cross-type message deduplication logic.
 *
 * When both PTY (structured_agent_output) and transcript (transcript_content)
 * sources deliver the same message, we need to deduplicate:
 *
 * 1. transcript_content arrives and a PTY-sourced message already exists with
 *    matching sessionId+sender+content but no entryUuid: replace the PTY message
 *    with the transcript version (which carries the authoritative entryUuid).
 *
 * 2. structured_agent_output arrives and a transcript message already exists
 *    with matching sessionId+sender+content that has an entryUuid: skip the
 *    PTY message entirely since the transcript version is already present.
 */

import type { MessageSource, UIMessage } from '../types';

export type { MessageSource } from '../types';

export interface IncomingMessage {
  readonly sessionId: string;
  readonly sender: string;
  readonly content: string;
  readonly entryUuid?: string | undefined;
  /** When a transcript entry was written, on the host's clock. */
  readonly timestamp?: string | undefined;
  readonly source: MessageSource;
}

export type DedupResult =
  | { readonly action: 'add' }
  | { readonly action: 'replace'; readonly replaceIndex: number; readonly preserveId?: string }
  | { readonly action: 'skip' };

export function isSameText(
  row: UIMessage,
  entry: Pick<IncomingMessage, 'sessionId' | 'sender' | 'content'>,
): boolean {
  return (
    row.sessionId === entry.sessionId &&
    row.sender === entry.sender &&
    row.content === entry.content
  );
}

/** The two clocks can differ by this much. */
const CLOCK_SKEW_MS = 5000;

/**
 * Whether an entry is certainly this message with images, the only one that waits with this text:
 * the host accepted it before, no other entry with the text came since it was sent, and the entry is
 * not older than the message. A wrong picture is worse than none, so any doubt says no. Then the
 * entry is a row of its own, and this one keeps its picture and its state.
 */
function isOwnEntry(row: UIMessage, entry: IncomingMessage): boolean {
  const older =
    entry.timestamp !== undefined &&
    Date.parse(entry.timestamp) < Date.parse(row.timestamp) - CLOCK_SKEW_MS;
  return (
    row.chatSubmission?.outcome === 'accepted' &&
    !row.entryInDoubt &&
    !row.inputMayBePartial &&
    !older
  );
}

/**
 * Determine whether an incoming message should be added, should replace
 * an existing message, or should be skipped entirely.
 *
 * Three-way dedup handles: optimistic (user-sent) + PTY echo + transcript.
 *
 * A message with images is replaced only by an entry that is certainly its own (`isOwnEntry`).
 *
 * When replacing an optimistic or PTY message, `preserveId` is set to the
 * original message's `id` so the caller can keep the same React key and
 * avoid a remount/flicker.
 */
export function deduplicateMessage(
  existingMessages: readonly UIMessage[],
  incoming: IncomingMessage,
): DedupResult {
  if (incoming.source === 'transcript') {
    // Transcript is the authoritative source. Look for any non-transcript
    // duplicate (optimistic or PTY) with matching sessionId+sender+content
    // and no entryUuid yet. Partial input remains independent: identical
    // transcript text cannot prove that its stopped line was submitted (#1488).
    const waiting = existingMessages.flatMap((m, index) =>
      isSameText(m, incoming) && !m.entryUuid && m.source !== 'transcript' ? [{ m, index }] : [],
    );
    const found = waiting.some(({ m }) => m.imageCount)
      ? waiting.find(({ m }) => waiting.length === 1 && isOwnEntry(m, incoming))
      : waiting.find(({ m }) => !m.inputMayBePartial && m.chatSubmission?.outcome !== 'refused');
    if (found) {
      return { action: 'replace', replaceIndex: found.index, preserveId: found.m.id };
    }
    return { action: 'add' };
  }

  if (incoming.source === 'pty') {
    // PTY echo arriving: skip if an optimistic message already exists with
    // matching sessionId+sender+content (the optimistic version is already
    // displayed; the transcript version will replace it later).
    const hasOptimisticDup = existingMessages.some(
      (m) =>
        m.source === 'optimistic' &&
        m.sessionId === incoming.sessionId &&
        m.sender === incoming.sender &&
        m.content === incoming.content,
    );
    if (hasOptimisticDup) {
      return { action: 'skip' };
    }

    // Also skip if transcript already delivered this content
    const hasTranscriptDup = existingMessages.some(
      (m) =>
        m.entryUuid &&
        m.source === 'transcript' &&
        m.sessionId === incoming.sessionId &&
        m.sender === incoming.sender &&
        m.content === incoming.content,
    );
    if (hasTranscriptDup) {
      return { action: 'skip' };
    }

    return { action: 'add' };
  }

  // Optimistic or unknown source: just add
  return { action: 'add' };
}

/** A message with images that still waits for its entry, after an entry with its text came. */
export function inDoubt(row: UIMessage): UIMessage {
  return row.imageCount && !row.entryUuid ? { ...row, entryInDoubt: true } : row;
}

/**
 * A transcript item cannot erase what only this client knows: the separately correlated submission
 * verdict, and how many images went out with the text.
 */
export function replaceTranscriptMessage(previous: UIMessage, incoming: UIMessage): UIMessage {
  return {
    ...incoming,
    id: previous.id,
    ...(previous.chatSubmission
      ? {
          chatSubmission: previous.chatSubmission,
          state: previous.state,
        }
      : {}),
    ...(incoming.imageCount === undefined &&
      previous.imageCount !== undefined && { imageCount: previous.imageCount }),
  };
}
