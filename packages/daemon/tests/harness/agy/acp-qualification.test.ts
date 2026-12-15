/**
 * Cards A3 and A3b: the ACP workspace guard, launch environment, qualification receipt (its
 * policy check and its file), and the owner-provisioned agy home check, on real directories,
 * files, links and modes (no agy process; the live behavior is `acp-policy-live.ts`).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ACP_QUALIFICATION_PROVENANCE,
  AGY_ACP_ARGS,
  AGY_ACP_RECEIPT_RELATIVE,
  AGY_SETTINGS_RELATIVE,
  AGY_SIGN_IN_TOKEN_RELATIVE,
  AGY_USER_CONFIG_RELATIVE,
  type AcpQualificationReceipt,
  QUALIFIED_TOOL_PERMISSION,
  SETTINGS_SKIP_KEY_REASON,
  buildAcpEnv,
  buildAcpReceipt,
  checkAcpSettingsPolicy,
  checkAcpWorkspace,
  fileSha256,
  readAcpReceipt,
  readUserConfig,
  summarizeAcpSettingsPolicy,
  validateOwnerAgyHome,
  verifyAcpReceipt,
  writeAcpReceipt,
} from '../../../src/harness/agy/acp-qualification.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'remi-a3-guard-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A git workspace (a `.git` directory ends agy's upward walk). */
function workspace(name: string): string {
  const ws = join(root, name);
  mkdirSync(join(ws, '.git'), { recursive: true });
  return ws;
}

function reason(cwd: string): string {
  const result = checkAcpWorkspace(cwd);
  return result.ok ? 'ok' : result.reason;
}

describe('checkAcpWorkspace', () => {
  test('admits a clean workspace and returns its canonical path', () => {
    const ws = workspace('clean');
    const result = checkAcpWorkspace(ws);
    expect(result).toEqual({ ok: true, canonicalCwd: ws, checkedDirs: [ws] });
  });

  test('admits inert rules and skills', () => {
    const ws = workspace('inert');
    mkdirSync(join(ws, '.agents/rules'), { recursive: true });
    mkdirSync(join(ws, '.agents/skills'), { recursive: true });
    writeFileSync(join(ws, '.agents/rules.json'), '{}');
    expect(reason(ws)).toBe('ok');
  });

  test.each(['.agents', '.agent', '_agents', '_agent'])('refuses %s/hooks.json', (dir) => {
    const ws = workspace('hooks');
    mkdirSync(join(ws, dir));
    writeFileSync(join(ws, dir, 'hooks.json'), '{}');
    const result = checkAcpWorkspace(ws);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('customization_present');
      expect(result.path).toBe(join(ws, dir, 'hooks.json'));
    }
  });

  test.each(['plugins', 'plugins.json', 'mcp_config.json', 'settings.json', 'something-new'])(
    'refuses a non-inert entry (%s)',
    (entry) => {
      const ws = workspace('entry');
      mkdirSync(join(ws, '.agents'));
      writeFileSync(join(ws, '.agents', entry), '{}');
      expect(reason(ws)).toBe('customization_present');
    },
  );

  test('refuses a dangling hooks.json link', () => {
    const ws = workspace('dangling');
    mkdirSync(join(ws, '.agents'));
    symlinkSync(join(root, 'missing.json'), join(ws, '.agents/hooks.json'));
    expect(reason(ws)).toBe('customization_present');
  });

  test('refuses a linked customization root even when its target is empty', () => {
    const ws = workspace('linked');
    mkdirSync(join(root, 'empty-target'));
    symlinkSync(join(root, 'empty-target'), join(ws, '.agents'));
    expect(reason(ws)).toBe('linked_root');
  });

  test('refuses a customization root that is a file', () => {
    const ws = workspace('file-root');
    writeFileSync(join(ws, '_agent'), '');
    expect(reason(ws)).toBe('ambiguous_root');
  });

  test('refuses an unreadable customization root', () => {
    const ws = workspace('unreadable');
    mkdirSync(join(ws, '.agents'));
    chmodSync(join(ws, '.agents'), 0o000);
    try {
      expect(reason(ws)).toBe('unreadable_root');
    } finally {
      chmodSync(join(ws, '.agents'), 0o700);
    }
  });

  test('walks up to the repository root from a subdirectory', () => {
    const ws = workspace('nested');
    mkdirSync(join(ws, '.agents'));
    writeFileSync(join(ws, '.agents/hooks.json'), '{}');
    mkdirSync(join(ws, 'a/b'), { recursive: true });
    expect(reason(join(ws, 'a/b'))).toBe('customization_present');
  });

  test('stops at the repository root (a .git file, as in a worktree, counts)', () => {
    const outer = join(root, 'outer');
    mkdirSync(join(outer, '.agents'), { recursive: true });
    writeFileSync(join(outer, '.agents/hooks.json'), '{}');
    const inner = join(outer, 'inner');
    mkdirSync(inner);
    writeFileSync(join(inner, '.git'), 'gitdir: elsewhere\n');
    expect(reason(inner)).toBe('ok');
  });

  test('without a repository the walk continues past the workspace', () => {
    const outer = join(root, 'no-repo');
    mkdirSync(join(outer, '.agents'), { recursive: true });
    writeFileSync(join(outer, '.agents/hooks.json'), '{}');
    mkdirSync(join(outer, 'inner'));
    expect(reason(join(outer, 'inner'))).toBe('customization_present');
  });

  test('checks the canonical path of a symlinked workspace', () => {
    const real = workspace('real');
    mkdirSync(join(real, '.agents'));
    writeFileSync(join(real, '.agents/hooks.json'), '{}');
    const link = join(root, 'link');
    symlinkSync(real, link);
    expect(reason(link)).toBe('customization_present');
  });

  test('checks the alias path chain too (the parent of a linked workspace holds hooks)', () => {
    // Outside a repository the walk goes past the workspace, through the alias's ancestors.
    const real = join(root, 'real-target');
    mkdirSync(real);
    const aliasParent = join(root, 'alias-parent');
    mkdirSync(join(aliasParent, '.agents'), { recursive: true });
    writeFileSync(join(aliasParent, '.agents/hooks.json'), '{}');
    symlinkSync(real, join(aliasParent, 'ws'));
    // The canonical chain (real-target) is clean; agy also fires hooks through the alias path.
    expect(reason(join(aliasParent, 'ws'))).toBe('customization_present');
  });

  test('checks the canonical chain too (the real target sits under a hook-bearing folder)', () => {
    // Outside a repository: the alias's own ancestors are clean, the real path's are not.
    const hooked = join(root, 'hooked-parent');
    mkdirSync(join(hooked, '.agents'), { recursive: true });
    writeFileSync(join(hooked, '.agents/hooks.json'), '{}');
    const real = join(hooked, 'real');
    mkdirSync(real);
    const cleanParent = join(root, 'clean-parent');
    mkdirSync(cleanParent);
    symlinkSync(real, join(cleanParent, 'ws'));
    const result = checkAcpWorkspace(join(cleanParent, 'ws'));
    expect(result.ok ? 'ok' : result.reason).toBe('customization_present');
    if (!result.ok) expect(result.path).toBe(join(hooked, '.agents/hooks.json'));
  });

  test('refuses a relative or missing working directory', () => {
    expect(reason('relative/path')).toBe('not_absolute');
    expect(reason(join(root, 'missing'))).toBe('cwd_unreadable');
  });

  test('never changes the workspace it checks', () => {
    const ws = workspace('untouched');
    mkdirSync(join(ws, '.agents'));
    writeFileSync(join(ws, '.agents/hooks.json'), 'HOOKS');
    checkAcpWorkspace(ws);
    expect(Bun.file(join(ws, '.agents/hooks.json')).size).toBe(5);
  });
});

