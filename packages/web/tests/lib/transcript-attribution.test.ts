/**
 * Agent attribution of transcript rows (M2), through the real `applyTranscriptContent` and
 * `updateSessionActivity` App.tsx runs for `transcript_content`, fed the golden
 * `transcript_content_agent` fixture. The message list and the tile preview read one attribution;
 * identity is the entryUuid, never the text.
 */

import { describe, expect, test } from 'bun:test';
import { type TranscriptContentMessage, isValidMessage } from '@remi/shared';
import goldenAgentRow from '../../../shared/tests/fixtures/protocol/transcript_content_agent.json';
import {
  applyTranscriptContent,
  attributionText,
  transcriptAttribution,
  updateSessionActivity,
} from '../../src/lib/transcript-messages';
import type { ConnectionId, UIMessage, UISession } from '../../src/types';

const CONN = 'host:19924' as ConnectionId;
const SID = 'fixture-session-id' as UISession['id'];

const agentRow = (): TranscriptContentMessage => {
  expect(isValidMessage(goldenAgentRow)).toBe(true);
  // The lead's contract: the nested message stays a user message; `sender` names the submitter.
  const fixture = goldenAgentRow as unknown as TranscriptContentMessage;
  return {
    ...fixture,
    message: { ...fixture.message, sender: 'user', content: 'Run the failing test again', tool: undefined },
  };
};

/** The same row with `sender` absent: an older daemon or historical provenance. */
const legacyRow = (entryUuid: string): TranscriptContentMessage => {
  const { sender: _absent, ...rest } = agentRow();
  return { ...rest, entryUuid };
};

const optimistic = (content: string): UIMessage => ({
  id: 'optimistic-1' as UIMessage['id'],
  sessionId: SID,
  connectionId: CONN,
  sender: 'user',
  content,
  timestamp: '2026-12-15T00:00:00.000Z',
  state: 'sent',
  isEditing: false,
  source: 'optimistic',
});

describe('transcriptAttribution', () => {
  test("an agent row is 'agent' once accepted, 'agent_submitted' while only typed", () => {
    const row = agentRow();
    expect(transcriptAttribution(row)).toBe('agent');
    expect(transcriptAttribution({ ...row, message: { ...row.message, state: 'sent' } })).toBe(
      'agent_submitted',
    );
    expect(attributionText('agent')).toEqual({
      label: 'agent',
      description: 'Sent by the delegating agent',
    });
    expect(attributionText('agent_submitted')).toEqual({
      label: 'agent · submitted',
      description: 'Submitted by the delegating agent; not yet confirmed',
    });
  });

  test('no attribution for an absent sender, a human sender, or an assistant row', () => {
    const row = agentRow();
    expect(transcriptAttribution(legacyRow('x'))).toBeUndefined();
    expect(transcriptAttribution({ ...row, sender: 'human' })).toBeUndefined();
    expect(transcriptAttribution({ ...row, role: 'assistant' })).toBeUndefined();
  });
});

describe('applyTranscriptContent', () => {
  test('the golden agent row is added with its attribution', () => {
    const [message] = applyTranscriptContent([], agentRow(), CONN);
    expect(message).toMatchObject({
      sender: 'user',
      content: 'Run the failing test again',
      entryUuid: 'remi-agent-fixture-entry',
      attribution: 'agent',
    });
  });

  test('a row without sender renders as before, with no attribution', () => {
    const [message] = applyTranscriptContent([], legacyRow('claude-entry-1'), CONN);
    expect(message?.attribution).toBeUndefined();
    expect('attribution' in (message ?? {})).toBe(false);
  });

  test('identical text from the parent and from a person stays two entries', () => {
    const text = 'Run the failing test again';
    // The person typed the same text on the worker; it is still optimistic.
    let messages = [optimistic(text)];
    messages = applyTranscriptContent(messages, agentRow(), CONN);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.source).toBe('optimistic');
    expect(messages[1]?.attribution).toBe('agent');
    // The person's own transcript row then replaces only their optimistic bubble.
    messages = applyTranscriptContent(
      messages,
      { ...legacyRow('claude-human-entry'), sender: 'human' },
      CONN,
    );
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => [m.entryUuid, m.attribution])).toEqual([
      ['claude-human-entry', undefined],
      ['remi-agent-fixture-entry', 'agent'],
    ]);
  });

  test('a replayed agent row (live, then transcript load) is one entry, by entryUuid', () => {
    const once = applyTranscriptContent([], agentRow(), CONN);
    const twice = applyTranscriptContent(once, agentRow(), CONN);
    expect(twice).toBe(once);
    expect(twice).toHaveLength(1);
  });

  test('an update keeps the row and refreshes its attribution', () => {
    const typed = agentRow();
    const first = applyTranscriptContent(
      [],
      { ...typed, message: { ...typed.message, state: 'sent' } },
      CONN,
    );
    expect(first[0]?.attribution).toBe('agent_submitted');
    const updated = applyTranscriptContent(first, { ...typed, isUpdate: true }, CONN);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.attribution).toBe('agent');
  });
});

describe('the tile preview shares the attribution', () => {
  const session: UISession = {
    id: SID,
    name: 'host:project/main',
    connectionId: CONN,
    createdAt: '2026-12-15T00:00:00.000Z',
    lastActiveAt: '2026-12-15T00:00:00.000Z',
    status: 'idle',
    connectionStatus: 'connected',
    unreadCount: 0,
  };

  test('an agent row labels the preview; a later human row clears it', () => {
    const row = agentRow();
    let sessions = updateSessionActivity(
      [session],
      SID,
      null,
      row.message.content,
      transcriptAttribution(row),
    );
    expect(sessions[0]?.preview).toBe('Run the failing test again');
    expect(sessions[0]?.previewAttribution).toBe('agent');
    const human = legacyRow('h');
    sessions = updateSessionActivity(sessions, SID, null, 'hello', transcriptAttribution(human));
    expect(sessions[0]?.previewAttribution).toBeUndefined();
    expect('previewAttribution' in (sessions[0] ?? {})).toBe(false);
  });

  test('an empty preview keeps the previous text and its label', () => {
    const labeled = { ...session, preview: 'x', previewAttribution: 'agent' as const };
    const [after] = updateSessionActivity([labeled], SID, null, '', undefined);
    expect(after?.preview).toBe('x');
    expect(after?.previewAttribution).toBe('agent');
  });
});
