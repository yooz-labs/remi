/**
 * Tests for WebSocketClient reconnect behavior (#435 Phase 1 / P3).
 *
 * Real WebSocket connections against real Bun servers (and real refused
 * ports); no mocks. Exercises the finite reconnect ceiling, the
 * onReconnectExhausted escalation hook, and reconnectWithUrl recovery.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { connect } from 'node:net';
import type {
  PingMessage,
  PongMessage,
  ProtocolMessage,
} from '@remi/shared/protocol.ts';
import { createPing, createPong, deserialize, serialize } from '@remi/shared/protocol.ts';
import {
  computeReconnectDelay,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  WebSocketClient,
} from '../../src/lib/websocket-client';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A real WebSocket server that accepts upgrades. */
function liveWsServer() {
  return Bun.serve({
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;
      return new Response('no upgrade', { status: 400 });
    },
    websocket: {
      open() {},
      message() {},
      close() {},
    },
  });
}

/**
 * A real WebSocket server that accepts the upgrade (the transport opens, so the
 * client reaches 'authenticating') but closes the socket shortly after without
 * ever letting it reach 'connected'. Models an auth fail / post-open drop, the
 * #586 reconnect-storm trigger.
 */
function openThenCloseServer() {
  return Bun.serve({
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;
      return new Response('no upgrade', { status: 400 });
    },
    websocket: {
      open(ws) {
        // Close right after open: the transport opened but auth never completes,
        // so the client never reaches 'connected'.
        ws.close();
      },
      message() {},
      close() {},
    },
  });
}

/**
 * Close an OS-assigned loopback endpoint instead of guessing a free port (#1206).
 * Another process could still bind it after release; this is not a reservation.
 */
async function closedLoopbackUrl(): Promise<string> {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('closing test endpoint'),
  });
  const port = server.port;
  await server.stop(true);
  if (port === undefined) throw new Error('test endpoint has no TCP port');
  return `ws://127.0.0.1:${port}/ws`;
}

const clients: WebSocketClient[] = [];
function track(c: WebSocketClient): WebSocketClient {
  clients.push(c);
  return c;
}
afterEach(() => {
  for (const c of clients.splice(0)) c.disconnect();
});

