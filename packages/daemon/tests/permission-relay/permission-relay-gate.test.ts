/**
 * PermissionRelayGate after #1125 (ADR 0030) and #1126 (ADR 0031): the gate
 * decides nothing on its own. A binary main-agent prompt holds its hook and
 * pushes its card at once; only a human answer (the phone's, through
 * `answerHeld`, or the terminal's) settles it, and every non-answer path
 * releases the hook with the empty response. An AskUserQuestion or an
 * ExitPlanMode is held the same way and answered with a structured
 * `updatedInput` (#1127). A multi-choice string-label prompt is pushed at
 * once and answered 'passthrough'; a subagent prompt parks for its PTY
 * render. What is pinned here: the routing, the push triggers, the
 * answer-to-decision mapping, the deadline, and the external-resolution
 * bookkeeping that clears cards nobody will answer through remi.
 *
 * Real gate, real `SessionRegistry`. The deps
 * are recording sinks for the gate's outward calls (escalate, park, push),
 * not replacements for any decision logic.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateId } from '@remi/shared';
import type { QuestionOption, UUID } from '@remi/shared';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import type { PermissionRequestHookInput } from '../../src/hooks/index.ts';
import { exitPlanModeOptions } from '../../src/hooks/structured-answers.ts';
import { PermissionRelayGate } from '../../src/permission-relay/permission-relay-gate.ts';
import type { PermissionRelayGateDeps } from '../../src/permission-relay/permission-relay-gate.ts';
import type { PTYSession } from '../../src/pty/pty-session.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';

// Transport double for the PTY: the gate never types into it any more, which
// several tests below assert by checking `submits` stays empty.
function fakePTY(submits: string[]): PTYSession {
  return {
    id: generateId(),
    isRunning: true,
    write: () => {},
    submitInput: async (content: string) => {
      submits.push(content);
    },
    close: async () => {},
  } as unknown as PTYSession;
}

function pr(over: Partial<PermissionRequestHookInput> = {}): PermissionRequestHookInput {
  return {
    session_id: 'claude-test',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/d',
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'git push' },
    ...over,
  };
}

describe('PermissionRelayGate routing (#1125: nothing is decided, everything is relayed)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let submits: string[];
  let escalated: PermissionRequestHookInput[];
  /** How each pushed card's answer reaches Claude, in push order (#1235). */
  let pushPaths: string[];
  let escalatedIds: UUID[];
  let parks: PermissionRequestHookInput[];
  let pushNowIds: UUID[];
  let resets: number;
  let subagentContext: boolean;

  function gate(over: Partial<PermissionRelayGateDeps> = {}): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY(submits), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => subagentContext,
        holdMs: 60_000,
        terminalPromptMs: typeof over.holdMs === 'number' ? over.holdMs : 60_000,
        hasLocalTerminal: true,
        resetSubagentContext: () => {
          resets++;
        },
        escalate: (i) => {
          escalated.push(i);
          const id = generateId() as UUID;
          escalatedIds.push(id);
          return id;
        },
        parkForPTY: (i) => {
          parks.push(i);
          return generateId() as UUID;
        },
        onHeldEscalate: (id, path) => {
          pushNowIds.push(id);
          pushPaths.push(path);
        },
        alwaysEscalateTools: new Set(['AskUserQuestion', 'ExitPlanMode']),
        ...over,
      },
      SID,
    );
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    submits = [];
    escalated = [];
    pushPaths = [];
    escalatedIds = [];
    parks = [];
    pushNowIds = [];
    resets = 0;
    subagentContext = false;
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('a binary main prompt holds its hook and pushes its card at once (#1126)', async () => {
    const g = gate();
    let settled = false;
    const hook = g.resolvePermission(pr()).then((d) => {
      settled = true;
      return d;
    });
    await Bun.sleep(5);
    expect(escalated).toHaveLength(1);
    // Pushed now, by id: the dialog renders during the hold, the card does
    // not wait for it.
    expect(pushNowIds).toEqual(escalatedIds);
    // Its answer goes back through the held hook, as data (#1235).
    expect(pushPaths).toEqual(['structured']);
    expect(parks).toEqual([]);
    expect(submits).toEqual([]);
    expect(settled).toBe(false);
    expect(g.hasOpenHookPrompt()).toBe(true);
    // Every non-answer release is the empty response.
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
    // `remi unstick` hands a live hold to the terminal: still open there.
    expect(g.hasOpenHookPrompt()).toBe(true);
  });

  test('an AskUserQuestion holds its hook and pushes its card at once (#1127)', async () => {
    const g = gate();
    const hook = g.resolvePermission(
      pr({
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Which approach?', options: ['A', 'B'] }] },
      }),
    );
    expect(pushNowIds).toEqual(escalatedIds);
    expect(pushNowIds).toHaveLength(1);
    expect(pushPaths).toEqual(['structured']);
    expect(g.isHeld(escalatedIds[0] as UUID)).toBe(true);
    // Its dialog renders during the hold, like a binary prompt's.
    expect(g.hasMainHold()).toBe(true);
    expect(submits).toEqual([]);
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
  });

  test('an ExitPlanMode is held by name, even with no configured tools (#1127)', async () => {
    const g = gate({ alwaysEscalateTools: new Set() });
    const hook = g.resolvePermission(
      pr({ tool_name: 'ExitPlanMode', tool_input: { plan: '# P' }, permission_mode: 'plan' }),
    );
    expect(pushNowIds).toEqual(escalatedIds);
    expect(pushPaths).toEqual(['structured']);
    expect(g.isHeld(escalatedIds[0] as UUID)).toBe(true);
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
  });

  test('a question-shaped tool that is not AskUserQuestion is not held (#1127)', async () => {
    // Its structured answer was never verified, and its dialog is Claude's
    // permission prompt: pushed at once, answered passthrough.
    const d = await gate().resolvePermission(
      pr({
        tool_name: 'mcp__custom__ask',
        tool_input: { questions: [{ question: 'Proceed?', options: ['A', 'B'] }] },
      }),
    );
    expect(d).toBe('passthrough');
    expect(pushNowIds).toEqual(escalatedIds);
    // Not held: anything a phone could answer would be typed (its card is terminal-only, so the
    // stamp makes it none).
    expect(pushPaths).toEqual(['keystroke']);
  });

  test('a string-label multi-choice permission_suggestions set is pushed immediately', async () => {
    const d = await gate().resolvePermission(
      pr({ permission_suggestions: ['Option A', 'Option B', 'Option C'] }),
    );
    expect(d).toBe('passthrough');
    expect(pushNowIds).toEqual(escalatedIds);
    // Its pick is typed into the terminal behind the screen guards (#1134).
    expect(pushPaths).toEqual(['keystroke']);
  });

  test('an escalate that throws still answers passthrough and pushes nothing', async () => {
    const g = gate({
      escalate: () => {
        throw new Error('test: escalate failed');
      },
    });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    expect(
      await g.resolvePermission(
        pr({ tool_name: 'AskUserQuestion', tool_input: { question: 'q' } }),
      ),
    ).toBe('passthrough');
    expect(pushNowIds).toEqual([]);
  });

  test('an escalate that creates no question pushes nothing', async () => {
    const g = gate({ escalate: () => undefined });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    expect(
      await g.resolvePermission(
        pr({ tool_name: 'AskUserQuestion', tool_input: { question: 'q' } }),
      ),
    ).toBe('passthrough');
    expect(pushNowIds).toEqual([]);
  });

  test('a throwing push trigger is absorbed: the hook is still answered, never left dangling', async () => {
    const g = gate({
      onHeldEscalate: () => {
        throw new Error('test: push failed');
      },
    });
    // The binary prompt still holds (its dialog is on screen and the
    // terminal can answer it); the release is the empty response.
    const hook = g.resolvePermission(pr());
    expect(g.hasOpenHookPrompt()).toBe(true);
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
    expect(
      await g.resolvePermission(
        pr({ permission_suggestions: ['Option A', 'Option B', 'Option C'] }),
      ),
    ).toBe('passthrough');
  });

  test('#751: a subagent-tagged prompt parks for its render, answers passthrough, never escalates', async () => {
    const input = pr({ agent_id: 'agent-1', agent_type: 'general-purpose' });
    expect(await gate().resolvePermission(input)).toBe('passthrough');
    expect(parks).toEqual([input]);
    expect(escalated).toEqual([]);
    expect(pushNowIds).toEqual([]);
    expect(submits).toEqual([]);
    expect(resets).toBe(0);
  });

  test('#751: the tag on the event decides, not the subagent-context tracker', async () => {
    subagentContext = true;
    const input = pr({ agent_id: 'agent-1', agent_type: 'task' });
    expect(await gate().resolvePermission(input)).toBe('passthrough');
    expect(parks).toEqual([input]);
    expect(escalated).toEqual([]);
    // A genuine subagent event never resets the tracker (that is #710's
    // leak-recovery path, for MAIN-tagged events only).
    expect(resets).toBe(0);
  });

  test('#710: a MAIN-tagged prompt with the tracker stuck true resets it and escalates as main', async () => {
    subagentContext = true;
    const g = gate();
    const hook = g.resolvePermission(pr());
    expect(resets).toBe(1);
    expect(escalated).toHaveLength(1);
    expect(parks).toEqual([]);
    expect(pushNowIds).toEqual(escalatedIds);
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
  });

  test('#751: a parkForPTY throw is absorbed; the passthrough still stands', async () => {
    const g = gate({
      parkForPTY: () => {
        throw new Error('test: park failed');
      },
    });
    expect(await g.resolvePermission(pr({ agent_id: 'agent-1' }))).toBe('passthrough');
    expect(escalated).toEqual([]);
  });
});

