import { describe, expect, test } from 'bun:test';
import { DEFAULT_CONFIG } from '../../src/config/config.ts';
import {
  type AwakePolicyConfig,
  type AwakePolicyEvent,
  type AwakePolicyResult,
  initialAwakePolicyState,
  stepAwakePolicy,
} from '../../src/power/awake-policy.ts';

const config: AwakePolicyConfig = {
  ...DEFAULT_CONFIG.awake,
  level1_battery_floor_percent: 0,
  question_hold_minutes: 30,
  idle_grace_seconds: 120,
  stuck_busy_minutes: 15,
  ttl_minutes: 20,
};

function step(
  current: AwakePolicyResult['state'],
  event: AwakePolicyEvent,
  at: number,
  override: Partial<AwakePolicyConfig> = {},
): AwakePolicyResult {
  return stepAwakePolicy({ ...config, ...override }, current, event, at);
}

describe('awake level-1 policy', () => {
  test('a turn with no tool calls holds from UserPromptSubmit alone', () => {
    const result = step(initialAwakePolicyState(10), { type: 'turn-open' }, 10);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'turn open' }]);
    expect(result.nextDeadline).toBe(900_010);
  });

  test('Escape-interrupted busy state releases at the stuck bound and warns once', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'tick' }, 899_999);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([]);

    result = step(result.state, { type: 'tick' }, 900_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'stuck bound' },
    ]);
    result = step(result.state, { type: 'tick' }, 901_000);
    expect(result.effects).toEqual([]);
  });

  test('a pending question holds to its cap, then releases and warns once', () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'question' }]);

    result = step(result.state, { type: 'activity' }, 1_000_000);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'tick' }, 1_799_999);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'tick' }, 1_800_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'question cap' },
      { type: 'release', reason: 'question cap' },
    ]);
    result = step(result.state, { type: 'tick' }, 1_900_000);
    expect(result.effects).toEqual([]);
  });

  test('a question and an open turn both have to end before idle grace begins', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'questions', count: 1 }, 10);
    result = step(result.state, { type: 'turn-close' }, 20);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'status', status: 'idle' }, 21);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(1_800_010);

    result = step(result.state, { type: 'questions', count: 0 }, 1_000);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(121_000);
    result = step(result.state, { type: 'tick' }, 121_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([{ type: 'release', reason: 'grace' }]);
  });

  test('idle grace delays release and a new turn cancels the old deadline', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'turn-close' }, 10);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(120_010);

    result = step(result.state, { type: 'tick' }, 120_009);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'turn-open' }, 120_009);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(1_020_009);

    result = step(result.state, { type: 'turn-close' }, 120_100);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(240_100);
    result = step(result.state, { type: 'tick' }, 240_100);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([{ type: 'release', reason: 'grace' }]);
  });

  test('backward ticks do not expire early and a large forward tick releases stale work', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 1_000);
    result = step(result.state, { type: 'tick' }, -50_000);
    expect(result.state.lastObservedAt).toBe(1_000);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'tick' }, 900_999);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'tick' }, 9_000_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'stuck bound' },
    ]);
  });

  test('session end releases immediately without idle grace', () => {
    let result = step(initialAwakePolicyState(), { type: 'status', status: 'executing' }, 0);
    expect(result.state.held).toBe(true);
    result = step(result.state, { type: 'session-end' }, 1);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([{ type: 'release', reason: 'session end' }]);
  });

  test('level1 false never holds', () => {
    const result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0, { level1: false });
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([]);
    expect(result.nextDeadline).toBeNull();
  });

  test('a SessionEnd hook (turn close plus idle, as on /clear) releases after grace and the next turn holds again', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'turn open' }]);
    // The hook bridge maps SessionEnd to turn-close and HookEventBridge sets idle.
    result = step(result.state, { type: 'turn-close' }, 1_000);
    result = step(result.state, { type: 'status', status: 'idle' }, 1_000);
    expect(result.state.held).toBe(true);
    expect(result.state.ended).toBe(false);
    result = step(result.state, { type: 'tick' }, 121_000);
    expect(result.effects).toEqual([{ type: 'release', reason: 'grace' }]);

    result = step(result.state, { type: 'turn-open' }, 130_000);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'turn open' }]);
    result = step(result.state, { type: 'status', status: 'executing' }, 131_000);
    expect(result.state.held).toBe(true);
  });

  test('the terminal session-end (dispose only) never holds again', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'session-end' }, 10);
    expect(result.effects).toEqual([{ type: 'release', reason: 'session end' }]);
    result = step(result.state, { type: 'turn-open' }, 20);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([]);
  });

  test('the stuck bound drops the stale turn and status, so later activity does not re-arm the hold', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'status', status: 'executing' }, 0);
    result = step(result.state, { type: 'tick' }, 900_000);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'stuck bound' },
    ]);
    expect(result.state.turnOpen).toBe(false);
    expect(result.state.status).toBe('idle');

    result = step(result.state, { type: 'activity' }, 901_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([]);
    result = step(result.state, { type: 'activity' }, 2_000_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([]);

    result = step(result.state, { type: 'status', status: 'thinking' }, 2_000_001);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'thinking' }]);
    result = step(result.state, { type: 'tick' }, 2_900_001);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'stuck bound' },
    ]);
    result = step(result.state, { type: 'turn-open' }, 2_900_002);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'turn open' }]);
  });

  test('the question cap bounds a waiting status and an open turn under activity, with no grace after it', () => {
    let result = step(initialAwakePolicyState(), { type: 'turn-open' }, 0);
    result = step(result.state, { type: 'questions', count: 1 }, 10);
    result = step(result.state, { type: 'status', status: 'waiting' }, 20);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(1_800_010);
    for (let at = 300_000; at <= 1_800_000; at += 300_000) {
      result = step(result.state, { type: 'activity' }, at);
      expect(result.state.held).toBe(true);
      expect(result.effects).toEqual([]);
    }

    result = step(result.state, { type: 'tick' }, 1_800_010);
    expect(result.state.held).toBe(false);
    expect(result.state.idleSince).toBeNull();
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'question cap' },
      { type: 'release', reason: 'question cap' },
    ]);

    // The question lingers: more activity and a repeated waiting status do not hold again.
    result = step(result.state, { type: 'activity' }, 1_900_000);
    expect(result.effects).toEqual([]);
    result = step(result.state, { type: 'status', status: 'waiting' }, 1_900_001);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([]);

    // Answered later: the waiting status and the open turn are no longer covered and hold.
    result = step(result.state, { type: 'questions', count: 0 }, 2_000_000);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'waiting' }]);
    expect(result.state.turnOpen).toBe(true);
  });

  test('a working status still holds after the question cap, which only warns', () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    result = step(result.state, { type: 'status', status: 'executing' }, 10);
    result = step(result.state, { type: 'activity' }, 1_500_000);
    result = step(result.state, { type: 'tick' }, 1_800_000);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'warning', reason: 'question cap' }]);
  });

  test('work that outlives the question cap and ends with the question still pending gets the normal idle grace', () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    result = step(result.state, { type: 'status', status: 'executing' }, 10);
    result = step(result.state, { type: 'activity' }, 1_500_000);
    result = step(result.state, { type: 'tick' }, 1_800_000);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'warning', reason: 'question cap' }]);

    // The work ends 50 seconds after the cap moment; the question still lingers.
    result = step(result.state, { type: 'status', status: 'idle' }, 1_850_000);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([]);
    expect(result.state.idleSince).toBe(1_850_000);
    expect(result.nextDeadline).toBe(1_970_000);

    result = step(result.state, { type: 'tick' }, 1_969_999);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([]);
    result = step(result.state, { type: 'tick' }, 1_970_000);
    expect(result.state.held).toBe(false);
    expect(result.effects).toEqual([{ type: 'release', reason: 'grace' }]);
  });

  test("a stale busy status under a pending question is the question's to bound, so a late answer resumes the work hold", () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'question' }]);
    result = step(result.state, { type: 'status', status: 'thinking' }, 10);
    expect(result.effects).toEqual([]);

    // 15 minutes without activity: the stuck bound does not fire or drop the status.
    result = step(result.state, { type: 'tick' }, 900_010);
    expect(result.state.held).toBe(true);
    expect(result.state.status).toBe('thinking');
    expect(result.effects).toEqual([]);

    // The question is answered at 20 minutes: the thinking status holds on its own, with no grace.
    result = step(result.state, { type: 'questions', count: 0 }, 1_200_000);
    expect(result.state.held).toBe(true);
    expect(result.state.status).toBe('thinking');
    expect(result.state.idleSince).toBeNull();
    expect(result.effects).toEqual([]);
    expect(result.nextDeadline).toBe(2_100_000);

    // The stuck bound still ends it 15 minutes after the answer.
    result = step(result.state, { type: 'tick' }, 2_100_000);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'stuck bound' },
    ]);
  });

  test('an unanswered question with a stale busy status ends at the cap with both warnings and no grace', () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    result = step(result.state, { type: 'status', status: 'thinking' }, 10);
    result = step(result.state, { type: 'tick' }, 1_800_000);
    expect(result.state.held).toBe(false);
    expect(result.state.status).toBe('idle');
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'question cap' },
      { type: 'warning', reason: 'stuck bound' },
      { type: 'release', reason: 'question cap' },
    ]);
  });

  test('a question replaced at the same count keeps its cap clock; zero to nonzero restarts it', () => {
    let result = step(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    expect(result.nextDeadline).toBe(1_800_000);
    result = step(result.state, { type: 'questions', count: 1 }, 600_000);
    expect(result.state.questionStartedAt).toBe(0);
    expect(result.nextDeadline).toBe(1_800_000);
    result = step(result.state, { type: 'questions', count: 2 }, 700_000);
    expect(result.state.questionStartedAt).toBe(0);

    result = step(result.state, { type: 'questions', count: 0 }, 800_000);
    result = step(result.state, { type: 'questions', count: 1 }, 800_000);
    expect(result.state.questionStartedAt).toBe(800_000);
    expect(result.nextDeadline).toBe(2_600_000);
  });

  test('busy status changes label their reason and holder renewal is a policy deadline', () => {
    const thinking = step(initialAwakePolicyState(), { type: 'status', status: 'thinking' }, 0);
    expect(thinking.effects).toEqual([{ type: 'hold', reason: 'thinking' }]);
    const waiting = step(initialAwakePolicyState(), { type: 'status', status: 'waiting' }, 0);
    expect(waiting.effects).toEqual([{ type: 'hold', reason: 'waiting' }]);

    let result = step(initialAwakePolicyState(), { type: 'status', status: 'executing' }, 0);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'executing' }]);
    result = step(result.state, { type: 'holder-started' }, 0);
    result = step(result.state, { type: 'status', status: 'executing' }, 600_000);
    expect(result.nextDeadline).toBe(960_000);
    result = step(result.state, { type: 'tick' }, 960_000);
    expect(result.state.held).toBe(true);
    expect(result.effects).toEqual([{ type: 'renew' }]);
  });
});

