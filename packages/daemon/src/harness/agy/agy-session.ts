/**
 * Antigravity (`agy 1.5.28`) session launch behind the harness seam (Card A1).
 *
 * Launches `agy <validated arguments>` in a PTY, installs the `<cwd>/.agents/hooks.json`
 * command bridge + loopback HTTP listener (`AgyHooksBridge`), routes permissions and
 * `ask_question` through `AgyDecisions`, reports turn outcomes via `TurnEventSink`, binds
 * `conversationId` in `SessionBindingStore`, and streams `transcript_full.jsonl` via
 * `AgyTranscriptWatcher`. Typed remote chat is refused (`acceptsTypedChat: false`). The composer
 * sends through `createAgyInput`, only while agy waits for a message.
 */

import { randomBytes } from 'node:crypto';
import { boundedEscape, generateId, now, pushProse } from '@remi/shared';
import type {
  AgentStatus,
  Message,
  ResolvedBy,
  SessionChoiceSelection,
  SessionControls,
  UUID,
} from '@remi/shared';

import {
  type PtyOutputSink,
  createPtySessionForSession,
} from '../../cli/session-phases/pty-session-setup.ts';
import type { TurnEventSink } from '../../notifications/turn-events.ts';
import {
  IDENTITY_SHIM_MIN_VERSION,
  type LegacyWriter,
  type OlderRemiFinding,
  formatOlderRemiNotice,
} from '../../session/legacy-writers.ts';
import type { SessionBindingStore } from '../../session/session-binding-store.ts';
import type { SessionRegistryFile } from '../../session/session-registry-file.ts';
import type { SessionRegistry } from '../../session/session-registry.ts';
import {
  AmbiguousSessionIdentityError,
  type SessionStore,
  type StoredSession,
} from '../../session/session-store.ts';
import { shellQuote } from '../../session/shell-quote.ts';
import { isPromptUp } from '../managed-pty-driver.ts';
import { applyModelSelection, isModelArg } from '../model-args.ts';
import type { HarnessLaunchContext, HarnessSession } from '../types.ts';
import { resolveAgyWorkingDirectory, validateAgyArgs } from './agy-args.ts';
import { AgyDecisions } from './agy-decisions.ts';
import { AGY_INSTANCE_ID_ENV } from './agy-hook-bridge.ts';
import {
  type AgyHookPayload,
  AgyHooksBridge,
  type AgyPermissionCardsSetting,
  AgyUnscopedBridgeConflictError,
  effectiveConversationId,
  isSubagentCall,
  normalizeConversationId,
  resolveAgyHeldMatcher,
} from './agy-hooks.ts';
import { AGY_STATE_REPORTS_ENV, createAgyInput } from './agy-input.ts';
import { AgyTranscriptWatcher } from './agy-transcript.ts';

const AGENT_NAME = 'Antigravity';
const ERROR_CODE_MAX = 40;
const ERROR_DETAILS_MAX = 140;
const DEFAULT_TRUST_NOTICE_MS = 5000;

export interface AgyLaunchDeps {
  readonly selection?: SessionChoiceSelection;
  readonly onControlsChanged?: (id: UUID, controls: SessionControls | undefined) => void;
  readonly profileMetadata?: Pick<StoredSession, 'profile' | 'profileSnapshot'>;
  readonly completeEnv?: boolean;
  readonly command?: string;
  readonly hooksDir: string;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly bindingStore: SessionBindingStore;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly currentPort: () => number;
  readonly wsPort: () => number;
  readonly cleanup: () => Promise<void>;
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly legacyWriters: () => LegacyWriter[];
  readonly permissionCards?: () => AgyPermissionCardsSetting;
  readonly permissionTimeoutSec: (hasLocalTerminal: boolean) => number;
  readonly holdMsForTool: (hasLocalTerminal: boolean, toolName: string) => number;
  readonly terminalPromptTtlMs?: () => number;
  readonly maxBulletLength: () => number;
  readonly onQuestionResolved: (
    sessionId: UUID,
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ) => void;
  /** Fed every chunk forwarded to the wrapper's local terminal (#932). */
  readonly observeLocalPtyOutput?: (data: Uint8Array) => void;
  readonly log: (message: string) => void;
  readonly turnEvents?: TurnEventSink;
  readonly runtime?: { readonly envPrefix: string; readonly executable: string };
  readonly trustNoticeDelayMs?: number;
}

