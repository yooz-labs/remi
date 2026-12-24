import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import type { AdapterEvents } from '../adapters/connection-adapter.ts';
import { WebSocketAdapter } from '../adapters/index.ts';
import type { WebSocketAdapterConfig } from '../adapters/websocket-adapter.ts';
import type { RemiConfig } from '../config/config.ts';
import { applyEnvOverrides, loadConfigWithNotices } from '../config/index.ts';
import { isRemiHomeOverridden } from '../config/remi-home.ts';
import type { claudeLaunchRefusal } from '../harness/claude-args.ts';
import type { HookConfigManager as HookConfigManagerType } from '../hooks/hook-config-manager.ts';
import type { HookServer as HookServerType } from '../hooks/hook-server.ts';
import type { StopHookInput } from '../hooks/hook-types.ts';
import { HookConfigManager, HookServer } from '../hooks/index.ts';
import type { MdnsPublisher } from '../mdns/mdns-publisher.ts';
import type { TurnTimer } from '../notifications/turn-timer.ts';
import type { Profile } from '../profiles/profile-config.ts';
import type { PTYSession } from '../pty/index.ts';
import type { PTYSession as PTYSessionType } from '../pty/pty-session.ts';
import { DEFAULT_PORT_RANGE } from '../session/index.ts';
import type { AwakeHoldObservation } from '../session/session-registry-file.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import { DetachScanner } from './detach-scanner.ts';
import type { PtyMessageFanout } from './handlers/pty-message-fanout.ts';
import { permissionHoldPolicy } from './hold-policy.ts';
import { startLiveSessionsWatcher } from './live-sessions-watcher.ts';
import type { LiveSessionsCollectResult } from './live-sessions-watcher.ts';
import {
  endLogFileSession,
  setLogFileContext,
  startLogFileSession,
  writeToLog,
} from './log-file.ts';
import { guardLogFiles } from './log-rotation.ts';
import { log, logError } from './logger.ts';
import { PtyQuiescenceGate } from './pty-quiescence-gate.ts';
import type { probeWrapperSessionPort } from './session-port-probes.ts';
import type { startSessionPort } from './session-port-start.ts';
import { setPrimarySessionId } from './session-state.ts';
import { StatusBar, childRows } from './status-bar.ts';
import type { StatusWriter } from './status-writer.ts';
import type { RemiStatus } from './status-writer.ts';
import { installStatusLineForLaunch } from './statusline-installer.ts';
import { type SuspendHandlerController, installSuspendHandler } from './suspend-handler.ts';
import { createTtyRawOutput } from './tty-raw-output.ts';
import type { TtyRawOutput } from './tty-raw-output.ts';
import {
  getPtyStdoutFd,
  isWrapperDetached,
  setPtyStdoutFd,
  setWrapperDetached,
} from './wrapper-state.ts';

export function createWrapperTerminal() {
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
  return {
    outerRawOutput,
    handleLocalWriteDetach,
    wrapperPtyGate,
    get statusBar() {
      return statusBar;
    },
    set statusBar(value: StatusBar | null) {
      statusBar = value;
    },
    cancelOrphanTimeout,
    get activeSuspendController() {
      return activeSuspendController;
    },
    set activeSuspendController(value: SuspendHandlerController | null) {
      activeSuspendController = value;
    },
    get sighupTimeoutId() {
      return sighupTimeoutId;
    },
    set sighupTimeoutId(value: NodeJS.Timeout | null) {
      sighupTimeoutId = value;
    },
  };
}

