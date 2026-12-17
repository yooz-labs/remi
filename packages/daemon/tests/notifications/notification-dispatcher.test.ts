import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Question, QuestionOption, UUID } from '@remi/shared';
import type { DeviceTokenEntry } from '../../src/cli/handlers/trivial-events.ts';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import { optionsFromSuggestions } from '../../src/hooks/hook-event-bridge.ts';
import { exitPlanModeOptions } from '../../src/hooks/structured-answers.ts';
import {
  NotificationDispatcher,
  type PushFn,
  buildPushText,
  isRetriablePushError,
  isTokenInvalidError,
  legacyPushCategoryFor,
  pushCategoryFor,
  selectDynOptions,
  selectPushCategory,
  terminalNoticeId,
} from '../../src/notifications/notification-dispatcher.ts';
import { LegacyPushError } from '../../src/notifications/push-client.ts';
import type { PTYSession } from '../../src/pty/pty-session.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';

const yesOpt: QuestionOption = {
  value: 'y',
  label: 'Yes',
  isRecommended: true,
  isYes: true,
  isNo: false,
};
const noOpt: QuestionOption = {
  value: 'n',
  label: 'No',
  isRecommended: false,
  isYes: false,
  isNo: true,
};

function question(id: string, options: QuestionOption[], text = 'proceed?'): Question {
  return { id: id as UUID, text, options, allowsFreeText: false, isAnswered: false };
}

const yesAlwaysOpt: QuestionOption = {
  value: '2',
  label: 'Yes, always',
  isRecommended: false,
  isYes: true,
  isNo: false,
  suggestionIndex: 0,
  standingGrant: 'addRules',
};
const defaultThreeSet: QuestionOption[] = [
  { value: '1', label: 'Yes', isRecommended: true, isYes: true, isNo: false },
  yesAlwaysOpt,
  { value: '3', label: 'No', isRecommended: false, isYes: false, isNo: true },
];

function fakePTY(): PTYSession {
  return {
    id: 'pty' as unknown as PTYSession['id'],
    write: () => {},
    submitInput: async () => {},
    close: async () => {},
  } as unknown as PTYSession;
}

/**
 * #1134 review: the category is chosen by what the options MEAN. Its action
 * buttons are positional (OPT_i sends option i) and the permission
 * categories carry hardcoded titles, so REMI_YN / REMI_YNA are used only when
 * "Yes" / "Yes, always" / "No" are true of options 1..n; everything else gets
 * REMI_MULTI's generic titles (overridden by the NSE with the real labels).
 */
describe('selectPushCategory', () => {
  const pick = (value: string, label: string): QuestionOption => ({
    value,
    label,
    isRecommended: false,
    isYes: false,
    isNo: false,
  });
  const yes = (value: string, label: string, extra: Partial<QuestionOption> = {}) => ({
    ...pick(value, label),
    isYes: true,
    ...extra,
  });
  const no = (value: string, label: string): QuestionOption => ({
    ...pick(value, label),
    isNo: true,
  });

  test('REMI_YN only for exactly [one-time Yes, No]', () => {
    expect(selectPushCategory([yesOpt, noOpt])).toBe('REMI_YN');
    // A Yes after the first option is a standing grant (#1134 review): no
    // lock-screen buttons at all, never a "Yes" that grants it.
    expect(selectPushCategory([noOpt, yesOpt])).toBeUndefined();
    expect(selectPushCategory([yes('1', 'Yes, always'), no('2', 'No')])).toBeUndefined();
  });

  test('a dropped-No two-option card gets no actionable category', () => {
    // The pre-#1134 parse of the live dialog: "3. No" lost to a wrapped label.
    // Its second option is a standing allow, so no "No" button may send it,
    // and no generic button may either: the user answers in the app.
    const dropped = [
      yes('1', 'Yes'),
      yes('2', 'Yes,andalwaysallowaccessto/private/tmp/remi-e5/-Users-dev'),
    ];
    expect(selectPushCategory(dropped)).toBeUndefined();
  });

  test('REMI_YNA only for [one-time Yes, an always-allow rule, No] (#1126 lead decision)', () => {
    expect(selectPushCategory(defaultThreeSet)).toBe('REMI_YNA');
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        yes('2', 'Yes, allow git push for this session', {
          suggestionIndex: 0,
          standingGrant: 'addRules',
        }),
        no('3', 'No'),
      ]),
    ).toBe('REMI_YNA');
  });

  test('a setMode or unmarked standing option gets no category: the static "Yes, always" would be untrue (#1126)', () => {
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        yes('2', 'Yes, and switch to acceptEdits mode', {
          suggestionIndex: 1,
          standingGrant: 'setMode',
        }),
        no('3', 'No'),
      ]),
    ).toBeUndefined();
    // A screen-parsed standing option says nothing about what it grants.
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        yes('2', "Yes, and don't ask again for this command"),
        no('3', 'No, and tell Claude what to do differently (esc)'),
      ]),
    ).toBeUndefined();
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        yes('2', 'Yes,andalwaysallowaccessto/w'),
        no('3', 'No'),
      ]),
    ).toBeUndefined();
  });

  test('#1134 review: the first option is a one-time Yes only when it reads exactly "Yes"', () => {
    // Shapes from the review: ExitPlanMode's real list, a trust prompt, a
    // bypass offer. Each first Yes grants something, so no YN or YNA, and
    // with that standing option no category at all.
    expect(
      selectPushCategory([yes('1', 'Yes, auto-accept edits'), no('2', 'No, keep planning')]),
    ).toBeUndefined();
    expect(
      selectPushCategory([yes('1', 'Yes,auto-acceptedits'), no('2', 'No,keepplanning')]),
    ).toBeUndefined();
    expect(
      selectPushCategory([
        yes('1', 'Yes,auto-acceptedits'),
        yes('2', 'Yes,manuallyapproveedits'),
        pick('3', 'TellClaudewhattochange'),
      ]),
    ).toBeUndefined();
    expect(
      selectPushCategory([yes('1', 'Yes, proceed and trust this folder'), no('2', 'No, exit')]),
    ).toBeUndefined();
    expect(
      selectPushCategory([
        yes('1', 'Yes, and bypass permissions'),
        yes('2', 'Yes, manually approve edits'),
        no('3', 'No, keep planning'),
      ]),
    ).toBeUndefined();
    // Exactly "Yes", spaced or not, is one-time.
    expect(selectPushCategory([yes('1', ' Yes '), no('2', 'No')])).toBe('REMI_YN');
  });

  test('held cards: Yes/No is REMI_YN, Yes + a rule is REMI_YNA, a mode switch or two grants get no category (#1126)', () => {
    expect(selectPushCategory(optionsFromSuggestions(['Yes', 'Always', 'No']).options)).toBe(
      'REMI_YN',
    );
    const setMode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
    const rule = {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
      behavior: 'allow',
    };
    expect(selectPushCategory(optionsFromSuggestions([rule]).options)).toBe('REMI_YNA');
    expect(selectPushCategory(optionsFromSuggestions([setMode]).options)).toBeUndefined();
    expect(selectPushCategory(optionsFromSuggestions([rule, setMode]).options)).toBeUndefined();
  });

  test('a standing option outside the REMI_YNA layout gets no category', () => {
    // Two standing options (the live four-option hook card).
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        yes('2', 'Yes, allow reading from /w during this session', { suggestionIndex: 0 }),
        yes('3', 'Yes, switch to acceptEdits mode', { suggestionIndex: 1 }),
        no('4', 'No'),
      ]),
    ).toBeUndefined();
    // Order matters: the titles are positional.
    expect(selectPushCategory([yesAlwaysOpt, yes('1', 'Yes'), no('3', 'No')])).toBeUndefined();
    expect(selectPushCategory([yesOpt, noOpt, yesOpt])).toBeUndefined();
    expect(selectPushCategory([yesOpt, noOpt, yesOpt, noOpt])).toBeUndefined();
    // The workflow-grant action is a standing grant without being a Yes.
    expect(
      selectPushCategory([
        yes('1', 'Yes'),
        {
          ...pick('__grant', 'Allow planning actions for this session'),
          sessionGrant: 'github-issue-planning',
        },
        no('2', 'No'),
      ]),
    ).toBeUndefined();
  });

  test('an AskUserQuestion-style three-option card gets REMI_MULTI', () => {
    expect(
      selectPushCategory([pick('1', 'PostgreSQL'), pick('2', 'MySQL'), pick('3', 'MongoDB')]),
    ).toBe('REMI_MULTI');
  });

  test("ExitPlanMode's picks get REMI_MULTI, or nothing once label flags mark them Yes", () => {
    const labels = [
      'Yes, and auto-accept edits',
      'Yes, and manually approve edits',
      'No, keep planning',
    ];
    expect(selectPushCategory(labels.map((l, i) => pick(String(i + 1), l)))).toBe('REMI_MULTI');
    expect(
      selectPushCategory([
        yes('1', labels[0] as string),
        yes('2', labels[1] as string),
        no('3', labels[2] as string),
      ]),
    ).toBeUndefined();
  });

  test('four non-standing options get REMI_MULTI; fewer than two or more than four get none', () => {
    expect(
      selectPushCategory([pick('1', 'A'), pick('2', 'B'), pick('3', 'C'), no('4', 'No')]),
    ).toBe('REMI_MULTI');
    expect(selectPushCategory([yesOpt])).toBeUndefined();
    expect(selectPushCategory([])).toBeUndefined();
    expect(
      selectPushCategory([
        pick('1', 'A'),
        pick('2', 'B'),
        pick('3', 'C'),
        pick('4', 'D'),
        pick('5', 'E'),
      ]),
    ).toBeUndefined();
  });

  test('#718: the honest 2-option Yes/No fallback selects REMI_YN, not REMI_YNA', () => {
    // The fallback is a genuine [Yes, No] 2-set instead of a fabricated
    // 3-set, so the meaning-based mapping (#1134) gives it REMI_YN.
    expect(selectPushCategory([yesOpt, noOpt])).toBe('REMI_YN');
  });
});

