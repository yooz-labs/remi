/** Launch-time read-only capture (#1620). No wire authority, PTY input or replay sink. */
import { realpathSync } from 'node:fs';
import type {
  TerminalHistoryPosition,
  TerminalPictureRow,
  TerminalUnavailable,
} from '@remi/shared';
import { log, logError } from '../cli/logger.ts';
import type { PTYObservation, PTYSession } from '../pty/pty-session.ts';
import { TerminalReservationError, TerminalReservations } from './reservations.ts';
import {
  BoundedScreen,
  type BoundedScreenSuspendReason,
  type HistoryPage,
  SCREEN_LIMITS,
  type ScreenSnapshot,
} from './screen.ts';

// Native PTY reads can fragment a 32 KiB redraw into many 1 KiB callbacks.
// Coalesce into one owned bounded operation, without raising the primitive's limits.
const INGRESS_BATCH_BYTES = 16 * 1024;

export interface BorrowedTerminalFrame {
  readonly revision: number;
  readonly snapshot: ScreenSnapshot;
  picture(): readonly TerminalPictureRow[] | null;
  historyPosition(): TerminalHistoryPosition;
  page(position: TerminalHistoryPosition): HistoryPage | null;
  /** Drop the frame/projection before releasing its accounting slot. */
  release(): void;
  /** Drop JS content but retain its accounting when native disposal is unprovable. */
  quarantine(): void;
}
export interface TerminalCaptureView {
  readonly available: boolean;
  readonly retired: boolean;
  borrow(): BorrowedTerminalFrame | null;
  retire(): void;
}
export interface TerminalCaptureContext {
  readonly revision: number;
  readonly available: boolean;
  borrow(): BorrowedTerminalFrame | null;
  /** Accounting only; the service must establish original device/session authority. */
  reserveView(device: string, connection: string): TerminalCaptureView;
}
interface Charge {
  readonly reservation: string;
  readonly ledger: TerminalReservations;
  retired: boolean;
  borrowed: boolean;
  settled: boolean;
  safeToRelease: boolean;
  queued: boolean;
  idle: Promise<void>;
}
interface View extends Charge {
  readonly capture: Capture;
}
interface Capture extends Charge {
  readonly sessionId: string;
  readonly onUnavailable: (() => void) | undefined;
  readonly onAvailable: (() => void) | undefined;
  readonly views: Set<View>;
  context: TerminalCaptureContext | null;
  observation: PTYObservation | null;
  screen: BoundedScreen | null;
  ingress: { readonly bytes: Uint8Array; used: number } | null;
  revision: number;
  monitoring: boolean;
  recovered: boolean;
}

