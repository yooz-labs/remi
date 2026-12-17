/** Real production WebSocketServer/Connection refusal and silence paths; no Codex admission fixture. */
import { expect, test } from 'bun:test';
import { type ChatSubmitRequest, createHello, decodeStructuredChatFrame, generateId, serialize } from '@remi/shared';
import { WebSocketServer } from '../../../daemon/src/server/websocket-server';
import { findTestPort, pollUntil } from '../../../daemon/tests/integration/hub-test-utils';
import { deduplicateMessage, replaceTranscriptMessage } from '../../src/lib/message-dedup';
import { mergeResyncSurvivors, selectResyncSurvivors } from '../../src/lib/message-resync';
import { formatReplyMessage } from '../../src/lib/reply-format';
import {
  type CodexComposerConnection,
  type CodexComposerSession,
  StructuredChatController,
  chatSubmissionLabel,
  localChatSubmitRefusalReason,
  projectCodexComposerReadiness,
} from '../../src/lib/structured-chat';
import { WebSocketClient } from '../../src/lib/websocket-client';
import type { ConnectionId, UIMessage } from '../../src/types';

async function fixture(silent = false, multiple = false) {
  const port = await findTestPort();
  const server = new WebSocketServer(
    { host: '127.0.0.1', port },
    silent ? { onStructuredChat: () => {} } : {},
  );
  const sessionId = generateId();
  let threadId = generateId();
  const other = { sessionId: generateId(), threadId: generateId() };
  const sent: ChatSubmitRequest[] = [];
  const client = new WebSocketClient(
    { url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false, heartbeatInterval: 0 },
    {
      onStatusChange: (status) => {
        if (status === 'authenticating') client.send(createHello(generateId(), 'test'));
        else if (status !== 'connected') controller?.disconnect();
      },
      onMessage: (message) => {
        if (message.type === 'hello_ack') client.setConnected();
      },
      onStructuredChatResult: (result) => controller?.receive(result),
    },
  );
  const controller = new StructuredChatController(
    {
      context: (target) => {
        const generation = client.imageUploadGeneration;
        if (multiple && target === other.sessionId)
          return generation ? { generation, ...other } : null;
        if (target !== sessionId) return null;
        return generation ? { generation, sessionId, threadId } : null;
      },
      send: (request) => {
        sent.push(request);
        return client.sendStructuredChat(request);
      },
    },
    60,
  );
  await server.start();
  client.connect();
  await pollUntil(() => client.isConnected, 3000, 'real WebSocket handshake');
  return {
    client,
    server,
    controller,
    sessionId,
    thread: () => threadId,
    sent,
    other,
    rotate: () => {
      threadId = generateId();
      controller?.disconnect();
    },
    close: async () => {
      controller?.dispose();
      client.disconnect();
      await server.stop();
    },
  };
}

