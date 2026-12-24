import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StatusWriter } from '../../src/cli/status-writer.ts';
import { buildStatuslineScript, installStatusLine } from '../../src/cli/statusline-installer.ts';
import { childEnv } from '../helpers/child-env.ts';

describe('buildStatuslineScript', () => {
  test('interpolates the remi directory into REMI_STATUS_FILE', () => {
    const script = buildStatuslineScript('/tmp/fake-remi');
    expect(script).toContain('REMI_STATUS_FILE="/tmp/fake-remi/status-$REMI_PORT.json"');
  });

  test('starts with bash shebang', () => {
    expect(buildStatuslineScript('/x')).toStartWith('#!/bin/bash\n');
  });

  test('emits the final echo line for context percentage and model', () => {
    const script = buildStatuslineScript('/x');
    expect(script).toContain('% context');
    expect(script).toContain('used_percentage');
  });

  test('renders "remi:" with no stray space before the port (#560)', () => {
    const script = buildStatuslineScript('/x');
    expect(script).toContain('REMI="remi:$REMI_PORT');
    expect(script).not.toContain('remi :$REMI_PORT');
  });

  test('drops the remi prefix when REMI_STATUS_BAR=1 (#565 de-dup)', () => {
    const script = buildStatuslineScript('/x');
    // The remi-fields branch is gated so it is skipped when remi draws its own
    // reserved-row bar; model/context still renders unconditionally.
    expect(script).toContain('"$REMI_STATUS_BAR" != "1"');
  });

  test('the status segment is the session status, with no auto-approve cue (#1125)', () => {
    const script = buildStatuslineScript('/x');
    expect(script).toContain('STATE="$S_STATUS"');
    expect(script).not.toContain('autoApprove');
    expect(script).not.toContain('evaluating');
    expect(script).not.toContain('needs you');
  });

  test('labels the real attach state, keeping the counter label as legacy fallback (#755)', () => {
    const script = buildStatuslineScript('/x');
    // reads the attach fields; "unset" marks an older daemon's status file
    expect(script).toContain('.attached');
    expect(script).toContain('.queuedCount');
    expect(script).toContain('CLIENT_INFO="attached"');
    expect(script).toContain('waiting');
    // legacy fallback stays for pre-#755 status files
    expect(script).toContain('client(s)');
  });
});

