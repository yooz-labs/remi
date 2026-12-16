/**
 * SessionRegistryFile - File-based registry for live remi sessions.
 *
 * Each remi wrapper process writes a JSON file to ~/.remi/live-sessions/<session-id>.json
 * so that `remi ls` and `remi attach` can discover all running sessions across
 * multiple remi processes (each on a different port).
 *
 * Stale entries (from crashed processes) are detected via PID liveness checks.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DAEMON_BASE_PORT, DAEMON_PORT_RANGE, errorToString, isHarnessId } from '@remi/shared';
import { normalizeProjectPath } from '../cli/path-resolver.ts';
import { remiHome } from '../config/remi-home.ts';
import { isAuthorityEpoch } from '../storage/authority-epoch.ts';
import { findAvailableTcpPort } from './port-utils.ts';
import { isProcessAlive } from './process-alive.ts';

const REMI_DIR = remiHome();
const LIVE_SESSIONS_DIR = path.join(REMI_DIR, 'live-sessions');
// Older readers only enumerate .json and would prune a zero-port entry there.
const AWAKE_ONLY_SUFFIX = '.awake';

/**
 * One unanswered question surfaced in the live-sessions registry mirror
 * (#786/#787): the hub census reads this straight off disk to build the
 * `hub_status.questions` list, without needing to talk to the owning session
 * daemon. `label` is a short human string, e.g. "Permission: Bash" or a
 * truncated free-text question (see `buildPendingQuestionLabel`).
 */
export interface PendingQuestionEntry {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
}

/** What a session's level 1 keep-awake was doing when it last said (#1805 MH4). */
export type AwakeHoldState = 'holding' | 'idle' | 'off' | 'unsupported';

/** A session's own keep-awake observation, as written in its live-sessions entry. */
export interface AwakeHoldObservation {
  readonly state: AwakeHoldState;
  /** When the session wrote it (wall clock, ISO). A holding observation is refreshed. */
  readonly observedAt: string;
}

/** How often a holding session rewrites its observation. */
export const AWAKE_HOLD_REFRESH_MS = 10_000;
/**
 * How old a holding observation may be before a reader stops believing it. Three refreshes: a
 * daemon that is stopped, wedged or cannot write cannot keep claiming a hold.
 */
export const AWAKE_HOLD_EXPIRY_MS = 30_000;
/** Clock slack for an observation stamped slightly ahead of the reader. */
const AWAKE_HOLD_FUTURE_SLACK_MS = 5_000;

const AWAKE_HOLD_STATES: ReadonlySet<string> = new Set(['holding', 'idle', 'off', 'unsupported']);

/**
 * What a live entry says about level 1 now: its observation, or `unknown` when it has none (an
 * older daemon, or the window before it wrote one), when the observation is malformed, or when a
 * holding observation is older than {@link AWAKE_HOLD_EXPIRY_MS} or stamped in the future. Only a
 * fresh `holding` claims a hold; nothing here infers one from activity or configuration.
 */
export function readAwakeHold(
  entry: Pick<LiveSessionEntry, 'awakeHold'>,
  nowMs: number,
): AwakeHoldState | 'unknown' {
  const observation: unknown = entry.awakeHold;
  if (typeof observation !== 'object' || observation === null) return 'unknown';
  const { state, observedAt } = observation as Record<string, unknown>;
  if (typeof state !== 'string' || !AWAKE_HOLD_STATES.has(state)) return 'unknown';
  if (typeof observedAt !== 'string') return 'unknown';
  const at = Date.parse(observedAt);
  if (Number.isNaN(at)) return 'unknown';
  if (state === 'holding') {
    if (at > nowMs + AWAKE_HOLD_FUTURE_SLACK_MS || nowMs - at > AWAKE_HOLD_EXPIRY_MS)
      return 'unknown';
  }
  return state as AwakeHoldState;
}

