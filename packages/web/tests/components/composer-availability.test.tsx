/**
 * Server-driven composer availability (#1881 P2): the daemon's `acceptsTypedChat` decides whether
 * the composer is on, through `chatUnavailableReason` and the real `ChatView`, rendered to static
 * markup. `false` disables the textarea and shows a read-only notice; `true` or an omitted field
 * (an older daemon) keeps Claude's composer on.
 */

import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  type HarnessId,
  type HelloAckMessage,
  type SessionListResponseMessage,
  createError,
  generateId,
} from '@remi/shared';
import goldenAck from '../../../shared/tests/fixtures/protocol/hello_ack_accepts_typed_chat.json';
import goldenList from '../../../shared/tests/fixtures/protocol/session_list_response_accepts_typed_chat.json';
import {
  AGY_ACP_RELAY_CHAT_UNAVAILABLE,
  AGY_RELAY_CHAT_UNAVAILABLE,
  ChatView,
  chatReconnectAvailable,
  chatUnavailableReason,
} from '../../src/components/chat/ChatView';
import {
  applyHelloAckSession,
  discoveredSessions,
  mergeSessionList,
} from '../../src/lib/session-list-state';
import {
  applyRelayHelloAck,
  type RelayChatContext,
  relayResumeAfterError,
} from '../../src/hooks/useConnectionManager';
import {
  clearTransientCodexNoticesOnBind,
  createEmptyCodexNoticeStore,
  recordCodexCreateNotice,
  recordCodexDaemonNotice,
  selectVisibleCodexNotice,
} from '../../src/lib/codex-startup-notice';
import {
  beginCodexComposerSend,
  composerDraftAfterSend,
} from '../../src/lib/codex-composer-send';
import {
  StructuredChatController,
  codexReadinessRefusal,
  projectCodexComposerReadiness,
} from '../../src/lib/structured-chat';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';

const ID = '11111111-1111-4111-8111-111111111111' as UISession['id'];

const session = (harness?: HarnessId, acceptsTypedChat?: boolean): UISession => ({
  id: ID,
  name: 'host/project/main',
  connectionId: 'host:18765' as ConnectionId,
  createdAt: '2026-12-14T00:00:00.000Z',
  lastActiveAt: '2026-12-14T00:00:00.000Z',
  status: 'idle',
  connectionStatus: 'connected',
  unreadCount: 0,
  ...(harness !== undefined && { harness }),
  ...(acceptsTypedChat !== undefined && { acceptsTypedChat }),
});

const THREAD_ID = '22222222-2222-4222-8222-222222222222';

const codexConnection = (overrides: Partial<ConnectionState> = {}): ConnectionState => ({
  connectionId: 'host:18765' as ConnectionId,
  url: 'ws://127.0.0.1:18765/ws',
  status: 'connected',
  mode: 'direct',
  needsPassphrase: false,
  serverFingerprint: null,
  error: null,
  sessionId: ID,
  attachState: 'attached',
  capabilities: ['structured_chat'],
  protocolVersion: 1,
  signedDirect: true,
  harness: 'codex',
  harnessSessionId: THREAD_ID,
  imageUploadState: { phase: 'idle' },
  imageUploadEnabled: false,
  structuredChatNeedsReconnect: false,
  structuredChatPending: null,
  ...overrides,
});

/** The real ChatView, with the reason App.tsx computes for it. */
function render(s: UISession, connection = codexConnection()): string {
  return renderToStaticMarkup(
    <ChatView
      session={s}
      messages={[]}
      onSend={() => {}}
      onAnswer={() => {}}
      chatUnavailable={chatUnavailableReason(s, connection)}
    />,
  );
}

const disabledTextarea = (html: string): boolean => /<textarea[^>]*\sdisabled=""/.test(html);

