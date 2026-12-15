/**
 * Antigravity ACP admission checks (Card A3): the workspace customization guard, the launch
 * environment and the host-local policy qualification receipt.
 *
 * Nothing in the daemon launches `agy acp` yet. Card A3's lifecycle migration (the
 * `SessionRuntime` / optional terminal split) was stopped at the R4 audit, so these checks exist
 * for the live qualification script (`tests/harness/agy/acp-policy-live.ts`) and for the launch
 * path that the R4 prerequisite unblocks. They are written to fail closed: anything they do not
 * recognize is a refusal, never a pass.
 *
 * Why each check exists, all observed on agy 1.5.31 (S1 Probe A and the A3 live run):
 * - ACP has no `--settings` flag, so the effective tool policy is whatever the agy home's
 *   `settings.json` says. The receipt pins the bytes that were qualified against live side
 *   effects; a launch whose home has drifted is refused.
 * - ACP runs workspace hooks (`.agents/hooks.json` and the alternate roots) in untrusted
 *   folders, so a workspace with any non-inert customization is refused before `session/new`.
 * - Hook subprocesses inherit the agy process environment, including P1's per-instance
 *   `REMI_AGY_INSTANCE_ID`, so the ACP environment is an allowlist, not a denylist.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The customization roots agy discovers in a workspace and its ancestors (agy 1.5.31 docs). */
export const AGY_CUSTOMIZATION_ROOTS: readonly string[] = [
  '.agents',
  '.agent',
  '_agents',
  '_agent',
];

/**
 * Entries of a customization root that cannot run code by themselves: rules and skills are
 * instructions the model reads (their actions still pass the tool policy), and `teamwork` is
 * agy's own state folder. Everything else (`hooks.json`, `plugins/`, `plugins.json`,
 * `mcp_config.json`, `settings.json`, anything unknown) refuses the workspace.
 */
export const AGY_INERT_ROOT_ENTRIES: readonly string[] = [
  'rules',
  'rules.json',
  'skills',
  'skills.json',
  'workflows',
  'teamwork',
  '.DS_Store',
];

export type AcpWorkspaceRefusal =
  | 'not_absolute'
  | 'cwd_unreadable'
  | 'linked_root'
  | 'unreadable_root'
  | 'ambiguous_root'
  | 'customization_present';

export type AcpWorkspaceCheck =
  | {
      readonly ok: true;
      /** The canonical working directory to pass to `session/new` / `session/load`. */
      readonly canonicalCwd: string;
      /** Every directory whose customization roots were checked, nearest first. */
      readonly checkedDirs: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: AcpWorkspaceRefusal;
      /** The path that caused the refusal. */
      readonly path: string;
      readonly detail: string;
    };

/** The directories agy walks from `start`: up to the nearest `.git` holder, else to `/`. */
function discoveryWalk(start: string): string[] {
  const dirs: string[] = [];
  let dir = start;
  for (;;) {
    dirs.push(dir);
    // Any `.git` entry (a directory, or a worktree's file) ends agy's walk. When it cannot be
    // read, the walk continues, which checks more directories, not fewer.
    let hasGit = false;
    try {
      lstatSync(join(dir, '.git'));
      hasGit = true;
    } catch {
      hasGit = false;
    }
    const parent = dirname(dir);
    if (hasGit || parent === dir) return dirs;
    dir = parent;
  }
}

function checkRoot(rootPath: string): AcpWorkspaceCheck | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(rootPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return { ok: false, reason: 'unreadable_root', path: rootPath, detail: String(code) };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'linked_root', path: rootPath, detail: 'symbolic link' };
  }
  if (!st.isDirectory()) {
    return { ok: false, reason: 'ambiguous_root', path: rootPath, detail: 'not a directory' };
  }
  let entries: string[];
  try {
    entries = readdirSync(rootPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: 'unreadable_root', path: rootPath, detail: String(code) };
  }
  for (const entry of entries.sort()) {
    if (!AGY_INERT_ROOT_ENTRIES.includes(entry)) {
      return {
        ok: false,
        reason: 'customization_present',
        path: join(rootPath, entry),
        detail: entry,
      };
    }
  }
  return null;
}

/**
 * Refuse a working directory whose agy discovery walk reaches any non-inert customization.
 * Both the path as given and its canonical form are walked, because agy fires hooks through
 * the alias and the real path alike (S1). Run before `session/new` / `session/load` and again
 * before every input; never install, edit or remove anything.
 */
export function checkAcpWorkspace(cwd: string): AcpWorkspaceCheck {
  if (!isAbsolute(cwd)) {
    return { ok: false, reason: 'not_absolute', path: cwd, detail: 'relative path' };
  }
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(cwd);
    if (!statSync(canonicalCwd).isDirectory()) {
      return { ok: false, reason: 'cwd_unreadable', path: cwd, detail: 'not a directory' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: 'cwd_unreadable', path: cwd, detail: String(code) };
  }
  const given = resolve(cwd);
  const dirs = [...discoveryWalk(given)];
  if (given !== canonicalCwd) {
    for (const dir of discoveryWalk(canonicalCwd)) if (!dirs.includes(dir)) dirs.push(dir);
  }
  for (const dir of dirs) {
    for (const name of AGY_CUSTOMIZATION_ROOTS) {
      const refusal = checkRoot(join(dir, name));
      if (refusal) return refusal;
    }
  }
  return { ok: true, canonicalCwd, checkedDirs: dirs };
}

