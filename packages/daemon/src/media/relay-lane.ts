/**
 * The chat media of one encrypted machine channel (ADR 0054). Every other message goes first: a
 * frame gets its counter only while the channel is idle. One transfer at a time, and at most one
 * chunk waits here, because the device asks for each. Of the announcements, which it does not ask
 * for one by one, one frame is on its way until the device has answered a ping behind it.
 */
import {
  type ChatMediaCorrelation,
  type ChatMediaItems,
  type ChatMediaMessage,
  type ChatMediaRefusalCode,
  type ChatMediaRequest,
  chatMediaCorrelation,
  createPing,
  encodeChatMediaFrame,
  generateId,
  now,
  serialize,
} from '@remi/shared';

const REQUEST_LIMIT = 8;
const FRAME_LIMIT = 32;
/** What a list can bring: 64 items of at most 1.6 KiB, in frames of 32 KiB. */
const LIST_FRAMES = 4;
/**
 * How many refusals wait while the queue of the channel is full. Over that they are dropped with a
 * log line. A client that keeps to {@link REQUEST_LIMIT} open requests never gets there.
 */
const REFUSAL_LIMIT = 64;
const ANSWER_MS = 15_000;
/** As in the session: a transfer without progress is over. */
const IDLE_MS = 30_000;
const TICK_MS = 20;

/** The socket that took a request, or why none did. */
export type MediaForward = (
  sessionId: string,
  original: string,
) => WebSocket | 'busy' | 'unavailable';

interface Pending {
  readonly correlation: ChatMediaCorrelation;
  readonly socket: WebSocket;
  readonly deadline: number;
  /** The frames that it may still bring, which have their place here. */
  room: number;
}
interface Frame {
  readonly original: string;
  /** For a frame of the session: whether it may still go to this device. */
  readonly current?: () => boolean;
  /** The request that this frame answers, unless it is a refusal. */
  readonly answers?: ChatMediaCorrelation;
  /** How much of the image it carries. */
  readonly bytes?: number;
  /** An announcement, which waits for the device to have the one before it. */
  readonly paced?: boolean;
}
interface Transfer {
  readonly beginId: string;
  readonly sessionId: string;
  readonly socket: WebSocket;
  /** Null until it was accepted, and again once nothing more of it may be read. */
  id: string | null;
  /** Bytes that the device has not been sent. */
  left: number;
  idleUntil: number;
  /** A cancel that the session has not taken yet. */
  cancel?: string;
}
/** The ping behind an announcement. */
interface Proof {
  readonly id: string;
  sent: boolean;
  readonly deadline: number;
}

const isFetch = ({ operation }: ChatMediaCorrelation): boolean =>
  operation === 'chat_media_fetch_begin' || operation === 'chat_media_fetch_read';

export class RelayMediaLane {
  /** A begin or a read that waits here belongs to `transfer`, and so does such a frame. */
  private readonly pending = new Map<string, Pending>();
  private readonly frames: Frame[] = [];
  /** In their order. They wait only for a place in the ordinary queue. */
  private readonly refusals: string[] = [];
  private transfer: Transfer | undefined;
  private proof: Proof | undefined;
  /** Requests that were refused here. What still comes for them is dropped. */
  private readonly refused = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private sending = false;

  constructor(
    private readonly idle: () => boolean,
    // Undefined: nothing was sent, try again. A throw: it may not be sent, also because `current`
    // says so. A promise: it will be.
    private readonly send: (original: string, current?: () => boolean) => Promise<void> | undefined,
    private readonly log: (code: string) => void,
    private readonly forward: MediaForward,
    /** Whether a part of the session's last history load did not reach the device. */
    private readonly loadFailed: (sessionId: string) => boolean,
    /** Puts a small frame into the ordinary queue. False: it is full, try again. */
    private readonly sendSoon: (original: string) => boolean,
  ) {}

  /** Something waits for an idle channel, and for nothing else. */
  get waiting(): boolean {
    return !this.sending && (this.proof?.sent === false || this.next() !== undefined);
  }

  private next(): Frame | undefined {
    return this.frames.find(({ paced }) => !paced || !this.proof);
  }

