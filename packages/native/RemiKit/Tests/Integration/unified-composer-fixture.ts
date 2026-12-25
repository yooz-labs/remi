/**
 * The daemon's own composer fixture (`packages/daemon/tests/helpers/composer-fixture.ts`) for Swift:
 * the real service, sessions, hub and Worker, with one JSON line for each command.
 *
 * `bun unified-composer-fixture.ts MODE DEVICE_PUBLIC_KEY [native-images] [old-hub] [old-sessions]
 * [held-acks]`
 *
 * `old-hub` and `old-sessions` leave the composer out of what the hub or the sessions say in their
 * `hello_ack`, as v0.9.7 does. Nothing else about them changes, so a composer or image frame that
 * the app sends all the same is counted. With `held-acks` no session says its `hello_ack` before
 * `release-acks`. Nothing is made up here: a held message is the daemon's own, only later.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COMPOSER_CLEAR_CAPABILITY,
  type HelloAckMessage,
  type ProtocolMessage,
  UNIFIED_COMPOSER_CAPABILITY,
  type UUID,
  createAnswerResult,
  generateId,
  now,
  relayV2,
} from '@remi/shared';
import { DAEMON_CAPABILITIES } from '../../../../daemon/src/cli/capabilities.ts';
import { HubRelay } from '../../../../daemon/src/remote/hub-relay.ts';
import { report } from '../../../../daemon/tests/composer/fixture.ts';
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
const withoutClear = (names: readonly string[] | undefined) =>
  (names ?? []).filter((name) => name !== COMPOSER_CLEAR_CAPABILITY);

const fixture = await startComposerFixture({
  mode: mode as ComposerMode,
  devices: [device],
  nativeImages: flags.includes('native-images'),
  ...(flags.includes('old-hub') && {
    hub: { relay: HubRelay, capabilities: withoutComposer(DAEMON_CAPABILITIES) },
  }),
  ...(flags.includes('no-clear-hub') && {
    hub: { relay: HubRelay, capabilities: withoutClear(DAEMON_CAPABILITIES) },
  }),
});
lifecycle.addCleanup(fixture.stop);
if (fixture.ca) writeFileSync(join(fixture.state, 'ca.pem'), fixture.ca);

/** What each session last said to each connection, so that it can say it again with a change. */
const acks = new Map<ComposerHarness, Map<UUID, HelloAckMessage>>();
/** The sessions that speak as v0.9.7 does. */
const older = new Set<ComposerHarness>(flags.includes('old-sessions') ? COMPOSER_HARNESSES : []);
if (flags.includes('old-codex')) older.add('codex');
/** The sessions that omit `composer_clear`. */
const noClear = new Set<ComposerHarness>(
  flags.includes('no-clear-session') ? COMPOSER_HARNESSES : [],
);
/** Messages of one type that a session has ready and does not send yet. */
const held = new Map<string, (() => void)[]>();
const heldKey = (harness: ComposerHarness, type: string) => `${harness} ${type}`;
function release(harness: ComposerHarness, type: string): void {
  const waiting = held.get(heldKey(harness, type)) ?? [];
  held.delete(heldKey(harness, type));
  for (const send of waiting) send();
}

/** Every frame that arrived at a session, and at the relay hub: a message whole, others by type. */
const frames = new Map<ComposerHarness | 'hub', unknown[]>([['hub', []]]);
const WHOLE = new Set([
  'answer',
  'user_input',
  'chat_submit_request',
  'composer_submit_request',
  'composer_clear_request',
]);
/** Pending held-No questions created by `ask-no`, resolved only by a matching `no` answer. */
const pendingNoQuestions = new Map<string, { harness: ComposerHarness; sessionId: UUID }>();

function sendToAllPeers(child: ComposerChild, message: ProtocolMessage): number {
  let sent = 0;
  if (fixture.relay) {
    const peers = Reflect.get(fixture.relay, 'peers') as Map<UUID, unknown>;
    for (const id of peers.keys()) {
      if (fixture.relay.sendRaw(id, message)) sent += 1;
    }
  } else {
    for (const { id } of child.adapter.directConnections()) {
      if (child.adapter.sendRaw(id, message)) sent += 1;
    }
  }
  return sent;
}

function tryResolvePendingNo(
  raw: { type: string; id?: UUID; sessionId?: UUID; questionId?: UUID; answer?: string },
  replyPeerID?: UUID,
): boolean {
  if (raw.type !== 'answer' || !raw.questionId) return false;
  const pending = pendingNoQuestions.get(raw.questionId);
  if (!pending || raw.sessionId !== pending.sessionId) return false;
  if (raw.answer !== 'no') return false;
  pendingNoQuestions.delete(raw.questionId);
  const child = fixture.child(pending.harness);
  const resolved: ProtocolMessage = {
    type: 'question_resolved',
    id: generateId(),
    timestamp: now(),
    sessionId: child.sessionId,
    questionId: raw.questionId,
    reason: 'answered',
    resolvedBy: 'phone',
  };
  if (fixture.relay && replyPeerID) {
    if (raw.id) {
      fixture.relay.sendRaw(
        replyPeerID,
        createAnswerResult(raw.id, child.sessionId, raw.questionId, 'delivered'),
      );
    }
    fixture.relay.sendRaw(replyPeerID, resolved);
  } else {
    sendToAllPeers(child, resolved);
  }
  return true;
}

