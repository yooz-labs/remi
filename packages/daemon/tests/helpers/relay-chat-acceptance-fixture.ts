/** Owns a Worker, a CLI hub and a CLI Claude daemon with an inert terminal input recorder. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CHAT_ACCEPTANCE_CAPABILITY,
  type HelloAckMessage,
  type ProtocolMessage,
  type UUID,
  createHello,
  createPong,
  deserialize,
  generateId,
  relayV2,
  serialize,
} from '@remi/shared';
import { Socket, admit, clientUrl } from '../../../signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../../signaling/tests/e2e/harness.ts';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { resolveDaemonWsTarget } from '../../src/cli/daemon-target.ts';
import { createConnectionHandlers } from '../../src/cli/handlers/connection-events.ts';
import { createSessionHandlers } from '../../src/cli/handlers/session-events.ts';
import {
  sessionChatMode,
  sessionHasChatWriter,
} from '../../src/cli/handlers/session-list-entries.ts';
import { setPrimarySessionId } from '../../src/cli/session-state.ts';
import type { HarnessStructuredChat } from '../../src/harness/types.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import {
  type LiveSessionEntry,
  SessionRegistryFile,
} from '../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';
import { CLI_TS, pollUntil } from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import { NO_AGENT_STATE } from './no-agent-state.ts';
import { emptySidecar, noProfiles } from './no-profiles-policy.ts';

const ROOT = resolve(import.meta.dir, '../../../..');
const LEGACY_HUB = '986cd9ca00a02a09ec5cb2331c589a5a4e0bd7dd';

type Child = Awaited<ReturnType<typeof startChildProcess>>;

interface RelayChatPeer {
  received: ProtocolMessage[];
  send(message: ProtocolMessage): Promise<void>;
  waitFor<K extends ProtocolMessage['type']>(
    type: K,
    predicate?: (message: Extract<ProtocolMessage, { type: K }>) => boolean,
    after?: number,
  ): Promise<Extract<ProtocolMessage, { type: K }>>;
}

function startChildProcess(
  script: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', script, ...args], {
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let output = '';
  const readers = [proc.stdout, proc.stderr].map(async (stream) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output = (output + decoder.decode(chunk)).slice(-12000);
  });
  return {
    proc,
    output: () => output,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
      await Promise.race([proc.exited, Bun.sleep(3000)]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      await proc.exited;
      await Promise.all(readers);
    },
  };
}

/**
 * Run a source-composed control daemon in its own process. The ordinary connection and list
 * handlers own the ack and census, using the real registry, binding store and WebSocket adapter.
 * These controls need no hook server or provider session. The Codex control registers a Codex
 * daemon row without requiring a Codex login or app-server in the test environment. The agy
 * control reports read-only PTY chat (`acceptsTypedChat: false`, `chatMode: 'read_only'`) on its
 * ack and its list row.
 */
