#!/usr/bin/env bun
/**
 * Remi CLI entry point.
 *
 * Routes subcommands (ls, attach, kill, start, stop, status, logs, new)
 * and wraps Claude Code in the default mode. See --help for full usage.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';

// Version constant - read once at startup with fallback for compiled binaries
const REMI_VERSION = (() => {
  const pkgPath = path.resolve(import.meta.dir, '..', '..', '..', 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    if (typeof pkg.version !== 'string') {
      console.error('[remi] package.json missing "version" field');
      return '0.9.6-dev.3'; // REMI_COMPILED_VERSION
    }
    return pkg.version;
  } catch (err) {
    // REMI_COMPILED_VERSION is updated by scripts/bump-version.sh at release time.
    // This fallback is used in compiled binaries where package.json is unavailable.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'MODULE_NOT_FOUND') {
      console.error(`[remi] Failed to read version: ${(err as Error).message}`);
    }
    return '0.9.6-dev.3'; // REMI_COMPILED_VERSION
  }
})();

// ---------------------------------------------------------------------------
// Paths and utilities for log file and status file (used in wrapper mode)
// ---------------------------------------------------------------------------
const REMI_DIR = remiHome();
const LOG_FILE = path.join(REMI_DIR, 'remi.log');
const DAEMON_STATUS_FILE = path.join(REMI_DIR, 'daemon-status.json');
// Status file is per-port so multiple wrapper sessions don't overwrite each other.
// The statusline script uses $REMI_PORT to read the correct file.
let STATUS_FILE = path.join(REMI_DIR, 'status.json'); // Updated after PORT is resolved

// In wrapper mode, we save the real stdout file descriptor before overriding.
// Raw PTY bytes are written directly via fs.writeSync to avoid decode/encode.
// State lives in cli/wrapper-state.ts so extracted phases can read/write it
// without closing over a cli.ts-local `let` that flips across call sites.
import {
  getPtyStdoutFd,
  isWrapperDetached,
  setPtyStdoutFd,
  setWrapperDetached,
} from './cli/wrapper-state.ts';

function ensureRemiDir(): void {
  fs.mkdirSync(REMI_DIR, { recursive: true });
}

// ---------------------------------------------------------------------------
// Status file for status line integration
// Guard: only writes in wrapper mode (wrapperMode is set during arg parsing)
// ---------------------------------------------------------------------------
import { detectGitInfo, loadDotenvFile } from './cli/startup-env.ts';
import { type RemiStatus, StatusWriter } from './cli/status-writer.ts';

const gitInfo = detectGitInfo();

// #754/#755: the StatusWriter is constructed before the AdapterRegistry and
// SessionRegistry exist, so its broadcast + attach-state deps are late-bound
// through these slots (assigned right after the AdapterRegistry below).
let remiStatusBroadcast: ((status: Readonly<RemiStatus>) => void) | null = null;
let remiAttachState: (() => { attached: boolean; queuedCount: number } | null) | null = null;

const statusWriter = new StatusWriter(
  {
    pid: process.pid,
    connections: 0,
    sessionStatus: 'starting',
    adapters: [],
    wsPort: 0,
    sessionId: null,
    repo: gitInfo.repo,
    branch: gitInfo.branch,
    version: REMI_VERSION,
  },
  {
    // daemon-status.json belongs EXCLUSIVELY to the hub (#542, #740 review):
    // every session daemon — hub-spawned (REMI_SPAWNED_CHILD, set by
    // spawnRemiDaemon for ANY parent handling create_session_request) or a
    // manually run `remi --daemon` — writes the per-port status-<PORT>.json
    // a wrapper does. Two writers on daemon-status.json would race, and
    // `remi stop`/`status` resolve the hub through that file; per-port is
    // also what the Claude statusline script reads ($REMI_PORT-keyed).
    getTargetFile: () =>
      serveMode && process.env['REMI_SPAWNED_CHILD'] !== '1' ? DAEMON_STATUS_FILE : STATUS_FILE,
    isEnabled: () => isWrapperMode() || cliDaemonMode,
    writeLog: writeToLog,
    getAttachState: () => remiAttachState?.() ?? null,
    broadcast: (status) => remiStatusBroadcast?.(status),
  },
);

/** Thin back-compat aliases so existing cli.ts call sites keep working. */
const remiStatus: Readonly<RemiStatus> = statusWriter.state;
const updateRemiStatus = (patch: Partial<RemiStatus>): void => statusWriter.update(patch);
const cleanupStatusFile = (): void => statusWriter.cleanup();

loadDotenvFile();

import {
  createDaemonUpdateAvailable,
  createQuestionSnapshot,
  createRemiStatus,
  createSessionUpdate,
} from '@remi/shared';
import type {
  HarnessId,
  MachineDescriptor,
  ProtocolMessage,
  ResolvedBy,
  UUID,
  UnlockedIdentity,
} from '@remi/shared';
import { isEncrypted, relayV2, unlockIdentity } from '@remi/shared';
import { type SubagentControlAction, createSubagentControlResult } from '@remi/shared';
import {
  CHAT_ACCEPTANCE_CAPABILITY,
  IMAGE_INSERTION_CAPABILITY,
  IMAGE_STAGING_CAPABILITY,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  SESSION_COMPACTION_CAPABILITY,
  STRUCTURED_CHAT_CAPABILITY,
  boundedEscape,
  generateId,
  now,
} from '@remi/shared';
import { type NotificationHostRequest, createNotificationHostResponse } from '@remi/shared';
import { BROWSER_LINKS_CAPABILITY } from '@remi/shared/browser-links';
import { AdapterRegistry, TelegramAdapter, WebSocketAdapter } from './adapters/index.ts';
import type { WebSocketAdapterConfig } from './adapters/websocket-adapter.ts';
import { Authenticator } from './auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from './auth/capability-token.ts';
import { IdentityStore } from './auth/identity-store.ts';
import {
  connectionDeviceIdentityInsideLock,
  connectionDeviceKey,
} from './auth/relay-chat-authority.ts';
import {
  type SubagentAlert,
  SubagentAlerter,
  alertBody,
  alertTitle,
} from './auto-approve/index.ts';
import {
  MODEL_COMMAND_REMOVED_MESSAGE,
  bootNoticeLines,
  legacyEnginePaths,
  removedAutoApproveEnvVars,
} from './cli/auto-approve-removal.ts';
import { detectAutostartState } from './cli/autostart-state.ts';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from './cli/capabilities.ts';
import { runConfigCommand } from './cli/cmd-config.ts';
import { runMigratePermissionsCommand } from './cli/cmd-migrate-permissions.ts';
import { runReloadCommand } from './cli/cmd-reload.ts';
import { runUnstickCommand } from './cli/cmd-unstick.ts';
import { PID_FILE, PROFILE_REFUSED_EXIT_CODE, readPidFileLive } from './cli/daemon-manager.ts';
import { DetachScanner } from './cli/detach-scanner.ts';
import { AcpChatIngress } from './cli/handlers/agy-acp-ingress.ts';
import { ChatAcceptanceTracker } from './cli/handlers/chat-acceptance.ts';
import { createCompactEventHandlers } from './cli/handlers/compact-events.ts';
import { createConfigEventHandlers } from './cli/handlers/config-events.ts';
import {
  type ConnectionHandlers,
  createConnectionHandlers,
  createConnectionHello,
} from './cli/handlers/connection-events.ts';
import {
  type CreateSessionHandlers,
  createCreateSessionHandlers,
} from './cli/handlers/create-session-events.ts';
import { createImageInsertionHandlers } from './cli/handlers/image-insertion-events.ts';
import {
  type InputHandlers,
  createInputHandlers,
  gateAnswerDeps,
  trackerScreenDeps,
} from './cli/handlers/input-events.ts';
import { createProfileStatusHandlers } from './cli/handlers/profile-status-events.ts';
import { createProfileUsageHandlers } from './cli/handlers/profile-usage-events.ts';
import { promptUpDeps } from './cli/handlers/prompt-up.ts';
import { createRecentRepositoriesHandlers } from './cli/handlers/recent-repositories-events.ts';
import {
  type ResumeSessionHandlers,
  createResumeSessionHandlers,
} from './cli/handlers/resume-session-events.ts';
import { type SessionHandlers, createSessionHandlers } from './cli/handlers/session-events.ts';
import {
  type SubagentBoardFields,
  broadcastWorkspaceChange,
  buildSessionList,
  visibleLivePorts as filterVisibleLivePorts,
  pushCodexBindingCommit,
  sessionHasChatWriter,
} from './cli/handlers/session-list-entries.ts';
import { createSessionProfilesHandlers } from './cli/handlers/session-profiles-events.ts';
import { StructuredChatService } from './cli/handlers/structured-chat-events.ts';
import { createSubagentBoard } from './cli/handlers/subagent-board-events.ts';
import {
  type SubagentControlReply,
  SubagentControlService,
} from './cli/handlers/subagent-control-events.ts';
import {
  type TranscriptHandlers,
  createTranscriptHandlers,
} from './cli/handlers/transcript-events.ts';
import { type TrivialHandlers, createTrivialHandlers } from './cli/handlers/trivial-events.ts';
import { permissionHoldPolicy } from './cli/hold-policy.ts';
import { HubClientTracker } from './cli/hub-client-tracker.ts';
import { summarizeLevel1 } from './cli/hub-client-tracker.ts';
import { buildVisibleHubQuestionCensus } from './cli/hub-question-census.ts';
import type { LiveSessionsCollectResult } from './cli/live-sessions-watcher.ts';
import { startLiveSessionsWatcher } from './cli/live-sessions-watcher.ts';
import {
  endLogFileSession,
  setLogFileContext,
  startLogFileSession,
  writeToLog,
} from './cli/log-file.ts';
import {
  LOG_GUARD_INTERVAL_MS,
  LOG_KEEP,
  LOG_MAX_BYTES,
  guardLogFiles,
  planStdioLogGuard,
} from './cli/log-rotation.ts';
import { defaultMachineName, machineIdForKey } from './cli/machine.ts';
import { installProcessGuards } from './cli/process-guards.ts';
import { PtyQuiescenceGate } from './cli/pty-quiescence-gate.ts';
import { causeOfSessionClose, createQuestionResolver } from './cli/question-resolution.ts';
import { disposeAndDismiss } from './cli/session-close.ts';
import { createMessageApiForSession } from './cli/session-phases/message-api-setup.ts';
import { probeDaemonSessionPort, probeWrapperSessionPort } from './cli/session-port-probes.ts';
import { startSessionPort } from './cli/session-port-start.ts';
import { StatusBar, childRows } from './cli/status-bar.ts';
import { installStatusLineForLaunch } from './cli/statusline-installer.ts';
import { type SuspendHandlerController, installSuspendHandler } from './cli/suspend-handler.ts';
import { createTtyRawOutput } from './cli/tty-raw-output.ts';
import { isRemiBinaryPath, startUpdateWatcher } from './cli/update-watcher.ts';
import { loadDaemonTls } from './config/daemon-tls.ts';
import {
  CONFIG_PATH,
  DEFAULT_CONFIG,
  applyEnvOverrides,
  loadConfigWithNotices,
} from './config/index.ts';
import type { LoadedConfig, RemiConfig } from './config/index.ts';
import {
  configPathForDisplay,
  isRemiHomeOverridden,
  remiHome,
  serviceCommandRefusal,
} from './config/remi-home.ts';
import { newRevisionKey } from './config/settings-writer.ts';
import { acpQualification, parseAcpMcpHostArgs } from './harness/agy/acp-launch.ts';
import { AGY_ACP_RECEIPT_RELATIVE } from './harness/agy/acp-qualification.ts';
import { validateAgyArgs, validateAgyRemoteArgs } from './harness/agy/agy-args.ts';
import {
  agyLaunchRefusal,
  agyOlderRemiNotice,
  agyResumeCommand,
} from './harness/agy/agy-session.ts';
import { AgyAcpHarness, AgyHarness } from './harness/agy/agy.ts';
import { validateClaudeRemoteArgs } from './harness/claude-args.ts';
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
import { ClaudeHarness } from './harness/index.ts';
import type { Harness } from './harness/index.ts';
import { HarnessRegistry } from './harness/registry.ts';
import type {
  HarnessSession,
  HeadlessHarnessSession,
  RegisteredHarnessSession,
  TerminalHandle,
} from './harness/types.ts';
import { REMI_REGISTERED_HOOK_EVENTS } from './hooks/hook-types.ts';
import { ForeignSessionEscalator, HookConfigManager, HookServer } from './hooks/index.ts';
import type { PermissionDeniedHookInput } from './hooks/index.ts';
import type { LaunchFrame } from './mcp/child-channel.ts';
import { makeChildWorktree, readChildCheckout } from './mcp/child-checkout.ts';
import {
  AcpInboxWriter,
  ClaudeInboxWriter,
  ClaudeInputView,
  CodexInboxWriter,
  DelegatedSession,
  type IpcPort,
  awaitLaunchFrame,
  refuseLaunch,
  workerLaunchRefusal,
} from './mcp/delegated-session.ts';
import { AGY_ACP_MCP_FLAG, SubagentHub } from './mcp/subagent-hub.ts';
// Static, unlike the publisher below it: this is a pure decision with no
// side effects and nothing to load, so there is nothing for a dynamic import
// to defer -- and it is needed on the path where mDNS never starts at all.
import { mdnsSuppression, mdnsSuppressionMessage } from './mdns/advertise-decision.ts';
import { createClaudeTurnStop } from './notifications/claude-turn-stop.ts';
import { DeviceTokenStore } from './notifications/device-token-store.ts';
import { pushHarnessDenied } from './notifications/harness-denied.ts';
import {
  type LegacyPushPolicy,
  legacyChannelOpen,
  legacyPushFields,
} from './notifications/legacy-push-policy.ts';
import {
  LocalPushForwardService,
  localHubPushForwarder,
} from './notifications/local-push-forward.ts';
import {
  type NotificationDispatcher,
  drainPushDeliveries,
} from './notifications/notification-dispatcher.ts';
import { NotificationHostService } from './notifications/notification-host-service.ts';
import { isLegacyPushRetired, sendPushTrigger } from './notifications/push-client.ts';
import {
  SecurePushContexts,
  type SecurePushRuntime,
} from './notifications/secure-push-contexts.ts';
import {
  SecurePushService,
  type SecureSessionPush,
  initFailureClass,
} from './notifications/secure-push-service.ts';
import { SecurePushStore } from './notifications/secure-push-store.ts';
import { SecurePushTransport } from './notifications/secure-push-transport.ts';
import { createTurnEventSink } from './notifications/turn-events.ts';
import { createTurnFailedRoutes } from './notifications/turn-failed.ts';
import { TurnTimer } from './notifications/turn-timer.ts';
import { AwakeWiring } from './power/awake-wiring.ts';
import { runProfileCommand } from './profiles/cmd-profile.ts';
import { PTYManager, type PTYSession } from './pty/index.ts';
import { HubRelay } from './remote/hub-relay.ts';
import { NativeAnswerLedger } from './remote/native-answer-ledger.ts';
import { legacyRelayUrlNotice, relaySecurePushAudience } from './remote/relay-url.ts';
import {
  AmbiguousSessionIdentityError,
  DEFAULT_BASE_PORT,
  DEFAULT_PORT_RANGE,
  PendingQuestionCreatedAtTracker,
  SessionBindingStore,
  SessionHarnessMismatchError,
  SessionRegistry,
  SessionRegistryFile,
  SessionStore,
  type StoredSession,
  TranscriptIndex,
  claudeChildLooksAlive,
  isClaudeRecord,
  resolveStoredSession,
  storedHarness,
} from './session/index.ts';
import {
  type OlderRemiFinding,
  findLegacyWriters,
  readStatusFiles,
} from './session/legacy-writers.ts';
import { findOlderRemi } from './session/older-remi-probe.ts';
import { traceQuestionEvent } from './session/question-trace.ts';
import type { InboxWriter } from './session/session-inbox.ts';
import { type AwakeHoldObservation, readAwakeHold } from './session/session-registry-file.ts';
import {
  normalizeHarnessSession,
  normalizeHeadlessHarnessSession,
  pinnedLaunch,
} from './session/session-registry.ts';
import { InterprocessFileLockError } from './storage/interprocess-file-lock.ts';
import { TerminalCaptureHost } from './terminal/capture-host.ts';
import type { TerminalIngress } from './terminal/ingress.ts';
import { TerminalViewService } from './terminal/view-service.ts';
import { TranscriptDiscovery, type TranscriptWatcher } from './transcript/index.ts';
import { BrowserLinkService } from './tunnel/browser-link-service.ts';
import { BrowserLinkSessionHost } from './tunnel/browser-link-session-host.ts';
import { FileDownloadSessionHost, launchDownloadRoots } from './tunnel/file-download-session-host';
import { ImageInsertionCoordinator } from './tunnel/image-insertion-coordinator.ts';
import { ImageStagingService } from './tunnel/image-staging-service.ts';
import { WorkspaceCache } from './workspace/describe.ts';
import { findGit, resolveRepository as resolveGitRepository } from './workspace/git.ts';
import { RecentRepositoryStore } from './workspace/recent-store.ts';

// ---------------------------------------------------------------------------
// Logging: In wrapper mode, all daemon logs go to ~/.remi/remi.log
// ---------------------------------------------------------------------------
import { configureLogger, isWrapperMode, log, logError, setWrapperMode } from './cli/logger.ts';

configureLogger({ writeLog: writeToLog });

// wrapperDetached lives in cli/wrapper-state.ts (see top of file).
let sighupTimeoutId: ReturnType<typeof setTimeout> | null = null; // Orphan shutdown timer after SIGHUP

/** Cancel the SIGHUP orphan timeout when a remote client attaches. */
function cancelOrphanTimeout(): void {
  if (sighupTimeoutId !== null) {
    clearTimeout(sighupTimeoutId);
    sighupTimeoutId = null;
    log('[SIGHUP] Orphan timeout cancelled: remote client attached');
  }
}

import { resolveShellPath } from './cli/shell-path.ts';

import { resolveDirectory } from './cli/path-resolver.ts';

// ---------------------------------------------------------------------------
// Parse CLI arguments
// ---------------------------------------------------------------------------
import { looseArgs, parseArgs, parseHostPath } from './cli/arg-parser.ts';
import { formatCommandHelp, formatHelp } from './cli/help.ts';
import { isSessionLaunch, resolveLaunchHarness } from './cli/launch-harness.ts';

const parsedArgs = parseArgs(process.argv.slice(2));

if (parsedArgs.error) {
  console.error(parsedArgs.error);
  process.exit(1);
}
if (parsedArgs.showVersion) {
  console.log(`remi ${REMI_VERSION}`);
  // Show binary location to help diagnose PATH conflicts (e.g., old binary shadowing new install).
  // In compiled binaries, argv[0] is the binary itself. When running from source via
  // `bun packages/daemon/src/cli.ts`, argv[0] is the bun runtime and argv[1] is the script.
  const binaryPath =
    typeof Bun !== 'undefined' ? Bun.argv[0] : (process.argv[1] ?? process.argv[0]);
  console.log(`binary: ${binaryPath}`);
  process.exit(0);
}
if (parsedArgs.showHelp) {
  if (parsedArgs.subcommand) {
    console.log(formatCommandHelp(parsedArgs.subcommand));
  } else {
    console.log(formatHelp(REMI_VERSION));
  }
  process.exit(0);
}

// 'migrate-permissions' (#1125) reads the RAW config.toml itself, so it runs
// before the config loader (which no longer knows [auto_approve]) and works
// even when another section of the file would fail validation.
if (parsedArgs.subcommand === 'migrate-permissions') {
  process.exit(runMigratePermissionsCommand(parsedArgs.subcommandArg));
}

// ---------------------------------------------------------------------------
// Load config file (before consuming parsed args, so config provides defaults)
// ---------------------------------------------------------------------------
let remiConfig: RemiConfig;
let loadedConfig: LoadedConfig;
try {
  loadedConfig = loadConfigWithNotices();
  remiConfig = applyEnvOverrides(loadedConfig.config);
} catch (err) {
  console.error(errorToString(err));
  process.exit(1);
}

// #1125 (ADR 0030): settings and flags for the removed auto-approve judgment
// are accepted and ignored, never fatal. Say so ONCE per boot (see
// `bootNoticeLines` for which commands print what), not on every client
// subcommand (`remi ls`, ...). process.stderr, not console.warn: Bun colors
// console output even when piped, and the LaunchAgent captures this stream
// into remi-stderr.log.
for (const line of bootNoticeLines(
  parsedArgs.subcommand,
  {
    configPath: CONFIG_PATH,
    removedConfigKeys: loadedConfig.removedAutoApproveKeys,
    subagentAlertFromLegacy: loadedConfig.subagentAlertFromLegacy,
    removedFlags: parsedArgs.removedFlags,
    removedEnvVars: removedAutoApproveEnvVars(process.env),
    ...legacyEnginePaths(),
  },
  process.env,
)) {
  process.stderr.write(`${line}\n`);
}

if (loadedConfig.removedRequireLocalAuth)
  console.error(
    'daemon.require_local_auth is retired and ignored (#873). Loopback clients must prove identity or present the local capability token when authentication is enabled.',
  );

if (
  'notices' in remiConfig.profiles &&
  remiConfig.profiles.notices.length > 0 &&
  process.env['REMI_SPAWNED_CHILD'] !== '1' &&
  (parsedArgs.subcommand === undefined ||
    parsedArgs.subcommand === 'serve' ||
    parsedArgs.subcommand === 'config')
) {
  for (const notice of remiConfig.profiles.notices) process.stderr.write(`${notice}\n`);
}

if (parsedArgs.subcommand === 'profile') {
  process.exit(await runProfileCommand(parsedArgs.subcommandArgs, remiConfig.profiles));
}

// Handle 'config' subcommand
if (parsedArgs.subcommand === 'config') {
  process.exit(runConfigCommand(parsedArgs.subcommandArg, remiConfig));
}

// Handle 'reload' subcommand
if (parsedArgs.subcommand === 'reload') {
  process.exit(runReloadCommand());
}

// 'model' subcommand (#819) was removed with the local LLM evaluator (#1125,
// ADR 0030). Still recognized, so `remi model pull x` never reaches Claude as
// arguments; it explains the removal and exits 2.
if (parsedArgs.subcommand === 'model') {
  // process.stderr, not console.error: Bun colors console.error even when
  // piped, and a script checking this line should see plain text.
  process.stderr.write(`${MODEL_COMMAND_REMOVED_MESSAGE}\n`);
  process.exit(2);
}

// Handle 'unstick' subcommand (#617): SIGUSR2 -> force-release stuck daemon(s).
if (parsedArgs.subcommand === 'unstick') {
  const parsedPort = parsedArgs.subcommandArg ? Number(parsedArgs.subcommandArg) : Number.NaN;
  const targetPort = Number.isInteger(parsedPort) ? parsedPort : undefined;
  process.exit(runUnstickCommand(targetPort));
}