describe('PermissionRelayGate external resolution (#673)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let escalatedIds: UUID[];
  let resolved: Array<{ qid: UUID; reason: string }>;

  function gate(over: Partial<PermissionRelayGateDeps> = {}): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: typeof over.holdMs === 'number' ? over.holdMs : 60_000,
        hasLocalTerminal: true,
        escalate: () => {
          const id = generateId() as UUID;
          escalatedIds.push(id);
          // Register the card the way the render push would, so removal is
          // observable in the real store.
          registry.addQuestion(SID, {
            id,
            text: 'Allow Bash',
            options: [],
            allowsFreeText: false,
            isAnswered: false,
          });
          return id;
        },
        onResolved: (qid, reason) => {
          resolved.push({ qid, reason });
        },
        ...over,
      },
      SID,
    );
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    escalatedIds = [];
    resolved = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('a matching (tool_name, tool_input) removes the card, fires onResolved(cancelled) and releases the hold empty', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr({ tool_input: { command: 'git push' } }));
    const qid = escalatedIds[0] as UUID;
    expect(registry.getQuestion(SID, qid)).not.toBeNull();

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } },
      'PreToolUse',
    );

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolved).toEqual([{ qid, reason: 'cancelled' }]);
    // The terminal answered: the hook gets the empty response Claude ignores.
    expect(await hook).toBe('passthrough');
    expect(g.answerHeld(qid, { kind: 'cancel' })).toBe('closed');
  });

  test('same tool_name but a DIFFERENT tool_input does not match', async () => {
    const g = gate();
    void g.resolvePermission(pr({ tool_input: { command: 'git push' } }));
    g.cancelExternallyResolved({ toolName: 'Bash', toolInput: { command: 'ls' } }, 'PreToolUse');
    expect(registry.getQuestion(SID, escalatedIds[0] as UUID)).not.toBeNull();
    expect(resolved).toEqual([]);
  });

  test('a different tool_name with the SAME tool_input does not match', async () => {
    const g = gate();
    void g.resolvePermission(pr({ tool_input: { command: 'git push' } }));
    g.cancelExternallyResolved(
      { toolName: 'Terminal', toolInput: { command: 'git push' } },
      'PreToolUse',
    );
    expect(resolved).toEqual([]);
  });

  test('key order in tool_input does not defeat the signature match', async () => {
    const g = gate();
    void g.resolvePermission(pr({ tool_input: { command: 'git push', description: 'push' } }));
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { description: 'push', command: 'git push' } },
      'PostToolUse',
    );
    expect(resolved).toEqual([{ qid: escalatedIds[0] as UUID, reason: 'cancelled' }]);
  });

  test('when both sides carry a tool_use_id it must agree as well', async () => {
    const g = gate();
    void g.resolvePermission(pr({ tool_use_id: 'use-a' }));
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, toolUseId: 'use-b' },
      'PreToolUse',
    );
    expect(resolved).toEqual([]);
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, toolUseId: 'use-a' },
      'PreToolUse',
    );
    expect(resolved).toEqual([{ qid: escalatedIds[0] as UUID, reason: 'cancelled' }]);
  });

  test('a duplicate re-request for the SAME signature resolves the earlier, now-stale card', async () => {
    const g = gate();
    void g.resolvePermission(pr());
    void g.resolvePermission(pr());
    const [first, second] = escalatedIds as [UUID, UUID];
    expect(resolved).toEqual([{ qid: first, reason: 'cancelled' }]);
    expect(registry.getQuestion(SID, first)).toBeNull();
    expect(registry.getQuestion(SID, second)).not.toBeNull();
  });

  test('retireQuestion: a card answered through remi is not resolved again by its tool run', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr());
    const qid = escalatedIds[0] as UUID;
    // The answer path removes + dismisses the card itself, then retires it.
    registry.removeQuestion(SID, qid, 'user_answer');
    g.retireQuestion(qid);

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } },
      'PreToolUse',
    );

    expect(resolved).toEqual([]);
    // A retired hold is released with the empty response, never left
    // pending to its deadline.
    expect(await hook).toBe('passthrough');
  });

  test('retireQuestion is a no-op for an id the gate never tracked', () => {
    const g = gate();
    expect(() => g.retireQuestion(generateId() as UUID)).not.toThrow();
  });

  test('no open escalation: a tool event is a harmless no-op', () => {
    const g = gate();
    expect(() =>
      g.cancelExternallyResolved({ toolName: 'Bash', toolInput: { command: 'ls' } }, 'PreToolUse'),
    ).not.toThrow();
    expect(resolved).toEqual([]);
  });

  test('a throwing onResolved is absorbed and the card is still removed', async () => {
    const g = gate({
      onResolved: () => {
        throw new Error('test: broadcast failed');
      },
    });
    void g.resolvePermission(pr());
    const qid = escalatedIds[0] as UUID;
    expect(() =>
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'git push' } },
        'PreToolUse',
      ),
    ).not.toThrow();
    expect(registry.getQuestion(SID, qid)).toBeNull();
  });

  test('forceRelease (remi unstick) on a live main hold: released to the terminal with a notice, suppression kept, a late answer refused', async () => {
    const notices: Array<{ qid: UUID; cause: string; registered: boolean }> = [];
    const noticeCleared: UUID[] = [];
    const g = gate({
      onReleasedToTerminal: (qid, cause) => {
        notices.push({ qid, cause, registered: registry.getQuestion(SID, qid) !== null });
      },
      onTerminalNoticeResolved: (qid) => {
        noticeCleared.push(qid);
      },
    });
    const hook = g.resolvePermission(pr());
    const qid = escalatedIds[0] as UUID;
    g.forceRelease('remi unstick');
    expect(await hook).toBe('passthrough');
    expect(notices).toEqual([{ qid, cause: 'released', registered: true }]);
    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(g.hasOpenHookPrompt()).toBe(true);
    expect(g.hasMainHold()).toBe(false);
    expect(g.answerHeld(qid, { kind: 'cancel' })).toBe('closed');
    // The terminal answers it: the notice clears.
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } },
      'PostToolUse',
    );
    expect(noticeCleared).toEqual([qid]);
  });

  test('forceRelease clears every open card and reports how many; live holds go to the terminal', async () => {
    const g = gate();
    const a = g.resolvePermission(pr({ tool_input: { command: 'a' } }));
    const b = g.resolvePermission(pr({ tool_input: { command: 'b' } }));
    expect(g.forceRelease('remi unstick')).toEqual({ resolved: 2 });
    expect(await a).toBe('passthrough');
    expect(await b).toBe('passthrough');
    expect(resolved.map((r) => r.qid).sort()).toEqual([...escalatedIds].sort());
    // Released to the terminal, not closed: their dialogs are still up.
    expect(g.hasOpenHookPrompt()).toBe(true);
    // A second unstick clears what waits in the terminal (no card left to
    // dismiss), and then nothing is left.
    expect(g.forceRelease('remi unstick')).toEqual({ resolved: 2 });
    expect(resolved).toHaveLength(2);
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(g.forceRelease('remi unstick')).toEqual({ resolved: 0 });
  });

  describe('what resolved a card (#1235)', () => {
    /** Each resolution's cause, as the gate reports it. */
    function causeGate(over: Partial<PermissionRelayGateDeps> = {}) {
      const causes: Array<{ qid: UUID; by: string | undefined }> = [];
      const g = gate({
        onResolved: (qid, _reason, by) => {
          causes.push({ qid, by });
        },
        ...over,
      });
      return { g, causes };
    }

    test('a run paired by tool_use_id means the terminal answered', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ tool_use_id: 'use-a' }));
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'git push' }, toolUseId: 'use-a' },
        'PostToolUse',
      );
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: 'terminal' }]);
    });

    test('a match by name and input alone names no cause', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'git push' } },
        'PreToolUse',
      );
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: undefined }]);
    });

    test('a PermissionDenied paired by tool_use_id means the harness decided', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(
        pr({ permission_suggestions: ['A', 'B', 'C'], tool_use_id: 'use-d' }),
      );
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'git push' }, toolUseId: 'use-d' },
        'PermissionDenied',
        { resolvedBy: 'harness' },
      );
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: 'harness' }]);
    });

    test('a PermissionDenied matched by name and input alone names no cause: it may be another call', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'git push' } },
        'PermissionDenied',
        { resolvedBy: 'harness' },
      );
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: undefined }]);
    });

    test("remi's own hold deadline is timeout", async () => {
      const { g, causes } = causeGate({ holdMs: 20 });
      void g.resolvePermission(pr());
      await Bun.sleep(80);
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: 'timeout' }]);
    });

    test('a hold Claude closed (a terminal No, an Esc, the session) names no cause', async () => {
      const { g, causes } = causeGate();
      const controller = new AbortController();
      void g.resolvePermission(pr(), controller.signal);
      controller.abort();
      await Bun.sleep(5);
      expect(causes).toEqual([{ qid: escalatedIds[0] as UUID, by: undefined }]);
    });

    test('a Stop names no cause', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.cancelStale('Stop', { mainOnly: true });
      expect(causes.map((c) => c.by)).toEqual([undefined]);
    });

    test('SessionEnd is the harness', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.cancelStale('SessionEnd', { resolvedBy: 'harness' });
      expect(causes.map((c) => c.by)).toEqual(['harness']);
    });

    test('a subagent that ended with its hold open is the harness', async () => {
      const { g, causes } = causeGate({ hasLocalTerminal: false });
      void g.resolvePermission(pr({ agent_id: 'agent-1' }));
      g.cancelStaleForAgent('agent-1', 'SubagentStop');
      expect(causes.map((c) => c.by)).toEqual(['harness']);
    });

    test("Claude's own hook timeout names no cause: a terminal No then looks the same", async () => {
      // Aborted within the margin of the registered hook timeout: read as the timeout.
      const { g, causes } = causeGate({ hookTimeoutMs: 5_030 });
      const controller = new AbortController();
      void g.resolvePermission(pr(), controller.signal);
      await Bun.sleep(40);
      controller.abort();
      await Bun.sleep(5);
      expect(causes.map((c) => c.by)).toEqual([undefined]);
    });

    test("a subagent's passthrough card at its SubagentStop names no cause", async () => {
      const { g, causes } = causeGate({ hasLocalTerminal: false });
      void g.resolvePermission(
        pr({ agent_id: 'agent-1', permission_suggestions: ['A', 'B', 'C'] }),
      );
      g.cancelStaleForAgent('agent-1', 'SubagentStop');
      expect(causes.map((c) => c.by)).toEqual([undefined]);
    });

    test('the sweep when remi closes the session names no cause', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.cancelStale('session_closed');
      expect(causes.map((c) => c.by)).toEqual([undefined]);
    });

    test('unstick names no cause', async () => {
      const { g, causes } = causeGate();
      void g.resolvePermission(pr({ permission_suggestions: ['A', 'B', 'C'] }));
      g.forceRelease('remi unstick');
      expect(causes.map((c) => c.by)).toEqual([undefined]);
    });
  });
});

