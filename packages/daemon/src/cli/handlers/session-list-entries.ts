/**
 * A daemon's session list (#1274): its own sessions, each named by its harness (#1179), and, when
 * asked, the Claude transcripts on disk that no session here manages.
 *
 * Every list uses this builder: the requested list, the live-sessions census and a changed
 * workspace read (#1285). Before #1274 only the requested list named the harness, so after a
 * broadcast a Codex session read as Claude until the next request.
 */

import { createSessionListResponse, errorToString, generateId } from '@remi/shared';
import type {
  ComposerSupport,
  DiscoverableSession,
  MachineDescriptor,
  ProtocolMessage,
  SessionChatMode,
  UUID,
} from '@remi/shared';
import type { Harness, HarnessSession } from '../../harness/types.ts';
import type { Profiles } from '../../profiles/profile-config.ts';
import {
  type ProfileSidecar,
  logPolicyDrop,
  sessionProfileOwner,
} from '../../profiles/session-owner.ts';
import { sessionProfileRef } from '../../profiles/session-profile-ref.ts';
import { profilesInUse } from '../../profiles/visibility.ts';
import type { SessionBindingStore, SessionRegistry } from '../../session/index.ts';
import type { StoredSession } from '../../session/session-store.ts';
import type { CurrentOwnedSession } from '../current-session.ts';
import { logError } from '../logger.ts';

export interface SessionListDeps {
  /**
   * Remote profile policy (#1749): the strict configuration, the sidecar and a session's record.
   * Required with no default, so a caller that forgets one fails to compile instead of listing
   * every session.
   */
  readonly profiles: () => Profiles;
  readonly sidecar: () => ProfileSidecar;
  readonly profileOfSession: (id: UUID) => StoredSession | null;
  readonly withholdTranscriptPaths: boolean;
  readonly limitWait?:
    | ((
        sessionId: UUID,
        profile: string,
        binding: string,
      ) => import('@remi/shared').ProfileLimitWait | undefined)
    | undefined;
  readonly sessionRegistry: Pick<SessionRegistry, 'listSessions' | 'getActiveSessionIds'>;
  readonly bindingStore: Pick<SessionBindingStore, 'getIdentity' | 'get'>;
  /**
   * Finds Claude transcripts on disk, leaving out the ids given. Typed by shape, so this
   * harness-neutral module imports nothing from `transcript/` (harness-boundary test).
   */
  readonly transcriptDiscovery: {
    discoverSessions(excludeSessionIds: Set<string>): DiscoverableSession[];
    profileOfTranscript?(id: string): string | undefined;
  };
  /** How a listed Claude session's transcript path is derived. */
  readonly harness: Pick<Harness, 'transcriptPath'>;
  /**
   * Whether a hosted session has a chat writer (#1881 P2; `sessionHasChatWriter`), set on its entry
   * as `acceptsTypedChat`. Undefined (no getter, or no session behind the id) omits the field.
   */
  readonly acceptsTypedChat?: ((id: UUID) => boolean | undefined) | undefined;
  /**
   * Explicit remote chat mode (`sessionChatMode`), set on its entry as `chatMode` alongside
   * `acceptsTypedChat`. Undefined omits the field.
   */
  readonly chatMode?: ((id: UUID) => SessionChatMode | undefined) | undefined;
  /** What the session takes through the composer (`SessionComposerService.supportOf`). */
  readonly composer?: ((id: UUID) => ComposerSupport | undefined) | undefined;
  /**
   * M2: a hosted delegated worker's Board state (`parentSessionId` only when the parent is
   * visible, and `humanActive`), set on its entry. Undefined for every other session.
   */
  readonly subagentBoard?: ((id: UUID) => SubagentBoardFields | undefined) | undefined;
}

/** M2: the optional Board fields of a delegated worker's entry and session-bearing ack. */
export interface SubagentBoardFields {
  readonly parentSessionId?: UUID | undefined;
  readonly humanActive?: boolean | undefined;
}

/**
 * Does a hosted session take remote chat at all (#1881 P2)? Yes when it takes typed chat
 * (`acceptsTypedChat` is not false) or registers a structured writer (Codex). This is the static
 * writer, not whether a given connection can submit right now, so a Codex session that is still
 * connecting keeps its reconnect banner instead of reading as terminal-only. An `agy` PTY session
 * has neither and is false. Undefined when no session is known.
 */
