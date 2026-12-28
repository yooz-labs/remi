/**
 * Decides whether and when one session's message goes to its harness (ADR 0032).
 *
 * It knows no harness and no sender. The driver says how a message is written and what holds it back,
 * and the caller's `InputAdmission` says who may send. One send runs at a time.
 *
 * Text that is typed on an older path (`user_input`, `/compact`, a delegated worker's inbox) does not
 * come through here and is never delayed by it. The terminal's own write queue keeps it out of a
 * composer send, and the driver counts its Enter as a turn that has begun.
 */

import type { ComposerClearOutcome, ComposerModelSelection } from '@remi/shared';
import { log } from '../cli/logger.ts';
import type {
  HarnessInputDriver,
  HarnessSession,
  InputAdmission,
  InputAttachments,
  InputOutcome,
  InputRefusal,
} from '../harness/types.ts';
import { type QueuedSend, TurnQueue } from './turn-queue.ts';

/** Finished sends whose request id is still known. */
const SETTLED_IDS = 64;

export interface ComposerSend {
  /** The sender's request id. */
  readonly id: string;
  readonly text: string;
  /** The driver's context that the sender was admitted against. */
  readonly context: object;
  /**
   * The harness's id of the conversation that the sender was admitted for. It reaches the driver as
   * it is, and a driver that addresses a conversation by id refuses one that is absent or not its own.
   */
  readonly conversationId?: string;
  readonly admission: InputAdmission;
  /** Staged images, reserved for this send. The caller releases them after a refusal. */
  readonly attachments?: InputAttachments;
  readonly modelSelection?: ComposerModelSelection;
  /** Refuse an id that is waiting or among the last finished ones, as a replay. */
  readonly refuseKnownId?: boolean;
}

export interface SessionComposerOptions {
  /** Let a text send during a turn wait for its end (ADR 0053). */
  readonly queueWhenBusy?: boolean;
  /** Test seam for exercising cancellation and recovery with staged attachments. */
  readonly queueAttachments?: boolean;
  /** The session is a delegated worker whose inbox owns the order, so nothing queues here. */
  readonly hasInbox?: () => boolean;
  /** Test seam: how long a message may wait. */
  readonly queueLifetimeMs?: number;
}

export class SessionComposer {
  /** The last send, while it runs. */
  private running: Promise<void> | null = null;
  private readonly queue: TurnQueue<ComposerSend>;
  /** How many sends hold each id now. Only a caller with `refuseKnownId` never shares one. */
  private readonly openIds = new Map<string, number>();
  private readonly settledIds: string[] = [];
  private readonly clearIds: string[] = [];

  constructor(
    private readonly driver: HarnessInputDriver | undefined,
    private readonly options: SessionComposerOptions = {},
  ) {
    this.queue = new TurnQueue({
      lost: (send) => this.contextRefusal(send),
      idle: () =>
        this.running === null &&
        this.driver?.turn?.() === 'idle' &&
        this.driver.readiness() === 'ready',
      release: (send, cancelled) => this.exclusive(() => this.write(send, true, cancelled)),
      ...(options.queueLifetimeMs !== undefined && { lifetimeMs: options.queueLifetimeMs }),
    });
  }

  /** The driver's present context, null while the session takes no message. */
  context(): object | null {
    return this.driver?.context() ?? null;
  }

  get modelSelectionMode() {
    return this.driver?.modelSelectionMode;
  }

  get canClear(): boolean {
    return this.driver?.clear !== undefined;
  }

  async clear(
    id: string,
    context: object,
    admission: InputAdmission,
  ): Promise<ComposerClearOutcome> {
    const driver = this.driver;
    if (!driver?.clear) return { outcome: 'refused', code: 'unsupported' };
    if (this.clearIds.includes(id)) return { outcome: 'refused', code: 'unavailable' };
    if (this.running !== null || this.queue.size > 0) {
      const reason = this.running !== null ? 'sendRunning' : 'sendQueued';
      log(`[composer] clear refused (busy): ${reason}`);
      return { outcome: 'refused', code: 'busy' };
    }
    this.clearIds.push(id);
    if (this.clearIds.length > SETTLED_IDS) this.clearIds.shift();
    return this.exclusive(driver.clear.bind(driver, context, admission));
  }

  async send(request: ComposerSend): Promise<InputOutcome | QueuedSend> {
    // Captured before any wait, so a later change of the caller's object changes nothing.
    const send = {
      ...request,
      ...(request.modelSelection && { modelSelection: { ...request.modelSelection } }),
    };
    if (
      send.refuseKnownId === true &&
      (this.openIds.has(send.id) || this.settledIds.includes(send.id))
    ) {
      return refused('conflict');
    }
    this.openIds.set(send.id, (this.openIds.get(send.id) ?? 0) + 1);
    let result: InputOutcome | QueuedSend = refused('unavailable');
    try {
      result = await this.dispatch(send);
    } finally {
      if (result.outcome === 'queued') void result.final.then(() => this.settled(send.id));
      else this.settled(send.id);
    }
    return result;
  }

