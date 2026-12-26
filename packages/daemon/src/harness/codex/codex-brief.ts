import type { BriefHistory } from '../types.ts';
import type { AppServerClient } from './app-server-client.ts';
import { parseThreadItem } from './thread-protocol.ts';

export async function readCodexBrief(
  client: Pick<AppServerClient, 'request'>,
  binding: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<BriefHistory> {
  const users: string[] = [];
  let final: string | undefined;
  let cursor: string | undefined;
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let truncated = false;
  let done = false;
  for (let page = 0; page < 4; page++) {
    if (!current()) throw new Error('Binding changed');
    try {
      const result = await client.request<{ data?: unknown; nextCursor?: unknown }>(
        'thread/items/list',
        { threadId: binding, limit: 50, sortDirection: 'desc', cursor },
        undefined,
        signal,
      );
      if (!current()) throw new Error('Binding changed');
      if (!Array.isArray(result?.data) || result.data.length > 50) break;
      for (const row of result.data) {
        if (!row?.item || typeof row.item.type !== 'string') {
          truncated = true;
          continue;
        }
        const item = parseThreadItem(row.item);
        if (!item || ids.has(item.id)) continue;
        ids.add(item.id);
        if (item.type === 'userMessage' && item.text.trim() && users.length < 3)
          users.push(item.text);
        if (
          item.type === 'agentMessage' &&
          row.item.phase === 'final_answer' &&
          !item.asyncQuestion &&
          item.text.trim() &&
          final === undefined
        )
          final = item.text;
        if (users.length === 3 && final !== undefined) break;
      }
      if ((users.length === 3 && final !== undefined) || result.nextCursor === null) {
        done = true;
        break;
      }
      const next = result.nextCursor;
      if (typeof next !== 'string' || !next || next.length > 2048 || cursors.has(next)) break;
      cursors.add(next);
      cursor = next;
    } catch {
      break;
    }
  }
  if (!current()) throw new Error('Binding changed');
  return {
    users: users.reverse(),
    ...(final !== undefined && { final }),
    truncated: truncated || !done,
  };
}
