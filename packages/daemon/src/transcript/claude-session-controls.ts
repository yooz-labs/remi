import { type SessionControls, choiceRecord } from '@remi/shared';
import { isModelArg } from '../harness/model-args.ts';
import type { AssistantEntry } from './types.ts';

export function claudeAnswerControls(
  entry: AssistantEntry,
  boundId: string,
): SessionControls | undefined {
  const raw = choiceRecord(entry);
  const message = choiceRecord(entry.message);
  const model = message?.['model'];
  if (
    entry.sessionId !== boundId ||
    (entry.isSidechain !== undefined && entry.isSidechain !== false) ||
    entry.isMeta ||
    (raw?.['agentId'] !== undefined && raw?.['agentId'] !== null) ||
    (raw?.['agent_id'] !== undefined && raw?.['agent_id'] !== null) ||
    raw?.['isSynthetic'] === true ||
    raw?.['isApiErrorMessage'] === true ||
    model === '<synthetic>' ||
    !isModelArg(model) ||
    message?.['role'] !== 'assistant' ||
    !Array.isArray(message['content']) ||
    message['content'].length === 0 ||
    !message['content'].every((block) => typeof choiceRecord(block)?.['type'] === 'string')
  )
    return undefined;

  const turnEffort = raw?.['perTurnEffort'];
  const entryEffort = raw?.['effort'];
  const effort = isModelArg(turnEffort)
    ? turnEffort
    : isModelArg(entryEffort)
      ? entryEffort
      : undefined;
  return { model: { id: model }, ...(effort !== undefined && { effort }) };
}