export function sessionHasChatWriter(
  session: Pick<HarnessSession, 'acceptsTypedChat' | 'structuredChat'> | undefined,
): boolean | undefined {
  if (session === undefined) return undefined;
  return session.acceptsTypedChat !== false || session.structuredChat !== undefined;
}

/**
 * Derive the explicit {@link SessionChatMode} for a hosted session:
 * - `structuredChat !== undefined` reports `'structured'`.
 * - `acceptsTypedChat === false` reports `'read_only'`.
 * - otherwise `'pty_guarded'`.
 * Undefined when no session is known.
 */
export function sessionChatMode(
  session: Pick<HarnessSession, 'acceptsTypedChat' | 'structuredChat'> | undefined,
): SessionChatMode | undefined {
  if (session === undefined) return undefined;
  if (session.structuredChat !== undefined) return 'structured';
  if (session.acceptsTypedChat === false) return 'read_only';
  return 'pty_guarded';
}

export interface SessionList {
  /** The sessions this daemon hosts, named by harness. */
  readonly own: DiscoverableSession[];
  /** Claude transcripts on disk that no session here manages; empty unless asked for. */
  readonly external: DiscoverableSession[];
}

export interface SessionListBroadcastDeps extends Omit<SessionListDeps, 'sessionRegistry'> {
  readonly sessionRegistry: SessionListDeps['sessionRegistry'] &
    Pick<SessionRegistry, 'getSession'>;
  readonly currentPort: () => number;
  readonly getLivePorts: () => readonly number[];
  readonly machine?: () => MachineDescriptor | undefined;
  readonly broadcast: (message: ProtocolMessage) => void;
}

/** Broadcast one unsolicited `session_list_response` built from the daemon's current sessions. */
export function broadcastSessionList(deps: SessionListBroadcastDeps): void {
  const { own, external } = buildSessionList(deps, true);
  deps.broadcast(
    createSessionListResponse(
      [...own, ...external],
      generateId(),
      deps.getLivePorts().filter((port) => port !== deps.currentPort()),
      deps.machine?.(),
    ),
  );
}

/** The same current list sent after an existing workspace read changes (#1285). */
export function broadcastWorkspaceChange(deps: SessionListBroadcastDeps, directory: string): void {
  // A read may finish after its session closed. Do not push unrelated entries for that old read.
  if (
    !deps.sessionRegistry
      .getActiveSessionIds()
      .some((id) => deps.sessionRegistry.getSession(id)?.workingDirectory === directory)
  )
    return;
  broadcastSessionList(deps);
}

export interface CodexBindingPushDeps extends Omit<SessionListBroadcastDeps, 'sessionRegistry'> {
  readonly sessionRegistry: SessionListBroadcastDeps['sessionRegistry'] &
    Pick<SessionRegistry, 'getSessionForConnection'>;
  readonly currentOwnedSession: () => CurrentOwnedSession | null;
  readonly buildHelloAck: (
    connectionId: UUID,
    sessionId: UUID,
    current: CurrentOwnedSession,
    fileDownload?: boolean,
  ) => ProtocolMessage;
  readonly withFileDownloadAvailability?: (
    id: UUID,
    publish: (available: boolean) => void,
  ) => Promise<void>;
  readonly send: (connectionId: UUID, message: ProtocolMessage) => boolean;
}

/**
 * Push a committed Codex thread binding to every connection currently attached to
 * `sessionId` (each with its own capability-scoped `hello_ack`, skipping any connection
 * already refreshed for this exact commit) plus one unsolicited `session_list_response`
 * broadcast so unattached Direct clients and Relay `ChildProxy` peers refresh without
 * manual polling. Failure-isolated: never throws back into the store or `ThreadTracker`.
 */
