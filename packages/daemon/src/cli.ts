#!/usr/bin/env bun
/**
 * Remi CLI entry point.
 *
 * Routes subcommands (ls, attach, kill, start, stop, status, logs, new)
 * and wraps Claude Code in the default mode. See --help for full usage.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type HarnessId, type ProtocolMessage, type UUID, createRemiStatus } from '@remi/shared';
import { AdapterRegistry } from './adapters/index.ts';
import { parseArgs } from './cli/arg-parser.ts';
import { HUB_ROUTE_CAPABILITIES } from './cli/capabilities.ts';
import { createDelegationRuntime, createSubagentHub } from './cli/delegation-runtime.ts';
import {
  type InputHandlers,
  createInputHandlers,
  gateAnswerDeps,
  trackerScreenDeps,
} from './cli/handlers/input-events.ts';
import { createPtyMessageFanout } from './cli/handlers/pty-message-fanout.ts';
import {
  type TranscriptHandlers,
  createTranscriptHandlers,
} from './cli/handlers/transcript-events.ts';
import { permissionHoldPolicy } from './cli/hold-policy.ts';
import {
  createCleanupRunner,
  createHookLifecycle,
  createHubCensus,
  createNetworkObservers,
  ensureLocalHub,
  initializeNetworkIdentity,
  readNetworkConfig,
  registerExitCleanup,
  registerNetworkAdapters,
  startHubOrDaemonRuntime,
} from './cli/hub-runtime.ts';
import { isSessionLaunch } from './cli/launch-harness.ts';
import { writeToLog } from './cli/log-file.ts';
import { configureLogger, log, logError } from './cli/logger.ts';
import { installProcessGuards } from './cli/process-guards.ts';
import {
  createProfileRuntime,
  createProfileSidecarReader,
  selectLaunchProfile,
} from './cli/profile-runtime.ts';
import {
  createQuestionResolution,
  createSecurePushRuntime,
  startNotificationRuntime,
} from './cli/secure-push-runtime.ts';
import {
  createConnectionWiring,
  createInputSupport,
  createResumeHandlers,
  createSessionEndpoints,
  createSessionManagement,
  createSharedEvents,
} from './cli/session-endpoints.ts';
import {
  createReadinessPublisher,
  createSessionHosts,
  createSessionLauncher,
} from './cli/session-launcher.ts';
import { probeDaemonSessionPort, probeWrapperSessionPort } from './cli/session-port-probes.ts';
import { startSessionPort } from './cli/session-port-start.ts';
import { createSessionCore, createSessionRegistries } from './cli/session-runtime.ts';
import { getPrimarySessionId } from './cli/session-state.ts';
import { resolveShellPath } from './cli/shell-path.ts';
import { loadDotenvFile } from './cli/startup-env.ts';
import { createStartupStatus } from './cli/startup-status.ts';
import type { RemiStatus } from './cli/status-writer.ts';
import {
  createHarnessDescriptors,
  dispatchSubcommands,
  handleHelpAndVersion,
  preflightLocalHarness,
  readLaunchConfig,
} from './cli/subcommand-dispatch.ts';
import { createWrapperTerminal, startWrapperRuntime } from './cli/wrapper-runtime.ts';
import { validateAgyArgs, validateAgyRemoteArgs } from './harness/agy/agy-args.ts';
import {
  agyLaunchRefusal,
  agyOlderRemiNotice,
  agyResumeCommand,
} from './harness/agy/agy-session.ts';
import { AgyHarness } from './harness/agy/agy.ts';
import {
  claudeLaunchRefusal,
  validateClaudeLocalArgs,
  validateClaudeRemoteArgs,
} from './harness/claude-args.ts';
import { attachCommand } from './harness/codex/attach-hint.ts';
import { validateCodexArgs, validateCodexRemoteArgs } from './harness/codex/codex-args.ts';
import {
  codexLaunchRefusal,
  codexResumeCommand,
  findHeldThread,
  legacyWriterRefusal,
  olderRemiNotice,
} from './harness/codex/codex-session.ts';
import { CodexHarness } from './harness/codex/codex.ts';
import { shortThreadId } from './harness/codex/thread-id.ts';
import { ClaudeHarness, type Harness } from './harness/index.ts';
import { HarnessRegistry } from './harness/registry.ts';
import { ForeignSessionEscalator } from './hooks/index.ts';
import { makeIsHiddenSessionOwner } from './profiles/session-owner.ts';
import { sweepSessionUsage } from './profiles/session-usage-sweep.ts';
import { findLegacyWriters, readStatusFiles } from './session/legacy-writers.ts';

// Version constant - read once at startup with fallback for compiled binaries
const REMI_VERSION = (() => {
  const pkgPath = path.resolve(import.meta.dir, '..', '..', '..', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    if (typeof pkg.version !== 'string') {
      console.error('[remi] package.json missing "version" field');
      return '0.9.8-dev.1'; // REMI_COMPILED_VERSION
    }
    return pkg.version;
  } catch (err) {
    // The fallback is updated by scripts/bump-version.sh at release time.
    // This fallback is used in compiled binaries where package.json is unavailable.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'MODULE_NOT_FOUND') {
      console.error(`[remi] Failed to read version: ${(err as Error).message}`);
    }
    return '0.9.8-dev.1'; // REMI_COMPILED_VERSION
  }
})();

const startupStatus = createStartupStatus({
  get cliDaemonMode() {
    return cliDaemonMode;
  },
  REMI_VERSION,
  get serveMode() {
    return serveMode;
  },
});
const {
  REMI_DIR,
  updateRemiStatus,
  statusWriter,
  remiStatus,
  cleanupStatusFile,
  ensureRemiDir,
  LOG_FILE,
} = startupStatus;

loadDotenvFile();

// ---------------------------------------------------------------------------
// Logging: In wrapper mode, all daemon logs go to ~/.remi/remi.log
// ---------------------------------------------------------------------------

configureLogger({ writeLog: writeToLog });

// ---------------------------------------------------------------------------
// Parse CLI arguments
// ---------------------------------------------------------------------------

const parsedArgs = parseArgs(process.argv.slice(2));
const { headless } = parsedArgs;

handleHelpAndVersion({
  parsedArgs,
  REMI_VERSION,
});

const { remiConfig, loadedConfig } = readLaunchConfig({
  parsedArgs,
});
const {
  serveMode,
  cliDaemonMode,
  resumeRecord: initialResumeRecord,
  harnessId: initialHarnessId,
  claudeArgs,
  hasConfiguredProfiles,
  remiProfileEnv,
  cliResume,
  explicitHarness,
  CLAUDE_RESUME_ONLY,
  AGY_RESUME_ONLY,
  cliAuth,
  cliPort,
  liveSessionsRegistry,
  bindHost,
  cliMaxBulletLength,
  cliPushSecret,
  relayWanted,
  cliOrphanTimeout,
  cliSignalingUrl,
  cliNoMdns: requestedNoMdns,
  cliNoRelay,
  cliHost,
} = await dispatchSubcommands({
  agyResumeCommand,
  codexResumeCommand,
  loadedConfig,
  parsedArgs,
  REMI_VERSION,
  remiConfig,
  shortThreadId,
  validateAgyArgs,
  validateClaudeLocalArgs,
  validateCodexArgs,
});

const cliNoMdns = headless || requestedNoMdns;

// A session daemon selects once, after its working directory is known and
// before constructing the harness or transcript discovery.

const { selectedProfile, profileMetadata, launchEnvironment, harnessId } =
  await selectLaunchProfile({
    AGY_RESUME_ONLY,
    CLAUDE_RESUME_ONLY,
    claudeArgs,
    cliDaemonMode,
    cliResume,
    explicitHarness,
    harnessId: initialHarnessId,
    hasConfiguredProfiles,
    parsedArgs,
    REMI_DIR,
    remiConfig,
    remiProfileEnv,
    resumeRecord: initialResumeRecord,
    serveMode,
    updateRemiStatus,
    validateAgyArgs,
    validateCodexArgs,
  });

const network = await readNetworkConfig({
  bindHost,
  cliAuth,
  cliDaemonMode,
  cliPort,
  headless,
  liveSessionsRegistry,
  loadedConfig,
  remiConfig,
  serveMode,
  REMI_DIR,
  startupStatus,
});
const {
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
} = network;
const MAX_BULLET_LENGTH = cliMaxBulletLength ?? remiConfig.display.max_bullet_length;

const remoteProfileSidecar = createProfileSidecarReader({ REMI_DIR });
const {
  harnessSessions,
  transcriptDiscovery,
  remotePolicy,
  sessionAcceptsChat,
  sessionChatModeFor,
  awakeWiring,
  transcriptWatchers,
  transcriptFallbackTimers,
  awakeHoldEntry,
} = createSessionCore({
  liveSessionsRegistry,
  profileMetadata,
  remiConfig,
  remoteProfileSidecar,
  selectedProfile,
  serveMode,
});
// Created before the message API or harness can emit; retired before teardown, finished after the
// disposal's dismissals are out (#1200).
const securePush = createSecurePushRuntime({
  cliPushSecret,
  harnessSessions,
  REMI_DIR,
  remiConfig,
  get sessionRegistry() {
    return sessionRegistry;
  },
});
const {
  retireSecurePushRuntime,
  closeSecurePushRuntime,
  sessionNotifiers,
  legacyPushPolicy,
  securePushForSession,
  securePushContexts,
  securePushRuntimes,
  turnFailedRoutes,
} = securePush;
const endpoints = createSessionEndpoints({
  authEnabled,
  harnessId,
  nativeImagesEnabled,
  get registry() {
    return registry;
  },
  REMI_DIR,
  get sendToConnection() {
    return sendToConnection;
  },
  serveMode,
  get hooks() {
    return hooks;
  },
});
const {
  terminalViewService,
  terminalCaptureHost,
  isNativeImageCaller,
  canServeNativeImageIngress,
  mayUploadImages,
} = endpoints;
// Omit desktop routes from both the event wiring and every connection's hello.
const configEventHandlers = headless ? null : endpoints.configEventHandlers;
const capabilitiesForConnection: typeof endpoints.capabilitiesForConnection = headless
  ? (...args) =>
      endpoints
        .capabilitiesForConnection(...args)
        .filter((capability) => !HUB_ROUTE_CAPABILITIES.includes(capability))
  : endpoints.capabilitiesForConnection;
/**
 * Force-release every session's gate (#617, `remi unstick` -> SIGUSR2): the "just
 * get me out" lever when cards are stuck. Each gate resolves and dismisses every
 * open escalation it tracks, except that a live hold is released to the terminal
 * with a notice (#1126; its dialog is on screen). Idempotent and safe with zero
 * sessions. Every harness session counts in the logged total, including one
 * with no hook server (nothing to release there).
 */
