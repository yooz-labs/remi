import { fullGC, heapStats } from 'bun:jsc';
/** Production hub, child proxy and terminal service over the source Worker and a real PTY. */
import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  type Question,
  type TerminalViewRequest,
  createAgentOutput,
  createAnswer,
  createAuthResponse,
  createDetachSession,
  createDetachSessionAck,
  createHello,
  createHelloAck,
  createPing,
  createPong,
  createQuestion,
  createSessionListRequest,
  createSessionListResponse,
  deserialize,
  encodeTerminalViewFrame,
  fromBase64,
  hubSupport,
  now,
  relayV2,
  serialize,
  sign,
} from '@remi/shared';
import { WebSocketAdapter } from '../../packages/daemon/src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../packages/daemon/src/api/message-api.ts';
import { Authenticator } from '../../packages/daemon/src/auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../../packages/daemon/src/auth/capability-token.ts';
import { IdentityStore } from '../../packages/daemon/src/auth/identity-store.ts';
import {
  connectionDeviceKey,
  readConnectionAuthorizationEpoch,
} from '../../packages/daemon/src/auth/relay-chat-authority.ts';
import { HUB_CAPABILITIES } from '../../packages/daemon/src/cli/capabilities.ts';
import {
  createInputHandlers,
  gateAnswerDeps,
} from '../../packages/daemon/src/cli/handlers/input-events.ts';
import { SecurePushStore } from '../../packages/daemon/src/notifications/secure-push-store.ts';
import { PermissionRelayGate } from '../../packages/daemon/src/permission-relay/permission-relay-gate.ts';
import { PTYSession } from '../../packages/daemon/src/pty/pty-session.ts';
import type { ChildProxy } from '../../packages/daemon/src/remote/child-proxy.ts';
import { HubRelay } from '../../packages/daemon/src/remote/hub-relay.ts';
import { RelayDeviceStore } from '../../packages/daemon/src/remote/relay-device-store.ts';
import { SessionBindingStore } from '../../packages/daemon/src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../packages/daemon/src/session/session-registry-file.ts';
import { SessionRegistry } from '../../packages/daemon/src/session/session-registry.ts';
import { SessionStore } from '../../packages/daemon/src/session/session-store.ts';
import {
  InterprocessFileLockError,
  withInterprocessFileLockNonblocking,
} from '../../packages/daemon/src/storage/interprocess-file-lock.ts';
import { TerminalCaptureHost } from '../../packages/daemon/src/terminal/capture-host.ts';
import type { BoundedScreen } from '../../packages/daemon/src/terminal/screen.ts';
import { TerminalViewService } from '../../packages/daemon/src/terminal/view-service.ts';
import { until } from '../../packages/daemon/tests/helpers/browser-link-service-fixture.ts';
import {
  FAKE_CLAUDE,
  collect,
  installFakeAgents,
} from '../../packages/daemon/tests/helpers/fake-agent-clis.ts';
import {
  grantLockProcess,
  revokeGrantInProcess,
} from '../../packages/daemon/tests/helpers/grant-lock-process.ts';
import { noProfilesRelayPolicy } from '../../packages/daemon/tests/helpers/no-profiles-policy.ts';
import { tapWorker } from '../../packages/daemon/tests/helpers/worker-tap.ts';
import {
  type PeerEvent,
  type TerminalPeerMessage,
  openTerminalPeer,
} from '../../packages/daemon/tests/terminal/relay-terminal-peer.ts';
import { clientUrl } from '../../packages/signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../packages/signaling/tests/e2e/harness.ts';

const screenText = ['owned terminal one', 'owned terminal two', 'owned terminal three'] as const;
interface Options {
  readonly advertised?: boolean;
  readonly enabled?: boolean;
  readonly separateDevice?: boolean;
  readonly secondDevice?: boolean;
  readonly announceApprovals?: boolean;
  readonly styledHub?: boolean;
  readonly styledChild?: boolean;
  readonly inputHub?: boolean;
  readonly inputChild?: boolean;
  readonly recordInput?: boolean;
  readonly measure?: boolean;
}

