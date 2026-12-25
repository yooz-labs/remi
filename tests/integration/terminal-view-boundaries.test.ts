/** Terminal rides only the negotiated child route and stays out of generic Relay sends. */
import { expect, test } from 'bun:test';
import { deserialize, serialize } from '@remi/shared';
import type { ChildProxy } from '../../packages/daemon/src/remote/child-proxy.ts';
import type { SessionRegistryFile } from '../../packages/daemon/src/session/session-registry-file.ts';
import vectors from '../../packages/shared/tests/fixtures/terminal-view/vectors.json';
import { resumed } from './relay-r3-fixture.ts';

for (const suffix of ['open', 'read', 'close'] as const) {
  test(`unadvertised ${suffix} cannot allocate a relay child`, async () => {
    const running = await resumed();
    try {
      const type = `session_terminal_${suffix}` as const;
      const vector = vectors.positive.find((entry) => entry.expected.type === type);
      const frame = vector && deserialize(vector.raw);
      if (frame?.type !== type) throw new Error('Missing registered terminal control');
      const internals = running.relay as unknown as {
        cfg: { registry: SessionRegistryFile };
        peers: Map<string, { proxy: ChildProxy }>;
      };
      const proxy = [...internals.peers.values()][0]?.proxy;
      if (!proxy) throw new Error('Missing actual child proxy');
      const registry = internals.cfg.registry;
      let reads = 0;
      const original = registry.listLive.bind(registry);
      registry.listLive = (...args) => {
        reads++;
        return original(...args);
      };
      await expect(proxy.send(frame.sessionId, frame)).rejects.toThrow('TERMINAL_VIEW_UNAVAILABLE');
      expect(reads).toBe(0);
      await running.channel.send(new TextEncoder().encode(serialize(frame)));
      expect(await running.socket.quiet(150)).toBe(true);
      expect(running.socket.isClosed).toBe(false);
      expect(reads).toBe(0);
    } finally {
      await running.cleanup();
    }
  }, 15000);
}

test('actual relay send/broadcast refuses a registered screen snapshot before encryption', async () => {
  const running = await resumed();
  try {
    const vector = vectors.positive.find(
      (entry) => entry.expected.type === 'session_terminal_snapshot',
    );
    const frame = vector && deserialize(vector.raw);
    if (frame?.type !== 'session_terminal_snapshot')
      throw new Error('Missing registered screen control');
    expect(running.relay.sendRaw(running.cid, frame)).toBe(false);
    running.relay.broadcast(frame);
    expect(await running.socket.quiet(80)).toBe(true);
  } finally {
    await running.cleanup();
  }
}, 15000);
