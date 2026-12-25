/// <reference path="../../src/fontsource.d.ts" />
/* eslint-disable react-refresh/only-export-components -- Standalone test harness page. */
/**
 * Real ChatView + MessageList + ChatMediaStrip + ImageViewer harness for every history image state:
 * `?state=one|three|nine|fourteen|loading|unsized|refusals|line|browser-decode&theme=light|dark`.
 * All images are synthetic canvas drawings created in-page; `browser-decode` exercises real
 * `ChatMediaClient` + `ChatMediaStore` with Chromium's native `createImageBitmap` and Web Crypto.
 */
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import {
  CHAT_MEDIA_CAPABILITY,
  CHAT_MEDIA_LIMITS,
  type ChatMediaFetchBegin,
  type ChatMediaFetchRead,
  type ChatMediaItem,
  type ChatMediaRequest,
  generateId,
  now,
} from '@remi/shared';
import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../../src/components/chat';
import '../../src/index.css';
import { ChatMediaClient, sha256Base64Url } from '../../src/lib/chat-media-client';
import {
  type ChatMediaPhase,
  ChatMediaStore,
  type ChatMediaView,
  type SessionChatMedia,
} from '../../src/lib/chat-media-store';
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

async function drawBlob(
  index: number,
  mime: 'image/png' | 'image/jpeg' = 'image/png',
): Promise<{ blob: Blob; url: string; width: number; height: number; byteLength: number }> {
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
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob returned null'))), mime, 0.9),
  );
  return { blob, url: URL.createObjectURL(blob), width, height, byteLength: blob.size };
}

