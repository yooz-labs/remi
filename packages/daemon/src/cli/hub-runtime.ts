import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HarnessId } from '@remi/shared';
import {
  type MachineDescriptor,
  type UnlockedIdentity,
  boundedEscape,
  createDaemonUpdateAvailable,
  errorToString,
  isEncrypted,
  relayV2,
  unlockIdentity,
} from '@remi/shared';
import type { ProfileLimitWait } from '@remi/shared';
import type { ConfigReadRequestMessage } from '@remi/shared';
import type { ConfigWriteRequestMessage } from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared';
import type { TranscriptContentMessage } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import type { AdapterEvents } from '../adapters/connection-adapter.ts';
import { TelegramAdapter, WebSocketAdapter } from '../adapters/index.ts';
import type { WebSocketAdapterConfig } from '../adapters/websocket-adapter.ts';
import { Authenticator } from '../auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../auth/capability-token.ts';
import { IdentityStore } from '../auth/identity-store.ts';
import type { LoadedConfig } from '../config/config.ts';
import type { RemiConfig } from '../config/config.ts';
import { loadDaemonTls } from '../config/daemon-tls.ts';
import {
  CONFIG_PATH,
  DEFAULT_CONFIG,
  applyEnvOverrides,
  loadConfigWithNotices,
} from '../config/index.ts';
import { configPathForDisplay, isRemiHomeOverridden } from '../config/remi-home.ts';
import type { HarnessRegistry } from '../harness/registry.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { Harness } from '../harness/types.ts';
import { REMI_REGISTERED_HOOK_EVENTS } from '../hooks/hook-types.ts';
import type { StopHookInput } from '../hooks/hook-types.ts';
import { HookConfigManager, HookServer } from '../hooks/index.ts';
import type { LaunchFrame } from '../mcp/child-channel.ts';
import {
  ClaudeInputView,
  type IpcPort,
  awaitLaunchFrame,
  refuseLaunch,
  workerLaunchRefusal,
} from '../mcp/delegated-session.ts';
import type { DelegatedSession } from '../mcp/delegated-session.ts';
import type { SubagentHub } from '../mcp/subagent-hub.ts';
import { mdnsSuppression, mdnsSuppressionMessage } from '../mdns/advertise-decision.ts';
import type { MdnsPublisher } from '../mdns/mdns-publisher.ts';
import type { ChatMediaService } from '../media/service.ts';
import {
  LocalPushForwardService,
  localHubPushForwarder,
} from '../notifications/local-push-forward.ts';
import { drainPushDeliveries } from '../notifications/notification-dispatcher.ts';
import { NotificationHostService } from '../notifications/notification-host-service.ts';
import type { SecurePushContexts } from '../notifications/secure-push-contexts.ts';
import type { SecurePushRuntime } from '../notifications/secure-push-contexts.ts';
import { SecurePushService, initFailureClass } from '../notifications/secure-push-service.ts';
import { SecurePushStore } from '../notifications/secure-push-store.ts';
import { SecurePushTransport } from '../notifications/secure-push-transport.ts';
import type { TurnTimer } from '../notifications/turn-timer.ts';
import type { AwakeWiring } from '../power/awake-wiring.ts';
import { Level2Controller } from '../power/level2-controller.ts';
import { SudoPmsetSwitch } from '../power/level2-switch.ts';
import { batteryReadingOptions } from '../power/readings/battery.ts';
import { currentProfilesStrict } from '../profiles/current-profiles.ts';
import type { Profile } from '../profiles/profile-config.ts';
import { composerCatalogOwner, createSessionChoices } from '../profiles/session-choices.ts';
import type { RemotePolicyScope } from '../profiles/session-owner.ts';
import type { ProfileSidecar } from '../profiles/session-owner.ts';
import type { PTYSession } from '../pty/pty-session.ts';
import { HubRelay } from '../remote/hub-relay.ts';
import { NativeAnswerLedger } from '../remote/native-answer-ledger.ts';
import { relaySecurePushAudience } from '../remote/relay-url.ts';
import { DEFAULT_PORT_RANGE } from '../session/index.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import { readAwakeHold } from '../session/session-registry-file.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { AwakeHoldObservation } from '../session/session-registry-file.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import type { SessionStore } from '../session/session-store.ts';
import { withInterprocessFileLock } from '../storage/interprocess-file-lock.ts';
import type { TerminalCaptureHost } from '../terminal/capture-host.ts';
import { TerminalViewService } from '../terminal/view-service.ts';
import type { TranscriptDiscovery } from '../transcript/transcript-discovery.ts';
import type { TranscriptWatcher } from '../transcript/transcript-watcher.ts';
import { BrowserLinkService } from '../tunnel/browser-link-service.ts';
import type { BrowserLinkSessionHost } from '../tunnel/browser-link-session-host.ts';
import type { FileDownloadSessionHost } from '../tunnel/file-download-session-host.ts';
import { ImageInsertionCoordinator } from '../tunnel/image-insertion-coordinator.ts';
import { ImageStagingService } from '../tunnel/image-staging-service.ts';
import type { ParsedArgs } from './arg-parser.ts';
import { detectAutostartState } from './autostart-state.ts';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from './capabilities.ts';
import { PID_FILE, readPidFileLive } from './daemon-manager.ts';
import { SessionComposerService } from './handlers/composer-events.ts';
import type { InputHandlers } from './handlers/input-events.ts';
import { createKeepAwakeHttp } from './handlers/keep-awake-http.ts';
import type { PromptUpDeps } from './handlers/prompt-up.ts';
import type { PtyMessageFanout } from './handlers/pty-message-fanout.ts';
import {
  buildSessionList,
  visibleLivePorts as filterVisibleLivePorts,
} from './handlers/session-list-entries.ts';
import type { SubagentBoardFields } from './handlers/session-list-entries.ts';
import { StructuredChatService } from './handlers/structured-chat-events.ts';
import type { BoardDelegation } from './handlers/subagent-board-events.ts';
import { SubagentControlService } from './handlers/subagent-control-events.ts';
import type { SubagentControlTarget } from './handlers/subagent-control-events.ts';
import { permissionHoldPolicy } from './hold-policy.ts';
import { HubClientTracker, summarizeLevel1 } from './hub-client-tracker.ts';
import { buildVisibleHubQuestionCensus } from './hub-question-census.ts';
import { isSessionLaunch } from './launch-harness.ts';
import {
  type LiveSessionsCollectResult,
  startLiveSessionsWatcher,
} from './live-sessions-watcher.ts';
import { writeToLog } from './log-file.ts';
import {
  LOG_GUARD_INTERVAL_MS,
  LOG_KEEP,
  LOG_MAX_BYTES,
  guardLogFiles,
  planStdioLogGuard,
} from './log-rotation.ts';
import { log, logError } from './logger.ts';
import { defaultMachineName, machineIdForKey } from './machine.ts';
import type { probeDaemonSessionPort } from './session-port-probes.ts';
import type { startSessionPort } from './session-port-start.ts';
import { getPrimarySessionId, setPrimarySessionId } from './session-state.ts';
import type { StatusBar } from './status-bar.ts';
import type { RemiStatus } from './status-writer.ts';
import { installStatusLineForLaunch } from './statusline-installer.ts';
import type { SuspendHandlerController } from './suspend-handler.ts';
import type { TtyRawOutput } from './tty-raw-output.ts';
import { isRemiBinaryPath, startUpdateWatcher } from './update-watcher.ts';
import type { UpdateWatcher } from './update-watcher.ts';

interface ReadNetworkConfigDeps {
  readonly REMI_DIR: string;
  readonly startupStatus: { STATUS_FILE: string };
  readonly bindHost: string;
  readonly cliAuth: boolean | undefined;
  readonly cliDaemonMode: boolean;
  readonly cliPort: number | undefined;
  readonly headless: boolean;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly loadedConfig: LoadedConfig;
  readonly remiConfig: RemiConfig;
  readonly serveMode: boolean;
}

