/**
 * One Antigravity ACP session (Card A3b): the `agy acp --stdio --process-per-session` process,
 * its bound ACP session, and the three things remi asks of it, all through one state machine:
 *
 * - `writer` (`HarnessPromptWriter`): the single, strictly idle-gated `session/prompt` writer.
 *   Human chat, a delegating parent's message and a question's answer all pass through
 *   `reserve`, which checks readiness, the caller's authority guard, the qualified policy and the
 *   workspace (Q1) and writes the frame in one synchronous step. The reservation is held until
 *   agy settles that exact request id. agy 1.5.31 disrupts a running turn when a second prompt
 *   arrives (S1), so a second prompt is never written while one is outstanding.
 * - `decisions` (`DecisionChannel`): `session/request_permission` holds, answered only by a
 *   human with the request's own `allow_once` / `reject_once` option ids, and `ask_question`
 *   cards. agy reports `ask_question` as a `pending` tool call, ends the turn, and takes the next
 *   `session/prompt` as the answer (S1), so a pending question refuses every normal prompt
 *   (`prompt_up`) and only the card's human answer is written, after the previous prompt
 *   settled.
 * - `chat` (`HarnessChat`): the session's semantic history, from `session/load`'s replay and the
 *   live turns. A replayed update never creates a card, a status change or an effect.
 *
 * Uncertainty is never retried. A prompt whose response is lost (timeout, process loss, a broken
 * link) or that agy answered with an error (part of its turn may have run) fences the writer for
 * the rest of this runtime; only a new launch, verified again, writes again. So does a forced
 * release (`remi unstick`) of a pending question: agy still takes the next prompt as its answer.
 *
 * Nothing here imports the daemon's handlers; `cli.ts` passes in what it needs. This file must
 * not import `hooks/`, `permission-relay/` or `transcript/` (harness-boundary.test.ts).
 */

import { boundedEscape, createTranscriptContent, generateId, now } from '@remi/shared';
import type {
  AgentStatus,
  Message,
  Question,
  QuestionOption,
  ResolvedBy,
  SessionIdentity,
  TranscriptContentMessage,
  UUID,
} from '@remi/shared';

import { MessageAPI } from '../../api/message-api.ts';
import type { SessionRegistry } from '../../session/session-registry.ts';
import {
  type AnswerCommit,
  AnswerDeliveryUncertainError,
  type AnswerValidity,
  type HeldAnswer,
  type HeldAnswerOutcome,
  applyAnswerCommit,
} from '../decision.ts';
import type {
  DecisionChannel,
  HarnessChat,
  HarnessPromptWriter,
  PromptSendOutcome,
  PromptSendStart,
  PromptWriterReadiness,
  PromptWriterRefusal,
  PromptWriterSource,
  SessionRuntime,
} from '../types.ts';
import { type AcpWorkspaceCheck, checkAcpWorkspace } from './acp-qualification.ts';
import { type AcpId, type AcpResponse, AcpTransport } from './acp-transport.ts';
import { buildAgyPermissionCardContent, formatAgyAskQuestionCard } from './agy-tool-summary.ts';

/** The ACP protocol version remi speaks and agy 1.5.31 answered (S1). */
export const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_SETUP_TIMEOUT_MS = 60_000;
const ANSWER_TEXT_MAX_BYTES = 4096;

const FORCE_RELEASED_NOTICE =
  "Antigravity chat is paused for this session: its question card was cleared, but Antigravity still takes the next message as that question's answer. Start a new session to chat again.";
const UNCERTAIN_NOTICE =
  'Antigravity chat is paused for this session: remi could not confirm what happened to the last input. Check the conversation; start a new session to chat again.';
const POLICY_CHANGED_NOTICE =
  'Antigravity chat is paused for this session: its qualified setup (binary, settings or user configuration) changed. Qualify it again, then start a new session.';
export const ANSWER_REFUSED_BUSY =
  'Antigravity is still finishing its turn; answer again in a moment.';
export const ANSWER_REFUSED_HELD = "Answer Antigravity's permission card first.";
export const ANSWER_REFUSED_HOOK =
  'The workspace now has Antigravity hooks or plugins, so remi did not send this answer. Remove them, then answer again.';
export const ANSWER_REFUSED_UNAVAILABLE =
  'Antigravity is not taking answers in this session right now; nothing was sent.';
export const ANSWER_REJECTED_DRIFT =
  "Antigravity's qualified setup changed, so this permission was rejected, not approved.";
const HISTORY_MAX = 2000;
const CLOSED_MEMORY_MAX = 512;

/** One MCP server for `session/new` / `session/load` (ACP `McpServerStdio`). */
export interface AcpMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
}

export interface AcpLaunchSpec {
  /** The pinned agy binary (the receipt's real path). */
  readonly command: string;
  readonly args: readonly string[];
  /** The complete child environment. */
  readonly env: Readonly<Record<string, string>>;
}

