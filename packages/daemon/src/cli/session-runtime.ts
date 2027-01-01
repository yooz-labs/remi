import {
  type ProtocolMessage,
  type SessionChatMode,
  type SessionControls,
  type UUID,
  createQuestionSnapshot,
  errorToString,
} from '@remi/shared';
import type { ProfileLimitWait } from '@remi/shared';
import type { MachineDescriptor } from '@remi/shared';
import type { ResolvedBy } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import { WebSocketAdapter } from '../adapters/websocket-adapter.ts';
import { SubagentViewRegistry } from '../api/subagent-view-registry.ts';
import type { RemiConfig } from '../config/config.ts';
import type { HarnessRegistry } from '../harness/registry.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { Harness } from '../harness/types.ts';
import type { DelegatedSession } from '../mcp/delegated-session.ts';
import type { ChatMediaService } from '../media/service.ts';
import type { NotificationDispatcher } from '../notifications/notification-dispatcher.ts';
import type { SecurePushRuntime } from '../notifications/secure-push-contexts.ts';
import { AwakeWiring } from '../power/awake-wiring.ts';
import { currentProfiles, currentProfilesStrict } from '../profiles/current-profiles.ts';
import type { Profile } from '../profiles/profile-config.ts';
import { RemotePolicyScope } from '../profiles/session-owner.ts';
import type { ProfileSidecar } from '../profiles/session-owner.ts';
import { profileTranscriptPrimary, visibleProfileRoots } from '../profiles/visibility.ts';
import { PTYManager } from '../pty/index.ts';
import {
  PendingQuestionCreatedAtTracker,
  SessionBindingStore,
  SessionRegistry,
  SessionStore,
  TranscriptIndex,
} from '../session/index.ts';
import { traceQuestionEvent } from '../session/question-trace.ts';
import type { AwakeHoldObservation } from '../session/session-registry-file.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { StoredSession } from '../session/session-store.ts';
import type { TerminalCaptureHost } from '../terminal/capture-host.ts';
import type { TerminalViewService } from '../terminal/view-service.ts';
import { TranscriptDiscovery, type TranscriptWatcher } from '../transcript/index.ts';
import type { TranscriptDiscovery as TranscriptDiscoveryType } from '../transcript/transcript-discovery.ts';
import type { TranscriptWatcher as TranscriptWatcherType } from '../transcript/transcript-watcher.ts';
import type { BrowserLinkService } from '../tunnel/browser-link-service.ts';
import type { BrowserLinkSessionHost } from '../tunnel/browser-link-session-host.ts';
import type { FileDownloadSessionHost } from '../tunnel/file-download-session-host.ts';
import type { ImageStagingService } from '../tunnel/image-staging-service.ts';
import { WorkspaceCache } from '../workspace/describe.ts';
import type { ParsedArgs } from './arg-parser.ts';
import type { CurrentOwnedSession } from './current-session.ts';
import type { SessionComposerService } from './handlers/composer-events.ts';
import { createConnectionHello } from './handlers/connection-events.ts';
import {
  broadcastSessionList,
  broadcastWorkspaceChange,
  publishSessionControls,
  pushHarnessBindingCommit,
  sessionChatMode,
  sessionHasChatWriter,
} from './handlers/session-list-entries.ts';
import type { SubagentBoardFields } from './handlers/session-list-entries.ts';
import { log, logError } from './logger.ts';
import { causeOfSessionClose } from './question-resolution.ts';
import type { QuestionResolver } from './question-resolution.ts';
import { disposeAndDismiss } from './session-close.ts';
import type { StatusWriter } from './status-writer.ts';

interface CreateSessionCoreDeps {
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly profileMetadata: Pick<StoredSession, 'profile' | 'profileSnapshot'> | undefined;
  readonly remiConfig: RemiConfig;
  readonly remoteProfileSidecar: () => ProfileSidecar;
  readonly selectedProfile: Profile | undefined;
  readonly serveMode: boolean;
}

