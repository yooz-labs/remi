/**
 * Tests for the single client-to-daemon per-message event declaration
 * (#900, C7 of epic #883): `ClientMessageEventArgs`, the generic key list
 * that drives it, and the two forwarders (`pickClientMessageEvents`,
 * `bindConnectionId`) that replaced 13 hand-written per-event closures each
 * in `websocket-adapter.ts` and `websocket-server.ts`.
 *
 * `GOLDEN_KEYS` below is a hand-transcribed copy of the original event names plus explicit additions,
 * deliberately NOT imported from `CLIENT_MESSAGE_EVENT_KEYS` -- the same
 * reason `protocol-registry.test.ts`'s `GOLDEN_TYPES` isn't derived from
 * `MESSAGE_DIRECTION`: a test that reads its expectation from the thing it's
 * checking can't fail when that thing is wrong.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { UUID } from '@remi/shared';
import {
  createAuthResponse,
  createHello,
  createIdentity,
  encodeImageInsertionFrame,
  encodeImageStagingFrame,
  fromBase64,
  generateId,
  now,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import {
  CLIENT_MESSAGE_EVENT_KEYS,
  type ClientMessageEventsWithConnectionId,
  bindConnectionId,
  pickClientMessageEvents,
} from '../../src/server/client-message-events.ts';
import {
  Connection,
  type ConnectionListenerTransport,
  type ConnectionTransport,
} from '../../src/server/connection.ts';

/** Hand-transcribed, verbatim, from the pre-#900 `ConnectionEvents` /
 *  `ServerEvents` / `AdapterEvents` per-message field names. */
const GOLDEN_KEYS = [
  'onTerminalView',
  'onChatMedia',
  'onFileDownload',
  'onBrowserLinkReceiver',
  'onStructuredChat',
  'onComposerSubmit',
  'onComposerClear',
  'onConfigRequest', // #1805
  'onImageInsert',
  // Explicit R6 signed-proof event, added to the original 13 (#1201).
  'onImageUpload',
  'onNativeAnswer',
  'onNotificationHostRequest',
  'onUserInput',
  'onHandoffBrief',
  'onCompactRequest',
  'onSubagentControl', // M2
  'onAnswer',
  'onBulletExpandRequest',
  'onSessionListRequest',
  'onRecentRepositoriesRequest',
  'onSessionProfilesRequest',
  'onProfileStatusRequest',
  'onSessionChoicesRequest',
  'onSessionControlsUpdate',
  'onProfileCheckRequest',
  'onProfileSettingsRequest',
  'onProfileGuideRequest',
  'onProfileUsageRequest',
  'onProfileUsageRefreshRequest',
  'onTranscriptLoadRequest',
  'onCreateSessionRequest',
  'onTerminalResize',
  'onKillSessionRequest',
  'onResumeSessionRequest',
  'onSessionHistoryRequest',
  'onDetachSession',
  'onRegisterDeviceToken',
  'onUnregisterDeviceToken',
];

test('the browser semantic event crosses the actual generic pick/bind forwarders', async () => {
  const seen: unknown[] = [];
  const source: Partial<ClientMessageEventsWithConnectionId> = {
    onBrowserLinkReceiver(id, request) {
      seen.push(id, request);
    },
  };
  const request = {
    type: 'browser_link_receiver_request' as const,
    id: generateId(),
    timestamp: new Date().toISOString(),
    sessionId: generateId(),
    binding: { harness: 'claude' as const, harnessSessionId: generateId() },
    seq: 1,
    action: 'select' as const,
  };
  const connectionId = generateId();
  await bindConnectionId(connectionId, pickClientMessageEvents(source)).onBrowserLinkReceiver?.(
    request,
  );
  expect(seen).toEqual([connectionId, request]);
});

test('the file download semantic event crosses the actual generic pick/bind forwarders', async () => {
  const seen: unknown[] = [];
  const source: Partial<ClientMessageEventsWithConnectionId> = {
    onFileDownload(id, ingress) {
      seen.push(id, ingress);
    },
  };
  const ingress = {
    kind: 'malformed' as const,
    correlation: {
      operation: 'file_fetch_cancel' as const,
      requestId: generateId(),
      sessionId: generateId(),
      transferId: null,
      beginId: generateId(),
    },
  };
  const id = generateId();
  await bindConnectionId(id, pickClientMessageEvents(source)).onFileDownload?.(ingress);
  expect(seen).toEqual([id, ingress]);
});

