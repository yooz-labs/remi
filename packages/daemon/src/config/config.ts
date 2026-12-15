/**
 * Config file system for Remi.
 *
 * Reads ~/.remi/config.toml and provides merged configuration with
 * priority: CLI flags > env vars > config file > built-in defaults.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DAEMON_BASE_PORT, DAEMON_PORT_RANGE, errorToString } from '@remi/shared';
import { parse as parseToml } from 'smol-toml';
import { DEFAULT_PUSH_LEASE_HOURS } from '../notifications/push-lease.ts';
import {
  type Profiles,
  parseProfiles,
  profileCheckIntervalSeconds,
  profileCheckTimeoutSeconds,
} from '../profiles/profile-config.ts';
import { remiHome } from './remi-home.ts';

const REMI_DIR = remiHome();
export const CONFIG_PATH = path.join(REMI_DIR, 'config.toml');

/** Operator-provided TLS file paths. Certificate rotation requires a restart. */
export interface DaemonTlsConfig {
  readonly certificate_file: string;
  readonly private_key_file: string;
}

/** Native pane feature gates (#1641, #1313). Restart required to apply changes. */
export interface DaemonPanesConfig {
  readonly terminal_view: boolean;
  readonly native_images: boolean;
}

const DEFAULT_DAEMON_PANES: DaemonPanesConfig = {
  // Signed direct WSS read-only terminal pane (#1641). Restart required to change.
  terminal_view: false,
  // Signed direct WSS native Claude image staging and draft insertion (#1313). Restart required.
  native_images: false,
};

/** Daemon settings (restart required to apply changes) */
export interface DaemonConfig {
  readonly tls: DaemonTlsConfig | null;
  readonly panes?: DaemonPanesConfig;
  readonly hub_auto_start: boolean;
  readonly base_port: number;
  readonly port_range: number;
  readonly bind: string;
  readonly orphan_timeout: number;
  /**
   * Keep sessions alive after the last client disconnects (tmux-style), so a
   * session created remotely survives until Claude exits or it is explicitly
   * stopped. When true (default), the orphan timeout never reaps a session;
   * set false to restore the old `orphan_timeout`-based reaping.
   */
  readonly persist_sessions: boolean;
  /**
   * Extra browser origins allowed to open a WebSocket or POST an answer (#535).
   *
   * Empty by default. remi's own clients are already covered: native clients
   * (CLI, iOS, macOS) send no `Origin` at all, the iOS WebView sends
   * `capacitor://localhost`, a dev server sends a loopback origin, and the
   * hosted client sends `https://remi.yooz.live`. This is for a web client you
   * host yourself; the daemon logs the exact line to add when it refuses one.
   */
  readonly allowed_origins: readonly string[];
}

/** Network settings */
export interface NetworkConfig {
  readonly mdns: boolean;
  readonly relay: boolean;
  readonly signaling_url: string;
}

/** Authentication settings (restart required) */
export interface AuthConfig {
  /** #873: auto and true require identity or local capability on every bind.
   * Explicit false disables authentication and prints a boot warning. */
  readonly enabled: 'auto' | boolean;
}

/** Display settings */
export interface DisplayConfig {
  readonly max_bullet_length: number;
}

/** Per-session macOS idle-sleep assertion settings (#1773, level 1). */
export interface AwakeConfig {
  readonly level1: boolean;
  readonly question_hold_minutes: number;
  readonly idle_grace_seconds: number;
  readonly stuck_busy_minutes: number;
  readonly ttl_minutes: number;
}

export const AWAKE_MAX_QUESTION_HOLD_MINUTES = 24 * 60;
export const AWAKE_MAX_IDLE_GRACE_SECONDS = 60 * 60;
export const AWAKE_MAX_STUCK_BUSY_MINUTES = 24 * 60;
export const AWAKE_MAX_TTL_MINUTES = 120;

/**
 * Turn-complete notification settings (#914). `Stop.last_assistant_message`
 * is present on the already-registered `Stop` hook (no new registration),
 * but `Stop` fires on every turn including two-second interactive ones -- a
 * push on every one is worse than nothing (the user mutes it). Gated on turn
 * DURATION so it only fires when the user plausibly walked away.
 */
export interface NotificationsConfig {
  /** Plaintext legacy push through the signaling Worker; it also needs a push secret.
   * ON by default until secure push ships end to end; the default flips at the R7 gate
   * (#1200). `false` disables it. Independent of this flag, the machine-wide activation
   * latch refuses it for good once any device enrolls over the relay. */
  readonly legacy_push_enabled: boolean;
  /** Master on/off for the turn-complete push. */
  readonly on_turn_complete: boolean;
  /**
   * Minimum turn duration (seconds, measured from the earliest hook event
   * remi saw for the turn's `prompt_id` to `Stop`) before a turn-complete
   * push fires. The right value is personal -- how long before "still
   * watching" becomes "probably walked away" -- so it is configurable rather
   * than fixed.
   */
  readonly turn_complete_min_seconds: number;
  /**
   * How long a phone keeps getting pushes after it was last seen (#1254, owner
   * decision, updated to 30 days in #1677). The phone renews it by connecting and by staying
   * connected, and the lease counts from when its connection closed;
   * disconnecting the machine in the app (legacy or secure unregister, sent only
   * while the machine is reachable) ends it at once. 0 means it never
   * expires. Hours; fractions are allowed.
   */
  readonly push_lease_hours: number;
  /**
   * Subagent (foreground or background) commands worth an informational
   * push when Claude ran them without asking (its own allow rules permitted
   * them), sent when the call finishes (#807, #1155,
   * `auto-approve/subagent-alert.ts`). A call that prompts gets its prompt's
   * notice or card instead, never this too.
   * Matched as substrings of the command (or the bare tool name for a
   * non-command tool). Moved here from `[auto_approve]` in #1125; a config
   * that still sets only `auto_approve.subagent_alert` keeps working, with a
   * deprecation notice.
   */
  readonly subagent_alert: readonly string[];
}

/**
 * Permission prompt relay settings (#1126). A main-agent permission prompt
 * holds its `PermissionRequest` hook while the card is on the phone, so the
 * phone's answer becomes the hook's response; Claude's own dialog stays on
 * screen the whole time and either answer wins.
 */
export interface PromptsConfig {
  /**
   * Seconds remi holds a wrapper permission hook for a phone answer before letting
   * go (an empty response, so Claude's dialog simply stays and the card says
   * "answer at the terminal"). 5 to 110: below the 2:00 auto-deny of Claude's
   * auto-mode fallback prompts, which counts during a hold, and below the
   * hook's registered 3600 s timeout (#1837).
   */
  readonly hold_seconds: number;
  /**
   * The hold for structured questions in wrapper sessions (#1837) and all
   * prompts in daemon or hub sessions (#1126), which have no terminal of their
   * own: after the deadline only `remi attach` can answer. 5 to 3540, below
   * the 3600 s PermissionRequest registration used by all sessions. An auto-mode
   * fallback prompt still auto-denies at 2:00 on Claude's side; that arrives
   * as a `PermissionDenied` hook (measured), which dismisses the card.
   */
  readonly daemon_hold_seconds: number;
}

