import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildLaunchAgentPlist, launchAgentPath } from '../../src/cli/service-templates.ts';
import {
  IDENTITY_SHIM_MIN_VERSION,
  formatOlderRemiNotice,
  isOlderOrUnknownRemiVersion,
} from '../../src/session/legacy-writers.ts';
import {
  findOlderRemi,
  parseRemiVersionOutput,
  readLaunchAgentProgram,
  scanRecordedOlderWriters,
} from '../../src/session/older-remi-probe.ts';

function writeStub(dir: string, name: string, script: string, executable = true): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, script, 'utf8');
  fs.chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

describe('older-remi-probe helpers', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-older-probe-helpers-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('parseRemiVersionOutput parses shipped CLI output, bare semver, and unknown outputs', () => {
    expect(parseRemiVersionOutput('remi 0.7.15\nbinary: /usr/local/bin/remi\n')).toEqual({
      version: '0.7.15',
    });
    expect(parseRemiVersionOutput('remi 0.9.3-dev.5\n')).toEqual({
      version: '0.9.3-dev.5',
    });
    expect(parseRemiVersionOutput('0.7.16-dev.6\n')).toEqual({
      version: '0.7.16-dev.6',
    });
    expect(parseRemiVersionOutput('remi unknown\n')).toEqual({ version: null });
    expect(parseRemiVersionOutput('usage: remi [options]\n')).toEqual({ version: null });
    expect(parseRemiVersionOutput('\n  \n')).toEqual({ version: null });
  });

  test('isOlderOrUnknownRemiVersion agrees with IDENTITY_SHIM_MIN_VERSION and ownVersion', () => {
    expect(isOlderOrUnknownRemiVersion('0.7.15')).toBe(true);
    expect(isOlderOrUnknownRemiVersion('0.7.16-dev.6')).toBe(true);
    expect(isOlderOrUnknownRemiVersion('0.7.16-p999.1', '0.9.3-dev.5')).toBe(true);
    expect(isOlderOrUnknownRemiVersion(null)).toBe(true);
    expect(isOlderOrUnknownRemiVersion(undefined)).toBe(true);

    expect(isOlderOrUnknownRemiVersion(IDENTITY_SHIM_MIN_VERSION)).toBe(false);
    expect(isOlderOrUnknownRemiVersion('0.7.16')).toBe(false);
    expect(isOlderOrUnknownRemiVersion('0.9.2')).toBe(false);
    expect(isOlderOrUnknownRemiVersion('0.9.3-p1234.1', '0.9.3-p1234.1')).toBe(false);
  });

  test('readLaunchAgentProgram parses ProgramArguments, Program fallback, XML entities, and ignores invalid plists', () => {
    const plist = path.join(tmpDir, 'com.yooz.remi.plist');
    fs.writeFileSync(plist, buildLaunchAgentPlist('/opt/homebrew/bin/remi', tmpDir));
    expect(readLaunchAgentProgram(plist)).toEqual({
      program: '/opt/homebrew/bin/remi',
      args: ['serve'],
    });

    const entitiesPlist = path.join(tmpDir, 'entities.plist');
    fs.writeFileSync(
      entitiesPlist,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <!-- <key>ProgramArguments</key><array><string>/ignored</string></array> -->
  <key>ProgramArguments</key>
  <array>
    <string>/tmp/a&amp;b/remi</string>
    <string>serve</string>
  </array>
</dict>
</plist>`,
    );
    expect(readLaunchAgentProgram(entitiesPlist)).toEqual({
      program: '/tmp/a&b/remi',
      args: ['serve'],
    });

    const programOnlyPlist = path.join(tmpDir, 'program.plist');
    fs.writeFileSync(
      programOnlyPlist,
      '<plist><dict><key>Program</key><string>/usr/local/bin/remi</string></dict></plist>',
    );
    expect(readLaunchAgentProgram(programOnlyPlist)).toEqual({
      program: '/usr/local/bin/remi',
      args: [],
    });

    const binaryPlist = path.join(tmpDir, 'binary.plist');
    fs.writeFileSync(binaryPlist, 'bplist00foobar');
    expect(readLaunchAgentProgram(binaryPlist)).toBeNull();

    const malformedPlist = path.join(tmpDir, 'bad.plist');
    fs.writeFileSync(malformedPlist, '<plist><dict><key>ProgramArguments</key></dict></plist>');
    expect(readLaunchAgentProgram(malformedPlist)).toBeNull();
    expect(readLaunchAgentProgram(path.join(tmpDir, 'missing.plist'))).toBeNull();
  });

  test('formatOlderRemiNotice leaves base unchanged when empty and appends sanitized findings', () => {
    const base = 'base notice';
    expect(formatOlderRemiNotice(base)).toBe(base);
    expect(formatOlderRemiNotice(base, [])).toBe(base);
    const formatted = formatOlderRemiNotice(base, [
      { source: 'launch-agent', path: '/old/remi', version: '0.7.15' },
      { source: 'path', path: '/other/remi\x1b[31m\nspoof', version: null },
    ]);
    expect(formatted).toContain(base);
    expect(formatted).toContain('/old/remi (LaunchAgent, version 0.7.15)');
    expect(formatted).toContain('/other/remi\\u001B[31m spoof (on PATH, unknown version)');
    expect(formatted).not.toContain('\x1b');
  });
});

describe('findOlderRemi (real temp HOME, PATH, and stub executables)', () => {
  let tmpDir: string;
  let homeDir: string;
  let remiDir: string;
  let binDir: string;
  let altBinDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-older-probe-'));
    homeDir = path.join(tmpDir, 'home');
    remiDir = path.join(homeDir, '.remi');
    binDir = path.join(tmpDir, 'bin');
    altBinDir = path.join(tmpDir, 'alt-bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(remiDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(altBinDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('returns empty when no older remi exists and PATH only has the running or current-version binary', async () => {
    const currentStub = writeStub(binDir, 'remi', '#!/bin/sh\necho "remi 0.9.3-dev.5"\n');
    const symlinkBinDir = path.join(tmpDir, 'sym-bin');
    fs.mkdirSync(symlinkBinDir, { recursive: true });
    fs.symlinkSync(currentStub, path.join(symlinkBinDir, 'remi'));

    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, buildLaunchAgentPlist(currentStub, homeDir));

    // When currentStub is the running binary itself:
    expect(
      await findOlderRemi({
        home: homeDir,
        remiDir,
        pathEnv: `${symlinkBinDir}:/usr/bin:/bin`,
        ownVersion: '0.9.3-dev.5',
        selfPaths: [currentStub],
      }),
    ).toEqual([]);

    // Even when currentStub is a separate copy reporting a current version >= 0.7.16-dev.7:
    expect(
      await findOlderRemi({
        home: homeDir,
        remiDir,
        pathEnv: `${binDir}:/usr/bin:/bin`,
        ownVersion: '0.9.3-dev.5',
        selfPaths: ['/nonexistent/running-remi'],
      }),
    ).toEqual([]);
  });

  test('finds older remi on PATH even after a newer remi on PATH, and deduplicates symlinks with LaunchAgent', async () => {
    const currentStub = writeStub(binDir, 'remi', '#!/bin/sh\necho "remi 0.9.3-dev.5"\n');
    const oldStub = writeStub(altBinDir, 'remi', '#!/bin/sh\necho "remi 0.7.15"\n');

    const findings = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: `${binDir}:${altBinDir}:/usr/bin:/bin`,
      ownVersion: '0.9.3-dev.5',
      selfPaths: [currentStub],
    });
    expect(findings).toEqual([{ source: 'path', path: oldStub, version: '0.7.15' }]);

    // LaunchAgent symlink + PATH pointing to the same older binary deduplicate to one launch-agent finding.
    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const linkToOld = path.join(tmpDir, 'launch-remi');
    fs.symlinkSync(oldStub, linkToOld);
    fs.writeFileSync(plistPath, buildLaunchAgentPlist(linkToOld, homeDir));

    const deduped = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: `${altBinDir}:/usr/bin:/bin`,
      ownVersion: '0.9.3-dev.5',
      selfPaths: [currentStub],
    });
    expect(deduped).toEqual([{ source: 'launch-agent', path: linkToOld, version: '0.7.15' }]);
  });

  test('handles bun/node+script LaunchAgent plists (flags before script and running-from-source self exclusion)', async () => {
    const oldRepo = path.join(tmpDir, 'old-repo');
    const oldEntry = path.join(oldRepo, 'packages', 'daemon', 'src', 'entry.ts');
    fs.mkdirSync(path.dirname(oldEntry), { recursive: true });
    fs.writeFileSync(
      path.join(oldRepo, 'package.json'),
      JSON.stringify({ name: 'remi', version: '0.7.15' }),
    );
    fs.writeFileSync(oldEntry, '// entry\n');

    // LaunchAgent runs `bun --no-env-file <oldEntry> serve` while running from source
    // (meaning process.execPath `bun` IS in selfPaths!).
    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>--no-env-file</string>
    <string>${oldEntry}</string>
    <string>serve</string>
  </array>
</dict>
</plist>`,
    );

    const foundFromSource = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: '/usr/bin:/bin',
      ownVersion: '0.9.3-dev.5',
      selfPaths: [process.execPath, path.join(tmpDir, 'other-repo', 'src', 'cli.ts')],
    });
    expect(foundFromSource).toEqual([
      { source: 'launch-agent', path: oldEntry, version: '0.7.15' },
    ]);

    // Running-from-source self exclusion: when oldEntry itself is in selfPaths, it is excluded.
    const selfExcluded = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: '/usr/bin:/bin',
      ownVersion: '0.9.3-dev.5',
      selfPaths: [process.execPath, oldEntry],
    });
    expect(selfExcluded).toEqual([]);

    // `node` runtime with script (no flags) -> also reads package.json safely.
    const fakeNode = writeStub(binDir, 'node', '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array>
    <string>${fakeNode}</string>
    <string>${oldEntry}</string>
    <string>serve</string>
  </array>
</dict>
</plist>`,
    );
    expect(
      await findOlderRemi({
        home: homeDir,
        remiDir,
        pathEnv: '/usr/bin:/bin',
        ownVersion: '0.9.3-dev.5',
        selfPaths: [process.execPath],
      }),
    ).toEqual([{ source: 'launch-agent', path: oldEntry, version: '0.7.15' }]);

    // `bun serve` with no script arg (from `bun cli.ts --install` without remi on PATH) -> skipped quietly.
    fs.writeFileSync(plistPath, buildLaunchAgentPlist(process.execPath, homeDir));
    expect(
      await findOlderRemi({
        home: homeDir,
        remiDir,
        pathEnv: '/usr/bin:/bin',
        ownVersion: '0.9.3-dev.5',
        selfPaths: [],
      }),
    ).toEqual([]);

    // `bun` running an unrelated script without a remi package.json -> skipped quietly.
    const unrelatedScript = path.join(tmpDir, 'unrelated.ts');
    fs.writeFileSync(unrelatedScript, '// unrelated\n');
    fs.writeFileSync(
      plistPath,
      `<plist><dict><key>ProgramArguments</key><array><string>${process.execPath}</string><string>${unrelatedScript}</string></array></dict></plist>`,
    );
    expect(
      await findOlderRemi({
        home: homeDir,
        remiDir,
        pathEnv: '/usr/bin:/bin',
        ownVersion: '0.9.3-dev.5',
        selfPaths: [process.execPath],
      }),
    ).toEqual([]);
  });

  test('skips shell/wrapper LaunchAgent programs quietly', async () => {
    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });

    // Shell and wrapper programs (sh, env, etc.) are never probed with --version.
    for (const wrapper of ['/bin/sh', '/usr/bin/env']) {
      if (!fs.existsSync(wrapper)) continue;
      fs.writeFileSync(
        plistPath,
        `<plist><dict><key>ProgramArguments</key><array><string>${wrapper}</string><string>-c</string><string>echo ok</string></array></dict></plist>`,
      );
      expect(
        await findOlderRemi({
          home: homeDir,
          remiDir,
          pathEnv: '/usr/bin:/bin',
          ownVersion: '0.9.3-dev.5',
          selfPaths: [],
        }),
      ).toEqual([]);
    }
  });

  test('skips relative PATH entries and relative LaunchAgent program paths quietly', async () => {
    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });

    // Relative plist program path and relative PATH entries (`.`, `./sub`, `node_modules/.bin`)
    // relative to os.tmpdir() (which probeBinaryVersion uses as cwd) must all be skipped without running.
    const relRoot = path.relative(os.tmpdir(), tmpDir);
    const relWork = path.join(tmpDir, 'rel-cwd');
    const relSub = path.join(relWork, 'sub');
    const nodeBin = path.join(relWork, 'node_modules', '.bin');
    fs.mkdirSync(relSub, { recursive: true });
    fs.mkdirSync(nodeBin, { recursive: true });
    const marker = path.join(tmpDir, 'rel-executed');
    const stubScript = `#!/bin/sh\n: > ${JSON.stringify(marker)}\necho "remi 0.7.15"\n`;
    writeStub(relWork, 'remi', stubScript);
    writeStub(relSub, 'remi', stubScript);
    writeStub(nodeBin, 'remi', stubScript);

    const savedCwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      fs.writeFileSync(
        plistPath,
        buildLaunchAgentPlist(path.join('.', relRoot, 'rel-cwd', 'remi'), homeDir),
      );
      expect(
        await findOlderRemi({
          home: homeDir,
          remiDir,
          pathEnv: [
            path.join(relRoot, 'rel-cwd'),
            `.${path.sep}${path.join(relRoot, 'rel-cwd', 'sub')}`,
            path.join(relRoot, 'rel-cwd', 'node_modules', '.bin'),
            '/usr/bin',
            '/bin',
          ].join(path.delimiter),
          ownVersion: '0.9.3-dev.5',
          selfPaths: [],
        }),
      ).toEqual([]);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      process.chdir(savedCwd);
    }
  });

  test('treats unknown or foreign unparsable versions as older, while matching ownVersion is not', async () => {
    const prStub = writeStub(binDir, 'remi', '#!/bin/sh\necho "remi 0.7.16-p999.1"\n');
    const unknownStub = writeStub(altBinDir, 'remi', '#!/bin/sh\necho "remi unknown"\n');

    const found = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: `${binDir}:${altBinDir}`,
      ownVersion: '0.9.3-dev.5',
      selfPaths: [],
    });
    expect(found).toEqual([
      { source: 'path', path: prStub, version: '0.7.16-p999.1' },
      { source: 'path', path: unknownStub, version: null },
    ]);

    // When ownVersion matches the PR build, prStub is skipped and only unknownStub remains.
    const sameBuild = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: `${binDir}:${altBinDir}`,
      ownVersion: '0.7.16-p999.1',
      selfPaths: [],
    });
    expect(sameBuild).toEqual([{ source: 'path', path: unknownStub, version: null }]);
  });

  test('detects recorded non-live older writers in status files and live-sessions without deleting files', async () => {
    const deadPid = 2_147_483_000;
    const hubStatus = path.join(remiDir, 'daemon-status.json');
    const oldSessionStatus = path.join(remiDir, 'status-18765.json');
    const newSessionStatus = path.join(remiDir, 'status-18766.json');
    const selfStatus = path.join(remiDir, 'status-18767.json');
    fs.writeFileSync(hubStatus, JSON.stringify({ pid: deadPid, mode: 'hub', version: '0.7.14' }));
    fs.writeFileSync(oldSessionStatus, JSON.stringify({ pid: deadPid })); // pre-#539: no version
    fs.writeFileSync(newSessionStatus, JSON.stringify({ pid: deadPid, version: '0.7.16-dev.7' }));
    fs.writeFileSync(selfStatus, JSON.stringify({ pid: process.pid, version: '0.7.10' }));

    const liveDir = path.join(remiDir, 'live-sessions');
    fs.mkdirSync(liveDir, { recursive: true });
    const oldLiveFile = path.join(liveDir, 'dead-old.json');
    const newLiveFile = path.join(liveDir, 'dead-new.json');
    fs.writeFileSync(oldLiveFile, JSON.stringify({ pid: deadPid, version: '0.7.10' }));
    fs.writeFileSync(newLiveFile, JSON.stringify({ pid: deadPid, version: '0.9.2' }));

    const scanned = scanRecordedOlderWriters(remiDir, {
      ownVersion: '0.9.3-dev.5',
      selfPid: process.pid,
    });
    expect(scanned).toEqual([
      { source: 'live-session', path: oldLiveFile, version: '0.7.10' },
      { source: 'hub-status', path: hubStatus, version: '0.7.14' },
      { source: 'session-status', path: oldSessionStatus, version: null },
    ]);
    // Must stay read-only: files are left intact on disk.
    expect(fs.existsSync(oldLiveFile)).toBe(true);
    expect(fs.existsSync(newLiveFile)).toBe(true);

    const full = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: '/usr/bin:/bin',
      ownVersion: '0.9.3-dev.5',
      selfPid: process.pid,
      selfPaths: [],
    });
    expect(full).toEqual(scanned);
  });

  test('strips Remi secrets from --version probe environments', async () => {
    const envDir = path.join(tmpDir, 'env-bin');
    const envDump = path.join(tmpDir, 'env-dump.txt');
    fs.mkdirSync(envDir, { recursive: true });
    writeStub(
      envDir,
      'remi',
      `#!/bin/sh\nprintf '%s|%s|%s' "$REMI_PASSPHRASE" "$REMI_PUSH_SECRET" "$TELEGRAM_BOT_TOKEN" > ${JSON.stringify(envDump)}\necho "remi 0.9.3-dev.5"\n`,
    );

    const findings = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: envDir,
      env: {
        HOME: homeDir,
        PATH: `${envDir}:/usr/bin:/bin`,
        REMI_PASSPHRASE: 'secret-p',
        REMI_PUSH_SECRET: 'secret-push',
        TELEGRAM_BOT_TOKEN: 'secret-tg',
      },
      ownVersion: '0.9.3-dev.5',
      selfPaths: [],
      timeoutMs: 2000,
    });

    expect(findings).toEqual([]);
    expect(fs.readFileSync(envDump, 'utf8')).toBe('||');
  });

  test('fails quiet on probe errors, ignores non-executables/directories, and aborts hanging binaries', async () => {
    // Directory named `remi` on PATH
    fs.mkdirSync(path.join(binDir, 'remi'));
    // Non-executable file named `remi`
    writeStub(altBinDir, 'remi', '#!/bin/sh\necho "remi 0.1.0"\n', false);
    // Crashing stub that prints to stderr
    const crashDir = path.join(tmpDir, 'crash-bin');
    fs.mkdirSync(crashDir, { recursive: true });
    writeStub(crashDir, 'remi', '#!/bin/sh\necho "CRASH_STDERR_SHOULD_NOT_APPEAR" >&2\nexit 1\n');
    // Hanging stub that execs sleep so SIGKILL stops it cleanly
    const hangDir = path.join(tmpDir, 'hang-bin');
    fs.mkdirSync(hangDir, { recursive: true });
    writeStub(hangDir, 'remi', '#!/bin/sh\nexec sleep 5\n');

    // Malformed status file + nonexistent LaunchAgent binary
    fs.writeFileSync(path.join(remiDir, 'status-19999.json'), '{not json');
    const plistPath = launchAgentPath(homeDir);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, buildLaunchAgentPlist(path.join(tmpDir, 'missing-remi'), homeDir));

    const startedAt = Date.now();
    const findings = await findOlderRemi({
      home: homeDir,
      remiDir,
      pathEnv: `${binDir}:${altBinDir}:${crashDir}:${hangDir}`,
      env: {
        HOME: homeDir,
        PATH: `${binDir}:${altBinDir}:${crashDir}:${hangDir}:/usr/bin:/bin`,
      },
      ownVersion: '0.9.3-dev.5',
      selfPaths: [],
      timeoutMs: 100,
    });
    const elapsed = Date.now() - startedAt;

    expect(findings).toEqual([]);
    expect(elapsed).toBeLessThan(1500);
  });
});
