/**
 * Messages that wait for the running turn to end: in order, one per turn, in memory only.
 *
 * The queue decides only when. `release` sends the first message through the same checks as a direct
 * send, and what it refuses for now stays first. No shipped session has a queue (D8).
 */

import type { InputOutcome, InputRefusal } from '../harness/types.ts';

export const QUEUE_LIMITS = {
  messages: 8,
  bytes: 64 * 1024,
  lifetimeMs: 30 * 60_000,
} as const;

/** How often a waiting queue looks at the turn, the prompt and the draft. */
const POLL_MS = 100;

/** A refusal that ends by itself. Nothing was written, so the message keeps its place. */
const PASSING: ReadonlySet<InputRefusal> = new Set(['busy', 'prompt_up', 'tui_busy', 'starting']);

/** `cancel` counts from the moment it returns: no byte is written after it that was not before. */
export interface QueuedSend {
  readonly outcome: 'queued';
  /** The one final outcome. */
  readonly final: Promise<InputOutcome>;
  cancel(code: InputRefusal): void;
}

interface Entry<T> {
  readonly item: T;
  readonly bytes: number;
  readonly expiresAt: number;
  readonly settle: (outcome: InputOutcome) => void;
  releasing: boolean;
  cancelled: InputRefusal | null;
}

export interface TurnQueueDeps<T> {
  /** Why this message can never be sent any more, or null. */
  readonly lost: (item: T) => InputRefusal | null;
  /** The turn is over on a positive signal, and nothing holds a message back. */
  readonly idle: () => boolean;
  /** `cancelled` is asked again at each write, and says yes from the end of the lifetime on. */
  readonly release: (item: T, cancelled: () => boolean) => Promise<InputOutcome>;
  readonly lifetimeMs?: number;
}

export class TurnQueue<T> {
  private readonly entries: Entry<T>[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: TurnQueueDeps<T>) {}

  get size(): number {
    return this.entries.length;
  }

  /** Null when the queue is full. */
  add(item: T, bytes: number): QueuedSend | null {
    const waiting = this.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (this.entries.length >= QUEUE_LIMITS.messages || waiting + bytes > QUEUE_LIMITS.bytes) {
      return null;
    }
    const { promise, resolve } = Promise.withResolvers<InputOutcome>();
    const entry: Entry<T> = {
      item,
      bytes,
      expiresAt: performance.now() + (this.deps.lifetimeMs ?? QUEUE_LIMITS.lifetimeMs),
      settle: resolve,
      releasing: false,
      cancelled: null,
    };
    this.entries.push(entry);
    this.timer ??= setInterval(() => this.poll(), POLL_MS);
    this.timer.unref?.();
    return {
      outcome: 'queued',
      final: promise,
      cancel: (code) => {
        entry.cancelled ??= code;
        // While it is being released, the release says what was written.
        if (!entry.releasing) this.finish(entry, { outcome: 'refused', code: entry.cancelled });
      },
    };
  }

  private poll(): void {
    for (const entry of [...this.entries]) {
      if (entry.releasing) continue;
      const code =
        this.deps.lost(entry.item) ??
        (performance.now() >= entry.expiresAt ? ('queue_expired' as const) : null);
      if (code !== null) this.finish(entry, { outcome: 'refused', code });
    }
    const [first] = this.entries;
    if (first !== undefined && !first.releasing && this.deps.idle()) void this.release(first);
  }

  private async release(entry: Entry<T>): Promise<void> {
    entry.releasing = true;
    const outcome = await this.deps.release(entry.item, () => {
      // The release can wait for the terminal past the end of the message's lifetime.
      if (performance.now() >= entry.expiresAt) entry.cancelled ??= 'queue_expired';
      return entry.cancelled !== null;
    });
    entry.releasing = false;
    if (outcome.outcome !== 'refused') this.finish(entry, outcome);
    else if (entry.cancelled !== null) {
      this.finish(entry, { outcome: 'refused', code: entry.cancelled });
    } else if (!PASSING.has(outcome.code)) this.finish(entry, outcome);
  }

  private finish(entry: Entry<T>, outcome: InputOutcome): void {
    const at = this.entries.indexOf(entry);
    if (at !== -1) this.entries.splice(at, 1);
    if (this.entries.length === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    entry.settle(outcome);
  }
}
