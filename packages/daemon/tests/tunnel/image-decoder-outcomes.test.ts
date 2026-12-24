/**
 * #1993: what a person is told when the image check of the host does not finish.
 *
 * The real service, wire and `DecoderProcess`. Only the command of the worker and the time limits are
 * other ones, so that no outcome depends on the speed of the computer: a test about something else has
 * minutes, and a test about a limit says itself when the time is up.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { __resetLoggerForTests, configureLogger, setWrapperMode } from '../../src/cli/logger.ts';
import {
  type DecodedPixels,
  DecoderProcess,
  MAX_DECODE_MS,
} from '../../src/tunnel/image-process.ts';
import { imageWorkerCommand } from '../../src/tunnel/image-worker-command.ts';
import { Reservations } from '../../src/tunnel/reservations.ts';
import {
  type ComposerClient,
  JPEG,
  PNG,
  connectDirect,
  newDevice,
} from '../helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  startComposerFixture,
} from '../helpers/composer-fixture.ts';

const TIMEOUT = 300_000;
const PLENTY_MS = 240_000;
/** `REQUEST_TIMEOUT_MS` on web and `ImageUploadFlow.operationTimeout` in the native apps. */
const CLIENT_WAIT_MS = 15_000;
/** 32 by 32 pixels: its check costs little more than the start of the worker. */
const SMALL_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2MBERISGBUYLxoaL2NCOEJjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY//AABEIACAAIAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOTjg9q9hzM6cyzHB7Vi5nfTmWo4PasnM76cyzHB7Vk5nfTmVY4PatnM+GpzLUcHtWLmd9OZajg9qyczvpzLMcHtWTmd9OZVjg9q2cz4WnMtRwe1YuZ305lmOD2rJzO+nMtRwe1ZOZ305lWOD2rZzPhacy1HB7Vk5nfTmWY4PasXM76cy1HB7Vk5noU5n//Z',
  'base64',
);
/** Longer than any test: it ends when its upload does. */
const HANGS = ['/bin/sh', '-c', 'exec sleep 3600'];
const HOUR_MS = 3_600_000;

let fixture: ComposerFixture | undefined;
let logged: string[] = [];
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
  __resetLoggerForTests();
}, TIMEOUT);

async function startedChild() {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'direct',
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
  });
  fixture = running;
  // After the start: the fixture turns the log off.
  logged = [];
  setWrapperMode(true);
  configureLogger({
    writeLog: (line) => {
      if (line.includes('Image check')) logged.push(line);
    },
  });
  const child = running.children[0];
  if (!child) throw new Error('No session');
  return { running, device, child };
}
/** With time enough for everything, on any computer. */
async function connected() {
  const { running, device, child } = await startedChild();
  Reflect.set(imagesOf(child), 'idleLifetimeMs', PLENTY_MS);
  limitIs(child, PLENTY_MS);
  workerIs(child, imageWorkerCommand());
  return { child, client: await connectDirect(running, child, { device }) };
}

function imagesOf(child: ComposerChild) {
  if (!child.images) throw new Error('No image service');
  return child.images;
}
/** How long the check may take, from the completion frame to the answer. */
function limitIs(child: ComposerChild, milliseconds: number): void {
  Reflect.set(imagesOf(child), 'checkLimitMs', milliseconds);
}
function workerIs(
  child: ComposerChild,
  command: readonly string[],
  Decoder: typeof DecoderProcess = DecoderProcess,
): DecoderProcess {
  const decoder = new Decoder(command, Reflect.get(imagesOf(child), 'workerCwd'), HOUR_MS);
  Reflect.set(imagesOf(child), 'decoder', decoder);
  return decoder;
}

/**
 * From here on a check has an hour, and its timer is kept until the test says that the time is up.
 * `at once`: it is up as soon as the check begins.
 */
function heldDeadlines(child: ComposerChild, atOnce = false) {
  const real = globalThis.setTimeout;
  const held: Array<() => void> = [];
  limitIs(child, HOUR_MS);
  globalThis.setTimeout = ((done: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === undefined || ms < HOUR_MS / 2) return real(done, ms, ...rest);
    if (atOnce) done();
    else held.push(done);
    return real(() => {}, 0);
  }) as typeof setTimeout;
  return {
    timeIsUp: () => {
      for (const done of held.splice(0)) done();
    },
    [Symbol.dispose]: () => {
      globalThis.setTimeout = real;
      limitIs(child, PLENTY_MS);
    },
  };
}
/** The client's own `submit`, with a limit that a loaded computer meets. */
async function submitted(client: ComposerClient, content: string) {
  const request = client.request(content);
  await client.send(request);
  return client.until(() => client.results(request)[0], `the result of ${content}`, PLENTY_MS);
}

