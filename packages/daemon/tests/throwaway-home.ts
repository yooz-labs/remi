/**
 * `bunfig.toml`'s `[test].preload` loads this file first, before any test file
 * runs (#1998). It gives the whole test process a new, empty home folder, so
 * no test can read or write the `~/.remi`, `~/.claude` or `~/.codex` of the
 * person who runs it.
 *
 * WHY IT STARTS THE PROCESS AGAIN: setting `process.env.HOME` here is not
 * enough. Bun (checked on 1.4.2 and 1.5.0) uses the environment that the
 * process started with, both for `os.homedir()` and for a `Bun.spawn` that is
 * given no `env`; a later change to `process.env.HOME` does not reach them. So
 * the first pass calls `execve` with the same command line and the new `HOME`.
 * The process keeps its process id, output and exit code; only Bun's version
 * line is printed twice.
 *
 * The folder's name holds the process id. The second pass recognizes its own
 * home by it, while a nested `bun test`, which inherits `HOME` but has another
 * process id, makes a home of its own.
 *
 * Nothing turns this off, and any doubt is an error: a preload that throws
 * fails every test file before its first test.
 *
 * The home is removed after the last test. A run that is killed, or stopped by
 * `--bail`, leaves its folder in the temporary directory.
 */
import { afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNotAccountHome, commandLine, readAccountHome } from './helpers/test-process.ts';

const prefix = path.join(fs.realpathSync(os.tmpdir()), `remi-home-${process.pid}-`);

if (!os.homedir().startsWith(prefix) && !process.env['HOME']?.startsWith(prefix)) {
  const args = commandLine();
  if (args.includes('--test-worker')) {
    throw new Error(
      'bun test --parallel is not supported here: a worker cannot get a throwaway home without losing its connection to the main process (#1998).',
    );
  }
  const { execve } = process;
  if (!execve) throw new Error('Tests need process.execve to get a throwaway home (#1998).');
  const env: Record<string, string | undefined> = { ...process.env };
  // These name a real Claude or Codex folder whatever HOME is.
  Reflect.deleteProperty(env, 'CLAUDE_CONFIG_DIR');
  Reflect.deleteProperty(env, 'CODEX_HOME');
  // The opt-in browser tests start the browser that Playwright downloaded; by
  // default it looks for it in the home folder.
  const cache = process.platform === 'darwin' ? 'Library/Caches' : '.cache';
  const browsers = path.join(os.homedir(), cache, 'ms-playwright');
  if (fs.existsSync(browsers)) env['PLAYWRIGHT_BROWSERS_PATH'] ??= browsers;
  env['HOME'] = fs.mkdtempSync(prefix);
  execve.call(process, process.execPath, args, env as Record<string, string>);
}

const home = os.homedir();
if (!home.startsWith(prefix)) {
  throw new Error(`Tests must run in a throwaway home (#1998), but os.homedir() is ${home}.`);
}
assertNotAccountHome(home, readAccountHome());

// `--isolate` loads this file again for each test file, after the last one
// removed the folder; so does a `--watch` run that starts over.
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
