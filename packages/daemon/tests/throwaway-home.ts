/**
 * `bunfig.toml`'s `[test].preload` loads this file first, before any test file
 * runs (#1998). It gives the test process a new, empty home folder and no
 * inherited Remi, Claude or Codex state folder (`helpers/no-agent-state.ts`), so the default paths of the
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
 * The threat is an accident by a person or an agent that runs tests, not an
 * attacker on the same computer.
 *
 * The home is removed after the last test. A run that is killed, or stopped by
 * `--bail`, leaves its folder in the temporary directory.
 */
import { afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NO_AGENT_STATE } from './helpers/no-agent-state.ts';
import {
  HOME_TOKEN_ENV,
  assertOutsideAccountState,
  commandLine,
  createHome,
  isHomeName,
  isOwnHome,
  isRealFolder,
  markHome,
  readAccountHome,
  removeHome,
} from './helpers/test-process.ts';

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
if (!isOwnHome(home, temporary, token) || isRealFolder(home, accountHome)) {
  throw new Error(`${home} is not the folder that this test run made (#1998).`);
}
const wrong = Object.entries(NO_AGENT_STATE).filter(
  ([name, value]) => (process.env[name] ?? '') !== value,
);
if (wrong.length > 0) {
  throw new Error(`Tests must not see this ${wrong.map(([name]) => name).join(', ')} (#1998).`);
}
afterAll(() => removeHome(home, temporary, token, accountHome));

function restart(): never {
  const args = commandLine();
  if (args.includes('--test-worker')) {
    throw new Error(
      'bun test --parallel is not supported here: a worker cannot get a throwaway home without losing its connection to the main process (#1998).',
    );
  }
  // A developer may export these (#1155). Tests of the automatic hub start
  // remove REMI_HUB_AUTOSTART in the environment of their own child.
  const env: Record<string, string | undefined> = { ...process.env, ...NO_AGENT_STATE };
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
    removeHome(made.home, temporary, made.token, accountHome);
    throw new Error('Tests cannot restart with a throwaway home (#1998).', { cause });
  }
}
