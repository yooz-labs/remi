import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import {
  TERMINAL_INPUT_CAPABILITY,
  type TerminalViewMessage,
  createAuthResponse,
  createHello,
  createIdentity,
  createPing,
  createPong,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { AdapterRegistry } from '../../src/adapters/adapter-registry.ts';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { createReadinessPublisher } from '../../src/cli/session-launcher.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import type { WebSocketServer } from '../../src/server/websocket-server.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TerminalCaptureHost } from '../../src/terminal/capture-host.ts';
import { TerminalViewService } from '../../src/terminal/view-service.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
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
          options?.terminalView ? ['terminal_view', TERMINAL_INPUT_CAPABILITY] : [],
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
        peer.ws.send(
          encodeTerminalViewFrame({
            type: 'session_terminal_input',
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            sessionId: f.sessionId,
            viewId: 'AAAAAAAAAAAAAAAAAAAAAA',
            data: Buffer.from('x').toString('base64url'),
          }),
        );
        const ping = createPing();
        peer.ws.send(serialize(ping));
        await until(
          () =>
            peer.received.some(
              (message) => message.type === 'pong' && message['pingId'] === ping.id,
            ),
          'ordinary protocol remains available after refused Open and Input',
        );
        expect(hello()).toBeUndefined();
        expect(peer.frames).toEqual([]);
        return;
      }

      await until(() => hello() !== undefined, 'Terminal readiness hello over plain WebSocket');
      expect(hello()?.['capabilities']).toEqual(['terminal_view', TERMINAL_INPUT_CAPABILITY]);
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

