/**
 * A relay child that is lost while it holds a composer send (ADR 0053), over the real hub, child
 * proxy and source Worker. Its sequence and receipts die with it, so the machine channel ends and
 * nothing is replayed on the next one.
 */
import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type SubagentControlReply,
  SubagentControlService,
} from '../../packages/daemon/src/cli/handlers/subagent-control-events.ts';
import { ClaudeInboxWriter } from '../../packages/daemon/src/mcp/delegated-session.ts';
import { SessionInbox } from '../../packages/daemon/src/session/session-inbox.ts';
import { paste } from '../../packages/daemon/tests/composer/fixture.ts';
import {
  connectDirect,
  connectRelay,
  newDevice,
} from '../../packages/daemon/tests/helpers/composer-client.ts';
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

test(
  'a separate writer revoking after structured chat capture prevents the app-server write',
  async () => {
    const { child, client, device, running } = await start('codex');
    const id = child.adapter.directConnections()[0]?.id;
    const thread = child.binding().harnessSessionId;
    if (!id || !thread || !child.structured) throw new Error('Missing attached structured session');
    const commit = child.structured.decisionCommit(id, child.sessionId);
    if (!commit) throw new Error('Missing approval authority');
    let approvals = 0;
    expect(commit(() => ++approvals)).toEqual({ kind: 'committed', value: 1 });
    const lock = running.trust.withAuthorizationEpochNonblocking.bind(running.trust);
    let revoked = false;
    running.trust.withAuthorizationEpochNonblocking = (...args) => {
      if (!revoked) {
        revokeGrantInProcess(running.trust, device.fingerprint);
        revoked = true;
      }
      return lock(...args);
    };
    try {
      const result = Promise.withResolvers<{ outcome: string; code?: string }>();
      await child.structured.handle(
        id,
        {
          type: 'chat_submit_request',
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          sessionId: child.sessionId,
          seq: 1,
          binding: { harness: 'codex', harnessSessionId: thread },
          content: 'must stay out of the app-server',
        },
        result.resolve,
      );
      expect(revoked).toBe(true);
      expect(await result.promise).toMatchObject({ outcome: 'refused', code: 'unavailable' });
      expect(child.turns()).toHaveLength(0);
      expect(commit(() => ++approvals)).toEqual({ kind: 'refused' });
      expect(approvals).toBe(1);
      expect(client.received.some((message) => message.type === 'chat_submit_result')).toBe(false);
    } finally {
      Reflect.deleteProperty(running.trust, 'withAuthorizationEpochNonblocking');
    }
  },
  TIMEOUT,
);

test(
  'a separate writer revoking a queued subagent takeover prevents the inbox effect',
  async () => {
    const device = await newDevice();
    const running = await startComposerFixture({
      mode: 'direct',
      harnesses: ['claude'],
      devices: [device.publicKeyRaw],
    });
    fixture = running;
    const child = running.child('claude');
    const client = await connectDirect(running, child, { device });
    const id = child.adapter.directConnections()[0]?.id;
    if (!id) throw new Error('Missing attached direct session');
    const writer = new ClaudeInboxWriter({
      sessionId: child.sessionId,
      pty: () => child.launched.pty,
      binding: () => child.binding().harnessSessionId ?? undefined,
      decisions: () => child.launched.registered.decisions,
      promptUp: () => null,
    });
    const inbox = new SessionInbox(writer);
    const target = {
      delegation: inbox,
      incarnation: () => writer.incarnation(),
      takeOver: inbox.takeOver.bind(inbox),
      handBack: inbox.handBack.bind(inbox),
      humanActive: () => inbox.isHumanActive,
    };
    const service = new SubagentControlService({
      identityStore: running.trust,
      sessions: child.launched.registry,
      directAdapter: () => child.adapter,
      target: (sessionId) => (sessionId === child.sessionId ? target : null),
    });
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const human = inbox.runHuman(async () => {
      entered.resolve();
      await blocked.promise;
    });
    await entered.promise;
    const replies: SubagentControlReply[] = [];
    // End the active human turn, then hand back under the same owner to clear its latch.
    const reset = inbox.handBack();
    const pending = service.handle(id, child.sessionId, randomUUID(), 'take_over', (r) =>
      replies.push(r),
    );
    try {
      expect(inbox.pending).toBe(3);
      revokeGrantInProcess(running.trust, device.fingerprint);
    } finally {
      blocked.resolve();
      await Promise.all([human, reset, pending]);
      service.close();
      inbox.close();
      client.close();
    }
    expect(inbox.isHumanActive).toBe(false);
    expect(replies).toEqual([{ outcome: 'refused' }]);
  },
  TIMEOUT,
);

test(
  'two strict sends to one real child keep their order through authority recovery',
  async () => {
    const { child, client, running } = await start('codex');
    await child.command('idle');
    const peers = Reflect.get(running.relay as object, 'peers') as Map<
      string,
      { proxy: object; pendingApplications: number }
    >;
    const peer = [...peers.values()][0];
    if (!peer) throw new Error('Missing attached relay peer');
    type Wait = (use: () => void, budget: { remainingMs?: number }) => Promise<boolean>;
    const wait = Reflect.get(peer.proxy, 'waitForAuthorization') as Wait;
    const resumed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const file = join(running.state, 'relay_devices.json');
    const original = readFileSync(file);
    let first = true;
    Reflect.set(
      peer.proxy,
      'waitForAuthorization',
      async (use: () => void, budget: { remainingMs?: number }) => {
        if (first) {
          first = false;
          writeFileSync(file, '{');
          const recover = wait(() => {}, budget);
          await client.until(
            () => running.hubLog.some((line) => line.includes('store unreadable; waiting')),
            'first child send waiting for authority',
          );
          writeFileSync(file, original);
          if (!(await recover)) throw new Error('First child send failed to recover');
          resumed.resolve();
          await release.promise;
        }
        return wait(use, budget);
      },
    );
    try {
      const one = client.request('first');
      const two = client.request('second');
      await client.send(one);
      await resumed.promise;
      await client.send(two);
      await client.until(
        () => peer.pendingApplications >= 2 || child.requests.composer > 0,
        'both ordered requests entered hub dispatch',
      );
      // Give an overtaking send time to reach the real child socket.
      await Bun.sleep(50);
      expect(child.requests.composer).toBe(0);
      release.resolve();
      const [firstReply, secondReply] = await Promise.all([
        client.result(one, 0),
        client.result(two, 0),
      ]);
      expect(child.requests.composer).toBe(2);
      expect(firstReply.outcome).toBe('accepted');
      expect(secondReply).not.toMatchObject({ code: 'sequence' });
    } finally {
      release.resolve();
      writeFileSync(file, original);
      Reflect.set(peer.proxy, 'waitForAuthorization', wait);
    }
  },
  TIMEOUT,
);