function b64u(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Pad a valid PNG with an ancillary `tEXt` chunk before `IEND` so Chromium's native PNG decoder
 * decodes a real ~10 MiB PNG file.
 */
function padPngToSize(validPng: Uint8Array, targetBytes: number): Uint8Array<ArrayBuffer> {
  if (validPng.length >= targetBytes) return new Uint8Array(validPng);
  const iendStart = validPng.length - 12;
  const payloadLen = targetBytes - validPng.length - 12;
  const out = new Uint8Array(validPng.length + payloadLen + 12);
  out.set(validPng.subarray(0, iendStart), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(iendStart, payloadLen, false);
  // Ancillary chunk type "tEXt" (ignored by decoders after CRC check -> compute real CRC32)
  out[iendStart + 4] = 0x74;
  out[iendStart + 5] = 0x45;
  out[iendStart + 6] = 0x58;
  out[iendStart + 7] = 0x74;
  out[iendStart + 8] = 0x6b; // 'k'
  out[iendStart + 9] = 0x00; // NUL separator
  out.fill(0x61, iendStart + 10, iendStart + 8 + payloadLen); // 'a'
  // Standard IEEE CRC32 over type + data
  let crc = 0xffffffff;
  for (let i = iendStart + 4; i < iendStart + 8 + payloadLen; i++) {
    crc ^= out[i] ?? 0;
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  dv.setUint32(iendStart + 8 + payloadLen, (crc ^ 0xffffffff) >>> 0, false);
  out.set(validPng.subarray(iendStart), iendStart + 12 + payloadLen);
  return out;
}

/**
 * Exercises real `ChatMediaClient` + `ChatMediaStore` inside Chromium with native
 * `createImageBitmap` and native `crypto.subtle.digest('SHA-256')`:
 * - valid PNG and valid JPEG decode cleanly
 * - corrupt bytes with a matching SHA-256 fail native `createImageBitmap` -> `'unsupported'`
 * - 10 MiB PNG streamed in 32 KiB chunks measures longest synchronous step on the main thread
 */
async function runBrowserDecodeSuite(): Promise<{
  readonly pngOk: boolean;
  readonly jpegOk: boolean;
  readonly corruptPhase: string;
  readonly bigPhase: string;
  readonly bigByteLength: number;
  readonly longestSyncMs: number;
  readonly chunkCount: number;
  readonly finalUrlCount: number;
}> {
  const pngDrawn = await drawBlob(0, 'image/png');
  const jpegDrawn = await drawBlob(1, 'image/jpeg');
  URL.revokeObjectURL(pngDrawn.url);
  URL.revokeObjectURL(jpegDrawn.url);
  const pngBytes = new Uint8Array(await pngDrawn.blob.arrayBuffer());
  const jpegBytes = new Uint8Array(await jpegDrawn.blob.arrayBuffer());
  const corruptBytes = new Uint8Array(1024);
  crypto.getRandomValues(corruptBytes);
  const bigBytes = padPngToSize(pngBytes, 10 * 1024 * 1024 - 4096);

  const SID = '00112233-4455-7677-8899-aabbccddeeff';
  const BINDING = { harness: 'claude', harnessSessionId: '11112233-4455-7677-8899-aabbccddeeff' };
  const GEN = { g: 1 };
  const files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number; digest: string }
  >();
  for (const [ref, bytes, mediaType, width, height] of [
    ['real-png', pngBytes, 'image/png', pngDrawn.width, pngDrawn.height],
    ['real-jpeg', jpegBytes, 'image/jpeg', jpegDrawn.width, jpegDrawn.height],
    ['corrupt-png', corruptBytes, 'image/png', 100, 100],
    ['big-png', bigBytes, 'image/png', pngDrawn.width, pngDrawn.height],
  ] as const) {
    files.set(ref, {
      bytes,
      mediaType,
      width,
      height,
      digest: await sha256Base64Url(bytes),
    });
  }

  let longestSyncMs = 0;
  let chunkCount = 0;
  const activeTransfers = new Map<string, string>();
  const store = new ChatMediaStore(() => {});
  const client = new ChatMediaClient(
    {
      mode: 'relay',
      send: (req: ChatMediaRequest) => {
        // Respond asynchronously like a real socket, measuring each client synchronous receive step.
        queueMicrotask(() => {
          if (req.type === 'chat_media_fetch_begin') {
            const f = files.get(req.ref);
            if (!f) return;
            const tid = 'BwcHBwcHBwcHBwcHBwcHBw';
            activeTransfers.set(tid, req.ref);
            const t0 = performance.now();
            client.receive({
              type: 'chat_media_fetch_accepted',
              id: generateId(),
              timestamp: now(),
              sessionId: SID,
              requestId: req.id,
              transferId: tid,
              mediaType: f.mediaType,
              byteLength: f.bytes.length,
              width: f.width,
              height: f.height,
              digest: f.digest,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            });
            longestSyncMs = Math.max(longestSyncMs, performance.now() - t0);
          } else if (req.type === 'chat_media_fetch_read') {
            const ref = activeTransfers.get(req.transferId);
            const f = ref ? files.get(ref) : undefined;
            if (!f) return;
            const start = req.seq * CHAT_MEDIA_LIMITS.chunkBytes;
            const part = f.bytes.subarray(start, Math.min(f.bytes.length, start + CHAT_MEDIA_LIMITS.chunkBytes));
            const encoded = b64u(part);
            if (ref === 'big-png') chunkCount++;
            setTimeout(() => {
              const t0 = performance.now();
              client.receive({
                type: 'chat_media_fetch_chunk',
                id: generateId(),
                timestamp: now(),
                sessionId: SID,
                requestId: req.id,
                transferId: req.transferId,
                seq: req.seq,
                data: encoded,
              });
              longestSyncMs = Math.max(longestSyncMs, performance.now() - t0);
            }, 0);
          }
        });
        return true;
      },
    },
    {
      onItems: (sid, update) => store.applyItems(HOST, sid, update),
      onFetchStatus: (sid, ref, status) => store.applyFetchStatus(HOST, sid, ref, status),
      onFetched: (sid, fetched) => {
        const t0 = performance.now();
        void store.applyFetched(HOST, sid, fetched);
        longestSyncMs = Math.max(longestSyncMs, performance.now() - t0);
      },
    },
    { budget: store.budget },
  );
  store.attachClient(HOST, client);
  client.hello({ sessionId: null, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY] }, null, GEN);
  client.hello(
    { sessionId: SID, protocolVersion: 1, capabilities: [CHAT_MEDIA_CAPABILITY], attachState: 'attached' },
    BINDING,
    GEN,
  );
  const loadId = generateId();
  client.noteTranscriptLoad(SID, loadId);
  const announced: ChatMediaItem[] = [...files.entries()].map(([ref, f]) => ({
    ref,
    entryUuid: `entry-${ref}`,
    at: now(),
    origin: 'tool',
    mediaType: f.mediaType,
    byteLength: f.bytes.length,
    width: f.width,
    height: f.height,
    afterEntryUuid: 'step-1',
  }));
  client.receive({
    type: 'chat_media_items',
    id: generateId(),
    timestamp: now(),
    sessionId: SID,
    requestId: loadId,
    items: announced,
    final: true,
    more: false,
  });

  const waitRef = async (ref: string) => {
    store.loadNow(SID, ref);
    const deadline = Date.now() + 30_000;
    while (true) {
      const phase = store.getItem(SID, ref)?.phase;
      if (phase && phase !== 'idle' && phase !== 'loading') return phase;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${ref}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const pngPhase = await waitRef('real-png');
  const jpegPhase = await waitRef('real-jpeg');
  const corruptPhase = await waitRef('corrupt-png');
  // Reset longestSyncMs right before the 10 MiB transfer so we measure 10 MiB specifically.
  longestSyncMs = 0;
  chunkCount = 0;
  const bigPhase = await waitRef('big-png');

  const checkImg = async (url: string | null) => {
    if (!url) return false;
    const img = new Image();
    img.src = url;
    await img.decode();
    return img.naturalWidth > 0 && img.naturalHeight > 0;
  };
  const pngOk = pngPhase === 'ready' && (await checkImg(store.getItem(SID, 'real-png')?.url ?? null));
  const jpegOk = jpegPhase === 'ready' && (await checkImg(store.getItem(SID, 'real-jpeg')?.url ?? null));
  store.forgetSession(SID);
  return {
    pngOk,
    jpegOk,
    corruptPhase,
    bigPhase,
    bigByteLength: bigBytes.length,
    longestSyncMs: Number(longestSyncMs.toFixed(2)),
    chunkCount,
    finalUrlCount: store.urlCount,
  };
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
  more: {
    origin?: 'person' | 'tool' | 'agent';
    entryUuid?: string;
    loadingSince?: number | null;
    omitAnnouncedSize?: boolean;
  } = {},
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
      ...(more.omitAnnouncedSize ? {} : { width: drawn.width, height: drawn.height }),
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
  if (kind === 'loading' || kind === 'unsized') {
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
  const [viewMode, setViewMode] = useState<'previews' | 'line'>(state === 'line' ? 'line' : 'previews');

  useEffect(() => {
    if (state === 'browser-decode') {
      void runBrowserDecodeSuite().then((result) => {
        Object.assign(window, { __browserDecodeResult: result });
        document.documentElement.dataset['ready'] = 'true';
      });
      return;
    }

    const urls: string[] = [];
    void (async () => {
      const make = async (i: number) => {
        const d = await drawBlob(i);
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
        Object.assign(window, {
          __resolveOneLine: (ref: string) => {
            const idx = Number(ref.replace('shot-', ''));
            const d = drawn[idx];
            if (!d) return;
            setSessionMedia((prev) => {
              if (!prev) return prev;
              const target = prev.items.find((v) => v.ref === ref);
              if (!target || target.phase === 'ready') return prev;
              return {
                ...prev,
                items: prev.items.map((v) =>
                  v.ref === ref ? { ...v, phase: 'ready', url: d.url } : v,
                ),
              };
            });
          },
        });
      } else if (state === 'nine' || state === 'fourteen') {
        const total = state === 'fourteen' ? 14 : 9;
        const drawn = await Promise.all(Array.from({ length: total }, (_, i) => make(i)));
        items = drawn.map((d, i) => viewItem(`shot-${i}`, 't2', 'ready', d));
        hasMore = true;
      } else if (state === 'loading') {
        const readyAfter = await make(0);
        items = [
          viewItem(
            'load-quiet',
            't1',
            'loading',
            { url: null, width: 1280, height: 720 },
            { loadingSince: performance.now() + 60_000 },
          ),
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
      } else if (state === 'unsized') {
        const wide = await make(3); // 1400x560
        items = [
          viewItem(
            'unsized-1',
            't1',
            'loading',
            { url: null, width: 0, height: 0 },
            { loadingSince: performance.now() + 60_000, omitAnnouncedSize: true },
          ),
        ];
        Object.assign(window, {
          __finishUnsized: () => {
            setSessionMedia((prev) =>
              prev
                ? {
                    ...prev,
                    items: prev.items.map((v) =>
                      v.ref === 'unsized-1'
                        ? { ...v, phase: 'ready', url: wide.url, width: wide.width, height: wide.height }
                        : v,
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
          viewItem('strip-0', 't5', 'ready', ok),
          viewItem(
            'strip-1',
            't5',
            'loading',
            { url: null, width: 640, height: 640 },
            { loadingSince: performance.now() - 2_000 },
          ),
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

  const handleVisible = useCallback(() => {}, []);
  const handleLoad = useCallback((ref: string) => {
    const resolveOneLine = (window as unknown as { __resolveOneLine?: (r: string) => void })
      .__resolveOneLine;
    resolveOneLine?.(ref);
  }, []);
  const handleRetry = useCallback((ref: string) => {
    const resolveOneLine = (window as unknown as { __resolveOneLine?: (r: string) => void })
      .__resolveOneLine;
    resolveOneLine?.(ref);
  }, []);
  const handleLoadOlder = useCallback(() => {
    setSessionMedia((prev) => (prev ? { ...prev, loadingMore: true } : prev));
  }, []);

  if (state === 'browser-decode') {
    return <div id="browser-decode-root" />;
  }

  return (
    <div className="h-full">
      <ChatView
        session={SESSION}
        messages={messages}
        composerReadiness={{ status: 'ready', path: 'unified', routeMode: 'direct' } as ComposerReadiness}
        onSend={() => true}
        onAnswer={() => {}}
        chatMedia={{
          view: viewMode,
          session: sessionMedia,
          onVisible: handleVisible,
          onLoad: handleLoad,
          onRetry: handleRetry,
          onLoadOlder: handleLoadOlder,
        }}
      />
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
