import { HANDOFF_BRIEF_CAPABILITY } from '@remi/shared';
import {
  CHAT_ACCEPTANCE_CAPABILITY,
  CHAT_MEDIA_CAPABILITY,
  IMAGE_INSERTION_CAPABILITY,
  IMAGE_STAGING_CAPABILITY,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  type NotificationHostRequest,
  SESSION_COMPACTION_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  STRUCTURED_CHAT_CAPABILITY,
  type SubagentControlAction,
  TERMINAL_INPUT_CAPABILITY,
  type UUID,
  createNotificationHostResponse,
  createSubagentControlResult,
  generateId,
  now,
} from '@remi/shared';
import type { HarnessId } from '@remi/shared';
import type { MachineDescriptor } from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared';
import type { TranscriptContentMessage } from '@remi/shared';
import type { ProfileLimitWait } from '@remi/shared';
import type { ConfigReadRequestMessage } from '@remi/shared';
import type { ConfigWriteRequestMessage } from '@remi/shared';
import type { ChatMediaIngress, FileDownloadIngressResult } from '@remi/shared';
import type { ChatSubmitRequest } from '@remi/shared';
import {
  COMPOSER_CLEAR_CAPABILITY,
  type ComposerClearRequest,
  type ComposerClearResult,
  type ComposerSubmitRequest,
  type ComposerSubmitResult,
} from '@remi/shared';
import type { ImageInsertionIngressResult } from '@remi/shared';
import type { ImageStagingIngressResult } from '@remi/shared';
import type { ImageStagingMessage } from '@remi/shared';
import type { NativeAnswerMessage } from '@remi/shared';
import { BROWSER_LINKS_CAPABILITY } from '@remi/shared/browser-links';
import type { BrowserLinkReceiverRequest } from '@remi/shared/browser-links';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import type { AdapterEvents } from '../adapters/connection-adapter.ts';
import { WebSocketAdapter } from '../adapters/index.ts';
import { IdentityStore } from '../auth/identity-store.ts';
import type { RemiConfig } from '../config/config.ts';
import { CONFIG_PATH } from '../config/index.ts';
import { newRevisionKey } from '../config/settings-writer.ts';
import type { HarnessRegistry } from '../harness/registry.ts';
import { composerClearResult, composerResult } from '../harness/submission-sequence.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { Harness } from '../harness/types.ts';
import type { HookServer } from '../hooks/hook-server.ts';
import type { ChatMediaService } from '../media/service.ts';
import type { DeviceTokenStore } from '../notifications/device-token-store.ts';
import type { LocalPushForwardService } from '../notifications/local-push-forward.ts';
import type { NotificationHostService } from '../notifications/notification-host-service.ts';
import { hasClaudeLimitWait } from '../profiles/claude-limit-wait.ts';
import { currentProfilesStrict } from '../profiles/current-profiles.ts';
import { inProcessResumeRefusal } from '../profiles/in-process-resume.ts';
import type { Profile } from '../profiles/profile-config.ts';
import type { Profiles } from '../profiles/profile-config.ts';
import { createSessionChoices } from '../profiles/session-choices.ts';
import { makeResumeOwner, sessionProfileOwner } from '../profiles/session-owner.ts';
import type { RemotePolicyScope } from '../profiles/session-owner.ts';
import { sessionProfileRef } from '../profiles/session-profile-ref.ts';
import type { UsageRefresh } from '../profiles/usage-refresh.ts';
import type { RefreshCandidate } from '../profiles/usage-refresh.ts';
import type { UsageStore } from '../profiles/usage-store.ts';
import type { PTYSession } from '../pty/pty-session.ts';
import type { NativeAnswerLedger } from '../remote/native-answer-ledger.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import type { SessionStore } from '../session/session-store.ts';
import type { StoredSession } from '../session/session-store.ts';
import { TerminalCaptureHost } from '../terminal/capture-host.ts';
import type { TerminalIngress } from '../terminal/ingress.ts';
import type { TerminalViewService } from '../terminal/view-service.ts';
import type { TranscriptDiscovery } from '../transcript/transcript-discovery.ts';
import type { BrowserLinkService } from '../tunnel/browser-link-service.ts';
import type { BrowserLinkSessionHost } from '../tunnel/browser-link-session-host.ts';
import type { FileDownloadSessionHost } from '../tunnel/file-download-session-host';
import type { FileDownloadSessionHost as FileDownloadSessionHostType } from '../tunnel/file-download-session-host.ts';
import type { ImageInsertionCoordinator } from '../tunnel/image-insertion-coordinator.ts';
import type { ImageStagingService } from '../tunnel/image-staging-service.ts';
import { RecentRepositoryStore } from '../workspace/recent-store.ts';
import type { ParsedArgs } from './arg-parser.ts';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from './capabilities.ts';
import { makeCurrentSessionResolver } from './current-session.ts';
import type { CurrentOwnedSession } from './current-session.ts';
import { ChatAcceptanceTracker } from './handlers/chat-acceptance.ts';
import { createCompactEventHandlers } from './handlers/compact-events.ts';
import type { SessionComposerService } from './handlers/composer-events.ts';
import { createConfigEventHandlers } from './handlers/config-events.ts';
import { type ConnectionHandlers, createConnectionHandlers } from './handlers/connection-events.ts';
import {
  type CreateSessionHandlers,
  createCreateSessionHandlers,
} from './handlers/create-session-events.ts';
import { createHandoffHandler } from './handlers/handoff-events.ts';
import { createImageInsertionHandlers } from './handlers/image-insertion-events.ts';
import type { InputHandlers } from './handlers/input-events.ts';
import { createProfileStatusHandlers } from './handlers/profile-status-events.ts';
import { createProfileUsageHandlers } from './handlers/profile-usage-events.ts';
import { promptUpDeps } from './handlers/prompt-up.ts';
import type { PromptUpDeps } from './handlers/prompt-up.ts';
import { createRecentRepositoriesHandlers } from './handlers/recent-repositories-events.ts';
import {
  type ResumeSessionHandlers,
  createResumeSessionHandlers,
} from './handlers/resume-session-events.ts';
import { createSessionControlsUpdateHandlers } from './handlers/session-controls-update-events.ts';
import { type SessionHandlers, createSessionHandlers } from './handlers/session-events.ts';
import type { SubagentBoardFields } from './handlers/session-list-entries.ts';
import { createSessionProfilesHandlers } from './handlers/session-profiles-events.ts';
import type { StructuredChatService } from './handlers/structured-chat-events.ts';
import type { BoardDelegation } from './handlers/subagent-board-events.ts';
import type { SubagentControlReply } from './handlers/subagent-control-events.ts';
import type { SubagentControlTarget } from './handlers/subagent-control-events.ts';
import type { SubagentControlService } from './handlers/subagent-control-events.ts';
import type { TranscriptHandlers } from './handlers/transcript-events.ts';
import { type TrivialHandlers, createTrivialHandlers } from './handlers/trivial-events.ts';
import type { HubClientTracker } from './hub-client-tracker.ts';
import { log, logError } from './logger.ts';
import { getPrimarySessionId } from './session-state.ts';
import type { RemiStatus } from './status-writer.ts';

