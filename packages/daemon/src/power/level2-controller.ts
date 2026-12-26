import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { SessionRegistryFile, readAwakeHold } from '../session/session-registry-file.ts';
import { writeRestrictedJson } from '../storage/restricted-json.ts';
import {
  LAUNCHCTL_PATH,
  PS_PATH,
  SH_PATH,
  WATCHDOG_LABEL,
  keepAwakeDir,
  watchdogAgentPlistPath,
  watchdogScriptPath,
} from './level2-commands.ts';
import { classifyForeignHolders } from './level2-foreign-holders.ts';
import {
  LEASE_VERSION,
  type Level2Lease,
  deleteLease,
  processStartTime,
  readLease,
  writeLease,
} from './level2-lease.ts';
import {
  type Level2Effect,
  type Level2Event,
  type Level2Persisted,
  type Level2Readings,
  type Level2State,
  type Level2Status,
  initialLevel2State,
  level2Persisted,
  level2Status,
  stepLevel2Policy,
} from './level2-policy.ts';
import type { Level2Settings } from './level2-settings.ts';
import type { Level2Switch } from './level2-switch.ts';
import { setLongTimeout } from './long-timeout.ts';
import { readAssertions } from './readings/assertions.ts';
import { readBattery } from './readings/battery.ts';
import { readPasswordOnWake } from './readings/password-on-wake.ts';
import { readRootDomain } from './readings/root-domain.ts';
import {
  PROCESS_TREE_ARGS,
  type SpawnBoundedOptions,
  type SpawnBoundedResult,
  runReading,
} from './readings/run-reading.ts';
import { readThermal } from './readings/thermal.ts';
import { buildWatchdogScript } from './watchdog-script.ts';

const SECOND = 1000;
const STATE_VERSION = 1;
const INVALID_STATE: Level2Persisted = {
  armed: false,
  disarmReason: 'restart',
  cleanExit: false,
  resumes: [],
  failures: [],
  runs: [],
};
const UNKNOWN_READINGS: Level2Readings = {
  battery: { kind: 'unknown' },
  thermal: 'unknown',
  sleepDisabled: 'unknown',
  foreign: { kind: 'unknown' },
  passwordOnWake: 'unknown',
  watchdog: 'unknown',
  clamshell: 'unknown',
};

export function readLevel2Census(registry: SessionRegistryFile, hubPid: number, nowMs: number) {
  const entries = registry.listLive({ includeAwakeOnly: true });
  const pids = new Set([hubPid]);
  let working = 0;
  for (const entry of entries) {
    pids.add(entry.pid);
    if (entry.claudeChildExited !== true && entry.claudeChildPid !== undefined) {
      pids.add(entry.claudeChildPid);
    }
    if (readAwakeHold(entry, nowMs) === 'holding') working++;
  }
  return { live: entries.length, working, pids };
}

export function remiProcessTree(output: string, roots: ReadonlySet<number>): Set<number> | null {
  const children = new Map<number, number[]>();
  for (const line of output.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const siblings = children.get(parent) ?? [];
    siblings.push(pid);
    children.set(parent, siblings);
  }
  const pids = new Set(roots);
  for (const pid of pids) {
    for (const child of children.get(pid) ?? []) pids.add(child);
  }
  return pids;
}

/** Shared with the watchdog installer so non-default watchdog settings match too. */
export function renderLevel2Watchdog(remiHome: string, settings: Level2Settings): string {
  return buildWatchdogScript({
    remiHome,
    commandDeadlineSeconds: settings.watchdog_command_deadline_seconds,
    integerMaxDigits: settings.lease_integer_max_digits,
  });
}

/** Read only a same-user regular file, with a bound even if the file grows while read. */
function readLocalFile(file: string, maxBytes: number): Buffer {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > maxBytes) {
      throw new Error('unexpected keep-awake file');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error('keep-awake file changed while reading');
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function safeErrno(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,31}$/.test(code) ? code : 'UNKNOWN';
}

