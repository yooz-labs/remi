import * as fs from 'node:fs';
import { type IncomingMessage, request } from 'node:http';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { errorToString } from '@remi/shared';
import { remiHome } from '../config/remi-home.ts';
import {
  BOOT_DAEMON_PLIST,
  LAUNCHCTL_PATH,
  PLUTIL_PATH,
  SUDOERS_FILE,
  WATCHDOG_LABEL,
  keepAwakeDir,
  matchesWatchdogJob,
  removalText,
  setupText,
  watchdogAgentPlistPath,
  watchdogLogPath,
  watchdogPlist,
  watchdogScriptPath,
} from '../power/level2-commands.ts';
import { renderLevel2Watchdog } from '../power/level2-controller.ts';
import { leasePath } from '../power/level2-lease.ts';
import type { Level2Settings } from '../power/level2-settings.ts';
import { setLongTimeout } from '../power/long-timeout.ts';
import { revertFailedMarkerPath } from '../power/watchdog-script.ts';
import { withInterprocessFileLock } from '../storage/interprocess-file-lock.ts';
import { readLiveHub } from './daemon-manager.ts';
import { resolveDaemonWsTarget } from './daemon-target.ts';
import { LOCAL_KEEP_AWAKE_PATH } from './handlers/keep-awake-http.ts';
import { formatCommandHelp } from './help.ts';

type HubCommand =
  | { action: 'status' | 'stop' | 'arm' }
  | { action: 'start'; hours?: number }
  | { action: 'extend'; hours: number };
type ParsedCommand =
  | Exclude<HubCommand, { action: 'extend' }>
  | { action: 'extend'; hours?: number }
  | { action: 'setup' }
  | { action: 'remove' }
  | { action: 'install' }
  | { action: 'uninstall' };

function parseCommand(args: readonly string[]): ParsedCommand | undefined {
  if (!args.length) return { action: 'status' };
  const [action, option, value] = args;
  if (action === 'watchdog' && args.length === 2) {
    if (option === 'install' || option === 'uninstall') return { action: option };
  }
  if (action === 'start' || action === 'extend') {
    if (args.length === 1) return { action };
    if (args.length !== 3 || option !== '--hours' || !value || !/^[0-9]+$/.test(value)) return;
    const hours = Number(value);
    if (Number.isSafeInteger(hours) && hours > 0) return { action, hours };
    return;
  }
  if (
    args.length === 1 &&
    (action === 'status' ||
      action === 'stop' ||
      action === 'arm' ||
      action === 'setup' ||
      action === 'remove')
  )
    return { action };
}

function filePresence(file: string): 'present' | 'missing' | 'unknown' {
  try {
    return fs.statSync(file).isFile() ? 'present' : 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown';
  }
}

function printLocalStatus(home: string, remiDir: string): void {
  console.log(`Sudoers file: ${filePresence(SUDOERS_FILE)}`);
  console.log(`Boot LaunchDaemon file: ${filePresence(BOOT_DAEMON_PLIST)}`);
  console.log(`Watchdog LaunchAgent file: ${filePresence(watchdogAgentPlistPath(home))}`);
  console.log(`Watchdog script: ${filePresence(watchdogScriptPath(remiDir))}`);
  const marker = revertFailedMarkerPath(remiDir);
  const presence = filePresence(marker);
  if (presence !== 'missing') console.log(`revert-failed marker: ${presence} (${marker})`);
}

function writeFile(file: string, content: string | Buffer, mode: number): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(join(dirname(file), '.remi-watchdog-'));
  try {
    const stagedFile = join(staging, 'new');
    fs.writeFileSync(stagedFile, content, { mode });
    fs.chmodSync(stagedFile, mode);
    fs.renameSync(stagedFile, file);
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch (error) {
      console.warn(`Could not clean up watchdog staging files: ${errorToString(error)}`);
    }
  }
}

