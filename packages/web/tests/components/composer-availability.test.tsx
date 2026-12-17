/**
 * Server-driven composer availability (#1881 P2): the daemon's `acceptsTypedChat` decides whether
 * the composer is on, through `chatUnavailableReason` and the real `ChatView`, rendered to static
 * markup. `false` disables the textarea and shows a read-only notice; `true` or an omitted field
 * (an older daemon) keeps Claude's composer on.
 */

import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessId, HelloAckMessage, SessionListResponseMessage } from '@remi/shared';
import goldenAck from '../../../shared/tests/fixtures/protocol/hello_ack_accepts_typed_chat.json';
import goldenList from '../../../shared/tests/fixtures/protocol/session_list_response_accepts_typed_chat.json';
import {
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
import { projectCodexComposerReadiness } from '../../src/lib/structured-chat';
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
const READY = { structuredChatEnabled: true, structuredChatSessions: [ID] } as const;
const NOT_READY = { structuredChatEnabled: false, structuredChatSessions: [] } as const;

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
function render(s: UISession, connection = READY): string {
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
    expect(chatUnavailableReason(session('agy', false), READY)).toBe(
      'This Antigravity session is read-only from Remi; reply in the terminal.',
    );
    expect(chatUnavailableReason(session('claude', false), READY)).toBe(
      'This Claude session is read-only from Remi; reply in the terminal.',
    );
    expect(chatUnavailableReason(session('codex', false), READY)).toContain('read-only');
  });

  test('over the relay an agy session (reported false) names the relay, not a terminal', () => {
    const relay = { ...READY, mode: 'relay' } as const;
    expect(chatUnavailableReason(session('agy', false), relay)).toBe(AGY_RELAY_CHAT_UNAVAILABLE);
    expect(chatUnavailableReason(session('agy', false), { ...READY, mode: 'direct' })).toBe(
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
    expect(chatUnavailableReason(session('agy', true), READY)).toBeNull();
    expect(chatUnavailableReason(session('claude', true), READY)).toBeNull();
  });

  test('an older daemon (field omitted) keeps Claude on and falls back to read-only for agy', () => {
    expect(chatUnavailableReason(session(undefined), READY)).toBeNull();
    expect(chatUnavailableReason(session('claude'), READY)).toBeNull();
    expect(chatUnavailableReason(session('agy'), READY)).toContain('read-only');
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
    expect(chatUnavailableReason(session('codex'), NOT_READY)).toContain('Codex chat is waiting');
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

  type Conn = Pick<ConnectionState,
    'structuredChatEnabled' | 'structuredChatSessions' | 'structuredChatNeedsReconnect'> &
    Partial<Pick<ConnectionState, 'mode'>>;

  /** What App.tsx renders for the active session. */
  const renderActive = (sessions: UISession[], connection: Conn): string => {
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
  const ready: Conn = { structuredChatEnabled: true, structuredChatSessions: [] };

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
    const relay: Conn = { ...ready, mode: 'relay' };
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

  test('ChatView shows visible local refusal alert alongside preserved reply context', () => {
    const active = { ...session('codex', true), harnessSessionId: THREAD_ID };
    const conn = codexConnection();
    const html = renderToStaticMarkup(
      <ChatView
        session={active}
        messages={[]}
        onSend={() => {}}
        onAnswer={() => {}}
        codexReadiness={projectCodexComposerReadiness(active, conn)}
        sendRefusal="Not sent. Message with quoted reply exceeds 16 KiB; shorten it or clear the reply."
        replyContext={{ messageId: ID, content: 'Quoted parent message' }}
      />,
    );
    expect(disabledTextarea(html)).toBe(false);
    expect(html).toContain('role="alert"');
    expect(html).toContain('exceeds 16 KiB');
    expect(html).toContain('Replying to');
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