interface StartWrapperRuntimeDeps {
  readonly sessionPorts: {
    readonly probeWrapperSessionPort: typeof probeWrapperSessionPort;
    readonly startSessionPort: typeof startSessionPort;
  };
  readonly agyLaunchArgs: string[];
  readonly agyLaunchRefusal: (error: unknown) => { message: string; exitCode: 1 | 2 } | null;
  readonly awakeHoldEntry: (sessionId: string) => { awakeHold?: AwakeHoldObservation };
  readonly bindHost: string;
  readonly claudeArgs: string[];
  readonly claudeLaunchRefusal: typeof claudeLaunchRefusal;
  readonly cleanup: () => Promise<void>;
  readonly codexLaunchArgs: string[];
  readonly codexLaunchRefusal: (error: unknown) => { message: string; exitCode: 1 | 2 } | null;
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
  ) => Promise<PTYSessionType | undefined>;
  readonly daemonTls: { readonly key: string; readonly cert: string } | undefined;
  readonly ensureRemiDir: () => void;
  readonly fatalTlsStartup: () => Promise<never>;
  readonly forceReleaseAllSessions: () => void;
  readonly harnessId: 'codex' | 'claude' | 'agy' | 'opencode';
  readonly hubBasePort: number;
  readonly liveEntryHarness: () => { harness?: 'codex' | 'claude' | 'agy' | 'opencode' };
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly LOG_FILE: string;
  readonly onTurnStop: (input: StopHookInput) => void;
  readonly outerRawOutput: TtyRawOutput;
  readonly portExplicitlySet: boolean;
  readonly ptyMessageFanout: PtyMessageFanout;
  readonly publicWsScheme: 'ws' | 'wss';
  readonly registry: AdapterRegistry;
  readonly REMI_DIR: string;
  readonly REMI_VERSION: string;
  readonly remiConfig: RemiConfig;
  readonly selectedProfile: Profile | undefined;
  readonly sessionRegistry: SessionRegistry;
  readonly startBinaryUpdateWatcher: () => void;
  readonly startMdnsIfNeeded: (logFn: (msg: string) => void) => Promise<MdnsPublisher | null>;
  readonly statusWriter: StatusWriter;
  readonly turnTimer: TurnTimer;
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly websocketConfigFor: (port: number) => Partial<WebSocketAdapterConfig>;
  readonly wrapperPtyGate: PtyQuiescenceGate;
  readonly wrapperTerminal: {
    activeSuspendController: SuspendHandlerController | null;
    sighupTimeoutId: NodeJS.Timeout | null;
    statusBar: StatusBar | null;
  };
  readonly hooks: {
    HOOK_PORT: number;
    hookConfigManager: HookConfigManagerType | null;
    hookServer: HookServerType | null;
  };
  readonly networkObservers: {
    liveSessionsWatcherCloser: (() => void) | null;
    mdnsPublisher: MdnsPublisher | null;
  };
  readonly network: { PORT: number };
  readonly eventRouting: { readonly sharedEvents: Partial<AdapterEvents> };
  readonly startupStatus: { STATUS_FILE: string };
}

