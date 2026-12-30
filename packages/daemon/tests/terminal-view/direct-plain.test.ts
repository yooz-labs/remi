import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createPing, encodeTerminalViewFrame, serialize } from '@remi/shared';
import { AdapterRegistry } from '../../src/adapters/adapter-registry.ts';
import { createReadinessPublisher } from '../../src/cli/session-launcher.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { terminalServiceFixture, until } from '../helpers/terminal-service-fixture.ts';

const cases = [
  { name: 'signed loopback', peerAddress: null, auth: true, allowed: true },
  { name: 'signed Tailscale IPv4', peerAddress: '100.64.1.2', auth: true, allowed: true },
  { name: 'signed Tailscale IPv6', peerAddress: 'fd7a:115c:a1e0::1', auth: true, allowed: true },
  { name: 'signed LAN', peerAddress: '192.168.1.20', auth: true, allowed: false },
  { name: 'no-auth loopback', peerAddress: null, auth: false, allowed: false },
  { name: 'no-auth Tailscale', peerAddress: '100.64.1.2', auth: false, allowed: false },
];

test.each(cases)(
  'plain WebSocket Terminal view for $name',
  async ({ peerAddress, auth, allowed }) => {
    const f = await terminalServiceFixture({ tls: false, auth });
    try {
      const peer = await f.client();
      const connection = peer.connection();
      const identity = f.bindings.getIdentity(f.sessionId);
      if (!connection || !identity) throw new Error('Expected an attached session with a binding');
      expect(connection.connectionListenerTransport).toBe('public-plain');
      expect(connection.connectionPeerAddress).toBe('127.0.0.1');
      expect(connection.connectionClientPublicKey).toBe(auth ? peer.identity.publicKeyRaw : null);
      // Supply TCP address metadata for peers that need interfaces unavailable in CI.
      // The socket, signed grant, publisher, capture, and request handling are real.
      if (peerAddress) expect(Reflect.set(connection, '_peerAddress', peerAddress)).toBe(true);

      const registry = new AdapterRegistry();
      registry.register(f.adapter);
      const readiness = createReadinessPublisher({
        authEnabled: auth,
        bindingStore: f.bindings,
        capabilitiesForConnection: (_id, options) =>
          options?.terminalView ? ['terminal_view'] : [],
        currentOwnedSession: () => ({
          sessionId: f.sessionId,
          claudeSessionId: identity.harnessSessionId,
          transcriptPath: null,
          identity,
        }),
        daemonTls: undefined,
        harnessRegistry: new HarnessRegistry({}),
        machineDescriptor: () => undefined,
        pendingHarnessBindingPush: new Map(),
        registry,
        relayChildAuthority: new SecurePushStore(join(f.files.home, 'push'), f.trust),
        relayTrust: f.trust,
        REMI_VERSION: 'test',
        sendToConnection: (id, message) => f.server.sendTo(id, message),
        serveMode: false,
        sessionAcceptsChat: () => undefined,
        sessionChatModeFor: () => undefined,
        sessionRegistry: f.registry,
        subagentBoardFor: () => undefined,
        terminalCaptureHost: f.capture,
        terminalViewEnabled: true,
        terminalViewService: { current: f.service },
        endpoints: {
          composerService: undefined,
          browserSessionHost: undefined,
          fileDownloadSessionHost: undefined,
        },
      });
      readiness.publishSessionReadiness(f.sessionId, 'terminal_view');
      expect(f.service.isAvailable(peer.id)).toBe(allowed);
      expect(f.service.isAvailable(peer.id, null)).toBe(false);
      const hello = () => peer.received.find((message) => message.type === 'hello_ack');
      if (!allowed) {
        peer.ws.send(encodeTerminalViewFrame(peer.open()));
        const ping = createPing();
        peer.ws.send(serialize(ping));
        await until(
          () =>
            peer.received.some(
              (message) => message.type === 'pong' && message['pingId'] === ping.id,
            ),
          'ordinary protocol remains available after refused Open',
        );
        expect(hello()).toBeUndefined();
        expect(peer.frames).toEqual([]);
        return;
      }

      await until(() => hello() !== undefined, 'Terminal readiness hello over plain WebSocket');
      expect(hello()?.['capabilities']).toEqual(['terminal_view']);
      const opened = await peer.submit(peer.open());
      if (opened.type !== 'session_terminal_opened') throw new Error('Expected Terminal Open');
      const frame = await peer.submit(peer.read(opened.viewId));
      expect(frame).toMatchObject({
        type: 'session_terminal_snapshot',
        viewId: opened.viewId,
        lines: ['FIRST', '', '', ''],
      });
      expect(await peer.submit(peer.finish(opened.viewId))).toMatchObject({
        type: 'session_terminal_closed',
        viewId: opened.viewId,
      });
      expect(connection.isConnected).toBe(true);
    } finally {
      await f.close();
    }
  },
);
