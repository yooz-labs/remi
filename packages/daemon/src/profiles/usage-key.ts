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
  const directoryOpen = { args: [FFIType.i32], returns: FFIType.ptr } as const;
  const directoryRead = { args: [FFIType.ptr], returns: FFIType.ptr } as const;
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
    // Intel macOS needs the explicit inode64 symbols for the modern dirent layout.
    ...(darwin && process.arch === 'x64'
      ? { fdopendir$INODE64: directoryOpen, readdir$INODE64: directoryRead }
      : { fdopendir: directoryOpen, readdir: directoryRead }),
    closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
    memset: { args: [FFIType.ptr, FFIType.i32, FFIType.u64], returns: FFIType.ptr },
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
const errnoPointer = () => {
  const symbols = native().symbols;
  return ('__error' in symbols ? symbols.__error() : symbols.__errno_location()) as ReturnType<
    typeof ptr
  >;
};
const errno = (): number => read.i32(errnoPointer());
function openAt(dir: number, part: string, flags: number, mode = 0): number {
  if (!component(part)) throw new Error('Usage storage unavailable');
  const bytes = name(part);
  return native().symbols.openat(dir, ptr(bytes), flags | closeOnExec, mode);
}
function verifyDirectory(fd: number, privateMode: boolean): void {
  const stat = fs.fstatSync(fd);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (privateMode ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o022) !== 0)
  )
    throw new Error('Usage storage unavailable');
}

export function usageDirectoryIdentity(fd: number): string {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Usage storage unavailable');
  return `${stat.dev}:${stat.ino}`;
}

