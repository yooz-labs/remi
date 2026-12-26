import { expect, test } from 'bun:test';
import {
  DEFAULT_CONFIG,
  formatConfig,
  generateDefaultConfig,
  parseConfigText,
} from '../../src/config/config.ts';
import { LEVEL2_DEFAULTS, LEVEL2_SETTING_KEYS } from '../../src/power/level2-settings.ts';

test('the TOML loader accepts every Level 2 key and documents its default', () => {
  const rows = LEVEL2_SETTING_KEYS.map((key) => `${key} = ${JSON.stringify(LEVEL2_DEFAULTS[key])}`);
  const template = generateDefaultConfig();
  for (const row of rows) expect(template).toContain(`# ${row}\n`);
  expect(parseConfigText(template).config.awake).toEqual(DEFAULT_CONFIG.awake);
  expect(parseConfigText(`[awake]\n${rows.join('\n')}`)).toMatchObject({
    config: { awake: DEFAULT_CONFIG.awake },
    level2Warnings: [],
  });
});

test('Level 2 overrides and warnings survive config loading without exposing process names', () => {
  const { config, level2Warnings } = parseConfigText(`[awake]
level2 = true
level2_start_battery_percent = 33
thermal_revert_level = "trapping"
foreign_holder_ignore = ["fixture-process"]
`);
  expect(config.awake).toMatchObject({
    level2: true,
    thermal_revert_level: 'trapping',
    foreign_holder_ignore: ['fixture-process'],
  });
  expect(level2Warnings).toEqual([expect.stringContaining('awake.level2_start_battery_percent')]);
  expect(formatConfig(config)).toContain('foreign_holder_ignore = [1 names]');
  expect(formatConfig(config)).not.toContain('fixture-process');
});

test.each([
  ['level2 = 1', 'awake.level2'],
  ['level2_start_battery_percent = 29', 'awake.level2_revert_battery_percent'],
  ['thermal_refuse_level = "trapping"', 'awake.thermal_revert_level'],
  ['endpoint_read_deadline_ms = 0', 'awake.endpoint_read_deadline_ms'],
  ['allow_phone = true', 'unsupported key(s): allow_phone'],
])('the loader rejects %s', (entry, message) => {
  expect(() => parseConfigText(`[awake]\n${entry}`)).toThrow(message);
});
