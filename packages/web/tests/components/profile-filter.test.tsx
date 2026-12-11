import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionList, profileFilterKey } from '../../src/components/session/SessionList';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';

function makeConnection(
  connectionId: string,
  url: string,
  mode: 'direct' | 'relay' = 'direct',
): ConnectionState {
  return {
    connectionId: connectionId as ConnectionId,
    url,
    status: 'connected',
    mode,
    needsPassphrase: false,
    serverFingerprint: null,
    error: null,
    sessionId: null,
    attachState: 'attached',
    imageUploadState: { phase: 'idle' },
    imageUploadEnabled: false,
  };
}

function makeSession(overrides: Partial<UISession> & { readonly id: string; readonly name: string }): UISession {
  const now = new Date().toISOString();
  return {
    connectionId: 'macbook.local:18765' as ConnectionId,
    createdAt: now,
    lastActiveAt: now,
    status: 'idle',
    connectionStatus: 'connected',
    unreadCount: 0,
    source: 'daemon',
    ...overrides,
  };
}

const baseProps = {
  activeSessionId: null,
  onSelectSession: () => {},
  onConnect: () => {},
  onDisconnect: () => {},
  onDisconnectAll: () => {},
};

describe('SessionList profile filter chip (P2E)', () => {
  test('omits the profile filter chip when no session has profileDisplay === card with a profile', () => {
    const connections = [makeConnection('macbook.local:18765', 'ws://macbook.local:18765/ws')];
    const sessions = [
      makeSession({ id: 's1', name: 'Default active' }),
      makeSession({
        id: 's2',
        name: 'Header only',
        profileDisplay: 'header',
        profile: { id: 'work', label: 'Work' },
      }),
    ];
    const html = renderToStaticMarkup(
      <SessionList {...baseProps} connections={connections} sessions={sessions} />,
    );
    expect(html).not.toContain('Profile filter');
  });

  test('renders single-host options and aria-label without host disambiguation', () => {
    const connections = [makeConnection('macbook.local:18765', 'ws://macbook.local:18765/ws')];
    const sessions = [
      makeSession({
        id: 's1',
        name: 'Work active',
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 's2',
        name: 'Default active',
        profileDisplay: 'card',
      }),
    ];
    const htmlAll = renderToStaticMarkup(
      <SessionList {...baseProps} connections={connections} sessions={sessions} />,
    );
    expect(htmlAll).toContain('aria-label="Profile filter, all profiles"');
    expect(htmlAll).toContain('>All</option>');
    expect(htmlAll).toContain('>Work</option>');
    expect(htmlAll).toContain('>Default sign-in</option>');
    expect(htmlAll).not.toContain('Work · macbook.local');

    const workKey = profileFilterKey('macbook.local:18765', 'work');
    const htmlWork = renderToStaticMarkup(
      <SessionList
        {...baseProps}
        connections={connections}
        sessions={sessions}
        initialProfileFilter={workKey}
      />,
    );
    expect(htmlWork).toContain('aria-label="Profile filter, Work"');
    expect(htmlWork).toContain('Work active');
    expect(htmlWork).not.toContain('Default active');
  });

  test('disambiguates identical profile labels across hosts as LABEL · HOST and keeps keys distinct', () => {
    const connections = [
      makeConnection('macbook.local:18765', 'ws://macbook.local:18765/ws'),
      makeConnection('studio.local:18765', 'ws://studio.local:18765/ws'),
    ];
    const sessions = [
      makeSession({
        id: 's1',
        name: 'Mac Work',
        connectionId: 'macbook.local:18765' as ConnectionId,
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 's2',
        name: 'Studio Work',
        connectionId: 'studio.local:18765' as ConnectionId,
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 's3',
        name: 'Mac Personal',
        connectionId: 'macbook.local:18765' as ConnectionId,
        profileDisplay: 'card',
        profile: { id: 'personal', label: 'Personal' },
      }),
    ];

    const macWorkKey = profileFilterKey('macbook.local:18765', 'work');
    const html = renderToStaticMarkup(
      <SessionList
        {...baseProps}
        connections={connections}
        sessions={sessions}
        initialProfileFilter={macWorkKey}
      />,
    );
    expect(html).toContain('aria-label="Profile filter, Work on macbook.local"');
    expect(html).toContain('>Work · macbook.local</option>');
    expect(html).toContain('>Work · studio.local</option>');
    expect(html).toContain('>Personal</option>');
    expect(html).toContain('Mac Work');
    expect(html).not.toContain('Studio Work');
    expect(html).not.toContain('Mac Personal');
  });

  test('narrows both active and recent lists with status chips while leaving attention banner and unread counts unchanged', () => {
    const connections = [makeConnection('macbook.local:18765', 'ws://macbook.local:18765/ws')];
    const sessions = [
      makeSession({
        id: 's1',
        name: 'Work asking',
        status: 'waiting',
        questionPending: true,
        unreadCount: 3,
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 's2',
        name: 'Personal asking',
        status: 'waiting',
        questionPending: true,
        unreadCount: 2,
        profileDisplay: 'card',
        profile: { id: 'personal', label: 'Personal' },
      }),
      makeSession({
        id: 's3',
        name: 'Work working',
        status: 'thinking',
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 'r1',
        name: 'Work recent',
        source: 'transcript',
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
      makeSession({
        id: 'r2',
        name: 'Personal recent',
        source: 'transcript',
        profileDisplay: 'card',
        profile: { id: 'personal', label: 'Personal' },
      }),
    ];

    const workKey = profileFilterKey('macbook.local:18765', 'work');
    const htmlWorkAll = renderToStaticMarkup(
      <SessionList
        {...baseProps}
        connections={connections}
        sessions={sessions}
        initialProfileFilter={workKey}
        initialShowRecent
      />,
    );
    // Attention banner still reflects both asking sessions across all profiles, and unread badge stays intact.
    expect(htmlWorkAll).toContain('2 agents need you');
    expect(htmlWorkAll).toContain('Work asking');
    expect(htmlWorkAll).toContain('>3</span>');
    expect(htmlWorkAll).toContain('Work working');
    expect(htmlWorkAll).not.toContain('Personal asking');
    expect(htmlWorkAll).toContain('Recent (1)');
    expect(htmlWorkAll).toContain('Work recent');
    expect(htmlWorkAll).not.toContain('Personal recent');

    // Combining with status chip narrows active further without touching askingCount.
    const htmlWorkWorking = renderToStaticMarkup(
      <SessionList
        {...baseProps}
        connections={connections}
        sessions={sessions}
        initialFilter="working"
        initialProfileFilter={workKey}
      />,
    );
    expect(htmlWorkWorking).toContain('2 agents need you');
    expect(htmlWorkWorking).toContain('Work working');
    expect(htmlWorkWorking).not.toContain('Work asking');
    expect(htmlWorkWorking).not.toContain('Personal asking');
  });

  test('falls back to All when the previously selected profile option is no longer in view', () => {
    const connections = [makeConnection('macbook.local:18765', 'ws://macbook.local:18765/ws')];
    const sessions = [
      makeSession({
        id: 's1',
        name: 'Work active',
        profileDisplay: 'card',
        profile: { id: 'work', label: 'Work' },
      }),
    ];
    const missingKey = profileFilterKey('macbook.local:18765', 'gone');
    const html = renderToStaticMarkup(
      <SessionList
        {...baseProps}
        connections={connections}
        sessions={sessions}
        initialProfileFilter={missingKey}
      />,
    );
    expect(html).toContain('aria-label="Profile filter, all profiles"');
    expect(html).toContain('Work active');
  });
});
