/**
 * ClaudeHarness (#1163): the Claude values behind the harness seam, each
 * compared with a literal written by hand so a change to the value fails here
 * instead of agreeing with itself.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateId } from '@remi/shared';
import { ClaudeHarness, type Harness } from '../../src/harness/index.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';
import { CLI_TS, isolatedEnv } from '../integration/hub-test-utils.ts';

const ID = '44444444-4444-4444-8444-444444444444';

describe('ClaudeHarness', () => {
  const projectsDir = path.join(os.tmpdir(), 'remi-claude-harness-projects');
  const harness: Harness = new ClaudeHarness(new TranscriptDiscovery({ projectsDir }));

  test('a graceful Stop types /exit', () => {
    expect(harness.gracefulExitInput).toBe('/exit');
  });

  test('resumeArgs is --resume followed by the session id', () => {
    expect(harness.resumeArgs(ID)).toEqual(['--resume', ID]);
  });

  test('resumeArgs returns a new array each call, so a caller may extend it', () => {
    const first = harness.resumeArgs(ID);
    first.push('--extra');
    expect(harness.resumeArgs(ID)).toEqual(['--resume', ID]);
  });

  test('transcriptPath is <projectsDir>/<project path, "/" -> "-">/<id>.jsonl', () => {
    expect(harness.transcriptPath('/Users/x/my.proj', ID)).toBe(
      `${projectsDir}/-Users-x-my.proj/${ID}.jsonl`,
    );
  });

  test('transcriptPath keeps dashes already in the project path (the encoding is lossy)', () => {
    // `/Users/my-project` and `/Users/my/project` collide on purpose: Claude
    // Code's own encoding is lossy, and the harness must reproduce it, not fix it.
    expect(harness.transcriptPath('/Users/my-project', ID)).toBe(
      harness.transcriptPath('/Users/my/project', ID),
    );
  });

  test('transcriptPath follows the projects directory the discovery was built with', () => {
    const other = path.join(os.tmpdir(), 'remi-claude-harness-other');
    const otherHarness = new ClaudeHarness(new TranscriptDiscovery({ projectsDir: other }));
    expect(otherHarness.transcriptPath('/a/b', ID)).toBe(`${other}/-a-b/${ID}.jsonl`);
  });

  test('openTranscriptChat reads the resolved JSONL file', async () => {
    const claude = new ClaudeHarness(new TranscriptDiscovery({ projectsDir }));
    const file = path.join(import.meta.dir, '../fixtures/transcript/queued-command-excerpt.jsonl');
    const chat = claude.openTranscriptChat(ID, file);
    expect(await chat.readHistory((message) => expect(message.sessionId).toBe(ID))).toBe(5);
  });

  test('preflight preserves interactive args and returns exit code 2 for refused flags', () => {
    const claude = new ClaudeHarness(new TranscriptDiscovery({ projectsDir }));
    const args = ['--model', 'opus', '--', '--worktree'];
    expect(claude.preflight(args)).toEqual({ ok: true, args });
    expect(claude.preflight(['--worktree'])).toEqual({
      ok: false,
      exitCode: 2,
      message: expect.stringContaining('--worktree'),
    });
  });
});

describe('Claude CLI preflight with --recent', () => {
  let home: string;
  let remiHome: string;
  let recent: string;
  let bin: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-claude-preflight-'));
    remiHome = path.join(home, 'remi');
    recent = path.join(home, 'recent');
    bin = path.join(home, 'bin');
    for (const dir of [remiHome, recent, bin]) fs.mkdirSync(dir);
    new SessionStore(path.join(remiHome, 'sessions.json')).save({
      remiSessionId: generateId(),
      claudeSessionId: ID,
      projectPath: recent,
      startedAt: new Date().toISOString(),
      port: 18766,
      pid: 0,
      exitedAt: new Date().toISOString(),
      exitCode: 0,
    });
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function configureProfile(harness: 'claude' | 'codex', args: string[] = []) {
    const profileDir = path.join(home, 'profile');
    fs.mkdirSync(profileDir);
    fs.writeFileSync(
      path.join(remiHome, 'config.toml'),
      [
        '[profiles.work]',
        'label = "Work"',
        `harness = "${harness}"`,
        `folders = [${JSON.stringify(recent)}]`,
        `args = ${JSON.stringify(args)}`,
        `[profiles.work.${harness}]`,
        'expects = "subscription"',
        `dir = ${JSON.stringify(profileDir)}`,
      ].join('\n'),
    );
    // External CLI fixture only. Remi's picker, profile resolver and validators run from source.
    fs.writeFileSync(
      path.join(bin, harness),
      `#!/bin/sh
case "$*" in
  'auth status --json') printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit 0 ;;
  'login status') exit 0 ;;
esac
printf '%s\\n' "$@" > "$HOME/launched-args"
`,
      { mode: 0o700 },
    );
  }

  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, CLI_TS, ...args], {
      cwd: home,
      env: isolatedEnv(home, {
        REMI_HOME: remiHome,
        REMI_PROFILE: '',
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      }),
      stdin: Buffer.from('1\n'),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 8000,
    });
    return { code: result.exitCode, stderr: result.stderr.toString() };
  }

  test.each([
    [['claude', '--recent', '-p']],
    [['--harness', 'claude', '--recent', '--', '--worktree']],
    [['--resume', '--recent', '-p']],
  ])('%j refuses before the picker even with configured profiles', (args) => {
    configureProfile('codex');
    const result = run(...args);
    expect(result).toEqual({ code: 2, stderr: expect.stringContaining('remi claude refuses') });
    expect(result.stderr).not.toContain('Select directory');
  });

  test('implicit Claude without profiles refuses before the picker', () => {
    const result = run('--recent', '--', '--worktree');
    expect(result).toEqual({
      code: 2,
      stderr: expect.stringContaining('remi claude refuses --worktree'),
    });
    expect(result.stderr).not.toContain('Select directory');
  });

  test('a selected Codex profile accepts --worktree as prompt text', () => {
    configureProfile('codex');
    const result = run('--recent', '--', '--worktree');
    expect(result.stderr).toContain('Select directory');
    expect(result.stderr).not.toContain('remi claude refuses');
    const launched = path.join(home, 'launched-args');
    expect(fs.existsSync(launched), result.stderr).toBe(true);
    expect(fs.readFileSync(launched, 'utf8')).toEndWith('--\n--worktree\n');
  }, 10_000);

  test('a selected Claude profile refuses before launch', () => {
    configureProfile('claude');
    const result = run('--recent', '--', '--worktree');
    expect(result).toEqual({
      code: 2,
      stderr: expect.stringContaining('remi claude refuses --worktree'),
    });
    expect(result.stderr).toContain('Select directory');
    expect(fs.existsSync(path.join(remiHome, 'identity.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'launched-args'))).toBe(false);
  });

  test('a Claude daemon refuses an invalid argument supplied by its profile', () => {
    configureProfile('claude', ['--print']);
    const result = run('--daemon', '--recent');
    expect(result).toEqual({
      code: 2,
      stderr: expect.stringContaining('remi claude refuses --print'),
    });
    expect(result.stderr).toContain('Select directory');
    expect(fs.existsSync(path.join(remiHome, 'identity.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'launched-args'))).toBe(false);
  });

  test('the Claude wrapper keeps literal prompt text after Remi binding options', () => {
    configureProfile('claude');
    const result = run('--recent', '--', '--', '-p');
    const launched = path.join(home, 'launched-args');
    expect(fs.existsSync(launched), result.stderr).toBe(true);
    const args = fs.readFileSync(launched, 'utf8').trimEnd().split('\n');
    expect(args.slice(0, 1)).toEqual(['--session-id']);
    expect(args.slice(-2)).toEqual(['--', '-p']);
  }, 10_000);
});
