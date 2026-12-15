/**
 * The hub's private runtime directory for interactive subagents (M1): the `0600` Unix socket,
 * the per-parent credential files and the per-launch MCP descriptors.
 *
 * Every directory is created `0700` and then verified with `lstat` (a directory, not a link,
 * owned by this user, no group or other bit), and every file is created exclusively with
 * `O_NOFOLLOW` at mode `0600` and verified through its descriptor. A check that fails refuses:
 * nothing is chmod-ed into shape, because a directory someone else could write is not one this
 * hub may trust. All of this protects against other users and against accidental inheritance;
 * a process running as the same user can still read these files (the same-user trust model of
 * `auth/capability-token.ts`).
 */

import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export class UntrustedRuntimeDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UntrustedRuntimeDirError';
  }
}

/** A Unix socket path must fit `sun_path` (104 bytes on macOS, with its NUL). */
export const MAX_SOCKET_PATH = 100;
const CREDENTIAL_HEADER = 'remi-subagent-credential/1';
const CREDENTIAL_BYTES = 32;

function uid(): number {
  const id = process.getuid?.();
  if (id === undefined) throw new UntrustedRuntimeDirError('cannot tell which user runs remi');
  return id;
}

/** Create (if needed) and verify a private directory; returns its path. */
export function ensurePrivateDir(dir: string): string {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  verifyPrivateDir(dir);
  return dir;
}

export function verifyPrivateDir(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new UntrustedRuntimeDirError('the subagent runtime path is not a plain directory');
  }
  if (stat.uid !== uid()) {
    throw new UntrustedRuntimeDirError('the subagent runtime directory is not owned by this user');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new UntrustedRuntimeDirError('the subagent runtime directory is open to other users');
  }
}

export interface RuntimeLayout {
  readonly dir: string;
  readonly socketPath: string;
  readonly credentialDir: string;
  readonly launchDir: string;
}

/**
 * Lay out the runtime directory for one hub process. `epoch` (random per hub boot) names the
 * socket, so a stale socket from an earlier hub is never reused. Falls back to a per-user
 * directory under `/tmp` when the home-based socket path would not fit.
 */
export function prepareRuntimeLayout(remiHome: string, epoch: string): RuntimeLayout {
  const preferred = ensurePrivateDir(path.join(remiHome, 'subagents'));
  const socketName = `hub-${epoch.slice(0, 12)}.sock`;
  // One directory per remi home, so two homes (a test hub and the real one) never share or
  // sweep each other's files.
  const dir =
    path.join(preferred, socketName).length <= MAX_SOCKET_PATH
      ? preferred
      : path.join(
          '/tmp',
          `remi-sa-${uid()}-${createHash('sha256').update(path.resolve(remiHome)).digest('hex').slice(0, 12)}`,
        );
  ensurePrivateDir(dir);
  const credentialDir = ensurePrivateDir(path.join(dir, 'credentials'));
  const launchDir = ensurePrivateDir(path.join(dir, 'launch'));
  const socketPath = path.join(dir, socketName);
  if (socketPath.length > MAX_SOCKET_PATH) {
    throw new UntrustedRuntimeDirError('the subagent socket path is too long');
  }
  return { dir, socketPath, credentialDir, launchDir };
}

/** Remove what an earlier hub left (sockets, credentials, descriptors); a restart revokes all. */
export function sweepRuntimeLayout(layout: RuntimeLayout, keepSocket?: string): void {
  for (const dir of [layout.credentialDir, layout.launchDir]) {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
  }
  for (const name of fs.readdirSync(layout.dir)) {
    const full = path.join(layout.dir, name);
    if (/^hub-[A-Za-z0-9_-]{12}\.sock$/.test(name) && full !== keepSocket) {
      fs.rmSync(full, { force: true });
    }
  }
}

/** Write `contents` to a new file, exclusively, never through a link, mode 0600. */
export function writePrivateFile(file: string, contents: string): void {
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid() || (stat.mode & 0o077) !== 0) {
      throw new UntrustedRuntimeDirError('a private file was not created private');
    }
    fs.writeSync(fd, contents);
  } finally {
    fs.closeSync(fd);
  }
}

/** Read a private file through `O_NOFOLLOW`, refusing anything not owner-only and small. */
export function readPrivateFile(file: string, maxBytes = 4096): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid() || (stat.mode & 0o077) !== 0) {
      throw new UntrustedRuntimeDirError('the credential file is not private');
    }
    if (stat.size > maxBytes) throw new UntrustedRuntimeDirError('the credential file is too big');
    const buffer = Buffer.alloc(stat.size);
    fs.readSync(fd, buffer, 0, stat.size, 0);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export interface Credential {
  readonly id: string;
  readonly secret: Buffer;
}

/** Mint a credential: a public id and 32 random secret bytes. */
export function mintCredential(): Credential {
  return { id: randomBytes(12).toString('base64url'), secret: randomBytes(CREDENTIAL_BYTES) };
}

export function credentialFileText(credential: Credential): string {
  return `${CREDENTIAL_HEADER}\n${credential.id}\n${credential.secret.toString('base64url')}\n`;
}

export function parseCredentialFile(text: string): Credential | null {
  const [header, id, secret, ...rest] = text.split('\n');
  if (header !== CREDENTIAL_HEADER || !id || !secret || rest.some((l) => l.length > 0)) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]{16}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  const bytes = Buffer.from(secret, 'base64url');
  return bytes.length === CREDENTIAL_BYTES ? { id, secret: bytes } : null;
}