function forceReleaseAllSessions(): void {
  let resolved = 0;
  // Per-session try/catch: a throw in one gate's release must not abort the loop
  // and leave the remaining sessions stuck (the whole point is "get me out").
  for (const [sessionId, session] of harnessSessions.entries()) {
    try {
      resolved += session.decisions.forceRelease('force-release (remi unstick)').resolved;
    } catch (err) {
      logError(`[unstick] Failed to force-release session ${sessionId.slice(0, 8)}:`, err);
    }
  }
  log(`[unstick] Force-released ${harnessSessions.size} session(s): ${resolved} card(s) resolved`);
}
const registries = createSessionRegistries({
  authEnabled,
  awakeWiring,
  capabilitiesForConnection,
  cliOrphanTimeout,
  closeSecurePushRuntime,
  get currentOwnedSession() {
    return currentOwnedSession;
  },
  get currentProfileLimitWait() {
    return currentProfileLimitWait;
  },
  daemonTls,
  get disposeUsageRefresh() {
    return disposeUsageRefresh;
  },
  get harness() {
    return harness;
  },
  get harnessRegistry() {
    return harnessRegistry;
  },
  harnessSessions,
  liveSessionsRegistry,
  machineDescriptor,
  get onQuestionResolved() {
    return onQuestionResolved;
  },
  parsedArgs,
  get questionResolver() {
    return questionResolver;
  },
  get registry() {
    return registry;
  },
  relayWanted,
  REMI_VERSION,
  remiConfig,
  remotePolicy,
  retireSecurePushRuntime,
  get scheduleTerminalReadiness() {
    return scheduleTerminalReadiness;
  },
  selectedProfile,
  get sendToConnection() {
    return sendToConnection;
  },
  serveMode,
  sessionAcceptsChat,
  sessionChatModeFor,
  sessionNotifiers,
  statusWriter,
  get subagentBoardFor() {
    return subagentBoardFor;
  },
  terminalCaptureHost,
  terminalViewEnabled,
  terminalViewService,
  transcriptDiscovery,
  transcriptWatchers,
  get visibleLivePorts() {
    return visibleLivePorts;
  },
  get withReadinessGrant() {
    return withReadinessGrant;
  },
  endpoints,
  get delegation() {
    return delegation;
  },
  network,
});
const {
  sessionRegistry,
  bindingStore,
  sessionStore,
  subagentViews,
  transcriptIndex,
  pendingCodexBindingPush,
} = registries;
const delegation = createDelegationRuntime({
  bindingStore,
  harnessId,
  harnessSessions,
  get promptUpWiring() {
    return promptUpWiring;
  },
  get ptyMessageFanout() {
    return ptyMessageFanout;
  },
  get registry() {
    return registry;
  },
  remotePolicy,
  get sendToConnection() {
    return sendToConnection;
  },
  sessionRegistry,
  sessionStore,
  transcriptDiscovery,
});
const { subagentBoardFor, subagentBoard, delegatedMessageFanout, bindDelegation } = delegation;

