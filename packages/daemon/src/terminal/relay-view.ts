/** Bounded terminal work on one encrypted machine channel. */
import {
  type TerminalReadRequest,
  type TerminalViewMessage,
  type TerminalViewRefusalCode,
  type TerminalViewRequest,
  createPing,
  generateId,
  isTerminalPicture,
  isTerminalRead,
  now,
  serialize,
  terminalReadMatches,
} from '@remi/shared';
import type { TerminalCorrelation } from './ingress.ts';

export type TerminalViewResponse = Exclude<TerminalViewMessage, TerminalViewRequest>;

export function terminalRefusal(request: TerminalCorrelation, code: TerminalViewRefusalCode) {
  return {
    type: 'session_terminal_refused',
    id: generateId(),
    timestamp: now(),
    sessionId: request.sessionId,
    requestId: request.id,
    operation: request.operation,
    code,
  } as const;
}

const READ_DEADLINE_MS = 15000;
const CONTROL_LIMIT = 8;
const CONTROL_YIELD_THRESHOLD = 4;
/** How long a challenge may be out before a read that needs the lane has it asked again. */
const CHALLENGE_AGAIN_MS = 1500;
const CHALLENGES = 4;
interface Read {
  readonly request: TerminalReadRequest;
  readonly socket: WebSocket;
  readonly deadline: number;
  frame?: {
    readonly original: string;
    readonly snapshot: boolean;
    readonly current: () => boolean;
  };
}
interface Prefix {
  readonly sessionId: string;
  readonly viewId: string;
  readonly socket: WebSocket;
  /** Each challenge behind this snapshot, and whether it went out. The pong of any of them proves it. */
  readonly challenges: Map<string, boolean>;
  ping: { readonly id: string; readonly original: string };
  pingedAt: number;
  deadline: number | undefined;
  emitted: boolean;
  pingStarted: boolean;
  pingEmitted: boolean;
}
interface Control {
  readonly original: string;
  readonly admission?: { request: TerminalCorrelation; current: () => boolean };
  readonly deadline: number;
}
interface PendingControl {
  readonly request: TerminalCorrelation;
  readonly socket: WebSocket;
  readonly deadline: number;
}

export class RelayTerminalView {
  private read: Read | undefined;
  private prefix: Prefix | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly controls: Control[] = [];
  private readonly pending = new Map<string, PendingControl>();
  private sendingControl = false;
  private controlsSinceFrame = 0;
  private readonly lastReply = new WeakMap<WebSocket, number>();

  constructor(
    private readonly idle: () => boolean,
    // A synchronous undefined is retryable, and a synchronous throw refused admission.
    // A returned promise belongs to the ordered channel and is never replayed.
    private readonly send: (original: string, current?: () => boolean) => Promise<void> | undefined,
    private readonly log: (code: string) => void,
  ) {}

  get busy(): boolean {
    return !!this.read || !!this.prefix;
  }

  private frameWaiting(clock: number): boolean {
    const { prefix, read } = this;
    if (prefix) return prefix.emitted && !prefix.pingStarted;
    return Boolean(read?.frame && !this.resting(read.socket, clock));
  }

  private shouldYieldToFrame(clock: number): boolean {
    return this.controlsSinceFrame >= CONTROL_YIELD_THRESHOLD && this.frameWaiting(clock);
  }

  /** What would go out in an idle channel, for the lane that takes turns with this one. */
  get waiting(): 'control' | 'frame' | null {
    const clock = performance.now();
    if (this.shouldYieldToFrame(clock)) return 'frame';
    if (this.controls.length > 0) return 'control';
    return this.frameWaiting(clock) ? 'frame' : null;
  }

  private resting(socket: WebSocket, clock: number): boolean {
    return clock - (this.lastReply.get(socket) ?? Number.NEGATIVE_INFINITY) < 1000;
  }

