/**
 * Unified composer readiness projection across all three `SessionChatMode` values
 * (`pty_guarded`, `structured`, `read_only`) on Direct, Relay, and offline routes,
 * plus legacy omission and unknown future wire values.
 */

import { describe, expect, test } from 'bun:test';
import { type ChatSubmitRequest, type HarnessId, type SessionChatMode, generateId } from '@remi/shared';
import {
  type ComposerConnection,
  type ComposerSession,
  projectComposerReadiness,
} from '../../src/lib/composer-readiness.ts';
import {
  canSendTypedInputWithConnection,
  resolveSessionChatMode,
  submitStructuredChatWithConnection,
} from '../../src/lib/legacy-composer.ts';
import { StructuredChatController } from '../../src/lib/structured-chat.ts';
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
    // A daemon older than the composer: its ack decided the legacy path for this session.
    composerRoutes: [
      {
        sessionId: SID,
        path: 'legacy',
        composer: null,
        attachState: 'attached',
        binding: { harness: 'claude', harnessSessionId: THREAD },
      },
    ],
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
        chatMode: 'read_only',
      }),
    ).toEqual({
      chatMode: 'read_only',
      explicit: true,
    });
    expect(
      resolveSessionChatMode(
        { id: SID, connectionId: CID, harness: 'codex', acceptsTypedChat: true },
        makeConnection({ mode: 'direct', sessionId: SID, chatMode: 'structured' }),
      ),
    ).toEqual({
      chatMode: 'structured',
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
      chatMode: 'read_only',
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

  test('read_only (Agy PTY): always read-only with terminal copy on Direct and Relay', () => {
    const agyReadOnly = makeSession({
      harness: 'agy',
      chatMode: 'read_only',
      acceptsTypedChat: false,
    });
    expect(projectComposerReadiness(agyReadOnly, makeConnection({ mode: 'relay' }))).toEqual({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'relay',
      message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
    });
    expect(projectComposerReadiness(agyReadOnly, makeConnection({ mode: 'direct' }))).toEqual({
      status: 'read_only',
      chatMode: 'read_only',
      routeMode: 'direct',
      message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
    });

    // Even a legacy daemon omitting chatMode (or sending acceptsTypedChat: true) resolves agy to read_only.
    for (const acceptsTypedChat of [undefined, false, true] as const) {
      const legacyAgy = makeSession({
        harness: 'agy',
        ...(acceptsTypedChat !== undefined && { acceptsTypedChat }),
      });
      for (const mode of ['direct', 'relay'] as const) {
        expect(projectComposerReadiness(legacyAgy, makeConnection({ mode }))).toEqual({
          status: 'read_only',
          chatMode: 'read_only',
          routeMode: mode,
          message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
        });
      }
    }

    // Conflicting wire fields (e.g. chatMode: 'pty_guarded' or 'structured' on an agy row)
    // still enforce read_only on both Direct and Relay routes.
    for (const conflictingMode of ['pty_guarded', 'structured'] as const) {
      for (const acceptsTypedChat of [false, true, undefined] as const) {
        const conflictingAgy = makeSession({
          harness: 'agy',
          chatMode: conflictingMode,
          ...(acceptsTypedChat !== undefined && { acceptsTypedChat }),
        });
        for (const mode of ['direct', 'relay'] as const) {
          expect(resolveSessionChatMode(conflictingAgy, makeConnection({ mode }))).toEqual({
            chatMode: 'read_only',
            explicit: false,
          });
          expect(projectComposerReadiness(conflictingAgy, makeConnection({ mode }))).toEqual({
            status: 'read_only',
            chatMode: 'read_only',
            routeMode: mode,
            message: 'This Antigravity session is read-only from Remi; reply in the terminal.',
          });
        }
      }
    }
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

describe('send entry-point chatMode enforcement', () => {
  function makeController() {
    const generation = {};
    const sent: ChatSubmitRequest[] = [];
    const controller = new StructuredChatController(
      {
        context: (sessionId, threadId) => ({ generation, sessionId, threadId }),
        send: (request) => {
          sent.push(request);
          return true;
        },
      },
      1000,
    );
    controller.syncGeneration(generation);
    return { controller, sent };
  }

  test('submitStructuredChatWithConnection refuses read_only Codex rows even with a ready Direct or Relay attachment', () => {
    const readyDirect = makeConnection({
      mode: 'direct',
      harness: 'codex',
      harnessSessionId: THREAD,
      signedDirect: true,
      capabilities: ['structured_chat'],
    });
    const readyRelay = makeConnection({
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

    const readOnlyRows: ComposerSession[] = [
      // Explicit chatMode: 'read_only' even if acceptsTypedChat is true or omitted.
      makeSession({
        harness: 'codex',
        harnessSessionId: THREAD,
        chatMode: 'read_only',
        acceptsTypedChat: true,
      }),
      makeSession({
        harness: 'codex',
        harnessSessionId: THREAD,
        chatMode: 'read_only',
      }),
      // Legacy v0.9.6 read-only Codex (chatMode omitted, acceptsTypedChat: false).
      makeSession({
        harness: 'codex',
        harnessSessionId: THREAD,
        acceptsTypedChat: false,
      }),
    ];

    for (const row of readOnlyRows) {
      for (const conn of [readyDirect, readyRelay]) {
        const { controller, sent } = makeController();
        const handoff = submitStructuredChatWithConnection(
          conn,
          controller,
          row,
          'must not send',
          generateId(),
        );
        expect(handoff).toMatchObject({
          started: false,
          outcome: { outcome: 'refused', code: 'unsupported' },
        });
        expect(sent).toEqual([]);
        expect(controller.pendingTarget).toBeNull();
        controller.dispose();
      }
    }

    // Relay child hello_ack advertising read_only also blocks send when row omits chatMode.
    const relayReadOnlyChild = makeConnection({
      mode: 'relay',
      sessionId: null,
      structuredChatRelayChildren: [
        {
          sessionId: SID,
          harness: 'codex',
          threadId: THREAD,
          attachState: 'attached',
          chatMode: 'read_only',
          capabilitySupported: true,
        },
      ],
    });
    const omittedRow = makeSession({ harness: 'codex', harnessSessionId: THREAD });
    const { controller: relayController, sent: relaySent } = makeController();
    expect(
      submitStructuredChatWithConnection(
        relayReadOnlyChild,
        relayController,
        omittedRow,
        'blocked by relay child chatMode',
        generateId(),
      ),
    ).toMatchObject({
      started: false,
      outcome: { outcome: 'refused', code: 'unsupported' },
    });
    expect(relaySent).toEqual([]);
    relayController.dispose();

    // Positive control: writable structured Codex row sends one frame through the same entry point.
    const writableRow = makeSession({
      harness: 'codex',
      harnessSessionId: THREAD,
      chatMode: 'structured',
      acceptsTypedChat: true,
    });
    const { controller: writableController, sent: writableSent } = makeController();
    const handoff = submitStructuredChatWithConnection(
      readyDirect,
      writableController,
      writableRow,
      'allowed codex prompt',
      generateId(),
    );
    expect(handoff.started).toBe(true);
    expect(writableSent).toHaveLength(1);
    expect(writableSent[0]?.content).toBe('allowed codex prompt');
    writableController.dispose();
  });

  test('canSendTypedInputWithConnection allows only ready pty_guarded sessions and refuses read_only / structured', () => {
    const directClaude = makeConnection({
      mode: 'direct',
      harness: 'claude',
      chatMode: 'pty_guarded',
    });
    const directReadOnly = makeConnection({
      mode: 'direct',
      harness: 'codex',
      chatMode: 'read_only',
    });
    const claudeSession = makeSession({
      harness: 'claude',
      chatMode: 'pty_guarded',
      acceptsTypedChat: true,
    });
    const readOnlyClaude = makeSession({
      harness: 'claude',
      chatMode: 'read_only',
      acceptsTypedChat: false,
    });
    const readOnlyCodex = makeSession({
      harness: 'codex',
      chatMode: 'read_only',
      acceptsTypedChat: true,
    });
    const structuredCodex = makeSession({
      harness: 'codex',
      harnessSessionId: THREAD,
      chatMode: 'structured',
      acceptsTypedChat: true,
    });
    const agySession = makeSession({
      harness: 'agy',
      chatMode: 'read_only',
      acceptsTypedChat: false,
    });

    expect(canSendTypedInputWithConnection(directClaude, SID, claudeSession)).toBe(true);
    expect(canSendTypedInputWithConnection(directClaude, SID)).toBe(true);
    expect(canSendTypedInputWithConnection(directClaude, SID, readOnlyClaude)).toBe(false);
    expect(canSendTypedInputWithConnection(directClaude, SID, readOnlyCodex)).toBe(false);
    expect(canSendTypedInputWithConnection(directClaude, SID, structuredCodex)).toBe(false);
    expect(canSendTypedInputWithConnection(directClaude, SID, agySession)).toBe(false);
    expect(canSendTypedInputWithConnection(directReadOnly, SID)).toBe(false);
  });
});