// ---------------------------------------------------------------------------
// #1126: a held binary prompt is settled by exactly one human answer (the
// phone's through `answerHeld`, or the terminal's through a resolution
// signal), or released empty at its deadline. The phone's answer maps by the
// card option's MEANING; nothing a card does not offer can be expressed.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate held prompts (#1126)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let ids: UUID[];
  let resolved: UUID[];
  let deadlines: Array<{ qid: UUID; registered: boolean; cause: string }>;
  let noticesCleared: UUID[];

  function gate(over: Partial<PermissionRelayGateDeps> = {}): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: typeof over.holdMs === 'number' ? over.holdMs : 60_000,
        hasLocalTerminal: true,
        escalate: () => {
          const id = generateId() as UUID;
          ids.push(id);
          registry.addQuestion(SID, {
            id,
            text: 'Allow Bash: git push',
            options: [],
            allowsFreeText: false,
            isAnswered: false,
          });
          return id;
        },
        onResolved: (qid) => {
          resolved.push(qid);
        },
        onReleasedToTerminal: (qid, cause) => {
          deadlines.push({ qid, registered: registry.getQuestion(SID, qid) !== null, cause });
        },
        onTerminalNoticeResolved: (qid) => {
          noticesCleared.push(qid);
        },
        ...over,
      },
      SID,
    );
  }

  const YES: QuestionOption = {
    label: 'Yes',
    value: '1',
    isRecommended: true,
    isYes: true,
    isNo: false,
  };
  const NO: QuestionOption = {
    label: 'No',
    value: '3',
    isRecommended: false,
    isYes: false,
    isNo: true,
  };
  function standing(suggestionIndex: number, label = 'Yes, and switch to acceptEdits mode') {
    return {
      label,
      value: '2',
      isRecommended: false,
      isYes: true,
      isNo: false,
      suggestionIndex,
    } satisfies QuestionOption;
  }
  const SET_MODE = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
  const ADD_RULES = {
    type: 'addRules',
    rules: [{ toolName: 'Bash', ruleContent: 'git push' }],
    behavior: 'allow',
    destination: 'localSettings',
  };
  const ADD_DIRS = { type: 'addDirectories', directories: ['/tmp/x'], destination: 'session' };

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    ids = [];
    resolved = [];
    deadlines = [];
    noticesCleared = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('phone Yes resolves the hook with allow, exactly once', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr());
    const qid = ids[0] as UUID;
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('resolved');
    expect(await hook).toBe('allow');
    // The hold is over: a second answer is refused as closed, and the
    // prompt no longer counts as open.
    expect(g.answerHeld(qid, { kind: 'option', option: NO })).toBe('closed');
    expect(g.hasOpenHookPrompt()).toBe(false);
  });

  test('phone No resolves deny; a message rides along trimmed, an empty one is dropped', async () => {
    const g = gate();
    const plain = g.resolvePermission(pr({ tool_input: { command: 'a' } }));
    expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: NO })).toBe('resolved');
    expect(await plain).toBe('deny');

    const withMsg = g.resolvePermission(pr({ tool_input: { command: 'b' } }));
    expect(
      g.answerHeld(ids[1] as UUID, {
        kind: 'option',
        option: NO,
        message: '  use the staging branch instead  ',
      }),
    ).toBe('resolved');
    expect(await withMsg).toEqual({ behavior: 'deny', message: 'use the staging branch instead' });

    const blank = g.resolvePermission(pr({ tool_input: { command: 'c' } }));
    expect(g.answerHeld(ids[2] as UUID, { kind: 'option', option: NO, message: '   ' })).toBe(
      'resolved',
    );
    expect(await blank).toBe('deny');
  });

  test('a very long deny message is bounded before it reaches Claude', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr());
    g.answerHeld(ids[0] as UUID, { kind: 'option', option: NO, message: 'x'.repeat(5000) });
    const decision = (await hook) as { behavior: string; message: string };
    expect(decision.behavior).toBe('deny');
    expect(decision.message.length).toBe(2000);
  });

  test('Cancel on a held card is a No through the hook, never an Esc', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr());
    expect(g.answerHeld(ids[0] as UUID, { kind: 'cancel' })).toBe('resolved');
    expect(await hook).toBe('deny');
  });

  test('a setMode standing option echoes the suggestion scoped to this session', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr({ permission_suggestions: [ADD_DIRS, SET_MODE] }));
    expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: standing(1) })).toBe('resolved');
    expect(await hook).toEqual({ behavior: 'allow', updatedPermissions: [SET_MODE] });
    // Even a mode change Claude suggested for a settings file stays in the
    // session: a phone tap never writes one (#1126 lead decision).
    const hook2 = g.resolvePermission(
      pr({
        tool_input: { command: 'other' },
        permission_suggestions: [{ ...SET_MODE, destination: 'localSettings' }],
      }),
    );
    g.answerHeld(ids[1] as UUID, { kind: 'option', option: standing(0) });
    expect(await hook2).toEqual({ behavior: 'allow', updatedPermissions: [SET_MODE] });
  });

  test('an addRules standing option echoes the rule scoped to this session', async () => {
    const g = gate();
    const hook = g.resolvePermission(pr({ permission_suggestions: [ADD_RULES] }));
    expect(
      g.answerHeld(ids[0] as UUID, {
        kind: 'option',
        option: standing(0, 'Yes, allow git push for this session'),
      }),
    ).toBe('resolved');
    expect(await hook).toEqual({
      behavior: 'allow',
      updatedPermissions: [{ ...ADD_RULES, destination: 'session' }],
    });
  });

  test('what a card does not offer is refused and the hold stays: addDirectories, a missing suggestion, a reworded Yes, free text', async () => {
    const g = gate();
    let settled = false;
    const hook = g
      .resolvePermission(pr({ permission_suggestions: [ADD_DIRS, SET_MODE] }))
      .then((d) => {
        settled = true;
        return d;
      });
    const qid = ids[0] as UUID;
    // An option naming the addDirectories entry (no card offers it).
    expect(g.answerHeld(qid, { kind: 'option', option: standing(0) })).toBe('refused');
    // An index with no suggestion behind it.
    expect(g.answerHeld(qid, { kind: 'option', option: standing(7) })).toBe('refused');
    // A Yes that is not the one-time Yes and names no suggestion.
    expect(
      g.answerHeld(qid, {
        kind: 'option',
        option: { ...YES, label: 'Yes, and always allow' },
      }),
    ).toBe('refused');
    expect(g.answerHeld(qid, { kind: 'text', text: 'go ahead' })).toBe('refused');
    await Bun.sleep(5);
    expect(settled).toBe(false);
    expect(registry.getQuestion(SID, qid)).not.toBeNull();
    // The hold is intact: a real option still resolves it.
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('resolved');
    expect(await hook).toBe('allow');
  });

  test('an id this gate never held is unknown (hook-less and passthrough cards use their own path)', async () => {
    const g = gate();
    expect(g.answerHeld(generateId() as UUID, { kind: 'option', option: YES })).toBe('unknown');
    await g.resolvePermission(pr({ permission_suggestions: ['Option A', 'Option B', 'Option C'] }));
    expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: YES })).toBe('unknown');
  });

  test('each held tool uses its own deadline and short terminal cutoff (#1837)', async () => {
    const g = gate({
      holdMs: (tool) => (tool === 'Bash' ? 60 : 600),
      terminalPromptMs: 60,
    });
    const bash = g.resolvePermission(pr());
    const bashId = ids[0] as UUID;
    const ask = g.resolvePermission(
      pr({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }),
    );
    const askId = ids[1] as UUID;
    const plan = g.resolvePermission(
      pr({ tool_name: 'ExitPlanMode', tool_input: { plan: 'Plan' } }),
    );
    const planId = ids[2] as UUID;
    for (const id of [askId, planId]) {
      const validity = g.answerValidity(id);
      expect(validity?.kind).toBe('deadline');
      if (validity?.kind !== 'deadline') throw new Error('missing question deadline');
      expect(validity.expiresAtMs - Date.now()).toBeGreaterThan(400);
    }
    expect(await bash).toBe('passthrough');
    expect(registry.getQuestion(SID, bashId)).toBeNull();
    for (const id of [askId, planId]) {
      expect(g.isHeld(id)).toBe(true);
      expect(registry.getQuestion(SID, id)).not.toBeNull();
    }
    expect(await ask).toBe('passthrough');
    expect(await plan).toBe('passthrough');
    for (const id of [askId, planId]) expect(registry.getQuestion(SID, id)).toBeNull();
    expect(g.hasOpenHookPrompt()).toBe(true);
    await Bun.sleep(100);
    expect(g.hasOpenHookPrompt()).toBe(false);
  });

  test('a terminal entry without a signature uses the short cutoff (#1837)', async () => {
    const g = gate({ holdMs: () => 600, terminalPromptMs: 60 });
    const hook = g.resolvePermission(
      pr({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }),
    );
    const qid = ids[0] as UUID;
    g.forceRelease('test');
    expect(await hook).toBe('passthrough');
    // Simulate a terminal entry whose correlation signature is unavailable.
    (g as unknown as { openQuestionSignatures: Map<UUID, unknown> }).openQuestionSignatures.delete(
      qid,
    );
    expect(g.hasOpenHookPrompt()).toBe(true);
    await Bun.sleep(100);
    expect(g.hasOpenHookPrompt()).toBe(false);
  });

  test('paired terminal AskUserQuestion completion clears its held card (#1837)', async () => {
    const g = gate({ holdMs: 60_000 });
    const input = {
      questions: [
        {
          question: 'Continue?',
          header: 'Choice',
          options: [
            { label: 'Yes', description: 'Go' },
            { label: 'No', description: 'Stop' },
          ],
          multiSelect: false,
        },
      ],
    };
    g.notePreToolUse({ toolName: 'AskUserQuestion', toolInput: input, toolUseId: 'ask-1' });
    const hook = g.resolvePermission(pr({ tool_name: 'AskUserQuestion', tool_input: input }));
    const qid = ids[0] as UUID;
    g.cancelExternallyResolved(
      {
        toolName: 'AskUserQuestion',
        toolInput: { ...input, answers: { 'Continue?': 'Yes' } },
        toolUseId: 'ask-1',
      },
      'PostToolUse',
      { toolFinished: true },
    );
    expect(await hook).toBe('passthrough');
    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(deadlines).toEqual([]);
  });

  test('the deadline releases the hook empty, tells the phone while the card is registered, then dismisses it', async () => {
    const g = gate({ holdMs: 30 });
    const hook = g.resolvePermission(pr());
    const qid = ids[0] as UUID;
    expect(await hook).toBe('passthrough');
    expect(deadlines).toEqual([{ qid, registered: true, cause: 'deadline' }]);
    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolved).toEqual([qid]);
    // Claude's dialog is still up, so the prompt stays open for the probe,
    // and a late phone answer is refused as closed.
    expect(g.hasOpenHookPrompt()).toBe(true);
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('closed');
    // The terminal answers later: the prompt closes and the notice clears,
    // with no second card dismissal.
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } },
      'PostToolUse',
    );
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(noticesCleared).toEqual([qid]);
    expect(resolved).toEqual([qid]);
  });

  test('push answer validity keeps the captured hold deadline and never extends it', async () => {
    const g = gate({ holdMs: 60_000 });
    const before = Date.now();
    const hook = g.resolvePermission(pr());
    const after = Date.now();
    const qid = ids[0] as UUID;
    const first = g.answerValidity(qid);
    expect(first?.kind).toBe('deadline');
    if (first?.kind !== 'deadline') throw new Error('Expected the actual held-hook deadline');
    expect(first.expiresAtMs).toBeGreaterThanOrEqual(before + 60_000);
    expect(first.expiresAtMs).toBeLessThanOrEqual(after + 60_000);
    await Bun.sleep(5);
    expect(g.answerValidity(qid)).toEqual(first);
    expect(g.answerHeld(qid, { kind: 'option', option: NO })).toBe('resolved');
    expect(await hook).toBe('deny');
    expect(g.answerValidity(qid)).toEqual({ kind: 'closed' });
  });

  test('push answer validity is closed after the real deadline even before its timer callback', async () => {
    const g = gate({ holdMs: 30 });
    const hook = g.resolvePermission(pr());
    const qid = ids[0] as UUID;
    // Block only this test's event loop: real wall time advances while the real
    // hold callback cannot run. No clock or permission logic is substituted.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    expect(g.isHeld(qid)).toBe(true);
    expect(deadlines).toHaveLength(0);
    expect(g.answerValidity(qid)).toEqual({ kind: 'closed' });
    // Reading validity must not settle the hook; its own timer still owns it.
    expect(g.isHeld(qid)).toBe(true);
    expect(await hook).toBe('passthrough');
    expect(g.answerValidity(qid)).toEqual({ kind: 'closed' });
  });

  test('push answer validity distinguishes never-held cards from ended holds', async () => {
    const g = gate();
    expect(g.answerValidity(generateId() as UUID)).toBeNull();
    await g.resolvePermission(pr({ permission_suggestions: ['Option A', 'Option B', 'Option C'] }));
    expect(g.answerValidity(ids[0] as UUID)).toBeNull();
    const abort = new AbortController();
    const hook = g.resolvePermission(pr({ tool_input: { command: 'other' } }), abort.signal);
    const qid = ids[1] as UUID;
    abort.abort();
    expect(await hook).toBe('passthrough');
    expect(g.answerValidity(qid)).toEqual({ kind: 'closed' });
  });

  test('a prompt released at its deadline is not retired by a late answer path (its dialog is still up)', async () => {
    const g = gate({ holdMs: 20 });
    const hook = g.resolvePermission(pr());
    const qid = ids[0] as UUID;
    expect(await hook).toBe('passthrough');
    // The stale-answer path for the dismissed card retires its id.
    g.retireQuestion(qid);
    expect(g.hasOpenHookPrompt()).toBe(true);
    expect(noticesCleared).toEqual([]);
    // Only a hook signal closes it, and the notice clears then.
    g.cancelStale('UserPromptSubmit', { mainOnly: true });
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(noticesCleared).toEqual([qid]);
  });

  test('a prompt waiting in the terminal stops suppressing orphans after the hold length (#1126)', async () => {
    // A No answered in the terminal after the deadline fires no hook, so the
    // entry cannot rely on a signal to end; it expires instead.
    const g = gate({ holdMs: 25 });
    const hook = g.resolvePermission(pr());
    const qid = ids[0] as UUID;
    expect(await hook).toBe('passthrough');
    expect(g.hasOpenHookPrompt()).toBe(true);
    await Bun.sleep(40);
    expect(g.hasOpenHookPrompt()).toBe(false);
    // Expiry only ends the suppression: the prompt is still tracked, so its
    // notice still clears when a hook signal closes it.
    g.cancelStale('UserPromptSubmit', { mainOnly: true });
    expect(noticesCleared).toEqual([qid]);
  });

  test('an answer before the deadline cancels it: no notice, no late release', async () => {
    const g = gate({ holdMs: 40 });
    const hook = g.resolvePermission(pr());
    g.answerHeld(ids[0] as UUID, { kind: 'option', option: YES });
    expect(await hook).toBe('allow');
    await Bun.sleep(80);
    expect(deadlines).toEqual([]);
  });

  test('an abort of the hook request (Claude closed it) dismisses the card and closes the prompt', async () => {
    const g = gate();
    const client = new AbortController();
    const hook = g.resolvePermission(pr(), client.signal);
    const qid = ids[0] as UUID;
    client.abort();
    expect(await hook).toBe('passthrough');
    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolved).toEqual([qid]);
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('closed');
  });

  test("an abort at Claude's registered hook timeout is a timeout, not a terminal No: released to the terminal with the notice", async () => {
    // Registered timeout 5.03 s, so any abort after 30 ms is within the
    // 5 s margin of it; the deadline itself is far away.
    const g = gate({ holdMs: 60_000, hookTimeoutMs: 5_030 });
    const client = new AbortController();
    const hook = g.resolvePermission(pr(), client.signal);
    const qid = ids[0] as UUID;
    await Bun.sleep(45);
    client.abort();
    expect(await hook).toBe('passthrough');
    // Like the deadline: the notice is pushed while the card is registered,
    // the card is dismissed, and the prompt stays open in the terminal.
    expect(deadlines).toEqual([{ qid, registered: true, cause: 'deadline' }]);
    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(g.hasOpenHookPrompt()).toBe(true);
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('closed');
    // Its tool run later closes it and clears the notice.
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } },
      'PostToolUse',
    );
    expect(noticesCleared).toEqual([qid]);
  });

  test('an abort well before the registered hook timeout is an answer in the terminal: closed, no notice', async () => {
    const g = gate({ holdMs: 60_000, hookTimeoutMs: 600_000 });
    const client = new AbortController();
    const hook = g.resolvePermission(pr(), client.signal);
    client.abort();
    expect(await hook).toBe('passthrough');
    expect(deadlines).toEqual([]);
    expect(g.hasOpenHookPrompt()).toBe(false);
  });

  test('an abort after a phone answer is a no-op (the answer already settled the hold)', async () => {
    const g = gate();
    const client = new AbortController();
    const hook = g.resolvePermission(pr(), client.signal);
    g.answerHeld(ids[0] as UUID, { kind: 'option', option: YES });
    client.abort();
    expect(await hook).toBe('allow');
    expect(resolved).toEqual([]);
  });

  test('a request already aborted on arrival is not held and creates no card', async () => {
    const g = gate();
    const client = new AbortController();
    client.abort();
    expect(await g.resolvePermission(pr(), client.signal)).toBe('passthrough');
    expect(ids).toEqual([]);
  });

  describe('pairing a request with its PreToolUse (#1126)', () => {
    const call = { toolName: 'Bash', toolInput: { command: 'git push' } };

    test('the paired PostToolUse closes the prompt; an identical call with another id does not', async () => {
      const g = gate();
      g.notePreToolUse({ ...call, toolUseId: 'tu-1' });
      let settled = false;
      const hook = g.resolvePermission(pr()).then((d) => {
        settled = true;
        return d;
      });
      const qid = ids[0] as UUID;
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-other' }, 'PostToolUse');
      // Untouched: still held, card still registered, nothing told the phone.
      await Bun.sleep(1);
      expect(settled).toBe(false);
      expect(registry.getQuestion(SID, qid)).not.toBeNull();
      expect(deadlines).toEqual([]);
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-1' }, 'PostToolUse');
      expect(await hook).toBe('passthrough');
      expect(g.hasOpenHookPrompt()).toBe(false);
    });

    test('the paired PostToolUse closes the prompt even when its input differs (#1127)', async () => {
      // Measured on Claude Code 2.1.287: an AskUserQuestion answered in the
      // terminal posts PostToolUse with `{questions, answers}`, and an
      // ExitPlanMode with `{}`, while the PreToolUse and PermissionRequest
      // carried the call's own input. The id is the same call.
      const g = gate();
      const plan = { plan: '# Plan', planFilePath: '/p.md' };
      g.notePreToolUse({ toolName: 'Bash', toolInput: plan, toolUseId: 'tu-plan' });
      const hook = g.resolvePermission(pr({ tool_input: plan }));
      const qid = ids[0] as UUID;
      // Another call's id never matches, whatever its input.
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: {}, toolUseId: 'tu-other' },
        'PostToolUse',
      );
      expect(registry.getQuestion(SID, qid)).not.toBeNull();
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: {}, toolUseId: 'tu-plan' },
        'PostToolUse',
      );
      expect(await hook).toBe('passthrough');
      expect(registry.getQuestion(SID, qid)).toBeNull();
      // Matched by id: closed, not released with a notice.
      expect(deadlines).toEqual([]);
      expect(resolved).toEqual([qid]);
      expect(g.hasOpenHookPrompt()).toBe(false);
    });

    describe('an unpaired AskUserQuestion / ExitPlanMode that finished (#1127 review S4)', () => {
      const AUQ = { questions: [{ question: 'Which?', options: ['A', 'B'] }] };
      const answered = { ...AUQ, answers: { 'Which?': 'A' } };
      const auq = (over: Partial<PermissionRequestHookInput> = {}) =>
        pr({ tool_name: 'AskUserQuestion', tool_input: AUQ, ...over });

      test('the one open hold of that tool and agent is released to the terminal', async () => {
        const g = gate();
        // No PreToolUse noted: the request is unpaired.
        const hook = g.resolvePermission(auq());
        const qid = ids[0] as UUID;
        g.cancelExternallyResolved(
          { toolName: 'AskUserQuestion', toolInput: answered, toolUseId: 'tu-x' },
          'PostToolUse',
          { toolFinished: true },
        );
        expect(await hook).toBe('passthrough');
        expect(registry.getQuestion(SID, qid)).toBeNull();
        expect(deadlines).toEqual([{ qid, registered: true, cause: 'released' }]);
        // Kept open for orphan suppression until a hook signal closes it.
        expect(g.hasOpenHookPrompt()).toBe(true);
      });

      test('the same for a plan, whose finished input is {}', async () => {
        const g = gate();
        const hook = g.resolvePermission(
          pr({ tool_name: 'ExitPlanMode', tool_input: { plan: '# P' }, permission_mode: 'plan' }),
        );
        g.cancelExternallyResolved({ toolName: 'ExitPlanMode', toolInput: {} }, 'PostToolUse', {
          toolFinished: true,
        });
        expect(await hook).toBe('passthrough');
        expect(deadlines.map((d) => d.cause)).toEqual(['released']);
      });

      test('nothing is released on a PreToolUse, for two open holds, for a hold paired to another call, or for another agent', async () => {
        const g = gate();
        const unpaired = g.resolvePermission(auq());
        const finished = { toolName: 'AskUserQuestion', toolInput: answered, toolUseId: 'tu-x' };
        // A PreToolUse is not a finished tool.
        g.cancelExternallyResolved(finished, 'PreToolUse');
        // Another agent's finished call.
        g.cancelExternallyResolved({ ...finished, agentId: 'agent-9' }, 'PostToolUse-subagent', {
          toolFinished: true,
        });
        expect(g.isHeld(ids[0] as UUID)).toBe(true);
        // Two open holds: no guess between them.
        const second = g.resolvePermission(
          auq({ tool_input: { questions: [{ question: 'Other?', options: ['C', 'D'] }] } }),
        );
        g.cancelExternallyResolved(finished, 'PostToolUse', { toolFinished: true });
        expect(g.isHeld(ids[0] as UUID)).toBe(true);
        expect(g.isHeld(ids[1] as UUID)).toBe(true);
        expect(deadlines).toEqual([]);
        g.forceRelease('test');
        await Promise.all([unpaired, second]);
      });

      test("a hold paired with its own PreToolUse is not released by another call's finish", async () => {
        const g = gate();
        g.notePreToolUse({ toolName: 'AskUserQuestion', toolInput: AUQ, toolUseId: 'tu-own' });
        const paired = g.resolvePermission(auq());
        const finished = { toolName: 'AskUserQuestion', toolInput: answered, toolUseId: 'tu-x' };
        g.cancelExternallyResolved(finished, 'PostToolUse', { toolFinished: true });
        expect(g.isHeld(ids[0] as UUID)).toBe(true);
        expect(deadlines).toEqual([]);
        // Its own finish closes it exactly (by id), no notice.
        g.cancelExternallyResolved({ ...finished, toolUseId: 'tu-own' }, 'PostToolUse', {
          toolFinished: true,
        });
        expect(await paired).toBe('passthrough');
        expect(deadlines).toEqual([]);
      });
    });

    test("pairing respects the agent: a request never takes another agent's identical call", async () => {
      const g = gate();
      // A subagent and the main agent run the identical command.
      g.notePreToolUse({ ...call, toolUseId: 'tu-sub', agentId: 'agent-1' });
      g.notePreToolUse({ ...call, toolUseId: 'tu-main' });
      const hook = g.resolvePermission(pr());
      // The main request paired with the main call, so the main call's
      // PostToolUse closes it exactly (no early release, no notice).
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-main' }, 'PostToolUse');
      expect(await hook).toBe('passthrough');
      expect(deadlines).toEqual([]);
      expect(g.hasOpenHookPrompt()).toBe(false);
    });

    test('two identical calls in flight: no pairing; a name + input match releases the hold to the terminal, never closes it', async () => {
      const g = gate();
      g.notePreToolUse({ ...call, toolUseId: 'tu-a' });
      g.notePreToolUse({ ...call, toolUseId: 'tu-b' });
      const hook = g.resolvePermission(pr());
      const qid = ids[0] as UUID;
      // Unpaired: either call's PostToolUse ends the hold. The worst case is
      // an early empty release, never a decision...
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-b' }, 'PostToolUse');
      expect(await hook).toBe('passthrough');
      expect(registry.getQuestion(SID, qid)).toBeNull();
      // Not silent: the phone is told while the card is still registered.
      expect(deadlines).toEqual([{ qid, registered: true, cause: 'released' }]);
      // ...and its dialog may still be up (the other call ran), so the prompt
      // stays open for the probe and is not retired by a late phone answer.
      expect(g.hasOpenHookPrompt()).toBe(true);
      g.retireQuestion(qid);
      expect(g.hasOpenHookPrompt()).toBe(true);
      // The next matching run closes it, and its notice clears.
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-a' }, 'PostToolUse');
      expect(g.hasOpenHookPrompt()).toBe(false);
      expect(noticesCleared).toEqual([qid]);
    });

    test('an identical unpaired re-request releases the earlier hold to the terminal', async () => {
      const g = gate();
      const first = g.resolvePermission(pr());
      const second = g.resolvePermission(pr());
      expect(await first).toBe('passthrough');
      expect(registry.getQuestion(SID, ids[0] as UUID)).toBeNull();
      expect(deadlines).toEqual([{ qid: ids[0] as UUID, registered: true, cause: 'released' }]);
      // Both prompts stay open: the first in the terminal, the second held.
      expect(g.answerHeld(ids[1] as UUID, { kind: 'option', option: YES })).toBe('resolved');
      expect(await second).toBe('allow');
      expect(g.hasOpenHookPrompt()).toBe(true);
      g.cancelStale('Stop', { mainOnly: true });
      expect(g.hasOpenHookPrompt()).toBe(false);
    });

    test('closed-hold memory and in-flight calls are bounded', async () => {
      const g = gate();
      for (let i = 0; i < 260; i++) {
        const hook = g.resolvePermission(pr({ tool_input: { command: `c${i}` } }));
        g.answerHeld(ids[i] as UUID, { kind: 'option', option: YES });
        await hook;
      }
      // The oldest ended hold has been forgotten; recent ones are remembered.
      expect(g.answerHeld(ids[0] as UUID, { kind: 'cancel' })).toBe('unknown');
      expect(g.answerHeld(ids[259] as UUID, { kind: 'cancel' })).toBe('closed');
      // Only the newest 64 unfinished calls stay pairable.
      for (let i = 0; i < 70; i++) {
        g.notePreToolUse({
          toolName: 'Bash',
          toolInput: { command: `p${i}` },
          toolUseId: `tu-${i}`,
        });
      }
      const oldest = g.resolvePermission(pr({ tool_input: { command: 'p0' } }));
      const newest = g.resolvePermission(pr({ tool_input: { command: 'p69' } }));
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'p69' }, toolUseId: 'tu-69' },
        'PostToolUse',
      );
      expect(await newest).toBe('passthrough');
      // p0 was evicted, so it is unpaired: an id-carrying event for it can
      // only release it to the terminal by name and input.
      g.cancelExternallyResolved(
        { toolName: 'Bash', toolInput: { command: 'p0' }, toolUseId: 'tu-0' },
        'PostToolUse',
      );
      expect(await oldest).toBe('passthrough');
      expect(g.hasOpenHookPrompt()).toBe(true);
    });

    test('two requests each paired with its own call stay separate holds', async () => {
      const g = gate();
      g.notePreToolUse({ ...call, toolUseId: 'tu-1' });
      const first = g.resolvePermission(pr());
      g.notePreToolUse({ ...call, toolUseId: 'tu-2' });
      const second = g.resolvePermission(pr());
      // The identical re-request did not cancel the first: different ids.
      expect(resolved).toEqual([]);
      g.answerHeld(ids[1] as UUID, { kind: 'option', option: NO });
      expect(await second).toBe('deny');
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-1' }, 'PostToolUse');
      expect(await first).toBe('passthrough');
    });

    test("a finished call cannot pair, and another agent's call never pairs", async () => {
      const g = gate();
      g.notePreToolUse({ ...call, toolUseId: 'tu-done' });
      g.noteToolUseEnded('tu-done');
      g.notePreToolUse({ ...call, toolUseId: 'tu-sub', agentId: 'agent-1' });
      const hook = g.resolvePermission(pr());
      // Unpaired, so a PostToolUse with any id falls back to name + input,
      // except the subagent's (agent scoping still holds).
      g.cancelExternallyResolved({ ...call, toolUseId: 'tu-sub', agentId: 'agent-1' }, 'x');
      expect(g.hasOpenHookPrompt()).toBe(true);
      g.cancelExternallyResolved(call, 'PostToolUse');
      expect(await hook).toBe('passthrough');
    });
  });

  describe('a held AskUserQuestion (#1127)', () => {
    const ONE = {
      questions: [{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Green' }] }],
    };
    const TWO = {
      questions: [
        ONE.questions[0],
        { question: 'Which fruits?', multiSelect: true, options: ['Apple', 'Cherry'] },
      ],
    };
    const ask = (toolInput: Record<string, unknown>) =>
      pr({ tool_name: 'AskUserQuestion', tool_input: toolInput });
    const GREEN: QuestionOption = {
      label: 'Green',
      value: '2',
      isRecommended: false,
      isYes: false,
      isNo: false,
    };

    test('selections answer every question: allow with the input echoed and the answers', async () => {
      const g = gate();
      const hook = g.resolvePermission(ask(TWO));
      const qid = ids[0] as UUID;
      expect(
        g.answerHeld(qid, {
          kind: 'selections',
          selections: [
            { questionIndex: 1, optionIndices: [1, 0] },
            { questionIndex: 0, optionIndices: [1] },
          ],
        }),
      ).toBe('resolved');
      expect(await hook).toEqual({
        behavior: 'allow',
        updatedInput: {
          ...TWO,
          answers: { 'Which color?': 'Green', 'Which fruits?': 'Apple, Cherry' },
        },
      });
      expect(g.hasOpenHookPrompt()).toBe(false);
    });

    test('an incomplete answer is refused and the hold stays; a complete one then resolves it', async () => {
      const g = gate();
      let settled = false;
      const hook = g.resolvePermission(ask(TWO)).then((d) => {
        settled = true;
        return d;
      });
      const qid = ids[0] as UUID;
      expect(
        g.answerHeld(qid, {
          kind: 'selections',
          selections: [{ questionIndex: 0, optionIndices: [0] }],
        }),
      ).toBe('refused');
      // A single pick or free text cannot answer two questions.
      expect(g.answerHeld(qid, { kind: 'option', option: GREEN })).toBe('refused');
      expect(g.answerHeld(qid, { kind: 'text', text: 'Teal' })).toBe('refused');
      await Bun.sleep(5);
      expect(settled).toBe(false);
      expect(registry.getQuestion(SID, qid)).not.toBeNull();
      expect(g.isHeld(qid)).toBe(true);
      expect(
        g.answerHeld(qid, {
          kind: 'selections',
          selections: [
            { questionIndex: 0, optionIndices: [0] },
            { questionIndex: 1, optionIndices: [0] },
          ],
        }),
      ).toBe('resolved');
      expect(await hook).toMatchObject({ behavior: 'allow' });
    });

    test('one single-select question takes a single pick or free text', async () => {
      const g = gate();
      const picked = g.resolvePermission(ask(ONE));
      expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: GREEN })).toBe('resolved');
      expect(await picked).toEqual({
        behavior: 'allow',
        updatedInput: { ...ONE, answers: { 'Which color?': 'Green' } },
      });
      const typed = g.resolvePermission(ask(ONE));
      expect(g.answerHeld(ids[1] as UUID, { kind: 'text', text: 'Teal' })).toBe('resolved');
      expect(await typed).toEqual({
        behavior: 'allow',
        updatedInput: { ...ONE, answers: { 'Which color?': 'Teal' } },
      });
    });

    test('a pick that is not the question own option is refused', async () => {
      const g = gate();
      const hook = g.resolvePermission(ask(ONE));
      const qid = ids[0] as UUID;
      expect(g.answerHeld(qid, { kind: 'option', option: { ...GREEN, value: '1' } })).toBe(
        'refused',
      );
      expect(g.answerHeld(qid, { kind: 'option', option: { ...GREEN, label: 'Blue' } })).toBe(
        'refused',
      );
      g.forceRelease('test');
      expect(await hook).toBe('passthrough');
    });

    test('Cancel denies with the dismissal message; nothing is typed', async () => {
      const g = gate();
      const hook = g.resolvePermission(ask(TWO));
      expect(g.answerHeld(ids[0] as UUID, { kind: 'cancel' })).toBe('resolved');
      expect(await hook).toEqual({
        behavior: 'deny',
        message: 'The user dismissed the question.',
      });
    });

    test('an ambiguous answer is refused on every kind of hold (#1127 review S1)', async () => {
      const g = gate();
      const asked = g.resolvePermission(ask(ONE));
      const binary = g.resolvePermission(pr({ tool_input: { command: 'ls' } }));
      const plan = g.resolvePermission(
        pr({ tool_name: 'ExitPlanMode', tool_input: { plan: '# P' }, permission_mode: 'plan' }),
      );
      for (const qid of ids) {
        expect(g.answerHeld(qid, { kind: 'ambiguous' })).toBe('refused');
        expect(g.isHeld(qid)).toBe(true);
      }
      g.forceRelease('test');
      expect(await Promise.all([asked, binary, plan])).toEqual([
        'passthrough',
        'passthrough',
        'passthrough',
      ]);
    });

    test('selections never answer a binary prompt', async () => {
      const g = gate();
      const hook = g.resolvePermission(pr());
      expect(
        g.answerHeld(ids[0] as UUID, {
          kind: 'selections',
          selections: [{ questionIndex: 0, optionIndices: [0] }],
        }),
      ).toBe('refused');
      g.forceRelease('test');
      expect(await hook).toBe('passthrough');
    });
  });

  describe('a held ExitPlanMode (#1127)', () => {
    const PLAN = { plan: '# Plan', planFilePath: '/p/plan.md' };
    const plan = () => pr({ tool_name: 'ExitPlanMode', tool_input: PLAN, permission_mode: 'plan' });
    const [ACCEPT_EDITS, MANUAL, KEEP] = exitPlanModeOptions() as [
      QuestionOption,
      QuestionOption,
      QuestionOption,
    ];

    test('each approval echoes the plan and sets its mode for the session', async () => {
      const g = gate();
      const a = g.resolvePermission(plan());
      expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: ACCEPT_EDITS })).toBe(
        'resolved',
      );
      expect(await a).toEqual({
        behavior: 'allow',
        updatedInput: PLAN,
        updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      });
      const b = g.resolvePermission(plan());
      expect(g.answerHeld(ids[1] as UUID, { kind: 'option', option: MANUAL })).toBe('resolved');
      expect(await b).toEqual({
        behavior: 'allow',
        updatedInput: PLAN,
        updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }],
      });
    });

    test("a subagent's plan (daemon mode) approves without changing the session mode (review S5)", async () => {
      const g = gate({ hasLocalTerminal: false });
      const sub = { agent_id: 'agent-1', agent_type: 'Plan' };
      const [approve] = exitPlanModeOptions(true) as [QuestionOption];
      const a = g.resolvePermission({ ...plan(), ...sub });
      const qid = ids[0] as UUID;
      // The main agent's mode-setting approvals are not this card's.
      expect(g.answerHeld(qid, { kind: 'option', option: ACCEPT_EDITS })).toBe('refused');
      expect(g.answerHeld(qid, { kind: 'option', option: MANUAL })).toBe('refused');
      expect(g.answerHeld(qid, { kind: 'option', option: approve })).toBe('resolved');
      expect(await a).toEqual({ behavior: 'allow', updatedInput: PLAN });
    });

    test('Keep planning denies with the message; Cancel keeps planning too', async () => {
      const g = gate();
      const a = g.resolvePermission(plan());
      g.answerHeld(ids[0] as UUID, { kind: 'option', option: KEEP, message: 'Add tests.' });
      expect(await a).toEqual({ behavior: 'deny', message: 'Add tests.' });
      const b = g.resolvePermission(plan());
      g.answerHeld(ids[1] as UUID, { kind: 'cancel' });
      expect(await b).toEqual({ behavior: 'deny', message: 'Keep planning.' });
    });

    test('a binary Yes, free text or selections are not plan answers', async () => {
      const g = gate();
      const hook = g.resolvePermission(plan());
      const qid = ids[0] as UUID;
      expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('refused');
      expect(g.answerHeld(qid, { kind: 'text', text: 'ship it' })).toBe('refused');
      expect(
        g.answerHeld(qid, {
          kind: 'selections',
          selections: [{ questionIndex: 0, optionIndices: [0] }],
        }),
      ).toBe('refused');
      expect(g.isHeld(qid)).toBe(true);
      g.forceRelease('test');
      expect(await hook).toBe('passthrough');
    });
  });

  test('Stop, SubagentStop-style sweeps and SessionEnd release a held hook empty', async () => {
    const g = gate();
    const atStop = g.resolvePermission(pr({ tool_input: { command: 'a' } }));
    g.cancelStale('Stop', { mainOnly: true });
    expect(await atStop).toBe('passthrough');
    const atEnd = g.resolvePermission(pr({ tool_input: { command: 'b' } }));
    g.cancelStale('SessionEnd');
    expect(await atEnd).toBe('passthrough');
    expect(resolved).toEqual(ids);
  });
});