/** Bounds for `prompts.hold_seconds` (#1126). */
export const HOLD_SECONDS_MIN = 5;
export const HOLD_SECONDS_MAX = 110;
/** Bounds for `prompts.daemon_hold_seconds` (#1126). */
export const DAEMON_HOLD_SECONDS_MAX = 3540;

/**
 * Terminal settings. `notify` and `status_cue` configured the auto-approve
 * terminal cue (#513); nothing has read them since #560 replaced the title
 * cue, and the auto-approve evaluator itself was removed in #1125. They are
 * still parsed so existing config files load. `status_bar` is live.
 */
export interface TerminalConfig {
  /** Unused (see the interface doc). 'osc9' | 'osc777' | 'bell' | 'off'. */
  readonly notify: 'osc9' | 'osc777' | 'bell' | 'off';
  /** Unused (see the interface doc). */
  readonly status_cue: boolean;
  /**
   * Reserve the wrapper terminal's last row for a persistent remi status bar
   * (#565). remi reports `rows - 1` to Claude so Claude never touches the last
   * row, which remi then owns — visible even while Claude shows a prompt (when
   * the native statusLine cue is hidden). Wrapper mode + a real TTY only;
   * inert otherwise. Default on; set false to keep the full height for Claude.
   */
  readonly status_bar: boolean;
}

/** Telegram settings */
export interface TelegramConfig {
  readonly enabled: boolean;
  readonly bot_token: string;
  readonly authorized_chat_ids: readonly number[];
  readonly authorized_user_ids: readonly number[];
}

/**
 * TranscriptBinder feature flags (epic #453/#499). `transcript_binder_enabled`
 * defaults ON and is the only flag left: the binder is the unconditional driver
 * of session binding (#503), and the old hook-binding path + shadow-mode compare
 * it used to select between were deleted in #470.
 */
export interface FeaturesConfig {
  /**
   * Deprecated kill-switch (#470): used to restore the pre-#453 hook-binding
   * path when false. That path no longer exists, so `false` now only logs a
   * deprecation warning at boot; the TranscriptBinder always drives.
   */
  readonly transcript_binder_enabled: boolean;
}

/** #1473: the CLI's session launch default; wire/store omission still means Claude. */
export interface HarnessConfig {
  readonly default: 'claude' | 'codex' | 'agy';
}

/** Antigravity (`agy`) permission card installation policy (#1881). */
export type AgyPermissionCardsMode = 'auto' | 'always' | 'never';

/** Antigravity (`agy`) harness settings (#1881). */
export interface AgyConfig {
  readonly permission_cards: AgyPermissionCardsMode;
  /**
   * The backend for agy sessions the hub starts (hub create requests and delegated launches).
   * Only host configuration chooses it; `"pty"` is the default.
   */
  readonly hub_backend: AgyHubBackend;
  /**
   * The absolute home directory for ACP launches. Absent means ACP is unavailable. Config
   * validation checks only the path's shape; existence and ownership are checked at launch.
   */
  readonly acp_home?: string;
}

/** The backend for hub-started Antigravity sessions. */
export type AgyHubBackend = 'pty' | 'acp';

const AGY_KEYS: ReadonlySet<string> = new Set(['permission_cards', 'hub_backend', 'acp_home']);

/** Complete Remi configuration */
export interface RemiConfig {
  readonly profiles: Profiles;
  readonly harness: HarnessConfig;
  readonly agy: AgyConfig;
  readonly daemon: DaemonConfig;
  readonly awake: AwakeConfig;
  readonly network: NetworkConfig;
  readonly auth: AuthConfig;
  readonly display: DisplayConfig;
  readonly terminal: TerminalConfig;
  readonly telegram: TelegramConfig;
  readonly features: FeaturesConfig;
  readonly notifications: NotificationsConfig;
  readonly prompts: PromptsConfig;
}

/** Built-in defaults used when no config file or CLI flags are provided */
export const DEFAULT_CONFIG: RemiConfig = {
  profiles: { entries: {}, notices: [] },
  harness: { default: 'claude' },
  agy: { permission_cards: 'auto', hub_backend: 'pty' },
  awake: {
    level1: true,
    question_hold_minutes: 30,
    idle_grace_seconds: 120,
    stuck_busy_minutes: 15,
    ttl_minutes: 20,
  },
  daemon: {
    tls: null,
    hub_auto_start: true,
    base_port: DAEMON_BASE_PORT,
    port_range: DAEMON_PORT_RANGE,
    // #880/#873: remote binding remains opt-in; auth defaults on for every bind.
    bind: '127.0.0.1',
    orphan_timeout: 300,
    persist_sessions: true,
    allowed_origins: [],
  },
  network: {
    mdns: true,
    // Off by default (#1193/#1198). Only the authenticated hub opts into v2
    // with --relay or this setting; --no-relay wins. Session daemons never
    // register a relay. Permanent-code mode is retired. R4 client and R7
    // deployed/hardware acceptance remain pending.
    relay: false,
    signaling_url: 'wss://remi-signaling.yooz.workers.dev',
  },
  auth: {
    enabled: 'auto',
  },
  display: {
    max_bullet_length: 500,
  },
  terminal: {
    // Fires only when auto-approve is enabled and escalates; osc9 reaches
    // iTerm2/Ghostty. The animated title is a subtle in-terminal cue.
    notify: 'osc9',
    status_cue: true,
    // Reserve the last terminal row for an always-visible remi status bar in
    // wrapper mode (#565). Default on; off-able for users who want every row.
    status_bar: true,
  },
  telegram: {
    enabled: false,
    bot_token: '',
    authorized_chat_ids: [],
    authorized_user_ids: [],
  },
  features: {
    // The TranscriptBinder is the unconditional session-binding driver (epic
    // #499 / #503) and is the single source of truth for the live session.
    // `REMI_TRANSCRIPT_BINDER_ENABLED=false` no longer restores an alternate
    // path (deleted in #470); it only logs a deprecation warning at boot.
    transcript_binder_enabled: true,
  },
  notifications: {
    legacy_push_enabled: true,
    on_turn_complete: true,
    // 60s: long enough that a normal interactive turn (seconds) never fires
    // it, short enough to still be useful for "went to get coffee" absences.
    // Personal preference varies a lot here, hence configurable.
    turn_complete_min_seconds: 60,
    // Default: ask to continue after 30 days without authenticated use (#1679).
    push_lease_hours: DEFAULT_PUSH_LEASE_HOURS,
    // Subagent commands (foreground or background) worth a heads-up when
    // Claude ran them without asking (#807, #1155; a call that prompts is
    // shown as its prompt).
    // Irreversible-only by default: these are things you cannot undo, so a
    // banner is warranted even at the cost of an occasional false positive.
    // Broad-but-common patterns (curl, wget, ssh, scp) are deliberately NOT
    // defaulted — on a session driving many agents they fire on benign traffic
    // and a banner nobody reads is worse than no banner. Add them per machine.
    subagent_alert: [
      'rm -rf',
      'rm -f',
      'push --force',
      'push -f ',
      'reset --hard',
      'DROP TABLE',
      'TRUNCATE',
      'sudo ',
      'chmod 777',
    ],
  },
  prompts: {
    // 90 s: long enough to reach a phone in a pocket, short enough to stay
    // under the 2:00 auto-deny of auto-mode fallback prompts (#1126).
    hold_seconds: 90,
    // 59 min: a daemon or hub session has no terminal, so the phone is the
    // way to answer; below the 3600 s hook registration (#1126).
    daemon_hold_seconds: 3540,
  },
};