export function verifyLevel2Watchdog(
  result: SpawnBoundedResult,
  remiHome: string,
  settings: Level2Settings,
  home: string,
  log?: (message: string) => void,
): Level2Readings['watchdog'] {
  if (!result.ok) return result.reason === 'exit 113' ? 'missing' : 'unknown';
  const launchctlOutput = result.stdout;
  const scriptPath = watchdogScriptPath(remiHome);
  // Match the loaded job's path and actual argv, including the interpreter,
  // rather than trusting a plist that may have changed since launchd loaded it.
  const paths = [...launchctlOutput.matchAll(/^\tpath = (.+)$/gm)];
  const programs = [...launchctlOutput.matchAll(/^\tprogram = (.+)$/gm)];
  const argumentsBlocks = [...launchctlOutput.matchAll(/^\targuments = \{\n([\s\S]*?)^\t\}$/gm)];
  const intervals = [...launchctlOutput.matchAll(/^\trun interval = (.+)$/gm)];
  const disabled = [...launchctlOutput.matchAll(/^\tdisabled = (.+)$/gm)];
  const disabledState = /^\tstate = disabled$/m.test(launchctlOutput);
  const properties = /^\tproperties = (.+)$/m.exec(launchctlOutput)?.[1];
  if (
    paths.length !== 1 ||
    paths[0]?.[1] !== watchdogAgentPlistPath(home) ||
    programs.length !== 1 ||
    programs[0]?.[1] !== SH_PATH ||
    argumentsBlocks.length !== 1 ||
    argumentsBlocks[0]?.[1] !== `\t\t${SH_PATH}\n\t\t${scriptPath}\n` ||
    intervals.length !== 1 ||
    intervals[0]?.[1] !== `${settings.watchdog_interval_seconds} seconds` ||
    disabled.some((match) => !['false', 'no'].includes(match[1] ?? '')) ||
    disabledState ||
    properties?.split(' | ').includes('disabled')
  ) {
    return 'mismatch';
  }
  try {
    const expected = Buffer.from(renderLevel2Watchdog(remiHome, settings));
    return readLocalFile(scriptPath, expected.length).equals(expected) ? 'loaded' : 'mismatch';
  } catch (error) {
    log?.(`could not read watchdog script (${safeErrno(error)})`);
    return 'mismatch';
  }
}

async function readMacLevel2(
  remiHome: string,
  settings: Level2Settings,
  pids: ReadonlySet<number>,
  options: SpawnBoundedOptions,
  log: (message: string) => void,
): Promise<Level2Readings> {
  const [battery, thermal, root, assertions, tree, passwordOnWake, watchdog] = await Promise.all([
    readBattery(options),
    readThermal(options),
    readRootDomain(options),
    readAssertions(options),
    runReading(PS_PATH, PROCESS_TREE_ARGS, options),
    readPasswordOnWake(options),
    runReading(LAUNCHCTL_PATH, ['print', `gui/${process.getuid?.()}/${WATCHDOG_LABEL}`], options),
  ]);
  const remiPids = tree.ok ? remiProcessTree(tree.stdout, pids) : null;
  return {
    battery,
    thermal: thermal.kind === 'ok' ? thermal.level : 'unknown',
    sleepDisabled: root.sleepDisabled,
    clamshell: root.clamshell,
    foreign:
      assertions.kind === 'ok' && remiPids !== null
        ? {
            kind: 'ok',
            blocking: classifyForeignHolders(
              assertions.holders,
              remiPids,
              settings.foreign_holder_ignore,
            ).blocking,
          }
        : { kind: 'unknown' },
    passwordOnWake,
    watchdog: verifyLevel2Watchdog(watchdog, remiHome, settings, homedir(), log),
  };
}

export interface Level2ControllerStatus extends Level2Status {
  readonly allowed: boolean;
  readonly battery: Level2Readings['battery'];
  readonly thermal: Level2Readings['thermal'];
  readonly sleepDisabled: Level2Readings['sleepDisabled'];
  readonly foreignHolders: readonly string[];
  readonly lastRefusal: string | null;
  readonly lastRevert: string | null;
}

interface ControllerOptions {
  readonly settings: Level2Settings;
  readonly remiHome: string;
  readonly powerSwitch: Level2Switch;
  readonly hubPid?: number;
  readonly readingOptions?: SpawnBoundedOptions;
  readonly registry?: SessionRegistryFile;
  readonly read?: (pids: ReadonlySet<number>) => Promise<Level2Readings>;
  readonly readFlag?: () => Promise<Level2Readings['sleepDisabled']>;
  readonly now?: () => number;
  readonly wallNow?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly log?: (message: string) => void;
  readonly onStatus?: (status: Level2ControllerStatus) => void;
}

