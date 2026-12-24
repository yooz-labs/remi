/** What waits behind everything else on a machine channel: screens and images (ADR 0054). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type ChatMediaRequest,
  type ChatMediaResponse,
  createPong,
  decodeChatMediaFrame,
  encodeChatMediaFrame,
  encodeTerminalViewFrame,
} from '@remi/shared';
import { createRelayLanes } from '../../src/remote/relay-lanes.ts';

const at = '2026-12-24T12:00:00.000Z';
const [here, elsewhere] = [crypto.randomUUID() as string, crypto.randomUUID() as string];
const id = () => crypto.randomUUID() as string;
const transferId = Buffer.alloc(16, 7).toString('base64url');
const envelope = (sessionId = here) => ({ id: id(), timestamp: at, sessionId });

const list = (): ChatMediaRequest => ({
  type: 'chat_media_list_request',
  ...envelope(),
  before: 'AAAA',
});
const begin = (sessionId = here): ChatMediaRequest => ({
  type: 'chat_media_fetch_begin',
  ...envelope(sessionId),
  binding: { harness: 'claude', harnessSessionId: 'x' },
  ref: 'AAAA',
});
const read = (seq: number): ChatMediaRequest => ({
  type: 'chat_media_fetch_read',
  ...envelope(),
  transferId,
  seq,
  receivedBytes: seq * 32768,
});
const accepted = ({ id: requestId, sessionId }: ChatMediaRequest, chunks: number) =>
  ({
    type: 'chat_media_fetch_accepted',
    ...envelope(sessionId),
    requestId,
    transferId,
    mediaType: 'image/png',
    byteLength: chunks * 32768,
    width: 1,
    height: 1,
    digest: Buffer.alloc(32, 9).toString('base64url'),
    expiresAt: at,
  }) as const;
const chunkOf = (request: ChatMediaRequest) =>
  ({
    type: 'chat_media_fetch_chunk',
    ...envelope(request.sessionId),
    requestId: request.id,
    transferId,
    seq: request.type === 'chat_media_fetch_read' ? request.seq : 0,
    data: Buffer.alloc(32768, 1).toString('base64url'),
  }) as const;
const items = (requestId: string | null, final = true) =>
  ({
    type: 'chat_media_items',
    ...envelope(),
    requestId,
    items: [],
    final,
    more: false,
  }) as const;

/** The two lanes over a channel that this test holds up, and one real socket as the session's. */
let server: ReturnType<typeof Bun.serve>;
let socket: WebSocket;
const state = {
  idle: true,
  refuse: false,
  retry: false,
  holdTerminal: false,
  holdMedia: false,
  current: true,
};
let sent: string[] = [];
let logs: string[] = [];
let lanes: ReturnType<typeof createRelayLanes>;
const realNow = performance.now;
beforeEach(async () => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, owner) =>
      owner.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 }),
    websocket: { message: () => {} },
  });
  socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  Object.assign(state, {
    idle: true,
    refuse: false,
    retry: false,
    holdTerminal: false,
    holdMedia: false,
    current: true,
  });
  sent = [];
  logs = [];
  lanes = createRelayLanes({
    idle: () => state.idle,
    enqueue: (lane, original, current) => {
      if (state.refuse || current?.() === false) throw new Error('refused');
      if (state.retry || (lane === 'terminal' ? state.holdTerminal : state.holdMedia))
        return undefined;
      sent.push(original);
      return Promise.resolve();
    },
    log: (line) => void logs.push(line),
  });
});
afterEach(async () => {
  performance.now = realNow;
  lanes.media.clear();
  lanes.terminal.clear();
  socket.close();
  await server.stop(true);
});

const until = async (condition: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
};
const types = () => sent.map((text) => JSON.parse(text).type as string);
const refusals = () =>
  sent.flatMap((text) => {
    const message = decodeChatMediaFrame(text);
    return message?.type === 'chat_media_refused' ? [[message.requestId, message.code]] : [];
  });
/** Sends `request` to the session, which answers with `answer`. */
function ask(request: ChatMediaRequest, answer?: ChatMediaResponse): ChatMediaRequest {
  lanes.media.request(request, () => socket);
  if (answer) give(answer);
  return request;
}
const give = (answer: ChatMediaResponse) =>
  lanes.media.frame(socket, answer, encodeChatMediaFrame(answer), () => state.current);
/** An open transfer of `chunks` full chunks. */
function open(chunks: number) {
  const request = begin();
  ask(request, accepted(request, chunks));
  return request;
}