export function pushCodexBindingCommit(
  deps: CodexBindingPushDeps,
  sessionId: UUID,
  expectedThreadId: string,
  committed: StoredSession | null,
  skipHelloFor?: ReadonlySet<UUID>,
): void {
  if (
    expectedThreadId.length === 0 ||
    committed === null ||
    committed.remiSessionId !== sessionId ||
    committed.harness !== 'codex' ||
    committed.harnessSessionId !== expectedThreadId
  ) {
    return;
  }
  const session = deps.sessionRegistry.getSession(sessionId);
  if (!session) return;

  let current: CurrentOwnedSession | null;
  try {
    current = deps.currentOwnedSession();
  } catch (err) {
    logError(
      `[CodexBinding] Failed to read current owned session for ${sessionId.slice(0, 8)}: ${errorToString(err)}`,
    );
    return;
  }
  if (
    !current ||
    current.sessionId !== sessionId ||
    current.identity.harness !== 'codex' ||
    current.identity.harnessSessionId !== expectedThreadId
  ) {
    return;
  }

  const harness = current.identity.harness;
  for (const connId of [...session.attachedConnections]) {
    if (skipHelloFor?.has(connId)) continue;
    const report = (err: unknown) =>
      logError(
        `[CodexBinding] Failed to push hello_ack to connection ${connId.slice(0, 8)} for session ${sessionId.slice(0, 8)}: ${errorToString(err)}`,
      );
    try {
      if (deps.sessionRegistry.getSessionForConnection(connId) !== session) continue;
      const publish = (fileDownload?: boolean) => {
        const latest = deps.currentOwnedSession();
        if (
          skipHelloFor?.has(connId) ||
          deps.sessionRegistry.getSessionForConnection(connId) !== session ||
          latest?.sessionId !== sessionId ||
          latest.identity.harness !== harness ||
          latest.identity.harnessSessionId !== expectedThreadId
        )
          return;
        deps.send(connId, deps.buildHelloAck(connId, sessionId, latest, fileDownload));
      };
      if (deps.withFileDownloadAvailability)
        void deps.withFileDownloadAvailability(connId, publish).catch(report);
      else publish();
    } catch (err) {
      report(err);
    }
  }

  try {
    if (deps.sessionRegistry.getSession(sessionId) !== session) return;
    broadcastSessionList(deps);
  } catch (err) {
    logError(
      `[CodexBinding] Failed to broadcast session list for ${sessionId.slice(0, 8)}: ${errorToString(err)}`,
    );
  }
}

