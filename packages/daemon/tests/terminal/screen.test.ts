import { fullGC, heapStats } from 'bun:jsc';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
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
import { bundledPackages } from '../../../../scripts/third-party-notices';
import { b64u } from '../../../shared/src/relay/bytes.ts';
import { BoundedScreen, SCREEN_LIMITS, unicodeV6Width } from '../../src/terminal/screen';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
async function write(model: BoundedScreen, text: string): Promise<void> {
  expect(model.observe(encode(text))).toBe(true);
  await model.whenIdle();
}

describe('bounded read-only terminal screen (#1608)', () => {
  test('owns queued bytes, applies redraws and exposes one immutable current snapshot', async () => {
    const model = new BoundedScreen(20, 4);
    try {
      const original = encode('ABCDE\r\x1b[2Kowned');
      expect(model.observe(original)).toBe(true);
      original.fill(88);
      await model.whenIdle();
      const snapshot = model.snapshot();
      expect(snapshot?.lines[0]).toBe('owned');
      expect(snapshot?.cursor).toEqual({ row: 0, column: 5 });
      expect(model.snapshot()).toBe(snapshot);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot?.lines)).toBe(true);
      await write(model, '\x1b[?1049h\x1b[Halternate');
      expect(model.snapshot()?.lines[0]).toBe('alternate');
      await write(model, '\x1b[?1049l');
      expect(model.snapshot()?.lines[0]).toBe('owned');
      expect(model.snapshot()).not.toBe(snapshot);
    } finally {
      model.retire();
    }
  });

  test('supports split UTF-8, cursor restore, and complete synchronized draws', async () => {
    const model = new BoundedScreen(20, 4);
    try {
      for (const byte of encode('界e\u0301')) {
        expect(model.observe(new Uint8Array([byte]))).toBe(true);
        await model.whenIdle();
      }
      expect(model.snapshot()?.lines[0]).toBe('界e\u0301');
      expect(model.snapshot()?.cursor?.column).toBe(3);
      await write(model, '\x1b[2K\rabc\x1b[sXX\x1b[uZ');
      expect(model.snapshot()?.lines[0]).toBe('abcZX');
      await write(model, '\x1b[?2026h\rnew');
      expect(model.snapshot()).toBeNull();
      await write(model, '\x1b[?2026l\x1b[?25l');
      expect(model.snapshot()?.lines[0]).toBe('newZX');
      expect(model.snapshot()?.cursor).toBeNull();
    } finally {
      model.retire();
    }
  });

  test('bounds queued bytes and operations before copying, including in-flight input', async () => {
    const model = new BoundedScreen(240, 60);
    for (let index = 0; index < 8; index++) {
      expect(model.observe(encode('x'.repeat(8192)))).toBe(true);
    }
    expect(model.pending).toEqual({ bytes: 65536, operations: 8 });
    expect(model.observe(encode('x'))).toBe(false);
    await model.whenIdle();
    expect(model.reason).toBe('backpressure');
    expect(model.pending).toEqual({ bytes: 0, operations: 0 });
    expect(model.snapshot()).toBeNull();
  });

  test('drains output admitted immediately after a synchronous resize', async () => {
    const model = new BoundedScreen(20, 4);
    try {
      expect(model.resize(30, 6)).toBe(true);
      expect(model.observe(encode('new'))).toBe(true);
      await model.whenIdle();
      expect(model.pending).toEqual({ bytes: 0, operations: 0 });
      expect(model.snapshot()?.lines[0]).toBe('new');
    } finally {
      model.retire();
    }
  });

  test('normalizes cursor and synchronized-output modes consistently', async () => {
    const model = new BoundedScreen(20, 4);
    try {
      await write(model, 'old\x1b[?025l');
      expect(model.snapshot()?.cursor).toBeNull();
      await write(model, '\x1b[?02026h\rnew');
      expect(model.snapshot()).toBeNull();
      await write(model, '\x1b[?02026l\x1b[?025h');
      expect(model.snapshot()?.lines[0]).toBe('new');
      expect(model.snapshot()?.cursor).toEqual({ row: 0, column: 3 });
    } finally {
      model.retire();
    }
  });

  test('strips split Antigravity OSC 7501 reports before xterm', async () => {
    const model = new BoundedScreen(40, 4);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    let delivered = 0;
    terminal.parser.registerOscHandler(7501, () => {
      delivered++;
      return true;
    });
    try {
      await write(model, 'left\x1b]75');
      expect(model.snapshot()).toBeNull();
      await write(model, '01;private state\x07\x1b]7501;more private state\x1b');
      expect(model.snapshot()).toBeNull();
      await write(model, '\\right');
      expect(model.snapshot()?.lines[0]).toBe('leftright');
      expect(delivered).toBe(0);
    } finally {
      model.retire();
    }
  });

  test('discards split Kitty graphics queries and commands without writing them to xterm', async () => {
    const model = new BoundedScreen(40, 4);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    const writeToTerminal = terminal.write.bind(terminal);
    const writes: (string | Uint8Array)[] = [];
    terminal.write = (data, callback) => {
      writes.push(data);
      writeToTerminal(data, callback);
    };
    try {
      for (const chunk of ['left\x1b', '_', 'Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b']) {
        await write(model, chunk);
        expect(model.snapshot()).toBeNull();
      }
      // A payload plus ST can fill the entire ignored-metadata byte budget.
      const payload = 'A'.repeat(SCREEN_LIMITS.ignoredOscBytes - 2);
      await write(model, `\\\x1b_G${payload}\x1b\\right`);
      expect(model.snapshot()?.lines[0]).toBe('leftright');
      expect(writes).toEqual(['left', 'right']);
    } finally {
      model.retire();
    }
  });

  test.each([
    ['Kitty push', '>1', 'u'],
    ['Kitty push with disambiguation and alternate keys', '>5', 'u'],
    ['Kitty pop', '<', 'u'],
    ['Kitty pop one level', '<1', 'u'],
    ['Kitty query', '?', 'u'],
    ['Kitty set flags', '=5', 'u'],
    ['Kitty set flags with mode', '=5;2', 'u'],
    ['modifyOtherKeys query', '>4', 'm'],
    ['modifyOtherKeys reset', '>4;0', 'm'],
    ['modifyOtherKeys enable', '>4;2', 'm'],
    ['synchronized-output query', '?2026$', 'p'],
    ['grapheme mode query', '?2027$', 'p'],
    ['alternate scroll query', '?1007$', 'p'],
    ['ANSI mode query', '8$', 'p'],
    ['default tab stops', '?5', 'W'],
    ['alternate scroll off', '?1007', 'l'],
    ['alternate scroll on', '?1007', 'h'],
    ['grapheme mode on', '?2027', 'h'],
    ['grapheme mode off', '?2027', 'l'],
    ['color scheme notifications on', '?2031', 'h'],
    ['in-band resize notifications on', '?2048', 'h'],
    ['in-band resize notifications off', '?2048', 'l'],
    ['auto-repeat DEC mode 8 on', '?8', 'h'],
    ['X10 mouse DEC mode 9 on', '?9', 'h'],
    ['hilite mouse DEC mode 1001 on', '?1001', 'h'],
    ['SGR-pixels mouse DEC mode 1016 on', '?1016', 'h'],
    ['meta sends escape DEC mode 1036 on', '?1036', 'h'],
    ['alt sends escape DEC mode 1039 off', '?1039', 'l'],
    ['application escape DEC mode 7727 on', '?7727', 'h'],
    ['XTSMGRAPHICS query', '?2;1;0', 'S'],
    ['XTSAVE non-display mode', '?1000', 's'],
    ['XTRESTORE non-display modes', '?1000;2004;1016', 'r'],
  ])('strips %s before xterm can process or reply', async (_, parameters, final) => {
    const model = new BoundedScreen(40, 4);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    let delivered = 0;
    let replies = 0;
    const prefix = /^[?<=>]/u.test(parameters) ? parameters[0] : undefined;
    const intermediates = parameters.endsWith('$') ? '$' : undefined;
    terminal.parser.registerCsiHandler(
      { ...(prefix && { prefix }), ...(intermediates && { intermediates }), final },
      () => {
        delivered++;
        return false;
      },
    );
    terminal.onData(() => replies++);
    try {
      await write(model, `x\x1b[${parameters}`);
      expect(model.snapshot()).toBeNull();
      await write(model, `${final}\tx`);
      expect(model.snapshot()?.lines[0]).toBe('x       x');
      expect(delivered).toBe(0);
      expect(replies).toBe(0);
    } finally {
      model.retire();
    }
  });

  test('keeps display modes in a list with input-only private modes', async () => {
    const model = new BoundedScreen(40, 4);
    try {
      await write(model, 'normal\x1b[?1007;1049;2031;2027;25l\x1b[?2048;1049h\x1b[Halt');
      expect(model.snapshot()?.lines[0]).toBe('alt');
      expect(model.snapshot()?.cursor).toBeNull();
      await write(model, '\x1b[?2027;1049l\x1b[?2048;25h');
      expect(model.snapshot()?.lines[0]).toBe('normal');
      expect(model.snapshot()?.cursor).not.toBeNull();
    } finally {
      model.retire();
    }
  });

  test('reports the rejection without including PTY text or OSC payloads', async () => {
    const model = new BoundedScreen(40, 4);
    await write(model, 'private screen text\x1b]7501;private state\x1b[2J');
    expect(model.reason).toBe('unsupported_screen');
    expect(model.unsupportedDetail).toBe('invalid OSC terminator');
    model.retire();
    expect(model.unsupportedDetail).toBe('invalid OSC terminator');
  });

  test.each([
    ['ambiguous color that enables concealment', '\x1b[38;2;0:0;8mhidden'],
    ['malformed colon underline style', '\x1b[4:6mhidden'],
    ['empty colon underline style', '\x1b[4:mhidden'],
    ['truncated colon RGB color', '\x1b[38:2:10:20mhidden'],
    ['truncated colon RGB with empty colorspace', '\x1b[38:2::10:20mhidden'],
    ['out-of-range colon RGB channel', '\x1b[38:2::10:20:256mhidden'],
    ['empty colon RGB channel', '\x1b[38:2::10::30mhidden'],
    ['out-of-range colon 256 color', '\x1b[38:5:256mhidden'],
    ['empty semicolon RGB channel', '\x1b[38;2;10;;30mhidden'],
    ['colon inside semicolon RGB operand', '\x1b[38;2;0:0;1;2mhidden'],
    ['unsupported colon subparameter on reset', '\x1b[0:0mhidden'],
    [
      'expanded colon truecolor exceeding 32 params',
      `\x1b[${Array(7).fill('38:2:1:2:3').join(';')}m`,
    ],
    [
      'expanded colon 256-color exceeding 32 params',
      `\x1b[${Array(11).fill('38:5:42').join(';')}m`,
    ],
    ['graphics', '\x1bPqgraphic\x1b\\'],
    ['unknown DCS + selector', '\x1bP+x123\x1b\\'],
    ['unknown DCS $ selector', '\x1bP$x123\x1b\\'],
    ['DCS terminated by BEL', '\x1bP+q544e\x07'],
    ['DCS with C0 in payload', '\x1bP+q54\x184e\x1b\\'],
    ['DCS with invalid terminator', '\x1bP+q544e\x1b[Hvisible'],
    ['oversized DCS payload', `\x1bP+q${'a'.repeat(SCREEN_LIMITS.ignoredOscBytes)}\x1b\\`],
    ['unknown APC', '\x1b_Xpayload\x1b\\'],
    ['Kitty graphics terminated by BEL', '\x1b_Ga=q;AAAA\x07'],
    ['Kitty graphics with C0 in its payload', '\x1b_Ga=q;AAA\x18A\x1b\\'],
    ['Kitty graphics with a bare C1 terminator', '\x1b_Ga=q;AAAA\u009c'],
    ['Kitty graphics with an invalid terminator', '\x1b_Ga=q;AAAA\x1b[Hvisible'],
    [
      'oversized Kitty graphics payload',
      `\x1b_G${'é'.repeat(SCREEN_LIMITS.ignoredOscBytes / 2)}\x1b\\`,
    ],
    ['OSC graphics', '\x1b]1337;File=owned\x07'],
    ['leading-zero OSC 1337 graphics', '\x1b]01337;File=owned\x07'],
    ['cancelled OSC', '\x1b]0;title\x18visible'],
    ['malformed OSC terminator', '\x1b]0;title\x1b[Hvisible'],
    ['malformed valueless OSC terminator', '\x1b]110\x1b[Hvisible'],
    ['bare C1 terminator in an Antigravity report', '\x1b]7501;payload\u009cvisible\x07'],
    ['non-numeric OSC selector', '\x1b]abc;payload\x07'],
    ['overlong OSC selector', '\x1b]123456;payload\x07'],
    ['empty OSC selector', '\x1b]\x07'],
    ['oversized Antigravity report', `\x1b]7501;${'a'.repeat(SCREEN_LIMITS.ignoredOscBytes)}\x07`],
    ['oversized generic OSC report', `\x1b]99;${'a'.repeat(SCREEN_LIMITS.ignoredOscBytes)}\x07`],
    ['oversized Kitty control', `\x1b[>${'1'.repeat(128)}u`],
    ['invalid Kitty operation', '\x1b[=5;8u'],
    ['unrecognized SGR prefix', '\x1b[>4;8mhidden'],
    ['invalid mode query syntax', '\x1b[?2026;8$p'],
    ['display-mode XTSAVE', '\x1b[?25s'],
    ['mixed display-mode XTSAVE', '\x1b[?1000;25s'],
    ['display-mode XTRESTORE', '\x1b[?1049r'],
    ['empty XTSAVE', '\x1b[?s'],
    ['empty XTRESTORE', '\x1b[?r'],
    ['oversized XTSAVE mode list', `\x1b[?${Array(33).fill('8').join(';')}s`],
    ['oversized XTRESTORE mode list', `\x1b[?${Array(33).fill('8').join(';')}r`],
    ['unsupported display mode', '\x1b[?2028h'],
    ['unsupported mode mixed with host modes', '\x1b[?2027;2048;69h'],
    ['non-private grapheme mode on', '\x1b[2027h'],
    ['non-private grapheme mode off', '\x1b[2027l'],
    ['non-private resize mode on', '\x1b[2048h'],
    ['non-private resize mode off', '\x1b[2048l'],
    ['tab reset after custom stop', '\x1b[5G\x1bH\x1b[?5W'],
    ['tab reset after clearing stops', '\x1b[3g\x1b[?5W'],
    ['oversized control', `\x1b[${'1;'.repeat(80)}H`],
    ['oversized cursor clamp parameter', '\x1b[1000000C'],
    ['oversized repeat parameter', '\x1b[241b'],
    ['oversized edit parameter', '\x1b[241@'],
    ['oversized scroll parameter', '\x1b[241S'],
    ['repeated alternate-mode work', `\x1b[?${'1049;'.repeat(8)}1049h`],
    ['amplified full-screen clears', '\x1b[2J'.repeat(64)],
    ['oversized metadata', `\x1b]0;${'a'.repeat(16385)}\x07`],
    ['visible text quota', '\ue000'.repeat(12000)],
  ])('retires the observer for %s without returning a partial screen', async (_name, text) => {
    const model = new BoundedScreen(240, 60);
    model.observe(encode(text));
    await model.whenIdle();
    expect(model.available).toBe(false);
    expect(model.snapshot()).toBeNull();
    expect(model.observe(encode('new input'))).toBe(false);
  });

  test('discards bounded clipboard/link/title metadata and ordinary attributes', async () => {
    const model = new BoundedScreen(40, 4);
    try {
      await write(model, '\x1b]52;c;YWJj\x07\x1b]8;;https://owned.invalid\x1b\\');
      await write(model, '\x1b[38;5;8ma\x1b[38;2;0;0;8mb\x1b[0m');
      expect(model.snapshot()?.lines[0]).toBe('ab');
    } finally {
      model.retire();
    }
  });

  test('rejects invalid geometry and malformed UTF-8, and resolves retirement while parsing', async () => {
    // The pinned emulator clamps one column to two; do not misreport that screen.
    expect(new BoundedScreen(1, 1).available).toBe(false);
    expect(new BoundedScreen(241, 60).available).toBe(false);
    const malformed = new BoundedScreen(40, 4);
    malformed.observe(new Uint8Array([0xc0, 0xaf]));
    await malformed.whenIdle();
    expect(malformed.snapshot()).toBeNull();
    const active = new BoundedScreen(240, 60);
    active.observe(encode('x'.repeat(65536)));
    active.retire();
    await active.whenIdle();
    expect(active.pending).toEqual({ bytes: 0, operations: 0 });
    expect(active.snapshot()).toBeNull();
  });

  test('a bundle of the actual screen includes the exact pinned upstream license', async () => {
    const root = resolve(import.meta.dir, '../../../..');
    const packages = await bundledPackages('packages/daemon/src/terminal/screen.ts', root);
    const xterm = packages.find((entry) => entry.name === '@xterm/headless');
    expect(xterm?.version).toBe('6.0.0');
    expect(xterm?.license).toBe('MIT');
    // Bun may install the patched package in the daemon workspace, not root.
    // Pin the upstream notice itself rather than assuming a hoisting layout.
    expect(
      createHash('sha256')
        .update(xterm?.licenseText ?? '')
        .digest('hex'),
    ).toBe('3474bccef5e42b233c8241e6b4fc2b78555f8a775a9e5a84d0d4b1cf724b20d9');
  });
});

