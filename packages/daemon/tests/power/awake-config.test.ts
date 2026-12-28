import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, generateDefaultConfig, loadConfig } from '../../src/config/config.ts';

import { LEVEL2_DEFAULTS } from '../../src/power/level2-settings.ts';

let directory: string;
let configPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'remi-awake-config-'));
  configPath = join(directory, 'config.toml');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test('awake defaults are loaded and the generated config documents each option', () => {
  expect(loadConfig(configPath).awake).toEqual({
    ...LEVEL2_DEFAULTS,
    level1: true,
    question_hold_minutes: 30,
    idle_grace_seconds: 120,
    stuck_busy_minutes: 15,
    ttl_minutes: 20,
    level1_battery_floor_percent: 20,
    battery_check_seconds: 60,
    level1_battery_unknown_reads: 3,
    reading_deadline_ms: 2_000,
    reading_stdout_max_bytes: 262_144,
    reading_stderr_max_bytes: 65_536,
    reading_kill_grace_ms: 500,
  });
  expect(DEFAULT_CONFIG.awake).toEqual(loadConfig(configPath).awake);

  const generated = generateDefaultConfig();
  for (const [key, value] of Object.entries(DEFAULT_CONFIG.awake)) {
    expect(generated).toContain(`# ${key} = ${JSON.stringify(value)}`);
  }
  writeFileSync(configPath, generated);
  expect(loadConfig(configPath).awake).toEqual(DEFAULT_CONFIG.awake);
});

test('every awake setting accepts a valid override, including durations above old ceilings', () => {
  const awake = {
    level1: false,
    question_hold_minutes: 2_000,
    idle_grace_seconds: 4_000,
    stuck_busy_minutes: 2_000,
    ttl_minutes: 600,
    level1_battery_floor_percent: 50,
    battery_check_seconds: 10,
    level1_battery_unknown_reads: 1,
    reading_deadline_ms: 3_000_000_000,
    reading_stdout_max_bytes: 128,
    reading_stderr_max_bytes: 64,
    reading_kill_grace_ms: 3_000_000_000,
  };
  writeFileSync(
    configPath,
    ['[awake]', ...Object.entries(awake).map(([key, value]) => `${key} = ${value}`)].join('\n'),
  );
  expect(loadConfig(configPath).awake).toEqual({ ...LEVEL2_DEFAULTS, ...awake });
});

test('awake rejects wrong types and unrepresentable numeric values', () => {
  const values = [
    ['level1', '1'],
    ['level1_battery_floor_percent', '101'],
    ['level1_battery_floor_percent', '-1'],
    ['level1_battery_floor_percent', '2.5'],
    ['question_hold_minutes', '"30"'],
    ['idle_grace_seconds', 'true'],
    ['stuck_busy_minutes', '15.5'],
    ['ttl_minutes', '0'],
    ['battery_check_seconds', String(Math.floor(Number.MAX_SAFE_INTEGER / 1_000) + 1)],
    ['level1_battery_unknown_reads', '0'],
    ['reading_deadline_ms', '0'],
    ['reading_stdout_max_bytes', '-1'],
    ['reading_stderr_max_bytes', '1.5'],
    ['reading_kill_grace_ms', '0'],
  ] as const;
  for (const [key, value] of values) {
    writeFileSync(configPath, `[awake]\n${key} = ${value}\n`);
    expect(() => loadConfig(configPath)).toThrow(`Invalid awake.${key}`);
  }
});

test('awake rejects malformed tables and unknown options', () => {
  for (const text of ['awake = true', 'awake = []', '[awake]\nunknown = 1']) {
    writeFileSync(configPath, text);
    expect(() => loadConfig(configPath)).toThrow('Invalid awake');
  }
});
