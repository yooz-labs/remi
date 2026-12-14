/**
 * Normalize human prompt `queued_command` transcript attachments (#1838).
 *
 * Real Claude Code transcripts record an absorbed mid-turn human message as an
 * `attachment` entry with `attachment.type === "queued_command"`,
 * `commandMode === "prompt"`, and `origin.kind === "human"` (not as a normal
 * `user` entry). Non-human queued commands (`peer`, `task-notification`,
 * `coordinator`) and subagent/sidechain entries must never surface as human
 * messages.
 */

import type { ContentBlock, UserEntry } from './types.ts';

/**
 * Convert a raw parsed transcript JSON line into a `UserEntry` when it is a
 * main-agent human prompt `queued_command` attachment; returns `undefined`
 * otherwise.
 */
export function queuedCommandEntry(value: unknown): UserEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as {
    type?: unknown;
    uuid?: unknown;
    timestamp?: unknown;
    attachment?: unknown;
    isSidechain?: boolean;
    isMeta?: boolean;
    agentId?: unknown;
    agent_id?: unknown;
    [key: string]: unknown;
  };
  if (
    raw.type !== 'attachment' ||
    typeof raw.uuid !== 'string' ||
    raw.uuid.length === 0 ||
    raw.isSidechain === true ||
    raw.isMeta === true ||
    (raw.agentId !== undefined && raw.agentId !== null) ||
    (raw.agent_id !== undefined && raw.agent_id !== null) ||
    !raw.attachment ||
    typeof raw.attachment !== 'object' ||
    Array.isArray(raw.attachment)
  ) {
    return undefined;
  }

  const attachment = raw.attachment as {
    type?: unknown;
    commandMode?: unknown;
    prompt?: unknown;
    origin?: unknown;
    timestamp?: unknown;
  };
  const origin = attachment.origin as { kind?: unknown } | undefined;
  if (
    attachment.type !== 'queued_command' ||
    attachment.commandMode !== 'prompt' ||
    origin?.kind !== 'human'
  ) {
    return undefined;
  }

  let content: string | readonly ContentBlock[];
  if (typeof attachment.prompt === 'string') {
    if (attachment.prompt.length === 0) return undefined;
    content = attachment.prompt;
  } else if (Array.isArray(attachment.prompt)) {
    const blocks = attachment.prompt.filter(
      (block): block is ContentBlock =>
        typeof block === 'object' &&
        block !== null &&
        !Array.isArray(block) &&
        typeof (block as { type?: unknown }).type === 'string' &&
        ((block as { type: string }).type !== 'text' ||
          typeof (block as { text?: unknown }).text === 'string'),
    );
    if (blocks.length === 0) return undefined;
    content = blocks;
  } else {
    return undefined;
  }

  return {
    ...raw,
    type: 'user',
    message: { role: 'user', content },
    timestamp: raw.timestamp ?? attachment.timestamp,
    queuedCommandTimestamp: attachment.timestamp,
  } as UserEntry;
}