// Destructure into existing variable names for zero downstream changes
const cliPort = parsedArgs.port;
const cliNoTelegram = parsedArgs.noTelegram;
const cliMaxBulletLength = parsedArgs.maxBulletLength;
const cliSignalingUrl = parsedArgs.signalingUrl;
const cliNoRelay = parsedArgs.noRelay;
const relayWanted = !cliNoRelay && (parsedArgs.relay || remiConfig.network.relay);
const cliResume = parsedArgs.resume;
const cliShowSessions = parsedArgs.showSessions;
const cliInstall = parsedArgs.install;
const cliUninstall = parsedArgs.uninstall;
const cliSubcommand = parsedArgs.subcommand;
const cliSubcommandArg = parsedArgs.subcommandArg;
// `remi serve` (#542) boots the session-less hub: same boot sequence as
// `--daemon`, minus the single-session tail (see the `serveMode` branches
// further down). It is deliberately NOT among the start/stop/status/logs
// dispatch below, so it falls through to the shared daemon/wrapper boot path.
const serveMode = cliSubcommand === 'serve';
const cliDaemonMode = parsedArgs.daemonMode || serveMode;
// M1: only a hub-spawned session daemon, with the hub's IPC channel, can be delegated.
if (
  parsedArgs.internalDelegation &&
  (serveMode || !parsedArgs.daemonMode || typeof process.send !== 'function')
) {
  console.error('--internal-delegation is for session daemons the remi hub launches.');
  process.exit(2);
}
const cliPermanentCode = parsedArgs.permanentCode;
if (serveMode && !cliNoRelay && (parsedArgs.relay || remiConfig.network.relay)) {
  const notice = legacyRelayUrlNotice(cliSignalingUrl ?? remiConfig.network.signaling_url);
  if (notice) {
    console.error(notice);
    process.exit(1);
  }
}
const cliForce = parsedArgs.force;
const cliStopAll = parsedArgs.stopAll;
const cliUsePassphrase = parsedArgs.usePassphrase;
const cliDecrypt = parsedArgs.decrypt;
const cliEncrypt = parsedArgs.encrypt;
if (parsedArgs.noTofu)
  console.error('--no-tofu is retired (#873): unknown client keys always require local approval.');
const cliAuth = parsedArgs.auth;
const cliLabel = parsedArgs.label;
const cliPublicOnly = parsedArgs.publicOnly;
const cliBindHost = parsedArgs.bindHost;
/**
 * The host every listener in this process binds -- and therefore the ONLY host
 * a port bind-probe may be run against (#880). Declared here, next to the flag
 * it comes from, because the first probe happens during port auto-selection far
 * above where the auth block used to compute it; a probe against a different
 * host reports "free" for a port the real bind then fails on. On darwin the
 * probe for `127.0.0.1` or `0.0.0.0` also checks the other address of that pair,
 * so a loopback session cannot shadow a wildcard listener of another remi home
 * (#1854). A probe is advisory; the real bind is the final check. See port-utils.ts.
 */
const bindHost = cliBindHost ?? remiConfig.daemon.bind;
const cliRemoveFingerprint = parsedArgs.removeFingerprint;
const cliNoMdns = parsedArgs.noMdns;
const cliNetwork = parsedArgs.network;
const cliHost = parsedArgs.host;
const cliDir = parsedArgs.dir;
const cliRecent = parsedArgs.recent;
const cliPushSecret = parsedArgs.pushSecret ?? process.env['REMI_PUSH_SECRET'];
// Legacy-compatible children still need the environment form, never a secret
// in their argv (#1200). Once secure push activates, spawnRemiDaemon removes it
// and those children use the hub sender (#1679). Same-user environment access
// remains the known boundary in #1252; PTYs separately strip Remi credentials.
if (parsedArgs.pushSecret !== undefined) process.env['REMI_PUSH_SECRET'] = parsedArgs.pushSecret;
const cliOrphanTimeout = parsedArgs.orphanTimeout;
const claudeArgs = [...parsedArgs.claudeArgs];

// #1473: explicit CLI choice wins over the configured session default.
// Hub/management commands keep Claude; a hub explicitly selects each child's harness.
let { harnessId, remoteHarness } = resolveLaunchHarness(parsedArgs, remiConfig.harness.default);
const remiProfileEnv = process.env['REMI_PROFILE'] || undefined;
const hasConfiguredProfiles =
  !('error' in remiConfig.profiles) && Object.keys(remiConfig.profiles.entries).length > 0;
const CLAUDE_RESUME_ONLY =
  "--resume is remi's flag for Claude sessions; resume a Codex thread with `remi codex resume <thread id>` (`remi --sessions` lists the ids).";
const AGY_RESUME_ONLY =
  "--resume is remi's flag for Claude sessions; resume an Antigravity session with `remi agy -r <conversation id>` (`remi --sessions` lists the ids).";
function daemonResumeRefusal(harness: 'claude' | 'codex' | 'agy'): string {
  const form =
    harness === 'codex'
      ? 'remi codex --daemon -- resume <thread id>'
      : harness === 'agy'
        ? 'remi agy --daemon -- -r <conversation id>'
        : 'remi --daemon -- --resume <Claude-session-UUID>';
  return `remi: --daemon launches its harness with only the arguments after --, so a --resume before -- would be dropped; put the harness resume after --: ${form}`;
}
let resumeRecord: StoredSession | null = null;
{
  // `--host` sends only what follows `--`. `--resume` is remi's own flag, so `parseArgs` consumes it
  // and it is not a loose word (G2): without this a Claude `remi new --host h --resume X` looked X
  // up in the LOCAL store (Session not found, or a silently fresh remote session when a local one
  // held the id), the silent-drop class of G2 (#1204 round 2, P5).
  const resumeWithHost =
    cliHost !== undefined && cliResume !== undefined && isSessionLaunch(parsedArgs);
  // A session daemon launches its harness with only the words after `--` (`explicitArgs`), so a
  // top-level `--resume` was looked up in the session store and then dropped: the daemon started a
  // fresh session (#1810). Refused here, before the lookup, the chdir or any launch. The hub's own
  // resume path already puts the harness resume after `--` (`resumeThroughHub`).
  const resumeWithDaemon =
    parsedArgs.daemonMode && !serveMode && cliResume !== undefined && isSessionLaunch(parsedArgs);
  const refusal =
    resumeWithHost && harnessId === 'codex'
      ? 'remi: --resume is not sent to a remote host; for Codex put the resume after --: remi codex --host <host> -- resume <thread id>'
      : resumeWithHost && harnessId === 'agy'
        ? 'remi: --resume is not sent to a remote host; for Antigravity put -r after --: remi agy --host <host> -- -r <conversation id>'
        : resumeWithHost
          ? 'remi: --resume is not sent to a remote host; put it after --: -- --resume <uuid>'
          : harnessId !== 'claude' && harnessId !== 'codex' && harnessId !== 'agy'
            ? `This build has no ${harnessId} adapter.`
            : harnessId !== 'claude' && serveMode
              ? 'The hub hosts no session of its own, so it takes no --harness.'
              : resumeWithDaemon
                ? daemonResumeRefusal(harnessId)
                : harnessId === 'codex' &&
                    cliResume !== undefined &&
                    (parsedArgs.harness === 'codex' ||
                      cliSubcommand === 'codex' ||
                      !hasConfiguredProfiles)
                  ? CLAUDE_RESUME_ONLY
                  : harnessId === 'agy' &&
                      cliResume !== undefined &&
                      (parsedArgs.harness === 'agy' ||
                        cliSubcommand === 'agy' ||
                        !hasConfiguredProfiles)
                    ? AGY_RESUME_ONLY
                    : null;
  if (refusal !== null) {
    console.error(refusal);
    process.exit(2);
  }
}

if (cliDaemonMode) {
  setWrapperMode(false);
}

// ---------------------------------------------------------------------------
// Resolve remote target from positional arg (host:port/session format)
// Runs once for subcommands that accept session targets (attach, kill, detach)
// ---------------------------------------------------------------------------
import { type ResolvedTarget, TargetParseError, resolveTarget } from './cli/target-resolver.ts';

const envPort = process.env['REMI_PORT'] ? Number.parseInt(process.env['REMI_PORT']) : undefined;
let resolved: ResolvedTarget = {
  host: cliHost ?? 'localhost',
  port: cliPort ?? envPort ?? DEFAULT_BASE_PORT,
  targetId: cliSubcommandArg,
};
if (cliSubcommand === 'attach' || cliSubcommand === 'kill' || cliSubcommand === 'detach') {
  try {
    resolved = resolveTarget({
      subcommandArg: cliSubcommandArg,
      cliHost,
      cliPort: cliPort ?? envPort,
      defaultPort: DEFAULT_BASE_PORT,
    });
  } catch (err) {
    console.error(errorToString(err));
    if (err instanceof TargetParseError && err.suggestion) {
      console.error(`  Run: remi ${cliSubcommand} ${err.suggestion}`);
    }
    process.exit(1);
  }
}

// Handle --install / --uninstall
if (cliInstall || cliUninstall) {
  const refusal = serviceCommandRefusal(cliInstall ? '--install' : '--uninstall');
  if (refusal !== null) {
    console.error(refusal);
    process.exit(1);
  }
  const platform = process.platform;
  const home = os.homedir();
  // Prefer the PATH-resolved `remi` (a symlink like /opt/homebrew/bin/remi
  // survives a brew upgrade) over process.execPath (a versioned Cellar path
  // baked at install time breaks when the old keg is removed, #542).
  const pathResolved = Bun.which('remi');
  const binaryPath = pathResolved ?? process.execPath;

  if (platform === 'darwin') {
    // Template rationale (serve-not-daemon, KeepAlive semantics) lives with
    // the builder in service-templates.ts.
    const { launchAgentPath, buildLaunchAgentPlist } = await import('./cli/service-templates.ts');
    const dest = launchAgentPath(home);

    if (cliInstall) {
      const content = buildLaunchAgentPlist(binaryPath, home);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // The plist's log paths are `~/.remi` (service-templates.ts) and the
      // service does not inherit this shell's REMI_HOME, so this stays the
      // default directory rather than `remiHome()`.
      fs.mkdirSync(path.join(home, '.remi'), { recursive: true });
      const uid = process.getuid?.() ?? 501;
      // Idempotent reinstall: bootstrap fails if the label is already
      // loaded, so boot out any prior install first (best-effort).
      if (fs.existsSync(dest)) {
        Bun.spawnSync(['launchctl', 'bootout', `gui/${uid}`, dest]);
      }
      fs.writeFileSync(dest, content);
      const result = Bun.spawnSync(['launchctl', 'bootstrap', `gui/${uid}`, dest]);
      if (result.exitCode === 0) {
        console.log(`Installed LaunchAgent: ${dest}`);
        console.log(`Hub binary: ${binaryPath}${pathResolved ? ' (PATH-resolved)' : ''}`);
        if (!pathResolved) {
          console.log('note: no `remi` on PATH; the absolute binary path was baked into the');
          console.log('LaunchAgent. Re-run `remi --install` after upgrading remi.');
        } else if (fs.realpathSync(pathResolved) !== fs.realpathSync(process.execPath)) {
          // A dev running --install from a local dist/remi while a different
          // remi sits on PATH would otherwise silently bake the OTHER binary.
          console.log('note: PATH remi differs from the binary running --install');
          console.log(`  LaunchAgent will run: ${fs.realpathSync(pathResolved)}`);
          console.log(`  You are running:      ${fs.realpathSync(process.execPath)}`);
        }
        console.log('The Remi hub will start automatically on login.');
      } else {
        console.error(`Failed to load LaunchAgent: ${result.stderr.toString()}`);
        process.exit(1);
      }
    } else {
      if (fs.existsSync(dest)) {
        const uid = process.getuid?.() ?? 501;
        // Deleting the plist does NOT unload a loaded job — bootout does. A
        // non-zero exit is benign when the job simply wasn't loaded, but on
        // any other failure the hub would keep running while we report
        // "Removed", so surface it instead of claiming success silently.
        const bootout = Bun.spawnSync(['launchctl', 'bootout', `gui/${uid}`, dest]);
        if (bootout.exitCode !== 0) {
          const detail = bootout.stderr.toString().trim();
          console.log(
            `note: launchctl bootout exited ${bootout.exitCode}${detail ? ` (${detail})` : ''} — fine if the agent was not loaded; if the hub is still running, stop it with \`remi stop\`.`,
          );
        }
        fs.unlinkSync(dest);
        console.log(`Removed LaunchAgent: ${dest}`);
      } else {
        console.log('No LaunchAgent installed.');
      }
    }
  } else if (platform === 'linux') {
    const { systemdUnitPath, buildSystemdUnit } = await import('./cli/service-templates.ts');
    const dest = systemdUnitPath(home);
    const serviceDir = path.dirname(dest);

    if (cliInstall) {
      fs.mkdirSync(serviceDir, { recursive: true });
      fs.writeFileSync(dest, buildSystemdUnit(binaryPath));
      Bun.spawnSync(['systemctl', '--user', 'daemon-reload']);
      const result = Bun.spawnSync(['systemctl', '--user', 'enable', '--now', 'remi.service']);
      if (result.exitCode === 0) {
        console.log(`Installed systemd user service: ${dest}`);
        console.log('Remi will start automatically on login.');
      } else {
        console.error(`Failed to enable service: ${result.stderr.toString()}`);
        process.exit(1);
      }
    } else {
      if (fs.existsSync(dest)) {
        // Same rationale as the darwin branch: `disable --now` is what stops
        // the running unit; deleting the file alone leaves it running.
        const disable = Bun.spawnSync(['systemctl', '--user', 'disable', '--now', 'remi.service']);
        if (disable.exitCode !== 0) {
          const detail = disable.stderr.toString().trim();
          console.log(
            `note: systemctl disable --now exited ${disable.exitCode}${detail ? ` (${detail})` : ''} — fine if the unit was not active; if the hub is still running, stop it with \`remi stop\`.`,
          );
        }
        fs.unlinkSync(dest);
        Bun.spawnSync(['systemctl', '--user', 'daemon-reload']);
        console.log(`Removed systemd user service: ${dest}`);
      } else {
        console.log('No systemd service installed.');
      }
    }
  } else {
    console.error(`Autostart not supported on ${platform}. Run remi --daemon manually.`);
    process.exit(1);
  }
  process.exit(0);
}

// `remi pair` (#1275, ADR 0037): pair a phone by QR, approved at this terminal.
if (cliSubcommand === 'pair') {
  if (parsedArgs.relay && cliNoRelay) {
    console.error(
      'Choose remi pair for direct QR or remi pair --relay; do not combine --relay and --no-relay.',
    );
    process.exit(1);
  }
  if (parsedArgs.relay) {
    const { runRelayCommand } = await import('./cli/cmd-relay.ts');
    process.exit(await runRelayCommand('pair', parsedArgs.subcommandArgs, cliPort));
  }
  const { runPairCommand } = await import('./cli/cmd-pair.ts');
  process.exit(
    await runPairCommand({
      ...(cliHost !== undefined && { host: cliHost }),
      ...(parsedArgs.qrVersion !== undefined && { qrVersion: parsedArgs.qrVersion }),
    }),
  );
}

// Handle key management subcommands (keygen, export-key, import-key, authorize, keys)
{
  const { isKeysSubcommand, runKeysCommand } = await import('./cli/cmd-keys.ts');
  if (isKeysSubcommand(cliSubcommand)) {
    process.exit(
      await runKeysCommand(cliSubcommand, {
        ...(cliSubcommandArg !== undefined && { subcommandArg: cliSubcommandArg }),
        ...(cliUsePassphrase !== undefined && { usePassphrase: cliUsePassphrase }),
        ...(cliDecrypt !== undefined && { decrypt: cliDecrypt }),
        ...(cliEncrypt !== undefined && { encrypt: cliEncrypt }),
        ...(cliForce !== undefined && { force: cliForce }),
        ...(cliPublicOnly !== undefined && { publicOnly: cliPublicOnly }),
        ...(cliLabel !== undefined && { label: cliLabel }),
        ...(cliRemoveFingerprint !== undefined && { removeFingerprint: cliRemoveFingerprint }),
        subcommandArgs: parsedArgs.subcommandArgs,
      }),
    );
  }
}

// Retire the v1 trust-on-first-use code path before any daemon or harness startup.
if (cliSubcommand === 'code' || cliPermanentCode) {
  console.error(
    'Connection codes are retired. Start the hub with --relay, then use remi pair --relay.',
  );
  process.exit(1);
}
if (cliSubcommand === 'devices') {
  const { runRelayCommand } = await import('./cli/cmd-relay.ts');
  process.exit(await runRelayCommand(cliSubcommand, parsedArgs.subcommandArgs, cliPort));
}

// Handle daemon lifecycle commands: start, stop, status, logs
if (
  cliSubcommand === 'start' ||
  cliSubcommand === 'stop' ||
  cliSubcommand === 'status' ||
  cliSubcommand === 'logs'
) {
  const { runDaemonLifecycleCommand } = await import('./cli/cmd-daemon.ts');
  process.exit(
    await runDaemonLifecycleCommand(cliSubcommand, {
      ...(cliPort !== undefined && { port: cliPort }),
      ...(cliBindHost !== undefined && { bindHost: cliBindHost }),
      resolvedBindHost: bindHost,
      basePort: loadedConfig.config.daemon.base_port,
      portRange: loadedConfig.config.daemon.port_range,
      ...(cliAuth !== undefined && { auth: cliAuth }),
      noMdns: cliNoMdns,
      noRelay: cliNoRelay,
      relay: parsedArgs.relay,
      noTelegram: cliNoTelegram,
      permanentCode: cliPermanentCode,
      ...(cliSignalingUrl !== undefined && { signalingUrl: cliSignalingUrl }),
      ...(cliPushSecret !== undefined && { pushSecret: cliPushSecret }),
      legacyPushEnabled: remiConfig.notifications.legacy_push_enabled,
      ...(cliOrphanTimeout !== undefined && { orphanTimeout: cliOrphanTimeout }),
      remiVersion: REMI_VERSION,
      all: cliStopAll,
    }),
  );
}

// Live sessions registry: shared by subcommands and daemon/wrapper mode.
// Instantiated early so subcommand handlers (ls, attach, kill) can use it.
const liveSessionsRegistry = new SessionRegistryFile();

// Handle 'ls' subcommand: query live sessions from running daemon(s)
if (cliSubcommand === 'ls') {
  const { runLsCommand } = await import('./cli/cmd-ls.ts');
  process.exit(
    await runLsCommand(
      {
        ...(cliPort !== undefined && { port: cliPort }),
        ...(cliHost !== undefined && { host: cliHost }),
        network: cliNetwork,
        remiVersion: REMI_VERSION,
      },
      liveSessionsRegistry,
    ),
  );
}

// Handle 'recent' subcommand: browse recent project directories
if (cliSubcommand === 'recent') {
  const { runRecentCommand } = await import('./cli/cmd-recent.ts');
  process.exit(
    await runRecentCommand(
      {
        ...(cliPort !== undefined && { port: cliPort }),
        ...(cliHost !== undefined && { host: cliHost }),
      },
      () => getRecentDirectories(new SessionStore(), 20),
    ),
  );
}

// Handle 'kill' subcommand: kill a session by name or ID
if (cliSubcommand === 'kill') {
  const { runKillCommand } = await import('./cli/cmd-kill.ts');
  process.exit(
    await runKillCommand(resolved, {
      getLivePorts: () => liveSessionsRegistry.getLivePorts(),
      listLive: () => liveSessionsRegistry.listLive(),
      explicitPort: cliPort,
    }),
  );
}

// Handle 'detach' subcommand: detach from a session without killing it
if (cliSubcommand === 'detach') {
  const { runDetachCommand } = await import('./cli/cmd-detach.ts');
  process.exit(
    await runDetachCommand(resolved, {
      getLivePorts: () => liveSessionsRegistry.getLivePorts(),
      explicitPort: cliPort,
    }),
  );
}

// Handle 'attach' subcommand: attach terminal to an orphaned session
if (cliSubcommand === 'attach') {
  const { runAttachCommand } = await import('./cli/cmd-attach.ts');
  process.exit(
    await runAttachCommand(
      resolved,
      {
        ...(cliPort !== undefined && { port: cliPort }),
        ...(cliHost !== undefined && { host: cliHost }),
        ...(cliSubcommandArg !== undefined && { subcommandArg: cliSubcommandArg }),
      },
      { store: new SessionStore(), registry: liveSessionsRegistry },
      { out: console.log, err: console.error, log },
    ),
  );
}

// Handle --sessions quickly
if (cliShowSessions) {
  const store = new SessionStore();
  const allSessions = store.list();
  const filter = cliShowSessions; // 'running' | 'all' | 'exited'
  const sessions = allSessions.filter((s) => {
    if (filter === 'all') return true;
    if (filter === 'exited') return s.exitedAt !== null;
    return s.exitedAt === null; // 'running'
  });

  if (sessions.length === 0) {
    if (filter === 'running') {
      console.log('No running sessions.');
      const exitedCount = allSessions.filter((s) => s.exitedAt !== null).length;
      if (exitedCount > 0) {
        console.log(`  ${exitedCount} exited session(s). Use --sessions all to show.`);
      }
    } else {
      console.log('No stored sessions.');
    }
  } else {
    for (const s of sessions) {
      const status = s.exitedAt ? `exited (${s.exitCode})` : 'running';
      // The harness's own id, labeled with its harness: `claude:<first 8>` for a
      // Claude record, `codex:<last 8>` for a Codex one (#1176; a Codex thread id
      // is a UUIDv7, whose first eight characters are a timestamp). A Claude record
      // with no id yet prints no label, as it always did; a record of another
      // harness with none prints `<harness>:-`, so it never reads as an
      // id-less Claude one.
      const claude = isClaudeRecord(s);
      const recordedId = claude ? s.claudeSessionId : (s.harnessSessionId ?? null);
      const idLabel = recordedId
        ? ` ${storedHarness(s)}:${claude ? recordedId.slice(0, 8) : shortThreadId(recordedId)}`
        : claude
          ? ''
          : ` ${storedHarness(s)}:-`;
      console.log(
        `  ${s.remiSessionId.slice(0, 8)}  ${status}  ${s.projectPath}${idLabel}  ${s.startedAt}`,
      );
      // `remi codex resume` takes the whole thread id, which the label above cuts, and runs in
      // the current directory, so the line changes into the session's own.
      if (s.harness === 'codex' && s.exitedAt !== null && recordedId) {
        console.log(`      resume: ${codexResumeCommand(s.projectPath, recordedId, s.profile)}`);
      } else if (s.harness === 'agy' && s.exitedAt !== null && recordedId) {
        console.log(`      resume: ${agyResumeCommand(s.projectPath, recordedId, s.profile)}`);
      }
    }
    if (filter === 'running') {
      const exitedCount = allSessions.filter((s) => s.exitedAt !== null).length;
      if (exitedCount > 0) {
        console.log(`\n  ${exitedCount} exited session(s) hidden. Use --sessions all to show.`);
      }
    }
  }
  process.exit(0);
}

