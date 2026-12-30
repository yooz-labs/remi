import { realpathSync } from 'node:fs';
import { join } from 'node:path';

/** Use a Homebrew path that survives keg replacement when it points to this executable. */
export function resolveStableExecutablePath(execPath: string = process.execPath): string {
  const cellar = /^(.+?)\/Cellar\/([^/]+)\/[^/]+\/bin\/([^/]+)$/.exec(execPath);
  if (!cellar) return execPath;
  const [, prefix, formula, binary] = cellar;
  if (!prefix || !formula || !binary) return execPath;

  for (const candidate of [
    join(prefix, 'bin', binary),
    join(prefix, 'opt', formula, 'bin', binary),
  ]) {
    try {
      if (realpathSync(candidate) === realpathSync(execPath)) return candidate;
    } catch {
      // Missing or dangling paths are not usable.
    }
  }
  return execPath;
}
