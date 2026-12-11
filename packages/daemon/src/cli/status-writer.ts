/**
 * Debounced writer for the per-session status file that the Claude Code
 * statusline script reads on every prompt.
 *
 * Encapsulates three concerns that used to live as free-functions in cli.ts:
 *
 *   1. Mutable in-memory status object (`RemiStatus`).
 *   2. 300 ms debounce — many updates in quick succession (e.g. during a
 *      tool call) collapse into a single disk write.
 *   3. Atomic write-then-rename so readers never see partial JSON.
 *
 * The writer is enabled only when the caller says so (via `isEnabled`). The
 * target path is resolved lazily each write via `getTargetFile` so the
 * STATUS_FILE rename at port-resolution time still picks up correctly.
 *
 * Errors during write are logged exactly once via `writeToLog` so a
 * persistently-failing disk never floods the log.
 */

import * as fs from 'node:fs';
import type { AgentStatus, RemiStatus as SharedRemiStatus } from '@remi/shared';

/** Session status surfaced in the status file. `starting` now lives in the
 *  shared `AgentStatus` (#576), so this is just an alias kept for callers. */
export type RemiSessionStatus = AgentStatus;

/** `RemiStatus` moved to @remi/shared (#754) so the daemon can broadcast the
 *  snapshot to clients (`remi_status`) and the attach client can render the
 *  same reserved-row bar. The optional profile label stays local. The
 *  auto-approve cue it used to carry (`autoApprove`, #560) is no longer
 *  written (#1125). */
export type RemiStatus = SharedRemiStatus & { profileLabel?: string | undefined };

