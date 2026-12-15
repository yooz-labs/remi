/** M1: a delegated worker never acts with more authority than its parent or the host. */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HOST_CHILD_POSTURE,
  containmentRefusal,
  hostChildArgs,
  parseParentArgs,
  resolveClaudePosture,
  resolveCodexPosture,
} from '../../src/session/delegation-posture.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function sources(settings: { user?: unknown; project?: unknown; local?: unknown } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-posture-'));
  dirs.push(root);
  const userDir = path.join(root, 'user');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(userDir);
  fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
  const write = (file: string, value: unknown) =>
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  if (settings.user !== undefined) write(path.join(userDir, 'settings.json'), settings.user);
  if (settings.project !== undefined)
    write(path.join(projectDir, '.claude', 'settings.json'), settings.project);
  if (settings.local !== undefined)
    write(path.join(projectDir, '.claude', 'settings.local.json'), settings.local);
  return { userDir, projectDir };
}

describe('Claude parent posture', () => {
  test('explicit flags and the settings default mode, most specific first', () => {
    expect(resolveClaudePosture([], sources())).toEqual({
      ok: true,
      posture: { command: 'approval', write: 'approval' },
    });
    expect(resolveClaudePosture(['--permission-mode', 'acceptEdits'], sources())).toEqual({
      ok: true,
      posture: { command: 'approval', write: 'unattended' },
    });
    expect(resolveClaudePosture(['--dangerously-skip-permissions'], sources())).toEqual({
      ok: true,
      posture: { command: 'unattended', write: 'unattended' },
    });
    const planByUser = sources({ user: { permissions: { defaultMode: 'plan' } } });
    expect(resolveClaudePosture([], planByUser)).toEqual({
      ok: true,
      posture: { command: 'denied', write: 'denied' },
    });
    const projectWins = sources({
      user: { permissions: { defaultMode: 'plan' } },
      project: { permissions: { defaultMode: 'acceptEdits' } },
    });
    expect(resolveClaudePosture([], projectWins)).toMatchObject({
      ok: true,
      posture: { write: 'unattended' },
    });
    expect(resolveClaudePosture(['--permission-mode=plan'], projectWins)).toMatchObject({
      ok: true,
      posture: { write: 'denied' },
    });
  });

  test('unknown modes, other flags, unreadable settings and local deny rules are not comparable', () => {
    for (const result of [
      resolveClaudePosture(['--permission-mode', 'auto'], sources()),
      resolveClaudePosture(['--allowedTools', 'Bash'], sources()),
      resolveClaudePosture(['a prompt'], sources()),
      resolveClaudePosture([], sources({ project: '{not json' })),
      resolveClaudePosture([], sources({ local: { permissions: { deny: ['Bash(rm:*)'] } } })),
      resolveClaudePosture([], sources({ user: { permissions: { defaultMode: 7 } } })),
    ]) {
      expect(result.ok).toBe(false);
    }
  });
});

describe('Codex parent posture', () => {
  test('approval and sandbox must both be explicit', () => {
    expect(resolveCodexPosture(['-a', 'on-request', '-s', 'read-only'])).toEqual({
      ok: true,
      posture: { command: 'approval', write: 'approval' },
    });
    expect(resolveCodexPosture(['-a', 'never', '-s', 'read-only'])).toEqual({
      ok: true,
      posture: { command: 'denied', write: 'denied' },
    });
    expect(resolveCodexPosture(['--yolo'])).toMatchObject({ ok: true });
    expect(resolveCodexPosture(['-s', 'read-only']).ok).toBe(false);
    expect(resolveCodexPosture([]).ok).toBe(false);
    expect(resolveCodexPosture(['-a', 'untrusted', '-s', 'read-only']).ok).toBe(false);
    expect(resolveCodexPosture(['-c', 'x=1']).ok).toBe(false);
  });
});

describe('containment', () => {
  test('the host child posture is within the baseline and needs a parent at least as broad', () => {
    expect(hostChildArgs('claude')).toEqual(['--permission-mode', 'default']);
    expect(hostChildArgs('codex')).toEqual([
      '--ask-for-approval',
      'on-request',
      '--sandbox',
      'read-only',
    ]);
    const approve = { ok: true as const, posture: HOST_CHILD_POSTURE };
    expect(containmentRefusal(approve, HOST_CHILD_POSTURE)).toBeNull();
    const plan = resolveClaudePosture(['--permission-mode', 'plan'], sources());
    expect(containmentRefusal(plan, HOST_CHILD_POSTURE)).toContain('exceed its parent');
    const readOnlyNever = resolveCodexPosture(['-a', 'never', '-s', 'read-only']);
    expect(containmentRefusal(readOnlyNever, HOST_CHILD_POSTURE)).toContain('exceed its parent');
    expect(containmentRefusal({ ok: false, reason: 'unknown' }, HOST_CHILD_POSTURE)).toContain(
      'not comparable',
    );
    expect(containmentRefusal(approve, { command: 'unattended', write: 'approval' })).toContain(
      "host's baseline",
    );
  });

  test('the parent argument parser is an allowlist', () => {
    expect(parseParentArgs('claude', ['--model', 'opus']).ok).toBe(true);
    expect(parseParentArgs('claude', ['--model']).ok).toBe(false);
    expect(parseParentArgs('claude', ['--model', 'a', '--model', 'b']).ok).toBe(false);
    expect(parseParentArgs('claude', ['--mcp-config', 'x.json']).ok).toBe(false);
    expect(parseParentArgs('codex', ['--add-dir', '/tmp']).ok).toBe(false);
  });
});
