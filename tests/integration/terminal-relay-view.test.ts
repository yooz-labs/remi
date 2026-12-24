/** Production hub, child proxy and terminal service over the source Worker and a real PTY. */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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
  createHello,
  createHelloAck,
  createPing,
  createPong,
  createSessionListRequest,
  createSessionListResponse,
  deserialize,
  encodeTerminalViewFrame,
  hubSupport,
  now,
  relayV2,
  serialize,
} from '@remi/shared';
import { WebSocketAdapter } from '../../packages/daemon/src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../packages/daemon/src/api/message-api.ts';
import { Authenticator } from '../../packages/daemon/src/auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../../packages/daemon/src/auth/capability-token.ts';
import { IdentityStore } from '../../packages/daemon/src/auth/identity-store.ts';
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
import { TerminalCaptureHost } from '../../packages/daemon/src/terminal/capture-host.ts';
import { TerminalViewService } from '../../packages/daemon/src/terminal/view-service.ts';
import { until } from '../../packages/daemon/tests/helpers/browser-link-service-fixture.ts';
import { noProfilesRelayPolicy } from '../../packages/daemon/tests/helpers/no-profiles-policy.ts';
import { tapWorker } from '../../packages/daemon/tests/helpers/worker-tap.ts';
import {
  type PeerEvent,
  openTerminalPeer,
} from '../../packages/daemon/tests/terminal/relay-terminal-peer.ts';
import { clientUrl } from '../../packages/signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../packages/signaling/tests/e2e/harness.ts';

const screenText = ['owned terminal one', 'owned terminal two', 'owned terminal three'] as const;
interface Options {
  readonly advertised?: boolean;
  readonly enabled?: boolean;
  readonly separateDevice?: boolean;
}

