import { describe, expect, test } from 'bun:test';
import { auditTerminalStream, parsePtyCapture } from '../../src/terminal/audit.ts';
import { BoundedScreen, SCREEN_LIMITS } from '../../src/terminal/screen.ts';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('REMI_PTY_CAPTURE parser', () => {
  test('decodes OUT lines and ignores IN lines, comments, and blanks', () => {
    const capture = [
      '# header comment',
      '',
      'IN 1700000000001 live "SECRET_KEYSTROKE_PASSWORD"',
      'IN 1700000000002 live {not even parsed as json',
      'OUT 1700000000003 live "hello\\u001b[31m world"',
      'OUT 1700000000004 test "\\r\\n界e\\u0301"',
      '   ',
    ].join('\n');

    const chunks = parsePtyCapture(capture);
    expect(chunks).toHaveLength(2);
    const decoded = chunks.map((chunk) => new TextDecoder().decode(chunk));
    expect(decoded).toEqual(['hello\x1b[31m world', '\r\n界e\u0301']);
    expect(decoded.join('')).not.toContain('SECRET_KEYSTROKE_PASSWORD');
  });

  test('rejects malformed OUT lines and unknown records without leaking payload text', () => {
    const secret = 'NEVER_LEAK_THIS_PAYLOAD_12345';
    expect(() => parsePtyCapture(`OUT 1700000000001 live ${secret}`)).toThrow(
      'Invalid JSON payload in REMI_PTY_CAPTURE OUT line at line 1',
    );
    try {
      parsePtyCapture(`OUT badts live "${secret}"`);
      throw new Error('Expected parse failure');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(secret);
      expect(message).toContain('Malformed REMI_PTY_CAPTURE OUT line');
    }
    try {
      parsePtyCapture(`RAW "${secret}"`);
      throw new Error('Expected parse failure');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(secret);
      expect(message).toContain('Unrecognized REMI_PTY_CAPTURE record');
    }
    try {
      parsePtyCapture(`OUT 1700000000001 live {"secret":"${secret}"}`);
      throw new Error('Expected parse failure');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(secret);
      expect(message).toContain('Non-string payload in REMI_PTY_CAPTURE OUT line');
    }
  });
});

