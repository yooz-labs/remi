/** What waits behind everything else on a machine channel: screens and images (ADR 0054). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type ChatMediaRefusalCode,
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
const cancel = (beginId: string, sessionId = here): ChatMediaRequest => ({
  type: 'chat_media_fetch_cancel',
  ...envelope(sessionId),
  beginId,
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
const items = (requestId: string | null, final = true, sessionId = here) =>
  ({
    type: 'chat_media_items',
    ...envelope(sessionId),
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
  /** The device answers each ping behind an announcement. */
  pongs: true,
  loadFailed: false,
  /** The ordinary queue takes nothing more. */
  full: false,
  /** Why the session takes no request. */
  away: null as 'busy' | 'unavailable' | null,
  /** How often a lane asked whether the channel is idle, and to send. */
  asked: 0,
  tried: 0,
};
const fresh = structuredClone(state);
let sent: string[] = [];
/** The ids of the pings behind the announcements. */
let pings: string[] = [];
/** What the sessions got. */
let forwarded: Array<{ readonly sessionId: string; readonly request: ChatMediaRequest }> = [];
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
  Object.assign(state, fresh);
  sent = [];
  pings = [];
  forwarded = [];
  logs = [];
  lanes = createRelayLanes({
    idle: () => {
      state.asked += 1;
      return state.idle;
    },
    forwardMedia: (sessionId, original) => {
      if (state.away) return state.away;
      const request = decodeChatMediaFrame(original) as ChatMediaRequest;
      forwarded.push({ sessionId, request });
      return socket;
    },
    loadFailed: () => state.loadFailed,
    refuse: (original) => {
      if (!state.full) sent.push(original);
      return !state.full;
    },
    enqueue: (lane, original, current) => {
      state.tried += 1;
      if (state.refuse || current?.() === false) throw new Error('refused');
      if (state.retry || (lane === 'terminal' ? state.holdTerminal : state.holdMedia))
        return undefined;
      const message = JSON.parse(original);
      if (lane === 'terminal' || message.type !== 'ping') sent.push(original);
      else {
        pings.push(message.id);
        if (state.pongs) setTimeout(() => lanes.media.pong(message.id));
      }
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
/** The lanes had more than one turn since. */
async function turns() {
  const { asked, tried } = state;
  await until(() => state.asked > asked + 6 || state.tried > tried + 6, 'a few turns');
}
const cancels = () =>
  forwarded.flatMap(({ request }) =>
    request.type === 'chat_media_fetch_cancel' ? [[request.sessionId, request.beginId]] : [],
  );
const types = () => sent.map((text) => JSON.parse(text).type as string);
const refusals = () =>
  sent.flatMap((text) => {
    const message = decodeChatMediaFrame(text);
    return message?.type === 'chat_media_refused' ? [[message.requestId, message.code]] : [];
  });
/** Sends `request` to the session, which answers with `answer`. */
function ask(request: ChatMediaRequest, answer?: ChatMediaResponse): ChatMediaRequest {
  lanes.media.request(request, encodeChatMediaFrame(request));
  if (answer) give(answer);
  return request;
}
const give = (answer: ChatMediaResponse, from = socket) =>
  lanes.media.frame(from, answer, encodeChatMediaFrame(answer), () => state.current);
/** An open transfer of `chunks` full chunks. */
function open(chunks: number) {
  const request = begin();
  ask(request, accepted(request, chunks));
  return request;
}
const refused = (request: ChatMediaRequest, code: ChatMediaRefusalCode) =>
  ({
    type: 'chat_media_refused',
    ...envelope(request.sessionId),
    requestId: request.id,
    operation: request.type,
    code,
  }) as const;
/** Whether another transfer would have to wait. It leaves none open. */
async function isOpen(): Promise<boolean> {
  const { away } = state;
  state.away = 'unavailable';
  const probe = ask(begin(elsewhere));
  state.away = away;
  const answer = () => refusals().find(([request]) => request === probe.id);
  await until(() => answer() !== undefined, 'the answer to the probe');
  return answer()?.[1] === 'busy';
}

describe('the lane of the images', () => {
  test('a frame gets its counter only while the channel is idle', async () => {
    state.idle = false;
    open(2);
    give(items(null));
    await turns();
    expect(sent).toEqual([]);
    expect(lanes.media.waiting).toBe(true);
    state.idle = true;
    await until(() => sent.length === 2, 'the frames');
    expect(types()).toEqual(['chat_media_fetch_accepted', 'chat_media_items']);
  });

  test('a busy lock is tried again, and never costs a frame', async () => {
    state.retry = true;
    open(2);
    await turns();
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
    const waits = list();
    ask(waits); // The answer to the first one is complete, and still waits here.
    state.idle = true;
    await until(() => sent.length === 9, 'every answer');
    expect(refusals()).toEqual([
      [second.id, 'busy'],
      [third.id, 'busy'],
      [two.id, 'busy'],
      [still.id, 'busy'],
      [waits.id, 'busy'],
    ]);
    const next = list();
    ask(next, items(next.id));
    await until(() => sent.at(-1)?.includes(next.id) === true, 'the next list');
  });

  test('a refusal other than busy ends the transfer, and so does a cancel', async () => {
    open(5);
    const [busy, gone] = [read(0), read(0)];
    ask(busy, refused(busy, 'busy'));
    expect(await isOpen()).toBe(true);
    ask(gone, refused(gone, 'gone'));
    expect(await isOpen()).toBe(false);

    const { id: beginId } = open(5);
    const waits = ask(read(0));
    ask(cancel(beginId));
    expect(await isOpen()).toBe(false);
    give(chunkOf(waits)); // Nobody waits for it any more.
    give(items(null));
    await until(() => types().at(-1) === 'chat_media_items', 'what was allowed after it');
    expect(types()).not.toContain('chat_media_fetch_chunk');
    expect(cancels()).toEqual([[here, beginId]]);
  });

  test('only a message that names the session and the transfer changes it', async () => {
    const { id: beginId } = open(5);
    const other = Buffer.alloc(16, 8).toString('base64url');
    // A read of an old transfer, and one that names another session.
    const strangers = [
      { ...read(0), transferId: other } as ChatMediaRequest,
      { ...read(0), sessionId: elsewhere } as ChatMediaRequest,
    ];
    for (const stranger of strangers) {
      ask(stranger, refused(stranger, 'expired'));
      expect(await isOpen()).toBe(true);
    }
    ask(cancel(beginId, elsewhere));
    ask(cancel(id()));
    expect(await isOpen()).toBe(true);
    // They did not reach a session either.
    expect(forwarded.map(({ request }) => request.type)).toEqual(['chat_media_fetch_begin']);

    // The answer of another socket, and a chunk of another transfer.
    const asked = ask(read(0));
    const second = new WebSocket(`ws://127.0.0.1:${server.port}`);
    give(refused(asked, 'gone'), second);
    give({ ...chunkOf(asked), transferId: other });
    second.close();
    expect(await isOpen()).toBe(true);
    give(chunkOf(asked));
    await until(() => types().includes('chat_media_fetch_chunk'), 'the right one');
    expect(refusals().filter(([, code]) => code === 'expired')).toEqual(
      strangers.map((each) => [each.id, 'expired']),
    );
  });

  for (const away of ['busy', 'unavailable'] as const)
    test(`a cancel that the session did not take (${away}) is tried again`, async () => {
      const { id: beginId } = open(5);
      state.away = away;
      ask(cancel(beginId));
      await turns();
      expect(await isOpen()).toBe(true);
      state.away = null;
      await until(() => cancels().length === 1, 'the cancel');
      expect(cancels()).toEqual([[here, beginId]]);
      expect(await isOpen()).toBe(false);
    });

  test('a cancel that no session ever takes ends with its limit', async () => {
    const { id: beginId } = open(5);
    state.away = 'busy';
    ask(cancel(beginId));
    performance.now = () => realNow.call(performance) + 31_000;
    expect(await isOpen()).toBe(false);
    expect(cancels()).toEqual([]);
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
    // The session may be about to answer, so it gets a cancel.
    expect(cancels()).toEqual([[here, waits.id]]);
    const { id: silent } = open(5);
    performance.now = () => realNow.call(performance) + 47_000;
    const next = begin(elsewhere);
    ask(next, accepted(next, 1));
    await until(() => sent.at(-1)?.includes(next.id) === true, 'the next transfer');
    expect(cancels()).toEqual([
      [here, waits.id],
      [here, silent],
    ]);
    socket.close();
    const lost = list();
    ask(lost);
    await until(() => refusals().length === 2, 'the refusal');
    expect(refusals()[1]).toEqual([lost.id, 'unavailable']);
  });

  test('a read that ran out of time ends the transfer at the session too', async () => {
    const { id: beginId } = open(5);
    const late = ask(read(0));
    state.away = 'busy';
    performance.now = () => realNow.call(performance) + 16_000;
    await until(() => refusals().length === 1, 'the refusal');
    expect(refusals()).toEqual([[late.id, 'expired']]);
    // The session has it still, so no other one begins, and nothing more of it is read.
    expect(await isOpen()).toBe(true);
    const again = ask(read(0));
    await until(() => refusals().some(([request]) => request === again.id), 'its refusal');
    expect(refusals().at(-1)).toEqual([again.id, 'expired']);
    state.away = null;
    await until(() => cancels().length === 1, 'the cancel');
    expect(cancels()).toEqual([[here, beginId]]);
    expect(await isOpen()).toBe(false);
  });

  test('what waits has a bound, and the announcements over it are dropped', async () => {
    state.idle = false;
    for (let count = 0; count < 100; count++) give(items(null));
    const asked = list();
    ask(asked);
    expect(logs).toHaveLength(68);
    expect(new Set(logs)).toEqual(new Set(['Relay media dropped: busy']));
    state.idle = true;
    await until(() => sent.length === 33, 'the frames');
    expect(refusals()).toEqual([[asked.id, 'busy']]);
    const last = items(null);
    give(last);
    await until(() => sent.at(-1)?.includes(last.id) === true, 'the next one');
    expect(sent.length).toBe(34);
  });

  test('a list has a place for all its frames from the start', async () => {
    state.idle = false;
    const asked = ask(list());
    for (let count = 0; count < 100; count++) give(items(null));
    for (let page = 0; page < 4; page++) give(items(asked.id, page === 3));
    state.idle = true;
    const answer = () => sent.filter((text) => text.includes(asked.id));
    await until(() => answer().length === 4, 'the whole answer');
    expect(JSON.parse(answer().at(-1) ?? '{}').final).toBe(true);
    expect(refusals()).toEqual([]);
    // One that brings more than any list has is refused, and its frames do not go.
    state.idle = false;
    const endless = ask(list());
    for (let page = 0; page < 9; page++) give(items(endless.id, false));
    state.idle = true;
    await until(() => refusals().length === 1, 'the refusal');
    give(items(null));
    await until(() => types().at(-1) === 'chat_media_items', 'what was allowed after it');
    expect(refusals()).toEqual([[endless.id, 'unavailable']]);
    expect(sent.filter((text) => text.includes(endless.id))).toHaveLength(1);
  });

  test('items for a list count only from its socket and its session', async () => {
    const asked = ask(list());
    const second = new WebSocket(`ws://127.0.0.1:${server.port}`);
    give(items(asked.id), second);
    give(items(asked.id, true, elsewhere));
    second.close();
    const fetches = ask(begin());
    give(items(fetches.id));
    // The list is still open: another one waits for it.
    const next = ask(list());
    expect(refusals()).toEqual([[next.id, 'busy']]);
    give(items(asked.id));
    await until(() => sent.some((text) => text.includes(asked.id)), 'the answer');
    expect(types().filter((type) => type === 'chat_media_items')).toHaveLength(1);
  });

  test('a history load that has no place is refused in one', async () => {
    state.idle = false;
    const load = id();
    give(items(load, false));
    for (let count = 0; count < 40; count++) give(items(null));
    give(items(load, false));
    give(items(load));
    state.idle = true;
    await until(() => sent.length === 32, 'the frames');
    // Its first frame does not go, for a batch without an end is none.
    expect(sent.filter((text) => text.includes(load))).toHaveLength(1);
    expect(refusals()).toEqual([[load, 'busy']]);
  });

  test('what the session refuses of a history load reaches the device', async () => {
    state.idle = false;
    const load = id();
    const answer = (requestId: string) =>
      ({
        type: 'chat_media_refused',
        ...envelope(),
        requestId,
        operation: 'chat_media_list_request',
        code: 'gone',
      }) as const;
    give(answer(load));
    expect(refusals()).toEqual([[load, 'gone']]);
    // Also after a first frame, which then does not go.
    const begun = id();
    give(items(begun, false));
    give(answer(begun));
    expect(refusals().at(-1)).toEqual([begun, 'gone']);
    // A list that was refused here has its answer already, and the late one of the session is none.
    const late = ask(list());
    performance.now = () => realNow.call(performance) + 16_000;
    await until(() => refusals().at(-1)?.[0] === late.id, 'the refusal');
    give(answer(late.id));
    expect(refusals()).toHaveLength(3);
    state.idle = true;
    give(items(null));
    await until(() => types().includes('chat_media_items'), 'what was allowed after it');
    expect(sent.filter((text) => text.includes(begun))).toHaveLength(1);
  });

  test('a refusal waits for nothing that runs, only for a place in the queue', async () => {
    state.idle = false;
    state.away = 'busy';
    const first = ask(list());
    expect(refusals()).toEqual([[first.id, 'busy']]);
    // Eight open requests while the queue is full: each one has its answer, in their order.
    state.full = true;
    const asked = Array.from({ length: 8 }, () => ask(list()));
    expect(refusals()).toHaveLength(1);
    state.full = false;
    await until(() => refusals().length === 9, 'the others');
    expect(refusals().slice(1)).toEqual(asked.map((each) => [each.id, 'busy']));
    expect(logs).toEqual([]);
    // A client that never waits for an answer loses some, and the log says so.
    state.full = true;
    for (let count = 0; count < 70; count++) ask(list());
    expect(logs).toEqual(Array(6).fill('Relay media refusal dropped: busy'));
  });

  test('a history load that failed announces nothing', async () => {
    state.loadFailed = true;
    const load = id();
    give(items(load, false));
    give(items(load));
    await until(() => refusals().length === 1, 'the refusal');
    expect(refusals()).toEqual([[load, 'unavailable']]);
    expect(types()).not.toContain('chat_media_items');
  });

  test('a list that may not be sent any more is refused', async () => {
    state.idle = false;
    const asked = ask(list());
    give(items(asked.id, false));
    state.current = false;
    state.idle = true;
    await until(() => refusals().length === 1, 'the refusal');
    give(items(asked.id));
    state.current = true;
    const next = ask(list());
    give(items(next.id));
    await until(() => sent.length === 2, 'the next list');
    expect(refusals()).toEqual([[asked.id, 'unavailable']]);
    expect(sent[1]).toContain(next.id);
  });

  test('one announcement is on its way until the device has answered behind it', async () => {
    state.pongs = false;
    const load = id();
    for (const final of [false, false, true]) give(items(load, final));
    await until(() => pings.length === 1, 'the ping');
    expect(types()).toEqual(['chat_media_items']);
    // Everything else goes on, also a screen: this lane waits for no turn.
    expect(lanes.media.waiting).toBe(false);
    open(5);
    const asked = read(0);
    ask(asked, chunkOf(asked));
    await until(() => types().at(-1) === 'chat_media_fetch_chunk', 'the chunk');
    expect(types().filter((type) => type === 'chat_media_items')).toHaveLength(1);
    expect(lanes.media.pong(id())).toBe(false);
    for (const count of [2, 3]) {
      expect(lanes.media.pong(pings.at(-1) ?? '')).toBe(true);
      await until(() => pings.length === count, 'the next one');
      expect(types().filter((type) => type === 'chat_media_items')).toHaveLength(count);
    }
  });

  test('a device that answers no ping gets no other announcement, and a list is refused', async () => {
    state.pongs = false;
    give(items(null));
    await until(() => pings.length === 1, 'the ping');
    const asked = ask(list());
    give(items(asked.id));
    give(items(null));
    performance.now = () => realNow.call(performance) + 31_000;
    await until(() => refusals().length === 1, 'the refusal');
    expect(refusals()).toEqual([[asked.id, 'expired']]);
    expect(types().filter((type) => type === 'chat_media_items')).toHaveLength(1);
    // The answer comes after all.
    expect(lanes.media.pong(pings[0] ?? '')).toBe(true);
    give(items(null));
    await until(() => pings.length === 2, 'the next one');
  });

  test('on a channel that takes nothing any more, nothing waits', async () => {
    open(5);
    await until(() => sent.length === 1, 'the acceptance');
    state.refuse = true;
    const asked = read(0);
    ask(asked, chunkOf(asked));
    expect(lanes.media.waiting).toBe(false);
    expect(logs).toEqual(['Relay media dropped: unavailable']);
    expect(types()).toEqual(['chat_media_fetch_accepted', 'chat_media_refused']);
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
      await turns();
      expect(sent.length).toBe(from);
      state.holdMedia = true;
      state.holdTerminal = false;
      await until(() => sent.length > from, 'the screen');
      await turns();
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
    await turns();
    expect(sent).toHaveLength(1);
    state.holdTerminal = false;
    await until(() => sent.length === 3, 'both');
    expect(types().slice(1)).toEqual(['session_terminal_refused', 'chat_media_fetch_chunk']);
  });
});
