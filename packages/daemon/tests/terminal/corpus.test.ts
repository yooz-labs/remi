import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type SessionTerminalSnapshot,
  type SessionTerminalStyledSnapshot,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
  generateId,
  now,
} from '@remi/shared';
import type { Terminal } from '@xterm/headless';
import { b64u } from '../../../shared/src/relay/bytes.ts';
import { auditTerminalStream, parsePtyCapture } from '../../src/terminal/audit.ts';
import { BoundedScreen, SCREEN_LIMITS } from '../../src/terminal/screen.ts';

const corpusDir = resolve(import.meta.dir, 'corpus');
const readFixture = (name: string): string => readFileSync(resolve(corpusDir, name), 'utf8');
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function splitFixed(bytes: Uint8Array, width: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += width) {
    chunks.push(bytes.subarray(offset, Math.min(offset + width, bytes.byteLength)));
  }
  return chunks;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function splitRandom(bytes: Uint8Array, seed: number): Uint8Array[] {
  const rand = mulberry32(seed);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const size = 1 + Math.floor(rand() * 7);
    chunks.push(bytes.subarray(offset, Math.min(offset + size, bytes.byteLength)));
    offset += size;
  }
  return chunks;
}

function assertNoInvisibleCells(screen: BoundedScreen): void {
  const terminal = Reflect.get(screen, 'terminal') as Terminal | undefined;
  expect(terminal).toBeDefined();
  if (!terminal) throw new Error('Expected live terminal during invisibility check');
  for (const buffer of [terminal.buffer.normal, terminal.buffer.alternate]) {
    for (let row = buffer.baseY; row < buffer.length; row++) {
      const line = buffer.getLine(row);
      if (!line) throw new Error('Missing terminal row during invisibility check');
      let cell = line.getCell(0);
      for (let col = 0; col < terminal.cols; col++) {
        cell = line.getCell(col, cell);
        if (!cell) throw new Error('Missing terminal cell during invisibility check');
        expect(cell.isInvisible()).toBeFalsy();
      }
    }
  }
}

function assertRoundTripsWire(screen: BoundedScreen): void {
  const snapshot = screen.snapshot();
  const picture = screen.picture();
  expect(snapshot).not.toBeNull();
  expect(picture).not.toBeNull();
  if (!snapshot || !picture) throw new Error('Expected non-null snapshot and picture');

  const viewId = b64u(new Uint8Array(16).fill(0x2a));
  const sessionId = generateId();
  const plain: SessionTerminalSnapshot = {
    type: 'session_terminal_snapshot',
    id: generateId(),
    timestamp: now(),
    sessionId,
    requestId: generateId(),
    viewId,
    revision: 0,
    ...snapshot,
  };
  expect(decodeTerminalViewFrame(encodeTerminalViewFrame(plain))).toEqual(plain);

  const styled: SessionTerminalStyledSnapshot = {
    type: 'session_terminal_styled_snapshot',
    id: generateId(),
    timestamp: now(),
    sessionId,
    requestId: generateId(),
    viewId,
    revision: 1,
    columns: snapshot.columns,
    rows: snapshot.rows,
    cursor: snapshot.cursor,
    history: screen.historyPosition(),
    lines: picture,
  };
  expect(decodeTerminalViewFrame(encodeTerminalViewFrame(styled))).toEqual(styled);
}

async function feedChunks(screen: BoundedScreen, chunks: readonly Uint8Array[]): Promise<void> {
  // Await idle after each chunk so every split boundary is exercised without hitting queuedOperations.
  for (const chunk of chunks) {
    expect(screen.observe(chunk)).toBe(true);
    await screen.whenIdle();
  }
}

