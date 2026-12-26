/** Actual screen primitive -> strict codec/registry only; NOT a host/transport/client feature. */
import { expect, test } from 'bun:test';
import {
  decodeTerminalViewFrame,
  deserialize,
  encodeTerminalViewFrame,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import { b64u } from '../../../shared/src/relay/bytes.ts';
import type { SessionTerminalSnapshot } from '../../../shared/src/terminal-view.ts';
import { BoundedScreen } from '../../src/terminal/screen.ts';

test('real screen redraw/alternate snapshots round-trip through the registered codec', async () => {
  const model = new BoundedScreen(20, 4);
  const viewId = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const sessionId = generateId();
  let revision = 0;
  try {
    for (const [output, firstLine] of [
      ['old\r\x1b[2K界e\u0301', '界e\u0301'],
      ['\x1b[?1049h\x1b[Halternate', 'alternate'],
      ['\x1b[?1049l', '界e\u0301'],
    ]) {
      expect(model.observe(new TextEncoder().encode(output))).toBe(true);
      await model.whenIdle();
      const screen = model.snapshot();
      if (!screen) throw new Error('Owned screen unavailable');
      expect(screen.lines[0]).toBe(firstLine);
      const message: SessionTerminalSnapshot = {
        type: 'session_terminal_snapshot',
        id: generateId(),
        timestamp: now(),
        sessionId,
        requestId: generateId(),
        viewId,
        revision: revision++,
        ...screen,
      };
      expect(deserialize(serialize(message))).toEqual(message);
      expect(Object.isFrozen(screen.lines)).toBe(true);
    }
  } finally {
    model.retire();
  }
});

test('T2 dense 240x60 RGB falls back to default styles with all rows and wide geometry', async () => {
  const model = new BoundedScreen(240, 60);
  const content = `\x1b[38;2;1;2;3m界${'\x1b[38;2;4;5;6mA\x1b[38;2;7;8;9mB'.repeat(119)}`;
  try {
    for (let i = 0; i < 60; i++) {
      expect(model.observe(Buffer.from(content + (i < 59 ? '\r\n' : '')))).toBe(true);
      await model.whenIdle();
    }
    const screen = model.snapshot();
    const lines = model.picture();
    if (!screen || !lines) throw new Error('Missing dense viewport');
    expect(lines).toHaveLength(60);
    const geometry = Buffer.from([0, 64]).toString('base64url');
    for (const line of lines) {
      expect(line).toEqual({ text: `界${'AB'.repeat(119)}`, geometry, palette: '', runs: '' });
    }
    const message = {
      type: 'session_terminal_styled_snapshot',
      id: generateId(),
      timestamp: now(),
      sessionId: generateId(),
      requestId: generateId(),
      viewId: b64u(crypto.getRandomValues(new Uint8Array(16))),
      revision: 0,
      columns: screen.columns,
      rows: screen.rows,
      cursor: screen.cursor,
      history: model.historyPosition(),
      lines,
    } as const;
    expect(message).toMatchObject({ columns: 240, rows: 60 });
    expect(decodeTerminalViewFrame(encodeTerminalViewFrame(message))).toEqual(message);
  } finally {
    model.retire();
  }
});
