/**
 * A delegated worker's pinned checkout (M1).
 *
 * `readChildCheckout` reads, before anything is allocated, what the worker's worktree will hold:
 * the commit it is made at (the repository's `HEAD` now), the Claude project files at that commit
 * (its two settings files, `.mcp.json`, and the names under `.claude/`), whether it has a project
 * `.codex` directory, and where the worktree will be.
 *
 * `makeChildWorktree` then makes that worktree at exactly that commit. It reuses the workspace
 * resolver (`resolveRepository`), the worktree path (`worktreePath`) and the Git runner
 * (`runGit`) of the ordinary create path, does every read-only step first, and rechecks the
 * parent's authority after them, immediately before it claims the directory and launches Git
 * (ADV-M1): authority lost during the reads leaves nothing behind. A worktree that was made stays,
 * as every worktree does (ADR 0036).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ABSENT, CLAUDE_PROJECT_FILES, type FileRead } from '../session/delegation-posture.ts';
import { detailOf, findGit, hasControl, resolveRepository, runGit } from '../workspace/git.ts';
import { worktreePath } from '../workspace/worktree.ts';
import type { ChildCheckout, ChildWorktree } from './subagent-hub.ts';

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const DEADLINE_MS = 30_000;

/** The repository's main worktree, through the workspace resolver; null when it is not usable. */
async function mainWorktree(git: string, repository: string, deadline: number) {
  const lookup = await resolveRepository(git, repository, deadline);
  if (lookup.kind !== 'repository' || lookup.mainIsBare || hasControl(lookup.repository)) {
    return null;
  }
  return lookup.repository;
}

export async function readChildCheckout(
  repository: string,
  branch: string,
  deadlineMs = DEADLINE_MS,
): Promise<ChildCheckout> {
  const git = findGit();
  if (git === null) return { ok: false, error: 'git is not available on this machine' };
  const deadline = Date.now() + deadlineMs;
  const main = await mainWorktree(git, repository, deadline);
  if (main === null) return { ok: false, error: 'the repository is not a usable checkout' };
  const head = await runGit(
    git,
    main,
    ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
    deadline,
  );
  const commit = head.stdout.trim();
  if (head.code !== 0 || !COMMIT.test(commit)) {
    return { ok: false, error: 'the repository has no commit to start a worker from' };
  }
  // One level: the files at the top, and every name directly under `.claude/`.
  const listed = await runGit(
    git,
    main,
    ['ls-tree', '-z', '--name-only', commit, '--', '.claude/', '.mcp.json', '.codex'],
    deadline,
  );
  if (listed.code !== 0) {
    return { ok: false, error: "the worker's settings could not be read from the repository" };
  }
  const names = new Set(listed.stdout.split('\0').filter((name) => name.length > 0));
  const read = async (file: string): Promise<FileRead> => {
    if (!names.has(file)) return ABSENT;
    const blob = await runGit(git, main, ['cat-file', 'blob', `${commit}:${file}`], deadline);
    return blob.code === 0 ? { kind: 'text', text: blob.stdout } : { kind: 'error' };
  };
  return {
    ok: true,
    commit,
    directory: worktreePath(main, branch),
    project: await read(CLAUDE_PROJECT_FILES.project),
    local: await read(CLAUDE_PROJECT_FILES.local),
    mcpJson: await read('.mcp.json'),
    projectEntries: [...names]
      .filter((name) => name.startsWith('.claude/'))
      .map((name) => name.slice('.claude/'.length)),
    projectCodex: names.has('.codex'),
  };
}

/**
 * Make the worker's worktree on a new `branch` at `commit`, at `directory` (the path
 * `readChildCheckout` named). `recheck` runs after every read-only step and immediately before
 * the directory claim; a reason stops the launch with nothing made.
 */
export async function makeChildWorktree(
  repository: string,
  commit: string,
  branch: string,
  directory: string,
  recheck: () => Promise<string | null>,
  deadlineMs = DEADLINE_MS,
): Promise<ChildWorktree> {
  const git = findGit();
  if (git === null) return { ok: false, error: 'git is not available on this machine' };
  const deadline = Date.now() + deadlineMs;
  const main = await mainWorktree(git, repository, deadline);
  if (main === null) return { ok: false, error: 'the repository is not a usable checkout' };
  const target = worktreePath(main, branch);
  if (target !== directory) return { ok: false, error: 'the worktree path changed' };
  const format = await runGit(git, main, ['check-ref-format', '--branch', branch], deadline);
  if (format.code !== 0 || format.stdout.trim() !== branch) {
    return { ok: false, error: 'the worker branch name is not usable' };
  }
  const branches = await runGit(
    git,
    main,
    ['for-each-ref', '--format=%(refname)', 'refs/heads/'],
    deadline,
  );
  if (branches.code !== 0) return { ok: false, error: 'the branches could not be listed' };
  const taken = branches.stdout
    .split('\n')
    .filter((line) => line.startsWith('refs/heads/'))
    .map((line) => line.slice('refs/heads/'.length))
    .some((n) => n === branch || n.startsWith(`${branch}/`) || branch.startsWith(`${n}/`));
  if (taken) return { ok: false, error: 'the worker branch exists' };
  const resolved = await runGit(
    git,
    main,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`],
    deadline,
  );
  if (resolved.code !== 0 || resolved.stdout.trim() !== commit) {
    return { ok: false, error: 'the pinned commit is not in the repository' };
  }

  // Read-only preparation is done: the parent's authority, then at once (no await between) the
  // claim and Git.
  const why = await recheck();
  if (why !== null) return { ok: false, error: why, revoked: true };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(target);
  } catch {
    return { ok: false, error: 'the worktree directory exists or cannot be made' };
  }
  const added = await runGit(
    git,
    main,
    ['worktree', 'add', '-b', branch, target, commit],
    deadline,
  );
  if (added.code === 0) return { ok: true, repository: main, directory: target };
  let left = 'the directory stays';
  try {
    if (!added.timedOut && fs.readdirSync(target).length === 0) {
      fs.rmdirSync(target);
      left = 'the empty claim was removed';
    }
  } catch {
    // git removed it, or it cannot be read
  }
  return {
    ok: false,
    error: `git worktree add failed (${added.timedOut ? 'stopped' : `exit ${added.code}`}); ${left}`,
    detail: detailOf(added),
  };
}
