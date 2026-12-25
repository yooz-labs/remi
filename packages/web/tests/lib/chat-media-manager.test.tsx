/**
 * Tests Decision C through real `useConnectionManager` (without calling `ChatMediaClient` directly):
 * leaving, removing, and rotating a session BEFORE any `chat_media_items` frame arrives (no store
 * entry yet) must close the route on the protocol client so late load/live frames create no state.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaItem,
  type UUID,
  createHelloAck,
  createSessionRotated,
  encodeChatMediaFrame,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import { startAppClient } from '../helpers/app-client';

const SESSION_A = '00112233-4455-7677-8899-aabbccddeeff' as UUID;
const BINDING_A = '11112233-4455-7677-8899-aabbccddeeff' as UUID;
const BINDING_A2 = '22222233-4455-7677-8899-aabbccddeeff' as UUID;

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const server of servers.splice(0)) server.stop(true);
});

function makeItem(ref: string): ChatMediaItem {
  return {
    ref,
    entryUuid: '00000002-4455-4677-8899-aabbccddeeff',
    at: '2026-12-24T12:00:00.000Z',
    origin: 'tool',
    mediaType: 'image/png',
    byteLength: 100,
    width: 100,
    height: 100,
    afterEntryUuid: '00000001-4455-4677-8899-aabbccddeeff',
  };
}

async function startDirectFakeDaemon() {
  let socket: { send: (text: string) => void } | null = null;
  let lastLoadRequestId: string | null = null;
  const loadReceived = Promise.withResolvers<string>();

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response('ok');
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type?: string; id?: string };
        if (msg.type === 'hello') {
          ws.send(
            serialize(
              createHelloAck('1.0.0', SESSION_A, {
                binding: {
                  identity: { harness: 'claude', harnessSessionId: BINDING_A },
                  transcriptPath: null,
                },
                attachState: 'attached',
                capabilities: [CHAT_MEDIA_CAPABILITY],
              }),
            ),
          );
        } else if (msg.type === 'transcript_load_request' && msg.id) {
          lastLoadRequestId = msg.id;
          loadReceived.resolve(msg.id);
        }
      },
    },
  });
  servers.push(server);

  const app = await startAppClient(null, false);
  cleanups.push(() => app.stop());
  const port = server.port;
  if (port === undefined) throw new Error('Expected server port');
  const connId = app.direct(port);
  await app.until(
    () => app.connections.find((c) => c.connectionId === connId)?.status === 'connected',
    'direct connection connected',
  );
  // Request transcript load for SESSION_A so ChatMediaClient records an openLoad,
  // while ChatMediaStore STILL has NO session entry yet (zero media frames received).
  expect(app.now().manager.requestTranscriptLoad(connId, SESSION_A)).toBe(true);
  const loadId = await loadReceived.promise;
  expect(lastLoadRequestId as string | null).toBe(loadId);
  expect(app.now().manager.chatMedia.get(SESSION_A)).toBeUndefined();

  const sendLateFrames = (requestId: string | null, ref: string) => {
    socket?.send(
      encodeChatMediaFrame({
        type: 'chat_media_items',
        id: generateId(),
        timestamp: now(),
        sessionId: SESSION_A,
        requestId,
        items: [makeItem(ref)],
        final: true,
        more: false,
      }),
    );
  };

  return { app, connId, loadId, socket: () => socket, sendLateFrames };
}

describe('useConnectionManager chat_media lifecycle without a store entry', () => {
  test('leaving a session before its first media frame closes the route so late load and live frames create no store state', async () => {
    const { app, loadId, sendLateFrames } = await startDirectFakeDaemon();

    // No store entry exists for SESSION_A; leaving must still reach ChatMediaClient!
    app.now().manager.leaveChatMediaSession(SESSION_A);

    sendLateFrames(loadId, 'late-after-leave');
    sendLateFrames(null, 'live-while-left');
    await Bun.sleep(40);
    expect(app.now().manager.chatMedia.get(SESSION_A)).toBeUndefined();

    // Re-entering re-opens the route for new live frames while still ignoring the closed load.
    app.now().manager.enterChatMediaSession(SESSION_A);
    sendLateFrames(loadId, 'still-stale-load');
    await Bun.sleep(30);
    expect(app.now().manager.chatMedia.get(SESSION_A)).toBeUndefined();

    sendLateFrames(null, 'fresh-live-after-enter');
    await app.until(
      () => app.now().manager.chatMedia.get(SESSION_A)?.items.some((v) => v.ref === 'fresh-live-after-enter'),
      'fresh live image after re-entering',
    );
  });

  test('forgetting a session before its first media frame closes the route so late frames create no store state', async () => {
    const { app, loadId, sendLateFrames } = await startDirectFakeDaemon();

    app.now().manager.forgetChatMediaSession(SESSION_A);
    sendLateFrames(loadId, 'late-after-forget');
    sendLateFrames(null, 'live-after-forget');
    await Bun.sleep(40);
    expect(app.now().manager.chatMedia.get(SESSION_A)).toBeUndefined();
  });

  test('rotating a session before its first media frame (even without composerRoutes) closes the open load', async () => {
    const { app, loadId, socket, sendLateFrames } = await startDirectFakeDaemon();

    // Send real session_rotated wire frame before any media frame arrived.
    socket()?.send(serialize(createSessionRotated(SESSION_A, BINDING_A2, undefined, 'clear', BINDING_A)));
    await Bun.sleep(30);

    // Late frame for the pre-rotation open load must be dropped!
    sendLateFrames(loadId, 'late-before-rotation');
    await Bun.sleep(40);
    expect(app.now().manager.chatMedia.get(SESSION_A)).toBeUndefined();
  });
});