/**
 * Deep merge a partial config into a base config.
 * Only applies values that are present in the partial; preserves defaults for the rest.
 */
function deepMerge(base: RemiConfig, partial: Record<string, unknown>): RemiConfig {
  // biome-ignore lint/suspicious/noExplicitAny: generic merge utility
  function mergeSection(defaults: any, overrides: Record<string, unknown> | undefined): any {
    if (!overrides) return defaults;
    const result = { ...defaults };
    for (const key of Object.keys(defaults)) {
      if (key in overrides) {
        result[key] = overrides[key];
      }
    }
    return result;
  }

  // acp_home has no default, so the generic merge (default keys only) would drop it.
  function mergeAgy(
    defaults: AgyConfig,
    overrides: Record<string, unknown> | undefined,
  ): AgyConfig {
    const merged = mergeSection(defaults, overrides);
    if (overrides && 'acp_home' in overrides) merged.acp_home = overrides['acp_home'];
    return merged;
  }

  const rawDaemon = partial['daemon'] as Record<string, unknown> | undefined;
  const mergedDaemon = mergeSection(base.daemon, rawDaemon);
  if (rawDaemon && 'panes' in rawDaemon) {
    mergedDaemon.panes = mergeSection(
      base.daemon.panes ?? DEFAULT_DAEMON_PANES,
      rawDaemon['panes'] as Record<string, unknown> | undefined,
    );
  } else if (base.daemon.panes !== undefined) {
    mergedDaemon.panes = { ...base.daemon.panes };
  }

  return {
    profiles: parseProfiles(partial['profiles']),
    harness: mergeSection(base.harness, partial['harness'] as Record<string, unknown> | undefined),
    agy: mergeAgy(base.agy, partial['agy'] as Record<string, unknown> | undefined),
    daemon: mergedDaemon,
    awake: mergeSection(base.awake, partial['awake'] as Record<string, unknown> | undefined),
    network: mergeSection(base.network, partial['network'] as Record<string, unknown> | undefined),
    auth: mergeSection(base.auth, partial['auth'] as Record<string, unknown> | undefined),
    display: mergeSection(base.display, partial['display'] as Record<string, unknown> | undefined),
    terminal: mergeSection(
      base.terminal,
      partial['terminal'] as Record<string, unknown> | undefined,
    ),
    telegram: mergeSection(
      base.telegram,
      partial['telegram'] as Record<string, unknown> | undefined,
    ),
    features: mergeSection(
      base.features,
      partial['features'] as Record<string, unknown> | undefined,
    ),
    notifications: mergeSection(
      base.notifications,
      partial['notifications'] as Record<string, unknown> | undefined,
    ),
    prompts: mergeSection(base.prompts, partial['prompts'] as Record<string, unknown> | undefined),
  };
}

/**
 * A loaded config plus what a boot notice must say about settings that no
 * longer exist (#1125, ADR 0030). The notice itself is built and printed by
 * the caller (`cli/auto-approve-removal.ts`), once, at boot; loading never
 * fails because of these keys.
 */
export interface LoadedConfig {
  readonly config: RemiConfig;
  readonly removedRequireLocalAuth: boolean;
  /** Top-level keys present in the removed `[auto_approve]` table, sorted.
   *  Empty when the file has no such table. */
  readonly removedAutoApproveKeys: readonly string[];
  /** True when `[notifications] subagent_alert` was absent and the legacy
   *  `auto_approve.subagent_alert` list was used in its place. */
  readonly subagentAlertFromLegacy: boolean;
}

/**
 * Load config from ~/.remi/config.toml, merged with defaults.
 * Returns DEFAULT_CONFIG if no config file exists.
 * Throws if the file exists but cannot be read or has invalid TOML.
 */
export function loadConfig(configPath: string = CONFIG_PATH): RemiConfig {
  return loadConfigWithNotices(configPath).config;
}

/** `loadConfig`, plus the removed-settings facts a boot notice needs. */
export function loadConfigWithNotices(configPath: string = CONFIG_PATH): LoadedConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        config: deepMerge(DEFAULT_CONFIG, {}),
        removedAutoApproveKeys: [],
        subagentAlertFromLegacy: false,
        removedRequireLocalAuth: false,
      };
    }
    throw new Error(
      `Cannot read config file ${configPath}: ${errorToString(err)}. Fix file permissions or remove the file to use defaults.`,
    );
  }

  return parseConfigText(raw, configPath);
}

/** Validate configuration text through the same path as a file load. */
export function parseConfigText(raw: string, configPath: string = CONFIG_PATH): LoadedConfig {
  try {
    let parsed: Record<string, unknown>;
    try {
      parsed = parseToml(raw) as Record<string, unknown>;
    } catch {
      // A syntax error can quote pasted private material, including a malformed TLS path.
      throw new Error('TOML_PARSE_FAILED: unable to parse configuration');
    }
    validateHarnessTable(parsed['harness'], configPath);
    validateAgyTable(parsed['agy'], configPath);
    validateAwakeTable(parsed['awake'], configPath);
    const daemon = parsed['daemon'];
    if (daemon !== undefined) {
      if (typeof daemon !== 'object' || daemon === null || Array.isArray(daemon)) {
        throw new Error('TLS_CONFIG_INVALID: daemon must be a table');
      }
      if ('tls' in daemon) assertDaemonTlsConfig((daemon as Record<string, unknown>)['tls']);
      if ('panes' in daemon) validateDaemonPanesTable((daemon as Record<string, unknown>)['panes']);
    }
    const merged = deepMerge(DEFAULT_CONFIG, parsed);
    const legacy = legacyAutoApprove(parsed);
    const config = legacy.subagentAlert
      ? {
          ...merged,
          notifications: { ...merged.notifications, subagent_alert: legacy.subagentAlert },
        }
      : merged;
    validateAuth(config.auth, configPath);
    validateAgy(config.agy, configPath);
    validateAwake(config.awake, configPath);
    validateTerminal(config.terminal, configPath);
    validateDaemon(config.daemon, configPath);
    validateNotifications(config.notifications, configPath);
    validatePrompts(config.prompts, configPath);
    return {
      config,
      removedRequireLocalAuth:
        typeof parsed['daemon'] === 'object' &&
        parsed['daemon'] !== null &&
        'require_local_auth' in parsed['daemon'],
      removedAutoApproveKeys: legacy.keys,
      subagentAlertFromLegacy: legacy.subagentAlert !== undefined,
    };
  } catch (err) {
    throw new Error(
      `Invalid TOML in ${configPath}: ${errorToString(err)}. Fix the syntax or delete the file to use defaults.`,
    );
  }
}

