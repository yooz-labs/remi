/**
 * One usage warning, sealed by the daemon's own dispatcher for the recipient of the shared push vectors
 * (#1790). The only request goes to a loopback server of this process.
 */
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store.ts';
import { NotificationDispatcher } from '../../../../daemon/src/notifications/notification-dispatcher.ts';
import { SecurePushContexts } from '../../../../daemon/src/notifications/secure-push-contexts.ts';
import { SecurePushService } from '../../../../daemon/src/notifications/secure-push-service.ts';
import { SecurePushStore } from '../../../../daemon/src/notifications/secure-push-store.ts';
import { SecurePushTransport } from '../../../../daemon/src/notifications/secure-push-transport.ts';
import {
  buildUsageWarningText,
  usageWarningCollapseId,
} from '../../../../daemon/src/notifications/usage-warning.ts';
import { RelayDeviceStore } from '../../../../daemon/src/remote/relay-device-store.ts';
import { SessionRegistry } from '../../../../daemon/src/session/session-registry.ts';
import { generateId, relayV2 } from '../../../../shared/src/index.ts';

const root = realpathSync(process.cwd());
if (!basename(root).startsWith('remi-swift-usage-warning-'))
  throw new Error('owned launch directory required');
const directory = join(root, 'secure');
mkdirSync(directory, { mode: 0o700 });

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../shared/tests/fixtures/relay-v2/push-vectors.json', import.meta.url),
    'utf8',
  ),
);
const recipient = vectors.cases[0].content;
const deviceKey = Buffer.from(relayV2.fromB64u(recipient.devicePublicKey)).toString('base64');
const { signer } = await relayV2.generateIdentity();
const machinePublicKey = relayV2.b64u(signer.publicKey);
const rid = Buffer.from(await relayV2.ridOf(signer.publicKey)).toString('hex');
let submitted: relayV2.PushSubmit | undefined;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    submitted = relayV2.decodePushSubmit(await request.text());
    const { requestDigest } = await relayV2.verifyPushSubmit(
      submitted,
      { rid, audience: server.url.origin },
      Math.floor(Date.now() / 1000),
    );
    return new Response(
      relayV2.encodePushSubmitResult({ v: 2, requestDigest, outcome: 'accepted' }),
    );
  },
});
const registry = new SessionRegistry({ orphanTimeoutMs: 4000 });
try {
  const trust = new IdentityStore(directory);
  await trust.addAuthorizedKey(deviceKey, 'owned recipient');
  await new RelayDeviceStore(directory, trust).add(deviceKey, 'owned recipient');
  const store = new SecurePushStore(directory, trust);
  const authority = store.captureAuthority(deviceKey);
  if (!authority) throw new Error('missing owned enrollment');
  await store.register(authority, {
    token: 'ab'.repeat(32),
    environment: 'sandbox',
    keyVersion: recipient.keyVersion,
    pushPublicKey: recipient.pushPublicKey,
    pushPrefs: { usageWarning: true },
  });
  const contexts = new SecurePushContexts({
    questionFor: () => null,
    validityFor: () => ({ kind: 'closed' }),
  });
  const service = new SecurePushService({
    store,
    contexts,
    transport: SecurePushTransport.forOwnedLoopbackTest({
      store,
      signer,
      audience: server.url.origin,
      ownedOrigin: server.url.origin,
    }),
    machinePublicKey,
    rid,
    log: () => {},
  });
  const id = generateId();
  const dispatcher = new NotificationDispatcher(
    {
      sessionRegistry: registry,
      deviceTokens: new Map(),
      pushConfig: () => ({
        signalingUrl: server.url.origin,
        legacyEnabled: false,
        pushSecret: 'owned-placeholder',
        authorityDirectory: directory,
      }),
      getPrimarySessionId: () => id,
      securePush: service.forRuntime(contexts.begin(id)),
    },
    id,
  );
  const label = 'Work \u202e label';
  const window = {
    id: 'codex:secondary',
    source: 'codex' as const,
    observedAt: Date.now(),
    lengthMinutes: 10_080,
    usedPercent: 91.4,
    resetsAt: 1_767_243_600,
  };
  const outcome = await dispatcher.pushUsageWarning({
    label,
    window,
    collapseId: usageWarningCollapseId(new Uint8Array(32), 'work', window.id),
    revision: 1,
  });
  if (outcome !== 'pushed' || !submitted) throw new Error(`usage warning not sealed: ${outcome}`);
  const { collapseId, sealed } = submitted;
  process.stdout.write(
    `${JSON.stringify({
      machinePublicKey,
      rid,
      carrier: { v: 2, rid, collapseId, sealed },
      text: buildUsageWarningText(label, window),
    })}\n`,
  );
} finally {
  server.stop(true);
  await registry.shutdown();
}