async function withTerminal<T>(
  run: (f: Awaited<ReturnType<typeof startTerminal>>) => Promise<T>,
  options: Options = {},
) {
  const cleanups: (() => unknown)[] = [];
  const errors: unknown[] = [];
  let result: T | undefined;
  try {
    const f = await startTerminal(cleanups, options);
    result = await run(f);
  } catch (error) {
    errors.push(error);
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Owned relay terminal test and cleanup');
  return result as T;
}

async function startTerminal(
  cleanups: (() => unknown)[],
  {
    advertised = true,
    enabled = true,
    separateDevice = false,
    secondDevice = false,
    announceApprovals = false,
    styledHub = true,
    styledChild = true,
    inputHub = true,
    inputChild = true,
    recordInput = false,
    measure = false,
  }: Options,
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'remi-terminal-relay-')));
  cleanups.push(() => rmSync(home, { force: true, recursive: true }));
  const userHome = join(home, 'user');
  mkdirSync(userHome, { mode: 0o700 });
  const worker = await startWorker();
  cleanups.push(() => worker.stop());
  const workerPort = Number(new URL(worker.wsUrl).port);
  if (workerPort >= 18765 && workerPort <= 18785)
    throw new Error('Worker selected a reserved port');
  const wire = tapWorker(worker.wsUrl);
  cleanups.push(wire.stop);

  const trust = new IdentityStore(home);
  await trust.generate();
  const machine = await trust.unlock();
  const deviceHome = join(home, 'device');
  const deviceStore = new IdentityStore(deviceHome);
  await deviceStore.generate();
  const device = await deviceStore.unlock();
  await trust.addAuthorizedKey(device.publicKeyRaw, 'owned terminal device');
  const enrollment = new RelayDeviceStore(home, trust);
  await enrollment.add(device.publicKeyRaw, 'owned terminal device');
  const otherDeviceHome = join(home, 'other-device');
  if (secondDevice) {
    const store = new IdentityStore(otherDeviceHome);
    await store.generate();
    const other = await store.unlock();
    await trust.addAuthorizedKey(other.publicKeyRaw, 'second terminal device');
    await enrollment.add(other.publicKeyRaw, 'second terminal device');
  }
  const authority = new SecurePushStore(home, trust);
  const sessions = new SessionRegistry();
  const bindings = new SessionBindingStore(new SessionStore(join(home, 'sessions.json')));
  const live = new SessionRegistryFile(join(home, 'live'));
  const capture = new TerminalCaptureHost(home);
  const sessionId = randomUUID();
  const prefix = join(home, 'pty');
  const stdinPath = `${prefix}.stdin.bin`;
  const binding = { harness: 'claude' as const, harnessSessionId: randomUUID() };
  const pty = new PTYSession(
    {
      command: process.execPath,
      args: recordInput
        ? [
            '--no-env-file',
            '-e',
            `const fs = require('node:fs');
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => fs.appendFileSync(${JSON.stringify(stdinPath)}, chunk));
process.stdin.resume();
let sequence = 0;
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(`${prefix}.command`)})) return;
  const cmd = JSON.parse(fs.readFileSync(${JSON.stringify(`${prefix}.command`)}, 'utf8'));
  if (cmd.sequence <= sequence) return;
  sequence = cmd.sequence;
  if (cmd.kind === 'output') process.stdout.write(Buffer.from(cmd.output, 'base64'));
}, 5);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
process.stdout.write(${JSON.stringify(screenText[0])}, () => fs.writeFileSync(${JSON.stringify(`${prefix}.ready`)}, 'ok'));`,
          ]
        : [
            '--no-env-file',
            join(import.meta.dir, '../../packages/daemon/tests/helpers/terminal-output-child.ts'),
            '--owned-output-child',
            prefix,
            screenText[0] as string,
          ],
      cwd: home,
      env: { HOME: userHome, REMI_HOME: home, TMPDIR: tmpdir(), PATH: '/usr/bin:/bin' },
      size: measure ? { cols: 240, rows: 60 } : { cols: 40, rows: 4 },
    },
    {},
  );
  cleanups.push(async () => {
    await pty.close(1000);
    if (pty.childPid !== null) {
      expect(pty.isRunning).toBe(false);
      if (!recordInput) {
        expect(JSON.parse(readFileSync(`${prefix}.input`, 'utf8')).inputBytes).toBe(0);
      }
    }
    const released = await capture.closeAll();
    if (measure) {
      expect(released).toBe(true);
      expect(Reflect.get(capture, 'captures').size).toBe(0);
      expect(
        JSON.parse(readFileSync(join(home, 'terminal-view/reservations.json'), 'utf8')).records,
      ).toEqual([]);
    }
  });
  const stackBaseline = measure ? retainedHeap() : 0;
  expect(await capture.prepare(sessionId, pty)).toBe(true);
  await pty.start();
  await until(() => existsSync(`${prefix}.ready`), 'owned PTY ready');
  sessions.registerSession(sessionId, home, pty, new MessageAPI({ sessionId }), true);
  const session = sessions.getSession(sessionId);
  if (!session) throw new Error('Missing owned PTY');
  bindings.preAssign({
    remiSessionId: sessionId,
    harness: binding.harness,
    claudeSessionId: binding.harnessSessionId,
    projectPath: home,
    port: 0,
    pid: process.pid,
    startedAt: now(),
    exitedAt: null,
    exitCode: null,
  });

  const service = new TerminalViewService({
    identityStore: trust,
    relayAuthority: authority,
    sessions,
    bindings,
    capture,
    directAdapter: () => adapter,
    runtimeFor: () => session.runtime,
    enabled: () => enabled,
  });
  const question: Question = {
    id: randomUUID(),
    text: 'Allow Bash to run pwd?',
    source: 'hook',
    answerPath: 'structured',
    allowsFreeText: false,
    isAnswered: false,
    options: [
      { label: 'Yes', value: '1', isRecommended: true, isYes: true, isNo: false },
      { label: 'No', value: '2', isRecommended: false, isYes: false, isNo: true },
    ],
  };
  const gate = new PermissionRelayGate(
    {
      sessionRegistry: sessions,
      isInSubagentContext: () => false,
      hasLocalTerminal: false,
      holdMs: 30_000,
      terminalPromptMs: 30_000,
      escalate: () => {
        sessions.addQuestion(sessionId, question);
        if (announceApprovals) {
          for (const { id } of adapter.directConnections())
            adapter.sendRaw(id, createQuestion(question, sessionId, binding));
        }
        return question.id;
      },
    },
    sessionId,
  );
  cleanups.push(() => gate.cancelStale('owned terminal test closing'));
  let committedApprovals = 0;
  const input = createInputHandlers({
    sessionRegistry: sessions,
    bindingStore: bindings,
    send: (id, message) => adapter.sendRaw(id, message),
    ...gateAnswerDeps(() => gate),
    ...(announceApprovals && {
      prepareAnswerCommit: (id) => {
        const connection = adapter.getDirectConnection(id);
        const key = connection && connectionDeviceKey(connection);
        const proxy = connection?.structuredChatProxyAuthority;
        if (!connection || !key || !proxy) return null;
        const epoch = readConnectionAuthorizationEpoch(connection, trust, authority);
        const attachment = sessions.getAttachmentToken(id);
        if (!epoch || !attachment) return null;
        return (effect) =>
          trust.withAuthorizationEpochNonblocking(key, (current) => {
            if (
              current !== epoch ||
              !authority.isCurrentFullAuthorityInsideLock(proxy, current) ||
              adapter.getDirectConnection(id) !== connection ||
              sessions.getAttachmentToken(id) !== attachment
            )
              return { kind: 'refused' };
            committedApprovals++;
            return { kind: 'committed', value: effect() };
          });
      },
    }),
  });
  const adapter: WebSocketAdapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port: 0,
      capabilityToken: loadOrCreateCapabilityToken(join(home, 'capability.key')),
      authenticator: new Authenticator({ identity: machine, identityStore: trust }),
    },
    {
      onConnect(id) {
        sessions.attachConnection(sessionId, id);
        adapter.sendRaw(
          id,
          createHelloAck('owned child', sessionId, {
            binding: { identity: binding, transcriptPath: null },
            attachState: 'attached',
            capabilities: service.isAvailable(id)
              ? [
                  'terminal_view',
                  ...(styledChild ? ['terminal_view_styled', 'terminal_view_history'] : []),
                  ...(inputChild ? ['terminal_input'] : []),
                ]
              : [],
          }),
        );
      },
      onTerminalView: (id, ingress) => service.handle(id, ingress),
      onDetachSession: (id, target) => {
        service.forgetSession(target);
        sessions.detachConnection(id);
        adapter.sendRaw(id, createDetachSessionAck(target, true));
      },
      onAnswer: input.onAnswer,
      onSessionListRequest: (id, request) => {
        adapter.sendRaw(id, createSessionListResponse([], request));
      },
      onDisconnect: (id) => {
        sessions.detachConnection(id);
        service.forgetConnection(id);
      },
    },
  );
  cleanups.push(async () => {
    service.close();
    await adapter.stop();
    await sessions.shutdown();
    if (measure) {
      expect(adapter.directConnections()).toHaveLength(0);
      expect(Reflect.get(service, 'records').size).toBe(0);
      expect(Reflect.get(adapter, 'server')).toBeNull();
    }
  });
  await adapter.start();
  const port = (Reflect.get(adapter, 'server') as { port: number }).port;
  if (port >= 18765 && port <= 18785) throw new Error('Fixture selected a reserved port');
  const liveEntry = {
    sessionId,
    pid: process.pid,
    wsPort: port,
    hookPort: 1,
    projectPath: home,
    name: 'owned relay terminal',
    startedAt: now(),
  };
  live.register(liveEntry);

  let admitted = false;
  const logs: string[] = [];
  let listReply: (() => void) | undefined;
  const hub = new HubRelay(
    {
      relayUrl: worker.wsUrl,
      identity: machine,
      trust,
      dir: home,
      registry: live,
      remotePolicy: noProfilesRelayPolicy(home),
      log: (line) => {
        logs.push(line);
        if (line === 'Relay control admitted') admitted = true;
      },
    },
    {
      onConnect(id) {
        hub.sendRaw(
          id,
          createHelloAck('owned hub', null, {
            capabilities: advertised
              ? HUB_CAPABILITIES.filter(
                  (name) =>
                    (styledHub ||
                      !['terminal_view_styled', 'terminal_view_history'].includes(name)) &&
                    (inputHub || name !== 'terminal_input'),
                )
              : [],
          }),
        );
      },
      onSessionListRequest(id, request) {
        listReply = () => {
          listReply = undefined;
          hub.sendRaw(id, createSessionListResponse([], request));
        };
      },
    },
  );
  cleanups.push(async () => {
    await hub.stop();
    if (measure) {
      expect(Reflect.get(hub, 'peers').size).toBe(0);
      expect(Reflect.get(hub, 'closingPeers').size).toBe(0);
      expect(Reflect.get(hub, 'drainingTerminalChildren').size).toBe(0);
      expect(Reflect.get(hub, 'control')).toBeUndefined();
    }
  });
  await hub.start();
  try {
    await until(() => admitted, 'source Worker admitted production hub', 10_000);
  } catch (error) {
    throw new Error(`${String(error)}; hub log: ${logs.join(' | ')}`, { cause: error });
  }
  const machineKey = Buffer.from(machine.publicKeyRaw, 'base64');
  const rid = await relayV2.ridOf(machineKey);
  const url = clientUrl(worker, Buffer.from(rid).toString('hex'));
  const messages: TerminalPeerMessage[] = [];
  let failure: unknown;
  let disconnected = false;
  let send: (message: ProtocolMessage | TerminalViewRequest, stop?: boolean) => unknown;
  let disconnect: (() => void) | undefined;
  let sendOriginal: ((original: string) => Promise<void>) | undefined;
  let resumeDevice: () => void = () => {};
  let stopped: string | undefined;
  if (separateDevice) {
    let ready = false;
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, '../../packages/daemon/tests/terminal/relay-terminal-peer.ts'),
        url,
        deviceHome,
        machine.publicKeyRaw,
      ],
      env: { HOME: userHome, REMI_HOME: home, TMPDIR: tmpdir(), PATH: '/usr/bin:/bin' },
      stderr: 'inherit',
      stdout: 'ignore',
      ipc: (event: PeerEvent) => {
        if (event.kind === 'ready') ready = true;
        else if (event.kind === 'closed') disconnected = true;
        else if (event.kind === 'received') messages.push(event.message);
        else if (event.kind === 'stopping') stopped = event.id;
        else if (event.kind === 'failed') failure = new Error(event.reason);
      },
    });
    resumeDevice = () => {
      // Subprocess.kill() does not wake a stopped child on macOS with Bun 1.4.2.
      if (child.exitCode === null) process.kill(child.pid, 'SIGCONT');
    };
    send = (message, stop = false) => child.send({ kind: 'send', message, stop });
    cleanups.push(async () => {
      resumeDevice();
      if (child.exitCode === null) {
        try {
          child.send({ kind: 'close' });
        } catch (error) {
          // Revocation can close IPC after the device reports its socket closed
          // and before Bun publishes the process exit.
          if ((error as NodeJS.ErrnoException).code !== 'ERR_IPC_CHANNEL_CLOSED') throw error;
        }
        await Promise.race([child.exited, Bun.sleep(1000)]);
      }
      if (child.exitCode === null) child.kill('SIGKILL');
      // The child can outlive its socket while its runtime drains. Reap it in either case.
      await child.exited;
    });
    await until(() => ready || failure !== undefined, 'owned separate device ready', 5000);
  } else {
    const peer = await openTerminalPeer(
      url,
      deviceHome,
      machineKey,
      (message) => messages.push(message),
      (error) => {
        failure = error;
      },
      (message) => messages.push(message),
    );
    void peer.socket.closed.then(() => {
      disconnected = true;
    });
    send = peer.send;
    sendOriginal = peer.sendOriginal;
    disconnect = () => peer.socket.close();
    cleanups.push(() => peer.socket.close());
  }
  async function wait<T extends TerminalPeerMessage>(
    match: (message: TerminalPeerMessage) => message is T,
    timeout = 3500,
  ): Promise<T> {
    await until(() => failure !== undefined || messages.some(match), 'relay message', timeout);
    if (failure) throw failure;
    const message = messages.find(match);
    if (!message) throw new Error('Missing relay message');
    return message;
  }
  await send(createHello('owned device', 'terminal test'));
  const hubAck = await wait((m) => m.type === 'hello_ack' && m.sessionId === null);
  await send(createHello('owned device', 'terminal test', { resumeSessionId: sessionId }));
  const childAck = await wait((m) => m.type === 'hello_ack' && m.sessionId === sessionId);
  const envelope = () => ({ sessionId, id: randomUUID(), timestamp: now() });
  const open = { ...envelope(), type: 'session_terminal_open' as const, binding };
  async function openView() {
    const request = { ...open, ...envelope() };
    await send(request);
    const opened = await reply(request);
    if (opened.type !== 'session_terminal_opened')
      throw new Error(`Terminal did not open: ${JSON.stringify(opened)}`);
    // The session answers `busy` while it still parses its first output.
    await until(available, 'first output parsed');
    return opened.viewId;
  }
  async function holdList() {
    await send(createSessionListRequest());
    await until(() => !!listReply, 'pending machine list');
    return () => listReply?.();
  }
  async function directChat() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => ws.close());
    const received: ProtocolMessage[] = [];
    let terminalBytes = 0;
    let error: unknown;
    ws.onmessage = async (event) => {
      const original = String(event.data);
      if (original.includes('"session_terminal_')) terminalBytes += Buffer.byteLength(original);
      const message = deserialize(original);
      if (!message) return;
      received.push(message);
      try {
        if (message.type === 'auth_challenge') {
          const signature = await sign(device.privateKey, fromBase64(message.challenge));
          ws.send(
            serialize(createAuthResponse(device.publicKeyRaw, signature, device.fingerprint)),
          );
        } else if (message.type === 'auth_result' && message.success) {
          ws.send(serialize(createHello('owned plain chat', 'terminal test')));
        }
      } catch (failure) {
        error = failure;
      }
    };
    await until(
      () => !!error || received.some((m) => m.type === 'hello_ack' && m.sessionId === sessionId),
      'plain signed chat attached',
    );
    if (error) throw error;
    // Simulate an unprotected LAN plain-WS chat peer (loopback is now eligible under ADR 0047 2a).
    for (const { id } of adapter.directConnections()) {
      const conn = adapter.getDirectConnection(id);
      if (conn && !conn.terminalRelayChild) Reflect.set(conn, '_peerAddress', '192.168.1.20');
    }
    return { ws, received, terminalBytes: () => terminalBytes };
  }
  const chat = (content: string) => {
    const message = createAgentOutput({
      id: randomUUID(),
      sessionId,
      content,
      createdAt: now(),
      isEditing: false,
      sender: 'agent',
      state: 'delivered',
      stateChangedAt: now(),
    });
    for (const { id } of adapter.directConnections()) adapter.sendRaw(id, message);
    return message;
  };
  const holdApproval = () =>
    gate.resolvePermission({
      session_id: binding.harnessSessionId,
      cwd: home,
      transcript_path: join(home, 'transcript.jsonl'),
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'pwd' },
    });
  const read = (viewId: string, afterRevision: number | null = null) => ({
    ...envelope(),
    type: 'session_terminal_read' as const,
    viewId,
    afterRevision,
  });
  const close = (viewId: string) => ({
    ...envelope(),
    type: 'session_terminal_close' as const,
    viewId,
  });
  const sendInput = (viewId: string, bytes: Uint8Array) => ({
    ...envelope(),
    type: 'session_terminal_input' as const,
    viewId,
    data: Buffer.from(bytes).toString('base64url'),
  });
  const readStdin = () => (existsSync(stdinPath) ? readFileSync(stdinPath) : Buffer.alloc(0));
  const reply = (request: TerminalViewRequest, timeout?: number) =>
    wait(
      (m) =>
        'requestId' in m && m.requestId === request.id && m.type.startsWith('session_terminal_'),
      timeout,
    );
  const pingAfter = (index: number) =>
    wait((m) => m.type === 'ping' && messages.indexOf(m) > index);
  const available = () => {
    const frame = capture.contextFor(sessionId)?.borrow();
    frame?.release();
    return !!frame;
  };
  let sequence = 0;
  async function print(text: string, clear = true) {
    const revision = capture.contextFor(sessionId)?.revision ?? 0;
    writeFileSync(
      `${prefix}.next`,
      JSON.stringify({
        sequence: ++sequence,
        kind: 'output',
        output: Buffer.from((clear ? '\x1b[2J\x1b[H' : '') + text).toString('base64'),
      }),
    );
    renameSync(`${prefix}.next`, `${prefix}.command`);
    await until(
      () => (capture.contextFor(sessionId)?.revision ?? 0) > revision,
      'new actual PTY output',
    );
    await until(available, 'new output available to borrow');
  }
  function relayPeer() {
    const peers = Reflect.get(hub, 'peers') as Map<
      string,
      {
        cid: string;
        proxy?: ChildProxy;
        terminal?: object;
      }
    >;
    const peer = [...peers.values()][0];
    if (!peer) throw new Error('Missing admitted relay peer');
    return peer;
  }
  const waitingSnapshot = () => !!Reflect.get(relayPeer().terminal ?? {}, 'read')?.frame;
  const waitingForPong = () => !!Reflect.get(relayPeer().terminal ?? {}, 'prefix')?.pingEmitted;
  const charged = () =>
    JSON.parse(readFileSync(join(home, 'terminal-view/reservations.json'), 'utf8'));
  const waitForViews = (count: number) =>
    until(
      () =>
        charged().records.filter((row: { kind: string }) => row.kind === 'view').length === count,
      `ledger has ${count} view reservations`,
    );
  return {
    send,
    sendOriginal,
    disconnect,
    wait,
    relayPeer,
    waitingSnapshot,
    waitingForPong,
    reply,
    pingAfter,
    messages,
    hubAck,
    childAck,
    open,
    read,
    close,
    sendInput,
    readStdin,
    pty,
    sessionId,
    available,
    committedApprovals: () => committedApprovals,
    stackBaseline,
    print,
    wire,
    hub,
    home,
    logs,
    url,
    machineKey,
    deviceHome,
    otherDeviceHome,
    trust,
    device,
    live,
    liveEntry,
    capture,
    sessions,
    bindings,
    service,
    adapter,
    isDisconnected: () => disconnected,
    stopped: (id: string) => stopped === id,
    resumeDevice,
    openView,
    holdList,
    directChat,
    chat,
    holdApproval,
    answerNo: () => createAnswer(sessionId, question.id, 'No', binding.harnessSessionId),
    answerYes: () => createAnswer(sessionId, question.id, 'Yes', binding.harnessSessionId),
    charged,
    waitForViews,
  };
}