export function createSessionCore(deps: CreateSessionCoreDeps) {
  const {
    liveSessionsRegistry,
    profileMetadata,
    remiConfig,
    remoteProfileSidecar,
    selectedProfile,
    serveMode,
  } = deps;

  // ---------------------------------------------------------------------------
  // Core components
  // ---------------------------------------------------------------------------
  const _ptyManager = new PTYManager();
  // One strict configuration read and one sidecar snapshot per remote-policy request (#1749 F2):
  // every policy reader below reads through this scope, and sharedEvents runs each such request in it.
  const remotePolicy = new RemotePolicyScope(currentProfilesStrict, remoteProfileSidecar);
  // Session daemons scan their selected profile; the hub refreshes all profile roots.
  const transcriptDiscovery = new TranscriptDiscovery({
    ...(selectedProfile?.claude &&
      profileTranscriptPrimary(selectedProfile.claude.dir, profileMetadata?.profile)),
    ...(serveMode && {
      profileRoots: () => {
        // Roots from the last good configuration (P2A), filtered by the request's strict policy.
        return visibleProfileRoots(currentProfiles(), remotePolicy.profiles());
      },
    }),
  });
  const transcriptWatchers: Map<UUID, TranscriptWatcher> = new Map();
  const transcriptFallbackTimers: Map<UUID, ReturnType<typeof setInterval>> = new Map();
  // Per-session harness sessions, keyed by sessionId (#1164): the answer, chat
  // and Stop handlers reach the RIGHT session's decisions (gate handle and
  // screen reads, #573, #920) through it, `remi unstick` force-releases each
  // one, and session close disposes it (which tears down the Claude
  // TranscriptBinder's rotation dir-poll that the shared transcriptWatchers and
  // transcriptFallbackTimers cleanup below cannot reach, #453). It replaced the
  // `sessionGateHandles`, `sessionTrackers` and `binderClosers` maps, which the
  // launch filled in separately; every session has an entry, a session with no
  // hook server just has nothing held. Each entry is the launch normalized once (A3a): its
  // `runtime` is the same instance the session registry holds, and its `terminal` the same PTY.
  const harnessSessions: Map<UUID, RegisteredHarnessSession> = new Map();
  /** The session list's and hello_ack's `acceptsTypedChat` (#1881 P2): the static chat writer. */
  function sessionAcceptsChat(sessionId: UUID): boolean | undefined {
    return sessionHasChatWriter(harnessSessions.get(sessionId));
  }
  /** The session list's and hello_ack's explicit `chatMode` alongside `acceptsTypedChat`. */
  function sessionChatModeFor(sessionId: UUID): SessionChatMode | undefined {
    return sessionChatMode(harnessSessions.get(sessionId));
  }

  // Keep-awake (#1773): the glue, the creation condition and the registry hooks
  // live in power/awake-wiring.ts, which the wiring tests import.
  const awakeWiring = new AwakeWiring({
    serveMode,
    config: remiConfig.awake,
    log: (message) => log(message),
    // #1805 MH4: each session's level 1 observation, for the hub's `hub_status.keepAwake`.
    publish: (sessionId, state) => liveSessionsRegistry.setAwakeHold(sessionId, state),
  });
  /** The level 1 observation a live-sessions entry is registered with (#1805 MH4). */
  function awakeHoldEntry(sessionId: UUID): { awakeHold?: AwakeHoldObservation } {
    const state = awakeWiring.observation(sessionId);
    return state ? { awakeHold: { state, observedAt: new Date().toISOString() } } : {};
  }
  return {
    harnessSessions,
    transcriptDiscovery,
    remotePolicy,
    sessionAcceptsChat,
    sessionChatModeFor,
    awakeWiring,
    transcriptWatchers,
    transcriptFallbackTimers,
    awakeHoldEntry,
  };
}

