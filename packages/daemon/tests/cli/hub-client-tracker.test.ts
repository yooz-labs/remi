/**
 * Unit tests for the hub client census (#650): peer classification and the
 * emit-on-change semantics behind the `hub_status` broadcast. Deps are plain
 * closures capturing real message arrays — dependency injection, no mocks.
 */

import { describe, expect, test } from 'bun:test';
import type {
  HubAutostartState,
  HubKeepAwakeStatus,
  HubPendingQuestion,
  HubStatusMessage,
  ProtocolMessage,
  UUID,
} from '@remi/shared';
import type { AdapterMetadata } from '../../src/adapters/index.ts';
import {
  HubClientTracker,
  KEEP_AWAKE_FALLBACK_MS,
  classifyClient,
  summarizeLevel1,
} from '../../src/cli/hub-client-tracker.ts';
import type { HubQuestionCensus } from '../../src/cli/hub-question-census.ts';

function wsMeta(peerAddress: string | null, mode?: 'query' | 'attach'): AdapterMetadata {
  return {
    adapterType: 'websocket',
    platformData: { kind: 'websocket', peerAddress, ...(mode !== undefined && { mode }) },
  };
}

describe('classifyClient (#650)', () => {
  test('loopback websocket peers are local', () => {
    expect(classifyClient(wsMeta('127.0.0.1'))).toBe('local');
    expect(classifyClient(wsMeta('127.0.0.53'))).toBe('local');
    expect(classifyClient(wsMeta('::1'))).toBe('local');
    expect(classifyClient(wsMeta('::ffff:127.0.0.1'))).toBe('local');
  });

  test('non-loopback and unknown websocket peers are remote (fail-visible)', () => {
    expect(classifyClient(wsMeta('192.168.1.5'))).toBe('remote');
    expect(classifyClient(wsMeta('fe80::1%en0'))).toBe('remote');
    expect(classifyClient(wsMeta(null))).toBe('remote');
  });

  test('query-mode clients are excluded even on loopback', () => {
    expect(classifyClient(wsMeta('127.0.0.1', 'query'))).toBe('excluded');
  });

  test('relay clients are remote by definition; telegram never counts', () => {
    expect(
      classifyClient({ adapterType: 'relay', platformData: { kind: 'relay', code: 'abc' } }),
    ).toBe('remote');
    expect(
      classifyClient({
        adapterType: 'telegram',
        platformData: { kind: 'telegram', chatId: 1, topicId: 1 },
      }),
    ).toBe('excluded');
    expect(classifyClient({ adapterType: 'websocket' })).toBe('excluded');
  });
});

