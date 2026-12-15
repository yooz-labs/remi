/**
 * Server-driven composer availability (#1881 P2): the daemon's `acceptsTypedChat` decides whether
 * the composer is on, through `chatUnavailableReason` and the real `ChatView`, rendered to static
 * markup. `false` disables the textarea and shows a read-only notice; `true` or an omitted field
 * (an older daemon) keeps Claude's composer on.
 */

import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessId } from '@remi/shared';
import { ChatView, chatUnavailableReason } from '../../src/components/chat/ChatView';
import type { ConnectionId, UISession } from '../../src/types';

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
