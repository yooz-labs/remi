/**
 * SessionStore - Persistent JSON storage for session metadata.
 *
 * Stores session records at ~/.remi/sessions.json so that
 * `remi --resume` can look up Claude session IDs across process restarts.
 *
 * Sessions track the remi wrapper PID so that stale "running" entries
 * (from crashed/killed processes) can be detected and auto-cleaned.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_HARNESS, errorToString, identityFromClaudeId, isHarnessId } from '@remi/shared';
import type { HarnessId, SessionIdentity, UUID } from '@remi/shared';
import { normalizeProjectPath } from '../cli/path-resolver.ts';
import { remiHome } from '../config/remi-home.ts';
import { HARNESS_LAUNCH, type HarnessLaunchRow, launchRow } from '../harness/registry.ts';
import {
  InterprocessFileLockError,
  withInterprocessFileLock,
} from '../storage/interprocess-file-lock.ts';
export {
  withInterprocessFileLock,
  InterprocessFileLockError,
  SessionStoreLockError,
} from '../storage/interprocess-file-lock.ts';
import { isProcessAlive } from './process-alive.ts';
import { SessionProfilesFile } from './session-profiles-file.ts';
import { shellQuote } from './shell-quote.ts';

export interface StoredSession {
  remiSessionId: UUID;
  /**
   * For a Claude record this column is the single source of the harness
   * identity (ADR 0032); `harness` and `harnessSessionId` are never consulted
   * for Claude.
   */
  claudeSessionId: string | null;
  projectPath: string;
  port: number;
  pid: number | null;
  startedAt: string;
  exitedAt: string | null;
  exitCode: number | null;
  /**
   * The harness this record belongs to (#1162, ADR 0032). ABSENT on every
   * Claude record: nothing writes it today, and absence means Claude, so an
   * older daemon that rewrites this file loses nothing. Kept as a plain string,
   * not `HarnessId`, so a record naming a harness STRING this build does not
   * know still round-trips through a rewrite instead of being dropped or
   * rejected. A value that is not a string at all (number, object, array,
   * boolean, null) is treated as absent: it reads as Claude and is dropped on
   * the next rewrite. Read it through `SessionBindingStore.getIdentity`, which
   * interprets it.
   */
  harness?: string | undefined;
  /**
   * The harness's own session id (#1162, ADR 0032). Absent on every Claude
   * record, whose id is `claudeSessionId`. Round-tripped untouched; it is
   * meaningful only together with `harness`.
   */
  harnessSessionId?: string | null | undefined;
  profile?: string | undefined;
  profileSnapshot?: ProfileSnapshot | undefined;
}

export interface ProfileSnapshot {
  revision: string;
  label?: string;
  claudeDir?: string;
  codexDir?: string;
  claudeExpects?: string;
  codexExpects?: string;
}

interface SessionsFile {
  version: 1;
  sessions: StoredSession[];
}

const REMI_DIR = remiHome();
const SESSIONS_FILE = path.join(REMI_DIR, 'sessions.json');
const MAX_SESSIONS = 100;
const STALE_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export class MalformedSessionStoreError extends Error {
  constructor(filePath: string, reason: string) {
    super(`Malformed session store ${filePath}: ${reason}`);
    this.name = 'MalformedSessionStoreError';
  }
}

export class AmbiguousSessionIdentityError extends Error {
  /** 'Remi', 'Claude', or a non-Claude harness id ('codex'). */
  readonly identity: string;
  readonly value: string;
  readonly matchCount: number;

