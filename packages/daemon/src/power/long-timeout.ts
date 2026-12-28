import { performance } from 'node:perf_hooks';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface TimeoutClock {
  now(): number;
  set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clear(timer: ReturnType<typeof setTimeout>): void;
}

const clock: TimeoutClock = { now: () => performance.now(), set: setTimeout, clear: clearTimeout };

/** Like setTimeout, with delays above the native timer limit armed in chunks. */
export function setLongTimeout(
  callback: () => void,
  delayMs: number,
  options: { readonly unref?: boolean; readonly clock?: TimeoutClock } = {},
): () => void {
  const timerClock = options.clock ?? clock;
  let remaining = Number.isNaN(delayMs) ? 0 : delayMs;
  let startedAt = timerClock.now();
  let timer: ReturnType<typeof setTimeout>;

  function arm(): void {
    const delay = Math.max(1, Math.min(Math.ceil(remaining), MAX_TIMEOUT_MS));
    timer = timerClock.set(() => {
      const now = timerClock.now();
      remaining -= now - startedAt;
      if (remaining <= 0) {
        callback();
        return;
      }
      startedAt = now;
      arm();
    }, delay);
    if (options.unref) timer.unref?.();
  }

  arm();
  return () => timerClock.clear(timer);
}
