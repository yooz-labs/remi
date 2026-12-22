/**
 * Unified composer readiness projection across all four `SessionChatMode` values
 * (`pty_guarded`, `structured`, `acp_prompt`, `read_only`) on Direct, Relay, and offline routes,
 * plus legacy omission and unknown future wire values.
 */

import { describe, expect, test } from 'bun:test';
import type { HarnessId, SessionChatMode } from '@remi/shared';
import {
  AGY_ACP_CHAT_UNAVAILABLE,
  AGY_ACP_DIRECT_AUTH_REQUIRED,
  AGY_ACP_RELAY_CHAT_UNAVAILABLE,
  AGY_RELAY_CHAT_UNAVAILABLE,
  type ComposerConnection,
  type ComposerSession,
  projectComposerReadiness,
  resolveSessionChatMode,
} from '../../src/lib/composer-readiness.ts';
import type { ConnectionId, UISession } from '../../src/types/index.ts';

const SID = '11111111-1111-4111-8111-111111111111' as UISession['id'];
const CID = 'host:18765' as ConnectionId;
const THREAD = '22222222-2222-4222-8222-222222222222';

function makeSession(overrides: Partial<ComposerSession> = {}): ComposerSession {
  return {
    id: SID,
    connectionId: CID,
    connectionStatus: 'connected',
    source: 'daemon',
    ...overrides,
  };
}

function makeConnection(overrides: Partial<ComposerConnection> = {}): ComposerConnection {
  return {
    connectionId: CID,
    status: 'connected',
    mode: 'direct',
    sessionId: SID,
    attachState: 'attached',
    capabilities: ['structured_chat', 'workspaces'],
    protocolVersion: 1,
    signedDirect: true,
    harness: 'claude',
    harnessSessionId: THREAD,
    structuredChatNeedsReconnect: false,
    structuredChatPending: null,
    ...overrides,
  };
}

describe('resolveSessionChatMode', () => {
  test('prefers explicit session chatMode, scopes connection chatMode to matching session, else falls back', () => {
    expect(
      resolveSessionChatMode({
        id: SID,
        connectionId: CID,
        harness: 'agy',
        acceptsTypedChat: false,
        chatMode: 'acp_prompt',
      }),
    ).toEqual({
      chatMode: 'acp_prompt',
      explicit: true,
    });
    expect(
      resolveSessionChatMode(
        { id: SID, connectionId: CID, harness: 'agy', acceptsTypedChat: false },
        makeConnection({ mode: 'direct', sessionId: SID, chatMode: 'acp_prompt' }),
      ),
    ).toEqual({
      chatMode: 'acp_prompt',
      explicit: true,
    });
    // Mismatched sessionId on connection must NEVER bleed Claude's pty_guarded onto a read-only Agy row.
    const mismatchedConn = makeConnection({
      sessionId: '33333333-3333-4333-8333-333333333333',
      harness: 'claude',
      chatMode: 'pty_guarded',
    });
    const agyRow = makeSession({ harness: 'agy', acceptsTypedChat: false });
    expect(resolveSessionChatMode(agyRow, mismatchedConn)).toEqual({
      chatMode: 'read_only',
      explicit: false,
    });
    expect(projectComposerReadiness(agyRow, mismatchedConn)).toMatchObject({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'direct',
    });
    expect(
      resolveSessionChatMode({
        id: SID,
        connectionId: CID,
        harness: 'agy',
        acceptsTypedChat: true,
        chatMode: 'future_mode' as SessionChatMode,
      }),
    ).toEqual({
      chatMode: 'acp_prompt',
      explicit: false,
    });
    expect(
      resolveSessionChatMode({
        id: SID,
        connectionId: CID,
        harness: 'claude',
        acceptsTypedChat: undefined,
      }),
    ).toEqual({
      chatMode: 'pty_guarded',
      explicit: false,
    });
  });
});

