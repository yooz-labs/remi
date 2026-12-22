import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import { PROFILE_USAGE } from '../cli/help.ts';
import {
  RemoteProfileStatusUnsupported,
  fetchRemoteProfileStatus,
  formatRemoteProfileStatus,
} from '../cli/profile-ls-client.ts';
import { CONFIG_PATH, parseConfigText } from '../config/config.ts';
import { remiHome } from '../config/remi-home.ts';
import { DEFAULT_BASE_PORT, SessionRegistryFile } from '../session/session-registry-file.ts';
import { SessionStore } from '../session/session-store.ts';
import {
  editConfigFile,
  removeProfileInConfig,
  renameProfileInConfig,
  setProfileRemoteInConfig,
} from './config-edit.ts';
import { configWarnings } from './config-warnings.ts';
import { checkLogin } from './login-check.ts';
import {
  type Profile,
  type Profiles,
  builtinProfileRoot,
  parseProfiles,
  profileCheckTimeoutSeconds,
} from './profile-config.ts';
import { profileLaunchEnvironment } from './profile-env.ts';
import { visibleProjectsOwner } from './visibility.ts';

interface IO {
  out: (line: string) => void;
  err: (line: string) => void;
  isTerminal: () => boolean;
}
const defaultIO: IO = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  isTerminal: () => !!process.stdin.isTTY && !!process.stdout.isTTY,
};
type Harness = 'claude' | 'codex';
function statusText(result: Awaited<ReturnType<typeof checkLogin>>): string {
  switch (result.login) {
    case 'signed_in':
      return 'signed in';
    case 'signed_out':
      return result.noDirectory ? 'signed out (no directory yet)' : 'signed out';
    case 'not_own_login':
      return `not its own sign-in (${result.source ?? 'other'})`;
    case 'unknown':
      return `unknown (${result.reason ?? 'error'})`;
  }
}
async function statuses(
  id: string,
  profile: Profile,
  cwd: string,
  timeoutMs: number,
): Promise<string[]> {
  let env: ReturnType<typeof profileLaunchEnvironment>;
  try {
    env = profileLaunchEnvironment(process.env, id, profile);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  return Promise.all(
    (['claude', 'codex'] as const)
      .filter((name) => profile[name])
      .map(
        async (name) =>
          `${name}: ${statusText(await checkLogin({ harness: name, expects: profile[name]?.expects ?? '', env, cwd, timeoutMs }))}`,
      ),
  );
}
const VALUE_OPTIONS = ['--label', '--expects', '--claude-dir', '--codex-dir', '--harness'];
function argsOptions(
  args: readonly string[],
): { positional: string[]; values: Record<string, string>; switches: Set<string> } | undefined {
  const positional: string[] = [];
  const values: Record<string, string> = Object.create(null);
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--claude' || arg === '--codex' || arg === '--fresh') {
      if (switches.has(arg)) return undefined;
      switches.add(arg);
    } else if (VALUE_OPTIONS.includes(arg)) {
      if (
        values[arg] !== undefined ||
        args[i + 1] === undefined ||
        (arg !== '--label' && args[i + 1]?.startsWith('--'))
      ) {
        return undefined;
      }
      values[arg] = args[++i] as string;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      const name = arg.slice(0, eq);
      if (!VALUE_OPTIONS.includes(name) || values[name] !== undefined) return undefined;
      values[name] = arg.slice(eq + 1);
    } else if (arg.startsWith('-')) return undefined;
    else positional.push(arg);
  }
  return { positional, values, switches };
}

const SHARED_ENTRIES = {
  claude: {
    files: ['CLAUDE.md', 'settings.json', 'history.jsonl'],
    dirs: ['skills', 'plugins', 'hooks', 'plans', 'projects'],
  },
  codex: { files: ['AGENTS.md'], dirs: ['prompts'] },
} as const;
const SHARED_RECORD = '.remi-shared-entries.json';
const MAX_SHARED_RECORD = 16 * 1024;

function builtinReadable(name: Harness): boolean {
  try {
    fs.readdirSync(builtinProfileRoot(name));
    return true;
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return false;
    throw error;
  }
}