describe('WebSocketClient reconnect ceiling', () => {
  test('closed loopback fixture refuses a real TCP connection', async () => {
    const url = new URL(await closedLoopbackUrl());
    await expect(
      new Promise<void>((resolve, reject) => {
        const socket = connect({ host: url.hostname, port: Number(url.port) });
        socket.setTimeout(1000, () => socket.destroy(new Error('TCP refusal timed out')));
        socket.once('error', reject);
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  test('default max reconnect attempts is finite (not Infinity)', () => {
    expect(Number.isFinite(DEFAULT_MAX_RECONNECT_ATTEMPTS)).toBe(true);
    expect(DEFAULT_MAX_RECONNECT_ATTEMPTS).toBeGreaterThan(0);
  });

  test('fires onReconnectExhausted after the ceiling on a dead port', async () => {
    const deadUrl = await closedLoopbackUrl();
    let exhausted = false;
    const client = track(
      new WebSocketClient(
        {
          url: deadUrl,
          autoReconnect: true,
          maxReconnectAttempts: 2,
          reconnectDelay: 10,
          connectionTimeout: 200,
          heartbeatInterval: 0,
        },
        {
          onReconnectExhausted: () => {
            exhausted = true;
          },
        },
      ),
    );

    client.connect();
    const start = Date.now();
    while (!exhausted && Date.now() - start < 5000) await wait(25);
    expect(exhausted).toBe(true);
  });

  test('does NOT fire onReconnectExhausted after an intentional disconnect', async () => {
    const deadUrl = await closedLoopbackUrl();
    let exhausted = false;
    const client = track(
      new WebSocketClient(
        {
          url: deadUrl,
          autoReconnect: true,
          maxReconnectAttempts: 2,
          reconnectDelay: 10,
          connectionTimeout: 200,
          heartbeatInterval: 0,
        },
        {
          onReconnectExhausted: () => {
            exhausted = true;
          },
        },
      ),
    );
    client.connect();
    client.disconnect();
    await wait(300);
    expect(exhausted).toBe(false);
  });
});

describe('WebSocketClient open-but-not-connected (#586 reconnect storm)', () => {
  test('reconnect counter grows across opens and exhaustion fires (not pinned)', async () => {
    const server = openThenCloseServer();
    const url = `ws://127.0.0.1:${server.port}/ws`;
    const MAX = 3;
    let authenticatingCount = 0;
    let exhausted = false;

    const client = track(
      new WebSocketClient(
        {
          url,
          autoReconnect: true,
          maxReconnectAttempts: MAX,
          reconnectDelay: 10,
          connectionTimeout: 500,
          heartbeatInterval: 0,
        },
        {
          onStatusChange: (s) => {
            // Each successful transport open lands here. The owner never calls
            // setConnected(), so the connection never reaches 'connected'.
            if (s === 'authenticating') authenticatingCount++;
          },
          onReconnectExhausted: () => {
            exhausted = true;
          },
        },
      ),
    );

    try {
      client.connect();
      const start = Date.now();
      while (!exhausted && Date.now() - start < 6000) await wait(25);

      // Exhaustion proves the loop is bounded: the counter survived each open
      // and climbed to the ceiling. Before the fix, handleOpen reset it to 0 on
      // every open, so the ceiling was never reached and this never fired.
      expect(exhausted).toBe(true);
      // The client opened (reached 'authenticating') more than once: it is not
      // pinned at a single attempt, and it stopped at the ceiling rather than
      // looping forever (initial connect + MAX reconnects = MAX + 1 opens).
      expect(authenticatingCount).toBeGreaterThan(1);
      expect(authenticatingCount).toBe(MAX + 1);
    } finally {
      server.stop();
    }
  });

  test('reaching connected resets the reconnect counter', async () => {
    const server = openThenCloseServer();
    const url = `ws://127.0.0.1:${server.port}/ws`;
    const MAX = 3;
    let authenticatingCount = 0;
    let exhausted = false;

    const client = track(
      new WebSocketClient(
        {
          url,
          autoReconnect: true,
          maxReconnectAttempts: MAX,
          reconnectDelay: 10,
          connectionTimeout: 500,
          heartbeatInterval: 0,
        },
        {
          onStatusChange: (s) => {
            if (s === 'authenticating') {
              authenticatingCount++;
              // Simulate the owner completing auth on every open: each open
              // becomes a fully-established connection, so the counter resets.
              client.setConnected();
            }
          },
          onReconnectExhausted: () => {
            exhausted = true;
          },
        },
      ),
    );

    try {
      client.connect();
      // Let it churn well past MAX opens. Because every open reaches 'connected'
      // and resets the counter, the ceiling is never hit.
      const start = Date.now();
      while (authenticatingCount <= MAX + 2 && Date.now() - start < 6000) await wait(25);

      expect(authenticatingCount).toBeGreaterThan(MAX + 1);
      expect(exhausted).toBe(false);
    } finally {
      server.stop();
    }
  });
});

describe('WebSocketClient reconnectWithUrl', () => {
  test('recovers onto a live server after exhaustion (rediscover path)', async () => {
    const server = liveWsServer();
    const liveUrl = `ws://127.0.0.1:${server.port}/ws`;
    const deadUrl = await closedLoopbackUrl();
    let recovered = false;
    const client = track(
      new WebSocketClient(
        {
          url: deadUrl,
          autoReconnect: true,
          maxReconnectAttempts: 2,
          reconnectDelay: 10,
          connectionTimeout: 200,
          heartbeatInterval: 0,
        },
        {
          onStatusChange: (s) => {
            if (s === 'authenticating' || s === 'connected') recovered = true;
          },
          onReconnectExhausted: () => {
            // Simulates the manager's escalation: a moved daemon was rediscovered.
            client.reconnectWithUrl(liveUrl);
          },
        },
      ),
    );

    try {
      client.connect();
      const start = Date.now();
      while (!recovered && Date.now() - start < 6000) await wait(25);
      expect(recovered).toBe(true);
      expect(client.url).toBe(liveUrl);
    } finally {
      server.stop();
    }
  });
});

/**
 * Regression coverage for the PR #666 review finding: the daemon's pong-based
 * liveness reaper (connection.ts, #662) force-closed every healthy web/mobile
 * connection every ~60-90s because WebSocketClient never replied to the
 * server's protocol-level 'ping' with a 'pong'. Exercises the REAL
 * WebSocketClient against a real Bun WebSocket server (no mocks, no DOM
 * needed — WebSocketClient only touches the global WebSocket API, which Bun
 * implements natively, same pattern as the reconnect tests above).
 */
describe('WebSocketClient forceReconnect', () => {
  test('a disconnect during its pause is final, and no socket opens after it', async () => {
    let opened = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req, own) {
        return own.upgrade(req) ? undefined : new Response('no upgrade', { status: 400 });
      },
      websocket: { open: () => void (opened += 1), message() {} },
    });
    const client = new WebSocketClient({ url: `ws://127.0.0.1:${server.port}` });
    try {
      client.connect();
      while (opened === 0) await wait(5);
      client.forceReconnect();
      client.disconnect();
      await wait(1000);
      expect(opened).toBe(1);
      expect(client.connectionStatus).toBe('disconnected');
    } finally {
      client.disconnect();
      await server.stop(true);
    }
  });
});

describe('WebSocketClient ping/pong liveness (#662 review)', () => {
  test('replies with pong when the server sends a protocol ping', async () => {
    const received: ProtocolMessage[] = [];
    // `= null as PingMessage | null`, not `= null`: a bare `null`
    // initializer keeps this narrowed to the literal `null` type at every
    // read in this function, including after the WebSocket `open` handler
    // below reassigns it (TS does not widen `let` narrowing back out for
    // closure-only writes).
    let pingSent: PingMessage | null = null as PingMessage | null;

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('no upgrade', { status: 400 });
      },
      websocket: {
        open(ws) {
          const ping = createPing();
          pingSent = ping;
          ws.send(serialize(ping));
        },
        message(_ws, data) {
          const raw = typeof data === 'string' ? data : data.toString();
          const msg = deserialize(raw);
          if (msg) received.push(msg);
        },
        close() {},
      },
    });

    const url = `ws://127.0.0.1:${server.port}/ws`;
    const client = track(
      new WebSocketClient({ url, heartbeatInterval: 0, connectionTimeout: 2000 }),
    );

    try {
      client.connect();
      const start = Date.now();
      while (!received.some((m) => m.type === 'pong') && Date.now() - start < 3000) {
        await wait(25);
      }

      const pong = received.find((m) => m.type === 'pong') as PongMessage | undefined;
      expect(pong).toBeDefined();
      // The reply must ack the SPECIFIC ping (pingId), not just any pong.
      expect(pong?.pingId).toBe(pingSent?.id);
    } finally {
      server.stop();
    }
  });

  test('replies with pong repeatedly across multiple server pings', async () => {
    // The real daemon reaper checks on every tick (#662): a client that
    // answers once but goes quiet afterward would still get reaped, so this
    // guards against a reply that only fires on the FIRST ping.
    const pingIds: string[] = [];
    const pongIdsSeen = new Set<string>();
    // See the `pingSent` declaration above for why this is `as
    // Bun.ServerWebSocket<unknown> | null` rather than a bare `null`.
    let serverWs: Bun.ServerWebSocket<unknown> | null =
      null as Bun.ServerWebSocket<unknown> | null;

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('no upgrade', { status: 400 });
      },
      websocket: {
        open(ws) {
          serverWs = ws;
        },
        message(_ws, data) {
          const raw = typeof data === 'string' ? data : data.toString();
          const msg = deserialize(raw);
          if (msg?.type === 'pong') pongIdsSeen.add(msg.pingId);
        },
        close() {},
      },
    });

    const url = `ws://127.0.0.1:${server.port}/ws`;
    const client = track(
      new WebSocketClient({ url, heartbeatInterval: 0, connectionTimeout: 2000 }),
    );

    try {
      client.connect();
      const openStart = Date.now();
      while (!serverWs && Date.now() - openStart < 2000) {
        await wait(10);
      }
      expect(serverWs).not.toBeNull();

      for (let i = 0; i < 3; i++) {
        const ping = createPing();
        pingIds.push(ping.id);
        serverWs?.send(serialize(ping));
        await wait(50);
      }

      expect(pongIdsSeen.size).toBe(3);
      for (const id of pingIds) {
        expect(pongIdsSeen.has(id)).toBe(true);
      }
    } finally {
      server.stop();
    }
  });
});

