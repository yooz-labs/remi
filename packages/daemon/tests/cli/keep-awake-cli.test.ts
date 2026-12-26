import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { updateWatchdog } from '../../src/cli/cmd-keep-awake.ts';
import {
  PLUTIL_PATH,
  WATCHDOG_LABEL,
  removalText,
  setupText,
  watchdogAgentPlistPath,
  watchdogScriptPath,
} from '../../src/power/level2-commands.ts';
import { leasePath } from '../../src/power/level2-lease.ts';
import { LEVEL2_DEFAULTS } from '../../src/power/level2-settings.ts';
import { readRootDomain } from '../../src/power/readings/root-domain.ts';
import { buildWatchdogScript, revertFailedMarkerPath } from '../../src/power/watchdog-script.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';
import { pollUntil } from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const ENTRY = join(import.meta.dir, '../../src/entry.ts');
const macTest = test.skipIf(process.platform !== 'darwin');

function runCli(args: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawnSync([process.execPath, ENTRY, 'keep-awake', ...args], { env, cwd });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

macTest('setup and remove print the exact owner instructions in an isolated home', () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'remi-awake-cli-text-'));
  const remiHome = join(home, 'state');
  const env = { ...NO_AGENT_STATE, HOME: home, REMI_HOME: remiHome, PATH: '/usr/bin:/bin' };
  try {
    const user = userInfo().username;
    expect(runCli(['setup'], env, home)).toEqual({
      code: 0,
      out: setupText({ user, remiHome }),
      err: '',
    });
    expect(runCli(['remove'], env, home)).toEqual({
      code: 0,
      out: removalText({ remiHome }),
      err: '',
    });
    for (const args of [
      ['start', '--hours', '2.5'],
      ['start', '--hours', '-1'],
      ['start', '--hours', '0'],
      ['extend', '--hours'],
      ['status', '--hours', '2'],
      ['watchdog', 'bootstrap'],
      ['unknown', '--unexpected', 'stop'],
    ]) {
      expect(runCli(args, env, home)).toMatchObject({
        code: 2,
        err: expect.stringContaining('experimental Level 2'),
      });
    }
    expect(fs.existsSync(join(home, 'Library', 'LaunchAgents'))).toBe(false);
    expect(fs.existsSync(remiHome)).toBe(false);
    expect(runCli([], env, home)).toMatchObject({
      code: 1,
      err: expect.stringContaining('No remi hub is running'),
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

macTest('watchdog lifecycle uses only temporary HOME and REMI_HOME files', () => {
  const home = fs.mkdtempSync(join(tmpdir(), 'remi-awake-cli-watchdog-'));
  const remiDir = join(home, 'state');
  const plist = watchdogAgentPlistPath(home);
  const script = watchdogScriptPath(remiDir);
  const lease = leasePath(remiDir);
  const calls: string[][] = [];
  const settings = {
    ...LEVEL2_DEFAULTS,
    watchdog_interval_seconds: 95,
    watchdog_command_deadline_seconds: 7,
  };
  const domain = `gui/${process.getuid?.()}`;
  const service = `${domain}/${WATCHDOG_LABEL}`;
  let loaded = false;
  let failed = '';
  const paths = {
    home,
    remiDir,
    runLaunchctl: (args: string[]) => {
      calls.push(args);
      if (args[0] === failed) return { exitCode: 1, stderr: 'launchctl refused' };
      if (args[0] === 'print') return { exitCode: loaded ? 0 : 113, stderr: '' };
      loaded = args[0] === 'bootstrap';
      return { exitCode: 0, stderr: '' };
    },
  };
  try {
    updateWatchdog('install', settings, paths);
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootstrap', domain, plist],
    ]);
    expect(fs.statSync(script).mode & 0o777).toBe(0o700);
    expect(fs.statSync(plist).mode & 0o777).toBe(0o644);
    expect(fs.readFileSync(script, 'utf8')).toBe(
      buildWatchdogScript({ remiHome: remiDir, commandDeadlineSeconds: 7 }),
    );
    expect(Bun.spawnSync([PLUTIL_PATH, '-lint', plist]).exitCode).toBe(0);
    const interval = Bun.spawnSync([
      PLUTIL_PATH,
      '-extract',
      'StartInterval',
      'raw',
      '-o',
      '-',
      plist,
    ]);
    expect(interval.stdout.toString().trim()).toBe('95');

    updateWatchdog('install', { ...settings, watchdog_interval_seconds: 96 }, paths);
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
      ['bootstrap', domain, plist],
    ]);
    expect(() =>
      updateWatchdog('uninstall', settings, { ...paths, remiDir: join(home, 'other') }),
    ).toThrow('matched to this REMI_HOME');
    fs.writeFileSync(lease, 'lease still present');
    expect(() => updateWatchdog('uninstall', settings, paths)).toThrow('keep-awake stop');
    expect(calls).toEqual([]);
    fs.unlinkSync(lease);

    failed = 'bootout';
    expect(() => updateWatchdog('uninstall', settings, paths)).toThrow('launchctl refused');
    expect(fs.existsSync(script)).toBe(true);
    expect(fs.existsSync(plist)).toBe(true);
    calls.length = 0;
    failed = '';
    updateWatchdog('uninstall', settings, paths);
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
    ]);
    expect(fs.existsSync(script)).toBe(false);
    expect(fs.existsSync(plist)).toBe(false);

    failed = 'bootstrap';
    expect(() => updateWatchdog('install', settings, paths)).toThrow('Could not load');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