/** Remove terminal controls from local repository and branch display text. */
export function sanitizeStatusName(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

/** Local display only: remove terminal and direction controls before bounding by code point. */
export function sanitizeProfileLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return !(
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0xd800 && code <= 0xdfff) ||
        code === 0x61c ||
        (code >= 0x200e && code <= 0x200f) ||
        (code >= 0x2028 && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
    .slice(0, 64)
    .join('');
  return safe || undefined;
}

export interface StatusWriterDeps {
  /** Returns the path to write to. Called on every flush so caller can swap files at runtime. */
  readonly getTargetFile: () => string;
  /** Guard — return false to skip writes (e.g. not in wrapper/daemon mode). */
  readonly isEnabled: () => boolean;
  /** Logger for write errors; called at most once per consecutive failure streak. */
  readonly writeLog: (msg: string) => void;
  /** Debounce window in ms. Default 300. Tests override to 0. */
  readonly debounceMs?: number;
  /**
   * #755: live attach state, stamped into the status on every flush so the
   * "attached" label tracks the session registry (the source of truth: its
   * attached-connections set, #795) rather than the blunt `connections`
   * counter, which also counts query-mode utility clients. `queuedCount` is
   * always 0 now that there is no more exclusive write lock/FIFO queue to
   * wait behind; kept on the wire for older readers of the status file.
   * Pull-based because attach transitions happen in several places (attach,
   * disconnect) that don't all flow through cli.ts. Optional: tests and the
   * earliest boot phase run without it.
   */
  readonly getAttachState?: () => { attached: boolean; queuedCount: number } | null;
  /**
   * #754: broadcast the freshly-flushed snapshot to connected clients
   * (`remi_status`), on the same debounce as the disk write. Optional and
   * throw-guarded: display state must never break the writer.
   */
  readonly broadcast?: (status: Readonly<RemiStatus>) => void;
}

export class StatusWriter {
  private readonly status: RemiStatus;
  private readonly deps: StatusWriterDeps & { debounceMs: number };
  private errorLogged = false;
  // Separate once-per-streak flags per failure source: a latched attach-state
  // read failure must not mute the first report of a broken remi_status
  // broadcast (which the #754 attach status bar depends on), or vice versa.
  private attachStateErrorLogged = false;
  private broadcastErrorLogged = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(initial: RemiStatus, deps: StatusWriterDeps) {
    this.status = { ...initial };
    const label = initial.mode === 'hub' ? undefined : sanitizeProfileLabel(initial.profileLabel);
    if (label) this.status.profileLabel = label;
    else this.status.profileLabel = undefined;
    this.deps = {
      ...deps,
      debounceMs: deps.debounceMs ?? 300,
    };
  }

  /** Read-only snapshot of the current status. */
  get state(): Readonly<RemiStatus> {
    return this.status;
  }

  /** Apply a partial patch and schedule a debounced flush. */
  update(patch: Partial<RemiStatus>): void {
    Object.assign(this.status, patch);
    if ('profileLabel' in patch || patch.mode === 'hub') {
      const label =
        this.status.mode === 'hub' ? undefined : sanitizeProfileLabel(patch.profileLabel);
      if (label) this.status.profileLabel = label;
      else this.status.profileLabel = undefined;
    }
    this.schedule();
  }

  /**
   * Re-read the pull-based fields (`attached` / `queuedCount`) and schedule a
   * flush only when one of them actually changed.
   *
   * `getAttachState` is pulled inside `write()` (#755), which is right about
   * the VALUE but says nothing about WHEN a write happens — and no attach or
   * detach path calls `update()`. So before this existed, a phone attaching
   * changed nothing anybody could see: the reserved-row bar,
   * `status-<PORT>.json`, the attach client and the app all kept reading
   * "no clients" until some unrelated status change happened to trigger a
   * flush (#1038).
   *
   * Driven by `SessionRegistry`'s `onAttachStateChanged`, which is emitted
   * from the only two lines that mutate `attachedConnections` — so it is
   * total over every attach path by construction rather than by anyone
   * remembering to wire one, which is the requirement
   * [ADR 0020](../../../../.context/decisions/0020-client-status-cue-totality.md)
   * states. Safe to call from anywhere and cheap when nothing moved: it
   * schedules only on a real change, so a spurious call costs one
   * `Set.size` read.
   */
  refresh(): void {
    if (this.pullAttachState()) this.schedule();
  }

  /** Immediately write to disk (skips the debounce). Used on graceful shutdown. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.write();
  }

  /** Remove the status file. Typical caller is the shutdown handler. */
  cleanup(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      fs.unlinkSync(this.deps.getTargetFile());
    } catch {
      // File may not exist during cleanup
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, this.deps.debounceMs);
  }

  /**
   * Pull `attached` / `queuedCount` from the registry into the in-memory
   * status. Returns true iff either value changed, which is what lets
   * `refresh()` poll cheaply without writing on every tick.
   *
   * A read failure is logged once per streak on its own latch: a stuck
   * attach-state read must not mute the first report of a broken `remi_status`
   * broadcast (which the #754 attach status bar depends on), or vice versa.
   */
  private pullAttachState(): boolean {
    try {
      const attach = this.deps.getAttachState?.();
      if (!attach) return false;
      const changed =
        this.status.attached !== attach.attached || this.status.queuedCount !== attach.queuedCount;
      this.status.attached = attach.attached;
      this.status.queuedCount = attach.queuedCount;
      // Clear the streak so a LATER failure is reported too. Without this the
      // latch is once-per-process, not once-per-streak as documented, and an
      // intermittently-throwing registry read (session teardown) would be
      // silently swallowed for the life of the daemon after the first one --
      // the same asymmetry `errorLogged` already avoids for the file write.
      this.attachStateErrorLogged = false;
      return changed;
    } catch (err) {
      if (!this.attachStateErrorLogged) {
        this.deps.writeLog(`[error] Status attach-state read failed: ${err}`);
        this.attachStateErrorLogged = true;
      }
      return false;
    }
  }

  private write(): void {
    // #755: refresh the attach-state fields from the registry at flush time so
    // every scheduled write (status changes, evals, connection churn) carries
    // current values; a pull here beats scattering updates over every attach /
    // disconnect / auto-promotion site. `refresh()` polls the same pull so an
    // attach that changes nothing else still reaches the bar and the clients.
    this.pullAttachState();
    // #754: clients get the debounced shared fields regardless of whether the
    // file write is enabled; the profile label remains local.
    try {
      const { profileLabel: _localLabel, ...sharedStatus } = this.status;
      this.deps.broadcast?.(sharedStatus);
    } catch (err) {
      if (!this.broadcastErrorLogged) {
        this.deps.writeLog(`[error] Status broadcast failed: ${err}`);
        this.broadcastErrorLogged = true;
      }
    }
    if (!this.deps.isEnabled()) return;
    const targetFile = this.deps.getTargetFile();
    const tmpFile = `${targetFile}.tmp`;
    try {
      fs.writeFileSync(
        tmpFile,
        JSON.stringify({
          ...this.status,
          repo: sanitizeStatusName(this.status.repo),
          branch: sanitizeStatusName(this.status.branch),
        }),
      );
      fs.renameSync(tmpFile, targetFile);
      this.errorLogged = false;
    } catch (err) {
      if (!this.errorLogged) {
        this.deps.writeLog(`[error] Failed to write status file: ${err}`);
        this.errorLogged = true;
      }
    }
  }
}