describe('the lane of the images', () => {
  test('a frame gets its counter only while the channel is idle', async () => {
    state.idle = false;
    open(2);
    give(items(null));
    await Bun.sleep(60);
    expect(sent).toEqual([]);
    expect(lanes.media.waiting).toBe(true);
    state.idle = true;
    await until(() => sent.length === 2, 'the frames');
    expect(types()).toEqual(['chat_media_fetch_accepted', 'chat_media_items']);
  });

  test('a busy lock is tried again, and never costs a frame', async () => {
    state.retry = true;
    open(2);
    await Bun.sleep(60);
    expect(sent).toEqual([]);
    state.retry = false;
    await until(() => sent.length === 1, 'the frame');
    expect(refusals()).toEqual([]);
  });

  test('one transfer, whose last chunk ends it', async () => {
    open(2);
    const second = begin(elsewhere);
    ask(second);
    for (const seq of [0, 1]) {
      const request = read(seq);
      ask(request, chunkOf(request));
      await until(() => types().filter((type) => type.endsWith('chunk')).length === seq + 1, 'it');
    }
    expect(refusals()).toEqual([[second.id, 'busy']]);
    const third = begin(elsewhere);
    ask(third, accepted(third, 1));
    await until(() => sent.at(-1)?.includes(third.id) === true, 'the next transfer');
    expect(refusals()).toHaveLength(1);
  });

  test('one chunk waits at most, and one list', async () => {
    open(9);
    await until(() => sent.length === 1, 'the acceptance');
    state.idle = false;
    const [first, second, third] = [read(0), read(1), read(1)];
    ask(first);
    ask(second); // The first one is not answered yet.
    give(chunkOf(first));
    ask(third); // Its chunk still waits here.
    const [one, two] = [list(), list()];
    ask(one);
    ask(two);
    give(items(one.id, false));
    const still = list();
    ask(still);
    give(items(one.id));
    const next = list();
    ask(next, items(next.id));
    state.idle = true;
    await until(() => sent.length === 9, 'every answer');
    expect(refusals()).toEqual([
      [second.id, 'busy'],
      [third.id, 'busy'],
      [two.id, 'busy'],
      [still.id, 'busy'],
    ]);
  });

  test('a refusal other than busy ends the transfer, and so does a cancel', async () => {
    const answer = (request: ChatMediaRequest, code: 'busy' | 'gone') =>
      give({
        type: 'chat_media_refused',
        ...envelope(request.sessionId),
        requestId: request.id,
        operation: request.type,
        code,
      });
    open(5);
    const [busy, gone] = [read(0), read(0)];
    ask(busy);
    answer(busy, 'busy');
    expect(isOpen()).toBe(true);
    ask(gone);
    answer(gone, 'gone');
    expect(isOpen()).toBe(false);

    const { id: beginId } = open(5);
    const waits = read(0);
    ask(waits);
    ask({ type: 'chat_media_fetch_cancel', ...envelope(), beginId });
    expect(isOpen()).toBe(false);
    give(chunkOf(waits)); // Nobody waits for it any more.
    await until(() => !lanes.media.waiting, 'the other frames');
    await Bun.sleep(50);
    expect(types()).not.toContain('chat_media_fetch_chunk');

    /** Whether another transfer would have to wait. It leaves none open. */
    function isOpen(): boolean {
      const probe = begin(elsewhere);
      let forwarded = false;
      lanes.media.request(probe, () => {
        forwarded = true;
        return 'unavailable';
      });
      return !forwarded;
    }
  });

  test('a session that is lost answers what is open, and a chunk of it is not sent', async () => {
    open(5);
    await until(() => sent.length === 1, 'the acceptance');
    const [waits, other] = [read(0), list()];
    ask(waits);
    ask(other);
    lanes.media.forgetSession(elsewhere);
    lanes.media.forgetSession(here);
    await until(() => refusals().length === 2, 'the refusals');
    expect(refusals()).toEqual([
      [waits.id, 'unavailable'],
      [other.id, 'unavailable'],
    ]);
    open(5);
    state.idle = false;
    const late = read(0);
    ask(late, chunkOf(late));
    state.current = false;
    state.idle = true;
    await until(() => refusals().some(([request]) => request === late.id), 'the refusal');
    expect(types()).not.toContain('chat_media_fetch_chunk');
  });

  test('no answer from the session, or none from the device: the place is free again', async () => {
    const waits = begin();
    ask(waits);
    performance.now = () => realNow.call(performance) + 16_000;
    await until(() => refusals().length === 1, 'the refusal');
    expect(refusals()).toEqual([[waits.id, 'expired']]);
    open(5);
    performance.now = () => realNow.call(performance) + 47_000;
    const next = begin(elsewhere);
    ask(next, accepted(next, 1));
    await until(() => sent.at(-1)?.includes(next.id) === true, 'the next transfer');
    socket.close();
    const lost = list();
    ask(lost);
    await until(() => refusals().length === 2, 'the refusal');
    expect(refusals()[1]).toEqual([lost.id, 'unavailable']);
  });

  test('what waits has a bound, and the announcements over it are dropped', async () => {
    state.idle = false;
    for (let count = 0; count < 100; count++) give(items(null));
    const asked = list();
    ask(asked);
    expect(logs).toHaveLength(69);
    expect(new Set(logs)).toEqual(new Set(['Relay media dropped: busy']));
    state.idle = true;
    await until(() => sent.length === 32, 'the frames');
    await Bun.sleep(50);
    expect(sent.length).toBe(32);
  });

  test('on a channel that takes nothing any more, nothing waits', async () => {
    open(5);
    await until(() => sent.length === 1, 'the acceptance');
    state.refuse = true;
    const asked = read(0);
    ask(asked, chunkOf(asked));
    expect(lanes.media.waiting).toBe(false);
    // The chunk, and then its refusal.
    expect(logs).toEqual(Array(2).fill('Relay media dropped: unavailable'));
    expect(sent).toHaveLength(1);
  });
});

