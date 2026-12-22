/**
 * The session's static chat writer on the wire (#1881 P2): `sessionHasChatWriter` decides it from
 * the harness session's own fields, and the session list and every hello_ack for the session carry
 * it as `acceptsTypedChat`. A real registry, session store, binding store and Claude harness, as in
 * `session-list-entries.test.ts`; the PTY is a stand-in, as in the handler tests.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HelloAckMessage, ProtocolMessage, SessionChatMode, UUID } from '@remi/shared';
import { generateId } from '@remi/shared';
import type { MessageAPI } from '../../../src/api/message-api.ts';
import {
  createConnectionHandlers,
  createConnectionHello,
} from '../../../src/cli/handlers/connection-events.ts';
import {
  buildSessionList,
  sessionChatMode,
  sessionHasChatWriter,
} from '../../../src/cli/handlers/session-list-entries.ts';
import { __resetLoggerForTests, configureLogger } from '../../../src/cli/logger.ts';
import {
  __resetSessionStateForTests,
  setPrimarySessionId,
} from '../../../src/cli/session-state.ts';
import { ClaudeHarness } from '../../../src/harness/index.ts';
import type { HarnessPromptWriter, HarnessStructuredChat } from '../../../src/harness/types.ts';
import type { PTYSession } from '../../../src/pty/pty-session.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../../src/transcript/transcript-discovery.ts';
import { emptySidecar, noProfiles, noRecord } from '../../helpers/no-profiles-policy.ts';

/** Present means "a structured writer exists"; only its presence is read here. */
const STRUCTURED = {} as HarnessStructuredChat;
const ACP_WRITER = { retired: () => false } as HarnessPromptWriter;
const RETIRED_ACP_WRITER = { retired: () => true } as HarnessPromptWriter;

/** The four shapes the harnesses build today (agy-session.ts, acp-session.ts, codex-session.ts, claude-session.ts). */
const AGY_PTY = { acceptsTypedChat: false } as const;
const AGY_ACP = { acceptsTypedChat: true, promptWriter: ACP_WRITER } as const;
const AGY_ACP_RETIRED = { acceptsTypedChat: false, promptWriter: RETIRED_ACP_WRITER } as const;
const CODEX = { acceptsTypedChat: false, structuredChat: STRUCTURED } as const;
const CLAUDE = {} as const;

const CID = 'conn0000-0000-0000-0000-000000000000' as UUID;

describe('sessionHasChatWriter (#1881 P2)', () => {
  test('an agy PTY session, with neither typed chat nor a structured writer, is false', () => {
    expect(sessionHasChatWriter(AGY_PTY)).toBe(false);
  });

  test('a Claude session (typed chat by default) is true', () => {
    expect(sessionHasChatWriter(CLAUDE)).toBe(true);
    expect(sessionHasChatWriter({ acceptsTypedChat: true })).toBe(true);
  });

  test('a Codex session refuses typed chat but has a structured writer, so it is true', () => {
    expect(sessionHasChatWriter(CODEX)).toBe(true);
  });

  test('no session is unknown', () => {
    expect(sessionHasChatWriter(undefined)).toBeUndefined();
  });
});

describe('sessionChatMode', () => {
  test('maps all four harness shapes truthfully', () => {
    expect(sessionChatMode(CLAUDE)).toBe('pty_guarded');
    expect(sessionChatMode({ acceptsTypedChat: true })).toBe('pty_guarded');
    expect(sessionChatMode(CODEX)).toBe('structured');
    expect(sessionChatMode(AGY_ACP)).toBe('acp_prompt');
    expect(sessionChatMode(AGY_PTY)).toBe('read_only');
    expect(sessionChatMode(undefined)).toBeUndefined();
  });

  test('a retired ACP session still reports chatMode acp_prompt so headless identity is preserved', () => {
    expect(sessionChatMode(AGY_ACP_RETIRED)).toBe('acp_prompt');
  });
});