describe('one-pass non-retiring auditTerminalStream', () => {
  test('reports multiple distinct unsupported triggers in one pass without leaking payloads', () => {
    const secretOsc = 'SECRET_OSC_TOKEN_98765';
    const secretDcs = 'SECRET_DCS_TOKEN_54321';
    const secretBidi = 'SECRET_BIDI_TEXT_11111';
    const secretText = 'SECRET_VISIBLE_TEXT_22222';
    const stream = encode(
      [
        secretText,
        `\x1b]abc;${secretOsc}\x07`,
        `\x1bP+x${secretDcs}\x1b\\`,
        '\x1b[38:2:10:20m',
        `\u202e${secretBidi}`,
        '👩\u200d💻',
        '\x1b]7501;private-state\x1b[2J',
        'e\u0301'.repeat(SCREEN_LIMITS.combiningBytes / 2 + 5),
      ].join(''),
    );

    const report = auditTerminalStream([stream], { cols: 80, rows: 24 });
    expect(report.chunkCount).toBe(1);
    expect(report.totalBytes).toBe(stream.byteLength);
    expect(report.unsupportedCounts).toEqual({
      'invalid OSC selector': 1,
      'unrecognized DCS selector': 1,
      'invalid or unsupported SGR parameters': 1,
      'unsupported display control U+202e': 1,
      'unsupported display control U+200d': 1,
      'invalid OSC terminator': 1,
      'cumulative joining byte limit exceeded': 1,
    });
    expect(report.maxCombiningBytes).toBe(SCREEN_LIMITS.combiningBytes + 10);
    expect(report.maxControlBytes).toBeGreaterThanOrEqual('\x1b[38:2:10:20m'.length);
    expect(report.maxStringBytes).toBeGreaterThanOrEqual(secretDcs.length);

    // Every offset must be strictly ascending in stream order.
    const expectedOrder = [
      'invalid OSC selector',
      'unrecognized DCS selector',
      'invalid or unsupported SGR parameters',
      'unsupported display control U+202e',
      'unsupported display control U+200d',
      'invalid OSC terminator',
      'cumulative joining byte limit exceeded',
    ] as const;
    let previousOffset = -1;
    for (const detail of expectedOrder) {
      const offset = report.firstByteOffset[detail];
      expect(Object.hasOwn(report.unsupportedCounts, detail)).toBe(true);
      expect(offset).toBeDefined();
      expect(offset ?? -1).toBeGreaterThan(previousOffset);
      expect(offset ?? -1).toBeLessThan(stream.byteLength);
      previousOffset = offset ?? -1;
    }

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretOsc);
    expect(serialized).not.toContain(secretDcs);
    expect(serialized).not.toContain(secretBidi);
    expect(serialized).not.toContain(secretText);
    expect(serialized).not.toContain('private-state');
  });

  test('matches BoundedScreen detail strings for representative rejections', async () => {
    const cases: readonly string[] = [
      '\x1b]abc;payload\x07',
      '\x1bP+x123\x1b\\',
      '\x1b_Xpayload\x1b\\',
      '\x1b]1337;File=inline\x07',
      '\x1b]7501;state\x1b[2J',
      '\x1b[38:2:10:20m',
      '\x1b[?2028h',
      '\x1b[1000000C',
      '👩\u200d💻',
      '\u202ehidden',
      'e\u0301'.repeat(SCREEN_LIMITS.combiningBytes / 2 + 1),
      `\x1b]0;${'a'.repeat(SCREEN_LIMITS.ignoredOscBytes)}\x07`,
      `\x1b[${'1;'.repeat(80)}H`,
    ];

    for (const sample of cases) {
      const bytes = encode(sample);
      const report = auditTerminalStream([bytes], { cols: 80, rows: 24 });
      const screen = new BoundedScreen(80, 24);
      try {
        screen.observe(bytes);
        await screen.whenIdle();
        expect(screen.available).toBe(false);
        expect(screen.unsupportedDetail).toBeDefined();
        expect(Object.keys(report.unsupportedCounts)).toEqual([screen.unsupportedDetail ?? '']);
      } finally {
        screen.retire();
      }
    }
  });

  test('tracks oversized string/control byte counts once per sequence and continues past invalid UTF-8', () => {
    const oversizedOsc = `\x1b]0;${'a'.repeat(SCREEN_LIMITS.ignoredOscBytes + 50)}\x07`;
    const oversizedCsi = `\x1b[${'1;'.repeat(70)}H`;
    const report = auditTerminalStream(
      [new Uint8Array([0xc0, 0xaf]), encode(oversizedOsc), encode(oversizedCsi), encode('\u200d')],
      { cols: 80, rows: 24 },
    );

    expect(report.chunkCount).toBe(4);
    expect(report.unsupportedCounts).toEqual({
      'invalid UTF-8': 2,
      'OSC byte limit exceeded': 1,
      'CSI byte limit exceeded': 1,
      'unsupported display control U+200d': 1,
    });
    expect(report.maxStringBytes).toBe(SCREEN_LIMITS.ignoredOscBytes + 51);
    expect(report.maxControlBytes).toBe(oversizedCsi.length);
  });

  test('preserves exact byte offsets across invalid UTF-8, split tails, BOM, and EOF truncation', () => {
    const sameChunk = new Uint8Array([0xc0, 0xaf, 0xe2, 0x80, 0x8d]);
    const sameReport = auditTerminalStream([sameChunk], { cols: 80, rows: 24 });
    expect(sameReport.unsupportedCounts).toEqual({
      'invalid UTF-8': 2,
      'unsupported display control U+200d': 1,
    });
    expect(sameReport.firstByteOffset['invalid UTF-8']).toBe(0);
    expect(sameReport.firstByteOffset['unsupported display control U+200d']).toBe(2);

    const splitReport = auditTerminalStream(
      [new Uint8Array([0xff, 0xe2]), new Uint8Array([0x80, 0x8d])],
      { cols: 80, rows: 24 },
    );
    expect(splitReport.unsupportedCounts).toEqual({
      'invalid UTF-8': 1,
      'unsupported display control U+200d': 1,
    });
    expect(splitReport.firstByteOffset['invalid UTF-8']).toBe(0);
    expect(splitReport.firstByteOffset['unsupported display control U+200d']).toBe(1);

    const bomReport = auditTerminalStream(
      [new Uint8Array([0xef, 0xbb]), new Uint8Array([0xbf, 0xe2, 0x80, 0x8d])],
      { cols: 80, rows: 24 },
    );
    expect(bomReport.unsupportedCounts).toEqual({
      'unsupported display control U+200d': 1,
    });
    expect(bomReport.firstByteOffset['unsupported display control U+200d']).toBe(3);

    const eofReport = auditTerminalStream([new Uint8Array([0x61, 0xe2])], { cols: 80, rows: 24 });
    expect(eofReport.unsupportedCounts).toEqual({ 'invalid UTF-8': 1 });
    expect(eofReport.firstByteOffset['invalid UTF-8']).toBe(1);

    const primedFailReport = auditTerminalStream(
      [new Uint8Array([0xff, 0xe2]), new Uint8Array([0x41])],
      { cols: 80, rows: 24 },
    );
    expect(primedFailReport.unsupportedCounts).toEqual({ 'invalid UTF-8': 2 });
    expect(primedFailReport.firstByteOffset['invalid UTF-8']).toBe(0);

    const bomPrimedFailReport = auditTerminalStream(
      [new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0xe2]), new Uint8Array([0x41])],
      { cols: 80, rows: 24 },
    );
    expect(bomPrimedFailReport.unsupportedCounts).toEqual({ 'invalid UTF-8': 2 });
    expect(bomPrimedFailReport.firstByteOffset['invalid UTF-8']).toBe(3);

    const standaloneBomValidReport = auditTerminalStream(
      [new Uint8Array([0xef, 0xbb, 0xbf]), new Uint8Array([0xe2, 0x80, 0x8d])],
      { cols: 80, rows: 24 },
    );
    expect(standaloneBomValidReport.unsupportedCounts).toEqual({
      'unsupported display control U+200d': 1,
    });
    expect(standaloneBomValidReport.firstByteOffset['unsupported display control U+200d']).toBe(3);

    const standaloneBomInvalidReport = auditTerminalStream(
      [new Uint8Array([0xef, 0xbb, 0xbf]), new Uint8Array([0xff])],
      { cols: 80, rows: 24 },
    );
    expect(standaloneBomInvalidReport.unsupportedCounts).toEqual({ 'invalid UTF-8': 1 });
    expect(standaloneBomInvalidReport.firstByteOffset['invalid UTF-8']).toBe(3);

    const doubleBomReport = auditTerminalStream(
      [new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0xe2, 0x80, 0x8d])],
      { cols: 80, rows: 24 },
    );
    expect(doubleBomReport.unsupportedCounts).toEqual({
      'unsupported display control U+200d': 1,
    });
    expect(doubleBomReport.firstByteOffset['unsupported display control U+200d']).toBe(6);
  });

  test('recovers cleanly from aborted selectors, string-escape, and charset sequences', () => {
    const cases: readonly { readonly input: string; readonly expected: Record<string, number> }[] =
      [
        {
          input: '\x1b_\x1b\\hello\u200d',
          expected: {
            'unrecognized APC selector': 1,
            'unsupported display control U+200d': 1,
          },
        },
        {
          input: '\x1bP\x1b\\hello\u200d',
          expected: {
            'unrecognized DCS selector': 1,
            'unsupported display control U+200d': 1,
          },
        },
        {
          input: '\x1bP+\x1b\\hello\u200d',
          expected: {
            'unrecognized DCS selector': 1,
            'unsupported display control U+200d': 1,
          },
        },
        {
          input: '\x1b]\x9chello\u200d',
          expected: {
            'invalid OSC selector': 1,
            'unsupported display control U+200d': 1,
          },
        },
        {
          input: '\x1b]7501;state\x1b]1337;File=inline\x07',
          expected: {
            'invalid OSC terminator': 1,
            'unsupported OSC 1337 File': 1,
          },
        },
        {
          input: '\x1b(\x1b[?2028h',
          expected: {
            'invalid ESC charset final': 1,
            'unsupported DEC mode 2028': 1,
          },
        },
      ];
    for (const item of cases) {
      const report = auditTerminalStream([encode(item.input)], { cols: 80, rows: 24 });
      expect(report.unsupportedCounts).toEqual(item.expected);
    }
  });

  test('reports exact byte offsets across split multi-byte UTF-8 chunks', () => {
    const prefix = encode('界'); // 3 bytes
    const zwj = encode('\u200d'); // 3 bytes starting at offset 3
    const combined = new Uint8Array([...prefix, ...zwj]);
    const oneByteChunks = Array.from(combined, (byte) => new Uint8Array([byte]));
    const report = auditTerminalStream(oneByteChunks, { cols: 80, rows: 24 });
    expect(report.totalBytes).toBe(6);
    expect(report.chunkCount).toBe(6);
    expect(report.unsupportedCounts).toEqual({ 'unsupported display control U+200d': 1 });
    expect(report.firstByteOffset['unsupported display control U+200d']).toBe(3);
  });

  test('reports invalid geometry without throwing', () => {
    const report = auditTerminalStream([encode('ok')], { cols: 1, rows: 1 });
    expect(report.totalBytes).toBe(0);
    expect(report.chunkCount).toBe(0);
    expect(report.unsupportedCounts).toEqual({ 'initial geometry outside limits': 1 });
  });
});
