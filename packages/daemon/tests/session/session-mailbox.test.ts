/** M1: the bounded semantic mailbox a delegating parent reads its worker through. */

import { describe, expect, test } from 'bun:test';
import { FRAME_LIMIT_BYTES, encodeFrame } from '../../src/mcp/frames.ts';
import {
  MAILBOX_LIMITS,
  SessionMailbox,
  truncateUtf8,
  wireBytes,
} from '../../src/session/session-mailbox.ts';

describe('SessionMailbox', () => {
  test('reads pages of at most 64 entries and resumes from the returned cursor', () => {
    const box = new SessionMailbox();
    for (let i = 0; i < 100; i++) box.append({ kind: 'status', status: `s${i}` });
    const first = box.read(undefined, 1000);
    if (first.kind !== 'entries') throw new Error('expected entries');
    expect(first.entries).toHaveLength(MAILBOX_LIMITS.pageEntries);
    const second = box.read(first.cursor);
    if (second.kind !== 'entries') throw new Error('expected entries');
    expect(second.entries.map((e) => e.seq)).toEqual(Array.from({ length: 36 }, (_, i) => 65 + i));
    const empty = box.read(second.cursor);
    expect(empty).toEqual({ kind: 'entries', entries: [], cursor: second.cursor, closed: false });
  });

  test('keeps at most 256 entries; an older cursor is expired, with a cursor to resume', () => {
    const box = new SessionMailbox();
    box.append({ kind: 'status', status: 'first' });
    const early = box.read(undefined);
    if (early.kind !== 'entries') throw new Error('expected entries');
    for (let i = 0; i < 300; i++) box.append({ kind: 'status', status: `s${i}` });
    expect(box.stats().entries).toBe(MAILBOX_LIMITS.entries);
    const stale = box.read(early.cursor);
    expect(stale.kind).toBe('expired');
    if (stale.kind !== 'expired') return;
    const resumed = box.read(stale.cursor);
    if (resumed.kind !== 'entries') throw new Error('expected entries');
    expect(resumed.entries[0]?.seq).toBe(301 - MAILBOX_LIMITS.entries + 1);
  });

  test('keeps at most 1 MiB of text and cuts one entry to 16 KiB on a code point', () => {
    const box = new SessionMailbox();
    const big = '界'.repeat(10_000); // 30 000 bytes
    for (let i = 0; i < 80; i++) box.append({ kind: 'turn', outcome: 'completed', text: big });
    const stats = box.stats();
    expect(stats.bytes).toBeLessThanOrEqual(MAILBOX_LIMITS.bytes);
    const page = box.read(undefined, 1);
    if (page.kind !== 'entries') throw new Error('expected entries');
    const entry = page.entries[0];
    expect(entry?.truncated).toBe(true);
    expect(Buffer.byteLength((entry as { text: string }).text, 'utf8')).toBeLessThanOrEqual(
      MAILBOX_LIMITS.entryTextBytes,
    );
    expect(truncateUtf8('ab界', 4)).toEqual({ text: 'ab', truncated: true });
  });

  test("cursors are this mailbox's own: another's, a forged or a future one is refused", () => {
    const a = new SessionMailbox();
    const b = new SessionMailbox();
    a.append({ kind: 'status', status: 'x' });
    b.append({ kind: 'status', status: 'y' });
    const cursor = a.read(undefined);
    if (cursor.kind !== 'entries') throw new Error('expected entries');
    expect(b.read(cursor.cursor)).toEqual({ kind: 'invalid_cursor' });
    expect(a.read('nonsense')).toEqual({ kind: 'invalid_cursor' });
    expect(a.read(`${cursor.cursor.split('.')[0]}.zz`)).toEqual({ kind: 'invalid_cursor' });
  });

  test('a wait resolves on a new entry, on close, at its timeout (max 30 s) or on abort', async () => {
    const box = new SessionMailbox();
    const start = box.latestCursor();
    const woken = box.wait(start, 5_000);
    box.append({ kind: 'input', sender: 'agent', text: 'hi' });
    expect(await woken).toBe(true);

    const after = box.latestCursor();
    const t0 = Date.now();
    expect(await box.wait(after, 50)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);

    const controller = new AbortController();
    const aborted = box.wait(after, 5_000, controller.signal);
    controller.abort();
    expect(await aborted).toBe(false);
    expect(box.stats().waiters).toBe(0);

    const closing = box.wait(after, 5_000);
    box.close('done');
    expect(await closing).toBe(true);
    const last = box.read(after);
    expect(last).toMatchObject({ kind: 'entries', closed: true });
    expect(box.append({ kind: 'status', status: 'late' })).toBeNull();
  });

  test('a page is bounded by its size encoded twice, so it always fits both frames', () => {
    const box = new SessionMailbox();
    // 64 entries of 15 KiB each: within the entry and count limits, far over one frame together.
    for (let i = 0; i < 64; i++)
      box.append({ kind: 'turn', outcome: 'completed', text: 'x'.repeat(15 * 1024) });
    let cursor: string | undefined;
    const seen: number[] = [];
    for (let page = 0; page < 64; page++) {
      const read = box.read(cursor);
      if (read.kind !== 'entries') throw new Error('expected entries');
      if (read.entries.length === 0) break;
      expect(read.entries.reduce((n, e) => n + wireBytes(e), 0)).toBeLessThanOrEqual(
        MAILBOX_LIMITS.pageWireBytes,
      );
      // The hub's frame, then the shim's MCP frame around the hub's JSON as text.
      const result = { entries: read.entries, cursor: read.cursor, closed: read.closed };
      expect(encodeFrame({ t: 'res', id: 1, ok: true, result })).not.toBeNull();
      const mcp = {
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
      };
      expect(encodeFrame(mcp)).not.toBeNull();
      seen.push(...read.entries.map((e) => e.seq));
      cursor = read.cursor;
    }
    // Every entry once, in order: the cursor resumes right after the last one returned.
    expect(seen).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  });

  test('an entry whose escaping would outgrow its frame share is cut further', () => {
    const box = new SessionMailbox();
    // Within 16 KiB of text, but each control character is six bytes in JSON and seven again.
    box.append({ kind: 'turn', outcome: 'failed', text: '\u0001'.repeat(16 * 1024) });
    const read = box.read(undefined);
    if (read.kind !== 'entries') throw new Error('expected entries');
    const entry = read.entries[0];
    expect(entry?.truncated).toBe(true);
    expect(wireBytes(entry)).toBeLessThanOrEqual(MAILBOX_LIMITS.entryWireBytes);
    expect(MAILBOX_LIMITS.pageWireBytes + 4096).toBeLessThan(FRAME_LIMIT_BYTES);
  });
});
