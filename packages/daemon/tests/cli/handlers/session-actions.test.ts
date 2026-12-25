import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHandoff } from '../../../src/cli/handlers/handoff-events.ts';
import { readClaudeBrief } from '../../../src/harness/claude-brief.ts';

import './compact-events.test.ts';
import '../../integration/claude-compaction.test.ts';
import '../../harness/codex/codex-compaction.test.ts';

test('bound brief is deterministic, omits unsafe history and counts a Git rename once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'session-actions-'));
  try {
    function git(...args: string[]) {
      const result = Bun.spawnSync({
        cmd: ['/usr/bin/git', ...args],
        cwd: directory,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
      expect(result.exitCode).toBe(0);
    }
    git('init', '-b', 'work');
    await writeFile(join(directory, 'old'), 'text');
    git('add', 'old');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'fixture',
    );
    git('mv', 'old', 'new');
    const binding = 'fixture-claude';
    const transcript = join(directory, `${binding}.jsonl`);
    const entries = [
      { type: 'user', message: { role: 'user', content: 'First human message' } },
      { type: 'user', message: { role: 'user', content: 'Injected text' }, isMeta: true },
      { type: 'user', message: { role: 'user', content: 'Foreign text' }, sessionId: 'other' },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Final answer' }],
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'text', text: 'Partial answer' }],
        },
      },
      { type: 'user', message: { role: 'user', content: `\u001b[31m${'é'.repeat(2200)}` } },
    ];
    await writeFile(
      transcript,
      `${entries
        .map((entry, index) =>
          JSON.stringify({ uuid: String(index), sessionId: binding, ...entry }),
        )
        .join('\n')}\n{\n`,
    );
    git('add', '-N', `${binding}.jsonl`);
    const run = () =>
      buildHandoff(
        directory,
        (signal) => readClaudeBrief(transcript, binding, signal),
        AbortSignal.timeout(5000),
      );
    const result = await run();
    expect(await run()).toEqual(result);
    expect(result.outcome).toBe('ready');
    if (result.outcome !== 'ready') return;
    expect(result.omitted).toEqual(['history_truncated']);
    expect(result.brief).toContain('Branch: work\nChanged entries: 2');
    expect(result.brief).toContain('First human message');
    expect(result.brief).toContain('Final answer');
    expect(result.brief).toContain('\\u001B');
    expect(result.brief).toContain('[Truncated]');
    for (const absent of ['Injected text', 'Foreign text', 'Partial answer', '\u001b']) {
      expect(result.brief).not.toContain(absent);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('handoff Git status never runs repository filters or rewrites the borrowed index', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'session-actions-filter-'));
  try {
    function git(...args: string[]) {
      const result = Bun.spawnSync({
        cmd: ['/usr/bin/git', ...args],
        cwd: directory,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
      expect(result.exitCode).toBe(0);
    }
    git('init', '-b', 'work');
    await writeFile(join(directory, '.gitattributes'), 'story.txt filter=fixture\n');
    await writeFile(join(directory, 'story.txt'), 'One\n');
    git('config', 'filter.fixture.clean', 'touch ./unexpected-filter && cat');
    git('add', '.gitattributes', 'story.txt');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'fixture',
    );
    const marker = join(directory, 'unexpected-filter');
    await rm(marker, { force: true });
    const index = join(directory, '.git/index');
    const before = await readFile(index);
    await writeFile(join(directory, 'story.txt'), 'Two\n');
    const brief = await buildHandoff(
      directory,
      async () => ({ users: [], truncated: true }),
      AbortSignal.timeout(5000),
    );
    expect(brief).toMatchObject({
      outcome: 'ready',
      brief: expect.stringContaining('Changed entries: 1'),
    });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await readFile(index)).toEqual(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
