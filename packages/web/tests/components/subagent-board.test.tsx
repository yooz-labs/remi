/**
 * The Board's delegated workers (M2) in the real components, rendered to static markup: the
 * worker badge and Take over / Hand back on the tile (SessionList, SessionCard) and the chat
 * header, the parent's attention line, and the `agent` sender label that the transcript bubble
 * (MessageBubble) and the tile preview share. The Board state is a real SubagentBoard read
 * through `sessionListBoard`, as App.tsx reads it.
 */

import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatHeader } from '../../src/components/chat/ChatHeader';
import { MessageBubble } from '../../src/components/chat/MessageBubble';
import { SessionCard } from '../../src/components/session/SessionCard';
import { SessionList } from '../../src/components/session/SessionList';
import {
  DELEGATED_WORKER_LABEL,
  SubagentBoard,
  delegationBadge,
  sessionListBoard,
  subagentControlView,
} from '../../src/lib/subagent-board';
import type { ConnectionId, ConnectionState, UIMessage, UISession } from '../../src/types';

const PARENT_CONN = 'mac.local:20001' as ConnectionId;
const WORKER_CONN = 'mac.local:20002' as ConnectionId;

const session = (id: string, overrides: Partial<UISession> = {}): UISession => ({
  id: id as UISession['id'],
  name: 'mac:remi/main',
  connectionId: WORKER_CONN,
  createdAt: '2026-12-15T00:00:00.000Z',
  lastActiveAt: '2026-12-15T00:00:00.000Z',
  status: 'idle',
  connectionStatus: 'connected',
  unreadCount: 0,
  source: 'daemon',
  ...overrides,
});

const parent = session('parent', { name: 'mac:remi/lead', connectionId: PARENT_CONN });
const worker = session('worker', {
  name: 'mac:remi/worker-1',
  delegation: { parentSessionId: 'parent', humanActive: false },
});
const hiddenParentWorker = session('worker-2', {
  name: 'mac:remi/worker-2',
  delegation: { humanActive: true },
});

const connection = (overrides: Partial<ConnectionState> = {}): ConnectionState => ({
  connectionId: WORKER_CONN,
  url: 'ws://mac.local:20002/ws',
  status: 'connected',
  mode: 'direct',
  needsPassphrase: false,
  serverFingerprint: null,
  error: null,
  sessionId: 'worker',
  attachState: 'attached',
  capabilities: ['subagent_board'],
  protocolVersion: 1,
  signedDirect: true,
  boardAttachment: {},
  socket: {},
  imageUploadState: { phase: 'idle' },
  imageUploadEnabled: false,
  ...overrides,
});

const listProps = {
  activeSessionId: null,
  onSelectSession: () => {},
  onConnect: () => {},
  onDisconnect: () => {},
  onDisconnectAll: () => {},
};

const controlButton = (html: string): string | undefined =>
  html.match(/<button[^>]*data-subagent-control="[^"]*"[^>]*>[^<]*<\/button>/)?.[0];