/** A live session entry written by each remi wrapper process. */
export interface LiveSessionEntry {
  /** Current process-owned push runtime, never a recipient key or provider credential. */
  readonly notificationRuntime?: string;
  readonly sessionId: string;
  readonly pid: number;
  /** Zero for a local wrapper without a WebSocket listener. */
  readonly wsPort: number;
  readonly hookPort: number;
  readonly projectPath: string;
  readonly name: string;
  readonly startedAt: string;
  /**
   * The harness this daemon hosts (#1179). Absent means Claude, exactly as in `sessions.json`
   * (ADR 0032): a Claude daemon writes no `harness`, so its entry stays byte-identical to the one
   * an older remi wrote and reads. A string, not `HarnessId`, so an entry that names a harness this
   * build does not know still reads. The Claude-only readers go through
   * {@link couldBeClaudeEntry}.
   */
  readonly harness?: string;
  /**
   * OS pid of the spawned `claude` child, recorded once the PTY starts.
   * Absent on legacy entries and during the pre-spawn registration window.
   * Lets co-located daemons tell a live sibling from a zombie (daemon
   * process alive, its Claude long dead) — see {@link claudeChildLooksAlive}.
   */
  readonly claudeChildPid?: number;
  /**
   * Set true when the Claude child exits while the daemon keeps running.
   * Distinguishes "known dead" (recycle-proof: never reconsidered live even
   * if the OS reassigns the old pid) from "unknown" (field absent ⇒ treated
   * as live, the fail-safe for legacy entries).
   */
  readonly claudeChildExited?: boolean;
  /**
   * The remi binary version the registering daemon runs (#539). Absent on
   * entries written by pre-#539 daemons. `remi ls` compares it against the
   * installed binary to flag stale daemons.
   */
  readonly version?: string;
  /**
   * Unanswered questions currently pending on this session (#786/#787),
   * mirroring `SessionRegistry`'s in-memory `currentQuestions` so the hub
   * (which never talks to a session daemon's own connection) can build its
   * `hub_status` census straight off the registry file. Kept in sync by
   * `setPendingQuestions` on every add/resolve/clear via `SessionRegistry`'s
   * `onQuestionsChanged` event. Absent on legacy entries and pre-#786
   * daemons; both cases mean "unknown", not "definitely none".
   */
  readonly pendingQuestions?: readonly PendingQuestionEntry[];
  /**
   * The session's level 1 keep-awake observation (#1805 MH4), from `AwakeSession.isHolding`.
   * Seeded at registration, rewritten on each hold change and every
   * {@link AWAKE_HOLD_REFRESH_MS} while holding, removed when the session's keep-awake ends. Read
   * through {@link readAwakeHold}; absent on older daemons. A malformed value never invalidates
   * the entry: it reads as unknown.
   */
  readonly awakeHold?: AwakeHoldObservation;
}

/**
 * Whether a registry entry's Claude child should be treated as a live sibling.
 *
 * Fail-safe by design: an entry with no recorded child pid (legacy writer, or
 * the pre-spawn window) counts as live so we never drop a guard we cannot
 * disprove. A child explicitly marked exited is permanently dead (pid-reuse
 * proof); otherwise we probe the recorded pid.
 */
export function claudeChildLooksAlive(entry: LiveSessionEntry): boolean {
  if (entry.claudeChildExited === true) return false;
  if (entry.claudeChildPid === undefined) return true;
  return isProcessAlive(entry.claudeChildPid);
}

/**
 * Whether a registry entry could be a Claude session (#1179). The Claude-only readers (the
 * transcript binder's sibling and port checks, the foreign-session escalator) must not count a
 * daemon that hosts Codex: it can own no Claude transcript, so counting it makes a Claude session
 * sharing a directory with `remi codex` take the conservative path for nothing.
 *
 * Only an entry that names a KNOWN other harness is excluded. Absent, `claude`, and a harness this
 * build does not know all count, the fail-safe the file already uses for a legacy entry
 * (`claudeChildLooksAlive`): a guard that cannot be disproved stays up.
 */