test('the chat media semantic event crosses the actual generic pick/bind forwarders', async () => {
  const seen: unknown[] = [];
  const source: Partial<ClientMessageEventsWithConnectionId> = {
    async onChatMedia(id, ingress) {
      seen.push(id, ingress);
    },
  };
  const ingress = {
    kind: 'malformed' as const,
    correlation: {
      operation: 'chat_media_fetch_read' as const,
      requestId: generateId(),
      sessionId: generateId(),
    },
  };
  const id = generateId();
  await bindConnectionId(id, pickClientMessageEvents(source)).onChatMedia?.(ingress);
  expect(seen).toEqual([id, ingress]);
});

describe('CLIENT_MESSAGE_EVENT_KEYS', () => {
  test('has exactly 38 entries with no duplicates', () => {
    expect(CLIENT_MESSAGE_EVENT_KEYS.length).toBe(38);
    expect(new Set(CLIENT_MESSAGE_EVENT_KEYS).size).toBe(38);
  });

  test('is exactly the golden key set, no more, no fewer', () => {
    const actual: string[] = [...CLIENT_MESSAGE_EVENT_KEYS].sort();
    expect(actual).toEqual([...GOLDEN_KEYS].sort());
  });
});

describe('pickClientMessageEvents', () => {
  test('forwards every present client-message-event key unchanged', () => {
    const onUserInput = () => {};
    const onAnswer = () => {};
    const source: Partial<ClientMessageEventsWithConnectionId> = { onUserInput, onAnswer };

    const result = pickClientMessageEvents(source);

    expect(result.onUserInput).toBe(onUserInput);
    expect(result.onAnswer).toBe(onAnswer);
  });

  test('omits keys the source never set', () => {
    const result = pickClientMessageEvents({ onUserInput: () => {} });

    expect(Object.keys(result)).toEqual(['onUserInput']);
    for (const key of CLIENT_MESSAGE_EVENT_KEYS) {
      if (key !== 'onUserInput') {
        expect(result[key]).toBeUndefined();
      }
    }
  });

  test('does not leak non-client-message-event keys from the source', () => {
    // `source` stands in for a `Partial<ServerEvents>`, which also carries
    // onStart/onClientConnect/onError -- keys `AdapterEvents` doesn't share
    // the same signature for. A naive `{ ...source }` would carry them
    // through with the wrong shape; `pickClientMessageEvents` must not.
    const source = {
      onUserInput: () => {},
      onStart: (_port: number) => {},
      onClientConnect: () => {},
      onError: (_err: Error) => {},
    } as unknown as Partial<ClientMessageEventsWithConnectionId>;

    const result = pickClientMessageEvents(source);

    expect(Object.keys(result).sort()).toEqual(['onUserInput']);
  });

  test('round-trips every one of the 14 keys with connectionId-prefixed args intact', () => {
    for (const key of CLIENT_MESSAGE_EVENT_KEYS) {
      const calls: unknown[][] = [];
      const source: Partial<ClientMessageEventsWithConnectionId> = {
        [key]: (...args: unknown[]) => {
          calls.push(args);
        },
      } as Partial<ClientMessageEventsWithConnectionId>;

      const result = pickClientMessageEvents(source);
      const handler = result[key];
      expect(handler).toBeDefined();

      const connId = generateId();
      const sentinel = `sentinel-${key}`;
      // biome-ignore lint/suspicious/noExplicitAny: exercising the forwarder generically across all 14 differently-shaped handlers.
      (handler as any)(connId, sentinel);

      expect(calls).toEqual([[connId, sentinel]]);
    }
  });
});