describe('the worker tile', () => {
  test("shows the parent's name, and the fallback when the parent is hidden", () => {
    const board = sessionListBoard(new SubagentBoard(), [connection()], () => {});
    const html = renderToStaticMarkup(
      <SessionList
        {...listProps}
        sessions={[parent, worker, hiddenParentWorker]}
        connections={[connection()]}
        board={board}
      />,
    );
    expect(html).toContain('Delegated by remi/lead');
    expect(html).toContain(DELEGATED_WORKER_LABEL);
    // The parent itself is an ordinary tile: one badge per worker, two workers.
    expect(html.match(/data-delegation-badge/g)).toHaveLength(2);
  });

  test('an ordinary session renders exactly as before', () => {
    const plain = renderToStaticMarkup(
      <SessionCard session={parent} isActive={false} onClick={() => {}} />,
    );
    const withBoard = renderToStaticMarkup(
      <SessionCard
        session={parent}
        isActive={false}
        onClick={() => {}}
        delegationLabel={delegationBadge(parent, [parent])}
        attention={null}
      />,
    );
    expect(withBoard).toBe(plain);
    expect(plain).not.toContain('data-subagent-control');
  });

  test('Take over is offered when the latch is off and disabled while a request is pending', () => {
    const state = new SubagentBoard();
    const idle = renderToStaticMarkup(
      <SessionCard
        session={worker}
        isActive={false}
        onClick={() => {}}
        delegationLabel="Delegated by remi/lead"
        subagentControl={subagentControlView(worker, [connection()], false)}
        onSubagentControl={() => {}}
      />,
    );
    expect(controlButton(idle)).toContain('data-subagent-control="take_over"');
    expect(controlButton(idle)).toContain('>Take over<');
    expect(controlButton(idle)).not.toContain('disabled');

    state.begin('r1', 'worker', WORKER_CONN, 'take_over');
    const view = sessionListBoard(state, [connection()], () => {});
    const pending = renderToStaticMarkup(
      <SessionCard
        session={worker}
        isActive={false}
        onClick={() => {}}
        delegationLabel="Delegated by remi/lead"
        subagentControl={view.control(worker)}
        onSubagentControl={() => {}}
      />,
    );
    expect(controlButton(pending)).toContain('disabled=""');
    expect(controlButton(pending)).toContain('aria-busy="true"');
  });

  test('Hand back while a person has control', () => {
    const taken = { ...worker, delegation: { parentSessionId: 'parent', humanActive: true } };
    const html = renderToStaticMarkup(
      <SessionCard
        session={taken}
        isActive={false}
        onClick={() => {}}
        delegationLabel="Delegated by remi/lead"
        subagentControl={subagentControlView(taken, [connection()], false)}
        onSubagentControl={() => {}}
      />,
    );
    expect(controlButton(html)).toContain('>Hand back<');
    expect(html).toContain('You have control');
  });

  test('a relay route is read-only, disabled with its reason', () => {
    const relay = connection({ mode: 'relay', signedDirect: false });
    const html = renderToStaticMarkup(
      <SessionCard
        session={worker}
        isActive={false}
        onClick={() => {}}
        delegationLabel="Delegated by remi/lead"
        subagentControl={subagentControlView(worker, [relay], false)}
        onSubagentControl={() => {}}
      />,
    );
    const button = controlButton(html);
    expect(button).toContain('data-subagent-control="read_only"');
    expect(button).toContain('disabled=""');
    expect(button).toContain('aria-label="Take over unavailable: ');
  });

  test('a refused request leaves a short notice on the tile', () => {
    const state = new SubagentBoard();
    state.begin('r1', 'worker', WORKER_CONN, 'take_over');
    state.result({ requestId: 'r1', sessionId: 'worker', outcome: 'refused' }, WORKER_CONN);
    const board = sessionListBoard(state, [connection()], () => {});
    const html = renderToStaticMarkup(
      <SessionList {...listProps} sessions={[parent, worker]} connections={[connection()]} board={board} />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('The daemon refused.');
    // Not pending any more: the control is enabled again, with no automatic retry.
    expect(controlButton(html)).not.toContain('disabled');
  });
});

describe("the parent's attention", () => {
  test('a worker that asks permission marks its parent tile, once per event', () => {
    const state = new SubagentBoard();
    const event = {
      parentSessionId: 'parent',
      sessionId: 'worker',
      eventId: 'e1',
      reason: 'permission' as const,
    };
    state.attend(event, true);
    state.attend(event, true);
    const board = sessionListBoard(state, [connection()], () => {});
    const html = renderToStaticMarkup(
      <SessionList {...listProps} sessions={[parent, worker]} connections={[connection()]} board={board} />,
    );
    expect(html.match(/Worker asks permission/g)).toHaveLength(1);
    state.opened('parent');
    const cleared = renderToStaticMarkup(
      <SessionList
        {...listProps}
        sessions={[parent, worker]}
        connections={[connection()]}
        board={sessionListBoard(state, [connection()], () => {})}
      />,
    );
    expect(cleared).not.toContain('Worker asks permission');
  });
});

describe('the chat header of a worker', () => {
  test('shows the badge and the same control', () => {
    const html = renderToStaticMarkup(
      <ChatHeader
        session={worker}
        delegation={{
          label: 'Delegated by remi/lead',
          control: subagentControlView(worker, [connection()], false),
          onControl: () => {},
        }}
      />,
    );
    expect(html).toContain('Delegated by remi/lead');
    expect(controlButton(html)).toContain('>Take over<');
  });
});

describe('agent attribution in the transcript and the tile', () => {
  const message = (overrides: Partial<UIMessage>): UIMessage => ({
    id: 'm1' as UIMessage['id'],
    sessionId: 'worker' as UIMessage['sessionId'],
    sender: 'user',
    content: 'Run the failing test again',
    timestamp: '2026-12-15T00:00:00.000Z',
    state: 'read',
    isEditing: false,
    source: 'transcript',
    entryUuid: 'remi-agent-1',
    ...overrides,
  });
  const bubble = (m: UIMessage) => renderToStaticMarkup(<MessageBubble message={m} viewMode="chat" />);
  const LABEL = /<span aria-hidden="true">([^<]*)<\/span><span class="sr-only">([^<]*)<\/span>/;

  test('an agent row carries the label and its accessible description', () => {
    const html = bubble(message({ attribution: 'agent' }));
    expect(html.match(LABEL)?.slice(1)).toEqual(['agent', 'Sent by the delegating agent']);
    const typed = bubble(message({ attribution: 'agent_submitted' }));
    expect(typed.match(LABEL)?.slice(1)).toEqual([
      'agent · submitted',
      'Submitted by the delegating agent; not yet confirmed',
    ]);
  });

  test("a person's row and a row with no sender render as before", () => {
    const html = bubble(message({ entryUuid: 'claude-1' }));
    expect(html).not.toContain('data-sender-attribution');
  });

  test('the tile preview shows the same label as the bubble', () => {
    const tile = renderToStaticMarkup(
      <SessionCard
        session={{ ...worker, preview: 'Run the failing test again', previewAttribution: 'agent' }}
        isActive={false}
        onClick={() => {}}
      />,
    );
    const html = bubble(message({ attribution: 'agent' }));
    expect(tile.match(LABEL)?.slice(1)).toEqual(html.match(LABEL)?.slice(1));
    const plain = renderToStaticMarkup(
      <SessionCard
        session={{ ...worker, preview: 'Run the failing test again' }}
        isActive={false}
        onClick={() => {}}
      />,
    );
    expect(plain).not.toContain('data-sender-attribution');
  });
});
