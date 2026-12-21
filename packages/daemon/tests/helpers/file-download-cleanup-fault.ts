import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { downloadFixture, until } from './file-download-service-fixture';

const state = (f: Awaited<ReturnType<typeof downloadFixture>>) =>
  (f.service as unknown as { records: Set<{ totalUntil: number; reason: string }> }).records;

async function cleanupFault(receipt: string) {
  const f = await downloadFixture();
  const peer = await f.client();
  const launcher = dirname(f.base.producer.browserPath);
  let safelyDrained = false;
  f.write('sample.bin', Buffer.alloc(10485760, 0x66));
  const work = f.service.handle(peer.id, peer.begin());
  const ledger = join(f.files.home, 'image-staging', 'ledger', 'reservations.json');
  const original = fs.readFileSync(ledger);
  fs.writeFileSync(
    receipt,
    JSON.stringify({
      directory: f.files.directory,
      home: f.files.home,
      pid: process.pid,
      stage: 'allocated',
    }),
    { mode: 0o600 },
  );
  try {
    fs.writeFileSync(ledger, '{ owned unreadable ledger');
    await work;
    await until(
      () => peer.frames.some((frame) => frame.type === 'file_fetch_refused'),
      'cleanup fault refusal',
    );
    assert(
      peer.frames.some(
        (frame) => frame.type === 'file_fetch_refused' && frame.code === 'cleanup_failed',
      ),
      'uncertain preparation is cleanup_failed',
    );
    assert.equal(state(f).size, 1, 'unknown cleanup retains bounded owned record');
    assert.equal(f.service.isAvailable(peer.id), false, 'unknown cleanup poisons admission');
    await f.service.handle(peer.id, peer.begin());
    assert.equal(state(f).size, 1, 'poisoned service cannot create another record');
    assert.equal(await f.service.close(), false, 'unknown cleanup keeps native ownership');
    fs.writeFileSync(ledger, original);
    assert(
      f
        .ledger()
        .inspect()
        .some((row) => row.charge > 0),
      'unknown cleanup remains charged',
    );
    // Exercise the actual helper's uncertain-close path, retaining charged native ownership.
    let closeError: unknown;
    try {
      await f.close();
    } catch (error) {
      closeError = error;
    }
    assert(closeError, 'uncertain helper close reports retained owned debt');
    assert.equal(
      f.base.pty.sessionState,
      'exited',
      'uncertain helper close drains actual consumer',
    );
    assert.equal(
      peer.ws.readyState,
      WebSocket.CLOSED,
      'uncertain helper close drains actual socket',
    );
    assert(!fs.existsSync(launcher), 'uncertain helper close removes launcher after consumer exit');
    assert(fs.existsSync(f.files.home), 'uncertain helper close preserves charged home');
    assert(
      f
        .ledger()
        .inspect()
        .some((row) => row.charge > 0),
      'uncertain helper close preserves charge',
    );
    safelyDrained = true;
    // Only actual process death may release this uncertain live journal owner.
    fs.writeFileSync(
      receipt,
      JSON.stringify({
        directory: f.files.directory,
        home: f.files.home,
        pid: process.pid,
        charged: true,
        close: false,
        safelyDrained,
        launcherRemoved: !fs.existsSync(launcher),
      }),
      { mode: 0o600 },
    );
  } finally {
    fs.writeFileSync(ledger, original);
    await f.service.close();
    if (!safelyDrained) {
      // Diagnostic original/removed-guard failure cleanup; never qualifies the helper assertion.
      f.base.producer.retire();
      peer.ws.close();
      f.base.service.close();
      await f.base.adapter.stop();
      await f.base.pty.close();
      assert.equal(f.base.pty.sessionState, 'exited', 'fault host cat actually ended');
      await f.base.producer.close();
      await f.base.registry.shutdown();
    }
  }
  process.exit(0);
}

const [, , mode, receipt, ...extra] = process.argv;
assert(mode === '--cleanup-fault' && receipt && !extra.length, 'explicit cleanup fault receipt');
await cleanupFault(receipt);