describe('projectComposerReadiness', () => {
  test('pty_guarded (Claude): ready when connected and attached, read_only when queued or transcript', () => {
    const claude = makeSession({ harness: 'claude', chatMode: 'pty_guarded', acceptsTypedChat: true });
    expect(projectComposerReadiness(claude, makeConnection())).toEqual({
      status: 'ready',
      chatMode: 'pty_guarded',
      routeMode: 'direct',
    });
    expect(projectComposerReadiness(claude, makeConnection({ mode: 'relay' }))).toEqual({
      status: 'ready',
      chatMode: 'pty_guarded',
      routeMode: 'relay',
    });
    expect(projectComposerReadiness({ ...claude, attachState: 'queued' }, makeConnection())).toMatchObject({
      status: 'read_only',
      chatMode: 'pty_guarded',
    });
    expect(projectComposerReadiness({ ...claude, source: 'transcript' }, makeConnection())).toMatchObject({
      status: 'read_only',
      chatMode: 'pty_guarded',
    });
    expect(projectComposerReadiness(claude, makeConnection({ status: 'connecting' }))).toMatchObject({
      status: 'connecting',
      chatMode: 'pty_guarded',
    });
    expect(projectComposerReadiness(claude, makeConnection({ status: 'disconnected' }))).toMatchObject({
      status: 'unavailable',
      chatMode: 'pty_guarded',
      reason: 'offline',
    });
  });

  test('structured (Codex): delegates full readiness, stall guidance, and reconnect semantics', () => {
    const codex = makeSession({
      harness: 'codex',
      harnessSessionId: THREAD,
      chatMode: 'structured',
      acceptsTypedChat: true,
    });
    const directConn = makeConnection({ harness: 'codex', harnessSessionId: THREAD });
    expect(projectComposerReadiness(codex, directConn)).toEqual({
      status: 'ready',
      chatMode: 'structured',
      routeMode: 'direct',
      threadId: THREAD,
    });
    expect(
      projectComposerReadiness(
        { ...codex, harnessSessionId: null },
        makeConnection({ harness: 'codex', harnessSessionId: null }),
      ),
    ).toMatchObject({
      status: 'waiting_for_thread',
      chatMode: 'structured',
      routeMode: 'direct',
    });
    expect(
      projectComposerReadiness(
        codex,
        makeConnection({ harness: 'codex', structuredChatPending: { sessionId: SID, threadId: THREAD } }),
      ),
    ).toMatchObject({
      status: 'submitting',
      chatMode: 'structured',
      forCurrentSession: true,
    });
    expect(
      projectComposerReadiness(
        codex,
        makeConnection({ harness: 'codex', structuredChatNeedsReconnect: true }),
      ),
    ).toMatchObject({
      status: 'needs_reconnect',
      chatMode: 'structured',
    });
    expect(
      projectComposerReadiness(
        codex,
        makeConnection({
          mode: 'relay',
          sessionId: null,
          structuredChatRelayChildren: [
            {
              sessionId: SID,
              harness: 'codex',
              threadId: THREAD,
              attachState: 'attached',
              capabilitySupported: true,
            },
          ],
        }),
      ),
    ).toEqual({
      status: 'ready',
      chatMode: 'structured',
      routeMode: 'relay',
      threadId: THREAD,
    });
  });

  test('acp_prompt (Agy ACP): ready only on signed Direct with acceptsTypedChat !== false', () => {
    const acp = makeSession({
      harness: 'agy',
      chatMode: 'acp_prompt',
      acceptsTypedChat: true,
    });
    expect(projectComposerReadiness(acp, makeConnection({ harness: 'agy' }))).toEqual({
      status: 'ready',
      chatMode: 'acp_prompt',
      routeMode: 'direct',
    });
    // Unsigned Direct is refused without falsely pointing to a terminal.
    const unsigned = projectComposerReadiness(acp, makeConnection({ harness: 'agy', signedDirect: false }));
    expect(unsigned).toMatchObject({
      status: 'unavailable',
      chatMode: 'acp_prompt',
      routeMode: 'direct',
      reason: 'direct_unsigned',
      message: AGY_ACP_DIRECT_AUTH_REQUIRED,
    });
    expect(unsigned.status !== 'ready' && unsigned.message).not.toContain('reply in the terminal');

    // Relay with relayChatView masking acceptsTypedChat: false while preserving chatMode: 'acp_prompt'.
    // Explicit headless ACP must NOT tell the user to reply in a terminal.
    const relayAcp = makeSession({
      harness: 'agy',
      chatMode: 'acp_prompt',
      acceptsTypedChat: false,
    });
    const relayAcpReadiness = projectComposerReadiness(relayAcp, makeConnection({ mode: 'relay' }));
    expect(relayAcpReadiness).toEqual({
      status: 'unavailable',
      chatMode: 'acp_prompt',
      routeMode: 'relay',
      reason: 'relay_not_supported',
      message: AGY_ACP_RELAY_CHAT_UNAVAILABLE,
    });
    expect(relayAcpReadiness.status !== 'ready' && relayAcpReadiness.message).not.toContain('terminal');

    // Direct fenced/auth-off ACP: chatMode is still acp_prompt while acceptsTypedChat is false.
    const closedDirect = projectComposerReadiness(relayAcp, makeConnection({ harness: 'agy' }));
    expect(closedDirect).toEqual({
      status: 'unavailable',
      chatMode: 'acp_prompt',
      routeMode: 'direct',
      reason: 'acp_closed',
      message: AGY_ACP_CHAT_UNAVAILABLE,
    });
    expect(closedDirect.status !== 'ready' && closedDirect.message).not.toContain('reply in the terminal');
  });

  test('read_only (Agy PTY): distinguishes explicit read_only on Relay from legacy masked Relay', () => {
    // Modern daemon emits chatMode: 'read_only' for agy PTY, so even over Relay it is known PTY.
    const modernPty = makeSession({
      harness: 'agy',
      chatMode: 'read_only',
      acceptsTypedChat: false,
    });
    expect(projectComposerReadiness(modernPty, makeConnection({ mode: 'relay' }))).toEqual({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'relay',
      message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
    });
    expect(projectComposerReadiness(modernPty, makeConnection({ mode: 'direct' }))).toEqual({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'direct',
      message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
    });

    // Legacy daemon omits chatMode on Relay, so agy remains ambiguous and gets AGY_RELAY_CHAT_UNAVAILABLE.
    const legacyRelayAgy = makeSession({
      harness: 'agy',
      acceptsTypedChat: false,
    });
    expect(projectComposerReadiness(legacyRelayAgy, makeConnection({ mode: 'relay' }))).toEqual({
      status: 'unavailable',
      chatMode: 'read_only',
      routeMode: 'relay',
      reason: 'relay_not_supported',
      message: AGY_RELAY_CHAT_UNAVAILABLE,
    });
  });

  test('legacy Codex omitting chatMode matches v0.9.6 and pre-0.9.6 wire contracts', () => {
    // v0.9.6 read-only Codex sends acceptsTypedChat: false; stays read_only even if connection advertises structured_chat.
    const readOnlyLegacyCodex = makeSession({
      harness: 'codex',
      harnessSessionId: THREAD,
      acceptsTypedChat: false,
    });
    const signedDirectCap = makeConnection({
      harness: 'codex',
      harnessSessionId: THREAD,
      signedDirect: true,
      capabilities: ['structured_chat'],
    });
    expect(resolveSessionChatMode(readOnlyLegacyCodex, signedDirectCap)).toEqual({
      chatMode: 'read_only',
      explicit: false,
    });
    expect(projectComposerReadiness(readOnlyLegacyCodex, signedDirectCap)).toMatchObject({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'direct',
    });

    // Pre-0.9.6 (acceptsTypedChat omitted) and v0.9.6 writable Codex (acceptsTypedChat: true) resolve to structured.
    for (const acceptsTypedChat of [undefined, true] as const) {
      const writableLegacyCodex = makeSession({
        harness: 'codex',
        harnessSessionId: THREAD,
        ...(acceptsTypedChat !== undefined && { acceptsTypedChat }),
      });
      expect(resolveSessionChatMode(writableLegacyCodex, signedDirectCap)).toEqual({
        chatMode: 'structured',
        explicit: false,
      });
      expect(projectComposerReadiness(writableLegacyCodex, signedDirectCap)).toEqual({
        status: 'ready',
        chatMode: 'structured',
        routeMode: 'direct',
        threadId: THREAD,
      });

      // Unsigned Direct reports unavailable (signed-Direct required), never read_only.
      const unsignedDirectCap = makeConnection({
        harness: 'codex',
        harnessSessionId: THREAD,
        signedDirect: false,
        capabilities: ['structured_chat'],
      });
      expect(projectComposerReadiness(writableLegacyCodex, unsignedDirectCap)).toMatchObject({
        status: 'unavailable',
        chatMode: 'structured',
        routeMode: 'direct',
        reason: 'unsupported',
      });

      // Signed Direct without structured_chat capability reports unavailable (unsupported).
      const directNoCap = makeConnection({
        harness: 'codex',
        harnessSessionId: THREAD,
        signedDirect: true,
        capabilities: ['workspaces'],
      });
      expect(projectComposerReadiness(writableLegacyCodex, directNoCap)).toMatchObject({
        status: 'unavailable',
        chatMode: 'structured',
        routeMode: 'direct',
        reason: 'unsupported',
      });

      // Relay child with/without structured_chat capability reports ready vs unavailable (unsupported).
      const relayWithCap = makeConnection({
        mode: 'relay',
        sessionId: null,
        structuredChatRelayChildren: [
          {
            sessionId: SID,
            harness: 'codex',
            threadId: THREAD,
            attachState: 'attached',
            capabilitySupported: true,
          },
        ],
      });
      expect(projectComposerReadiness(writableLegacyCodex, relayWithCap)).toEqual({
        status: 'ready',
        chatMode: 'structured',
        routeMode: 'relay',
        threadId: THREAD,
      });
      const relayNoCap = makeConnection({
        mode: 'relay',
        sessionId: null,
        structuredChatRelayChildren: [
          {
            sessionId: SID,
            harness: 'codex',
            threadId: THREAD,
            attachState: 'attached',
            capabilitySupported: false,
          },
        ],
      });
      expect(projectComposerReadiness(writableLegacyCodex, relayNoCap)).toMatchObject({
        status: 'unavailable',
        chatMode: 'structured',
        routeMode: 'relay',
        reason: 'unsupported',
      });
    }
  });

  test('unknown harness without chatMode falls back safely by acceptsTypedChat', () => {
    const unknownOff = makeSession({ harness: 'opencode' as HarnessId, acceptsTypedChat: false });
    expect(projectComposerReadiness(unknownOff, makeConnection())).toMatchObject({
      status: 'read_only',
      chatMode: 'read_only',
    });
    const unknownOn = makeSession({ harness: 'opencode' as HarnessId, acceptsTypedChat: true });
    expect(projectComposerReadiness(unknownOn, makeConnection())).toEqual({
      status: 'ready',
      chatMode: 'pty_guarded',
      routeMode: 'direct',
    });
  });
});
