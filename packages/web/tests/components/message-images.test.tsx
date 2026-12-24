/** How a message shows the images that this page sent: names, sizes, the one line and the keys. */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import { ImageViewer } from '../../src/components/chat/MessageImages';
import {
  MORE_WIDTH,
  STRIP_GAP,
  singleBox,
  tileWidth,
  tilesThatFit,
  viewerStep,
} from '../../src/components/chat/message-images-layout';
import { SettingsPanel } from '../../src/components/settings/SettingsPanel';
import { loadSettings, saveSettingsChange } from '../../src/lib/app-storage';
import type { SentImage } from '../../src/lib/sent-images';
import { type AppSettings, DEFAULT_SETTINGS, type UIMessage } from '../../src/types';

const image = (id: number, more: Partial<SentImage> = {}): SentImage => ({
  id: `i${id}`,
  phase: 'ready',
  url: `blob:i${id}`,
  width: 640,
  height: 400,
  ...more,
});
const LOST: Partial<SentImage> = { phase: 'lost', url: null, width: 0, height: 0 };
const WAITING: Partial<SentImage> = { ...LOST, phase: 'waiting' };

function shown(
  images: readonly SentImage[],
  view: 'previews' | 'line' = 'previews',
  more: Partial<UIMessage> = {},
): string {
  const message = {
    id: 'request-1',
    sessionId: 's',
    sender: 'user',
    content: 'Look at this',
    timestamp: '2026-12-24T09:41:00.000Z',
    state: 'delivered',
    isEditing: false,
    source: 'optimistic',
    imageCount: images.length,
    ...more,
  } as unknown as UIMessage;
  return renderToStaticMarkup(
    <MessageBubble
      message={message}
      takesImages
      onPutBackMessage={() => {}}
      viewMode="chat"
      sentImages={{ view, all: new Map([['request-1', images]]), onLoad: () => {} }}
    />,
  );
}
const count = (html: string, part: string) => html.split(part).length - 1;