test('T2 keeps SGR colors, resets, inverse and emulator columns', async () => {
  const model = new BoundedScreen(8, 2);
  try {
    await write(model, '\x1b[31;48;5;196;7m界\x1b[27;38;2;1;2;3me\u0301\x1b[0m㊙\x1b[1;2H');
    const picture = model.picture();
    const row = picture?.[0];
    expect(row?.text).toBe('界e\u0301㊙');
    expect([...Buffer.from(row?.geometry ?? '', 'base64url')]).toEqual([0, 64, 2, 1, 3, 64]);
    const palette = Buffer.from(row?.palette ?? '', 'base64url');
    expect([0, 4, 8].map((offset) => palette.readUInt32LE(offset))).toEqual([
      2,
      197,
      0x010203 + 257,
    ]);
    const runs = Buffer.from(row?.runs ?? '', 'base64url');
    expect([0, 4, 8].map((offset) => runs.readUInt32LE(offset))).toEqual([
      (1 << 8) | (2 << 17) | (1 << 26),
      2 | (3 << 8) | (2 << 17),
      3,
    ]);
    expect(model.snapshot()?.cursor).toEqual({ row: 0, column: 1 });
    await write(model, '\x1b[2;7H界');
    expect(model.picture()?.[1]?.geometry).toBe(Buffer.from([6, 64]).toString('base64url'));
  } finally {
    model.retire();
  }
});