/** Everything but the completion, which is given back. */
async function uploaded(client: ComposerClient, bytes: Uint8Array) {
  const begin = client.begin(bytes);
  await client.send(begin);
  const accepted = await client.reply(begin.id, 'the upload to begin', PLENTY_MS);
  if (accepted.type !== 'image_upload_accepted') throw new Error(JSON.stringify(accepted));
  const { transferId } = accepted;
  for (let seq = 0; seq * 32768 < bytes.length; seq++) {
    const chunk = client.chunk(bytes, transferId, seq);
    await client.send(chunk);
    const reply = await client.reply(chunk.id, `chunk ${seq}`, PLENTY_MS);
    expect(reply.type).toBe('image_upload_chunk_ack');
  }
  return client.complete(transferId);
}
async function sent(client: ComposerClient, bytes: Uint8Array) {
  const complete = await uploaded(client, bytes);
  await client.send(complete);
  return complete;
}
const answerTo = (client: ComposerClient, { id }: { id: string }) =>
  client.reply(id, 'the outcome', PLENTY_MS);
const outcome = async (client: ComposerClient, bytes: Uint8Array) =>
  answerTo(client, await sent(client, bytes));
const heard = (client: ComposerClient, { id }: { id: string }) =>
  client.received.some((message) => 'requestId' in message && message.requestId === id);
const running = (client: ComposerClient, decoder: DecoderProcess) =>
  client.until(() => decoder.lastChildPID, 'the worker', PLENTY_MS);
async function cancelled(client: ComposerClient, transferId: string) {
  const cancel = { ...client.uploadEnvelope(), type: 'image_upload_cancel' as const, transferId };
  await client.send(cancel);
  return client.reply(cancel.id, 'the cancellation', PLENTY_MS);
}

const refusal = (code: string) => ({
  type: 'image_upload_refused',
  operation: 'image_upload_complete',
  code,
});
const logOf = (kind: string) => [
  expect.stringMatching(new RegExp(`^\\[error\\] Image check ended: ${kind} after \\d+ ms$`)),
];

/** Nothing of a refused upload is kept, and the same image goes through once the worker is well. */
async function goesThroughAgain(child: ComposerChild, client: ComposerClient, bytes: Uint8Array) {
  expect(ledgerOf(child).map((row) => row.state)).toEqual(['settled']);
  workerIs(child, imageWorkerCommand());
  expect((await outcome(client, bytes)).type).toBe('image_upload_result');
}

describe('a worker that gives no answer about the image', () => {
  for (const [what, command, kind] of [
    ['does not start', ['/nonexistent/remi-image-worker'], 'failed'],
    ['exits without a word', ['/bin/sh', '-c', 'cat >/dev/null; exit 3'], 'failed'],
    ['prints garbage', ['/bin/sh', '-c', 'cat >/dev/null; echo garbage'], 'protocol'],
    [
      'prints too much',
      ['/bin/sh', '-c', 'cat >/dev/null; head -c 5000 /dev/zero; exec sleep 3600'],
      'protocol',
    ],
  ] as const)
    test(
      `${what}: the image may be sent again`,
      async () => {
        const { child, client } = await connected();
        workerIs(child, command);
        expect(await outcome(client, PNG)).toMatchObject(refusal('integrity'));
        expect(logged).toEqual(logOf(kind));
        await goesThroughAgain(child, client, PNG);
      },
      TIMEOUT,
    );

  test(
    'is busy: the image may be sent again',
    async () => {
      const { child, client } = await connected();
      const decoder = workerIs(child, HANGS);
      const other = new AbortController();
      const occupied = decoder.decode(PNG, 'image/png', { signal: other.signal }).catch(() => {});
      try {
        expect(await outcome(client, PNG)).toMatchObject(refusal('expired'));
      } finally {
        other.abort();
        await occupied;
      }
      expect(logged).toEqual(logOf('busy'));
      await goesThroughAgain(child, client, PNG);
    },
    TIMEOUT,
  );
});

test(
  'the answer comes before the clients stop waiting',
  async () => {
    const { child } = await startedChild();
    expect(Reflect.get(imagesOf(child), 'checkLimitMs')).toBe(MAX_DECODE_MS);
    // The cleanup that may follow is tried for half a second.
    expect(MAX_DECODE_MS + 500).toBeLessThan(CLIENT_WAIT_MS);
  },
  TIMEOUT,
);

