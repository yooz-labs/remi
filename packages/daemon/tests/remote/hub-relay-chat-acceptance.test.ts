import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHAT_ACCEPTANCE_CAPABILITY,
  createHello,
  createSessionListRequest,
  createSessionUpdate,
  createUserInput,
  generateId,
  relayV2,
} from '@remi/shared';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from '../../src/cli/capabilities.ts';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import { ChildProxy, childHello, relayChatView } from '../../src/remote/child-proxy.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { relayBrowserFixture } from '../helpers/browser-link-service-fixture.ts';
import { relayChatAcceptanceFixture } from '../helpers/relay-chat-acceptance-fixture.ts';

test('a verified child frame of an unregistered type is dropped; a malformed registered frame still closes the child', async () => {
  const lines: string[] = [];
  configureLogger({ writeLog: (line) => lines.push(line) });
  const f = await relayBrowserFixture();
  try {
    const peer = await f.connect();
    await peer.send(createHello('owned', 'T4', { resumeSessionId: f.sessionId }));
    expect((await peer.next()).type).toBe('hello_ack');
    const child = [...(f.registry.getSession(f.sessionId)?.attachedConnections ?? [])][0];
    if (!child) throw new Error('no child connection');
    // Raw text on the child's own socket, so a frame the serializer would refuse can be sent.
    const transport = (
      f.adapter.getDirectConnection(child) as unknown as { ws: { send(d: string): unknown } }
    ).ws;
    const send = (frame: object) => {
      transport.send(JSON.stringify(frame));
      return true;
    };

    // A future message type from a newer child: the channel stays up and the log gets one line
    // per (child, type), however often it repeats.
    expect(
      send({ type: 'a_future_message', id: generateId(), timestamp: new Date().toISOString() }),
    ).toBe(true);
    const future = (type: string) => ({
      type,
      id: generateId(),
      timestamp: new Date().toISOString(),
    });
    for (let n = 0; n < 5; n++) send(future('a_future_message'));
    send(future('another_future_message'));
    const result = createSessionUpdate(f.sessionId, 'idle');
    expect(send(result)).toBe(true);
    expect(await peer.next()).toMatchObject({ type: 'session_update', id: result.id });
    expect(peer.socket.isClosed).toBe(false);
    expect(f.relay.connectionCount).toBe(1);
    const dropped = lines.filter((line) => line.includes('dropped child frames of unknown type'));
    expect(dropped).toHaveLength(2);
    expect(dropped.some((line) => line.includes('a_future_message'))).toBe(true);
    expect(dropped.some((line) => line.includes('another_future_message'))).toBe(true);

    // A registered family frame the strict codec refuses is not dropped: the child is closed.
    send({
      type: 'browser_link_candidate',
      id: generateId(),
      timestamp: new Date().toISOString(),
      sessionId: f.sessionId,
    });
    const closed = await peer.next();
    expect(closed).toMatchObject({ type: 'error', code: 'SESSION_NOT_FOUND' });
  } finally {
    __resetLoggerForTests();
    await f.close();
  }
}, 30000);

