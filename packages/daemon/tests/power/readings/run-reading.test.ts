import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCHCTL_PATH, PS_PATH, WATCHDOG_LABEL } from '../../../src/power/level2-commands.ts';
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  READING_EXECUTABLES,
  SYSADMINCTL_PATH,
  isReadOnlyInvocation,
  readingSpawnCount,
  runReading,
  spawnBounded,
} from '../../../src/power/readings/run-reading.ts';

let directory = '';

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'remi-readings-'));
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function pidExists(pid: number): boolean {
  return spawnSync('ps', ['-p', String(pid)], { stdio: 'ignore' }).status === 0;
}

const WATCHDOG_SERVICE = `gui/${process.getuid?.()}/${WATCHDOG_LABEL}`;

test('the guard allows exactly the declared reading tools', () => {
  expect([...READING_EXECUTABLES]).toEqual([
    '/usr/bin/pmset',
    '/usr/sbin/ioreg',
    '/usr/bin/notifyutil',
    SYSADMINCTL_PATH,
    PS_PATH,
    LAUNCHCTL_PATH,
  ]);
});

// The dangerous list is judged by the pure predicate only: a guard regression must never be able
// to run a real power command (`pmset sleepnow` needs no root).
const DANGEROUS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['/usr/bin/pmset', ['-a', 'disablesleep', '0']],
  ['/usr/bin/pmset', ['sleepnow']],
  ['/usr/bin/pmset', ['displaysleepnow']],
  ['/usr/bin/pmset', ['-g', 'sleepnow']],
  ['/usr/bin/pmset', ['-g', 'assertions', '-a', 'disablesleep', '0']],
  ['/usr/bin/pmset', []],
  ['/usr/bin/sudo', ['-n', 'true']],
  ['/usr/bin/caffeinate', ['-t', '1']],
  ['/usr/bin/notifyutil', ['-p', 'com.apple.system.thermalpressurelevel']],
  ['/usr/bin/notifyutil', ['-s', 'com.apple.system.thermalpressurelevel', '1']],
  ['/usr/bin/notifyutil', ['-g', 'com.apple.system.thermalpressurelevel', '-p', 'x']],
  ['/usr/bin/notifyutil', ['-g', 'com.apple.system.other']],
  ['/usr/bin/notifyutil', ['-g']],
  ['/usr/sbin/ioreg', []],
  ['/usr/sbin/ioreg', ['-r', '-c', 'IOPMrootDomain', '-d', '1', '-w', '0']],
  ['/usr/sbin/ioreg', ['-r', '-c', 'IOUSBHostDevice', '-d', '1']],
  ['/usr/sbin/ioreg', ['-r', '-c', 'IOPMrootDomain', '-d', '2']],
  ['/usr/sbin/ioreg', ['-c', 'IOPMrootDomain', '-r', '-d', '1']],
  ['/bin/ls', []],
  ['pmset', ['-g', 'assertions']],
  [SYSADMINCTL_PATH, ['-screenLock', 'off']],
  [SYSADMINCTL_PATH, ['-screenLock', 'status', 'extra']],
  [LAUNCHCTL_PATH, ['bootstrap', WATCHDOG_SERVICE]],
  [LAUNCHCTL_PATH, ['bootout', WATCHDOG_SERVICE]],
  [LAUNCHCTL_PATH, ['load', WATCHDOG_SERVICE]],
  [LAUNCHCTL_PATH, ['unload', WATCHDOG_SERVICE]],
  [LAUNCHCTL_PATH, ['kickstart', WATCHDOG_SERVICE]],
  [LAUNCHCTL_PATH, ['print', 'system']],
  [PS_PATH, ['-A', '-o', 'command=']],
];

const ALLOWED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['/usr/bin/pmset', ['-g']],
  ['/usr/bin/pmset', ['-g', 'assertions']],
  ['/usr/bin/pmset', ['-g', 'batt']],
  ['/usr/bin/pmset', ['-g', 'therm']],
  ['/usr/bin/pmset', ['-g', 'ps']],
  ['/usr/sbin/ioreg', ['-r', '-c', 'IOPMrootDomain', '-d', '1']],
  ['/usr/sbin/ioreg', ['-r', '-c', 'AppleSmartBattery', '-d', '1']],
  ['/usr/bin/notifyutil', ['-g', 'com.apple.system.thermalpressurelevel']],
  [SYSADMINCTL_PATH, ['-screenLock', 'status']],
  [PS_PATH, ['-A', '-o', 'pid=,ppid=']],
  [LAUNCHCTL_PATH, ['print', WATCHDOG_SERVICE]],
];