function validateAwakeTable(table: unknown, configPath: string): void {
  if (table === undefined) return;
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error(`Invalid awake in ${configPath}: expected a table`);
  }
  const prototype = Object.getPrototypeOf(table);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`Invalid awake in ${configPath}: expected a table`);
  }
  const supported = new Set([
    'level1',
    'question_hold_minutes',
    'idle_grace_seconds',
    'stuck_busy_minutes',
    'ttl_minutes',
  ]);
  const unknown = Object.keys(table).filter((key) => !supported.has(key));
  if (unknown.length > 0) {
    throw new Error(`Invalid awake in ${configPath}: unsupported key(s): ${unknown.join(', ')}`);
  }
}

function validateAwake(cfg: AwakeConfig, configPath: string): void {
  if (typeof cfg.level1 !== 'boolean') {
    throw new Error(`Invalid awake.level1 in ${configPath}: must be a boolean (true/false).`);
  }
  const ranges: ReadonlyArray<readonly [keyof AwakeConfig, number, string]> = [
    ['question_hold_minutes', AWAKE_MAX_QUESTION_HOLD_MINUTES, 'minutes'],
    ['idle_grace_seconds', AWAKE_MAX_IDLE_GRACE_SECONDS, 'seconds'],
    ['stuck_busy_minutes', AWAKE_MAX_STUCK_BUSY_MINUTES, 'minutes'],
    ['ttl_minutes', AWAKE_MAX_TTL_MINUTES, 'minutes'],
  ];
  for (const [key, max, unit] of ranges) {
    const value: unknown = cfg[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(
        `Invalid awake.${key} in ${configPath}: must be a positive integer from 1 to ${max} ${unit}.`,
      );
    }
  }
}

/** Validate before merging: scalar/array tables and unknown keys must not disappear. */
function validateHarnessTable(table: unknown, configPath: string): void {
  if (table === undefined) return;
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error(`Invalid harness in ${configPath}: expected a table with default`);
  }
  const prototype = Object.getPrototypeOf(table);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`Invalid harness in ${configPath}: expected a table with default`);
  }
  if (Object.keys(table).some((key) => key !== 'default')) {
    throw new Error(`Invalid harness in ${configPath}: only default is supported`);
  }
  const value = (table as Record<string, unknown>)['default'];
  if (value !== undefined && value !== 'claude' && value !== 'codex' && value !== 'agy') {
    throw new Error(
      `Invalid harness.default in ${configPath}: expected "claude", "codex" or "agy"`,
    );
  }
}

/** Validate `[agy]` before merging so non-table values and unknown keys fail closed (#1881). */
function validateAgyTable(table: unknown, configPath: string): void {
  if (table === undefined) return;
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error(`Invalid agy in ${configPath}: expected a table with permission_cards`);
  }
  const prototype = Object.getPrototypeOf(table);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`Invalid agy in ${configPath}: expected a table with permission_cards`);
  }
  const unknown = Object.keys(table).filter((key) => !AGY_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(`Invalid agy in ${configPath}: unsupported key(s): ${unknown.join(', ')}`);
  }
  const record = table as Record<string, unknown>;
  const value = record['permission_cards'];
  if (value !== undefined && value !== 'auto' && value !== 'always' && value !== 'never') {
    throw new Error(
      `Invalid agy.permission_cards in ${configPath}: expected "auto", "always" or "never"`,
    );
  }
  if (record['hub_backend'] !== undefined) assertAgyHubBackend(record['hub_backend'], configPath);
  if ('acp_home' in record) assertAgyAcpHome(record['acp_home'], configPath);
}

function assertAgyHubBackend(value: unknown, configPath: string): void {
  if (value !== 'pty' && value !== 'acp') {
    throw new Error(`Invalid agy.hub_backend in ${configPath}: expected "pty" or "acp"`);
  }
}

/** Shape only: no filesystem access here; the launch checks existence and ownership. */
function assertAgyAcpHome(value: unknown, configPath: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    value.startsWith('~') ||
    !path.isAbsolute(value) ||
    path.resolve(value) !== value
  ) {
    throw new Error(`Invalid agy.acp_home in ${configPath}: expected an absolute path`);
  }
}

/** #1881: only exact enum values may reach Antigravity permission card installation. */
function validateAgy(cfg: AgyConfig, configPath: string): void {
  const mode: unknown = cfg?.permission_cards;
  if (mode !== 'auto' && mode !== 'always' && mode !== 'never') {
    throw new Error(
      `Invalid agy.permission_cards in ${configPath}: expected "auto", "always" or "never"`,
    );
  }
  assertAgyHubBackend(cfg.hub_backend, configPath);
  if (cfg.acp_home !== undefined) assertAgyAcpHome(cfg.acp_home, configPath);
}

/** #873: only exact enum values may reach the authentication decision. */
function validateAuth(auth: AuthConfig, configPath: string): void {
  const enabled: unknown = auth?.enabled;
  if (enabled !== 'auto' && enabled !== true && enabled !== false) {
    throw new Error(`Invalid auth.enabled in ${configPath}: expected "auto", true or false`);
  }
}

/**
 * What survives of a removed `[auto_approve]` table (#1125). Its keys are
 * reported, never validated: a stale value of any shape must not stop the
 * daemon from starting. The one setting that moved, `subagent_alert`, is
 * honored from here only when `[notifications] subagent_alert` is unset and
 * the legacy value is a list of strings.
 */