// ---------------------------------------------------------------------------
// #1126: a background subagent's dialog does not render while its hook is
// held, so the route depends on whether the session has a local terminal.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate subagent routing by local terminal (#1126)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let ids: UUID[];
  let parks: PermissionRequestHookInput[];
  let noticesNow: PermissionRequestHookInput[];
  let pushedNow: UUID[];
  let noticesCleared: UUID[];

  function gate(hasLocalTerminal: boolean, over: Partial<PermissionRelayGateDeps> = {}) {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: typeof over.holdMs === 'number' ? over.holdMs : 60_000,
        hasLocalTerminal,
        escalate: () => {
          const id = generateId() as UUID;
          ids.push(id);
          return id;
        },
        parkForPTY: (i) => {
          parks.push(i);
          const id = generateId() as UUID;
          ids.push(id);
          return id;
        },
        pushTerminalNoticeNow: (i) => {
          noticesNow.push(i);
          const id = generateId() as UUID;
          ids.push(id);
          return id;
        },
        onHeldEscalate: (id) => {
          pushedNow.push(id);
        },
        onTerminalNoticeResolved: (id) => {
          noticesCleared.push(id);
        },
        ...over,
      },
      SID,
    );
  }

  const sub = (over: Partial<PermissionRequestHookInput> = {}) =>
    pr({ agent_id: 'agent-1', agent_type: 'general-purpose', ...over });
  const YES: QuestionOption = {
    label: 'Yes',
    value: '1',
    isRecommended: true,
    isYes: true,
    isNo: false,
  };

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    ids = [];
    parks = [];
    noticesNow = [];
    pushedNow = [];
    noticesCleared = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('with a local terminal: passthrough at once, parked for its render, nothing held', async () => {
    const g = gate(true);
    const input = sub();
    expect(await g.resolvePermission(input)).toBe('passthrough');
    expect(parks).toEqual([input]);
    expect(pushedNow).toEqual([]);
    expect(g.answerHeld(ids[0] as UUID, { kind: 'option', option: YES })).toBe('unknown');
    // Not rendered yet: it must not suppress a hook-less prompt's card (its
    // own render is matched through its parked record first).
    expect(g.hasOpenHookPrompt()).toBe(false);
    // Rendered: its dialog is on screen, so its redraws are echoes, not
    // orphans, for the entry's bounded lifetime (#1126 lead decision).
    g.noteTerminalNotice(ids[0] as UUID);
    expect(g.hasOpenHookPrompt()).toBe(true);
  });

  test('a rendered subagent prompt stops suppressing once it is older than the hold length', async () => {
    const g = gate(true, { holdMs: 25 });
    await g.resolvePermission(sub());
    g.noteTerminalNotice(ids[0] as UUID);
    expect(g.hasOpenHookPrompt()).toBe(true);
    await Bun.sleep(40);
    expect(g.hasOpenHookPrompt()).toBe(false);
  });

  test("a rendered subagent prompt stops suppressing at that agent's next tool call", async () => {
    const g = gate(true);
    await g.resolvePermission(sub());
    const qid = ids[0] as UUID;
    g.noteTerminalNotice(qid);
    expect(g.hasOpenHookPrompt()).toBe(true);
    g.noteAgentToolCall('agent-1', 'tu-next');
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(noticesCleared).toEqual([qid]);
  });

  test('a rendered notice is dismissed when the prompt resolves', async () => {
    const g = gate(true);
    await g.resolvePermission(sub());
    const qid = ids[0] as UUID;
    g.noteTerminalNotice(qid);
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, agentId: 'agent-1' },
      'PostToolUse-subagent',
    );
    expect(noticesCleared).toEqual([qid]);
    // A notice for a prompt no longer open is not tracked.
    g.noteTerminalNotice(qid);
    g.forceRelease('probe');
    expect(noticesCleared).toEqual([qid]);
  });

  test('with no render path the notice is pushed at once, and still dismissed on resolution', async () => {
    const g = gate(true, {
      parkForPTY: () => {
        throw new Error('test: park failed');
      },
    });
    const input = sub();
    expect(await g.resolvePermission(input)).toBe('passthrough');
    expect(noticesNow).toEqual([input]);
    g.cancelStaleForAgent('agent-1', 'SubagentStop');
    expect(noticesCleared).toEqual([ids[0] as UUID]);
  });

  test('without a local terminal: held and pushed like a main prompt, answerable from the phone', async () => {
    const g = gate(false);
    const hook = g.resolvePermission(sub());
    const qid = ids[0] as UUID;
    expect(parks).toEqual([]);
    expect(pushedNow).toEqual([qid]);
    // The lead idling does not release a subagent's hold (#711).
    g.cancelStale('Stop', { mainOnly: true });
    expect(g.answerHeld(qid, { kind: 'option', option: YES })).toBe('resolved');
    expect(await hook).toBe('allow');
  });

  test("without a local terminal: that agent's SubagentStop releases its hold empty", async () => {
    const g = gate(false);
    let settled = false;
    const hook = g.resolvePermission(sub()).then((d) => {
      settled = true;
      return d;
    });
    g.cancelStaleForAgent('agent-other', 'SubagentStop');
    await Bun.sleep(1);
    expect(settled).toBe(false);
    g.cancelStaleForAgent('agent-1', 'SubagentStop');
    expect(await hook).toBe('passthrough');
  });

  test('the hook-prompt probe ignores a held subagent prompt and counts a held main prompt (#1126)', async () => {
    const g = gate(false);
    const subHook = g.resolvePermission(sub());
    // Its dialog does not render while held, so a render is something else.
    expect(g.hasOpenHookPrompt()).toBe(false);
    expect(g.hasMainHold()).toBe(false);
    const mainHook = g.resolvePermission(pr({ tool_input: { command: 'make deploy' } }));
    expect(g.hasOpenHookPrompt()).toBe(true);
    expect(g.hasMainHold()).toBe(true);
    g.forceRelease('test');
    await Promise.all([subHook, mainHook]);
  });

  test("a subagent's prompt waiting in the terminal is cleared by that agent's next tool call (#1126)", async () => {
    // Daemon mode, deadline passed: the prompt is released to the terminal
    // with its notice out. A No answered there fires no hook.
    const g = gate(false, { holdMs: 5, onReleasedToTerminal: () => {} });
    const hook = g.resolvePermission(sub());
    const qid = ids[0] as UUID;
    expect(await hook).toBe('passthrough');
    // Another agent moving on, or this agent's call that has no id
    // relation, does not touch it until it is this agent's next call.
    g.noteAgentToolCall('agent-other', 'tu-x');
    g.noteAgentToolCall(undefined, 'tu-main');
    expect(noticesCleared).toEqual([]);
    g.noteAgentToolCall('agent-1', 'tu-next');
    expect(noticesCleared).toEqual([qid]);
    // Gone from the gate: a matching tool event later finds nothing.
    g.noteAgentToolCall('agent-1', 'tu-next-2');
    expect(noticesCleared).toEqual([qid]);
  });
});