async function withTerminal(
  run: (f: Awaited<ReturnType<typeof startTerminal>>) => Promise<void>,
  options: Options = {},
) {
  const cleanups: (() => unknown)[] = [];
  const errors: unknown[] = [];
  try {
    const f = await startTerminal(cleanups, options);
    await run(f);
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
}

async function startTerminal(
  cleanups: (() => unknown)[],
  { advertised = true, enabled = true, separateDevice = false }: Options,
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'remi-terminal-relay-')));
  cleanups.push(() => rmSync(home, { force: true, recursive: true }));
  const userHome = join(home, 'user');
  mkdirSync(userHome, { mode: 0o700 });
  const worker = await startWorker();
  cleanups.push(() => worker.stop());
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
  const authority = new SecurePushStore(home, trust);
  const sessions = new SessionRegistry();
  const bindings = new SessionBindingStore(new SessionStore(join(home, 'sessions.json')));
  const live = new SessionRegistryFile(join(home, 'live'));
  const capture = new TerminalCaptureHost(home);
  const sessionId = randomUUID();
  const prefix = join(home, 'pty');
  const binding = { harness: 'claude' as const, harnessSessionId: randomUUID() };
  const pty = new PTYSession(
    {
      command: process.execPath,
      args: [
        '--no-env-file',
        join(import.meta.dir, '../../packages/daemon/tests/helpers/terminal-output-child.ts'),
        '--owned-output-child',
        prefix,
        screenText[0] as string,
      ],
      cwd: home,
      env: { HOME: userHome, REMI_HOME: home, TMPDIR: tmpdir(), PATH: '/usr/bin:/bin' },
      size: { cols: 40, rows: 4 },
    },
    {},
  );
  cleanups.push(async () => {
    await pty.close(1000);
    if (pty.childPid !== null) {
      expect(pty.isRunning).toBe(false);
      expect(JSON.parse(readFileSync(`${prefix}.input`, 'utf8')).inputBytes).toBe(0);
    }
    await capture.closeAll();
  });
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
        return question.id;
      },
    },
    sessionId,
  );
  cleanups.push(() => gate.cancelStale('owned terminal test closing'));
  const input = createInputHandlers({
    sessionRegistry: sessions,
    bindingStore: bindings,
    send: (id, message) => adapter.sendRaw(id, message),
    ...gateAnswerDeps(() => gate),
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
            ...binding,
            attachState: 'attached',
            capabilities: service.isAvailable(id) ? ['terminal_view'] : [],
          }),
        );
      },
      onTerminalView: (id, ingress) => service.handle(id, ingress),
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
        if (line === 'Relay control admitted') admitted = true;
      },
    },
    {
      onConnect(id) {
        hub.sendRaw(
          id,
          createHelloAck('owned hub', null, {
            capabilities: advertised ? HUB_CAPABILITIES : [],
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
  cleanups.push(() => hub.stop());
  await hub.start();
  await until(() => admitted, 'source Worker admitted production hub', 5000);
  const machineKey = Buffer.from(machine.publicKeyRaw, 'base64');
  const rid = await relayV2.ridOf(machineKey);
  const url = clientUrl(worker, Buffer.from(rid).toString('hex'));
  const messages: ProtocolMessage[] = [];
  let failure: unknown;
  let disconnected = false;
  let send: (message: ProtocolMessage, stop?: boolean) => unknown;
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
      if (child.exitCode === null) child.kill('SIGCONT');
    };
    send = (message, stop = false) => child.send({ kind: 'send', message, stop });
    cleanups.push(async () => {
      resumeDevice();
      if (child.exitCode === null) {
        child.send({ kind: 'close' });
        await Promise.race([child.exited, Bun.sleep(1000)]);
      }
      if (child.exitCode === null) child.kill('SIGKILL');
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
    );
    void peer.socket.closed.then(() => {
      disconnected = true;
    });
    send = peer.send;
    cleanups.push(() => peer.socket.close());
  }
  async function wait<T extends ProtocolMessage>(
    match: (message: ProtocolMessage) => message is T,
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
    await send(open);
    const opened = await reply(open);
    if (opened.type !== 'session_terminal_opened') throw new Error('Terminal did not open');
    return opened.viewId;
  }
  async function holdList() {
    await send(createSessionListRequest());
    await until(() => !!listReply, 'pending machine list');
    return () => listReply?.();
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
  const holdNo = () =>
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
  async function print(text: string) {
    const revision = capture.contextFor(sessionId)?.revision ?? 0;
    writeFileSync(
      `${prefix}.next`,
      JSON.stringify({
        sequence: ++sequence,
        kind: 'output',
        output: Buffer.from(`\x1b[2J\x1b[H${text}`).toString('base64'),
      }),
    );
    renameSync(`${prefix}.next`, `${prefix}.command`);
    await until(
      () => (capture.contextFor(sessionId)?.revision ?? 0) > revision,
      'new actual PTY output',
    );
  }
  return {
    send,
    wait,
    reply,
    pingAfter,
    messages,
    hubAck,
    childAck,
    open,
    read,
    close,
    available,
    print,
    wire,
    hub,
    trust,
    device,
    live,
    liveEntry,
    capture,
    adapter,
    isDisconnected: () => disconnected,
    stopped: (id: string) => stopped === id,
    resumeDevice,
    openView,
    holdList,
    chat,
    holdNo,
    answerNo: () => createAnswer(sessionId, question.id, 'No', binding.harnessSessionId),
    charged: () => JSON.parse(readFileSync(join(home, 'terminal-view/reservations.json'), 'utf8')),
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
    let revision: number | null = null;
    let previousRead = Number.NEGATIVE_INFINITY;
    for (const text of screenText) {
      if (revision !== null) await f.print(text);
      const read = f.read(opened.viewId, revision);
      await f.send(read);
      const snapshot = await f.reply(read);
      if (snapshot.type !== 'session_terminal_snapshot') throw new Error('No terminal snapshot');
      expect(snapshot.lines).toEqual([text, '', '', '']);
      expect(performance.now() - previousRead).toBeGreaterThanOrEqual(980);
      previousRead = performance.now();
      revision = snapshot.revision;
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      expect(f.available()).toBe(false);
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

test('A stopped device, early pong and wrong pong hold the charge until timeout while chat survives', async () => {
  await withTerminal(
    async (f) => {
      const viewId = await f.openView();
      await until(f.available, 'initial model available');
      const early = createPing();
      await f.send(createPong(early.id));
      const read = f.read(viewId);
      const prior = f.wire.frames.length;
      await f.send(read, true);
      await until(() => f.stopped(read.id), 'device stopping after forwarding read');
      await until(
        () =>
          f.wire.frames
            .slice(prior)
            .filter((frame) => frame.peer === 'hub' && frame.sent && frame.kind === 'binary')
            .length >= 2,
        'snapshot and ordered challenge sent while device stopped',
      );
      expect(f.messages.some((message) => message.type === 'session_terminal_snapshot')).toBe(
        false,
      );
      expect(f.available()).toBe(false);
      f.resumeDevice();
      const snapshot = await f.reply(read);
      if (snapshot.type !== 'session_terminal_snapshot')
        throw new Error('Missing stopped snapshot');
      const ping = await f.pingAfter(f.messages.indexOf(snapshot));
      expect(ping.id).not.toBe(snapshot.id);
      // Legacy extra sessionId must never bypass the encrypted challenge via the child's receipt.
      const untrusted = { ...createPong(snapshot.id), sessionId: read.sessionId };
      await f.send(untrusted);
      await f.send(createPong(randomUUID()));
      const ordinary = createPing();
      await f.send(ordinary);
      await f.wait((message) => message.type === 'pong' && message.pingId === ordinary.id);
      expect(f.available()).toBe(false);
      expect(f.capture.contextFor(read.sessionId)).not.toBeNull();

      const expired = await f.wait(
        (message) => message.type === 'session_terminal_refused' && message.requestId === read.id,
        17_000,
      );
      expect(expired).toMatchObject({ code: 'expired' });
      await until(
        () => f.capture.contextFor(read.sessionId) === null,
        'timed-out model quarantined',
      );
      expect(f.charged().records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'model', session: read.sessionId }),
          expect.objectContaining({ kind: 'view' }),
        ]),
      );
      await f.send(createPong(ping.id));
      const chat = f.chat('Chat after terminal expiry');
      expect(await f.wait((message) => message.id === chat.id)).toEqual(chat);
      expect(f.isDisconnected()).toBe(false);
    },
    { separateDevice: true },
  );
}, 30_000);

test('Held No and chat take the encrypted channel before a waiting snapshot', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const held = f.holdNo();
    const releaseList = await f.holdList();
    const read = f.read(viewId);
    await f.send(read);
    await until(() => !f.available(), 'snapshot charged behind priority work');
    // The child has sent its frame, but the device cannot yet have seen a challenge.
    await f.send(createPong(read.id));
    const ordinary = createPing();
    await f.send(ordinary);
    await f.wait((message) => message.type === 'pong' && message.pingId === ordinary.id);
    expect(f.available()).toBe(false);
    await Bun.sleep(50);
    const chat = f.chat('Agent chat during terminal wait');
    const answer = f.answerNo();
    await f.send(answer);
    const answerResult = await f.wait(
      (message) => message.type === 'answer_result' && message.requestId === answer.id,
    );
    expect(answerResult).toMatchObject({ outcome: 'delivered' });
    expect(await held).toBe('deny');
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

test('Revocation after capture suppresses the waiting snapshot', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const releaseList = await f.holdList();
    const read = f.read(viewId);
    await f.send(read);
    await until(() => !f.available(), 'original grant captured its snapshot');
    expect(f.trust.removeAuthorizedKey(f.device.fingerprint)).toBe(true);
    releaseList();
    await until(() => f.capture.contextFor(read.sessionId) === null, 'revoked view quarantined');
    await Bun.sleep(100);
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
    await until(() => !f.available(), 'old child captured its snapshot');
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
    await until(
      () => f.capture.contextFor(read.sessionId) === null,
      'lost child quarantined its frame',
    );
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

test('A child receipt without a waiting read cannot complete as a heartbeat', async () => {
  await withTerminal(async (f) => {
    const viewId = await f.openView();
    await until(f.available, 'initial model available');
    const peers = Reflect.get(f.hub, 'peers') as Map<string, { proxy?: ChildProxy }>;
    const proxy = [...peers.values()][0]?.proxy;
    const read = f.read(viewId);
    // Exercise the actual child after its hub-side correlation has gone away.
    const child = proxy?.sendTerminal(read, encodeTerminalViewFrame(read));
    if (!child) throw new Error('Missing verified child');
    let snapshotId: string | undefined;
    let livenessConfirmed = false;
    const first = createPing();
    const second = createPing();
    child.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return;
      const message = deserialize(data);
      if (message?.type === 'session_terminal_snapshot' && message.requestId === read.id)
        snapshotId = message.id;
      if (message?.type === 'ping' && message.id === snapshotId) child.send(serialize(first));
      if (message?.type === 'pong' && message.pingId === first.id) child.send(serialize(second));
      if (message?.type === 'pong' && message.pingId === second.id) livenessConfirmed = true;
    });
    await until(() => livenessConfirmed, 'native receipt then regular child round trips');
    expect(f.available()).toBe(false);
    expect(f.messages.some((message) => message.type === 'session_terminal_snapshot')).toBe(false);
  });
}, 15_000);
