import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { queuedCommandEntry } from '../transcript/queued-command.ts';
import type { TranscriptEntry } from '../transcript/types.ts';
import { isWrappedNonHumanText } from '../transcript/user-entry-provenance.ts';
import type { BriefHistory } from './types.ts';

const MAX_TAIL = 2 * 1024 * 1024;

export async function readClaudeBrief(
  path: string,
  binding: string,
  signal: AbortSignal,
): Promise<BriefHistory> {
  if (basename(path) !== `${binding}.jsonl`) return { users: [], truncated: true };
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { users: [], truncated: true };
    const start = Math.max(0, stat.size - MAX_TAIL);
    const data = Buffer.alloc(stat.size - start);
    let size = 0;
    while (size < data.length) {
      signal.throwIfAborted();
      const read = await file.read(data, size, data.length - size, start + size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    const lines = data.toString('utf8', 0, size).split('\n');
    let truncated = start > 0 || size !== data.length;
    if (start > 0) lines.shift();
    if (lines.pop()) truncated = true; // The watcher also waits for a complete line.
    const users: string[] = [];
    let final: string | undefined;
    const seen = new Set<string>();
    for (let index = lines.length - 1; index >= 0; index--) {
      signal.throwIfAborted();
      const line = lines[index]?.trim();
      if (!line) continue;
      try {
        const raw: unknown = JSON.parse(line);
        const provenance = raw as { agentId?: unknown; agent_id?: unknown } | null;
        if (provenance?.agentId != null || provenance?.agent_id != null) continue;
        const entry = queuedCommandEntry(raw) ?? (raw as TranscriptEntry);
        if (
          !entry ||
          (entry.type !== 'user' && entry.type !== 'assistant') ||
          entry.sessionId !== binding ||
          (entry.isMeta !== undefined && entry.isMeta !== false) ||
          (entry.isSidechain !== undefined && entry.isSidechain !== false) ||
          typeof entry.uuid !== 'string' ||
          seen.has(entry.uuid)
        )
          continue;
        seen.add(entry.uuid);
        if (entry.message.role !== entry.type) {
          truncated = true;
          continue;
        }
        const content = entry.message.content;
        const body =
          typeof content === 'string'
            ? content
            : content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join('\n');
        if (!body.trim()) continue;
        if (entry.type === 'user' && users.length < 3 && !isWrappedNonHumanText(body))
          users.push(body);
        if (
          entry.type === 'assistant' &&
          final === undefined &&
          entry.message.stop_reason === 'end_turn'
        )
          final = body;
        if (users.length === 3 && final !== undefined) break;
      } catch {
        truncated = true;
      }
    }
    return { users: users.reverse(), ...(final !== undefined && { final }), truncated };
  } finally {
    await file.close();
  }
}
