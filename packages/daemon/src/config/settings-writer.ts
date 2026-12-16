/**
 * Reads and writes the registry settings of `config.toml` for the hub's `config` capability
 * (#1805, ADR 0052).
 *
 * The file stays the person's: a write changes one assignment line per key inside a plain
 * `[awake]` or `[display]` table (or appends the table), and every other byte is kept. Anything
 * the line editor cannot change with certainty (a dotted or quoted key, an inline or repeated
 * table, a multi-line value, a symlink) is refused with `CONFIG_UNSUPPORTED_FORM` instead of being
 * rewritten. The whole candidate then loads through the hub's own loader (`parseConfigText`), and
 * the parsed file must equal the current one everywhere except the touched keys.
 *
 * Writes go through the profile transaction (`editConfigFile`) in its strict mode: the same lock
 * file, the exact revision checked again under the lock, the file's identity and bytes checked
 * again just before the atomic rename, a new file created 0600 without clobbering. All of a
 * request's operations commit together or none do.
 *
 * Nothing this module returns carries a path, raw TOML, a loader message or a value from another
 * table: file problems become fixed codes and text, naming at most a registry key.
 */

import { createHmac, randomBytes } from 'node:crypto';
import type {
  ConfigAppliedChange,
  ConfigChange,
  ConfigFileErrorCode,
  ConfigFileState,
  ConfigProblem,
  ConfigSetting,
  ConfigWriteErrorCode,
} from '@remi/shared';
import { CONFIG_WIRE_LIMITS } from '@remi/shared';
import { parse as parseToml } from 'smol-toml';
import {
  type ParsedSection,
  type SourceLine,
  StrictConfigRefusal,
  analyzeToml,
  detectEol,
  editConfigFile,
  extractTrailingComment,
  splitSourceLines,
  strictDestination,
  strictSnapshot,
} from '../profiles/config-edit.ts';
import { generateDefaultConfig, parseConfigText } from './config.ts';
import {
  type SettingDefinition,
  formatSettingValue,
  isValidSettingValue,
  settingDefinition,
  settingNamesInTable,
  settingsRegistry,
} from './settings-registry.ts';

/** A per-process key for revisions, so a revision proves nothing outside the hub that made it. */
export function newRevisionKey(): Buffer {
  return randomBytes(32);
}

/**
 * The revision of a file's exact bytes: a keyed digest, with a distinct value for an absent file
 * and for one that is not a regular file of this user.
 */
export function configRevision(
  key: Buffer,
  state:
    | { readonly kind: 'absent' }
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'present'; readonly bytes: Buffer },
): string {
  const mac = createHmac('sha256', key);
  mac.update(`remi-config-revision\0${state.kind}\0`);
  if (state.kind === 'present') mac.update(state.bytes);
  return mac.digest('base64url');
}

const FILE_TEXT: Record<ConfigFileErrorCode, string> = {
  CONFIG_PARSE_FAILED: 'config.toml is not valid TOML. Fix it in a text editor, then read again.',
  CONFIG_SETTING_INVALID: 'A listed setting in config.toml has a value it does not accept.',
  CONFIG_UNKNOWN_SETTING:
    'The [awake] table in config.toml names a setting this remi does not know.',
  CONFIG_INVALID:
    'Another part of config.toml does not load. In Terminal, run remi config show for details.',
  CONFIG_UNSUPPORTED_FILE:
    'config.toml is a link, not a regular file, owned by another user, or not UTF-8.',
  CONFIG_UNREADABLE: 'config.toml could not be read.',
};

const WRITE_TEXT: Record<ConfigWriteErrorCode, string> = {
  CONFIG_NOT_PERMITTED:
    'This device may read settings but not change them. At this Mac, run remi keys grant <fingerprint> settings.',
  CONFIG_UNSUPPORTED:
    'This remi process does not serve settings; connect to the hub on this machine.',
  CONFIG_KEY_NOT_WRITABLE: 'This setting cannot be changed from a device.',
  CONFIG_VALUE_INVALID: 'The value is not one this setting accepts.',
  CONFIG_CONFLICT: 'config.toml changed since it was read. Read the settings again.',
  CONFIG_FILE_INVALID:
    'config.toml does not load, so settings cannot be changed until it is fixed.',
  CONFIG_UNSUPPORTED_FORM:
    'config.toml writes this setting in a form the app does not edit. Change it in a text editor.',
  CONFIG_WRITE_FAILED: 'config.toml could not be written. Try again.',
};

