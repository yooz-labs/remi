/**
 * `bunfig.toml`'s `[test].preload` loads this file first, before any test file
 * runs (#1998). It gives the test process a new, empty home folder and no
 * inherited Remi, Claude or Codex state folder, so the default paths of the
 * code under test do not lead to the state of the person who runs it.
 *
 * WHY IT STARTS THE PROCESS AGAIN: setting `process.env` here is not enough.
 * Bun (checked on 1.4.2 and 1.5.0) uses the environment that the process
 * started with, both for `os.homedir()` and for a `Bun.spawn` that is given no
 * `env`. So the first pass calls `execve` with the same command line and the
 * new environment. The process keeps its process id, output and exit code;
 * only Bun's version line is printed twice.
 *
 * The folder's name holds the process id. The second pass recognizes its own
 * home by it, while a nested `bun test`, which inherits the environment but
 * has another process id, makes a home of its own.
 *
 * Any doubt is an error: a preload that throws fails every test file before its
 * first test. A `bun test` started in a folder without a `bunfig.toml` does not
 * load this file; `helpers/require-throwaway-home.ts` is for that case.
 *
 * The home is removed after the last test. A run that is killed, or stopped by
 * `--bail`, leaves its folder in the temporary directory.
 */
import { afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HOME_TOKEN_ENV,
  assertOutsideAccountState,
  commandLine,
  createHome,
  isHomeName,
  isOwnHome,
  markHome,
  readAccountHome,
  removeHome,
} from './helpers/test-process.ts';

/** State folders that a developer may export (#1155) and that win over HOME. */
const STATE_VARIABLES = ['REMI_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];

const accountHome = readAccountHome();
const temporary = fs.realpathSync.native(os.tmpdir());
assertOutsideAccountState(temporary, accountHome);

if (!isHomeName(os.homedir(), temporary)) {
  if (isHomeName(process.env['HOME'] ?? '', temporary)) {
    throw new Error('Bun does not use the HOME that this process started with (#1998).');
  }
  restart();
}

const home = os.homedir();
const token = process.env[HOME_TOKEN_ENV];
if (!token) throw new Error(`The home of this test run has no ${HOME_TOKEN_ENV} (#1998).`);
// `--isolate` loads this file again for each test file, after the last one
// removed the folder; so does a `--watch` run that starts over. `mkdir` fails
// if anything else took the name.
if (!fs.existsSync(home)) {
  fs.mkdirSync(home, { mode: 0o700 });
  markHome(home, token);
}
if (!isOwnHome(home, temporary, token)) {
  throw new Error(`${home} is not the folder that this test run made (#1998).`);
}
// Bun loads `.env` files in the second pass too, and they could name these again.
const named = STATE_VARIABLES.filter((name) => process.env[name]);
if (named.length > 0 || process.env['REMI_HUB_AUTOSTART'] !== '0') {
  throw new Error(
    `Tests must not see ${named.join(', ') || 'another REMI_HUB_AUTOSTART'} (#1998). A .env file may set it.`,
  );
}
afterAll(() => removeHome(home, temporary, token));

function restart(): never {
  const args = commandLine();
  if (args.includes('--test-worker')) {
    throw new Error(
      'bun test --parallel is not supported here: a worker cannot get a throwaway home without losing its connection to the main process (#1998).',
    );
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of STATE_VARIABLES) Reflect.deleteProperty(env, name);
  // Spawned commands inherit this; tests of the automatic hub start remove it
  // in the environment of their own child.
  env['REMI_HUB_AUTOSTART'] = '0';
  // The opt-in browser tests start the browser that Playwright downloaded; by
  // default it looks for it in the home folder.
  const cache = process.platform === 'darwin' ? 'Library/Caches' : '.cache';
  const browsers = path.join(os.homedir(), cache, 'ms-playwright');
  if (fs.existsSync(browsers)) env['PLAYWRIGHT_BROWSERS_PATH'] ??= browsers;
  // The files are for the program under development, not for its tests.
  if (!args.includes('--no-env-file')) args.splice(1, 0, '--no-env-file');

  const made = createHome(temporary);
  env['HOME'] = made.home;
  env[HOME_TOKEN_ENV] = made.token;
  try {
    // On success this does not return.
    process.execve?.(process.execPath, args, env as Record<string, string>);
    throw new Error('process.execve is missing or returned.');
  } catch (cause) {
    removeHome(made.home, temporary, made.token);
    throw new Error('Tests cannot restart with a throwaway home (#1998).', { cause });
  }
}
