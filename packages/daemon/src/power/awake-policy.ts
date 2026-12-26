import type { AgentStatus } from '@remi/shared';
import type { SessionWorkEvent } from '../api/message-api.ts';
import type { AwakeConfig } from '../config/config.ts';
import type { BatteryReading } from './readings/battery.ts';

/** The policy reads the `[awake]` table as loaded; a type-only import keeps it pure. */
export type AwakePolicyConfig = AwakeConfig;

export type AwakePolicyEvent =
  | SessionWorkEvent
  | { readonly type: 'questions'; readonly count: number }
  | { readonly type: 'tick' }
  | { readonly type: 'battery'; readonly reading: BatteryReading }
  // Terminal: only `AwakeSession.dispose()` sends it (PTY exit, registry close,
  // daemon cleanup). Claude's SessionEnd hook also fires on /clear and /resume
  // with the daemon alive, so the hook maps to a turn close instead (#1773).
  | { readonly type: 'session-end' }
  | { readonly type: 'holder-started' }
  // The running caffeinate is gone but may be started again; no renewal is due.
  | { readonly type: 'holder-lost' }
  // caffeinate cannot run at all (missing or not executable): latched.
  | { readonly type: 'holder-failed' };

export type AwakeReason = 'question' | 'turn open' | 'executing' | 'waiting' | 'thinking';
type BatteryBlock = 'battery floor' | 'battery unknown';
export type AwakeReleaseReason =
  | BatteryBlock
  | 'grace'
  | 'stuck bound'
  | 'question cap'
  | 'session end'
  | 'disabled'
  | 'caffeinate unavailable';

export type AwakePolicyEffect =
  | { readonly type: 'hold'; readonly reason: AwakeReason }
  | { readonly type: 'release'; readonly reason: AwakeReleaseReason }
  | { readonly type: 'warning'; readonly reason: 'stuck bound' | 'question cap' }
  | { readonly type: 'renew' }
  | { readonly type: 'read-battery' }
  | { readonly type: 'battery-refused'; readonly reason: BatteryBlock };

export interface AwakePolicyState {
  readonly status: AgentStatus;
  readonly turnOpen: boolean;
  readonly questionCount: number;
  readonly questionStartedAt: number | null;
  readonly lastActivityAt: number | null;
  readonly idleSince: number | null;
  readonly held: boolean;
  readonly ended: boolean;
  readonly failed: boolean;
  readonly questionCapLogged: boolean;
  readonly holderStartedAt: number | null;
  readonly lastObservedAt: number;
  readonly battery: BatteryReading | null;
  readonly batteryReadAt: number | null;
  readonly batteryReadPending: boolean;
  readonly batteryUnknownReads: number;
  readonly batteryBlocked: boolean;
}

export interface AwakePolicyResult {
  readonly state: AwakePolicyState;
  readonly effects: readonly AwakePolicyEffect[];
  readonly nextDeadline: number | null;
}

const BUSY_STATUSES: ReadonlySet<AgentStatus> = new Set(['thinking', 'executing', 'waiting']);
/**
 * Fixed, not a config option: a holder is renewed after 80 percent of its
 * `ttl_minutes`, so the replacement starts with a fifth of the TTL to spare
 * (ADR 0050, "renewed while busy by spawning the new holder before killing the
 * old one").
 */
export const RENEWAL_FRACTION = 0.8;

export function initialAwakePolicyState(at = 0): AwakePolicyState {
  return {
    status: 'idle',
    turnOpen: false,
    questionCount: 0,
    questionStartedAt: null,
    lastActivityAt: null,
    idleSince: null,
    held: false,
    ended: false,
    failed: false,
    questionCapLogged: false,
    holderStartedAt: null,
    lastObservedAt: at,
    battery: null,
    batteryReadAt: null,
    batteryReadPending: false,
    batteryUnknownReads: 0,
    batteryBlocked: false,
  };
}

interface Assessment {
  /** A busy status the stuck bound applies to (`waiting` under a pending question is the question's). */
  readonly statusBusy: boolean;
  /** An open turn the stuck bound applies to (a turn blocked on a pending question is the question's). */
  readonly turnBusy: boolean;
  readonly fresh: boolean;
  readonly questionActive: boolean;
  readonly questionExpired: boolean;
}

/**
 * While a question is pending, the waiting that comes with it (the `waiting`
 * status and the open turn it blocks) is covered by the question, so only
 * `question_hold_minutes` bounds it; activity that arrives meanwhile cannot
 * extend the hold past the cap (#1773 C4). A busy `thinking` or `executing`
 * status (a subagent still working, for example) still holds on its own.
 */
