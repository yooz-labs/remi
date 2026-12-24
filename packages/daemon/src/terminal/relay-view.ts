/** One charged snapshot through the hub per encrypted machine channel. */
import {
  type TerminalViewMessage,
  type TerminalViewRefusalCode,
  type TerminalViewRequest,
  createPing,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import { RELAY_TERMINAL_RECEIPT_MS } from './send-slot.ts';

export type TerminalViewResponse = Exclude<TerminalViewMessage, TerminalViewRequest>;

export function relayTerminalRefusal(request: TerminalViewRequest, code: TerminalViewRefusalCode) {
  return {
    type: 'session_terminal_refused',
    id: generateId(),
    timestamp: now(),
    sessionId: request.sessionId,
    requestId: request.id,
    operation: request.type,
    code,
  } as const;
}

interface Read {
  readonly request: Extract<TerminalViewRequest, { type: 'session_terminal_read' }>;
  readonly socket: WebSocket;
  readonly deadline: number;
  snapshot?: {
    readonly id: string;
    readonly current: () => boolean;
    readonly confirm: () => void;
    original: string | undefined;
    nativeReceived: boolean;
    emitted: boolean;
    challenge?: string;
    challengeEmitted?: boolean;
  };
}

export class RelayTerminalView {
  private read: Read | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private uncertainPrefix = false;

  constructor(
    private readonly idle: () => boolean,
    private readonly send: (original: string, childCurrent: () => boolean) => Promise<void>,
    private readonly refuse: (request: TerminalViewRequest, code: TerminalViewRefusalCode) => void,
  ) {}

  get busy(): boolean {
    return this.read !== undefined;
  }

  get unavailable(): boolean {
    return this.uncertainPrefix;
  }

  begin(request: Read['request'], socket: WebSocket): void {
    this.read = { request, socket, deadline: performance.now() + RELAY_TERMINAL_RECEIPT_MS };
    this.timer = setInterval(() => this.advance(), 20);
    this.timer.unref();
  }

  frame(
    socket: WebSocket,
    message: TerminalViewResponse,
    original: string,
    current: () => boolean,
    confirm: () => void,
  ): boolean {
    const read = this.read;
    const matches =
      read?.socket === socket &&
      message.requestId === read.request.id &&
      message.sessionId === read.request.sessionId;
    if (message.type !== 'session_terminal_snapshot') {
      if (matches && !read.snapshot) this.clear();
      return true;
    }
    if (matches && !read.snapshot && message.viewId === read.request.viewId) {
      read.snapshot = {
        id: message.id,
        original,
        current,
        confirm,
        nativeReceived: false,
        emitted: false,
      };
    }
    return false;
  }

  nativeReceipt(socket: WebSocket, id: string): void {
    const read = this.read;
    if (read?.socket === socket && read.snapshot?.id === id) read.snapshot.nativeReceived = true;
  }

  childCancelled(socket: WebSocket, id: string, expired: boolean): void {
    const read = this.read;
    if (read?.socket !== socket || read.snapshot?.id !== id) return;
    this.abandon();
    if (expired) this.refuse(read.request, 'expired');
  }

  pong(pingId: string): boolean {
    const read = this.read;
    const snapshot = read?.snapshot;
    if (!read || !snapshot || snapshot.challenge !== pingId) return false;
    if (!snapshot.challengeEmitted || performance.now() >= read.deadline) return true;
    this.clear();
    if (snapshot.current()) snapshot.confirm();
    return true;
  }

  forgetSession(sessionId: string): void {
    if (this.read?.request.sessionId === sessionId) this.abandon();
  }

  clear(): void {
    this.read = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private abandon(): void {
    const snapshot = this.read?.snapshot;
    // Disposal of an assigned counter is uncertain. Keep the terminal lane closed on this
    // channel so another model cannot send a second uncertain prefix into the same pipe.
    if (snapshot && snapshot.original === undefined) this.uncertainPrefix = true;
    this.clear();
  }

  private advance(): void {
    const read = this.read;
    if (!read) return;
    const snapshot = read.snapshot;
    if (read.socket.readyState !== WebSocket.OPEN) {
      this.abandon();
      return;
    }
    if (performance.now() >= read.deadline) {
      this.abandon();
      this.refuse(read.request, 'expired');
      return;
    }
    if (!snapshot?.nativeReceived || snapshot.challenge || !this.idle()) return;
    if (!snapshot.current()) {
      this.abandon();
      return;
    }
    if (snapshot.emitted) {
      const challenge = createPing();
      snapshot.challenge = challenge.id;
      void this.send(serialize(challenge), snapshot.current)
        .then(() => {
          snapshot.challengeEmitted = true;
        })
        .catch(() => {
          if (this.read === read) this.abandon();
        });
      return;
    }
    const original = snapshot.original;
    if (original === undefined) return;
    snapshot.original = undefined;
    // Check priority before assigning a counter. An assigned counter must go out in order.
    void this.send(original, snapshot.current)
      .then(() => {
        snapshot.emitted = true;
      })
      .catch(() => {
        if (this.read === read) this.abandon();
      });
  }
}
