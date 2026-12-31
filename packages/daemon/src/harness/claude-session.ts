import { readClaudeBrief } from './claude-brief.ts';
/**
 * Claude Code's launch, behind the harness seam (epic #1161, phase 3 #1164).
 *
 * `createClaudeSession` is the middle of what `createNewSession` in `cli.ts`
 * used to do inline, moved here with its statements and their order intact:
 * the QuestionPresenceTracker, the OutputProcessor, the pre-spawn binding
 * (`resolveClaudeBinding` then `bindingStore.preAssign`), the hook bridge, and
 * the unstarted PTY. `cli.ts` keeps what is not Claude's: the message API, the
 * session registration, the `starting` status, `start()` with its
 * `markExited` on failure, and the child pid.
 *
 * TLS browser preparation is awaited before PTY construction (#1170); the CLI
 * gates signed public-TLS attachment while construction/start is pending.
 * The existing `preAssign` before
 * `setupHookBridge` is observably load-bearing: `setupHookBridge` reads the
 * binding synchronously (`hook-bridge-setup.ts`, the `preAssignedClaudeId`
 * block) and arms the transcript binder only when one exists, which the launch
 * tests pin. The other order, the tracker before the hook bridge, is kept for
 * fidelity: the statements between them are synchronous and the maps are read
 * only inside later callbacks, so moving it is unobservable, and no test can
 * tell. The session's APNS dispatcher is no longer registered here: the shell
 * (`createNewSession`) registers it in `sessionNotifiers` before calling
 * `createSession` (#1165 E), and this launch only reads it back.
 *
 * One thing is relaxed on purpose: the daemon-side registration of the
 * tracker, gate handle and binder closer (formerly the `sessionTrackers`,
 * `sessionGateHandles` and `binderClosers` maps, filled mid-launch) is now
 * `cli.ts` storing the returned `HarnessSession` in `harnessSessions` after
 * this returns. Signed TLS browser clients await the startup barrier; local
 * utility and TLS-off paths retain their prior behavior. The
 * tracker's own closures read the session's `decisions`, which has no gate
 * until the bridge exists, and the handlers that read the map run only on
 * client messages.
 *
 * Four daemon-wide values are read when a session launches, or later, and not
 * when the harness is built, so they arrive as getters and are read where the
 * original read the global: `hookServer` (read at PTY-event time, and nulled by
 * `cleanup`), `currentPort` (`PORT` is reassigned by port probing), `wsPort`
 * (the `remi:<port>` display name and the child's `REMI_PORT` are built at
 * spawn time) and `prompts` (the `[prompts]` config, which picks the hold
 * policy at each launch).
 */

import {
  MAX_COMPACT_INSTRUCTIONS_LENGTH,
  type SessionControls,
  boundedEscape,
  errorToString,
} from '@remi/shared';
import type { Question, ResolvedBy, UUID } from '@remi/shared';

import { hasLiveQuestionOnScreen } from '../api/live-questions.ts';
import { QuestionPresenceTracker } from '../api/question-presence-tracker.ts';
import type { SubagentViewRegistry } from '../api/subagent-view-registry.ts';
import { resolveClaudeBinding } from '../cli/claude-binding.ts';
import { permissionHoldPolicy } from '../cli/hold-policy.ts';
import { log, logError } from '../cli/logger.ts';
import { setupHookBridge } from '../cli/session-phases/hook-bridge-setup.ts';
import type { HookBridgeDeps, SessionGateHandle } from '../cli/session-phases/hook-bridge-setup.ts';
import {
  buildClaudeChildEnv,
  createPtySessionForSession,
} from '../cli/session-phases/pty-session-setup.ts';
import type { PromptsConfig } from '../config/index.ts';
import { REMI_REGISTERED_HOOK_EVENTS } from '../hooks/hook-types.ts';
import type {
  ForeignSessionEscalator,
  HookInput,
  HookServer,
  PermissionDeniedHookInput,
  StopFailureHookInput,
} from '../hooks/index.ts';
import type { NotificationDispatcher } from '../notifications/notification-dispatcher.ts';
import { OutputProcessor } from '../parser/output-processor.ts';
import { ALWAYS_ESCALATE_TOOLS } from '../permission-relay/index.ts';
import type { SubagentAlertSink } from '../permission-relay/index.ts';
import type {
  SessionBindingStore,
  SessionRegistry,
  SessionRegistryFile,
  SessionStore,
  StoredSession,
} from '../session/index.ts';
import type { TranscriptDiscovery, TranscriptWatcher } from '../transcript/index.ts';
import type { BrowserLinkLaunch } from '../tunnel/browser-link-session-host.ts';
import {
  ClaudeLaunchRefusal,
  claudeArgsWithSelection,
  validateClaudeLocalArgs,
} from './claude-args.ts';
import {
  type ClaudeControlsModHandle,
  claudeArgsBlockControlsMod,
  createClaudeControlsMod,
} from './claude-controls-mod.ts';
import { type ClaudeInput, createClaudeInput } from './claude-input.ts';
import type { AnswerCommit, AnswerValidity, HeldAnswer, HeldAnswerOutcome } from './decision.ts';
import { isPromptUp } from './managed-pty-driver.ts';
import type {
  CompactionGuardResult,
  CompactionOutcome,
  CompactionRequest,
  DecisionChannel,
  DecisionScreen,
  HarnessLaunchContext,
  HarnessSession,
} from './types.ts';