type ControlHarness = 'claude' | 'codex' | 'agy';
async function runControlChild(home: string, harness: ControlHarness, sessionId: UUID) {
  const registry = new SessionRegistry();
  const live = new SessionRegistryFile(join(home, 'live-sessions'));
  const store = new SessionStore(join(home, 'sessions.json'));
  const bindings = new SessionBindingStore(store);
  const trust = new IdentityStore(home);
  const pty = new PTYSession({ command: '/bin/cat', cwd: process.cwd() }, {});
  const port = await reserveRange(1, 50, '127.0.0.1');
  const passive = () => {};
  // Derive wire chat metadata through the production helpers (`sessionHasChatWriter`,
  // `sessionChatMode`) for each harness shape; `agy-launch.test.ts` pins `AgyHarness` itself.
  const harnessShape =
    harness === 'agy'
      ? ({ acceptsTypedChat: false } as const)
      : harness === 'codex'
        ? ({ acceptsTypedChat: false, structuredChat: {} as HarnessStructuredChat } as const)
        : ({} as const);
  const acceptsTypedChat =
    harness === 'agy'
      ? (id: UUID) => (id === sessionId ? sessionHasChatWriter(harnessShape) : undefined)
      : undefined;
  const chatMode = (id: UUID) => (id === sessionId ? sessionChatMode(harnessShape) : undefined);
  setPrimarySessionId(sessionId);
  const connections = createConnectionHandlers({
    sessionRegistry: registry,
    currentOwnedSession: () => null,
    harnessId: harness,
    hubMode: false,
    harnesses: () => [],
    trackConnection: passive,
    untrackConnection: passive,
    onConnectionAdded: passive,
    onConnectionRemoved: passive,
    cancelOrphanTimeout: passive,
    send: (id, message) => adapter.sendRaw(id, message),
    remiVersion: 'owned-control',
    acceptsTypedChat,
    chatMode,
  });
  const sessions = createSessionHandlers({
    profiles: noProfiles,
    sidecar: emptySidecar,
    profileOfSession: (id) => store.findByRemiSessionId(id),
    visibleLivePorts: () => [],
    sessionRegistry: registry,
    bindingStore: bindings,
    transcriptDiscovery: new TranscriptDiscovery(),
    harness: { transcriptPath: () => null, gracefulExitInput: null },
    liveSessionsRegistry: live,
    currentPort: () => port,
    untrackConnection: passive,
    onConnectionRemoved: passive,
    send: (id, message) => adapter.sendRaw(id, message),
    acceptsTypedChat,
    chatMode,
  });
  const adapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port,
      authenticator: new Authenticator({ identity: await trust.unlock(), identityStore: trust }),
      capabilityToken: loadOrCreateCapabilityToken(join(home, 'capability.key')),
    },
    { ...connections, ...sessions },
  );
  let finish!: () => void;
  const stopping = new Promise<void>((done) => {
    finish = done;
  });
  process.once('SIGTERM', finish);
  try {
    await pty.start();
    const startedAt = new Date().toISOString();
    const projectPath = process.cwd();
    registry.registerSession(
      sessionId,
      projectPath,
      pty,
      new MessageAPI({ sessionId }),
      false,
      true,
    );
    bindings.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: null,
      harness,
      harnessSessionId: null,
      projectPath,
      port,
      pid: process.pid,
      startedAt,
      exitedAt: null,
      exitCode: null,
    });
    await adapter.start();
    live.register({
      sessionId,
      pid: process.pid,
      wsPort: port,
      hookPort: 0,
      projectPath,
      name: harness,
      startedAt,
      harness,
    });
    console.log('Owned control child ready');
    await stopping;
  } finally {
    live.unregister(sessionId);
    await adapter.stop();
    await pty.close();
  }
}

if (import.meta.main) {
  const [home, harness, sessionId] = process.argv.slice(2);
  if (!home || (harness !== 'claude' && harness !== 'codex' && harness !== 'agy') || !sessionId)
    throw new Error('Owned control child arguments missing');
  await runControlChild(home, harness, sessionId);
}