export async function readNetworkConfig(deps: ReadNetworkConfigDeps) {
  const {
    bindHost,
    cliAuth,
    cliDaemonMode,
    cliPort,
    headless,
    liveSessionsRegistry,
    loadedConfig,
    remiConfig,
    serveMode,
  } = deps;

  // Every read-only / remote-client subcommand (ls, recent, kill, detach, attach,
  // code, start/stop/status/logs, keys, autostart, --host remote-new) has already
  // exited above. Everything past this point boots a daemon or a local wrapper
  // session, both of which construct a TranscriptBinder via setupHookBridge.
  //
  // `transcript_binder_enabled` is a deprecated kill-switch (#470): the old
  // hook-binding path it used to select back to has been deleted, so setting it
  // false has no effect on behavior anymore — warn so an operator relying on it
  // as an escape hatch notices instead of silently getting drive mode anyway.
  // Gated here (not earlier) so read-only client invocations, which never touch
  // the binder, don't get spammed with a warning about it.
  if (!remiConfig.features.transcript_binder_enabled) {
    logError(
      '[Config] transcript_binder_enabled=false is deprecated and has no effect: the old hook-binding path it used to restore was deleted in #470. The TranscriptBinder always drives session binding now.',
    );
  }

  // Refuse before even probing a port. Use the same loopback classification as
  // identity startup and mDNS so the headless refusal cannot diverge from them.
  const isLocalhostBind =
    bindHost === 'localhost' || bindHost === '127.0.0.1' || bindHost === '::1';
  const authEnabled = cliAuth ?? remiConfig.auth.enabled !== false;
  if (headless && !authEnabled && !isLocalhostBind) {
    console.error(
      'Headless non-loopback hubs require Ed25519 authentication. Remove --no-auth and set auth.enabled = "auto" if disabled in config.',
    );
    process.exit(2);
  }

  let daemonTls: ReturnType<typeof loadDaemonTls>;
  try {
    daemonTls = loadDaemonTls(remiConfig.daemon.tls, CONFIG_PATH);
  } catch {
    console.error('TLS_CONFIG_INVALID: cannot load configured TLS files.');
    process.exit(1);
  }
  const publicWsScheme: 'ws' | 'wss' = daemonTls ? 'wss' : 'ws';
  // Startup-only pane gates (#1641, #1313): SIGUSR1 config reload never toggles them mid-run.
  const terminalViewEnabled = remiConfig.daemon.panes?.terminal_view === true;
  const nativeImagesEnabled = remiConfig.daemon.panes?.native_images === true;

  // ---------------------------------------------------------------------------
  // Config (merge: CLI flags > env vars > config file > built-in defaults)
  // ---------------------------------------------------------------------------
  const portExplicitlySet = !!(cliPort || process.env['REMI_PORT']);
  let PORT = cliPort || (process.env['REMI_PORT'] ? Number.parseInt(process.env['REMI_PORT']) : 0);
  // REMI_PORT selects a session port, but its config override must not turn that
  // same value into the hub reservation. Hub startup still uses the override.
  const hubBasePort = serveMode
    ? remiConfig.daemon.base_port
    : loadedConfig.config.daemon.base_port;

  // Auto-select port if not explicitly set
  if (!portExplicitlySet) {
    const autoPort = await liveSessionsRegistry.findAvailablePort(
      remiConfig.daemon.base_port,
      remiConfig.daemon.port_range,
      bindHost,
      serveMode ? [] : [hubBasePort],
    );
    if (autoPort === null) {
      const rangeEnd = remiConfig.daemon.base_port + remiConfig.daemon.port_range - 1;
      console.error(
        `All remi ports in range ${remiConfig.daemon.base_port}-${rangeEnd} are in use.`,
      );
      console.error('Use --port to specify a different port, or stop an existing remi session.');
      process.exit(1);
    }
    PORT = autoPort;
  }
  if (!serveMode && PORT === hubBasePort) {
    console.error(`Port ${hubBasePort} is reserved for the remi hub.`);
    process.exit(1);
  }

  // Status files are per-port for wrappers and session daemons.
  deps.startupStatus.STATUS_FILE = path.join(deps.REMI_DIR, `status-${PORT}.json`);

  const TELEGRAM_TOKEN = remiConfig.telegram.bot_token || undefined;
  // Telegram disabled: multi-daemon 409 conflicts (issue #285). Re-enable when addressed.
  const TELEGRAM_ENABLED = false;
  if (TELEGRAM_TOKEN) {
    console.warn(
      '[Telegram] Telegram notifications are currently disabled (multi-daemon conflict)',
    );
  }
  const TELEGRAM_AUTHORIZED_CHAT_IDS = [...remiConfig.telegram.authorized_chat_ids];
  const TELEGRAM_AUTHORIZED_USER_IDS = [...remiConfig.telegram.authorized_user_ids];

  // ---------------------------------------------------------------------------
  // SIGTSTP / Ctrl+Z handling.
  //
  // Wrapper mode (`remi <args>`): the wrapper installs `cli/suspend-handler.ts`
  // later, after the PTY is up. That handler tears down raw mode and self-sends
  // SIGSTOP for a real shell-job suspend.
  //
  // Daemon mode (`remi daemon`): we MUST never let the daemon suspend itself.
  // If a foreground daemon receives `kill -TSTP <pid>` (or the controlling
  // terminal sends SIGTSTP for any reason), the kernel default would stop the
  // process, dropping every WebSocket client and halting APNS push. We install
  // an unconditional no-op listener here so the kernel default never fires.
  // REGRESSION GUARD (PR #364 review): a previous refactor deleted this
  // listener and only installed the wrapper-mode handler; foreground `remi
  // daemon` then suspended on `kill -TSTP`. Do not remove this without
  // replacing it with an equivalent guard.
  //
  // Other non-wrapper invocations (`remi ls`, `remi attach`, etc.) are
  // short-lived clients where the kernel default for SIGTSTP is acceptable.
  // ---------------------------------------------------------------------------
  if (cliDaemonMode) {
    process.on('SIGTSTP', () => {
      // Intentionally ignored. The daemon must remain running to serve remote
      // clients; suspending it would drop WebSocket sessions and APNS pushes.
      writeToLog('[signal] SIGTSTP received and ignored (daemon must not suspend)');
    });
  }
  return {
    get PORT() {
      return PORT;
    },
    set PORT(value: number) {
      PORT = value;
    },
    authEnabled,
    isLocalhostBind,
    nativeImagesEnabled,
    daemonTls,
    terminalViewEnabled,
    TELEGRAM_ENABLED,
    TELEGRAM_TOKEN,
    TELEGRAM_AUTHORIZED_CHAT_IDS,
    TELEGRAM_AUTHORIZED_USER_IDS,
    portExplicitlySet,
    hubBasePort,
    publicWsScheme,
  };
}

export interface HookLifecycle {
  // The listener assigns the port when it starts.
  HOOK_PORT: number;
  hookServer: HookServer | null;
  hookConfigManager: HookConfigManager | null;
}

export function createHookLifecycle(): HookLifecycle {
  return { HOOK_PORT: 0, hookServer: null, hookConfigManager: null };
}

export function createHubKeepAwake(
  serveMode: boolean,
  settings: RemiConfig['awake'],
  warnings: readonly string[],
  home: string,
  registry: SessionRegistryFile,
) {
  if (!serveMode || process.platform !== 'darwin' || process.env['REMI_SPAWNED_CHILD'] === '1') {
    return undefined;
  }

  const readingOptions = batteryReadingOptions(settings);
  const controller = new Level2Controller({
    settings,
    remiHome: home,
    registry,
    readingOptions,
    powerSwitch: new SudoPmsetSwitch(settings, undefined, readingOptions),
    log,
  });
  return { controller, http: createKeepAwakeHttp(controller, settings, warnings, log) };
}

type HubKeepAwake = ReturnType<typeof createHubKeepAwake>;

function removeOwnHubPid(): void {
  try {
    if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logError(`[Hub] Failed to clean up PID file: ${errorToString(err)}`);
    }
  }
}

function claimHubPid(): void {
  let foreignPid: number | null;
  try {
    // Serialize stale PID recovery between competing hubs before either can touch a power lease.
    foreignPid = withInterprocessFileLock(PID_FILE, () => {
      const pid = readPidFileLive();
      if (pid === null) fs.writeFileSync(PID_FILE, String(process.pid), { flag: 'wx' });
      return pid;
    });
  } catch (err) {
    throw new Error(`Failed to write hub PID file: ${errorToString(err)}`);
  }
  if (foreignPid !== null) {
    throw new Error(`Hub already running (PID ${foreignPid}). Use \`remi status\`.`);
  }
}

interface RegisterExitCleanupDeps {
  readonly hubKeepAwake: HubKeepAwake;
  readonly serveMode: boolean;
  readonly awakeWiring: AwakeWiring;
  readonly harnessId: HarnessId;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly outerRawOutput: TtyRawOutput;
  readonly hooks: { readonly hookConfigManager: HookConfigManager | null };
}

export function registerExitCleanup(deps: RegisterExitCleanupDeps) {
  const { awakeWiring, harnessId, harnessSessions, outerRawOutput } = deps;

  // Best-effort synchronous cleanup on any exit path. SIGINT/SIGTERM already
  // run the async cleanup() which calls hookConfigManager.uninstall(); this
  // handler is the last line of defense for `process.exit()` calls and
  // uncaught exceptions, so a daemon that crashes does not leave stale
  // hook URLs in `.claude/settings.local.json` that gate Claude Code
  // (issue #203). SIGKILL still leaves entries by definition; the next
  // startup's purgeStaleHooks recovers from that.
  process.on('exit', () => {
    deps.hubKeepAwake?.controller.shutdownSync();
    if (deps.serveMode) removeOwnHubPid();
    outerRawOutput.restore();
    awakeWiring.disposeAll();
    if (deps.hooks.hookConfigManager) {
      deps.hooks.hookConfigManager.uninstallSync();
    }
    if (harnessId === 'agy') {
      for (const session of harnessSessions.values()) {
        session.dispose();
      }
    }
  });
}

interface CreateNetworkObserversDeps {
  readonly authEnabled: boolean;
  readonly bindHost: string;
  readonly bindingStore: SessionBindingStore;
  readonly cliNoMdns: boolean;
  readonly currentProfileLimitWait: (
    id: string,
    profile: string,
    binding: string,
  ) => ProfileLimitWait | undefined;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly harness: Harness;
  readonly isLocalhostBind: boolean;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly registry: AdapterRegistry;
  readonly REMI_VERSION: string;
  readonly remiConfig: RemiConfig;
  readonly remotePolicy: RemotePolicyScope;
  readonly selectedProfile: Profile | undefined;
  readonly serveMode: boolean;
  readonly serverFingerprint: string | undefined;
  readonly sessionAcceptsChat: (sessionId: string) => boolean | undefined;
  readonly sessionChatModeFor: (
    sessionId: string,
  ) => 'pty_guarded' | 'structured' | 'read_only' | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly subagentBoardFor: (sessionId: string) => SubagentBoardFields | undefined;
  readonly transcriptDiscovery: TranscriptDiscovery;
  readonly network: { readonly PORT: number };
  readonly endpoints: { readonly composerService: SessionComposerService | undefined };
}

