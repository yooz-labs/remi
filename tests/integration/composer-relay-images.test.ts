/** Staged images over the relay (ADR 0053), with the real hub, child proxy and source Worker. */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { relayV2 } from '@remi/shared';
import {
  type ComposerClient,
  JPEG,
  PNG,
  type RelayChannel,
  connectDirect,
  connectRelay,
  digest,
  newDevice,
} from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';

const TIMEOUT = 90_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
}, TIMEOUT);

async function start(options: Partial<ComposerFixtureOptions> = {}) {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'relay',
    harnesses: ['claude'],
    devices: [device.publicKeyRaw],
    ...options,
  });
  fixture = running;
  const child = running.children[0];
  if (!child) throw new Error('No session');
  return { running, device, child };
}
async function connected(options: Partial<ComposerFixtureOptions> = {}) {
  const started = await start(options);
  const channel = await connectRelay(started.running, started.device);
  return { ...started, channel, client: await channel.open(started.child) };
}

/** The files that reached the harness, in order. */
async function files(child: ComposerChild): Promise<string[]> {
  if (child.harness === 'codex')
    return child
      .turns()
      .flatMap(({ input }) => input as Array<{ path?: string }>)
      .flatMap(({ path }) => path ?? []);
  return [...(await child.written()).matchAll(/ @"([^"]+)" /g)].map(([, file]) => file ?? '');
}
const submit = (client: ComposerClient, artifactId: string) =>
  client.submit(client.request('look', { attachments: [artifactId] }));
const lost = { outcome: 'refused', code: 'attachment_unavailable' };

/** Whether `frame` holds 32 bytes in a row of `secret`. */
function holdsRun(frame: Uint8Array, secret: Uint8Array): boolean {
  const text = Buffer.from(frame).toString('latin1');
  const whole = Buffer.from(secret).toString('latin1');
  const runs = new Set<string>();
  for (let at = 0; at + 32 <= whole.length; at++) runs.add(whole.slice(at, at + 32));
  for (let at = 0; at + 32 <= text.length; at++) if (runs.has(text.slice(at, at + 32))) return true;
  return false;
}

for (const harness of ['claude', 'codex'] as const)
  test(
    `one PNG and one JPEG reach ${harness} once, and the Worker carries only ciphertext`,
    async () => {
      const { running, child, channel, client } = await connected({ harnesses: [harness] });
      for (const image of [PNG, JPEG]) {
        const staged = await client.upload(image);
        expect(staged.digest).toBe(digest(image));
        const request = client.request('look', { attachments: [staged.artifactId] });
        expect(await client.submit(request)).toMatchObject({ outcome: 'accepted' });
        expect(client.results(request)).toHaveLength(1);
        await child.launched.took('look');
      }
      const sent = await files(child);
      expect(sent.map((file) => digest(readFileSync(file)))).toEqual([digest(PNG), digest(JPEG)]);

      // Both directions, as the Worker got and sent them.
      expect(channel.frames.length).toBeGreaterThan(10);
      expect(Math.max(...channel.frames.map(({ length }) => length))).toBeLessThanOrEqual(
        relayV2.MAX_FRAME,
      );
      for (const image of [PNG, JPEG])
        for (let at = 0; at < image.length; at += 32768) {
          const chunk = image.subarray(at, at + 32768);
          const spelled = Buffer.from(chunk.toString('base64url'));
          for (const secret of [chunk, spelled])
            expect(channel.frames.some((frame) => holdsRun(frame, secret))).toBe(false);
        }
      // The hub logs none of it, and the only copies on disk are the staged ones.
      expect(running.hubLog.join('\n')).not.toContain(PNG.toString('base64url').slice(0, 32));
      const copies = (readdirSync(running.state, { recursive: true }) as string[])
        .map((name) => join(running.state, name))
        .filter((name) => statSync(name).isFile() && statSync(name).size >= PNG.length)
        .filter((name) => readFileSync(name).includes(PNG.subarray(0, 64)));
      expect(copies).toEqual(sent.slice(0, 1));
    },
    TIMEOUT,
  );

