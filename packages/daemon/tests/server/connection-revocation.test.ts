/** Direct grant removal against real signed clients and held loopback listeners (#1305). */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  SESSION_CONTROLS_CAPABILITY,
  type SessionChoicesRequestMessage,
  type UnlockedIdentity,
  createAuthResponse,
  createCreateSessionRequest,
  createHello,
  createIdentity,
  createPong,
  createSessionChoicesRequest,
  createSessionChoicesResponse,
  createSessionListRequest,
  createSessionListResponse,
  deserialize,
  encodeImageInsertionFrame,
  encodeImageStagingFrame,
  encodeStructuredChatFrame,
  fromBase64,
  generateId,
  now,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { CAPABILITY_HEADER } from '../../src/auth/capability-token.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { WebSocketServer } from '../../src/server/websocket-server.ts';

async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(5);
  }
}

async function fixture(
  pingInterval = 60_000,
  onChoice?: (request: SessionChoicesRequestMessage) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'remi-revocation-'));
  const store = new IdentityStore(dir);
  await store.generate();
  const identity = await store.unlock();
  const client = await unlockIdentity(await createIdentity());
  await store.addAuthorizedKey(client.publicKeyRaw, 'owned client');
  const authenticator = new Authenticator({ identity, identityStore: store });
  const capability = '0'.repeat(64);
  const queries: string[] = [];
  const effects: string[] = [];
  const disconnects: string[] = [];
  const sockets: WebSocket[] = [];
  const server = new WebSocketServer(
    {
      host: '127.0.0.1',
      port: 0,
      capabilityToken: capability,
      connection: { authenticator, pingInterval },
    },
    {
      onStructuredChat: () => {
        effects.push('chat');
      },
      onImageInsert: () => {
        effects.push('insert');
      },
      onImageUpload: () => {
        effects.push('upload');
      },
      onSessionListRequest: (cid, id) => {
        queries.push(id);
        server.sendTo(cid, createSessionListResponse([], id));
      },
      onSessionChoicesRequest: async (cid, request, allowed) => {
        await onChoice?.(request);
        if (await allowed.wait())
          server.sendTo(
            cid,
            createSessionChoicesResponse(request, {
              status: 'not_offered',
              observedAt: now(),
              models: [],
            }),
          );
      },
      onClientDisconnect: (_cid, reason) => {
        disconnects.push(reason);
      },
    },
  );
  await server.start();
  const connect = async (
    who: UnlockedIdentity = client,
    localCapability = false,
    clientCapabilities?: readonly string[],
  ) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${server.port}/ws`,
      localCapability ? ({ headers: { [CAPABILITY_HEADER]: capability } } as never) : undefined,
    );
    sockets.push(ws);
    const messages: ProtocolMessage[] = [];
    let tail = Promise.resolve();
    let failure: unknown;
    let answerPings = true;
    ws.onmessage = (event) => {
      tail = tail
        .then(async () => {
          const message = deserialize(String(event.data));
          if (!message) throw new Error('OWNED_INVALID_MESSAGE');
          messages.push(message);
          if (message.type === 'auth_challenge')
            ws.send(
              serialize(
                createAuthResponse(
                  who.publicKeyRaw,
                  await sign(who.privateKey, fromBase64(message.challenge)),
                  who.fingerprint,
                ),
              ),
            );
          else if (message.type === 'auth_result' && message.success)
            ws.send(serialize(createHello('revocation-test', '1.0.0', { clientCapabilities })));
          else if (message.type === 'ping' && answerPings && ws.readyState === WebSocket.OPEN)
            ws.send(serialize(createPong(message.id)));
        })
        .catch((error) => {
          failure = error;
        });
    };
    if (localCapability) {
      await until(() => ws.readyState === WebSocket.OPEN, 'local capability socket');
      ws.send(serialize(createHello('revocation-test', '1.0.0', { clientCapabilities })));
    }
    await until(() => messages.some((message) => message.type === 'hello_ack'), 'signed hello');
    if (failure) throw failure;
    return {
      ws,
      messages,
      silencePongs: () => {
        answerPings = false;
      },
      settled: async () => {
        await tail;
        if (failure) throw failure;
      },
    };
  };
  return {
    dir,
    store,
    server,
    client,
    connect,
    queries,
    effects,
    disconnects,
    async cleanup() {
      for (const ws of sockets) ws.close();
      try {
        await server.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

test('choice requests before hello receive a correlated NOT_CONNECTED error', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await server.start();
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  try {
    const request = createSessionChoicesRequest('default', 'codex');
    const messages: (ProtocolMessage | null)[] = [];
    ws.onmessage = (event) => messages.push(deserialize(String(event.data)));
    await until(() => ws.readyState === WebSocket.OPEN, 'pre-hello socket');
    ws.send(serialize(request));
    await until(
      () =>
        messages.some(
          (m) =>
            m?.type === 'error' &&
            m.code === 'NOT_CONNECTED' &&
            m.details?.['requestId'] === request.id,
        ),
      'pre-hello refusal',
    );
  } finally {
    ws.close();
    await server.stop();
  }
});

const envelope = () => ({ id: generateId(), timestamp: now(), sessionId: generateId() });
const typedFrames = [
  {
    name: 'chat',
    frame: () =>
      encodeStructuredChatFrame({
        ...envelope(),
        type: 'chat_submit_request',
        seq: 1,
        binding: { harness: 'codex', harnessSessionId: generateId() },
        content: 'owned test',
      }),
  },
  {
    name: 'insertion',
    frame: () =>
      encodeImageInsertionFrame({
        ...envelope(),
        type: 'image_insert_request',
        binding: { harness: 'claude', harnessSessionId: generateId() },
        artifactId: Buffer.alloc(16).toString('base64url'),
      }),
  },
  {
    name: 'upload',
    frame: () =>
      encodeImageStagingFrame({
        ...envelope(),
        type: 'image_upload_begin',
        binding: { harness: 'claude', harnessSessionId: generateId() },
        mediaType: 'image/png',
        byteLength: 1,
        digest: Buffer.alloc(32).toString('base64url'),
      }),
  },
];
for (const encoding of ['text', 'binary'] as const) {
  for (const typed of typedFrames) {
    test(`revoked ${encoding} ${typed.name} frame cannot reach its domain callback (#1305)`, async () => {
      const owned = await fixture();
      try {
        const open = await owned.connect();
        expect(owned.store.removeAuthorizedKey(owned.client.fingerprint)).toBe(true);
        const frame = typed.frame();
        open.ws.send(encoding === 'text' ? frame : new TextEncoder().encode(frame));
        await until(
          () => open.ws.readyState === WebSocket.CLOSED || owned.effects.length > 0,
          `revoked ${encoding} ingress disposition`,
        );
        expect(owned.effects).toHaveLength(0);
        await until(
          () => open.ws.readyState === WebSocket.CLOSED,
          `revoked ${encoding} socket closed`,
        );
        await open.settled();
        expect(owned.effects).toHaveLength(0);
        expect(owned.disconnects).toEqual([
          'Device authorization removed; local approval required',
        ]);
      } finally {
        await owned.cleanup();
      }
    }, 10000);
  }
}

