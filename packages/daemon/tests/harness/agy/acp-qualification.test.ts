/**
 * Card A3: the ACP workspace guard, launch environment and qualification receipt, on real
 * directories (no agy process; the live behavior is `acp-policy-live.ts`).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AGY_ACP_ARGS,
  AGY_SETTINGS_RELATIVE,
  AGY_USER_CONFIG_RELATIVE,
  type AcpQualificationReceipt,
  buildAcpEnv,
  checkAcpWorkspace,
  fileSha256,
  readUserConfig,
  verifyAcpReceipt,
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
    const receipt: AcpQualificationReceipt = {
      schema: 1,
      binary: { path: binary, sha256: fileSha256(binary), version: '1.5.31' },
      home,
      settings: {
        sha256: fileSha256(join(home, AGY_SETTINGS_RELATIVE)),
        json: { toolPermission: 'strict' },
      },
      userConfig,
      args: [...AGY_ACP_ARGS],
      envKeys: ['HOME', 'PATH', 'TMPDIR'],
      qualifiedAt: '2026-12-15T00:00:00.000Z',
    };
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
      'settings bytes',
      (h: string) =>
        writeFileSync(join(h, AGY_SETTINGS_RELATIVE), '{"toolPermission":"always-proceed"}'),
      'settings differ',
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

  test('retires when the settings file is gone', () => {
    const { home, binary, receipt } = qualifiedHome();
    rmSync(join(home, AGY_SETTINGS_RELATIVE));
    expect(verifyAcpReceipt(receipt, { binaryPath: binary, home })).toEqual({
      ok: false,
      reason: 'settings missing',
    });
  });
});
