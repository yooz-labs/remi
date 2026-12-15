/**
 * Antigravity ACP admission checks (Cards A3 and A3b): the workspace customization guard, the
 * launch environment, the owner-provisioned agy home check and the host-local policy
 * qualification receipt.
 *
 * The daemon launches `agy acp` for opt-in remote chat (card A3b) only through these checks: a
 * receipt read from `<remi state dir>/agy-acp/receipt.json` (`readAcpReceipt`), verified against
 * the binary and home it pinned (`verifyAcpReceipt`), and a workspace with no non-inert
 * customization (`checkAcpWorkspace`). The live qualification script
 * (`tests/harness/agy/acp-policy-live.ts`) produces the receipt. Every check fails closed:
 * anything it does not recognize is a refusal, never a pass.
 *
 * Why each check exists, all observed on agy 1.5.31 (S1 Probe A and the A3 live run):
 * - ACP has no `--settings` flag, so the effective tool policy is whatever the agy home's
 *   `settings.json` says. The receipt pins the bytes that were qualified against live side
 *   effects, and the current file must also still parse to the qualified `strict` policy; a
 *   launch whose home has drifted is refused.
 * - ACP runs workspace hooks (`.agents/hooks.json` and the alternate roots) in untrusted
 *   folders, so a workspace with any non-inert customization is refused before `session/new`.
 * - Hook subprocesses inherit the agy process environment, including P1's per-instance
 *   `REMI_AGY_INSTANCE_ID`, so the ACP environment is an allowlist, not a denylist.
 * - Owner ruling Q2 (2026-12-15): ACP runs only in an owner-provisioned, already signed-in,
 *   isolated agy home. Nothing here imports, copies, opens or reads a sign-in file (the home
 *   check looks at the sign-in token's metadata only), and nothing writes inside an agy home
 *   (`validateOwnerAgyHome` only inspects it).
 * - The receipt (schema 2) records the settings' hash and an allowlisted policy summary, never
 *   the settings values, plus the Q2 provenance its reader requires.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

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
/**
 * agy's sign-in token inside an agy home (the file the deprecated #1923 setup copied). The home
 * check reads its metadata only (`lstat`); nothing in remi opens or reads it.
 */
export const AGY_SIGN_IN_TOKEN_RELATIVE = '.gemini/antigravity-cli/antigravity-oauth-token';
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

/** The only `toolPermission` value that was qualified as an enforcing human-approval policy. */
export const QUALIFIED_TOOL_PERMISSION = 'strict';

/** Where the daemon reads the receipt, relative to the remi state directory. */
export const AGY_ACP_RECEIPT_RELATIVE = 'agy-acp/receipt.json';

/**
 * Where the receipt came from (owner ruling Q2). The reader requires these exact values: a receipt
 * from the deprecated #1923 setup, which copied a sign-in file into disposable homes, has none.
 */
export const ACP_QUALIFICATION_PROVENANCE = {
  ruling: 'Q2',
  homes: 'owner-provisioned',
  signInImported: false,
  script: 'packages/daemon/tests/harness/agy/acp-policy-live.ts',
} as const;

export type AcpQualificationProvenance = typeof ACP_QUALIFICATION_PROVENANCE;

/**
 * An allowlisted summary of a settings object: the `toolPermission` string, how many
 * `permissions.allow`, `ask` and `deny` rules it holds, and its top-level key names. No other
 * value is copied, so a secret in the settings never reaches a receipt or evidence.
 */
export interface AcpSettingsPolicySummary {
  /** The `toolPermission` value when it is a string, else null. */
  readonly toolPermission: string | null;
  readonly permissionsAllowCount: number;
  readonly permissionsAskCount: number;
  readonly permissionsDenyCount: number;
  /** The top-level key names, sorted; never their values. */
  readonly topLevelKeys: readonly string[];
}

