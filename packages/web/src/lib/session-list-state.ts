/**
 * The session-list state updates App.tsx applies for `hello_ack` and `session_list_response`.
 * They are pure functions so tests can run the same updates App does, for example a reconnect ack
 * and a list that together decide the composer (#1881 P2).
 */

import { cleanPreviewText } from '@/lib/message-filter';
import { dedupSessions } from '@/lib/session-dedup';
import { delegationFrom, withDelegation } from '@/lib/subagent-board';
import type { ConnectionId, UISession } from '@/types';
import { type HelloAckMessage, type SessionChatMode, isSessionChatMode } from '@remi/shared';
import type { DiscoverableSession, UUID } from '@remi/shared/types.ts';

/** Map DiscoverableSession status to UISession agent status */
function mapSessionStatus(status: string): 'executing' | 'idle' {
  return status === 'active' ? 'executing' : 'idle';
}

/** Append " (2)", " (3)", etc. to sessions that share the same display name.
 *  The input array should already be sorted in priority order; the first session
 *  with a given name keeps the bare name, subsequent ones are numbered. */
function disambiguateSessions(sessions: UISession[]): UISession[] {
  const counts = new Map<string, number>();
  return sessions.map((s) => {
    const base = s.name;
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return n === 1 ? s : { ...s, name: `${base} (${n})` };
  });
}

/** Ignore unknown future wire values so clients fall back to legacy inference safely. */
function validChatMode(value: unknown): SessionChatMode | undefined {
  return isSessionChatMode(value) ? value : undefined;
}

/** What App.tsx has derived from a session-bearing `hello_ack` before it updates the list. */
export interface HelloAckSessionUpdate {
  readonly connectionId: ConnectionId;
  readonly sessionId: string;
  readonly relayConnection: boolean;
  readonly claudeSessionId: string | undefined;
  readonly transcriptPath: string | undefined;
  readonly profileDisplay: UISession['profileDisplay'];
  readonly reportsModel?: boolean;
  readonly message: Pick<
    HelloAckMessage,
    | 'harness'
    | 'harnessSessionId'
    | 'acceptsTypedChat'
    | 'chatMode'
    | 'profile'
    | 'controls'
    | 'contextUsage'
    | 'attachState'
    | 'isResume'
    | 'parentSessionId'
    | 'humanActive'
  >;
}

/** The `hello_ack` update: patch the acked session, or add it. */
export function applyHelloAckSession(prev: UISession[], update: HelloAckSessionUpdate): UISession[] {
  const { connectionId, sessionId, relayConnection, message, profileDisplay, reportsModel } = update;
  const ackClaudeSessionId = update.claudeSessionId;
  const ackTranscriptPath = update.transcriptPath;
  const ackChatMode = validChatMode(message.chatMode);
  // A session-bearing ack is a current snapshot of its session's delegation (M2): absent fields
  // mean an ordinary session, which clears what a previous socket showed.
  const delegation = delegationFrom(message);
  // On reconnect, remove stale sessions from this connection that have a different
  // session ID (the daemon may have assigned a new session). Keep sessions from
  // other connections and sessions matching the new ID untouched.
  const cleaned = prev.filter(
    (s) => relayConnection || s.connectionId !== connectionId || s.id === sessionId,
  );

  const exists = cleaned.some((s) => s.id === sessionId);
  if (exists) {
    return cleaned.map((s) =>
      s.id === sessionId
        ? withDelegation({
            ...s,
            connectionStatus: 'connected',
            connectionId,
            ...(ackClaudeSessionId !== undefined && { claudeSessionId: ackClaudeSessionId }),
            ...(ackTranscriptPath !== undefined && { transcriptPath: ackTranscriptPath }),
            ...(message.harness !== undefined && { harness: message.harness }),
            ...(message.harnessSessionId !== undefined && { harnessSessionId: message.harnessSessionId }),
            ...(message.acceptsTypedChat !== undefined && { acceptsTypedChat: message.acceptsTypedChat }),
            ...(ackChatMode !== undefined && { chatMode: ackChatMode }),
            profile: message.profile,
            controls: message.controls,
            contextUsage: message.contextUsage,
            reportsModel,
            profileDisplay,
            // #662/#663: refresh on EVERY hello_ack, not just the
            // first -- this also fires when a queued connection is
            // promoted (fresh hello_ack with attachState: 'attached'),
            // which is how the read-only banner clears.
            ...(message.attachState !== undefined && { attachState: message.attachState }),
          }, delegation)
        : s,
    );
  }
  if (message.isResume) return cleaned;
  return [
    ...cleaned,
    {
      id: sessionId as UUID,
      name: 'Claude Code Session',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'idle',
      connectionStatus: 'connected',
      connectionId,
      unreadCount: 0,
      preview: 'Connected',
      ...(ackClaudeSessionId !== undefined && { claudeSessionId: ackClaudeSessionId }),
      ...(ackTranscriptPath !== undefined && { transcriptPath: ackTranscriptPath }),
      ...(message.harness !== undefined && { harness: message.harness }),
      ...(message.harnessSessionId !== undefined && { harnessSessionId: message.harnessSessionId }),
      ...(message.acceptsTypedChat !== undefined && { acceptsTypedChat: message.acceptsTypedChat }),
      ...(ackChatMode !== undefined && { chatMode: ackChatMode }),
      profile: message.profile,
      controls: message.controls,
            contextUsage: message.contextUsage,
      reportsModel,
      profileDisplay,
      ...(message.attachState !== undefined && { attachState: message.attachState }),
      ...(delegation !== undefined && { delegation }),
    } satisfies UISession,
  ];
}

