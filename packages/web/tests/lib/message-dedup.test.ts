import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import {
  type IncomingMessage,
  deduplicateMessage,
  replaceTranscriptMessage,
} from '../../src/lib/message-dedup';
import type { UIMessage } from '../../src/types';

function makeUIMessage(overrides: Partial<UIMessage> = {}): UIMessage {
  return {
    id: 'msg-1' as UIMessage['id'],
    sessionId: 'session-1' as UIMessage['sessionId'],
    sender: 'agent',
    content: 'Hello world',
    timestamp: '2024-01-01T00:00:00Z',
    state: 'delivered',
    isEditing: false,
    source: 'pty',
    ...overrides,
  };
}

describe('deduplicateMessage', () => {
  // --- Transcript arriving ---

  test('transcript arriving with no existing messages returns add', () => {
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage([], incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('transcript arriving replaces PTY duplicate (no entryUuid, same content)', () => {
    const existing = [makeUIMessage({ entryUuid: undefined, source: 'pty' })];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'replace', replaceIndex: 0, preserveId: 'msg-1' });
  });

  test('transcript arriving replaces optimistic duplicate and preserves its id', () => {
    const existing = [
      makeUIMessage({
        id: 'optimistic-abc' as UIMessage['id'],
        sender: 'user',
        source: 'optimistic',
        entryUuid: undefined,
      }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'user',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'replace', replaceIndex: 0, preserveId: 'optimistic-abc' });
  });

  test('transcript arriving does not replace message with different content', () => {
    const existing = [
      makeUIMessage({ content: 'Different content', entryUuid: undefined, source: 'pty' }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('transcript arriving does not replace message with different sessionId', () => {
    const existing = [
      makeUIMessage({
        sessionId: 'session-2' as UIMessage['sessionId'],
        entryUuid: undefined,
        source: 'pty',
      }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('transcript arriving does not replace message that already has entryUuid', () => {
    const existing = [makeUIMessage({ entryUuid: 'existing-entry', source: 'transcript' })];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-2',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('transcript replaces correct index among multiple messages', () => {
    const existing = [
      makeUIMessage({ id: 'msg-0' as UIMessage['id'], content: 'First', source: 'pty' }),
      makeUIMessage({
        id: 'msg-1' as UIMessage['id'],
        content: 'Hello world',
        entryUuid: undefined,
        source: 'pty',
      }),
      makeUIMessage({ id: 'msg-2' as UIMessage['id'], content: 'Third', source: 'pty' }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'replace', replaceIndex: 1, preserveId: 'msg-1' });
  });

  test('sender mismatch prevents dedup', () => {
    const existing = [makeUIMessage({ sender: 'user', entryUuid: undefined, source: 'pty' })];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      entryUuid: 'entry-1',
      source: 'transcript',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  // --- PTY arriving ---

  test('PTY arriving skips when transcript duplicate exists', () => {
    const existing = [makeUIMessage({ entryUuid: 'entry-1', source: 'transcript' })];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      source: 'pty',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'skip' });
  });

  test('PTY arriving adds when no transcript duplicate exists', () => {
    const existing = [
      makeUIMessage({ content: 'Other message', entryUuid: 'entry-1', source: 'transcript' }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      source: 'pty',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('PTY arriving adds when existing messages have no entryUuid', () => {
    const existing = [makeUIMessage({ entryUuid: undefined, source: 'pty' })];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'agent',
      content: 'Hello world',
      source: 'pty',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  test('PTY arriving skips when optimistic duplicate exists', () => {
    const existing = [
      makeUIMessage({
        id: 'opt-1' as UIMessage['id'],
        sender: 'user',
        source: 'optimistic',
        entryUuid: undefined,
      }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'user',
      content: 'Hello world',
      source: 'pty',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'skip' });
  });

  test('PTY arriving adds when optimistic message has different content', () => {
    const existing = [
      makeUIMessage({ sender: 'user', source: 'optimistic', content: 'Different text' }),
    ];
    const incoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'user',
      content: 'Hello world',
      source: 'pty',
    };
    const result = deduplicateMessage(existing, incoming);
    expect(result).toEqual({ action: 'add' });
  });

  // --- Full three-way lifecycle ---

  test('three-way lifecycle: optimistic -> PTY skip -> transcript replace preserves id', () => {
    // Step 1: optimistic message is already in the list
    const optimisticMsg = makeUIMessage({
      id: 'opt-xyz' as UIMessage['id'],
      sender: 'user',
      source: 'optimistic',
      entryUuid: undefined,
    });
    const messages = [optimisticMsg];

    // Step 2: PTY echo arrives and should be skipped
    const ptyIncoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'user',
      content: 'Hello world',
      source: 'pty',
    };
    const ptyResult = deduplicateMessage(messages, ptyIncoming);
    expect(ptyResult).toEqual({ action: 'skip' });

    // Step 3: transcript arrives and should replace the optimistic message,
    // preserving its id for stable React keys
    const transcriptIncoming: IncomingMessage = {
      sessionId: 'session-1',
      sender: 'user',
      content: 'Hello world',
      entryUuid: 'entry-abc',
      source: 'transcript',
    };
    const transcriptResult = deduplicateMessage(messages, transcriptIncoming);
    expect(transcriptResult).toEqual({
      action: 'replace',
      replaceIndex: 0,
      preserveId: 'opt-xyz',
    });
  });
});

describe('an entry that more than one sent message can be', () => {
  const sent = (id: string, outcome: 'accepted' | 'uncertain' | 'queued' | 'pending') =>
    makeUIMessage({
      id: id as UIMessage['id'],
      sender: 'user',
      source: 'optimistic',
      chatSubmission: { outcome, label: '' },
    });
  const entry: IncomingMessage = {
    sessionId: 'session-1',
    sender: 'user',
    content: 'Hello world',
    entryUuid: 'entry-1',
    source: 'transcript',
  };
  const doubtOf = (...rows: UIMessage[]) => {
    const result = deduplicateMessage(rows, entry);
    if (result.action !== 'replace') throw new Error('Nothing was replaced');
    expect(result.replaceIndex).toBe(0);
    return result.inDoubt && [...result.inDoubt];
  };

  test('is in doubt when the outcome of one is open, in either order', () => {
    expect(doubtOf(sent('a', 'uncertain'), sent('b', 'accepted'))).toEqual([0, 1]);
    expect(doubtOf(sent('a', 'accepted'), sent('b', 'uncertain'))).toEqual([0, 1]);
    // The host sends a queued one later, and can take another before it.
    expect(doubtOf(sent('a', 'queued'), sent('b', 'accepted'))).toEqual([0, 1]);
  });

  test('follows the order of sending when all of them were taken', () => {
    expect(doubtOf(sent('a', 'accepted'), sent('b', 'accepted'))).toBeUndefined();
    expect(doubtOf(sent('a', 'accepted'), sent('b', 'pending'))).toBeUndefined();
    expect(doubtOf(sent('a', 'uncertain'))).toBeUndefined();
  });

  test('stays in doubt for the rows that are left', () => {
    expect(doubtOf({ ...sent('b', 'accepted'), entryInDoubt: true })).toEqual([0]);
  });
});

describe('a transcript entry that replaces a message with images', () => {
  const sent = makeUIMessage({
    sender: 'user',
    source: 'optimistic',
    content: 'Compare these',
    imageCount: 2,
    chatSubmission: { outcome: 'accepted', label: 'Typed into Claude' },
  });
  const entry = makeUIMessage({
    id: 'entry' as UIMessage['id'],
    sender: 'user',
    source: 'transcript',
    entryUuid: 'entry-1',
    content: 'Compare these',
  });
  const shown = (message: UIMessage) => renderToStaticMarkup(createElement(MessageBubble, { message }));

  test('keeps the count and its label', () => {
    const replaced = replaceTranscriptMessage(sent, entry);
    expect(replaced).toMatchObject({ id: sent.id, entryUuid: 'entry-1', imageCount: 2 });
    expect(shown(replaced)).toContain('2 images');
  });

  test('keeps the label when the entry is a list', () => {
    const bullets = [
      { bulletId: 1, type: 'dash', content: 'one', startLine: 0, endLine: 0 } as const,
    ];
    expect(shown(replaceTranscriptMessage(sent, { ...entry, bullets }))).toContain('2 images');
  });

  test('takes the count of an entry that has its own', () => {
    expect(replaceTranscriptMessage(sent, { ...entry, imageCount: 1 }).imageCount).toBe(1);
  });

  test('adds none to a message without images', () => {
    const { imageCount: _none, ...plain } = sent;
    expect('imageCount' in replaceTranscriptMessage(plain, entry)).toBe(false);
  });
});

describe('a refused message that is only on its row', () => {
  const row = (artifactIds: readonly string[]) =>
    makeUIMessage({
      sender: 'user',
      source: 'optimistic',
      state: 'failed',
      chatSubmission: { outcome: 'refused', label: 'Not sent.' },
      unsent: {
        text: 'Hello world',
        reply: null,
        images: { artifactIds, giveBack: () => {} },
        imagesGone: false,
      },
    });
  const BUTTON = 'Put back in the message box';
  const shown = (artifactIds: readonly string[], takesImages: boolean, empty = true) =>
    renderToStaticMarkup(
      createElement(MessageBubble, {
        message: row(artifactIds),
        takesImages,
        onPutBackMessage: empty ? () => {} : undefined,
      }),
    );

  test('offers the way back, unless the connection cannot send its images', () => {
    expect(shown(['a'], true)).toContain(BUTTON);
    expect(shown([], false)).toContain(BUTTON);
    for (const empty of [true, false]) {
      const html = shown(['a'], false, empty);
      expect(html).not.toContain(BUTTON);
      expect(html).toContain('This connection cannot send its images, so the message stays here.');
      expect(html).not.toContain('Empty the message box');
    }
    expect(shown(['a'], true, false)).toContain('Empty the message box to put this message back.');
  });
});
