import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import type { LoadedConfig as LoadedConfigType } from '../config/config.ts';
import type { RemiConfig as RemiConfigType } from '../config/config.ts';
import {
  type LoadedConfig,
  type RemiConfig,
  applyEnvOverrides,
  loadConfigWithNotices,
} from '../config/index.ts';
import { serviceCommandRefusal } from '../config/remi-home.ts';
import type { validateClaudeLocalArgs } from '../harness/claude-args.ts';
import type { validateClaudeRemoteArgs } from '../harness/claude-args.ts';
import type { ClaudeHarness } from '../harness/claude.ts';
import type { HarnessRegistry, HarnessSpec } from '../harness/registry.ts';
import { runProfileCommand } from '../profiles/cmd-profile.ts';
import type { Profile } from '../profiles/profile-config.ts';
import { legacyRelayUrlNotice } from '../remote/relay-url.ts';
import {
  AmbiguousSessionIdentityError,
  DEFAULT_BASE_PORT,
  SessionHarnessMismatchError,
  SessionRegistryFile,
  SessionStore,
  type StoredSession,
  isClaudeRecord,
  resolveStoredSession,
  storedHarness,
} from '../session/index.ts';
import type { OlderRemiFinding } from '../session/legacy-writers.ts';
import type { LegacyWriter } from '../session/legacy-writers.ts';
import { findOlderRemi } from '../session/older-remi-probe.ts';
import type { SessionStore as SessionStoreType } from '../session/session-store.ts';
import { looseArgs, parseHostPath } from './arg-parser.ts';
import type { ParsedArgs } from './arg-parser.ts';
import { runConfigCommand } from './cmd-config.ts';
import { runReloadCommand } from './cmd-reload.ts';
import { runUnstickCommand } from './cmd-unstick.ts';
import { formatCommandHelp, formatHelp } from './help.ts';
import { isSessionLaunch, resolveLaunchHarness } from './launch-harness.ts';
import { log, logError, setWrapperMode } from './logger.ts';
import { resolveDirectory } from './path-resolver.ts';
import { getRecentDirectories } from './recent-client.ts';
import { type ResolvedTarget, TargetParseError, resolveTarget } from './target-resolver.ts';

interface HandleHelpAndVersionDeps {
  readonly parsedArgs: ParsedArgs;
  readonly REMI_VERSION: string;
}

export function handleHelpAndVersion(deps: HandleHelpAndVersionDeps) {
  const { parsedArgs, REMI_VERSION } = deps;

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
}

interface ReadLaunchConfigDeps {
  readonly parsedArgs: ParsedArgs;
}

export function readLaunchConfig(deps: ReadLaunchConfigDeps) {
  const { parsedArgs } = deps;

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
  return { remiConfig, loadedConfig };
}

interface DispatchSubcommandsDeps {
  readonly agyResumeCommand: (
    projectPath: string,
    conversationId: string,
    profile?: string,
  ) => string;
  readonly codexResumeCommand: (projectPath: string, threadId: string, profile?: string) => string;
  readonly loadedConfig: LoadedConfigType;
  readonly parsedArgs: ParsedArgs;
  readonly REMI_VERSION: string;
  readonly remiConfig: RemiConfigType;
  readonly shortThreadId: (threadId: string) => string;
  readonly validateAgyArgs: (
    args: readonly string[],
  ) =>
    | { readonly ok: true; readonly resumeConversationId: string | null }
    | { readonly ok: false; readonly error: string };
  readonly validateClaudeLocalArgs: typeof validateClaudeLocalArgs;
  readonly validateCodexArgs: (
    args: readonly string[],
  ) =>
    | { readonly ok: true; readonly resumeThreadId: string | null }
    | { readonly ok: false; readonly error: string };
}

