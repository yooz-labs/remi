import { expect, test } from 'bun:test';
import { setLongTimeout } from '../../src/power/long-timeout.ts';

function manualTimers() {
  let now = 0;
  const delays: number[] = [];
  // A real timeout handle with an independently advanced clock determines when it fires.
  let timer: ReturnType<typeof setTimeout> | null = null;
  let callback: (() => void) | null = null;
  return {
    delays,
    advance(): void {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      now += delays.at(-1) ?? 0;
      callback?.();
    },
    clock: {
      now: () => now,
      set(fn: () => void, delay: number) {
        delays.push(delay);
        callback = fn;
        timer = setTimeout(() => {}, delay);
        timer.unref?.();
        return timer;
      },
      clear(handle: ReturnType<typeof setTimeout>) {
        clearTimeout(handle);
        timer = null;
      },
    },
  };
}

test('long timeouts chunk the delay and fire once after the final chunk', () => {
  const { clock, advance, delays } = manualTimers();
  let fired = 0;
  setLongTimeout(
    () => {
      fired += 1;
    },
    3_000_000_000,
    { clock },
  );
  expect(delays).toEqual([2_147_483_647]);
  advance();
  expect(delays).toEqual([2_147_483_647, 852_516_353]);
  expect(fired).toBe(0);
  advance();
  advance();
  expect(fired).toBe(1);
});

test('cancelling a long timeout cancels the current chunk', () => {
  const { clock, advance } = manualTimers();
  let fired = false;
  const cancel = setLongTimeout(
    () => {
      fired = true;
    },
    3_000_000_000,
    { clock },
  );
  advance();
  cancel();
  advance();
  expect(fired).toBe(false);
});

test('a short timeout arms a single chunk', () => {
  const { clock, advance, delays } = manualTimers();
  let fired = false;
  setLongTimeout(
    () => {
      fired = true;
    },
    100,
    { clock },
  );
  advance();
  expect(delays).toEqual([100]);
  expect(fired).toBe(true);
});

test('a NaN delay fires once at the minimum timeout', () => {
  const { clock, advance, delays } = manualTimers();
  let fired = 0;
  setLongTimeout(
    () => {
      fired += 1;
    },
    Number.NaN,
    { clock },
  );
  expect(fired).toBe(0);
  advance();
  advance();
  expect(delays).toEqual([1]);
  expect(fired).toBe(1);
});
