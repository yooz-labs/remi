/**
 * Checks on what keeps tests away from the real `~/.remi`, `~/.claude` and
 * `~/.codex` (#1998): the preload `throwaway-home.ts`, and the import
 * `helpers/require-throwaway-home.ts` for a run that loads no preload.
 *
 * They run real `bun test` processes with stand-ins for the real folders. The
 * two source scans at the end find the usual ways past the throwaway home by
 * their text. They do not see, for example, a written-out `~name` or what a
 * spread brings into an environment; the check at run time is the safeguard.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { discoverTests } from '../../../scripts/ci/run-bun-test-batches';
import {
  assertOutsideAccountState,
  createHome,
  isOwnHome,
  isRealFolder,
  readAccountHome,
  removeHome,
} from './helpers/test-process.ts';

const ROOT = fs.realpathSync.native(path.resolve(import.meta.dir, '../../..'));
const TESTS = path.join(ROOT, 'packages/daemon/tests');
const PRELOAD = path.join(TESTS, 'throwaway-home.ts');
const PROBE = path.join(TESTS, 'fixtures/throwaway-home-probe.ts');

let scratch: string;
beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-probe-')));
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** Runs one file with `bun test`; `ran` tells whether the body of the probe ran. */
async function bunTest(cwd: string, file: string, env: Record<string, string>) {
  const report = path.join(scratch, 'report.json');
  // The name pattern has a space: the command line must survive exactly.
  const proc = Bun.spawn([process.execPath, 'test', '-t', 'report the', file], {
    cwd,
    env: { ...process.env, PROBE_REPORT: report, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const ran = fs.existsSync(report);
  const seen = ran ? JSON.parse(fs.readFileSync(report, 'utf8')) : undefined;
  return { code, output: out + err, ran, seen, pid: proc.pid };
}

/** A folder that stands in for the account's home, with a hub's PID file in it. */
function standInHome() {
  const home = path.join(scratch, 'real-home');
  const pidFile = path.join(home, '.remi/daemon.pid');
  for (const name of ['.remi', '.claude', '.codex'])
    fs.mkdirSync(path.join(home, name), { recursive: true });
  fs.writeFileSync(pidFile, '999999');
  // Not the home itself: Bun keeps its own cache there, before any preload.
  const listing = () =>
    (fs.readdirSync(home, { recursive: true }) as string[])
      .filter((name) => /^\.(remi|claude|codex)/.test(name))
      .sort()
      .map((name) => {
        const { mtimeMs, size } = fs.statSync(path.join(home, name));
        return [name, mtimeMs, size];
      });
  return { home, listing };
}

test('this test process has a throwaway home', () => {
  expect(path.basename(os.homedir())).toStartWith(`remi-home-${process.pid}-`);
  expect(readAccountHome()).not.toBe(os.homedir());
});

/** Where `bun test` starts: the root, and each package in which the hosted runner finds tests. */
const FOLDERS = [
  ...new Set([
    '.',
    ...discoverTests(ROOT).map((file) => /^packages\/[^/]+/.exec(file)?.[0] ?? '.'),
  ]),
];

describe.each(FOLDERS)('bun test started in %s', (folder) => {
  const cwd = path.join(ROOT, folder);

  test('loads throwaway-home.ts before any other preload', () => {
    const config = Bun.TOML.parse(fs.readFileSync(path.join(cwd, 'bunfig.toml'), 'utf8')) as {
      test: { preload: string[] };
    };
    expect(path.resolve(cwd, config.test.preload[0] as string)).toBe(PRELOAD);
  });

  test('hides the folders that it was started with, and removes its own home', async () => {
    const real = standInHome();
    const before = real.listing();
    const checkout = path.join(scratch, 'checkout');
    fs.mkdirSync(checkout);
    fs.writeFileSync(
      path.join(checkout, '.env'),
      `CONTROL=read\nREMI_HOME=${real.home}/.remi\nREMI_HUB_AUTOSTART=1\nCLAUDE_CONFIG_DIR=${real.home}/.claude\nCODEX_HOME=${real.home}/.codex\n`,
    );
    const { code, output, seen, pid } = await bunTest(cwd, PROBE, {
      PROBE_CHECKOUT: checkout,
      HOME: real.home,
      REMI_HOME: path.join(real.home, '.remi'),
      REMI_HUB_AUTOSTART: '1',
      CLAUDE_CONFIG_DIR: path.join(real.home, '.claude'),
      CODEX_HOME: path.join(real.home, '.codex'),
    });
    expect({ code, output }).toMatchObject({ code: 0 });
    const home: string = seen.homedir;
    expect(path.dirname(home)).toBe(fs.realpathSync.native(os.tmpdir()));
    expect(path.basename(home)).toStartWith(`remi-home-${pid}-`);
    const environment = `${home}||0||`;
    expect(seen).toEqual({
      homedir: home,
      exists: true,
      environment,
      bunChild: environment,
      nodeChild: environment,
      bunInCheckout: `${environment}|read`,
      ownEnvironmentInCheckout: `${environment}|read`,
    });
    expect(fs.existsSync(home)).toBe(false);
    expect(real.listing()).toEqual(before);
  }, 60_000);
});

test('a folder without bunfig.toml: a test that uses the home stops before it does anything', async () => {
  const real = standInHome();
  const before = real.listing();
  const cwd = path.join(TESTS, 'cli');
  expect(fs.existsSync(path.join(cwd, 'bunfig.toml'))).toBe(false);
  const { code, output } = await bunTest(cwd, './daemon-manager.test.ts', { HOME: real.home });
  expect(code).not.toBe(0);
  expect(output).toContain('This test needs a throwaway home');
  expect(real.listing()).toEqual(before);
}, 60_000);

describe('the preload stops the run before the body of a test', () => {
  /** A project with a copy of the preload in which `from` is replaced by `to`. */
  function project(from: string, to: string): string {
    const helper = path.join(scratch, 'helpers/test-process.ts');
    const preload = path.join(scratch, 'throwaway-home.ts');
    fs.mkdirSync(path.dirname(helper));
    fs.copyFileSync(
      path.join(TESTS, 'helpers/no-agent-state.ts'),
      path.join(scratch, 'helpers/no-agent-state.ts'),
    );
    const sources = [helper, preload].map((file) => {
      const source = fs.readFileSync(path.join(TESTS, path.relative(scratch, file)), 'utf8');
      fs.writeFileSync(file, source.replace(from, to));
      return source;
    });
    expect(sources.join('').split(from)).toHaveLength(2);
    fs.writeFileSync(
      path.join(scratch, 'bunfig.toml'),
      '[test]\npreload = ["./throwaway-home.ts"]\n',
    );
    return scratch;
  }
  /** The same with a shell that gives this answer to the question for the account's home. */
  function withShell(script: string): string {
    const shell = path.join(scratch, 'shell');
    fs.writeFileSync(shell, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return project("'/bin/sh'", JSON.stringify(shell));
  }
  const homes = (folder: string) =>
    fs.readdirSync(folder).filter((name) => name.startsWith('remi-home-'));

  test('control: an unchanged answer lets it run', async () => {
    const result = await bunTest(withShell(`printf %s "${scratch}/account"`), PROBE, {});
    expect(result).toMatchObject({ code: 0, ran: true });
  }, 60_000);

  test.each([
    ['the shell fails', 'exit 3'],
    ['the account has no entry', "printf %s '~nobody-here'"],
  ])(
    '%s',
    async (_what, script) => {
      const temporary = path.join(scratch, 'tmp');
      fs.mkdirSync(temporary);
      const result = await bunTest(withShell(script), PROBE, { TMPDIR: temporary });
      expect(result.ran).toBe(false);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("Cannot tell the account's home folder");
      expect(homes(temporary)).toEqual([]);
    },
    60_000,
  );

  test.each(['.', '.remi', '.claude/deeper', '.codex'])(
    'the temporary folder is %s in the real home',
    async (place) => {
      const real = standInHome();
      const temporary = path.join(real.home, place);
      fs.mkdirSync(temporary, { recursive: true });
      const before = real.listing();
      const cwd = withShell(`printf %s "${real.home}"`);
      const result = await bunTest(cwd, PROBE, { HOME: real.home, TMPDIR: temporary });
      expect(result.ran).toBe(false);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('Tests must not use the real folder');
      expect(homes(temporary)).toEqual([]);
      expect(real.listing()).toEqual(before);
    },
    60_000,
  );

  test('a restart that fails, and removes the new home', async () => {
    const temporary = path.join(scratch, 'tmp');
    fs.mkdirSync(temporary);
    const cwd = project('(process.execPath, args', "('/nonexistent/bun', args");
    const result = await bunTest(cwd, PROBE, { TMPDIR: temporary });
    expect(result.ran).toBe(false);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('Tests cannot restart with a throwaway home');
    expect(homes(temporary)).toEqual([]);
  }, 60_000);

  test('.env files do not bring a state folder back', async () => {
    const cwd = withShell(`printf %s "${scratch}/account"`);
    fs.writeFileSync(path.join(cwd, '.env.test'), 'CLAUDE_CONFIG_DIR=/x\nREMI_HOME=/x\n');
    const result = await bunTest(cwd, PROBE, {});
    expect(result).toMatchObject({ code: 0, ran: true });
    expect(result.seen.bunChild).toBe(`${result.seen.homedir}||0||`);
  }, 60_000);
});

describe('removal of the home', () => {
  test('removes the folder that this run made', () => {
    const { home, token } = createHome(scratch);
    fs.writeFileSync(path.join(home, 'file'), '');
    removeHome(home, scratch, token, path.join(scratch, 'account'));
    expect(fs.existsSync(home)).toBe(false);
  });

  test.each(['.', '.remi', '.claude', '.codex'])(
    'leaves the folder that is %s of the account under another name',
    (name) => {
      const { home, token } = createHome(scratch);
      const account = path.join(scratch, 'account');
      if (name === '.') fs.symlinkSync(home, account);
      else {
        fs.mkdirSync(account);
        fs.symlinkSync(home, path.join(account, name));
      }
      expect(isOwnHome(home, scratch, token)).toBe(true);
      expect(isRealFolder(home, account)).toBe(true);
      removeHome(home, scratch, token, account);
      expect(fs.existsSync(home)).toBe(true);
    },
  );

  // Root may write anywhere, so the marker cannot fail for it.
  test.if(process.getuid?.() !== 0)('a marker that cannot be written leaves no folder', () => {
    const mask = process.umask(0o200);
    try {
      expect(() => createHome(scratch)).toThrow();
    } finally {
      process.umask(mask);
    }
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  test.each<
    [string, (home: string) => { home?: string; parent?: string; token?: string } | undefined]
  >([
    ['another token', () => ({ token: 'other' })],
    ['an empty token', () => ({ token: '' })],
    [
      'no marker',
      (home) => {
        fs.rmSync(path.join(home, '.remi-test-home'));
        return undefined;
      },
    ],
    ['another temporary folder', () => ({ parent: path.dirname(scratch) })],
    [
      'another process',
      (home) => {
        const other = path.join(scratch, 'remi-home-1-abcdef');
        fs.renameSync(home, other);
        return { home: other };
      },
    ],
    [
      'a link in place of the folder',
      (home) => {
        fs.renameSync(home, path.join(scratch, 'moved'));
        fs.symlinkSync(path.join(scratch, 'moved'), home);
        return undefined;
      },
    ],
    [
      'a link on the way to it',
      (home) => {
        const link = path.join(scratch, 'link');
        fs.symlinkSync(scratch, link);
        return { home: path.join(link, path.basename(home)), parent: link };
      },
    ],
    [
      'a folder below it',
      (home) => {
        const below = path.join(home, '.remi');
        fs.mkdirSync(below);
        return { home: below };
      },
    ],
  ])('leaves the folder: %s', (_what, change) => {
    const { home, token } = createHome(scratch);
    const target = { home, parent: scratch, token, ...change(home) };
    expect(isOwnHome(target.home, target.parent, target.token)).toBe(false);
    removeHome(target.home, target.parent, target.token, path.join(scratch, 'account'));
    expect(fs.existsSync(target.home)).toBe(true);
  });

  test('the account folders are refused by their real path', () => {
    const { home } = standInHome();
    const link = path.join(scratch, 'link');
    fs.symlinkSync(path.join(home, '.claude'), link);
    for (const folder of [home, path.join(home, '.remi'), link])
      expect(() => assertOutsideAccountState(folder, home)).toThrow(/real folder/);
    for (const folder of [scratch, path.join(home, 'tmp'), path.join(home, '.remi-other')])
      expect(() => assertOutsideAccountState(folder, home)).not.toThrow();
  });
});

describe('source scans', () => {
  const sources = ['packages/*/tests/**', 'packages/*/src/**', 'tests/**']
    .flatMap((where) => [
      ...new Bun.Glob(`${where}/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}`).scanSync({ cwd: ROOT }),
    ])
    .concat(discoverTests(ROOT))
    .filter((file, index, all) => all.indexOf(file) === index)
    .filter((file) => !file.includes('node_modules/'))
    .filter((file) => /(^|\/)tests\//.test(file) || /[._](test|spec)\.\w+$/.test(file))
    .sort()
    .map((file) => ({ file, text: fs.readFileSync(path.join(ROOT, file), 'utf8') }));

  test('only the known files name a lookup of the account', () => {
    const lookup =
      /readAccountHome|userInfo\([^)]*\)\s*\.homedir|getpw|\bdscl\b|\bgetent\b|~\$(\(|\{?(name|user|USER|LOGNAME)\b)/;
    expect(sources.filter(({ text }) => lookup.test(text)).map(({ file }) => file)).toEqual([
      // Looks for the account's folder name in committed fixtures; opens nothing there.
      'packages/daemon/tests/helpers/fixture-scan.ts',
      'packages/daemon/tests/helpers/require-throwaway-home.ts',
      'packages/daemon/tests/helpers/test-process.ts',
      'packages/daemon/tests/throwaway-home.test.ts',
      'packages/daemon/tests/throwaway-home.ts',
      // Opt-in: its own text says what it reaches.
      'packages/web/tests/browser/unified-composer-live.test.ts',
    ]);
  });

  test('a child process with its own environment gets a HOME', () => {
    const found = sources.flatMap(({ file, text }) => environmentsWithoutHome(file, text));
    // The question for the account's home must not depend on HOME.
    expect(found.map((place) => place.replace(/:\d+$/, ''))).toEqual([
      'packages/daemon/tests/helpers/test-process.ts',
    ]);
  }, 60_000);

  test('a path to the state of the default home comes with the check for a throwaway one', () => {
    const inHome = /homedir\(\)[^\n]*(['"`]|\}\/)\.(remi|claude|codex)\b/;
    const unchecked = sources.filter(
      ({ text }) => inHome.test(text) && !/(require-throwaway-home|child-env)\.ts'/.test(text),
    );
    expect(unchecked.map(({ file }) => file)).toEqual([]);
  });

  test.each([
    ['spawnSync("x", [], { env: {} })', 1],
    ['Bun.spawn(["x"], { env: { PATH: "/bin" } })', 1],
    ['const env = { A: "1" }; spawn("x", [], { env })', 1],
    ['const mine = { A: "1" }; execFileSync("x", { env: mine })', 1],
    ['new Session({ env: { PATH: "/bin" } })', 1],
    ['spawnSync("x", [], { env: { HOME: home } })', 0],
    ['spawnSync("x", [], { env: { ...process.env, A: "1" } })', 0],
    ['spawnSync("x", [], { env: childEnv({ PATH: "/bin" }) })', 0],
    ['spawnSync("x", [], { env: { ...NO_AGENT_STATE } })', 1],
    ['spawnSync("x", [])', 0],
    ['resolve({ env: { CODEX_HOME: "/x" } })', 0],
  ])('the scan reads %s', (text, count) => {
    expect(environmentsWithoutHome('x.ts', text)).toHaveLength(count);
  });
});

/**
 * The object literals, without `HOME` and without a spread, that are the `env`
 * option of a call: written there, or in a variable of the same file. Outside
 * a spawn or exec call, only one with a `PATH` counts as an environment. It
 * does not follow a function's result, a parameter or another file.
 */
function environmentsWithoutHome(file: string, text: string): string[] {
  if (!/\benv\b/.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const literals = new Map<string, ts.ObjectLiteralExpression[]>();
  const options: Array<{ value: ts.Expression; spawns: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isObjectLiteralExpression(node.initializer)) {
        const known = literals.get(node.name.text) ?? [];
        literals.set(node.name.text, [...known, node.initializer]);
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const spawns = /(spawn|exec|execFile|fork)(Sync)?$/.test(node.expression.getText());
      for (const argument of node.arguments ?? []) {
        if (!ts.isObjectLiteralExpression(argument)) continue;
        for (const property of argument.properties) {
          if (property.name?.getText() !== 'env') continue;
          if (ts.isPropertyAssignment(property))
            options.push({ value: property.initializer, spawns });
          if (ts.isShorthandPropertyAssignment(property))
            options.push({ value: property.name, spawns });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const found = options.flatMap(({ value, spawns }) => {
    const candidates = ts.isIdentifier(value) ? (literals.get(value.text) ?? []) : [value];
    return candidates.filter((literal): literal is ts.ObjectLiteralExpression => {
      if (!ts.isObjectLiteralExpression(literal)) return false;
      const names = literal.properties.map((property) => property.name?.getText());
      const complete = !literal.properties.some(
        (property) =>
          ts.isSpreadAssignment(property) && property.expression.getText() !== 'NO_AGENT_STATE',
      );
      return complete && !names.includes('HOME') && (spawns || names.includes('PATH'));
    });
  });
  return [...new Set(found)].map(
    (literal) => `${file}:${source.getLineAndCharacterOfPosition(literal.getStart()).line + 1}`,
  );
}
