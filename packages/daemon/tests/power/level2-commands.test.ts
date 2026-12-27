import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import {
  BOOT_DAEMON_LABEL,
  BOOT_DAEMON_PLIST,
  DEFAULT_SUDOERS_USER_MAX_LENGTH,
  DISABLESLEEP_OFF,
  DISABLESLEEP_ON,
  IOREG_PATH,
  LAUNCHCTL_PATH,
  PLUTIL_PATH,
  PMSET_PATH,
  SETUP_EXPOSURE_TEXT,
  SETUP_REMOVAL_HEADING,
  SETUP_STAGING_TEMPLATE,
  SH_PATH,
  SUDOERS_FILE,
  SUDO_PATH,
  WATCHDOG_LABEL,
  bootDaemonPlist,
  isSafeShortName,
  removalText,
  setupText,
  sudoArgv,
  sudoListArgv,
  sudoersLine,
  watchdogAgentPlistPath,
  watchdogLogPath,
  watchdogPlist,
  watchdogScriptPath,
} from '../../src/power/level2-commands.ts';
import { buildWatchdogScript, defaultRevertArgv } from '../../src/power/watchdog-script.ts';
import { childEnv } from '../helpers/child-env.ts';

const SRC = join(import.meta.dir, '..', '..', 'src');

/** Every TypeScript or JavaScript file under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) ? [full] : [];
  });
}

function usesRealSwitch(node: ts.NewExpression): boolean {
  const callee = ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name
    : node.expression;
  if (!ts.isIdentifier(callee) || callee.text !== 'SudoPmsetSwitch') return false;
  let boundary = node.arguments?.[1];
  while (boundary && ts.isParenthesizedExpression(boundary)) boundary = boundary.expression;
  return (
    boundary === undefined ||
    boundary.kind === ts.SyntaxKind.NullKeyword ||
    ts.isVoidExpression(boundary) ||
    (ts.isIdentifier(boundary) && boundary.text === 'undefined')
  );
}

/**
 * The text of every string and template literal in a TypeScript source, read
 * from real syntax with the TypeScript compiler, so a comment never counts.
 */
