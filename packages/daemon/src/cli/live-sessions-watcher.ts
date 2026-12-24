/**
 * Watches the `~/.remi/live-sessions/` directory for sibling daemons
 * registering (or unregistering) and pushes an updated session list to
 * connected clients, so a client auto-discovers a new sibling daemon in the
 * same directory without polling.
 *
 * Debounced: macOS FSEvents fires multiple events per rename (tmp -> final),
 * so a single registration can otherwise trigger several redundant broadcasts.
 *
 * Extracted from the wrapper-mode inline block in cli.ts (#542) so the same
 * watcher can also run in daemon mode, which previously never broadcast new
 * siblings at all.
 */

import * as fs from 'node:fs';
import { createSessionListResponse, errorToString, generateId } from '@remi/shared';
import type { DiscoverableSession, MachineDescriptor, ProtocolMessage, UUID } from '@remi/shared';

export interface LiveSessionsCollectResult {
  readonly machine?: MachineDescriptor | undefined;
  readonly sessions: readonly DiscoverableSession[];
  readonly newPorts: readonly number[];
}

export interface LiveSessionsWatcherDeps {
  /** Directory to watch (typically `SessionRegistryFile#dirPath`). */
  readonly dirPath: string;
  /**
   * Gather the current session list + newly-seen sibling ports. Return null
   * (or an empty `newPorts`) to skip broadcasting for this census.
   */
  readonly collect: () => LiveSessionsCollectResult | null;
  /** Broadcast the resulting `session_list_response` to connected clients. */
  readonly broadcast: (message: ProtocolMessage) => void;
  /**
   * Whether anyone would receive a broadcast. Every session's status change rewrites its registry
   * file, so without a client the list would be built for nobody on each one.
   */
  readonly hasClients: () => boolean;
  readonly logError: (message: string) => void;
  /** Debounce window in ms. Default 300 (tests override to a small value). */
  readonly debounceMs?: number;
  /**
   * Fired on EVERY debounced flush, regardless of whether a client is connected or `collect()`
   * produced a broadcast (#650): session REMOVALS change the hub census but
   * never yield `newPorts`, so the hub's client tracker hooks here.
   */
  readonly onDirChange?: (() => void) | undefined;
}

/**
 * Start watching. Returns a closer that stops the watcher and clears any
 * pending debounce timer; safe to call multiple times.
 */
export function startLiveSessionsWatcher(deps: LiveSessionsWatcherDeps): () => void {
  const debounceMs = deps.debounceMs ?? 300;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let watcher: fs.FSWatcher | null = null;

  const flush = (): void => {
    debounceTimer = null;
    try {
      deps.onDirChange?.();
      if (!deps.hasClients()) return;
      const result = deps.collect();
      if (!result || result.newPorts.length === 0) return;
      const message = createSessionListResponse(
        result.sessions,
        generateId() as UUID,
        result.newPorts,
        result.machine,
      );
      deps.broadcast(message);
    } catch (err) {
      deps.logError(`[LiveSessions] Error pushing session update: ${errorToString(err)}`);
    }
  };

  /**
   * Re-arm budget after a watcher error.
   *
   * A watcher that dies stays dead, and this one drives sibling-daemon
   * broadcasts for the daemon's whole lifetime. On Linux a transient ENOENT is
   * routine here: `LiveSessionsRegistry.register` writes a `.json.tmp` and
   * renames it, and inotify can report the vanished temp path. Closing
   * permanently on that turns a millisecond-long fs race into a
   * silently-degraded daemon that never broadcasts a sibling again.
   *
   * Bounded rather than infinite so a genuinely broken directory (deleted,
   * unmounted, permissions) does not spin forever — it degrades exactly as
   * before once the budget is spent, and says so.
   */
  const MAX_REARMS = 5;
  const REARM_DELAY_MS = 250;
  let rearmsLeft = MAX_REARMS;
  let rearmTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleFlush = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, debounceMs);
  };

  const arm = (): void => {
    rearmTimer = null;
    try {
      // On a fresh install (no session has ever registered), the directory may
      // not exist yet. A long-running hub that hits ENOENT here would never
      // re-arm the watcher for its entire lifetime, so ensure it up front.
      fs.mkdirSync(deps.dirPath, { recursive: true });
      watcher = fs.watch(deps.dirPath, { persistent: false }, scheduleFlush);
      // An FSWatcher emitting 'error' with no listener throws out of the event
      // loop as an uncaughtException, which the process guards treat as fatal —
      // killing the whole (possibly launchd-managed, unattended) hub over a
      // recoverable fs hiccup in a peripheral notify-siblings feature. Never
      // let it propagate. (Cast: bun-types' FSWatcher omits the EventEmitter
      // surface the runtime object actually has.)
      (watcher as unknown as import('node:events').EventEmitter).on('error', (err: unknown) => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        watcher?.close();
        watcher = null;
        if (rearmsLeft > 0) {
          rearmsLeft--;
          deps.logError(
            `[LiveSessions] Watcher error; re-arming (${rearmsLeft} left): ${errorToString(err)}`,
          );
          rearmTimer = setTimeout(arm, REARM_DELAY_MS);
          return;
        }
        deps.logError(
          `[LiveSessions] Watcher error and re-arm budget exhausted; sibling-daemon broadcasts disabled: ${errorToString(err)}`,
        );
      });
      // Census after every successful arm: existing siblings generate no new
      // event, and a startup registration callback was observed missing on Bun
      // macOS despite a successful watch and valid live state. Errors also cancel
      // queued flushes and lose events during the closed rearm window. Share the
      // debounce with new events so startup/recovery cannot double-deliver a flush.
      scheduleFlush();
    } catch (err) {
      deps.logError(`[LiveSessions] Could not watch live-sessions dir: ${errorToString(err)}`);
    }
  };

  arm();

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    // Cancel any pending re-arm AND spend the budget, so a close that races a
    // scheduled re-arm cannot resurrect a watcher the caller has stopped.
    if (rearmTimer) {
      clearTimeout(rearmTimer);
      rearmTimer = null;
    }
    rearmsLeft = 0;
    if (watcher) {
      watcher.close();
      watcher = null;
    }
  };
}