interface CreateConnectionWiringDeps {
  readonly cancelOrphanTimeout: () => void;
  readonly capabilitiesForConnection: (
    id: string,
    options?: { terminalView?: boolean; fileDownload?: boolean } | undefined,
  ) => readonly string[];
  readonly currentOwnedSession: () => CurrentOwnedSession | null;
  readonly forgetConnectionToken: (connectionId: string) => void;
  readonly harnessId: HarnessId;
  readonly harnessRegistry: HarnessRegistry;
  readonly hubClientTracker: HubClientTracker | null;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly profileUsageHandlers: {
    forget: (connectionId: string) => void;
    tick: () => void;
    onProfileUsageRequest(connectionId: string, requestId: string, allowed: () => boolean): void;
    onProfileUsageRefreshRequest(
      connectionId: string,
      requestId: string,
      id: string,
      allowed: () => boolean,
    ): Promise<void>;
  };
  readonly registry: AdapterRegistry;
  readonly REMI_VERSION: string;
  readonly remiStatus: Readonly<RemiStatus>;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly subagentBoard: {
    boardFor: (sessionId: string) => SubagentBoardFields | undefined;
    publishState: (delegation: BoardDelegation) => void;
    recordAgentInput: (
      delegation: BoardDelegation,
      text: string,
      method: string | undefined,
    ) => void;
    agentRowsFor: (connectionId: string, sessionId: string) => readonly TranscriptContentMessage[];
    replayAgentRows: (connectionId: string, sessionId: string) => void;
    showAttention: (
      delegation: BoardDelegation,
      event: {
        readonly sessionId: string;
        readonly reason: 'completed' | 'permission';
        readonly eventId: string;
      },
    ) => void;
    controlTarget: (sessionId: string) => SubagentControlTarget | null;
  };
  readonly subagentBoardFor: (sessionId: string) => SubagentBoardFields | undefined;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly waitForBrowserStartup: (id: string) => Promise<boolean>;
  readonly endpoints: {
    readonly browserLinkService: BrowserLinkService | undefined;
    readonly chatMediaService?: ChatMediaService | undefined;
    readonly composerService: SessionComposerService | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHostType | undefined;
    readonly imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
    readonly imageStagingService: ImageStagingService | undefined;
    readonly structuredChatService: StructuredChatService | undefined;
    forgetSessionControlsUpdate?: ((connectionId: string) => void) | undefined;
  };
  readonly delegation: { readonly subagentControlService: SubagentControlService | undefined };
}

export function createConnectionWiring(deps: CreateConnectionWiringDeps) {
  const {
    cancelOrphanTimeout,
    capabilitiesForConnection,
    currentOwnedSession,
    forgetConnectionToken,
    harnessId,
    harnessRegistry,
    hubClientTracker,
    machineDescriptor,
    registry,
    REMI_VERSION,
    remiStatus,
    sendToConnection,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionRegistry,
    subagentBoard,
    subagentBoardFor,
    terminalViewService,
    updateRemiStatus,
    waitForBrowserStartup,
  } = deps;

  const connectionHandlers: ConnectionHandlers = createConnectionHandlers({
    machine: machineDescriptor,
    beforeAttach: waitForBrowserStartup,
    hubMode: serveMode,
    capabilitiesForConnection,
    sessionRegistry,
    currentOwnedSession,
    harnessId,
    harnesses: () => harnessRegistry.available(),
    acceptsTypedChat: sessionAcceptsChat,
    chatMode: sessionChatModeFor,
    contextUsage: (sid) => deps.sessionRegistry.getSession(sid)?.contextUsage,
    controls: (sid) => deps.sessionRegistry.getSession(sid)?.controls,
    composer: (connId, sid) => deps.endpoints.composerService?.supportFor(connId, sid),
    composerModelSelection: (connId, sid) =>
      deps.endpoints.composerService?.modelSelectionFor(connId, sid),
    terminalUnavailable: (sid) => terminalViewService.current?.whyUnavailable(sid),
    subagentBoard: subagentBoardFor,
    // M2: an opted-in connection that attaches gets the worker's kept agent rows again.
    afterAttach: (id, sessionId) => subagentBoard.replayAgentRows(id, sessionId),
    trackConnection: (id, adapterType) => registry.trackConnection(id, adapterType),
    untrackConnection: (id) => registry.untrackConnection(id),
    onConnectionAdded: () => updateRemiStatus({ connections: remiStatus.connections + 1 }),
    onConnectionRemoved: () =>
      updateRemiStatus({ connections: Math.max(0, remiStatus.connections - 1) }),
    cancelOrphanTimeout,
    send: sendToConnection,
    remiVersion: REMI_VERSION,
    onPeerConnect: hubClientTracker
      ? (connectionId, metadata) => hubClientTracker.onConnect(connectionId, metadata)
      : undefined,
    onPeerDisconnect: hubClientTracker
      ? (connectionId) => hubClientTracker.onDisconnect(connectionId)
      : undefined,
    onConnectionClosing: (id) => deps.endpoints.composerService?.forgetConnection(id),
    onConnectionClosed: (id) => {
      deps.profileUsageHandlers.forget(id);
      deps.endpoints.fileDownloadSessionHost?.invalidateConnection(id);
      deps.endpoints.browserLinkService?.forgetConnection(id);
      terminalViewService.current?.forgetConnection(id);
      deps.endpoints.chatMediaService?.forgetConnection(id);
      deps.endpoints.structuredChatService?.forgetConnection(id);
      deps.endpoints.forgetSessionControlsUpdate?.(id);
      deps.delegation.subagentControlService?.forgetConnection(id);
      forgetConnectionToken(id);
      void deps.endpoints.imageStagingService?.invalidateConnection(id);
      deps.endpoints.imageInsertionCoordinator?.invalidateConnection(id);
    },
  });
  return { connectionHandlers };
}

