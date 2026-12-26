/**
 * The settings registry (#1805, ADR 0052): the one list of `config.toml` keys a device may see
 * through the hub's `config` capability. It also renders those keys in the generated template.
 * The config loader owns the full set of accepted `[awake]` names.
 *
 * It is an allowlist. A key outside it is never served or written, and every entry must name its
 * `access`, so a new key cannot become device-writable by default (the #1063 lesson: fail closed
 * rather than a denylist). Only `[awake]` and `[display]` have entries; `telegram`, `auth`,
 * `daemon`, `network`, `harness`, `[profiles.*]` and every other table never leave the machine.
 *
 * Defaults are read from `DEFAULT_CONFIG` and the awake bounds are the loader's own constants, so
 * the registry cannot drift from the loader; `tests/config/settings-registry.test.ts` checks every
 * entry against `parseConfigText`.
 *
 * `config.ts` imports this module and this module imports `config.ts`; neither reads the other's
 * bindings while it loads (only inside functions), so either may load first.
 */

import { DEFAULT_CONFIG } from './config.ts';

/** The two tables the registry covers. */
export type SettingTable = 'awake' | 'display';

/**
 * Who may change a setting. `app`: a device granted the `settings` scope, through the hub.
 * `app-after-gate`, `terminal` and `hidden` are reserved for later keys; no entry uses them yet.
 */
export type SettingAccess = 'app' | 'app-after-gate' | 'terminal' | 'hidden';
export type SettingType = 'boolean' | 'integer';
export type SettingUnit = 'seconds' | 'minutes' | 'characters' | 'percent';
/** When a change takes effect. Every current entry is read when a session starts. */
export type SettingAppliesAt = 'new-session' | 'hub-restart' | 'install';
export type SettingPlatform = 'macos' | 'all';

export interface SettingDefinition {
  /** The TOML path, `<table>.<name>`. */
  readonly key: string;
  readonly table: SettingTable;
  /** The key's name inside its table. */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  readonly order: number;
  readonly type: SettingType;
  readonly default: boolean | number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: SettingUnit;
  readonly appliesAt: SettingAppliesAt;
  readonly access: SettingAccess;
  readonly platform: SettingPlatform;
  /**
   * An environment variable that overrides the file's value in a process that has it set. Only
   * the name is ever reported, never the variable's contents.
   */
  readonly environmentOverride?: string;
}

/** The registry's keys. A literal union, so a typo in a caller is a compile error. */
export type SettingKey =
  | 'awake.level1'
  | 'awake.question_hold_minutes'
  | 'awake.idle_grace_seconds'
  | 'awake.stuck_busy_minutes'
  | 'awake.ttl_minutes'
  | 'awake.level1_battery_floor_percent'
  | 'display.max_bullet_length';

export const SETTING_KEYS: readonly SettingKey[] = [
  'awake.level1',
  'awake.question_hold_minutes',
  'awake.idle_grace_seconds',
  'awake.stuck_busy_minutes',
  'awake.ttl_minutes',
  'awake.level1_battery_floor_percent',
  'display.max_bullet_length',
];

let built: readonly SettingDefinition[] | undefined;

/** Every registry entry, in page order. Built on first use (see the module comment). */
export function settingsRegistry(): readonly SettingDefinition[] {
  built ??= Object.freeze(buildRegistry());
  return built;
}