function eligible(name: Harness, entry: string): boolean {
  try {
    const stat = fs.lstatSync(path.join(builtinProfileRoot(name), entry));
    return (SHARED_ENTRIES[name].files as readonly string[]).includes(entry)
      ? stat.isFile()
      : stat.isDirectory();
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return false;
    throw error;
  }
}

function sharedReport(name: Harness, dir: string): string[] {
  const entries: readonly string[] = [...SHARED_ENTRIES[name].files, ...SHARED_ENTRIES[name].dirs];
  let recorded: string[] = [];
  const lines: string[] = [];
  try {
    const record = path.join(dir, SHARED_RECORD);
    if (!fs.lstatSync(record).isFile()) throw new Error('not a file');
    const fd = fs.openSync(
      record,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('not a file');
      const buffer = Buffer.alloc(MAX_SHARED_RECORD + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
        if (count === 0) break;
        length += count;
      }
      if (length > MAX_SHARED_RECORD) throw new Error('tracking record too large');
      const value: unknown = JSON.parse(buffer.subarray(0, length).toString('utf8'));
      if (
        !Array.isArray(value) ||
        value.some((item) => typeof item !== 'string' || !entries.includes(item)) ||
        new Set(value).size !== value.length
      )
        throw new Error('invalid record');
      recorded = value as string[];
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'tracking record too large')
      lines.push(`shared ${name}: tracking record too large`);
    else if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      lines.push(`shared ${name}: tracking record unreadable or invalid`);
  }
  for (const entry of entries) {
    const file = path.join(dir, entry);
    let problem: string | undefined;
    try {
      if (!fs.lstatSync(file).isSymbolicLink()) problem = 'replaced';
      else {
        const target = path.resolve(dir, fs.readlinkSync(file));
        try {
          fs.statSync(file);
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            problem = 'dangling';
          else throw error;
        }
        if (!problem && target !== path.join(builtinProfileRoot(name), entry))
          problem = 'retargeted';
        if (!problem && !eligible(name, entry)) problem = 'source changed';
      }
    } catch (error) {
      problem = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    }
    if (!problem) lines.push(`shared ${name}: ${entry}`);
    else if (recorded.includes(entry)) lines.push(`shared ${name}: ${entry} (${problem})`);
  }
  return lines;
}