function assess(config: AwakePolicyConfig, state: AwakePolicyState, now: number): Assessment {
  const questionPending = state.questionCount > 0 && state.questionStartedAt !== null;
  const questionExpired =
    questionPending &&
    state.questionStartedAt !== null &&
    now - state.questionStartedAt >= config.question_hold_minutes * 60_000;
  return {
    statusBusy:
      BUSY_STATUSES.has(state.status) && !(state.status === 'waiting' && state.questionCount > 0),
    turnBusy: state.turnOpen && state.questionCount === 0,
    fresh:
      state.lastActivityAt !== null &&
      now - state.lastActivityAt < config.stuck_busy_minutes * 60_000,
    questionActive: questionPending && !questionExpired,
    questionExpired,
  };
}

/**
 * Pure level-1 policy reducer. All deadline comparisons use the supplied
 * monotonic millisecond clock; older timestamps are clamped to the last time
 * observed so a wall-clock rollback cannot release early or extend a hold.
 */
export function stepAwakePolicy(
  config: AwakePolicyConfig,
  current: AwakePolicyState,
  event: AwakePolicyEvent,
  at: number,
): AwakePolicyResult {
  const now = Math.max(current.lastObservedAt, Number.isFinite(at) ? at : current.lastObservedAt);
  let next: AwakePolicyState = { ...current, lastObservedAt: now };
  const effects: AwakePolicyEffect[] = [];

  switch (event.type) {
    case 'status':
      next = { ...next, status: event.status, lastActivityAt: now };
      break;
    case 'activity':
      next = { ...next, lastActivityAt: now };
      break;
    case 'turn-open':
      next = { ...next, turnOpen: true, lastActivityAt: now };
      break;
    case 'turn-close':
      next = { ...next, turnOpen: false, lastActivityAt: now };
      break;
    case 'session-end':
      next = { ...next, ended: true, turnOpen: false, status: 'idle', lastActivityAt: now };
      break;
    case 'questions': {
      const count = Number.isFinite(event.count) ? Math.max(0, Math.floor(event.count)) : 0;
      // The cap clock starts when the count goes from zero to nonzero; a question
      // replaced at the same count keeps the clock it had.
      const questionStartedAt =
        count === 0 ? null : current.questionCount === 0 ? now : current.questionStartedAt;
      next = {
        ...next,
        questionCount: count,
        questionStartedAt,
        questionCapLogged: count === 0 ? false : current.questionCapLogged,
        lastActivityAt: now,
      };
      break;
    }
    case 'holder-started':
      next = { ...next, holderStartedAt: now };
      break;
    case 'holder-lost':
      next = { ...next, holderStartedAt: null };
      break;
    case 'holder-failed':
      next = { ...next, failed: true, holderStartedAt: null };
      break;
    case 'battery':
      next = {
        ...next,
        battery: event.reading,
        batteryReadAt: now,
        batteryReadPending: false,
        batteryUnknownReads: event.reading.kind === 'unknown' ? current.batteryUnknownReads + 1 : 0,
      };
      break;
    case 'tick':
      break;
  }

  const view = assess(config, next, now);
  // While a question is pending and inside its cap, the question is the
  // governing bound: a stale busy status neither warns nor is dropped, so an
  // answer that arrives late (any questions event refreshes activity) resumes
  // the work's own hold instead of falling to the idle grace (#1773).
  const stuckExpired = !view.questionActive && (view.statusBusy || view.turnBusy) && !view.fresh;
  const statusActive = view.statusBusy && view.fresh;
  const turnActive = view.turnBusy && view.fresh;
  const activeReasons = view.questionActive || statusActive || turnActive;
  const capReached = view.questionExpired && !current.questionCapLogged;
  const blocked = !config.level1 || next.ended || next.failed;

  if (view.questionExpired && !next.questionCapLogged) {
    if (!blocked) effects.push({ type: 'warning', reason: 'question cap' });
    next = { ...next, questionCapLogged: true };
  }
  if (stuckExpired) {
    // The stale turn and status are dropped in the same step, so later PTY
    // output cannot re-arm them; only a new turn-open or busy status can.
    if (!blocked) effects.push({ type: 'warning', reason: 'stuck bound' });
    next = { ...next, turnOpen: false, status: 'idle' };
  }

  const wasHeld = current.held;
  let held = false;
  let idleSince: number | null = null;
  let releaseReason: AwakeReleaseReason = 'grace';

  if (next.ended) {
    releaseReason = 'session end';
  } else if (!config.level1) {
    releaseReason = 'disabled';
  } else if (next.failed) {
    releaseReason = 'caffeinate unavailable';
  } else if (activeReasons) {
    held = true;
  } else if (wasHeld && (capReached || stuckExpired)) {
    // A cap or a stuck bound is the limit itself: no idle grace after it. The
    // cap is the limit only in the step where it expires; work that outlived it
    // and ends later with the question still pending takes the normal grace.
    releaseReason = capReached ? 'question cap' : 'stuck bound';
  } else if (wasHeld) {
    idleSince = current.idleSince ?? now;
    if (now < idleSince + config.idle_grace_seconds * 1_000) held = true;
  }

  let nextBatteryCheck: number | null = null;
  if (config.level1_battery_floor_percent > 0 && next.battery?.kind !== 'none') {
    const checkAt =
      next.batteryReadAt === null ? now : next.batteryReadAt + config.battery_check_seconds * 1_000;
    // Poll while there is work (or a hold in its idle grace), including while
    // the battery floor prevents a hold. A slow reading never overlaps another.
    if (held && !next.batteryReadPending) {
      if (now >= checkAt) {
        effects.push({ type: 'read-battery' });
        next = { ...next, batteryReadPending: true };
      } else {
        nextBatteryCheck = checkAt;
      }
    }

    const battery = next.battery;
    const batteryBlock = batteryBlockFor(config, next);
    if (held && batteryBlock !== null) {
      releaseReason = batteryBlock;
      held = false;
      if (!next.batteryBlocked && !wasHeld && now < checkAt) {
        effects.push({ type: 'battery-refused', reason: batteryBlock });
      }
      if (wasHeld || now < checkAt) next = { ...next, batteryBlocked: true };
    } else if (!wasHeld && (battery === null || now >= checkAt)) {
      // A new hold needs a current successful read. An existing hold can stay
      // up while a read runs or while an unknown reading is within tolerance.
      held = false;
    }
    if (battery !== null && battery.kind !== 'unknown' && batteryBlock === null) {
      next = { ...next, batteryBlocked: false };
    }
    if (next.batteryBlocked && !activeReasons) nextBatteryCheck = null;
  }

  next = {
    ...next,
    held,
    idleSince: held && !activeReasons ? idleSince : null,
    holderStartedAt: held ? next.holderStartedAt : null,
  };

  if (!wasHeld && held) {
    effects.push({
      type: 'hold',
      reason: reasonFor(next, view.questionActive, statusActive, turnActive),
    });
  } else if (wasHeld && !held) {
    effects.push({ type: 'release', reason: releaseReason });
  }

  if (held && next.holderStartedAt !== null) {
    const renewalAt = next.holderStartedAt + config.ttl_minutes * 60_000 * RENEWAL_FRACTION;
    if (now >= renewalAt) effects.push({ type: 'renew' });
  }

  // Work still ages out while a read is pending or the battery blocks it.
  const workDeadline = deadlineFor(config, next, now, activeReasons);
  const nextDeadline =
    workDeadline === null
      ? nextBatteryCheck
      : Math.min(workDeadline, nextBatteryCheck ?? Number.POSITIVE_INFINITY);
  return { state: next, effects, nextDeadline };
}

