import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProtocolMessage, createProfileStatusRequest, serialize } from '@remi/shared';
import { DEFAULT_CONFIG, formatConfig, parseConfigText } from '../../src/config/config.ts';
import {
  parseProfiles,
  profileCheckIntervalSeconds,
  profileCheckTimeoutSeconds,
} from '../../src/profiles/profile-config.ts';
import {
  CLI_TS,
  cleanupHub,
  connectAndHello,
  isolatedEnv,
  makeIsolatedDirs,
  pollUntil,
  spawnHub,
} from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function createTempSetup() {
  const { home, work } = makeIsolatedDirs();
  const remi = path.join(home, '.remi');
  const bin = path.join(home, 'bin');
  const profileDir = path.join(home, 'profile-claude');
  for (const dir of [remi, bin, profileDir]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
  cleanups.push(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });
  return { home, work, remi, bin, profileDir, configPath: path.join(remi, 'config.toml') };
}

describe('profile check timing settings', () => {
  test('defaults omit optional fields on empty config and resolve to 15s and 10s', () => {
    const empty = parseProfiles(undefined);
    expect(empty).toEqual({ entries: {}, notices: [] });
    expect(profileCheckIntervalSeconds(empty)).toBe(15);
    expect(profileCheckTimeoutSeconds(empty)).toBe(10);

    const parsed = parseProfiles({
      work: { label: 'Work', claude: { expects: 'subscription' } },
    });
    expect('entries' in parsed).toBe(true);
    if ('entries' in parsed) {
      expect(parsed.checkIntervalSeconds).toBeUndefined();
      expect(parsed.checkTimeoutSeconds).toBeUndefined();
      expect(parsed.notices).toEqual([]);
    }
    expect(profileCheckIntervalSeconds(parsed)).toBe(15);
    expect(profileCheckTimeoutSeconds(parsed)).toBe(10);

    const formatted = formatConfig(DEFAULT_CONFIG, '/nonexistent/config.toml');
    expect(formatted).toContain('check_interval_seconds = 15');
    expect(formatted).toContain('check_timeout_seconds = 10');
  });

  test('out-of-range finite numbers clamp with notices and keep profiles enabled', () => {
    for (const [raw, expected] of [
      [0, 1],
      [-1, 1],
      [4000, 3600],
      [15.6, 16],
    ] as const) {
      const result = parseProfiles({
        check_interval_seconds: raw,
        work: { label: 'Work', claude: { expects: 'subscription' } },
      });
      expect('entries' in result).toBe(true);
      if ('entries' in result) {
        expect(result.entries['work']?.label).toBe('Work');
        expect(result.checkIntervalSeconds).toBe(expected);
        expect(profileCheckIntervalSeconds(result)).toBe(expected);
        expect(result.notices).toEqual([
          `profiles.check_interval_seconds: expected 1 to 3600 seconds; using ${expected}`,
        ]);
      }
    }

    for (const [raw, expected] of [
      [0, 1],
      [200, 120],
    ] as const) {
      const result = parseProfiles({
        check_timeout_seconds: raw,
        work: { label: 'Work', claude: { expects: 'subscription' } },
      });
      expect('entries' in result).toBe(true);
      if ('entries' in result) {
        expect(result.entries['work']?.label).toBe('Work');
        expect(result.checkTimeoutSeconds).toBe(expected);
        expect(profileCheckTimeoutSeconds(result)).toBe(expected);
        expect(result.notices).toEqual([
          `profiles.check_timeout_seconds: expected 1 to 120 seconds; using ${expected}`,
        ]);
      }
    }
  });

  test('non-finite and non-number values load defaults with notices and keep profiles enabled', () => {
    for (const bad of ['15', Number.POSITIVE_INFINITY, Number.NaN, true]) {
      const result = parseProfiles({
        check_interval_seconds: bad,
        check_timeout_seconds: bad,
        work: { label: 'Work', claude: { expects: 'subscription' } },
      });
      expect('entries' in result).toBe(true);
      if ('entries' in result) {
        expect(result.entries['work']?.label).toBe('Work');
        expect(result.checkIntervalSeconds).toBe(15);
        expect(result.checkTimeoutSeconds).toBe(10);
        expect(result.notices).toEqual([
          'profiles.check_interval_seconds: expected 1 to 3600 seconds; using 15',
          'profiles.check_timeout_seconds: expected 1 to 120 seconds; using 10',
        ]);
      }
    }

    const toml = parseConfigText(
      `[profiles]\ncheck_interval_seconds = "15"\ncheck_timeout_seconds = inf\n[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\nexpects = "subscription"\n`,
    );
    expect('entries' in toml.config.profiles).toBe(true);
    if ('entries' in toml.config.profiles) {
      expect(toml.config.profiles.checkIntervalSeconds).toBe(15);
      expect(toml.config.profiles.checkTimeoutSeconds).toBe(10);
      expect(toml.config.profiles.notices).toHaveLength(2);
    }
  });

  test('boot prints every notice in remiConfig.profiles.notices', () => {
    const f = createTempSetup();
    fs.writeFileSync(
      f.configPath,
      `[profiles]\ncheck_interval_seconds = 0\ncheck_timeout_seconds = 200\n[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\ndir = ${JSON.stringify(f.profileDir)}\nexpects = "subscription"\n`,
    );
    const result = Bun.spawnSync([process.execPath, CLI_TS, 'config'], {
      cwd: f.work,
      env: isolatedEnv(f.home, { PATH: `${f.bin}:/usr/bin:/bin` }),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    expect(stderr).toContain(
      'profiles.check_interval_seconds: expected 1 to 3600 seconds; using 1',
    );
    expect(stderr).toContain(
      'profiles.check_timeout_seconds: expected 1 to 120 seconds; using 120',
    );
    expect(stdout).toContain('check_interval_seconds = 1');
    expect(stdout).toContain('check_timeout_seconds = 120');
  });

  test('launch check, profile ls, and hub status honor check_timeout_seconds', async () => {
    const f = createTempSetup();
    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh
if [ "$1 $2 $3" = 'auth status --json' ]; then
  sleep 4
  printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
  exit 0
fi
`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      f.configPath,
      `[profiles]\ncheck_timeout_seconds = 1\n[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\ndir = ${JSON.stringify(f.profileDir)}\nexpects = "subscription"\n`,
    );
    const env = isolatedEnv(f.home, { PATH: `${f.bin}:/usr/bin:/bin` });

    const ls = Bun.spawnSync([process.execPath, CLI_TS, 'profile', 'ls'], {
      cwd: f.work,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(ls.exitCode).toBe(0);
    expect(ls.stdout.toString()).toContain('claude: unknown (timeout)');

    const launchPort = await reserveRange(1, 50, DEFAULT_CONFIG.daemon.bind);
    const launch = Bun.spawnSync(
      [
        process.execPath,
        CLI_TS,
        '--port',
        String(launchPort),
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--no-auth',
        '--remi-profile',
        'work',
      ],
      { cwd: f.work, env, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(launch.exitCode).not.toBe(0);
    expect(launch.stderr.toString()).toContain(
      'Could not confirm the sign-in of profile work (timeout)',
    );

    const hubPort = await reserveRange(20, 50, DEFAULT_CONFIG.daemon.bind);
    const hub = await spawnHub(
      { home: f.home, work: f.work },
      { PATH: `${f.bin}:/usr/bin:/bin`, REMI_PORT: String(hubPort) },
      CLI_TS,
      hubPort,
    );
    cleanups.push(() => cleanupHub(hub));
    const { ws, received } = await connectAndHello(hub.port);
    try {
      const req = createProfileStatusRequest();
      ws.send(serialize(req));
      await pollUntil(
        () =>
          received.some(
            (m): m is Extract<ProtocolMessage, { type: 'profile_status_response' }> =>
              m.type === 'profile_status_response' && m.requestId === req.id,
          ),
        10_000,
        'profile_status_response timeout test',
      );
      const res = received.find(
        (m): m is Extract<ProtocolMessage, { type: 'profile_status_response' }> =>
          m.type === 'profile_status_response' && m.requestId === req.id,
      );
      expect(res?.profiles.find((p) => p.id === 'work')?.harnesses[0]).toMatchObject({
        harness: 'claude',
        login: 'unknown',
        reason: 'timeout',
      });
    } finally {
      ws.close();
    }
  }, 30_000);
});
