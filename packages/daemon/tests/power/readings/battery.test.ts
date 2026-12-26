import { expect, test } from 'bun:test';
import { DEFAULT_CONFIG } from '../../../src/config/config.ts';
import {
  batteryReadingOptions,
  parseBattery,
  readBattery,
} from '../../../src/power/readings/battery.ts';

const fixture = (name: string) =>
  Bun.file(new URL(`../fixtures/battery/${name}.txt`, import.meta.url)).text();
const [miniPmset, miniIoreg, macBookPmset, macBookIoreg] = await Promise.all([
  fixture('pmset-batt-mac-mini-ac'),
  fixture('ioreg-battery-mac-mini'),
  fixture('pmset-batt-macbook-ac'),
  fixture('ioreg-battery-macbook'),
]);

test('captured Mac mini and MacBook Air AC readings distinguish battery presence', () => {
  expect(parseBattery(miniPmset, miniIoreg)).toEqual({ kind: 'none' });
  expect(parseBattery(miniPmset, '')).toEqual({ kind: 'none' });
  expect(parseBattery(macBookPmset, macBookIoreg)).toEqual({
    kind: 'battery',
    source: 'ac',
    percent: 100,
    remainingMinutes: 0,
  });
});

test.each([
  ['battery-just-unplugged', 'battery', 100, null],
  ['battery-idle', 'battery', 97, 578],
  ['charging', 'ac', 88, 51],
] as const)('captured MacBook Air %s reading', async (state, source, percent, remainingMinutes) => {
  const [pmset, ioreg] = await Promise.all([
    fixture(`pmset-batt-macbook-${state}`),
    fixture(`ioreg-battery-macbook-${state}`),
  ]);
  expect(parseBattery(pmset, ioreg)).toEqual({
    kind: 'battery',
    source,
    percent,
    remainingMinutes,
  });
});

test('synthetic AC attached; not charging reading has no estimate', () => {
  const pmset =
    "Now drawing from 'AC Power'\n -InternalBattery-0 (id=0)\t80%; AC attached; not charging present: true\n";
  expect(parseBattery(pmset, macBookIoreg)).toEqual({
    kind: 'battery',
    source: 'ac',
    percent: 80,
    remainingMinutes: null,
  });
});

test.each([
  [miniPmset, macBookIoreg, 'battery presence'],
  [macBookPmset, miniIoreg, 'battery presence'],
  [
    macBookPmset,
    macBookIoreg.replace('    }', '      "BatteryInstalled" = Yes\n    }'),
    'battery presence',
  ],
  [macBookPmset, macBookIoreg.trimEnd().slice(0, -1), 'battery presence'],
  [macBookPmset.replace('AC Power', 'UPS Power'), macBookIoreg, 'power source'],
  ['', '', 'power source'],
  [macBookPmset.replace('100%', '101%'), macBookIoreg, 'battery status'],
  [macBookPmset.replace('0:00', '0:60'), macBookIoreg, 'battery status'],
  [macBookPmset.replace('present: true', 'present: false'), macBookIoreg, 'battery status'],
] as const)('invalid battery reading reports only a fixed reason %#', (pmset, ioreg, reason) => {
  expect(parseBattery(pmset, ioreg)).toEqual({ kind: 'unknown', reason });
});

test.skipIf(process.platform !== 'darwin')(
  'the real tools respect the configured stdout limit',
  async () => {
    const options = batteryReadingOptions({
      ...DEFAULT_CONFIG.awake,
      reading_deadline_ms: 3_000,
      reading_stdout_max_bytes: 16,
      reading_stderr_max_bytes: 32,
      reading_kill_grace_ms: 250,
    });
    expect(options).toEqual({
      timeoutMs: 3_000,
      maxStdoutBytes: 16,
      maxStderrBytes: 32,
      killGraceMs: 250,
    });
    expect(await readBattery(options)).toEqual({ kind: 'unknown', reason: 'oversize' });
  },
);