function snapshotFile(file: string): { content: Buffer; mode: number } | undefined {
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Expected a regular watchdog file at ${file}.`);
    return { content: fs.readFileSync(fd), mode: stat.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

function hasWatchdogLease(remiDir: string): boolean {
  const lease = basename(leasePath(remiDir));
  try {
    return fs
      .readdirSync(keepAwakeDir(remiDir))
      .some((entry) => entry === lease || entry.startsWith(`${lease}.watchdog-`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function launchctl(args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync([LAUNCHCTL_PATH, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString().trim() };
}

export function updateWatchdog(
  command: { action: 'install'; settings: Level2Settings } | { action: 'uninstall' },
  { home = homedir(), remiDir = remiHome(), runLaunchctl = launchctl } = {},
): void {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error('Run watchdog commands as the login user.');
  const domain = `gui/${uid}`;
  const service = `${domain}/${WATCHDOG_LABEL}`;
  const script = watchdogScriptPath(remiDir);
  const plist = watchdogAgentPlistPath(home);
  const files =
    command.action === 'install'
      ? [
          { path: script, text: renderLevel2Watchdog(remiDir, command.settings), mode: 0o700 },
          {
            path: plist,
            text: watchdogPlist({
              scriptPath: script,
              intervalSeconds: command.settings.watchdog_interval_seconds,
              logPath: watchdogLogPath(remiDir),
            }),
            mode: 0o644,
          },
        ]
      : undefined;
  const bootstrap = () => {
    const result = runLaunchctl(['bootstrap', domain, plist]);
    if (result.exitCode !== 0) {
      throw new Error(`Could not load the watchdog LaunchAgent (${result.stderr}).`);
    }
  };

  withInterprocessFileLock(plist, () => {
    if (hasWatchdogLease(remiDir)) {
      throw new Error('A Level 2 lease may still be active. Run remi keep-awake stop first.');
    }
    const installedPlist = filePresence(plist);
    if (installedPlist !== 'missing') {
      const saved = Bun.spawnSync([
        PLUTIL_PATH,
        '-extract',
        'ProgramArguments.1',
        'raw',
        '-o',
        '-',
        plist,
      ]);
      if (saved.exitCode !== 0 || saved.stdout.toString().trimEnd() !== script) {
        throw new Error(
          'The existing watchdog LaunchAgent could not be matched to this REMI_HOME.',
        );
      }
    }
    const status = runLaunchctl(['print', service]);
    if (status.exitCode !== 0 && status.exitCode !== 113) {
      throw new Error(`Could not inspect the watchdog LaunchAgent (${status.stderr}).`);
    }
    const loaded = status.exitCode === 0;
    if (loaded && installedPlist !== 'present') {
      throw new Error('A watchdog LaunchAgent is loaded without its expected plist.');
    }
    if (loaded && !matchesWatchdogJob(status.stdout, plist, script)) {
      throw new Error(
        'The loaded watchdog LaunchAgent does not match its expected plist and script.',
      );
    }
    const replacements = files?.map((file) => ({ ...file, previous: snapshotFile(file.path) }));
    if (loaded) {
      const result = runLaunchctl(['bootout', service]);
      if (result.exitCode !== 0) {
        throw new Error(`Could not unload the watchdog LaunchAgent (${result.stderr}).`);
      }
    }
    if (!replacements) {
      fs.rmSync(plist, { force: true });
      fs.rmSync(script, { force: true });
      return;
    }
    const replaced: typeof replacements = [];
    try {
      for (const file of replacements) {
        writeFile(file.path, file.text, file.mode);
        replaced.push(file);
      }
      bootstrap();
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const { path, previous } of replaced.reverse()) {
        try {
          if (previous) writeFile(path, previous.content, previous.mode);
          else fs.rmSync(path, { force: true });
        } catch (rollbackError) {
          rollbackErrors.push(errorToString(rollbackError));
        }
      }
      if (loaded && rollbackErrors.length === 0) {
        try {
          bootstrap();
        } catch (rollbackError) {
          rollbackErrors.push(errorToString(rollbackError));
        }
      }
      if (rollbackErrors.length > 0) {
        throw new Error(
          `${errorToString(error)} Watchdog rollback failed: ${rollbackErrors.join(' ')}`,
        );
      }
      throw error;
    }
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

async function postCommand(
  url: URL,
  headers: Record<string, string>,
  command: HubCommand,
  timeoutMs: number,
) {
  const abort = new AbortController();
  const cancel = setLongTimeout(() => abort.abort(), timeoutMs);
  try {
    const body = JSON.stringify({ v: 1, ...command });
    // Use a direct HTTP request to keep the local capability off proxies and redirects.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        url,
        {
          method: 'POST',
          agent: false,
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
          signal: abort.signal,
        },
        resolve,
      );
      req.on('error', reject);
      req.end(body);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`Keep-awake request failed (HTTP ${response.statusCode}).`);
    }
    response.setEncoding('utf8');
    let raw = '';
    for await (const chunk of response) raw += chunk;
    const result = record(JSON.parse(raw));
    const status = record(result?.['status']);
    if (
      result?.['v'] !== 1 ||
      typeof result['ok'] !== 'boolean' ||
      typeof status?.['state'] !== 'string'
    ) {
      throw new Error('The hub returned an invalid keep-awake response.');
    }
    return { ok: result['ok'], status };
  } catch (error) {
    if (abort.signal.aborted) throw new Error('The keep-awake request timed out.');
    if (error instanceof SyntaxError)
      throw new Error('The hub returned an invalid keep-awake response.');
    throw error;
  } finally {
    cancel();
  }
}

function printWarnings(warnings: readonly unknown[]): void {
  for (const warning of new Set(warnings)) {
    if (typeof warning === 'string') console.log(`Warning: ${warning}`);
  }
}

export async function runKeepAwakeCommand(
  args: readonly string[],
  readConfig: () => { settings: Level2Settings; warnings: readonly string[] },
  { platform = process.platform } = {},
): Promise<number> {
  const command = parseCommand(args);
  if (!command) {
    console.error(formatCommandHelp('keep-awake'));
    return 2;
  }
  if (platform !== 'darwin') {
    console.error('Level 2 keep-awake is available only on macOS.');
    return 1;
  }
  const remiDir = remiHome();
  const { action } = command;
  let statusWarnings: readonly unknown[] = [];
  try {
    if (action === 'remove') {
      process.stdout.write(removalText({ remiHome: remiDir }));
      return 0;
    }
    if (action === 'uninstall') {
      updateWatchdog({ action });
      console.log(`Watchdog uninstalled for ${remiDir}.`);
      return 0;
    }
    const { settings, warnings } = readConfig();
    statusWarnings = warnings;
    switch (action) {
      case 'setup':
        process.stdout.write(
          setupText({
            user: userInfo().username,
            remiHome: remiDir,
            userMaxLength: settings.sudoers_user_max_length,
          }),
        );
        return 0;
      case 'install':
        updateWatchdog({ action, settings });
        console.log(`Watchdog installed for ${remiDir}.`);
        return 0;
    }
    let hubCommand: HubCommand;
    if (action === 'extend') {
      const hours = command.hours ?? settings.level2_default_hours;
      if (!Number.isSafeInteger(hours) || hours < 1) {
        console.error('Specify --hours with a positive whole number to extend the hold.');
        return 2;
      }
      hubCommand = { action, hours };
    } else {
      hubCommand = command;
    }
    const hub = readLiveHub();
    if (!hub) throw new Error('No remi hub is running (start one with remi start).');
    const host = hub.status['bind'] === '::1' ? '::1' : '127.0.0.1';
    const target = resolveDaemonWsTarget(host, hub.port, {
      home: remiDir,
      expectedPid: hub.pid,
    });
    if (!target.options) throw new Error('Local daemon capability unavailable.');
    const url = new URL(target.url);
    url.protocol = 'http:';
    url.pathname = LOCAL_KEEP_AWAKE_PATH;
    const { ok, status } = await postCommand(
      url,
      target.options.headers,
      hubCommand,
      settings.cli_request_timeout_ms,
    );
    console.log(`level2: ${status['state']}`);
    const { state, warnings: hubWarnings, ...details } = status;
    console.log(JSON.stringify(details, null, 2));
    if (action === 'status' && Array.isArray(hubWarnings))
      statusWarnings = [...warnings, ...hubWarnings];
    if (ok) return 0;
    if (action === 'stop' && state === 'reverting') {
      console.error('Keep-awake stop failed. The hub is still reverting Level 2.');
    } else {
      console.error(`The hub refused or could not complete keep-awake ${action}.`);
    }
    return 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (action === 'status') {
      printWarnings(statusWarnings);
      printLocalStatus(homedir(), remiDir);
    }
  }
}