/**
 * Coverage for the #664 fix: the OLD heartbeat passively waited for silence
 * to exceed a window EQUAL to the server's own independent 30s ping cadence
 * (zero margin -- any latency blip on the server's side force-closed a
 * healthy socket). The NEW heartbeat actively sends its own `ping` probe
 * every interval and only counts a miss when the PREVIOUS probe got no
 * reply, decoupling detection from the server's independent schedule and
 * tolerating real jitter.
 */
describe('WebSocketClient heartbeat margin & round-trip liveness (#664)', () => {
  test('does NOT disconnect a healthy connection whose replies are delayed past the old zero-margin window', async () => {
    // 1.7x the heartbeat interval: strictly more than the OLD single-window
    // margin (which was exactly 1x the server's cadence), on every single
    // reply. The old passive-silence watchdog would have force-closed this
    // within two ticks; the new round-trip model self-heals every cycle
    // because SOME reply always eventually lands before the next check.
    const interval = 100;
    const replyDelay = Math.round(interval * 1.7);

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('no upgrade', { status: 400 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const raw = typeof data === 'string' ? data : data.toString();
          const msg = deserialize(raw);
          if (msg?.type === 'ping') {
            setTimeout(() => {
              ws.send(serialize(createPong((msg as PingMessage).id)));
            }, replyDelay);
          }
        },
        close() {},
      },
    });

    const url = `ws://127.0.0.1:${server.port}/ws`;
    let staleErrorSeen = false;
    const client = track(
      new WebSocketClient(
        { url, heartbeatInterval: interval, connectionTimeout: 2000 },
        {
          onError: (err) => {
            if (err.message.includes('stale')) staleErrorSeen = true;
          },
        },
      ),
    );

    try {
      client.connect();
      // Run for well over 10 heartbeat cycles -- long enough that the old
      // zero-margin model would have reaped it many times over.
      await wait(interval * 12);

      expect(staleErrorSeen).toBe(false);
      expect(client.isTransportOpen).toBe(true);
    } finally {
      server.stop();
    }
  });

  test('detects a genuinely silent server (no pings, no replies at all) as stale within a bounded time', async () => {
    const interval = 100;
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('no upgrade', { status: 400 });
      },
      websocket: {
        // Never sends anything back, including replies to the client's own
        // probes -- models a fully wedged peer (not just a slow one).
        open() {},
        message() {},
        close() {},
      },
    });

    const url = `ws://127.0.0.1:${server.port}/ws`;
    let staleErrorSeen = false;
    const client = track(
      new WebSocketClient(
        { url, heartbeatInterval: interval, connectionTimeout: 2000, autoReconnect: false },
        {
          onError: (err) => {
            if (err.message.includes('stale')) staleErrorSeen = true;
          },
        },
      ),
    );

    try {
      client.connect();
      const start = Date.now();
      // Bounded: must trip well within a handful of heartbeat intervals, not
      // linger anywhere near the Bun-level idleTimeout backstop (120s).
      while (!staleErrorSeen && Date.now() - start < 5000) await wait(25);

      expect(staleErrorSeen).toBe(true);
      expect(client.isTransportOpen).toBe(false);
    } finally {
      server.stop();
    }
  });

  test('isHealthy is true immediately after connecting and false once the socket is closed', async () => {
    const server = liveWsServer();
    const url = `ws://127.0.0.1:${server.port}/ws`;
    const client = track(
      new WebSocketClient({ url, heartbeatInterval: 5000, connectionTimeout: 2000 }),
    );

    try {
      client.connect();
      const start = Date.now();
      while (!client.isTransportOpen && Date.now() - start < 2000) await wait(10);
      expect(client.isTransportOpen).toBe(true);
      expect(client.isHealthy).toBe(true);

      client.disconnect();
      expect(client.isTransportOpen).toBe(false);
      expect(client.isHealthy).toBe(false);
    } finally {
      server.stop();
    }
  });

  test('isHealthy treats a disabled heartbeat (interval 0) as healthy whenever the transport is open', async () => {
    const server = liveWsServer();
    const url = `ws://127.0.0.1:${server.port}/ws`;
    const client = track(new WebSocketClient({ url, heartbeatInterval: 0, connectionTimeout: 2000 }));

    try {
      client.connect();
      const start = Date.now();
      while (!client.isTransportOpen && Date.now() - start < 2000) await wait(10);
      expect(client.isHealthy).toBe(true);
    } finally {
      server.stop();
    }
  });
});

