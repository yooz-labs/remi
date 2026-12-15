/**
 * Posture containment for delegated workers (M1): a child may never act with more authority than
 * its parent or the host's baseline.
 *
 * Two action classes are compared, each on one ladder in order of increasing authority:
 * `denied` < `approval` (a human approves each effect) < `unattended`.
 * - `command`: running a shell command with effects (reads that a harness runs on its own are
 *   not compared: every supported posture allows them).
 * - `write`: changing files.
 *
 * The child's posture is never chosen by the parent: the host selects it (`HOST_CHILD_POSTURE`,
 * with the launch arguments in `hostChildArgs`), and those arguments override any harness
 * config default. A parent's posture is resolved from its validated launch arguments plus the
 * config that can still change it (Claude's `permissions.defaultMode`, and permission rules in a
 * local settings file a fresh worktree would not carry). Anything this file cannot map to the
 * ladder (an unknown mode, a flag that changes permissions, a Codex launch that leaves approval
 * or sandbox to its config) is `unknown`, and an unknown posture refuses the spawn: there is no
 * guess.
 *
 * The cross-harness mapping is the table below; `M1` evidence records the live check of each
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

export type PostureResolution =
  | { readonly ok: true; readonly posture: Posture }
  | { readonly ok: false; readonly reason: string };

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

/**
 * Check a child launch against the parent's and the host's posture. Returns null when the child
 * is contained, or the reason it is not.
 */
export function containmentRefusal(
  parent: PostureResolution,
  child: Posture,
  host: Posture = HOST_CHILD_POSTURE,
): string | null {
  if (!parent.ok) return `the parent's posture is not comparable (${parent.reason})`;
  if (!postureWithin(child, host)) return "the worker would exceed the host's baseline";
  if (!postureWithin(child, parent.posture)) return 'the worker would exceed its parent';
  return null;
}

const CLAUDE_MODES: Record<string, Posture | undefined> = {
  default: { command: 'approval', write: 'approval' },
  acceptEdits: { command: 'approval', write: 'unattended' },
  bypassPermissions: { command: 'unattended', write: 'unattended' },
  plan: { command: 'denied', write: 'denied' },
};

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

/**
 * Split launch arguments into flag/value pairs from the allowlist, or a reason. `--flag=value`
 * is read as the flag and its value. A positional word (a prompt) or an unknown flag is refused.
 */
export function parseParentArgs(
  harness: DelegatedHarness,
  args: readonly string[],
): { ok: true; flags: Map<string, string | true> } | { ok: false; reason: string } {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    let token = args[i] as string;
    let value: string | undefined;
    const eq = token.indexOf('=');
    if (token.startsWith('--') && eq > 0) {
      value = token.slice(eq + 1);
      token = token.slice(0, eq);
    }
    if (!PARENT_ARG_ALLOWLIST[harness].has(token)) {
      return { ok: false, reason: `${harness} launch argument not supported for delegation` };
    }
    if (VALUED.has(token)) {
      if (value === undefined) {
        value = args[i + 1];
        i++;
      }
      if (value === undefined || value.startsWith('-') || value.length === 0) {
        return { ok: false, reason: `${token} needs a value` };
      }
      if (flags.has(token)) return { ok: false, reason: `${token} given twice` };
      flags.set(token, value);
    } else {
      if (value !== undefined) return { ok: false, reason: `${token} takes no value` };
      flags.set(token, true);
    }
  }
  return { ok: true, flags };
}

function readJson(file: string): { found: boolean; value?: unknown; error?: true } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { found: false };
    return { found: true, error: true };
  }
  try {
    return { found: true, value: JSON.parse(text) };
  } catch {
    return { found: true, error: true };
  }
}

function permissionsOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const p = (value as Record<string, unknown>)['permissions'];
  return p && typeof p === 'object' ? (p as Record<string, unknown>) : undefined;
}

export interface ClaudeSettingsSources {
  /** Claude's user config directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  readonly userDir: string;
  /** The parent's working directory. */
  readonly projectDir: string;
}

