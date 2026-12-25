/**
 * Local interactive launch validation and the remote argument allowlist for
 * Claude (#1179, #1165 B). The remote allowlist limits what a
 * `create_session_request` may add to the `claude` command line. Loopback
 * clients and capability-token holders skip authentication, so unvalidated
 * arguments would be a remote privilege boundary (`--dangerously-skip-permissions`,
 * `--settings`, `--mcp-config`, `--add-dir` and `--append-system-prompt` among them).
 *
 * Default deny. Allowed, each slot at most once: `--resume <uuid>` or `-r <uuid>`
 * (the UUID comes out lowercase), `--fork-session` only beside a `--resume <uuid>`, and
 * `--model <name>` with a name of `[A-Za-z0-9._:\[\]-]{1,64}` that does not start with a
 * hyphen (the issue's pattern allows one, which would let a flag stand in as the value).
 * At most 16 arguments of at most 256 characters, none containing NUL. Total over any
 * input: what is not an array of strings is a refusal, never a throw, because the daemon
 * feeds it parsed wire JSON.
 *
 * `--continue` and `-c` are refused, amending #1165 B's list (ADR 0033, Phase 5 review):
 * Claude's launch injects `--session-id` for a session with none of its own
 * (`claude-binding.ts`), Claude Code very likely rejects `--session-id` beside
 * `--continue` unless `--fork-session` is given, and that is unverified, so it fails
 * closed. A remote request resumes a session by id. `--fork-session` with no resume is
 * refused for the same reason (the launch would inject `--session-id` beside it).
 * Claude's launch adds `--session-id` and `-n` itself, so neither is allowed.
 *
 * `--resume` through a hub spawns a child daemon that passes the arguments on (#1179).
 * LV-4 (live, Claude Code 2.1.289) ran it: the spawn and `--resume <id>` work, and a session
 * started with `--permission-mode acceptEdits` came back in that mode when resumed through the
 * hub, whose child's arguments named no mode: Claude restores the session's earlier mode on
 * resume (`bypassPermissions` was not tried). A `resume_session_request` to a hub starts the same
 * child with these arguments (#1129). That a real Claude's binding and hooks behave in a resumed
 * child has not been seen live.
 *
 * The local check also runs at session construction. The remote allowlist is
 * registered by `cli.ts` in `HarnessRegistry`.
 */

import type { SessionChoiceSelection } from '@remi/shared';
import { applyModelSelection } from './model-args.ts';
import type { RemoteArgsResult } from './registry.ts';

const NON_INTERACTIVE_FLAGS = new Set([
  '-p',
  '--print',
  '--input-format',
  '--output-format',
  '--json-schema',
  '--permission-prompts',
  '--bg',
  '--background',
]);
const WORKTREE_FLAGS = new Set(['-w', '--worktree', '--tmux']);
/**
 * Non-interactive / utility Claude CLI subcommands (`claude --help`, Claude Code 2.1.354,
 * plus historical `config` and `migrate-installer`). Refused when given as the first
 * positional argument, including immediately after `--` (verified live on Claude Code
 * 2.1.354: `claude --session-id <id> -- auth status` still dispatches the `auth`
 * subcommand and exits).
 */
const NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'accept-program',
  'agents',
  'attach',
  'auth',
  'auto-mode',
  'config',
  'doctor',
  'gateway',
  'import',
  'install',
  'kill',
  'logs',
  'mcp',
  'migrate-installer',
  'plugin',
  'plugins',
  'purge',
  'respawn',
  'rm',
  'setup-token',
  'stop',
  'ultrareview',
  'update',
  'upgrade',
]);
/** Claude CLI options that consume one separate following token as their value. */
const SINGLE_VALUE_LOCAL_FLAGS = new Set([
  '--agent',
  '--agents',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--autocompact',
  '--debug-file',
  '--effort',
  '--environment',
  '--fallback-model',
  '--max-budget-usd',
  '--model',
  '-n',
  '--name',
  '--permission-mode',
  '--plugin-dir',
  '--plugin-url',
  '--remote-control-session-name-prefix',
  '--session-id',
  '--setting-sources',
  '--settings',
  '--system-prompt',
  '--system-prompt-file',
  '--system-prompt-snapshot',
]);
/** Claude CLI options that optionally consume one following non-flag token. */
const OPTIONAL_VALUE_LOCAL_FLAGS = new Set([
  '--cloud',
  '-d',
  '--debug',
  '--from-pr',
  '--prompt-suggestions',
  '--remote-control',
  '-r',
  '--resume',
  '--teleport',
]);
/** Claude CLI variadic options (`<args...>`) that consume following non-flag tokens. */
const VARIADIC_LOCAL_FLAGS = new Set([
  '--add-dir',
  '--allowedTools',
  '--allowed-tools',
  '--betas',
  '--disallowedTools',
  '--disallowed-tools',
  '--file',
  '--mcp-config',
  '--tools',
]);