export class AgyLaunchRefusal extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2,
  ) {
    super(message);
    this.name = 'AgyLaunchRefusal';
  }
}

export type AgyPreflight =
  | {
      readonly ok: true;
      readonly args: string[];
      readonly resumeConversationId: string | null;
      readonly mode: string | null;
      readonly dangerouslySkipPermissions: boolean;
      readonly directory: string;
    }
  | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string };

export function agyLaunchRefusal(error: unknown): { message: string; exitCode: 1 | 2 } | null {
  if (error instanceof AgyLaunchRefusal) {
    return { message: error.message, exitCode: error.exitCode };
  }
  if (error instanceof AgyUnscopedBridgeConflictError) {
    return { message: error.message, exitCode: 1 };
  }
  if (error instanceof AmbiguousSessionIdentityError) {
    return { message: error.message, exitCode: 1 };
  }
  return null;
}

export function agyResumeCommand(
  projectPath: string,
  conversationId: string,
  profile?: string,
): string {
  return `cd ${shellQuote(projectPath)} && remi agy ${profile ? `--remi-profile ${shellQuote(profile)} ` : ''}-r ${shellQuote(conversationId)}`;
}

export function agyOlderRemiNotice(findings?: readonly OlderRemiFinding[]): string {
  return formatOlderRemiNotice(
    `remi agy: the Antigravity conversation id is saved in sessions.json, and a remi older than ${IDENTITY_SHIM_MIN_VERSION} that writes that file later (remi --sessions, remi --resume, a restarted hub on an old binary) erases it, so \`remi agy -r <id>\` could no longer find this session.`,
    findings,
  );
}

function legacyWriterRefusal(writers: readonly LegacyWriter[]): string {
  const lines = writers.map((w) => {
    const version = w.version === undefined ? 'no version recorded' : `version ${w.version}`;
    const file = w.file ?? 'an entry remi cannot name';
    return w.pidIdentity === 'verified'
      ? `  pid ${w.pid} (${w.source}, ${version}), recorded in ${file}`
      : `  pid ${w.pid} (${w.source}, ${version}), recorded in ${file}: unverified, so if that process is no longer a remi, delete ${file}`;
  });
  return [
    'remi agy will not start: an older remi is running, and it would erase the Antigravity session id from sessions.json the next time it writes that file.',
    ...lines,
    `Run \`remi stop --all\` for the live ones (it also ends interactive remi sessions), then start remi agy again. The first version that keeps the id is ${IDENTITY_SHIM_MIN_VERSION}; a version that does not parse, such as a PR-stamped build, counts as older.`,
  ].join('\n');
}

function heldConversationRefusal(
  sessionStore: SessionStore,
  conversationId: string,
): string | null {
  try {
    const target = normalizeConversationId(conversationId);
    const owner = sessionStore
      .list()
      .find(
        (s) =>
          s.harness === 'agy' &&
          target !== null &&
          normalizeConversationId(s.harnessSessionId) === target &&
          s.exitedAt === null,
      );
    if (owner === undefined) return null;
    return `Antigravity conversation ${conversationId} is already open in remi session ${owner.remiSessionId.slice(0, 8)} (port ${owner.port}); attach to it with \`remi attach localhost:${owner.port}/${owner.remiSessionId.slice(0, 8)}\` or close it first.`;
  } catch (error) {
    if (error instanceof AmbiguousSessionIdentityError) return error.message;
    throw error;
  }
}

export function checkAgyLaunch(
  deps: Pick<AgyLaunchDeps, 'legacyWriters' | 'sessionStore'>,
  userArgs: readonly string[],
  workingDirectory: string,
): AgyPreflight {
  const parsed = validateAgyArgs(userArgs);
  if (!parsed.ok) return { ok: false, exitCode: 2, message: parsed.error };
  const writers = deps.legacyWriters();
  if (writers.length > 0) return { ok: false, exitCode: 1, message: legacyWriterRefusal(writers) };
  const cwd = resolveAgyWorkingDirectory(workingDirectory);
  if (!cwd.ok) return { ok: false, exitCode: 1, message: cwd.error };
  if (parsed.resumeConversationId !== null) {
    const held = heldConversationRefusal(deps.sessionStore, parsed.resumeConversationId);
    if (held !== null) return { ok: false, exitCode: 1, message: held };
  }
  return {
    ok: true,
    args: parsed.args,
    resumeConversationId: parsed.resumeConversationId,
    mode: parsed.mode,
    dangerouslySkipPermissions: parsed.dangerouslySkipPermissions,
    directory: cwd.directory,
  };
}