interface CreateSessionEndpointsDeps {
  readonly sessionRegistry?: SessionRegistry;
  readonly harnessFor?: (id: UUID) => RegisteredHarnessSession | undefined;
  readonly authEnabled: boolean;
  readonly harnessId: HarnessId;
  readonly nativeImagesEnabled: boolean;
  readonly registry: AdapterRegistry;
  readonly REMI_DIR: string;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly hooks: { readonly hookServer: HookServer | null };
}

export function createSessionEndpoints(deps: CreateSessionEndpointsDeps) {
  const { authEnabled, harnessId, nativeImagesEnabled, REMI_DIR, serveMode } = deps;

  const services: {
    nativeAnswerLedger: NativeAnswerLedger | undefined;
    notificationHostService: NotificationHostService | undefined;
    localPushForwardService: LocalPushForwardService | undefined;
    imageStagingService: ImageStagingService | undefined;
    imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
    structuredChatService: StructuredChatService | undefined;
    composerService: SessionComposerService | undefined;
    browserLinkService: BrowserLinkService | undefined;
    browserSessionHost: BrowserLinkSessionHost | undefined;
    fileDownloadSessionHost: FileDownloadSessionHost | undefined;
    chatMediaService: ChatMediaService | undefined;
    forgetSessionControlsUpdate: ((connectionId: string) => void) | undefined;
  } = {
    nativeAnswerLedger: undefined,
    notificationHostService: undefined,
    localPushForwardService: undefined,
    imageStagingService: undefined,
    imageInsertionCoordinator: undefined,
    structuredChatService: undefined,
    composerService: undefined,
    browserLinkService: undefined,
    browserSessionHost: undefined,
    fileDownloadSessionHost: undefined,
    chatMediaService: undefined,
    forgetSessionControlsUpdate: undefined,
  };
  const terminalViewService: { current?: TerminalViewService } = {};
  const terminalCaptureHost = new TerminalCaptureHost(REMI_DIR);
  const directConnectionFor = (id: UUID) => {
    const adapter = deps.registry.getAdapter('websocket');
    return adapter instanceof WebSocketAdapter ? adapter.getDirectConnection(id) : undefined;
  };
  // Hub settings (#1805, ADR 0052): only the hub serves them, to a signed device on its actual
  // loopback, direct, public listener (cli/handlers/config-events.ts). Session daemons leave it null
  // and the connection answers CONFIG_UNSUPPORTED.
  const configEventHandlers = serveMode
    ? createConfigEventHandlers({
        serveMode,
        authEnabled,
        connectionFor: directConnectionFor,
        identityStore: new IdentityStore(),
        configPath: () => CONFIG_PATH,
        remiDirectory: () => REMI_DIR,
        revisionKey: newRevisionKey(),
        send: (connectionId, message) => deps.sendToConnection(connectionId, message),
        log: (line) => log(line),
        logError: (line) => logError(line),
      })
    : null;
  const isNativeImageCaller = (id: UUID): boolean =>
    directConnectionFor(id)?.requestsNativeImageIngress === true;
  const canServeNativeImageIngress = (id: UUID): boolean => {
    if (!nativeImagesEnabled || serveMode || !authEnabled || harnessId !== 'claude') return false;
    const connection = directConnectionFor(id);
    if (!connection?.requestsNativeImageIngress || !connection.allowsNativeImageIngressTransport)
      return false;
    return Boolean(
      services.imageStagingService?.isAvailable(id) && services.imageInsertionCoordinator,
    );
  };
  /**
   * ADR 0053: an upload is refused only to a native caller, unless the owner turned
   * `[daemon.panes].native_images` on and the caller is on a signed public TLS socket or a proved
   * relay child. The capabilities above keep their v0.9.x conditions.
   */
  const mayUploadImages = (id: UUID): boolean =>
    !isNativeImageCaller(id) ||
    (nativeImagesEnabled &&
      !serveMode &&
      authEnabled &&
      directConnectionFor(id)?.allowsNativeImageUpload === true);
  const capabilitiesForConnection = (
    id: UUID,
    options?: { terminalView?: boolean; fileDownload?: boolean },
  ): readonly string[] => [
    ...DAEMON_CAPABILITIES,
    ...(serveMode ? HUB_CAPABILITIES : []),
    ...((options?.fileDownload ?? services.fileDownloadSessionHost?.service?.isAvailable(id))
      ? ['file_download']
      : []),
    ...(services.browserLinkService?.isAvailable(id) ? [BROWSER_LINKS_CAPABILITY] : []),
    ...((options?.terminalView ?? terminalViewService.current?.isAvailable(id))
      ? [
          'terminal_view',
          'terminal_view_styled',
          'terminal_view_history',
          TERMINAL_INPUT_CAPABILITY,
        ]
      : []),
    ...(services.chatMediaService?.isAvailable(id) ? [CHAT_MEDIA_CAPABILITY] : []),
    ...(isNativeImageCaller(id)
      ? canServeNativeImageIngress(id)
        ? [IMAGE_STAGING_CAPABILITY, IMAGE_INSERTION_CAPABILITY, NATIVE_IMAGE_INGRESS_CAPABILITY]
        : []
      : harnessId === 'claude' && services.imageStagingService?.isAvailable(id)
        ? [
            IMAGE_STAGING_CAPABILITY,
            ...(services.imageInsertionCoordinator ? [IMAGE_INSERTION_CAPABILITY] : []),
          ]
        : []),
    ...(services.structuredChatService?.isAvailable(id) ? [STRUCTURED_CHAT_CAPABILITY] : []),
    // #1818: a Claude session with a running hook server reports Claude's own acceptance of each
    // chat message typed into it (`user_input_result`); a hub, Codex and a failed hook server do not.
    ...(harnessId === 'claude' && deps.hooks.hookServer !== null
      ? [CHAT_ACCEPTANCE_CAPABILITY]
      : []),
    ...(() => {
      if (serveMode) return [];
      const session = deps.sessionRegistry?.getSessionForConnection(id);
      if (!session || !services.composerService?.captureSessionAction(id, session.sessionId))
        return [];
      const harness = deps.harnessFor?.(session.sessionId);
      return [
        ...(harness?.compact && harness.compactAvailable?.() !== false
          ? [SESSION_COMPACTION_CAPABILITY]
          : []),
        ...(harness?.readBrief ? [HANDOFF_BRIEF_CAPABILITY] : []),
        ...(services.composerService?.canUpdateControlsFor(id, session.sessionId)
          ? [SESSION_CONTROLS_UPDATE_CAPABILITY]
          : []),
      ];
    })(),
    ...(!serveMode && services.composerService?.canClearFor(id) ? [COMPOSER_CLEAR_CAPABILITY] : []),
    ...(services.notificationHostService?.isAvailable(id) ? ['notifications'] : []),
    ...(configEventHandlers?.capabilitiesFor(id) ?? []),
  ];
  return Object.assign(services, {
    terminalViewService,
    capabilitiesForConnection,
    terminalCaptureHost,
    configEventHandlers,
    isNativeImageCaller,
    canServeNativeImageIngress,
    mayUploadImages,
  });
}

