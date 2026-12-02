import { FFIType, dlopen, ptr, read } from 'bun:ffi';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The ordinary path-based lock/JSON helpers cannot prevent an ancestor being
// swapped for a symlink between validation and open. Keep the directory fd and
// use no-follow, descriptor-relative operations for this private data instead.
const darwin = process.platform === 'darwin';
// Node's fs.constants omits O_CLOEXEC on these hosts. Keep raw FFI-opened
// descriptors out of any agent or status-line child spawned during a transaction.
const closeOnExec = darwin ? 0x01000000 : 0x00080000;
function openNative() {
  const symbols = {
    openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    renameat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    linkat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    unlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    fdopendir: { args: [FFIType.i32], returns: FFIType.ptr },
    readdir: { args: [FFIType.ptr], returns: FFIType.ptr },
    closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
    readlinkat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u64],
      returns: FFIType.i32,
    },
    ...(darwin
      ? { __error: { args: [], returns: FFIType.ptr } }
      : { __errno_location: { args: [], returns: FFIType.ptr } }),
  } as const;
  const musl = process.arch === 'arm64' ? '/lib/ld-musl-aarch64.so.1' : '/lib/ld-musl-x86_64.so.1';
  for (const candidate of darwin ? ['/usr/lib/libSystem.B.dylib'] : ['libc.so.6', musl]) {
    try {
      return dlopen(candidate, symbols);
    } catch {
      // The other supported libc may be the one installed on this host.
    }
  }
  throw new Error('Usage storage unavailable');
}
let library: ReturnType<typeof openNative> | undefined;
function native(): ReturnType<typeof openNative> {
  library ??= openNative();
  return library;
}
const c = fs.constants;
export class UsageHomeSymlinkError extends Error {
  constructor() {
    super('Usage home has a symlinked ancestor');
  }
}
const dirFlags = c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW;
const readFlags = c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK;
const sleep = new Int32Array(new SharedArrayBuffer(4));
const name = (value: string): Buffer => Buffer.from(`${value}\0`);
const component = (value: string): boolean =>
  value.length > 0 &&
  value !== '.' &&
  value !== '..' &&
  !value.includes('/') &&
  !value.includes('\0');
const errno = (): number => {
  const symbols = native().symbols;
  const pointer = (
    '__error' in symbols ? symbols.__error() : symbols.__errno_location()
  ) as ReturnType<typeof ptr> | null;
  return pointer ? read.i32(pointer) : 0;
};
function openAt(dir: number, part: string, flags: number, mode = 0): number {
  if (!component(part)) throw new Error('Usage storage unavailable');
  const bytes = name(part);
  return native().symbols.openat(dir, ptr(bytes), flags | closeOnExec, mode);
}
function verifyDirectory(fd: number): void {
  const stat = fs.fstatSync(fd);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error('Usage storage unavailable');
}

export function usageDirectoryIdentity(fd: number): string {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Usage storage unavailable');
  return `${stat.dev}:${stat.ino}`;
}