// ---------------------------------------------------------------------------
// #799: a subagent/teammate permission question answered IN THE TERMINAL had
// NO removal path from sessionRegistry.currentQuestions -- parkSubagentForPTY
// never registered an openQuestionSignatures entry (only main-context
// escalateToUser did), so a matching subagent PreToolUse/PostToolUse could
// never find it to clean up. These tests exercise the fix: parkSubagentForPTY
// now registers an agent-scoped signature too.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate subagent external-resolution (#799)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let parkedIds: UUID[];

  function gate(
    opts: {
      onResolved?: (questionId: UUID, reason: 'cancelled') => void;
    } = {},
  ): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: 60_000,
        hasLocalTerminal: true,
        // Unused by these subagent-only tests (no main escalation is ever
        // driven), but PermissionRelayGateDeps requires it.
        escalate: () => generateId(),
        parkForPTY: () => {
          const id = generateId() as UUID;
          parkedIds.push(id);
          return id;
        },
        ...(opts.onResolved ? { onResolved: opts.onResolved } : {}),
      },
      SID,
    );
  }

  function pr(over: Partial<PermissionRequestHookInput> = {}): PermissionRequestHookInput {
    return {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
      agent_id: 'agent-1',
      agent_type: 'general-purpose',
      ...over,
    };
  }

  function stashQuestion(id: UUID, agentId: string): void {
    registry.addQuestion(SID, {
      id,
      text: 'proceed?',
      options: [{ value: 'y', label: 'Yes', isRecommended: true, isYes: true, isNo: false }],
      allowsFreeText: false,
      isAnswered: false,
      agentId,
    });
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    parkedIds = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('(a) a matching subagent tool signature resolves the parked/pushed question', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    stashQuestion(qid, 'agent-1');
    expect(registry.getQuestion(SID, qid)).not.toBeNull();

    // The user answered directly in the terminal: Claude now runs the tool.
    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, agentId: 'agent-1' },
      'PreToolUse-subagent',
    );

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });

  test('(a) the same signature match also works from the PostToolUse side', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    stashQuestion(qid, 'agent-1');

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, agentId: 'agent-1' },
      'PostToolUse-subagent',
    );

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });

  test('(b) a non-matching tool_input for the SAME agent leaves the parked question open', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    stashQuestion(qid, 'agent-1');

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'rm -rf /' }, agentId: 'agent-1' },
      'PreToolUse-subagent',
    );

    expect(registry.getQuestion(SID, qid)).not.toBeNull();
    expect(resolvedLog).toHaveLength(0);
  });

  test('(b) a matching signature from a DIFFERENT agent does not resolve this one', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr({ agent_id: 'agent-1' }))).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    stashQuestion(qid, 'agent-1');

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, agentId: 'agent-OTHER' },
      'PreToolUse-subagent',
    );

    expect(registry.getQuestion(SID, qid)).not.toBeNull();
    expect(resolvedLog).toHaveLength(0);
  });

  test('(b) a MAIN tool event (no agentId) never resolves a subagent-parked question with an identical signature', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    stashQuestion(qid, 'agent-1');

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' } }, // no agentId -> main
      'PreToolUse',
    );

    expect(registry.getQuestion(SID, qid)).not.toBeNull();
    expect(resolvedLog).toHaveLength(0);
  });

  test('a duplicate park for the SAME agent + signature cancels the stale earlier parked record', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const firstQid = parkedIds[0] as UUID;
    stashQuestion(firstQid, 'agent-1'); // its prompt rendered and was pushed
    // Claude re-issues the IDENTICAL PermissionRequest for the same agent.
    expect(await g.resolvePermission(pr())).toBe('passthrough');
    const secondQid = parkedIds[1] as UUID;
    expect(secondQid).not.toBe(firstQid);

    expect(resolvedLog).toEqual([{ qid: firstQid, reason: 'cancelled' }]);
  });

  test('a prompt that never rendered dismisses nothing when resolved, and is still untracked (#1125)', async () => {
    // Parked, never rendered, so never pushed: there is no card on any client
    // and nothing to dismiss. The signature must still go, or a later
    // matching tool event would find it again.
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr())).toBe('passthrough');

    g.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'git push' }, agentId: 'agent-1' },
      'PreToolUse-subagent',
    );

    expect(resolvedLog).toEqual([]);
    expect(g.forceRelease('probe')).toEqual({ resolved: 0 });
  });
});

