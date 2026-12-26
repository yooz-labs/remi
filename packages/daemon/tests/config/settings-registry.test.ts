/**
 * The settings registry (#1805, ADR 0052) against the real loader: every entry's default, bounds
 * and table must agree with `DEFAULT_CONFIG` and `parseConfigText`, and the generated template's
 * registry tables pin no value. No stand-in for the loader.
 */

import { describe, expect, test } from 'bun:test';
import {
  AWAKE_LOADER_KEYS,
  DEFAULT_CONFIG,
  generateDefaultConfig,
  parseConfigText,
} from '../../src/config/config.ts';
import {
  SETTING_KEYS,
  type SettingDefinition,
  isValidSettingValue,
  settingDefinition,
  settingNamesInTable,
  settingsRegistry,
} from '../../src/config/settings-registry.ts';
import { LEVEL2_DEFAULTS } from '../../src/power/level2-settings.ts';

const LEVEL2_SETTING_KEYS = Object.keys(LEVEL2_DEFAULTS).map((name) => `awake.${name}`);

const load = (text: string) => parseConfigText(text, 'config.toml').config;
const loads = (text: string) => () => load(text);

function entry(key: string): SettingDefinition {
  const definition = settingDefinition(key);
  if (!definition) throw new Error(`missing ${key}`);
  return definition;
}

describe('registry shape', () => {
  test('the keys are exactly those in SETTING_KEYS, in page order', () => {
    expect(settingsRegistry().map((d) => d.key)).toEqual([...SETTING_KEYS]);
    expect(SETTING_KEYS).toEqual([
      'awake.level1',
      'awake.question_hold_minutes',
      'awake.idle_grace_seconds',
      'awake.stuck_busy_minutes',
      'awake.ttl_minutes',
      'awake.level1_battery_floor_percent',
      'display.max_bullet_length',
    ]);
  });

  test('every entry is device-writable, applies to new sessions and names its table', () => {
    for (const d of settingsRegistry()) {
      expect(d.access).toBe('app');
      expect(d.appliesAt).toBe('new-session');
      expect(d.key).toBe(`${d.table}.${d.name}`);
      expect(d.title.length).toBeGreaterThan(0);
      expect(d.description.length).toBeGreaterThan(0);
      expect(d.group.length).toBeGreaterThan(0);
      if (d.type === 'integer') expect(d.unit).toBeDefined();
      else expect(d.unit).toBeUndefined();
    }
  });

  test('awake entries are macOS-only in "Keep awake"; display is on every platform with its override', () => {
    for (const d of settingsRegistry().filter((d) => d.table === 'awake')) {
      expect(d.platform).toBe('macos');
      expect(d.group).toBe('Keep awake');
      expect(d.environmentOverride).toBeUndefined();
    }
    expect(entry('display.max_bullet_length')).toMatchObject({
      platform: 'all',
      group: 'Display',
      type: 'integer',
      unit: 'characters',
      environmentOverride: 'REMI_MAX_BULLET_LENGTH',
    });
    expect(entry('awake.level1').type).toBe('boolean');
    expect(entry('awake.idle_grace_seconds').unit).toBe('seconds');
    expect(entry('awake.question_hold_minutes').unit).toBe('minutes');
  });
});