/**
 * Coverage for the residual reconnect-stampede fix (#685). #684 staggered
 * reconnects only for the explicit `app-force-reconnect` sweep
 * (`planForceReconnect`); when several connections instead go stale via
 * their OWN heartbeat at ~the same wall-clock tick, each independently fell
 * into `scheduleReconnect`'s exponential-backoff-plus-jitter path with no
 * per-connection separation, clustering within a few hundred ms by chance.
 * `computeReconnectDelay` is the pure delay math pulled out of
 * `scheduleReconnect` (same precedent as `planForceReconnect` in
 * connection-manager-helpers.ts) so a per-connection `staggerMs` can be
 * layered on top and verified deterministically.
 */
describe('computeReconnectDelay (#685)', () => {
  test('first attempt uses the base reconnectDelay (no backoff yet) plus deterministic jitter', () => {
    const delay = computeReconnectDelay(1, {
      reconnectDelay: 1000,
      maxReconnectDelay: 30000,
      random: () => 0.5,
    });
    // base = 1000 * 2^0 = 1000, capped = 1000, jitter = 1000 * 0.5 * 0.25 = 125
    expect(delay).toBe(1125);
  });

  test('backoff doubles per attempt and caps at maxReconnectDelay', () => {
    const opts = { reconnectDelay: 1000, maxReconnectDelay: 5000, random: () => 0 };
    expect(computeReconnectDelay(1, opts)).toBe(1000);
    expect(computeReconnectDelay(2, opts)).toBe(2000);
    expect(computeReconnectDelay(3, opts)).toBe(4000);
    // Uncapped this would be 8000; the cap holds it at maxReconnectDelay.
    expect(computeReconnectDelay(4, opts)).toBe(5000);
    // Stays capped even for a very high attempt count (no overflow/growth).
    expect(computeReconnectDelay(20, opts)).toBe(5000);
  });

  test('staggerMs is added on top of the capped backoff+jitter', () => {
    const opts = { reconnectDelay: 1000, maxReconnectDelay: 30000, random: () => 0, staggerMs: 300 };
    expect(computeReconnectDelay(1, opts)).toBe(1300);
    expect(computeReconnectDelay(5, opts)).toBe(1000 * 2 ** 4 + 300);
  });

  test('defaults staggerMs to 0 -- the single-connection case is unaffected', () => {
    const delay = computeReconnectDelay(1, {
      reconnectDelay: 1000,
      maxReconnectDelay: 30000,
      random: () => 0,
    });
    expect(delay).toBe(1000);
  });

  test('N simultaneous same-attempt connections with distinct stagger seeds produce delays separated by at least the step size', () => {
    const step = 300;
    const opts = { reconnectDelay: 1000, maxReconnectDelay: 30000, random: () => 0 };
    const delays = [0, 1, 2, 3, 4].map((i) =>
      computeReconnectDelay(1, { ...opts, staggerMs: i * step }),
    );

    expect(delays).toEqual([1000, 1300, 1600, 1900, 2200]);
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]! - delays[i - 1]!).toBeGreaterThanOrEqual(step);
    }
  });

  test('jitter alone (no stagger) can leave same-attempt delays within a few hundred ms of each other -- the bug this fix addresses', () => {
    // Two connections at the SAME attempt count with different random draws
    // can still land close together purely by chance when nothing but the
    // 25% jitter separates them -- this is exactly the residual stampede
    // #685 fixes by layering a deterministic per-connection stagger on top,
    // rather than relying on jitter alone.
    const a = computeReconnectDelay(1, { reconnectDelay: 1000, maxReconnectDelay: 30000, random: () => 0.1 });
    const b = computeReconnectDelay(1, { reconnectDelay: 1000, maxReconnectDelay: 30000, random: () => 0.15 });
    expect(Math.abs(a - b)).toBeLessThan(50);
  });

  test('defaults to Math.random when no random fn is injected (delay stays within bounds)', () => {
    const delay = computeReconnectDelay(1, { reconnectDelay: 1000, maxReconnectDelay: 30000 });
    expect(delay).toBeGreaterThanOrEqual(1000);
    expect(delay).toBeLessThan(1250);
  });
});

