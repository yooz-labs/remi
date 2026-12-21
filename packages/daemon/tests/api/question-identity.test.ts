/**
 * Tests for single question identity (#887, Q2 of epic #885).
 *
 * Up to THREE ids used to exist for one logical prompt cycle:
 *   - `HookEventBridge.buildPermissionQuestion` mints one at hook arrival
 *     (`hook-event-bridge.ts`).
 *   - The PTY parser mints a FRESH one on every render
 *     (`question-parser.ts:275`), independent of the hook's.
 *   - `QuestionPresenceTracker.consumeAndMerge` used to build the pushed card
 *     from the PTY question (`...ptyQuestion` spread), so the card's `id`
 *     was the PTY's, not the hook's — the gate then had to
 *     `rekeySignatureToRendered` its own bookkeeping (`openQuestionSignatures`)
 *     to follow it (#814/#808).
 *
 * This suite wires the REAL pipeline the way `hook-bridge-setup.ts` does
 * (`HookEventBridge` + `QuestionPresenceTracker` + `PermissionRelayGate` +
 * `SessionRegistry`, no mocks) and proves the id-per-prompt-cycle count is 1:
 * the tracker now ADOPTS the hook's id at merge time, so a PTY render that
 * pairs with a parked hook record carries the ORIGINAL hook id, and no
 * re-keying is ever needed downstream.
 *
 * Since #1126 a parked subagent prompt (wrapper mode) renders into an
 * "answer at the terminal" notice, not a registered card, through the park's
 * `onRender` callback, exactly as `hook-bridge-setup.ts` wires it. The
 * identity it carries is what lets the gate dismiss that notice later.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateId } from '@remi/shared';
import type { Question, UUID } from '@remi/shared';
import { QuestionPresenceTracker } from '../../src/api/question-presence-tracker.ts';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import { HookEventBridge } from '../../src/hooks/hook-event-bridge.ts';
import type { PermissionRequestHookInput } from '../../src/hooks/index.ts';
import { PermissionRelayGate } from '../../src/permission-relay/permission-relay-gate.ts';
import type { PTYSession } from '../../src/pty/pty-session.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';

function fakePTY(submits: string[] = []): PTYSession {
  return {
    id: generateId(),
    isRunning: true,
    write: () => {},
    submitInput: async (v: string) => {
      submits.push(v);
    },
    close: async () => {},
  } as unknown as PTYSession;
}

/** A PermissionRequest hook input for a SUBAGENT-tagged Bash command (parks
 *  for its PTY render, #751 — the path where identity used to fork). */
function pr(command = 'git push origin main'): PermissionRequestHookInput {
  return {
    session_id: 'claude-session',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/repro',
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command },
    agent_id: 'agent-1',
    agent_type: 'code-reviewer',
    prompt_id: 'turn-123',
  };
}

/** What `question-parser.ts` would independently mint for the rendered
 *  prompt: a FRESH id every call (`createQuestion` -> `generateId()`), no
 *  relation at all to the hook's id. This is the id the tracker must now
 *  DISCARD when a hook record is present to pair with. */
function ptyRender(text = 'Do you want to proceed?'): Question {
  return {
    id: generateId(),
    text,
    options: [
      { label: 'Yes', value: '1', isRecommended: true, isYes: false, isNo: false },
      {
        label: "Yes, and don't ask again for git push commands",
        value: '2',
        isRecommended: false,
        isYes: false,
        isNo: false,
      },
      {
        label: 'No, and tell Claude what to do differently (esc)',
        value: '3',
        isRecommended: false,
        isYes: false,
        isNo: false,
      },
    ],
    allowsFreeText: false,
    isAnswered: false,
  };
}

/** Builds the real pipeline (SessionRegistry + QuestionPresenceTracker +
 *  HookEventBridge + PermissionRelayGate) the way `hook-bridge-setup.ts` wires
 *  it, minus the transcript/binder machinery this test does not exercise. */
