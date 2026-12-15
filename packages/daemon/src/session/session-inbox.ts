/**
 * One live session's inbox (M1, interactive subagents): the single admission point for chat
 * text that a parent agent sends to a delegated child, serialized with the existing human chat
 * paths and with owner takeover.
 *
 * Harness neutral: the inbox knows nothing of PTYs, hooks or app-servers. A harness writer
 * (`InboxWriter`) reports readiness and performs the write; the inbox owns ordering, the turn
 * lock, the `human_active` latch, the partial-write fence, request deduplication and the result.
 *
 * The rules, each enforced here:
 * - A bounded FIFO of at most 16 admission operations. A 17th is refused `busy` at once.
 * - One operation holds the turn lock at a time. The lock covers revalidation and the write
 *   boundary only; it is released as soon as the write returns, never held across a turn
 *   response or a mailbox read.
 * - A request captures the runtime incarnation at admission; at its turn and again at the
 *   effect boundary (the writer's guard) the incarnation, the latch and the fence are checked.
 * - A request that reaches its turn while the runtime is busy is refused `busy`, not queued
 *   further; an open prompt is `prompt_up`; no runtime is `unavailable`.
 * - Human input (any authenticated human chat path, or the owner's takeover) sets the
 *   `human_active` latch BEFORE its effect. While it is set, agent input is refused
 *   `human_active`. Only `handBack` (the machine owner's local control path) clears it.
 * - A write that may have reached the harness and then failed is `uncertain`; it is never
 *   retried. A partial write (text typed, Enter not) fences all further agent input until the
 *   owner hands back.
 * - A request id seen before returns the first result (or joins the pending one); it is never
 *   written twice.
 */

export type InboxSender =
  | { readonly kind: 'agent'; readonly parentSessionId: string }
  | { readonly kind: 'human' };

export type InboxRefusalCode = 'busy' | 'prompt_up' | 'human_active' | 'unavailable';

export type InboxResult =
  | { readonly outcome: 'accepted'; readonly method?: string | undefined }
  | { readonly outcome: 'refused'; readonly code: InboxRefusalCode }
  | { readonly outcome: 'uncertain' };

export type InboxReadiness = 'ready' | 'busy' | 'prompt_up' | 'unavailable';

/** What a harness writer reports after an attempted write. */
export type WriterOutcome =
  | { readonly kind: 'accepted'; readonly method?: string | undefined }
  | { readonly kind: 'refused'; readonly code: InboxRefusalCode }
  /** The effect may have happened, but the result was lost. */
  | { readonly kind: 'uncertain' }
  /** Part of the input reached the harness and the rest did not (text without its Enter). */
  | { readonly kind: 'partial' };

export interface InboxWriter {
  /** An opaque key for the current runtime (session, binding, process); null when none. */
  incarnation(): string | null;
  /** Readiness right now, read at the request's turn. */
  readiness(): InboxReadiness;
  /**
   * Write `text`. `guard` is called synchronously at every effect boundary (before text, before
   * Enter, before the RPC send); a non-null result means stop and write nothing more. `claim` is
   * called once, synchronously, at the first effect: from then the writer reports `busy` until
   * a new readiness observation.
   */
  write(
    text: string,
    guard: () => InboxRefusalCode | null,
    claim: () => void,
  ): Promise<WriterOutcome>;
}

export const INBOX_LIMITS = {
  queue: 16,
  textBytes: 16 * 1024,
  rememberedRequests: 256,
} as const;

/**
 * Why `text` is not a single plain chat line an agent may send, or null. Refused: empty text,
 * more than 16 KiB, any C0 or C1 control (line breaks and tabs included) or DEL, and a first
 * character that a harness reads as a command (`/` slash command, `!` shell mode, `#` memory,
 * `&` background).
 */
export function agentTextRefusal(text: unknown): string | null {
  if (typeof text !== 'string') return 'the message must be text';
  if (text.trim().length === 0) return 'the message is empty';
  if (Buffer.byteLength(text, 'utf8') > INBOX_LIMITS.textBytes) return 'the message is too long';
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text)) {
    return 'the message must be one line of plain text';
  }
  const first = text.trimStart()[0];
  if (first === '/' || first === '!' || first === '#' || first === '&') {
    return 'the message must not start with a command character';
  }
  return null;
}

interface Operation {
  readonly run: () => Promise<void>;
}

export interface SessionInboxEvents {
  /** Accepted input, for the mailbox's attribution. */
  onAccepted?: (sender: InboxSender, text: string) => void;
  onLatchChange?: (humanActive: boolean) => void;
}

export class SessionInbox {
  private readonly queue: Operation[] = [];
  private running = false;
  private humanActive = false;
  private fenced = false;
  private closed = false;
  private readonly results = new Map<string, Promise<InboxResult>>();

  constructor(
    private readonly writer: InboxWriter,
    private readonly events: SessionInboxEvents = {},
  ) {}