describe('selectDynOptions (#719)', () => {
  test('single-question AskUserQuestion with 3 options qualifies', () => {
    const q: Question = {
      id: 'q' as UUID,
      text: 'DB: Which database?',
      options: [
        { value: '1', label: 'Postgres', isRecommended: true, isYes: false, isNo: false },
        { value: '2', label: 'SQLite', isRecommended: false, isYes: false, isNo: false },
        { value: '3', label: 'MySQL', isRecommended: false, isYes: false, isNo: false },
      ],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        {
          header: 'DB',
          text: 'Which database?',
          multiSelect: false,
          options: [],
        },
      ],
    };
    expect(selectDynOptions(q)).toBe(true);
  });

  test('a 4-option card of picks qualifies', () => {
    const picks = ['A', 'B', 'C', 'D'].map((l, i) => ({
      value: String(i + 1),
      label: l,
      isRecommended: false,
      isYes: false,
      isNo: false,
    }));
    expect(selectDynOptions(question('q', picks))).toBe(true);
  });

  test('#1134 review: no card with a standing option gets dynamic buttons, REMI_YNA included', () => {
    // The extension builds its category without `.authenticationRequired`,
    // so a standing grant behind one of its buttons could be tapped while
    // the phone is locked. The four-option suggestion card:
    expect(selectDynOptions(question('q', [yesOpt, yesAlwaysOpt, yesOpt, noOpt]))).toBe(false);
    // And REMI_YNA, which keeps its static category, whose "Yes, always"
    // does require an unlocked device:
    expect(selectDynOptions(question('q', defaultThreeSet))).toBe(false);
    expect(selectPushCategory(defaultThreeSet)).toBe('REMI_YNA');
  });

  test('a multi-sub-question AskUserQuestion form does NOT qualify (stays app-routed)', () => {
    const q: Question = {
      id: 'q' as UUID,
      text: 'Collab PI: Who is the PI?',
      options: [
        { value: '1', label: 'Scott', isRecommended: true, isYes: false, isNo: false },
        { value: '2', label: 'Arnaud', isRecommended: false, isYes: false, isNo: false },
      ],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        { header: 'Collab PI', text: 'Who is the PI?', multiSelect: false, options: [] },
        { header: 'Software focus', text: 'Which tools?', multiSelect: true, options: [] },
      ],
    };
    expect(selectDynOptions(q)).toBe(false);
  });

  test('free-text (0 options) does NOT qualify', () => {
    expect(selectDynOptions(question('q', []))).toBe(false);
  });

  test('5+ options does NOT qualify', () => {
    const five = [yesOpt, noOpt, yesOpt, noOpt, yesOpt];
    expect(selectDynOptions(question('q', five))).toBe(false);
  });

  test('an empty label disqualifies even though the push falls back to the value', () => {
    const blankLabel: QuestionOption = { ...yesOpt, label: '' };
    expect(selectDynOptions(question('q', [blankLabel, noOpt]))).toBe(false);
  });

  test('the honest 2-option Yes/No fallback qualifies', () => {
    expect(selectDynOptions(question('q', [yesOpt, noOpt]))).toBe(true);
  });
});