createSessionHosts({
  authEnabled,
  bindingStore,
  daemonTls,
  harnessId,
  harnessSessions,
  get publishDownloadReadiness() {
    return publishDownloadReadiness;
  },
  get publishSessionReadiness() {
    return publishSessionReadiness;
  },
  get registry() {
    return registry;
  },
  relayWanted,
  REMI_DIR,
  selectedProfile,
  serveMode,
  sessionRegistry,
  endpoints,
});

// Ports being claimed by in-flight daemon spawn requests (prevents TOCTOU race)
const spawningPorts = new Set<number>();

const {
  deviceTokens,
  deviceTokenStore,
  connectionTokens,
  subagentAlerter,
  deliverSubagentAlert,
  onHarnessDenied,
  turnEvents,
  forgetConnectionToken,
  pushLeaseMs,
  pushLeaseTouchTimer,
  turnTimer,
  onTurnStop,
} = startNotificationRuntime({
  get claudeHarness() {
    return claudeHarness;
  },
  cliPushSecret,
  cliSignalingUrl,
  legacyPushPolicy,
  REMI_DIR,
  remiConfig,
  securePushForSession,
  sessionNotifiers,
  sessionRegistry,
  delegation,
});

// Daemon-wide fail-safe for a PermissionRequest no session on this daemon owns
// (#672): shared by every session's hook bridge so its escalation rate-limit
// is per foreign claude session id ACROSS the whole daemon, not reset per
// session. See ForeignSessionEscalator's module doc for the ownership ladder.
const foreignSessionEscalator = new ForeignSessionEscalator({
  liveSessionsRegistry,
  bindingStore,
  deviceTokens,
  refreshDeviceTokens: () => deviceTokenStore.refreshFromDisk(),
  pushConfig: () => ({
    signalingUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
    ...legacyPushPolicy(),
  }),
  securePush: securePushForSession,
  currentPort: () => network.PORT,
});

