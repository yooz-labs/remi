import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SH_PATH,
  WATCHDOG_LABEL,
  keepAwakeDir,
  watchdogAgentPlistPath,
  watchdogScriptPath,
} from '../../src/power/level2-commands.ts';
import {
  Level2Controller,
  readLevel2Census,
  remiProcessTree,
  renderLevel2Watchdog,
  verifyLevel2Watchdog,
} from '../../src/power/level2-controller.ts';
import { classifyForeignHolders } from '../../src/power/level2-foreign-holders.ts';
import {
  leasePath,
  processStartTime,
  readLease,
  writeLease,
} from '../../src/power/level2-lease.ts';
import type { Level2Readings } from '../../src/power/level2-policy.ts';
import { LEVEL2_DEFAULTS, type Level2Settings } from '../../src/power/level2-settings.ts';
import type { Level2Switch, SwitchResult } from '../../src/power/level2-switch.ts';
import { parseAssertions } from '../../src/power/readings/assertions.ts';
import { parseBattery } from '../../src/power/readings/battery.ts';
import { parsePasswordOnWake } from '../../src/power/readings/password-on-wake.ts';
import { parseRootDomain } from '../../src/power/readings/root-domain.ts';
import { parseThermal } from '../../src/power/readings/thermal.ts';
import {
  AWAKE_HOLD_EXPIRY_MS,
  SessionRegistryFile,
} from '../../src/session/session-registry-file.ts';

const homes: string[] = [];
const wall = 1_800_000_000;
const success = { ok: true } as const;
const uncertain = { ok: false, reason: 'read-back-unknown', leaseCanBeRemoved: false } as const;

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

const capturedInterval = 432000;
const capturedProgram = '/System/Library/PrivateFrameworks/GeoAnalytics.framework/geoanalyticsd';
const launchctlReading = (stdout: string) => ({ ok: true, stdout, stderr: '' }) as const;

function launchctlWatchdog(home: string, interval = capturedInterval): string {
  return fixture('launchctl/gui-geoanalyticsd.txt')
    .replace(
      '/System/Library/LaunchAgents/com.apple.geoanalyticsd.plist',
      watchdogAgentPlistPath(home),
    )
    .replace('com.apple.geoanalyticsd', WATCHDOG_LABEL)
    .replace(`\tprogram = ${capturedProgram}`, `\tprogram = ${SH_PATH}`)
    .replace(`\t\t${capturedProgram}`, `\t\t${SH_PATH}\n\t\t${watchdogScriptPath(home)}`)
    .replace(`run interval = ${capturedInterval} seconds`, `run interval = ${interval} seconds`);
}

function temporaryHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'remi-level2-controller-'));
  homes.push(home);
  return home;
}

