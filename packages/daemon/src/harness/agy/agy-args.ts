/**
 * Argument and working-directory validation for `remi agy` / `remi --agy`
 * (Card A1): default-deny allowlist of interactive PTY flags verified against
 * `agy 1.5.28`.
 */

import * as fs from 'node:fs';

export type AgyArgsResult =
  | {
      readonly ok: true;
      readonly args: string[];
      readonly resumeConversationId: string | null;
      /** Last-wins normalized `--mode` value when explicitly supplied, else `null`. */
      readonly mode: string | null;
      /** True when `--dangerously-skip-permissions` was passed. */
      readonly dangerouslySkipPermissions: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** Structural match for `RemoteArgsResult` (`harness/registry.ts`), keeping `harness/agy/` boundary-clean. */
export type AgyRemoteArgsResult =
  | {
      readonly ok: true;
      readonly args: string[];
      readonly resumeThreadId: string | null;
    }
  | { readonly ok: false; readonly error: string };

/** Lowercase-normalized UUID shape for `agy --conversation` / `-r` / `--resume`. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALUED_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--model',
  '--effort',
  '--mode',
  '--agent',
  '--conversation',
  '--resume',
  '--add-dir',
  '--project',
  '--prompt-interactive',
  '--log-file',
]);

const RESUME_LONG_FLAGS: ReadonlySet<string> = new Set(['--conversation', '--resume']);

const BOOLEAN_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--continue',
  '--sandbox',
  '--dangerously-skip-permissions',
  '--new-project',
  '--disable-slash-commands',
  '--help',
]);

const BOOLEAN_SHORT_FLAGS: ReadonlySet<string> = new Set(['-c', '-h']);

const DENIED_FLAG_REASONS: ReadonlyArray<{
  readonly flags: readonly string[];
  readonly reason: string;
}> = [
  {
    flags: ['-p', '--print', '--prompt', '--print-timeout'],
    reason: 'remi runs Antigravity in an interactive PTY session rather than print mode',
  },
  {
    flags: ['--input-format', '--output-format', '--json-schema'],
    reason: 'stream formatting options only apply to non-interactive print mode',
  },
  {
    flags: ['--remote-control', '--remote-agent'],
    reason: 'remote agent control bypasses local PTY monitoring and workspace hooks',
  },
  {
    flags: ['-w', '--worktree'],
    reason: 'the user or Remi manages git worktrees; create or open your worktree first',
  },
  {
    flags: ['--hub', '--hub-port'],
    reason: 'Remi manages the hub and wraps individual Antigravity sessions',
  },
  {
    flags: ['--settings'],
    reason:
      'Antigravity refuses hooks in --settings; remi manages <cwd>/.agents/hooks.json directly',
  },
  {
    flags: ['--backend'],
    reason: 'the Antigravity ACP backend was retired; remi agy runs in interactive PTY mode only',
  },
];

function refuse(error: string): AgyArgsResult {
  return { ok: false, error };
}

function refusedFlagMessage(flag: string): string {
  const denied = DENIED_FLAG_REASONS.find((group) => group.flags.includes(flag));
  if (denied) {
    return `remi agy refuses ${flag}: ${denied.reason}; run agy directly if you need it`;
  }
  return `remi agy does not support ${flag}: run agy directly`;
}

function looksLikeFlag(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

function validateResumeUuid(
  flag: string,
  raw: string,
): { ok: true; id: string } | { ok: false; error: string } {
  if (!UUID_PATTERN.test(raw)) {
    return { ok: false, error: `remi agy: ${flag} requires a conversation UUID` };
  }
  return { ok: true, id: raw.toLowerCase() };
}

/**
 * Validate local interactive arguments passed to `agy`.
 * Returns sanitized args to forward to `agy`, any extracted resume UUID, and
 * normalized launch-mode hints (`mode` using last-wins semantics across
 * repeated `--mode` / `--mode=` flags, and `dangerouslySkipPermissions`).
 */
export function validateAgyArgs(args: readonly string[]): AgyArgsResult {
  const out: string[] = [];
  let resumeConversationId: string | null = null;
  let mode: string | null = null;
  let dangerouslySkipPermissions = false;
  let sawContinue = false;

  const setResumeId = (flag: string, raw: string): string | null => {
    const checked = validateResumeUuid(flag, raw);
    if (!checked.ok) return checked.error;
    if (resumeConversationId !== null) {
      return 'remi agy: specify at most one --conversation / -r / --resume';
    }
    if (sawContinue) {
      return 'remi agy: cannot combine --continue/-c with --conversation/-r/--resume';
    }
    resumeConversationId = checked.id;
    return null;
  };

  for (const rawToken of args) {
    if (rawToken.includes('\0')) {
      return refuse('remi agy: arguments must not contain NUL bytes');
    }
  }

  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (token === '--') {
      return refuse('remi agy: unexpected "--" separator; pass Antigravity flags cleanly');
    }

    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token : token.slice(0, eq);
      const joined = eq !== -1;
      const joinedValue = joined ? token.slice(eq + 1) : undefined;

      if (VALUED_LONG_FLAGS.has(name)) {
        const value = joined ? joinedValue : args[i + 1];
        if (value === undefined || value === '' || (!joined && looksLikeFlag(value))) {
          return refuse(`remi agy: ${name} requires a value`);
        }
        if (RESUME_LONG_FLAGS.has(name)) {
          const err = setResumeId(name, value);
          if (err !== null) return refuse(err);
          const normalized = value.toLowerCase();
          if (joined) out.push(`${name}=${normalized}`);
          else {
            out.push(name, normalized);
            i++;
          }
        } else {
          if (name === '--mode') {
            const normalizedMode = value.trim().toLowerCase();
            if (normalizedMode === '') {
              return refuse(`remi agy: ${name} requires a value`);
            }
            mode = normalizedMode;
          }
          out.push(token);
          if (!joined) {
            out.push(value);
            i++;
          }
        }
        continue;
      }

      if (BOOLEAN_LONG_FLAGS.has(name)) {
        if (joined) return refuse(`remi agy: ${name} takes no value`);
        if (name === '--continue') {
          if (resumeConversationId !== null) {
            return refuse('remi agy: cannot combine --continue/-c with --conversation/-r/--resume');
          }
          sawContinue = true;
        }
        if (name === '--dangerously-skip-permissions') {
          dangerouslySkipPermissions = true;
        }
        out.push(token);
        continue;
      }

      return refuse(refusedFlagMessage(name));
    }

    if (looksLikeFlag(token)) {
      if (BOOLEAN_SHORT_FLAGS.has(token)) {
        if (token === '-c') {
          if (resumeConversationId !== null) {
            return refuse('remi agy: cannot combine --continue/-c with --conversation/-r/--resume');
          }
          sawContinue = true;
        }
        out.push(token);
        continue;
      }

      if (token === '-r' || token.startsWith('-r')) {
        const inline = token.length > 2;
        const raw = inline
          ? token.startsWith('-r=')
            ? token.slice(3)
            : token.slice(2)
          : args[i + 1];
        if (raw === undefined || raw === '' || (!inline && looksLikeFlag(raw))) {
          return refuse('remi agy: -r requires a conversation UUID');
        }
        const err = setResumeId('-r', raw);
        if (err !== null) return refuse(err);
        const normalized = raw.toLowerCase();
        if (inline) out.push(`-r${normalized}`);
        else {
          out.push('-r', normalized);
          i++;
        }
        continue;
      }

      if (token === '-i' || token.startsWith('-i')) {
        const inline = token.length > 2;
        const val = inline
          ? token.startsWith('-i=')
            ? token.slice(3)
            : token.slice(2)
          : args[i + 1];
        if (val === undefined || val === '' || (!inline && looksLikeFlag(val))) {
          return refuse('remi agy: -i requires a prompt value');
        }
        out.push(token);
        if (!inline) {
          out.push(val);
          i++;
        }
        continue;
      }

      return refuse(refusedFlagMessage(token.slice(0, 2)));
    }

    if (token === 'acp') {
      return refuse(
        'remi agy refuses acp: ACP runs headless stdio rather than an interactive PTY; run agy acp directly',
      );
    }
    return refuse(
      `remi agy does not accept positional argument ${JSON.stringify(token)}; use -i / --prompt-interactive`,
    );
  }

  return { ok: true, args: out, resumeConversationId, mode, dangerouslySkipPermissions };
}