function looksLikeFlag(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

type ClaudeLocalArgsResult =
  | { readonly ok: true; readonly args: string[] }
  | { readonly ok: false; readonly error: string };

export function validateClaudeLocalArgs(args: readonly string[]): ClaudeLocalArgsResult {
  if (args.some((arg) => arg.includes('\0'))) {
    return { ok: false, error: 'Claude arguments must not contain NUL.' };
  }
  let sawPositional = false;
  let inVariadicOption = false;
  let afterSeparator = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (!afterSeparator && token === '--') {
      afterSeparator = true;
      inVariadicOption = false;
      continue;
    }
    if (!afterSeparator && looksLikeFlag(token)) {
      inVariadicOption = false;
      const eq = token.indexOf('=');
      const flag = eq === -1 ? token : token.slice(0, eq);
      if (NON_INTERACTIVE_FLAGS.has(flag)) {
        return {
          ok: false,
          error: `remi claude refuses ${flag}: Remi wraps interactive Claude sessions only. Run claude directly for print or background mode.`,
        };
      }
      if (WORKTREE_FLAGS.has(flag)) {
        return {
          ok: false,
          error: `remi claude refuses ${flag}: the user or Remi manages git worktrees. Create or open your worktree first, then launch remi there.`,
        };
      }
      if (eq === -1) {
        if (SINGLE_VALUE_LOCAL_FLAGS.has(flag) || OPTIONAL_VALUE_LOCAL_FLAGS.has(flag)) {
          const next = args[i + 1];
          if (next !== undefined && next !== '--' && !looksLikeFlag(next)) {
            i++;
          }
        } else if (VARIADIC_LOCAL_FLAGS.has(flag)) {
          inVariadicOption = true;
        }
      }
      continue;
    }
    if (!afterSeparator && inVariadicOption) continue;
    if (!sawPositional) {
      if (NON_INTERACTIVE_SUBCOMMANDS.has(token)) {
        return {
          ok: false,
          error: `remi claude refuses ${token}: Remi wraps interactive Claude sessions only. Run \`claude ${token}\` directly outside Remi (or rephrase if you meant an interactive prompt).`,
        };
      }
      sawPositional = true;
    }
    if (afterSeparator) break;
  }
  return { ok: true, args: [...args] };
}

export function claudeArgsWithSelection(
  args: readonly string[],
  selection: SessionChoiceSelection | undefined,
): string[] {
  return applyModelSelection(args, selection, SINGLE_VALUE_LOCAL_FLAGS);
}

export class ClaudeLaunchRefusal extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2,
  ) {
    super(message);
    this.name = 'ClaudeLaunchRefusal';
  }
}

export function claudeLaunchRefusal(error: unknown): { message: string; exitCode: 1 | 2 } | null {
  return error instanceof ClaudeLaunchRefusal
    ? { message: error.message, exitCode: error.exitCode }
    : null;
}

const MAX_ARGS = 16;
const MAX_ARG_LENGTH = 256;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refuse = (error: string): RemoteArgsResult => ({ ok: false, error });

export function validateClaudeRemoteArgs(args: unknown): RemoteArgsResult {
  if (!Array.isArray(args)) return refuse('claude arguments must be an array');
  if (args.length > MAX_ARGS) return refuse(`claude arguments: at most ${MAX_ARGS} are allowed`);
  for (const arg of args) {
    if (typeof arg !== 'string') return refuse('claude arguments must be strings');
    if (arg.length > MAX_ARG_LENGTH) {
      return refuse(`claude arguments: at most ${MAX_ARG_LENGTH} characters each`);
    }
    if (arg.includes('\0')) return refuse('claude arguments must not contain NUL');
  }
  const tokens = args as readonly string[];

  const seen = new Set<string>();
  const out: string[] = [];
  /** The session a `--resume` names, for the hub's held-session check (#1204 round 2, P10). */
  let resumeId: string | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const value = tokens[i + 1];
    let slot: string;
    let takesValue = false;
    switch (token) {
      case '--resume':
      case '-r':
        slot = 'resume';
        takesValue = true;
        if (value === undefined || !UUID_PATTERN.test(value)) {
          return refuse(`claude arguments: ${token} needs a session id (a UUID)`);
        }
        break;
      case '--continue':
      case '-c':
        return refuse(
          `claude arguments: ${token} is not allowed; a remote request resumes a session by its id (--resume <uuid>)`,
        );
      case '--fork-session':
        slot = 'fork';
        break;
      case '--model':
        slot = 'model';
        takesValue = true;
        if (value === undefined || !MODEL_PATTERN.test(value)) {
          return refuse('claude arguments: --model needs a model name');
        }
        break;
      default:
        return refuse(`claude arguments: ${JSON.stringify(token)} is not allowed`);
    }
    if (seen.has(slot)) return refuse(`claude arguments: ${slot} given twice`);
    seen.add(slot);
    out.push(token);
    if (takesValue) {
      // A UUID is lowercase on the way out, whatever case it came in.
      const shown = slot === 'resume' ? (value as string).toLowerCase() : (value as string);
      if (slot === 'resume') resumeId = shown;
      out.push(shown);
      i++;
    }
  }
  if (seen.has('fork') && !seen.has('resume')) {
    return refuse('claude arguments: --fork-session needs --resume <uuid>');
  }
  return { ok: true, args: out, resumeThreadId: resumeId };
}