function record(at: ComposerHarness | 'hub', frame: string | Uint8Array): void {
  const text = typeof frame === 'string' ? frame : new TextDecoder().decode(frame);
  const { type, ...rest } = JSON.parse(text) as { type: string };
  frames.get(at)?.push({ type, ...(WHOLE.has(type) && rest) });
}
if (fixture.relay) {
  const hub = fixture.relay as unknown as {
    route(peer: { cid: UUID }, message: ProtocolMessage): Promise<void>;
    routeStrict(peer: unknown, frame: unknown, original: string): Promise<void>;
  };
  const [route, routeStrict] = [hub.route.bind(hub), hub.routeStrict.bind(hub)];
  hub.route = async (peer, message) => {
    const serialized = JSON.stringify(message);
    record('hub', serialized);
    if (message.type === 'answer') {
      const candidate = message as {
        type: 'answer';
        id?: UUID;
        sessionId?: UUID;
        questionId?: UUID;
        answer?: string;
      };
      const pending = candidate.questionId
        ? pendingNoQuestions.get(candidate.questionId)
        : undefined;
      if (pending && candidate.sessionId === pending.sessionId) {
        record(pending.harness, serialized);
        if (tryResolvePendingNo(candidate, peer.cid)) return;
      }
    }
    return route(peer, message);
  };
  hub.routeStrict = (peer, frame, original) => {
    record('hub', original);
    return routeStrict(peer, frame, original);
  };
}

for (const child of fixture.children) {
  frames.set(child.harness, []);
  const server = Reflect.get(child.adapter, 'server') as {
    handleMessage(ws: unknown, message: string | Buffer): void;
  };
  const handle = server.handleMessage.bind(server);
  server.handleMessage = (ws, message) => {
    record(child.harness, message);
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    const parsed = JSON.parse(text) as {
      type: string;
      id?: UUID;
      sessionId?: UUID;
      questionId?: UUID;
      answer?: string;
    };
    if (tryResolvePendingNo(parsed)) return;
    handle(ws, message);
  };
  if (flags.includes('held-acks')) held.set(heldKey(child.harness, 'hello_ack'), []);
  const said = new Map<UUID, HelloAckMessage>();
  acks.set(child.harness, said);
  const write = child.adapter.sendRaw.bind(child.adapter);
  const send = (id: UUID, message: ProtocolMessage) => {
    const waiting = held.get(heldKey(child.harness, message.type));
    if (!waiting) return write(id, message);
    waiting.push(() => write(id, message));
    return true;
  };
  child.adapter.sendRaw = (id: UUID, message: ProtocolMessage) => {
    if (message.type !== 'hello_ack') return send(id, message);
    let ack = message;
    if (older.has(child.harness)) {
      const { composer: _composer, ...rest } = message;
      ack = {
        ...rest,
        capabilities: withoutClear(withoutComposer(message.capabilities)),
      } as HelloAckMessage;
    } else if (noClear.has(child.harness)) {
      ack = { ...message, capabilities: withoutClear(message.capabilities) };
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
    case 'hold-results':
      held.set(heldKey(child.harness, 'composer_submit_result'), []);
      return;
    case 'release-results':
      return release(child.harness, 'composer_submit_result');
    case 'hold-clear':
      held.set(heldKey(child.harness, 'composer_clear_result'), []);
      return;
    case 'release-clear':
      return release(child.harness, 'composer_clear_result');
    case 'release-acks':
      return release(child.harness, 'hello_ack');
    case 'go-back':
      // Its daemon is v0.9.7 again, from the next connection on.
      older.add(child.harness);
      return;
    case 'draft':
      return child.launched.type('unsent');
    case 'rest':
      await child.launched.print(report('idle'));
      await Bun.sleep(1_050);
      return;
    case 'reattach':
      return repeatAck(child, (ack) => ack);
    case 'ask-no': {
      const questionId = generateId();
      const question: ProtocolMessage = {
        type: 'question',
        id: generateId(),
        timestamp: now(),
        sessionId: child.sessionId,
        question: {
          id: questionId,
          text: 'Allow command?',
          options: [
            { label: 'Yes', value: 'yes', isRecommended: true, isYes: true, isNo: false },
            { label: 'No', value: 'no', isRecommended: false, isYes: false, isNo: true },
          ],
          allowsFreeText: false,
          isAnswered: false,
          held: true,
          answerPath: 'structured',
        },
      };
      pendingNoQuestions.set(questionId, { harness: child.harness, sessionId: child.sessionId });
      const sent = sendToAllPeers(child, question);
      if (sent === 0) {
        pendingNoQuestions.delete(questionId);
        throw new Error('ask-no: no peer accepted the question frame');
      }
      return { questionId, sent };
    }
    case 'push-clear-result': {
      const result: ProtocolMessage = {
        type: 'composer_clear_result',
        id: generateId(),
        timestamp: now(),
        sessionId: child.sessionId,
        requestId: generateId(),
        seq: 1,
        outcome: 'cleared',
      };
      let sent = 0;
      if (fixture.relay) {
        const peers = Reflect.get(fixture.relay, 'peers') as Map<UUID, unknown>;
        for (const id of peers.keys()) {
          if (fixture.relay.sendRaw(id, result)) sent += 1;
        }
      } else {
        for (const { id } of child.adapter.directConnections()) {
          if (child.adapter.sendRaw(id, result)) sent += 1;
        }
      }
      if (sent === 0) throw new Error('push-clear-result: no peer accepted the frame');
      return { sent };
    }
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
    case 'frames':
      return { session: frames.get(child.harness), hub: frames.get('hub') };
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