/**
 * End-to-end (real sockets, real timers) confirmation that `reconnectStaggerMs`
 * actually delays `scheduleReconnect`'s automatic retry, not just the pure
 * math above (#685).
 */
describe('WebSocketClient reconnectStaggerMs (#685)', () => {
  test('delays the automatic reconnect by roughly its configured stagger offset', async () => {
    const url = 'ws://127.0.0.1:49252/ws'; // refused: nothing listens here
    const staggerMs = 500;
    const timestamps: number[] = [];

    const client = track(
      new WebSocketClient(
        {
          url,
          autoReconnect: true,
          maxReconnectAttempts: 1,
          reconnectDelay: 50,
          connectionTimeout: 200,
          heartbeatInterval: 0,
          reconnectStaggerMs: staggerMs,
        },
        {
          onStatusChange: (s) => {
            if (s === 'connecting') timestamps.push(Date.now());
          },
        },
      ),
    );

    const start = Date.now();
    client.connect();
    // Wait for the second 'connecting' transition: the staggered reconnect.
    while (timestamps.length < 2 && Date.now() - start < 5000) await wait(25);

    expect(timestamps.length).toBeGreaterThanOrEqual(2);
    const gap = timestamps[1]! - timestamps[0]!;
    // The un-staggered component (reconnectDelay=50, capped, +25% jitter) is at
    // most ~62ms, so a gap at or above staggerMs proves the offset applied.
    expect(gap).toBeGreaterThanOrEqual(staggerMs);
  });

  test('two clients failing at ~the same instant with distinct stagger offsets reconnect separated by at least the difference between them', async () => {
    const stepMs = 300;
    const reconnectDelay = 50;

    const makeClient = (url: string, reconnectStaggerMs: number) => {
      const timestamps: number[] = [];
      const client = track(
        new WebSocketClient(
          {
            url,
            autoReconnect: true,
            maxReconnectAttempts: 1,
            reconnectDelay,
            connectionTimeout: 200,
            heartbeatInterval: 0,
            reconnectStaggerMs,
          },
          {
            onStatusChange: (s) => {
              if (s === 'connecting') timestamps.push(Date.now());
            },
          },
        ),
      );
      return { client, timestamps };
    };

    // Distinct refused ports so the two clients' connection attempts don't
    // interact; both are unreachable, modeling two daemons that dropped at
    // the same wall-clock tick.
    const a = makeClient('ws://127.0.0.1:49253/ws', 0);
    const b = makeClient('ws://127.0.0.1:49254/ws', stepMs);

    const start = Date.now();
    a.client.connect();
    b.client.connect();

    while (
      (a.timestamps.length < 2 || b.timestamps.length < 2) &&
      Date.now() - start < 5000
    ) {
      await wait(25);
    }

    expect(a.timestamps.length).toBeGreaterThanOrEqual(2);
    expect(b.timestamps.length).toBeGreaterThanOrEqual(2);

    const gap = b.timestamps[1]! - a.timestamps[1]!;
    // b carries a full extra step of stagger; its reconnect must land
    // meaningfully later than a's, breaking up the simultaneous-detection
    // cluster the bug produced.
    expect(gap).toBeGreaterThanOrEqual(stepMs * 0.8);
  });
});