export interface AcpSessionDeps {
  readonly sessionId: UUID;
  readonly launch: AcpLaunchSpec;
  /** The working directory as given; the guard walks it and its canonical form (Q1). */
  readonly workingDirectory: string;
  /** An ACP session id to `session/load`, already matched to this workspace and policy. */
  readonly loadSessionId: string | null;
  /** The MCP servers to enroll (M1's shim for a qualified parent; none otherwise). */
  readonly mcpServers: readonly AcpMcpServer[];
  /** The qualified policy, re-read; a reason when it drifted (the writer is then fenced). */
  readonly checkPolicy: () => string | null;
  /**
   * The session's durable harness identity, read fresh before every prompt write (the binding
   * store on disk). A prompt is written only when it is `agy` and names this writer's ACP
   * session; a missing, unreadable or different binding refuses the write before any frame.
   */
  readonly readBinding: () => SessionIdentity | null;
  readonly checkWorkspace?: (cwd: string) => AcpWorkspaceCheck;
  readonly sessionRegistry: Pick<SessionRegistry, 'getQuestion' | 'removeQuestion'>;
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
  readonly onStatus: (status: AgentStatus) => void;
  /** A live transcript message (never called for replayed history). */
  readonly emitTranscript: (message: TranscriptContentMessage) => void;
  readonly onSystemNotice: (text: string) => void;
  /** The ACP session id once agy returned it (or the loaded one). */
  readonly onBound: (acpSessionId: string) => void;
  /** The process ended; called once. */
  readonly onExit: (code: number | null) => void;
  /** A prompt settled with a stop reason (a finished turn). */
  readonly onTurnEnd?: (turn: {
    readonly stopReason: string;
    readonly lastAssistantMessage: string | undefined;
  }) => void;
  /** A prompt's response was lost or agy answered it with an error. */
  readonly onTurnFailed?: (reason: string) => void;
  readonly log: (message: string) => void;
  readonly onFrame?: (direction: 'c2s' | 's2c', frame: unknown) => void;
  readonly setupTimeoutMs?: number;
  readonly promptTimeoutMs?: number;
  readonly maxBulletLength?: number;
  readonly clientVersion?: string;
}

/** Why setup refused or failed; the launch reports it and nothing else runs. */
export class AcpSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpSetupError';
  }
}

type Phase = 'new' | 'starting' | 'ready' | 'ended';

interface Reservation {
  readonly id: AcpId;
  readonly source: PromptWriterSource | 'answer';
  readonly settled: Promise<PromptSendOutcome>;
}

interface PermissionHold {
  readonly questionId: UUID;
  readonly requestId: AcpId;
  readonly allowOptionId: string;
  readonly rejectOptionId: string;
  readonly toolCallId: string;
  settled: boolean;
}

interface PendingQuestion {
  readonly questionId: UUID;
  readonly toolCallId: string;
  readonly options: readonly QuestionOption[];
  /** `answering` once its answer prompt was written; `uncertain` once that outcome was lost. */
  state: 'open' | 'answering' | 'uncertain';
  /** How agy ended the tool call, once it did (`completed` is the only delivered answer). */
  closedAs?: 'completed' | 'failed';
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The questions array of an `ask_question` tool call, from `rawInput` or `args`. */
function askQuestionArgs(update: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ['rawInput', 'args']) {
    const value = update[key];
    if (isRecord(value) && Array.isArray(value['questions'])) return value;
  }
  return null;
}

function isAskQuestion(update: Record<string, unknown>): boolean {
  return update['name'] === 'ask_question' && askQuestionArgs(update) !== null;
}

/** The options of a single single-select question, or none (free text only). */
function askQuestionOptions(args: Record<string, unknown>): QuestionOption[] {
  const questions = args['questions'];
  if (!Array.isArray(questions) || questions.length !== 1) return [];
  const only = questions[0];
  if (!isRecord(only) || only['is_multi_select'] === true) return [];
  const options = only['options'];
  if (!Array.isArray(options)) return [];
  const labels = options
    .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
    .slice(0, 12);
  return labels.map((label, i) => ({
    label: boundedEscape(label, 200),
    value: String(i + 1),
    isRecommended: false,
    isYes: false,
    isNo: false,
  }));
}

/** A human's answer text is one bounded line with no control characters but newlines. */
function answerTextRefusal(text: string): boolean {
  if (text.trim().length === 0) return true;
  if (Buffer.byteLength(text, 'utf8') > ANSWER_TEXT_MAX_BYTES) return true;
  return /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(text);
}

export class AcpAgySession {
  readonly runtime: SessionRuntime;
  readonly writer: HarnessPromptWriter;
  readonly decisions: DecisionChannel;
  readonly chat: HarnessChat;

  private readonly transport: AcpTransport;
  private readonly structurer: MessageAPI;
  private readonly checkWorkspace: (cwd: string) => AcpWorkspaceCheck;
  private phase: Phase = 'new';
  private acpSessionId: string | null = null;
  /** Set once an outcome was lost or the policy drifted: nothing is written again. */
  private fenceReason: string | null = null;
  private reservation: Reservation | null = null;
  private readonly holds = new Map<UUID, PermissionHold>();
  private readonly questions = new Map<string, PendingQuestion>();
  private readonly questionIds = new Map<UUID, string>();
  private readonly questionArgs = new Map<string, Record<string, unknown>>();
  /** Why the harness last refused or closed an answer, by card; read once. */
  private readonly answerRefusals = new Map<UUID, string>();
  private readonly closedToolCalls = new Set<string>();
  private readonly closedQuestionIds = new Set<UUID>();
  private readonly history: TranscriptContentMessage[] = [];
  private loading = false;
  /** An `ask_question` the replay left pending: the load is refused. */
  private replayedPendingQuestion = false;
  private readonly pendingReplayQuestions = new Set<string>();
  private assistantBuffer = '';
  private lastAssistant: string | undefined;
  private incarnationKey: string;
  private exitReported = false;
  /** Setup finished once; only then is the process's exit the session's end (Stop included). */
  private setupCompleted = false;
  private reportedStatus: AgentStatus | null = null;

