/**
 * The chat media of one encrypted machine channel (ADR 0054). Every other message goes first: a
 * frame gets its counter only while the channel is idle. One transfer at a time, and at most one
 * chunk waits here, because the device asks for each.
 */
import {
  type ChatMediaCorrelation,
  type ChatMediaMessage,
  type ChatMediaRefusalCode,
  type ChatMediaRequest,
  chatMediaCorrelation,
  encodeChatMediaFrame,
  generateId,
  now,
} from '@remi/shared';

const REQUEST_LIMIT = 8;
const FRAME_LIMIT = 32;
const ANSWER_MS = 15_000;
/** As in the session: a transfer without progress is over. */
const IDLE_MS = 30_000;
const TICK_MS = 20;

interface Pending {
  readonly correlation: ChatMediaCorrelation;
  readonly socket: WebSocket;
  readonly deadline: number;
}
interface Frame {
  readonly original: string;
  /** For a frame of the session: whether it may still go to this device. */
  readonly current?: () => boolean;
  /** The request that this frame answers with an acceptance or a chunk. */
  readonly answers?: ChatMediaCorrelation;
  /** How much of the image it carries. */
  readonly bytes?: number;
}
interface Transfer {
  readonly beginId: string;
  readonly sessionId: string;
  id?: string;
  /** Bytes that the device has not been sent. */
  left: number;
  idleUntil: number;
}

export class RelayMediaLane {
  private readonly pending = new Map<string, Pending>();
  private readonly frames: Frame[] = [];
  private transfer: Transfer | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private sending = false;

  constructor(
    private readonly idle: () => boolean,
    // Undefined: nothing was sent, try again. A throw: it may not be sent. A promise: it will be.
    private readonly send: (original: string, current?: () => boolean) => Promise<void> | undefined,
    private readonly log: (code: string) => void,
  ) {}

  /** Something waits for an idle channel. */
  get waiting(): boolean {
    return this.frames.length > 0 && !this.sending;
  }

  /**
   * Forward a request to its session, or refuse it. `forward` gives the socket that took it. A
   * cancel is always forwarded, and has no answer.
   */
  request(request: ChatMediaRequest, forward: () => WebSocket | 'busy' | 'unavailable'): void {
    const correlation = chatMediaCorrelation({ kind: 'request', request });
    if (request.type === 'chat_media_fetch_cancel') {
      if (this.transfer?.beginId === request.beginId) this.endTransfer(null);
      forward();
      return;
    }
    this.expire();
    if (!this.admits(request)) {
      this.refuse(correlation, 'busy');
      return;
    }
    const socket = forward();
    if (typeof socket === 'string') {
      this.refuse(correlation, socket);
      return;
    }
    const clock = performance.now();
    this.pending.set(request.id, { correlation, socket, deadline: clock + ANSWER_MS });
    if (request.type === 'chat_media_fetch_begin')
      this.transfer = {
        beginId: request.id,
        sessionId: request.sessionId,
        left: 0,
        idleUntil: clock + IDLE_MS,
      };
    else if (request.type === 'chat_media_fetch_read' && request.transferId === this.transfer?.id)
      this.touch();
    this.tick();
  }

  private admits(request: ChatMediaRequest): boolean {
    if (this.pending.has(request.id) || this.pending.size >= REQUEST_LIMIT) return false;
    // A place for its answer.
    if (this.frames.length + this.pending.size >= FRAME_LIMIT) return false;
    if (request.type === 'chat_media_fetch_begin') return this.transfer === undefined;
    // One of its kind: one chunk is on its way, and one list.
    return !(
      [...this.pending.values()].some(
        ({ correlation }) => correlation.operation === request.type,
      ) || this.frames.some(({ answers }) => answers?.operation === request.type)
    );
  }

