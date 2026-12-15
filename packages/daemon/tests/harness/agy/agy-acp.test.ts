/**
 * Card A3b: the agy ACP session against a real protocol fixture process
 * (`fixtures/fake-agy-acp.ts`, which speaks ACP v1 over stdio and logs every frame it receives).
 * Every assertion about what reached "agy" reads the fixture's own frame log or the files it
 * wrote, never remi's view of itself.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Question,
  QuestionOption,
  SessionIdentity,
  TranscriptContentMessage,
  UUID,
} from '@remi/shared';

import { buildAcpEnv } from '../../../src/harness/agy/acp-qualification.ts';
import {
  ANSWER_REFUSED_HOOK,
  ANSWER_REFUSED_UNAVAILABLE,
  ANSWER_REJECTED_DRIFT,
  AcpAgySession,
  type AcpSessionDeps,
} from '../../../src/harness/agy/acp-session.ts';
import { AnswerDeliveryUncertainError } from '../../../src/harness/decision.ts';
import type { PromptSendStart } from '../../../src/harness/types.ts';

const FIXTURE = join(import.meta.dir, 'fixtures', 'fake-agy-acp.ts');
const SESSION_ID = '00000000-0000-4000-8000-00000000a3b0' as UUID;

let root: string;
let home: string;
let workspace: string;
const live: AcpAgySession[] = [];

interface Recorder {
  cards: Question[];
  resolved: { id: UUID; reason: string }[];
  statuses: string[];
  transcript: TranscriptContentMessage[];
  notices: string[];
  exits: (number | null)[];
  turns: string[];
}

function frames(): Record<string, unknown>[] {
  const file = join(home, '.fake-agy', 'frames.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function promptTexts(): string[] {
  return frames()
    .filter((f) => f['method'] === 'session/prompt')
    .map((f) => {
      const p = (f['params'] as { prompt: { text: string }[] }).prompt;
      return p.map((b) => b.text).join('');
    });
}

function hookFired(): boolean {
  return existsSync(join(home, '.fake-agy', 'hook-fired'));
}

function makeSession(overrides: Partial<AcpSessionDeps> = {}): {
  session: AcpAgySession;
  rec: Recorder;
} {
  const rec: Recorder = {
    cards: [],
    resolved: [],
    statuses: [],
    transcript: [],
    notices: [],
    exits: [],
    turns: [],
  };
  const tmp = join(root, 'agy-tmp');
  mkdirSync(tmp, { recursive: true });
  // The durable binding as the launch keeps it: written when agy returns the session id.
  let bound: string | null = null;
  const session = new AcpAgySession({
    sessionId: SESSION_ID,
    launch: {
      command: process.execPath,
      args: [FIXTURE],
      env: buildAcpEnv(process.env, home, tmp),
    },
    workingDirectory: workspace,
    loadSessionId: null,
    mcpServers: [],
    checkPolicy: () => null,
    sessionRegistry: { getQuestion: () => null, removeQuestion: () => true },
    present: (q) => rec.cards.push(q),
    onQuestionResolved: (_s, id, reason) => rec.resolved.push({ id, reason }),
    onStatus: (s) => rec.statuses.push(s),
    emitTranscript: (m) => rec.transcript.push(m),
    onSystemNotice: (t) => rec.notices.push(t),
    readBinding: () => (bound === null ? null : { harness: 'agy', harnessSessionId: bound }),
    onExit: (code) => rec.exits.push(code),
    onTurnEnd: (t) => rec.turns.push(t.stopReason),
    log: () => {},
    setupTimeoutMs: 10_000,
    ...overrides,
    onBound: (id) => {
      bound = id;
      overrides.onBound?.(id);
    },
  });
  live.push(session);
  return { session, rec };
}

async function settle(start: PromptSendStart) {
  if (start.kind !== 'sent') throw new Error(`refused: ${start.code}`);
  return start.settled;
}

const option = (label: string, value: string): QuestionOption => ({
  label,
  value,
  isRecommended: false,
  isYes: false,
  isNo: false,
});
const YES: QuestionOption = {
  label: 'Yes',
  value: '1',
  isRecommended: true,
  isYes: true,
  isNo: false,
};
const NO: QuestionOption = {
  label: 'No',
  value: '2',
  isRecommended: false,
  isYes: false,
  isNo: true,
};
const allow = <T>(effect: () => T) => ({ kind: 'committed' as const, value: effect() });

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await Bun.sleep(10);
  }
}

beforeEach(() => {
  const base = process.env['TMPDIR'] ?? tmpdir();
  root = realpathSync(mkdtempSync(join(base, 'remi-a3b-acp-')));
  home = join(root, 'home');
  workspace = join(root, 'ws');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(workspace, '.git'), { recursive: true });
});

afterEach(async () => {
  for (const s of live.splice(0)) await s.runtime.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe('agy ACP session: idle-gated writer (A3b)', () => {
  test('creates a session and delivers idle turns with correlated stop reasons', async () => {
    const { session, rec } = makeSession();
    await session.start();
    expect(session.boundSessionId).toBeString();
    expect(session.writer.readiness()).toBe('ready');
    expect(await settle(session.writer.send('hello', 'human', () => true))).toEqual({
      kind: 'accepted',
      stopReason: 'end_turn',
    });
    expect(await settle(session.writer.send('second', 'agent', () => true))).toEqual({
      kind: 'accepted',
      stopReason: 'end_turn',
    });
    expect(promptTexts()).toEqual(['hello', 'second']);
    expect(rec.turns).toEqual(['end_turn', 'end_turn']);
    const assistant = rec.transcript.filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(assistant).toEqual(['ECHO: hello', 'ECHO: second']);
    // Every prompt is sent live, whatever its source, so every attached client sees it.
    expect(rec.transcript.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'hello',
      'second',
    ]);
    const neu = frames().find((f) => f['method'] === 'session/new');
    expect((neu?.['params'] as { mcpServers: unknown[] }).mcpServers).toEqual([]);
  });

  test('a second prompt while one runs is refused busy with no second frame; cancel then follow-up', async () => {
    const { session } = makeSession();
    await session.start();
    const slow = session.writer.send('SLOW', 'human', () => true);
    expect(slow.kind).toBe('sent');
    expect(session.writer.readiness()).toBe('busy');
    expect(session.writer.send('overlap', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'busy',
    });
    expect(session.writer.send('overlap', 'agent', () => true)).toEqual({
      kind: 'refused',
      code: 'busy',
    });
    await Bun.sleep(50);
    expect(promptTexts()).toEqual(['SLOW']);
    expect(session.writer.cancel()).toBe(true);
    expect(await settle(slow)).toEqual({ kind: 'accepted', stopReason: 'cancelled' });
    expect(frames().filter((f) => f['method'] === 'session/cancel')).toHaveLength(1);
    expect(await settle(session.writer.send('after', 'human', () => true))).toEqual({
      kind: 'accepted',
      stopReason: 'end_turn',
    });
    expect(existsSync(join(home, '.fake-agy', 'overlap'))).toBe(false);
    expect(session.writer.cancel()).toBe(false);
  });

  test('a failing guard writes nothing', async () => {
    const { session } = makeSession();
    await session.start();
    expect(session.writer.send('nope', 'human', () => false)).toEqual({
      kind: 'refused',
      code: 'unavailable',
    });
    expect(promptTexts()).toEqual([]);
  });

  test('a JSON-RPC error is rejected and fences the writer: part of the turn may have run', async () => {
    const { session, rec } = makeSession();
    await session.start();
    const outcome = await settle(session.writer.send('ERROR', 'human', () => true));
    expect(outcome.kind).toBe('rejected');
    expect(session.isFenced).toBe(true);
    expect(session.writer.retired()).toBe(true);
    expect(session.writer.readiness()).toBe('unavailable');
    for (const source of ['human', 'agent'] as const) {
      expect(session.writer.send('after the error', source, () => true)).toEqual({
        kind: 'refused',
        code: 'unavailable',
      });
    }
    expect(promptTexts()).toEqual(['ERROR']);
    expect(rec.notices).toHaveLength(1);
  });

  test('the writer reports the ACP session it is bound to', async () => {
    const bound: string[] = [];
    const { session } = makeSession({ onBound: (id) => bound.push(id) });
    expect(session.writer.boundSessionId()).toBeNull();
    await session.start();
    expect(session.writer.boundSessionId()).toBe(bound[0] as string);
    const created = frames().find((f) => f['method'] === 'session/new');
    expect(created).toBeDefined();
    const prompt = settle(session.writer.send('hi', 'human', () => true));
    await prompt;
    const sent = frames().find((f) => f['method'] === 'session/prompt');
    expect((sent?.['params'] as { sessionId: string }).sessionId).toBe(bound[0] as string);
  });

  test('a lost response is uncertain and fences the writer; nothing is retried', async () => {
    const { session, rec } = makeSession({ promptTimeoutMs: 200 });
    await session.start();
    expect(await settle(session.writer.send('SILENT', 'human', () => true))).toEqual({
      kind: 'uncertain',
    });
    expect(session.isFenced).toBe(true);
    expect(session.writer.incarnation()).toBeNull();
    expect(session.writer.send('again', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'unavailable',
    });
    expect(promptTexts()).toEqual(['SILENT']);
    expect(rec.notices.length).toBe(1);
  });

  test('process loss mid-turn is uncertain and reported once', async () => {
    const { session, rec } = makeSession();
    await session.start();
    expect(await settle(session.writer.send('EXIT', 'human', () => true))).toEqual({
      kind: 'uncertain',
    });
    await waitFor(() => rec.exits.length === 1);
    expect(session.runtime.isRunning).toBe(false);
    expect(session.writer.readiness()).toBe('unavailable');
  });

  test('a drifted policy fences the writer before any frame', async () => {
    let drift: string | null = null;
    const { session } = makeSession({ checkPolicy: () => drift });
    await session.start();
    drift = 'settings differ';
    expect(session.writer.send('x', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'unavailable',
    });
    expect(session.isFenced).toBe(true);
    expect(promptTexts()).toEqual([]);
  });
});

describe('agy ACP session: the durable binding (ADV-A3b)', () => {
  const wrongBindings: [string, (acpSessionId: string) => SessionIdentity | null][] = [
    ['missing', () => null],
    [
      'unreadable',
      () => {
        throw new Error('the binding store could not be read');
      },
    ],
    ['of another harness', (id) => ({ harness: 'codex', harnessSessionId: id })],
    ['naming another session', () => ({ harness: 'agy', harnessSessionId: 'another-acp-session' })],
  ];
  for (const [label, wrong] of wrongBindings) {
    test(`a binding ${label} refuses a prompt and a native answer before the guard, with zero prompt frames`, async () => {
      let tampered = false;
      const { session, rec } = makeSession({
        readBinding: () => {
          const id = session.writer.boundSessionId() as string;
          return tampered ? wrong(id) : { harness: 'agy', harnessSessionId: id };
        },
      });
      await session.start();
      tampered = true;
      let guardRan = false;
      const claim = () => {
        guardRan = true;
        return true;
      };
      expect(session.writer.send('hello', 'human', claim)).toEqual({
        kind: 'refused',
        code: 'unavailable',
      });
      expect(guardRan).toBe(false);
      expect(promptTexts()).toEqual([]);
      tampered = false;
      await settle(session.writer.send('ASK', 'human', () => true));
      const card = rec.cards[0] as Question;
      tampered = true;
      // The native answer path: the commit holds (the caller's authority is fine), but the
      // durable binding does not name this ACP session, so nothing is written.
      let committed = 0;
      const commit = <T>(effect: () => T) => {
        committed += 1;
        return allow(effect);
      };
      const alpha = { kind: 'option' as const, option: option('Alpha', '1') };
      expect(await session.decisions.answerHeld(card.id, alpha, commit)).toBe('refused');
      expect(committed).toBe(1);
      expect(session.decisions.answerRefusalMessage?.(card.id)).toBe(ANSWER_REFUSED_UNAVAILABLE);
      expect(promptTexts()).toEqual(['ASK']);
      expect(session.decisions.answerValidity(card.id)).toEqual({ kind: 'current-prompt' });
      expect(session.isFenced).toBe(false);
      // The exact binding again: the same card is answerable.
      tampered = false;
      expect(await session.decisions.answerHeld(card.id, alpha, commit)).toBe('resolved');
      expect(promptTexts()).toEqual(['ASK', 'Alpha']);
    });
  }
});

describe('agy ACP session: the workspace guard (Q1)', () => {
  test('a hook present at setup refuses before session/new', async () => {
    mkdirSync(join(workspace, '.agents'));
    writeFileSync(join(workspace, '.agents', 'hooks.json'), '{}');
    const { session, rec } = makeSession();
    await expect(session.start()).rejects.toThrow(/customization/);
    expect(frames().some((f) => f['method'] === 'session/new')).toBe(false);
    expect(hookFired()).toBe(false);
    // The launch keeps its own exit code: no process exit is reported for a setup refusal.
    await Bun.sleep(100);
    expect(rec.exits).toEqual([]);
    expect(session.writer.retired()).toBe(true);
  });

  test('a hook that appears before the next send is refused with zero prompt frames and zero effects', async () => {
    const { session } = makeSession();
    await session.start();
    await settle(session.writer.send('first', 'human', () => true));
    mkdirSync(join(workspace, '.agents'));
    writeFileSync(join(workspace, '.agents', 'hooks.json'), '{}');
    expect(session.writer.send('second', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'hook_present',
    });
    expect(session.writer.send('second', 'agent', () => true)).toEqual({
      kind: 'refused',
      code: 'hook_present',
    });
    expect(promptTexts()).toEqual(['first']);
    expect(hookFired()).toBe(false);
  });

  test('a linked customization root and a symlinked workspace path are refused', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'hooks.json'), '{}');
    const { session } = makeSession();
    await session.start();
    symlinkSync(elsewhere, join(workspace, '.agent'));
    expect(session.writer.send('x', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'hook_present',
    });
    expect(promptTexts()).toEqual([]);

    const realWs = join(root, 'real-ws');
    mkdirSync(join(realWs, '.git'), { recursive: true });
    mkdirSync(join(realWs, '.agents'));
    writeFileSync(join(realWs, '.agents', 'hooks.json'), '{}');
    const linkWs = join(root, 'link-ws');
    symlinkSync(realWs, linkWs);
    const { session: viaLink } = makeSession({ workingDirectory: linkWs });
    await expect(viaLink.start()).rejects.toThrow(/customization/);
  });
});

describe('agy ACP session: ask_question and permissions (human only)', () => {
  test('a force release (remi unstick) of a pending question retires the writer: zero later prompt frames', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    expect(session.writer.readiness()).toBe('prompt_up');
    expect(session.decisions.forceRelease('unstick')).toEqual({ resolved: 1 });
    expect(rec.resolved.map((r) => r.reason)).toEqual(['cancelled']);
    // agy still waits on its question: the next ordinary prompt would become its answer.
    expect(session.isFenced).toBe(true);
    expect(session.writer.retired()).toBe(true);
    for (const source of ['human', 'agent'] as const) {
      expect(session.writer.send('ordinary message', source, () => true)).toEqual({
        kind: 'refused',
        code: 'unavailable',
      });
    }
    expect(
      await session.decisions.answerHeld(
        card.id,
        { kind: 'option', option: option('Alpha', '1') },
        allow,
      ),
    ).toBe('closed');
    await Bun.sleep(50);
    expect(promptTexts()).toEqual(['ASK']);
    expect(rec.notices).toHaveLength(1);
    expect(rec.notices[0]).toContain('question card was cleared');
  });

  test('a force release with no pending question leaves the writer usable', async () => {
    const { session } = makeSession();
    await session.start();
    expect(session.decisions.forceRelease('unstick')).toEqual({ resolved: 0 });
    expect(session.isFenced).toBe(false);
    expect(await settle(session.writer.send('still here', 'human', () => true))).toMatchObject({
      kind: 'accepted',
    });
  });

  test('an answer resolves only after its prompt settled with the tool call completed', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    let settledAt = 0;
    const answer = Promise.resolve(
      session.decisions.answerHeld(card.id, { kind: 'text', text: 'ANSWER_SLOW' }, allow),
    ).then((outcome) => {
      settledAt = Date.now();
      return outcome;
    });
    // The tool call completes at once; the answer's own prompt settles 300 ms later.
    await waitFor(() => frames().some((f) => f['method'] === 'session/prompt'));
    const written = Date.now();
    await Bun.sleep(150);
    expect(settledAt).toBe(0);
    expect(session.writer.readiness()).toBe('busy');
    expect(await answer).toBe('resolved');
    expect(settledAt - written).toBeGreaterThanOrEqual(100);
    expect(session.isFenced).toBe(false);
  });

  test('an answer agy answers with an error is uncertain, never resolved, and fences the writer', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    const answer = session.decisions.answerHeld(
      card.id,
      { kind: 'text', text: 'ANSWER_ERROR' },
      allow,
    );
    await expect(Promise.resolve(answer)).rejects.toBeInstanceOf(AnswerDeliveryUncertainError);
    expect(session.isFenced).toBe(true);
    expect(session.writer.send('next', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'unavailable',
    });
    expect(promptTexts()).toEqual(['ASK', 'ANSWER_ERROR']);
  });

  test('an answer whose turn ends with the question still open is uncertain and fences the writer', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    const answer = session.decisions.answerHeld(
      card.id,
      { kind: 'text', text: 'ANSWER_OPEN' },
      allow,
    );
    await expect(Promise.resolve(answer)).rejects.toBeInstanceOf(AnswerDeliveryUncertainError);
    expect(session.isFenced).toBe(true);
    expect(promptTexts()).toEqual(['ASK', 'ANSWER_OPEN']);
  });

  test('a pending question refuses normal input from both sources; only the matched human answer is written', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    // The fixture repeats the pending update; one card only.
    expect(rec.cards).toHaveLength(1);
    const card = rec.cards[0] as Question;
    expect(card.options.map((o) => o.label)).toEqual(['Alpha', 'Beta']);
    expect(session.writer.readiness()).toBe('prompt_up');
    expect(session.writer.send('just chat', 'human', () => true)).toEqual({
      kind: 'refused',
      code: 'prompt_up',
    });
    expect(session.writer.send('agent chat', 'agent', () => true)).toEqual({
      kind: 'refused',
      code: 'prompt_up',
    });
    expect(promptTexts()).toEqual(['ASK']);

    // An authority refusal at the commit writes nothing and keeps the card.
    const refused = await session.decisions.answerHeld(
      card.id,
      { kind: 'option', option: option('Alpha', '1') },
      () => ({ kind: 'refused' }),
    );
    expect(refused).toBe('authority-refused');
    expect(promptTexts()).toEqual(['ASK']);

    const outcome = await session.decisions.answerHeld(
      card.id,
      { kind: 'option', option: option('Alpha', '1') },
      allow,
    );
    expect(outcome).toBe('resolved');
    await waitFor(() => session.writer.readiness() === 'ready');
    expect(promptTexts()).toEqual(['ASK', 'Alpha']);
    // The answer path broadcast its resolution; agy's completion only removes the card.
    expect(rec.resolved).toEqual([]);
    // A duplicate answer cannot revive the question.
    expect(
      await session.decisions.answerHeld(
        card.id,
        { kind: 'option', option: option('Beta', '2') },
        allow,
      ),
    ).toBe('closed');
    expect(promptTexts()).toEqual(['ASK', 'Alpha']);
    expect(session.isFenced).toBe(false);
  });

  test('an answer that arrives before the asking turn settles is written after it', async () => {
    const { session, rec } = makeSession();
    await session.start();
    const asking = session.writer.send('ASKSLOW', 'human', () => true);
    await waitFor(() => rec.cards.length === 1);
    const card = rec.cards[0] as Question;
    expect(session.writer.readiness()).toBe('busy');
    const pending = session.decisions.answerHeld(
      card.id,
      { kind: 'option', option: option('Alpha', '1') },
      allow,
    );
    expect(pending).toBeInstanceOf(Promise);
    expect(promptTexts()).toEqual(['ASKSLOW']);
    await settle(asking);
    expect(await pending).toBe('resolved');
    await waitFor(() => session.writer.readiness() === 'ready');
    expect(promptTexts()).toEqual(['ASKSLOW', 'Alpha']);
  });

  test('an answer the writer refuses (a workspace hook) keeps the card; agy still waits', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    mkdirSync(join(workspace, '.agents'));
    writeFileSync(join(workspace, '.agents', 'hooks.json'), '{}');
    const alpha = { kind: 'option' as const, option: option('Alpha', '1') };
    expect(await session.decisions.answerHeld(card.id, alpha, allow)).toBe('refused');
    expect(session.decisions.answerRefusalMessage?.(card.id)).toBe(ANSWER_REFUSED_HOOK);
    // Read once: a later generic refusal carries no stale reason.
    expect(session.decisions.answerRefusalMessage?.(card.id)).toBeUndefined();
    expect(promptTexts()).toEqual(['ASK']);
    expect(hookFired()).toBe(false);
    expect(session.writer.readiness()).toBe('prompt_up');
    expect(session.decisions.answerValidity(card.id)).toEqual({ kind: 'current-prompt' });
    rmSync(join(workspace, '.agents'), { recursive: true, force: true });
    expect(await session.decisions.answerHeld(card.id, alpha, allow)).toBe('resolved');
    await waitFor(() => session.writer.readiness() === 'ready');
    expect(promptTexts()).toEqual(['ASK', 'Alpha']);
  });

  test('an approval after the policy drifted becomes a rejection and fences the writer', async () => {
    let drift: string | null = null;
    const { session, rec } = makeSession({ checkPolicy: () => drift });
    await session.start();
    const marker = join(root, 'drift-marker');
    const turn = session.writer.send(`PERM ${marker}`, 'human', () => true);
    await waitFor(() => rec.cards.length === 1);
    drift = 'settings differ';
    expect(
      session.decisions.answerHeld(
        (rec.cards[0] as Question).id,
        { kind: 'option', option: YES },
        allow,
      ),
    ).toBe('closed');
    await settle(turn);
    expect(existsSync(marker)).toBe(false);
    expect(session.isFenced).toBe(true);
    expect(session.writer.retired()).toBe(true);
    // One broadcast only (the answer path's), with the honest reason; the notice names the cause.
    expect(rec.resolved).toEqual([]);
    expect(session.decisions.answerRefusalMessage?.((rec.cards[0] as Question).id)).toBe(
      ANSWER_REJECTED_DRIFT,
    );
    expect(rec.notices).toHaveLength(1);
    expect(rec.notices[0]).toContain('qualified setup');
  });

  test('cancel, an unknown option or a missing commit do not answer a question', async () => {
    const { session, rec } = makeSession();
    await session.start();
    await settle(session.writer.send('ASK', 'human', () => true));
    const card = rec.cards[0] as Question;
    const alpha = { kind: 'option' as const, option: option('Alpha', '1') };
    const beta = { kind: 'option' as const, option: option('Beta', '2') };
    expect(await session.decisions.answerHeld(card.id, { kind: 'cancel' }, allow)).toBe('refused');
    expect(
      await session.decisions.answerHeld(
        card.id,
        { kind: 'option', option: option('Gamma', '9') },
        allow,
      ),
    ).toBe('refused');
    expect(await session.decisions.answerHeld(card.id, alpha)).toBe('refused');
    expect(promptTexts()).toEqual(['ASK']);
    expect(session.writer.readiness()).toBe('prompt_up');
    // The card is dismissed elsewhere while agy still waits: a fresh card keeps it answerable.
    session.decisions.retireQuestion(card.id);
    expect(rec.cards).toHaveLength(2);
    const fresh = rec.cards[1] as Question;
    expect(fresh.id).not.toBe(card.id);
    expect(await session.decisions.answerHeld(card.id, alpha, allow)).toBe('closed');
    expect(await session.decisions.answerHeld(fresh.id, beta, allow)).toBe('resolved');
    await waitFor(() => session.writer.readiness() === 'ready');
    expect(promptTexts()).toEqual(['ASK', 'Beta']);
  });

  test('permission holds answer with the request option ids; deny has zero effect, allow once has one', async () => {
    const { session, rec } = makeSession();
    await session.start();
    const denied = join(root, 'denied-marker');
    const allowed = join(root, 'allowed-marker');

    const first = session.writer.send(`PERM ${denied}`, 'human', () => true);
    await waitFor(() => rec.cards.length === 1);
    const deny = rec.cards[0] as Question;
    expect(session.writer.readiness()).toBe('busy');
    expect(session.decisions.hasOpenHookPrompt()).toBe(true);
    expect(session.decisions.answerValidity(deny.id)).toEqual({ kind: 'current-prompt' });
    expect(
      session.decisions.answerHeld(deny.id, { kind: 'option', option: NO }, () => ({
        kind: 'refused',
      })),
    ).toBe('authority-refused');
    expect(session.decisions.answerHeld(deny.id, { kind: 'option', option: NO }, allow)).toBe(
      'resolved',
    );
    expect(session.decisions.answerHeld(deny.id, { kind: 'option', option: YES }, allow)).toBe(
      'closed',
    );
    await settle(first);
    expect(existsSync(denied)).toBe(false);

    const second = session.writer.send(`PERM ${allowed}`, 'human', () => true);
    await waitFor(() => rec.cards.length === 2);
    const yes = rec.cards[1] as Question;
    expect(session.decisions.answerHeld(yes.id, { kind: 'option', option: YES }, allow)).toBe(
      'resolved',
    );
    await settle(second);
    expect(existsSync(allowed)).toBe(true);

    const responses = frames().filter(
      (f) => f['method'] === undefined && typeof f['id'] === 'string',
    );
    expect(
      responses.map((r) => (r['result'] as { outcome: { optionId: string } }).outcome.optionId),
    ).toEqual(['deny', 'allow']);
  });

  test('an authorized cancel answers a held permission cancelled and dismisses its card', async () => {
    const { session, rec } = makeSession();
    await session.start();
    const marker = join(root, 'cancel-marker');
    const turn = session.writer.send(`PERM ${marker}`, 'human', () => true);
    await waitFor(() => rec.cards.length === 1);
    expect(session.writer.cancel()).toBe(true);
    expect(await settle(turn)).toEqual({ kind: 'accepted', stopReason: 'cancelled' });
    expect(existsSync(marker)).toBe(false);
    expect(rec.resolved.map((r) => r.reason)).toEqual(['cancelled']);
    expect(session.decisions.hasOpenHookPrompt()).toBe(false);
    expect(session.writer.readiness()).toBe('ready');
  });

  test('Stop rejects a held permission and dismisses its card; nothing is approved', async () => {
    const written: Record<string, unknown>[] = [];
    const { session, rec } = makeSession({
      onFrame: (direction, frame) => {
        if (direction === 'c2s') written.push(frame as Record<string, unknown>);
      },
    });
    await session.start();
    const marker = join(root, 'stop-marker');
    session.writer.send(`PERM ${marker}`, 'human', () => true);
    await waitFor(() => rec.cards.length === 1);
    const pid = session.runtime.childPid as number;
    await session.runtime.close();
    expect(existsSync(marker)).toBe(false);
    expect(rec.resolved.map((r) => r.reason)).toEqual(['cancelled']);
    // remi answered the hold with its reject option and then cancelled the turn; agy may be gone
    // before it reads either, and nothing it read was an approval.
    const answers = written.filter((f) => f['method'] === undefined);
    expect(answers.map((r) => JSON.stringify(r['result']))).toEqual([
      JSON.stringify({ outcome: { outcome: 'selected', optionId: 'deny' } }),
    ]);
    expect(written.some((f) => f['method'] === 'session/cancel')).toBe(true);
    const received = frames().filter((f) => f['method'] === undefined);
    expect(received.some((r) => JSON.stringify(r['result']).includes('allow'))).toBe(false);
    expect(session.runtime.isRunning).toBe(false);
    // Stop after setup is the session's end: its exit is reported exactly once.
    await waitFor(() => rec.exits.length === 1);
    await Bun.sleep(50);
    expect(rec.exits).toHaveLength(1);
    // The process group is gone: no leaked worker.
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('agy ACP session: history and load', () => {
  test('history is served from the session, and a loaded session replays it without cards', async () => {
    const first = makeSession();
    await first.session.start();
    const acpId = first.session.boundSessionId as string;
    await settle(first.session.writer.send('one', 'human', () => true));
    await settle(first.session.writer.send('two', 'human', () => true));
    const live: string[] = [];
    expect(await first.session.chat.readHistory((m) => live.push(`${m.role}:${m.content}`))).toBe(
      4,
    );
    expect(live).toEqual(['user:one', 'assistant:ECHO: one', 'user:two', 'assistant:ECHO: two']);
    await first.session.runtime.close();

    const second = makeSession({ loadSessionId: acpId });
    await second.session.start();
    expect(second.session.boundSessionId).toBe(acpId);
    const replayed: string[] = [];
    await second.session.chat.readHistory((m) => replayed.push(`${m.role}:${m.content}`));
    expect(replayed).toEqual(live);
    expect(second.rec.cards).toEqual([]);
    expect(second.rec.transcript).toEqual([]);
    expect(await settle(second.session.writer.send('three', 'human', () => true))).toEqual({
      kind: 'accepted',
      stopReason: 'end_turn',
    });
  });

  test('a stored session whose replay ends with a pending question is not loaded', async () => {
    const first = makeSession();
    await first.session.start();
    const acpId = first.session.boundSessionId as string;
    await settle(first.session.writer.send('ASK', 'human', () => true));
    await first.session.runtime.close();

    const second = makeSession({ loadSessionId: acpId });
    await expect(second.session.start()).rejects.toThrow(/unanswered question/);
    expect(second.rec.cards).toEqual([]);
  });
});
