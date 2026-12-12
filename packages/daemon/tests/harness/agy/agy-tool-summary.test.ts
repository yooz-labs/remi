import { describe, expect, test } from 'bun:test';
import {
  SUMMARY_MAX,
  buildAgyPermissionCardContent,
  formatAgyAskQuestionCard,
  summarizeAgyToolArgs,
  truncateAgySummary,
} from '../../../src/harness/agy/agy-tool-summary.ts';

describe('truncateAgySummary', () => {
  test('leaves short strings intact while escaping unsafe sequences', () => {
    expect(truncateAgySummary('git status')).toBe('git status');
    const escaped = truncateAgySummary('echo hi\x1b[31m\r\nnext');
    expect(escaped).not.toContain('\x1b');
    expect(escaped).not.toContain('\r');
    expect(escaped).toContain('\\u001B');
  });

  test('preserves head and tail with hidden char count when exceeding SUMMARY_MAX', () => {
    const prefix = 'a'.repeat(90);
    const middle = 'm'.repeat(40);
    const suffix = 'FINAL_COMMAND';
    const raw = `${prefix}${middle}${suffix}`;
    expect(raw.length).toBeGreaterThan(SUMMARY_MAX);

    const out = truncateAgySummary(raw);
    expect(out).toContain('chars hidden');
    expect(out.startsWith('a'.repeat(80))).toBe(true);
    expect(out.endsWith(suffix)).toBe(true);
  });
});

describe('summarizeAgyToolArgs', () => {
  test('reads verified PascalCase agy 1.5.28 argument keys and legacy fallbacks', () => {
    expect(
      summarizeAgyToolArgs('run_command', {
        CommandLine: 'bun test packages/daemon',
        toolSummary: 'Run daemon unit tests',
      }),
    ).toBe('bun test packages/daemon');

    expect(
      summarizeAgyToolArgs('run_command', {
        toolSummary: 'Check git status',
      }),
    ).toBe('Check git status');

    expect(summarizeAgyToolArgs('read_file', { Path: '/repo/src/index.ts' })).toBe(
      '/repo/src/index.ts',
    );
    expect(summarizeAgyToolArgs('write_file', { TargetFile: '/repo/out.txt' })).toBe(
      '/repo/out.txt',
    );
    expect(summarizeAgyToolArgs('edit_file', { AbsolutePath: '/repo/edit.ts' })).toBe(
      '/repo/edit.ts',
    );
    expect(summarizeAgyToolArgs('find_by_name', { SearchPath: '/repo', Query: '*.ts' })).toBe(
      '/repo',
    );
    expect(summarizeAgyToolArgs('grep_search', { DirectoryPath: '/repo/packages' })).toBe(
      '/repo/packages',
    );
    expect(summarizeAgyToolArgs('web_search', { Query: 'antigravity hooks' })).toBe(
      'antigravity hooks',
    );
  });

  test('supports complete: true without truncation', () => {
    const longCmd = `echo ${'x'.repeat(200)} tail`;
    expect(summarizeAgyToolArgs('run_command', { CommandLine: longCmd }, { complete: true })).toBe(
      longCmd,
    );
  });

  test('returns null when no recognizable argument is present', () => {
    expect(summarizeAgyToolArgs('unknown_tool', {})).toBeNull();
  });
});

describe('buildAgyPermissionCardContent', () => {
  test('builds run_command card without detail when command fits and adds detail when long', () => {
    const shortCard = buildAgyPermissionCardContent('run_command', {
      CommandLine: 'ls -la',
      toolSummary: 'List files',
    });
    expect(shortCard).toEqual({
      text: 'Allow run_command: ls -la',
      pendingLabel: 'Permission: run_command',
    });

    const longCmd = `python3 -c "${'a'.repeat(160)}" && rm -rf /tmp/staging`;
    const longCard = buildAgyPermissionCardContent('run_command', { CommandLine: longCmd });
    expect(longCard.text).toContain('Allow run_command:');
    expect(longCard.text).toContain('chars hidden');
    expect(longCard.text).toContain('rm -rf /tmp/staging');
    expect(longCard.detail).toContain('rm -rf /tmp/staging');
    expect(longCard.pendingLabel).toBe('Permission: run_command');
  });

  test('builds write_file card with Path headline and bounded Content detail', () => {
    const card = buildAgyPermissionCardContent('write_file', {
      Path: '/repo/notes.md',
      Content: 'line one\nline two',
    });
    expect(card.text).toBe('Allow write_file: /repo/notes.md');
    expect(card.pendingLabel).toBe('Permission: write_file');
    expect(card.detail).toContain('Content:');
    expect(card.detail).toContain('line one');
  });

  test('builds edit_file card with Path, Target, and Replacement details', () => {
    const card = buildAgyPermissionCardContent('edit_file', {
      Path: '/repo/app.ts',
      Target: 'const oldVal = 1;',
      Replacement: 'const newVal = 2;',
    });
    expect(card.text).toBe('Allow edit_file: /repo/app.ts');
    expect(card.pendingLabel).toBe('Permission: edit_file');
    expect(card.detail).toContain('Target:');
    expect(card.detail).toContain('const oldVal = 1;');
    expect(card.detail).toContain('Replacement:');
    expect(card.detail).toContain('const newVal = 2;');
  });
});

describe('formatAgyAskQuestionCard', () => {
  test('formats question list with options cleanly for terminalOnly display', () => {
    const formatted = formatAgyAskQuestionCard({
      questions: [
        {
          question: 'Which approach should we take?',
          options: ['Option A', 'Option B'],
          is_multi_select: false,
        },
        {
          question: 'Run migrations too?',
          options: ['Yes', 'No'],
        },
      ],
    });

    expect(formatted.pendingLabel).toBe('Antigravity question');
    expect(formatted.text).toContain('1. Which approach should we take? [Option A / Option B]');
    expect(formatted.text).toContain('2. Run migrations too? [Yes / No]');
    expect(formatted.text).toContain('Answer in the terminal.');
  });

  test('handles empty or malformed questions gracefully', () => {
    expect(formatAgyAskQuestionCard({})).toEqual({
      text: 'Antigravity is asking a question. Answer in the terminal.',
      pendingLabel: 'Antigravity question',
    });
  });
});