export function claudeSettingsSources(
  projectDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeSettingsSources {
  return {
    userDir: env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude'),
    projectDir,
  };
}

/**
 * Claude's effective posture for a launch: an explicit `--dangerously-skip-permissions` or
 * `--permission-mode`, else `permissions.defaultMode` from the most specific settings file that
 * sets one (local project, project, user), else `default`. A settings file that cannot be read
 * or parsed, an unknown mode, or `permissions.deny`/`ask` rules in the parent's untracked local
 * settings (a fresh worktree would not carry them, so the worker would lose a restriction) is
 * not comparable.
 */
export function resolveClaudePosture(
  args: readonly string[],
  sources: ClaudeSettingsSources,
): PostureResolution {
  const parsed = parseParentArgs('claude', args);
  if (!parsed.ok) return parsed;
  const files = [
    path.join(sources.projectDir, '.claude', 'settings.local.json'),
    path.join(sources.projectDir, '.claude', 'settings.json'),
    path.join(sources.userDir, 'settings.json'),
  ];
  let configured: string | undefined;
  for (const [index, file] of files.entries()) {
    const read = readJson(file);
    if (read.error) return { ok: false, reason: 'a Claude settings file could not be read' };
    const permissions = permissionsOf(read.value);
    if (index === 0 && permissions) {
      for (const key of ['deny', 'ask']) {
        const rules = permissions[key];
        if (Array.isArray(rules) && rules.length > 0) {
          return { ok: false, reason: `local settings carry permissions.${key} rules` };
        }
      }
    }
    const mode = permissions?.['defaultMode'];
    if (configured === undefined && mode !== undefined) {
      if (typeof mode !== 'string') return { ok: false, reason: 'defaultMode is not text' };
      configured = mode;
    }
  }
  if (parsed.flags.has('--dangerously-skip-permissions')) {
    return { ok: true, posture: CLAUDE_MODES['bypassPermissions'] as Posture };
  }
  const explicit = parsed.flags.get('--permission-mode');
  const mode = typeof explicit === 'string' ? explicit : (configured ?? 'default');
  const posture = CLAUDE_MODES[mode];
  return posture ? { ok: true, posture } : { ok: false, reason: `Claude mode ${mode} is unknown` };
}

/**
 * Codex's effective posture: `--dangerously-bypass-approvals-and-sandbox`/`--yolo`, or BOTH an
 * explicit approval policy and sandbox. A launch that leaves either to `config.toml` is not
 * comparable (a profile or the config could make it anything).
 */
export function resolveCodexPosture(args: readonly string[]): PostureResolution {
  const parsed = parseParentArgs('codex', args);
  if (!parsed.ok) return parsed;
  const { flags } = parsed;
  if (flags.has('--dangerously-bypass-approvals-and-sandbox') || flags.has('--yolo')) {
    return { ok: true, posture: { command: 'unattended', write: 'unattended' } };
  }
  const approval = flags.get('-a') ?? flags.get('--ask-for-approval');
  const sandbox = flags.get('-s') ?? flags.get('--sandbox');
  if (typeof approval !== 'string' || typeof sandbox !== 'string') {
    return { ok: false, reason: 'Codex approval and sandbox must both be explicit' };
  }
  if (approval !== 'on-request' && approval !== 'never') {
    return { ok: false, reason: `Codex approval ${approval} is unknown` };
  }
  const ask = approval === 'on-request';
  switch (sandbox) {
    case 'read-only':
      return {
        ok: true,
        posture: ask
          ? { command: 'approval', write: 'approval' }
          : { command: 'denied', write: 'denied' },
      };
    case 'workspace-write':
      return { ok: true, posture: { command: 'unattended', write: 'unattended' } };
    case 'danger-full-access':
      return { ok: true, posture: { command: 'unattended', write: 'unattended' } };
    default:
      return { ok: false, reason: `Codex sandbox ${sandbox} is unknown` };
  }
}

export function resolveParentPosture(
  harness: DelegatedHarness,
  args: readonly string[],
  projectDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): PostureResolution {
  return harness === 'claude'
    ? resolveClaudePosture(args, claudeSettingsSources(projectDir, env))
    : resolveCodexPosture(args);
}
