/**
 * Hub client census for the `hub_status` broadcast (#650, epic #648): the
 * daemon half of the menu-bar icon state. Tracks every protocol connection's
 * peer class and emits a `hub_status` frame to a newly ack'd connection plus
 * a broadcast to everyone whenever the counts change.
 *
 * Hub-mode only: cli.ts wires the tracker exclusively in the `serveMode`
 * branch; session daemons and wrappers never emit `hub_status`.
 */

import { createHubStatus } from '@remi/shared';
import type {
  HubAutostartState,
  HubKeepAwakeStatus,
  HubPendingQuestion,
  ProtocolMessage,
  UUID,
} from '@remi/shared';
import type { AdapterMetadata } from '../adapters/index.ts';
import { isLoopbackAddress } from '../server/peer-helpers.ts';
import type { AwakeHoldState } from '../session/session-registry-file.ts';
import type { HubQuestionCensus } from './hub-question-census.ts';

/** How often the hub re-reads level 1 while a `keep_awake_status` connection is open. */
export const KEEP_AWAKE_FALLBACK_MS = 5_000;

/**
 * Level 1 on this Mac from the live sessions' own observations (#1805 MH4), each already read
 * through `readAwakeHold` (so a stale hold is `unknown`).
 *
 * - Off macOS: `unsupported`.
 * - Any fresh `holding`: `holding`, with `level1Sessions` only when no session is `unknown`.
 * - Any `unknown` and none holding: `unknown`.
 * - Otherwise the count is known (0): `idle` when a session or, with no sessions, the current
 *   `[awake] level1` would hold; `off` when every session or the file has level 1 off. The file
 *   is never evidence of a hold, only of what a new session would do; `configLevel1` null (the
 *   file does not load) gives `unknown` with no sessions.
 */
export function summarizeLevel1(
  observations: readonly (AwakeHoldState | 'unknown')[],
  platform: NodeJS.Platform,
  configLevel1: boolean | null,
): HubKeepAwakeStatus {
  if (platform !== 'darwin') return { level1: 'unsupported' };
  const holding = observations.filter((state) => state === 'holding').length;
  const unknown = observations.filter((state) => state === 'unknown').length;
  if (holding > 0)
    return unknown > 0 ? { level1: 'holding' } : { level1: 'holding', level1Sessions: holding };
  if (unknown > 0) return { level1: 'unknown' };
  if (observations.length === 0) {
    if (configLevel1 === null) return { level1: 'unknown' };
    return { level1: configLevel1 ? 'idle' : 'off', level1Sessions: 0 };
  }
  return {
    level1: observations.some((state) => state === 'idle') ? 'idle' : 'off',
    level1Sessions: 0,
  };
}

function keepAwakeKey(status: HubKeepAwakeStatus | undefined): string {
  return status ? `${status.level1}:${status.level1Sessions ?? '?'}` : '';
}

/**
 * How a connection counts toward the icon state:
 *  - 'local'    — non-query client on a loopback TCP peer
 *  - 'remote'   — non-query client on a non-loopback peer, or any
 *                 relay-attached client (relay implies remote by definition)
 *  - 'excluded' — query-mode utility clients (remi ls/stop, the menu-bar app
 *                 itself) and non-protocol adapters (telegram)
 */
export type PeerClass = 'local' | 'remote' | 'excluded';

/**
 * Pure classification from adapter connect metadata. Exported for tests.
 *
 * An unknown websocket peer address classifies as REMOTE: overstating remote
 * presence fails visible (the user investigates a filled icon), while
 * understating it would hide a genuinely remote client behind an idle icon.
 */
export function classifyClient(metadata: AdapterMetadata): PeerClass {
  const platformData = metadata.platformData;
  if (!platformData) return 'excluded';
  switch (platformData.kind) {
    case 'telegram':
      return 'excluded';
    case 'relay':
      // Unconditionally remote: RelayPlatformData carries no `mode`, so a
      // hypothetical relay-borne query client cannot be excluded. Currently
      // unreachable (all query utilities connect over plain ws://), noted in
      // the #744 review; fixing properly needs a mode field on the relay
      // platform data.
      return 'remote';
    case 'websocket': {
      if (platformData.mode === 'query') return 'excluded';
      return isLoopbackAddress(platformData.peerAddress) ? 'local' : 'remote';
    }
  }
}

