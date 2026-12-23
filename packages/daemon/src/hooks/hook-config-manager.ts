/**
 * Manages Claude Code hook configuration for Remi.
 *
 * Before spawning Claude Code, writes hook entries to
 * .claude/settings.local.json (project-scoped, gitignored): HTTP hooks, and
 * one command for `SessionStart`, which Claude Code runs only as a command
 * (`session-start-bridge.ts`).
 * On cleanup, removes only Remi's hook entries.
 *
 * Important: Claude Code snapshots hooks at startup, so config
 * must be written BEFORE spawning the process.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import { remiHome } from '../config/remi-home.ts';
import {
  HOOK_EVENT_NAMES,
  REMI_REGISTERED_HOOK_EVENTS,
  type RemiRegisteredHookEvent,
} from './hook-types.ts';
import {
  ensureSessionStartBridgeScript,
  sessionStartBridgeCommand,
  sessionStartBridgeUrl,
} from './session-start-bridge.ts';

type HookEntry =
  | { type: 'http'; url: string; timeout: number }
  | { type: 'command'; command: string; timeout?: number };

interface HookMatcher {
  matcher?: string;
  hooks: HookEntry[];
}

/** Registration used by wrapper, daemon and hub sessions (#1837). The
 * maximum configured hold is 3540 s, below this 3600 s timeout. */
export const DAEMON_PERMISSION_REQUEST_HOOK_TIMEOUT = 3600;
const DEFAULT_HOOK_TIMEOUT = 5;
/** Per-event timeout overrides (seconds), below `DEFAULT_HOOK_TIMEOUT` (#893,
 *  Epic #885 Risk 3, #1751). `UserPromptSubmit` and `PostCompact` listeners are
 *  non-blocking map/binder updates -- they never need the full 5s fail-fast
 *  budget, and a 1s cap keeps Claude responsive when the daemon is slow or dead.
 *  `SessionStart` runs a command whose own limit is shorter still. */
const SHORT_HOOK_TIMEOUTS: Readonly<Record<string, number>> = {
  SessionStart: 1,
  UserPromptSubmit: 1,
  PostCompact: 1,
};

interface ClaudeSettings {
  hooks?: Record<string, HookMatcher[]>;
  [key: string]: unknown;
}

export class HookConfigManager {
  private readonly settingsPath: string;
  private readonly hookUrl: string;
  private readonly permissionRequestTimeout: number;
  private readonly hooksDir: string;
  /** The events this session registers. */
  private readonly events: readonly RemiRegisteredHookEvent[];
  private hasWritten = false;

  /**
   * The caller supplies the policy registration in seconds (#1837). `hooksDir`
   * holds the `SessionStart` script; default: `<remi home>/hooks`.
   * `sessionStart: false` leaves that one event out, and with it the only
   * `command` entry and its script; default: true.
   */
  constructor(
    projectDir: string,
    hookServerUrl: string,
    opts: {
      permissionRequestTimeout: number;
      hooksDir?: string;
      sessionStart?: boolean;
    },
  ) {
    this.settingsPath = path.join(projectDir, '.claude', 'settings.local.json');
    this.hookUrl = hookServerUrl;
    this.permissionRequestTimeout = opts.permissionRequestTimeout;
    this.hooksDir = opts.hooksDir ?? path.join(remiHome(), 'hooks');
    this.events =
      (opts.sessionStart ?? true)
        ? REMI_REGISTERED_HOOK_EVENTS
        : REMI_REGISTERED_HOOK_EVENTS.filter((event) => event !== 'SessionStart');
  }

  /** The entry Remi registers for `event`. */
  private desiredEntry(event: string): HookEntry {
    const timeout = this.hookTimeoutFor(event);
    return event === 'SessionStart'
      ? {
          type: 'command',
          command: sessionStartBridgeCommand(this.hooksDir, this.hookUrl),
          timeout,
        }
      : { type: 'http', url: this.hookUrl, timeout };
  }

  /** An entry this daemon wrote. Anything else belongs to a person or to another daemon. */
  private isOwnEntry(entry: HookEntry): boolean {
    return remiEntryUrl(entry) === this.hookUrl;
  }