test('T2 retains only normal scroll-off rows with stable positions and bounded eviction', async () => {
  const model = new BoundedScreen(20, 3);
  try {
    for (let i = 0; i < 126; i++) await write(model, `row ${i}\r\n`);
    const position = model.historyPosition();
    const expected = model.page(position);
    expect(expected?.lines.map((row) => row.text)).toEqual(
      Array.from({ length: 30 }, (_, index) => `row ${94 + index}`),
    );
    await write(model, '\x1b[?1049h\x1b[HALT\r\nALT\r\nALT\r\nALT\r\n\x1b[?1049l');
    expect(model.page(position)).toEqual(expected);
    await write(model, 'next\r\n');
    expect(model.page(position)).toEqual(expected);
    const oldest = model.page({ ...position, before: 10 });
    expect(oldest?.lines[0]?.text).toBe('row 5');
    expect(oldest?.expired).toBe(true);
    await write(model, '\x1b[3J');
    expect(model.page(position)).toMatchObject({ expired: true, lines: [] });
    expect(model.historyPosition().before).toBe(0);
    await write(model, 'new\r\n');
    const reflowed = model.historyPosition();
    expect(model.resize(19, 2)).toBe(true);
    await model.whenIdle();
    expect(model.page(reflowed)).toMatchObject({ expired: true, lines: [] });
    await write(model, 'new\r\n');
    const reset = model.historyPosition();
    await write(model, '\x1bc');
    expect(model.page(reset)).toMatchObject({ expired: true, lines: [] });
    await write(model, '\x1bPqgraphic\x1b\\');
    expect(model.page(model.historyPosition())).toBeNull();
  } finally {
    model.retire();
  }
});

