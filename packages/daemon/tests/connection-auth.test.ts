/**
 * Tests for Connection auth state machine.
 * Uses real crypto operations and a captured transport for state-machine checks.
 *
 * Tests the state transitions:
 *   With auth:    authenticating -> connecting -> connected -> disconnected
 *   Without auth: connecting -> connected -> disconnected
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAnswer,
  createAuqAnswer,
  createAuthResponse,
  createCancelQuestion,
  createHello,
  createIdentity,
  createPing,
  createUserInput,
  deserialize,
  fingerprint,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import type { AnswerExtras, ProtocolMessage, UUID, UnlockedIdentity } from '@remi/shared';
import { Authenticator } from '../src/auth/authenticator.ts';
import { IdentityStore } from '../src/auth/identity-store.ts';
import { Connection } from '../src/server/connection.ts';

const WAIT_LIMIT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

async function waitWithLimit<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${label} after ${WAIT_LIMIT_MS}ms`)),
      WAIT_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'remi-conn-auth-test-'));
}

/** Mock WebSocket that captures sent messages */
class MockWebSocket {
  readyState = WebSocket.OPEN;
  sentMessages: ProtocolMessage[] = [];
  closed = false;

  send(data: string): void {
    const msg = deserialize(data);
    if (msg) this.sentMessages.push(msg);
  }

  close(): void {
    this.closed = true;
  }

  /** Get last sent message of a given type */
  lastOfType(type: string): ProtocolMessage | undefined {
    return [...this.sentMessages].reverse().find((m) => m.type === type);
  }
}