  /** Forward a request to its session, or refuse it. A cancel has no answer. */
  request(request: ChatMediaRequest, original: string): void {
    const correlation = chatMediaCorrelation({ kind: 'request', request });
    this.expire();
    const { transfer } = this;
    if (request.type === 'chat_media_fetch_cancel') {
      if (transfer?.beginId !== request.beginId || transfer.sessionId !== request.sessionId) return;
      transfer.cancel = original;
      this.handCancel();
      return;
    }
    if (
      request.type === 'chat_media_fetch_read' &&
      (transfer?.id !== request.transferId || transfer.sessionId !== request.sessionId)
    ) {
      this.refuse(correlation, 'expired');
      return;
    }
    if (!this.admits(request)) {
      this.refuse(correlation, 'busy');
      return;
    }
    const socket = this.forward(request.sessionId, original);
    if (typeof socket === 'string') {
      this.refuse(correlation, socket);
      return;
    }
    const clock = performance.now();
    this.refused.delete(request.id);
    this.pending.set(request.id, {
      correlation,
      socket,
      deadline: clock + ANSWER_MS,
      room: request.type === 'chat_media_list_request' ? LIST_FRAMES : 1,
    });
    if (request.type === 'chat_media_fetch_begin')
      this.transfer = {
        beginId: request.id,
        sessionId: request.sessionId,
        socket,
        id: null,
        left: 0,
        idleUntil: clock + IDLE_MS,
      };
    else if (request.type === 'chat_media_fetch_read') {
      // Another process has the session now, and it has no transfer.
      if (socket !== transfer?.socket) this.endTransfer('unavailable');
      else this.touch();
    }
    this.tick();
  }

  /** Whether `count` more frames have a place, beside those that a request may still bring. */
  private hasRoom(count: number): boolean {
    let taken = this.frames.length;
    for (const { room } of this.pending.values()) taken += room;
    return taken + count <= FRAME_LIMIT;
  }

  private admits(request: ChatMediaRequest): boolean {
    if (this.pending.has(request.id) || this.pending.size >= REQUEST_LIMIT) return false;
    if (!this.hasRoom(request.type === 'chat_media_list_request' ? LIST_FRAMES : 1)) return false;
    if (request.type === 'chat_media_fetch_begin') return this.transfer === undefined;
    // One of its kind: one chunk is on its way, and one list.
    return ![...this.pending.values(), ...this.frames].some((each) => {
      const asked = 'correlation' in each ? each.correlation : each.answers;
      return asked?.operation === request.type;
    });
  }

  /** A frame of a verified session. `current` is asked again when it gets its counter. */
  frame(
    socket: WebSocket,
    message: ChatMediaMessage,
    original: string,
    current: () => boolean,
  ): void {
    if (message.type === 'chat_media_items') {
      this.items(socket, message, original, current);
      return;
    }
    if (!('requestId' in message)) return;
    const pending = this.pending.get(message.requestId);
    const operation = pending?.correlation.operation;
    if (
      !pending &&
      message.type === 'chat_media_refused' &&
      message.operation === 'chat_media_list_request'
    ) {
      // Nobody asked here, so it is about a history load: its batch has no images, or no end.
      const { requestId, sessionId, operation, code } = message;
      if (!this.refused.delete(requestId)) {
        this.dropBatch({ requestId, sessionId, operation }, code);
        this.refused.delete(requestId); // Nothing more comes for it.
      }
      return;
    }
    if (
      !pending ||
      pending.socket !== socket ||
      pending.correlation.sessionId !== message.sessionId ||
      (message.type === 'chat_media_refused' && message.operation !== operation) ||
      (message.type === 'chat_media_fetch_accepted' && operation !== 'chat_media_fetch_begin') ||
      (message.type === 'chat_media_fetch_chunk' &&
        (operation !== 'chat_media_fetch_read' || message.transferId !== this.transfer?.id))
    )
      return;
    const answers = pending.correlation;
    if (message.type === 'chat_media_refused') {
      if (operation === 'chat_media_list_request') this.dropFrames(answers);
      this.pending.delete(message.requestId);
      // The session has none any more. `busy` leaves one that was open as it is.
      if (
        operation === 'chat_media_fetch_begin' ||
        (operation === 'chat_media_fetch_read' && message.code !== 'busy')
      )
        this.transfer = undefined;
      this.refuse(answers, message.code);
      return;
    }
    this.pending.delete(message.requestId);
    if (message.type === 'chat_media_fetch_accepted' && this.transfer) {
      this.transfer.id = message.transferId;
      this.transfer.left = message.byteLength;
    }
    this.touch();
    const bytes =
      message.type === 'chat_media_fetch_chunk' ? Math.floor((message.data.length * 3) / 4) : 0;
    this.push({ original, current, answers, bytes });
  }