describe('T1 SGR conceal redaction, colon SGR, cursor clamp, and bounded OSC/DCS', () => {
  test('unicodeV6Width matches @xterm/headless 6.0.0 cell widths on representative scalars', async () => {
    const model = new BoundedScreen(20, 2);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    try {
      const samples = [
        'A',
        'é',
        '\u0301',
        '\u1100',
        '\u115f',
        '\u1160',
        '\u1161',
        '\u11ff',
        '\u2329',
        '\u232a',
        '\u302a',
        '\u3099',
        '\u303f',
        '界',
        '㊙',
        '\uf900',
        '\ufaff',
        '\ufe10',
        '\ufe19',
        '\ufe30',
        '\ufe6f',
        '\uff00',
        'Ａ',
        '\uff60',
        '\uffe0',
        '\uffe6',
        '\u{10A01}',
        '\u{1D167}',
        '\u{E0100}',
        '𠀀',
        '\u{30000}',
        '\u{3FFFD}',
      ];
      for (const ch of samples) {
        const cp = ch.codePointAt(0) ?? 0;
        const expected = unicodeV6Width(cp);
        await write(model, `\x1b[2J\x1b[H${expected === 0 ? `a${ch}` : ch}`);
        const line = terminal.buffer.active.getLine(0);
        const cell = line?.getCell(0);
        if (expected === 0) {
          expect(cell?.getWidth()).toBe(1);
          expect(cell?.getChars()).toBe(`a${ch}`);
          expect(model.snapshot()?.cursor?.column).toBe(1);
        } else {
          expect(cell?.getWidth()).toBe(expected);
          expect(model.snapshot()?.cursor?.column).toBe(expected);
        }
      }
    } finally {
      model.retire();
    }
  });

  test('redacts SGR conceal to exact-width spaces with zero hidden bytes in xterm or outputs', async () => {
    const model = new BoundedScreen(40, 3);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    const writeToTerminal = terminal.write.bind(terminal);
    const writes: (string | Uint8Array)[] = [];
    terminal.write = (data, callback) => {
      writes.push(data);
      writeToTerminal(data, callback);
    };
    try {
      await write(model, '\x1b[8mhidden');
      expect(model.available).toBe(true);
      expect(model.snapshot()?.cursor).toEqual({ row: 0, column: 6 });
      expect(terminal.buffer.active.getLine(0)?.translateToString(false).slice(0, 6)).toBe(
        '      ',
      );
      expect(model.snapshot()?.lines[0]).toBe('      ');
      expect(model.picture()?.[0]?.text).toBe('');

      await write(model, '\r\n\x1b[8msecret\x1b[28mvisible\r\n\x1b[0;8msecret\x1b[mvisible');
      expect(model.snapshot()?.lines[1]).toBe('      visible');
      expect(model.snapshot()?.lines[2]).toBe('      visible');
      expect(model.picture()?.[1]?.text).toBe('      visible');
      expect(model.picture()?.[2]?.text).toBe('      visible');

      // Compound SGR processed left-to-right; SGR 8 never reaches xterm.
      await write(model, '\r\n\x1b[31;8mTOPSECRET\x1b[8;0mOK\x1b[8;28mEND');
      expect(model.snapshot()?.lines[2]).toBe('         OKEND');
      // First line scrolled into history must also contain zero hidden characters.
      const historyPage = model.page(model.historyPosition());
      expect(historyPage?.lines).toHaveLength(1);
      expect(historyPage?.lines[0]?.text).toBe('');
      const allWrites = writes.map(String).join('');
      expect(allWrites).not.toContain('hidden');
      expect(allWrites).not.toContain('secret');
      expect(allWrites).not.toContain('TOPSECRET');
      expect(allWrites).not.toContain('\x1b[8m');
      for (let row = 0; row < terminal.buffer.normal.length; row++) {
        const text = terminal.buffer.normal.getLine(row)?.translateToString(false) ?? '';
        expect(text).not.toContain('hidden');
        expect(text).not.toContain('secret');
        expect(text).not.toContain('TOPSECRET');
      }
    } finally {
      model.retire();
    }
  });

  test('redacts wide CJK, combining marks, and CSI REP under conceal without leaking or charging combiningBytes', async () => {
    const model = new BoundedScreen(40, 4);
    try {
      await write(model, '\x1b[8m界e\u0301秘\x1b[28mX');
      expect(model.snapshot()?.lines[0]).toBe('     X');
      expect(model.picture()?.[0]?.text).toBe('     X');
      expect(Reflect.get(model, 'combiningBytes')).toBe(0);

      // REP while concealed space-substitutes and never repeats hidden or pre-conceal chars.
      await write(model, '\r\n\x1b[8mQ\x1b[3b\x1b[28mV');
      expect(model.snapshot()?.lines[1]).toBe('    V');
      await write(model, '\r\nA\x1b[8m\x1b[3b\x1b[28mV');
      expect(model.snapshot()?.lines[2]).toBe('A   V');
      // REP after SGR 8 was active/stripped since the last non-concealed char is suppressed.
      await write(model, '\r\nA\x1b[8;28m\x1b[3bZ');
      expect(model.snapshot()?.lines[3]).toBe('AZ');
      // Scroll concealed lines into history and verify zero hidden letters in page().
      await write(model, '\r\nB\x1b[2b\r\nC');
      expect(model.snapshot()?.lines[2]).toBe('BBB');
      expect(model.snapshot()?.lines[3]).toBe('C');
      const page = model.page(model.historyPosition());
      expect(page?.lines.map((line) => line.text)).toEqual(['     X', '    V']);
    } finally {
      model.retire();
    }
  });

  test('tracks conceal state across ?1048h/l, ?1049h/l, ESC 7/8, CSI s/u, DECSTR, and RIS', async () => {
    const model = new BoundedScreen(40, 4);
    try {
      // ?1048h/l saves and restores cursor and conceal in the active buffer.
      await write(model, 'A\x1b[8m\x1b[?1048h\x1b[28mX\x1b[?1048lsecret\x1b[28mB');
      expect(model.snapshot()?.lines[0]).toBe('A      B');

      // ESC 7/8 and CSI s/u save and restore conceal in the active buffer.
      await write(model, '\x1b[2J\x1b[H\x1b[8m\x1b7\x1b[28mC\x1b8hid\x1b[28mD');
      expect(model.snapshot()?.lines[0]).toBe('   D');
      await write(model, '\x1b[2J\x1b[H\x1b[8m\x1b[s\x1b[28mE\x1b[uhid\x1b[28mF');
      expect(model.snapshot()?.lines[0]).toBe('   F');

      // ?1049h saves normal conceal before switching to alt; DECSTR on alt resets only alt slot;
      // ?1049l returns to normal and restores the saved normal conceal state.
      await write(
        model,
        '\x1b[2J\x1b[H\x1b[8m\x1b[?1049h\x1b[H\x1b[?1048h\x1b[!pALT\x1b[?1048l\x1b[4GOK',
      );
      expect(model.snapshot()?.lines[0]).toBe('ALTOK');
      await write(model, '\x1b[?1049lhidden\x1b[28mBACK');
      expect(model.snapshot()?.lines[0]).toBe('      BACK');

      // Left-to-right DEC private modes: ?1047;1048h switches to alt first, then saves into alt slot.
      await write(
        model,
        '\x1b[2J\x1b[H\x1b[28m\x1b[?1048h\x1b[8m\x1b[?1047;1048h\x1b[28m\x1b[?1048lXX\x1b[28mY',
      );
      expect(model.snapshot()?.lines[0]).toBe('  Y');
      // Normal saved slot was false; returning via ?1049l restores false.
      await write(model, '\x1b[?1049lVIS');
      expect(model.snapshot()?.lines[0]).toBe('VIS');

      // DECSTR on normal clears savedConcealedNormal while preserving savedConcealedAlternate.
      await write(
        model,
        '\x1b[2J\x1b[H\x1b[?1047h\x1b[8m\x1b[?1048h\x1b[?1047l\x1b[?1048h\x1b[!p\x1b[?1048lNORM',
      );
      expect(model.snapshot()?.lines[0]).toBe('NORM');
      await write(model, '\x1b[?1047h\x1b[H\x1b[?1048lhid\x1b[28mOK');
      expect(model.snapshot()?.lines[0]).toBe('   OK');
      await write(model, '\x1b[?1047l');

      // RIS (ESC c) resets activeBuffer to normal, concealed to false, and both saved slots.
      await write(model, '\x1b[8m\x1b[?1049h\x1b[?1048h\x1bc\x1b[?1048lPLAIN\x1b8\x1b[6GCLEAR');
      expect(model.snapshot()?.lines[0]).toBe('PLAINCLEAR');
      await write(model, '\x1b[?1047h\x1b[?1048lALTPLAIN');
      expect(model.snapshot()?.lines[0]).toBe('ALTPLAIN');
    } finally {
      model.retire();
    }
  });

  test('normalizes valid colon SGR subparameters and drops underline styles/colors', async () => {
    const model = new BoundedScreen(20, 2);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    const writeToTerminal = terminal.write.bind(terminal);
    const writes: string[] = [];
    terminal.write = (data, callback) => {
      writes.push(String(data));
      writeToTerminal(data, callback);
    };
    try {
      await write(
        model,
        '\x1b[4:3mA\x1b[38:2::10:20:30mB\x1b[48:5:42mC\x1b[58:2::255:0:0mD\x1b[38:2:1:4:5:6mE\x1b[38:2:11:22:33mF\x1b[0m',
      );
      const row = model.picture()?.[0];
      expect(row?.text).toBe('ABCDEF');
      const palette = Buffer.from(row?.palette ?? '', 'base64url');
      const colors = Array.from({ length: palette.length / 4 }, (_, i) =>
        palette.readUInt32LE(i * 4),
      );
      expect(colors).toContain(0x0a141e + 257);
      expect(colors).toContain(42 + 1);
      expect(colors).toContain(0x040506 + 257);
      expect(colors).toContain(0x0b1621 + 257);
      const forwarded = writes.join('');
      expect(forwarded).not.toContain('4:3');
      expect(forwarded).not.toContain('58');
      expect(forwarded).not.toContain(':');
      expect(forwarded).toContain('\x1b[38;2;11;22;33m');
    } finally {
      model.retire();
    }
  });

  test('clamps O(1) cursor-positioning CSI counts to SCREEN_LIMITS bounds', async () => {
    const model = new BoundedScreen(20, 4);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    const writeToTerminal = terminal.write.bind(terminal);
    const writes: string[] = [];
    terminal.write = (data, callback) => {
      writes.push(String(data));
      writeToTerminal(data, callback);
    };
    try {
      await write(model, 'A\x1b[999999CB');
      expect(model.snapshot()?.lines[0]).toBe(`A${' '.repeat(18)}B`);
      await write(model, '\x1b[999;999HZ');
      expect(model.snapshot()?.lines[3]).toBe(`${' '.repeat(19)}Z`);
      await write(model, '\x1b[1000D\x1b[999A!');
      expect(model.snapshot()?.lines[0]).toBe(`!${' '.repeat(18)}B`);
      await write(model, '\x1b[999B\x1b[999G@');
      expect(model.snapshot()?.lines[3]).toBe(`${' '.repeat(19)}@`);
      await write(model, '\x1b[999999;999999f#\x1b[999999d$\x1b[999999E%\x1b[999999F^');
      expect(model.snapshot()?.lines[0]).toBe(`^${' '.repeat(18)}B`);
      expect(model.snapshot()?.lines[3]).toBe(`%${' '.repeat(18)}$`);
      const forwarded = writes.join('');
      expect(forwarded).toContain('\x1b[240C');
      expect(forwarded).toContain('\x1b[60;240H');
      expect(forwarded).toContain('\x1b[240D');
      expect(forwarded).toContain('\x1b[60A');
      expect(forwarded).toContain('\x1b[60B');
      expect(forwarded).toContain('\x1b[240G');
      expect(forwarded).toContain('\x1b[60;240f');
      expect(forwarded).toContain('\x1b[60d');
      expect(forwarded).toContain('\x1b[60E');
      expect(forwarded).toContain('\x1b[60F');
    } finally {
      model.retire();
    }
  });

  test('discards valid non-display OSCs and split-chunk DCS queries without forwarding to xterm', async () => {
    const model = new BoundedScreen(40, 4);
    const terminal = Reflect.get(model, 'terminal') as Terminal;
    const writeToTerminal = terminal.write.bind(terminal);
    const writes: (string | Uint8Array)[] = [];
    terminal.write = (data, callback) => {
      writes.push(data);
      writeToTerminal(data, callback);
    };
    try {
      // Split-chunk valueless OSC terminated by ST (ESC \ split right after osc-code).
      await write(model, 'L\x1b]110\x1b');
      expect(model.snapshot()).toBeNull();
      await write(model, '\\\x1b]110\x07\x1b]99;i=1:d=0;hi\x1b\\\x1b]7502;ok\x07\x1b]12345;ok\x07');
      await write(model, '\x1b]1337;SetUserVar=a=1\x07\x1b]1337;CurrentDir=/tmp\x07');
      // Split-chunk DCS XTGETTCAP (+q) and DECRQSS ($q).
      await write(model, '\x1bP+');
      expect(model.snapshot()).toBeNull();
      await write(model, 'q544e\x1b');
      expect(model.snapshot()).toBeNull();
      await write(model, '\\\x1bP$');
      expect(model.snapshot()).toBeNull();
      await write(model, 'q m\x1b\\R');
      expect(model.snapshot()?.lines[0]).toBe('LR');
      expect(writes).toEqual(['L', 'R']);
    } finally {
      model.retire();
    }
  });

  test('rejects split-chunk OSC 1337 File= inline image draw', async () => {
    const model = new BoundedScreen(40, 4);
    await write(model, 'ok\x1b]1337;Fi');
    expect(model.available).toBe(true);
    await write(model, 'le=owned\x07');
    expect(model.available).toBe(false);
    expect(model.reason).toBe('unsupported_screen');
    expect(model.unsupportedDetail).toBe('unsupported OSC 1337 File');
  });
});