describe('file download original-byte ingress over real sockets', () => {
  test('strict host frames bypass generic dispatch and ACK; malformed and client directions close', async () => {
    const { decodeFileDownloadFrame } = await import('../../../shared/src/file-download.ts');
    const { isFileDownloadCandidate } = await import(
      '../../../shared/src/image-staging-ingress.ts'
    );
    const vectors = (await Bun.file(
      new URL('../../../shared/tests/fixtures/file-download/vectors.json', import.meta.url),
    ).json()) as {
      positive: { raw: string }[];
      negative: { raw?: string; hex?: string }[];
    };
    const inputs = [
      ...vectors.positive.map((v) => v.raw),
      ...vectors.negative.flatMap((v) => (v.raw ? [v.raw] : [])),
    ].filter(isFileDownloadCandidate);
    expect(inputs.length).toBeGreaterThan(9);
    for (const raw of inputs) {
      let outbound = 0,
        generic = 0,
        dedicated = 0,
        closed = false;
      const decoded = decodeFileDownloadFrame(raw);
      const expected = decoded && 'requestId' in decoded;
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req, server) {
          if (server.upgrade(req)) return;
          return new Response('owned');
        },
        websocket: {
          open(ws) {
            ws.send(raw);
          },
          message() {
            outbound++;
          },
        },
      });
      const client = new WebSocketClient(
        { url: `ws://127.0.0.1:${server.port}/ws`, autoReconnect: false, heartbeatInterval: 0 },
        {
          onMessage: () => generic++,
          onFileDownloadMessage: (received) => {
            expect(received).toEqual(raw);
            dedicated++;
          },
          onStatusChange: (s) => {
            if (s === 'disconnected') closed = true;
          },
        },
      );
      try {
        client.connect();
        const end = performance.now() + 3000;
        while (!dedicated && !closed && performance.now() < end) await Bun.sleep(5);
        if (expected) expect(dedicated).toBe(1);
        else expect(closed).toBe(true);
        expect(generic).toBe(0);
        expect(outbound).toBe(0);
      } finally {
        client.disconnect();
        server.stop(true);
      }
    }
  }, 20000);

  test('original binary invalid UTF8 and oversize are rejected without permissive conversion', async () => {
    const { decodeFileDownloadFrame } = await import('../../../shared/src/file-download.ts');
    const vectors = (await Bun.file(
      new URL('../../../shared/tests/fixtures/file-download/vectors.json', import.meta.url),
    ).json()) as { positive: { raw: string }[] };
    const golden = vectors.positive.find((v) => JSON.parse(v.raw).type === 'file_fetch_accepted');
    if (!golden) throw Error('Actual accepted golden absent');
    const frame = JSON.parse(golden.raw);
    const marker = 'ORIGINAL_BYTE_MARKER';
    frame.fileName = marker + '.bin';
    const encoded = Buffer.from(JSON.stringify(frame));
    const at = encoded.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    const binary = Buffer.concat([
      encoded.subarray(0, at),
      Buffer.from([255]),
      encoded.subarray(at + marker.length),
    ]);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(binary)).toThrow();
    const replacement = new TextDecoder().decode(binary);
    expect(decodeFileDownloadFrame(replacement)?.type).toBe('file_fetch_accepted');
    let generic = 0,
      dedicated = 0,
      outbound = 0,
      closed = false;
    let socket: { send(data: string | Uint8Array): unknown } | undefined;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response('owned');
      },
      websocket: {
        open(ws) {
          socket = ws;
          ws.send(replacement);
        },
        message() {
          outbound++;
        },
      },
    });
    const client = new WebSocketClient(
      { url: `ws://127.0.0.1:${server.port}/ws`, autoReconnect: false, heartbeatInterval: 0 },
      {
        onMessage: () => generic++,
        onFileDownloadMessage: (raw) => {
          expect(raw).toBe(replacement);
          dedicated++;
        },
        onStatusChange: (s) => {
          if (s === 'disconnected') closed = true;
        },
      },
    );
    try {
      client.connect();
      let end = performance.now() + 3000;
      while (!dedicated && !closed && performance.now() < end) await Bun.sleep(5);
      expect(dedicated).toBe(1);
      expect(closed).toBe(false);
      expect(socket).toBeDefined();
      socket!.send(binary);
      end = performance.now() + 3000;
      while (!closed && performance.now() < end) await Bun.sleep(5);
      expect(closed).toBe(true);
      expect(dedicated).toBe(1);
      expect(generic).toBe(0);
      expect(outbound).toBe(0);
    } finally {
      client.disconnect();
      server.stop(true);
    }
    let oversizeClosed = false,
      oversizeDedicated = 0,
      oversizeGeneric = 0,
      oversizeOutbound = 0;
    const oversized = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response('owned');
      },
      websocket: {
        open(ws) {
          ws.send(`{"type":"file_fetch_chunk","extra":"${'a'.repeat(65536)}"}`);
        },
        message() {
          oversizeOutbound++;
        },
      },
    });
    const oversizedClient = new WebSocketClient(
      { url: `ws://127.0.0.1:${oversized.port}/ws`, autoReconnect: false, heartbeatInterval: 0 },
      {
        onMessage: () => oversizeGeneric++,
        onFileDownloadMessage: () => oversizeDedicated++,
        onStatusChange: (s) => {
          if (s === 'disconnected') oversizeClosed = true;
        },
      },
    );
    try {
      oversizedClient.connect();
      const end = performance.now() + 3000;
      while (!oversizeClosed && performance.now() < end) await Bun.sleep(5);
      expect(oversizeClosed).toBe(true);
      expect(oversizeDedicated).toBe(0);
      expect(oversizeGeneric).toBe(0);
      expect(oversizeOutbound).toBe(0);
    } finally {
      oversizedClient.disconnect();
      oversized.stop(true);
    }
  }, 10000);
});