describe('authority that ends', () => {
  const ends = {
    'the grant': (running: ComposerFixture) => running.revoke(),
    'the enrollment': (running: ComposerFixture) => running.unenroll(),
  };
  for (const [what, end] of Object.entries(ends)) {
    test(
      `${what} during the upload`,
      async () => {
        const it = await connected();
        const { running, client } = it;
        await expect(
          Promise.race([
            client.upload(JPEG, (seq) => seq === 0 && end(running)),
            client
              .until(() => client.closed, 'the end')
              .then(() => {
                throw new Error('ended');
              }),
          ]),
        ).rejects.toThrow();
        await client.until(() => client.closed, 'the channel to end');
        await expectNothingUsable(it);
      },
      TIMEOUT,
    );

    test(
      `${what} after staging`,
      async () => {
        const it = await connected();
        const { running, child, client } = it;
        const { artifactId } = await client.upload(PNG);
        end(running);
        await client.send(client.request('look', { attachments: [artifactId] }));
        await client.until(() => client.closed, 'the channel to end');
        await expectNothingUsable(it, artifactId);
        expect(await child.written()).toBe('');
      },
      TIMEOUT,
    );

    test(
      `${what} between the paste and the Enter`,
      async () => {
        const it = await connected();
        const { running, child, client } = it;
        const { artifactId } = await client.upload(PNG);
        child.launched.beforeEnter(() => end(running));
        await client.send(client.request('look', { attachments: [artifactId] }));
        await client.until(() => child.results[0], 'the outcome');
        expect(child.results[0]).toMatchObject({ outcome: 'uncertain', code: 'partial_input' });
        const bytes = await child.written();
        expect(bytes).toContain('look @"');
        expect(bytes).not.toContain('\r');
        await expectNothingUsable(it, artifactId);
      },
      TIMEOUT,
    );
  }

  /** Not even the same device, granted again, can use what it had uploaded. */
  async function expectNothingUsable(
    { running, device, child }: Awaited<ReturnType<typeof start>>,
    artifactId?: string,
  ) {
    await running.regrant();
    const before = await child.written();
    const again = await (await connectRelay(running, device)).open(child);
    const { transfers } = child.images as unknown as { transfers: Map<string, unknown> };
    for (const transferId of transfers.keys()) {
      const complete = {
        ...again.uploadEnvelope(),
        type: 'image_upload_complete' as const,
        transferId,
      };
      await again.send(complete);
      expect(await again.reply(complete.id, 'the refusal')).toMatchObject({
        type: 'image_upload_refused',
        code: 'unavailable',
      });
    }
    if (artifactId) expect(await submit(again, artifactId)).toMatchObject({ outcome: 'refused' });
    expect(await child.written()).toBe(before);
  }
});

test(
  'the child is lost during an upload: the channel ends, and nothing old works on the next one',
  async () => {
    const { running, device, child, channel, client } = await connected();
    const { artifactId } = await client.upload(PNG);
    const begin = client.begin(JPEG);
    await client.send(begin);
    const accepted = await client.reply(begin.id, 'the upload to begin');
    if (accepted.type !== 'image_upload_accepted') throw new Error('Not accepted');
    await child.command('close-child');
    await client.until(() => channel.ended, 'the machine channel to end');

    const again = await (await connectRelay(running, device)).open(child);
    const complete = {
      ...again.uploadEnvelope(),
      type: 'image_upload_complete' as const,
      transferId: accepted.transferId,
    };
    await again.send(complete);
    expect(await again.reply(complete.id, 'the refusal')).toMatchObject({
      type: 'image_upload_refused',
      code: 'unavailable',
    });
    expect(await submit(again, artifactId)).toMatchObject(lost);
    expect(await child.written()).toBe('');
  },
  TIMEOUT,
);

test(
  'an image belongs to its own connection: Direct and relay do not share it',
  async () => {
    const { running, device, child, client } = await connected();
    const direct = await connectDirect(running, child, { device });
    const onDirect = await direct.upload(PNG);
    const onRelay = await client.upload(JPEG);
    expect(await submit(client, onDirect.artifactId)).toMatchObject(lost);
    expect(await submit(direct, onRelay.artifactId)).toMatchObject(lost);
    expect(await child.written()).toBe('');
    expect(await submit(client, onRelay.artifactId)).toMatchObject({ outcome: 'accepted' });
  },
  TIMEOUT,
);

/** A valid PNG of random pixels, stored and not compressed, just below the 10 MiB limit. */
function largePng(): Buffer {
  const [width, height] = [1860, 1878];
  const rows = Buffer.allocUnsafe((1 + width * 3) * height);
  for (let at = 0; at < rows.length; at += 65536)
    crypto.getRandomValues(rows.subarray(at, Math.min(rows.length, at + 65536)));
  for (let row = 0; row < height; row++) rows[row * (1 + width * 3)] = 0;
  const part = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    PNG.subarray(0, 8),
    part('IHDR', header),
    part('IDAT', deflateSync(rows, { level: 0 })),
    part('IEND', Buffer.alloc(0)),
  ]);
}