test('generated script renders safe literal profile labels', () => {
  expect(
    spawnSync('/bin/bash', ['-c', 'command -v jq'], {
      env: childEnv({ PATH: '/opt/homebrew/bin:/usr/bin:/bin' }),
    }).status,
  ).toBe(0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-display-'));
  try {
    const script = path.join(dir, 'statusline.sh');
    fs.writeFileSync(script, buildStatuslineScript(dir));
    const marker = path.join(dir, 'marker');
    const base = 'remi:19999 remi:dev | no clients | thinking | [Opus] 42% context';
    const status: Record<string, unknown> = {
      pid: process.pid,
      connections: 0,
      sessionStatus: 'thinking',
      repo: 'remi',
      branch: 'dev',
    };
    const run = (label: unknown, suppressed = false) => {
      status['profileLabel'] = label;
      fs.writeFileSync(path.join(dir, 'status-19999.json'), JSON.stringify(status));
      const result = spawnSync('/bin/bash', [script], {
        input: JSON.stringify({
          model: { display_name: 'Opus' },
          context_window: { used_percentage: 42 },
        }),
        encoding: 'utf8',
        cwd: dir,
        env: {
          PATH: '/opt/homebrew/bin:/usr/bin:/bin',
          REMI_PORT: '19999',
          REMI_STATUS_BAR: suppressed ? '1' : '0',
          HOME: dir,
        },
      });
      expect(result.status).toBe(0);
      return result.stdout;
    };
    expect(run('Day job')).toBe(`${base} | profile:Day job\n`);
    expect(run(undefined)).toBe(`${base}\n`);
    expect(run('Day job', true)).toBe('[Opus] 42% context\n');
    expect(run(42)).toBe(`${base}\n`);
    expect(run('\x1b\t\u202e')).toBe(`${base}\n`);
    expect(run(`${'a'.repeat(63)}\x1b😀z\u2028`)).toBe(`${base} | profile:${'a'.repeat(63)}😀\n`);
    status['repo'] = '';
    status['branch'] = '';
    expect(run('Day job')).toBe(
      'remi:19999 | no clients | thinking | [Opus] 42% context | profile:Day job\n',
    );
    status['branch'] = 'dev';
    expect(run('Day job')).toBe(
      'remi:19999 dev | no clients | thinking | [Opus] 42% context | profile:Day job\n',
    );
    status['repo'] = 're\x1fmi\tname';
    status['branch'] = 'd\x1fe\x1bv\x85';
    expect(run('Day job')).toBe(
      'remi:19999 reminame:dev | no clients | thinking | [Opus] 42% context | profile:Day job\n',
    );
    status['repo'] = 'remi';
    status['branch'] = 'dev';
    const writer = new StatusWriter(
      {
        pid: process.pid,
        connections: 0,
        sessionStatus: 'thinking',
        adapters: [],
        wsPort: 19999,
        sessionId: null,
        repo: 'remi',
        branch: 'dev',
      },
      {
        getTargetFile: () => path.join(dir, 'status-19999.json'),
        isEnabled: () => true,
        writeLog: () => {},
      },
    );
    writer.update({ profileLabel: 'Work \ud83d' });
    writer.flush();
    const result = spawnSync('/bin/bash', [script], {
      input: JSON.stringify({
        model: { display_name: 'Opus' },
        context_window: { used_percentage: 42 },
      }),
      encoding: 'utf8',
      cwd: dir,
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', REMI_PORT: '19999', HOME: dir },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${base} | profile:Work \n`);
    const literal = `quote'" $HOME \`touch marker\` % \\literal`;
    expect(run(literal)).toBe(`${base} | profile:${literal}\n`);
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('installStatusLine', () => {
  let tmpRemi: string;
  let sandbox: string;
  let settingsPath: string;

  beforeEach(() => {
    tmpRemi = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-statusline-'));
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-sandbox-'));
    settingsPath = path.join(sandbox, '.claude', 'settings.json');
  });

  afterEach(() => {
    fs.rmSync(tmpRemi, { recursive: true, force: true });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('writes statusline.sh into the target directory with exec mode', () => {
    installStatusLine(tmpRemi, settingsPath);
    const scriptPath = path.join(tmpRemi, 'statusline.sh');
    expect(fs.existsSync(scriptPath)).toBe(true);
    const stat = fs.statSync(scriptPath);
    expect((stat.mode & 0o777).toString(8)).toBe('755');
  });

  test('installs statusLine key in the settings file when missing', () => {
    installStatusLine(tmpRemi, settingsPath);
    expect(fs.existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(settings.statusLine).toEqual({
      type: 'command',
      command: path.join(tmpRemi, 'statusline.sh'),
    });
  });

  test('preserves existing statusLine key if already set', () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: '/custom/path' } }),
    );
    installStatusLine(tmpRemi, settingsPath);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(settings.statusLine.command).toBe('/custom/path');
  });

  test('does not clobber unrelated settings keys', () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ foo: 'bar', env: { X: '1' } }));
    installStatusLine(tmpRemi, settingsPath);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(settings.foo).toBe('bar');
    expect(settings.env).toEqual({ X: '1' });
    expect(settings.statusLine).toBeDefined();
  });

  test('with registration off it writes the script but leaves Claude settings untouched (REMI_HOME)', () => {
    installStatusLine(tmpRemi, settingsPath, false);
    expect(fs.existsSync(path.join(tmpRemi, 'statusline.sh'))).toBe(true);
    expect(fs.existsSync(settingsPath)).toBe(false);
  });

  test('does not throw when the settings file is corrupted JSON', () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, '{not valid json');
    expect(() => installStatusLine(tmpRemi, settingsPath)).not.toThrow();
  });
});
