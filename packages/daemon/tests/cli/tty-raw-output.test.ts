import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTtyRawOutput, parseOpostEnabled } from '../../src/cli/tty-raw-output.ts';
import { childEnv } from '../helpers/child-env.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';

const TTY_RAW_OUTPUT_MODULE = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');
const CLI_PATH = path.resolve(import.meta.dir, '../../src/cli.ts');

const tempDirs: string[] = [];
const spawnedProcs: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const proc of spawnedProcs.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
    }
    await proc.exited;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not determine free port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function runInPty(
  cmd: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    onOutput?: (chunk: Uint8Array, writeInput: (text: string) => void) => void;
  } = {},
): Promise<{ exitCode: number; output: Buffer }> {
  const chunks: Buffer[] = [];
  const proc = Bun.spawn(cmd, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env:
      options.env ??
      childEnv({
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        TERM: 'xterm-256color',
      }),
    terminal: {
      cols: 120,
      rows: 40,
      data(terminal, chunk) {
        chunks.push(Buffer.from(chunk));
        options.onOutput?.(chunk, (text) => terminal.write(text));
      },
    },
  });
  spawnedProcs.push(proc);

  const exitCode = await proc.exited;

  return {
    exitCode,
    output: Buffer.concat(chunks),
  };
}

describe('parseOpostEnabled', () => {
  test('detects opost and -opost in macOS BSD stty -a output', () => {
    const enabled =
      'speed 9600 baud; 40 rows; 120 columns;\noflags: opost onlcr -oxtabs -onocr -onlret\n';
    const disabled =
      'speed 9600 baud; 40 rows; 120 columns;\noflags: -opost onlcr -oxtabs -onocr -onlret\n';
    expect(parseOpostEnabled(enabled)).toBe(true);
    expect(parseOpostEnabled(disabled)).toBe(false);
  });

  test('detects opost and -opost in Linux GNU stty -a output', () => {
    const enabled =
      'speed 38400 baud; rows 40; columns 120;\nopost -olcuc -ocrnl onlcr -onocr -onlret -ofill -ofdel\n';
    const disabled =
      'speed 38400 baud; rows 40; columns 120;\n-opost -olcuc -ocrnl onlcr -onocr -onlret -ofill -ofdel\n';
    expect(parseOpostEnabled(enabled)).toBe(true);
    expect(parseOpostEnabled(disabled)).toBe(false);
  });

  test('returns null when neither token is present', () => {
    expect(parseOpostEnabled('')).toBeNull();
    expect(parseOpostEnabled('lflags: icanon echo\n')).toBeNull();
  });
});

describe('createTtyRawOutput fail-safe behavior', () => {
  test('fails safe on non-TTY and invalid file descriptors without throwing', () => {
    const dir = makeTempDir('remi-tty-nontty-');
    const filePath = path.join(dir, 'out.txt');
    const fileFd = fs.openSync(filePath, 'w');
    const devNullFd = fs.openSync('/dev/null', 'r');

    try {
      for (const fd of [fileFd, devNullFd, -1, 999_999, Number.NaN]) {
        const errors: Error[] = [];
        const ctl = createTtyRawOutput({
          fd,
          onError: (err) => errors.push(err),
        });
        expect(ctl.enter()).toBe(false);
        expect(ctl.isActive).toBe(false);
        expect(ctl.restore()).toBe(true);
        expect(ctl.isActive).toBe(false);
        expect(errors).toEqual([]);
      }
    } finally {
      fs.closeSync(fileFd);
      fs.closeSync(devNullFd);
    }
  });

  test('fails safe on a real PTY when stty executable is missing', async () => {
    const dir = makeTempDir('remi-tty-missing-stty-');
    const resultPath = path.join(dir, 'result.json');
    const script = `
      import * as fs from 'node:fs';
      import { createTtyRawOutput } from ${JSON.stringify(TTY_RAW_OUTPUT_MODULE)};
      const errors: string[] = [];
      const missing = createTtyRawOutput({
        fd: 1,
        sttyPath: '/nonexistent/stty-binary-remi-test',
        onError: (err) => errors.push(err.message),
      });
      const nullPath = createTtyRawOutput({
        fd: 1,
        sttyPath: null,
        onError: (err) => errors.push(err.message),
      });
      const results = {
        missingEnter: missing.enter(),
        missingActive: missing.isActive,
        missingRestore: missing.restore(),
        nullEnter: nullPath.enter(),
        nullActive: nullPath.isActive,
        nullRestore: nullPath.restore(),
        errorCount: errors.length,
      };
      fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(results));
    `;
    const { exitCode } = await runInPty([process.execPath, '-e', script]);
    expect(exitCode).toBe(0);
    const results = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
      missingEnter: boolean;
      missingActive: boolean;
      missingRestore: boolean;
      nullEnter: boolean;
      nullActive: boolean;
      nullRestore: boolean;
      errorCount: number;
    };
    expect(results.missingEnter).toBe(false);
    expect(results.missingActive).toBe(false);
    expect(results.missingRestore).toBe(true);
    expect(results.nullEnter).toBe(false);
    expect(results.nullActive).toBe(false);
    expect(results.nullRestore).toBe(true);
    expect(results.errorCount).toBe(2);
  });
});