function legacyAutoApprove(parsed: Record<string, unknown>): {
  keys: readonly string[];
  subagentAlert: readonly string[] | undefined;
} {
  if (!('auto_approve' in parsed)) return { keys: [], subagentAlert: undefined };
  const table = parsed['auto_approve'];
  if (table === null || typeof table !== 'object' || Array.isArray(table)) {
    return { keys: ['auto_approve'], subagentAlert: undefined };
  }
  const t = table as Record<string, unknown>;
  const notifications = parsed['notifications'] as Record<string, unknown> | undefined;
  const legacyAlert = t['subagent_alert'];
  const subagentAlert =
    (notifications === undefined || !('subagent_alert' in notifications)) &&
    Array.isArray(legacyAlert) &&
    legacyAlert.every((p) => typeof p === 'string')
      ? (legacyAlert as readonly string[])
      : undefined;
  // A legacy subagent_alert that is still honored is not "ignored": it gets
  // its own "move it" line in the boot notice instead.
  const keys = Object.keys(t)
    .filter((k) => !(k === 'subagent_alert' && subagentAlert !== undefined))
    .sort();
  return { keys, subagentAlert };
}

/**
 * Validate `[daemon]` entries whose runtime type is load-bearing (#535).
 *
 * `allowed_origins` widens who may answer a permission prompt, so a wrong type
 * must stop the daemon rather than degrade quietly. Written as a string
 * (`allowed_origins = "https://x"`) it would still be truthy and `.includes()`
 * would then substring-match origins against it, which is not what anyone meant.
 */
function validateDaemon(cfg: DaemonConfig, configPath: string): void {
  if (typeof cfg.hub_auto_start !== 'boolean') {
    throw new Error(
      `Invalid daemon.hub_auto_start in ${configPath}: must be a boolean (true/false).`,
    );
  }
  assertDaemonTlsConfig(cfg.tls);
  assertDaemonPanesConfig(cfg.panes, configPath);
  const v: unknown = cfg.allowed_origins;
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
    throw new Error(
      `Invalid daemon.allowed_origins in ${configPath}: must be an array of origin strings, got ${typeof v === 'string' ? `string "${v}"` : typeof v}. Example: allowed_origins = ["https://remi.example.com"]`,
    );
  }
  for (const origin of v) {
    // An origin is scheme + host + optional port. A path, a query, or a
    // trailing slash never appears in an `Origin` header, so an entry carrying
    // one can never match and is a silent no-op: refuse it instead.
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(
        `Invalid daemon.allowed_origins entry "${origin}" in ${configPath}: not a URL. Use scheme://host[:port], e.g. "https://remi.example.com".`,
      );
    }
    if (parsed.origin !== origin) {
      throw new Error(
        `Invalid daemon.allowed_origins entry "${origin}" in ${configPath}: an Origin header carries no path, query, or trailing slash, so this entry would never match. Use "${parsed.origin}".`,
      );
    }
  }
}

/** Validate `[notifications]` has correct runtime types (#914). */
function validateNotifications(cfg: NotificationsConfig, configPath: string): void {
  if (typeof cfg.legacy_push_enabled !== 'boolean') {
    throw new Error(
      `Invalid notifications.legacy_push_enabled in ${configPath}: must be a boolean (true/false).`,
    );
  }
  if (
    !Array.isArray(cfg.subagent_alert) ||
    !cfg.subagent_alert.every((p: unknown) => typeof p === 'string')
  ) {
    throw new Error(
      `Invalid notifications.subagent_alert in ${configPath}: must be an array of strings. Example: subagent_alert = ["rm -rf", "push --force"]`,
    );
  }
  if (typeof cfg.on_turn_complete !== 'boolean') {
    throw new Error(
      `Invalid notifications.on_turn_complete in ${configPath}: must be a boolean (true/false), got ${typeof cfg.on_turn_complete === 'string' ? `string "${cfg.on_turn_complete}"` : typeof cfg.on_turn_complete}. Example: on_turn_complete = true`,
    );
  }
  if (
    typeof cfg.turn_complete_min_seconds !== 'number' ||
    !Number.isFinite(cfg.turn_complete_min_seconds) ||
    cfg.turn_complete_min_seconds < 0
  ) {
    throw new Error(
      `Invalid notifications.turn_complete_min_seconds in ${configPath}: must be a non-negative number (seconds), got ${typeof cfg.turn_complete_min_seconds === 'string' ? `string "${cfg.turn_complete_min_seconds}"` : typeof cfg.turn_complete_min_seconds}. Example: turn_complete_min_seconds = 60`,
    );
  }
  if (
    typeof cfg.push_lease_hours !== 'number' ||
    !Number.isFinite(cfg.push_lease_hours) ||
    cfg.push_lease_hours < 0
  ) {
    throw new Error(
      `Invalid notifications.push_lease_hours in ${configPath}: must be a non-negative number (hours; 0 never expires), got ${typeof cfg.push_lease_hours === 'string' ? `string "${cfg.push_lease_hours}"` : typeof cfg.push_lease_hours}. Example: push_lease_hours = 24`,
    );
  }
}

/**
 * Validate `[prompts]` (#1126). An out-of-range hold is refused rather than
 * clamped: above 110 s an auto-mode fallback prompt can auto-deny while remi
 * still holds it, and below 5 s the card would be released before it can
 * reach a phone.
 */
function validatePrompts(cfg: PromptsConfig, configPath: string): void {
  const check = (key: string, v: unknown, max: number, example: number): void => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < HOLD_SECONDS_MIN || v > max) {
      throw new Error(
        `Invalid prompts.${key} in ${configPath}: must be a number of seconds from ${HOLD_SECONDS_MIN} to ${max}, got ${typeof v === 'string' ? `string "${v}"` : String(v)}. Example: ${key} = ${example}`,
      );
    }
  };
  check('hold_seconds', cfg.hold_seconds, HOLD_SECONDS_MAX, 90);
  check('daemon_hold_seconds', cfg.daemon_hold_seconds, DAEMON_HOLD_SECONDS_MAX, 3540);
}

/** Validate the terminal cue section has correct runtime types. */
function validateTerminal(cfg: TerminalConfig, configPath: string): void {
  const channels = ['osc9', 'osc777', 'bell', 'off'];
  if (!channels.includes(cfg.notify)) {
    throw new Error(
      `Invalid terminal.notify in ${configPath}: must be one of ${channels.map((c) => `"${c}"`).join(', ')}, got ${typeof cfg.notify === 'string' ? `"${cfg.notify}"` : typeof cfg.notify}.`,
    );
  }
  if (typeof cfg.status_cue !== 'boolean') {
    throw new Error(
      `Invalid terminal.status_cue in ${configPath}: must be a boolean (true/false), got ${typeof cfg.status_cue === 'string' ? `string "${cfg.status_cue}"` : typeof cfg.status_cue}.`,
    );
  }
  if (typeof cfg.status_bar !== 'boolean') {
    throw new Error(
      `Invalid terminal.status_bar in ${configPath}: must be a boolean (true/false), got ${typeof cfg.status_bar === 'string' ? `string "${cfg.status_bar}"` : typeof cfg.status_bar}.`,
    );
  }
}