export class TerminalCaptureHost {
  private ledger: TerminalReservations | undefined;
  private readonly captures = new Map<string, Capture>();
  /** Why a session of this process has no recorded screen. Facts, no content. */
  private readonly missing = new Map<string, TerminalUnavailable>();
  private readonly retiring = new Set<Charge>();
  private readonly cleanup: Charge[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closing = false;

  constructor(private readonly home: string) {}

  /** Startup admission only. A busy attempt has allocated no model or uncertain reservation. */
  async prepare(
    sessionId: string,
    pty: PTYSession,
    options?: {
      readonly disabled?: boolean;
      readonly onUnavailable?: () => void;
      readonly onAvailable?: () => void;
    },
  ): Promise<boolean> {
    if (options?.disabled || this.closing || this.captures.has(sessionId)) return false;
    this.missing.set(sessionId, 'not_captured');
    if (pty.sessionState !== 'created') return false;
    const deadline = performance.now() + 50;
    let reservation: string;
    let ledger: TerminalReservations;
    for (;;) {
      if (this.closing || this.captures.has(sessionId) || pty.sessionState !== 'created')
        return false;
      try {
        ledger = this.ledger ??= TerminalReservations.open(realpathSync(this.home));
        reservation = ledger.reserveModel(sessionId);
        break;
      } catch (error) {
        const reason =
          error instanceof TerminalReservationError && error.full
            ? 'no_place'
            : error instanceof TerminalReservationError && error.code === 'busy'
              ? 'not_captured'
              : 'storage_unavailable';
        this.missing.set(sessionId, reason);
        if (
          !(error instanceof TerminalReservationError) ||
          error.code !== 'busy' ||
          performance.now() >= deadline ||
          this.closing
        )
          return false;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        await Bun.sleep(Math.min(1, remaining));
        if (performance.now() >= deadline) return false;
      }
    }
    const capture: Capture = {
      sessionId,
      onUnavailable: options?.onUnavailable,
      onAvailable: options?.onAvailable,
      reservation,
      ledger,
      views: new Set(),
      context: null,
      observation: null,
      screen: null,
      ingress: null,
      revision: 0,
      retired: false,
      borrowed: false,
      monitoring: false,
      recovered: false,
      settled: false,
      safeToRelease: true,
      queued: false,
      idle: Promise.resolve(),
    };
    this.mintContext(capture);
    this.captures.set(sessionId, capture);
    capture.observation = pty.observeFromLaunch({
      starting: (size) => {
        capture.screen = new BoundedScreen(size.cols, size.rows, {
          onSuspend: (reason) => this.handleSuspended(capture, reason),
          onRecover: () => this.handleRecovered(capture),
        });
        if (capture.screen.state === 'suspended') {
          this.handleSuspended(
            capture,
            capture.screen.reason === 'geometry' ? 'geometry' : 'backpressure',
          );
        } else if (!capture.screen.available) {
          this.retire(capture);
        }
      },
      output: (bytes) => {
        const screen = capture.screen;
        if (!screen || capture.retired) {
          this.retire(capture);
          return;
        }
        if (screen.state === 'suspended') {
          const recovered = screen.observe(bytes);
          if (this.screenRetired(screen)) this.retire(capture);
          else if (recovered) this.monitor(capture);
          return;
        }
        if (!this.ingest(capture, bytes)) {
          if (capture.screen?.state !== 'suspended') this.retire(capture);
        } else if (!this.advance(capture)) {
          this.retire(capture);
        } else {
          this.monitor(capture);
        }
      },
      resized: (size) => {
        const screen = capture.screen;
        if (!screen || capture.retired) {
          this.retire(capture);
          return;
        }
        if (screen.state === 'suspended') {
          screen.resize(size.cols, size.rows);
          if (this.screenRetired(screen)) this.retire(capture);
          return;
        }
        if (!this.flushIngress(capture)) {
          if (capture.screen?.state === 'suspended') {
            capture.screen.resize(size.cols, size.rows);
            if (this.screenRetired(capture.screen)) this.retire(capture);
          } else {
            this.retire(capture);
          }
          return;
        }
        if (!screen.resize(size.cols, size.rows)) {
          if (capture.screen?.state !== 'suspended') this.retire(capture);
          return;
        }
        if (!this.advance(capture)) this.retire(capture);
        else this.monitor(capture);
      },
      ended: () => this.retire(capture, undefined, { notify: false }),
      unavailable: () => this.retire(capture),
    });
    if (!capture.observation || this.closing || pty.sessionState !== 'created') {
      this.retire(capture, undefined, { notify: false });
      return false;
    }
    this.missing.delete(sessionId);
    return true; // Prepared, not a claim that a running/current screen is available yet.
  }

  private screenRetired(screen: BoundedScreen): boolean {
    return screen.state === 'retired';
  }

  private mintContext(capture: Capture): TerminalCaptureContext {
    const host = this;
    const context: TerminalCaptureContext = Object.freeze({
      get revision() {
        return capture.revision;
      },
      get available() {
        return capture.context === context && host.available(capture);
      },
      borrow: () => (capture.context === context ? host.borrow(capture) : null),
      reserveView: (device: string, connection: string) => {
        if (capture.context !== context) throw new TerminalReservationError('unavailable');
        return host.reserveView(capture, device, connection);
      },
    });
    capture.context = context;
    return context;
  }

  private handleSuspended(capture: Capture, reason: BoundedScreenSuspendReason): void {
    if (capture.retired || this.captures.get(capture.sessionId) !== capture) return;
    capture.ingress = null;
    capture.recovered = false;
    for (const view of capture.views) this.retireView(view);
    const alreadySuspended = this.missing.get(capture.sessionId) === 'suspended';
    this.missing.set(capture.sessionId, 'suspended');
    if (!alreadySuspended) {
      queueMicrotask(() => logError(`[terminal] suspended: ${reason}`));
      capture.onUnavailable?.();
    }
  }

  private handleRecovered(capture: Capture): void {
    if (
      capture.retired ||
      this.captures.get(capture.sessionId) !== capture ||
      capture.screen?.state !== 'live'
    )
      return;
    this.mintContext(capture);
    this.missing.delete(capture.sessionId);
    capture.recovered = true;
    if (!this.advance(capture)) {
      this.retire(capture);
      return;
    }
    queueMicrotask(() => log('[terminal] recovered'));
    capture.onAvailable?.();
  }

  private advance(capture: Capture): boolean {
    if (capture.revision === Number.MAX_SAFE_INTEGER) return false;
    capture.revision++;
    return true;
  }

  private ingest(capture: Capture, bytes: Uint8Array): boolean {
    const screen = capture.screen;
    if (screen?.available && !bytes.byteLength) return true;
    if (!screen?.available) return false;
    if (
      bytes.byteLength >
      SCREEN_LIMITS.queuedBytes - screen.pending.bytes - (capture.ingress?.used ?? 0)
    ) {
      capture.ingress = null;
      screen.suspend('backpressure');
      return false;
    }
    const ingress = capture.ingress;
    if (ingress) {
      if (bytes.byteLength <= ingress.bytes.byteLength - ingress.used) {
        ingress.bytes.set(bytes, ingress.used);
        ingress.used += bytes.byteLength;
        return true;
      }
      if (!this.flushIngress(capture)) return false;
    }
    if (!screen.pending.operations || bytes.byteLength >= INGRESS_BATCH_BYTES)
      return screen.observe(bytes);
    if (screen.pending.operations >= SCREEN_LIMITS.queuedOperations) {
      capture.ingress = null;
      screen.suspend('backpressure');
      return false;
    }
    // Capacity, including unused padding, plus primitive-owned bytes never exceeds 64 KiB.
    const capacity = Math.min(
      INGRESS_BATCH_BYTES,
      SCREEN_LIMITS.queuedBytes - screen.pending.bytes,
    );
    if (capacity < bytes.byteLength) {
      capture.ingress = null;
      screen.suspend('backpressure');
      return false;
    }
    const buffer = new Uint8Array(capacity);
    buffer.set(bytes);
    capture.ingress = { bytes: buffer, used: bytes.byteLength };
    return true;
  }

  private flushIngress(capture: Capture): boolean {
    const ingress = capture.ingress;
    if (!ingress) return !!capture.screen?.available;
    capture.ingress = null;
    // At most 16 KiB of transient handoff storage. Later reads never retain the old batch.
    return !!capture.screen?.observe(ingress.bytes.subarray(0, ingress.used));
  }

  private monitor(capture: Capture): void {
    if (capture.monitoring || !capture.screen || capture.retired) return;
    capture.monitoring = true;
    void capture.screen.whenIdle().then(() => {
      capture.monitoring = false;
      if (capture.retired) return;
      const screen = capture.screen;
      if (!screen || screen.state === 'retired') {
        this.retire(capture);
        return;
      }
      if (screen.state === 'suspended') {
        capture.ingress = null;
        return;
      }
      if (!this.flushIngress(capture)) {
        if (capture.screen?.state !== 'suspended') this.retire(capture);
      } else if (screen.pending.operations) {
        this.monitor(capture);
      }
    });
  }

  private available(capture: Capture): boolean {
    if (capture.retired || this.captures.get(capture.sessionId) !== capture) return false;
    if (capture.observation && !capture.observation.active) {
      this.retire(capture);
      return false;
    }
    if (capture.screen) {
      if (capture.screen.state === 'suspended') return false;
      if (!capture.screen.available) {
        this.retire(capture);
        return false;
      }
    }
    return !!capture.observation?.running && !!capture.screen?.available;
  }

  contextFor(sessionId: string): TerminalCaptureContext | null {
    const capture = this.captures.get(sessionId);
    return capture && this.available(capture) ? capture.context : null;
  }

  /** True when the live session recovered from a prior suspension and peers may clear stale metadata. */
  hasRecovered(sessionId: string): boolean {
    const capture = this.captures.get(sessionId);
    return Boolean(capture?.recovered && this.available(capture));
  }

  private reserveView(capture: Capture, device: string, connection: string): TerminalCaptureView {
    if (!this.available(capture)) throw new TerminalReservationError('unavailable');
    let reservation: string;
    try {
      reservation = capture.ledger.reserveView(capture.reservation, device, connection);
    } catch (error) {
      if (!(error instanceof TerminalReservationError) || error.code !== 'busy')
        this.retire(capture, 'storage_unavailable');
      throw error;
    }
    const view: View = {
      capture,
      ledger: capture.ledger,
      reservation,
      retired: false,
      borrowed: false,
      settled: true,
      safeToRelease: true,
      queued: false,
      idle: Promise.resolve(),
    };
    capture.views.add(view);
    const host = this;
    return Object.freeze({
      get available() {
        return host.viewAvailable(view);
      },
      get retired() {
        return view.retired;
      },
      borrow: () => host.borrowView(view),
      retire: () => host.retireView(view),
    });
  }

  private viewAvailable(view: View): boolean {
    if (view.retired || !this.available(view.capture)) return false;
    try {
      // The strict ledger also validates this row's same-owner model reference.
      if (view.ledger.owns(view.reservation)) return true;
    } catch (error) {
      if (error instanceof TerminalReservationError && error.code === 'busy') return false;
    }
    this.retire(view.capture, 'storage_unavailable');
    return false;
  }

  private borrowView(view: View): BorrowedTerminalFrame | null {
    if (!this.viewAvailable(view)) return null;
    const frame = this.borrow(view.capture);
    if (!frame) return null;
    view.borrowed = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      view.borrowed = false;
      this.queueCleanup(view);
      frame.release();
    };
    return Object.freeze({
      revision: frame.revision,
      snapshot: frame.snapshot,
      picture: frame.picture,
      historyPosition: frame.historyPosition,
      page: frame.page,
      release,
      quarantine: () => {
        if (released) return;
        view.safeToRelease = false;
        frame.quarantine();
        release();
      },
    });
  }