/** The fixed ACP launch arguments: no shell, no bypass, no settings, no `--add-dir`. */
export const AGY_ACP_ARGS: readonly string[] = ['acp', '--stdio', '--process-per-session'];

/** The only parent environment variables an ACP process receives (besides `HOME`). */
export const AGY_ACP_ENV_ALLOW: readonly string[] = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];

/**
 * The ACP process environment: an allowlist of locale and `PATH`, with `HOME` set to the
 * qualified agy home and `TMPDIR` to a caller-chosen directory. Everything else, including
 * `REMI_AGY_INSTANCE_ID`, remi's secrets and any `REMI_*` variable, is dropped.
 */
export function buildAcpEnv(
  parent: Readonly<Record<string, string | undefined>>,
  acpHome: string,
  tmpDir: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of AGY_ACP_ENV_ALLOW) {
    const value = parent[name];
    if (typeof value === 'string') env[name] = value;
  }
  env['HOME'] = acpHome;
  env['TMPDIR'] = tmpDir;
  return env;
}

/** The settings file ACP reads in an agy home (S1 and the A3 lookup probe, agy 1.5.31). */
export const AGY_SETTINGS_RELATIVE = '.gemini/antigravity-cli/settings.json';
/** The user-level customization root inside an agy home. */
export const AGY_USER_CONFIG_RELATIVE = '.gemini/config';
/** The only files the qualified user-level root may hold; none of them carries hooks. */
export const AGY_USER_CONFIG_ALLOWED: readonly string[] = [
  '.migrated',
  'config.json',
  'mcp_config.json',
];
/** agy creates this directory on `session/new` (empty on 1.5.31); its files are pinned too. */
export const AGY_USER_CONFIG_PROJECTS = 'projects';

export interface AcpQualificationReceipt {
  readonly schema: 1;
  readonly binary: { readonly path: string; readonly sha256: string; readonly version: string };
  readonly home: string;
  readonly settings: { readonly sha256: string; readonly json: unknown };
  /** sha256 of each user-level config entry, by name. */
  readonly userConfig: Readonly<Record<string, string>>;
  readonly args: readonly string[];
  readonly envKeys: readonly string[];
  readonly qualifiedAt: string;
}

export type AcpReceiptCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

export function fileSha256(path: string): string {
  return sha256(readFileSync(path));
}

/**
 * Hash every entry of the home's user-level config root (and its `projects/` files); any other
 * entry, a link, or an unreadable entry is a refusal.
 */
export function readUserConfig(home: string): Record<string, string> | { refused: string } {
  const root = join(home, AGY_USER_CONFIG_RELATIVE);
  const out: Record<string, string> = {};
  const scan = (dir: string, prefix: string, allowDir: boolean): string | null => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return prefix === '' && code === 'ENOENT' ? null : `user config unreadable: ${code}`;
    }
    for (const entry of entries.sort()) {
      const path = join(dir, entry);
      const st = lstatSync(path);
      if (allowDir && entry === AGY_USER_CONFIG_PROJECTS && st.isDirectory()) {
        const nested = scan(path, `${entry}/`, false);
        if (nested) return nested;
        continue;
      }
      if (prefix === '' && !AGY_USER_CONFIG_ALLOWED.includes(entry)) {
        return `user config entry ${entry}`;
      }
      if (!st.isFile()) return `user config entry ${prefix}${entry} is not a file`;
      out[`${prefix}${entry}`] = fileSha256(path);
    }
    return null;
  };
  const refused = scan(root, '', true);
  return refused ? { refused } : out;
}

/**
 * Is the agy home and binary still the one that was qualified? Any difference (binary bytes,
 * settings bytes, a new or changed user-level config entry, a different home) retires ACP.
 */
export function verifyAcpReceipt(
  receipt: AcpQualificationReceipt,
  current: { readonly binaryPath: string; readonly home: string },
): AcpReceiptCheck {
  if (receipt.schema !== 1) return { ok: false, reason: 'unknown receipt schema' };
  if (resolve(current.home) !== receipt.home) return { ok: false, reason: 'home differs' };
  let binaryPath: string;
  try {
    binaryPath = realpathSync(current.binaryPath);
  } catch {
    return { ok: false, reason: 'binary missing' };
  }
  if (binaryPath !== receipt.binary.path) return { ok: false, reason: 'binary path differs' };
  if (fileSha256(binaryPath) !== receipt.binary.sha256) {
    return { ok: false, reason: 'binary bytes differ' };
  }
  let settingsSha: string;
  try {
    settingsSha = fileSha256(join(receipt.home, AGY_SETTINGS_RELATIVE));
  } catch {
    return { ok: false, reason: 'settings missing' };
  }
  if (settingsSha !== receipt.settings.sha256) return { ok: false, reason: 'settings differ' };
  const userConfig = readUserConfig(receipt.home);
  if ('refused' in userConfig) return { ok: false, reason: String(userConfig.refused) };
  const names = Object.keys(userConfig);
  const pinned = Object.keys(receipt.userConfig);
  if (
    names.length !== pinned.length ||
    names.some((n) => userConfig[n] !== receipt.userConfig[n])
  ) {
    return { ok: false, reason: 'user config differs' };
  }
  return { ok: true };
}
