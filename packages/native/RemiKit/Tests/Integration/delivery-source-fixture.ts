/** Owned source transport/input handlers and real inert cat PTY. No harness or provider runs. */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createError, createHelloAck, createSessionListResponse, generateId } from '@remi/shared';
import { MessageAPI } from '../../../../daemon/src/api/message-api';
import { Authenticator } from '../../../../daemon/src/auth/authenticator';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { AcpChatIngress } from '../../../../daemon/src/cli/handlers/agy-acp-ingress';
import { createInputHandlers } from '../../../../daemon/src/cli/handlers/input-events';
import { createSessionHandlers } from '../../../../daemon/src/cli/handlers/session-events';
import {
  AGY_SETTINGS_RELATIVE,
  AGY_SIGN_IN_TOKEN_RELATIVE,
  buildAcpEnv,
  buildAcpReceipt,
  fileSha256,
  writeAcpReceipt,
} from '../../../../daemon/src/harness/agy/acp-qualification';
import { AgyAcpHarness } from '../../../../daemon/src/harness/agy/agy';
import type { RegisteredHarnessSession } from '../../../../daemon/src/harness/types';
import { PTYSession } from '../../../../daemon/src/pty/pty-session';
import { WebSocketServer } from '../../../../daemon/src/server/websocket-server';
import { SessionBindingStore } from '../../../../daemon/src/session/session-binding-store';
import {
  SessionRegistry,
  normalizeHeadlessHarnessSession,
} from '../../../../daemon/src/session/session-registry';
import { SessionRegistryFile } from '../../../../daemon/src/session/session-registry-file';
import { SessionStore } from '../../../../daemon/src/session/session-store';
import { TranscriptDiscovery } from '../../../../daemon/src/transcript/transcript-discovery';
import {
  emptySidecar,
  noProfiles,
  noRecord,
} from '../../../../daemon/tests/helpers/no-profiles-policy';
import { FixtureStoppedError, createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const lifecycle = createFixtureLifecycle();

const mode = process.argv[2];
const publicKey = process.argv[3];
const codex = mode === 'codex-terminal' || mode === 'codex-legacy' || mode === 'codex-hello';
if (
  !codex &&
  !['refuse', 'allow', 'partial', 'image', 'image-tls', 'acp-allow'].includes(mode ?? '')
)
  throw new Error('owned mode required');
if (!publicKey) throw new Error('owned arguments required');
// Metadata only on stdout; source logger output stays in the retained stderr log.
console.log = (...args) => console.error(...args);
const directory = mkdtempSync(join(tmpdir(), 'remi-delivery-source-'));
const trust = new IdentityStore(directory);
await trust.generate();
await trust.addAuthorizedKey(publicKey, 'owned-delivery-test');
const identity = await trust.unlock();
const sessionId = generateId();
const acpMode = mode === 'acp-allow';
let acpRuntime: RegisteredHarnessSession | undefined;
const ownedAcpHome = join(realpathSync(directory), 'owned-agy-home');
const imageBinding = generateId();
const certPath = join(directory, 'image-fixture-cert.pem');
let tls: { key: string; cert: string } | undefined;
if (mode === 'image-tls' || mode === 'codex-terminal') {
  const configPath = join(directory, 'image-fixture-openssl.cnf');
  const keyPath = join(directory, 'image-fixture-key.pem');
  writeFileSync(
    configPath,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=owned-remi-image\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\nextendedKeyUsage=serverAuth\n',
    { mode: 0o600 },
  );
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-config',
      configPath,
    ],
    { stdio: 'ignore' },
  );
  chmodSync(keyPath, 0o600);
  tls = { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}
const registry = new SessionRegistry(
  {},
  { onSessionClosed: (session) => sessionLifecycle?.resolveStopOnClose(session) },
);
let prompt = false;
let inputs = 0;
let images = 0;
let outputBytes = 0;
const pty = new PTYSession(
  { command: '/bin/cat', cwd: directory, env: { HOME: directory, PATH: '/usr/bin:/bin' } },
  {
    onData: (data) => {
      outputBytes += Buffer.byteLength(data);
    },
    onStatusChange() {},
    onExit() {},
    onError: (error) => {
      throw error;
    },
  },
  {
    submitDelay: async () => {
      if (mode === 'partial') prompt = true;
      await Bun.sleep(50);
    },
  },
);
const sessionStore = new SessionStore(join(directory, 'sessions.json'));
const binding = new SessionBindingStore(sessionStore);
const acpIngress = acpMode
  ? new AcpChatIngress({
      identityStore: trust,
      sessions: registry,
      bindings: binding,
      harnessFor: (id) => (id === sessionId ? acpRuntime : undefined),
      directConnection: (id) => server.getConnection(id),
      send: (id, message) => server.sendTo(id, message),
      canReceiveAcceptance: () => true,
      log: () => {},
    })
  : undefined;