describe('chatUnavailableReason', () => {
  test('acceptsTypedChat false is read-only, named by harness, whatever the harness', () => {
    expect(chatUnavailableReason(session('agy', false), codexConnection())).toBe(
      'This Antigravity session is read-only from Remi; reply in the terminal.',
    );
    expect(chatUnavailableReason(session('claude', false), codexConnection())).toBe(
      'This Claude session is read-only from Remi; reply in the terminal.',
    );
    expect(chatUnavailableReason(session('codex', false), codexConnection())).toContain('read-only');
  });

  test('over the relay an agy session (reported false) names the relay, not a terminal', () => {
    const relay = { ...codexConnection(), mode: 'relay' } as const;
    expect(chatUnavailableReason(session('agy', false), relay)).toBe(AGY_RELAY_CHAT_UNAVAILABLE);
    expect(chatUnavailableReason(session('agy', false), { ...codexConnection(), mode: 'direct' })).toBe(
      'This Antigravity session is read-only from Remi; reply in the terminal.',
    );
    expect(chatUnavailableReason(session('claude', false), relay)).toBe(
      'This Claude session is read-only from Remi; reply in the terminal.',
    );
    const html = renderToStaticMarkup(
      <ChatView
        session={session('agy', false)}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        chatUnavailable={chatUnavailableReason(session('agy', false), relay)}
      />,
    );
    expect(disabledTextarea(html)).toBe(true);
    expect(html).toContain('Antigravity chat is not available over the relay.');
  });

  test('acceptsTypedChat true keeps the composer on, for agy too (no harness special case)', () => {
    expect(chatUnavailableReason(session('agy', true), codexConnection())).toBeNull();
    expect(chatUnavailableReason(session('claude', true), codexConnection())).toBeNull();
  });

  test('an older daemon (field omitted) keeps Claude on and falls back to read-only for agy', () => {
    expect(chatUnavailableReason(session(undefined), codexConnection())).toBeNull();
    expect(chatUnavailableReason(session('claude'), codexConnection())).toBeNull();
    expect(chatUnavailableReason(session('agy'), codexConnection())).toContain('read-only');
  });

  test('a Codex session with a writer reflects connecting, waiting, submitting, ready, unavailable and reconnect states', () => {
    expect(chatUnavailableReason(session('codex', true), codexConnection())).toBeNull();
    expect(
      chatUnavailableReason(session('codex', true), codexConnection({ status: 'connecting' })),
    ).toContain('Connecting to Codex');
    expect(
      chatUnavailableReason(session('codex', true), codexConnection({ harnessSessionId: null })),
    ).toContain('Waiting for Codex thread');
    expect(
      chatUnavailableReason(
        session('codex', true),
        codexConnection({ structuredChatPending: { sessionId: ID, threadId: THREAD_ID } }),
      ),
    ).toContain('Sending to Codex');
    expect(
      chatUnavailableReason(session('codex', true), codexConnection({ capabilities: ['workspaces'] })),
    ).toContain('not available');
    expect(chatUnavailableReason(session('codex'), codexConnection({ capabilities: undefined }))).toContain('Connecting to Codex');
    expect(chatUnavailableReason(session('codex'), undefined)).toContain('Codex connection is offline');
  });
});

describe('ChatView composer', () => {
  test('acceptsTypedChat false disables the composer and shows the notice', () => {
    const html = render(session('agy', false));
    expect(disabledTextarea(html)).toBe(true);
    expect(html).toContain('This Antigravity session is read-only from Remi; reply in the terminal.');
  });

  test('acceptsTypedChat true re-enables it with no notice', () => {
    const html = render(session('agy', true));
    expect(disabledTextarea(html)).toBe(false);
    expect(html).not.toContain('read-only from Remi');
  });

  test('an omitted field leaves a Claude composer on', () => {
    expect(disabledTextarea(render(session(undefined)))).toBe(false);
    expect(disabledTextarea(render(session('claude')))).toBe(false);
  });
});

/**
 * The production state updates App.tsx applies (lib/session-list-state), fed with the golden
 * hello_ack and session list, then the real ChatView with the reason and Reconnect rule App uses.
 */