interface CreateInputSupportDeps {
  readonly capabilitiesForConnection: (
    id: string,
    options?: { terminalView?: boolean; fileDownload?: boolean } | undefined,
  ) => readonly string[];
  readonly connectionTokens: Map<string, string>;
  readonly deviceTokenStore: DeviceTokenStore;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly registry: AdapterRegistry;
  readonly remotePolicy: RemotePolicyScope;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
}

export function createInputSupport(deps: CreateInputSupportDeps) {
  const {
    capabilitiesForConnection,
    connectionTokens,
    deviceTokenStore,
    harnessSessions,
    registry,
    remotePolicy,
    sendToConnection,
    sessionRegistry,
    sessionStore,
  } = deps;

  const trivialHandlers: TrivialHandlers = createTrivialHandlers({
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    // #603 Phase 6: registration goes through the store (rotation prune + persist).
    // The phone's preferences are stored with the token (#1258: they were dropped
    // here, so a muted push class kept arriving).
    registerDeviceToken: (token, platform, connectionId, pushPrefs) => {
      deviceTokenStore.register(token, platform, connectionId, pushPrefs);
      connectionTokens.set(connectionId, token);
    },
    // #690: explicit user removal of this server from the phone app. Never
    // fires on a mere disconnect/app suspension — those must keep pushing.
    unregisterDeviceToken: (token) => {
      deviceTokenStore.unregister(token);
      for (const [connectionId, held] of connectionTokens) {
        if (held === token) connectionTokens.delete(connectionId);
      }
    },
    sessionStore,
    sessionRegistry,
    send: sendToConnection,
  });

  // #1155: the one "a prompt is up" signal (a held main prompt, a hook-backed
  // prompt waiting in the terminal, or a numbered menu on screen), built once
  // and spread into both handler factories below, so the chat guard and Stop
  // cannot disagree. Backed by the RIGHT session's gate and tracker.
  const promptUpWiring = promptUpDeps(
    (sessionId) => harnessSessions.get(sessionId)?.decisions,
    (sessionId) => harnessSessions.get(sessionId)?.decisions.screen,
  );

  // #1818/#1838: a Claude hook or queued transcript attachment confirms a typed chat message
  // only to its originating capable connection. Input, hook and watcher share this tracker.
  const chatAcceptance = new ChatAcceptanceTracker({
    send: sendToConnection,
    // Both sides must agree: this daemon lists the capability for the connection, and the client's
    // own hello asked for it. A hub's older child proxy sends no such list, so it never gets one.
    canReceive: (id) => {
      if (
        !capabilitiesForConnection(id, { fileDownload: false }).includes(CHAT_ACCEPTANCE_CAPABILITY)
      )
        return false;
      const adapter = registry.getAdapter('websocket');
      if (!(adapter instanceof WebSocketAdapter)) return false;
      return (
        adapter
          .getDirectConnection(id)
          ?.connectionClientCapabilities.includes(CHAT_ACCEPTANCE_CAPABILITY) === true
      );
    },
  });
  return { promptUpWiring, chatAcceptance, trivialHandlers };
}

interface CreateSessionManagementDeps {
  readonly bindHost: string;
  readonly bindingStore: SessionBindingStore;
  readonly cliAuth: boolean | undefined;
  readonly cliNoMdns: boolean;
  readonly cliNoRelay: boolean;
  readonly cliSignalingUrl: string | undefined;
  readonly currentProfileLimitWait: (
    id: string,
    profile: string,
    binding: string,
  ) => ProfileLimitWait | undefined;
  readonly harness: Harness;
  readonly harnessId: HarnessId;
  readonly harnessRegistry: HarnessRegistry;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly parsedArgs: ParsedArgs;
  readonly promptUpWiring: PromptUpDeps;
  readonly registry: AdapterRegistry;
  readonly remiConfig: RemiConfig;
  readonly remiProfileEnv: string | undefined;
  readonly remiStatus: Readonly<RemiStatus>;
  readonly remotePolicy: RemotePolicyScope;
  readonly selectedProfile: Profile | undefined;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly spawningPorts: Set<number>;
  readonly subagentBoardFor: (sessionId: string) => SubagentBoardFields | undefined;
  readonly transcriptDiscovery: TranscriptDiscovery;
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly visibleLivePorts: () => number[];
  readonly network: { readonly PORT: number };
  readonly endpoints: { readonly composerService: SessionComposerService | undefined };
  readonly registries: { resolveStopOnClose: ((sessionId: string) => void) | null };
}