/**
 * The daemon-wide services a Claude launch reads, passed once when `cli.ts`
 * builds the harness. `sessionNotifiers` is the daemon's per-session APNS
 * dispatcher registry: the shell fills it in before the launch (#1165 E),
 * `onSessionClosed` drains it, and the launch only reads it, lazily, from the
 * terminal-notice closures of the hook bridge.
 */
export interface ClaudeLaunchDeps {
  selection?: import('@remi/shared').SessionChoiceSelection;
  onControlsChanged?: HookBridgeDeps['onControlsChanged'];
  /** Directory under which the private session-scoped Claude controls mod is created (ADR 0057). */
  controlsModHooksDir?: string | undefined;
  /** True when the daemon uses the built-in Claude alias fallback catalog rather than explicit `[[claude.models]]`. */
  isBuiltinModelCatalog?: boolean | undefined;
  /** Fired when standalone session controls readiness changes (e.g. `ready.json` validated). */
  onControlsCapabilityChanged?: ((sessionId: UUID) => void) | undefined;
  usageFor?: (sessionId: UUID) =>
    | {
        readonly destination: string;
        readonly owner: string;
        readonly hooks: NonNullable<HookBridgeDeps['usage']>;
        start(): void;
        reread(): boolean;
        dispose(): void;
      }
    | undefined;
  profileMetadata?: Pick<StoredSession, 'profile' | 'profileSnapshot'>;
  profileEnv?: Readonly<Record<string, string | undefined>>;
  sessionRegistry: SessionRegistry;
  sessionStore: SessionStore;
  bindingStore: SessionBindingStore;
  liveSessionsRegistry: SessionRegistryFile;
  transcriptDiscovery: TranscriptDiscovery;
  transcriptWatchers: Map<UUID, TranscriptWatcher>;
  transcriptFallbackTimers: Map<UUID, ReturnType<typeof setInterval>>;
  subagentViews: SubagentViewRegistry;
  foreignSessionEscalator: ForeignSessionEscalator;
  subagentAlerts: SubagentAlertSink;
  /** `question_resolved` to every client plus the APNS dismissal. */
  onQuestionResolved: (
    sessionId: UUID,
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ) => void;
  onHarnessDenied: (input: PermissionDeniedHookInput) => void;
  pushTurnFailed: (sessionId: UUID, input: StopFailureHookInput) => void;
  dismissTurnFailed: (sessionId: UUID) => void;
  /** Confirms a sent chat message when Claude reports the prompt it typed (#1818). */
  chatAcceptance?: HookBridgeDeps['chatAcceptance'];
  /** The images that the live transcript brings (ADR 0054). */
  onMedia?: HookBridgeDeps['onMedia'];
  /** `[prompts]` config, which picks the permission hold policy; read at each launch. */
  prompts: () => Pick<PromptsConfig, 'hold_seconds' | 'daemon_hold_seconds'>;
  /** The daemon's hook server, or null: read at launch and again at every PTY event. */
  hookServer: () => HookServer | null;
  /** The daemon's current listening port (`PORT`, reassigned by port probing). */
  currentPort: () => number;
  /** The WebSocket port, for the child's `remi:<port>` name and `REMI_PORT`. */
  wsPort: () => number;
  /** Process-level cleanup the PTY's exit handler runs. */
  cleanup: () => Promise<void>;
  /** Fed every chunk forwarded to the wrapper's local terminal (#932). */
  observeLocalPtyOutput: (data: Uint8Array) => void;
  sessionNotifiers: Map<UUID, NotificationDispatcher>;
  /** TLS-only preparation; ownership is registered before this awaited operation (#1170). */
  prepareBrowser?: (sessionId: UUID, bindingId: string) => Promise<BrowserLinkLaunch>;
  /** Override the default 60,000 ms PostCompact confirmation timeout (tests). */
  compactTimeoutMs?: number;
}

/**
 * What a session answers while it has no permission gate: nothing is held,
 * nothing is waiting in the terminal, any answer is `unknown`. This is how the
 * answer, chat and Stop handlers already read a session whose gate was never
 * registered (the hook server failed to start).
 */
type ClaudeGate = Omit<DecisionChannel, 'screen' | 'answerValidity' | 'answerHeld'> &
  // The bridge handle's own `answerHeld`, so `ClaudeDecisions.answerHeld` below is checked
  // against the parameters the gate really takes, `commit` included (#1201).
  Pick<SessionGateHandle, 'answerHeld'> & {
    answerValidity(questionId: UUID): AnswerValidity | null;
  };