macTest(
  'real TLS hub returns status and distinguishes policy refusal from HTTP failure',
  async () => {
    expect((await readRootDomain()).sleepDisabled).toBe('no');
    const fixture = directTlsFixture();
    fs.appendFileSync(
      fixture.configPath,
      '\n[awake]\nlevel2 = false\nlevel2_start_battery_percent = 33\nendpoint_body_max_bytes = 40\n',
    );
    const port = await reserveRange(1, 50, '127.0.0.1');
    const proc = Bun.spawn(
      [
        process.execPath,
        ENTRY,
        'serve',
        '--port',
        String(port),
        '--no-mdns',
        '--no-relay',
        '--no-telegram',
      ],
      {
        cwd: fixture.work,
        env: fixture.env,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const stdout = new Response(proc.stdout).text();
    const stderr = new Response(proc.stderr).text();
    const run = (...args: string[]) => runCli(args, fixture.env, fixture.work);
    try {
      const statusFile = join(fixture.home, 'daemon-status.json');
      await pollUntil(
        () => fs.existsSync(statusFile) || proc.exitCode !== null,
        5000,
        'hub status',
      );
      if (proc.exitCode !== null) throw new Error(await stderr);
      const marker = revertFailedMarkerPath(fixture.home);
      fs.mkdirSync(join(fixture.home, 'keep-awake'), { recursive: true });
      fs.writeFileSync(marker, 'a prior failed revert');
      const status = run('status');
      expect(status.code).toBe(0);
      for (const value of [
        'level2: disabled',
        'Sudoers file:',
        'Boot LaunchDaemon file:',
        'Watchdog LaunchAgent file: missing',
        'Watchdog script: missing',
        'revert-failed marker: present',
        'Warning: awake.level2_start_battery_percent',
      ]) {
        expect(status.out).toContain(value);
      }
      expect(run('start', '--hours', '1')).toMatchObject({
        code: 1,
        out: expect.stringContaining('"lastRefusal": "disabled"'),
      });
      expect(run('extend')).toMatchObject({
        code: 1,
        out: expect.stringContaining('"lastRefusal": "disabled"'),
      });
      expect(run('extend', '--hours', '9007199254740991')).toMatchObject({
        code: 1,
        err: expect.stringContaining('HTTP 400'),
      });
      proc.kill('SIGTERM');
      await pollUntil(() => proc.exitCode !== null, 5000, 'clean SIGTERM exit');
      expect(await proc.exited).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      await proc.exited;
      await Promise.all([stdout, stderr]);
      fixture.cleanup();
    }
  },
  20_000,
);