  /**
   * Seconds Claude Code waits for this hook's HTTP response. PermissionRequest
   * uses the required policy registration (3600 s in sessions, #1837); events in
   * `SHORT_HOOK_TIMEOUTS` get an even shorter budget than the default
   * fail-fast timeout (#893); everything else keeps the plain fail-fast
   * timeout (#203).
   */
  private hookTimeoutFor(event: string): number {
    if (event === 'PermissionRequest') {
      return this.permissionRequestTimeout;
    }
    return SHORT_HOOK_TIMEOUTS[event] ?? DEFAULT_HOOK_TIMEOUT;
  }

  /**
   * Write Remi hook configuration into Claude settings.
   * Purges stale hooks from dead daemons and removes invalid event
   * names first, then merges ours alongside any existing user hooks
   * without overwriting them.
   */
  async install(): Promise<void> {
    const dir = path.dirname(this.settingsPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    try {
      await this.purgeStaleHooks();
    } catch (err) {
      console.warn(`Failed to purge stale hooks: ${errorToString(err)}. Continuing with install.`);
    }

    try {
      this.purgeInvalidEventNames();
    } catch (err) {
      console.warn(
        `Failed to purge invalid event names: ${errorToString(err)}. Continuing with install.`,
      );
    }

    try {
      this.pruneNonRegisteredOwnHooks();
    } catch (err) {
      console.warn(
        `Failed to prune legacy remi hooks: ${errorToString(err)}. Continuing with install.`,
      );
    }

    const settings = this.readSettings();
    if (!settings.hooks) {
      settings.hooks = {};
    }

    // Without its script the command would fail at every start; everything
    // else still works, and any later hook shows that Claude is running.
    let events = this.events;
    if (events.includes('SessionStart')) {
      try {
        ensureSessionStartBridgeScript(this.hooksDir);
      } catch (err) {
        events = events.filter((event) => event !== 'SessionStart');
        console.warn(
          `Failed to write the SessionStart hook script: ${errorToString(err)}. Continuing without it.`,
        );
      }
    }

    // Register only the subset of events remi actually consumes. Registering
    // every event in HOOK_EVENT_NAMES forces Claude Code into a synchronous
    // HTTP call to remi for every Worktree/UserPrompt/etc. event — and a
    // failed call gates the underlying action (issue #203). The narrower
    // list keeps Claude Code's worktree creation, prompt submission, and
    // compaction unblocked when remi is slow, dead, or restarting.
    for (const event of events) {
      if (!settings.hooks[event]) {
        settings.hooks[event] = [];
      }

      const matchers = settings.hooks[event];
      const desired = this.desiredEntry(event);
      // Reconcile any existing remi hook for this event to the desired timeout
      // (so an upgrade — e.g. the #537 PermissionRequest bump — takes effect for
      // an already-registered hook), and add it when missing.
      let installed = false;
      for (const m of matchers) {
        if (!Array.isArray(m.hooks)) continue;
        m.hooks = m.hooks.map((h) => {
          if (!this.isOwnEntry(h)) return h;
          installed = true;
          return { ...h, ...desired };
        });
      }

      if (!installed) matchers.push({ hooks: [desired] });
    }

    this.writeSettings(settings);
    this.hasWritten = true;
  }

  /**
   * Remove Remi hook entries from Claude settings.
   * Preserves all user-configured hooks.
   */
  uninstall(): void {
    if (!this.hasWritten || !fs.existsSync(this.settingsPath)) return;

    const settings = this.readSettings();
    if (!settings.hooks) return;

    const modified = this.removeHooksWhere(settings, (h) => this.isOwnEntry(h));

    if (modified) {
      if (
        Object.keys(settings).length === 0 ||
        (Object.keys(settings).length === 1 && !settings.hooks)
      ) {
        // Settings effectively empty after removing hooks
        const remaining = { ...settings };
        Reflect.deleteProperty(remaining, 'hooks');
        if (Object.keys(remaining).length === 0) {
          try {
            fs.unlinkSync(this.settingsPath);
          } catch (err) {
            console.error(
              `Warning: failed to remove ${this.settingsPath}; stale hooks may remain: ${err}`,
            );
          }
          return;
        }
      }
      this.writeSettings(settings);
    }
  }

  /** Check if Remi hooks are currently installed */
  isInstalled(): boolean {
    if (!fs.existsSync(this.settingsPath)) return false;

    const settings = this.readSettings();
    if (!settings.hooks) return false;

    return this.events.every((event) => {
      const matchers = settings.hooks?.[event];
      // Require the correct timeout too, so a stale registration (e.g. the old
      // blanket 5s PermissionRequest hook) reports as not-installed and triggers
      // a reconcile on the next install() (#537).
      const desired = this.desiredEntry(event);
      return matchers?.some(
        (m) =>
          Array.isArray(m.hooks) &&
          m.hooks.some(
            (h) =>
              this.isOwnEntry(h) &&
              h.type === desired.type &&
              h.timeout === desired.timeout &&
              (h.type !== 'command' || h.command === (desired as typeof h).command),
          ),
      );
    });
  }

  /**
   * Remove hook entries whose HTTP servers are no longer reachable.
   * Probes each localhost HTTP hook URL with a TCP connect.
   * Only probes localhost HTTP hooks and Remi's own `SessionStart` command;
   * any other hook is never touched.
   */
  private async purgeStaleHooks(): Promise<void> {
    if (!fs.existsSync(this.settingsPath)) return;

    const settings = this.readSettings();
    if (!settings.hooks) return;

    // Collect all unique localhost HTTP hook URLs with their ports (excluding our own)
    const localhostHooks = new Map<string, number>();
    for (const matchers of Object.values(settings.hooks)) {
      if (!matchers) continue;
      for (const m of matchers) {
        if (!Array.isArray(m.hooks)) continue;
        for (const h of m.hooks) {
          const url = remiEntryUrl(h);
          if (url === null || url === this.hookUrl) continue;
          try {
            const parsed = new URL(url);
            if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
              const port = Number(parsed.port);
              if (port) localhostHooks.set(url, port);
            }
          } catch {
            // Malformed URL; leave it alone (not our concern)
          }
        }
      }
    }

    if (localhostHooks.size === 0) return;

    // Probe all URLs in parallel
    const probeResults = await Promise.all(
      [...localhostHooks.entries()].map(async ([url, port]) => {
        const alive = await isPortReachable(port);
        return { url, alive };
      }),
    );

    const deadUrls = new Set(probeResults.filter((r) => !r.alive).map((r) => r.url));
    if (deadUrls.size === 0) return;

    const modified = this.removeHooksWhere(settings, (h) => {
      const url = remiEntryUrl(h);
      return url !== null && deadUrls.has(url);
    });
    if (modified) {
      this.writeSettings(settings);
    }
  }

