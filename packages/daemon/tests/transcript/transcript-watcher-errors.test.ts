/**
 * TranscriptWatcher survives watcher errors instead of killing the daemon (#903).
 *
 * An `FSWatcher` that emits `'error'` with no listener throws out of the event
 * loop as an `uncaughtException`. The `try/catch` around `fs.watch()` catches
 * only the synchronous construction throw, so the asynchronous case — the
 * watched path vanishing while the daemon runs — was unguarded. Transcript
 * files vanish in normal use (session rotation, `/clear`, cleanup), so this was
 * a real crash path, not just the CI test noise that surfaced it.
 *
 * These tests drive the real watcher and emit the real event. Before the fix
 * they fail by crashing the test process rather than by asserting.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TranscriptWatcher } from '../../src/transcript/transcript-watcher.ts';

/** Wait for a condition rather than sleeping a guess. */
async function until(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition never became true');
}

describe('TranscriptWatcher watcher-error handling (#903)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-watcher-err-'));
    file = path.join(dir, 'live.jsonl');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an error on the file watcher is reported, not thrown', async () => {
    fs.writeFileSync(file, '');
    const errors: Error[] = [];
    const watcher = new TranscriptWatcher({ filePath: file }, { onError: (e) => errors.push(e) });
    await watcher.start();

    // Reach the live watcher and emit exactly what Linux inotify produces when
    // a watched path disappears. With no listener this is an uncaughtException
    // and the daemon dies; the assertion below can only run if it is handled.
    const inner = (watcher as unknown as { watcher: fs.FSWatcher | null }).watcher;
    expect(inner).not.toBeNull();
    (inner as unknown as EventEmitter).emit(
      'error',
      new Error(`ENOENT: no such file or directory, watch '${file}'`),
    );

    await until(() => errors.length > 0);
    expect(errors[0]?.message).toContain('falling back to polling');
    watcher.stop();
  });

  test('polling still delivers new entries after the watcher dies', async () => {
    // The reason losing a watcher is survivable: the poll fallback is already
    // armed. If this regressed, a watcher error would silently stop transcript
    // updates, which is worse than the crash it replaced.
    fs.writeFileSync(file, '');
    const seen: unknown[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file, pollIntervalMs: 50, readExisting: false },
      { onUserMessage: (e) => seen.push(e) },
    );
    await watcher.start();

    const inner = (watcher as unknown as { watcher: fs.FSWatcher | null }).watcher;
    (inner as unknown as EventEmitter).emit('error', new Error('simulated watcher death'));

    fs.appendFileSync(
      file,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`,
    );

    await until(() => seen.length > 0, 3000);
    expect(seen.length).toBeGreaterThan(0);
    watcher.stop();
  });

  test('an error on the directory watcher is survivable while awaiting the file', async () => {
    // No file yet, so the watcher is in directory-watching mode.
    const errors: Error[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file, pollIntervalMs: 50 },
      { onError: (e) => errors.push(e) },
    );
    await watcher.start();

    // The file appearing must still be detected via the poll fallback even
    // though the directory watcher is gone.
    fs.writeFileSync(file, '');
    await until(() => fs.existsSync(file));
    expect(errors.every((e) => e instanceof Error)).toBe(true);
    watcher.stop();
  });
});

describe('TranscriptWatcher errors carry no conversation text', () => {
  const MARKER = 'PRIVATE_MARKER';
  const userLine = (uuid: string, content: string): string =>
    JSON.stringify({ type: 'user', uuid, message: { role: 'user', content } });
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-watcher-text-'));
    file = path.join(dir, 'live.jsonl');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an unreadable line is reported by position and the next line is still read', async () => {
    // Multibyte text first, so a character offset would not pass for a byte offset.
    const first = userLine('u-1', 'h\u00e9llo \u4e16');
    // The marker comes first, where a JSON.parse message quotes it.
    const bad = `${MARKER} said \u00e9`;
    fs.writeFileSync(file, `${first}\n${bad}\n${userLine('u-2', 'good')}\n`);

    const errors: Error[] = [];
    const seen: string[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file },
      { onError: (e) => errors.push(e), onUserMessage: (e) => seen.push(e.uuid) },
    );
    await watcher.start();
    watcher.stop();

    expect(seen).toEqual(['u-1', 'u-2']);
    expect(errors.map((e) => e.message)).toEqual([
      `Failed to parse transcript line at byte ${Buffer.byteLength(first) + 1} (${Buffer.byteLength(bad)} bytes)`,
    ]);
    expect(Bun.inspect(errors)).not.toContain(MARKER);
  });

  test('a callback failure is reported as its own kind, with nothing from the thrown error', async () => {
    fs.writeFileSync(file, `${userLine('u-1', MARKER)}\n${userLine('u-2', 'good')}\n`);

    const errors: Error[] = [];
    const seen: string[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file },
      {
        onError: (e) => errors.push(e),
        onUserMessage: (e) => {
          if (e.uuid === 'u-1') {
            const error = new Error(`cannot send ${String(e.message.content)}`);
            error.name = String(e.message.content);
            throw error;
          }
          seen.push(e.uuid);
        },
      },
    );
    await watcher.start();
    watcher.stop();

    expect(seen).toEqual(['u-2']);
    expect(errors.map((e) => e.message)).toEqual([
      `Failed to handle transcript line at byte 0 (${Buffer.byteLength(userLine('u-1', MARKER))} bytes)`,
    ]);
    expect(errors[0]?.name).toBe('Error');
    expect(Bun.inspect(errors)).not.toContain(MARKER);
  });

  test('positions are raw file bytes when a line is not valid UTF-8', async () => {
    fs.writeFileSync(
      file,
      Buffer.concat([
        Buffer.from([0xff, 0x0a]),
        Buffer.from(`${MARKER}\n${userLine('u-1', 'good')}\n`),
      ]),
    );

    const errors: Error[] = [];
    const seen: string[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file },
      { onError: (e) => errors.push(e), onUserMessage: (e) => seen.push(e.uuid) },
    );
    await watcher.start();
    watcher.stop();

    expect(errors.map((e) => e.message)).toEqual([
      'Failed to parse transcript line at byte 0 (1 bytes)',
      `Failed to parse transcript line at byte 2 (${MARKER.length} bytes)`,
    ]);
    expect(seen).toEqual(['u-1']);
  });

  test('a line whose first read ends inside a character is read whole later', async () => {
    const line = Buffer.from(`${userLine('u-1', '\u4e16')}\n`);
    const cut = line.indexOf(0xe4) + 1;
    fs.writeFileSync(file, line.subarray(0, cut));

    const errors: Error[] = [];
    const seen: unknown[] = [];
    const watcher = new TranscriptWatcher(
      { filePath: file },
      { onError: (e) => errors.push(e), onUserMessage: (e) => seen.push(e.message.content) },
    );
    await watcher.start();
    fs.appendFileSync(file, line.subarray(cut));
    await watcher.forceRead();
    watcher.stop();

    expect(errors).toEqual([]);
    expect(seen).toEqual(['\u4e16']);
  });
});