export function couldBeClaudeEntry(entry: Pick<LiveSessionEntry, 'harness'>): boolean {
  return !isHarnessId(entry.harness) || entry.harness === 'claude';
}

/** Default port range for auto-selection (single source of truth in @remi/shared). */
export const DEFAULT_BASE_PORT = DAEMON_BASE_PORT;
export const DEFAULT_PORT_RANGE = DAEMON_PORT_RANGE;

/** Type guard for a single `PendingQuestionEntry` after JSON.parse. */
function isValidPendingQuestionEntry(data: unknown): data is PendingQuestionEntry {
  if (typeof data !== 'object' || data === null) return false;
  const obj = data as Record<string, unknown>;
  return (
    typeof obj['id'] === 'string' &&
    obj['id'].length > 0 &&
    typeof obj['label'] === 'string' &&
    typeof obj['createdAt'] === 'string'
  );
}

/** Type guard for LiveSessionEntry after JSON.parse. */
function isValidEntry(data: unknown, awakeOnly: boolean): data is LiveSessionEntry {
  if (typeof data !== 'object' || data === null) return false;
  const obj = data as Record<string, unknown>;
  const childPid = obj['claudeChildPid'];
  const childPidOk =
    childPid === undefined ||
    (typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 0);
  const childExited = obj['claudeChildExited'];
  const childExitedOk = childExited === undefined || typeof childExited === 'boolean';
  const harness = obj['harness'];
  const harnessOk = harness === undefined || typeof harness === 'string';
  const pendingQuestions = obj['pendingQuestions'];
  const pendingQuestionsOk =
    pendingQuestions === undefined ||
    (Array.isArray(pendingQuestions) && pendingQuestions.every(isValidPendingQuestionEntry));
  return (
    typeof obj['sessionId'] === 'string' &&
    obj['sessionId'].length > 0 &&
    typeof obj['pid'] === 'number' &&
    obj['pid'] > 0 &&
    (awakeOnly
      ? obj['wsPort'] === 0
      : typeof obj['wsPort'] === 'number' && obj['wsPort'] > 0 && obj['wsPort'] <= 65535) &&
    childPidOk &&
    childExitedOk &&
    harnessOk &&
    (obj['notificationRuntime'] === undefined || isAuthorityEpoch(obj['notificationRuntime'])) &&
    pendingQuestionsOk
  );
}

export class SessionRegistryFile {
  private readonly dir: string;

  constructor(dir?: string) {
    this.dir = dir ?? LIVE_SESSIONS_DIR;
  }

  /** Path to the live-sessions directory. */
  get dirPath(): string {
    return this.dir;
  }

