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
  'onFileDownload',
  'onBrowserLinkReceiver',
  'onStructuredChat',
  'onImageInsert',
  // Explicit R6 signed-proof event, added to the original 13 (#1201).
  'onImageUpload',
  'onNativeAnswer',
  'onNotificationHostRequest',
  'onUserInput',
  'onCompactRequest',
  'onAnswer',
  'onBulletExpandRequest',
  'onSessionListRequest',
  'onRecentRepositoriesRequest',
  'onSessionProfilesRequest',
  'onProfileStatusRequest',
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

describe('CLIENT_MESSAGE_EVENT_KEYS', () => {
  test('has exactly 30 entries with no duplicates', () => {
    expect(CLIENT_MESSAGE_EVENT_KEYS.length).toBe(30);
    expect(new Set(CLIENT_MESSAGE_EVENT_KEYS).size).toBe(30);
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

  test('refuses opted-in native caller on plain WS, relay proxy, or disabled flag without invoking handlers', async () => {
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
      {
        name: 'relay-proxy',
        listenerTransport: 'public-tls',
        nativeImageIngressEnabled: true,
        relayProxy: true,
      },
      { name: 'disabled-flag', listenerTransport: 'public-tls', nativeImageIngressEnabled: false },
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
