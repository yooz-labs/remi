/**
 * The settings audit (#1805, ADR 0052): one bounded JSON line per committed write in a 0600
 * `config-changes.log` that rotates to `.1`, and one hub log line per key. Real files only.
 */

import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SETTINGS_AUDIT_FILE,
  SETTINGS_AUDIT_MAX_BYTES,
  type SettingsAuditEntry,
  appendSettingsAudit,
  settingsAuditLogLines,
} from '../../src/config/settings-audit.ts';

let directory: string;
let file: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-settings-audit-'));
  file = path.join(directory, SETTINGS_AUDIT_FILE);
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const entry = (label = 'Remi for Mac'): SettingsAuditEntry => ({
  at: '2026-12-16T12:00:00.000Z',
  device: { label, fingerprint: '0123456789abcdef' },
  changes: [
    { key: 'awake.question_hold_minutes', from: 30, to: 45, reset: false },
    { key: 'awake.level1', from: false, to: true, reset: true },
  ],
});

const lines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

test('each append adds one JSON line with the device and registry values, in a 0600 file', () => {
  appendSettingsAudit(directory, entry());
  appendSettingsAudit(directory, entry());
  expect(lines()).toHaveLength(2);
  expect(JSON.parse(lines()[0] as string)).toEqual({
    at: '2026-12-16T12:00:00.000Z',
    device: { label: 'Remi for Mac', fingerprint: '0123456789abcdef' },
    changes: [
      { key: 'awake.question_hold_minutes', from: 30, to: 45 },
      { key: 'awake.level1', from: false, to: true, reset: true },
    ],
  });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test('an existing 0644 log is tightened to 0600', () => {
  fs.writeFileSync(file, '', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  appendSettingsAudit(directory, entry());
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(lines()).toHaveLength(1);
});

test('a label with newlines and control characters stays one bounded line', () => {
  const hostile = `evil\nlabel\tx\u0007${'y'.repeat(200)}`;
  appendSettingsAudit(directory, entry(hostile));
  expect(lines()).toHaveLength(1);
  const label = JSON.parse(lines()[0] as string).device.label as string;
  expect(label).not.toContain('\n');
  expect(label).not.toContain('\u0007');
  expect([...label].length).toBeLessThanOrEqual(64);
  for (const line of settingsAuditLogLines(entry(hostile))) {
    expect(line).not.toContain('\n');
    expect(line).not.toContain('\u0007');
  }
});

test('hub log lines name the label, the fingerprint prefix and each change', () => {
  expect(settingsAuditLogLines(entry())).toEqual([
    '[Config] Remi for Mac 01234567 set awake.question_hold_minutes 30 -> 45',
    '[Config] Remi for Mac 01234567 reset awake.level1 false -> true',
  ]);
});

test('a write that would pass the size bound rotates the log to .1 first', () => {
  fs.writeFileSync(file, `${'x'.repeat(SETTINGS_AUDIT_MAX_BYTES - 10)}\n`, { mode: 0o600 });
  const before = fs.readFileSync(file);
  appendSettingsAudit(directory, entry());
  expect(fs.readFileSync(`${file}.1`)).toEqual(before);
  expect(lines()).toHaveLength(1);
  expect(JSON.parse(lines()[0] as string).device.fingerprint).toBe('0123456789abcdef');
});

test('a symlinked log is refused and its target is untouched', () => {
  const target = path.join(directory, 'elsewhere.txt');
  fs.writeFileSync(target, 'keep me\n');
  fs.symlinkSync(target, file);
  expect(() => appendSettingsAudit(directory, entry())).toThrow();
  expect(fs.readFileSync(target, 'utf8')).toBe('keep me\n');
});

test.skipIf(process.platform === 'win32').each([
  {
    name: 'config.toml',
    source: '../../src/config/settings-writer.ts',
    snippet:
      'console.log(readSettings({ configPath, revisionKey: Buffer.alloc(32), canWrite: true }).file.error?.code);',
    api: 'readSettings',
    result: 'CONFIG_UNSUPPORTED_FILE',
  },
  {
    name: SETTINGS_AUDIT_FILE,
    source: '../../src/config/settings-audit.ts',
    snippet: `try {
      appendSettingsAudit(directory, JSON.parse(process.env.REMI_TEST_AUDIT_ENTRY));
    } catch (error) {
      console.log(error.code ?? error.message);
    }`,
    api: 'appendSettingsAudit',
    result: 'ENXIO',
  },
])(
  'a $name FIFO is refused without waiting for another process to open it',
  ({ name, source, snippet, api, result }) => {
    const fifo = path.join(directory, name);
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    // The child deadline also bounds the test when a regression blocks in openSync.
    const child = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { ${api} } from ${JSON.stringify(path.resolve(import.meta.dir, source))};
       const { REMI_TEST_FIFO: configPath, REMI_TEST_DIR: directory } = process.env;
       ${snippet}`,
      ],
      {
        env: {
          ...process.env,
          REMI_TEST_FIFO: fifo,
          REMI_TEST_DIR: directory,
          REMI_TEST_AUDIT_ENTRY: JSON.stringify(entry()),
        },
        timeout: 3_000,
      },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString().trim()).toBe(result);
    expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
  },
);
