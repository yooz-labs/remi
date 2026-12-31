/**
 * Antigravity (`agy`) permission & question decision channel behind `DecisionChannel`.
 *
 * - Side-effect `PreToolUse` (`run_command|write_file|edit_file`) holds until either
 *   the phone answers (`allow`/`deny`), the Remi hold deadline fires (`{"decision":"ask"}`),
 *   the hook client aborts, or `forceRelease` / `dispose` ends the hold (`{"decision":"ask"}`).
 * - `ask_question` emits a `terminalOnly` (`answerPath: 'none'`, `cancelDismissesOnly: true`)
 *   notification card and immediately returns `{"decision":"allow"}` while staying tracked
 *   open in `hasOpenHookPrompt()` until `PostToolUse`, main `PreInvocation`, `Stop`,
 *   OSC 7501 `idle`, `noteTerminalEscape`, `forceRelease`, or the 24-hour leak-stop clears it.
 * - A side-effect call that is not held is `observed`: answered `ask` at once, with no card, push or
 *   status. So is a held call that the phone answered Yes, because agy 1.6.3 was seen to prompt for
 *   it all the same. While one is open, agy's own dialog may be on screen, so `hasOpenHookPrompt()`
 *   is true. It ends on `PostToolUse`, `Stop`, the next `PreInvocation`, a bare Escape, an OSC 7501
 *   `idle` report or `forceRelease`, and it never expires.
 * - Nothing is ever typed into an `agy` PTY for a permission or card answer; `answerHeld`
 *   returns `'closed'` (never `'unknown'`) for closed or unrecognized card ids.
 */

import { boundedEscape, generateId } from '@remi/shared';
import type { AgentStatus, Question, ResolvedBy, UUID } from '@remi/shared';

import type { SessionRegistry } from '../../session/session-registry.ts';
import {
  type AnswerCommit,
  type AnswerValidity,
  type HeldAnswer,
  type HeldAnswerOutcome,
  applyAnswerCommit,
} from '../decision.ts';
import type { DecisionChannel } from '../types.ts';
import { buildAgyPermissionCardContent, formatAgyAskQuestionCard } from './agy-tool-summary.ts';

export type AgyPreToolDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'deny'; readonly reason: string }
  | { readonly decision: 'ask' };