test('the predicate refuses every power-changing or unlisted command, without spawning', () => {
  for (const [executable, args] of DANGEROUS) {
    expect(isReadOnlyInvocation(executable, args)).toBe(false);
  }
});

test('the predicate allows exactly the read invocations', () => {
  for (const [executable, args] of ALLOWED) {
    expect(isReadOnlyInvocation(executable, args)).toBe(true);
  }
});

test('runReading refuses unlisted commands and spawns nothing', async () => {
  // Harmless entries only: a regression of the guard must not be able to run a power command.
  const harmless: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['/bin/ls', []],
    ['/usr/bin/true', []],
    ['/usr/bin/uname', []],
    ['pmset', ['-g', 'assertions']],
  ];
  const before = readingSpawnCount();
  for (const [executable, args] of harmless) {
    expect(await runReading(executable, args)).toEqual({ ok: false, reason: 'refused' });
  }
  expect(readingSpawnCount()).toBe(before);
});

test('the spawn counter moves when a process is spawned, so the refusal check can fail', async () => {
  const before = readingSpawnCount();
  const result = await spawnBounded(script('count.sh', 'exit 0'), []);
  expect(result.ok).toBe(true);
  expect(readingSpawnCount()).toBe(before + 1);
  await spawnBounded(join(directory, 'absent'), []);
  expect(readingSpawnCount()).toBe(before + 2);
});

test('a slow child is killed at the deadline and its pid is gone', async () => {
  const pidFile = join(directory, 'slow.pid');
  const slow = script('slow.sh', `echo $$ > ${pidFile}\nexec sleep 5`);
  const started = Date.now();
  const result = await spawnBounded(slow, [], { timeoutMs: 300 });
  expect(result).toEqual({ ok: false, reason: 'timeout' });
  expect(Date.now() - started).toBeLessThan(2000);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  expect(pid).toBeGreaterThan(1);
  expect(pidExists(pid)).toBe(false);
});

test('a reading deadline and kill grace above the native timer limit do not overflow', async () => {
  const longDelay = 2 ** 31;
  const overflowWarnings: Error[] = [];
  const onWarning = (warning: Error): void => {
    if (warning.name === 'TimeoutOverflowWarning') overflowWarnings.push(warning);
  };
  process.on('warning', onWarning);
  try {
    const slow = script('long-deadline.sh', 'sleep 0.05\nprintf done');
    const completed = await spawnBounded(slow, [], { timeoutMs: longDelay });
    const large = script('long-grace.sh', 'printf oversize\nexec sleep 5');
    const killed = await spawnBounded(large, [], { maxStdoutBytes: 1, killGraceMs: longDelay });
    // The child can exit before a warning from arming the grace timer is delivered.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(completed).toEqual({ ok: true, stdout: 'done', stderr: '' });
    expect(killed).toEqual({ ok: false, reason: 'oversize' });
    expect(overflowWarnings).toEqual([]);
  } finally {
    process.off('warning', onWarning);
  }
});