  /** A frame of a verified session. `current` is asked again when it gets its counter. */
  frame(
    socket: WebSocket,
    message: ChatMediaMessage,
    original: string,
    current: () => boolean,
  ): void {
    if (message.type === 'chat_media_items') {
      if (message.requestId !== null && message.final) this.pending.delete(message.requestId);
      this.push({ original, current });
      return;
    }
    if (!('requestId' in message)) return;
    const pending = this.pending.get(message.requestId);
    const operation = pending?.correlation.operation;
    if (
      !pending ||
      pending.socket !== socket ||
      pending.correlation.sessionId !== message.sessionId ||
      (message.type === 'chat_media_refused' && message.operation !== operation) ||
      (message.type === 'chat_media_fetch_accepted' && operation !== 'chat_media_fetch_begin') ||
      (message.type === 'chat_media_fetch_chunk' && operation !== 'chat_media_fetch_read')
    )
      return;
    this.pending.delete(message.requestId);
    if (message.type === 'chat_media_refused') {
      // `busy` leaves a transfer that was open as it is.
      const { transfer } = this;
      if (
        transfer?.beginId === message.requestId ||
        (operation === 'chat_media_fetch_read' &&
          message.code !== 'busy' &&
          transfer?.sessionId === message.sessionId)
      )
        this.transfer = undefined;
      this.push({ original });
      return;
    }
    const answers = pending.correlation;
    if (message.type === 'chat_media_fetch_accepted' && this.transfer) {
      this.transfer.id = message.transferId;
      this.transfer.left = message.byteLength;
    }
    this.touch();
    const bytes =
      message.type === 'chat_media_fetch_chunk' ? Math.floor((message.data.length * 3) / 4) : 0;
    this.push({ original, current, answers, bytes });
  }

  refuse(correlation: ChatMediaCorrelation, code: ChatMediaRefusalCode): void {
    this.push({
      original: encodeChatMediaFrame({
        type: 'chat_media_refused',
        id: generateId(),
        timestamp: now(),
        ...correlation,
        code,
      }),
    });
  }

  /** The device detached from this session, or its child or its conversation is another one. */
  forgetSession(sessionId: string): void {
    if (this.transfer?.sessionId === sessionId) this.endTransfer('unavailable');
    for (const [id, { correlation }] of this.pending)
      if (correlation.sessionId === sessionId) {
        this.pending.delete(id);
        this.refuse(correlation, 'unavailable');
      }
  }

  clear(): void {
    this.transfer = undefined;
    this.pending.clear();
    this.frames.length = 0;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private push(frame: Frame): void {
    if (this.frames.length >= FRAME_LIMIT) {
      // Announcements that the device did not ask for. The next history load has them all.
      this.log('Relay media dropped: busy');
      return;
    }
    this.frames.push(frame);
    this.tick();
    this.advance();
  }

  private touch(): void {
    if (this.transfer) this.transfer.idleUntil = performance.now() + IDLE_MS;
  }

  /** Whatever of the transfer was not sent is dropped, and its open request gets `code`. */
  private endTransfer(code: ChatMediaRefusalCode | null): void {
    this.transfer = undefined;
    const isFetch = ({ operation }: ChatMediaCorrelation) =>
      operation === 'chat_media_fetch_begin' || operation === 'chat_media_fetch_read';
    const open: ChatMediaCorrelation[] = [];
    for (const [id, { correlation }] of this.pending)
      if (isFetch(correlation)) {
        this.pending.delete(id);
        open.push(correlation);
      }
    const kept = this.frames.filter(({ answers }) => {
      if (answers) open.push(answers);
      return !answers;
    });
    this.frames.splice(0, this.frames.length, ...kept);
    if (code) for (const correlation of open) this.refuse(correlation, code);
  }

  private expire(): void {
    const clock = performance.now();
    if (this.transfer && clock >= this.transfer.idleUntil) this.endTransfer('expired');
    for (const [id, { correlation, socket, deadline }] of this.pending) {
      const closed = socket.readyState !== WebSocket.OPEN;
      if (!closed && clock < deadline) continue;
      this.pending.delete(id);
      if (correlation.operation !== 'chat_media_list_request') this.transfer = undefined;
      this.refuse(correlation, closed ? 'unavailable' : 'expired');
    }
  }

  private tick(): void {
    this.timer ??= setInterval(() => {
      this.expire();
      this.advance();
      if (this.transfer || this.pending.size > 0 || this.frames.length > 0) return;
      clearInterval(this.timer);
      this.timer = undefined;
    }, TICK_MS).unref();
  }

  private advance(): void {
    const [frame] = this.frames;
    if (!frame || this.sending || !this.idle()) return;
    let sent: Promise<void> | undefined;
    try {
      if (frame.current?.() === false) throw new Error('The session is not current');
      sent = this.send(frame.original, frame.current);
    } catch {
      this.log('Relay media dropped: unavailable');
      this.frames.shift();
      if (frame.answers) {
        this.transfer = undefined;
        this.refuse(frame.answers, 'unavailable');
      }
      return;
    }
    if (!sent) return;
    this.frames.shift();
    if (this.transfer && frame.bytes) {
      this.transfer.left -= frame.bytes;
      if (this.transfer.left <= 0) this.transfer = undefined;
    }
    this.touch();
    this.sending = true;
    const done = () => {
      this.sending = false;
      this.advance();
    };
    void sent.then(done, done);
  }
}
