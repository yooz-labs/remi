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
 * A child's mode must be at or below both the parent's and the host baseline. Rules are compared
 * as sets: a Claude child's `allow` rules and extra directories must be within its parent's, its
 * `ask` and `deny` rules must include the parent's, and its sandbox block must equal the parent's.
 * Across harnesses there is no verified rule mapping, so the side that would need one must have
 * none: a Codex child needs a Claude parent with no `deny` rules and no sandbox block (and, as
 * always, a Codex home with no allowing rule); a Claude child of a Codex parent needs no `allow`
 * rules, extra directories or sandbox block.
 *
 * The child's launch is the host's (`hostChildArgs`, plus a launch-only `-c
 * mcp_servers.<name>.enabled=false` for every MCP server a Codex worker's home configures), so
 * the parent never chooses it. Not compared, and so the same for parent and child only when they
 * read the same files: hooks, `env` and MCP servers in Claude settings, and managed settings.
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
export type DelegatedHarness = 'claude' | 'codex';

const RANK: Record<PostureLevel, number> = { denied: 0, approval: 1, unattended: 2 };
const CLASSES: readonly ActionClass[] = ['command', 'write'];

/** The host's baseline for any delegated worker, and the posture it launches every child with. */
export const HOST_CHILD_POSTURE: Posture = { command: 'approval', write: 'approval' };

/** The host-selected launch arguments that put a child at `HOST_CHILD_POSTURE`. */
export function hostChildArgs(harness: DelegatedHarness): readonly string[] {
  return harness === 'claude'
    ? ['--permission-mode', 'default']
    : ['--ask-for-approval', 'on-request', '--sandbox', 'read-only'];
}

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

export type EffectivePolicy = ClaudePolicy | CodexPolicy;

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
  sources: { readonly claude?: ClaudeSources; readonly codex?: CodexSources },
): PolicyResolution {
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
 * outside Codex's sandbox), and the policy that launch resolves to.
 */
export function resolveChildLaunch(
  harness: DelegatedHarness,
  sources: { readonly claude?: ClaudeSources; readonly codex?: CodexSources },
): ChildLaunchResolution {
  const base = hostChildArgs(harness);
  if (harness === 'claude') {
    if (!sources.claude) return { ok: false, reason: 'no Claude settings sources' };
    const policy = resolveClaudePolicy(base, sources.claude);
    return policy.ok ? { ok: true, policy: policy.policy, args: base } : policy;
  }
  if (!sources.codex) return { ok: false, reason: 'no Codex sources' };
  const policy = resolveCodexPolicy(base, sources.codex, 'child');
  if (!policy.ok) return policy;
  const servers = codexMcpServers(sources.codex.config);
  if (!servers.ok) return servers;
  const args = [...base];
  for (const name of servers.names) args.push('-c', `mcp_servers.${name}.enabled=false`);
  return { ok: true, policy: policy.policy, args };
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
  if (p.harness === 'claude' && c.harness === 'claude') {
    if (!subset(c.allow, p.allow)) return 'the worker would have allow rules its parent lacks';
    if (!subset(p.ask, c.ask)) return 'the worker would lack ask rules its parent has';
    if (!subset(p.deny, c.deny)) return 'the worker would lack deny rules its parent has';
    if (!subset(c.directories, p.directories)) {
      return 'the worker would reach directories its parent cannot';
    }
    if (c.sandbox !== p.sandbox) return "the worker's sandbox settings differ from its parent's";
    return null;
  }
  if (p.harness === 'claude' && c.harness === 'codex') {
    if (p.deny.size > 0) return "the parent's deny rules have no verified Codex mapping";
    if (p.sandbox !== '') return "the parent's sandbox settings have no verified Codex mapping";
    return null;
  }
  if (p.harness === 'codex' && c.harness === 'claude') {
    if (c.allow.size > 0 || c.directories.size > 0 || c.sandbox !== '') {
      return "the worker's Claude rules have no verified Codex mapping";
    }
    return null;
  }
  return null;
}