describe('sanitized PTY corpus replay', () => {
  const cleanFixtures = ['claude-tui.capture', 'codex-tui.capture', 'agy-tui.capture'] as const;

  for (const name of cleanFixtures) {
    test(`${name} audits clean and round-trips wire under normal, 1-byte, and random-7 chunkings`, async () => {
      const raw = readFixture(name);
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(64 * 1024);
      const parsed = parsePtyCapture(raw);
      expect(parsed.length).toBeGreaterThan(0);
      const flat = concatBytes(parsed);

      const size = { cols: 80, rows: 24 };
      const chunkings: readonly (readonly Uint8Array[])[] = [
        parsed,
        splitFixed(flat, 1),
        splitRandom(flat, name.length * 997 + 13),
      ];

      for (const chunks of chunkings) {
        const audit = auditTerminalStream(chunks, size);
        expect(audit.unsupportedCounts).toEqual({});
        expect(audit.firstByteOffset).toEqual({});
        expect(audit.totalBytes).toBe(flat.byteLength);

        const screen = new BoundedScreen(size.cols, size.rows);
        try {
          await feedChunks(screen, chunks);
          expect(screen.available).toBe(true);
          expect(screen.unsupportedDetail).toBeUndefined();
          assertNoInvisibleCells(screen);
          assertRoundTripsWire(screen);
        } finally {
          screen.retire();
        }
      }
    });
  }

  test('claude-tui.capture conceals PAD_MASK with spaces and keeps visible output', async () => {
    const chunks = parsePtyCapture(readFixture('claude-tui.capture'));
    const screen = new BoundedScreen(80, 24);
    try {
      await feedChunks(screen, chunks);
      const snapshot = screen.snapshot();
      const picture = screen.picture();
      expect(snapshot?.lines.join('\n')).not.toContain('PAD_MASK');
      expect(picture?.map((row) => row.text).join('\n')).not.toContain('PAD_MASK');
      expect(snapshot?.lines[2]).toBe(`        visible output${' '.repeat(57)}!`);
      expect(snapshot?.lines[3]).toBe('> ready');
    } finally {
      screen.retire();
    }
  });

  test('unicode-edge.capture audits clean and stays available with valid wire frames', async () => {
    const raw = readFixture('unicode-edge.capture');
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(64 * 1024);
    const chunks = parsePtyCapture(raw);
    const audit = auditTerminalStream(chunks, { cols: 80, rows: 24 });

    expect(audit.unsupportedCounts).toEqual({});
    expect(audit.firstByteOffset).toEqual({});
    expect(audit.maxCombiningBytes).toBeLessThanOrEqual(SCREEN_LIMITS.combiningBytes);
    expect(JSON.stringify(audit)).not.toContain('FAKE_BIDI_SENTINEL');

    const screen = new BoundedScreen(80, 24);
    try {
      await feedChunks(screen, chunks);
      expect(screen.available).toBe(true);
      expect(screen.unsupportedDetail).toBeUndefined();
      assertNoInvisibleCells(screen);
      assertRoundTripsWire(screen);
      const snapshot = screen.snapshot();
      const joined = snapshot?.lines.join('\n') ?? '';
      expect(joined).not.toContain('\u200d');
      expect(joined).not.toContain('\ufe0f');
      expect(joined).not.toContain('\u202e');
      expect(joined).toContain('\ufffdFAKE_BIDI_SENTINEL');
    } finally {
      screen.retire();
    }
  });
});