test(
  'an answer and a message go through while a worker hangs and another image waits',
  async () => {
    const { child, client } = await connected();
    const decoder = workerIs(child, HANGS);
    const waiting = [await sent(client, PNG), await sent(client, JPEG)];
    await running(client, decoder);

    await child.command('hold');
    const session = child.launched.registry.getSession(child.sessionId);
    const [question] = [...(session?.currentQuestions.values() ?? [])];
    if (!question) throw new Error('No question');
    const answer = {
      type: 'answer' as const,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId: child.sessionId,
      questionId: question.id,
      answer: question.options?.[0]?.value ?? 'yes',
    };
    await client.send(answer);
    expect(await client.reply(answer.id, 'the answer result', PLENTY_MS)).toMatchObject({
      outcome: 'delivered',
    });
    expect(await submitted(client, 'meanwhile')).toMatchObject({ outcome: 'accepted' });
    expect(waiting.map((each) => heard(client, each))).toEqual([false, false]);
    // Only this ends the worker.
    for (const { transferId } of waiting)
      expect(await cancelled(client, transferId)).toMatchObject({ outcome: 'cancelled' });
  },
  TIMEOUT,
);

test(
  'images whose time is up are answered while the first worker is still being ended',
  async () => {
    const { child, client } = await connected();
    const { promise: gone, resolve: release } = Promise.withResolvers<void>();
    let started = 0;
    // The system takes its time to end the worker, until the test says that it is gone.
    class SlowToEnd extends DecoderProcess {
      override async decode(
        ...input: Parameters<DecoderProcess['decode']>
      ): Promise<DecodedPixels> {
        started += 1;
        try {
          return await super.decode(...input);
        } finally {
          await gone;
        }
      }
    }
    try {
      const first = await uploaded(client, PNG);
      const second = await uploaded(client, JPEG);
      workerIs(child, HANGS, SlowToEnd);
      {
        using deadlines = heldDeadlines(child);
        await client.send(first);
        await client.until(() => started === 1, 'the worker', PLENTY_MS);
        await client.send(second);
        await client.until(() => stateOf(child, second.transferId) === 'checking', 'it', PLENTY_MS);
        deadlines.timeIsUp();
        expect(await answerTo(client, first)).toMatchObject(refusal('expired'));
        expect(await answerTo(client, second)).toMatchObject(refusal('expired'));
      }
      expect(logged).toEqual([...logOf('expired'), ...logOf('expired')]);
      expect(started).toBe(1);

      // The next image waits for that worker, and so does the end of the service.
      const third = await sent(client, PNG);
      expect(await submitted(client, 'meanwhile')).toMatchObject({ outcome: 'accepted' });
      expect(started).toBe(1);
      expect(heard(client, third)).toBe(false);
      let closed = false;
      const closing = imagesOf(child)
        .close()
        .then((settled) => {
          closed = true;
          return settled;
        });
      expect(await answerTo(client, third)).toMatchObject(refusal('unavailable'));
      await submitted(client, 'still here');
      expect(closed).toBe(false);
      release();
      expect(await closing).toBe(true);
      expect(started).toBe(1);
    } finally {
      release();
    }
  },
  TIMEOUT,
);

test(
  'an image waits for the worker before it, and then goes through',
  async () => {
    const { child, client } = await connected();
    const decoder = workerIs(child, HANGS);
    const first = await sent(client, PNG);
    await running(client, decoder);
    const second = await sent(client, PNG);
    // The worker of the first one hangs until it is cancelled. The second one gets a real worker.
    Reflect.set(decoder, 'command', imageWorkerCommand());
    expect(await cancelled(client, first.transferId)).toMatchObject({ outcome: 'cancelled' });
    expect((await answerTo(client, second)).type).toBe('image_upload_result');
  },
  TIMEOUT,
);

test(
  'the time covers the read back too',
  async () => {
    const { child, client } = await connected();
    // No image at all: read to its end, it would be refused as one.
    const complete = await uploaded(client, Buffer.alloc(64 * 32768, 7));
    using _ = heldDeadlines(child, true);
    await client.send(complete);
    expect(await answerTo(client, complete)).toMatchObject(refusal('expired'));
    expect(logged).toEqual(logOf('expired'));
  },
  TIMEOUT,
);