/** The `delegation` of a list row, as a spreadable object (empty when the row is no worker). */
function withDelegationFields(ds: DiscoverableSession): { delegation?: UISession['delegation'] } {
  const delegation = delegationFrom(ds);
  return delegation === undefined ? {} : { delegation };
}

/** What a `session_list_response` is mapped against. */
export interface SessionListContext {
  readonly connectionId: ConnectionId;
  readonly activeSessionId: string | null;
  readonly helloAckSessionId: string | null;
  readonly profileDisplay: UISession['profileDisplay'];
  readonly reportsModel?: boolean;
}

/** Map, filter, and sort a list response's DiscoverableSession[] to UISession[]. */
export function discoveredSessions(
  sessions: readonly DiscoverableSession[],
  context: SessionListContext,
): UISession[] {
  const { connectionId, helloAckSessionId, profileDisplay } = context;
  return sessions
    .filter((ds: DiscoverableSession) => {
      // Always keep daemon-sourced sessions (our connection's sessions)
      if (ds.source === 'daemon') return true;
      // Filter out empty transcript sessions with no content
      if (!ds.canAttach && (!ds.messageCount || ds.messageCount === 0) && !ds.lastMessage) {
        return false;
      }
      return true;
    })
    .map((ds: DiscoverableSession) => {
      // Clean preview text (strip XML/protocol tags)
      const rawPreview = ds.lastMessage || '';
      const cleanedPreview = cleanPreviewText(rawPreview);
      // Only show resume for dead sessions (completed/orphaned), never for idle/active
      const isDead = ds.status !== 'active' && ds.status !== 'idle';
      const showResume = isDead && !ds.canAttach && ds.canResume;
      // Sessions from the directly connected daemon (source 'daemon') are
      // interactable. mDNS-discovered sessions (source 'transcript') are
      // read-only until we separately connect to their daemon.
      const isActiveSession = ds.sessionId === context.activeSessionId;
      const isAttachedViaHelloAck = ds.sessionId === helloAckSessionId;
      const isDaemonSession = ds.source === 'daemon';
      const isInteractable = isActiveSession || isAttachedViaHelloAck || isDaemonSession;
      const chatMode = validChatMode(ds.chatMode);
      return {
        id: ds.sessionId as UUID,
        name: ds.name || ds.projectPath.split('/').pop() || 'Session',
        connectionId,
        createdAt: ds.lastActivity,
        lastActiveAt: ds.lastActivity,
        status: mapSessionStatus(ds.status),
        connectionStatus: isInteractable ? ('connected' as const) : ('disconnected' as const),
        unreadCount: 0,
        cwd: ds.projectPath,
        preview: cleanedPreview.slice(0, 100),
        source: ds.source,
        canResume: showResume,
        profile: ds.profile,
        controls: ds.controls,
        contextUsage: ds.contextUsage,
        reportsModel: isInteractable && context.reportsModel,
        profileDisplay,
        ...(ds.claudeSessionId !== undefined && { claudeSessionId: ds.claudeSessionId }),
        ...(ds.transcriptPath !== undefined && { transcriptPath: ds.transcriptPath }),
        ...(ds.harness !== undefined && { harness: ds.harness }),
        ...(ds.harnessSessionId !== undefined && { harnessSessionId: ds.harnessSessionId }),
        ...(ds.acceptsTypedChat !== undefined && { acceptsTypedChat: ds.acceptsTypedChat }),
        ...(chatMode !== undefined && { chatMode }),
        // A hub-delegated worker's parent and latch (M2); a row without them is no worker.
        ...withDelegationFields(ds),
      };
    })
    // Dedup: same session ID from daemon + transcript → keep daemon version.
    // Different session IDs in the same cwd are kept (parallel/sequential sessions).
    .reduce<UISession[]>((acc, s) => {
      const existingIdx = acc.findIndex((other) => other.id === s.id);
      if (existingIdx === -1) {
        acc.push(s);
        return acc;
      }
      const existing = acc[existingIdx];
      if (s.source === 'daemon' && existing.source !== 'daemon') {
        acc[existingIdx] = s;
      }
      return acc;
    }, [])
    // Sort: connected first, then by last activity (most recent first)
    .sort((a, b) => {
      const aLive = a.connectionStatus === 'connected' ? 0 : 1;
      const bLive = b.connectionStatus === 'connected' ? 0 : 1;
      if (aLive !== bLive) return aLive - bLive;
      return new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime();
    });
}

