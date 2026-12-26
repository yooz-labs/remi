/**
 * Session-scoped Codex create/startup and daemon diagnostic notices.
 *
 * Pure state transitions so App.tsx, ChatView, and unit tests share one bounded,
 * route-aware notice pipeline:
 * - Captures `create_session_response.notice` keyed by `(connectionId, sessionId)` after
 *   verifying the response matches an in-flight create request on that connection.
 * - Captures Codex daemon `structured_agent_output` (`sender === 'system'`) notices only
 *   for sessions known to be `harness === 'codex'`.
 * - Auto-clears transient startup-wait guidance once the session binds its first
 *   `harnessSessionId`, while preserving joined workspace warnings and post-bind daemon
 *   notices (rotation, link failure, sibling block) until explicitly dismissed.
 * - Formats host-attach guidance honestly for Relay vs Direct routes without presenting
 *   a host port as directly reachable from a remote browser.
 */

import { childDaemonUrl, parseConnectionId } from '@/lib/connection-id';
import { showsStartupNotices } from '@/lib/session-display';
import type { ConnectionId, ConnectionState, UISession } from '@/types';

/** Hard bound on stored per-session notice entries across all connections. */
export const MAX_CODEX_NOTICE_SESSIONS = 64;
/** Hard bound on distinct daemon notice lines retained per session. */
export const MAX_CODEX_DAEMON_NOTICES = 8;
/** Hard bound on tracked in-flight create_session requests awaiting a response. */
export const MAX_PENDING_CREATE_REQUESTS = 32;

export interface CodexDaemonNoticeEntry {
  readonly text: string;
  readonly transientUntilBind: boolean;
}

export interface CodexSessionNoticeRecord {
  readonly connectionId: ConnectionId;
  readonly sessionId: string;
  /** Transient create-time startup-wait lines (auto-cleared when the first thread binds). */
  readonly startupWaitLines: readonly string[];
  /** Non-transient create-time lines such as joined workspace/hook warnings (kept until dismissed). */
  readonly persistentCreateLines: readonly string[];
  /** Codex daemon `structured_agent_output` (`sender === 'system'`) notices. */
  readonly daemonNotices: readonly CodexDaemonNoticeEntry[];
}

export type CodexNoticeStore = ReadonlyMap<string, CodexSessionNoticeRecord>;
export type PendingCreateRequestStore = ReadonlyMap<string, ConnectionId>;

export interface CodexVisibleNotice {
  readonly lines: readonly string[];
  /**
   * True when the visible notice already explains why a Codex session may be waiting at a
   * startup/Update/Trust prompt or could not find its thread, so `ComposerStatus` should not
   * stack a second banner with duplicate generic stalled-wait copy.
   */
  readonly coversStalledWait: boolean;
}

export function codexNoticeKey(connectionId: ConnectionId, sessionId: string): string {
  return `${connectionId}\0${sessionId}`;
}

export function createEmptyCodexNoticeStore(): CodexNoticeStore {
  return new Map();
}

export function createEmptyPendingCreateRequests(): PendingCreateRequestStore {
  return new Map();
}