test('Relay opens, reads three exact PTY screens and closes with ciphertext at the Worker', async () => {
  await withTerminal(async (f) => {
    expect(f.hubAck.capabilities).toContain('terminal_view_relay');
    expect(f.hubAck.capabilities).not.toContain('terminal_view');
    expect(f.childAck.capabilities).toContain('terminal_view');
    expect(f.childAck.capabilities).not.toContain('terminal_view_relay');
    await f.send(f.open);
    const opened = await f.reply(f.open);
    if (opened.type !== 'session_terminal_opened') throw new Error('Terminal did not open');
    // The session answers `busy` while it still parses its first output.
    await until(f.available, 'first output parsed');
    let revision: number | null = null;
    let previousRead = Number.NEGATIVE_INFINITY;
    for (const text of screenText) {
      if (revision !== null) await f.print(text);
      const read = f.read(opened.viewId, revision);
      await f.send(read);
      const snapshot = await f.reply(read);
      if (snapshot.type !== 'session_terminal_snapshot')
        throw new Error(
          `No terminal snapshot: ${JSON.stringify(snapshot)} log: ${f.logs.join(',')}`,
        );
      expect(snapshot.lines).toEqual([text, '', '', '']);
      expect(performance.now() - previousRead).toBeGreaterThanOrEqual(980);
      previousRead = performance.now();
      revision = snapshot.revision;
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      await until(f.available, 'local native receipt released the model');
      await f.send(createPong(ping.id));
      await until(f.available, 'charged snapshot released');
    }
    const close = f.close(opened.viewId);
    await f.send(close);
    expect((await f.reply(close)).type).toBe('session_terminal_closed');
    const workerInput = f.wire.frames.filter((frame) => frame.sent);
    expect(workerInput.filter((frame) => frame.kind === 'binary').length).toBeGreaterThan(6);
    for (const frame of workerInput)
      for (const text of screenText) expect(Buffer.from(frame.bytes).includes(text)).toBe(false);
  });
}, 25_000);

test('The next read is held for one second from the previous receipt', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const first = f.read(view);
    await f.send(first);
    const snapshot = await f.reply(first);
    if (snapshot.type !== 'session_terminal_snapshot') throw new Error('Missing first snapshot');
    const ping = await f.pingAfter(f.messages.indexOf(snapshot));
    const peer = f.relayPeer();
    const terminal = peer.terminal;
    if (!terminal) throw new Error('Missing terminal lane');
    // Keep the next reply waiting until both sides have processed the previous
    // receipt and the next request. Drive the real tick at the two boundary times.
    Reflect.set(peer, 'pendingApplications', 1);
    try {
      await f.send(createPong(ping.id));
      await until(() => !Reflect.get(terminal, 'prefix'), 'previous reply receipt');
      const next = f.read(view, snapshot.revision);
      await f.send(next);
      await until(f.waitingSnapshot, 'next read is queued');
      const child = Reflect.get(terminal, 'read')?.socket as WebSocket | undefined;
      const previous =
        child && (Reflect.get(terminal, 'lastReply') as WeakMap<WebSocket, number>).get(child);
      if (previous === undefined) throw new Error('Missing actual previous receipt time');
      Reflect.set(peer, 'pendingApplications', 0);
      const advance = Reflect.get(terminal, 'advance') as (time: number) => void;
      advance.call(terminal, previous + 999);
      expect(f.waitingSnapshot()).toBe(true);
      advance.call(terminal, previous + 1000);
      expect(await f.reply(next)).toMatchObject({ type: 'session_terminal_unchanged' });
    } finally {
      Reflect.set(peer, 'pendingApplications', 0);
    }
  });
}, 15_000);

test('Machine routing and attached capture are advertised by different acks', async () => {
  await withTerminal(
    async (f) => {
      expect(hubSupport(f.hubAck, ['terminal_view_relay'])).toMatchObject({
        supported: false,
        missing: ['terminal_view_relay'],
      });
      expect(f.childAck.capabilities).toContain('terminal_view');
    },
    { advertised: false },
  );
  await withTerminal(
    async (f) => {
      expect(f.hubAck.capabilities).toContain('terminal_view_relay');
      expect(hubSupport(f.childAck, ['terminal_view'])).toMatchObject({
        supported: false,
        missing: ['terminal_view'],
      });
      await f.send(f.open);
      expect(await f.reply(f.open)).toMatchObject({
        type: 'session_terminal_refused',
        code: 'unavailable',
      });
    },
    { enabled: false },
  );
}, 25_000);

test('A stopped device holds only its lane and a late pong reopens it', async () => {
  await withTerminal(
    async (f) => {
      const view = await f.openView();
      const read = f.read(view);
      await f.send(read, true);
      await until(() => f.stopped(read.id), 'device stopping after forwarding read');
      await until(f.waitingForPong, 'snapshot and challenge emitted');
      await until(f.available, 'local native receipt released the model');
      f.resumeDevice();
      const snapshot = await f.reply(read);
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      expect(ping.id).toBe(Reflect.get(f.relayPeer().terminal ?? {}, 'prefix')?.ping.id);
      await f.send(createPong(randomUUID()));
      await until(() => f.logs.includes('expired'), 'hub deadline elapsed', 17_500);
      const blocked = f.read(view);
      await f.send(blocked);
      expect(await f.reply(blocked)).toMatchObject({ code: 'busy' });
      expect(f.messages.filter((m) => 'requestId' in m && m.requestId === read.id)).toHaveLength(1);
      expect(f.available()).toBe(true);
      const chat = f.chat('Chat after terminal expiry');
      expect(await f.wait((m) => m.id === chat.id)).toEqual(chat);
      await f.send(createPong(ping.id));
      await until(
        () => !Reflect.get(f.relayPeer().terminal ?? {}, 'prefix'),
        'late pong releases lane',
      );
      const next = f.read(view);
      await f.send(next);
      expect(await f.reply(next)).toMatchObject({ type: 'session_terminal_snapshot' });
      expect(f.isDisconnected()).toBe(false);
    },
    { separateDevice: true },
  );
}, 35_000);

test('A lost pong is asked for once more, and only when somebody reads', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const first = f.read(view);
    await f.send(first);
    const lost = await f.pingAfter(f.messages.indexOf(await f.reply(first)));
    // Nobody reads: the hub sends nothing by itself.
    await Bun.sleep(2000);
    const pings = () => f.messages.filter((m) => m.type === 'ping');
    expect(pings().at(-1)).toBe(lost);

    const blocked = f.read(view);
    await f.send(blocked);
    expect(await f.reply(blocked)).toMatchObject({ code: 'busy' });
    const again = await f.pingAfter(f.messages.indexOf(lost));
    expect(again.id).not.toBe(lost.id);
    // No proof, no lane: another read and a foreign pong change nothing, and ask no third time yet.
    await f.send(createPong(randomUUID()));
    const early = f.read(view);
    await f.send(early);
    expect(await f.reply(early)).toMatchObject({ code: 'busy' });
    expect(pings().at(-1)).toBe(again);

    await f.send(createPong(again.id));
    await until(
      () => !Reflect.get(f.relayPeer().terminal ?? {}, 'prefix'),
      'the second pong releases the lane',
    );
    const next = f.read(view);
    await f.send(next);
    expect(await f.reply(next)).toMatchObject({
      type: expect.stringMatching(/^session_terminal_(snapshot|unchanged)$/),
    });
    expect(f.isDisconnected()).toBe(false);
  });
}, 35_000);

test('Hub deadline expires an unsent read and leaves the capture usable', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    // Hold ordinary work past the production list RPC's shorter timeout.
    const peer = f.relayPeer();
    Reflect.set(peer, 'pendingApplications', Reflect.get(peer, 'pendingApplications') + 1);
    try {
      const read = f.read(view);
      await f.send(read);
      await until(f.waitingSnapshot, 'snapshot waiting in hub');
      expect(await f.reply(read, 18_000)).toMatchObject({ code: 'expired' });
    } finally {
      Reflect.set(peer, 'pendingApplications', Reflect.get(peer, 'pendingApplications') - 1);
    }
    await f.openView();
    expect(f.available()).toBe(true);
  });
}, 30_000);

test.each(['chat', 'answer'] as const)(
  'A queued %s alone holds the snapshot counter',
  async (kind) => {
    await withTerminal(async (f) => {
      const view = await f.openView();
      const peer = f.relayPeer();
      const channel = Reflect.get(peer, 'channel') as object;
      const io = Reflect.get(channel, 'io') as {
        emit: (frame: Uint8Array) => void | Promise<void>;
      };
      const original = io.emit;
      const release = Promise.withResolvers<void>();
      let queued = false;
      const read = f.read(view);
      try {
        // Hold the snapshot before queuing real priority work, then leave only that
        // encrypted send pending at the emitter. Its bytes still go to workerd.
        Reflect.set(peer, 'pendingApplications', 1);
        await f.send(read);
        await until(f.waitingSnapshot, 'snapshot available to the hub');
        io.emit = async (frame) => {
          queued = true;
          await release.promise;
          await original(frame);
        };
        let priority: Promise<ProtocolMessage>;
        if (kind === 'chat') {
          const chat = f.chat('Queued chat alone');
          priority = f.wait((m) => m.id === chat.id);
        } else {
          const held = f.holdApproval();
          const answer = f.answerNo();
          await f.send(answer);
          priority = f.wait((m) => m.type === 'answer_result' && m.requestId === answer.id);
          expect(await held).toBe('deny');
        }
        await until(
          () =>
            queued &&
            Reflect.get(peer, 'pendingApplications') === 1 &&
            Reflect.get(peer, 'pendingFrames') === 0,
          'only the queued message has priority',
        );
        Reflect.set(peer, 'pendingApplications', 0);
        await Bun.sleep(100);
        expect(f.waitingSnapshot()).toBe(true);
        expect(Reflect.get(peer, 'pendingSends')).toBe(1);
        io.emit = original;
        release.resolve();
        const first = await priority;
        const snapshot = await f.reply(read);
        expect(snapshot.type).toBe('session_terminal_snapshot');
        expect(f.messages.indexOf(first)).toBeLessThan(f.messages.indexOf(snapshot));
      } finally {
        io.emit = original;
        release.resolve();
      }
    });
  },
  15_000,
);

test('Held No and chat take the encrypted channel before a waiting snapshot', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const held = f.holdApproval();
    const releaseList = await f.holdList();
    const read = f.read(viewId);
    await f.send(read);
    await until(f.waitingSnapshot, 'snapshot waits behind priority work');
    // The child has sent its frame, but the device cannot yet have seen a challenge.
    await f.send(createPong(read.id));
    const ordinary = createPing();
    await f.send(ordinary);
    await f.wait((message) => message.type === 'pong' && message.pingId === ordinary.id);
    await until(f.available, 'model released while hub waits');
    const chat = f.chat('Agent chat during terminal wait');
    const answer = f.answerNo();
    const answerStarted = performance.now();
    await f.send(answer);
    const answerResult = await f.wait(
      (message) => message.type === 'answer_result' && message.requestId === answer.id,
    );
    expect(answerResult).toMatchObject({ outcome: 'delivered' });
    expect(await held).toBe('deny');
    console.info(
      'Terminal relay held No, monochrome ms',
      (performance.now() - answerStarted).toFixed(3),
    );
    const deliveredChat = await f.wait((message) => message.id === chat.id);
    releaseList();
    const snapshot = await f.reply(read);
    expect(snapshot.type).toBe('session_terminal_snapshot');
    const index = f.messages.indexOf(snapshot);
    expect(f.messages.indexOf(answerResult)).toBeLessThan(index);
    expect(f.messages.indexOf(deliveredChat)).toBeLessThan(index);
    const challenge = await f.pingAfter(index);
    await f.send(createPong(challenge.id));
    await until(f.available, 'snapshot released after priority work');
  });
}, 20_000);