export interface AgyPreToolUseInput {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface AgyDecisionsDeps {
  readonly sessionId: UUID;
  readonly sessionRegistry: Pick<SessionRegistry, 'getQuestion' | 'removeQuestion'>;
  readonly holdMsForTool: (toolName: string) => number;
  readonly terminalPromptTtlMs?: number;
  readonly present: (
    question: Question,
    opts: { readonly held: boolean; readonly answerPath: 'structured' | 'none' },
  ) => void;
  readonly onQuestionResolved: (
    sessionId: UUID,
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ) => void;
  readonly onPromptStateChange: (status: AgentStatus | null) => void;
  readonly onDecisionApplied?: (decision: AgyPreToolDecision) => void;
  readonly onTerminalChoice?: () => void;
  readonly log: (message: string) => void;
}

const DENY_REASON_MAX = 500;
const CLOSED_MEMORY_MAX = 256;
const OPEN_TERMINAL_MAX = 64;
const DEFAULT_TERMINAL_PROMPT_LEAK_STOP_MS = 24 * 60 * 60 * 1000;

interface LiveHold {
  readonly kind: 'held';
  readonly questionId: UUID;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resolve: (decision: AgyPreToolDecision) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly deadlineAtMs: number;
  settled: boolean;
}

interface TerminalPromptEntry {
  readonly kind: 'terminal_only' | 'handback';
  questionId: UUID | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class AgyDecisions implements DecisionChannel {
  private readonly liveHolds = new Map<UUID, LiveHold>();
  private readonly terminalPrompts = new Map<string, TerminalPromptEntry>();
  private readonly terminalQuestionToKey = new Map<UUID, string>();
  /** Calls whose dialog, if agy shows one, Remi has no card for. By tool call id. */
  private readonly observed = new Map<string, 'pending' | 'dialog' | 'phone_allowed'>();
  private readonly closedIds = new Set<UUID>();
  private disposed = false;
  /** Set once the terminal exists. */
  reportsBlocked: (() => boolean) | undefined;

  constructor(private readonly deps: AgyDecisionsDeps) {}

  answerValidity(questionId: UUID): AnswerValidity {
    const hold = this.liveHolds.get(questionId);
    const question = this.deps.sessionRegistry.getQuestion(this.deps.sessionId, questionId);
    if (
      this.disposed ||
      hold === undefined ||
      hold.settled ||
      question === null ||
      question.isAnswered ||
      question.terminalOnly === true
    ) {
      return { kind: 'closed' };
    }
    return { kind: 'deadline', expiresAtMs: hold.deadlineAtMs };
  }

  /** Hold a side-effect `PreToolUse` (`run_command`, `write_file`, `edit_file`) for phone choice. */
  holdPreToolUse(
    input: AgyPreToolUseInput,
    attachAbort: (onAbort: () => void) => void,
  ): Promise<AgyPreToolDecision> {
    if (this.disposed) return Promise.resolve({ decision: 'ask' });

    const questionId = generateId();
    const content = buildAgyPermissionCardContent(input.toolName, input.args);
    const holdMs = Math.max(1000, this.deps.holdMsForTool(input.toolName));
    const deadlineAtMs = Date.now() + holdMs;

    const question: Question = {
      id: questionId,
      text: content.text,
      ...(content.detail !== undefined ? { detail: content.detail } : {}),
      options: [
        { label: 'Yes', value: '1', isRecommended: true, isYes: true, isNo: false },
        { label: 'No', value: '2', isRecommended: false, isYes: false, isNo: true },
      ],
      allowsFreeText: false,
      isAnswered: false,
      source: 'permission_request',
      kind: 'permission',
      pendingLabel: content.pendingLabel,
    };

    return new Promise<AgyPreToolDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.releaseHoldToTerminal(questionId, 'timeout');
      }, holdMs);
      timer.unref?.();

      const entry: LiveHold = {
        kind: 'held',
        questionId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        resolve,
        timer,
        deadlineAtMs,
        settled: false,
      };
      this.liveHolds.set(questionId, entry);

      try {
        this.deps.present(question, { held: true, answerPath: 'structured' });
      } catch (error) {
        clearTimeout(timer);
        this.liveHolds.delete(questionId);
        entry.settled = true;
        this.deps.log(
          `[Agy] could not present permission card (${error instanceof Error ? error.name : typeof error})`,
        );
        resolve({ decision: 'ask' });
        return;
      }

      attachAbort(() => {
        this.abortHold(questionId);
      });