describe('small previews', () => {
  test('one image is a button above the words, named "Your image", with no count', () => {
    const html = shown([image(1)]);
    expect(html).toContain('alt="Your image"');
    expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*><img/);
    expect(html.indexOf('<img')).toBeLessThan(html.indexOf('Look at this'));
    expect(html).not.toContain('1 image');
  });

  test('several are named by their place, and "+N" says how many more', () => {
    const three = shown([image(1, { width: 300, height: 640 }), image(2, { width: 300, height: 640 }), image(3, { width: 300, height: 640 })]);
    for (const name of ['1 of 3', '2 of 3', '3 of 3'])
      expect(three).toContain(`alt="Your image, ${name}"`);
    expect(three).not.toContain('aria-label="Show');
    const nine = shown(Array.from({ length: 9 }, (_, index) => image(index)));
    expect(count(nine, '<img')).toBe(2);
    expect(nine).toContain('aria-label="Show 7 more images"');
    expect(nine).toContain('+7');
  });

  test('one that is not made yet keeps a place with the same name', () => {
    const html = shown([image(1, WAITING)]);
    expect(html).toContain('aria-label="Your image"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('<img');
  });

  test('without a picture the message says how many it had', () => {
    for (const images of [[image(1, LOST)], []]) {
      const html = shown(images, 'previews', { imageCount: 1 });
      expect(html).toContain('>1 image</p>');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<button');
    }
    // One of two is gone: the other one stays, with its place, and the count says that there were two.
    const html = shown([image(1, LOST), image(2)]);
    expect(html).toContain('alt="Your image, 2 of 2"');
    expect(html).toContain('>2 images</p>');
  });

  test('the image stays through every outcome, and the status and the actions do too', () => {
    for (const [outcome, status] of [
      ['pending', 'Sending…'],
      ['queued', 'Queued'],
      ['accepted', 'Typed into Claude'],
      ['refused', 'Not sent'],
      ['uncertain', 'Delivery unknown'],
    ] as const) {
      const more = { chatSubmission: { outcome, label: 'Typed into Claude' } };
      const html = shown([image(1)], 'previews', more);
      expect(html).toContain('alt="Your image"');
      expect(html).toContain(status);
      // The bubble itself is what it is for a message without images.
      const plain = shown([], 'previews', { ...more, imageCount: 0 });
      expect(html.slice(html.indexOf('<div class="rounded-2xl'))).toBe(
        plain.slice(plain.indexOf('<div class="rounded-2xl')),
      );
    }
  });

  test('an image without words has its time and status under it, and no bubble', () => {
    const BUBBLE = 'rounded-2xl';
    const accepted = { outcome: 'accepted', label: 'Accepted by Codex' } as const;
    const html = shown([image(1)], 'previews', { content: '', chatSubmission: accepted });
    expect(html).not.toContain(BUBBLE);
    expect(html).toContain('Accepted by Codex');
    expect(html.indexOf('<img')).toBeLessThan(html.indexOf('Accepted by Codex'));
    // Where there is something to say, there is a bubble.
    expect(shown([image(1)], 'previews', { chatSubmission: accepted })).toContain(BUBBLE);
    expect(shown([image(1)], 'line', { content: '' })).toContain(BUBBLE);
    expect(shown([image(1, LOST)], 'previews', { content: '' })).toContain(BUBBLE);
  });

  test('a refused image without words keeps its reason and its button', () => {
    const html = shown([image(1)], 'previews', {
      content: '',
      state: 'failed',
      chatSubmission: { outcome: 'refused', label: 'The agent is working.' },
      unsent: {
        text: '',
        reply: null,
        images: { artifactIds: [], giveBack: () => {} },
        imagesGone: false,
      },
    });
    for (const text of ['Not sent', 'The agent is working.', 'Put back in the message box'])
      expect(html).toContain(text);
    expect(html).not.toContain('rounded-2xl');
  });

  test('an entry that may be another message shows the count and no image', () => {
    const doubt = { entryInDoubt: true };
    // Until an entry replaced it, the row is the message that this page sent.
    expect(shown([image(1)], 'previews', doubt)).toContain('<img');
    for (const view of ['previews', 'line'] as const) {
      const html = shown([image(1)], view, { ...doubt, entryUuid: 'entry-1' });
      expect(html).toContain('>1 image</p>');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<button');
    }
  });

  test('another message with the same text does not show them', () => {
    expect(shown([image(1)], 'previews', { id: 'request-2' as UIMessage['id'] })).not.toContain('<img');
  });
});

describe('one line', () => {
  test('is a button with the count, and draws nothing', () => {
    const html = shown([image(1)], 'line');
    expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>1 image<\/button>/);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('blob:');
    expect(shown([image(1), image(2), image(3)], 'line')).toContain('>3 images</button>');
  });

  test('is plain text when there is nothing to open', () => {
    const html = shown([image(1, LOST)], 'line');
    expect(html).toContain('>1 image</p>');
    expect(html).not.toContain('<button');
  });
});

describe('the dialog', () => {
  const viewer = (images: readonly SentImage[], start: string) =>
    renderToStaticMarkup(
      <ImageViewer images={images} total={images.length} start={start} returnTo={[]} onClose={() => {}} />,
    );

  test('names the image and its buttons, and says where it is', () => {
    const html = viewer([image(1), image(2), image(3)], 'i2');
    expect(html).toContain('<dialog aria-label="Your image, 2 of 3"');
    expect(html).toContain('src="blob:i2"');
    expect(html).toContain('>2 of 3</p>');
    for (const name of ['Close image', 'Previous image', 'Next image'])
      expect(html).toContain(`aria-label="${name}"`);
    expect(html).not.toContain('aria-disabled="true"');
  });

  test('one image has nothing to move to', () => {
    const html = viewer([image(1)], 'i1');
    expect(html).toContain('aria-label="Your image"');
    expect(html).not.toContain('Next image');
  });

  test('says so while an image is made and when it is gone', () => {
    expect(viewer([image(1, WAITING)], 'i1')).toContain('Opening the image…');
    expect(viewer([image(1, LOST)], 'i1')).toContain('This image cannot be shown any more.');
  });

  test('the arrow keys move and stop at both ends', () => {
    expect(viewerStep('ArrowRight', 0, 3)).toBe(1);
    expect(viewerStep('ArrowRight', 2, 3)).toBe(2);
    expect(viewerStep('ArrowLeft', 1, 3)).toBe(0);
    expect(viewerStep('ArrowLeft', 0, 3)).toBe(0);
    expect(viewerStep('Enter', 1, 3)).toBe(1);
  });
});