export interface AcpQualificationReceipt {
  readonly schema: 2;
  readonly qualification: AcpQualificationProvenance;
  readonly binary: { readonly path: string; readonly sha256: string; readonly version: string };
  readonly home: string;
  readonly settings: { readonly sha256: string; readonly policy: AcpSettingsPolicySummary };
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first key, at any depth, whose name contains `skip` (case-insensitive), or null. */
function findSkipKey(value: unknown, path: string): string | null {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = findSkipKey(item, `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (key.toLowerCase().includes('skip')) return keyPath;
    const found = findSkipKey(value[key], keyPath);
    if (found) return found;
  }
  return null;
}

/**
 * Does a parsed agy `settings.json` still say the qualified policy? Returns the refusal reason,
 * or null. `toolPermission` must be exactly `strict`; any `agentMode` key, a non-empty
 * `permissions.allow`, and any key naming a skip (such as `dangerouslySkipPermissions`) refuse.
 * The receipt's byte hash already catches drift; this check names the reason and also refuses
 * a receipt that pinned permissive bytes.
 */
export function checkAcpSettingsPolicy(settings: unknown): string | null {
  if (!isRecord(settings)) return 'settings are not an object';
  if (settings['toolPermission'] !== QUALIFIED_TOOL_PERMISSION) {
    return 'settings toolPermission is not strict';
  }
  if (Object.hasOwn(settings, 'agentMode')) return 'settings set agentMode';
  if (Object.hasOwn(settings, 'permissions')) {
    const permissions = settings['permissions'];
    if (!isRecord(permissions)) return 'settings permissions are not an object';
    if (Object.hasOwn(permissions, 'allow')) {
      const allow = permissions['allow'];
      if (!Array.isArray(allow) || allow.length > 0) return 'settings allow permissions';
    }
  }
  const skip = findSkipKey(settings, '');
  if (skip) return `settings key ${skip} names a skip`;
  return null;
}

const ruleCount = (permissions: unknown, name: string): number => {
  if (!isRecord(permissions)) return 0;
  const rules = permissions[name];
  return Array.isArray(rules) ? rules.length : 0;
};

/**
 * The allowlisted policy summary of a parsed agy `settings.json` (see
 * {@link AcpSettingsPolicySummary}). Counts are 0 when a list is absent or not a list.
 */
export function summarizeAcpSettingsPolicy(settings: unknown): AcpSettingsPolicySummary {
  const record = isRecord(settings) ? settings : {};
  const toolPermission = record['toolPermission'];
  const permissions = record['permissions'];
  return {
    toolPermission: typeof toolPermission === 'string' ? toolPermission : null,
    permissionsAllowCount: ruleCount(permissions, 'allow'),
    permissionsAskCount: ruleCount(permissions, 'ask'),
    permissionsDenyCount: ruleCount(permissions, 'deny'),
    topLevelKeys: Object.keys(record).sort(),
  };
}

/**
 * Build a schema 2 receipt. The settings enter only as their hash and their allowlisted summary;
 * the provenance is always the Q2 one.
 */
export function buildAcpReceipt(input: {
  readonly binary: { readonly path: string; readonly sha256: string; readonly version: string };
  readonly home: string;
  readonly settingsSha256: string;
  readonly settings: unknown;
  readonly userConfig: Readonly<Record<string, string>>;
  readonly envKeys: readonly string[];
  readonly qualifiedAt: string;
}): AcpQualificationReceipt {
  return {
    schema: 2,
    qualification: { ...ACP_QUALIFICATION_PROVENANCE },
    binary: { path: input.binary.path, sha256: input.binary.sha256, version: input.binary.version },
    home: input.home,
    settings: { sha256: input.settingsSha256, policy: summarizeAcpSettingsPolicy(input.settings) },
    userConfig: { ...input.userConfig },
    args: [...AGY_ACP_ARGS],
    envKeys: [...input.envKeys],
    qualifiedAt: input.qualifiedAt,
  };
}

/**
 * Hash every entry of the home's user-level config root (and its `projects/` files); any other
 * entry, a link (the root itself included), or an unreadable entry is a refusal.
 */
export function readUserConfig(home: string): Record<string, string> | { refused: string } {
  const root = join(home, AGY_USER_CONFIG_RELATIVE);
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink()) return { refused: 'user config root is a link' };
    if (!rootStat.isDirectory()) return { refused: 'user config root is not a directory' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    return { refused: `user config unreadable: ${code}` };
  }
  const out: Record<string, string> = {};
  const scan = (dir: string, prefix: string, allowDir: boolean): string | null => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return `user config unreadable: ${code}`;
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
 * settings bytes, settings that no longer parse to the strict policy, a new or changed
 * user-level config entry, a different home) retires ACP.
 */
export function verifyAcpReceipt(
  receipt: AcpQualificationReceipt,
  current: { readonly binaryPath: string; readonly home: string },
): AcpReceiptCheck {
  // The same shape check the reader applies: only schema 2 with the Q2 provenance verifies.
  const shape = receiptShapeRefusal(receipt);
  if (shape) return { ok: false, reason: shape };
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
  let settingsBytes: Buffer;
  try {
    settingsBytes = readFileSync(join(receipt.home, AGY_SETTINGS_RELATIVE));
  } catch {
    return { ok: false, reason: 'settings missing' };
  }
  // The same bytes are parsed and hashed, so the two checks cannot see different files.
  let settings: unknown;
  try {
    settings = JSON.parse(settingsBytes.toString('utf8'));
  } catch {
    return { ok: false, reason: 'settings unparsable' };
  }
  const policy = checkAcpSettingsPolicy(settings);
  if (policy) return { ok: false, reason: policy };
  if (sha256(settingsBytes) !== receipt.settings.sha256) {
    return { ok: false, reason: 'settings differ' };
  }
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

// ---------------------------------------------------------------------------
// The receipt file

const RECEIPT_KEYS = [
  'schema',
  'qualification',
  'binary',
  'home',
  'settings',
  'userConfig',
  'args',
  'envKeys',
  'qualifiedAt',
] as const;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && own.every((k) => keys.includes(k));
};

const POLICY_KEYS = [
  'toolPermission',
  'permissionsAllowCount',
  'permissionsAskCount',
  'permissionsDenyCount',
  'topLevelKeys',
] as const;

const isCount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** The receipt's settings policy summary: exact keys, and the qualified strict values. */
function policySummaryRefusal(policy: unknown): string | null {
  if (!isRecord(policy) || !exactKeys(policy, POLICY_KEYS)) return 'receipt settings are malformed';
  const keys = policy['topLevelKeys'];
  if (
    !isCount(policy['permissionsAllowCount']) ||
    !isCount(policy['permissionsAskCount']) ||
    !isCount(policy['permissionsDenyCount']) ||
    !Array.isArray(keys) ||
    keys.some((k) => typeof k !== 'string')
  ) {
    return 'receipt settings are malformed';
  }
  if (policy['toolPermission'] !== QUALIFIED_TOOL_PERMISSION) {
    return 'receipt settings policy is not strict';
  }
  if (policy['permissionsAllowCount'] !== 0) return 'receipt settings policy allows commands';
  return null;
}

/** Type-check a receipt field by field; returns the refusal reason, or null. */
function receiptShapeRefusal(value: unknown): string | null {
  if (!isRecord(value)) return 'receipt is not an object';
  // Schema first, so a historical receipt gets a reason that says what to do.
  if (value['schema'] === 1) return 'receipt predates Q2 qualification (schema 1); qualify again';
  if (value['schema'] !== 2) return 'unknown receipt schema';
  for (const key of Object.keys(value)) {
    if (!(RECEIPT_KEYS as readonly string[]).includes(key)) return `receipt has unknown key ${key}`;
  }
  for (const key of RECEIPT_KEYS) {
    if (!Object.hasOwn(value, key)) return `receipt lacks ${key}`;
  }
  const qualification = value['qualification'];
  if (
    !isRecord(qualification) ||
    !exactKeys(qualification, Object.keys(ACP_QUALIFICATION_PROVENANCE)) ||
    Object.entries(ACP_QUALIFICATION_PROVENANCE).some(([k, v]) => qualification[k] !== v)
  ) {
    return 'receipt lacks the Q2 qualification provenance';
  }
  const binary = value['binary'];
  if (
    !isRecord(binary) ||
    !exactKeys(binary, ['path', 'sha256', 'version']) ||
    typeof binary['path'] !== 'string' ||
    !isAbsolute(binary['path']) ||
    typeof binary['sha256'] !== 'string' ||
    !SHA256_HEX.test(binary['sha256']) ||
    typeof binary['version'] !== 'string'
  ) {
    return 'receipt binary is malformed';
  }
  if (typeof value['home'] !== 'string' || !isAbsolute(value['home'])) {
    return 'receipt home is not absolute';
  }
  const settings = value['settings'];
  if (
    !isRecord(settings) ||
    !exactKeys(settings, ['sha256', 'policy']) ||
    typeof settings['sha256'] !== 'string' ||
    !SHA256_HEX.test(settings['sha256'])
  ) {
    return 'receipt settings are malformed';
  }
  const policyRefusal = policySummaryRefusal(settings['policy']);
  if (policyRefusal) return policyRefusal;
  const userConfig = value['userConfig'];
  if (
    !isRecord(userConfig) ||
    Object.values(userConfig).some((v) => typeof v !== 'string' || !SHA256_HEX.test(v))
  ) {
    return 'receipt user config is malformed';
  }
  const args = value['args'];
  if (
    !Array.isArray(args) ||
    args.length !== AGY_ACP_ARGS.length ||
    args.some((a, i) => a !== AGY_ACP_ARGS[i])
  ) {
    return 'receipt args differ from the fixed launch arguments';
  }
  const allowedEnv = ['HOME', 'TMPDIR', ...AGY_ACP_ENV_ALLOW];
  const envKeys = value['envKeys'];
  if (
    !Array.isArray(envKeys) ||
    envKeys.some((k) => typeof k !== 'string' || !allowedEnv.includes(k))
  ) {
    return 'receipt environment keys are off the allowlist';
  }
  const qualifiedAt = value['qualifiedAt'];
  if (typeof qualifiedAt !== 'string' || Number.isNaN(Date.parse(qualifiedAt))) {
    return 'receipt qualifiedAt is malformed';
  }
  return null;
}

/**
 * Read the receipt the daemon trusts. Fails closed: the path must be absolute and name a regular
 * file (never a link) owned by this user with no group or other permission bits, and its JSON
 * must match the receipt schema exactly.
 */
export function readAcpReceipt(path: string): AcpQualificationReceipt | { refused: string } {
  if (!isAbsolute(path)) return { refused: 'receipt path is not absolute' };
  const uid = process.getuid?.();
  if (uid === undefined) return { refused: 'no user id on this platform' };
  let linkStat: ReturnType<typeof lstatSync>;
  try {
    linkStat = lstatSync(path);
  } catch (err) {
    return { refused: `receipt unreadable: ${(err as NodeJS.ErrnoException).code}` };
  }
  if (linkStat.isSymbolicLink()) return { refused: 'receipt is a link' };
  if (!linkStat.isFile()) return { refused: 'receipt is not a regular file' };
  let text: string;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    return { refused: `receipt unreadable: ${(err as NodeJS.ErrnoException).code}` };
  }
  try {
    // The descriptor is what is read, so the checks below apply to the bytes read.
    const st = fstatSync(fd);
    if (st.ino !== linkStat.ino || st.dev !== linkStat.dev) return { refused: 'receipt changed' };
    if (!st.isFile()) return { refused: 'receipt is not a regular file' };
    if ((st.mode & 0o077) !== 0) return { refused: 'receipt is readable by others' };
    if (st.uid !== uid) return { refused: 'receipt is owned by another user' };
    text = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { refused: 'receipt is not JSON' };
  }
  const refusal = receiptShapeRefusal(parsed);
  if (refusal) return { refused: refusal };
  return parsed as AcpQualificationReceipt;
}

/**
 * Write a receipt atomically: the parent directory is created 0700 when missing, the receipt is
 * written 0600 to a fresh temporary file in the same directory and renamed over the target.
 */
export function writeAcpReceipt(path: string, receipt: AcpQualificationReceipt): void {
  if (!isAbsolute(path)) throw new Error('receipt path is not absolute');
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file was never created or is already gone.
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Owner-provisioned agy homes (Q2)

export type OwnerAgyHomeCheck =
  | { readonly ok: true; readonly home: string }
  | { readonly ok: false; readonly reason: string };

/** Is `inner` equal to or inside `outer`? Both are canonical absolute paths. */
function isWithin(inner: string, outer: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || !(rel === '..' || rel.startsWith('../') || isAbsolute(rel));
}

/**
 * Is `home` an owner-provisioned, signed-in, isolated agy home (Q2)? Only inspects: it never
 * writes, changes modes or deletes anything inside the home. The home must hold agy's settings
 * file and agy's sign-in token (named by the sign-in token constant above). The token is checked
 * by metadata only, never opened or read: a regular file (not a link, no linked ancestor) owned
 * by this user, with no group or other permission bits, and not empty. A present token says the
 * owner signed the home in; whether the sign-in is still valid is learned only when agy runs.
 */
export function validateOwnerAgyHome(
  home: string,
  opts: { readonly everydayHome: string },
): OwnerAgyHomeCheck {
  if (!isAbsolute(home)) return { ok: false, reason: 'home is not an absolute path' };
  const uid = process.getuid?.();
  if (uid === undefined) return { ok: false, reason: 'no user id on this platform' };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(home);
  } catch (err) {
    return { ok: false, reason: `home unreadable: ${(err as NodeJS.ErrnoException).code}` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'home is a link' };
  if (!st.isDirectory()) return { ok: false, reason: 'home is not a directory' };
  const given = resolve(home);
  let canonical: string;
  try {
    canonical = realpathSync(home);
  } catch (err) {
    return { ok: false, reason: `home unreadable: ${(err as NodeJS.ErrnoException).code}` };
  }
  if (canonical !== given) return { ok: false, reason: 'home has a linked ancestor' };
  if (st.uid !== uid) return { ok: false, reason: 'home is owned by another user' };
  if ((st.mode & 0o022) !== 0) return { ok: false, reason: 'home is writable by others' };
  let everyday: string;
  try {
    everyday = realpathSync(opts.everydayHome);
  } catch {
    return { ok: false, reason: 'everyday home unresolvable' };
  }
  if (canonical === everyday) return { ok: false, reason: 'home is the everyday home' };
  if (isWithin(canonical, everyday))
    return { ok: false, reason: 'home is inside the everyday home' };
  if (isWithin(everyday, canonical)) {
    return { ok: false, reason: 'home contains the everyday home' };
  }
  const settingsPath = join(canonical, AGY_SETTINGS_RELATIVE);
  try {
    const settingsStat = lstatSync(settingsPath);
    if (settingsStat.isSymbolicLink()) return { ok: false, reason: 'agy settings is a link' };
    if (!settingsStat.isFile()) return { ok: false, reason: 'agy settings is not a file' };
    if (realpathSync(settingsPath) !== settingsPath) {
      return { ok: false, reason: 'agy settings has a linked ancestor' };
    }
  } catch {
    return { ok: false, reason: 'home has no agy settings (not provisioned)' };
  }
  const tokenRefusal = signInTokenRefusal(canonical, uid);
  if (tokenRefusal) return { ok: false, reason: tokenRefusal };
  const userConfig = readUserConfig(canonical);
  if ('refused' in userConfig) return { ok: false, reason: String(userConfig.refused) };
  return { ok: true, home: canonical };
}

/**
 * The sign-in token check, by metadata only: `lstat` on the token and `realpath` on its parent
 * directory. The token itself is never opened, so even a mode 0000 token passes.
 */
function signInTokenRefusal(canonicalHome: string, uid: number): string | null {
  const tokenPath = join(canonicalHome, AGY_SIGN_IN_TOKEN_RELATIVE);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(tokenPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'home is not signed in (no agy sign-in token)';
    return `agy sign-in token unreadable: ${code}`;
  }
  if (st.isSymbolicLink()) return 'agy sign-in token is a link';
  if (!st.isFile()) return 'agy sign-in token is not a regular file';
  const parent = dirname(tokenPath);
  try {
    if (realpathSync(parent) !== parent) return 'agy sign-in token has a linked ancestor';
  } catch (err) {
    return `agy sign-in token unreadable: ${(err as NodeJS.ErrnoException).code}`;
  }
  if (st.uid !== uid) return 'agy sign-in token is owned by another user';
  if ((st.mode & 0o077) !== 0) return 'agy sign-in token is open to group or others';
  if (st.size <= 0) return 'agy sign-in token is empty';
  return null;
}
