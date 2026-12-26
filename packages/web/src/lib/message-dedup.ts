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
  | {
      readonly action: 'replace';
      readonly replaceIndex: number;
      readonly preserveId?: string;
      /** Every message that the entry can be, when one of several has images and nobody can know. */
      readonly inDoubt?: ReadonlySet<number>;
    }
  | { readonly action: 'skip' };

/** How a message names an image file for an agent that takes it by its path (ADR 0042). */
const IMAGE_REFERENCE = /\s*@"[^"\n]+"\s*$/;

/** Whether an entry has the text of this message, also when its image files are named after it. */
export function isSameText(
  row: UIMessage,
  entry: Pick<IncomingMessage, 'sessionId' | 'sender' | 'content'>,
): boolean {
  if (row.sessionId !== entry.sessionId || row.sender !== entry.sender) return false;
  if (row.content === entry.content) return true;
  if (!row.imageCount) return false;
  let words = entry.content;
  for (let image = 0; image < row.imageCount; image++) {
    if (!IMAGE_REFERENCE.test(words)) return false;
    words = words.replace(IMAGE_REFERENCE, '');
  }
  return words.trim() === row.content.trim();
}

/** The time of the newest history entry that a session shows, on the host's clock. */
export function newestEntryTime(
  rows: readonly UIMessage[],
  sessionId: string,
): UIMessage['timestamp'] | undefined {
  let newest: UIMessage['timestamp'] | undefined;
  for (const { sessionId: session, entryUuid, timestamp } of rows)
    if (session === sessionId && entryUuid && !(Date.parse(newest ?? '') >= Date.parse(timestamp)))
      newest = timestamp;
  return newest;
}

/** Whether the host wrote the entry before the message was sent. Both times are the host's own. */
function isOlder(entry: IncomingMessage, row: UIMessage): boolean {
  return (
    entry.timestamp !== undefined &&
    row.sentAfter !== undefined &&
    Date.parse(entry.timestamp) <= Date.parse(row.sentAfter)
  );
}

/**
 * Determine whether an incoming message should be added, should replace
 * an existing message, or should be skipped entirely.
 *
 * Three-way dedup handles: optimistic (user-sent) + PTY echo + transcript.
 *
 * An entry always takes the place of the oldest message that waits with its text, so that no message
 * stands twice. When several wait and one of them has images, nobody can know whose entry it is, and
 * from then on none of their entries shows an image or a count (`inDoubt`).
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
      isSameText(m, incoming) &&
      !m.entryUuid &&
      m.source !== 'transcript' &&
      !m.inputMayBePartial &&
      m.chatSubmission?.outcome !== 'refused'
        ? [{ m, index }]
        : [],
    );
    const withImages = waiting.some(({ m }) => m.imageCount || m.entryInDoubt);
    const oldest = waiting.find(({ m }) => !withImages || !isOlder(incoming, m));
    if (!oldest) return { action: 'add' };
    const inDoubt = withImages && (waiting.length > 1 || oldest.m.entryInDoubt);
    return {
      action: 'replace',
      replaceIndex: oldest.index,
      preserveId: oldest.m.id,
      ...(inDoubt && { inDoubt: new Set(waiting.map(({ index }) => index)) }),
    };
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

/**
 * A transcript item cannot erase what only this client knows: the separately correlated submission
 * verdict, and how many images went out with the text. The names of the image files, which the agent
 * got after the words, are not shown. In doubt, the entry has no images: the message can be another.
 */
export function replaceTranscriptMessage(
  previous: UIMessage,
  incoming: UIMessage,
  inDoubt = false,
): UIMessage {
  return {
    ...incoming,
    id: previous.id,
    // Of an entry in doubt that has no words, the file names are all there is to show.
    ...(previous.imageCount &&
      (previous.content || !inDoubt) &&
      previous.content !== incoming.content && { content: previous.content, bullets: undefined }),
    ...(inDoubt && { entryInDoubt: true }),
    ...(previous.chatSubmission
      ? {
          chatSubmission: previous.chatSubmission,
          state: previous.state,
        }
      : {}),
    ...(!inDoubt &&
      incoming.imageCount === undefined &&
      previous.imageCount !== undefined && { imageCount: previous.imageCount }),
  };
}