function batteryBlockFor(config: AwakePolicyConfig, state: AwakePolicyState): BatteryBlock | null {
  const battery = state.battery;
  if (
    battery?.kind === 'battery' &&
    battery.source === 'battery' &&
    battery.percent < config.level1_battery_floor_percent
  )
    return 'battery floor';
  if (
    battery?.kind === 'unknown' &&
    (!state.held || state.batteryUnknownReads >= config.level1_battery_unknown_reads)
  ) {
    return 'battery unknown';
  }
  return null;
}

function reasonFor(
  state: AwakePolicyState,
  questionActive: boolean,
  statusActive: boolean,
  turnActive: boolean,
): AwakeReason {
  if (questionActive) return 'question';
  if (statusActive && state.status === 'executing') return 'executing';
  if (statusActive && state.status === 'waiting') return 'waiting';
  if (turnActive) return 'turn open';
  if (statusActive) return 'thinking';
  return 'turn open';
}

function deadlineFor(
  config: AwakePolicyConfig,
  state: AwakePolicyState,
  now: number,
  activeReasons: boolean,
): number | null {
  if (!state.held && (!activeReasons || !config.level1 || state.ended || state.failed)) return null;
  const deadlines: number[] = [];
  const view = assess(config, state, now);
  if ((view.statusBusy || view.turnBusy) && view.fresh && state.lastActivityAt !== null) {
    deadlines.push(state.lastActivityAt + config.stuck_busy_minutes * 60_000);
  }
  if (state.questionCount > 0 && state.questionStartedAt !== null) {
    const questionDeadline = state.questionStartedAt + config.question_hold_minutes * 60_000;
    if (questionDeadline > now) deadlines.push(questionDeadline);
  }
  if (state.idleSince !== null) {
    const graceDeadline = state.idleSince + config.idle_grace_seconds * 1_000;
    if (graceDeadline > now) deadlines.push(graceDeadline);
  }
  if (state.holderStartedAt !== null) {
    const renewalAt = state.holderStartedAt + config.ttl_minutes * 60_000 * RENEWAL_FRACTION;
    if (renewalAt > now) deadlines.push(renewalAt);
  }
  return deadlines.length > 0 ? Math.min(...deadlines) : null;
}
