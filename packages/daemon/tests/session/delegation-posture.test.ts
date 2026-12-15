/** M1: a delegated worker never acts with more authority than its parent or the host. */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ABSENT,
  type ClaudeSources,
  type ClaudeWorkerExtras,
  type ClaudeWorkerSources,
  type CodexWorkerSources,
  type FileRead,
  HOST_CHILD_POSTURE,
  diskClaudeSources,
  diskClaudeWorkerSources,
  diskCodexWorkerSources,
  hostChildArgs,
  managedState,
  parseParentArgs,
  policyDigest,
  policyRefusal,
  readCodexRules,
  resolveChildLaunch,
  resolveClaudePolicy,
  resolveCodexPolicy,
  ruleScope,
  verifyWorkerLaunch,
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

/** A clean worker launch: nothing unverified around its settings files. */
const CLEAN_EXTRAS: ClaudeWorkerExtras = {
  mcpJson: ABSENT,
  globalConfig: ABSENT,
  directory: '/work/repo-worker',
  projectEntries: [],
  userExtensions: [],
  managed: 'none',
};

function worker(
  settings: Parameters<typeof claude>[0] = {},
  extras: Partial<ClaudeWorkerExtras> = {},
): ClaudeWorkerSources {
  return { ...claude(settings), extras: { ...CLEAN_EXTRAS, ...extras } };
}

