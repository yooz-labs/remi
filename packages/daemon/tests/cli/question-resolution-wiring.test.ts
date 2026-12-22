/**
 * How cli.ts wires the question resolver (#1235, #1292 review). cli.ts is a module-level script
 * with no seam to drive these lines, so they are pinned in its source, as other cli.ts wiring is.
 * The behavior behind each line is tested where it lives (`question-resolution.test.ts`, the
 * answer handler, the gate, the hook bridge).
 */

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const source = (file: string) =>
  fs.readFileSync(path.join(import.meta.dir, '../../src', file), 'utf-8');
const CLI = source('cli.ts');
const PUSH = source('cli/secure-push-runtime.ts');
const SESSIONS = source('cli/session-runtime.ts');

/** The source of the block that starts at `start`, up to the first `end` after it. */
function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`not found: ${start}`);
  const to = source.indexOf(end, from);
  if (to < 0) throw new Error(`no end after: ${start}`);
  return source.slice(from, to);
}

describe('cli.ts wires the question resolver (#1235)', () => {
  test('every dismissal goes through the one resolver, with its cause', () => {
    expect(CLI).toMatch(/= createQuestionResolution\(/);
    const fn = block(PUSH, 'const onQuestionResolved = (', '\n  };');
    expect(fn).toContain('resolvedBy?: ResolvedBy');
    expect(fn).toContain('questionResolver.resolve(sessionId, questionId, reason, resolvedBy)');
    // Nothing else builds a question_resolved.
    for (const text of [CLI, PUSH, SESSIONS]) {
      expect(text).not.toContain('createQuestionResolved(');
    }
  });

  test("a session's close names the cause its reason gives", () => {
    expect(CLI).toMatch(
      /= createSessionRegistries\(\{[\s\S]*?get onQuestionResolved\(\) \{\s*return onQuestionResolved;/,
    );
    const loop = block(SESSIONS, 'disposeAndDismiss({', '\n          });');
    expect(loop).toMatch(
      /onQuestionResolved\(\s*sessionId,\s*questionId,\s*'cancelled',\s*causeOfSessionClose\(reason\),?\s*\)/,
    );
  });

  test("the answer handler's resolution is passed through as it is", () => {
    expect(CLI).toContain(
      'onQuestionResolved(sessionId, questionId, resolution.reason, resolution.resolvedBy)',
    );
  });

  test('a card the registry holds again can be resolved again', () => {
    const changed = block(
      SESSIONS,
      'onQuestionsChanged: (sessionId, questions) => {',
      'liveSessionsRegistry',
    );
    expect(changed).toContain('questionResolver.noteLive(questions.map((q) => q.id))');
  });
});