describe('screens and images', () => {
  const viewId = Buffer.alloc(16, 3).toString('base64url');
  function screen(revision: number) {
    const request = {
      type: 'session_terminal_read' as const,
      ...envelope(),
      viewId,
      afterRevision: null,
    };
    lanes.terminal.begin(request, socket);
    const snapshot = {
      type: 'session_terminal_snapshot' as const,
      ...envelope(),
      requestId: request.id,
      viewId,
      revision,
      columns: 2,
      rows: 1,
      lines: [''],
      cursor: null,
    };
    lanes.terminal.frame(socket, snapshot, encodeTerminalViewFrame(snapshot), () => true);
  }
  /** The device answers the ping behind a screen, and a second passes. */
  let clock = 0;
  async function proved() {
    await until(() => types().at(-1) === 'ping' || types().at(-2) === 'ping', 'the ping');
    await Bun.sleep(1);
    const ping = sent.findLast((text) => text.includes('"ping"')) ?? '{}';
    expect(lanes.terminal.pong(createPong(JSON.parse(ping).id).pingId)).toBe(true);
    clock += 1100;
    performance.now = () => realNow.call(performance) + clock;
  }

  test('take turns while both wait, and neither waits for one that is not there', async () => {
    clock = 0;
    open(50);
    await until(() => sent.length === 1, 'the acceptance');
    for (let turn = 0; turn < 3; turn++) {
      const alone = sent.length;
      give(items(null));
      await until(() => sent.length === alone + 1, 'an image frame alone');
      state.idle = false;
      const from = sent.length;
      const asked = read(turn);
      ask(asked, chunkOf(asked));
      screen(turn);
      // An image went last. The screen has the turn, also while its lock is busy.
      state.holdTerminal = true;
      state.idle = true;
      await Bun.sleep(60);
      expect(sent.length).toBe(from);
      state.holdMedia = true;
      state.holdTerminal = false;
      await Bun.sleep(60);
      expect(types().slice(from)).toEqual(['session_terminal_snapshot']);
      // Now the image has it, before the ping that follows the screen.
      state.holdMedia = false;
      await until(() => sent.length >= from + 2, 'the image');
      expect(types()[from + 1]).toBe('chat_media_fetch_chunk');
      await proved();
    }
    // Alone, each goes on at once.
    const before = sent.length;
    for (const seq of [10, 11]) {
      const asked = read(seq);
      ask(asked, chunkOf(asked));
      await until(() => sent.some((text) => text.includes(asked.id)), 'the chunk');
    }
    screen(9);
    await until(() => types().slice(before).includes('session_terminal_snapshot'), 'the screen');
  });

  test('a control reply of the terminal goes before an image', async () => {
    open(5);
    await until(() => sent.length === 1, 'the acceptance');
    state.idle = false;
    const asked = read(0);
    ask(asked, chunkOf(asked));
    state.holdTerminal = true;
    lanes.terminal.refuse(
      { id: id(), sessionId: here, operation: 'session_terminal_open' },
      'busy',
    );
    state.idle = true;
    await Bun.sleep(60);
    expect(sent).toHaveLength(1);
    state.holdTerminal = false;
    await until(() => sent.length === 3, 'both');
    expect(types().slice(1)).toEqual(['session_terminal_refused', 'chat_media_fetch_chunk']);
  });
});