test.each([
  ['alternate-screen scrollback erase', '\x1b[?1049h\x1b[3J\x1b[?1049l'],
  ['DECSTR', '\x1b[!p'],
])('T2 %s starts fresh without recopying the last normal scroll-off', async (_, reset) => {
  const model = new BoundedScreen(20, 3);
  try {
    await write(model, 'erased\r\nsecond\r\nthird\r\nfourth');
    const old = model.historyPosition();
    expect(model.page(old)?.lines.map((line) => line.text)).toEqual(['erased']);
    await write(model, reset);
    expect(model.page(old)).toMatchObject({ expired: true, lines: [] });
    expect(model.historyPosition()).toEqual({ generation: old.generation + 1, before: 0 });
    await write(model, '\x1b[3;1H\r\nfifth');
    expect(model.page(model.historyPosition())?.lines.map((line) => line.text)).toEqual(['second']);
  } finally {
    model.retire();
  }
});

test('T2 scrolling inside a partial region cannot add to normal history', async () => {
  const model = new BoundedScreen(20, 5);
  try {
    await write(model, 'history\r\none\r\ntwo\r\nthree\r\nfour\r\nfive');
    const before = model.historyPosition();
    await write(model, '\x1b[2;4r\x1b[4;1H\r\nnew');
    expect(model.snapshot()?.lines).toEqual(['one', 'three', 'four', 'new', 'five']);
    expect(model.historyPosition()).toEqual(before);
    expect(model.page(before)?.lines.map((line) => line.text)).toEqual(['history']);
  } finally {
    model.retire();
  }
});

const denseHistoryRow = Array.from(
  { length: 240 },
  (_, index) => `\x1b[38;2;${index};25;17;48;2;99;${index};56mX`,
).join('');
const alternatingRow =
  '\x1b[38;2;255;25;17;48;2;99;33;56mA\x1b[38;2;1;45;97;48;2;25;255;33mB'.repeat(120);

