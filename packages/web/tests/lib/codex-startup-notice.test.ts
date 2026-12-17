import { describe, expect, test } from 'bun:test';
import { createReplayBatch, createStructuredAgentOutput, generateId } from '@remi/shared';
import {
  MAX_CODEX_DAEMON_NOTICES,
  MAX_CODEX_NOTICE_SESSIONS,
  MAX_PENDING_CREATE_REQUESTS,
  clearTransientCodexNoticesOnBind,
  consumePendingCreateRequest,
  createEmptyCodexNoticeStore,
  createEmptyPendingCreateRequests,
  dismissCodexSessionNotice,
  dropPendingCreateRequestsForConnection,
  evictCodexNoticesForConnection,
  evictCodexNoticesForSessions,
  formatCodexNoticeForRoute,
  isKnownCodexSession,
  isKnownCodexSessionBound,
  recordCodexCreateNotice,
  recordCodexDaemonNotice,
  resolveCreateNoticeConnectionId,
  selectVisibleCodexNotice,
  trackPendingCreateRequest,
} from '../../src/lib/codex-startup-notice';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';

const HUB_CONN = '127.0.0.1:18765' as ConnectionId;
const CHILD_CONN = '127.0.0.1:18766' as ConnectionId;
const RELAY_CONN = 'relay:room-abc' as ConnectionId;
const SID = '11111111-1111-4111-8111-111111111111' as UISession['id'];
const THREAD_A = '01950000-0000-7000-8000-0000000000aa';

const HEADLESS_NOTICE = [
  'Codex was started on the host without a terminal, so remi cannot tell whether it reached its prompt: it may be waiting at an Update or Trust prompt, or may already have exited.',
  'If it does not respond, `remi attach <host>:18766/11111111` shows it, from a machine that can reach that port (<host> is the address you reached this daemon at); that this lets you answer such a prompt has not been checked against a real Codex.',
].join('\n');

const WORKSPACE_WARNING =
  "The worktree was made, but git reported an error after making it, most likely from a hook or filter in the repository; the host's remi log has it.";

const HEADLESS_NO_THREAD =
  "remi could not find this session's Codex thread: Codex may be waiting at an Update or Trust prompt that only a terminal can answer; `remi attach <host>:18766/11111111` shows it";

const WRAPPER_NO_THREAD = "remi could not find this session's Codex thread";
const ROTATION_NOTICE = 'remi now follows a new Codex thread; approvals come from it';
const FIRST_BIND_BLOCKED =
  'another remi codex session in this directory is starting or has no thread yet; this session did not bind. Restart one of them if this persists.';
const ROTATION_BLOCKED =
  'a new thread appeared; another remi codex session shares this directory; not following it';
const LINK_UNAVAILABLE_HEADLESS =
  'remi cannot reach the shared Codex app-server, so its status here is not updating; the session still runs, and `remi attach <host>:18766/11111111` shows it.';
const LINK_UNTRUSTED_WRAPPER =
  'remi will not connect to the shared Codex app-server: its control directory is not private (the remi log says which); the session still works in the terminal.';

