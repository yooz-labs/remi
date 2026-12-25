/**
 * Component and placement tests for chat history images (ADR 0054):
 * placement under afterEntryUuid and folded tool steps, equal texts staying apart,
 * sizes, 400 ms spinner delay, every refusal state, One line, older images, and dialog a11y.
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ChatMediaStrip,
  OlderImagesButton,
  SPINNER_DELAY_MS,
} from '../../src/components/chat/ChatMediaStrip';
import { ImageViewer } from '../../src/components/chat/MessageImages';
import { MessageList } from '../../src/components/chat/MessageList';
import {
  type GroupedChatItem,
  placeChatMedia,
} from '../../src/components/chat/chat-media-placement';
import type { ChatMediaView, SessionChatMedia } from '../../src/lib/chat-media-store';
import type { UIMessage } from '../../src/types';

function makeView(
  ref: string,
  more: Partial<Omit<ChatMediaView, 'item'>> & { item?: Partial<ChatMediaView['item']> } = {},
): ChatMediaView {
  const { item: itemMore, ...viewMore } = more;
  return {
    ref,
    phase: 'ready',
    url: `blob:${ref}`,
    width: 640,
    height: 400,
    mediaType: 'image/png',
    loadingSince: null,
    item: {
      ref,
      entryUuid: `entry-${ref}`,
      at: '2026-12-24T10:00:00.000Z',
      origin: 'tool',
      mediaType: 'image/png',
      byteLength: 42000,
      width: 640,
      height: 400,
      afterEntryUuid: 'step-1',
      ...itemMore,
    },
    ...viewMore,
  };
}

function makeMessage(id: string, more: Partial<UIMessage> = {}): UIMessage {
  return {
    id,
    sessionId: 'session-1',
    sender: 'agent',
    content: 'Hello',
    timestamp: '2026-12-24T10:00:00.000Z',
    state: 'delivered',
    isEditing: false,
    source: 'transcript',
    entryUuid: id,
    ...more,
  } as unknown as UIMessage;
}

describe('placeChatMedia', () => {
  test('places tool images under afterEntryUuid, including inside a folded tool group', () => {
    const grouped: GroupedChatItem[] = [
      { type: 'message', message: makeMessage('u1', { sender: 'user', content: 'check ui' }) },
      {
        type: 'tools',
        messages: [
          makeMessage('t1', { tool: 'Read', content: 'read a' }),
          makeMessage('t2', { tool: 'Bash', content: 'run tests' }),
        ],
      },
      { type: 'message', message: makeMessage('a1', { content: 'Done' }) },
    ];
    const session: SessionChatMedia = {
      sessionId: 'session-1',
      items: [
        makeView('img1', { item: { afterEntryUuid: 't1' } }),
        makeView('img2', { item: { afterEntryUuid: 't2' } }),
      ],
      hasMore: true,
      loadingMore: false,
      moreError: false,
    };
    const placed = placeChatMedia(grouped, session);
    expect(placed.afterGroup.get(1)?.length).toBe(1);
    expect(placed.afterGroup.get(1)?.[0]?.items.map((v) => v.ref)).toEqual(['img1', 'img2']);
    expect(placed.olderAnchor).toEqual({ where: 'afterGroup', index: 1 });
  });

  test('two equal user texts with different images stay strictly matched by entryUuid', () => {
    const grouped: GroupedChatItem[] = [
      { type: 'message', message: makeMessage('u1', { sender: 'user', content: 'same text', entryUuid: 'uuid-1' }) },
      { type: 'message', message: makeMessage('u2', { sender: 'user', content: 'same text', entryUuid: 'uuid-2' }) },
    ];
    const session: SessionChatMedia = {
      sessionId: 'session-1',
      items: [
        makeView('p1', { item: { origin: 'person', entryUuid: 'uuid-1' } }),
        makeView('p2', { item: { origin: 'person', entryUuid: 'uuid-2' } }),
      ],
      hasMore: false,
      loadingMore: false,
      moreError: false,
    };
    const placed = placeChatMedia(grouped, session);
    expect(placed.byUserEntryUuid.get('uuid-1')?.map((v) => v.ref)).toEqual(['p1']);
    expect(placed.byUserEntryUuid.get('uuid-2')?.map((v) => v.ref)).toEqual(['p2']);
  });
});

describe('ChatMediaStrip rendering and accessibility', () => {
  test('single image holds announced size while waiting, with no spinner before 400 ms', () => {
    const recent = makeView('r1', {
      phase: 'loading',
      url: null,
      width: 1280,
      height: 720,
      loadingSince: performance.now() + 60_000,
    });
    const htmlQuiet = renderToStaticMarkup(
      <ChatMediaStrip
        items={[recent]}
        mode="previews"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(htmlQuiet).toContain('width:199px;height:112px');
    expect(htmlQuiet).toContain('aria-label="Image"');
    expect(htmlQuiet).toContain('aria-busy="true"');
    expect(htmlQuiet).not.toContain('data-history-spinner');

    const slow = makeView('r2', {
      phase: 'loading',
      url: null,
      width: 1280,
      height: 720,
      loadingSince: performance.now() - SPINNER_DELAY_MS - 50,
    });
    const htmlSpinning = renderToStaticMarkup(
      <ChatMediaStrip
        items={[slow]}
        mode="previews"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(htmlSpinning).toContain('data-history-spinner');
  });

  test('nine images render in one 68px row ending in +N with screen reader label', () => {
    const nine = Array.from({ length: 9 }, (_, i) => makeView(`i${i}`));
    const html = renderToStaticMarkup(
      <ChatMediaStrip
        items={nine}
        mode="previews"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Images from agent"');
    expect(html).toContain('height:68px');
    expect(html).toContain('aria-label="Show 7 more images"');
    expect(html).toContain('+7');
  });

  test('every refusal state renders the exact copy and retry policy', () => {
    const renderOne = (phase: ChatMediaView['phase']) =>
      renderToStaticMarkup(
        <ChatMediaStrip
          items={[makeView('err', { phase, url: null })]}
          mode="previews"
          onVisible={() => {}}
          onLoad={() => {}}
        />,
      );

    const gone = renderOne('gone');
    expect(gone).toContain('This image is no longer in the history.');
    expect(gone).not.toContain('Try again');

    const unsupported = renderOne('unsupported');
    expect(unsupported).toContain('This kind of image cannot be shown here.');
    expect(unsupported).not.toContain('Try again');

    const tooLarge = renderOne('too_large');
    expect(tooLarge).toContain('This kind of image cannot be shown here.');
    expect(tooLarge).not.toContain('Try again');

    const failed = renderOne('failed');
    expect(failed).toContain('Could not load the image.');
    expect(failed).toContain('Try again');
  });

  test('One line renders count button and no img or blob URL', () => {
    const html = renderToStaticMarkup(
      <ChatMediaStrip
        items={[makeView('a'), makeView('b'), makeView('c')]}
        mode="line"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(html).toContain('>3 images</button>');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('blob:');
  });

  test('OlderImagesButton shows label and busy state', () => {
    const idle = renderToStaticMarkup(
      <OlderImagesButton loading={false} error={false} onLoadOlder={() => {}} />,
    );
    expect(idle).toContain('Show older images');
    const busy = renderToStaticMarkup(
      <OlderImagesButton loading error={false} onLoadOlder={() => {}} />,
    );
    expect(busy).toContain('Loading older images…');
    expect(busy).toContain('aria-busy="true"');
  });

  test('ImageViewer shows agent label prefix and refusal messages with retry only on failed', () => {
    const views = [
      { id: '1', phase: 'gone' as const, url: null, width: 100, height: 100 },
      { id: '2', phase: 'unsupported' as const, url: null, width: 100, height: 100 },
      { id: '3', phase: 'failed' as const, url: null, width: 100, height: 100 },
    ];
    const gone = renderToStaticMarkup(
      <ImageViewer images={views} total={3} start="1" labelPrefix="Image" returnTo={[]} onRetry={() => {}} onClose={() => {}} />,
    );
    expect(gone).toContain('aria-label="Image, 1 of 3"');
    expect(gone).toContain('This image is no longer in the history.');
    expect(gone).not.toContain('Try again');

    const unsup = renderToStaticMarkup(
      <ImageViewer images={views} total={3} start="2" labelPrefix="Image" returnTo={[]} onRetry={() => {}} onClose={() => {}} />,
    );
    expect(unsup).toContain('This kind of image cannot be shown here.');
    expect(unsup).not.toContain('Try again');

    const failed = renderToStaticMarkup(
      <ImageViewer images={views} total={3} start="3" labelPrefix="Image" returnTo={[]} onRetry={() => {}} onClose={() => {}} />,
    );
    expect(failed).toContain('Could not load the image.');
    expect(failed).toContain('Try again');
  });

  test('MessageList renders user own images by entryUuid and agent images under their step', () => {
    const messages: UIMessage[] = [
      makeMessage('m1', { sender: 'user', content: 'same', entryUuid: 'u-1' }),
      makeMessage('m2', { sender: 'user', content: 'same', entryUuid: 'u-2' }),
      makeMessage('t1', { tool: 'Read', content: 'read file', entryUuid: 'step-1' }),
      makeMessage('a1', { content: 'Look at that', entryUuid: 'agent-1' }),
    ];
    const session: SessionChatMedia = {
      sessionId: 'session-1',
      items: [
        makeView('own-1', { item: { origin: 'person', entryUuid: 'u-1' } }),
        makeView('own-2', { item: { origin: 'person', entryUuid: 'u-2' } }),
        makeView('tool-1', { item: { origin: 'tool', entryUuid: 'tr-1', afterEntryUuid: 'step-1' } }),
      ],
      hasMore: true,
      loadingMore: false,
      moreError: false,
    };
    const html = renderToStaticMarkup(
      <MessageList
        messages={messages}
        agentStatus="idle"
        viewMode="chat"
        chatMedia={{
          view: 'previews',
          session,
          onVisible: () => {},
          onLoad: () => {},
          onLoadOlder: () => {},
        }}
      />,
    );
    expect(html).toContain('Show older images');
    expect(html).toContain('src="blob:own-1"');
    expect(html).toContain('src="blob:own-2"');
    expect(html).toContain('src="blob:tool-1"');
    // own-1 appears before own-2, and tool-1 appears after tool summary and before "Look at that"
    expect(html.indexOf('src="blob:own-1"')).toBeLessThan(html.indexOf('src="blob:own-2"'));
    expect(html.indexOf('1 tool call: Read')).toBeLessThan(html.indexOf('src="blob:tool-1"'));
    expect(html.indexOf('src="blob:tool-1"')).toBeLessThan(html.indexOf('Look at that'));
  });
});
