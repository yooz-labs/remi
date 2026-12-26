import { describe, expect, test } from 'bun:test';
import { createCheckScheduler } from '../../src/profiles/check-scheduler.ts';
import type { Profile } from '../../src/profiles/profile-config.ts';

const WORK_PROFILE: Profile = {
  label: 'Work',
  remoteVisible: true,
  remoteSelectable: true,
  args: [],
  folders: [],
  env: {},
  revision: 'rev-1',
  claude: {
    dir: '/tmp/remi-check-scheduler-test',
    expects: 'subscription',
  },
};

describe('createCheckScheduler monotonic pause', () => {
  test('wall clock jumping backward does not extend the pause', async () => {
    let wallMs = 1_700_000_000_000;
    let monoMs = 1_000;
    let probes = 0;

    const scheduler = createCheckScheduler({
      now: () => wallMs,
      monotonicNow: () => monoMs,
      runCheckLogin: async () => {
        probes += 1;
        return { login: probes === 1 ? 'signed_out' : 'signed_in' };
      },
    });

    const first = await scheduler.check('work', WORK_PROFILE, {
      intervalMs: 15_000,
      timeoutMs: 1_000,
    });
    expect(probes).toBe(1);
    expect(first[0]?.login).toBe('signed_out');

    // Wall clock jumps forward by 1 hour while monotonic time is still inside intervalMs: stays paused.
    wallMs += 3_600_000;
    monoMs += 5_000;
    const paused = await scheduler.check('work', WORK_PROFILE, {
      intervalMs: 15_000,
      timeoutMs: 1_000,
    });
    expect(probes).toBe(1);
    expect(paused[0]?.login).toBe('signed_out');

    // Wall clock jumps backward by 2 hours while monotonic time passes intervalMs: reruns immediately.
    wallMs -= 7_200_000;
    monoMs += 11_000;
    const second = await scheduler.check('work', WORK_PROFILE, {
      intervalMs: 15_000,
      timeoutMs: 1_000,
    });
    expect(probes).toBe(2);
    expect(second[0]?.login).toBe('signed_in');
  });

  test('default performance.now clock ignores a backward wall-clock jump', async () => {
    let wallMs = 1_700_000_000_000;
    let probes = 0;

    const scheduler = createCheckScheduler({
      now: () => wallMs,
      runCheckLogin: async () => {
        probes += 1;
        return { login: probes === 1 ? 'signed_out' : 'signed_in' };
      },
    });

    await scheduler.check('work', WORK_PROFILE, { intervalMs: 25, timeoutMs: 1_000 });
    expect(probes).toBe(1);

    // Jump wall clock backward by 1 hour and wait past the 25 ms monotonic interval.
    wallMs -= 3_600_000;
    await Bun.sleep(40);

    const after = await scheduler.check('work', WORK_PROFILE, { intervalMs: 25, timeoutMs: 1_000 });
    expect(probes).toBe(2);
    expect(after[0]?.login).toBe('signed_in');
  });
});