describe('pending create request verification', () => {
  test('matches exact (requestId, connectionId), rejects mismatches, and bounds size', () => {
    let pending = createEmptyPendingCreateRequests();
    pending = trackPendingCreateRequest(pending, 'req-1', HUB_CONN);
    expect(consumePendingCreateRequest(pending, 'req-1', RELAY_CONN).matched).toBe(false);
    expect(consumePendingCreateRequest(pending, 'unknown', HUB_CONN).matched).toBe(false);
    const consumed = consumePendingCreateRequest(pending, 'req-1', HUB_CONN);
    expect(consumed.matched).toBe(true);
    // Single-use: a replay is rejected.
    expect(consumePendingCreateRequest(consumed.store, 'req-1', HUB_CONN).matched).toBe(false);

    let full = createEmptyPendingCreateRequests();
    for (let i = 0; i < MAX_PENDING_CREATE_REQUESTS + 5; i++) {
      full = trackPendingCreateRequest(full, `req-${i}`, HUB_CONN);
    }
    expect(full.size).toBe(MAX_PENDING_CREATE_REQUESTS);
    expect(consumePendingCreateRequest(full, 'req-0', HUB_CONN).matched).toBe(false);
    expect(
      consumePendingCreateRequest(full, `req-${MAX_PENDING_CREATE_REQUESTS + 4}`, HUB_CONN).matched,
    ).toBe(true);

    const dropped = dropPendingCreateRequestsForConnection(full, HUB_CONN);
    expect(dropped.size).toBe(0);
  });

  test('resolves Direct hub->child port connectionId and keeps Relay connectionId intact', () => {
    expect(resolveCreateNoticeConnectionId(HUB_CONN, 'ws://127.0.0.1:18765/ws', 18766)).toBe(
      CHILD_CONN,
    );
    expect(resolveCreateNoticeConnectionId(HUB_CONN, 'wss://dev.local:18765/ws', 18770)).toBe(
      'dev.local:18770' as ConnectionId,
    );
    expect(resolveCreateNoticeConnectionId(HUB_CONN, 'ws://127.0.0.1:18765/ws', undefined)).toBe(
      HUB_CONN,
    );
    expect(resolveCreateNoticeConnectionId(RELAY_CONN, null, 18766)).toBe(RELAY_CONN);
  });
});

