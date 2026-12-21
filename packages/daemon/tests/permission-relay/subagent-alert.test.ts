/**
 * SubagentAlerter (#807): matching, rate limiting and the call lifecycle
 * (#1155) for the after-the-fact destructive-command notification.
 *
 * No mocks: the alerter is pure apart from an injectable clock, and delivery is
 * deliberately NOT its job (the caller pushes), so these are real unit tests
 * over real behavior with no transport to fake.
 */

import { describe, expect, test } from 'bun:test';

import {
  SubagentAlerter,
  alertBody,
  alertTitle,
  matchAlertPattern,
} from '../../src/permission-relay/subagent-alert.ts';

/** Patterns matching the shipped default plus two broad opt-ins. */
const PATTERNS = ['rm -rf', 'push --force', 'sudo ', 'curl'];

function bash(command: string): Record<string, unknown> {
  return { command };
}

describe('SubagentAlerter matching', () => {
  test('matches a destructive command anywhere in the string, not just as a prefix', () => {
    const a = new SubagentAlerter(PATTERNS);
    // The compound-command case substring matching exists for: a prefix
    // matcher would miss this entirely.
    const alert = a.check('Bash', bash('cd /tmp && rm -rf build'), 'agent-1', 'general-purpose');
    expect(alert).not.toBeNull();
    expect(alert?.pattern).toBe('rm -rf');
  });

  test('returns null when nothing matches', () => {
    const a = new SubagentAlerter(PATTERNS);
    expect(a.check('Bash', bash('git status'), 'agent-1', 'reviewer')).toBeNull();
  });

  test('an empty pattern list never alerts', () => {
    const a = new SubagentAlerter([]);
    expect(a.check('Bash', bash('rm -rf /'), 'agent-1', undefined)).toBeNull();
  });

  test('carries the agent identity through for the notification', () => {
    const a = new SubagentAlerter(PATTERNS);
    const alert = a.check('Bash', bash('sudo rm x'), 'agent-abc', 'pr-review');
    expect(alert?.agentId).toBe('agent-abc');
    expect(alert?.agentType).toBe('pr-review');
  });

  test('truncates a long command for display but keeps the full one distinct', () => {
    const a = new SubagentAlerter(PATTERNS);
    const long = `rm -rf ${'a'.repeat(400)}`;
    const alert = a.check('Bash', bash(long), 'agent-1', undefined);
    expect(alert?.detail.length).toBeLessThan(long.length);
    expect(alert?.detail.endsWith('...')).toBe(true);

    // Two commands sharing a 160-char prefix are DIFFERENT events: keying the
    // rate limit on the truncated detail would collapse them and silently drop
    // the second.
    const other = `rm -rf ${'a'.repeat(400)}b`;
    expect(a.check('Bash', bash(other), 'agent-1', undefined)).not.toBeNull();
  });

  test('a non-Bash tool matches on the bare tool name', () => {
    const a = new SubagentAlerter(['Write']);
    expect(a.check('Write', { file_path: '/tmp/x' }, 'agent-1', undefined)?.pattern).toBe('Write');
    expect(a.check('Read', { file_path: '/tmp/x' }, 'agent-1', undefined)).toBeNull();
  });
});

// The matcher moved here from the deleted auto-approve pattern matcher
// (#1125), where the deny list shared it. Same rule, pinned directly.
describe('matchAlertPattern', () => {
  test('Bash: substring over the command, first matching pattern wins', () => {
    expect(matchAlertPattern('Bash', bash('cd x && sudo rm -rf y'), PATTERNS)).toBe('rm -rf');
  });

  test('Bash: a tool-name-shaped pattern is tested against the command, never the tool name', () => {
    expect(matchAlertPattern('Bash', bash('ls'), ['Bash'])).toBeNull();
    expect(matchAlertPattern('Bash', bash('echo Bash'), ['Bash'])).toBe('Bash');
  });

  test('Bash with no command never matches', () => {
    expect(matchAlertPattern('Bash', {}, PATTERNS)).toBeNull();
    expect(matchAlertPattern('Bash', { command: '' }, PATTERNS)).toBeNull();
  });

  test('a non-Bash tool carrying a command is scanned too (#1020)', () => {
    expect(matchAlertPattern('terminal', { command: 'git push --force' }, PATTERNS)).toBe(
      'push --force',
    );
  });

  test('a non-Bash tool also matches its bare name exactly', () => {
    expect(matchAlertPattern('WebFetch', { url: 'https://x' }, ['WebFetch'])).toBe('WebFetch');
    expect(matchAlertPattern('WebFetch', { url: 'https://x' }, ['webfetch'])).toBeNull();
  });

  test('an empty pattern is never a match, and no patterns means no match', () => {
    expect(matchAlertPattern('Bash', bash('anything'), [''])).toBeNull();
    expect(matchAlertPattern('Bash', bash('anything'), [])).toBeNull();
  });
});

