/**
 * #1993: what a person is told when the image check of the host does not finish.
 *
 * The real service, wire and `DecoderProcess`. Only the command of the worker is another one, so that
 * a slow or a broken worker does not depend on the load of the computer.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import type { ProtocolMessage } from '@remi/shared';
import { __resetLoggerForTests, configureLogger, setWrapperMode } from '../../src/cli/logger.ts';
import { DecoderProcess } from '../../src/tunnel/image-process.ts';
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

const TIMEOUT = 90_000;
/** `REQUEST_TIMEOUT_MS` on web and `ImageUploadFlow.operationTimeout` in the native apps. */
const CLIENT_WAIT_MS = 15_000;
/** 32 by 32 pixels: its check costs little more than the start of the worker. */
const SMALL_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2MBERISGBUYLxoaL2NCOEJjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY//AABEIACAAIAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOTjg9q9hzM6cyzHB7Vi5nfTmWo4PasnM76cyzHB7Vk5nfTmVY4PatnM+GpzLUcHtWLmd9OZajg9qyczvpzLMcHtWTmd9OZVjg9q2cz4WnMtRwe1YuZ305lmOD2rJzO+nMtRwe1ZOZ305lWOD2rZzPhacy1HB7Vk5nfTmWY4PasXM76cy1HB7Vk5noU5n//Z',
  'base64',
);
const HANGS = ['/bin/sh', '-c', 'exec sleep 60'];

let fixture: ComposerFixture | undefined;
let logged: string[] = [];
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
  __resetLoggerForTests();
}, TIMEOUT);

async function connected() {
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
  return { child, client: await connectDirect(running, child, { device }) };
}

function workerIs(child: ComposerChild, command: readonly string[]): DecoderProcess {
  const cwd = Reflect.get(child.images ?? {}, 'workerCwd');
  if (typeof cwd !== 'string') throw new Error('No image service');
  const decoder = new DecoderProcess(command, cwd);
  Reflect.set(child.images ?? {}, 'decoder', decoder);
  return decoder;
}

/** Sends the whole image, and gives what the host says to its completion. */
async function sent(client: ComposerClient, bytes: Uint8Array) {
  const transferId = await client.accepted(bytes);
  for (let seq = 0; seq * 32768 < bytes.length; seq++) {
    const chunk = client.chunk(bytes, transferId, seq);
    await client.send(chunk);
    expect((await client.reply(chunk.id, `chunk ${seq}`)).type).toBe('image_upload_chunk_ack');
  }
  const complete = client.complete(transferId);
  await client.send(complete);
  return complete.id;
}
const outcome = (client: ComposerClient, bytes: Uint8Array) =>
  sent(client, bytes).then((id) => client.reply(id, 'the outcome', CLIENT_WAIT_MS));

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
  const state = resolve(String(Reflect.get(child.images ?? {}, 'workerCwd')), '..');
  const ledger = new Reservations(join(state, 'ledger')).inspect();
  expect(ledger.map((row) => row.state)).toEqual(['settled']);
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
      ['/bin/sh', '-c', 'cat >/dev/null; head -c 5000 /dev/zero; sleep 60'],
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
  'a worker that hangs: every waiting client hears it in time, and an answer and a message go through',
  async () => {
    const { child, client } = await connected();
    const decoder = workerIs(child, HANGS);
    const started = performance.now();
    const waiting = [await sent(client, PNG), await sent(client, JPEG)];
    await client.until(() => decoder.lastChildPID, 'the worker');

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
    expect(await client.reply(answer.id, 'the answer result')).toMatchObject({
      outcome: 'delivered',
    });
    expect(await client.submit(client.request('meanwhile'))).toMatchObject({ outcome: 'accepted' });
    const answered = (message: ProtocolMessage) =>
      'requestId' in message && waiting.includes(String(message.requestId));
    expect(client.received.some(answered)).toBe(false);

    for (const id of waiting)
      expect(await client.reply(id, 'the outcome', CLIENT_WAIT_MS)).toMatchObject(
        refusal('expired'),
      );
    // The second one waited for the first, and still not longer than its client does.
    expect(performance.now() - started).toBeLessThan(CLIENT_WAIT_MS);
    expect(logged).toEqual([...logOf('expired'), ...logOf('expired')]);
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
