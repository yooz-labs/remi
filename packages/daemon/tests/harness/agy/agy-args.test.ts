import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  UUID_PATTERN,
  resolveAgyWorkingDirectory,
  validateAgyArgs,
  validateAgyRemoteArgs,
} from '../../../src/harness/agy/agy-args.ts';

const SAMPLE_UUID = 'ABCDEF12-3456-7890-ABCD-EF1234567890';
const SECOND_UUID = '11111111-2222-3333-4444-555555555555';

describe('validateAgyArgs', () => {
  test('accepts empty arguments cleanly', () => {
    expect(validateAgyArgs([])).toEqual({
      ok: true,
      args: [],
      resumeConversationId: null,
      mode: null,
      dangerouslySkipPermissions: false,
    });
  });

  test.each([
    ['--model', 'claude-opus-4', null],
    ['--effort', 'high', null],
    ['--mode', 'accept-edits', 'accept-edits'],
    ['--agent', 'research', null],
    ['--add-dir', '/tmp/extra', null],
    ['--project', '/tmp/proj', null],
    ['--prompt-interactive', 'start work', null],
    ['--log-file', '/tmp/agy.log', null],
  ])('allows valued long flag %s in split and joined forms', (flag, value, expectedMode) => {
    expect(validateAgyArgs([flag, value])).toEqual({
      ok: true,
      args: [flag, value],
      resumeConversationId: null,
      mode: expectedMode,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs([`${flag}=${value}`])).toEqual({
      ok: true,
      args: [`${flag}=${value}`],
      resumeConversationId: null,
      mode: expectedMode,
      dangerouslySkipPermissions: false,
    });
  });

  test.each([
    '--continue',
    '-c',
    '--sandbox',
    '--dangerously-skip-permissions',
    '--new-project',
    '--disable-slash-commands',
    '--help',
    '-h',
  ])('allows boolean flag %s', (flag) => {
    expect(validateAgyArgs([flag])).toEqual({
      ok: true,
      args: [flag],
      resumeConversationId: null,
      mode: null,
      dangerouslySkipPermissions: flag === '--dangerously-skip-permissions',
    });
  });

  test('extracts normalized launch-mode hints with last-wins semantics for repeated --mode (#1881)', () => {
    expect(validateAgyArgs(['--mode', 'auto'])).toEqual({
      ok: true,
      args: ['--mode', 'auto'],
      resumeConversationId: null,
      mode: 'auto',
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['--mode=AUTO'])).toEqual({
      ok: true,
      args: ['--mode=AUTO'],
      resumeConversationId: null,
      mode: 'auto',
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['--mode', 'auto', '--mode', 'plan'])).toEqual({
      ok: true,
      args: ['--mode', 'auto', '--mode', 'plan'],
      resumeConversationId: null,
      mode: 'plan',
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['--mode=plan', '--mode=auto'])).toEqual({
      ok: true,
      args: ['--mode=plan', '--mode=auto'],
      resumeConversationId: null,
      mode: 'auto',
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['--mode', 'auto', '--mode=accept-edits'])).toEqual({
      ok: true,
      args: ['--mode', 'auto', '--mode=accept-edits'],
      resumeConversationId: null,
      mode: 'accept-edits',
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['--mode', 'plan', '--dangerously-skip-permissions'])).toEqual({
      ok: true,
      args: ['--mode', 'plan', '--dangerously-skip-permissions'],
      resumeConversationId: null,
      mode: 'plan',
      dangerouslySkipPermissions: true,
    });
    expect(validateAgyArgs(['--mode=   ']).ok).toBe(false);
  });

  test('allows -i prompt-interactive in split, attached, and = forms', () => {
    expect(validateAgyArgs(['-i', 'hello world'])).toEqual({
      ok: true,
      args: ['-i', 'hello world'],
      resumeConversationId: null,
      mode: null,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['-i=hello'])).toEqual({
      ok: true,
      args: ['-i=hello'],
      resumeConversationId: null,
      mode: null,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['-ihello'])).toEqual({
      ok: true,
      args: ['-ihello'],
      resumeConversationId: null,
      mode: null,
      dangerouslySkipPermissions: false,
    });
  });

  test('normalizes uppercase resume UUID across --conversation, --resume, and -r forms', () => {
    const lower = SAMPLE_UUID.toLowerCase();
    expect(UUID_PATTERN.test(SAMPLE_UUID)).toBe(true);

    expect(validateAgyArgs(['--conversation', SAMPLE_UUID])).toEqual({
      ok: true,
      args: ['--conversation', lower],
      resumeConversationId: lower,
      mode: null,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs([`--resume=${SAMPLE_UUID}`])).toEqual({
      ok: true,
      args: [`--resume=${lower}`],
      resumeConversationId: lower,
      mode: null,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs(['-r', SAMPLE_UUID])).toEqual({
      ok: true,
      args: ['-r', lower],
      resumeConversationId: lower,
      mode: null,
      dangerouslySkipPermissions: false,
    });
    expect(validateAgyArgs([`-r${SAMPLE_UUID}`])).toEqual({
      ok: true,
      args: [`-r${lower}`],
      resumeConversationId: lower,
      mode: null,
      dangerouslySkipPermissions: false,
    });
  });

  test('refuses missing, flag-shaped, joined-boolean, or invalid UUID values', () => {
    expect(validateAgyArgs(['--model']).ok).toBe(false);
    expect(validateAgyArgs(['--model', '--sandbox']).ok).toBe(false);
    expect(validateAgyArgs(['--model=']).ok).toBe(false);
    expect(validateAgyArgs(['--sandbox=true']).ok).toBe(false);
    expect(validateAgyArgs(['-i']).ok).toBe(false);
    expect(validateAgyArgs(['-i', '-c']).ok).toBe(false);
    expect(validateAgyArgs(['-r']).ok).toBe(false);
    expect(validateAgyArgs(['--conversation', 'not-a-uuid'])).toEqual({
      ok: false,
      error: 'remi agy: --conversation requires a conversation UUID',
    });
    expect(validateAgyArgs(['-r', '1234']).ok).toBe(false);
  });

  test('refuses conflicting resume flags and --continue + --resume combinations', () => {
    const dup = validateAgyArgs(['--conversation', SAMPLE_UUID, '-r', SECOND_UUID]);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toContain('at most one');

    const cThenR = validateAgyArgs(['-c', '-r', SAMPLE_UUID]);
    expect(cThenR.ok).toBe(false);
    if (!cThenR.ok) expect(cThenR.error).toContain('cannot combine');

    const rThenC = validateAgyArgs(['--resume', SAMPLE_UUID, '--continue']);
    expect(rThenC.ok).toBe(false);
    if (!rThenC.ok) expect(rThenC.error).toContain('cannot combine');
  });

  test.each([
    ['-p', 'interactive PTY'],
    ['--print', 'interactive PTY'],
    ['--prompt', 'interactive PTY'],
    ['--print-timeout', 'interactive PTY'],
    ['--input-format', 'stream formatting'],
    ['--output-format', 'stream formatting'],
    ['--json-schema', 'stream formatting'],
    ['--remote-control', 'remote agent control'],
    ['--remote-agent', 'remote agent control'],
    ['--settings', 'unknown setting'],
  ])('refuses non-interactive or conflicting flag %s', (flag, _hint) => {
    const res = validateAgyArgs([flag, 'value']);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(flag);
  });

  test('--settings refusal explains why remi manages .agents/hooks.json directly', () => {
    const res = validateAgyArgs(['--settings', '{}']);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('--settings');
      expect(res.error).toContain('.agents/hooks.json');
    }
  });

  test.each([
    ['-w', 'the user or Remi manages git worktrees'],
    ['--worktree', 'the user or Remi manages git worktrees'],
    ['--hub', 'Remi manages the hub'],
    ['--hub-port', 'Remi manages the hub'],
  ])('%s explains the launch refusal', (flag, reason) => {
    const result = validateAgyArgs([flag, 'value']);
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining(reason),
    });
    if (!result.ok) expect(result.error).toContain(flag);
    expect(validateAgyRemoteArgs([flag, 'value']).ok).toBe(false);
  });

  test('refuses retired --backend flag with interactive PTY message', () => {
    for (const argv of [['--backend', 'acp'], ['--backend', 'pty'], ['--backend=acp']]) {
      const res = validateAgyArgs(argv);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('--backend');
        expect(res.error).toContain('interactive PTY mode only');
      }
      expect(validateAgyRemoteArgs(argv).ok).toBe(false);
    }
  });

  test('refuses acp, positional words, unknown flags, NUL bytes, and unexpected --', () => {
    const acpRes = validateAgyArgs(['acp']);
    expect(acpRes.ok).toBe(false);
    if (!acpRes.ok) expect(acpRes.error).toContain('acp');

    const posRes = validateAgyArgs(['fix the bug']);
    expect(posRes.ok).toBe(false);
    if (!posRes.ok) expect(posRes.error).toContain('--prompt-interactive');

    const unkRes = validateAgyArgs(['--unknown-flag']);
    expect(unkRes.ok).toBe(false);
    if (!unkRes.ok) expect(unkRes.error).toContain('--unknown-flag');

    const nulRes = validateAgyArgs(['--model', 'abc\0def']);
    expect(nulRes.ok).toBe(false);
    const nulFlagRes = validateAgyArgs(['--mod\0el', 'abc']);
    expect(nulFlagRes.ok).toBe(false);

    const sepRes = validateAgyArgs(['--']);
    expect(sepRes.ok).toBe(false);
  });
});