test('T2 history shares the charged lane and lets Chat and No go first', async () => {
  await withTerminal(
    async (f) => {
      const direct = await f.directChat();
      await f.print(
        Array.from({ length: 12 }, () => '\x1b[31;48;5;8m界e\u0301\x1b[0m').join('\r\n'),
      );
      const viewId = await f.openView();
      const read = { ...f.read(viewId), type: 'session_terminal_read_styled' as const };
      direct.ws.send(encodeTerminalViewFrame(read));
      await f.send(read);
      const picture = await f.reply(read);
      if (picture.type !== 'session_terminal_styled_snapshot')
        throw new Error('Missing styled viewport');
      expect(picture.lines.some((row) => row.geometry.length > 0 && row.palette.length > 0)).toBe(
        true,
      );
      const ping = await f.pingAfter(f.messages.indexOf(picture));
      await f.send(createPong(ping.id));
      await until(() => !f.waitingForPong(), 'styled receipt settled');
      const page = {
        id: randomUUID(),
        timestamp: now(),
        sessionId: read.sessionId,
        type: 'session_terminal_read_history' as const,
        position: picture.history,
        viewId,
      };
      direct.ws.send(encodeTerminalViewFrame(page));
      const held = f.holdApproval();
      const releaseList = await f.holdList();
      await f.send(page);
      await until(f.waitingSnapshot, 'history waits behind ordinary work');
      const chat = f.chat('Ordinary chat beside the history page');
      const answer = f.answerNo();
      const answerStarted = performance.now();
      await f.send(answer);
      const result = await f.wait((m) => m.type === 'answer_result' && m.requestId === answer.id);
      expect(result).toMatchObject({ outcome: 'delivered' });
      expect(await held).toBe('deny');
      console.info(
        'Terminal relay held No, history ms',
        (performance.now() - answerStarted).toFixed(3),
      );
      await until(
        () => direct.received.some((m) => m.id === chat.id),
        'plain connection carried Chat',
      );
      const relayedChat = await f.wait((m) => m.id === chat.id);
      releaseList();
      const reply = await f.reply(page);
      expect(reply).toMatchObject({
        type: 'session_terminal_history_page',
        position: picture.history,
      });
      expect(f.messages.indexOf(result)).toBeLessThan(f.messages.indexOf(reply));
      expect(f.messages.indexOf(relayedChat)).toBeLessThan(f.messages.indexOf(reply));
      const receipt = await f.pingAfter(f.messages.indexOf(reply));
      await f.send(createPong(randomUUID()));
      const blocked = { ...page, id: randomUUID() };
      await f.send(blocked);
      expect(await f.reply(blocked)).toMatchObject({ code: 'busy' });
      expect(f.waitingForPong()).toBe(true);
      expect(direct.terminalBytes()).toBe(0);
      await f.send(createPong(receipt.id));
      await until(() => !f.waitingForPong(), 'valid pong releases the history charge');
      const peer = f.relayPeer();
      Reflect.set(peer, 'pendingApplications', 1);
      const revoked = { ...page, id: randomUUID() };
      await f.send(revoked);
      await until(f.waitingSnapshot, 'next page retained behind ordinary work');
      revokeGrantInProcess(f.trust, f.device.fingerprint);
      Reflect.set(peer, 'pendingApplications', 0);
      await until(() => Reflect.get(peer, 'cancelled') === true, 'revoked history route retired');
      expect(
        f.messages.some(
          (m) => m.type === 'session_terminal_history_page' && m.requestId === revoked.id,
        ),
      ).toBe(false);
    },
    { separateDevice: true },
  );
}, 25_000);

function retainedHeap(): number {
  fullGC();
  fullGC();
  return heapStats().heapSize;
}

test.each([
  { styledHub: false, styledChild: true },
  { styledHub: true, styledChild: false },
])(
  'T2 an older routing or capture peer keeps monochrome reads',
  async (options) => {
    await withTerminal(async (f) => {
      const viewId = await f.openView();
      const styled = { ...f.read(viewId), type: 'session_terminal_read_styled' as const };
      await f.send(styled);
      expect(await f.reply(styled)).toMatchObject({
        type: 'session_terminal_refused',
        code: 'unavailable',
      });
      const old = f.read(viewId);
      await f.send(old);
      expect(await f.reply(old)).toMatchObject({ type: 'session_terminal_snapshot' });
    }, options);
  },
  10_000,
);

function exerciseT2Stack() {
  return withTerminal(
    async (f) => {
      const afterAttach = retainedHeap();
      const alternating =
        '\x1b[38;2;255;25;17;48;2;99;33;56mA\x1b[38;2;1;45;97;48;2;25;255;33mB'.repeat(120);
      const distinct = Array.from(
        { length: 240 },
        (_, x) => `\x1b[38;2;${x};25;17;48;2;99;${x};56mX`,
      ).join('');
      const plain = `\x1b[31;42m${'N'.repeat(240)}`;
      for (let n = 0; n < 94; n++) await f.print(`${distinct}\r\n`, false);
      for (let n = 0; n < 60; n++)
        await f.print((n < 34 ? alternating : plain) + (n < 59 ? '\r\n' : ''), false);
      await f.print('\x1b[?1049h\x1b[H', false);
      for (let n = 0; n < 60; n++) await f.print(alternating + (n < 59 ? '\r\n' : ''), false);
      await f.print('\x1b[?1049l', false);
      const captures = Reflect.get(f.capture, 'captures') as Map<string, { screen: BoundedScreen }>;
      const screen = captures.get(f.open.sessionId)?.screen;
      if (!screen) throw new Error('Missing live parser');
      expect(Reflect.get(screen, 'historyBytes')).toBeGreaterThan(124 * 1024);
      expect(Reflect.get(screen, 'historyBytes')).toBeLessThanOrEqual(128 * 1024);
      const viewId = await f.openView();
      const beforeFirstRead = retainedHeap();
      const read = { ...f.read(viewId), type: 'session_terminal_read_styled' as const };
      await f.send(read);
      const snapshot = await f.reply(read);
      if (snapshot.type !== 'session_terminal_styled_snapshot')
        throw new Error('Missing styled viewport');
      const snapshotBytes = Buffer.byteLength(encodeTerminalViewFrame(snapshot));
      expect(snapshotBytes).toBeGreaterThan(55 * 1024);
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      const viewport = retainedHeap();
      await f.send(createPong(ping.id));
      await until(() => !f.waitingForPong(), 'styled viewport settled');
      // Wait out the existing reply spacing before stopping the independent receiver.
      await Bun.sleep(1010);
      const page = {
        type: 'session_terminal_read_history' as const,
        id: randomUUID(),
        sessionId: read.sessionId,
        timestamp: now(),
        viewId,
        position: snapshot.history,
      };
      await f.send(page, true);
      await until(() => f.stopped(page.id), 'independent history receiver stopped');
      await until(f.waitingForPong, 'maximum page retains its relay charge');
      const pending = Buffer.from('P'.repeat(8192));
      for (let n = 0; n < 8; n++) expect(screen.observe(pending)).toBe(true);
      expect(screen.pending).toEqual({ operations: 8, bytes: 65536 });
      const stalledPage = retainedHeap();
      f.resumeDevice();
      const reply = await f.reply(page);
      if (reply.type !== 'session_terminal_history_page') throw new Error('Missing history page');
      const pageBytes = Buffer.byteLength(encodeTerminalViewFrame(reply));
      expect(pageBytes).toBeGreaterThan(55 * 1024);
      const receipt = await f.pingAfter(f.messages.indexOf(reply));
      await f.send(createPong(receipt.id));
      await screen.whenIdle();
      return {
        snapshotBytes,
        pageBytes,
        heap: { baseline: f.stackBaseline, afterAttach, beforeFirstRead, viewport, stalledPage },
      };
    },
    { separateDevice: true, measure: true },
  );
}

test('T2 bounded stack with maximum geometry, dense history and a stopped receiver', async () => {
  // Warm the same parser, transport and receipt paths in this Bun process. The fixture
  // verifies retirement before returning, so the measured baseline has no live warm-up model.
  await exerciseT2Stack();
  await Bun.sleep(10);
  const { snapshotBytes, pageBytes, heap } = await exerciseT2Stack();
  await Bun.sleep(10);
  const afterTeardown = retainedHeap();
  const snapshotHeap = heap.viewport - heap.baseline;
  const stalledHeap = heap.stalledPage - heap.baseline;
  // Original ADR 0048 allowances: native copy, fixture pressure, TLS working, envelope and ingress.
  const allowances = 65546 + 17418 + 198666 + 1024 + 16384;
  const peak = Math.max(snapshotHeap, stalledHeap) + allowances;
  console.info(
    'T2 relay resource',
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      snapshotBytes,
      pageBytes,
      absoluteHeap: { ...heap, afterTeardown },
      teardownDelta: afterTeardown - heap.baseline,
      snapshotHeap,
      stalledHeap,
      allowances,
      peak,
      limit: 4194304,
    }),
  );
  expect(peak).toBeLessThanOrEqual(4194304);
}, 45_000);

test('Relay preserves ordered chat and terminal across contention and commits an answer after release', async () => {
  await withTerminal(
    async (f) => {
      const view = await f.openView();
      const holder = await grantLockProcess(f.home);
      const started = performance.now();
      const deadline = started + 30_000;
      const chats: string[] = [];
      try {
        await holder.timedLock();
        const held = f.holdApproval();
        const approval = await f.wait((m) => m.type === 'question', 10_000);
        await holder.released();
        const answer = f.answerYes();
        await f.send(answer);
        expect(
          await f.wait((m) => m.type === 'answer_result' && m.requestId === answer.id, 10_000),
        ).toMatchObject({ outcome: 'delivered' });
        expect(await held).toBe('allow');
        expect(f.committedApprovals()).toBe(1);
        expect(f.messages.indexOf(approval)).toBeLessThan(
          f.messages.findIndex((m) => m.type === 'answer_result'),
        );
        while (performance.now() < deadline) {
          await holder.timedLock();
          const batch = Array.from({ length: 4 }, (_, i) =>
            f.chat(`owned chat ${chats.length + i + 1}`),
          );
          chats.push(...batch.map((chat) => chat.id));
          await Promise.all(batch.map((chat) => f.wait((m) => m.id === chat.id, 10_000)));
          await holder.released();
        }
        await holder.timedLock();
        const readDeadline = performance.now() + 10_000;
        let snapshot: ProtocolMessage | undefined;
        do {
          const read = f.read(view);
          await f.send(read);
          snapshot = await f.reply(read, 10_000);
          if (snapshot.type !== 'session_terminal_refused') break;
          if (snapshot.code !== 'busy')
            throw new Error(`Terminal read refused: ${JSON.stringify(snapshot)}`);
        } while (performance.now() < readDeadline);
        expect(snapshot?.type).toBe('session_terminal_snapshot');
        await holder.released();
        expect(chats.length).toBeGreaterThan(0);
        expect(f.messages.filter((m) => chats.includes(m.id)).map((m) => m.id)).toEqual(chats);
        expect(f.isDisconnected()).toBe(false);
        console.log(
          `Grant contention: ${Math.round(performance.now() - started)} ms, ${chats.length} ordered chat frames, one approval, answer, and snapshot`,
        );
      } catch (error) {
        throw new Error(`${String(error)}; hub log: ${f.logs.join(' | ')}`, { cause: error });
      } finally {
        await holder.close();
      }
    },
    { announceApprovals: true },
  );
}, 90_000);

test('Revocation after capture suppresses the waiting snapshot', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const peer = f.relayPeer();
    Reflect.set(peer, 'pendingApplications', 1);
    const read = f.read(viewId);
    await f.send(read);
    await until(f.waitingSnapshot, 'original grant captured its snapshot');
    await until(f.available, 'native receipt released the model');
    // A frame suppressed by the final emitter would still have taken a counter.
    const enqueue = Reflect.get(f.hub, 'enqueue') as (
      peer: unknown,
      bytes: Uint8Array,
    ) => Promise<void>;
    let snapshotQueued = false;
    Reflect.set(f.hub, 'enqueue', (peer: unknown, bytes: Uint8Array) => {
      if (deserialize(new TextDecoder().decode(bytes))?.type === 'session_terminal_snapshot')
        snapshotQueued = true;
      return enqueue.call(f.hub, peer, bytes);
    });
    revokeGrantInProcess(f.trust, f.device.fingerprint);
    Reflect.set(peer, 'pendingApplications', 0);
    await until(() => Reflect.get(peer, 'cancelled') === true, 'hub retired the revoked peer');
    expect(snapshotQueued).toBe(false);
    expect(f.available()).toBe(true);
    expect(
      f.messages.find(
        (message) => message.type === 'session_terminal_snapshot' && message.requestId === read.id,
      ),
    ).toBeUndefined();
  });
}, 15_000);