// ---------------------------------------------------------------------------
// #799 part 2: a question REJECTED in the terminal never produces a matching
// tool call, so the signature-match funnel above can never catch it. Stop
// cannot fire ("Claude finished responding") while genuinely blocked
// rendering its own native passthrough prompt, so a MAIN-tagged signature
// still open when Stop(mainOnly) fires is resolved through the same funnel
// instead of a silent bookkeeping-only delete.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate Stop resolves a still-open MAIN passthrough question (#799 part 2)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let lastQuestionId: UUID | undefined;
  let parkedIds: UUID[];

  function gate(
    opts: {
      onResolved?: (questionId: UUID, reason: 'cancelled') => void;
    } = {},
  ): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: 60_000,
        hasLocalTerminal: true,
        escalate: () => {
          lastQuestionId = generateId();
          return lastQuestionId;
        },
        parkForPTY: () => {
          const id = generateId() as UUID;
          parkedIds.push(id);
          return id;
        },
        alwaysEscalateTools: new Set(),
        ...(opts.onResolved ? { onResolved: opts.onResolved } : {}),
      },
      SID,
    );
  }

  /** A multi-choice string-label permission escalates as a PASSTHROUGH,
   *  never held: the shape #799 targets (an answer given in the terminal
   *  fires nothing remi can pair). ExitPlanMode, the original example, is
   *  held since #1127. */
  function passthroughPr(): PermissionRequestHookInput {
    return {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'mcp__custom__choose',
      tool_input: {},
      permission_suggestions: ['Option A', 'Option B', 'Option C'],
    };
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    lastQuestionId = undefined;
    parkedIds = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('fires: Stop(mainOnly) resolves a still-open MAIN passthrough question (answered in the terminal)', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const qid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: qid,
      text: 'Accept plan?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });
    expect(registry.getQuestion(SID, qid)).not.toBeNull();

    g.cancelStale('Stop', { mainOnly: true });

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });

  test('never fires ambiguously: Stop(mainOnly) does not touch a still-open SUBAGENT question', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    // A still-open SUBAGENT escalation (#799: now also signature-registered,
    // tagged isSubagent -- this is exactly the entry Stop(mainOnly) must spare).
    const subagentPr: PermissionRequestHookInput = {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      agent_id: 'agent-1',
      agent_type: 'general-purpose',
    };
    expect(await g.resolvePermission(subagentPr)).toBe('passthrough');
    const subagentQid = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: subagentQid,
      text: 'ls?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });

    // A genuinely open MAIN question too, so the test proves Stop(mainOnly)
    // resolves ITS OWN kind while sparing the subagent's.
    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const mainQid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: mainQid,
      text: 'Accept plan?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });

    g.cancelStale('Stop', { mainOnly: true });

    expect(registry.getQuestion(SID, mainQid)).toBeNull(); // MAIN: resolved
    expect(registry.getQuestion(SID, subagentQid)).not.toBeNull(); // subagent: untouched
    expect(resolvedLog).toEqual([{ qid: mainQid, reason: 'cancelled' }]);
  });
});

