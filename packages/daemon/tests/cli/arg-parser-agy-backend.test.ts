/** `--backend <pty|acp>` for the agy harness (Card A3b): real `parseArgs`, no mocks. */
import { describe, expect, test } from 'bun:test';
import { parseArgs } from '../../src/cli/arg-parser.ts';

const ONLY_AGY = 'Error: --backend is only for remi agy.';
const BAD_VALUE = 'Error: --backend expects "pty" or "acp".';

function expectNoBackendWord(r: ReturnType<typeof parseArgs>): void {
  for (const words of [r.claudeArgs, r.passthroughArgs, r.explicitArgs]) {
    expect(words.some((w) => w.startsWith('--backend') || w === 'acp' || w === 'pty')).toBe(false);
  }
}

describe('--backend for remi agy (A3b)', () => {
  test('is absent unless given', () => {
    const r = parseArgs(['agy']);
    expect(r.error).toBeUndefined();
    expect(r.agyBackend).toBeUndefined();
    expect('agyBackend' in r).toBe(false);
  });

  test('`remi agy --backend acp` selects acp and is not a harness argument', () => {
    const r = parseArgs(['agy', '--backend', 'acp', '--daemon']);
    expect(r.error).toBeUndefined();
    expect(r.subcommand).toBe('agy');
    expect(r.agyBackend).toBe('acp');
    expect(r.daemonMode).toBe(true);
    expectNoBackendWord(r);
  });

  test('`--backend=acp` is accepted', () => {
    const r = parseArgs(['agy', '--backend=acp']);
    expect(r.error).toBeUndefined();
    expect(r.agyBackend).toBe('acp');
    expectNoBackendWord(r);
  });

  test('`remi --agy --backend pty` selects pty', () => {
    const r = parseArgs(['--agy', '--backend', 'pty']);
    expect(r.error).toBeUndefined();
    expect(r.harness).toBe('agy');
    expect(r.agyBackend).toBe('pty');
    expectNoBackendWord(r);
  });

  test('`--harness agy --backend acp -- --model x` keeps --model x as harness arguments only', () => {
    const r = parseArgs(['--harness', 'agy', '--backend', 'acp', '--', '--model', 'x']);
    expect(r.error).toBeUndefined();
    expect(r.harness).toBe('agy');
    expect(r.agyBackend).toBe('acp');
    expect(r.claudeArgs).toEqual(['--model', 'x']);
    expect(r.explicitArgs).toEqual(['--model', 'x']);
    expect(r.passthroughArgs).toEqual(['--', '--model', 'x']);
  });

  test('after `--`, `--backend acp` is a harness argument, not the remi option', () => {
    const r = parseArgs(['agy', '--', '--backend', 'acp']);
    expect(r.error).toBeUndefined();
    expect(r.agyBackend).toBeUndefined();
    expect(r.explicitArgs).toEqual(['--backend', 'acp']);
    expect(r.claudeArgs).toEqual(['--backend', 'acp']);
  });

  test('is refused with another harness or with no explicit agy harness', () => {
    for (const args of [
      ['codex', '--backend', 'acp'],
      ['claude', '--backend', 'pty'],
      ['--harness', 'codex', '--backend', 'acp'],
      ['--backend', 'acp', '--harness', 'claude'],
      ['--backend', 'acp'],
      ['new', '--backend', 'acp'],
    ]) {
      expect(parseArgs(args).error, args.join(' ')).toBe(ONLY_AGY);
    }
  });

  test('refuses a missing, empty, or unknown value', () => {
    for (const args of [
      ['agy', '--backend'],
      ['agy', '--backend', 'ACP'],
      ['agy', '--backend', 'tty'],
      ['agy', '--backend='],
      ['agy', '--backend=both'],
      ['agy', '--backend', '--daemon'],
    ]) {
      expect(parseArgs(args).error, args.join(' ')).toBe(BAD_VALUE);
    }
  });

  test('refuses conflicting duplicates and accepts a repeated identical value', () => {
    expect(parseArgs(['agy', '--backend', 'acp', '--backend', 'pty']).error).toBe(
      'Error: --backend given twice with different values.',
    );
    expect(parseArgs(['agy', '--backend=pty', '--backend', 'acp']).error).toBe(
      'Error: --backend given twice with different values.',
    );
    const same = parseArgs(['agy', '--backend', 'acp', '--backend=acp']);
    expect(same.error).toBeUndefined();
    expect(same.agyBackend).toBe('acp');
  });
});