describe('createTtyRawOutput on real PTY', () => {
  test('disables OPOST so bare LF passes as 0x0A, then restores OPOST to translate LF -> CRLF', async () => {
    const dir = makeTempDir('remi-tty-toggle-');
    const resultPath = path.join(dir, 'result.json');
    const script = `
      import * as fs from 'node:fs';
      import { createTtyRawOutput, parseOpostEnabled } from ${JSON.stringify(TTY_RAW_OUTPUT_MODULE)};

      function sttyOpost(): boolean | null {
        const res = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        return parseOpostEnabled(Buffer.from(res.stdout).toString('utf8'));
      }

      const ctl = createTtyRawOutput({ fd: 1 });
      const initialOpost = sttyOpost();
      fs.writeSync(1, 'BEFORE\\n');

      const entered1 = ctl.enter();
      const entered2 = ctl.enter();
      const duringOpost = sttyOpost();
      const activeDuring = ctl.isActive;
      fs.writeSync(1, 'RAW1\\nRAW2\\x1b[3C\\n');

      const restored1 = ctl.restore();
      const restored2 = ctl.restore();
      const afterOpost = sttyOpost();
      const activeAfter = ctl.isActive;
      fs.writeSync(1, 'AFTER\\n');

      fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
        initialOpost,
        entered1,
        entered2,
        duringOpost,
        activeDuring,
        restored1,
        restored2,
        afterOpost,
        activeAfter,
      }));
    `;

    const { exitCode, output } = await runInPty([process.execPath, '-e', script]);
    expect(exitCode).toBe(0);
    const meta = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    expect(meta).toEqual({
      initialOpost: true,
      entered1: true,
      entered2: true,
      duringOpost: false,
      activeDuring: true,
      restored1: true,
      restored2: true,
      afterOpost: true,
      activeAfter: false,
    });
    expect(output.toString('latin1')).toBe('BEFORE\r\nRAW1\nRAW2\x1b[3C\nAFTER\r\n');
  });

  test('preserves pre-existing -opost without forcing opost on restore', async () => {
    const dir = makeTempDir('remi-tty-preexisting-');
    const resultPath = path.join(dir, 'result.json');
    const script = `
      import * as fs from 'node:fs';
      import { createTtyRawOutput, parseOpostEnabled } from ${JSON.stringify(TTY_RAW_OUTPUT_MODULE)};

      Bun.spawnSync(['stty', '-opost'], { stdin: Bun.file(1), stdout: 'pipe', stderr: 'pipe' });
      const ctl = createTtyRawOutput({ fd: 1 });
      const entered = ctl.enter();
      const active = ctl.isActive;
      const restored = ctl.restore();
      const res = Bun.spawnSync(['stty', '-a'], {
        stdin: Bun.file(1),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { LC_ALL: 'C' },
      });
      const finalOpost = parseOpostEnabled(Buffer.from(res.stdout).toString('utf8'));
      fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ entered, active, restored, finalOpost }));
    `;
    const { exitCode } = await runInPty([process.execPath, '-e', script]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(resultPath, 'utf8'))).toEqual({
      entered: false,
      active: false,
      restored: true,
      finalOpost: false,
    });
  });

  test('setRawMode(true) -> enter() -> restore() -> setRawMode(false) restores both opost and cooked mode', async () => {
    const dir = makeTempDir('remi-tty-rawmode-');
    const resultPath = path.join(dir, 'result.json');
    const script = `
      import * as fs from 'node:fs';
      import { createTtyRawOutput, parseOpostEnabled } from ${JSON.stringify(TTY_RAW_OUTPUT_MODULE)};

      const ctl = createTtyRawOutput({ fd: 1 });
      process.stdin.setRawMode(true);
      ctl.enter();
      fs.writeSync(1, 'RAW\\n');
      ctl.restore();
      process.stdin.setRawMode(false);
      fs.writeSync(1, 'COOKED\\n');

      const res = Bun.spawnSync(['stty', '-a'], {
        stdin: Bun.file(1),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { LC_ALL: 'C' },
      });
      const sttyText = Buffer.from(res.stdout).toString('utf8');
      fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
        opost: parseOpostEnabled(sttyText),
        hasIcanon: /(?:^|\\s)icanon(?:\\s|$)/.test(sttyText),
        hasEcho: /(?:^|\\s)echo(?:\\s|$)/.test(sttyText),
      }));
    `;
    const { exitCode, output } = await runInPty([process.execPath, '-e', script]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(resultPath, 'utf8'))).toEqual({
      opost: true,
      hasIcanon: true,
      hasEcho: true,
    });
    expect(output.toString('latin1')).toBe('RAW\nCOOKED\r\n');
  });
});

