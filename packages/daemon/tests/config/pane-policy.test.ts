import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_CONFIG,
  applyEnvOverrides,
  assertDaemonPanesConfig,
  formatConfig,
  generateDefaultConfig,
  loadConfig,
  parseConfigText,
} from '../../src/config/config.ts';

const TEST_DIR = path.join(os.tmpdir(), `remi-pane-policy-test-${process.pid}`);
const TEST_CONFIG = path.join(TEST_DIR, 'config.toml');

beforeEach(() => {
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('[daemon.panes] configuration (#1641)', () => {
  test('defaults to terminal_view = false when omitted or empty and round-trips safely', () => {
    expect(DEFAULT_CONFIG.daemon.panes).toEqual({ terminal_view: false });
    expect(loadConfig(path.join(TEST_DIR, 'absent.toml')).daemon.panes).toEqual({
      terminal_view: false,
    });

    fs.writeFileSync(TEST_CONFIG, '[daemon.panes]\n');
    expect(loadConfig(TEST_CONFIG).daemon.panes).toEqual({ terminal_view: false });

    const generated = generateDefaultConfig();
    expect(generated).toContain('[daemon.panes]');
    expect(generated).toContain('terminal_view = false');
    fs.writeFileSync(TEST_CONFIG, generated);
    const roundtripped = loadConfig(TEST_CONFIG);
    expect(roundtripped).toEqual(DEFAULT_CONFIG);
    expect(formatConfig(roundtripped, TEST_CONFIG)).toContain('[daemon.panes]');
    expect(formatConfig(roundtripped, TEST_CONFIG)).toContain('terminal_view = false');
  });

  test('loads explicit true and false booleans and preserves across env overrides', () => {
    for (const enabled of [true, false]) {
      fs.writeFileSync(TEST_CONFIG, `[daemon.panes]\nterminal_view = ${enabled}\n`);
      const cfg = loadConfig(TEST_CONFIG);
      expect(cfg.daemon.panes).toEqual({ terminal_view: enabled });
      expect(applyEnvOverrides(cfg).daemon.panes).toEqual({ terminal_view: enabled });
      expect(formatConfig(cfg, TEST_CONFIG)).toContain(`terminal_view = ${enabled}`);
    }
  });

  test('rejects invalid tables, unknown keys, non-boolean values and prototype pollution fail closed', () => {
    const badToml = [
      '[daemon]\npanes = true',
      '[daemon]\npanes = "terminal_view"',
      '[daemon]\npanes = []',
      '[daemon.panes]\nunknown_flag = true',
      '[daemon.panes]\nterminal_view = true\nextra = false',
      '[daemon.panes]\nterminal_view = "true"',
      '[daemon.panes]\nterminal_view = 1',
      '[daemon.panes]\nterminal_view = ["true"]',
      '[daemon.panes]\nterminal_view = { value = true }',
    ];
    for (const toml of badToml) {
      fs.writeFileSync(TEST_CONFIG, toml);
      expect(() => loadConfig(TEST_CONFIG)).toThrow(/PANES_CONFIG_INVALID/);
    }

    const polluted = Object.create({ terminal_view: true });
    expect(() => assertDaemonPanesConfig(polluted, TEST_CONFIG)).toThrow(/PANES_CONFIG_INVALID/);
    expect(() =>
      applyEnvOverrides({
        ...DEFAULT_CONFIG,
        daemon: { ...DEFAULT_CONFIG.daemon, panes: { terminal_view: 'yes' } as never },
      }),
    ).toThrow(/PANES_CONFIG_INVALID/);
  });

  test('validation errors never leak raw secret strings from malformed values', () => {
    const secret = 'remi-secret-token-should-never-appear-in-error';
    const cases = [
      `[daemon]\npanes = "${secret}"`,
      `[daemon.panes]\nterminal_view = "${secret}"`,
      `[daemon.panes]\n${secret} = true`,
    ];
    for (const raw of cases) {
      let message = '';
      try {
        parseConfigText(raw, TEST_CONFIG);
      } catch (err) {
        message = String(err);
      }
      expect(message).toContain('PANES_CONFIG_INVALID');
      expect(message).not.toContain(secret);
    }
  });
});