const hooks = createHookLifecycle();

const wrapperTerminal = createWrapperTerminal();
const { outerRawOutput, handleLocalWriteDetach, wrapperPtyGate, cancelOrphanTimeout } =
  wrapperTerminal;

registerExitCleanup({
  awakeWiring,
  harnessId,
  harnessSessions,
  outerRawOutput,
  hooks,
});

const networkObservers = createNetworkObservers({
  authEnabled,
  bindHost,
  bindingStore,
  cliNoMdns,
  get currentProfileLimitWait() {
    return currentProfileLimitWait;
  },
  daemonTls,
  get harness() {
    return harness;
  },
  get isLocalhostBind() {
    return isLocalhostBind;
  },
  liveSessionsRegistry,
  machineDescriptor,
  get registry() {
    return registry;
  },
  REMI_VERSION,
  remiConfig,
  remotePolicy,
  selectedProfile,
  serveMode,
  get serverFingerprint() {
    return serverFingerprint;
  },
  sessionAcceptsChat,
  sessionChatModeFor,
  sessionRegistry,
  sessionStore,
  subagentBoardFor,
  transcriptDiscovery,
  network,
  endpoints,
});
const { visibleLivePorts, startMdnsIfNeeded, startBinaryUpdateWatcher, collectLiveSessionsUpdate } =
  networkObservers;

const { createNewSession } = createSessionLauncher({
  awakeWiring,
  bindingStore,
  cliSignalingUrl,
  closeSecurePushRuntime,
  deviceTokens,
  deviceTokenStore,
  get disposeUsageRefresh() {
    return disposeUsageRefresh;
  },
  handleLocalWriteDetach,
  get harness() {
    return harness;
  },
  harnessSessions,
  legacyPushPolicy,
  liveSessionsRegistry,
  MAX_BULLET_LENGTH,
  remiConfig,
  retireSecurePushRuntime,
  get scheduleTerminalReadiness() {
    return scheduleTerminalReadiness;
  },
  securePushContexts,
  securePushForSession,
  securePushRuntimes,
  sessionNotifiers,
  sessionRegistry,
  sessionStore,
  get startUsageRefreshTick() {
    return startUsageRefreshTick;
  },
  terminalCaptureHost,
  terminalViewEnabled,
  terminalViewService,
  transcriptWatchers,
  updateRemiStatus,
  endpoints,
});

// ---------------------------------------------------------------------------
// Adapter registry and shared event handlers
// ---------------------------------------------------------------------------
const registry = new AdapterRegistry({
  onAdapterStart: (type) => {
    log(`Adapter '${type}' started`);
    if (!remiStatus.adapters.includes(type)) {
      updateRemiStatus({ adapters: [...remiStatus.adapters, type] });
    }
  },
  onAdapterStop: (type) => {
    log(`Adapter '${type}' stopped`);
    updateRemiStatus({ adapters: remiStatus.adapters.filter((a) => a !== type) });
  },
});

