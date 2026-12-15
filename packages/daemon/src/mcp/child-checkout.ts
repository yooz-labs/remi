/**
 * What a new delegated worker's checkout will hold, read from git before anything is allocated
 * (M1): the commit its worktree will be made at (the repository's `HEAD` now), the Claude project
 * settings files at that commit, and whether it has a project `.codex` directory. The hub makes
 * the worktree at exactly this commit, so the policy it compared is the one the worker reads.
 */

import { ABSENT, CLAUDE_PROJECT_FILES, type FileRead } from '../session/delegation-posture.ts';
import { findGit, runGit } from '../workspace/git.ts';
import type { ChildCheckout } from './subagent-hub.ts';

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export async function readChildCheckout(
  repository: string,
  deadlineMs = 30_000,
): Promise<ChildCheckout> {
  const git = findGit();
  if (git === null) return { ok: false, error: 'git is not available on this machine' };
  const deadline = Date.now() + deadlineMs;
  const head = await runGit(
    git,
    repository,
    ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
    deadline,
  );
  const commit = head.stdout.trim();
  if (head.code !== 0 || !COMMIT.test(commit)) {
    return { ok: false, error: 'the repository has no commit to start a worker from' };
  }
  const listed = await runGit(
    git,
    repository,
    [
      'ls-tree',
      '-z',
      '--name-only',
      commit,
      '--',
      CLAUDE_PROJECT_FILES.project,
      CLAUDE_PROJECT_FILES.local,
      '.codex',
    ],
    deadline,
  );
  if (listed.code !== 0) {
    return { ok: false, error: "the worker's settings could not be read from the repository" };
  }
  const names = new Set(listed.stdout.split('\0').filter((name) => name.length > 0));
  const read = async (file: string): Promise<FileRead> => {
    if (!names.has(file)) return ABSENT;
    const blob = await runGit(git, repository, ['cat-file', 'blob', `${commit}:${file}`], deadline);
    return blob.code === 0 ? { kind: 'text', text: blob.stdout } : { kind: 'error' };
  };
  return {
    ok: true,
    commit,
    project: await read(CLAUDE_PROJECT_FILES.project),
    local: await read(CLAUDE_PROJECT_FILES.local),
    projectCodex: names.has('.codex'),
  };
}