// Handle --resume: look up session and inject claude --resume args
if (cliResume !== undefined) {
  const store = new SessionStore();
  let session: StoredSession | null = null;

  try {
    if (cliResume === true) {
      session = store.getMostRecent('claude');
      if (!session) {
        console.error('No sessions to resume. Run `remi --sessions` to see stored sessions.');
        process.exit(1);
      }
    } else {
      // Resolve exact Remi, unique Remi prefix, then Claude identity without
      // ever selecting the first row when the store is ambiguous. A session
      // that ran under another harness is refused, not resumed as Claude.
      session = resolveStoredSession(store.list(), cliResume as string, { harness: 'claude' });
    }
  } catch (err) {
    const reason =
      err instanceof AmbiguousSessionIdentityError || err instanceof SessionHarnessMismatchError
        ? err.message
        : `Could not read stored sessions: ${errorToString(err)}`;
    console.error(reason);
    process.exit(1);
  }

  if (!session) {
    console.error(`Session not found: ${cliResume}`);
    console.error('Run `remi --sessions` to see stored sessions.');
    process.exit(1);
  }
  if (!cliDaemonMode) resumeRecord = session;

  if (!session.claudeSessionId) {
    console.error(
      `Session ${session.remiSessionId.slice(0, 8)} has no Claude session ID (was it too short-lived?).`,
    );
    process.exit(1);
  }

  // Inject --resume into Claude args. This is the same flag as
  // `ClaudeHarness.resumeArgs` (harness/claude.ts); this block runs at module
  // top level, before `harness` is constructed below, so it cannot call it.
  // Change Claude's resume flag in both places.
  claudeArgs.unshift('--resume', session.claudeSessionId);
  log(
    `Resuming session ${session.remiSessionId.slice(0, 8)} (claude: ${session.claudeSessionId.slice(0, 8)}) in ${session.projectPath}`,
  );

  // Change to stored project path
  try {
    process.chdir(session.projectPath);
  } catch {
    logError(`Cannot change to stored project path: ${session.projectPath}`);
  }
}

// ---------------------------------------------------------------------------
// Handle 'new' subcommand enhancements: --host, --dir, --recent
// ---------------------------------------------------------------------------

// remi new --host (and `remi codex --host`): create session on remote daemon, then auto-attach
if (isSessionLaunch(parsedArgs) && cliHost) {
  if (remiProfileEnv && remiProfileEnv !== 'default')
    console.error(
      'REMI_PROFILE applies to this machine only; the remote machine chooses by its own folder mapping or default.',
    );
  // Only the words after `--` go to the remote session. A loose one used to be dropped without a
  // word, so the host started its own defaults (a fresh session where a resume was typed, its own
  // sandbox where `-s read-only` was): refused instead, before anything is sent (#1179 review, G2).
  const loose = looseArgs(parsedArgs);
  if (loose.length > 0) {
    console.error(
      `remi: arguments for the remote session go after \`--\` (for example \`remi codex --host <host> -- -m <model>\`); not sent: ${loose.join(' ')}`,
    );
    process.exit(2);
  }

  // Support host:path syntax (e.g. yahyas-mcm:~/Documents/git/project)
  const { host: effectiveHost, directory: hostDir } = parseHostPath(cliHost);

  const resolvedPort =
    cliPort ??
    (process.env['REMI_PORT'] ? Number.parseInt(process.env['REMI_PORT']) : DEFAULT_BASE_PORT);

  let directory = cliDir ?? hostDir;

  // --recent: fetch remote recent dirs and pick one
  if (cliRecent) {
    const { fetchRecentDirectories } = await import('./cli/recent-client.ts');
    const { pickDirectory } = await import('./cli/directory-picker.ts');
    let dirs: Awaited<ReturnType<typeof fetchRecentDirectories>>;
    try {
      dirs = await fetchRecentDirectories(effectiveHost, resolvedPort);
    } catch (err) {
      console.error(errorToString(err));
      process.exit(1);
    }
    if (dirs.length === 0) {
      console.error('No recent directories found on remote daemon.');
      process.exit(1);
    }
    const picked = await pickDirectory(dirs);
    if (!picked) {
      process.exit(0);
    }
    directory = picked;
  }

  // Create session on remote daemon and auto-attach
  const { runRemoteNew, RemoteProfileUnsupported } = await import('./cli/remote-new-client.ts');
  try {
    const result = await runRemoteNew({
      host: effectiveHost,
      port: resolvedPort,
      directory,
      // Explicit choices and configured Codex are named. Implicit Claude retains the legacy
      // omitted field. The remote daemon still validates the arguments after `--`.
      harness: remoteHarness,
      args: parsedArgs.explicitArgs,
      profile: parsedArgs.remiProfile,
    });
    process.exit(result.exitCode);
  } catch (err) {
    console.error(errorToString(err));
    process.exit(err instanceof RemoteProfileUnsupported ? 2 : 1);
  }
}

// remi new --recent (local): pick directory from recent, chdir, then fall through to wrapper
if (isSessionLaunch(parsedArgs) && cliRecent && !cliHost) {
  // A refused Codex/Antigravity argument is refused before the interactive picker, not after it.
  if (harnessId === 'codex') {
    const args = validateCodexArgs(parsedArgs.passthroughArgs);
    if (!args.ok) {
      console.error(args.error);
      process.exit(2);
    }
  } else if (harnessId === 'agy') {
    const args = validateAgyArgs(cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.claudeArgs);
    if (!args.ok) {
      console.error(args.error);
      process.exit(2);
    }
  }
  const store = new SessionStore();
  const directories = getRecentDirectories(store, 20);
  if (directories.length === 0) {
    console.error('No recent directories found.');
    process.exit(1);
  }
  const { pickDirectory } = await import('./cli/directory-picker.ts');
  const picked = await pickDirectory(directories);
  if (!picked) {
    process.exit(0);
  }
  const dirResult = resolveDirectory(picked);
  if ('error' in dirResult) {
    console.error(dirResult.error);
    process.exit(1);
  }
  process.chdir(dirResult.resolved);
}

// remi new --dir (local): chdir to specified directory, then fall through to wrapper
if (isSessionLaunch(parsedArgs) && cliDir && !cliHost) {
  const dirResult = resolveDirectory(cliDir);
  if ('error' in dirResult) {
    console.error(dirResult.error);
    process.exit(1);
  }
  process.chdir(dirResult.resolved);
}

import type { CodexUsageSink } from './harness/types.ts';
import { deliverProfileUsageWarning } from './notifications/profile-usage-warning.ts';
import { ClaudeLimitWait, hasClaudeLimitWait } from './profiles/claude-limit-wait.ts';
import { configWarnings } from './profiles/config-warnings.ts';
import { currentProfiles, currentProfilesStrict } from './profiles/current-profiles.ts';
import { inProcessResumeRefusal } from './profiles/in-process-resume.ts';
import { checkLogin } from './profiles/login-check.ts';
import {
  type Profile,
  type Profiles,
  profileCheckTimeoutSeconds,
} from './profiles/profile-config.ts';
import { profileLaunchEnvironment } from './profiles/profile-env.ts';
// A session daemon selects once, after its working directory is known and
// before constructing the harness or transcript discovery.
import { resolveProfile } from './profiles/resolve-profile.ts';
import { resumeProfile as validateResumeProfile } from './profiles/resume-profile.ts';
import {
  RemotePolicyScope,
  makeIsHiddenSessionOwner,
  makeResumeOwner,
  readProfileSidecar,
  sessionProfileOwner,
} from './profiles/session-owner.ts';
import { sessionProfileRef } from './profiles/session-profile-ref.ts';
import { sweepSessionUsage } from './profiles/session-usage-sweep.ts';
import { ClaudeSessionUsage, readProfileLimitWait } from './profiles/session-usage.ts';
import { UsageHomeSymlinkError, usageFingerprint, usageKey } from './profiles/usage-key.ts';
import {
  type RefreshOwner,
  UsageRefreshMailbox,
  refreshNonce,
} from './profiles/usage-refresh-mailbox.ts';
import {
  type RefreshCandidate,
  UsageRefresh,
  createRefreshDiscoveryPolicy,
} from './profiles/usage-refresh.ts';
import { UsageStore } from './profiles/usage-store.ts';
import {
  isProfileHidden,
  profileTranscriptPrimary,
  visibleProfileRoots,
} from './profiles/visibility.ts';
import { SessionProfilesFile } from './session/session-profiles-file.ts';

let selectedProfile: Profile | undefined;
let launchEnvironment: Record<string, string | undefined> | undefined;
let profileMetadata: Pick<StoredSession, 'profile' | 'profileSnapshot'> | undefined;
if (isSessionLaunch(parsedArgs) && !serveMode) {
  function refuseProfile(message: string): never {
    console.error(message);
    log(message);
    process.exit(cliDaemonMode ? PROFILE_REFUSED_EXIT_CODE : 1);
  }
  if (!resumeRecord && harnessId === 'claude') {
    const args = cliDaemonMode ? parsedArgs.explicitArgs : claudeArgs;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const id =
        arg === '--resume' || arg === '-r'
          ? args[i + 1]
          : arg?.startsWith('--resume=')
            ? arg.slice(9)
            : undefined;
      if (id && uuid.test(id)) {
        try {
          resumeRecord = new SessionStore().findResumableByClaudeSessionId(id.toLowerCase());
        } catch (error) {
          if (hasConfiguredProfiles) refuseProfile(errorToString(error));
          log(`Could not read resume records: ${errorToString(error)}`);
        }
        break;
      }
    }
  }
  if (!resumeRecord && harnessId === 'codex') {
    const args = validateCodexArgs(
      cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.passthroughArgs,
    );
    if (args.ok && args.resumeThreadId) {
      try {
        resumeRecord =
          new SessionStore()
            .list()
            .find(
              (s) =>
                s.harness === 'codex' && s.harnessSessionId?.toLowerCase() === args.resumeThreadId,
            ) ?? null;
      } catch (error) {
        if (hasConfiguredProfiles) refuseProfile(errorToString(error));
        log(`Could not read resume records: ${errorToString(error)}`);
      }
    }
  }
  if (!resumeRecord && harnessId === 'agy') {
    const args = validateAgyArgs(cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.claudeArgs);
    if (args.ok && args.resumeConversationId) {
      try {
        resumeRecord =
          new SessionStore()
            .list()
            .find(
              (s) =>
                s.harness === 'agy' &&
                s.harnessSessionId?.toLowerCase() === args.resumeConversationId,
            ) ?? null;
      } catch (error) {
        if (hasConfiguredProfiles) refuseProfile(errorToString(error));
        log(`Could not read resume records: ${errorToString(error)}`);
      }
    }
  }
  let resumeProfile: string | undefined;
  if (resumeRecord) {
    const checked = validateResumeProfile(
      resumeRecord,
      remiConfig.profiles,
      new SessionProfilesFile(REMI_DIR),
    );
    if ('error' in checked) refuseProfile(checked.error);
    resumeProfile = checked.id;
    const recordedProfile = checked.id;
    if (
      (parsedArgs.remiProfile && parsedArgs.remiProfile !== recordedProfile) ||
      (!cliDaemonMode && remiProfileEnv && remiProfileEnv !== recordedProfile)
    )
      refuseProfile(
        `This session belongs to profile ${recordedProfile}. Resume it without --remi-profile, or with --remi-profile ${recordedProfile}.`,
      );
  }
  const resolution = resolveProfile({
    profiles: remiConfig.profiles,
    cwd: process.cwd(),
    ...(resumeRecord
      ? { flag: resumeProfile as string }
      : {
          ...(parsedArgs.remiProfile !== undefined && { flag: parsedArgs.remiProfile }),
          ...(remiProfileEnv !== undefined && { envValue: remiProfileEnv }),
        }),
  });
  if ('error' in resolution) refuseProfile(resolution.error);
  if (resolution.warning) {
    console.error(resolution.warning);
    log(resolution.warning);
  }
  if (resolution.id !== 'default') {
    if ('error' in remiConfig.profiles) refuseProfile(remiConfig.profiles.error);
    try {
      new SessionProfilesFile().assertReadable();
    } catch {
      refuseProfile(
        `Could not read ${path.join(REMI_DIR, 'session-profiles.json')}, which records session profiles; a profile session cannot start until it is repaired or moved aside.`,
      );
    }
    selectedProfile = remiConfig.profiles.entries[resolution.id];
    if (!selectedProfile) refuseProfile(`Unknown profile ${resolution.id}. Run remi profile ls.`);
    const explicitHarness =
      parsedArgs.harness ??
      (cliSubcommand === 'codex' || cliSubcommand === 'claude' || cliSubcommand === 'agy'
        ? cliSubcommand
        : undefined);
    harnessId =
      cliResume !== undefined
        ? 'claude'
        : (explicitHarness ?? selectedProfile.harness ?? remiConfig.harness.default);
    if (harnessId === 'agy') refuseProfile(`Profile ${resolution.id} does not configure agy.`);
    if (harnessId !== 'claude' && harnessId !== 'codex')
      refuseProfile(`This build has no ${harnessId} adapter.`);
    const spec = selectedProfile[harnessId];
    if (!spec) refuseProfile(`Profile ${resolution.id} does not configure ${harnessId}.`);
    if (spec.expects !== 'subscription' && spec.expects !== 'api_key')
      refuseProfile(
        `Profile ${resolution.id} expects ${spec.expects}, which this build does not support.`,
      );
    try {
      launchEnvironment = profileLaunchEnvironment(process.env, resolution.id, selectedProfile);
    } catch (error) {
      refuseProfile(errorToString(error));
    }
    const status = await checkLogin({
      harness: harnessId,
      expects: spec.expects,
      env: launchEnvironment,
      cwd: process.cwd(),
      timeoutMs: profileCheckTimeoutSeconds(remiConfig.profiles) * 1000,
      log,
    });
    if (status.login === 'signed_out')
      refuseProfile(
        `Profile ${resolution.id} is not signed in to ${harnessId}. Run: remi profile login ${resolution.id} --harness ${harnessId}`,
      );
    if (status.login === 'not_own_login')
      refuseProfile(`This profile's login is not what will be used (${status.source ?? 'other'}).`);
    if (status.login === 'unknown')
      refuseProfile(
        `Could not confirm the sign-in of profile ${resolution.id} (${status.reason ?? 'error'}). Run: remi profile ls`,
      );
    if (selectedProfile.claude) {
      for (const warning of configWarnings({
        claudeDir: selectedProfile.claude.dir,
        expects: selectedProfile.claude.expects,
        cwd: process.cwd(),
      })) {
        const message = `Profile warning: ${warning.source}: ${warning.key}`;
        console.error(message);
        log(message);
      }
    }
    profileMetadata = {
      profile: resolution.id,
      profileSnapshot: {
        revision: selectedProfile.revision,
        label: selectedProfile.label,
        ...(selectedProfile.claude && {
          claudeDir: selectedProfile.claude.dir,
          claudeExpects: selectedProfile.claude.expects,
        }),
        ...(selectedProfile.codex && {
          codexDir: selectedProfile.codex.dir,
          codexExpects: selectedProfile.codex.expects,
        }),
      },
    };
    updateRemiStatus({ profileLabel: selectedProfile.label });
    if (harnessId === 'claude') claudeArgs.unshift(...selectedProfile.args);
  } else if (cliResume !== undefined && (harnessId === 'codex' || harnessId === 'agy')) {
    console.error(harnessId === 'codex' ? CLAUDE_RESUME_ONLY : AGY_RESUME_ONLY);
    process.exit(2);
  }
}

// #1025: `gitInfo` above was computed from process.cwd() at module load,
// before args were parsed — a hub-spawned child inherits the hub's cwd, so
// that snapshot named the hub's repo/branch. The --resume/--recent/--dir
// chdirs above (if any) have now settled process.cwd() on the real session
// directory; refresh the status snapshot from it. `remi serve` never chdirs
// here, so this is a no-op and the hub keeps reporting its own cwd.
updateRemiStatus(detectGitInfo());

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

let daemonTls: ReturnType<typeof loadDaemonTls>;
try {
  daemonTls = loadDaemonTls(remiConfig.daemon.tls, CONFIG_PATH);
} catch {
  console.error('TLS_CONFIG_INVALID: cannot load configured TLS files.');
  process.exit(1);
}
const configAuth = remiConfig.auth.enabled;
const authEnabled = cliAuth ?? configAuth !== false;
const publicWsScheme = daemonTls ? 'wss' : 'ws';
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
const hubBasePort = serveMode ? remiConfig.daemon.base_port : loadedConfig.config.daemon.base_port;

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
    console.error(`All remi ports in range ${remiConfig.daemon.base_port}-${rangeEnd} are in use.`);
    console.error('Use --port to specify a different port, or stop an existing remi session.');
    process.exit(1);
  }
  PORT = autoPort;
}
if (!serveMode && PORT === hubBasePort) {
  console.error(`Port ${hubBasePort} is reserved for the remi hub.`);
  process.exit(1);
}
// Update per-port status file path now that PORT is finalized
STATUS_FILE = path.join(REMI_DIR, `status-${PORT}.json`);

