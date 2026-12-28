import type { UUID } from '@remi/shared';
import type { MessageAPI } from '../api/message-api.ts';
import type { AwakeConfig } from '../config/config.ts';
import { AWAKE_HOLD_REFRESH_MS, type AwakeHoldState } from '../session/session-registry-file.ts';
import type { SessionRegistryEvents } from '../session/session-registry.ts';
import { AwakeSession, type AwakeSessionOptions } from './awake-session.ts';
import { type BatteryReading, batteryReadingOptions, readBattery } from './readings/battery.ts';

export interface AwakeWiringOptions {
  /** `remi serve`: the hub is session-less and never holds (#1773). */
  readonly serveMode: boolean;
  readonly config: AwakeConfig;
  readonly log: (message: string) => void;
  readonly platform?: NodeJS.Platform;
  /** Passed to each `AwakeSession`; tests use it for the holder and the clock. */
  readonly session?: Omit<AwakeSessionOptions, 'readBattery'>;
  /** Replaces the underlying read, with the same sharing and caching as the real reader. */
  readonly readBattery?: () => Promise<BatteryReading>;
  /**
   * Publish a session's level 1 observation (#1805 MH4), null to clear it. The daemon writes it
   * to the session's live-sessions entry; the hub reads it there. Called on attach, on each hold
   * change, every {@link AWAKE_HOLD_REFRESH_MS} while holding, and with null on close.
   */
  readonly publish?: (sessionId: UUID, state: AwakeHoldState | null) => void;
  /** The refresh timer; tests drive their own. Real timers are unref'd. */
  readonly refreshTimer?: {
    readonly set: (callback: () => void, intervalMs: number) => unknown;
    readonly clear: (handle: unknown) => void;
  };
}