interface CreateSessionRegistriesDeps {
  readonly authEnabled: boolean;
  readonly awakeWiring: AwakeWiring;
  readonly capabilitiesForConnection: (
    id: string,
    options?: { terminalView?: boolean; fileDownload?: boolean } | undefined,
  ) => readonly string[];
  readonly cliOrphanTimeout: number | undefined;
  readonly closeSecurePushRuntime: (
    sessionId: string,
    expected?: SecurePushRuntime | undefined,
  ) => Promise<void>;
  readonly currentOwnedSession: () => CurrentOwnedSession | null;
  readonly currentProfileLimitWait: (
    id: string,
    profile: string,
    binding: string,
  ) => ProfileLimitWait | undefined;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly disposeUsageRefresh: (sessionId: string) => void;
  readonly harness: Harness;
  readonly harnessRegistry: HarnessRegistry;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly onQuestionResolved: (
    sessionId: string,
    questionId: string,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy | undefined,
  ) => void;
  readonly parsedArgs: ParsedArgs;
  readonly questionResolver: QuestionResolver;
  readonly registry: AdapterRegistry;
  readonly relayWanted: boolean;
  readonly REMI_VERSION: string;
  readonly remiConfig: RemiConfig;
  readonly remotePolicy: RemotePolicyScope;
  readonly retireSecurePushRuntime: (sessionId: string) => void;
  readonly scheduleTerminalReadiness: (sessionId: string) => void;
  readonly selectedProfile: Profile | undefined;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionNotifiers: Map<string, NotificationDispatcher>;
  readonly statusWriter: StatusWriter;
  readonly subagentBoardFor: (sessionId: string) => SubagentBoardFields | undefined;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewEnabled: boolean;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly transcriptDiscovery: TranscriptDiscoveryType;
  readonly transcriptWatchers: Map<string, TranscriptWatcherType>;
  readonly visibleLivePorts: () => number[];
  readonly endpoints: {
    readonly browserLinkService: BrowserLinkService | undefined;
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly chatMediaService: ChatMediaService | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHost | undefined;
    readonly composerService: SessionComposerService | undefined;
    readonly imageStagingService: ImageStagingService | undefined;
  };
  readonly delegation: { readonly delegatedSession: DelegatedSession | null };
  readonly network: { readonly PORT: number };
}