describe('sizes', () => {
  test('one image fits into 200 by 112 in its own shape, and is never enlarged', () => {
    expect(singleBox({ width: 640, height: 360 })).toEqual({ width: 199, height: 112 });
    expect(singleBox({ width: 300, height: 640 })).toEqual({ width: 53, height: 112 });
    expect(singleBox({ width: 640, height: 200 })).toEqual({ width: 200, height: 63 });
    expect(singleBox({ width: 100, height: 80 })).toEqual({ width: 100, height: 80 });
    // Something to tap, also for a tiny one or a line.
    expect(singleBox({ width: 1, height: 1 })).toEqual({ width: 44, height: 44 });
  });

  test('a row takes what fits, with room for "+N"', () => {
    const widths = Array.from({ length: 9 }, () => tileWidth({ width: 640, height: 400 }));
    for (const room of [240, 320, 358, 512]) {
      const fit = tilesThatFit(widths, room);
      const used = widths.slice(0, fit).reduce((sum, width) => sum + width + STRIP_GAP, 0) + MORE_WIDTH;
      expect(used).toBeLessThanOrEqual(room);
      expect(used + STRIP_GAP + (widths[fit] ?? 0)).toBeGreaterThan(room);
    }
    expect(tilesThatFit([109, 109], 226)).toBe(2);
    expect(tilesThatFit([109, 109], 225)).toBe(1);
  });
});

describe('the setting "Images in chat"', () => {
  const panel = (settings: AppSettings) =>
    renderToStaticMarkup(
      <SettingsPanel open settings={settings} onClose={() => {}} onChange={() => {}} />,
    );
  const pressed = (html: string, label: string) =>
    html.match(new RegExp(`<button[^>]*aria-pressed="(true|false)"[^>]*>${label}</button>`))?.[1];

  test('says how long the images are there', () => {
    expect(panel(DEFAULT_SETTINGS)).toContain(
      'For this browser. Your images show until you reload the page.',
    );
  });

  test('a write changes only what the person changed, and keeps what another tab saved', () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let stored = JSON.stringify({ imagesInChat: 'line', theme: 'dark' });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => stored,
        setItem: (_key: string, value: string) => {
          stored = value;
        },
      },
    });
    try {
      // This tab still shows the defaults.
      const saved = saveSettingsChange(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, fontSize: 'large' });
      expect(saved).toEqual({
        ...DEFAULT_SETTINGS,
        imagesInChat: 'line',
        theme: 'dark',
        fontSize: 'large',
      });
      expect(loadSettings()).toEqual(saved);
    } finally {
      if (before) Object.defineProperty(globalThis, 'localStorage', before);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  test('is small previews unless a person chose one line', () => {
    const standard = panel(DEFAULT_SETTINGS);
    expect(standard).toContain('Images in chat');
    expect([pressed(standard, 'Small previews'), pressed(standard, 'One line')]).toEqual(['true', 'false']);
    const line = panel({ ...DEFAULT_SETTINGS, imagesInChat: 'line' });
    expect([pressed(line, 'Small previews'), pressed(line, 'One line')]).toEqual(['false', 'true']);
  });

  test('is read again after a reload, and anything else in storage is the default', () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let stored: string | null = null;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => stored },
    });
    try {
      expect(loadSettings().imagesInChat).toBe('previews');
      stored = JSON.stringify({ ...DEFAULT_SETTINGS, imagesInChat: 'line' });
      expect(loadSettings().imagesInChat).toBe('line');
      stored = JSON.stringify({ imagesInChat: 'huge' });
      expect(loadSettings().imagesInChat).toBe('previews');
    } finally {
      if (before) Object.defineProperty(globalThis, 'localStorage', before);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});