  private async dispatch(send: ComposerSend): Promise<InputOutcome | QueuedSend> {
    const { driver } = this;
    if (driver === undefined) return refused('unavailable');
    if (send.attachments !== undefined && !driver.takesImages) return refused('unsupported');
    const selected = send.modelSelection !== undefined;
    const unqueuedAttachments =
      send.attachments !== undefined && this.options.queueAttachments !== true;
    if (selected && (!driver.modelSelectionMode || send.attachments)) return refused('unsupported');
    if (selected && (this.running !== null || this.queue.size > 0 || driver.turn?.() !== 'idle'))
      return refused('busy');
    // A steering driver takes no second send while one is on its way, and its clients know that answer.
    if (driver.steers && this.running !== null) return refused('busy');
    return this.exclusive(async () => {
      const lost = this.contextRefusal(send);
      if (lost !== null) return refused(lost);
      if (unqueuedAttachments && this.queue.size > 0) return refused('busy');
      const readiness = driver.readiness();
      if (readiness !== 'ready' && readiness !== 'busy') return refused(readiness);
      const busy = driver.turn?.() === 'running' || readiness === 'busy';
      const hasInbox = this.options.hasInbox?.() === true;
      if (busy && hasInbox && !driver.steers) return refused('busy');
      if (
        !selected &&
        !unqueuedAttachments &&
        this.options.queueWhenBusy === true &&
        !driver.steers &&
        !hasInbox &&
        (this.queue.size > 0 || busy)
      ) {
        return this.queue.add(send, Buffer.byteLength(send.text)) ?? refused('queue_full');
      }
      return readiness === 'busy' ? refused('busy') : this.write(send, selected, () => false);
    });
  }

  private contextRefusal(send: ComposerSend): InputRefusal | null {
    const context = this.context();
    if (context === null) return 'unavailable';
    return context === send.context ? null : 'binding_changed';
  }

  private async write(
    send: ComposerSend,
    idleOnly: boolean,
    cancelled: () => boolean,
  ): Promise<InputOutcome> {
    const { driver } = this;
    if (driver === undefined) return refused('unavailable');
    let committed = false;
    const admission: InputAdmission = {
      current: () => !cancelled() && send.admission.current(),
      commit: (effect) => {
        // Asked first, because an authority that denies the write never runs the callback below.
        if (cancelled()) return false;
        let ran = false;
        // Asked again at the write itself, after whatever the sender's authority had to wait for.
        const kept = send.admission.commit(() => {
          if (cancelled()) return;
          ran = true;
          committed = true;
          effect();
        });
        return kept && ran;
      },
    };
    try {
      return await driver.submit(
        {
          id: send.id,
          text: send.text,
          ...(send.conversationId !== undefined && { conversationId: send.conversationId }),
          ...(idleOnly && { idleOnly }),
          ...(send.modelSelection && { modelSelection: send.modelSelection }),
          ...(send.attachments !== undefined && { attachments: send.attachments }),
        },
        admission,
      );
    } catch {
      return committed
        ? { outcome: 'uncertain', code: 'delivery_unknown' }
        : refused('unavailable');
    }
  }

  /** Run `effect` after the send before it. Without one it starts at once, in the same step. */
  private async exclusive<T>(effect: () => Promise<T>): Promise<T> {
    while (this.running !== null) await this.running;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.running = promise;
    try {
      return await effect();
    } finally {
      this.running = null;
      resolve();
    }
  }

  private settled(id: string): void {
    const others = (this.openIds.get(id) ?? 1) - 1;
    if (others > 0) this.openIds.set(id, others);
    else this.openIds.delete(id);
    this.settledIds.push(id);
    if (this.settledIds.length > SETTLED_IDS) this.settledIds.shift();
  }
}

const composers = new WeakMap<
  HarnessInputDriver,
  { composer: SessionComposer; hasInbox: boolean }
>();

/** The one composer of a launched session. Interactive PTY drivers can queue text. */
export function composerOf(session: Pick<HarnessSession, 'input' | 'hasInbox'>): SessionComposer {
  const { input } = session;
  if (input === undefined) return new SessionComposer(undefined);
  const hasInbox = session.hasInbox === true;
  const cached = composers.get(input);
  if (cached !== undefined) {
    if (cached.hasInbox !== hasInbox) throw new Error('Conflicting hasInbox for composer driver');
    return cached.composer;
  }
  const composer = new SessionComposer(input, { queueWhenBusy: true, hasInbox: () => hasInbox });
  composers.set(input, { composer, hasInbox });
  return composer;
}

const refused = (code: InputRefusal): InputOutcome => ({ outcome: 'refused', code });
