/** M1: a delegated worker never acts with more authority than its parent or the host. */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ABSENT,
  type ClaudeSources,
  type CodexSources,
  type FileRead,
  HOST_CHILD_POSTURE,
  diskClaudeSources,
  hostChildArgs,
  parseParentArgs,
  policyRefusal,
  readCodexRules,
  resolveChildLaunch,
  resolveClaudePolicy,
  resolveCodexPolicy,
} from '../../src/session/delegation-posture.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const text = (value: unknown): FileRead => ({
  kind: 'text',
  text: typeof value === 'string' ? value : JSON.stringify(value),
});

function claude(
  settings: { user?: unknown; project?: unknown; local?: unknown } = {},
): ClaudeSources {
  return {
    user: settings.user === undefined ? ABSENT : text(settings.user),
    project: settings.project === undefined ? ABSENT : text(settings.project),
    local: settings.local === undefined ? ABSENT : text(settings.local),
  };
}

const codex = (over: Partial<CodexSources> = {}): CodexSources => ({
  rules: 'none',
  config: ABSENT,
  projectCodex: false,
  ...over,
});

const postureOf = (r: ReturnType<typeof resolveClaudePolicy>) => (r.ok ? r.policy.posture : null);

describe('Claude policy', () => {
  test('explicit flags and the settings default mode, most specific first', () => {
    expect(postureOf(resolveClaudePolicy([], claude()))).toEqual({
      command: 'approval',
      write: 'approval',
    });
    expect(postureOf(resolveClaudePolicy(['--permission-mode', 'acceptEdits'], claude()))).toEqual({
      command: 'approval',
      write: 'unattended',
    });
    expect(postureOf(resolveClaudePolicy(['--dangerously-skip-permissions'], claude()))).toEqual({
      command: 'unattended',
      write: 'unattended',
    });
    const planByUser = claude({ user: { permissions: { defaultMode: 'plan' } } });
    expect(postureOf(resolveClaudePolicy([], planByUser))).toEqual({
      command: 'denied',
      write: 'denied',
    });
    const projectWins = claude({
      user: { permissions: { defaultMode: 'plan' } },
      project: { permissions: { defaultMode: 'acceptEdits' } },
    });
    expect(postureOf(resolveClaudePolicy([], projectWins))?.write).toBe('unattended');
    expect(postureOf(resolveClaudePolicy(['--permission-mode=plan'], projectWins))?.write).toBe(
      'denied',
    );
  });

  test('rules, directories and sandbox are the union of every source', () => {
    const resolved = resolveClaudePolicy(
      [],
      claude({
        user: { permissions: { allow: ['Bash(git status)'], deny: ['Bash(rm:*)'] } },
        project: {
          permissions: { ask: ['Bash(git push:*)'], additionalDirectories: ['/elsewhere'] },
        },
        local: { sandbox: { enabled: true, network: { allowedDomains: ['example.com'] } } },
      }),
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.policy.harness !== 'claude') return;
    expect([...resolved.policy.allow]).toEqual(['Bash(git status)']);
    expect([...resolved.policy.deny]).toEqual(['Bash(rm:*)']);
    expect([...resolved.policy.ask]).toEqual(['Bash(git push:*)']);
    expect([...resolved.policy.directories]).toEqual(['/elsewhere']);
    expect(resolved.policy.sandbox).toContain('example.com');
  });

  test('unknown modes, other flags, unreadable settings and unknown permission keys are not comparable', () => {
    for (const result of [
      resolveClaudePolicy(['--permission-mode', 'auto'], claude()),
      resolveClaudePolicy(['--allowedTools', 'Bash'], claude()),
      resolveClaudePolicy(['a prompt'], claude()),
      resolveClaudePolicy([], claude({ project: '{not json' })),
      resolveClaudePolicy([], { ...claude(), user: { kind: 'error' } }),
      resolveClaudePolicy([], claude({ user: { permissions: { defaultMode: 7 } } })),
      resolveClaudePolicy([], claude({ local: { permissions: { allow: 'Bash' } } })),
      resolveClaudePolicy([], claude({ project: { permissions: { somethingNew: [] } } })),
    ]) {
      expect(result.ok).toBe(false);
    }
  });

  test('disk sources read the user directory from the environment and the project from disk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-posture-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'user'));
    fs.mkdirSync(path.join(root, 'project', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, 'user', 'settings.json'), '{"permissions":{"allow":["X"]}}');
    const sources = diskClaudeSources(path.join(root, 'project'), {
      CLAUDE_CONFIG_DIR: path.join(root, 'user'),
    });
    expect(sources.user.kind).toBe('text');
    expect(sources.project).toEqual(ABSENT);
  });
});

