/** Owned signed WebSocket or encrypted Worker/HubRelay/ChildProxy route, with the production
 * structured writer and a local accountless RPC peer. All PTYs run inert cat. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChatSubmitRequest,
  type DiscoverableSession,
  type ProtocolMessage,
  type UUID,
  createDetachSessionAck,
  createHelloAck,
  createSessionListResponse,
  createTranscriptContent,
  createTranscriptLoadComplete,
  generateId,
  now,
  relayV2,
} from '@remi/shared';
import { WebSocketAdapter } from '../../../../daemon/src/adapters/websocket-adapter';
import { MessageAPI } from '../../../../daemon/src/api/message-api';
import { Authenticator } from '../../../../daemon/src/auth/authenticator';
import { loadOrCreateCapabilityToken } from '../../../../daemon/src/auth/capability-token';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { StructuredChatService } from '../../../../daemon/src/cli/handlers/structured-chat-events';
import { AppServerClient } from '../../../../daemon/src/harness/codex/app-server-client';
import { CodexTextWriter } from '../../../../daemon/src/harness/codex/codex-text-writer';
import { SecurePushStore } from '../../../../daemon/src/notifications/secure-push-store';
import { PTYSession } from '../../../../daemon/src/pty/pty-session';
import { HubRelay } from '../../../../daemon/src/remote/hub-relay';
import { RelayDeviceStore } from '../../../../daemon/src/remote/relay-device-store';
import { SessionBindingStore } from '../../../../daemon/src/session/session-binding-store';
import {
  SessionRegistry,
  normalizeHarnessSession,
} from '../../../../daemon/src/session/session-registry';
import { SessionRegistryFile } from '../../../../daemon/src/session/session-registry-file';
import { SessionStore } from '../../../../daemon/src/session/session-store';
import { FakeAppServer } from '../../../../daemon/tests/helpers/fake-app-server';
import { noProfilesRelayPolicy } from '../../../../daemon/tests/helpers/no-profiles-policy';
import { startWorker } from '../../../../signaling/tests/e2e/harness';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const [mode, device] = process.argv.slice(2);
if (
  !device ||
  !mode ||
  !['direct', 'relay', 'no-capability', 'unsigned', 'native-failed-turn'].includes(mode)
) {
  throw new Error('Owned route and public identity required');
}
const lifecycle = createFixtureLifecycle();
const root = mkdtempSync(join(tmpdir(), 'remi-native-structured-'));
const live = new SessionRegistryFile(join(root, 'live'));
mkdirSync(live.dirPath, { recursive: true });
process.env['REMI_HOME'] = root;
console.log = (...args) => console.error(...args);
const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const trust = new IdentityStore(root);
const relayRoute = mode === 'relay';
let legacy = 0;
let ptyBytes = 0;
let admissions = 0;
let hubOrChildHelloCount = 0;
const childMetadata: Array<{ sessionId: string; keys: string[] }> = [];
const children: Awaited<ReturnType<typeof startChild>>[] = [];
const requestLog: Array<{ sessionId: UUID; seq: number; keys: string[]; digest: string }> = [];
const rpcLog: Array<{ method: string; digest: string }> = [];

// The Adapter owns its kernel-selected listener. Observe its actual port after starting it.
function boundPort(adapter: WebSocketAdapter): number {
  const port = (adapter as unknown as { server: { port: number } }).server.port;
  if (!port || port === 18765) throw new Error('Invalid owned port');
  return port;
}

async function startChild(
  identity: Awaited<ReturnType<IdentityStore['unlock']>>,
  client: AppServerClient,
  waiting: boolean,
) {
  const sessionId = generateId();
  let threadId =
    mode === 'native-failed-turn'
      ? (
          await client.request<{ thread: { id: UUID } }>('thread/start', {
            cwd: root,
            ephemeral: false,
          })
        ).thread.id
      : generateId();
  let bound = !waiting;
  let visibleBinding = bound ? threadId : undefined;
  let held = false;
  let withheld = false;
  let status: 'idle' | 'active' | 'systemError' = 'idle';
  let activeTurn = generateId();
  let lastInput = '';
  let epoch = {};
  const registry = new SessionRegistry();
  const bindings = new SessionBindingStore(
    new SessionStore(join(root, `session-${sessionId}.json`)),
  );
  const pty = new PTYSession(
    { command: '/bin/cat', cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin' } },
    {
      onData(data) {
        ptyBytes += Buffer.byteLength(data);
      },
      onStatusChange() {},
      onExit() {},
      onError(error) {
        throw error;
      },
    },
  );
  lifecycle.addCleanup(() => pty.close(2000));
  const writer = new CodexTextWriter({
    client,
    current: () => (bound ? { threadId, epoch } : null),
    blocked: () => held,
  });
  const runtime = normalizeHarnessSession({
    pty,
    decisions: {
      answerValidity: () => ({ kind: 'closed' }),
      answerHeld: () => 'unknown',
      retireQuestion() {},
      isHeld: () => false,
      hasMainHold: () => held,
      hasOpenHookPrompt: () => held,
      noteTerminalEscape() {},
      forceRelease: () => ({ resolved: 0 }),
    },
    acceptsTypedChat: false,
    structuredChat: {
      context: () => (bound ? epoch : null),
      submit: (request, guard, commit) =>
        writer.send(
          {
            id: request.id,
            text: request.content,
            threadId: request.binding.harnessSessionId,
          },
          guard,
          commit,
        ),
    },
    start: () => pty.start(),
    dispose: () => writer.close(),
  });
  const api = new MessageAPI({ sessionId });
  registry.registerSession(sessionId, root, runtime, api, true);
  lifecycle.addCleanup(() => registry.shutdown());
  const service = new StructuredChatService({
    identityStore: trust,
    relayAuthority: new SecurePushStore(root, trust),
    sessions: registry,
    bindings,
    harnessFor: (id) => (id === sessionId ? runtime : undefined),
    directAdapter: () => adapter,
  });
  const hello = (id: UUID) =>
    adapter.sendRaw(
      id,
      createHelloAck('owned-source', sessionId, {
        harness: 'codex',
        ...(visibleBinding && {
          binding: {
            identity: { harness: 'codex', harnessSessionId: visibleBinding },
            transcriptPath: null,
          },
        }),
        attachState: registry.getAttachmentToken(id) ? 'attached' : 'queued',
        capabilities:
          mode === 'no-capability' || (!service.isAvailable(id) && mode !== 'unsigned')
            ? []
            : ['structured_chat', 'terminal_view'],
        acceptsTypedChat: true,
      }),
    );
  const row = (): DiscoverableSession => {
    const [own] = registry.listSessions();
    if (!own) throw new Error('Fixture runtime is not registered');
    return {
      ...own,
      ...(visibleBinding && { harnessSessionId: visibleBinding }),
      name: waiting ? 'Owned first Codex' : 'Owned second Codex',
      harness: 'codex',
      wsPort: boundPort(adapter),
      acceptsTypedChat: true,
    };
  };
  const adapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port: 0,
      ...(mode !== 'unsigned' && {
        authenticator: new Authenticator({ identity, identityStore: trust }),
      }),
      ...(relayRoute && {
        capabilityToken: loadOrCreateCapabilityToken(join(root, 'capability.key')),
      }),
    },
    {
      onConnect(id) {
        hubOrChildHelloCount++;
        registry.attachConnection(sessionId, id);
        hello(id);
      },
      onDisconnect(id) {
        registry.detachConnection(id);
        service.forgetConnection(id);
      },
      onSessionListRequest(id, request) {
        adapter.sendRaw(id, createSessionListResponse([row()], request));
      },
      onUserInput() {
        legacy++;
      },
      async onStructuredChat(id, request) {
        requestLog.push({
          sessionId: request.sessionId,
          seq: request.seq,
          keys: Object.keys(request).sort(),
          digest: digest(request.content),
        });
        await service.handle(id, request, (result) => {
          if (!withheld) adapter.sendRaw(id, result);
        });
      },
      onTranscriptLoadRequest(id, session, request) {
        const time = now();
        if (lastInput)
          adapter.sendRaw(
            id,
            createTranscriptContent(
              session,
              generateId(),
              'user',
              lastInput,
              {
                id: generateId(),
                sessionId: session,
                sender: 'user',
                content: lastInput,
                createdAt: time,
                state: 'delivered',
                stateChangedAt: time,
                isEditing: false,
                bullets: [],
              },
              false,
            ),
          );
        adapter.sendRaw(id, createTranscriptLoadComplete(session, lastInput ? 1 : 0, request));
      },
    },
  );
  lifecycle.addCleanup(async () => {
    service.close();
    runtime.dispose();
    await adapter.stop();
  });
  await pty.start();
  await adapter.start();
  const port = boundPort(adapter);
  bindings.preAssign({
    remiSessionId: sessionId,
    claudeSessionId: null,
    projectPath: root,
    port,
    pid: process.pid,
    startedAt: now(),
    exitedAt: null,
    exitCode: null,
    harness: 'codex',
    harnessSessionId: bound ? threadId : null,
  });
  live.register({
    sessionId,
    pid: process.pid,
    wsPort: port,
    hookPort: 1,
    projectPath: root,
    name: 'owned native Codex',
    harness: 'codex',
    startedAt: now(),
  });
  const pushHello = () => {
    for (const socket of adapter.directConnections()) hello(socket.id);
  };
  return {
    sessionId,
    port,
    row,
    adapter,
    owns: (id: unknown) => id === threadId,
    thread: () => ({
      id: threadId,
      ephemeral: false,
      parentThreadId: null,
      status: { type: status, activeFlags: [] },
    }),
    turns: () => ({ data: [{ id: activeTurn, status: 'inProgress' }] }),
    record(method: string, text: string) {
      if (method === 'turn/start') activeTurn = generateId();
      status = 'active';
      lastInput = text;
      rpcLog.push({ method, digest: digest(text) });
      return activeTurn;
    },
    control(command: string) {
      switch (command) {
        case 'bind':
        case 'show-binding':
          bound = true;
          visibleBinding = threadId;
          bindings.updateHarnessIdentity(sessionId, 'codex', threadId);
          pushHello();
          break;
        case 'rotate-hidden':
          threadId = generateId();
          epoch = {};
          status = 'idle';
          bindings.updateHarnessIdentity(sessionId, 'codex', threadId);
          break;
        case 'held':
          held = true;
          break;
        case 'release':
          held = false;
          break;
        case 'withhold':
          withheld = true;
          break;
        case 'respond':
          withheld = false;
          break;
        case 'failed-turn':
          status = 'systemError';
          break;
        case 'close-child':
          for (const socket of adapter.directConnections())
            adapter.closeConnection(socket.id, 'owned child-owner loss');
          break;
        case 'detach':
          for (const socket of adapter.directConnections()) {
            registry.detachConnection(socket.id);
            adapter.sendRaw(socket.id, createDetachSessionAck(sessionId, true));
          }
          break;
        case 'reattach':
          for (const socket of adapter.directConnections()) {
            registry.attachConnection(sessionId, socket.id);
            hello(socket.id);
          }
          break;
        default:
          throw new Error('Unknown fixture command');
      }
    },
  };
}

async function nativeAppServer(cli: string) {
  if (!cli.startsWith('/') || !existsSync(cli))
    throw new Error('Absolute owned Codex executable required');
  let requests = 0;
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.endsWith('/responses')) requests++;
      return Response.json(
        { error: { message: 'owned fatal model response', type: 'invalid_request_error' } },
        { status: 400 },
      );
    },
  });
  lifecycle.addCleanup(() => {
    void provider.stop(true);
  });
  const state = join(root, 'native-codex');
  const home = join(root, 'native-home');
  const socket = join(root, 'native.sock');
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(
    join(state, 'config.toml'),
    [
      'cli_auth_credentials_store = "file"',
      'model = "gpt-5.4-mini"',
      'model_provider = "fixture"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      'web_search = "disabled"',
      '[analytics]',
      'enabled = false',
      '[model_providers.fixture]',
      'name = "Owned failing provider"',
      `base_url = "http://127.0.0.1:${provider.port}/v1"`,
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n'),
    { mode: 0o600 },
  );
  const sandbox = `(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:${provider.port}"))`;
  const native = Bun.spawn(
    [
      '/usr/bin/sandbox-exec',
      '-p',
      sandbox,
      cli,
      'app-server',
      '--strict-config',
      '--listen',
      `unix://${socket}`,
    ],
    {
      cwd: root,
      env: { HOME: home, CODEX_HOME: state, TMPDIR: root, PATH: '/usr/bin:/bin' },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    },
  );
  lifecycle.addCleanup(async () => {
    native.kill('SIGTERM');
    await Promise.race([native.exited, Bun.sleep(1800)]);
    if (native.exitCode === null && native.signalCode === null) native.kill('SIGKILL');
    await native.exited;
  });
  await lifecycle.until(() => existsSync(socket), 'owned native Codex socket', 6000);
  return { socket, requestCount: () => requests };
}

try {
  lifecycle.addCleanup(() => rmSync(root, { recursive: true, force: true }));
  await trust.generate();
  const { fingerprint: deviceFingerprint } = await trust.addAuthorizedKey(
    device,
    'owned-native-structured',
  );
  const machine = await trust.unlock();
  const native =
    mode === 'native-failed-turn'
      ? await nativeAppServer(process.env['REMI_NATIVE_CODEX_ACCOUNTLESS'] ?? '')
      : undefined;
  const upstream = native ? undefined : FakeAppServer.start();
  if (upstream) lifecycle.addCleanup(() => upstream.stop());
  const socket = native?.socket ?? upstream?.socketPath;
  if (!socket) throw new Error('Owned app-server socket required');
  const client = new AppServerClient(
    {
      socketPath: () => socket,
      clientInfo: { name: 'owned-native', title: null, version: 'fixture' },
    },
    () => {},
  );
  lifecycle.addCleanup(() => client.stop());
  if (upstream) {
    const childFor = (value: unknown) => {
      const child = children.find((candidate) => candidate.owns(value));
      if (!child) throw new Error('Unknown fixture thread');
      return child;
    };
    upstream.onRequest('account/read', () => ({ account: null }));
    upstream.onRequest('thread/read', (params) => ({
      thread: childFor((params as { threadId: string }).threadId).thread(),
    }));
    upstream.onRequest('thread/turns/list', (params) =>
      childFor((params as { threadId: string }).threadId).turns(),
    );
    for (const method of ['turn/start', 'turn/steer']) {
      upstream.onRequest(method, (params) => {
        const value = params as { threadId: string; input: [{ text: string }] };
        const turnId = childFor(value.threadId).record(method, value.input[0].text);
        return method === 'turn/start' ? { turn: { id: turnId } } : { turnId };
      });
    }
  }
  client.start();
  await lifecycle.until(() => client.state === 'ready', 'owned app-server readiness', 5000);
  const { account } = await client.request<{ account: unknown }>('account/read', {
    refreshToken: false,
  });
  if (account !== null) throw new Error('Fixture must remain accountless');
  const first = await startChild(machine, client, mode === 'direct' || relayRoute);
  children.push(first);
  if (relayRoute) children.push(await startChild(machine, client, false));
  let relay: HubRelay | undefined;
  let port = first.port;
  let relayURL: string | undefined;
  const ports = children.map((child) => child.port);
  if (relayRoute) {
    await new RelayDeviceStore(root, trust).add(device, 'owned-native-structured');
    const worker = await startWorker();
    lifecycle.addCleanup(() => Promise.race([worker.stop(), Bun.sleep(10000)]));
    relayURL = worker.wsUrl;
    const admitted = Promise.withResolvers<void>();
    relay = new HubRelay(
      {
        relayUrl: worker.wsUrl,
        identity: machine,
        trust,
        dir: root,
        registry: live,
        remotePolicy: noProfilesRelayPolicy(root),
        log: (line) => {
          if (line === 'Relay control admitted') admitted.resolve();
        },
      },
      {
        onConnect(id) {
          admissions++;
          relay?.sendRaw(
            id,
            createHelloAck('owned-native-hub', null, { capabilities: ['workspaces'] }),
          );
        },
        onSessionListRequest(id, request) {
          relay?.sendRaw(
            id,
            createSessionListResponse(
              children.map((child) => child.row()),
              request,
            ),
          );
        },
      },
    );
    lifecycle.addCleanup(() => relay?.stop());
    const observed = relay as unknown as {
      route(peer: unknown, message: ProtocolMessage): Promise<void>;
    };
    const route = observed.route.bind(relay);
    observed.route = async (peer, message) => {
      if (message.type === 'hello' && message.resumeSessionId) {
        childMetadata.push({
          sessionId: message.resumeSessionId,
          keys: Object.keys(message).sort(),
        });
      }
      await route(peer, message);
    };
    await relay.start();
    await admitted.promise;
  } else if (mode !== 'unsigned') {
    const hub = new WebSocketAdapter(
      {
        host: '127.0.0.1',
        port: 0,
        authenticator: new Authenticator({ identity: machine, identityStore: trust }),
      },
      {
        onConnect(id) {
          admissions++;
          hub.sendRaw(id, createHelloAck('owned-native-hub', null));
        },
        onSessionListRequest(id, request) {
          hub.sendRaw(
            id,
            createSessionListResponse(
              children.map((child) => child.row()),
              request,
              ports,
            ),
          );
        },
        onUserInput() {
          legacy++;
        },
      },
    );
    lifecycle.addCleanup(() => hub.stop());
    await hub.start();
    port = boundPort(hub);
  }
  out({
    mode,
    port,
    ports,
    relayURL,
    account,
    sessionIDs: children.map((child) => child.sessionId),
    publicKey: machine.publicKeyRaw,
    machinePublicKey: relayV2.b64u(Buffer.from(machine.publicKeyRaw, 'base64')),
  });
  for await (const line of lifecycle.lines) {
    if (line === 'stop') break;
    if (line === 'stats') {
      out({
        admissions,
        childHellos: hubOrChildHelloCount,
        childMetadata,
        legacy,
        ptyBytes,
        requestLog,
        rpcLog,
        openChildren: children.map((child) => child.adapter.connectionCount),
      });
    } else if (line === 'wait-native-failure') {
      if (!native) throw new Error('Owned native app-server required');
      const deadline = Date.now() + 8000;
      let status = '';
      do {
        const read = await client.request<{ thread: { status: { type: string } } }>('thread/read', {
          threadId: first.thread().id,
          includeTurns: false,
        });
        status = read.thread.status.type;
        if (status === 'systemError') break;
        await Bun.sleep(25);
      } while (Date.now() < deadline);
      out({ command: line, status, providerRequests: native.requestCount() });
    } else if (line.startsWith('wait-rpc ')) {
      const requested = line.slice('wait-rpc '.length);
      await lifecycle.until(
        () => rpcLog.some((step) => step.digest === requested),
        'owned RPC ingress',
        3000,
      );
      out({ command: line });
    } else if (line === 'host-request') {
      const request: ChatSubmitRequest = {
        type: 'chat_submit_request',
        id: generateId(),
        timestamp: now(),
        sessionId: first.sessionId,
        seq: 1,
        binding: { harness: 'codex', harnessSessionId: first.thread().id },
        content: 'owned host-direction control',
      };
      if (relay) relay.broadcast(request);
      else first.adapter.broadcast(request);
      out({ command: line });
    } else {
      if (line === 'revoke') trust.removeAuthorizedKey(deviceFingerprint);
      else if (line === 'regrant') await trust.addAuthorizedKey(device, 'owned-native-structured');
      else first.control(line);
      out({ command: line });
    }
  }
} finally {
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