  constructor(identity: string, value: string, matchCount: number) {
    super(
      // A Claude or remi id is random throughout, so its first eight characters name it; a
      // non-Claude harness id (a Codex thread, a UUIDv7) starts with a timestamp, so its last do.
      `Ambiguous ${identity} session ID ${identity === 'Claude' || identity === 'Remi' ? value.slice(0, 8) : value.slice(-8)}: ${matchCount} records; refusing to choose one`,
    );
    this.name = 'AmbiguousSessionIdentityError';
    this.identity = identity;
    this.value = value;
    this.matchCount = matchCount;
  }
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The harness a stored record belongs to: absence means Claude (ADR 0032), so
 * a record with no `harness` and one naming `claude` read the same. An
 * unrecognized string is returned as is, never coerced to Claude.
 */
export function storedHarness(session: Pick<StoredSession, 'harness'>): string {
  return session.harness ?? DEFAULT_HARNESS;
}

/** True for a Claude record (no `harness`, or `claude`). */
export function isClaudeRecord(session: Pick<StoredSession, 'harness'>): boolean {
  return storedHarness(session) === DEFAULT_HARNESS;
}

/**
 * The harness-neutral identity of a stored record (ADR 0032, #1179): a Claude
 * record's is derived from `claudeSessionId` alone, so the two cannot differ;
 * another known harness reports its stored `harnessSessionId`, or null before it
 * has one. Null for a harness this build does not know, never a guess.
 */
export function identityOfRecord(stored: StoredSession): SessionIdentity | null {
  if (stored.harness === undefined) return identityFromClaudeId(stored.claudeSessionId);
  if (!isHarnessId(stored.harness)) return null;
  if (stored.harness === 'claude') return identityFromClaudeId(stored.claudeSessionId);
  return { harness: stored.harness, harnessSessionId: stored.harnessSessionId ?? null };
}

function parseStoredSession(value: unknown, index: number, filePath: string): StoredSession {
  if (!isRecord(value)) {
    throw new MalformedSessionStoreError(filePath, `session ${index} is not an object`);
  }

  const pid = value['pid'];
  const parsed: StoredSession = {
    remiSessionId: value['remiSessionId'] as UUID,
    claudeSessionId: value['claudeSessionId'] as string | null,
    projectPath: value['projectPath'] as string,
    port: value['port'] as number,
    pid: pid === undefined ? null : (pid as number | null),
    startedAt: value['startedAt'] as string,
    exitedAt: value['exitedAt'] as string | null,
    exitCode: value['exitCode'] as number | null,
  };

  const validPid = parsed.pid === null || (Number.isInteger(parsed.pid) && parsed.pid >= 0);
  const validExitCode = parsed.exitCode === null || typeof parsed.exitCode === 'number';
  const valid =
    typeof parsed.remiSessionId === 'string' &&
    (parsed.claudeSessionId === null || typeof parsed.claudeSessionId === 'string') &&
    typeof parsed.projectPath === 'string' &&
    Number.isFinite(parsed.port) &&
    validPid &&
    typeof parsed.startedAt === 'string' &&
    (parsed.exitedAt === null || typeof parsed.exitedAt === 'string') &&
    validExitCode;

  if (!valid) {
    throw new MalformedSessionStoreError(filePath, `session ${index} has invalid fields`);
  }

  // Harness identity (#1162). parseStoredSession rebuilds each record from the
  // keys it knows, so any key it does not copy here is dropped on the next
  // rewrite by whichever daemon writes. Copy these two when they are
  // well-typed; ignore them otherwise rather than throw, because one bad
  // optional field must not make the whole file unreadable. A key is only set
  // when present, so a legacy record stays an eight-key object.
  const harness = value['harness'];
  if (typeof harness === 'string') {
    parsed.harness = harness;
  }
  const harnessSessionId = value['harnessSessionId'];
  if (typeof harnessSessionId === 'string' || harnessSessionId === null) {
    parsed.harnessSessionId = harnessSessionId;
  }
  if (typeof value['profile'] === 'string') parsed.profile = value['profile'];
  const snapshot = value['profileSnapshot'];
  if (isRecord(snapshot) && typeof snapshot['revision'] === 'string') {
    const result: ProfileSnapshot = { revision: snapshot['revision'] };
    for (const key of [
      'label',
      'claudeDir',
      'codexDir',
      'claudeExpects',
      'codexExpects',
    ] as const) {
      if (typeof snapshot[key] === 'string') result[key] = snapshot[key];
    }
    parsed.profileSnapshot = result;
  }
  return parsed;
}

function assertUniqueSessionIdentities(sessions: readonly StoredSession[]): void {
  const remiIds = new Map<string, number>();
  const activeClaudeIds = new Map<string, number>();
  // Two simultaneous active owners of one non-Claude (harness, id) pair are as
  // unsafe as two of a Claude id: an answer or a resume could reach either.
  const activeHarnessIds = new Map<string, { harness: string; id: string; count: number }>();

  for (const session of sessions) {
    remiIds.set(session.remiSessionId, (remiIds.get(session.remiSessionId) ?? 0) + 1);

    if (
      !isClaudeRecord(session) &&
      typeof session.harnessSessionId === 'string' &&
      session.exitedAt === null
    ) {
      const key = `${storedHarness(session)}\0${session.harnessSessionId}`;
      const entry = activeHarnessIds.get(key) ?? {
        harness: storedHarness(session),
        id: session.harnessSessionId,
        count: 0,
      };
      entry.count += 1;
      activeHarnessIds.set(key, entry);
    }

    // A resumed Claude transcript legitimately has one exited historical Remi
    // row and one current active row. Only simultaneous active owners are an
    // unsafe ambiguity; findByClaudeSessionId handles the historical case.
    if (session.claudeSessionId !== null && session.exitedAt === null) {
      activeClaudeIds.set(
        session.claudeSessionId,
        (activeClaudeIds.get(session.claudeSessionId) ?? 0) + 1,
      );
    }
  }

  for (const [remiSessionId, count] of remiIds) {
    if (count > 1) {
      throw new AmbiguousSessionIdentityError('Remi', remiSessionId, count);
    }
  }
  for (const [claudeSessionId, count] of activeClaudeIds) {
    if (count > 1) {
      throw new AmbiguousSessionIdentityError('Claude', claudeSessionId, count);
    }
  }
  for (const { harness, id, count } of activeHarnessIds.values()) {
    if (count > 1) {
      throw new AmbiguousSessionIdentityError(harness, id, count);
    }
  }
}

function selectSessionMatch(
  matches: readonly StoredSession[],
  identity: string,
  sessionId: string,
): StoredSession | null {
  if (matches.length <= 1) return matches[0] ?? null;

  // A normal `--resume` creates a new active Remi row for the same harness
  // session while retaining the exited historical row. Prefer the single
  // active owner; multiple active owners remain an unsafe ambiguity.
  const active = matches.filter((session) => session.exitedAt === null);
  if (active.length === 1) return active[0] ?? null;

  throw new AmbiguousSessionIdentityError(identity, sessionId, matches.length);
}

function selectClaudeSessionMatch(
  matches: readonly StoredSession[],
  claudeSessionId: string,
): StoredSession | null {
  return selectSessionMatch(matches, 'Claude', claudeSessionId);
}

/**
 * A resume query named a session that ran under another harness (#1176).
 * `message` is what the CLI prints before exiting 1. For a record that has a
 * session id and a launch row (`HARNESS_LAUNCH`) it names the command that
 * resumes it, such as `remi codex resume <thread id>` (#1177), with the whole
 * id; every other record gets no pointer, because this build has no command for
 * it.
 */
export class SessionHarnessMismatchError extends Error {
  constructor(session: StoredSession, table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH) {
    const harness = storedHarness(session);
    const row = launchRow(harness, table);
    const resumeHint =
      row?.resume.argument && session.harnessSessionId
        ? `remi ${row.subcommand} ${row.resume.argument} ${shellQuote(session.harnessSessionId)}`
        : null;
    super(
      resumeHint
        ? `this session ran under ${harness}; resume it with \`${resumeHint}\``
        : `this session ran under ${harness}; this build cannot resume it`,
    );
    this.name = 'SessionHarnessMismatchError';
  }
}

/**
 * Resolve a CLI resume query without ever choosing the first ambiguous row.
 *
 * `opts.harness` is the harness the caller resumes; only `claude` (`remi --resume`) has a caller
 * (#1179 removed the branch that matched another harness's own session id: `remi --sessions`
 * prints the whole resume command, and `remi codex resume <thread id>` takes a whole thread id,
 * so nothing resolves a Codex record by remi id or prefix). An exact or prefix Remi id that
 * names a record of another harness throws `SessionHarnessMismatchError`, so a Codex session is
 * never resumed as a Claude one. The fallback matches `claudeSessionId` of Claude records only,
 * so a non-Claude record can never be found by a Claude id. Without `opts.harness` a Remi id
 * resolves whatever the record's harness.
 */
export function resolveStoredSession(
  sessions: readonly StoredSession[],
  query: string,
  opts: { readonly harness?: 'claude' } = {},
): StoredSession | null {
  const { harness } = opts;
  // The type already refuses another harness; a cast around it must not get a Claude record back.
  if (harness !== undefined && harness !== DEFAULT_HARNESS) {
    throw new Error(`resolveStoredSession resolves ${DEFAULT_HARNESS} sessions only`);
  }
  const checked = (session: StoredSession | null): StoredSession | null => {
    if (session && harness !== undefined && storedHarness(session) !== harness) {
      throw new SessionHarnessMismatchError(session);
    }
    return session;
  };

  const exactRemi = sessions.filter((session) => session.remiSessionId === query);
  if (exactRemi.length > 1) {
    throw new AmbiguousSessionIdentityError('Remi', query, exactRemi.length);
  }
  if (exactRemi.length === 1) return checked(exactRemi[0] ?? null);

  const prefixRemi = sessions.filter((session) => session.remiSessionId.startsWith(query));
  if (prefixRemi.length > 1) {
    throw new AmbiguousSessionIdentityError('Remi', query, prefixRemi.length);
  }
  if (prefixRemi.length === 1) return checked(prefixRemi[0] ?? null);

  return selectClaudeSessionMatch(
    sessions.filter((session) => isClaudeRecord(session) && session.claudeSessionId === query),
    query,
  );
}

export class SessionStore {
  private filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? SESSIONS_FILE;
  }

