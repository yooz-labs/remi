/** One record per artifact, whichever of the two image paths takes it (ADR 0053). */
import { afterEach, expect, test } from 'bun:test';
import { renameSync } from 'node:fs';
import type { ImageInsertResult, ImageUploadResult } from '@remi/shared';
import {
  type ComposerClient,
  JPEG,
  PNG,
  connectDirect,
  newDevice,
} from '../helpers/composer-client.ts';
import { type ComposerFixture, startComposerFixture } from '../helpers/composer-fixture.ts';

const TIMEOUT = 30_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
}, TIMEOUT);

/** A Claude session whose composer queues, so that a queued send can hold an image. */
async function start() {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'direct',
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
    queueAttachments: true,
  });
  fixture = running;
  const child = running.child('claude');
  const connect = () => connectDirect(running, child, { device });
  const client = await connect();
  const { images } = child;
  if (!images) throw new Error('No image service');
  return { child, images, connect, client };
}

async function insert(client: ComposerClient, artifactId: string): Promise<ImageInsertResult> {
  const id = crypto.randomUUID();
  await client.send({
    type: 'image_insert_request',
    id,
    timestamp: new Date().toISOString(),
    sessionId: client.child.sessionId,
    binding: {
      harness: 'claude',
      harnessSessionId: client.child.binding().harnessSessionId ?? '',
    },
    artifactId,
  });
  const result = await client.reply(id, 'the insertion result');
  if (result.type !== 'image_insert_result') throw new Error(JSON.stringify(result));
  return result;
}
const submit = (client: ComposerClient, ...staged: ImageUploadResult[]) =>
  client.submit(
    client.request('look', { attachments: staged.map(({ artifactId }) => artifactId) }),
  );
const lost = { outcome: 'refused', code: 'attachment_unavailable' };
/** How often an image file is named in what the program was sent. */
const references = async (client: ComposerClient) =>
  ((await client.child.written()).match(/@"/g) ?? []).length;

test(
  'an inserted image cannot be submitted, and a submitted one cannot be inserted',
  async () => {
    const { client, child } = await start();
    const [first, second] = [await client.upload(PNG), await client.upload(JPEG)];
    expect(await insert(client, first.artifactId)).toMatchObject({ outcome: 'inserted' });
    expect(await submit(client, first)).toMatchObject(lost);
    expect(await references(client)).toBe(1);

    await child.launched.type('\x03');
    expect(await submit(client, second)).toMatchObject({ outcome: 'accepted' });
    expect(await insert(client, second.artifactId)).toMatchObject({
      outcome: 'refused',
      code: 'conflict',
    });
    expect(await references(client)).toBe(2);
  },
  TIMEOUT,
);

test(
  'an image that a queued message holds is busy for an insertion, and is sent once',
  async () => {
    const { client, child } = await start();
    const staged = await client.upload(PNG);
    await child.command('busy');
    expect(await submit(client, staged)).toMatchObject({ delivery: 'queued' });
    expect(await insert(client, staged.artifactId)).toMatchObject({
      outcome: 'refused',
      code: 'busy',
    });
    expect(await submit(client, staged)).toMatchObject(lost);
    expect(await references(client)).toBe(0);
    await child.command('idle');
    await client.until(() => child.launched.bytes().endsWith('\r'), 'the queued message');
    expect(await references(client)).toBe(1);
    expect(await insert(client, staged.artifactId)).toMatchObject({ code: 'conflict' });
  },
  TIMEOUT,
);

test(
  'waiting does not extend an expiry',
  async () => {
    const { client, child, images } = await start();
    const staged = await client.upload(PNG);
    await child.command('busy');
    const request = client.request('look', { attachments: [staged.artifactId] });
    expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
    const { transfers } = images as unknown as {
      transfers: Map<string, { artifact?: { until: number } }>;
    };
    const artifact = transfers.get(staged.transferId)?.artifact;
    if (!artifact) throw new Error('No artifact');
    artifact.until = performance.now() - 1;
    await child.command('idle');
    expect(await client.result(request, 1)).toMatchObject(lost);
    expect(await child.written()).toBe('');
  },
  TIMEOUT,
);

test(
  'a closed connection drops its queued message and gives its image back to nobody',
  async () => {
    const { client, child, connect } = await start();
    const staged = await client.upload(PNG);
    await child.command('busy');
    expect(await submit(client, staged)).toMatchObject({ delivery: 'queued' });
    client.close();
    await client.until(() => child.adapter.connectionCount === 0, 'the close');
    const again = await connect();
    expect(await submit(again, staged)).toMatchObject(lost);
    await child.command('idle');
    await Bun.sleep(400);
    expect(await child.written()).toBe('');
  },
  TIMEOUT,
);

test(
  'a file that moved takes the whole message with it, and no other image is used up',
  async () => {
    const { client, child, images } = await start();
    const [moved, kept] = [await client.upload(PNG), await client.upload(JPEG)];
    const { harnessSessionId } = child.binding();
    const [connection] = child.adapter.directConnections();
    const lease = images.prepareInsertion(
      connection?.id ?? '',
      child.sessionId,
      { harness: 'claude', harnessSessionId: harnessSessionId ?? '' },
      moved.artifactId,
    );
    const file = lease.referencePath();
    lease.release();
    await child.command('busy');
    const attachments = [kept.artifactId, moved.artifactId];
    const request = client.request('look', { attachments });
    expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
    renameSync(file, `${file}.moved`);
    await child.command('idle');
    expect(await client.result(request, 1)).toMatchObject(lost);
    expect(await child.written()).toBe('');
    expect(await submit(client, moved)).toMatchObject(lost);
    expect(await submit(client, kept)).toMatchObject({ outcome: 'accepted' });
  },
  TIMEOUT,
);

test(
  'a connection has only what it uploaded itself, also for the same device',
  async () => {
    const { client, connect } = await start();
    const staged = await client.upload(PNG);
    const other = await connect();
    expect(await submit(other, staged)).toMatchObject(lost);
    expect(await submit(client, staged)).toMatchObject({ outcome: 'accepted' });
  },
  TIMEOUT,
);

test(
  'legacy image insertion resets an empty shell box before writing the reference',
  async () => {
    const { child, client } = await start();
    const staged = await client.upload(PNG);
    await child.launched.type('!ls\x15');
    expect(await insert(client, staged.artifactId)).toMatchObject({ outcome: 'inserted' });
    expect(await child.written()).toMatch(/^!ls\x15\x7f @"[^"\r\n]+" $/u);
  },
  TIMEOUT,
);