      this.syncWaitingState();
    });
  }

  /** Record a side-effect call that Remi does not hold, and leave it to agy's own policy. */
  observePreToolUse(input: AgyPreToolUseInput): AgyPreToolDecision {
    if (!this.disposed) this.trackObserved(input.toolCallId);
    return { decision: 'ask' };
  }

  /**
   * Present an informational `terminalOnly` card for `ask_question` and return `allow`
   * immediately so `agy`'s interactive prompt renders at the terminal while `hasOpenHookPrompt()`
   * stays true until `PostToolUse`, main `PreInvocation`, `Stop`, OSC 7501 `idle`,
   * `noteTerminalEscape`, `forceRelease`, or the 24-hour leak-stop clears it.
   */
  presentAskQuestion(input: AgyPreToolUseInput): AgyPreToolDecision {
    if (this.disposed) return { decision: 'allow' };
    const questionId = generateId();
    const formatted = formatAgyAskQuestionCard(input.args);

    const question: Question = {
      id: questionId,
      text: formatted.text,
      options: [],
      allowsFreeText: false,
      isAnswered: false,
      source: 'permission_request',
      kind: 'permission',
      terminalOnly: true,
      cancelDismissesOnly: true,
      pendingLabel: formatted.pendingLabel,
    };

    const key = input.toolCallId || `ask:${questionId}`;
    this.trackTerminalPrompt(key, {
      kind: 'terminal_only',
      questionId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
    });
    this.terminalQuestionToKey.set(questionId, key);

    try {
      this.deps.present(question, { held: false, answerPath: 'none' });
    } catch (error) {
      const entry = this.terminalPrompts.get(key);
      if (entry !== undefined) {
        clearTimeout(entry.timer);
        this.terminalPrompts.delete(key);
      }
      this.terminalQuestionToKey.delete(questionId);
      this.deps.log(
        `[Agy] could not present ask_question card (${error instanceof Error ? error.name : typeof error})`,
      );
      return { decision: 'allow' };
    }

    this.syncWaitingState();
    return { decision: 'allow' };
  }

  answerHeld(questionId: UUID, answer: HeldAnswer, commit?: AnswerCommit): HeldAnswerOutcome {
    const terminalKey = this.terminalQuestionToKey.get(questionId);
    if (terminalKey !== undefined) {
      if (answer.kind !== 'cancel') return 'refused';
      this.terminalQuestionToKey.delete(questionId);
      // Cancel clears the phone card only while keeping the open terminal prompt guard
      // until PostToolUse / Stop confirms `ask_question` finished in the terminal.
      const existing = this.terminalPrompts.get(terminalKey);
      if (existing) {
        existing.questionId = null;
      }
      this.rememberClosed(questionId);
      return 'closed';
    }

    const hold = this.liveHolds.get(questionId);
    if (hold === undefined || hold.settled || this.disposed) {
      return 'closed';
    }

    const mapped = mapHeldAnswerToAgyDecision(answer);
    if (mapped === null) {
      return 'refused';
    }

    const committed = applyAnswerCommit(() => {
      const settled = this.settleHold(hold, mapped);
      if (settled && mapped.decision === 'allow')
        this.trackObserved(hold.toolCallId, 'phone_allowed');
      return settled;
    }, commit);
    if (committed.kind === 'refused') {
      return 'authority-refused';
    }

    this.deps.onDecisionApplied?.(mapped);
    this.syncWaitingState();
    return 'resolved';
  }

  retireQuestion(questionId: UUID): void {
    const terminalKey = this.terminalQuestionToKey.get(questionId);
    if (terminalKey !== undefined) {
      this.terminalQuestionToKey.delete(questionId);
      const existing = this.terminalPrompts.get(terminalKey);
      if (existing) {
        existing.questionId = null;
      }
      this.rememberClosed(questionId);
      return;
    }

    const hold = this.liveHolds.get(questionId);
    if (hold !== undefined) {
      this.settleHold(hold, { decision: 'ask' });
      this.syncWaitingState();
    }
  }

  isHeld(questionId: UUID): boolean {
    const hold = this.liveHolds.get(questionId);
    return hold !== undefined && !hold.settled;
  }

  /** True for any live hold or presented terminal prompt that QuestionStore must not evict. */
  isPinned(questionId: UUID): boolean {
    return this.isHeld(questionId) || this.terminalQuestionToKey.has(questionId);
  }

  hasMainHold(): boolean {
    return this.liveHolds.size > 0;
  }

  /** May a dialog of agy's be on screen? For anything that would type into the terminal. */
  hasOpenHookPrompt(): boolean {
    return this.hasWaitingPrompt() || this.observed.size > 0;
  }

  /**
   * Is a prompt waiting that Remi knows about? For the visible status: an observed call mostly just
   * runs, so it is not one.
   */
  hasWaitingPrompt(): boolean {
    return this.liveHolds.size > 0 || this.terminalPrompts.size > 0;
  }

  /** The terminal cannot name the tool call. Attribute evidence only to an unambiguous call. */
  noteObservedDialog(): void {
    if (this.observed.size !== 1 || this.hasWaitingPrompt()) return;
    for (const [id, state] of this.observed) {
      if (state === 'pending') this.observed.set(id, 'dialog');
    }
  }

  /** The turn moved on or ended, so no observed call can still have a dialog open. */
  endObserved(): void {
    this.observed.clear();
  }

  /** Main-session `PreInvocation` proves prior observed/terminal prompts finished without affecting live holds. */
  handlePreInvocation(): void {
    this.endObserved();
    if (this.terminalPrompts.size === 0) return;
    this.dismissTerminalCards('cancelled', 'harness', 'pre_invocation');
    this.syncWaitingState();
  }

  /** OSC 7501 `idle` outside alternate screen clears observed/terminal prompts without affecting live holds. */
  handleIdle(): void {
    this.endObserved();
    if (this.terminalPrompts.size === 0) return;
    this.dismissTerminalCards('cancelled', 'harness', 'agent_idle');
    this.syncWaitingState();
  }

  noteTerminalEscape(): void {
    this.endObserved();
    if (this.terminalPrompts.size === 0) return;
    this.dismissTerminalCards('cancelled', 'terminal');
    this.syncWaitingState();
  }

  forceRelease(reason: string): { resolved: number } {
    let resolved = 0;
    this.endObserved();

    for (const hold of [...this.liveHolds.values()]) {
      this.settleHold(hold, { decision: 'ask' });
      this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, hold.questionId, reason);
      this.safeOnQuestionResolved(hold.questionId, 'cancelled');
      resolved += 1;
    }

    resolved += this.dismissTerminalCards('cancelled');
    this.syncWaitingState();
    return { resolved };
  }

  handlePostToolUse(toolCallId: string): void {
    if (!toolCallId) return;
    const observed = this.observed.get(toolCallId);
    this.observed.delete(toolCallId);
    const entry = this.terminalPrompts.get(toolCallId);
    if (entry !== undefined) {
      this.terminalPrompts.delete(toolCallId);
      this.cleanupTerminalEntry(entry, 'answered', 'terminal', 'post_tool_use');
      this.syncWaitingState();
    }
    if (
      observed !== 'phone_allowed' &&
      (entry !== undefined || observed === 'dialog') &&
      !this.hasOpenHookPrompt()
    ) {
      this.deps.onTerminalChoice?.();
    }
  }

  handleStop(): void {
    this.endObserved();
    if (this.terminalPrompts.size === 0 && this.liveHolds.size === 0) return;
    for (const hold of [...this.liveHolds.values()]) {
      this.settleHold(hold, { decision: 'ask' });
      this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, hold.questionId, 'stop');
      this.safeOnQuestionResolved(hold.questionId, 'cancelled', 'harness');
    }
    this.dismissTerminalCards('cancelled', 'harness');
    this.syncWaitingState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.forceRelease('session disposed');
    this.closedIds.clear();
  }

  /** Without an id only the end of the turn can close it. */
  private trackObserved(toolCallId: string, state: 'pending' | 'phone_allowed' = 'pending'): void {
    this.observed.set(toolCallId || `observed:${generateId()}`, state);
  }

  private settleHold(hold: LiveHold, decision: AgyPreToolDecision): boolean {
    if (hold.settled) return false;
    hold.settled = true;
    clearTimeout(hold.timer);
    this.liveHolds.delete(hold.questionId);
    this.rememberClosed(hold.questionId);
    hold.resolve(decision);
    return true;
  }

  private releaseHoldToTerminal(questionId: UUID, resolvedBy: ResolvedBy): void {
    const hold = this.liveHolds.get(questionId);
    if (hold === undefined || hold.settled) return;
    const key = hold.toolCallId || `handback:${questionId}`;
    this.trackTerminalPrompt(key, {
      kind: 'handback',
      questionId: null,
      toolCallId: hold.toolCallId,
      toolName: hold.toolName,
    });
    this.settleHold(hold, { decision: 'ask' });
    this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, questionId, 'hold_deadline');
    this.safeOnQuestionResolved(questionId, 'cancelled', resolvedBy);
    this.syncWaitingState();
  }

  private abortHold(questionId: UUID): void {
    const hold = this.liveHolds.get(questionId);
    if (hold === undefined || hold.settled) return;
    this.settleHold(hold, { decision: 'ask' });
    this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, questionId, 'hook_aborted');
    this.safeOnQuestionResolved(questionId, 'cancelled');
    this.syncWaitingState();
  }

  private cleanupTerminalEntry(
    entry: TerminalPromptEntry,
    reason: 'answered' | 'cancelled',
    resolvedBy: ResolvedBy | undefined,
    removeSignal: string,
  ): number {
    clearTimeout(entry.timer);
    if (entry.questionId === null) return 0;
    this.terminalQuestionToKey.delete(entry.questionId);
    this.rememberClosed(entry.questionId);
    this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, entry.questionId, removeSignal);
    this.safeOnQuestionResolved(entry.questionId, reason, resolvedBy);
    return 1;
  }

  private dismissTerminalCards(
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
    removeSignal = 'terminal_prompt_cleared',
  ): number {
    let dismissed = 0;
    for (const [key, entry] of [...this.terminalPrompts.entries()]) {
      this.terminalPrompts.delete(key);
      dismissed += this.cleanupTerminalEntry(entry, reason, resolvedBy, removeSignal);
    }
    return dismissed;
  }

  private expireTerminalPrompt(key: string): void {
    if (this.disposed) return;
    const entry = this.terminalPrompts.get(key);
    if (entry === undefined) return;
    this.terminalPrompts.delete(key);
    this.cleanupTerminalEntry(entry, 'cancelled', 'timeout', 'terminal_prompt_ttl');
    this.syncWaitingState();
  }

  private trackTerminalPrompt(key: string, spec: Omit<TerminalPromptEntry, 'timer'>): void {
    const previous = this.terminalPrompts.get(key);
    if (previous !== undefined) {
      this.terminalPrompts.delete(key);
      this.cleanupTerminalEntry(previous, 'cancelled', undefined, 'terminal_prompt_replaced');
    }
    const rawTtl = this.deps.terminalPromptTtlMs ?? DEFAULT_TERMINAL_PROMPT_LEAK_STOP_MS;
    const ttlMs = Math.max(10, rawTtl);
    const timer = setTimeout(() => {
      this.expireTerminalPrompt(key);
    }, ttlMs);
    timer.unref?.();
    this.terminalPrompts.set(key, { ...spec, timer });
    if (this.terminalPrompts.size > OPEN_TERMINAL_MAX) {
      const oldestKey = this.terminalPrompts.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.terminalPrompts.get(oldestKey);
        this.terminalPrompts.delete(oldestKey);
        if (oldest !== undefined) {
          this.cleanupTerminalEntry(oldest, 'cancelled', 'timeout', 'terminal_prompt_evicted');
        }
      }
    }
  }

  private rememberClosed(questionId: UUID): void {
    this.closedIds.add(questionId);
    if (this.closedIds.size > CLOSED_MEMORY_MAX) {
      const oldest = this.closedIds.values().next().value;
      if (oldest !== undefined) this.closedIds.delete(oldest);
    }
  }

  private safeOnQuestionResolved(
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ): void {
    try {
      this.deps.onQuestionResolved(this.deps.sessionId, questionId, reason, resolvedBy);
    } catch (error) {
      this.deps.log(
        `[Agy] onQuestionResolved failed (${error instanceof Error ? error.name : typeof error})`,
      );
    }
  }

  private syncWaitingState(): void {
    if (this.disposed) return;
    this.deps.onPromptStateChange(this.hasWaitingPrompt() ? 'waiting' : null);
  }
}

function mapHeldAnswerToAgyDecision(answer: HeldAnswer): AgyPreToolDecision | null {
  switch (answer.kind) {
    case 'option': {
      const { option, message } = answer;
      if (option.isYes && !option.isNo) return { decision: 'allow' };
      if (option.isNo && !option.isYes) {
        const clean =
          typeof message === 'string' && message.trim().length > 0
            ? boundedEscape(message.trim(), DENY_REASON_MAX)
            : 'Denied from Remi';
        return { decision: 'deny', reason: clean };
      }
      return null;
    }
    case 'cancel':
      return { decision: 'deny', reason: 'Denied from Remi' };
    case 'text':
    case 'selections':
    case 'ambiguous':
      return null;
  }
}
