import { FFIType, dlopen } from 'bun:ffi';
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { usageFingerprint, usageKey, withUsageDirectory } from '../../src/profiles/usage-key.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';

const directories: string[] = [];
function scratch(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-key-')));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe('profile usage key', () => {
  test('uses a stable private key and separates provider domains', () => {
    const home = scratch();
    const first = usageKey(home);
    expect(usageKey(home)).toEqual(first);
    expect(fs.statSync(path.join(home, 'profile-usage')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(home, 'profile-usage', 'account-key')).mode & 0o777).toBe(0o600);
    const file = path.join(home, 'profile-usage', 'account-key');
    fs.chmodSync(file, 0o644);
    expect(() => usageKey(home)).toThrow();
    fs.chmodSync(file, 0o600);
    expect(usageKey(home)).toEqual(first);
    const fixture = Buffer.from(
      '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
      'hex',
    );
    expect(usageFingerprint(fixture, 'codex', 'synthetic-account')).toBe(
      '2865e8761d33ce69e5ecba6bd17088222004bee3c5e6c4239379b5a6b4fbb10c',
    );
    expect(usageFingerprint(fixture, 'codex', 'synthetic-account')).not.toBe(
      usageFingerprint(fixture, 'claude', 'synthetic-account'),
    );
  });

  test('concurrent processes converge on one key', async () => {
    const home = scratch();
    const modulePath = path.resolve(import.meta.dir, '../../src/profiles/usage-key.ts');
    const code = `import {usageKey,usageFingerprint} from ${JSON.stringify(modulePath)}; process.stdout.write(usageFingerprint(usageKey(process.argv[1]),'codex','synthetic'));`;
    const children = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, '-e', code, home], {
        env: {
          ...NO_AGENT_STATE,
          HOME: home,
          PATH: '/opt/homebrew/bin:/usr/bin:/bin',
          TMPDIR: os.tmpdir(),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    const values = await Promise.all(
      children.map(async (child) => {
        const output = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        return output;
      }),
    );
    expect(new Set(values).size).toBe(1);
    expect(values[0]).toHaveLength(64);
  });

  test('rejects malformed and symlinked keys without replacing them', () => {
    const home = scratch();
    const root = path.join(home, 'profile-usage');
    fs.mkdirSync(root, { mode: 0o700 });
    const file = path.join(root, 'account-key');
    fs.writeFileSync(file, 'bad', { mode: 0o600 });
    expect(() => usageKey(home)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('bad');
    fs.unlinkSync(file);
    const target = path.join(home, 'target');
    fs.writeFileSync(target, 'sentinel', { mode: 0o600 });
    fs.symlinkSync(target, file);
    expect(() => usageKey(home)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('sentinel');
  });

  test('owned directory descriptors are closed on exec', () => {
    const home = scratch();
    const symbols = { fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } } as const;
    const library = (() => {
      try {
        return dlopen(
          process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6',
          symbols,
        );
      } catch (error) {
        if (process.platform !== 'linux') throw error;
        return dlopen(
          process.arch === 'arm64' ? '/lib/ld-musl-aarch64.so.1' : '/lib/ld-musl-x86_64.so.1',
          symbols,
        );
      }
    })();
    try {
      withUsageDirectory(home, ['profile-usage', 'snapshots'], (fd) => {
        expect(library.symbols.fcntl(fd, 1) & 1).toBe(1);
      });
    } finally {
      library.close();
    }
  });
});