test('A replaced child ends its waiting view and keeps the machine channel open', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const releaseList = await f.holdList();
    const read = f.read(viewId);
    await f.send(read);
    await until(f.waitingSnapshot, 'old child captured its snapshot');
    await until(f.available, 'native receipt released the model');
    const oldId = f.adapter.directConnections()[0]?.id;
    const oldStarted = Date.parse(f.liveEntry.startedAt);
    f.live.register({ ...f.liveEntry, startedAt: new Date(oldStarted + 1).toISOString() });
    await f.send(
      createHello('owned device', 'replacement attachment', { resumeSessionId: read.sessionId }),
    );
    await until(
      () => f.adapter.directConnections().some(({ id }) => id !== oldId),
      'replacement socket',
    );
    releaseList();
    expect(await f.reply(read)).toMatchObject({ code: 'unavailable' });
    expect(f.available()).toBe(true);
    const stale = f.read(viewId);
    await f.send(stale);
    expect(await f.reply(stale)).toMatchObject({
      type: 'session_terminal_refused',
      code: 'unavailable',
    });
    expect(f.messages.some((message) => message.type === 'session_terminal_snapshot')).toBe(false);
    expect(f.isDisconnected()).toBe(false);
  });
}, 15_000);

test('An unmatched child snapshot releases on its ordered native receipt', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const read = f.read(viewId);
    const child = f.relayPeer().proxy?.sendTerminal(read, encodeTerminalViewFrame(read));
    if (!child) throw new Error('Missing verified child');
    let received = false;
    child.addEventListener('message', ({ data }) => {
      const message = typeof data === 'string' ? deserialize(data) : null;
      if (message?.type === 'session_terminal_snapshot' && message.requestId === read.id)
        received = true;
    });
    await until(() => received, 'child snapshot reached the local socket');
    await until(f.available, 'native receipt with no hub correlation');
    expect(f.messages.some((message) => message.type === 'session_terminal_snapshot')).toBe(false);
  });
}, 15_000);

test('Proxy close after the child sends a read waits for its native pong', async () => {
  await withTerminal(async (f) => {
    const connection = f.adapter.directConnections()[0];
    if (!connection) throw new Error('Missing terminal child');
    const peer = f.relayPeer();
    const view = await f.openView();
    const native = Reflect.get(connection, 'ws') as { send(text: string): number };
    const send = native.send;
    const read = f.read(view);
    let closedAfterFrame = false;
    native.send = function (text) {
      const result = send.call(this, text);
      const frame = deserialize(text);
      if (frame?.type === 'session_terminal_snapshot' && frame.requestId === read.id) {
        closedAfterFrame = true;
        // Same turn as the native send, before the hub can receive and pong the frame.
        f.hub.closeConnection(peer.cid);
      }
      return result;
    };
    await f.send(read);
    await until(() => closedAfterFrame, 'proxy closed after the child handled the read');
    await until(() => f.adapter.directConnections().length === 0, 'child socket closed');
    expect(f.available()).toBe(true);
    await f.waitForViews(0);
    expect(f.messages.some((m) => m.type === 'session_terminal_snapshot')).toBe(false);
  });
}, 15_000);

test.each(['deadline', 'hub shutdown'] as const)(
  'A child that never answers a disconnected device closes on %s',
  async (ending) => {
    await withTerminal(async (f) => {
      const view = await f.openView();
      const read = f.read(view);
      const handle = f.service.handle;
      let received = false;
      f.service.handle = function (id, ingress) {
        if (ingress.kind === 'request' && ingress.request.id === read.id) received = true;
        else handle.call(this, id, ingress);
      };
      await f.send(read);
      await until(() => received, 'forwarded read reached the silent child');
      const drains = Reflect.get(f.hub, 'drainingTerminalChildren') as Set<() => void>;
      const closePeer = Reflect.get(f.hub, 'closePeer') as (
        peer: unknown,
        orderly?: boolean,
      ) => Promise<void>;
      let drainStarted: boolean | undefined;
      Reflect.set(f.hub, 'closePeer', (peer: unknown, orderly?: boolean) => {
        const result = closePeer.call(f.hub, peer, orderly);
        drainStarted ??= drains.size === 1;
        return result;
      });
      f.disconnect?.();
      await until(() => drainStarted !== undefined, 'hub ended the device channel');
      expect(drainStarted).toBe(true);
      if (ending === 'hub shutdown') {
        const stopped = f.hub.stop();
        expect(drains.size).toBe(0);
        await stopped;
      }
      await until(() => f.adapter.directConnections().length === 0, 'silent child socket closed');
      expect(drains.size).toBe(0);
      expect(f.available()).toBe(true);
    });
  },
  15_000,
);

test.each([1, 2, 3, 4])(
  'Device disconnects 0 to 5 ms after reads (batch %i)',
  async () => {
    await withTerminal(async (f) => {
      f.disconnect?.();
      await until(
        () => f.adapter.directConnections().length === 0,
        'initial fixture socket closed',
      );
      for (let delay = 0; delay <= 5; delay++) {
        const received: ProtocolMessage[] = [];
        let failure: unknown;
        const phone = await openTerminalPeer(
          f.url,
          f.deviceHome,
          f.machineKey,
          (message) => received.push(message),
          (error) => {
            failure = error;
          },
        );
        try {
          await phone.send(createHello('reconnected device', 'terminal'));
          await until(
            () => received.some((m) => m.type === 'hello_ack' && m.sessionId === null),
            'machine hello',
          );
          await phone.send(
            createHello('reconnected device', 'terminal', { resumeSessionId: f.open.sessionId }),
          );
          await until(
            () => received.some((m) => m.type === 'hello_ack' && m.sessionId === f.open.sessionId),
            'child hello',
          );
          const open = { ...f.open, timestamp: now(), id: randomUUID() };
          await phone.send(open);
          const opened = () =>
            received.find(
              (m): m is Extract<ProtocolMessage, { type: 'session_terminal_opened' }> =>
                m.type === 'session_terminal_opened' && m.requestId === open.id,
            );
          await until(() => failure !== undefined || opened() !== undefined, 'reopened terminal');
          const view = opened();
          if (!view) throw failure ?? new Error('Missing reopened view');
          await phone.send(f.read(view.viewId));
          if (delay) await Bun.sleep(delay);
        } finally {
          phone.socket.close();
        }
        await until(
          () => f.adapter.directConnections().length === 0,
          'child gone after timed phone loss',
        );
        expect(f.available()).toBe(true);
        await f.waitForViews(0);
      }
    });
  },
  30_000,
);

test('Close answers a waiting read once and permits reopen after retirement', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const release = await f.holdList();
    const read = f.read(view);
    await f.send(read);
    await until(f.waitingSnapshot, 'snapshot waiting in hub');
    await until(f.available, 'local receipt');
    const close = f.close(view);
    await f.send(close);
    expect(await f.reply(read)).toMatchObject({ code: 'unavailable' });
    expect((await f.reply(close)).type).toBe('session_terminal_closed');
    await f.waitForViews(0);
    const next = f.read(await f.openView());
    await f.send(next);
    release();
    expect((await f.reply(next)).type).toBe('session_terminal_snapshot');
    expect(f.messages.filter((m) => 'requestId' in m && m.requestId === read.id)).toHaveLength(1);
  });
}, 15_000);

test('Detach discards a waiting snapshot and answers the read', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const release = await f.holdList();
    const read = f.read(view);
    await f.send(read);
    await until(f.waitingSnapshot, 'snapshot waiting before detach');
    await until(f.available, 'native receipt before detach');
    await f.send(createDetachSession(read.sessionId));
    expect(await f.reply(read)).toMatchObject({ code: 'unavailable' });
    expect(await f.wait((m) => m.type === 'detach_session_ack')).toMatchObject({ success: true });
    release();
    expect(f.available()).toBe(true);
    expect(f.messages.some((m) => m.type === 'session_terminal_snapshot')).toBe(false);
  });
}, 15_000);

test('A Relay open answers busy when its device view quota is in use', async () => {
  await withTerminal(async (f) => {
    const context = f.capture.contextFor(f.open.sessionId);
    if (!context) throw new Error('Missing model for quota test');
    const device = createHash('sha256')
      .update(Buffer.from(f.device.publicKeyRaw, 'base64'))
      .digest('hex');
    const first = context.reserveView(device, randomUUID());
    const second = context.reserveView(device, randomUUID());
    try {
      await f.send(f.open);
      expect(await f.reply(f.open)).toMatchObject({ code: 'busy' });
    } finally {
      first.retire();
      second.retire();
    }
    await f.waitForViews(0);
    await f.openView();
  });
}, 15_000);

test('A changed child binding ends a waiting snapshot with binding_changed', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const release = await f.holdList();
    const read = f.read(view);
    await f.send(read);
    await until(f.waitingSnapshot, 'snapshot queued under the original binding');
    const harnessSessionId = randomUUID();
    f.bindings.update(read.sessionId, harnessSessionId);
    const child = f.adapter.directConnections()[0];
    child?.send(
      createHelloAck('rebound child', read.sessionId, {
        binding: { identity: { ...f.open.binding, harnessSessionId }, transcriptPath: null },
        attachState: 'attached',
        capabilities: ['terminal_view'],
      }),
    );
    await f.wait(
      (m): m is Extract<ProtocolMessage, { type: 'hello_ack' }> =>
        m.type === 'hello_ack' && m.harnessSessionId === harnessSessionId,
    );
    expect(await f.reply(read)).toMatchObject({ code: 'binding_changed' });
    release();
    expect(f.messages.some((m) => m.type === 'session_terminal_snapshot')).toBe(false);
  });
}, 15_000);

test.each(['detached', 'without capability'] as const)(
  'Child hello %s ends an unanswered open',
  async (state) => {
    await withTerminal(async (f) => {
      const child = f.adapter.directConnections()[0];
      if (!child) throw new Error('Missing child');
      let opened = false;
      const send = child.send;
      child.send = function (message) {
        if (message.type !== 'session_terminal_opened') return send.call(this, message);
        opened = true; // The service opened the view, but this response never leaves the child.
      };
      await f.send(f.open);
      await until(() => opened, 'child open executed');
      child.send(
        createHelloAck('changed child', f.open.sessionId, {
          binding: { identity: f.open.binding, transcriptPath: null },
          attachState: state === 'detached' ? 'queued' : 'attached',
          capabilities: state === 'detached' ? ['terminal_view'] : [],
        }),
      );
      expect(await f.reply(f.open)).toMatchObject({ code: 'unavailable' });
    });
  },
  15_000,
);

test('Terminal queue reserves replies and forwards each pending ID only once', async () => {
  await withTerminal(async (f) => {
    const child = f.adapter.directConnections()[0];
    if (!child) throw new Error('Missing child');
    const opened: ProtocolMessage[] = [];
    const send = child.send;
    child.send = function (message) {
      if (message.type === 'session_terminal_opened') opened.push(message);
      else send.call(this, message);
    };
    await f.send(f.open);
    await until(() => opened.length === 1, 'first open reserved at the hub');
    await f.send(f.open);
    await until(() => f.logs.includes('busy') || opened.length > 1, 'duplicate reached the hub');
    expect(opened).toHaveLength(1);

    const terminal = f.relayPeer().terminal;
    if (!terminal) throw new Error('Missing terminal lane');
    Reflect.set(terminal, 'sendingControl', true);
    const burst = Array.from({ length: 8 }, () => ({ ...f.open, id: randomUUID() }));
    for (const request of burst) await f.send(request);
    const refused = burst[6];
    const dropped = burst[7];
    if (!refused || !dropped) throw new Error('Missing overflow requests');
    await until(
      () => f.logs.filter((line) => line === 'busy').length >= 2 || opened.length > 7,
      'overflow reached the full control queue',
    );
    Reflect.set(terminal, 'sendingControl', false);
    expect(f.logs.filter((line) => line === 'busy')).toHaveLength(2);
    expect(opened).toHaveLength(7);
    expect(await f.reply(refused)).toMatchObject({ code: 'busy' });
    expect(f.messages.some((m) => 'requestId' in m && m.requestId === dropped.id)).toBe(false);
  });
}, 15_000);