describe('create and daemon notice lifecycle', () => {
  test('preserves joined workspace warnings across first bind while auto-clearing transient startup-wait copy', () => {
    let store = createEmptyCodexNoticeStore();
    store = recordCodexCreateNotice(
      store,
      CHILD_CONN,
      SID,
      `${HEADLESS_NOTICE}\n${WORKSPACE_WARNING}`,
    );

    const unboundSession = {
      id: SID,
      connectionId: CHILD_CONN,
      harness: 'codex' as const,
      harnessSessionId: null,
    };
    const beforeBind = selectVisibleCodexNotice(store, unboundSession, 'direct');
    expect(beforeBind).not.toBeNull();
    expect(beforeBind?.coversStalledWait).toBe(true);
    expect(beforeBind?.lines).toHaveLength(3);
    expect(beforeBind?.lines[1]).toContain('`remi attach <host>:18766/11111111`');
    expect(beforeBind?.lines[2]).toBe(WORKSPACE_WARNING);

    // Binding the first thread clears transient Update/Trust guidance and keeps the workspace warning.
    store = clearTransientCodexNoticesOnBind(store, CHILD_CONN, SID);
    const boundSession = { ...unboundSession, harnessSessionId: THREAD_A };
    const afterBind = selectVisibleCodexNotice(store, boundSession, 'direct');
    expect(afterBind).toEqual({
      lines: [WORKSPACE_WARNING],
      coversStalledWait: false,
    });

    // Post-bind daemon notices (rotation, link unavailable) are retained until dismissed.
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, ROTATION_NOTICE);
    const afterRotate = selectVisibleCodexNotice(store, boundSession, 'direct');
    expect(afterRotate?.lines).toEqual([WORKSPACE_WARNING, ROTATION_NOTICE]);

    // Explicit dismiss clears everything for that session.
    store = dismissCodexSessionNotice(store, CHILD_CONN, SID);
    expect(selectVisibleCodexNotice(store, boundSession, 'direct')).toBeNull();
  });

  test('auto-clears transient startup-only create notice completely when thread binds', () => {
    let store = createEmptyCodexNoticeStore();
    store = recordCodexCreateNotice(store, CHILD_CONN, SID, HEADLESS_NOTICE);
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, HEADLESS_NO_THREAD);
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, FIRST_BIND_BLOCKED);

    const unbound = {
      id: SID,
      connectionId: CHILD_CONN,
      harness: 'codex' as const,
      harnessSessionId: null,
    };
    expect(selectVisibleCodexNotice(store, unbound, 'direct')?.lines).toHaveLength(4);

    store = clearTransientCodexNoticesOnBind(store, CHILD_CONN, SID);
    expect(store.size).toBe(0);
    expect(
      selectVisibleCodexNotice(store, { ...unbound, harnessSessionId: THREAD_A }, 'direct'),
    ).toBeNull();
  });

  test('retains non-transient daemon notices (linkUnavailable, linkUntrusted, rotationBlocked) across bind and deduplicates', () => {
    let store = createEmptyCodexNoticeStore();
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, LINK_UNAVAILABLE_HEADLESS);
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, LINK_UNAVAILABLE_HEADLESS);
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, LINK_UNTRUSTED_WRAPPER);
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, ROTATION_BLOCKED);
    store = clearTransientCodexNoticesOnBind(store, CHILD_CONN, SID);

    const visible = selectVisibleCodexNotice(
      store,
      { id: SID, connectionId: CHILD_CONN, harness: 'codex', harnessSessionId: THREAD_A },
      'direct',
    );
    expect(visible?.lines).toEqual([
      LINK_UNAVAILABLE_HEADLESS,
      LINK_UNTRUSTED_WRAPPER,
      ROTATION_BLOCKED,
    ]);
    expect(visible?.coversStalledWait).toBe(true);
  });

  test('Relay formatting preserves the unverified-answer hedge, keeps localhost host-only, and preserves workspace and wrapper wording', () => {
    const relayLine = formatCodexNoticeForRoute(HEADLESS_NOTICE.split('\n')[1]!, 'relay');
    expect(relayLine).toContain('`remi attach localhost:18766/11111111`');
    expect(relayLine).toContain('on the host machine to see it');
    expect(relayLine).toContain('this browser cannot reach that host port directly');
    expect(relayLine).toContain(
      'that this lets you answer such a prompt has not been checked against a real Codex',
    );
    expect(relayLine).not.toContain('clear an Update or Trust prompt');
    expect(relayLine).not.toContain('or a machine that can reach');
    expect(relayLine).not.toContain('address you reached this daemon at');

    const relayNoThread = formatCodexNoticeForRoute(HEADLESS_NO_THREAD, 'relay');
    expect(relayNoThread).toContain('`remi attach localhost:18766/11111111`');
    expect(relayNoThread).toContain('on the host machine to see it');
    expect(relayNoThread).toContain('this browser cannot reach that host port directly');
    expect(relayNoThread).not.toContain('or a machine that can reach');

    const relayLink = formatCodexNoticeForRoute(LINK_UNAVAILABLE_HEADLESS, 'relay');
    expect(relayLink).toContain('`remi attach localhost:18766/11111111`');
    expect(relayLink).toContain('on the host machine shows it');
    expect(relayLink).toContain('this browser cannot reach that host port directly');
    expect(relayLink).not.toContain('or a machine that can reach');

    // Wrapper wording, workspace warnings, and rotation notices pass through verbatim on Relay.
    expect(formatCodexNoticeForRoute(WRAPPER_NO_THREAD, 'relay')).toBe(WRAPPER_NO_THREAD);
    expect(formatCodexNoticeForRoute(LINK_UNTRUSTED_WRAPPER, 'relay')).toBe(LINK_UNTRUSTED_WRAPPER);
    expect(formatCodexNoticeForRoute(WORKSPACE_WARNING, 'relay')).toBe(WORKSPACE_WARNING);
    expect(formatCodexNoticeForRoute(ROTATION_NOTICE, 'relay')).toBe(ROTATION_NOTICE);

    // Direct keeps exact daemon wording verbatim.
    expect(formatCodexNoticeForRoute(HEADLESS_NOTICE.split('\n')[1]!, 'direct')).toBe(
      HEADLESS_NOTICE.split('\n')[1]!,
    );
  });

  test('replay_batch does not resurface dismissed persistent daemon system notices on reconnect', () => {
    const boundSession = {
      id: SID,
      connectionId: CHILD_CONN,
      harness: 'codex' as const,
      harnessSessionId: THREAD_A,
    };
    const unboundSession = {
      id: SID,
      connectionId: CHILD_CONN,
      harness: 'codex' as const,
      harnessSessionId: null,
    };
    const connections: Pick<
      ConnectionState,
      | 'connectionId'
      | 'mode'
      | 'sessionId'
      | 'harness'
      | 'harnessSessionId'
      | 'structuredChatRelayChildren'
    >[] = [
      {
        connectionId: CHILD_CONN,
        mode: 'direct',
        sessionId: SID,
        harness: 'codex',
        harnessSessionId: THREAD_A,
      },
      {
        connectionId: RELAY_CONN,
        mode: 'relay',
        sessionId: null,
        structuredChatRelayChildren: [
          {
            sessionId: SID,
            harness: 'codex',
            threadId: THREAD_A,
            attachState: 'attached',
            capabilitySupported: true,
          },
        ],
      },
    ];
    expect(isKnownCodexSessionBound([boundSession], connections, CHILD_CONN, SID)).toBe(true);
    expect(isKnownCodexSessionBound([unboundSession], connections, CHILD_CONN, SID)).toBe(false);
    expect(isKnownCodexSessionBound([], connections, RELAY_CONN, SID)).toBe(true);

    // Live persistent notices arrive, then the user dismisses them.
    let store = createEmptyCodexNoticeStore();
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, ROTATION_NOTICE, {
      inReplay: false,
      isBound: true,
    });
    store = recordCodexDaemonNotice(store, CHILD_CONN, SID, LINK_UNAVAILABLE_HEADLESS, {
      inReplay: false,
      isBound: true,
    });
    expect(selectVisibleCodexNotice(store, boundSession, 'direct')?.lines).toEqual([
      ROTATION_NOTICE,
      LINK_UNAVAILABLE_HEADLESS,
    ]);
    store = dismissCodexSessionNotice(store, CHILD_CONN, SID);
    expect(selectVisibleCodexNotice(store, boundSession, 'direct')).toBeNull();

    // On reconnect, the daemon replays its ring buffer inside a replay_batch.
    const stamp = new Date().toISOString();
    const systemMsg = (content: string) =>
      createStructuredAgentOutput(
        {
          id: generateId(),
          sessionId: SID,
          sender: 'system',
          content,
          createdAt: stamp,
          state: 'delivered',
          stateChangedAt: stamp,
          isEditing: false,
          bullets: [],
        },
        false,
      );
    const batch = createReplayBatch(
      SID,
      [
        systemMsg(ROTATION_NOTICE),
        systemMsg(LINK_UNAVAILABLE_HEADLESS),
        systemMsg(HEADLESS_NO_THREAD),
      ],
      true,
    );

    for (const replayMsg of batch.messages) {
      if (
        replayMsg.type === 'structured_agent_output' &&
        replayMsg.message.sender === 'system' &&
        isKnownCodexSession([boundSession], connections, CHILD_CONN, replayMsg.message.sessionId)
      ) {
        store = recordCodexDaemonNotice(
          store,
          CHILD_CONN,
          replayMsg.message.sessionId,
          replayMsg.message.content,
          {
            inReplay: true,
            isBound: isKnownCodexSessionBound(
              [boundSession],
              connections,
              CHILD_CONN,
              replayMsg.message.sessionId,
            ),
          },
        );
      }
    }
    // Bound session after dismiss: nothing reappears from replay_batch.
    expect(selectVisibleCodexNotice(store, boundSession, 'direct')).toBeNull();

    // A fresh client connecting to an already-stalled UNBOUND session still receives the
    // replayed transient startup notice, while persistent notices in the batch stay skipped.
    let freshUnboundStore = createEmptyCodexNoticeStore();
    for (const replayMsg of batch.messages) {
      if (
        replayMsg.type === 'structured_agent_output' &&
        replayMsg.message.sender === 'system' &&
        isKnownCodexSession([unboundSession], connections, CHILD_CONN, replayMsg.message.sessionId)
      ) {
        freshUnboundStore = recordCodexDaemonNotice(
          freshUnboundStore,
          CHILD_CONN,
          replayMsg.message.sessionId,
          replayMsg.message.content,
          {
            inReplay: true,
            isBound: isKnownCodexSessionBound(
              [unboundSession],
              connections,
              CHILD_CONN,
              replayMsg.message.sessionId,
            ),
          },
        );
      }
    }
    expect(selectVisibleCodexNotice(freshUnboundStore, unboundSession, 'direct')?.lines).toEqual([
      HEADLESS_NO_THREAD,
    ]);
  });

  test('ignores non-Codex sessions and enforces bounds and eviction on disconnect/session drop', () => {
    const sessions: Pick<UISession, 'id' | 'connectionId' | 'harness'>[] = [
      { id: SID, connectionId: CHILD_CONN, harness: 'claude' },
      { id: '22222222-2222-4222-8222-222222222222' as UISession['id'], connectionId: CHILD_CONN, harness: 'agy' },
      { id: '33333333-3333-4333-8333-333333333333' as UISession['id'], connectionId: CHILD_CONN, harness: 'codex' },
    ];
    const connections: Pick<
      ConnectionState,
      'connectionId' | 'mode' | 'sessionId' | 'harness' | 'structuredChatRelayChildren'
    >[] = [
      {
        connectionId: RELAY_CONN,
        mode: 'relay',
        sessionId: null,
        structuredChatRelayChildren: [
          {
            sessionId: '44444444-4444-4444-8444-444444444444',
            harness: 'codex',
            threadId: null,
            attachState: 'attached',
            capabilitySupported: true,
          },
        ],
      },
    ];
    expect(isKnownCodexSession(sessions, connections, CHILD_CONN, SID)).toBe(false);
    expect(
      isKnownCodexSession(sessions, connections, CHILD_CONN, '22222222-2222-4222-8222-222222222222'),
    ).toBe(false);
    expect(
      isKnownCodexSession(sessions, connections, CHILD_CONN, '33333333-3333-4333-8333-333333333333'),
    ).toBe(true);
    expect(
      isKnownCodexSession(sessions, connections, RELAY_CONN, '44444444-4444-4444-8444-444444444444'),
    ).toBe(true);

    // Non-Codex session never renders a Codex notice.
    let store = createEmptyCodexNoticeStore();
    store = recordCodexCreateNotice(store, CHILD_CONN, SID, WORKSPACE_WARNING);
    expect(
      selectVisibleCodexNotice(
        store,
        { id: SID, connectionId: CHILD_CONN, harness: 'claude', harnessSessionId: null },
        'direct',
      ),
    ).toBeNull();

    // Per-session daemon notice bound.
    for (let i = 0; i < MAX_CODEX_DAEMON_NOTICES + 4; i++) {
      store = recordCodexDaemonNotice(store, CHILD_CONN, SID, `daemon notice ${i}`);
    }
    const visible = selectVisibleCodexNotice(
      store,
      { id: SID, connectionId: CHILD_CONN, harness: 'codex', harnessSessionId: THREAD_A },
      'direct',
    );
    expect(visible?.lines).toHaveLength(1 + MAX_CODEX_DAEMON_NOTICES);

    // Total stored sessions bound.
    for (let i = 0; i < MAX_CODEX_NOTICE_SESSIONS + 5; i++) {
      store = recordCodexCreateNotice(store, CHILD_CONN, `session-${i}`, WORKSPACE_WARNING);
    }
    expect(store.size).toBe(MAX_CODEX_NOTICE_SESSIONS);

    // Eviction by session id and connection id.
    store = evictCodexNoticesForSessions(store, new Set(['session-68']), CHILD_CONN);
    expect(store.size).toBe(MAX_CODEX_NOTICE_SESSIONS - 1);
    store = recordCodexCreateNotice(store, RELAY_CONN, 'relay-session', WORKSPACE_WARNING);
    store = evictCodexNoticesForConnection(store, CHILD_CONN);
    expect(store.size).toBe(1);
    expect(
      selectVisibleCodexNotice(
        store,
        { id: 'relay-session' as UISession['id'], connectionId: RELAY_CONN, harness: 'codex', harnessSessionId: null },
        'relay',
      )?.lines,
    ).toEqual([WORKSPACE_WARNING]);
  });
});