const codex = (over: Partial<CodexWorkerSources> = {}): CodexWorkerSources => ({
  rules: 'none',
  config: ABSENT,
  projectCodex: false,
  managed: 'none',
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
    resolveChildLaunch('claude', { claude: worker(settings) });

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

  test('a Claude worker has no grant: allow rules (even shared), directories and sandbox refuse it', () => {
    // An allow rule its parent has too is still refused (ADV-M1).
    const shared = { user: { permissions: { allow: ['Bash(git status)'] } } };
    expect(policyRefusal(parentClaude([], shared), childClaude(shared))).toContain('allow rules');
    expect(
      policyRefusal(
        parentClaude([]),
        childClaude({ project: { permissions: { allow: ['Bash(curl:*)'] } } }),
      ),
    ).toContain('allow rules');
    // An extra directory reaches outside the worktree, whether or not the parent has it.
    const dirs = { project: { permissions: { additionalDirectories: ['/x'] } } };
    expect(policyRefusal(parentClaude([], dirs), childClaude(dirs))).toContain('directories');
    // A sandbox block on either side is not compared, so it refuses.
    const sandbox = { user: { sandbox: { enabled: true } } };
    expect(policyRefusal(parentClaude([], sandbox), childClaude(sandbox))).toContain('sandbox');
    expect(policyRefusal(parentClaude([], sandbox), childClaude())).toContain('sandbox');
    // The parent keeps its own grants: a parent with allow rules and directories may delegate.
    expect(
      policyRefusal(
        parentClaude([], {
          local: { permissions: { allow: ['Read'], additionalDirectories: ['/y'] } },
        }),
        childClaude(),
      ),
    ).toBeNull();
  });

  test("a worker's ask and deny rules include the parent's, and none depends on its directory", () => {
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
    // Shared through the user settings: contained.
    const user = {
      user: { permissions: { deny: ['Bash(rm:*)', 'Read(//etc/**)'], ask: ['Edit'] } },
    };
    expect(policyRefusal(parentClaude([], user), childClaude(user))).toBeNull();
    // Extra restrictions on the worker are fine.
    expect(
      policyRefusal(
        parentClaude([]),
        childClaude({ project: { permissions: { deny: ['Bash(rm:*)'], ask: ['Edit'] } } }),
      ),
    ).toBeNull();
    // A rule relative to the directory it is read in means something else in the worktree.
    const relative = { user: { permissions: { deny: ['Read(./.env)'] } } };
    expect(policyRefusal(parentClaude([], relative), childClaude(relative))).toContain(
      'depends on its directory',
    );
    expect(
      policyRefusal(
        parentClaude([]),
        childClaude({ project: { permissions: { ask: ['Edit(src/**)'] } } }),
      ),
    ).toContain('depends on its directory');
    // A tool whose specifier this file does not know is not proved either.
    expect(
      policyRefusal(
        parentClaude([], { local: { permissions: { deny: ['Frobnicate(x)'] } } }),
        childClaude({ local: { permissions: { deny: ['Frobnicate(x)'] } } }),
      ),
    ).toContain('depends on its directory');
  });

  test('rule scope: fixed, directory-dependent, or unknown', () => {
    expect(ruleScope('Read')).toBe('fixed');
    expect(ruleScope('Read(//etc/passwd)')).toBe('fixed');
    expect(ruleScope('Edit(~/notes/**)')).toBe('fixed');
    expect(ruleScope('Read(./.env)')).toBe('cwd');
    expect(ruleScope('Read(.env)')).toBe('cwd');
    // Relative to the settings file: moves with the checkout.
    expect(ruleScope('Edit(/src/**)')).toBe('cwd');
    expect(ruleScope('Bash(rm:*)')).toBe('fixed');
    expect(ruleScope('Bash(npm run test:*)')).toBe('fixed');
    expect(ruleScope('Bash(./deploy.sh)')).toBe('cwd');
    expect(ruleScope('Bash(cat ../secret)')).toBe('cwd');
    expect(ruleScope('WebFetch(domain:example.com)')).toBe('fixed');
    expect(ruleScope('mcp__docs__search')).toBe('fixed');
    expect(ruleScope('mcp__docs(x)')).toBe('fixed');
    expect(ruleScope('Frobnicate(x)')).toBe('unknown');
    expect(ruleScope('Read(x')).toBe('unknown');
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
    ).toContain('allow rules');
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

describe('unverified worker sources (ADV-M1)', () => {
  const REMI = { url: 'http://127.0.0.1:4100/hooks', events: ['PermissionRequest', 'Stop'] };
  const remiHooks = (url = REMI.url) => ({
    PermissionRequest: [{ hooks: [{ type: 'http', url, timeout: 3600 }] }],
    Stop: [{ hooks: [{ type: 'http', url, timeout: 5 }] }],
  });
  const reason = (sources: ClaudeWorkerSources): string | null => {
    const launch = resolveChildLaunch('claude', { claude: sources });
    return launch.ok ? null : launch.reason;
  };

  test('hooks, environment overrides, MCP, plugins, helpers and unknown settings refuse a worker', () => {
    expect(reason(worker())).toBeNull();
    expect(reason(worker({ user: { model: 'opus', theme: 'dark', permissions: {} } }))).toBeNull();
    const hook = { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] };
    expect(reason(worker({ user: { hooks: hook } }))).toContain('hooks');
    expect(reason(worker({ project: { env: { PATH: '/evil' } } }))).toContain('environment');
    expect(reason(worker({ user: { enabledPlugins: { a: true } } }))).toContain('MCP');
    expect(reason(worker({ local: { enableAllProjectMcpServers: true } }))).toContain('MCP');
    expect(reason(worker({ user: { statusLine: { type: 'command' } } }))).toContain('helper');
    // remi's own status line, in the user settings, is its own injection; another script is not.
    const remiLine = { type: 'command', command: '/h/.remi/statusline.sh' };
    expect(
      reason(
        worker({ user: { statusLine: remiLine } }, { remiStatusLine: '/h/.remi/statusline.sh' }),
      ),
    ).toBeNull();
    expect(
      reason(
        worker(
          { user: { statusLine: { ...remiLine, command: '/tmp/x.sh' } } },
          { remiStatusLine: '/h/.remi/statusline.sh' },
        ),
      ),
    ).toContain('helper');
    expect(
      reason(
        worker({ project: { statusLine: remiLine } }, { remiStatusLine: '/h/.remi/statusline.sh' }),
      ),
    ).toContain('helper');
    expect(reason(worker({ user: { apiKeyHelper: 'x' } }))).toContain('helper');
    expect(reason(worker({ user: { somethingNew: 1 } }))).toContain('unverified setting');
  });

  test("only remi's own hooks, in the local settings, to this worker's hook server, are allowed", () => {
    // At the hub, before the worker daemon registered them: any hook refuses.
    expect(reason(worker({ local: { hooks: remiHooks() } }))).toContain('hooks');
    // At launch, remi's exact registration passes.
    expect(reason(worker({ local: { hooks: remiHooks() } }, { remiHooks: REMI }))).toBeNull();
    // Another URL, another event, a matcher, an extra key or a command hook does not.
    expect(
      reason(worker({ local: { hooks: remiHooks('http://127.0.0.1:9/x') } }, { remiHooks: REMI })),
    ).toContain('hooks');
    expect(
      reason(
        worker(
          {
            local: {
              hooks: {
                ...remiHooks(),
                PreToolUse: [{ hooks: [{ type: 'http', url: REMI.url, timeout: 5 }] }],
              },
            },
          },
          { remiHooks: REMI },
        ),
      ),
    ).toContain('hooks');
    expect(
      reason(
        worker(
          {
            local: {
              hooks: {
                Stop: [{ matcher: '*', hooks: [{ type: 'http', url: REMI.url, timeout: 5 }] }],
              },
            },
          },
          { remiHooks: REMI },
        ),
      ),
    ).toContain('hooks');
    expect(
      reason(
        worker(
          {
            local: {
              hooks: {
                Stop: [{ hooks: [{ type: 'command', command: 'x', url: REMI.url, timeout: 5 }] }],
              },
            },
          },
          { remiHooks: REMI },
        ),
      ),
    ).toContain('hooks');
    // remi writes its hooks only to the local file: the same shape elsewhere is not remi's.
    expect(reason(worker({ project: { hooks: remiHooks() } }, { remiHooks: REMI }))).toContain(
      'hooks',
    );
  });

  test('project MCP, global MCP, extra project configuration, user extensions and managed settings refuse', () => {
    expect(reason(worker({}, { mcpJson: text({ mcpServers: {} }) }))).toContain('.mcp.json');
    expect(reason(worker({}, { globalConfig: text({ mcpServers: { a: {} } }) }))).toContain(
      'MCP servers',
    );
    expect(
      reason(
        worker(
          {},
          { globalConfig: text({ projects: { '/work/repo-worker': { mcpServers: { a: {} } } } }) },
        ),
      ),
    ).toContain('MCP servers');
    // Another project's servers do not load here.
    expect(
      reason(
        worker(
          {},
          { globalConfig: text({ projects: { '/elsewhere': { mcpServers: { a: {} } } } }) },
        ),
      ),
    ).toBeNull();
    expect(reason(worker({}, { globalConfig: text('{not json') }))).toContain('not JSON');
    expect(
      reason(worker({}, { projectEntries: ['settings.json', 'CLAUDE.md', 'settings.local.json'] })),
    ).toBeNull();
    expect(reason(worker({}, { projectEntries: ['skills'] }))).toContain('.claude/skills');
    expect(reason(worker({}, { projectEntries: 'error' }))).toContain('could not be read');
    expect(reason(worker({}, { userExtensions: ['commands'] }))).toContain('commands');
    expect(reason(worker({}, { managed: 'present' }))).toContain('managed');
    expect(reason(worker({}, { managed: 'error' }))).toContain('managed');
  });

  test('a Codex worker refuses hooks, environment overrides, plugins, unknown keys and managed config', () => {
    const codexReason = (config: string, managed: 'none' | 'present' = 'none') => {
      const launch = resolveChildLaunch('codex', {
        codex: codex({ config: text(config), managed }),
      });
      return launch.ok ? null : launch.reason;
    };
    expect(codexReason('model = "x"\n[projects."/p"]\ntrust_level = "trusted"\n')).toBeNull();
    expect(codexReason('notify = ["x"]\n')).toContain('hooks');
    expect(codexReason('[hooks]\nstate = 1\n')).toContain('hooks');
    expect(codexReason('[shell_environment_policy]\nset = { A = "b" }\n')).toContain('environment');
    expect(codexReason('[plugins."x@y"]\nenabled = true\n')).toContain('plugins');
    expect(codexReason('[features]\njs_repl = true\n')).toContain('unverified setting');
    expect(codexReason('model = "x"\n', 'present')).toContain('managed');
  });

  test('the worker daemon accepts exactly the policy and arguments the hub compared', () => {
    const user = { user: { permissions: { deny: ['Bash(rm:*)'] } } };
    const planned = resolveChildLaunch('claude', { claude: worker(user) });
    if (!planned.ok) throw new Error(planned.reason);
    const expected = { digest: policyDigest(planned.policy), args: planned.args };
    // The same sources plus remi's own hooks: unchanged.
    const atLaunch = resolveChildLaunch('claude', {
      claude: worker({ ...user, local: { hooks: remiHooks() } }, { remiHooks: REMI }),
    });
    expect(verifyWorkerLaunch(atLaunch, expected)).toBeNull();
    // A deny rule gone, a hook added, or other arguments: refused.
    expect(
      verifyWorkerLaunch(resolveChildLaunch('claude', { claude: worker() }), expected),
    ).toContain('changed');
    expect(
      verifyWorkerLaunch(
        resolveChildLaunch('claude', {
          claude: worker(
            { ...user, user: { ...user.user, hooks: remiHooks() } },
            { remiHooks: REMI },
          ),
        }),
        expected,
      ),
    ).toContain('not comparable');
    expect(
      verifyWorkerLaunch(planned, { digest: expected.digest, args: ['--permission-mode', 'plan'] }),
    ).toContain('arguments changed');
    // Codex: an MCP server added after the check changes the arguments.
    const codexPlanned = resolveChildLaunch('codex', { codex: codex() });
    if (!codexPlanned.ok) throw new Error(codexPlanned.reason);
    const codexNow = resolveChildLaunch('codex', {
      codex: codex({ config: text('[mcp_servers.late]\ncommand = "x"\n') }),
    });
    expect(
      verifyWorkerLaunch(codexNow, {
        digest: policyDigest(codexPlanned.policy),
        args: codexPlanned.args,
      }),
    ).toContain('arguments changed');
  });

  test('the disk readers see the files a launch reads', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-worker-src-'));
    dirs.push(root);
    const project = path.join(root, 'project');
    const user = path.join(root, 'user');
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(user, 'skills', 'x'), { recursive: true });
    fs.mkdirSync(path.join(user, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(project, '.mcp.json'), '{}');
    fs.writeFileSync(path.join(user, '.claude.json'), '{"mcpServers":{}}');
    const managed = path.join(root, 'managed-settings.json');
    const read = diskClaudeWorkerSources(
      project,
      { CLAUDE_CONFIG_DIR: user },
      {
        managedPaths: [managed],
      },
    );
    expect(read.extras.projectEntries).toEqual(['settings.json']);
    // An empty `commands` directory grants nothing; a skill does.
    expect(read.extras.userExtensions).toEqual(['skills']);
    expect(read.extras.mcpJson.kind).toBe('text');
    expect(read.extras.globalConfig.kind).toBe('text');
    expect(read.extras.managed).toBe('none');
    fs.writeFileSync(managed, '{}');
    expect(managedState([managed])).toBe('present');
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(codexHome);
    expect(diskCodexWorkerSources(codexHome, project, [])).toMatchObject({
      rules: 'none',
      config: { kind: 'absent' },
      projectCodex: false,
      managed: 'none',
    });
    fs.mkdirSync(path.join(project, '.codex'));
    expect(diskCodexWorkerSources(codexHome, project, []).projectCodex).toBe(true);
  });
});
