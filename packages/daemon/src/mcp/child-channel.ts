/**
 * The hub's side of the authenticated hub-to-session transport (M1).
 *
 * The transport is the Node IPC channel the hub creates when it spawns a session daemon
 * (`stdio[3]`). Only that daemon inherits it: Bun's spawn closes it for anything the daemon
 * starts, the harness included (the integration test checks the harness's descriptors and
 * environment). It is bound in three steps and never reconnects:
 * 1. at spawn, to the child's pid and a per-launch nonce: the daemon says it is listening
 *    (`listening`, from the spawned pid), and only then does the hub send the nonce and the
 *    launch descriptor (`launch`), so the descriptor is never sent before anyone reads it;
 * 2. when the daemon has registered its session, it answers with that nonce, its pid, its
 *    session id and its runtime incarnation (`bound`), which the hub checks against the pid it
 *    spawned and the live-sessions entry;
 * 3. the hub acknowledges (`ack`); from then requests carry per-channel ids.
 * A worker daemon that finds its actual launch sources differ from what the hub checked answers
 * the launch with `refused` and its reason instead of binding, and does not start its harness.
 * A request on an unbound, replaced or closed channel is refused, and channel loss resolves
 * every pending request as `lost` (the caller decides `uncertain`; nothing is replayed).
 *
 * Only inbox send/read/wait (and cancelling a wait)/close, the hub's authority check of a
 * parent's runtime, and the owner's takeover/hand-back cross it as requests. M2 adds three
 * one-way frames that carry no authority: the worker's parent id on the acknowledgment, a
 * worker's `attention` (a completed turn or a new permission card), and the hub's `notify` that
 * forwards it to the worker's current parent.
 */

import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export type DelegationRole = 'parent' | 'child';

export interface LaunchFrame {
  readonly t: 'launch';
  readonly v: 1;
  readonly nonce: string;
  readonly role: DelegationRole;
  /** Harness arguments the host adds after the caller's arguments were validated. */
  readonly hostArgs: readonly string[];
  /** A delegated Codex parent's dedicated home (its own app-server and config). */
  readonly codexHome?: string | undefined;
  /** A worker's policy digest (`policyDigest`), which its daemon checks before its harness starts. */
  readonly expect?: string | undefined;
}

export type ChannelOp =
  | 'send'
  | 'read'
  | 'wait'
  | 'cancel'
  | 'close'
  | 'check'
  | 'takeover'
  | 'handback';

export interface ChannelBinding {
  readonly sessionId: string;
  readonly incarnation: string;
  readonly pid: number;
}

export type ChannelReply =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly lost: true;
    };

export interface ChildChannelEvents {
  /** The daemon's runtime changed (a new harness session or thread): its old authority ends. */
  onIncarnation?: (incarnation: string) => void;
  /** The channel is gone (exit, disconnect, protocol error). Called once. */
  onClosed?: (reason: string) => void;
  /**
   * M2: a bound worker says it needs its parent's look (a completed turn or a new permission
   * card). Shape-checked here; whom to tell is the hub's decision.
   */
  onAttention?: (reason: 'completed' | 'permission', eventId: string) => void;
}