function makeQuestion(overrides: Partial<HubPendingQuestion> = {}): HubPendingQuestion {
  return {
    id: 'q-1',
    sessionId: 's-1',
    sessionName: 'host:project/main',
    label: 'Permission: Bash',
    createdAt: '2026-07-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('HubClientTracker (#650, #786/#787, #788)', () => {
  function makeTracker(
    initialSessions = 0,
    initialQuestions: HubPendingQuestion[] = [],
    initialAutostart: HubAutostartState = 'none',
  ) {
    const sent: Array<{ connectionId: UUID; message: ProtocolMessage }> = [];
    const broadcasts: ProtocolMessage[] = [];
    let census: HubQuestionCensus = { sessions: initialSessions, questions: initialQuestions };
    let autostart = initialAutostart;
    const tracker = new HubClientTracker({
      send: (connectionId, message) => sent.push({ connectionId, message }),
      broadcast: (message) => broadcasts.push(message),
      getCensus: () => census,
      getAutostartState: () => autostart,
      hubVersion: '9.9.9-test',
    });
    const setSessions = (n: number): void => {
      census = { ...census, sessions: n };
    };
    const setQuestions = (questions: HubPendingQuestion[]): void => {
      census = { ...census, questions };
    };
    const setAutostart = (s: HubAutostartState): void => {
      autostart = s;
    };
    return { tracker, sent, broadcasts, setSessions, setQuestions, setAutostart };
  }

  const asStatus = (m: ProtocolMessage): HubStatusMessage => m as HubStatusMessage;

  test('a counting connect delivers exactly once, via the broadcast', () => {
    const { tracker, sent, broadcasts } = makeTracker();
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));

    // Single delivery (#744 review): the broadcast already reaches the
    // connecting client on every transport, so no direct send happens.
    expect(sent).toHaveLength(0);
    expect(broadcasts).toHaveLength(1);
    const frame = asStatus(broadcasts[0]!);
    expect(frame.type).toBe('hub_status');
    expect(frame.localClients).toBe(1);
    expect(frame.remoteClients).toBe(0);
    expect(frame.hubVersion).toBe('9.9.9-test');
  });

  test('a non-counting connect delivers exactly once, via the direct send', () => {
    const { tracker, sent, broadcasts } = makeTracker();
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    tracker.onConnect('q1' as UUID, wsMeta('127.0.0.1', 'query'));
    expect(sent).toHaveLength(1); // the query client's own frame only
    expect(sent[0]?.connectionId).toBe('q1');
    expect(asStatus(sent[0]!.message).localClients).toBe(1);
    expect(broadcasts).toHaveLength(0); // counts unchanged -> no broadcast
  });

  test('cold start: a first excluded connect does not force a broadcast', () => {
    // lastEmitted is seeded with the real census at construction; a null
    // sentinel here used to make the very first connect always broadcast.
    const { tracker, sent, broadcasts } = makeTracker();
    tracker.onConnect('q1' as UUID, wsMeta('127.0.0.1', 'query'));
    expect(broadcasts).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.connectionId).toBe('q1');
  });

  test('disconnect broadcasts the decrement; unknown ids are no-ops', () => {
    const { tracker, broadcasts } = makeTracker();
    tracker.onConnect('c1' as UUID, wsMeta('10.0.0.7'));
    broadcasts.length = 0;

    tracker.onDisconnect('never-seen' as UUID);
    expect(broadcasts).toHaveLength(0);

    tracker.onDisconnect('c1' as UUID);
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).remoteClients).toBe(0);
  });

  test('simultaneous clients aggregate across classes', () => {
    const { tracker, broadcasts } = makeTracker();
    tracker.onConnect('l1' as UUID, wsMeta('127.0.0.1'));
    tracker.onConnect('l2' as UUID, wsMeta('::1'));
    tracker.onConnect('r1' as UUID, wsMeta('192.168.1.20'));
    tracker.onConnect('q1' as UUID, wsMeta('127.0.0.1', 'query'));

    expect(tracker.counts()).toEqual({
      localClients: 2,
      remoteClients: 1,
      sessions: 0,
      pendingQuestions: 0,
      questions: [],
    });
    const last = asStatus(broadcasts.at(-1) as ProtocolMessage);
    expect(last.localClients).toBe(2);
    expect(last.remoteClients).toBe(1);

    tracker.onDisconnect('l1' as UUID);
    expect(tracker.counts()).toEqual({
      localClients: 1,
      remoteClients: 1,
      sessions: 0,
      pendingQuestions: 0,
      questions: [],
    });
  });

  test('refresh broadcasts only when the session census changed', () => {
    const { tracker, broadcasts, setSessions } = makeTracker(1);
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    tracker.refresh();
    expect(broadcasts).toHaveLength(0); // nothing changed

    setSessions(2);
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).sessions).toBe(2);
  });

  test('cold start seeds the pending-question census too (no spurious first broadcast)', () => {
    const q = makeQuestion();
    const { tracker, broadcasts, sent } = makeTracker(1, [q]);
    tracker.onConnect('q1' as UUID, wsMeta('127.0.0.1', 'query'));
    expect(broadcasts).toHaveLength(0);
    const frame = asStatus(sent[0]!.message);
    expect(frame.pendingQuestions).toBe(1);
    expect(frame.questions).toEqual([q]);
  });

  test('refresh broadcasts a NEW question even when counts are unchanged', () => {
    const { tracker, broadcasts, setQuestions } = makeTracker(1, []);
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    setQuestions([makeQuestion({ id: 'q-new' })]);
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    const frame = asStatus(broadcasts[0]!);
    expect(frame.pendingQuestions).toBe(1);
    expect(frame.questions).toEqual([makeQuestion({ id: 'q-new' })]);
  });

  test('refresh broadcasts when a question is answered (count drops to 0)', () => {
    const q = makeQuestion();
    const { tracker, broadcasts, setQuestions } = makeTracker(1, [q]);
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    setQuestions([]);
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).pendingQuestions).toBe(0);
  });

  test('refresh broadcasts when the SET changes but the SIZE does not', () => {
    // One answered, a different one arrives in the same beat: pure count
    // comparison would miss this (both censuses have length 1).
    const { tracker, broadcasts, setQuestions } = makeTracker(1, [makeQuestion({ id: 'q-old' })]);
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    setQuestions([makeQuestion({ id: 'q-different' })]);
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).questions?.[0]?.id).toBe('q-different');
  });

  test('refresh does NOT broadcast when the question set is unchanged, just reordered', () => {
    const a = makeQuestion({ id: 'q-a' });
    const b = makeQuestion({ id: 'q-b' });
    const { tracker, broadcasts, setQuestions } = makeTracker(1, [a, b]);
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    setQuestions([b, a]); // same ids, different order
    tracker.refresh();
    expect(broadcasts).toHaveLength(0);
  });

  test('status frames carry the current autostart state (#788)', () => {
    const { tracker, sent } = makeTracker(0, [], 'installed');
    tracker.onConnect('q1' as UUID, wsMeta('127.0.0.1', 'query'));
    expect(asStatus(sent[0]!.message).autostart).toBe('installed');
  });

  test('refresh broadcasts when autostart install/uninstall is detected (#788)', () => {
    const { tracker, broadcasts, setAutostart } = makeTracker(0, [], 'none');
    tracker.onConnect('c1' as UUID, wsMeta('127.0.0.1'));
    broadcasts.length = 0;

    tracker.refresh();
    expect(broadcasts).toHaveLength(0); // nothing changed

    // `remi --install` ran while the hub was up; next census build picks it
    // up without a restart.
    setAutostart('installed');
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).autostart).toBe('installed');

    broadcasts.length = 0;
    setAutostart('none');
    tracker.refresh();
    expect(broadcasts).toHaveLength(1);
    expect(asStatus(broadcasts[0]!).autostart).toBe('none');
  });
});