// #754: every debounced status flush also reaches connected clients, so the
// terminal attach client can draw the same reserved-row bar the wrapper does.
startupStatus.remiStatusBroadcast = (status) => {
  const primary = getPrimarySessionId();
  if (!primary) return;
  registry.broadcast(createRemiStatus(primary, status as RemiStatus));
};
// #755: attach state pulled from the session registry at flush time — the
// set of attached connections, never the blunt connection counter. #795:
// there is no more exclusive slot or FIFO queue, so `queuedCount` is always
// 0; kept on the wire for older readers of the status bar/file.
startupStatus.remiAttachState = () => {
  const primary = getPrimarySessionId();
  if (!primary) return { attached: false, queuedCount: 0 };
  const session = sessionRegistry.getSession(primary);
  return {
    attached: (session?.attachedConnections.size ?? 0) > 0,
    queuedCount: 0,
  };
};

const { onQuestionResolved, questionResolver } = createQuestionResolution({
  registry,
  sessionNotifiers,
  registries,
});

const sendToConnection = (connectionId: UUID, message: ProtocolMessage): boolean => {
  return registry.sendRaw(connectionId, message);
};

// #795: raw_pty_output fans out to every ATTACHED connection (there is no
// more single exclusive one); every other message type keeps broadcasting to
// all connections as before. Shared by both daemon-mode and wrapper-mode
// session creation below.
const ptyMessageFanout = createPtyMessageFanout({
  sessionRegistry,
  sendToConnection,
  broadcast: (message) => registry.broadcast(message),
});

const { promptUpWiring, chatAcceptance, trivialHandlers } = createInputSupport({
  capabilitiesForConnection,
  connectionTokens,
  deviceTokenStore,
  harnessSessions,
  registry,
  remotePolicy,
  sendToConnection,
  sessionRegistry,
  sessionStore,
});

const inputHandlers: InputHandlers = createInputHandlers({
  sessionRegistry,
  bindingStore,
  send: sendToConnection,
  chatAcceptance,
  // #573/#1126: the RIGHT session's decisions (`harnessSessions`, filled per
  // session by createNewSession from `harness.createSession`) retire an
  // answered question and answer a held
  // prompt through its hook. One helper, shared with the tests, like
  // trackerScreenDeps below.
  ...gateAnswerDeps((sessionId) => harnessSessions.get(sessionId)?.decisions),
  prepareAnswerCommit: (connectionId, sessionId, questionId) =>
    harnessSessions.get(sessionId)?.decisions.requiresAnswerCommit?.(questionId)
      ? (endpoints.structuredChatService?.decisionCommit(connectionId, sessionId) ?? null)
      : undefined,
  // #1155: the chat guard reads the one "a prompt is up" signal Stop reads.
  ...promptUpWiring,
  // #1177: a Codex session takes no typed chat (its TUI cannot be read), whatever
  // client sends it; raw keystrokes still reach it.
  acceptsTypedChat: (sessionId) => harnessSessions.get(sessionId)?.acceptsTypedChat,
  // M1: a delegated worker's human chat goes through its inbox, latch first.
  humanInput: {
    serialize: async (_sessionId, effect) => {
      const inbox = delegation.delegatedSession?.inbox;
      if (!inbox) {
        await effect();
        return 'ran';
      }
      const result = await inbox.runHuman(effect);
      return result === undefined ? 'ran' : 'full';
    },
    noteRaw: () => delegation.delegatedSession?.inbox?.noteHumanInput(),
  },
  // #585: a locally answered question dismisses its card + lock-screen push on
  // every other client.
  // #1235: the handler says whether the answer was applied, and from where.
  onQuestionResolved: (sessionId, questionId, resolution) =>
    onQuestionResolved(sessionId, questionId, resolution.reason, resolution.resolvedBy),
  // The screen reads the answer guards need (#920 prompt currency, #1002 any
  // prompt on screen, #1134 the on-screen menu), backed by the RIGHT session's
  // tracker (each session's `decisions.screen`, from the same per-sessionId
  // map as the gate above). One helper, shared with the tests, so
  // the wiring they exercise is this wiring. No tracker for this sessionId
  // (session already closed, or never wired one) => nothing observed, which
  // fails toward refusing the injection.
  ...trackerScreenDeps((sessionId) => harnessSessions.get(sessionId)?.decisions.screen),
});

const {
  currentProfileLimitWait,
  disposeUsageRefresh,
  startUsageRefreshTick,
  prepareClaudeUsage,
  codexUsageSink,
  getProfileUsageStore,
  getProfileUsageRefresh,
  usageCandidateGroups,
  logUsageFailure,
} = createProfileRuntime({
  bindingStore,
  harnessId,
  harnessSessions,
  liveSessionsRegistry,
  profileMetadata,
  REMI_DIR,
  remoteProfileSidecar,
  securePushRuntimes,
  selectedProfile,
  sessionNotifiers,
  sessionRegistry,
  sessionStore,
  terminalCaptureHost,
});
const { cleanup, fatalTlsStartup } = createCleanupRunner({
  awakeWiring,
  cancelOrphanTimeout,
  cleanupStatusFile,
  closeSecurePushRuntime,
  disposeUsageRefresh,
  harnessSessions,
  get hubClientTracker() {
    return hubClientTracker;
  },
  liveSessionsRegistry,
  outerRawOutput,
  pushLeaseTouchTimer,
  registry,
  retireSecurePushRuntime,
  securePushRuntimes,
  serveMode,
  sessionRegistry,
  get subagentHub() {
    return subagentHub;
  },
  terminalCaptureHost,
  terminalViewService,
  transcriptFallbackTimers,
  transcriptWatchers,
  wrapperTerminal,
  endpoints,
  delegation,
  hooks,
  networkObservers,
});