describe('acks and lists through the production session state', () => {
  const CONN = 'host:18765' as ConnectionId;
  const SID = goldenAck.sessionId;

  const ack = (overrides: Partial<HelloAckMessage> = {}): HelloAckMessage =>
    ({ ...(goldenAck as unknown as HelloAckMessage), ...overrides }) as HelloAckMessage;

  /** The golden list's first row, renamed to the acked session, with the field set or omitted. */
  const list = (harness: HarnessId, acceptsTypedChat: boolean | undefined) => {
    const base = goldenList as unknown as SessionListResponseMessage;
    const { acceptsTypedChat: _omit, ...row } = base.sessions[0]!;
    return [{
      ...row,
      sessionId: SID,
      harness,
      ...(acceptsTypedChat !== undefined && { acceptsTypedChat }),
    }] as SessionListResponseMessage['sessions'];
  };

  const onAck = (prev: UISession[], message: HelloAckMessage): UISession[] =>
    applyHelloAckSession(prev, {
      connectionId: CONN,
      sessionId: SID,
      relayConnection: false,
      claudeSessionId: undefined,
      transcriptPath: undefined,
      profileDisplay: undefined,
      message,
    });

  const onList = (prev: UISession[], sessions: SessionListResponseMessage['sessions']): UISession[] =>
    mergeSessionList(prev, {
      connectionId: CONN,
      discovered: discoveredSessions(sessions, {
        connectionId: CONN, activeSessionId: SID, helloAckSessionId: SID, profileDisplay: undefined,
      }),
      evicted: new Set(),
      helloAckSessionId: SID,
    });

  /** What App.tsx renders for the active session. */
  const renderActive = (sessions: UISession[], connection: ConnectionState): string => {
    const active = sessions.find((s) => s.id === SID);
    if (!active) throw new Error('acked session missing');
    return renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        chatUnavailable={chatUnavailableReason(active, connection)}
        onReconnectChat={chatReconnectAvailable(active, connection) ? () => {} : undefined}
      />,
    );
  };

  const reconnectButton = (html: string): boolean => />Reconnect<\/button>/.test(html);
  const ready = codexConnection({ sessionId: SID });

  test('initial ack, a list that omits the field, and a reconnect ack keep agy read-only', () => {
    let sessions = onAck([], ack());
    expect(sessions.find((s) => s.id === SID)?.acceptsTypedChat).toBe(false);
    sessions = onList(sessions, list('agy', undefined));
    expect(sessions.find((s) => s.id === SID)?.acceptsTypedChat).toBe(false);
    sessions = onAck(sessions, ack());
    const html = renderActive(sessions, ready);
    expect(disabledTextarea(html)).toBe(true);
    expect(html).toContain('This Antigravity session is read-only from Remi; reply in the terminal.');
    expect(reconnectButton(html)).toBe(false);
  });

  test('a reconnect ack corrects a stale composer before any list response', () => {
    let sessions = onAck([], ack({ acceptsTypedChat: true }));
    sessions = onList(sessions, list('agy', true));
    expect(disabledTextarea(renderActive(sessions, ready))).toBe(false);
    sessions = onAck(sessions, ack());
    expect(disabledTextarea(renderActive(sessions, ready))).toBe(true);
    // An explicit list value still wins over the ack.
    sessions = onList(sessions, list('agy', true));
    expect(disabledTextarea(renderActive(sessions, ready))).toBe(false);
  });

  test('an older relay hub that forwards agy `true` still gets the relay notice, composer off', () => {
    // PR #1927 review finding 3: a hub without the relay clamp forwards the child's own `true`
    // (in its ack and its list); the route decides before the flag.
    const relay: ConnectionState = { ...ready, mode: 'relay' };
    let sessions = onAck([], ack({ acceptsTypedChat: true }));
    sessions = onList(sessions, list('agy', true));
    expect(sessions.find((s) => s.id === SID)?.acceptsTypedChat).toBe(true);
    const html = renderActive(sessions, relay);
    expect(disabledTextarea(html)).toBe(true);
    expect(html).toContain(AGY_RELAY_CHAT_UNAVAILABLE);
    // A hub that omits the field, too; and the same session direct keeps its composer.
    expect(renderActive(onList([], list('agy', undefined)), relay)).toContain(AGY_RELAY_CHAT_UNAVAILABLE);
    expect(disabledTextarea(renderActive(sessions, { ...ready, mode: 'direct' }))).toBe(false);
  });

  test('explicit chatMode survives partial session_list_response updates and distinguishes Relay agy ACP vs PTY', () => {
    const relay: ConnectionState = { ...ready, mode: 'relay' };
    let sessions = onAck([], ack({ harness: 'agy', acceptsTypedChat: false, chatMode: 'acp_prompt' }));
    expect(sessions.find((s) => s.id === SID)?.chatMode).toBe('acp_prompt');
    sessions = onList(sessions, list('agy', undefined));
    expect(sessions.find((s) => s.id === SID)?.chatMode).toBe('acp_prompt');
    expect(renderActive(sessions, relay)).toContain(AGY_ACP_RELAY_CHAT_UNAVAILABLE);
    expect(renderActive(sessions, relay)).not.toContain('reply in its terminal');

    // Explicit read_only from a modern daemon on Relay tells the user it is an agy PTY session.
    const ptySessions = onAck([], ack({ harness: 'agy', acceptsTypedChat: false, chatMode: 'read_only' }));
    expect(ptySessions.find((s) => s.id === SID)?.chatMode).toBe('read_only');
    expect(renderActive(ptySessions, relay)).toContain('This Antigravity session is read-only from Remi; reply in the terminal.');
  });

  test('a Codex session that needs a fresh socket renders the Reconnect button', () => {
    const codex = ack({ harness: 'codex', harnessSessionId: THREAD_ID, acceptsTypedChat: true });
    let sessions = onAck([], codex);
    sessions = onList(sessions, list('codex', undefined));
    sessions = onAck(sessions, codex);
    expect(sessions.find((s) => s.id === SID)?.acceptsTypedChat).toBe(true);
    const waiting = codexConnection({
      sessionId: SID,
      structuredChatNeedsReconnect: true,
    });
    const active = sessions.find((s) => s.id === SID)!;
    const html = renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(active, waiting)}
        chatUnavailable={chatUnavailableReason(active, waiting)}
        onReconnectChat={chatReconnectAvailable(active, waiting) ? () => {} : undefined}
      />,
    );
    expect(html).toContain('Delivery unknown');
    expect(reconnectButton(html)).toBe(true);
    const cleared = codexConnection({ sessionId: SID, structuredChatNeedsReconnect: false });
    const readyHtml = renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(active, cleared)}
        chatUnavailable={chatUnavailableReason(active, cleared)}
        onReconnectChat={chatReconnectAvailable(active, cleared) ? () => {} : undefined}
      />,
    );
    expect(reconnectButton(readyHtml)).toBe(false);
    expect(disabledTextarea(readyHtml)).toBe(false);
    expect(readyHtml).toContain('Message Codex…');
  });

  test('startup, waiting, submitting, unsupported, and wrong-child Codex states never offer Reconnect', () => {
    const active = { ...session('codex', true), harnessSessionId: THREAD_ID };
    for (const [label, s, conn] of [
      ['connecting', { ...active, harnessSessionId: null }, codexConnection({ status: 'authenticating', harnessSessionId: null })],
      ['waiting_for_thread', { ...active, harnessSessionId: null }, codexConnection({ harnessSessionId: null })],
      ['submitting', active, codexConnection({ structuredChatPending: { sessionId: ID, threadId: THREAD_ID } })],
      ['unsupported', active, codexConnection({ capabilities: ['workspaces'], structuredChatNeedsReconnect: true })],
      ['wrong_child', active, codexConnection({ sessionId: 'other-session', structuredChatNeedsReconnect: true })],
      ['wrong_binding', { ...active, harnessSessionId: 'other-thread' }, codexConnection({ structuredChatNeedsReconnect: true })],
    ] as const) {
      const readiness = projectCodexComposerReadiness(s, conn);
      expect(chatReconnectAvailable(s, conn), label).toBe(false);
      const html = renderToStaticMarkup(
        <ChatView
          session={s}
          messages={[]}
          onSend={() => {}}
          onAnswer={() => {}}
          codexReadiness={readiness}
          chatUnavailable={chatUnavailableReason(s, conn)}
          onReconnectChat={chatReconnectAvailable(s, conn) ? () => {} : undefined}
        />,
      );
      expect(disabledTextarea(html), label).toBe(true);
      expect(reconnectButton(html), label).toBe(false);
    }
  });

  test('a read-only Codex session never offers Reconnect', () => {
    const sessions = onAck([], ack({ harness: 'codex', acceptsTypedChat: false }));
    const active = sessions.find((s) => s.id === SID)!;
    const conn = codexConnection({ sessionId: SID, structuredChatNeedsReconnect: true });
    const html = renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(active, conn)}
        chatUnavailable={chatUnavailableReason(active, conn)}
        onReconnectChat={chatReconnectAvailable(active, conn) ? () => {} : undefined}
      />,
    );
    expect(html).toContain('read-only from Remi');
    expect(reconnectButton(html)).toBe(false);
  });
});

