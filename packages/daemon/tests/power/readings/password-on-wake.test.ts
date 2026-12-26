import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  parsePasswordOnWake,
  readPasswordOnWake,
} from '../../../src/power/readings/password-on-wake.ts';

const captured = readFileSync(
  new URL('../fixtures/screen-lock/macbook-air-immediate.txt', import.meta.url),
  'utf8',
);

test('recognizes the MacBook Air OG-CAP immediate setting', () => {
  expect(parsePasswordOnWake(captured)).toBe('on');
  for (const other of [
    '',
    captured.replace('immediate', '300 seconds'),
    captured.slice(0, -1),
    captured + captured,
    `${captured}unexpected tail\n`,
  ]) {
    expect(parsePasswordOnWake(other)).toBe('unknown');
  }
});

test.skipIf(process.platform !== 'darwin')(
  'a truncated live stderr reading is unknown',
  async () => {
    expect(await readPasswordOnWake({ maxStderrBytes: 1 })).toBe('unknown');
  },
);