export interface HubClientTrackerDeps {
  /** Send a message to one connection (the post-hello_ack initial frame). */
  readonly send: (connectionId: UUID, message: ProtocolMessage) => void;
  /** Broadcast a message to all connections (count changes). */
  readonly broadcast: (message: ProtocolMessage) => void;
  /**
   * Live child session daemon count + pending-question census
   * (live-sessions registry, #786/#787). Reads the same registry entries
   * the plain session count used to.
   */
  readonly getCensus: () => HubQuestionCensus;
  /**
   * Cheap fs existence check for the `remi --install` login-service artifact
   * (#788). Called fresh on every census build/change-check so installing or
   * uninstalling while the hub is running is picked up on the next
   * broadcast, without a restart.
   */
  readonly getAutostartState: () => HubAutostartState;
  /** REMI_VERSION of the hub process. */
  readonly hubVersion: string;
  /**
   * `hub_status.keepAwake` (#1805 MH4). A connection for which `isEligible` holds (the hub listed
   * `keep_awake_status` on its hello: a signed device on an actual loopback, direct, public
   * listener) gets the field on every `hub_status`; every other connection keeps the shape it had.
   * Eligibility is checked again before each send. While an eligible connection is open the hub
   * re-reads level 1 every {@link KEEP_AWAKE_FALLBACK_MS}, besides the live-sessions watcher, and
   * sends only changes.
   */
  readonly keepAwake?: {
    readonly isEligible: (connectionId: UUID) => boolean;
    readonly read: () => HubKeepAwakeStatus;
    readonly timer?: {
      readonly set: (callback: () => void, intervalMs: number) => unknown;
      readonly clear: (handle: unknown) => void;
    };
  };
}

const REAL_FALLBACK_TIMER = {
  set: (callback: () => void, intervalMs: number): unknown => {
    const handle = setInterval(callback, intervalMs);
    handle.unref?.();
    return handle;
  },
  clear: (handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>),
};

/** Stable, order-independent key for a question-id set, so change detection
 *  (`broadcastIfChanged`) treats "same ids, different array order" as
 *  unchanged but any add/remove as a change. */
function questionIdsKey(questions: readonly HubPendingQuestion[]): string {
  return questions
    .map((q) => q.id)
    .sort()
    .join(',');
}

export class HubClientTracker {
  private readonly clients = new Map<UUID, PeerClass>();
  /** Connections that get `hub_status.keepAwake` (#1805 MH4). */
  private readonly keepAwakeClients = new Set<UUID>();
  private fallbackHandle: unknown = null;
  private readonly deps: HubClientTrackerDeps;
  /**
   * Last counts broadcast, for change detection (sessions, the pending-
   * question id set, and autostart all included). Two different question
   * sets of equal SIZE (#786/#787 — one answered while another arrived in
   * the same beat) must still count as a change, hence the id-set key
   * rather than a bare count. Seeded with the real census at construction —
   * a null sentinel would force a spurious broadcast on the first connect
   * even when nothing changed (#744 review).
   */
  private lastEmitted: {
    local: number;
    remote: number;
    sessions: number;
    questionIds: string;
    autostart: HubAutostartState;
    keepAwake: string;
  };

  constructor(deps: HubClientTrackerDeps) {
    this.deps = deps;
    const census = deps.getCensus();
    this.lastEmitted = {
      local: 0,
      remote: 0,
      sessions: census.sessions,
      questionIds: questionIdsKey(census.questions),
      autostart: deps.getAutostartState(),
      keepAwake: '',
    };
  }

  counts(): {
    localClients: number;
    remoteClients: number;
    sessions: number;
    pendingQuestions: number;
    questions: readonly HubPendingQuestion[];
  } {
    let local = 0;
    let remote = 0;
    for (const cls of this.clients.values()) {
      if (cls === 'local') local++;
      else if (cls === 'remote') remote++;
    }
    const census = this.deps.getCensus();
    return {
      localClients: local,
      remoteClients: remote,
      sessions: census.sessions,
      pendingQuestions: census.questions.length,
      questions: census.questions,
    };
  }

  /**
   * Full census for one broadcast cycle: client + question counts plus a
   * single fresh getAutostartState() fs check. Callers thread the result
   * through statusMessage()/broadcastIfChanged() instead of each re-reading
   * deps, so one onConnect/onDisconnect/refresh() call does exactly one
   * getAutostartState() (and one counts()) rather than two (#788 review).
   */
  private snapshot(): {
    localClients: number;
    remoteClients: number;
    sessions: number;
    pendingQuestions: number;
    questions: readonly HubPendingQuestion[];
    autostart: HubAutostartState;
    keepAwake?: HubKeepAwakeStatus;
  } {
    const keepAwake = this.keepAwakeClients.size > 0 ? this.readKeepAwake() : undefined;
    return {
      ...this.counts(),
      autostart: this.deps.getAutostartState(),
      ...(keepAwake && { keepAwake }),
    };
  }

  /** Level 1 now; a failed read is `unknown`, never a hold. */
  private readKeepAwake(): HubKeepAwakeStatus {
    try {
      return this.deps.keepAwake?.read() ?? { level1: 'unknown' };
    } catch {
      return { level1: 'unknown' };
    }
  }

  /** Whether this connection still gets the field; drops it from the set when it no longer does. */
  private stillKeepAwake(connectionId: UUID): boolean {
    if (!this.keepAwakeClients.has(connectionId)) return false;
    let eligible = false;
    try {
      eligible = this.deps.keepAwake?.isEligible(connectionId) === true;
    } catch {
      eligible = false;
    }
    if (!eligible) {
      this.keepAwakeClients.delete(connectionId);
      this.syncFallback();
    }
    return eligible;
  }

