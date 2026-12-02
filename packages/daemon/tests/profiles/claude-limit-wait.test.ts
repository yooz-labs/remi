import { describe, expect, test } from 'bun:test';
import { ClaudeLimitWait, hasClaudeLimitWait } from '../../src/profiles/claude-limit-wait.ts';
import { BoundedScreen } from '../../src/terminal/screen.ts';

const quota = 'Usage limit reached · limit resets 3:45pm';
const footer = 'Continuing automatically at 3:45pm · Esc to cancel';

async function write(screen: BoundedScreen, text: string): Promise<void> {
  expect(screen.observe(new TextEncoder().encode(text))).toBe(true);
  await screen.whenIdle();
}

function matches(screen: BoundedScreen): boolean {
  const snapshot = screen.snapshot();
  if (!snapshot) throw new Error('screen unavailable');
  return hasClaudeLimitWait(snapshot);
}

describe('Claude limit wait', () => {
  test('matches only adjacent live footer rows with equal times', async () => {
    const screen = new BoundedScreen(100, 10);
    try {
      await write(screen, `\u001b[6;1H${quota.slice(0, 18)}`);
      await write(screen, `${quota.slice(18)}\r\n${footer}`);
      expect(matches(screen)).toBe(true);
      await write(screen, '\u001b[7;1H\u001b[2KContinuing automatically at 4:45pm · Esc to cancel');
      expect(matches(screen)).toBe(false);
      await write(screen, `\u001b[7;1H\u001b[2K${footer}`);
      expect(matches(screen)).toBe(true);
      await write(screen, '\u001b[6;1H\u001b[2K');
      expect(matches(screen)).toBe(false);
      await write(screen, `\u001b[2J\u001b[2;1H${quota}\r\n${footer}`);
      expect(matches(screen)).toBe(false);
      await write(screen, `\u001b[2J\u001b[6;1H${quota}\r\n\r\n${footer}`);
      expect(matches(screen)).toBe(false);
    } finally {
      screen.retire();
    }
  });

  test('clear fences the old screen and retirement fences the tracker', async () => {
    const screen = new BoundedScreen(100, 10);
    try {
      await write(screen, `\u001b[6;1H${quota}\r\n${footer}`);
      const wait = new ClaudeLimitWait();
      expect(wait.observe(screen.snapshot(), 1, 100)).toEqual({ since: 100 });
      wait.clear(1);
      expect(wait.observe(screen.snapshot(), 1, 200)).toBeUndefined();
      expect(wait.observe(screen.snapshot(), 2, 300)).toEqual({ since: 300 });
      expect(wait.observe(null, 3, 400)).toBeUndefined();
      wait.retire();
      expect(wait.observe(screen.snapshot(), 4, 500)).toBeUndefined();
      expect(JSON.stringify(wait)).not.toContain('Usage limit');
    } finally {
      screen.retire();
    }
  });
});
