import * as os from 'node:os';
import type { HarnessId } from '@remi/shared';
import { type ProtocolMessage, type UUID, createSessionUpdate, errorToString } from '@remi/shared';
import type { MachineDescriptor } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import { WebSocketAdapter } from '../adapters/index.ts';
import type { IdentityStore } from '../auth/identity-store.ts';
import {
  connectionDeviceIdentity,
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../auth/relay-chat-authority.ts';
import type { RemiConfig } from '../config/config.ts';
import type { HarnessRegistry } from '../harness/registry.ts';
import type { TerminalHandle } from '../harness/types.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { Harness } from '../harness/types.ts';
import type { DeviceTokenStore } from '../notifications/device-token-store.ts';
import type { LegacyPushPolicy } from '../notifications/legacy-push-policy.ts';
import type { NotificationDispatcher } from '../notifications/notification-dispatcher.ts';
import type { SecurePushRuntime } from '../notifications/secure-push-contexts.ts';
import type { SecurePushContexts } from '../notifications/secure-push-contexts.ts';
import type { SecureSessionPush } from '../notifications/secure-push-service.ts';
import type { SecurePushStore } from '../notifications/secure-push-store.ts';
import type { AwakeWiring } from '../power/awake-wiring.ts';
import { currentProfiles } from '../profiles/current-profiles.ts';
import type { Profile } from '../profiles/profile-config.ts';
import { isProtectedDirectTerminalTransport } from '../server/peer-helpers.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import { normalizeHarnessSession } from '../session/session-registry.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import type { SessionStore } from '../session/session-store.ts';
import { InterprocessFileLockError } from '../storage/interprocess-file-lock.ts';
import type { TerminalCaptureHost } from '../terminal/capture-host.ts';
import type { TerminalViewService } from '../terminal/view-service.ts';
import type { TranscriptWatcher } from '../transcript/transcript-watcher.ts';
import type { BrowserLinkService } from '../tunnel/browser-link-service.ts';
import { BrowserLinkSessionHost } from '../tunnel/browser-link-session-host.ts';
import type { FileDownloadReadinessTarget } from '../tunnel/file-download-service.ts';
import { FileDownloadSessionHost, launchDownloadRoots } from '../tunnel/file-download-session-host';
import type { FileDownloadSessionHost as FileDownloadSessionHostType } from '../tunnel/file-download-session-host.ts';
import type { CurrentOwnedSession } from './current-session.ts';
import type { SessionComposerService } from './handlers/composer-events.ts';
import { createConnectionHello } from './handlers/connection-events.ts';
import type { SubagentBoardFields } from './handlers/session-list-entries.ts';
import type { DeviceTokenEntry } from './handlers/trivial-events.ts';
import { logError } from './logger.ts';
import { createMessageApiForSession } from './session-phases/message-api-setup.ts';
import type { RemiStatus } from './status-writer.ts';

interface CreateSessionHostsDeps {
  readonly authEnabled: boolean;
  readonly bindingStore: SessionBindingStore;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly harnessId: HarnessId;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly publishDownloadReadiness: (
    sessionId: string,
    target?: FileDownloadReadinessTarget,
  ) => void;
  readonly publishSessionReadiness: (
    sessionId: string,
    feature: 'terminal_view' | 'file_download' | 'browser_links',
  ) => void;
  readonly registry: AdapterRegistry;
  readonly relayWanted: boolean;
  readonly REMI_DIR: string;
  readonly selectedProfile: Profile | undefined;
  readonly serveMode: boolean;
  readonly sessionRegistry: SessionRegistry;
  readonly endpoints: {
    readonly browserLinkService: BrowserLinkService | undefined;
    browserSessionHost: BrowserLinkSessionHost | undefined;
    fileDownloadSessionHost: FileDownloadSessionHostType | undefined;
  };
}

export function createSessionHosts(deps: CreateSessionHostsDeps) {
  const {
    authEnabled,
    bindingStore,
    daemonTls,
    harnessId,
    harnessSessions,
    relayWanted,
    REMI_DIR,
    selectedProfile,
    serveMode,
    sessionRegistry,
  } = deps;

  // Own pending startup before public listeners can accept a feature client.
  if ((daemonTls || relayWanted) && authEnabled && !serveMode && harnessId === 'claude') {
    deps.endpoints.browserSessionHost = new BrowserLinkSessionHost({
      sessions: sessionRegistry,
      bindings: bindingStore,
      service: () => deps.endpoints.browserLinkService,
      onReady: (id) => deps.publishSessionReadiness(id, 'browser_links'),
    });
  }
  if (
    (daemonTls || relayWanted) &&
    authEnabled &&
    !serveMode &&
    ((process.platform === 'darwin' && process.arch === 'arm64') ||
      (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)))
  ) {
    deps.endpoints.fileDownloadSessionHost = new FileDownloadSessionHost({
      home: REMI_DIR,
      sessions: sessionRegistry,
      bindings: bindingStore,
      runtimeFor: (id) => harnessSessions.get(id),
      directAdapter: () => {
        const adapter = deps.registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
      rootsFor: launchDownloadRoots({
        home: REMI_DIR,
        userHome: os.homedir(),
        harness: harnessId,
        profile: selectedProfile,
        env: process.env,
        configuredProfiles: currentProfiles,
      }),
      onReady: (id, target) => deps.publishDownloadReadiness(id, target),
    });
  }
}

interface CreateSessionLauncherDeps {
  readonly awakeWiring: AwakeWiring;
  readonly bindingStore: SessionBindingStore;
  readonly cliSignalingUrl: string | undefined;
  readonly closeSecurePushRuntime: (
    sessionId: string,
    expected?: SecurePushRuntime | undefined,
  ) => Promise<void>;
  readonly deviceTokens: Map<string, DeviceTokenEntry>;
  readonly deviceTokenStore: DeviceTokenStore;
  readonly disposeUsageRefresh: (sessionId: string) => void;
  readonly handleLocalWriteDetach: () => void;
  readonly harness: Harness;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly legacyPushPolicy: () => LegacyPushPolicy;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly MAX_BULLET_LENGTH: number;
  readonly remiConfig: RemiConfig;
  readonly retireSecurePushRuntime: (sessionId: string) => void;
  readonly scheduleTerminalReadiness: (sessionId: string) => void;
  readonly securePushContexts: SecurePushContexts;
  readonly securePushForSession: (sessionId: string) => SecureSessionPush | undefined;
  readonly securePushRuntimes: Map<string, SecurePushRuntime>;
  readonly sessionNotifiers: Map<string, NotificationDispatcher>;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly startUsageRefreshTick: (
    id: string,
    session: RegisteredHarnessSession,
    runtime: string,
  ) => void;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewEnabled: boolean;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly transcriptWatchers: Map<string, TranscriptWatcher>;
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly endpoints: {
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHostType | undefined;
  };
}

export function createSessionLauncher(deps: CreateSessionLauncherDeps) {
  const {
    awakeWiring,
    bindingStore,
    cliSignalingUrl,
    closeSecurePushRuntime,
    deviceTokens,
    deviceTokenStore,
    handleLocalWriteDetach,
    harnessSessions,
    legacyPushPolicy,
    liveSessionsRegistry,
    MAX_BULLET_LENGTH,
    remiConfig,
    retireSecurePushRuntime,
    securePushContexts,
    securePushForSession,
    securePushRuntimes,
    sessionNotifiers,
    sessionRegistry,
    sessionStore,
    terminalCaptureHost,
    terminalViewEnabled,
    terminalViewService,
    transcriptWatchers,
    updateRemiStatus,
  } = deps;

  // ---------------------------------------------------------------------------
  // Create session helper (shared between wrapper and daemon modes)
  // ---------------------------------------------------------------------------
  async function createNewSession(
    sessionId: UUID,
    workingDirectory: string,
    sendMessage: (sessionId: UUID, message: ProtocolMessage) => void,
    extraArgs: string[] = [],
    passThrough = false,
    reservedRows = 0,
    hostArgs?: readonly string[],
    observeOutput?: (text: string) => void,
    hasInbox = false,
  ): Promise<TerminalHandle | undefined> {
    const runtime = securePushContexts.begin(sessionId);
    securePushRuntimes.set(sessionId, runtime);
    liveSessionsRegistry.setNotificationRuntime(sessionId, runtime.instance);
    try {
      deps.endpoints.fileDownloadSessionHost?.beginSession(sessionId, workingDirectory);
      const { messageApi, sendAndRecord, notifications } = createMessageApiForSession(
        {
          sessionRegistry,
          transcriptWatchers,
          deviceTokens,
          // #603 Phase 6: prune a permanently-invalid token (BadDeviceToken) so the
          // daemon stops retrying it; the store removes + persists it.
          pruneToken: (token) => deviceTokenStore.prune(token, 'apns-invalid'),
          // #690: pick up a sibling daemon's removal/registration before deciding
          // whether to push.
          refreshDeviceTokens: () => deviceTokenStore.refreshFromDisk(),
          pushConfig: () => ({
            signalingUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
            ...legacyPushPolicy(),
          }),
          ...(securePushForSession(sessionId)
            ? { securePush: securePushForSession(sessionId) as SecureSessionPush }
            : {}),
          updateRemiStatus: (patch) => updateRemiStatus(patch),
          maxBulletLength: MAX_BULLET_LENGTH,
          sendMessage,
          redactQuestionLogs: true,
          // Lazy disk-backed read so the identity seen on each question emission is
          // the current value: it survives /resume rotation via the hook bridge's
          // bindingStore.update write, and a Codex session's thread id once learned.
          // Wrapped in try/catch so a transient sessions.json I/O hiccup cannot kill
          // question emission (the dep contract is non-throwing).
          getIdentity: () => {
            try {
              return bindingStore.getIdentity(sessionId);
            } catch (err) {
              logError(`[Binding] getIdentity lookup failed: ${errorToString(err)}`);
              return null;
            }
          },
        },
        sessionId,
      );
      // A no-op in serve mode, off macOS and with level1=false (#1773).
      awakeWiring.attach(sessionId, messageApi);
      // Register this session's APNS dispatcher before the harness builds
      // anything that can fire a decision: the question-resolved path and the
      // harness's terminal-notice closures read `sessionNotifiers.get(sid)` to
      // dismiss or push through the same device-token fan-out (#585, P7, #1165 E).
      // It is neutral work (a per-session dispatcher, nothing Claude's), so the
      // shell does it once for every harness.
      sessionNotifiers.set(sessionId, notifications);
      // Everything Claude-specific (the question tracker, the PTY output parser,
      // the pre-spawn session binding, the hook bridge and the unstarted PTY) is
      // built behind the harness seam, in `harness/claude-session.ts`.
      // Normalized once (A3a): the map and the registry below get one runtime and one terminal.
      const produced = await deps.harness.createSession({
        sessionId,
        workingDirectory,
        extraArgs,
        passThrough,
        reservedRows,
        messageApi,
        sendAndRecord,
        sendMessage,
        ...(passThrough && { onLocalWriteDetach: handleLocalWriteDetach }),
        ...(hostArgs !== undefined && hostArgs.length > 0 && { hostArgs }),
        ...(observeOutput !== undefined && { observeOutput }),
      });
      const session = normalizeHarnessSession({ ...produced, hasInbox });
      deps.endpoints.browserSessionHost?.bindSession(sessionId, session);
      harnessSessions.set(sessionId, session);
      deps.startUsageRefreshTick(sessionId, session, runtime.instance);
      deps.endpoints.fileDownloadSessionHost?.bindSession(sessionId, session);
      try {
        if (session.terminal !== undefined) {
          await terminalCaptureHost.prepare(sessionId, session.terminal, {
            disabled: !terminalViewEnabled,
            onUnavailable: () => deps.scheduleTerminalReadiness(sessionId),
            onAvailable: () => deps.scheduleTerminalReadiness(sessionId),
          });
        }
      } catch {
        terminalViewService.current?.forgetSession(sessionId);
        terminalCaptureHost.retireSession(sessionId);
        logError('[Terminal] Optional launch capture unavailable');
      }

      const locallyOwned = passThrough; // wrapper-mode sessions are locally owned
      // Persist non-wrapper (daemon-spawned/remote) sessions across disconnects by
      // default so a session created from the app survives until Claude exits or it
      // is explicitly stopped (#637). Wrapper-mode sessions are locallyOwned and
      // already never time out, so the flag only applies to daemon-mode sessions.
      const persistent = !passThrough && remiConfig.daemon.persist_sessions;
      sessionRegistry.registerSession(
        sessionId,
        workingDirectory,
        session,
        messageApi,
        locallyOwned,
        persistent,
      );

      // #576: give clients a defined pill state from the first hello_ack. Without
      // this, no status reaches the client until the first hook fires (Claude can
      // take tens of seconds to its first PreToolUse), so the session shows no
      // signal. Recorded via sendAndRecord so a client that connects later replays
      // it. Wrapped so a send hiccup can never abort session creation.
      try {
        sendAndRecord(createSessionUpdate(sessionId, 'starting'));
      } catch (err) {
        logError(`[Session ${sessionId}] Failed to emit starting status:`, err);
      }

      // If the spawn or any post-spawn wiring throws, mark the pre-saved
      // store entry as exited so sibling daemons reading the store don't
      // see a phantom "live" session with our claudeSessionId reserved.
      // Without this, the failed-spawn entry stays exitedAt=null and the
      // pid-aliveness self-heal in SessionStore only fires after our
      // daemon process itself exits.
      try {
        await session.start();
        deps.endpoints.fileDownloadSessionHost?.started(sessionId);
        if (terminalViewEnabled) deps.scheduleTerminalReadiness(sessionId);
      } catch (err) {
        try {
          sessionStore.markExited(sessionId, null);
        } catch (persistErr) {
          logError(`[Session ${sessionId}] Failed to persist failed spawn:`, persistErr);
        }
        throw err;
      }

      // Record the spawned Claude child pid in the live-sessions entry now that the
      // PTY is up. Co-located daemons use it to tell a live sibling from a zombie
      // (daemon process alive, its Claude long dead) so a leftover daemon can no
      // longer permanently wedge our rotation handling (#451).
      const claudeChildPid = session.runtime.childPid;
      if (claudeChildPid !== null) {
        liveSessionsRegistry.setClaudeChildPid(sessionId, claudeChildPid);
      } else {
        // Unreachable after a successful start() (the child pid is assigned
        // synchronously by the spawn). Log rather than silently skip: without the
        // pid the entry stays "unknown" and peers keep treating this live session
        // as a zombie's sibling, re-opening the wedge this fix closes (#451).
        logError(`[live-sessions] No Claude child pid after PTY start for session ${sessionId}`);
      }

      // The TranscriptBinder's start() (inside setupHookBridge) already armed BOTH
      // the fallback poll and the #452 rotation dir-watch; calling
      // startTranscriptFallback again here would double-arm the same fallback timer.

      deps.endpoints.browserSessionHost?.finishStartup(true);
      return session.terminal;
    } catch (error) {
      deps.endpoints.fileDownloadSessionHost?.retireSession(sessionId);
      terminalViewService.current?.forgetSession(sessionId);
      terminalCaptureHost.retireSession(sessionId);
      deps.endpoints.browserSessionHost?.finishStartup(false);
      try {
        sessionStore.markExited(sessionId, null);
      } catch {
        logError('Session failure bookkeeping unavailable');
      }
      retireSecurePushRuntime(sessionId);
      awakeWiring.close(sessionId);
      try {
        harnessSessions.get(sessionId)?.dispose();
      } catch {
        logError('[SessionSetup] cleanup failed');
      } finally {
        deps.disposeUsageRefresh(sessionId);
        harnessSessions.delete(sessionId);
        sessionNotifiers.delete(sessionId);
      }
      const errors: unknown[] = [error];
      if (
        deps.endpoints.fileDownloadSessionHost &&
        !(await deps.endpoints.fileDownloadSessionHost.failed(sessionId))
      )
        errors.push(new Error('File download cleanup unavailable'));
      try {
        await deps.endpoints.browserSessionHost?.closeSession(sessionId);
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
      await closeSecurePushRuntime(sessionId, runtime);
      if (errors.length > 1) throw new AggregateError(errors, 'Session startup cleanup failed');
      throw error;
    }
  }
  return { createNewSession };
}

interface CreateReadinessPublisherDeps {
  readonly authEnabled: boolean;
  readonly bindingStore: SessionBindingStore;
  readonly capabilitiesForConnection: (
    id: string,
    options?: { terminalView?: boolean; fileDownload?: boolean } | undefined,
  ) => readonly string[];
  readonly currentOwnedSession: () => CurrentOwnedSession | null;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly harnessRegistry: HarnessRegistry;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly pendingHarnessBindingPush: Map<
    string,
    { readonly conversationId: string; readonly harness: string; readonly sent: Set<string> }
  >;
  readonly registry: AdapterRegistry;
  readonly relayChildAuthority: SecurePushStore;
  readonly relayTrust: IdentityStore;
  readonly REMI_VERSION: string;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly subagentBoardFor: (sessionId: string) => SubagentBoardFields | undefined;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewEnabled: boolean;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly endpoints: {
    readonly composerService: SessionComposerService | undefined;
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHostType | undefined;
  };
}

export function createReadinessPublisher(deps: CreateReadinessPublisherDeps) {
  const {
    authEnabled,
    bindingStore,
    capabilitiesForConnection,
    currentOwnedSession,
    harnessRegistry,
    machineDescriptor,
    pendingHarnessBindingPush,
    registry,
    REMI_VERSION,
    sendToConnection,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionRegistry,
    subagentBoardFor,
    terminalCaptureHost,
    terminalViewEnabled,
    terminalViewService,
  } = deps;

  async function waitForBrowserStartup(id: UUID): Promise<boolean> {
    if (!deps.endpoints.browserSessionHost) return true;
    const adapter = registry.getAdapter('websocket');
    if (!(adapter instanceof WebSocketAdapter)) return true;
    return deps.endpoints.browserSessionHost.waitForConnection(
      id,
      adapter,
      deps.relayTrust,
      deps.relayChildAuthority,
    );
  }

  const pendingTerminalReadiness = new Set<UUID>();
  function scheduleTerminalReadiness(sessionId: UUID): void {
    if (!terminalViewEnabled || serveMode || !authEnabled) return;
    if (pendingTerminalReadiness.has(sessionId)) return;
    pendingTerminalReadiness.add(sessionId);
    queueMicrotask(() => {
      pendingTerminalReadiness.delete(sessionId);
      publishSessionReadiness(sessionId, 'terminal_view');
    });
  }
  const pendingDownloadReadiness = new Map<object, { context: object; grant: string }>();
  function publishDownloadReadiness(sessionId: UUID, target?: FileDownloadReadinessTarget): void {
    publishSessionReadiness(sessionId, 'file_download', target);
  }
  /** Refresh only an attached original actor with current service-specific readiness. */
  function publishSessionReadiness(
    sessionId: UUID,
    feature: 'file_download' | 'browser_links' | 'terminal_view',
    target?: FileDownloadReadinessTarget,
  ): void {
    const owner =
      feature === 'browser_links'
        ? deps.endpoints.browserSessionHost
        : feature === 'file_download'
          ? deps.endpoints.fileDownloadSessionHost
          : terminalCaptureHost;
    const context = owner?.contextFor(sessionId);
    const terminalFailure =
      feature === 'terminal_view' && !context
        ? terminalViewService.current?.whyUnavailable(sessionId)
        : undefined;
    const terminalRecovered =
      feature === 'terminal_view' &&
      Boolean(context) &&
      terminalCaptureHost.hasRecovered(sessionId);
    const session = sessionRegistry.getSession(sessionId);
    const adapter = registry.getAdapter('websocket');
    if (
      !owner ||
      (!context && !terminalFailure) ||
      !session ||
      !(adapter instanceof WebSocketAdapter)
    )
      return;
    const targets = target ? [target.connectionId] : session.attachedConnections;
    for (const id of targets) {
      try {
        const connection = adapter.getDirectConnection(id);
        if (!connection?.isConnected) continue;
        const key = connectionDeviceKey(connection);
        const attachment = sessionRegistry.getAttachmentToken(id);
        const transportAllowed =
          connection.structuredChatProxyAuthority ||
          (feature === 'terminal_view'
            ? terminalFailure !== undefined ||
              terminalRecovered ||
              isProtectedDirectTerminalTransport(connection)
            : connection.connectionListenerTransport === 'public-tls');
        if (!transportAllowed || !key || !attachment) continue;
        const grant = readConnectionAuthorizationEpoch(
          connection,
          deps.relayTrust,
          deps.relayChildAuthority,
        );
        const actor = connectionDeviceIdentity(connection, grant);
        const original = actor && grant ? { ...actor, grant } : null;
        const current = currentOwnedSession();
        if (
          !original ||
          (target && original.grant !== target.grant) ||
          current?.sessionId !== sessionId
        )
          continue;
        const terminalMetadataOnly =
          feature === 'terminal_view' &&
          (terminalFailure !== undefined ||
            (terminalRecovered &&
              !connection.structuredChatProxyAuthority &&
              !isProtectedDirectTerminalTransport(connection)));
        const sendReadiness = (epoch: string | null) => {
          const identity = bindingStore.getIdentity(sessionId);
          const actor = connectionDeviceIdentityInsideLock(
            connection,
            epoch,
            deps.relayChildAuthority,
          );
          if (
            epoch !== original.grant ||
            !actor ||
            actor.publicKey !== original.publicKey ||
            actor.fingerprint !== original.fingerprint ||
            actor.proxy !== original.proxy ||
            adapter.getDirectConnection(id) !== connection ||
            !connection.isConnected ||
            !session.runtime.isRunning ||
            sessionRegistry.getSessionForConnection(id) !== session ||
            sessionRegistry.getAttachmentToken(id) !== attachment ||
            owner.contextFor(sessionId) !== context ||
            identity?.harness !== current.identity.harness ||
            identity.harnessSessionId !== current.identity.harnessSessionId ||
            (feature === 'terminal_view' &&
              (terminalFailure
                ? terminalViewService.current?.whyUnavailable(sessionId) !== terminalFailure
                : terminalMetadataOnly
                  ? terminalViewService.current?.whyUnavailable(sessionId) !== undefined
                  : !terminalViewService.current?.isAvailable(id, epoch)))
          )
            return;
          const latest = currentOwnedSession();
          if (latest?.sessionId !== sessionId) return;
          const capabilities = capabilitiesForConnection(id, {
            ...(feature === 'terminal_view' && {
              terminalView:
                !terminalMetadataOnly &&
                !terminalFailure &&
                Boolean(terminalViewService.current?.isAvailable(id, epoch)),
            }),
            fileDownload:
              deps.endpoints.fileDownloadSessionHost?.service?.isAvailable(id, epoch) ?? false,
          });
          if (!terminalFailure && !terminalMetadataOnly && !capabilities.includes(feature)) return;
          const message = createConnectionHello(
            {
              machine: machineDescriptor,
              capabilities,
              remiVersion: REMI_VERSION,
              harnesses: () => harnessRegistry.available(),
              acceptsTypedChat: sessionAcceptsChat,
              chatMode: sessionChatModeFor,
              contextUsage: (sid) => sessionRegistry.getSession(sid)?.contextUsage,
              controls: (sid) => sessionRegistry.getSession(sid)?.controls,
              composer: (connId, sid) => deps.endpoints.composerService?.supportFor(connId, sid),
              composerModelSelection: (connId, sid) =>
                deps.endpoints.composerService?.modelSelectionFor(connId, sid),
              terminalUnavailable: (sid) => terminalViewService.current?.whyUnavailable(sid),
              subagentBoard: subagentBoardFor,
            },
            id,
            sessionId,
            {
              attachState: 'attached',
              binding: { identity: latest.identity, transcriptPath: latest.transcriptPath },
              ...(latest.profile && { profile: latest.profile }),
            },
          );
          sendToConnection(id, message);
          const pendingPush = pendingHarnessBindingPush.get(sessionId);
          if (
            pendingPush &&
            latest.identity.harness === pendingPush.harness &&
            latest.identity.harnessSessionId === pendingPush.conversationId
          ) {
            pendingPush.sent.add(id);
          }
        };
        const acquireAndSend = async () => {
          let entered = false;
          try {
            deps.relayTrust.withAuthorizationEpochNonblocking(key, (epoch) => {
              entered = true;
              sendReadiness(epoch);
            });
          } catch (error) {
            if (!entered && error instanceof InterprocessFileLockError && error.retryable)
              await deps.relayTrust.withAuthorizationEpochAsync(key, sendReadiness);
          }
        };
        if (feature === 'file_download' && context) {
          const pending = pendingDownloadReadiness.get(attachment);
          if (pending?.context === context && pending.grant === original.grant) continue;
          const publication = { context, grant: original.grant };
          pendingDownloadReadiness.set(attachment, publication);
          const publish = () => {
            void acquireAndSend()
              .catch(() => {})
              .finally(() => {
                if (pendingDownloadReadiness.get(attachment) === publication)
                  pendingDownloadReadiness.delete(attachment);
              });
          };
          // Capture now, while the initial hello is being built. Publish after the attach reply,
          // even if the writer releases the lock before the next acquisition attempt.
          if (target) queueMicrotask(publish);
          else publish();
        } else void acquireAndSend().catch(() => {});
      } catch {
        // Best-effort metadata only; failure grants no capability and sends no stale snapshot.
      }
    }
  }
  return {
    scheduleTerminalReadiness,
    publishSessionReadiness,
    publishDownloadReadiness,
    waitForBrowserStartup,
  };
}