// ---------------------------------------------------------------------------
// #948: `cancelStale`'s non-mainOnly (SessionEnd) branch, and `forceRelease`,
// used to be a silent `openQuestionSignatures.clear()` + `parkedInputs.clear()`
// -- exactly the "bookkeeping-only delete" the mainOnly Stop sweep's own
// comment (above) warns against. A PASSTHROUGH escalation (multi-choice /
// design, e.g. AskUserQuestion) is tracked ONLY in `openQuestionSignatures`,
// so a session that ends with no intervening `Stop` (e.g. killed or dropped
// mid-prompt) left its card sitting in the store with nothing left to
// resolve it. These tests exercise the fix: every survivor -- main OR
// subagent, unlike the mainOnly sweep -- is now routed through
// `resolveSupersededQuestion`, and prove the mainOnly Stop path is unchanged.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate full teardown resolves ALL survivors (#948)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let lastQuestionId: UUID | undefined;
  let parkedIds: UUID[];

  function gate(
    opts: {
      onResolved?: (questionId: UUID, reason: 'cancelled') => void;
    } = {},
  ): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: 60_000,
        hasLocalTerminal: true,
        escalate: () => {
          lastQuestionId = generateId();
          return lastQuestionId;
        },
        parkForPTY: () => {
          const id = generateId() as UUID;
          parkedIds.push(id);
          return id;
        },
        alwaysEscalateTools: new Set(['AskUserQuestion']),
        ...(opts.onResolved ? { onResolved: opts.onResolved } : {}),
      },
      SID,
    );
  }

  /** A multi-choice string-label permission escalates as a PASSTHROUGH,
   *  never held: the #948 repro shape. (#948 was found with AskUserQuestion,
   *  which is held since #1127; a hold is released by the same sweeps.) */
  function passthroughPr(): PermissionRequestHookInput {
    return {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'mcp__custom__choose',
      tool_input: { question: 'Which approach?' },
      permission_suggestions: ['Option A', 'Option B', 'Option C'],
    };
  }

  function subagentPr(agentId: string): PermissionRequestHookInput {
    return {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      agent_id: agentId,
      agent_type: 'general-purpose',
    };
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    lastQuestionId = undefined;
    parkedIds = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test('the #948 repro: SessionEnd with NO Stop in between resolves a still-open MAIN passthrough card', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const qid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: qid,
      text: 'Which approach?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });
    expect(registry.getQuestion(SID, qid)).not.toBeNull(); // store size 1 before

    g.cancelStale('SessionEnd'); // no mainOnly, no prior Stop -- real teardown

    expect(registry.getQuestion(SID, qid)).toBeNull(); // store size 0 after
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });

  test('a still-open SUBAGENT passthrough card is ALSO resolved on SessionEnd', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(subagentPr('agent-1'))).toBe('passthrough');
    const subagentQid = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: subagentQid,
      text: 'ls?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });
    expect(registry.getQuestion(SID, subagentQid)).not.toBeNull();

    g.cancelStale('SessionEnd');

    expect(registry.getQuestion(SID, subagentQid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid: subagentQid, reason: 'cancelled' }]);
  });

  test('Stop(mainOnly) still spares a subagent survivor exactly as before; a LATER SessionEnd then resolves it', async () => {
    // This is the regression guard: the fix must resolve every survivor on a
    // REAL teardown WITHOUT turning a mainOnly Stop into one.
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });

    expect(await g.resolvePermission(subagentPr('agent-1'))).toBe('passthrough');
    const subagentQid = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: subagentQid,
      text: 'ls?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });

    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const mainQid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: mainQid,
      text: 'Which approach?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });

    g.cancelStale('Stop', { mainOnly: true });
    expect(registry.getQuestion(SID, mainQid)).toBeNull(); // MAIN: resolved
    expect(registry.getQuestion(SID, subagentQid)).not.toBeNull(); // subagent: still spared
    expect(resolvedLog).toEqual([{ qid: mainQid, reason: 'cancelled' }]);

    // The teammate never fires its own SubagentStop; the session just ends.
    g.cancelStale('SessionEnd');
    expect(registry.getQuestion(SID, subagentQid)).toBeNull(); // now resolved too
    expect(resolvedLog).toEqual([
      { qid: mainQid, reason: 'cancelled' },
      { qid: subagentQid, reason: 'cancelled' },
    ]);
  });

  test('question_resolved fires once per resolved survivor -- one main, two subagent -- on a full teardown', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });

    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const mainQid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: mainQid,
      text: 'q1',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });

    expect(await g.resolvePermission(subagentPr('agent-1'))).toBe('passthrough');
    const subagentQid1 = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: subagentQid1,
      text: 'q2',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });

    expect(await g.resolvePermission(subagentPr('agent-2'))).toBe('passthrough');
    const subagentQid2 = parkedIds[1] as UUID;
    registry.addQuestion(SID, {
      id: subagentQid2,
      text: 'q3',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-2',
    });

    g.cancelStale('SessionEnd');

    expect(registry.getQuestion(SID, mainQid)).toBeNull();
    expect(registry.getQuestion(SID, subagentQid1)).toBeNull();
    expect(registry.getQuestion(SID, subagentQid2)).toBeNull();
    expect(resolvedLog).toHaveLength(3);
    const resolvedQids = resolvedLog.map((r) => r.qid);
    expect(resolvedQids).toContain(mainQid);
    expect(resolvedQids).toContain(subagentQid1);
    expect(resolvedQids).toContain(subagentQid2);
    expect(resolvedLog.every((r) => r.reason === 'cancelled')).toBe(true);
  });

  test('forceRelease (remi unstick) also resolves a still-open passthrough survivor, mirroring the teardown branch', async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(passthroughPr())).toBe('passthrough');
    const qid = lastQuestionId as UUID;
    registry.addQuestion(SID, {
      id: qid,
      text: 'Which approach?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
    });

    g.forceRelease('remi unstick');

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });
});

