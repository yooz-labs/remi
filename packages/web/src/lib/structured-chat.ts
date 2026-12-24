/**
 * `chat_submit_request` for a daemon older than the composer contract (ADR 0043, ADR 0053): one
 * explicit submit, one concrete socket generation; never an outbox or automatic retry. Who uses it
 * is decided in `legacy-composer.ts`.
 */
import type { StructuredChatPendingTarget } from '@/types';
import {
  type ChatSubmitOutcome,
  type ChatSubmitRequest,
  type ChatSubmitResult,
  STRUCTURED_CHAT_LIMITS,
  generateId,
  validChatSubmitText,
} from '@remi/shared';

export interface StructuredChatContext {
  readonly generation: object;
  readonly sessionId: string;
  readonly threadId: string;
}
interface Transport {
  context(sessionId: string, threadId: string): StructuredChatContext | null;
  send(request: ChatSubmitRequest): boolean;
}
interface Pending {
  readonly request: ChatSubmitRequest;
  readonly context: StructuredChatContext;
  readonly resolve: (outcome: ChatSubmitOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Synchronous handoff outcome from attempting a structured chat submission. */
export type ChatSubmitHandoff =
  | {
      readonly started: false;
      readonly outcome: Extract<ChatSubmitOutcome, { readonly outcome: 'refused' }>;
      readonly reason: string;
    }
  | {
      readonly started: true;
      readonly requestId: string;
      readonly seq: number;
      readonly sessionId: string;
      readonly threadId: string;
      readonly result: Promise<ChatSubmitOutcome>;
    };

const unknown = (): ChatSubmitOutcome => ({ outcome: 'uncertain', code: 'delivery_unknown' });
const same = (a: StructuredChatContext, b: StructuredChatContext | null) =>
  !!b && a.generation === b.generation && a.sessionId === b.sessionId && a.threadId === b.threadId;

export function refusedHandoff(
  code: Extract<ChatSubmitOutcome, { readonly outcome: 'refused' }>['code'],
  reason = chatSubmissionLabel({ outcome: 'refused', code }),
): Extract<ChatSubmitHandoff, { started: false }> {
  return { started: false, outcome: { outcome: 'refused', code }, reason };
}

/** Local validation refusal copy for malformed or oversized formatted chat text. */
export function localChatSubmitRefusalReason(content: string, hasReply = false): string {
  if (content.trim().length === 0) return 'Not sent. Enter a message before sending.';
  if (content.includes('\0')) return 'Not sent. Message cannot contain NUL characters.';
  if (new TextEncoder().encode(content).length > STRUCTURED_CHAT_LIMITS.textBytes) {
    return hasReply
      ? 'Not sent. Message with quoted reply exceeds 16 KiB; shorten it or clear the reply.'
      : 'Not sent. Use nonblank text up to 16 KiB.';
  }
  return 'Not sent. Use nonblank valid UTF-8 text up to 16 KiB.';
}

export class StructuredChatController {
  private generation: object | null = null;
  private blockedGeneration: object | null = null;
  private readonly sequences = new Map<string, number>();
  private pending: Pending | null = null;
  private closed = false;
  private readonly transport: Transport;
  private readonly timeoutMs: number;
  constructor(transport: Transport, timeoutMs = 15000) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
  }
  get needsReconnect(): boolean {
    return !this.closed && this.generation !== null && this.blockedGeneration === this.generation;
  }
  get pendingTarget(): StructuredChatPendingTarget | null {
    if (!this.pending) return null;
    return {
      sessionId: this.pending.request.sessionId,
      threadId: this.pending.request.binding.harnessSessionId,
    };
  }

  /** Align controller generation with a freshly connected socket even before a thread binds. */
  syncGeneration(generation: object | null): void {
    if (this.closed || !generation || generation === this.generation) return;
    this.disconnect();
    this.generation = generation;
    this.sequences.clear();
    this.blockedGeneration = null;
  }

  private context(sessionId: string, threadId: string): StructuredChatContext | null {
    if (this.closed) return null;
    const current = this.transport.context(sessionId, threadId);
    if (current) this.syncGeneration(current.generation);
    return current;
  }
  canSubmit(sessionId: string, threadId: string): boolean {
    const current = this.context(sessionId, threadId);
    return (
      !!current &&
      current.sessionId === sessionId &&
      current.threadId === threadId &&
      !this.pending &&
      this.blockedGeneration !== current.generation
    );
  }

  /**
   * Synchronously validate wire text, route context, sequence budget and single-flight
   * ownership before consuming a sequence or invoking transport. Once transport is invoked,
   * returns `{ started: true }` and settles any failure as uncertain on this generation.
   */
  beginSubmit(
    sessionId: string,
    threadId: string,
    content: string,
    id = generateId(),
  ): ChatSubmitHandoff {
    if (!validChatSubmitText(content)) {
      return refusedHandoff('malformed', localChatSubmitRefusalReason(content));
    }
    const context = this.context(sessionId, threadId);
    if (!context || context.sessionId !== sessionId || context.threadId !== threadId) {
      return refusedHandoff('unavailable');
    }
    if (this.pending || this.blockedGeneration === context.generation) {
      return refusedHandoff('busy');
    }
    if (!this.sequences.has(sessionId) && this.sequences.size >= 64) {
      return refusedHandoff('unavailable');
    }
    const seq = (this.sequences.get(sessionId) ?? 0) + 1;
    if (seq > STRUCTURED_CHAT_LIMITS.maxSequence) {
      return refusedHandoff('sequence');
    }
    // Revalidate exact live context before consuming a sequence or invoking transport.
    if (!same(context, this.transport.context(sessionId, threadId))) {
      return refusedHandoff('unavailable');
    }
    const request: ChatSubmitRequest = Object.freeze({
      type: 'chat_submit_request',
      id,
      timestamp: new Date().toISOString(),
      sessionId,
      seq,
      binding: Object.freeze({ harness: 'codex', harnessSessionId: threadId }),
      content,
    });
    this.sequences.set(sessionId, seq);
    let resolveOutcome!: (outcome: ChatSubmitOutcome) => void;
    const result = new Promise<ChatSubmitOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const timer = setTimeout(() => this.finish(unknown()), this.timeoutMs);
    this.pending = { request, context: { ...context }, resolve: resolveOutcome, timer };
    // Once send is invoked, a thrown/false transport result cannot establish non-delivery.
    try {
      if (!this.transport.send(request)) {
        this.finish(unknown());
      }
    } catch {
      this.finish(unknown());
    }
    return { started: true, requestId: id, seq, sessionId, threadId, result };
  }

  async submit(
    sessionId: string,
    threadId: string,
    content: string,
    id = generateId(),
  ): Promise<ChatSubmitOutcome> {
    const handoff = this.beginSubmit(sessionId, threadId, content, id);
    return handoff.started ? handoff.result : handoff.outcome;
  }
  receive(result: ChatSubmitResult): void {
    const pending = this.pending;
    if (
      !pending ||
      result.requestId !== pending.request.id ||
      result.seq !== pending.request.seq ||
      result.sessionId !== pending.request.sessionId
    )
      return;
    this.finish(
      same(
        pending.context,
        this.transport.context(pending.request.sessionId, pending.request.binding.harnessSessionId),
      )
        ? result
        : unknown(),
    );
  }
  private finish(outcome: ChatSubmitOutcome): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (outcome.outcome === 'uncertain') this.blockedGeneration = pending.context.generation;
    pending.resolve(outcome);
  }
  disconnect(): void {
    this.finish(unknown());
  }
  invalidateSession(sessionId: string): void {
    if (this.pending?.request.sessionId === sessionId) this.finish(unknown());
  }
  dispose(): void {
    this.closed = true;
    this.disconnect();
    this.sequences.clear();
  }
}

export function chatSubmissionLabel(outcome: ChatSubmitOutcome): string {
  if (outcome.outcome === 'accepted')
    return outcome.method === 'turn/steer' ? 'Added to current turn' : 'Accepted by Codex';
  if (outcome.outcome === 'uncertain')
    return 'Delivery unknown. Check the session, then reconnect before sending again.';
  switch (outcome.code) {
    case 'prompt_up':
      return 'Not sent. Answer the pending prompt first.';
    case 'binding_changed':
      return 'Not sent. The session moved to another thread.';
    case 'malformed':
      return 'Not sent. Use nonblank text up to 16 KiB.';
    case 'busy':
      return 'Not sent. Wait for the pending submission or reconnect after an uncertain delivery.';
    case 'sequence':
    case 'conflict':
      return 'Not sent. Reconnect before sending again.';
    default:
      return 'Not sent. Reconnect to a machine that supports Codex chat.';
  }
}
