import { afterEach, describe, expect, test } from 'bun:test';
import {
  type ProtocolMessage,
  type Question,
  type UUID,
  createHelloAck,
  createQuestion,
  createQuestionResolved,
  createQuestionSnapshot,
  createReplayBatch,
  generateId,
} from '@remi/shared';
import { createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { useChatRefMirrors, useChatState } from '../../src/hooks/useChatActions';
import { useProfilePanelModel } from '../../src/hooks/useProfilePanelState';
import {
  useProtocolMessageHandler,
  useProtocolRefs,
  useSubagentBoardState,
} from '../../src/hooks/useProtocolMessageHandler';
import { usePushState } from '../../src/hooks/useSecurePushEffects';
import { useSessionState } from '../../src/hooks/useSessionLifecycleActions';
import { clearSessionQuestions, getSessionQuestions } from '../../src/lib/question-collection';
import type { ConnectionId, UIQuestion, UISession } from '../../src/types';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear = () => this.values.clear();
  getItem = (key: string) => this.values.get(key) ?? null;
  key = (index: number) => [...this.values.keys()][index] ?? null;
  removeItem = (key: string) => void this.values.delete(key);
  setItem = (key: string, value: string) => void this.values.set(key, value);
}

function installMinimalDom(): { container: Element; restore: () => void } {
  const before = new Map(
    ['window', 'document', 'localStorage'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    nodeName: '#document',
    visibilityState: 'visible',
    activeElement: null,
  });
  const localStorage = new MemoryStorage();
  const window = Object.assign(new EventTarget(), {
    document,
    localStorage,
    location: { protocol: 'http:', hostname: 'localhost' },
    event: undefined,
    HTMLIFrameElement: class {},
  });
  Object.assign(document, { defaultView: window });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document,
    textContent: '',
    firstChild: null,
    lastChild: null,
  });
  for (const [name, value] of Object.entries({ window, document, localStorage })) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return {
    container: container as unknown as Element,
    restore: () => {
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

interface HarnessState {
  handleMessage: (connId: ConnectionId, message: ProtocolMessage, inReplay?: boolean) => void;
  session: ReturnType<typeof useSessionState>;
  getQuestions: () => Map<string, UIQuestion>;
  getSessions: () => UISession[];
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function mountProtocolHandler() {
  const { container, restore } = installMinimalDom();
  let state: HarnessState | null = null;
  let mounted = false;

  function Harness() {
    const session = useSessionState();
    const chat = useChatState();
    const profile = useProfilePanelModel();
    const push = usePushState();
    const protocol = useProtocolRefs();
    const board = useSubagentBoardState(session.setSessions, protocol.requestSessionListRef);
    const handleMessage = useProtocolMessageHandler({
      session,
      protocol,
      profile,
      push,
      chat,
      board,
    });
    useChatRefMirrors({ session, chat });
    session.sessionsRef.current = session.sessions;
    state = {
      handleMessage,
      session,
      getQuestions: () => session.questions,
      getSessions: () => session.sessions,
    };
    useEffect(() => {
      mounted = true;
      return () => {
        mounted = false;
      };
    }, []);
    return null;
  }

  const root = createRoot(container);
  root.render(createElement(Harness));

  const until = async (predicate: () => boolean, label: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await Bun.sleep(5);
    }
  };
  await until(() => mounted && state !== null, 'protocol handler mount');

  cleanups.push(async () => {
    root.unmount();
    await Bun.sleep(10);
    restore();
  });

  const current = (): HarnessState => {
    if (!state) throw new Error('Harness not mounted');
    return state;
  };

  return {
    until,
    current,
    dispatch(connId: ConnectionId, message: ProtocolMessage, inReplay = false) {
      current().handleMessage(connId, message, inReplay);
    },
    async flush() {
      await Bun.sleep(20);
    },
  };
}

function makeQuestion(id: UUID, text: string, opts: Partial<Question> = {}): Question {
  return {
    id,
    text,
    options: [
      { label: 'Yes', value: '1', isRecommended: true, isYes: true, isNo: false },
      { label: 'No', value: '2', isRecommended: false, isYes: false, isNo: true },
    ],
    allowsFreeText: false,
    isAnswered: false,
    held: true,
    ...opts,
  };
}

describe('useProtocolMessageHandler question persistence and same-tick reconciliation', () => {
  test('accepts a resent live question with the same id after clear or reconnect', async () => {
    const h = await mountProtocolHandler();
    const connId = 'direct:ws://127.0.0.1:18799/ws' as ConnectionId;
    const sessionId = generateId();
    const qid = generateId();
    const wireQuestion = makeQuestion(qid, 'Allow Bash: git status');

    h.dispatch(connId, createHelloAck('1.0.0', sessionId));
    await h.until(
      () => h.current().getSessions().some((s) => s.id === sessionId),
      'session registered',
    );

    // First delivery adds the question and sets questionPending.
    h.dispatch(connId, createQuestion(wireQuestion, sessionId));
    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), sessionId).length === 1,
      'initial question present',
    );
    expect(
      h.current().getSessions().find((s) => s.id === sessionId)?.questionPending,
    ).toBe(true);

    // Duplicate delivery while still actively present is deduplicated.
    const mapBeforeDup = h.current().getQuestions();
    h.dispatch(connId, createQuestion(wireQuestion, sessionId));
    await h.flush();
    expect(h.current().getQuestions()).toBe(mapBeforeDup);

    // Simulate disconnect/state clear removing the question card.
    const cleared = clearSessionQuestions(h.current().session.questionsRef.current, sessionId);
    h.current().session.questionsRef.current = cleared;
    h.current().session.setQuestions(cleared);
    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), sessionId).length === 0,
      'question cleared before reconnect',
    );

    // Reconnect: replay_batch replays the old question (ignored), then live resend + snapshot arrive.
    const replayMsg = createQuestion(wireQuestion, sessionId);
    h.dispatch(connId, createReplayBatch(sessionId, [replayMsg], true));
    h.dispatch(connId, createQuestion(wireQuestion, sessionId));
    h.dispatch(connId, createQuestionSnapshot(sessionId, [qid]));

    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), sessionId).some((q) => q.id === qid),
      'resent live question restored after reconnect',
    );
    expect(
      h.current().getSessions().find((s) => s.id === sessionId)?.questionPending,
    ).toBe(true);
  });

  test('same-tick question followed immediately by question_snapshot never clobbers the new question', async () => {
    const h = await mountProtocolHandler();
    const connId = 'direct:ws://127.0.0.1:18799/ws' as ConnectionId;
    const sessionId = generateId();
    const staleId = generateId();
    const liveId = generateId();

    h.dispatch(connId, createHelloAck('1.0.0', sessionId));
    await h.until(
      () => h.current().getSessions().some((s) => s.id === sessionId),
      'session registered',
    );

    // Start with a stale card already present for this session.
    h.dispatch(connId, createQuestion(makeQuestion(staleId, 'Stale prompt'), sessionId));
    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), sessionId).some((q) => q.id === staleId),
      'stale question present',
    );

    // In the EXACT SAME synchronous tick (as resendPendingQuestions delivers on reconnect),
    // send the live question (different agent/slot or replacement) and immediately follow with
    // question_snapshot listing only liveId. Without commitQuestionsIfChanged updating
    // questionsRef.current synchronously in case 'question', question_snapshot reads the stale
    // ref containing only staleId, prunes it to an empty map, and overwrites liveId.
    const liveQuestion = makeQuestion(liveId, 'Fresh live prompt', { agentId: 'subagent-1' });
    h.dispatch(connId, createQuestion(liveQuestion, sessionId));
    h.dispatch(connId, createQuestionSnapshot(sessionId, [liveId]));

    await h.flush();
    const finalQuestions = getSessionQuestions(h.current().getQuestions(), sessionId);
    expect(finalQuestions.map((q) => q.id)).toEqual([liveId]);
    expect(
      h.current().getSessions().find((s) => s.id === sessionId)?.questionPending,
    ).toBe(true);
  });

  test('same-tick question followed by question_resolved sees the card in questionsRef', async () => {
    const h = await mountProtocolHandler();
    const connId = 'direct:ws://127.0.0.1:18799/ws' as ConnectionId;
    const sessionId = generateId();
    const qid = generateId();

    h.dispatch(connId, createHelloAck('1.0.0', sessionId));
    await h.until(
      () => h.current().getSessions().some((s) => s.id === sessionId),
      'session registered',
    );

    h.dispatch(connId, createQuestion(makeQuestion(qid, 'Quickly resolved prompt'), sessionId));
    h.dispatch(connId, createQuestionResolved(sessionId, qid, 'answered'));

    await h.flush();
    const cards = getSessionQuestions(h.current().getQuestions(), sessionId);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.id).toBe(qid);
    expect(cards[0]?.resolvedReason).toBe('answered');
    expect(
      h.current().getSessions().find((s) => s.id === sessionId)?.questionPending,
    ).toBe(false);
    // Let the 1500ms resolved-trace linger timer settle before unmounting the DOM stub.
    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), sessionId).length === 0,
      'resolved trace card faded after linger window',
    );
  });

  test('same-tick hello_ack old-active eviction followed by live question does not resurrect evicted card', async () => {
    const h = await mountProtocolHandler();
    const connId = 'direct:ws://127.0.0.1:18799/ws' as ConnectionId;
    const oldSessionId = generateId();
    const newSessionId = generateId();
    const oldQid = generateId();
    const newQid = generateId();

    h.dispatch(connId, createHelloAck('1.0.0', oldSessionId));
    await h.until(
      () => h.current().getSessions().some((s) => s.id === oldSessionId),
      'old session registered',
    );
    h.current().session.activeSessionIdRef.current = oldSessionId;
    h.current().session.setActiveSessionId(oldSessionId);
    h.dispatch(connId, createQuestion(makeQuestion(oldQid, 'Old session prompt'), oldSessionId));
    await h.until(
      () => getSessionQuestions(h.current().getQuestions(), oldSessionId).some((q) => q.id === oldQid),
      'old session question present',
    );

    // Same-tick reconnect to a different session id on the same direct connection:
    // hello_ack evicts oldSessionId's questions synchronously before live question for newSessionId runs.
    h.dispatch(connId, createHelloAck('1.0.0', newSessionId));
    h.dispatch(connId, createQuestion(makeQuestion(newQid, 'New session prompt'), newSessionId));

    await h.flush();
    expect(getSessionQuestions(h.current().getQuestions(), oldSessionId)).toEqual([]);
    expect(getSessionQuestions(h.current().getQuestions(), newSessionId).map((q) => q.id)).toEqual([
      newQid,
    ]);
  });
});