/** Validate `[daemon.panes]` before merging discards unknown keys or non-table values (#1641, #1313). */
function validateDaemonPanesTable(table: unknown): void {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error('PANES_CONFIG_INVALID: daemon.panes must be a table');
  }
  const prototype = Object.getPrototypeOf(table);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('PANES_CONFIG_INVALID: daemon.panes must be a table');
  }
  const record = table as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'terminal_view' && key !== 'native_images') {
      throw new Error('PANES_CONFIG_INVALID: daemon.panes contains an unsupported key');
    }
  }
  if ('terminal_view' in record && typeof record['terminal_view'] !== 'boolean') {
    throw new Error('PANES_CONFIG_INVALID: daemon.panes.terminal_view must be a boolean');
  }
  if ('native_images' in record && typeof record['native_images'] !== 'boolean') {
    throw new Error('PANES_CONFIG_INVALID: daemon.panes.native_images must be a boolean');
  }
}

/** Validate the merged `daemon.panes` settings fail-closed (#1641, #1313). */
export function assertDaemonPanesConfig(
  value: unknown,
  configPath: string = CONFIG_PATH,
): asserts value is DaemonPanesConfig | undefined {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`PANES_CONFIG_INVALID: daemon.panes in ${configPath} must be a table`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`PANES_CONFIG_INVALID: daemon.panes in ${configPath} must be a table`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'terminal_view' && key !== 'native_images') {
      throw new Error(
        `PANES_CONFIG_INVALID: daemon.panes in ${configPath} contains an unsupported key`,
      );
    }
  }
  if (typeof record['terminal_view'] !== 'boolean') {
    throw new Error(
      `PANES_CONFIG_INVALID: daemon.panes.terminal_view in ${configPath} must be a boolean`,
    );
  }
  if (typeof record['native_images'] !== 'boolean') {
    throw new Error(
      `PANES_CONFIG_INVALID: daemon.panes.native_images in ${configPath} must be a boolean`,
    );
  }
}

/** Validate the complete TLS table before merging can discard unknown fields. */
export function assertDaemonTlsConfig(value: unknown): asserts value is DaemonTlsConfig | null {
  if (value === null) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      'TLS_CONFIG_INVALID: daemon.tls requires certificate_file and private_key_file',
    );
  }
  const table = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(table);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.keys(table).length !== 2 ||
    Object.keys(table).some((key) => key !== 'certificate_file' && key !== 'private_key_file')
  ) {
    throw new Error(
      'TLS_CONFIG_INVALID: daemon.tls requires exactly certificate_file and private_key_file',
    );
  }
  for (const key of ['certificate_file', 'private_key_file']) {
    const path = table[key];
    if (
      typeof path !== 'string' ||
      path.trim().length === 0 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(path)
    ) {
      throw new Error(
        'TLS_CONFIG_INVALID: certificate_file and private_key_file must be nonempty paths without controls',
      );
    }
  }
}

/**
 * Apply environment variable overrides to a config.
 * Env vars take precedence over config file values.
 */
export function applyEnvOverrides(config: RemiConfig): RemiConfig {
  assertDaemonTlsConfig(config.daemon.tls);
  assertDaemonPanesConfig(config.daemon.panes, CONFIG_PATH);
  validateAuth(config.auth, CONFIG_PATH);
  validateAgy(config.agy, CONFIG_PATH);
  validateAwake(config.awake, CONFIG_PATH);
  const env = process.env;

  const daemon = { ...config.daemon };
  const network = { ...config.network };
  const display = { ...config.display };
  const terminal = { ...config.terminal };
  const telegram = { ...config.telegram };

  // REMI_PORT overrides base_port
  if (env['REMI_PORT']) {
    const port = Number.parseInt(env['REMI_PORT'], 10);
    if (!Number.isNaN(port) && port > 0) {
      (daemon as { base_port: number }).base_port = port;
    }
  }

  // REMI_MAX_BULLET_LENGTH overrides max_bullet_length
  if (env['REMI_MAX_BULLET_LENGTH']) {
    const len = Number.parseInt(env['REMI_MAX_BULLET_LENGTH'], 10);
    if (!Number.isNaN(len) && len >= 0) {
      (display as { max_bullet_length: number }).max_bullet_length = len;
    }
  }

  // Terminal cue env vars
  const tn = env['REMI_TERMINAL_NOTIFY'];
  if (tn === 'osc9' || tn === 'osc777' || tn === 'bell' || tn === 'off') {
    (terminal as { notify: TerminalConfig['notify'] }).notify = tn;
  }
  if (env['REMI_TERMINAL_STATUS_CUE'] === 'true') {
    (terminal as { status_cue: boolean }).status_cue = true;
  } else if (env['REMI_TERMINAL_STATUS_CUE'] === 'false') {
    (terminal as { status_cue: boolean }).status_cue = false;
  }
  if (env['REMI_TERMINAL_STATUS_BAR'] === 'true') {
    (terminal as { status_bar: boolean }).status_bar = true;
  } else if (env['REMI_TERMINAL_STATUS_BAR'] === 'false') {
    (terminal as { status_bar: boolean }).status_bar = false;
  }

  // Telegram env vars
  if (env['TELEGRAM_BOT_TOKEN']) {
    (telegram as { bot_token: string }).bot_token = env['TELEGRAM_BOT_TOKEN'];
    // Having a token implies enabled, unless explicitly disabled
    if (env['TELEGRAM_ENABLED'] !== 'false') {
      (telegram as { enabled: boolean }).enabled = true;
    }
  }
  if (env['TELEGRAM_ENABLED'] === 'false') {
    (telegram as { enabled: boolean }).enabled = false;
  }
  if (env['TELEGRAM_AUTHORIZED_CHAT_IDS']) {
    // biome-ignore lint/suspicious/noExplicitAny: overriding readonly property
    (telegram as any).authorized_chat_ids = env['TELEGRAM_AUTHORIZED_CHAT_IDS']
      .split(',')
      .map(Number)
      .filter((n) => !Number.isNaN(n));
  }
  if (env['TELEGRAM_AUTHORIZED_USER_IDS']) {
    // biome-ignore lint/suspicious/noExplicitAny: overriding readonly property
    (telegram as any).authorized_user_ids = env['TELEGRAM_AUTHORIZED_USER_IDS']
      .split(',')
      .map(Number)
      .filter((n) => !Number.isNaN(n));
  }

  // Deprecated kill-switch (#470/#503): the TranscriptBinder drives session
  // binding unconditionally now, so this flag has no effect on behavior; it is
  // read only so an operator's existing env var doesn't silently vanish.
  const features = { ...config.features };
  if (env['REMI_TRANSCRIPT_BINDER_ENABLED'] === 'true') {
    (features as { transcript_binder_enabled: boolean }).transcript_binder_enabled = true;
  } else if (env['REMI_TRANSCRIPT_BINDER_ENABLED'] === 'false') {
    (features as { transcript_binder_enabled: boolean }).transcript_binder_enabled = false;
  }

  return {
    ...config,
    daemon,
    network,
    display,
    terminal,
    telegram,
    features,
  };
}

