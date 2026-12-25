/**
 * Pure placement of chat history images (ADR 0054) against the grouped chat message list.
 *
 * Rules:
 * - A person's own image (`origin === 'person'`) goes into their message strictly by `entryUuid`,
 *   never by comparing text. Two equal texts with different images always stay apart.
 * - An agent or tool image stands under the entry that `afterEntryUuid` (or its own `entryUuid`)
 *   names, including inside a folded `tools` step group.
 * - `hasMore` places "Show older images" right where the oldest announced image stands.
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

  const firstGroupTime = grouped.length > 0 ? groupTimestamp(grouped[0] as GroupedChatItem) : Number.NaN;

  for (let i = 0; i < sessionMedia.items.length; i++) {
    const view = sessionMedia.items[i];
    if (!view) continue;
    const { item } = view;
    const isOldest = i === 0;

    // 1. A person's own image goes into their message strictly by entryUuid (never by text).
    if (item.origin === 'person' && userEntryUuids.has(item.entryUuid)) {
      const bucket = byUserEntryUuid.get(item.entryUuid);
      if (bucket) bucket.push(view);
      else byUserEntryUuid.set(item.entryUuid, [view]);
      if (isOldest) oldestAnchor = { where: 'userEntry', entryUuid: item.entryUuid };
      continue;
    }

    const align: 'start' | 'end' = item.origin === 'person' ? 'end' : 'start';

    // 2. An agent image whose own entry is visible stands under that entry.
    let targetGroup: number | undefined;
    if (item.origin === 'agent' && entryToGroup.has(item.entryUuid)) {
      targetGroup = entryToGroup.get(item.entryUuid);
    } else if (item.afterEntryUuid && entryToGroup.has(item.afterEntryUuid)) {
      // 3. Otherwise stand under the entry named by afterEntryUuid (including folded tool groups).
      targetGroup = entryToGroup.get(item.afterEntryUuid);
    }

    // 4. Fallback when the referenced entry is absent from the current list (e.g. before first row).
    if (targetGroup === undefined && grouped.length > 0 && item.afterEntryUuid !== undefined) {
      const itemTime = Date.parse(item.at);
      if (!Number.isNaN(itemTime) && !Number.isNaN(firstGroupTime) && itemTime >= firstGroupTime) {
        let best = 0;
        for (let idx = 0; idx < grouped.length; idx++) {
          const t = groupTimestamp(grouped[idx] as GroupedChatItem);
          if (!Number.isNaN(t) && t <= itemTime) best = idx;
        }
        targetGroup = best;
      }
    }

    if (targetGroup === undefined) {
      pushStrip(beforeAll, align, view);
      if (isOldest) oldestAnchor = { where: 'beforeAll' };
    } else {
      let strips = afterGroup.get(targetGroup);
      if (!strips) {
        strips = [];
        afterGroup.set(targetGroup, strips);
      }
      pushStrip(strips, align, view);
      if (isOldest) oldestAnchor = { where: 'afterGroup', index: targetGroup };
    }
  }

  return {
    byUserEntryUuid,
    afterGroup,
    beforeAll,
    olderAnchor: sessionMedia.hasMore ? (oldestAnchor ?? { where: 'beforeAll' }) : null,
  };
}