export function createAgySession(deps: AgyLaunchDeps, ctx: HarnessLaunchContext): HarnessSession {
  const { sessionId, workingDirectory, messageApi } = ctx;
  const log = (message: string): void => deps.log(`[Agy] ${message}`);

  const checked = checkAgyLaunch(deps, ctx.extraArgs, workingDirectory);
  if (!checked.ok) throw new AgyLaunchRefusal(checked.message, checked.exitCode);
  if (deps.selection?.effort !== undefined)
    throw new AgyLaunchRefusal('Antigravity model choices include any effort in the model id.', 2);
  const launchArgs = applyModelSelection(checked.args, deps.selection);
  const separator = launchArgs.indexOf('--');
  const options = separator === -1 ? launchArgs : launchArgs.slice(0, separator);
  const slashCommands = !options.some(
    (arg) => arg === '--disable-slash-commands' || arg.startsWith('--disable-slash-commands='),
  );

  try {
    deps.bindingStore.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: null,
      harness: 'agy',
      harnessSessionId: checked.resumeConversationId,
      projectPath: workingDirectory,
      port: deps.currentPort(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      ...deps.profileMetadata,
    });
  } catch (error) {
    const refusal = agyLaunchRefusal(error);
    if (refusal) throw new AgyLaunchRefusal(refusal.message, refusal.exitCode);
    throw error;
  }

  let disposed = false;
  let hookSeen = false;
  let clearObservation = {
    lastWorkAt: Number.NEGATIVE_INFINITY,
    lastStopAt: Number.NEGATIVE_INFINITY,
  };
  let boundConversationId: string | null = normalizeConversationId(checked.resumeConversationId);
  let turnStartedAtMs: number | null = null;
  let idleTurnStartedAtMs: number | null = null;
  let idleReported = false;
  // OSC 7501 can stay working after the main turn ends while background work runs.
  let mainTurnStopped = false;
  let baseStatus: AgentStatus = 'idle';
  let promptStatusOverride: AgentStatus | null = null;
  let reportedStatus: AgentStatus | null = null;
  let trustNoticeTimer: ReturnType<typeof setTimeout> | undefined;

  const publishStatus = (): void => {
    if (disposed) return;
    const next = promptStatusOverride ?? (decisions.hasWaitingPrompt() ? 'waiting' : baseStatus);
    if (next === reportedStatus) return;
    reportedStatus = next;
    try {
      messageApi.handleStatusChange(next);
    } catch (error) {
      log(`could not report status (${error instanceof Error ? error.name : typeof error})`);
    }
  };

  const sendSystemMessage = (content: string): void => {
    if (disposed) return;
    const stamp = now();
    const message: Message = {
      id: generateId(),
      sessionId,
      sender: 'system',
      content,
      createdAt: stamp,
      state: 'sent',
      stateChangedAt: stamp,
      isEditing: false,
    };
    try {
      messageApi.handleMessage(message);
    } catch (error) {
      log(`could not send notice (${error instanceof Error ? error.name : typeof error})`);
    }
  };

  const decisions = new AgyDecisions({
    sessionId,
    sessionRegistry: deps.sessionRegistry,
    holdMsForTool: (toolName) => deps.holdMsForTool(ctx.passThrough, toolName),
    ...(deps.terminalPromptTtlMs !== undefined
      ? { terminalPromptTtlMs: deps.terminalPromptTtlMs() }
      : {}),
    present: (question, opts) => messageApi.handleQuestion(question, opts),
    onQuestionResolved: deps.onQuestionResolved,
    onPromptStateChange: (status) => {
      promptStatusOverride = status;
      publishStatus();
    },
    onDecisionApplied: (decision) => {
      mainTurnStopped = false;
      baseStatus = decision.decision === 'allow' ? 'executing' : 'thinking';
    },
    onTerminalChoice: () => pty.input.noteChosen(),
    log: deps.log,
  });

  deps.sessionRegistry.setQuestionEvictionGuard(sessionId, (id) => decisions.isPinned(id));

  const transcript = new AgyTranscriptWatcher({
    sessionId,
    maxBulletLength: deps.maxBulletLength(),
    resumed: checked.resumeConversationId !== null,
    sendAndRecord: (message) => {
      if (!disposed) ctx.sendAndRecord(message);
    },
    log: deps.log,
  });

  const bindPayloadMetadata = (payload: AgyHookPayload): void => {
    const convId = normalizeConversationId(payload.conversationId);
    const effectiveConvId = effectiveConversationId(payload);
    if (
      effectiveConvId !== null &&
      boundConversationId !== null &&
      effectiveConvId !== boundConversationId
    ) {
      log(
        `ignoring hook metadata for foreign conversation ${effectiveConvId.slice(-8)} (bound to ${boundConversationId.slice(-8)})`,
      );
      return;
    }
    if (convId !== null && boundConversationId === null) {
      boundConversationId = convId;
      try {
        deps.bindingStore.updateHarnessIdentity(sessionId, 'agy', convId);
      } catch (error) {
        log(
          `failed to record conversation identity (${error instanceof Error ? error.name : typeof error})`,
        );
      }
    }
    if (typeof payload.transcriptPath === 'string' && payload.transcriptPath.length > 0) {
      transcript.bind(payload.transcriptPath);
    }
  };

  const cancelTrustNotice = (): void => {
    if (trustNoticeTimer !== undefined) {
      clearTimeout(trustNoticeTimer);
      trustNoticeTimer = undefined;
    }
  };

  const noteHookObserved = (payload: AgyHookPayload): void => {
    // A subagent hook still counts as proof that agy loaded the hooks (they are per
    // workspace and gated by the same folder trust), so it cancels the trust notice,
    // and it is real work, so it notes activity. It never binds: a subagent carries its
    // own conversationId and transcriptPath, and binding them would rotate the session's
    // identity off the root conversation and force-release its holds (#1883).
    clearObservation = { ...clearObservation };
    if (!hookSeen) {
      hookSeen = true;
      cancelTrustNotice();
    }
    messageApi.noteWorkEvent({ type: 'activity' });
    if (!isSubagentCall(payload, checked.resumeConversationId)) {
      bindPayloadMetadata(payload);
    }
  };

  const instanceId = randomBytes(16).toString('hex');
  const matcherPolicy = resolveAgyHeldMatcher({
    permissionCards: deps.permissionCards?.() ?? 'auto',
    mode: checked.mode,
    dangerouslySkipPermissions: checked.dangerouslySkipPermissions,
    passThrough: ctx.passThrough,
  });

  const hooksBridge = new AgyHooksBridge({
    sessionId,
    workingDirectory: checked.directory,
    hooksDir: deps.hooksDir,
    permissionTimeoutSec: deps.permissionTimeoutSec(ctx.passThrough),
    instanceId,
    heldPreToolMatcher: matcherPolicy.heldMatcher,
    resumeConversationId: checked.resumeConversationId,
    getBoundConversationId: () => boundConversationId,
    decisions,
    onAnyHook: noteHookObserved,
    onSessionStart: () => {
      mainTurnStopped = false;
      if (!decisions.hasWaitingPrompt()) {
        baseStatus = 'idle';
      }
      publishStatus();
    },
    onPreInvocation: (payload) => {
      clearObservation = { ...clearObservation, lastWorkAt: performance.now() };
      const root =
        !disposed &&
        boundConversationId !== null &&
        normalizeConversationId(payload.conversationId) === boundConversationId &&
        normalizeConversationId(payload.rootConversationId) === boundConversationId;
      if (root && isModelArg(payload.modelName))
        deps.onControlsChanged?.(sessionId, { model: { id: payload.modelName } });
      // agy fires this before every model call. After OSC idle, a nonzero invocation may be late
      // or from a new turn. Only a matching Enter proves that it took a new message.
      if (payload.invocationNum === 0 || turnStartedAtMs === null) {
        if (idleReported && payload.invocationNum !== 0) {
          if (!pty.input.noteExactHarnessSubmit(payload.lastUserInput, slashCommands)) return;
        } else {
          pty.input.noteHarnessSubmit(payload.lastUserInput, slashCommands);
        }
        idleReported = false;
        input.turnStarted(
          payload.lastUserInput,
          root && payload.invocationNum === 0 ? { id: payload.modelName } : undefined,
        );
      } else {
        input.turnContinued();
      }
      mainTurnStopped = false;
      if (turnStartedAtMs === null) {
        idleTurnStartedAtMs = null;
        turnStartedAtMs = Date.now();
      }
      baseStatus = 'thinking';
      publishStatus();
    },
    onPostInvocation: () => {
      mainTurnStopped = false;
      clearObservation = { ...clearObservation, lastWorkAt: performance.now() };
      transcript.flushNow();
      deps.turnEvents?.turnSucceeded(sessionId);
      baseStatus = 'thinking';
      publishStatus();
    },
    onPostToolUse: () => {
      mainTurnStopped = false;
      clearObservation = { ...clearObservation, lastWorkAt: performance.now() };
      transcript.flushNow();
      deps.turnEvents?.turnSucceeded(sessionId);
      baseStatus = 'thinking';
      publishStatus();
    },
    onStop: (payload) => {
      handleStop(payload);
    },
    log: deps.log,
    ...(deps.runtime !== undefined ? { runtime: deps.runtime } : {}),
  });

  function handleStop(payload: AgyHookPayload): void {
    if (disposed) return;
    const reentry = payload.continuationActive === true;
    const agentState = pty.agentState.state;
    mainTurnStopped =
      !reentry && (agentState === 'working' || agentState === 'idle' || agentState === 'done');
    clearObservation = reentry
      ? { ...clearObservation, lastWorkAt: performance.now() }
      : { ...clearObservation, lastStopAt: performance.now() };
    transcript.flushNow();
    if (!reentry) {
      decisions.handleStop();
      input.turnEnded();
    }

    const startedAt = turnStartedAtMs ?? idleTurnStartedAtMs;
    const elapsedMs = startedAt === null ? undefined : Math.max(0, Date.now() - startedAt);
    if (!reentry) {
      turnStartedAtMs = null;
      idleTurnStartedAtMs = null;
    }

    baseStatus = reentry ? 'thinking' : 'idle';
    publishStatus();

    const turnEvents = deps.turnEvents;
    if (!turnEvents) {
      if (!reentry) transcript.consumeLatestAssistantMessage();
      return;
    }

    const termReason =
      typeof payload.terminationReason === 'string' ? payload.terminationReason : '';
    const errText = typeof payload.error === 'string' ? payload.error.trim() : '';

    if (termReason === 'ERROR' || errText.length > 0) {
      if (!reentry) transcript.consumeLatestAssistantMessage();
      turnEvents.turnFailed({
        sessionId,
        ...(termReason ? { error: boundedEscape(termReason, ERROR_CODE_MAX) } : {}),
        ...(errText ? { errorDetails: boundedEscape(errText, ERROR_DETAILS_MAX) } : {}),
        agentName: AGENT_NAME,
      });
      return;
    }

    if (termReason === 'USER_CANCELED') {
      if (!reentry) transcript.consumeLatestAssistantMessage();
      turnEvents.turnSucceeded(sessionId);
      return;
    }

    const rawAssistant = reentry
      ? transcript.latestAssistantMessage()
      : transcript.consumeLatestAssistantMessage();
    const lastAssistantMessage =
      rawAssistant !== undefined && rawAssistant.trim().length > 0
        ? pushProse(rawAssistant)
        : undefined;
    const convId =
      normalizeConversationId(payload.conversationId) ?? boundConversationId ?? sessionId;
    const execNum = typeof payload.executionNum === 'number' ? payload.executionNum : 0;

    turnEvents.turnCompleted({
      sessionId,
      eventId: `agy:${convId}:${execNum}:${Date.now()}`,
      elapsedMs,
      lastAssistantMessage:
        lastAssistantMessage && lastAssistantMessage.trim().length > 0
          ? lastAssistantMessage
          : undefined,
      reentry,
    });
    if (!reentry) {
      turnEvents.turnSucceeded(sessionId);
    }
  }

  let cursorWasVisible = true;
  const outputSink: PtyOutputSink = {
    process: () => {
      const { cursorVisible } = pty.modes;
      if (cursorWasVisible && !cursorVisible) decisions.noteObservedDialog();
      cursorWasVisible = cursorVisible;
      messageApi.noteWorkEvent({ type: 'activity' });
    },
    flush: () => {},
  };

  const pty = createPtySessionForSession(
    {
      sessionRegistry: deps.sessionRegistry,
      sessionStore: deps.sessionStore,
      liveSessionsRegistry: deps.liveSessionsRegistry,
      outputSink,
      wsPort: deps.wsPort(),
      sendMessage: ctx.sendMessage,
      cleanup: deps.cleanup,
      promptUp: () => isPromptUp(decisions),
      atRest: () => input.turn() === 'idle',
      // agy 1.6.4 leaves the text and warns: "press ctrl+c again to exit".
      interruptClears: false,
      ...(deps.observeLocalPtyOutput !== undefined && {
        observeLocalPtyOutput: deps.observeLocalPtyOutput,
      }),
      ...(ctx.onLocalWriteDetach !== undefined && {
        onLocalWriteDetach: ctx.onLocalWriteDetach,
      }),
    },
    {
      sessionId,
      workingDirectory: checked.directory,
      extraArgs: launchArgs,
      passThrough: ctx.passThrough,
      reservedRows: ctx.reservedRows,
      launch: {
        command: deps.command ?? 'agy',
        childEnv: {
          ...(deps.completeEnv ? deps.env() : {}),
          ...AGY_STATE_REPORTS_ENV,
          [AGY_INSTANCE_ID_ENV]: instanceId,
        },
        completeEnv: deps.completeEnv ?? false,
      },
    },
  );

  // It reports a dialog that no hook announced, and hides its cursor while it draws one.
  decisions.reportsBlocked = () => pty.agentState.state === 'blocked' || !pty.modes.cursorVisible;
  const input = createAgyInput(
    {
      pty,
      decisions,
      conversation: () => boundConversationId,
      clearObservation: () => clearObservation,
      mainTurnStopped: () => mainTurnStopped,
    },
    slashCommands,
  );
  pty.onMessageEnter(() => {
    mainTurnStopped = false;
  });

  // agy fires no hook when Escape ends a turn; these two are what remains
  // (`docs/unified-composer-characterization.md`, E7).
  const offBareEscape = pty.input.onBareEscape(() => decisions.noteTerminalEscape());
  pty.onAgentState((report) => {
    if (report.state === 'blocked') decisions.noteObservedDialog();
    // Once OSC leaves working/blocked (rest, error, clear, or unknown), a later working report needs new hook evidence.
    if (report.state !== 'working' && report.state !== 'blocked') mainTurnStopped = false;
    if (report.state !== 'idle' || pty.modes.alternateScreen) return;
    // The driver's listener runs first and decides whether this report ended its turn.
    // Update `baseStatus` before `decisions.handleIdle()` so clearing a waiting terminal prompt
    // transitions directly from `'waiting'` to `'idle'` without an intermediate `'thinking'`.
    const turnIdle = input.turn() === 'idle';
    if (turnIdle) {
      idleReported = true;
      // Stop can still follow a normal OSC idle report and needs the old turn's elapsed time.
      idleTurnStartedAtMs = turnStartedAtMs ?? idleTurnStartedAtMs;
      turnStartedAtMs = null;
      baseStatus = 'idle';
    }
    decisions.handleIdle();
    if (turnIdle) {
      publishStatus();
    }
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    boundConversationId = null;
    deps.onControlsChanged?.(sessionId, undefined);
    cancelTrustNotice();
    offBareEscape();
    input.dispose();
    decisions.dispose();
    hooksBridge.uninstallSync();
    transcript.dispose();
  };

  return {
    pty,
    decisions,
    chat: transcript,
    acceptsTypedChat: false,
    input,
    start: async () => {
      try {
        await hooksBridge.start();
        await pty.start();
      } catch (error) {
        dispose();
        throw error;
      }
      if (matcherPolicy.omittedForLocalAutoDefault) {
        const notice =
          'Antigravity permission cards are omitted in local terminal mode (permission_cards = "auto"); set [agy] permission_cards = "always" in config.toml to hold tool approvals on your phone.';
        log(notice);
        sendSystemMessage(notice);
      }
      const noticeDelayMs = deps.trustNoticeDelayMs ?? DEFAULT_TRUST_NOTICE_MS;
      trustNoticeTimer = setTimeout(() => {
        if (disposed || hookSeen) return;
        const targetHint = ctx.passThrough
          ? 'the terminal'
          : `\`remi attach localhost:${deps.wsPort()}/${sessionId.slice(0, 8)}\``;
        const notice = `Antigravity hooks have not fired yet; if this workspace is untrusted, confirm "Yes, I trust this folder" in ${targetHint} so hooks and permission cards activate.`;
        log(notice);
        sendSystemMessage(notice);
      }, noticeDelayMs);
      trustNoticeTimer.unref?.();
    },
    dispose,
  };
}