  /** Run the fallback check exactly while an eligible connection is open. */
  private syncFallback(): void {
    const timer = this.deps.keepAwake?.timer ?? REAL_FALLBACK_TIMER;
    if (this.keepAwakeClients.size > 0 && this.fallbackHandle === null) {
      this.fallbackHandle = timer.set(() => this.refresh(), KEEP_AWAKE_FALLBACK_MS);
    } else if (this.keepAwakeClients.size === 0 && this.fallbackHandle !== null) {
      timer.clear(this.fallbackHandle);
      this.fallbackHandle = null;
    }
  }

  /** Stop the fallback timer (hub shutdown). */
  dispose(): void {
    this.keepAwakeClients.clear();
    this.syncFallback();
  }

  /**
   * Track a newly connected client. Every client receives the census exactly
   * ONCE per connect (#744 review): by the time this runs (post-hello_ack),
   * the new connection is already reachable by `broadcast` on every
   * transport (WS server inserts connections at open; relay sets its
   * clientConnectionId before firing onConnect) — so when the counts changed,
   * the broadcast alone covers it, and the direct send is only for connects
   * that changed nothing (e.g. a query-mode monitor).
   */
  onConnect(connectionId: UUID, metadata: AdapterMetadata): void {
    this.clients.set(connectionId, classifyClient(metadata));
    let eligible = false;
    try {
      eligible = this.deps.keepAwake?.isEligible(connectionId) === true;
    } catch {
      eligible = false;
    }
    if (eligible) {
      this.keepAwakeClients.add(connectionId);
      this.syncFallback();
    }
    const snapshot = this.snapshot();
    if (!this.broadcastIfChanged(snapshot)) {
      this.sendStatus(connectionId, snapshot);
    }
  }

  onDisconnect(connectionId: UUID): void {
    const tracked = this.clients.delete(connectionId);
    if (this.keepAwakeClients.delete(connectionId)) this.syncFallback();
    if (tracked) this.broadcastIfChanged(this.snapshot());
  }

  /** Re-check the census after an external change (child session
   *  registered/removed, a session's pendingQuestions changed, or autostart
   *  installed/uninstalled, via the live-sessions watcher, #786/#787/#788). */
  refresh(): void {
    this.broadcastIfChanged(this.snapshot());
  }

  /** The common shape every peer gets; `keepAwake` is added per connection by `sendStatus`. */
  private statusMessage(
    snapshot: ReturnType<HubClientTracker['snapshot']>,
    keepAwake?: HubKeepAwakeStatus,
  ): ProtocolMessage {
    const { keepAwake: _omitted, ...common } = snapshot;
    return createHubStatus({
      ...common,
      hubVersion: this.deps.hubVersion,
      ...(keepAwake && { keepAwake }),
    });
  }

  /** One connection's frame: with `keepAwake` only for a still-eligible connection. */
  private sendStatus(connectionId: UUID, snapshot: ReturnType<HubClientTracker['snapshot']>): void {
    const keepAwake =
      snapshot.keepAwake && this.stillKeepAwake(connectionId) ? snapshot.keepAwake : undefined;
    this.deps.send(connectionId, this.statusMessage(snapshot, keepAwake));
  }

  /**
   * Returns true when a status frame went out. A change in the common counts reaches every peer:
   * as before, by one broadcast while no connection gets `keepAwake`, otherwise one frame per
   * tracked connection so only the eligible ones see the field. A change in `keepAwake` alone
   * reaches only the eligible connections.
   */
  private broadcastIfChanged(snapshot: ReturnType<HubClientTracker['snapshot']>): boolean {
    const { localClients, remoteClients, sessions, questions, autostart } = snapshot;
    const questionIds = questionIdsKey(questions);
    const keepAwake = keepAwakeKey(snapshot.keepAwake);
    const prev = this.lastEmitted;
    const commonChanged =
      prev.local !== localClients ||
      prev.remote !== remoteClients ||
      prev.sessions !== sessions ||
      prev.questionIds !== questionIds ||
      prev.autostart !== autostart;
    const keepAwakeChanged = snapshot.keepAwake !== undefined && prev.keepAwake !== keepAwake;
    if (!commonChanged && !keepAwakeChanged) return false;
    this.lastEmitted = {
      local: localClients,
      remote: remoteClients,
      sessions,
      questionIds,
      autostart,
      keepAwake,
    };
    if (!commonChanged) {
      for (const connectionId of [...this.keepAwakeClients])
        this.sendStatus(connectionId, snapshot);
      return true;
    }
    if (this.keepAwakeClients.size === 0) {
      this.deps.broadcast(this.statusMessage(snapshot));
      return true;
    }
    for (const connectionId of [...this.clients.keys()]) this.sendStatus(connectionId, snapshot);
    return true;
  }
}