/** The daemon's list: its own sessions, and the external transcripts when `includeExternal`. */
export function buildSessionList(deps: SessionListDeps, includeExternal: boolean): SessionList {
  const { sessionRegistry, bindingStore, transcriptDiscovery, harness } = deps;
  const profiles = deps.profiles();
  const sidecar = deps.sidecar();
  // Decorate daemon-sourced sessions with their harness identity (#1179) and,
  // for a Claude session, its pre-assigned binding (#429): `harness` always,
  // `harnessSessionId` once known (for Claude it equals `claudeSessionId`).
  // transcriptPath comes from the harness, the same derivation every other
  // transcript-path site uses, so the client can show "you are talking to
  // port X / claude <short-uuid>" without round-tripping.
  // A failed lookup on any one entry must not nuke the entire list: a request
  // would hang waiting for a reply, and a broadcast would send nothing, losing
  // the sibling ports with it. Fall back to the undecorated entry on per-entry
  // failure; the cost on a broadcast is that a Codex entry reads as Claude
  // until the store answers again, which the log line records.
  const own = sessionRegistry.listSessions().flatMap((s) => {
    let record: StoredSession | null = null;
    try {
      record = deps.profileOfSession(s.sessionId as UUID);
    } catch {
      logPolicyDrop('session list', s.sessionId);
      return [];
    }
    const owner = sessionProfileOwner(
      record ?? { transcriptProfile: undefined },
      sidecar,
      profiles,
    );
    if (owner.owner === 'hidden') return [];
    const ref = sessionProfileRef(owner, record?.profileSnapshot, profiles);
    const chat = deps.acceptsTypedChat?.(s.sessionId as UUID);
    const mode = deps.chatMode?.(s.sessionId as UUID);
    const composer = deps.composer?.(s.sessionId as UUID);
    const board = deps.subagentBoard?.(s.sessionId as UUID);
    const decorated: DiscoverableSession = {
      ...s,
      ...(ref && { profile: ref }),
      ...(chat !== undefined && { acceptsTypedChat: chat }),
      ...(mode !== undefined && { chatMode: mode }),
      ...(composer !== undefined && { composer }),
      ...(board?.parentSessionId !== undefined && { parentSessionId: board.parentSessionId }),
      ...(board?.humanActive !== undefined && { humanActive: board.humanActive }),
    };
    try {
      // Null: no record, or a harness this build does not know. Neither is guessed at.
      const identity = bindingStore.getIdentity(s.sessionId as UUID);
      if (!identity) return [decorated];
      const { harness: harnessName, harnessSessionId } = identity;
      const named = {
        ...decorated,
        harness: harnessName,
        ...(harnessSessionId !== null && { harnessSessionId }),
      };
      if (harnessName !== 'claude' || harnessSessionId === null) return [named];
      const wait = s.canAttach
        ? deps.limitWait?.(s.sessionId as UUID, ref?.id ?? 'default', harnessSessionId)
        : undefined;
      if (wait) Object.assign(named, { limitWait: wait });
      const transcriptPath = harness.transcriptPath(s.projectPath, harnessSessionId);
      // No file to name (a harness without a transcript): decorate the id only.
      if (transcriptPath === null) return [{ ...named, claudeSessionId: harnessSessionId }];
      return [{ ...named, claudeSessionId: harnessSessionId, transcriptPath }];
    } catch (err) {
      logError(
        `[SessionList] Failed to decorate session ${s.sessionId.slice(0, 8)}; serving raw entry: ${errorToString(err)}`,
      );
      return [decorated];
    }
  });
  const stripPath = (session: DiscoverableSession): DiscoverableSession => {
    const { transcriptPath: _path, ...rest } = session;
    return rest;
  };
  const visibleOwn = deps.withholdTranscriptPaths ? own.map(stripPath) : own;
  if (!includeExternal) return { own: visibleOwn, external: [] };

  const managedIds = new Set<string>(sessionRegistry.getActiveSessionIds());
  // Also exclude by Claude session ID (JSONL filename UUID is a different namespace from remi IDs).
  // Per-entry try/catch (as above): a disk hiccup on one lookup must not throw out of the list and
  // hang a request; degrade to a possibly-incomplete exclude set.
  for (const remiId of [...managedIds]) {
    try {
      const binding = bindingStore.get(remiId as UUID);
      if (binding?.claudeSessionId) managedIds.add(binding.claudeSessionId);
    } catch (err) {
      logError(
        `[SessionList] binding lookup failed for ${remiId.slice(0, 8)}; external exclusion may be incomplete: ${errorToString(err)}`,
      );
    }
  }
  const external = transcriptDiscovery.discoverSessions(managedIds).flatMap((entry) => {
    const id = transcriptDiscovery.profileOfTranscript?.(entry.sessionId);
    const owner = sessionProfileOwner({ transcriptProfile: id }, sidecar, profiles);
    if (owner.owner === 'hidden') return [];
    const configured =
      owner.owner === 'profile' && 'entries' in profiles ? profiles.entries[owner.id] : undefined;
    const profile = sessionProfileRef(
      owner,
      configured ? { revision: configured.revision } : undefined,
      profiles,
    );
    return [
      {
        ...entry,
        ...(profile && { profile }),
      },
    ];
  });
  return {
    own: visibleOwn,
    external: deps.withholdTranscriptPaths ? external.map(stripPath) : external,
  };
}

/**
 * The live ports a device may be told about (design item 7): every live session's port, minus
 * those whose record resolves to a hidden owner. A record lookup that throws drops the port
 * (fail closed). While at least one profile is configured, or the configuration is in error, a
 * live entry with no record yet is dropped too: a child registers live before it writes its
 * record, so its owner is not known yet (PR 1828 round 1, L3). With no `[profiles]` table such an
 * entry is listed, as before. Reads the policy once for the whole census.
 */
export function visibleLivePorts(deps: {
  readonly listLive: () => readonly { readonly sessionId: string; readonly wsPort: number }[];
  readonly profileOfSession: (id: UUID) => StoredSession | null;
  readonly profiles: () => Profiles;
  readonly sidecar: () => ProfileSidecar;
}): number[] {
  const profiles = deps.profiles();
  const sidecar = deps.sidecar();
  const ownerUnknownHides = profilesInUse(profiles);
  return [
    ...new Set(
      deps
        .listLive()
        .filter((entry) => {
          try {
            const record = deps.profileOfSession(entry.sessionId as UUID);
            if (record === null) return !ownerUnknownHides;
            return sessionProfileOwner(record, sidecar, profiles).owner !== 'hidden';
          } catch {
            logPolicyDrop('live ports', entry.sessionId);
            return false;
          }
        })
        .map((entry) => entry.wsPort),
    ),
  ];
}