export async function startWrapperRuntime(deps: StartWrapperRuntimeDeps) {
  const {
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
  } = deps;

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
  setLogFileContext({ port: deps.network.PORT, sessionId });

  updateRemiStatus({ wsPort: deps.network.PORT, sessionId, sessionStatus: 'starting' });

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
    const probed = await deps.sessionPorts.probeWrapperSessionPort(
      deps.network.PORT,
      DEFAULT_PORT_RANGE,
      liveUsed,
      bindHost,
      hubBasePort,
    );
    if (probed !== null && probed !== deps.network.PORT) {
      const occupiedPort = deps.network.PORT;
      try {
        await registry.unregister('websocket');
      } catch (teardownErr) {
        logError(`Failed to tear down WebSocket adapter: ${errorToString(teardownErr)}`);
      }
      deps.network.PORT = probed;
      deps.startupStatus.STATUS_FILE = path.join(REMI_DIR, `status-${deps.network.PORT}.json`);
      const newWsAdapter = new WebSocketAdapter(
        websocketConfigFor(deps.network.PORT),
        deps.eventRouting.sharedEvents,
      );
      registry.register(newWsAdapter);
      // Attribute the reassignment log to the port this wrapper will actually
      // serve, not the occupied tentative port another session owns.
      setLogFileContext({ port: deps.network.PORT, sessionId });
      log(`Port ${occupiedPort} in use, using ${deps.network.PORT}`);
    } else if (probed === null) {
      if (daemonTls) await fatalTlsStartup();
      logError('All ports in range are in use. Remote monitoring disabled.');
      wsProbeSucceeded = false;
    }
  }

  // The second probe can move the session away from the initial port. Update
  // the shared-log attribution before hook or PTY traffic starts so later
  // lines name the actual WebSocket port rather than the tentative one.
  setLogFileContext({ port: deps.network.PORT, sessionId });

  if (wsProbeSucceeded) {
    try {
      if (!portExplicitlySet) {
        await deps.sessionPorts.startSessionPort(
          deps.network.PORT,
          DEFAULT_PORT_RANGE,
          hubBasePort,
          bindHost,
          () => new Set(liveSessionsRegistry.listLive().map((entry) => entry.wsPort)),
          async (port) => {
            if (port !== deps.network.PORT) {
              await registry.unregister('websocket');
              const occupied = deps.network.PORT;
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
              setLogFileContext({ port: deps.network.PORT, sessionId });
              log(`Port ${occupied} in use, using ${deps.network.PORT}`);
            }
            await registry.startAdapter('websocket');
          },
        );
      } else {
        await registry.startAdapter('websocket');
      }
      log(`WebSocket server listening on ${publicWsScheme}://${bindHost}:${deps.network.PORT}/ws`);
      deps.networkObservers.mdnsPublisher = await startMdnsIfNeeded(log);
      wsStarted = true;
    } catch (err) {
      if (daemonTls) await fatalTlsStartup();
      const msg = errorToString(err);
      logError(`WebSocket server failed to start: ${msg}. Remote monitoring disabled.`);
    }
  }

  // Update status with finalized WS port
  if (wsStarted) {
    updateRemiStatus({ wsPort: deps.network.PORT });
  }

  // Hooks are Claude Code's; a Codex session has none (and writes nothing to the
  // working directory's .claude).
  if (harnessId === 'claude') {
    // Start hook server for Claude Code event detection (port 0 = OS-assigned)
    try {
      deps.hooks.hookServer = new HookServer(
        { port: 0 },
        {
          onError: (err) => logError(`[HookServer] ${err.message}`),
          onAnyEvent: (input) => turnTimer.observe(input.prompt_id),
        },
      );
      deps.hooks.hookServer.start();
      // Additive second Stop listener (#914) -- see onTurnStop's module doc for
      // why this is deliberately separate from hook-bridge-setup.ts's own.
      deps.hooks.hookServer.on('Stop', onTurnStop);
      deps.hooks.HOOK_PORT = deps.hooks.hookServer.port;
      log(`Hook server listening on ${deps.hooks.hookServer.url} (port ${deps.hooks.HOOK_PORT})`);

      // Configure Claude Code hooks to POST to our server; a wrapper session
      // has a local terminal (#1126, hold-policy.ts).
      deps.hooks.hookConfigManager = new HookConfigManager(
        workingDirectory,
        deps.hooks.hookServer.url,
        {
          permissionRequestTimeout: permissionHoldPolicy(true, remiConfig.prompts)
            .permissionRequestTimeoutSec,
        },
      );
      await deps.hooks.hookConfigManager.install();
      log('[Hooks] Claude Code hooks configured');
    } catch (err) {
      const msg = errorToString(err);
      logError(
        `Hook server failed to start: ${msg}. Status detection and question forwarding disabled.`,
      );
      deps.hooks.hookServer = null;
      deps.hooks.hookConfigManager = null;
    }
  }

  // Publish the local wrapper's hold even when there is no endpoint to discover.
  liveSessionsRegistry.register({
    sessionId,
    pid: process.pid,
    wsPort: wsStarted ? deps.network.PORT : 0,
    hookPort: deps.hooks.HOOK_PORT,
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
    deps.networkObservers.liveSessionsWatcherCloser = startLiveSessionsWatcher({
      dirPath: liveSessionsRegistry.dirPath,
      collect: collectLiveSessionsUpdate,
      broadcast: (message) => registry.broadcast(message),
      hasClients: () => registry.totalConnections > 0,
      // Reading the registry removes the files of dead siblings, also without a client.
      onDirChange: () => {
        liveSessionsRegistry.listLive();
      },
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
    const refusal = codexLaunchRefusal(err) ?? agyLaunchRefusal(err) ?? claudeLaunchRefusal(err);
    if (harnessId === 'claude' && !refusal) throw err;
    // A wrapper redirects console output to its log. Show launch failures on the real stderr.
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
    deps.wrapperTerminal.statusBar = new StatusBar({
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
    deps.wrapperTerminal.statusBar.start();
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
  deps.wrapperTerminal.activeSuspendController = suspendController;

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
    deps.wrapperTerminal.statusBar?.render();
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
    if (deps.wrapperTerminal.activeSuspendController === suspendController) {
      deps.wrapperTerminal.activeSuspendController = null;
    }

    // Stop the reserved-row bar and clear it while the real fd is still valid
    // (the sighup branch nulls it below). Restore the child's full winsize so
    // the lingering PTY isn't stuck a row short before a remote client
    // re-attaches.
    deps.wrapperTerminal.statusBar?.stop();
    deps.wrapperTerminal.statusBar = null;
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
      deps.wrapperTerminal.sighupTimeoutId = setTimeout(() => {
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
      deps.wrapperTerminal.sighupTimeoutId.unref();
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
