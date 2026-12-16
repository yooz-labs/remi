import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateProfileLabel } from '@remi/shared';
import { parseConfigText } from '../config/config.ts';
import { SessionRegistryFile } from '../session/session-registry-file.ts';
import { SessionStore } from '../session/session-store.ts';
import type { Profile, Profiles } from './profile-config.ts';
import { liveSessionsInProfile } from './profile-sessions.ts';

export interface ConfigTransactionPlan<T> {
  readonly nextText: string;
  readonly value: T;
  readonly beforeRename?: () => void;
  readonly rollback?: () => void;
}

/**
 * Why a strict transaction refused before or instead of its plan (#1805): `busy` (another edit
 * holds the lock), `unsupported-file` (a symlink, not a regular file, owned by another user, or
 * not UTF-8), `changed` (the file changed between the read under the lock and the commit),
 * `exists` (a file appeared where the plan expected none). A plan refusal carries the plan's own
 * code; any other failure carries none.
 */
export type ConfigTransactionRefusalCode = 'busy' | 'unsupported-file' | 'changed' | 'exists';

export type ConfigTransactionOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refused: string;
      readonly thrown?: unknown;
      readonly code?: ConfigTransactionRefusalCode | string;
    };

export interface EditConfigOptions<T> {
  readonly configPath: string;
  readonly createParent?: boolean;
  readonly lockBusyMessage?: string;
  /**
   * The settings writer's mode (#1805, ADR 0052). Off by default, so the profile commands behave
   * as before. On:
   * - the path itself must be absent or a regular file owned by this user, never a symlink, and its
   *   bytes must be UTF-8 (the edit works on text, and a lossy decode would change other bytes);
   * - the lock and the destination are the path with its directory resolved, which is the same
   *   lock file a profile edit of the same file takes;
   * - immediately before the commit, the file's identity and bytes are read again and must equal
   *   what the plan saw (a hand edit or a writer outside the lock in between refuses `changed`);
   * - a file the plan saw absent is created with a no-clobber link, so one that appeared after the
   *   read refuses `exists` instead of being replaced.
   * An editor that ignores the lock and writes inside the last check's window is not detected;
   * see ADR 0052.
   */
  readonly strict?: boolean;
  readonly plan: (state: {
    readonly existing: string;
    readonly destination: string;
    /** Whether the file existed when it was read under the lock. */
    readonly exists: boolean;
    /** The exact bytes read under the lock (empty for an absent file). */
    readonly bytes: Buffer;
  }) =>
    | { readonly ok: true; readonly tx: ConfigTransactionPlan<T> }
    | { readonly ok: false; readonly refused: string; readonly code?: string };
}

export interface FileSnapshot {
  readonly exists: boolean;
  readonly bytes: Buffer;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
}

