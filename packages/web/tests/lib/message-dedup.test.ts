import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import {
  type IncomingMessage,
  deduplicateMessage,
  newestEntryTime,
  replaceTranscriptMessage,
} from '../../src/lib/message-dedup';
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
  type Outcome = 'pending' | 'queued' | 'uncertain' | 'accepted';
  type Step =
    | readonly ['send', id: string, images?: number]
    | readonly [Outcome, id: string]
    /** Written so many minutes after 09:00 on the host's clock. */
    | readonly ['entry', id: string, minute: number, text?: string]
    | readonly ['refused', id: string]
    | readonly ['reload'];
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 9, minute)).toISOString();

  /**
   * What the list shows at the end. `a+1` is message a with its picture, `a` without, and `=1` says
   * that entry 1 took its place. An entry alone is `#1`. The phone's clock is `phone` minutes wrong.
   */
  function after(steps: readonly Step[], phone: number): string[] {
    let rows: UIMessage[] = [];
    let minute = 0;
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
              timestamp: at(minute + phone),
              sentAfter: newestEntryTime(rows, 'session-1'),
              imageCount: step[2] ?? 1,
              chatSubmission: { outcome: 'pending', label: '' },
            }),
          );
          break;
        case 'entry':
          minute = Math.max(minute, step[2]);
          rows = applyTranscriptContent(
            rows,
            {
              sessionId: 'session-1',
              entryUuid: step[1],
              role: 'user',
              content: step[3] ?? 'look',
              timestamp: at(step[2]),
              isUpdate: false,
              message: {
                id: `#${step[1]}`,
                content: step[3] ?? 'look',
                createdAt: at(step[2]),
                isEditing: false,
                bullets: [],
              },
            } as unknown as TranscriptContentMessage,
            'host' as ConnectionId,
          );
          break;
        case 'refused':
          // Only what waits goes back into the box. The entry of a row is covered with the app.
          change(step[1], (row) => (row.entryUuid ? [row] : []));
          break;
        case 'reload':
          rows = [];
          break;
        default: {
          const [outcome, id] = step;
          change(id, (row) => [{ ...row, chatSubmission: { outcome, label: '' } }]);
        }
      }
    return rows.map(({ id, entryUuid, imageCount }) =>
      id.startsWith('#')
        ? id
        : `${id}${imageCount ? `+${imageCount}` : ''}${entryUuid ? `=${entryUuid}` : ''}`,
    );
  }

  type Row = readonly [string, readonly Step[], readonly string[]];
  const OUTCOMES: readonly Outcome[] = ['pending', 'queued', 'uncertain', 'accepted'];
  const TABLE: readonly Row[] = [
    ...OUTCOMES.flatMap((outcome): Row[] => [
      [`one message, ${outcome} before its entry`, [['send', 'a'], [outcome, 'a'], ['entry', '1', 1]], ['a+1=1']],
      [`one message, ${outcome} after its entry`, [['send', 'a'], ['entry', '1', 1], [outcome, 'a']], ['a+1=1']],
    ]),
    [
      'two messages, in order',
      [['send', 'a'], ['accepted', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1', 1], ['entry', '2', 2]],
      ['a=1', 'b=2'],
    ],
    [
      'two messages, the other way round',
      [['send', 'a'], ['queued', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '2', 2], ['entry', '1', 1]],
      ['a=2', 'b=1'],
    ],
    [
      'two messages, and the entry of one of them',
      [['send', 'a'], ['uncertain', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1', 1]],
      ['a=1', 'b+1'],
    ],
    [
      'two messages, one without an image',
      [['send', 'a'], ['send', 'b', 0], ['entry', '1', 1], ['entry', '2', 2]],
      ['a=1', 'b=2'],
    ],
    [
      'the next message after two in doubt',
      [['send', 'a'], ['send', 'b'], ['entry', '1', 1], ['entry', '2', 2], ['send', 'c'], ['entry', '3', 3]],
      ['a=1', 'b=2', 'c+1=3'],
    ],
    [
      'a terminal entry, and then its own',
      [['send', 'a'], ['queued', 'a'], ['entry', '1', 1], ['accepted', 'a'], ['entry', '2', 2]],
      ['a+1=1', '#2'],
    ],
    [
      'one after the other, each with its entry',
      [['send', 'a'], ['entry', '1', 1], ['send', 'b', 2], ['entry', '2', 2]],
      ['a+1=1', 'b+2=2'],
    ],
    [
      'a retry after a refusal',
      [['send', 'a'], ['refused', 'a'], ['send', 'b'], ['accepted', 'b'], ['entry', '1', 1]],
      ['b+1=1'],
    ],
    [
      'old history that loads late',
      [['entry', '9', 9], ['send', 'a'], ['accepted', 'a'], ['entry', '3', 3], ['entry', '10', 10]],
      ['#9', 'a+1=10', '#3'],
    ],
    [
      'an entry of the same time as the newest is old',
      [['entry', '9', 9], ['send', 'a'], ['entry', '8', 9]],
      ['#9', 'a+1', '#8'],
    ],
    ['a reload', [['send', 'a'], ['accepted', 'a'], ['reload'], ['entry', '1', 1]], ['#1']],
    [
      'the names of the files, as Claude has them',
      [['send', 'a', 2], ['entry', '1', 1, 'look @"/tmp/a b/1.png"  @"/tmp/2.jpg"']],
      ['a+2=1'],
    ],
    [
      'the names of more files than it sent',
      [['send', 'a'], ['entry', '1', 1, 'look @"/tmp/1.png"  @"/tmp/2.jpg"']],
      ['a+1', '#1'],
    ],
    [
      'the names of files that somebody typed after the same words',
      [['send', 'a', 0], ['entry', '1', 1, 'look @"/tmp/1.png"']],
      ['a', '#1'],
    ],
  ];
  for (const phone of [0, 10, -10])
    for (const [name, steps, expected] of TABLE)
      test(`${name}, with a phone clock ${phone} minutes off`, () =>
        expect(after(steps, phone)).toEqual([...expected]));

  test('an entry shows the words of the message, and not the names of its files', () => {
    const row = makeUIMessage({ sender: 'user', content: 'look', imageCount: 1 });
    const entry = makeUIMessage({ sender: 'user', content: 'look @"/tmp/1.png"', entryUuid: 'e' });
    expect(replaceTranscriptMessage(row, entry)).toMatchObject({ content: 'look', imageCount: 1 });
    // Without words and without a picture, the names are all there is.
    const bare = { ...row, content: '' };
    const names = { ...entry, content: '@"/tmp/1.png"' };
    expect(replaceTranscriptMessage(bare, names).content).toBe('');
    expect(replaceTranscriptMessage(bare, names, true)).toMatchObject({ content: '@"/tmp/1.png"' });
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
