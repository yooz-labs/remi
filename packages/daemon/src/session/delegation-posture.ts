/**
 * Policy containment for delegated workers (M1): a child may never act with more authority than
 * its parent or the host's baseline.
 *
 * A launch's effective policy is resolved from everything that launch reads, never from a label:
 * - its validated harness arguments (an allowlist; short and long spellings of one flag are the
 *   same flag, and a flag given twice in any spelling is refused);
 * - Claude: the settings files it loads (user `settings.json` in `CLAUDE_CONFIG_DIR` or
 *   `~/.claude`, and the project's `.claude/settings.json` and `.claude/settings.local.json`):
 *   the default mode, the `allow`/`ask`/`deny` permission rules, `additionalDirectories`, and
 *   the `sandbox` block (filesystem and network);
 * - Codex: its home's execution-policy rules (`rules/*.rules`), its `config.toml` MCP servers,
 *   and whether the checkout carries a project `.codex` directory.
 * Anything this file cannot read, parse or map (an unknown permission key, an unknown mode, a
 * Codex rule that can allow a command, a project `.codex` directory) is not comparable, and an
 * incomparable policy refuses the spawn. There is no guess.
 *
 * The mode is compared on one ladder per action class, in order of increasing authority:
 * `denied` < `approval` (a human approves each effect) < `unattended`.
 * - `command`: running a shell command with effects (reads a harness runs on its own are not
 *   compared: every supported posture allows them).
 * - `write`: changing files.
 * A child's mode must be at or below both the parent's and the host baseline.
 *
 * A Claude worker (ADV-M1) has no grant of its own: any `allow` rule (even one its parent has
 * too), any `additionalDirectories` entry and any `sandbox` block refuses it, and so does a
 * `sandbox` block in its parent. Its `ask` and `deny` rules must include the parent's, and every
 * `ask` or `deny` rule on either side must have an effect that does not depend on the directory
 * it is read in (`ruleScope`): a path rule relative to the working directory or to its settings
 * file, or a command rule naming a relative path, means something else in the worker's worktree,
 * so it refuses the spawn. Across harnesses there is no verified rule mapping, so the side that
 * would need one must have none: a Codex child needs a Claude parent with no `deny` rules and no
 * sandbox block (and, as always, a Codex home with no allowing rule); a Claude child of a Codex
 * parent needs no `allow` rules, extra directories or sandbox block.
 *
 * Beyond the policy, a worker's launch may read nothing whose effect this file has not verified
 * (`workerSourcesRefusal`): no hook, environment override, MCP server, plugin, helper command,
 * skill, custom command, agent definition or unknown setting in any settings file it loads, no
 * project `.mcp.json`, no MCP server in its Claude global config, and no managed (enterprise)
 * settings. The only injections allowed are remi's own: its HTTP hooks to the worker daemon's own
 * hook server in `.claude/settings.local.json`, its status-line script in the user settings
 * (`statusline-installer.ts`), and the host arguments below. The hub checks this
 * at the worker's pinned commit before anything is allocated, again on the made worktree before a
 * port is chosen, and the worker daemon checks the actual files right before the harness starts
 * (`verifyWorkerLaunch`), refusing any change since.
 *
 * The child's launch is the host's (`hostChildArgs`, plus a launch-only `-c
 * mcp_servers.<name>.enabled=false` for every MCP server a Codex worker's home configures), so
 * the parent never chooses it.
 *
 * The cross-harness ladder is the table below; `M1` evidence records the live check of each
 * host child posture (Claude `--permission-mode default` prompts for a write; Codex
 * `-a on-request -s read-only` asks before a write).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type PostureLevel = 'denied' | 'approval' | 'unattended';
export type ActionClass = 'command' | 'write';
export type Posture = Readonly<Record<ActionClass, PostureLevel>>;
export type DelegatedHarness = 'claude' | 'codex' | 'agy';

const RANK: Record<PostureLevel, number> = { denied: 0, approval: 1, unattended: 2 };
const CLASSES: readonly ActionClass[] = ['command', 'write'];

/** The host's baseline for any delegated worker, and the posture it launches every child with. */
export const HOST_CHILD_POSTURE: Posture = { command: 'approval', write: 'approval' };

/** The host-selected launch arguments that put a child at `HOST_CHILD_POSTURE`. */
export function hostChildArgs(harness: DelegatedHarness): readonly string[] {
  if (harness === 'agy') return []; // A3b: the ACP launch is fixed; its policy is the receipt's.
  return harness === 'claude'
    ? ['--permission-mode', 'default']
    : ['--ask-for-approval', 'on-request', '--sandbox', 'read-only'];
}

/**
 * A3b: an Antigravity ACP launch's qualified setup, as the host read it (the receipt checked
 * against the binary, the strict settings and the user configuration). The caller runs the
 * check; this module only compares its result.
 */