test('a matching relay resume refusal leaves connecting and offers Check session', () => {
  const active = session('codex', true);
  const connection = codexConnection({
    mode: 'relay',
    structuredChatRelayChildren: [],
    structuredChatRelayResumingSessionId: ID,
  });
  expect(projectCodexComposerReadiness(active, connection)).toMatchObject({
    status: 'connecting',
    stalledMessage: expect.stringContaining('terminal on the host machine'),
  });

  const error = (code: string, sessionId?: string) =>
    createError(code, 'Child unavailable', sessionId === undefined ? undefined : { sessionId });
  expect(relayResumeAfterError(ID, error('SESSION_NOT_FOUND', 'other'))).toBe(ID);
  expect(relayResumeAfterError(ID, error('SESSION_NOT_FOUND'))).toBe(ID);
  expect(relayResumeAfterError(ID, error('SESSION_ENDED', ID))).toBe(ID);
  const resume = relayResumeAfterError(ID, error('SESSION_NOT_FOUND', ID));
  expect(resume).toBeUndefined();
  const readiness = projectCodexComposerReadiness(active, {
    ...connection,
    structuredChatRelayResumingSessionId: resume ?? null,
  });
  expect(readiness).toMatchObject({ status: 'unavailable', reason: 'wrong_child' });
  const html = renderToStaticMarkup(
    <ChatView
      session={active}
      messages={[]}
      onSend={() => {}}
      onAnswer={() => {}}
      codexReadiness={readiness}
      onRefreshSession={() => {}}
      onReconnectChat={() => {}}
    />,
  );
  expect(html).toContain('Check session');
  expect(html).not.toContain('>Reconnect</button>');
});