test('a timeout reaches the whole process group, a wrapper shell included', async () => {
  const grandchildFile = join(directory, 'grandchild.pid');
  const wrapper = script('wrapper.sh', `sleep 5 &\necho $! > ${grandchildFile}\nwait`);
  const result = await spawnBounded(wrapper, [], { timeoutMs: 300 });
  expect(result).toEqual({ ok: false, reason: 'timeout' });
  const grandchild = Number(readFileSync(grandchildFile, 'utf8').trim());
  expect(grandchild).toBeGreaterThan(1);
  const deadline = Date.now() + 2000;
  while (pidExists(grandchild) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(pidExists(grandchild)).toBe(false);
});

test('a child that prints 1 MiB is oversize and killed', async () => {
  const pidFile = join(directory, 'big.pid');
  const big = script('big.sh', `echo $$ > ${pidFile}\nexec head -c 1048576 /dev/zero`);
  expect(await spawnBounded(big, [])).toEqual({ ok: false, reason: 'oversize' });
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  expect(pidExists(pid)).toBe(false);
});

test('output under the cap is returned whole', async () => {
  const small = script('small.sh', 'printf "one\\ntwo\\n"');
  expect(await spawnBounded(small, [])).toEqual({ ok: true, stdout: 'one\ntwo\n', stderr: '' });
});

test('a missing path is missing, a non-executable file is not executable', async () => {
  expect(await spawnBounded(join(directory, 'nowhere'), [])).toEqual({
    ok: false,
    reason: 'missing',
  });
  const plain = join(directory, 'plain.txt');
  writeFileSync(plain, 'not a program\n');
  chmodSync(plain, 0o644);
  expect(await spawnBounded(plain, [])).toEqual({ ok: false, reason: 'not executable' });
});

test('a nonzero exit and a death by signal carry their code and name', async () => {
  expect(await spawnBounded(script('exit3.sh', 'exit 3'), [])).toEqual({
    ok: false,
    reason: 'exit 3',
  });
  expect(await spawnBounded(script('term.sh', 'kill -TERM $$'), [])).toEqual({
    ok: false,
    reason: 'signal SIGTERM',
  });
});

test('stderr is discarded unless asked for, and capped when kept', async () => {
  const noisy = script('noisy.sh', 'echo out\necho err >&2');
  expect(await spawnBounded(noisy, [])).toEqual({ ok: true, stdout: 'out\n', stderr: '' });
  expect(await spawnBounded(noisy, [], { captureStderr: true })).toEqual({
    ok: true,
    stdout: 'out\n',
    stderr: 'err\n',
  });
  const flood = script('flood.sh', 'head -c 300000 /dev/zero | tr "\\0" e >&2\necho done');
  const result = await spawnBounded(flood, [], { captureStderr: true });
  if (!result.ok) throw new Error(`flood failed: ${result.reason}`);
  expect(result.stdout).toBe('done\n');
  expect(result.stderr.length).toBe(65536);
});

test('maxStderrBytes bounds the stderr kept, and defaults to 65536', async () => {
  const flood = script('stderr1000.sh', 'head -c 1000 /dev/zero | tr "\\0" e >&2\necho done');
  const capped = await spawnBounded(flood, [], { captureStderr: true, maxStderrBytes: 100 });
  if (!capped.ok) throw new Error(`flood failed: ${capped.reason}`);
  expect(capped.stderr.length).toBe(100);
  const whole = await spawnBounded(flood, [], { captureStderr: true });
  if (!whole.ok) throw new Error(`flood failed: ${whole.reason}`);
  expect(whole.stderr.length).toBe(1000);
  expect(DEFAULT_MAX_STDERR_BYTES).toBe(65536);
});

test('rejecting stderr truncation accepts an exact byte fit and rejects one byte less', async () => {
  const diagnostic = 'screen lock status\n';
  const command = script('stderr-exact.sh', `printf '%s' '${diagnostic}' >&2`);
  const options = { captureStderr: true, rejectStderrTruncation: true };
  const bytes = Buffer.byteLength(diagnostic);
  expect(await spawnBounded(command, [], { ...options, maxStderrBytes: bytes })).toEqual({
    ok: true,
    stdout: '',
    stderr: diagnostic,
  });
  expect(await spawnBounded(command, [], { ...options, maxStderrBytes: bytes - 1 })).toEqual({
    ok: false,
    reason: 'oversize',
  });
});

test('rejecting stderr truncation counts bytes across reads', async () => {
  const command = script('stderr-chunks.sh', 'printf 1234 >&2\nsleep 0.1\nprintf 5678 >&2');
  expect(
    await spawnBounded(command, [], {
      captureStderr: true,
      rejectStderrTruncation: true,
      maxStderrBytes: 7,
    }),
  ).toEqual({ ok: false, reason: 'oversize' });
});

test('the defaults are the documented numbers', () => {
  expect([
    DEFAULT_TIMEOUT_MS,
    DEFAULT_MAX_STDOUT_BYTES,
    DEFAULT_MAX_STDERR_BYTES,
    DEFAULT_KILL_GRACE_MS,
  ]).toEqual([2000, 262144, 65536, 500]);
});

test('killGraceMs is the wait after the kill: a child that ignores SIGTERM is back within deadline plus grace', async () => {
  const stubborn = script('stubborn.sh', 'trap "" TERM\nexec sleep 5');
  const started = Date.now();
  const result = await spawnBounded(stubborn, [], { timeoutMs: 300, killGraceMs: 100 });
  expect(result).toEqual({ ok: false, reason: 'timeout' });
  expect(Date.now() - started).toBeLessThan(300 + 100 + 500);
});

test('the child gets exactly LC_ALL and PATH, and no stdin', async () => {
  const result = await spawnBounded('/usr/bin/env', []);
  if (!result.ok) throw new Error(`env failed: ${result.reason}`);
  expect(result.stdout.trim().split('\n').sort()).toEqual([
    'LC_ALL=C',
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
  ]);
  const stdin = script('stdin.sh', 'if read line; then echo got; else echo eof; fi');
  expect(await spawnBounded(stdin, [])).toEqual({ ok: true, stdout: 'eof\n', stderr: '' });
});

test('a failed run leaves no stray file and never throws on a bad executable path', async () => {
  expect(existsSync(join(directory, 'nowhere'))).toBe(false);
  const result = await spawnBounded('', []);
  expect(result.ok).toBe(false);
});
