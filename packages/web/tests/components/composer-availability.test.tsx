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

const READY = { structuredChatEnabled: true, structuredChatSessions: [ID] } as const;
const NOT_READY = { structuredChatEnabled: false, structuredChatSessions: [] } as const;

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

  test('a Codex session with a writer still waits for its structured-chat connection', () => {
    expect(chatUnavailableReason(session('codex', true), READY)).toBeNull();
    expect(chatUnavailableReason(session('codex', true), NOT_READY)).toContain(
      'Codex chat is waiting',
    );
    expect(chatUnavailableReason(session('codex'), NOT_READY)).toContain('Codex chat is waiting');
    expect(chatUnavailableReason(session('codex'), undefined)).toContain('Codex chat is waiting');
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
    const codex = ack({ harness: 'codex', acceptsTypedChat: true });
    let sessions = onAck([], codex);
    sessions = onList(sessions, list('codex', undefined));
    sessions = onAck(sessions, codex);
    expect(sessions.find((s) => s.id === SID)?.acceptsTypedChat).toBe(true);
    const waiting: Conn = {
      structuredChatEnabled: false, structuredChatSessions: [], structuredChatNeedsReconnect: true,
    };
    const html = renderActive(sessions, waiting);
    expect(html).toContain('Codex chat is waiting');
    expect(reconnectButton(html)).toBe(true);
    // Once the connection no longer needs a fresh socket, the button goes.
    expect(reconnectButton(renderActive(sessions, { ...waiting, structuredChatNeedsReconnect: false })))
      .toBe(false);
  });

  test('a read-only Codex session never offers Reconnect', () => {
    const sessions = onAck([], ack({ harness: 'codex', acceptsTypedChat: false }));
    const html = renderActive(sessions, {
      structuredChatEnabled: false, structuredChatSessions: [], structuredChatNeedsReconnect: true,
    });
    expect(html).toContain('read-only from Remi');
    expect(reconnectButton(html)).toBe(false);
  });
});