test('Unanswered child open and close both expire at the hub', async () => {
  await withTerminal(async (f) => {
    const child = f.adapter.directConnections()[0];
    if (!child) throw new Error('Missing child');
    let viewId: string | undefined;
    let closed = false;
    const send = child.send;
    child.send = function (message) {
      if (message.type === 'session_terminal_opened') viewId = message.viewId;
      else if (message.type === 'session_terminal_closed') closed = true;
      else send.call(this, message);
    };
    await f.send(f.open);
    await until(() => viewId !== undefined, 'child opened without delivering its response');
    if (!viewId) throw new Error('Missing child view');
    const close = f.close(viewId);
    await f.send(close);
    await until(() => closed, 'child closed without delivering its response');
    expect(await f.reply(f.open, 18_000)).toMatchObject({ code: 'expired' });
    expect(await f.reply(close, 18_000)).toMatchObject({ code: 'expired' });
  });
}, 25_000);

test('Queued opened becomes unavailable when its child loses authority', async () => {
  await withTerminal(async (f) => {
    const terminal = f.relayPeer().terminal;
    if (!terminal) throw new Error('Missing terminal lane');
    Reflect.set(terminal, 'sendingControl', true);
    await f.send(f.open);
    await until(() => Reflect.get(terminal, 'controls').length === 1, 'opened queued at hub');
    f.live.register({
      ...f.liveEntry,
      startedAt: new Date(Date.parse(f.liveEntry.startedAt) + 1).toISOString(),
    });
    Reflect.set(terminal, 'sendingControl', false);
    expect(await f.reply(f.open)).toMatchObject({ code: 'unavailable' });
  });
}, 15_000);

test.each(['incoming frame', 'native buffer', 'last send slot'] as const)(
  'Terminal yields to ordinary work at the %s boundary',
  async (stage) => {
    await withTerminal(async (f) => {
      const peer = f.relayPeer();
      const terminal = peer.terminal;
      if (!terminal) throw new Error('Missing terminal lane');
      const view = await f.openView();
      const read = f.read(view);
      const control = stage === 'last send slot';
      const request = control ? { ...f.open, id: randomUUID() } : read;
      const socket = Reflect.get(peer, 'ws') as WebSocket;
      if (stage === 'incoming frame') Reflect.set(peer, 'pendingFrames', 1);
      if (stage === 'native buffer')
        Object.defineProperty(socket, 'bufferedAmount', { configurable: true, value: 1 });
      if (control) Reflect.set(peer, 'pendingSends', relayV2.MAX_PENDING_SENDS - 1);

      const advance = Reflect.get(terminal, 'advance') as (clock: number) => void;
      let checked = false;
      let retained = false;
      const workWaiting = () =>
        control ? Reflect.get(terminal, 'controls').length === 1 : f.waitingSnapshot();
      Reflect.set(terminal, 'advance', (clock: number) => {
        const waiting = workWaiting();
        advance.call(terminal, clock);
        if (waiting && !checked) {
          checked = true;
          retained = workWaiting() && !Reflect.get(terminal, 'sendingControl');
        }
      });
      await f.send(request);
      await until(() => checked, 'hub considered the terminal send under pressure');
      expect(retained).toBe(true);
      if (stage === 'incoming frame') Reflect.set(peer, 'pendingFrames', 0);
      if (stage === 'native buffer') Reflect.deleteProperty(socket, 'bufferedAmount');
      if (control) Reflect.set(peer, 'pendingSends', 0);
      expect((await f.reply(request)).type).toBe(
        control ? 'session_terminal_opened' : 'session_terminal_snapshot',
      );
    });
  },
  15_000,
);

test.each([
  'attachment changed',
  'attachment change was noticed first',
  'slot refused',
  'scheduled read threw',
] as const)(
  'Child read receives one refusal when %s',
  async (fault) => {
    await withTerminal(async (f) => {
      const child = f.adapter.directConnections()[0];
      if (!child) throw new Error('Missing child');
      const native = Reflect.get(child, 'ws') as { getBufferedAmount(): number };
      const getBufferedAmount = native.getBufferedAmount;
      let blockNative = false;
      // The real slot captures this function on open. Only its native preflight is faulted.
      native.getBufferedAmount = function () {
        return blockNative ? 1 : getBufferedAmount.call(this);
      };
      const view = await f.openView();
      if (fault.startsWith('attachment')) {
        // The service looks for outdated views every 250 ms; here the test decides when.
        clearInterval(Reflect.get(f.service, 'timer'));
        const attachment = f.sessions.getAttachmentToken(child.id);
        f.sessions.detachConnection(child.id);
        f.sessions.attachConnection(f.open.sessionId, child.id);
        expect(f.sessions.getAttachmentToken(child.id)).not.toBe(attachment);
        if (fault === 'attachment change was noticed first') {
          Reflect.get(f.service, 'maintain').call(f.service);
          // Until the ended view has left the ledger, the answer can still be `busy`.
          await f.waitForViews(0);
        }
      } else if (fault === 'slot refused') {
        blockNative = true;
      } else {
        const response = Reflect.get(f.service, 'response');
        Reflect.set(f.service, 'response', (...args: unknown[]) => {
          response.apply(f.service, args);
          throw new Error('Injected failure before native send');
        });
      }
      const read = f.read(view);
      const responses: ProtocolMessage[] = [];
      const send = child.send;
      child.send = function (message) {
        if ('requestId' in message && message.requestId === read.id) responses.push(message);
        send.call(this, message);
      };
      await f.send(read);
      expect(await f.reply(read)).toMatchObject({
        code: fault === 'attachment changed' || fault === 'slot refused' ? 'busy' : 'unavailable',
      });
      expect(responses).toHaveLength(1);
      expect(f.available()).toBe(true);
    });
  },
  15_000,
);

test('A grant failure after counter assignment keeps the original result and challenge', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const withGrant = f.trust.withAuthorizationEpochNonblocking;
    const enqueue = Reflect.get(f.hub, 'enqueue') as (
      peer: unknown,
      bytes: Uint8Array,
    ) => Promise<void>;
    let snapshotAssigned = false;
    let assignments = 0;
    Reflect.set(f.hub, 'enqueue', (peer: unknown, bytes: Uint8Array) => {
      const result = enqueue.call(f.hub, peer, bytes);
      if (deserialize(new TextDecoder().decode(bytes))?.type === 'session_terminal_snapshot') {
        snapshotAssigned = true;
        assignments++;
      }
      return result;
    });
    f.trust.withAuthorizationEpochNonblocking = function (key, operation, migrate) {
      const result = withGrant.call(this, key, operation, migrate);
      if (snapshotAssigned) {
        snapshotAssigned = false;
        throw new InterprocessFileLockError('owned grant', 'injected failure after assignment');
      }
      return result as ReturnType<typeof operation>;
    };
    const read = f.read(view);
    await f.send(read);
    const snapshot = await f.reply(read);
    expect(snapshot.type).toBe('session_terminal_snapshot');
    const ping = await f.pingAfter(f.messages.indexOf(snapshot));
    await f.send(createPong(ping.id));
    await until(
      () => !Reflect.get(f.relayPeer().terminal ?? {}, 'prefix'),
      'original prefix settled',
    );
    expect(assignments).toBe(1);
    expect(f.messages.filter((m) => 'requestId' in m && m.requestId === read.id)).toHaveLength(1);
  });
}, 15_000);

test('A non-retryable grant fault before sending the challenge retries', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const enqueue = Reflect.get(f.hub, 'enqueueTerminal') as (
      peer: unknown,
      original: string,
      current?: () => boolean,
    ) => Promise<void> | undefined;
    let fail = true;
    Reflect.set(
      f.hub,
      'enqueueTerminal',
      (peer: unknown, original: string, current?: () => boolean) => {
        const send = () => enqueue.call(f.hub, peer, original, current);
        if (!fail || deserialize(original)?.type !== 'ping') return send();
        fail = false;
        const path = join(f.home, 'authorized_keys.json');
        // Creating a lock beneath a regular file fails before the grant callback.
        Reflect.set(f.trust, 'authorizedKeysPath', join(path, 'keys'));
        try {
          return send();
        } finally {
          Reflect.set(f.trust, 'authorizedKeysPath', path);
        }
      },
    );
    const read = f.read(view);
    await f.send(read);
    const snapshot = await f.reply(read);
    const ping = await f.pingAfter(f.messages.indexOf(snapshot));
    expect(fail).toBe(false);
    expect(f.logs).toContain('unavailable');
    await f.send(createPong(ping.id));
    await until(
      () => !Reflect.get(f.relayPeer().terminal ?? {}, 'prefix'),
      'retried challenge settled',
    );
  });
}, 15_000);

test('Revoking the grant before a challenge stops the terminal timer', async () => {
  await withTerminal(async (f) => {
    const view = await f.openView();
    const relay = f.relayPeer();
    const terminal = relay.terminal;
    if (!terminal) throw new Error('Missing terminal lane');
    const send = Reflect.get(f.hub, 'enqueueTerminal') as (
      peer: unknown,
      original: string,
      current?: () => boolean,
    ) => Promise<void> | undefined;
    let challenge: string | undefined;
    Reflect.set(
      f.hub,
      'enqueueTerminal',
      (peer: unknown, original: string, current?: () => boolean) => {
        const message = deserialize(original);
        if (!challenge && message?.type === 'ping') {
          challenge = message.id;
          expect(f.trust.removeAuthorizedKey(f.device.fingerprint)).toBe(true);
        }
        return send.call(f.hub, peer, original, current);
      },
    );
    await f.send(f.read(view));
    await until(() => challenge !== undefined, 'hub attempted the challenge after the snapshot');
    expect(Reflect.get(relay, 'cancelled')).toBe(true);
    expect(Reflect.get(terminal, 'timer')).toBeUndefined();
    expect(f.messages.some((m) => m.type === 'ping' && m.id === challenge)).toBe(false);
  });
}, 15_000);

test('Borrowed model and malformed open each get a correlated refusal', async () => {
  await withTerminal(async (f) => {
    const borrowed = f.capture.contextFor(f.open.sessionId)?.borrow();
    if (!borrowed) throw new Error('Model unavailable');
    try {
      await f.send(f.open);
      expect(await f.reply(f.open)).toMatchObject({ code: 'busy' });
    } finally {
      borrowed.release();
    }
    const malformed = { ...f.open, id: randomUUID(), binding: { ...f.open.binding, extra: true } };
    if (!f.sendOriginal) throw new Error('Missing raw peer send');
    await f.sendOriginal(JSON.stringify(malformed));
    expect(await f.reply(malformed)).toMatchObject({ code: 'malformed' });
    await f.openView();
  });
}, 15_000);

test('Busy grant retries control, snapshot and challenge before assigning a counter', async () => {
  await withTerminal(async (f) => {
    const attempt = Reflect.get(f.hub, 'enqueueTerminal') as (
      peer: unknown,
      original: string,
      current?: () => boolean,
    ) => Promise<void> | undefined;
    const faults = new Set(['session_terminal_opened', 'session_terminal_snapshot', 'ping']);
    let challenge: string | undefined;
    let releaseChallenge = false;
    Reflect.set(
      f.hub,
      'enqueueTerminal',
      (peer: unknown, original: string, current?: () => boolean) => {
        const message = deserialize(original);
        const send = () => attempt.call(f.hub, peer, original, current);
        if (!message) return send();
        if (faults.delete(message.type)) {
          if (message.type === 'ping') challenge = message.id;
          // Hold the real grant lock for precisely this admission attempt.
          const outcome = withInterprocessFileLockNonblocking(
            join(f.home, 'authorized_keys.json'),
            send,
          );
          expect(outcome).toBeUndefined();
          return outcome;
        }
        if (message.type === 'ping' && !releaseChallenge) return;
        return send();
      },
    );
    const view = await f.openView();
    const read = f.read(view);
    await f.send(read);
    expect((await f.reply(read)).type).toBe('session_terminal_snapshot');
    await until(() => challenge !== undefined, 'hub challenged the assigned prefix');
    if (!challenge) throw new Error('Missing actual challenge');
    await f.send(createPong(challenge));
    const blocked = f.read(view);
    await f.send(blocked);
    expect(await f.reply(blocked)).toMatchObject({ code: 'busy' });
    releaseChallenge = true;
    await f.wait((m) => m.type === 'ping' && m.id === challenge);
    await f.send(createPong(challenge));
    await until(() => !Reflect.get(f.relayPeer().terminal ?? {}, 'prefix'), 'matching pong');
    expect(faults.size).toBe(0);
    const next = f.read(view);
    await f.send(next);
    expect((await f.reply(next)).type).toBe('session_terminal_snapshot');
  });
}, 20_000);