type Startup = Pick<Parameters<typeof initialLevel2State>[2], 'leaseFound' | 'flag'>;

export class Level2Controller {
  private readonly settings: Level2Settings;
  private readonly remiHome: string;
  private readonly powerSwitch: Level2Switch;
  private readonly now: () => number;
  private readonly wallNow: () => number;
  private readonly schedule: NonNullable<ControllerOptions['schedule']>;
  private readonly hubPid: number;
  private readonly registry: SessionRegistryFile;
  private readonly read: NonNullable<ControllerOptions['read']>;
  private readonly readFlag: NonNullable<ControllerOptions['readFlag']>;
  private readonly stateFile: string;

  private queue = Promise.resolve();
  private cancelTimer: (() => void) | undefined;
  private nextDeadline: number | null = null;
  private startup: Startup | undefined;
  private state: Level2State;
  private readings = UNKNOWN_READINGS;
  private lease: Level2Lease | undefined;
  private cleanupPending = false;
  private unlinkPending = false;
  private enabling = false;
  private closing = false;
  private syncExited = false;
  private lastRefusal: string | null = null;
  private lastRevert: string | null = null;
  private lastPublished: string | undefined;

  constructor(private readonly options: ControllerOptions) {
    const { settings, remiHome, powerSwitch, readingOptions } = options;
    if (!path.isAbsolute(remiHome)) throw new Error('keep-awake requires an absolute remi home');
    this.settings = settings;
    this.remiHome = remiHome;
    this.powerSwitch = powerSwitch;
    this.now = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => Date.now() / SECOND);
    this.schedule =
      options.schedule ?? ((callback, delay) => setLongTimeout(callback, delay, { unref: true }));
    this.hubPid = options.hubPid ?? process.pid;
    this.registry =
      options.registry ?? new SessionRegistryFile(path.join(remiHome, 'live-sessions'));
    this.read =
      options.read ??
      ((pids) =>
        readMacLevel2(remiHome, settings, pids, readingOptions ?? {}, (message) =>
          this.log(message),
        ));
    this.readFlag =
      options.readFlag ?? (async () => (await readRootDomain(readingOptions)).sleepDisabled);
    this.stateFile = path.join(keepAwakeDir(remiHome), 'state.json');
    this.state = initialLevel2State(settings, INVALID_STATE, {
      leaseFound: false,
      flag: 'unknown',
      now: this.now(),
      wallNow: this.wallNow(),
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private log(message: string): void {
    this.options.log?.(`[Awake2] ${message}`);
  }

  private get leaseOptions() {
    return {
      maxBytes: this.settings.lease_max_bytes,
      startTimeMaxLength: this.settings.lease_start_time_max_length,
    };
  }

  private readState(): Level2Persisted | null {
    try {
      const value: unknown = JSON.parse(
        readLocalFile(this.stateFile, this.settings.status_file_max_bytes).toString(),
      );
      // The reducer validates the persisted policy fields when it loads this record.
      if (
        typeof value === 'object' &&
        value !== null &&
        'version' in value &&
        value.version === STATE_VERSION
      ) {
        return value as unknown as Level2Persisted;
      }
    } catch (error) {
      const code = safeErrno(error);
      if (code === 'ENOENT') return null;
      this.log(`could not read state (${code})`);
    }
    return INVALID_STATE;
  }

  private persist(value: Level2Persisted): boolean {
    try {
      const record = { version: STATE_VERSION, ...value };
      if (Buffer.byteLength(JSON.stringify(record)) > this.settings.status_file_max_bytes) {
        throw new Error('keep-awake state exceeds its size limit');
      }
      writeRestrictedJson(this.stateFile, record);
      return true;
    } catch (error) {
      this.log(`could not persist state (${safeErrno(error)})`);
      return false;
    }
  }

  private forgetLease(): boolean {
    this.lease = undefined;
    this.cleanupPending = false;
    try {
      deleteLease(this.remiHome);
      this.unlinkPending = false;
      return true;
    } catch (error) {
      this.unlinkPending = true;
      this.log(`could not remove lease (${safeErrno(error)})`);
      return false;
    }
  }

  private async initialize(): Promise<Startup> {
    if (this.startup) return this.startup;
    const leaseFound = readLease(this.remiHome, undefined, this.leaseOptions).kind !== 'none';
    let flag = await this.readFlag();
    if (leaseFound && flag !== 'no') {
      this.cleanupPending = true;
      const result = await this.powerSwitch.disable();
      if (result.ok) flag = 'no';
      else this.log(`startup revert failed (${result.reason})`);
    }
    if (leaseFound && flag === 'no') this.forgetLease();
    this.readings = { ...this.readings, sleepDisabled: flag };
    const startup = { leaseFound, flag, now: this.now(), wallNow: this.wallNow() };
    this.state = initialLevel2State(this.settings, this.readState(), startup);
    if (!this.persist(level2Persisted(this.state))) {
      this.state = initialLevel2State(this.settings, INVALID_STATE, startup);
    }
    this.startup = { leaseFound, flag };
    this.log(`startup ${this.state.name}${leaseFound ? ' after finding a lease' : ''}`);
    await this.apply({ type: 'census', sessions: this.census(), wallNow: this.wallNow() });
    return this.startup;
  }

  /** Call before serving requests. Reconciliation runs even when Level 2 is off. */
  reconcileAtStartup(): Promise<Startup> {
    return this.serialize(() => this.initialize());
  }

  private census() {
    return readLevel2Census(this.registry, this.hubPid, this.wallNow() * SECOND);
  }

  private writeRunLease(lease: Level2Lease): void {
    const { maxBytes, startTimeMaxLength } = this.leaseOptions;
    const digits = this.settings.lease_integer_max_digits;
    if (
      Buffer.byteLength(JSON.stringify(lease)) > maxBytes ||
      Object.values(lease).some(
        (value) => typeof value === 'number' && String(value).length > digits,
      )
    ) {
      throw new Error('keep-awake lease exceeds watchdog limits');
    }
    writeLease(this.remiHome, lease, { startTimeMaxLength });
    this.lease = lease;
  }

  private async enable(effect: Extract<Level2Effect, { type: 'enable' }>): Promise<Level2Event> {
    if (this.closing || this.cleanupPending || this.unlinkPending) {
      return { type: 'enable-failed', reason: 'switch-failed' };
    }
    // A previous lease is an unresolved revert. Never replace it with a new run.
    if (readLease(this.remiHome, undefined, this.leaseOptions).kind !== 'none') {
      return { type: 'enable-failed', reason: 'switch-failed' };
    }
    const startedAt = Math.floor(this.wallNow());
    const expiresAt = Math.floor(effect.runEndWall);
    const hubStartTime = processStartTime(this.hubPid, {
      timeoutMs: this.settings.process_start_time_deadline_ms,
    });
    if (!hubStartTime || expiresAt <= startedAt) {
      return { type: 'enable-failed', reason: 'lease-write-failed' };
    }
    try {
      this.writeRunLease({
        version: LEASE_VERSION,
        hubPid: this.hubPid,
        hubStartTime,
        startedAt,
        expiresAt,
        heartbeatAt: startedAt,
        staleSeconds: this.settings.lease_stale_seconds,
        // pmset and the watchdog compare integer battery percentages.
        revertBatteryPercent: Math.floor(this.settings.level2_revert_battery_percent),
      });
    } catch (error) {
      this.log(`could not write lease (${safeErrno(error)})`);
      this.forgetLease();
      return { type: 'enable-failed', reason: 'lease-write-failed' };
    }
    if (!this.settings.require_password_on_wake) {
      this.log(
        'password-on-wake guard is off. The Mac can stay awake and unlocked with the lid closed',
      );
    }
    this.enabling = true;
    this.cleanupPending = true;
    let result: Awaited<ReturnType<Level2Switch['enable']>>;
    try {
      result = await this.powerSwitch.enable(() => !this.closing && this.currentLease() !== null);
    } catch (error) {
      this.log(`enable command failed (${safeErrno(error)})`);
      result = { ok: false, reason: 'spawn-failed', leaseCanBeRemoved: false };
    } finally {
      this.enabling = false;
    }
    if (result.ok) {
      this.readings = { ...this.readings, sleepDisabled: 'yes' };
      return { type: 'enabled' };
    }
    this.log(`enable failed (${result.reason})`);
    if (result.leaseCanBeRemoved) {
      this.forgetLease();
    } else {
      this.readings = { ...this.readings, sleepDisabled: 'unknown' };
    }
    const { reason } = result;
    return {
      type: 'enable-failed',
      reason:
        reason === 'sudo-refused' || reason === 'revert-not-permitted' ? reason : 'switch-failed',
    };
  }

  private async revert(): Promise<boolean> {
    if (!this.cleanupPending) return !this.unlinkPending || this.forgetLease();
    const result = await this.powerSwitch.disable();
    if (result.ok) {
      this.readings = { ...this.readings, sleepDisabled: 'no' };
      // A failed unlink must still block subsequent enables, even after the flag is clear.
      return this.forgetLease();
    }
    this.log(`revert failed (${result.reason})`);
    return false;
  }

  private currentLease(): Level2Lease | null {
    const expected = this.lease;
    const current = readLease(this.remiHome, undefined, this.leaseOptions);
    if (
      !expected ||
      current.kind !== 'valid' ||
      JSON.stringify(current.lease) !== JSON.stringify(expected)
    ) {
      return null;
    }
    const heartbeatAt = Math.floor(this.wallNow());
    // Never renew an already expired or stale lease. The watchdog may be reverting it now.
    if (
      heartbeatAt < expected.heartbeatAt ||
      heartbeatAt - expected.heartbeatAt > expected.staleSeconds ||
      heartbeatAt >= expected.expiresAt
    ) {
      return null;
    }
    return expected;
  }

  private heartbeat(extendedEnd?: number): boolean {
    const expected = this.currentLease();
    if (!expected) return false;
    const heartbeatAt = Math.floor(this.wallNow());
    try {
      const expiresAt = extendedEnd === undefined ? expected.expiresAt : Math.floor(extendedEnd);
      if (expiresAt <= heartbeatAt) return false;
      this.writeRunLease({ ...expected, heartbeatAt, expiresAt });
      return true;
    } catch (error) {
      this.log(`could not renew lease (${safeErrno(error)})`);
      return false;
    }
  }

  private async apply(event: Level2Event): Promise<void> {
    let next: Level2Event | undefined = event;
    let reportedPersistFailure = false;
    while (next && !this.syncExited) {
      const result = stepLevel2Policy(this.settings, this.state, next, this.now());
      this.state = result.state;
      this.nextDeadline = result.nextDeadline;
      next = undefined;
      let stored = true;
      for (const effect of result.effects) {
        switch (effect.type) {
          case 'persist':
            stored = this.persist(effect.value);
            if (!stored && !reportedPersistFailure) {
              next = { type: 'heartbeat-failed' };
              reportedPersistFailure = true;
            }
            break;
          case 'enable':
            next = stored
              ? await this.enable(effect)
              : { type: 'enable-failed', reason: 'lease-write-failed' };
            break;
          case 'disable':
            this.lastRevert = effect.reason;
            next = { type: (await this.revert()) ? 'disabled' : 'disable-failed' };
            break;
          case 'forget':
            this.lastRevert = effect.reason;
            this.forgetLease();
            break;
          case 'extended':
            if (stored && !this.heartbeat(effect.runEndWall)) next = { type: 'heartbeat-failed' };
            break;
          case 'log':
            this.log([effect.state, effect.reason, effect.origin].filter(Boolean).join(' '));
            break;
          case 'notify':
            this.log([effect.reason, ...effect.processes].join(' '));
            break;
          case 'blocked':
          case 'refused':
            this.lastRefusal = effect.reason;
            this.log(
              [
                `refused (${effect.reason})`,
                ...('processes' in effect ? effect.processes : []),
              ].join(' '),
            );
            break;
        }
      }
    }
    if (!this.syncExited) {
      this.scheduleBeat();
      this.publish();
    }
  }

  private publish(): void {
    if (!this.options.onStatus) return;
    const status = this.status();
    const serialized = JSON.stringify(status);
    if (serialized !== this.lastPublished) {
      this.lastPublished = serialized;
      this.options.onStatus(status);
    }
  }

  private scheduleBeat(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.closing) return;
    const pendingCleanup = this.cleanupPending || this.unlinkPending;
    const deadline =
      this.nextDeadline ??
      (pendingCleanup ? this.now() + this.settings.heartbeat_seconds * SECOND : null);
    if (deadline !== null) {
      this.cancelTimer = this.schedule(() => {
        void this.serialize(() => this.beat()).catch((error: unknown) => {
          this.log(`heartbeat failed (${safeErrno(error)})`);
          this.scheduleBeat();
        });
      }, deadline - this.now());
    }
  }

  private async beat(): Promise<void> {
    if (this.closing) return;
    const active = this.state.name;
    if (active !== 'on' && active !== 'reverting' && !(await this.revert())) {
      this.scheduleBeat();
      return;
    }
    if (active === 'disabled' || active === 'disarmed') {
      this.scheduleBeat();
      this.publish();
      return;
    }
    const sessions = this.census();
    if (active === 'armed' && sessions.working === 0) {
      await this.apply({ type: 'census', sessions, wallNow: this.wallNow() });
      return;
    }
    this.readings = await this.read(sessions.pids);
    if (this.closing) return;
    await this.apply({ type: 'beat', readings: this.readings, sessions, wallNow: this.wallNow() });
    if (active === 'on' && this.state.name === 'on' && !this.heartbeat()) {
      await this.apply({ type: 'heartbeat-failed' });
    }
  }

  private command(
    build: () => Level2Event | Promise<Level2Event>,
  ): Promise<Level2ControllerStatus> {
    return this.serialize(async () => {
      if (this.closing) return this.status();
      await this.initialize();
      if (this.closing) return this.status();
      this.lastRefusal = null;
      const event = await build();
      if (!this.closing) await this.apply(event);
      return this.status();
    });
  }

  start(hours?: number): Promise<Level2ControllerStatus> {
    return this.command(async () => {
      const sessions = this.census();
      if (this.settings.level2 && sessions.live > 0) this.readings = await this.read(sessions.pids);
      return {
        type: 'start',
        readings: this.readings,
        sessions,
        wallNow: this.wallNow(),
        ...(hours === undefined ? {} : { hours }),
      };
    });
  }

  arm(): Promise<Level2ControllerStatus> {
    return this.command(() => ({ type: 'arm' }));
  }

  extend(hours: number): Promise<Level2ControllerStatus> {
    return this.command(() => ({ type: 'extend', hours }));
  }

  stop(): Promise<Level2ControllerStatus> {
    return this.command(() => ({ type: 'stop' }));
  }

  status(): Level2ControllerStatus {
    const { battery, thermal, sleepDisabled, foreign } = this.readings;
    return {
      ...level2Status(this.state, this.now(), this.wallNow()),
      allowed: this.settings.level2,
      battery,
      thermal,
      sleepDisabled,
      foreignHolders:
        foreign.kind === 'ok' ? [...new Set(foreign.blocking.map((holder) => holder.process))] : [],
      lastRefusal: this.lastRefusal,
      lastRevert: this.lastRevert,
    };
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.cancelTimer?.();
    let cancelBudget: (() => void) | undefined;
    try {
      await Promise.race([
        this.serialize(async () => {
          if (!this.startup || this.syncExited) return;
          const wasRunning = this.state.name === 'on' || this.state.name === 'reverting';
          if (!wasRunning && !(await this.revert())) return;
          await this.apply({ type: 'hub-exit' });
        }),
        new Promise<void>((resolve) => {
          cancelBudget = setLongTimeout(() => {
            this.log('shutdown budget elapsed before revert could be confirmed');
            resolve();
          }, this.settings.shutdown_budget_ms);
        }),
      ]);
    } finally {
      cancelBudget?.();
    }
  }

  /** Last resort for process exit. An in-flight enable keeps its recovery lease. */
  shutdownSync(): void {
    if (this.syncExited) return;
    this.syncExited = true;
    this.closing = true;
    this.cancelTimer?.();
    if (this.cleanupPending) {
      const result = this.powerSwitch.disableSync();
      if (!result.ok) {
        this.log(`exit revert failed (${result.reason})`);
        return;
      }
      if (this.enabling || !this.forgetLease()) return;
    }
    if (this.unlinkPending && !this.forgetLease()) return;
    if (!this.startup) return;
    const exiting = stepLevel2Policy(
      this.settings,
      this.state,
      { type: 'hub-exit' },
      this.now(),
    ).state;
    this.state = stepLevel2Policy(this.settings, exiting, { type: 'disabled' }, this.now()).state;
    this.persist(level2Persisted(this.state));
  }
}
