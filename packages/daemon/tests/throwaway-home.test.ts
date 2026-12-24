/**
 * No test can reach the real `~/.remi` (#1998). `tests/throwaway-home.ts` is
 * the only thing that keeps them away from it, so these tests fail when a
 * `bunfig.toml` stops loading it first, when a package gets tests but no
 * `bunfig.toml`, when it no longer changes the home that code sees, and when
 * another test file looks up the real home.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNotAccountHome, readAccountHome } from './helpers/test-process.ts';

const ROOT = path.resolve(import.meta.dir, '../../..');
const PRELOAD = path.join(import.meta.dir, 'throwaway-home.ts');
const PROBE = path.join(import.meta.dir, 'fixtures/throwaway-home-probe.ts');

/** The folders where `bun test` is started: the root and each package with tests. */
const FOLDERS = [
  '.',
  ...fs
    .readdirSync(path.join(ROOT, 'packages'))
    .map((name) => `packages/${name}`)
    .filter((dir) => {
      if (!fs.existsSync(path.join(ROOT, dir, 'package.json'))) return false;
      const tests = new Bun.Glob('{src,tests}/**/*.{test,spec}.{ts,tsx}');
      return !tests.scanSync({ cwd: path.join(ROOT, dir) }).next().done;
    }),
];

test('this test process has a throwaway home', () => {
  expect(path.basename(os.homedir())).toStartWith(`remi-home-${process.pid}-`);
  expect(() => assertNotAccountHome(os.homedir(), readAccountHome())).not.toThrow();
});

test('every package with tests is covered', () => {
  expect(FOLDERS).toEqual(
    expect.arrayContaining([
      '.',
      'packages/daemon',
      'packages/shared',
      'packages/signaling',
      'packages/web',
    ]),
  );
});

test('only the known files look up the real home', () => {
  // `readAccountHome`, `userInfo` and `~name` see past the throwaway home. A new use needs a
  // reason, and must keep Remi's state away from it (`REMI_HOME`).
  const files = [
    'packages/*/tests/**/*.{ts,tsx}',
    'packages/*/src/**/*.test.{ts,tsx}',
    'tests/**/*.ts',
  ];
  const all = files.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]);
  const found = all.filter((file) => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return /readAccountHome|userInfo\([^)]*\)\s*\.homedir|getpwuid|\bdscl\b|\bgetent\b/.test(
      source,
    );
  });
  expect(found.sort()).toEqual([
    // Looks for the account's folder name in committed fixtures; opens nothing there.
    'packages/daemon/tests/helpers/fixture-scan.ts',
    'packages/daemon/tests/helpers/test-process.ts',
    'packages/daemon/tests/throwaway-home.test.ts',
    'packages/daemon/tests/throwaway-home.ts',
    // Opt-in: starts the installed agents with their sign-in, and sets REMI_HOME.
    'packages/web/tests/browser/unified-composer-live.test.ts',
  ]);
});

describe.each(FOLDERS)('bun test started in %s', (folder) => {
  const cwd = path.join(ROOT, folder);

  test('loads throwaway-home.ts before any other preload', () => {
    const config = Bun.TOML.parse(fs.readFileSync(path.join(cwd, 'bunfig.toml'), 'utf8')) as {
      test: { preload: string[] };
    };
    expect(path.resolve(cwd, config.test.preload[0] as string)).toBe(PRELOAD);
  });

  test('hides the home it was started with, and removes its own', async () => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-probe-')));
    try {
      const realHome = path.join(scratch, 'real-home');
      const report = path.join(scratch, 'report.json');
      fs.mkdirSync(realHome);
      const proc = Bun.spawn(
        // The name pattern has a space: the command line must survive exactly.
        [process.execPath, 'test', '-t', 'report the', `./${path.relative(cwd, PROBE)}`],
        {
          cwd,
          env: {
            ...process.env,
            HOME: realHome,
            CLAUDE_CONFIG_DIR: path.join(realHome, '.claude'),
            CODEX_HOME: path.join(realHome, '.codex'),
            PROBE_REPORT: report,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect({ code, output: out + err }).toMatchObject({ code: 0 });

      const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
      const home: string = seen.homedir;
      expect(home).toBe(path.join(fs.realpathSync(os.tmpdir()), path.basename(home)));
      expect(path.basename(home)).toStartWith(`remi-home-${proc.pid}-`);
      expect(seen).toEqual({
        env: home,
        homedir: home,
        remiHome: path.join(home, '.remi'),
        bunSpawn: home,
        nodeSpawn: home,
        claude: null,
        codex: null,
        exists: true,
        pid: proc.pid,
      });
      expect(fs.readdirSync(realHome)).toEqual([]);
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('the check against the real home', () => {
  test('refuses the account home, also through a link, and an unknown one', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-account-'));
    try {
      const account = path.join(scratch, 'account');
      const link = path.join(scratch, 'link');
      fs.mkdirSync(account);
      fs.symlinkSync(account, link);
      expect(() => assertNotAccountHome(account, account)).toThrow(/real home folder/);
      expect(() => assertNotAccountHome(link, account)).toThrow(/real home folder/);
      expect(() => assertNotAccountHome(account, link)).toThrow(/real home folder/);
      expect(() => assertNotAccountHome(account, '')).toThrow(/Cannot tell/);
      expect(() => assertNotAccountHome(path.join(scratch, 'other'), account)).not.toThrow();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('reads the account home from the account database, not from HOME', () => {
    const accountHome = readAccountHome();
    expect(path.isAbsolute(accountHome)).toBe(true);
    expect(accountHome).not.toBe(os.homedir());
  });
});
