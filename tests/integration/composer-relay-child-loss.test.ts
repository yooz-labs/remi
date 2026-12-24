/**
 * A relay child that is lost while it holds a composer send (ADR 0053), over the real hub, child
 * proxy and source Worker. Its sequence and receipts die with it, so the machine channel ends and
 * nothing is replayed on the next one.
 */
import { afterEach, expect, test } from 'bun:test';
import { paste } from '../../packages/daemon/tests/composer/fixture.ts';
import { connectRelay, newDevice } from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerFixture,
  type ComposerHarness,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';

import { revokeGrantInProcess } from '../../packages/daemon/tests/helpers/grant-lock-process.ts';

const TIMEOUT = 60_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  const running = fixture;
  fixture = undefined;
  await running?.stop();
}, TIMEOUT);

async function start(harness: ComposerHarness) {
  const device = await newDevice();
  const running = await startComposerFixture({
    mode: 'relay',
    harnesses: [harness],
    devices: [device.publicKeyRaw],
  });
  fixture = running;
  const child = running.child(harness);
  const channel = await connectRelay(running, device);
  const client = await channel.open(child);
  const expectNoReplay = async (bytes: string) => {
    await client.until(() => channel.ended, 'the machine channel to end');
    const next = await connectRelay(running, device);
    const again = await next.open(child);
    await child.command('idle');
    await Bun.sleep(500);
    expect(await child.written()).toBe(bytes);
    expect(again.received.some(({ type }) => type === 'composer_submit_result')).toBe(false);
    return again;
  };
  return { child, client, device, channel, running, expectNoReplay };
}

test(
  'while a message is queued: zero bytes, and its id stays used',
  async () => {
    const { child, client, expectNoReplay } = await start('opencode');
    await child.command('busy');
    const request = client.request('later');
    expect(await client.submit(request)).toMatchObject({ delivery: 'queued' });
    await child.command('close-child');
    const again = await expectNoReplay('');
    expect(await again.submit(again.request('later', { id: request.id }))).toMatchObject({
      outcome: 'refused',
      code: 'conflict',
    });
    expect(await child.written()).toBe('');
  },
  TIMEOUT,
);

test(
  'between the paste and the Enter: no carriage return',
  async () => {
    const { child, client, expectNoReplay } = await start('claude');
    child.launched.beforeEnter(() => child.command('close-child'));
    await client.send(client.request('half'));
    await expectNoReplay(paste('half'));
    expect(child.launched.pty.input.state).toBe('draft');
  },
  TIMEOUT,
);

test(
  'a settled composer request ties the channel to its child as well',
  async () => {
    const { child, client, expectNoReplay } = await start('claude');
    await child.command('hold');
    expect(await client.submit(client.request('no'))).toMatchObject({
      outcome: 'refused',
      code: 'prompt_up',
    });
    await child.command('close-child');
    await expectNoReplay('');
  },
  TIMEOUT,
);

test(
  'a separate grant writer revoking after the paste prevents the Enter and the receipt',
  async () => {
    const { child, client, device, channel, running } = await start('claude');
    let revoked = false;
    child.launched.beforeEnter(() => {
      revokeGrantInProcess(running.trust, device.fingerprint);
      revoked = true;
    });
    const request = client.request('revoked before Enter');
    await client.send(request);
    try {
      await client.until(
        () => revoked && channel.ended,
        'the grant writer to finish and the channel to end',
      );
    } catch (error) {
      throw new Error(`${String(error)}; hub log: ${running.hubLog.join(' | ')}`, { cause: error });
    }
    expect(await child.written()).toBe(paste('revoked before Enter'));
    expect(
      client.received.some(
        (message) => message.type === 'composer_submit_result' && message.requestId === request.id,
      ),
    ).toBe(false);
  },
  TIMEOUT,
);
