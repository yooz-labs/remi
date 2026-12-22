import * as path from 'node:path';
import type { ResolvedBy, UUID } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import type { RemiConfig } from '../config/config.ts';
import type { ClaudeHarness } from '../harness/claude.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { PermissionDeniedHookInput } from '../hooks/index.ts';
import type { DelegatedSession } from '../mcp/delegated-session.ts';
import { createClaudeTurnStop } from '../notifications/claude-turn-stop.ts';
import { DeviceTokenStore } from '../notifications/device-token-store.ts';
import { pushHarnessDenied } from '../notifications/harness-denied.ts';
import {
  type LegacyPushPolicy,
  legacyChannelOpen,
  legacyPushFields,
} from '../notifications/legacy-push-policy.ts';
import type { NotificationDispatcher } from '../notifications/notification-dispatcher.ts';
import { isLegacyPushRetired, sendPushTrigger } from '../notifications/push-client.ts';
import {
  SecurePushContexts,
  type SecurePushRuntime,
} from '../notifications/secure-push-contexts.ts';
import type { SecurePushService, SecureSessionPush } from '../notifications/secure-push-service.ts';
import { createTurnEventSink } from '../notifications/turn-events.ts';
import { createTurnFailedRoutes } from '../notifications/turn-failed.ts';
import { TurnTimer } from '../notifications/turn-timer.ts';
import {
  type SubagentAlert,
  SubagentAlerter,
  alertBody,
  alertTitle,
} from '../permission-relay/index.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import { log, logError } from './logger.ts';
import { createQuestionResolver } from './question-resolution.ts';
import { getPrimarySessionId } from './session-state.ts';

interface CreateSecurePushRuntimeDeps {
  readonly cliPushSecret: string | undefined;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly REMI_DIR: string;
  readonly remiConfig: RemiConfig;
  readonly sessionRegistry: SessionRegistry;
}

export function createSecurePushRuntime(deps: CreateSecurePushRuntimeDeps) {
  const { cliPushSecret, harnessSessions, REMI_DIR, remiConfig } = deps;

  const securePushContexts = new SecurePushContexts({
    questionFor: (sessionId, questionId) => deps.sessionRegistry.getQuestion(sessionId, questionId),
    validityFor: (sessionId, questionId) =>
      harnessSessions.get(sessionId)?.decisions.answerValidity(questionId) ?? { kind: 'closed' },
  });
  const securePushRuntimes = new Map<UUID, SecurePushRuntime>();
  let securePushService: SecurePushService | undefined;

  function securePushForSession(sessionId: UUID): SecureSessionPush | undefined {
    const runtime = securePushRuntimes.get(sessionId);
    return runtime ? securePushService?.forRuntime(runtime) : undefined;
  }
  function finishSecurePushRuntime(sessionId: UUID, expected?: SecurePushRuntime): void {
    const runtime = securePushRuntimes.get(sessionId);
    if (!runtime || (expected && runtime !== expected)) return;
    securePushContexts.finish(runtime);
    securePushRuntimes.delete(sessionId);
  }
  /** How long a teardown waits for the dismissals its session's disposal emitted (#1200, B3). */
  const SECURE_TEARDOWN_WAIT_MS = 3000;
  /**
   * First step of every teardown: nothing new and nothing actionable can be pushed from the
   * runtime, but the dismissals of cards it already pushed still can (B3). The session's disposal
   * emits those dismissals; `closeSecurePushRuntime` follows it.
   */
  function retireSecurePushRuntime(sessionId: UUID): void {
    const runtime = securePushRuntimes.get(sessionId);
    if (runtime) securePushContexts.retire(runtime);
  }
  /**
   * Last step of a teardown, after the disposal: dismiss the pushed cards the disposal did not (the
   * session is already out of the registry when a close is announced), wait (bounded) for the
   * dismissals, then finish.
   */
  async function closeSecurePushRuntime(
    sessionId: UUID,
    expected?: SecurePushRuntime,
  ): Promise<void> {
    const runtime = securePushRuntimes.get(sessionId);
    if (!runtime || (expected && runtime !== expected)) return;
    try {
      securePushService?.dismissUndismissedQuestions(runtime);
      await securePushService?.drain(runtime, SECURE_TEARDOWN_WAIT_MS);
    } finally {
      finishSecurePushRuntime(sessionId, runtime);
    }
  }
  function legacyPushPolicy(): LegacyPushPolicy {
    return {
      legacyEnabled: remiConfig.notifications.legacy_push_enabled,
      authorityDirectory: REMI_DIR,
      ...(cliPushSecret === undefined ? {} : { pushSecret: cliPushSecret }),
    };
  }

  // Per-session APNS dispatchers (#585, P7), keyed by sessionId, so the
  // question-resolved path can fire a quiet lock-screen dismissal through the same
  // device-token fan-out that pushed the card. Populated by createNewSession,
  // before it asks the harness to build the session (#1165 E); removed on session
  // close.
  const sessionNotifiers: Map<UUID, NotificationDispatcher> = new Map();
  // `StopFailure` -> the session's `turn_failed` push, and its later dismissal
  // (#1153); no config involved, see `createTurnFailedRoutes`.
  const turnFailedRoutes = createTurnFailedRoutes(sessionNotifiers);
  return {
    retireSecurePushRuntime,
    closeSecurePushRuntime,
    sessionNotifiers,
    legacyPushPolicy,
    securePushForSession,
    securePushContexts,
    securePushRuntimes,
    turnFailedRoutes,
    get securePushService() {
      return securePushService;
    },
    set securePushService(value: SecurePushService | undefined) {
      securePushService = value;
    },
  };
}