describe('bindConnectionId', () => {
  test('prepends connectionId and forwards the rest of the args unchanged', () => {
    const calls: unknown[][] = [];
    const sink: Partial<ClientMessageEventsWithConnectionId> = {
      onUserInput: (...args: unknown[]) => {
        calls.push(args);
      },
    } as Partial<ClientMessageEventsWithConnectionId>;

    const connId = generateId();
    const bound = bindConnectionId(connId, sink);
    bound.onUserInput?.('session-1' as UUID, 'hello', true, undefined, undefined);

    expect(calls).toEqual([[connId, 'session-1', 'hello', true, undefined, undefined]]);
  });

  test('omits keys the sink never set', () => {
    const connId = generateId();
    const bound = bindConnectionId(connId, { onAnswer: () => {} });

    expect(Object.keys(bound)).toEqual(['onAnswer']);
    for (const key of CLIENT_MESSAGE_EVENT_KEYS) {
      if (key !== 'onAnswer') {
        expect(bound[key]).toBeUndefined();
      }
    }
  });

  test('binds every declared key to the SAME connectionId', () => {
    for (const key of CLIENT_MESSAGE_EVENT_KEYS) {
      const calls: unknown[][] = [];
      const sink: Partial<ClientMessageEventsWithConnectionId> = {
        [key]: (...args: unknown[]) => {
          calls.push(args);
        },
      } as Partial<ClientMessageEventsWithConnectionId>;

      const connId = generateId();
      const bound = bindConnectionId(connId, sink);
      const handler = bound[key];
      expect(handler).toBeDefined();

      const sentinel = `sentinel-${key}`;
      // biome-ignore lint/suspicious/noExplicitAny: exercising the binder generically across all 14 differently-shaped handlers.
      (handler as any)(sentinel);

      expect(calls).toEqual([[connId, sentinel]]);
    }
  });

  test('two different connections never cross-contaminate the bound id', () => {
    const calls: Array<{ connId: UUID; sessionId: string }> = [];
    const sink: Partial<ClientMessageEventsWithConnectionId> = {
      onTerminalResize: (connId, cols, _rows) => {
        calls.push({ connId, sessionId: String(cols) });
      },
    };

    const connA = generateId();
    const connB = generateId();
    const boundA = bindConnectionId(connA, sink);
    const boundB = bindConnectionId(connB, sink);

    boundA.onTerminalResize?.(80, 24);
    boundB.onTerminalResize?.(100, 40);

    expect(calls).toEqual([
      { connId: connA, sessionId: '80' },
      { connId: connB, sessionId: '100' },
    ]);
  });
});