  /** Ensure the ~/.remi directory exists. */
  private ensureDir(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * Read sessions file, returning an empty list only when it is missing.
   * I/O errors (permissions, disk) are propagated so callers that
   * write back (purgeStale, save) do not overwrite with empty data. Malformed
   * JSON and invalid records are also errors: treating them as an empty store
   * would erase durable ownership evidence on the next write.
   */
  private read(): StoredSession[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw err;
    }

    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new MalformedSessionStoreError(this.filePath, 'file is not valid JSON');
    }

    if (!isRecord(data) || data['version'] !== 1 || !Array.isArray(data['sessions'])) {
      throw new MalformedSessionStoreError(
        this.filePath,
        'expected version 1 with a sessions array',
      );
    }

    return data['sessions'].map((value, index) => {
      const session = parseStoredSession(value, index, this.filePath);
      // Self-heal a tilde-form or otherwise unnormalized projectPath (#680):
      // every read re-normalizes so a legacy entry (or one written by an
      // older binary) becomes safe to `chdir`/compare against without a
      // dedicated migration. Mirrors SessionRegistryFile's persist-side fix
      // for #674; not written back to disk here, but any subsequent write()
      // (save/markExited/updateClaudeSessionId/purge) persists the fix.
      session.projectPath = normalizeProjectPath(session.projectPath);
      return session;
    });
  }

  /** Serialize one complete read-modify-write transaction across processes. */
  private withWriteLock<T>(operation: () => T): T {
    return withInterprocessFileLock(this.filePath, operation);
  }

  /**
   * Write sessions to file (atomic via tmp + rename).
   *
   * Callers hold the sibling lock for the complete read-modify-write
   * transaction. Atomic rename protects readers from torn JSON, but cannot
   * prevent two processes from overwriting each other's updates.
   */
  private write(
    sessions: StoredSession[],
    addition?: { id: string; profile: string; revision: string },
  ): void {
    this.ensureDir();
    const data: SessionsFile = { version: 1, sessions };
    // Per-writer-unique tmp path. A fixed `${filePath}.tmp` shared across
    // processes is a multi-writer race (#461): when two daemons in the same
    // ~/.remi write concurrently, both target the same tmp file and whichever
    // renames second hits ENOENT because the first already moved it away.
    // The pid scopes the tmp per process; the synchronous write+rename
    // serialize within a process, so the pid alone makes collisions impossible.
    const sidecar = new SessionProfilesFile(path.dirname(this.filePath));
    if (addition) sidecar.assertReadable();
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    try {
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      // Don't leave our tmp file behind if the rename fails.
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort cleanup; surface the original error
      }
      throw err;
    }
    sidecar.reconcile(
      sessions.map((s) => s.remiSessionId),
      addition,
    );
  }

  /**
   * Save or update a session record. Trims to MAX_SESSIONS. Normalizes
   * `projectPath` (expands `~`, resolves to absolute) before persisting, so a
   * caller passing a raw, unexpanded path never writes a malformed entry that
   * `--resume` would later `chdir` into (#680). Mirrors SessionRegistryFile's
   * `register()` fix for the live-sessions registry (#674).
   *
   * Returns the normalized record so a caller that mirrors it elsewhere (e.g.
   * `SessionBindingStore.preAssign` seeding `TranscriptIndex`) uses the same
   * normalized `projectPath` this store actually persisted, instead of
   * silently diverging from it (#680 review).
   */
  save(
    session: StoredSession,
    profileEntry?: { profile: string; revision: string },
  ): StoredSession {
    const normalized: StoredSession = {
      ...session,
      projectPath: normalizeProjectPath(session.projectPath),
    };
    return this.withWriteLock(() => {
      const sessions = this.read();
      assertUniqueSessionIdentities(sessions);
      const idx = sessions.findIndex((s) => s.remiSessionId === normalized.remiSessionId);
      const addition =
        idx < 0 && profileEntry ? { id: normalized.remiSessionId, ...profileEntry } : undefined;
      if (idx >= 0) {
        sessions[idx] = normalized;
      } else {
        sessions.push(normalized);
      }
      // Trim oldest exited sessions if over limit
      if (sessions.length > MAX_SESSIONS) {
        const exited = sessions.filter((s) => s.exitedAt !== null);
        exited.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
        const toRemove = sessions.length - MAX_SESSIONS;
        const removeIds = new Set(exited.slice(0, toRemove).map((s) => s.remiSessionId));
        const trimmed = sessions.filter((s) => !removeIds.has(s.remiSessionId));
        assertUniqueSessionIdentities(trimmed);
        this.write(trimmed, addition);
        return normalized;
      }
      assertUniqueSessionIdentities(sessions);
      this.write(sessions, addition);
      return normalized;
    });
  }

  /**
   * Purge stale sessions: mark dead "running" sessions as exited,
   * and remove exited sessions older than STALE_AGE_MS.
   * Returns whether changes were written and the (possibly updated) session list.
   *
   * Note: PID recycling could cause a false "alive" result for a stale session
   * whose PID was reused by an unrelated process. This is acceptable because
   * the 7-day age pruning will eventually clean it, and PID collisions for
   * short-lived CLI processes are rare in practice.
   */
  private doPurge(): { changed: boolean; sessions: StoredSession[] } {
    return this.withWriteLock(() => {
      const sessions = this.read();
      assertUniqueSessionIdentities(sessions);
      let changed = false;
      const now = Date.now();

      for (const s of sessions) {
        if (s.exitedAt !== null) continue;
        // No PID stored (legacy entry) or PID is dead: mark as exited
        if (s.pid === null || !isProcessAlive(s.pid)) {
          s.exitedAt = new Date().toISOString();
          s.exitCode = null;
          changed = true;
        }
      }

      // Remove exited sessions older than 7 days
      const before = sessions.length;
      const kept = sessions.filter((s) => {
        if (s.exitedAt === null) return true;
        const exitedTime = new Date(s.exitedAt).getTime();
        if (Number.isNaN(exitedTime)) return true; // keep entries with invalid dates
        return now - exitedTime < STALE_AGE_MS;
      });

      if (kept.length !== before) changed = true;

      if (changed) {
        assertUniqueSessionIdentities(kept);
        this.write(kept);
      }
      return { changed, sessions: kept };
    });
  }

  /** Purge stale sessions. Returns true if any changes were written. */
  purgeStale(): boolean {
    return this.doPurge().changed;
  }

  /** List all stored sessions, most recent first. Best-effort purge of stale entries. */
  list(): StoredSession[] {
    try {
      const { sessions } = this.doPurge();
      return sessions.sort((a, b) => (a.startedAt > b.startedAt ? -1 : 1));
    } catch (purgeErr) {
      if (!(purgeErr instanceof InterprocessFileLockError && purgeErr.retryable)) throw purgeErr;
      console.warn(`[sessions] Purge failed: ${errorToString(purgeErr)}`);
      return this.read().sort((a, b) => (a.startedAt > b.startedAt ? -1 : 1));
    }
  }

  /** All Claude records for transcript visibility, including historical rows, without purging. */
  listClaudeRecords(): StoredSession[] {
    return this.read().filter(isClaudeRecord);
  }

  /** Find a session by its Claude session ID. */
  findByClaudeSessionId(claudeSessionId: string): StoredSession | null {
    const sessions = this.read();
    // Claude records only: a record of another harness never answers to a
    // Claude id, whatever its `claudeSessionId` column holds (#1176).
    const matches = sessions.filter(
      (s) => isClaudeRecord(s) && s.claudeSessionId === claudeSessionId,
    );
    return selectClaudeSessionMatch(matches, claudeSessionId);
  }

  /**
   * The row a resume of this Claude session starts from (#1129). Every resume adds a row for the
   * same Claude session, so once a resumed session has ended there are several exited rows for one
   * id, and {@link findByClaudeSessionId} (right for its other callers) refuses to choose among
   * them. A resume must not dead-end on that, so here: one live row wins (the caller's held check
   * then refuses it), two live rows are still an unsafe ambiguity, and among exited rows the newest
   * names where the session last ran. Claude records only, like the lookup it parallels.
   */
  findResumableByClaudeSessionId(claudeSessionId: string): StoredSession | null {
    const matches = this.read().filter(
      (s) => isClaudeRecord(s) && s.claudeSessionId === claudeSessionId,
    );
    if (matches.length <= 1) return matches[0] ?? null;
    const live = matches.filter((s) => s.exitedAt === null);
    if (live.length === 1) return live[0] ?? null;
    if (live.length > 1) {
      throw new AmbiguousSessionIdentityError('Claude', claudeSessionId, matches.length);
    }
    // ISO-8601 UTC strings sort as text, which is how remi writes `startedAt`.
    return [...matches].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0] ?? null;
  }

  /** Find a session by its Remi session ID. */
  findByRemiSessionId(remiSessionId: UUID): StoredSession | null {
    const sessions = this.read();
    const matches = sessions.filter((s) => s.remiSessionId === remiSessionId);
    if (matches.length > 1) {
      throw new AmbiguousSessionIdentityError('Remi', remiSessionId, matches.length);
    }
    return matches[0] ?? null;
  }

  /**
   * Get the most recent session (by startedAt). With `harness`, the most
   * recent record of that harness (#1176): `remi --resume` asks for `claude`,
   * so a newer Codex session is not picked as the one to resume. Without it,
   * the newest record of any harness.
   */
  getMostRecent(harness?: HarnessId): StoredSession | null {
    const sessions = this.list();
    if (harness === undefined) return sessions[0] ?? null;
    return sessions.find((s) => storedHarness(s) === harness) ?? null;
  }

  /** Mark a session as exited. */
  markExited(remiSessionId: UUID, exitCode: number | null): void {
    this.withWriteLock(() => {
      const sessions = this.read();
      assertUniqueSessionIdentities(sessions);
      const session = sessions.find((s) => s.remiSessionId === remiSessionId);
      if (session) {
        session.exitedAt = new Date().toISOString();
        session.exitCode = exitCode;
        assertUniqueSessionIdentities(sessions);
        this.write(sessions);
      }
    });
  }

  /**
   * Update the Claude session ID (extracted from transcript after startup).
   * Returns the updated record (already in memory from the read-modify-write) so
   * callers that mirror the binding elsewhere don't need a second disk read — a
   * separate read could race a concurrent purgeStale() and observe a null record
   * mid-rotation (#577). Returns null when no record exists (a no-op, as before).
   * Throws for a record of another harness: its identity is not a Claude id.
   */
  updateClaudeSessionId(remiSessionId: UUID, claudeSessionId: string): StoredSession | null {
    return this.withWriteLock(() => {
      const sessions = this.read();
      assertUniqueSessionIdentities(sessions);
      const session = sessions.find((s) => s.remiSessionId === remiSessionId);
      if (session && !isClaudeRecord(session)) {
        // A non-Claude record keeps its own identity in `harnessSessionId`
        // (`updateHarnessIdentity`); a Claude id written onto it would make
        // it answer to both (#1176).
        throw new Error(
          `updateClaudeSessionId: session ${remiSessionId} belongs to harness ${storedHarness(session)}, not claude`,
        );
      }
      if (session) {
        session.claudeSessionId = claudeSessionId;
        assertUniqueSessionIdentities(sessions);
        this.write(sessions);
        return session;
      }
      return null;
    });
  }

  /**
   * Record a non-Claude harness's own session id on a session (#1176), the
   * counterpart of `updateClaudeSessionId`: it sets `harness` and
   * `harnessSessionId` together, returns the updated record, and returns null
   * when no record exists. Two things are refused, by throwing. `claude`: its
   * record stores neither field (ADR 0032) and its id is `claudeSessionId`, so
   * writing `harness: 'claude'` would give Claude records two shapes. A record
   * that names a different harness: a record is created naming its own
   * (`preAssign`), and this only fills in the id. It also rejects a second
   * active record holding the same pair, before writing.
   */
  updateHarnessIdentity(
    remiSessionId: UUID,
    harness: Exclude<HarnessId, 'claude'>,
    harnessSessionId: string,
  ): StoredSession | null {
    if ((harness as string) === DEFAULT_HARNESS) {
      throw new Error(
        'updateHarnessIdentity does not take claude: a Claude identity is claudeSessionId (use updateClaudeSessionId)',
      );
    }
    return this.withWriteLock(() => {
      const sessions = this.read();
      assertUniqueSessionIdentities(sessions);
      const session = sessions.find((s) => s.remiSessionId === remiSessionId);
      if (!session) return null;
      if (storedHarness(session) !== harness) {
        // The record is created naming its harness (`preAssign`); this only
        // fills in the id. Re-labeling a record would leave a Claude row
        // carrying another harness's id, or the reverse.
        throw new Error(
          `updateHarnessIdentity: session ${remiSessionId} belongs to harness ${storedHarness(session)}, not ${harness}`,
        );
      }
      session.harness = harness;
      session.harnessSessionId = harnessSessionId;
      assertUniqueSessionIdentities(sessions);
      this.write(sessions);
      return session;
    });
  }
}
