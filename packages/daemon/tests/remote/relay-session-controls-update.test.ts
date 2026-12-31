/**
 * Tests for Relay `ChildProxy` and `HubRelay` routing of `session_controls_update_request` /
 * `session_controls_update_result`:
 * 1. ChildProxy forwards `session_controls_update_request` only when the attached child advertises
 *    `session_controls_update`, and correlates results strictly 1:1 by request/result type.
 * 2. ChildProxy strips `session_controls_update` at all 3 invalidation sites (`detach_session_ack`,
 *    `session_rotated`, `session_list_response` binding change) and blocks subsequent actions.
 * 3. HubRelay gates `session_controls_update_request` on `peer.scope === 'full'`, non-query mode,
 *    and hub `terminalRoutingAck` listing BOTH `session_actions_relay` and `session_controls_update`.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
    undefined,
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

describe('ChildProxy session_controls_update forwarding and 3-site capability stripping', () => {
  test('forwards session_controls_update_request and enforces 1:1 result type matching', async () => {
    const f = await createChildProxyFixture({
      childCapabilities: [
        SESSION_CONTROLS_CAPABILITY,
        SESSION_CONTROLS_UPDATE_CAPABILITY,
        SESSION_COMPACTION_CAPABILITY,
      ],
    });
    try {
      const req = createSessionControlsUpdateRequest(f.sessionId, {
        model: 'gpt-6-luna',
        effort: 'high',
      });
      expect(await f.proxy.sendSessionAction(req)).toBe(true);
      await waitFor(() => f.childReceived.some((m) => m.id === req.id));

      // A mismatched compact_result carrying the same requestId MUST be dropped!
      f.sendFromChild(createCompactResult(req.id, f.sessionId, 'completed'));
      await Bun.sleep(60);
      expect(f.forwardedToPeer.some((m) => m.type === 'compact_result')).toBe(false);

      // The matching session_controls_update_result IS forwarded to the peer.
      const res = createSessionControlsUpdateResult(req.id, f.sessionId, 'accepted', {
        appliedOn: 'immediate',
        controls: { model: { id: 'gpt-6-luna' }, effort: 'high' },
      });
      f.sendFromChild(res);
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

  test('strips session_controls_update at detach_session_ack, session_rotated, and changedBinding session_list_response', async () => {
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
        const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
        expect(await f.proxy.sendSessionAction(req)).toBe(false);
      } finally {
        await f.cleanup();
      }
    }

    // Site 3: session_list_response with changedBinding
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
        await Bun.sleep(60);
        const req = createSessionControlsUpdateRequest(f.sessionId, { model: 'gpt-6-luna' });
        expect(await f.proxy.sendSessionAction(req)).toBe(false);
      } finally {
        await f.cleanup();
      }
    }
  });
});

describe('HubRelay session_controls_update_request gating', () => {
  test('HubRelay gates session_controls_update_request on full scope, non-query mode, and both hub capabilities', async () => {
    const { HubRelay } = await import('../../src/remote/hub-relay.ts');
    const hubProto = HubRelay.prototype as unknown as {
      route: (peer: Record<string, unknown>, message: ProtocolMessage) => Promise<void>;
    };

    async function invoke(opts: {
      scope: 'full' | 'notifications';
      mode?: 'query';
      hubCaps?: readonly string[];
      proxyAccepts?: boolean;
    }) {
      const sent: ProtocolMessage[] = [];
      let proxyCalls = 0;
      const fakeThis = {
        live: () => true,
        sendRaw: (_cid: string, msg: ProtocolMessage) => sent.push(msg),
      };
      const peer = {
        cid: 'cid-1',
        scope: opts.scope,
        connection: { connectionMode: opts.mode },
        terminalRoutingAck: opts.hubCaps
          ? createHelloAck('0.9.17', null, { capabilities: [...opts.hubCaps] })
          : undefined,
        proxy: {
          sendSessionAction: async () => {
            proxyCalls += 1;
            return opts.proxyAccepts ?? true;
          },
        },
      };
      const req = createSessionControlsUpdateRequest(generateId(), { model: 'sonnet' });
      try {
        await hubProto.route.call(fakeThis, peer, req);
        return { threw: null as string | null, sent, proxyCalls, reqId: req.id };
      } catch (error) {
        return {
          threw: error instanceof Error ? error.message : String(error),
          sent,
          proxyCalls,
          reqId: req.id,
        };
      }
    }

    // Notification-only scope throws NOTIFICATION_SCOPE.
    expect(
      await invoke({
        scope: 'notifications',
        hubCaps: [SESSION_ACTIONS_RELAY_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      }),
    ).toMatchObject({ threw: 'NOTIFICATION_SCOPE', proxyCalls: 0 });

    // Query mode refuses with REQUEST_REFUSED.
    expect(
      await invoke({
        scope: 'full',
        mode: 'query',
        hubCaps: [SESSION_ACTIONS_RELAY_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
      }),
    ).toMatchObject({
      threw: null,
      proxyCalls: 0,
      sent: [expect.objectContaining({ type: 'error', code: 'REQUEST_REFUSED' })],
    });

    // Missing session_controls_update on hub ack refuses with REQUEST_REFUSED.
    expect(
      await invoke({
        scope: 'full',
        hubCaps: [SESSION_ACTIONS_RELAY_CAPABILITY],
      }),
    ).toMatchObject({
      threw: null,
      proxyCalls: 0,
      sent: [expect.objectContaining({ type: 'error', code: 'REQUEST_REFUSED' })],
    });

    // Missing session_actions_relay on hub ack refuses with REQUEST_REFUSED.
    expect(
      await invoke({
        scope: 'full',
        hubCaps: [SESSION_CONTROLS_UPDATE_CAPABILITY],
      }),
    ).toMatchObject({
      threw: null,
      proxyCalls: 0,
      sent: [expect.objectContaining({ type: 'error', code: 'REQUEST_REFUSED' })],
    });

    // Full scope, non-query, both hub capabilities -> forwards to ChildProxy.
    expect(
      await invoke({
        scope: 'full',
        hubCaps: [SESSION_ACTIONS_RELAY_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
        proxyAccepts: true,
      }),
    ).toMatchObject({
      threw: null,
      proxyCalls: 1,
      sent: [],
    });
  });
});