const NO_GATE: ClaudeGate = {
  answerValidity: () => null,
  answerHeld: () => 'unknown',
  retireQuestion: () => {},
  isHeld: () => false,
  hasMainHold: () => false,
  hasOpenHookPrompt: () => false,
  noteTerminalEscape: () => {},
  forceRelease: () => ({ resolved: 0 }),
};

/**
 * A Claude session's `DecisionChannel`: the permission gate's handle once the
 * hook bridge exists (`attach`), `NO_GATE` until then, plus the tracker's
 * screen reads. It exists before the tracker so the tracker's own closures
 * can read the gate through it, lazily, as they read the daemon's gate map
 * before.
 */
class ClaudeDecisions implements DecisionChannel {
  screen: DecisionScreen | undefined;
  /** Set once the terminal exists. */
  reportsBlocked: (() => boolean) | undefined;
  private gate: ClaudeGate = NO_GATE;

  constructor(private readonly questionFor: (questionId: UUID) => Question | null) {}

  answerValidity(questionId: UUID): AnswerValidity {
    const question = this.questionFor(questionId);
    if (!question || question.isAnswered || question.terminalOnly) return { kind: 'closed' };
    const held = this.gate.answerValidity(questionId);
    if (held !== null) return held;
    // A formerly held card cannot regain authority after bounded closed-id
    // memory expires. A never-held card needs its actual current screen (#1200).
    if (question.held || !this.screen?.isPromptCurrent(questionId, question.text))
      return { kind: 'closed' };
    return { kind: 'current-prompt' };
  }

  attach(gate: SessionGateHandle): void {
    this.gate = gate;
  }

  answerHeld(questionId: UUID, answer: HeldAnswer, commit?: AnswerCommit): HeldAnswerOutcome {
    return this.gate.answerHeld(questionId, answer, commit);
  }

  retireQuestion(questionId: UUID): void {
    this.gate.retireQuestion(questionId);
  }

  isHeld(questionId: UUID): boolean {
    return this.gate.isHeld(questionId);
  }

  hasMainHold(): boolean {
    return this.gate.hasMainHold();
  }

  hasOpenHookPrompt(): boolean {
    return this.gate.hasOpenHookPrompt();
  }

  noteTerminalEscape(): void {
    this.gate.noteTerminalEscape();
  }

  forceRelease(reason: string): { resolved: number } {
    return this.gate.forceRelease(reason);
  }
}

/**
 * @param admitsBySession The harness's per-session "does this binder claim the
 *   event?" filters (#914): filled here when a hook bridge exists, emptied by
 *   `dispose()`. `ClaudeHarness.admitsAnySession` reads it.
 */