function rig(overrides: Partial<Level2Settings> = {}) {
  const home = temporaryHome();
  const registry = new SessionRegistryFile(join(home, 'live-sessions'));
  const settings: Level2Settings = { ...LEVEL2_DEFAULTS, level2: true, ...overrides };
  const stamp = new Date(wall * 1000);
  registry.register({
    sessionId: 'wrapper',
    projectPath: home,
    name: 'wrapper',
    pid: process.pid,
    wsPort: 0,
    hookPort: 0,
    startedAt: stamp.toISOString(),
  });
  registry.setAwakeHold('wrapper', 'holding', stamp);
  const root = (suffix: string) =>
    parseRootDomain(fixture(`mac16-11-macos-27.2/ioreg-iopmrootdomain.${suffix}.txt`));
  const thermal = parseThermal(fixture('mac16-11-macos-27.2/notifyutil-thermalpressurelevel.txt'));
  const battery = parseBattery(
    fixture('battery/pmset-batt-macbook-ac.txt'),
    fixture('battery/ioreg-battery-macbook.txt'),
  );
  const assertions = parseAssertions(fixture('mac16-11-macos-27.2/pmset-g-assertions.txt'));
  if (assertions.kind !== 'ok' || thermal.kind !== 'ok' || battery.kind !== 'battery') {
    throw new Error('expected the captured Mac readings to parse');
  }
  const blocking = classifyForeignHolders(
    assertions.holders,
    assertions.holders.map((holder) => holder.pid),
    [],
  ).blocking;
  const scriptPath = watchdogScriptPath(home);
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, renderLevel2Watchdog(home, settings));
  const launchctl = launchctlWatchdog(home, settings.watchdog_interval_seconds);
  const system = {
    flag: root('clamshell-open').sleepDisabled,
    enableResult: success as SwitchResult,
    disableResult: success as SwitchResult,
    beforeEnable: () => {},
    afterEnableCheck: () => {},
    reads: 0,
  };
  const calls: string[] = [];
  const read = async (): Promise<Level2Readings> => {
    system.reads++;
    return {
      ...root('clamshell-open'),
      sleepDisabled: system.flag,
      thermal: thermal.level,
      battery,
      foreign: { kind: 'ok', blocking },
      passwordOnWake: parsePasswordOnWake(fixture('screen-lock/macbook-air-immediate.txt')),
      watchdog: verifyLevel2Watchdog(launchctlReading(launchctl), home, settings, home),
    };
  };
  const disable = (name: string) => {
    calls.push(name);
    if (system.disableResult.ok) system.flag = 'no';
    return system.disableResult;
  };
  const powerSwitch: Level2Switch = {
    async enable(canWrite) {
      calls.push('enable');
      system.beforeEnable();
      expect(canWrite?.()).toBe(true);
      system.afterEnableCheck();
      if (system.enableResult.ok) system.flag = root('sleepdisabled-yes').sleepDisabled;
      return system.enableResult;
    },
    disable: async () => disable('disable'),
    disableSync: () => disable('disableSync'),
  };

  let now = 0;
  let timer: { callback: () => void; due: number } | undefined;
  const wallNow = () => wall + now / 1000;
  const logs: string[] = [];
  const create = () =>
    new Level2Controller({
      settings,
      remiHome: home,
      registry,
      powerSwitch,
      read,
      readFlag: async () => system.flag,
      now: () => now,
      wallNow,
      log: (message) => logs.push(message),
      schedule(callback, delay) {
        const scheduled = { callback, due: now + delay };
        timer = scheduled;
        return () => {
          if (timer === scheduled) timer = undefined;
        };
      },
    });
  const controller = create();
  return {
    controller,
    create,
    calls,
    logs,
    system,
    settings,
    registry,
    home,
    scriptPath,
    launchctl,
    wallNow,
    stateFile: join(keepAwakeDir(home), 'state.json'),
    async advance() {
      if (!timer) throw new Error('expected a scheduled heartbeat');
      now = timer.due;
      timer.callback();
      await controller.reconcileAtStartup(); // Barrier after the scheduled operation.
    },
  };
}

test('the live census includes local wrappers and counts only fresh holding observations', () => {
  const { registry } = rig();
  const stamp = wall * 1000;
  expect(registry.listLive()).toHaveLength(0);
  expect(readLevel2Census(registry, process.pid, stamp)).toMatchObject({ live: 1, working: 1 });
  expect(readLevel2Census(registry, process.pid, stamp + AWAKE_HOLD_EXPIRY_MS + 1)).toMatchObject({
    live: 1,
    working: 0,
  });
  for (const state of ['idle', 'off', 'unsupported', null] as const) {
    registry.setAwakeHold('wrapper', state, new Date(stamp));
    expect(readLevel2Census(registry, process.pid, stamp)).toMatchObject({ live: 1, working: 0 });
  }
});

test('the census stops exempting the recorded child PID when the child exits', () => {
  const { registry } = rig();
  const stamp = wall * 1000;
  // The parent is alive and distinct from the wrapper, as a recycled PID could be.
  const childPid = process.ppid;
  registry.setClaudeChildPid('wrapper', childPid);
  expect(readLevel2Census(registry, process.pid, stamp).pids).toEqual(
    new Set([process.pid, childPid]),
  );
  registry.markClaudeChildExited('wrapper');
  expect(readLevel2Census(registry, process.pid, stamp)).toEqual({
    live: 1,
    working: 1,
    pids: new Set([process.pid]),
  });
});