function stringLiterals(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The single-quoted words of one generated `sh` line. */
function quotedWords(line: string): string[] {
  return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('one constant for each root-boundary command', () => {
  test('the sudoers line allows exactly the enable and the revert built from the constants', () => {
    const line = sudoersLine('owner');
    const prefix = 'owner ALL=(root) NOPASSWD: ';
    expect(line.startsWith(prefix)).toBe(true);
    const commands = line.slice(prefix.length).split(', ');
    expect(commands).toEqual([
      [PMSET_PATH, ...DISABLESLEEP_ON].join(' '),
      [PMSET_PATH, ...DISABLESLEEP_OFF].join(' '),
    ]);
    // ADR 0050 line 49, the exact line the owner installs.
    expect(line).toBe(
      'owner ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0',
    );
  });

  test('the constants are frozen and the argument builders put pmset after sudo -n', () => {
    expect(Object.isFrozen(DISABLESLEEP_ON)).toBe(true);
    expect(Object.isFrozen(DISABLESLEEP_OFF)).toBe(true);
    expect(SUDO_PATH).toBe('/usr/bin/sudo');
    expect(PMSET_PATH).toBe('/usr/bin/pmset');
    expect(sudoArgv(DISABLESLEEP_OFF)).toEqual(['-n', '/usr/bin/pmset', '-a', 'disablesleep', '0']);
    expect(sudoArgv(DISABLESLEEP_ON)).toEqual(['-n', '/usr/bin/pmset', '-a', 'disablesleep', '1']);
    expect(sudoListArgv(DISABLESLEEP_ON)).toEqual([
      '-n',
      '-l',
      '/usr/bin/pmset',
      '-a',
      'disablesleep',
      '1',
    ]);
  });

  test("the boot daemon's program arguments are exactly pmset with the revert", () => {
    const plist = bootDaemonPlist();
    const programArguments = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
      plist,
    )?.[1];
    expect(programArguments).toBeDefined();
    const strings = [...(programArguments ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map(
      (match) => match[1],
    );
    expect(strings).toEqual([PMSET_PATH, ...DISABLESLEEP_OFF]);
    expect(plist).toContain(`<key>Label</key>\n\t<string>${BOOT_DAEMON_LABEL}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key>\n\t<true/>');
    expect(plist).not.toContain('KeepAlive');
  });

  test("the production watchdog script's revert line runs exactly sudo -n pmset clearing the flag", () => {
    const script = buildWatchdogScript({ remiHome: '/private/tmp/remi-scan/home' });
    const lines = script.split('\n');
    const withSudo = lines.filter((line) => line.includes(SUDO_PATH));
    expect(withSudo).toHaveLength(1);
    const revertLine = withSudo[0] ?? '';
    // `"$1"` is the runner (run_bounded, or run_without_work when no work directory exists).
    expect(revertLine.trim().startsWith('"$1" ')).toBe(true);
    expect(lines[lines.indexOf(revertLine) - 1]).toBe('revert_action() {');
    expect(quotedWords(revertLine)).toEqual([
      SUDO_PATH,
      '-n',
      PMSET_PATH,
      '-a',
      'disablesleep',
      '0',
    ]);
    expect(quotedWords(revertLine)).toEqual(defaultRevertArgv());
    // The revert action is the only place the script names pmset, apart from the reader.
    expect(lines.filter((line) => line.includes(PMSET_PATH))).toEqual([
      `PMSET='${PMSET_PATH}'`,
      revertLine,
    ]);
  });

  test('only level2-commands.ts has a string literal naming sudo or the disablesleep keyword', () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(100);
    const literalsByFile = files.map((file) => ({
      file: relative(SRC, file),
      literals: stringLiterals(file, readFileSync(file, 'utf8')),
    }));
    for (const literal of ['/usr/bin/sudo', 'disablesleep']) {
      const holders = literalsByFile
        .filter(({ literals }) => literals.some((text) => text.includes(literal)))
        .map(({ file }) => file);
      expect({ literal, holders }).toEqual({ literal, holders: ['power/level2-commands.ts'] });
    }
  });

  test('only the switch and watchdog use the sudo constant, and tests inject the switch boundary', () => {
    const sourceUsers: string[] = [];
    const realSourceSwitches: string[] = [];
    const realTestSwitches: string[] = [];
    const tests = join(SRC, '..', 'tests');
    for (const dir of [SRC, tests]) {
      for (const file of sourceFiles(dir)) {
        const source = ts.createSourceFile(
          file,
          readFileSync(file, 'utf8'),
          ts.ScriptTarget.Latest,
        );
        const visit = (node: ts.Node): void => {
          if (dir === SRC && ts.isIdentifier(node) && node.text === 'SUDO_PATH') {
            sourceUsers.push(relative(SRC, file));
          }
          if (ts.isNewExpression(node) && usesRealSwitch(node)) {
            const uses = dir === SRC ? realSourceSwitches : realTestSwitches;
            uses.push(relative(dir, file));
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    }
    expect([...new Set(sourceUsers)].sort()).toEqual([
      'power/level2-commands.ts',
      'power/level2-switch.ts',
      'power/watchdog-script.ts',
    ]);
    expect(realSourceSwitches).toEqual(['cli/hub-runtime.ts']);
    expect(realTestSwitches).toEqual([]);
  });

  test('keep-awake CLI never names a privilege escalation executable', () => {
    const file = join(SRC, 'cli', 'cmd-keep-awake.ts');
    const literals = stringLiterals(file, readFileSync(file, 'utf8'));
    expect(literals.filter((literal) => /(^|[\s/])sudo(?=\s|$)/.test(literal))).toEqual([]);
  });

  test.each([
    ['SudoPmsetSwitch(settings)', true],
    ['mod.SudoPmsetSwitch(settings, undefined)', true],
    ['mod.SudoPmsetSwitch(settings, null)', true],
    ['mod.SudoPmsetSwitch(settings, (void 0))', true],
    ['mod.SudoPmsetSwitch(settings, boundary)', false],
  ] as const)('the boundary scan handles %s without constructing it', (expression, expected) => {
    const source = ts.createSourceFile('sample.ts', `new ${expression};`, ts.ScriptTarget.Latest);
    const statement = source.statements[0];
    if (
      !statement ||
      !ts.isExpressionStatement(statement) ||
      !ts.isNewExpression(statement.expression)
    ) {
      throw new Error('expected a constructor expression');
    }
    expect(usesRealSwitch(statement.expression)).toBe(expected);
  });
});

describe('the sudoers user name', () => {
  test('unsafe names are refused and sudoersLine throws for each', () => {
    const unsafe = [
      'root ALL',
      'a,b',
      'a b',
      'ALL',
      '',
      'a'.repeat(33),
      'owner\n',
      'own\ner',
      '1owner',
    ];
    for (const user of unsafe) {
      expect({ user, safe: isSafeShortName(user) }).toEqual({ user, safe: false });
      expect(() => sudoersLine(user)).toThrow();
    }
  });

  test('ordinary short names pass', () => {
    for (const user of ['owner', '_test-user', 'a'.repeat(32)]) {
      expect(isSafeShortName(user)).toBe(true);
      expect(sudoersLine(user).startsWith(`${user} ALL=(root) NOPASSWD: `)).toBe(true);
    }
  });

  test('maxLength: 40 accepts a 35-character safe name the default refuses', () => {
    const user = `a${'b'.repeat(34)}`;
    expect(user).toHaveLength(35);
    expect(DEFAULT_SUDOERS_USER_MAX_LENGTH).toBe(32);
    expect(isSafeShortName(user)).toBe(false);
    expect(() => sudoersLine(user)).toThrow();
    expect(isSafeShortName(user, { maxLength: 40 })).toBe(true);
    expect(sudoersLine(user, { maxLength: 40 }).startsWith(`${user} ALL=(root)`)).toBe(true);
    expect(() => setupText({ user, remiHome: '/Users/x/.remi' })).toThrow();
    expect(setupText({ user, remiHome: '/Users/x/.remi', userMaxLength: 40 })).toContain(
      sudoersLine(user, { maxLength: 40 }),
    );
  });

  test('the character class refuses sudoers syntax at every length', () => {
    for (const maxLength of [1, 8, 32, 40, 1000]) {
      for (const user of ['a b', 'a,b', 'root ALL', 'ALL', '', 'a\nb', '1a']) {
        expect({ user, maxLength, safe: isSafeShortName(user, { maxLength }) }).toEqual({
          user,
          maxLength,
          safe: false,
        });
      }
    }
    for (const maxLength of [0, -1, 1.5])
      expect(() => isSafeShortName('a', { maxLength })).toThrow();
  });
});

describe('the watchdog property list', () => {
  test('escapes every string and carries the label, the shell, the interval and the log', () => {
    const remiHome = '/private/tmp/a&b<c"d\'e>f';
    const plist = watchdogPlist({
      scriptPath: watchdogScriptPath(remiHome),
      intervalSeconds: 60,
      logPath: watchdogLogPath(remiHome),
    });
    expect(plist).toContain(`<string>${WATCHDOG_LABEL}</string>`);
    expect(plist).toContain(`<string>${SH_PATH}</string>`);
    expect(plist).toContain(
      '<string>/private/tmp/a&amp;b&lt;c&quot;d&apos;e&gt;f/keep-awake/watchdog.sh</string>',
    );
    expect(plist).toContain('<key>StartInterval</key>\n\t<integer>60</integer>');
    expect(plist).not.toContain('a&b');
    expect(plist).not.toContain('b<c');
  });

  test('refuses a relative path, a control character and a non-positive or fractional interval', () => {
    const base = { scriptPath: '/x/watchdog.sh', intervalSeconds: 60, logPath: '/x/watchdog.log' };
    expect(() => watchdogPlist({ ...base, scriptPath: 'watchdog.sh' })).toThrow();
    expect(() => watchdogPlist({ ...base, logPath: '/x/log\nfile' })).toThrow();
    for (const intervalSeconds of [0, -60, 1.5, Number.NaN]) {
      expect(() => watchdogPlist({ ...base, intervalSeconds })).toThrow();
    }
  });

  test('the agent property list lives under the user LaunchAgents directory', () => {
    expect(watchdogAgentPlistPath('/Users/someone')).toBe(
      `/Users/someone/Library/LaunchAgents/${WATCHDOG_LABEL}.plist`,
    );
  });
});

describe('the watchdog script quoting', () => {
  test('a remi home with &, < or " is embedded inside single quotes', () => {
    const script = buildWatchdogScript({ remiHome: '/private/tmp/a&b<c"d' });
    expect(script).toContain(`LEASE='/private/tmp/a&b<c"d/keep-awake/lease.json'`);
  });

  test('a single quote, a newline, a control character or a relative path is refused', () => {
    for (const remiHome of [
      "/private/tmp/it's",
      '/private/tmp/a\nb',
      '/tmp/a\u0007b',
      'rel/home',
    ]) {
      expect(() => buildWatchdogScript({ remiHome })).toThrow();
    }
  });
});

/** One parsed line of the setup text: a heredoc command carries its body. */
interface SetupCommand {
  line: string;
  heredoc?: string;
}

/**
 * Splits the setup text into prose, commands and here-document bodies. Prose
 * starts with a capital letter followed by a lower-case one, or with a step
 * number; every other non-blank line is a command.
 */
function parseSetup(text: string): SetupCommand[] {
  const lines = text.split('\n');
  const commands: SetupCommand[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (line === '' || /^(?:[A-Z][a-z]|\d+\. )/.test(line)) continue;
    const heredoc = /<<'([A-Z_]+)'$/.exec(line);
    if (!heredoc) {
      commands.push({ line });
      continue;
    }
    const end = lines.indexOf(heredoc[1] ?? '', index + 1);
    expect(end).toBeGreaterThan(index);
    commands.push({ line, heredoc: lines.slice(index + 1, end).join('\n') });
    index = end;
  }
  return commands;
}

describe('the printed setup', () => {
  const user = 'owner';
  const remiHome = '/Users/owner/.remi';
  const text = setupText({ user, remiHome });
  // The install steps, then the removal steps under their heading.
  const [installPart = '', removalPart = ''] = text.split(`\n${SETUP_REMOVAL_HEADING}\n`);
  const commands = parseSetup(installPart);

  test('contains the sudoers line verbatim', () => {
    expect(text).toContain(sudoersLine(user));
    expect(commands.find((command) => command.heredoc === sudoersLine(user))).toBeDefined();
    expect(
      commands.find((command) => command.heredoc === bootDaemonPlist().trimEnd()),
    ).toBeDefined();
  });

  test('stages every root file in the root-made directory and chains each install to its check', () => {
    expect(commands[0]?.line).toBe(`D="$(sudo mktemp -d ${SETUP_STAGING_TEMPLATE})"`);
    const teePattern = /^sudo tee "\$\{D:\?\}\/([^"/]+)" >\/dev\/null <<'[A-Z_]+'$/;
    const checkPattern = /^sudo (?:visudo -cf|\/usr\/bin\/plutil -lint) "\$\{D:\?\}\/([^"/]+)"$/;
    const installPattern =
      /^sudo install -m (?:0440|0644) -o root -g wheel "\$\{D:\?\}\/([^"/]+)" (\S+)$/;
    const bootstrap = `sudo ${LAUNCHCTL_PATH} bootstrap system ${BOOT_DAEMON_PLIST}`;
    const bootLoaded = `sudo ${LAUNCHCTL_PATH} print system/${BOOT_DAEMON_LABEL} >/dev/null`;
    const written = new Set<string>();
    const installed: string[] = [];
    for (const { line } of commands.slice(1)) {
      const segments = line.split(' && ');
      const tee = teePattern.exec(line);
      if (tee) {
        written.add(tee[1] ?? '');
        continue;
      }
      if (segments.some((segment) => installPattern.test(segment) || segment === bootstrap)) {
        // An install runs only when the check of the same staged file in
        // front of it succeeded, and the load only after the install. The
        // rule's chain starts with the check that the boot daemon is loaded,
        // so a failed step 2 can never leave the rule without it.
        const gated = segments[0] === bootLoaded;
        const chain = gated ? segments.slice(1) : segments;
        const check = checkPattern.exec(chain[0] ?? '');
        const install = installPattern.exec(chain[1] ?? '');
        expect({ line, chained: check !== null && install !== null }).toEqual({
          line,
          chained: true,
        });
        expect(install?.[1]).toBe(check?.[1]);
        expect(written.has(check?.[1] ?? '')).toBe(true);
        expect({ target: install?.[2], gated }).toEqual({
          target: install?.[2],
          gated: install?.[2] === SUDOERS_FILE,
        });
        installed.push(install?.[2] ?? '');
        const rest = chain.slice(2);
        expect(rest).toEqual(install?.[2] === BOOT_DAEMON_PLIST ? [bootstrap] : []);
        continue;
      }
      // Every other command writes no root content: it unloads the old boot
      // daemon, removes the staging directory, checks the rule, runs the
      // revert, or prints what is installed and loaded.
      expect([
        `sudo ${LAUNCHCTL_PATH} bootout system/${BOOT_DAEMON_LABEL}`,
        'sudo rm -rf "${D:?}"',
        'sudo -k',
        'sudo -n -l',
        `sudo ${sudoListArgv(DISABLESLEEP_ON).join(' ')}`,
        `sudo ${sudoListArgv(DISABLESLEEP_OFF).join(' ')}`,
        `sudo ${sudoArgv(DISABLESLEEP_OFF).join(' ')}`,
        `sudo cat ${SUDOERS_FILE}`,
        `sudo ${PLUTIL_PATH} -p ${BOOT_DAEMON_PLIST}`,
        `sudo ${LAUNCHCTL_PATH} print system/${BOOT_DAEMON_LABEL}`,
      ]).toContain(line);
    }
    // The boot daemon is installed before the rule that makes level 2 possible.
    expect(installed).toEqual([BOOT_DAEMON_PLIST, SUDOERS_FILE]);
    for (const { line } of commands) {
      // No redirection writes anywhere but /dev/null.
      expect(line.replaceAll('>/dev/null', '')).not.toContain('>');
    }
  });

  test('unloads an old boot daemon before loading, and says a first install reports it missing', () => {
    const lines = commands.map((command) => command.line);
    const bootout = lines.indexOf(`sudo ${LAUNCHCTL_PATH} bootout system/${BOOT_DAEMON_LABEL}`);
    const load = lines.findIndex((line) => line.endsWith(`bootstrap system ${BOOT_DAEMON_PLIST}`));
    expect(bootout).toBeGreaterThan(0);
    expect(load).toBeGreaterThan(bootout);
    expect(text).toContain('reports that the service is not loaded, which is expected');
    expect(text).toContain('If any step fails');
    expect(text).toContain('run the removal steps at the end of this text');
    expect(text).toContain('visudo must print "parsed OK"; if it prints anything else, stop');
    expect(lines).toContain(`sudo ${LAUNCHCTL_PATH} print system/${BOOT_DAEMON_LABEL}`);
    expect(text.split('\n')[0]).toBe(
      'Keep-awake level 2 setup for the user "owner" (remi home "/Users/owner/.remi").',
    );
  });

  test('ends with the removal steps, after step 6', () => {
    const removal = removalText({ remiHome });
    expect(removalPart.trim()).toBe(removal.trim());
    const printLoaded = text.lastIndexOf(
      `\nsudo ${LAUNCHCTL_PATH} print system/${BOOT_DAEMON_LABEL}\n`,
    );
    expect(printLoaded).toBeGreaterThan(text.indexOf('\n6. '));
    expect(text.indexOf(SETUP_REMOVAL_HEADING)).toBeGreaterThan(printLoaded);
    expect(text.indexOf(removal)).toBeGreaterThan(text.indexOf(SETUP_REMOVAL_HEADING));
    for (const line of [
      `REMI_HOME=${remiHome} remi keep-awake stop`,
      `sudo rm -f ${SUDOERS_FILE}`,
      `sudo rm -f ${BOOT_DAEMON_PLIST}`,
    ]) {
      expect(text.indexOf(`\n${line}\n`)).toBeGreaterThan(printLoaded);
    }
    expect(text.trimEnd().endsWith('\nsudo /usr/bin/pmset -a disablesleep 0')).toBe(true);
  });

  test('says plainly what the installed rule exposes', () => {
    expect(text).toContain(SETUP_EXPOSURE_TEXT);
    for (const phrase of [
      'any process running as you, including coding agents started by remi, can keep this Mac awake with the lid closed, without a lease or a battery limit',
      'crash safety, not a barrier',
      'no root access beyond these two pmset commands',
    ]) {
      expect(text).toContain(phrase);
    }
  });

  test('a staged path refuses to expand when the staging directory is empty', () => {
    // A failed mktemp line leaves D empty; the printed path must stop the
    // command instead of naming a file in the root directory. Only printf runs.
    const firstTee = commands.find((command) => command.line.startsWith('sudo tee '));
    const staged = /"\$\{D:\?\}\/[^"/]+"/.exec(firstTee?.line ?? '')?.[0];
    expect(staged).toBe('"${D:?}/boot.plist"');
    const empty = spawnSync('/bin/sh', ['-c', `D=; printf '%s' ${staged}`], {
      encoding: 'utf8',
      env: childEnv(),
    });
    expect(empty.status).not.toBe(0);
    expect(empty.stdout).toBe('');
    const set = spawnSync('/bin/sh', ['-c', `D=/private/tmp/stage; printf '%s' ${staged}`], {
      encoding: 'utf8',
      env: childEnv(),
    });
    expect({ status: set.status, stdout: set.stdout }).toEqual({
      status: 0,
      stdout: '/private/tmp/stage/boot.plist',
    });
  });

  test('checks the rule after sudo -k: the listing, both commands, and the revert with no password', () => {
    const lines = commands.map((command) => command.line);
    const start = lines.indexOf('sudo -k');
    expect(start).toBeGreaterThan(0);
    expect(lines.slice(start, start + 6)).toEqual([
      'sudo -k',
      'sudo -n -l',
      'sudo -n -l /usr/bin/pmset -a disablesleep 1',
      'sudo -n -l /usr/bin/pmset -a disablesleep 0',
      'sudo -k',
      'sudo -n /usr/bin/pmset -a disablesleep 0',
    ]);
    expect(text).toContain(
      'sudo -n -l must list "(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0"',
    );
    expect(text).toContain('must finish without asking for a password');
    expect(text).toContain('These checks do not run the enable');
  });

  test('explains why the rule must not be widened', () => {
    for (const word of ['hibernatefile', 'tcpkeepalive 0', 'schedule', 'autorestart']) {
      expect(text).toContain(word);
    }
    expect(text).toContain('restoredefaults');
  });

  test('refuses an unsafe user name and a relative remi home', () => {
    expect(() => setupText({ user: 'root ALL', remiHome: '/Users/owner/.remi' })).toThrow();
    expect(() => setupText({ user: 'owner', remiHome: '.remi' })).toThrow();
  });
});

describe('the printed removal', () => {
  test('starts with the stop and the flag check and ends with the owner clearing the flag', () => {
    const remiHome = '/Users/owner/my remi';
    const lines = removalText({ remiHome }).split('\n');
    expect(lines[0]).toBe("REMI_HOME='/Users/owner/my remi' remi keep-awake stop");
    expect(lines[1]).toBe(`${IOREG_PATH} -r -c IOPMrootDomain -d 1 | grep '"SleepDisabled"'`);
    expect(lines.at(-1)).toBe('sudo /usr/bin/pmset -a disablesleep 0');
    const order = [
      `sudo rm -f ${SUDOERS_FILE}`,
      `sudo ${LAUNCHCTL_PATH} bootout system/${BOOT_DAEMON_LABEL}`,
      `sudo rm -f ${BOOT_DAEMON_PLIST}`,
      `${LAUNCHCTL_PATH} bootout "gui/$(id -u)/${WATCHDOG_LABEL}"`,
      `rm -f "$HOME/Library/LaunchAgents/${WATCHDOG_LABEL}.plist" '/Users/owner/my remi/keep-awake/watchdog.sh'`,
    ].map((line) => lines.indexOf(line));
    expect(order.every((index) => index > 1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

if (process.platform !== 'darwin') {
  test.skip('macOS-only: plutil -lint of the generated property lists', () => {});
} else {
  describe('plutil accepts the generated property lists', () => {
    function plutil(args: string[]): { status: number | null; stdout: string } {
      const result = spawnSync(PLUTIL_PATH, args, { encoding: 'utf8', timeout: 10_000 });
      return { status: result.status, stdout: result.stdout };
    }

    test('both lint, and they read back with the exact values', () => {
      const dir = mkdtempSync(join(tmpdir(), 'remi-level2-plist-'));
      try {
        const remiHome = join(dir, 'a&b<c"d');
        const boot = join(dir, 'boot.plist');
        const agent = join(dir, 'watchdog.plist');
        writeFileSync(boot, bootDaemonPlist());
        writeFileSync(
          agent,
          watchdogPlist({
            scriptPath: watchdogScriptPath(remiHome),
            intervalSeconds: 60,
            logPath: watchdogLogPath(remiHome),
          }),
        );
        expect(statSync(boot).isFile()).toBe(true);
        for (const file of [boot, agent]) {
          const lint = plutil(['-lint', file]);
          expect(lint).toEqual({ status: 0, stdout: `${file}: OK\n` });
        }
        const bootJson = plutil(['-convert', 'json', '-o', '-', boot]);
        expect(bootJson.status).toBe(0);
        expect(JSON.parse(bootJson.stdout)).toEqual({
          Label: BOOT_DAEMON_LABEL,
          ProgramArguments: [PMSET_PATH, ...DISABLESLEEP_OFF],
          RunAtLoad: true,
        });
        const agentJson = plutil(['-convert', 'json', '-o', '-', agent]);
        expect(agentJson.status).toBe(0);
        expect(JSON.parse(agentJson.stdout)).toEqual({
          Label: WATCHDOG_LABEL,
          ProgramArguments: [SH_PATH, `${remiHome}/keep-awake/watchdog.sh`],
          StartInterval: 60,
          RunAtLoad: true,
          StandardOutPath: `${remiHome}/keep-awake/watchdog.log`,
          StandardErrorPath: `${remiHome}/keep-awake/watchdog.log`,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