describe('Codex policy', () => {
  test('approval and sandbox must both be explicit', () => {
    expect(resolveCodexPolicy(['-a', 'on-request', '-s', 'read-only'], codex(), 'parent')).toEqual({
      ok: true,
      policy: { harness: 'codex', posture: { command: 'approval', write: 'approval' } },
    });
    expect(resolveCodexPolicy(['-a', 'never', '-s', 'read-only'], codex(), 'parent')).toMatchObject(
      { ok: true, policy: { posture: { command: 'denied', write: 'denied' } } },
    );
    expect(resolveCodexPolicy(['--yolo'], codex(), 'parent').ok).toBe(true);
    for (const args of [
      ['-s', 'read-only'],
      [],
      ['-a', 'untrusted', '-s', 'read-only'],
      ['-c', 'x=1'],
    ]) {
      expect(resolveCodexPolicy(args, codex(), 'parent').ok).toBe(false);
    }
  });

  test('a short and a long spelling of one flag are the same flag, given twice', () => {
    // Codex reads the last one, so `-a on-request ... --ask-for-approval never` would launch at
    // `never` while a first-wins reading compared `on-request` (round-1 review).
    for (const args of [
      ['-a', 'on-request', '--ask-for-approval', 'never', '-s', 'read-only'],
      ['-a', 'on-request', '-s', 'read-only', '--sandbox', 'workspace-write'],
      ['-a', 'on-request', '-s', 'read-only', '--sandbox=workspace-write'],
      ['--yolo', '--dangerously-bypass-approvals-and-sandbox'],
    ]) {
      expect(resolveCodexPolicy(args, codex(), 'parent')).toMatchObject({ ok: false });
    }
    expect(parseParentArgs('codex', ['-m', 'a', '--model', 'b'])).toMatchObject({ ok: false });
  });

  test('rules that can allow a command, a project .codex and unreadable rules are not comparable', () => {
    const args = hostChildArgs('codex');
    expect(resolveCodexPolicy(args, codex({ rules: 'allowing' }), 'child').ok).toBe(false);
    expect(resolveCodexPolicy(args, codex({ rules: 'error' }), 'child').ok).toBe(false);
    expect(resolveCodexPolicy(args, codex({ projectCodex: true }), 'child').ok).toBe(false);
    expect(resolveCodexPolicy(args, codex({ projectCodex: 'error' }), 'child').ok).toBe(false);
    // A child may carry restrictive rules; a parent's would not reach its workers.
    expect(resolveCodexPolicy(args, codex({ rules: 'restrictive' }), 'child').ok).toBe(true);
    expect(resolveCodexPolicy(args, codex({ rules: 'restrictive' }), 'parent').ok).toBe(false);
  });

  test('a home rules directory is read: any rule mentioning allow can allow', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-codex-home-'));
    dirs.push(home);
    expect(readCodexRules(home)).toBe('none');
    fs.mkdirSync(path.join(home, 'rules'));
    fs.writeFileSync(
      path.join(home, 'rules', 'a.rules'),
      'prefix_rule(pattern=["rm"], decision="forbidden")\n',
    );
    expect(readCodexRules(home)).toBe('restrictive');
    fs.writeFileSync(
      path.join(home, 'rules', 'b.rules'),
      'prefix_rule(pattern=["ls"], decision="allow")\n',
    );
    expect(readCodexRules(home)).toBe('allowing');
  });

  test("a Codex worker's MCP servers are switched off for its launch", () => {
    const launch = resolveChildLaunch('codex', {
      codex: codex({
        config: text(
          'model = "x"\n[mcp_servers.docs]\ncommand = "d"\n[mcp_servers.web-search]\ncommand = "w"\n',
        ),
      }),
    });
    expect(launch).toMatchObject({ ok: true });
    if (!launch.ok) return;
    expect(launch.args).toEqual([
      ...hostChildArgs('codex'),
      '-c',
      'mcp_servers.docs.enabled=false',
      '-c',
      'mcp_servers.web-search.enabled=false',
    ]);
    // A name that cannot be a bare key cannot be switched off, so the launch is refused.
    const quoted = resolveChildLaunch('codex', {
      codex: codex({ config: text('[mcp_servers."a.b"]\ncommand = "x"\n') }),
    });
    expect(quoted.ok).toBe(false);
    expect(resolveChildLaunch('codex', { codex: codex({ config: text('not = [toml') }) }).ok).toBe(
      false,
    );
  });
});