export function createSessionRegistries(deps: CreateSessionRegistriesDeps) {
  const {
    authEnabled,
    awakeWiring,
    capabilitiesForConnection,
    cliOrphanTimeout,
    closeSecurePushRuntime,
    daemonTls,
    harnessSessions,
    liveSessionsRegistry,
    machineDescriptor,
    parsedArgs,
    relayWanted,
    REMI_VERSION,
    remiConfig,
    remotePolicy,
    retireSecurePushRuntime,
    selectedProfile,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionNotifiers,
    statusWriter,
    terminalCaptureHost,
    terminalViewEnabled,
    terminalViewService,
    transcriptDiscovery,
    transcriptWatchers,
  } = deps;

  const sessionStore = new SessionStore();
  // Tracks the subagent chats the primary session spawns, so the client can
  // switch the displayed view to a subagent (epic #499 phase 3). Shared by the
  // hook bridge (writes) and the transcript handler (resolves agentId -> path).
  const subagentViews = new SubagentViewRegistry();
  // Single binding accessor for the whole daemon (#460 phase 2): the one typed,
  // disk-backed surface for remiUUID<->claudeSessionId. Every binding read/write +
  // both resume resolvers route through it. No cache — see session-binding-store.ts.
  // Durable, long-TTL remiUUID -> {claudeSessionId, projectPath} index (#577). Not
  // subject to sessions.json's 100-entry cap or 7-day purge, so a transcript_load
  // for an older session still resolves after the liveness store has dropped it.
  // The binding store mirrors every preAssign/update write into it.
  const transcriptIndex = new TranscriptIndex();

  const bindingObserversWanted = (daemonTls || relayWanted) && authEnabled && !serveMode;
  /**
   * Connections already refreshed via `publishSessionReadiness` during the currently flushing
   * harness binding commit, so every attached peer receives at most one scoped `hello_ack` per
   * commit whether or not TLS/Relay readiness hosts (`fileDownloadSessionHost`, `terminalView`)
   * are enabled.
   */
  const pendingHarnessBindingPush = new Map<
    UUID,
    { readonly conversationId: string; readonly harness: string; readonly sent: Set<UUID> }
  >();
  const sessionListBroadcastDeps = () => ({
    sessionRegistry,
    bindingStore,
    transcriptDiscovery,
    harness: deps.harness,
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    profileOfSession: (sid: UUID) => sessionStore.findByRemiSessionId(sid),
    limitWait: deps.currentProfileLimitWait,
    acceptsTypedChat: sessionAcceptsChat,
    chatMode: sessionChatModeFor,
    composer: (id: UUID) => deps.endpoints.composerService?.supportOf(id),
    subagentBoard: deps.subagentBoardFor,
    withholdTranscriptPaths: selectedProfile !== undefined,
    currentPort: () => deps.network.PORT,
    getLivePorts: deps.visibleLivePorts,
    machine: machineDescriptor,
    broadcast: (message: ProtocolMessage) => deps.registry.broadcast(message),
  });
  function publishSessionList(): void {
    try {
      remotePolicy.run(() => broadcastSessionList(sessionListBroadcastDeps()));
    } catch (error) {
      logError(`[SessionList] Could not broadcast: ${errorToString(error)}`);
    }
  }
  const pendingControlsCapabilityRefresh = new Set<UUID>();
  function publishControlsCapability(id: UUID): void {
    if (serveMode || pendingControlsCapabilityRefresh.has(id)) return;
    pendingControlsCapabilityRefresh.add(id);
    queueMicrotask(() => {
      pendingControlsCapabilityRefresh.delete(id);
      try {
        remotePolicy.run(() => {
          const current = deps.currentOwnedSession();
          const session = sessionRegistry.getSession(id);
          if (!session || current?.sessionId !== id) return;
          for (const connectionId of [...session.attachedConnections]) {
            const action = deps.endpoints.composerService?.captureSessionAction(connectionId, id);
            if (!action) continue;
            action.commit(() =>
              deps.sendToConnection(
                connectionId,
                createConnectionHello(
                  {
                    machine: machineDescriptor,
                    capabilitiesForConnection,
                    harnesses: () => deps.harnessRegistry.available(),
                    remiVersion: REMI_VERSION,
                    acceptsTypedChat: sessionAcceptsChat,
                    chatMode: sessionChatModeFor,
                    controls: (sid) => sessionRegistry.getSession(sid)?.controls,
                    contextUsage: (sid) => sessionRegistry.getSession(sid)?.contextUsage,
                    composerModelSelection: (connId, sid) =>
                      deps.endpoints.composerService?.modelSelectionFor(connId, sid),
                    composer: (connId, sid) =>
                      deps.endpoints.composerService?.supportFor(connId, sid),
                    terminalUnavailable: (sid) =>
                      deps.terminalViewService.current?.whyUnavailable(sid),
                    subagentBoard: deps.subagentBoardFor,
                  },
                  connectionId,
                  id,
                  {
                    attachState: 'attached',
                    binding: {
                      identity: current.identity,
                      transcriptPath: current.transcriptPath,
                    },
                    ...(current.profile && { profile: current.profile }),
                  },
                ),
              ),
            );
          }
          broadcastSessionList(sessionListBroadcastDeps());
        });
      } catch (error) {
        logError(`[SessionControls] Could not refresh capability: ${errorToString(error)}`);
      }
    });
  }
  function publishReportedSessionControls(id: UUID, controls: SessionControls | undefined): void {
    try {
      const adapter = deps.registry.getAdapter('websocket');
      remotePolicy.run(() =>
        publishSessionControls(
          sessionListBroadcastDeps(),
          id,
          controls,
          adapter instanceof WebSocketAdapter ? adapter : undefined,
        ),
      );
    } catch (error) {
      logError(`[SessionControls] Could not publish reported controls: ${errorToString(error)}`);
    }
  }
  function publishContextUsage(
    id: UUID,
    usage: import('@remi/shared').ContextUsage | undefined,
  ): void {
    const session = sessionRegistry.getSession(id);
    if (!session || (session.contextUsage === undefined && usage === undefined)) return;
    session.contextUsage = usage;
    try {
      const adapter = deps.registry.getAdapter('websocket');
      if (adapter instanceof WebSocketAdapter) {
        remotePolicy.run(() =>
          broadcastSessionList({
            ...sessionListBroadcastDeps(),
            broadcast: (message) => adapter.broadcast(message, 'session_context_usage'),
          }),
        );
      }
    } catch (error) {
      logError(`[ContextUsage] Could not publish observation: ${errorToString(error)}`);
    }
  }
  const bindingStore = new SessionBindingStore(
    sessionStore,
    transcriptIndex,
    // Attach observers on every non-hub session daemon so asynchronous Codex and Antigravity binding
    // propagates live over existing `hello_ack` and `session_list_response` frames; keep
    // TLS/relay/auth hosts behind `bindingObserversWanted`. M1: a delegated daemon also learns
    // of a rotation at the commit itself, not on its next poll.
    !serveMode || parsedArgs.internalDelegation
      ? {
          beforeWrite: (id) => {
            if (!bindingObserversWanted) return;
            deps.endpoints.browserSessionHost?.beforeBindingWrite(id);
            deps.endpoints.fileDownloadSessionHost?.beforeBindingWrite(id);
            terminalViewService.current?.forgetSession(id);
          },
          afterCommit: (id, expected, mirrorVerified) => {
            if (expected && mirrorVerified) {
              queueMicrotask(() => {
                try {
                  remotePolicy.run(() => {
                    const current = deps.currentOwnedSession();
                    const session = sessionRegistry.getSession(id);
                    if (
                      !session ||
                      current?.sessionId !== id ||
                      current.identity.harnessSessionId !== expected
                    )
                      return;
                    for (const connectionId of session.attachedConnections) {
                      const action = deps.endpoints.composerService?.captureSessionAction(
                        connectionId,
                        id,
                      );
                      if (!action) continue;
                      action.commit(() =>
                        deps.sendToConnection(
                          connectionId,
                          createConnectionHello(
                            {
                              machine: machineDescriptor,
                              capabilitiesForConnection,
                              harnesses: () => deps.harnessRegistry.available(),
                              remiVersion: REMI_VERSION,
                              acceptsTypedChat: sessionAcceptsChat,
                              chatMode: sessionChatModeFor,
                              controls: (sid) => sessionRegistry.getSession(sid)?.controls,
                              contextUsage: (sid) => sessionRegistry.getSession(sid)?.contextUsage,
                              composerModelSelection: (connId, sid) =>
                                deps.endpoints.composerService?.modelSelectionFor(connId, sid),
                              composer: (connId, sid) =>
                                deps.endpoints.composerService?.supportFor(connId, sid),
                              terminalUnavailable: (sid) =>
                                deps.terminalViewService.current?.whyUnavailable(sid),
                              subagentBoard: deps.subagentBoardFor,
                            },
                            connectionId,
                            id,
                            {
                              attachState: 'attached',
                              binding: {
                                identity: current.identity,
                                transcriptPath: current.transcriptPath,
                              },
                              ...(current.profile && { profile: current.profile }),
                            },
                          ),
                        ),
                      );
                    }
                  });
                } catch (error) {
                  logError(
                    `[SessionActions] Could not refresh attachment: ${errorToString(error)}`,
                  );
                }
              });
            }
            deps.delegation.delegatedSession?.noteIncarnation();
            if (!bindingObserversWanted) return;
            deps.endpoints.browserSessionHost?.afterBindingCommit(id, expected, mirrorVerified);
            deps.endpoints.fileDownloadSessionHost?.afterClaudeCommit(id, expected, mirrorVerified);
            if (terminalViewEnabled && expected && mirrorVerified)
              deps.scheduleTerminalReadiness(id);
          },
          afterHarnessIdentityCommit: (id, committedHarness, expected, committed) => {
            deps.delegation.delegatedSession?.noteIncarnation();
            // Track per-commit readiness deliveries BEFORE queuing any readiness microtasks
            // so `publishSessionReadiness` (file_download / terminal_view) runs first and
            // records which attached connections it already refreshed with the new binding.
            const bindingPush =
              !serveMode &&
              (committedHarness === 'codex' || committedHarness === 'agy') &&
              expected !== null
                ? { conversationId: expected, harness: committedHarness, sent: new Set<UUID>() }
                : null;
            if (bindingPush) pendingHarnessBindingPush.set(id, bindingPush);
            if (bindingObserversWanted) {
              deps.endpoints.fileDownloadSessionHost?.afterHarnessIdentityCommit(
                id,
                committedHarness,
                expected,
                committed,
              );
              if (terminalViewEnabled && expected && committed) deps.scheduleTerminalReadiness(id);
            }
            if (bindingPush && expected !== null) {
              // Defer one microtask (queued after any readiness microtasks above) so
              // `codex-session.ts` / `ThreadTracker.commit` update `trackedId`/`chatEpoch`
              // and any readiness refresh deduplicates into `bindingPush.sent`.
              queueMicrotask(() => {
                try {
                  remotePolicy.run(() =>
                    pushHarnessBindingCommit(
                      {
                        ...sessionListBroadcastDeps(),
                        currentOwnedSession: deps.currentOwnedSession,
                        buildHelloAck: (connId, sid, current) =>
                          createConnectionHello(
                            {
                              machine: machineDescriptor,
                              capabilitiesForConnection,
                              harnesses: () => deps.harnessRegistry.available(),
                              remiVersion: REMI_VERSION,
                              acceptsTypedChat: sessionAcceptsChat,
                              chatMode: sessionChatModeFor,
                              contextUsage: (sid) => sessionRegistry.getSession(sid)?.contextUsage,
                              controls: (sid) => sessionRegistry.getSession(sid)?.controls,
                              composer: (connId, sid) =>
                                deps.endpoints.composerService?.supportFor(connId, sid),
                              composerModelSelection: (connId, sid) =>
                                deps.endpoints.composerService?.modelSelectionFor(connId, sid),
                              terminalUnavailable: (sid) =>
                                deps.terminalViewService.current?.whyUnavailable(sid),
                              subagentBoard: deps.subagentBoardFor,
                            },
                            connId,
                            sid,
                            {
                              attachState: 'attached',
                              binding: {
                                identity: current.identity,
                                transcriptPath: current.transcriptPath,
                              },
                              ...(current.profile && { profile: current.profile }),
                            },
                          ),
                        send: deps.sendToConnection,
                      },
                      id,
                      expected,
                      committed,
                      bindingPush.sent,
                    ),
                  );
                } catch (err) {
                  logError(
                    `[HarnessBinding] Binding push failed for ${id.slice(0, 8)}: ${errorToString(err)}`,
                  );
                } finally {
                  if (pendingHarnessBindingPush.get(id) === bindingPush) {
                    pendingHarnessBindingPush.delete(id);
                  }
                }
              });
            }
          },
        }
      : undefined,
  );

  const orphanTimeoutMs =
    cliOrphanTimeout !== undefined
      ? cliOrphanTimeout * 1000
      : remiConfig.daemon.orphan_timeout * 1000;
  // Forward reference to the session handlers' deferred-Stop resolver (#641). The
  // registry below is constructed before `sessionHandlers` exists, so onSessionClosed
  // reaches the resolver through this holder, assigned once the handlers are wired.
  let resolveStopOnClose: ((sessionId: UUID) => void) | null = null;
  // The cards resolved while a session's close is being handled (#1223), so the
  // close's own dismissal of the cards it held skips those already dismissed.
  let closingResolved: Set<UUID> | null = null;
  // Mirrors the session's pending questions into the live-sessions registry
  // file (#786/#787), keyed by question id so `createdAt` stays stable across
  // the repeated onQuestionsChanged calls a single question's lifecycle fires.
  const pendingQuestionCreatedAt = new PendingQuestionCreatedAtTracker();
  // The workspace each listed session runs in (#1236 phase B), read from git without making the list wait.
  const workspaceCache = new WorkspaceCache({
    log: (line) => log(`[Workspace] ${line}`),
    onChange: (directory) =>
      remotePolicy.run(() => broadcastWorkspaceChange(sessionListBroadcastDeps(), directory)),
  });

  const sessionRegistry = new SessionRegistry(
    {
      orphanTimeoutMs,
      maxReplayHistory: 1000,
      // Every harness may carry personal command or question text (#1200).
      redactQuestionLogs: true,
      workspaceOf: (directory) => workspaceCache.get(directory),
    },
    awakeWiring.registryEvents({
      onSessionCreated: (sessionId) => {
        log(`Session created: ${sessionId}`);
      },
      onSessionClosed: (sessionId, reason, pendingQuestionIds) => {
        retireSecurePushRuntime(sessionId);
        deps.endpoints.browserSessionHost?.retireSession(sessionId, reason !== 'pty_exit');
        deps.endpoints.fileDownloadSessionHost?.retireSession(sessionId);
        terminalViewService.current?.forgetSession(sessionId);
        deps.endpoints.chatMediaService?.forgetSession(sessionId);
        terminalCaptureHost.retireSession(sessionId);
        void deps.endpoints.fileDownloadSessionHost?.closeSession(sessionId);
        void deps.endpoints.imageStagingService?.invalidateSession(sessionId);
        log(`Session closed: ${sessionId} (reason: ${reason})`);
        // Resolve any deferred Stop (#641): ack the requester + notify a
        // third-party client now that the session has actually ended.
        resolveStopOnClose?.(sessionId);
        // Tear down the drive-mode binder (rotation dir-poll + fallback timer) at
        // session close, not just at process cleanup — else the poll interval leaks
        // for the rest of the daemon's life across resumes (#463 phase 3 review).
        // The session's dispose() also drops its #914 admits filter, so a closed
        // session's binder can never keep admitting turns on its behalf.
        const resolvedAtClose = new Set<UUID>();
        closingResolved = resolvedAtClose;
        try {
          // #1223: the cards the session still held are dismissed on every
          // client and lock screen, after the harness's own teardown (see
          // `cli/session-close.ts`). Before `sessionNotifiers.delete` below:
          // the dismissal needs the session's dispatcher.
          disposeAndDismiss({
            dispose: () => harnessSessions.get(sessionId)?.dispose(),
            pendingQuestionIds,
            alreadyResolved: resolvedAtClose,
            dismiss: (questionId) =>
              deps.onQuestionResolved(
                sessionId,
                questionId,
                'cancelled',
                causeOfSessionClose(reason),
              ),
            onDisposeError: (error) =>
              logError(`[Session ${sessionId}] dispose failed at close: ${errorToString(error)}`),
          });
        } finally {
          closingResolved = null;
          // The disposal and the loop above cancelled the session's held prompts and dismissed
          // their cards through the runtime retired above; finish it once those dismissals are out
          // (#1200, B3). In the finally, so a disposal that throws still dismisses what it pushed.
          void closeSecurePushRuntime(sessionId);
        }
        // Drop the session with its gate handle (#573; its open escalations were
        // already resolved by the gate's cancelStale on teardown) and its
        // QuestionPresenceTracker (#920): a stale entry would make
        // `isPromptCurrent` resolve against a dead session's last-observed PTY
        // state instead of falling back to "no tracker".
        deps.disposeUsageRefresh(sessionId);
        harnessSessions.delete(sessionId);
        // Drop the per-session APNS dispatcher (#585, P7).
        sessionNotifiers.delete(sessionId);
        const watcher = transcriptWatchers.get(sessionId);
        if (watcher) {
          watcher.stop();
          transcriptWatchers.delete(sessionId);
        }
      },
      onSessionOrphaned: (sessionId) => {
        const session = sessionRegistry.getSession(sessionId);
        if (session?.locallyOwned) {
          log(`Session detached: ${sessionId} (locally owned, no timeout)`);
        } else if (session?.explicitlyDetached) {
          log(`Session explicitly detached: ${sessionId} (no timeout, re-attachable)`);
        } else if (session?.persistent) {
          log(`Session detached: ${sessionId} (persistent, no timeout, re-attachable)`);
        } else {
          log(
            `Session orphaned: ${sessionId} (will timeout in ${Math.round(orphanTimeoutMs / 1000)}s)`,
          );
        }
      },
      onSessionResumed: (sessionId, connectionId) => {
        log(`Session resumed: ${sessionId} by connection ${connectionId}`);
      },
      // #1038: `attached`/`queuedCount` are PULLED from this registry at flush
      // time, and nothing on an attach path calls updateRemiStatus -- so
      // without this a connected phone read as "no clients" on the reserved-row
      // bar, in status-<PORT>.json, in the attach client and in the app, until
      // some unrelated status change happened to flush. Emitted from the two
      // lines that mutate the set, so it covers every attach path by
      // construction; `refresh()` schedules only on a real change.
      onAttachStateChanged: (id) => {
        deps.endpoints.fileDownloadSessionHost?.attachmentsChanged(id);
        deps.endpoints.browserLinkService?.maintainSession(id);
        statusWriter.refresh();
        void deps.endpoints.imageStagingService?.maintain();
      },
      onQuestionsChanged: (sessionId, questions) => {
        // #1235: a card that is live again can be resolved again.
        deps.questionResolver.noteLive(questions.map((q) => q.id));
        // Best-effort: a registry-file hiccup here must never take down the
        // question pipeline itself (the live WS `question`/`question_resolved`
        // broadcasts already happened before this fires).
        try {
          liveSessionsRegistry.setPendingQuestions(
            sessionId,
            pendingQuestionCreatedAt.sync(questions),
          );
        } catch (err) {
          logError(`[live-sessions] setPendingQuestions failed: ${errorToString(err)}`);
        }
        // #798: broadcast the authoritative live-question-id set to every
        // connected client (same fan-out as question_resolved/remi_status).
        // Backstops the client-side replay gate -- a client that reconnects
        // into a quiet session gets no new question/resolve event to re-sync
        // it, so this snapshot is what actually clears a phantom card there.
        try {
          deps.registry.broadcast(
            createQuestionSnapshot(
              sessionId,
              questions.map((q) => q.id),
            ),
          );
        } catch (err) {
          logError(`[QuestionSnapshot] broadcast failed for ${sessionId}: ${errorToString(err)}`);
        }
        // #808: this is the ONLY signal that drives client-side reconciliation
        // (pruneQuestionsNotLive) today, and it fires ONLY on a change -- never
        // proactively on attach/reconnect (see connection-events.ts /
        // resume-session-events.ts, which only resend the still-live set).
        // Recording every broadcast lets the on-device capture correlate "the
        // daemon told every client the live set was X" against "the client
        // still shows a card not in X".
        traceQuestionEvent({
          action: 'snapshot_broadcast',
          sessionId,
          signal: 'onQuestionsChanged',
          callSite: 'cli.ts:onQuestionsChanged',
          detail: { liveQuestionIds: questions.map((q) => q.id) },
        });
      },
    }),
  );
  return {
    sessionRegistry,
    bindingStore,
    sessionStore,
    get closingResolved() {
      return closingResolved;
    },
    set closingResolved(value: Set<string> | null) {
      closingResolved = value;
    },
    subagentViews,
    get resolveStopOnClose() {
      return resolveStopOnClose;
    },
    set resolveStopOnClose(value: ((sessionId: string) => void) | null) {
      resolveStopOnClose = value;
    },
    transcriptIndex,
    pendingHarnessBindingPush,
    publishSessionControls: publishReportedSessionControls,
    publishControlsCapability,
    publishContextUsage,
    publishSessionList,
  };
}
