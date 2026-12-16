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
 *   further; an open prompt is `prompt_up`; no runtime is `unavailable`. A writer that admits
 *   only at once (`immediateAdmission`, agy ACP) never queues an agent request at all: while
 *   any operation runs or waits, or the writer is not ready, it is refused at admission.
 * - Human input (any authenticated human chat path, or the owner's takeover) sets the
 *   `human_active` latch BEFORE its effect, and tells the writer any readiness it observed is
 *   stale. While it is set, agent input is refused `human_active`. Only `handBack` (the machine
 *   owner's local control path) clears it.
 * - A write that may have reached the harness and then failed is `uncertain`; it is never
 *   retried. A partial write (text typed, Enter not) fences all further agent input until the
 *   owner hands back.
 * - A request id seen before returns the first result (or joins the pending one); it is never
 *   written twice. Ids are remembered for the inbox's whole life (up to 1024; past that a new id
 *   is refused, never an old one forgotten).
 * - An agent request may carry the hub's deadline for its authority; past it, nothing is written.
 * - `close` (revocation, parent exit, `close_agent`) refuses every queued agent send and owner
 *   control at once and resolves only when no agent or control operation is running, so the hub
 *   can report a worker fenced only once it is.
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
  /** Human input reached (or is about to reach) the session: any readiness observed is stale. */
  noteHuman?(): void;
  /**
   * A3b: agent input is admitted only when it can be written now. A request that would wait in
   * the queue (behind a running turn, say) is refused at admission with the writer's readiness,
   * so it can never be written after the turn it arrived during.
   */
  readonly immediateAdmission?: boolean;
}

/**
 * A caller's effect-time authority for an owner control (M2): runs `effect` synchronously, and
 * only while the authority still holds; returns whether it ran.
 */
export type InboxControlCommit = (effect: () => void) => boolean;