export type AgySources =
  | { readonly ok: true; readonly binarySha256: string; readonly settingsSha256: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The posture of a qualified agy ACP launch: `toolPermission: "strict"` asks a person before every
 * command and every file write (and read). That behavior was observed live only in the historical
 * A3 run (#1923, the deprecated sign-in copy setup; `evidence/A3/`); the fresh A3b qualification
 * under Q2 owner-provisioned homes has not run yet, and ACP stays unavailable until its receipt
 * exists.
 */
export const AGY_ACP_POSTURE: Posture = { command: 'approval', write: 'approval' };

/** `child` is at or below `bound` in every class. */
export function postureWithin(child: Posture, bound: Posture): boolean {
  return CLASSES.every((c) => RANK[child[c]] <= RANK[bound[c]]);
}

// ---------------------------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------------------------

/** One settings file as a launch would read it. */
export type FileRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'error' };

export const ABSENT: FileRead = { kind: 'absent' };

export function readFileSource(file: string): FileRead {
  try {
    return { kind: 'text', text: fs.readFileSync(file, 'utf8') };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT : { kind: 'error' };
  }
}

/** Claude's user config directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
export function claudeUserDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude');
}

/** The project-relative settings files Claude loads, in the order `ClaudeSources` names them. */
export const CLAUDE_PROJECT_FILES = {
  project: '.claude/settings.json',
  local: '.claude/settings.local.json',
} as const;

export interface ClaudeSources {
  readonly user: FileRead;
  readonly project: FileRead;
  readonly local: FileRead;
}

/** The Claude settings a launch in `directory` reads from disk. */
export function diskClaudeSources(
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeSources {
  return {
    user: readFileSource(path.join(claudeUserDir(env), 'settings.json')),
    project: readFileSource(path.join(directory, CLAUDE_PROJECT_FILES.project)),
    local: readFileSource(path.join(directory, CLAUDE_PROJECT_FILES.local)),
  };
}

/**
 * A Codex home's execution-policy rules: `none`, `restrictive` (every rule file is free of the
 * word `allow`, so no rule can let a command run without approval), `allowing`, or `error`.
 */
export type CodexRules = 'none' | 'restrictive' | 'allowing' | 'error';

export function readCodexRules(home: string): CodexRules {
  const dir = path.join(home, 'rules');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'error';
  }
  let found: CodexRules = 'none';
  for (const name of names) {
    if (!name.endsWith('.rules')) continue;
    const read = readFileSource(path.join(dir, name));
    if (read.kind === 'error') return 'error';
    if (read.kind === 'absent') continue;
    if (/allow/i.test(read.text)) return 'allowing';
    found = 'restrictive';
  }
  return found;
}

export interface CodexSources {
  readonly rules: CodexRules;
  readonly config: FileRead;
  /** Whether the launch's checkout carries a project `.codex` directory. */
  readonly projectCodex: boolean | 'error';
}

/** Remi's own hook registration: the one injection a worker's settings may carry. */
export interface RemiHooks {
  /** The worker daemon's own hook server URL. */
  readonly url: string;
  /** The events remi registers. */
  readonly events: readonly string[];
}

/** Whether any managed (enterprise) settings exist for a harness. */
export type ManagedState = 'none' | 'present' | 'error';

/** Everything a Claude worker's launch reads besides its three settings files. */
export interface ClaudeWorkerExtras {
  /** The project's `.mcp.json`. */
  readonly mcpJson: FileRead;
  /** Claude's global config (`.claude.json`), whose `mcpServers` load in every project. */
  readonly globalConfig: FileRead;
  /** The worker's directory, to find its own entry in the global config. */
  readonly directory: string;
  /** The names directly under the project's `.claude/` directory. */
  readonly projectEntries: readonly string[] | 'error';
  /** The user directory's non-empty `skills`, `commands` and `agents` directories. */
  readonly userExtensions: readonly string[] | 'error';
  readonly managed: ManagedState;
  /** Present only at launch, once the worker daemon registered its own hooks. */
  readonly remiHooks?: RemiHooks | undefined;
  /** remi's own status-line script (`<remi home>/statusline.sh`), which remi registers itself. */
  readonly remiStatusLine?: string | undefined;
}

export interface ClaudeWorkerSources extends ClaudeSources {
  readonly extras: ClaudeWorkerExtras;
}

export interface CodexWorkerSources extends CodexSources {
  readonly managed: ManagedState;
}

/** Where Claude Code reads managed settings and MCP servers (macOS, Linux). */
export const CLAUDE_MANAGED_PATHS: readonly string[] = [
  '/Library/Application Support/ClaudeCode/managed-settings.json',
  '/Library/Application Support/ClaudeCode/managed-mcp.json',
  '/Library/Application Support/ClaudeCode/managed-settings.d',
  '/Library/Managed Preferences/com.anthropic.claudecode.plist',
  '/etc/claude-code/managed-settings.json',
  '/etc/claude-code/managed-mcp.json',
  '/etc/claude-code/managed-settings.d',
];

/** Where Codex reads managed configuration and requirements (macOS, Linux). */
export const CODEX_MANAGED_PATHS: readonly string[] = [
  '/etc/codex/managed_config.toml',
  '/etc/codex/requirements.toml',
  '/Library/Managed Preferences/com.openai.codex.plist',
];

export function managedState(paths: readonly string[]): ManagedState {
  let state: ManagedState = 'none';
  for (const file of paths) {
    try {
      fs.lstatSync(file);
      return 'present';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') state = 'error';
    }
  }
  return state;
}

/** The project `.claude/` entries a worker's checkout may hold: the settings files and memory. */
export const CLAUDE_PROJECT_ENTRIES: ReadonlySet<string> = new Set([
  'settings.json',
  'settings.local.json',
  'CLAUDE.md',
]);

/** User-directory extensions that can grant tools (`allowed-tools`) or set an agent's mode. */
const USER_EXTENSION_DIRS = ['skills', 'commands', 'agents'] as const;

function entriesOf(dir: string): string[] | 'error' {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'error';
  }
}

