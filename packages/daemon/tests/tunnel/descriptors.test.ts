import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DirectoryRoot } from '../../src/tunnel/admission';
import { recoveryNative } from '../../src/tunnel/recovery-native';

test('descriptor capture owns a real directory and closes its fd', async () => {
  const native = await recoveryNative();
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'remi-descriptors-adoption-'));
  fs.chmodSync(directory, 0o700);
  let root: DirectoryRoot | null = null;
  try {
    root = DirectoryRoot.capture(directory, native.ops.openAt.bind(native.ops));
    expect(root).toBeInstanceOf(DirectoryRoot);
    if (!root) throw new Error('actual owned root capture failed');
    const stat = fs.fstatSync(root.fd, { bigint: true });
    const named = fs.statSync(directory, { bigint: true });
    expect(stat.isDirectory()).toBe(true);
    expect(stat.dev).toBe(named.dev);
    expect(stat.ino).toBe(named.ino);
    expect(root.identity).toBe(`${stat.dev}:${stat.ino}`);
    expect(root.contains(new Set([root.identity]))).toBe(true);
    expect(root.active).toBe(true);
    expect(root.isCurrent()).toBe(true);
    const fd = root.fd;
    root.close();
    expect(root.active).toBe(false);
    expect(root.isCurrent()).toBe(false);
    expect(() => fs.fstatSync(fd)).toThrow();
    root.close();
  } finally {
    root?.close();
    native.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
