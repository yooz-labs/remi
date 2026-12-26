import type { AwakeConfig } from '../../config/config.ts';
import { type ReadingFailure, type SpawnBoundedOptions, runReading } from './run-reading.ts';

export type BatteryReading =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'battery';
      readonly source: 'ac' | 'battery';
      readonly percent: number;
      readonly remainingMinutes: number | null;
    }
  | {
      readonly kind: 'unknown';
      readonly reason:
        | ReadingFailure
        | 'power source'
        | 'battery presence'
        | 'battery status'
        | 'read failed';
    };

function batteryInstalled(ioreg: string): boolean | null {
  const output = ioreg.trim();
  if (output === '') return false;
  if (!output.startsWith('+-o AppleSmartBattery ') || !output.endsWith('}')) return null;
  const keys = output.split('\n').filter((line) => /^\s*"BatteryInstalled"/.test(line));
  if (keys.length !== 1) return null;
  const value = /^\s*"BatteryInstalled" = (Yes|No)\s*$/.exec(keys[0] ?? '')?.[1];
  return value === undefined ? null : value === 'Yes';
}

export function parseBattery(pmset: string, ioreg: string): BatteryReading {
  const [header, ...lines] = pmset.trim().split(/\r?\n/);
  const source =
    header === "Now drawing from 'AC Power'"
      ? 'ac'
      : header === "Now drawing from 'Battery Power'"
        ? 'battery'
        : null;
  if (source === null) return { kind: 'unknown', reason: 'power source' };

  const installed = batteryInstalled(ioreg);
  if (installed === false && lines.length === 0 && source === 'ac') return { kind: 'none' };
  if (installed !== true || lines.length !== 1)
    return { kind: 'unknown', reason: 'battery presence' };

  const status =
    /^\s*-InternalBattery-\d+\s+\(id=\d+\)\s+(\d{1,3})%;\s+(?:(?:charging|discharging|charged|finishing charge|not charging|AC attached);\s*(?:(\d+):([0-5]\d) remaining|\(no estimate\)|no estimate)(?:\s+present: true)?|AC attached;\s+not charging\s+present: true)$/.exec(
      lines[0] ?? '',
    );
  if (!status) return { kind: 'unknown', reason: 'battery status' };
  const percent = Number(status[1]);
  const remainingMinutes =
    status[2] === undefined ? null : Number(status[2]) * 60 + Number(status[3]);
  if (percent > 100 || (remainingMinutes !== null && !Number.isSafeInteger(remainingMinutes))) {
    return { kind: 'unknown', reason: 'battery status' };
  }
  return { kind: 'battery', source, percent, remainingMinutes };
}

export async function readBattery(options?: SpawnBoundedOptions): Promise<BatteryReading> {
  const [pmset, ioreg] = await Promise.all([
    runReading('/usr/bin/pmset', ['-g', 'batt'], options),
    runReading('/usr/sbin/ioreg', ['-r', '-c', 'AppleSmartBattery', '-d', '1'], options),
  ]);
  if (!pmset.ok) return { kind: 'unknown', reason: pmset.reason };
  if (!ioreg.ok) return { kind: 'unknown', reason: ioreg.reason };
  return parseBattery(pmset.stdout, ioreg.stdout);
}

export function batteryReadingOptions(config: AwakeConfig): SpawnBoundedOptions {
  return {
    timeoutMs: config.reading_deadline_ms,
    maxStdoutBytes: config.reading_stdout_max_bytes,
    maxStderrBytes: config.reading_stderr_max_bytes,
    killGraceMs: config.reading_kill_grace_ms,
  };
}
