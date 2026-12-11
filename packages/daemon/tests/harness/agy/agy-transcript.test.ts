import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProtocolMessage, TranscriptContentMessage } from '@remi/shared';
import { generateId } from '@remi/shared';
import {
  AgyTranscriptWatcher,
  extractAgyUserText,
} from '../../../src/harness/agy/agy-transcript.ts';

function stepLine(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj)}\n`;
}

describe('extractAgyUserText', () => {
  test('extracts body inside <USER_REQUEST> tags and falls back to trimmed raw text', () => {
    const wrapped = [
      '<CONTEXT_WRAPPER>ignored metadata</CONTEXT_WRAPPER>',
      '<USER_REQUEST>',
      '  Fix the hook timeout and add tests.  ',
      '</USER_REQUEST>',
    ].join('\n');
    expect(extractAgyUserText(wrapped)).toBe('Fix the hook timeout and add tests.');
    expect(extractAgyUserText('  Plain user question  ')).toBe('Plain user question');
  });
});

describe('AgyTranscriptWatcher and HarnessChat.readHistory', () => {
  let tmpDir: string;
  let transcriptPath: string;
  let watchers: AgyTranscriptWatcher[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-transcript-')));
    transcriptPath = path.join(tmpDir, 'transcript_full.jsonl');
    watchers = [];
  });

  afterEach(() => {
    for (const w of watchers) w.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('streams USER_EXPLICIT, PLANNER_RESPONSE (thinking + tool_calls), GENERIC DONE/ERROR, SYSTEM_MESSAGE ERROR, skips unknown/running steps, and deduplicates step_index', async () => {
    const sent: ProtocolMessage[] = [];
    const watcher = new AgyTranscriptWatcher({
      sessionId: generateId(),
      sendAndRecord: (msg) => sent.push(msg),
      log: () => {},
    });
    watchers.push(watcher);

    const initialLines = [
      stepLine({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nInspect package.json\n</USER_REQUEST>',
      }),
      // Incomplete step should wait until DONE/ERROR
      stepLine({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-10T10:00:01Z',
        content: 'Working...',
      }),
      // Unknown step type should be ignored cleanly
      stepLine({
        step_index: 99,
        source: 'SYSTEM',
        type: 'UNKNOWN_FUTURE_STEP',
        status: 'DONE',
        content: 'ignored',
      }),
      '{not-json\n',
    ].join('');

    fs.writeFileSync(transcriptPath, initialLines);
    watcher.bind(transcriptPath);

    expect(sent).toHaveLength(1);
    const first = sent[0] as TranscriptContentMessage;
    expect(first.type).toBe('transcript_content');
    expect(first.role).toBe('user');
    expect(first.content).toBe('Inspect package.json');
    expect(first.message.sender).toBe('user');

    // Append completed PLANNER_RESPONSE + duplicate step_index + GENERIC tool outputs + SYSTEM_MESSAGE error
    const appended = [
      stepLine({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nDuplicate should be skipped\n</USER_REQUEST>',
      }),
      stepLine({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        model: 'gemini-2.5-pro',
        thinking: 'Checking scripts first',
        content: 'Let me inspect package.json and run tests.',
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/package.json' } },
          { name: 'run_command', args: { CommandLine: 'bun test' } },
        ],
      }),
      stepLine({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content:
          'Created At: 2026-12-10T10:00:03Z\n{"name":"remi"}\nCompleted At: 2026-12-10T10:00:03Z',
      }),
      stepLine({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-10T10:00:04Z',
        error: 'Command exited with status 1',
      }),
      stepLine({
        step_index: 6,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'ERROR',
        created_at: '2026-12-10T10:00:05Z',
        error: 'Rate limit reached',
      }),
    ].join('');

    fs.appendFileSync(transcriptPath, appended);
    await watcher.forceRead();

    expect(sent.every((m) => m.type === 'transcript_content')).toBe(true);
    expect(sent).toHaveLength(5);

    const planner = sent[1] as TranscriptContentMessage;
    expect(planner.role).toBe('assistant');
    expect(planner.model).toBe('gemini-2.5-pro');
    expect(planner.hadThinking).toBe(true);
    expect(planner.tools).toEqual(['read_file', 'run_command']);
    expect(planner.contentBlocks?.some((b) => b.type === 'text')).toBe(true);
    expect(planner.contentBlocks?.filter((b) => b.type === 'tool_use')).toHaveLength(2);
    expect(watcher.latestAssistantMessage()).toBe('Let me inspect package.json and run tests.');

    const toolOk = sent[2] as TranscriptContentMessage;
    expect(toolOk.contentBlocks?.[0]).toMatchObject({
      type: 'tool_result',
      toolName: 'read_file',
      isError: false,
      toolOutput: '{"name":"remi"}',
    });

    const toolErr = sent[3] as TranscriptContentMessage;
    expect(toolErr.contentBlocks?.[0]).toMatchObject({
      type: 'tool_result',
      toolName: 'run_command',
      isError: true,
      toolOutput: 'Command exited with status 1',
    });

    const sysErr = sent[4] as TranscriptContentMessage;
    expect(sysErr.content).toContain('Rate limit reached');

    // readHistory replays all complete deduped entries without touching live state
    const replayed: TranscriptContentMessage[] = [];
    const replayedCount = await watcher.readHistory((m) => replayed.push(m));
    expect(replayedCount).toBe(5);
    expect(replayed.map((m) => m.entryUuid)).toEqual([
      'agy-step-1',
      'agy-step-3',
      'agy-step-4',
      'agy-step-5',
      'agy-step-6',
    ]);

    // Shrinking/rewriting file resets offset safely while preserving already-seen step_index dedup
    fs.writeFileSync(
      transcriptPath,
      stepLine({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Post-truncate reply',
      }),
    );
    await watcher.forceRead();
    expect(sent).toHaveLength(6);
    expect((sent[5] as TranscriptContentMessage).entryUuid).toBe('agy-step-7');
  });

  test('resumed watcher seeds existing steps without re-emitting history, then streams new lines', async () => {
    fs.writeFileSync(
      transcriptPath,
      [
        stepLine({
          step_index: 1,
          source: 'USER',
          type: 'USER_INPUT',
          status: 'DONE',
          content: 'Earlier turn',
        }),
        stepLine({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Earlier reply',
        }),
      ].join(''),
    );

    const sent: ProtocolMessage[] = [];
    const watcher = new AgyTranscriptWatcher({
      sessionId: generateId(),
      resumed: true,
      sendAndRecord: (msg) => sent.push(msg),
      log: () => {},
    });
    watchers.push(watcher);

    watcher.bind(transcriptPath);
    expect(sent).toHaveLength(0);
    expect(watcher.latestAssistantMessage()).toBe('Earlier reply');

    fs.appendFileSync(
      transcriptPath,
      stepLine({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Resumed turn reply',
      }),
    );
    await watcher.forceRead();

    expect(sent).toHaveLength(1);
    expect((sent[0] as TranscriptContentMessage).content).toBe('Resumed turn reply');
    expect(watcher.latestAssistantMessage()).toBe('Resumed turn reply');

    const history: TranscriptContentMessage[] = [];
    expect(await watcher.readHistory((m) => history.push(m))).toBe(3);
  });

  test('duplicate PLANNER_RESPONSE step_index never corrupts pendingTools, oversized/unsafe args stay valid JSON, USER_INPUT clears stale prose, and resumed ENOENT bind recovers', async () => {
    const sent: ProtocolMessage[] = [];
    const watcher = new AgyTranscriptWatcher({
      sessionId: generateId(),
      sendAndRecord: (msg) => sent.push(msg),
      log: () => {},
    });
    watchers.push(watcher);

    const hugeArgs = {
      CommandLine: `echo "${'x'.repeat(700)}"\x1b[31m`,
      ExtraControlKey: 'val\x07',
    };
    fs.writeFileSync(
      transcriptPath,
      [
        stepLine({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Turn 1 prose',
          tool_calls: [{ name: 'run_\x1bcommand', args: hugeArgs }],
        }),
        // Duplicate step_index: 10 with different tool_calls must NOT overwrite pendingTools
        stepLine({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Duplicate prose',
          tool_calls: [{ name: 'wrong_tool', args: {} }],
        }),
        stepLine({
          step_index: 11,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'done',
        }),
        stepLine({
          step_index: 12,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nStart turn 2\n</USER_REQUEST>',
        }),
        stepLine({
          step_index: 13,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'ERROR',
          error: 'bad\x1binput',
          content: '',
        }),
      ].join(''),
    );

    watcher.bind(transcriptPath);
    // USER_INPUT cleared Turn 1 prose and step 13 ERROR had no assistant prose
    expect(watcher.latestAssistantMessage()).toBeUndefined();
    expect(sent).toHaveLength(4);

    const plannerMsg = sent[0] as TranscriptContentMessage;
    const toolUse = plannerMsg.contentBlocks?.find((b) => b.type === 'tool_use');
    expect(toolUse?.toolName).toBe('run_\\u001Bcommand');
    expect(() => JSON.parse(toolUse?.toolInput ?? '')).not.toThrow();
    expect((toolUse?.toolInput ?? '').length).toBeLessThanOrEqual(500);

    // Paired with step 10's original tool (`run_\u001Bcommand`), NOT duplicate's `wrong_tool`
    const genericMsg = sent[1] as TranscriptContentMessage;
    expect(genericMsg.contentBlocks?.[0]).toMatchObject({
      type: 'tool_result',
      toolName: 'run_\\u001Bcommand',
    });

    const errMsg = sent[3] as TranscriptContentMessage;
    expect(errMsg.content).toContain('\\u001B');

    // Resumed bind when transcript_full.jsonl does not exist yet (ENOENT): later seed silently
    const missingResumedPath = path.join(tmpDir, 'missing-resumed', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(missingResumedPath), { recursive: true });
    const resumedSent: ProtocolMessage[] = [];
    const resumedWatcher = new AgyTranscriptWatcher({
      sessionId: generateId(),
      resumed: true,
      sendAndRecord: (msg) => resumedSent.push(msg),
      log: () => {},
    });
    watchers.push(resumedWatcher);
    resumedWatcher.bind(missingResumedPath);
    expect(resumedSent).toHaveLength(0);

    fs.writeFileSync(
      missingResumedPath,
      [
        stepLine({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Historical line',
        }),
      ].join(''),
    );
    await resumedWatcher.forceRead();
    expect(resumedSent).toHaveLength(0);
    expect(resumedWatcher.latestAssistantMessage()).toBe('Historical line');

    fs.appendFileSync(
      missingResumedPath,
      stepLine({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'New line after resume',
      }),
    );
    await resumedWatcher.forceRead();
    expect(resumedSent).toHaveLength(1);
    expect((resumedSent[0] as TranscriptContentMessage).content).toBe('New line after resume');
  });
});