const claudeHarness = new ClaudeHarness(transcriptDiscovery, {
  usageFor: prepareClaudeUsage,
  ...(profileMetadata && { profileMetadata }),
  ...(launchEnvironment && { profileEnv: launchEnvironment }),
  sessionRegistry,
  sessionStore,
  bindingStore,
  liveSessionsRegistry,
  transcriptDiscovery,
  transcriptWatchers,
  transcriptFallbackTimers,
  subagentViews,
  foreignSessionEscalator,
  subagentAlerts: { alerter: subagentAlerter, deliver: deliverSubagentAlert },
  onQuestionResolved,
  onHarnessDenied,
  pushTurnFailed: turnFailedRoutes.push,
  dismissTurnFailed: turnFailedRoutes.dismiss,
  chatAcceptance,
  prompts: () => remiConfig.prompts,
  hookServer: () => hooks.hookServer,
  currentPort: () => network.PORT,
  wsPort: () => remiStatus.wsPort,
  cleanup,
  // #932: the wrapper's quiescence gate and status bar (see the PTY wiring in
  // harness/claude-session.ts for what each forwarded chunk does).
  observeLocalPtyOutput: (data) => {
    if (wrapperPtyGate.observe(data)) wrapperTerminal.statusBar?.notifyScrollRegionReset();
  },
  sessionNotifiers,
  ...(endpoints.browserSessionHost && {
    prepareBrowser: (id: UUID, binding: string) => {
      const host = endpoints.browserSessionHost;
      if (!host) return Promise.reject(new Error('Browser link session unavailable'));
      return host.prepare(id, binding);
    },
  }),
});

/**
 * The `harness` of this daemon's live-sessions entry (#1179): absent for Claude, so a Claude
 * entry stays byte-identical to what an older remi wrote and reads (ADR 0032), named for any other.
 */
function liveEntryHarness(): { harness?: HarnessId } {
  return harnessId === 'claude' ? {} : { harness: harnessId };
}

// The older-daemon gate (#1165 D): the live remi processes that would erase a Codex identity.
// The Codex launch reads it before it writes a record, and the hub before it spawns a Codex child.
// A record of exactly this build's version is the same build and has the same shim, so it is not
// an older remi even when the version does not parse (a PR-stamped build's sessions, wrappers and
// hub would otherwise each count as one, #1204 round 2).
const legacyWriters = () =>
  findLegacyWriters({
    liveSessions: liveSessionsRegistry,
    statusFiles: () => readStatusFiles(REMI_DIR),
    selfPid: process.pid,
    ownVersion: REMI_VERSION,
  });

// `remi codex` hosts a Codex session instead (#1177). Its launch reads these services when a
// session starts, and the older-daemon gate reads the live-sessions entries and status files of
// other remi processes then. `onQuestionResolved` is how an approval card that Codex resolved
// (the TUI answered first) is cleared on every client (#1178).
const codexUsage =
  harnessId === 'codex' && isSessionLaunch(parsedArgs) ? codexUsageSink() : undefined;
const codexHarness =
  harnessId === 'codex'
    ? new CodexHarness({
        sessionRegistry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        currentPort: () => network.PORT,
        wsPort: () => remiStatus.wsPort,
        cleanup,
        // A finished turn is reported to the same sink Claude's Stop hook ends in (#1180).
        // Kept ahead of the conditional spreads: notifications/turn-events.test.ts pins this text.
        turnEvents,
        ...(codexUsage && { usage: codexUsage }),
        env: () => launchEnvironment ?? process.env,
        ...(launchEnvironment && { completeEnv: true }),
        ...(profileMetadata && { profileMetadata }),
        onQuestionResolved,
        legacyWriters,
        remiVersion: REMI_VERSION,
        log,
      })
    : undefined;