/** Track an outgoing create_session_request so its response can be verified against the connection. */
export function trackPendingCreateRequest(
  store: PendingCreateRequestStore,
  requestId: string,
  connectionId: ConnectionId,
): PendingCreateRequestStore {
  if (!requestId) return store;
  const next = new Map(store);
  next.delete(requestId);
  next.set(requestId, connectionId);
  while (next.size > MAX_PENDING_CREATE_REQUESTS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

/**
 * Verify that an incoming `create_session_response` matches an in-flight request issued on
 * `connectionId`, consuming the entry when it matches.
 */
export function consumePendingCreateRequest(
  store: PendingCreateRequestStore,
  requestId: string | undefined,
  connectionId: ConnectionId,
): { readonly matched: boolean; readonly store: PendingCreateRequestStore } {
  if (!requestId) return { matched: false, store };
  const expected = store.get(requestId);
  if (expected !== connectionId) return { matched: false, store };
  const next = new Map(store);
  next.delete(requestId);
  return { matched: true, store: next };
}

/** Drop all pending create requests associated with a disconnected connection. */
export function dropPendingCreateRequestsForConnection(
  store: PendingCreateRequestStore,
  connectionId: ConnectionId,
): PendingCreateRequestStore {
  let changed = false;
  for (const conn of store.values()) {
    if (conn === connectionId) {
      changed = true;
      break;
    }
  }
  if (!changed) return store;
  const next = new Map<string, ConnectionId>();
  for (const [id, conn] of store) {
    if (conn !== connectionId) next.set(id, conn);
  }
  return next;
}

/**
 * Resolve which ConnectionId owns the newly spawned session's notice.
 *
 * On Direct, a hub on port 18765 spawns a child daemon on `port` (e.g. 18766); the child
 * session will connect under `parseConnectionId(childDaemonUrl(hubUrl, port))`.
 * On Relay (no direct URL), the spawned child is multiplexed under the hub's relay ConnectionId.
 */
export function resolveCreateNoticeConnectionId(
  sourceConnectionId: ConnectionId,
  sourceDirectUrl: string | null | undefined,
  port: number | undefined,
): ConnectionId {
  if (sourceDirectUrl && typeof port === 'number') {
    const childUrl = childDaemonUrl(sourceDirectUrl, port);
    if (childUrl) return parseConnectionId(childUrl);
  }
  return sourceConnectionId;
}

function splitNoticeLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function appendUnique(existing: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(existing);
  const out = [...existing];
  for (const line of additions) {
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
  return out;
}

/** Lines that describe a headless Codex startup wait before the first thread binds. */
export function isTransientCreateStartupLine(line: string): boolean {
  return (
    /Update or Trust prompt/i.test(line) ||
    /without a terminal,\s*so remi cannot tell/i.test(line) ||
    /^If it does not respond,\s*`remi attach\b/i.test(line)
  );
}

/** Codex daemon system notices that apply only while no thread is bound yet. */
export function isTransientDaemonStartupNotice(line: string): boolean {
  return (
    /could not find this session's Codex thread/i.test(line) ||
    /another remi codex session in this directory is starting or has no thread yet/i.test(line)
  );
}

function isStalledWaitCoverageLine(line: string): boolean {
  return (
    isTransientCreateStartupLine(line) ||
    isTransientDaemonStartupNotice(line) ||
    /cannot reach the shared Codex app-server|will not connect to the shared Codex app-server/i.test(
      line,
    )
  );
}

function withBoundedRecord(
  store: CodexNoticeStore,
  key: string,
  record: CodexSessionNoticeRecord,
): CodexNoticeStore {
  const next = new Map(store);
  next.delete(key);
  next.set(key, record);
  while (next.size > MAX_CODEX_NOTICE_SESSIONS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

/** Record a non-empty `create_session_response.notice` for `(connectionId, sessionId)`. */
export function recordCodexCreateNotice(
  store: CodexNoticeStore,
  connectionId: ConnectionId,
  sessionId: string,
  rawNotice: string,
): CodexNoticeStore {
  const lines = splitNoticeLines(rawNotice);
  if (lines.length === 0) return store;
  const key = codexNoticeKey(connectionId, sessionId);
  const existing = store.get(key);
  const startupAdditions = lines.filter(isTransientCreateStartupLine);
  const persistentAdditions = lines.filter((line) => !isTransientCreateStartupLine(line));
  const nextRecord: CodexSessionNoticeRecord = {
    connectionId,
    sessionId,
    startupWaitLines: appendUnique(existing?.startupWaitLines ?? [], startupAdditions),
    persistentCreateLines: appendUnique(existing?.persistentCreateLines ?? [], persistentAdditions),
    daemonNotices: existing?.daemonNotices ?? [],
  };
  return withBoundedRecord(store, key, nextRecord);
}

export interface RecordCodexDaemonNoticeOptions {
  /** True when the frame arrived inside a `replay_batch` rather than live. */
  readonly inReplay?: boolean;
  /** True when the session already has a bound non-empty `harnessSessionId`. */
  readonly isBound?: boolean;
}

/**
 * Record a Codex daemon `structured_agent_output` (`sender === 'system'`) notice.
 *
 * Replayed frames (`inReplay: true`) never re-surface persistent notices (such as rotation
 * or link-status banners that the user already saw or dismissed); only transient pre-bind
 * startup notices (`noThread`, `FIRST_BIND_BLOCKED`) are kept on replay while the session
 * is still unbound.
 */
export function recordCodexDaemonNotice(
  store: CodexNoticeStore,
  connectionId: ConnectionId,
  sessionId: string,
  rawContent: string,
  options?: RecordCodexDaemonNoticeOptions,
): CodexNoticeStore {
  const inReplay = options?.inReplay === true;
  const isBound = options?.isBound === true;
  const lines = splitNoticeLines(rawContent).filter((line) => {
    if (!inReplay) return true;
    return !isBound && isTransientDaemonStartupNotice(line);
  });
  if (lines.length === 0) return store;
  const key = codexNoticeKey(connectionId, sessionId);
  const existing = store.get(key);
  const nextDaemon = [...(existing?.daemonNotices ?? [])];
  for (const line of lines) {
    if (nextDaemon.some((entry) => entry.text === line)) continue;
    nextDaemon.push({
      text: line,
      transientUntilBind: isTransientDaemonStartupNotice(line),
    });
  }
  const boundedDaemon =
    nextDaemon.length > MAX_CODEX_DAEMON_NOTICES
      ? nextDaemon.slice(nextDaemon.length - MAX_CODEX_DAEMON_NOTICES)
      : nextDaemon;
  const nextRecord: CodexSessionNoticeRecord = {
    connectionId,
    sessionId,
    startupWaitLines: existing?.startupWaitLines ?? [],
    persistentCreateLines: existing?.persistentCreateLines ?? [],
    daemonNotices: boundedDaemon,
  };
  return withBoundedRecord(store, key, nextRecord);
}

/**
 * Auto-clear transient startup-wait guidance once the Codex session has bound a non-null
 * `harnessSessionId`, preserving any joined workspace warning or post-bind daemon notice.
 */
export function clearTransientCodexNoticesOnBind(
  store: CodexNoticeStore,
  connectionId: ConnectionId,
  sessionId: string,
): CodexNoticeStore {
  const key = codexNoticeKey(connectionId, sessionId);
  const existing = store.get(key);
  if (!existing) return store;
  const remainingDaemon = existing.daemonNotices.filter((entry) => !entry.transientUntilBind);
  if (
    existing.startupWaitLines.length === 0 &&
    remainingDaemon.length === existing.daemonNotices.length
  ) {
    return store;
  }
  const next = new Map(store);
  if (existing.persistentCreateLines.length === 0 && remainingDaemon.length === 0) {
    next.delete(key);
  } else {
    next.set(key, {
      ...existing,
      startupWaitLines: [],
      daemonNotices: remainingDaemon,
    });
  }
  return next;
}

/** Explicitly dismiss all active notices for `(connectionId, sessionId)`. */
export function dismissCodexSessionNotice(
  store: CodexNoticeStore,
  connectionId: ConnectionId,
  sessionId: string,
): CodexNoticeStore {
  const key = codexNoticeKey(connectionId, sessionId);
  if (!store.has(key)) return store;
  const next = new Map(store);
  next.delete(key);
  return next;
}

/** Evict all stored notices belonging to a dropped connection. */
export function evictCodexNoticesForConnection(
  store: CodexNoticeStore,
  connectionId: ConnectionId,
): CodexNoticeStore {
  let changed = false;
  for (const record of store.values()) {
    if (record.connectionId === connectionId) {
      changed = true;
      break;
    }
  }
  if (!changed) return store;
  const next = new Map<string, CodexSessionNoticeRecord>();
  for (const [key, record] of store) {
    if (record.connectionId !== connectionId) next.set(key, record);
  }
  return next;
}

/** Evict stored notices for evicted or closed session IDs. */
export function evictCodexNoticesForSessions(
  store: CodexNoticeStore,
  sessionIds: ReadonlySet<string>,
  connectionId?: ConnectionId,
): CodexNoticeStore {
  if (sessionIds.size === 0) return store;
  let changed = false;
  for (const record of store.values()) {
    if (
      sessionIds.has(record.sessionId) &&
      (connectionId === undefined || record.connectionId === connectionId)
    ) {
      changed = true;
      break;
    }
  }
  if (!changed) return store;
  const next = new Map<string, CodexSessionNoticeRecord>();
  for (const [key, record] of store) {
    const matches =
      sessionIds.has(record.sessionId) &&
      (connectionId === undefined || record.connectionId === connectionId);
    if (!matches) next.set(key, record);
  }
  return next;
}

/**
 * Determine whether `(connectionId, sessionId)` is known to be a Codex session.
 * Only known Codex sessions capture `structured_agent_output` (`sender === 'system'`) notices;
 * Claude, agy, and unknown harnesses stay ignored.
 */
export function isKnownCodexSession(
  sessions: readonly Pick<UISession, 'id' | 'connectionId' | 'harness'>[],
  connections: readonly Pick<
    ConnectionState,
    'connectionId' | 'mode' | 'sessionId' | 'harness' | 'structuredChatRelayChildren'
  >[],
  connectionId: ConnectionId,
  sessionId: string,
): boolean {
  const session = sessions.find((s) => s.id === sessionId && s.connectionId === connectionId);
  if (session) return showsStartupNotices(session);
  const conn = connections.find((c) => c.connectionId === connectionId);
  if (!conn) return false;
  if (conn.mode === 'direct') {
    return conn.sessionId === sessionId && showsStartupNotices(conn);
  }
  return (
    conn.structuredChatRelayChildren?.some(
      (child) => child.sessionId === sessionId && showsStartupNotices(child),
    ) ?? false
  );
}

/**
 * Determine whether a known Codex session already has a bound thread id.
 */
export function isKnownCodexSessionBound(
  sessions: readonly Pick<UISession, 'id' | 'connectionId' | 'harness' | 'harnessSessionId'>[],
  connections: readonly Pick<
    ConnectionState,
    'connectionId' | 'mode' | 'sessionId' | 'harness' | 'harnessSessionId' | 'structuredChatRelayChildren'
  >[],
  connectionId: ConnectionId,
  sessionId: string,
): boolean {
  const session = sessions.find((s) => s.id === sessionId && s.connectionId === connectionId);
  if (session) {
    return (
      showsStartupNotices(session) &&
      typeof session.harnessSessionId === 'string' &&
      session.harnessSessionId.length > 0
    );
  }
  const conn = connections.find((c) => c.connectionId === connectionId);
  if (!conn) return false;
  if (conn.mode === 'direct') {
    return (
      conn.sessionId === sessionId &&
      showsStartupNotices(conn) &&
      typeof conn.harnessSessionId === 'string' &&
      conn.harnessSessionId.length > 0
    );
  }
  const child = conn.structuredChatRelayChildren?.find(
    (entry) => entry.sessionId === sessionId && showsStartupNotices(entry),
  );
  return typeof child?.threadId === 'string' && child.threadId.length > 0;
}

const ATTACH_HOST_TARGET = /`remi attach <host>:(\d+\/[0-9a-f]{8})`/i;

/**
 * Format a Codex notice line for the active route.
 *
 * On Direct, the daemon's exact text is kept verbatim.
 * On Relay, any `<host>:<port>/<id8>` attach instruction is framed honestly as running on
 * the host machine with `localhost:<port>/<id8>`, never presenting the host port as directly
 * reachable from this browser and preserving the daemon's unverified-answer hedge (ADR 0011).
 * Non-attach lines (such as workspace warnings, rotation notices, and wrapper terminal
 * wording) pass through verbatim.
 */
export function formatCodexNoticeForRoute(line: string, mode: 'direct' | 'relay'): string {
  if (mode !== 'relay') return line;
  const match = ATTACH_HOST_TARGET.exec(line);
  if (!match) return line;
  const target = match[1];
  if (/^If it does not respond,\s*`remi attach <host>:/i.test(line)) {
    const hedge = /has not been checked against a real Codex/i.test(line)
      ? '; that this lets you answer such a prompt has not been checked against a real Codex'
      : '';
    return `If it does not respond, run \`remi attach localhost:${target}\` on the host machine to see it (this browser cannot reach that host port directly)${hedge}.`;
  }
  if (/could not find this session's Codex thread/i.test(line)) {
    return line.replace(
      /`remi attach <host>:\d+\/[0-9a-f]{8}` shows it/i,
      `run \`remi attach localhost:${target}\` on the host machine to see it (this browser cannot reach that host port directly)`,
    );
  }
  if (/shows it\.?$/i.test(line)) {
    return line.replace(
      /`remi attach <host>:\d+\/[0-9a-f]{8}` shows it/i,
      `running \`remi attach localhost:${target}\` on the host machine shows it (this browser cannot reach that host port directly)`,
    );
  }
  return line.replace(
    ATTACH_HOST_TARGET,
    `\`remi attach localhost:${target}\` on the host machine (this browser cannot reach that host port directly)`,
  );
}

/**
 * Project the visible notice banner for the selected Codex session.
 * Returns `null` for non-Codex sessions or when no notices are active.
 */
export function selectVisibleCodexNotice(
  store: CodexNoticeStore,
  session: Pick<UISession, 'id' | 'connectionId' | 'harness' | 'harnessSessionId'> | null | undefined,
  mode: 'direct' | 'relay',
): CodexVisibleNotice | null {
  if (!session || !showsStartupNotices(session)) return null;
  const record = store.get(codexNoticeKey(session.connectionId, session.id));
  if (!record) return null;
  const isBound = typeof session.harnessSessionId === 'string' && session.harnessSessionId.length > 0;
  const startupLines = isBound ? [] : record.startupWaitLines;
  const daemonLines = record.daemonNotices
    .filter((entry) => !(isBound && entry.transientUntilBind))
    .map((entry) => entry.text);
  const rawLines = appendUnique(
    appendUnique(startupLines, record.persistentCreateLines),
    daemonLines,
  );
  if (rawLines.length === 0) return null;
  const formattedLines = rawLines.map((line) => formatCodexNoticeForRoute(line, mode));
  const coversStalledWait = rawLines.some(isStalledWaitCoverageLine);
  return {
    lines: formattedLines,
    coversStalledWait,
  };
}