describe('SubagentAlerter rate limiting', () => {
  test('collapses a repeat of the same command inside the window', () => {
    let now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });

    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
    // A retry loop over one command must not become a push storm.
    now += 1_000;
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).toBeNull();
    now += 60_000;
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).toBeNull();
  });

  test('alerts again once the window lapses', () => {
    let now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });

    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
    now += 5 * 60_000 + 1;
    // The same destructive command later is a NEW event worth knowing about.
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
  });

  test('different commands matching the same pattern each alert', () => {
    const now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });

    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
    expect(a.check('Bash', bash('rm -rf dist'), 'agent-1', undefined)).not.toBeNull();
  });

  test('throttling is per command, not per agent: a fleet running one command alerts once', () => {
    const now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });

    // Ten agents each running the identical benign-but-matched command is the
    // exact fleet shape that would otherwise produce ten identical banners.
    expect(
      a.check('Bash', bash('curl https://api.github.com'), 'agent-1', undefined),
    ).not.toBeNull();
    for (let i = 2; i <= 10; i++) {
      expect(
        a.check('Bash', bash('curl https://api.github.com'), `agent-${i}`, undefined),
      ).toBeNull();
    }
  });

  test('the tracked-key map stays bounded across many distinct commands', () => {
    let now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });
    for (let i = 0; i < 600; i++) {
      now += 1;
      expect(a.check('Bash', bash(`rm -rf dir-${i}`), 'agent-1', undefined)).not.toBeNull();
    }
    // Eviction is oldest-first, so the most recent entry must still be
    // throttled -- proving the map was trimmed rather than cleared wholesale.
    expect(a.check('Bash', bash('rm -rf dir-599'), 'agent-1', undefined)).toBeNull();
  });

  test('reset clears throttle state', () => {
    const now = 1_000_000;
    const a = new SubagentAlerter(PATTERNS, { nowMs: () => now });
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).toBeNull();
    a.reset();
    expect(a.check('Bash', bash('rm -rf build'), 'agent-1', undefined)).not.toBeNull();
  });
});

describe('alert copy', () => {
  test('body states the command already ran, so the banner is not read as a prompt', () => {
    const a = new SubagentAlerter(PATTERNS);
    const alert = a.check('Bash', bash('rm -rf build'), 'agent-1', 'pr-review');
    if (alert === null) throw new Error('expected an alert');
    expect(alertTitle(alert)).toContain('pr-review');
    const body = alertBody(alert);
    expect(body).toContain('was allowed to run');
    expect(body).toContain('rm -rf build');
  });

  test('title falls back when the hook carried no agent type', () => {
    const a = new SubagentAlerter(PATTERNS);
    const alert = a.check('Bash', bash('rm -rf build'), 'agent-1', undefined);
    if (alert === null) throw new Error('expected an alert');
    expect(alertTitle(alert)).toBe('Subagent ran a flagged command');
  });
});

/**
 * #1155: the call lifecycle the hook bridge drives. A matching call is
 * remembered at its start and alerts at its finish, unless it prompted or was
 * refused in between; the rate limit applies at delivery. The bridge-level
 * behavior (which hook calls which method) is in hook-bridge-setup.test.ts.
 */