test('a sessionless relay census advertises acceptance only for its opted-in capable child (#1893)', async () => {
  const [senderKey, observerKey, legacyKey] = await Promise.all([
    relayV2.generateIdentity(),
    relayV2.generateIdentity(),
    relayV2.generateIdentity(),
  ]);
  const keys = [senderKey, observerKey, legacyKey].map(({ signer }) =>
    Buffer.from(signer.publicKey).toString('base64'),
  );
  const f = await relayChatAcceptanceFixture(keys, true);
  try {
    const { capable, codex, hookless } = f;
    if (!codex || !hookless) throw new Error('Mixed children missing');
    const [capableAck, codexAck, hooklessAck] = await Promise.all([
      f.childHello(capable),
      f.childHello(codex),
      f.childHello(hookless),
    ]);
    expect(capableAck).toMatchObject({ sessionId: capable.sessionId, harness: 'claude' });
    expect(capableAck.capabilities).toContain(CHAT_ACCEPTANCE_CAPABILITY);
    expect(codexAck).toMatchObject({ sessionId: codex.sessionId, harness: 'codex' });
    expect(codexAck.capabilities).not.toContain(CHAT_ACCEPTANCE_CAPABILITY);
    expect(hooklessAck).toMatchObject({ sessionId: hookless.sessionId, harness: 'claude' });
    expect(hooklessAck.capabilities).not.toContain(CHAT_ACCEPTANCE_CAPABILITY);

    const [sender, observer, legacy] = await Promise.all([
      f.connect(senderKey.signer, true),
      f.connect(observerKey.signer, true),
      f.connect(legacyKey.signer, false),
    ]);
    async function census(peer: typeof sender) {
      const request = createSessionListRequest(false);
      await peer.send(request);
      return peer.waitFor('session_list_response', (message) => message.requestId === request.id);
    }
    const [list, , legacyList] = await Promise.all([
      census(sender),
      census(observer),
      census(legacy),
    ]);
    expect(list.sessions.map((row) => row.sessionId).sort()).toEqual(
      [capable.sessionId, codex.sessionId, hookless.sessionId].sort(),
    );
    for (const row of list.sessions) {
      expect(row).toMatchObject({ source: 'daemon', canAttach: true });
      if (row.sessionId === capable.sessionId) expect(row.chatAcceptance).toBe(true);
      else expect(row).not.toHaveProperty('chatAcceptance');
    }
    expect(legacyList.sessions).toHaveLength(3);
    expect(legacyList.sessions.every((row) => !('chatAcceptance' in row))).toBe(true);

    const input = createUserInput(capable.sessionId, 'owned mid-turn chat');
    const legacyInput = createUserInput(capable.sessionId, 'owned legacy chat');
    await sender.send(input);
    await f.awaitInput(input.content);
    await legacy.send(legacyInput);
    await f.awaitInput(legacyInput.content);
    await f.submitPrompt(input.content);
    const result = await sender.waitFor('user_input_result');
    expect(result).toMatchObject({
      sessionId: capable.sessionId,
      messageId: input.id,
      outcome: 'accepted',
    });
    await f.submitPrompt(input.content);
    await f.submitPrompt(legacyInput.content);
    // A correlated census on each pipe is a barrier for earlier child traffic.
    await Promise.all([census(sender), census(observer), census(legacy)]);
    expect(sender.received.filter((msg) => msg.type === 'user_input_result')).toEqual([result]);
    expect(observer.received.filter((msg) => msg.type === 'user_input_result')).toEqual([]);
    expect(legacy.received.filter((msg) => msg.type === 'user_input_result')).toEqual([]);

    const beforeReplacement = sender.received.length;
    const replacement = await f.replaceCapable();
    expect(replacement.sessionId).toBe(capable.sessionId);
    expect(replacement.pid).not.toBe(capable.pid);
    expect(replacement.startedAt).not.toBe(capable.startedAt);
    await sender.waitFor(
      'session_list_response',
      (message) => message.sessions.every((row) => row.chatAcceptance !== true),
      beforeReplacement,
    );
    const replacementAck = await f.childHello(replacement);
    expect(replacementAck.capabilities).not.toContain(CHAT_ACCEPTANCE_CAPABILITY);
    const refreshed = await census(sender);
    expect(refreshed.sessions.find((row) => row.sessionId === capable.sessionId)).toMatchObject({
      harness: 'claude',
      source: 'daemon',
      canAttach: true,
    });
    expect(refreshed.sessions.every((row) => !('chatAcceptance' in row))).toBe(true);

    for (const peer of [sender, observer, legacy]) {
      const hellos = peer.received.filter((msg) => msg.type === 'hello_ack');
      expect(hellos).toHaveLength(1);
      expect(hellos[0]).toMatchObject({
        sessionId: null,
        protocolVersion: 1,
        capabilities: [...DAEMON_CAPABILITIES, ...HUB_CAPABILITIES],
      });
    }
  } finally {
    await f.close();
  }
}, 60000);