interface StartNotificationRuntimeDeps {
  readonly claudeHarness: ClaudeHarness;
  readonly cliPushSecret: string | undefined;
  readonly cliSignalingUrl: string | undefined;
  readonly legacyPushPolicy: () => LegacyPushPolicy;
  readonly REMI_DIR: string;
  readonly remiConfig: RemiConfig;
  readonly securePushForSession: (sessionId: string) => SecureSessionPush | undefined;
  readonly sessionNotifiers: Map<string, NotificationDispatcher>;
  readonly sessionRegistry: SessionRegistry;
  readonly delegation: { readonly delegatedSession: DelegatedSession | null };
}

export function startNotificationRuntime(deps: StartNotificationRuntimeDeps) {
  const {
    cliPushSecret,
    cliSignalingUrl,
    legacyPushPolicy,
    REMI_DIR,
    remiConfig,
    securePushForSession,
    sessionNotifiers,
    sessionRegistry,
  } = deps;

  // Device tokens for push notifications. Kept across a WebSocket disconnect
  // (#286): push notifications are the suspended-app path, so dropping a token on
  // disconnect breaks the only case they exist for. They end on the explicit
  // removal (`unregister_device_token`), on an APNS rejection, or when the push
  // lease runs out (#1254).
  // Persistent, shared device-token registry (epic #603 Phase 6, R4): every local
  // daemon loads the same `~/.remi/device-tokens.json` so a fresh worktree daemon
  // can push immediately, and a dead token pruned on APNS rejection stays pruned.
  // `deviceTokens` is the store's live in-memory map (stable reference), so all the
  // existing Map consumers are unchanged. Every push path re-reads the file first
  // (`refreshFromDisk`), so a sibling's removal, mute (#1258) or expiry applies.
  //
  // #1254: `connectionTokens` holds the token each live connection registered.
  // While the phone stays connected its push lease is renewed and it never
  // expires here (`isLive`), and when the connection closes the lease counts
  // from that moment. The app re-registers on every new connection.
  const connectionTokens = new Map<UUID, string>();
  const pushLeaseMs = remiConfig.notifications.push_lease_hours * 3_600_000;
  const deviceTokenStore = new DeviceTokenStore(path.join(REMI_DIR, 'device-tokens.json'), {
    leaseMs: pushLeaseMs,
    isLive: (token) => {
      for (const held of connectionTokens.values()) if (held === token) return true;
      return false;
    },
  });
  deviceTokenStore.load();
  const deviceTokens = deviceTokenStore.map;
  const pushLeaseTouchTimer = setInterval(
    () => {
      if (connectionTokens.size > 0) deviceTokenStore.touch(connectionTokens.values());
    },
    pushLeaseMs > 0 ? Math.min(15 * 60_000, Math.max(1000, pushLeaseMs / 3)) : 15 * 60_000,
  );
  pushLeaseTouchTimer.unref?.();
  const forgetConnectionToken = (connectionId: UUID): void => {
    const token = connectionTokens.get(connectionId);
    if (token === undefined) return;
    connectionTokens.delete(connectionId);
    deviceTokenStore.touch([token]);
  };

  // Daemon-wide destructive-command alerter for subagents, foreground or
  // background (#807). Shared across every session's hook bridge for the same
  // reason as the escalator above: the rate-limit window must be daemon-wide,
  // or a fleet of agents spread over several sessions each gets its own quota
  // and the throttle stops throttling. See `subagent-alert.ts` for why this alerts rather than gates.
  const subagentAlerter = new SubagentAlerter(remiConfig.notifications.subagent_alert);

  /** Deliver a subagent alert (#807): a log line plus a dismiss-only push. The
   *  hook bridge calls it when a subagent's call that matched an alert
   *  pattern finished without ever prompting (#1155, see `subagent-alert.ts`).
   *  Fire-and-forget: it must never delay or throw into hook handling. */
  function deliverSubagentAlert(alert: SubagentAlert): void {
    const title = alertTitle(alert);
    const body = alertBody(alert);
    // Log unconditionally: the push can fail or be throttled downstream, and the
    // local record is what makes a silent background decision auditable. The
    // alert's text stays out of the log (#1200: it can carry a command).
    log('[SubagentAlert] push requested');
    const sessionId = getPrimarySessionId();
    const secure = sessionId ? securePushForSession(sessionId) : undefined;
    if (secure)
      void secure.send({ kind: 'subagent_alert', logicalId: 'subagent-alert', title, body });

    // A device removed or expired by a sibling daemon gets nothing (#1259 review).
    deviceTokenStore.refreshFromDisk();
    if (deviceTokens.size === 0) return;
    const signalingUrl = cliSignalingUrl ?? remiConfig.network.signaling_url;
    const legacyPolicy = legacyPushPolicy();
    // A disabled or secretless legacy channel has no recipients (#1200, B6).
    for (const dt of legacyChannelOpen(legacyPolicy) ? deviceTokens.values() : []) {
      // Deliberately no `category` / `options` / `questionId`: this is
      // dismiss-only and answers nothing (see subagent-alert.ts module doc).
      void sendPushTrigger(signalingUrl, dt.token, {
        title,
        body,
        ...legacyPushFields(legacyPolicy),
        kind: 'subagent_alert',
      }).catch((error) => {
        if (!isLegacyPushRetired(error)) logError('[SubagentAlert] push failed');
      });
    }
  }

  /** Push a `harness_denied` notice (#1126): Claude Code's auto-mode
   *  classifier blocked a tool call. Informational, per-device mutable
   *  (`pushPrefs.harnessDenied`), fire-and-forget like the alert above. */
  function onHarnessDenied(input: PermissionDeniedHookInput): void {
    const primarySessionId = getPrimarySessionId();
    const session = primarySessionId ? sessionRegistry.getSession(primarySessionId) : undefined;
    log('[HarnessDenied] notice requested');
    // Pick up a device removed or muted by a sibling daemon since our last
    // read (#690), as the question push does.
    try {
      deviceTokenStore.refreshFromDisk();
    } catch {
      logError('[HarnessDenied] device token refresh failed');
    }
    pushHarnessDenied(
      {
        deviceTokens: deviceTokens.values(),
        sessionId: primarySessionId ?? 'unbound',
        signalingUrl: cliSignalingUrl ?? remiConfig.network.signaling_url,
        ...legacyPushPolicy(),
        ...(primarySessionId && securePushForSession(primarySessionId)
          ? { securePush: securePushForSession(primarySessionId) as SecureSessionPush }
          : {}),
        sessionName: session?.name || 'Agent',
        send: sendPushTrigger,
        onError: () => logError('[HarnessDenied] push failed'),
      },
      input,
    );
  }

  // Daemon-wide turn-duration tracker (#914). Fed from HookServer's onAnyEvent
  // for every hook event (see the two HookServer constructions below), keyed
  // on `prompt_id` -- present on every hook payload's common fields. Originally
  // cost no DEDICATED hook registration (it rode whatever events were already
  // registered for other reasons); since #893 registered `UserPromptSubmit`
  // (originally for the auto-approve authority summary, deleted in #1125; the
  // registration now stays for this tracker), that event is the earliest one
  // `onAnyEvent` sees per turn, so
  // `elapsedMs` measures from actual prompt submission instead of
  // approximating from the first tool-use/permission event -- see turn-timer.ts
  // for the accuracy/notification-threshold consequence. See turn-timer.ts for
  // why the map is safe to share across the daemon's one session.
  const turnTimer = new TurnTimer();

  /**
   * The turn-event sink (#1180): the one place a finished turn becomes a push, for any harness.
   * Everything it reads is read when a turn ends (the config, the devices, the endpoint), so a
   * change while the daemon runs is seen. `onTurnStop` below is Claude's way in; the Codex harness
   * is handed the same sink and calls it from its `turn/completed` frames.
   */

  const turnEventSink = createTurnEventSink({
    // A delegated worker's parent reads how its turns end; only that push is suppressed (M1).
    suppressTurnCompleted: () =>
      deps.delegation.delegatedSession?.suppressesTurnCompletePush() === true,
    config: () => ({
      onTurnComplete: remiConfig.notifications.on_turn_complete,
      turnCompleteMinSeconds: remiConfig.notifications.turn_complete_min_seconds,
    }),
    // Read fresh, so a sibling's mute (#1258) or an expired lease (#1254) applies.
    deviceTokens: () => {
      deviceTokenStore.refreshFromDisk();
      return deviceTokens.values();
    },
    sessionName: (sessionId) => sessionRegistry.getSession(sessionId)?.name,
    notifiers: sessionNotifiers,
    signalingUrl: () => cliSignalingUrl ?? remiConfig.network.signaling_url,
    pushSecret: () => cliPushSecret,
    legacyPolicy: legacyPushPolicy,
    securePush: securePushForSession,
    send: sendPushTrigger,
    log,
    onError: () => logError('[TurnComplete] push failed'),
  });
  /** The sink, with a delegated worker's mailbox told how each turn ended (M1). */
  const turnEvents: typeof turnEventSink = {
    turnCompleted: (event) => {
      if (!event.reentry)
        deps.delegation.delegatedSession?.observeTurn('completed', event.lastAssistantMessage);
      turnEventSink.turnCompleted(event);
    },
    turnFailed: (event) => {
      deps.delegation.delegatedSession?.observeTurn('failed', event.errorDetails ?? event.error);
      turnEventSink.turnFailed(event);
    },
    turnSucceeded: (sessionId) => turnEventSink.turnSucceeded(sessionId),
  };

  /**
   * Claude's `Stop` listener (#914): the #914 session filter, then the turn's duration from the
   * timer above, handed to the sink (`notifications/claude-turn-stop.ts`; #1180 moved the filter
   * order, the timer reads and the hand-off out of `cli.ts` so a test reaches them, and the gate,
   * the text and the fan-out into the sink). `claudeHarness` is built further down; the filter
   * asks it when a Stop arrives, never before.
   */
  const onTurnStop = createClaudeTurnStop({
    admits: (input) => deps.claudeHarness.admitsAnySession(input),
    timer: turnTimer,
    primarySessionId: getPrimarySessionId,
    sink: turnEvents,
  });
  return {
    deviceTokens,
    deviceTokenStore,
    connectionTokens,
    subagentAlerter,
    deliverSubagentAlert,
    onHarnessDenied,
    turnEvents,
    forgetConnectionToken,
    pushLeaseMs,
    pushLeaseTouchTimer,
    turnTimer,
    onTurnStop,
  };
}

