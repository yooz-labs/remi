import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { CAPABILITY_HEADER, loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { runKeepAwakeCommand, updateWatchdog } from '../../src/cli/cmd-keep-awake.ts';
import { LOCAL_KEEP_AWAKE_PATH } from '../../src/cli/handlers/keep-awake-http.ts';
import {
  PLUTIL_PATH,
  SH_PATH,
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

function localFixture() {
  const home = fs.mkdtempSync(join(tmpdir(), 'remi-awake-cli-'));
  const remiDir = join(home, 'state');
  const env = { ...NO_AGENT_STATE, HOME: home, REMI_HOME: remiDir, PATH: '/usr/bin:/bin' };
  return {
    home,
    remiDir,
    env,
    run: (...args: string[]) => runCli(args, env, home),
    writeConfig: (text: string) => {
      fs.mkdirSync(remiDir, { recursive: true });
      fs.writeFileSync(join(remiDir, 'config.toml'), text);
    },
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

test('refuses Level 2 on non-macOS without reading config', async () => {
  let configReads = 0;
  const code = await runKeepAwakeCommand(
    ['status'],
    () => {
      configReads++;
      return { settings: LEVEL2_DEFAULTS, warnings: [] };
    },
    { platform: 'linux' },
  );
  expect(code).toBe(1);
  expect(configReads).toBe(0);
});

macTest('setup and remove print the exact owner instructions in an isolated home', () => {
  const { home, remiDir: remiHome, run, cleanup } = localFixture();
  try {
    const user = userInfo().username;
    expect(run('setup')).toEqual({
      code: 0,
      out: setupText({ user, remiHome }),
      err: '',
    });
    expect(run('remove')).toEqual({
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
      expect(run(...args)).toMatchObject({
        code: 2,
        err: expect.stringContaining('experimental Level 2'),
      });
    }
    expect(fs.existsSync(join(home, 'Library', 'LaunchAgents'))).toBe(false);
    expect(fs.existsSync(remiHome)).toBe(false);
  } finally {
    cleanup();
  }
});

macTest('invalid config still permits cleanup commands and argument validation', () => {
  const { remiDir, run, writeConfig, cleanup } = localFixture();
  try {
    writeConfig('[awake]\nlevel1 = "invalid"\n');
    expect(run('setup')).toMatchObject({
      code: 1,
      err: expect.stringContaining('Invalid awake.level1'),
    });
    expect(run('remove')).toEqual({ code: 0, out: removalText({ remiHome: remiDir }), err: '' });
    expect(run('status', '--hours', '2')).toMatchObject({
      code: 2,
      err: expect.stringContaining('experimental Level 2'),
    });
    // The lease refusal proves dispatch reached uninstall without touching launchd.
    const lease = leasePath(remiDir);
    fs.mkdirSync(join(remiDir, 'keep-awake'));
    fs.writeFileSync(lease, 'lease still present');
    expect(run('watchdog', 'uninstall')).toMatchObject({
      code: 1,
      err: expect.stringContaining('Run remi keep-awake stop first.'),
    });
  } finally {
    cleanup();
  }
});

macTest('extend requires explicit hours when the configured default is fractional', () => {
  const { run, writeConfig, cleanup } = localFixture();
  try {
    writeConfig('[awake]\nlevel2_default_hours = 2.5\n');
    expect(run('extend')).toMatchObject({
      code: 2,
      err: 'Specify --hours with a positive whole number to extend the hold.\n',
    });
  } finally {
    cleanup();
  }
});

macTest('status reports local warnings and files when the hub is absent', () => {
  const { home, remiDir, run, writeConfig, cleanup } = localFixture();
  try {
    writeConfig('[awake]\nlevel2_start_battery_percent = 33\n');
    fs.mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    fs.writeFileSync(watchdogAgentPlistPath(home), '');
    fs.mkdirSync(join(remiDir, 'keep-awake'));
    fs.writeFileSync(revertFailedMarkerPath(remiDir), 'a prior failed revert');
    const result = run();
    expect(result).toMatchObject({
      code: 1,
      err: expect.stringContaining('No remi hub is running'),
    });
    for (const line of [
      'Warning: awake.level2_start_battery_percent',
      'Sudoers file:',
      'Boot LaunchDaemon file:',
      'Watchdog LaunchAgent file: present',
      'Watchdog script: missing',
      'revert-failed marker: present',
    ]) {
      expect(result.out).toContain(line);
    }
  } finally {
    cleanup();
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
  let failNextBootstrap = false;
  let loadedScript = script;
  let beforeBootout = () => {};
  const paths = {
    home,
    remiDir,
    runLaunchctl: (args: string[]) => {
      calls.push(args);
      if (args[0] === 'bootout') beforeBootout();
      if (args[0] === 'bootstrap' && failNextBootstrap) {
        failNextBootstrap = false;
        return { exitCode: 1, stdout: '', stderr: 'launchctl refused' };
      }
      if (args[0] === failed) {
        return { exitCode: 1, stdout: '', stderr: 'launchctl refused' };
      }
      if (args[0] === 'print') {
        return {
          exitCode: loaded ? 0 : 113,
          stdout: `${service} = {\n\tpath = ${plist}\n\tprogram = ${SH_PATH}\n\targuments = {\n\t\t${SH_PATH}\n\t\t${loadedScript}\n\t}\n}\n`,
          stderr: '',
        };
      }
      loaded = args[0] === 'bootstrap';
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const install = (overrides: Partial<typeof settings> = {}) =>
    updateWatchdog({ action: 'install', settings: { ...settings, ...overrides } }, paths);
  const uninstall = () => updateWatchdog({ action: 'uninstall' }, paths);
  try {
    install();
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

    const oldScript = fs.readFileSync(script);
    const oldPlist = fs.readFileSync(plist);
    const expectOriginalFiles = () => {
      expect(fs.readFileSync(script)).toEqual(oldScript);
      expect(fs.readFileSync(plist)).toEqual(oldPlist);
    };
    const changes = { watchdog_interval_seconds: 96, watchdog_command_deadline_seconds: 8 };
    beforeBootout = expectOriginalFiles;

    failed = 'bootout';
    expect(() => install(changes)).toThrow('Could not unload');
    expectOriginalFiles();
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
    ]);
    failed = '';

    failNextBootstrap = true;
    expect(() => install(changes)).toThrow('Could not load');
    expectOriginalFiles();
    expect(loaded).toBe(true);
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
      ['bootstrap', domain, plist],
      ['bootstrap', domain, plist],
    ]);

    loadedScript = join(home, 'unexpected.sh');
    expect(uninstall).toThrow('does not match its expected plist and script');
    expect(calls.splice(0)).toEqual([['print', service]]);
    expectOriginalFiles();
    loadedScript = script;

    install(changes);
    beforeBootout = () => {};
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
      ['bootstrap', domain, plist],
    ]);
    expect(() =>
      updateWatchdog({ action: 'uninstall' }, { ...paths, remiDir: join(home, 'other') }),
    ).toThrow('matched to this REMI_HOME');
    fs.writeFileSync(lease, 'lease still present');
    expect(uninstall).toThrow('keep-awake stop');
    expect(calls).toEqual([]);
    fs.unlinkSync(lease);
    const claim = `${lease}.watchdog-123`;
    fs.writeFileSync(claim, 'claimed lease still present');
    expect(uninstall).toThrow('keep-awake stop');
    expect(calls).toEqual([]);
    fs.unlinkSync(claim);

    failed = 'bootout';
    expect(uninstall).toThrow('launchctl refused');
    expect(fs.existsSync(script)).toBe(true);
    expect(fs.existsSync(plist)).toBe(true);
    calls.length = 0;
    failed = '';
    uninstall();
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootout', service],
    ]);
    expect(fs.existsSync(script)).toBe(false);
    expect(fs.existsSync(plist)).toBe(false);

    failed = 'bootstrap';
    expect(install).toThrow('Could not load');
    expect(calls.splice(0)).toEqual([
      ['print', service],
      ['bootstrap', domain, plist],
    ]);
    expect(fs.existsSync(script)).toBe(false);
    expect(fs.existsSync(plist)).toBe(false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

macTest('plain IPv6 hub receives stop and arm and exercises CLI HTTP failures', async () => {
  const { env, home, remiDir, writeConfig, cleanup } = localFixture();
  writeConfig('[awake]\ncli_request_timeout_ms = 250\n');
  const token = loadOrCreateCapabilityToken(join(remiDir, 'capability.key'));
  const requests: {
    method: string | undefined;
    path: string | undefined;
    authorized: boolean;
    body: string;
  }[] = [];
  let reply: 'ok' | 'reverting' | 'unavailable' | 'invalid' | 'slow' = 'ok';
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({
      method: req.method,
      path: req.url,
      authorized: req.headers[CAPABILITY_HEADER] === token,
      body,
    });
    const ok = () => res.end(JSON.stringify({ v: 1, ok: true, status: { state: 'idle' } }));
    switch (reply) {
      case 'reverting':
        res.end(JSON.stringify({ v: 1, ok: false, status: { state: 'reverting' } }));
        break;
      case 'unavailable':
        res.writeHead(503).end();
        break;
      case 'invalid':
        res.end('{');
        break;
      case 'slow': {
        res.flushHeaders();
        // This response would succeed within the default timeout.
        const timer = setTimeout(ok, 2000);
        res.once('close', () => clearTimeout(timer));
        break;
      }
      case 'ok':
        ok();
        break;
    }
  });
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, ENTRY, 'keep-awake', ...args], {
      env,
      cwd: home,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, out, err };
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '::1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected an IPv6 listener');
    fs.writeFileSync(
      join(remiDir, 'daemon-status.json'),
      JSON.stringify({ pid: process.pid, mode: 'hub', wsPort: address.port, bind: '::1' }),
    );
    for (const action of ['stop', 'arm']) {
      expect(await run(action)).toEqual({ code: 0, out: 'level2: idle\n{}\n', err: '' });
      const received = requests.shift();
      expect(received).toMatchObject({
        method: 'POST',
        path: LOCAL_KEEP_AWAKE_PATH,
        authorized: true,
        body: expect.any(String),
      });
      // Parse the actual HTTP body independently of the sender's field order.
      expect(received && JSON.parse(received.body)).toEqual({ v: 1, action });
    }
    reply = 'reverting';
    expect(await run('stop')).toEqual({
      code: 1,
      out: 'level2: reverting\n{}\n',
      err: 'Keep-awake stop failed. The hub is still reverting Level 2.\n',
    });
    const stopped = requests.shift();
    expect(stopped && JSON.parse(stopped.body)).toEqual({ v: 1, action: 'stop' });
    reply = 'unavailable';
    expect(await run('status')).toMatchObject({
      code: 1,
      err: 'Keep-awake request failed (HTTP 503).\n',
    });
    reply = 'invalid';
    expect(await run('status')).toMatchObject({
      code: 1,
      err: 'The hub returned an invalid keep-awake response.\n',
    });
    reply = 'slow';
    expect(await run('status')).toMatchObject({
      code: 1,
      err: 'The keep-awake request timed out.\n',
    });
    expect(requests).toHaveLength(3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup();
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