test.each([
  { name: 'signed loopback WS', peerAddress: null },
  { name: 'signed Tailscale IPv4 WS', peerAddress: '100.64.1.2' },
  { name: 'signed Tailscale IPv6 WS', peerAddress: 'fd7a:115c:a1e0::1' },
])('plain WebSocket interactive terminal input succeeds for $name', async ({ peerAddress }) => {
  const files = directTlsFixture();
  const sessionId = randomUUID();
  const binding = { harness: 'claude' as const, harnessSessionId: randomUUID() };
  const stdinPath = join(files.home, 'stdin.bin');
  const readyPath = join(files.home, 'ready');
  const registry = new SessionRegistry();
  const bindings = new SessionBindingStore(new SessionStore(join(files.home, 'sessions.json')));
  const capture = new TerminalCaptureHost(files.home);
  const pty = new PTYSession(
    {
      command: process.execPath,
      args: [
        '--no-env-file',
        '-e',
        `const fs = require('node:fs');
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => fs.appendFileSync(${JSON.stringify(stdinPath)}, chunk));
process.stdin.resume();
process.stdout.write('PLAIN_READY', () => fs.writeFileSync(${JSON.stringify(readyPath)}, 'ok'));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);`,
      ],
      cwd: files.work,
      env: files.env,
      size: { cols: 40, rows: 4 },
    },
    {},
  );
  const trust = new IdentityStore(join(files.home, 'auth'));
  await trust.generate();
  const authenticator = new Authenticator({
    identity: await trust.unlock(),
    identityStore: trust,
  });
  let service: TerminalViewService | undefined;
  let adapter: WebSocketAdapter | undefined;
  let ws: WebSocket | undefined;
  try {
    expect(await capture.prepare(sessionId, pty)).toBe(true);
    await pty.start();
    await until(() => fs.existsSync(readyPath), 'plain interactive PTY child ready');
    registry.registerSession(sessionId, files.work, pty, new MessageAPI({ sessionId }), true);
    bindings.preAssign({
      remiSessionId: sessionId,
      harness: binding.harness,
      claudeSessionId: binding.harnessSessionId,
      projectPath: files.work,
      port: 1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
    });
    await until(() => {
      const frame = capture.contextFor(sessionId)?.borrow();
      frame?.release();
      return Boolean(frame);
    }, 'plain interactive snapshot ready');

    const connectionIds: string[] = [];
    adapter = new WebSocketAdapter(
      { port: 0, host: '127.0.0.1', authenticator },
      {
        onConnect(id) {
          registry.attachConnection(sessionId, id);
          connectionIds.push(id);
        },
        onDisconnect(id) {
          registry.detachConnection(id);
          service?.forgetConnection(id);
        },
        onTerminalView(id, ingress) {
          service?.handle(id, ingress);
        },
      },
    );
    const runtime = {};
    service = new TerminalViewService({
      identityStore: trust,
      sessions: registry,
      bindings,
      capture,
      directAdapter: () => adapter,
      runtimeFor: (id) => (id === sessionId ? runtime : undefined),
    });
    await adapter.start();
    const server = Reflect.get(adapter, 'server') as WebSocketServer;
    const clientIdentity = await unlockIdentity(await createIdentity());
    await trust.addAuthorizedKey(clientIdentity.publicKeyRaw, 'plain-input-peer');

    ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const frames: TerminalViewMessage[] = [];
    let helloAcked = false;
    let helloId = '';
    ws.onmessage = async (event) => {
      const text = String(event.data);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const terminal = decodeTerminalViewFrame(text);
      if (terminal) frames.push(terminal);
      if (parsed['type'] === 'auth_challenge') {
        ws?.send(
          serialize(
            createAuthResponse(
              clientIdentity.publicKeyRaw,
              await sign(clientIdentity.privateKey, fromBase64(String(parsed['challenge']))),
              clientIdentity.fingerprint,
            ),
          ),
        );
      } else if (parsed['type'] === 'auth_result' && parsed['success']) {
        const hello = createHello(randomUUID(), 'plain-input-client');
        helloId = hello.id;
        ws?.send(serialize(hello));
      } else if (
        parsed['type'] === 'ack' &&
        (parsed['ack'] as { messageId?: string } | undefined)?.messageId === helloId
      ) {
        helloAcked = true;
      } else if (parsed['type'] === 'ping') {
        ws?.send(serialize(createPong(String(parsed['id']))));
      }
    };
    await until(() => helloAcked && connectionIds.length === 1, 'plain input client connected');
    const connId = connectionIds[0] as string;
    const connection = adapter.getDirectConnection(connId);
    if (!connection) throw new Error('Expected connected peer');
    if (peerAddress) expect(Reflect.set(connection, '_peerAddress', peerAddress)).toBe(true);

    const openId = randomUUID();
    ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: openId,
        timestamp: new Date().toISOString(),
        sessionId,
        binding,
      }),
    );
    await until(
      () => frames.some((f) => f.type === 'session_terminal_opened' && f.requestId === openId),
      'plain interactive open',
    );
    const opened = frames.find(
      (f) => f.type === 'session_terminal_opened' && f.requestId === openId,
    );
    if (opened?.type !== 'session_terminal_opened') throw new Error('Missing opened reply');

    const payload = Buffer.from('echo ok\r', 'utf8');
    const inputId = randomUUID();
    ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_input',
        id: inputId,
        timestamp: new Date().toISOString(),
        sessionId,
        viewId: opened.viewId,
        data: payload.toString('base64url'),
      }),
    );
    await until(
      () =>
        frames.some((f) => f.type === 'session_terminal_input_result' && f.requestId === inputId),
      'plain interactive input result',
    );
    expect(
      frames.find((f) => f.type === 'session_terminal_input_result' && f.requestId === inputId),
    ).toMatchObject({
      type: 'session_terminal_input_result',
      viewId: opened.viewId,
      acceptedBytes: payload.byteLength,
    });
    await until(
      () => fs.existsSync(stdinPath) && fs.readFileSync(stdinPath).byteLength >= payload.byteLength,
      'plain interactive PTY received exact bytes',
    );
    expect(fs.readFileSync(stdinPath)).toEqual(payload);
    expect(pty.input.state).toBe('draft');
  } finally {
    ws?.close();
    service?.close();
    await adapter?.stop();
    await pty.close(1000);
    await capture.closeAll();
    files.cleanup();
  }
});