/**
 * #1127 lead decision: an AskUserQuestion is a lock-screen tap only when it
 * is one single-select question (the tap sends the option's label, which the
 * held hook answers as that option's label in `answers`, or refuses when it is
 * also another option's number); every other AskUserQuestion, and every plan
 * approval, gets no actionable category.
 */
describe('pushCategoryFor (#1127)', () => {
  const picks = ['Red', 'Green', 'Blue'].map((label, i) => ({
    value: String(i + 1),
    label,
    isRecommended: i === 0,
    isYes: false,
    isNo: false,
  }));
  function ask(steps: Array<{ multiSelect: boolean }>): Question {
    return {
      ...question('q', picks, 'Color: Which color?'),
      kind: 'multi_question',
      questions: steps.map((s, i) => ({
        text: `Q${i}`,
        multiSelect: s.multiSelect,
        options: picks,
      })),
    };
  }
  const plan: Question = {
    ...question('p', exitPlanModeOptions(), 'Plan ready for review'),
    kind: 'plan_approval',
    detail: '# Plan\n\nWrite `hello.txt`.',
  };

  test('one single-select question: REMI_MULTI with dynamic labels', () => {
    expect(pushCategoryFor(ask([{ multiSelect: false }]))).toBe('REMI_MULTI');
    expect(selectDynOptions(ask([{ multiSelect: false }]))).toBe(true);
  });

  test('one multi-select question: no category, no dynamic buttons', () => {
    expect(pushCategoryFor(ask([{ multiSelect: true }]))).toBeUndefined();
    expect(selectDynOptions(ask([{ multiSelect: true }]))).toBe(false);
  });

  test('two questions: no category, no dynamic buttons', () => {
    const two = ask([{ multiSelect: false }, { multiSelect: false }]);
    expect(pushCategoryFor(two)).toBeUndefined();
    expect(selectDynOptions(two)).toBe(false);
  });

  test('a plan approval is never a lock-screen tap, whatever its options say', () => {
    expect(pushCategoryFor(plan)).toBeUndefined();
    expect(selectDynOptions(plan)).toBe(false);
    // Even unmarked, its approvals are not a one-time "Yes".
    expect(selectPushCategory(exitPlanModeOptions())).toBeUndefined();
    // Marked, three plain picks would still get nothing.
    expect(pushCategoryFor({ ...plan, options: picks })).toBeUndefined();
  });

  test("a plan card's push body is the start of the plan", () => {
    const { title, body } = buildPushText('proj', plan);
    expect(title).toBe('proj: Plan ready for review');
    expect(body).toBe('# Plan Write `hello.txt`.');
    const long = buildPushText('proj', { ...plan, detail: 'x'.repeat(1000) });
    expect(long.body).toHaveLength(200);
  });

  test('a card no phone answer can be applied to gets no category (review S7)', () => {
    const loose = { ...ask([{ multiSelect: false }]), terminalOnly: true };
    expect(pushCategoryFor(loose)).toBeUndefined();
    expect(selectDynOptions(loose)).toBe(false);
  });

  test('every other card keeps its category by meaning', () => {
    expect(pushCategoryFor(question('q', [yesOpt, noOpt]))).toBe('REMI_YN');
    expect(pushCategoryFor(question('q', defaultThreeSet))).toBe('REMI_YNA');
  });
});