/**
 * What a worker that is not yet gone does: from the start of the decode another process holds the lock
 * of the upload, by the same open file. `afterFirst` runs when the first cleanup has failed, and by
 * default ends that process. The decoder says that it is done when `gone` says so.
 */
function heldByAnother(
  child: ComposerChild,
  command: readonly string[],
  afterFirst?: (end: () => Promise<unknown>) => Promise<unknown>,
  gone: Promise<void> = Promise.resolve(),
) {
  const images = imagesOf(child);
  const { ops } = Reflect.get(images, 'storage') as { ops: { lock: (fd: number) => number } };
  const { lock } = ops;
  let descriptor: number | undefined;
  let holder: Bun.Subprocess | undefined;
  ops.lock = (fd) => {
    descriptor = fd;
    return lock(fd);
  };
  class Held extends DecoderProcess {
    override async decode(...input: Parameters<DecoderProcess['decode']>): Promise<DecodedPixels> {
      ops.lock = lock;
      if (descriptor === undefined) throw new Error('No lock');
      holder = Bun.spawn(['/bin/sh', '-c', 'exec sleep 3600'], {
        stdio: ['ignore', 'ignore', 'ignore', descriptor],
      });
      try {
        return await super.decode(...input);
      } finally {
        await gone;
      }
    }
  }
  const decoder = workerIs(child, command, Held);
  const end = async () => {
    holder?.kill('SIGKILL');
    await holder?.exited;
  };
  const retire = (Reflect.get(images, 'retire') as (...input: unknown[]) => Promise<void>).bind(
    images,
  );
  const failures: unknown[] = [];
  Reflect.set(images, 'retire', async (...input: unknown[]) => {
    try {
      await retire(...input);
    } catch (error) {
      failures.push(error);
      if (failures.length === 1) await (afterFirst ? afterFirst(end) : end());
      throw error;
    }
  });
  return { decoder, failures, end };
}
const stateOf = (child: ComposerChild, transferId: string) =>
  (Reflect.get(imagesOf(child), 'transfers') as Map<string, { state: string }>).get(transferId)
    ?.state;

test(
  'a cleanup that another process holds up is tried again before the answer',
  async () => {
    const { child, client } = await connected();
    const { failures } = heldByAnother(child, ['/nonexistent/remi-image-worker']);
    const complete = await sent(client, PNG);
    expect(await answerTo(client, complete)).toMatchObject(refusal('integrity'));
    expect(failures.length).toBeGreaterThan(0);
    await goesThroughAgain(child, client, PNG);
  },
  TIMEOUT,
);

test(
  'a cancellation during the check is recorded and answered as one, also when its cleanup is held up',
  async () => {
    const { child, client } = await connected();
    const { decoder, failures } = heldByAnother(child, HANGS);
    const complete = await sent(client, PNG);
    await running(client, decoder);
    const { transferId } = complete;
    const done = { type: 'image_upload_cancel_result', outcome: 'cancelled' };
    expect(await cancelled(client, transferId)).toMatchObject(done);
    expect(failures.length).toBeGreaterThan(0);
    expect(stateOf(child, transferId)).toBe('cancelled');
    expect(await answerTo(client, complete)).toMatchObject(refusal('unavailable'));
    expect(await cancelled(client, transferId)).toMatchObject(done);
    await goesThroughAgain(child, client, PNG);
  },
  TIMEOUT,
);

const ledgerOf = (child: ComposerChild) =>
  new Reservations(
    join(resolve(String(Reflect.get(imagesOf(child), 'workerCwd')), '..'), 'ledger'),
  ).inspect();