describe('SubagentAlerter call lifecycle (#1155)', () => {
  const call = (command: string, toolUseId: string | undefined, agentId = 'agent-1') => ({
    toolUseId,
    toolName: 'Bash',
    toolInput: bash(command),
    agentId,
    agentType: 'general-purpose',
  });

  test('a matching call alerts when it finishes, with its agent type; a non-matching one never', () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', 'tu-1'));
    a.noteToolStarted(call('ls', 'tu-2'));
    expect(a.noteToolFinished(call('ls', 'tu-2'))).toBeNull();
    const alert = a.noteToolFinished(call('rm -rf build', 'tu-1'));
    expect(alert).toMatchObject({ pattern: 'rm -rf', agentType: 'general-purpose' });
    // Delivered once: a repeated finish for the same id finds nothing.
    expect(a.noteToolFinished(call('rm -rf build', 'tu-1'))).toBeNull();
  });

  test('a PermissionRequest (no id) forgets the call with the same agent, tool and input only', () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', 'tu-1'));
    a.noteToolStarted(call('rm -rf dist', 'tu-2'));
    a.noteToolStarted(call('rm -rf build', 'tu-3', 'agent-2'));
    a.notePrompted(call('rm -rf build', undefined));
    expect(a.noteToolFinished(call('rm -rf build', 'tu-1'))).toBeNull();
    expect(a.noteToolFinished(call('rm -rf dist', 'tu-2'))).not.toBeNull();
    expect(a.noteToolFinished(call('rm -rf build', 'tu-3', 'agent-2'))).not.toBeNull();
  });

  test('a PermissionDenied (with an id) forgets that call only', () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', 'tu-1'));
    a.noteToolStarted(call('rm -rf build', 'tu-2'));
    a.notePrompted(call('rm -rf build', 'tu-1'));
    expect(a.noteToolFinished(call('rm -rf build', 'tu-1'))).toBeNull();
    expect(a.noteToolFinished(call('rm -rf build', 'tu-2'))).not.toBeNull();
  });

  test('a call that prompted does not use up the rate-limit window', () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', 'tu-1'));
    a.notePrompted(call('rm -rf build', undefined));
    a.noteToolFinished(call('rm -rf build', 'tu-1'));
    // The same command later runs without a prompt: it still alerts.
    a.noteToolStarted(call('rm -rf build', 'tu-2'));
    expect(a.noteToolFinished(call('rm -rf build', 'tu-2'))).not.toBeNull();
    // And a third identical silent run inside the window is throttled.
    a.noteToolStarted(call('rm -rf build', 'tu-3'));
    expect(a.noteToolFinished(call('rm -rf build', 'tu-3'))).toBeNull();
  });

  test("an agent's stop forgets its unfinished calls, not another agent's", () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', 'tu-1'));
    a.noteToolStarted(call('rm -rf dist', 'tu-2', 'agent-2'));
    a.noteAgentStopped('agent-1');
    expect(a.noteToolFinished(call('rm -rf build', 'tu-1'))).toBeNull();
    expect(a.noteToolFinished(call('rm -rf dist', 'tu-2', 'agent-2'))).not.toBeNull();
  });

  test('a tool matched by its name alerts with its name; a command tool with its command', () => {
    // Only the command string is kept for a remembered call (#1155 review),
    // so both shapes of match must survive to the alert.
    const a = new SubagentAlerter(['Write', 'rm -rf']);
    a.noteToolStarted({
      toolUseId: 'tu-w',
      toolName: 'Write',
      toolInput: { file_path: 'x.txt', content: 'y'.repeat(10_000) },
      agentId: 'agent-1',
    });
    a.noteToolStarted({
      toolUseId: 'tu-c',
      toolName: 'mcp__shell__run',
      toolInput: { command: 'rm -rf build', cwd: '/tmp' },
      agentId: 'agent-1',
    });
    expect(
      a.noteToolFinished({
        toolUseId: 'tu-w',
        toolName: 'Write',
        toolInput: {},
        agentId: 'agent-1',
      }),
    ).toMatchObject({ pattern: 'Write', detail: 'Write' });
    expect(
      a.noteToolFinished({
        toolUseId: 'tu-c',
        toolName: 'mcp__shell__run',
        toolInput: {},
        agentId: 'agent-1',
      }),
    ).toMatchObject({ pattern: 'rm -rf', detail: 'rm -rf build' });
  });

  test('a call whose hooks carry no id pairs by agent, tool and input', () => {
    const a = new SubagentAlerter(PATTERNS);
    a.noteToolStarted(call('rm -rf build', undefined));
    expect(a.noteToolFinished(call('rm -rf build', undefined))).not.toBeNull();
  });

  test('at most 256 unfinished calls are remembered; the oldest go first', () => {
    const a = new SubagentAlerter(PATTERNS);
    for (let i = 0; i < 257; i++) a.noteToolStarted(call(`rm -rf build-${i}`, `tu-${i}`));
    expect(a.noteToolFinished(call('rm -rf build-0', 'tu-0'))).toBeNull();
    expect(a.noteToolFinished(call('rm -rf build-1', 'tu-1'))).not.toBeNull();
    expect(a.noteToolFinished(call('rm -rf build-256', 'tu-256'))).not.toBeNull();
  });
});