export async function dispatchSubcommands(deps: DispatchSubcommandsDeps) {
  const {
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
  } = deps;

  if (parsedArgs.subcommand === 'profile') {
    process.exit(
      await runProfileCommand(parsedArgs.subcommandArgs, remiConfig.profiles, undefined, {
        host: parsedArgs.host,
        port: parsedArgs.port,
      }),
    );
  }

  // Handle 'config' subcommand
  if (parsedArgs.subcommand === 'config') {
    process.exit(runConfigCommand(parsedArgs.subcommandArg, remiConfig));
  }

  // Handle 'reload' subcommand
  if (parsedArgs.subcommand === 'reload') {
    process.exit(runReloadCommand());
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
  const explicitHarness =
    parsedArgs.harness ??
    (cliSubcommand === 'claude' || cliSubcommand === 'codex' || cliSubcommand === 'agy'
      ? cliSubcommand
      : undefined);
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
    console.error(
      '--no-tofu is retired (#873): unknown client keys always require local approval.',
    );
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
  const { harnessId, remoteHarness } = resolveLaunchHarness(parsedArgs, remiConfig.harness.default);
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
      const { launchAgentPath, buildLaunchAgentPlist } = await import('./service-templates.ts');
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
      const { systemdUnitPath, buildSystemdUnit } = await import('./service-templates.ts');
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
          const disable = Bun.spawnSync([
            'systemctl',
            '--user',
            'disable',
            '--now',
            'remi.service',
          ]);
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
      const { runRelayCommand } = await import('./cmd-relay.ts');
      process.exit(await runRelayCommand('pair', parsedArgs.subcommandArgs, cliPort));
    }
    const { runPairCommand } = await import('./cmd-pair.ts');
    process.exit(
      await runPairCommand({
        ...(cliHost !== undefined && { host: cliHost }),
        ...(parsedArgs.qrVersion !== undefined && { qrVersion: parsedArgs.qrVersion }),
      }),
    );
  }

  // Handle key management subcommands (keygen, export-key, import-key, authorize, keys)
  {
    const { isKeysSubcommand, runKeysCommand } = await import('./cmd-keys.ts');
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
    const { runRelayCommand } = await import('./cmd-relay.ts');
    process.exit(await runRelayCommand(cliSubcommand, parsedArgs.subcommandArgs, cliPort));
  }

  // Handle daemon lifecycle commands: start, stop, status, logs
  if (
    cliSubcommand === 'start' ||
    cliSubcommand === 'stop' ||
    cliSubcommand === 'status' ||
    cliSubcommand === 'logs'
  ) {
    const { runDaemonLifecycleCommand } = await import('./cmd-daemon.ts');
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
    const { runLsCommand } = await import('./cmd-ls.ts');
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
    const { runRecentCommand } = await import('./cmd-recent.ts');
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
    const { runKillCommand } = await import('./cmd-kill.ts');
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
    const { runDetachCommand } = await import('./cmd-detach.ts');
    process.exit(
      await runDetachCommand(resolved, {
        getLivePorts: () => liveSessionsRegistry.getLivePorts(),
        explicitPort: cliPort,
      }),
    );
  }

  // Handle 'attach' subcommand: attach terminal to an orphaned session
  if (cliSubcommand === 'attach') {
    const { runAttachCommand } = await import('./cmd-attach.ts');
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
      const { fetchRecentDirectories } = await import('./recent-client.ts');
      const { pickDirectory } = await import('./directory-picker.ts');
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
    const { runRemoteNew, RemoteProfileUnsupported } = await import('./remote-new-client.ts');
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
    // A folder profile can replace tentative Claude. Defer its check until we know the harness.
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
    } else if (explicitHarness === 'claude' || cliResume !== undefined || !hasConfiguredProfiles) {
      const args = validateClaudeLocalArgs(cliDaemonMode ? parsedArgs.explicitArgs : claudeArgs);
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
    const { pickDirectory } = await import('./directory-picker.ts');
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
  return {
    serveMode,
    cliDaemonMode,
    resumeRecord,
    harnessId,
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
    cliNoMdns,
    cliNoRelay,
    cliHost,
  };
}

interface CreateHarnessDescriptorsDeps {
  readonly attachCommand: (port: number, sessionId: string) => string;
  readonly findHeldThread: (
    store: SessionStore,
    threadId: string,
  ) =>
    | { readonly kind: 'ambiguous' }
    | { readonly kind: 'held'; readonly remiSessionId: string; readonly port: number }
    | null;
  readonly legacyWriterRefusal: (writers: readonly LegacyWriter[]) => string;
  readonly legacyWriters: () => LegacyWriter[];
  readonly sessionStore: SessionStoreType;
  readonly shortThreadId: (threadId: string) => string;
  readonly validateAgyRemoteArgs: HarnessSpec['validateRemoteArgs'];
  readonly validateClaudeRemoteArgs: typeof validateClaudeRemoteArgs;
  readonly validateCodexRemoteArgs: HarnessSpec['validateRemoteArgs'];
}

export function createHarnessDescriptors(deps: CreateHarnessDescriptorsDeps) {
  const {
    attachCommand,
    findHeldThread,
    legacyWriterRefusal,
    legacyWriters,
    sessionStore,
    shortThreadId,
    validateAgyRemoteArgs,
    validateClaudeRemoteArgs,
    validateCodexRemoteArgs,
  } = deps;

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
  return {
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
  } satisfies ConstructorParameters<typeof HarnessRegistry>[0];
}

interface LocalHarnessPreflight {
  preflight(
    args: readonly string[],
    workingDirectory: string,
  ):
    | { readonly ok: true; readonly args: string[] }
    | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string };
}

interface PreflightLocalHarnessDeps {
  readonly agyHarness: LocalHarnessPreflight | undefined;
  readonly agyOlderRemiNotice: (findings: readonly OlderRemiFinding[]) => string;
  readonly claudeArgs: string[];
  readonly claudeHarness: ClaudeHarness;
  readonly cliDaemonMode: boolean;
  readonly codexHarness: LocalHarnessPreflight | undefined;
  readonly harnessId: 'codex' | 'claude' | 'agy' | 'opencode';
  readonly olderRemiNotice: (findings: readonly OlderRemiFinding[]) => string;
  readonly parsedArgs: ParsedArgs;
  readonly REMI_DIR: string;
  readonly REMI_VERSION: string;
  readonly selectedProfile: Profile | undefined;
  readonly serveMode: boolean;
}

export async function preflightLocalHarness(deps: PreflightLocalHarnessDeps) {
  const {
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
  } = deps;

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
  if (harnessId === 'claude' && !serveMode && isSessionLaunch(parsedArgs)) {
    const preflight = claudeHarness.preflight(cliDaemonMode ? parsedArgs.explicitArgs : claudeArgs);
    if (!preflight.ok) {
      console.error(preflight.message);
      process.exit(preflight.exitCode);
    }
    // The daemon prepends profile arguments separately from the parsed explicit tail.
    if (cliDaemonMode && selectedProfile) {
      const profilePreflight = claudeHarness.preflight([
        ...selectedProfile.args,
        ...preflight.args,
      ]);
      if (!profilePreflight.ok) {
        console.error(profilePreflight.message);
        process.exit(profilePreflight.exitCode);
      }
    }
  }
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
  return { codexLaunchArgs, agyLaunchArgs };
}