export function createNetworkObservers(deps: CreateNetworkObserversDeps) {
  const {
    authEnabled,
    bindHost,
    bindingStore,
    cliNoMdns,
    daemonTls,
    liveSessionsRegistry,
    machineDescriptor,
    REMI_VERSION,
    remiConfig,
    remotePolicy,
    selectedProfile,
    serveMode,
    sessionAcceptsChat,
    sessionChatModeFor,
    sessionRegistry,
    sessionStore,
    subagentBoardFor,
    transcriptDiscovery,
  } = deps;

  const observers: {
    updateWatcher: UpdateWatcher | null;
    mdnsPublisher: MdnsPublisher | null;
    liveSessionsWatcherCloser: (() => void) | null;
  } = {
    updateWatcher: null,
    mdnsPublisher: null,
    liveSessionsWatcherCloser: null,
  };

  /**
   * Start the on-disk binary watcher. Idempotent — repeated calls are no-ops.
   * Polls every 60s; on the first detected change, broadcasts a single
   * `daemon_update_available` to every attached client and stops itself.
   *
   * Skips activation when `process.execPath` does not look like the compiled
   * remi binary. `bun run packages/daemon/src/cli.ts` (dev) or an npm-wrapper
   * install that invokes a runtime (bun, node) directly would otherwise have
   * the watcher tracking the runtime instead of remi — and a `brew upgrade
   * bun` would silently misfire as "remi update available". The guard mirrors
   * `daemon-manager.ts`'s existing endsWith('/remi') convention. Issue #287
   * review (PR #370).
   */
  function startBinaryUpdateWatcher(): void {
    if (observers.updateWatcher) return;
    const execPath = process.execPath;
    if (!isRemiBinaryPath(execPath)) {
      log(`[update] Watcher disabled: execPath ${execPath} is not the remi binary`);
      return;
    }
    observers.updateWatcher = startUpdateWatcher({
      binaryPath: execPath,
      intervalMs: 60_000,
      onUpdateDetected: () => {
        log(`[update] Newer remi binary detected at ${execPath}; notifying clients`);
        try {
          deps.registry.broadcast(createDaemonUpdateAvailable(REMI_VERSION, execPath));
        } catch (err) {
          logError(`[update] broadcast failed: ${errorToString(err)}`);
        }
      },
      onError: (err) => logError(`[update] ${err.message}`),
    });
  }

  /**
   * Build the payload for the live-sessions watcher's `collect()` (#542): the
   * daemon's currently known sessions plus any newly-seen sibling ports. Shared
   * by both daemon and wrapper mode so a new sibling starting up is broadcast
   * to connected clients either way -- daemon mode never did this before #542.
   * Reads `PORT`, `sessionRegistry`, `bindingStore`, `transcriptDiscovery`,
   * `harness` and `liveSessionsRegistry` at CALL time (not closure-capture time),
   * so it always reflects the finalized port and current session state. The
   * entries come from `buildSessionList`, the request path's builder (#1274).
   */
  function collectLiveSessionsUpdate(): LiveSessionsCollectResult | null {
    return remotePolicy.run(collectLiveSessionsUpdateInScope);
  }

  function collectLiveSessionsUpdateInScope(): LiveSessionsCollectResult | null {
    const newPorts = visibleLivePorts().filter((p) => p !== deps.network.PORT);
    if (newPorts.length === 0) return null;
    // The same entries a session_list_request gets, harness identity included (#1274).
    const { own, external } = buildSessionList(
      {
        sessionRegistry,
        bindingStore,
        transcriptDiscovery,
        harness: deps.harness,
        profiles: remotePolicy.profiles,
        sidecar: remotePolicy.sidecar,
        profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
        limitWait: deps.currentProfileLimitWait,
        acceptsTypedChat: sessionAcceptsChat,
        chatMode: sessionChatModeFor,
        composer: (id) => deps.endpoints.composerService?.supportOf(id),
        subagentBoard: subagentBoardFor,
        withholdTranscriptPaths: selectedProfile !== undefined,
      },
      true,
    );
    return { sessions: [...own, ...external], newPorts, machine: machineDescriptor() };
  }

  function visibleLivePorts(): number[] {
    return filterVisibleLivePorts({
      listLive: () => liveSessionsRegistry.listLive(),
      profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
      profiles: remotePolicy.profiles,
      sidecar: remotePolicy.sidecar,
    });
  }

  async function startMdnsIfNeeded(logFn: (msg: string) => void): Promise<MdnsPublisher | null> {
    // #1051: say WHICH condition suppressed it. This used to be a bare
    // `return null` while every other exit from this function logged, and since
    // #880 moved the bind default to loopback it became the path every stock
    // install takes -- so the daemon silently stopped being discoverable and
    // nothing in its own output said why.
    const suppression = mdnsSuppression({
      tlsConfigured: daemonTls !== undefined,
      cliNoMdns,
      configMdns: remiConfig.network.mdns,
      isLocalhostBind: deps.isLocalhostBind,
      bindHost,
    });
    if (suppression !== null) {
      logFn(mdnsSuppressionMessage(suppression));
      return null;
    }
    try {
      const { MdnsPublisher } = await import('../mdns/mdns-publisher.ts');
      const publisher = new MdnsPublisher({
        port: deps.network.PORT,
        version: REMI_VERSION,
        authEnabled,
        fingerprint: deps.serverFingerprint,
        role: serveMode ? 'hub' : 'session',
      });
      await publisher.start();
      logFn('[mDNS] Advertising on local network');
      return publisher;
    } catch (err) {
      const msg = errorToString(err);
      logFn(`[mDNS] Failed to start: ${msg}. Network discovery disabled.`);
      return null;
    }
  }
  return Object.assign(observers, {
    visibleLivePorts,
    startMdnsIfNeeded,
    startBinaryUpdateWatcher,
    collectLiveSessionsUpdate,
  });
}

interface CreateHubCensusDeps {
  readonly configEventHandlers: {
    capabilitiesFor: (connectionId: string) => readonly string[];
    isKeepAwakeEligible: (connectionId: string) => boolean;
    onConfigRequest: (
      connectionId: string,
      request: ConfigReadRequestMessage | ConfigWriteRequestMessage,
    ) => Promise<void>;
  } | null;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly registry: AdapterRegistry;
  readonly REMI_VERSION: string;
  readonly remotePolicy: RemotePolicyScope;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly serveMode: boolean;
  readonly sessionStore: SessionStore;
}

export function createHubCensus(deps: CreateHubCensusDeps) {
  const {
    configEventHandlers,
    liveSessionsRegistry,
    registry,
    REMI_VERSION,
    remotePolicy,
    sendToConnection,
    serveMode,
    sessionStore,
  } = deps;

  // Hub client census (#650): hub-mode only. The tracker classifies every
  // protocol connection (local/remote/excluded) and drives the `hub_status`
  // broadcast behind the menu-bar icon. Session daemons and wrappers leave it
  // null, so the connection hooks below are no-ops outside `remi serve`.
  const hubClientTracker: HubClientTracker | null = serveMode
    ? new HubClientTracker({
        send: (connectionId, message) => {
          sendToConnection(connectionId, message);
        },
        broadcast: (message) => registry.broadcast(message),
        // All WebSocket clients, including loopback and relay, share this filtered census (#1833).
        getCensus: () =>
          remotePolicy.run(() =>
            buildVisibleHubQuestionCensus(liveSessionsRegistry.listLive(), {
              profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
              profiles: remotePolicy.profiles,
              sidecar: remotePolicy.sidecar,
            }),
          ),
        // Re-checked on every census build/change-check (#788): a cheap fs
        // stat, cheap enough to not bother caching across calls.
        getAutostartState: () => detectAutostartState(process.platform, os.homedir()),
        hubVersion: REMI_VERSION,
        // #1805 MH4: level 1 for the connections the hub listed `keep_awake_status` for.
        ...(configEventHandlers && {
          keepAwake: {
            isEligible: configEventHandlers.isKeepAwakeEligible,
            read: () => {
              const now = Date.now();
              let level1: boolean | null;
              try {
                level1 = loadConfigWithNotices(CONFIG_PATH).config.awake.level1;
              } catch {
                level1 = null;
              }
              return summarizeLevel1(
                liveSessionsRegistry
                  .listLive({ includeAwakeOnly: true })
                  .map((entry) => readAwakeHold(entry, now)),
                process.platform,
                level1,
              );
            },
          },
        }),
      })
    : null;
  return { hubClientTracker };
}

interface InitializeNetworkIdentityDeps {
  readonly authEnabled: boolean;
  readonly bindHost: string;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly harnessRegistry: HarnessRegistry;
  readonly isLocalhostBind: boolean;
  readonly pushLeaseMs: number;
  readonly REMI_DIR: string;
  readonly REMI_VERSION: string;
  readonly serveMode: boolean;
}