function buildRegistry(): SettingDefinition[] {
  const awake = DEFAULT_CONFIG.awake;
  const keepAwake = 'Keep awake';
  const entry = (definition: SettingDefinition): SettingDefinition => Object.freeze(definition);
  return [
    entry({
      key: 'awake.level1',
      table: 'awake',
      name: 'level1',
      title: 'Keep this Mac awake while agents work',
      description:
        'Holds off idle system sleep while a session has real work or a pending question. It does not keep the display on or override lid-close or low-battery sleep.',
      group: keepAwake,
      order: 1,
      type: 'boolean',
      default: awake.level1,
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'awake.question_hold_minutes',
      table: 'awake',
      name: 'question_hold_minutes',
      title: 'Question hold',
      description: 'The longest a pending question keeps this Mac awake.',
      group: keepAwake,
      order: 2,
      type: 'integer',
      default: awake.question_hold_minutes,
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
      unit: 'minutes',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'awake.idle_grace_seconds',
      table: 'awake',
      name: 'idle_grace_seconds',
      title: 'Idle grace',
      description: 'How long to keep holding after work becomes idle.',
      group: keepAwake,
      order: 3,
      type: 'integer',
      default: awake.idle_grace_seconds,
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 1_000),
      unit: 'seconds',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'awake.stuck_busy_minutes',
      table: 'awake',
      name: 'stuck_busy_minutes',
      title: 'Stuck work release',
      description: 'Releases a busy or open turn that shows no activity for this long.',
      group: keepAwake,
      order: 4,
      type: 'integer',
      default: awake.stuck_busy_minutes,
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
      unit: 'minutes',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'awake.ttl_minutes',
      table: 'awake',
      name: 'ttl_minutes',
      title: 'Holder lifetime',
      description: 'The longest each caffeinate holder runs before it is renewed.',
      group: keepAwake,
      order: 5,
      type: 'integer',
      default: awake.ttl_minutes,
      min: 1,
      max: Math.floor(Number.MAX_SAFE_INTEGER / 60_000),
      unit: 'minutes',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'awake.level1_battery_floor_percent',
      table: 'awake',
      name: 'level1_battery_floor_percent',
      title: 'Battery floor',
      description:
        'Releases the idle-sleep hold below this charge on battery power. Set 0 to disable.',
      group: keepAwake,
      order: 6,
      type: 'integer',
      default: awake.level1_battery_floor_percent,
      min: 0,
      max: 100,
      unit: 'percent',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'macos',
    }),
    entry({
      key: 'display.max_bullet_length',
      table: 'display',
      name: 'max_bullet_length',
      title: 'Bullet length',
      description:
        'The most characters of an agent message shown before it is shortened. 0 shows every message in full.',
      group: 'Display',
      order: 1,
      type: 'integer',
      default: DEFAULT_CONFIG.display.max_bullet_length,
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      unit: 'characters',
      appliesAt: 'new-session',
      access: 'app',
      platform: 'all',
      environmentOverride: 'REMI_MAX_BULLET_LENGTH',
    }),
  ];
}

/** The entry for `key`, or undefined for anything outside the registry. */
export function settingDefinition(key: string): SettingDefinition | undefined {
  return settingsRegistry().find((entry) => entry.key === key);
}

/** The names the registry knows in `table`, in page order. */
export function settingNamesInTable(table: SettingTable): readonly string[] {
  return settingsRegistry()
    .filter((entry) => entry.table === table)
    .map((entry) => entry.name);
}

/**
 * Whether `value` is a value `definition` may hold: the right type and inside its bounds. This is
 * the registry's own check, applied to every touched key on a write; the loader's checks run too.
 */
export function isValidSettingValue(definition: SettingDefinition, value: unknown): boolean {
  if (definition.type === 'boolean') return typeof value === 'boolean';
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (definition.min === undefined || value >= definition.min) &&
    (definition.max === undefined || value <= definition.max)
  );
}

/** The TOML spelling of a valid value. */
export function formatSettingValue(value: boolean | number): string {
  return typeof value === 'boolean' ? String(value) : String(Math.trunc(value));
}

/** Comment lines of at most about 90 columns, split at spaces. */
function wrapComment(text: string): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > 88) {
      out.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') out.push(line);
  return out;
}

function rangeText(definition: SettingDefinition): string {
  if (definition.type !== 'integer' || definition.min === undefined) return '';
  if (
    definition.max === undefined ||
    definition.max === Number.MAX_SAFE_INTEGER ||
    (definition.table === 'awake' &&
      (definition.unit === 'seconds' || definition.unit === 'minutes'))
  ) {
    return ` (${definition.min} or more ${definition.unit ?? ''})`.replace(' )', ')');
  }
  return ` (${definition.min} to ${definition.max} ${definition.unit ?? ''})`.replace(' )', ')');
}

/**
 * The `[awake]` and `[display]` tables of the generated template, from the registry. Every key is
 * commented out at its default (#1805 Q10 (b)): a new file pins no value, so a later release's
 * default applies and the settings page shows "default" honestly. Used only when a file is
 * created (`remi config init`, or a settings write to a missing file); existing files are never
 * rewritten from it.
 */
export function registryTemplateTable(table: SettingTable): string {
  const lines: string[] = [`[${table}]`];
  if (table === 'awake') {
    lines.push(
      '# Hold only against idle system sleep while a session has real work; macOS only.',
      '# Session daemons and plain wrapper sessions hold; the hub (remi serve) does not.',
      '# Each line below shows the default; remove the # to change it. Changes apply to',
      '# sessions started afterwards.',
    );
  } else {
    lines.push('# Each line below shows the default; remove the # to change it.');
  }
  for (const definition of settingsRegistry()) {
    if (definition.table !== table || definition.access === 'hidden') continue;
    const range = rangeText(definition);
    const text = range
      ? `${definition.description.replace(/\.$/, '')}${range}.`
      : definition.description;
    for (const line of wrapComment(text)) lines.push(`# ${line}`);
    lines.push(`# ${definition.name} = ${formatSettingValue(definition.default)}`);
  }
  return `${lines.join('\n')}\n`;
}