test('Another device reads during an outstanding prefix and after phone loss', async () => {
  await withTerminal(
    async (f) => {
      const view = await f.openView();
      const read = f.read(view);
      await f.send(read);
      expect((await f.reply(read)).type).toBe('session_terminal_snapshot');
      await until(f.waitingForPong, 'first device has an unacknowledged snapshot');
      await until(f.available, 'first local receipt');

      const received: ProtocolMessage[] = [];
      let failure: unknown;
      const other = await openTerminalPeer(
        f.url,
        f.otherDeviceHome,
        f.machineKey,
        (message) => received.push(message),
        (error) => {
          failure = error;
        },
      );
      async function wait<T extends ProtocolMessage>(match: (m: ProtocolMessage) => m is T) {
        await until(() => failure !== undefined || received.some(match), 'second terminal device');
        if (failure) throw failure;
        const reply = received.find(match);
        if (!reply) throw new Error('Missing second device reply');
        return reply;
      }
      try {
        await other.send(createHello('second terminal device', 'terminal'));
        await wait((m) => m.type === 'hello_ack' && m.sessionId === null);
        await other.send(
          createHello('second terminal device', 'terminal', { resumeSessionId: read.sessionId }),
        );
        await wait((m) => m.type === 'hello_ack' && m.sessionId === read.sessionId);
        const open = { ...f.open, id: randomUUID() };
        await other.send(open);
        const opened = await wait(
          (m) => m.type === 'session_terminal_opened' && m.requestId === open.id,
        );
        const readOther = async () => {
          const request = f.read(opened.viewId);
          await other.send(request);
          const snapshot = await wait(
            (m) => m.type === 'session_terminal_snapshot' && m.requestId === request.id,
          );
          const ping = await wait(
            (m) => m.type === 'ping' && received.indexOf(m) > received.indexOf(snapshot),
          );
          await other.send(createPong(ping.id));
        };
        await readOther();
        f.disconnect?.();
        await until(
          () => f.charged().records.filter((r: { kind: string }) => r.kind === 'view').length === 1,
          'disconnected device view released',
        );
        expect(
          f.charged().records.filter((r: { kind: string }) => r.kind === 'model'),
        ).toHaveLength(1);
        await readOther();
      } finally {
        other.socket.close();
      }
    },
    { secondDevice: true },
  );
}, 20_000);

test('An open during pending parser output answers busy', async () => {
  await withTerminal(async (f) => {
    const captures = Reflect.get(f.capture, 'captures') as Map<string, { screen: BoundedScreen }>;
    const screen = captures.get(f.open.sessionId)?.screen;
    if (!screen) throw new Error('Missing live parser');
    const handle = f.service.handle;
    let outputQueued = false;
    f.service.handle = function (id, ingress) {
      if (!outputQueued) {
        outputQueued = true;
        expect(screen.observe(Buffer.from('pending parser output'))).toBe(true);
        expect(screen.pending.operations).toBeGreaterThan(0);
      }
      handle.call(this, id, ingress);
    };
    await f.send(f.open);
    expect(await f.reply(f.open)).toMatchObject({ code: 'busy' });
    await screen.whenIdle();
    await f.openView();
  });
}, 15_000);

test.each([true, false])(
  'CLI hub and child use the source Worker (capture %s)',
  async (enabled) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'remi-relay-cli-')));
    const worker = await startWorker();
    const processes: Bun.Subprocess[] = [];
    let socket: Awaited<ReturnType<typeof openTerminalPeer>>['socket'] | undefined;
    const hubLog = { text: '' };
    const childLog = { text: '' };
    try {
      const userHome = join(home, 'user');
      const work = join(home, 'project');
      mkdirSync(userHome, { mode: 0o700 });
      mkdirSync(work, { mode: 0o700 });
      const agents = installFakeAgents(userHome, { claude: true });
      const marker = 'relay process screen';
      writeFileSync(
        join(userHome, 'fake-bin', 'claude'),
        FAKE_CLAUDE.replace('i=0', `printf '\\033[2J\\033[H%s' '${marker}'\ni=0`),
      );
      const trust = new IdentityStore(home);
      await trust.generate();
      const machine = await trust.unlock();
      const deviceHome = join(home, 'device');
      const deviceStore = new IdentityStore(deviceHome);
      await deviceStore.generate();
      const device = await deviceStore.unlock();
      await trust.addAuthorizedKey(device.publicKeyRaw, 'owned CLI relay device');
      await new RelayDeviceStore(home, trust).add(device.publicKeyRaw, 'owned CLI relay device');

      const pickPort = () => {
        const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
        const port = listener.port;
        listener.stop(true);
        if (!port || port < 19090 || port > 65515) throw new Error('No safe CLI fixture port');
        return port;
      };
      const base = pickPort();
      let childPort = pickPort();
      while (childPort >= base && childPort <= base + 20) childPort = pickPort();
      writeFileSync(
        join(home, 'config.toml'),
        `
[daemon]
bind = "127.0.0.1"
base_port = ${base}
[daemon.panes]
terminal_view = ${enabled}
[network]
relay = true
signaling_url = "${worker.wsUrl}"
`,
      );
      const spawn = (args: string[], log: { text: string }, cwd = work) => {
        const proc = Bun.spawn(
          [
            process.execPath,
            '--no-env-file',
            join(import.meta.dir, '../../packages/daemon/src/entry.ts'),
            ...args,
            '--no-mdns',
            '--no-telegram',
          ],
          {
            env: {
              ...agents.env,
              HOME: userHome,
              REMI_HOME: home,
              TMPDIR: tmpdir(),
              TERM: 'xterm-256color',
            },
            cwd,
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        processes.push(proc);
        collect(proc.stdout, log);
        collect(proc.stderr, log);
        return proc;
      };
      const hub = spawn(['serve', '--relay'], hubLog);
      await until(
        () => hubLog.text.includes('Relay control admitted') || hub.exitCode !== null,
        'CLI hub admission',
        20_000,
      );
      expect(hub.exitCode).toBeNull();
      const child = spawn(['--daemon', '--no-relay', '--port', String(childPort)], childLog);
      const live = new SessionRegistryFile(join(home, 'live-sessions'));
      const entry = () => live.listLive().find((row) => row.pid === child.pid);
      await until(() => !!entry() || child.exitCode !== null, 'CLI child registration', 20_000);
      const sessionId = entry()?.sessionId;
      if (!sessionId) throw new Error('CLI child did not register');
      const machineKey = Buffer.from(machine.publicKeyRaw, 'base64');
      const rid = Buffer.from(await relayV2.ridOf(machineKey)).toString('hex');
      const received: ProtocolMessage[] = [];
      let failure: unknown;
      const peer = await openTerminalPeer(
        clientUrl(worker, rid),
        deviceHome,
        machineKey,
        (message) => received.push(message),
        (error) => {
          failure = error;
        },
      );
      socket = peer.socket;
      async function wait<T extends ProtocolMessage>(match: (m: ProtocolMessage) => m is T) {
        await until(() => failure !== undefined || received.some(match), 'CLI relay reply', 12_000);
        if (failure) throw failure;
        const message = received.find(match);
        if (!message) throw new Error('Missing CLI reply');
        return message;
      }
      await peer.send(createHello('owned process test', 'terminal'));
      const hubAck = await wait((m) => m.type === 'hello_ack' && m.sessionId === null);
      expect(hubAck.capabilities).toContain('terminal_view_relay');
      await peer.send(
        createHello('owned process test', 'terminal', { resumeSessionId: sessionId }),
      );
      const childAck = await wait(
        (m) =>
          m.type === 'hello_ack' &&
          m.sessionId === sessionId &&
          !!m.harnessSessionId &&
          (!enabled || m.capabilities?.includes('terminal_view') === true),
      );
      expect(childAck.capabilities?.includes('terminal_view') ?? false).toBe(enabled);
      const envelope = () => ({ id: randomUUID(), sessionId, timestamp: now() });
      const open = () => ({
        ...envelope(),
        type: 'session_terminal_open' as const,
        binding: { harness: 'claude' as const, harnessSessionId: childAck.harnessSessionId ?? '' },
      });
      const reply = (request: TerminalViewRequest) =>
        wait((m) => 'requestId' in m && m.requestId === request.id);
      // A real child can report busy while its startup parser or shared grant
      // lock is occupied. Retry only explicit busy outcomes with fresh IDs.
      async function requestWithBusyRetry(make: () => TerminalViewRequest) {
        const deadline = performance.now() + 4000;
        for (;;) {
          const request = make();
          await peer.send(request);
          const result = await reply(request);
          if (
            result.type !== 'session_terminal_refused' ||
            result.code !== 'busy' ||
            performance.now() >= deadline
          )
            return result;
          await Bun.sleep(25);
        }
      }
      const opened = await requestWithBusyRetry(open);
      if (!enabled) {
        expect(opened).toMatchObject({ type: 'session_terminal_refused', code: 'unavailable' });
        return;
      }
      if (opened.type !== 'session_terminal_opened')
        throw new Error(`CLI terminal did not open: ${JSON.stringify(opened)}`);
      const read = () => ({
        ...envelope(),
        type: 'session_terminal_read' as const,
        viewId: opened.viewId,
        afterRevision: null,
      });
      const readScreen = async () => {
        const snapshot = await requestWithBusyRetry(read);
        if (snapshot.type !== 'session_terminal_snapshot')
          throw new Error(`CLI terminal did not return a snapshot: ${JSON.stringify(snapshot)}`);
        const challenge = await wait(
          (m) => m.type === 'ping' && received.indexOf(m) > received.indexOf(snapshot),
        );
        return { line: snapshot.lines[0], challenge };
      };
      // On a loaded computer the first screen can come before the agent has printed anything.
      let screen = await readScreen();
      for (const end = performance.now() + 10_000; !screen.line && performance.now() < end; ) {
        await peer.send(createPong(screen.challenge.id));
        screen = await readScreen();
      }
      expect(screen.line).toBe(marker);
      const { challenge } = screen;
      const siblingWork = join(home, 'sibling');
      mkdirSync(siblingWork);
      const sibling = spawn(
        ['--daemon', '--no-relay', '--port', String(pickPort())],
        childLog,
        siblingWork,
      );
      const siblingEntry = () => live.listLive().find((row) => row.pid === sibling.pid);
      await until(() => !!siblingEntry() || sibling.exitCode !== null, 'second CLI child', 20_000);
      const siblingId = siblingEntry()?.sessionId;
      if (!siblingId) throw new Error('Second CLI child did not register');
      await peer.send(
        createHello('owned process test', 'terminal', { resumeSessionId: siblingId }),
      );
      const siblingAck = await wait(
        (m) =>
          m.type === 'hello_ack' &&
          m.sessionId === siblingId &&
          !!m.harnessSessionId &&
          m.capabilities?.includes('terminal_view') === true,
      );
      const siblingOpen = () => ({
        ...open(),
        sessionId: siblingId,
        binding: {
          harness: 'claude' as const,
          harnessSessionId: siblingAck.harnessSessionId ?? '',
        },
      });
      await peer.send(createDetachSession(sessionId));
      expect(
        await wait((m) => m.type === 'detach_session_ack' && m.sessionId === sessionId),
      ).toMatchObject({ success: true });
      const siblingOpened = await requestWithBusyRetry(siblingOpen);
      if (siblingOpened.type !== 'session_terminal_opened')
        throw new Error(`Second CLI terminal did not open: ${JSON.stringify(siblingOpened)}`);
      const siblingRead = () => ({
        ...read(),
        sessionId: siblingId,
        viewId: siblingOpened.viewId,
      });
      const blocked = siblingRead();
      await peer.send(blocked);
      expect(await reply(blocked)).toMatchObject({ code: 'busy' });
      await peer.send(createPong(challenge.id));
      expect(await requestWithBusyRetry(siblingRead)).toMatchObject({
        type: 'session_terminal_snapshot',
      });
      const afterDetach = open();
      await peer.send(afterDetach);
      expect(await reply(afterDetach)).toMatchObject({ code: 'unavailable' });
    } catch (error) {
      throw new Error(
        `Owned CLI relay failed: ${String(error)}\nHub:\n${hubLog.text}\nChild:\n${childLog.text}`,
        { cause: error },
      );
    } finally {
      socket?.close();
      const release = join(home, 'user', 'fake-claude', 'release');
      if (existsSync(join(home, 'user', 'fake-claude'))) writeFileSync(release, '');
      for (const proc of processes.reverse()) {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
        await Promise.race([proc.exited, Bun.sleep(2000)]);
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        await proc.exited;
      }
      await worker.stop();
      rmSync(home, { recursive: true, force: true });
    }
  },
  55_000,
);

