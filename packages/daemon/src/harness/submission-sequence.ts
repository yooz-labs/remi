/**
 * Connection-lifetime sequencing of submit requests (ADR 0043, ADR 0053). The host owns the
 * device, session and binding authority, before a call and before it returns a receipt, a cached one
 * included.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  ChatSubmitOutcome,
  ChatSubmitRequest,
  ChatSubmitResult,
  ComposerClearOutcome,
  ComposerClearRequest,
  ComposerClearResult,
  ComposerSubmitOutcome,
  ComposerSubmitRequest,
  ComposerSubmitResult,
} from '@remi/shared';
import {
  decodeComposerClearFrame,
  decodeComposerFrame,
  decodeStructuredChatFrame,
  encodeComposerClearFrame,
  encodeComposerFrame,
  encodeStructuredChatFrame,
} from '@remi/shared';

const RECENT_RECEIPTS = 32;

/** The outcomes that the sequence itself gives, in every family. */
type SequenceOutcome =
  | { readonly outcome: 'refused'; readonly code: 'unavailable' | 'sequence' | 'conflict' | 'busy' }
  | {
      readonly outcome: 'uncertain';
      readonly code: 'receipt_expired' | 'conflict' | 'delivery_unknown';
    };
/** A send that waits. It frees the one active place, and its receipt stays until `final`. */
export interface Waiting<Outcome> {
  readonly outcome: 'queued';
  readonly final: Promise<Outcome>;
}

interface Codec<Request, Outcome, Result> {
  /** A frozen copy with its members in one order, so that equal requests have one digest. */
  capture(request: Request): Request;
  result(request: Request, outcome: Outcome | SequenceOutcome): Result;
  /** The provisional result of a send that waits. */
  readonly queued?: Outcome;
  /** Say of a repeated request id only that this request wrote nothing. */
  readonly refusesKnownId?: boolean;
}

interface Receipt<Result> {
  readonly requestId: string;
  readonly digest: string;
  promise: Promise<Result>;
  /** Null while the effect runs. The provisional result while the send waits. */
  result: Result | null;
  waiting: boolean;
}

/** One instance per concrete connection/Remi session; never reset on binding or reattachment. */
class RequestSequence<
  Request extends { readonly id: string; readonly seq: number },
  Outcome extends { readonly outcome: string },
  Result extends { readonly outcome: string },
