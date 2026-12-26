/// <reference path="../../src/fontsource.d.ts" />
/* eslint-disable react-refresh/only-export-components -- This test module is a page of its own. */
/**
 * The real chat with messages that have images, for pictures of the states that the composer fixture
 * cannot be brought to: nine images, for one, are more than it takes. The images are drawn here, and
 * the real `SentImages` makes their previews. `?state=one|three|nine|sending|refused|line|failed|words|bare-sending|bare-refused|breaks`
 * and `&theme=light|dark`.
 */
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../../src/components/chat';
import '../../src/index.css';
import type { ComposerReadiness } from '../../src/lib/composer-readiness';
import { type SentImage, SentImages } from '../../src/lib/sent-images';
import type { ConnectionId, UIMessage, UISession } from '../../src/types';

const params = new URLSearchParams(location.search);
const state = params.get('state') ?? 'one';
document.documentElement.setAttribute('data-theme', params.get('theme') ?? 'light');

const HOST = 'studio' as ConnectionId;
const SESSION = {
  id: 'session',
  name: 'Fix empty list',
  connectionId: HOST,
  createdAt: '2026-12-24T09:00:00.000Z',
  lastActiveAt: '2026-12-24T09:41:00.000Z',
  status: 'idle',
  connectionStatus: 'connected',
  unreadCount: 0,
  cwd: '/work/atlas',
  source: 'daemon',
} as unknown as UISession;

/** A made-up window with a list, in one of a few shapes. */
async function draw(index: number): Promise<File> {
  const [width, height] = [
    [1280, 800],
    [585, 1266],
    [1280, 800],
    [1600, 500],
  ][index % 4] as [number, number];
  const dark = index % 4 === 2;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d') as CanvasRenderingContext2D;
  const box = (color: string, x: number, y: number, w: number, h: number) => {
    context.fillStyle = color;
    context.fillRect(x, y, w, h);
  };
  box(dark ? '#15171c' : '#ffffff', 0, 0, width, height);
  box(dark ? '#23262e' : '#eceef2', 0, 0, width, 70);
  for (const [dot, color] of ['#d9534f', '#e0a63a', '#5aa55a'].entries()) {
    context.fillStyle = color;
    context.beginPath();
    context.arc(40 + dot * 36, 35, 11, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = dark ? '#e8e8ee' : '#22242a';
  context.font = '600 44px sans-serif';
  context.fillText(`Files ${index + 1}`, 40, 150);
  for (let row = 0; 200 + row * 80 < height - 60; row++)
    box(dark ? '#2b2f39' : '#e3e6ec', 40, 200 + row * 80, (width - 80) * (1 - (row % 3) * 0.2), 44);
  box('#2f6fe4', width - 240, height - 110, 200, 70);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'));
  return new File([blob as Blob], `drawing-${index}.png`, { type: 'image/png' });
}

/** One word that does not fit into a narrow window. */
const LONG = `/work/atlas/${'packagesrccomponents'.repeat(6)}.tsx`;
const COUNTS: Record<string, number> = { three: 3, nine: 9 };
const imageCount = COUNTS[state] ?? 1;
const SUBMISSIONS: Record<string, Partial<UIMessage>> = {
  sending: { state: 'sending', chatSubmission: { outcome: 'pending', label: 'Sending…' } },
  refused: {
    state: 'failed',
    chatSubmission: {
      outcome: 'refused',
      label: 'The turn took too long. Send again if you still want to. Your message was not sent.',
    },
    unsent: {
      text: 'Keep the button inside the card.',
      reply: null,
      images: { artifactIds: ['a'], giveBack: () => {} },
      imagesGone: false,
    },
  },
};
SUBMISSIONS['bare-sending'] = SUBMISSIONS['sending'] ?? {};
SUBMISSIONS['bare-refused'] = {
  ...SUBMISSIONS['refused'],
  chatSubmission: { outcome: 'refused', label: 'The agent is working. Your message was not sent.' },
};
const row = (id: string, more: Partial<UIMessage>): UIMessage =>
  ({
    id,
    sessionId: 'session',
    connectionId: HOST,
    sender: 'user',
    content: '',
    timestamp: '2026-12-24T09:41:00.000Z',
    state: 'delivered',
    isEditing: false,
    source: 'optimistic',
    ...more,
  }) as unknown as UIMessage;
const accepted = { outcome: 'accepted', label: 'Accepted by Codex' } as const;
const MESSAGES: readonly UIMessage[] = [
  row('a1', {
    sender: 'agent',
    content:
      state === 'words'
        ? `The file is ${LONG}`
        : 'All 48 tests pass, and this is the empty list now. Shall I open a pull request?',
  }),
  row('u1', {
    content: state.startsWith('bare') ? '' : state === 'words' ? LONG : 'Keep the button inside the card, like this.',
    imageCount,
    chatSubmission: accepted,
    ...SUBMISSIONS[state],
  }),
  ...(state === 'words' ? [row('u3', { content: LONG, chatSubmission: accepted })] : []),
  // An image without words, after the states that need no refusal.
  ...(SUBMISSIONS[state] || state === 'words' ? [] : [row('u2', { imageCount: 1, chatSubmission: accepted })]),
];

function Page() {
  const [all, setAll] = useState<ReadonlyMap<string, readonly SentImage[]>>(new Map());
  const [messages, setMessages] = useState(MESSAGES);
  const [view, setView] = useState<'previews' | 'line'>(
    state === 'line' || state === 'breaks' ? 'line' : 'previews',
  );
  const images = useMemo(() => {
    const made: SentImages = new SentImages(() => setAll(made.all));
    made.eager = state !== 'line' && state !== 'breaks';
    return made;
  }, []);
  useEffect(() => {
    void (async () => {
      for (const { id, imageCount: count = 0 } of MESSAGES) {
        const ids = Array.from({ length: count }, (_, index) => `${id}-${index}`);
        for (const [index, image] of ids.entries())
          images.stage(
            image,
            HOST,
            'session',
            state === 'failed' || state === 'breaks'
              ? new File(['no image'], 'broken.png', { type: 'image/png' })
              : await draw(id === 'u2' ? 1 : index),
          );
        images.take(id, ids);
      }
      document.documentElement.dataset['staged'] = 'true';
      // As when a session goes away under the dialog, or another tab changes the setting.
      Object.assign(window, { forgetImages: () => setMessages([]), setView });
    })();
    return () => images.clear();
  }, [images]);
  return (
    <ChatView
      session={SESSION}
      messages={messages}
      composerReadiness={{ status: 'ready', path: 'unified', routeMode: 'direct' } as ComposerReadiness}
      onSend={() => true}
      onAnswer={() => {}}
      onPutBackMessage={() => {}}
      sentImages={{
        view,
        all,
        onLoad: (id) => images.load(id),
      }}
    />
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