describe('Connection auth state machine', () => {
  let tmpDir: string;
  let store: IdentityStore;
  let serverIdentity: UnlockedIdentity;
  let authenticator: Authenticator;
  let clientIdentity: UnlockedIdentity;
  let clientPublicKeyBase64: string;
  let clientFingerprint: string;

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    store = new IdentityStore(tmpDir);

    await store.generate('serverpass');
    serverIdentity = await store.unlock('serverpass');

    const clientIdFile = await createIdentity('clientpass');
    clientIdentity = await unlockIdentity(clientIdFile, 'clientpass');
    clientPublicKeyBase64 = clientIdFile.publicKey;
    clientFingerprint = clientIdFile.fingerprint;

    await store.addAuthorizedKey(clientPublicKeyBase64, 'Test Client');

    authenticator = new Authenticator({
      identity: serverIdentity,
      identityStore: store,
    });
  }, TEST_TIMEOUT_MS);

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true });
    } catch {
      /* ignore */
    }
  });

  describe('with auth', () => {
    test('starts in authenticating state and sends auth_challenge', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, { authenticator });

      expect(conn.connectionState).toBe('authenticating');
      expect(conn.connectionClientPublicKey).toBeNull();
      expect(ws.sentMessages.length).toBe(1);
      expect(ws.sentMessages[0]?.type).toBe('auth_challenge');
    });

    test(
      'transitions to connecting after valid auth_response',
      async () => {
        const ws = new MockWebSocket();
        let authSuccess = false;
        const authenticated = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () => {
              authSuccess = true;
              authenticated.resolve();
            },
            onAuthFailed: (error) => authenticated.reject(new Error(error)),
          },
          { authenticator },
        );

        // Get the challenge from the sent message
        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };

        // Client signs the challenge
        const challengeData = fromBase64(challenge.challenge);
        const signature = await sign(clientIdentity.privateKey, challengeData);
        const response = createAuthResponse(clientPublicKeyBase64, signature, clientFingerprint);

        // Send auth_response to connection
        conn.handleMessage(serialize(response));

        // Wait for the actual auth outcome, bounded at 10 seconds.
        await waitWithLimit(authenticated.promise, 'auth success');

        expect(conn.connectionState).toBe('connecting');
        expect(authSuccess).toBe(true);
        expect(conn.connectionClientPublicKey).toBe(clientPublicKeyBase64);

        // Should have sent auth_result(success)
        const result = ws.lastOfType('auth_result') as ProtocolMessage & { success: boolean };
        expect(result).toBeDefined();
        expect(result.success).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'full handshake: auth -> hello -> connected',
      async () => {
        const ws = new MockWebSocket();
        let connectedSessionId: string | null = null;
        const authenticated = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () => authenticated.resolve(),
            onAuthFailed: (error) => authenticated.reject(new Error(error)),
            onConnect: (sessionId) => {
              connectedSessionId = sessionId;
            },
          },
          { authenticator, skipHelloAck: false },
        );

        // Auth phase
        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };
        const challengeData = fromBase64(challenge.challenge);
        const signature = await sign(clientIdentity.privateKey, challengeData);
        const response = createAuthResponse(clientPublicKeyBase64, signature, clientFingerprint);
        conn.handleMessage(serialize(response));
        await waitWithLimit(authenticated.promise, 'auth success');

        expect(conn.connectionState).toBe('connecting');

        // Hello phase
        const hello = createHello('test-client', '1.0.0');
        conn.handleMessage(serialize(hello));

        expect(conn.connectionState).toBe('connected');
        expect(String(connectedSessionId)).toBe(conn.id);

        // Should have sent hello_ack
        const helloAck = ws.lastOfType('hello_ack');
        expect(helloAck).toBeDefined();
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'exposes connectionClientFingerprint after successful auth (#671)',
      async () => {
        const ws = new MockWebSocket();
        const authenticated = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () => authenticated.resolve(),
            onAuthFailed: (error) => authenticated.reject(new Error(error)),
          },
          { authenticator },
        );

        expect(conn.connectionClientFingerprint).toBeNull();

        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };
        const challengeData = fromBase64(challenge.challenge);
        const signature = await sign(clientIdentity.privateKey, challengeData);
        const response = createAuthResponse(clientPublicKeyBase64, signature, clientFingerprint);
        conn.handleMessage(serialize(response));
        await waitWithLimit(authenticated.promise, 'auth success');

        // The value bound here is the REAL fingerprint derived from the
        // client's Ed25519 key via the challenge-response, not a client-supplied
        // string — this is what the same-device reclaim check (#671) binds
        // deviceId to, so a peer without this exact key can never produce it.
        expect(conn.connectionClientFingerprint).toBe(clientFingerprint);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'two different authenticated clients get different connectionClientFingerprint values (#671)',
      async () => {
        const otherIdFile = await createIdentity('otherpass');
        const otherIdentity = await unlockIdentity(otherIdFile, 'otherpass');
        await store.addAuthorizedKey(otherIdFile.publicKey, 'Other Client');

        const wsA = new MockWebSocket();
        const authenticatedA = Promise.withResolvers<void>();
        const connA = new Connection(
          wsA as unknown as WebSocket,
          {
            onAuthSuccess: () => authenticatedA.resolve(),
            onAuthFailed: (error) => authenticatedA.reject(new Error(error)),
          },
          { authenticator },
        );
        const challengeA = wsA.sentMessages[0] as ProtocolMessage & { challenge: string };
        const sigA = await sign(clientIdentity.privateKey, fromBase64(challengeA.challenge));
        connA.handleMessage(
          serialize(createAuthResponse(clientPublicKeyBase64, sigA, clientFingerprint)),
        );
        await waitWithLimit(authenticatedA.promise, 'client A auth success');

        const wsB = new MockWebSocket();
        const authenticatedB = Promise.withResolvers<void>();
        const connB = new Connection(
          wsB as unknown as WebSocket,
          {
            onAuthSuccess: () => authenticatedB.resolve(),
            onAuthFailed: (error) => authenticatedB.reject(new Error(error)),
          },
          { authenticator },
        );
        const challengeB = wsB.sentMessages[0] as ProtocolMessage & { challenge: string };
        const sigB = await sign(otherIdentity.privateKey, fromBase64(challengeB.challenge));
        connB.handleMessage(
          serialize(createAuthResponse(otherIdFile.publicKey, sigB, otherIdFile.fingerprint)),
        );
        await waitWithLimit(authenticatedB.promise, 'client B auth success');

        expect(connA.connectionClientFingerprint).toBe(clientFingerprint);
        expect(connB.connectionClientFingerprint).toBe(otherIdFile.fingerprint);
        expect(connA.connectionClientFingerprint).not.toBe(connB.connectionClientFingerprint);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'a forged clientFingerprint is refused and cannot bind identity (#671/#873)',
      async () => {
        // The client's Ed25519 signature only proves possession of
        // clientPublicKey; AuthResponseMessage.clientFingerprint is a
        // client-supplied wire field the signature says nothing about. An
        // already-authorized client lying about its OWN fingerprint (claiming
        // an arbitrary forged value instead of its real one) must still get
        // no authenticated identity bound to the connection (#873 rejects the mismatch).
        const ws = new MockWebSocket();
        const events: string[] = [];
        let authFailedError: string | null = null;
        const disconnected = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () =>
              disconnected.reject(new Error('Expected forged fingerprint refusal')),
            onAuthFailed: (error) => {
              events.push('auth_failed');
              authFailedError = error;
            },
            onDisconnect: () => {
              events.push('disconnect');
              disconnected.resolve();
            },
          },
          { authenticator },
        );

        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };
        const signature = await sign(clientIdentity.privateKey, fromBase64(challenge.challenge));
        const forgedClaim = 'forged-victim-fingerprint-0000';
        conn.handleMessage(
          serialize(createAuthResponse(clientPublicKeyBase64, signature, forgedClaim)),
        );
        await waitWithLimit(disconnected.promise, 'disconnect on forged fingerprint');

        // Require the refusal itself before the close so a handshake timer cannot pass.
        expect(events).toEqual(['auth_failed', 'disconnect']);
        expect(authFailedError).toBe('FINGERPRINT_MISMATCH');
        const result = ws.lastOfType('auth_result') as ProtocolMessage & {
          success: boolean;
          error?: string;
        };
        expect(result).toBeDefined();
        expect(result.success).toBe(false);
        expect(result.error).toBe('FINGERPRINT_MISMATCH');
        expect(conn.connectionState).toBe('disconnected');
        expect(conn.connectionClientFingerprint).toBeNull();
        expect(conn.connectionClientFingerprint).not.toBe(forgedClaim);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'PoC: a fresh throwaway keypair cannot bind a forged victim fingerprint via TOFU (#671 critical)',
      async () => {
        // Reproduces the reported exploit: an attacker who owns no authorized
        // key generates a brand-new keypair, completes a perfectly valid
        // signature over the challenge with it, and claims the VICTIM's real
        // fingerprint in AuthResponseMessage.clientFingerprint. Before the fix,
        // Connection bound that claim directly, so the attacker's connection
        // would present as the victim's authenticated identity — which, paired
        // with the victim's (guessable/replayable) deviceId, would pass the
        // same-device reclaim check in SessionRegistry and evict the victim.
        const tofuAuthenticator = new Authenticator({
          identity: serverIdentity,
          identityStore: store,
        });

        const attackerIdFile = await createIdentity('attackerpass');
        const attackerIdentity = await unlockIdentity(attackerIdFile, 'attackerpass');
        // Deliberately NOT authorizing attackerIdFile.publicKey up front — TOFU
        // is what lets a never-seen key complete authentication.

        const ws = new MockWebSocket();
        const events: string[] = [];
        let authFailedError: string | null = null;
        const disconnected = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () => disconnected.reject(new Error('Expected forged TOFU refusal')),
            onAuthFailed: (error) => {
              events.push('auth_failed');
              authFailedError = error;
            },
            onDisconnect: () => {
              events.push('disconnect');
              disconnected.resolve();
            },
          },
          {
            authenticator: tofuAuthenticator,
          },
        );

        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };
        const signature = await sign(attackerIdentity.privateKey, fromBase64(challenge.challenge));
        // Attacker claims the VICTIM's real fingerprint (clientFingerprint, from
        // the shared beforeEach) while signing with their OWN key.
        conn.handleMessage(
          serialize(createAuthResponse(attackerIdFile.publicKey, signature, clientFingerprint)),
        );
        await waitWithLimit(disconnected.promise, 'disconnect on forged TOFU claim');

        // Require the refusal itself before the close so a handshake timer cannot pass.
        expect(events).toEqual(['auth_failed', 'disconnect']);
        expect(authFailedError).toBe('FINGERPRINT_MISMATCH');
        const result = ws.lastOfType('auth_result') as ProtocolMessage & {
          success: boolean;
          error?: string;
        };
        expect(result).toBeDefined();
        expect(result.success).toBe(false);
        expect(result.error).toBe('FINGERPRINT_MISMATCH');
        // Auth fails: neither trust nor a pending request is created for a spoofed identity.
        expect(conn.connectionState).toBe('disconnected');
        // No identity is bound, especially not the victim claim.
        const attackerDerivedFingerprint = await fingerprint(fromBase64(attackerIdFile.publicKey));
        expect(conn.connectionClientFingerprint).toBeNull();
        expect(conn.connectionClientFingerprint).not.toBe(clientFingerprint);

        // No grant or candidate exists under either fingerprint.
        expect(store.isAuthorized(attackerIdFile.publicKey, attackerDerivedFingerprint)).toBe(
          false,
        );
        expect(store.listPendingKeys()).toHaveLength(0);
      },
      TEST_TIMEOUT_MS,
    );

    test('rejects non-auth messages during authenticating state', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, { authenticator });

      // Try sending user_input during authenticating state
      const hello = createHello('test-client', '1.0.0');
      conn.handleMessage(serialize(hello));

      // Should get AUTH_REQUIRED error
      const errorMsg = ws.lastOfType('error') as ProtocolMessage & { code: string };
      expect(errorMsg).toBeDefined();
      expect(errorMsg.code).toBe('AUTH_REQUIRED');
      expect(conn.connectionState).toBe('authenticating');
    });

    test('allows ping during authenticating state', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, { authenticator });

      const ping = createPing();
      conn.handleMessage(serialize(ping));

      // Should get pong back (not AUTH_REQUIRED)
      const pong = ws.lastOfType('pong');
      expect(pong).toBeDefined();
    });

    test(
      'closes connection on failed auth',
      async () => {
        const ws = new MockWebSocket();
        let authFailed = false;
        const disconnected = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () => disconnected.reject(new Error('Expected failed auth')),
            onAuthFailed: () => {
              authFailed = true;
            },
            onDisconnect: () => disconnected.resolve(),
          },
          { authenticator },
        );

        // Create unauthorized client
        const unknownId = await createIdentity('unknown');
        const unknownUnlocked = await unlockIdentity(unknownId, 'unknown');

        const challenge = ws.sentMessages[0] as ProtocolMessage & { challenge: string };
        const challengeData = fromBase64(challenge.challenge);
        const signature = await sign(unknownUnlocked.privateKey, challengeData);
        const response = createAuthResponse(unknownId.publicKey, signature, unknownId.fingerprint);

        conn.handleMessage(serialize(response));
        await waitWithLimit(disconnected.promise, 'disconnect on failed auth');

        expect(authFailed).toBe(true);
        expect(conn.connectionState).toBe('disconnected');

        // Should have sent auth_result(failure)
        const result = ws.lastOfType('auth_result') as ProtocolMessage & {
          success: boolean;
          error?: string;
        };
        expect(result).toBeDefined();
        expect(result.success).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'sends auth_result(false) with VERIFICATION_ERROR on malformed signature',
      async () => {
        const ws = new MockWebSocket();
        let authFailedError: string | null = null;
        const disconnected = Promise.withResolvers<void>();
        const conn = new Connection(
          ws as unknown as WebSocket,
          {
            onAuthSuccess: () =>
              disconnected.reject(new Error('Expected malformed signature refusal')),
            onAuthFailed: (error) => {
              authFailedError = error;
            },
            onError: () => {},
            onDisconnect: () => disconnected.resolve(),
          },
          { authenticator },
        );

        // Send a malformed auth_response (valid structure but invalid base64 signature)
        const malformed = createAuthResponse(
          clientPublicKeyBase64,
          'not-valid-base64!!!',
          clientFingerprint,
        );
        conn.handleMessage(serialize(malformed));
        await waitWithLimit(disconnected.promise, 'disconnect on malformed signature');

        // Should have sent auth_result(false) with VERIFICATION_ERROR
        expect(authFailedError).toBe('VERIFICATION_ERROR');
        const result = ws.lastOfType('auth_result') as ProtocolMessage & {
          success: boolean;
          error?: string;
        };
        expect(result).toBeDefined();
        expect(result.success).toBe(false);
        expect(result.error).toBe('VERIFICATION_ERROR');
        expect(conn.connectionState).toBe('disconnected');
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('without auth', () => {
    test('starts in connecting state', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, {});

      expect(conn.connectionState).toBe('connecting');
      // No auth_challenge sent
      expect(ws.sentMessages.length).toBe(0);
    });

    test('connectionClientFingerprint stays null with no authenticator (#671)', () => {
      // No authenticator configured (auth disabled daemon-wide, or the peer
      // was loopback-exempted): there is no authenticated identity to bind,
      // so the same-device reclaim check (#671) must fall back to
      // deviceId-only matching for this connection.
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, {});

      const hello = createHello('test-client', '1.0.0');
      conn.handleMessage(serialize(hello));

      expect(conn.connectionState).toBe('connected');
      expect(conn.connectionClientFingerprint).toBeNull();
    });

    test('accepts hello and transitions to connected', () => {
      const ws = new MockWebSocket();
      let connectedSessionId: string | null = null;
      const conn = new Connection(
        ws as unknown as WebSocket,
        {
          onConnect: (sessionId) => {
            connectedSessionId = sessionId;
          },
        },
        { skipHelloAck: false },
      );

      const hello = createHello('test-client', '1.0.0');
      conn.handleMessage(serialize(hello));

      expect(conn.connectionState).toBe('connected');
      expect(String(connectedSessionId)).toBe(conn.id);
    });

    test('rejects messages before hello', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(ws as unknown as WebSocket, {}, {});

      const input = createUserInput('session-1', 'test');
      conn.handleMessage(serialize(input));

      // Should get NOT_CONNECTED error
      const errorMsg = ws.lastOfType('error') as ProtocolMessage & { code: string };
      expect(errorMsg).toBeDefined();
      expect(errorMsg.code).toBe('NOT_CONNECTED');
    });
  });

  describe('connection timeout', () => {
    test(
      'times out during authenticating state',
      async () => {
        const shortWs = new MockWebSocket();
        const longWs = new MockWebSocket();
        let shortDisconnected = false;
        let longDisconnected = false;
        const shortDone = Promise.withResolvers<void>();
        // Construct the 60 s connection first so a hardcoded timeout closes it
        // no later than the 50 ms connection.
        const longConn = new Connection(
          longWs as unknown as WebSocket,
          {
            onDisconnect: () => {
              longDisconnected = true;
            },
          },
          { authenticator, connectionTimeout: 60_000 },
        );
        const shortConn = new Connection(
          shortWs as unknown as WebSocket,
          {
            onDisconnect: () => {
              shortDisconnected = true;
              shortDone.resolve();
            },
          },
          { authenticator, connectionTimeout: 50 },
        );

        try {
          await waitWithLimit(shortDone.promise, 'authenticating timeout disconnect');
          expect(shortDisconnected).toBe(true);
          expect(shortConn.connectionState).toBe('disconnected');
          expect(longDisconnected).toBe(false);
          expect(longConn.connectionState).toBe('authenticating');
        } finally {
          longConn.handleClose();
        }
      },
      TEST_TIMEOUT_MS,
    );

    test(
      'times out during connecting state (no hello received)',
      async () => {
        const shortWs = new MockWebSocket();
        const longWs = new MockWebSocket();
        let shortDisconnected = false;
        let longDisconnected = false;
        const shortDone = Promise.withResolvers<void>();
        // Construct the 60 s connection first so a hardcoded timeout closes it
        // no later than the 50 ms connection.
        const longConn = new Connection(
          longWs as unknown as WebSocket,
          {
            onDisconnect: () => {
              longDisconnected = true;
            },
          },
          { connectionTimeout: 60_000 },
        );
        const shortConn = new Connection(
          shortWs as unknown as WebSocket,
          {
            onDisconnect: () => {
              shortDisconnected = true;
              shortDone.resolve();
            },
          },
          { connectionTimeout: 50 },
        );

        try {
          await waitWithLimit(shortDone.promise, 'connecting timeout disconnect');
          expect(shortDisconnected).toBe(true);
          expect(shortConn.connectionState).toBe('disconnected');
          expect(longDisconnected).toBe(false);
          expect(longConn.connectionState).toBe('connecting');
        } finally {
          longConn.handleClose();
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('cleanup', () => {
    test('removes pending auth challenge on close during auth', () => {
      const ws = new MockWebSocket();
      const conn = new Connection(
        ws as unknown as WebSocket,
        {
          onDisconnect: () => {},
        },
        { authenticator },
      );

      // Close during authenticating state
      conn.handleClose();

      expect(conn.connectionState).toBe('disconnected');
    });
  });
});

describe('Connection answer extraction (#627)', async () => {
  function connectedConn(
    onAnswer: (
      sessionId: UUID,
      questionId: UUID,
      answer: string,
      claudeSessionId?: UUID,
      extra?: AnswerExtras,
    ) => void,
  ): { conn: Connection; answered: Promise<void> } {
    let delivered!: () => void;
    const answered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const ws = new MockWebSocket();
    const conn = new Connection(
      ws as unknown as WebSocket,
      {
        onAnswer: (...args) => {
          onAnswer(...args);
          delivered();
        },
      },
      { skipHelloAck: false },
    );
    conn.handleMessage(serialize(createHello('c', '1.0.0')));
    return { conn, answered };
  }
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;
  const QID = 'q0000000-0000-0000-0000-000000000000' as UUID;

  test('a cancel message forwards extra.cancel = true', async () => {
    let captured: AnswerExtras | undefined;
    let called = false;
    const { conn, answered } = connectedConn((_s, _q, _a, _c, extra) => {
      called = true;
      captured = extra;
    });
    conn.handleMessage(serialize(createCancelQuestion(SID, QID)));
    await answered;
    expect(called).toBe(true);
    expect(captured).toEqual({ selections: undefined, cancel: true });
  });

  test('a selections message forwards extra.selections (no cancel)', async () => {
    const sels = [{ questionIndex: 0, optionIndices: [1] }];
    let captured: AnswerExtras | undefined;
    const { conn, answered } = connectedConn((_s, _q, _a, _c, extra) => {
      captured = extra;
    });
    conn.handleMessage(serialize(createAuqAnswer(SID, QID, sels)));
    await answered;
    expect(captured?.selections).toEqual(sels);
    expect(captured?.cancel).toBeUndefined();
  });

  test('a plain answer forwards undefined extra', async () => {
    let captured: AnswerExtras | undefined = { cancel: true }; // sentinel != undefined
    const { conn, answered } = connectedConn((_s, _q, _a, _c, extra) => {
      captured = extra;
    });
    conn.handleMessage(serialize(createAnswer(SID, QID, 'y')));
    await answered;
    expect(captured).toBeUndefined();
  });
});