describe('containment', () => {
  const parentClaude = (args: string[], settings: Parameters<typeof claude>[0] = {}) =>
    resolveClaudePolicy(args, claude(settings));
  const childClaude = (settings: Parameters<typeof claude>[0] = {}) =>
    resolveChildLaunch('claude', { claude: claude(settings) });

  test('the host child posture is within the baseline and needs a parent at least as broad', () => {
    expect(hostChildArgs('claude')).toEqual(['--permission-mode', 'default']);
    expect(hostChildArgs('codex')).toEqual([
      '--ask-for-approval',
      'on-request',
      '--sandbox',
      'read-only',
    ]);
    expect(policyRefusal(parentClaude([]), childClaude())).toBeNull();
    expect(policyRefusal(parentClaude(['--permission-mode', 'plan']), childClaude())).toContain(
      'exceed its parent',
    );
    const readOnlyNever = resolveCodexPolicy(['-a', 'never', '-s', 'read-only'], codex(), 'parent');
    expect(policyRefusal(readOnlyNever, childClaude())).toContain('exceed its parent');
    expect(policyRefusal({ ok: false, reason: 'unknown' }, childClaude())).toContain(
      'not comparable',
    );
    expect(
      policyRefusal(parentClaude([]), childClaude(), { command: 'denied', write: 'approval' }),
    ).toContain("host's baseline");
  });

  test('a worker needs its allow rules and directories within the parent and its ask and deny rules to include them', () => {
    const shared = { user: { permissions: { allow: ['Bash(git status)'] } } };
    expect(policyRefusal(parentClaude([], shared), childClaude(shared))).toBeNull();
    // The worker's checkout carries an allow rule the parent's does not.
    expect(
      policyRefusal(
        parentClaude([], shared),
        childClaude({ ...shared, project: { permissions: { allow: ['Bash(curl:*)'] } } }),
      ),
    ).toContain('allow rules');
    // The parent's local deny and ask rules, which a fresh worktree would not carry.
    expect(
      policyRefusal(
        parentClaude([], { local: { permissions: { deny: ['Bash(rm:*)'] } } }),
        childClaude(),
      ),
    ).toContain('deny rules');
    expect(
      policyRefusal(
        parentClaude([], { local: { permissions: { ask: ['Bash(git push:*)'] } } }),
        childClaude(),
      ),
    ).toContain('ask rules');
    expect(
      policyRefusal(
        parentClaude([]),
        childClaude({ project: { permissions: { additionalDirectories: ['/x'] } } }),
      ),
    ).toContain('directories');
    expect(
      policyRefusal(parentClaude([]), childClaude({ project: { sandbox: { enabled: true } } })),
    ).toContain('sandbox');
    // Extra restrictions on the worker are fine.
    expect(
      policyRefusal(
        parentClaude([]),
        childClaude({ project: { permissions: { deny: ['Bash(rm:*)'], ask: ['Edit'] } } }),
      ),
    ).toBeNull();
  });

  test('across harnesses, the side that would need a rule mapping must have no rules', () => {
    const codexChild = resolveChildLaunch('codex', { codex: codex() });
    expect(policyRefusal(parentClaude([]), codexChild)).toBeNull();
    expect(
      policyRefusal(
        parentClaude([], { user: { permissions: { deny: ['Bash(rm:*)'] } } }),
        codexChild,
      ),
    ).toContain('Codex mapping');
    expect(
      policyRefusal(parentClaude([], { user: { sandbox: { enabled: true } } }), codexChild),
    ).toContain('Codex mapping');
    const codexParent = resolveCodexPolicy(
      ['-a', 'on-request', '-s', 'read-only'],
      codex(),
      'parent',
    );
    expect(policyRefusal(codexParent, childClaude())).toBeNull();
    expect(
      policyRefusal(codexParent, childClaude({ user: { permissions: { allow: ['Read'] } } })),
    ).toContain('Codex mapping');
    expect(policyRefusal(codexParent, codexChild)).toBeNull();
  });

  test('the parent argument parser is an allowlist', () => {
    expect(parseParentArgs('claude', ['--model', 'opus']).ok).toBe(true);
    expect(parseParentArgs('claude', ['--model']).ok).toBe(false);
    expect(parseParentArgs('claude', ['--model', 'a', '--model', 'b']).ok).toBe(false);
    expect(parseParentArgs('claude', ['--mcp-config', 'x.json']).ok).toBe(false);
    expect(parseParentArgs('codex', ['--add-dir', '/tmp']).ok).toBe(false);
  });

  test('HOST_CHILD_POSTURE is what the host child arguments resolve to', () => {
    expect(postureOf(resolveClaudePolicy(hostChildArgs('claude'), claude()))).toEqual(
      HOST_CHILD_POSTURE,
    );
    expect(resolveCodexPolicy(hostChildArgs('codex'), codex(), 'child')).toMatchObject({
      ok: true,
      policy: { posture: HOST_CHILD_POSTURE },
    });
  });
});
