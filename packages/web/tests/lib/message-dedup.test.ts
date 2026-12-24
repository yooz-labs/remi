import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import {
  type IncomingMessage,
  deduplicateMessage,
  replaceTranscriptMessage,
} from '../../src/lib/message-dedup';
import { mergeResyncSurvivors } from '../../src/lib/message-resync';
import { applyTranscriptContent } from '../../src/lib/transcript-messages';
import type { ConnectionId, UIMessage } from '../../src/types';
import type { TranscriptContentMessage } from '@remi/shared';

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

describe('a history entry and messages with images and its text', () => {
  type Outcome = 'pending' | 'queued' | 'uncertain' | 'accepted' | 'refused';
  type Step =
    | readonly ['send', id: string, images?: number]
    | readonly [Outcome, id: string]
    | readonly ['entry', id: string, writtenAt?: string]
    | readonly ['agent entry', id: string]
    | readonly ['put back', id: string]
    | readonly ['reload'];
  const NOW = '2026-12-24T09:41:00.000Z';

  /** What the list shows at the end: `row` is a sent message, and `row=entry` one that its entry took. */
  function after(...steps: Step[]): string[] {
    let rows: UIMessage[] = [];
    const change = (id: string, to: (row: UIMessage) => UIMessage[]) => {
      rows = rows.flatMap((row) => (row.id === id ? to(row) : [row]));
    };
    for (const step of steps)
      switch (step[0]) {
        case 'send':
          rows.push(
            makeUIMessage({
              id: step[1] as UIMessage['id'],
              sender: 'user',
              source: 'optimistic',
              content: 'look',
              timestamp: NOW,
              imageCount: step[2] ?? 1,
              chatSubmission: { outcome: 'pending', label: '' },
            }),
          );
          break;
        case 'entry':
        case 'agent entry':
          rows = applyTranscriptContent(
            rows,
            {
              sessionId: 'session-1',
              entryUuid: step[1],
              role: 'user',
              content: 'look',
              timestamp: NOW,
              isUpdate: false,
              ...(step[0] === 'agent entry' && { sender: 'agent' }),
              message: {
                id: `of ${step[1]}`,
                content: 'look',
                createdAt: step[2] ?? NOW,
                isEditing: false,
                bullets: [],
              },
            } as unknown as TranscriptContentMessage,
            'host' as ConnectionId,
          );
          break;
        case 'put back':
          change(step[1], () => []);
          break;
        case 'reload':
          rows = [];
          break;
        default: {
          const [outcome, id] = step;
          change(id, (row) => [{ ...row, chatSubmission: { outcome, label: '' } }]);
        }
      }
    return rows.map(({ id, entryUuid, imageCount }) => {
      // An entry of its own has nothing of a message.
      if (entryUuid && id === `of ${entryUuid}`) expect(imageCount).toBeUndefined();
      return !entryUuid ? id : id === `of ${entryUuid}` ? entryUuid : `${id}=${entryUuid}`;
    });
  }

  const TABLE: ReadonlyArray<readonly [string, readonly Step[], readonly string[]]> = [
    ['the only accepted message', [['send', 'a'], ['accepted', 'a'], ['entry', '1']], ['a=1']],
    ['an entry before the result', [['send', 'a'], ['entry', '1'], ['accepted', 'a']], ['a', '1']],
    ['an entry while it is queued', [['send', 'a'], ['queued', 'a'], ['entry', '1']], ['a', '1']],
    ['an entry after an unknown outcome', [['send', 'a'], ['uncertain', 'a'], ['entry', '1']], ['a', '1']],
    [
      'a terminal entry first, and then its own',
      [['send', 'a'], ['queued', 'a'], ['entry', '1'], ['accepted', 'a'], ['entry', '2']],
      ['a', '1', '2'],
    ],
    [
      'an entry of the delegating agent first',
      [['send', 'a'], ['accepted', 'a'], ['agent entry', '1'], ['entry', '2']],
      ['a', '1', '2'],
    ],
    [
      'two accepted messages, whichever entry comes first',
      [['send', 'a'], ['accepted', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1'], ['entry', '2']],
      ['a', 'b', '1', '2'],
    ],
    [
      'one with an unknown outcome and one accepted',
      [['send', 'a'], ['uncertain', 'a'], ['send', 'b', 2], ['accepted', 'b'], ['entry', '1']],
      ['a', 'b', '1'],
    ],
    [
      'one after the other, each with its entry',
      [['send', 'a'], ['accepted', 'a'], ['entry', '1'], ['send', 'b'], ['accepted', 'b'], ['entry', '2']],
      ['a=1', 'b=2'],
    ],
    [
      'a message without an image beside it',
      [['send', 'a'], ['accepted', 'a'], ['send', 'b', 0], ['accepted', 'b'], ['entry', '1']],
      ['a', 'b', '1'],
    ],
    [
      'a refused one that went back and was sent again',
      [['send', 'a'], ['refused', 'a'], ['put back', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1']],
      ['b=1'],
    ],
    [
      'a refused one that is still on its row',
      [['send', 'a'], ['refused', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1']],
      ['a', 'b', '1'],
    ],
    [
      'a refusal after the entry of another one',
      [['send', 'a'], ['queued', 'a'], ['entry', '1'], ['refused', 'a'], ['put back', 'a']],
      ['1'],
    ],
    ['a reload', [['send', 'a'], ['accepted', 'a'], ['reload'], ['entry', '1']], ['1']],
    [
      'an old entry that is loaded late',
      [['send', 'a'], ['accepted', 'a'], ['entry', '1', '2026-12-24T09:30:00.000Z']],
      ['a', '1'],
    ],
  ];
  for (const [name, steps, expected] of TABLE)
    test(name, () => expect(after(...steps)).toEqual([...expected]));

  test('an entry that came while the row was put aside counts too', () => {
    const row = makeUIMessage({ sender: 'user', imageCount: 1, state: 'sending' });
    const entry = makeUIMessage({
      id: 'e' as UIMessage['id'],
      sender: 'user',
      source: 'transcript',
      entryUuid: 'entry-1',
      timestamp: '2023-01-01T00:00:00Z',
    });
    const [, back] = mergeResyncSurvivors([entry], [row]);
    expect(back).toMatchObject({ id: row.id, entryInDoubt: true });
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