  constructor(private readonly deps: AcpSessionDeps) {
    this.incarnationKey = generateId();
    this.checkWorkspace = deps.checkWorkspace ?? checkAcpWorkspace;
    this.structurer = new MessageAPI({
      sessionId: deps.sessionId,
      ...(deps.maxBulletLength !== undefined ? { maxBulletLength: deps.maxBulletLength } : {}),
    });
    this.transport = new AcpTransport({
      command: deps.launch.command,
      args: deps.launch.args,
      cwd: deps.workingDirectory,
      env: deps.launch.env,
      events: {
        onNotification: (method, params) => this.onNotification(method, params),
        onRequest: (id, method, params) => this.onRequest(id, method, params),
        onFault: (reason) => this.fence(`the link failed: ${reason}`),
        onExit: (code) => this.onProcessExit(code),
        ...(deps.onFrame !== undefined && { onFrame: deps.onFrame }),
      },
    });
    const transport = this.transport;
    this.runtime = {
      get isRunning() {
        return transport.isRunning;
      },
      get childPid() {
        return transport.pid;
      },
      close: () => this.close(),
    };
    this.writer = {
      incarnation: () => this.incarnation(),
      readiness: () => this.readiness(),
      send: (text, source, guard) => this.reserve(text, source, guard),
      cancel: () => this.cancel(),
      retired: () => this.retired,
      boundSessionId: () => this.acpSessionId,
    };
    this.decisions = this.buildDecisions();
    this.chat = { readHistory: async (emit) => this.readHistory(emit) };
  }

  /** The bound ACP session id, once known. */
  get boundSessionId(): string | null {
    return this.acpSessionId;
  }

  get isFenced(): boolean {
    return this.fenceReason !== null;
  }

  // -------------------------------------------------------------------------
  // Lifecycle

