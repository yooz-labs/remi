/** ChildProxy native answers against a real child WebSocket server (#1201).
 * No proxy, registry or socket is replaced: the child is a real Bun WebSocket server
 * that fails the way a real child can, and the proxy reads its real registry.
 */
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AnswerResultOutcome,
  type NativeAnswerMessage,
  type ProtocolMessage,
  createAnswer,
  createAnswerResult,
  createCompactRequest,
  createError,
  createHello,
  createHelloAck,
  createIdentity,
  createPing,
  createSessionListResponse,
  createSessionRotated,
  deserialize,
  generateId,
  relayV2,
  serialize,
  unlockIdentity,
} from '@remi/shared';
import { CAPABILITY_HEADER, loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { ChildProxy } from '../../src/remote/child-proxy.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { newAuthorityEpoch } from '../../src/storage/authority-epoch.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

type ChildBehavior =
  | 'close-after-hello'
  | 'ack-then-hold'
  | 'ack-then-answer'
  | 'reject-first-hello'
  | 'context-observation'
  | 'session-actions';

async function fixture(behavior: ChildBehavior, delayMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'remi-child-native-'));
  chmodSync(dir, 0o700);
  const previous = process.env['REMI_HOME'];
  process.env['REMI_HOME'] = dir;
  const token = loadOrCreateCapabilityToken(join(dir, 'capability.key'));
  const sessionId = generateId();
  const received: string[] = [];
  const downstream: ProtocolMessage[] = [];
  let publish: ((message: ProtocolMessage) => void) | undefined;
  let hellos = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      if (req.headers.get(CAPABILITY_HEADER) !== token)
        return new Response('denied', { status: 401 });
      if (srv.upgrade(req)) return;
      return new Response('bad', { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const message = deserialize(String(data));
        if (!message) throw new Error('INVALID_FIXTURE_REQUEST');
        received.push(message.type);
        publish = (frame) => ws.send(serialize(frame));
        if (message.type === 'hello') {
          const id = behavior === 'reject-first-hello' && ++hellos === 1 ? generateId() : sessionId;
          setTimeout(() => {
            if (behavior === 'close-after-hello') ws.close();
            else
              ws.send(
                serialize(
                  createHelloAck('2.0.0', id, {
                    attachState: 'attached',
                    ...(behavior === 'session-actions' && {
                      capabilities: ['session_compaction'],
                      binding: {
                        identity: { harness: 'codex', harnessSessionId: 'fixture-thread' },
                        transcriptPath: null,
                      },
                    }),
                    ...(behavior === 'context-observation' && {
                      binding: {
                        identity: { harness: 'claude', harnessSessionId: 'previous-binding' },
                        transcriptPath: null,
                      },
                      contextUsage: { usedTokens: 10, windowTokens: 100, observedAt: 1000 },
                    }),
                  }),
                ),
              );
          }, delayMs);
        } else if (message.type === 'session_list_request') {
          ws.send(serialize(createSessionListResponse([], message.id)));
        } else if (
          (message.type === 'native_answer' || message.type === 'answer') &&
          behavior === 'ack-then-answer'
        ) {
          ws.send(
            serialize(
              createAnswerResult(message.id, message.sessionId, message.questionId, 'delivered'),
            ),
          );
        }
        if (message.type === 'compact_request' && message.instructions !== 'hold') {
          ws.send(
            serialize(
              createError('REQUEST_REFUSED', 'Fixture refusal', {
                requestId: message.id,
              }),
            ),
          );
        }
      },
    },
  });
  const port = server.port;
  if (port === undefined || (port >= 18765 && port <= 18785))
    throw new Error('MISSING_FIXTURE_PORT');
  const registry = new SessionRegistryFile(join(dir, 'live'));
  const entry = {
    sessionId,
    pid: process.pid,
    wsPort: port,
    hookPort: 1,
    projectPath: dir,
    name: 'owned',
    startedAt: '2026-01-01T00:00:00Z',
  };
  registry.register(entry);
  const lost: string[] = [];
  const device = await unlockIdentity(await createIdentity());
  const authority =
    behavior === 'session-actions'
      ? {
          publicKey: device.publicKeyRaw,
          fingerprint: createHash('sha256')
            .update(Buffer.from(device.publicKeyRaw, 'base64'))
            .digest('hex')
            .slice(0, 16),
          authorizationEpoch: newAuthorityEpoch(),
          enrollmentEpoch: newAuthorityEpoch(),
        }
      : undefined;
  const proxy = new ChildProxy(
    registry,
    'owned-device',
    (message) => downstream.push(message),
    (id, stateOwnerLost) => stateOwnerLost && lost.push(id),
    () => true,
    authority,
    undefined,
    dir,
    undefined,
    authority
      ? async (send) => {
          send();
          return true;
        }
      : undefined,
  );
  cleanups.push(() => {
    proxy.close();
    server.stop(true);
    if (previous === undefined) Reflect.deleteProperty(process.env, 'REMI_HOME');
    else process.env['REMI_HOME'] = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const signer = await relayV2.signerFromKey(
    device.privateKey,
    new Uint8Array(Buffer.from(device.publicKeyRaw, 'base64')),
  );
  const machineIdentity = await unlockIdentity(await createIdentity());
  const machine = await relayV2.signerFromKey(
    machineIdentity.privateKey,
    new Uint8Array(Buffer.from(machineIdentity.publicKeyRaw, 'base64')),
  );
  async function proof(): Promise<NativeAnswerMessage> {
    const now = Math.floor(Date.now() / 1000);
    const unsigned: relayV2.UnsignedNativeAnswer = {
      type: 'native_answer',
      v: 2,
      id: generateId(),
      timestamp: new Date(now * 1000).toISOString(),
      rid: 'ab'.repeat(16),
      machinePublicKey: relayV2.b64u(machine.publicKey),
      devicePublicKey: relayV2.b64u(signer.publicKey),
      sessionId,
      runtimeInstance: relayV2.b64u(relayV2.systemRandom(32)),
      questionId: generateId(),
      collapseId: relayV2.b64u(relayV2.systemRandom(16)),
      revision: 1,
      contentDigest: relayV2.b64u(relayV2.systemRandom(32)),
      nonce: relayV2.b64u(relayV2.systemRandom(32)),
      issuedAt: now,
      expiresAt: now + 30,
      answer: '1',
    };
    return {
      ...unsigned,
      signature: relayV2.b64u(
        await signer.sign(await relayV2.buildNativeAnswerSigningInput(unsigned)),
      ),
    };
  }
  const answers = () => (proxy as unknown as { answers: Map<string, unknown> }).answers;
  return {
    proxy,
    registry,
    entry,
    received,
    proof,
    answers,
    lost,
    downstream,
    publish(message: ProtocolMessage) {
      if (!publish) throw new Error('Child has no socket');
      publish(message);
    },
  };
}

async function settled(
  result: Promise<AnswerResultOutcome>,
  ms: number,
): Promise<AnswerResultOutcome | 'STILL_PENDING'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<'STILL_PENDING'>((resolve) => {
    timer = setTimeout(() => resolve('STILL_PENDING'), ms);
  });
  try {
    return await Promise.race([result, pending]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('a coalesced identical proof settles when the first caller fails before any child result (#1201)', async () => {
  const f = await fixture('close-after-hello', 150);
  const proof = await f.proof();
  const first = f.proxy.nativeAnswer(proof);
  await Bun.sleep(50);
  const second = f.proxy.nativeAnswer(structuredClone(proof));
  // Both ride one child connection that dies before it acknowledges anything.
  expect(await settled(first, 3000)).toBe('uncertain');
  expect(await settled(second, 1000)).toBe('uncertain');
  expect(f.answers().size).toBe(0);
  // The failure retained nothing: an identical proof afterward is a new forward, not a stuck waiter.
  expect(await settled(f.proxy.nativeAnswer(structuredClone(proof)), 3000)).toBe('uncertain');
});

test('a coalesced identical proof settles when the child registration changes under the first caller (#1201)', async () => {
  const f = await fixture('ack-then-hold', 150);
  const proof = await f.proof();
  const first = f.proxy.nativeAnswer(proof);
  await Bun.sleep(50);
  const second = f.proxy.nativeAnswer(structuredClone(proof));
  // The live entry now names another generation, so the proxy refuses to send to the old socket.
  f.registry.register({ ...f.entry, startedAt: '2026-01-01T00:00:01Z' });
  expect(await settled(first, 3000)).toBe('uncertain');
  expect(await settled(second, 1000)).toBe('uncertain');
  expect(f.answers().size).toBe(0);
});

test('coalescing still shares one real child result and one wire frame (#1201)', async () => {
  const f = await fixture('ack-then-answer', 50);
  const proof = await f.proof();
  const first = f.proxy.nativeAnswer(proof);
  const second = f.proxy.nativeAnswer(structuredClone(proof));
  expect(await settled(first, 3000)).toBe('delivered');
  expect(await settled(second, 1000)).toBe('delivered');
  expect(f.received.filter((type) => type === 'native_answer')).toHaveLength(1);
});

test('queued lists and answers reach their own deadlines and never write afterwards', async () => {
  const f = await fixture('ack-then-answer', 0);
  const { sessionId } = f.entry;
  await f.proxy.send(sessionId, createHello('owned-client', '2.0.0'));
  const barrier = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  // Hold the answer at its final authority step. The list queues behind that write.
  Reflect.set(f.proxy, 'waitForAuthorization', async (send: () => void) => {
    entered.resolve();
    await barrier.promise;
    send();
    return true;
  });
  const answer = f.proxy.answer(createAnswer(sessionId, generateId(), 'Yes'));
  await entered.promise;
  const list = f.proxy.list(sessionId, false).then(
    () => 'sent',
    () => 'expired',
  );
  try {
    expect(await Promise.race([list, Bun.sleep(6500).then(() => 'pending')])).toBe('expired');
    expect(await settled(answer, 6000)).toBe('uncertain');
    expect(f.answers().size).toBe(0);
  } finally {
    barrier.resolve();
  }
  await f.proxy.list(sessionId, false);
  expect(f.received).toEqual(['hello', 'session_list_request']);
}, 16_000);

test('a refused child hello is evicted before the next queued list', async () => {
  const f = await fixture('reject-first-hello', 0);
  const first = f.proxy.list(f.entry.sessionId, false);
  const next = f.proxy.list(f.entry.sessionId, false);
  const outcomes = await Promise.allSettled([first, next]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
  expect(f.received).toEqual(['hello', 'hello', 'session_list_request']);
});

test('a numbered message that was not sent ends the channel, and an answer does not', async () => {
  const f = await fixture('ack-then-hold', 0);
  const { sessionId } = f.entry;
  // The child counts what comes this way, so one that is missing would refuse all that follow.
  await f.proxy.sendOriginal(sessionId, serialize(createPing()));
  Reflect.set(f.proxy, 'waitForAuthorization', async () => false);
  expect(await settled(f.proxy.answer(createAnswer(sessionId, generateId(), 'Yes')), 2000)).toBe(
    'uncertain',
  );
  expect(f.lost).toEqual([]);
  const next = f.proxy.sendOriginal(sessionId, serialize(createPing()));
  await expect(next).rejects.toThrow('CHILD_UNAVAILABLE');
  expect(f.lost).toEqual([sessionId]);
});

test.each(['rotation', 'detach'])(
  'cached child hello retires context on %s',
  async (retirement) => {
    const { proxy, entry, downstream, publish } = await fixture('context-observation', 0);
    const hello = () => proxy.send(entry.sessionId, createHello(generateId(), 'test'));
    await hello();
    expect(downstream.at(-1)).toMatchObject({
      type: 'hello_ack',
      contextUsage: { usedTokens: 10 },
    });
    const retired: ProtocolMessage =
      retirement === 'rotation'
        ? createSessionRotated(entry.sessionId, 'next-binding', undefined)
        : {
            type: 'detach_session_ack',
            id: generateId(),
            timestamp: new Date().toISOString(),
            sessionId: entry.sessionId,
            success: true,
          };
    publish(retired);
    for (
      let attempt = 0;
      attempt < 100 && !downstream.some((frame) => frame.id === retired.id);
      attempt++
    )
      await Bun.sleep(10);
    expect(downstream.some((frame) => frame.id === retired.id)).toBe(true);
    await hello();
    expect(downstream.at(-1)?.type).toBe('hello_ack');
    expect(downstream.at(-1)).not.toHaveProperty('contextUsage');
    if (retirement === 'rotation') expect(downstream.at(-1)).not.toHaveProperty('harnessSessionId');
  },
);

test('relay actions settle child errors and evict older settled IDs while preserving in-flight IDs', async () => {
  const { proxy, entry, downstream } = await fixture('session-actions', 0);
  await proxy.send(entry.sessionId, createHello(generateId(), 'test'));
  const held = createCompactRequest(entry.sessionId, 'hold');
  expect(await proxy.sendSessionAction(held)).toBe(true);
  const oldest = createCompactRequest(entry.sessionId);
  const recent = createCompactRequest(entry.sessionId);
  const sendAndSettle = async (request: typeof oldest) => {
    const start = downstream.length;
    expect(await proxy.sendSessionAction(request)).toBe(true);
    for (let n = 0; n < 100 && downstream.length === start; n++) await Bun.sleep(1);
    expect(downstream.at(-1)).toMatchObject({
      type: 'error',
      code: 'REQUEST_REFUSED',
      details: { requestId: request.id },
    });
    expect(downstream.length).toBe(start + 1);
  };
  await sendAndSettle(oldest);
  for (let n = 2; n < 511; n++) await sendAndSettle(createCompactRequest(entry.sessionId));
  await sendAndSettle(recent);
  await sendAndSettle(createCompactRequest(entry.sessionId));
  expect(await proxy.sendSessionAction(held)).toBe(false);
  expect(await proxy.sendSessionAction(recent)).toBe(false);
  await sendAndSettle(oldest);
}, 10000);