export function createSessionManagement(deps: CreateSessionManagementDeps) {
  const {
    bindHost,
    bindingStore,
    cliAuth,
    cliNoMdns,
    cliNoRelay,
    cliSignalingUrl,
    currentProfileLimitWait,
    harness,
    harnessId,
    harnessRegistry,
    liveSessionsRegistry,
    machineDescriptor,
    parsedArgs,
    promptUpWiring,
    registry,
    remiConfig,
    remiProfileEnv,
    remiStatus,
    remotePolicy,
    selectedProfile,
    sendToConnection,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionRegistry,
    sessionStore,
    spawningPorts,
    subagentBoardFor,
    transcriptDiscovery,
    updateRemiStatus,
    visibleLivePorts,
  } = deps;

  const sessionHandlers: SessionHandlers = createSessionHandlers({
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
    limitWait: currentProfileLimitWait,
    acceptsTypedChat: sessionAcceptsChat,
    chatMode: sessionChatModeFor,
    composer: (id) => deps.endpoints.composerService?.supportOf(id),
    subagentBoard: subagentBoardFor,
    visibleLivePorts,
    withholdTranscriptPaths: selectedProfile !== undefined,
    machine: machineDescriptor,
    sessionRegistry,
    bindingStore,
    transcriptDiscovery,
    harness,
    liveSessionsRegistry,
    currentPort: () => deps.network.PORT,
    untrackConnection: (id) => registry.untrackConnection(id),
    onConnectionRemoved: () =>
      updateRemiStatus({ connections: Math.max(0, remiStatus.connections - 1) }),
    send: sendToConnection,
    // #1140, #1155: a Stop does not type "/exit" + Enter while a prompt is up
    // (the Enter would confirm the highlighted option); it reads the same
    // signal the chat guard does.
    ...promptUpWiring,
  });
  // Wire the deferred-Stop resolver now that the handlers exist (#641); the
  // registry's onSessionClosed reaches it through this holder.
  deps.registries.resolveStopOnClose = sessionHandlers.resolveStopOnClose;

  // The single authoritative "current owned session" accessor (#499), shared by
  // the transcript-request redirect and the hello_ack binding so they never diverge.
  const currentOwnedSession = makeCurrentSessionResolver({
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    withholdTranscriptPath: selectedProfile !== undefined,
    getPrimarySessionId,
    sessionStore,
    harness,
    harnessId,
  });

  const recentRepositoryStore = new RecentRepositoryStore();
  const createSessionHandlers_: CreateSessionHandlers = createCreateSessionHandlers({
    harnesses: harnessRegistry,
    ...(serveMode && {
      choices: createSessionChoices({
        profiles: remotePolicy.profiles,
        sidecar: remotePolicy.sidecar,
        harnesses: harnessRegistry,
        live: liveSessionsRegistry,
        sessions: sessionStore,
      }),
    }),
    liveSessionsRegistry,
    spawningPorts,
    basePort: remiConfig.daemon.base_port,
    portRange: remiConfig.daemon.port_range,
    bindHost,
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    remiProfileEnv,
    resumeOwner: makeResumeOwner({
      sessionStore,
      discovery: transcriptDiscovery,
      within: (fn, snapshot) => remotePolicy.run(fn, snapshot),
    }),
    inheritedArgs: () => {
      const args: string[] = [];
      if (cliAuth === true) args.push('--auth');
      if (cliAuth === false) args.push('--no-auth');
      if (cliNoRelay) args.push('--no-relay');
      else if (parsedArgs.relay) args.push('--relay');
      if (cliSignalingUrl !== undefined) args.push('--signaling-url', cliSignalingUrl);
      if (cliNoMdns) args.push('--no-mdns');
      // Always forwarded, never "only when non-default" (#880). This used to
      // compare against a hardcoded '0.0.0.0', which silently stopped meaning
      // "is the default" the moment the default changed -- and a child that
      // falls back to its own default instead of inheriting the hub's bind is
      // exactly the drift that makes an exposure reappear on one process.
      args.push('--bind', bindHost);
      return args;
    },
    send: sendToConnection,
    ...(serveMode && {
      rememberRepository: (directory: string, repository?: string) =>
        recentRepositoryStore.remember(directory, repository),
    }),
  });
  return { currentOwnedSession, createSessionHandlers_, recentRepositoryStore, sessionHandlers };
}

interface CreateResumeHandlersDeps {
  readonly bindingStore: SessionBindingStore;
  readonly capabilitiesForConnection: (
    id: string,
    options?: { terminalView?: boolean; fileDownload?: boolean } | undefined,
  ) => readonly string[];
  readonly createNewSession: (
    sessionId: string,
    workingDirectory: string,
    sendMessage: (sessionId: string, message: ProtocolMessage) => void,
    extraArgs?: string[],
    passThrough?: boolean,
    reservedRows?: number,
    hostArgs?: readonly string[] | undefined,
    observeOutput?: ((text: string) => void) | undefined,
  ) => Promise<PTYSession | undefined>;
  readonly createSessionHandlers_: CreateSessionHandlers;
  readonly currentOwnedSession: () => CurrentOwnedSession | null;
  readonly harness: Harness;
  readonly harnessId: HarnessId;
  readonly harnessRegistry: HarnessRegistry;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly profileMetadata: Pick<StoredSession, 'profile' | 'profileSnapshot'> | undefined;
  readonly remiConfig: RemiConfig;
  readonly remotePolicy: RemotePolicyScope;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly terminalViewService: { readonly current?: TerminalViewService };
  readonly endpoints: { readonly composerService: SessionComposerService | undefined };
  readonly transcriptDiscovery: TranscriptDiscovery;
}

