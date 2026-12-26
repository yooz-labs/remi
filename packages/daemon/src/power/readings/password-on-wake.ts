import type { Level2Readings } from '../level2-policy.ts';
import {
  SCREEN_LOCK_STATUS_ARGS,
  SYSADMINCTL_PATH,
  type SpawnBoundedOptions,
  runReading,
} from './run-reading.ts';

type PasswordOnWake = Level2Readings['passwordOnWake'];

// OG-CAP MacBook Air, 2026-12-26. Accept one complete diagnostic on stderr.
const IMMEDIATE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} sysadminctl\[\d+:\d+\] screenLock delay is immediate\r?\n(?![\s\S])/;

export function parsePasswordOnWake(stderr: string): PasswordOnWake {
  return IMMEDIATE.test(stderr) ? 'on' : 'unknown';
}

export async function readPasswordOnWake(
  options: SpawnBoundedOptions = {},
): Promise<PasswordOnWake> {
  const result = await runReading(SYSADMINCTL_PATH, SCREEN_LOCK_STATUS_ARGS, {
    ...options,
    captureStderr: true,
    rejectStderrTruncation: true,
  });
  return result.ok && result.stdout === '' ? parsePasswordOnWake(result.stderr) : 'unknown';
}
