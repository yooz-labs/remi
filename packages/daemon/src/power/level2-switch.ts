import { spawnSync } from 'node:child_process';
import {
  DISABLESLEEP_OFF,
  DISABLESLEEP_ON,
  IOREG_PATH,
  SUDO_PATH,
  sudoArgv,
  sudoListArgv,
} from './level2-commands.ts';
import type { Level2Settings } from './level2-settings.ts';
import { parseRootDomain, readRootDomain } from './readings/root-domain.ts';
import {
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  type SpawnBoundedOptions,
  type SpawnBoundedResult,
  spawnBounded,
} from './readings/run-reading.ts';

type Flag = 'yes' | 'no' | 'unknown';
type CommandFailure = 'sudo-refused' | 'spawn-failed' | 'timeout' | 'oversize' | 'signal';
type Failure =
  | CommandFailure
  | 'revert-not-permitted'
  | 'lease-unavailable'
  | 'flag-not-clear'
  | 'read-back-mismatch'
  | 'read-back-unknown';

export type SwitchResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: Failure;
      /** The enable was never issued, or a subsequent read confirmed sleep is allowed. */
      readonly leaseCanBeRemoved: boolean;
    };

export interface Level2Switch {
  enable(canWrite?: () => boolean): Promise<SwitchResult>;
  disable(): Promise<SwitchResult>;
  disableSync(): SwitchResult;
}

type CommandResult = 'ok' | CommandFailure;

export interface SwitchBoundary {
  execute(args: readonly string[], timeoutMs: number): Promise<CommandResult>;
  executeSync(args: readonly string[], timeoutMs: number): CommandResult;
  readFlag(): Promise<Flag>;
  readFlagSync(): Flag;
}

const EXEC_ENV = { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const MAX_SYNC_TIMEOUT_MS = 2 ** 31 - 1;
const SUCCESS = { ok: true } as const;

function syncTimeout(timeoutMs: number): number {
  return timeoutMs <= MAX_SYNC_TIMEOUT_MS ? timeoutMs : MAX_SYNC_TIMEOUT_MS;
}

export function classifyPmsetExecution(result: SpawnBoundedResult): CommandResult {
  if (result.ok) return 'ok';
  const { reason } = result;
  if (reason === 'timeout' || reason === 'oversize') return reason;
  if (reason.startsWith('signal ')) return 'signal';
  return reason.startsWith('exit ') ? 'sudo-refused' : 'spawn-failed';
}

function inconclusive(command: CommandResult): boolean {
  return command === 'timeout' || command === 'oversize' || command === 'signal';
}

function macBoundary(reading: SpawnBoundedOptions): SwitchBoundary {
  return {
    async execute(args, timeoutMs) {
      const result = await spawnBounded(SUDO_PATH, args, {
        timeoutMs,
        ...(reading.killGraceMs === undefined ? {} : { killGraceMs: reading.killGraceMs }),
      });
      return classifyPmsetExecution(result);
    },
    executeSync(args, timeoutMs) {
      const result = spawnSync(SUDO_PATH, args, {
        shell: false,
        stdio: 'ignore',
        env: EXEC_ENV,
        timeout: syncTimeout(timeoutMs),
        killSignal: 'SIGKILL',
      });
      if (result.error) {
        return (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
          ? 'timeout'
          : 'spawn-failed';
      }
      if (result.signal !== null) return 'signal';
      return result.status === 0 ? 'ok' : 'sudo-refused';
    },
    async readFlag() {
      return (await readRootDomain(reading)).sleepDisabled;
    },
    readFlagSync() {
      const result = spawnSync(IOREG_PATH, ['-r', '-c', 'IOPMrootDomain', '-d', '1'], {
        encoding: 'utf8',
        env: EXEC_ENV,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: syncTimeout(reading.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        maxBuffer: reading.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
        killSignal: 'SIGKILL',
      });
      return result.status === 0 && !result.error && typeof result.stdout === 'string'
        ? parseRootDomain(result.stdout).sleepDisabled
        : 'unknown';
    },
  };
}

function failure(reason: Failure, leaseCanBeRemoved: boolean): SwitchResult {
  return { ok: false, reason, leaseCanBeRemoved };
}

function writeResult(command: CommandResult, observed: Flag, wanted: 'yes' | 'no'): SwitchResult {
  if (command !== 'ok') return failure(command, !inconclusive(command) && observed === 'no');
  if (observed === wanted) return SUCCESS;
  return failure(
    observed === 'unknown' ? 'read-back-unknown' : 'read-back-mismatch',
    observed === 'no',
  );
}

/** The controller must write its recovery lease before calling enable. */
export class SudoPmsetSwitch implements Level2Switch {
  private readonly boundary: SwitchBoundary;

  constructor(
    private readonly settings: Pick<
      Level2Settings,
      'switch_deadline_ms' | 'switch_sync_deadline_ms'
    >,
    boundary?: SwitchBoundary,
    reading: SpawnBoundedOptions = {},
  ) {
    this.boundary = boundary ?? macBoundary(reading);
  }

  async enable(canWrite?: () => boolean): Promise<SwitchResult> {
    const { execute, readFlag } = this.boundary;
    const deadline = this.settings.switch_deadline_ms;
    if ((await execute(sudoListArgv(DISABLESLEEP_OFF), deadline)) !== 'ok') {
      return failure('revert-not-permitted', true);
    }
    const permission = await execute(sudoListArgv(DISABLESLEEP_ON), deadline);
    if (permission !== 'ok') return failure(permission, true);
    // The controller's policy read took place before the permission checks.
    if ((await readFlag()) !== 'no') return failure('flag-not-clear', true);
    if (canWrite && !canWrite()) return failure('lease-unavailable', true);
    const command = await execute(sudoArgv(DISABLESLEEP_ON), deadline);
    const result = writeResult(command, await readFlag(), 'yes');
    if (result.ok) return result;

    // A pmset write may still take effect after an inconclusive command.
    // Roll back once and keep the lease if either command is inconclusive.
    const rollback = await this.disable();
    return failure(
      result.reason,
      !inconclusive(command) && (rollback.ok || rollback.leaseCanBeRemoved),
    );
  }

  async disable(): Promise<SwitchResult> {
    const command = await this.boundary.execute(
      sudoArgv(DISABLESLEEP_OFF),
      this.settings.switch_deadline_ms,
    );
    return writeResult(command, await this.boundary.readFlag(), 'no');
  }

  disableSync(): SwitchResult {
    const command = this.boundary.executeSync(
      sudoArgv(DISABLESLEEP_OFF),
      this.settings.switch_sync_deadline_ms,
    );
    return writeResult(command, this.boundary.readFlagSync(), 'no');
  }
}