describe('buildPushText (#574 issues 3+4)', () => {
  test('title carries session + clean hook ask; body lists the real option labels', () => {
    const { title, body } = buildPushText(
      'my-project',
      question('q', defaultThreeSet, 'Allow Bash: git push origin main'),
    );
    expect(title).toBe('my-project: Allow Bash: git push origin main');
    // Body leads with the ask, then the real labels (not numeric indices).
    expect(body).toBe('Allow Bash: git push origin main\n1. Yes  2. Yes, always  3. No');
  });

  test('regression: a raw collapsed PTY prompt is NEVER emitted as the body', () => {
    // The PTY screen text collapses to a run-together string after ANSI strip
    // ("Doyouwanttoproceed?"); normalization must keep word separators and the
    // dispatcher must never surface that exact garble. Here the hook text is
    // the clean source; even a garbled question.text must be whitespace-safe.
    const { title, body } = buildPushText(
      'agent',
      question('q', defaultThreeSet, 'Do  you\twant\nto   proceed?'),
    );
    // Collapsed whitespace -> single spaces, never the no-space run-together form.
    expect(body).not.toContain('Doyouwanttoproceed');
    expect(title).not.toContain('Doyouwanttoproceed');
    expect(body.startsWith('Do you want to proceed?')).toBe(true);
  });

  test('free-text prompt (no options): body is just the ask, no trailing list', () => {
    const { body } = buildPushText('agent', question('q', [], 'What should I name it?'));
    expect(body).toBe('What should I name it?');
  });

  test('empty question text falls back to a generic ask, never blank', () => {
    const { title, body } = buildPushText('agent', question('q', defaultThreeSet, '   '));
    expect(title).toBe('agent: Allow this action?');
    expect(body.startsWith('Allow this action?')).toBe(true);
  });

  test('a value that is a word, not an index, is not shown: Codex options read as labels (#1178)', () => {
    const option = (
      label: string,
      value: string,
      flags: Partial<QuestionOption>,
    ): QuestionOption => ({
      label,
      value,
      isRecommended: false,
      isYes: false,
      isNo: false,
      ...flags,
    });
    const codex = [
      option('Yes', 'accept', { isYes: true, isRecommended: true }),
      option('No', 'cancel', { isNo: true }),
    ];
    expect(buildPushText('s', question('q', codex, 'Allow Codex to run: touch x')).body).toBe(
      'Allow Codex to run: touch x\nYes  No',
    );
    const session = [
      option('Yes', 'accept', { isYes: true }),
      option("Yes, and don't ask again for this command this session", 'acceptForSession', {
        isYes: true,
      }),
      option('No', 'cancel', { isNo: true }),
    ];
    expect(buildPushText('s', question('q', session, 'Allow Codex to run: touch x')).body).toBe(
      "Allow Codex to run: touch x\nYes  Yes, and don't ask again for this command this session  No",
    );
  });

  test("Claude's bodies are byte-identical: an index, a one-letter or a three-letter value keeps its prefix, a four-letter one does not", () => {
    const opt = (label: string, value: string): QuestionOption => ({
      label,
      value,
      isRecommended: false,
      isYes: false,
      isNo: false,
    });
    const body = (options: QuestionOption[]): string =>
      buildPushText('s', question('q', options, 'Go?')).body;
    expect(body([opt('Yes', '1'), opt('No', '2')])).toBe('Go?\n1. Yes  2. No');
    expect(body([opt('Yes', 'y'), opt('No', 'n'), opt('All', 'a')])).toBe(
      'Go?\ny. Yes  n. No  a. All',
    );
    expect(body([opt('Yes', '10'), opt('Yes', 'yes')])).toBe('Go?\n10. Yes  yes. Yes');
    expect(body([opt('Yes', 'yeah'), opt('No', '2')])).toBe('Go?\nYes  2. No');
  });

  test('option prefix is the actual VALUE, not the positional index (FIX 3C)', () => {
    // y/n options carry non-index values; the prefix must
    // reflect the real value ("y. Yes  n. No") so it stays accurate.
    const ynOpts: QuestionOption[] = [
      { value: 'y', label: 'Yes', isRecommended: true, isYes: true, isNo: false },
      { value: 'n', label: 'No', isRecommended: false, isYes: false, isNo: true },
    ];
    const { body } = buildPushText('agent', question('q', ynOpts, 'Continue?'));
    expect(body).toBe('Continue?\ny. Yes  n. No');
  });

  // #628's summary came from the auto-approve LLM (removed, #1125). A question
  // that still carries one (an older payload) is pushed with its own text.
  test('ignores the deprecated summary and pushes the question text', () => {
    const q: Question = {
      id: 'q' as UUID,
      text: 'Allow Bash: git push --force origin main',
      options: defaultThreeSet,
      allowsFreeText: false,
      isAnswered: false,
      summary: 'Force-push to main?',
    };
    const { title, body } = buildPushText('proj', q);
    expect(title).toBe('proj: Allow Bash: git push --force origin main');
    expect(body).not.toContain('Force-push to main?');
    expect(body).toContain('1. Yes  2. Yes, always  3. No');
  });

  // #626: a multi-question AskUserQuestion summarizes its SCOPE on the lock screen.
  test('multi-question summarizes the topics instead of one option list', () => {
    const q: Question = {
      id: 'q' as UUID,
      text: 'Collab PI: Who is the PI?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        { header: 'Collab PI', text: 'Who is the PI?', multiSelect: false, options: [] },
        { header: 'Software focus', text: 'Which tools?', multiSelect: true, options: [] },
        { header: 'Scaffold', text: 'Scaffold now?', multiSelect: false, options: [] },
      ],
    };
    const { title, body } = buildPushText('proj', q);
    expect(title).toBe('proj: 3 questions');
    expect(body).toBe('1. Collab PI\n2. Software focus\n3. Scaffold');
  });

  test('single-question AskUserQuestion still uses the normal option-list body', () => {
    const q: Question = {
      id: 'q' as UUID,
      text: 'DB: Which database?',
      options: [
        { value: '1', label: 'Postgres', isRecommended: true, isYes: false, isNo: false },
        { value: '2', label: 'SQLite', isRecommended: false, isYes: false, isNo: false },
      ],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        {
          header: 'DB',
          text: 'Which database?',
          multiSelect: false,
          options: [
            { value: '1', label: 'Postgres', isRecommended: true, isYes: false, isNo: false },
            { value: '2', label: 'SQLite', isRecommended: false, isYes: false, isNo: false },
          ],
        },
      ],
    };
    const { title, body } = buildPushText('proj', q);
    expect(title).toBe('proj: DB: Which database?');
    expect(body).toBe('DB: Which database?\n1. Postgres  2. SQLite');
  });
});

