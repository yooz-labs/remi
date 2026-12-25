/**
 * Component and placement tests for chat history images (ADR 0054):
 * placement under afterEntryUuid and folded tool steps, equal texts staying apart,
 * sizes, 400 ms spinner delay, every refusal state, One line, older images, and dialog a11y.
 */
import { describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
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
import { tileWidth, tilesThatFit } from '../../src/components/chat/message-images-layout';
import { ChatMediaStore, type ChatMediaView, type SessionChatMedia } from '../../src/lib/chat-media-store';
import type { ConnectionId, UIMessage } from '../../src/types';
import { installImagePlatform, taggedPng } from '../helpers/image-platform';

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

/** Minimal DOM host so react-dom/client can mount real components inside bun test. */
function installMiniDom(): { readonly host: HTMLElement; readonly restore: () => void } {
  const before = new Map(
    ['window', 'document', 'Node', 'Element', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)],
    ),
  );
  class MiniNode extends EventTarget {
    readonly nodeType: number;
    nodeName: string;
    parentNode: MiniNode | null = null;
    readonly childNodes: MiniNode[] = [];
    ownerDocument: unknown = null;
    nodeValue: string | null = null;
    constructor(nodeType: number, nodeName: string) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get isConnected(): boolean {
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur === doc) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    appendChild(child: MiniNode): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(value: string) {
      this.childNodes.length = 0;
      if (value) this.appendChild(new MiniText(value));
    }
  }
  class MiniText extends MiniNode {
    constructor(text: string) {
      super(3, '#text');
      this.nodeValue = text;
      this.ownerDocument = doc;
    }
  }
  class MiniElement extends MiniNode {
    readonly tagName: string;
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    open = false;
    tabIndex = 0;
    clientWidth = 600;
    scrollHeight = 400;
    scrollTop = 0;
    clientHeight = 400;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
    }
    get className(): string {
      return this.attrs.get('class') ?? '';
    }
    set className(v: string) {
      this.attrs.set('class', v);
    }
    setAttribute(name: string, value: string): void {
      this.attrs.set(name, String(value));
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attrs.delete(name);
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    }
    showModal(): void {
      this.open = true;
    }
    close(): void {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    }
    focus(): void {
      doc.activeElement = this;
    }
    scrollIntoView(): void {}
    remove(): void {
      this.parentNode?.removeChild(this);
    }
    click(): void {
      const ev = new Event('click', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'target', { value: this, configurable: true });
      let cur: MiniNode | null = this;
      while (cur) {
        cur.dispatchEvent(ev);
        cur = cur.parentNode;
      }
    }
    closest(selector: string): MiniElement | null {
      const selectors = selector.split(',').map((s) => s.trim());
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && selectors.some((s) => matchesSimple(cur as MiniElement, s))) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (node: MiniNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (matchesSimple(child, selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  function matchesSimple(el: MiniElement, selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    const last = parts[parts.length - 1] ?? '';
    const matchSingle = (node: MiniElement, sel: string): boolean => {
      const attrMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && node.tagName !== tag.toUpperCase()) return false;
        if (!attr) return false;
        if (val !== undefined) return node.getAttribute(attr) === val;
        return node.hasAttribute(attr);
      }
      return node.tagName === sel.toUpperCase();
    };
    if (!matchSingle(el, last)) return false;
    if (parts.length === 1) return true;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      const ancestorSel = parts[i] ?? '';
      while (cur && (!(cur instanceof MiniElement) || !matchSingle(cur, ancestorSel))) {
        cur = cur.parentNode;
      }
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  const doc = Object.assign(new MiniNode(9, '#document'), {
    activeElement: null as MiniElement | null,
    visibilityState: 'visible',
    body: null as unknown as MiniElement,
    defaultView: null as unknown,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniText(text),
    querySelector: (sel: string) => doc.body.querySelector(sel),
  });
  doc.body = new MiniElement('body');
  doc.appendChild(doc.body);
  const win = Object.assign(new EventTarget(), {
    document: doc,
    event: undefined,
    HTMLIFrameElement: class {},
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
  });
  doc.defaultView = win;
  for (const [k, v] of Object.entries({
    window: win,
    document: doc,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const host = new MiniElement('div');
  doc.body.appendChild(host);
  return {
    host: host as unknown as HTMLElement,
    restore: () => {
      for (const [k, desc] of before) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

describe('ChatMediaStrip rendering and accessibility', () => {
  test('single image holds announced size while waiting, with no spinner before 400 ms', () => {
    const recent = makeView('r1', {
      phase: 'loading',
      url: null,
      width: 1280,
      height: 720,
      loadingSince: performance.now() + 60_000,
      item: { width: 1280, height: 720 },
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

  test('One line renders >= 44px bordered control with icon, count, and no img or blob URL', () => {
    const html = renderToStaticMarkup(
      <ChatMediaStrip
        items={[makeView('a'), makeView('b'), makeView('c')]}
        mode="line"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(html).toContain('<span>3 images</span></button>');
    expect(html).toContain('<svg');
    expect(html).toContain('min-h-11');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('blob:');
  });

  test('OlderImagesButton renders centered on a divider line and shows busy state', () => {
    const idle = renderToStaticMarkup(
      <OlderImagesButton loading={false} error={false} onLoadOlder={() => {}} />,
    );
    expect(idle).toContain('Show older images');
    expect(idle.split('h-px flex-1').length - 1).toBe(2);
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

  test('unresolved afterEntryUuid stays hidden until entry arrives or next complete load in same conversation; null goes before first entry', () => {
    const CONV_A = 'conv-a';
    const CONV_B = 'conv-b';
    const grouped: GroupedChatItem[] = [
      {
        type: 'message',
        message: makeMessage('m1', {
          entryUuid: 'e1',
          timestamp: '2026-12-24T10:00:00.000Z',
          conversationId: CONV_A,
        }),
      },
      {
        type: 'message',
        message: makeMessage('m2', {
          entryUuid: 'e2',
          timestamp: '2026-12-24T10:02:00.000Z',
          conversationId: CONV_B,
        }),
      },
    ];

    // 1. Live image whose afterEntryUuid is not in the list yet (anchorSettled: false) -> NOT shown!
    const pending = makeView('pending-live', {
      anchorSettled: false,
      item: { afterEntryUuid: 'missing-live', at: '2026-12-24T10:01:00.000Z' },
    });
    const placedPending = placeChatMedia(
      grouped,
      { sessionId: 's', items: [pending], hasMore: false, loadingMore: false, moreError: false },
      CONV_A,
    );
    expect(placedPending.beforeAll).toEqual([]);
    expect(placedPending.afterGroup.size).toBe(0);

    // 2. After next complete load (anchorSettled: true) without that entry -> falls back ONLY to same conversation (e1, NOT e2!).
    const settled = makeView('settled-missing', {
      anchorSettled: true,
      item: { afterEntryUuid: 'missing-after-load', at: '2026-12-24T10:03:00.000Z' },
    });
    const placedSameConv = placeChatMedia(
      grouped,
      { sessionId: 's', items: [settled], hasMore: false, loadingMore: false, moreError: false },
      CONV_A,
    );
    expect(placedSameConv.afterGroup.get(0)?.[0]?.items[0]?.ref).toBe('settled-missing');
    expect(placedSameConv.afterGroup.get(1)).toBeUndefined();

    // 3. When no earlier entry belongs to the current conversation -> NOT shown at all!
    const placedOtherConv = placeChatMedia(
      grouped,
      { sessionId: 's', items: [settled], hasMore: false, loadingMore: false, moreError: false },
      'conv-c',
    );
    expect(placedOtherConv.beforeAll).toEqual([]);
    expect(placedOtherConv.afterGroup.size).toBe(0);

    // 4. afterEntryUuid omitted (null on wire) -> before first entry (beforeAll).
    const beforeFirst = makeView('before-first', {
      anchorSettled: true,
      item: { afterEntryUuid: undefined, at: '2026-12-24T09:59:00.000Z' },
    });
    const placedBeforeAll = placeChatMedia(
      grouped,
      { sessionId: 's', items: [beforeFirst], hasMore: true, loadingMore: false, moreError: false },
      CONV_A,
    );
    expect(placedBeforeAll.beforeAll[0]?.items[0]?.ref).toBe('before-first');
    expect(placedBeforeAll.olderAnchor).toEqual({ where: 'beforeAll' });

    // 5. After Clear Messages (requireVisibleEntry: true): ONLY images whose entry is in the list
    // are shown; pending images appear when their entry arrives, and anchorless/older images stay hidden.
    const clearedSession: SessionChatMedia = {
      sessionId: 's',
      items: [
        makeView('anchorless', { anchorSettled: true, item: { afterEntryUuid: undefined } }),
        makeView('old-cleared', { anchorSettled: true, item: { afterEntryUuid: 'gone-entry', at: '2026-12-24T10:00:30.000Z' } }),
        makeView('pending-arrived', { anchorSettled: false, item: { afterEntryUuid: 'e-new', at: '2026-12-24T10:05:00.000Z' } }),
      ],
      hasMore: true,
      loadingMore: false,
      moreError: false,
      requireVisibleEntry: true,
    };
    const placedClearedEmpty = placeChatMedia([], clearedSession, CONV_A);
    expect(placedClearedEmpty.beforeAll).toEqual([]);
    expect(placedClearedEmpty.afterGroup.size).toBe(0);
    expect(placedClearedEmpty.olderAnchor).toBeNull();

    const placedPendingArrived = placeChatMedia(
      [{ type: 'message', message: makeMessage('m-new', { entryUuid: 'e-new', conversationId: CONV_A }) }],
      clearedSession,
      CONV_A,
    );
    expect(placedPendingArrived.beforeAll).toEqual([]);
    expect(placedPendingArrived.afterGroup.get(0)?.[0]?.items.map((v) => v.ref)).toEqual([
      'pending-arrived',
    ]);
  });

  test('image without announced dimensions keeps its reserved box when accepted dimensions arrive', () => {
    const unsizedBefore = makeView('u1', {
      phase: 'loading',
      url: null,
      width: 0,
      height: 0,
      item: { width: undefined, height: undefined },
    });
    const unsizedAfter = makeView('u1', {
      phase: 'ready',
      url: 'blob:u1',
      width: 1400,
      height: 500,
      item: { width: undefined, height: undefined },
    });
    const htmlBefore = renderToStaticMarkup(
      <ChatMediaStrip items={[unsizedBefore]} mode="previews" onVisible={() => {}} onLoad={() => {}} />,
    );
    const htmlAfter = renderToStaticMarkup(
      <ChatMediaStrip items={[unsizedAfter]} mode="previews" onVisible={() => {}} onLoad={() => {}} />,
    );
    expect(htmlBefore).toContain('width:112px;height:112px');
    expect(htmlAfter).toContain('width:112px;height:112px');

    const stripBefore = renderToStaticMarkup(
      <ChatMediaStrip
        items={[unsizedBefore, makeView('u2', { item: { width: undefined, height: undefined } })]}
        mode="previews"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    const stripAfter = renderToStaticMarkup(
      <ChatMediaStrip
        items={[unsizedAfter, makeView('u2', { item: { width: undefined, height: undefined } })]}
        mode="previews"
        onVisible={() => {}}
        onLoad={() => {}}
      />,
    );
    expect(stripBefore).toContain('width:68px;height:68px');
    expect(stripAfter).toContain('width:68px;height:68px');
  });

  test('tilesThatFit is linear and fits 3+more at 390px and all 9 at 1280px', () => {
    const shapes: ReadonlyArray<readonly [number, number]> = [
      [1280, 720],
      [540, 1170],
      [1280, 800],
      [1400, 560],
    ];
    const nineWidths = Array.from({ length: 9 }, (_, i) => {
      const [width, height] = shapes[i % shapes.length] ?? [1280, 720];
      return tileWidth({ width, height });
    });
    // At 390px viewport (358px chat column), 3 tiles fit beside "+6".
    expect(tilesThatFit(nineWidths, 358)).toBe(3);
    // At 1280px viewport (1248px chat column), all 9 tiles fit with no "+N".
    expect(tilesThatFit(nineWidths, 1248)).toBe(9);

    // Linear scaling on 10,000 tiles.
    const many = Array.from({ length: 10_000 }, () => 80);
    expect(tilesThatFit(many, 1248)).toBe(13);
  });

  test('ImageViewer never triggers a fetch on render; fetches only on arrow navigation or Try again', () => {
    const dom = installMiniDom();
    const root = createRoot(dom.host);
    const selects: string[] = [];
    const retries: string[] = [];
    const views = [
      { id: 'img-1', phase: 'failed' as const, url: null, width: 100, height: 100 },
      { id: 'img-2', phase: 'idle' as const, url: null, width: 100, height: 100 },
    ];
    try {
      // Initial render + re-render with fresh callback identity must NOT call onSelect.
      act(() => {
        root.render(
          <ImageViewer
            images={views}
            total={2}
            start="img-1"
            labelPrefix="Image"
            returnTo={[]}
            onSelect={(id) => selects.push(id)}
            onRetry={(id) => retries.push(id)}
            onClose={() => {}}
          />,
        );
      });
      act(() => {
        root.render(
          <ImageViewer
            images={[...views]}
            total={2}
            start="img-1"
            labelPrefix="Image"
            returnTo={[]}
            onSelect={(id) => selects.push(id)}
            onRetry={(id) => retries.push(id)}
            onClose={() => {}}
          />,
        );
      });
      expect(selects).toEqual([]);
      expect(retries).toEqual([]);

      // Clicking "Try again" calls onRetry once.
      const retryBtn = Array.from(dom.host.querySelectorAll('button')).find(
        (btn) => btn.textContent === 'Try again',
      );
      expect(retryBtn).toBeTruthy();
      act(() => {
        retryBtn?.click();
      });
      expect(retries).toEqual(['img-1']);
      expect(selects).toEqual([]);

      // Moving to the next image via Next button calls onSelect once for img-2.
      const nextBtn = Array.from(dom.host.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === 'Next image',
      );
      expect(nextBtn).toBeTruthy();
      act(() => {
        nextBtn?.click();
      });
      expect(selects).toEqual(['img-2']);
    } finally {
      act(() => root.unmount());
      dom.restore();
    }
  });

  test('MessageList renders 0 extra times and tile IntersectionObservers stay intact as images load and settle', async () => {
    const dom = installMiniDom();
    const platform = installImagePlatform({});
    let observerCount = 0;
    const prevIO = globalThis.IntersectionObserver;
    class CountingIO {
      constructor(_cb: IntersectionObserverCallback) {
        observerCount++;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds: readonly number[] = [];
    }
    globalThis.IntersectionObserver = CountingIO as unknown as typeof IntersectionObserver;

    const CONN = 'host:19500' as ConnectionId;
    const SESSION = 'session-1';
    const store = new ChatMediaStore(() => {});
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: 'load-1',
      items: [
        {
          ref: 'img-a',
          entryUuid: 'e-a',
          at: '2026-12-24T10:00:00.000Z',
          origin: 'tool',
          mediaType: 'image/png',
          byteLength: 100,
          width: 320,
          height: 200,
          afterEntryUuid: 'step-1',
        },
        {
          ref: 'img-b',
          entryUuid: 'e-b',
          at: '2026-12-24T10:00:01.000Z',
          origin: 'tool',
          mediaType: 'image/png',
          byteLength: 100,
          width: 320,
          height: 200,
          afterEntryUuid: 'step-1',
        },
      ],
      final: true,
      more: false,
    });

    const root = createRoot(dom.host);
    let listRenders = 0;
    const messages: UIMessage[] = [
      makeMessage('t1', { tool: 'Read', content: 'read', entryUuid: 'step-1' }),
    ];
    const snapshot = store.snapshot.get(SESSION);
    function InstrumentedList() {
      listRenders++;
      return (
        <MessageList
          messages={messages}
          agentStatus="idle"
          viewMode="chat"
          chatMedia={{
            view: 'previews',
            session: snapshot,
            getItem: (ref) => store.getItem(SESSION, ref),
            subscribeItem: (ref, listener) => store.subscribeItem(SESSION, ref, listener),
            onVisible: () => {},
            onLoad: () => {},
            onRetry: () => {},
            onLoadOlder: () => {},
          }}
        />
      );
    }

    try {
      act(() => {
        root.render(<InstrumentedList />);
      });
      expect(listRenders).toBe(1);
      expect(observerCount).toBe(2);

      // Transition img-a idle -> loading -> ready, and img-b idle -> loading -> failed.
      act(() => {
        store.applyFetchStatus(CONN, SESSION, 'img-a', 'loading');
        store.applyFetchStatus(CONN, SESSION, 'img-b', 'loading');
      });
      const pngBytes = new Uint8Array(taggedPng('img-a'));
      await act(async () => {
        await store.applyFetched(CONN, SESSION, {
          ref: 'img-a',
          bytes: pngBytes,
          mediaType: 'image/png',
          width: 320,
          height: 200,
          byteLength: pngBytes.length,
        });
        store.applyFetchStatus(CONN, SESSION, 'img-b', 'failed');
      });

      // Zero extra MessageList renders, zero recreated observers, DOM updated per-tile!
      expect(listRenders).toBe(1);
      expect(observerCount).toBe(2);
      expect(dom.host.querySelector('[data-history-image="ready"] img')).toBeTruthy();
      expect(dom.host.querySelector('[data-history-image="failed"]')).toBeTruthy();
    } finally {
      act(() => root.unmount());
      store.clear();
      globalThis.IntersectionObserver = prevIO;
      platform.restore();
      dom.restore();
    }
  });

  test('One line dialog tracks open image via onDialogOpen and updates live through useSyncExternalStore', async () => {
    const dom = installMiniDom();
    const platform = installImagePlatform({});
    const CONN = 'host:19500' as ConnectionId;
    const SESSION = 'session-1';
    const store = new ChatMediaStore(() => {});
    store.eager = false;
    store.applyItems(CONN, SESSION, {
      kind: 'load',
      requestId: 'load-1',
      items: [
        {
          ref: 'img-1',
          entryUuid: 'e-1',
          at: '2026-12-24T10:00:00.000Z',
          origin: 'tool',
          mediaType: 'image/png',
          byteLength: 100,
          width: 320,
          height: 200,
          afterEntryUuid: 'step-1',
        },
        {
          ref: 'img-2',
          entryUuid: 'e-2',
          at: '2026-12-24T10:00:01.000Z',
          origin: 'tool',
          mediaType: 'image/png',
          byteLength: 100,
          width: 320,
          height: 200,
          afterEntryUuid: 'step-1',
        },
      ],
      final: true,
      more: false,
    });

    const openEvents: Array<string | null> = [];
    const root = createRoot(dom.host);
    const items = store.snapshot.get(SESSION)?.items ?? [];
    try {
      act(() => {
        root.render(
          <ChatMediaStrip
            items={items}
            mode="line"
            getItem={(ref) => store.getItem(SESSION, ref)}
            subscribeItem={(ref, listener) => store.subscribeItem(SESSION, ref, listener)}
            onVisible={() => {}}
            onDialogOpen={(ref) => {
              openEvents.push(ref);
              store.setDialogOpen(SESSION, ref);
            }}
            onLoad={(ref) => store.loadNow(SESSION, ref)}
          />,
        );
      });

      const lineBtn = dom.host.querySelector('[data-history-image-line]') as HTMLElement | null;
      expect(lineBtn).toBeTruthy();
      act(() => {
        lineBtn?.click();
      });
      expect(openEvents).toEqual(['img-1']);
      expect(dom.host.querySelector('dialog')).toBeTruthy();
      expect(dom.host.querySelector('dialog img')).toBeNull();

      // Finish decode for img-1 -> dialog updates via useSyncExternalStore!
      const png1 = new Uint8Array(taggedPng('img-1'));
      await act(async () => {
        await store.applyFetched(CONN, SESSION, {
          ref: 'img-1',
          bytes: png1,
          mediaType: 'image/png',
          width: 320,
          height: 200,
          byteLength: png1.length,
        });
      });
      expect(dom.host.querySelector('dialog img')).toBeTruthy();

      // Step to img-2 -> onDialogOpen moves protection to img-2.
      const nextBtn = Array.from(dom.host.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === 'Next image',
      );
      act(() => {
        nextBtn?.click();
      });
      expect(openEvents).toEqual(['img-1', 'img-2']);

      // Close dialog -> onDialogOpen(null).
      const closeBtn = Array.from(dom.host.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === 'Close image',
      );
      act(() => {
        closeBtn?.click();
      });
      expect(openEvents).toEqual(['img-1', 'img-2', null]);
    } finally {
      act(() => root.unmount());
      store.clear();
      platform.restore();
      dom.restore();
    }
  });
});