  /**
   * Spawn agy, check the protocol, then check the workspace and create or load the session.
   * Rejects (after ending the process) when any step refuses; nothing is retried.
   */
  async start(): Promise<void> {
    if (this.phase !== 'new') throw new AcpSetupError('the ACP session was already started');
    this.phase = 'starting';
    this.publishStatus('starting');
    try {
      this.transport.start();
      const setupMs = this.deps.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
      const init = await this.transport.request(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'remi', version: this.deps.clientVersion ?? '0' },
        },
        setupMs,
      ).response;
      const initResult = this.expectResult(init, 'initialize');
      if (!isRecord(initResult) || initResult['protocolVersion'] !== ACP_PROTOCOL_VERSION) {
        throw new AcpSetupError('Antigravity did not agree to ACP protocol version 1');
      }
      const loadId = this.deps.loadSessionId;
      if (loadId !== null) {
        const caps = initResult['agentCapabilities'];
        if (!isRecord(caps) || caps['loadSession'] !== true) {
          throw new AcpSetupError('Antigravity does not offer session/load');
        }
      }
      // Q1: the workspace and its discovery roots, immediately before the session request.
      const cwd = this.workspaceOrRefusal();
      if (loadId === null) {
        const created = await this.transport.request(
          'session/new',
          { cwd, mcpServers: this.deps.mcpServers },
          setupMs,
        ).response;
        const result = this.expectResult(created, 'session/new');
        const id = isRecord(result) ? result['sessionId'] : undefined;
        if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
          throw new AcpSetupError('Antigravity returned no session id');
        }
        this.acpSessionId = id;
      } else {
        // Replayed updates for this id arrive before the response; they are history only.
        this.acpSessionId = loadId;
        this.loading = true;
        let loaded: AcpResponse;
        try {
          loaded = await this.transport.request(
            'session/load',
            { sessionId: loadId, cwd, mcpServers: this.deps.mcpServers },
            setupMs,
          ).response;
        } finally {
          this.loading = false;
        }
        this.expectResult(loaded, 'session/load');
        this.flushAssistant(false);
        if (this.replayedPendingQuestion) {
          throw new AcpSetupError(
            'the stored Antigravity session ends with an unanswered question; it was not loaded',
          );
        }
      }
      if (!this.transport.isUsable) throw new AcpSetupError('the Antigravity process ended');
      this.phase = 'ready';
      this.incarnationKey = `${this.transport.pid ?? 'x'}:${this.acpSessionId}:${generateId()}`;
      this.deps.onBound(this.acpSessionId);
      this.publishStatus('idle');
      // Only now is the process's exit the session's end (a throw above is a setup failure).
      this.setupCompleted = true;
    } catch (error) {
      this.phase = 'ended';
      await this.transport.close().catch(() => {});
      if (error instanceof AcpSetupError) throw error;
      throw new AcpSetupError(`Antigravity ACP setup failed (${errorName(error)})`);
    }
  }

  private expectResult(response: AcpResponse, method: string): unknown {
    if (response.kind === 'result') return response.result;
    if (response.kind === 'error') {
      throw new AcpSetupError(
        `Antigravity refused ${method}: ${boundedEscape(response.error.message, 200)}`,
      );
    }
    throw new AcpSetupError(`Antigravity did not answer ${method} (${response.reason})`);
  }

  private workspaceOrRefusal(): string {
    const check = this.checkWorkspace(this.deps.workingDirectory);
    if (!check.ok) {
      throw new AcpSetupError(
        `the workspace has Antigravity customization remi does not allow (${check.reason}: ${boundedEscape(check.detail, 120)}); nothing was changed`,
      );
    }
    return check.canonicalCwd;
  }

  /**
   * End the session: every hold is answered with its reject option (never approved), every card
   * is dismissed, a running prompt is cancelled, then the process group is ended.
   */
  async close(): Promise<void> {
    this.releaseDecisions('stop');
    if (this.reservation !== null && this.acpSessionId !== null) {
      this.transport.notify('session/cancel', { sessionId: this.acpSessionId });
    }
    this.phase = 'ended';
    await this.transport.close();
  }

  dispose(): void {
    if (this.phase === 'ended' && !this.transport.isRunning) return;
    void this.close().catch(() => {});
  }

  private onProcessExit(code: number | null): void {
    const wasReady = this.setupCompleted;
    this.phase = 'ended';
    this.releaseDecisions('exit');
    // Before setup finished, `start()` rejects with the reason and the launch exits with its own
    // code; reporting a process exit too would race it.
    if (!wasReady || this.exitReported) return;
    this.exitReported = true;
    try {
      this.deps.onExit(code);
    } catch (error) {
      this.deps.log(`[AgyAcp] exit bookkeeping failed (${errorName(error)})`);
    }
  }

  private fence(reason: string, notice: string = UNCERTAIN_NOTICE): void {
    if (this.fenceReason !== null) return;
    this.fenceReason = reason;
    this.deps.log(`[AgyAcp] the writer is fenced: ${reason}`);
    try {
      this.deps.onSystemNotice(notice);
    } catch {
      // the notice is best effort
    }
  }

  // -------------------------------------------------------------------------
  // The writer

  /** True once the writer is fenced or the session ended: it never writes again. */
  get retired(): boolean {
    return this.fenceReason !== null || this.phase === 'ended';
  }

  private incarnation(): string | null {
    if (this.phase !== 'ready' || this.fenceReason !== null || !this.transport.isUsable) {
      return null;
    }
    return this.incarnationKey;
  }

  private hasPendingDecision(): boolean {
    return this.holds.size > 0 || this.questions.size > 0;
  }

  private readiness(): PromptWriterReadiness {
    if (this.incarnation() === null) return 'unavailable';
    if (this.reservation !== null) return 'busy';
    if (this.hasPendingDecision()) return 'prompt_up';
    return 'ready';
  }

  /**
   * The one place a `session/prompt` is written. Synchronous from the readiness read to the
   * frame write: no other prompt, answer or permission change can interleave.
   */
  private reserve(text: string, source: PromptWriterSource, guard: () => boolean): PromptSendStart {
    const ready = this.readiness();
    if (ready !== 'ready') return { kind: 'refused', code: ready };
    return this.writePrompt(text, source, guard);
  }

  /** Readiness was checked by the caller (a normal prompt, or a matched answer). */
  private writePrompt(
    text: string,
    source: PromptWriterSource | 'answer',
    guard: () => boolean,
  ): PromptSendStart {
    const refuse = (code: PromptWriterRefusal): PromptSendStart => ({ kind: 'refused', code });
    if (this.acpSessionId === null || this.reservation !== null) return refuse('unavailable');
    const drift = this.deps.checkPolicy();
    if (drift !== null) {
      this.fence(`the qualified policy changed: ${drift}`, POLICY_CHANGED_NOTICE);
      return refuse('unavailable');
    }
    // Q1: the final workspace check, with no await between it and the write. agy reloads hooks
    // at the start of the prompt, so a hook created after this line can still load (accepted).
    const workspace = this.checkWorkspace(this.deps.workingDirectory);
    if (!workspace.ok) {
      this.deps.log(`[AgyAcp] prompt refused before any frame: workspace ${workspace.reason}`);
      return refuse(
        workspace.reason === 'customization_present' || workspace.reason === 'linked_root'
          ? 'hook_present'
          : 'unavailable',
      );
    }
    // The durable binding, read fresh: it must be agy's and name the very session this writer
    // sends to, before the caller's guard can claim the write (an answer's commit included).
    const binding = this.bindingRefusal(this.acpSessionId);
    if (binding !== null) {
      this.deps.log(`[AgyAcp] prompt refused before any frame: binding ${binding}`);
      return refuse('unavailable');
    }
    // The caller's authority last, immediately before the frame (it may claim the turn).
    let allowed: boolean;
    try {
      allowed = guard();
    } catch {
      allowed = false;
    }
    if (!allowed) return refuse('unavailable');
    const { id, response } = this.transport.request(
      'session/prompt',
      { sessionId: this.acpSessionId, prompt: [{ type: 'text', text }] },
      // No deadline by default: a turn waits on a human permission card for as long as it takes,
      // as a Codex approval does. Process loss, a broken link and Stop still settle it.
      this.deps.promptTimeoutMs,
    );
    const settled = response.then((r) => this.settlePrompt(id, r));
    const reservation: Reservation = { id, source, settled };
    this.reservation = reservation;
    this.recordUserText(text);
    this.assistantBuffer = '';
    this.publishStatus('thinking');
    return { kind: 'sent', settled };
  }

  /** Why the durable binding does not name `acpSessionId` as agy's session; null when it does. */
  private bindingRefusal(acpSessionId: string): string | null {
    let identity: SessionIdentity | null;
    try {
      identity = this.deps.readBinding();
    } catch {
      return 'unreadable';
    }
    if (identity === null) return 'missing';
    if (identity.harness !== 'agy') return 'of another harness';
    if (identity.harnessSessionId !== acpSessionId) return 'names another session';
    return null;
  }

  private settlePrompt(id: AcpId, response: AcpResponse): PromptSendOutcome {
    if (this.reservation?.id !== id) {
      // Only the exact reservation's response may restore idle; anything else is a fault.
      this.fence('a prompt settled that was not the outstanding one');
      return { kind: 'uncertain' };
    }
    const source = this.reservation.source;
    this.reservation = null;
    let outcome: PromptSendOutcome;
    if (response.kind === 'result') {
      const stop = isRecord(response.result) ? response.result['stopReason'] : undefined;
      if (typeof stop === 'string' && stop.length > 0) {
        outcome = { kind: 'accepted', stopReason: boundedEscape(stop, 40) };
      } else {
        this.fence('a prompt settled without a stop reason');
        outcome = { kind: 'uncertain' };
      }
    } else if (response.kind === 'error') {
      // agy answered, but an error can follow partial effects (a tool already ran), and no error
      // agy sends establishes that nothing ran: the runtime's state is unknown, so it is fenced
      // like a lost outcome. The sender still hears agy's own error (never "delivered").
      outcome = { kind: 'rejected', reason: boundedEscape(response.error.message, 200) };
      this.fence('agy answered a prompt with an error; part of its turn may have run');
    } else {
      this.fence(`a prompt's response was lost (${response.reason})`);
      outcome = { kind: 'uncertain' };
    }
    if (source === 'answer') this.settleAnswer(outcome);
    this.endTurn(outcome);
    return outcome;
  }

  private endTurn(outcome: PromptSendOutcome): void {
    const last = this.flushAssistant(true);
    if (outcome.kind === 'accepted') {
      try {
        this.deps.onTurnEnd?.({ stopReason: outcome.stopReason, lastAssistantMessage: last });
      } catch (error) {
        this.deps.log(`[AgyAcp] turn bookkeeping failed (${errorName(error)})`);
      }
    } else {
      try {
        this.deps.onTurnFailed?.(outcome.kind === 'rejected' ? outcome.reason : 'uncertain');
      } catch (error) {
        this.deps.log(`[AgyAcp] turn bookkeeping failed (${errorName(error)})`);
      }
    }
    this.syncStatus();
  }

  /** An authorized cancel of the running prompt: `session/cancel`, which agy settles. */
  private cancel(): boolean {
    if (this.reservation === null || this.acpSessionId === null) return false;
    // ACP: a cancelled turn's pending permission requests are answered `cancelled`.
    for (const hold of [...this.holds.values()]) {
      this.settleHold(hold, 'cancelled', 'cancelled', 'harness');
    }
    return this.transport.notify('session/cancel', { sessionId: this.acpSessionId });
  }

  // -------------------------------------------------------------------------
  // Incoming frames

  private onNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) return;
    if (params['sessionId'] !== this.acpSessionId || this.acpSessionId === null) {
      this.deps.log('[AgyAcp] ignored an update for another session');
      return;
    }
    const update = params['update'];
    if (!isRecord(update)) return;
    const kind = update['sessionUpdate'];
    if (this.loading) {
      this.replayUpdate(kind, update);
      return;
    }
    switch (kind) {
      case 'agent_message_chunk': {
        const content = update['content'];
        if (
          isRecord(content) &&
          content['type'] === 'text' &&
          typeof content['text'] === 'string'
        ) {
          this.assistantBuffer += content['text'];
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onToolCall(update);
        return;
      default:
        return;
    }
  }

  private replayUpdate(kind: unknown, update: Record<string, unknown>): void {
    const content = update['content'];
    const text =
      isRecord(content) && content['type'] === 'text' && typeof content['text'] === 'string'
        ? content['text']
        : null;
    if (kind === 'user_message_chunk' && text !== null) {
      this.flushAssistant(false);
      this.pushHistory('user', text, false);
    } else if (kind === 'agent_message_chunk' && text !== null) {
      this.assistantBuffer += text;
    } else if ((kind === 'tool_call' || kind === 'tool_call_update') && isAskQuestion(update)) {
      const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : '';
      const status = update['status'];
      if (status === 'pending' || status === 'in_progress') {
        this.replayedPendingQuestion = true;
        this.closedToolCalls.delete(toolCallId);
        this.pendingReplayQuestions.add(toolCallId);
      } else {
        this.pendingReplayQuestions.delete(toolCallId);
        this.replayedPendingQuestion = this.pendingReplayQuestions.size > 0;
      }
    }
  }

  private onToolCall(update: Record<string, unknown>): void {
    const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : '';
    if (toolCallId === '') return;
    this.flushAssistant(true);
    const status = update['status'];
    if (isAskQuestion(update)) {
      if (status === 'pending') this.openQuestion(toolCallId, update);
      else if (status === 'completed' || status === 'failed')
        this.closeQuestion(toolCallId, status);
      this.syncStatus();
      return;
    }
    if (status === 'in_progress' && this.reservation !== null && !this.hasPendingDecision()) {
      this.publishStatus('executing');
    }
  }

  private onRequest(id: AcpId, method: string, params: unknown): void {
    if (method !== 'session/request_permission') {
      this.transport.respondError(id, -32601, 'method not supported by this client');
      return;
    }
    if (
      this.loading ||
      this.phase !== 'ready' ||
      this.fenceReason !== null ||
      !isRecord(params) ||
      params['sessionId'] !== this.acpSessionId
    ) {
      this.transport.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    this.openPermission(id, params);
  }

  // -------------------------------------------------------------------------
  // Decisions

  private openPermission(requestId: AcpId, params: Record<string, unknown>): void {
    const options = Array.isArray(params['options']) ? params['options'] : [];
    const allow = options.filter((o) => isRecord(o) && o['kind'] === 'allow_once');
    const reject = options.filter((o) => isRecord(o) && o['kind'] === 'reject_once');
    const allowId = allow.length === 1 && isRecord(allow[0]) ? allow[0]['optionId'] : undefined;
    const rejectId = reject.length === 1 && isRecord(reject[0]) ? reject[0]['optionId'] : undefined;
    if (typeof allowId !== 'string' || typeof rejectId !== 'string' || allowId === rejectId) {
      // Without exactly one verified allow-once and one reject-once choice there is nothing a
      // card may offer; agy is told the request was cancelled (no approval).
      this.deps.log('[AgyAcp] a permission request without verified once options was cancelled');
      this.transport.respond(requestId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const toolCall = isRecord(params['toolCall']) ? params['toolCall'] : {};
    const toolName = typeof toolCall['name'] === 'string' ? toolCall['name'] : 'unknown_tool';
    const toolArgs = isRecord(toolCall['rawInput'])
      ? toolCall['rawInput']
      : isRecord(toolCall['args'])
        ? toolCall['args']
        : {};
    const content = buildAgyPermissionCardContent(toolName, toolArgs);
    const questionId = generateId();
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
    const hold: PermissionHold = {
      questionId,
      requestId,
      allowOptionId: allowId,
      rejectOptionId: rejectId,
      toolCallId: typeof toolCall['toolCallId'] === 'string' ? toolCall['toolCallId'] : '',
      settled: false,
    };
    this.holds.set(questionId, hold);
    try {
      this.deps.present(question, { held: true, answerPath: 'structured' });
    } catch (error) {
      this.deps.log(`[AgyAcp] could not present a permission card (${errorName(error)})`);
      this.settleHold(hold, 'reject', null);
      return;
    }
    this.syncStatus();
  }

  /** Answer agy once; `reject` and `cancelled` never approve. Returns whether it was written. */
  private settleHold(
    hold: PermissionHold,
    choice: 'allow' | 'reject' | 'cancelled',
    dismiss: 'answered' | 'cancelled' | null,
    resolvedBy?: ResolvedBy,
  ): boolean {
    if (hold.settled) return false;
    hold.settled = true;
    this.holds.delete(hold.questionId);
    this.rememberClosedQuestion(hold.questionId);
    const result =
      choice === 'cancelled'
        ? { outcome: { outcome: 'cancelled' } }
        : {
            outcome: {
              outcome: 'selected',
              optionId: choice === 'allow' ? hold.allowOptionId : hold.rejectOptionId,
            },
          };
    const written = this.transport.respond(hold.requestId, result);
    if (dismiss !== null) this.dismissCard(hold.questionId, dismiss, resolvedBy);
    this.syncStatus();
    return written;
  }

  private openQuestion(toolCallId: string, update: Record<string, unknown>): void {
    if (this.questions.has(toolCallId) || this.closedToolCalls.has(toolCallId)) return;
    const args = askQuestionArgs(update) ?? {};
    this.questionArgs.set(toolCallId, args);
    const formatted = formatAgyAskQuestionCard(args);
    const options = askQuestionOptions(args);
    const questionId = generateId();
    const question: Question = {
      id: questionId,
      text: formatted.text,
      options,
      allowsFreeText: true,
      isAnswered: false,
      source: 'permission_request',
      pendingLabel: formatted.pendingLabel,
    };
    const pending: PendingQuestion = { questionId, toolCallId, options, state: 'open' };
    this.questions.set(toolCallId, pending);
    this.questionIds.set(questionId, toolCallId);
    try {
      this.deps.present(question, { held: true, answerPath: 'structured' });
    } catch (error) {
      // The question stays pending in agy, so normal input stays refused; only Stop ends it.
      this.deps.log(`[AgyAcp] could not present a question card (${errorName(error)})`);
    }
  }

  private representQuestion(previous: PendingQuestion): void {
    if (this.phase !== 'ready') return;
    this.questions.delete(previous.toolCallId);
    this.questionIds.delete(previous.questionId);
    this.rememberClosedQuestion(previous.questionId);
    const args = this.questionArgs.get(previous.toolCallId) ?? {};
    this.openQuestion(previous.toolCallId, { rawInput: args, name: 'ask_question' });
  }

  private closeQuestion(toolCallId: string, status: 'completed' | 'failed'): void {
    const pending = this.questions.get(toolCallId);
    if (pending === undefined) return;
    pending.closedAs = status;
    this.questions.delete(toolCallId);
    this.questionIds.delete(pending.questionId);
    this.questionArgs.delete(toolCallId);
    this.closedToolCalls.add(toolCallId);
    this.trimClosed();
    this.rememberClosedQuestion(pending.questionId);
    // An answer in flight only records the tool outcome here: its card stays registered until
    // the answer's own prompt settles, and the answer path removes it then (delivered or
    // uncertain). Removing it now would drop the card while that prompt is still pending.
    if (pending.state !== 'answering') this.dismissCard(pending.questionId, 'answered', 'harness');
  }

  /** The answer prompt settled. Only a completed tool call closes the question. */
  private settleAnswer(outcome: PromptSendOutcome): void {
    for (const pending of this.questions.values()) {
      if (pending.state !== 'answering') continue;
      if (outcome.kind === 'uncertain' || outcome.kind === 'rejected') {
        pending.state = 'uncertain';
        this.fence('an answer to a question could not be confirmed');
      } else {
        // agy ended the answer's turn without completing the question: its state is unknown.
        pending.state = 'uncertain';
        this.fence('a question stayed open after its answer');
      }
    }
  }

  /** Remember why this answer was refused (read once by the answer path), and refuse it. */
  private refuseAnswer(questionId: UUID, message: string): 'refused' {
    this.answerRefusals.set(questionId, message);
    return 'refused';
  }

  private answerQuestion(
    pending: PendingQuestion,
    answer: HeldAnswer,
    commit: AnswerCommit | undefined,
  ): Promise<HeldAnswerOutcome> | HeldAnswerOutcome {
    let text: string | null = null;
    switch (answer.kind) {
      case 'option':
        text = pending.options.some((o) => o.value === answer.option.value)
          ? answer.option.label
          : null;
        break;
      case 'text':
        text = answer.text;
        break;
      case 'selections': {
        // One question only: its chosen option labels, or its free text.
        const only = answer.selections.length === 1 ? answer.selections[0] : undefined;
        if (only === undefined || only.questionIndex !== 0) return 'refused';
        if (only.text !== undefined) text = only.text;
        else {
          const labels = only.optionIndices.map((i) => pending.options[i]?.label);
          text = labels.length === 1 && labels[0] !== undefined ? labels[0] : null;
        }
        break;
      }
      default:
        // Cancel would leave the question pending in agy, so the next prompt would answer it;
        // the card stays until it is answered or the session stops.
        return 'refused';
    }
    if (text === null || answerTextRefusal(text)) return 'refused';
    // The answer is a prompt: it is written only under the caller's authority commit.
    if (commit === undefined) return 'refused';
    const answerText = text;
    const write = (): HeldAnswerOutcome | Promise<HeldAnswerOutcome> => {
      // Revalidated under the commit: the same question, still open, on the same runtime.
      if (
        this.questions.get(pending.toolCallId) !== pending ||
        pending.state !== 'open' ||
        this.incarnation() === null
      ) {
        return 'closed';
      }
      // Busy or a held permission: nothing written, the card stays for a later answer.
      if (this.reservation !== null) {
        return this.refuseAnswer(pending.questionId, ANSWER_REFUSED_BUSY);
      }
      if (this.holds.size > 0) return this.refuseAnswer(pending.questionId, ANSWER_REFUSED_HELD);
      const committed = applyAnswerCommit(() => {
        const start = this.writePrompt(answerText, 'answer', () => true);
        if (start.kind === 'sent') pending.state = 'answering';
        return start;
      }, commit);
      if (committed.kind === 'refused') return 'authority-refused';
      if (committed.value.kind === 'sent') {
        // Delivered only when agy settled this exact prompt with a stop reason AND completed the
        // question's tool call during it. Anything else (an error, a lost outcome, a turn that
        // left the question open or failed it, a release meanwhile) is uncertain: the answer
        // path clears the card and never reports it delivered.
        return committed.value.settled.then((outcome): HeldAnswerOutcome => {
          if (outcome.kind === 'accepted' && pending.closedAs === 'completed') return 'resolved';
          this.deps.log(
            `[AgyAcp] an answer's delivery is uncertain (${outcome.kind}, ${pending.closedAs ?? 'open'})`,
          );
          throw new AnswerDeliveryUncertainError();
        });
      }
      // A writer refusal (a workspace hook, the policy drifted) wrote nothing; agy still waits,
      // so the card stays (a fenced writer is retired with the session at Stop).
      this.deps.log(`[AgyAcp] an answer was refused before any frame (${committed.value.code})`);
      return this.refuseAnswer(
        pending.questionId,
        committed.value.code === 'hook_present' ? ANSWER_REFUSED_HOOK : ANSWER_REFUSED_UNAVAILABLE,
      );
    };
    const previous = this.reservation;
    if (previous === null) return write();
    // The turn that asked has not settled yet: wait for it, then decide under the commit.
    return previous.settled.then(() => write());
  }

  private buildDecisions(): DecisionChannel {
    return {
      answerValidity: (questionId: UUID): AnswerValidity => {
        if (this.phase !== 'ready') return { kind: 'closed' };
        const hold = this.holds.get(questionId);
        if (hold !== undefined && !hold.settled) return { kind: 'current-prompt' };
        const toolCallId = this.questionIds.get(questionId);
        const pending = toolCallId === undefined ? undefined : this.questions.get(toolCallId);
        return pending?.state === 'open' ? { kind: 'current-prompt' } : { kind: 'closed' };
      },
      answerRefusalMessage: (questionId) => {
        const message = this.answerRefusals.get(questionId);
        this.answerRefusals.delete(questionId);
        return message;
      },
      answerHeld: (questionId, answer, commit) => {
        this.answerRefusals.delete(questionId);
        const hold = this.holds.get(questionId);
        if (hold !== undefined) return this.answerPermission(hold, answer, commit);
        const toolCallId = this.questionIds.get(questionId);
        const pending = toolCallId === undefined ? undefined : this.questions.get(toolCallId);
        if (pending === undefined || pending.state !== 'open') return 'closed';
        return this.answerQuestion(pending, answer, commit);
      },
      requiresAnswerCommit: (questionId) =>
        this.holds.has(questionId) || this.questionIds.has(questionId),
      retireQuestion: (questionId) => {
        const hold = this.holds.get(questionId);
        // Dismissed elsewhere: agy hears a rejection, never an approval.
        if (hold !== undefined) this.settleHold(hold, 'reject', null);
        // A question card dismissed elsewhere (its Cancel, a stale answer) leaves agy's question
        // pending, and every normal prompt refused; a fresh card keeps it answerable.
        const toolCallId = this.questionIds.get(questionId);
        const pending = toolCallId === undefined ? undefined : this.questions.get(toolCallId);
        if (pending !== undefined && pending.state === 'open') this.representQuestion(pending);
      },
      isHeld: (questionId) =>
        this.holds.has(questionId) ||
        (this.questionIds.has(questionId) &&
          this.questions.get(this.questionIds.get(questionId) as string)?.state === 'open'),
      hasMainHold: () => this.hasPendingDecision(),
      hasOpenHookPrompt: () => this.hasPendingDecision(),
      noteTerminalEscape: () => {},
      forceRelease: (reason) => {
        // A pending `ask_question` stays pending in agy after its card is cleared here, and agy
        // takes the next `session/prompt` as its answer. Clearing it locally would let the next
        // ordinary message become that answer, so the writer is retired first, for the rest of
        // this runtime (Stop ends the process; a new session chats again).
        if (this.questions.size > 0) {
          this.fence(`a pending question was force-released (${reason})`, FORCE_RELEASED_NOTICE);
        }
        return { resolved: this.releaseDecisions(reason) };
      },
    };
  }

  private answerPermission(
    hold: PermissionHold,
    answer: HeldAnswer,
    commit: AnswerCommit | undefined,
  ): HeldAnswerOutcome {
    if (hold.settled || this.phase !== 'ready') return 'closed';
    let choice: 'allow' | 'reject';
    if (answer.kind === 'cancel') choice = 'reject';
    else if (answer.kind === 'option' && answer.option.isYes && !answer.option.isNo)
      choice = 'allow';
    else if (answer.kind === 'option' && answer.option.isNo && !answer.option.isYes) {
      choice = 'reject';
    } else return 'refused';
    if (choice === 'allow') {
      const drift = this.fenceReason === null ? this.deps.checkPolicy() : null;
      if (drift !== null) {
        this.fence(`the qualified policy changed: ${drift}`, POLICY_CHANGED_NOTICE);
      }
      if (this.fenceReason !== null) {
        // Never approve on a setup that is no longer the qualified one: reject instead. The
        // answer path removes the card and reports it, once.
        this.settleHold(hold, 'reject', null);
        this.answerRefusals.set(hold.questionId, ANSWER_REJECTED_DRIFT);
        return 'closed';
      }
    }
    const committed = applyAnswerCommit(() => {
      if (hold.settled || !this.transport.isUsable) return false;
      return this.settleHold(hold, choice, null);
    }, commit);
    if (committed.kind === 'refused') return 'authority-refused';
    return committed.value ? 'resolved' : 'closed';
  }

  /** Stop, exit or force release: reject every hold, dismiss every card. Returns the count. */
  private releaseDecisions(reason: string): number {
    let count = 0;
    for (const hold of [...this.holds.values()]) {
      this.settleHold(hold, 'reject', 'cancelled', 'harness');
      count += 1;
      this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, hold.questionId, reason);
    }
    for (const pending of [...this.questions.values()]) {
      this.questions.delete(pending.toolCallId);
      this.questionIds.delete(pending.questionId);
      this.questionArgs.delete(pending.toolCallId);
      this.rememberClosedQuestion(pending.questionId);
      this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, pending.questionId, reason);
      this.dismissCard(pending.questionId, 'cancelled', 'harness');
      count += 1;
    }
    this.syncStatus();
    return count;
  }

  private dismissCard(
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ): void {
    try {
      this.deps.sessionRegistry.removeQuestion(this.deps.sessionId, questionId, `acp_${reason}`);
      this.deps.onQuestionResolved(this.deps.sessionId, questionId, reason, resolvedBy);
    } catch (error) {
      this.deps.log(`[AgyAcp] card dismissal failed (${errorName(error)})`);
    }
  }

  private rememberClosedQuestion(questionId: UUID): void {
    this.closedQuestionIds.add(questionId);
    if (this.closedQuestionIds.size > CLOSED_MEMORY_MAX) {
      const oldest = this.closedQuestionIds.values().next().value;
      if (oldest !== undefined) this.closedQuestionIds.delete(oldest);
    }
  }

  private trimClosed(): void {
    while (this.closedToolCalls.size > CLOSED_MEMORY_MAX) {
      const oldest = this.closedToolCalls.values().next().value;
      if (oldest === undefined) break;
      this.closedToolCalls.delete(oldest);
    }
  }

  // -------------------------------------------------------------------------
  // Status and history

  private syncStatus(): void {
    if (this.phase !== 'ready') return;
    if (this.hasPendingDecision()) this.publishStatus('waiting');
    else if (this.reservation !== null) this.publishStatus('thinking');
    else this.publishStatus('idle');
  }

  private publishStatus(status: AgentStatus): void {
    if (status === this.reportedStatus) return;
    this.reportedStatus = status;
    try {
      this.deps.onStatus(status);
    } catch (error) {
      this.deps.log(`[AgyAcp] could not report status (${errorName(error)})`);
    }
  }

  private recordUserText(text: string): void {
    // Sent live whatever its source, as Claude's transcript does: another attached client (an
    // iPad watching an iPhone's turn) sees the prompt, not only agy's reply.
    this.pushHistory('user', text, true);
  }

  /** Flush the buffered assistant text as one message. Returns it (for the turn summary). */
  private flushAssistant(live: boolean): string | undefined {
    const text = this.assistantBuffer;
    this.assistantBuffer = '';
    if (text.trim().length === 0) return live ? this.lastAssistant : undefined;
    this.lastAssistant = text;
    this.pushHistory('assistant', text, live);
    return text;
  }

  private pushHistory(role: 'user' | 'assistant', text: string, live: boolean): void {
    const message: Message = {
      id: generateId(),
      sessionId: this.deps.sessionId,
      sender: role === 'user' ? 'user' : 'agent',
      content: text,
      createdAt: now(),
      state: 'delivered',
      stateChangedAt: now(),
      isEditing: false,
    };
    let built: TranscriptContentMessage;
    try {
      this.structurer.handleMessage(message);
      const structured = this.structurer.getMessage(message.id);
      if (!structured) return;
      built = createTranscriptContent(
        this.deps.sessionId,
        generateId(),
        role,
        text,
        structured,
        false,
      );
    } catch (error) {
      this.deps.log(`[AgyAcp] could not structure a message (${errorName(error)})`);
      return;
    }
    this.history.push(built);
    if (this.history.length > HISTORY_MAX) this.history.shift();
    if (!live) return;
    try {
      this.deps.emitTranscript(built);
    } catch (error) {
      this.deps.log(`[AgyAcp] could not send a message (${errorName(error)})`);
    }
  }

  private readHistory(emit: (message: TranscriptContentMessage) => void): number {
    const snapshot = [...this.history];
    for (const message of snapshot) emit(message);
    return snapshot.length;
  }
}