for (const stimulus of ['next-frame', 'heartbeat'] as const) {
  test(`removing a grant closes its authenticated ${stimulus} peer (#1305)`, async () => {
    const owned = await fixture(stimulus === 'heartbeat' ? 40 : 60_000);
    try {
      const open = await owned.connect();
      if (stimulus === 'heartbeat') {
        await until(
          () => open.messages.some((message) => message.type === 'ping'),
          'healthy heartbeat',
        );
        await open.settled();
        open.silencePongs();
        // A real ordered response proves prior Pongs passed the server before
        // revocation. No new inbound frame can satisfy the heartbeat guard.
        const barrier = createSessionListRequest(false);
        open.ws.send(serialize(barrier));
        await until(
          () =>
            open.messages.some(
              (message) =>
                message.type === 'session_list_response' && message.requestId === barrier.id,
            ),
          'pre-removal message barrier',
        );
      }
      const queriesBefore = owned.queries.length;
      expect(owned.store.removeAuthorizedKey(owned.client.fingerprint)).toBe(true);
      if (stimulus === 'next-frame') open.ws.send(serialize(createSessionListRequest(false)));
      await until(
        () => open.ws.readyState === WebSocket.CLOSED,
        'revoked direct connection closed',
      );
      await open.settled();
      expect(owned.queries).toHaveLength(queriesBefore);
      expect(owned.disconnects).toEqual(['Device authorization removed; local approval required']);
      expect(
        open.messages.some(
          (message) =>
            message.type === 'error' &&
            message.code === 'CLOSING' &&
            message.message === owned.disconnects[0],
        ),
      ).toBe(true);
    } finally {
      await owned.cleanup();
    }
  }, 10000);
}

test('removing another device keeps the current grant and heartbeat usable (#1305)', async () => {
  const owned = await fixture(40);
  try {
    const other = await unlockIdentity(await createIdentity());
    await owned.store.addAuthorizedKey(other.publicKeyRaw, 'another owned client');
    const open = await owned.connect();
    expect(owned.store.removeAuthorizedKey(other.fingerprint)).toBe(true);
    await Bun.sleep(180);
    const request = createSessionListRequest(false);
    open.ws.send(serialize(request));
    await until(
      () =>
        open.messages.some(
          (message) => message.type === 'session_list_response' && message.requestId === request.id,
        ),
      'authorized peer list',
    );
    expect(owned.queries).toEqual([request.id]);
    expect(owned.disconnects).toHaveLength(0);
    expect(open.ws.readyState).toBe(WebSocket.OPEN);
    await open.settled();
  } finally {
    await owned.cleanup();
  }
}, 10000);

