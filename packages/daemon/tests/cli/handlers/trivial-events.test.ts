import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProtocolMessage, UUID } from '@remi/shared';
import { generateId } from '@remi/shared';
import type { MessageAPI } from '../../../src/api/message-api.ts';
import { createTrivialHandlers } from '../../../src/cli/handlers/trivial-events.ts';
import { __resetLoggerForTests, configureLogger } from '../../../src/cli/logger.ts';
import type { PTYSession } from '../../../src/pty/pty-session.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { headlessLaunch } from '../../helpers/headless-launch.ts';
import { emptySidecar } from '../../helpers/no-profiles-policy.ts';

const CID = 'conn0000-0000-0000-0000-000000000000' as UUID;
const REQ = 'req00000-0000-0000-0000-000000000000' as UUID;

interface SendCapture {
  calls: Array<{ connectionId: UUID; message: ProtocolMessage }>;
}

function makeSend(): {
  send: (connectionId: UUID, message: ProtocolMessage) => boolean;
  captured: SendCapture;
} {
  const captured: SendCapture = { calls: [] };
  return {
    send: (connectionId, message) => {
      captured.calls.push({ connectionId, message });
      return true;
    },
    captured,
  };
}

describe('createTrivialHandlers', () => {
  let tmpDir: string;
  let sessionStore: SessionStore;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-trivial-'));
    sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    sessionRegistry = new SessionRegistry({ maxReplayHistory: 10 });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await sessionRegistry.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('onRegisterDeviceToken forwards token/platform/connection to the store (#603 P6)', () => {
    // The map + rotation prune + persistence now live in DeviceTokenStore (see
    // device-token-store.test.ts); the handler just forwards.
    const calls: Array<{ token: string; platform: string; connectionId: UUID }> = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: (token, platform, connectionId) =>
        calls.push({ token, platform, connectionId }),
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    handlers.onRegisterDeviceToken(CID, 'ios-device-token-abc', 'ios');

    expect(calls).toEqual([{ token: 'ios-device-token-abc', platform: 'ios', connectionId: CID }]);
  });

  test('#968: onRegisterDeviceToken resolves push preferences before the store sees them', () => {
    // Sanitizing at the boundary is what lets everything downstream treat
    // `pushPrefs` as a definitely-boolean pair instead of re-deciding what a
    // missing or malformed field meant.
    const calls: Array<{ token: string; prefs: unknown }> = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: (token, _platform, _connectionId, pushPrefs) =>
        calls.push({ token, prefs: pushPrefs }),
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    // No preferences sent -> everything on.
    handlers.onRegisterDeviceToken(CID, 'tok-none', 'ios');
    // Explicit mute, honored.
    handlers.onRegisterDeviceToken(CID, 'tok-muted', 'ios', { turnComplete: false });
    // Malformed: `'false'` is truthy, so a coercing handler would mute here.
    handlers.onRegisterDeviceToken(CID, 'tok-bad', 'ios', {
      questions: 'false',
    } as unknown as { questions?: boolean });

    expect(calls).toEqual([
      {
        token: 'tok-none',
        prefs: { questions: true, turnComplete: true, harnessDenied: true, turnFailed: true },
      },
      {
        token: 'tok-muted',
        prefs: { questions: true, turnComplete: false, harnessDenied: true, turnFailed: true },
      },
      {
        token: 'tok-bad',
        prefs: { questions: true, turnComplete: true, harnessDenied: true, turnFailed: true },
      },
    ]);
  });

  test('#1153: onRegisterDeviceToken carries a turnFailed mute through, and junk resolves ON', () => {
    const calls: Array<{ token: string; prefs: unknown }> = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: (token, _platform, _connectionId, pushPrefs) =>
        calls.push({ token, prefs: pushPrefs }),
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    handlers.onRegisterDeviceToken(CID, 'tok-muted', 'ios', { turnFailed: false });
    handlers.onRegisterDeviceToken(CID, 'tok-junk', 'ios', {
      turnFailed: 'false',
    } as unknown as { turnFailed?: boolean });

    expect(calls).toEqual([
      {
        token: 'tok-muted',
        prefs: { questions: true, turnComplete: true, harnessDenied: true, turnFailed: false },
      },
      {
        token: 'tok-junk',
        prefs: { questions: true, turnComplete: true, harnessDenied: true, turnFailed: true },
      },
    ]);
  });

  test('onUnregisterDeviceToken forwards token to the store (#690)', () => {
    const calls: string[] = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: (token) => calls.push(token),
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    handlers.onUnregisterDeviceToken(CID, 'ios-device-token-abc');

    expect(calls).toEqual(['ios-device-token-abc']);
  });

  test('onTerminalResize logs and returns when no session is attached', () => {
    const logs: string[] = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: (msg) => logs.push(msg) });

    // Real SessionRegistry, no connections -> getSessionForConnection returns undefined
    handlers.onTerminalResize(CID, 80, 24);

    expect(logs.some((m) => m.includes('Terminal resize ignored'))).toBe(true);
  });

  test('resize is last-writer-wins across multiple attached connections (#795)', () => {
    const resizes: Array<{ cols: number; rows: number }> = [];
    const pty = {
      id: generateId(),
      resize: (size: { cols: number; rows: number }) => {
        resizes.push(size);
      },
      close: async () => {},
    } as unknown as PTYSession;
    const messageApi = { bulletCount: 0 } as unknown as MessageAPI;
    const sessionId = sessionRegistry.createSessionId();
    sessionRegistry.registerSession(sessionId, '/test/dir', pty, messageApi);
    const connA = generateId();
    const connB = generateId();
    sessionRegistry.attachConnection(sessionId, connA);
    sessionRegistry.attachConnection(sessionId, connB);

    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    // Both attached connections can resize; there is no negotiation --
    // whichever call lands LAST wins, regardless of which connection sent it.
    handlers.onTerminalResize(connA, 80, 24);
    handlers.onTerminalResize(connB, 120, 40);
    handlers.onTerminalResize(connA, 100, 30);

    expect(resizes).toEqual([
      { cols: 80, rows: 24 },
      { cols: 120, rows: 40 },
      { cols: 100, rows: 30 },
    ]);
  });

  test('onTerminalResize does nothing for a session without a terminal (A3a)', () => {
    const logs: string[] = [];
    const launch = headlessLaunch();
    const sessionId = sessionRegistry.createSessionId();
    sessionRegistry.registerSession(sessionId, '/test/dir', launch, {
      bulletCount: 0,
    } as unknown as MessageAPI);
    sessionRegistry.attachConnection(sessionId, CID);
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: (msg) => logs.push(msg) });

    handlers.onTerminalResize(CID, 80, 24);

    expect(logs.some((m) => m.includes('has no terminal'))).toBe(true);
    expect(logs.some((m) => m.includes('Failed to resize'))).toBe(false);
    expect(launch.runtime.isRunning).toBe(true);
  });

  test('onError writes [error]-prefixed log in wrapper mode', () => {
    const logs: string[] = [];
    const { send } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: (msg) => logs.push(msg) });

    handlers.onError(CID, new Error('boom'));

    expect(logs.some((m) => m.startsWith('[error]') && m.includes('boom'))).toBe(true);
  });

  test('onSessionHistoryRequest sends session_history_response with real SessionStore', () => {
    const { send, captured } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    handlers.onSessionHistoryRequest(CID, REQ, 5);

    expect(captured.calls).toHaveLength(1);
    expect(captured.calls[0]?.message.type).toBe('session_history_response');
    expect(captured.calls[0]?.connectionId).toBe(CID);
  });

  test('onSessionHistoryRequest clamps limit to a minimum of 1', () => {
    const { send, captured } = makeSend();
    const handlers = createTrivialHandlers({
      sidecar: emptySidecar,
      profiles: () => ({ entries: {}, notices: [] }),
      registerDeviceToken: () => {},
      unregisterDeviceToken: () => {},
      sessionStore,
      sessionRegistry,
      send,
    });
    configureLogger({ writeLog: () => {} });

    handlers.onSessionHistoryRequest(CID, REQ, 0);
    handlers.onSessionHistoryRequest(CID, REQ, -5);

    expect(captured.calls).toHaveLength(2);
    // Empty history, but both should respond (not throw) with a response envelope.
    expect(captured.calls.every((c) => c.message.type === 'session_history_response')).toBe(true);
  });
});
