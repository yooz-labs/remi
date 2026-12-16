import { describe, expect, it } from 'bun:test';
import type { AgentStatus, Question } from '@remi/shared';
import { escapeUnsafeText } from '@remi/shared';
import {
  HookEventBridge,
  optionsFromSuggestions,
  standingGrantFor,
} from '../../src/hooks/hook-event-bridge.ts';
import type {
  ElicitationHookInput,
  NotificationHookInput,
  PermissionRequestHookInput,
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  PreToolUseHookInput,
  SessionEndHookInput,
  StopFailureHookInput,
  StopHookInput,
  SubagentStartHookInput,
  SubagentStopHookInput,
} from '../../src/hooks/hook-types.ts';

function makeCommon() {
  return {
    session_id: 'test-session',
    transcript_path: '/tmp/test.jsonl',
    cwd: '/tmp/project',
    permission_mode: 'default',
  };
}

describe('HookEventBridge', () => {
  function createBridge() {
    const statuses: Array<{ status: AgentStatus; context?: string }> = [];
    const questions: Question[] = [];
    const turnFailures: StopFailureHookInput[] = [];

    const bridge = new HookEventBridge('session-1' as import('@remi/shared').UUID, {
      onStatusChange: (status, context) => {
        if (context !== undefined) {
          statuses.push({ status, context });
        } else {
          statuses.push({ status });
        }
      },
      onQuestion: (q) => {
        questions.push(q);
        return undefined;
      },
      onTurnFailed: (input) => {
        turnFailures.push(input);
      },
    });

    return { bridge, statuses, questions, turnFailures };
  }

  it('maps PreToolUse to executing status with tool name', () => {
    const { bridge, statuses } = createBridge();

    bridge.handlePreToolUse({
      ...makeCommon(),
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    } as PreToolUseHookInput);

    expect(statuses).toEqual([{ status: 'executing', context: 'Bash' }]);
  });

  it('maps PostToolUse to thinking status', () => {
    const { bridge, statuses } = createBridge();

    bridge.handlePostToolUse({
      ...makeCommon(),
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: {},
      tool_response: 'ok',
    } as PostToolUseHookInput);

    expect(statuses).toEqual([{ status: 'thinking' }]);
  });

  it('Notification(permission_prompt) sets waiting status but no longer synthesizes a question (#890, Q5)', () => {
    const { bridge, statuses, questions } = createBridge();

    bridge.handleNotification({
      ...makeCommon(),
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    } as NotificationHookInput);

    expect(statuses).toEqual([{ status: 'waiting' }]);
    // #890/Q5: the generic Yes/No-fallback Question this event used to
    // synthesize is DELETED -- a capture corpus (4244 events / 5 sessions /
    // one day) found the stash it fed always superseded by a richer paired
    // PermissionRequest (68/68 paired, 0 unpaired). See handleNotification's
    // own comment for the full argument.
    expect(questions.length).toBe(0);
  });

  it('maps Notification(idle_prompt) to idle status', () => {
    const { bridge, statuses, questions } = createBridge();

    bridge.handleNotification({
      ...makeCommon(),
      hook_event_name: 'Notification',
      notification_type: 'idle_prompt',
      message: '',
    } as NotificationHookInput);

    expect(statuses).toEqual([{ status: 'idle' }]);
    expect(questions.length).toBe(0);
  });

  it('maps Stop to idle status', () => {
    const { bridge, statuses } = createBridge();

    bridge.handleStop({
      ...makeCommon(),
      hook_event_name: 'Stop',
      stop_hook_active: false,
    } as StopHookInput);

    expect(statuses).toEqual([{ status: 'idle' }]);
  });

  it('an empty-message standalone Notification(permission_prompt) still only sets status (#890, Q5)', () => {
    const { bridge, statuses, questions } = createBridge();

    bridge.handleNotification({
      ...makeCommon(),
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: '',
    } as NotificationHookInput);

    expect(statuses).toEqual([{ status: 'waiting' }]);
    expect(questions.length).toBe(0);
  });

  it('hookHandlers returns handlers that delegate to bridge methods', () => {
    const { bridge, statuses } = createBridge();
    const handlers = bridge.hookHandlers();

    handlers.onPreToolUse?.({
      ...makeCommon(),
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {},
    } as PreToolUseHookInput);

    expect(statuses).toEqual([{ status: 'executing', context: 'Edit' }]);
  });

  it('maps a legacy all-binary string set to Yes/No: "Always" names no grant to echo (#1126)', () => {
    const { bridge, statuses, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Edit',
      tool_input: {},
      permission_suggestions: ['Yes', 'Always', 'No'],
    } as PermissionRequestHookInput);

    expect(statuses).toEqual([{ status: 'waiting' }]);
    expect(questions.length).toBe(1);
    expect(questions[0]?.options.map((o) => [o.label, o.isYes, o.isNo, o.isRecommended])).toEqual([
      ['Yes', true, false, true],
      ['No', false, true, false],
    ]);
  });

  it('a multi-choice string set (not all yes/no) keeps its labels as picks', () => {
    const { bridge, questions } = createBridge();
    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Custom',
      tool_input: {},
      permission_suggestions: ['Continue', 'Skip', 'Abort'],
    } as PermissionRequestHookInput);
    expect(questions[0]?.options.map((o) => o.label)).toEqual(['Continue', 'Skip', 'Abort']);
  });

  // #626: the bridge must THREAD the structured AskUserQuestion fields onto the
  // emitted Question (extractToolQuestion proves the shape; this proves wiring).
  it('threads the structured AskUserQuestion fields onto the emitted Question', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          {
            question: 'Who is the PI?',
            header: 'Collab PI',
            multiSelect: false,
            options: [{ label: 'Scott', description: 'EEGLAB founder' }],
          },
          {
            question: 'Which tools?',
            header: 'Software focus',
            multiSelect: true,
            options: [{ label: 'EEGLAB', description: 'plugins' }],
          },
        ],
      },
    } as PermissionRequestHookInput);

    expect(questions.length).toBe(1);
    const q = questions[0];
    expect(q?.kind).toBe('multi_question');
    expect(q?.submitLabel).toBe('Submit');
    expect(q?.questions).toHaveLength(2);
    expect(q?.questions?.[0]?.header).toBe('Collab PI');
    expect(q?.questions?.[0]?.options[0]?.description).toBe('EEGLAB founder');
    expect(q?.questions?.[1]?.multiSelect).toBe(true);
    // Back-compat flat fields still mirror questions[0].
    expect(q?.text).toBe('Collab PI: Who is the PI?');
    expect(q?.options[0]?.label).toBe('Scott');
  });

  it('does NOT set kind/questions on a plain (non-AskUserQuestion) permission', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
    } as PermissionRequestHookInput);

    expect(questions.length).toBe(1);
    expect(questions[0]?.kind).toBeUndefined();
    expect(questions[0]?.questions).toBeUndefined();
    expect(questions[0]?.submitLabel).toBeUndefined();
  });

  it('emits none of the deprecated auto-approve fields (#1125)', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'git push origin main' },
    } as PermissionRequestHookInput);

    expect(questions[0]?.summary).toBeUndefined();
    expect(questions[0]?.precedentSignature).toBeUndefined();
    expect(questions[0]?.options.some((o) => o.sessionGrant !== undefined)).toBe(false);
  });

  // Inputs with NO usable suggestion of either shape (fewer than 2 string
  // labels AND no structured entry this card can render as a one-tap "yes")
  // must fall back to the honest Yes/No 2-set (#718) so the iOS card always
  // renders something the user can act on, without fabricating a 3rd option
  // the daemon has no way to actually persist.
  const fallbackCases: Array<[string, unknown]> = [
    ['all non-string, non-suggestion entries', [null, 42, { label: 'Yes' }]],
    ['single valid string element (< 2 strings)', ['Yes']],
    ['empty array', []],
    ['string passed directly (not an array)', 'Yes'],
    ['number passed directly (not an array)', 7],
    ['array-like object', { 0: 'Yes', 1: 'No', length: 2 }],
    ['addDirectories with no directories field', [{ type: 'addDirectories' }]],
    ['setMode with no mode field', [{ type: 'setMode' }]],
    ['addRules with behavior "ask" (not a yes-variant)', [{ type: 'addRules', behavior: 'ask' }]],
    [
      'only unusable types (removeRules, unknown)',
      [{ type: 'removeRules' }, { type: 'someFutureType' }],
    ],
  ];
  for (const [label, value] of fallbackCases) {
    it(`PermissionRequest falls back to the honest Yes/No 2-set: ${label}`, () => {
      const { bridge, statuses, questions } = createBridge();

      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Edit',
        tool_input: {},
        permission_suggestions: value as unknown as string[],
      } as PermissionRequestHookInput);

      expect(statuses).toEqual([{ status: 'waiting' }]);
      expect(questions.length).toBe(1);
      expect(questions[0]?.options.length).toBe(2);
      expect(questions[0]?.options[0]?.label).toBe('Yes');
      expect(questions[0]?.options[1]?.label).toBe('No');
      expect(questions[0]?.optionsAreFallback).toBe(true);
    });
  }

  /**
   * #1126: a held card's options are built by MEANING. Only two standing
   * grants are offered, the two verified live (spike F4): `setMode` (echoed
   * verbatim) and an allow `addRules` (echoed for this session). The phone's
   * answer maps to a hook response through `suggestionIndex`, never to a
   * digit on Claude's screen.
   */
  describe('structured permission_suggestions by meaning (#718, #1126)', () => {
    function ask(suggestions: unknown[], toolName = 'Bash') {
      const { bridge, questions } = createBridge();
      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: toolName,
        tool_input: {},
        permission_suggestions: suggestions,
      } as PermissionRequestHookInput);
      return questions[0];
    }

    it('an allow addRules becomes a standing option scoped to this session, whatever its destination', () => {
      for (const destination of ['session', 'localSettings', 'projectSettings']) {
        const q = ask([
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'rm -rf /tmp/foo' }],
            behavior: 'allow',
            destination,
          },
        ]);
        expect(q?.optionsAreFallback).toBeUndefined();
        const opts = q?.options ?? [];
        expect(opts.map((o) => o.label)).toEqual([
          'Yes',
          'Yes, allow Bash(rm -rf /tmp/foo) for this session',
          'No',
        ]);
        expect(opts[1]?.isYes).toBe(true);
        expect(opts[1]?.isNo).toBe(false);
        expect(opts[1]?.suggestionIndex).toBe(0);
      }
    });

    it('addRules falls back to toolName when a rule has no ruleContent', () => {
      const q = ask(
        [{ type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow' }],
        'Read',
      );
      expect(q?.options[1]?.label).toBe('Yes, allow Read for this session');
    });

    it('addRules with behavior "deny" is not offered (not a yes-variant)', () => {
      const q = ask([{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny' }]);
      expect(q?.options.length).toBe(2); // honest fallback
      expect(q?.optionsAreFallback).toBe(true);
    });

    it('removeRules / replaceRules / removeDirectories are not offered', () => {
      const q = ask([
        { type: 'removeRules', rules: [{ toolName: 'Bash' }], behavior: 'allow' },
        { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow' },
        { type: 'removeDirectories', directories: ['/tmp'] },
      ]);
      expect(q?.options.length).toBe(2);
      expect(q?.optionsAreFallback).toBe(true);
    });

    it('addDirectories is never offered: its echo did not stop the repeat prompt (#1126 F4)', () => {
      const q = ask([{ type: 'addDirectories', directories: ['/tmp'], destination: 'session' }]);
      expect(q?.options.map((o) => o.label)).toEqual(['Yes', 'No']);
      expect(q?.optionsAreFallback).toBe(true);
    });

    it('setMode becomes a standing option naming the mode', () => {
      // NOT ExitPlanMode/AskUserQuestion: those tools carry their own
      // authored toolQuestion options and never reach optionsFromSuggestions.
      const q = ask([{ type: 'setMode', mode: 'plan', destination: 'session' }]);
      expect(q?.options.map((o) => o.label)).toEqual(['Yes', 'Yes, and switch to plan mode', 'No']);
      expect(q?.options[1]?.suggestionIndex).toBe(0);
    });

    it('offerable suggestions keep their original index; skipped ones leave no gap in the values', () => {
      const q = ask([
        { type: 'addDirectories', directories: ['/tmp'] },
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow' },
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      ]);
      const opts = q?.options ?? [];
      expect(opts.map((o) => [o.value, o.label, o.suggestionIndex])).toEqual([
        ['1', 'Yes', undefined],
        ['2', 'Yes, allow Bash(ls) for this session', 1],
        ['3', 'Yes, and switch to acceptEdits mode', 2],
        ['4', 'No', undefined],
      ]);
    });

    it('caps at 4 total options, keeping the first offerable suggestions', () => {
      const q = ask([
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'cmd-1' }],
          behavior: 'allow',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'cmd-2' }],
          behavior: 'allow',
        },
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      ]);
      const opts = q?.options ?? [];
      expect(opts).toHaveLength(4);
      expect(opts[1]?.label).toBe('Yes, allow Bash(cmd-1) for this session');
      expect(opts[2]?.label).toBe('Yes, allow Bash(cmd-2) for this session');
      expect(opts[3]?.label).toBe('No');
    });

    it('a long rule is truncated but the label keeps saying "for this session"', () => {
      const q = ask([
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'x'.repeat(200) }],
          behavior: 'allow',
        },
      ]);
      const label = q?.options[1]?.label ?? '';
      expect(label.length).toBeLessThanOrEqual(80);
      expect(label.endsWith('... for this session')).toBe(true);
    });

    it('disambiguates two rules that truncate to an identical label, without cutting the scope (#718 review)', () => {
      // The lock-screen relay answers by LABEL and resolveOption matches by
      // label first, so identical labels would echo the wrong suggestion.
      const sharedPrefix = 'echo '.repeat(20);
      const q = ask([
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: `${sharedPrefix}one` }],
          behavior: 'allow',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: `${sharedPrefix}two` }],
          behavior: 'allow',
        },
      ]);
      const opts = q?.options ?? [];
      expect(opts).toHaveLength(4);
      expect(opts[1]?.label).not.toBe(opts[2]?.label);
      expect(opts[2]?.label.endsWith(' for this session (2)')).toBe(true);
      expect(opts[1]?.suggestionIndex).toBe(0);
      expect(opts[2]?.suggestionIndex).toBe(1);
      expect(opts[2]?.label.length).toBeLessThanOrEqual(80);
    });

    it('unknown/undocumented suggestion types are not offered, falling back to Yes/No', () => {
      const q = ask([{ type: 'someBrandNewType', foo: 'bar' }]);
      expect(q?.options.length).toBe(2);
      expect(q?.optionsAreFallback).toBe(true);
    });
  });

  describe('standingGrantFor (#1126)', () => {
    it('echoes every grant scoped to this session, setMode included: a phone tap never writes a settings file', () => {
      const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
      expect(standingGrantFor(mode)?.echo).toEqual(mode);
      expect(standingGrantFor(mode)?.kind).toBe('setMode');
      const persistentMode = { type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' };
      expect(standingGrantFor(persistentMode)?.echo).toEqual({
        ...persistentMode,
        destination: 'session',
      });
      expect(persistentMode.destination).toBe('userSettings');
      const rule = {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
        behavior: 'allow',
        destination: 'localSettings',
      };
      expect(standingGrantFor(rule)?.echo).toEqual({ ...rule, destination: 'session' });
      expect(standingGrantFor(rule)?.kind).toBe('addRules');
      // The caller's entry is not mutated.
      expect(rule.destination).toBe('localSettings');
    });

    it('refuses everything else', () => {
      for (const entry of [
        undefined,
        null,
        'Yes',
        [],
        { type: 'addDirectories', directories: ['/tmp'] },
        { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'ask' },
        { type: 'addRules', rules: [], behavior: 'allow' },
        { type: 'setMode', mode: '' },
        { type: 'removeRules', rules: [{ toolName: 'Bash' }], behavior: 'allow' },
      ]) {
        expect(standingGrantFor(entry)).toBeNull();
      }
    });

    it('escapes suggestion labels before truncation while preserving echoes and indices (#1189)', () => {
      const hostile = '\x1b\x07\u202e\u200b';
      const rule = {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: `run ${hostile}` }],
        behavior: 'allow',
        destination: 'localSettings',
      };
      const mode = { type: 'setMode', mode: `accept${hostile}Edits`, destination: 'session' };
      const rawLegacy = `Continue ${hostile}`;

      const legacy = optionsFromSuggestions([rawLegacy, 'Do not continue']).options;
      expect(legacy.map((option) => [option.label, option.value])).toEqual([
        [escapeUnsafeText(rawLegacy), '1'],
        ['Do not continue', '2'],
      ]);

      const grantOptions = optionsFromSuggestions([rule, mode]).options;
      expect(
        grantOptions.slice(1, 3).map((option) => [option.value, option.suggestionIndex]),
      ).toEqual([
        ['2', 0],
        ['3', 1],
      ]);
      expect(grantOptions[1]?.label).toContain(escapeUnsafeText(hostile));
      expect(grantOptions[2]?.label).toContain(escapeUnsafeText(hostile));
      expect(standingGrantFor(rule)?.echo).toEqual({ ...rule, destination: 'session' });
      expect(standingGrantFor(mode)?.echo).toEqual(mode);
    });
  });

  // Mixed arrays where at least 2 string entries survive the filter:
  // render those strings as the option set. This accepts Claude Code's
  // newer permission_suggestions union where object entries (addDirectories
  // etc) sit alongside Yes/No string labels.
  const partialStringCases: Array<[string, unknown[], string[]]> = [
    ['strings + object entry', ['Yes', { type: 'addDirectories' }, 'No'], ['Yes', 'No']],
    ['strings + null', ['Yes', null, 'No'], ['Yes', 'No']],
    ['strings + empty string', ['Yes', '', 'No'], ['Yes', 'No']],
  ];
  for (const [label, value, expected] of partialStringCases) {
    it(`PermissionRequest uses filtered string labels: ${label}`, () => {
      const { bridge, questions } = createBridge();

      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Edit',
        tool_input: {},
        permission_suggestions: value as unknown as string[],
      } as PermissionRequestHookInput);

      expect(questions.length).toBe(1);
      expect(questions[0]?.options.map((o) => o.label)).toEqual(expected);
      // isYes / isNo are the load-bearing flags the iOS response handler
      // uses to route taps; verify they survive the filtered-string path.
      expect(questions[0]?.options[0]?.isYes).toBe(true);
      expect(questions[0]?.options[1]?.isNo).toBe(true);
    });
  }

  it('PermissionRequest without suggestions emits immediately with the honest Yes/No 2-set', () => {
    const { bridge, statuses, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /' },
    } as PermissionRequestHookInput);

    // Emitted immediately (no timer, no waiting)
    expect(statuses).toEqual([{ status: 'waiting' }]);
    expect(questions.length).toBe(1);
    expect(questions[0]?.text).toBe('Allow Bash: rm -rf /');
    expect(questions[0]?.options.length).toBe(2);
    expect(questions[0]?.options[0]?.label).toBe('Yes');
    expect(questions[0]?.options[1]?.label).toBe('No');
    expect(questions[0]?.optionsAreFallback).toBe(true);
  });

  it('a subagent PermissionRequest names the agent in the text (#497)', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      agent_id: 'agent-1',
      agent_type: 'code-reviewer',
      tool_name: 'Bash',
      tool_input: { command: 'git push origin main' },
    } as PermissionRequestHookInput);

    // The user sees WHO is asking + the command, not a bare "Allow Bash".
    expect(questions[0]?.text).toBe('code-reviewer · Bash: git push origin main');
  });

  it('escapes tool, agent and command display fields and keeps the complete escaped detail (#1189)', () => {
    const { bridge, questions } = createBridge();
    const hostile = 'start\x1b]52;c;QUJD\x07RTL\u202eoverride\u2066isolate\u200bzero\u200f';
    const toolName = `Bash${hostile}`;
    const agentType = `reviewer${hostile}`;
    const command = `${'x'.repeat(115)}${hostile} && tail`;

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      agent_id: 'agent-unsafe',
      agent_type: agentType,
      tool_name: toolName,
      tool_input: { command },
    } as PermissionRequestHookInput);

    const question = questions[0];
    expect(question?.text).toContain(escapeUnsafeText(agentType));
    expect(question?.text).toContain(escapeUnsafeText(toolName));
    expect(question?.text).not.toContain('\x1b');
    expect(question?.text).not.toContain('\u202e');
    expect(question?.detail).toBe(escapeUnsafeText(command));
  });

  it('surfaces the real AskUserQuestion question + options, not "Allow AskUserQuestion" (#597)', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          {
            question: 'Which approach do you prefer?',
            header: 'Approach',
            options: [
              { label: 'Refactor first', description: 'a' },
              { label: 'Ship then refactor', description: 'b' },
            ],
          },
        ],
      },
    } as PermissionRequestHookInput);

    expect(questions[0]?.text).toBe('Approach: Which approach do you prefer?');
    expect(questions[0]?.options.map((o) => o.label)).toEqual([
      'Refactor first',
      'Ship then refactor',
    ]);
    // Picks, so the answer path releases the hook + submits the digit.
    expect(questions[0]?.options.every((o) => !o.isYes && !o.isNo)).toBe(true);
  });

  it('surfaces ExitPlanMode as a plan approval: options by meaning, the plan as detail (#597, #1127)', () => {
    const { bridge, questions } = createBridge();

    bridge.handlePermissionRequest({
      ...makeCommon(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: '# Plan\n- do the thing', planFilePath: '/p.md' },
    } as PermissionRequestHookInput);

    expect(questions[0]?.options.map((o) => o.label)).toEqual([
      'Approve, auto-accept edits',
      'Approve, approve edits manually',
      'Keep planning',
    ]);
    expect(questions[0]?.text).toBe('Plan ready for review');
    expect(questions[0]?.kind).toBe('plan_approval');
    // The plan verbatim, newlines kept, for the app.
    expect(questions[0]?.detail).toBe('# Plan\n- do the thing');
  });

  it('maps PostToolUseFailure to executing status with error context', () => {
    const { bridge, statuses } = createBridge();

    bridge.handlePostToolUseFailure({
      ...makeCommon(),
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: {},
      error: 'command not found',
    } as PostToolUseFailureHookInput);

    expect(statuses).toEqual([{ status: 'executing', context: 'Bash failed: command not found' }]);
  });

  it('maps SubagentStart to executing status with agent_type', () => {
    const { bridge, statuses } = createBridge();

    bridge.handleSubagentStart({
      ...makeCommon(),
      hook_event_name: 'SubagentStart',
      agent_type: 'code-reviewer',
    } as SubagentStartHookInput);

    expect(statuses).toEqual([{ status: 'executing', context: 'subagent:code-reviewer' }]);
  });

  it('maps SubagentStop to thinking status', () => {
    const { bridge, statuses } = createBridge();

    bridge.handleSubagentStop({
      ...makeCommon(),
      hook_event_name: 'SubagentStop',
      agent_type: 'code-reviewer',
    } as SubagentStopHookInput);

    expect(statuses).toEqual([{ status: 'thinking' }]);
  });

  describe('StopFailure (#1153)', () => {
    const failure = {
      ...makeCommon(),
      hook_event_name: 'StopFailure',
      error: 'rate_limit',
      last_assistant_message: "You've hit your session limit",
    } as StopFailureHookInput;

    it('registers no question: nothing in Claude waits for an answer', () => {
      const { bridge, questions } = createBridge();

      bridge.handleStopFailure(failure);

      expect(questions).toEqual([]);
    });

    it('sets idle, not waiting: the turn is over, nothing is waiting', () => {
      const { bridge, statuses } = createBridge();

      bridge.handleStopFailure(failure);

      expect(statuses).toEqual([{ status: 'idle' }]);
    });

    it('raises exactly one turn-failed event carrying the payload', () => {
      const { bridge, turnFailures } = createBridge();

      bridge.handleStopFailure(failure);

      expect(turnFailures).toEqual([failure]);
    });

    it('raises the turn-failed event after the status change', () => {
      const order: string[] = [];
      const bridge = new HookEventBridge('session-1' as import('@remi/shared').UUID, {
        onStatusChange: (status) => order.push(`status:${status}`),
        onQuestion: () => {
          order.push('question');
          return undefined;
        },
        onTurnFailed: () => order.push('turn-failed'),
      });

      bridge.handleStopFailure(failure);

      expect(order).toEqual(['status:idle', 'turn-failed']);
    });

    it('a subagent-tagged failure leaves the main status alone but still raises turn-failed', () => {
      const { bridge, statuses, questions, turnFailures } = createBridge();
      const tagged = { ...failure, agent_id: 'agent-7', agent_type: 'general-purpose' };

      bridge.handleStopFailure(tagged);

      // MAIN is still running: no idle (the tracker would drop main's pending
      // records and menu), and no question.
      expect(statuses).toEqual([]);
      expect(questions).toEqual([]);
      expect(turnFailures).toEqual([tagged]);
    });

    it('a subagent-tagged failure does not reset the subagent tracker; a main one does', () => {
      const { bridge } = createBridge();
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_live_subagent',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      bridge.handleStopFailure({ ...failure, agent_id: 'agent-7' });
      expect(bridge.isInSubagentContext()).toBe(true);

      bridge.handleStopFailure(failure);
      expect(bridge.isInSubagentContext()).toBe(false);
    });

    it('an empty agent_id counts as a main-agent failure', () => {
      const { bridge, statuses } = createBridge();

      bridge.handleStopFailure({ ...failure, agent_id: '' });

      expect(statuses).toEqual([{ status: 'idle' }]);
    });

    it('a consumer with no turn-failed handler still gets the status change', () => {
      const statuses: AgentStatus[] = [];
      const bridge = new HookEventBridge('session-1' as import('@remi/shared').UUID, {
        onStatusChange: (status) => statuses.push(status),
        onQuestion: () => undefined,
      });

      expect(() => bridge.handleStopFailure(failure)).not.toThrow();
      expect(statuses).toEqual(['idle']);
    });

    it('is wired as the onStopFailure hook handler', () => {
      const { bridge, statuses, turnFailures } = createBridge();

      bridge.hookHandlers().onStopFailure?.(failure);

      expect(statuses).toEqual([{ status: 'idle' }]);
      expect(turnFailures).toHaveLength(1);
    });
  });

  describe('Elicitation (#889, Q4)', () => {
    it('builds a free-text answerable card, not fabricated Accept/Decline options', () => {
      const { bridge, statuses, questions } = createBridge();

      const { questionId, outcome } = bridge.handleElicitation({
        ...makeCommon(),
        hook_event_name: 'Elicitation',
        mcp_server_name: 'some-mcp-server',
        message: 'Please provide your API key',
        elicitation_id: 'elicit-1',
      } as ElicitationHookInput);

      expect(statuses).toEqual([{ status: 'waiting' }]);
      expect(questions.length).toBe(1);
      expect(questions[0]?.id).toBe(questionId);
      expect(questions[0]?.text).toBe('some-mcp-server: Please provide your API key');
      expect(questions[0]?.options).toEqual([]);
      expect(questions[0]?.allowsFreeText).toBe(true);
      expect(questions[0]?.source).toBe('elicitation');
      // #888 criterion iii: the outcome flows back from the same call --
      // this test's onQuestion sink just collects into `questions` and
      // returns nothing, so the outcome is `undefined` (not `'deduped'`,
      // which would falsely imply the sink actively rejected it).
      expect(outcome).toBeUndefined();
    });

    it('falls back to a generic prompt when no message is present', () => {
      const { bridge, questions } = createBridge();

      bridge.handleElicitation({
        ...makeCommon(),
        hook_event_name: 'Elicitation',
        mcp_server_name: 'some-mcp-server',
      } as ElicitationHookInput);

      expect(questions[0]?.text).toBe('some-mcp-server is requesting input');
    });

    it('carries agent_id and prompt_id through like every other hook-born question', () => {
      const { bridge, questions } = createBridge();

      bridge.handleElicitation({
        ...makeCommon(),
        hook_event_name: 'Elicitation',
        mcp_server_name: 'some-mcp-server',
        message: 'Confirm?',
        agent_id: 'subagent-1',
        prompt_id: 'prompt-1',
      } as ElicitationHookInput);

      expect(questions[0]?.agentId).toBe('subagent-1');
      expect(questions[0]?.promptId).toBe('prompt-1');
    });
  });

  it('maps SessionEnd to idle status', () => {
    const { bridge, statuses } = createBridge();

    bridge.handleSessionEnd({
      ...makeCommon(),
      hook_event_name: 'SessionEnd',
      reason: 'user_exit',
    } as SessionEndHookInput);

    expect(statuses).toEqual([{ status: 'idle' }]);
  });

  it('hookHandlers includes all high-priority handlers', () => {
    const { bridge } = createBridge();
    const handlers = bridge.hookHandlers();

    expect(handlers.onPermissionRequest).toBeDefined();
    expect(handlers.onPostToolUseFailure).toBeDefined();
    expect(handlers.onSubagentStart).toBeDefined();
    expect(handlers.onSubagentStop).toBeDefined();
    expect(handlers.onStopFailure).toBeDefined();
    expect(handlers.onSessionEnd).toBeDefined();
  });

  describe('PermissionRequest + Notification forwarding', () => {
    it('a following Notification(permission_prompt) no longer emits a second question (#890, Q5)', () => {
      // Phase 3: the 5 s `lastPermissionEmitAt` dedup window is gone. #890/Q5:
      // the Notification-sourced synthesis this test used to also exercise
      // is deleted -- Claude still fires Notification(permission_prompt)
      // shortly after PermissionRequest, but it now only flips status; the
      // ONE question the pair produces is the PermissionRequest's own.
      const { bridge, statuses, questions } = createBridge();

      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Edit',
        tool_input: { file_path: '/tmp/foo.ts' },
        permission_suggestions: ['Yes', 'Always', 'No'],
      } as PermissionRequestHookInput);
      bridge.handleNotification({
        ...makeCommon(),
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Allow Edit: /tmp/foo.ts?',
      } as NotificationHookInput);

      expect(questions.length).toBe(1);
      expect(questions[0]?.source).toBe('permission_request');
      // Both events set 'waiting'; the second is idempotent.
      expect(statuses).toEqual([{ status: 'waiting' }, { status: 'waiting' }]);
    });

    it('a standalone Notification with no preceding PermissionRequest sets status but emits nothing (#890, Q5)', () => {
      // The theoretical "unpaired" case (0/68 observed in a real capture
      // corpus, see handleNotification's own comment). Since no
      // PermissionRequest ever fired either, the auto-approve gate has
      // nothing to escalate -- this event's only remaining job is the
      // status flip, which is exactly what fires here.
      const { bridge, statuses, questions } = createBridge();

      bridge.handleNotification({
        ...makeCommon(),
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash',
      } as NotificationHookInput);

      expect(questions.length).toBe(0);
      expect(statuses).toEqual([{ status: 'waiting' }]);
    });

    it('PermissionRequest includes tool context in question text', () => {
      const { bridge, questions } = createBridge();

      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'ssh hallu "uv run pytest"' },
      } as PermissionRequestHookInput);

      expect(questions[0]?.text).toBe('Allow Bash: ssh hallu "uv run pytest"');
    });

    it('PermissionRequest stamps source: permission_request (#574) -- the only source the tracker stashes now', () => {
      const { bridge, questions } = createBridge();

      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'git push' },
      } as PermissionRequestHookInput);
      bridge.handleNotification({
        ...makeCommon(),
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash',
      } as NotificationHookInput);

      expect(questions.length).toBe(1);
      expect(questions[0]?.source).toBe('permission_request');
    });
  });

  describe('subagent context filtering (issue #316, phase 4 #419)', () => {
    it('forwards PermissionRequest during a Task tool call (tracker handles presence)', () => {
      // Phase 4 (#419): the subagentContext drop in handlePermissionRequest
      // is removed. The bridge now forwards every question; whether a push
      // fires is decided by the QuestionPresenceTracker downstream, based
      // on PTY confirmation. A hot-switched subagent view that renders
      // a permission prompt on the user's PTY IS user-answerable.
      const { bridge, questions } = createBridge();

      // Main agent spawns subagent via Task
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: { subagent_type: 'general-purpose', prompt: 'do stuff' },
        tool_use_id: 'tu_task_1',
      } as PreToolUseHookInput);

      expect(bridge.isInSubagentContext()).toBe(true);

      // Subagent tries to run an unapproved Bash command — PermissionRequest fires
      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'nmap --version' },
      } as PermissionRequestHookInput);

      // Bridge forwards the question; the tracker (cli.ts wiring) gates push.
      expect(questions).toHaveLength(1);
      expect(questions[0]?.text).toContain('nmap --version');

      // Task completes; context exits
      bridge.handlePostToolUse({
        ...makeCommon(),
        hook_event_name: 'PostToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_response: { result: 'done' },
        tool_use_id: 'tu_task_1',
      } as PostToolUseHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);

      // Post-Task PermissionRequest passes through unchanged.
      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'dig example.com' },
      } as PermissionRequestHookInput);

      expect(questions).toHaveLength(2);
      expect(questions[1]?.text).toContain('dig example.com');
    });

    it('Notification(permission_prompt) during a Task tool call still sets waiting, still no question (#890, Q5)', () => {
      // Mirror of the PermissionRequest test above. The bridge no longer
      // drops Notification(permission_prompt) based on subagent context;
      // it never emitted a question of its own to begin with post-#890.
      const { bridge, statuses, questions } = createBridge();

      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_1',
      } as PreToolUseHookInput);

      bridge.handleNotification({
        ...makeCommon(),
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash',
      } as NotificationHookInput);

      expect(questions).toHaveLength(0);
      expect(statuses.at(-1)).toEqual({ status: 'waiting' });
    });

    it('concurrent Task calls: context exits only when all complete', () => {
      const { bridge, questions } = createBridge();

      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_A',
      } as PreToolUseHookInput);
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_B',
      } as PreToolUseHookInput);

      // Close A only
      bridge.handlePostToolUse({
        ...makeCommon(),
        hook_event_name: 'PostToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_response: {},
        tool_use_id: 'tu_A',
      } as PostToolUseHookInput);

      expect(bridge.isInSubagentContext()).toBe(true); // B still running

      // Phase 4: PermissionRequest forwards even in subagent context; the
      // tracker handles push gating downstream. This test now only
      // verifies the subagentContext bookkeeping (reset semantics), not
      // bridge-level suppression.
      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      } as PermissionRequestHookInput);
      expect(questions).toHaveLength(1);

      // Close B
      bridge.handlePostToolUse({
        ...makeCommon(),
        hook_event_name: 'PostToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_response: {},
        tool_use_id: 'tu_B',
      } as PostToolUseHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);
    });

    it('nested non-Task tool uses do NOT enter context', () => {
      const { bridge, questions } = createBridge();
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_use_id: 'tu_b1',
      } as PreToolUseHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);

      // Normal PermissionRequest should still reach the user
      bridge.handlePermissionRequest({
        ...makeCommon(),
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'sudo something' },
      } as PermissionRequestHookInput);

      expect(questions).toHaveLength(1);
    });

    it('handleStop(stop_hook_active=false) resets orphan subagent state', () => {
      const { bridge } = createBridge();
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_orphan',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      // Agent turn stops without matching PostToolUse(Task)
      bridge.handleStop({
        ...makeCommon(),
        hook_event_name: 'Stop',
        stop_hook_active: false,
      } as StopHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);
    });

    it('handleSessionEnd resets orphan subagent state', () => {
      const { bridge } = createBridge();
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_orphan2',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      bridge.handleSessionEnd({
        ...makeCommon(),
        hook_event_name: 'SessionEnd',
        reason: 'user_exit',
      } as SessionEndHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);
    });

    it('handleStopFailure resets orphan subagent state', () => {
      const { bridge } = createBridge();
      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_orphan3',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      bridge.handleStopFailure({
        ...makeCommon(),
        hook_event_name: 'StopFailure',
        error: 'server_error',
        error_details: 'conn refused',
      } as StopFailureHookInput);

      expect(bridge.isInSubagentContext()).toBe(false);
    });

    it('noteSubagentToolEnd pops a tracked use_id without touching status (#710)', () => {
      const { bridge, statuses } = createBridge();

      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_note_1',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);
      statuses.length = 0;

      // The hook-bridge-setup listener calls this directly (instead of
      // handlePostToolUse) for a PostToolUse it drops as subagent-tagged, so
      // it must pop the tracker WITHOUT emitting the normal 'thinking' status.
      bridge.noteSubagentToolEnd('Task', 'tu_note_1');

      expect(bridge.isInSubagentContext()).toBe(false);
      expect(statuses).toEqual([]);
    });

    it('noteSubagentToolEnd on an untracked use_id is a no-op (genuine subagent-internal call)', () => {
      const { bridge } = createBridge();

      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_outer',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      // A subagent's own internal tool call was never tracked (its PreToolUse
      // was dropped without tracking), so popping it must not affect the
      // outer Task's tracked entry.
      bridge.noteSubagentToolEnd('Bash', 'tu_inner_untracked');

      expect(bridge.isInSubagentContext()).toBe(true);
    });

    it('resetSubagentContext clears tracked state (#710)', () => {
      const { bridge } = createBridge();

      bridge.handlePreToolUse({
        ...makeCommon(),
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: {},
        tool_use_id: 'tu_reset_1',
      } as PreToolUseHookInput);
      expect(bridge.isInSubagentContext()).toBe(true);

      bridge.resetSubagentContext();

      expect(bridge.isInSubagentContext()).toBe(false);
    });
  });
  /**
   * #1140: every status the bridge emits names the hook event's `agent_id`
   * (set for a subagent or teammate, absent for the main agent), so the tracker
   * can tell an agent's activity from the main agent moving on.
   */
  describe('status changes carry the event agent_id (#1140)', () => {
    function agentBridge() {
      const calls: Array<{ status: AgentStatus; context?: string; agentId?: string }> = [];
      const bridge = new HookEventBridge('session-1' as import('@remi/shared').UUID, {
        onStatusChange: (status, context, agentId) => {
          calls.push({
            status,
            ...(context !== undefined && { context }),
            ...(agentId !== undefined && { agentId }),
          });
        },
        onQuestion: () => undefined,
      });
      return { bridge, calls };
    }
    const sub = { agent_id: 'sub-1', agent_type: 'general-purpose' };

    it('a subagent event reports its agent_id; a main-agent event reports none', () => {
      const { bridge, calls } = agentBridge();
      const tool = { ...makeCommon(), tool_name: 'Bash', tool_input: {}, tool_response: 'ok' };

      bridge.handlePreToolUse({
        ...tool,
        hook_event_name: 'PreToolUse',
        ...sub,
      } as PreToolUseHookInput);
      bridge.handlePreToolUse({ ...tool, hook_event_name: 'PreToolUse' } as PreToolUseHookInput);
      bridge.handlePostToolUse({
        ...tool,
        hook_event_name: 'PostToolUse',
        ...sub,
      } as PostToolUseHookInput);
      bridge.handlePostToolUse({ ...tool, hook_event_name: 'PostToolUse' } as PostToolUseHookInput);

      expect(calls).toEqual([
        { status: 'executing', context: 'Bash', agentId: 'sub-1' },
        { status: 'executing', context: 'Bash' },
        { status: 'thinking', agentId: 'sub-1' },
        { status: 'thinking' },
      ]);
    });

    it('subagent lifecycle, failure, notification and stop events report their agent_id', () => {
      const { bridge, calls } = agentBridge();

      bridge.handleSubagentStart({
        ...makeCommon(),
        hook_event_name: 'SubagentStart',
        ...sub,
      } as SubagentStartHookInput);
      bridge.handleSubagentStop({
        ...makeCommon(),
        hook_event_name: 'SubagentStop',
        ...sub,
      } as SubagentStopHookInput);
      bridge.handlePostToolUseFailure({
        ...makeCommon(),
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: {},
        error: 'boom',
        ...sub,
      } as PostToolUseFailureHookInput);
      bridge.handleNotification({
        ...makeCommon(),
        hook_event_name: 'Notification',
        notification_type: 'idle_prompt',
        message: '',
        ...sub,
      } as NotificationHookInput);
      bridge.handleStop({
        ...makeCommon(),
        hook_event_name: 'Stop',
        stop_hook_active: false,
        ...sub,
      } as StopHookInput);

      expect(calls.map((c) => [c.status, c.agentId])).toEqual([
        ['executing', 'sub-1'],
        ['thinking', 'sub-1'],
        ['executing', 'sub-1'],
        ['idle', 'sub-1'],
        ['idle', 'sub-1'],
      ]);
    });
  });
});