interface CreateQuestionResolutionDeps {
  readonly registry: AdapterRegistry;
  readonly sessionNotifiers: Map<string, NotificationDispatcher>;
  readonly registries: { readonly closingResolved: Set<string> | null };
}

export function createQuestionResolution(deps: CreateQuestionResolutionDeps) {
  const { registry, sessionNotifiers } = deps;

  /**
   * Cross-client question dismissal (#585, P7). Fired when a pending question stops
   * being pending on ANY channel: (a) a phone answer remi applied (input-events
   * `handleAnswer`, reason 'answered'), or (b) anything else: an external
   * resolution, a Stop / SubagentStop / SessionEnd sweep, a superseded render,
   * `remi unstick`, or a phone answer that was refused (reason 'cancelled'). Since
   * #1125 the daemon never sends the protocol's 'auto_approved' / 'auto_denied'
   * reasons. `resolvedBy` names the cause when the caller knows it (#1235, ADR 0038).
   * `questionResolver` does the two throw-safe things, once per card (the first
   * resolution that names a cause wins):
   *   1. Broadcast `question_resolved` to every connected client so each dismisses
   *      its card (in-app, over the WebSocket / Telegram via the AdapterRegistry).
   *   2. Fire a quiet APNS dismissal through this session's NotificationDispatcher
   *      (apns-collapse-id = questionId, content-available) so a suspended device's
   *      lock-screen card is cleared.
   * Each step is independently guarded so a failure in one never blocks the other,
   * and neither can propagate into the answer handler or the gate decision.
   */
  const questionResolver = createQuestionResolver({
    broadcast: (message) => registry.broadcast(message),
    dismissPush: (sessionId, questionId) =>
      sessionNotifiers.get(sessionId)?.dismiss(sessionId, questionId),
    logError,
  });

  const onQuestionResolved = (
    sessionId: UUID,
    questionId: UUID,
    reason: 'answered' | 'cancelled',
    resolvedBy?: ResolvedBy,
  ): void => {
    deps.registries.closingResolved?.add(questionId);
    questionResolver.resolve(sessionId, questionId, reason, resolvedBy);
  };
  return { onQuestionResolved, questionResolver };
}