test('the process census expands descendants and rejects malformed ps rows', () => {
  const output = '  42  41\n   91   9\n  40   1\n  41  40\n  52  50\n';
  const roots = new Set([40, 50]);
  expect(remiProcessTree(output, roots)).toEqual(new Set([40, 50, 41, 52, 42]));
  expect(remiProcessTree(`${output}  92 bad-parent\n`, roots)).toBeNull();
});

test.skipIf(process.platform !== 'darwin')(
  'writes a verified recovery lease before enabling and renews it on the heartbeat',
  async () => {
    const run = rig({
      heartbeat_seconds: 5,
      lease_stale_seconds: 60,
      level2_revert_battery_percent: 30.5,
    });
    run.system.beforeEnable = () => {
      expect(statSync(leasePath(run.home)).mode & 0o777).toBe(0o600);
      expect(readLease(run.home)).toMatchObject({
        kind: 'valid',
        lease: {
          hubPid: process.pid,
          hubStartTime: processStartTime(process.pid),
          heartbeatAt: wall,
          startedAt: wall,
          staleSeconds: 60,
          revertBatteryPercent: 30,
        },
      });
    };
    expect((await run.controller.start()).state).toBe('on');
    expect(statSync(run.stateFile).mode & 0o777).toBe(0o600);
    expect(statSync(keepAwakeDir(run.home)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(run.stateFile, 'utf8'))).toMatchObject({
      version: 1,
      cleanExit: false,
    });
    await run.advance();
    expect(readLease(run.home)).toMatchObject({ kind: 'valid', lease: { heartbeatAt: wall + 5 } });
    expect(run.calls).toEqual(['enable']);
    await run.controller.shutdown();
    expect(run.calls).toEqual(['enable', 'disable']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
    expect(JSON.parse(readFileSync(run.stateFile, 'utf8'))).toMatchObject({ cleanExit: true });
    const next = run.create();
    await next.reconcileAtStartup();
    expect(next.status().state).toBe('armed');
  },
);

test.each(['yes', 'no', 'unknown'] as const)(
  'startup with a lease and flag %s reconciles even while disabled',
  async (flag) => {
    const run = rig({ level2: false });
    run.system.flag = flag;
    // An invalid lease is still enough to trigger crash recovery.
    writeFileSync(leasePath(run.home), '{');
    expect(await run.controller.reconcileAtStartup()).toEqual({ leaseFound: true, flag: 'no' });
    expect(run.controller.status().state).toBe('disabled');
    expect(run.calls).toEqual(flag === 'no' ? [] : ['disable']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
  },
);

test('a fresh orphan never resumes and failed startup revert retains the lease', async () => {
  const run = rig();
  writeLease(run.home, {
    version: 1,
    startedAt: wall,
    heartbeatAt: wall,
    expiresAt: wall + 3600,
    hubPid: process.pid,
    hubStartTime: 'earlier hub',
    staleSeconds: 60,
    revertBatteryPercent: 30,
  });
  run.system.flag = 'yes';
  run.system.disableResult = uncertain;
  expect(await run.controller.reconcileAtStartup()).toEqual({ leaseFound: true, flag: 'yes' });
  expect(run.calls).toEqual(['disable']);
  expect(readLease(run.home).kind).toBe('valid');
  expect(run.controller.status()).toMatchObject({ state: 'disarmed', reason: 'restart' });
  run.system.disableResult = success;
  await run.advance();
  expect(run.calls).toEqual(['disable', 'disable']);
  expect(readLease(run.home)).toEqual({ kind: 'none' });
  expect(run.controller.status().state).toBe('disarmed');
});

test.skipIf(process.platform !== 'darwin')(
  'failed revert retains the lease and stops heartbeating until the retry succeeds',
  async () => {
    const run = rig();
    expect((await run.controller.start()).state).toBe('on');
    const originalLease = readLease(run.home);
    run.system.disableResult = uncertain;
    expect((await run.controller.stop()).state).toBe('reverting');
    expect(readLease(run.home)).toEqual(originalLease);
    await run.advance();
    expect(readLease(run.home)).toEqual(originalLease);
    run.system.disableResult = success;
    await run.advance();
    expect(run.calls).toEqual(['enable', 'disable', 'disable', 'disable']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
    expect(run.controller.status()).toMatchObject({ state: 'disarmed', reason: 'stopped' });
  },
);

test.skipIf(process.platform !== 'darwin')(
  'an externally cleared flag only forgets the lease',
  async () => {
    const run = rig();
    expect((await run.controller.start()).state).toBe('on');
    run.system.flag = 'no';
    await run.advance();
    expect(run.calls).toEqual(['enable']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
    expect(run.controller.status()).toMatchObject({
      state: 'disarmed',
      reason: 'flag-cleared-by-other',
    });
  },
);

test.skipIf(process.platform !== 'darwin')(
  'extending an active run updates the recovery lease expiry and heartbeat',
  async () => {
    const run = rig({ heartbeat_seconds: 5 });
    expect((await run.controller.start(1)).state).toBe('on');
    expect(readLease(run.home)).toMatchObject({ kind: 'valid', lease: { expiresAt: wall + 3600 } });
    await run.advance();
    expect((await run.controller.extend(1)).state).toBe('on');
    expect(readLease(run.home)).toMatchObject({
      kind: 'valid',
      lease: { expiresAt: wall + 7200, heartbeatAt: wall + 5 },
    });
    expect(run.calls).toEqual(['enable']);
    await run.controller.shutdown();
  },
);

test.skipIf(process.platform !== 'darwin')(
  'mismatched watchdog path or bytes refuse a start and loss of identity reverts an active run',
  async () => {
    const run = rig();
    const { launchctl, home, settings, scriptPath } = run;
    expect(verifyLevel2Watchdog(launchctlReading(launchctl), home, settings, home)).toBe('loaded');
    expect(
      verifyLevel2Watchdog(
        launchctlReading(launchctl.replace(scriptPath, '/different/home/watchdog.sh')),
        home,
        settings,
        home,
      ),
    ).toBe('mismatch');
    writeFileSync(scriptPath, '#!/bin/sh\nexit 0\n');
    expect(await run.controller.start()).toMatchObject({
      state: 'paused',
      reason: 'watchdog-mismatch',
    });
    expect(run.calls).toEqual([]);
    writeFileSync(scriptPath, renderLevel2Watchdog(home, settings));
    expect((await run.controller.start()).state).toBe('on');
    rmSync(scriptPath);
    await run.advance();
    expect(run.calls).toEqual(['enable', 'disable']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
    expect(run.controller.status()).toMatchObject({ state: 'paused', reason: 'watchdog-mismatch' });
  },
);

test('verifies interval and enabled state against the captured launchctl format', () => {
  const { home, settings } = rig({ watchdog_interval_seconds: capturedInterval });
  const output = launchctlWatchdog(home);
  const verify = (stdout: string, config = settings) =>
    verifyLevel2Watchdog(launchctlReading(stdout), home, config, home);
  expect(verify(output)).toBe('loaded');
  expect(verify(output, { ...settings, watchdog_interval_seconds: 60 })).toBe('mismatch');
  expect(verify(output.replace(/^\trun interval = .*\n/m, ''))).toBe('mismatch');
  expect(verify(output.replace('\tstate = running', '\tstate = disabled'))).toBe('mismatch');
  expect(verify(output.replace('\tstate = running', '\tstate = running\n\tdisabled = true'))).toBe(
    'mismatch',
  );
  expect(verify(output.replace('\tproperties = ', '\tproperties = disabled | '))).toBe('mismatch');
});

test('launchctl exit 113 means missing and other failures are unknown', () => {
  const { home, settings } = rig();
  expect(verifyLevel2Watchdog({ ok: false, reason: 'exit 113' }, home, settings, home)).toBe(
    'missing',
  );
  expect(verifyLevel2Watchdog({ ok: false, reason: 'timeout' }, home, settings, home)).toBe(
    'unknown',
  );
});

test('a symlink to the correct watchdog script is rejected with a safe diagnostic', () => {
  const { home, settings, scriptPath, launchctl } = rig();
  const target = join(home, 'watchdog-copy.sh');
  writeFileSync(target, renderLevel2Watchdog(home, settings));
  rmSync(scriptPath);
  symlinkSync(target, scriptPath);
  const logs: string[] = [];
  expect(
    verifyLevel2Watchdog(launchctlReading(launchctl), home, settings, home, (message) =>
      logs.push(message),
    ),
  ).toBe('mismatch');
  expect(logs).toEqual(['could not read watchdog script (ELOOP)']);
});

test.skipIf(process.platform !== 'darwin')(
  'sync exit verifies the revert and persists a clean shutdown',
  async () => {
    const run = rig();
    expect((await run.controller.start()).state).toBe('on');
    run.controller.shutdownSync();
    expect(run.calls).toEqual(['enable', 'disableSync']);
    expect(readLease(run.home)).toEqual({ kind: 'none' });
    expect(JSON.parse(readFileSync(run.stateFile, 'utf8'))).toMatchObject({ cleanExit: true });
  },
);

test.skipIf(process.platform !== 'darwin')(
  'sync exit during enable keeps the recovery lease after a successful synchronous revert',
  async () => {
    const run = rig();
    run.system.afterEnableCheck = () => {
      const originalLease = readLease(run.home);
      expect(originalLease.kind).toBe('valid');
      run.controller.shutdownSync();
      expect(readLease(run.home)).toEqual(originalLease);
    };
    await run.controller.start();
    expect(run.calls).toEqual(['enable', 'disableSync']);
    expect(readLease(run.home).kind).toBe('valid');
    expect(JSON.parse(readFileSync(run.stateFile, 'utf8'))).toMatchObject({ cleanExit: false });
  },
);

test('unreadable persisted state logs a reason code without its contents', async () => {
  const { controller, logs, stateFile } = rig();
  writeFileSync(stateFile, 'private persisted contents');
  await controller.reconcileAtStartup();
  expect(logs.find((line) => line.includes('could not read state'))).toBe(
    '[Awake2] could not read state (UNKNOWN)',
  );
});

test.each(['unrecognized', 'dirty'])('startup stays disarmed after %s state', async (kind) => {
  const run = rig();
  if (kind === 'dirty') await run.controller.reconcileAtStartup();
  else writeFileSync(run.stateFile, '{"version":2}');
  const next = run.create();
  await next.reconcileAtStartup();
  expect(next.status()).toMatchObject({ state: 'disarmed', reason: 'restart' });
  expect(run.calls).toEqual([]);
});

test('armed with stale work uses a census-only tick', async () => {
  const run = rig({ heartbeat_seconds: 5 });
  run.registry.setAwakeHold('wrapper', 'holding', new Date(wall * 1000 - AWAKE_HOLD_EXPIRY_MS));
  await run.controller.reconcileAtStartup();
  await run.advance();
  expect(run.controller.status()).toMatchObject({ state: 'armed', reason: 'no-work' });
  expect(run.system.reads).toBe(0);
});

test.skipIf(process.platform !== 'darwin')(
  'automatic enable waits for the policy dwell and last session exit reverts',
  async () => {
    const run = rig({ heartbeat_seconds: 5, level2_resume_dwell_seconds: 5 });
    await run.controller.reconcileAtStartup();
    await run.advance();
    expect(run.calls).toEqual([]);
    await run.advance();
    expect(run.calls).toEqual(['enable']);
    expect(run.controller.status()).toMatchObject({ state: 'on', origin: 'automatic' });
    run.registry.unregister('wrapper');
    await run.advance();
    expect(run.calls).toEqual(['enable', 'disable']);
    expect(run.controller.status()).toMatchObject({ state: 'armed', reason: 'no-session' });
  },
);
