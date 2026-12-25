/// <reference path="../../src/fontsource.d.ts" />
/* eslint-disable react-refresh/only-export-components -- Standalone test harness page. */
/**
 * Real ChatView + MessageList + ChatMediaStrip + ImageViewer harness for every history image state:
 * `?state=one|three|nine|loading|refusals|line&theme=light|dark`.
 * All images are synthetic canvas drawings created in-page.
 */
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../../src/components/chat';
import '../../src/index.css';
import type { ChatMediaPhase, ChatMediaView, SessionChatMedia } from '../../src/lib/chat-media-store';
import type { ComposerReadiness } from '../../src/lib/composer-readiness';
import type { ConnectionId, UIMessage, UISession } from '../../src/types';

const params = new URLSearchParams(location.search);
const state = params.get('state') ?? 'one';
document.documentElement.setAttribute('data-theme', params.get('theme') ?? 'light');

const HOST = 'studio' as ConnectionId;
const SESSION = {
  id: 'session-1',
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

async function drawUrl(index: number): Promise<{ url: string; width: number; height: number; byteLength: number }> {
  const shapes: ReadonlyArray<readonly [number, number]> = [
    [1280, 720],
    [540, 1170],
    [1280, 800],
    [1400, 560],
  ];
  const [width, height] = shapes[index % shapes.length] ?? [1280, 720];
  const dark = index % 4 === 2;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d canvas unavailable');
  const rect = (color: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  rect(dark ? '#15171c' : '#ffffff', 0, 0, width, height);
  rect(dark ? '#23262e' : '#eceef2', 0, 0, width, 64);
  for (const [dot, color] of ['#d9534f', '#e0a63a', '#5aa55a'].entries()) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(36 + dot * 32, 32, 10, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = dark ? '#e8e8ee' : '#22242a';
  ctx.font = '600 40px sans-serif';
  ctx.fillText(`Screen ${index + 1}`, 36, 136);
  for (let row = 0; 184 + row * 72 < height - 56; row++) {
    rect(
      dark ? '#2b2f39' : '#e3e6ec',
      36,
      184 + row * 72,
      (width - 72) * (1 - (row % 3) * 0.2),
      40,
    );
  }
  rect('#2f6fe4', width - 220, height - 104, 184, 64);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob returned null'))), 'image/png'),
  );
  return { url: URL.createObjectURL(blob), width, height, byteLength: blob.size };
}

function msg(id: string, more: Partial<UIMessage> = {}): UIMessage {
  return {
    id,
    sessionId: 'session-1',
    connectionId: HOST,
    sender: 'agent',
    content: '',
    timestamp: '2026-12-24T09:41:00.000Z',
    state: 'delivered',
    isEditing: false,
    source: 'transcript',
    entryUuid: id,
    ...more,
  } as unknown as UIMessage;
}

function viewItem(
  ref: string,
  afterEntryUuid: string,
  phase: ChatMediaPhase,
  drawn: { url: string | null; width: number; height: number; byteLength?: number },
  more: { origin?: 'person' | 'tool' | 'agent'; entryUuid?: string; loadingSince?: number | null } = {},
): ChatMediaView {
  return {
    ref,
    phase,
    url: drawn.url,
    width: drawn.width,
    height: drawn.height,
    mediaType: 'image/png',
    loadingSince: more.loadingSince ?? null,
    item: {
      ref,
      entryUuid: more.entryUuid ?? `entry-${ref}`,
      at: '2026-12-24T09:41:00.000Z',
      origin: more.origin ?? 'tool',
      mediaType: 'image/png',
      byteLength: drawn.byteLength ?? 42000,
      width: drawn.width,
      height: drawn.height,
      afterEntryUuid,
    },
  };
}

function buildMessages(kind: string): UIMessage[] {
  if (kind === 'refusals') {
    return [
      msg('t1', { tool: 'Read', content: 'Read old screenshot' }),
      msg('a1', { content: 'Removed from history.' }),
      msg('t2', { tool: 'Read', content: 'Read vector file' }),
      msg('a2', { content: 'Unsupported format.' }),
      msg('t3', { tool: 'Read', content: 'Read giant capture' }),
      msg('a3', { content: 'Over size limit.' }),
      msg('t4', { tool: 'Playwright', content: 'Take screenshot' }),
      msg('a4', { content: 'Temporary failure.' }),
      msg('t5', { tool: 'Playwright', content: 'Take 4 screenshots' }),
    ];
  }
  if (kind === 'loading') {
    return [
      msg('u0', { sender: 'user', content: 'Open the page and take two screenshots.' }),
      msg('t1', { tool: 'Playwright', content: 'Screenshot 1' }),
      msg('t2', { tool: 'Playwright', content: 'Screenshot 2' }),
      msg('a1', { content: 'Both screenshots are ready to inspect.' }),
    ];
  }
  return [
    msg('u0', { sender: 'user', content: 'The list is blank when a project has no files.' }),
    msg('t1', { tool: 'Read', content: 'Read Files.tsx' }),
    msg('t2', { tool: 'Bash', content: 'bun test' }),
    msg('a1', { content: 'All 48 tests pass, and this is the empty list now. Shall I open a pull request?' }),
  ];
}

function Page() {
  const [sessionMedia, setSessionMedia] = useState<SessionChatMedia | undefined>(undefined);
  const [messages] = useState<UIMessage[]>(() => buildMessages(state));
  const [loadedRefs, setLoadedRefs] = useState<string[]>([]);
  const [viewMode, setViewMode] = useState<'previews' | 'line'>(state === 'line' ? 'line' : 'previews');

  useEffect(() => {
    const urls: string[] = [];
    void (async () => {
      const make = async (i: number) => {
        const d = await drawUrl(i);
        urls.push(d.url);
        return d;
      };

      let items: ChatMediaView[] = [];
      let hasMore = false;

      if (state === 'one') {
        const own = await make(1);
        const shot = await make(0);
        items = [
          viewItem('own-1', 'u0', 'ready', own, { origin: 'person', entryUuid: 'u0' }),
          viewItem('shot-1', 't2', 'ready', shot),
        ];
      } else if (state === 'three' || state === 'line') {
        const drawn = await Promise.all([0, 1, 2].map(make));
        items = drawn.map((d, i) =>
          viewItem(`shot-${i}`, 't2', state === 'line' ? 'idle' : 'ready', {
            ...d,
            url: state === 'line' ? null : d.url,
          }),
        );
        // Keep URLs handy for One line tap test
        Object.assign(window, {
          __resolveOneLine: (ref: string) => {
            const idx = Number(ref.replace('shot-', ''));
            const d = drawn[idx];
            if (!d) return;
            setSessionMedia((prev) =>
              prev
                ? {
                    ...prev,
                    items: prev.items.map((v) =>
                      v.ref === ref ? { ...v, phase: 'ready', url: d.url } : v,
                    ),
                  }
                : prev,
            );
          },
        });
      } else if (state === 'nine') {
        const drawn = await Promise.all(Array.from({ length: 9 }, (_, i) => make(i)));
        items = drawn.map((d, i) => viewItem(`shot-${i}`, 't2', 'ready', d));
        hasMore = true;
      } else if (state === 'loading') {
        const readyAfter = await make(0);
        items = [
          // Quiet tile (just started loading: < 400 ms -> no spinner)
          viewItem(
            'load-quiet',
            't1',
            'loading',
            { url: null, width: 1280, height: 720 },
            { loadingSince: performance.now() + 60_000 },
          ),
          // Spinning tile (loading > 400 ms -> subtle spinner)
          viewItem(
            'load-spin',
            't2',
            'loading',
            { url: null, width: 1280, height: 720 },
            { loadingSince: performance.now() - 2_000 },
          ),
        ];
        Object.assign(window, {
          __finishLoading: () => {
            setSessionMedia((prev) =>
              prev
                ? {
                    ...prev,
                    items: prev.items.map((v) =>
                      v.ref === 'load-quiet' ? { ...v, phase: 'ready', url: readyAfter.url } : v,
                    ),
                  }
                : prev,
            );
          },
        });
      } else if (state === 'refusals') {
        const ok = await make(0);
        items = [
          viewItem('ref-gone', 't1', 'gone', { url: null, width: 1280, height: 720 }),
          viewItem('ref-unsup', 't2', 'unsupported', { url: null, width: 1280, height: 720 }),
          viewItem('ref-large', 't3', 'too_large', { url: null, width: 1280, height: 720 }),
          viewItem('ref-fail', 't4', 'failed', { url: null, width: 1280, height: 720 }),
          // Multi-image strip showing every tile keeping its place
          viewItem('strip-0', 't5', 'ready', ok),
          viewItem('strip-1', 't5', 'loading', { url: null, width: 640, height: 640 }, { loadingSince: performance.now() - 2_000 }),
          viewItem('strip-2', 't5', 'failed', { url: null, width: 640, height: 640 }),
          viewItem('strip-3', 't5', 'gone', { url: null, width: 640, height: 640 }),
        ];
      }

      setSessionMedia({
        sessionId: 'session-1',
        items,
        hasMore,
        loadingMore: false,
        moreError: false,
      });
      document.documentElement.dataset['ready'] = 'true';
      Object.assign(window, { __setViewMode: setViewMode });
    })();
    return () => {
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, []);

  return (
    <div className="h-full" data-loaded-refs={loadedRefs.join(',')}>
      <ChatView
        session={SESSION}
        messages={messages}
        composerReadiness={{ status: 'ready', path: 'unified', routeMode: 'direct' } as ComposerReadiness}
        onSend={() => true}
        onAnswer={() => {}}
        chatMedia={{
          view: viewMode,
          session: sessionMedia,
          onVisible: () => {},
          onLoad: (ref) => {
            setLoadedRefs((prev) => [...prev, ref]);
            const resolveOneLine = (window as unknown as { __resolveOneLine?: (r: string) => void }).__resolveOneLine;
            resolveOneLine?.(ref);
          },
          onLoadOlder: () => {
            setSessionMedia((prev) => (prev ? { ...prev, loadingMore: true } : prev));
          },
        }}
      />
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