describe('deterministic BoundedScreen fuzzing', () => {
  const validFragments: readonly string[] = [
    'abc',
    '界',
    'e\u0301',
    '☀\ufe0f',
    '👩\u200d💻',
    '\u202eSAFE',
    '\u200b\u00ad\x7f\x01',
    '\u0085\u2028',
    ' ',
    '\r\n',
    '\x1b[0m',
    '\x1b[1;32m',
    '\x1b[2m',
    '\x1b[7m',
    '\x1b[27m',
    '\x1b[8m',
    '\x1b[28m',
    '\x1b[38;5;208m',
    '\x1b[48:5:236m',
    '\x1b[38;2;10;20;30m',
    '\x1b[38:2::40:50:60m',
    '\x1b[4:3m',
    '\x1b[58:2::255:0:0m',
    '\x1b[999C',
    '\x1b[2;3H',
    '\x1b[2K',
    '\x1b[3b',
    '\x1b7',
    '\x1b8',
    '\x1b[s',
    '\x1b[u',
    '\x1b[?1048h',
    '\x1b[?1048l',
    '\x1b[?1049h',
    '\x1b[?1049l',
    '\x1b[?25l',
    '\x1b[?25h',
    '\x1b[?2026h',
    '\x1b[?2026l',
    '\x1b[?2027h',
    '\x1b[?2048h',
    '\x1b[?u',
    '\x1b[>1u',
    '\x1b[<u',
    '\x1b]0;fuzz-title\x07',
    '\x1b]9;4;1;42\x07',
    '\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\',
    '\x1b]110\x07',
    '\x1b]7501;state=ok\x07',
    '\x1b]1337;SetUserVar=k=v\x07',
    '\x1bP+q544e\x1b\\',
    '\x1bP$q m\x1b\\',
    '\x1b_Gi=1,a=q,t=d,f=24;AAAA\x1b\\',
    '\x1b[!p',
  ];

  const invalidFragments: readonly string[] = [
    '\x1b[38;2;0:0;8m',
    '\x1b[4:6m',
    '\x1b[38:2:10:20m',
    '\x1b[38:5:256m',
    '\x1b]1337;File=NOPE\x07',
    '\x1b]abc;NOPE\x07',
    '\x1b]7501;NOPE\x1b[2J',
    '\x1bPqNOPE\x1b\\',
    '\x1bP+xNOPE\x1b\\',
    '\x1b_XNOPE\x1b\\',
    '\x1b[?2028h',
    '\x1b[1000000C',
    '\x1b[241b',
  ];

  test('200 seeded mixed valid/invalid streams never throw, leak invisibles, or emit invalid wire frames', async () => {
    const rand = mulberry32(0x20261231);
    const viewId = b64u(new Uint8Array(16).fill(0x55));
    const sessionId = generateId();

    let plainRoundTrips = 0;
    let styledRoundTrips = 0;
    let retiredCount = 0;

    for (let caseIndex = 0; caseIndex < 200; caseIndex++) {
      const includeInvalid = caseIndex % 3 === 0;
      const parts: string[] = [];
      const count = 4 + Math.floor(rand() * 14);
      for (let i = 0; i < count; i++) {
        if (includeInvalid && rand() < 0.2) {
          parts.push(invalidFragments[Math.floor(rand() * invalidFragments.length)] ?? '');
        } else {
          parts.push(validFragments[Math.floor(rand() * validFragments.length)] ?? '');
        }
      }
      // Close synchronized output on valid cases so we exercise snapshot/picture + wire codecs.
      if (!includeInvalid) parts.push('\x1b[?2026l');
      const payload = encode(parts.join(''));
      const chunks = caseIndex % 2 === 0 ? [payload] : splitRandom(payload, 1000 + caseIndex);

      const report = auditTerminalStream(chunks, { cols: 40, rows: 12 });
      expect(JSON.stringify(report)).not.toContain('NOPE');

      const screen = new BoundedScreen(40, 12);
      try {
        for (const chunk of chunks) {
          if (!screen.observe(chunk)) break;
          await screen.whenIdle();
        }
        if (screen.available) {
          expect(report.unsupportedCounts).toEqual({});
          assertNoInvisibleCells(screen);
          const snapshot = screen.snapshot();
          if (snapshot) {
            const plain: SessionTerminalSnapshot = {
              type: 'session_terminal_snapshot',
              id: generateId(),
              timestamp: now(),
              sessionId,
              requestId: generateId(),
              viewId,
              revision: caseIndex,
              ...snapshot,
            };
            expect(decodeTerminalViewFrame(encodeTerminalViewFrame(plain))).toEqual(plain);
            plainRoundTrips++;
          }
          const picture = screen.picture();
          if (snapshot && picture) {
            const styled: SessionTerminalStyledSnapshot = {
              type: 'session_terminal_styled_snapshot',
              id: generateId(),
              timestamp: now(),
              sessionId,
              requestId: generateId(),
              viewId,
              revision: caseIndex,
              columns: snapshot.columns,
              rows: snapshot.rows,
              cursor: snapshot.cursor,
              history: screen.historyPosition(),
              lines: picture,
            };
            expect(decodeTerminalViewFrame(encodeTerminalViewFrame(styled))).toEqual(styled);
            styledRoundTrips++;
          }
        } else {
          retiredCount++;
          expect(screen.reason).toBe('unsupported_screen');
          expect(screen.unsupportedDetail).toBeDefined();
          expect(Object.hasOwn(report.unsupportedCounts, screen.unsupportedDetail ?? '')).toBe(
            true,
          );
          expect(screen.snapshot()).toBeNull();
          expect(screen.picture()).toBeNull();
        }
      } finally {
        screen.retire();
      }
    }
    expect(plainRoundTrips).toBeGreaterThan(0);
    expect(styledRoundTrips).toBeGreaterThan(0);
    expect(retiredCount).toBeGreaterThan(0);
  }, 5000);
});
