import { randomBytes } from 'node:crypto';
import type { ProfileUsageOutcome } from '@remi/shared';
import {
  readUsageFile,
  removeUsageFile,
  withUsageChild,
  withUsageDirectory,
  withUsageLock,
  writeUsageFile,
} from './usage-key.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{32}$/;
const PROFILE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/;
const OUTCOMES = ['refreshed', 'reread', 'timeout', 'error'] as const;
type Outcome = (typeof OUTCOMES)[number];
const ownerFile = 'refresh-owner.json';
const requestFile = 'refresh-request.json';

export type RefreshOwner = {
  sessionId: string;
  runtime: string;
  binding: string;
  epoch: string;
  profile: string;
  harness: 'claude' | 'codex';
};
type OwnerRecord = { owner: RefreshOwner; activity: number };
type Mail = {
  owner: RefreshOwner;
  nonce: string;
  deadline: number;
  started?: true;
  outcome?: Outcome;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const matches = (v: unknown, pattern: RegExp): v is string =>
  typeof v === 'string' && pattern.test(v);
const time = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function validOwner(v: unknown): v is RefreshOwner {
  return (
    isRecord(v) &&
    Object.keys(v).length === 6 &&
    matches(v['sessionId'], UUID) &&
    matches(v['runtime'], /^[a-zA-Z0-9_-]{43}$/) &&
    matches(v['binding'], UUID) &&
    matches(v['epoch'], TOKEN) &&
    matches(v['profile'], PROFILE) &&
    (v['harness'] === 'claude' || v['harness'] === 'codex')
  );
}
function same(a: RefreshOwner, b: RefreshOwner): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.runtime === b.runtime &&
    a.binding === b.binding &&
    a.epoch === b.epoch &&
    a.profile === b.profile &&
    a.harness === b.harness
  );
}
export const refreshNonce = (): string => randomBytes(16).toString('hex');

function read(dir: number, file: string): unknown {
  const raw = readUsageFile(dir, file, 2048);
  return raw ? JSON.parse(raw.toString('utf8')) : undefined;
}
function write(dir: number, file: string, data: Mail | OwnerRecord): void {
  writeUsageFile(dir, file, Buffer.from(JSON.stringify(data)));
}
function ownerAt(dir: number): OwnerRecord | undefined {
  const raw = read(dir, ownerFile);
  if (
    isRecord(raw) &&
    Object.keys(raw).length === 2 &&
    validOwner(raw['owner']) &&
    time(raw['activity'])
  )
    return { owner: raw['owner'], activity: raw['activity'] };
}
function mailAt(dir: number): Mail | undefined {
  const raw = read(dir, requestFile);
  if (
    isRecord(raw) &&
    Object.keys(raw).every((key) =>
      ['owner', 'nonce', 'deadline', 'started', 'outcome'].includes(key),
    ) &&
    validOwner(raw['owner']) &&
    matches(raw['nonce'], TOKEN) &&
    time(raw['deadline']) &&
    (raw['started'] === undefined || raw['started'] === true) &&
    (raw['outcome'] === undefined ||
      (raw['started'] === true && OUTCOMES.includes(raw['outcome'] as Outcome)))
  )
    return raw as Mail;
}

/** A stable parent lock serializes operations and directory retirement without splitting an inode. */
export class UsageRefreshMailbox {
  constructor(private readonly home: string) {}

  private inSessions<T>(
    sessionId: string,
    create: boolean,
    action: (dir: number) => T,
  ): T | undefined {
    if (!UUID.test(sessionId)) return;
    return withUsageDirectory(this.home, ['profile-usage'], (root) =>
      withUsageChild(root, 'sessions', create, (sessions) =>
        withUsageLock(sessions, 'refresh-mailboxes', () => action(sessions)),
      ),
    );
  }

  private part(sessionId: string, harness: RefreshOwner['harness']): string {
    return harness === 'claude' ? `refresh-${sessionId}` : sessionId;
  }

  private inSession<T>(
    sessionId: string,
    harness: RefreshOwner['harness'],
    create: boolean,
    action: (dir: number) => T,
  ): T | undefined {
    return this.inSessions(sessionId, create, (sessions) =>
      withUsageChild(sessions, this.part(sessionId, harness), create, action),
    );
  }

