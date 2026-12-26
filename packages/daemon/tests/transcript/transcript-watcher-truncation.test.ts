/**
 * TranscriptWatcher on a file that is cut in place, and `stop()` from inside a callback (#1996).
 *
 * Real files throughout. `forceRead` does each read, so no test waits for a poll.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TranscriptWatcher } from '../../src/transcript/transcript-watcher.ts';
import type { TranscriptWatcherEvents } from '../../src/transcript/types.ts';

const userLine = (uuid: string, content = 'text'): string =>
  `${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content } })}\n`;
const summaryLine = (summary: string): string =>
  `${JSON.stringify({ type: 'summary', summary })}\n`;

/** The handles a stopped watcher must not have. */
const handles = (watcher: TranscriptWatcher) => {
  const inner = watcher as unknown as { watcher: unknown; pollTimer: unknown };
  return { watch: inner.watcher, pollTimer: inner.pollTimer };
};
const NO_HANDLES = { watch: null, pollTimer: null };

let dir: string;
let file: string;
let seen: string[];
let errors: string[];
let watcher: TranscriptWatcher;

function watch(events: TranscriptWatcherEvents = {}, readExisting = true): TranscriptWatcher {
  watcher = new TranscriptWatcher(
    { filePath: file, pollIntervalMs: 60_000, readExisting },
    {
      onUserMessage: (e, live) => seen.push(`${e.uuid}${live ? ' live' : ''}`),
      onSummary: (e) => seen.push(e.summary),
      onError: (e) => errors.push(e.message),
      ...events,
    },
  );
  return watcher;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-watcher-cut-'));
  file = path.join(dir, 'live.jsonl');
  seen = [];
  errors = [];
});

afterEach(() => {
  watcher.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('TranscriptWatcher on a file cut in place', () => {
  test('a shorter rewrite is read from its start, with no lost and no doubled entry', async () => {
    fs.writeFileSync(file, summaryLine('s-1') + userLine('u-1') + userLine('u-2', 'x'.repeat(500)));
    await watch().start();
    expect(seen).toEqual(['s-1', 'u-1', 'u-2']);

    fs.writeFileSync(file, summaryLine('s-1') + userLine('u-1') + userLine('u-3'));
    await watcher.forceRead();
    expect(seen).toEqual(['s-1', 'u-1', 'u-2', 'u-3']);

    // What comes after the rewrite is live again, below the old size too.
    fs.appendFileSync(file, userLine('u-4'));
    await watcher.forceRead();
    expect(seen).toEqual(['s-1', 'u-1', 'u-2', 'u-3', 'u-4 live']);
    expect(watcher.entryCount).toBe(5);
    expect(errors).toEqual([]);
  });

  test('an incomplete last line from before the cut is not joined to the new text', async () => {
    fs.writeFileSync(file, userLine('u-1', 'x'.repeat(500)) + userLine('u-2').slice(0, 20));
    await watch().start();

    const next = userLine('u-3');
    fs.writeFileSync(file, next.slice(0, 20));
    await watcher.forceRead();
    fs.appendFileSync(file, next.slice(20));
    await watcher.forceRead();

    expect(seen).toEqual(['u-1', 'u-3']);
    expect(errors).toEqual([]);
  });

  test('a file cut to nothing and written again is read whole', async () => {
    fs.writeFileSync(file, userLine('u-1') + userLine('u-2'));
    await watch({}, false).start();

    fs.truncateSync(file, 0);
    await watcher.forceRead();
    fs.appendFileSync(file, userLine('u-3'));
    await watcher.forceRead();

    expect(seen).toEqual(['u-3 live']);
    expect(errors).toEqual([]);
  });

  test('a cut between the size check and the read gives no part of the old version', async () => {
    fs.writeFileSync(file, userLine('u-1'));
    await watch().start();
    fs.appendFileSync(file, userLine('u-2') + userLine('u-3', 'x'.repeat(500)));

    // The watcher opens the file between the two, so the real file is rewritten there, once.
    const open = fs.openSync;
    let rewrites = 0;
    const spy = spyOn(fs, 'openSync').mockImplementation((...args) => {
      spy.mockRestore();
      rewrites++;
      fs.writeFileSync(file, userLine('u-4') + userLine('u-5') + userLine('u-6'));
      return open(...args);
    });
    try {
      await watcher.forceRead();
    } finally {
      spy.mockRestore();
    }

    expect(rewrites).toBe(1);
    expect(seen).toEqual(['u-1', 'u-4', 'u-5', 'u-6']);
    expect(errors).toEqual([]);
  });
});

describe('TranscriptWatcher stopped by its own callback', () => {
  test('a synchronous restart during replay reads the remaining lines', async () => {
    fs.writeFileSync(file, userLine('u-1') + userLine('u-2') + userLine('u-3'));
    let restarted: Promise<void> | undefined;
    await watch({
      onUserMessage: (e) => {
        seen.push(e.uuid);
        if (e.uuid === 'u-1') {
          watcher.stop();
          restarted = watcher.start();
        }
      },
    }).start();
    await restarted;
    expect(seen).toEqual(['u-1', 'u-2', 'u-3']);
    expect(watcher.isTailing).toBe(true);
  });

  test('a handler that stops and throws does not report an error', async () => {
    fs.writeFileSync(file, userLine('u-1') + userLine('u-2'));
    await watch({
      onUserMessage: (e) => {
        seen.push(e.uuid);
        watcher.stop();
        throw new Error('handler failed');
      },
    }).start();
    expect(seen).toEqual(['u-1']);
    expect(errors).toEqual([]);
    expect(handles(watcher)).toEqual(NO_HANDLES);
  });

  const stopAt = (uuid: string): TranscriptWatcherEvents => ({
    onUserMessage: (e) => {
      seen.push(e.uuid);
      if (e.uuid === uuid) watcher.stop();
    },
  });

  test('during the replay: no further entry, no watch and no timer', async () => {
    fs.writeFileSync(file, userLine('u-1') + userLine('u-2') + userLine('u-3'));
    await watch(stopAt('u-1')).start();

    expect(seen).toEqual(['u-1']);
    expect(watcher.isRunning).toBe(false);
    expect(watcher.isTailing).toBe(false);
    expect(handles(watcher)).toEqual(NO_HANDLES);

    // A new start goes on after the entry that stopped it.
    await watcher.start();
    expect(seen).toEqual(['u-1', 'u-2', 'u-3']);
  });

  test('during a live read: no further entry, no watch and no timer', async () => {
    fs.writeFileSync(file, '');
    await watch(stopAt('u-1')).start();
    fs.appendFileSync(file, userLine('u-1') + userLine('u-2'));
    await watcher.forceRead();

    expect(seen).toEqual(['u-1']);
    expect(handles(watcher)).toEqual(NO_HANDLES);
  });

  test('from onError: no further callback, no watch and no timer', async () => {
    fs.writeFileSync(file, `not json\nnot json\n${userLine('u-1')}`);
    await watch({
      onError: (e) => {
        errors.push(e.message);
        watcher.stop();
      },
    }).start();

    expect(errors).toEqual(['Failed to parse transcript line at byte 0 (8 bytes)']);
    expect(seen).toEqual([]);
    expect(handles(watcher)).toEqual(NO_HANDLES);
  });

  test('a stop while waiting for the file closes the directory watch', async () => {
    await watch().start();
    expect(handles(watcher).watch).not.toBeNull();
    watcher.stop();
    expect(handles(watcher)).toEqual(NO_HANDLES);
  });
});