describe('NotificationDispatcher.maybePush', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  let pushed: Array<{ url: string | undefined; token: string; opts: Record<string, unknown> }>;
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;

  const pushFn: PushFn = async (url, token, opts) => {
    pushed.push({ url, token, opts: opts as unknown as Record<string, unknown> });
  };

  function register(active: boolean): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    if (active) registry.attachConnection(SID, 'c0000000-0000-0000-0000-000000000000' as UUID);
  }

  function make(): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn,
      },
      SID,
    );
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    pushed = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('pushes to every registered device when no client is attached', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    deviceTokens.set('b', { token: 'b', platform: 'ios', registeredAt: 2, connectionId: SID });

    make().maybePush(SID, question('q1', [yesOpt, noOpt]));

    expect(pushed.map((p) => p.token).sort()).toEqual(['a', 'b']);
    // The dispatcher forwards the raw signaling URL; sendPushTrigger does the
    // wss->https normalization downstream.
    expect(pushed[0]?.url).toBe('ws://x');
    expect(pushed[0]?.opts['category']).toBe('REMI_YN');
    // #574: options carry the human-readable LABELS for display, not the
    // numeric values; answer routing resolves a label back to the option.
    expect(pushed[0]?.opts['options']).toEqual(['Yes', 'No']);
  });

  test('pushes registered devices even when a client is attached', () => {
    register(true);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    make().maybePush(SID, question('q1', [yesOpt, noOpt]));

    expect(pushed).toHaveLength(1);
  });

  test('does NOT push when no devices are registered', () => {
    register(false);
    make().maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(pushed).toHaveLength(0);
  });

  test('dedup: a second identical prompt is suppressed; resetDedup re-allows', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    const d = make();

    d.maybePush(SID, question('q1', [yesOpt, noOpt]));
    d.maybePush(SID, question('q2', [yesOpt, noOpt])); // same shape -> suppressed
    expect(pushed).toHaveLength(1);

    d.resetDedup(); // prompt cycle ended (status left 'waiting')
    d.maybePush(SID, question('q3', [yesOpt, noOpt]));
    expect(pushed).toHaveLength(2);
  });

  test('sends option LABELS for display, not numeric values (#574 issue 4)', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    make().maybePush(SID, question('q1', defaultThreeSet, 'Allow Bash: git push'));

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.opts['options']).toEqual(['Yes', 'Yes, always', 'No']);
    expect(pushed[0]?.opts['category']).toBe('REMI_YNA');
  });

  // #719: the NSE dynamic-category hint rides alongside the static category.
  test('carries dynOptions:true for a qualifying 2-4 option question', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    make().maybePush(SID, question('q1', [yesOpt, noOpt], 'Allow Bash: git push'));

    expect(pushed[0]?.opts['dynOptions']).toBe(true);
    expect(pushed[0]?.opts['category']).toBe('REMI_YN'); // static fallback unchanged
  });

  test('#1134 review: a REMI_YNA card is sent with its static category and no dynOptions', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    make().maybePush(SID, question('q1', defaultThreeSet, 'Allow Bash: git push'));

    expect(pushed[0]?.opts['category']).toBe('REMI_YNA');
    expect(pushed[0]?.opts['dynOptions']).toBeUndefined();
  });

  test('a REMI_YNA card whose rule was truncated gets no legacy category', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    const cut: QuestionOption = {
      ...yesAlwaysOpt,
      label: 'Yes, allow npm run build && curl -s https://example.com/... for this session',
    };
    const q = question('q1', [defaultThreeSet[0] as QuestionOption, cut, noOpt], 'Allow Bash?');
    expect(pushCategoryFor(q)).toBe('REMI_YNA');
    expect(legacyPushCategoryFor(q)).toBeUndefined();

    make().maybePush(SID, q);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.opts['category']).toBeUndefined();
    expect(pushed[0]?.opts['dynOptions']).toBeUndefined();
  });

  test('a REMI_YNA card with a complete rule containing "..." keeps its legacy category', () => {
    const whole: QuestionOption = {
      ...yesAlwaysOpt,
      label: 'Yes, allow Bash(git diff main...HEAD) for this session',
    };
    const q = question('q1', [defaultThreeSet[0] as QuestionOption, whole, noOpt]);
    expect(legacyPushCategoryFor(q)).toBe('REMI_YNA');
  });

  test('omits dynOptions for a multi-sub-question AskUserQuestion form', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    const mq: Question = {
      id: 'q1' as UUID,
      text: 'Collab PI: Who is the PI?',
      options: [
        { value: '1', label: 'Scott', isRecommended: true, isYes: false, isNo: false },
        { value: '2', label: 'Arnaud', isRecommended: false, isYes: false, isNo: false },
      ],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        { header: 'Collab PI', text: 'Who is the PI?', multiSelect: false, options: [] },
        { header: 'Software focus', text: 'Which tools?', multiSelect: true, options: [] },
      ],
    };
    make().maybePush(SID, mq);

    expect(pushed[0]?.opts['dynOptions']).toBeUndefined();
  });

  // #626: an AskUserQuestion must NOT get a category (REMI_YN/YNA would
  // mislabel arbitrary picks as Yes/No); the lock screen opens the app.
  test('multi-question (AskUserQuestion) pushes with NO category', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    const mq: Question = {
      id: 'q1' as UUID,
      text: 'Collab PI: Who is the PI?',
      // Three picks would otherwise get REMI_MULTI; the kind guard gives none.
      options: [
        { value: '1', label: 'Scott', isRecommended: true, isYes: false, isNo: false },
        { value: '2', label: 'Arnaud', isRecommended: false, isYes: false, isNo: false },
        { value: '3', label: 'Other', isRecommended: false, isYes: false, isNo: false },
      ],
      allowsFreeText: false,
      isAnswered: false,
      kind: 'multi_question',
      questions: [
        {
          header: 'Collab PI',
          text: 'Who is the PI?',
          multiSelect: false,
          options: [],
        },
        { header: 'Software focus', text: 'Which tools?', multiSelect: true, options: [] },
      ],
    };
    make().maybePush(SID, mq);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.opts['category']).toBeUndefined();
    expect(pushed[0]?.opts['title']).toContain('2 questions');
    expect(pushed[0]?.opts['body']).toBe('1. Collab PI\n2. Software focus');
  });

  test('a plan approval pushes with no category and no dynamic buttons (#1127)', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    make().maybePush(SID, {
      ...question('q-plan', exitPlanModeOptions(), 'Plan ready for review'),
      kind: 'plan_approval',
      detail: '# Plan',
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.opts['category']).toBeUndefined();
    expect(pushed[0]?.opts['dynOptions']).toBeUndefined();
    expect(pushed[0]?.opts['body']).toBe('# Plan');
  });

  test('body shows the ask + real labels and is never the collapsed PTY garble (#574 issue 3)', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    // A garbled PTY-derived text must not surface run-together on the wire.
    make().maybePush(SID, question('q1', defaultThreeSet, 'Do  you\twant to proceed?'));

    expect(pushed).toHaveLength(1);
    const body = pushed[0]?.opts['body'] as string;
    expect(body).not.toContain('Doyouwanttoproceed');
    expect(body).toContain('1. Yes  2. Yes, always  3. No');
  });

  test('falls back to the option value when a label is empty', () => {
    register(false);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });

    const blankLabel: QuestionOption = { ...yesOpt, label: '' };
    make().maybePush(SID, question('q1', [blankLabel, noOpt]));

    expect(pushed[0]?.opts['options']).toEqual(['y', 'No']);
  });
});