  /**
   * Remove our own hook URL from events that newer remi versions no longer
   * register (e.g. an older remi wrote WorktreeCreate / UserPromptSubmit /
   * PreCompact entries — the new install path skips them, so they would
   * stay forever, gating Claude Code on a remi that never plans to respond).
   *
   * The same goes for a `SessionStart` entry of ours when this session does not
   * register that event.
   *
   * Also removes an entry of ours whose type the event no longer takes: an
   * HTTP hook for `SessionStart`, from before #930, would never run.
   *
   * Only removes entries that post to our exact hook URL; user-configured hooks
   * for those events are preserved. If removing our entry leaves the event with
   * no matchers, the event key is deleted entirely.
   */
  private pruneNonRegisteredOwnHooks(): void {
    if (!fs.existsSync(this.settingsPath)) return;

    const settings = this.readSettings();
    if (!settings.hooks) return;

    const registered = new Set<string>(this.events);
    const modified = this.removeHooksWhere(
      settings,
      (h, event) =>
        this.isOwnEntry(h) && (!registered.has(event) || h.type !== this.desiredEntry(event).type),
    );
    if (modified) this.writeSettings(settings);
  }

  /**
   * Synchronous best-effort uninstall. Called from `process.on('exit')` so
   * that even abnormal shutdowns (uncaught exceptions, callers explicitly
   * calling `process.exit`) leave the project's settings clean. Cannot
   * await anything; must not throw. SIGKILL still leaves entries behind
   * by definition, but the next remi startup's `purgeStaleHooks` cleans
   * those up anyway.
   */
  uninstallSync(): void {
    try {
      this.uninstall();
    } catch {
      // Exit handler must not throw; the next install() will retry.
    }
  }