const REMOTE_MAX_ARGS = 16;
const REMOTE_MAX_ARG_LENGTH = 256;
const REMOTE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/;
const REMOTE_EFFORT_VALUES: ReadonlySet<string> = new Set([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function remoteRefuse(error: string): AgyRemoteArgsResult {
  return { ok: false, error };
}

/**
 * Validate arguments of an Antigravity (`agy`) session requested over the wire
 * (default-deny, ADR 0033). Allowed at most once per slot:
 * - `--model <name>`
 * - `--effort <none|low|medium|high|xhigh|max>`
 * - `--mode plan` (strictly `plan` only: remote requests may only tighten posture)
 * - `--conversation <uuid>` / `-r <uuid>` / `--resume <uuid>` (lowercased as `resumeThreadId`)
 *
 * Strictly refuses `--agent`, `--dangerously-skip-permissions`, `--settings`, `--add-dir`,
 * `-c`/`--continue`, `-p`/`--print`/`--prompt`, `--remote-control`, `--remote-agent`,
 * positional prompts, `=value` forms, and any unknown flag. Total over any input.
 */
export function validateAgyRemoteArgs(args: unknown): AgyRemoteArgsResult {
  if (!Array.isArray(args)) return remoteRefuse('remote agy arguments must be an array');
  if (args.length > REMOTE_MAX_ARGS) {
    return remoteRefuse(`remote agy arguments: at most ${REMOTE_MAX_ARGS} are allowed`);
  }
  for (const arg of args) {
    if (typeof arg !== 'string') return remoteRefuse('remote agy arguments must be strings');
    if (arg.length > REMOTE_MAX_ARG_LENGTH) {
      return remoteRefuse(`remote agy arguments: at most ${REMOTE_MAX_ARG_LENGTH} characters each`);
    }
    if (arg.includes('\0')) return remoteRefuse('remote agy arguments must not contain NUL');
  }
  const tokens = args as readonly string[];

  const seen = new Set<string>();
  const out: string[] = [];
  let resumeThreadId: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const value = tokens[i + 1];

    if (token === '--mode' || token.startsWith('--mode=')) {
      const modeValue = token.startsWith('--mode=') ? token.slice('--mode='.length) : value;
      if (token.startsWith('--mode=') || modeValue !== 'plan') {
        return remoteRefuse(
          "remote agy arguments: --mode is not allowed except `--mode plan` (a remote request can tighten the host's posture, never loosen it)",
        );
      }
      if (seen.has('mode')) return remoteRefuse('remote agy arguments: mode given twice');
      seen.add('mode');
      out.push('--mode', 'plan');
      i++;
      continue;
    }

    let slot: string;
    let shown: string;
    switch (token) {
      case '--model':
        slot = 'model';
        if (value === undefined || !REMOTE_MODEL_PATTERN.test(value)) {
          return remoteRefuse('remote agy arguments: --model needs a model name');
        }
        shown = value;
        break;
      case '--effort':
        slot = 'effort';
        if (value === undefined || !REMOTE_EFFORT_VALUES.has(value)) {
          return remoteRefuse(
            'remote agy arguments: --effort must be one of none, low, medium, high, xhigh, max',
          );
        }
        shown = value;
        break;
      case '--conversation':
      case '--resume':
      case '-r':
        slot = 'resume';
        if (value === undefined || !UUID_PATTERN.test(value)) {
          return remoteRefuse(`remote agy arguments: ${token} needs a conversation id (a UUID)`);
        }
        shown = value.toLowerCase();
        resumeThreadId = shown;
        break;
      case '--continue':
      case '-c':
        return remoteRefuse(
          `remote agy arguments: ${token} is not allowed; a remote request resumes a conversation by its id (--conversation <uuid>)`,
        );
      default:
        return remoteRefuse(`remote agy arguments: ${JSON.stringify(token)} is not allowed`);
    }

    if (seen.has(slot)) return remoteRefuse(`remote agy arguments: ${slot} given twice`);
    seen.add(slot);
    out.push(token, shown);
    i++;
  }

  return { ok: true, args: out, resumeThreadId };
}

/** Resolve and validate the session working directory via `realpathSync`. */
export function resolveAgyWorkingDirectory(
  workingDirectory: string,
):
  | { readonly ok: true; readonly directory: string }
  | { readonly ok: false; readonly error: string } {
  let directory: string;
  try {
    directory = fs.realpathSync(workingDirectory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: false, error: `Working directory does not exist: ${workingDirectory}` };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, error: `Cannot open working directory: ${workingDirectory}` };
    }
    return { ok: false, error: `Invalid working directory: ${workingDirectory}` };
  }
  try {
    if (!fs.statSync(directory).isDirectory()) {
      return { ok: false, error: `Working directory is not a directory: ${workingDirectory}` };
    }
  } catch {
    return { ok: false, error: `Cannot inspect working directory: ${workingDirectory}` };
  }
  return { ok: true, directory };
}