export class StrictConfigRefusal extends Error {
  constructor(
    readonly code: ConfigTransactionRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** The path with its directory resolved, as the destination of a strict edit. */
export function strictDestination(configPath: string): string {
  const parent = path.dirname(configPath);
  try {
    return path.join(fs.realpathSync(parent), path.basename(configPath));
  } catch {
    return configPath;
  }
}

/** Read a strict file without following a symlink at the last component. */
export function strictSnapshot(destination: string): FileSnapshot {
  let fd: number;
  try {
    fd = fs.openSync(
      destination,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT')
      return { exists: false, bytes: Buffer.alloc(0), dev: 0, ino: 0, mode: 0 };
    if (code === 'ELOOP' || code === 'EMLINK')
      throw new StrictConfigRefusal('unsupported-file', 'config.toml is a symbolic link');
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile())
      throw new StrictConfigRefusal('unsupported-file', 'config.toml is not a regular file');
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid)
      throw new StrictConfigRefusal('unsupported-file', 'config.toml is owned by another user');
    const bytes = fs.readFileSync(fd);
    if (!Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes))
      throw new StrictConfigRefusal('unsupported-file', 'config.toml is not UTF-8');
    return { exists: true, bytes, dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.exists === b.exists && a.dev === b.dev && a.ino === b.ino && a.bytes.equals(b.bytes);
}

/**
 * Lock `<destination>.lock` (resolving symlink targets cleanly), read existing TOML,
 * validate and write the updated file atomically via temporary file + chmod + fsync + renameSync.
 * `strict` adds the settings writer's checks (see {@link EditConfigOptions.strict}).
 */
export function editConfigFile<T>(options: EditConfigOptions<T>): ConfigTransactionOutcome<T> {
  let lock: string | undefined;
  let lockFd: number | undefined;
  let temporary: string | undefined;
  let createdParent: string | undefined;
  let parent: string | undefined;
  let activeTx: ConfigTransactionPlan<T> | undefined;
  const strict = options.strict === true;

  try {
    let destination: string;
    if (strict) {
      const before = strictSnapshot(strictDestination(options.configPath));
      if (!before.exists && !options.createParent) {
        return { ok: false, refused: 'Config file not found: config.toml' };
      }
      destination = strictDestination(options.configPath);
    } else {
      const exists = fs.existsSync(options.configPath);
      if (!exists && !options.createParent) {
        return { ok: false, refused: `Config file not found: ${options.configPath}` };
      }
      destination = exists ? fs.realpathSync(options.configPath) : options.configPath;
    }
    parent = path.dirname(destination);
    if (options.createParent) {
      createdParent = fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    lock = `${destination}.lock`;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        lockFd = fs.openSync(lock, 'wx', 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    if (lockFd === undefined) {
      return {
        ok: false,
        refused: options.lockBusyMessage ?? 'Another profile edit is in progress. Try again.',
        ...(strict && { code: 'busy' }),
      };
    }

    let snapshot: FileSnapshot | undefined;
    let existing: string;
    let exists: boolean;
    let bytes: Buffer;
    if (strict) {
      snapshot = strictSnapshot(destination);
      exists = snapshot.exists;
      bytes = snapshot.bytes;
      existing = bytes.toString('utf8');
    } else {
      exists = fs.existsSync(destination);
      existing = exists ? fs.readFileSync(destination, 'utf8') : '';
      bytes = Buffer.from(existing, 'utf8');
    }
    const planned = options.plan({ existing, destination, exists, bytes });
    if (!planned.ok) {
      return {
        ok: false,
        refused: planned.refused,
        ...(planned.code !== undefined && { code: planned.code }),
      };
    }
    const tx = planned.tx;
    activeTx = tx;

    temporary = path.join(parent, `.config-${randomUUID()}.tmp`);
    const mode = strict
      ? snapshot?.exists
        ? snapshot.mode
        : 0o600
      : fs.existsSync(destination)
        ? fs.statSync(destination).mode & 0o777
        : 0o600;
    const fd = fs.openSync(temporary, 'wx', mode);
    try {
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, tx.nextText);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    tx.beforeRename?.();
    if (strict && snapshot) {
      if (!sameSnapshot(snapshot, strictSnapshot(destination)))
        throw new StrictConfigRefusal('changed', 'config.toml changed during the edit');
      if (snapshot.exists) {
        fs.renameSync(temporary, destination);
      } else {
        try {
          fs.linkSync(temporary, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new StrictConfigRefusal('exists', 'config.toml appeared during the edit');
          throw error;
        }
        fs.unlinkSync(temporary);
      }
      try {
        const directory = fs.openSync(parent, 'r');
        try {
          fs.fsyncSync(directory);
        } finally {
          fs.closeSync(directory);
        }
      } catch {
        // The rename is already visible; a failed directory sync loses only crash durability.
      }
    } else {
      fs.renameSync(temporary, destination);
    }
    temporary = undefined;
    activeTx = undefined;
    return { ok: true, value: tx.value };
  } catch (error) {
    if (error instanceof StrictConfigRefusal) {
      return { ok: false, refused: error.message, code: error.code };
    }
    return {
      ok: false,
      refused: error instanceof Error ? error.message : String(error),
      thrown: error,
    };
  } finally {
    if (temporary) {
      try {
        fs.unlinkSync(temporary);
      } catch {}
    }
    if (activeTx?.rollback) {
      try {
        activeTx.rollback();
      } catch {}
    }
    if (lockFd !== undefined && lock) {
      try {
        fs.closeSync(lockFd);
      } catch {}
      try {
        fs.unlinkSync(lock);
      } catch {}
    }
    if (createdParent && parent) {
      let current = parent;
      for (;;) {
        try {
          fs.rmdirSync(current);
        } catch {
          break;
        }
        if (current === createdParent) break;
        current = path.dirname(current);
      }
    }
  }
}

export interface SourceLine {
  readonly raw: string;
  readonly content: string;
  readonly eol: '\r\n' | '\n' | '';
}

export function splitSourceLines(text: string): SourceLine[] {
  if (text === '') return [];
  const lines: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      const hasCr = i > start && text[i - 1] === '\r';
      const contentEnd = hasCr ? i - 1 : i;
      lines.push({
        raw: text.slice(start, i + 1),
        content: text.slice(start, contentEnd),
        eol: hasCr ? '\r\n' : '\n',
      });
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push({
      raw: text.slice(start),
      content: text.slice(start),
      eol: '',
    });
  }
  return lines;
}

type TomlKeyParseResult =
  | {
      readonly ok: true;
      readonly segments: readonly string[];
      readonly nextIndex: number;
      readonly bare: boolean;
    }
  | { readonly ok: false };

function parseKeySegments(input: string, stopChar: string): TomlKeyParseResult {
  const segments: string[] = [];
  let i = 0;
  let bare = true;
  const skipWs = () => {
    while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++;
  };
  while (true) {
    skipWs();
    if (i >= input.length) return { ok: false };
    const ch = input[i];
    if (ch === '"') {
      bare = false;
      i++;
      let out = '';
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\') {
          i++;
          if (i >= input.length) return { ok: false };
          out += input[i];
          i++;
        } else {
          out += input[i];
          i++;
        }
      }
      if (i >= input.length || input[i] !== '"') return { ok: false };
      i++;
      segments.push(out);
    } else if (ch === "'") {
      bare = false;
      i++;
      const end = input.indexOf("'", i);
      if (end < 0) return { ok: false };
      segments.push(input.slice(i, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < input.length && /[A-Za-z0-9_-]/.test(input[i] as string)) i++;
      if (i === start) return { ok: false };
      segments.push(input.slice(start, i));
    }
    skipWs();
    if (i < input.length && input[i] === '.') {
      i++;
      continue;
    }
    if (input.startsWith(stopChar, i)) {
      return { ok: true, segments, nextIndex: i + stopChar.length, bare };
    }
    return { ok: false };
  }
}

interface LexState {
  multiline: '"""' | "'''" | null;
  bracketDepth: number;
  braceDepth: number;
}

function advanceLexState(line: string, state: LexState): void {
  let i = 0;
  while (i < line.length) {
    if (state.multiline === '"""') {
      if (line.startsWith('"""', i)) {
        i += 3;
        while (line[i] === '"') i++;
        state.multiline = null;
      } else if (line[i] === '\\') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state.multiline === "'''") {
      if (line.startsWith("'''", i)) {
        i += 3;
        while (line[i] === "'") i++;
        state.multiline = null;
      } else {
        i++;
      }
      continue;
    }
    const ch = line[i];
    if (ch === '#') return;
    if (line.startsWith('"""', i)) {
      state.multiline = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multiline = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        i += line[i] === '\\' ? 2 : 1;
      }
      if (line[i] === '"') i++;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < line.length && line[i] !== "'") i++;
      if (line[i] === "'") i++;
      continue;
    }
    if (ch === '[') state.bracketDepth++;
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth--;
    else if (ch === '{') state.braceDepth++;
    else if (ch === '}' && state.braceDepth > 0) state.braceDepth--;
    i++;
  }
}

export function extractTrailingComment(valueText: string): {
  readonly hasValue: boolean;
  readonly suffix: string;
} {
  let i = 0;
  let quote: '"' | "'" | null = null;
  let multiline: '"""' | "'''" | null = null;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < valueText.length) {
    if (multiline === '"""') {
      if (valueText.startsWith('"""', i)) {
        i += 3;
        multiline = null;
      } else if (valueText[i] === '\\') i += 2;
      else i++;
      continue;
    }
    if (multiline === "'''") {
      if (valueText.startsWith("'''", i)) {
        i += 3;
        multiline = null;
      } else i++;
      continue;
    }
    if (quote === '"') {
      if (valueText[i] === '\\') i += 2;
      else if (valueText[i] === '"') {
        quote = null;
        i++;
      } else i++;
      continue;
    }
    if (quote === "'") {
      if (valueText[i] === "'") quote = null;
      i++;
      continue;
    }
    const ch = valueText[i];
    if (valueText.startsWith('"""', i)) {
      multiline = '"""';
      i += 3;
      continue;
    }
    if (valueText.startsWith("'''", i)) {
      multiline = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      i++;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '#' && bracketDepth === 0 && braceDepth === 0) {
      let wsStart = i;
      while (wsStart > 0 && (valueText[wsStart - 1] === ' ' || valueText[wsStart - 1] === '\t')) {
        wsStart--;
      }
      return { hasValue: wsStart > 0, suffix: valueText.slice(wsStart) };
    }
    i++;
  }
  return { hasValue: true, suffix: '' };
}