describe('cli.ts wrapper mode outer OPOST lifecycle on real PTY', () => {
  test('passes bare LF from child TUI verbatim and restores OPOST on child exit', async () => {
    const root = makeTempDir('remi-wrapper-opost-exit-');
    const home = path.join(root, 'home');
    const remiHome = path.join(root, 'remi');
    const binDir = path.join(root, 'bin');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(remiHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Stub `claude` binary that clears OPOST on its inner PTY (like agy / Bubble Tea v2)
    // and emits bare `\n` bytes, then exits.
    const claudeStub = path.join(binDir, 'claude');
    fs.writeFileSync(
      claudeStub,
      `#!/bin/sh
stty -opost
printf 'INNER_A\\nINNER_B\\033[4C\\n'
sleep 0.1
exit 0
`,
      { mode: 0o700 },
    );

    const port = await getFreePort();
    const shellCmd = [
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_PATH)} --no-relay`,
      'rc=$?',
      'printf "WRAPPER_RC=%s\\n" "$rc"',
      'stty -a | tr "\\n" " "',
      'printf "\\nAFTER_SHELL_NL\\n"',
    ].join('; ');

    const { exitCode, output } = await runInPty(['/bin/sh', '-c', shellCmd], {
      cwd: workDir,
      env: {
        ...NO_AGENT_STATE,
        HOME: home,
        REMI_HOME: remiHome,
        REMI_PORT: String(port),
        PATH: `${binDir}:/usr/bin:/bin`,
        TERM: 'xterm-256color',
        TMPDIR: root,
      },
    });

    expect(exitCode).toBe(0);
    const text = output.toString('latin1');
    expect(text).toContain('INNER_A\nINNER_B\x1b[4C\n');
    expect(text).not.toContain('INNER_A\r\n');
    expect(text).toContain('WRAPPER_RC=0\r\n');
    expect(text).toContain('AFTER_SHELL_NL\r\n');
    expect(parseOpostEnabled(text)).toBe(true);
  }, 20000);

  test('passes bare LF verbatim and restores OPOST on Ctrl+B d detach', async () => {
    const root = makeTempDir('remi-wrapper-opost-detach-');
    const home = path.join(root, 'home');
    const remiHome = path.join(root, 'remi');
    const binDir = path.join(root, 'bin');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(remiHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const claudeStub = path.join(binDir, 'claude');
    fs.writeFileSync(
      claudeStub,
      `#!/bin/sh
stty -opost
printf 'DETACH_READY\\nDETACH_COL\\n'
exec /bin/cat
`,
      { mode: 0o700 },
    );

    const port = await getFreePort();
    const shellCmd = [
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_PATH)} --no-relay`,
      'rc=$?',
      'printf "DETACH_RC=%s\\n" "$rc"',
      'stty -a | tr "\\n" " "',
      'printf "\\nAFTER_DETACH_NL\\n"',
    ].join('; ');

    let sentDetach = false;
    let seen = '';
    const { exitCode, output } = await runInPty(['/bin/sh', '-c', shellCmd], {
      cwd: workDir,
      env: {
        ...NO_AGENT_STATE,
        HOME: home,
        REMI_HOME: remiHome,
        REMI_PORT: String(port),
        PATH: `${binDir}:/usr/bin:/bin`,
        TERM: 'xterm-256color',
        TMPDIR: root,
      },
      onOutput(chunk, writeInput) {
        seen += Buffer.from(chunk).toString('latin1');
        if (!sentDetach && seen.includes('DETACH_COL\n')) {
          sentDetach = true;
          writeInput('\x02d');
        }
      },
    });

    expect(exitCode).toBe(0);
    expect(sentDetach).toBe(true);
    const text = output.toString('latin1');
    expect(text).toContain('DETACH_READY\nDETACH_COL\n');
    expect(text).not.toContain('DETACH_READY\r\n');
    expect(text).toContain('\r\n[detached]\r\n');
    expect(text).toContain('DETACH_RC=0\r\n');
    expect(text).toContain('AFTER_DETACH_NL\r\n');
    expect(parseOpostEnabled(text)).toBe(true);
  }, 20000);
});