/**
 * Generate the default config file content as TOML.
 */
export function generateDefaultConfig(): string {
  return `# Remi configuration
# Priority: CLI flags > environment variables > this file > built-in defaults
# Run 'remi reload' to validate changes. Restart the daemon to apply.

# [profiles.work]
# label = "Work"
# [profiles.work.claude]
# expects = "subscription"

[harness]
# CLI session launches only; remi claude/remi codex/remi agy and --harness override this.
default = "${DEFAULT_CONFIG.harness.default}"

[agy]
# Antigravity PreToolUse permission cards (#1881): "auto" | "always" | "never".
# "auto" omits holds for --mode auto, --dangerously-skip-permissions, and local
# terminals without an explicit --mode; holds only run_command for --mode accept-edits;
# and holds write/command tools in headless sessions or explicit --mode plan / default.
permission_cards = "${DEFAULT_CONFIG.agy.permission_cards}"
# Backend for agy sessions the hub starts (hub create requests and delegated launches):
# "pty" | "acp". Only this host setting chooses it; "acp" also needs acp_home.
hub_backend = "${DEFAULT_CONFIG.agy.hub_backend}"
# Absolute home directory for ACP launches. No default: unset means ACP is unavailable.
# acp_home = "/absolute/path"

[awake]
# Hold only against idle system sleep while a session has real work; macOS only.
# Session daemons and plain wrapper sessions hold; the hub (remi serve) does not.
# Level 1 does not keep the display on or override lid-close or low-battery sleep.
# No battery floor yet: level 1 holds at any charge. level1_battery_floor_percent
# arrives with a later slice and is rejected as an unknown key until then.
level1 = ${DEFAULT_CONFIG.awake.level1}
# Maximum time a pending question holds the Mac awake, at most this cap even
# while activity continues (1 to ${AWAKE_MAX_QUESTION_HOLD_MINUTES} minutes).
question_hold_minutes = ${DEFAULT_CONFIG.awake.question_hold_minutes}
# Delay before releasing after work becomes idle (1 to ${AWAKE_MAX_IDLE_GRACE_SECONDS} seconds).
idle_grace_seconds = ${DEFAULT_CONFIG.awake.idle_grace_seconds}
# Release stale busy or turn-open state after no activity (1 to ${AWAKE_MAX_STUCK_BUSY_MINUTES} minutes).
stuck_busy_minutes = ${DEFAULT_CONFIG.awake.stuck_busy_minutes}
# Maximum lifetime of each caffeinate holder before it is renewed (1 to ${AWAKE_MAX_TTL_MINUTES} minutes).
ttl_minutes = ${DEFAULT_CONFIG.awake.ttl_minutes}

[daemon]
# Start a hub before local interactive sessions when none is running.
hub_auto_start = ${DEFAULT_CONFIG.daemon.hub_auto_start}
base_port = ${DEFAULT_CONFIG.daemon.base_port}
port_range = ${DEFAULT_CONFIG.daemon.port_range}
bind = "${DEFAULT_CONFIG.daemon.bind}"
orphan_timeout = ${DEFAULT_CONFIG.daemon.orphan_timeout}  # seconds (ignored when persist_sessions = true)
persist_sessions = ${DEFAULT_CONFIG.daemon.persist_sessions}  # keep sessions alive after disconnect (tmux-style)
# Extra browser origins allowed to connect (#535). remi's own clients need no
# entry here: native clients send no Origin, the iOS app sends
# capacitor://localhost, and the hosted client sends https://remi.yooz.live.
# Only a web client you host yourself does. Example:
#   allowed_origins = ["https://remi.example.com"]
allowed_origins = []

# Optional public HTTPS/WSS. Remove this whole table to disable TLS.
# Paths are absolute or relative to this config file; no tilde expansion.
# Certificate/key changes require restarting remi. Secure app/QR discovery is pending.
# [daemon.tls]
# certificate_file = "certificates/server.pem"
# private_key_file = "certificates/server.key"

# [daemon.panes]
# Signed direct WSS read-only terminal pane (restart required). Kept off by default (#1641).
# terminal_view = ${DEFAULT_DAEMON_PANES.terminal_view}
# Signed direct WSS native Claude image staging and draft insertion (restart required). Kept off by default (#1313).
# native_images = ${DEFAULT_DAEMON_PANES.native_images}

[network]
mdns = ${DEFAULT_CONFIG.network.mdns}
# Opt-in authenticated hub relay (#1198); client/deployed acceptance pending.
# remi serve --relay opts in; --no-relay wins. Pair locally with remi pair --relay.
relay = ${DEFAULT_CONFIG.network.relay}
signaling_url = "${DEFAULT_CONFIG.network.signaling_url}"

[auth]
enabled = "${DEFAULT_CONFIG.auth.enabled}"  # "auto" | true | false

[display]
max_bullet_length = ${DEFAULT_CONFIG.display.max_bullet_length}  # 0 = disabled

[terminal]
notify = "${DEFAULT_CONFIG.terminal.notify}"        # unused; kept so older configs load
status_cue = ${DEFAULT_CONFIG.terminal.status_cue}     # unused; kept so older configs load
status_bar = ${DEFAULT_CONFIG.terminal.status_bar}     # reserve the last terminal row for a remi status bar (#565)

[telegram]
enabled = ${DEFAULT_CONFIG.telegram.enabled}
bot_token = ""
authorized_chat_ids = []
authorized_user_ids = []

[notifications]
# Plaintext legacy push is on by default until secure push ships end to end
# (the default flips at the R7 gate, #1200); it also needs a push secret.
# Set false to disable it. Once any device enrolls over the relay, this
# machine never sends plaintext push again, whatever this setting says.
legacy_push_enabled = ${DEFAULT_CONFIG.notifications.legacy_push_enabled}
# Push "<session>: turn complete" with Claude's actual last message when a
# turn runs long (#914). Stop fires on EVERY turn, including two-second
# interactive ones, so this is gated on duration: below the threshold you are
# presumably still watching and a push would just be noise you learn to
# ignore. Above it, you plausibly walked away and a lock-screen ping is the
# whole point of remi. Never fires on a stop-hook re-entry (the turn is not
# actually done yet) or with no device registered.
on_turn_complete = ${DEFAULT_CONFIG.notifications.on_turn_complete}
turn_complete_min_seconds = ${DEFAULT_CONFIG.notifications.turn_complete_min_seconds}  # tune to taste; there is no "right" value
# A phone stops getting pushes from this machine this many hours after it was
# last connected; staying connected renews it (#1254). Disconnecting this
# machine in the app ends it at once, if the machine is reachable then.
# 0 means pushes never expire.
push_lease_hours = ${DEFAULT_CONFIG.notifications.push_lease_hours}
# Subagent commands (foreground or background) worth an informational push
# when Claude ran them without asking (your allow rules permitted them); sent
# when the command finishes (#807). A command that asks for permission shows
# as its prompt instead. Substring match on the command. Irreversible-only by default; add
# broad ones (curl, ssh) per machine if you want them.
subagent_alert = [${DEFAULT_CONFIG.notifications.subagent_alert.map((p) => `"${p}"`).join(', ')}]

[prompts]
# How long remi holds a Claude permission prompt for your phone's answer
# (#1126). Claude's own dialog stays in the terminal the whole time, and
# whichever answer comes first wins. After this many seconds the phone card
# says "answer at the terminal" and the terminal dialog stays up. 5 to 110.
hold_seconds = ${DEFAULT_CONFIG.prompts.hold_seconds}
# Also the safety cap for AskUserQuestion and ExitPlanMode in wrapper mode
# (#1837), and the hold for daemon or hub sessions, which have no terminal
# of their own (after the deadline use remi attach). 5 to 3540.
daemon_hold_seconds = ${DEFAULT_CONFIG.prompts.daemon_hold_seconds}
`;
}

