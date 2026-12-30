import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAgyBridgeRuntime } from '../../src/harness/agy/agy-hook-bridge.ts';
import { resolveStableExecutablePath } from '../../src/session/stable-executable-path.ts';

let prefix: string;
let executable: string;
let bin: string;
let opt: string;

beforeEach(() => {
  prefix = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'remi-cellar-')));
  executable = join(prefix, 'Cellar', 'remi', '0.9.12', 'bin', 'remi');
  bin = join(prefix, 'bin', 'remi');
  opt = join(prefix, 'opt', 'remi', 'bin', 'remi');
  fs.mkdirSync(dirname(executable), { recursive: true });
  fs.writeFileSync(executable, '');
});

afterEach(() => fs.rmSync(prefix, { recursive: true, force: true }));

function linkBin(target: string): void {
  fs.mkdirSync(dirname(bin));
  fs.symlinkSync(target, bin);
}

function linkOpt(): void {
  fs.mkdirSync(join(prefix, 'opt'));
  fs.symlinkSync(join(prefix, 'Cellar', 'remi', '0.9.12'), join(prefix, 'opt', 'remi'), 'dir');
}

test('prefers the matching Homebrew bin link over the opt link', () => {
  linkBin(executable);
  linkOpt();
  expect(resolveStableExecutablePath(executable)).toBe(bin);
});

test('uses the opt link when there is no bin link', () => {
  linkOpt();
  expect(resolveStableExecutablePath(executable)).toBe(opt);
});

test('skips a bin link that resolves to a different executable', () => {
  const other = join(prefix, 'other-remi');
  fs.writeFileSync(other, '');
  linkBin(other);
  expect(resolveStableExecutablePath(executable)).toBe(executable);
  linkOpt();
  expect(resolveStableExecutablePath(executable)).toBe(opt);
});

test('keeps the original path when the keg and its links are gone', () => {
  linkBin(executable);
  linkOpt();
  fs.unlinkSync(executable);
  expect(resolveStableExecutablePath(executable)).toBe(executable);
});

test.each(['/usr/local/bin/bun', '/tmp/dist/remi'])('keeps non-Cellar path %s', (path) => {
  expect(resolveStableExecutablePath(path)).toBe(path);
});

test('Antigravity uses the verified stable path for its compiled bridge runtime', () => {
  linkBin(executable);
  expect(resolveAgyBridgeRuntime(executable, true)).toEqual({
    envPrefix: 'BUN_BE_BUN=1',
    executable: bin,
  });
});
