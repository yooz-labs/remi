/**
 * The audit of device settings writes (#1805, ADR 0052): one JSON line per committed write in
 * `<REMI_HOME>/config-changes.log` (0600, kept under 1 MiB by rotating to `.1`), and one line per
 * changed key for the hub log.
 *
 * Registry values only: the key, the value before and after, whether it was a reset, the device's
 * approved label and its fingerprint. Never a path, raw TOML or another table's value.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { boundedEscape } from '@remi/shared';
import type { AuditedChange } from './settings-writer.ts';

export const SETTINGS_AUDIT_FILE = 'config-changes.log';
/** The log rotates to `<file>.1` before a write would take it past this size. */
export const SETTINGS_AUDIT_MAX_BYTES = 1024 * 1024;
const LABEL_MAX_CODE_POINTS = 64;

export interface SettingsAuditDevice {
  /** The label the person approved the key with (`remi authorize --label`). */
  readonly label: string;
  readonly fingerprint: string;
}

export interface SettingsAuditEntry {
  readonly at: string;
  readonly device: SettingsAuditDevice;
  readonly changes: readonly AuditedChange[];
}

/** One-line, escaped, bounded device label. */
function safeLabel(label: string): string {
  return boundedEscape(label.replaceAll('\n', ' ').replaceAll('\t', ' '), LABEL_MAX_CODE_POINTS);
}

/** The hub log lines of one write, one per key: `[Config] <label> <fp8> set k a -> b`. */
export function settingsAuditLogLines(entry: SettingsAuditEntry): string[] {
  const who = `${safeLabel(entry.device.label)} ${entry.device.fingerprint.slice(0, 8)}`;
  return entry.changes.map((change) =>
    change.reset
      ? `[Config] ${who} reset ${change.key} ${String(change.from)} -> ${String(change.to)}`
      : `[Config] ${who} set ${change.key} ${String(change.from)} -> ${String(change.to)}`,
  );
}

/**
 * Append one entry to the audit file. Throws on any failure; the caller has already committed the
 * write, so it reports the write as done and logs an audit fault.
 */
export function appendSettingsAudit(remiDirectory: string, entry: SettingsAuditEntry): void {
  const file = path.join(remiDirectory, SETTINGS_AUDIT_FILE);
  const line = `${JSON.stringify({
    at: entry.at,
    device: { label: safeLabel(entry.device.label), fingerprint: entry.device.fingerprint },
    changes: entry.changes.map((change) => ({
      key: change.key,
      from: change.from,
      to: change.to,
      ...(change.reset && { reset: true }),
    })),
  })}\n`;
  const bytes = Buffer.from(line, 'utf8');
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size + bytes.length > SETTINGS_AUDIT_MAX_BYTES) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW |
      (fs.constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('settings audit log is not a regular file');
    if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