const REAL_REFRESH_TIMER = {
  set: (callback: () => void, intervalMs: number): unknown => {
    const handle = setInterval(callback, intervalMs);
    handle.unref?.();
    return handle;
  },
  clear: (handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * Whether this process holds keep-awake assertions: a session daemon or a plain
 * wrapper session on macOS with `[awake] level1` on. The hub, other platforms
 * and `level1 = false` hold nothing.
 */
export function awakeApplies(
  serveMode: boolean,
  platform: NodeJS.Platform,
  config: AwakeConfig,
): boolean {
  return !serveMode && platform === 'darwin' && config.level1;
}

/**
 * The daemon's keep-awake glue: one `AwakeSession` per session, fed by the
 * session's `MessageAPI` work events and by the registry's question and close
 * callbacks. `cli.ts` and the wiring tests both build the registry through
 * `registryEvents`, so the tests exercise the same glue the daemon runs.
 */
export class AwakeWiring {
  private readonly sessions = new Map<UUID, AwakeSession>();
  private refreshHandle: unknown = null;
  private batteryRead: Promise<BatteryReading> | null = null;

  /** Share concurrent reads and keep a confirmed batteryless reading for this daemon. */
  private readonly readBattery = (): Promise<BatteryReading> => {
    this.batteryRead ??= (
      this.options.readBattery?.() ?? readBattery(batteryReadingOptions(this.options.config))
    ).then(
      (reading) => {
        if (reading.kind !== 'none') this.batteryRead = null;
        return reading;
      },
      (error: unknown) => {
        this.batteryRead = null;
        throw error;
      },
    );
    return this.batteryRead;
  };
  readonly enabled: boolean;

  constructor(private readonly options: AwakeWiringOptions) {
    this.enabled = awakeApplies(
      options.serveMode,
      options.platform ?? process.platform,
      options.config,
    );
  }

  /**
   * The observation a session's live-sessions entry starts with (#1805 MH4): `unsupported` off
   * macOS, `off` with `level1 = false`, otherwise its current hold. Undefined for the hub, which
   * registers no session and holds nothing.
   */
  observation(sessionId: UUID): AwakeHoldState | undefined {
    if (this.options.serveMode) return undefined;
    if ((this.options.platform ?? process.platform) !== 'darwin') return 'unsupported';
    if (!this.options.config.level1) return 'off';
    return this.sessions.get(sessionId)?.isHolding ? 'holding' : 'idle';
  }

  /** Follow a new session's work events; null where keep-awake does not apply. */
  attach(sessionId: UUID, messageApi: MessageAPI): AwakeSession | null {
    if (!this.enabled) {
      const state = this.observation(sessionId);
      if (state) this.publish(sessionId, state);
      return null;
    }
    this.close(sessionId);
    const configured = this.options.session;
    const awake = new AwakeSession(sessionId, messageApi, this.options.config, this.options.log, {
      ...configured,
      readBattery: this.readBattery,
      onHoldChange: (holding) => {
        configured?.onHoldChange?.(holding);
        if (this.sessions.get(sessionId) !== awake) return;
        this.publish(sessionId, holding ? 'holding' : 'idle');
        this.syncRefresh();
      },
    });
    this.sessions.set(sessionId, awake);
    this.publish(sessionId, awake.isHolding ? 'holding' : 'idle');
    return awake;
  }

  session(sessionId: UUID): AwakeSession | undefined {
    return this.sessions.get(sessionId);
  }

  questionsChanged(sessionId: UUID, count: number): void {
    this.sessions.get(sessionId)?.questionsChanged(count);
  }

  /** Release and forget one session (registry close, failed start). */
  close(sessionId: UUID): void {
    const awake = this.sessions.get(sessionId);
    if (!awake) return;
    this.sessions.delete(sessionId);
    awake.dispose();
    this.publish(sessionId, null);
    this.syncRefresh();
  }

  /** Release every session (daemon cleanup and the synchronous exit path). */
  disposeAll(): void {
    const all = [...this.sessions.entries()];
    this.sessions.clear();
    for (const [sessionId, awake] of all) {
      awake.dispose();
      this.publish(sessionId, null);
    }
    this.syncRefresh();
  }

  /** Rewrite every holding session's observation, so a reader can tell it is current. */
  refreshObservations(): void {
    for (const [sessionId, awake] of this.sessions) {
      if (awake.isHolding) this.publish(sessionId, 'holding');
    }
    this.syncRefresh();
  }

  /** Run the refresh timer exactly while some session holds. */
  private syncRefresh(): void {
    const timer = this.options.refreshTimer ?? REAL_REFRESH_TIMER;
    const anyHolding = [...this.sessions.values()].some((awake) => awake.isHolding);
    if (anyHolding && this.refreshHandle === null) {
      this.refreshHandle = timer.set(() => this.refreshObservations(), AWAKE_HOLD_REFRESH_MS);
    } else if (!anyHolding && this.refreshHandle !== null) {
      timer.clear(this.refreshHandle);
      this.refreshHandle = null;
    }
  }

  private publish(sessionId: UUID, state: AwakeHoldState | null): void {
    if (!this.options.publish) return;
    this.guard(() => this.options.publish?.(sessionId, state));
  }

  /**
   * The registry callbacks with the keep-awake glue in front of them: a change in
   * the pending questions and a session close reach that session's
   * `AwakeSession` first. A keep-awake failure never stops the callback behind it.
   */
  registryEvents(events: SessionRegistryEvents): SessionRegistryEvents {
    return {
      ...events,
      onQuestionsChanged: (sessionId, questions) => {
        this.guard(() => this.questionsChanged(sessionId, questions.length));
        events.onQuestionsChanged?.(sessionId, questions);
      },
      onSessionClosed: (sessionId, reason, pendingQuestionIds) => {
        this.guard(() => this.close(sessionId));
        events.onSessionClosed?.(sessionId, reason, pendingQuestionIds);
      },
    };
  }

  private guard(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.options.log(
        `[Awake] keep-awake glue failed (${error instanceof Error ? error.name : typeof error})`,
      );
    }
  }
}