  /** The answer to a list, or what a history load or a live history has: nobody asked here. */
  private items(
    socket: WebSocket,
    { requestId, sessionId, final }: ChatMediaItems,
    original: string,
    current: () => boolean,
  ): void {
    if (requestId === null) {
      // The next history load has them all.
      if (this.hasRoom(1)) this.push({ original, current, paced: true });
      else this.log('Relay media dropped: busy');
      return;
    }
    if (this.refused.has(requestId)) {
      if (final) this.refused.delete(requestId);
      return;
    }
    const pending = this.pending.get(requestId);
    const answers: ChatMediaCorrelation = {
      operation: 'chat_media_list_request',
      requestId,
      sessionId,
    };
    if (pending) {
      const asked = pending.correlation;
      if (
        pending.socket !== socket ||
        asked.sessionId !== sessionId ||
        asked.operation !== answers.operation
      )
        return;
      pending.room -= 1;
      if (final) this.pending.delete(requestId);
      else if (pending.room === 0) {
        this.dropBatch(answers, 'unavailable');
        return;
      }
    } else if (this.loadFailed(sessionId) || !this.hasRoom(1)) {
      this.dropBatch(answers, this.loadFailed(sessionId) ? 'unavailable' : 'busy');
      if (final) this.refused.delete(requestId);
      return;
    }
    this.push({ original, current, answers, paced: true });
  }

  /** A refusal is small and holds nothing of an image, so it does not wait for an idle channel. */
  refuse(correlation: ChatMediaCorrelation, code: ChatMediaRefusalCode): void {
    if (this.refusals.length >= REFUSAL_LIMIT) {
      this.log('Relay media refusal dropped: busy');
      return;
    }
    this.refusals.push(
      encodeChatMediaFrame({
        type: 'chat_media_refused',
        id: generateId(),
        timestamp: now(),
        ...correlation,
        code,
      }),
    );
    this.tick();
    this.sendRefusals();
  }

  private sendRefusals(): void {
    for (let next = this.refusals[0]; next !== undefined; next = this.refusals[0]) {
      if (!this.sendSoon(next)) return;
      this.refusals.shift();
    }
  }

  /** The device answered a ping. False: it was none of these. */
  pong(pingId: string): boolean {
    if (!this.proof?.sent || this.proof.id !== pingId) return false;
    this.proof = undefined;
    this.advance();
    return true;
  }

  /** The device detached from this session, or its child or its conversation is another one. */
  forgetSession(sessionId: string): void {
    if (this.transfer?.sessionId === sessionId) this.endTransfer('unavailable');
    for (const { correlation } of this.pending.values())
      if (correlation.sessionId === sessionId) this.dropBatch(correlation, 'unavailable');
  }

