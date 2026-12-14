import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { isAuthorityEpoch } from '../storage/authority-epoch.ts';
import { decodeUsageOwner, isUsagePid, usageSessionId } from './session-usage.ts';
import {
  openUsageChild,
  openUsageSweepHome,
  readUsageFileDetails,
  retireUsageDirectory,
  usageChildMatches,
  usageDirectoryEntries,
  withUsageChild,
  withUsageLock,
} from './usage-key.ts';

const graceMs = 10 * 60 * 1000;
const entriesPerBatch = 128;
const retirementsPerBatch = 16;
const transientSuffix = /^\.(starting|retired)-[0-9a-f]{24}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function port(value: unknown, min: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 65535;
}

// The registry permits public read modes. Keep the same owner and refuse links
// or group/other write access. Its regular reader also enumerates and reaps rows.
function registryAllowsRemoval(home: number, sessionId: string): boolean {
  return (
    withUsageChild(
      home,
      'live-sessions',
      false,
      (registry) => {
        const file = readUsageFileDetails(registry, `${sessionId}.json`, 64 * 1024, false);
        if (!file) return true;
        const row = object(JSON.parse(utf8.decode(file.data)));
        if (
          !row ||
          row['sessionId'] !== sessionId ||
          !isUsagePid(row['pid']) ||
          !port(row['wsPort'], 1) ||
          !port(row['hookPort'], 0) ||
          typeof row['projectPath'] !== 'string' ||
          typeof row['name'] !== 'string' ||
          typeof row['startedAt'] !== 'string' ||
          !Number.isFinite(Date.parse(row['startedAt'])) ||
          (row['harness'] !== undefined && typeof row['harness'] !== 'string') ||
          (row['version'] !== undefined && typeof row['version'] !== 'string') ||
          (row['claudeChildPid'] !== undefined && !isUsagePid(row['claudeChildPid'])) ||
          (row['claudeChildExited'] !== undefined &&
            typeof row['claudeChildExited'] !== 'boolean') ||
          (row['notificationRuntime'] !== undefined &&
            !isAuthorityEpoch(row['notificationRuntime']))
        )
          return false;
        const questions = row['pendingQuestions'];
        if (
          questions !== undefined &&
          (!Array.isArray(questions) ||
            !questions.every((value: unknown) => {
              const question = object(value);
              return (
                question &&
                typeof question['id'] === 'string' &&
                question['id'].length > 0 &&
                typeof question['label'] === 'string' &&
                typeof question['createdAt'] === 'string'
              );
            }))
        )
          return false;
        return pidIsGone(row['pid']);
      },
      false,
    ) ?? true
  );
}

function oldEnough(now: number, ...times: unknown[]): boolean {
  return times.every(
    (time) =>
      typeof time === 'number' && Number.isFinite(time) && time >= 0 && time <= now - graceMs,
  );
}

function eligible(home: number, directory: number, sessionId: string, canonical: boolean): boolean {
  const now = Date.now();
  const mtimeMs = fs.fstatSync(directory).mtimeMs;
  if (!oldEnough(now, mtimeMs)) return false;
  if (canonical && !registryAllowsRemoval(home, sessionId)) return false;
  const file = readUsageFileDetails(directory, 'owner.json', 4096);
  // Codex refresh mailboxes can also have bare UUID names. Only a matching
  // Claude owner marker can authorize retirement of a bare UUID.
  if (!file) return !canonical;
  if (!oldEnough(now, file.mtimeMs)) return false;
  const marker = object(JSON.parse(utf8.decode(file.data)));
  const createdAtMs = marker?.['createdAtMs'];
  if (
    createdAtMs !== undefined &&
    (!Number.isSafeInteger(createdAtMs) || !oldEnough(now, createdAtMs))
  )
    return false;
  if (!canonical) return true;
  const owner = decodeUsageOwner(marker, sessionId);
  return (
    owner !== undefined &&
    withUsageChild(directory, `owner-${owner.owner}`, false, () => true) === true &&
    pidIsGone(owner.pid)
  );
}

function* sweep(homePath: string, report: (message: string) => void): Generator<void, void> {
  const descriptors: number[] = [];
  let failures = 0;
  try {
    const home = openUsageSweepHome(homePath);
    if (home === undefined) return;
    descriptors.push(home);
    const root = openUsageChild(home, 'profile-usage', false);
    if (root === undefined) return;
    descriptors.push(root);
    const sessions = openUsageChild(root, 'sessions', false);
    if (sessions === undefined) return;
    descriptors.push(sessions);
    let entries = 0;
    let attempts = 0;
    for (const entry of usageDirectoryEntries(sessions)) {
      entries++;
      const sessionId = entry.slice(0, 36);
      const canonical = sessionId === entry;
      if (usageSessionId.test(sessionId) && (canonical || transientSuffix.test(entry.slice(36)))) {
        try {
          withUsageChild(sessions, entry, false, (directory) =>
            withUsageLock(
              sessions,
              sessionId,
              () => {
                if (
                  !usageChildMatches(home, 'profile-usage', root) ||
                  !usageChildMatches(root, 'sessions', sessions) ||
                  !usageChildMatches(sessions, entry, directory)
                )
                  return;
                if (!eligible(home, directory, sessionId, canonical)) return;
                attempts++;
                const destination = canonical
                  ? `${sessionId}.retired-${randomBytes(12).toString('hex')}`
                  : entry;
                retireUsageDirectory(sessions, entry, directory, destination);
              },
              // Claude creates its lock before publishing a bare UUID directory.
              { nonblocking: true, existing: canonical },
            ),
          );
        } catch {
          failures++;
        }
      }
      if (entries >= entriesPerBatch || attempts >= retirementsPerBatch) {
        yield;
        entries = 0;
        attempts = 0;
      }
    }
  } catch {
    failures++;
  } finally {
    for (const fd of descriptors.reverse()) fs.closeSync(fd);
    if (failures > 0)
      report(`[Profiles] Usage session sweep skipped ${failures} unreadable or unexpected entries`);
  }
}

/** Run one bounded startup batch. A hub continues from the same cursor. */
export function sweepSessionUsage(
  home: string,
  serve: boolean,
  report: (message: string) => void,
): void {
  const cursor = sweep(home, report);
  const advance = () => {
    if (cursor.next().done) return;
    if (serve) setTimeout(advance, 0).unref();
    else cursor.return();
  };
  advance();
}