/** Open every path component without following links; the callback owns a pinned directory. */
export function withUsageDirectory<T>(
  home: string,
  parts: readonly string[],
  callback: (fd: number) => T,
): T {
  if (!path.isAbsolute(home) || path.normalize(home) !== home)
    throw new Error('Usage storage unavailable');
  let fd = fs.openSync('/', dirFlags);
  try {
    for (const part of home.split('/').filter(Boolean)) {
      const next = openAt(fd, part, dirFlags);
      if (next < 0) {
        const componentName = name(part);
        const target = Buffer.alloc(1);
        if (native().symbols.readlinkat(fd, ptr(componentName), ptr(target), target.length) >= 0)
          throw new UsageHomeSymlinkError();
        throw new Error('Usage storage unavailable');
      }
      fs.closeSync(fd);
      fd = next;
    }
    if (fs.fstatSync(fd).uid !== process.getuid?.()) throw new Error('Usage storage unavailable');
    for (const part of parts) {
      if (!component(part)) throw new Error('Usage storage unavailable');
      let next = openAt(fd, part, dirFlags);
      if (next < 0 && errno() === 2) {
        const bytes = name(part);
        native().symbols.mkdirat(fd, ptr(bytes), 0o700);
        next = openAt(fd, part, dirFlags);
      }
      if (next < 0) throw new Error('Usage storage unavailable');
      try {
        verifyDirectory(next);
      } catch (error) {
        fs.closeSync(next);
        throw error;
      }
      fs.closeSync(fd);
      fd = next;
    }
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function withUsageChild<T>(
  parent: number,
  part: string,
  create: boolean,
  callback: (fd: number) => T,
): T | undefined {
  let fd = openAt(parent, part, dirFlags);
  if (fd < 0 && errno() === 2 && create) {
    const bytes = name(part);
    native().symbols.mkdirat(parent, ptr(bytes), 0o700);
    fd = openAt(parent, part, dirFlags);
  }
  if (fd < 0) {
    if (errno() === 2 && !create) return undefined;
    throw new Error('Usage storage unavailable');
  }
  try {
    verifyDirectory(fd);
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function renameUsageEntry(parent: number, source: string, destination: string): void {
  if (!component(source) || !component(destination)) throw new Error('Usage storage unavailable');
  const a = name(source);
  const b = name(destination);
  if (native().symbols.renameat(parent, ptr(a), parent, ptr(b)) !== 0)
    throw new Error('Usage storage unavailable');
}

/** Remove only recognized session artifacts, through the pinned retired directory. */
export function retireUsageDirectory(parent: number, part: string, depth = 0): void {
  if (depth > 3) throw new Error('Usage storage unavailable');
  withUsageChild(parent, part, false, (fd) => {
    const dot = name('.');
    const duplicate = native().symbols.openat(fd, ptr(dot), dirFlags | closeOnExec, 0);
    if (duplicate < 0) throw new Error('Usage storage unavailable');
    const directory = native().symbols.fdopendir(duplicate);
    if (!directory) {
      fs.closeSync(duplicate);
      throw new Error('Usage storage unavailable');
    }
    const entries: string[] = [];
    try {
      for (;;) {
        const entry = native().symbols.readdir(directory);
        if (!entry) break;
        const start = darwin ? 21 : 19;
        const bytes: number[] = [];
        for (let i = 0; i < 256; i++) {
          const byte = read.u8(entry, start + i);
          if (byte === 0) break;
          bytes.push(byte);
        }
        const value = Buffer.from(bytes).toString('utf8');
        if (value === '.' || value === '..') continue;
        if (entries.length >= 512 || !component(value))
          throw new Error('Usage storage unavailable');
        entries.push(value);
      }
    } finally {
      native().symbols.closedir(directory);
    }
    for (const entry of entries) {
      if (
        /^(owner\.json|claude\.json|wait\.json|\.usage\.[A-Za-z0-9]+|\.tmp-[0-9a-f]{32})$/.test(
          entry,
        )
      )
        removeUsageFile(fd, entry);
      else if (
        entry === '.writer-lock' ||
        /^\.writer-retired\.[A-Za-z0-9]+$/.test(entry) ||
        (entry === 'lock' && part.startsWith('.writer-retired.'))
      )
        retireUsageDirectory(fd, entry, depth + 1);
      else if (/^(owner-[0-9a-f]{64}|\.(five|seven)_[0-9.eE+-]+_(none|[0-9]+)_[0-9]+)$/.test(entry))
        removeUsageFile(fd, entry, true);
      else throw new Error('Usage storage unavailable');
    }
  });
  removeUsageFile(parent, part, true);
}

export function withUsageLock<T>(dir: number, key: string, callback: () => T): T {
  const lockName = `.lock-${key}`;
  let fd = openAt(
    dir,
    lockName,
    c.O_RDWR | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW | c.O_NONBLOCK,
    0o600,
  );
  if (fd >= 0) {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  } else if (errno() === 17) {
    const deadline = performance.now() + 2000;
    do {
      fd = openAt(dir, lockName, c.O_RDWR | c.O_NOFOLLOW | c.O_NONBLOCK);
      if (fd >= 0) {
        const mode = fs.fstatSync(fd).mode & 0o777;
        if (mode === 0o600) break;
        fs.closeSync(fd);
        fd = -1;
      } else if (errno() !== 13) break;
      Atomics.wait(sleep, 0, 0, 10);
    } while (performance.now() < deadline);
  }
  if (fd < 0) throw new Error('Usage storage unavailable');
  let locked = false;
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new Error('Usage storage unavailable');
    const deadline = performance.now() + 2000;
    do {
      if (native().symbols.flock(fd, 2 | 4) === 0) {
        locked = true;
        break;
      }
      Atomics.wait(sleep, 0, 0, 10);
    } while (performance.now() < deadline);
    if (!locked) throw new Error('Usage storage unavailable');
    return callback();
  } finally {
    if (locked) native().symbols.flock(fd, 8);
    fs.closeSync(fd);
  }
}

/** Read no more than the limit, and never open a link, device, FIFO or other-user file. */
export function readUsageFile(dir: number, file: string, max: number): Buffer | undefined {
  const fd = openAt(dir, file, readFlags);
  if (fd < 0) {
    if (errno() === 2) return undefined;
    throw new Error('Usage storage unavailable');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > max
    )
      throw new Error('Usage storage unavailable');
    const output = Buffer.alloc(max + 1);
    let count = 0;
    while (count <= max) {
      const got = fs.readSync(fd, output, count, output.length - count, count);
      if (!got) break;
      count += got;
    }
    if (count > max) throw new Error('Usage storage unavailable');
    return output.subarray(0, count);
  } finally {
    fs.closeSync(fd);
  }
}

export function removeUsageFile(dir: number, file: string, directory = false): void {
  if (!component(file)) throw new Error('Usage storage unavailable');
  const bytes = name(file);
  if (
    native().symbols.unlinkat(dir, ptr(bytes), directory ? (darwin ? 0x80 : 0x200) : 0) !== 0 &&
    errno() !== 2
  )
    throw new Error('Usage storage unavailable');
}

export function writeUsageFile(dir: number, file: string, data: Uint8Array, once = false): void {
  if (!component(file)) throw new Error('Usage storage unavailable');
  const temporary = `.tmp-${randomBytes(16).toString('hex')}`;
  const fd = openAt(dir, temporary, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 0o600);
  if (fd < 0) throw new Error('Usage storage unavailable');
  const src = name(temporary);
  const dest = name(file);
  try {
    try {
      // Darwin's openat is variadic. Set permissions on the empty exclusive
      // descriptor before placing any observation or key bytes in it.
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const result = once
      ? native().symbols.linkat(dir, ptr(src), dir, ptr(dest), 0)
      : native().symbols.renameat(dir, ptr(src), dir, ptr(dest));
    if (result !== 0) throw new Error('Usage storage unavailable');
    fs.fsyncSync(dir);
  } finally {
    removeUsageFile(dir, temporary);
  }
}

/** A corrupt or linked existing key is never replaced. */
export function usageKey(home: string, expectedRoot?: string): Buffer {
  return withUsageDirectory(home, ['profile-usage'], (dir) =>
    withUsageLock(dir, 'account-key', () => {
      if (expectedRoot !== undefined && usageDirectoryIdentity(dir) !== expectedRoot)
        throw new Error('Usage key unavailable');
      const existing = readUsageFile(dir, 'account-key', 32);
      if (existing) {
        if (existing.length !== 32) throw new Error('Usage key unavailable');
        return existing;
      }
      const key = randomBytes(32);
      writeUsageFile(dir, 'account-key', key, true);
      return key;
    }),
  );
}

/** Raw identity is used only at this decode boundary and is never persisted. */
export function usageFingerprint(
  key: Uint8Array,
  provider: 'claude' | 'codex',
  id: string,
): string {
  return createHmac('sha256', key)
    .update(`remi-profile-usage\0${provider}\0`, 'utf8')
    .update(id, 'utf8')
    .digest('hex');
}