const agyHarness =
  harnessId === 'agy'
    ? new AgyHarness({
        hooksDir: path.join(REMI_DIR, 'hooks'),
        sessionRegistry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        currentPort: () => network.PORT,
        wsPort: () => remiStatus.wsPort,
        cleanup,
        turnEvents,
        env: () => launchEnvironment ?? process.env,
        ...(launchEnvironment && { completeEnv: true }),
        ...(profileMetadata && { profileMetadata }),
        permissionCards: () => remiConfig.agy.permission_cards,
        permissionTimeoutSec: (hasLocalTerminal) =>
          Math.max(
            permissionHoldPolicy(hasLocalTerminal, remiConfig.prompts).permissionRequestTimeoutSec,
            60,
          ),
        holdMsForTool: (hasLocalTerminal, toolName) =>
          permissionHoldPolicy(hasLocalTerminal, remiConfig.prompts).holdMsFor(toolName),
        terminalPromptTtlMs: () => remiConfig.prompts.hold_seconds * 1000,
        maxBulletLength: () => MAX_BULLET_LENGTH,
        onQuestionResolved,
        legacyWriters,
        // #932: the wrapper's quiescence gate and status bar (see the PTY wiring in
        // cli/session-phases/pty-session-setup.ts for what each forwarded chunk does).
        observeLocalPtyOutput: (data) => {
          if (wrapperPtyGate.observe(data)) wrapperTerminal.statusBar?.notifyScrollRegionReset();
        },
        log,
      })
    : undefined;
const harness: Harness = codexHarness ?? agyHarness ?? claudeHarness;

const harnessRegistry = new HarnessRegistry(
  createHarnessDescriptors({
    attachCommand,
    findHeldThread,
    legacyWriterRefusal,
    legacyWriters,
    sessionStore,
    shortThreadId,
    validateAgyRemoteArgs,
    validateClaudeRemoteArgs,
    validateCodexRemoteArgs,
  }),
);

const { codexLaunchArgs, agyLaunchArgs } = await preflightLocalHarness({
  agyHarness,
  agyOlderRemiNotice,
  claudeArgs,
  claudeHarness,
  cliDaemonMode,
  codexHarness,
  harnessId,
  olderRemiNotice,
  parsedArgs,
  REMI_DIR,
  REMI_VERSION,
  selectedProfile,
  serveMode,
});

function machineDescriptor(): import('@remi/shared').MachineDescriptor | undefined {
  return networkIdentity.machineDescriptor();
}
const { currentOwnedSession, createSessionHandlers_, recentRepositoryStore, sessionHandlers } =
  createSessionManagement({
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
    network,
    registries,
    endpoints,
  });

const transcriptHandlers: TranscriptHandlers = createTranscriptHandlers({
  isHiddenOwner: makeIsHiddenSessionOwner({ sessionStore, discovery: transcriptDiscovery }, () => ({
    profiles: remotePolicy.profiles(),
    sidecar: remotePolicy.sidecar(),
  })),
  transcriptDiscovery,
  harness,
  transcriptWatchers,
  bindingStore,
  transcriptIndex,
  currentOwnedSession,
  subagentViews,
  // A harness that reads its own history (Codex's app-server, #1180) answers a transcript load
  // itself; Claude's sessions have no chat and take the transcript-file path.
  chatFor: (sessionId) => harnessSessions.get(sessionId)?.chat,
  openTranscriptFile: (sessionId, filePath) =>
    claudeHarness.openTranscriptChat(sessionId, filePath),
  // M2: a delegated worker's kept agent rows, for an opted-in requester of its history.
  extraRows: (id, sessionId) => subagentBoard.agentRowsFor(id, sessionId),
  send: sendToConnection,
});

const { subagentHub } = createSubagentHub({
  createSessionHandlers_,
  harnessRegistry,
  liveSessionsRegistry,
  get localCapabilityToken() {
    return localCapabilityToken;
  },
  REMI_DIR,
  remiConfig,
  serveMode,
});

const { resumeSessionHandlers } = createResumeHandlers({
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
  endpoints,
});

const { hubClientTracker } = createHubCensus({
  configEventHandlers,
  liveSessionsRegistry,
  registry,
  REMI_VERSION,
  remotePolicy,
  sendToConnection,
  serveMode,
  sessionStore,
});

const {
  scheduleTerminalReadiness,
  withReadinessGrant,
  publishSessionReadiness,
  publishDownloadReadiness,
  waitForBrowserStartup,
} = createReadinessPublisher({
  authEnabled,
  bindingStore,
  capabilitiesForConnection,
  currentOwnedSession,
  daemonTls,
  harnessRegistry,
  machineDescriptor,
  pendingCodexBindingPush,
  registry,
  get relayChildAuthority() {
    return relayChildAuthority;
  },
  get relayTrust() {
    return relayTrust;
  },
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
  endpoints,
});

const { connectionHandlers } = createConnectionWiring({
  cancelOrphanTimeout,
  capabilitiesForConnection,
  currentOwnedSession,
  forgetConnectionToken,
  harnessId,
  harnessRegistry,
  hubClientTracker,
  machineDescriptor,
  get profileUsageHandlers() {
    return profileUsageHandlers;
  },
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
  endpoints,
  delegation,
});

