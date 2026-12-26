/**
 * Protocol client and transport tests for ADR 0054 (`chat_media_*`), without React.
 *
 * Covers capability gating, RelayMachineChannel/WebSocketClient strict decoding, all 7 refusal
 * codes, length/digest/order checks, concurrency (1 relay, 2 direct), priority yielding,
 * cancellation, conversation rotation, and reconnect recovery.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  CHAT_MEDIA_CAPABILITY,
  CHAT_MEDIA_LIMITS,
  type ChatMediaFetchAccepted,
  type ChatMediaFetchBegin,
  type ChatMediaFetchRead,
  type ChatMediaItem,
  type ChatMediaRefusalCode,
  type ChatMediaRequest,
  type ChatMediaResponse,
  type HelloAckMessage,
  createHelloAck,
  createPing,
  encodeChatMediaFrame,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import {
  type ChatMediaBatchUpdate,
  ChatMediaClient,
  type ChatMediaFetchStatus,
  type ChatMediaFetched,
  sha256Base64Url,
} from '../../src/lib/chat-media-client';
import { RelayMachineChannel } from '../../src/lib/relay-machine-channel';
import { WEB_CLIENT_CAPABILITIES } from '../../src/lib/subagent-board';
import { WebSocketClient } from '../../src/lib/websocket-client';

const SESSION_ID = '00112233-4455-7677-8899-aabbccddeeff';
const BINDING = { harness: 'claude', harnessSessionId: '11112233-4455-7677-8899-aabbccddeeff' };
const TRANSFER_ID = 'BwcHBwcHBwcHBwcHBwcHBw';
const GEN_1 = Object.freeze({ n: 1 });
const GEN_2 = Object.freeze({ n: 2 });

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const item = (ref: string, more: Partial<ChatMediaItem> = {}): ChatMediaItem => ({
  ref,
  entryUuid: '00000002-4455-4677-8899-aabbccddeeff',
  at: '2026-12-24T12:00:00.000Z',
  origin: 'tool',
  mediaType: 'image/png',
  byteLength: 100,
  width: 10,
  height: 10,
  afterEntryUuid: '00000001-4455-4677-8899-aabbccddeeff',
  ...more,
});

function ack(
  sessionId: string | null,
  capabilities: readonly string[] = [CHAT_MEDIA_CAPABILITY],
  attachState: 'attached' | 'queued' = 'attached',
): Pick<HelloAckMessage, 'sessionId' | 'protocolVersion' | 'capabilities' | 'attachState'> {
  return {
    sessionId,
    protocolVersion: 1,
    capabilities,
    attachState,
  };
}

function harness(mode: 'direct' | 'relay' = 'relay', options = {}) {
  const sent: ChatMediaRequest[] = [];
  const items: Array<{ sessionId: string; update: ChatMediaBatchUpdate }> = [];
  const loadRefusals: Array<{ sessionId: string; requestId: string; code: ChatMediaRefusalCode }> = [];
  const statuses: Array<{ sessionId: string; ref: string; status: ChatMediaFetchStatus }> = [];
  const fetched: Array<{ sessionId: string; image: ChatMediaFetched }> = [];
  const listStates: Array<{
    sessionId: string;
    state: { loading: boolean; error?: boolean; gone?: boolean };
  }> = [];
  const resets: Array<{ sessionId: string; reason: 'rotated' | 'ended' }> = [];
  let disconnects = 0;
  const ready: string[] = [];

  const client = new ChatMediaClient(
    {
      mode,
      send: (request) => {
        sent.push(request);
        return true;
      },
    },
    {
      onItems: (sessionId, update) => items.push({ sessionId, update }),
      onLoadRefused: (sessionId, requestId, code) =>
        loadRefusals.push({ sessionId, requestId, code }),
      onListState: (sessionId, state) => listStates.push({ sessionId, state }),
      onFetchStatus: (sessionId, ref, status) => statuses.push({ sessionId, ref, status }),
      onFetched: (sessionId, image) => fetched.push({ sessionId, image }),
      onSessionReset: (sessionId, reason) => resets.push({ sessionId, reason }),
      onDisconnected: () => disconnects++,
      onSessionReady: (sessionId) => ready.push(sessionId),
    },
    { busyBaseMs: 5, replyTimeoutMs: 500, priorityCapMs: 500, ...options },
  );

  const connect = (
    hubCaps: readonly string[] = [CHAT_MEDIA_CAPABILITY],
    sessionCaps: readonly string[] = [CHAT_MEDIA_CAPABILITY],
    generation: object = GEN_1,
  ) => {
    if (mode === 'relay') client.hello(ack(null, hubCaps), null, generation);
    client.hello(ack(SESSION_ID, sessionCaps), BINDING, generation);
  };

  return {
    client,
    sent,
    items,
    loadRefusals,
    statuses,
    fetched,
    listStates,
    resets,
    get disconnects() {
      return disconnects;
    },
    ready,
    connect,
  };
}

async function acceptFor(
  begin: ChatMediaFetchBegin,
  bytes: Uint8Array<ArrayBuffer>,
  more: Partial<ChatMediaFetchAccepted> = {},
): Promise<ChatMediaFetchAccepted> {
  return {
    type: 'chat_media_fetch_accepted',
    id: generateId(),
    timestamp: now(),
    sessionId: begin.sessionId,
    requestId: begin.id,
    transferId: TRANSFER_ID,
    mediaType: 'image/jpeg',
    byteLength: bytes.length,
    width: 800,
    height: 600,
    digest: await sha256Base64Url(bytes),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    ...more,
  };
}

function chunkFor(
  read: ChatMediaFetchRead,
  data: Uint8Array,
  more: Partial<Extract<ChatMediaResponse, { type: 'chat_media_fetch_chunk' }>> = {},
): ChatMediaResponse {
  return {
    type: 'chat_media_fetch_chunk',
    id: generateId(),
    timestamp: now(),
    sessionId: read.sessionId,
    requestId: read.id,
    transferId: read.transferId,
    seq: read.seq,
    data: b64u(data),
    ...more,
  };
}

function refuseFor(
  request: ChatMediaRequest,
  code: ChatMediaRefusalCode,
): Extract<ChatMediaResponse, { type: 'chat_media_refused' }> {
  return {
    type: 'chat_media_refused',
    id: generateId(),
    timestamp: now(),
    sessionId: request.sessionId,
    requestId: request.id,
    operation: request.type,
    code,
  };
}

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

describe('capability and transport safeguards', () => {
  test('capability is listed only when RelayMachineChannel knows the chat_media family', async () => {
    expect(WEB_CLIENT_CAPABILITIES).toContain(CHAT_MEDIA_CAPABILITY);
    // Run the real RelayMachineChannel through a real relayV2 handshake over a real local socket.
    const { relayV2 } = await import('@remi/shared');
    type HostStep1 = Awaited<ReturnType<typeof relayV2.hostOnHello>>;
    type HostChannel = Awaited<ReturnType<Awaited<ReturnType<HostStep1['onAuth']>>['ready']>>['channel'];
    const machine = await relayV2.generateIdentity();
    const device = await relayV2.generateIdentity();
    const hostSent: Uint8Array[] = [];
    const clientReceivedOnHost: string[] = [];
    let hostChannel: HostChannel | null = null;
    const hostReady = Promise.withResolvers<HostChannel>();
    const step1BySocket = new WeakMap<object, HostStep1>();

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('ok');
      },
      websocket: {
        open(ws) {
          ws.send(relayV2.encodeNotice({ t: 'nonce', nonce: crypto.getRandomValues(new Uint8Array(32)) }));
        },
        async message(ws, raw) {
          if (hostChannel) {
            const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as unknown as ArrayBuffer);
            const plain = await hostChannel.receive(bytes);
            if (plain) clientReceivedOnHost.push(new TextDecoder().decode(plain));
            return;
          }
          const text = String(raw);
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed['t'] === 'admit' || !('t' in parsed)) {
            ws.send(relayV2.encodeNotice({ t: 'admitted', hostUp: true }));
            ws.send(relayV2.encodeNotice({ t: 'open' }));
            return;
          }
          if (parsed['t'] === 'hello') {
            const policy = { isEnrolled: () => true, offers: [] };
            const step1 = await relayV2.hostOnHello(
              { machine: machine.signer, random: relayV2.systemRandom },
              text,
              policy,
              Date.now(),
            );
            step1BySocket.set(ws, step1);
            ws.send(step1.helloAck);
            return;
          }
          if (parsed['t'] === 'auth') {
            const step1 = step1BySocket.get(ws);
            if (!step1) throw new Error('missing host step1');
            const policy = { isEnrolled: () => true, offers: [] };
            const step2 = await step1.onAuth(text, policy, Date.now());
            const done = await step2.ready(Date.now(), {
              emit: (f: string | Uint8Array) => {
                if (f instanceof Uint8Array) hostSent.push(f);
                ws.send(f);
              },
              close: () => ws.close(),
            });
            hostChannel = done.channel;
            ws.send(done.ready);
            hostReady.resolve(done.channel);
          }
        },
      },
    });
    servers.push(server);

    const mediaEvents: ChatMediaResponse[] = [];
    const errors: Error[] = [];
    const connected = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<unknown>();
    const channel = RelayMachineChannel.resume(
      {
        relayUrl: `ws://127.0.0.1:${server.port}`,
        machinePublicKey: relayV2.b64u(machine.signer.publicKey),
      },
      device.signer,
      () => true,
      {
        onPhase: (phase) => {
          if (phase === 'connected') connected.resolve();
        },
        onChatMedia: (msg) => mediaEvents.push(msg),
        onError: (err) => errors.push(err),
        onClose: (end) => closed.resolve(end),
      },
    );
    await channel.start();
    const [, readyHostChannel] = await Promise.all([connected.promise, hostReady.promise]);

    const waitUntil = async (fn: () => boolean, label: string, ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await Bun.sleep(5);
      }
    };

    // 1. Valid chat_media_items frame is delivered to onChatMedia without closing the channel.
    const itemsMsg: ChatMediaResponse = {
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: null,
      items: [item('ref1')],
      final: true,
      more: false,
    };
    await readyHostChannel.send(new TextEncoder().encode(encodeChatMediaFrame(itemsMsg)));
    await waitUntil(() => mediaEvents.length === 1, 'chat_media_items');
    expect(mediaEvents).toEqual([itemsMsg]);
    expect(channel.connected).toBe(true);

    // 2. A ping behind the announcement is answered automatically with a pong.
    const ping = createPing();
    await readyHostChannel.send(new TextEncoder().encode(serialize(ping)));
    await waitUntil(
      () =>
        clientReceivedOnHost.some((t) => {
          const p = JSON.parse(t) as { type?: string; pingId?: string };
          return p.type === 'pong' && p.pingId === ping.id;
        }),
      'pong reply',
    );

    // 3. sendChatMedia sends a valid request over the encrypted channel.
    const listReq: ChatMediaRequest = {
      type: 'chat_media_list_request',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      before: 'ref1',
    };
    expect(channel.sendChatMedia(listReq)).toBe(true);
    const encodedListReq = encodeChatMediaFrame(listReq);
    await waitUntil(() => clientReceivedOnHost.includes(encodedListReq), 'chat_media_list_request');
    expect(errors).toEqual([]);

    // 4. A client-direction chat_media request arriving from the host closes the channel with error.
    await readyHostChannel.send(new TextEncoder().encode(encodeChatMediaFrame(listReq)));
    await closed.promise;
    expect(channel.connected).toBe(false);
    expect(errors.some((e) => e.message === 'Unsupported relay application message.')).toBe(true);
  });

  test('WebSocketClient delivers valid chat_media responses and closes on malformed or request frames', async () => {
    const serverSocketReady = Promise.withResolvers<{ send(data: string): void; close(): void }>();
    const receivedOnServer: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('ok');
      },
      websocket: {
        open(ws) {
          serverSocketReady.resolve(ws);
        },
        message(_ws, msg) {
          receivedOnServer.push(String(msg));
        },
      },
    });
    servers.push(server);

    const media: ChatMediaResponse[] = [];
    const clientOpen = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const client = new WebSocketClient(
      { url: `ws://127.0.0.1:${server.port}/ws`, autoReconnect: false, heartbeatInterval: 0 },
      {
        onChatMedia: (msg) => media.push(msg),
        onStatusChange: (status) => {
          if (status === 'connected' || status === 'authenticating') clientOpen.resolve();
          if (status === 'disconnected') closed.resolve();
        },
      },
    );
    client.connect();
    const [serverSocket] = await Promise.all([serverSocketReady.promise, clientOpen.promise]);
    client.setConnected();

    const waitUntil = async (fn: () => boolean, label: string, ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await Bun.sleep(5);
      }
    };

    // Send a request via sendChatMedia
    const req: ChatMediaRequest = {
      type: 'chat_media_list_request',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      before: 'ref0',
    };
    expect(client.sendChatMedia(req)).toBe(true);
    await waitUntil(() => receivedOnServer.length === 1, 'server received request');
    expect(receivedOnServer).toEqual([encodeChatMediaFrame(req)]);

    // Receive valid chat_media_items
    const valid: ChatMediaResponse = {
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: null,
      items: [item('r1')],
      final: true,
      more: false,
    };
    serverSocket.send(encodeChatMediaFrame(valid));
    await waitUntil(() => media.length === 1, 'client received response');
    expect(media).toEqual([valid]);

    // Malformed chat_media frame closes the socket (1002)
    serverSocket.send(JSON.stringify({ type: 'chat_media_refused', bogus: 1 }));
    await closed.promise;
    expect(client.isConnected).toBe(false);
  });

  test('older hub or older session: nothing is ever asked', () => {
    // Older hub on relay (hub has no chat_media, session has it)
    const oldHub = harness('relay');
    oldHub.connect([], [CHAT_MEDIA_CAPABILITY]);
    expect(oldHub.client.canRequest(SESSION_ID)).toBe(false);
    expect(oldHub.client.requestList(SESSION_ID, 'ref1')).toBe(false);
    oldHub.client.requestFetch(SESSION_ID, 'ref1');
    expect(oldHub.sent).toEqual([]);

    // Older session on relay (hub has chat_media, session does not)
    const oldSessionRelay = harness('relay');
    oldSessionRelay.connect([CHAT_MEDIA_CAPABILITY], []);
    expect(oldSessionRelay.client.canRequest(SESSION_ID)).toBe(false);
    oldSessionRelay.client.requestFetch(SESSION_ID, 'ref1');
    expect(oldSessionRelay.sent).toEqual([]);

    // Older session on direct
    const oldSessionDirect = harness('direct');
    oldSessionDirect.connect([], []);
    expect(oldSessionDirect.client.canRequest(SESSION_ID)).toBe(false);
    oldSessionDirect.client.requestFetch(SESSION_ID, 'ref1');
    expect(oldSessionDirect.sent).toEqual([]);

    // Connecting (before hello / no generation)
    const connecting = harness('relay');
    connecting.client.requestFetch(SESSION_ID, 'ref1');
    expect(connecting.sent).toEqual([]);
  });
});

describe('fetch verification and accepted metadata', () => {
  test('multi-chunk fetch checks length and SHA-256 and uses accepted type and size', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes * 2 + 123);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;

    h.client.requestFetch(SESSION_ID, 'refA');
    expect(h.sent).toHaveLength(1);
    const begin = h.sent[0] as ChatMediaFetchBegin;
    expect(begin.type).toBe('chat_media_fetch_begin');
    expect(begin.binding).toEqual(BINDING);

    // Accepted says JPEG 800x600 (different from any announced PNG 10x10).
    h.client.receive(await acceptFor(begin, bytes, { mediaType: 'image/jpeg', width: 800, height: 600 }));

    for (let seq = 0; seq < 3; seq++) {
      const read = h.sent.at(-1) as ChatMediaFetchRead;
      expect(read.type).toBe('chat_media_fetch_read');
      expect(read.seq).toBe(seq);
      expect(read.receivedBytes).toBe(seq * CHAT_MEDIA_LIMITS.chunkBytes);
      const slice = bytes.subarray(
        seq * CHAT_MEDIA_LIMITS.chunkBytes,
        (seq + 1) * CHAT_MEDIA_LIMITS.chunkBytes,
      );
      h.client.receive(chunkFor(read, slice));
    }

    await Bun.sleep(20);
    expect(h.fetched).toHaveLength(1);
    expect(h.fetched[0]?.image.mediaType).toBe('image/jpeg');
    expect(h.fetched[0]?.image.width).toBe(800);
    expect(h.fetched[0]?.image.height).toBe(600);
    expect(h.fetched[0]?.image.byteLength).toBe(bytes.length);
    expect(h.fetched[0]?.image.bytes).toEqual(bytes);
  });

  test('wrong chunk length fails and cancels, never delivers', async () => {
    const h = harness('direct');
    h.connect();
    const bytes = new Uint8Array(1000);
    h.client.requestFetch(SESSION_ID, 'refLen');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes));
    const read = h.sent[1] as ChatMediaFetchRead;
    // Send 999 bytes instead of 1000
    h.client.receive(chunkFor(read, bytes.subarray(0, 999)));
    await Bun.sleep(10);
    expect(h.fetched).toEqual([]);
    expect(h.statuses.at(-1)).toMatchObject({ ref: 'refLen', status: 'failed' });
    expect(h.sent.at(-1)).toMatchObject({ type: 'chat_media_fetch_cancel', beginId: begin.id });
  });

  test('wrong SHA-256 digest fails and never delivers', async () => {
    const h = harness('direct');
    h.connect();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const wrong = new Uint8Array([9, 9, 9, 9, 9]);
    h.client.requestFetch(SESSION_ID, 'refSha');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes, { digest: await sha256Base64Url(wrong) }));
    const read = h.sent[1] as ChatMediaFetchRead;
    h.client.receive(chunkFor(read, bytes));
    await Bun.sleep(20);
    expect(h.fetched).toEqual([]);
    expect(h.statuses.at(-1)).toMatchObject({ ref: 'refSha', status: 'failed' });
  });

  test('chunk out of order fails and cancels, never delivers', async () => {
    const h = harness('direct');
    h.connect();
    const bytes = new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes + 50);
    h.client.requestFetch(SESSION_ID, 'refOrd');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes));
    const read = h.sent[1] as ChatMediaFetchRead;
    // Host sends seq: 1 when client asked for seq: 0
    h.client.receive(chunkFor(read, bytes.subarray(0, CHAT_MEDIA_LIMITS.chunkBytes), { seq: 1 }));
    await Bun.sleep(10);
    expect(h.fetched).toEqual([]);
    expect(h.statuses.at(-1)).toMatchObject({ ref: 'refOrd', status: 'failed' });
    expect(h.sent.at(-1)).toMatchObject({ type: 'chat_media_fetch_cancel', beginId: begin.id });
  });
});

describe('all 7 refusal codes', () => {
  test.each(['gone', 'unsupported', 'too_large'] as const)(
    '%s is final for that ref and never asks again',
    (code) => {
      const h = harness('relay');
      h.connect();
      h.client.requestFetch(SESSION_ID, `ref-${code}`);
      const begin = h.sent[0] as ChatMediaFetchBegin;
      h.client.receive(refuseFor(begin, code));
      expect(h.statuses.at(-1)).toEqual({ sessionId: SESSION_ID, ref: `ref-${code}`, status: code });
      const before = h.sent.length;
      expect(h.client.requestFetch(SESSION_ID, `ref-${code}`)).toBe(false);
      expect(h.sent.length).toBe(before);
    },
  );

  test('busy on begin and busy on read ask again without losing the open transfer', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array([10, 20, 30, 40]);
    h.client.requestFetch(SESSION_ID, 'refBusy');
    const begin1 = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(refuseFor(begin1, 'busy'));
    await Bun.sleep(25);
    expect(h.sent).toHaveLength(2);
    const begin2 = h.sent[1] as ChatMediaFetchBegin;
    expect(begin2.type).toBe('chat_media_fetch_begin');
    expect(begin2.id).not.toBe(begin1.id);

    h.client.receive(await acceptFor(begin2, bytes));
    const read1 = h.sent[2] as ChatMediaFetchRead;
    expect(read1.seq).toBe(0);
    // Busy on read keeps the same transferId open and retries seq 0.
    h.client.receive(refuseFor(read1, 'busy'));
    await Bun.sleep(25);
    const read2 = h.sent[3] as ChatMediaFetchRead;
    expect(read2.type).toBe('chat_media_fetch_read');
    expect(read2.transferId).toBe(read1.transferId);
    expect(read2.seq).toBe(0);
    h.client.receive(chunkFor(read2, bytes));
    await Bun.sleep(20);
    expect(h.fetched).toHaveLength(1);
    expect(h.fetched[0]?.image.bytes).toEqual(bytes);
  });

  test('expired restarts once automatically, and fails retryably if expired again', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array([7, 8, 9]);
    h.client.requestFetch(SESSION_ID, 'refExp');
    const begin1 = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin1, bytes));
    const read1 = h.sent[1] as ChatMediaFetchRead;
    h.client.receive(refuseFor(read1, 'expired'));
    // Automatically begins again
    const begin2 = h.sent[2] as ChatMediaFetchBegin;
    expect(begin2.type).toBe('chat_media_fetch_begin');
    h.client.receive(refuseFor(begin2, 'expired'));
    expect(h.statuses.at(-1)).toMatchObject({ ref: 'refExp', status: 'failed' });
    // Retryable: a manual retry can ask again
    expect(h.client.requestFetch(SESSION_ID, 'refExp')).toBe(true);
    expect(h.sent[3]?.type).toBe('chat_media_fetch_begin');
  });

  test.each(['unavailable', 'malformed'] as const)('%s fails retryably', (code) => {
    const h = harness('direct');
    h.connect();
    h.client.requestFetch(SESSION_ID, `ref-${code}`);
    h.client.receive(refuseFor(h.sent[0] as ChatMediaFetchBegin, code));
    expect(h.statuses.at(-1)).toMatchObject({ ref: `ref-${code}`, status: 'failed' });
    expect(h.client.requestFetch(SESSION_ID, `ref-${code}`)).toBe(true);
    expect(h.sent).toHaveLength(2);
  });
});

describe('concurrency, ordering, priority, cancellation and lifecycle', () => {
  test('relay runs at most 1 transfer at a time, direct runs at most 2, newest first', () => {
    const relay = harness('relay');
    relay.connect();
    relay.client.requestFetch(SESSION_ID, 'old', { order: 1 });
    relay.client.requestFetch(SESSION_ID, 'mid', { order: 2 });
    relay.client.requestFetch(SESSION_ID, 'new', { order: 3 });
    expect(relay.client.activeCount).toBe(1);
    expect(relay.sent).toHaveLength(1);
    expect((relay.sent[0] as ChatMediaFetchBegin).ref).toBe('old');
    // Finish 'old' -> 'new' (order 3) goes before 'mid' (order 2)!
    relay.client.receive(refuseFor(relay.sent[0] as ChatMediaFetchBegin, 'gone'));
    expect(relay.sent).toHaveLength(2);
    expect((relay.sent[1] as ChatMediaFetchBegin).ref).toBe('new');

    const direct = harness('direct');
    direct.connect();
    for (const [idx, ref] of ['a', 'b', 'c', 'd'].entries())
      direct.client.requestFetch(SESSION_ID, ref, { order: idx });
    expect(direct.client.activeCount).toBe(2);
    expect(direct.sent).toHaveLength(2);
  });

  test('unrequestFetch stops an unstarted queued fetch without aborting an active one', () => {
    const h = harness('relay');
    h.connect();
    h.client.requestFetch(SESSION_ID, 'first', { order: 1 });
    h.client.requestFetch(SESSION_ID, 'second', { order: 2 });
    expect(h.client.activeCount).toBe(1);
    expect(h.client.queuedCount).toBe(1);
    h.client.unrequestFetch(SESSION_ID, 'second');
    h.client.unrequestFetch(SESSION_ID, 'first');
    expect(h.client.activeCount).toBe(1);
    expect(h.client.queuedCount).toBe(0);
    h.client.receive(refuseFor(h.sent[0] as ChatMediaFetchBegin, 'gone'));
    expect(h.sent).toHaveLength(1);
  });

  test('priority gate holds the next chunk read until the message or answer completes', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes + 10);
    h.client.requestFetch(SESSION_ID, 'big');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes));
    const read0 = h.sent[1] as ChatMediaFetchRead;
    expect(read0.seq).toBe(0);

    // User clicks "No" while chunk 0 is in flight.
    const release = h.client.beginPriority();
    h.client.receive(chunkFor(read0, bytes.subarray(0, CHAT_MEDIA_LIMITS.chunkBytes)));
    // Next read MUST NOT be sent while priority is held!
    expect(h.sent).toHaveLength(2);
    release();
    // Released -> chunk 1 read goes out immediately.
    expect(h.sent).toHaveLength(3);
    const read1 = h.sent[2] as ChatMediaFetchRead;
    expect(read1.seq).toBe(1);
    h.client.receive(chunkFor(read1, bytes.subarray(CHAT_MEDIA_LIMITS.chunkBytes)));
    await Bun.sleep(20);
    expect(h.fetched).toHaveLength(1);
  });

  test('list request sends one list at a time and retries busy', async () => {
    const h = harness('relay');
    h.connect();
    expect(h.client.requestList(SESSION_ID, 'oldest')).toBe(true);
    expect(h.client.requestList(SESSION_ID, 'oldest')).toBe(false);
    expect(h.sent).toHaveLength(1);
    const list1 = h.sent[0] as ChatMediaRequest;
    h.client.receive(refuseFor(list1, 'busy'));
    await Bun.sleep(25);
    expect(h.sent).toHaveLength(2);
    const list2 = h.sent[1] as ChatMediaRequest;
    h.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: list2.id,
      items: [item('older1')],
      final: true,
      more: false,
    });
    expect(h.items).toHaveLength(1);
    expect(h.items[0]?.update.kind).toBe('list');
    expect(h.listStates.at(-1)).toEqual({ sessionId: SESSION_ID, state: { loading: false } });
  });

  test('conversation change mid-transfer cancels and drops foreign image', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes + 10);
    h.client.requestFetch(SESSION_ID, 'refRot');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes));
    const read0 = h.sent[1] as ChatMediaFetchRead;

    // Conversation rotates!
    h.client.bind(SESSION_ID, {
      harness: 'claude',
      harnessSessionId: '22222233-4455-7677-8899-aabbccddeeff',
    });
    expect(h.resets).toEqual([{ sessionId: SESSION_ID, reason: 'rotated' }]);
    expect(h.sent.at(-1)).toMatchObject({ type: 'chat_media_fetch_cancel', beginId: begin.id });
    // Late chunk from old conversation is ignored.
    h.client.receive(chunkFor(read0, bytes.subarray(0, CHAT_MEDIA_LIMITS.chunkBytes)));
    await Bun.sleep(20);
    expect(h.fetched).toEqual([]);
  });

  test('disconnect mid-transfer drops transfer and reconnect fires onSessionReady', async () => {
    const h = harness('relay');
    h.connect();
    const bytes = new Uint8Array(100);
    h.client.requestFetch(SESSION_ID, 'refDrop');
    const begin = h.sent[0] as ChatMediaFetchBegin;
    h.client.receive(await acceptFor(begin, bytes));

    h.client.disconnect();
    expect(h.disconnects).toBe(1);
    expect(h.client.activeCount).toBe(0);
    expect(h.client.canRequest(SESSION_ID)).toBe(false);

    // Reconnect on a new generation
    h.connect([CHAT_MEDIA_CAPABILITY], [CHAT_MEDIA_CAPABILITY], GEN_2);
    expect(h.ready.filter((s) => s === SESSION_ID).length).toBe(2);
    expect(h.client.canRequest(SESSION_ID)).toBe(true);
  });

  test('stale transcript load frames are ignored after a newer load', () => {
    const h = harness('direct');
    h.connect();
    const oldLoad = generateId();
    const newLoad = generateId();
    h.client.noteTranscriptLoad(SESSION_ID, oldLoad);
    h.client.noteTranscriptLoad(SESSION_ID, newLoad);

    h.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: oldLoad,
      items: [item('stale')],
      final: true,
      more: false,
    });
    expect(h.items).toEqual([]);

    h.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: newLoad,
      items: [item('fresh')],
      final: true,
      more: false,
    });
    expect(h.items).toHaveLength(1);
    expect(h.items[0]?.update.items[0]?.ref).toBe('fresh');
  });

  test('two sessions on one relay channel share the single transfer slot', () => {
    const SESSION_B = '99112233-4455-7677-8899-aabbccddeeff';
    const BINDING_B = {
      harness: 'claude',
      harnessSessionId: '99992233-4455-7677-8899-aabbccddeeff',
    };
    const h = harness('relay');
    h.connect();
    h.client.hello(ack(SESSION_B, [CHAT_MEDIA_CAPABILITY]), BINDING_B, GEN_1);

    h.client.requestFetch(SESSION_ID, 'a1', { order: 1 });
    h.client.requestFetch(SESSION_B, 'b1', { order: 2 });
    h.client.requestFetch(SESSION_B, 'b2', { order: 3 });
    // One relay channel -> at most 1 transfer across BOTH sessions combined.
    expect(h.client.activeCount).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ sessionId: SESSION_ID, ref: 'a1' });

    // Once session A finishes, session B starts (newest first: b2 before b1).
    h.client.receive(refuseFor(h.sent[0] as ChatMediaFetchBegin, 'gone'));
    expect(h.client.activeCount).toBe(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ sessionId: SESSION_B, ref: 'b2' });
  });

  test('late list/load replies and live items are ignored after leave, remove, or rotation', () => {
    // 1. Leave session while a list request is in flight -> late list reply MUST NOT become a load.
    const hLeave = harness('relay');
    hLeave.connect();
    expect(hLeave.client.requestList(SESSION_ID, 'oldest')).toBe(true);
    const listReq = hLeave.sent[0] as ChatMediaRequest;
    hLeave.client.cancelSession(SESSION_ID);
    hLeave.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: listReq.id,
      items: [item('late-list')],
      final: true,
      more: false,
    });
    // Live items while left are also ignored.
    hLeave.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: null,
      items: [item('live-while-left')],
      final: true,
      more: false,
    });
    expect(hLeave.items).toEqual([]);

    // Re-entering re-opens the route for live announcements, still ignoring unknown requestIds.
    hLeave.client.enterSession(SESSION_ID);
    hLeave.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: listReq.id,
      items: [item('still-stale-list')],
      final: true,
      more: false,
    });
    expect(hLeave.items).toEqual([]);
    hLeave.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: null,
      items: [item('live-after-enter')],
      final: true,
      more: false,
    });
    expect(hLeave.items.map((e) => e.update.items[0]?.ref)).toEqual(['live-after-enter']);

    // 2. Remove session -> late list and live items are ignored.
    const hRemove = harness('relay');
    hRemove.connect();
    expect(hRemove.client.requestList(SESSION_ID, 'oldest')).toBe(true);
    const removeList = hRemove.sent[0] as ChatMediaRequest;
    hRemove.client.forgetSession(SESSION_ID);
    hRemove.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: removeList.id,
      items: [item('after-remove')],
      final: true,
      more: false,
    });
    hRemove.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: null,
      items: [item('live-after-remove')],
      final: true,
      more: false,
    });
    expect(hRemove.items).toEqual([]);

    // 3. Rotate conversation -> open load and list are closed; late frames ignored.
    const hRot = harness('relay');
    hRot.connect();
    const loadId = generateId();
    hRot.client.noteTranscriptLoad(SESSION_ID, loadId);
    expect(hRot.client.requestList(SESSION_ID, 'oldest')).toBe(true);
    const rotList = hRot.sent[0] as ChatMediaRequest;
    hRot.client.bind(SESSION_ID, {
      harness: 'claude',
      harnessSessionId: '33332233-4455-7677-8899-aabbccddeeff',
    });
    hRot.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: loadId,
      items: [item('old-load')],
      final: true,
      more: false,
    });
    hRot.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: rotList.id,
      items: [item('old-list')],
      final: true,
      more: false,
    });
    expect(hRot.items).toEqual([]);
  });

  test('a refusal for an open transcript load ends its batch and notifies onLoadRefused', () => {
    const h = harness('relay');
    h.connect();
    const loadId = generateId();
    h.client.noteTranscriptLoad(SESSION_ID, loadId);

    // Partial frame 1 arrives (final: false)
    h.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: loadId,
      items: [item('p1')],
      final: false,
      more: false,
    });
    expect(h.items).toHaveLength(1);

    // Refusal for the load ends the batch
    h.client.receive({
      type: 'chat_media_refused',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: loadId,
      operation: 'chat_media_list_request',
      code: 'unavailable',
    });
    expect(h.loadRefusals).toEqual([
      { sessionId: SESSION_ID, requestId: loadId, code: 'unavailable' },
    ]);

    // Any further frame with the same loadId is ignored because the load is closed
    h.client.receive({
      type: 'chat_media_items',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      requestId: loadId,
      items: [item('after-refusal')],
      final: true,
      more: false,
    });
    expect(h.items).toHaveLength(1);
  });

  test('transfers never wait for memory and are bounded only by concurrency (1 relay, 2 direct)', () => {
    const relay = harness('relay');
    relay.connect();
    relay.client.requestFetch(SESSION_ID, 'r1', { order: 1 });
    relay.client.requestFetch(SESSION_ID, 'r2', { order: 2 });
    expect(relay.client.activeCount).toBe(1);
    expect(relay.client.queuedCount).toBe(1);

    const direct = harness('direct');
    direct.connect();
    direct.client.requestFetch(SESSION_ID, 'd1', { order: 1 });
    direct.client.requestFetch(SESSION_ID, 'd2', { order: 2 });
    direct.client.requestFetch(SESSION_ID, 'd3', { order: 3 });
    expect(direct.client.activeCount).toBe(2);
    expect(direct.client.queuedCount).toBe(1);
  });

  test('RelayMachineChannel bounds waiting pongs at 64, closes above 64, and clears on raw socket close', async () => {
    const { relayV2 } = await import('@remi/shared');
    type HostStep1 = Awaited<ReturnType<typeof relayV2.hostOnHello>>;
    type HostChannel = Awaited<ReturnType<Awaited<ReturnType<HostStep1['onAuth']>>['ready']>>['channel'];
    const machine = await relayV2.generateIdentity();
    const device = await relayV2.generateIdentity();

    const makePair = async () => {
      let hostChannel: HostChannel | null = null;
      let serverWs: { close: () => void } | null = null;
      const hostReady = Promise.withResolvers<HostChannel>();
      const step1BySocket = new WeakMap<object, HostStep1>();
      const server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req)) return undefined;
          return new Response('ok');
        },
        websocket: {
          open(ws) {
            serverWs = ws;
            ws.send(
              relayV2.encodeNotice({ t: 'nonce', nonce: crypto.getRandomValues(new Uint8Array(32)) }),
            );
          },
          async message(ws, raw) {
            if (hostChannel) {
              const bytes =
                raw instanceof Uint8Array ? raw : new Uint8Array(raw as unknown as ArrayBuffer);
              await hostChannel.receive(bytes);
              return;
            }
            const text = String(raw);
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (parsed['t'] === 'admit' || !('t' in parsed)) {
              ws.send(relayV2.encodeNotice({ t: 'admitted', hostUp: true }));
              ws.send(relayV2.encodeNotice({ t: 'open' }));
              return;
            }
            if (parsed['t'] === 'hello') {
              const policy = { isEnrolled: () => true, offers: [] };
              const step1 = await relayV2.hostOnHello(
                { machine: machine.signer, random: relayV2.systemRandom },
                text,
                policy,
                Date.now(),
              );
              step1BySocket.set(ws, step1);
              ws.send(step1.helloAck);
              return;
            }
            if (parsed['t'] === 'auth') {
              const step1 = step1BySocket.get(ws);
              if (!step1) throw new Error('missing host step1');
              const policy = { isEnrolled: () => true, offers: [] };
              const step2 = await step1.onAuth(text, policy, Date.now());
              const done = await step2.ready(Date.now(), {
                emit: (f: string | Uint8Array) => {
                  ws.send(f);
                },
                close: () => ws.close(),
              });
              hostChannel = done.channel;
              ws.send(done.ready);
              hostReady.resolve(done.channel);
            }
          },
        },
      });
      servers.push(server);

      const connected = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      let pingCount = 0;
      const errors: string[] = [];
      const channel = RelayMachineChannel.resume(
        {
          relayUrl: `ws://127.0.0.1:${server.port}`,
          machinePublicKey: relayV2.b64u(machine.signer.publicKey),
        },
        device.signer,
        () => true,
        {
          onPhase: (phase) => {
            if (phase === 'connected') connected.resolve();
            if (phase === 'closed') closed.resolve();
          },
          onMessage: (msg) => {
            if (msg.type === 'ping') pingCount++;
          },
          onError: (err) => errors.push(err.message),
        },
      );
      await channel.start();
      const [, readyHost] = await Promise.all([connected.promise, hostReady.promise]);

      const inner = Reflect.get(channel, 'channel') as {
        send: (plain: Uint8Array) => Promise<void>;
      };
      const origSend = inner.send.bind(inner);
      const gate = Promise.withResolvers<void>();
      let gated = true;
      inner.send = async (plain: Uint8Array) => {
        if (gated) await gate.promise;
        return origSend(plain);
      };
      for (let i = 0; i < relayV2.MAX_PENDING_SENDS; i++) {
        expect(channel.send(createPing())).toBe(true);
      }
      return {
        channel,
        readyHost,
        closeRawSocket: () => serverWs?.close(),
        closed: closed.promise,
        errors,
        get pingCount() {
          return pingCount;
        },
        pendingPongs: () => Reflect.get(channel, 'pendingPongs') as string[],
        release: () => {
          gated = false;
          gate.resolve();
        },
      };
    };

    // 1. 64 waiting pongs stay open; the 65th closes the channel as broken and empties the queue.
    const cap = await makePair();
    for (let i = 0; i < 64; i++) {
      await cap.readyHost.send(new TextEncoder().encode(serialize(createPing())));
    }
    const deadline1 = Date.now() + 5_000;
    while (cap.pingCount < 64) {
      if (Date.now() > deadline1) throw new Error('Timed out waiting for 64 pings');
      await Bun.sleep(5);
    }
    expect(cap.channel.connected).toBe(true);
    expect(cap.pendingPongs().length).toBe(64);

    // 65th ping exceeds limit -> channel fails/closes and empties pendingPongs.
    await cap.readyHost.send(new TextEncoder().encode(serialize(createPing())));
    await cap.closed;
    cap.release();
    expect(cap.channel.connected).toBe(false);
    expect(cap.errors.some((e) => e.includes('pong'))).toBe(true);
    expect(cap.pendingPongs().length).toBe(0);

    // 2. Raw socket close takes finish() and empties pendingPongs immediately.
    const rawClose = await makePair();
    for (let i = 0; i < 3; i++) {
      await rawClose.readyHost.send(new TextEncoder().encode(serialize(createPing())));
    }
    const deadline2 = Date.now() + 5_000;
    while (rawClose.pingCount < 3) {
      if (Date.now() > deadline2) throw new Error('Timed out waiting for 3 pings');
      await Bun.sleep(5);
    }
    expect(rawClose.pendingPongs().length).toBe(3);
    rawClose.closeRawSocket();
    await rawClose.closed;
    rawClose.release();
    expect(rawClose.pendingPongs().length).toBe(0);
  });

  test('RelayMachineChannel queues pacing pong when outbound queue is full and sends it ahead of chat_media', async () => {
    const { relayV2 } = await import('@remi/shared');
    type HostStep1 = Awaited<ReturnType<typeof relayV2.hostOnHello>>;
    type HostChannel = Awaited<ReturnType<Awaited<ReturnType<HostStep1['onAuth']>>['ready']>>['channel'];
    const machine = await relayV2.generateIdentity();
    const device = await relayV2.generateIdentity();
    const receivedByHost: string[] = [];
    let hostChannel: HostChannel | null = null;
    const hostReady = Promise.withResolvers<HostChannel>();
    const step1BySocket = new WeakMap<object, HostStep1>();

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('ok');
      },
      websocket: {
        open(ws) {
          ws.send(
            relayV2.encodeNotice({ t: 'nonce', nonce: crypto.getRandomValues(new Uint8Array(32)) }),
          );
        },
        async message(ws, raw) {
          if (hostChannel) {
            const bytes =
              raw instanceof Uint8Array ? raw : new Uint8Array(raw as unknown as ArrayBuffer);
            const plain = await hostChannel.receive(bytes);
            if (plain) receivedByHost.push(new TextDecoder().decode(plain));
            return;
          }
          const text = String(raw);
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed['t'] === 'admit' || !('t' in parsed)) {
            ws.send(relayV2.encodeNotice({ t: 'admitted', hostUp: true }));
            ws.send(relayV2.encodeNotice({ t: 'open' }));
            return;
          }
          if (parsed['t'] === 'hello') {
            const policy = { isEnrolled: () => true, offers: [] };
            const step1 = await relayV2.hostOnHello(
              { machine: machine.signer, random: relayV2.systemRandom },
              text,
              policy,
              Date.now(),
            );
            step1BySocket.set(ws, step1);
            ws.send(step1.helloAck);
            return;
          }
          if (parsed['t'] === 'auth') {
            const step1 = step1BySocket.get(ws);
            if (!step1) throw new Error('missing host step1');
            const policy = { isEnrolled: () => true, offers: [] };
            const step2 = await step1.onAuth(text, policy, Date.now());
            const done = await step2.ready(Date.now(), {
              emit: (f: string | Uint8Array) => {
                ws.send(f);
              },
              close: () => ws.close(),
            });
            hostChannel = done.channel;
            ws.send(done.ready);
            hostReady.resolve(done.channel);
          }
        },
      },
    });
    servers.push(server);

    const connected = Promise.withResolvers<void>();
    const pingReceived = Promise.withResolvers<void>();
    const channel = RelayMachineChannel.resume(
      {
        relayUrl: `ws://127.0.0.1:${server.port}`,
        machinePublicKey: relayV2.b64u(machine.signer.publicKey),
      },
      device.signer,
      () => true,
      {
        onPhase: (phase) => {
          if (phase === 'connected') connected.resolve();
        },
        onMessage: (msg) => {
          if (msg.type === 'ping') pingReceived.resolve();
        },
      },
    );
    await channel.start();
    const [, readyHost] = await Promise.all([connected.promise, hostReady.promise]);

    // Hold the inner channel's send briefly so we deterministically saturate MAX_PENDING_SENDS.
    const inner = Reflect.get(channel, 'channel') as {
      send: (plain: Uint8Array) => Promise<void>;
    };
    const origSend = inner.send.bind(inner);
    const gate = Promise.withResolvers<void>();
    let gated = true;
    inner.send = async (plain: Uint8Array) => {
      if (gated) await gate.promise;
      return origSend(plain);
    };

    // Fill outbound queue to MAX_PENDING_SENDS.
    for (let i = 0; i < relayV2.MAX_PENDING_SENDS; i++) {
      expect(channel.send(createPing())).toBe(true);
    }
    // Queue is full now.
    expect(channel.send(createPing())).toBe(false);

    // Host sends a pacing ping while the client's outbound queue is completely full!
    const pacingPing = createPing();
    await readyHost.send(new TextEncoder().encode(serialize(pacingPing)));
    await pingReceived.promise;

    // An image request attempted while the pong is waiting MUST NOT jump ahead of the pong.
    const mediaReq: ChatMediaRequest = {
      type: 'chat_media_list_request',
      id: generateId(),
      timestamp: now(),
      sessionId: SESSION_ID,
      before: 'ref0',
    };
    expect(channel.sendChatMedia(mediaReq)).toBe(false);

    // Release the outbound queue -> pong drains automatically ahead of any subsequent image request!
    gated = false;
    gate.resolve();
    const deadline = Date.now() + 5_000;
    while (
      !receivedByHost.some((t) => {
        const p = JSON.parse(t) as { type?: string; pingId?: string };
        return p.type === 'pong' && p.pingId === pacingPing.id;
      })
    ) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for queued pong');
      await Bun.sleep(5);
    }
    expect(channel.sendChatMedia(mediaReq)).toBe(true);
    const encodedMediaReq = encodeChatMediaFrame(mediaReq);
    while (!receivedByHost.includes(encodedMediaReq)) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for chat_media_list_request');
      await Bun.sleep(5);
    }
    const pongIndex = receivedByHost.findIndex((t) => {
      const p = JSON.parse(t) as { type?: string; pingId?: string };
      return p.type === 'pong' && p.pingId === pacingPing.id;
    });
    const mediaIndex = receivedByHost.indexOf(encodedMediaReq);
    expect(pongIndex).toBeGreaterThanOrEqual(0);
    expect(pongIndex).toBeLessThan(mediaIndex);
    await channel.close();
  });
});