function buildPipeline(submits: string[] = []): {
  SID: UUID;
  registry: SessionRegistry;
  tracker: QuestionPresenceTracker;
  gate: PermissionRelayGate;
  pushed: Question[];
  noticed: Question[];
  noticesCleared: UUID[];
} {
  const SID = generateId() as UUID;
  const registry = new SessionRegistry({ orphanTimeoutMs: 60_000 });
  registry.registerSession(SID, '/repro', fakePTY(submits), {
    handleMessage: () => {},
    handleQuestion: () => {},
    handleStatusChange: () => {},
  } as never);

  const pushed: Question[] = [];
  const noticed: Question[] = [];
  const noticesCleared: UUID[] = [];
  const tracker = new QuestionPresenceTracker(
    (q) => {
      pushed.push(q);
      registry.addQuestion(SID, q, 'tracker-push');
      return undefined;
    },
    { hasLiveQuestions: () => (registry.getSession(SID)?.currentQuestions.size ?? 0) > 0 },
  );

  const hookBridge = new HookEventBridge(SID, {
    onStatusChange: () => {},
    onQuestion: (q) => {
      if (q.source === 'permission_request' || q.source === 'notification') {
        tracker.recordPendingHook(q);
      }
      return undefined;
    },
  });

  const gate = new PermissionRelayGate(
    {
      sessionRegistry: registry,
      isInSubagentContext: () => false,
      holdMs: 60_000,
      terminalPromptMs: 60_000,
      hasLocalTerminal: true,
      escalate: (i) => hookBridge.handlePermissionRequest(i),
      parkForPTY: (i) => {
        const q = hookBridge.buildPermissionQuestion(i);
        tracker.parkAwaitingPTY(q, {
          onRender: (merged) => {
            noticed.push(merged);
          },
        });
        return q.id;
      },
      onTerminalNoticeResolved: (id) => {
        noticesCleared.push(id);
      },
    },
    SID,
  );

  return { SID, registry, tracker, gate, pushed, noticed, noticesCleared };
}

describe('single question identity across hook -> PTY-render (#887)', () => {
  beforeEach(() => {
    configureLogger({ writeLog: () => {} });
  });
  afterEach(async () => {
    __resetLoggerForTests();
  });

  test('parking never registers or pushes a question (park is silent, #751)', async () => {
    const { registry, gate, SID, pushed, noticed } = buildPipeline();
    const decision = await gate.resolvePermission(pr());
    expect(decision).toBe('passthrough'); // wrapper mode: passed to the terminal (#1126)
    expect(pushed).toHaveLength(0);
    expect(noticed).toHaveLength(0);
    expect(registry.getSession(SID)?.currentQuestions.size ?? 0).toBe(0);
    await registry.shutdown();
  });

  test('a parked prompt that renders is noticed under the HOOK id, not a fresh PTY id', async () => {
    const { registry, tracker, gate, SID, pushed, noticed } = buildPipeline();
    await gate.resolvePermission(pr());

    // The PTY parser independently mints its OWN id for the same logical
    // prompt (question-parser.ts:275) -- this is the id pre-#887 code would
    // have used.
    const render = ptyRender();
    tracker.onOrphanPTYPrompt(render);

    expect(noticed).toHaveLength(1);
    expect(noticed[0]?.id).not.toBe(render.id); // the PTY-minted id was discarded
    expect(noticed[0]?.text).toBe('code-reviewer · Bash: git push origin main');
    // #1126: informational only, so nothing is pushed or registered as a card.
    expect(pushed).toHaveLength(0);
    expect(registry.getSession(SID)?.currentQuestions.size ?? 0).toBe(0);
    await registry.shutdown();
  });

  test("exactly ONE id per prompt cycle: the gate's own bookkeeping resolves the noticed id directly", async () => {
    // Regression guard for the deleted `rekeySignatureToRendered`: the gate's
    // `openQuestionSignatures` entry, keyed at park time, is the same id the
    // render reports, with no intermediate step.
    const { registry, tracker, gate, noticed, noticesCleared } = buildPipeline();
    await gate.resolvePermission(pr('rm -rf build'));
    tracker.onOrphanPTYPrompt(ptyRender('reviewer · Bash: rm -rf build'));
    const noticedId = noticed[0]?.id as UUID;
    gate.noteTerminalNotice(noticedId);
    expect(noticesCleared).toEqual([]);

    // The subagent's tool now runs (approved in the terminal): the gate
    // resolves the noticed id itself, so that is the notice it clears.
    gate.cancelExternallyResolved(
      { toolName: 'Bash', toolInput: { command: 'rm -rf build' }, agentId: 'agent-1' },
      'PostToolUse-subagent',
    );
    expect(noticesCleared).toEqual([noticedId]);
    expect(noticed.map((q) => q.id)).toEqual([noticedId]);
    await registry.shutdown();
  });
});