export async function createClaudeSession(
  deps: ClaudeLaunchDeps,
  ctx: HarnessLaunchContext,
  admitsBySession: Map<UUID, (input: HookInput) => boolean>,
): Promise<HarnessSession> {
  const checked = validateClaudeLocalArgs(ctx.extraArgs);
  if (!checked.ok) throw new ClaudeLaunchRefusal(checked.error, 2);

  const {
    sessionRegistry,
    sessionStore,
    bindingStore,
    liveSessionsRegistry,
    transcriptDiscovery,
    transcriptWatchers,
    transcriptFallbackTimers,
    subagentViews,
    foreignSessionEscalator,
    subagentAlerts,
    onQuestionResolved,
    onHarnessDenied,
    pushTurnFailed,
    dismissTurnFailed,
    chatAcceptance,
    cleanup,
    observeLocalPtyOutput,
    sessionNotifiers,
  } = deps;
  const {
    sessionId,
    workingDirectory,
    extraArgs,
    passThrough,
    reservedRows,
    messageApi,
    sendAndRecord,
    sendMessage,
  } = ctx;

  // The gate attaches once the hook bridge exists (below); the tracker's
  // closures read it through `decisions` lazily, so until then nothing is held
  // and nothing needs retiring.
  let disposed = false;
  const decisions = new ClaudeDecisions((questionId) =>
    disposed ? null : sessionRegistry.getQuestion(sessionId, questionId),
  );
  let closeBinder: (() => void) | null = null;
  let offBareEscape: (() => void) | null = null;
  /** Set with the PTY, before Claude starts and any hook can arrive. */
  let input: ClaudeInput | null = null;
  let controlsMod: ClaudeControlsModHandle | null = null;
  const removeHookListeners: Array<() => void> = [];
  let browserLaunch: BrowserLinkLaunch | undefined;
  let usage: ReturnType<NonNullable<ClaudeLaunchDeps['usageFor']>>;
  const DEFAULT_COMPACT_TIMEOUT_MS = 60_000;
  const MAX_COMPACT_SUMMARY_CHARS = 32 * 1024;
  let unconfirmedCompaction: string | null = null;
  let activeCompaction: {
    readonly binding: string | null;
    armed: boolean;
    settle: (outcome: CompactionOutcome) => void;
    cancel: () => void;
  } | null = null;

  // PTY output parser: streamStatusOnly suppresses regular agent content (comes
  // from transcript). Tool-output errors (e.g. "OAuth token revoked") bypass the
  // guard so terminal-only failures still reach remote clients.

  // QuestionPresenceTracker pairs hook-derived metadata with PTY-derived
  // screen presence: hooks record (no push), PTY confirms (push). Status
  // transitions out of 'waiting' drop pending records so a prompt Claude
  // resolved on its own never pushes. `hasLiveQuestions` backs the #712 orphan-prompt
  // fallback: it is how the tracker tells a PTY echo of a gate-pushed
  // escalation (already registered here) apart from a genuine orphan.
  //
  // The push callback forwards `messageApi.handleQuestion`'s
  // `QuestionRegistrationOutcome` return straight through (#888 criterion
  // iii): the tracker's own confirmed-delivery gate (`pairAndPush`) now
  // consumes that value directly instead of a separate `isQuestionLive`
  // dep that re-queried `sessionRegistry.getQuestion` after the fact -- the
  // deleted dep used to live here.
  const tracker = new QuestionPresenceTracker((q, opts) => messageApi.handleQuestion(q, opts), {
    onPromptObservation: () => input?.notePromptObserved(),
    // #1126: a held subagent card does not count, its dialog is not on
    // screen (see live-questions.ts). The gate handle is registered after
    // the hook bridge is set up; read lazily, absent means nothing is held.
    hasLiveQuestions: () =>
      hasLiveQuestionOnScreen(
        sessionRegistry.getSession(sessionId)?.currentQuestions.values() ?? [],
        (questionId) => decisions.isHeld(questionId as UUID),
      ),
    // #888/#920 hard requirement: a hook-less pending question (no
    // PermissionRequest/Notification ever fired for it) has no tool
    // signature for PermissionRelayGate to resolve it by, so its PTY render
    // disappearing is its ONLY resolution evidence -- see the tracker's own
    // module doc. Remove it from the single pendingness owner (which
    // broadcasts question_snapshot via onQuestionsChanged, #798) and fire the
    // SAME question_resolved + APNS-dismiss path every other cancellation
    // route uses (`onQuestionResolved`, the daemon's own, via `deps`) so a
    // client sees the card clear immediately, not only on the next snapshot.
    onHooklessQuestionGone: (questionId, reason) => {
      sessionRegistry.removeQuestion(
        sessionId,
        questionId as UUID,
        reason,
        undefined,
        'QuestionPresenceTracker.onHooklessQuestionGone',
      );
      onQuestionResolved(sessionId, questionId as UUID, 'cancelled');
      // #1005 Change B: since this trigger now also fires for HOOK-BORN cards,
      // removing the card is no longer the whole job -- the gate still tracks
      // its signature (`openQuestionSignatures`). Retire it so a later matching
      // tool event does not resolve and dismiss the card a second time. A
      // no-op when the gate has nothing for this id.
      try {
        decisions.retireQuestion(questionId as UUID);
      } catch (err) {
        logError(
          `[QuestionPresenceTracker] gate cleanup for superseded ${questionId.slice(0, 8)} threw: ${errorToString(err)}`,
        );
      }
    },
  });
  // #920: the tracker is this session's `decisions.screen`, which the answer
  // handler's prompt-currency guard (input-events.ts) reaches by sessionId.
  decisions.screen = tracker;

  const outputProcessor = new OutputProcessor(
    { sessionId, streamStatusOnly: true },
    {
      onMessage: (message) => {
        // Only fires for tool-output errors that bypass streamStatusOnly.
        messageApi.handleMessage(message);
      },
      onQuestion: (question) => {
        // #625 single gate: when a hook server is active the permission gate is
        // the primary authority for permission questions and drives their
        // pushes itself (held binary and multi-choice prompts at once via
        // onHeldEscalate, #1126). The PTY parser echoes EVERY on-screen prompt, so
        // routing those through unconditionally was the phantom-notification
        // source (>1,100 confirmed pushes, measured while auto-approve still
        // existed). But #624/#712 review found real prompts that reach ONLY
        // the PTY (Claude's native Agent-Teams permissions, a re-render after a
        // card was already dismissed; MCP
        // elicitation dialogs were a third until #889 registered the
        // `Elicitation` hook) — those were silently swallowed by the old
        // unconditional suppression. `onOrphanPTYPrompt` tells the two apart
        // structurally (pending hook record / live registered question means the
        // gate owns this cycle) and debounces the genuine orphans before pushing.
        if (deps.hookServer()) {
          tracker.onOrphanPTYPrompt(question);
          return;
        }
        tracker.onPTYPromptVisible(question);
      },
      onStatusChange: (status, context) => {
        if (!deps.hookServer()) {
          messageApi.handleStatusChange(status, context);
        }
        tracker.onStatusChange(status);
      },
    },
  );

  // Deterministic PTY -> transcript binding (#427). Resolve the
  // claudeSessionId Claude will write under BEFORE spawning, so sibling
  // daemons in the same cwd cannot race-claim each other's transcripts
  // through mtime-based discovery.
  try {
    // The prompt tail is literal. Keep it out of binding resolution and put injected flags
    // before the separator so Claude sees them as options.
    const separator = extraArgs.indexOf('--');
    const optionArgs = separator === -1 ? extraArgs : extraArgs.slice(0, separator);
    const promptArgs = separator === -1 ? [] : extraArgs.slice(separator);
    // Host arguments go after the caller's and before the binding's `--session-id` and `-n`,
    // so a variadic host flag (`--mcp-config <file>`) is always followed by a flag or nothing.
    const options = claudeArgsWithSelection(
      [...optionArgs, ...(ctx.hostArgs ?? [])],
      deps.selection,
    );
    if (
      deps.controlsModHooksDir !== undefined &&
      !claudeArgsBlockControlsMod(options, deps.profileEnv ?? process.env)
    ) {
      controlsMod = createClaudeControlsMod({
        hooksDir: deps.controlsModHooksDir,
        sessionId,
        onReady: () => {
          if (!disposed) deps.onControlsCapabilityChanged?.(sessionId);
        },
        onObserved: (observed) => {
          if (!disposed) deps.onControlsChanged?.(sessionId, observed);
        },
        log,
      });
    }
    const modArgs = controlsMod ? ['--plugin-dir', controlsMod.pluginDir] : [];
    const binding = resolveClaudeBinding(options, {
      displayName: `remi:${deps.wsPort()}`,
    });
    log(
      `[Binding] claude=${binding.claudeSessionId.slice(0, 8)} source=${binding.source} for remi=${sessionId.slice(0, 8)}`,
    );

    // Persist the binding before spawn so siblings observing the store
    // during the race window see our claim immediately.
    bindingStore.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: binding.claudeSessionId,
      projectPath: workingDirectory,
      port: deps.currentPort(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      ...deps.profileMetadata,
    });

    browserLaunch = await deps.prepareBrowser?.(sessionId, binding.claudeSessionId);
    browserLaunch?.check();
    try {
      usage = deps.usageFor?.(sessionId);
    } catch {
      logError('[Profiles] Usage observation unavailable');
    }

    const launchHookServer = deps.hookServer();
    if (launchHookServer) {
      const holdPolicy = permissionHoldPolicy(passThrough, deps.prompts());
      const hookBridgeHandle = setupHookBridge(
        {
          withholdTranscriptPath: deps.profileMetadata !== undefined,
          sessionRegistry,
          bindingStore,
          liveSessionsRegistry,
          transcriptWatchers,
          transcriptFallbackTimers,
          currentPort: deps.currentPort,
          transcriptDiscovery,
          ...(usage && { usage: usage.hooks }),
          subagentViews,
          foreignSessionEscalator,
          subagentAlerts,
          // Classify an escalation as binary vs design/plan-mode (#572/#573).
          alwaysEscalateTools: ALWAYS_ESCALATE_TOOLS,
          // #585: a held question the gate resolves without a user answer dismisses
          // its pushed card on every client.
          broadcastQuestionResolved: onQuestionResolved,
          // #1126: how long a binary prompt's hook waits for the phone, and
          // the registered hook timeout an abort is compared with; wrapper
          // structured questions use the long safety cap (#1837). See hold-policy.ts.
          holdMs: holdPolicy.holdMsFor,
          terminalPromptMs: holdPolicy.terminalPromptMs,
          hookTimeoutMs: holdPolicy.hookTimeoutMs,
          pushTerminalNotice: (sid, question, reason) =>
            sessionNotifiers.get(sid)?.pushTerminalNotice(sid, question, reason),
          dismissTerminalNotice: (sid, questionId) =>
            sessionNotifiers.get(sid)?.dismissTerminalNotice(sid, questionId),
          onHarnessDenied,
          // #1153: a turn that ended on an API error is one `turn_failed` push
          // per session through the session's dispatcher, never a card, once per
          // reason until a later main Stop clears it (`turn-failed.ts`, #1226).
          pushTurnFailed,
          dismissTurnFailed,
          onPermissionRequestObserved: () => input?.notePromptObserved(),
          onPostCompact: (event) => {
            if (event.trigger !== 'manual') return;
            if (event.binding === unconfirmedCompaction) {
              unconfirmedCompaction = null;
              return;
            }
            const waiter = activeCompaction;
            if (!waiter?.armed || event.binding !== waiter.binding) return;
            const summary =
              typeof event.compactSummary === 'string' && event.compactSummary.length > 0
                ? boundedEscape(event.compactSummary, MAX_COMPACT_SUMMARY_CHARS)
                : undefined;
            waiter.settle({
              outcome: 'completed',
              ...(summary !== undefined && { summary }),
            });
          },
          ...(deps.onMedia && { onMedia: deps.onMedia }),
          ...(deps.onControlsChanged && { onControlsChanged: deps.onControlsChanged }),
          chatAcceptance: {
            promptSubmitted: (sid, prompt) => chatAcceptance?.promptSubmitted(sid, prompt) ?? false,
            queuedCommand: (...command) => {
              input?.noteQueuedMessage();
              return chatAcceptance?.queuedCommand?.(...command) ?? false;
            },
            forget: (sid) => chatAcceptance?.forget(sid),
          },
          onSessionStart: ({ source, newStart }) => {
            log(
              `[Hooks] SessionStart source=${boundedEscape(source ?? 'none', 20)} newStart=${newStart} for remi=${sessionId.slice(0, 8)}`,
            );
            input?.noteSessionStart(source);
          },
        },
        {
          hookServer: launchHookServer,
          sessionId,
          workingDirectory,
          messageApi,
          sendAndRecord,
          tracker,
          // #1126: a wrapper session has a local terminal, so a subagent's
          // prompt is passed to it; a daemon-mode session holds it instead.
          hasLocalTerminal: holdPolicy.hasLocalTerminal,
        },
      );
      // The binder owns the fallback poll + #452 dir-watch (armed by its start()
      // inside setupHookBridge); record its teardown so dispose() reaches the
      // rotation dir-poll interval that the shared transcriptWatchers and
      // transcriptFallbackTimers cleanup in cli.ts cannot.
      closeBinder = hookBridgeHandle.closeBinder;
      // Keep the per-session gate handle (#573) so the answer path and
      // `remi unstick` reach this exact session's gate (`decisions`).
      decisions.attach(hookBridgeHandle.gate);
      // #914: lets the out-of-bridge turn-complete listener apply the same
      // session filter every in-bridge listener already uses.
      admitsBySession.set(sessionId, hookBridgeHandle.admits);
      // After the bridge's own listeners, so the binding and the draft are up to date. The bridge
      // reports `SessionStart` itself, because only it knows a restart from another session's.
      for (const event of REMI_REGISTERED_HOOK_EVENTS) {
        if (event === 'SessionStart') continue;
        removeHookListeners.push(
          launchHookServer.on(event, (hook) => {
            if (hookBridgeHandle.admits(hook)) input?.noteHook(hook);
          }),
        );
      }
    }

    const ptySession = createPtySessionForSession(
      {
        sessionRegistry,
        sessionStore,
        liveSessionsRegistry,
        outputSink: {
          process: (text) => {
            // #1773: real PTY output is an activity heartbeat even when the
            // parser has no status or question update to emit for this chunk.
            messageApi.noteWorkEvent({ type: 'activity' });
            outputProcessor.process(text);
            ctx.observeOutput?.(text);
          },
          flush: () => outputProcessor.flush(),
        },
        onConsumerEnded: () => {
          activeCompaction?.settle({
            outcome: 'failed',
            code: 'unavailable',
            reason: 'Session exited before compaction completed.',
          });
          browserLaunch?.consumerEnded();
        },
        wsPort: deps.wsPort(),
        sendMessage,
        cleanup,
        // #932 durable fix: feed the wrapper's quiescence + clean-boundary
        // gate with every chunk actually forwarded to the local terminal, and
        // -- when the chunk completes a bare ESC[r (DECSTBM full-screen
        // reset) -- ask the bar to repaint immediately instead of leaving row
        // N unprotected until the next tick or the heartbeat.
        observeLocalPtyOutput,
        promptUp: () => isPromptUp(decisions),
        atRest: () => input?.driver.turn?.() === 'idle',
        ...(ctx.onLocalWriteDetach !== undefined && {
          onLocalWriteDetach: ctx.onLocalWriteDetach,
        }),
      },
      {
        sessionId,
        workingDirectory,
        extraArgs: [...binding.args, ...modArgs, ...promptArgs],
        passThrough,
        reservedRows,
        ...((browserLaunch || deps.profileEnv || deps.usageFor) && {
          launch: {
            command: 'claude',
            childEnv: {
              ...deps.profileEnv,
              ...buildClaudeChildEnv(deps.wsPort(), reservedRows, deps.profileEnv ?? process.env),
              ...(deps.usageFor && {
                REMI_USAGE_FILE: usage?.destination,
                REMI_USAGE_OWNER: usage?.owner,
              }),
              ...(browserLaunch && { BROWSER: browserLaunch.browserPath }),
            },
            completeEnv: deps.profileEnv !== undefined,
          },
        }),
      },
    );

    decisions.reportsBlocked = () => ptySession.agentState.state === 'blocked';
    offBareEscape = ptySession.input.onBareEscape(() => decisions.noteTerminalEscape());
    browserLaunch?.attach(ptySession);
    // Without hooks nothing says when Claude is ready, so there is no driver and only typed chat.
    if (launchHookServer) {
      input = createClaudeInput({
        pty: ptySession,
        decisions,
        conversation: () => bindingStore.get(sessionId)?.claudeSessionId ?? null,
      });
    }
    const compact = launchHookServer
      ? async (
          request: CompactionRequest,
          guard: (phase: 'text' | 'enter') => CompactionGuardResult,
        ): Promise<CompactionOutcome> => {
          if (disposed || !ptySession.isRunning) {
            return {
              outcome: 'refused',
              code: 'unavailable',
              reason: 'Session is not running.',
            };
          }
          const bindingId = bindingStore.get(sessionId)?.claudeSessionId ?? null;
          if (
            activeCompaction !== null ||
            (bindingId !== null && bindingId === unconfirmedCompaction)
          ) {
            return {
              outcome: 'refused',
              code: 'already_running',
              reason: 'A compaction is already in progress for this session.',
            };
          }
          let command = '/compact';
          if (request.instructions !== undefined) {
            if (request.instructions.length > MAX_COMPACT_INSTRUCTIONS_LENGTH) {
              return {
                outcome: 'refused',
                code: 'rejected',
                reason: 'Compaction instructions exceed the 2000-character limit.',
              };
            }
            if (/[\r\n]/.test(request.instructions)) {
              return {
                outcome: 'refused',
                code: 'rejected',
                reason: 'Compaction instructions must be a single line.',
              };
            }
            if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(request.instructions)) {
              return {
                outcome: 'refused',
                code: 'rejected',
                reason: 'Compaction instructions contain unsupported control characters.',
              };
            }
            const trimmed = request.instructions.trim();
            if (trimmed.length > 0) command = `/compact ${trimmed}`;
          }
          const precheck = guard('text');
          if (!precheck.ok) {
            return { outcome: 'refused', code: precheck.code, reason: precheck.reason };
          }
          let resolveWaiter!: (outcome: CompactionOutcome) => void;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let settled = false;
          const waiterPromise = new Promise<CompactionOutcome>((resolve) => {
            resolveWaiter = resolve;
          });
          const cleanupWaiter = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            if (activeCompaction === waiter) activeCompaction = null;
          };
          const waiter = {
            binding: bindingId,
            armed: false,
            settle: (outcome: CompactionOutcome) => {
              if (settled) return;
              settled = true;
              cleanupWaiter();
              resolveWaiter(outcome);
            },
            cancel: () => {
              if (settled) return;
              settled = true;
              cleanupWaiter();
            },
          };
          activeCompaction = waiter;

          let guardRefusal: { code: CompactionOutcome['code']; reason: string } | null = null;
          let enteredTextPhase = false;
          try {
            let phaseNow: 'text' | 'enter' = 'text';
            await ptySession.submitInput(
              command,
              (phase) => {
                phaseNow = phase;
                if (settled) return false;
                if (disposed || !ptySession.isRunning) {
                  guardRefusal = {
                    code: 'unavailable',
                    reason: 'Session is no longer running.',
                  };
                  return false;
                }
                const check = guard(phase);
                if (!check.ok) {
                  guardRefusal = { code: check.code, reason: check.reason };
                  return false;
                }
                if (phase === 'text') {
                  // The command would be sent as a message, behind what is in the box.
                  if (!ptySession.input.mayWrite('message')) {
                    guardRefusal = {
                      code: 'rejected',
                      reason:
                        'There is unsent text or an image in the terminal. Send it, or clear it with Ctrl-C, first.',
                    };
                    return false;
                  }
                }
                return true;
              },
              'message',
              (effect) => {
                const perform = () => {
                  if (phaseNow === 'text') enteredTextPhase = true;
                  effect();
                  if (phaseNow === 'enter') waiter.armed = true;
                };
                if (!request.commit) {
                  perform();
                  return true;
                }
                if (request.commit(perform)) return true;
                guardRefusal = { code: 'not_attached', reason: 'Session authorization changed.' };
                return false;
              },
            );
          } catch {
            if (settled) return waiterPromise;
            waiter.cancel();
            return {
              outcome: 'failed',
              code: 'input_not_delivered',
              reason: enteredTextPhase
                ? 'Compaction command was not fully submitted; check the terminal before retrying.'
                : 'Compaction command could not be delivered to the terminal.',
            };
          }
          if (guardRefusal !== null) {
            const refused: { code: CompactionOutcome['code']; reason: string } = guardRefusal;
            waiter.cancel();
            return {
              outcome: 'refused',
              ...(refused.code !== undefined && { code: refused.code }),
              reason: enteredTextPhase
                ? `${refused.reason} Some /compact text may remain in the terminal; check it before retrying.`
                : refused.reason,
            };
          }
          if (settled) return waiterPromise;
          if (!settled) {
            const timeoutMs =
              request.timeoutMs ?? deps.compactTimeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
            timer = setTimeout(() => {
              unconfirmedCompaction = waiter.binding;
              waiter.settle({
                outcome: 'not_confirmed',
                reason:
                  'No compaction completion was confirmed within 60 seconds; the outcome is unknown.',
              });
            }, timeoutMs);
            timer.unref?.();
          }
          return waiterPromise;
        }
      : undefined;
    return {
      pty: ptySession,
      readBrief: (binding, signal) => {
        const file = transcriptWatchers.get(sessionId)?.filePath;
        return file
          ? readClaudeBrief(file, binding, signal)
          : Promise.resolve({ users: [], truncated: true });
      },
      decisions,
      ...(compact !== undefined && {
        compact,
        compactAvailable: () => launchHookServer?.isRunning === true,
      }),
      ...(controlsMod !== null && {
        canUpdateSessionControls: () =>
          !disposed && ptySession.isRunning && controlsMod?.isReady() === true,
        ...(deps.isBuiltinModelCatalog && {
          filterSessionControlsChoices: (models) =>
            controlsMod ? controlsMod.filterBuiltinModels(models) : models,
        }),
        updateSessionControls: async (request, guard) => {
          const mod = controlsMod;
          if (disposed || !ptySession.isRunning || !mod || !mod.isReady()) {
            return {
              outcome: 'unavailable',
              code: 'unsupported',
              reason: 'Claude session controls are not ready for this session.',
            };
          }
          if (!guard()) {
            return {
              outcome: 'refused',
              code: 'not_attached',
              reason: 'Session attachment or authorization changed.',
            };
          }
          const session = sessionRegistry.getSession(sessionId);
          const turnState = input?.driver.turn?.();
          const isTurnActive =
            turnState === 'running' ||
            session?.currentStatus === 'thinking' ||
            session?.currentStatus === 'waiting';
          const appliedOn = isTurnActive ? 'next_turn' : 'immediate';

          const prevModel =
            mod.currentControl()?.model ??
            session?.controls?.model.id ??
            mod.readyInfo()?.initialModel ??
            undefined;
          const modelChanged = request.model !== undefined && request.model !== prevModel;

          let attemptedWrite = false;
          let written = false;
          const perform = () => {
            if (disposed || !ptySession.isRunning || !mod.isReady() || !guard()) return;
            attemptedWrite = true;
            written = mod.writeControl({
              model: request.model,
              effort: request.effort,
              clearEffort: request.effort === null,
            });
          };
          if (request.commit) {
            if (!request.commit(perform)) {
              return {
                outcome: 'refused',
                code: 'not_attached',
                reason: 'Session authorization changed before applying the update.',
              };
            }
          } else {
            perform();
          }
          if (!attemptedWrite) {
            return {
              outcome: 'refused',
              code: 'binding_changed',
              reason: 'Session state or readiness changed before applying the update.',
            };
          }
          if (!written) {
            return {
              outcome: 'failed',
              code: 'failed',
              reason: 'Could not write session control state.',
            };
          }
          const currentState = mod.currentControl();
          const targetModel =
            request.model ??
            currentState?.model ??
            session?.controls?.model.id ??
            mod.readyInfo()?.initialModel ??
            undefined;
          const targetEffort =
            request.effort === null
              ? undefined
              : request.effort !== undefined
                ? request.effort
                : modelChanged
                  ? undefined
                  : currentState?.clearEffort
                    ? undefined
                    : (currentState?.effort ?? session?.controls?.effort);
          const controls: SessionControls | undefined = targetModel
            ? {
                model: { id: targetModel },
                ...(targetEffort !== undefined && { effort: targetEffort }),
              }
            : undefined;
          // Do not optimistically overwrite active Turn 1's reported controls while a turn runs;
          // Turn 2's observed.json / claudeAnswerControls confirms the switch instead.
          if (appliedOn === 'immediate' && controls !== undefined) {
            deps.onControlsChanged?.(sessionId, controls);
          }
          return {
            outcome: 'accepted',
            appliedOn,
            ...(controls !== undefined && { controls }),
          };
        },
      }),
      ...(input !== null && { input: input.driver }),
      ...(usage && {
        usage: {
          read: async (deadline: number, current: () => boolean) =>
            performance.now() < deadline && current() && usage?.reread() === true,
        },
      }),
      start: async () => {
        if (browserLaunch && disposed) throw new Error('Browser link session unavailable');
        browserLaunch?.starting();
        try {
          await ptySession.start();
          controlsMod?.startWatching();
          try {
            usage?.start();
          } catch {
            logError('[Profiles] Usage observation unavailable');
          }
          browserLaunch?.started();
        } catch (error) {
          try {
            await browserLaunch?.failed();
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Browser link session startup failed');
          }
          throw error;
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        activeCompaction?.settle({
          outcome: 'failed',
          code: 'unavailable',
          reason: 'Session closed before compaction completed.',
        });
        for (const remove of removeHookListeners) remove();
        offBareEscape?.();
        offBareEscape = null;
        input?.dispose();
        controlsMod?.dispose();
        controlsMod = null;
        try {
          usage?.dispose();
        } catch {
          logError('[Profiles] Usage observation unavailable');
        }
        try {
          browserLaunch?.dispose();
        } finally {
          try {
            closeBinder?.();
          } finally {
            // A closed session must stop admitting turns even if either teardown throws.
            admitsBySession.delete(sessionId);
          }
        }
      },
    };
  } catch (error) {
    disposed = true;
    for (const remove of removeHookListeners) remove();
    offBareEscape?.();
    offBareEscape = null;
    input?.dispose();
    controlsMod?.dispose();
    controlsMod = null;
    try {
      usage?.dispose();
    } catch {
      logError('[Profiles] Usage observation unavailable');
    }
    const errors: unknown[] = [error];
    try {
      closeBinder?.();
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    admitsBySession.delete(sessionId);
    try {
      await browserLaunch?.failed();
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Claude session construction failed');
    throw error;
  }
}