  get isHumanActive(): boolean {
    return this.humanActive;
  }

  get isFenced(): boolean {
    return this.fenced;
  }

  get pending(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /** The agent path: one plain chat line from a delegating parent. */
  sendAgent(requestId: string, parentSessionId: string, text: string): Promise<InboxResult> {
    const known = this.results.get(requestId);
    if (known) return known;
    const sender: InboxSender = { kind: 'agent', parentSessionId };
    const result = this.admit(async () => {
      if (agentTextRefusal(text) !== null) return { outcome: 'refused', code: 'unavailable' };
      return this.write(sender, text);
    });
    this.remember(requestId, result);
    // A refusal wrote nothing, so the same request id may be tried again.
    void result.then((value) => {
      if (value.outcome === 'refused' && this.results.get(requestId) === result) {
        this.results.delete(requestId);
      }
    });
    return result;
  }

  /**
   * The human chat path: set the latch, then run the existing human write inside the turn lock,
   * so it is serialized with agent sends. The callback keeps its own guards and result codec.
   */
  runHuman<T>(effect: () => Promise<T>): Promise<T | { outcome: 'refused'; code: 'busy' }> {
    return this.admitRaw(async () => {
      this.setHumanActive(true);
      return effect();
    });
  }

  /**
   * Note human input that does not pass through the queue (a raw terminal keystroke). The latch
   * is set synchronously, before the caller writes.
   */
  noteHumanInput(): void {
    this.setHumanActive(true);
  }

  /** Owner takeover: queued like any admission, so it takes effect at a write boundary. */
  takeOver(): Promise<InboxResult> {
    return this.admit(async () => {
      this.setHumanActive(true);
      return { outcome: 'accepted' };
    });
  }

  /** Owner hand-back: clears the latch and the partial-write fence at a write boundary. */
  handBack(): Promise<InboxResult> {
    return this.admit(async () => {
      this.fenced = false;
      this.setHumanActive(false);
      return { outcome: 'accepted' };
    });
  }

  /** Stop admitting agent input for good (delegation revoked or runtime gone). */
  close(): void {
    this.closed = true;
  }

  private setHumanActive(value: boolean): void {
    if (this.humanActive === value) return;
    this.humanActive = value;
    this.events.onLatchChange?.(value);
  }

  private remember(requestId: string, result: Promise<InboxResult>): void {
    this.results.set(requestId, result);
    while (this.results.size > INBOX_LIMITS.rememberedRequests) {
      const oldest = this.results.keys().next().value as string;
      this.results.delete(oldest);
    }
  }

  private admit(op: () => Promise<InboxResult>): Promise<InboxResult> {
    return this.admitRaw(op);
  }

  private admitRaw<T>(op: () => Promise<T>): Promise<T | { outcome: 'refused'; code: 'busy' }> {
    if (this.queue.length + (this.running ? 1 : 0) >= INBOX_LIMITS.queue) {
      return Promise.resolve({ outcome: 'refused', code: 'busy' } as const);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({
        run: async () => {
          try {
            resolve(await op());
          } catch (error) {
            reject(error);
          }
        },
      });
      this.pump();
    });
  }

  private pump(): void {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    this.running = true;
    void next.run().finally(() => {
      this.running = false;
      this.pump();
    });
  }

  /** The agent write, inside the turn lock. */
  private async write(sender: InboxSender, text: string): Promise<InboxResult> {
    const refusal = (): InboxRefusalCode | null => {
      if (this.closed) return 'unavailable';
      if (sender.kind === 'agent' && this.humanActive) return 'human_active';
      if (this.fenced) return 'unavailable';
      return null;
    };
    const admitted = this.writer.incarnation();
    const early = refusal();
    if (early !== null) return { outcome: 'refused', code: early };
    if (admitted === null) return { outcome: 'refused', code: 'unavailable' };
    const ready = this.writer.readiness();
    if (ready !== 'ready') return { outcome: 'refused', code: ready };

    let effected = false;
    let outcome: WriterOutcome;
    try {
      outcome = await this.writer.write(
        text,
        () => {
          const now = refusal();
          if (now !== null) return now;
          if (this.writer.incarnation() !== admitted) return 'unavailable';
          return null;
        },
        () => {
          effected = true;
        },
      );
    } catch {
      outcome = effected ? { kind: 'uncertain' } : { kind: 'refused', code: 'unavailable' };
    }
    switch (outcome.kind) {
      case 'accepted':
        this.events.onAccepted?.(sender, text);
        return { outcome: 'accepted', ...(outcome.method && { method: outcome.method }) };
      case 'refused':
        return { outcome: 'refused', code: outcome.code };
      case 'partial':
        this.fenced = true;
        return { outcome: 'uncertain' };
      case 'uncertain':
        return { outcome: 'uncertain' };
    }
  }
}
