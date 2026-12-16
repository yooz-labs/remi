/**
 * M1 (ADV-M1): a delegated worker's pinned checkout, in a real git repository. The read names
 * the commit, the worktree path and the Claude project files at that commit; making it rechecks
 * the parent's authority after every read-only step and immediately before the directory claim
 * and Git, so a refusal there leaves no directory and no branch.
 */

import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeChildWorktree, readChildCheckout } from '../../src/mcp/child-checkout.ts';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function repository(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-child-checkout-')));
  roots.push(root);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  const git = (...a: string[]) =>
    spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"permissions":{}}');
  fs.writeFileSync(path.join(repo, '.claude', 'CLAUDE.md'), 'notes\n');
  fs.writeFileSync(path.join(repo, '.mcp.json'), '{}');
  git('add', '.');
  git('commit', '-qm', 'init');
  return repo;
}

const branchExists = (repo: string, branch: string) =>
  spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
    .status === 0;

test('the read names the commit, the worktree path and the project files at that commit', async () => {
  const repo = repository();
  const read = await readChildCheckout(repo, 'remi-agent-a');
  if (!read.ok) throw new Error(read.error);
  expect(read.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(read.directory).toBe(path.join(path.dirname(repo), 'remi-worktrees', 'repo-remi-agent-a'));
  expect(read.project).toEqual({ kind: 'text', text: '{"permissions":{}}' });
  expect(read.local).toEqual({ kind: 'absent' });
  expect(read.mcpJson.kind).toBe('text');
  expect([...read.projectEntries].sort()).toEqual(['CLAUDE.md', 'settings.json']);
  expect(read.projectCodex).toBe(false);
  // Nothing was made by reading.
  expect(fs.existsSync(read.directory)).toBe(false);
});

test('the recheck runs after the read-only steps, right before the claim; a refusal makes nothing', async () => {
  const repo = repository();
  const read = await readChildCheckout(repo, 'remi-agent-b');
  if (!read.ok) throw new Error(read.error);
  const seen: Array<{ directory: boolean; branch: boolean }> = [];
  const refused = await makeChildWorktree(
    repo,
    read.commit,
    'remi-agent-b',
    read.directory,
    async () => {
      seen.push({
        directory: fs.existsSync(read.directory),
        branch: branchExists(repo, 'remi-agent-b'),
      });
      return 'the parent runtime changed';
    },
  );
  expect(refused).toEqual({ ok: false, error: 'the parent runtime changed', revoked: true });
  expect(seen).toEqual([{ directory: false, branch: false }]);
  expect(fs.existsSync(read.directory)).toBe(false);
  expect(fs.existsSync(path.dirname(read.directory))).toBe(false);
  expect(branchExists(repo, 'remi-agent-b')).toBe(false);

  const made = await makeChildWorktree(
    repo,
    read.commit,
    'remi-agent-b',
    read.directory,
    async () => null,
  );
  expect(made).toEqual({ ok: true, repository: repo, directory: read.directory });
  expect(fs.readFileSync(path.join(read.directory, '.claude', 'settings.json'), 'utf8')).toBe(
    '{"permissions":{}}',
  );
  expect(branchExists(repo, 'remi-agent-b')).toBe(true);
});

test('a commit or path other than the one read is refused before the recheck', async () => {
  const repo = repository();
  const read = await readChildCheckout(repo, 'remi-agent-c');
  if (!read.ok) throw new Error(read.error);
  let rechecked = false;
  const recheck = async () => {
    rechecked = true;
    return null;
  };
  expect(
    await makeChildWorktree(repo, 'f'.repeat(40), 'remi-agent-c', read.directory, recheck),
  ).toMatchObject({ ok: false });
  expect(
    await makeChildWorktree(
      repo,
      read.commit,
      'remi-agent-c',
      path.join(repo, 'elsewhere'),
      recheck,
    ),
  ).toMatchObject({ ok: false, error: 'the worktree path changed' });
  expect(rechecked).toBe(false);
});