export function createResumeHandlers(deps: CreateResumeHandlersDeps) {
  const {
    bindingStore,
    capabilitiesForConnection,
    createNewSession,
    createSessionHandlers_,
    currentOwnedSession,
    harness,
    harnessId,
    harnessRegistry,
    machineDescriptor,
    profileMetadata,
    remiConfig,
    remotePolicy,
    sendToConnection,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionRegistry,
    sessionStore,
    transcriptDiscovery,
  } = deps;

  const resumeSessionHandlers: ResumeSessionHandlers = createResumeSessionHandlers({
    // The ack after a resume is its own read phase: creating the session wrote a new record.
    profileForSession: (id) =>
      remotePolicy.run(() => {
        const record = sessionStore.findByRemiSessionId(id);
        const profiles = remotePolicy.profiles();
        const owner = sessionProfileOwner(
          record ?? { transcriptProfile: undefined },
          remotePolicy.sidecar(),
          profiles,
        );
        return sessionProfileRef(owner, record?.profileSnapshot, profiles);
      }),
    readSidecar: remotePolicy.sidecar,
    readProfiles: remotePolicy.profiles,
    isHiddenResumeOwner: (input, sidecar, profiles) =>
      sessionProfileOwner(input, sidecar, profiles).owner === 'hidden',
    machine: machineDescriptor,
    currentOwnedSession,
    capabilitiesForConnection,
    acceptsTypedChat: sessionAcceptsChat,
    chatMode: sessionChatModeFor,
    composer: (connId, sid) => deps.endpoints.composerService?.supportFor(connId, sid),
    composerModelSelection: (connId, sid) =>
      deps.endpoints.composerService?.modelSelectionFor(connId, sid),
    terminalUnavailable: (sid) => deps.terminalViewService.current?.whyUnavailable(sid),
    // `remi serve` is session-less and must never run Claude (#1124): a resume there starts a child
    // session daemon with `--resume` through the create-session path (#1129). Every other process
    // resumes in its own.
    childSessions: serveMode
      ? (directory, extra, policy) => createSessionHandlers_.startSession(directory, extra, policy)
      : null,
    harnessId,
    harnesses: () => harnessRegistry.available(),
    sessionRegistry,
    sessionStore,
    bindingStore,
    transcriptDiscovery,
    harness,
    checkResumeProfile: (claudeSessionId, sidecar, profiles) =>
      inProcessResumeRefusal(
        sessionStore,
        sidecar,
        remiConfig.profiles,
        profiles,
        profileMetadata?.profile ?? 'default',
        claudeSessionId,
        log,
      ),
    createNewSession,
    send: sendToConnection,
  });
  return { resumeSessionHandlers };
}

interface CreateSharedEventsDeps {
  readonly bindingStore: SessionBindingStore;
  readonly canServeNativeImageIngress: (id: string) => boolean;
  readonly configEventHandlers: {
    capabilitiesFor: (connectionId: string) => readonly string[];
    isKeepAwakeEligible: (connectionId: string) => boolean;
    onConfigRequest: (
      connectionId: string,
      request: ConfigReadRequestMessage | ConfigWriteRequestMessage,
    ) => Promise<void>;
  } | null;
  readonly connectionHandlers: ConnectionHandlers;
  readonly createSessionHandlers_: CreateSessionHandlers;
  readonly currentProfileLimitWait: (
    id: string,
    profile: string,
    binding: string,
  ) => ProfileLimitWait | undefined;
  readonly getProfileUsageRefresh: () => UsageRefresh;
  readonly getProfileUsageStore: () => UsageStore;
  readonly harnessId: HarnessId;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly inputHandlers: InputHandlers;
  readonly isNativeImageCaller: (id: string) => boolean;
  readonly mayUploadImages: (id: string) => boolean;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly logUsageFailure: (error: unknown) => void;
  readonly profileMetadata: Pick<StoredSession, 'profile' | 'profileSnapshot'> | undefined;
  readonly promptUpWiring: PromptUpDeps;
  readonly recentRepositoryStore: RecentRepositoryStore;
  readonly registry: AdapterRegistry;
  readonly remiProfileEnv: string | undefined;
  readonly remotePolicy: RemotePolicyScope;
  readonly resumeSessionHandlers: ResumeSessionHandlers;
  readonly selectedProfile: Profile | undefined;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  /** Whether this process has a session whose harness gives its images (ADR 0054). */
  readonly servesChatMedia: boolean;
  readonly sessionHandlers: SessionHandlers;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly transcriptHandlers: TranscriptHandlers;
  readonly trivialHandlers: TrivialHandlers;
  readonly usageCandidateGroups: (
    profiles: Profiles,
    onError: (error: unknown) => void,
    requested?: string | undefined,
  ) => Map<string, RefreshCandidate[]>;
  readonly endpoints: {
    readonly browserLinkService: BrowserLinkService | undefined;
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly chatMediaService: ChatMediaService | undefined;
    readonly composerService: SessionComposerService | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHostType | undefined;
    readonly imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
    readonly imageStagingService: ImageStagingService | undefined;
    readonly localPushForwardService: LocalPushForwardService | undefined;
    readonly nativeAnswerLedger: NativeAnswerLedger | undefined;
    readonly notificationHostService: NotificationHostService | undefined;
    readonly structuredChatService: StructuredChatService | undefined;
    forgetSessionControlsUpdate?: ((connectionId: string) => void) | undefined;
  };
  readonly delegation: { readonly subagentControlService: SubagentControlService | undefined };
}