export interface ParsedSection {
  readonly headerLine: number;
  readonly segments: readonly string[];
  readonly kind: 'root' | 'table' | 'array_table';
  readonly bare: boolean;
  readonly rawHeaderInner: string;
  readonly assignments: ParsedAssignment[];
  endLine: number; // inclusive last line before next section header
  lastStatementEndLine: number; // last line of a key-value assignment (or headerLine if none)
}

export interface ParsedAssignment {
  readonly startLine: number;
  readonly endLine: number;
  readonly segments: readonly string[];
  readonly bare: boolean;
  readonly indent: string;
  readonly equalsOffsetInStartLine: number;
}

export function analyzeToml(lines: readonly SourceLine[]): ParsedSection[] | null {
  const sections: ParsedSection[] = [
    {
      headerLine: -1,
      segments: [],
      kind: 'root',
      bare: true,
      rawHeaderInner: '',
      assignments: [],
      endLine: -1,
      lastStatementEndLine: -1,
    },
  ];
  const lex: LexState = { multiline: null, bracketDepth: 0, braceDepth: 0 };

  let activeAssignment: {
    startLine: number;
    segments: readonly string[];
    bare: boolean;
    indent: string;
    equalsOffset: number;
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const content = (lines[i] as SourceLine).content;
    const atTopLevel = lex.multiline === null && lex.bracketDepth === 0 && lex.braceDepth === 0;
    const currentSection = sections[sections.length - 1] as ParsedSection;

    if (atTopLevel) {
      const trimmed = content.trimStart();
      if (trimmed !== '' && !trimmed.startsWith('#')) {
        if (trimmed.startsWith('[[')) {
          const innerStart = content.length - trimmed.length + 2;
          const parsed = parseKeySegments(content.slice(innerStart), ']]');
          if (!parsed.ok) return null;
          if (!/^[ \t]*(?:#.*)?$/.test(content.slice(innerStart + parsed.nextIndex))) return null;
          currentSection.endLine = i - 1;
          const rawHeaderInner = content.slice(innerStart, innerStart + parsed.nextIndex - 2);
          sections.push({
            headerLine: i,
            segments: parsed.segments,
            kind: 'array_table',
            bare: parsed.bare,
            rawHeaderInner,
            assignments: [],
            endLine: i,
            lastStatementEndLine: i,
          });
        } else if (trimmed.startsWith('[')) {
          const innerStart = content.length - trimmed.length + 1;
          const parsed = parseKeySegments(content.slice(innerStart), ']');
          if (!parsed.ok) return null;
          if (!/^[ \t]*(?:#.*)?$/.test(content.slice(innerStart + parsed.nextIndex))) return null;
          currentSection.endLine = i - 1;
          const rawHeaderInner = content.slice(innerStart, innerStart + parsed.nextIndex - 1);
          sections.push({
            headerLine: i,
            segments: parsed.segments,
            kind: 'table',
            bare: parsed.bare,
            rawHeaderInner,
            assignments: [],
            endLine: i,
            lastStatementEndLine: i,
          });
        } else {
          const indentLen = content.length - trimmed.length;
          const parsed = parseKeySegments(trimmed, '=');
          if (!parsed.ok) return null;
          activeAssignment = {
            startLine: i,
            segments: parsed.segments,
            bare: parsed.bare,
            indent: content.slice(0, indentLen),
            equalsOffset: indentLen + parsed.nextIndex,
          };
        }
      }
    }

    advanceLexState(content, lex);
    const closedStatement =
      lex.multiline === null && lex.bracketDepth === 0 && lex.braceDepth === 0;
    if (activeAssignment && closedStatement) {
      const sec = sections[sections.length - 1] as ParsedSection;
      sec.assignments.push({
        startLine: activeAssignment.startLine,
        endLine: i,
        segments: activeAssignment.segments,
        bare: activeAssignment.bare,
        indent: activeAssignment.indent,
        equalsOffsetInStartLine: activeAssignment.equalsOffset,
      });
      sec.lastStatementEndLine = i;
      activeAssignment = null;
    }
  }
  if (sections.length > 0) {
    (sections[sections.length - 1] as ParsedSection).endLine = lines.length - 1;
  }
  return sections;
}

function layoutError(id: string): string {
  return `Profile ${id} is not written as [profiles.${id}] tables in config.toml; edit it by hand.`;
}

function isStandardHeaderForProfile(section: ParsedSection, id: string): boolean {
  if (section.kind !== 'table' || !section.bare) return false;
  if (section.segments[0] !== 'profiles' || section.segments[1] !== id) return false;
  if (section.segments.length === 2) return section.rawHeaderInner === `profiles.${id}`;
  if (section.segments.length === 3) {
    const sub = section.segments[2] as string;
    return /^[A-Za-z0-9_-]+$/.test(sub) && section.rawHeaderInner === `profiles.${id}.${sub}`;
  }
  return false;
}

function referencesProfileNonStandardly(sections: readonly ParsedSection[], id: string): boolean {
  for (const section of sections) {
    if (section.kind === 'root') {
      for (const a of section.assignments) {
        if (a.segments[0] === 'profiles' && (a.segments.length === 1 || a.segments[1] === id)) {
          return true;
        }
      }
      continue;
    }
    if (section.segments[0] === 'profiles' && section.segments.length === 1) {
      for (const a of section.assignments) {
        if (a.segments[0] === id) return true;
      }
      continue;
    }
    if (section.segments[0] === 'profiles' && section.segments[1] === id) {
      if (!isStandardHeaderForProfile(section, id)) return true;
      if (section.assignments.some((a) => !a.bare || a.segments.length !== 1)) return true;
    }
  }
  return false;
}

function profileMainSection(
  sections: readonly ParsedSection[],
  id: string,
): ParsedSection | undefined {
  return sections.find(
    (section) =>
      section.kind === 'table' &&
      section.segments.length === 2 &&
      section.segments[0] === 'profiles' &&
      section.segments[1] === id &&
      isStandardHeaderForProfile(section, id),
  );
}

function deepEqualProfile(a: Profile | undefined, b: Profile | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function nonProfileConfigEqual(
  before: ReturnType<typeof parseConfigText>['config'],
  after: ReturnType<typeof parseConfigText>['config'],
): boolean {
  const stripProfiles = (c: ReturnType<typeof parseConfigText>['config']) => {
    const { profiles: _, ...rest } = c;
    return rest;
  };
  return JSON.stringify(stripProfiles(before)) === JSON.stringify(stripProfiles(after));
}

function verifyProfilesDelta(
  beforeConfig: ReturnType<typeof parseConfigText>['config'],
  afterConfig: ReturnType<typeof parseConfigText>['config'],
  id: string,
  verifyTarget: (
    beforeProfile: Profile,
    afterProfiles: Exclude<Profiles, { error: string }>,
  ) => boolean,
): boolean {
  if ('error' in beforeConfig.profiles || 'error' in afterConfig.profiles) return false;
  if (!nonProfileConfigEqual(beforeConfig, afterConfig)) return false;
  const oldP = beforeConfig.profiles;
  const newP = afterConfig.profiles;
  if (oldP.default !== newP.default) return false;
  if (oldP.checkIntervalSeconds !== newP.checkIntervalSeconds) return false;
  if (oldP.checkTimeoutSeconds !== newP.checkTimeoutSeconds) return false;

  const target = oldP.entries[id];
  if (!target) return false;
  for (const [otherId, profile] of Object.entries(oldP.entries)) {
    if (otherId === id) continue;
    if (!Object.hasOwn(newP.entries, otherId)) return false;
    if (!deepEqualProfile(profile, newP.entries[otherId])) return false;
  }
  return verifyTarget(target, newP);
}

export function detectEol(lines: readonly SourceLine[]): '\r\n' | '\n' {
  for (const line of lines) {
    if (line.eol === '\r\n') return '\r\n';
    if (line.eol === '\n') return '\n';
  }
  return '\n';
}

function replaceBareKeyAssignment(
  lines: SourceLine[],
  assignment: ParsedAssignment,
  key: string,
  formattedValue: string,
  defaultEol: '\r\n' | '\n',
): boolean {
  if (
    !assignment.bare ||
    assignment.segments.length !== 1 ||
    assignment.startLine !== assignment.endLine
  ) {
    return false;
  }
  const line = lines[assignment.startLine] as SourceLine;
  const rawAfterEquals = line.content.slice(assignment.equalsOffsetInStartLine);
  const { suffix } = extractTrailingComment(rawAfterEquals);
  const eol = line.eol || defaultEol;
  const newContent = `${assignment.indent}${key} = ${formattedValue}${suffix}`;
  lines[assignment.startLine] = {
    raw: `${newContent}${eol}`,
    content: newContent,
    eol,
  };
  return true;
}

function insertKeyAfterSection(
  lines: SourceLine[],
  section: ParsedSection,
  newAssignments: readonly { key: string; value: string }[],
  defaultEol: '\r\n' | '\n',
): void {
  const insertAt = section.lastStatementEndLine + 1;
  const indent = section.assignments[0]?.indent ?? '';
  // Ensure the line immediately before insertion terminates with a newline.
  if (insertAt > 0) {
    const prev = lines[insertAt - 1] as SourceLine;
    if (prev.eol === '') {
      lines[insertAt - 1] = {
        raw: `${prev.content}${defaultEol}`,
        content: prev.content,
        eol: defaultEol,
      };
    }
  }
  const inserted = newAssignments.map(({ key, value }) => {
    const content = `${indent}${key} = ${value}`;
    return {
      raw: `${content}${defaultEol}`,
      content,
      eol: defaultEol,
    };
  });
  lines.splice(insertAt, 0, ...inserted);
}

export type ProfileConfigMutationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export function renameProfileInConfig(
  id: string,
  newLabel: string,
  configPath: string,
): ProfileConfigMutationOutcome<{ readonly label: string }> {
  if (id === 'default') return { ok: false, error: 'The built-in default cannot be changed.' };
  const labelError = validateProfileLabel(newLabel);
  if (labelError) return { ok: false, error: `profiles.${id}.label: ${labelError}` };

  const outcome = editConfigFile({
    configPath,
    createParent: false,
    plan({ existing, destination }) {
      let oldParsed: ReturnType<typeof parseConfigText>;
      try {
        oldParsed = parseConfigText(existing, destination);
      } catch (err) {
        return { ok: false, refused: err instanceof Error ? err.message : String(err) };
      }
      if ('error' in oldParsed.config.profiles) {
        return { ok: false, refused: oldParsed.config.profiles.error };
      }
      if (!Object.hasOwn(oldParsed.config.profiles.entries, id)) {
        return { ok: false, refused: `Unknown profile ${id}. Run remi profile ls.` };
      }

      const lines = splitSourceLines(existing);
      const sections = analyzeToml(lines);
      if (!sections || referencesProfileNonStandardly(sections, id)) {
        return { ok: false, refused: layoutError(id) };
      }
      const main = profileMainSection(sections, id);
      if (!main) return { ok: false, refused: layoutError(id) };

      const labelAssign = main.assignments.find((a) => a.segments[0] === 'label');
      if (!labelAssign) return { ok: false, refused: layoutError(id) };

      const defaultEol = detectEol(lines);
      const updated = [...lines];
      if (
        !replaceBareKeyAssignment(
          updated,
          labelAssign,
          'label',
          JSON.stringify(newLabel),
          defaultEol,
        )
      ) {
        return { ok: false, refused: layoutError(id) };
      }
      const nextText = updated.map((l) => l.raw).join('');

      let newParsed: ReturnType<typeof parseConfigText>;
      try {
        newParsed = parseConfigText(nextText, destination);
      } catch {
        return { ok: false, refused: layoutError(id) };
      }
      const valid = verifyProfilesDelta(
        oldParsed.config,
        newParsed.config,
        id,
        (oldEntry, newP) => {
          if (
            Object.keys(newP.entries).length !==
            Object.keys((oldParsed.config.profiles as Exclude<Profiles, { error: string }>).entries)
              .length
          ) {
            return false;
          }
          const updatedEntry = newP.entries[id];
          return !!updatedEntry && deepEqualProfile({ ...oldEntry, label: newLabel }, updatedEntry);
        },
      );
      if (!valid) return { ok: false, refused: layoutError(id) };

      return { ok: true, tx: { nextText, value: { label: newLabel } } };
    },
  });

  if (!outcome.ok) {
    if ((outcome.thrown as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: false, error: `Unknown profile ${id}. Run remi profile ls.` };
    }
    if (outcome.thrown) return { ok: false, error: outcome.refused };
    return {
      ok: false,
      error: outcome.refused.startsWith('Config file not found:')
        ? `Unknown profile ${id}. Run remi profile ls.`
        : outcome.refused,
    };
  }
  return { ok: true, value: outcome.value };
}

export function setProfileRemoteInConfig(
  id: string,
  mode: 'hidden' | 'visible' | 'selectable',
  configPath: string,
): ProfileConfigMutationOutcome<{
  readonly remoteVisible: boolean;
  readonly remoteSelectable: boolean;
}> {
  if (id === 'default') return { ok: false, error: 'The built-in default cannot be changed.' };
  const remoteVisible = mode !== 'hidden';
  const remoteSelectable = mode === 'selectable';

  const outcome = editConfigFile({
    configPath,
    createParent: false,
    plan({ existing, destination }) {
      let oldParsed: ReturnType<typeof parseConfigText>;
      try {
        oldParsed = parseConfigText(existing, destination);
      } catch (err) {
        return { ok: false, refused: err instanceof Error ? err.message : String(err) };
      }
      if ('error' in oldParsed.config.profiles) {
        return { ok: false, refused: oldParsed.config.profiles.error };
      }
      if (!Object.hasOwn(oldParsed.config.profiles.entries, id)) {
        return { ok: false, refused: `Unknown profile ${id}. Run remi profile ls.` };
      }

      const lines = splitSourceLines(existing);
      const sections = analyzeToml(lines);
      if (!sections || referencesProfileNonStandardly(sections, id)) {
        return { ok: false, refused: layoutError(id) };
      }
      const main = profileMainSection(sections, id);
      if (!main) return { ok: false, refused: layoutError(id) };

      const visibleAssign = main.assignments.find((a) => a.segments[0] === 'remote_visible');
      const selectableAssign = main.assignments.find((a) => a.segments[0] === 'remote_selectable');
      const defaultEol = detectEol(lines);
      const updated = [...lines];

      if (visibleAssign) {
        if (
          !replaceBareKeyAssignment(
            updated,
            visibleAssign,
            'remote_visible',
            String(remoteVisible),
            defaultEol,
          )
        ) {
          return { ok: false, refused: layoutError(id) };
        }
      }
      if (selectableAssign) {
        if (
          !replaceBareKeyAssignment(
            updated,
            selectableAssign,
            'remote_selectable',
            String(remoteSelectable),
            defaultEol,
          )
        ) {
          return { ok: false, refused: layoutError(id) };
        }
      }
      const missing: { key: string; value: string }[] = [];
      if (!visibleAssign) missing.push({ key: 'remote_visible', value: String(remoteVisible) });
      if (!selectableAssign)
        missing.push({ key: 'remote_selectable', value: String(remoteSelectable) });
      if (missing.length > 0) {
        insertKeyAfterSection(updated, main, missing, defaultEol);
      }

      const nextText = updated.map((l) => l.raw).join('');
      let newParsed: ReturnType<typeof parseConfigText>;
      try {
        newParsed = parseConfigText(nextText, destination);
      } catch {
        return { ok: false, refused: layoutError(id) };
      }
      const valid = verifyProfilesDelta(
        oldParsed.config,
        newParsed.config,
        id,
        (oldEntry, newP) => {
          if (
            Object.keys(newP.entries).length !==
            Object.keys((oldParsed.config.profiles as Exclude<Profiles, { error: string }>).entries)
              .length
          ) {
            return false;
          }
          const updatedEntry = newP.entries[id];
          return (
            !!updatedEntry &&
            deepEqualProfile({ ...oldEntry, remoteVisible, remoteSelectable }, updatedEntry)
          );
        },
      );
      if (!valid) return { ok: false, refused: layoutError(id) };

      return { ok: true, tx: { nextText, value: { remoteVisible, remoteSelectable } } };
    },
  });

  if (!outcome.ok) {
    if ((outcome.thrown as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: false, error: `Unknown profile ${id}. Run remi profile ls.` };
    }
    if (outcome.thrown) return { ok: false, error: outcome.refused };
    return {
      ok: false,
      error: outcome.refused.startsWith('Config file not found:')
        ? `Unknown profile ${id}. Run remi profile ls.`
        : outcome.refused,
    };
  }
  return { ok: true, value: outcome.value };
}

export function removeProfileInConfig(
  id: string,
  configPath: string,
  sessionCheck?: {
    readonly liveRegistry?: SessionRegistryFile;
    readonly sessionStore?: SessionStore;
  },
): ProfileConfigMutationOutcome<{ readonly directories: readonly string[] }> {
  if (id === 'default') return { ok: false, error: 'The built-in default cannot be changed.' };

  const outcome = editConfigFile({
    configPath,
    createParent: false,
    plan({ existing, destination }) {
      let oldParsed: ReturnType<typeof parseConfigText>;
      try {
        oldParsed = parseConfigText(existing, destination);
      } catch (err) {
        return { ok: false, refused: err instanceof Error ? err.message : String(err) };
      }
      if ('error' in oldParsed.config.profiles) {
        return { ok: false, refused: oldParsed.config.profiles.error };
      }
      const oldProfiles = oldParsed.config.profiles;
      const target = oldProfiles.entries[id];
      if (!target) {
        return { ok: false, refused: `Unknown profile ${id}. Run remi profile ls.` };
      }
      if (oldProfiles.default === id) {
        return {
          ok: false,
          refused: `Profile ${id} is this machine's default. Change [profiles] default in config.toml first.`,
        };
      }
      const live = liveSessionsInProfile(
        id,
        sessionCheck?.liveRegistry ?? new SessionRegistryFile(),
        sessionCheck?.sessionStore ?? new SessionStore(),
      );
      if (!live.ok) {
        return {
          ok: false,
          refused: 'Could not check for running sessions; nothing was changed.',
        };
      }
      if (live.sessionIds.length > 0) {
        return { ok: false, refused: `A session is running in profile ${id}. End it first.` };
      }

      const lines = splitSourceLines(existing);
      const sections = analyzeToml(lines);
      if (!sections || referencesProfileNonStandardly(sections, id)) {
        return { ok: false, refused: layoutError(id) };
      }
      const owned = sections.filter((section) => isStandardHeaderForProfile(section, id));
      if (owned.length === 0) return { ok: false, refused: layoutError(id) };

      const removeLine = new Array<boolean>(lines.length).fill(false);
      for (const section of owned) {
        const nextSection = sections.find((candidate) => candidate.headerLine > section.headerLine);
        const removeEnd =
          nextSection && isStandardHeaderForProfile(nextSection, id)
            ? section.endLine
            : section.lastStatementEndLine;
        for (let lineIdx = section.headerLine; lineIdx <= removeEnd; lineIdx++) {
          removeLine[lineIdx] = true;
        }
      }
      const nextText = lines
        .filter((_, idx) => !removeLine[idx])
        .map((l) => l.raw)
        .join('');

      let newParsed: ReturnType<typeof parseConfigText>;
      try {
        newParsed = parseConfigText(nextText, destination);
      } catch {
        return { ok: false, refused: layoutError(id) };
      }
      const valid = verifyProfilesDelta(
        oldParsed.config,
        newParsed.config,
        id,
        (_oldEntry, newP) => {
          if (Object.hasOwn(newP.entries, id)) return false;
          return Object.keys(newP.entries).length === Object.keys(oldProfiles.entries).length - 1;
        },
      );
      if (!valid) return { ok: false, refused: layoutError(id) };

      const directories = [target.claude?.dir, target.codex?.dir].filter(
        (dir): dir is string => dir !== undefined,
      );
      return { ok: true, tx: { nextText, value: { directories } } };
    },
  });

  if (!outcome.ok) {
    if ((outcome.thrown as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: false, error: `Unknown profile ${id}. Run remi profile ls.` };
    }
    if (outcome.thrown) return { ok: false, error: outcome.refused };
    return {
      ok: false,
      error: outcome.refused.startsWith('Config file not found:')
        ? `Unknown profile ${id}. Run remi profile ls.`
        : outcome.refused,
    };
  }
  return { ok: true, value: outcome.value };
}
