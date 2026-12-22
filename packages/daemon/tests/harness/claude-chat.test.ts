import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { TranscriptContentMessage } from '@remi/shared';
import { createClaudeTranscriptChat } from '../../src/harness/claude-chat.ts';

const ID = '44444444-4444-4444-8444-444444444444';
const filePath = join(import.meta.dir, '../fixtures/transcript/queued-command-excerpt.jsonl');

test('Claude transcript chat replays the JSONL in file order and reports the emitted count', async () => {
  const chat = createClaudeTranscriptChat(ID, filePath);
  const messages: TranscriptContentMessage[] = [];
  const count = await chat.readHistory((message) => messages.push(message));
  expect(count).toBe(messages.length);
  expect(messages.map((message) => message.entryUuid)).toEqual([
    'u-initial-1',
    'a-work-1',
    'att-human-1',
    'att-human-blocks-1',
    'a-done-1',
  ]);
  expect(messages.every((message) => message.sessionId === ID)).toBe(true);
});

test('Claude transcript chat stops at the first refused emit and propagates RequesterGone', async () => {
  class RequesterGone extends Error {}
  const gone = new RequesterGone();
  const chat = createClaudeTranscriptChat(ID, filePath);
  const emitted: string[] = [];
  const interrupted = chat.readHistory((message) => {
    emitted.push(message.entryUuid);
    throw gone;
  });
  await expect(interrupted).rejects.toBe(gone);
  expect(emitted).toEqual(['u-initial-1']);
  expect(await chat.readHistory(() => {})).toBe(5);
});
