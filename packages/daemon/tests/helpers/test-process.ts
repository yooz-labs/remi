/** The account's home and the throwaway home of a test process (#1998); see `tests/throwaway-home.ts`. */
import { CString, type Pointer, dlopen, read } from 'bun:ffi';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The exact command line of this process, one entry per argument. Under
 * `bun test`, `process.argv` holds only the current test file: the flags and
 * the other files are missing (and `ps` does not keep argument boundaries).
 */
export function commandLine(): string[] {
  if (process.platform === 'linux') {
    return fs.readFileSync('/proc/self/cmdline', 'utf8').split('\0').slice(0, -1);
  }
  if (process.platform !== 'darwin') {
    throw new Error(`Cannot read the command line on ${process.platform}.`);
  }
  const { symbols, close } = dlopen('libSystem.B.dylib', {
    _NSGetArgc: { args: [], returns: 'ptr' },
    _NSGetArgv: { args: [], returns: 'ptr' },
  });
  try {
    const count = read.i32(symbols._NSGetArgc() as Pointer, 0);
    const list = read.ptr(symbols._NSGetArgv() as Pointer, 0) as Pointer;
    return Array.from({ length: count }, (_, index) =>
      String(new CString(read.ptr(list, index * 8) as Pointer)),
    );
  } finally {
    close();
  }
}

/**
 * The home folder in the account database, whatever `HOME` says. Not
 * `os.userInfo().homedir`: Bun 1.4.2, the version CI uses, returns `HOME`
 * there. The shell looks `~name` up in the account database. Throws when the
 * answer is not a folder path.
 */
export function readAccountHome(): string {
  const result = spawnSync('/bin/sh', ['-c', 'name=$(id -un) && eval "printf %s ~$name"'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' },
  });
  const home = result.status === 0 ? result.stdout : '';
  if (!path.isAbsolute(home)) {
    throw new Error(
      `Cannot tell the account's home folder (got "${home}"), so no test runs (#1998).`,
    );
  }
  return home;
}

/** Carries the random value in the home's marker file from the first pass to the second. */
export const HOME_TOKEN_ENV = 'REMI_TEST_HOME_TOKEN';
const MARKER = '.remi-test-home';

const resolved = (folder: string) =>
  fs.existsSync(folder) ? fs.realpathSync.native(folder) : path.resolve(folder);

const STATE = ['.remi', '.claude', '.codex'];

/** The account's home and its agent state: the folders that a test run must never use or remove. */
function realFolders(accountHome: string): string[] {
  return [accountHome, ...STATE.map((name) => path.join(accountHome, name))];
}

/** Whether `folder` is one of the real folders under any name: by device and inode, through links. */
export function isRealFolder(folder: string, accountHome: string): boolean {
  const id = fs.statSync(folder, { throwIfNoEntry: false });
  if (!id) return false;
  return realFolders(accountHome).some((real) => {
    const other = fs.statSync(real, { throwIfNoEntry: false });
    return other !== undefined && other.dev === id.dev && other.ino === id.ino;
  });
}

/** Throws if `folder` is the account's home, or is or lies inside its agent state. */
export function assertOutsideAccountState(folder: string, accountHome: string): void {
  const real = resolved(folder);
  const inState = STATE.some((name) => {
    const state = resolved(path.join(accountHome, name));
    return real === state || real.startsWith(state + path.sep);
  });
  if (inState || isRealFolder(folder, accountHome)) {
    throw new Error(`Tests must not use the real folder ${folder} (#1998).`);
  }
}

function prefix(parent: string): string {
  return path.join(parent, `remi-home-${process.pid}-`);
}

/** Whether the name is one that this process gives to its home below `parent`. */
export function isHomeName(home: string, parent: string): boolean {
  return home.startsWith(prefix(parent)) && /^\w{6}$/.test(home.slice(prefix(parent).length));
}

export function createHome(parent: string): { home: string; token: string } {
  const home = fs.mkdtempSync(prefix(parent));
  const token = randomUUID();
  try {
    markHome(home, token);
  } catch (error) {
    // `rmdir` takes only an empty folder.
    fs.rmSync(path.join(home, MARKER), { force: true });
    fs.rmdirSync(home);
    throw error;
  }
  return { home, token };
}

export function markHome(home: string, token: string): void {
  fs.writeFileSync(path.join(home, MARKER), token, { flag: 'wx', mode: 0o600 });
}

/** Whether `home` is exactly the folder that this run made: name, place, type, owner and marker. */
export function isOwnHome(home: string, parent: string, token: string | undefined): boolean {
  try {
    const stat = fs.lstatSync(home);
    return (
      isHomeName(home, parent) &&
      fs.realpathSync.native(home) === home &&
      stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      fs.lstatSync(path.join(home, MARKER)).isFile() &&
      !!token &&
      fs.readFileSync(path.join(home, MARKER), 'utf8') === token
    );
  } catch {
    return false;
  }
}

/** Removes the home of this run, or leaves the folder and says so when it cannot be sure. */
export function removeHome(home: string, parent: string, token: string, accountHome: string): void {
  if (isOwnHome(home, parent, token) && !isRealFolder(home, accountHome))
    fs.rmSync(home, { recursive: true, force: true });
  else console.error(`Left ${home}: it is not certain that this test run made it (#1998).`);
}
