import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildStatuslineScript, installStatusLine } from '../../src/cli/statusline-installer.ts';
import { ClaudeSessionUsage } from '../../src/profiles/session-usage.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';

describe('status line usage recorder', () => {
  let root: string;
  let home: string;
  let script: string;
  let usage: ClaudeSessionUsage;
  let store: UsageStore;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'status-usage-')));
    home = path.join(root, "remi ' $() space");
    fs.mkdirSync(home);
    store = new UsageStore(home);
    usage = new ClaudeSessionUsage(home, 'work', crypto.randomUUID(), store);
    script = path.join(home, 'statusline.sh');
    fs.writeFileSync(script, buildStatuslineScript(home));
  });
  afterEach(() => {
    usage.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function run(input: string | Buffer, args: string[] = [], extra: Record<string, string> = {}) {
    return Bun.spawnSync(['/bin/bash', script, ...args], {
      stdin: Buffer.from(input),
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        HOME: root,
        PATH: '/opt/homebrew/bin:/usr/bin:/bin',
        TMPDIR: root,
        REMI_USAGE_FILE: usage.destination,
        REMI_USAGE_OWNER: usage.owner,
        ...extra,
      },
    });
  }
  function saved() {
    return JSON.parse(fs.readFileSync(usage.destination, 'utf8'));
  }

  test('records independent numeric windows and preserves age on replay', async () => {
    const input = JSON.stringify({
      model: { display_name: 'Model' },
      context_window: { used_percentage: 12 },
      private_marker: 'secret_marker',
      rate_limits: {
        five_hour: { used_percentage: 0, resets_at: 1800000000 },
        seven_day: { used_percentage: 21.5 },
        spend_limit: { used_percentage: 80 },
      },
    });
    const first = run(input);
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toBe('[Model] 12% context\n');
    const initial = saved();
    expect(initial).toEqual({
      version: 1,
      owner: usage.owner,
      fiveHour: { usedPercentage: 0, resetsAt: 1800000000, capturedAt: expect.any(Number) },
      sevenDay: { usedPercentage: 21.5, capturedAt: expect.any(Number) },
    });
    expect(JSON.stringify(initial)).not.toContain('secret_marker');
    await Bun.sleep(5);
    run(input);
    expect(saved()).toEqual(initial);
    run(
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 1 }, seven_day: { used_percentage: -1 } },
      }),
    );
    expect(saved()).toEqual({
      version: 1,
      owner: usage.owner,
      fiveHour: { usedPercentage: 1, capturedAt: expect.any(Number) },
    });
    run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 100, resets_at: -2 },
          seven_day: { used_percentage: '50', resets_at: 1.5 },
        },
      }),
    );
    expect(saved()).toEqual({
      version: 1,
      owner: usage.owner,
      fiveHour: { usedPercentage: 100, capturedAt: expect.any(Number) },
    });
    const before = fs.readFileSync(usage.destination, 'utf8');
    run('{bad');
    expect(fs.readFileSync(usage.destination, 'utf8')).toBe(before);
  });

  test('wrapper keeps stdin bytes, custom output, errors, exit status and settings', () => {
    const settings = path.join(root, 'settings.json');
    const original = '{ "statusLine": { "type": "command", "command": "my command" }, "x": 1 }\n';
    fs.writeFileSync(settings, original);
    installStatusLine(home, settings, true);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
    const input = Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":1}}}\n\n');
    const result = run(input, [
      '--wrap',
      '/bin/sh',
      '-c',
      'cat; printf "custom-error\\n" >&2; exit 7',
    ]);
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toEqual(input);
    expect(result.stderr.toString()).toBe('custom-error\n');
    expect(saved().fiveHour.usedPercentage).toBe(1);
    const arbitraryBytes = Buffer.from([0x61, 0x00, 0x62, 0x0a, 0x0a]);
    const fallback = run(arbitraryBytes, ['--wrap', '/bin/sh', '-c', 'cat; exit 9'], {
      REMI_USAGE_OWNER: 'invalid',
    });
    expect(fallback.stdout).toEqual(arbitraryBytes);
    expect(fallback.stderr.toString()).toBe('');
    expect(fallback.exitCode).toBe(9);
    const noPipe = run(input, ['--wrap', '/bin/sh', '-c', 'cat; exit 6'], {
      TMPDIR: path.join(root, 'missing'),
    });
    expect(noPipe.stdout).toEqual(input);
    expect(noPipe.stderr.toString()).toBe('');
    expect(noPipe.exitCode).toBe(6);
    expect(buildStatuslineScript(home)).toEndWith(
      'echo "${REMI:+$REMI | }[${C_MODEL:-?}] ${C_PCT:-0}% context"\n',
    );
  });

  test('rejects unsafe destinations and does not follow a script or settings symlink', () => {
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'sentinel');
    const result = run('{"rate_limits":{"five_hour":{"used_percentage":2}}}', [], {
      REMI_USAGE_FILE: outside,
    });
    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
    fs.symlinkSync(outside, usage.destination);
    run('{"rate_limits":{"five_hour":{"used_percentage":3}}}');
    expect(fs.lstatSync(usage.destination).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
    const settings = path.join(root, 'settings-link');
    fs.symlinkSync(outside, settings);
    installStatusLine(home, settings, true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
    fs.unlinkSync(script);
    fs.symlinkSync(outside, script);
    installStatusLine(home, settings, true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
  });

  test('the first post-auth window is accepted when no baseline exists', async () => {
    usage.authSuccess(Date.now());
    await Bun.sleep(5);
    run('{"rate_limits":{"five_hour":{"used_percentage":15}}}');
    usage.reread();
    expect(store.read('work').claude?.fiveHour?.usedPercentage).toBe(15);
  });

  test('rotation after auth change retains the old-account fence', () => {
    const write = (percent: number, capturedAt: number) =>
      fs.writeFileSync(
        usage.destination,
        JSON.stringify({
          version: 1,
          owner: usage.owner,
          fiveHour: { usedPercentage: percent, capturedAt },
        }),
        { mode: 0o600 },
      );
    write(10, 100);
    usage.reread();
    expect(store.read('work').claude?.fiveHour?.usedPercentage).toBe(10);
    usage.authSuccess(200);
    usage.rotate();
    usage.reread();
    expect(store.read('work').claude).toBeUndefined();
    write(10, 201);
    usage.rotate();
    usage.reread();
    expect(store.read('work').claude).toBeUndefined();
    write(20, 202);
    usage.reread();
    expect(store.read('work').claude?.fiveHour?.usedPercentage).toBe(20);
  });

  test('records under a remi home containing double dollars and ending in dollar', () => {
    const specialHome = path.join(root, 'literal$$tail$');
    fs.mkdirSync(specialHome);
    const special = new ClaudeSessionUsage(
      specialHome,
      'work',
      crypto.randomUUID(),
      new UsageStore(specialHome),
    );
    try {
      const specialScript = path.join(specialHome, 'statusline.sh');
      fs.writeFileSync(specialScript, buildStatuslineScript(specialHome));
      const result = Bun.spawnSync(['/bin/bash', specialScript], {
        stdin: Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":42}}}'),
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          HOME: root,
          PATH: '/opt/homebrew/bin:/usr/bin:/bin',
          TMPDIR: root,
          REMI_USAGE_FILE: special.destination,
          REMI_USAGE_OWNER: special.owner,
        },
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(special.destination, 'utf8')).fiveHour.usedPercentage).toBe(
        42,
      );
    } finally {
      special.close();
    }
  });

  test('reclaims an old writer lock and leaves a fresh lock alone', () => {
    const directory = path.dirname(usage.destination);
    const lock = path.join(directory, '.writer-lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(directory, '.usage.stale'), 'synthetic');
    const old = new Date(Date.now() - 15000);
    fs.utimesSync(lock, old, old);
    fs.utimesSync(path.join(directory, '.usage.stale'), old, old);
    run('{"rate_limits":{"five_hour":{"used_percentage":15}}}');
    expect(saved().fiveHour.usedPercentage).toBe(15);
    expect(fs.existsSync(path.join(directory, '.usage.stale'))).toBe(false);
    fs.mkdirSync(lock);
    run('{"rate_limits":{"five_hour":{"used_percentage":25}}}');
    expect(saved().fiveHour.usedPercentage).toBe(15);
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmdirSync(lock);
  });

  test('a reclaimed live writer cannot overwrite the new writer', async () => {
    const bin = path.join(root, 'slow-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'jq'),
      '#!/bin/sh\nif [ "$1" = "-sc" ]; then touch "$TMPDIR/slow-started"; while [ ! -e "$TMPDIR/slow-release" ]; do sleep 0.05; done; fi\nexec /usr/bin/jq "$@"\n',
      { mode: 0o755 },
    );
    const child = Bun.spawn(['/bin/bash', script], {
      stdin: Buffer.from('{"rate_limits":{"five_hour":{"used_percentage":10}}}'),
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        HOME: root,
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: root,
        REMI_USAGE_FILE: usage.destination,
        REMI_USAGE_OWNER: usage.owner,
      },
    });
    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(path.join(root, 'slow-started'))) {
        if (Date.now() > deadline) throw new Error('slow writer did not start');
        await Bun.sleep(10);
      }
      const old = new Date(Date.now() - 15000);
      fs.utimesSync(path.join(path.dirname(usage.destination), '.writer-lock'), old, old);
      run('{"rate_limits":{"five_hour":{"used_percentage":20}}}');
      expect(saved().fiveHour.usedPercentage).toBe(20);
      fs.writeFileSync(path.join(root, 'slow-release'), '');
      expect(await Promise.race([child.exited, Bun.sleep(5000).then(() => null)])).not.toBeNull();
      expect(saved().fiveHour.usedPercentage).toBe(20);
    } finally {
      fs.writeFileSync(path.join(root, 'slow-release'), '');
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
    }
  }, 15000);

  test('simultaneous reclaimers cannot publish another writer staging file', async () => {
    const bin = path.join(root, 'reclaim-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'mktemp'),
      '#!/bin/sh\nif [ "$1" = .writer-lock/.usage.XXXXXXXX ]; then : > .writer-lock/.usage.fixture; printf "%s\\n" .writer-lock/.usage.fixture; else exec /usr/bin/mktemp "$@"; fi\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bin, 'mv'),
      '#!/bin/sh\n/bin/mv "$@" || exit $?\nfor arg do last="$arg"; done\nif [ "$last" = claude.json ]; then printf "%s\\n" "$TEST_WRITER" >> "$TMPDIR/commits"; fi\n',
      { mode: 0o755 },
    );
    for (const gate of ['a-first', 'a-final', 'b-stage']) {
      expect(Bun.spawnSync(['/usr/bin/mkfifo', path.join(root, gate)]).exitCode).toBe(0);
    }
    const lock = path.join(path.dirname(usage.destination), '.writer-lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const old = new Date(Date.now() - 15000);
    fs.utimesSync(lock, old, old);
    let source = buildStatuslineScript(home);
    const instrument = (marker: string, insertion: string) => {
      expect(source).toContain(marker);
      source = source.replace(marker, `${insertion}\n${marker}`);
    };
    instrument(
      '    if ! mv -- .writer-lock "$retired/lock"',
      '    if [ "$TEST_WRITER" = A ]; then printf "a-first\\n" >&9; read -r _ < "$TMPDIR/a-first"; fi',
    );
    instrument(
      "  trap 'exec 4>&-;",
      '  if [ "$TEST_WRITER" = B ]; then printf "b-stage\\n" >&9; read -r _ < "$TMPDIR/b-stage"; fi',
    );
    instrument(
      '  [ ! -L claude.json ] || exit 0',
      '  if [ "$TEST_WRITER" = A ]; then printf "a-final\\n" >&9; read -r _ < "$TMPDIR/a-final"; fi',
    );
    source = `exec 9>&2\n${source}`;
    const instrumented = path.join(home, 'reclaim-interleaving.sh');
    fs.writeFileSync(instrumented, source);
    const spawn = (role: string, percent: number) =>
      Bun.spawn(['/bin/bash', instrumented], {
        stdin: Buffer.from(
          JSON.stringify({ rate_limits: { five_hour: { used_percentage: percent } } }),
        ),
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          HOME: root,
          PATH: `${bin}:/opt/homebrew/bin:/usr/bin:/bin`,
          TMPDIR: root,
          REMI_USAGE_FILE: usage.destination,
          REMI_USAGE_OWNER: usage.owner,
          TEST_WRITER: role,
        },
      });
    const a = spawn('A', 20);
    const aOutput = new Response(a.stdout).text();
    const aEvents = a.stderr.getReader();
    let b: ReturnType<typeof spawn> | undefined;
    let aFinalWaiting = false;
    const event = async (reader: ReadableStreamDefaultReader<Uint8Array>, expected: string) => {
      const next = await Promise.race([reader.read(), Bun.sleep(5000).then(() => null)]);
      if (!next?.value) throw new Error(`missing ${expected}`);
      expect(new TextDecoder().decode(next.value)).toBe(`${expected}\n`);
    };
    const release = async (gate: string) => {
      const writer = Bun.spawn([
        '/bin/sh',
        '-c',
        'printf "go\\n" > "$1"',
        '_',
        path.join(root, gate),
      ]);
      const result = await Promise.race([writer.exited, Bun.sleep(5000).then(() => null)]);
      if (result === null) {
        writer.kill('SIGKILL');
        await writer.exited;
        throw new Error(`no reader for ${gate}`);
      }
      expect(result).toBe(0);
    };
    try {
      await event(aEvents, 'a-first');
      b = spawn('B', 10);
      const bOutput = new Response(b.stdout).text();
      const bEvents = b.stderr.getReader();
      await event(bEvents, 'b-stage');
      await release('a-first');
      await event(aEvents, 'a-final');
      aFinalWaiting = true;
      await release('b-stage');
      expect(await b.exited).toBe(0);
      await bOutput;
      expect(fs.existsSync(usage.destination)).toBe(false);
      await release('a-final');
      aFinalWaiting = false;
      expect(await a.exited).toBe(0);
      await aOutput;
      expect(saved().fiveHour.usedPercentage).toBe(20);
      expect(fs.readFileSync(path.join(root, 'commits'), 'utf8')).toBe('A\n');
    } finally {
      if (aFinalWaiting) await release('a-final');
      if (a.exitCode === null) a.kill('SIGKILL');
      if (b && b.exitCode === null) b.kill('SIGKILL');
      await a.exited;
      if (b) await b.exited;
    }
  }, 30000);

  test('retiring a session removes a crashed writer staging file', () => {
    const directory = path.dirname(usage.destination);
    const lock = path.join(directory, '.writer-lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, '.usage.crashed'), 'synthetic');
    usage.close();
    expect(fs.existsSync(directory)).toBe(false);
  });

  test('wrapper drains input when the recorder cannot open its input', async () => {
    const source = buildStatuslineScript(home);
    const failures = [
      ['exec 6< "$pipe_dir/input" || exit 0', 'exec 6< "$pipe_dir/missing" || exit 0'],
      ['exec 5<> "$pipe_dir/timer" || exit 0', 'exec 5<> "$pipe_dir/missing/timer" || exit 0'],
      ['exec 6< "$pipe_dir/input" || exit 0', 'kill -KILL "$BASHPID"'],
    ];
    for (const [marker, replacement] of failures) {
      if (!marker || !replacement) throw new Error('missing failure fixture');
      expect(source).toContain(marker);
      const failed = path.join(home, 'failed-open.sh');
      fs.writeFileSync(failed, source.replace(marker, replacement));
      const child = Bun.spawn(
        [
          '/bin/bash',
          failed,
          '--wrap',
          '/bin/sh',
          '-c',
          'n=$(wc -c | tr -d " "); printf "count=%s\\n" "$n"; printf "custom-error\\n" >&2; exit 7',
        ],
        {
          stdin: Buffer.alloc(200_000, 120),
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            HOME: root,
            PATH: '/opt/homebrew/bin:/usr/bin:/bin',
            TMPDIR: root,
            REMI_USAGE_FILE: usage.destination,
            REMI_USAGE_OWNER: usage.owner,
          },
        },
      );
      const output = new Response(child.stdout).text();
      const error = new Response(child.stderr).text();
      const result = await Promise.race([child.exited, Bun.sleep(4000).then(() => null)]);
      if (result === null) {
        child.kill('SIGKILL');
        await child.exited;
        await Promise.all([output, error]);
        throw new Error('wrapper blocked after recorder input-open failure');
      }
      expect(result).toBe(7);
      expect(await output).toBe('count=200000\n');
      expect(await error).toBe('custom-error\n');
    }
  }, 15000);

  test('wrapper stays bounded when input is ignored, jq is absent, or the recorder is killed', async () => {
    const bytes = Buffer.alloc(200_000, 120);
    const bin = path.join(root, 'without-jq');
    fs.mkdirSync(bin);
    for (const executable of [
      'basename',
      'dirname',
      'mkdir',
      'cat',
      'mktemp',
      'mkfifo',
      'tee',
      'rmdir',
      'rm',
      'head',
      'date',
      'stat',
      'mv',
      'cut',
      'sleep',
      'wc',
      'tr',
    ]) {
      const source = ['/usr/bin', '/bin']
        .map((directory) => path.join(directory, executable))
        .find(fs.existsSync);
      if (!source) throw new Error(`missing system executable ${executable}`);
      fs.symlinkSync(source, path.join(bin, executable));
    }
    const command =
      'n=$(wc -c | tr -d " "); printf "count=%s\\n" "$n"; printf "custom-error\\n" >&2; exit 7';
    const launch = (file: string, commandText: string, envPath: string) =>
      Bun.spawn(['/bin/bash', file, '--wrap', '/bin/sh', '-c', commandText], {
        stdin: bytes,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          HOME: root,
          PATH: envPath,
          TMPDIR: root,
          REMI_USAGE_FILE: usage.destination,
          REMI_USAGE_OWNER: usage.owner,
        },
      });
    const finish = async (child: ReturnType<typeof launch>, expected: string) => {
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      const outcome = await Promise.race([child.exited, Bun.sleep(4000).then(() => null)]);
      if (outcome === null) {
        const eventual = await Promise.race([child.exited, Bun.sleep(6000).then(() => null)]);
        if (eventual === null) {
          child.kill('SIGKILL');
          await child.exited;
        }
        throw new Error('wrapper exceeded deadline');
      }
      expect(outcome).toBe(7);
      expect(await stdout).toBe(expected);
      expect(await stderr).toBe('custom-error\n');
    };
    await finish(
      launch(script, 'printf "ignored\\n"; printf "custom-error\\n" >&2; exit 7', '/usr/bin:/bin'),
      'ignored\n',
    );
    await finish(launch(script, command, bin), 'count=200000\n');

    const instrumented = path.join(home, 'instrumented.sh');
    const source = buildStatuslineScript(home).replace(
      'record_usage() (\n',
      () => 'record_usage() (\nkill -KILL "$BASHPID"\n',
    );
    fs.writeFileSync(instrumented, source);
    await finish(launch(instrumented, command, '/usr/bin:/bin'), 'count=200000\n');
    const delayed = path.join(home, 'delayed.sh');
    expect(Bun.spawnSync(['/usr/bin/mkfifo', path.join(root, 'stall')]).exitCode).toBe(0);
    fs.writeFileSync(
      delayed,
      buildStatuslineScript(home).replace(
        'record_usage() (\n',
        () =>
          'record_usage() (\nexec 9<> "$TMPDIR/stall"\nIFS= read -r -t 5 ignored <&9\nexec 9>&-\n',
      ),
    );
    await finish(
      launch(delayed, 'printf "ignored\\n"; printf "custom-error\\n" >&2; exit 7', '/usr/bin:/bin'),
      'ignored\n',
    );
  }, 30000);
});
