import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { ProfileLimitWait } from '@remi/shared';
import { logError } from '../cli/logger.ts';
import {
  makeUsageDirectory,
  readUsageFile,
  removeUsageFile,
  renameUsageEntry,
  retireUsageDirectory,
  usageChildMatches,
  withUsageChild,
  withUsageDirectory,
  withUsageLock,
  writeUsageFile,
} from './usage-key.ts';
import type { ClaudeWindows, UsageStore } from './usage-store.ts';

export const usageSessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const profileId = /^[a-z0-9][a-z0-9-]{0,31}$/;
const validProfileId = (value: unknown): value is string =>
  typeof value === 'string' && profileId.test(value) && /[a-z]/.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const safeInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export function isUsagePid(value: unknown): value is number {
  return safeInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function decodeUsageOwner(raw: unknown, sessionId: string) {
  if (
    !isObject(raw) ||
    raw['version'] !== 1 ||
    raw['harness'] !== 'claude' ||
    raw['sessionId'] !== sessionId ||
    typeof raw['owner'] !== 'string' ||
    !/^[0-9a-f]{64}$/.test(raw['owner']) ||
    !validProfileId(raw['profile']) ||
    !isUsagePid(raw['pid']) ||
    !safeInteger(raw['createdAtMs'])
  )
    return;
  return { owner: raw['owner'], pid: raw['pid'] };
}

function readPrivateJson(dir: number, file: string): unknown {
  try {
    const contents = readUsageFile(dir, file, 4096);
    return contents ? JSON.parse(contents.toString('utf8')) : undefined;
  } catch {
    return undefined;
  }
}

function decodeWindows(raw: unknown, token: string): ClaudeWindows | undefined {
  if (!isObject(raw) || raw['version'] !== 1 || raw['owner'] !== token) return undefined;
  const result: ClaudeWindows = {};
  for (const name of ['fiveHour', 'sevenDay'] as const) {
    const item = raw[name];
    if (
      !isObject(item) ||
      typeof item['usedPercentage'] !== 'number' ||
      !Number.isFinite(item['usedPercentage']) ||
      item['usedPercentage'] < 0 ||
      item['usedPercentage'] > 100 ||
      !safeInteger(item['capturedAt'])
    )
      continue;
    result[name] = {
      usedPercentage: item['usedPercentage'],
      capturedAt: item['capturedAt'],
      ...(safeInteger(item['resetsAt']) && { resetsAt: item['resetsAt'] }),
    };
  }
  return result;
}

/** A session-local writer capability, fenced under one lock on replacement and disposal. */
export class ClaudeSessionUsage {
  readonly destination: string;
  readonly owner: string;
  private readonly sessionId: string;
  private active = true;
  private generation = 0;
  private last: ClaudeWindows = {};
  private baseline: ClaudeWindows = {};
  private blocked = new Set<'fiveHour' | 'sevenDay'>();

  constructor(
    private readonly home: string,
    readonly profile: string,
    sessionId: string,
    private readonly store: UsageStore,
  ) {
    if (!usageSessionId.test(sessionId.toLowerCase()) || !validProfileId(profile))
      throw new Error('Usage session unavailable');
    this.sessionId = sessionId.toLowerCase();
    this.owner = randomBytes(32).toString('hex');
    this.destination = path.join(home, 'profile-usage', 'sessions', this.sessionId, 'claude.json');
    this.withSessions(true, (root, sessions) =>
      withUsageLock(sessions, this.sessionId, () => {
        this.generation = store.claudeAuthority(profile, root).generation;
        const stage = `${this.sessionId}.starting-${randomBytes(12).toString('hex')}`;
        makeUsageDirectory(sessions, stage);
        try {
          const published = withUsageChild(sessions, stage, false, (directory) => {
            writeUsageFile(
              directory,
              'owner.json',
              Buffer.from(
                JSON.stringify({
                  version: 1,
                  owner: this.owner,
                  profile,
                  harness: 'claude',
                  sessionId: this.sessionId,
                  pid: process.pid,
                  createdAtMs: Date.now(),
                }),
              ),
            );
            makeUsageDirectory(directory, `owner-${this.owner}`);
            withUsageChild(sessions, this.sessionId, false, (previous) =>
              this.retire(sessions, previous),
            );
            return (
              usageChildMatches(sessions, stage, directory) &&
              renameUsageEntry(sessions, stage, this.sessionId)
            );
          });
          if (!published) throw new Error('Usage session unavailable');
        } catch (error) {
          withUsageChild(sessions, stage, false, (directory) =>
            retireUsageDirectory(sessions, stage, directory),
          );
          throw error;
        }
      }),
    );
  }

  private retire(sessions: number, directory: number): void {
    const retired = `${this.sessionId}.retired-${randomBytes(12).toString('hex')}`;
    // Fence the status-line capability even if an unexpected artifact keeps
    // the retired directory from being removed.
    if (
      usageChildMatches(sessions, this.sessionId, directory) &&
      renameUsageEntry(sessions, this.sessionId, retired)
    )
      retireUsageDirectory(sessions, retired, directory);
  }

  private withSessions<T>(create: boolean, action: (root: number, sessions: number) => T) {
    return withUsageDirectory(
      this.home,
      ['profile-usage'],
      (root) => withUsageChild(root, 'sessions', create, (sessions) => action(root, sessions)),
      create,
    );
  }

  private current(directory: number): boolean {
    if (!this.active) return false;
    const owner = readPrivateJson(directory, 'owner.json');
    return (
      isObject(owner) &&
      owner['version'] === 1 &&
      owner['owner'] === this.owner &&
      owner['profile'] === this.profile &&
      owner['harness'] === 'claude'
    );
  }

  private locked<T>(action: (directory: number, root: number) => T): T | undefined {
    return this.withSessions(true, (root, sessions) =>
      withUsageLock(sessions, this.sessionId, () =>
        withUsageChild(sessions, this.sessionId, false, (directory) =>
          this.current(directory) ? action(directory, root) : undefined,
        ),
      ),
    );
  }

  /** Reread does not change a captured time, even if no window is present. */
  reread(): ClaudeWindows | undefined {
    return this.locked((directory, root) => {
      const windows = decodeWindows(readPrivateJson(directory, 'claude.json'), this.owner);
      if (!windows) return undefined;
      const authority = this.store.claudeAuthority(this.profile, root);
      if (authority.generation !== this.generation) {
        this.generation = authority.generation;
        this.baseline = { ...this.last };
        this.blocked = new Set(['fiveHour', 'sevenDay']);
      }
      const ready: ClaudeWindows = {};
      const changed: Array<'fiveHour' | 'sevenDay'> = [];
      for (const name of ['fiveHour', 'sevenDay'] as const) {
        const item = windows[name];
        if (!item) continue;
        if (this.blocked.has(name)) {
          const baseline = this.baseline[name];
          if (
            item.capturedAt <= authority.cutoff ||
            (baseline && item.usedPercentage === baseline.usedPercentage)
          )
            continue;
          changed.push(name);
        }
        ready[name] = item;
      }
      if (this.store.mergeClaude(this.profile, authority.generation, ready, root)) {
        for (const name of changed) this.blocked.delete(name);
      }
      for (const name of ['fiveHour', 'sevenDay'] as const)
        if (windows[name]) this.last[name] = windows[name];
      return windows;
    });
  }
  authSuccess(now: number): void {
    this.locked((_directory, root) => {
      this.store.invalidateClaude(this.profile, now, root);
    });
  }
  rotate(): void {
    this.locked((directory, root) => {
      const authority = this.store.claudeAuthority(this.profile, root);
      if (this.generation !== authority.generation) {
        this.generation = authority.generation;
        this.baseline = { ...this.last };
        this.blocked = new Set(['fiveHour', 'sevenDay']);
      } else if (this.blocked.size === 0) {
        this.baseline = {};
      }
      this.last = {};
      removeUsageFile(directory, 'wait.json');
    });
  }
  setWait(wait: (ProfileLimitWait & { binding?: string }) | undefined): void {
    this.locked((directory) => {
      if (wait)
        writeUsageFile(
          directory,
          'wait.json',
          Buffer.from(JSON.stringify({ version: 1, owner: this.owner, ...wait })),
        );
      else removeUsageFile(directory, 'wait.json');
    });
  }
  close(): void {
    try {
      this.withSessions(false, (_root, sessions) =>
        withUsageLock(
          sessions,
          this.sessionId,
          () =>
            withUsageChild(sessions, this.sessionId, false, (directory) => {
              if (this.current(directory)) this.retire(sessions, directory);
            }),
          { existing: true },
        ),
      );
    } catch {
      logError('[Profiles] Usage session disposal incomplete');
    } finally {
      this.active = false;
    }
  }
}

/** An old wait may remain on disk after a child exits; require the current binding and owner. */
export function readProfileLimitWait(
  home: string,
  sessionId: string,
  profile: string,
  binding: string,
): ProfileLimitWait | undefined {
  if (!usageSessionId.test(sessionId.toLowerCase()) || !usageSessionId.test(binding.toLowerCase()))
    return;
  return withUsageDirectory(home, ['profile-usage'], (root) =>
    withUsageChild(root, 'sessions', false, (sessions) =>
      withUsageLock(sessions, sessionId, () =>
        withUsageChild(sessions, sessionId, false, (directory) => {
          const owner = readPrivateJson(directory, 'owner.json');
          const wait = readPrivateJson(directory, 'wait.json');
          if (
            !isObject(owner) ||
            owner['version'] !== 1 ||
            owner['harness'] !== 'claude' ||
            owner['profile'] !== profile ||
            typeof owner['owner'] !== 'string' ||
            !isObject(wait) ||
            wait['version'] !== 1 ||
            wait['owner'] !== owner['owner'] ||
            wait['binding'] !== binding ||
            !safeInteger(wait['since'])
          )
            return;
          return {
            since: wait['since'],
            ...(safeInteger(wait['continuesAt']) && { continuesAt: wait['continuesAt'] }),
          };
        }),
      ),
    ),
  );
}