export function writeProblem(
  code: ConfigWriteErrorCode,
  key?: string,
): ConfigProblem<ConfigWriteErrorCode> {
  return { code, message: WRITE_TEXT[code], ...(key !== undefined && { key }) };
}

function fileProblem(code: ConfigFileErrorCode, key?: string): ConfigProblem<ConfigFileErrorCode> {
  return { code, message: FILE_TEXT[code], ...(key !== undefined && { key }) };
}

type RawTable = Record<string, unknown>;

function isPlainTable(value: unknown): value is RawTable {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Parse without the loader's checks; null when the text is not TOML. */
function rawToml(text: string): RawTable | null {
  try {
    return parseToml(text) as RawTable;
  } catch {
    return null;
  }
}

/** A registry table of a raw parse: the table, undefined when absent, null when not a table. */
function rawTable(raw: RawTable, table: string): RawTable | undefined | null {
  const value = raw[table];
  if (value === undefined) return undefined;
  return isPlainTable(value) ? value : null;
}

/** Why a file that exists does not load, as a fixed code (never the loader's message). */
function diagnose(text: string): ConfigProblem<ConfigFileErrorCode> | undefined {
  const raw = rawToml(text);
  if (!raw) return fileProblem('CONFIG_PARSE_FAILED');
  for (const definition of settingsRegistry()) {
    const table = rawTable(raw, definition.table);
    if (table === null) return fileProblem('CONFIG_INVALID');
    if (table && Object.hasOwn(table, definition.name)) {
      // Only `[awake]` values are the loader's to refuse; `[display]` keeps loading as before.
      if (definition.table === 'awake' && !isValidSettingValue(definition, table[definition.name]))
        return fileProblem('CONFIG_SETTING_INVALID', definition.key);
    }
  }
  const awake = rawTable(raw, 'awake');
  if (awake) {
    const known = new Set(settingNamesInTable('awake'));
    if (Object.keys(awake).some((name) => !known.has(name)))
      return fileProblem('CONFIG_UNKNOWN_SETTING');
  }
  try {
    parseConfigText(text, 'config.toml');
    return undefined;
  } catch {
    return fileProblem('CONFIG_INVALID');
  }
}

/** A `[display]` name that may be shown: plain, short, printable. */
const SAFE_UNKNOWN_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface SettingsReadModel {
  readonly file: ConfigFileState;
  readonly revision: string;
  readonly settings: readonly ConfigSetting[];
  readonly unknownKeys: readonly string[];
}

export interface ReadSettingsOptions {
  readonly configPath: string;
  readonly revisionKey: Buffer;
  /** Whether the reading connection holds the settings grant now. */
  readonly canWrite: boolean;
  /** The hub's environment, for override provenance (only names are reported). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function environmentOverrides(
  definition: SettingDefinition,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const name = definition.environmentOverride;
  if (!name) return false;
  const raw = env[name];
  if (!raw) return false;
  // The same test `applyEnvOverrides` applies before it uses the variable.
  const parsed = Number.parseInt(raw, 10);
  return !Number.isNaN(parsed) && parsed >= 0;
}

/** The read model of `config_read_response` (everything but the envelope and `canWrite`). */
export function readSettings(options: ReadSettingsOptions): SettingsReadModel {
  const env = options.env ?? process.env;
  let file: ConfigFileState;
  let revision: string;
  let raw: RawTable | null = null;
  try {
    const snapshot = strictSnapshot(strictDestination(options.configPath));
    if (!snapshot.exists) {
      file = { exists: false, valid: true };
      revision = configRevision(options.revisionKey, { kind: 'absent' });
    } else {
      const text = snapshot.bytes.toString('utf8');
      revision = configRevision(options.revisionKey, { kind: 'present', bytes: snapshot.bytes });
      const problem = diagnose(text);
      file = problem
        ? { exists: true, valid: false, error: problem }
        : { exists: true, valid: true };
      raw = rawToml(text);
    }
  } catch (error) {
    file = {
      exists: true,
      valid: false,
      error: fileProblem(
        error instanceof StrictConfigRefusal ? 'CONFIG_UNSUPPORTED_FILE' : 'CONFIG_UNREADABLE',
      ),
    };
    revision = configRevision(options.revisionKey, { kind: 'unsupported' });
  }

  const settings: ConfigSetting[] = [];
  for (const definition of settingsRegistry()) {
    if (definition.access === 'hidden') continue;
    const table = raw ? rawTable(raw, definition.table) : undefined;
    const setInFile = Boolean(table && Object.hasOwn(table, definition.name));
    const configured = setInFile && table ? table[definition.name] : undefined;
    const usable = setInFile && isValidSettingValue(definition, configured);
    const value = file.valid && usable ? (configured as boolean | number) : definition.default;
    settings.push({
      key: definition.key,
      title: definition.title,
      description: definition.description,
      group: definition.group,
      order: definition.order,
      type: definition.type,
      default: definition.default,
      ...(definition.min !== undefined && { min: definition.min }),
      ...(definition.max !== undefined && { max: definition.max }),
      ...(definition.unit !== undefined && { unit: definition.unit }),
      appliesAt: definition.appliesAt,
      access: definition.access,
      platform: definition.platform,
      value,
      setInFile,
      modified: value !== definition.default,
      writable: definition.access === 'app' && options.canWrite && file.valid,
      ...(setInFile && !usable && { invalidInFile: true }),
      ...(environmentOverrides(definition, env) && { overriddenBy: 'environment' }),
    });
  }

  const unknownKeys: string[] = [];
  const display = raw ? rawTable(raw, 'display') : undefined;
  if (display) {
    const known = new Set(settingNamesInTable('display'));
    for (const name of Object.keys(display)) {
      if (known.has(name) || !SAFE_UNKNOWN_NAME.test(name)) continue;
      if (unknownKeys.length >= CONFIG_WIRE_LIMITS.maxUnknownKeys) break;
      unknownKeys.push(name);
    }
  }
  return { file, revision, settings, unknownKeys };
}

// ---------------------------------------------------------------------------
// The line editor
// ---------------------------------------------------------------------------

type EditResult = { readonly ok: true; readonly text: string } | { readonly ok: false };

function joinLines(lines: readonly SourceLine[]): string {
  return lines.map((line) => line.raw).join('');
}

/**
 * The one `[table]` section the editor may change, or null when the file spells the table in a
 * form it does not edit: a root dotted key or inline table (`awake.level1 = ...`,
 * `awake = {...}`), a quoted or spaced header, an array of tables, or a subtable
 * that defines the setting itself.
 */
function editableSection(
  sections: readonly ParsedSection[],
  { table, name }: SettingDefinition,
): { readonly section: ParsedSection | undefined } | null {
  let found: ParsedSection | undefined;
  for (const section of sections) {
    if (section.kind === 'root') {
      if (section.assignments.some((assignment) => assignment.segments[0] === table)) return null;
      continue;
    }
    if (section.segments[0] !== table) continue;
    if (section.segments.length > 1) {
      if (section.segments[1] === name) return null;
      continue;
    }
    if (section.kind !== 'table' || !section.bare || section.rawHeaderInner !== table || found)
      return null;
    found = section;
  }
  return { section: found };
}

/** Apply one operation to `text`; `{ok: false}` means the form is not one the editor changes. */
function applyChange(
  text: string,
  definition: SettingDefinition,
  change: { readonly value: boolean | number } | { readonly reset: true },
  configured: unknown,
): EditResult {
  const lines = splitSourceLines(text);
  const sections = analyzeToml(lines);
  if (!sections) return { ok: false };
  const located = editableSection(sections, definition);
  if (!located) return { ok: false };
  const eol = detectEol(lines);
  const { section } = located;
  const reset = 'reset' in change;

  if (!section) {
    if (reset) return { ok: true, text };
    const separator = text === '' ? '' : text.endsWith('\n') ? eol : `${eol}${eol}`;
    return {
      ok: true,
      text: `${text}${separator}[${definition.table}]${eol}${definition.name} = ${formatSettingValue(change.value)}${eol}`,
    };
  }

  const matches = section.assignments.filter(
    (assignment) => assignment.segments[0] === definition.name,
  );
  if (matches.length > 1) return { ok: false };
  const match = matches[0];
  if (match && (!match.bare || match.segments.length !== 1 || match.startLine !== match.endLine))
    return { ok: false };

  const updated = [...lines];
  if (match) {
    if (reset) {
      updated.splice(match.startLine, 1);
      return { ok: true, text: joinLines(updated) };
    }
    if (configured === change.value) return { ok: true, text };
    const line = updated[match.startLine] as SourceLine;
    const afterEquals = line.content.slice(match.equalsOffsetInStartLine);
    const { suffix } = extractTrailingComment(afterEquals);
    const leading = /^[ \t]*/.exec(afterEquals)?.[0] ?? '';
    const content = `${line.content.slice(0, match.equalsOffsetInStartLine)}${leading}${formatSettingValue(change.value)}${suffix}`;
    updated[match.startLine] = { raw: `${content}${line.eol}`, content, eol: line.eol };
    return { ok: true, text: joinLines(updated) };
  }
  if (reset) return { ok: true, text };

  // Insert after the commented default (`# name = ...`) when the table has one, otherwise after
  // the table's last statement (or its header).
  const commented = new RegExp(`^[ \\t]*#[ \\t]*${definition.name}[ \\t]*=`);
  let insertAt = section.lastStatementEndLine + 1;
  for (let index = section.headerLine + 1; index <= section.endLine; index++) {
    if (commented.test((updated[index] as SourceLine).content)) {
      insertAt = Math.max(insertAt, index + 1);
      break;
    }
  }
  const previous = updated[insertAt - 1] as SourceLine;
  if (previous.eol === '') {
    updated[insertAt - 1] = { raw: `${previous.content}${eol}`, content: previous.content, eol };
  }
  const indent = section.assignments[0]?.indent ?? '';
  const content = `${indent}${definition.name} = ${formatSettingValue(change.value)}`;
  const isLast = insertAt >= updated.length && previous.eol === '';
  const newEol = isLast ? '' : eol;
  updated.splice(insertAt, 0, { raw: `${content}${newEol}`, content, eol: newEol });
  return { ok: true, text: joinLines(updated) };
}

/** A stable JSON spelling of a parsed TOML value, for "nothing else changed". */
function canonical(value: unknown): string {
  if (value instanceof Date) return JSON.stringify({ date: value.toISOString() });
  if (typeof value === 'bigint') return JSON.stringify({ bigint: value.toString() });
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function withoutTouched(raw: RawTable, touched: readonly SettingDefinition[]): RawTable {
  const copy: RawTable = { ...raw };
  for (const definition of touched) {
    const table = copy[definition.table];
    if (!isPlainTable(table)) continue;
    const rest: RawTable = { ...table };
    delete rest[definition.name];
    if (Object.keys(rest).length === 0) delete copy[definition.table];
    else copy[definition.table] = rest;
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Validation and the write
// ---------------------------------------------------------------------------

export interface ValidatedChange {
  readonly definition: SettingDefinition;
  readonly change: ConfigChange;
}

/**
 * The registry's checks on a request's operations, before any file is read: every key listed and
 * device-writable, no key twice, every value of its setting's type and bounds.
 */
export function validateChanges(changes: readonly ConfigChange[]):
  | { readonly ok: true; readonly changes: readonly ValidatedChange[] }
  | {
      readonly ok: false;
      readonly errors: readonly ConfigProblem<ConfigWriteErrorCode>[];
    } {
  const errors: ConfigProblem<ConfigWriteErrorCode>[] = [];
  const validated: ValidatedChange[] = [];
  const seen = new Set<string>();
  if (changes.length < 1 || changes.length > CONFIG_WIRE_LIMITS.maxChanges)
    return { ok: false, errors: [writeProblem('CONFIG_VALUE_INVALID')] };
  for (const change of changes) {
    const definition = settingDefinition(change.key);
    // A key outside the registry is never echoed back: it could be any text the client chose.
    if (!definition || definition.access !== 'app') {
      errors.push(writeProblem('CONFIG_KEY_NOT_WRITABLE', definition?.key));
      continue;
    }
    if (seen.has(definition.key)) {
      errors.push(writeProblem('CONFIG_VALUE_INVALID', definition.key));
      continue;
    }
    seen.add(definition.key);
    if (!('reset' in change) && !isValidSettingValue(definition, change.value)) {
      errors.push(writeProblem('CONFIG_VALUE_INVALID', definition.key));
      continue;
    }
    validated.push({ definition, change });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, changes: validated };
}

type CandidateResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: ConfigProblem<ConfigWriteErrorCode> };

/**
 * The candidate bytes for `changes` applied to the current text, checked: the current file must
 * load, each edit must be in a supported form, the candidate must load through `parseConfigText`
 * and equal the current file everywhere but the touched keys. `exists: false` with a set starts
 * from the generated template, as `remi config init` would.
 */
export function buildCandidate(
  current: { readonly exists: boolean; readonly text: string },
  changes: readonly ValidatedChange[],
): CandidateResult {
  const anySet = changes.some(({ change }) => !('reset' in change));
  if (current.exists) {
    try {
      parseConfigText(current.text, 'config.toml');
    } catch {
      return { ok: false, error: writeProblem('CONFIG_FILE_INVALID') };
    }
  } else if (!anySet) {
    return { ok: true, text: '' };
  }
  const base = current.exists ? current.text : generateDefaultConfig();
  const before = rawToml(base);
  if (!before) return { ok: false, error: writeProblem('CONFIG_UNSUPPORTED_FORM') };
  let text = base;
  for (const { definition, change } of changes) {
    const configured = rawTable(before, definition.table)?.[definition.name];
    const edited = applyChange(text, definition, change, configured);
    if (!edited.ok)
      return { ok: false, error: writeProblem('CONFIG_UNSUPPORTED_FORM', definition.key) };
    text = edited.text;
  }
  try {
    parseConfigText(text, 'config.toml');
  } catch {
    return { ok: false, error: writeProblem('CONFIG_VALUE_INVALID', changes[0]?.definition.key) };
  }
  const after = rawToml(text);
  if (!after) return { ok: false, error: writeProblem('CONFIG_UNSUPPORTED_FORM') };
  const touched = changes.map(({ definition }) => definition);
  if (canonical(withoutTouched(before, touched)) !== canonical(withoutTouched(after, touched)))
    return { ok: false, error: writeProblem('CONFIG_UNSUPPORTED_FORM') };
  for (const { definition, change } of changes) {
    const table = rawTable(after, definition.table);
    const present = Boolean(table && Object.hasOwn(table, definition.name));
    if ('reset' in change ? present : !present || table?.[definition.name] !== change.value)
      return { ok: false, error: writeProblem('CONFIG_UNSUPPORTED_FORM', definition.key) };
  }
  return { ok: true, text };
}

/** One committed change, for the audit: registry values only. */
export interface AuditedChange {
  readonly key: string;
  readonly from: boolean | number;
  readonly to: boolean | number;
  readonly reset: boolean;
}

export type SettingsWriteOutcome =
  | {
      readonly ok: true;
      readonly dryRun: boolean;
      /** Whether bytes were written (false for a dry run and for a no-op). */
      readonly committed: boolean;
      readonly revision: string;
      readonly changes: readonly ConfigAppliedChange[];
      readonly audit: readonly AuditedChange[];
    }
  | { readonly ok: false; readonly errors: readonly ConfigProblem<ConfigWriteErrorCode>[] };

export interface WriteSettingsOptions {
  readonly configPath: string;
  readonly revisionKey: Buffer;
  readonly revision: string;
  readonly dryRun: boolean;
  readonly changes: readonly ConfigChange[];
  /**
   * Runs the file effect under the caller's authority check, or returns null when the authority
   * is gone. The hub holds the device-grant lock around it and re-checks the original connection,
   * the device's grant generation and its settings generation inside. Not called for a dry run.
   */
  readonly authorize: <T>(effect: () => T) => T | null;
}

function appliedChanges(changes: readonly ValidatedChange[]): readonly ConfigAppliedChange[] {
  return changes.map(({ definition, change }) =>
    'reset' in change
      ? {
          key: definition.key,
          value: definition.default,
          reset: true,
          appliesAt: definition.appliesAt,
        }
      : { key: definition.key, value: change.value, appliesAt: definition.appliesAt },
  );
}

function auditOf(
  currentText: string,
  changes: readonly ValidatedChange[],
): readonly AuditedChange[] {
  const raw = rawToml(currentText) ?? {};
  return changes.map(({ definition, change }) => {
    const table = rawTable(raw, definition.table);
    const prior = table?.[definition.name];
    const from = isValidSettingValue(definition, prior)
      ? (prior as boolean | number)
      : definition.default;
    return 'reset' in change
      ? { key: definition.key, from, to: definition.default, reset: true }
      : { key: definition.key, from, to: change.value, reset: false };
  });
}

/**
 * Validate and, unless `dryRun`, write `changes` all or none. The revision is compared before
 * anything else on the file, and again under the lock.
 */
export function writeSettings(options: WriteSettingsOptions): SettingsWriteOutcome {
  const validated = validateChanges(options.changes);
  if (!validated.ok) return { ok: false, errors: validated.errors };
  const changes = validated.changes;

  const revisionOf = (snapshot: { exists: boolean; bytes: Buffer }) =>
    configRevision(
      options.revisionKey,
      snapshot.exists ? { kind: 'present', bytes: snapshot.bytes } : { kind: 'absent' },
    );

  if (options.dryRun) {
    let snapshot: ReturnType<typeof strictSnapshot>;
    try {
      snapshot = strictSnapshot(strictDestination(options.configPath));
    } catch (error) {
      return {
        ok: false,
        errors: [
          writeProblem(
            error instanceof StrictConfigRefusal
              ? 'CONFIG_UNSUPPORTED_FORM'
              : 'CONFIG_WRITE_FAILED',
          ),
        ],
      };
    }
    const revision = revisionOf(snapshot);
    if (revision !== options.revision)
      return { ok: false, errors: [writeProblem('CONFIG_CONFLICT')] };
    const candidate = buildCandidate(
      { exists: snapshot.exists, text: snapshot.bytes.toString('utf8') },
      changes,
    );
    if (!candidate.ok) return { ok: false, errors: [candidate.error] };
    return {
      ok: true,
      dryRun: true,
      committed: false,
      revision,
      changes: appliedChanges(changes),
      audit: [],
    };
  }

  type Planned = {
    readonly revision: string;
    readonly committed: boolean;
    readonly audit: readonly AuditedChange[];
  };
  const NO_CHANGE = 'remi-settings-no-change';
  let unchanged: Planned | undefined;
  let refusal: ConfigProblem<ConfigWriteErrorCode> | undefined;
  const outcome = options.authorize(() =>
    editConfigFile<Planned>({
      configPath: options.configPath,
      createParent: true,
      strict: true,
      lockBusyMessage: 'busy',
      plan({ existing, exists, bytes }) {
        const revision = revisionOf({ exists, bytes });
        if (revision !== options.revision) {
          refusal = writeProblem('CONFIG_CONFLICT');
          return { ok: false, refused: refusal.code };
        }
        const candidate = buildCandidate({ exists, text: existing }, changes);
        if (!candidate.ok) {
          refusal = candidate.error;
          return { ok: false, refused: refusal.code };
        }
        if (candidate.text === existing && (exists || candidate.text === '')) {
          unchanged = { revision, committed: false, audit: [] };
          return { ok: false, refused: NO_CHANGE, code: NO_CHANGE };
        }
        const after = configRevision(options.revisionKey, {
          kind: 'present',
          bytes: Buffer.from(candidate.text, 'utf8'),
        });
        return {
          ok: true,
          tx: {
            nextText: candidate.text,
            value: {
              revision: after,
              committed: true,
              audit: auditOf(exists ? existing : '', changes),
            },
          },
        };
      },
    }),
  );
  if (outcome === null) return { ok: false, errors: [writeProblem('CONFIG_NOT_PERMITTED')] };
  if (!outcome.ok && outcome.code === NO_CHANGE && unchanged) {
    return {
      ok: true,
      dryRun: false,
      committed: false,
      revision: unchanged.revision,
      changes: appliedChanges(changes),
      audit: [],
    };
  }
  if (!outcome.ok) {
    // The plan's own refusal keeps its key; the transaction's codes map to fixed ones.
    if (refusal) return { ok: false, errors: [refusal] };
    if (outcome.code === 'changed' || outcome.code === 'exists')
      return { ok: false, errors: [writeProblem('CONFIG_CONFLICT')] };
    if (outcome.code === 'unsupported-file')
      return { ok: false, errors: [writeProblem('CONFIG_UNSUPPORTED_FORM')] };
    return { ok: false, errors: [writeProblem('CONFIG_WRITE_FAILED')] };
  }
  return {
    ok: true,
    dryRun: false,
    committed: outcome.value.committed,
    revision: outcome.value.revision,
    changes: appliedChanges(changes),
    audit: outcome.value.audit,
  };
}
