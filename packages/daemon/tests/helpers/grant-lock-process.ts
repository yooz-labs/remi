/** Coordinate with a real lock holder without guessing when the child acquired the lock. */
import { dirname, join } from 'node:path';
import type { IdentityStore } from '../../src/auth/identity-store.ts';
import { childEnv } from './child-env.ts';

const lockingModule = new URL('../../src/storage/interprocess-file-lock.ts', import.meta.url);
const source = `
  import { readSync, writeSync } from 'node:fs';
  import { withInterprocessFileLock } from ${JSON.stringify(lockingModule.pathname)};
  const file = process.argv[1];
  const command = Buffer.alloc(1);
  while (readSync(0, command, 0, 1, null) === 1) {
    withInterprocessFileLock(file, () => {
      writeSync(1, 'locked\\n');
      if (command[0] === 43) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      else readSync(0, command, 0, 1, null);
    });
    writeSync(1, 'released\\n');
  }
`;

export async function grantLockProcess(directory: string) {
  const child = Bun.spawn(
    [process.execPath, '-e', source, join(directory, 'authorized_keys.json')],
    {
      env: childEnv(),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  const events = child.stdout.getReader();
  const signal = async (expected: string, command?: string) => {
    if (command) {
      child.stdin.write(command);
      await child.stdin.flush();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const event = await Promise.race([
        events.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Lock process did not report ${expected}`)),
            10_000,
          );
        }),
      ]);
      if (new TextDecoder().decode(event.value).trim() !== expected)
        throw new Error(`Lock process exited before ${expected}`);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    lock: () => signal('locked', '!'),
    release: () => signal('released', '!'),
    timedLock: () => signal('locked', '+'),
    released: () => signal('released'),
    async close() {
      child.stdin.end();
      await child.exited;
    },
  };
}

/** For a test that captured work before a yield, finish the independent revoke before yielding. */
export function revokeGrantInProcess(store: IdentityStore, fingerprint: string): void {
  const module = new URL('../../src/auth/identity-store.ts', import.meta.url).href;
  const operation = `
    import { IdentityStore } from ${JSON.stringify(module)};
    const [home, fingerprint] = process.argv.slice(1);
    if (!new IdentityStore(home).removeAuthorizedKey(fingerprint)) throw new Error('Grant was missing');
  `;
  const child = Bun.spawnSync(
    [process.execPath, '-e', operation, dirname(store.identityPath), fingerprint],
    { env: childEnv(), stderr: 'inherit', timeout: 10_000 },
  );
  if (child.exitCode !== 0) throw new Error(`Grant writer exited with status ${child.exitCode}`);
}