export async function relayChatAcceptanceFixture(
  publicKeys: readonly string[],
  mixed = false,
  withAgy = false,
) {
  const directory = mkdtempSync(join(tmpdir(), 'remi-s4-'));
  const home = join(directory, 'state');
  const bin = join(directory, 'bin');
  const project = join(directory, 'project');
  const terminalInput = join(directory, 'terminal-input');
  const transcriptPath = join(project, 'owned.jsonl');
  const processes: Child[] = [];
  const sockets: Array<WebSocket | Socket> = [];
  const channels: relayV2.Channel[] = [];
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  async function close() {
    for (const socket of sockets) socket.close();
    await Promise.all(channels.map((channel) => channel.transportClosed()));
    try {
      await Promise.all(processes.map((child) => child.stop()));
    } finally {
      await worker?.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  try {
    for (const path of [home, bin, project]) mkdirSync(path);
    writeFileSync(terminalInput, '');
    writeFileSync(transcriptPath, '');
    // External input only: the real daemon writes the PTY, and its hook bridge settles the result.
    writeFileSync(
      join(bin, 'claude'),
      '#!/bin/sh\nstty -echo erase undef\nexec /usr/bin/tee -a "$REMI_FIXTURE_INPUT" >/dev/null\n',
      { mode: 0o700 },
    );
    const env = {
      ...NO_AGENT_STATE,
      HOME: directory,
      REMI_HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      TMPDIR: tmpdir(),
      REMI_FIXTURE_INPUT: terminalInput,
    };
    const trust = new IdentityStore(home);
    await trust.generate();
    const devices = new RelayDeviceStore(home, trust);
    for (const key of publicKeys) {
      await trust.addAuthorizedKey(key, 'owned relay chat');
      await devices.add(key, 'owned relay chat');
    }
    const identity = await trust.unlock();
    const machineKey = new Uint8Array(Buffer.from(identity.publicKeyRaw, 'base64'));
    const rid = await relayV2.ridOf(machineKey);
    const relayWorker = await startWorker();
    worker = relayWorker;
    const hubPort = await reserveRange(1, 50, '127.0.0.1');
    writeFileSync(
      join(home, 'config.toml'),
      `[daemon]\nbase_port = ${hubPort}\n[network]\nrelay = true\nsignaling_url = "${relayWorker.wsUrl}"\n`,
    );
    const start = (script: string, args: string[]) => {
      const child = startChildProcess(script, args, project, env);
      processes.push(child);
      return child;
    };
    async function ready(child: Child, check: () => boolean, label: string) {
      try {
        await pollUntil(() => check() || child.proc.exitCode !== null, 12000, label);
        if (child.proc.exitCode !== null) throw new Error('Owned process exited');
      } catch (error) {
        throw new Error(`${label}: ${child.output()}`, { cause: error });
      }
    }
    async function startHub(script: string) {
      const hub = start(script, ['serve', '--no-mdns', '--no-telegram']);
      await ready(
        hub,
        () => hub.output().includes('Relay control admitted'),
        'owned CLI hub relay admission',
      );
      return hub;
    }
    let hub = await startHub(CLI_TS);
    const capablePort = await reserveRange(1, 50, '127.0.0.1');
    const capable = start(CLI_TS, [
      '--daemon',
      '--port',
      String(capablePort),
      '--no-relay',
      '--no-mdns',
      '--no-telegram',
    ]);
    const live = new SessionRegistryFile(join(home, 'live-sessions'));
    const store = new SessionStore(join(home, 'sessions.json'));
    const ownEntry = (child: Child) =>
      live.listLive().find((entry) => entry.pid === child.proc.pid);
    await ready(
      capable,
      () => {
        const entry = ownEntry(capable);
        return (
          entry !== undefined && store.findByRemiSessionId(entry.sessionId)?.claudeSessionId != null
        );
      },
      'real Claude registration and binding',
    );
    const entry = ownEntry(capable);
    if (!entry || !entry.hookPort) throw new Error('No owned hook server');
    const binding = store.findByRemiSessionId(entry.sessionId)?.claudeSessionId;
    if (!binding) throw new Error('No owned Claude binding');

    async function control(harness: ControlHarness, id = generateId()) {
      const child = start(import.meta.path, [home, harness, id]);
      await ready(
        child,
        () => child.output().includes('Owned control child ready'),
        `owned ${harness} control`,
      );
      const registered = ownEntry(child);
      if (!registered) throw new Error('No live control child');
      return registered;
    }
    const codex = mixed ? await control('codex') : undefined;
    const hookless = mixed ? await control('claude') : undefined;
    const agy = withAgy ? await control('agy') : undefined;

    async function childHello(child: LiveSessionEntry): Promise<HelloAckMessage> {
      const { url, options } = resolveDaemonWsTarget('127.0.0.1', child.wsPort, {
        home,
        expectedPid: child.pid,
      });
      const socket = new WebSocket(url, options as never);
      sockets.push(socket);
      const result = new Promise<HelloAckMessage>((resolve, reject) => {
        socket.onopen = () =>
          socket.send(
            serialize(
              createHello('owned-child-control', 'S4', {
                resumeSessionId: child.sessionId,
                clientCapabilities: [CHAT_ACCEPTANCE_CAPABILITY],
              }),
            ),
          );
        socket.onerror = () => reject(new Error('Owned child WebSocket failed'));
        socket.onmessage = (event) => {
          const msg = deserialize(String(event.data));
          if (msg?.type === 'hello_ack') resolve(msg);
        };
      });
      try {
        return await Promise.race([
          result,
          Bun.sleep(5000).then(() => {
            throw new Error('Owned child hello deadline');
          }),
        ]);
      } finally {
        socket.close();
      }
    }

    async function connect(device: relayV2.Signer, optIn: boolean): Promise<RelayChatPeer> {
      const socket = await Socket.open(clientUrl(relayWorker, Buffer.from(rid).toString('hex')));
      sockets.push(socket);
      await admit(socket, { signer: device, publicKey: device.publicKey }, 'client', rid);
      await socket.json();
      await socket.json();
      const start = await relayV2.clientStart(
        {
          machinePublicKey: machineKey,
          device,
          mode: 'resume',
          random: relayV2.systemRandom,
        },
        Date.now(),
      );
      socket.sendText(start.hello);
      const auth = await start.onHelloAck(await socket.text(), Date.now());
      socket.sendText(auth.auth);
      const channel = await auth.onReady(await socket.text(), Date.now(), {
        emit: (bytes) => socket.sendBinary(bytes),
        close: (code) => socket.close(code),
      });
      channels.push(channel);
      const received: ProtocolMessage[] = [];
      const send = (message: ProtocolMessage) =>
        channel.send(new TextEncoder().encode(serialize(message)));
      let inbound: Promise<void> = Promise.resolve();
      let failure: unknown;
      socket.tap((bytes) => {
        inbound = inbound
          .then(async () => {
            if (typeof bytes === 'string')
              throw new Error('Unexpected text on owned encrypted peer');
            const opened = await channel.receive(bytes);
            if (!opened) return;
            const message = deserialize(new TextDecoder('utf-8', { fatal: true }).decode(opened));
            if (message) received.push(message);
            if (message?.type === 'ping') await send(createPong(message.id));
          })
          .catch((error) => {
            failure = error;
          });
      });
      async function waitFor<K extends ProtocolMessage['type']>(
        type: K,
        predicate: (message: Extract<ProtocolMessage, { type: K }>) => boolean = () => true,
        after = 0,
      ) {
        let found: Extract<ProtocolMessage, { type: K }> | undefined;
        await pollUntil(
          () => {
            if (failure) throw failure;
            found = received
              .slice(after)
              .find(
                (msg): msg is Extract<ProtocolMessage, { type: K }> =>
                  msg.type === type && predicate(msg as Extract<ProtocolMessage, { type: K }>),
              );
            return found !== undefined;
          },
          7500,
          `owned relay ${type}`,
        );
        if (!found) throw new Error(`Owned relay ${type} missing`);
        return found;
      }
      const hello = createHello(
        'owned-s4-machine',
        'S4',
        optIn
          ? {
              clientCapabilities: [CHAT_ACCEPTANCE_CAPABILITY],
            }
          : {},
      );
      await send(hello);
      await waitFor('hello_ack');
      return { send, received, waitFor };
    }

    return {
      relayURL: relayWorker.wsUrl,
      machinePublicKey: relayV2.b64u(machineKey),
      capable: entry,
      codex,
      hookless,
      agy,
      childHello,
      connect,
      close,
      async replaceCapable() {
        await capable.stop();
        return control('claude', entry.sessionId);
      },
      async awaitInput(text: string) {
        await pollUntil(
          () => {
            // The PTY can split writes; only a complete recorded line proves Enter reached it.
            const lines = readFileSync(terminalInput, 'utf8').split(/\r?\n/).slice(0, -1);
            // Backspace goes first only at rest, or when shell mode is possible (ADR 0053).
            return lines.some((line) => line === text || line === `\x7f${text}`);
          },
          4000,
          'input and Enter in real Claude daemon PTY',
        );
      },
      async submitPrompt(prompt: string) {
        const response = await fetch(`http://127.0.0.1:${entry.hookPort}/hooks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hook_event_name: 'UserPromptSubmit',
            session_id: binding,
            cwd: project,
            transcript_path: transcriptPath,
            prompt,
          }),
          signal: AbortSignal.timeout(4000),
        });
        const body = await response.text();
        if (!response.ok)
          throw new Error(`Owned UserPromptSubmit hook refused: ${response.status} ${body}`);
      },
      async restartLegacy() {
        try {
          execFileSync('/usr/bin/git', ['cat-file', '-e', `${LEGACY_HUB}^{commit}`], {
            cwd: ROOT,
            stdio: 'ignore',
          });
        } catch (error) {
          throw new Error(
            `Legacy relay fixture requires commit ${LEGACY_HUB}. In a shallow clone, run git fetch --unshallow.`,
            { cause: error },
          );
        }
        const checkout = join(directory, 'legacy');
        mkdirSync(checkout);
        const archive = execFileSync(
          '/usr/bin/git',
          [
            'archive',
            LEGACY_HUB,
            'package.json',
            'packages/daemon/src',
            'packages/daemon/package.json',
            'packages/shared/src',
            'packages/shared/package.json',
          ],
          { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 },
        );
        execFileSync('/usr/bin/tar', ['-xf', '-', '-C', checkout], { input: archive });
        symlinkSync(join(ROOT, 'node_modules'), join(checkout, 'node_modules'));
        const liveDaemonModules = join(ROOT, 'packages/daemon/node_modules');
        const legacyDaemonModules = join(checkout, 'packages/daemon/node_modules');
        mkdirSync(join(legacyDaemonModules, '@remi'), { recursive: true });
        symlinkSync('../../../shared', join(legacyDaemonModules, '@remi/shared'));
        if (existsSync(liveDaemonModules)) {
          for (const name of readdirSync(liveDaemonModules)) {
            if (name !== '@remi')
              symlinkSync(join(liveDaemonModules, name), join(legacyDaemonModules, name));
          }
        }
        await hub.stop();
        hub = await startHub(join(checkout, 'packages/daemon/src/cli.ts'));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
