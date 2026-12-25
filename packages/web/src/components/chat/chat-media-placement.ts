/**
 * Pure placement of chat history images (ADR 0054) against the grouped chat message list.
 *
 * Rules:
 * - A person's own image (`origin === 'person'`) goes into their message strictly by `entryUuid`,
 *   never by comparing text. Two equal texts with different images always stay apart.
 * - An agent or tool image stands under the entry that `afterEntryUuid` (or its own `entryUuid`)
 *   names, including inside a folded `tools` step group.
 * - `afterEntryUuid` omitted / null means before the first entry (`beforeAll`), unless Clear
 *   Messages is active (`requireVisibleEntry === true`).
 * - An `afterEntryUuid` that is not in the list yet stays hidden (pending) until its entry comes;
 *   if it still did not arrive after the final frame of a load and its complete transcript load
 *   (`anchorSettled === true`), it falls back under the latest entry before it in time ONLY when
 *   that entry belongs to the same conversation (`currentConversationId`), otherwise it is not shown.
 * - After Clear Messages (`requireVisibleEntry === true`), one rule holds until the next complete
 *   load or a new conversation: an image is shown only if its entry is in the list.
 * - `hasMore` places "Show older images" at the oldest placed image (or `beforeAll` if none is
 *   placed yet and Clear Messages is not active).
 */
import type { ChatMediaView, SessionChatMedia } from '@/lib/chat-media-store';
import type { UIMessage } from '@/types';

export type GroupedChatItem =
  | { readonly type: 'message'; readonly message: UIMessage }
  | { readonly type: 'tools'; readonly messages: readonly UIMessage[] };

export interface PlacedMediaStrip {
  readonly id: string;
  readonly align: 'start' | 'end';
  readonly items: readonly ChatMediaView[];
}

export type OlderAnchor =
  | { readonly where: 'beforeAll' }
  | { readonly where: 'userEntry'; readonly entryUuid: string }
  | { readonly where: 'afterGroup'; readonly index: number };

export interface PlacedChatMedia {
  /** Person's own images matched strictly by `entryUuid` to a rendered user message. */
  readonly byUserEntryUuid: ReadonlyMap<string, readonly ChatMediaView[]>;
  /** Image strips anchored after a grouped chat row index (agent/tool, or text-less person). */
  readonly afterGroup: ReadonlyMap<number, readonly PlacedMediaStrip[]>;
  /** Image strips that belong before the first rendered chat row. */
  readonly beforeAll: readonly PlacedMediaStrip[];
  /** Where "Show older images" stands when `sessionMedia.hasMore` is true. */
  readonly olderAnchor: OlderAnchor | null;
}

const EMPTY_PLACED: PlacedChatMedia = {
  byUserEntryUuid: new Map(),
  afterGroup: new Map(),
  beforeAll: [],
  olderAnchor: null,
};

function groupTimestamp(item: GroupedChatItem): number {
  const ts =
    item.type === 'message'
      ? item.message.timestamp
      : item.messages[item.messages.length - 1]?.timestamp;
  return ts ? Date.parse(ts) : Number.NaN;
}

function groupBelongsToConversation(
  item: GroupedChatItem,
  conversationId: string,
): boolean {
  if (item.type === 'message') {
    return item.message.source === 'transcript' && item.message.conversationId === conversationId;
  }
  return item.messages.some(
    (msg) => msg.source === 'transcript' && msg.conversationId === conversationId,
  );
}

function pushStrip(
  target: Array<{ id: string; align: 'start' | 'end'; items: ChatMediaView[] }>,
  align: 'start' | 'end',
  view: ChatMediaView,
): void {
  const last = target[target.length - 1];
  if (last && last.align === align) {
    last.items.push(view);
  } else {
    target.push({ id: view.ref, align, items: [view] });
  }
}