const eventRouting = createSharedEvents({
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
  sessionHandlers,
  sessionRegistry,
  sessionStore,
  terminalCaptureHost,
  terminalViewService,
  transcriptHandlers,
  trivialHandlers,
  usageCandidateGroups,
  endpoints,
  delegation,
  mayUploadImages,
});
const { profileUsageHandlers } = eventRouting;

const networkIdentity = await initializeNetworkIdentity({
  authEnabled,
  bindHost,
  daemonTls,
  harnessRegistry,
  isLocalhostBind,
  pushLeaseMs,
  REMI_DIR,
  REMI_VERSION,
  serveMode,
});
const {
  serverFingerprint,
  localCapabilityToken,
  relayTrust,
  relayChildAuthority,
  authenticator,
  localRelayControl,
  relayIdentity,
} = networkIdentity;

await ensureLocalHub({
  cliDaemonMode,
  cliHost,
  cliPushSecret,
  parsedArgs,
  remiConfig,
  serveMode,
});

const { websocketConfigFor } = await registerNetworkAdapters({
  authEnabled,
  authenticator,
  bindHost,
  bindingStore,
  cliPushSecret,
  cliSignalingUrl,
  daemonTls,
  harnessId,
  harnessSessions,
  get hubRelay() {
    return networkIdentity.hubRelay;
  },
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
  endpoints,
  delegation,
  network,
  securePush,
  eventRouting,
  mayUploadImages,
});

// Guard against unhandled rejections / uncaught exceptions killing the whole
// daemon unsupervised (#534). Covers wrapper mode + daemon mode; short-lived
// subcommands process.exit() earlier and never reach this line.
installProcessGuards({ logError, onFatal: cleanup });

// ---------------------------------------------------------------------------
// Main: Start in wrapper or daemon mode
// ---------------------------------------------------------------------------
// Ensure PATH includes user-installed tools (claude, bun, etc.).
// In daemon mode this is critical (LaunchAgent/systemd have minimal PATH).
// In wrapper mode the terminal provides the PATH, but resolveShellPath
// merges (never drops existing entries) so it's safe to call, and ensures
// remote session creation works even after the terminal is detached (SIGHUP).
resolveShellPath(
  { log, error: logError },
  harnessId === 'codex' ? 'codex' : harnessId === 'agy' ? 'agy' : 'claude',
);
sweepSessionUsage(REMI_DIR, serveMode, logError);

// Both modes use the same port allocation helpers with the configured hub reservation.
const sessionPorts = { probeDaemonSessionPort, probeWrapperSessionPort, startSessionPort };
if (cliDaemonMode) {
  await startHubOrDaemonRuntime({
    sessionPorts,
    agyLaunchArgs,
    agyLaunchRefusal,
    authenticator,
    awakeHoldEntry,
    bindDelegation,
    bindHost,
    claudeLaunchRefusal,
    cleanup,
    cleanupStatusFile,
    cliSignalingUrl,
    codexLaunchArgs,
    codexLaunchRefusal,
    collectLiveSessionsUpdate,
    createNewSession,
    daemonTls,
    delegatedMessageFanout,
    fatalTlsStartup,
    forceReleaseAllSessions,
    harnessId,
    hubBasePort,
    hubClientTracker,
    get hubRelay() {
      return networkIdentity.hubRelay;
    },
    set hubRelay(value) {
      networkIdentity.hubRelay = value;
    },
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
    delegation,
    hooks,
    networkObservers,
    network,
    securePush,
    eventRouting,
    startupStatus,
  });
} else {
  await startWrapperRuntime({
    sessionPorts,
    agyLaunchArgs,
    agyLaunchRefusal,
    awakeHoldEntry,
    bindHost,
    claudeArgs,
    claudeLaunchRefusal,
    cleanup,
    codexLaunchArgs,
    codexLaunchRefusal,
    collectLiveSessionsUpdate,
    createNewSession,
    daemonTls,
    ensureRemiDir,
    fatalTlsStartup,
    forceReleaseAllSessions,
    harnessId,
    hubBasePort,
    liveEntryHarness,
    liveSessionsRegistry,
    LOG_FILE,
    onTurnStop,
    outerRawOutput,
    portExplicitlySet,
    ptyMessageFanout,
    publicWsScheme,
    registry,
    REMI_DIR,
    REMI_VERSION,
    remiConfig,
    selectedProfile,
    sessionRegistry,
    startBinaryUpdateWatcher,
    startMdnsIfNeeded,
    statusWriter,
    turnTimer,
    updateRemiStatus,
    websocketConfigFor,
    wrapperPtyGate,
    wrapperTerminal,
    hooks,
    networkObservers,
    network,
    eventRouting,
    startupStatus,
  });
}
