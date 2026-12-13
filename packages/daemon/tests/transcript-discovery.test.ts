/**
 * Tests for TranscriptDiscovery.
 *
 * Uses real filesystem operations against the actual
 * ~/.claude/projects/ directory (read-only).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TranscriptDiscovery } from '../src/transcript/index.ts';

const TEMP_DIR = path.join(os.tmpdir(), 'remi-test-discovery');

function makeProjectDir(projectPath: string): string {
  const encoded = projectPath.replace(/\//g, '-');
  const dir = path.join(TEMP_DIR, encoded);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeTranscript(dir: string, sessionId: string, entries: object[]): string {
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const content = `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  fs.writeFileSync(filePath, content);
  return filePath;
}

function makeUserEntry(content: string): object {
  return {
    type: 'user',
    uuid: crypto.randomUUID(),
    parentUuid: null,
    sessionId: 'test',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content },
  };
}

function makeAssistantEntry(text: string, model = 'claude-opus-4-5-20251101'): object {
  return {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    parentUuid: null,
    sessionId: 'test',
    timestamp: new Date().toISOString(),
    message: {
      model,
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

beforeEach(() => {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
});

describe('TranscriptDiscovery', () => {
  test('discovers sessions from transcript files', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    writeTranscript(projectDir, 'session-1', [makeUserEntry('hello'), makeAssistantEntry('hi')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe('session-1');
    expect(sessions[0]?.source).toBe('transcript');
    expect(sessions[0]?.canAttach).toBe(false);
  });

  test('discovered entries carry no harness identity (#1162)', () => {
    // `harness` and `harnessSessionId` are typed on DiscoverableSession but no
    // producer sets them yet (ADR 0032); a transcript entry's Claude id stays
    // in claudeSessionId.
    const projectDir = makeProjectDir('/Users/test/project');
    writeTranscript(projectDir, 'session-h1', [makeUserEntry('one')]);
    writeTranscript(projectDir, 'session-h2', [makeUserEntry('two'), makeAssistantEntry('ok')]);

    const sessions = new TranscriptDiscovery({ projectsDir: TEMP_DIR }).discoverSessions();

    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      expect(session.claudeSessionId).toBe(session.sessionId);
      expect(Object.keys(session)).not.toContain('harness');
      expect(Object.keys(session)).not.toContain('harnessSessionId');
    }
  });

  test('discovers multiple sessions across projects', () => {
    const dir1 = makeProjectDir('/Users/test/project-a');
    const dir2 = makeProjectDir('/Users/test/project-b');

    writeTranscript(dir1, 'session-a1', [makeUserEntry('a1')]);
    writeTranscript(dir1, 'session-a2', [makeUserEntry('a2')]);
    writeTranscript(dir2, 'session-b1', [makeUserEntry('b1')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(3);
  });

  test('excludes specified session IDs', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    writeTranscript(projectDir, 'keep-me', [makeUserEntry('keep')]);
    writeTranscript(projectDir, 'exclude-me', [makeUserEntry('exclude')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions(new Set(['exclude-me']));

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe('keep-me');
  });

  test('sorts by most recently modified first', async () => {
    const projectDir = makeProjectDir('/Users/test/project');

    writeTranscript(projectDir, 'old-session', [makeUserEntry('old')]);
    // Small delay to ensure different mtime
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeTranscript(projectDir, 'new-session', [makeUserEntry('new')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions[0]?.sessionId).toBe('new-session');
    expect(sessions[1]?.sessionId).toBe('old-session');
  });

  test('extracts model info from transcript', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    writeTranscript(projectDir, 'with-model', [
      makeUserEntry('test'),
      makeAssistantEntry('response', 'claude-sonnet-4-20250514'),
    ]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions[0]?.model).toBe('claude-sonnet-4-20250514');
  });

  test('extracts last message preview', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    writeTranscript(projectDir, 'preview', [
      makeUserEntry('first message'),
      makeAssistantEntry('the assistant responds'),
    ]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions[0]?.lastMessage).toBe('the assistant responds');
  });

  test('truncates long last message preview', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    const longText = 'a'.repeat(200);
    writeTranscript(projectDir, 'long', [makeAssistantEntry(longText)]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions[0]?.lastMessage?.length).toBeLessThanOrEqual(100);
    expect(sessions[0]?.lastMessage?.endsWith('...')).toBe(true);
  });

  test('respects maxResults limit', () => {
    const projectDir = makeProjectDir('/Users/test/project');
    for (let i = 0; i < 10; i++) {
      writeTranscript(projectDir, `session-${i}`, [makeUserEntry(`msg ${i}`)]);
    }

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR, maxResults: 3 });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(3);
  });

  test('determines status based on modification time', async () => {
    const projectDir = makeProjectDir('/Users/test/project');
    const filePath = writeTranscript(projectDir, 'recent', [makeUserEntry('just now')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    // Just written, should be active
    expect(sessions[0]?.status).toBe('active');

    // Modify the file's mtime to be old
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago
    fs.utimesSync(filePath, oldTime, oldTime);

    const sessions2 = discovery.discoverSessions();
    expect(sessions2[0]?.status).toBe('completed');
  });

  test('handles empty projects directory', () => {
    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(0);
  });

  test('handles non-existent projects directory', () => {
    const discovery = new TranscriptDiscovery({
      projectsDir: '/tmp/remi-nonexistent-dir-12345',
    });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(0);
  });

  test('findTranscriptBySessionId returns path for known session', () => {
    const projectDir = makeProjectDir('/Users/test/find-by-id');
    const filePath = writeTranscript(projectDir, 'known-session-abc', [makeUserEntry('hello')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const result = discovery.findTranscriptBySessionId('known-session-abc');

    expect(result).toBe(filePath);
  });

  test('findTranscriptBySessionId returns null for unknown session', () => {
    makeProjectDir('/Users/test/find-by-id-miss');

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const result = discovery.findTranscriptBySessionId('nonexistent-session-xyz');

    expect(result).toBeNull();
  });

  test('findTranscriptBySessionId finds correct session among multiple', () => {
    const projectDir = makeProjectDir('/Users/test/find-by-id-multi');
    writeTranscript(projectDir, 'session-one', [makeUserEntry('one')]);
    const targetPath = writeTranscript(projectDir, 'session-two', [makeUserEntry('two')]);
    writeTranscript(projectDir, 'session-three', [makeUserEntry('three')]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const result = discovery.findTranscriptBySessionId('session-two');

    expect(result).toBe(targetPath);
  });

  test('extracts lastMessage and messageCount from human queued_command attachments while ignoring non-human and meta ones', () => {
    const projectDir = makeProjectDir('/Users/test/queued-preview');
    writeTranscript(projectDir, 'session-queued', [
      makeAssistantEntry('working on step 1'),
      {
        type: 'attachment',
        isSidechain: false,
        uuid: 'att-human',
        timestamp: new Date().toISOString(),
        attachment: {
          type: 'queued_command',
          prompt: 'mid-turn human follow-up',
          commandMode: 'prompt',
          origin: { kind: 'human' },
          timestamp: new Date().toISOString(),
        },
      },
      {
        type: 'attachment',
        isSidechain: false,
        uuid: 'att-peer',
        timestamp: new Date().toISOString(),
        attachment: {
          type: 'queued_command',
          prompt: 'peer message must not become preview',
          commandMode: 'prompt',
          origin: { kind: 'peer' },
          timestamp: new Date().toISOString(),
        },
      },
      {
        type: 'attachment',
        isSidechain: false,
        isMeta: true,
        uuid: 'att-meta',
        timestamp: new Date().toISOString(),
        attachment: {
          type: 'queued_command',
          prompt: 'meta message must not be counted or shown',
          commandMode: 'prompt',
          origin: { kind: 'human' },
          timestamp: new Date().toISOString(),
        },
      },
    ]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.messageCount).toBe(2);
    expect(sessions[0]?.lastMessage).toBe('mid-turn human follow-up');
  });

  test('handles array-block queued_command prompts in readFileTail: text+image, image-only, and malformed blocks', () => {
    const projectDir = makeProjectDir('/Users/test/queued-blocks');
    const makeQueued = (uuid: string, prompt: unknown) => ({
      type: 'attachment',
      isSidechain: false,
      uuid,
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'queued_command',
        prompt,
        commandMode: 'prompt',
        origin: { kind: 'human' },
        timestamp: new Date().toISOString(),
      },
    });

    writeTranscript(projectDir, 'session-blocks', [
      makeAssistantEntry('initial reply'),
      makeQueued('att-text-image', [
        { type: 'text', text: 'check this screenshot' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'SECRET_BASE64_IMAGE_DATA' },
        },
      ]),
      makeQueued('att-image-only', [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'ONLY_IMAGE_BASE64_DATA' },
        },
      ]),
      makeQueued('att-malformed-text', [{ type: 'text', text: 123 }]),
    ]);

    const discovery = new TranscriptDiscovery({ projectsDir: TEMP_DIR });
    const sessions = discovery.discoverSessions();

    expect(sessions).toHaveLength(1);
    // initial assistant + text-and-image + image-only (user entry with no text); malformed entry is dropped
    expect(sessions[0]?.messageCount).toBe(3);
    expect(sessions[0]?.lastMessage).toBe('check this screenshot');
    expect(sessions[0]?.lastMessage).not.toContain('SECRET_BASE64_IMAGE_DATA');
    expect(sessions[0]?.lastMessage).not.toContain('ONLY_IMAGE_BASE64_DATA');
  });
});