test('Codex refusal keeps the draft and reply, emits no frame or row, and leaves sequence one available', () => {
  const active = { ...session('codex', true), harnessSessionId: THREAD_ID };
  const conn = codexConnection();
  const generation = {};
  const frames: import('@remi/shared').ChatSubmitRequest[] = [];
  const controller = new StructuredChatController({
    context: (sessionId, threadId) => ({ sessionId, threadId, generation }),
    send: (frame) => {
      frames.push(frame);
      return true;
    },
  });
  const reply = { messageId: ID, content: 'Quoted parent message' };
  const target = () => ({
    sessionId: active.id,
    connectionId: active.connectionId,
    id: generateId(),
    timestamp: '2026-12-14T00:00:00.000Z',
  });
  try {
    const draft = 'x'.repeat(16_380);
    const local = beginCodexComposerSend(target(), draft, reply, (wire, id) =>
      controller.beginSubmit(active.id, THREAD_ID, wire, id),
    );
    expect(local).toMatchObject({ started: false, refusal: { kind: 'local' } });
    if (local.started) throw new Error('Oversized formatted reply started');
    expect(local).not.toHaveProperty('optimisticMessage');
    expect(local).not.toHaveProperty('clearReply');
    expect(composerDraftAfterSend(draft, local.started)).toEqual({ accepted: false, draft });
    const html = renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => local.started}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(active, conn)}
        sendRefusal={local.refusal.message}
        replyContext={reply}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('exceeds 16 KiB');
    expect(html).toContain('Quoted parent message');

    const wrongRoute = projectCodexComposerReadiness(active, codexConnection({
      harnessSessionId: 'stale-thread',
      structuredChatNeedsReconnect: true,
    }));
    if (wrongRoute.status === 'ready') throw new Error('Stale binding became ready');
    const routeRefusal = codexReadinessRefusal(wrongRoute);
    expect(routeRefusal.outcome).toEqual({ outcome: 'refused', code: 'binding_changed' });
    const route = beginCodexComposerSend(target(), 'Keep this draft', reply, () => routeRefusal);
    expect(route).toEqual({
      started: false,
      refusal: { kind: 'route', sessionId: ID, message: wrongRoute.message },
    });
    expect(composerDraftAfterSend('Keep this draft', route.started)).toEqual({
      accepted: false,
      draft: 'Keep this draft',
    });
    expect(reply).toEqual({ messageId: ID, content: 'Quoted parent message' });
    expect(frames).toHaveLength(0);

    const started = beginCodexComposerSend(target(), 'Send with reply', reply, (wire, id) =>
      controller.beginSubmit(active.id, THREAD_ID, wire, id),
    );
    expect(started.started).toBe(true);
    if (!started.started) throw new Error(started.refusal.message);
    expect(started.clearReply).toBe(true);
    expect(composerDraftAfterSend('Send with reply', started.started)).toEqual({
      accepted: true,
      draft: '',
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      seq: 1,
      id: started.optimisticMessage.id,
      content: '> Quoted parent message\n\nSend with reply',
    });
    expect(started.optimisticMessage).toMatchObject({
      source: 'optimistic',
      chatSubmission: { outcome: 'pending' },
      content: frames[0]?.content,
    });
  } finally {
    controller.dispose();
  }
});