describe('acceptsTypedChat on the wire', () => {
  let tmpDir: string;
  let sessionRegistry: SessionRegistry;
  let sessionStore: SessionStore;
  let sessionId: UUID;
  let sent: ProtocolMessage[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-accepts-chat-'));
    sessionRegistry = new SessionRegistry({ orphanTimeoutMs: 1000 });
    sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    sessionId = sessionRegistry.createSessionId();
    sessionRegistry.registerSession(
      sessionId,
      '/test/dir',
      {
        id: generateId(),
        write: () => {},
        submitInput: async () => {},
        close: async () => {},
      } as unknown as PTYSession,
      { getFullBulletContent: () => null, bulletCount: 0 } as unknown as MessageAPI,
    );
    sent = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    __resetSessionStateForTests();
    await sessionRegistry.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function listed(
    acceptsTypedChat?: (id: UUID) => boolean | undefined,
    chatMode?: (id: UUID) => SessionChatMode | undefined,
  ) {
    const discovery = new TranscriptDiscovery({ projectsDir: path.join(tmpDir, 'projects') });
    return buildSessionList(
      {
        profiles: noProfiles,
        sidecar: emptySidecar,
        profileOfSession: noRecord,
        withholdTranscriptPaths: false,
        sessionRegistry,
        bindingStore: new SessionBindingStore(sessionStore),
        transcriptDiscovery: discovery,
        harness: new ClaudeHarness(discovery),
        ...(acceptsTypedChat && { acceptsTypedChat }),
        ...(chatMode && { chatMode }),
      },
      false,
    ).own;
  }

  const getter = (shape: Parameters<typeof sessionHasChatWriter>[0]) => (id: UUID) =>
    id === sessionId ? sessionHasChatWriter(shape) : undefined;
  const modeGetter = (shape: Parameters<typeof sessionChatMode>[0]) => (id: UUID) =>
    id === sessionId ? sessionChatMode(shape) : undefined;

  describe('session list entry', () => {
    test('an agy PTY session is listed with acceptsTypedChat false', () => {
      expect(listed(getter(AGY_PTY))[0]?.acceptsTypedChat).toBe(false);
    });

    test('Claude and Codex sessions are listed with acceptsTypedChat true', () => {
      expect(listed(getter(CLAUDE))[0]?.acceptsTypedChat).toBe(true);
      expect(listed(getter(CODEX))[0]?.acceptsTypedChat).toBe(true);
    });

    test('all four chatMode values are emitted on session list entries', () => {
      expect(listed(getter(CLAUDE), modeGetter(CLAUDE))[0]?.chatMode).toBe('pty_guarded');
      expect(listed(getter(CODEX), modeGetter(CODEX))[0]?.chatMode).toBe('structured');
      expect(listed(getter(AGY_ACP), modeGetter(AGY_ACP))[0]?.chatMode).toBe('acp_prompt');
      expect(listed(getter(AGY_PTY), modeGetter(AGY_PTY))[0]?.chatMode).toBe('read_only');
      expect(listed()[0]).not.toHaveProperty('chatMode');
    });

    test('unknown (no getter, or no session behind the id) omits the field', () => {
      expect(listed()[0]).not.toHaveProperty('acceptsTypedChat');
      expect(listed(() => undefined)[0]).not.toHaveProperty('acceptsTypedChat');
    });

    test('the raw entry served after a failed store lookup still carries it', () => {
      // Two records of one session make every lookup by its id ambiguous, so it throws.
      const record = {
        remiSessionId: sessionId,
        claudeSessionId: null,
        projectPath: '/test/dir',
        port: 8765,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        exitedAt: null,
        exitCode: null,
      };
      fs.writeFileSync(
        path.join(tmpDir, 'sessions.json'),
        JSON.stringify({ version: 1, sessions: [record, { ...record, port: 8766 }] }),
      );
      const own = listed(getter(AGY_PTY));
      expect(own[0]).not.toHaveProperty('harness');
      expect(own[0]?.acceptsTypedChat).toBe(false);
    });
  });

  describe('hello_ack', () => {
    function handlers(
      acceptsTypedChat?: (id: UUID) => boolean | undefined,
      hubMode = false,
      chatMode?: (id: UUID) => SessionChatMode | undefined,
    ) {
      return createConnectionHandlers({
        sessionRegistry,
        currentOwnedSession: () => null,
        hubMode,
        harnessId: 'agy',
        harnesses: () => ['claude', 'agy'],
        ...(acceptsTypedChat && { acceptsTypedChat }),
        ...(chatMode && { chatMode }),
        trackConnection: () => {},
        untrackConnection: () => {},
        onConnectionAdded: () => {},
        onConnectionRemoved: () => {},
        cancelOrphanTimeout: () => {},
        send: (_id, message) => {
          sent.push(message);
          return true;
        },
        remiVersion: '9.9.9-test',
      });
    }
    const ack = () => sent.find((m): m is HelloAckMessage => m.type === 'hello_ack');

    test('an attaching client learns acceptsTypedChat false before any session list', async () => {
      setPrimarySessionId(sessionId);
      await handlers(getter(AGY_PTY)).onConnect(CID, {
        adapterType: 'websocket',
        platformData: { kind: 'websocket' },
      });
      expect(ack()?.sessionId).toBe(sessionId);
      expect(ack()?.acceptsTypedChat).toBe(false);
    });

    test('a query-mode ack for the session carries it too', async () => {
      setPrimarySessionId(sessionId);
      await handlers(getter(CODEX)).onConnect(CID, {
        adapterType: 'websocket',
        platformData: { kind: 'websocket', mode: 'query' },
      });
      expect(ack()?.acceptsTypedChat).toBe(true);
    });

    test('a session-less ack never names it', async () => {
      await handlers(() => false).onConnect(CID, {
        adapterType: 'websocket',
        platformData: { kind: 'websocket' },
      });
      expect(ack()?.sessionId).toBeNull();
      expect(ack()).not.toHaveProperty('acceptsTypedChat');
    });

    test('an ack from a daemon without the getter omits it', async () => {
      setPrimarySessionId(sessionId);
      await handlers().onConnect(CID, {
        adapterType: 'websocket',
        platformData: { kind: 'websocket' },
      });
      expect(ack()).not.toHaveProperty('acceptsTypedChat');
    });

    test('the readiness refresh hello carries it, so a refresh does not clear it', () => {
      const refreshed = createConnectionHello(
        {
          capabilities: [],
          remiVersion: '9.9.9-test',
          harnesses: () => ['agy'],
          acceptsTypedChat: getter(AGY_PTY),
          chatMode: modeGetter(AGY_PTY),
        },
        CID,
        sessionId,
        { attachState: 'attached' },
      );
      expect(refreshed.acceptsTypedChat).toBe(false);
      expect(refreshed.chatMode).toBe('read_only');
    });

    test('hello_ack emits all four chatMode values and omits chatMode on session-less acks', async () => {
      setPrimarySessionId(sessionId);
      for (const [shape, expected] of [
        [CLAUDE, 'pty_guarded'],
        [CODEX, 'structured'],
        [AGY_ACP, 'acp_prompt'],
        [AGY_PTY, 'read_only'],
      ] as const) {
        sent = [];
        await handlers(getter(shape), false, modeGetter(shape)).onConnect(CID, {
          adapterType: 'websocket',
          platformData: { kind: 'websocket' },
        });
        expect(ack()?.chatMode).toBe(expected);
      }
      __resetSessionStateForTests();
      sent = [];
      await handlers(
        () => false,
        true,
        () => 'read_only',
      ).onConnect(CID, {
        adapterType: 'websocket',
        platformData: { kind: 'websocket' },
      });
      expect(ack()?.sessionId).toBeNull();
      expect(ack()).not.toHaveProperty('chatMode');
    });
  });
});