describe('resolveAgyWorkingDirectory', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-args-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('resolves a real or symlinked directory via realpathSync', () => {
    const realTarget = path.join(tmpDir, 'real-dir');
    const symTarget = path.join(tmpDir, 'sym-dir');
    fs.mkdirSync(realTarget);
    fs.symlinkSync(realTarget, symTarget);

    const res = resolveAgyWorkingDirectory(symTarget);
    expect(res).toEqual({ ok: true, directory: realTarget });
  });

  test('refuses nonexistent paths and regular files', () => {
    const missing = resolveAgyWorkingDirectory(path.join(tmpDir, 'does-not-exist'));
    expect(missing.ok).toBe(false);

    const filePath = path.join(tmpDir, 'plain.txt');
    fs.writeFileSync(filePath, 'hello');
    const notDir = resolveAgyWorkingDirectory(filePath);
    expect(notDir.ok).toBe(false);
    if (!notDir.ok) expect(notDir.error).toContain('not a directory');
  });
});

describe('validateAgyRemoteArgs', () => {
  const remoteOk = (args: unknown) => {
    const res = validateAgyRemoteArgs(args);
    if (!res.ok) throw new Error(`expected ok, got: ${res.error}`);
    return res;
  };
  const remoteRefused = (args: unknown): string => {
    const res = validateAgyRemoteArgs(args);
    if (res.ok) throw new Error(`expected refusal, got ${JSON.stringify(res.args)}`);
    return res.error;
  };

  test('accepts empty arguments and allowed remote slots', () => {
    expect(remoteOk([])).toEqual({ ok: true, args: [], resumeThreadId: null });
    expect(
      remoteOk([
        '--model',
        'gemini-2.5-pro:v1[a]-_b',
        '--effort',
        'high',
        '--mode',
        'plan',
        '--conversation',
        SAMPLE_UUID,
      ]),
    ).toEqual({
      ok: true,
      args: [
        '--model',
        'gemini-2.5-pro:v1[a]-_b',
        '--effort',
        'high',
        '--mode',
        'plan',
        '--conversation',
        SAMPLE_UUID.toLowerCase(),
      ],
      resumeThreadId: SAMPLE_UUID.toLowerCase(),
    });
  });

  test('accepts every valid --effort value and all three resume flag spellings with lowercased UUID', () => {
    for (const effort of ['none', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(remoteOk(['--effort', effort]).args).toEqual(['--effort', effort]);
    }
    for (const flag of ['--conversation', '--resume', '-r']) {
      expect(remoteOk([flag, SAMPLE_UUID])).toEqual({
        ok: true,
        args: [flag, SAMPLE_UUID.toLowerCase()],
        resumeThreadId: SAMPLE_UUID.toLowerCase(),
      });
    }
  });

  test('restricts --mode strictly to plan ONLY (never accept-edits or auto)', () => {
    expect(remoteOk(['--mode', 'plan']).args).toEqual(['--mode', 'plan']);
    for (const bad of [
      ['--mode', 'accept-edits'],
      ['--mode', 'auto'],
      ['--mode', 'PLAN'],
      ['--mode', ''],
      ['--mode'],
      ['--mode=plan'],
      ['--mode=accept-edits'],
      ['--mode=auto'],
    ]) {
      expect(remoteRefused(bad), JSON.stringify(bad)).toContain('--mode');
    }
  });

  test('refuses --agent, dangerous/host flags, continue, print, remote-control, positionals, =value, and unknowns', () => {
    for (const bad of [
      ['--agent', 'research'],
      ['--agent'],
      ['--dangerously-skip-permissions'],
      ['--settings', '{}'],
      ['--add-dir', '/tmp'],
      ['-c'],
      ['--continue'],
      ['-p', 'hi'],
      ['--print', 'hi'],
      ['--prompt', 'hi'],
      ['--remote-control'],
      ['--remote-agent'],
      ['--model=gemini-2.5-pro'],
      ['--effort=high'],
      [`--conversation=${SAMPLE_UUID}`],
      [`-r${SAMPLE_UUID}`],
      ['--sandbox'],
      ['-i', 'hello'],
      ['--prompt-interactive', 'hello'],
      ['--project', '/tmp'],
      ['--log-file', '/tmp/a.log'],
      ['--', '--model', 'x'],
      ['acp'],
      ['positional prompt'],
      ['--unknown'],
    ]) {
      expect(remoteRefused(bad), JSON.stringify(bad)).toContain('not allowed');
    }
  });

  test('refuses duplicate slots, malformed model/effort/UUID values, bounds, and non-array inputs', () => {
    expect(remoteRefused(['--model', 'a', '--model', 'b'])).toContain('twice');
    expect(remoteRefused(['--effort', 'low', '--effort', 'high'])).toContain('twice');
    expect(remoteRefused(['--mode', 'plan', '--mode', 'plan'])).toContain('twice');
    expect(remoteRefused(['--conversation', SAMPLE_UUID, '-r', SECOND_UUID])).toContain('twice');

    expect(remoteRefused(['--model', '-bad'])).toContain('--model');
    expect(remoteRefused(['--model', 'a'.repeat(65)])).toContain('--model');
    expect(remoteRefused(['--model'])).toContain('--model');
    expect(remoteRefused(['--effort', 'ultra'])).toContain('--effort');
    expect(remoteRefused(['--conversation', 'not-a-uuid'])).toContain('UUID');
    expect(remoteRefused(['-r', `${SAMPLE_UUID}x`])).toContain('UUID');

    expect(remoteRefused(new Array(17).fill('--mode'))).toContain('at most 16');
    expect(remoteRefused(['--model', 'a'.repeat(257)])).toContain('at most 256');
    expect(remoteRefused(['--model', 'a\0b'])).toContain('NUL');

    for (const nonArray of [undefined, null, 'x', 7, {}, { length: 1, 0: '--mode' }, [1]]) {
      expect(() => validateAgyRemoteArgs(nonArray)).not.toThrow();
      expect(typeof remoteRefused(nonArray)).toBe('string');
    }
  });
});