> {
  private highWater = 0;
  private closed = false;
  private active: number | null = null;
  private readonly receipts = new Map<number, Receipt<Result>>();

  constructor(private readonly codec: Codec<Request, Outcome, Result>) {}

  /** Drop stale results without giving old input another sequence/effect window. */
  invalidateReceipts(): void {
    this.receipts.clear();
  }

  close(): void {
    this.closed = true;
    this.receipts.clear();
    // The actual writer's guard must cancel any not-yet-attempted effect.
    // Closing cannot undo input already accepted by a model.
  }

  /** `settled` gets the one final result of a send whose returned result was `queued`. */
  async submit(
    request: Request,
    effect: (request: Request) => Promise<Outcome | Waiting<Outcome>>,
    settled?: (result: Result) => void,
  ): Promise<Result> {
    const { codec } = this;
    const value = codec.capture(request);
    if (this.closed) return codec.result(value, { outcome: 'refused', code: 'unavailable' });
    const digest = digestOf(value);
    if (value.seq <= this.highWater) {
      const old = this.receipts.get(value.seq);
      if (!old) return codec.result(value, { outcome: 'uncertain', code: 'receipt_expired' });
      return old.digest === digest ? old.promise : this.conflict(value, old);
    }
    if (value.seq !== this.highWater + 1)
      return codec.result(value, { outcome: 'refused', code: 'sequence' });
    this.highWater = value.seq;
    const collision = [...this.receipts.values()].find((old) => old.requestId === value.id);
    if (collision) {
      const conflict = codec.refusesKnownId
        ? codec.result(value, { outcome: 'refused', code: 'conflict' })
        : this.conflict(value, collision);
      return this.record(value, digest, conflict);
    }
    if (this.active !== null)
      return this.record(value, digest, codec.result(value, { outcome: 'refused', code: 'busy' }));
    this.active = value.seq;
    const receipt: Receipt<Result> = {
      requestId: value.id,
      digest,
      result: null,
      waiting: false,
      promise: Promise.resolve().then(async () => {
        let response: Result;
        try {
          if (this.closed)
            response = codec.result(value, { outcome: 'refused', code: 'unavailable' });
          else {
            const outcome = await effect(value);
            if (isWaiting(outcome)) response = this.wait(value, receipt, outcome, settled);
            else response = this.finish(value, outcome);
          }
        } catch {
          // The effect may have happened before throwing, including a malformed outcome.
          response = codec.result(value, { outcome: 'uncertain', code: 'delivery_unknown' });
        } finally {
          this.active = null;
        }
        receipt.result = response;
        this.trim();
        return response;
      }),
    };
    this.receipts.set(value.seq, receipt);
    this.trim();
    return receipt.promise;
  }

  /**
   * What `submit` would answer now, without waiting, for a sequence that it has taken. Null for one
   * that it has not. One whose effect still runs is uncertain.
   */
  recorded(request: Request): Result | null {
    const { codec } = this;
    const value = codec.capture(request);
    if (value.seq > this.highWater) return null;
    const old = this.receipts.get(value.seq);
    if (!old) return codec.result(value, { outcome: 'uncertain', code: 'receipt_expired' });
    if (old.digest !== digestOf(value)) return this.conflict(value, old);
    return old.result ?? codec.result(value, { outcome: 'uncertain', code: 'delivery_unknown' });
  }

  private conflict(value: Request, old: Receipt<Result>): Result {
    return this.codec.result(
      value,
      old.result?.outcome === 'refused'
        ? { outcome: 'refused', code: 'conflict' }
        : { outcome: 'uncertain', code: 'conflict' },
    );
  }

  private record(value: Request, digest: string, result: Result): Result {
    this.receipts.set(value.seq, {
      requestId: value.id,
      digest,
      promise: Promise.resolve(result),
      result,
      waiting: false,
    });
    this.trim();
    return result;
  }

  private finish(value: Request, outcome: Outcome): Result {
    return this.codec.result(
      value,
      this.closed ? { outcome: 'uncertain', code: 'delivery_unknown' } : outcome,
    );
  }

  private wait(
    value: Request,
    receipt: Receipt<Result>,
    waiting: Waiting<Outcome>,
    settled: ((result: Result) => void) | undefined,
  ): Result {
    const { queued } = this.codec;
    if (queued === undefined) throw new Error('This request cannot wait');
    const provisional = this.finish(value, queued);
    receipt.waiting = true;
    void waiting.final
      .then(
        (outcome) => this.finish(value, outcome),
        () => this.codec.result(value, { outcome: 'uncertain', code: 'delivery_unknown' }),
      )
      .then((final) => {
        receipt.waiting = false;
        receipt.result = final;
        receipt.promise = Promise.resolve(final);
        this.trim();
        settled?.(final);
      });
    return provisional;
  }

  private trim(): void {
    // Keep a running or waiting record pinned even if many later requests are refused.
    // The high-water mark prevents an evicted old sequence from executing again.
    for (const [sequence, receipt] of this.receipts) {
      if (this.receipts.size <= RECENT_RECEIPTS) break;
      if (sequence !== this.active && !receipt.waiting) this.receipts.delete(sequence);
    }
  }
}

function digestOf(value: object): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isWaiting<Outcome extends { readonly outcome: string }>(
  outcome: Outcome | Waiting<Outcome>,
): outcome is Waiting<Outcome> {
  return outcome.outcome === 'queued';
}

/** The members keep this order: not one byte of the older family's frames changes. */
function response<Type extends string, Outcome>(
  type: Type,
  request: { readonly sessionId: string; readonly seq: number; readonly id: string },
  outcome: Outcome,
) {
  return {
    ...outcome,
    type,
    id: randomUUID() as string,
    timestamp: new Date().toISOString(),
    sessionId: request.sessionId,
    seq: request.seq,
    requestId: request.id,
  };
}