describe('browser link original-byte ingress over real sockets', () => {
  test('host frames bypass generic messages and generate no ACK; identified malformed and wrong-direction frames close', async () => {
    const { decodeBrowserLinkFrame, isBrowserLinkCandidate } = await import('@remi/shared');
    const vectors = await Bun.file(new URL('../../../shared/tests/fixtures/browser-links/vectors.json', import.meta.url)).json() as {
      positive: {raw:string}[]; negative:{raw?:string;hex?:string}[];
    };
    const cases = [...vectors.positive.map(v=>v.raw),...vectors.negative.flatMap(v=>v.raw?[v.raw]:[])].filter(isBrowserLinkCandidate);
    for (const raw of cases) {
      let outbound=0, generic=0, dedicated=0, closed=false;
      const expected=decodeBrowserLinkFrame(raw);
      const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req,server){if(server.upgrade(req))return;return new Response('owned');},websocket:{open(ws){ws.send(raw);},message(){outbound++;}}});
      const client=new WebSocketClient({url:`ws://127.0.0.1:${server.port}/ws`,autoReconnect:false,heartbeatInterval:0},{onMessage:()=>generic++,onBrowserLinkMessage:()=>dedicated++,onStatusChange:s=>{if(s==='disconnected')closed=true;}});
      try { client.connect();const end=performance.now()+3000;while(!dedicated&&!closed&&performance.now()<end)await Bun.sleep(5);
        if(expected&&expected.type!=='browser_link_receiver_request')expect(dedicated).toBe(1);else expect(closed).toBe(true);
        expect(generic).toBe(0);expect(outbound).toBe(0);
      }finally{client.disconnect();server.stop(true);}
    }
  },15000);
});