describe('summarizeLevel1 (#1805 MH4)', () => {
  test('only a fresh holding observation is a hold, and the count is sent only when known', () => {
    expect(summarizeLevel1(['holding', 'idle', 'off'], 'darwin', true)).toEqual({
      level1: 'holding',
      level1Sessions: 1,
    });
    expect(summarizeLevel1(['holding', 'holding'], 'darwin', true)).toEqual({
      level1: 'holding',
      level1Sessions: 2,
    });
    expect(summarizeLevel1(['holding', 'unknown'], 'darwin', true)).toEqual({ level1: 'holding' });
    expect(summarizeLevel1(['unknown', 'idle'], 'darwin', true)).toEqual({ level1: 'unknown' });
    expect(summarizeLevel1(['idle', 'off'], 'darwin', false)).toEqual({
      level1: 'idle',
      level1Sessions: 0,
    });
    expect(summarizeLevel1(['off', 'off'], 'darwin', true)).toEqual({
      level1: 'off',
      level1Sessions: 0,
    });
  });

  test('with no sessions the file says what a new session would do, and never claims a hold', () => {
    expect(summarizeLevel1([], 'darwin', true)).toEqual({ level1: 'idle', level1Sessions: 0 });
    expect(summarizeLevel1([], 'darwin', false)).toEqual({ level1: 'off', level1Sessions: 0 });
    expect(summarizeLevel1([], 'darwin', null)).toEqual({ level1: 'unknown' });
  });

  test('off macOS level 1 is unsupported whatever the sessions say', () => {
    expect(summarizeLevel1(['holding'], 'linux', true)).toEqual({ level1: 'unsupported' });
  });
});

