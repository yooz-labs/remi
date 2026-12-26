import { expect, test } from 'bun:test';
import {
  DISABLESLEEP_OFF,
  DISABLESLEEP_ON,
  sudoArgv,
  sudoListArgv,
} from '../../src/power/level2-commands.ts';
import { LEVEL2_DEFAULTS } from '../../src/power/level2-settings.ts';
import { SudoPmsetSwitch, type SwitchBoundary } from '../../src/power/level2-switch.ts';

const LIST_OFF = sudoListArgv(DISABLESLEEP_OFF);
const LIST_ON = sudoListArgv(DISABLESLEEP_ON);
const ENABLE = sudoArgv(DISABLESLEEP_ON);
const DISABLE = sudoArgv(DISABLESLEEP_OFF);

function recorder(
  observations: Awaited<ReturnType<SwitchBoundary['readFlag']>>[],
  exits: ReturnType<SwitchBoundary['executeSync']>[] = [],
) {
  const calls: (readonly string[] | string)[] = [];
  const record = (args: readonly string[]) => {
    calls.push(args);
    return exits.shift() ?? 'ok';
  };
  const read = () => {
    calls.push('read');
    const flag = observations.shift();
    if (!flag) throw new Error('unexpected flag read');
    return flag;
  };
  const boundary: SwitchBoundary = {
    execute: async (args, deadline) => {
      expect(deadline).toBe(LEVEL2_DEFAULTS.switch_deadline_ms);
      return record(args);
    },
    executeSync: (args, deadline) => {
      expect(deadline).toBe(LEVEL2_DEFAULTS.switch_sync_deadline_ms);
      return record(args);
    },
    readFlag: async () => read(),
    readFlagSync: read,
  };
  return { power: new SudoPmsetSwitch(LEVEL2_DEFAULTS, boundary), calls };
}

test('requires both permissions, writes the exact flag commands and reads both back', async () => {
  const { power, calls } = recorder(['no', 'yes', 'no', 'no']);
  expect(await power.enable()).toEqual({ ok: true });
  expect(await power.disable()).toEqual({ ok: true });
  expect(power.disableSync()).toEqual({ ok: true });
  expect(calls).toEqual([
    LIST_OFF,
    LIST_ON,
    'read',
    ENABLE,
    'read',
    DISABLE,
    'read',
    DISABLE,
    'read',
  ]);
});

test('missing revert permission refuses all writes', async () => {
  const { power, calls } = recorder([], ['sudo-refused']);
  expect(await power.enable()).toEqual({
    ok: false,
    reason: 'revert-not-permitted',
    leaseCanBeRemoved: true,
  });
  expect(calls).toEqual([LIST_OFF]);
});

test('an externally set flag after policy refuses all writes', async () => {
  const { power, calls } = recorder(['yes']);
  expect(await power.enable()).toMatchObject({ ok: false, reason: 'flag-not-clear' });
  expect(calls).toEqual([LIST_OFF, LIST_ON, 'read']);
});

test('a lease that disappeared during preflight refuses all writes', async () => {
  const { power, calls } = recorder(['no']);
  expect(await power.enable(() => false)).toMatchObject({ ok: false, reason: 'lease-unavailable' });
  expect(calls).toEqual([LIST_OFF, LIST_ON, 'read']);
});

test('a write with a mismatched read-back rolls back and reports the mismatch', async () => {
  const { power, calls } = recorder(['no', 'no', 'no']);
  expect(await power.enable()).toEqual({
    ok: false,
    reason: 'read-back-mismatch',
    leaseCanBeRemoved: true,
  });
  expect(calls).toEqual([LIST_OFF, LIST_ON, 'read', ENABLE, 'read', DISABLE, 'read']);
});

test('unknown read-back after rollback keeps the recovery lease', async () => {
  const { power } = recorder(['no', 'unknown', 'unknown']);
  expect(await power.enable()).toEqual({
    ok: false,
    reason: 'read-back-unknown',
    leaseCanBeRemoved: false,
  });
});

test('a timed-out enable leaves a recovery lease even if the rollback reads clear', async () => {
  const { power, calls } = recorder(['no', 'unknown', 'no'], ['ok', 'ok', 'timeout']);
  expect(await power.enable()).toEqual({ ok: false, reason: 'timeout', leaseCanBeRemoved: false });
  expect(calls).toEqual([LIST_OFF, LIST_ON, 'read', ENABLE, 'read', DISABLE, 'read']);
});

test('a revert with an unknown or mismatched read-back fails', async () => {
  const { power } = recorder(['yes', 'unknown']);
  expect(await power.disable()).toMatchObject({ ok: false, reason: 'read-back-mismatch' });
  expect(power.disableSync()).toMatchObject({ ok: false, reason: 'read-back-unknown' });
});