  /** Ensure the live-sessions directory exists. */
  private ensureDir(): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true });
    }
  }

  /**
   * Register a live session (atomic write). Normalizes `projectPath` (expands
   * `~`, resolves to absolute) before persisting so a caller passing a raw,
   * unexpanded path never writes a malformed entry (#674). Since `patchEntry`
   * round-trips through this method, an on-disk entry that still carries a raw
   * `~` also gets normalized the next time it's patched — but a value already
   * mangled into an unrecoverable shape (e.g. a `~` concatenated mid-string
   * onto another absolute path) cannot be un-concatenated after the fact; only
   * preventing the write in the first place fixes that case.
   */
  register(entry: LiveSessionEntry): void {
    this.ensureDir();
    const normalized: LiveSessionEntry = {
      ...entry,
      projectPath: normalizeProjectPath(entry.projectPath),
    };
    const suffix = entry.wsPort === 0 ? AWAKE_ONLY_SUFFIX : '.json';
    const filePath = path.join(this.dir, `${entry.sessionId}${suffix}`);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
  }

  /** Unregister a session (delete its file). */
  unregister(sessionId: string): void {
    for (const suffix of ['.json', AWAKE_ONLY_SUFFIX]) {
      try {
        fs.unlinkSync(path.join(this.dir, `${sessionId}${suffix}`));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          console.error(`[live-sessions] Failed to unregister ${sessionId}: ${errorToString(err)}`);
        }
      }
    }
  }

  /**
   * Merge fields into an existing entry, preserving everything else (notably
   * startedAt). No-op if the entry is gone. Best-effort: enumeration/parse
   * failures are swallowed so a registry hiccup never propagates into the
   * spawn or PTY-exit path.
   */
  private patchEntry(
    sessionId: string,
    patch: Partial<LiveSessionEntry>,
    omit: readonly (keyof LiveSessionEntry)[] = [],
  ): void {
    const awakeOnlyPath = path.join(this.dir, `${sessionId}${AWAKE_ONLY_SUFFIX}`);
    const awakeOnly = fs.existsSync(awakeOnlyPath);
    const filePath = awakeOnly ? awakeOnlyPath : path.join(this.dir, `${sessionId}.json`);
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const data: unknown = JSON.parse(raw);
      if (!isValidEntry(data, awakeOnly)) {
        // The on-disk entry is malformed (e.g. a torn write). Skipping the
        // patch silently would disable the zombie guard for this session with
        // no trace; surface it (listLive will reap the bad entry separately).
        console.error(`[live-sessions] Cannot patch ${sessionId}: existing entry is invalid`);
        return;
      }
      const next: Record<string, unknown> = { ...data, ...patch };
      for (const key of omit) delete next[key];
      this.register(next as unknown as LiveSessionEntry);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return; // entry already gone
      console.error(`[live-sessions] Failed to patch ${sessionId}: ${errorToString(err)}`);
    }
  }

  /** Record the Claude child pid once the PTY has spawned. */
  setClaudeChildPid(sessionId: string, claudeChildPid: number): void {
    this.patchEntry(sessionId, { claudeChildPid, claudeChildExited: false });
  }
  setNotificationRuntime(sessionId: string, notificationRuntime: string): void {
    if (!isAuthorityEpoch(notificationRuntime)) throw new Error('INVALID_NOTIFICATION_RUNTIME');
    this.patchEntry(sessionId, { notificationRuntime });
  }

  /**
   * Mark the Claude child as exited while keeping the daemon entry (the
   * daemon process is still alive and must remain discoverable for
   * `remi ls`/attach/resume). Recycle-proof: the entry is never reconsidered
   * a live sibling regardless of pid reassignment.
   */
  markClaudeChildExited(sessionId: string): void {
    this.patchEntry(sessionId, { claudeChildExited: true });
  }

  /**
   * Replace the pending-questions mirror for a session (#786/#787). Called
   * from the daemon's `SessionRegistry.onQuestionsChanged` event, which
   * fires with the FULL current question set on every add/resolve/clear —
   * so this always overwrites rather than merges, keeping the file an exact
   * mirror of `SessionRegistry`'s in-memory `currentQuestions` regardless of
   * which lifecycle path (hook, PTY-parsed, terminal, push, web) changed it.
   */
  setPendingQuestions(sessionId: string, pendingQuestions: readonly PendingQuestionEntry[]): void {
    this.patchEntry(sessionId, { pendingQuestions });
  }

  /**
   * Write or clear (null) this session's level 1 observation (#1805 MH4). A missing entry stays
   * missing: the observation never re-creates a session the daemon already removed.
   */
  setAwakeHold(
    sessionId: string,
    state: AwakeHoldState | null,
    observedAt: Date = new Date(),
  ): void {
    if (state === null) this.patchEntry(sessionId, {}, ['awakeHold']);
    else this.patchEntry(sessionId, { awakeHold: { state, observedAt: observedAt.toISOString() } });
  }

  /**
   * List discoverable live sessions, removing stale entries (dead PIDs).
   * The keep-awake census also requests local wrappers without a listener.
   * Returns entries sorted by startedAt (most recent first).
   */
  listLive({ includeAwakeOnly = false } = {}): LiveSessionEntry[] {
    if (!fs.existsSync(this.dir)) {
      return [];
    }

    const entries: LiveSessionEntry[] = [];
    let dirEntries: string[];
    try {
      dirEntries = fs.readdirSync(this.dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.error(`[live-sessions] Cannot read directory ${this.dir}: ${errorToString(err)}`);
      }
      return [];
    }

    for (const fileName of dirEntries) {
      const awakeOnly = fileName.endsWith(AWAKE_ONLY_SUFFIX);
      if (!fileName.endsWith('.json') && !awakeOnly) continue;

      const filePath = path.join(this.dir, fileName);
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const data: unknown = JSON.parse(raw);

        if (!isValidEntry(data, awakeOnly)) {
          console.error(`[live-sessions] Invalid entry in ${fileName}, removing`);
          try {
            fs.unlinkSync(filePath);
          } catch {
            // best-effort cleanup
          }
          continue;
        }

        if (isProcessAlive(data.pid)) {
          if (!awakeOnly || includeAwakeOnly) entries.push(data);
        } else {
          // Stale entry; clean up
          try {
            fs.unlinkSync(filePath);
          } catch (cleanupErr) {
            const code = (cleanupErr as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
              console.error(
                `[live-sessions] Failed to remove stale entry ${fileName}: ${errorToString(cleanupErr)}`,
              );
            }
          }
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue; // file removed between readdir and read
        if (err instanceof SyntaxError) {
          // Corrupt JSON; remove the invalid file
          console.error(`[live-sessions] Corrupt JSON in ${fileName}, removing`);
          try {
            fs.unlinkSync(filePath);
          } catch {
            // best-effort cleanup
          }
          continue;
        }
        console.error(`[live-sessions] Failed to read ${fileName}: ${errorToString(err)}`);
      }
    }

    entries.sort((a, b) => (a.startedAt > b.startedAt ? -1 : 1));
    return entries;
  }

  /**
   * Find the first available port in the given range.
   * Combines file-registry check (skip known sessions) with real TCP
   * bind-probe (detect ports occupied by non-remi processes).
   * Returns null if all ports are exhausted.
   *
   * No parameter defaults, on purpose. `bindHost` must be the host the caller
   * is about to listen on, or the probe answers the wrong question (#880), and
   * a required parameter cannot follow defaulted ones -- so the range defaults
   * go too. Both call sites passed them explicitly anyway.
   */
  async findAvailablePort(
    basePort: number,
    range: number,
    bindHost: string,
    reservedPorts: readonly number[] = [],
  ): Promise<number | null> {
    const live = this.listLive();
    const usedPorts = new Set([...live.map((e) => e.wsPort), ...reservedPorts]);
    return findAvailableTcpPort(basePort, range, usedPorts, bindHost);
  }

  /** Find a live session by session ID. */
  findBySessionId(sessionId: string): LiveSessionEntry | null {
    const live = this.listLive();
    return live.find((e) => e.sessionId === sessionId) ?? null;
  }

  /** Find a live session by name (exact or prefix match). */
  findByName(name: string): LiveSessionEntry | null {
    const live = this.listLive();

    // Exact match first
    const exact = live.find((e) => e.name === name);
    if (exact) return exact;

    // Prefix match (only if unambiguous)
    const prefixMatches = live.filter((e) => e.name.startsWith(name));
    if (prefixMatches.length === 1) return prefixMatches[0]!;

    return null;
  }

  /** Get unique wsPort values from all live sessions. */
  getLivePorts(): number[] {
    const live = this.listLive();
    return [...new Set(live.map((e) => e.wsPort))];
  }
}