describe('level 1 battery floor', () => {
  const batteryConfig = { ...DEFAULT_CONFIG.awake, battery_check_seconds: 10 };
  const batteryStep = (current: AwakePolicyResult['state'], event: AwakePolicyEvent, now: number) =>
    stepAwakePolicy(batteryConfig, current, event, now);
  const battery = (percent: number, source: 'battery' | 'ac' = 'battery'): AwakePolicyEvent => ({
    type: 'battery',
    reading: { kind: 'battery', source, percent, remainingMinutes: null },
  });
  const unknown = { type: 'battery', reading: { kind: 'unknown', reason: 'timeout' } } as const;
  const start = () => batteryStep(initialAwakePolicyState(), { type: 'turn-open' }, 0);

  test('reads on demand, refuses below the floor once and starts at the floor', () => {
    const idle = batteryStep(initialAwakePolicyState(), { type: 'tick' }, 0);
    expect(idle.effects).toEqual([]);
    let result = start();
    expect(result.effects).toEqual([{ type: 'read-battery' }]);
    result = batteryStep(result.state, { type: 'activity' }, 5);
    expect(result.effects).toEqual([]);
    result = batteryStep(result.state, battery(19), 10);
    expect(result.effects).toEqual([{ type: 'battery-refused', reason: 'battery floor' }]);
    expect(result.state.held).toBe(false);
    expect(result.nextDeadline).toBe(10_010);
    result = batteryStep(result.state, { type: 'tick' }, 10_009);
    expect(result.effects).toEqual([]);
    result = batteryStep(result.state, { type: 'tick' }, 10_010);
    expect(result.effects).toEqual([{ type: 'read-battery' }]);
    result = batteryStep(result.state, battery(19), 10_020);
    expect(result.effects).toEqual([]);
    result = batteryStep(result.state, { type: 'tick' }, 20_020);
    result = batteryStep(result.state, battery(20), 20_021);
    expect(result.effects).toEqual([{ type: 'hold', reason: 'turn open' }]);
  });

  test('a reading below the floor releases a live hold immediately, including during idle grace', () => {
    let result = batteryStep(start().state, battery(20), 0);
    expect(result.state.held).toBe(true);
    result = batteryStep(result.state, { type: 'turn-close' }, 1);
    expect(result.state.held).toBe(true);
    result = batteryStep(result.state, { type: 'tick' }, 10_000);
    expect(result.effects).toEqual([{ type: 'read-battery' }]);
    result = batteryStep(result.state, battery(19), 10_001);
    expect(result.effects).toEqual([{ type: 'release', reason: 'battery floor' }]);
    expect(result.nextDeadline).toBeNull();
  });

  test('battery polling stops when the question cap and stuck bound expire while blocked', () => {
    let result = batteryStep(initialAwakePolicyState(), { type: 'questions', count: 1 }, 0);
    result = batteryStep(result.state, { type: 'status', status: 'thinking' }, 0);
    result = batteryStep(result.state, battery(19), 0);
    expect(result.effects).toEqual([{ type: 'battery-refused', reason: 'battery floor' }]);
    expect(result.nextDeadline).toBe(10_000);

    const cap = batteryConfig.question_hold_minutes * 60_000;
    result = batteryStep(result.state, { type: 'tick' }, cap - 1);
    expect(result.effects).toEqual([{ type: 'read-battery' }]);
    result = batteryStep(result.state, battery(19), cap - 1);
    expect(result.nextDeadline).toBe(cap);

    result = batteryStep(result.state, { type: 'tick' }, cap);
    expect(result.effects).toEqual([
      { type: 'warning', reason: 'question cap' },
      { type: 'warning', reason: 'stuck bound' },
    ]);
    expect(result.nextDeadline).toBeNull();
    result = batteryStep(result.state, { type: 'tick' }, cap + 10_000);
    expect(result.effects).toEqual([]);
    expect(result.nextDeadline).toBeNull();
  });

  test('AC power ignores the floor and a confirmed batteryless Mac stops polling', () => {
    let result = batteryStep(start().state, battery(5, 'ac'), 1);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(10_001);
    result = batteryStep(start().state, { type: 'battery', reading: { kind: 'none' } }, 1);
    expect(result.state.held).toBe(true);
    expect(result.nextDeadline).toBe(900_000);
    expect(batteryStep(result.state, { type: 'tick' }, 60_001).effects).toEqual([]);
  });

  test('unknown blocks a new hold and three consecutive unknown reads release a hold', () => {
    const refused = batteryStep(start().state, unknown, 1);
    expect(refused.state.held).toBe(false);
    expect(refused.effects).toEqual([{ type: 'battery-refused', reason: 'battery unknown' }]);

    let result = batteryStep(start().state, battery(50), 0);
    for (const [index, reading] of [
      unknown,
      unknown,
      battery(50),
      unknown,
      unknown,
      unknown,
    ].entries()) {
      const at = (index + 1) * 10_000;
      result = batteryStep(result.state, { type: 'tick' }, at);
      result = batteryStep(result.state, reading, at);
      expect(result.state.held).toBe(index < 5);
    }
    expect(result.effects).toEqual([{ type: 'release', reason: 'battery unknown' }]);
  });

  test('a cached battery level must be fresh before a new hold starts', () => {
    let result = batteryStep(start().state, battery(50), 0);
    result = batteryStep(result.state, { type: 'tick' }, 900_000);
    expect(result.state.held).toBe(false);
    result = batteryStep(result.state, { type: 'turn-open' }, 901_000);
    expect(result.effects).toEqual([{ type: 'read-battery' }]);
    expect(result.state.held).toBe(false);
  });
});
