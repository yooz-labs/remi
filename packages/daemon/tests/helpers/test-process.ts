/** What `tests/throwaway-home.ts` needs to know about the test process (#1998). */
import { CString, type Pointer, dlopen, read } from 'bun:ffi';
import { spawnSync } from 'node:child_process';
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
 * there. The shell looks `~name` up in the account database.
 */
export function readAccountHome(): string {
  const result = spawnSync('/bin/sh', ['-c', 'name=$(id -un) && eval "printf %s ~$name"'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' },
  });
  return result.status === 0 ? result.stdout : '';
}

/** Throws if `home` is the account's home, or if that home is not known. */
export function assertNotAccountHome(home: string, accountHome: string): void {
  if (!path.isAbsolute(accountHome)) {
    throw new Error(
      `Cannot tell the account's home folder ("${accountHome}"), so tests do not run (#1998).`,
    );
  }
  const real = (dir: string) => (fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir));
  if (real(home) === real(accountHome)) {
    throw new Error(`Tests must not run in the real home folder ${accountHome} (#1998).`);
  }
}