describe('buildAcpEnv', () => {
  test('passes only the allowlist, with HOME and TMPDIR set by the caller', () => {
    const env = buildAcpEnv(
      {
        PATH: '/usr/bin',
        LANG: 'en_US.UTF-8',
        HOME: '/owner',
        REMI_AGY_INSTANCE_ID: 'instance',
        REMI_PASSPHRASE: 'p',
        REMI_HOME: '/r',
        SSH_AUTH_SOCK: '/s',
        GEMINI_API_KEY: 'k',
      },
      '/acp-home',
      '/acp-tmp',
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      LANG: 'en_US.UTF-8',
      HOME: '/acp-home',
      TMPDIR: '/acp-tmp',
    });
  });

  test('the fixed launch arguments carry no bypass, settings or directory flags', () => {
    expect(AGY_ACP_ARGS).toEqual(['acp', '--stdio', '--process-per-session']);
  });
});

describe('the qualification receipt', () => {
  function qualifiedHome(): { home: string; binary: string; receipt: AcpQualificationReceipt } {
    const home = join(root, 'home');
    mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
    mkdirSync(join(home, AGY_USER_CONFIG_RELATIVE, 'projects'), { recursive: true });
    writeFileSync(join(home, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"}\n');
    writeFileSync(join(home, AGY_USER_CONFIG_RELATIVE, 'config.json'), '{"plugins":{}}');
    writeFileSync(join(home, AGY_USER_CONFIG_RELATIVE, 'mcp_config.json'), '');
    const binary = join(root, 'agy-binary');
    writeFileSync(binary, 'binary-v1');
    const userConfig = readUserConfig(home);
    if ('refused' in userConfig) throw new Error(userConfig.refused);
    const receipt = buildAcpReceipt({
      binary: { path: binary, sha256: fileSha256(binary), version: '1.5.31' },
      home,
      settingsSha256: fileSha256(join(home, AGY_SETTINGS_RELATIVE)),
      settings: { toolPermission: 'strict' },
      userConfig,
      envKeys: ['HOME', 'PATH', 'TMPDIR'],
      qualifiedAt: '2026-12-15T00:00:00.000Z',
    });
    return { home, binary, receipt };
  }

  test('verifies the home and binary it pinned, through a binary symlink', () => {
    const { home, binary, receipt } = qualifiedHome();
    const link = join(root, 'agy-link');
    symlinkSync(binary, link);
    expect(verifyAcpReceipt(receipt, { binaryPath: link, home })).toEqual({ ok: true });
  });

  test.each([
    [
      'settings bytes (still strict, one byte changed)',
      (h: string) =>
        writeFileSync(join(h, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"} \n'),
      'settings differ',
    ],
    [
      'permissive settings (always-proceed)',
      (h: string) =>
        writeFileSync(join(h, AGY_SETTINGS_RELATIVE), '{"toolPermission":"always-proceed"}'),
      'settings toolPermission is not strict',
    ],
    [
      'settings adding permissions.allow',
      (h: string) =>
        writeFileSync(
          join(h, AGY_SETTINGS_RELATIVE),
          '{"toolPermission":"strict","permissions":{"allow":["command(ls)"]}}',
        ),
      'settings allow permissions',
    ],
    [
      'unparsable settings',
      (h: string) => writeFileSync(join(h, AGY_SETTINGS_RELATIVE), '{"toolPermission":'),
      'settings unparsable',
    ],
    [
      'a new user-level hooks file',
      (h: string) => writeFileSync(join(h, AGY_USER_CONFIG_RELATIVE, 'hooks.json'), '{}'),
      'user config entry hooks.json',
    ],
    [
      'a new project file',
      (h: string) => writeFileSync(join(h, AGY_USER_CONFIG_RELATIVE, 'projects/p.json'), '{}'),
      'user config differs',
    ],
    [
      'a changed config.json (saved permission grants live here)',
      (h: string) => writeFileSync(join(h, AGY_USER_CONFIG_RELATIVE, 'config.json'), '{"x":1}'),
      'user config differs',
    ],
    [
      'a user-level plugins directory',
      (h: string) => mkdirSync(join(h, AGY_USER_CONFIG_RELATIVE, 'plugins')),
      'user config entry plugins',
    ],
  ])('retires on drift: %s', (_label, drift, expected) => {
    const { home, binary, receipt } = qualifiedHome();
    drift(home);
    expect(verifyAcpReceipt(receipt, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: expected,
    });
  });

  test('retires on a different binary, a missing binary or a different home', () => {
    const { home, binary, receipt } = qualifiedHome();
    writeFileSync(binary, 'binary-v2');
    expect(verifyAcpReceipt(receipt, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'binary bytes differ',
    });
    expect(verifyAcpReceipt(receipt, { binaryPath: join(root, 'nope'), home })).toEqual({
      ok: false,
      reason: 'binary missing',
    });
    expect(verifyAcpReceipt(receipt, { binaryPath: binary, home: join(root, 'other') })).toEqual({
      ok: false,
      reason: 'home differs',
    });
  });

  test('refuses a receipt that pinned permissive bytes, though the hash matches', () => {
    const { home, binary, receipt } = qualifiedHome();
    writeFileSync(join(home, AGY_SETTINGS_RELATIVE), '{"toolPermission":"always-proceed"}\n');
    // A forged receipt: the hash of the permissive bytes under a strict-looking summary.
    const pinnedPermissive: AcpQualificationReceipt = {
      ...receipt,
      settings: { ...receipt.settings, sha256: fileSha256(join(home, AGY_SETTINGS_RELATIVE)) },
    };
    expect(verifyAcpReceipt(pinnedPermissive, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'settings toolPermission is not strict',
    });
  });

  test('refuses a receipt whose policy summary is not the qualified strict policy', () => {
    const { home, binary, receipt } = qualifiedHome();
    const permissiveSummary: AcpQualificationReceipt = {
      ...receipt,
      settings: {
        ...receipt.settings,
        policy: summarizeAcpSettingsPolicy({ toolPermission: 'always-proceed' }),
      },
    };
    expect(verifyAcpReceipt(permissiveSummary, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'receipt settings policy is not strict',
    });
  });

  test('verifies only schema 2: a schema 1 receipt is refused before any file is read', () => {
    const { home, binary, receipt } = qualifiedHome();
    const { qualification: _drop, ...rest } = receipt;
    const historical = {
      ...rest,
      schema: 1,
      settings: { sha256: receipt.settings.sha256, json: { toolPermission: 'strict' } },
    } as unknown as AcpQualificationReceipt;
    expect(verifyAcpReceipt(historical, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'receipt predates Q2 qualification (schema 1); qualify again',
    });
    expect(
      verifyAcpReceipt({ ...receipt, schema: 3 } as unknown as AcpQualificationReceipt, {
        binaryPath: binary,
        home,
      }),
    ).toEqual({ ok: false, reason: 'unknown receipt schema' });
  });

  test('refuses a receipt whose pinned settings hash was tampered with', () => {
    const { home, binary, receipt } = qualifiedHome();
    const tampered = { ...receipt, settings: { ...receipt.settings, sha256: '0'.repeat(64) } };
    expect(verifyAcpReceipt(tampered, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'settings differ',
    });
  });

  test('retires when the settings file is gone', () => {
    const { home, binary, receipt } = qualifiedHome();
    rmSync(join(home, AGY_SETTINGS_RELATIVE));
    expect(verifyAcpReceipt(receipt, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'settings missing',
    });
  });
});

describe('checkAcpSettingsPolicy', () => {
  test('admits the qualified strict policy, with or without ask and deny rules', () => {
    expect(QUALIFIED_TOOL_PERMISSION).toBe('strict');
    expect(checkAcpSettingsPolicy({ toolPermission: 'strict' })).toBeNull();
    expect(
      checkAcpSettingsPolicy({
        toolPermission: 'strict',
        permissions: { allow: [], ask: ['command(uname)'], deny: ['command(rm)'] },
      }),
    ).toBeNull();
  });

  test.each([
    ['a non-object', ['strict'], 'settings are not an object'],
    ['null', null, 'settings are not an object'],
    ['no toolPermission', {}, 'settings toolPermission is not strict'],
    [
      'always-proceed',
      { toolPermission: 'always-proceed' },
      'settings toolPermission is not strict',
    ],
    [
      'a differently cased value',
      { toolPermission: 'Strict' },
      'settings toolPermission is not strict',
    ],
    ['any agentMode', { toolPermission: 'strict', agentMode: 'default' }, 'settings set agentMode'],
    [
      'a non-empty allow list',
      { toolPermission: 'strict', permissions: { allow: ['command(ls)'] } },
      'settings allow permissions',
    ],
    [
      'an allow value that is not a list',
      { toolPermission: 'strict', permissions: { allow: 'command(ls)' } },
      'settings allow permissions',
    ],
    [
      'permissions that are not an object',
      { toolPermission: 'strict', permissions: ['allow'] },
      'settings permissions are not an object',
    ],
    [
      'dangerouslySkipPermissions',
      { toolPermission: 'strict', dangerouslySkipPermissions: false },
      SETTINGS_SKIP_KEY_REASON,
    ],
    [
      'a nested key naming a skip, in any case',
      { toolPermission: 'strict', ui: [{ SKIPConfirm: true }] },
      SETTINGS_SKIP_KEY_REASON,
    ],
  ])('refuses %s', (_label, settings, expected) => {
    expect(checkAcpSettingsPolicy(settings)).toBe(expected);
  });
});

describe('settings key names never leave the settings (ADV-A3b)', () => {
  // A secret carried as a key name, at the top level and nested under a key naming a skip.
  const secretKey = 'sk-live-canary-key-7f3a';
  const settings = {
    toolPermission: 'strict',
    [secretKey]: 'value',
    nested: { [`skip_${secretKey}`]: true },
    permissions: { ask: ['command(uname)'] },
  };

  test('the skip diagnostic is fixed and names no key or path', () => {
    const reason = checkAcpSettingsPolicy(settings);
    expect(reason).toBe(SETTINGS_SKIP_KEY_REASON);
    expect(reason).not.toContain(secretKey);
    expect(reason).not.toContain('nested');
  });

  test('a secret key is absent from the built, written and read receipt', () => {
    const receipt = buildAcpReceipt({
      binary: { path: '/opt/agy/bin/agy', sha256: 'a'.repeat(64), version: '1.5.31' },
      home: '/Volumes/agy-homes/strict',
      settingsSha256: 'b'.repeat(64),
      settings,
      userConfig: {},
      envKeys: ['HOME', 'PATH', 'TMPDIR'],
      qualifiedAt: '2026-12-15T00:00:00.000Z',
    });
    expect(JSON.stringify(receipt)).not.toContain(secretKey);
    expect(JSON.stringify(receipt)).not.toContain('nested');
    expect(receipt.settings.policy).toEqual({
      toolPermission: 'strict',
      permissionsAllowCount: 0,
      permissionsAskCount: 1,
      permissionsDenyCount: 0,
    });
    const path = join(root, 'state-secret-key', AGY_ACP_RECEIPT_RELATIVE);
    writeAcpReceipt(path, receipt);
    expect(readFileSync(path, 'utf8')).not.toContain(secretKey);
    expect(JSON.stringify(readAcpReceipt(path))).not.toContain(secretKey);
  });
});

describe('summarizeAcpSettingsPolicy', () => {
  test('keeps the fixed strict value and the rule counts only', () => {
    expect(
      summarizeAcpSettingsPolicy({
        toolPermission: 'strict',
        permissions: { ask: ['command(uname)', 'command(ls)'], deny: ['command(rm)'] },
        theme: 'dark',
      }),
    ).toEqual({
      toolPermission: 'strict',
      permissionsAllowCount: 0,
      permissionsAskCount: 2,
      permissionsDenyCount: 1,
    });
  });

  test('records a tool permission other than strict as null, never its value', () => {
    expect(summarizeAcpSettingsPolicy({ toolPermission: 'always-proceed' }).toolPermission).toBe(
      null,
    );
    expect(summarizeAcpSettingsPolicy({ toolPermission: 'STRICT' }).toolPermission).toBe(null);
  });

  test('summarizes anything that is not settings as empty', () => {
    const empty = {
      toolPermission: null,
      permissionsAllowCount: 0,
      permissionsAskCount: 0,
      permissionsDenyCount: 0,
    };
    expect(summarizeAcpSettingsPolicy(null)).toEqual(empty);
    expect(summarizeAcpSettingsPolicy(['strict'])).toEqual(empty);
    expect(summarizeAcpSettingsPolicy({ toolPermission: 1, permissions: { allow: 'x' } })).toEqual(
      empty,
    );
  });

  test('a secret in the settings never reaches the built, written or read receipt', () => {
    const canary = 'sk-canary-123';
    const receipt = buildAcpReceipt({
      binary: { path: '/opt/agy/bin/agy', sha256: 'a'.repeat(64), version: '1.5.31' },
      home: '/Volumes/agy-homes/strict',
      settingsSha256: 'b'.repeat(64),
      settings: {
        toolPermission: 'strict',
        apiKey: canary,
        nested: { token: canary, list: [canary] },
        permissions: { ask: [`command(echo ${canary})`] },
      },
      userConfig: {},
      envKeys: ['HOME', 'PATH', 'TMPDIR'],
      qualifiedAt: '2026-12-15T00:00:00.000Z',
    });
    expect(JSON.stringify(receipt)).not.toContain(canary);
    expect(Object.keys(receipt.settings.policy).sort()).toEqual([
      'permissionsAllowCount',
      'permissionsAskCount',
      'permissionsDenyCount',
      'toolPermission',
    ]);
    const path = join(root, 'state', AGY_ACP_RECEIPT_RELATIVE);
    writeAcpReceipt(path, receipt);
    expect(readFileSync(path, 'utf8')).not.toContain(canary);
    expect(JSON.stringify(readAcpReceipt(path))).not.toContain(canary);
  });
});

/** A fake, well-formed receipt for the receipt-file tests (no home or binary behind it). */
function sampleReceipt(): AcpQualificationReceipt {
  return {
    schema: 2,
    qualification: { ...ACP_QUALIFICATION_PROVENANCE },
    binary: { path: '/opt/agy/bin/agy', sha256: 'a'.repeat(64), version: '1.5.31' },
    home: '/Volumes/agy-homes/strict',
    settings: {
      sha256: 'b'.repeat(64),
      policy: summarizeAcpSettingsPolicy({ toolPermission: 'strict' }),
    },
    userConfig: { 'config.json': 'c'.repeat(64) },
    args: [...AGY_ACP_ARGS],
    envKeys: ['HOME', 'LANG', 'PATH', 'TMPDIR'],
    qualifiedAt: '2026-12-15T00:00:00.000Z',
  };
}

/** The historical schema 1 shape (raw settings, no provenance), as #1923 wrote it. */
function schemaOneReceipt(): Record<string, unknown> {
  const { qualification: _drop, ...rest } = sampleReceipt();
  return {
    ...rest,
    schema: 1,
    settings: { sha256: 'b'.repeat(64), json: { toolPermission: 'strict' } },
  };
}

describe('the receipt file', () => {
  const receiptPath = (): string => join(root, 'state', AGY_ACP_RECEIPT_RELATIVE);

  /** Write raw JSON as a private 0600 receipt, bypassing writeAcpReceipt's shape. */
  function writeRaw(value: unknown): string {
    const path = join(root, 'raw-receipt.json');
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  }

  test('round-trips a schema 2 receipt through writeAcpReceipt and readAcpReceipt', () => {
    expect(AGY_ACP_RECEIPT_RELATIVE).toBe('agy-acp/receipt.json');
    const path = receiptPath();
    writeAcpReceipt(path, sampleReceipt());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, 'state/agy-acp')).mode & 0o777).toBe(0o700);
    expect(readAcpReceipt(path)).toEqual(sampleReceipt());
    expect(sampleReceipt().qualification).toEqual({
      ruling: 'Q2',
      homes: 'owner-provisioned',
      signInImported: false,
      script: 'packages/daemon/tests/harness/agy/acp-policy-live.ts',
    });
  });

  test('refuses a schema 1 receipt with a reason that says to qualify again', () => {
    expect(readAcpReceipt(writeRaw(schemaOneReceipt()))).toEqual({
      refused: 'receipt predates Q2 qualification (schema 1); qualify again',
    });
  });

  test('replaces an existing receipt and leaves no temporary file behind', () => {
    const path = receiptPath();
    writeAcpReceipt(path, sampleReceipt());
    const second = { ...sampleReceipt(), qualifiedAt: '2026-12-16T00:00:00.000Z' };
    writeAcpReceipt(path, second);
    expect(readAcpReceipt(path)).toEqual(second);
    expect(readdirSync(join(root, 'state/agy-acp'))).toEqual(['receipt.json']);
  });

  test('writeAcpReceipt refuses a relative path', () => {
    expect(() => writeAcpReceipt('agy-acp/receipt.json', sampleReceipt())).toThrow();
  });

  test('refuses a relative path or a missing file', () => {
    expect(readAcpReceipt('agy-acp/receipt.json')).toEqual({
      refused: 'receipt path is not absolute',
    });
    expect(readAcpReceipt(join(root, 'missing.json'))).toEqual({
      refused: 'receipt unreadable: ENOENT',
    });
  });

  test('refuses a symlinked receipt, even one pointing at a valid receipt', () => {
    const path = receiptPath();
    writeAcpReceipt(path, sampleReceipt());
    const link = join(root, 'linked-receipt.json');
    symlinkSync(path, link);
    expect(readAcpReceipt(link)).toEqual({ refused: 'receipt is a link' });
  });

  test('refuses a receipt that is a directory', () => {
    mkdirSync(join(root, 'dir-receipt.json'));
    expect(readAcpReceipt(join(root, 'dir-receipt.json'))).toEqual({
      refused: 'receipt is not a regular file',
    });
  });

  test.each([0o644, 0o640, 0o604, 0o660])('refuses a receipt with mode %o', (mode) => {
    const path = receiptPath();
    writeAcpReceipt(path, sampleReceipt());
    chmodSync(path, mode);
    expect(readAcpReceipt(path)).toEqual({ refused: 'receipt is readable by others' });
  });

  test('refuses a receipt that is not JSON', () => {
    const path = join(root, 'garbage.json');
    writeFileSync(path, '{not json', { mode: 0o600 });
    expect(readAcpReceipt(path)).toEqual({ refused: 'receipt is not JSON' });
  });

  test.each([
    [
      'an unknown top-level key',
      { ...sampleReceipt(), extra: true },
      'receipt has unknown key extra',
    ],
    [
      'a missing field',
      (() => {
        const { envKeys: _drop, ...rest } = sampleReceipt();
        return rest;
      })(),
      'receipt lacks envKeys',
    ],
    ['another schema', { ...sampleReceipt(), schema: 3 }, 'unknown receipt schema'],
    ['a string schema', { ...sampleReceipt(), schema: '2' }, 'unknown receipt schema'],
    [
      'no provenance',
      (() => {
        const { qualification: _drop, ...rest } = sampleReceipt();
        return rest;
      })(),
      'receipt lacks qualification',
    ],
    [
      'a provenance missing a key',
      (() => {
        const { signInImported: _drop, ...rest } = ACP_QUALIFICATION_PROVENANCE;
        return { ...sampleReceipt(), qualification: rest };
      })(),
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'a provenance with an extra key',
      {
        ...sampleReceipt(),
        qualification: { ...ACP_QUALIFICATION_PROVENANCE, authFile: 'copied' },
      },
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'a provenance saying a sign-in was imported',
      {
        ...sampleReceipt(),
        qualification: { ...ACP_QUALIFICATION_PROVENANCE, signInImported: true },
      },
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'a provenance with another ruling',
      { ...sampleReceipt(), qualification: { ...ACP_QUALIFICATION_PROVENANCE, ruling: 'Q1' } },
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'a provenance naming another script',
      {
        ...sampleReceipt(),
        qualification: { ...ACP_QUALIFICATION_PROVENANCE, script: 'elsewhere.ts' },
      },
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'a provenance with homes not owner-provisioned',
      {
        ...sampleReceipt(),
        qualification: { ...ACP_QUALIFICATION_PROVENANCE, homes: 'disposable' },
      },
      'receipt lacks the Q2 qualification provenance',
    ],
    [
      'raw settings values in a schema 2 receipt',
      {
        ...sampleReceipt(),
        settings: { ...sampleReceipt().settings, json: { toolPermission: 'strict' } },
      },
      'receipt settings are malformed',
    ],
    [
      'a policy summary with an extra key',
      {
        ...sampleReceipt(),
        settings: {
          ...sampleReceipt().settings,
          policy: { ...sampleReceipt().settings.policy, apiKey: 'x' },
        },
      },
      'receipt settings are malformed',
    ],
    [
      'a policy summary that still carries top-level key names (ADV-A3b)',
      {
        ...sampleReceipt(),
        settings: {
          ...sampleReceipt().settings,
          policy: { ...sampleReceipt().settings.policy, topLevelKeys: ['toolPermission'] },
        },
      },
      'receipt settings are malformed',
    ],
    [
      'a policy summary that allows commands',
      {
        ...sampleReceipt(),
        settings: {
          ...sampleReceipt().settings,
          policy: { ...sampleReceipt().settings.policy, permissionsAllowCount: 1 },
        },
      },
      'receipt settings policy allows commands',
    ],
    [
      'an extra binary key',
      { ...sampleReceipt(), binary: { ...sampleReceipt().binary, signer: 'x' } },
      'receipt binary is malformed',
    ],
    [
      'a relative binary path',
      { ...sampleReceipt(), binary: { ...sampleReceipt().binary, path: 'bin/agy' } },
      'receipt binary is malformed',
    ],
    [
      'a short binary hash',
      { ...sampleReceipt(), binary: { ...sampleReceipt().binary, sha256: 'abc' } },
      'receipt binary is malformed',
    ],
    [
      'a relative home',
      { ...sampleReceipt(), home: 'homes/strict' },
      'receipt home is not absolute',
    ],
    [
      'a settings hash that is not hex',
      { ...sampleReceipt(), settings: { ...sampleReceipt().settings, sha256: 'Z'.repeat(64) } },
      'receipt settings are malformed',
    ],
    [
      'a user config value that is not a hash',
      { ...sampleReceipt(), userConfig: { 'config.json': 1 } },
      'receipt user config is malformed',
    ],
    [
      'extra launch arguments',
      { ...sampleReceipt(), args: [...AGY_ACP_ARGS, '--dangerously-skip-permissions'] },
      'receipt args differ from the fixed launch arguments',
    ],
    [
      'reordered launch arguments',
      { ...sampleReceipt(), args: ['--stdio', 'acp', '--process-per-session'] },
      'receipt args differ from the fixed launch arguments',
    ],
    [
      'an environment key off the allowlist',
      { ...sampleReceipt(), envKeys: ['HOME', 'REMI_AGY_INSTANCE_ID'] },
      'receipt environment keys are off the allowlist',
    ],
    [
      'an unparsable qualifiedAt',
      { ...sampleReceipt(), qualifiedAt: 'yesterday' },
      'receipt qualifiedAt is malformed',
    ],
  ])('refuses %s', (_label, value, expected) => {
    expect(readAcpReceipt(writeRaw(value))).toEqual({ refused: expected });
  });
});

describe('validateOwnerAgyHome', () => {
  let everyday: string;

  beforeEach(() => {
    everyday = join(root, 'everyday');
    mkdirSync(everyday, { mode: 0o700 });
  });

  /**
   * A provisioned-looking agy home: settings, a user config, and a fake sign-in token (0600, not
   * empty; its content is no real credential).
   */
  function fakeHome(path: string): string {
    mkdirSync(join(path, '.gemini/antigravity-cli'), { recursive: true });
    mkdirSync(join(path, AGY_USER_CONFIG_RELATIVE, 'projects'), { recursive: true });
    writeFileSync(join(path, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"}\n');
    writeFileSync(join(path, AGY_USER_CONFIG_RELATIVE, 'config.json'), '{}');
    writeFileSync(join(path, AGY_SIGN_IN_TOKEN_RELATIVE), 'fake-token', { mode: 0o600 });
    chmodSync(join(path, AGY_SIGN_IN_TOKEN_RELATIVE), 0o600);
    chmodSync(path, 0o700);
    return path;
  }

  const check = (home: string): string => {
    const result = validateOwnerAgyHome(home, { everydayHome: everyday });
    return result.ok ? 'ok' : result.reason;
  };

  /** Every path, type and mtime under a directory, to show the check wrote nothing. */
  function snapshot(dir: string): string {
    return (readdirSync(dir, { recursive: true }) as string[])
      .sort()
      .map((entry) => {
        const st = statSync(join(dir, entry));
        return `${entry}:${st.mode}:${st.mtimeMs}:${st.size}`;
      })
      .join('\n');
  }

  test('accepts a well-formed home, returns its canonical path and writes nothing', () => {
    const home = fakeHome(join(root, 'agy-strict'));
    const before = snapshot(home);
    const beforeMode = statSync(home).mode;
    expect(validateOwnerAgyHome(home, { everydayHome: everyday })).toEqual({ ok: true, home });
    expect(snapshot(home)).toBe(before);
    expect(statSync(home).mode).toBe(beforeMode);
  });

  test('refuses a relative or missing home', () => {
    expect(check('agy-strict')).toBe('home is not an absolute path');
    expect(check(join(root, 'missing'))).toBe('home unreadable: ENOENT');
  });

  test('refuses a home that is a file', () => {
    writeFileSync(join(root, 'file-home'), '');
    expect(check(join(root, 'file-home'))).toBe('home is not a directory');
  });

  test('refuses a symlinked home', () => {
    const real = fakeHome(join(root, 'agy-real'));
    symlinkSync(real, join(root, 'agy-link'));
    expect(check(join(root, 'agy-link'))).toBe('home is a link');
  });

  test('refuses a home reached through a symlinked ancestor', () => {
    const parent = join(root, 'real-parent');
    mkdirSync(parent);
    fakeHome(join(parent, 'agy'));
    symlinkSync(parent, join(root, 'linked-parent'));
    expect(check(join(root, 'linked-parent/agy'))).toBe('home has a linked ancestor');
  });

  test.each([0o770, 0o702, 0o720])('refuses a home with mode %o', (mode) => {
    const home = fakeHome(join(root, 'agy-open'));
    chmodSync(home, mode);
    expect(check(home)).toBe('home is writable by others');
  });

  test('refuses the everyday home, a home inside it, and a home that contains it', () => {
    fakeHome(everyday);
    expect(check(everyday)).toBe('home is the everyday home');
    const inside = fakeHome(join(everyday, 'agy'));
    expect(check(inside)).toBe('home is inside the everyday home');
    const outer = join(root, 'outer');
    mkdirSync(outer);
    fakeHome(outer);
    const nestedEveryday = join(outer, 'me');
    mkdirSync(nestedEveryday);
    expect(validateOwnerAgyHome(outer, { everydayHome: nestedEveryday })).toEqual({
      ok: false,
      reason: 'home contains the everyday home',
    });
  });

  test('refuses an everyday home given through a link to the candidate', () => {
    const home = fakeHome(join(root, 'agy-strict'));
    symlinkSync(home, join(root, 'everyday-alias'));
    expect(validateOwnerAgyHome(home, { everydayHome: join(root, 'everyday-alias') })).toEqual({
      ok: false,
      reason: 'home is the everyday home',
    });
  });

  test('admits a sibling whose name starts with the everyday home name', () => {
    const home = fakeHome(join(root, 'everyday-agy'));
    expect(check(home)).toBe('ok');
  });

  test('refuses a home with no agy settings (not provisioned)', () => {
    const home = join(root, 'agy-empty');
    mkdirSync(home, { mode: 0o700 });
    expect(check(home)).toBe('home has no agy settings (not provisioned)');
  });

  test('refuses linked agy settings, or settings under a linked .gemini', () => {
    const home = fakeHome(join(root, 'agy-linked-settings'));
    const elsewhere = join(root, 'elsewhere.json');
    writeFileSync(elsewhere, '{"toolPermission":"strict"}');
    rmSync(join(home, AGY_SETTINGS_RELATIVE));
    symlinkSync(elsewhere, join(home, AGY_SETTINGS_RELATIVE));
    expect(check(home)).toBe('agy settings is a link');

    const other = fakeHome(join(root, 'agy-linked-gemini'));
    fakeHome(join(root, 'gemini-holder'));
    rmSync(join(other, '.gemini'), { recursive: true });
    symlinkSync(join(root, 'gemini-holder/.gemini'), join(other, '.gemini'));
    expect(check(other)).toBe('agy settings has a linked ancestor');
  });

  test('refuses a linked entry in .gemini/config, and a linked .gemini/config root', () => {
    const home = fakeHome(join(root, 'agy-linked-entry'));
    const target = join(root, 'config-target.json');
    writeFileSync(target, '{}');
    rmSync(join(home, AGY_USER_CONFIG_RELATIVE, 'config.json'));
    symlinkSync(target, join(home, AGY_USER_CONFIG_RELATIVE, 'config.json'));
    expect(check(home)).toBe('user config entry config.json is not a file');

    const other = fakeHome(join(root, 'agy-linked-root'));
    const realConfig = join(root, 'real-config');
    mkdirSync(realConfig);
    rmSync(join(other, AGY_USER_CONFIG_RELATIVE), { recursive: true });
    symlinkSync(realConfig, join(other, AGY_USER_CONFIG_RELATIVE));
    expect(check(other)).toBe('user config root is a link');
  });

  test('refuses a home whose user config holds hooks', () => {
    const home = fakeHome(join(root, 'agy-hooks'));
    writeFileSync(join(home, AGY_USER_CONFIG_RELATIVE, 'hooks.json'), '{}');
    expect(check(home)).toBe('user config entry hooks.json');
  });

  test('the sign-in token is the file the #1923 setup copied', () => {
    expect(AGY_SIGN_IN_TOKEN_RELATIVE).toBe('.gemini/antigravity-cli/antigravity-oauth-token');
  });

  test('refuses a home with settings but no sign-in token (not signed in)', () => {
    const home = fakeHome(join(root, 'agy-settings-only'));
    rmSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE));
    expect(check(home)).toBe('home is not signed in (no agy sign-in token)');
  });

  test('refuses a linked sign-in token, even one pointing at a valid token', () => {
    const home = fakeHome(join(root, 'agy-linked-token'));
    const elsewhere = join(root, 'elsewhere-token');
    writeFileSync(elsewhere, 'fake-token', { mode: 0o600 });
    rmSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE));
    symlinkSync(elsewhere, join(home, AGY_SIGN_IN_TOKEN_RELATIVE));
    expect(check(home)).toBe('agy sign-in token is a link');
  });

  test('refuses a sign-in token that is a directory', () => {
    const home = fakeHome(join(root, 'agy-dir-token'));
    rmSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE));
    mkdirSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE), { mode: 0o700 });
    expect(check(home)).toBe('agy sign-in token is not a regular file');
  });

  test.each([0o640, 0o604, 0o660, 0o644, 0o610])('refuses a sign-in token with mode %o', (mode) => {
    const home = fakeHome(join(root, 'agy-open-token'));
    chmodSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE), mode);
    expect(check(home)).toBe('agy sign-in token is open to group or others');
  });

  test('refuses an empty sign-in token', () => {
    const home = fakeHome(join(root, 'agy-empty-token'));
    writeFileSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE), '');
    expect(check(home)).toBe('agy sign-in token is empty');
  });

  test('never opens the sign-in token: a mode 0000 token still passes', () => {
    const home = fakeHome(join(root, 'agy-signed-in'));
    const token = join(home, AGY_SIGN_IN_TOKEN_RELATIVE);
    writeFileSync(token, 'not-a-real-token');
    chmodSync(token, 0o000);
    try {
      // This user cannot open a 0000 file, so a pass shows the check never opened it.
      expect(() => readFileSync(token)).toThrow();
      expect(check(home)).toBe('ok');
      expect(statSync(token).mode & 0o777).toBe(0);
    } finally {
      chmodSync(token, 0o600);
    }
    expect(readFileSync(token, 'utf8')).toBe('not-a-real-token');
  });
});
