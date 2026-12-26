/** Owned WSS source adapter, actual image staging service and an inert cat PTY. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createHelloAck, createSessionListResponse, generateId } from '@remi/shared';
import { WebSocketAdapter } from '../../../../daemon/src/adapters/websocket-adapter';
import { MessageAPI } from '../../../../daemon/src/api/message-api';
import { Authenticator } from '../../../../daemon/src/auth/authenticator';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { createImageInsertionHandlers } from '../../../../daemon/src/cli/handlers/image-insertion-events';
import { createInputHandlers } from '../../../../daemon/src/cli/handlers/input-events';
import { machineIdForKey } from '../../../../daemon/src/cli/machine';
import { PTYSession } from '../../../../daemon/src/pty/pty-session';
import { SessionBindingStore } from '../../../../daemon/src/session/session-binding-store';
import { SessionRegistry } from '../../../../daemon/src/session/session-registry';
import { SessionStore } from '../../../../daemon/src/session/session-store';
import { ImageInsertionCoordinator } from '../../../../daemon/src/tunnel/image-insertion-coordinator';
import { ImageStagingService } from '../../../../daemon/src/tunnel/image-staging-service';

const clientKey = process.argv[2];
if (!clientKey) throw new Error('owned client public key required');
const modeArg = process.argv[3] ?? '';
const hubMode =
  modeArg === 'hub-and-child' || modeArg === 'hub-native-disabled' || modeArg === 'hub-codex';
const harness: 'claude' | 'codex' = modeArg === 'hub-codex' ? 'codex' : 'claude';
console.log = (...args) => console.error(...args);
const home = mkdtempSync(join(realpathSync(tmpdir()), 'remi-image-source-'));
const auth = new IdentityStore(join(home, 'auth'));
await auth.generate();
await auth.addAuthorizedKey(clientKey, 'owned-image-test');
const identity = await auth.unlock();
const sessionId = generateId();
const bindingId = generateId();
const configPath = join(home, 'openssl.cnf');
const keyPath = join(home, 'tls-key.pem');
const certPath = join(home, 'tls-cert.pem');
writeFileSync(
  configPath,
  '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=owned-image-staging\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\nextendedKeyUsage=serverAuth\n',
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
const reservePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string')
        return reject(new Error('owned port unavailable'));
      probe.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
const port = await reservePort();
const rootPort = hubMode ? await reservePort() : null;
const registry = new SessionRegistry();
const bindings = new SessionBindingStore(new SessionStore(join(home, 'sessions.json')));
let output = '';
let ready = false;
const pty = new PTYSession(
  {
    command: '/bin/sh',
    args: ['-c', 'stty raw -echo; printf "READY\\n"; exec /bin/cat'],
    cwd: home,
    size: { cols: 500, rows: 40 },
    atRest: () => true,
  },
  {
    onData(data) {
      output = (output + data).slice(0, 4096);
      if (!ready && output === 'READY\n') {
        ready = true;
        output = '';
      }
    },
  },
);
await pty.start();
const readyBy = Date.now() + 5_000;
while (!ready && Date.now() < readyBy) await Bun.sleep(5);
if (!ready) throw new Error('Image fixture PTY did not become ready');
registry.registerSession(sessionId, home, pty, new MessageAPI({ sessionId }), true);
bindings.preAssign({
  remiSessionId: sessionId,
  claudeSessionId: bindingId,
  projectPath: home,
  port,
  pid: process.pid,
  startedAt: new Date().toISOString(),
  exitedAt: null,
  exitCode: null,
});
let begins = 0;
let chunks = 0;
let completes = 0;
let cancels = 0;
let staged = 0;
let insertions = 0;
let wireInputs = 0;
let inputs = 0;
let emptyInputs = 0;
let promptHeld = false;
let refuseBegin = false;
let shortExpiryMs: number | null = null;
const nativeImagesEnabled = modeArg !== 'native-disabled' && modeArg !== 'hub-native-disabled';
let dropInsertionResult = false;
let droppedInsertionResults = 0;
let activeChildConnectionId: string | null = null;

// Observe actual PTY submits without altering production PTYSession or createInputHandlers behavior.
const originalSubmitInput = pty.submitInput.bind(pty);
pty.submitInput = async (content, guard) => {
  let allowed = false;
  await originalSubmitInput(content, (phase) => {
    const ok = guard ? guard(phase) : true;
    if (ok && phase === 'enter') allowed = true;
    return ok;
  });
  if (allowed) {
    inputs++;
    if (content === '') emptyInputs++;
  }
};
const machineId = await machineIdForKey(Buffer.from(identity.publicKeyRaw, 'base64'));
const machineDescriptor = {
  id: machineId,
  name: 'Owned Image Fixture',
  platform: 'darwin' as const,
  remiVersion: '0.9.4',
  harnesses: ['claude', 'codex'],
  capabilities: ['workspaces'],
};
const tlsConfig = { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
const currentSessionEntry = () => {
  const currentBinding = bindings.getIdentity(sessionId)?.harnessSessionId ?? bindingId;
  return {
    sessionId,
    projectPath: home,
    status: 'active' as const,
    source: 'daemon' as const,
    canAttach: true,
    harness,
    harnessSessionId: currentBinding,
    ...(harness === 'claude' ? { claudeSessionId: currentBinding } : {}),
    lastActivity: new Date().toISOString(),
  };
};
const adapter = new WebSocketAdapter(
  {
    host: '127.0.0.1',
    port,
    authenticator: new Authenticator({ identity, identityStore: auth }),
    tls: tlsConfig,
    nativeImageIngressEnabled: nativeImagesEnabled && harness === 'claude',
  },
  {
    onConnect(id) {
      activeChildConnectionId = id;
      if (!registry.attachConnection(sessionId, id).success)
        throw new Error('owned attachment failed');
      const conn = adapter.getDirectConnection(id);
      const asksNative = conn?.requestsNativeImageIngress === true;
      const canServeImages = harness === 'claude';
      const capabilities = !canServeImages
        ? []
        : asksNative
          ? nativeImagesEnabled
            ? ['image_staging', 'image_insertion', 'native_image_ingress']
            : []
          : ['image_staging', 'image_insertion'];
      const currentBinding = bindings.getIdentity(sessionId)?.harnessSessionId ?? bindingId;
      adapter.sendRaw(
        id,
        createHelloAck('owned-image-test', sessionId, {
          capabilities,
          harness,
          machine: { ...machineDescriptor, capabilities },
          binding: {
            identity: { harness, harnessSessionId: currentBinding },
            transcriptPath: null,
          },
        }),
      );
    },
    onDisconnect(id) {
      if (activeChildConnectionId === id) activeChildConnectionId = null;
      registry.detachConnection(id);
      void service?.invalidateConnection(id);
      coordinator?.invalidateConnection(id);
    },
    onSessionListRequest(id, request) {
      adapter.sendRaw(
        id,
        createSessionListResponse([currentSessionEntry()], request, undefined, machineDescriptor),
      );
    },
    async onUserInput(id, targetSession, content, raw, claudeSessionId, messageId) {
      wireInputs++;
      await inputHandlers.onUserInput(id, targetSession, content, raw, claudeSessionId, messageId);
    },
    async onImageUpload(id, ingress) {
      if (!service) throw new Error('owned staging unavailable');
      const conn = adapter.getDirectConnection(id);
      if (conn?.requestsNativeImageIngress && !nativeImagesEnabled) {
        const correlation =
          ingress.kind === 'request'
            ? {
                requestId: ingress.request.id,
                sessionId: ingress.request.sessionId,
                operation: ingress.request.type,
              }
            : ingress.correlation;
        adapter.sendRaw(id, {
          type: 'image_upload_refused',
          id: generateId(),
          timestamp: new Date().toISOString(),
          requestId: correlation.requestId,
          sessionId: correlation.sessionId,
          operation: correlation.operation,
          code: 'unavailable',
        });
        return;
      }
      if (ingress.kind === 'request') {
        if (ingress.request.type === 'image_upload_begin') begins++;
        if (ingress.request.type === 'image_upload_chunk') chunks++;
        if (ingress.request.type === 'image_upload_complete') completes++;
        if (ingress.request.type === 'image_upload_cancel') cancels++;
        if (refuseBegin && ingress.request.type === 'image_upload_begin') {
          adapter.sendRaw(id, {
            type: 'image_upload_refused',
            id: generateId(),
            timestamp: new Date().toISOString(),
            requestId: ingress.request.id,
            sessionId: ingress.request.sessionId,
            operation: 'image_upload_begin',
            code: 'unavailable',
          });
          return;
        }
        await service.handle(id, ingress.request, (message) => {
          if (message.type === 'image_upload_result' && message.outcome === 'staged') {
            staged++;
            if (shortExpiryMs !== null) {
              const nowMs = Date.now();
              const overrideTimestamp = new Date(nowMs - 16_000).toISOString();
              const overrideExpiry = new Date(nowMs + shortExpiryMs).toISOString();
              shortExpiryMs = null;
              adapter.sendRaw(id, {
                ...message,
                timestamp: overrideTimestamp,
                artifactExpiresAt: overrideExpiry,
              });
              return;
            }
          }
          adapter.sendRaw(id, message);
        });
      } else {
        service.refuseMalformed(id, ingress.correlation, (message) => adapter.sendRaw(id, message));
      }
    },
    async onImageInsert(id, ingress) {
      const conn = adapter.getDirectConnection(id);
      if (conn?.requestsNativeImageIngress && !nativeImagesEnabled) {
        const correlation =
          ingress.kind === 'request'
            ? { requestId: ingress.request.id, sessionId: ingress.request.sessionId }
            : ingress.correlation;
        adapter.sendRaw(id, {
          type: 'image_insert_result',
          id: generateId(),
          timestamp: new Date().toISOString(),
          requestId: correlation.requestId,
          sessionId: correlation.sessionId,
          outcome: 'refused',
          code: 'unavailable',
        });
        return;
      }
      insertions++;
      await insertionHandlers.onImageInsert(id, ingress);
    },
  },
);
const inputHandlers = createInputHandlers({
  sessionRegistry: registry,
  bindingStore: bindings,
  send: (id, message) => adapter.sendRaw(id, message),
  promptUp: (targetSession) => (targetSession === sessionId && promptHeld ? 'held' : null),
  acceptsTypedChat: () => harness === 'claude',
});
const service = await ImageStagingService.open({
  home,
  identityStore: auth,
  sessionRegistry: registry,
  bindingStore: bindings,
  directAdapter: () => adapter,
});
const coordinator = new ImageInsertionCoordinator(service, () => promptHeld);
const insertionHandlers = createImageInsertionHandlers({
  service: () => service,
  coordinator: () => coordinator,
  send: (id, response) => {
    if (dropInsertionResult) {
      dropInsertionResult = false;
      droppedInsertionResults++;
    } else adapter.sendRaw(id, response);
  },
});
const rootAdapter =
  rootPort !== null
    ? new WebSocketAdapter(
        {
          host: '127.0.0.1',
          port: rootPort,
          authenticator: new Authenticator({ identity, identityStore: auth }),
          tls: tlsConfig,
        },
        {
          onConnect(id) {
            rootAdapter?.sendRaw(
              id,
              createHelloAck('owned-image-hub', undefined, {
                capabilities: ['workspaces'],
                machine: machineDescriptor,
              }),
            );
          },
          onSessionListRequest(id, request) {
            rootAdapter?.sendRaw(
              id,
              createSessionListResponse([], request, [port], machineDescriptor),
            );
          },
        },
      )
    : null;
await adapter.start();
if (rootAdapter) await rootAdapter.start();
process.stdout.write(
  `${JSON.stringify({ port, rootPort, sessionId, bindingId, publicKey: identity.publicKeyRaw, certPath })}\n`,
);
for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'rotate-binding') {
    const nextBinding = generateId();
    bindings.update(sessionId, nextBinding);
    if (hubMode && activeChildConnectionId) {
      adapter.sendRaw(
        activeChildConnectionId,
        createSessionListResponse(
          [currentSessionEntry()],
          {
            type: 'session_list_request',
            id: generateId(),
            timestamp: new Date().toISOString(),
          },
          undefined,
          machineDescriptor,
        ),
      );
    }
    process.stdout.write(`${JSON.stringify({ rotated: true, bindingId: nextBinding })}\n`);
  }
  if (line === 'refuse-begin') {
    refuseBegin = true;
    process.stdout.write(`${JSON.stringify({ refuseBegin: true })}\n`);
  }
  if (line === 'hold-prompt') {
    promptHeld = true;
    if (activeChildConnectionId) {
      const currentBinding = bindings.getIdentity(sessionId)?.harnessSessionId ?? bindingId;
      adapter.sendRaw(activeChildConnectionId, {
        type: 'question',
        id: generateId(),
        timestamp: new Date().toISOString(),
        sessionId,
        harness,
        harnessSessionId: currentBinding,
        claudeSessionId: currentBinding,
        question: {
          id: 'held-prompt-q1',
          kind: 'binary',
          text: 'Allow command?',
          options: [
            { label: 'Yes', value: 'y', isRecommended: true, isYes: true, isNo: false },
            { label: 'No', value: 'n', isRecommended: false, isYes: false, isNo: true },
          ],
          allowsFreeText: false,
          isAnswered: false,
        },
      });
    }
    process.stdout.write(`${JSON.stringify({ promptHeld: true })}\n`);
  }
  if (line === 'release-prompt') {
    promptHeld = false;
    if (activeChildConnectionId) {
      adapter.sendRaw(activeChildConnectionId, {
        type: 'question_resolved',
        id: generateId(),
        timestamp: new Date().toISOString(),
        sessionId,
        questionId: 'held-prompt-q1',
        reason: 'answered',
      });
    }
    process.stdout.write(`${JSON.stringify({ promptHeld: false })}\n`);
  }
  if (line === 'drop-insertion-result') {
    dropInsertionResult = true;
    process.stdout.write(`${JSON.stringify({ dropArmed: true })}\n`);
  }
  if (line === 'disconnect-child') {
    const conn = activeChildConnectionId
      ? adapter.getDirectConnection(activeChildConnectionId)
      : undefined;
    conn?.close('fixture forced disconnect');
    process.stdout.write(`${JSON.stringify({ disconnected: Boolean(conn) })}\n`);
  }
  if (line === 'short-expiry') {
    // Long enough to add the image on a loaded Mac, and well inside the test's wait for the expiry.
    shortExpiryMs = 12_000;
    process.stdout.write(`${JSON.stringify({ shortExpiryMs })}\n`);
  }
  if (line === 'stats')
    process.stdout.write(
      `${JSON.stringify({
        begins,
        chunks,
        completes,
        cancels,
        staged,
        insertions,
        wireInputs,
        inputs,
        emptyInputs,
        droppedInsertionResults,
        outputBytes: Buffer.byteLength(output),
        containsNewline: /[\r\n]/u.test(output),
        referenceOnly: /^\x7f? @"[^"\r\n]+" $/u.test(output),
        referenceSubmitted: /^\x7f? @"[^"\r\n]+" \r$/u.test(output),
      })}\n`,
    );
  if (line === 'stop') break;
}
coordinator.close();
const clean = await service.close();
if (rootAdapter) await rootAdapter.stop();
await adapter.stop();
await pty.close();
if (!clean) throw new Error('owned staging cleanup incomplete');