test(
  'an answer and a message go through while the largest image uploads',
  async () => {
    const { child, client } = await connected();
    const image = largePng();
    expect(image.length).toBeGreaterThan(10_480_000);
    expect(image.length).toBeLessThanOrEqual(10_485_760);
    let acknowledged = 0;
    const upload = client.upload(image, (seq) => {
      acknowledged = seq + 1;
    });
    await client.until(() => acknowledged >= 5, 'the first chunks');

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
      type: 'answer_result',
      outcome: 'delivered',
    });
    expect(await client.submit(client.request('meanwhile'))).toMatchObject({
      outcome: 'accepted',
    });
    expect(acknowledged).toBeLessThan(320);
    const staged = await upload;
    expect(acknowledged).toBe(320);
    expect(staged.byteLength).toBe(image.length);
  },
  TIMEOUT,
);

describe('who may not upload', () => {
  test(
    'a device enrolled for notifications only',
    async () => {
      const { running, device, child } = await start({ notificationOnly: true });
      const channel = await connectRelay(running, device, { hello: false });
      const begin = {
        type: 'image_upload_begin',
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: child.sessionId,
        binding: child.binding(),
        mediaType: 'image/png',
        byteLength: PNG.length,
        digest: digest(PNG),
      };
      await channel.raw(JSON.stringify(begin));
      await waitForEnd(channel);
      expect(child.requests.uploads).toBe(0);
    },
    TIMEOUT,
  );

  for (const nativeImages of [false, true])
    test(
      `a native caller ${nativeImages ? 'may, once' : 'may not, unless'} the owner turned it on`,
      async () => {
        const { running, device, child } = await start({ nativeImages });
        const clientCapabilities = ['native_image_ingress'];
        const channel = await connectRelay(running, device, { clientCapabilities });
        const client = await channel.open(child);
        expect(client.ack?.composer).toEqual({ input: true, attachments: nativeImages });
        if (nativeImages) {
          const { artifactId } = await client.upload(PNG);
          expect(await submit(client, artifactId)).toMatchObject({ outcome: 'accepted' });
          return;
        }
        const begin = client.begin(PNG);
        await client.send(begin);
        expect(await client.reply(begin.id, 'the refusal')).toMatchObject({
          type: 'image_upload_refused',
          code: 'unavailable',
        });
        expect(child.requests.uploads).toBe(0);
        // Text needs no such permission.
        expect(await client.submit(client.request('text'))).toMatchObject({ outcome: 'accepted' });
      },
      TIMEOUT,
    );
});

async function waitForEnd(channel: RelayChannel) {
  const deadline = Date.now() + 8000;
  while (!channel.ended) {
    if (Date.now() > deadline) throw new Error('The channel is still open');
    await Bun.sleep(5);
  }
}

describe('a bad upload frame never reaches storage', () => {
  const stored = (running: ComposerFixture) =>
    readdirSync(join(running.state, 'image-staging', 'scratch')).filter((name) =>
      /\.(png|jpg)$/.test(name),
    );

  test(
    'one that can be answered is refused by the child',
    async () => {
      const { running, child, client } = await connected();
      const begin = client.begin(PNG);
      await client.raw(JSON.stringify({ ...begin, byteLength: 10_485_761 }));
      expect(await client.reply(begin.id, 'the refusal')).toMatchObject({
        type: 'image_upload_refused',
        code: 'malformed',
      });
      expect(child.requests.uploads).toBe(1);
      expect(stored(running)).toEqual([]);
      expect(client.closed).toBe(false);
    },
    TIMEOUT,
  );

  for (const [what, spoil] of [
    [
      'a duplicate member',
      (text: string) => text.replace('"byteLength"', '"byteLength":1,"byteLength"'),
    ],
    ['too many bytes', (text: string) => text + ' '.repeat(65537 - text.length)],
    [
      'a reversed direction',
      (text: string) => text.replace('image_upload_begin', 'image_upload_accepted'),
    ],
  ] as const)
    test(
      `${what} ends the channel at the hub`,
      async () => {
        const { running, child, channel, client } = await connected();
        await client.raw(spoil(JSON.stringify(client.begin(PNG))));
        await waitForEnd(channel);
        expect(child.requests.uploads).toBe(0);
        expect(stored(running)).toEqual([]);
      },
      TIMEOUT,
    );
});