describe('Connection native_image_ingress boundary (#1313)', () => {
  async function connectSigned(options: {
    listenerTransport: ConnectionListenerTransport;
    clientCapabilities?: readonly string[];
    nativeImageIngressEnabled?: boolean;
    relayProxy?: boolean;
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-conn-native-img-'));
    try {
      const store = new IdentityStore(dir);
      await store.generate();
      const serverIdentity = await store.unlock();
      const client = await createIdentity();
      await store.addAuthorizedKey(client.publicKey, 'test-device');
      const unlockedClient = await unlockIdentity(client);
      const sent: Record<string, unknown>[] = [];
      let uploadCalls = 0;
      let insertCalls = 0;
      const transport: ConnectionTransport = {
        readyState: WebSocket.OPEN,
        send: (data: string) => {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: () => {},
      };
      const conn = new Connection(
        transport,
        {
          onImageUpload: () => {
            uploadCalls += 1;
          },
          onImageInsert: () => {
            insertCalls += 1;
          },
        },
        {
          skipHelloAck: true,
          authenticator: new Authenticator({ identity: serverIdentity, identityStore: store }),
          ...(options.nativeImageIngressEnabled !== undefined && {
            nativeImageIngressEnabled: options.nativeImageIngressEnabled,
          }),
        },
        undefined,
        '127.0.0.1',
        options.relayProxy
          ? {
              publicKey: unlockedClient.publicKeyRaw,
              fingerprint: unlockedClient.fingerprint,
              authorizationEpoch: 'epoch-1',
              enrollmentEpoch: 'enroll-1',
            }
          : undefined,
        options.listenerTransport,
      );
      const challenge = sent.find((m) => m['type'] === 'auth_challenge') as { challenge: string };
      const authResp = createAuthResponse(
        unlockedClient.publicKeyRaw,
        await sign(unlockedClient.privateKey, fromBase64(challenge.challenge)),
        unlockedClient.fingerprint,
      );
      conn.handleMessage(serialize(authResp));
      // Wait for async auth verification to settle.
      for (let i = 0; i < 50 && conn.connectionState !== 'connecting'; i++) {
        await Bun.sleep(10);
      }
      conn.handleMessage(
        serialize(
          createHello(
            generateId(),
            'test-client',
            options.clientCapabilities
              ? { clientCapabilities: options.clientCapabilities }
              : undefined,
          ),
        ),
      );
      return {
        conn,
        sent,
        counts: () => ({ uploadCalls, insertCalls }),
        cleanup: () => {
          conn.close('done');
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  function sampleFrames() {
    const sessionId = generateId().toLowerCase();
    const beginId = generateId().toLowerCase();
    const insertId = generateId().toLowerCase();
    const beginFrame = encodeImageStagingFrame({
      type: 'image_upload_begin',
      id: beginId,
      timestamp: now(),
      sessionId,
      binding: { harness: 'claude', harnessSessionId: generateId().toLowerCase() },
      mediaType: 'image/png',
      byteLength: 16,
      digest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    const insertFrame = encodeImageInsertionFrame({
      type: 'image_insert_request',
      id: insertId,
      timestamp: now(),
      sessionId,
      binding: { harness: 'claude', harnessSessionId: generateId().toLowerCase() },
      artifactId: 'AAAAAAAAAAAAAAAAAAAAAA',
    });
    return { beginId, insertId, beginFrame, insertFrame };
  }

  test('a proved relay child may upload with the opt-in, and never insert (ADR 0053)', async () => {
    const ctx = await connectSigned({
      listenerTransport: 'public-plain',
      clientCapabilities: ['native_image_ingress'],
      nativeImageIngressEnabled: true,
      relayProxy: true,
    });
    try {
      expect(ctx.conn.allowsNativeImageUpload).toBe(true);
      expect(ctx.conn.allowsNativeImageIngressTransport).toBe(false);
      const { insertId, beginFrame, insertFrame } = sampleFrames();
      ctx.conn.handleMessage(beginFrame);
      ctx.conn.handleMessage(insertFrame);
      expect(ctx.counts()).toEqual({ uploadCalls: 1, insertCalls: 0 });
      expect(ctx.sent).toContainEqual(
        expect.objectContaining({ requestId: insertId, outcome: 'refused', code: 'unavailable' }),
      );
    } finally {
      ctx.cleanup();
    }
  });

  test('refuses opted-in native caller on plain WS, undefined or disabled flag before full decoding', async () => {
    const cases: Array<{
      name: string;
      listenerTransport: ConnectionListenerTransport;
      nativeImageIngressEnabled?: boolean;
      relayProxy?: boolean;
    }> = [
      { name: 'plain-ws', listenerTransport: 'public-plain', nativeImageIngressEnabled: true },
      {
        name: 'private-control',
        listenerTransport: 'private-control',
        nativeImageIngressEnabled: true,
      },
      // A relay child is no exception to the owner's setting.
      { name: 'relay-proxy-disabled', listenerTransport: 'public-plain', relayProxy: true },
      { name: 'disabled-flag', listenerTransport: 'public-tls', nativeImageIngressEnabled: false },
      { name: 'undefined-flag', listenerTransport: 'public-tls' },
    ];
    for (const c of cases) {
      const ctx = await connectSigned({
        listenerTransport: c.listenerTransport,
        clientCapabilities: ['native_image_ingress'],
        ...(c.nativeImageIngressEnabled !== undefined && {
          nativeImageIngressEnabled: c.nativeImageIngressEnabled,
        }),
        ...(c.relayProxy !== undefined && { relayProxy: c.relayProxy }),
      });
      try {
        expect(ctx.conn.requestsNativeImageIngress).toBe(true);
        const { beginId, insertId, beginFrame, insertFrame } = sampleFrames();
        ctx.conn.handleMessage(beginFrame);
        ctx.conn.handleMessage(insertFrame);
        // A chunk frame whose timestamp and base64 payload would fail full decoding still gets
        // bounded unavailable refusal without ever reaching full decode/base64 parsing.
        const unparsedChunkId = generateId().toLowerCase();
        const sessionId = generateId().toLowerCase();
        const unparsedChunk = JSON.stringify({
          type: 'image_upload_chunk',
          id: unparsedChunkId,
          sessionId,
          timestamp: 'not-an-iso-timestamp',
          transferId: 'not-valid',
          seq: 'not-a-number',
          data: '!!!not-valid-base64!!!'.repeat(100),
        });
        ctx.conn.handleMessage(unparsedChunk);
        expect(ctx.counts()).toEqual({ uploadCalls: 0, insertCalls: 0 });
        expect(
          ctx.sent.some(
            (m) =>
              m['type'] === 'image_upload_refused' &&
              m['requestId'] === beginId &&
              m['code'] === 'unavailable',
          ),
        ).toBe(true);
        expect(
          ctx.sent.some(
            (m) =>
              m['type'] === 'image_upload_refused' &&
              m['requestId'] === unparsedChunkId &&
              m['operation'] === 'image_upload_chunk' &&
              m['code'] === 'unavailable',
          ),
        ).toBe(true);
        expect(
          ctx.sent.some(
            (m) =>
              m['type'] === 'image_insert_result' &&
              m['requestId'] === insertId &&
              m['outcome'] === 'refused' &&
              m['code'] === 'unavailable',
          ),
        ).toBe(true);
      } finally {
        ctx.cleanup();
      }
    }
  });

  test('production WebSocketAdapter wiring fails closed when nativeImageIngressEnabled is undefined or false before full decoding', async () => {
    const { execFileSync } = await import('node:child_process');
    const { createServer } = await import('node:net');
    const { WebSocketAdapter } = await import('../../src/adapters/websocket-adapter.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-ws-adapter-native-img-'));
    try {
      const store = new IdentityStore(path.join(dir, 'auth'));
      await store.generate();
      const serverIdentity = await store.unlock();
      const client = await createIdentity();
      await store.addAuthorizedKey(client.publicKey, 'test-device');
      const unlockedClient = await unlockIdentity(client);

      const cnfPath = path.join(dir, 'openssl.cnf');
      const keyPath = path.join(dir, 'key.pem');
      const certPath = path.join(dir, 'cert.pem');
      fs.writeFileSync(
        cnfPath,
        '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
        { mode: 0o600 },
      );
      execFileSync(
        '/usr/bin/openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-config',
          cnfPath,
        ],
        { stdio: 'ignore' },
      );
      const tls = {
        key: fs.readFileSync(keyPath, 'utf8'),
        cert: fs.readFileSync(certPath, 'utf8'),
      };

      const reservePort = () =>
        new Promise<number>((resolve, reject) => {
          const srv = createServer();
          srv.on('error', reject);
          srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            if (!addr || typeof addr === 'string') return reject(new Error('no port'));
            srv.close((e) => (e ? reject(e) : resolve(addr.port)));
          });
        });

      const runCase = async (
        flag: boolean | undefined,
        clientCapabilities?: readonly string[],
      ): Promise<{
        uploadCalls: number;
        insertCalls: number;
        replies: Record<string, unknown>[];
      }> => {
        const port = await reservePort();
        let uploadCalls = 0;
        let insertCalls = 0;
        const adapter = new WebSocketAdapter(
          {
            host: '127.0.0.1',
            port,
            tls,
            authenticator: new Authenticator({ identity: serverIdentity, identityStore: store }),
            ...(flag !== undefined && { nativeImageIngressEnabled: flag }),
          },
          {
            onConnect(id) {
              adapter.sendRaw(id, {
                type: 'hello_ack',
                id: generateId(),
                timestamp: now(),
                serverVersion: '0.9.4',
                sessionId: null,
                capabilities:
                  flag === true ? ['image_staging', 'image_insertion', 'native_image_ingress'] : [],
              });
            },
            onImageUpload() {
              uploadCalls += 1;
            },
            onImageInsert() {
              insertCalls += 1;
            },
          },
        );
        await adapter.start();
        try {
          const replies: Record<string, unknown>[] = [];
          const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, {
            tls: { rejectUnauthorized: false },
          } as unknown as string[]);
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('wss connect timeout')), 5000);
            ws.addEventListener('message', async (event) => {
              const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
              replies.push(msg);
              if (msg['type'] === 'auth_challenge') {
                const sig = await sign(
                  unlockedClient.privateKey,
                  fromBase64(msg['challenge'] as string),
                );
                ws.send(
                  serialize(
                    createAuthResponse(
                      unlockedClient.publicKeyRaw,
                      sig,
                      unlockedClient.fingerprint,
                    ),
                  ),
                );
              } else if (msg['type'] === 'auth_result' && msg['success'] === true) {
                ws.send(
                  serialize(
                    createHello(
                      generateId(),
                      'adapter-test-client',
                      clientCapabilities ? { clientCapabilities } : undefined,
                    ),
                  ),
                );
              } else if (msg['type'] === 'hello_ack') {
                clearTimeout(timer);
                resolve();
              }
            });
            ws.addEventListener('error', () => {
              clearTimeout(timer);
              reject(new Error('wss error'));
            });
          });

          const sessionId = generateId().toLowerCase();
          const chunkId = generateId().toLowerCase();
          const insertId = generateId().toLowerCase();
          if (flag !== true && clientCapabilities?.includes('native_image_ingress')) {
            // Send a frame with invalid timestamp & unparsable base64 payload to prove refusal
            // occurs before full decoding via bounded correlation.
            ws.send(
              JSON.stringify({
                type: 'image_upload_chunk',
                id: chunkId,
                sessionId,
                timestamp: 'not-parsed',
                data: '!!!invalid-base64!!!'.repeat(64),
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'image_insert_request',
                id: insertId,
                sessionId,
                timestamp: 'not-parsed',
                artifactId: '!!!not-decoded!!!',
              }),
            );
            const deadline = Date.now() + 3000;
            while (
              Date.now() < deadline &&
              (!replies.some((r) => r['requestId'] === chunkId) ||
                !replies.some((r) => r['requestId'] === insertId))
            ) {
              await Bun.sleep(10);
            }
          } else {
            const { beginFrame, insertFrame } = sampleFrames();
            ws.send(beginFrame);
            ws.send(insertFrame);
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline && (uploadCalls < 1 || insertCalls < 1)) {
              await Bun.sleep(10);
            }
          }
          ws.close();
          return { uploadCalls, insertCalls, replies };
        } finally {
          await adapter.stop();
        }
      };

      for (const flag of [undefined, false] as const) {
        const res = await runCase(flag, ['native_image_ingress']);
        expect(res.uploadCalls).toBe(0);
        expect(res.insertCalls).toBe(0);
        expect(
          res.replies.some(
            (r) =>
              r['type'] === 'image_upload_refused' &&
              r['operation'] === 'image_upload_chunk' &&
              r['code'] === 'unavailable',
          ),
        ).toBe(true);
        expect(
          res.replies.some(
            (r) =>
              r['type'] === 'image_insert_result' &&
              r['outcome'] === 'refused' &&
              r['code'] === 'unavailable',
          ),
        ).toBe(true);
      }

      // Unmarked web caller remains intact when nativeImageIngressEnabled is undefined or false.
      const webRes = await runCase(undefined, undefined);
      expect(webRes.uploadCalls).toBe(1);
      expect(webRes.insertCalls).toBe(1);

      // Explicitly enabled flag admits opted-in native caller over signed WSS.
      const enabledRes = await runCase(true, ['native_image_ingress']);
      expect(enabledRes.uploadCalls).toBe(1);
      expect(enabledRes.insertCalls).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('admits opted-in native caller on signed public-tls when enabled, and preserves web callers without native_image_ingress', async () => {
    const nativeCtx = await connectSigned({
      listenerTransport: 'public-tls',
      clientCapabilities: ['native_image_ingress'],
      nativeImageIngressEnabled: true,
    });
    try {
      expect(nativeCtx.conn.allowsNativeImageIngressTransport).toBe(true);
      const { beginFrame, insertFrame } = sampleFrames();
      nativeCtx.conn.handleMessage(beginFrame);
      nativeCtx.conn.handleMessage(insertFrame);
      expect(nativeCtx.counts()).toEqual({ uploadCalls: 1, insertCalls: 1 });
    } finally {
      nativeCtx.cleanup();
    }

    const webCtx = await connectSigned({
      listenerTransport: 'public-plain',
      nativeImageIngressEnabled: false,
    });
    try {
      expect(webCtx.conn.requestsNativeImageIngress).toBe(false);
      const { beginFrame, insertFrame } = sampleFrames();
      webCtx.conn.handleMessage(beginFrame);
      webCtx.conn.handleMessage(insertFrame);
      expect(webCtx.counts()).toEqual({ uploadCalls: 1, insertCalls: 1 });
    } finally {
      webCtx.cleanup();
    }
  });
});