test('Relay forwards session_terminal_input with ciphertext at Worker, preserves in-flight snapshot read, returns busy on child backpressure and yields to read/ping under sustained typing', async () => {
  await withTerminal(
    async (f) => {
      expect(f.hubAck.capabilities).toContain('terminal_input');
      expect(f.childAck.capabilities).toContain('terminal_input');
      const view = await f.openView();

      // 1. Exact bytes forwarded through HubRelay -> ChildProxy -> child PTY, ciphertext only at Worker.
      const marker = 'relay-input-secret-42\r';
      const payload = Buffer.from(marker, 'utf8');
      const inputReq = f.sendInput(view, payload);
      await f.send(inputReq);
      expect(await f.reply(inputReq)).toMatchObject({
        type: 'session_terminal_input_result',
        viewId: view,
        acceptedBytes: payload.byteLength,
      });
      await until(
        () => f.readStdin().byteLength >= payload.byteLength,
        'child PTY received exact Relay input bytes',
      );
      expect(f.readStdin()).toEqual(payload);
      expect(f.pty.input.state).toBe('draft');
      for (const frame of f.wire.frames) {
        expect(Buffer.from(frame.bytes).includes(marker)).toBe(false);
      }

      // 2. Sending input while a snapshot read is in flight does not clobber the read receipt.
      const peer = f.relayPeer();
      Reflect.set(peer, 'pendingApplications', 1);
      const readReq = f.read(view);
      await f.send(readReq);
      await until(f.waitingSnapshot, 'snapshot waiting at hub while read is in flight');
      const concurrentBytes = Buffer.from('\x1b[A', 'utf8');
      const concurrentInput = f.sendInput(view, concurrentBytes);
      await f.send(concurrentInput);
      expect(await f.reply(concurrentInput)).toMatchObject({
        type: 'session_terminal_input_result',
        viewId: view,
        acceptedBytes: concurrentBytes.byteLength,
      });
      // Release ordinary hold and verify the snapshot still arrives cleanly.
      Reflect.set(peer, 'pendingApplications', 0);
      const snapshot = await f.reply(readReq);
      expect(snapshot).toMatchObject({
        type: 'session_terminal_snapshot',
        viewId: view,
      });
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      await f.send(createPong(ping.id));
      await until(() => !Reflect.get(peer.terminal ?? {}, 'prefix'), 'snapshot lane settled');

      // 3. Transient child-socket backpressure (bufferedAmount !== 0) refuses with busy, not unavailable.
      const proxy = peer.proxy;
      if (!proxy) throw new Error('Missing child proxy');
      const children = Reflect.get(proxy, 'children') as Map<string, { ws: WebSocket }>;
      const childEntry = children.get(f.sessionId);
      if (!childEntry) throw new Error('Missing attached child socket');
      Object.defineProperty(childEntry.ws, 'bufferedAmount', { configurable: true, value: 16 });
      try {
        const backpressured = f.sendInput(view, Buffer.from('z'));
        await f.send(backpressured);
        expect(await f.reply(backpressured)).toMatchObject({
          type: 'session_terminal_refused',
          operation: 'session_terminal_input',
          code: 'busy',
        });
      } finally {
        Reflect.deleteProperty(childEntry.ws, 'bufferedAmount');
      }

      // 4. Anti-starvation: 4 real control emissions yield to a waiting read.frame before queued controls.
      const terminal = peer.terminal;
      if (!terminal) throw new Error('Missing RelayTerminalView');
      await Bun.sleep(1050);
      for (let i = 0; i < 4; i++) {
        const req = f.sendInput(view, Buffer.from(`w${i}`));
        await f.send(req);
        expect(await f.reply(req)).toMatchObject({
          type: 'session_terminal_input_result',
          viewId: view,
        });
      }
      Reflect.set(peer, 'pendingApplications', 1);
      Reflect.set(peer, 'pendingSends', relayV2.MAX_PENDING_SENDS - 1);
      const starvedRead = f.read(view);
      await f.send(starvedRead);
      await until(f.waitingSnapshot, 'snapshot ready to test anti-starvation');
      const queuedInputs = [
        f.sendInput(view, Buffer.from('q0')),
        f.sendInput(view, Buffer.from('q1')),
      ];
      for (const req of queuedInputs) await f.send(req);
      await until(
        () => (Reflect.get(terminal, 'controls') as unknown[]).length >= 2,
        'two queued input replies waiting alongside ready snapshot',
      );
      Reflect.set(peer, 'pendingSends', 0);
      Reflect.set(peer, 'pendingApplications', 0);
      const starvedSnap = await f.reply(starvedRead);
      expect(starvedSnap.type).toBe('session_terminal_snapshot');
      const starvedPing = await f.pingAfter(f.messages.indexOf(starvedSnap));
      const queuedReplies = await Promise.all(queuedInputs.map((req) => f.reply(req)));
      const snapIndex = f.messages.indexOf(starvedSnap);
      for (const reply of queuedReplies) {
        expect(reply.type).toBe('session_terminal_input_result');
        expect(snapIndex).toBeLessThan(f.messages.indexOf(reply));
      }

      // 5. Anti-starvation for prefix.ping: 4 real control emissions yield to a waiting challenge ping.
      await Bun.sleep(1550);
      Reflect.set(peer, 'pendingApplications', 1);
      for (let i = 0; i < 4; i++) {
        const req = f.sendInput(view, Buffer.from(`p${i}`));
        await f.send(req);
        expect(await f.reply(req)).toMatchObject({
          type: 'session_terminal_input_result',
          viewId: view,
        });
      }
      Reflect.set(peer, 'pendingSends', relayV2.MAX_PENDING_SENDS - 1);
      const busyRead = f.read(view);
      await f.send(busyRead);
      const pingQueuedInputs = [
        f.sendInput(view, Buffer.from('r0')),
        f.sendInput(view, Buffer.from('r1')),
      ];
      for (const req of pingQueuedInputs) await f.send(req);
      await until(
        () =>
          Reflect.get(terminal, 'prefix')?.pingStarted === false &&
          (Reflect.get(terminal, 'controls') as unknown[]).length >= 3,
        'rechallenge ping and queued input replies ready together',
      );
      const pingSearchFrom = f.messages.indexOf(starvedPing);
      Reflect.set(peer, 'pendingSends', 0);
      Reflect.set(peer, 'pendingApplications', 0);
      const rechallengePing = await f.pingAfter(pingSearchFrom);
      const pingQueuedReplies = await Promise.all(pingQueuedInputs.map((req) => f.reply(req)));
      const rechallengeIndex = f.messages.indexOf(rechallengePing);
      for (const reply of pingQueuedReplies) {
        expect(reply.type).toBe('session_terminal_input_result');
        expect(rechallengeIndex).toBeLessThan(f.messages.indexOf(reply));
      }
      expect(await f.reply(busyRead)).toMatchObject({
        type: 'session_terminal_refused',
        code: 'busy',
      });
      await f.send(createPong(rechallengePing.id));
    },
    { recordInput: true },
  );
}, 25_000);

test('Relay drains queued session_terminal_input replies when endRead fires during an anti-starvation yield', async () => {
  await withTerminal(
    async (f) => {
      const view = await f.openView();
      const peer = f.relayPeer();
      const terminal = peer.terminal;
      if (!terminal) throw new Error('Missing RelayTerminalView');

      // Drive 4 real control emissions so controlsSinceFrame reaches the yield threshold naturally.
      for (let i = 0; i < 4; i++) {
        const req = f.sendInput(view, Buffer.from(`e${i}`));
        await f.send(req);
        expect(await f.reply(req)).toMatchObject({
          type: 'session_terminal_input_result',
          viewId: view,
        });
      }

      Reflect.set(peer, 'pendingApplications', 1);
      Reflect.set(peer, 'pendingSends', relayV2.MAX_PENDING_SENDS - 1);
      const expiringRead = f.read(view);
      await f.send(expiringRead);
      await until(f.waitingSnapshot, 'snapshot ready before read expiry during yield');
      const queuedInputs = [
        f.sendInput(view, Buffer.from('d0')),
        f.sendInput(view, Buffer.from('d1')),
      ];
      for (const req of queuedInputs) await f.send(req);
      await until(
        () => (Reflect.get(terminal, 'controls') as unknown[]).length >= 2,
        'queued input replies waiting before endRead fires',
      );

      // Force read expiry right as advance() enters with yieldToFrame === true.
      const pendingRead = Reflect.get(terminal, 'read') as { deadline: number } | undefined;
      if (!pendingRead) throw new Error('Missing pending read');
      pendingRead.deadline = performance.now() - 1;
      Reflect.set(peer, 'pendingSends', 0);
      Reflect.set(peer, 'pendingApplications', 0);

      for (const req of queuedInputs) {
        expect(await f.reply(req)).toMatchObject({
          type: 'session_terminal_input_result',
          viewId: view,
        });
      }
      expect(await f.reply(expiringRead)).toMatchObject({
        type: 'session_terminal_refused',
        operation: 'session_terminal_read',
        code: 'expired',
      });
    },
    { recordInput: true },
  );
}, 20_000);

test('Relay refuses session_terminal_input with unavailable when child or hub lacks terminal_input or after detach', async () => {
  // Child lacks terminal_input while advertising terminal_view.
  await withTerminal(
    async (f) => {
      expect(f.hubAck.capabilities).toContain('terminal_input');
      expect(f.childAck.capabilities).toContain('terminal_view');
      expect(f.childAck.capabilities).not.toContain('terminal_input');
      const view = await f.openView();
      const req = f.sendInput(view, Buffer.from('x'));
      await f.send(req);
      expect(await f.reply(req)).toMatchObject({
        type: 'session_terminal_refused',
        operation: 'session_terminal_input',
        code: 'unavailable',
      });
    },
    { inputChild: false },
  );

  // Hub lacks terminal_input while advertising terminal_view_relay.
  await withTerminal(
    async (f) => {
      expect(f.hubAck.capabilities).toContain('terminal_view_relay');
      expect(f.hubAck.capabilities).not.toContain('terminal_input');
      expect(f.childAck.capabilities).toContain('terminal_input');
      const view = await f.openView();
      const req = f.sendInput(view, Buffer.from('x'));
      await f.send(req);
      expect(await f.reply(req)).toMatchObject({
        type: 'session_terminal_refused',
        operation: 'session_terminal_input',
        code: 'unavailable',
      });
    },
    { inputHub: false },
  );

  // After detach_session, session_terminal_input is refused with unavailable and 0 bytes written.
  await withTerminal(async (f) => {
    const view = await f.openView();
    await f.send(createDetachSession(f.sessionId));
    expect(
      await f.wait((m) => m.type === 'detach_session_ack' && m.sessionId === f.sessionId),
    ).toMatchObject({ success: true });
    const req = f.sendInput(view, Buffer.from('x'));
    await f.send(req);
    expect(await f.reply(req)).toMatchObject({
      type: 'session_terminal_refused',
      operation: 'session_terminal_input',
      code: 'unavailable',
    });
  });

  // After device revocation, session_terminal_input writes 0 PTY bytes and channel closes.
  await withTerminal(async (f) => {
    const view = await f.openView();
    revokeGrantInProcess(f.trust, f.device.fingerprint);
    const req = f.sendInput(view, Buffer.from('x'));
    try {
      await f.send(req);
    } catch {
      // Socket may already be closing after revocation.
    }
    await until(f.isDisconnected, 'revoked relay channel closes without PTY writes');
  });
}, 35_000);