describe('NotificationDispatcher.dismiss (#585 P7)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  let pushed: Array<{ token: string; opts: Record<string, unknown> }>;
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;
  const QID = 'q0000000-0000-0000-0000-000000000000' as UUID;

  const pushFn: PushFn = async (_url, token, opts) => {
    pushed.push({ token, opts: opts as unknown as Record<string, unknown> });
  };

  function make(): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn,
      },
      SID,
    );
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    pushed = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('fires a dismiss push (dismiss flag + questionId) to every device', () => {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    // Attach a client: dismiss must STILL fire — the card may
    // be on another device's lock screen.
    registry.attachConnection(SID, 'c0000000-0000-0000-0000-000000000000' as UUID);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    deviceTokens.set('b', { token: 'b', platform: 'ios', registeredAt: 2, connectionId: SID });

    make().dismiss(SID, QID);

    expect(pushed.map((p) => p.token).sort()).toEqual(['a', 'b']);
    expect(pushed[0]?.opts['dismiss']).toBe(true);
    expect(pushed[0]?.opts['questionId']).toBe(QID);
  });

  test('no-op when no device tokens are registered', () => {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    make().dismiss(SID, QID);
    expect(pushed).toHaveLength(0);
  });

  /** Poll until `cond` holds — dismiss() is fire-and-forget, so retry/prune
   *  effects land asynchronously (after the 400ms backoff sleep). */
  async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  function makeWith(fn: PushFn, pruneToken?: (token: string) => void): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: fn,
        ...(pruneToken ? { pruneToken } : {}),
      },
      SID,
    );
  }

  test('#723: a rate-limited (429) dismissal is retried with backoff, then succeeds', async () => {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    let calls = 0;
    const flaky: PushFn = async () => {
      calls++;
      if (calls === 1) {
        throw new LegacyPushError('LEGACY_PUSH_REJECTED', 429);
      }
    };
    makeWith(flaky).dismiss(SID, QID);
    await waitUntil(() => calls === 2);
    expect(calls).toBe(2);
  });

  test('#723: a permanently dead token on a dismissal is pruned (self-heal)', async () => {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    deviceTokens.set('a', { token: 'a', platform: 'ios', registeredAt: 1, connectionId: SID });
    const prunedTokens: string[] = [];
    let calls = 0;
    const dead: PushFn = async () => {
      calls++;
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    makeWith(dead, (t) => prunedTokens.push(t)).dismiss(SID, QID);
    await waitUntil(() => prunedTokens.length === 1);
    expect(prunedTokens).toEqual(['a']);
    expect(calls).toBe(1); // permanent rejection: no retry before pruning
  });
});

describe('NotificationDispatcher delivery outcome (#603 Phase 1)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;

  function register(active: boolean): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    if (active) registry.attachConnection(SID, 'c0000000-0000-0000-0000-000000000000' as UUID);
  }

  function make(pushFn: PushFn): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn,
      },
      SID,
    );
  }

  const okPush: PushFn = async () => {};
  const addToken = (t: string): void => {
    deviceTokens.set(t, { token: t, platform: 'ios', registeredAt: 1, connectionId: SID });
  };

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('pushed when a client is attached and a registered recipient accepts', async () => {
    register(true);
    addToken('a');
    expect(await make(okPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('pushed');
  });

  test('no_channel when there is no client and no device token', async () => {
    register(false);
    expect(await make(okPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('no_channel');
  });

  test('pushed when a device accepts', async () => {
    register(false);
    addToken('a');
    const d = make(okPush);
    const q = question('q1', [yesOpt, noOpt]);
    expect(await d.maybePush(SID, q)).toBe('pushed');
  });

  test('deduped when a second identical prompt is suppressed', async () => {
    register(false);
    addToken('a');
    const d = make(okPush);
    expect(await d.maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('pushed');
    expect(await d.maybePush(SID, question('q2', [yesOpt, noOpt]))).toBe('deduped');
  });

  test('failed when the only device push fails', async () => {
    register(false);
    addToken('a');
    const failPush: PushFn = async () => {
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    expect(await make(failPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('failed');
  });

  test('a permanent BadDeviceToken (502) is NOT retried', async () => {
    register(false);
    addToken('a');
    let calls = 0;
    const failPush: PushFn = async () => {
      calls++;
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    expect(await make(failPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('failed');
    expect(calls).toBe(1);
  });

  test('a transient 429 is retried with backoff, then succeeds -> pushed', async () => {
    register(false);
    addToken('a');
    let calls = 0;
    const flakyPush: PushFn = async () => {
      calls++;
      if (calls === 1) throw new LegacyPushError('LEGACY_PUSH_REJECTED', 429);
    };
    expect(await make(flakyPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('pushed');
    expect(calls).toBe(2);
  });

  test('a retriable error exhausts MAX_PUSH_RETRIES (3 attempts) then -> failed', async () => {
    register(false);
    addToken('a');
    let calls = 0;
    const always429: PushFn = async () => {
      calls++;
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 429);
    };
    expect(await make(always429).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('failed');
    expect(calls).toBe(3); // 1 initial + MAX_PUSH_RETRIES (2)
  });

  test('multi-token: one dead token + one live token still resolves pushed (the 2-token case)', async () => {
    register(false);
    addToken('dead');
    addToken('live');
    const mixedPush: PushFn = async (_url, token) => {
      if (token === 'dead') {
        throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
      }
    };
    expect(await make(mixedPush).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('pushed');
  });

  test('multi-token: every token failing resolves failed', async () => {
    register(false);
    addToken('a');
    addToken('b');
    const allFail: PushFn = async () => {
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    expect(await make(allFail).maybePush(SID, question('q1', [yesOpt, noOpt]))).toBe('failed');
  });
});

describe('NotificationDispatcher held escalation (#603 Phase 3)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  let pushed: string[];
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;

  function register(active: boolean): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    if (active) registry.attachConnection(SID, 'c0000000-0000-0000-0000-000000000000' as UUID);
  }

  const capturePush: PushFn = async (_url, token) => {
    pushed.push(token);
  };
  function make(): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: capturePush,
      },
      SID,
    );
  }
  const addToken = (t: string): void => {
    deviceTokens.set(t, { token: t, platform: 'ios', registeredAt: 1, connectionId: SID });
  };

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    pushed = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('a held escalation pushes to the lock screen EVEN when a client is attached', async () => {
    register(true); // client attached
    addToken('a');
    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true });
    // Pushed despite the attached client (it may be backgrounded), and the
    // outcome gates on the PUSH result, not the socket -> 'pushed'.
    expect(pushed).toEqual(['a']);
    expect(outcome).toBe('pushed');
  });

  test('a held escalation with an attached client whose push FAILS reports failed (no false in_app)', async () => {
    register(true); // client attached, but...
    addToken('a');
    const failPush: PushFn = async () => {
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    const d = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: failPush,
      },
      SID,
    );
    // The attached client may be backgrounded, so a dead token must NOT mask as
    // in_app — it reports failed (#603 Phase 3; the caller that held a hook on
    // this outcome was removed in #1125, the outcome stays honest).
    expect(await d.maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true })).toBe('failed');
  });

  test('a non-held push with a client attached still reaches registered devices', async () => {
    register(true);
    addToken('a');
    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(pushed).toEqual(['a']);
    expect(outcome).toBe('pushed');
  });

  test('a held escalation bypasses dedup: a second identical held push still fires', async () => {
    register(false);
    addToken('a');
    const d = make();
    await d.maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true });
    await d.maybePush(SID, question('q2', [yesOpt, noOpt]), { held: true }); // same shape
    expect(pushed).toEqual(['a', 'a']); // both fired — not deduped
  });

  test('a held escalation with no client and no token is no_channel (no false confirm)', async () => {
    register(false);
    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true });
    expect(pushed).toEqual([]);
    expect(outcome).toBe('no_channel');
  });
});