export class SubmissionSequence extends RequestSequence<
  ChatSubmitRequest,
  ChatSubmitOutcome,
  ChatSubmitResult
> {
  constructor() {
    super({
      capture(request) {
        const decoded = decodeStructuredChatFrame(encodeStructuredChatFrame(request));
        if (decoded?.type !== 'chat_submit_request')
          throw new Error('Invalid structured chat request');
        const { type, id, timestamp, sessionId, seq, binding, content } = decoded;
        return Object.freeze({
          type,
          id,
          timestamp,
          sessionId,
          seq,
          binding: Object.freeze({
            harness: binding.harness,
            harnessSessionId: binding.harnessSessionId,
          }),
          content,
        });
      },
      result(request, outcome) {
        const message: ChatSubmitResult = Object.freeze(
          response('chat_submit_result', request, outcome),
        );
        if (
          decodeStructuredChatFrame(encodeStructuredChatFrame(message))?.type !==
          'chat_submit_result'
        )
          throw new Error('Invalid structured chat outcome');
        return message;
      },
    });
  }
}

/** A result for a composer request, also for one that never reached its sequence. */
export function composerResult(
  request: Pick<ComposerSubmitRequest, 'id' | 'sessionId' | 'seq'>,
  outcome: ComposerSubmitOutcome,
): ComposerSubmitResult {
  const message: ComposerSubmitResult = Object.freeze(
    response('composer_submit_result', request, outcome),
  );
  encodeComposerFrame(message);
  return message;
}

export class ComposerSequence extends RequestSequence<
  ComposerSubmitRequest,
  ComposerSubmitOutcome,
  ComposerSubmitResult
> {
  constructor() {
    super({
      capture(request) {
        const decoded = decodeComposerFrame(encodeComposerFrame(request));
        if (decoded?.type !== 'composer_submit_request')
          throw new Error('Invalid composer request');
        const {
          type,
          id,
          timestamp,
          sessionId,
          seq,
          binding,
          content,
          attachments,
          modelSelection,
        } = decoded;
        return Object.freeze({
          type,
          id,
          timestamp,
          sessionId,
          seq,
          binding: Object.freeze({
            harness: binding.harness,
            harnessSessionId: binding.harnessSessionId,
          }),
          content,
          ...(attachments !== undefined && { attachments: Object.freeze([...attachments]) }),
          ...(modelSelection !== undefined && {
            modelSelection: Object.freeze({
              model: modelSelection.model,
              ...(modelSelection.effort !== undefined && { effort: modelSelection.effort }),
            }),
          }),
        });
      },
      result: composerResult,
      queued: { outcome: 'accepted', delivery: 'queued' },
      refusesKnownId: true,
    });
  }
}

export function composerClearResult(
  request: Pick<ComposerClearRequest, 'id' | 'sessionId' | 'seq'>,
  outcome: ComposerClearOutcome,
): ComposerClearResult {
  const message = Object.freeze(response('composer_clear_result', request, outcome));
  encodeComposerClearFrame(message);
  return message;
}

export class ComposerClearSequence extends RequestSequence<
  ComposerClearRequest,
  ComposerClearOutcome,
  ComposerClearResult
> {
  constructor() {
    super({
      capture(request) {
        const decoded = decodeComposerClearFrame(encodeComposerClearFrame(request));
        if (decoded?.type !== 'composer_clear_request')
          throw new Error('Invalid composer clear request');
        const { type, id, timestamp, sessionId, seq, binding } = decoded;
        return Object.freeze({
          type,
          id,
          timestamp,
          sessionId,
          seq,
          binding: Object.freeze({
            harness: binding.harness,
            harnessSessionId: binding.harnessSessionId,
          }),
        });
      },
      result(request, outcome) {
        if (outcome.outcome === 'uncertain')
          return composerClearResult(request, { outcome: 'uncertain' });
        if (outcome.outcome === 'refused') {
          const code =
            outcome.code === 'conflict' || outcome.code === 'sequence'
              ? 'unavailable'
              : outcome.code;
          return composerClearResult(request, { outcome: 'refused', code });
        }
        return composerClearResult(request, outcome);
      },
      refusesKnownId: true,
    });
  }
}
