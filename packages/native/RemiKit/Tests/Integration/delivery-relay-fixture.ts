/** Real Worker/DO, HubRelay and native peer; observes metadata without replacing route logic. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DiscoverableSession,
  type ProtocolMessage,
  type UUID,
  createHelloAck,
  createSessionListResponse,
  generateId,
  now,
  relayV2,
} from '@remi/shared';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { HubRelay } from '../../../../daemon/src/remote/hub-relay';
import { RelayDeviceStore } from '../../../../daemon/src/remote/relay-device-store';
import { SessionRegistryFile } from '../../../../daemon/src/session/session-registry-file';
import { noProfilesRelayPolicy } from '../../../../daemon/tests/helpers/no-profiles-policy';
import { startWorker } from '../../../../signaling/tests/e2e/harness';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const lifecycle = createFixtureLifecycle();
const publicKey = process.argv[2];
if (!publicKey) throw new Error('owned public identity required');
const codexCensus = process.argv[3] === 'codex';
console.log = (...args) => console.error(...args);
const directory = mkdtempSync(join(tmpdir(), 'remi-delivery-relay-'));
lifecycle.addCleanup(() => rmSync(directory, { recursive: true, force: true }));
const trust = new IdentityStore(directory);
await trust.generate();
await trust.addAuthorizedKey(publicKey, 'owned-native-delivery');
await new RelayDeviceStore(directory, trust).add(publicKey, 'owned-native-delivery');
const identity = await trust.unlock();
// These rows exercise native decoding over the real encrypted census without running a provider.
const fixtureSession = (
  harness: 'codex' | 'agy',
  acceptsTypedChat?: boolean,
  chatMode?: 'read_only',
): DiscoverableSession => ({
  sessionId: generateId(),
  projectPath: directory,
  status: 'idle',
  lastActivity: now(),
  messageCount: 0,
  source: 'daemon',
  canAttach: true,
  canResume: false,
  harness,
  acceptsTypedChat,
  ...(chatMode !== undefined && { chatMode }),
});
const sessions = codexCensus
  ? [
      fixtureSession('codex', true),
      fixtureSession('codex'),
      fixtureSession('codex', false),
      fixtureSession('agy', false, 'read_only'),
    ]
  : [];
const worker = await startWorker();
lifecycle.addCleanup(() => Promise.race([worker.stop(), Bun.sleep(10000)]));
let admissions = 0;
const olderSession = generateId();
const inputs: string[] = [];
const relay = new HubRelay(
  {
    relayUrl: worker.wsUrl,
    identity,
    trust,
    dir: directory,
    registry: new SessionRegistryFile(join(directory, 'live')),
    remotePolicy: noProfilesRelayPolicy(directory),
    log: (message) => {
      if (message === 'Relay control admitted') admissions++;
    },
  },
  {
    onConnect: (id) => {
      relay.sendRaw(id, createHelloAck('owned-delivery-relay', null));
    },
    onSessionListRequest: (id, request) => {
      relay.sendRaw(id, createSessionListResponse(sessions, request));
    },
  },
);
lifecycle.addCleanup(() => relay.stop());
// Observe entry to the actual production route, then delegate unchanged. This is an ingress
// trace of real authenticated frames, not a replacement handler or an expected outcome stub.
const observable = relay as unknown as {
  route(peer: unknown, message: ProtocolMessage): Promise<void>;
};
const route = observable.route.bind(relay);
observable.route = async (peer, message) => {
  if (message.type === 'user_input') inputs.push(message.id);
  if (message.type === 'hello' && message.resumeSessionId === olderSession) {
    // The greeting of a session of an older version: it names no way to the composer.
    const { cid } = peer as { cid: UUID };
    relay.sendRaw(
      cid,
      createHelloAck('owned-older-session', olderSession, {
        harness: 'claude',
        attachState: 'attached',
        capabilities: [],
      }),
    );
    return;
  }
  await route(peer, message);
};
async function admitted(after: number) {
  await lifecycle.until(() => admissions > after, 'owned relay admission deadline', 10000);
}
const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
try {
  await relay.start();
  await admitted(0);
  out({
    kind: 'ready',
    olderSession,
    relayURL: worker.wsUrl,
    machinePublicKey: relayV2.b64u(new Uint8Array(Buffer.from(identity.publicKeyRaw, 'base64'))),
  });
  for await (const line of lifecycle.lines) {
    if (line === 'restart') {
      const previous = admissions;
      await relay.stop();
      await relay.start();
      await admitted(previous);
      out({ kind: 'restarted' });
    } else if (line === 'stats') out({ kind: 'stats', inputs });
    else if (line === 'stop') break;
  }
} finally {
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
