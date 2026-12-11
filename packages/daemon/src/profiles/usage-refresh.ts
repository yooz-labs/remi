import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import type { ProfileUsageOutcome } from '@remi/shared';
import type { Profiles } from './profile-config.ts';
import {
  type RefreshOwner,
  type UsageRefreshMailbox,
  refreshNonce,
} from './usage-refresh-mailbox.ts';
import type { UsageStore } from './usage-store.ts';

type Mail = NonNullable<ReturnType<UsageRefreshMailbox['consume']>>;
export type RefreshCandidate = {
  owner: RefreshOwner;
  activity: number;
  startedAt: number;
};
const sameOwner = (first: RefreshOwner, second: RefreshOwner): boolean =>
  first.sessionId === second.sessionId &&
  first.runtime === second.runtime &&
  first.binding === second.binding &&
  first.epoch === second.epoch &&
  first.profile === second.profile &&
  first.harness === second.harness;

export function selectCodexRefresh(
  candidates: readonly RefreshCandidate[],
): RefreshCandidate | undefined {
  return candidates
    .filter(({ owner }) => owner.harness === 'codex')
    .sort(
      (a, b) =>
        b.activity - a.activity ||
        b.startedAt - a.startedAt ||
        (a.owner.sessionId < b.owner.sessionId
          ? -1
          : Number(a.owner.sessionId > b.owner.sessionId)),
    )[0];
}

/** The periodic discovery tick may reuse a parse while the file signature is unchanged. */
export function createRefreshDiscoveryPolicy(path: string, readStrict: () => Profiles) {
  let cached: { signature: string; profiles: Profiles } | undefined;
  return (): Profiles => {
    let signature: string;
    try {
      const stat = statSync(path, { bigint: true });
      signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return readStrict();
      signature = 'missing';
    }
    if (cached?.signature === signature) return cached.profiles;
    const profiles = readStrict();
    cached = { signature, profiles };
    return profiles;
  };
}

type ReadContext = { mail: Mail; insideCommit: boolean };
type Plan = {
  codex?: RefreshCandidate | undefined;
  claude: readonly RefreshCandidate[];
  claudeObserved: boolean;
  codexSubscription: boolean;
};

export class UsageRefresh {
  private readonly reads = new AsyncLocalStorage<ReadContext>();
  constructor(
    readonly mailbox: UsageRefreshMailbox,
    private readonly store: UsageStore,
    private readonly candidates: (profile: string) => readonly RefreshCandidate[],
  ) {}

  plan(profile: string, codexSubscription: boolean, claudeObserved: boolean): Plan {
    const candidates = this.candidates(profile);
    return {
      codex: selectCodexRefresh(candidates),
      claude: candidates.filter(({ owner }) => owner.harness === 'claude'),
      claudeObserved,
      codexSubscription,
    };
  }

  async refresh(
    profile: string,
    codexSubscription: boolean,
    claudeObserved: boolean,
    allowed: () => boolean,
  ): Promise<ProfileUsageOutcome> {
    const startedAt = Date.now();
    const deadline = startedAt + 10_000;
    const nonce = refreshNonce();
    const queued: RefreshOwner[] = [];
    try {
      if (!allowed()) return 'error';
      if (!this.store.claimRefresh(profile, nonce, startedAt)) return 'too_soon';
      const plan = this.plan(profile, codexSubscription, claudeObserved);
      if (plan.codex) {
        const { owner } = plan.codex;
        if (!this.mailbox.enqueue(owner, nonce, deadline)) return 'error';
        queued.push(owner);
        return await this.wait(owner, nonce, deadline, allowed);
      }
      if (plan.claudeObserved) {
        if (plan.claude.length === 0) return 'no_live_session';
        for (const { owner } of plan.claude) {
          if (!this.mailbox.enqueue(owner, nonce, deadline)) return 'error';
          queued.push(owner);
        }
        const outcomes = await Promise.all(
          queued.map((owner) => this.wait(owner, nonce, deadline, allowed)),
        );
        if (outcomes.includes('timeout')) return 'timeout';
        if (!allowed() || outcomes.some((outcome) => outcome !== 'reread')) return 'error';
        return this.store.completeClaudeRefresh(profile, nonce) ? 'reread' : 'timeout';
      }
      return plan.codexSubscription ? 'no_live_session' : 'not_applicable';
    } catch {
      return 'error';
    } finally {
      for (const owner of queued) {
        try {
          this.mailbox.cancel(owner, nonce);
        } catch {
          // The owner retires expired and replaced mail on its next tick.
        }
      }
    }
  }

  private async wait(
    owner: RefreshOwner,
    nonce: string,
    deadline: number,
    allowed: () => boolean,
  ): Promise<ProfileUsageOutcome> {
    for (;;) {
      if (!allowed()) return 'error';
      const candidate = this.candidates(owner.profile).find(({ owner: candidate }) =>
        sameOwner(owner, candidate),
      );
      if (!candidate) return 'error';
      if (owner.harness === 'codex' && this.store.refreshCompleted(owner.profile, nonce))
        return 'refreshed';
      const result = this.mailbox.result(owner, nonce);
      if (result) return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'timeout';
      await Bun.sleep(Math.min(remaining, 80));
    }
  }

  /** Called by the owning process's tick. Consumed mail cannot start another read. */
  async tick(
    owner: RefreshOwner,
    activity: number,
    isCurrent: (freshPolicy: boolean) => boolean,
    read: (deadline: number, guard: () => boolean) => Promise<boolean> | boolean,
  ): Promise<void> {
    if (!isCurrent(false)) return;
    this.mailbox.publish(owner, activity);
    const mail = this.mailbox.consume(owner);
    if (!mail) return;
    const context: ReadContext = { mail, insideCommit: false };
    const guard = () =>
      Date.now() < mail.deadline &&
      isCurrent(true) &&
      (context.insideCommit || this.mailbox.current(mail));
    let outcome: 'refreshed' | 'reread' | 'error' | 'timeout' = 'error';
    try {
      if (guard()) {
        const deadline = performance.now() + Math.max(0, mail.deadline - Date.now());
        const success = await this.reads.run(context, () => read(deadline, guard));
        if (success && isCurrent(true))
          outcome = owner.harness === 'codex' ? 'refreshed' : 'reread';
        else if (Date.now() >= mail.deadline) outcome = 'timeout';
      }
    } finally {
      this.mailbox.finish(mail, outcome);
    }
  }

  /** The existing sink calls this synchronously; cancellation and merge share the session lock. */
  commitCodexRead<T>(commit: (nonce?: string) => T): T | undefined {
    const context = this.reads.getStore();
    if (!context) return commit();
    return this.mailbox.commit(context.mail, () => {
      context.insideCommit = true;
      try {
        return commit(context.mail.nonce);
      } finally {
        context.insideCommit = false;
      }
    });
  }
}