export async function initializeNetworkIdentity(deps: InitializeNetworkIdentityDeps) {
  const {
    authEnabled,
    bindHost,
    daemonTls,
    harnessRegistry,
    isLocalhostBind,
    pushLeaseMs,
    REMI_DIR,
    REMI_VERSION,
    serveMode,
  } = deps;

  // ---------------------------------------------------------------------------
  // #873: auth defaults on for every bind. Only explicit false/--no-auth
  // disables it with a visible warning; local capability admission is separate.
  // ---------------------------------------------------------------------------
  // `bindHost` is declared near the CLI flags above, not here: port
  // auto-selection probes with it long before this point (#880).

  // Local capability token (#869). Created on first run with mode 0600 so the
  // CLI can prove it is a local client without an identity handshake (#873). Generated
  // unconditionally, so that turning
  // the flag on later never has to also create a secret mid-flight.
  //
  // NOT fatal if it cannot be written. An unwritable `~/.remi` is a broken
  // environment and the daemon says so a few lines later when the PID file
  // fails, which is the more useful error; dying here would replace it with a
  // worse one. Running with no token fails CLOSED: `capabilityTokenMatches`
  // rejects an empty expected value, so nobody is admitted by this path and
  // local clients fall back to the Ed25519 challenge.
  let localCapabilityToken = '';
  try {
    localCapabilityToken = loadOrCreateCapabilityToken(undefined, logError);
  } catch (err) {
    if (daemonTls) {
      console.error('TLS_LOCAL_CONTROL_UNAVAILABLE: cannot initialize local control.');
      process.exit(1);
    }
    logError(
      `[capability] could not create the local capability token: ${errorToString(err)}. Local clients will be challenged instead.`,
    );
  }
  if (daemonTls && !localCapabilityToken) {
    console.error('TLS_LOCAL_CONTROL_UNAVAILABLE: cannot initialize local control.');
    process.exit(1);
  }
  let authenticator: Authenticator | undefined;
  /** Stable machine identity for the hub-owned v2 room. */
  let relayIdentity: UnlockedIdentity | undefined;
  let machineId: string | undefined;
  /** One current snapshot; initialized only with an authenticated per-home identity (#1234). */
  function machineDescriptor(): MachineDescriptor | undefined {
    if (machineId === undefined) return undefined;
    return {
      id: machineId,
      name: defaultMachineName(),
      platform: process.platform,
      remiVersion: REMI_VERSION,
      harnesses: harnessRegistry.available(),
      capabilities: [...DAEMON_CAPABILITIES, ...(serveMode ? HUB_CAPABILITIES : [])],
    };
  }
  const relayTrust = new IdentityStore();
  const relayChildAuthority = new SecurePushStore(REMI_DIR, relayTrust, 64, {
    leaseMs: pushLeaseMs,
  });
  let hubRelay: HubRelay | undefined;
  const localRelayControl = serveMode
    ? {
        open: (id: string, send: (text: string) => void) => {
          if (hubRelay) hubRelay.open(id, send);
          else send(JSON.stringify({ t: 'error', error: 'RELAY_NOT_READY' }));
        },
        message: (id: string, text: string) => hubRelay?.message(id, text),
        close: (id: string) => hubRelay?.close(id),
      }
    : undefined;
  let serverFingerprint: string | undefined;

  if (authEnabled) {
    const identityStore = new IdentityStore();

    if (!identityStore.exists()) {
      console.log('No identity found. Generating new Ed25519 keypair...');
      try {
        const newIdentity = await identityStore.generate(undefined, false);
        console.log(`Identity created (fingerprint: ${newIdentity.fingerprint})`);
      } catch (err) {
        const detail = errorToString(err);
        console.error(`Failed to auto-generate identity: ${detail}`);
        console.error('Check permissions on ~/.remi or generate manually with "remi keygen".');
        process.exit(1);
      }
    }

    const storedIdentity = identityStore.load();
    if (!storedIdentity) {
      console.error('Identity file is empty. Run "remi keygen --force" to regenerate.');
      process.exit(1);
    }

    let unlockedIdentity: UnlockedIdentity;

    if (isEncrypted(storedIdentity)) {
      // Encrypted identity: use REMI_PASSPHRASE env var or prompt
      const envPassphrase = process.env['REMI_PASSPHRASE'];
      let passphrase: string;

      if (envPassphrase) {
        passphrase = envPassphrase;
      } else {
        const { promptPassphrase } = await import('./prompt-passphrase.ts');
        passphrase = await promptPassphrase('Passphrase to unlock identity');
      }

      try {
        unlockedIdentity = await unlockIdentity(storedIdentity, passphrase);
      } catch (err) {
        const detail = errorToString(err);
        console.error(`Failed to unlock identity: ${detail}`);
        console.error('Wrong passphrase?');
        process.exit(1);
      }
    } else {
      // Unencrypted identity: unlock instantly
      try {
        unlockedIdentity = await unlockIdentity(storedIdentity);
      } catch (err) {
        const detail = errorToString(err);
        console.error(`Failed to unlock identity: ${detail}`);
        console.error('Identity file may be corrupt. Run "remi keygen --force" to regenerate.');
        process.exit(1);
      }
    }

    authenticator = new Authenticator({ identity: unlockedIdentity, identityStore });
    relayIdentity = unlockedIdentity;
    machineId = await machineIdForKey(
      new Uint8Array(Buffer.from(unlockedIdentity.publicKeyRaw, 'base64')),
    );
    serverFingerprint = storedIdentity.fingerprint;
    console.log(
      `Authentication enabled (fingerprint: ${serverFingerprint}, unknown keys require local approval)`,
    );
  } else {
    if (!isLocalhostBind) {
      // #880. This is the ONLY signal an install that pre-dates the loopback
      // default gets: `remi config init` materialized `bind = "0.0.0.0"` into
      // config.toml, a value on disk beats a changed default, and nothing about
      // their setup breaks to make them look. So it names the exact remedy rather
      // than only describing the state.
      //
      // `console.error`, NOT `logError`, and that is load-bearing. A first draft
      // used `logError` "because console.warn is dropped in wrapper mode
      // (#1043)". That reasoning is backwards: in wrapper mode `logError` routes
      // to `writeToLog`, a no-op until `startLogFileSession`, which runs ~490
      // lines below this point -- so the message went nowhere, while the
      // `console.warn` it replaced reached the terminal.
      //
      // SCOPE that correctly, because a second review round caught the fix's own
      // comment overstating it. Wrapper mode is NOT simply "the default": line
      // ~325 is `cliDaemonMode = parsedArgs.daemonMode || serveMode`, so `remi
      // serve` -- the LaunchAgent/systemd entrypoint, and the long-lived install
      // most likely to carry a materialized `0.0.0.0` -- already took the
      // console branch and printed both lines either way. The regression was real
      // but confined to the plain-`remi` wrapper session path.
      //
      // At THIS point in module init the console is not yet redirected (the
      // overrides are installed alongside the log session, far below), so
      // `console.error` reaches the terminal in wrapper mode and stderr in daemon
      // mode -- both destinations a human sees.
      console.error(
        `WARNING: bound to ${bindHost} with authentication disabled. Any host that can reach this port can approve permission prompts and type into your Claude session.`,
      );
      console.error(
        `  Remedy: set daemon.bind = "${DEFAULT_CONFIG.daemon.bind}" in ${configPathForDisplay()} (the default since #880), or pass --auth to require authentication on this bind.`,
      );
    } else {
      console.error(
        'WARNING: authentication disabled. Any local process able to reach this port can approve permission prompts and type into your session. Use --auth to require proof of identity.',
      );
    }
  }
  return {
    machineDescriptor,
    serverFingerprint,
    localCapabilityToken,
    relayTrust,
    relayChildAuthority,
    authenticator,
    localRelayControl,
    relayIdentity,
    get hubRelay() {
      return hubRelay;
    },
    set hubRelay(value: HubRelay | undefined) {
      hubRelay = value;
    },
  };
}

interface EnsureLocalHubDeps {
  readonly cliDaemonMode: boolean;
  readonly cliHost: string | undefined;
  readonly cliPushSecret: string | undefined;
  readonly parsedArgs: ParsedArgs;
  readonly remiConfig: RemiConfig;
  readonly serveMode: boolean;
}

export async function ensureLocalHub(deps: EnsureLocalHubDeps) {
  const { cliDaemonMode, cliHost, cliPushSecret, parsedArgs, remiConfig, serveMode } = deps;

  // Only a local interactive session starts a hub. REMI_HOME is the existing
  // scratch-state override, and tests opt out through their preload.
  if (isSessionLaunch(parsedArgs) && !serveMode && !cliHost) {
    const legacyPolicy = {
      legacyEnabled: remiConfig.notifications.legacy_push_enabled,
      pushSecret: cliPushSecret,
    };
    if (cliDaemonMode) {
      const { noHubWarning, readLiveHub } = await import('./daemon-manager.ts');
      if (!readLiveHub()) console.error(noHubWarning(legacyPolicy));
    } else {
      const { ensureHubForSession } = await import('./hub-autostart.ts');
      await ensureHubForSession(
        remiConfig.daemon.hub_auto_start && !isRemiHomeOverridden(),
        legacyPolicy,
      );
    }
  }
}

interface RegisterNetworkAdaptersDeps {
  readonly authEnabled: boolean;
  readonly authenticator: Authenticator | undefined;
  readonly bindHost: string;
  readonly bindingStore: SessionBindingStore;
  readonly cliPushSecret: string | undefined;
  readonly cliSignalingUrl: string | undefined;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly harnessId: HarnessId;
  readonly harnessRegistry: HarnessRegistry;
  readonly remotePolicy: RemotePolicyScope;
  readonly sessionStore: SessionStore;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly hubRelay: HubRelay | undefined;
  readonly inputHandlers: InputHandlers;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly localCapabilityToken: string;
  readonly localRelayControl: WebSocketAdapterConfig['relayControl'];
  readonly hubKeepAwake: HubKeepAwake;
  readonly nativeImagesEnabled: boolean;
  readonly promptUpWiring: PromptUpDeps;
  readonly pushLeaseMs: number;
  readonly registry: AdapterRegistry;
  readonly relayChildAuthority: SecurePushStore;
  readonly relayIdentity: UnlockedIdentity | undefined;
  readonly relayTrust: IdentityStore;
  readonly relayWanted: boolean;
  readonly REMI_DIR: string;
  readonly remiConfig: RemiConfig;
  readonly securePushContexts: SecurePushContexts;
  readonly securePushRuntimes: Map<string, SecurePushRuntime>;
  readonly serveMode: boolean;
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
  readonly TELEGRAM_AUTHORIZED_CHAT_IDS: number[];
  readonly TELEGRAM_AUTHORIZED_USER_IDS: number[];
  readonly TELEGRAM_ENABLED: boolean;
  readonly TELEGRAM_TOKEN: string | undefined;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewEnabled: boolean;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly endpoints: {
    browserLinkService: BrowserLinkService | undefined;
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHost | undefined;
    imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
    imageStagingService: ImageStagingService | undefined;
    localPushForwardService: LocalPushForwardService | undefined;
    nativeAnswerLedger: NativeAnswerLedger | undefined;
    notificationHostService: NotificationHostService | undefined;
    structuredChatService: StructuredChatService | undefined;
    composerService: SessionComposerService | undefined;
  };
  readonly mayUploadImages: (connectionId: string) => boolean;
  readonly delegation: {
    readonly delegatedSession: DelegatedSession | null;
    subagentControlService: SubagentControlService | undefined;
  };
  readonly network: { readonly PORT: number };
  readonly securePush: { securePushService: SecurePushService | undefined };
  readonly eventRouting: { sharedEvents: Partial<AdapterEvents> };
}