export function placeChatMedia(
  grouped: readonly GroupedChatItem[],
  sessionMedia: SessionChatMedia | undefined,
  currentConversationId?: string | null,
): PlacedChatMedia {
  if (!sessionMedia || (sessionMedia.items.length === 0 && !sessionMedia.hasMore)) {
    return EMPTY_PLACED;
  }

  const userEntryUuids = new Set<string>();
  const entryToGroup = new Map<string, number>();

  for (let index = 0; index < grouped.length; index++) {
    const row = grouped[index];
    if (!row) continue;
    if (row.type === 'message') {
      const uuid = row.message.entryUuid;
      if (uuid) {
        entryToGroup.set(uuid, index);
        if (row.message.sender === 'user') userEntryUuids.add(uuid);
      }
    } else {
      for (const msg of row.messages) {
        if (msg.entryUuid) entryToGroup.set(msg.entryUuid, index);
      }
    }
  }

  const byUserEntryUuid = new Map<string, ChatMediaView[]>();
  const afterGroup = new Map<
    number,
    Array<{ id: string; align: 'start' | 'end'; items: ChatMediaView[] }>
  >();
  const beforeAll: Array<{ id: string; align: 'start' | 'end'; items: ChatMediaView[] }> = [];
  let oldestAnchor: OlderAnchor | null = null;

  for (let i = 0; i < sessionMedia.items.length; i++) {
    const view = sessionMedia.items[i];
    if (!view) continue;
    const { item } = view;

    // 1. A person's own image goes into their message strictly by entryUuid (never by text).
    if (item.origin === 'person' && userEntryUuids.has(item.entryUuid)) {
      const bucket = byUserEntryUuid.get(item.entryUuid);
      if (bucket) bucket.push(view);
      else byUserEntryUuid.set(item.entryUuid, [view]);
      oldestAnchor ??= { where: 'userEntry', entryUuid: item.entryUuid };
      continue;
    }

    const align: 'start' | 'end' = item.origin === 'person' ? 'end' : 'start';

    // 2. An agent image whose own entry is visible stands under that entry.
    if (item.origin === 'agent' && entryToGroup.has(item.entryUuid)) {
      const target = entryToGroup.get(item.entryUuid);
      if (target !== undefined) {
        let strips = afterGroup.get(target);
        if (!strips) {
          strips = [];
          afterGroup.set(target, strips);
        }
        pushStrip(strips, align, view);
        oldestAnchor ??= { where: 'afterGroup', index: target };
        continue;
      }
    }

    // 3. `afterEntryUuid` omitted / null means before the first entry (suppressed after Clear).
    if (item.afterEntryUuid === undefined || item.afterEntryUuid === null) {
      if (sessionMedia.requireVisibleEntry) continue;
      pushStrip(beforeAll, align, view);
      oldestAnchor ??= { where: 'beforeAll' };
      continue;
    }

    // 4. Named `afterEntryUuid` present in the rendered list (including folded tool groups).
    if (entryToGroup.has(item.afterEntryUuid)) {
      const target = entryToGroup.get(item.afterEntryUuid);
      if (target !== undefined) {
        let strips = afterGroup.get(target);
        if (!strips) {
          strips = [];
          afterGroup.set(target, strips);
        }
        pushStrip(strips, align, view);
        oldestAnchor ??= { where: 'afterGroup', index: target };
        continue;
      }
    }

    // 5. After Clear Messages, show an image only if its entry is in the list (no time fallback).
    if (sessionMedia.requireVisibleEntry) {
      continue;
    }

    // 6. Unresolved `afterEntryUuid`: keep pending until both the load's final frame and transcript load finish.
    if (view.anchorSettled === false) {
      continue;
    }

    // 6. After a complete load without that entry: fall back under the latest entry before it in
    // time ONLY when that entry belongs to the same conversation; otherwise do not show.
    if (!currentConversationId || grouped.length === 0) {
      continue;
    }
    const itemTime = Date.parse(item.at);
    if (Number.isNaN(itemTime)) continue;

    let best: number | undefined;
    for (let idx = 0; idx < grouped.length; idx++) {
      const row = grouped[idx];
      if (!row || !groupBelongsToConversation(row, currentConversationId)) continue;
      const t = groupTimestamp(row);
      if (!Number.isNaN(t) && t <= itemTime) best = idx;
    }

    if (best !== undefined) {
      let strips = afterGroup.get(best);
      if (!strips) {
        strips = [];
        afterGroup.set(best, strips);
      }
      pushStrip(strips, align, view);
      oldestAnchor ??= { where: 'afterGroup', index: best };
    }
  }

  return {
    byUserEntryUuid,
    afterGroup,
    beforeAll,
    olderAnchor: sessionMedia.hasMore
      ? (oldestAnchor ?? (sessionMedia.requireVisibleEntry ? null : { where: 'beforeAll' }))
      : null,
  };
}
