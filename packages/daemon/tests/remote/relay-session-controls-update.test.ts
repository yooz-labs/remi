/**
 * Tests for Relay `ChildProxy` and real `HubRelay` routing of `session_controls_update_request` /
 * `session_controls_update_result`:
 * 1. ChildProxy forwards `session_controls_update_request` only when the attached child advertises
 *    `session_controls_update`, and correlates results strictly 1:1 by request/result type.
 * 2. ChildProxy strips `session_controls_update` and `composerModelSelection` at all 3 invalidation
 *    sites (`detach_session_ack`, `session_rotated`, `session_list_response` binding change), blocks
 *    subsequent actions, and reflects the strip in replayed `hello_ack`.
 * 3. Real `HubRelay` (via `resumedHub` + Worker/DO + real child `WebSocketServer`) gates
 *    `session_controls_update_request` on full scope, `session_controls` client opt-in, non-query
 *    mode, and hub `terminalRoutingAck` listing both `session_actions_relay` and
 *    `session_controls_update`, and relays accepted results back over the encrypted channel.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type HelloAckMessage,
  type ProtocolMessage,
  SESSION_ACTIONS_RELAY_CAPABILITY,
  SESSION_COMPACTION_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  createCompactResult,
  createDetachSessionAck,
  createHello,
  createHelloAck,
  createIdentity,
  createSessionControlsUpdateRequest,
  createSessionControlsUpdateResult,
  createSessionListResponse,
  createSessionRotated,
  generateId,
  unlockIdentity,
} from '@remi/shared';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { ChildProxy } from '../../src/remote/child-proxy.ts';
import { WebSocketServer } from '../../src/server/websocket-server.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { newAuthorityEpoch } from '../../src/storage/authority-epoch.ts';
import { resumedHub } from './hub-relay-fixture.ts';

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for condition');
    await Bun.sleep(10);
  }
}

async function createChildProxyFixture(options: { childCapabilities: readonly string[] }) {
  const dir = mkdtempSync(join(tmpdir(), 'p2-relay-ctrl-'));
  const sessionId = generateId();
  const bindingId = generateId();
  const live = new SessionRegistryFile(join(dir, 'live'));
  const token = loadOrCreateCapabilityToken(join(dir, 'capability.key'));

  let childConnId: string | undefined;
  const childReceived: ProtocolMessage[] = [];
  let listChangedCount = 0;

  const server = new WebSocketServer(
    {
      port: 0,
      host: '127.0.0.1',
      connection: { skipHelloAck: true },
      capabilityToken: token,
    },
    {
      onClientConnect: (conn) => {
        childConnId = conn.id;
        conn.send(
          createHelloAck('0.9.17', sessionId, {
            attachState: 'attached',
            binding: {
              identity: { harness: 'codex', harnessSessionId: bindingId },
              transcriptPath: null,
            },
            capabilities: [...options.childCapabilities],
            composerModelSelection: 'thread',
          }),
        );
      },
      onSessionControlsUpdate: (_cid, req) => {
        childReceived.push(req);
      },
    },
  );
  await server.start();
  live.register({
    sessionId,
    pid: process.pid,
    wsPort: server.port,
    hookPort: 0,
    projectPath: dir,
    name: 'fixture',
    startedAt: new Date().toISOString(),
    harness: 'codex',
  });

  const device = await unlockIdentity(await createIdentity());
  const forwardedToPeer: ProtocolMessage[] = [];
  const proxy = new ChildProxy(
    live,
    '0.9.17',
    (msg) => forwardedToPeer.push(msg),
    () => {},
    () => true,
    {
      publicKey: device.publicKeyRaw,
      fingerprint: device.fingerprint,
      authorizationEpoch: newAuthorityEpoch(),
      enrollmentEpoch: newAuthorityEpoch(),
    },
    () => {
      listChangedCount += 1;
    },
    dir,
    undefined,
    async (use) => {
      use();
      return true;
    },
  );

  // Open verified attachment to child via hello with SESSION_CONTROLS_CAPABILITY.
  await proxy.send(
    sessionId,
    createHello('relay-peer', '0.9.17', {
      clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
    }),
  );
  await waitFor(() => forwardedToPeer.some((m) => m.type === 'hello_ack'));

  return {
    dir,
    sessionId,
    bindingId,
    server,
    proxy,
    childReceived,
    forwardedToPeer,
    getListChangedCount: () => listChangedCount,
    replayHello: async (): Promise<HelloAckMessage> => {
      const before = forwardedToPeer.filter((m) => m.type === 'hello_ack').length;
      await proxy.send(
        sessionId,
        createHello('relay-peer', '0.9.17', {
          clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
        }),
      );
      await waitFor(() => forwardedToPeer.filter((m) => m.type === 'hello_ack').length > before);
      const acks = forwardedToPeer.filter((m): m is HelloAckMessage => m.type === 'hello_ack');
      const last = acks[acks.length - 1];
      if (!last) throw new Error('expected replayed hello_ack');
      return last;
    },
    sendFromChild: (msg: ProtocolMessage) => {
      if (!childConnId) throw new Error('expected childConnId');
      server.sendTo(childConnId, msg);
    },
    cleanup: async () => {
      proxy.close();
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Relay ChildProxy session_controls_update forwarding and stripping', () => {
  test('forwards session_controls_update_request and enforces 1:1 request-to-result type mapping', async () => {
    const f = await createChildProxyFixture({
      childCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
    });
    try {
      const req = createSessionControlsUpdateRequest(f.sessionId, {
        model: 'gpt-6-luna',
        effort: 'high',
      });
      const accepted = await f.proxy.sendSessionAction(req);
      expect(accepted).toBe(true);
      await waitFor(() => f.childReceived.length === 1);
      expect(f.childReceived[0]).toMatchObject({
        type: 'session_controls_update_request',
        id: req.id,
        sessionId: f.sessionId,
        model: 'gpt-6-luna',
        effort: 'high',
      });

      // Mismatched result type (`compact_result` for a `session_controls_update_request` id) must NOT correlate.
      f.sendFromChild(createCompactResult(req.id, f.sessionId, 'completed'));
      await Bun.sleep(40);
      expect(
        f.forwardedToPeer.some((m) => m.type === 'compact_result' && m.requestId === req.id),
      ).toBe(false);

      // Exact matching `session_controls_update_result` correlates and delivers once.
      f.sendFromChild(
        createSessionControlsUpdateResult(req.id, f.sessionId, 'accepted', {
          appliedOn: 'immediate',
          controls: { model: { id: 'gpt-6-luna' }, effort: 'high' },
        }),
      );
      await waitFor(() =>
        f.forwardedToPeer.some(
          (m) => m.type === 'session_controls_update_result' && m.requestId === req.id,
        ),
      );
      expect(
        f.forwardedToPeer.find(
          (m) => m.type === 'session_controls_update_result' && m.requestId === req.id,
        ),
      ).toMatchObject({
        type: 'session_controls_update_result',
        requestId: req.id,
        outcome: 'accepted',
        appliedOn: 'immediate',
      });
    } finally {
      await f.cleanup();
    }
  });

  test('refuses forwarding when child does not advertise session_controls_update', async () => {
    const f = await createChildProxyFixture({
      childCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_COMPACTION_CAPABILITY],
    });
    try {
      const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
      expect(await f.proxy.sendSessionAction(req)).toBe(false);
      expect(f.childReceived).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  test('strips session_controls_update and composerModelSelection at all 3 invalidation sites', async () => {
    // Site 1: detach_session_ack
    {
      const f = await createChildProxyFixture({
        childCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      });
      try {
        expect(
          await f.proxy.sendSessionAction(
            createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' }),
          ),
        ).toBe(true);
        f.sendFromChild(createDetachSessionAck(f.sessionId, true, generateId()));
        await waitFor(() => f.forwardedToPeer.some((m) => m.type === 'detach_session_ack'));
        const replayed = await f.replayHello();
        expect(replayed.capabilities ?? []).not.toContain(SESSION_CONTROLS_UPDATE_CAPABILITY);
        expect(replayed.composerModelSelection).toBeUndefined();
        const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
        expect(await f.proxy.sendSessionAction(req)).toBe(false);
      } finally {
        await f.cleanup();
      }
    }

    // Site 2: session_rotated
    {
      const f = await createChildProxyFixture({
        childCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      });
      try {
        expect(
          await f.proxy.sendSessionAction(
            createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' }),
          ),
        ).toBe(true);
        f.sendFromChild(createSessionRotated(f.sessionId, f.bindingId, generateId(), 'clear'));
        await waitFor(() => f.forwardedToPeer.some((m) => m.type === 'session_rotated'));
        const replayed = await f.replayHello();
        expect(replayed.capabilities ?? []).not.toContain(SESSION_CONTROLS_UPDATE_CAPABILITY);
        expect(replayed.composerModelSelection).toBeUndefined();
        const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
        expect(await f.proxy.sendSessionAction(req)).toBe(false);
      } finally {
        await f.cleanup();
      }
    }

    // Site 3: session_list_response with changedBinding (deterministic via listChanged callback)
    {
      const f = await createChildProxyFixture({
        childCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      });
      try {
        expect(
          await f.proxy.sendSessionAction(
            createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' }),
          ),
        ).toBe(true);
        f.sendFromChild(
          createSessionListResponse(
            [
              {
                sessionId: f.sessionId,
                name: 'fixture',
                projectPath: f.dir,
                status: 'active',
                createdAt: new Date().toISOString(),
                lastActivity: new Date().toISOString(),
                messageCount: 1,
                source: 'daemon',
                canAttach: true,
                canResume: false,
                harness: 'codex',
                harnessSessionId: generateId(),
              },
            ],
            generateId(),
          ),
        );
        await waitFor(() => f.getListChangedCount() >= 1);
        const replayed = await f.replayHello();
        expect(replayed.capabilities ?? []).not.toContain(SESSION_CONTROLS_UPDATE_CAPABILITY);
        expect(replayed.composerModelSelection).toBeUndefined();
        const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
        expect(await f.proxy.sendSessionAction(req)).toBe(false);
      } finally {
        await f.cleanup();
      }
    }
  });
});

describe('Real HubRelay session_controls_update_request gating and end-to-end relay', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of cleanups.splice(0).reverse()) await stop();
  });

  async function startRealHubWithChild(options: {
    notificationOnly?: boolean;
    clientCapabilities?: readonly string[];
    hubCapabilities?: readonly string[];
    childCapabilities?: readonly string[];
  }) {
    const sessionId = generateId();
    const bindingId = generateId();
    const childReceived: ProtocolMessage[] = [];
    let childServer: WebSocketServer | undefined;
    let connectedCid: string | undefined;

    const hub = await resumedHub(
      {},
      {
        ...(options.notificationOnly !== undefined && {
          notificationOnly: options.notificationOnly,
        }),
        ...(options.clientCapabilities !== undefined && {
          clientCapabilities: options.clientCapabilities,
        }),
        prepareDirectory: (dir) => {
          const token = loadOrCreateCapabilityToken(join(dir, 'capability.key'));
          childServer = new WebSocketServer(
            {
              port: 0,
              host: '127.0.0.1',
              connection: { skipHelloAck: true },
              capabilityToken: token,
            },
            {
              onClientConnect: (conn) => {
                conn.send(
                  createHelloAck('0.9.17', sessionId, {
                    attachState: 'attached',
                    binding: {
                      identity: { harness: 'codex', harnessSessionId: bindingId },
                      transcriptPath: null,
                    },
                    capabilities: [
                      ...(options.childCapabilities ?? [
                        SESSION_CONTROLS_CAPABILITY,
                        SESSION_CONTROLS_UPDATE_CAPABILITY,
                      ]),
                    ],
                    composerModelSelection: 'thread',
                  }),
                );
              },
              onSessionControlsUpdate: (cid, req) => {
                childReceived.push(req);
                childServer?.sendTo(
                  cid,
                  createSessionControlsUpdateResult(req.id, req.sessionId, 'accepted', {
                    appliedOn: 'immediate',
                    controls: {
                      model: { id: req.model ?? 'gpt-6-luna' },
                      ...(typeof req.effort === 'string' && { effort: req.effort }),
                    },
                  }),
                );
              },
            },
          );
        },
        events: {
          onConnect: (cid) => {
            connectedCid = cid;
          },
        },
      },
    );
    cleanups.push(async () => {
      await childServer?.stop();
      await hub.cleanup();
    });

    if (!childServer) throw new Error('expected childServer');
    await childServer.start();
    const live = new SessionRegistryFile(join(hub.dir, 'live'));
    live.register({
      sessionId,
      pid: process.pid,
      wsPort: childServer.port,
      hookPort: 0,
      projectPath: hub.dir,
      name: 'fixture-codex',
      startedAt: new Date().toISOString(),
      harness: 'codex',
    });

    if (!options.notificationOnly) {
      await waitFor(() => connectedCid !== undefined);
      hub.relay.sendRaw(
        connectedCid as string,
        createHelloAck('0.9.17', null, {
          capabilities: [
            ...(options.hubCapabilities ?? [
              SESSION_ACTIONS_RELAY_CAPABILITY,
              SESSION_CONTROLS_UPDATE_CAPABILITY,
            ]),
          ],
        }),
      );
    }

    return { hub, sessionId, childReceived };
  }

  test('notification-only peer cannot send session_controls_update_request', async () => {
    const { hub, sessionId, childReceived } = await startRealHubWithChild({
      notificationOnly: true,
    });
    await hub.send(createSessionControlsUpdateRequest(sessionId, { model: 'gpt-6-luna' }));
    await hub.closed;
    expect(childReceived).toEqual([]);
  }, 15000);

  test('full-scope peer without session_controls opt-in is refused before ChildProxy', async () => {
    const { hub, sessionId, childReceived } = await startRealHubWithChild({
      clientCapabilities: [],
    });
    // Consume hub hello_ack from resumedHub initial handshake.
    const hubAck = await hub.receive();
    expect(hubAck?.type).toBe('hello_ack');

    // Attach to child first.
    await hub.send(
      createHello('owned-device', '2.0.0', {
        resumeSessionId: sessionId,
        clientCapabilities: [],
      }),
    );
    const childAck = await hub.receive();
    expect(childAck?.type).toBe('hello_ack');

    const req = createSessionControlsUpdateRequest(sessionId, { model: 'gpt-6-luna' });
    const reply = await hub.exchange(req);
    expect(reply).toMatchObject({
      type: 'error',
      code: 'REQUEST_REFUSED',
      details: { requestId: req.id },
    });
    expect(childReceived).toEqual([]);
  }, 15000);

  test('full-scope peer is refused when hub ack omits session_controls_update', async () => {
    const { hub, sessionId, childReceived } = await startRealHubWithChild({
      clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
      hubCapabilities: [SESSION_ACTIONS_RELAY_CAPABILITY],
    });
    const hubAck = await hub.receive();
    expect(hubAck?.type).toBe('hello_ack');

    await hub.send(
      createHello('owned-device', '2.0.0', {
        resumeSessionId: sessionId,
        clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
      }),
    );
    const childAck = await hub.receive();
    expect(childAck?.type).toBe('hello_ack');

    const req = createSessionControlsUpdateRequest(sessionId, { model: 'gpt-6-luna' });
    const reply = await hub.exchange(req);
    expect(reply).toMatchObject({
      type: 'error',
      code: 'REQUEST_REFUSED',
      details: { requestId: req.id },
    });
    expect(childReceived).toEqual([]);
  }, 15000);

  test('full-scope opted-in peer forwards session_controls_update_request through real HubRelay to child and receives result', async () => {
    const { hub, sessionId, childReceived } = await startRealHubWithChild({
      clientCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
    });
    const hubAck = await hub.receive();
    expect(hubAck?.type).toBe('hello_ack');

    await hub.send(
      createHello('owned-device', '2.0.0', {
        resumeSessionId: sessionId,
        clientCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      }),
    );
    const childAck = await hub.receive();
    expect(childAck?.type).toBe('hello_ack');
    expect((childAck as HelloAckMessage).capabilities).toContain(
      SESSION_CONTROLS_UPDATE_CAPABILITY,
    );

    const req = createSessionControlsUpdateRequest(sessionId, {
      model: 'gpt-6-luna',
      effort: 'high',
    });
    const first = await hub.exchange(req);
    const reply = first?.type === 'ack' ? await hub.receive() : first;
    expect(reply).toMatchObject({
      type: 'session_controls_update_result',
      requestId: req.id,
      sessionId,
      outcome: 'accepted',
      appliedOn: 'immediate',
      controls: { model: { id: 'gpt-6-luna' }, effort: 'high' },
    });
    expect(childReceived).toHaveLength(1);
    expect(childReceived[0]).toMatchObject({
      type: 'session_controls_update_request',
      id: req.id,
      model: 'gpt-6-luna',
      effort: 'high',
    });
  }, 15000);
});