async function fillDenseHistory(model: BoundedScreen): Promise<void> {
  for (let i = 0; i < 180; i++) await write(model, `${denseHistoryRow}\r\n`);
}

test('T2 history evicts at 128 KiB before 120 rows and pages below the 30-row limit', async () => {
  const model = new BoundedScreen(240, 60);
  try {
    await fillDenseHistory(model);
    const head = model.historyPosition();
    const page = model.page(head);
    if (!page || !page.lines.length) throw new Error('Missing dense page');
    const rowBytes = Buffer.byteLength(JSON.stringify(page.lines[0]));
    const capacity = Math.floor(SCREEN_LIMITS.historyBytes / (rowBytes + 192));
    expect(head.before).toBeGreaterThanOrEqual(120);
    expect(capacity).toBeLessThan(120);
    expect(page.lines).toHaveLength(Math.floor((SCREEN_LIMITS.frameBytes - 1025) / (rowBytes + 1)));
    expect(page.lines.length).toBeLessThan(30);
    expect(page.earlier).toBe(true);
    const edge = model.page({ ...head, before: head.before - capacity + 1 });
    expect(edge).toMatchObject({ expired: true, earlier: false, start: head.before - capacity });
    expect(edge?.lines).toHaveLength(1);
    expect(model.page({ ...head, before: head.before - capacity })?.lines).toEqual([]);
  } finally {
    model.retire();
  }
});

test('ADR 0046 T2 retained primitive fits 1 MiB with full viewport, history and ingress', async () => {
  const heap = () => {
    fullGC();
    fullGC();
    return heapStats().heapSize;
  };
  const queue = encode('P'.repeat(8192));
  async function exercise(measured: boolean): Promise<void> {
    const baseline = heap();
    const model = new BoundedScreen(240, 60);
    try {
      await fillDenseHistory(model);
      for (let i = 0; i < 60; i++) await write(model, alternatingRow + (i < 59 ? '\r\n' : ''));
      await write(model, '\x1b[?1049h\x1b[H');
      for (let i = 0; i < 60; i++) await write(model, alternatingRow + (i < 59 ? '\r\n' : ''));
      await write(model, '\x1b[?1049l');
      const historyBytes = Reflect.get(model, 'historyBytes');
      expect(historyBytes).toBeGreaterThan(124 * 1024);
      expect(historyBytes).toBeLessThanOrEqual(128 * 1024);
      const picture = model.picture();
      const page = model.page(model.historyPosition());
      for (let i = 0; i < 8; i++) expect(model.observe(queue)).toBe(true);
      expect(model.pending).toEqual({ bytes: 65536, operations: 8 });
      const delta = heap() - baseline;
      expect(picture).toHaveLength(60);
      expect(page?.lines.length).toBeGreaterThan(0);
      if (measured) {
        console.info('T2 primitive retained heap delta (bytes):', delta);
        expect(delta).toBeLessThanOrEqual(1048576);
      }
    } finally {
      model.retire();
      await model.whenIdle();
    }
  }
  await exercise(false);
  await Bun.sleep(10);
  await exercise(true);
}, 20_000);

function assertWireValid(model: BoundedScreen): void {
  const snapshot = model.snapshot();
  const picture = model.picture();
  expect(snapshot).not.toBeNull();
  expect(picture).not.toBeNull();
  if (!snapshot || !picture) throw new Error('Expected non-null snapshot and picture');
  const viewId = b64u(new Uint8Array(16).fill(0x33));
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
    history: model.historyPosition(),
    lines: picture,
  };
  expect(decodeTerminalViewFrame(encodeTerminalViewFrame(styled))).toEqual(styled);
}