describe('isRetriablePushError (#603 Phase 1, #1200)', () => {
  const rejected = (status: number, tokenInvalid = false) =>
    new LegacyPushError('LEGACY_PUSH_REJECTED', status, tokenInvalid);

  test('a permanent token rejection is NOT retriable, even wrapped as a 502', () => {
    expect(isRetriablePushError(rejected(502, true))).toBe(false);
    expect(isRetriablePushError(rejected(410, true))).toBe(false);
  });

  test('a 429 or any 5xx the Worker did not mark as a dead token is retriable', () => {
    expect(isRetriablePushError(rejected(429))).toBe(true);
    expect(isRetriablePushError(rejected(502))).toBe(true);
    expect(isRetriablePushError(rejected(503))).toBe(true);
    expect(isRetriablePushError(rejected(500))).toBe(true);
  });

  test('an uncertain send (the response was lost) is not retried: a repeat could deliver twice', () => {
    expect(isRetriablePushError(new LegacyPushError('LEGACY_PUSH_UNCERTAIN'))).toBe(false);
  });

  test('policy refusals are not transient', () => {
    for (const code of [
      'LEGACY_PUSH_DISABLED',
      'LEGACY_PUSH_SECRET_REQUIRED',
      'LEGACY_PUSH_NOT_ELIGIBLE',
      'LEGACY_PUSH_INVALID_URL',
      'LEGACY_PUSH_INVALID_CONTENT',
    ] as const)
      expect(isRetriablePushError(new LegacyPushError(code))).toBe(false);
  });

  test('a 4xx is not retriable', () => {
    expect(isRetriablePushError(rejected(401))).toBe(false);
    expect(isRetriablePushError(rejected(400))).toBe(false);
  });

  test('only what the sender throws counts: a message that merely looks like one does not', () => {
    expect(isRetriablePushError(new Error('Push trigger failed: 429 rate limited'))).toBe(false);
    expect(isRetriablePushError(new TypeError('Failed to fetch'))).toBe(false);
  });
});

describe('NotificationDispatcher token pruning (#603 Phase 6)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  let pruned: string[];
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;

  function register(): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
  }
  function make(pushFn: PushFn): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn,
        pruneToken: (t) => pruned.push(t),
      },
      SID,
    );
  }
  const addToken = (t: string): void => {
    deviceTokens.set(t, { token: t, platform: 'ios', registeredAt: 1, connectionId: SID });
  };

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    pruned = [];
    configureLogger({ writeLog: () => {} });
  });
  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('a BadDeviceToken push prunes the dead token', async () => {
    register();
    addToken('dead');
    const fail: PushFn = async () => {
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true);
    };
    await make(fail).maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(pruned).toEqual(['dead']);
  });

  // (A transient 429/5xx classifies as not-token-invalid -> no prune; covered
  // instantly by the 401 case below + the isTokenInvalidError unit tests, so the
  // slow real-backoff 429 path is not re-tested here.)
  test('a 401 (non-token) failure does NOT prune the token', async () => {
    register();
    addToken('t');
    const fail: PushFn = async () => {
      throw new LegacyPushError('LEGACY_PUSH_REJECTED', 401);
    };
    await make(fail).maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(pruned).toEqual([]);
  });
});

describe('NotificationDispatcher.refreshDeviceTokens (#690)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;

  function register(): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    configureLogger({ writeLog: () => {} });
  });
  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('is called before every push decision when wired', async () => {
    register();
    deviceTokens.set('tok', { token: 'tok', platform: 'ios', registeredAt: 1, connectionId: SID });
    let calls = 0;
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: async () => {},
        refreshDeviceTokens: () => {
          calls++;
        },
      },
      SID,
    );
    await dispatcher.maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(calls).toBe(1);
  });

  test('a sibling-recorded removal picked up by refreshDeviceTokens drops the push channel', async () => {
    register();
    deviceTokens.set('tok', { token: 'tok', platform: 'ios', registeredAt: 1, connectionId: SID });
    let pushed = false;
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: async () => {
          pushed = true;
        },
        // Simulates DeviceTokenStore.refreshFromDisk() finding a sibling
        // daemon's tombstone for this token and dropping it from the SAME
        // shared map the dispatcher reads.
        refreshDeviceTokens: () => {
          deviceTokens.delete('tok');
        },
      },
      SID,
    );
    const outcome = await dispatcher.maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(outcome).toBe('no_channel');
    expect(pushed).toBe(false);
  });

  test('absent refreshDeviceTokens is a no-op (backward compatible)', async () => {
    register();
    deviceTokens.set('tok', { token: 'tok', platform: 'ios', registeredAt: 1, connectionId: SID });
    let pushed = false;
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn: async () => {
          pushed = true;
        },
      },
      SID,
    );
    const outcome = await dispatcher.maybePush(SID, question('q1', [yesOpt, noOpt]));
    expect(outcome).toBe('pushed');
    expect(pushed).toBe(true);
  });
});

describe('isTokenInvalidError (#603 Phase 6, #1200)', () => {
  test('matches the Worker structured tokenInvalid verdict the sender keeps', () => {
    expect(isTokenInvalidError(new LegacyPushError('LEGACY_PUSH_REJECTED', 502, true))).toBe(true);
  });

  test('does NOT match transient, auth, uncertain or look-alike errors', () => {
    expect(isTokenInvalidError(new LegacyPushError('LEGACY_PUSH_REJECTED', 429))).toBe(false);
    expect(isTokenInvalidError(new LegacyPushError('LEGACY_PUSH_REJECTED', 401))).toBe(false);
    expect(isTokenInvalidError(new LegacyPushError('LEGACY_PUSH_REJECTED', 503))).toBe(false);
    expect(isTokenInvalidError(new LegacyPushError('LEGACY_PUSH_UNCERTAIN'))).toBe(false);
    expect(isTokenInvalidError(new Error('502 {"error":"x","tokenInvalid":true}'))).toBe(false);
    expect(isTokenInvalidError(new Error('APNS 400: BadDeviceToken'))).toBe(false);
  });
});