test('browser raw binary identified invalid UTF-8 and oversize close; unidentified bytes and BOM retain generic rejection', async () => {
  const prefix = new TextEncoder().encode('{"type":"browser_link_candidate","url":"');
  const cases = [
    { raw: new Uint8Array([...prefix, 192, 175]), close: true },
    { raw: `{"type":"browser_link_candidate","extra":"${'a'.repeat(65536)}"}`, close: true },
    { raw: new Uint8Array([192, 175]), close: false },
    { raw: '\uFEFF{"type":"browser_link_candidate"}', close: false },
  ];
  for (const item of cases) {
    let observed = 0, generic = 0, dedicated = 0, outbound = 0, closed = false;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
      fetch(req, server) { if (server.upgrade(req)) return; return new Response('owned'); },
      websocket: { open(ws) { ws.send(item.raw); }, message() { outbound++; } },
    });
    const client = new WebSocketClient({ url: `ws://127.0.0.1:${server.port}/ws`, autoReconnect: false, heartbeatInterval: 0 }, {
      onMessage: () => generic++, onBrowserLinkMessage: () => dedicated++,
      onStatusChange: status => { if (status === 'disconnected') closed = true; },
    });
    try {
      client.connect();
      const socket = Reflect.get(client, 'ws') as WebSocket;
      socket.addEventListener('message', () => observed++);
      const end = performance.now() + 3000;
      while ((!observed || item.close && !closed) && performance.now() < end) await Bun.sleep(5);
      expect(observed).toBe(1); expect(closed).toBe(item.close);
      expect(generic).toBe(0); expect(dedicated).toBe(0); expect(outbound).toBe(0);
    } finally { client.disconnect(); server.stop(true); }
  }
}, 15000);