const handlers = createInputHandlers({
  sessionRegistry: registry,
  bindingStore: binding,
  send: (id, message) => server.sendTo(id, message),
  acpIngress,
  acceptsTypedChat: () => !codex && mode !== 'refuse',
  promptUp: () => (prompt ? 'held' : null),
});
const server = new WebSocketServer(
  {
    port: 0,
    host: '127.0.0.1',
    ...(tls && { tls }),
    connection: {
      authenticator: new Authenticator({ identity, identityStore: trust }),
      skipHelloAck: true,
    },
  },
  {
    onClientConnect(connection) {
      registry.attachConnection(sessionId, connection.id);
      const ack = createHelloAck('owned-delivery-test', sessionId, {
        ...(mode === 'image-tls' && {
          capabilities: ['image_staging', 'image_insertion'],
          harness: 'claude',
        }),
        ...(mode === 'allow' && { harness: 'claude' }),
        ...(acpMode && {
          harness: 'agy',
          attachState: 'attached',
          acceptsTypedChat: true,
          capabilities: ['chat_acceptance'],
        }),
        ...(codex && mode !== 'codex-legacy' && { harness: 'codex' }),
        ...(mode === 'codex-terminal' && {
          capabilities: ['terminal_view'],
          attachState: 'attached',
          acceptsTypedChat: true,
        }),
      });
      if (mode === 'codex-legacy' || mode === 'codex-hello') {
        // Old peers can name the harness without protocol capabilities or the writer flag.
        const { protocolVersion: _version, capabilities: _capabilities, ...legacy } = ack;
        connection.send(legacy as typeof ack);
        return;
      }
      connection.send(
        mode === 'image-tls'
          ? { ...ack, harnessSessionId: imageBinding, claudeSessionId: imageBinding }
          : mode === 'codex-terminal'
            ? { ...ack, harnessSessionId: imageBinding }
            : ack,
      );
    },
    onSessionListRequest(id, request) {
      const rows = registry.listSessions().map((row) => ({
        ...row,
        ...(mode === 'allow' && { harness: 'claude' as const }),
        ...(acpMode && { harness: 'agy' as const, acceptsTypedChat: true }),
        ...(codex && mode !== 'codex-hello' && { harness: 'codex' as const }),
        ...(mode === 'codex-terminal' && {
          acceptsTypedChat: true,
          harnessSessionId: imageBinding,
        }),
      }));
      server.sendTo(id, createSessionListResponse(rows, request));
    },
    async onUserInput(...args) {
      inputs++;
      await handlers.onUserInput(...args);
    },
    onImageUpload() {
      images++;
      if (mode === 'image-tls') throw new Error('owned image service unavailable');
    },
    onImageInsert() {
      images++;
    },
    onKillSessionRequest: (...args) => sessionLifecycle?.onKillSessionRequest(...args),
    onTranscriptLoadRequest(id, session) {
      server.sendTo(
        id,
        createError('SESSION_NOT_FOUND', 'Owned unrelated history refusal', { sessionId: session }),
      );
    },
  },
);
const liveSessionsRegistry = new SessionRegistryFile(join(directory, 'live'));
const sessionLifecycle = createSessionHandlers({
  profiles: noProfiles,
  sidecar: emptySidecar,
  profileOfSession: noRecord,
  visibleLivePorts: () => liveSessionsRegistry.getLivePorts(),
  sessionRegistry: registry,
  bindingStore: binding,
  transcriptDiscovery: new TranscriptDiscovery({
    projectsDir: join(directory, 'owned-empty-projects'),
  }),
  // This inert PTY has no graceful agent exit command. Exercise the source forced-close path.
  harness: { gracefulExitInput: null, transcriptPath: () => null },
  liveSessionsRegistry,
  currentPort: () => server.port,
  untrackConnection() {},
  onConnectionRemoved() {},
  send: (id, message) => server.sendTo(id, message),
});
async function startAcp() {
  const work = join(realpathSync(directory), 'work');
  const everyday = join(realpathSync(directory), 'everyday');
  const binary = join(realpathSync(directory), 'owned-agy');
  const fixture = realpathSync(
    join(import.meta.dir, '../../../../daemon/tests/harness/agy/fixtures/fake-agy-acp.ts'),
  );
  mkdirSync(ownedAcpHome, { mode: 0o700 });
  mkdirSync(join(ownedAcpHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  mkdirSync(join(work, '.git'), { recursive: true });
  mkdirSync(everyday);
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o700,
  });
  writeFileSync(join(ownedAcpHome, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"}\n');
  writeFileSync(join(ownedAcpHome, AGY_SIGN_IN_TOKEN_RELATIVE), 'owned-protocol-fixture', {
    mode: 0o600,
  });
  const acp = {
    acpHome: ownedAcpHome,
    everydayHome: everyday,
    receiptPath: join(directory, 'agy-acp', 'receipt.json'),
    ledgerPath: join(directory, 'agy-acp', 'sessions.json'),
    tmpRoot: join(directory, 'agy-acp', 'tmp'),
    env: () => process.env,
  };
  writeAcpReceipt(
    acp.receiptPath,
    buildAcpReceipt({
      binary: { path: binary, sha256: fileSha256(binary), version: 'fixture' },
      home: ownedAcpHome,
      settingsSha256: fileSha256(join(ownedAcpHome, AGY_SETTINGS_RELATIVE)),
      settings: { toolPermission: 'strict' },
      userConfig: {},
      envKeys: Object.keys(buildAcpEnv(process.env, ownedAcpHome, '/t')).sort(),
      qualifiedAt: new Date().toISOString(),
    }),
  );
  const harness = new AgyAcpHarness({
    sessionRegistry: registry,
    sessionStore,
    bindingStore: binding,
    liveSessionsRegistry: new SessionRegistryFile(join(directory, 'live')),
    currentPort: () => server.port,
    cleanup: async () => {},
    exitProcess: () => {},
    legacyWriters: () => [],
    maxBulletLength: () => 0,
    onQuestionResolved: () => {},
    log: () => {},
    acp,
  });
  const api = new MessageAPI({ sessionId });
  acpRuntime = normalizeHeadlessHarnessSession(
    harness.createSession({
      sessionId,
      workingDirectory: work,
      extraArgs: [],
      passThrough: false,
      reservedRows: 0,
      messageApi: api,
      sendAndRecord: () => {},
      sendMessage: () => {},
    }),
  );
  registry.registerSession(sessionId, work, acpRuntime, api, true);
  await acpRuntime.start();
}

const preReadyBarrierReceipt = process.env['REMI_DELIVERY_PRE_READY_BARRIER_RECEIPT'];
lifecycle.addCleanup(async () => {
  await server.stop();
  await pty.close(2000);
  await registry.shutdown();
});
try {
  if (!(await lifecycle.checkParentAlive())) {
    throw new FixtureStoppedError('stdin closed before pty start');
  }
  if (acpMode) await startAcp();
  else await pty.start();
  if (!(await lifecycle.checkParentAlive())) {
    throw new FixtureStoppedError('stdin closed after pty start');
  }
  if (!acpMode)
    registry.registerSession(sessionId, directory, pty, new MessageAPI({ sessionId }), true);
  await server.start();
  const livePtyPid = pty.childPid;
  if (preReadyBarrierReceipt) {
    process.stdout.write(`${JSON.stringify({ barrier: 'pre-ready', ptyChildPid: livePtyPid })}\n`);
    await new Promise<void>((resolve) => {
      if (lifecycle.isStdinClosed() || lifecycle.isStopping()) {
        resolve();
        return;
      }
      const release = () => {
        lifecycle.signal.removeEventListener('abort', release);
        process.stdin.off('end', release);
        process.stdin.off('close', release);
        resolve();
      };
      lifecycle.signal.addEventListener('abort', release, { once: true });
      process.stdin.once('end', release);
      process.stdin.once('close', release);
    });
  }
  if (!(await lifecycle.checkParentAlive())) {
    if (preReadyBarrierReceipt) {
      writeFileSync(
        preReadyBarrierReceipt,
        JSON.stringify({ guard: 'pre-ready', rejected: true, ptyChildPid: livePtyPid }),
        { mode: 0o600 },
      );
    }
    throw new FixtureStoppedError('stdin closed before ready');
  }
  process.stdout.write(
    `${JSON.stringify({ port: server.port, sessionId, publicKey: identity.publicKeyRaw, ...(tls && { certPath, imageBinding }) })}\n`,
  );
  for await (const line of lifecycle.lines) {
    if (line === 'stats') {
      const prompts = acpMode
        ? readFileSync(join(ownedAcpHome, '.fake-agy', 'frames.jsonl'), 'utf8')
            .split('\n')
            .filter(Boolean)
            .filter((frame) => JSON.parse(frame).method === 'session/prompt').length
        : 0;
      process.stdout.write(`${JSON.stringify({ inputs, outputBytes, images, prompts })}\n`);
    }
    if (line === 'stop') break;
  }
} catch (err) {
  if (!(err instanceof FixtureStoppedError)) throw err;
  process.exitCode = 1;
} finally {
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
process.exit(process.exitCode ?? 0);
// The owned profile and logs are deliberately retained for review; no user state is read.