describe('the end of the service', () => {
  test(
    'settles an upload whose lock came free only with the end of the worker',
    async () => {
      const { child, client } = await connected();
      const { promise: gone, resolve: release } = Promise.withResolvers<void>();
      const { decoder, failures, end } = heldByAnother(child, HANGS, async () => {}, gone);
      try {
        const complete = await sent(client, PNG);
        await running(client, decoder);
        const closing = imagesOf(child).close();
        // By then the completion has given up its own retries.
        expect(await answerTo(client, complete)).toMatchObject(refusal('unavailable'));
        expect(failures.length).toBeGreaterThan(1);
        expect(ledgerOf(child).map((row) => row.state)).not.toEqual(['settled']);
        await end();
        release();
        expect(await closing).toBe(true);
        expect(ledgerOf(child).map((row) => row.state)).toEqual(['settled']);
      } finally {
        await end();
        release();
      }
    },
    TIMEOUT,
  );

  test(
    'starts no worker for an image that waited',
    async () => {
      const { child, client } = await connected();
      const images = imagesOf(child);
      let started = 0;
      class Counted extends DecoderProcess {
        override decode(...input: Parameters<DecoderProcess['decode']>): Promise<DecodedPixels> {
          started += 1;
          return super.decode(...input);
        }
      }
      workerIs(child, HANGS, Counted);
      const first = await sent(client, PNG);
      await client.until(() => started === 1, 'the worker', PLENTY_MS);
      const second = await uploaded(client, PNG);
      const tail = Reflect.get(images, 'decodeTail');
      await client.send(second);
      await client.until(() => Reflect.get(images, 'decodeTail') !== tail, 'its turn', PLENTY_MS);
      const retire = (Reflect.get(images, 'retire') as (...input: unknown[]) => Promise<void>).bind(
        images,
      );
      let calls = 0;
      Reflect.set(images, 'retire', async (...input: unknown[]) => {
        calls += 1;
        const only = calls === 1;
        await retire(...input);
        // The service is still at the first upload when the second one has its turn.
        if (only)
          await client.until(() => started > 1 || heard(client, second), 'the turn', PLENTY_MS);
      });
      expect(await images.close()).toBe(true);
      expect(started).toBe(1);
      for (const each of [first, second])
        expect(await answerTo(client, each)).toMatchObject(refusal('unavailable'));
    },
    TIMEOUT,
  );

  test(
    'is not followed by a cancellation that waited',
    async () => {
      const { child, client } = await connected();
      const images = imagesOf(child);
      const { promise: gone, resolve: release } = Promise.withResolvers<void>();
      let closing: Promise<boolean> | undefined;
      const { decoder, end } = heldByAnother(
        child,
        HANGS,
        async (free) => {
          await free();
          closing = images.close();
          const debt = Reflect.get(images, 'debt') as Set<unknown>;
          await client.until(() => debt.size === 0, 'the row to be settled', PLENTY_MS);
        },
        gone,
      );
      try {
        const { transferId } = await sent(client, PNG);
        await running(client, decoder);
        // The storage is still open: the worker is not gone.
        expect(await cancelled(client, transferId)).toMatchObject({
          type: 'image_upload_refused',
          operation: 'image_upload_cancel',
          code: 'unavailable',
        });
        release();
        expect(await closing).toBe(true);
      } finally {
        await end();
        release();
      }
    },
    TIMEOUT,
  );
});

for (const [who, attached, code] of [
  ['its sender', true, 'expired'],
  ['nobody who left the session', false, 'unavailable'],
] as const)
  test(
    `an upload that expires during the check says so to ${who}`,
    async () => {
      const { child, client } = await connected();
      const decoder = workerIs(child, HANGS);
      const complete = await sent(client, PNG);
      await running(client, decoder);
      const [connection] = [...child.adapter.directConnections()];
      if (!connection) throw new Error('No connection');
      if (!attached) child.launched.registry.detachConnection(connection.id);
      const transfers = Reflect.get(imagesOf(child), 'transfers') as Map<
        string,
        { idleUntil: number }
      >;
      const record = transfers.get(complete.transferId);
      if (!record) throw new Error('No transfer');
      record.idleUntil = 0;
      await imagesOf(child).maintain();
      expect(await answerTo(client, complete)).toMatchObject(refusal(code));
    },
    TIMEOUT,
  );

for (const [name, bytes] of [
  ['PNG', PNG],
  ['JPEG', SMALL_JPEG],
] as const)
  test(
    `a real ${name} goes through while the worker is slower than 5 seconds`,
    async () => {
      const { child, client } = await connected();
      const decoder = workerIs(child, [
        '/bin/sh',
        '-c',
        'sleep 5.2; exec "$@"',
        'slowed',
        ...imageWorkerCommand(),
      ]);
      expect((await outcome(client, bytes)).type).toBe('image_upload_result');
      expect(decoder.lastChildExit?.elapsedMs).toBeGreaterThan(5000);
      expect(logged).toEqual([]);
    },
    TIMEOUT,
  );

test(
  'an image that the worker refuses is still called unreadable',
  async () => {
    const { client } = await connected();
    const broken = Buffer.from(PNG);
    // The checksum of the header: only the real decoder sees it.
    broken.writeUInt8(broken.readUInt8(29) ^ 1, 29);
    expect(await outcome(client, broken)).toMatchObject(refusal('decode_failed'));
    expect(logged).toEqual(logOf('refused'));
  },
  TIMEOUT,
);