const MAX_BULLET_LENGTH = cliMaxBulletLength ?? remiConfig.display.max_bullet_length;
const TELEGRAM_TOKEN = remiConfig.telegram.bot_token || undefined;
// Telegram disabled: multi-daemon 409 conflicts (issue #285). Re-enable when addressed.
const TELEGRAM_ENABLED = false;
if (TELEGRAM_TOKEN) {
  console.warn('[Telegram] Telegram notifications are currently disabled (multi-daemon conflict)');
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
/**
 * A3b: the Antigravity backend, chosen once. `--backend` (before `--`) on a local launch; for a
 * session the hub starts (a create request, a delegated launch), only the host's
 * `[agy] hub_backend`. Absent both, the PTY backend.
 */
const agyBackend: 'pty' | 'acp' =
  harnessId !== 'agy'
    ? 'pty'
    : (parsedArgs.agyBackend ??
      (process.env['REMI_SPAWNED_CHILD'] === '1' || parsedArgs.internalDelegation
        ? remiConfig.agy.hub_backend
        : 'pty'));
const harnessSessions: Map<UUID, RegisteredHarnessSession> = new Map();
/** The session list's and hello_ack's `acceptsTypedChat` (#1881 P2): the static chat writer. */
function sessionAcceptsChat(sessionId: UUID): boolean | undefined {
  const session = harnessSessions.get(sessionId);
  // A3b: an ACP writer takes chat only from signed connections, so not with authentication off,
  // and never again once it is retired (fenced, or its session ended).
  if (session?.promptWriter !== undefined && (!authEnabled || session.promptWriter.retired())) {
    return false;
  }
  return sessionHasChatWriter(session);
}
const usageRefreshClosers = new Map<UUID, () => void>();
function disposeUsageRefresh(sessionId: UUID): void {
  const close = usageRefreshClosers.get(sessionId);
  usageRefreshClosers.delete(sessionId);
  close?.();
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
// Created before the message API or harness can emit; retired before teardown, finished after the
// disposal's dismissals are out (#1200).
const securePushContexts = new SecurePushContexts({
  questionFor: (sessionId, questionId) => sessionRegistry.getQuestion(sessionId, questionId),
  validityFor: (sessionId, questionId) =>
    harnessSessions.get(sessionId)?.decisions.answerValidity(questionId) ?? { kind: 'closed' },
});
const securePushRuntimes = new Map<UUID, SecurePushRuntime>();
let securePushService: SecurePushService | undefined;
let nativeAnswerLedger: NativeAnswerLedger | undefined;
let notificationHostService: NotificationHostService | undefined;
let localPushForwardService: LocalPushForwardService | undefined;
let imageStagingService: ImageStagingService | undefined;
let imageInsertionCoordinator: ImageInsertionCoordinator | undefined;
let structuredChatService: StructuredChatService | undefined;
let browserLinkService: BrowserLinkService | undefined;
const terminalViewService: { current?: TerminalViewService } = {};
let browserSessionHost: BrowserLinkSessionHost | undefined;
let fileDownloadSessionHost: FileDownloadSessionHost | undefined;
const terminalCaptureHost = new TerminalCaptureHost(REMI_DIR);
const directConnectionFor = (id: UUID) => {
  const adapter = registry.getAdapter('websocket');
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
      send: (connectionId, message) => sendToConnection(connectionId, message),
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
  return Boolean(imageStagingService?.isAvailable(id) && imageInsertionCoordinator);
};
const capabilitiesForConnection = (
  id: UUID,
  options?: { terminalView?: boolean; structuredChat?: boolean },
): readonly string[] => [
  ...DAEMON_CAPABILITIES,
  ...(serveMode ? HUB_CAPABILITIES : []),
  ...(fileDownloadSessionHost?.service?.isAvailable(id) ? ['file_download'] : []),
  ...(browserLinkService?.isAvailable(id) ? [BROWSER_LINKS_CAPABILITY] : []),
  ...((options?.terminalView ?? terminalViewService.current?.isAvailable(id))
    ? ['terminal_view']
    : []),
  ...(isNativeImageCaller(id)
    ? canServeNativeImageIngress(id)
      ? [IMAGE_STAGING_CAPABILITY, IMAGE_INSERTION_CAPABILITY, NATIVE_IMAGE_INGRESS_CAPABILITY]
      : []
    : imageStagingService?.isAvailable(id)
      ? [
          IMAGE_STAGING_CAPABILITY,
          ...(imageInsertionCoordinator ? [IMAGE_INSERTION_CAPABILITY] : []),
        ]
      : []),
  ...((options?.structuredChat ?? structuredChatService?.isAvailable(id))
    ? [STRUCTURED_CHAT_CAPABILITY]
    : []),
  // #1818: a Claude session with a running hook server reports Claude's own acceptance of each
  // chat message typed into it (`user_input_result`); a hub, Codex and a failed hook server do not.
  ...(harnessId === 'claude' && hookServer !== null ? [CHAT_ACCEPTANCE_CAPABILITY] : []),
  // A3b: an agy ACP session reports agy's own settlement of each prompt a chat message sent.
  ...(agyBackend === 'acp' && !serveMode && authEnabled ? [CHAT_ACCEPTANCE_CAPABILITY] : []),
  // #1751: session daemons (Claude with hook server, or Codex) advertise session compaction.
  ...(!serveMode && (harnessId === 'codex' || (harnessId === 'claude' && hookServer !== null))
    ? [SESSION_COMPACTION_CAPABILITY]
    : []),
  ...(notificationHostService?.isAvailable(id) ? ['notifications'] : []),
  ...(configEventHandlers?.capabilitiesFor(id) ?? []),
];
function securePushForSession(sessionId: UUID): SecureSessionPush | undefined {
  const runtime = securePushRuntimes.get(sessionId);
  return runtime ? securePushService?.forRuntime(runtime) : undefined;
}
function finishSecurePushRuntime(sessionId: UUID, expected?: SecurePushRuntime): void {
  const runtime = securePushRuntimes.get(sessionId);
  if (!runtime || (expected && runtime !== expected)) return;
  securePushContexts.finish(runtime);
  securePushRuntimes.delete(sessionId);
}
/** How long a teardown waits for the dismissals its session's disposal emitted (#1200, B3). */
const SECURE_TEARDOWN_WAIT_MS = 3000;
/**
 * First step of every teardown: nothing new and nothing actionable can be pushed from the
 * runtime, but the dismissals of cards it already pushed still can (B3). The session's disposal
 * emits those dismissals; `closeSecurePushRuntime` follows it.
 */
function retireSecurePushRuntime(sessionId: UUID): void {
  const runtime = securePushRuntimes.get(sessionId);
  if (runtime) securePushContexts.retire(runtime);
}
/**
 * Last step of a teardown, after the disposal: dismiss the pushed cards the disposal did not (the
 * session is already out of the registry when a close is announced), wait (bounded) for the
 * dismissals, then finish.
 */
async function closeSecurePushRuntime(
  sessionId: UUID,
  expected?: SecurePushRuntime,
): Promise<void> {
  const runtime = securePushRuntimes.get(sessionId);
  if (!runtime || (expected && runtime !== expected)) return;
  try {
    securePushService?.dismissUndismissedQuestions(runtime);
    await securePushService?.drain(runtime, SECURE_TEARDOWN_WAIT_MS);
  } finally {
    finishSecurePushRuntime(sessionId, runtime);
  }
}
function legacyPushPolicy(): LegacyPushPolicy {
  return {
    legacyEnabled: remiConfig.notifications.legacy_push_enabled,
    authorityDirectory: REMI_DIR,
    ...(cliPushSecret === undefined ? {} : { pushSecret: cliPushSecret }),
  };
}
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
// Per-session APNS dispatchers (#585, P7), keyed by sessionId, so the
// question-resolved path can fire a quiet lock-screen dismissal through the same
// device-token fan-out that pushed the card. Populated by createNewSession,
// before it asks the harness to build the session (#1165 E); removed on session
// close.
const sessionNotifiers: Map<UUID, NotificationDispatcher> = new Map();
// `StopFailure` -> the session's `turn_failed` push, and its later dismissal
// (#1153); no config involved, see `createTurnFailedRoutes`.
const turnFailedRoutes = createTurnFailedRoutes(sessionNotifiers);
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
// Interactive subagents (M1): this daemon's delegation, when the hub launched it as a delegating
// parent or a delegated worker (`--internal-delegation`). Null for every other session and the hub.
let delegatedSession: DelegatedSession | null = null;
let delegatedClaudeWriter: ClaudeInboxWriter | null = null;
/** A delegated Claude worker's screen read for its first turn, fed from launch on (M1). */
let delegatedInputView: ClaudeInputView | null = null;
const bindingObserversWanted = (daemonTls || relayWanted) && authEnabled && !serveMode;
const bindingStore = new SessionBindingStore(
  sessionStore,
  transcriptIndex,
  // Attach observers on every non-hub session daemon so asynchronous Codex thread binding
  // propagates live over existing `hello_ack` and `session_list_response` frames; keep
  // TLS/relay/auth hosts behind `bindingObserversWanted`. M1: a delegated daemon also learns
  // of a rotation at the commit itself, not on its next poll.
  !serveMode || parsedArgs.internalDelegation
    ? {
        beforeWrite: (id) => {
          if (!bindingObserversWanted) return;
          browserSessionHost?.beforeBindingWrite(id);
          fileDownloadSessionHost?.beforeBindingWrite(id);
          terminalViewService.current?.forgetSession(id);
        },
        afterCommit: (id, expected, mirrorVerified) => {
          delegatedSession?.noteIncarnation();
          if (!bindingObserversWanted) return;
          browserSessionHost?.afterBindingCommit(id, expected, mirrorVerified);
          fileDownloadSessionHost?.afterClaudeCommit(id, expected, mirrorVerified);
          if (terminalViewEnabled && expected && mirrorVerified) scheduleTerminalReadiness(id);
        },
        afterHarnessIdentityCommit: (id, committedHarness, expected, committed) => {
          delegatedSession?.noteIncarnation();
          if (!serveMode && committedHarness === 'codex' && expected !== null) {
            // Defer one microtask so `codex-session.ts` and `ThreadTracker.commit` finish
            // updating `trackedId`, `chatEpoch`, and `tracker.current` before clients react.
            queueMicrotask(() => {
              try {
                remotePolicy.run(() =>
                  pushCodexBindingCommit(
                    {
                      sessionRegistry,
                      bindingStore,
                      transcriptDiscovery,
                      harness,
                      profiles: remotePolicy.profiles,
                      sidecar: remotePolicy.sidecar,
                      profileOfSession: (sid) => sessionStore.findByRemiSessionId(sid),
                      limitWait: currentProfileLimitWait,
                      acceptsTypedChat: sessionAcceptsChat,
                      subagentBoard: subagentBoardFor,
                      withholdTranscriptPaths: selectedProfile !== undefined,
                      currentOwnedSession,
                      currentPort: () => PORT,
                      getLivePorts: visibleLivePorts,
                      machine: machineDescriptor,
                      buildHelloAck: (connId, sid, current) =>
                        createConnectionHello(
                          {
                            machine: machineDescriptor,
                            capabilitiesForConnection: (connectionId) =>
                              capabilitiesForConnection(connectionId, {
                                structuredChat: structuredChatAvailableForBindingPush(connectionId),
                              }),
                            harnesses: () => harnessRegistry.available(),
                            remiVersion: REMI_VERSION,
                            acceptsTypedChat: sessionAcceptsChat,
                            subagentBoard: subagentBoardFor,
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
                      send: sendToConnection,
                      broadcast: (message) => registry.broadcast(message),
                    },
                    id,
                    expected,
                    committed,
                  ),
                );
              } catch (err) {
                logError(
                  `[CodexBinding] Binding push failed for ${id.slice(0, 8)}: ${errorToString(err)}`,
                );
              }
            });
          }
          if (!bindingObserversWanted) return;
          fileDownloadSessionHost?.afterHarnessIdentityCommit(
            id,
            committedHarness,
            expected,
            committed,
          );
          if (terminalViewEnabled && expected && committed) scheduleTerminalReadiness(id);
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
    remotePolicy.run(() =>
      broadcastWorkspaceChange(
        {
          sessionRegistry,
          bindingStore,
          transcriptDiscovery,
          harness,
          profiles: remotePolicy.profiles,
          sidecar: remotePolicy.sidecar,
          profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
          limitWait: currentProfileLimitWait,
          acceptsTypedChat: sessionAcceptsChat,
          subagentBoard: subagentBoardFor,
          withholdTranscriptPaths: selectedProfile !== undefined,
          currentPort: () => PORT,
          getLivePorts: visibleLivePorts,
          machine: machineDescriptor,
          broadcast: (message) => registry.broadcast(message),
        },
        directory,
      ),
    ),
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
      browserSessionHost?.retireSession(sessionId, reason !== 'pty_exit');
      fileDownloadSessionHost?.retireSession(sessionId);
      terminalViewService.current?.forgetSession(sessionId);
      terminalCaptureHost.retireSession(sessionId);
      void fileDownloadSessionHost?.closeSession(sessionId);
      void imageStagingService?.invalidateSession(sessionId);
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
            onQuestionResolved(sessionId, questionId, 'cancelled', causeOfSessionClose(reason)),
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
      disposeUsageRefresh(sessionId);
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
      fileDownloadSessionHost?.attachmentsChanged(id);
      browserLinkService?.maintainSession(id);
      statusWriter.refresh();
      void imageStagingService?.maintain();
    },
    onQuestionsChanged: (sessionId, questions) => {
      // #1235: a card that is live again can be resolved again.
      questionResolver.noteLive(questions.map((q) => q.id));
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
        registry.broadcast(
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

// Own pending startup before public listeners can accept a feature client.
if ((daemonTls || relayWanted) && authEnabled && !serveMode && harnessId === 'claude') {
  browserSessionHost = new BrowserLinkSessionHost({
    sessions: sessionRegistry,
    bindings: bindingStore,
    service: () => browserLinkService,
    onReady: (id) => publishSessionReadiness(id, 'browser_links'),
  });
}
if (
  (daemonTls || relayWanted) &&
  authEnabled &&
  !serveMode &&
  ((process.platform === 'darwin' && process.arch === 'arm64') ||
    (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)))
) {
  fileDownloadSessionHost = new FileDownloadSessionHost({
    home: REMI_DIR,
    sessions: sessionRegistry,
    bindings: bindingStore,
    runtimeFor: (id) => harnessSessions.get(id),
    directAdapter: () => {
      const adapter = registry.getAdapter('websocket');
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
    onReady: (id) => publishDownloadReadiness(id),
  });
}

import { SubagentViewRegistry } from './api/subagent-view-registry.ts';
import { makeCurrentSessionResolver } from './cli/current-session.ts';
// The primary session ID (in wrapper mode, this is the one running in the terminal).
// Stored in cli/session-state.ts so extracted handler modules can read it via
// getPrimarySessionId() without closing over a cli.ts-local `let` that flips
// after handler registration.
import { getPrimarySessionId, setPrimarySessionId } from './cli/session-state.ts';
// Ports being claimed by in-flight daemon spawn requests (prevents TOCTOU race)
const spawningPorts = new Set<number>();

// Device tokens for push notifications. Kept across a WebSocket disconnect
// (#286): push notifications are the suspended-app path, so dropping a token on
// disconnect breaks the only case they exist for. They end on the explicit
// removal (`unregister_device_token`), on an APNS rejection, or when the push
// lease runs out (#1254).
// Persistent, shared device-token registry (epic #603 Phase 6, R4): every local
// daemon loads the same `~/.remi/device-tokens.json` so a fresh worktree daemon
// can push immediately, and a dead token pruned on APNS rejection stays pruned.
// `deviceTokens` is the store's live in-memory map (stable reference), so all the
// existing Map consumers are unchanged. Every push path re-reads the file first
// (`refreshFromDisk`), so a sibling's removal, mute (#1258) or expiry applies.
//
// #1254: `connectionTokens` holds the token each live connection registered.
// While the phone stays connected its push lease is renewed and it never
// expires here (`isLive`), and when the connection closes the lease counts
// from that moment. The app re-registers on every new connection.
const connectionTokens = new Map<UUID, string>();
const pushLeaseMs = remiConfig.notifications.push_lease_hours * 3_600_000;
const deviceTokenStore = new DeviceTokenStore(path.join(REMI_DIR, 'device-tokens.json'), {
  leaseMs: pushLeaseMs,
  isLive: (token) => {
    for (const held of connectionTokens.values()) if (held === token) return true;
    return false;
  },
});
deviceTokenStore.load();
const deviceTokens = deviceTokenStore.map;
const pushLeaseTouchTimer = setInterval(
  () => {
    if (connectionTokens.size > 0) deviceTokenStore.touch(connectionTokens.values());
  },
  pushLeaseMs > 0 ? Math.min(15 * 60_000, Math.max(1000, pushLeaseMs / 3)) : 15 * 60_000,
);
pushLeaseTouchTimer.unref?.();
const forgetConnectionToken = (connectionId: UUID): void => {
  const token = connectionTokens.get(connectionId);
  if (token === undefined) return;
  connectionTokens.delete(connectionId);
  deviceTokenStore.touch([token]);
};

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
  currentPort: () => PORT,
});

// Daemon-wide destructive-command alerter for subagents, foreground or
// background (#807). Shared across every session's hook bridge for the same
// reason as the escalator above: the rate-limit window must be daemon-wide,
// or a fleet of agents spread over several sessions each gets its own quota
// and the throttle stops throttling. See `subagent-alert.ts` for why this alerts rather than gates.
const subagentAlerter = new SubagentAlerter(remiConfig.notifications.subagent_alert);

/** Deliver a subagent alert (#807): a log line plus a dismiss-only push. The
 *  hook bridge calls it when a subagent's call that matched an alert
 *  pattern finished without ever prompting (#1155, see `subagent-alert.ts`).
 *  Fire-and-forget: it must never delay or throw into hook handling. */
function deliverSubagentAlert(alert: SubagentAlert): void {
  const title = alertTitle(alert);
  const body = alertBody(alert);
  // Log unconditionally: the push can fail or be throttled downstream, and the
  // local record is what makes a silent background decision auditable. The
  // alert's text stays out of the log (#1200: it can carry a command).
  log('[SubagentAlert] push requested');
  const sessionId = getPrimarySessionId();
  const secure = sessionId ? securePushForSession(sessionId) : undefined;
  if (secure)
    void secure.send({ kind: 'subagent_alert', logicalId: 'subagent-alert', title, body });

  // A device removed or expired by a sibling daemon gets nothing (#1259 review).
  deviceTokenStore.refreshFromDisk();
  if (deviceTokens.size === 0) return;
  const signalingUrl = cliSignalingUrl ?? remiConfig.network.signaling_url;
  const legacyPolicy = legacyPushPolicy();
  // A disabled or secretless legacy channel has no recipients (#1200, B6).
  for (const dt of legacyChannelOpen(legacyPolicy) ? deviceTokens.values() : []) {
    // Deliberately no `category` / `options` / `questionId`: this is
    // dismiss-only and answers nothing (see subagent-alert.ts module doc).
    void sendPushTrigger(signalingUrl, dt.token, {
      title,
      body,
      ...legacyPushFields(legacyPolicy),
      kind: 'subagent_alert',
    }).catch((error) => {
      if (!isLegacyPushRetired(error)) logError('[SubagentAlert] push failed');
    });
  }
}

/** Push a `harness_denied` notice (#1126): Claude Code's auto-mode
 *  classifier blocked a tool call. Informational, per-device mutable
 *  (`pushPrefs.harnessDenied`), fire-and-forget like the alert above. */
function onHarnessDenied(input: PermissionDeniedHookInput): void {
  const primarySessionId = getPrimarySessionId();
  const session = primarySessionId ? sessionRegistry.getSession(primarySessionId) : undefined;
  log('[HarnessDenied] notice requested');
  // Pick up a device removed or muted by a sibling daemon since our last
  // read (#690), as the question push does.
  try {
    deviceTokenStore.refreshFromDisk();
  } catch {
    logError('[HarnessDenied] device token refresh failed');
  }
  pushHarnessDenied(
    {
      deviceTokens: deviceTokens.values(),
      sessionId: primarySessionId ?? 'unbound',
      signalingUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
      ...legacyPushPolicy(),
      ...(primarySessionId && securePushForSession(primarySessionId)
        ? { securePush: securePushForSession(primarySessionId) as SecureSessionPush }
        : {}),
      sessionName: session?.name || 'Agent',
      send: sendPushTrigger,
      onError: () => logError('[HarnessDenied] push failed'),
    },
    input,
  );
}

// Daemon-wide turn-duration tracker (#914). Fed from HookServer's onAnyEvent
// for every hook event (see the two HookServer constructions below), keyed
// on `prompt_id` -- present on every hook payload's common fields. Originally
// cost no DEDICATED hook registration (it rode whatever events were already
// registered for other reasons); since #893 registered `UserPromptSubmit`
// (originally for the auto-approve authority summary, deleted in #1125; the
// registration now stays for this tracker), that event is the earliest one
// `onAnyEvent` sees per turn, so
// `elapsedMs` measures from actual prompt submission instead of
// approximating from the first tool-use/permission event -- see turn-timer.ts
// for the accuracy/notification-threshold consequence. See turn-timer.ts for
// why the map is safe to share across the daemon's one session.
const turnTimer = new TurnTimer();

/**
 * The turn-event sink (#1180): the one place a finished turn becomes a push, for any harness.
 * Everything it reads is read when a turn ends (the config, the devices, the endpoint), so a
 * change while the daemon runs is seen. `onTurnStop` below is Claude's way in; the Codex harness
 * is handed the same sink and calls it from its `turn/completed` frames.
 */

const turnEventSink = createTurnEventSink({
  // A delegated worker's parent reads how its turns end; only that push is suppressed (M1).
  suppressTurnCompleted: () => delegatedSession?.suppressesTurnCompletePush() === true,
  config: () => ({
    onTurnComplete: remiConfig.notifications.on_turn_complete,
    turnCompleteMinSeconds: remiConfig.notifications.turn_complete_min_seconds,
  }),
  // Read fresh, so a sibling's mute (#1258) or an expired lease (#1254) applies.
  deviceTokens: () => {
    deviceTokenStore.refreshFromDisk();
    return deviceTokens.values();
  },
  sessionName: (sessionId) => sessionRegistry.getSession(sessionId)?.name,
  notifiers: sessionNotifiers,
  signalingUrl: () => cliSignalingUrl ?? remiConfig.network.signaling_url,
  pushSecret: () => cliPushSecret,
  legacyPolicy: legacyPushPolicy,
  securePush: securePushForSession,
  send: sendPushTrigger,
  log,
  onError: () => logError('[TurnComplete] push failed'),
});
/** The sink, with a delegated worker's mailbox told how each turn ended (M1). */
const turnEvents: typeof turnEventSink = {
  turnCompleted: (event) => {
    if (!event.reentry) delegatedSession?.observeTurn('completed', event.lastAssistantMessage);
    turnEventSink.turnCompleted(event);
  },
  turnFailed: (event) => {
    delegatedSession?.observeTurn('failed', event.errorDetails ?? event.error);
    turnEventSink.turnFailed(event);
  },
  turnSucceeded: (sessionId) => turnEventSink.turnSucceeded(sessionId),
};

/**
 * Claude's `Stop` listener (#914): the #914 session filter, then the turn's duration from the
 * timer above, handed to the sink (`notifications/claude-turn-stop.ts`; #1180 moved the filter
 * order, the timer reads and the hand-off out of `cli.ts` so a test reaches them, and the gate,
 * the text and the fan-out into the sink). `claudeHarness` is built further down; the filter
 * asks it when a Stop arrives, never before.
 */
const onTurnStop = createClaudeTurnStop({
  admits: (input) => claudeHarness.admitsAnySession(input),
  timer: turnTimer,
  primarySessionId: getPrimarySessionId,
  sink: turnEvents,
});

// Hook infrastructure (initialized in wrapper mode when hooks are enabled)
let HOOK_PORT = 0; // OS-assigned; actual port read from hookServer.port after start
let hookServer: HookServer | null = null;
let hookConfigManager: HookConfigManager | null = null;

// Watches `dist/remi` (or whatever process.execPath resolves to) for a fresh
// build and notifies attached clients so users know to restart their session.
// Initialised in both wrapper and daemon modes after the WebSocket server
// is up; cleaned up alongside hookServer in cleanup(). Issue #287.
let updateWatcher: import('./cli/update-watcher.ts').UpdateWatcher | null = null;

// Outer-PTY raw output controller (#1885): clears OPOST during wrapper
// pass-through and restores it synchronously on detach, suspend, cleanup, or exit.
const outerRawOutput = createTtyRawOutput({
  fd: 1,
  onError: (err) => logError(`[TTY] ${err.message}`),
});
let activeSuspendController: SuspendHandlerController | null = null;

function handleLocalWriteDetach(): void {
  activeSuspendController?.dispose();
  activeSuspendController = null;
  statusBar?.stop();
  statusBar = null;
  outerRawOutput.restore();
}

// Best-effort synchronous cleanup on any exit path. SIGINT/SIGTERM already
// run the async cleanup() which calls hookConfigManager.uninstall(); this
// handler is the last line of defense for `process.exit()` calls and
// uncaught exceptions, so a daemon that crashes does not leave stale
// hook URLs in `.claude/settings.local.json` that gate Claude Code
// (issue #203). SIGKILL still leaves entries by definition; the next
// startup's purgeStaleHooks recovers from that.
process.on('exit', () => {
  outerRawOutput.restore();
  awakeWiring.disposeAll();
  if (hookConfigManager) {
    hookConfigManager.uninstallSync();
  }
  if (harnessId === 'agy') {
    for (const session of harnessSessions.values()) {
      session.dispose();
    }
  }
});

// mDNS publisher (initialized when daemon is network-accessible)
let mdnsPublisher: import('./mdns/mdns-publisher.ts').MdnsPublisher | null = null;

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
  if (updateWatcher) return;
  const execPath = process.execPath;
  if (!isRemiBinaryPath(execPath)) {
    log(`[update] Watcher disabled: execPath ${execPath} is not the remi binary`);
    return;
  }
  updateWatcher = startUpdateWatcher({
    binaryPath: execPath,
    intervalMs: 60_000,
    onUpdateDetected: () => {
      log(`[update] Newer remi binary detected at ${execPath}; notifying clients`);
      try {
        registry.broadcast(createDaemonUpdateAvailable(REMI_VERSION, execPath));
      } catch (err) {
        logError(`[update] broadcast failed: ${errorToString(err)}`);
      }
    },
    onError: (err) => logError(`[update] ${err.message}`),
  });
}

// Watcher for live-sessions directory (pushes session list updates when the
// set of sessions on the machine changes while another daemon runs). Closer assigned once started (wrapper mode, and
// daemon mode since #542); cleanup() calls it unconditionally (no-op if null).
let liveSessionsWatcherCloser: (() => void) | null = null;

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
  const newPorts = visibleLivePorts().filter((p) => p !== PORT);
  if (newPorts.length === 0) return null;
  // The same entries a session_list_request gets, harness identity included (#1274).
  const { own, external } = buildSessionList(
    {
      sessionRegistry,
      bindingStore,
      transcriptDiscovery,
      harness,
      profiles: remotePolicy.profiles,
      sidecar: remotePolicy.sidecar,
      profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
      limitWait: currentProfileLimitWait,
      acceptsTypedChat: sessionAcceptsChat,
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

function remoteProfileSidecar() {
  return readProfileSidecar(new SessionProfilesFile(REMI_DIR));
}

// Reserved-row status bar (#565). Assigned in wrapper mode; stays null in
// daemon mode. Module-level so cleanup() (defined outside the wrapper block)
// can clear the row on shutdown.
let statusBar: StatusBar | null = null;

// #932 durable fix: the quiescence + clean-boundary gate for the wrapper's
// own local terminal fd -- the same fd `statusBar` draws into. Module-level
// (like `statusBar`) so the harness's `observeLocalPtyOutput` wiring
// (constructed once, before the bar itself exists) and the bar's own
// `isBoundaryClean`/`isQuiescent` deps (wired after, in the wrapper block
// below) share one instance regardless of call order. Harmless to construct
// unconditionally in daemon mode too: it is only ever fed via
// `observeLocalPtyOutput`, which `pty-session-setup.ts`'s `onRawData` only
// invokes when `passThrough` is true -- daemon-mode sessions never feed it.
const wrapperPtyGate = new PtyQuiescenceGate();

async function startMdnsIfNeeded(
  logFn: (msg: string) => void,
): Promise<import('./mdns/mdns-publisher.ts').MdnsPublisher | null> {
  // #1051: say WHICH condition suppressed it. This used to be a bare
  // `return null` while every other exit from this function logged, and since
  // #880 moved the bind default to loopback it became the path every stock
  // install takes -- so the daemon silently stopped being discoverable and
  // nothing in its own output said why.
  const suppression = mdnsSuppression({
    tlsConfigured: daemonTls !== undefined,
    cliNoMdns,
    configMdns: remiConfig.network.mdns,
    isLocalhostBind,
    bindHost,
  });
  if (suppression !== null) {
    logFn(mdnsSuppressionMessage(suppression));
    return null;
  }
  try {
    const { MdnsPublisher } = await import('./mdns/mdns-publisher.ts');
    const publisher = new MdnsPublisher({
      port: PORT,
      version: REMI_VERSION,
      authEnabled,
      fingerprint: serverFingerprint,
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

// ---------------------------------------------------------------------------
// M2: a delegated worker on the Board, and a parent's worker attention
// ---------------------------------------------------------------------------

/** Whether a session's owner is hidden from devices (#1749): the transcript handler's rule. */
function isHiddenSessionOwner(id: string): boolean {
  return makeIsHiddenSessionOwner({ sessionStore, discovery: transcriptDiscovery }, () => ({
    profiles: remotePolicy.profiles(),
    sidecar: remotePolicy.sidecar(),
  }))(id);
}

const subagentBoard = createSubagentBoard({
  delegation: () => delegatedSession,
  connections: () => {
    const adapter = registry.getAdapter('websocket');
    return adapter instanceof WebSocketAdapter ? adapter.directConnections() : [];
  },
  sessionOfConnection: (id) => sessionRegistry.getSessionForConnection(id)?.sessionId,
  isHidden: isHiddenSessionOwner,
  send: (id, message) => {
    sendToConnection(id, message);
  },
});

/** The list entry's and ack's Board fields of this daemon's delegated worker (M2). */
function subagentBoardFor(sessionId: UUID): SubagentBoardFields | undefined {
  return subagentBoard.boardFor(sessionId);
}

let subagentControlService: SubagentControlService | undefined;

// ---------------------------------------------------------------------------
// Interactive subagents (M1): a delegated session daemon's side
// ---------------------------------------------------------------------------

/** The session's messages, with a delegated daemon's mailbox and Claude writer fed first. */
function delegatedMessageFanout(sessionId: UUID, message: ProtocolMessage): void {
  try {
    if (message.type === 'session_update')
      delegatedClaudeWriter?.noteStatus(message.session.status);
    delegatedSession?.observeMessage(message);
  } catch {
    logError('[Delegation] mailbox bookkeeping failed');
  }
  ptyMessageFanout(sessionId, message);
}

/**
 * The runtime incarnation: the harness process and its bound session or thread id. Read through
 * the launch pinned at bind (A3a review), so a replacement launch is no incarnation at all, even
 * with the same pid and binding; the wire format is unchanged.
 */
function delegatedIncarnation(
  sessionId: UUID,
  current: () => RegisteredHarnessSession | undefined,
): string | null {
  const runtime = current()?.runtime;
  if (!runtime?.isRunning || runtime.childPid === null) return null;
  let bound: string | null | undefined;
  try {
    const identity = bindingStore.getIdentity(sessionId);
    bound =
      harnessId === 'claude'
        ? bindingStore.get(sessionId)?.claudeSessionId
        : identity?.harnessSessionId;
  } catch {
    return null;
  }
  return `${runtime.childPid}|${bound ?? ''}`;
}

/** Bind this daemon's delegation over the hub's channel; false leaves an ordinary session. */
async function bindDelegation(sessionId: UUID, launch: LaunchFrame): Promise<boolean> {
  // The launch this delegation belongs to, pinned now (A3a review): the incarnation and the
  // writer reads resolve through it, and refuse once the per-session map or the registry holds
  // another runtime. A missing launch leaves nothing pinned, so the bind fails as before.
  const pinned = harnessSessions.get(sessionId)?.runtime;
  const current = (): RegisteredHarnessSession | undefined =>
    pinned === undefined
      ? undefined
      : pinnedLaunch(harnessSessions, sessionRegistry, sessionId, pinned);
  let writer: InboxWriter | undefined;
  if (launch.role === 'child') {
    if (harnessId === 'claude') {
      delegatedClaudeWriter = new ClaudeInboxWriter({
        sessionId,
        pty: () => current()?.terminal,
        decisions: () => current()?.decisions,
        promptUp: () => promptUpWiring.promptUp?.(sessionId) ?? null,
        binding: () => bindingStore.get(sessionId)?.claudeSessionId ?? undefined,
        inputView: delegatedInputView ?? undefined,
      });
      writer = delegatedClaudeWriter;
    } else if (harnessId === 'agy' && agyAcpHarness !== undefined) {
      // A3b: the session's one ACP prompt writer; a PTY agy has none and takes no delegation.
      writer = new AcpInboxWriter({
        writer: () => current()?.promptWriter,
        running: () => current()?.runtime.isRunning === true,
        binding: () => {
          const identity = bindingStore.getIdentity(sessionId);
          return identity?.harness === 'agy' ? (identity.harnessSessionId ?? undefined) : undefined;
        },
      });
    } else if (harnessId === 'codex') {
      writer = new CodexInboxWriter({
        sessionId,
        writer: () => current()?.agentChat,
        threadId: () => bindingStore.getIdentity(sessionId)?.harnessSessionId ?? undefined,
        running: () => current()?.runtime.isRunning === true,
      });
    } else {
      return false;
    }
  }
  // M2: the delegation's Board callbacks act only while it is this daemon's current delegation.
  let self: DelegatedSession | null = null;
  const session = new DelegatedSession({
    port: process as unknown as IpcPort,
    launch,
    sessionId,
    incarnation: () => delegatedIncarnation(sessionId, current),
    writer,
    log,
    onStateChange: () => {
      if (self !== null) subagentBoard.publishState(self);
    },
    onAgentInput: (text, method) => {
      if (self !== null) subagentBoard.recordAgentInput(self, text, method);
    },
    onAttention: (event) => {
      if (self !== null) subagentBoard.showAttention(self, event);
    },
  });
  self = session;
  delegatedSession = session;
  if (!(await session.bind())) return false;
  // A runtime change (a new Claude session id, a new Codex thread) ends the delegation. The
  // binding store's commit observers report it at once; this poll is the backstop for a change
  // no commit announces (a harness process replaced in place).
  const watch = setInterval(() => {
    if (!session.active) {
      clearInterval(watch);
      return;
    }
    session.noteIncarnation();
  }, 1_000);
  watch.unref?.();
  log(`[Delegation] bound as ${launch.role}`);
  return true;
}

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
): Promise<TerminalHandle | undefined> {
  const runtime = securePushContexts.begin(sessionId);
  securePushRuntimes.set(sessionId, runtime);
  liveSessionsRegistry.setNotificationRuntime(sessionId, runtime.instance);
  try {
    fileDownloadSessionHost?.beginSession(sessionId, workingDirectory);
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
    const produced = await harness.createSession({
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
    // A3b: a headless launch (agy ACP) keeps its own runtime and has no terminal.
    const session =
      produced.pty === undefined
        ? normalizeHeadlessHarnessSession(produced as HeadlessHarnessSession)
        : normalizeHarnessSession(produced as HarnessSession);
    browserSessionHost?.bindSession(sessionId, session);
    harnessSessions.set(sessionId, session);
    startUsageRefreshTick(sessionId, session, runtime.instance);
    fileDownloadSessionHost?.bindSession(sessionId, session);
    try {
      if (session.terminal !== undefined) {
        await terminalCaptureHost.prepare(sessionId, session.terminal);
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
      fileDownloadSessionHost?.started(sessionId);
      if (terminalViewEnabled) scheduleTerminalReadiness(sessionId);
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

    browserSessionHost?.finishStartup(true);
    return session.terminal;
  } catch (error) {
    fileDownloadSessionHost?.retireSession(sessionId);
    terminalViewService.current?.forgetSession(sessionId);
    terminalCaptureHost.retireSession(sessionId);
    browserSessionHost?.finishStartup(false);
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
      disposeUsageRefresh(sessionId);
      harnessSessions.delete(sessionId);
      sessionNotifiers.delete(sessionId);
    }
    const errors: unknown[] = [error];
    if (fileDownloadSessionHost && !(await fileDownloadSessionHost.failed(sessionId)))
      errors.push(new Error('File download cleanup unavailable'));
    try {
      await browserSessionHost?.closeSession(sessionId);
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    await closeSecurePushRuntime(sessionId, runtime);
    if (errors.length > 1) throw new AggregateError(errors, 'Session startup cleanup failed');
    throw error;
  }
}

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
remiStatusBroadcast = (status) => {
  const primary = getPrimarySessionId();
  if (!primary) return;
  registry.broadcast(createRemiStatus(primary, status as RemiStatus));
};
// #755: attach state pulled from the session registry at flush time — the
// set of attached connections, never the blunt connection counter. #795:
// there is no more exclusive slot or FIFO queue, so `queuedCount` is always
// 0; kept on the wire for older readers of the status bar/file.
remiAttachState = () => {
  const primary = getPrimarySessionId();
  if (!primary) return { attached: false, queuedCount: 0 };
  const session = sessionRegistry.getSession(primary);
  return {
    attached: (session?.attachedConnections.size ?? 0) > 0,
    queuedCount: 0,
  };
};

/**
 * Cross-client question dismissal (#585, P7). Fired when a pending question stops
 * being pending on ANY channel: (a) a phone answer remi applied (input-events
 * `handleAnswer`, reason 'answered'), or (b) anything else: an external
 * resolution, a Stop / SubagentStop / SessionEnd sweep, a superseded render,
 * `remi unstick`, or a phone answer that was refused (reason 'cancelled'). Since
 * #1125 the daemon never sends the protocol's 'auto_approved' / 'auto_denied'
 * reasons. `resolvedBy` names the cause when the caller knows it (#1235, ADR 0038).
 * `questionResolver` does the two throw-safe things, once per card (the first
 * resolution that names a cause wins):
 *   1. Broadcast `question_resolved` to every connected client so each dismisses
 *      its card (in-app, over the WebSocket / Telegram via the AdapterRegistry).
 *   2. Fire a quiet APNS dismissal through this session's NotificationDispatcher
 *      (apns-collapse-id = questionId, content-available) so a suspended device's
 *      lock-screen card is cleared.
 * Each step is independently guarded so a failure in one never blocks the other,
 * and neither can propagate into the answer handler or the gate decision.
 */
const questionResolver = createQuestionResolver({
  broadcast: (message) => registry.broadcast(message),
  dismissPush: (sessionId, questionId) =>
    sessionNotifiers.get(sessionId)?.dismiss(sessionId, questionId),
  logError,
});

const onQuestionResolved = (
  sessionId: UUID,
  questionId: UUID,
  reason: 'answered' | 'cancelled',
  resolvedBy?: ResolvedBy,
): void => {
  closingResolved?.add(questionId);
  questionResolver.resolve(sessionId, questionId, reason, resolvedBy);
};

import { createPtyMessageFanout } from './cli/handlers/pty-message-fanout.ts';
import { getRecentDirectories } from './cli/recent-client.ts';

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
    if (!capabilitiesForConnection(id).includes(CHAT_ACCEPTANCE_CAPABILITY)) return false;
    const adapter = registry.getAdapter('websocket');
    if (!(adapter instanceof WebSocketAdapter)) return false;
    return (
      adapter
        .getDirectConnection(id)
        ?.connectionClientCapabilities.includes(CHAT_ACCEPTANCE_CAPABILITY) === true
    );
  },
});

// A3b: a qualified agy ACP session's chat goes through its prompt writer, signed direct
// connections only, with the device's grant held through the frame write.
const chatAcceptanceReceivable = (id: UUID): boolean => {
  if (!capabilitiesForConnection(id).includes(CHAT_ACCEPTANCE_CAPABILITY)) return false;
  return (
    directConnectionFor(id)?.connectionClientCapabilities.includes(CHAT_ACCEPTANCE_CAPABILITY) ===
    true
  );
};
const acpChatIngress =
  agyBackend === 'acp'
    ? new AcpChatIngress({
        identityStore: {
          withAuthorizationEpochNonblocking: (publicKey, operation, migrate) =>
            relayTrust.withAuthorizationEpochNonblocking(publicKey, operation, migrate),
        },
        sessions: sessionRegistry,
        bindings: bindingStore,
        harnessFor: (id) => harnessSessions.get(id),
        directConnection: (id) => directConnectionFor(id),
        send: sendToConnection,
        canReceiveAcceptance: chatAcceptanceReceivable,
        noteHuman: () => delegatedSession?.inbox?.noteHumanInput(),
        log,
      })
    : undefined;

const inputHandlers: InputHandlers = createInputHandlers({
  acpIngress: acpChatIngress,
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
  // A3b: a harness's own reason for refusing an answer (an ACP writer that is busy, say).
  answerRefusalMessage: (sessionId, questionId) =>
    harnessSessions.get(sessionId)?.decisions.answerRefusalMessage?.(questionId),
  prepareAnswerCommit: (connectionId, sessionId, questionId) =>
    harnessSessions.get(sessionId)?.decisions.requiresAnswerCommit?.(questionId)
      ? (structuredChatService?.decisionCommit(connectionId, sessionId) ??
        acpChatIngress?.decisionCommit(connectionId, sessionId) ??
        null)
      : undefined,
  // #1155: the chat guard reads the one "a prompt is up" signal Stop reads.
  ...promptUpWiring,
  // #1177: a Codex session takes no typed chat (its TUI cannot be read), whatever
  // client sends it; raw keystrokes still reach it.
  acceptsTypedChat: (sessionId) => harnessSessions.get(sessionId)?.acceptsTypedChat,
  // M1: a delegated worker's human chat goes through its inbox, latch first.
  humanInput: {
    serialize: async (_sessionId, effect) => {
      const inbox = delegatedSession?.inbox;
      if (!inbox) {
        await effect();
        return 'ran';
      }
      const result = await inbox.runHuman(effect);
      return result === undefined ? 'ran' : 'full';
    },
    noteRaw: () => delegatedSession?.inbox?.noteHumanInput(),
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

// One daemon hosts one session, so the harness is a per-daemon singleton, built
// once here and handed to the handler factories (epic #1161, phase 2). It is
// built this late because launching a session (`createNewSession` ->
// `harness.createSession`, phase 3) reads daemon-wide services declared above.
// `hookServer`, `PORT`, the websocket port and `[prompts]` are read when a
// session launches, not when the harness is built, so they are passed as
// getters.
const claudeUsageOwners = new Map<UUID, object>();
let usageHomeSymlinkReported = false;
let profileUsageStore: UsageStore | undefined;
function getProfileUsageStore(): UsageStore {
  profileUsageStore ??= new UsageStore(REMI_DIR);
  return profileUsageStore;
}
const usageMailbox = new UsageRefreshMailbox(REMI_DIR);
let profileUsageRefresh: UsageRefresh | undefined;
function getProfileUsageRefresh(): UsageRefresh {
  profileUsageRefresh ??= new UsageRefresh(usageMailbox, getProfileUsageStore(), usageCandidates);
  return profileUsageRefresh;
}

function usageCandidates(profile: string): readonly RefreshCandidate[] {
  return usageCandidateGroups(currentProfilesStrict(), logUsageFailure, profile).get(profile) ?? [];
}

function usageCandidateGroups(
  profiles: Profiles,
  onError: (error: unknown) => void,
  requested?: string,
): Map<string, RefreshCandidate[]> {
  const groups = new Map<string, RefreshCandidate[]>();
  if ('error' in profiles || (requested && isProfileHidden(requested, profiles))) return groups;
  const sidecar = remoteProfileSidecar();
  for (const live of liveSessionsRegistry.listLive()) {
    try {
      const harness = live.harness ?? 'claude';
      if (
        (harness !== 'codex' && harness !== 'claude') ||
        !live.notificationRuntime ||
        !claudeChildLooksAlive(live)
      )
        continue;
      const record = sessionStore.findByRemiSessionId(live.sessionId as UUID);
      if (!record || record.exitedAt !== null) continue;
      const owner = sessionProfileOwner(record, sidecar, profiles);
      if (owner.owner === 'hidden') continue;
      const profile = owner.owner === 'profile' ? owner.id : 'default';
      if (requested && requested !== profile) continue;
      const candidate = usageMailbox.candidate(live.sessionId, harness);
      const binding = harness === 'codex' ? record.harnessSessionId : record.claudeSessionId;
      if (
        !candidate ||
        candidate.owner.profile !== profile ||
        candidate.owner.harness !== harness ||
        candidate.owner.runtime !== live.notificationRuntime ||
        candidate.owner.binding !== binding
      )
        continue;
      const startedAt = Date.parse(live.startedAt);
      if (!Number.isFinite(startedAt)) continue;
      const group = groups.get(profile);
      const current = { ...candidate, startedAt };
      if (group) group.push(current);
      else groups.set(profile, [current]);
    } catch (error) {
      onError(error);
    }
  }
  return groups;
}

const refreshDiscoveryPolicy = createRefreshDiscoveryPolicy(CONFIG_PATH, currentProfilesStrict);

function startUsageRefreshTick(id: UUID, session: RegisteredHarnessSession, runtime: string): void {
  let published: RefreshOwner | undefined;
  let publishedContext: object | undefined;
  const profile = profileMetadata?.profile ?? 'default';
  // Once selected, a Claude read stays on the process whose session writer keeps the auth fence.
  const readClaude = session.usage;
  const tick = (): void => {
    try {
      if (harnessSessions.get(id) !== session) {
        disposeUsageRefresh(id);
        return;
      }
      const billing = session.usage?.billing?.();
      const binding = bindingStore.getIdentity(id);
      const kind = binding?.harness;
      const context =
        kind === 'codex' && billing?.mode === 'subscription'
          ? billing
          : kind === 'claude' && selectedProfile?.claude?.expects !== 'api_key'
            ? readClaude
            : undefined;
      const managed = sessionRegistry.getSession(id);
      if (
        !context ||
        !managed ||
        !session.runtime.isRunning ||
        (kind !== 'codex' && kind !== 'claude') ||
        !binding?.harnessSessionId
      ) {
        if (published) usageMailbox.retire(published);
        published = undefined;
        publishedContext = undefined;
        return;
      }
      if (
        !published ||
        publishedContext !== context ||
        published.binding !== binding.harnessSessionId
      ) {
        published = {
          sessionId: id,
          runtime,
          binding: binding.harnessSessionId,
          epoch: refreshNonce(),
          profile,
          harness: kind,
        };
        publishedContext = context;
      }
      const owner = published;
      const current = (freshPolicy: boolean) => {
        if (
          published !== owner ||
          harnessSessions.get(id) !== session ||
          !session.runtime.isRunning ||
          securePushRuntimes.get(id)?.instance !== runtime ||
          (kind === 'codex' && session.usage?.billing?.() !== context)
        )
          return false;
        const live = liveSessionsRegistry.findBySessionId(id);
        if (live?.pid !== process.pid || live.notificationRuntime !== runtime) return false;
        const record = sessionStore.findByRemiSessionId(id);
        const binding = kind === 'codex' ? record?.harnessSessionId : record?.claudeSessionId;
        if (!record || record.exitedAt !== null || binding !== owner.binding) return false;
        const policy = freshPolicy ? currentProfilesStrict() : refreshDiscoveryPolicy();
        if ('error' in policy) return false;
        const currentOwner = sessionProfileOwner(record, remoteProfileSidecar(), policy);
        return (
          currentOwner.owner !== 'hidden' &&
          (currentOwner.owner === 'profile' ? currentOwner.id : 'default') === profile
        );
      };
      void getProfileUsageRefresh()
        .tick(owner, Date.parse(managed.lastActivityAt), current, (deadline, guard) =>
          kind === 'codex'
            ? (session.usage?.read(deadline, guard) ?? false)
            : (readClaude?.read(deadline, guard).then(() => guard()) ?? false),
        )
        .catch(logUsageFailure);
    } catch (error) {
      logUsageFailure(error);
    }
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  usageRefreshClosers.set(id, () => {
    clearInterval(timer);
    const owner = published;
    published = undefined;
    if (owner) {
      try {
        usageMailbox.retire(owner);
      } catch (error) {
        logUsageFailure(error);
      }
    }
  });
}

function currentProfileLimitWait(id: UUID, profile: string, binding: string) {
  if (!harnessSessions.get(id)?.runtime.isRunning) return;
  try {
    return readProfileLimitWait(REMI_DIR, id, profile, binding);
  } catch {
    return;
  }
}

function pushProfileUsageWarning(id: UUID, source: 'claude' | 'codex'): void {
  const dispatcher = sessionNotifiers.get(id);
  if (!dispatcher) return;
  void deliverProfileUsageWarning(profileMetadata?.profile ?? 'default', source, {
    profiles: currentProfilesStrict,
    store: getProfileUsageStore,
    key: (store) => usageKey(REMI_DIR, store.rootIdentity()),
    dispatcher,
  }).catch(logUsageFailure);
}

function logUsageFailure(error: unknown): void {
  if (error instanceof UsageHomeSymlinkError) {
    if (usageHomeSymlinkReported) return;
    usageHomeSymlinkReported = true;
    logError('[Profiles] Usage recording disabled: remi home has a symlinked ancestor');
  } else logError('[Profiles] Usage observation unavailable');
}
function createClaudeUsage(sessionId: UUID) {
  const profile = profileMetadata?.profile ?? 'default';
  const store = getProfileUsageStore();
  const session = new ClaudeSessionUsage(REMI_DIR, profile, sessionId, store);
  const runtime = {};
  claudeUsageOwners.set(sessionId, runtime);
  let wait = new ClaudeLimitWait();
  let waitSince: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const ownsRuntime = () => !closed && claudeUsageOwners.get(sessionId) === runtime;
  const current = () =>
    ownsRuntime() &&
    harnessId === 'claude' &&
    harnessSessions.get(sessionId)?.runtime.isRunning === true;
  const observeWait = () => {
    if (!current()) return;
    const context = terminalCaptureHost.contextFor(sessionId);
    const frame = context?.borrow() ?? null;
    let observation: { since: number } | undefined;
    if (frame) {
      try {
        observation = wait.observe(frame.snapshot, frame.revision, Date.now());
      } finally {
        frame.release();
      }
    } else observation = wait.observe(null, context?.revision ?? 0, Date.now());
    if (observation?.since !== waitSince) {
      const binding = bindingStore.getIdentity(sessionId)?.harnessSessionId;
      session.setWait(observation && binding ? { ...observation, binding } : undefined);
      waitSince = observation?.since;
    }
  };
  const reread = (): boolean => {
    if (!current() || selectedProfile?.claude?.expects === 'api_key') return false;
    return session.reread() !== undefined;
  };
  const safely = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      logUsageFailure(error);
    }
  };
  return {
    get destination() {
      return session.destination;
    },
    get owner() {
      return session.owner;
    },
    hooks: {
      notification(type: string): void {
        if (!current()) return;
        safely(() => {
          if (type === 'auth_success') session.authSuccess(Date.now());
          if (
            type === 'quota_auto_resume_fired' ||
            type === 'quota_auto_resume_stale' ||
            type === 'quota_auto_resume_disabled'
          ) {
            wait.clear(terminalCaptureHost.contextFor(sessionId)?.revision ?? 0);
            session.setWait(undefined);
            waitSince = undefined;
          }
        });
      },
      stop(): void {
        safely(() => {
          if (!current()) return;
          reread();
          pushProfileUsageWarning(sessionId, 'claude');
        });
      },
      rateLimit(): void {
        safely(observeWait);
      },
      rotate(): void {
        if (!ownsRuntime()) return;
        safely(() => {
          wait.retire();
          wait = new ClaudeLimitWait();
          wait.clear(terminalCaptureHost.contextFor(sessionId)?.revision ?? 0);
          waitSince = undefined;
          session.rotate();
        });
      },
    },
    start(): void {
      if (timer) return;
      timer = setInterval(
        () =>
          safely(() => {
            reread();
            observeWait();
          }),
        1000,
      );
      timer.unref();
    },
    reread(): boolean {
      try {
        return reread();
      } catch (error) {
        logUsageFailure(error);
        return false;
      }
    },
    dispose(): void {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      wait.retire();
      if (claudeUsageOwners.get(sessionId) === runtime) {
        claudeUsageOwners.delete(sessionId);
      }
      safely(() => session.close());
    },
  };
}

function prepareClaudeUsage(sessionId: UUID) {
  try {
    return createClaudeUsage(sessionId);
  } catch (error) {
    logUsageFailure(error);
    return undefined;
  }
}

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
  hookServer: () => hookServer,
  currentPort: () => PORT,
  wsPort: () => remiStatus.wsPort,
  cleanup,
  // #932: the wrapper's quiescence gate and status bar (see the PTY wiring in
  // harness/claude-session.ts for what each forwarded chunk does).
  observeLocalPtyOutput: (data) => {
    if (wrapperPtyGate.observe(data)) statusBar?.notifyScrollRegionReset();
  },
  sessionNotifiers,
  ...(browserSessionHost && {
    prepareBrowser: (id: UUID, binding: string) => {
      const host = browserSessionHost;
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

function codexUsageSink(): CodexUsageSink | undefined {
  try {
    const profile = profileMetadata?.profile ?? 'default';
    const store = getProfileUsageStore();
    const key = usageKey(REMI_DIR, store.rootIdentity());
    return {
      generation: () => store.read(profile).codexGeneration,
      onTurnReadSettled: (id) => {
        if (harnessSessions.get(id)?.usage?.billing?.()?.mode === 'subscription')
          pushProfileUsageWarning(id, 'codex');
      },
      invalidate: () => store.invalidateCodex(profile),
      fingerprint: (id) => usageFingerprint(key, 'codex', id),
      read: (generation, at, fingerprint, patch, current) =>
        getProfileUsageRefresh().commitCodexRead((nonce) =>
          store.mergeCodexRead(profile, generation, at, fingerprint, patch, current, nonce),
        ),
      update: (generation, patch) => store.mergeCodexUpdate(profile, generation, patch),
    };
  } catch (error) {
    logUsageFailure(error);
    return undefined;
  }
}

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
        currentPort: () => PORT,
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
  harnessId === 'agy' && agyBackend === 'pty'
    ? new AgyHarness({
        hooksDir: path.join(REMI_DIR, 'hooks'),
        sessionRegistry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        currentPort: () => PORT,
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
          if (wrapperPtyGate.observe(data)) statusBar?.notifyScrollRegionReset();
        },
        log,
      })
    : undefined;
/** A3b: where this host keeps its ACP qualification and the sessions remi created over ACP. */
const agyAcpOptions = {
  acpHome: remiConfig.agy.acp_home,
  receiptPath: path.join(REMI_DIR, AGY_ACP_RECEIPT_RELATIVE),
  ledgerPath: path.join(REMI_DIR, 'agy-acp', 'sessions.json'),
  tmpRoot: path.join(REMI_DIR, 'agy-acp', 'tmp'),
  everydayHome: os.homedir(),
  env: () => launchEnvironment ?? process.env,
  remiVersion: REMI_VERSION,
};
const agyAcpHarness =
  harnessId === 'agy' && agyBackend === 'acp'
    ? new AgyAcpHarness({
        sessionRegistry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry,
        currentPort: () => PORT,
        cleanup,
        turnEvents,
        ...(profileMetadata && { profileMetadata }),
        maxBulletLength: () => MAX_BULLET_LENGTH,
        onQuestionResolved,
        legacyWriters,
        log,
        acp: agyAcpOptions,
        // M1: a delegated parent's one MCP server (the shim), from the hub's private channel only.
        mcpServers: (ctx) => parseAcpMcpHostArgs(ctx.hostArgs, AGY_ACP_MCP_FLAG),
      })
    : undefined;
const harness: Harness = codexHarness ?? agyAcpHarness ?? agyHarness ?? claudeHarness;

/** What a remote requester is told when the older-daemon gate refuses a Codex session (G8): no pid, no file. */
const LEGACY_WRITER_CLIENT_TEXT =
  "An older remi is running on the host and would erase the Codex session id from its sessions file, so a Codex session was not started. Update or stop that remi on the host, then try again; the host's remi log names it.";

/** What a remote requester is told when a resume names a session or thread a live session holds (P4, P10): no id, no port. */
const HELD_THREAD_CLIENT_TEXT =
  'That Codex thread is already open in a live remi session on the host.';
const HELD_CLAUDE_CLIENT_TEXT =
  'That Claude session is already open in a live remi session on the host.';
const AMBIGUOUS_THREAD_CLIENT_TEXT =
  "That Codex thread cannot be resumed from here: the host's records of it are ambiguous.";
const AGY_LEGACY_WRITER_CLIENT_TEXT =
  "An older remi is running on the host and would erase the Antigravity session id from its sessions file, so an Antigravity session was not started. Update or stop that remi on the host, then try again; the host's remi log names it.";
const HELD_AGY_CONVERSATION_CLIENT_TEXT =
  'That Antigravity conversation is already open in a live remi session on the host.';
const AMBIGUOUS_AGY_CONVERSATION_CLIENT_TEXT =
  "That Antigravity conversation cannot be resumed from here: the host's records of it are ambiguous.";

// The harnesses a `create_session_request` may name (#1179), and what each allows: advertised on
// every hello_ack (`harnesses`) and checked before anything is spawned. Built here because the
// validators sit behind the import boundary that keeps Claude and Codex apart.
const harnessRegistry = new HarnessRegistry({
  claude: {
    command: 'claude',
    validateRemoteArgs: validateClaudeRemoteArgs,
    // A resume of a Claude session a live remi session already holds would make two active records
    // of it (a wrapper and a child both claiming the id), so it is refused here, before a child is
    // spawned, whether or not the request names the harness. The requester is told that the session
    // is open and nothing about the holder; the holder goes to the log (#1204 round 2, P10).
    launchRefusal: ({ resumeThreadId }) => {
      if (resumeThreadId === null) return null;
      const holder = sessionStore
        .list()
        .find(
          (s) => isClaudeRecord(s) && s.claudeSessionId === resumeThreadId && s.exitedAt === null,
        );
      if (holder === undefined) return null;
      return {
        client: HELD_CLAUDE_CLIENT_TEXT,
        detail: `a resume of the Claude session ${resumeThreadId.slice(0, 8)} was refused: it is open in remi session ${holder.remiSessionId.slice(0, 8)} (port ${holder.port})`,
      };
    },
  },
  codex: {
    command: 'codex',
    validateRemoteArgs: validateCodexRemoteArgs,
    // A session the hub starts has no terminal, and Codex may stop at an Update or Trust prompt
    // that remi never answers (it types nothing into Codex); the hub cannot see that it did, or that
    // it has already exited (the hub answers once the child has registered, before it launches
    // Codex). Line one is the condition, line two the way out, naming this session: a bare
    // `remi attach` takes the newest one. Nothing host-local (no path, no pid).
    headlessNotice: ({ sessionId, port }) =>
      [
        'Codex was started on the host without a terminal, so remi cannot tell whether it reached its prompt: it may be waiting at an Update or Trust prompt, or may already have exited.',
        `If it does not respond, \`${attachCommand(port, sessionId)}\` shows it, from a machine that can reach that port (<host> is the address you reached this daemon at); that this lets you answer such a prompt has not been checked against a real Codex.`,
      ].join('\n'),
    // The requester gets a short text; the host's log gets the whole reason (pids, files). Then a
    // resume of a thread a live session holds is refused here, before a child is spawned: the
    // requester is told the thread is open and nothing about the session that holds it, and the
    // log names the holder and its port (#1204 round 2, P4). The person at the machine, running
    // `remi codex resume` locally, still reads the full text (`heldThreadRefusal`).
    launchRefusal: ({ resumeThreadId }) => {
      const writers = legacyWriters();
      if (writers.length > 0) {
        return { client: LEGACY_WRITER_CLIENT_TEXT, detail: legacyWriterRefusal(writers) };
      }
      if (resumeThreadId === null) return null;
      const held = findHeldThread(sessionStore, resumeThreadId);
      if (held === null) return null;
      const ending = shortThreadId(resumeThreadId);
      if (held.kind === 'ambiguous') {
        return {
          client: AMBIGUOUS_THREAD_CLIENT_TEXT,
          detail: `a resume of the Codex thread ending ${ending} was refused: the session store holds more than one active record of it`,
        };
      }
      return {
        client: HELD_THREAD_CLIENT_TEXT,
        detail: `a resume of the Codex thread ending ${ending} was refused: it is open in remi session ${held.remiSessionId.slice(0, 8)} (port ${held.port})`,
      };
    },
  },
  agy: {
    command: 'agy',
    validateRemoteArgs: validateAgyRemoteArgs,
    headlessNotice: ({ sessionId, port }) =>
      [
        'Antigravity was started on the host without a terminal, so remi cannot tell whether it reached its prompt: it may be waiting at a startup or trust prompt, or may already have exited.',
        `If it does not respond, \`${attachCommand(port, sessionId)}\` shows it, from a machine that can reach that port (<host> is the address you reached this daemon at).`,
      ].join('\n'),
    launchRefusal: ({ resumeThreadId }) => {
      const writers = legacyWriters();
      if (writers.length > 0) {
        const detail = writers
          .map(
            (w) =>
              `pid ${w.pid} (${w.source}, ${w.version ?? 'no version recorded'}), recorded in ${w.file ?? 'an entry remi cannot name'}`,
          )
          .join('; ');
        return {
          client: AGY_LEGACY_WRITER_CLIENT_TEXT,
          detail: `older remi running: ${detail}`,
        };
      }
      if (resumeThreadId === null) return null;
      try {
        const holder = sessionStore
          .list()
          .find(
            (s) =>
              s.harness === 'agy' &&
              s.harnessSessionId?.toLowerCase() === resumeThreadId &&
              s.exitedAt === null,
          );
        if (holder === undefined) return null;
        return {
          client: HELD_AGY_CONVERSATION_CLIENT_TEXT,
          detail: `a resume of the Antigravity conversation ending ${resumeThreadId.slice(-8)} was refused: it is open in remi session ${holder.remiSessionId.slice(0, 8)} (port ${holder.port})`,
        };
      } catch (error) {
        if (!(error instanceof AmbiguousSessionIdentityError)) throw error;
        return {
          client: AMBIGUOUS_AGY_CONVERSATION_CLIENT_TEXT,
          detail: `a resume of the Antigravity conversation ending ${resumeThreadId.slice(-8)} was refused: the session store holds more than one active record of it`,
        };
      }
    },
  },
});

// A Codex launch that will be refused is refused HERE, before a daemon boots or a wrapper takes
// over the terminal (where console output goes to the log): a refused argument exits 2, an older
// live remi exits 1, and nothing has been written yet. A daemon's arguments are what follows
// `--` (`explicitArgs`: a hub puts the ones it validated there, last). When a remi binary or
// recorded non-live writer with an older or unknown/unparsable version (such as a different
// PR-stamped build) is found on the machine, the launch warns once with what was found.
async function warnIfOlderRemiFound(
  formatNotice: (findings: readonly OlderRemiFinding[]) => string,
): Promise<void> {
  const olderRemi = await findOlderRemi({
    home: os.homedir(),
    remiDir: REMI_DIR,
    pathEnv: process.env['PATH'],
    ownVersion: REMI_VERSION,
    selfPid: process.pid,
  });
  if (olderRemi.length > 0) {
    console.error(formatNotice(olderRemi));
  }
}

let codexLaunchArgs: string[] = [];
if (codexHarness) {
  // A daemon reads its arguments from what follows `--` and nothing else (a hub appends them
  // there, last); a wrapper hands everything the user typed to the validator. A loose word on a
  // Codex daemon is an error, as every argument was before Phase 5: ignoring it would start Codex
  // without what was asked (#1179 review, G3). A Claude daemon still ignores loose words, so an
  // existing LaunchAgent plist starts as before.
  const loose = cliDaemonMode ? looseArgs(parsedArgs) : [];
  if (loose.length > 0) {
    console.error(
      `remi codex --daemon takes its Codex arguments after \`--\`; not recognized: ${loose.join(' ')}`,
    );
    process.exit(2);
  }
  const preflight = codexHarness.preflight(
    [
      ...(selectedProfile?.args ?? []),
      ...(cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.passthroughArgs),
    ],
    process.cwd(),
  );
  if (!preflight.ok) {
    console.error(preflight.message);
    process.exit(preflight.exitCode);
  }
  codexLaunchArgs = preflight.args;
  await warnIfOlderRemiFound(olderRemiNotice);
}
let agyLaunchArgs: string[] = [];
if (agyAcpHarness) {
  // A3b: ACP runs without a terminal, so only as a daemon; every check before anything starts.
  if (!cliDaemonMode) {
    console.error(
      'remi agy --backend acp runs without a terminal: add --daemon (or start it from the hub).',
    );
    process.exit(2);
  }
  const loose = looseArgs(parsedArgs);
  if (loose.length > 0) {
    console.error(
      `remi agy --daemon takes its Antigravity arguments after \`--\`; not recognized: ${loose.join(' ')}`,
    );
    process.exit(2);
  }
  const preflight = agyAcpHarness.preflight(parsedArgs.explicitArgs, process.cwd());
  if (!preflight.ok) {
    console.error(preflight.message);
    process.exit(preflight.exitCode);
  }
  agyLaunchArgs = [...parsedArgs.explicitArgs];
}
if (agyHarness) {
  const loose = cliDaemonMode ? looseArgs(parsedArgs) : [];
  if (loose.length > 0) {
    console.error(
      `remi agy --daemon takes its Antigravity arguments after \`--\`; not recognized: ${loose.join(' ')}`,
    );
    process.exit(2);
  }
  const preflight = agyHarness.preflight(
    cliDaemonMode ? parsedArgs.explicitArgs : claudeArgs,
    process.cwd(),
  );
  if (!preflight.ok) {
    console.error(preflight.message);
    process.exit(preflight.exitCode);
  }
  agyLaunchArgs = preflight.args;
  await warnIfOlderRemiFound(agyOlderRemiNotice);
}

const sessionHandlers: SessionHandlers = createSessionHandlers({
  profiles: remotePolicy.profiles,
  sidecar: remotePolicy.sidecar,
  profileOfSession: (id) => sessionStore.findByRemiSessionId(id),
  limitWait: currentProfileLimitWait,
  acceptsTypedChat: sessionAcceptsChat,
  subagentBoard: subagentBoardFor,
  visibleLivePorts,
  withholdTranscriptPaths: selectedProfile !== undefined,
  machine: machineDescriptor,
  sessionRegistry,
  bindingStore,
  transcriptDiscovery,
  harness,
  liveSessionsRegistry,
  currentPort: () => PORT,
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
resolveStopOnClose = sessionHandlers.resolveStopOnClose;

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
  // M2: a delegated worker's kept agent rows, for an opted-in requester of its history.
  extraRows: (id, sessionId) => subagentBoard.agentRowsFor(id, sessionId),
  send: sendToConnection,
});

const recentRepositoryStore = new RecentRepositoryStore();
const createSessionHandlers_: CreateSessionHandlers = createCreateSessionHandlers({
  harnesses: harnessRegistry,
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

/**
 * Interactive subagents (M1): the hub's private socket for enrolled parents' MCP shims and the
 * owner's `remi subagents` command. Delegated launches reuse the create path's checks, port
 * reservation, workspace resolver and spawn, with the hub's own launch descriptor.
 */
const subagentHub: SubagentHub | null = serveMode
  ? new SubagentHub({
      remiHome: REMI_DIR,
      startDelegated: async (directory, extra, launch) => {
        const outcome = await createSessionHandlers_.startSession(directory, extra, undefined, {
          onSpawn: launch.onSpawn,
          ...(launch.beforeSpawn !== undefined && { beforeSpawn: launch.beforeSpawn }),
        });
        return outcome.ok
          ? { ok: true, sessionId: outcome.sessionId, port: outcome.port }
          : outcome;
      },
      availableHarnesses: () => harnessRegistry.available(),
      liveSession: (id) => {
        const entry = liveSessionsRegistry.listLive().find((e) => e.sessionId === id);
        return entry ? { pid: entry.pid } : null;
      },
      ownerKey: () => localCapabilityToken || null,
      // One host-resolved remi executable; the entry point when running from source.
      shimCommand: () =>
        import.meta.path.startsWith('/$bunfs/')
          ? { command: process.execPath, args: [] }
          : {
              command: process.execPath,
              args: ['--no-env-file', path.resolve(import.meta.dir, 'entry.ts')],
            },
      ordinaryCodexHome: () =>
        process.env['CODEX_HOME']
          ? path.resolve(process.env['CODEX_HOME'])
          : path.join(os.homedir(), '.codex'),
      ordinaryCodexHomes: () => {
        if ('error' in remiConfig.profiles) return null;
        const homes = [path.join(os.homedir(), '.codex')];
        if (process.env['CODEX_HOME']) homes.push(path.resolve(process.env['CODEX_HOME']));
        for (const profile of Object.values(remiConfig.profiles.entries)) {
          if (profile.codex) homes.push(profile.codex.dir);
        }
        return homes;
      },
      // Codex parents stay disabled in this build: native fork, resume and thread rotation have
      // not qualified on a dedicated home yet (M1 evidence), so no verified home is passed.
      codexParentHome: undefined,
      // A3b: agy parents and workers only when the host chose the ACP backend for hub sessions.
      ...(remiConfig.agy.hub_backend === 'acp' && {
        agyAcp: () => acpQualification(agyAcpOptions),
      }),
      resolveRepository: async (directory) => {
        const git = findGit();
        if (git === null) return { ok: false, error: 'git is not available on this machine' };
        const found = await resolveGitRepository(git, directory, Date.now() + 60_000);
        return found.kind === 'repository' && !found.mainIsBare
          ? { ok: true, repository: found.repository, top: found.top }
          : { ok: false, error: 'the directory is not in a checkout of a git repository' };
      },
      childCheckout: (repository, branch) => readChildCheckout(repository, branch),
      remiStatusLine: path.join(REMI_DIR, 'statusline.sh'),
      makeChildWorktree: (repository, commit, branch, directory, recheck) =>
        makeChildWorktree(repository, commit, branch, directory, recheck),
      log,
    })
  : null;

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

async function waitForBrowserStartup(id: UUID): Promise<boolean> {
  if (!browserSessionHost) return true;
  const adapter = registry.getAdapter('websocket');
  if (!(adapter instanceof WebSocketAdapter)) return true;
  return browserSessionHost.waitForConnection(id, adapter, relayTrust, relayChildAuthority);
}

const pendingTerminalReadiness = new Set<UUID>();
function scheduleTerminalReadiness(sessionId: UUID): void {
  if (!terminalViewEnabled || serveMode || !daemonTls || !authEnabled) return;
  if (pendingTerminalReadiness.has(sessionId)) return;
  pendingTerminalReadiness.add(sessionId);
  queueMicrotask(() => {
    pendingTerminalReadiness.delete(sessionId);
    publishSessionReadiness(sessionId, 'terminal_view');
  });
}
function publishDownloadReadiness(sessionId: UUID): void {
  publishSessionReadiness(sessionId, 'file_download');
}
const readinessGrantGraceWord = new Int32Array(new SharedArrayBuffer(4));
/** Retry only acquisition; a readiness callback may already have sent its scoped hello. */
function withReadinessGrant<T>(
  key: string,
  operation: (epoch: string | null) => T,
  migrate = false,
): T {
  const deadline = performance.now() + 50;
  for (let attempt = 0; ; attempt++) {
    let callbackEntered = false;
    try {
      return relayTrust.withAuthorizationEpochNonblocking(
        key,
        (epoch) => {
          callbackEntered = true;
          return operation(epoch);
        },
        migrate,
      );
    } catch (error) {
      const remaining = deadline - performance.now();
      if (
        callbackEntered ||
        !(error instanceof InterprocessFileLockError) ||
        !error.retryable ||
        attempt === 50 ||
        remaining <= 0
      )
        throw error;
      Atomics.wait(readinessGrantGraceWord, 0, 0, Math.min(1, remaining));
      if (performance.now() >= deadline) throw error;
    }
  }
}
/**
 * Check `structured_chat` availability for an asynchronous binding push using the same
 * bounded 50 ms interprocess lock-contention grace (`withReadinessGrant`) that readiness
 * pushes use, so a hub checking `authorized_keys.json.lock` for a concurrent status frame
 * does not transiently drop `structured_chat` from a Relay child's pushed `hello_ack`.
 */
function structuredChatAvailableForBindingPush(id: UUID): boolean {
  if (!structuredChatService) return false;
  const connection = directConnectionFor(id);
  const key = connection?.isConnected ? connectionDeviceKey(connection) : null;
  if (!connection || !key) return false;
  try {
    return withReadinessGrant(
      key,
      (grant) => {
        const session = sessionRegistry.getSessionForConnection(id);
        return Boolean(
          grant &&
            connectionDeviceIdentityInsideLock(connection, grant, relayChildAuthority) &&
            directConnectionFor(id) === connection &&
            session?.runtime.isRunning &&
            harnessSessions.get(session.sessionId)?.structuredChat &&
            sessionRegistry.getAttachmentToken(id),
        );
      },
      true,
    );
  } catch {
    return false;
  }
}
/** Refresh only an attached original actor with current service-specific readiness. */
function publishSessionReadiness(
  sessionId: UUID,
  feature: 'file_download' | 'browser_links' | 'terminal_view',
): void {
  const owner =
    feature === 'browser_links'
      ? browserSessionHost
      : feature === 'file_download'
        ? fileDownloadSessionHost
        : terminalCaptureHost;
  const context = owner?.contextFor(sessionId);
  const session = sessionRegistry.getSession(sessionId);
  const adapter = registry.getAdapter('websocket');
  if (!owner || !context || !session || !(adapter instanceof WebSocketAdapter)) return;
  for (const id of session.attachedConnections) {
    try {
      const connection = adapter.getDirectConnection(id);
      const key = connection ? connectionDeviceKey(connection) : null;
      const attachment = sessionRegistry.getAttachmentToken(id);
      const transportAllowed =
        feature === 'terminal_view'
          ? connection?.connectionListenerTransport === 'public-tls' &&
            !connection.structuredChatProxyAuthority
          : Boolean(
              connection?.structuredChatProxyAuthority ||
                connection?.connectionListenerTransport === 'public-tls',
            );
      if (!connection?.isConnected || !transportAllowed || !key || !attachment) continue;
      const original = withReadinessGrant(
        key,
        (grant) => {
          const actor = connectionDeviceIdentityInsideLock(connection, grant, relayChildAuthority);
          if (!actor || !grant) return null;
          if (feature === 'terminal_view' && !terminalViewService.current?.isAvailable(id, grant))
            return null;
          return { ...actor, grant };
        },
        true,
      );
      const current = currentOwnedSession();
      if (!original || current?.sessionId !== sessionId) continue;
      const capabilities = capabilitiesForConnection(
        id,
        feature === 'terminal_view' ? { terminalView: true } : undefined,
      );
      if (!capabilities.includes(feature)) continue;
      const message = createConnectionHello(
        {
          machine: machineDescriptor,
          capabilities,
          remiVersion: REMI_VERSION,
          harnesses: () => harnessRegistry.available(),
          acceptsTypedChat: sessionAcceptsChat,
          subagentBoard: subagentBoardFor,
        },
        id,
        sessionId,
        {
          attachState: 'attached',
          binding: { identity: current.identity, transcriptPath: current.transcriptPath },
        },
      );
      withReadinessGrant(key, (epoch) => {
        const identity = bindingStore.getIdentity(sessionId);
        const actor = connectionDeviceIdentityInsideLock(connection, epoch, relayChildAuthority);
        if (
          epoch !== original.grant ||
          !actor ||
          actor.publicKey !== original.publicKey ||
          actor.fingerprint !== original.fingerprint ||
          actor.proxy !== original.proxy ||
          adapter.getDirectConnection(id) !== connection ||
          !connection.isConnected ||
          sessionRegistry.getSessionForConnection(id) !== session ||
          sessionRegistry.getAttachmentToken(id) !== attachment ||
          owner.contextFor(sessionId) !== context ||
          identity?.harness !== current.identity.harness ||
          identity.harnessSessionId !== current.identity.harnessSessionId ||
          (feature === 'terminal_view' && !terminalViewService.current?.isAvailable(id, epoch))
        )
          return;
        sendToConnection(id, message);
      });
    } catch {
      // Best-effort metadata only; failure grants no capability and sends no stale snapshot.
    }
  }
}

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
  onConnectionClosed: (id) => {
    profileUsageHandlers.forget(id);
    fileDownloadSessionHost?.invalidateConnection(id);
    browserLinkService?.forgetConnection(id);
    terminalViewService.current?.forgetConnection(id);
    structuredChatService?.forgetConnection(id);
    subagentControlService?.forgetConnection(id);
    forgetConnectionToken(id);
    void imageStagingService?.invalidateConnection(id);
    imageInsertionCoordinator?.invalidateConnection(id);
  },
});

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
    })
  : undefined;

function inPolicyScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args) => remotePolicy.run(() => fn(...args));
}

let sharedEvents = {
  onTerminalView: (id: string, ingress: TerminalIngress) =>
    terminalViewService.current?.handle(id, ingress),
  ...(fileDownloadSessionHost && {
    onFileDownload: async (
      id: UUID,
      ingress: Exclude<
        import('@remi/shared').FileDownloadIngressResult,
        { kind: 'uncorrelatable' }
      >,
    ) => {
      const service = fileDownloadSessionHost?.service;
      if (ingress.kind === 'request') await service?.handle(id, ingress.request);
      else service?.refuseMalformed(id, ingress.correlation);
    },
  }),
  ...(browserSessionHost && {
    onBrowserLinkReceiver: (
      id: UUID,
      request: import('@remi/shared/browser-links').BrowserLinkReceiverRequest,
    ) => {
      browserLinkService?.handleReceiver(id, request);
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
    if (!subagentControlService) {
      reply({ outcome: 'refused' });
      return;
    }
    await subagentControlService.handle(connectionId, sessionId, requestId, action, reply);
  },
  ...(configEventHandlers && { onConfigRequest: configEventHandlers.onConfigRequest }),
  onStructuredChat: async (
    connectionId: UUID,
    request: import('@remi/shared').ChatSubmitRequest,
  ) => {
    if (structuredChatService) {
      await structuredChatService.handle(connectionId, request, (result) =>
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
  ...(() => {
    const base = createImageInsertionHandlers({
      service: () => imageStagingService,
      coordinator: () => imageInsertionCoordinator,
      send: sendToConnection,
    });
    return {
      onImageInsert: async (
        connectionId: UUID,
        ingress: Exclude<
          import('@remi/shared').ImageInsertionIngressResult,
          { kind: 'uncorrelatable' }
        >,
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
    ingress: Exclude<import('@remi/shared').ImageStagingIngressResult, { kind: 'uncorrelatable' }>,
  ) => {
    const deliver = (message: import('@remi/shared').ImageStagingMessage) => {
      sendToConnection(connectionId, message);
    };
    if (
      imageStagingService &&
      (!isNativeImageCaller(connectionId) || canServeNativeImageIngress(connectionId))
    ) {
      if (ingress.kind === 'request')
        await imageStagingService.handle(connectionId, ingress.request, deliver);
      else imageStagingService.refuseMalformed(connectionId, ingress.correlation, deliver);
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
    onCompactRequest: createCompactEventHandlers({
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
  onNativeAnswer: (_connectionId: UUID, message: import('@remi/shared').NativeAnswerMessage) =>
    nativeAnswerLedger?.answer(message) ?? Promise.resolve('stale' as const),
  onLocalPushForward: (request: Request) =>
    localPushForwardService?.handle(request) ??
    Promise.resolve(new Response('Unavailable', { status: 503 })),
  onNotificationHostRequest: (connectionId: UUID, message: NotificationHostRequest) => {
    const operation =
      notificationHostService?.handle(connectionId, message) ??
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
  onCreateSessionRequest: inPolicyScope(createSessionHandlers_.onCreateSessionRequest),
  onResumeSessionRequest: inPolicyScope(resumeSessionHandlers.onResumeSessionRequest),
  // Expose the shared answer core under the adapter's relay event name (#575,
  // P4a). The HTTP /answer endpoint routes through the SAME logic as the
  // WebSocket onAnswer, just reporting a structured outcome instead of an
  // over-the-connection error frame.
  onAnswerRelay: inputHandlers.relayAnswer,
};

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
const isLocalhostBind = bindHost === 'localhost' || bindHost === '127.0.0.1' || bindHost === '::1';

// Determine whether auth should be enabled
// #873: CLI flag > config file > default (on for every bind).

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
const relayChildAuthority = new SecurePushStore(REMI_DIR, relayTrust, 64, { leaseMs: pushLeaseMs });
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
      const { promptPassphrase } = await import('./cli/prompt-passphrase.ts');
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

// Only a local interactive session starts a hub. REMI_HOME is the existing
// scratch-state override, and tests opt out through their preload.
if (isSessionLaunch(parsedArgs) && !serveMode && !cliHost) {
  const legacyPolicy = {
    legacyEnabled: remiConfig.notifications.legacy_push_enabled,
    pushSecret: cliPushSecret,
  };
  if (cliDaemonMode) {
    const { noHubWarning, readLiveHub } = await import('./cli/daemon-manager.ts');
    if (!readLiveHub()) console.error(noHubWarning(legacyPolicy));
  } else {
    const { ensureHubForSession } = await import('./cli/hub-autostart.ts');
    await ensureHubForSession(
      remiConfig.daemon.hub_auto_start && !isRemiHomeOverridden(),
      legacyPolicy,
    );
  }
}

// ---------------------------------------------------------------------------
// Create and register adapters
// ---------------------------------------------------------------------------
const websocketConfigFor = (port: number): Partial<WebSocketAdapterConfig> => ({
  port,
  host: bindHost,
  authenticator,
  allowedOrigins: remiConfig.daemon.allowed_origins,
  capabilityToken: localCapabilityToken,
  nativeImageIngressEnabled:
    nativeImagesEnabled && !serveMode && authEnabled && harnessId === 'claude',
  ...(localRelayControl && { relayControl: localRelayControl }),
  ...(daemonTls && { tls: daemonTls, localControl: { home: REMI_DIR } }),
});
if (browserSessionHost) {
  browserLinkService = new BrowserLinkService({
    identityStore: relayTrust,
    sessions: sessionRegistry,
    bindings: bindingStore,
    directAdapter: () => {
      const adapter = registry.getAdapter('websocket');
      return adapter instanceof WebSocketAdapter ? adapter : undefined;
    },
    producerContextFor: (id) => browserSessionHost?.contextFor(id) ?? null,
    relayAuthority: relayChildAuthority,
  });
}
if (
  fileDownloadSessionHost &&
  !(await fileDownloadSessionHost.open(relayTrust, relayChildAuthority))
) {
  const { onFileDownload: _unavailableFileDownload, ...ordinaryEvents } = sharedEvents;
  sharedEvents = ordinaryEvents;
  console.error('File downloads are unavailable on this host.');
}
terminalViewService.current = new TerminalViewService({
  identityStore: relayTrust,
  sessions: sessionRegistry,
  bindings: bindingStore,
  capture: terminalCaptureHost,
  directAdapter: () => {
    const adapter = registry.getAdapter('websocket');
    return adapter instanceof WebSocketAdapter ? adapter : undefined;
  },
  runtimeFor: (id) => harnessSessions.get(id),
  enabled: () => terminalViewEnabled,
});
const wsAdapter = new WebSocketAdapter(websocketConfigFor(PORT), sharedEvents);
registry.register(wsAdapter);

// Only an authenticated Claude host owns the direct staging lifecycle (#1170).
if (
  !serveMode &&
  authEnabled &&
  harnessId === 'claude' &&
  ((process.platform === 'darwin' && process.arch === 'arm64') ||
    (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)))
) {
  try {
    imageStagingService = await ImageStagingService.open({
      home: REMI_DIR,
      identityStore: relayTrust,
      sessionRegistry,
      bindingStore,
      directAdapter: () => {
        const adapter = registry.getAdapter('websocket');
        return adapter instanceof WebSocketAdapter ? adapter : undefined;
      },
    });
    imageInsertionCoordinator = new ImageInsertionCoordinator(
      imageStagingService,
      (id) => promptUpWiring.promptUp(id) !== null,
    );
  } catch (error) {
    console.error(
      `Image uploads are unavailable on this host: ${boundedEscape(errorToString(error), 500)}`,
    );
  }
}

if (!serveMode && authEnabled && harnessId === 'codex') {
  structuredChatService = new StructuredChatService({
    identityStore: relayTrust,
    relayAuthority: relayChildAuthority,
    sessions: sessionRegistry,
    bindings: bindingStore,
    harnessFor: (id) => harnessSessions.get(id),
    directAdapter: () => {
      const adapter = registry.getAdapter('websocket');
      return adapter instanceof WebSocketAdapter ? adapter : undefined;
    },
    // M1: a delegated worker's human chat goes through its inbox, latch first.
    humanChat: async (effect) => {
      const inbox = delegatedSession?.inbox;
      if (!inbox) return effect();
      // A full inbox refuses `busy`, which is already one of the codec's outcomes.
      return inbox.runHuman(effect);
    },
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
    sharedEvents,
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
              port: () => PORT,
              runtime: () => {
                const id = getPrimarySessionId();
                return id ? securePushRuntimes.get(id) : undefined;
              },
            })
          : undefined;
      const rid = Buffer.from(await relayV2.ridOf(signer.publicKey)).toString('hex');
      if (pushSecret || forward) {
        securePushService = new SecurePushService({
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
          localPushForwardService = new LocalPushForwardService({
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
      nativeAnswerLedger = new NativeAnswerLedger({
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
  notificationHostService = new NotificationHostService({
    directory: REMI_DIR,
    trust: relayTrust,
    subscriptions: relayChildAuthority,
    relay: () => hubRelay,
    senderReady: () => securePushService !== undefined,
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
// M2: a session daemon with authentication serves remote takeover of its delegated worker; the
// target is read per request, so a daemon that is not (or no longer) a worker refuses.
if (!serveMode && authEnabled) {
  subagentControlService = new SubagentControlService({
    identityStore: relayTrust,
    sessions: sessionRegistry,
    directAdapter: () => {
      const adapter = registry.getAdapter('websocket');
      return adapter instanceof WebSocketAdapter ? adapter : undefined;
    },
    target: (sessionId) => subagentBoard.controlTarget(sessionId),
  });
}

async function performCleanup(): Promise<void> {
  fileDownloadSessionHost?.cancelAll();
  browserSessionHost?.cancelAll();
  browserLinkService?.close();
  terminalViewService.current?.close();
  imageInsertionCoordinator?.close();
  structuredChatService?.close();
  subagentControlService?.close();
  delegatedSession?.close('the session daemon is stopping');
  try {
    await subagentHub?.stop();
  } catch {
    logError('[Subagents] cleanup failed');
  }
  if (imageStagingService && !(await imageStagingService.close()))
    logError('Image staging cleanup remains charged until process exit.');
  for (const sessionId of securePushRuntimes.keys()) retireSecurePushRuntime(sessionId);

  cancelOrphanTimeout();

  // Stop and clear the reserved-row status bar (#565) before the rest of
  // teardown so the terminal is left clean. No-op in daemon mode (null).
  activeSuspendController?.dispose();
  activeSuspendController = null;
  statusBar?.stop();
  statusBar = null;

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
  if (hookServer) {
    hookServer.stop();
    hookServer = null;
  }
  if (hookConfigManager) {
    try {
      hookConfigManager.uninstall();
    } catch (err) {
      logError(`[Hooks] Failed to uninstall hook config: ${errorToString(err)}`);
    }
    hookConfigManager = null;
  }

  if (updateWatcher) {
    updateWatcher.stop();
    updateWatcher = null;
  }
  clearInterval(pushLeaseTouchTimer);

  if (mdnsPublisher) {
    try {
      await mdnsPublisher.stop();
    } catch (err) {
      const msg = errorToString(err);
      logError(`[mDNS] Error during cleanup: ${msg}`);
    }
    mdnsPublisher = null;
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
  liveSessionsWatcherCloser?.();
  hubClientTracker?.dispose();
  liveSessionsWatcherCloser = null;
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
    () => browserSessionHost?.closeAll(),
    async () => {
      if (fileDownloadSessionHost && !(await fileDownloadSessionHost.closeAll()))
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

  // Remove the hub PID file (#542), but only if it still names THIS process
  // -- a foreign hub that won the write race (or that started after a stale
  // entry was cleaned up) must keep its own entry intact.
  if (serveMode) {
    try {
      const content = fs.readFileSync(PID_FILE, 'utf-8').trim();
      if (Number.parseInt(content, 10) === process.pid) {
        fs.unlinkSync(PID_FILE);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logError(`[Hub] Failed to clean up PID file: ${errorToString(err)}`);
      }
    }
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

if (cliDaemonMode) {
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

  // Phase 1: Start non-port-binding adapters (Relay, Telegram) once
  try {
    await registry.startAllExcept(['websocket']);
  } catch (err) {
    const msg = errorToString(err);
    console.error(`Failed to start adapters: ${msg}`);
    await registry.stopAll();
    process.exit(1);
  }

  // Phase 2: Probe for available WebSocket port, then start
  if (!portExplicitlySet) {
    const liveUsed = new Set(liveSessionsRegistry.listLive().map((e) => e.wsPort));
    const probed = await probeDaemonSessionPort(
      PORT,
      DEFAULT_PORT_RANGE,
      liveUsed,
      bindHost,
      hubBasePort,
      serveMode,
    );
    if (probed === null) {
      console.error(
        `All remi ports in range ${remiConfig.daemon.base_port}-${remiConfig.daemon.base_port + DEFAULT_PORT_RANGE - 1} are in use.`,
      );
      console.error('Use --port to specify a different port, or stop existing sessions.');
      await registry.stopAll();
      process.exit(1);
    }
    if (probed !== PORT) {
      console.log(`Port ${PORT} in use, using ${probed}`);
      await registry.unregister('websocket');
      PORT = probed;
      STATUS_FILE = path.join(REMI_DIR, `status-${PORT}.json`);
      const newWsAdapter = new WebSocketAdapter(websocketConfigFor(PORT), sharedEvents);
      registry.register(newWsAdapter);
    }
  }

  try {
    if (!serveMode && !portExplicitlySet) {
      await startSessionPort(
        PORT,
        DEFAULT_PORT_RANGE,
        hubBasePort,
        bindHost,
        () => new Set(liveSessionsRegistry.listLive().map((entry) => entry.wsPort)),
        async (port) => {
          if (port !== PORT) {
            await registry.unregister('websocket');
            console.log(`Port ${PORT} in use, using ${port}`);
            PORT = port;
            STATUS_FILE = path.join(REMI_DIR, `status-${PORT}.json`);
            registry.register(new WebSocketAdapter(websocketConfigFor(PORT), sharedEvents));
          }
          await registry.startAdapter('websocket');
        },
      );
    } else {
      await registry.startAdapter('websocket');
    }
  } catch (err) {
    if (daemonTls) await fatalTlsStartup();
    const msg = errorToString(err);
    console.error(`Failed to start WebSocket on port ${PORT}: ${msg}`);
    console.error('Use --port to specify a different port, or stop existing sessions.');
    await registry.stopAll();
    process.exit(1);
  }

  mdnsPublisher = await startMdnsIfNeeded(console.log);

  // Notify attached clients when a new dist/remi build replaces this binary
  // on disk so they know to restart their session (#287). Shared: a hub
  // needs this exactly as much as a single-session daemon does.
  startBinaryUpdateWatcher();

  // Watch for sibling daemons (child session-daemons under a hub, or another
  // co-located daemon) registering in live-sessions and push updates to
  // clients (#542). Daemon mode never did this before; only wrapper mode
  // did, so a client sitting on a spawned session daemon never learned about
  // a new sibling starting up alongside it.
  liveSessionsWatcherCloser = startLiveSessionsWatcher({
    dirPath: liveSessionsRegistry.dirPath,
    collect: collectLiveSessionsUpdate,
    broadcast: (message) => registry.broadcast(message),
    logError,
    // Session registrations AND removals change the hub census (#650);
    // collect() only broadcasts on new ports, so the tracker hooks the raw
    // flush. No-op outside hub mode (tracker is null).
    onDirChange: hubClientTracker ? () => hubClientTracker.refresh() : undefined,
  });

  // The session-less hub never runs Claude; only session daemons install the status line.
  if (!serveMode && harnessId === 'claude') {
    installStatusLineForLaunch(selectedProfile, REMI_DIR, isRemiHomeOverridden());
  }

  if (serveMode) {
    // Hub mode (#542): a session-less supervisor. It binds the well-known
    // port and shares services (relay, telegram, mDNS, device tokens) but
    // spawns no session of its own -- sessions are created via
    // create_session_request (the app) or `remi new`, each spawning its own
    // `remi --daemon` child (spawnRemiDaemon / onCreateSessionRequest,
    // machinery unchanged). The hub must NEVER: spawn Claude, install
    // Claude-Code hook config for its own cwd, or register itself in
    // ~/.remi/live-sessions (it would read as a phantom session).

    // Self-write the PID file so `remi stop`/`remi status` can find this hub
    // regardless of how it was launched (a bare `remi serve`, `remi start`,
    // or a LaunchAgent) -- closing the split-brain where only the CLI parent
    // process (the old `startDaemon()`) ever wrote it.
    //
    // Explicit dir creation: without it the 'wx' open only works on a fresh
    // $HOME because startLiveSessionsWatcher() happens to mkdir ~/.remi as a
    // side effect earlier in boot — an ordering dependency a refactor would
    // silently break (#740 review).
    fs.mkdirSync(REMI_DIR, { recursive: true });
    // Tri-state so a real I/O error (EACCES, ENOSPC) exits with its own
    // message instead of being misdiagnosed as a lost hub-boot race (#740
    // review); only EEXIST takes the stale-entry/race path.
    const writeHubPidFile = (): 'ok' | 'exists' | 'error' => {
      try {
        const fd = fs.openSync(PID_FILE, 'wx');
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return 'ok';
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
        console.error(`Failed to write hub PID file: ${errorToString(err)}`);
        return 'error';
      }
    };
    const firstWrite = writeHubPidFile();
    if (firstWrite === 'error') {
      await registry.stopAll();
      process.exit(1);
    }
    if (firstWrite === 'exists') {
      const foreignPid = readPidFileLive();
      if (foreignPid !== null) {
        console.error(`Hub already running (PID ${foreignPid}). Use \`remi status\`.`);
        await registry.stopAll();
        process.exit(1);
      }
      // readPidFileLive() already unlinked the stale entry; retry once. If a
      // concurrent boot wins the race in this gap, exit too — continuing
      // would leave a live hub whose PID is recorded nowhere, invisible to
      // `remi stop`/`status` forever (review finding on #731).
      const retryWrite = writeHubPidFile();
      if (retryWrite === 'error') {
        await registry.stopAll();
        process.exit(1);
      }
      if (retryWrite === 'exists') {
        const winnerPid = readPidFileLive();
        console.error(
          `Another hub claimed the PID file${winnerPid !== null ? ` (PID ${winnerPid})` : ''}; exiting.`,
        );
        await registry.stopAll();
        process.exit(1);
      }
    }

    updateRemiStatus({
      wsPort: PORT,
      sessionId: null,
      sessionStatus: 'idle',
      mode: 'hub',
      // For `remi pair` (#1275): where a phone could reach this hub, and whether it authenticates.
      bind: bindHost,
      auth: authenticator !== undefined,
    });
    if (relayWanted && relayIdentity) {
      hubRelay = new HubRelay(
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
          securePushSender: () => securePushService !== undefined,
          pushLeaseMs,
          log: console.error,
        },
        sharedEvents,
      );
      registry.register(hubRelay);
      await registry.startAdapter('relay');
    }

    if (subagentHub) {
      try {
        await subagentHub.start();
      } catch (err) {
        // Interactive subagents are optional; the hub serves everything else without them.
        logError(`[Subagents] the private socket is unavailable: ${errorToString(err)}`);
      }
    }

    console.log('');
    console.log('Remi hub ready!');
    console.log(`  WebSocket: ${publicWsScheme}://${bindHost}:${PORT}/ws`);
    console.log(`  Port: ${PORT} (use --port to change)`);
    console.log('  Sessions: create from the app or `remi new`');
    if (mdnsPublisher?.isRunning) {
      console.log('  mDNS: Advertising on local network');
    }
    console.log('');
    console.log('Press Ctrl+C to stop');
    console.log('');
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
        delegatedInputView = new ClaudeInputView();
      }
      if (delegatedLaunch.codexHome !== undefined) {
        // A delegated Codex parent's TUI and remi's app-server client share its dedicated home.
        process.env['CODEX_HOME'] = delegatedLaunch.codexHome;
        if (launchEnvironment) launchEnvironment['CODEX_HOME'] = delegatedLaunch.codexHome;
      }
    }

    updateRemiStatus({ wsPort: PORT, sessionId, sessionStatus: 'starting', mode: 'session' });

    // Hooks are Claude Code's; a Codex session has none (and writes nothing to the
    // working directory's .claude).
    if (harnessId === 'claude') {
      // Start hook server for Claude Code event detection (port 0 = OS-assigned)
      try {
        hookServer = new HookServer(
          { port: 0 },
          {
            onError: (err) => console.error(`[HookServer] ${err.message}`),
            onAnyEvent: (input) => turnTimer.observe(input.prompt_id),
          },
        );
        hookServer.start();
        // Additive second Stop listener (#914) -- see onTurnStop's module doc
        // for why this is deliberately separate from hook-bridge-setup.ts's own.
        hookServer.on('Stop', onTurnStop);
        HOOK_PORT = hookServer.port;
        console.log(`  Hook server listening on port ${HOOK_PORT}`);
      } catch (err) {
        const msg = errorToString(err);
        console.error(
          `Hook server failed to start: ${msg}. Status detection and question forwarding disabled.`,
        );
        hookServer = null;
      }

      if (hookServer) {
        try {
          // #1126: a daemon or hub session holds prompts for up to
          // daemon_hold_seconds, so its hook registration outlasts that.
          hookConfigManager = new HookConfigManager(workingDirectory, hookServer.url, {
            permissionRequestTimeout: permissionHoldPolicy(false, remiConfig.prompts)
              .permissionRequestTimeoutSec,
          });
          await hookConfigManager.install();
        } catch (err) {
          const msg = errorToString(err);
          console.error(`Hook config install failed: ${msg}. Question forwarding may not work.`);
          hookConfigManager = null;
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
          hookConfigManager !== null && hookServer !== null
            ? { url: hookServer.url, events: REMI_REGISTERED_HOOK_EVENTS }
            : undefined,
        remiStatusLine: path.join(REMI_DIR, 'statusline.sh'),
        ...(agyAcpHarness !== undefined && { agy: () => acpQualification(agyAcpOptions) }),
      });
      if (refusal !== null) {
        console.error(`Delegated worker refused before its harness started: ${refusal}`);
        hookConfigManager?.uninstall();
        await refuseLaunch(process as unknown as IpcPort, delegatedLaunch, refusal);
        process.exit(2);
      }
    }

    // Register in live-sessions so remi ls can discover this daemon
    liveSessionsRegistry.register({
      sessionId,
      pid: process.pid,
      wsPort: PORT,
      hookPort: HOOK_PORT,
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
        harnessId === 'codex'
          ? codexLaunchArgs
          : harnessId === 'agy'
            ? agyLaunchArgs
            : [...(selectedProfile?.args ?? []), ...parsedArgs.explicitArgs],
        false,
        0,
        delegatedLaunch?.hostArgs,
        delegatedInputView === null ? undefined : (text) => delegatedInputView?.note(text),
      );
    } catch (err) {
      const msg = errorToString(err);
      console.error(`Failed to create session: ${msg}`);
      liveSessionsRegistry.unregister(sessionId);
      await registry.stopAll();
      // A Codex or Antigravity launch the harness refuses after the preflight passed keeps its own exit code.
      process.exit(codexLaunchRefusal(err)?.exitCode ?? agyLaunchRefusal(err)?.exitCode ?? 1);
    }

    if (delegatedLaunch !== null && !(await bindDelegation(sessionId, delegatedLaunch))) {
      // The session runs on as an ordinary one; it just has no delegation.
      logError('[Delegation] the hub channel did not bind; running without delegation');
    }

    const managedSession = sessionRegistry.getSession(sessionId);

    console.log('');
    console.log('Remi daemon ready!');
    console.log(`  WebSocket: ${publicWsScheme}://${bindHost}:${PORT}/ws`);
    console.log(`  Port: ${PORT} (use --port to change)`);
    console.log(`  Session: ${managedSession?.name ?? sessionId}`);
    console.log(`  Directory: ${workingDirectory}`);
    console.log(
      `  Bullet truncation: ${MAX_BULLET_LENGTH > 0 ? `${MAX_BULLET_LENGTH} chars` : 'disabled'}`,
    );
    if (mdnsPublisher?.isRunning) {
      console.log('  mDNS: Advertising on local network');
    }
    if (TELEGRAM_ENABLED) {
      console.log('  Telegram: Bot is running');
    }
    console.log('');
    console.log('Press Ctrl+C to stop');
    console.log('');
  }

  process.on('SIGINT', async () => {
    console.log('\nShutting down gracefully...');
    cleanupStatusFile();
    await cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    console.log('\nShutting down gracefully...');
    cleanupStatusFile();
    await cleanup();
    process.exit(0);
  });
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
} else {
  // Wrapper mode: spawn Claude immediately, pass through terminal I/O
  // Block ALL output paths to the terminal. In Bun compiled binaries,
  // console.log uses a native path that bypasses process.stdout.write,
  // so we must override both layers. Only the PTY raw byte pass-through
  // (via fs.writeSync to stdout fd) can reach the actual terminal.
  setPtyStdoutFd(1); // stdout file descriptor

  ensureRemiDir();
  const logSession = startLogFileSession(LOG_FILE, { dir: os.tmpdir(), pid: process.pid });
  // A wrapper session can run for days without reopening remi.log (#729).
  if (logSession.path === LOG_FILE) guardLogFiles([LOG_FILE]);

  // Layer 1: Override console methods (catches Bun's native console path)
  const toLog = (...args: unknown[]) => writeToLog(args.map(String).join(' '));
  const toLogPrefixed =
    (prefix: string) =>
    (...args: unknown[]) =>
      writeToLog(`[${prefix}] ${args.map(String).join(' ')}`);
  console.log = toLog;
  console.info = toLog;
  console.error = toLogPrefixed('error');
  console.warn = toLogPrefixed('warn');
  console.debug = toLog;

  // Layer 2: Override streams (catches anything that writes directly to streams)
  const streamToLog = (chunk: unknown) => {
    writeToLog(String(chunk).replace(/\n$/, ''));
    return true;
  };
  process.stdout.write = streamToLog as typeof process.stdout.write;
  process.stderr.write = streamToLog as typeof process.stderr.write;

  // Close log fd as the very last thing on process exit
  process.on('exit', endLogFileSession);

  // Install the script and register it in the selected profile where permitted.
  if (harnessId === 'claude') {
    installStatusLineForLaunch(selectedProfile, REMI_DIR, isRemiHomeOverridden());
  }
  const workingDirectory = process.cwd();
  const sessionId = sessionRegistry.createSessionId();
  setPrimarySessionId(sessionId);
  setLogFileContext({ port: PORT, sessionId });

  updateRemiStatus({ wsPort: PORT, sessionId, sessionStatus: 'starting' });

  // Phase 1: Start non-port-binding adapters (Relay, Telegram) once
  try {
    await registry.startAllExcept(['websocket']);
  } catch (err) {
    logError(`Failed to start background adapters: ${errorToString(err)}`);
  }

  // Phase 2: Probe for available WebSocket port, then start
  let wsStarted = false;
  let wsProbeSucceeded = true;
  if (!portExplicitlySet) {
    const liveUsed = new Set(liveSessionsRegistry.listLive().map((e) => e.wsPort));
    const probed = await probeWrapperSessionPort(
      PORT,
      DEFAULT_PORT_RANGE,
      liveUsed,
      bindHost,
      hubBasePort,
    );
    if (probed !== null && probed !== PORT) {
      const occupiedPort = PORT;
      try {
        await registry.unregister('websocket');
      } catch (teardownErr) {
        logError(`Failed to tear down WebSocket adapter: ${errorToString(teardownErr)}`);
      }
      PORT = probed;
      STATUS_FILE = path.join(REMI_DIR, `status-${PORT}.json`);
      const newWsAdapter = new WebSocketAdapter(websocketConfigFor(PORT), sharedEvents);
      registry.register(newWsAdapter);
      // Attribute the reassignment log to the port this wrapper will actually
      // serve, not the occupied tentative port another session owns.
      setLogFileContext({ port: PORT, sessionId });
      log(`Port ${occupiedPort} in use, using ${PORT}`);
    } else if (probed === null) {
      if (daemonTls) await fatalTlsStartup();
      logError('All ports in range are in use. Remote monitoring disabled.');
      wsProbeSucceeded = false;
    }
  }

  // The second probe can move the session away from the initial port. Update
  // the shared-log attribution before hook or PTY traffic starts so later
  // lines name the actual WebSocket port rather than the tentative one.
  setLogFileContext({ port: PORT, sessionId });

  if (wsProbeSucceeded) {
    try {
      if (!portExplicitlySet) {
        await startSessionPort(
          PORT,
          DEFAULT_PORT_RANGE,
          hubBasePort,
          bindHost,
          () => new Set(liveSessionsRegistry.listLive().map((entry) => entry.wsPort)),
          async (port) => {
            if (port !== PORT) {
              await registry.unregister('websocket');
              const occupied = PORT;
              PORT = port;
              STATUS_FILE = path.join(REMI_DIR, `status-${PORT}.json`);
              registry.register(new WebSocketAdapter(websocketConfigFor(PORT), sharedEvents));
              setLogFileContext({ port: PORT, sessionId });
              log(`Port ${occupied} in use, using ${PORT}`);
            }
            await registry.startAdapter('websocket');
          },
        );
      } else {
        await registry.startAdapter('websocket');
      }
      log(`WebSocket server listening on ${publicWsScheme}://${bindHost}:${PORT}/ws`);
      mdnsPublisher = await startMdnsIfNeeded(log);
      wsStarted = true;
    } catch (err) {
      if (daemonTls) await fatalTlsStartup();
      const msg = errorToString(err);
      logError(`WebSocket server failed to start: ${msg}. Remote monitoring disabled.`);
    }
  }

  // Update status with finalized WS port
  if (wsStarted) {
    updateRemiStatus({ wsPort: PORT });
  }

  // Hooks are Claude Code's; a Codex session has none (and writes nothing to the
  // working directory's .claude).
  if (harnessId === 'claude') {
    // Start hook server for Claude Code event detection (port 0 = OS-assigned)
    try {
      hookServer = new HookServer(
        { port: 0 },
        {
          onError: (err) => logError(`[HookServer] ${err.message}`),
          onAnyEvent: (input) => turnTimer.observe(input.prompt_id),
        },
      );
      hookServer.start();
      // Additive second Stop listener (#914) -- see onTurnStop's module doc for
      // why this is deliberately separate from hook-bridge-setup.ts's own.
      hookServer.on('Stop', onTurnStop);
      HOOK_PORT = hookServer.port;
      log(`Hook server listening on ${hookServer.url} (port ${HOOK_PORT})`);

      // Configure Claude Code hooks to POST to our server; a wrapper session
      // has a local terminal (#1126, hold-policy.ts).
      hookConfigManager = new HookConfigManager(workingDirectory, hookServer.url, {
        permissionRequestTimeout: permissionHoldPolicy(true, remiConfig.prompts)
          .permissionRequestTimeoutSec,
      });
      await hookConfigManager.install();
      log('[Hooks] Claude Code hooks configured');
    } catch (err) {
      const msg = errorToString(err);
      logError(
        `Hook server failed to start: ${msg}. Status detection and question forwarding disabled.`,
      );
      hookServer = null;
      hookConfigManager = null;
    }
  }

  // Publish the local wrapper's hold even when there is no endpoint to discover.
  liveSessionsRegistry.register({
    sessionId,
    pid: process.pid,
    wsPort: wsStarted ? PORT : 0,
    hookPort: HOOK_PORT,
    projectPath: workingDirectory,
    name: path.basename(workingDirectory),
    startedAt: new Date().toISOString(),
    version: REMI_VERSION,
    ...liveEntryHarness(),
    ...awakeHoldEntry(sessionId),
  });
  if (wsStarted) {
    // Notify attached clients when a new dist/remi build replaces this binary
    // on disk so they know to restart their session (#287).
    startBinaryUpdateWatcher();

    // Watch for new daemons registering in live-sessions and push updates to
    // clients. This lets clients auto-connect when a sibling session starts
    // in the same directory (extracted to live-sessions-watcher.ts, #542).
    liveSessionsWatcherCloser = startLiveSessionsWatcher({
      dirPath: liveSessionsRegistry.dirPath,
      collect: collectLiveSessionsUpdate,
      broadcast: (message) => registry.broadcast(message),
      logError,
    });
  }

  // Reserved-row status bar (#565, #1884). Only in wrapper mode with a real TTY,
  // and off-able via config. When active (Claude or Antigravity), the child is
  // reported `rows - 1` so it never touches the bottom row, which remi draws
  // into. A non-TTY stdout (piped) has no row to reserve, so it fails safe to
  // off.
  const statusBarActive =
    (harnessId === 'claude' || harnessId === 'agy') &&
    remiConfig.terminal.status_bar &&
    Boolean(process.stdout.isTTY);
  const reservedRows = statusBarActive ? 1 : 0;

  // Create and start the primary PTY session
  let ptySession: PTYSession;
  try {
    const terminal = await createNewSession(
      sessionId,
      workingDirectory,
      ptyMessageFanout,
      harnessId === 'codex' ? codexLaunchArgs : harnessId === 'agy' ? agyLaunchArgs : claudeArgs,
      true, // pass-through mode
      reservedRows,
    );
    // A wrapper always has a terminal; a headless backend is refused before it gets here.
    if (terminal === undefined) throw new Error('the session has no terminal');
    ptySession = terminal;
  } catch (err) {
    if (harnessId !== 'codex' && harnessId !== 'agy') throw err;
    // A Codex/Antigravity launch that fails after boot used to die as an unhandled rejection with its
    // text in the log: a wrapper's console is redirected there. Say it on the real stderr, with
    // the refusal's own exit code.
    const refusal = harnessId === 'codex' ? codexLaunchRefusal(err) : agyLaunchRefusal(err);
    const message = refusal ? refusal.message : `Failed to create session: ${errorToString(err)}`;
    try {
      fs.writeSync(2, `${message}\n`);
    } catch {
      // stderr may already be gone
    }
    await cleanup().catch(() => {});
    process.exit(refusal?.exitCode ?? 1);
  }

  // Start drawing the reserved-row bar now that the PTY is up. Reads the live
  // StatusWriter state and repaints on a 250ms timer (the cadence of the
  // `evaluating Ns` counter). Inert until started, and a no-op when detached.
  // The bar and the child's own output share one fd, so a paint must never land
  // mid-render; while a question is pending that means waiting for PTY
  // quiescence on every paint (#932, #1038 -- see status-bar.ts's module doc).
  if (statusBarActive) {
    statusBar = new StatusBar({
      getStdoutFd: getPtyStdoutFd,
      getStatus: () => statusWriter.state,
      getSize: () => ({
        cols: process.stdout.columns || 120,
        rows: process.stdout.rows || 40,
      }),
      isEnabled: () => !isWrapperDetached(),
      hasLiveQuestions: () =>
        (sessionRegistry.getSession(sessionId)?.currentQuestions.size ?? 0) > 0,
      // #932 durable fix: gate every paint on the same PTY-forwarding gate
      // `observeLocalPtyOutput` (above) feeds. `wrapperPtyGate` is
      // module-level so it exists before this StatusBar does and keeps
      // accumulating state across a detach/reattach within one process.
      isBoundaryClean: () => wrapperPtyGate.isBoundaryClean(),
      isQuiescent: () => wrapperPtyGate.isQuiescent(),
      log: (m) => log(m),
    });
    statusBar.start();
  }

  // Print session name to terminal (useful for 'remi new' and general awareness)
  {
    const stdoutFd = getPtyStdoutFd();
    if (stdoutFd !== null) {
      const managedSession = sessionRegistry.getSession(sessionId);
      if (managedSession) {
        try {
          fs.writeSync(stdoutFd, `Session: ${managedSession.name}\r\n`);
        } catch (err) {
          log(`[Wrapper] Failed to write session name: ${errorToString(err)}`);
        }
      }
    }
  }

  // Set up raw stdin pass-through to PTY with Ctrl+B d detach detection.
  // Uses the extracted DetachScanner module for byte-level scanning.
  function writeToPty(text: string): void {
    if (ptySession.isRunning) {
      try {
        // write() is queued (#795); the immediate synchronous state check
        // still throws here, but the actual byte write settles later, so
        // catch its rejection too.
        void ptySession.write(text).catch((err) => {
          log(`[PTY] write failed: ${errorToString(err)}`);
        });
      } catch (err) {
        log(`[PTY] write failed: ${errorToString(err)}`);
      }
    }
  }

  // Ctrl+Z handler (issue #361). Installed before the DetachScanner so the
  // scanner can route the `0x1A` byte directly into `requestSuspend()`. The
  // SIGCONT path re-enters raw mode; restoring the data listener is
  // unnecessary because Bun keeps it attached across the SIGSTOP boundary.
  const suspendController = installSuspendHandler({
    rawOutput: outerRawOutput,
    onResume: () => {
      // Re-attach to stdin: setRawMode(true) is done inside the handler;
      // here we just ensure stdin is flowing again. `process.stdin.resume()`
      // is idempotent.
      process.stdin.resume();
    },
  });
  activeSuspendController = suspendController;

  const detachScanner = new DetachScanner({
    onDetach: () => {
      const stdoutFd = getPtyStdoutFd();
      if (stdoutFd !== null) {
        try {
          fs.writeSync(stdoutFd, '\r\n[detached]\r\n');
        } catch (err) {
          log(`[Detach] Failed to write detach message: ${errorToString(err)}`);
        }
      }
      // detachLocalTerminal disposes the suspend controller as part of its
      // teardown, so no extra cleanup is needed here.
      detachLocalTerminal('keybinding');
    },
    onData: (data) => {
      writeToPty(data.toString());
    },
    onSuspend: () => {
      suspendController.requestSuspend();
    },
    timeoutMs: 1000,
  });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  outerRawOutput.enter();
  process.stdin.resume();
  process.stdin.on('data', (chunk: Buffer) => {
    detachScanner.write(chunk);
  });

  // Handle terminal resize
  process.stdout.on('resize', () => {
    const cols = process.stdout.columns || 120;
    const realRows = process.stdout.rows || 40;
    // Keep reserving the bottom row for the bar (#565): the child still sees
    // one row fewer so it never reflows over the reserved row. Once detached,
    // give the child the full height back (the bar is gone).
    const rows = childRows(realRows, statusBarActive && !isWrapperDetached());
    try {
      if (ptySession.isRunning) {
        ptySession.resize({ cols, rows });
      }
    } catch (err) {
      log(`[PTY] resize failed: ${errorToString(err)}`);
    }
    // Repaint the bar at the new last row after the child has reflowed.
    statusBar?.render();
  });

  // Detach local terminal.
  // SIGHUP (terminal closed): keep PTY + WebSocket alive for 30 minutes, then shut down.
  // Ctrl+B d (keybinding): cleanly exit and return the shell to the user.
  const SIGHUP_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

  function detachLocalTerminal(reason: 'sighup' | 'keybinding'): void {
    if (isWrapperDetached()) return;
    setWrapperDetached(true);

    // Tear down the wrapper-mode SIGTSTP/SIGCONT listeners; once the local
    // terminal is gone there is no value in suspending the process.
    suspendController.dispose();
    if (activeSuspendController === suspendController) {
      activeSuspendController = null;
    }

    // Stop the reserved-row bar and clear it while the real fd is still valid
    // (the sighup branch nulls it below). Restore the child's full winsize so
    // the lingering PTY isn't stuck a row short before a remote client
    // re-attaches.
    statusBar?.stop();
    statusBar = null;
    if (statusBarActive && ptySession.isRunning) {
      try {
        ptySession.resize({
          cols: process.stdout.columns || 120,
          rows: process.stdout.rows || 40,
        });
      } catch (err) {
        logError(`[Detach] winsize restore failed: ${errorToString(err)}`);
      }
    }

    // Stop reading from stdin
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch (err) {
        log(`[Detach] setRawMode restore failed: ${errorToString(err)}`);
      }
    }
    outerRawOutput.restore();
    process.stdin.pause();
    process.stdin.removeAllListeners('data');

    if (reason === 'sighup') {
      // Terminal closed: keep running for 30 minutes so remote clients can attach.
      // After the timeout, shut down to avoid accumulating orphaned sessions.
      process.stdin.unref();
      setPtyStdoutFd(null);
      sighupTimeoutId = setTimeout(() => {
        log('[SIGHUP] Orphan timeout reached (30m), shutting down');
        cleanup()
          .then(() => process.exit(0))
          .catch((err) => {
            logError(`[SIGHUP] Cleanup failed: ${errorToString(err)}`);
            process.exit(1);
          });
      }, SIGHUP_TIMEOUT_MS);
      // unref() so this timer alone won't keep the process alive if PTY + servers
      // are already stopped (the process should exit naturally in that case).
      sighupTimeoutId.unref();
      log(
        `Local terminal detached (SIGHUP), PTY and WebSocket server running for ${SIGHUP_TIMEOUT_MS / 60_000}m`,
      );
    } else {
      // Ctrl+B d: cleanly shut down and return shell to user
      log('Ctrl+B d pressed, shutting down');
      cleanup()
        .then(() => process.exit(0))
        .catch((err) => {
          logError(`[Detach] Cleanup failed: ${errorToString(err)}`);
          process.exit(1);
        });
    }
  }

  // SIGHUP: terminal closed (e.g. window closed, SSH disconnect).
  // Detach the local terminal but keep the PTY and server alive.
  process.on('SIGHUP', () => {
    detachLocalTerminal('sighup');
    // Do NOT exit; the event loop keeps running for remote clients and PTY.
  });

  // SIGUSR1: config reload signal (triggered by `remi reload`)
  process.on('SIGUSR1', () => {
    log('[reload] Re-reading configuration...');
    try {
      applyEnvOverrides(loadConfigWithNotices().config);
      log('[reload] Config validated. Changes take effect on next daemon restart.');
    } catch (err) {
      logError(`[reload] Failed to load config: ${errorToString(err)}`);
    }
  });
  // SIGUSR2: force-release signal (triggered by `remi unstick`)
  process.on('SIGUSR2', forceReleaseAllSessions);

  // Forward SIGINT/SIGTERM to PTY instead of exiting
  process.on('SIGINT', () => {
    if (isWrapperDetached()) return; // No local terminal to forward from
    if (ptySession.isRunning) {
      try {
        // Send Ctrl+C (0x03) to the PTY. Queued (#795); catch the deferred
        // rejection too, not just the immediate synchronous state check.
        void ptySession.write('\x03').catch(() => {
          // PTY may have exited
        });
      } catch {
        // PTY may have exited
      }
    }
  });

  process.on('SIGTERM', async () => {
    if (ptySession.isRunning) {
      try {
        ptySession.signal('SIGTERM');
      } catch {
        // PTY may have exited
      }
    }
    try {
      await cleanup();
    } catch (err) {
      logError(`[SIGTERM] Cleanup failed: ${errorToString(err)}`);
    }
    process.exit(0);
  });
}