export async function registerNetworkAdapters(deps: RegisterNetworkAdaptersDeps) {
  const {
    authEnabled,
    authenticator,
    bindHost,
    bindingStore,
    cliPushSecret,
    cliSignalingUrl,
    daemonTls,
    harnessId,
    harnessSessions,
    inputHandlers,
    liveSessionsRegistry,
    localCapabilityToken,
    localRelayControl,
    nativeImagesEnabled,
    promptUpWiring,
    pushLeaseMs,
    registry,
    relayChildAuthority,
    relayIdentity,
    relayTrust,
    relayWanted,
    REMI_DIR,
    remiConfig,
    securePushContexts,
    securePushRuntimes,
    serveMode,
    sessionRegistry,
    subagentBoard,
    TELEGRAM_AUTHORIZED_CHAT_IDS,
    TELEGRAM_AUTHORIZED_USER_IDS,
    TELEGRAM_ENABLED,
    TELEGRAM_TOKEN,
    terminalCaptureHost,
    terminalViewEnabled,
    terminalViewService,
  } = deps;

  // ---------------------------------------------------------------------------
  // Create and register adapters
  // ---------------------------------------------------------------------------
  const websocketConfigFor = (port: number): Partial<WebSocketAdapterConfig> => ({
    port,
    host: bindHost,
    authenticator,
    allowedOrigins: remiConfig.daemon.allowed_origins,
    capabilityToken: localCapabilityToken,
    nativeImageIngressEnabled: nativeImagesEnabled && !serveMode && authEnabled,
    ...(localRelayControl && { relayControl: localRelayControl }),
    ...(deps.hubKeepAwake && { keepAwakeControl: deps.hubKeepAwake.http.handle }),
    ...(daemonTls && { tls: daemonTls, localControl: { home: REMI_DIR } }),
  });
  if (deps.endpoints.browserSessionHost) {
    deps.endpoints.browserLinkService = new BrowserLinkService({
      identityStore: relayTrust,
      sessions: sessionRegistry,
      bindings: bindingStore,
      directAdapter: () => {
        const adapter = registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
      producerContextFor: (id) => deps.endpoints.browserSessionHost?.contextFor(id) ?? null,
      relayAuthority: relayChildAuthority,
    });
  }
  if (
    deps.endpoints.fileDownloadSessionHost &&
    !(await deps.endpoints.fileDownloadSessionHost.open(relayTrust, relayChildAuthority))
  ) {
    const { onFileDownload: _unavailableFileDownload, ...ordinaryEvents } =
      deps.eventRouting.sharedEvents;
    deps.eventRouting.sharedEvents = ordinaryEvents;
    console.error('File downloads are unavailable on this host.');
  }
  terminalViewService.current = new TerminalViewService({
    identityStore: relayTrust,
    relayAuthority: relayChildAuthority,
    sessions: sessionRegistry,
    bindings: bindingStore,
    capture: terminalCaptureHost,
    directAdapter: () => {
      const adapter = registry.getAdapter('websocket');
      return adapter instanceof WebSocketAdapter ? adapter : undefined;
    },
    runtimeFor: (id) => harnessSessions.get(id),
    enabled: () => terminalViewEnabled && authEnabled,
    turnedOff: () => !terminalViewEnabled,
  });
  const wsAdapter = new WebSocketAdapter(
    websocketConfigFor(deps.network.PORT),
    deps.eventRouting.sharedEvents,
  );
  registry.register(wsAdapter);

  // Staged images need authentication and a harness whose messages carry them (#1170, ADR 0053).
  if (
    !serveMode &&
    authEnabled &&
    (harnessId === 'claude' || harnessId === 'codex') &&
    ((process.platform === 'darwin' && process.arch === 'arm64') ||
      (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)))
  ) {
    try {
      deps.endpoints.imageStagingService = await ImageStagingService.open({
        home: REMI_DIR,
        identityStore: relayTrust,
        sessionRegistry,
        bindingStore,
        directAdapter: () => {
          const adapter = registry.getAdapter('websocket');
          return adapter instanceof WebSocketAdapter ? adapter : undefined;
        },
        takesImages: (id) => harnessSessions.get(id)?.input?.takesImages === true,
        relayAuthority: relayChildAuthority,
      });
      // `image_insertion` stays what v0.9.x knows: Claude, over a signed direct connection.
      if (harnessId === 'claude')
        deps.endpoints.imageInsertionCoordinator = new ImageInsertionCoordinator(
          deps.endpoints.imageStagingService,
          (id) => promptUpWiring.promptUp(id) !== null,
        );
    } catch (error) {
      console.error(
        `Image uploads are unavailable on this host: ${boundedEscape(errorToString(error), 500)}`,
      );
    }
  }

  // M1: a delegated worker's human chat goes through its inbox, latch first.
  const humanChat = async <T>(
    effect: () => Promise<T>,
  ): Promise<T | { outcome: 'refused'; code: 'busy' }> => {
    const inbox = deps.delegation.delegatedSession?.inbox;
    if (!inbox) return effect();
    // A full inbox refuses `busy`, which is already one of each codec's outcomes.
    return inbox.runHuman(effect);
  };
  if (!serveMode) {
    const catalog = {
      profiles: deps.remotePolicy.profiles,
      sidecar: deps.remotePolicy.sidecar,
      sessions: deps.sessionStore,
    };
    deps.endpoints.composerService = new SessionComposerService({
      authEnabled,
      modelCatalog: {
        owner: (id, harness, conversation) =>
          composerCatalogOwner(catalog, id, harness, conversation),
        choices: createSessionChoices({
          ...catalog,
          harnesses: deps.harnessRegistry,
          live: liveSessionsRegistry,
        }),
      },
      identityStore: relayTrust,
      relayAuthority: relayChildAuthority,
      sessions: sessionRegistry,
      bindings: bindingStore,
      harnessFor: (id) => harnessSessions.get(id),
      directAdapter: () => {
        const adapter = registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
      images: () => deps.endpoints.imageStagingService,
      mayUpload: deps.mayUploadImages,
      humanChat,
    });
  }

  if (!serveMode && authEnabled && harnessId === 'codex') {
    deps.endpoints.structuredChatService = new StructuredChatService({
      identityStore: relayTrust,
      relayAuthority: relayChildAuthority,
      sessions: sessionRegistry,
      bindings: bindingStore,
      harnessFor: (id) => harnessSessions.get(id),
      directAdapter: () => {
        const adapter = registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
      humanChat,
    });
  }

  if (TELEGRAM_ENABLED && TELEGRAM_TOKEN) {
    const telegramAdapter = new TelegramAdapter(
      {
        token: TELEGRAM_TOKEN,
        defaultDirectory: process.cwd(),
        authorizedChatIds: TELEGRAM_AUTHORIZED_CHAT_IDS.length
          ? TELEGRAM_AUTHORIZED_CHAT_IDS
          : undefined,
        authorizedUserIds: TELEGRAM_AUTHORIZED_USER_IDS.length
          ? TELEGRAM_AUTHORIZED_USER_IDS
          : undefined,
      },
      deps.eventRouting.sharedEvents,
    );
    registry.register(telegramAdapter);
  }

  // Session children and wrappers never own a room. The hub starts it only after PID ownership.
  if (serveMode && relayWanted && !authenticator)
    console.error('Relay startup refused: enable authentication before using --relay.');
  if ((relayWanted || !serveMode) && relayIdentity) {
    const audience = relaySecurePushAudience(cliSignalingUrl ?? remiConfig.network.signaling_url);
    if (audience === null) {
      logError('[SecurePush] unsupported signaling URL; secure push requires a root origin');
    } else {
      try {
        const signer = await relayV2.signerFromKey(
          relayIdentity.privateKey,
          new Uint8Array(Buffer.from(relayIdentity.publicKeyRaw, 'base64')),
        );
        const store = new SecurePushStore(REMI_DIR, relayTrust, 64, { leaseMs: pushLeaseMs });
        // Sessions can delegate sealed submissions to the configured local hub
        // without inheriting its provider credential (#1679).
        const pushSecret = cliPushSecret?.trim();
        const forward =
          !serveMode && !pushSecret
            ? localHubPushForwarder({
                directory: REMI_DIR,
                registry: liveSessionsRegistry,
                port: () => deps.network.PORT,
                runtime: () => {
                  const id = getPrimarySessionId();
                  return id ? securePushRuntimes.get(id) : undefined;
                },
              })
            : undefined;
        const rid = Buffer.from(await relayV2.ridOf(signer.publicKey)).toString('hex');
        if (pushSecret || forward) {
          deps.securePush.securePushService = new SecurePushService({
            store,
            transport: new SecurePushTransport({
              store,
              signer,
              audience,
              ...(pushSecret ? { pushSecret } : {}),
              ...(forward ? { forward } : {}),
            }),
            contexts: securePushContexts,
            machinePublicKey: relayV2.b64u(signer.publicKey),
            rid,
            log: (outcome) => log(`[SecurePush] ${outcome}`),
          });
          if (serveMode && pushSecret)
            deps.endpoints.localPushForwardService = new LocalPushForwardService({
              subscriptions: store,
              registry: liveSessionsRegistry,
              audience,
              rid,
              machinePublicKey: relayV2.b64u(signer.publicKey),
              pushSecret,
              log: (outcome) => log(`[LocalPush] ${outcome}`),
            });
        } else {
          logError(
            '[SecurePush] disabled: set --push-secret or REMI_PUSH_SECRET to the Worker PUSH_SECRET',
          );
        }
        deps.endpoints.nativeAnswerLedger = new NativeAnswerLedger({
          store,
          contexts: securePushContexts,
          machinePublicKey: relayV2.b64u(signer.publicKey),
          rid: Buffer.from(await relayV2.ridOf(signer.publicKey)).toString('hex'),
          runtimeFor: (sessionId) => securePushRuntimes.get(sessionId),
          apply: inputHandlers.guardedAnswer,
        });
      } catch (error) {
        // The cause class only (a fixed code or an error type), never a message that could carry
        // key material or a path; without a service the hub refuses subscriptions (#1200, B5).
        logError(`[SecurePush] initialization refused (${initFailureClass(error)})`);
      }
    }
  }

  // A direct signature identifies the paired device; capability-only utility peers
  // cannot select another device or bootstrap a notification enrollment.
  if (serveMode && authenticator) {
    deps.endpoints.notificationHostService = new NotificationHostService({
      directory: REMI_DIR,
      trust: relayTrust,
      subscriptions: relayChildAuthority,
      relay: () => deps.hubRelay,
      senderReady: () => deps.securePush.securePushService !== undefined,
      relayUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
      client: (id) => {
        const adapter = registry.getAdapter('websocket');
        if (!(adapter instanceof WebSocketAdapter)) return null;
        const connection = adapter.getDirectConnection(id);
        const publicKey = connection?.connectionClientPublicKey;
        if (!connection || !publicKey || connection.connectionState !== 'connected') return null;
        return {
          publicKey,
          isCurrent: () =>
            adapter.getDirectConnection(id) === connection &&
            connection.connectionState === 'connected' &&
            connection.connectionClientPublicKey === publicKey,
        };
      },
    });
  }

  // M2: a session daemon with authentication serves remote takeover of its delegated worker; the
  // target is read per request, so a daemon that is not (or no longer) a worker refuses.
  if (!serveMode && authEnabled) {
    deps.delegation.subagentControlService = new SubagentControlService({
      identityStore: relayTrust,
      sessions: sessionRegistry,
      directAdapter: () => {
        const adapter = registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
      target: (sessionId) => subagentBoard.controlTarget(sessionId),
    });
  }
  return { websocketConfigFor };
}

interface CreateCleanupRunnerDeps {
  readonly hubKeepAwake: HubKeepAwake;
  readonly awakeWiring: AwakeWiring;
  readonly cancelOrphanTimeout: () => void;
  readonly cleanupStatusFile: () => void;
  readonly closeSecurePushRuntime: (
    sessionId: string,
    expected?: SecurePushRuntime | undefined,
  ) => Promise<void>;
  readonly disposeUsageRefresh: (sessionId: string) => void;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly hubClientTracker: HubClientTracker | null;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly outerRawOutput: TtyRawOutput;
  readonly pushLeaseTouchTimer: NodeJS.Timeout;
  readonly registry: AdapterRegistry;
  readonly retireSecurePushRuntime: (sessionId: string) => void;
  readonly securePushRuntimes: Map<string, SecurePushRuntime>;
  readonly sessionRegistry: SessionRegistry;
  readonly subagentHub: SubagentHub | null;
  readonly terminalCaptureHost: TerminalCaptureHost;
  readonly terminalViewService: { current?: TerminalViewService };
  readonly transcriptFallbackTimers: Map<string, NodeJS.Timeout>;
  readonly transcriptWatchers: Map<string, TranscriptWatcher>;
  readonly wrapperTerminal: {
    activeSuspendController: SuspendHandlerController | null;
    statusBar: StatusBar | null;
  };
  readonly endpoints: {
    readonly chatMediaService: ChatMediaService | undefined;
    readonly browserLinkService: BrowserLinkService | undefined;
    readonly browserSessionHost: BrowserLinkSessionHost | undefined;
    readonly fileDownloadSessionHost: FileDownloadSessionHost | undefined;
    readonly imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
    readonly imageStagingService: ImageStagingService | undefined;
    readonly structuredChatService: StructuredChatService | undefined;
    readonly composerService: SessionComposerService | undefined;
  };
  readonly delegation: {
    readonly delegatedSession: DelegatedSession | null;
    readonly subagentControlService: SubagentControlService | undefined;
  };
  readonly hooks: {
    hookConfigManager: HookConfigManager | null;
    hookServer: HookServer | null;
  };
  readonly networkObservers: {
    updateWatcher: UpdateWatcher | null;
    liveSessionsWatcherCloser: (() => void) | null;
    mdnsPublisher: MdnsPublisher | null;
  };
}

export function createCleanupRunner(deps: CreateCleanupRunnerDeps) {
  const {
    awakeWiring,
    cancelOrphanTimeout,
    cleanupStatusFile,
    closeSecurePushRuntime,
    disposeUsageRefresh,
    harnessSessions,
    liveSessionsRegistry,
    outerRawOutput,
    pushLeaseTouchTimer,
    registry,
    retireSecurePushRuntime,
    securePushRuntimes,
    sessionRegistry,
    terminalCaptureHost,
    terminalViewService,
    transcriptFallbackTimers,
    transcriptWatchers,
  } = deps;

  // ---------------------------------------------------------------------------
  // Cleanup helper
  // ---------------------------------------------------------------------------
  async function fatalTlsStartup(): Promise<never> {
    logError('TLS_START_FAILED: cannot start the configured secure listener.');
    try {
      await cleanup();
    } catch {
      logError('TLS_CLEANUP_FAILED: local state cleanup needs attention.');
    }
    process.exit(1);
  }

  let cleanupTask: Promise<void> | undefined;
  function cleanup(): Promise<void> {
    // Actual PTY exit can reenter cleanup; it must join the original task before process.exit.
    cleanupTask ??= performCleanup();
    return cleanupTask;
  }

  async function performCleanup(): Promise<void> {
    if (deps.hubKeepAwake) {
      deps.hubKeepAwake.http.close();
      try {
        // Start the power revert before any other drain can consume remi stop's 5 s.
        await deps.hubKeepAwake.controller.shutdown();
      } catch (err) {
        logError(`[Awake2] Shutdown failed: ${errorToString(err)}`);
      }
    }
    deps.endpoints.fileDownloadSessionHost?.cancelAll();
    deps.endpoints.browserSessionHost?.cancelAll();
    deps.endpoints.browserLinkService?.close();
    terminalViewService.current?.close();
    deps.endpoints.chatMediaService?.close();
    deps.endpoints.imageInsertionCoordinator?.close();
    deps.endpoints.structuredChatService?.close();
    deps.endpoints.composerService?.close();
    deps.delegation.subagentControlService?.close();
    deps.delegation.delegatedSession?.close('the session daemon is stopping');
    try {
      await deps.subagentHub?.stop();
    } catch {
      logError('[Subagents] cleanup failed');
    }
    if (deps.endpoints.imageStagingService && !(await deps.endpoints.imageStagingService.close()))
      logError('Image staging cleanup remains charged until process exit.');
    for (const sessionId of securePushRuntimes.keys()) retireSecurePushRuntime(sessionId);

    cancelOrphanTimeout();

    // Stop and clear the reserved-row status bar (#565) before the rest of
    // teardown so the terminal is left clean. No-op in daemon mode (null).
    deps.wrapperTerminal.activeSuspendController?.dispose();
    deps.wrapperTerminal.activeSuspendController = null;
    deps.wrapperTerminal.statusBar?.stop();
    deps.wrapperTerminal.statusBar = null;

    // Restore terminal state before shutting down
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // May already be restored
      }
    }
    outerRawOutput.restore();
    process.stdin.pause();

    // Clean up hook infrastructure
    if (deps.hooks.hookServer) {
      deps.hooks.hookServer.stop();
      deps.hooks.hookServer = null;
    }
    if (deps.hooks.hookConfigManager) {
      try {
        deps.hooks.hookConfigManager.uninstall();
      } catch (err) {
        logError(`[Hooks] Failed to uninstall hook config: ${errorToString(err)}`);
      }
      deps.hooks.hookConfigManager = null;
    }

    if (deps.networkObservers.updateWatcher) {
      deps.networkObservers.updateWatcher.stop();
      deps.networkObservers.updateWatcher = null;
    }
    clearInterval(pushLeaseTouchTimer);

    if (deps.networkObservers.mdnsPublisher) {
      try {
        await deps.networkObservers.mdnsPublisher.stop();
      } catch (err) {
        const msg = errorToString(err);
        logError(`[mDNS] Error during cleanup: ${msg}`);
      }
      deps.networkObservers.mdnsPublisher = null;
    }

    // Binders own a rotation dir-poll interval the shared maps below do not
    // reach; dispose() tears down its watcher + fallback timer + dir-poll, and
    // drops the session's turn filter (the hook server was stopped above, so no
    // Stop can arrive to read it). The sessions stay in the map; onSessionClosed
    // disposes them again when the PTY exits, which dispose()'s guard makes a
    // no-op. Before, cleanup cleared binderClosers and left the gate, tracker
    // and turn-filter maps.
    awakeWiring.disposeAll();
    for (const [id, session] of harnessSessions) {
      disposeUsageRefresh(id);
      session.dispose();
    }
    // The disposals above dismissed their cards through the retired runtimes (#1200, B3).
    await Promise.all([...securePushRuntimes.keys()].map((id) => closeSecurePushRuntime(id)));
    for (const watcher of transcriptWatchers.values()) {
      watcher.stop();
    }
    transcriptWatchers.clear();
    for (const timer of transcriptFallbackTimers.values()) {
      clearInterval(timer);
    }
    transcriptFallbackTimers.clear();
    deps.networkObservers.liveSessionsWatcherCloser?.();
    deps.hubClientTracker?.dispose();
    deps.networkObservers.liveSessionsWatcherCloser = null;
    // `remi stop` kills a hub 5 s after SIGTERM. Stopping the adapters can take up to the relay's
    // orderly-close grace (ORDERLY_CLOSE_GRACE_MS, #1225), so the drain of the pushes already in
    // flight (#1223) runs beside it, not after it, and both drains share one budget.
    const drainUntil = Date.now() + PUSH_DRAIN_TIMEOUT_MS;
    const draining = drainPushDeliveries(PUSH_DRAIN_TIMEOUT_MS);
    const shutdownErrors: unknown[] = [];
    for (const close of [
      () => registry.stopAll(),
      () => draining,
      () => sessionRegistry.shutdown(),
      async () => {
        if (!(await terminalCaptureHost.closeAll()))
          logError('[Terminal] Capture quota cleanup is unconfirmed');
      },
      () => deps.endpoints.browserSessionHost?.closeAll(),
      async () => {
        if (
          deps.endpoints.fileDownloadSessionHost &&
          !(await deps.endpoints.fileDownloadSessionHost.closeAll())
        )
          throw new Error('File download cleanup could not be confirmed.');
      },
    ]) {
      try {
        await close();
      } catch (error) {
        shutdownErrors.push(error);
      }
    }
    cleanupStatusFile();

    // Remove from live sessions directory
    const primary = getPrimarySessionId();
    if (primary) {
      liveSessionsRegistry.unregister(primary);
    }

    // #1223: a session's last pushes (its cards' dismissals at close, a final
    // notice) are usually still in flight when the PTY exit lands here, and the
    // process exits right after this returns. The drain above waited for those;
    // this one waits for any the session shutdown started, with what is left of
    // the budget.
    await drainPushDeliveries(Math.max(0, drainUntil - Date.now()));
    if (shutdownErrors.length) throw new AggregateError(shutdownErrors, 'Daemon cleanup failed');
  }

  /** How long a shutting-down daemon waits for its pushes in flight (#1223). */
  const PUSH_DRAIN_TIMEOUT_MS = 2000;
  return { cleanup, fatalTlsStartup };
}

export interface HubRuntimeDeps {
  readonly hubKeepAwake: HubKeepAwake;
  readonly level2Warnings: readonly string[];
  readonly sessionPorts: {
    readonly probeDaemonSessionPort: typeof probeDaemonSessionPort;
    readonly startSessionPort: typeof startSessionPort;
  };
  readonly authenticator: Authenticator | undefined;
  readonly awakeHoldEntry: (sessionId: string) => { awakeHold?: AwakeHoldObservation };
  readonly bindDelegation: (sessionId: string, launch: LaunchFrame) => Promise<boolean>;
  readonly bindHost: string;
  readonly cleanup: () => Promise<void>;
  readonly cleanupStatusFile: () => void;
  readonly cliSignalingUrl: string | undefined;
  readonly collectLiveSessionsUpdate: () => LiveSessionsCollectResult | null;
  readonly createNewSession: (
    sessionId: string,
    workingDirectory: string,
    sendMessage: (sessionId: string, message: ProtocolMessage) => void,
    extraArgs?: string[],
    passThrough?: boolean,
    reservedRows?: number,
    hostArgs?: readonly string[] | undefined,
    observeOutput?: ((text: string) => void) | undefined,
    hasInbox?: boolean,
  ) => Promise<PTYSession | undefined>;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly delegatedMessageFanout: (sessionId: string, message: ProtocolMessage) => void;
  readonly fatalTlsStartup: () => Promise<never>;
  readonly forceReleaseAllSessions: () => void;
  readonly launchArgs: string[] | undefined;
  readonly launchRefusal: (error: unknown) => { message: string; exitCode: 1 | 2 } | null;
  readonly harnessId: HarnessId;
  readonly hubBasePort: number;
  readonly hubClientTracker: HubClientTracker | null;
  hubRelay: HubRelay | undefined;
  readonly launchEnvironment: Record<string, string | undefined> | undefined;
  readonly liveEntryHarness: () => { harness?: HarnessId };
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly machineDescriptor: () => MachineDescriptor | undefined;
  readonly MAX_BULLET_LENGTH: number;
  readonly onTurnStop: (input: StopHookInput) => void;
  readonly parsedArgs: ParsedArgs;
  readonly portExplicitlySet: boolean;
  readonly ptyMessageFanout: PtyMessageFanout;
  readonly publicWsScheme: 'ws' | 'wss';
  readonly pushLeaseMs: number;
  readonly registry: AdapterRegistry;
  readonly relayIdentity: UnlockedIdentity | undefined;
  readonly relayTrust: IdentityStore;
  readonly relayWanted: boolean;
  readonly REMI_DIR: string;
  readonly REMI_VERSION: string;
  readonly remiConfig: RemiConfig;
  readonly remotePolicy: RemotePolicyScope;
  readonly remoteProfileSidecar: () => ProfileSidecar;
  readonly selectedProfile: Profile | undefined;
  readonly serveMode: boolean;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly startBinaryUpdateWatcher: () => void;
  readonly startMdnsIfNeeded: (logFn: (msg: string) => void) => Promise<MdnsPublisher | null>;
  readonly subagentHub: SubagentHub | null;
  readonly TELEGRAM_ENABLED: boolean;
  readonly turnTimer: TurnTimer;
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly websocketConfigFor: (port: number) => Partial<WebSocketAdapterConfig>;
  readonly delegation: { delegatedInputView: ClaudeInputView | null };
  readonly hooks: {
    HOOK_PORT: number;
    hookConfigManager: HookConfigManager | null;
    hookServer: HookServer | null;
  };
  readonly networkObservers: {
    liveSessionsWatcherCloser: (() => void) | null;
    mdnsPublisher: MdnsPublisher | null;
  };
  readonly network: { PORT: number };
  readonly securePush: { readonly securePushService: SecurePushService | undefined };
  readonly eventRouting: { readonly sharedEvents: Partial<AdapterEvents> };
  readonly startupStatus: { STATUS_FILE: string };
}

export async function startHubOrDaemonRuntime(deps: HubRuntimeDeps) {
  const {
    authenticator,
    awakeHoldEntry,
    bindDelegation,
    bindHost,
    cleanup,
    cleanupStatusFile,
    cliSignalingUrl,
    collectLiveSessionsUpdate,
    createNewSession,
    daemonTls,
    delegatedMessageFanout,
    fatalTlsStartup,
    forceReleaseAllSessions,
    launchArgs,
    launchRefusal,
    harnessId,
    hubBasePort,
    hubClientTracker,
    launchEnvironment,
    liveEntryHarness,
    liveSessionsRegistry,
    machineDescriptor,
    MAX_BULLET_LENGTH,
    onTurnStop,
    parsedArgs,
    portExplicitlySet,
    ptyMessageFanout,
    publicWsScheme,
    pushLeaseMs,
    registry,
    relayIdentity,
    relayTrust,
    relayWanted,
    REMI_DIR,
    REMI_VERSION,
    remiConfig,
    remotePolicy,
    remoteProfileSidecar,
    selectedProfile,
    serveMode,
    sessionRegistry,
    sessionStore,
    startBinaryUpdateWatcher,
    startMdnsIfNeeded,
    subagentHub,
    TELEGRAM_ENABLED,
    turnTimer,
    updateRemiStatus,
    websocketConfigFor,
  } = deps;

  console.log(serveMode ? 'Starting Remi hub...' : 'Starting Remi daemon...');

  // A daemon or hub holds its stdout and stderr for its whole life, so it keeps
  // the log files behind them bounded itself (#729): launchd's
  // remi-stdout.log / remi-stderr.log, or the daemon.log `remi start` and the
  // hub's children write to. Only one it writes to in append mode (#1262).
  const stdioLogs = planStdioLogGuard(
    [1, 2],
    [
      path.join(REMI_DIR, 'daemon.log'),
      path.join(REMI_DIR, 'remi-stdout.log'),
      path.join(REMI_DIR, 'remi-stderr.log'),
    ],
  );
  guardLogFiles(stdioLogs.guarded);
  if (stdioLogs.guarded.length > 0) {
    log(
      `[logs] Keeping ${stdioLogs.guarded.map((f) => path.basename(f)).join(' and ')} under ${LOG_MAX_BYTES / (1024 * 1024)} MB (checked every ${LOG_GUARD_INTERVAL_MS / 60_000} minutes, ${LOG_KEEP} backups kept)`,
    );
  }
  for (const notice of stdioLogs.notices) log(`[logs] ${notice}`);

  if (serveMode) {
    try {
      claimHubPid();
    } catch (err) {
      console.error(errorToString(err));
      process.exit(1);
    }
    for (const warning of deps.level2Warnings) logError(`[Awake2] ${warning}`);
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nShutting down gracefully...');
    cleanupStatusFile();
    await cleanup();
    process.exit(0);
  };
  if (serveMode) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  // A lease may outlive an earlier hub even if the current config turns Level 2 off.
  await deps.hubKeepAwake?.controller.reconcileAtStartup();
  if (stopping) return;

  // Phase 1: Start non-port-binding adapters (Relay, Telegram) once
  try {
    await registry.startAllExcept(['websocket']);
  } catch (err) {
    if (stopping) return;
    const msg = errorToString(err);
    console.error(`Failed to start adapters: ${msg}`);
    await registry.stopAll();
    process.exit(1);
  }
  if (stopping) return;

  // Phase 2: Probe for available WebSocket port, then start
  if (!portExplicitlySet) {
    const liveUsed = new Set(liveSessionsRegistry.listLive().map((e) => e.wsPort));
    const probed = await deps.sessionPorts.probeDaemonSessionPort(
      deps.network.PORT,
      DEFAULT_PORT_RANGE,
      liveUsed,
      bindHost,
      hubBasePort,
      serveMode,
    );
    if (stopping) return;
    if (probed === null) {
      console.error(
        `All remi ports in range ${remiConfig.daemon.base_port}-${remiConfig.daemon.base_port + DEFAULT_PORT_RANGE - 1} are in use.`,
      );
      console.error('Use --port to specify a different port, or stop existing sessions.');
      await registry.stopAll();
      process.exit(1);
    }
    if (probed !== deps.network.PORT) {
      console.log(`Port ${deps.network.PORT} in use, using ${probed}`);
      await registry.unregister('websocket');
      if (stopping) return;
      deps.network.PORT = probed;
      deps.startupStatus.STATUS_FILE = path.join(REMI_DIR, `status-${deps.network.PORT}.json`);
      const newWsAdapter = new WebSocketAdapter(
        websocketConfigFor(deps.network.PORT),
        deps.eventRouting.sharedEvents,
      );
      registry.register(newWsAdapter);
    }
  }

  try {
    if (!serveMode && !portExplicitlySet) {
      await deps.sessionPorts.startSessionPort(
        deps.network.PORT,
        DEFAULT_PORT_RANGE,
        hubBasePort,
        bindHost,
        () => new Set(liveSessionsRegistry.listLive().map((entry) => entry.wsPort)),
        async (port) => {
          if (port !== deps.network.PORT) {
            await registry.unregister('websocket');
            console.log(`Port ${deps.network.PORT} in use, using ${port}`);
            deps.network.PORT = port;
            deps.startupStatus.STATUS_FILE = path.join(
              REMI_DIR,
              `status-${deps.network.PORT}.json`,
            );
            registry.register(
              new WebSocketAdapter(
                websocketConfigFor(deps.network.PORT),
                deps.eventRouting.sharedEvents,
              ),
            );
          }
          await registry.startAdapter('websocket');
        },
      );
    } else {
      await registry.startAdapter('websocket');
    }
  } catch (err) {
    if (stopping) return;
    if (daemonTls) await fatalTlsStartup();
    const msg = errorToString(err);
    console.error(`Failed to start WebSocket on port ${deps.network.PORT}: ${msg}`);
    console.error('Use --port to specify a different port, or stop existing sessions.');
    await registry.stopAll();
    process.exit(1);
  }
  if (stopping) return;

  const publisher = await startMdnsIfNeeded(console.log);
  if (stopping) {
    await publisher?.stop();
    return;
  }
  deps.networkObservers.mdnsPublisher = publisher;

  // Notify attached clients when a new dist/remi build replaces this binary
  // on disk so they know to restart their session (#287). Shared: a hub
  // needs this exactly as much as a single-session daemon does.
  startBinaryUpdateWatcher();

  // Watch for sibling daemons (child session-daemons under a hub, or another
  // co-located daemon) registering in live-sessions and push updates to
  // clients (#542). Daemon mode never did this before; only wrapper mode
  // did, so a client sitting on a spawned session daemon never learned about
  // a new sibling starting up alongside it.
  deps.networkObservers.liveSessionsWatcherCloser = startLiveSessionsWatcher({
    dirPath: liveSessionsRegistry.dirPath,
    collect: collectLiveSessionsUpdate,
    broadcast: (message) => registry.broadcast(message),
    hasClients: () => registry.totalConnections > 0,
    logError,
    // Session registrations AND removals change the hub census (#650);
    // collect() only broadcasts on new ports, so the tracker hooks the raw
    // flush. A session daemon has no tracker and reads the registry instead, which removes the
    // files of dead siblings: without a client, collect() never gets to do that.
    onDirChange: () => {
      if (hubClientTracker) hubClientTracker.refresh();
      else liveSessionsRegistry.listLive();
    },
  });

  // The session-less hub never runs Claude; only session daemons install the status line.
  if (!serveMode && harnessId === 'claude') {
    installStatusLineForLaunch(selectedProfile, REMI_DIR, isRemiHomeOverridden());
  }

  if (serveMode) {
    if (stopping) return;
    // Hub mode (#542): a session-less supervisor. It binds the well-known
    // port and shares services (relay, telegram, mDNS, device tokens) but
    // spawns no session of its own -- sessions are created via
    // create_session_request (the app) or `remi new`, each spawning its own
    // `remi --daemon` child (spawnRemiDaemon / onCreateSessionRequest,
    // machinery unchanged). The hub must NEVER: spawn Claude, install
    // Claude-Code hook config for its own cwd, or register itself in
    // ~/.remi/live-sessions (it would read as a phantom session).

    updateRemiStatus({
      wsPort: deps.network.PORT,
      sessionId: null,
      sessionStatus: 'idle',
      mode: 'hub',
      // For `remi pair` (#1275): where a phone could reach this hub, and whether it authenticates.
      bind: bindHost,
      auth: authenticator !== undefined,
    });
    if (relayWanted && relayIdentity) {
      if (stopping) return;
      deps.hubRelay = new HubRelay(
        {
          relayUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
          identity: relayIdentity,
          machine: machineDescriptor,
          trust: relayTrust,
          dir: REMI_DIR,
          registry: liveSessionsRegistry,
          remotePolicy: {
            sessionStore,
            snapshot: () => ({
              profiles: currentProfilesStrict(),
              sidecar: remoteProfileSidecar(),
            }),
            run: (fn, snapshot) => remotePolicy.run(fn, snapshot),
          },
          // A subscription is acknowledged only while a secure push service exists (#1200, B5).
          securePushSender: () => deps.securePush.securePushService !== undefined,
          pushLeaseMs,
          log: console.error,
        },
        deps.eventRouting.sharedEvents,
      );
      registry.register(deps.hubRelay);
      await registry.startAdapter('relay');
    }
    if (stopping) return;

    if (subagentHub) {
      try {
        await subagentHub.start();
      } catch (err) {
        // Interactive subagents are optional; the hub serves everything else without them.
        logError(`[Subagents] the private socket is unavailable: ${errorToString(err)}`);
      }
      if (stopping) return;
    }

    if (parsedArgs.headless) {
      const host = bindHost.includes(':') ? `[${bindHost}]` : bindHost;
      const address = `${publicWsScheme}://${host}:${deps.network.PORT}/ws`;
      const relay = deps.hubRelay ? 'enabled' : 'off';
      const auth = authenticator
        ? `machine fingerprint ${authenticator.serverFingerprint}`
        : 'authentication off';
      console.log(`Remi headless hub ready at ${address} (relay ${relay}, ${auth}).`);
      if (authenticator) {
        console.log(
          "Approve a device with remi authorize <fingerprint> --label '<name>' (see docs/PROVISIONING.md).",
        );
      }
    } else {
      console.log('');
      console.log('Remi hub ready!');
      console.log(`  WebSocket: ${publicWsScheme}://${bindHost}:${deps.network.PORT}/ws`);
      console.log(`  Port: ${deps.network.PORT} (use --port to change)`);
      console.log('  Sessions: create from the app or `remi new`');
      if (deps.networkObservers.mdnsPublisher?.isRunning) {
        console.log('  mDNS: Advertising on local network');
      }
      console.log('');
      console.log('Press Ctrl+C to stop');
      console.log('');
    }
  } else {
    // Create the daemon's single session (one session per daemon).
    // NOTE: when --dir/--recent was passed, we already `process.chdir()`'d to
    // the tilde-expanded, validated directory above (see the `resolveDirectory`
    // calls near the top of this file). Re-resolving the raw `cliDir` string
    // here (which may still contain a literal `~`) against that NEW cwd used to
    // produce a malformed concatenated path (#674); process.cwd() is always the
    // correct value by this point.
    const workingDirectory = process.cwd();
    const sessionId = sessionRegistry.createSessionId();
    setPrimarySessionId(sessionId);

    // M1: a delegated launch takes its descriptor from the hub's IPC channel before anything
    // starts. Without one, it does not start at all.
    let delegatedLaunch: LaunchFrame | null = null;
    if (parsedArgs.internalDelegation) {
      delegatedLaunch = await awaitLaunchFrame(process as unknown as IpcPort, 10_000);
      if (
        delegatedLaunch === null ||
        (delegatedLaunch.codexHome !== undefined &&
          (harnessId !== 'codex' || delegatedLaunch.role !== 'parent'))
      ) {
        console.error('The hub did not send a usable delegated launch; not starting.');
        process.exit(2);
      }
      if (delegatedLaunch.role === 'child' && harnessId === 'claude') {
        deps.delegation.delegatedInputView = new ClaudeInputView();
      }
      if (delegatedLaunch.codexHome !== undefined) {
        // A delegated Codex parent's TUI and remi's app-server client share its dedicated home.
        process.env['CODEX_HOME'] = delegatedLaunch.codexHome;
        if (launchEnvironment) launchEnvironment['CODEX_HOME'] = delegatedLaunch.codexHome;
      }
    }

    updateRemiStatus({
      wsPort: deps.network.PORT,
      sessionId,
      sessionStatus: 'starting',
      mode: 'session',
    });

    // Hooks are Claude Code's; a Codex session has none (and writes nothing to the
    // working directory's .claude).
    if (harnessId === 'claude') {
      // Start hook server for Claude Code event detection (port 0 = OS-assigned)
      try {
        deps.hooks.hookServer = new HookServer(
          { port: 0 },
          {
            onError: (err) => console.error(`[HookServer] ${err.message}`),
            onAnyEvent: (input) => turnTimer.observe(input.prompt_id),
          },
        );
        deps.hooks.hookServer.start();
        // Additive second Stop listener (#914) -- see onTurnStop's module doc
        // for why this is deliberately separate from hook-bridge-setup.ts's own.
        deps.hooks.hookServer.on('Stop', onTurnStop);
        deps.hooks.HOOK_PORT = deps.hooks.hookServer.port;
        console.log(`  Hook server listening on port ${deps.hooks.HOOK_PORT}`);
      } catch (err) {
        const msg = errorToString(err);
        console.error(
          `Hook server failed to start: ${msg}. Status detection and question forwarding disabled.`,
        );
        deps.hooks.hookServer = null;
      }

      if (deps.hooks.hookServer) {
        try {
          // #1126: a daemon or hub session holds prompts for up to
          // daemon_hold_seconds, so its hook registration outlasts that.
          deps.hooks.hookConfigManager = new HookConfigManager(
            workingDirectory,
            deps.hooks.hookServer.url,
            {
              permissionRequestTimeout: permissionHoldPolicy(false, remiConfig.prompts)
                .permissionRequestTimeoutSec,
              // A delegated worker keeps `http` hooks only: its launch check
              // (`delegation-posture.ts`) refuses every `command` hook, and stays that strict.
              sessionStart: delegatedLaunch?.role !== 'child',
            },
          );
          await deps.hooks.hookConfigManager.install();
        } catch (err) {
          const msg = errorToString(err);
          console.error(`Hook config install failed: ${msg}. Question forwarding may not work.`);
          deps.hooks.hookConfigManager = null;
        }
      }
    }

    // M1 (ADV-M1): a delegated worker checks what its harness will actually read, remi's own
    // hooks just installed included, against the policy the hub compared; any difference, or
    // anything unverified, and the harness never starts.
    if (delegatedLaunch !== null) {
      const refusal = workerLaunchRefusal(delegatedLaunch, harnessId, workingDirectory, {
        codexHome: process.env['CODEX_HOME']
          ? path.resolve(process.env['CODEX_HOME'])
          : path.join(os.homedir(), '.codex'),
        remiHooks:
          deps.hooks.hookConfigManager !== null && deps.hooks.hookServer !== null
            ? { url: deps.hooks.hookServer.url, events: REMI_REGISTERED_HOOK_EVENTS }
            : undefined,
        remiStatusLine: path.join(REMI_DIR, 'statusline.sh'),
      });
      if (refusal !== null) {
        console.error(`Delegated worker refused before its harness started: ${refusal}`);
        deps.hooks.hookConfigManager?.uninstall();
        await refuseLaunch(process as unknown as IpcPort, delegatedLaunch, refusal);
        process.exit(2);
      }
    }

    // Register in live-sessions so remi ls can discover this daemon
    liveSessionsRegistry.register({
      sessionId,
      pid: process.pid,
      wsPort: deps.network.PORT,
      hookPort: deps.hooks.HOOK_PORT,
      projectPath: workingDirectory,
      name: path.basename(workingDirectory),
      startedAt: new Date().toISOString(),
      version: REMI_VERSION,
      ...liveEntryHarness(),
      ...awakeHoldEntry(sessionId),
    });

    // Create the PTY session. A hub's child gets its harness's arguments from after `--`
    // (`explicitArgs`, #1179); a loose word elsewhere on the command line is still ignored.
    try {
      await createNewSession(
        sessionId,
        workingDirectory,
        delegatedLaunch === null ? ptyMessageFanout : delegatedMessageFanout,
        launchArgs ?? [...(selectedProfile?.args ?? []), ...parsedArgs.explicitArgs],
        false,
        0,
        delegatedLaunch?.hostArgs,
        deps.delegation.delegatedInputView === null
          ? undefined
          : (text) => deps.delegation.delegatedInputView?.note(text),
        delegatedLaunch?.role === 'child',
      );
    } catch (err) {
      const msg = errorToString(err);
      console.error(`Failed to create session: ${msg}`);
      liveSessionsRegistry.unregister(sessionId);
      await registry.stopAll();
      // A harness refusal after preflight keeps its own exit code.
      const refusal = launchRefusal(err);
      process.exit(refusal?.exitCode ?? 1);
    }

    if (delegatedLaunch !== null && !(await bindDelegation(sessionId, delegatedLaunch))) {
      // The session runs on as an ordinary one; it just has no delegation.
      logError('[Delegation] the hub channel did not bind; running without delegation');
    }

    const managedSession = sessionRegistry.getSession(sessionId);

    console.log('');
    console.log('Remi daemon ready!');
    console.log(`  WebSocket: ${publicWsScheme}://${bindHost}:${deps.network.PORT}/ws`);
    console.log(`  Port: ${deps.network.PORT} (use --port to change)`);
    console.log(`  Session: ${managedSession?.name ?? sessionId}`);
    console.log(`  Directory: ${workingDirectory}`);
    console.log(
      `  Bullet truncation: ${MAX_BULLET_LENGTH > 0 ? `${MAX_BULLET_LENGTH} chars` : 'disabled'}`,
    );
    if (deps.networkObservers.mdnsPublisher?.isRunning) {
      console.log('  mDNS: Advertising on local network');
    }
    if (TELEGRAM_ENABLED) {
      console.log('  Telegram: Bot is running');
    }
    console.log('');
    console.log('Press Ctrl+C to stop');
    console.log('');
  }

  if (!serveMode) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  // SIGUSR1: config reload signal (triggered by `remi reload`)
  // Uses SIGUSR1 to avoid collision with SIGHUP (used for terminal detach in wrapper mode)
  // Currently validates the config; hot-reload of running adapters is planned for a future release.
  process.on('SIGUSR1', () => {
    console.log('[reload] Re-reading configuration...');
    try {
      applyEnvOverrides(loadConfigWithNotices().config);
      console.log('[reload] Config validated. Changes take effect on next daemon restart.');
    } catch (err) {
      console.error(`[reload] Failed to load config: ${errorToString(err)}`);
    }
  });
  process.on('SIGUSR2', forceReleaseAllSessions);
}