describe('drift against DEFAULT_CONFIG and the loader', () => {
  test('every default is read from DEFAULT_CONFIG', () => {
    // Changing a default in DEFAULT_CONFIG alone would change these reads and fail nothing, but a
    // second literal in the registry would differ from DEFAULT_CONFIG and fail here.
    for (const d of settingsRegistry()) {
      const table = DEFAULT_CONFIG[d.table] as unknown as Record<string, unknown>;
      expect({ key: d.key, value: d.default as unknown }).toEqual({
        key: d.key,
        value: table[d.name],
      });
    }
  });

  test('awake bounds match safe milliseconds or percent; display uses a safe integer', () => {
    expect(entry('awake.question_hold_minutes')).toMatchObject({
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
    });
    expect(entry('awake.idle_grace_seconds')).toMatchObject({
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 1_000),
    });
    expect(entry('awake.stuck_busy_minutes')).toMatchObject({
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
    });
    expect(entry('awake.ttl_minutes')).toMatchObject({
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
    });
    expect(entry('awake.level1_battery_floor_percent')).toMatchObject({
      min: 0,
      max: 100,
      unit: 'percent',
      default: 20,
    });
    expect(entry('display.max_bullet_length')).toMatchObject({
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
  });

  test('each awake integer loads at its bounds and is refused just outside them', () => {
    for (const d of settingsRegistry().filter((d) => d.table === 'awake' && d.type === 'integer')) {
      const min = d.min as number;
      const max = d.max as number;
      const at = (v: string) => `[awake]\n${d.name} = ${v}\n`;
      expect((load(at(String(min))).awake as unknown as Record<string, unknown>)[d.name]).toBe(min);
      expect((load(at(String(max))).awake as unknown as Record<string, unknown>)[d.name]).toBe(max);
      expect(loads(at(String(min - 1)))).toThrow();
      expect(loads(at(String(max + 1)))).toThrow();
      expect(loads(at('"10"'))).toThrow();
      expect(loads(at('1.5'))).toThrow();
      expect(isValidSettingValue(d, min)).toBe(true);
      expect(isValidSettingValue(d, max)).toBe(true);
      expect(isValidSettingValue(d, min - 1)).toBe(false);
      expect(isValidSettingValue(d, max + 1)).toBe(false);
    }
  });

  test('level1 is boolean only, in the loader and the registry', () => {
    expect(load('[awake]\nlevel1 = false\n').awake.level1).toBe(false);
    expect(loads('[awake]\nlevel1 = 1\n')).toThrow();
    expect(loads('[awake]\nlevel1 = "true"\n')).toThrow();
    const d = entry('awake.level1');
    expect(isValidSettingValue(d, false)).toBe(true);
    expect(isValidSettingValue(d, 1)).toBe(false);
    expect(isValidSettingValue(d, 'true')).toBe(false);
  });

  test('the loader accepts exactly the [awake] names in DEFAULT_CONFIG', () => {
    expect(AWAKE_LOADER_KEYS).toEqual(new Set(Object.keys(DEFAULT_CONFIG.awake)));
  });

  test('battery polling and reader mechanism keys stay off the wire', () => {
    for (const name of [
      'battery_check_seconds',
      'level1_battery_unknown_reads',
      'reading_deadline_ms',
      'reading_stdout_max_bytes',
      'reading_stderr_max_bytes',
      'reading_kill_grace_ms',
    ]) {
      expect(AWAKE_LOADER_KEYS.has(name)).toBe(true);
      expect(settingDefinition(`awake.${name}`)).toBeUndefined();
    }
  });

  test('the loader accepts every registry [awake] name', () => {
    expect(settingNamesInTable('awake').filter((name) => !AWAKE_LOADER_KEYS.has(name))).toEqual([]);
    for (const name of settingNamesInTable('awake')) {
      const value = name === 'level1' ? 'true' : '5';
      expect(loads(`[awake]\n${name} = ${value}\n`)).not.toThrow();
    }
  });

  test('Level 2 settings stay outside the wire registry', () => {
    expect(SETTING_KEYS.filter((key) => LEVEL2_SETTING_KEYS.includes(key))).toEqual([]);
  });

  test('[display] keeps loading old files and tolerates unknown keys', () => {
    expect(settingNamesInTable('display')).toEqual(['max_bullet_length']);
    expect(load('[display]\nmax_bullet_length = 200\n').display.max_bullet_length).toBe(200);
    expect(load('[display]\nmax_bullet_length = 0\n').display.max_bullet_length).toBe(0);
    expect(loads('[display]\nmax_bullet_length = 200\nfuture_option = "x"\n')).not.toThrow();
  });

  test('display values: 0 and MAX_SAFE_INTEGER accepted; negatives, fractions, unsafe and text refused', () => {
    const d = entry('display.max_bullet_length');
    expect(isValidSettingValue(d, 0)).toBe(true);
    expect(isValidSettingValue(d, Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isValidSettingValue(d, -1)).toBe(false);
    expect(isValidSettingValue(d, 1.5)).toBe(false);
    expect(isValidSettingValue(d, Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isValidSettingValue(d, '500')).toBe(false);
    expect(isValidSettingValue(d, true)).toBe(false);
  });
});

describe('generated template', () => {
  const template = generateDefaultConfig();
  const tableText = (name: string): string => {
    const start = template.indexOf(`[${name}]\n`);
    const rest = template.slice(start + name.length + 3);
    const next = rest.search(/^\[/m);
    return next < 0 ? rest : rest.slice(0, next);
  };

  test('loads to exactly DEFAULT_CONFIG', () => {
    expect(load(template)).toEqual(DEFAULT_CONFIG);
  });

  test('[awake] and [display] show every registry key commented out at its default', () => {
    for (const d of settingsRegistry()) {
      const text = tableText(d.table);
      expect(text).toContain(`# ${d.name} = ${String(d.default)}\n`);
      // No uncommented assignment of any registry key in its table.
      expect(text).not.toMatch(new RegExp(`^[ \\t]*${d.name}[ \\t]*=`, 'm'));
    }
  });
});
