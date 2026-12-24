/**
 * The daemon's own composer fixture (`packages/daemon/tests/helpers/composer-fixture.ts`) for Swift:
 * the real service, sessions, hub and Worker, with one JSON line for each command.
 *
 * `bun unified-composer-fixture.ts MODE DEVICE_PUBLIC_KEY [native-images] [old-hub] [old-sessions]`
 *
 * `old-hub` and `old-sessions` leave the composer out of what the hub or the sessions say in their
 * `hello_ack`, as v0.9.7 does. Nothing else about them changes, so a composer or image frame that
 * the app sends all the same is counted.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type HelloAckMessage,
  type ProtocolMessage,
  UNIFIED_COMPOSER_CAPABILITY,
  type UUID,
  generateId,
  relayV2,
} from '@remi/shared';
import { DAEMON_CAPABILITIES } from '../../../../daemon/src/cli/capabilities.ts';
import { HubRelay } from '../../../../daemon/src/remote/hub-relay.ts';
import {
  COMPOSER_HARNESSES,
  COMPOSER_MODES,
  type ComposerChild,
  type ComposerHarness,
  type ComposerMode,
  startComposerFixture,
} from '../../../../daemon/tests/helpers/composer-fixture.ts';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const [mode, device, ...flags] = process.argv.slice(2);
if (!COMPOSER_MODES.includes(mode as ComposerMode) || !device)
  throw new Error('Usage: unified-composer-fixture.ts MODE DEVICE_PUBLIC_KEY [flags]');
const lifecycle = createFixtureLifecycle();
console.log = (...args) => console.error(...args);
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

const withoutComposer = (names: readonly string[] | undefined) =>
  (names ?? []).filter((name) => name !== UNIFIED_COMPOSER_CAPABILITY);

const fixture = await startComposerFixture({
  mode: mode as ComposerMode,
  devices: [device],
  nativeImages: flags.includes('native-images'),
  ...(flags.includes('old-hub') && {
    hub: { relay: HubRelay, capabilities: withoutComposer(DAEMON_CAPABILITIES) },
  }),
});
lifecycle.addCleanup(fixture.stop);
if (fixture.ca) writeFileSync(join(fixture.state, 'ca.pem'), fixture.ca);

/** What each session last said to each connection, so that it can say it again with a change. */
const acks = new Map<ComposerHarness, Map<UUID, HelloAckMessage>>();
for (const child of fixture.children) {
  const said = new Map<UUID, HelloAckMessage>();
  acks.set(child.harness, said);
  const send = child.adapter.sendRaw.bind(child.adapter);
  child.adapter.sendRaw = (id: UUID, message: ProtocolMessage) => {
    if (message.type !== 'hello_ack') return send(id, message);
    let ack = message;
    if (flags.includes('old-sessions')) {
      const { composer: _composer, ...rest } = message;
      ack = { ...rest, capabilities: withoutComposer(message.capabilities) } as HelloAckMessage;
    }
    said.set(id, ack);
    return send(id, ack);
  };
}

/** The session says it again on every open connection, changed by `change`. */
function repeatAck(child: ComposerChild, change: (ack: HelloAckMessage) => HelloAckMessage): void {
  for (const { id } of child.adapter.directConnections()) {
    const ack = acks.get(child.harness)?.get(id);
    if (ack) child.adapter.sendRaw(id, { ...change(ack), id: generateId() });
  }
}

const count = (child: ComposerChild) => ({
  harness: child.harness,
  ...child.requests,
  outcomes: child.results.map((result) =>
    result.outcome === 'accepted' ? result.delivery : result.code,
  ),
  settled: child.settled.map(({ outcome }) => outcome),
});

async function run(child: ComposerChild, command: string): Promise<unknown> {
  switch (command) {
    case 'idle':
    case 'busy':
    case 'hold':
    case 'release':
    case 'close-child':
      return child.command(command);
    case 'draft':
      return child.launched.type('unsent');
    case 'no-input':
      return repeatAck(child, (ack) => ({
        ...ack,
        composer: { input: false, attachments: false },
      }));
    case 'no-composer':
      return repeatAck(child, ({ composer: _composer, ...ack }) => ack as HelloAckMessage);
    case 'no-capability':
      return repeatAck(child, (ack) => ({
        ...ack,
        capabilities: withoutComposer(ack.capabilities),
      }));
    case 'composer':
      return repeatAck(child, (ack) => ({ ...ack, composer: { input: true, attachments: true } }));
    case 'forget':
      // The session drops the attachment without a word, so the app learns it from the refusal.
      for (const { id } of child.adapter.directConnections())
        child.launched.registry.detachConnection(id);
      return;
    case 'expire': {
      const queue = Reflect.get(child.composer, 'queue') as { entries: { expiresAt: number }[] };
      for (const entry of queue.entries) entry.expiresAt = 0;
      return;
    }
    case 'stats': {
      const bytes = await child.written();
      const turns = child.turns();
      return { ...count(child), bytes, turns, connections: child.adapter.connectionCount };
    }
    default:
      throw new Error(`Unknown command ${command}`);
  }
}

out({
  ready: true,
  publicKey: fixture.identity.publicKeyRaw,
  machinePublicKey: relayV2.b64u(
    new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
  ),
  relayUrl: fixture.worker?.wsUrl ?? null,
  hubPort: fixture.hubPort,
  caPath: fixture.ca ? join(fixture.state, 'ca.pem') : null,
  sessions: Object.fromEntries(
    fixture.children.map(({ harness, sessionId, port }) => [harness, { sessionId, port }]),
  ),
});
for await (const line of lifecycle.lines) {
  const [harness, command] = line.trim().split(' ');
  if (harness === 'stop') break;
  try {
    if (!command || !COMPOSER_HARNESSES.includes(harness as ComposerHarness))
      throw new Error(`Unknown line ${line}`);
    const value = await run(fixture.child(harness as ComposerHarness), command);
    out({ command: line.trim(), ok: true, ...(value !== undefined && { value }) });
  } catch (error) {
    out({ command: line.trim(), ok: false, error: String(error) });
  }
}
lifecycle.markNormalExit();
await lifecycle.cleanup();
process.exit(0);