// ---------------------------------------------------------------------------
// #799 part 2, subagent mirror: cancelStaleForAgent, wired from SubagentStop.
// ---------------------------------------------------------------------------
describe('PermissionRelayGate cancelStaleForAgent (#799 part 2, subagent)', () => {
  const SID = generateId() as UUID;
  let registry: SessionRegistry;
  let parkedIds: UUID[];

  function gate(
    opts: {
      onResolved?: (questionId: UUID, reason: 'cancelled') => void;
    } = {},
  ): PermissionRelayGate {
    registry.registerSession(SID, '/d', fakePTY([]), {
      handleMessage: () => {},
      handleQuestion: () => {},
      handleStatusChange: () => {},
    } as never);
    return new PermissionRelayGate(
      {
        sessionRegistry: registry,
        isInSubagentContext: () => false,
        holdMs: 60_000,
        terminalPromptMs: 60_000,
        hasLocalTerminal: true,
        // Unused by these subagent-only tests (no main escalation is ever
        // driven), but PermissionRelayGateDeps requires it.
        escalate: () => generateId(),
        parkForPTY: () => {
          const id = generateId() as UUID;
          parkedIds.push(id);
          return id;
        },
        ...(opts.onResolved ? { onResolved: opts.onResolved } : {}),
      },
      SID,
    );
  }

  function pr(agentId: string, command: string): PermissionRequestHookInput {
    return {
      session_id: 'claude-test',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/d',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command },
      agent_id: agentId,
      agent_type: 'general-purpose',
    };
  }

  beforeEach(() => {
    registry = new SessionRegistry({ orphanTimeoutMs: 60000 });
    parkedIds = [];
    configureLogger({ writeLog: () => {} });
  });

  afterEach(async () => {
    __resetLoggerForTests();
    await registry.shutdown();
  });

  test("fires: SubagentStop resolves that agent's still-open question (denied in the terminal, no tool call ever followed)", async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr('agent-1', 'rm -rf /tmp/x'))).toBe('passthrough');
    const qid = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: qid,
      text: 'proceed?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });
    expect(registry.getQuestion(SID, qid)).not.toBeNull();

    g.cancelStaleForAgent('agent-1', 'SubagentStop');

    expect(registry.getQuestion(SID, qid)).toBeNull();
    expect(resolvedLog).toEqual([{ qid, reason: 'cancelled' }]);
  });

  test("never fires ambiguously: a DIFFERENT agent's SubagentStop does not resolve this agent's still-open question", async () => {
    const resolvedLog: Array<{ qid: UUID; reason: string }> = [];
    const g = gate({ onResolved: (qid, reason) => resolvedLog.push({ qid, reason }) });
    expect(await g.resolvePermission(pr('agent-1', 'ls'))).toBe('passthrough');
    const qid1 = parkedIds[0] as UUID;
    registry.addQuestion(SID, {
      id: qid1,
      text: 'proceed?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-1',
    });
    expect(await g.resolvePermission(pr('agent-2', 'ls'))).toBe('passthrough');
    const qid2 = parkedIds[1] as UUID;
    registry.addQuestion(SID, {
      id: qid2,
      text: 'proceed?',
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      agentId: 'agent-2',
    });

    g.cancelStaleForAgent('agent-1', 'SubagentStop');

    expect(registry.getQuestion(SID, qid1)).toBeNull(); // agent-1's is resolved
    expect(registry.getQuestion(SID, qid2)).not.toBeNull(); // agent-2's is untouched
    expect(resolvedLog).toEqual([{ qid: qid1, reason: 'cancelled' }]);
  });
});