  /**
   * Remove hook event keys that Claude Code no longer recognizes.
   * Claude Code rejects the entire settings file if any hook key is
   * invalid, so stale event names from older remi versions break
   * all hooks. This method removes any event name not in the current
   * HOOK_EVENT_NAMES list (only removes entries that look like remi's
   * own hooks, not user-configured hooks with matchers or other types).
   */
  private purgeInvalidEventNames(): void {
    if (!fs.existsSync(this.settingsPath)) return;

    const settings = this.readSettings();
    if (!settings.hooks) return;

    const validNames = new Set<string>(HOOK_EVENT_NAMES);
    let modified = false;

    for (const event of Object.keys(settings.hooks)) {
      if (validNames.has(event)) continue;

      // Only remove if all matchers in this event are remi-style hooks
      // (no matcher field, a single hook posting to localhost).
      // This avoids removing user-configured hooks for custom events.
      const matchers = settings.hooks[event];
      if (!matchers || matchers.length === 0) {
        Reflect.deleteProperty(settings.hooks, event);
        modified = true;
        continue;
      }

      const allRemiStyle = matchers.every((m) => {
        const h = Array.isArray(m.hooks) && m.hooks.length === 1 ? m.hooks[0] : undefined;
        const url = h === undefined ? null : remiEntryUrl(h);
        return (
          !m.matcher &&
          url !== null &&
          (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost'))
        );
      });

      if (allRemiStyle) {
        Reflect.deleteProperty(settings.hooks, event);
        modified = true;
      }
    }

    if (modified) {
      if (settings.hooks && Object.keys(settings.hooks).length === 0) {
        Reflect.deleteProperty(settings, 'hooks');
      }
      this.writeSettings(settings);
    }
  }

  /**
   * Remove the hook entries that match the predicate, and no other entry in
   * the same matcher. Cleans up empty matchers, empty event arrays and the
   * hooks key itself. Returns true if any entry was removed.
   */
  private removeHooksWhere(
    settings: ClaudeSettings,
    predicate: (h: HookEntry, event: string) => boolean,
  ): boolean {
    if (!settings.hooks) return false;

    let modified = false;
    for (const event of Object.keys(settings.hooks)) {
      const matchers = settings.hooks[event];
      if (!matchers) continue;
      settings.hooks[event] = matchers.flatMap((m) => {
        if (!Array.isArray(m.hooks)) return [m];
        const kept = m.hooks.filter((h) => !predicate(h, event));
        if (kept.length === m.hooks.length) return [m];
        modified = true;
        return kept.length === 0 ? [] : [{ ...m, hooks: kept }];
      });
    }

    if (modified) {
      for (const event of Object.keys(settings.hooks)) {
        if (settings.hooks[event]?.length === 0) {
          Reflect.deleteProperty(settings.hooks, event);
        }
      }
      if (Object.keys(settings.hooks).length === 0) {
        Reflect.deleteProperty(settings, 'hooks');
      }
    }

    return modified;
  }

  private readSettings(): ClaudeSettings {
    let content: string;
    try {
      content = fs.readFileSync(this.settingsPath, 'utf-8');
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        'code' in err &&
        (err as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return {};
      }
      throw err;
    }

    try {
      return JSON.parse(content) as ClaudeSettings;
    } catch (err) {
      throw new Error(
        `Corrupted settings file at ${this.settingsPath}: ${err}. Fix or remove the file before running Remi.`,
      );
    }
  }

  private writeSettings(settings: ClaudeSettings): void {
    fs.writeFileSync(this.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
  }
}

/**
 * Where a hook entry posts: an HTTP hook's URL, or the one Remi's own
 * `SessionStart` command names. Null for every other command.
 */
function remiEntryUrl(entry: HookEntry): string | null {
  if (entry.type === 'http') return entry.url;
  return entry.type === 'command' ? sessionStartBridgeUrl(entry.command) : null;
}

/** TCP connect probe; resolves false on connection failure or timeout. */
function isPortReachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(500);
    function done(reachable: boolean): void {
      socket.destroy();
      resolve(reachable);
    }
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    socket.connect(port, '127.0.0.1');
  });
}