export const INBOX_LIMITS = {
  queue: 16,
  textBytes: 16 * 1024,
  /**
   * Agent request ids the inbox remembers for its whole life (a refused one is forgotten, since it
   * wrote nothing). Never evicted: when it is full, a new id is refused, so an old id can never
   * be written a second time.
   */
  rememberedRequests: 1024,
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

type OperationKind = 'agent' | 'control' | 'human';

interface Operation {
  readonly kind: OperationKind;
  readonly run: () => Promise<void>;
  /** Settle without running (the inbox closed before the operation's turn). */
  readonly cancel: () => void;
}

export interface SessionInboxEvents {
  /** Accepted input, for the mailbox's attribution; `method` is how the writer delivered it. */
  onAccepted?: (sender: InboxSender, text: string, method: string | undefined) => void;
  onLatchChange?: (humanActive: boolean) => void;
}

const REFUSED_UNAVAILABLE = { outcome: 'refused', code: 'unavailable' } as const;

export class SessionInbox {
  private readonly queue: Operation[] = [];
  private running: Operation | null = null;
  private settledRunning: Promise<void> = Promise.resolve();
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

  get isClosed(): boolean {
    return this.closed;
  }

  get pending(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /**
   * The agent path: one plain chat line from a delegating parent. The runtime is captured here,
   * at admission, and must still be the same at the request's turn and at every effect boundary.
   * `deadline` (epoch milliseconds) is the hub's authority for this one request: past it, nothing
   * is written.
   */
  sendAgent(
    requestId: string,
    parentSessionId: string,
    text: string,
    deadline?: number,
  ): Promise<InboxResult> {
    const known = this.results.get(requestId);
    if (known) return known;
    if (this.closed) return Promise.resolve(REFUSED_UNAVAILABLE);
    // The replay fence: a full memory refuses new ids rather than forget an old one.
    if (this.results.size >= INBOX_LIMITS.rememberedRequests) {
      return Promise.resolve(REFUSED_UNAVAILABLE);
    }
    const admitted = this.writer.incarnation();
    if (admitted === null) return Promise.resolve(REFUSED_UNAVAILABLE);
    if (this.writer.immediateAdmission === true) {
      // Nothing waits: an empty queue and a ready writer, or a refusal now. The operation below
      // then runs synchronously to the writer's own check-and-write.
      if (this.running !== null || this.queue.length > 0) {
        return Promise.resolve({ outcome: 'refused', code: 'busy' });
      }
      const ready = this.writer.readiness();
      if (ready !== 'ready') return Promise.resolve({ outcome: 'refused', code: ready });
    }
    const sender: InboxSender = { kind: 'agent', parentSessionId };
    const result = this.admit('agent', async () => {
      if (agentTextRefusal(text) !== null) return REFUSED_UNAVAILABLE;
      return this.write(sender, text, admitted, deadline);
    });
    this.results.set(requestId, result);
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
   * It still runs after the delegation closed: a person's input never depends on the delegation.
   */
  runHuman<T>(effect: () => Promise<T>): Promise<T | { outcome: 'refused'; code: 'busy' }> {
    return this.admitRaw('human', async () => {
      this.noteHuman();
      return effect();
    });
  }

  /**
   * Note human input that does not pass through the queue (a raw terminal keystroke). The latch
   * is set synchronously, before the caller writes.
   */
  noteHumanInput(): void {
    this.noteHuman();
  }

  /**
   * Owner takeover: queued like any admission, so it takes effect at a write boundary.
   *
   * `commit` (M2, a remote takeover) is the caller's authority, checked at the effect: it is
   * called synchronously at the operation's turn with the latch change, and must run it (and
   * return true) only while the original authority still holds; false means it did not run, and
   * the control is refused. Nothing is held while the control waits in the queue.
   */
  takeOver(commit?: InboxControlCommit): Promise<InboxResult> {
    return this.admit('control', async () => {
      if (this.closed) return REFUSED_UNAVAILABLE;
      return this.commitControl(commit, () => this.noteHuman());
    });
  }

  /**
   * Owner hand-back: clears the latch and the partial-write fence at a write boundary. `commit`
   * as for {@link takeOver}.
   */
  handBack(commit?: InboxControlCommit): Promise<InboxResult> {
    return this.admit('control', async () => {
      if (this.closed) return REFUSED_UNAVAILABLE;
      return this.commitControl(commit, () => {
        this.fenced = false;
        // Whatever the person did meanwhile, readiness must be observed again.
        this.writer.noteHuman?.();
        this.setHumanActive(false);
      });
    });
  }

  private commitControl(commit: InboxControlCommit | undefined, effect: () => void): InboxResult {
    let ran = false;
    const run = (): void => {
      ran = true;
      effect();
    };
    if (commit === undefined) run();
    else {
      try {
        commit(run);
      } catch {
        // Whether it ran decides the result, not how the commit ended.
      }
    }
    // The latch changed exactly when the effect ran; a commit that did not run it changed nothing.
    return ran ? { outcome: 'accepted' } : REFUSED_UNAVAILABLE;
  }

  /**
   * Stop admitting agent input for good (delegation revoked or runtime gone). Queued agent sends
   * and owner controls are refused now, without running; a running agent write is stopped at its
   * next effect boundary by its guard. Queued human input still runs. Resolves once no agent or
   * control operation is running any more: from then, the delegation can cause no effect.
   */
  close(): Promise<void> {
    this.closed = true;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const op = this.queue[i];
      if (op === undefined || op.kind === 'human') continue;
      this.queue.splice(i, 1);
      op.cancel();
    }
    return this.running !== null && this.running.kind !== 'human'
      ? this.settledRunning
      : Promise.resolve();
  }

  private noteHuman(): void {
    this.writer.noteHuman?.();
    this.setHumanActive(true);
  }

  private setHumanActive(value: boolean): void {
    if (this.humanActive === value) return;
    this.humanActive = value;
    this.events.onLatchChange?.(value);
  }

  private admit(kind: 'agent' | 'control', op: () => Promise<InboxResult>): Promise<InboxResult> {
    return this.admitRaw(kind, op, () => REFUSED_UNAVAILABLE);
  }

  private admitRaw<T>(
    kind: OperationKind,
    op: () => Promise<T>,
    cancelled?: () => T,
  ): Promise<T | { outcome: 'refused'; code: 'busy' }> {
    if (this.queue.length + (this.running ? 1 : 0) >= INBOX_LIMITS.queue) {
      return Promise.resolve({ outcome: 'refused', code: 'busy' } as const);
    }
    return new Promise((resolve, reject) => {
      const operation: Operation = {
        kind,
        run: async () => {
          let result: { ok: true; value: T } | { ok: false; error: unknown };
          try {
            result = { ok: true, value: await op() };
          } catch (error) {
            result = { ok: false, error };
          }
          // The turn lock is released before the caller hears the result, so a caller that sends
          // again at once finds the inbox free (an immediate-admission writer would refuse it).
          if (this.running === operation) this.running = null;
          if (result.ok) resolve(result.value);
          else reject(result.error);
        },
        cancel: () => {
          if (cancelled) resolve(cancelled());
          else reject(new Error('the inbox closed'));
        },
      };
      this.queue.push(operation);
      this.pump();
    });
  }

  private pump(): void {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    this.running = next;
    this.settledRunning = next.run().finally(() => {
      // A caller may already have started the next operation (see `admitRaw`).
      if (this.running === next) this.running = null;
      this.pump();
    });
  }

  /** The agent write, inside the turn lock. */
  private async write(
    sender: InboxSender,
    text: string,
    admitted: string,
    deadline: number | undefined,
  ): Promise<InboxResult> {
    const refusal = (): InboxRefusalCode | null => {
      if (this.closed) return 'unavailable';
      if (deadline !== undefined && Date.now() > deadline) return 'unavailable';
      if (sender.kind === 'agent' && this.humanActive) return 'human_active';
      if (this.fenced) return 'unavailable';
      if (this.writer.incarnation() !== admitted) return 'unavailable';
      return null;
    };
    const early = refusal();
    if (early !== null) return { outcome: 'refused', code: early };
    const ready = this.writer.readiness();
    if (ready !== 'ready') return { outcome: 'refused', code: ready };

    let effected = false;
    let outcome: WriterOutcome;
    try {
      outcome = await this.writer.write(text, refusal, () => {
        effected = true;
      });
    } catch {
      outcome = effected ? { kind: 'uncertain' } : { kind: 'refused', code: 'unavailable' };
    }
    switch (outcome.kind) {
      case 'accepted':
        this.events.onAccepted?.(sender, text, outcome.method);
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