/** M2: what the hub tells a bound daemon at its acknowledgment. */
export interface ChannelAckExtras {
  /** A worker's delegating parent, by Remi session id. */
  readonly parentSessionId?: string | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export class ChildChannel {
  readonly nonce = randomBytes(18).toString('base64url');
  private nextId = 1;
  private readonly pending = new Map<number, (reply: ChannelReply) => void>();
  private state: 'spawned' | 'launching' | 'bound' | 'closed' = 'spawned';
  private readonly launch: LaunchFrame;
  private binding: ChannelBinding | null = null;
  private refusal: string | null = null;
  private resolveBound!: (binding: ChannelBinding | null) => void;
  /** Resolves with the binding, or null when the channel closed before binding. */
  readonly bound: Promise<ChannelBinding | null> = new Promise((resolve) => {
    this.resolveBound = resolve;
  });
  private readonly onMessage = (message: unknown): void => this.receive(message);
  private readonly onGone = (): void => this.close('the session daemon is gone');

  constructor(
    private readonly child: ChildProcess,
    private readonly expectedPid: number,
    launch: Omit<LaunchFrame, 't' | 'v' | 'nonce'>,
    readonly events: ChildChannelEvents = {},
    /** Checks a bound frame's session against the live-sessions registry. */
    private readonly confirmSession: (sessionId: string, pid: number) => boolean = () => true,
    /** M2: sent with the acknowledgment, so the bound daemon learns it over this channel only. */
    private readonly ackExtras: ChannelAckExtras = {},
  ) {
    child.on('message', this.onMessage);
    child.once('disconnect', this.onGone);
    child.once('exit', this.onGone);
    this.launch = { t: 'launch', v: 1, nonce: this.nonce, ...launch };
  }

  get isBound(): boolean {
    return this.state === 'bound';
  }

  get current(): ChannelBinding | null {
    return this.state === 'bound' ? this.binding : null;
  }

  /** Why the daemon refused its launch (its own check of its sources), or null. */
  get launchRefusal(): string | null {
    return this.refusal;
  }

  private post(frame: Record<string, unknown>): boolean {
    try {
      if (!this.child.connected || typeof this.child.send !== 'function') return false;
      return this.child.send(frame) !== false;
    } catch {
      return false;
    }
  }

  private receive(message: unknown): void {
    if (this.state === 'closed' || !isObject(message)) return;
    if (this.state === 'spawned') {
      if (
        message['t'] === 'listening' &&
        message['pid'] === this.expectedPid &&
        this.child.pid === this.expectedPid
      ) {
        this.state = 'launching';
        if (!this.post(this.launch as unknown as Record<string, unknown>)) {
          this.close('the launch frame could not be sent');
        }
        return;
      }
      this.close('the session daemon did not start as launched');
      return;
    }
    if (this.state === 'launching') {
      if (
        message['t'] === 'refused' &&
        message['nonce'] === this.nonce &&
        typeof message['reason'] === 'string'
      ) {
        this.refusal = message['reason'].slice(0, 500);
        this.close('the session daemon refused its launch');
        return;
      }
      if (
        message['t'] === 'bound' &&
        message['nonce'] === this.nonce &&
        message['pid'] === this.expectedPid &&
        this.child.pid === this.expectedPid &&
        typeof message['sessionId'] === 'string' &&
        typeof message['incarnation'] === 'string' &&
        this.confirmSession(message['sessionId'], this.expectedPid)
      ) {
        this.binding = {
          sessionId: message['sessionId'],
          incarnation: message['incarnation'],
          pid: this.expectedPid,
        };
        this.state = 'bound';
        this.post({
          t: 'ack',
          nonce: this.nonce,
          ...(this.ackExtras.parentSessionId !== undefined && {
            parentSessionId: this.ackExtras.parentSessionId,
          }),
        });
        this.resolveBound(this.binding);
        return;
      }
      this.close('the session daemon did not bind as launched');
      return;
    }
    if (message['t'] === 'res' && typeof message['id'] === 'number') {
      const settle = this.pending.get(message['id']);
      if (!settle) return;
      this.pending.delete(message['id']);
      settle({ ok: true, value: isObject(message['value']) ? message['value'] : {} });
      return;
    }
    if (message['t'] === 'attention') {
      const { reason, eventId } = message;
      if (
        (reason === 'completed' || reason === 'permission') &&
        typeof eventId === 'string' &&
        eventId.length > 0 &&
        eventId.length <= 128
      ) {
        this.events.onAttention?.(reason, eventId);
      }
      return;
    }
    if (message['t'] === 'incarnation' && typeof message['incarnation'] === 'string') {
      if (this.binding && message['incarnation'] !== this.binding.incarnation) {
        this.events.onIncarnation?.(message['incarnation']);
      }
      return;
    }
  }

  /**
   * M2: a one-way notice to the bound daemon, naming this launch; false when it could not be
   * sent (not bound, closed, or the IPC refused it). Nothing waits for a reply.
   */
  notify(payload: Record<string, unknown>): boolean {
    if (this.state !== 'bound') return false;
    return this.post({ ...payload, t: 'notify', nonce: this.nonce });
  }

  /** Send one request; resolves `lost` if the channel ends or the deadline passes first. */
  request(
    op: ChannelOp,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<ChannelReply> {
    if (this.state !== 'bound') return Promise.resolve({ ok: false, lost: true });
    const id = this.nextId++;
    return new Promise<ChannelReply>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, lost: true });
      }, timeoutMs);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      if (!this.post({ t: 'req', id, op, ...payload, nonce: this.nonce })) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, lost: true });
      }
    });
  }

  close(reason: string): void {
    if (this.state === 'closed') return;
    const wasLaunching = this.state === 'launching' || this.state === 'spawned';
    this.state = 'closed';
    this.child.off('message', this.onMessage);
    for (const settle of this.pending.values()) settle({ ok: false, lost: true });
    this.pending.clear();
    if (wasLaunching) this.resolveBound(null);
    try {
      if (this.child.connected) this.child.disconnect();
    } catch {
      // Already gone.
    }
    this.events.onClosed?.(reason);
  }
}