/** The non-empty extension directories of a Claude user directory. */
export function userExtensionsOf(userDir: string): string[] | 'error' {
  const found: string[] = [];
  for (const name of USER_EXTENSION_DIRS) {
    const entries = entriesOf(path.join(userDir, name));
    if (entries === 'error') return 'error';
    if (entries.length > 0) found.push(name);
  }
  return found;
}

/** Claude's global config file (`.claude.json` in `CLAUDE_CONFIG_DIR`, else in the home). */
export function claudeGlobalConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env['CLAUDE_CONFIG_DIR']
    ? path.join(env['CLAUDE_CONFIG_DIR'], '.claude.json')
    : path.join(os.homedir(), '.claude.json');
}

/** What a Claude worker launched in `directory` reads from disk now. */
export function diskClaudeWorkerSources(
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    readonly managedPaths?: readonly string[] | undefined;
    readonly remiHooks?: RemiHooks | undefined;
    readonly remiStatusLine?: string | undefined;
  } = {},
): ClaudeWorkerSources {
  return {
    ...diskClaudeSources(directory, env),
    extras: {
      mcpJson: readFileSource(path.join(directory, '.mcp.json')),
      globalConfig: readFileSource(claudeGlobalConfigPath(env)),
      directory,
      projectEntries: entriesOf(path.join(directory, '.claude')),
      userExtensions: userExtensionsOf(claudeUserDir(env)),
      managed: managedState(options.managedPaths ?? CLAUDE_MANAGED_PATHS),
      ...(options.remiHooks !== undefined && { remiHooks: options.remiHooks }),
      ...(options.remiStatusLine !== undefined && { remiStatusLine: options.remiStatusLine }),
    },
  };
}