/** The inputs of the list merge besides the previous state. */
export interface SessionListMerge {
  readonly connectionId: ConnectionId;
  readonly discovered: readonly UISession[];
  readonly evicted: ReadonlySet<string>;
  readonly helloAckSessionId: string | null;
  readonly reportsModel?: boolean;
}

/**
 * Multi-daemon merge: keep sessions from other connections, preserve attached session
 * for this connection if not in discovered list, add all newly discovered sessions,
 * sort live-first then by recency.
 */
export function mergeSessionList(prev: UISession[], merge: SessionListMerge): UISession[] {
  const { connectionId, discovered, helloAckSessionId } = merge;
  const live = prev.filter((s) => !merge.evicted.has(s.id));
  const otherConnSessions = live.filter((s) => s.connectionId !== connectionId);
  // Keep the attached session for this connection (from hello_ack)
  const attachedSession = live.find(
    (s) => s.connectionId === connectionId && s.connectionStatus === 'connected',
  );
  const discoveredIds = new Set(discovered.map((s) => s.id));
  // Start with sessions from other connections
  const result = [...otherConnSessions];
  // Add attached session if not already in discovered list
  if (attachedSession && !discoveredIds.has(attachedSession.id)) {
    result.push({ ...attachedSession, reportsModel: merge.reportsModel });
  }
  result.push(...discovered.map(session => {
    const previous = live.find(item => item.id === session.id && item.connectionId === connectionId);
    // The ack's chat-writer flag (#1881 P2) and explicit chatMode survive a list entry that omits them.
    const keptAccepts = session.acceptsTypedChat === undefined && previous?.acceptsTypedChat !== undefined
      ? { ...session, acceptsTypedChat: previous.acceptsTypedChat } : session;
    const kept = keptAccepts.chatMode === undefined && previous?.chatMode !== undefined
      ? { ...keptAccepts, chatMode: previous.chatMode } : keptAccepts;
    return {
      ...kept,
      ...(previous?.attachState && { attachState: previous.attachState }),
    };
  }));
  // Ensure the hello_ack session is always marked connected
  if (helloAckSessionId) {
    for (let i = 0; i < result.length; i++) {
      if (
        result[i].id === helloAckSessionId &&
        result[i].connectionStatus !== 'connected'
      ) {
        result[i] = { ...result[i], connectionStatus: 'connected', source: 'daemon' };
      }
    }
  }
  const deduped = dedupSessions(result);
  // Sort: live first, then by last activity
  const sorted = deduped.sort((a, b) => {
    const aLive = a.connectionStatus === 'connected' ? 0 : 1;
    const bLive = b.connectionStatus === 'connected' ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    return new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime();
  });
  return disambiguateSessions(sorted);
}