  private retireView(view: View): void {
    if (view.retired) return;
    view.retired = true;
    view.capture.views.delete(view);
    this.retiring.add(view);
    this.queueCleanup(view);
  }

  private borrow(capture: Capture): BorrowedTerminalFrame | null {
    if (
      !this.available(capture) ||
      capture.borrowed ||
      capture.ingress ||
      capture.screen?.pending.operations
    )
      return null;
    try {
      if (!capture.ledger.owns(capture.reservation)) {
        this.retire(capture, 'storage_unavailable');
        return null;
      }
    } catch (error) {
      if (!(error instanceof TerminalReservationError) || error.code !== 'busy')
        this.retire(capture, 'storage_unavailable');
      return null; // A busy quota check permits no frame, and does not invent lost ownership.
    }
    const screen = capture.screen;
    const snapshot = screen?.snapshot();
    if (!screen || !snapshot) {
      if (capture.screen && capture.screen.state !== 'suspended' && !capture.screen.available)
        this.retire(capture);
      return null;
    }
    capture.borrowed = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      capture.borrowed = false;
      this.queueCleanup(capture);
    };
    return Object.freeze({
      revision: capture.revision,
      snapshot,
      picture: () => (released ? null : screen.picture()),
      historyPosition: () => screen.historyPosition(),
      page: (position: TerminalHistoryPosition) => (released ? null : screen.page(position)),
      release,
      quarantine: () => {
        if (released) return;
        capture.safeToRelease = false;
        this.retire(capture);
        release();
      },
    });
  }

  retireSession(sessionId: string): void {
    const capture = this.captures.get(sessionId);
    if (capture) this.retire(capture, undefined, { notify: false });
    this.missing.delete(sessionId);
  }

  /** Why this session's screen cannot be shown; undefined while it is recorded, and when unknown. */
  whyMissing(sessionId: string): TerminalUnavailable | undefined {
    return this.missing.get(sessionId);
  }

  private retire(
    capture: Capture,
    failure?: 'storage_unavailable',
    options?: { readonly notify?: boolean },
  ): void {
    if (capture.retired) return;
    capture.retired = true;
    const wasLive = capture.screen !== null;
    for (const view of capture.views) this.retireView(view);
    if (this.captures.get(capture.sessionId) === capture) {
      this.captures.delete(capture.sessionId);
      const reason =
        failure ??
        (capture.screen?.reason === 'unsupported_screen' ? 'unsupported_screen' : 'not_captured');
      this.missing.set(capture.sessionId, reason);
      if (reason === 'unsupported_screen') {
        const detail = capture.screen?.unsupportedDetail ?? 'no diagnostic';
        // Retirement can start in a PTY callback. Keep log I/O off that callback.
        queueMicrotask(() => logError(`[terminal] unsupported_screen: ${detail}`));
      }
      if (options?.notify !== false && (wasLive || reason !== 'not_captured'))
        capture.onUnavailable?.();
    }
    capture.observation?.dispose();
    capture.observation = null;
    const screen = capture.screen;
    capture.screen = null;
    capture.ingress = null;
    try {
      screen?.retire();
    } catch {
      capture.safeToRelease = false;
    } // Unconfirmed disposal retains charge until process death.
    capture.idle = screen?.whenIdle() ?? Promise.resolve();
    this.retiring.add(capture);
    void capture.idle.then(() => {
      capture.settled = true;
      this.queueCleanup(capture);
    });
  }

  private queueCleanup(capture: Charge): void {
    if (
      !capture.retired ||
      !capture.settled ||
      capture.borrowed ||
      !capture.safeToRelease ||
      capture.queued
    )
      return;
    capture.queued = true;
    this.cleanup.push(capture);
    this.schedule(0);
  }

  private schedule(milliseconds: number): void {
    if (this.closing || this.timer || !this.cleanup.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flushOne();
      this.schedule(250);
    }, milliseconds);
    this.timer.unref();
  }

  /** At most one nonblocking filesystem transaction per scheduled cleanup tick. */
  private flushOne(): void {
    const capture = this.cleanup.shift();
    if (!capture) return;
    try {
      capture.ledger.release(capture.reservation);
      // false leaves any foreign charge untouched; an ambiguous prior release
      // may already have removed our row. Content is disposed in either case.
      capture.queued = false;
      this.retiring.delete(capture);
    } catch {
      this.cleanup.push(capture); // Live metadata debt stays charged; no raw-output I/O or replay.
    }
  }

  async closeAll(): Promise<boolean> {
    this.closing = true;
    for (const capture of this.captures.values())
      this.retire(capture, undefined, { notify: false });
    await Promise.all([...this.retiring].map((capture) => capture.idle));
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const attempts = this.cleanup.length;
    for (let index = 0; index < attempts; index++) this.flushOne();
    // Stop retries after shutdown. Any unconfirmed charge remains until process death.
    return this.retiring.size === 0;
  }
}
