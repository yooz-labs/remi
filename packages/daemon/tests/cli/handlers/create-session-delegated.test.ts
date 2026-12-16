/**
 * M1: a delegated launch through the create path. It runs only on the built-in default profile
 * (its policy was resolved without a profile's arguments or environment), refused before a port;
 * it never carries a workspace request (the hub makes a worker's pinned worktree itself); and a
 * spawn the hub's last authority check stopped (`DelegationStoppedError`, raised inside the real
 * spawn, `delegated-spawn-boundary.test.ts`) is reported with its reason.
 */

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DelegationStoppedError } from '../../../src/cli/daemon-manager.ts';
import { createCreateSessionHandlers } from '../../../src/cli/handlers/create-session-events.ts';
import { validateClaudeRemoteArgs } from '../../../src/harness/claude-args.ts';
import { HarnessRegistry } from '../../../src/harness/registry.ts';
import { type Profiles, parseProfiles } from '../../../src/profiles/profile-config.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { emptySidecar, noProfiles, noResumeOwner } from '../../helpers/no-profiles-policy.ts';

let root: string;
let repo: string;
let savedPath: string | undefined;

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
    { cwd, encoding: 'utf-8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-create-delegated-')));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n');
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const gitPath = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();
  savedPath = process.env['PATH'];
  process.env['PATH'] = `${bin}:${path.dirname(gitPath)}`;
  repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
});

afterEach(() => {
  process.env['PATH'] = savedPath ?? '';
  fs.rmSync(root, { recursive: true, force: true });
});

function handlers(profiles: () => Profiles, counters: { reserved: number; spawned: number }) {
  return createCreateSessionHandlers({
    profiles,
    sidecar: emptySidecar,
    resumeOwner: noResumeOwner,
    harnesses: new HarnessRegistry({
      claude: { command: 'claude', validateRemoteArgs: validateClaudeRemoteArgs },
    }),
    liveSessionsRegistry: new SessionRegistryFile(path.join(root, 'live-sessions')),
    spawningPorts: new Set(),
    basePort: 20000,
    portRange: 10,
    bindHost: '127.0.0.1',
    inheritedArgs: () => [],
    findAvailableTcpPort: async () => {
      counters.reserved++;
      return 20003;
    },
    spawnDaemon: async () => {
      counters.spawned++;
      return { sessionId: '55555555-5555-4555-8555-555555555555', port: 20003, pid: 1 };
    },
    send: () => true,
  });
}

const worktrees = () => {
  const dir = path.join(root, 'remi-worktrees');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

test('a delegated launch in a folder mapped to a configured profile is refused before a port', async () => {
  const profiles = parseProfiles({
    work: {
      label: 'Work',
      folders: [repo],
      remote_selectable: true,
      claude: { expects: 'subscription' },
    },
  });
  if ('error' in profiles) throw new Error(profiles.error);
  const counters = { reserved: 0, spawned: 0 };
  const h = handlers(() => profiles, counters);
  const delegated = { onSpawn: () => {} };
  const outcome = await h.startSession(repo, { harness: 'claude' }, undefined, delegated);
  expect(outcome).toMatchObject({ ok: false });
  expect((outcome as { error: string }).error).toContain('built-in default profile');
  expect(counters).toEqual({ reserved: 0, spawned: 0 });
  // The same request, not delegated, starts in the profile as before.
  expect(await h.startSession(repo, { harness: 'claude' })).toMatchObject({ ok: true });
  expect(counters.spawned).toBe(1);
});

test('a delegated launch never carries a workspace request; nothing is made or reserved', async () => {
  const counters = { reserved: 0, spawned: 0 };
  const h = handlers(noProfiles, counters);
  const workspace = { repository: repo, worktree: { branch: 'agent-a' } };
  const outcome = await h.startSession(undefined, { harness: 'claude', workspace }, undefined, {
    onSpawn: () => {},
  });
  expect(outcome).toMatchObject({ ok: false });
  expect(worktrees()).toEqual([]);
  expect(counters).toEqual({ reserved: 0, spawned: 0 });
  // The same request, not delegated, makes its worktree as before.
  expect(await h.startSession(undefined, { harness: 'claude', workspace })).toMatchObject({
    ok: true,
  });
  expect(worktrees()).toEqual(['project-agent-a']);
});

test("a spawn stopped by the hub's last authority check reports the reason", async () => {
  const h = createCreateSessionHandlers({
    profiles: noProfiles,
    sidecar: emptySidecar,
    resumeOwner: noResumeOwner,
    harnesses: new HarnessRegistry({
      claude: { command: 'claude', validateRemoteArgs: validateClaudeRemoteArgs },
    }),
    liveSessionsRegistry: new SessionRegistryFile(path.join(root, 'live-sessions')),
    spawningPorts: new Set(),
    basePort: 20000,
    portRange: 10,
    bindHost: '127.0.0.1',
    inheritedArgs: () => [],
    findAvailableTcpPort: async () => 20003,
    spawnDaemon: async (_port, _directory, _args, delegated) => {
      const reason = await delegated?.beforeSpawn?.();
      if (reason) throw new DelegationStoppedError(reason);
      return { sessionId: '55555555-5555-4555-8555-555555555555', port: 20003, pid: 1 };
    },
    send: () => true,
  });
  const outcome = await h.startSession(repo, { harness: 'claude' }, undefined, {
    onSpawn: () => {},
    beforeSpawn: async () => 'the lease expired',
  });
  expect(outcome).toEqual({
    ok: false,
    error: 'The delegating parent lost its authority: the lease expired',
  });
});