describe('NotificationDispatcher per-device push preferences (#968)', () => {
  let registry: SessionRegistry;
  let deviceTokens: Map<string, DeviceTokenEntry>;
  let pushed: Array<{ token: string; opts: Record<string, unknown> }>;
  const SID = 's0000000-0000-0000-0000-000000000000' as UUID;
  const CID = 'c0000000-0000-0000-0000-000000000000' as UUID;
  const QID = 'q0000000-0000-0000-0000-000000000000' as UUID;

  const pushFn: PushFn = async (_url, token, opts) => {
    pushed.push({ token, opts: opts as unknown as Record<string, unknown> });
  };

  function make(): NotificationDispatcher {
    return new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl: 'ws://x',
          legacyEnabled: true,
          pushSecret: 'owned-test-secret',
        }),
        getPrimarySessionId: () => null,
        pushFn,
      },
      SID,
    );
  }

  function register(attach: boolean): void {
    registry.registerSession(SID, '/d', fakePTY(), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    if (attach) registry.attachConnection(SID, CID);
  }

  function token(
    name: string,
    prefs?: {
      questions: boolean;
      turnComplete: boolean;
      harnessDenied?: boolean;
      turnFailed?: boolean;
    },
  ): DeviceTokenEntry {
    return {
      token: name,
      platform: 'ios',
      registeredAt: 1,
      connectionId: SID,
      ...(prefs !== undefined && {
        pushPrefs: { harnessDenied: true, turnFailed: true, ...prefs },
      }),
    };
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    deviceTokens = new Map();
    pushed = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('maybePush skips a device that muted questions and pushes the others', async () => {
    register(false);
    deviceTokens.set('muted', token('muted', { questions: false, turnComplete: true }));
    deviceTokens.set('wants', token('wants', { questions: true, turnComplete: true }));

    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]));

    expect(pushed.map((p) => p.token)).toEqual(['wants']);
    expect(outcome).toBe('pushed');
  });

  test('a legacy entry with no stored preferences still receives question pushes', async () => {
    register(false);
    deviceTokens.set('legacy', token('legacy'));

    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]));

    expect(pushed.map((p) => p.token)).toEqual(['legacy']);
    expect(outcome).toBe('pushed');
  });

  test('every device muted + no client attached reports no_channel, not pushed', async () => {
    // Reporting `pushed` for a fan-out of zero would claim a card reached a
    // lock screen it never appears on; `no_channel` is the honest outcome.
    register(false);
    deviceTokens.set('a', token('a', { questions: false, turnComplete: true }));
    deviceTokens.set('b', token('b', { questions: false, turnComplete: false }));

    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true });

    expect(pushed).toHaveLength(0);
    expect(outcome).toBe('no_channel');
  });

  test('every device muted WITH a client attached still reports in_app', async () => {
    // The user is reachable over the socket; only the push channel is gone.
    register(true);
    deviceTokens.set('a', token('a', { questions: false, turnComplete: true }));

    const outcome = await make().maybePush(SID, question('q1', [yesOpt, noOpt]), { held: true });

    expect(pushed).toHaveLength(0);
    expect(outcome).toBe('in_app');
  });

  test('question pushes carry kind=question', async () => {
    register(false);
    deviceTokens.set('a', token('a'));

    await make().maybePush(SID, question('q1', [yesOpt, noOpt]));

    expect(pushed[0]?.opts['kind']).toBe('question');
  });

  test('dismiss still reaches a device that muted BOTH classes', () => {
    // Muting must never strand an already-delivered card on the lock screen of
    // the very device that asked for less noise.
    register(false);
    deviceTokens.set('muted', token('muted', { questions: false, turnComplete: false }));

    make().dismiss(SID, QID);

    expect(pushed.map((p) => p.token)).toEqual(['muted']);
    expect(pushed[0]?.opts['dismiss']).toBe(true);
    expect(pushed[0]?.opts['kind']).toBe('dismiss');
  });

  test('a terminal notice (#1126) is never a card: no category or options, its own collapse key, sent even when attached', async () => {
    register(true);
    deviceTokens.set('muted', token('muted', { questions: false, turnComplete: true }));
    deviceTokens.set('wants', token('wants', { questions: true, turnComplete: true }));

    make().pushTerminalNotice(SID, question(QID, [yesOpt, noOpt]), 'hold_deadline');
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Filtered as a question push; delivered despite the attached client.
    expect(pushed.map((p) => p.token)).toEqual(['wants']);
    const opts = pushed[0]?.opts ?? {};
    expect(opts['category']).toBeUndefined();
    expect(opts['options']).toBeUndefined();
    expect(opts['dynOptions']).toBeUndefined();
    expect(opts['kind']).toBe('question');
    expect(opts['questionId']).toBe(terminalNoticeId(QID));
    expect(opts['questionId']).not.toBe(QID);
    expect(String(opts['title'])).toContain('answer in the terminal');
  });

  test('a deadline notice in a session with no terminal names remi attach', async () => {
    register(false);
    deviceTokens.set('a', token('a'));
    make().pushTerminalNotice(SID, question(QID, [yesOpt, noOpt]), 'hold_deadline_no_terminal');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(String(pushed[0]?.opts['title'])).toContain('remi attach');
    expect(String(pushed[0]?.opts['body'])).toContain('remi attach');
  });

  test('a released-early notice says the prompt was handed back, never that the phone ran out of time', async () => {
    register(false);
    deviceTokens.set('a', token('a'));
    make().pushTerminalNotice(SID, question(QID, [yesOpt, noOpt]), 'released');
    make().pushTerminalNotice(SID, question(QID, [yesOpt, noOpt]), 'released_no_terminal');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(String(pushed[0]?.opts['title'])).toContain('answer in the terminal');
    expect(String(pushed[0]?.opts['body'])).toStartWith(
      'This prompt was handed back to the terminal; if it is still open, answer it in the terminal:',
    );
    expect(String(pushed[1]?.opts['title'])).toContain('remi attach');
    expect(String(pushed[1]?.opts['body'])).toStartWith(
      'This prompt was handed back to the terminal; if it is still open, reach it with remi attach:',
    );
    for (const p of pushed) expect(String(p.opts['body'])).not.toContain('in time');
  });

  test('dismissTerminalNotice clears the notice by its own key, never the card', () => {
    register(false);
    deviceTokens.set('a', token('a', { questions: false, turnComplete: false }));
    make().dismissTerminalNotice(SID, QID);
    expect(pushed[0]?.opts['questionId']).toBe(terminalNoticeId(QID));
    expect(pushed[0]?.opts['dismiss']).toBe(true);
  });
});