  publish(owner: RefreshOwner, activity: number): void {
    if (!validOwner(owner) || !time(activity)) return;
    this.inSession(owner.sessionId, owner.harness, true, (dir) => {
      const old = ownerAt(dir);
      const mail = mailAt(dir);
      if (mail && (mail.deadline <= Date.now() || !same(mail.owner, owner))) {
        removeUsageFile(dir, requestFile);
      }
      if (!old || old.activity !== activity || !same(old.owner, owner))
        write(dir, ownerFile, { owner, activity });
    });
  }
  retire(owner: RefreshOwner): void {
    this.inSessions(owner.sessionId, false, (sessions) => {
      const part = this.part(owner.sessionId, owner.harness);
      const retired = withUsageChild(sessions, part, false, (dir) => {
        const current = ownerAt(dir);
        if (!current || !same(current.owner, owner)) return false;
        removeUsageFile(dir, requestFile);
        removeUsageFile(dir, ownerFile);
        return true;
      });
      if (!retired) return;
      if (owner.harness === 'claude') removeUsageFile(sessions, part, true);
      removeUsageFile(sessions, `.lock-refresh-${owner.sessionId}`);
    });
  }

  candidate(sessionId: string, harness: RefreshOwner['harness']): OwnerRecord | undefined {
    return this.inSession(sessionId, harness, false, ownerAt);
  }

  private forOwner<T>(owner: RefreshOwner, action: (dir: number) => T): T | undefined {
    return this.inSession(owner.sessionId, owner.harness, false, (dir) => {
      const current = ownerAt(dir);
      return current && same(current.owner, owner) ? action(dir) : undefined;
    });
  }

  enqueue(owner: RefreshOwner, nonce: string, deadline: number): boolean {
    if (!TOKEN.test(nonce) || !time(deadline) || deadline <= Date.now()) return false;
    return (
      this.forOwner(owner, (dir) => {
        const prior = mailAt(dir);
        if (prior && same(prior.owner, owner) && prior.deadline > Date.now()) return false;
        write(dir, requestFile, { owner, nonce, deadline });
        return true;
      }) === true
    );
  }
  consume(owner: RefreshOwner): Mail | undefined {
    return this.forOwner(owner, (dir) => {
      const mail = mailAt(dir);
      if (!mail || !same(owner, mail.owner)) return;
      if (mail.deadline <= Date.now()) {
        removeUsageFile(dir, requestFile);
        return;
      }
      if (mail.started) return;
      const started = { ...mail, started: true } as const;
      write(dir, requestFile, started);
      return started;
    });
  }
  private forStarted<T>(mail: Mail, action: (dir: number) => T): T | undefined {
    return this.forOwner(mail.owner, (dir) => {
      const current = mailAt(dir);
      if (
        current?.nonce !== mail.nonce ||
        current.deadline !== mail.deadline ||
        !same(current.owner, mail.owner) ||
        !current.started ||
        current.outcome ||
        current.deadline <= Date.now()
      )
        return;
      return action(dir);
    });
  }
  /** Guard before RPC and after await. Commit also repeats it under the cancellation lock. */
  current(mail: Mail): boolean {
    return this.forStarted(mail, () => true) === true;
  }
  commit<T>(mail: Mail, action: () => T): T | undefined {
    return this.forStarted(mail, action);
  }
  finish(mail: Mail, outcome: Outcome): void {
    this.forStarted(mail, (dir) => write(dir, requestFile, { ...mail, outcome }));
  }
  result(owner: RefreshOwner, nonce: string): ProfileUsageOutcome | undefined {
    return this.forOwner(owner, (dir) => {
      const mail = mailAt(dir);
      if (mail?.nonce === nonce && same(mail.owner, owner)) return mail.outcome;
    });
  }
  cancel(owner: RefreshOwner, nonce: string): void {
    this.forOwner(owner, (dir) => {
      const mail = mailAt(dir);
      if (mail?.nonce === nonce && same(mail.owner, owner)) removeUsageFile(dir, requestFile);
    });
  }
}