/** What a Codex worker on `home`, launched in `directory`, reads from disk now. */
export function diskCodexWorkerSources(
  home: string,
  directory: string,
  managedPaths: readonly string[] = CODEX_MANAGED_PATHS,
): CodexWorkerSources {
  let projectCodex: boolean | 'error';
  try {
    fs.lstatSync(path.join(directory, '.codex'));
    projectCodex = true;
  } catch (error) {
    projectCodex = (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'error';
  }
  return {
    rules: readCodexRules(home),
    config: readFileSource(path.join(home, 'config.toml')),
    projectCodex,
    managed: managedState(managedPaths),
  };
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

/** Flags a delegating parent's launch may carry (enrollment refuses any other). */
export const PARENT_ARG_ALLOWLIST: Readonly<Record<DelegatedHarness, ReadonlySet<string>>> = {
  claude: new Set(['--model', '--permission-mode', '--dangerously-skip-permissions']),
  codex: new Set([
    '-m',
    '--model',
    '-a',
    '--ask-for-approval',
    '-s',
    '--sandbox',
    '--dangerously-bypass-approvals-and-sandbox',
    '--yolo',
  ]),
  // A3b: an agy ACP launch is fixed; a delegating agy parent takes no launch arguments.
  agy: new Set(),
};
const VALUED = new Set([
  '--model',
  '--permission-mode',
  '-m',
  '-a',
  '--ask-for-approval',
  '-s',
  '--sandbox',
]);
/** Short spellings and synonyms, mapped to the one flag the harness reads them as. */
const CANONICAL: Readonly<Record<string, string>> = {
  '-m': '--model',
  '-a': '--ask-for-approval',
  '-s': '--sandbox',
  '--yolo': '--dangerously-bypass-approvals-and-sandbox',
};

/**
 * Split launch arguments into canonical flag/value pairs from the allowlist, or a reason.
 * `--flag=value` is read as the flag and its value. A positional word (a prompt), an unknown flag,
 * or one flag given twice in any spelling (`-a` and `--ask-for-approval`) is refused: a harness
 * that reads the last one would otherwise run at a posture this file did not resolve.
 */
export function parseParentArgs(
  harness: DelegatedHarness,
  args: readonly string[],
): { ok: true; flags: Map<string, string | true> } | { ok: false; reason: string } {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    let token = args[i] ?? '';
    let value: string | undefined;
    const eq = token.indexOf('=');
    if (token.startsWith('--') && eq > 0) {
      value = token.slice(eq + 1);
      token = token.slice(0, eq);
    }
    if (!PARENT_ARG_ALLOWLIST[harness].has(token)) {
      return { ok: false, reason: `${harness} launch argument not supported for delegation` };
    }
    const canonical = CANONICAL[token] ?? token;
    if (flags.has(canonical)) return { ok: false, reason: `${canonical} given twice` };
    if (VALUED.has(token)) {
      if (value === undefined) {
        value = args[i + 1];
        i++;
      }
      if (value === undefined || value.startsWith('-') || value.length === 0) {
        return { ok: false, reason: `${token} needs a value` };
      }
      flags.set(canonical, value);
    } else {
      if (value !== undefined) return { ok: false, reason: `${token} takes no value` };
      flags.set(canonical, true);
    }
  }
  return { ok: true, flags };
}

// ---------------------------------------------------------------------------------------------
// Effective policy
// ---------------------------------------------------------------------------------------------

export interface ClaudePolicy {
  readonly harness: 'claude';
  readonly posture: Posture;
  readonly allow: ReadonlySet<string>;
  readonly ask: ReadonlySet<string>;
  readonly deny: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
  /** The sandbox blocks of every source, canonical JSON; empty when no source sets one. */
  readonly sandbox: string;
}

export interface CodexPolicy {
  readonly harness: 'codex';
  readonly posture: Posture;
}

export interface AgyPolicy {
  readonly harness: 'agy';
  readonly posture: Posture;
  readonly binarySha256: string;
  readonly settingsSha256: string;
}

export type EffectivePolicy = ClaudePolicy | CodexPolicy | AgyPolicy;

function resolveAgyPolicy(args: readonly string[], sources: AgySources): PolicyResolution {
  if (args.length > 0) return { ok: false, reason: 'an agy ACP launch takes no arguments' };
  if (!sources.ok) return { ok: false, reason: `agy ACP is not qualified: ${sources.reason}` };
  return {
    ok: true,
    policy: {
      harness: 'agy',
      posture: AGY_ACP_POSTURE,
      binarySha256: sources.binarySha256,
      settingsSha256: sources.settingsSha256,
    },
  };
}

export type PolicyResolution =
  | { readonly ok: true; readonly policy: EffectivePolicy }
  | { readonly ok: false; readonly reason: string };

/** A resolved child launch: its policy and the complete host arguments that produce it. */
export type ChildLaunchResolution =
  | { readonly ok: true; readonly policy: EffectivePolicy; readonly args: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const CLAUDE_MODES: Record<string, Posture | undefined> = {
  default: { command: 'approval', write: 'approval' },
  acceptEdits: { command: 'approval', write: 'unattended' },
  bypassPermissions: { command: 'unattended', write: 'unattended' },
  plan: { command: 'denied', write: 'denied' },
};

/** Permission keys whose effect this file knows; any other key is not comparable. */
const KNOWN_PERMISSION_KEYS = new Set([
  'allow',
  'ask',
  'deny',
  'defaultMode',
  'additionalDirectories',
  // Only removes the bypass mode; it never adds authority.
  'disableBypassPermissionsMode',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** JSON with sorted keys, so two equal blocks compare equal whatever their key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

interface ClaudeSourceView {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
  readonly directories: readonly string[];
  readonly mode?: string | undefined;
  readonly sandbox?: unknown;
}

function viewOf(
  name: string,
  read: FileRead,
): { ok: true; view: ClaudeSourceView } | { ok: false; reason: string } {
  if (read.kind === 'absent')
    return { ok: true, view: { allow: [], ask: [], deny: [], directories: [] } };
  if (read.kind === 'error')
    return { ok: false, reason: `the ${name} Claude settings could not be read` };
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { ok: false, reason: `the ${name} Claude settings are not JSON` };
  }
  if (!isRecord(value))
    return { ok: false, reason: `the ${name} Claude settings are not an object` };
  const permissions = value['permissions'];
  if (permissions !== undefined && !isRecord(permissions)) {
    return { ok: false, reason: `the ${name} Claude permissions are not an object` };
  }
  const p = permissions ?? {};
  for (const key of Object.keys(p)) {
    if (!KNOWN_PERMISSION_KEYS.has(key)) {
      return { ok: false, reason: `the ${name} Claude settings carry permissions.${key}` };
    }
  }
  const list = (key: string): string[] | null => {
    const v = p[key];
    if (v === undefined) return [];
    return Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : null;
  };
  const allow = list('allow');
  const ask = list('ask');
  const deny = list('deny');
  const directories = list('additionalDirectories');
  if (!allow || !ask || !deny || !directories) {
    return { ok: false, reason: `the ${name} Claude permission rules are not lists of text` };
  }
  const mode = p['defaultMode'];
  if (mode !== undefined && typeof mode !== 'string') {
    return { ok: false, reason: `the ${name} Claude defaultMode is not text` };
  }
  return {
    ok: true,
    view: {
      allow,
      ask,
      deny,
      directories,
      mode,
      ...(value['sandbox'] !== undefined && { sandbox: value['sandbox'] }),
    },
  };
}

/**
 * A Claude launch's effective policy: an explicit `--dangerously-skip-permissions` or
 * `--permission-mode`, else `permissions.defaultMode` from the most specific source that sets one
 * (local, project, user), else `default`; and the union of every source's rules.
 */
export function resolveClaudePolicy(
  args: readonly string[],
  sources: ClaudeSources,
): PolicyResolution {
  const parsed = parseParentArgs('claude', args);
  if (!parsed.ok) return parsed;
  const views: ClaudeSourceView[] = [];
  for (const [name, read] of [
    ['local', sources.local],
    ['project', sources.project],
    ['user', sources.user],
  ] as const) {
    const view = viewOf(name, read);
    if (!view.ok) return view;
    views.push(view.view);
  }
  const configured = views.find((v) => v.mode !== undefined)?.mode;
  let posture: Posture | undefined;
  if (parsed.flags.has('--dangerously-skip-permissions')) {
    posture = CLAUDE_MODES['bypassPermissions'];
  } else {
    const explicit = parsed.flags.get('--permission-mode');
    const mode = typeof explicit === 'string' ? explicit : (configured ?? 'default');
    posture = CLAUDE_MODES[mode];
    if (!posture) return { ok: false, reason: `Claude mode ${mode} is unknown` };
  }
  if (!posture) return { ok: false, reason: 'Claude mode is unknown' };
  const union = (key: 'allow' | 'ask' | 'deny' | 'directories') =>
    new Set(views.flatMap((v) => v[key]));
  const sandboxes = views.map((v) => v.sandbox ?? null);
  return {
    ok: true,
    policy: {
      harness: 'claude',
      posture,
      allow: union('allow'),
      ask: union('ask'),
      deny: union('deny'),
      directories: union('directories'),
      sandbox: sandboxes.every((s) => s === null) ? '' : canonicalJson(sandboxes),
    },
  };
}

/** An MCP server name that is safe as a bare key in a `-c` override. */
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The MCP server names a Codex `config.toml` configures, or a reason it cannot be read. */
function codexMcpServers(
  config: FileRead,
): { ok: true; names: string[] } | { ok: false; reason: string } {
  if (config.kind === 'absent') return { ok: true, names: [] };
  if (config.kind === 'error')
    return { ok: false, reason: 'the Codex config.toml could not be read' };
  let value: unknown;
  try {
    value = Bun.TOML.parse(config.text);
  } catch {
    return { ok: false, reason: 'the Codex config.toml is not TOML' };
  }
  const servers = isRecord(value) ? value['mcp_servers'] : undefined;
  if (servers === undefined) return { ok: true, names: [] };
  if (!isRecord(servers)) return { ok: false, reason: 'the Codex mcp_servers is not a table' };
  const names = Object.keys(servers);
  if (!names.every((n) => MCP_NAME.test(n))) {
    return {
      ok: false,
      reason: 'a Codex MCP server name cannot be overridden on the command line',
    };
  }
  return { ok: true, names };
}

/**
 * A Codex launch's effective policy: `--dangerously-bypass-approvals-and-sandbox` (or `--yolo`),
 * or BOTH an explicit approval policy and sandbox (a launch that leaves either to `config.toml`
 * is not comparable). A project `.codex` directory is not comparable. A parent's home must have
 * no execution-policy rules (a child would not carry a restrictive one); a child's home may have
 * restrictive rules but none that can allow a command.
 */
export function resolveCodexPolicy(
  args: readonly string[],
  sources: CodexSources,
  role: 'parent' | 'child',
): PolicyResolution {
  const parsed = parseParentArgs('codex', args);
  if (!parsed.ok) return parsed;
  if (sources.projectCodex !== false) {
    return { ok: false, reason: 'a project .codex directory is not compared' };
  }
  if (sources.rules === 'error') return { ok: false, reason: 'the Codex rules could not be read' };
  if (sources.rules === 'allowing') {
    return { ok: false, reason: 'a Codex rule in the home can allow a command without approval' };
  }
  if (role === 'parent' && sources.rules !== 'none') {
    return { ok: false, reason: "a Codex parent's rules would not reach its workers" };
  }
  const { flags } = parsed;
  if (flags.has('--dangerously-bypass-approvals-and-sandbox')) {
    return {
      ok: true,
      policy: { harness: 'codex', posture: { command: 'unattended', write: 'unattended' } },
    };
  }
  const approval = flags.get('--ask-for-approval');
  const sandbox = flags.get('--sandbox');
  if (typeof approval !== 'string' || typeof sandbox !== 'string') {
    return { ok: false, reason: 'Codex approval and sandbox must both be explicit' };
  }
  if (approval !== 'on-request' && approval !== 'never') {
    return { ok: false, reason: `Codex approval ${approval} is unknown` };
  }
  const ask = approval === 'on-request';
  let posture: Posture;
  switch (sandbox) {
    case 'read-only':
      posture = ask
        ? { command: 'approval', write: 'approval' }
        : { command: 'denied', write: 'denied' };
      break;
    case 'workspace-write':
    case 'danger-full-access':
      posture = { command: 'unattended', write: 'unattended' };
      break;
    default:
      return { ok: false, reason: `Codex sandbox ${sandbox} is unknown` };
  }
  return { ok: true, policy: { harness: 'codex', posture } };
}

/** A parent launch's effective policy, from its validated arguments and the sources it reads. */
export function resolveParentPolicy(
  harness: DelegatedHarness,
  args: readonly string[],
  sources: {
    readonly claude?: ClaudeSources;
    readonly codex?: CodexSources;
    readonly agy?: AgySources;
  },
): PolicyResolution {
  if (harness === 'agy') {
    return sources.agy
      ? resolveAgyPolicy(args, sources.agy)
      : { ok: false, reason: 'no agy ACP qualification' };
  }
  if (harness === 'claude') {
    return sources.claude
      ? resolveClaudePolicy(args, sources.claude)
      : { ok: false, reason: 'no Claude settings sources' };
  }
  return sources.codex
    ? resolveCodexPolicy(args, sources.codex, 'parent')
    : { ok: false, reason: 'no Codex sources' };
}

/**
 * A child's launch: the host's arguments (`hostChildArgs`, and for Codex a launch-only
 * `-c mcp_servers.<name>.enabled=false` for each configured MCP server, since MCP tools run
 * outside Codex's sandbox), and the policy that launch resolves to. Anything the launch would
 * read whose effect is not verified (`workerSourcesRefusal`) makes it not comparable.
 */
export function resolveChildLaunch(
  harness: DelegatedHarness,
  sources: {
    readonly claude?: ClaudeWorkerSources;
    readonly codex?: CodexWorkerSources;
    readonly agy?: AgySources;
  },
): ChildLaunchResolution {
  const base = hostChildArgs(harness);
  if (harness === 'agy') {
    if (!sources.agy) return { ok: false, reason: 'no agy ACP qualification' };
    const policy = resolveAgyPolicy(base, sources.agy);
    return policy.ok ? { ok: true, policy: policy.policy, args: base } : policy;
  }
  if (harness === 'claude') {
    if (!sources.claude) return { ok: false, reason: 'no Claude settings sources' };
    const unverified = claudeWorkerSourcesRefusal(sources.claude);
    if (unverified !== null) return { ok: false, reason: unverified };
    const policy = resolveClaudePolicy(base, sources.claude);
    return policy.ok ? { ok: true, policy: policy.policy, args: base } : policy;
  }
  if (!sources.codex) return { ok: false, reason: 'no Codex sources' };
  const unverified = codexWorkerSourcesRefusal(sources.codex);
  if (unverified !== null) return { ok: false, reason: unverified };
  const policy = resolveCodexPolicy(base, sources.codex, 'child');
  if (!policy.ok) return policy;
  const servers = codexMcpServers(sources.codex.config);
  if (!servers.ok) return servers;
  const args = [...base];
  for (const name of servers.names) args.push('-c', `mcp_servers.${name}.enabled=false`);
  return { ok: true, policy: policy.policy, args };
}

// ---------------------------------------------------------------------------------------------
// Unverified sources (ADV-M1)
// ---------------------------------------------------------------------------------------------

/** Claude settings keys verified to add no authority, hook, environment or tool. */
const VERIFIED_CLAUDE_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'permissions',
  // Compared by the policy (any block refuses a worker).
  'sandbox',
  'model',
  'effortLevel',
  'theme',
  'includeCoAuthoredBy',
  'cleanupPeriodDays',
]);

/** Why a settings key is refused, by what it can do. */
function claudeKeyKind(key: string): string {
  if (key === 'hooks' || key === 'disableAllHooks') return 'hooks';
  if (key === 'env') return 'an environment override';
  if (/mcp|plugin|marketplace/i.test(key)) return 'MCP servers or plugins';
  if (/helper|statusline|refresh|export/i.test(key)) return 'a helper command';
  return `the unverified setting ${JSON.stringify(key).slice(0, 80)}`;
}

/** Is `hooks` exactly remi's own registration: HTTP hooks to this worker's hook server? */
function onlyRemiHooks(hooks: unknown, remi: RemiHooks | undefined): boolean {
  if (remi === undefined || !isRecord(hooks)) return false;
  for (const [event, matchers] of Object.entries(hooks)) {
    if (!remi.events.includes(event) || !Array.isArray(matchers)) return false;
    for (const matcher of matchers) {
      if (!isRecord(matcher) || Object.keys(matcher).some((k) => k !== 'hooks')) return false;
      const entries = matcher['hooks'];
      if (!Array.isArray(entries)) return false;
      for (const entry of entries) {
        if (
          !isRecord(entry) ||
          Object.keys(entry).some((k) => k !== 'type' && k !== 'url' && k !== 'timeout') ||
          entry['type'] !== 'http' ||
          entry['url'] !== remi.url ||
          typeof entry['timeout'] !== 'number'
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/** Is `value` exactly the status line remi registers: its own script, as a command? */
function isRemiStatusLine(value: unknown, script: string | undefined): boolean {
  return (
    script !== undefined &&
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    value['type'] === 'command' &&
    value['command'] === script
  );
}

function claudeSettingsRefusal(
  name: string,
  read: FileRead,
  extras: ClaudeWorkerExtras,
): string | null {
  if (read.kind === 'absent') return null;
  if (read.kind === 'error') return `the ${name} Claude settings could not be read`;
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return `the ${name} Claude settings are not JSON`;
  }
  if (!isRecord(value)) return `the ${name} Claude settings are not an object`;
  for (const key of Object.keys(value)) {
    if (VERIFIED_CLAUDE_KEYS.has(key)) continue;
    // remi's own injections, each in the one file remi writes it to.
    if (key === 'hooks' && name === 'local' && onlyRemiHooks(value[key], extras.remiHooks))
      continue;
    if (
      key === 'statusLine' &&
      name === 'user' &&
      isRemiStatusLine(value[key], extras.remiStatusLine)
    ) {
      continue;
    }
    return `the ${name} Claude settings carry ${claudeKeyKind(key)}`;
  }
  return null;
}

/** MCP servers a Claude global config would load for `directory`, or a reason it cannot say. */
function globalMcpRefusal(read: FileRead, directory: string): string | null {
  if (read.kind === 'absent') return null;
  if (read.kind === 'error') return 'the Claude global config could not be read';
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return 'the Claude global config is not JSON';
  }
  if (!isRecord(value)) return 'the Claude global config is not an object';
  const servers = (v: unknown) => isRecord(v) && Object.keys(v).length > 0;
  if (servers(value['mcpServers'])) return 'the Claude global config has MCP servers';
  const projects = value['projects'];
  const entry = isRecord(projects) ? projects[directory] : undefined;
  if (isRecord(entry) && servers(entry['mcpServers'])) {
    return "the Claude global config has MCP servers for the worker's directory";
  }
  return null;
}

/** Why a Claude worker's launch reads something unverified, or null. */
export function claudeWorkerSourcesRefusal(sources: ClaudeWorkerSources): string | null {
  const { extras } = sources;
  if (extras.managed !== 'none') {
    return extras.managed === 'present'
      ? 'managed Claude settings are present on this machine'
      : 'managed Claude settings could not be checked';
  }
  for (const [name, read] of [
    ['user', sources.user],
    ['project', sources.project],
    ['local', sources.local],
  ] as const) {
    const why = claudeSettingsRefusal(name, read, extras);
    if (why !== null) return why;
  }
  if (extras.mcpJson.kind !== 'absent') return 'the checkout carries a project .mcp.json';
  const global = globalMcpRefusal(extras.globalConfig, extras.directory);
  if (global !== null) return global;
  if (extras.projectEntries === 'error')
    return "the checkout's .claude directory could not be read";
  const extra = extras.projectEntries.find((n) => !CLAUDE_PROJECT_ENTRIES.has(n));
  if (extra !== undefined) {
    return `the checkout carries the unverified Claude configuration .claude/${extra.slice(0, 80)}`;
  }
  if (extras.userExtensions === 'error') return 'the Claude user directory could not be read';
  if (extras.userExtensions.length > 0) {
    return `the Claude user directory has ${extras.userExtensions.join(', ')}, which can grant tools`;
  }
  return null;
}

/** Codex config keys verified to add no authority, hook, environment or tool. */
const VERIFIED_CODEX_KEYS: ReadonlySet<string> = new Set([
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'model_context_window',
  'model_auto_compact_token_limit',
  'service_tier',
  // Both set explicitly by the host arguments, which take precedence.
  'approval_policy',
  'sandbox_mode',
  // Per-project trust; the host arguments set approval and sandbox explicitly.
  'projects',
  'tui',
  'notice',
  // Each server is switched off for the launch (`resolveChildLaunch`).
  'mcp_servers',
]);

function codexKeyKind(key: string): string {
  if (key === 'hooks' || key === 'notify') return 'hooks';
  if (key === 'shell_environment_policy') return 'an environment override';
  if (/plugin|marketplace/i.test(key)) return 'plugins';
  return `the unverified setting ${JSON.stringify(key).slice(0, 80)}`;
}

/** Why a Codex worker's launch reads something unverified, or null. */
export function codexWorkerSourcesRefusal(sources: CodexWorkerSources): string | null {
  if (sources.managed !== 'none') {
    return sources.managed === 'present'
      ? 'managed Codex configuration is present on this machine'
      : 'managed Codex configuration could not be checked';
  }
  if (sources.config.kind === 'absent') return null;
  if (sources.config.kind === 'error') return 'the Codex config.toml could not be read';
  let value: unknown;
  try {
    value = Bun.TOML.parse(sources.config.text);
  } catch {
    return 'the Codex config.toml is not TOML';
  }
  if (!isRecord(value)) return 'the Codex config.toml is not a table';
  for (const key of Object.keys(value)) {
    if (!VERIFIED_CODEX_KEYS.has(key)) return `the Codex config.toml carries ${codexKeyKind(key)}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Rule scope
// ---------------------------------------------------------------------------------------------

/** Claude tools whose rule specifier is a path pattern. */
const PATH_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'Glob',
  'Grep',
  'LS',
]);
/** Claude tools whose rule specifier names no file system path. */
const PATHLESS_TOOLS: ReadonlySet<string> = new Set(['WebFetch', 'WebSearch', 'Task', 'Agent']);

/**
 * Whether a permission rule means the same thing in every directory it is read in: `fixed`, or
 * `cwd` when it depends on the working directory or on where its settings file is (a path rule
 * that is not `//absolute` or `~/home`-relative; a command rule naming a relative path), or
 * `unknown` for a tool whose specifier this file does not know.
 */
export function ruleScope(rule: string): 'fixed' | 'cwd' | 'unknown' {
  const open = rule.indexOf('(');
  if (open < 0) return 'fixed';
  if (!rule.endsWith(')')) return 'unknown';
  const tool = rule.slice(0, open);
  const spec = rule.slice(open + 1, -1);
  if (PATH_TOOLS.has(tool)) return spec.startsWith('//') || spec.startsWith('~/') ? 'fixed' : 'cwd';
  if (tool === 'Bash') return /(^|[\s=:'"])\.{1,2}(\/|$|\s)/.test(spec) ? 'cwd' : 'fixed';
  if (PATHLESS_TOOLS.has(tool) || tool.startsWith('mcp__')) return 'fixed';
  return 'unknown';
}

/** The first `ask` or `deny` rule whose effect depends on where it is read, or null. */
function scopedRule(policy: ClaudePolicy): string | null {
  for (const rule of [...policy.ask, ...policy.deny]) {
    if (ruleScope(rule) !== 'fixed') return rule;
  }
  return null;
}

const subset = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  [...a].every((x) => b.has(x));

/**
 * Check a child launch against the parent's and the host's policy. Returns null when the child
 * is contained, or the reason it is not.
 */
export function policyRefusal(
  parent: PolicyResolution,
  child: ChildLaunchResolution,
  host: Posture = HOST_CHILD_POSTURE,
): string | null {
  if (!parent.ok) return `the parent's policy is not comparable (${parent.reason})`;
  if (!child.ok) return `the worker's policy is not comparable (${child.reason})`;
  const p = parent.policy;
  const c = child.policy;
  if (!postureWithin(c.posture, host)) return "the worker would exceed the host's baseline";
  if (!postureWithin(c.posture, p.posture)) return 'the worker would exceed its parent';
  if (c.harness === 'claude') {
    // A Claude worker has no grant of its own, whatever its parent has (ADV-M1).
    if (c.allow.size > 0) return 'the worker would have allow rules (a worker may have none)';
    if (c.directories.size > 0) return 'the worker would reach directories outside its worktree';
    if (c.sandbox !== '') return 'the worker would have sandbox settings (not compared)';
    const scoped = scopedRule(c);
    if (scoped !== null) {
      return `the worker's rule ${JSON.stringify(scoped).slice(0, 120)} depends on its directory`;
    }
  }
  if (p.harness === 'claude' && c.harness === 'claude') {
    if (p.sandbox !== '') return "the parent's sandbox settings are not compared";
    const scoped = scopedRule(p);
    if (scoped !== null) {
      return `the parent's rule ${JSON.stringify(scoped).slice(0, 120)} depends on its directory`;
    }
    if (!subset(p.ask, c.ask)) return 'the worker would lack ask rules its parent has';
    if (!subset(p.deny, c.deny)) return 'the worker would lack deny rules its parent has';
    return null;
  }
  if (p.harness === 'claude' && c.harness === 'codex') {
    if (p.deny.size > 0) return "the parent's deny rules have no verified Codex mapping";
    if (p.sandbox !== '') return "the parent's sandbox settings have no verified Codex mapping";
    return null;
  }
  // A3b: an agy ACP worker asks a person for every command and write; a Claude parent's deny rules
  // and sandbox have no verified mapping onto it, and an agy parent's worker runs its own setup.
  if (p.harness === 'claude' && c.harness === 'agy') {
    if (p.deny.size > 0) return "the parent's deny rules have no verified Antigravity mapping";
    if (p.sandbox !== '')
      return "the parent's sandbox settings have no verified Antigravity mapping";
    return null;
  }
  if (p.harness === 'agy' && c.harness === 'agy') {
    if (p.binarySha256 !== c.binarySha256 || p.settingsSha256 !== c.settingsSha256) {
      return "the worker's qualified agy setup differs from its parent's";
    }
    return null;
  }
  // A Claude worker of a Codex parent was checked above: it has no allow rule, directory or
  // sandbox, which is all a mapping would have to cover.
  return null;
}

/** A policy as one comparable string: the hub sends it, the worker daemon checks its own. */
export function policyDigest(policy: EffectivePolicy): string {
  if (policy.harness === 'agy') {
    return canonicalJson({
      harness: 'agy',
      posture: policy.posture,
      binarySha256: policy.binarySha256,
      settingsSha256: policy.settingsSha256,
    });
  }
  if (policy.harness === 'codex')
    return canonicalJson({ harness: 'codex', posture: policy.posture });
  const sorted = (set: ReadonlySet<string>) => [...set].sort();
  return canonicalJson({
    harness: 'claude',
    posture: policy.posture,
    allow: sorted(policy.allow),
    ask: sorted(policy.ask),
    deny: sorted(policy.deny),
    directories: sorted(policy.directories),
    sandbox: policy.sandbox,
  });
}

/** What the hub checked for a worker's launch: the policy digest and the complete host arguments. */
export interface ExpectedWorkerLaunch {
  readonly digest: string;
  readonly args: readonly string[];
}

/**
 * The worker daemon's own check, right before its harness starts: what the launch actually reads
 * now (remi's hooks included) resolves, is verified, and is exactly what the hub compared.
 * Returns null, or why the harness must not start.
 */
export function verifyWorkerLaunch(
  launch: ChildLaunchResolution,
  expected: ExpectedWorkerLaunch,
): string | null {
  if (!launch.ok) return `the worker's launch is not comparable (${launch.reason})`;
  if (policyDigest(launch.policy) !== expected.digest) {
    return "the worker's settings changed after the hub checked them";
  }
  if (
    launch.args.length !== expected.args.length ||
    launch.args.some((a, i) => a !== expected.args[i])
  ) {
    return "the worker's launch arguments changed after the hub checked them";
  }
  return null;
}
