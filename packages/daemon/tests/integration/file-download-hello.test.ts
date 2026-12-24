/** Shipping session daemon over signed WSS, with faults at the file capability boundary. */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { until } from '../helpers/browser-link-service-fixture';
import { fileDownloadCliFixture } from '../helpers/file-download-cli-fixture';
import { grantLockProcess } from '../helpers/grant-lock-process';

type Fixture = Awaited<ReturnType<typeof fileDownloadCliFixture>>;
async function withReadyDownload(run: (f: Fixture) => Promise<void>) {
  const f = await fileDownloadCliFixture({
    command: [
      process.execPath,
      '--no-env-file',
      '--preload',
      resolve(import.meta.dir, '../helpers/file-download-hello-observer.ts'),
      resolve(import.meta.dir, '../../src/entry.ts'),
    ],
  });
  try {
    if (f.port >= 18765 && f.port <= 18785) throw new Error('Reserved test port');
    const warm = await f.peer();
    await until(
      () => warm.hello().capabilities?.includes('file_download') === true,
      'download readiness',
    );
    await run(f);
  } finally {
    await f.close();
  }
}

async function withBusyGrant(f: Fixture, run: (release: () => Promise<void>) => Promise<void>) {
  const holder = await grantLockProcess(f.files.home);
  let held = false;
  const release = async () => {
    if (held) {
      await holder.release();
      held = false;
    }
  };
  try {
    await holder.lock();
    held = true;
    await run(release);
  } finally {
    await release();
    await holder.close();
  }
}

test('a busy download grant preserves the first hello and publishes readiness after release', async () => {
  await withReadyDownload((f) =>
    withBusyGrant(f, async (release) => {
      writeFileSync(join(f.files.home, 'download-hello-probe'), 'busy');
      const peer = await f.peer();
      const live = '00000000-0000-4000-8000-000000000011';
      await until(() => peer.received.some((m) => m.id === live), 'live attachment update');
      const first = peer.received.findIndex((m) => m.type === 'hello_ack');
      expect(first).toBeLessThan(peer.received.findIndex((m) => m.id === live));
      expect(peer.received[first]).toMatchObject({ type: 'hello_ack', attachState: 'attached' });
      expect(peer.hello().capabilities).not.toContain('file_download');
      await release();
      await until(
        () => peer.hello().capabilities?.includes('file_download') === true,
        'recovered capability',
      );
      expect(peer.received.filter((m) => m.type === 'hello_ack')).toHaveLength(2);
    }),
  );
}, 30_000);

test('a question resolved just after attach is never reopened by a late pending snapshot', async () => {
  await withReadyDownload((f) =>
    withBusyGrant(f, async () => {
      writeFileSync(join(f.files.home, 'download-hello-probe'), 'question');
      const peer = await f.peer();
      const id = '00000000-0000-4000-8000-000000000012';
      await until(
        () =>
          peer.received.some((m) => m.type === 'question' && m.question.id === id) &&
          peer.received.some((m) => m.type === 'question_resolved' && m.questionId === id),
        'the pending question and its resolution',
      );
      const events = peer.received.filter(
        (m) =>
          (m.type === 'question' && m.question.id === id) ||
          (m.type === 'question_resolved' && m.questionId === id),
      );
      expect(events.map((m) => m.type)).toEqual(['question', 'question_resolved']);
    }),
  );
}, 30_000);

test('an unreadable file capability store still lets the admitted client receive hello', async () => {
  await withReadyDownload(async (f) => {
    const marker = join(f.files.home, 'download-hello-probe');
    writeFileSync(marker, 'unreadable');
    const peer = await f.peer();
    expect(existsSync(`${marker}.damaged`)).toBe(true);
    expect(peer.hello().attachState).toBe('attached');
    expect(peer.hello().capabilities).not.toContain('file_download');
  });
}, 30_000);