function openUsageHome(home: string): number | undefined {
  if (!path.isAbsolute(home) || path.normalize(home) !== home)
    throw new Error('Usage storage unavailable');
  let fd = fs.openSync('/', dirFlags);
  try {
    for (const part of home.split('/').filter(Boolean)) {
      const next = openAt(fd, part, dirFlags);
      if (next < 0) {
        if (errno() === 2) return undefined;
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
    const result = fd;
    fd = -1;
    return result;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

export function openUsageSweepHome(home: string): number | undefined {
  const fd = openUsageHome(home);
  if (fd === undefined) return;
  try {
    verifyDirectory(fd, false);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Open every path component without following links; the callback owns a pinned directory. */
export function withUsageDirectory<T>(
  home: string,
  parts: readonly string[],
  callback: (fd: number) => T,
): T;
export function withUsageDirectory<T>(
  home: string,
  parts: readonly string[],
  callback: (fd: number) => T,
  create: boolean,
): T | undefined;
export function withUsageDirectory<T>(
  home: string,
  parts: readonly string[],
  callback: (fd: number) => T,
  create = true,
): T | undefined {
  let fd = openUsageHome(home);
  if (fd === undefined) {
    if (!create) return;
    throw new Error('Usage storage unavailable');
  }
  try {
    for (const part of parts) {
      const next = openUsageChild(fd, part, create);
      if (next === undefined) return;
      fs.closeSync(fd);
      fd = next;
    }
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function openUsageChild(
  parent: number,
  part: string,
  create: boolean,
  privateMode = true,
): number | undefined {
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
    verifyDirectory(fd, privateMode);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function withUsageChild<T>(
  parent: number,
  part: string,
  create: boolean,
  callback: (fd: number) => T,
  privateMode = true,
): T | undefined {
  const fd = openUsageChild(parent, part, create, privateMode);
  if (fd === undefined) return;
  try {
    return callback(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function makeUsageDirectory(parent: number, part: string): void {
  if (!component(part)) throw new Error('Usage storage unavailable');
  const bytes = name(part);
  if (native().symbols.mkdirat(parent, ptr(bytes), 0o700) !== 0)
    throw new Error('Usage storage unavailable');
}

/** Return false if the source disappeared. */
export function renameUsageEntry(parent: number, source: string, destination: string): boolean {
  if (!component(source) || !component(destination)) throw new Error('Usage storage unavailable');
  const a = name(source);
  const b = name(destination);
  if (native().symbols.renameat(parent, ptr(a), parent, ptr(b)) === 0) return true;
  if (errno() === 2) return false;
  throw new Error('Usage storage unavailable');
}

/** Stream raw entries, including dot entries, through an independent directory cursor. */
export function* usageDirectoryEntries(fd: number): Generator<string, void> {
  const dot = name('.');
  const symbols = native().symbols;
  const openDirectory =
    'fdopendir$INODE64' in symbols ? symbols.fdopendir$INODE64 : symbols.fdopendir;
  const readDirectory = 'readdir$INODE64' in symbols ? symbols.readdir$INODE64 : symbols.readdir;
  const duplicate = symbols.openat(fd, ptr(dot), dirFlags | closeOnExec, 0);
  if (duplicate < 0) throw new Error('Usage storage unavailable');
  const directory = openDirectory(duplicate);
  if (!directory) {
    fs.closeSync(duplicate);
    throw new Error('Usage storage unavailable');
  }
  const errnoAddress = errnoPointer();
  try {
    for (;;) {
      symbols.memset(errnoAddress, 0, 4);
      const entry = readDirectory(directory);
      if (!entry) {
        if (read.i32(errnoAddress) !== 0) throw new Error('Usage directory scan failed');
        return;
      }
      // Darwin's inode64 dirent uses offset 21 for d_name. Linux uses offset 19.
      const start = darwin ? 21 : 19;
      let value = '';
      for (let i = 0; i < 256; i++) {
        const byte = read.u8(entry, start + i);
        if (byte === 0) break;
        value += String.fromCharCode(byte);
      }
      yield value;
    }
  } finally {
    symbols.closedir(directory);
  }
}

export function usageChildMatches(parent: number, part: string, fd: number): boolean {
  return (
    withUsageChild(parent, part, false, (child) => {
      if (usageDirectoryIdentity(child) !== usageDirectoryIdentity(fd))
        throw new Error('Usage directory changed');
      return true;
    }) ?? false
  );
}

type Artifact =
  | { name: string; identity: string }
  | { name: string; identity: string; children: Artifact[] };

function fileStat(fd: number, privateMode: boolean) {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.uid !== BigInt(process.getuid?.() ?? -1) ||
    (privateMode ? (stat.mode & 0o7777n) !== 0o600n : (stat.mode & 0o022n) !== 0n)
  )
    throw new Error('Usage storage unavailable');
  return stat;
}

function fileIdentity(parent: number, part: string): string | undefined {
  const fd = openAt(parent, part, readFlags);
  if (fd < 0) {
    if (errno() === 2) return;
    throw new Error('Usage storage unavailable');
  }
  try {
    const stat = fileStat(fd, false);
    return `${stat.dev}:${stat.ino}`;
  } finally {
    fs.closeSync(fd);
  }
}

const usageTemporary = /^\.usage\.[A-Za-z0-9]+$/;
const rootFile = /^(owner\.json|claude\.json|wait\.json|\.tmp-[0-9a-f]{32})$/;
const emptyArtifact = /^(owner-[0-9a-f]{64}|\.(five|seven)_[0-9.eE+-]+_(none|[0-9]+)_[0-9]+)$/;
const retiredWriter = /^\.writer-retired\.[A-Za-z0-9]+$/;

type ArtifactDirectory = 'session' | 'retired writer' | 'writer lock' | 'empty';

function artifactDirectory(kind: ArtifactDirectory, entry: string): ArtifactDirectory | undefined {
  if (kind === 'session') {
    if (entry === '.writer-lock') return 'writer lock';
    if (retiredWriter.test(entry)) return 'retired writer';
    if (emptyArtifact.test(entry)) return 'empty';
  }
  if (kind === 'retired writer' && entry === 'lock') return 'writer lock';
}

function inspectArtifacts(
  fd: number,
  kind: ArtifactDirectory,
  budget: { remaining: number },
  depth = 0,
): Artifact[] {
  if (depth > 3) throw new Error('Usage directory depth exceeded');
  const artifacts: Artifact[] = [];
  for (const entry of usageDirectoryEntries(fd)) {
    if (entry === '.' || entry === '..') continue;
    if (--budget.remaining < 0) throw new Error('Usage directory entry budget exceeded');
    const childKind = artifactDirectory(kind, entry);
    if (childKind) {
      const child = withUsageChild(fd, entry, false, (directory) => ({
        name: entry,
        identity: usageDirectoryIdentity(directory),
        children: inspectArtifacts(directory, childKind, budget, depth + 1),
      }));
      if (child) artifacts.push(child);
    } else if (
      (kind === 'session' && rootFile.test(entry)) ||
      ((kind === 'session' || kind === 'writer lock') && usageTemporary.test(entry))
    ) {
      const identity = fileIdentity(fd, entry);
      if (identity) artifacts.push({ name: entry, identity });
    } else {
      throw new Error('Unexpected usage session artifact');
    }
  }
  return artifacts;
}

function removeArtifacts(fd: number, artifacts: Artifact[]): void {
  for (const artifact of artifacts) {
    if ('children' in artifact) {
      withUsageChild(fd, artifact.name, false, (child) => {
        if (usageDirectoryIdentity(child) !== artifact.identity)
          throw new Error('Usage directory changed');
        removeArtifacts(child, artifact.children);
        if (usageChildMatches(fd, artifact.name, child)) removeUsageFile(fd, artifact.name, true);
      });
    } else {
      const identity = fileIdentity(fd, artifact.name);
      if (identity === undefined) continue;
      if (identity !== artifact.identity) throw new Error('Usage file changed');
      removeUsageFile(fd, artifact.name);
    }
  }
}

/** Validate the whole tree before moving or deleting it. The caller holds the session lock. */
export function retireUsageDirectory(
  parent: number,
  part: string,
  fd: number,
  destination = part,
): void {
  const artifacts = inspectArtifacts(fd, 'session', { remaining: 512 });
  if (!usageChildMatches(parent, part, fd)) return;
  if (destination !== part && !renameUsageEntry(parent, part, destination)) return;
  if (!usageChildMatches(parent, destination, fd)) return;
  removeArtifacts(fd, artifacts);
  if (usageChildMatches(parent, destination, fd)) removeUsageFile(parent, destination, true);
}

type LockOptions = { nonblocking?: boolean; existing?: boolean };

export function withUsageLock<T>(dir: number, key: string, callback: () => T): T;
export function withUsageLock<T>(
  dir: number,
  key: string,
  callback: () => T,
  options: LockOptions,
): T | undefined;
export function withUsageLock<T>(
  dir: number,
  key: string,
  callback: () => T,
  options: LockOptions = {},
): T | undefined {
  const lockName = `.lock-${key}`;
  const flags = c.O_RDWR | c.O_NOFOLLOW | c.O_NONBLOCK;
  let fd = options.existing ? -1 : openAt(dir, lockName, flags | c.O_CREAT | c.O_EXCL, 0o600);
  if (fd >= 0) {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  } else if (options.existing || errno() === 17) {
    const deadline = performance.now() + 2000;
    do {
      fd = openAt(dir, lockName, flags);
      if (fd >= 0) {
        const mode = fs.fstatSync(fd).mode & 0o777;
        if (mode === 0o600 || options.nonblocking) break;
        fs.closeSync(fd);
        fd = -1;
      } else {
        const code = errno();
        if (code === 2 && (options.existing || options.nonblocking)) return;
        if (code !== 13 || options.nonblocking) break;
      }
      Atomics.wait(sleep, 0, 0, 10);
    } while (performance.now() < deadline);
  }
  if (fd < 0) throw new Error('Usage storage unavailable');
  let locked = false;
  try {
    fileStat(fd, true);
    const deadline = performance.now() + 2000;
    do {
      if (native().symbols.flock(fd, 2 | 4) === 0) {
        locked = true;
        break;
      }
      if (options.nonblocking) {
        if (errno() === (darwin ? 35 : 11)) return;
        throw new Error('Usage lock unavailable');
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

/** Bounded no-follow read and metadata from the same descriptor. */
export function readUsageFileDetails(
  dir: number,
  file: string,
  max: number,
  privateMode = true,
): { data: Buffer; mtimeMs: number } | undefined {
  const fd = openAt(dir, file, readFlags);
  if (fd < 0) {
    if (errno() === 2) return undefined;
    throw new Error('Usage storage unavailable');
  }
  try {
    const stat = fileStat(fd, privateMode);
    if (stat.size > max) throw new Error('Usage storage unavailable');
    const output = Buffer.alloc(max + 1);
    let count = 0;
    while (count <= max) {
      const got = fs.readSync(fd, output, count, output.length - count, count);
      if (!got) break;
      count += got;
    }
    const after = fileStat(fd, privateMode);
    if (
      count > max ||
      stat.size !== BigInt(count) ||
      stat.mtimeNs !== after.mtimeNs ||
      stat.ctimeNs !== after.ctimeNs
    )
      throw new Error('Usage file changed');
    return { data: output.subarray(0, count), mtimeMs: Number(stat.mtimeMs) };
  } finally {
    fs.closeSync(fd);
  }
}

export function readUsageFile(dir: number, file: string, max: number): Buffer | undefined {
  return readUsageFileDetails(dir, file, max)?.data;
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