function add(args: readonly string[], configPath: string, io: IO): number {
  const opts = argsOptions(args);
  if (!opts || opts.positional.length !== 1 || Object.hasOwn(opts.values, '--harness')) {
    io.err('Usage: remi profile add <id> [--label <text>] [--claude] [--codex] [--fresh]');
    return 1;
  }
  const id = opts.positional[0] as string;
  const label = opts.values['--label'] ?? id;
  const expects = opts.values['--expects'] ?? 'subscription';
  const harnesses = (['claude', 'codex'] as const).filter(
    (name) => opts.switches.has(`--${name}`) || opts.values[`--${name}-dir`] !== undefined,
  );
  if (
    !harnesses.length ||
    !['subscription', 'api_key'].includes(expects) ||
    (opts.switches.has('--fresh') &&
      harnesses.every((name) => opts.values[`--${name}-dir`] !== undefined))
  ) {
    io.err(
      !harnesses.length
        ? 'Select --claude or --codex.'
        : !['subscription', 'api_key'].includes(expects)
          ? 'The --expects option must be subscription or api_key.'
          : '--fresh requires a generated harness directory.',
    );
    return 1;
  }
  if (id === 'default') {
    io.err('profiles.default: reserved for the built-in profile and machine default');
    return 1;
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
    io.err('profiles: invalid profile id');
    return 1;
  }
  if (!/[a-z]/.test(id)) {
    io.err('profiles: invalid profile id: a profile id must contain a letter');
    return 1;
  }
  // Validate the id before interpolating it into TOML.
  const idCheck = parseProfiles({ [id]: { label, claude: { expects } } });
  if ('error' in idCheck) {
    io.err(idCheck.error);
    return 1;
  }
  const outcome = editConfigFile({
    configPath,
    createParent: true,
    lockBusyMessage: 'Another profile add is in progress. Try again.',
    plan({ existing, destination }) {
      const current = parseConfigText(existing, destination).config.profiles;
      if ('error' in current) return { ok: false, refused: current.error };
      if (Object.hasOwn(current.entries, id)) {
        return { ok: false, refused: `Profile ${id} already exists.` };
      }
      let block = `\n${existing.endsWith('\n') || existing === '' ? '' : '\n'}[profiles.${id}]\nlabel = ${JSON.stringify(label)}\n`;
      for (const name of harnesses)
        block += `\n[profiles.${id}.${name}]\n${opts.values[`--${name}-dir`] !== undefined ? `dir = ${JSON.stringify(opts.values[`--${name}-dir`])}\n` : ''}expects = ${JSON.stringify(expects)}\n`;
      const checked = parseConfigText(existing + block, configPath).config.profiles;
      if ('error' in checked) return { ok: false, refused: checked.error };
      const profile = checked.entries[id];
      if (!profile) return { ok: false, refused: 'Invalid profile.' };
      for (const name of harnesses) {
        const dir = profile[name]?.dir as string;
        if (opts.values[`--${name}-dir`] !== undefined) {
          try {
            if (!fs.statSync(dir).isDirectory()) {
              return { ok: false, refused: `The --${name}-dir path is not a directory.` };
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            return {
              ok: false,
              refused:
                code === 'EACCES'
                  ? `Cannot access --${name}-dir.`
                  : `The --${name}-dir path does not exist or is not a directory.`,
            };
          }
        } else if (
          fs.existsSync(dir) ||
          (() => {
            try {
              fs.lstatSync(dir);
              return true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
              throw error;
            }
          })()
        ) {
          const stat = fs.lstatSync(dir);
          if (
            !opts.switches.has('--fresh') &&
            stat.isDirectory() &&
            fs.readdirSync(dir).length === 0
          )
            continue;
          return {
            ok: false,
            refused: `The directory ${dir} is occupied. Adopt it with --claude-dir or --codex-dir, or choose another id.`,
          };
        }
      }
      const created: string[] = [];
      const createdFiles: string[] = [];
      const unavailable: Harness[] = [];
      return {
        ok: true,
        tx: {
          nextText: existing + block,
          value: { unavailable },
          beforeRename() {
            for (const name of harnesses) {
              if (opts.values[`--${name}-dir`] === undefined) {
                const dir = profile[name]?.dir as string;
                const fresh = opts.switches.has('--fresh');
                const creationRoot = fresh ? path.dirname(dir) : dir;
                const first = fs.mkdirSync(creationRoot, { recursive: true, mode: 0o700 });
                if (first) {
                  let currentDir = creationRoot;
                  while (currentDir.startsWith(first)) {
                    created.push(currentDir);
                    if (currentDir === first) break;
                    currentDir = path.dirname(currentDir);
                  }
                }
                if (fresh) {
                  fs.mkdirSync(dir, { mode: 0o700 });
                  created.push(dir);
                } else {
                  const linked: string[] = [];
                  if (!builtinReadable(name)) unavailable.push(name);
                  for (const entry of [
                    ...SHARED_ENTRIES[name].files,
                    ...SHARED_ENTRIES[name].dirs,
                  ]) {
                    if (unavailable.includes(name) || !eligible(name, entry)) continue;
                    const link = path.join(dir, entry);
                    fs.symlinkSync(path.join(builtinProfileRoot(name), entry), link);
                    createdFiles.push(link);
                    linked.push(entry);
                  }
                  if (linked.length) {
                    const record = path.join(dir, SHARED_RECORD);
                    const recordFd = fs.openSync(record, 'wx', 0o600);
                    createdFiles.push(record);
                    try {
                      fs.fchmodSync(recordFd, 0o600);
                      fs.writeFileSync(recordFd, JSON.stringify(linked));
                    } finally {
                      fs.closeSync(recordFd);
                    }
                  }
                }
              }
            }
          },
          rollback() {
            for (const file of createdFiles.reverse()) {
              try {
                fs.unlinkSync(file);
              } catch {}
            }
            for (const dir of created.sort((a, b) => b.length - a.length)) {
              try {
                fs.rmdirSync(dir);
              } catch {}
            }
          },
        },
      };
    },
  });
  if (!outcome.ok) {
    if (outcome.thrown) {
      const code = (outcome.thrown as NodeJS.ErrnoException).code;
      io.err(
        code === 'ENOENT'
          ? 'A requested directory does not exist.'
          : code === 'EACCES'
            ? 'Permission denied while adding the profile.'
            : code === 'ENOTDIR'
              ? 'A requested path is not a directory.'
              : 'Could not add profile; check the config and directories.',
      );
    } else {
      io.err(outcome.refused);
    }
    return 1;
  }
  for (const name of outcome.value.unavailable)
    io.out(`~/.${name} is unavailable; no setup was shared.`);
  io.out(`Run remi profile login ${id}`);
  return 0;
}

async function runLogin(
  id: string,
  profile: Profile,
  args: readonly string[],
  io: IO,
  cwd: string,
): Promise<number> {
  const opts = argsOptions(args);
  if (
    !opts ||
    opts.positional.length ||
    opts.switches.size ||
    Object.keys(opts.values).some((k) => k !== '--harness')
  ) {
    io.err('Usage: remi profile login <id> [--harness claude|codex]');
    return 1;
  }
  if (!io.isTerminal()) {
    io.err('Run this in your own terminal.');
    return 1;
  }
  const selected =
    opts.values['--harness'] ??
    (profile.claude && !profile.codex
      ? 'claude'
      : profile.codex && !profile.claude
        ? 'codex'
        : undefined);
  if (selected !== 'claude' && selected !== 'codex') {
    io.err('Choose a configured harness with --harness claude|codex.');
    return 1;
  }
  const harness: Harness = selected;
  const spec = profile[harness];
  if (!spec) {
    io.err('Choose a configured harness with --harness claude|codex.');
    return 1;
  }
  if (spec.expects !== 'subscription' && spec.expects !== 'api_key') {
    io.err(`Profile ${id} expects ${spec.expects}, which this build does not support.`);
    return 1;
  }
  try {
    if (spec.dir === path.join(remiHome(), 'p', id, harness))
      fs.mkdirSync(spec.dir, { recursive: true, mode: 0o700 });
    else if (!fs.statSync(spec.dir).isDirectory()) throw new Error('not a directory');
  } catch {
    io.err('Could not create the profile directory.');
    return 1;
  }
  if (harness === 'claude' && spec.expects === 'api_key')
    io.out(
      'A Console sign-in without an API key signs out every claude.ai sign-in on this machine and is not kept apart per profile.',
    );
  let env: ReturnType<typeof profileLaunchEnvironment>;
  try {
    env = profileLaunchEnvironment(process.env, id, profile);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const command = Bun.which(harness, { PATH: env['PATH'] ?? '' });
  if (!command) {
    io.err(`${harness} is not installed.`);
    return 1;
  }
  return await new Promise((resolve) => {
    const child = spawn(
      command,
      harness === 'claude'
        ? ['auth', 'login', spec.expects === 'subscription' ? '--claudeai' : '--console']
        : ['login'],
      { cwd, env, stdio: 'inherit', shell: false },
    );
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

const LS_VALUE_OPTIONS = ['--host', '--port'];
function lsArgsOptions(
  args: readonly string[],
): { host?: string; port?: number; error?: string } | undefined {
  let host: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    let name: string;
    let value: string | undefined;
    if (LS_VALUE_OPTIONS.includes(arg)) {
      name = arg;
      value = args[i + 1];
      if (value === undefined || value.startsWith('-')) {
        return { error: `Error: ${name} requires a value.` };
      }
      i++;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      name = arg.slice(0, eq);
      if (!LS_VALUE_OPTIONS.includes(name)) return undefined;
      value = arg.slice(eq + 1);
      if (!value) return { error: `Error: ${name} requires a value.` };
    } else {
      return undefined;
    }

    if (name === '--host') {
      if (host !== undefined) return undefined;
      host = value;
    } else if (name === '--port') {
      if (port !== undefined) return undefined;
      if (!/^\d+$/.test(value)) {
        return { error: `Error: Invalid port "${value}". Must be 1-65535.` };
      }
      const parsed = Number.parseInt(value, 10);
      if (parsed < 1 || parsed > 65535) {
        return { error: `Error: Invalid port "${value}". Must be 1-65535.` };
      }
      port = parsed;
    }
  }
  return { ...(host !== undefined && { host }), ...(port !== undefined && { port }) };
}

export async function runProfileCommand(
  args: readonly string[],
  profiles: Profiles,
  io: IO = defaultIO,
  paths: {
    configPath?: string;
    cwd?: string;
    liveRegistry?: SessionRegistryFile;
    sessionStore?: SessionStore;
    host?: string | undefined;
    port?: number | undefined;
    fetchRemoteProfiles?: typeof fetchRemoteProfileStatus;
  } = {},
): Promise<number> {
  const [verb, id, ...rest] = args;
  if (verb === 'ls') {
    const lsOpts = lsArgsOptions(args.slice(1));
    if (!lsOpts) {
      io.err('Usage: remi profile ls [--host <host>] [--port <port>]');
      return 1;
    }
    if (lsOpts.error) {
      io.err(lsOpts.error);
      return 1;
    }
    const host = lsOpts.host ?? paths.host;
    const envPort = process.env['REMI_PORT']
      ? Number.parseInt(process.env['REMI_PORT'], 10)
      : undefined;
    const explicitPort =
      lsOpts.port ??
      paths.port ??
      (envPort !== undefined && !Number.isNaN(envPort) ? envPort : undefined);
    if (host !== undefined) {
      const fetchRemote = paths.fetchRemoteProfiles ?? fetchRemoteProfileStatus;
      try {
        const result = await fetchRemote(host, explicitPort ?? DEFAULT_BASE_PORT);
        if (result.refused === 'profiles_invalid') {
          io.err(
            "This machine's profile settings have an error. Run remi profile ls on the machine.",
          );
          return 1;
        }
        if (result.refused) {
          io.err(`Remote daemon refused profile status (${result.refused}).`);
          return 1;
        }
        for (const line of formatRemoteProfileStatus(result.profiles)) {
          io.out(line);
        }
        return 0;
      } catch (err) {
        io.err(errorToString(err));
        return err instanceof RemoteProfileStatusUnsupported ? 2 : 1;
      }
    }
    if ('error' in profiles) {
      io.err(profiles.error);
      return 1;
    }
    const cwd = paths.cwd ?? process.cwd();
    const timeoutMs = profileCheckTimeoutSeconds(profiles) * 1000;
    io.out('default (built-in): your existing sign-ins; remi changes nothing');
    for (const [name, profile] of Object.entries(profiles.entries)) {
      io.out(`${name}  ${profile.label}${profiles.default === name ? ' (machine default)' : ''}`);
      for (const line of await statuses(name, profile, cwd, timeoutMs)) io.out(`  ${line}`);
    }
    return 0;
  }
  if ('error' in profiles) {
    io.err(profiles.error);
    return 1;
  }
  const cwd = paths.cwd ?? process.cwd();
  const configPath = paths.configPath ?? CONFIG_PATH;
  const timeoutMs = profileCheckTimeoutSeconds(profiles) * 1000;
  if (verb === 'add') return add(args.slice(1), configPath, io);
  if (verb === 'rename') {
    const opts = argsOptions(rest);
    if (
      !id ||
      !opts ||
      opts.positional.length > 0 ||
      opts.switches.size > 0 ||
      Object.keys(opts.values).some((k) => k !== '--label') ||
      !Object.hasOwn(opts.values, '--label')
    ) {
      io.err('Usage: remi profile rename <id> --label <text>');
      return 1;
    }
    const label = opts.values['--label'] as string;
    const result = renameProfileInConfig(id, label, configPath);
    if (!result.ok) {
      io.err(result.error);
      return 1;
    }
    io.out(`Profile ${id} is now labeled ${label}.`);
    return 0;
  }
  if (verb === 'remove') {
    if (!id || rest.length > 0) {
      io.err('Usage: remi profile remove <id>');
      return 1;
    }
    const storeRoot =
      paths.configPath && paths.configPath !== CONFIG_PATH
        ? path.dirname(paths.configPath)
        : remiHome();
    const liveRegistry =
      paths.liveRegistry ?? new SessionRegistryFile(path.join(storeRoot, 'live-sessions'));
    const sessionStore =
      paths.sessionStore ?? new SessionStore(path.join(storeRoot, 'sessions.json'));
    const result = removeProfileInConfig(id, configPath, { liveRegistry, sessionStore });
    if (!result.ok) {
      io.err(result.error);
      return 1;
    }
    io.out(`Removed profile ${id} from config.toml. Its directories stay on disk:`);
    for (const dir of result.value.directories) io.out(dir);
    io.out('Sessions recorded in this profile cannot be resumed.');
    return 0;
  }
  if (verb === 'remote') {
    const mode = rest[0];
    if (
      !id ||
      rest.length !== 1 ||
      (mode !== 'hidden' && mode !== 'visible' && mode !== 'selectable')
    ) {
      io.err('Usage: remi profile remote <id> hidden|visible|selectable');
      return 1;
    }
    const result = setProfileRemoteInConfig(id, mode, configPath);
    if (!result.ok) {
      io.err(result.error);
      return 1;
    }
    io.out(
      mode === 'hidden'
        ? `Devices cannot see profile ${id} or its sessions.`
        : mode === 'visible'
          ? `Devices can see profile ${id} and its sessions, but cannot start sessions in it.`
          : `Devices can see profile ${id} and start sessions in it.`,
    );
    return 0;
  }
  if ((verb === 'show' || verb === 'login') && id && Object.hasOwn(profiles.entries, id)) {
    const profile = profiles.entries[id] as Profile;
    if (verb === 'login') return runLogin(id, profile, rest, io, cwd);
    if (rest.length) {
      io.err('Usage: remi profile show <id>');
      return 1;
    }
    const devices = !profile.remoteVisible
      ? 'hidden'
      : profile.remoteSelectable
        ? 'selectable'
        : 'visible';
    io.out(
      `id: ${id}\nlabel: ${profile.label}\nmachine default: ${profiles.default === id ? 'yes' : 'no'}\ndevices: ${devices}\ndefault harness: ${profile.harness ?? 'none'}\nargs: ${JSON.stringify(profile.args)}\nfolders: ${JSON.stringify(profile.folders)}\nenv: ${Object.keys(profile.env).join(', ')}`,
    );
    for (const name of ['claude', 'codex'] as const)
      if (profile[name])
        io.out(`${name}: dir = ${profile[name]?.dir}, expects = ${profile[name]?.expects}`);
    for (const name of ['claude', 'codex'] as const)
      if (profile[name]) for (const line of sharedReport(name, profile[name].dir)) io.out(line);
    for (const line of await statuses(id, profile, cwd, timeoutMs)) io.out(line);
    if (profile.claude) {
      const visibleOwner = !profile.remoteVisible
        ? visibleProjectsOwner(profiles, path.join(profile.claude.dir, 'projects'))
        : undefined;
      if (visibleOwner)
        io.out(
          `Warning: shared projects; recordless transcripts are visible remotely under profile ${visibleOwner}.`,
        );
      for (const warning of configWarnings({
        claudeDir: profile.claude.dir,
        expects: profile.claude.expects,
        cwd,
      }))
        io.out(
          warning.key === 'unreadable'
            ? `could not read ${warning.source}`
            : `${warning.source}: ${warning.key}`,
        );
      io.out('macOS managed preferences are not inspected.');
    }
    return 0;
  }
  if ((verb === 'show' || verb === 'login') && id) {
    io.err(`Unknown profile ${id}. Run remi profile ls.`);
    return 1;
  }
  io.err(PROFILE_USAGE);
  return 1;
}
