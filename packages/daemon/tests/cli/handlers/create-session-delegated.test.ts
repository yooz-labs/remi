/**
 * M1: a delegated launch through the create path. It runs only on the built-in default profile
 * (its policy was resolved without a profile's arguments or environment), refused before a port;
 * and the hub's authority recheck runs right before the worktree is made and right before the
 * daemon is spawned, with a real git repository and worktree.
 */

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

test('the authority recheck runs before the worktree and before the spawn, and can stop either', async () => {
  const counters = { reserved: 0, spawned: 0 };
  const h = handlers(noProfiles, counters);
  const workspace = { repository: repo, worktree: { branch: 'agent-a' } };
  const stages: string[] = [];

  // Refused at the worktree: no worktree is made, nothing spawned.
  const atWorktree = await h.startSession(undefined, { harness: 'claude', workspace }, undefined, {
    onSpawn: () => {},
    beforeEffect: async (stage) => {
      stages.push(stage);
      return stage === 'worktree' ? 'the parent runtime changed' : null;
    },
  });
  expect(atWorktree).toMatchObject({ ok: false });
  expect((atWorktree as { error: string }).error).toContain('the parent runtime changed');
  expect(stages).toEqual(['worktree']);
  expect(worktrees()).toEqual([]);
  expect(counters.spawned).toBe(0);

  // Refused at the spawn: the worktree was made (and stays, ADR 0036), nothing spawned.
  stages.length = 0;
  const atSpawn = await h.startSession(
    undefined,
    { harness: 'claude', workspace: { repository: repo, worktree: { branch: 'agent-b' } } },
    undefined,
    {
      onSpawn: () => {},
      beforeEffect: async (stage) => {
        stages.push(stage);
        return stage === 'spawn' ? 'the lease expired' : null;
      },
    },
  );
  expect(atSpawn).toMatchObject({ ok: false });
  expect(stages).toEqual(['worktree', 'spawn']);
  expect(worktrees()).toEqual(['project-agent-b']);
  expect(counters.spawned).toBe(0);

  // Both checks pass: spawned.
  stages.length = 0;
  const ok = await h.startSession(
    undefined,
    { harness: 'claude', workspace: { repository: repo, worktree: { branch: 'agent-c' } } },
    undefined,
    {
      onSpawn: () => {},
      beforeEffect: async (stage) => {
        stages.push(stage);
        return null;
      },
    },
  );
  expect(ok).toMatchObject({ ok: true });
  expect(stages).toEqual(['worktree', 'spawn']);
  expect(counters.spawned).toBe(1);
});