describe('Codex automatic late-bind, rotation, and startup notice rendering', () => {
  const THREAD_A = '01950000-0000-7000-8000-0000000000aa';
  const THREAD_B = '01950000-0000-7000-8000-0000000000bb';
  const RELAY_CONN = 'relay:room-codex' as ConnectionId;

  test('Direct and Relay pushed hello_ack and session_list_response transition waiting_for_thread -> ready without reconnect or sequence loss', async () => {
    const generation = {};
    const sent: import('@remi/shared').ChatSubmitRequest[] = [];
    let liveThread: string | null = null;
    const controller = new StructuredChatController({
      context: (sid, tid) =>
        sid === ID && liveThread && tid === liveThread
          ? { generation, sessionId: sid, threadId: tid }
          : null,
      send: (frame) => {
        sent.push(frame);
        return true;
      },
    });
    try {
      // Direct: initial hello_ack with harnessSessionId: null -> waiting_for_thread.
      let directSessions = applyHelloAckSession([], {
        connectionId: 'host:18765' as ConnectionId,
        sessionId: ID,
        relayConnection: false,
        claudeSessionId: undefined,
        transcriptPath: undefined,
        profileDisplay: undefined,
        message: {
          harness: 'codex',
          harnessSessionId: null,
          acceptsTypedChat: true,
          attachState: 'attached',
        },
      });
      const unboundDirectConn = codexConnection({
        harnessSessionId: null,
        structuredChatNeedsReconnect: controller.needsReconnect,
      });
      expect(projectCodexComposerReadiness(directSessions[0]!, unboundDirectConn).status).toBe(
        'waiting_for_thread',
      );

      // Pushed Direct hello_ack arrives with THREAD_A: disconnect() is a safe no-op when idle.
      controller.disconnect();
      liveThread = THREAD_A;
      directSessions = applyHelloAckSession(directSessions, {
        connectionId: 'host:18765' as ConnectionId,
        sessionId: ID,
        relayConnection: false,
        claudeSessionId: undefined,
        transcriptPath: undefined,
        profileDisplay: undefined,
        message: {
          harness: 'codex',
          harnessSessionId: THREAD_A,
          acceptsTypedChat: true,
          attachState: 'attached',
        },
      });
      const boundDirectConn = codexConnection({
        harnessSessionId: THREAD_A,
        structuredChatNeedsReconnect: controller.needsReconnect,
      });
      expect(controller.needsReconnect).toBe(false);
      expect(projectCodexComposerReadiness(directSessions[0]!, boundDirectConn)).toEqual({
        status: 'ready',
        threadId: THREAD_A,
      });

      // Submit seq 1 on THREAD_A and accept.
      const sub1 = controller.beginSubmit(ID, THREAD_A, 'First message');
      expect(sub1.started).toBe(true);
      if (!sub1.started) throw new Error('Expected submit 1 to start');
      controller.receive({
        type: 'chat_submit_result',
        id: generateId(),
        timestamp: new Date().toISOString(),
        sessionId: ID,
        requestId: sub1.requestId,
        seq: sub1.seq,
        outcome: 'accepted',
        method: 'turn/start',
        turnId: generateId(),
      });
      expect(await sub1.result).toMatchObject({ outcome: 'accepted' });

      // Idle rotation THREAD_A -> THREAD_B via pushed hello_ack preserves sequence watermark.
      controller.disconnect();
      liveThread = THREAD_B;
      directSessions = applyHelloAckSession(directSessions, {
        connectionId: 'host:18765' as ConnectionId,
        sessionId: ID,
        relayConnection: false,
        claudeSessionId: undefined,
        transcriptPath: undefined,
        profileDisplay: undefined,
        message: {
          harness: 'codex',
          harnessSessionId: THREAD_B,
          acceptsTypedChat: true,
          attachState: 'attached',
        },
      });
      expect(controller.needsReconnect).toBe(false);
      expect(
        projectCodexComposerReadiness(
          directSessions[0]!,
          codexConnection({
            harnessSessionId: THREAD_B,
            structuredChatNeedsReconnect: controller.needsReconnect,
          }),
        ),
      ).toEqual({ status: 'ready', threadId: THREAD_B });
      const sub2 = controller.beginSubmit(ID, THREAD_B, 'After idle rotation');
      expect(sub2.started).toBe(true);
      if (!sub2.started) throw new Error('Expected submit 2 to start');
      expect(sub2.seq).toBe(2);

      // Rotation WHILE submitting settles uncertain and blocks the generation.
      controller.disconnect();
      expect(await sub2.result).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
      expect(controller.needsReconnect).toBe(true);
      expect(
        projectCodexComposerReadiness(
          directSessions[0]!,
          codexConnection({
            harnessSessionId: THREAD_B,
            structuredChatNeedsReconnect: controller.needsReconnect,
          }),
        ).status,
      ).toBe('needs_reconnect');
      expect(sent).toHaveLength(2);
    } finally {
      controller.dispose();
    }

    // Relay path: applyRelayHelloAck transitions waiting_for_thread -> ready and handles rotation.
    const relayGen = {};
    const relaySent: import('@remi/shared').ChatSubmitRequest[] = [];
    const relayTarget = {
      sessionAttachments: new Map<string, 'attached' | 'queued'>(),
      relayChatSessions: new Map<string, RelayChatContext>(),
      structuredChatController: undefined as StructuredChatController | undefined,
    };
    const relayController = new StructuredChatController({
      context: (sid, tid) => {
        const ctx = relayTarget.relayChatSessions.get(sid);
        return ctx && ctx.threadId === tid
          ? { generation: relayGen, sessionId: sid, threadId: tid }
          : null;
      },
      send: (frame) => {
        relaySent.push(frame);
        return true;
      },
    });
    relayTarget.structuredChatController = relayController;

    const toRelayConn = (): ConnectionState =>
      codexConnection({
        connectionId: RELAY_CONN,
        mode: 'relay',
        sessionId: null,
        structuredChatNeedsReconnect: relayController.needsReconnect,
        structuredChatRelayChildren: [...relayTarget.relayChatSessions].map(([sid, ctx]) => ({
          sessionId: sid,
          harness: ctx.harness,
          threadId: ctx.threadId,
          attachState: ctx.attachState,
          capabilitySupported: ctx.capabilities.includes('structured_chat'),
        })),
      });

    try {
      const makeChildAck = (threadId: string | null): HelloAckMessage => ({
        type: 'hello_ack',
        id: generateId(),
        timestamp: new Date().toISOString(),
        serverVersion: '1.0.0',
        protocolVersion: 1,
        sessionId: ID,
        harness: 'codex',
        harnessSessionId: threadId,
        attachState: 'attached',
        acceptsTypedChat: true,
        capabilities: ['structured_chat', 'workspaces'],
      });
      // Initial unbound child hello_ack.
      const initialAck = makeChildAck(null);
      applyRelayHelloAck(relayTarget, initialAck);
      let relaySessions = applyHelloAckSession([], {
        connectionId: RELAY_CONN,
        sessionId: ID,
        relayConnection: true,
        claudeSessionId: undefined,
        transcriptPath: undefined,
        profileDisplay: undefined,
        message: initialAck,
      });
      expect(projectCodexComposerReadiness(relaySessions[0]!, toRelayConn()).status).toBe(
        'waiting_for_thread',
      );

      // Pushed child hello_ack with THREAD_A: transitions directly to ready.
      const boundAck = makeChildAck(THREAD_A);
      applyRelayHelloAck(relayTarget, boundAck);
      relaySessions = applyHelloAckSession(relaySessions, {
        connectionId: RELAY_CONN,
        sessionId: ID,
        relayConnection: true,
        claudeSessionId: undefined,
        transcriptPath: undefined,
        profileDisplay: undefined,
        message: boundAck,
      });
      expect(relayController.needsReconnect).toBe(false);
      expect(projectCodexComposerReadiness(relaySessions[0]!, toRelayConn())).toEqual({
        status: 'ready',
        threadId: THREAD_A,
      });

      // Unsolicited session_list_response also keeps UISession synced with THREAD_A.
      const baseList = (goldenList as unknown as SessionListResponseMessage).sessions[0]!;
      relaySessions = mergeSessionList(relaySessions, {
        connectionId: RELAY_CONN,
        discovered: discoveredSessions(
          [
            {
              ...baseList,
              sessionId: ID,
              source: 'daemon',
              harness: 'codex',
              harnessSessionId: THREAD_A,
              acceptsTypedChat: true,
            },
          ],
          {
            connectionId: RELAY_CONN,
            activeSessionId: ID,
            helloAckSessionId: null,
            profileDisplay: undefined,
          },
        ),
        evicted: new Set(),
        helloAckSessionId: null,
      });
      expect(projectCodexComposerReadiness(relaySessions[0]!, toRelayConn())).toEqual({
        status: 'ready',
        threadId: THREAD_A,
      });

      // Start submit on THREAD_A then rotate to THREAD_B while in flight -> settles uncertain.
      const pending = relayController.beginSubmit(ID, THREAD_A, 'Relay submit before rotation');
      expect(pending.started).toBe(true);
      if (!pending.started) throw new Error('Expected relay submit to start');
      const rotatedAck = makeChildAck(THREAD_B);
      applyRelayHelloAck(relayTarget, rotatedAck);
      expect(await pending.result).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
      expect(relayController.needsReconnect).toBe(true);
      expect(relaySent).toHaveLength(1);
    } finally {
      relayController.dispose();
    }
  });

  test('ChatView renders exact Direct and Relay Codex create/daemon notices with Dismiss and clears transient startup copy on bind', () => {
    const headlessNotice = [
      'Codex was started on the host without a terminal, so remi cannot tell whether it reached its prompt: it may be waiting at an Update or Trust prompt, or may already have exited.',
      'If it does not respond, `remi attach <host>:18766/11111111` shows it, from a machine that can reach that port (<host> is the address you reached this daemon at); that this lets you answer such a prompt has not been checked against a real Codex.',
      "The worktree was made, but git reported an error after making it, most likely from a hook or filter in the repository; the host's remi log has it.",
    ].join('\n');

    let store = createEmptyCodexNoticeStore();
    store = recordCodexCreateNotice(store, 'host:18765' as ConnectionId, ID, headlessNotice);
    const unbound = { ...session('codex', true), harnessSessionId: null };
    const waitingConn = codexConnection({ harnessSessionId: null });
    const directNotice = selectVisibleCodexNotice(store, unbound, 'direct');
    expect(directNotice?.coversStalledWait).toBe(true);

    const directHtml = renderToStaticMarkup(
      <ChatView
        session={unbound}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(unbound, waitingConn)}
        codexNotice={directNotice}
        onDismissCodexNotice={() => {}}
        onRefreshSession={() => {}}
      />,
    );
    expect(directHtml).toContain('data-codex-notice="true"');
    expect(directHtml).toContain('Update or Trust prompt');
    expect(directHtml).toContain('remi attach &lt;host&gt;:18766/11111111');
    expect(directHtml).toContain('The worktree was made, but git reported an error');
    expect(directHtml).toContain('aria-label="Dismiss notice"');

    // Relay frames the host attach instruction on the host machine and preserves the workspace warning.
    let relayStore = createEmptyCodexNoticeStore();
    relayStore = recordCodexCreateNotice(relayStore, RELAY_CONN, ID, headlessNotice);
    const relayUnbound = {
      ...session('codex', true),
      connectionId: RELAY_CONN,
      harnessSessionId: null,
    };
    const relayNotice = selectVisibleCodexNotice(relayStore, relayUnbound, 'relay');
    const relayHtml = renderToStaticMarkup(
      <ChatView
        session={relayUnbound}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(
          relayUnbound,
          codexConnection({
            connectionId: RELAY_CONN,
            mode: 'relay',
            sessionId: null,
            structuredChatRelayChildren: [
              {
                sessionId: ID,
                harness: 'codex',
                threadId: null,
                attachState: 'attached',
                capabilitySupported: true,
              },
            ],
          }),
        )}
        codexNotice={relayNotice}
        onDismissCodexNotice={() => {}}
      />,
    );
    expect(relayHtml).toContain('remi attach localhost:18766/11111111');
    expect(relayHtml).toContain('on the host machine to see it');
    expect(relayHtml).toContain('this browser cannot reach that host port directly');
    expect(relayHtml).toContain(
      'that this lets you answer such a prompt has not been checked against a real Codex',
    );
    expect(relayHtml).not.toContain('clear an Update or Trust prompt');
    expect(relayHtml).not.toContain('or a machine that can reach');
    expect(relayHtml).toContain('The worktree was made, but git reported an error');

    // After binding, transient startup-wait lines clear while workspace warning and rotation notice stay.
    store = clearTransientCodexNoticesOnBind(store, 'host:18765' as ConnectionId, ID);
    store = recordCodexDaemonNotice(
      store,
      'host:18765' as ConnectionId,
      ID,
      'remi now follows a new Codex thread; approvals come from it',
    );
    const bound = { ...session('codex', true), harnessSessionId: THREAD_A };
    const boundNotice = selectVisibleCodexNotice(store, bound, 'direct');
    const boundHtml = renderToStaticMarkup(
      <ChatView
        session={bound}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(
          bound,
          codexConnection({ harnessSessionId: THREAD_A }),
        )}
        codexNotice={boundNotice}
        onDismissCodexNotice={() => {}}
      />,
    );
    expect(boundHtml).not.toContain('Update or Trust prompt');
    expect(boundHtml).toContain('The worktree was made, but git reported an error');
    expect(boundHtml).toContain('remi now follows a new Codex thread; approvals come from it');
  });
});