test('an unreadable grant store closes the direct peer with host-free text (#1305)', async () => {
  const owned = await fixture();
  try {
    const open = await owned.connect();
    writeFileSync(join(owned.dir, 'authorized_keys.json'), '{');
    open.ws.send(serialize(createSessionListRequest(false)));
    await until(
      () => open.ws.readyState === WebSocket.CLOSED,
      'unreadable grant connection closed',
    );
    await open.settled();
    expect(owned.queries).toHaveLength(0);
    expect(owned.disconnects).toEqual(['Device authorization unavailable; reconnect required']);
    expect(open.messages.some((message) => JSON.stringify(message).includes(owned.dir))).toBe(
      false,
    );
  } finally {
    await owned.cleanup();
  }
}, 10000);

test('a real loopback capability peer keeps its separate admission after key removal (#1305)', async () => {
  const owned = await fixture(40);
  try {
    const open = await owned.connect(owned.client, true);
    expect(owned.store.removeAuthorizedKey(owned.client.fingerprint)).toBe(true);
    await Bun.sleep(180);
    const request = createSessionListRequest(false);
    open.ws.send(serialize(request));
    await until(
      () =>
        open.messages.some(
          (message) => message.type === 'session_list_response' && message.requestId === request.id,
        ),
      'local capability list',
    );
    expect(open.messages.some((message) => message.type === 'auth_challenge')).toBe(false);
    expect(owned.queries).toEqual([request.id]);
    expect(owned.disconnects).toHaveLength(0);
    await open.settled();
  } finally {
    await owned.cleanup();
  }
}, 10000);

test('Direct correlates refusal when an older connection sends choice fields', async () => {
  let ran = false;
  const owned = await fixture(60_000, () => {
    ran = true;
  });
  try {
    const peer = await owned.connect();
    for (const frame of [
      createSessionChoicesRequest('default', 'codex'),
      createCreateSessionRequest(undefined, { harness: 'codex', model: 'chosen' }),
    ]) {
      peer.ws.send(serialize(frame));
      await until(
        () =>
          peer.messages.some(
            (m) =>
              m.type === 'error' &&
              m.code === 'UNSUPPORTED' &&
              m.details?.['requestId'] === frame.id,
          ),
        'correlated unsupported request',
      );
    }
    expect(ran).toBe(false);
  } finally {
    await owned.cleanup();
  }
});

test('revocation during a Direct listing closes without a reply', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const owned = await fixture(60_000, async () => {
    entered.resolve();
    await release.promise;
  });
  try {
    const peer = await owned.connect(undefined, false, [SESSION_CONTROLS_CAPABILITY]);
    peer.ws.send(serialize(createSessionChoicesRequest('default', 'codex')));
    await entered.promise;
    expect(owned.store.removeAuthorizedKey(owned.client.fingerprint)).toBe(true);
    release.resolve();
    await until(() => peer.ws.readyState === WebSocket.CLOSED, 'choice connection closed');
    await peer.settled();
    expect(
      peer.messages.some((m) => m.type === 'session_choices_response' || m.type === 'error'),
    ).toBe(false);
  } finally {
    release.resolve();
    await owned.cleanup();
  }
});

test('a pushed session list reaches only Direct connections with current permission', async () => {
  const owned = await fixture();
  try {
    const revoked = await owned.connect(undefined, false, [SESSION_CONTROLS_CAPABILITY]);
    const allowed = await owned.connect(owned.client, true, [SESSION_CONTROLS_CAPABILITY]);
    expect(owned.store.removeAuthorizedKey(owned.client.fingerprint)).toBe(true);
    const pushed = createSessionListResponse([], generateId());
    owned.server.broadcast(pushed, SESSION_CONTROLS_CAPABILITY);
    await until(() => allowed.messages.some((m) => m.id === pushed.id), 'pushed list received');
    await until(() => revoked.ws.readyState === WebSocket.CLOSED, 'revoked connection closed');
    await revoked.settled();
    expect(revoked.messages.some((m) => m.id === pushed.id)).toBe(false);
  } finally {
    await owned.cleanup();
  }
});

test('Direct holds a bounded budget for choice requests across the same connection', async () => {
  let requests = 0;
  const owned = await fixture(60_000, () => {
    requests++;
  });
  try {
    const peer = await owned.connect(undefined, false, [SESSION_CONTROLS_CAPABILITY]);
    for (let i = 0; i < 9; i++)
      peer.ws.send(serialize(createSessionChoicesRequest('default', 'codex')));
    await until(
      () => peer.messages.some((m) => m.type === 'error' && m.code === 'BUSY'),
      'choice request budget',
    );
    expect(requests).toBe(8);
  } finally {
    await owned.cleanup();
  }
});