test('the hub bounds the client capabilities it forwards to a child (#1818)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'remi-child-proxy-caps-'));
  try {
    const proxy = new ChildProxy(
      new SessionRegistryFile(join(dir, 'live')),
      'device',
      () => {},
      () => {},
      () => true,
    );
    const messy = [...Array.from({ length: 20 }, (_, n) => `cap_${n}`), 7, null, 'x'.repeat(65)];
    const hello = {
      ...createHello('owned', 'T4', { resumeSessionId: 'session-1' }),
      clientCapabilities: messy as never,
    };
    // No live child exists, so the send is refused; what the proxy kept for its children is the point.
    await proxy.send('session-1', hello).catch(() => undefined);
    // Exactly 16 strings, none long, none non-string: the first 16 names, in order.
    expect(proxy.forwardedClientCapabilities).toEqual(
      Array.from({ length: 16 }, (_, n) => `cap_${n}`),
    );
    const built = childHello('device', 'session-1', proxy.forwardedClientCapabilities);
    expect(built.clientCapabilities).toHaveLength(16);
    // A client that asked for nothing leaves the field out, as an older hub's hello does.
    expect('clientCapabilities' in childHello('device', 'session-1', [])).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an agy ACP session offers its composer to a direct client and never over the relay (CP-FINAL seam finding 2)', async () => {
  const deviceKey = await relayV2.generateIdentity();
  const f = await relayChatAcceptanceFixture(
    [Buffer.from(deviceKey.signer.publicKey).toString('base64')],
    false,
    true,
  );
  try {
    const { agy } = f;
    if (!agy) throw new Error('agy control missing');
    // The session's own daemon says it has a chat writer, as an ACP session's daemon does.
    const direct = await f.childHello(agy);
    expect(direct).toMatchObject({
      sessionId: agy.sessionId,
      harness: 'agy',
      acceptsTypedChat: true,
      chatMode: 'acp_prompt',
    });

    const peer = await f.connect(deviceKey.signer, true);
    const request = createSessionListRequest(false);
    await peer.send(request);
    const list = await peer.waitFor(
      'session_list_response',
      (message) => message.requestId === request.id,
    );
    const agyRow = list.sessions.find((row) => row.sessionId === agy.sessionId);
    expect(agyRow).toMatchObject({
      harness: 'agy',
      source: 'daemon',
      acceptsTypedChat: false,
      chatMode: 'acp_prompt',
    });
    // The Claude child's row is not touched.
    expect(list.sessions.find((row) => row.sessionId === f.capable.sessionId)).toMatchObject({
      harness: 'claude',
      chatMode: 'pty_guarded',
    });

    // The child's own ack, forwarded through the relay, says the same.
    const before = peer.received.length;
    await peer.send(createHello('owned-relay-agy', 'S4', { resumeSessionId: agy.sessionId }));
    const relayed = await peer.waitFor(
      'hello_ack',
      (message) => message.sessionId === agy.sessionId,
      before,
    );
    expect(relayed).toMatchObject({
      harness: 'agy',
      acceptsTypedChat: false,
      chatMode: 'acp_prompt',
    });
  } finally {
    await f.close();
  }
}, 60000);

test('relayChatView masks acceptsTypedChat for agy ACP while preserving chatMode acp_prompt', () => {
  const acp: {
    harness: string;
    acceptsTypedChat?: boolean;
    chatMode?: 'pty_guarded' | 'structured' | 'acp_prompt' | 'read_only';
  } = {
    harness: 'agy',
    acceptsTypedChat: true,
    chatMode: 'acp_prompt',
  };
  expect(relayChatView(acp)).toEqual({
    harness: 'agy',
    acceptsTypedChat: false,
    chatMode: 'acp_prompt',
  });
  const legacyAcp: { harness: string; acceptsTypedChat?: boolean } = {
    harness: 'agy',
    acceptsTypedChat: true,
  };
  expect(relayChatView(legacyAcp)).toEqual({
    harness: 'agy',
    acceptsTypedChat: false,
  });
  const pty = { harness: 'agy', acceptsTypedChat: false, chatMode: 'read_only' as const };
  const claude = { harness: 'claude', acceptsTypedChat: true, chatMode: 'pty_guarded' as const };
  const codex = { harness: 'codex', acceptsTypedChat: true, chatMode: 'structured' as const };
  const legacy = { harness: undefined, acceptsTypedChat: true };
  const unknown = { harness: 'agy' };
  for (const row of [pty, claude, codex, legacy, unknown]) expect(relayChatView(row)).toBe(row);
});
