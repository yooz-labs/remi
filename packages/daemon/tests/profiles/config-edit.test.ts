import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateId } from '@remi/shared';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { CLI_TS, isolatedEnv } from '../integration/hub-test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function mkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-config-edit-'));
  const remi = path.join(root, '.remi');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(remi, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!/bin/sh\nprintf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'\n`,
    { mode: 0o700 },
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const res = Bun.spawnSync([process.execPath, CLI_TS, 'profile', ...args], {
      cwd: root,
      env: isolatedEnv(root, { PATH: `${bin}:/usr/bin:/bin`, REMI_HOME: remi }),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  };
  return { root, remi, bin, configPath: path.join(remi, 'config.toml'), run };
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

describe('remi profile rename, remove, remote, and show devices state', () => {
  test('rename, remote, show, and remove preserve comments and surrounding tables and keep directories', () => {
    const f = mkFixture();
    const claudeDir = path.join(f.root, 'work-claude');
    const codexDir = path.join(f.root, 'work-codex');
    const otherDir = path.join(f.root, 'other-claude');
    for (const d of [claudeDir, codexDir, otherDir]) fs.mkdirSync(d);

    const prefix = `# Top comment
[daemon]
bind = "127.0.0.1" # keep inline

# Above work
`;
    const suffix = `
# Below work, before other
[profiles.other]
label = "Other"

[profiles.other.claude]
dir = ${JSON.stringify(otherDir)}
expects = "subscription"
`;
    fs.writeFileSync(
      f.configPath,
      `${prefix}[profiles.work]
label = "Old Work" # keep comment

[profiles.work.claude]
dir = ${JSON.stringify(claudeDir)}
expects = "subscription"

[profiles.work.codex]
dir = ${JSON.stringify(codexDir)}
expects = "subscription"
${suffix}`,
    );

    const renamed = f.run('rename', 'work', '--label', 'Work Renamed');
    expect(renamed.code).toBe(0);
    expect(renamed.out.trim()).toBe('Profile work is now labeled Work Renamed.');
    const afterRename = fs.readFileSync(f.configPath, 'utf8');
    expect(afterRename).toContain('label = "Work Renamed" # keep comment');
    expect(afterRename.startsWith(prefix)).toBe(true);
    expect(afterRename.endsWith(suffix)).toBe(true);

    // Default show starts as visible
    expect(f.run('show', 'work').out).toContain('devices: visible');

    const hidden = f.run('remote', 'work', 'hidden');
    expect(hidden.code).toBe(0);
    expect(hidden.out.trim()).toBe('Devices cannot see profile work or its sessions.');
    expect(f.run('show', 'work').out).toContain('devices: hidden');

    const visible = f.run('remote', 'work', 'visible');
    expect(visible.code).toBe(0);
    expect(visible.out.trim()).toBe(
      'Devices can see profile work and its sessions, but cannot start sessions in it.',
    );
    expect(f.run('show', 'work').out).toContain('devices: visible');

    const selectable = f.run('remote', 'work', 'selectable');
    expect(selectable.code).toBe(0);
    expect(selectable.out.trim()).toBe('Devices can see profile work and start sessions in it.');
    expect(f.run('show', 'work').out).toContain('devices: selectable');

    const afterRemote = fs.readFileSync(f.configPath, 'utf8');
    expect(afterRemote.startsWith(prefix)).toBe(true);
    expect(afterRemote.endsWith(suffix)).toBe(true);
    expect(afterRemote).toContain('remote_visible = true');
    expect(afterRemote).toContain('remote_selectable = true');

    const removed = f.run('remove', 'work');
    expect(removed.code).toBe(0);
    expect(removed.out).toBe(
      `Removed profile work from config.toml. Its directories stay on disk:\n${claudeDir}\n${codexDir}\nSessions recorded in this profile cannot be resumed.\n`,
    );
    expect(fs.existsSync(claudeDir)).toBe(true);
    expect(fs.existsSync(codexDir)).toBe(true);
    const afterRemove = fs.readFileSync(f.configPath, 'utf8');
    expect(afterRemove).toBe(`${prefix}${suffix}`);
  });

  test('refuses layout variations, default, unknown id, machine default, running session, and unreadable store byte-identically', () => {
    const f = mkFixture();
    const claudeDir = path.join(f.root, 'work-claude');
    fs.mkdirSync(claudeDir);

    // 1. Non-standard TOML layouts
    for (const content of [
      `[profiles."work"]\nlabel = "Work"\n[profiles.work.claude]\ndir = ${JSON.stringify(claudeDir)}\nexpects = "subscription"\n`,
      `[profiles]\nwork.label = "Work"\nwork.claude.dir = ${JSON.stringify(claudeDir)}\nwork.claude.expects = "subscription"\n`,
      `[profiles]\nwork = { label = "Work", claude = { dir = ${JSON.stringify(claudeDir)}, expects = "subscription" } }\n`,
    ]) {
      fs.writeFileSync(f.configPath, content);
      const before = sha256(f.configPath);
      for (const args of [
        ['rename', 'work', '--label', 'New'],
        ['remote', 'work', 'selectable'],
        ['remove', 'work'],
      ]) {
        const res = f.run(...args);
        expect(res.code).toBe(1);
        expect(res.err.trim()).toBe(
          'Profile work is not written as [profiles.work] tables in config.toml; edit it by hand.',
        );
        expect(sha256(f.configPath)).toBe(before);
      }
    }

    // 2. Standard layout: default, unknown, machine default, running session, unreadable store
    fs.writeFileSync(
      f.configPath,
      `[profiles]\ndefault = "work"\n[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\ndir = ${JSON.stringify(claudeDir)}\nexpects = "subscription"\n`,
    );
    const before = sha256(f.configPath);
    for (const args of [
      ['rename', 'default', '--label', 'X'],
      ['remote', 'default', 'hidden'],
      ['remove', 'default'],
    ]) {
      const res = f.run(...args);
      expect(res.code).toBe(1);
      expect(res.err.trim()).toBe('The built-in default cannot be changed.');
      expect(sha256(f.configPath)).toBe(before);
    }

    const unknown = f.run('rename', 'missing', '--label', 'X');
    expect(unknown.code).toBe(1);
    expect(unknown.err.trim()).toBe('Unknown profile missing. Run remi profile ls.');
    expect(sha256(f.configPath)).toBe(before);

    const machineDefault = f.run('remove', 'work');
    expect(machineDefault.code).toBe(1);
    expect(machineDefault.err.trim()).toBe(
      "Profile work is this machine's default. Change [profiles] default in config.toml first.",
    );
    expect(sha256(f.configPath)).toBe(before);

    // Without machine default, refuse running session and unreadable store
    fs.writeFileSync(
      f.configPath,
      `[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\ndir = ${JSON.stringify(claudeDir)}\nexpects = "subscription"\n`,
    );
    const beforeRemove = sha256(f.configPath);
    const sessionId = generateId();
    new SessionStore(path.join(f.remi, 'sessions.json')).save({
      remiSessionId: sessionId,
      claudeSessionId: null,
      projectPath: f.root,
      port: 46123,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      profile: 'work',
    });
    const registry = new SessionRegistryFile(path.join(f.remi, 'live-sessions'));
    registry.register({
      sessionId,
      pid: process.pid,
      wsPort: 46123,
      hookPort: 46124,
      projectPath: f.root,
      name: 'live-work',
      startedAt: new Date().toISOString(),
    });
    const inUse = f.run('remove', 'work');
    expect(inUse.code).toBe(1);
    expect(inUse.err.trim()).toBe('A session is running in profile work. End it first.');
    expect(sha256(f.configPath)).toBe(beforeRemove);

    registry.unregister(sessionId);
    fs.writeFileSync(path.join(f.remi, 'sessions.json'), '{broken-json');
    const unreadable = f.run('remove', 'work');
    expect(unreadable.code).toBe(1);
    expect(unreadable.err.trim()).toBe(
      'Could not check for running sessions; nothing was changed.',
    );
    expect(sha256(f.configPath)).toBe(beforeRemove);
  });

  test('preserves P1D sharing symlinks and atomic rollback after edit refactoring', async () => {
    const f = mkFixture();
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.writeFileSync(path.join(f.root, '.claude', 'CLAUDE.md'), 'shared-doc');
    fs.mkdirSync(path.join(f.root, '.codex'));
    fs.writeFileSync(path.join(f.root, '.codex', 'AGENTS.md'), 'codex-doc');

    const blockedCodex = path.join(f.remi, 'p', 'blocked', 'codex');
    fs.mkdirSync(blockedCodex, { recursive: true });
    fs.chmodSync(blockedCodex, 0o500);
    fs.writeFileSync(f.configPath, '# keep intact\n');
    try {
      const failed = f.run('add', 'blocked', '--claude', '--codex');
      expect(failed.code).toBe(1);
      expect(fs.readFileSync(f.configPath, 'utf8')).toBe('# keep intact\n');
      expect(fs.existsSync(path.join(f.remi, 'p', 'blocked', 'claude'))).toBe(false);
    } finally {
      fs.chmodSync(blockedCodex, 0o700);
    }

    const ok = f.run('add', 'shared', '--label', 'Shared', '--claude');
    expect(ok.code).toBe(0);
    expect(fs.readlinkSync(path.join(f.remi, 'p', 'shared', 'claude', 'CLAUDE.md'))).toBe(
      path.join(f.root, '.claude', 'CLAUDE.md'),
    );
    expect(
      fs.existsSync(path.join(f.remi, 'p', 'shared', 'claude', '.remi-shared-entries.json')),
    ).toBe(true);
  });

  test('add and rename accept --label values starting with -- and --label=..., and add rejects reserved/invalid ids upfront', () => {
    const f = mkFixture();

    for (const [badId, expectedErr] of [
      ['check_interval_seconds', 'profiles: invalid profile id'],
      ['check_timeout_seconds', 'profiles: invalid profile id'],
      ['default', 'profiles.default: reserved for the built-in profile and machine default'],
    ] as const) {
      const bad = f.run('add', badId, '--claude');
      expect(bad.code).toBe(1);
      expect(bad.err).toContain(expectedErr);
      expect(fs.existsSync(f.configPath)).toBe(false);
      expect(fs.existsSync(path.join(f.remi, 'p', badId))).toBe(false);
    }

    const dashAdd = f.run('add', 'dash-one', '--label', '--work', '--claude');
    expect(dashAdd.code).toBe(0);
    expect(f.run('show', 'dash-one').out).toContain('label: --work');

    const eqAdd = f.run('add', 'dash-two', '--label=--two', '--claude');
    expect(eqAdd.code).toBe(0);
    expect(f.run('show', 'dash-two').out).toContain('label: --two');

    const dashRename = f.run('rename', 'dash-one', '--label', '--renamed');
    expect(dashRename.code).toBe(0);
    expect(dashRename.out.trim()).toBe('Profile dash-one is now labeled --renamed.');

    const eqRename = f.run('rename', 'dash-two', '--label=--eq-renamed');
    expect(eqRename.code).toBe(0);
    expect(eqRename.out.trim()).toBe('Profile dash-two is now labeled --eq-renamed.');
  });
});
