/**
 * Import this first in a test that uses the home folder. It throws, before the
 * test does anything, unless `tests/throwaway-home.ts` gave this process its
 * home (#1998): `bun test` started in a folder without a `bunfig.toml` loads no
 * preload, and would run the test in the real home.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { HOME_TOKEN_ENV, isOwnHome, isRealFolder, readAccountHome } from './test-process.ts';

const home = os.homedir();
if (
  !isOwnHome(home, path.dirname(home), process.env[HOME_TOKEN_ENV]) ||
  isRealFolder(home, readAccountHome())
) {
  throw new Error(
    'This test needs a throwaway home. Start bun test at the repository root or in a package folder (#1998).',
  );
}