  clear(): void {
    this.transfer = undefined;
    this.proof = undefined;
    this.pending.clear();
    this.refused.clear();
    this.frames.length = 0;
    this.refusals.length = 0;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private push(frame: Frame): void {
    this.frames.push(frame);
    this.tick();
    this.advance();
  }

  private touch(): void {
    if (this.transfer) this.transfer.idleUntil = performance.now() + IDLE_MS;
  }

  private dropFrames({ requestId }: ChatMediaCorrelation): void {
    const kept = this.frames.filter(({ answers }) => answers?.requestId !== requestId);
    this.frames.splice(0, this.frames.length, ...kept);
  }

  /**
   * What a list or a history load would still get is refused in one, so that no batch is left
   * without an end. A load has no operation of its own here: the refusal names its request.
   */
  private dropBatch(correlation: ChatMediaCorrelation, code: ChatMediaRefusalCode): void {
    const { requestId } = correlation;
    this.pending.delete(requestId);
    this.dropFrames(correlation);
    this.refused.add(requestId);
    const [oldest] = this.refused;
    if (this.refused.size > REFUSAL_LIMIT && oldest) this.refused.delete(oldest);
    this.refuse(correlation, code);
  }

  /** Whatever of the transfer was not sent is dropped, and its open request gets `code`. */
  private endTransfer(code: ChatMediaRefusalCode | null): void {
    this.transfer = undefined;
    const open: ChatMediaCorrelation[] = [];
    for (const { correlation } of this.pending.values())
      if (isFetch(correlation)) open.push(correlation);
    for (const { answers } of this.frames) if (answers && isFetch(answers)) open.push(answers);
    for (const correlation of open) {
      this.pending.delete(correlation.requestId);
      this.dropFrames(correlation);
      if (code) this.refuse(correlation, code);
    }
  }

  /** The transfer is over here, and the session has not said so: it gets a cancel. */
  private stopTransfer(code: ChatMediaRefusalCode): void {
    const { transfer } = this;
    this.endTransfer(code);
    if (!transfer) return;
    transfer.id = null;
    transfer.idleUntil = performance.now() + IDLE_MS;
    transfer.cancel = encodeChatMediaFrame({
      type: 'chat_media_fetch_cancel',
      id: generateId(),
      timestamp: now(),
      sessionId: transfer.sessionId,
      beginId: transfer.beginId,
    });
    this.transfer = transfer;
    this.handCancel();
    this.tick();
  }

  /** Until the session has the cancel, the transfer stays, and no other one begins. */
  private handCancel(): void {
    const { transfer } = this;
    if (transfer?.cancel === undefined) return;
    const taken =
      transfer.socket.readyState !== WebSocket.OPEN || // It let go when it lost its connection.
      typeof this.forward(transfer.sessionId, transfer.cancel) !== 'string';
    if (taken) this.endTransfer(null);
  }

  private expire(): void {
    const clock = performance.now();
    const { transfer, proof } = this;
    if (transfer && clock >= transfer.idleUntil) {
      // A cancel that nobody took in all this time: the session has let go by itself.
      if (transfer.cancel === undefined) this.stopTransfer('expired');
      else this.endTransfer('expired');
    }
    for (const { correlation, socket, deadline } of this.pending.values()) {
      const closed = socket.readyState !== WebSocket.OPEN;
      if (!closed && clock < deadline) continue;
      if (!isFetch(correlation)) this.dropBatch(correlation, closed ? 'unavailable' : 'expired');
      else if (closed) this.endTransfer('unavailable');
      else this.stopTransfer('expired');
    }
    // The device answers no ping. Only an answer, or the end of the channel, lets the next one go.
    if (proof?.sent && clock >= proof.deadline)
      for (const frame of this.frames.filter(({ paced }) => paced))
        this.dropPaced(frame, 'expired');
  }

  private dropPaced(frame: Frame, code: ChatMediaRefusalCode): void {
    const at = this.frames.indexOf(frame);
    if (at < 0) return; // It went with its batch.
    this.log(`Relay media dropped: ${code}`);
    if (frame.answers) this.dropBatch(frame.answers, code);
    else this.frames.splice(at, 1);
  }

  private tick(): void {
    this.timer ??= setInterval(() => {
      this.expire();
      this.handCancel();
      this.sendRefusals();
      this.advance();
      if (this.transfer || this.pending.size > 0) return;
      if (this.frames.length > 0 || this.refusals.length > 0) return;
      if (this.proof?.sent === false) return;
      clearInterval(this.timer);
      this.timer = undefined;
    }, TICK_MS).unref();
  }

  private advance(): void {
    if (this.sending || !this.idle()) return;
    const { proof } = this;
    if (proof && !proof.sent) {
      this.give(serialize({ ...createPing(), id: proof.id }), undefined, () => {
        proof.sent = true;
      });
      return;
    }
    const frame = this.next();
    if (!frame) return;
    this.give(
      frame.original,
      frame.current,
      () => {
        this.frames.splice(this.frames.indexOf(frame), 1);
        if (frame.paced)
          this.proof = {
            id: generateId(),
            sent: false,
            deadline: performance.now() + IDLE_MS,
          };
        if (this.transfer && frame.bytes) {
          this.transfer.left -= frame.bytes;
          if (this.transfer.left <= 0) this.transfer = undefined;
        }
        if (frame.answers && isFetch(frame.answers)) this.touch();
      },
      () => {
        if (frame.paced) {
          this.dropPaced(frame, 'unavailable');
          return;
        }
        this.log('Relay media dropped: unavailable');
        this.frames.splice(this.frames.indexOf(frame), 1);
        if (!frame.answers) return;
        this.refuse(frame.answers, 'unavailable');
        this.stopTransfer('unavailable');
      },
    );
  }

  /** Gives one frame its counter. `refused` runs when it may not have one. */
  private give(
    original: string,
    current: (() => boolean) | undefined,
    given: () => void,
    refused?: () => void,
  ): void {
    let sent: Promise<void> | undefined;
    try {
      sent = this.send(original, current);
    } catch {
      refused?.();
      return;
    }
    if (!sent) return;
    given();
    this.sending = true;
    const done = () => {
      this.sending = false;
      this.advance();
    };
    void sent.then(done, done);
  }
}