describe('T3 Unicode display-control sanitization, combining budget, and bounded recovery', () => {
  test('sanitizes wire-banned Unicode controls deterministically and passes wire codec', async () => {
    const model = new BoundedScreen(80, 6);
    try {
      // Dropped controls: ZWJ, VS15/VS16, non-bidi Cf, DEL, unexpected C0.
      await write(
        model,
        'A\u200dB\ufe0eC\ufe0fD\u200bE\u200cF\u2060G\ufeffH\u00adI\x7fJ\x01\x06\x0e\x1a\x1c\x1fK\r\n',
      );
      expect(model.snapshot()?.lines[0]).toBe('ABCDEFGHIJK');

      // Replaced controls: bidi, U+2028/U+2029, C1 (0x80..0x9F) -> U+FFFD.
      await write(model, '1\u202e2\u200e3\u20284\u00855\u061c6\u20297\u20668\u009f9\r\n');
      expect(model.snapshot()?.lines[1]).toBe(
        '1\ufffd2\ufffd3\ufffd4\ufffd5\ufffd6\ufffd7\ufffd8\ufffd9',
      );

      // Replaced controls under SGR conceal redact to spaces (width 1) instead of U+FFFD.
      await write(model, '\x1b[8m\u202e\u0085\u2028\x1b[28mX');
      expect(model.snapshot()?.lines[2]).toBe('   X');

      expect(model.available).toBe(true);
      assertWireValid(model);
    } finally {
      model.retire();
    }
  });

  test('bounds 5,000 emoji variation selectors and combining marks without retiring or amplifying REP', async () => {
    const model = new BoundedScreen(240, 10);
    try {
      // 5,000 warning signs with VS16 drop VS16 and charge zero combining bytes.
      const vsChunk = '\u26a0\ufe0f'.repeat(250);
      for (let i = 0; i < 20; i++) await write(model, `\x1b[2J\x1b[H${vsChunk}`);
      expect(model.available).toBe(true);
      expect(Reflect.get(model, 'combiningBytes')).toBe(0);

      // Oversized cell (> 64 B) drops excess combining marks cleanly.
      await write(model, `\x1b[2J\x1b[He${'\u0301'.repeat(40)}Z`);
      expect(model.available).toBe(true);
      const cellLine = model.snapshot()?.lines[0] ?? '';
      expect(cellLine.startsWith('e')).toBe(true);
      expect(cellLine.endsWith('Z')).toBe(true);
      expect(Buffer.byteLength(cellLine.slice(0, -1))).toBeLessThanOrEqual(SCREEN_LIMITS.cellBytes);

      // 5,000 combining marks cap total combiningBytes at 2048 without retiring.
      const combChunk = 'e\u0301'.repeat(200);
      for (let i = 0; i < 25; i++) await write(model, `\x1b[2J\x1b[H${combChunk}`);
      expect(model.available).toBe(true);
      expect(Reflect.get(model, 'combiningBytes')).toBe(SCREEN_LIMITS.combiningBytes);

      // Stripped controls never reset lastCharCombined; REP after combined cell is dropped,
      // while REP after a fresh uncombined cell succeeds cleanly.
      await write(model, '\x1bc');
      expect(Reflect.get(model, 'combiningBytes')).toBe(0);
      await write(model, 'e\u0301\x1b]0;stripped\x07\x1b[?2027h\u200d\ufe0f\x1b[4:3m\x1b[10b');
      expect(model.available).toBe(true);
      expect(model.snapshot()?.lines[0]).toBe('e\u0301');

      await write(model, 'X\x1b[10b');
      expect(model.snapshot()?.lines[0]).toBe(`e\u0301${'X'.repeat(11)}`);

      // DECSTR and resize never reset normalCombiningBytes; fresh alt activation resets only alt.
      const beforeDecstr = Reflect.get(model, 'combiningBytes') as number;
      expect(beforeDecstr).toBe(2);
      await write(model, '\x1b[!p');
      expect(Reflect.get(model, 'combiningBytes')).toBe(2);
      expect(model.resize(120, 10)).toBe(true);
      await model.whenIdle();
      expect(Reflect.get(model, 'combiningBytes')).toBe(2);

      await write(model, `\x1b[?1049h\x1b[H${'a\u0301'.repeat(10)}`);
      expect(Reflect.get(model, 'combiningBytes')).toBe(22);
      // Re-sending ?1049h while already on alt does NOT reset altCombiningBytes.
      await write(model, '\x1b[?1049h');
      expect(Reflect.get(model, 'combiningBytes')).toBe(22);
      // Leaving alt and entering a fresh alt resets altCombiningBytes back to 0.
      await write(model, '\x1b[?1049l\x1b[?1049h');
      expect(Reflect.get(model, 'combiningBytes')).toBe(2);
      await write(model, '\x1b[?1049l');

      assertWireValid(model);
    } finally {
      model.retire();
    }
  });

  test('suspends on backpressure, rejects spoofed/partial resets, and recovers on verifiable full resets', async () => {
    const events: string[] = [];
    const model = new BoundedScreen(40, 6, {
      onSuspend: (reason) => events.push(`suspend:${reason}`),
      onRecover: () => events.push('recover'),
    });
    try {
      await write(model, 'BEFORE');
      expect(model.snapshot()?.lines[0]).toBe('BEFORE');

      // Burst > 64 KiB triggers recoverable backpressure suspension.
      expect(model.observe(encode('B'.repeat(SCREEN_LIMITS.queuedBytes + 1)))).toBe(false);
      await model.whenIdle();
      expect(model.state).toBe('suspended');
      expect(model.available).toBe(false);
      expect(model.reason).toBe('backpressure');
      expect(Reflect.get(model, 'terminal')).toBeUndefined();
      expect(model.snapshot()).toBeNull();
      expect(events).toEqual(['suspend:backpressure']);

      // Mid-UTF-8 continuation bytes after drop are skipped without false invalid UTF-8 retirement.
      expect(model.observe(new Uint8Array([0x80, 0x94]))).toBe(false);
      expect(model.state).toBe('suspended');

      // Spoofed resets inside OSC/DCS/APC strings never trigger recovery.
      expect(model.observe(encode('\x1b]0;title \x1bc\x07'))).toBe(false);
      expect(model.observe(encode('\x1bP+q\x1bc\x1b\\'))).toBe(false);
      expect(model.observe(encode('\x1b_G\x1b[0m\x1b[2J\x1b[H\x1b\\'))).toBe(false);
      expect(model.state).toBe('suspended');

      // Non-verifiable boundaries never recover: DECSTR, ?1049l, bare 2J+H or ?1049h without SGR reset,
      // conceal re-enabled before 2J+H or ?1049h, or text written between 2J and H.
      expect(model.observe(encode('\x1b[!pSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[?1049lSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[?1049hSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[2J\x1b[HSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[0m\x1b[8m\x1b[2J\x1b[HSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[0m\x1b[8m\x1b[?1049hSTALE'))).toBe(false);
      expect(model.observe(encode('\x1b[0m\x1b[2JSTALE\x1b[H'))).toBe(false);
      expect(model.state).toBe('suspended');

      // Verifiable reset (a): ESC c recovers cleanly.
      expect(model.observe(encode('\x1bcAFTER_RIS'))).toBe(true);
      await model.whenIdle();
      expect(model.state).toBe('live');
      expect(model.available).toBe(true);
      expect(model.snapshot()?.lines[0]).toBe('AFTER_RIS');
      expect(events).toEqual(['suspend:backpressure', 'recover']);

      // Verifiable reset (b): explicit SGR reset + 2J + H (split 1-byte chunks, reverse order + 3J + sync).
      model.suspend('backpressure');
      expect(model.state).toBe('suspended');
      const recoveryBytes = encode('\x1b[m\x1b[?2026h\x1b[1;1f\x1b[3J\x1b[2JREDRAWN\x1b[?2026l');
      for (const byte of recoveryBytes) {
        model.observe(new Uint8Array([byte]));
        await model.whenIdle();
      }
      expect(model.state).toBe('live');
      expect(model.snapshot()?.lines[0]).toBe('REDRAWN');

      // Verifiable reset (c): explicit SGR reset + ?1049h recovers alt-only and re-suspends on ?1049l/?1047l/?47l.
      for (const exitSeq of ['\x1b[?1049l', '\x1b[?1047l', '\x1b[?47l']) {
        model.suspend('backpressure');
        expect(model.observe(encode('\x1b[28m\x1b[?1049h\x1b[HALT_VIEW'))).toBe(true);
        await model.whenIdle();
        expect(model.state).toBe('live');
        expect(model.snapshot()?.lines[0]).toBe('ALT_VIEW');

        expect(model.observe(encode(`${exitSeq}UNRECORDED_NORMAL`))).toBe(true);
        await model.whenIdle();
        expect(model.state).toBe('suspended');
        expect(model.reason).toBe('alt_exit');
        expect(model.snapshot()).toBeNull();
      }

      // If ESC c arrives during alt-only recovery, later ?1049l stays live.
      expect(model.observe(encode('\x1b[0m\x1b[?1049h\x1b[HALT2'))).toBe(true);
      await model.whenIdle();
      await write(model, '\x1bcFULL_NORMAL\x1b[?1049l');
      expect(model.state).toBe('live');
      expect(model.snapshot()?.lines[0]).toBe('FULL_NORMAL');
      assertWireValid(model);
    } finally {
      model.retire();
    }
  });

  test('canonicalizes zero-padded recovery sequences, exits suspended strings on CAN/SUB/ST, and bounds continuation skips', async () => {
    const events: string[] = [];
    const model = new BoundedScreen(40, 6, {
      onSuspend: (reason) => events.push(`suspend:${reason}`),
      onRecover: () => events.push('recover'),
    });
    try {
      // Zero-padded 2J, 3J, ?02026h, 1;1H stay canonical and do not exceed controlBytes.
      model.suspend('backpressure');
      const pad = '0'.repeat(100);
      expect(
        model.observe(
          encode(
            `\x1b[${pad}0m\x1b[${pad}2J\x1b[?${pad}2026h\x1b[${pad}3J\x1b[00001;00001HZERO_PAD\x1b[?2026l`,
          ),
        ),
      ).toBe(true);
      await model.whenIdle();
      expect(model.state).toBe('live');
      expect(model.snapshot()?.lines[0]).toBe('ZERO_PAD');

      // CAN (0x18), SUB (0x1A), and 8-bit ST (0x9C) exit suspended string mode so capture never wedges.
      for (const abort of ['\x18', '\x1a', '\u009c']) {
        model.suspend('backpressure');
        expect(model.observe(encode(`\x1b]0;title${abort}\x1bcOK`))).toBe(true);
        await model.whenIdle();
        expect(model.state).toBe('live');
        expect(model.snapshot()?.lines[0]).toBe('OK');
      }

      // Exactly 3 leading continuation bytes are skipped cleanly before recovery.
      model.suspend('backpressure');
      expect(model.observe(new Uint8Array([0x80, 0x94, 0xbf, ...encode('\x1bcTHREE_OK')]))).toBe(
        true,
      );
      await model.whenIdle();
      expect(model.state).toBe('live');
      expect(model.snapshot()?.lines[0]).toBe('THREE_OK');

      // Recovery burst that immediately re-suspends fires onRecover BEFORE onSuspend('alt_exit').
      events.length = 0;
      model.suspend('backpressure');
      expect(model.observe(encode('\x1b[0m\x1b[?1049h\x1b[?1049l'))).toBe(false);
      await model.whenIdle();
      expect(model.state).toBe('suspended');
      expect(model.reason).toBe('alt_exit');
      expect(events).toEqual(['suspend:backpressure', 'recover', 'suspend:alt_exit']);

      // Recovery burst that immediately re-suspends must not reuse stale scanner state s
      // to bypass the explicit SGR reset gate on a trailing ?1049h in the same burst.
      model.suspend('backpressure');
      expect(model.observe(encode('\x1b[0m\x1b[?1049h\x1b[?47l\x1b[?1049hBYPASS'))).toBe(false);
      await model.whenIdle();
      expect(model.state).toBe('suspended');
      expect(model.reason).toBe('alt_exit');
      expect(model.snapshot()).toBeNull();

      // Recovery burst that synchronously retires fails closed and never resurrects on trailing ESC c.
      expect(model.observe(encode('\x1bc\x1b[?9999h\x1bcRESURRECTED'))).toBe(false);
      await model.whenIdle();
      expect(model.state).toBe('retired');
      expect(model.reason).toBe('unsupported_screen');
      expect(model.unsupportedDetail).toBe('unsupported DEC mode 9999');
      expect(model.snapshot()).toBeNull();
    } finally {
      model.retire();
    }

    // 4 consecutive leading continuation bytes fail closed permanently as invalid UTF-8.
    const fourCont = new BoundedScreen(40, 4);
    try {
      fourCont.suspend('backpressure');
      expect(fourCont.observe(new Uint8Array([0x80, 0x80, 0x80, 0x80]))).toBe(false);
      expect(fourCont.state).toBe('retired');
      expect(fourCont.reason).toBe('unsupported_screen');
      expect(fourCont.unsupportedDetail).toBe('invalid UTF-8');
    } finally {
      fourCont.retire();
    }
  });

  test('suspends cleanly on oversized launch or resize and recovers when back in bounds', async () => {
    const launchedBig = new BoundedScreen(240, 80);
    try {
      expect(launchedBig.state).toBe('suspended');
      expect(launchedBig.available).toBe(false);
      expect(launchedBig.reason).toBe('geometry');
      // Bytes (including ESC c) are ignored in O(1) while geometry is out of bounds.
      expect(launchedBig.observe(encode('\x1bcIGNORED'))).toBe(false);
      expect(launchedBig.state).toBe('suspended');

      // Resizing back inside 2..240 x 1..60 arms the scanner but does not fabricate a screen.
      expect(launchedBig.resize(120, 40)).toBe(false);
      expect(launchedBig.state).toBe('suspended');
      expect(launchedBig.snapshot()).toBeNull();

      // Full-viewport reset after returning to valid geometry recovers at 120x40.
      expect(launchedBig.observe(encode('\x1b[0m\x1b[2J\x1b[HBACK_IN_BOUNDS'))).toBe(true);
      await launchedBig.whenIdle();
      expect(launchedBig.state).toBe('live');
      expect(launchedBig.snapshot()?.columns).toBe(120);
      expect(launchedBig.snapshot()?.rows).toBe(40);
      expect(launchedBig.snapshot()?.lines[0]).toBe('BACK_IN_BOUNDS');

      // Live resize out of bounds suspends, disposes terminal, and recovers again on return.
      expect(launchedBig.resize(240, 80)).toBe(false);
      expect(launchedBig.state).toBe('suspended');
      expect(Reflect.get(launchedBig, 'terminal')).toBeUndefined();
      expect(launchedBig.resize(80, 24)).toBe(false);
      expect(launchedBig.observe(encode('\x1bcRESIZED_OK'))).toBe(true);
      await launchedBig.whenIdle();
      expect(launchedBig.snapshot()?.columns).toBe(80);
      expect(launchedBig.snapshot()?.rows).toBe(24);
      expect(launchedBig.snapshot()?.lines[0]).toBe('RESIZED_OK');
    } finally {
      launchedBig.retire();
    }
  });

  test('permanent hard faults retire irreversibly and never recover on ESC c', async () => {
    // Invalid UTF-8 after resync while suspended retires permanently.
    const suspendedInvalidUtf8 = new BoundedScreen(40, 4);
    suspendedInvalidUtf8.suspend('backpressure');
    expect(suspendedInvalidUtf8.observe(new Uint8Array([0x80, 0x41, 0xc0, 0xaf]))).toBe(false);
    expect(suspendedInvalidUtf8.state).toBe('retired');
    expect(suspendedInvalidUtf8.reason).toBe('unsupported_screen');
    expect(suspendedInvalidUtf8.unsupportedDetail).toBe('invalid UTF-8');
    expect(suspendedInvalidUtf8.observe(encode('\x1bcNEVER'))).toBe(false);
    expect(suspendedInvalidUtf8.state).toBe('retired');

    // Malformed OSC terminator and slice work limit retire permanently.
    for (const payload of ['\x1b]0;bad\x1b[H', '\x1b[2J'.repeat(64)]) {
      const model = new BoundedScreen(240, 60);
      model.observe(encode(payload));
      await model.whenIdle();
      expect(model.state).toBe('retired');
      expect(model.reason).toBe('unsupported_screen');
      expect(model.observe(encode('\x1bcNEVER'))).toBe(false);
      expect(model.state).toBe('retired');
    }
  });

  test('100-cycle suspend/recover loop stays within ADR 0046 1 MiB retained heap budget', async () => {
    const heap = () => {
      fullGC();
      fullGC();
      return heapStats().heapSize;
    };
    const warmup = new BoundedScreen(120, 40);
    for (let i = 0; i < 5; i++) {
      warmup.suspend('backpressure');
      expect(warmup.observe(encode(`\x1bcwarmup-${i}`))).toBe(true);
      await warmup.whenIdle();
    }
    warmup.retire();
    await Bun.sleep(10);

    const baseline = heap();
    const model = new BoundedScreen(120, 40);
    try {
      for (let i = 0; i < 100; i++) {
        if (i % 2 === 0) {
          expect(model.observe(encode('X'.repeat(SCREEN_LIMITS.queuedBytes + 1)))).toBe(false);
          expect(model.state).toBe('suspended');
          expect(model.observe(encode(`\x1b[0m\x1b[2J\x1b[Hcycle-${i}`))).toBe(true);
        } else {
          expect(model.resize(240, 80)).toBe(false);
          expect(model.state).toBe('suspended');
          expect(model.resize(120, 40)).toBe(false);
          expect(model.observe(encode(`\x1bccycle-${i}`))).toBe(true);
        }
        await model.whenIdle();
      }
      expect(model.snapshot()?.lines[0]).toBe('cycle-99');
      const delta = heap() - baseline;
      console.info('T3 100-cycle suspend/recover retained heap delta (bytes):', delta);
      expect(delta).toBeLessThanOrEqual(1048576);
    } finally {
      model.retire();
      await model.whenIdle();
    }
  }, 20_000);
});