  private tick(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.advance(performance.now()), 20);
    this.timer.unref();
  }

  begin(request: TerminalReadRequest, socket: WebSocket): void {
    this.read = { request, socket, deadline: performance.now() + READ_DEADLINE_MS };
    this.tick();
  }

  frame(
    socket: WebSocket,
    message: TerminalViewResponse,
    original: string,
    current: () => boolean,
  ): void {
    if (
      message.type === 'session_terminal_opened' ||
      message.type === 'session_terminal_closed' ||
      message.type === 'session_terminal_input_result' ||
      (message.type === 'session_terminal_refused' && !isTerminalRead(message.operation))
    ) {
      const pending = this.pending.get(message.requestId);
      if (pending?.socket !== socket || pending.request.sessionId !== message.sessionId) return;
      if (
        message.type === 'session_terminal_refused' &&
        message.operation !== pending.request.operation
      )
        return;
      if (
        message.type === 'session_terminal_opened' &&
        pending.request.operation !== 'session_terminal_open'
      )
        return;
      if (
        message.type === 'session_terminal_closed' &&
        pending.request.operation !== 'session_terminal_close'
      )
        return;
      if (
        message.type === 'session_terminal_input_result' &&
        pending.request.operation !== 'session_terminal_input'
      )
        return;
      this.pending.delete(message.requestId);
      this.control(
        original,
        message.type === 'session_terminal_opened' ||
          message.type === 'session_terminal_input_result'
          ? { request: pending.request, current }
          : undefined,
      );
      return;
    }
    const read = this.read;
    if (
      !read ||
      read.socket !== socket ||
      !terminalReadMatches(read.request, message) ||
      read.frame
    )
      return;
    if (message.type === 'session_terminal_refused') {
      this.read = undefined;
      this.control(original);
    } else {
      read.frame = { original, snapshot: isTerminalPicture(message.type), current };
    }
  }

  refuse(request: TerminalCorrelation, code: TerminalViewRefusalCode): void {
    this.control(serialize(terminalRefusal(request, code)));
  }

  private control(original: string, admission?: Control['admission']): void {
    // Capacity is also reserved for replies still owed by the child. Use the last
    // position for an arrival-time refusal, and keep the replies already queued.
    if (this.controls.length + this.pending.size + Number(!!this.read) >= CONTROL_LIMIT) {
      this.log('busy');
      return;
    }
    this.controls.push({
      original,
      deadline: performance.now() + READ_DEADLINE_MS,
      ...(admission && { admission }),
    });
    this.tick();
  }

  get controlFull(): boolean {
    return this.controls.length + this.pending.size + Number(!!this.read) >= CONTROL_LIMIT - 1;
  }

  trackControl(request: TerminalCorrelation, socket: WebSocket): void {
    this.pending.set(request.id, {
      request,
      socket,
      deadline: performance.now() + READ_DEADLINE_MS,
    });
    this.tick();
  }

  hasRequest(id: string): boolean {
    return this.pending.has(id) || this.read?.request.id === id;
  }

  pong(pingId: string): boolean {
    const prefix = this.prefix;
    const emitted = prefix?.challenges.get(pingId);
    if (!prefix || emitted === undefined) return false;
    if (emitted) {
      this.lastReply.set(prefix.socket, performance.now());
      this.prefix = undefined;
    }
    return true;
  }

  /**
   * A read found the lane taken. A pong that got lost would hold it for as long as the channel lives,
   * also where chat shares the channel, so the device is asked once more. The proof stays the same: a
   * challenge that went out after the snapshot, on an ordered channel, answered by its own pong.
   * Nothing is sent while nobody reads, and a stopped device is not asked at all.
   */
  challengeAgain(clock = performance.now()): void {
    const prefix = this.prefix;
    if (!prefix?.pingEmitted || clock - prefix.pingedAt < CHALLENGE_AGAIN_MS) return;
    const ping = createPing();
    prefix.ping = { id: ping.id, original: serialize(ping) };
    prefix.challenges.set(ping.id, false);
    const [oldest] = prefix.challenges.keys();
    if (prefix.challenges.size > CHALLENGES && oldest) prefix.challenges.delete(oldest);
    prefix.pingStarted = false;
    prefix.pingEmitted = false;
    this.tick();
  }

  forgetSession(sessionId: string, code: 'binding_changed' | 'unavailable' = 'unavailable'): void {
    if (this.read?.request.sessionId === sessionId) this.endRead(code);
    if (this.prefix?.sessionId === sessionId) this.prefix.deadline = undefined;
    for (const pending of this.pending.values()) {
      if (pending.request.sessionId !== sessionId) continue;
      this.pending.delete(pending.request.id);
      this.refuse(pending.request, code);
    }
  }

  closeView(request: Extract<TerminalViewRequest, { type: 'session_terminal_close' }>): void {
    if (
      this.read?.request.sessionId === request.sessionId &&
      this.read.request.viewId === request.viewId
    )
      this.endRead('unavailable');
    if (this.prefix?.sessionId === request.sessionId && this.prefix.viewId === request.viewId)
      this.prefix.deadline = undefined;
  }

  clear(): void {
    this.read = undefined;
    this.prefix = undefined;
    this.controlsSinceFrame = 0;
    if (this.controls.length || this.pending.size) this.log('unavailable');
    this.pending.clear();
    this.controls.length = 0;
    this.stopTick();
  }

  private stopTick(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private endRead(code: TerminalViewRefusalCode): void {
    const read = this.read;
    if (!read) return;
    this.read = undefined;
    this.refuse(
      { id: read.request.id, sessionId: read.request.sessionId, operation: read.request.type },
      code,
    );
  }

  private advanceControl(): void {
    const control = this.controls[0];
    if (!control || this.sendingControl) return;
    const finish = (code?: string) => {
      if (code) this.log(code);
      if (this.controls[0] === control) this.controls.shift();
      this.sendingControl = false;
    };
    if (performance.now() >= control.deadline) {
      finish('expired');
      return;
    }
    try {
      const admission = control.admission;
      const original =
        admission && !admission.current()
          ? serialize(terminalRefusal(admission.request, 'unavailable'))
          : control.original;
      const sent = this.send(original);
      if (!sent) return;
      this.sendingControl = true;
      this.controlsSinceFrame += 1;
      void sent.then(
        () => {
          finish();
          this.advance(performance.now());
        },
        () => {
          finish('unavailable');
          this.advance(performance.now());
        },
      );
    } catch {
      finish('unavailable');
    }
  }

  private advance(clock: number): void {
    const yieldToFrame = this.shouldYieldToFrame(clock);
    if (!yieldToFrame) this.advanceControl();
    const read = this.read;
    for (const pending of this.pending.values()) {
      const closed = pending.socket.readyState !== WebSocket.OPEN;
      if (!closed && clock < pending.deadline) continue;
      this.pending.delete(pending.request.id);
      this.refuse(pending.request, closed ? 'unavailable' : 'expired');
    }
    if (read && clock >= read.deadline) this.endRead('expired');
    // The hub also checks frame.current() inside the grant lock at counter assignment.
    else if (read && (read.socket.readyState !== WebSocket.OPEN || read.frame?.current() === false))
      this.endRead('unavailable');

    const prefix = this.prefix;
    if (prefix?.deadline !== undefined && clock >= prefix.deadline) {
      // The snapshot already supplied the result. Expiry ends its active wait,
      // while the pipe still owes matching proof before it can carry another.
      prefix.deadline = undefined;
      this.log('expired');
    }
    const activeYield = yieldToFrame && Boolean(this.prefix || this.read);
    if (yieldToFrame && !activeYield && this.controls.length > 0) {
      this.advanceControl();
    }
    if (!this.idle() || this.sendingControl || (this.controls.length && !activeYield)) return;
    if (prefix) {
      if (!prefix.emitted || prefix.pingStarted) {
        // Only a matching pong or actual channel closure can release an assigned prefix.
        if (
          prefix.pingEmitted &&
          prefix.deadline === undefined &&
          !this.pending.size &&
          !this.controls.length
        )
          this.stopTick();
        return;
      }
      try {
        const { id, original } = prefix.ping;
        const sent = this.send(original);
        if (!sent) return;
        prefix.pingStarted = true;
        this.controlsSinceFrame = 0;
        void sent.then(
          () => {
            prefix.challenges.set(id, true);
            prefix.pingedAt = performance.now();
            prefix.pingEmitted = true;
          },
          () => this.log('unavailable'),
        );
      } catch {
        this.log('unavailable');
        // No counter was assigned. A later tick retries unless the hub retires the channel.
      }
      return;
    }
    if (!this.read) {
      if (!this.pending.size && !this.controls.length) this.stopTick();
      return;
    }
    const frame = read?.frame;
    if (!read || !frame || this.resting(read.socket, clock)) return;
    try {
      const sent = this.send(frame.original, frame.current);
      if (!sent) return;
      this.read = undefined; // The assigned response owns the request's outcome.
      this.controlsSinceFrame = 0;
      if (!frame.snapshot) {
        void sent.then(
          () => {
            this.lastReply.set(read.socket, performance.now());
          },
          () => this.log('unavailable'),
        );
        return;
      }
      const ping = createPing();
      const assigned: Prefix = {
        sessionId: read.request.sessionId,
        viewId: read.request.viewId,
        socket: read.socket,
        challenges: new Map([[ping.id, false]]),
        ping: { id: ping.id, original: serialize(ping) },
        pingedAt: 0,
        deadline: read.deadline,
        emitted: false,
        pingStarted: false,
        pingEmitted: false,
      };
      this.prefix = assigned;
      void sent.then(
        () => {
          assigned.emitted = true;
        },
        () => this.log('unavailable'),
      );
    } catch {
      this.endRead('unavailable');
    }
  }
}