/**
 * Write the default config file to disk.
 * Returns the path written to.
 */
export function initConfigFile(configPath: string = CONFIG_PATH): string {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  try {
    fs.writeFileSync(configPath, generateDefaultConfig(), {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Config file already exists: ${configPath}`);
    }
    throw err;
  }
  return configPath;
}

/**
 * Format a RemiConfig as a readable string for display.
 */
export function formatConfig(config: RemiConfig, configPath: string = CONFIG_PATH): string {
  const fileExists = fs.existsSync(configPath);
  const lines: string[] = [];

  lines.push(`Config file: ${configPath} (${fileExists ? 'loaded' : 'not found, using defaults'})`);
  lines.push('');
  lines.push('[profiles]');
  if ('error' in config.profiles) lines.push(`  ${config.profiles.error}`);
  else {
    lines.push(`  check_interval_seconds = ${profileCheckIntervalSeconds(config.profiles)}`);
    lines.push(`  check_timeout_seconds = ${profileCheckTimeoutSeconds(config.profiles)}`);
    for (const [id, profile] of Object.entries(config.profiles.entries))
      lines.push(`  ${id}  ${profile.label}`);
  }
  lines.push('');
  lines.push('[harness]');
  lines.push(`  default = "${config.harness.default}"`);
  lines.push('');
  lines.push('[agy]');
  lines.push(`  permission_cards = "${config.agy.permission_cards}"`);
  lines.push(`  hub_backend = "${config.agy.hub_backend}"`);
  lines.push(
    `  acp_home = ${config.agy.acp_home === undefined ? '(not set)' : `"${config.agy.acp_home}"`}`,
  );
  lines.push('');
  lines.push('[awake]');
  lines.push(`  level1 = ${config.awake.level1}`);
  lines.push(`  question_hold_minutes = ${config.awake.question_hold_minutes}`);
  lines.push(`  idle_grace_seconds = ${config.awake.idle_grace_seconds}`);
  lines.push(`  stuck_busy_minutes = ${config.awake.stuck_busy_minutes}`);
  lines.push(`  ttl_minutes = ${config.awake.ttl_minutes}`);
  lines.push('');
  lines.push('[daemon]');
  lines.push(`  hub_auto_start = ${config.daemon.hub_auto_start}`);
  lines.push(`  base_port = ${config.daemon.base_port}`);
  lines.push(`  port_range = ${config.daemon.port_range}`);
  lines.push(`  bind = "${config.daemon.bind}"`);
  lines.push(`  orphan_timeout = ${config.daemon.orphan_timeout}`);
  lines.push(`  persist_sessions = ${config.daemon.persist_sessions}`);
  lines.push(`  allowed_origins = ${JSON.stringify(config.daemon.allowed_origins)}`);
  lines.push(
    `  tls = ${config.daemon.tls === null ? 'disabled' : 'configured (restart required)'}`,
  );
  lines.push('');
  lines.push('[daemon.panes]');
  lines.push(`  terminal_view = ${config.daemon.panes?.terminal_view ?? false}`);
  lines.push(`  native_images = ${config.daemon.panes?.native_images ?? false}`);
  lines.push('');
  lines.push('[network]');
  lines.push(`  mdns = ${config.network.mdns}`);
  lines.push(`  relay = ${config.network.relay}`);
  lines.push('  # hub-only: --relay opts in; --no-relay wins; permanent codes are retired');
  lines.push(`  signaling_url = "${config.network.signaling_url}"`);
  lines.push('');
  lines.push('[auth]');
  lines.push(`  enabled = "${config.auth.enabled}"`);
  lines.push('');
  lines.push('[display]');
  lines.push(`  max_bullet_length = ${config.display.max_bullet_length}`);
  lines.push('');
  lines.push('[terminal]');
  lines.push(`  notify = "${config.terminal.notify}"`);
  lines.push(`  status_cue = ${config.terminal.status_cue}`);
  lines.push(`  status_bar = ${config.terminal.status_bar}`);
  lines.push('');
  lines.push('[telegram]');
  lines.push(`  enabled = ${config.telegram.enabled}`);
  lines.push(`  bot_token = "${config.telegram.bot_token ? '***' : ''}"`);
  lines.push(`  authorized_chat_ids = [${config.telegram.authorized_chat_ids.join(', ')}]`);
  lines.push(`  authorized_user_ids = [${config.telegram.authorized_user_ids.join(', ')}]`);
  lines.push('');
  lines.push('# transcript_binder_enabled is a deprecated kill-switch (#470); flip = restart.');
  lines.push('[features]');
  lines.push(`  transcript_binder_enabled = ${config.features.transcript_binder_enabled}`);
  lines.push('');
  lines.push('[notifications]');
  lines.push(`  legacy_push_enabled = ${config.notifications.legacy_push_enabled}`);
  lines.push(`  on_turn_complete = ${config.notifications.on_turn_complete}`);
  lines.push(`  turn_complete_min_seconds = ${config.notifications.turn_complete_min_seconds}`);
  lines.push(`  push_lease_hours = ${config.notifications.push_lease_hours}`);
  lines.push(
    `  subagent_alert = [${config.notifications.subagent_alert.map((s) => `"${s}"`).join(', ')}]`,
  );
  lines.push('');
  lines.push('[prompts]');
  lines.push(`  hold_seconds = ${config.prompts.hold_seconds}`);
  lines.push(`  daemon_hold_seconds = ${config.prompts.daemon_hold_seconds}`);

  return lines.join('\n');
}