describe('HubClientTracker keepAwake (#1805 MH4)', () => {
  function makeKeepAwakeTracker() {
    const sent: Array<{ connectionId: UUID; message: HubStatusMessage }> = [];
    const broadcasts: HubStatusMessage[] = [];
    const eligible = new Set<UUID>();
    let keepAwake: HubKeepAwakeStatus = { level1: 'idle', level1Sessions: 0 };
    let reads = 0;
    let interval: { callback: () => void; ms: number } | null = null;
    const tracker = new HubClientTracker({
      send: (connectionId, message) =>
        sent.push({ connectionId, message: message as HubStatusMessage }),
      broadcast: (message) => broadcasts.push(message as HubStatusMessage),
      getCensus: () => ({ sessions: 0, questions: [] }),
      getAutostartState: () => 'none',
      hubVersion: '9.9.9-test',
      keepAwake: {
        isEligible: (id) => eligible.has(id),
        read: () => {
          reads++;
          return keepAwake;
        },
        timer: {
          set: (callback, ms) => {
            interval = { callback, ms };
            return 1;
          },
          clear: () => {
            interval = null;
          },
        },
      },
    });
    return {
      tracker,
      sent,
      broadcasts,
      eligible,
      setKeepAwake: (status: HubKeepAwakeStatus) => {
        keepAwake = status;
      },
      reads: () => reads,
      interval: () => interval,
    };
  }
  const local = wsMeta('127.0.0.1');
  const remote = wsMeta('192.0.2.10');

  test('without an eligible connection nothing reads level 1 and the broadcast shape is unchanged', () => {
    const t = makeKeepAwakeTracker();
    t.tracker.onConnect('remote' as UUID, remote);
    expect(t.reads()).toBe(0);
    expect(t.interval()).toBeNull();
    expect(t.broadcasts).toHaveLength(1);
    expect(t.broadcasts[0]).not.toHaveProperty('keepAwake');
  });

  test('an eligible connection gets keepAwake on every frame; other peers keep the old shape', () => {
    const t = makeKeepAwakeTracker();
    t.tracker.onConnect('remote' as UUID, remote);
    t.eligible.add('app' as UUID);
    t.sent.length = 0;
    t.broadcasts.length = 0;
    t.tracker.onConnect('app' as UUID, local);
    // A count change with an eligible connection open: one frame per connection, no broadcast.
    expect(t.broadcasts).toHaveLength(0);
    const byId = new Map(t.sent.map((entry) => [entry.connectionId, entry.message]));
    expect(byId.get('app' as UUID)?.keepAwake).toEqual({ level1: 'idle', level1Sessions: 0 });
    expect(byId.get('remote' as UUID)).not.toHaveProperty('keepAwake');
    expect(byId.get('remote' as UUID)?.localClients).toBe(1);
    expect(t.interval()?.ms).toBe(KEEP_AWAKE_FALLBACK_MS);
  });

  test('a keepAwake change alone reaches only eligible connections, and an unchanged one sends nothing', () => {
    const t = makeKeepAwakeTracker();
    t.tracker.onConnect('remote' as UUID, remote);
    t.eligible.add('app' as UUID);
    t.tracker.onConnect('app' as UUID, local);
    t.sent.length = 0;
    t.interval()?.callback();
    expect(t.sent).toHaveLength(0);
    t.setKeepAwake({ level1: 'holding', level1Sessions: 1 });
    t.interval()?.callback();
    expect(t.sent.map((entry) => entry.connectionId)).toEqual(['app' as UUID]);
    expect(t.sent[0]?.message.keepAwake).toEqual({ level1: 'holding', level1Sessions: 1 });
  });

  test('a connection that stops qualifying gets the old shape, and the fallback stops with the last one', () => {
    const t = makeKeepAwakeTracker();
    t.eligible.add('app' as UUID);
    t.tracker.onConnect('app' as UUID, local);
    t.eligible.delete('app' as UUID);
    t.sent.length = 0;
    t.tracker.onConnect('remote' as UUID, remote);
    const app = t.sent.find((entry) => entry.connectionId === ('app' as UUID));
    expect(app?.message).not.toHaveProperty('keepAwake');
    expect(t.interval()).toBeNull();

    const again = makeKeepAwakeTracker();
    again.eligible.add('app' as UUID);
    again.tracker.onConnect('app' as UUID, local);
    expect(again.interval()).not.toBeNull();
    again.tracker.onDisconnect('app' as UUID);
    expect(again.interval()).toBeNull();
  });

  test('a failed level 1 read is unknown, never a hold', () => {
    const sent: HubStatusMessage[] = [];
    const tracker = new HubClientTracker({
      send: (_id, message) => sent.push(message as HubStatusMessage),
      broadcast: () => {},
      getCensus: () => ({ sessions: 0, questions: [] }),
      getAutostartState: () => 'none',
      hubVersion: '9.9.9-test',
      keepAwake: {
        isEligible: () => true,
        read: () => {
          throw new Error('registry unreadable');
        },
        timer: { set: () => 1, clear: () => {} },
      },
    });
    tracker.onConnect('app' as UUID, wsMeta('127.0.0.1', 'query'));
    expect(sent.at(-1)?.keepAwake).toEqual({ level1: 'unknown' });
    tracker.dispose();
  });
});