test('actual unavailable host refuses, preserves sequence on binding change, and malformed text emits no frame', async () => {
  const f = await fixture();
  try {
    for (const text of ['', '  ', 'a\0b', '\ud800', 'a'.repeat(16385)])
      expect(await f.controller.submit(f.sessionId, f.thread(), text)).toEqual({
        outcome: 'refused',
        code: 'malformed',
      });
    expect(f.sent).toEqual([]);
    expect(await f.controller.submit(f.sessionId, f.thread(), 'Continue.')).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    f.rotate();
    expect(await f.controller.submit(f.sessionId, f.thread(), '\uFEFFContinue.')).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(f.sent.map((request) => request.seq)).toEqual([1, 2]);
    expect(f.sent[1]?.content).toBe('\uFEFFContinue.');
    f.client.disconnect();
    expect(await f.controller.submit(f.sessionId, f.thread(), 'No connection.')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(f.sent).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('actual transport keeps separate child sequences and only invalidates the affected pending session', async () => {
  const f = await fixture(false, true);
  try {
    expect(await f.controller.submit(f.sessionId, f.thread(), 'First child.')).toMatchObject({
      outcome: 'refused',
    });
    expect(
      await f.controller.submit(f.other.sessionId, f.other.threadId, 'Second child.'),
    ).toMatchObject({ outcome: 'refused' });
    expect(await f.controller.submit(f.sessionId, f.thread(), 'First child again.')).toMatchObject({
      outcome: 'refused',
    });
    expect(f.sent.map((value) => [value.sessionId, value.seq])).toEqual([
      [f.sessionId, 1],
      [f.other.sessionId, 1],
      [f.sessionId, 2],
    ]);
  } finally {
    await f.close();
  }
  const silent = await fixture(true, true);
  try {
    let finished = false;
    const pending = silent.controller
      .submit(silent.sessionId, silent.thread(), 'Pending first child.')
      .then((value) => {
        finished = true;
        return value;
      });
    silent.controller.invalidateSession(silent.other.sessionId);
    await Bun.sleep(10);
    expect(finished).toBe(false);
    silent.controller.invalidateSession(silent.sessionId);
    expect(await pending).toMatchObject({ outcome: 'uncertain' });
    expect(silent.sent).toHaveLength(1);
  } finally {
    await silent.close();
  }
});

test('silence becomes uncertainty with no replay, new socket restarts sequence, and detach preserves uncertainty', async () => {
  const f = await fixture(true);
  try {
    const pending = f.controller.submit(f.sessionId, f.thread(), 'A single explicit intent.');
    expect(await f.controller.submit(f.sessionId, f.thread(), 'Concurrent.')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    expect(await pending).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
    expect(await f.controller.submit(f.sessionId, f.thread(), 'No blind follow-up.')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    await Bun.sleep(100);
    expect(f.sent).toHaveLength(1);
    f.client.reconnectWithUrl(`ws://127.0.0.1:${f.server.port}/ws`);
    await pollUntil(() => f.client.isConnected, 3000, 'new concrete socket');
    const next = f.controller.submit(f.sessionId, f.thread(), 'Fresh explicit intent.');
    f.rotate();
    expect(await next).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
    expect(f.sent.map((request) => request.seq)).toEqual([1, 1]);
    expect(f.sent[0]?.id).not.toBe(f.sent[1]?.id);
  } finally {
    await f.close();
  }
});

test('a similar transcript cannot silently erase uncertain structured input', () => {
  const uncertain: UIMessage = {
    id: generateId(),
    sessionId: generateId(),
    sender: 'user',
    content: 'Continue.',
    timestamp: new Date().toISOString(),
    state: 'failed',
    isEditing: false,
    chatSubmission: {
      outcome: 'uncertain',
      label: chatSubmissionLabel({ outcome: 'uncertain', code: 'delivery_unknown' }),
    },
  };
  const { chatSubmission: _submission, ...confirmed } = uncertain;
  const reloaded = { ...confirmed, id: generateId(), state: 'delivered' as const };
  const survivors = selectResyncSurvivors([uncertain], uncertain.sessionId);
  expect(survivors).toEqual([uncertain]);
  expect(mergeResyncSurvivors([reloaded], survivors)).toContain(uncertain);
  expect(
    deduplicateMessage([{ ...uncertain, source: 'optimistic' }], {
      ...reloaded,
      source: 'transcript',
      entryUuid: reloaded.id,
    }),
  ).toMatchObject({ action: 'replace' });
  expect(
    deduplicateMessage(
      [
        {
          ...uncertain,
          source: 'optimistic',
          chatSubmission: { outcome: 'refused', label: 'Not sent' },
        },
      ],
      { ...reloaded, source: 'transcript', entryUuid: reloaded.id },
    ),
  ).toEqual({ action: 'add' });
  expect(
    deduplicateMessage([{ ...uncertain, source: 'optimistic' }], {
      ...reloaded,
      source: 'transcript',
      entryUuid: uncertain.id,
    }),
  ).toMatchObject({ action: 'replace' });
  expect(replaceTranscriptMessage(uncertain, reloaded).chatSubmission).toEqual(
    uncertain.chatSubmission,
  );
  expect(replaceTranscriptMessage(uncertain, reloaded).state).toBe('failed');
  expect(
    chatSubmissionLabel({ outcome: 'accepted', method: 'turn/start', turnId: generateId() }),
  ).toBe('Accepted by Codex');
  expect(chatSubmissionLabel({ outcome: 'refused', code: 'prompt_up' })).toContain(
    'Answer the pending prompt',
  );
});

test('beginSubmit validates formatted wire text and revalidates before consuming sequence or sending', async () => {
  const gen1 = {};
  const gen2 = {};
  let currentGen: object | null = gen1;
  const sessionId = generateId();
  let threadId = generateId();
  const sent: ChatSubmitRequest[] = [];
  let dropOnRevalidate = false;
  let transportReturnsFalse = false;
  let transportThrows = false;
  let contextCalls = 0;

  const controller = new StructuredChatController(
    {
      context: (sid, tid) => {
        contextCalls++;
        if (dropOnRevalidate && contextCalls % 2 === 0) return null;
        return currentGen ? { generation: currentGen, sessionId: sid, threadId: tid } : null;
      },
      send: (request) => {
        if (transportThrows) throw new Error('socket write failed');
        if (transportReturnsFalse) return false;
        sent.push(request);
        return true;
      },
    },
    50,
  );

  // Oversized text after reply formatting is refused synchronously with zero frames and no seq gap.
  const quotedReply = { messageId: generateId(), content: 'q'.repeat(1800) };
  const formattedOversized = formatReplyMessage(quotedReply, 'x'.repeat(15000));
  const oversizedReason = localChatSubmitRefusalReason(formattedOversized, true);
  expect(oversizedReason).toContain('16 KiB');
  expect(oversizedReason).toContain('reply');
  const malformedHandoff = controller.beginSubmit(sessionId, threadId, formattedOversized);
  expect(malformedHandoff.started).toBe(false);
  if (!malformedHandoff.started) {
    expect(malformedHandoff.outcome).toEqual({ outcome: 'refused', code: 'malformed' });
    expect(malformedHandoff.reason).toContain('16 KiB');
  }
  expect(sent).toHaveLength(0);

  // Pre-invocation context drop on revalidation refuses without consuming seq 1.
  dropOnRevalidate = true;
  const droppedPreInvoke = controller.beginSubmit(sessionId, threadId, 'Should not consume seq 1');
  expect(droppedPreInvoke.started).toBe(false);
  expect(sent).toHaveLength(0);
  dropOnRevalidate = false;
  contextCalls = 0;

  // Ready submit consumes seq 1 (still available!) and sends one valid structured frame.
  const first = controller.beginSubmit(sessionId, threadId, 'First real Codex turn');
  expect(first.started).toBe(true);
  if (!first.started) throw new Error('expected started handoff');
  expect(first.seq).toBe(1);
  expect(sent).toHaveLength(1);
  expect(decodeStructuredChatFrame(serialize(sent[0]!))).toEqual(sent[0]!);
  expect(controller.pendingTarget).toEqual({ sessionId, threadId });

  // While in-flight, a concurrent beginSubmit refuses pre-invocation with zero extra frames and no seq gap.
  const whilePending = controller.beginSubmit(sessionId, threadId, 'Concurrent draft');
  expect(whilePending.started).toBe(false);
  if (!whilePending.started) {
    expect(whilePending.outcome).toEqual({ outcome: 'refused', code: 'busy' });
  }
  expect(sent).toHaveLength(1);

  controller.receive({
    type: 'chat_submit_result',
    id: generateId(),
    timestamp: new Date().toISOString(),
    sessionId,
    requestId: first.requestId,
    seq: 1,
    outcome: 'accepted',
    method: 'turn/start',
    turnId: generateId(),
  });
  expect(await first.result).toMatchObject({ outcome: 'accepted', method: 'turn/start' });
  expect(controller.pendingTarget).toBeNull();

  // Post-invocation transport false return stays uncertain, blocks generation, and sends no frame.
  transportReturnsFalse = true;
  const lost = controller.beginSubmit(sessionId, threadId, 'Uncertain turn');
  expect(lost.started).toBe(true);
  if (!lost.started) throw new Error('expected started handoff');
  expect(lost.seq).toBe(2);
  expect(await lost.result).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
  expect(controller.needsReconnect).toBe(true);
  expect(sent).toHaveLength(1);
  transportReturnsFalse = false;

  // Blocked generation refuses pre-invocation with zero frames.
  const blocked = controller.beginSubmit(sessionId, threadId, 'Blocked draft');
  expect(blocked.started).toBe(false);
  expect(sent).toHaveLength(1);

  // Reconnect to a fresh socket generation clears needsReconnect even before a new thread binds.
  currentGen = null;
  controller.syncGeneration(gen2);
  currentGen = gen2;
  controller.syncGeneration(gen2);
  expect(controller.needsReconnect).toBe(false);
  expect(sent).toHaveLength(1);

  // Next explicit submit uses the fresh generation at seq 1 and sends one new frame.
  threadId = generateId();
  const afterReconnect = controller.beginSubmit(sessionId, threadId, 'Fresh generation turn');
  expect(afterReconnect.started).toBe(true);
  if (!afterReconnect.started) throw new Error('expected started handoff');
  expect(afterReconnect.seq).toBe(1);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.id).not.toBe(sent[0]?.id);
  expect(sent[1]?.binding.harnessSessionId).toBe(threadId);

  // Post-invocation throw also marks uncertain.
  transportThrows = true;
  controller.receive({
    type: 'chat_submit_result',
    id: generateId(),
    timestamp: new Date().toISOString(),
    sessionId,
    requestId: afterReconnect.requestId,
    seq: 1,
    outcome: 'accepted',
    method: 'turn/start',
    turnId: generateId(),
  });
  await afterReconnect.result;
  const thrown = controller.beginSubmit(sessionId, threadId, 'Throws during send');
  expect(thrown.started).toBe(true);
  if (!thrown.started) throw new Error('expected started handoff');
  expect(await thrown.result).toEqual({ outcome: 'uncertain', code: 'delivery_unknown' });
  expect(controller.needsReconnect).toBe(true);
  controller.dispose();
});

test('projectCodexComposerReadiness covers connecting, late binding, in-flight, unsupported, wrong child/thread and uncertain generation', () => {
  const connId = 'host:18765' as ConnectionId;
  const sid = generateId();
  const otherSid = generateId();
  const threadId = generateId();
  const wrongThread = generateId();

  const makeSession = (overrides: Partial<CodexComposerSession> = {}): CodexComposerSession => ({
    id: sid,
    connectionId: connId,
    harness: 'codex',
    harnessSessionId: threadId,
    acceptsTypedChat: true,
    attachState: 'attached',
    connectionStatus: 'connected',
    source: 'daemon',
    ...overrides,
  });

  const makeDirectConn = (
    overrides: Partial<CodexComposerConnection> = {},
  ): CodexComposerConnection => ({
    connectionId: connId,
    status: 'connected',
    mode: 'direct',
    sessionId: sid,
    attachState: 'attached',
    capabilities: ['structured_chat'],
    protocolVersion: 1,
    signedDirect: true,
    harness: 'codex',
    harnessSessionId: threadId,
    structuredChatNeedsReconnect: false,
    structuredChatPending: null,
    ...overrides,
  });

  // Undecided / connecting states.
  expect(
    projectCodexComposerReadiness(makeSession(), makeDirectConn({ status: 'connecting' })).status,
  ).toBe('connecting');
  expect(
    projectCodexComposerReadiness(
      makeSession({ harnessSessionId: null }),
      makeDirectConn({ capabilities: undefined, sessionId: null, harnessSessionId: null }),
    ).status,
  ).toBe('connecting');

  // Negotiated route waiting on first identity -> late binding arrives -> ready.
  const waiting = projectCodexComposerReadiness(
    makeSession({ harnessSessionId: null }),
    makeDirectConn({ harnessSessionId: null }),
  );
  expect(waiting.status).toBe('waiting_for_thread');
  if (waiting.status === 'waiting_for_thread') {
    expect(waiting.stalledMessage).toContain('host terminal');
    expect(waiting.stalledMessage).not.toContain('Open Terminal');
  }
  const waitingWithTerminal = projectCodexComposerReadiness(
    makeSession({ harnessSessionId: null }),
    makeDirectConn({ harnessSessionId: null }),
    { terminalAvailable: true },
  );
  expect(waitingWithTerminal.status).toBe('waiting_for_thread');
  if (waitingWithTerminal.status === 'waiting_for_thread') {
    expect(waitingWithTerminal.stalledMessage).toContain('Open Terminal');
  }
  expect(projectCodexComposerReadiness(makeSession(), makeDirectConn())).toEqual({
    status: 'ready',
    threadId,
  });

  // In-flight submitting state.
  expect(
    projectCodexComposerReadiness(
      makeSession(),
      makeDirectConn({ structuredChatPending: { sessionId: sid, threadId } }),
    ),
  ).toMatchObject({ status: 'submitting', forCurrentSession: true });

  // Unsupported / missing capability / explicit refusal.
  expect(
    projectCodexComposerReadiness(makeSession(), makeDirectConn({ capabilities: ['workspaces'] })),
  ).toMatchObject({ status: 'unavailable', reason: 'unsupported' });
  expect(
    projectCodexComposerReadiness(makeSession(), makeDirectConn({ signedDirect: false })),
  ).toMatchObject({ status: 'unavailable', reason: 'unsupported' });
  expect(
    projectCodexComposerReadiness(
      makeSession({ acceptsTypedChat: false }),
      makeDirectConn({ structuredChatNeedsReconnect: true }),
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'read_only' });

  // Wrong child or wrong thread/binding even when connection is pending or needs reconnect.
  expect(
    projectCodexComposerReadiness(
      makeSession({ id: otherSid }),
      makeDirectConn({
        sessionId: sid,
        structuredChatPending: { sessionId: sid, threadId },
        structuredChatNeedsReconnect: true,
      }),
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'wrong_child' });
  expect(
    projectCodexComposerReadiness(
      makeSession({ harnessSessionId: wrongThread }),
      makeDirectConn({ structuredChatNeedsReconnect: true }),
    ),
  ).toMatchObject({ status: 'unavailable', reason: 'binding_mismatch' });

  // Needs reconnect only on valid attached Codex route.
  expect(
    projectCodexComposerReadiness(
      makeSession(),
      makeDirectConn({ structuredChatNeedsReconnect: true }),
    ),
  ).toMatchObject({ status: 'needs_reconnect' });

  // Relay route: resuming child = connecting, missing child = wrong_child, pending on sibling = submitting, late bind = ready.
  const relayConn = (
    overrides: Partial<CodexComposerConnection> = {},
  ): CodexComposerConnection => ({
    connectionId: connId,
    status: 'connected',
    mode: 'relay',
    sessionId: null,
    attachState: null,
    capabilities: ['workspaces'],
    protocolVersion: 1,
    structuredChatNeedsReconnect: false,
    structuredChatPending: null,
    structuredChatRelayResumingSessionId: null,
    structuredChatRelayChildren: [
      {
        sessionId: sid,
        harness: 'codex',
        threadId,
        attachState: 'attached',
        capabilitySupported: true,
      },
    ],
    ...overrides,
  });

  expect(
    projectCodexComposerReadiness(
      makeSession({ id: otherSid, harnessSessionId: null }),
      relayConn({ structuredChatRelayResumingSessionId: otherSid }),
    ).status,
  ).toBe('connecting');
  expect(
    projectCodexComposerReadiness(makeSession({ id: otherSid }), relayConn()),
  ).toMatchObject({ status: 'unavailable', reason: 'wrong_child' });
  expect(
    projectCodexComposerReadiness(
      makeSession({ harnessSessionId: null }),
      relayConn({
        structuredChatRelayChildren: [
          {
            sessionId: sid,
            harness: 'codex',
            threadId: null,
            attachState: 'attached',
            capabilitySupported: true,
          },
        ],
      }),
    ),
  ).toMatchObject({
    status: 'waiting_for_thread',
    stalledMessage: expect.stringContaining('host machine'),
  });
  expect(projectCodexComposerReadiness(makeSession(), relayConn())).toEqual({
    status: 'ready',
    threadId,
  });
});