export function createSharedEvents(deps: CreateSharedEventsDeps) {
  const {
    bindingStore,
    canServeNativeImageIngress,
    configEventHandlers,
    connectionHandlers,
    createSessionHandlers_,
    currentProfileLimitWait,
    getProfileUsageRefresh,
    getProfileUsageStore,
    harnessId,
    harnessSessions,
    inputHandlers,
    isNativeImageCaller,
    liveSessionsRegistry,
    logUsageFailure,
    mayUploadImages,
    profileMetadata,
    promptUpWiring,
    recentRepositoryStore,
    registry,
    remiProfileEnv,
    remotePolicy,
    resumeSessionHandlers,
    selectedProfile,
    sendToConnection,
    serveMode,
    servesChatMedia,
    sessionHandlers,
    sessionRegistry,
    sessionStore,
    terminalCaptureHost,
    terminalViewService,
    transcriptHandlers,
    trivialHandlers,
    usageCandidateGroups,
  } = deps;

  // The repositories of the machine's recent sessions (#1236 phase C), for a new-session sheet.
  const recentRepositoriesHandlers = createRecentRepositoriesHandlers({
    profiles: remotePolicy.profiles,
    sidecar: remotePolicy.sidecar,
    remiProfileEnv,
    sessionStore,
    repositoryStore: recentRepositoryStore,
    send: sendToConnection,
  });
  const profileUsageHandlers = createProfileUsageHandlers({
    profiles: currentProfilesStrict,
    store: getProfileUsageStore,
    refresh: getProfileUsageRefresh,
    candidates: usageCandidateGroups,
    logFailure: logUsageFailure,
    send: sendToConnection,
  });
  const sessionProfilesHandlers = createSessionProfilesHandlers({
    profiles: remotePolicy.profiles,
    remiProfileEnv,
    send: sendToConnection,
  });
  const profileStatusHandlers = serveMode
    ? createProfileStatusHandlers({
        profiles: remotePolicy.profiles,
        remiProfileEnv,
        liveRegistry: liveSessionsRegistry,
        sessionStore,
        send: sendToConnection,
        log: logError,
        onCheckChanged: createSessionHandlers_.noteChoiceProfileCheck,
      })
    : undefined;

  const sessionControlsUpdateHandlers = !serveMode
    ? createSessionControlsUpdateHandlers({
        sessionRegistry,
        bindingStore,
        harnessSessionFor: (sessionId) => harnessSessions.get(sessionId),
        capture: (connection, session) =>
          deps.endpoints.composerService?.captureControlsUpdate(connection, session) ?? {
            kind: 'refused',
            code: 'unsupported',
            reason: 'Session controls updates are unavailable.',
          },
        send: sendToConnection,
      })
    : undefined;
  if (sessionControlsUpdateHandlers) {
    deps.endpoints.forgetSessionControlsUpdate = sessionControlsUpdateHandlers.forgetConnection;
  }

  function inPolicyScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args) => remotePolicy.run(() => fn(...args));
  }

  let sharedEvents: Partial<AdapterEvents> = {
    onTerminalView: (id: string, ingress: TerminalIngress) =>
      terminalViewService.current?.handle(id, ingress),
    // Every other process answers `unavailable` itself (`Connection.handleChatMediaFrame`).
    ...(servesChatMedia && {
      onChatMedia: inPolicyScope(async (id: UUID, ingress: ChatMediaIngress) =>
        deps.endpoints.chatMediaService?.handle(id, ingress),
      ),
    }),
    ...(deps.endpoints.fileDownloadSessionHost && {
      onFileDownload: async (
        id: UUID,
        ingress: Exclude<FileDownloadIngressResult, { kind: 'uncorrelatable' }>,
      ) => {
        const service = deps.endpoints.fileDownloadSessionHost?.service;
        if (ingress.kind === 'request') await service?.handle(id, ingress.request);
        else service?.refuseMalformed(id, ingress.correlation);
      },
    }),
    ...(deps.endpoints.browserSessionHost && {
      onBrowserLinkReceiver: (id: UUID, request: BrowserLinkReceiverRequest) => {
        deps.endpoints.browserLinkService?.handleReceiver(id, request);
      },
    }),
    // M2: take over or hand back a delegated worker from a signed direct attachment.
    onSubagentControl: async (
      connectionId: UUID,
      sessionId: UUID,
      requestId: UUID,
      action: SubagentControlAction,
    ) => {
      const reply = (result: SubagentControlReply): void => {
        sendToConnection(
          connectionId,
          createSubagentControlResult(requestId, sessionId, result.outcome, result.humanActive),
        );
      };
      if (!deps.delegation.subagentControlService) {
        reply({ outcome: 'refused' });
        return;
      }
      await deps.delegation.subagentControlService.handle(
        connectionId,
        sessionId,
        requestId,
        action,
        reply,
      );
    },
    ...(configEventHandlers && { onConfigRequest: configEventHandlers.onConfigRequest }),
    onStructuredChat: async (connectionId: UUID, request: ChatSubmitRequest) => {
      if (deps.endpoints.structuredChatService) {
        await deps.endpoints.structuredChatService.handle(connectionId, request, (result) =>
          sendToConnection(connectionId, result),
        );
        return;
      }
      sendToConnection(connectionId, {
        type: 'chat_submit_result',
        id: generateId(),
        timestamp: now(),
        requestId: request.id,
        sessionId: request.sessionId,
        seq: request.seq,
        outcome: 'refused',
        code: 'unavailable',
      });
    },
    onComposerSubmit: async (connectionId: UUID, request: ComposerSubmitRequest) => {
      const deliver = (result: ComposerSubmitResult) => {
        sendToConnection(connectionId, result);
      };
      // A hub hosts no session, so it has no service.
      if (deps.endpoints.composerService)
        await deps.endpoints.composerService.handle(connectionId, request, deliver);
      else deliver(composerResult(request, { outcome: 'refused', code: 'unavailable' }));
    },
    onComposerClear: async (connectionId: UUID, request: ComposerClearRequest) => {
      const deliver = (result: ComposerClearResult) => {
        sendToConnection(connectionId, result);
      };
      if (deps.endpoints.composerService)
        await deps.endpoints.composerService.handleClear(connectionId, request, deliver);
      else deliver(composerClearResult(request, { outcome: 'refused', code: 'unavailable' }));
    },
    ...(() => {
      const base = createImageInsertionHandlers({
        service: () => deps.endpoints.imageStagingService,
        coordinator: () => deps.endpoints.imageInsertionCoordinator,
        send: sendToConnection,
      });
      return {
        onImageInsert: async (
          connectionId: UUID,
          ingress: Exclude<ImageInsertionIngressResult, { kind: 'uncorrelatable' }>,
        ) => {
          if (isNativeImageCaller(connectionId) && !canServeNativeImageIngress(connectionId)) {
            const correlation =
              ingress.kind === 'request'
                ? { requestId: ingress.request.id, sessionId: ingress.request.sessionId }
                : ingress.correlation;
            sendToConnection(connectionId, {
              type: 'image_insert_result',
              id: generateId(),
              timestamp: now(),
              requestId: correlation.requestId,
              sessionId: correlation.sessionId,
              outcome: 'refused',
              code: 'unavailable',
            });
            return;
          }
          await base.onImageInsert(connectionId, ingress);
        },
      };
    })(),
    onImageUpload: async (
      connectionId: UUID,
      ingress: Exclude<ImageStagingIngressResult, { kind: 'uncorrelatable' }>,
    ) => {
      const deliver = (message: ImageStagingMessage) => {
        sendToConnection(connectionId, message);
      };
      if (deps.endpoints.imageStagingService && mayUploadImages(connectionId)) {
        if (ingress.kind === 'request')
          await deps.endpoints.imageStagingService.handle(connectionId, ingress.request, deliver);
        else
          deps.endpoints.imageStagingService.refuseMalformed(
            connectionId,
            ingress.correlation,
            deliver,
          );
        return;
      }
      const correlation =
        ingress.kind === 'request'
          ? {
              requestId: ingress.request.id,
              sessionId: ingress.request.sessionId,
              operation: ingress.request.type,
            }
          : ingress.correlation;
      deliver({
        type: 'image_upload_refused',
        id: generateId(),
        timestamp: now(),
        requestId: correlation.requestId,
        sessionId: correlation.sessionId,
        operation: correlation.operation,
        code: 'unavailable',
      });
    },
    ...recentRepositoriesHandlers,
    ...sessionProfilesHandlers,
    onProfileUsageRequest: profileUsageHandlers.onProfileUsageRequest,
    onProfileUsageRefreshRequest: profileUsageHandlers.onProfileUsageRefreshRequest,
    ...trivialHandlers,
    ...inputHandlers,
    ...(!serveMode && {
      onHandoffBrief: createHandoffHandler(
        sessionRegistry,
        (id) => harnessSessions.get(id),
        (connection, session) =>
          deps.endpoints.composerService?.captureSessionAction(connection, session) ?? null,
      ),
      ...(sessionControlsUpdateHandlers && {
        onSessionControlsUpdate: inPolicyScope(
          sessionControlsUpdateHandlers.onSessionControlsUpdate,
        ),
      }),
      onCompactRequest: createCompactEventHandlers({
        capture: (connection, session) =>
          deps.endpoints.composerService?.captureSessionAction(connection, session) ?? null,
        sessionRegistry,
        bindingStore,
        harnessSessionFor: (sessionId) => harnessSessions.get(sessionId),
        ...promptUpWiring,
        isLimitWait: (sessionId) => {
          const readProfileId = (): string => {
            if (profileMetadata?.profile) return profileMetadata.profile;
            try {
              return sessionStore.findByRemiSessionId(sessionId)?.profile ?? 'default';
            } catch (error) {
              logUsageFailure(error);
              return 'default';
            }
          };
          if (harnessId === 'claude') {
            const context = terminalCaptureHost.contextFor(sessionId);
            const frame = context?.borrow() ?? null;
            if (frame) {
              try {
                if (hasClaudeLimitWait(frame.snapshot)) return true;
              } finally {
                frame.release();
              }
            }
            const profile = readProfileId();
            try {
              const binding =
                bindingStore.getIdentity(sessionId)?.harnessSessionId ??
                bindingStore.get(sessionId)?.claudeSessionId;
              if (binding && currentProfileLimitWait(sessionId, profile, binding) !== undefined) {
                return true;
              }
            } catch (error) {
              logUsageFailure(error);
            }
            return false;
          }
          if (harnessId === 'codex') {
            const profile = readProfileId();
            try {
              const codex = getProfileUsageStore().readForProfile(profile, {
                ...(selectedProfile?.codex?.expects && { codex: selectedProfile.codex.expects }),
              }).codex.observation;
              if (
                codex?.ordinaryUsageAllowed?.value === false ||
                codex?.rateLimitReachedType?.value != null
              ) {
                return true;
              }
            } catch (error) {
              logUsageFailure(error);
            }
          }
          return false;
        },
        send: sendToConnection,
      }).onCompactRequest,
    }),
    onNativeAnswer: (_connectionId: UUID, message: NativeAnswerMessage) =>
      deps.endpoints.nativeAnswerLedger?.answer(message) ?? Promise.resolve('stale' as const),
    onLocalPushForward: (request: Request) =>
      deps.endpoints.localPushForwardService?.handle(request) ??
      Promise.resolve(new Response('Unavailable', { status: 503 })),
    onNotificationHostRequest: (connectionId: UUID, message: NotificationHostRequest) => {
      const operation =
        deps.endpoints.notificationHostService?.handle(connectionId, message) ??
        Promise.resolve({ success: false as const, error: 'UNSUPPORTED' as const });
      void operation
        .then((result) =>
          registry.sendRaw(connectionId, createNotificationHostResponse(message.id, result)),
        )
        .catch(() =>
          registry.sendRaw(
            connectionId,
            createNotificationHostResponse(message.id, { success: false, error: 'STORE_ERROR' }),
          ),
        );
    },
    ...sessionHandlers,
    onDetachSession: (connectionId, sessionId, requestId) => {
      sessionHandlers.onDetachSession(connectionId, sessionId, requestId);
      terminalViewService.current?.forgetSession(sessionId);
      deps.endpoints.chatMediaService?.forgetConnection(connectionId);
    },
    ...connectionHandlers,
    ...transcriptHandlers,
    ...resumeSessionHandlers,
    // Each remote-policy request reads the configuration and the sidecar once, including the
    // transcript scans it triggers (#1749 F2). Listed after the spreads, so these win.
    onSessionListRequest: inPolicyScope(sessionHandlers.onSessionListRequest),
    onTranscriptLoadRequest: inPolicyScope(transcriptHandlers.onTranscriptLoadRequest),
    onRecentRepositoriesRequest: inPolicyScope(
      recentRepositoriesHandlers.onRecentRepositoriesRequest,
    ),
    onSessionHistoryRequest: inPolicyScope(trivialHandlers.onSessionHistoryRequest),
    onSessionProfilesRequest: inPolicyScope(sessionProfilesHandlers.onSessionProfilesRequest),
    ...(profileStatusHandlers && {
      onProfileStatusRequest: inPolicyScope(profileStatusHandlers.onProfileStatusRequest),
      onProfileCheckRequest: inPolicyScope(profileStatusHandlers.onProfileCheckRequest),
      onProfileSettingsRequest: inPolicyScope(profileStatusHandlers.onProfileSettingsRequest),
      onProfileGuideRequest: inPolicyScope(profileStatusHandlers.onProfileGuideRequest),
    }),
    ...(createSessionHandlers_.onSessionChoicesRequest && {
      onSessionChoicesRequest: inPolicyScope(createSessionHandlers_.onSessionChoicesRequest),
    }),
    onCreateSessionRequest: inPolicyScope(createSessionHandlers_.onCreateSessionRequest),
    onResumeSessionRequest: inPolicyScope(resumeSessionHandlers.onResumeSessionRequest),
    // Expose the shared answer core under the adapter's relay event name (#575,
    // P4a). The HTTP /answer endpoint routes through the SAME logic as the
    // WebSocket onAnswer, just reporting a structured outcome instead of an
    // over-the-connection error frame.
    onAnswerRelay: inputHandlers.relayAnswer,
  };
  return {
    profileUsageHandlers,
    get sharedEvents() {
      return sharedEvents;
    },
    set sharedEvents(value: Partial<AdapterEvents>) {
      sharedEvents = value;
    },
  };
}
