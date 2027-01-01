import { SESSION_ACTIONS_RELAY_CAPABILITY } from '@remi/shared';
/** Hub-owned v2 room. The Worker admits sockets; this host alone grants application authority. */
import {
  type AgentStatus,
  CHAT_MEDIA_CAPABILITY,
  type DiscoverableSession,
  type ImageStagingOperation,
  MESSAGE_DIRECTION,
  type MachineDescriptor,
  type Message,
  MessageIdTracker,
  type NativeAnswerMessage,
  type ProtocolMessage,
  type RelayDeviceRevokeResponseMessage,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  type SessionListRequestMessage,
  type SessionListResponseMessage,
  type TerminalReadRequest,
  UNIFIED_COMPOSER_CAPABILITY,
  type UUID,
  type UnlockedIdentity,
  createAgentOutput,
  createAnswerResult,
  createError,
  createPong,
  createSecurePushRegisterResponse,
  createSecurePushUnregisterResponse,
  createSessionListRequest,
  createSessionListResponse,
  createSessionUpdate,
  decodeChatMediaIngress,
  decodeComposerClearFrame,
  decodeComposerFrame,
  decodeFileDownloadIngress,
  decodeImageStagingIngress,
  deserialize,
  forSessionControlsClient,
  fromBase64,
  generateId,
  hubSupport,
  isChatMediaCandidate,
  isComposerCandidate,
  isComposerClearCandidate,
  isFileDownloadCandidate,
  isImageStagingCandidate,
  isTerminalRead,
  isTerminalViewCandidate,
  now,
  relayV2,
  serialize,
  terminalOperationCapabilities,
} from '@remi/shared';
import type { AdapterEvents, ConnectionAdapter } from '../adapters/connection-adapter.ts';
import {
  DuplicateKeyError,
  type IdentityStore,
  validatePublicKey,
} from '../auth/identity-store.ts';
import { composerClearResult, composerResult } from '../harness/submission-sequence.ts';
import type { RelayMediaLane } from '../media/relay-lane.ts';
import { DEFAULT_PUSH_LEASE_MS } from '../notifications/push-lease.ts';
import { sanitizePushPreferences } from '../notifications/push-preferences.ts';
import {
  type AuthorityVerdict,
  type SecurePushAuthority,
  SecurePushStore,
} from '../notifications/secure-push-store.ts';
import {
  type ProfilePolicySnapshot,
  logPolicyDrop,
  sessionProfileOwner,
} from '../profiles/session-owner.ts';
import { isProfileHidden, profilesInUse } from '../profiles/visibility.ts';
import { AnswerResults } from '../server/answer-results.ts';
import { bindConnectionId } from '../server/client-message-events.ts';
import { Connection } from '../server/connection.ts';
import type { RelayLocalControl } from '../server/websocket-server.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionStore } from '../session/session-store.ts';
import { InterprocessFileLockError } from '../storage/interprocess-file-lock.ts';
import { normalizeSecureRegistration } from '../storage/secure-push-subscriptions.ts';
import { terminalIngress } from '../terminal/ingress.ts';
import type { RelayTerminalView } from '../terminal/relay-view.ts';
import { ChildProxy } from './child-proxy.ts';
import { NotificationDeviceStore } from './notification-device-store.ts';
import { RelayDeviceStore } from './relay-device-store.ts';
import { createRelayLanes } from './relay-lanes.ts';
import { legacyRelayUrlNotice, relayWorkerUrl } from './relay-url.ts';
import { closeUnanswered } from './unanswered-close.ts';
import { WorkerControl } from './worker-control.ts';

const AUTHORITY_GRACE_MS = 2000;
const AUTHORITY_RETRY_MS = 20;

/** A frame whose own strict decoder admits it. The child gets its original text. */
interface StrictIngress {
  readonly requestId: string;
  readonly sessionId: string;
  /** An image upload, which also needs the device's own hello to the machine. */
  readonly image: boolean;
  readonly modelSelection?: boolean;
  /** What the device gets when the frame never left the hub. */
  readonly unavailable: () => ProtocolMessage;
}

/** Null for every other family. `invalid` cannot be correlated, or is no request of a device. */
function strictIngress(bytes: Uint8Array): StrictIngress | 'invalid' | null {
  if (isComposerClearCandidate(bytes)) {
    const request = decodeComposerClearFrame(bytes);
    if (request?.type !== 'composer_clear_request') return 'invalid';
    return {
      requestId: request.id,
      sessionId: request.sessionId,
      image: false,
      unavailable: () => composerClearResult(request, { outcome: 'refused', code: 'unavailable' }),
    };
  }
  if (isComposerCandidate(bytes)) {
    const request = decodeComposerFrame(bytes);
    if (request?.type !== 'composer_submit_request') return 'invalid';
    return {
      requestId: request.id,
      sessionId: request.sessionId,
      image: false,
      modelSelection: request.modelSelection !== undefined,
      unavailable: () => composerResult(request, { outcome: 'refused', code: 'unavailable' }),
    };
  }
  const ingress = isFileDownloadCandidate(bytes)
    ? decodeFileDownloadIngress(bytes)
    : isImageStagingCandidate(bytes)
      ? decodeImageStagingIngress(bytes)
      : null;
  if (ingress === null) return null;
  if (ingress.kind === 'uncorrelatable') return 'invalid';
  const { requestId, sessionId, operation } =
    ingress.kind === 'request'
      ? {
          requestId: ingress.request.id,
          sessionId: ingress.request.sessionId,
          operation: ingress.request.type,
        }
      : ingress.correlation;
  return {
    requestId,
    sessionId,
    image: isUpload(operation),
    // The members keep the order in which v0.9.x clients read them.
    unavailable: () => {
      const envelope = { id: generateId(), timestamp: now(), sessionId, requestId };
      const code = 'unavailable' as const;
      return isUpload(operation)
        ? { type: 'image_upload_refused', ...envelope, operation, code }
        : { type: 'file_fetch_refused', ...envelope, operation, code };
    },
  };
}

const isUpload = (operation: string): operation is ImageStagingOperation =>
  operation.startsWith('image_upload_');

type Offer = {
  id: string;
  owner: string;
  requestId: string;
  policy: relayV2.PairingOffer;
  reserved?: string;
  confirmed?: ((accept: boolean) => void) | undefined;
  fingerprint?: string;
  timer: ReturnType<typeof setTimeout>;
};
const keyBase64 = (key: Uint8Array) => Buffer.from(key).toString('base64');
/**
 * How long an orderly close waits, after the hub's BYE, for the far side to close the pipe
 * (#1225). Closing right after the BYE can reset the connection (Bun 1.3.11's client close), and
 * a reset can make the Worker lose what it had not read yet, the BYE included. A conforming client
 * closes as soon as it has the hub's BYE (the web client: `relay-machine-channel.ts`), which takes
 * one Worker round trip; 2 s leaves room for a slow link and a loaded machine, and bounds what a
 * peer that never closes costs: a revoke, a shutdown or a refused frame waits this long at most.
 */
export const ORDERLY_CLOSE_GRACE_MS = 2000;
/** How long a pipe the hub closed stays connected, so its last frames (a BYE, the Close) can leave. */
const PIPE_CLOSE_LINGER_MS = 1000;
/** Resolve when `promise` does or after `ms`, whichever is first. Never rejects. */
async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
type Peer = {
  answers: AnswerResults;
  answerIds: MessageIdTracker;
  revisions: ReadonlyMap<string, number>;
  orderlyClosing: boolean;
  transportClosing: boolean;
  /** The pipe's end has been handled, whichever side closed it. */
  pipeEnded: boolean;
  /** Resolves once the pipe has closed or failed, whichever side ended it. */
  gone: Promise<void>;
  markGone: () => void;
  ending?: Promise<void>;
  closing?: Promise<void>;
  pendingFrames: number;
  pendingApplications: number;
  pendingSends: number;
  lastSend?: Promise<void> | undefined;
  sendNotice: 'PAYLOAD_TOO_LARGE' | 'SEND_QUEUE_FULL' | undefined;
  historyOverflow: boolean;
  listing: boolean;
  listDirty: boolean;
  listRefreshQueued: boolean;
  listIncludeExternal: boolean;
  cid: string;
  ws: WebSocket;
  cancelled: boolean;
  stage: 'admit' | 'hello' | 'auth' | 'confirm' | 'ready';
  step1?: relayV2.HostStep1;
  step2?: relayV2.HostStep2;
  channel?: relayV2.Channel;
  connection?: Connection;
  proxy?: ChildProxy;
  terminal?: RelayTerminalView;
  terminalAdvertised?: boolean;
  terminalRoutingAck?: ProtocolMessage & { type: 'hello_ack' };
  modelSelectionAdvertised?: boolean;
  media?: RelayMediaLane;
  mediaAdvertised?: boolean;
  key?: string;
  pushAuthority?: SecurePushAuthority;
  scope?: 'full' | 'notification';
  authorityVerdict?: AuthorityVerdict;
  authorityRetry?: Promise<boolean> | undefined;
  authorityUnknownSince?: number | undefined;
  pushMutation?: number;
  revision?: number;
  timer: ReturnType<typeof setTimeout>;
  offers: readonly Offer[];
  policy: readonly relayV2.PairingOffer[];
  receiveTail: Promise<void>;
  historyFailed: Set<string>;
  hubLists: Map<string, (response: SessionListResponseMessage) => void>;
};
export interface HubRelayConfig {
  /** The same authenticated machine snapshot the direct hub replies carry (#1234). */
  machine?: () => MachineDescriptor | undefined;
  relayUrl: string;
  identity: UnlockedIdentity;
  trust: IdentityStore;
  dir: string;
  registry: SessionRegistryFile;
  /**
   * Remote profile policy for the aggregate list (#1749, PR 1828 round 1 F3): the records that
   * name each child's owner, one strict snapshot per list, and a way to run the hub's own list
   * under that snapshot. Required with no default, so a hub that forgets it fails to compile.
   */
  remotePolicy: {
    readonly sessionStore: Pick<SessionStore, 'findByRemiSessionId'>;
    readonly snapshot: () => ProfilePolicySnapshot;
    readonly run: <T>(fn: () => T, snapshot: ProfilePolicySnapshot) => T;
  };
  /**
   * Whether this daemon can actually send a secure push right now (#1200, B5). A subscription
   * is acknowledged only while it can be served: enrolling a device latches legacy push off for
   * good, so a phone registered with no sender would receive nothing at all. Production wires
   * the existence of the secure push service (`cli.ts`); absent, registration is not gated.
   */
  securePushSender?: () => boolean;
  /** Shared notifications.push_lease_hours, in milliseconds (#1272). */
  pushLeaseMs?: number;
  random?: relayV2.Rng;
  ephemeral?: () => Promise<relayV2.EcPair>;
  log?: (message: string) => void;
}
export class HubRelay implements ConnectionAdapter, RelayLocalControl {
  readonly type = 'relay';
  private running = false;
  private control: WorkerControl | undefined;
  private machine: relayV2.Signer | undefined;
  private rid: Uint8Array = new Uint8Array();
  private readonly peers = new Map<string, Peer>();
  /** Peers whose close is still running (a pipe in its orderly grace, #1225), for `stop()`. */
  private readonly closingPeers = new Set<Peer>();
  private readonly drainingTerminalChildren = new Set<() => void>();
  private readonly offers = new Map<string, Offer>();
  private readonly locals = new Map<string, (text: string) => void>();
  private readonly devices: RelayDeviceStore;
  private readonly notificationDevices: NotificationDeviceStore;
  private notificationStorageUnavailable = false;
  private readonly subscriptions: SecurePushStore;
  private stateTail: Promise<unknown> = Promise.resolve();
  private readonly revisions = new Map<string, number>();
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private stable: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private pushLeaseTimer: ReturnType<typeof setInterval> | undefined;
  constructor(
    private readonly cfg: HubRelayConfig,
    private readonly events: Partial<AdapterEvents> = {},
  ) {
    const legacyNotice = legacyRelayUrlNotice(cfg.relayUrl);
    if (legacyNotice) throw new Error(legacyNotice);
    if (
      (cfg.random ?? relayV2.systemRandom) !== relayV2.systemRandom ||
      cfg.ephemeral !== undefined
    )
      throw new Error('RELAY_PRODUCTION_CRYPTO_REQUIRED');
    this.devices = new RelayDeviceStore(cfg.dir, cfg.trust);
    this.notificationDevices = new NotificationDeviceStore(cfg.dir, cfg.trust);
    this.subscriptions = new SecurePushStore(cfg.dir, cfg.trust, 64, {
      ...(cfg.pushLeaseMs === undefined ? {} : { leaseMs: cfg.pushLeaseMs }),
    });
  }
  get connectionCount(): number {
    return [...this.peers.values()].filter((peer) => this.connected(peer)).length;
  }
  get isRunning(): boolean {
    return this.running;
  }
  get notificationReady(): boolean {
    return this.running && this.control?.ready === true;
  }
  /** Direct pairing grants this limited scope only for the captured current grant. */
  async enrollNotifications(
    publicKey: string,
    authorizationEpoch: string,
    mayCommit: () => boolean,
  ): Promise<void> {
    const control = this.control;
    if (!this.notificationReady || !control) throw new Error('HOST_SETUP_REQUIRED');
    await this.serial(async () => {
      const current = () => this.running && this.control === control && mayCommit();
      if (!current() || this.cfg.trust.readAuthorizationEpoch(publicKey) !== authorizationEpoch)
        throw new Error('NOTIFICATION_NOT_AUTHORIZED');
      // Existing full enrollment already permits secure registration. Do not
      // make it depend on or duplicate the separate limited-scope store.
      if (!this.devices.isEnrolled(publicKey))
        await this.notificationDevices.add(
          publicKey,
          authorizationEpoch,
          'Paired notifications',
          current,
        );
      if (!current()) throw new Error('NOTIFICATION_NOT_AUTHORIZED');
      if (!(await control.command({ t: 'enroll', key: new Uint8Array(fromBase64(publicKey)) })))
        throw new Error('HOST_SETUP_REQUIRED');
      if (!current() || this.cfg.trust.readAuthorizationEpoch(publicKey) !== authorizationEpoch)
        throw new Error('NOTIFICATION_NOT_AUTHORIZED');
    });
  }
  /** Revoke notification delivery without removing direct trust or a full relay grant. */
  async revokeNotifications(
    publicKey: string,
    authorizationEpoch: string,
    mayCommit: () => boolean,
  ): Promise<void> {
    await this.serial(async () => {
      if (!mayCommit() || this.cfg.trust.readAuthorizationEpoch(publicKey) !== authorizationEpoch)
        throw new Error('NOTIFICATION_NOT_AUTHORIZED');
      const authority = this.subscriptions.captureAuthority(publicKey);
      if (authority && authority.authorizationEpoch !== authorizationEpoch)
        throw new Error('NOTIFICATION_NOT_AUTHORIZED');
      if (authority) this.subscriptions.unregister(authority);
      if (!this.notificationDevices.removeForAuthority(publicKey, authorizationEpoch, mayCommit))
        throw new Error('NOTIFICATION_NOT_AUTHORIZED');
      for (const peer of this.peers.values())
        if (peer.key === publicKey && peer.scope === 'notification')
          void this.closePeer(peer, true);
      if (!this.devices.isEnrolled(publicKey))
        await this.control?.command({ t: 'revoke', key: new Uint8Array(fromBase64(publicKey)) });
    });
  }
  private log(message: string): void {
    try {
      this.cfg.log?.(message);
    } catch {
      // Diagnostics must not interrupt authorization or transport cleanup.
    }
  }
  async start(): Promise<void> {
    if (this.running) throw new Error('RELAY_ALREADY_STARTED');
    this.machine = await relayV2.signerFromKey(
      this.cfg.identity.privateKey,
      new Uint8Array(fromBase64(this.cfg.identity.publicKeyRaw)),
    );
    this.rid = await relayV2.ridOf(this.machine.publicKey);
    this.running = true;
    const leaseMs = this.cfg.pushLeaseMs ?? DEFAULT_PUSH_LEASE_MS;
    this.pushLeaseTimer = setInterval(
      () => {
        for (const peer of this.peers.values())
          if (peer.stage === 'ready' && this.current(peer)) this.renewPushLease(peer);
      },
      leaseMs > 0 ? Math.min(15 * 60_000, Math.max(1, leaseMs / 3)) : 15 * 60_000,
    );
    this.pushLeaseTimer.unref?.();
    void this.connect();
  }
  private renewPushLease(peer: Peer): void {
    if (!peer.pushAuthority) return;
    try {
      this.subscriptions.renew(peer.pushAuthority);
    } catch {
      // A busy/unreadable store cannot renew; the next tick retries, never cached authority.
      this.log('Secure push lease renewal refused: store unavailable');
    }
  }
  private url(role: 'host' | 'pipe', cid?: string): string {
    return relayWorkerUrl(this.cfg.relayUrl, role, this.rid, cid);
  }
  private async connect(): Promise<void> {
    if (!this.running || !this.machine) return;
    const control = new WorkerControl(
      this.url('host'),
      this.machine,
      this.rid,
      (cid) => {
        if (this.control === control) this.openPeer(cid);
      },
      (cid) => {
        const peer = this.peers.get(cid);
        if (peer) void this.transportEnd(peer);
      },
      () => {
        if (this.control === control) this.lostControl();
      },
    );
    this.control = control;
    try {
      await control.start();
      if (!this.running || this.control !== control) {
        control.stop();
        return;
      }
      await this.serial(async () => {
        // Reconnect enrollment shares the grant/revoke ordering domain. Never
        // reenroll a captured entry after its durable revocation has completed.
        const devices = new Map(
          [...this.notificationControlDevices(), ...this.devices.list()].map((device) => [
            device.publicKey,
            device,
          ]),
        );
        for (const device of devices.values()) {
          if (!this.running || this.control !== control) return;
          const revision = this.revisions.get(device.publicKey) ?? 0;
          if (!this.admittedKey(device.publicKey)) continue;
          const key = new Uint8Array(fromBase64(device.publicKey));
          if (!(await control.command({ t: 'enroll', key })))
            throw new Error('RELAY_ENROLL_REFUSED');
          if (!this.running || this.control !== control) return;
          if (
            revision !== (this.revisions.get(device.publicKey) ?? 0) ||
            !this.admittedKey(device.publicKey)
          ) {
            if (!(await control.command({ t: 'revoke', key })))
              throw new Error('RELAY_REVOKE_UNCERTAIN');
          }
        }
      });
      if (!this.running || this.control !== control) return;
      this.stable = setTimeout(() => {
        if (this.control === control) this.attempts = 0;
      }, 30000);
      this.log('Relay control admitted');
    } catch {
      control.stop();
      if (this.control === control) this.lostControl();
    }
  }
  private lostControl(): void {
    this.control = undefined;
    if (this.stable) clearTimeout(this.stable);
    for (const peer of this.peers.values()) void this.closePeer(peer);
    // Offers are tied to the admitted control generation; secrets never survive reconnect.
    for (const offer of [...this.offers.values()]) this.discard(offer);
    if (!this.running || this.reconnect) return;
    const bytes = relayV2.systemRandom(4);
    const unit = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) / 0xffffffff;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempts++, 5)) * (0.75 + unit * 0.5);
    this.log('Relay control disconnected; reconnect scheduled');
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      void this.connect();
    }, delay);
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stateTail.then(operation);
    this.stateTail = result.catch(() => {});
    return result;
  }
  private active(peer: Peer): boolean {
    return this.running && !peer.cancelled && this.peers.get(peer.cid) === peer;
  }
  private admittedKey(publicKey: string): boolean {
    return this.devices.isEnrolled(publicKey) || this.notificationDevices.isEnrolled(publicKey);
  }
  private notificationControlDevices() {
    try {
      const devices = this.notificationDevices.list();
      this.notificationStorageUnavailable = false;
      return devices;
    } catch {
      // Refuse the damaged scope without disabling independent valid full
      // enrollments. Handshake admission still reads and refuses this store.
      if (!this.notificationStorageUnavailable)
        this.log(
          'Notification enrollment store unreadable; notification-only admission unavailable',
        );
      this.notificationStorageUnavailable = true;
      return [];
    }
  }
  private live(peer: Peer): boolean {
    return (
      this.active(peer) &&
      !peer.transportClosing &&
      !!peer.key &&
      peer.revision === (this.revisions.get(peer.key) ?? 0)
    );
  }
  /** Synchronous consumers may use confirmed authority for this step only. */
  private current(peer: Peer): boolean {
    if (!this.live(peer)) return false;
    if (!peer.pushAuthority) return peer.stage !== 'ready';
    const verdict = this.readAuthority(peer);
    if (verdict === 'busy' || verdict === 'unreadable') this.watchAuthority(peer);
    return verdict === 'current';
  }
  /** Queued work can survive an unknown result. Only the emitter can release it. */
  private canQueue(peer: Peer): boolean {
    if (!this.live(peer)) return false;
    const verdict = this.readAuthority(peer);
    if (verdict === 'busy' || verdict === 'unreadable') this.watchAuthority(peer);
    return verdict !== 'revoked' && this.live(peer);
  }
  private readAuthority(peer: Peer): AuthorityVerdict {
    const verdict =
      peer.pushAuthority && peer.scope
        ? this.subscriptions.checkAuthority(peer.pushAuthority, peer.scope)
        : 'revoked';
    if (verdict !== peer.authorityVerdict) {
      peer.authorityVerdict = verdict;
      if (verdict === 'busy') this.log('Relay authority lock busy; waiting for a fresh read');
      if (verdict === 'unreadable')
        this.log('Relay authority store unreadable; waiting for a fresh read');
      if (verdict === 'revoked') this.log('Relay authority no longer current; failing closed');
    }
    if (verdict === 'busy' || verdict === 'unreadable') {
      peer.authorityUnknownSince ??= performance.now();
    } else {
      peer.authorityUnknownSince = undefined;
      if (verdict === 'revoked' && !peer.cancelled) void this.closePeer(peer, true);
    }
    return verdict;
  }
  private watchAuthority(peer: Peer): void {
    if (peer.authorityRetry || !this.live(peer)) return;
    const retry = this.waitForAuthority(peer);
    peer.authorityRetry = retry;
    void retry
      .then((recovered) => {
        peer.authorityRetry = undefined;
        if (recovered) this.refreshSessionList(peer);
      })
      .catch(() => {
        peer.authorityRetry = undefined;
        return this.closePeer(peer).catch(() => {
          this.log('Relay authority recovery cleanup failed');
        });
      });
  }
  /** The caller owns ordering. The effect runs in the same turn as the successful read. */
  private async waitForAuthority(
    peer: Peer,
    use?: () => void,
    budget?: { remainingMs?: number },
    emitting = false,
  ): Promise<boolean> {
    const allowance = budget?.remainingMs ?? AUTHORITY_GRACE_MS;
    let started: number | undefined;
    let recoveredAt: number | undefined;
    try {
      // An orderly close can drain already numbered frames, subject to the same durable check.
      // The peer cannot authenticate BYE across a gap in counters.
      while (this.live(peer) || (emitting && peer.orderlyClosing && !peer.transportClosing)) {
        if (peer.revision !== (this.revisions.get(peer.key ?? '') ?? 0)) return false;
        const verdict = this.readAuthority(peer);
        if (verdict === 'revoked') return false;
        const now = performance.now();
        const remaining = allowance - (now - (started ?? now));
        if (verdict === 'current') {
          recoveredAt = now;
          if (budget && remaining <= 0) return false;
          use?.();
          return true;
        }
        started ??= now;
        const continuous = (peer.authorityUnknownSince ?? now) + AUTHORITY_GRACE_MS - now;
        if (continuous <= 0) {
          if (this.live(peer)) {
            this.log('Relay authority store unreadable for two seconds; closing channel');
            void this.closePeer(peer, true);
          }
          return false;
        }
        if (budget && remaining <= 0) {
          this.watchAuthority(peer);
          return false;
        }
        const next = budget ? Math.min(remaining, continuous) : continuous;
        await Bun.sleep(Math.min(AUTHORITY_RETRY_MS, next));
      }
      return false;
    } finally {
      if (budget && started !== undefined)
        budget.remainingMs = Math.max(
          0,
          allowance - ((recoveredAt ?? performance.now()) - started),
        );
    }
  }

  private connected(peer: Peer): boolean {
    return peer.stage === 'ready' && this.canQueue(peer);
  }
  private openPeer(cid: string): void {
    if (!this.running || !this.machine || this.peers.has(cid)) return;
    if ([...this.peers.values()].filter((peer) => peer.stage !== 'ready').length >= 8) {
      this.log('Relay handshake capacity refused');
      return;
    }
    let markGone: () => void = () => {};
    const gone = new Promise<void>((resolve) => {
      markGone = resolve;
    });
    const ws = new WebSocket(this.url('pipe', cid));
    ws.binaryType = 'arraybuffer';
    const peer: Peer = {
      cid,
      ws,
      cancelled: false,
      answers: new AnswerResults(),
      answerIds: new MessageIdTracker(),
      orderlyClosing: false,
      transportClosing: false,
      pipeEnded: false,
      gone,
      markGone,
      revisions: new Map(this.revisions),
      pendingFrames: 0,
      pendingApplications: 0,
      pendingSends: 0,
      sendNotice: undefined,
      historyOverflow: false,
      listing: false,
      listDirty: false,
      listRefreshQueued: false,
      listIncludeExternal: false,
      stage: 'admit',
      timer: setTimeout(() => {
        void this.closePeer(peer);
      }, relayV2.HANDSHAKE_TIMEOUT_MS),
      offers: [],
      policy: [],
      receiveTail: Promise.resolve(),
      historyFailed: new Set(),
      hubLists: new Map(),
    };
    this.peers.set(cid, peer);
    let pipeStage = 'nonce';
    ws.onmessage = (event) => {
      const size =
        typeof event.data === 'string'
          ? new TextEncoder().encode(event.data).length
          : event.data instanceof ArrayBuffer
            ? event.data.byteLength
            : Number.POSITIVE_INFINITY;
      if (size > (peer.stage === 'ready' ? relayV2.MAX_FRAME : relayV2.MAX_WORKER_TEXT)) {
        void this.closePeer(peer);
        return;
      }
      if (++peer.pendingFrames > 64) {
        void this.closePeer(peer);
        return;
      }
      peer.receiveTail = peer.receiveTail
        .then(async () => {
          // A closed peer can still finish its authenticated BYE exchange. Check durable
          // authority once after decrypting each active inbound frame (#1999).
          if (!this.active(peer)) {
            // In an orderly close's grace (#1225) the peer's reply BYE still arrives: open it so
            // the stream ends clean. Only the channel reads it; nothing after the hub's BYE is
            // acted on, a data frame here is opened and dropped, and a frame that fails to open
            // fails the channel, which closes the pipe with the failure close.
            if (peer.orderlyClosing && peer.channel && typeof event.data !== 'string')
              await peer.channel.receive(new Uint8Array(event.data)).catch(() => undefined);
            return;
          }
          if (peer.stage === 'admit') {
            const notice = relayV2.decodeNotice(event.data);
            if (pipeStage === 'nonce' && notice.t === 'nonce') {
              pipeStage = 'open';
              const signature = await relayV2.signAdmission(
                this.machine as relayV2.Signer,
                'host',
                this.rid,
                notice.nonce,
              );
              if (this.active(peer))
                ws.send(
                  relayV2.encodeAdmit({
                    key: (this.machine as relayV2.Signer).publicKey,
                    signature,
                  }),
                );
            } else if (pipeStage === 'open' && notice.t === 'open') peer.stage = 'hello';
            else throw new Error('RELAY_PIPE_ORDER');
          } else if (peer.stage === 'hello') {
            const offers = [...this.offers.values()].filter(
              (offer) => !offer.reserved && relayV2.isLiveOffer(offer.policy, Date.now()),
            );
            peer.offers = Object.freeze([...offers]);
            peer.policy = Object.freeze(offers.map((offer) => Object.freeze({ ...offer.policy })));
            const step = await relayV2.hostOnHello(
              { machine: this.machine as relayV2.Signer, random: relayV2.systemRandom },
              event.data,
              { offers: peer.policy, isEnrolled: (key) => this.admittedKey(keyBase64(key)) },
              Date.now(),
            );
            if (!this.active(peer)) {
              step.abort();
              return;
            }
            peer.step1 = step;
            peer.stage = 'auth';
            ws.send(step.helloAck);
          } else if (peer.stage === 'auth') {
            const step = await peer.step1?.onAuth(
              event.data,
              { offers: peer.policy, isEnrolled: (key) => this.admittedKey(keyBase64(key)) },
              Date.now(),
            );
            if (!step) throw new Error('RELAY_PIPE_ORDER');
            if (!this.active(peer)) {
              step.abort();
              return;
            }
            peer.step2 = step;
            if (relayV2.isSmallOrderPublicKey(step.devicePublicKey))
              throw new Error('RELAY_INVALID_KEY');
            peer.key = keyBase64(step.devicePublicKey);
            peer.revision = peer.revisions.get(peer.key) ?? 0;
            let offer: Offer | undefined;
            if (step.offerIndex !== null) {
              offer = peer.offers[step.offerIndex];
              if (
                !offer ||
                this.offers.get(offer.id) !== offer ||
                offer.reserved ||
                !relayV2.isLiveOffer(offer.policy, Date.now()) ||
                !this.locals.has(offer.owner)
              )
                throw new Error('RELAY_OFFER_GONE');
              offer.reserved = cid;
              offer.fingerprint = step.fingerprint;
              peer.stage = 'confirm';
              clearTimeout(peer.timer);
              peer.timer = setTimeout(
                () => {
                  void this.closePeer(peer);
                },
                Math.min(relayV2.PAIR_CONFIRM_TIMEOUT_MS, offer.policy.expiresAtMs - Date.now()),
              );
              const accepted = new Promise<boolean>((resolve) => {
                (offer as Offer).confirmed = resolve;
              });
              this.local(offer.owner, {
                t: 'compare',
                id: offer.requestId,
                offerId: offer.id,
                connectionId: cid,
                fingerprint: step.fingerprint,
                deviceName: step.deviceName,
              });
              if (
                !(await accepted) ||
                !this.current(peer) ||
                !relayV2.isLiveOffer(offer.policy, Date.now())
              )
                throw new Error('RELAY_PAIR_DENIED');
              offer.policy = { ...offer.policy, used: true };
            }
            await this.serial(async () => {
              if (!this.current(peer)) throw new Error('RELAY_CANCELLED');
              await validatePublicKey(peer.key as string);
              if (!this.current(peer)) throw new Error('RELAY_CANCELLED');
              if (offer) {
                try {
                  await this.cfg.trust.addAuthorizedKey(peer.key as string, step.deviceName, () =>
                    this.current(peer),
                  );
                } catch (e) {
                  if (!(e instanceof DuplicateKeyError)) throw e;
                }
                if (!this.current(peer)) throw new Error('RELAY_CANCELLED');
                await this.devices.add(
                  peer.key as string,
                  step.deviceName,
                  () =>
                    this.current(peer) &&
                    this.cfg.trust
                      .loadAuthorizedKeys()
                      .keys.some((key) => key.publicKey === peer.key),
                );
                // Capture before edge enrollment/READY awaits. A same-key
                // regrant or re-pair cannot refresh this channel's authority.
                const captured = this.subscriptions.captureScopedAuthority(peer.key as string);
                if (captured?.scope !== 'full') throw new Error('RELAY_CANCELLED');
                peer.pushAuthority = captured.authority;
                peer.scope = captured.scope;
                if (
                  !this.current(peer) ||
                  !(await this.control?.command({ t: 'enroll', key: step.devicePublicKey }))
                )
                  throw new Error('RELAY_ENROLL_UNCERTAIN');
              } else {
                const captured = this.subscriptions.captureScopedAuthority(peer.key as string);
                if (!captured) throw new Error('RELAY_REVOKED');
                peer.pushAuthority = captured.authority;
                peer.scope = captured.scope;
              }
              if (!(await this.waitForAuthority(peer))) throw new Error('RELAY_CANCELLED');
              const ready = await step.ready(Date.now(), {
                emit: async (frame, current) => {
                  if (peer.orderlyClosing && frame[0] === relayV2.TYPE_BYE) {
                    ws.send(frame);
                    return;
                  }
                  const send = () => {
                    if (current && !current()) throw new Error('CHILD_ATTACHMENT_RETIRED');
                    ws.send(frame);
                  };
                  if (!(await this.waitForAuthority(peer, send, undefined, true)))
                    throw new Error('RELAY_CANCELLED');
                },
                close: (code, reason) => this.closePipe(peer, code, reason),
              });
              const installed = await this.waitForAuthority(peer, () => {
                peer.channel = ready.channel;
                peer.stage = 'ready';
                this.renewPushLease(peer);
                clearTimeout(peer.timer);
                this.install(peer);
                ws.send(ready.ready);
                if (offer) {
                  this.local(offer.owner, {
                    t: 'paired',
                    id: offer.requestId,
                    fingerprint: step.fingerprint,
                  });
                  this.discard(offer);
                }
              });
              if (!installed) {
                await ready.channel.transportClosed();
                void this.closePeer(peer);
              }
            });
          } else if (peer.stage === 'ready') {
            if (typeof event.data === 'string') throw new Error('RELAY_TEXT_AFTER_READY');
            const bytes = await peer.channel?.receive(new Uint8Array(event.data));
            if (bytes === undefined) return;
            if (bytes === null) {
              await this.closePeer(peer, true);
              return;
            }
            await this.waitForAuthority(peer, () => this.receiveApplication(peer, bytes));
          } else throw new Error('RELAY_PIPE_ORDER');
        })
        .catch(() => {
          void this.closePeer(peer);
        })
        .finally(() => {
          peer.pendingFrames--;
        });
    };
    ws.onerror = () => {
      peer.markGone();
      void this.closePeer(peer);
    };
    ws.onclose = (event) =>
      this.pipeEnded(peer, `the far side (${event.code}${event.wasClean ? '' : ', unclean'})`);
  }
  /**
   * The hub's own close of a pipe. The pipe has ended for the hub from here: the Worker answers no
   * Close, so the socket's close event would come only when the linger is over.
   */
  private closePipe(peer: Peer, code: number, reason: string): void {
    const farSideFirst = peer.ws.readyState >= WebSocket.CLOSING;
    closeUnanswered(peer.ws, code, reason, PIPE_CLOSE_LINGER_MS);
    // A pipe the far side is closing already keeps its own code, from the close event.
    if (!farSideFirst) queueMicrotask(() => this.pipeEnded(peer, `the hub (${code})`));
  }
  private pipeEnded(peer: Peer, by: string): void {
    if (peer.pipeEnded) return;
    peer.pipeEnded = true;
    peer.markGone();
    // Who ended the pipe and how this side saw the close (#1225), in a fixed form with no
    // connection id (#1200).
    this.log(`Relay pipe closed by ${by}`);
    void this.transportEnd(peer);
  }
  private receiveApplication(peer: Peer, bytes: Uint8Array): void {
    // Notification-only enrollment grants no general application ingress,
    // including future registered families. Classify before ACKs or effects.
    if (peer.scope === 'notification') {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const message = deserialize(text);
      if (
        !message ||
        ![
          'secure_push_register_request',
          'secure_push_unregister_request',
          'native_answer',
          'ping',
          'pong',
        ].includes(message.type)
      )
        throw new Error('NOTIFICATION_SCOPE');
    }
    if (isTerminalViewCandidate(bytes)) {
      this.routeTerminal(peer, bytes);
      return;
    }
    if (isChatMediaCandidate(bytes)) {
      this.routeMedia(peer, bytes);
      return;
    }
    // Classify and decode original decrypted units before generic parse/ACK/ID tracking.
    const strict = strictIngress(bytes);
    if (strict === 'invalid') throw new Error('RELAY_INVALID_MESSAGE');
    const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let requestId: string;
    let application: () => Promise<void>;
    if (strict) {
      requestId = strict.requestId;
      application = () => this.routeStrict(peer, strict, original);
    } else {
      // Preserve a leading BOM so strict JSON sees the original bytes (#1201).
      const message = deserialize(original);
      if (!message || MESSAGE_DIRECTION[message.type] === 'd2c')
        throw new Error('RELAY_INVALID_MESSAGE');
      requestId = message.id;
      application = () => this.route(peer, message);
    }
    if (peer.pendingApplications >= 32) {
      this.sendRaw(
        peer.cid,
        createError('BUSY', 'Relay application request capacity reached', {
          requestId,
        }),
      );
      return;
    }
    peer.pendingApplications++;
    // Decrypt in order; read-only queries/child waits cannot hold up decisions.
    void application()
      .catch(() => {
        void this.closePeer(peer);
      })
      .finally(() => {
        peer.pendingApplications--;
      });
  }
  private transportEnd(peer: Peer): Promise<void> {
    if (peer.ending) return peer.ending;
    // A ready pipe may have BYE in the wrapper queue, outside Channel.recvTail.
    // Stop application effects immediately, then consume that authenticated tail.
    peer.transportClosing = true;
    if (peer.stage !== 'ready') void this.closePeer(peer);
    peer.ending = (async () => {
      await peer.receiveTail;
      const verdict = await peer.channel?.transportClosed();
      if (verdict === 'unclean' || verdict === 'failed')
        this.log(`Relay delivery uncertain: ${verdict}`);
      await this.closePeer(peer);
    })();
    return peer.ending;
  }
  private install(peer: Peer): void {
    const { terminal, media } = createRelayLanes({
      idle: () =>
        // Distinct stages: queued encryption, received frames awaiting dispatch,
        // running applications (such as answers), and the native transport queue.
        !peer.pendingSends &&
        !peer.pendingFrames &&
        !peer.pendingApplications &&
        !peer.sendNotice &&
        peer.ws.bufferedAmount === 0,
      enqueue: (lane, original, childCurrent) =>
        lane === 'media'
          ? this.enqueueLane(peer, original, lane, childCurrent)
          : this.enqueueTerminal(peer, original, childCurrent),
      refuse: (original) => {
        // As `sendRaw`: the emitter asks again, and on a channel that ends nobody waits for it.
        if (!peer.mediaAdvertised || peer.scope !== 'full' || !this.canQueue(peer)) return true;
        // Half of the queue stays for everything else, however many requests are refused.
        if (peer.pendingSends >= relayV2.MAX_PENDING_SENDS / 2) return false;
        void this.enqueue(peer, new TextEncoder().encode(original));
        return true;
      },
      forwardMedia: (sessionId, original) =>
        peer.proxy?.sendMedia(sessionId, original) ?? 'unavailable',
      loadFailed: (sessionId) => peer.historyOverflow || peer.historyFailed.has(sessionId),
      log: (line) => this.log(line),
    });
    peer.terminal = terminal;
    peer.media = media;
    peer.proxy = new ChildProxy(
      this.cfg.registry,
      peer.key as string,
      (message, current) => {
        if (peer.scope === 'full' || message.type === 'answer_result')
          this.sendRaw(peer.cid, message, false, current);
      },
      (sessionId, stateOwnerLost) => {
        if (stateOwnerLost) {
          // Child receipt state belongs to this exact logical channel. Reconnect
          // the machine before opening any replacement; never replay old input.
          void this.closePeer(peer, true);
          return;
        }
        terminal.forgetSession(sessionId);
        media.forgetSession(sessionId);
        this.sendRaw(
          peer.cid,
          createError('SESSION_NOT_FOUND', 'Child connection closed; pending delivery uncertain', {
            sessionId,
          }),
        );
      },
      // Child replies can enter the encrypted queue during a transient fault. The ordered
      // emitter checks durable authority before any of those bytes leave for the device.
      (lifecycleOnly) => (lifecycleOnly ? this.live(peer) : this.canQueue(peer)),
      peer.pushAuthority,
      () => {
        if (peer.scope !== 'full') return;
        peer.listDirty = true;
        this.refreshSessionList(peer);
      },
      this.cfg.dir,
      {
        frame: (socket, message, original, current) => {
          if (peer.terminalAdvertised) terminal.frame(socket, message, original, current);
        },
        forgetSession: (sessionId, code) => terminal.forgetSession(sessionId, code),
        drains: () => (this.running ? this.drainingTerminalChildren : undefined),
      },
      (use, budget) => this.waitForAuthority(peer, use, budget),
      {
        frame: (socket, message, original, current) => {
          if (peer.mediaAdvertised) media.frame(socket, message, original, current);
        },
        forgetSession: (sessionId) => media.forgetSession(sessionId),
      },
    );
    // This scope intentionally has no application Hello. Its restricted RPCs
    // do not need Connection's general dispatch or its pre-Hello deadline.
    if (peer.scope !== 'full') return;
    peer.connection = new Connection(
      {
        get readyState() {
          return peer.cancelled ? WebSocket.CLOSED : WebSocket.OPEN;
        },
        send: (text) => {
          const message = deserialize(text);
          if (message) this.sendRaw(peer.cid, message);
        },
        close: () => {
          void this.closePeer(peer, true);
        },
      },
      {
        ...bindConnectionId(peer.cid, this.events),
        onConnect: () =>
          this.events.onConnect?.(peer.cid, {
            adapterType: 'relay',
            displayName: 'enrolled-device',
            platformData: { kind: 'relay', code: null },
          }),
        onDisconnect: (reason) => this.events.onDisconnect?.(peer.cid, reason),
      },
      {
        skipHelloAck: true,
        sessionChoicesRelayAuthority: {
          wait: () => this.waitForAuthority(peer),
          current: () => this.current(peer),
        },
        profileUsageRelayCurrent: () => peer.scope === 'full' && this.canQueue(peer),
      },
      peer.cid,
    );
  }
  /** One aggregate at a time, with at most one trailing refresh and no polling (#1285). */
  private refreshSessionList(peer: Peer): void {
    if (peer.scope !== 'full') return;
    if (!peer.listDirty || peer.listing || peer.listRefreshQueued || !this.current(peer)) return;
    peer.listRefreshQueued = true;
    queueMicrotask(() => {
      peer.listRefreshQueued = false;
      if (!peer.listDirty || peer.listing || !this.current(peer) || !peer.proxy) return;
      peer.listDirty = false;
      peer.listing = true;
      void this.sessionList(peer, createSessionListRequest(peer.listIncludeExternal))
        .catch(async () => {
          this.log('Relay session list refresh failed; reconnect required');
          await this.closePeer(peer, true);
        })
        .finally(() => {
          peer.listing = false;
          this.refreshSessionList(peer);
        })
        .catch(() => {
          this.log('Relay session list refresh cleanup failed');
        });
    });
  }
  private async sessionList(peer: Peer, request: SessionListRequestMessage): Promise<void> {
    if (peer.scope !== 'full') throw new Error('NOTIFICATION_SCOPE');
    const deadline = Date.now() + 5000;
    let localTimedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const local = new Promise<SessionListResponseMessage>((resolve) => {
      peer.hubLists.set(request.id, resolve);
      timer = setTimeout(() => {
        localTimedOut = true;
        resolve(createSessionListResponse([], request.id, undefined, this.cfg.machine?.()));
      }, 5000);
    });
    let localResponse: SessionListResponseMessage;
    // One strict configuration read and one sidecar snapshot for the whole aggregate (F2, F3).
    const policy = this.cfg.remotePolicy.snapshot();
    const { profiles, sidecar } = policy;
    try {
      this.cfg.remotePolicy.run(
        () =>
          this.events.onSessionListRequest?.(
            peer.cid,
            request.id,
            request.includeExternal ?? false,
          ),
        policy,
      );
      localResponse = await local;
    } finally {
      if (timer) clearTimeout(timer);
      peer.hubLists.delete(request.id);
    }
    const proxy = peer.proxy;
    if (!proxy || !(await this.waitForAuthority(peer))) return;
    let failed = localTimedOut;
    // Hidden children, and while profiles are in use children with no record yet (L3), are left
    // out before the 32-slot cap, so they neither take a slot nor mark the list partial.
    const recordlessHidden = profilesInUse(profiles);
    const all = this.cfg.registry.listLive().filter((entry) => {
      try {
        const record = this.cfg.remotePolicy.sessionStore.findByRemiSessionId(
          entry.sessionId as UUID,
        );
        if (record === null) return !recordlessHidden;
        return sessionProfileOwner(record, sidecar, profiles).owner !== 'hidden';
      } catch {
        logPolicyDrop('relay list', entry.sessionId, (line) => this.log(line));
        failed = true;
        return false;
      }
    });
    const live = all.slice(0, 32);
    const sessions = new Map(localResponse.sessions.map((session) => [session.sessionId, session]));
    const childLists = new Map<DiscoverableSession, Awaited<ReturnType<ChildProxy['list']>>>();
    if (all.length > live.length) failed = true;
    // Eight private child handshakes at once, finite five-second list waits.
    for (let offset = 0; offset < live.length; offset += 8) {
      const batch = Promise.allSettled(
        live.slice(offset, offset + 8).map(async (entry) => ({
          entry,
          list: await proxy.list(entry.sessionId, request.includeExternal ?? false),
        })),
      );
      let batchTimer: ReturnType<typeof setTimeout> | undefined;
      const responses = await Promise.race([
        batch,
        new Promise<null>((resolve) => {
          batchTimer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
        }),
      ]);
      if (batchTimer) clearTimeout(batchTimer);
      if (responses === null) {
        failed = true;
        break;
      }
      if (!this.live(peer)) return;
      for (const result of responses) {
        if (result.status !== 'fulfilled') {
          failed = true;
          continue;
        }
        const { entry, list } = result.value;
        const current = this.cfg.registry
          .listLive()
          .find((item) => item.sessionId === entry.sessionId);
        if (
          current?.pid !== entry.pid ||
          current.wsPort !== entry.wsPort ||
          current.startedAt !== entry.startedAt
        ) {
          failed = true;
          continue;
        }
        for (const session of list.response.sessions) {
          if (session.profile && isProfileHidden(session.profile.id, profiles)) continue;
          if (
            session.sessionId === entry.sessionId ||
            (request.includeExternal && session.source !== 'daemon')
          ) {
            sessions.set(session.sessionId, session);
            if (
              session.sessionId === entry.sessionId &&
              session.source === 'daemon' &&
              session.canAttach === true &&
              (session.harness ?? 'claude') === 'claude'
            )
              childLists.set(session, list);
          }
        }
      }
    }
    if (failed)
      this.sendRaw(
        peer.cid,
        createError(
          'CHILD_LIST_PARTIAL',
          'Session list is partial: one or more child sessions could not be verified',
          { requestId: request.id },
        ),
      );
    // Relay clients route through this hub. The old aggregate omitted daemonPorts but still
    // leaked each entry's direct endpoint (#1234); preserve machine identity, not child routing.
    const latest = [...sessions.values()].some((session) => session.limitWait)
      ? this.cfg.remotePolicy.snapshot()
      : undefined;
    const liveAtEmission = new Map(
      this.cfg.registry.listLive().map((entry) => [entry.sessionId, entry]),
    );
    const semanticSessions = [...sessions.values()].flatMap((session) => {
      const {
        wsPort: _port,
        daemonHost: _host,
        chatAcceptance: _acceptance,
        limitWait,
        ...semantic
      } = session;
      let currentWait: typeof limitWait;
      if (latest && limitWait) {
        try {
          const record = this.cfg.remotePolicy.sessionStore.findByRemiSessionId(
            session.sessionId as UUID,
          );
          if (
            !record ||
            sessionProfileOwner(record, latest.sidecar, latest.profiles).owner === 'hidden'
          )
            return [];
          if (record.claudeSessionId === session.harnessSessionId) currentWait = limitWait;
        } catch {
          logPolicyDrop('relay wait', session.sessionId, (line) => this.log(line));
          return [];
        }
      }
      const list = childLists.get(session);
      const entry = liveAtEmission.get(session.sessionId);
      return [
        {
          ...semantic,
          ...(currentWait && { limitWait: currentWait }),
          ...(entry &&
            list &&
            proxy.advertiseChatAcceptance(entry, list) && { chatAcceptance: true }),
        },
      ];
    });
    this.sendRaw(
      peer.cid,
      createSessionListResponse(semanticSessions, request.id, undefined, this.cfg.machine?.()),
      true,
    );
  }
  private nextPushMutation(peer: Peer): number {
    const current = peer.pushMutation ?? 0;
    if (current >= Number.MAX_SAFE_INTEGER) throw new Error('RELAY_REQUEST_CAPACITY');
    peer.pushMutation = current + 1;
    return peer.pushMutation;
  }
  /** To the child of its session, as the text the device sent. The hub keeps nothing of it. */
  private async routeStrict(peer: Peer, frame: StrictIngress, original: string): Promise<void> {
    if (!this.live(peer) || peer.scope !== 'full') throw new Error('RELAY_REVOKED');
    try {
      if (!peer.proxy || (frame.modelSelection && !peer.modelSelectionAdvertised))
        throw new Error('CHILD_UNAVAILABLE');
      // That hello says whether this is a native caller, so no image goes ahead of it.
      if (frame.image && peer.connection?.isConnected !== true) throw new Error('RELAY_NO_HELLO');
      await peer.proxy.sendOriginal(frame.sessionId, original, {
        image: frame.image,
        modelSelection: frame.modelSelection === true,
      });
    } catch {
      // sendOriginal consumes ownership before ws.send. A send throw retires that owner
      // and synchronously cancels this peer via install's failed callback. Only a still-current
      // peer can report a failure before the send; a consumed uncertain send stays retired.
      this.sendRaw(peer.cid, frame.unavailable());
    }
  }

  private routeTerminal(peer: Peer, bytes: Uint8Array): void {
    const terminal = peer.terminal;
    if (!peer.terminalAdvertised || !terminal || !peer.proxy || !this.active(peer)) return;
    const ingress = terminalIngress(bytes);
    if (!ingress) return;
    if (ingress.kind === 'malformed') {
      terminal.refuse(ingress.correlation, 'malformed');
      return;
    }
    const request = ingress.request;
    if (terminal.hasRequest(request.id)) {
      this.log('busy');
      return;
    }
    if (request.type === 'session_terminal_close') terminal.closeView(request);
    const correlation = { id: request.id, sessionId: request.sessionId, operation: request.type };
    const refuse = (code: 'busy' | 'unavailable') => terminal.refuse(correlation, code);
    const read = isTerminalRead(request.type);
    const needs = terminalOperationCapabilities(request.type);
    if (
      needs.length &&
      (!peer.terminalRoutingAck || !hubSupport(peer.terminalRoutingAck, needs).supported)
    ) {
      refuse('unavailable');
      return;
    }
    if (terminal.controlFull || (read && terminal.busy)) {
      if (read) terminal.challengeAgain();
      refuse('busy');
      return;
    }
    try {
      // The strict decoder has already checked the original UTF-8 before any conversion.
      const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const outcome = peer.proxy.sendTerminal(request, original);
      if (outcome === 'busy' || outcome === 'unavailable') refuse(outcome);
      else if (read) terminal.begin(request as TerminalReadRequest, outcome);
      else terminal.trackControl(correlation, outcome);
    } catch {
      refuse('unavailable');
    }
  }

  /** The session answers. The hub keeps one chunk at most, and nothing of an image after it. */
  private routeMedia(peer: Peer, bytes: Uint8Array): void {
    const ingress = decodeChatMediaIngress(bytes);
    if (!ingress || !peer.media) throw new Error('RELAY_INVALID_MESSAGE');
    const { media } = peer;
    if (!peer.mediaAdvertised || !peer.proxy || !this.active(peer)) return;
    if (ingress.kind === 'malformed') {
      media.refuse(ingress.correlation, 'malformed');
      return;
    }
    const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    media.request(ingress.request, original);
  }

  private enqueueTerminal(
    peer: Peer,
    original: string,
    childCurrent?: () => boolean,
  ): Promise<void> | undefined {
    return this.enqueueLane(peer, original, 'terminal', childCurrent);
  }

  /** For a lane that waits behind everything else on the channel. */
  private enqueueLane(
    peer: Peer,
    original: string,
    lane: 'terminal' | 'media',
    childCurrent?: () => boolean,
  ): Promise<void> | undefined {
    const authority = peer.pushAuthority;
    if (
      !authority ||
      !peer.channel ||
      !(lane === 'media' ? peer.mediaAdvertised : peer.terminalAdvertised) ||
      peer.scope !== 'full' ||
      !this.active(peer) ||
      peer.transportClosing ||
      peer.revision !== (this.revisions.get(peer.key ?? '') ?? 0)
    )
      throw new Error('RELAY_LANE_UNAVAILABLE');
    // The Channel enforces the hard cap. Leave its last slot for ordinary traffic.
    if (peer.pendingSends >= relayV2.MAX_PENDING_SENDS - 1) return;
    // The emitter rechecks channel authority after encryption. This check protects the
    // original grant and enrollment at counter assignment without closing on a busy lock.
    let known = false;
    let revoked = false;
    let sending: Promise<void> | undefined;
    try {
      return this.cfg.trust.withAuthorizationEpochNonblocking(authority.publicKey, (epoch) => {
        revoked = !this.subscriptions.isCurrentFullAuthorityInsideLock(authority, epoch);
        known = true;
        // The lane checks childCurrent before scheduling. Recheck at counter assignment.
        if (revoked || (childCurrent && !childCurrent())) throw new Error('RELAY_LANE_UNAVAILABLE');
        sending = this.enqueue(peer, new TextEncoder().encode(original));
        return sending;
      });
    } catch (error) {
      // A lock-release failure cannot roll back a counter already assigned.
      if (sending) {
        this.log('unavailable');
        return sending;
      }
      if (revoked) void this.closePeer(peer, true);
      if (known) throw error;
      if (error instanceof InterprocessFileLockError && error.retryable) return;
      // An unreadable store says nothing about the device. A screen has its own receipt for that.
      // For an image the look that starts here ends the channel after two seconds of it, and until
      // then the lane tries again (ADR 0055).
      if (lane === 'terminal' || !this.canQueue(peer)) throw error;
      return;
    }
  }

  private async route(peer: Peer, message: ProtocolMessage): Promise<void> {
    if (!this.live(peer)) throw new Error('RELAY_REVOKED');
    if (message.type === 'native_answer') {
      await this.routeNativeAnswer(peer, message);
      return;
    }
    if (message.type === 'secure_push_register_request') {
      const authority = peer.pushAuthority;
      if (!authority) throw new Error('RELAY_REVOKED');
      if (this.cfg.securePushSender?.() === false) {
        this.log('Secure push registration refused: no secure push sender');
        this.sendRaw(
          peer.cid,
          createSecurePushRegisterResponse(message.id, { success: false, error: 'UNSUPPORTED' }),
        );
        return;
      }
      const allowed = [
        'type',
        'id',
        'timestamp',
        'token',
        'environment',
        'pushPublicKey',
        'keyVersion',
        'pushPrefs',
        'renewExpired',
      ];
      let registration: ReturnType<typeof normalizeSecureRegistration>;
      try {
        if (message.renewExpired !== undefined && typeof message.renewExpired !== 'boolean')
          throw new Error('INVALID_SUBSCRIPTION');
        if (Object.keys(message).some((key) => !allowed.includes(key)))
          throw new Error('INVALID_SUBSCRIPTION');
        const prefs = message.pushPrefs;
        if (
          prefs &&
          typeof prefs === 'object' &&
          Object.hasOwn(prefs, 'usageWarning') &&
          typeof prefs.usageWarning !== 'boolean'
        )
          throw new Error('INVALID_SUBSCRIPTION');
        registration = normalizeSecureRegistration({
          token: message.token,
          environment: message.environment,
          pushPublicKey: message.pushPublicKey,
          keyVersion: message.keyVersion,
          // Existing preferences retain their tolerant B7 defaults.
          pushPrefs: sanitizePushPreferences(message.pushPrefs),
        });
      } catch {
        this.sendRaw(
          peer.cid,
          createSecurePushRegisterResponse(message.id, {
            success: false,
            error: 'INVALID_SUBSCRIPTION',
          }),
        );
        return;
      }
      const mutation = this.nextPushMutation(peer);
      const result = await this.subscriptions.register(
        authority,
        registration,
        () =>
          this.active(peer) &&
          !peer.transportClosing &&
          peer.stage === 'ready' &&
          peer.pushMutation === mutation &&
          peer.pushAuthority === authority,
        message.renewExpired === true ||
          (peer.scope === 'full' && message.renewExpired === undefined),
      );
      // register's commit callback is inside the authorization lock: use only
      // in-memory lifecycle state there, never current()'s nested disk lock.
      this.sendRaw(peer.cid, createSecurePushRegisterResponse(message.id, result));
      return;
    }
    if (message.type === 'secure_push_unregister_request') {
      const authority = peer.pushAuthority;
      if (!authority) throw new Error('RELAY_REVOKED');
      let result: Parameters<typeof createSecurePushUnregisterResponse>[1];
      try {
        if (Object.keys(message).some((key) => !['type', 'id', 'timestamp'].includes(key))) {
          result = { success: false, error: 'INVALID_SUBSCRIPTION' };
        } else {
          // Cancel older asynchronous preparation before this synchronous removal.
          this.nextPushMutation(peer);
          result = this.subscriptions.unregister(authority)
            ? { success: true }
            : { success: false, error: 'NOT_AUTHORIZED' };
        }
      } catch {
        result = { success: false, error: 'STORE_ERROR' };
      }
      this.sendRaw(peer.cid, createSecurePushUnregisterResponse(message.id, result));
      return;
    }
    if (peer.scope !== 'full') {
      if (message.type === 'ping') {
        this.sendRaw(peer.cid, createPong(message.id));
        return;
      }
      if (message.type === 'pong') return;
      throw new Error('NOTIFICATION_SCOPE');
    }
    // Heartbeats are machine-scoped even when a legacy decoder preserves extra fields.
    if (message.type === 'ping' || message.type === 'pong') {
      if (
        message.type === 'pong' &&
        (peer.terminal?.pong(message.pingId) || peer.media?.pong(message.pingId))
      )
        return;
      peer.connection?.handleMessage(serialize(message));
      return;
    }
    // The verified child's detach ack repeats this if the child detached independently.
    if (
      message.type === 'compact_request' ||
      message.type === 'handoff_brief_request' ||
      message.type === 'session_controls_update_request'
    ) {
      const requiredHubCapabilities =
        message.type === 'session_controls_update_request'
          ? [SESSION_ACTIONS_RELAY_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY]
          : [SESSION_ACTIONS_RELAY_CAPABILITY];
      const controlsOptedIn =
        message.type !== 'session_controls_update_request' ||
        peer.connection?.connectionClientCapabilities.includes(SESSION_CONTROLS_CAPABILITY) ===
          true;
      if (
        peer.scope === 'full' &&
        peer.connection?.connectionMode !== 'query' &&
        controlsOptedIn &&
        peer.terminalRoutingAck &&
        hubSupport(peer.terminalRoutingAck, requiredHubCapabilities).supported &&
        (await peer.proxy?.sendSessionAction(message))
      )
        return;
      this.sendRaw(
        peer.cid,
        createError('REQUEST_REFUSED', 'Session action attachment unavailable', {
          requestId: message.id,
        }),
      );
      return;
    }
    if (message.type === 'detach_session') {
      peer.terminal?.forgetSession(message.sessionId);
      peer.media?.forgetSession(message.sessionId);
    }
    if (message.type === 'session_list_request') {
      if (peer.listing) {
        this.sendRaw(
          peer.cid,
          createError('BUSY', 'Session list query already active', { requestId: message.id }),
        );
        return;
      }
      peer.listing = true;
      peer.listDirty = false;
      peer.listIncludeExternal = message.includeExternal ?? false;
      try {
        await this.sessionList(peer, message);
      } finally {
        peer.listing = false;
        this.refreshSessionList(peer);
      }
      return;
    }
    if (message.type === 'relay_devices_request') {
      this.sendRaw(peer.cid, {
        type: 'relay_devices_response',
        id: generateId(),
        timestamp: now(),
        requestId: message.id,
        devices: this.devices.list(),
      });
      return;
    }
    if (message.type === 'relay_device_revoke_request') {
      const result = await this.revoke(message.fingerprint);
      this.sendRaw(peer.cid, {
        type: 'relay_device_revoke_response',
        id: generateId(),
        timestamp: now(),
        requestId: message.id,
        fingerprint: message.fingerprint,
        ...result,
      });
      return;
    }
    if (message.type === 'transcript_load_request') {
      if (peer.historyOverflow) {
        this.sendRaw(
          peer.cid,
          createError(
            'DELIVERY_UNCERTAIN',
            'History delivery could not be tracked; reconnect before retrying',
            { requestId: message.id },
          ),
        );
        return;
      }
      peer.historyFailed.delete(message.sessionId);
    }
    const sessionId =
      message.type === 'hello'
        ? message.resumeSessionId
        : 'sessionId' in message
          ? message.sessionId
          : undefined;
    if (typeof sessionId === 'string' && sessionId && message.type !== 'create_session_request') {
      if (message.type === 'answer') {
        const live = this.cfg.registry.listLive().find((entry) => entry.sessionId === sessionId);
        const generation = live
          ? JSON.stringify([live.pid, live.wsPort, live.startedAt])
          : 'missing';
        const result = await peer.answers.run(
          message,
          peer.answerIds.checkAndMark(message.id),
          async () => (peer.proxy ? await peer.proxy.answer(message) : 'uncertain'),
          generation,
        );
        this.sendRaw(peer.cid, result);
        return;
      }
      try {
        await peer.proxy?.send(sessionId, message);
      } catch {
        this.sendRaw(
          peer.cid,
          createError('SESSION_NOT_FOUND', 'Child session unverified; delivery uncertain', {
            sessionId,
          }),
        );
      }
    } else {
      if (message.type === 'hello' && peer.connection?.connectionState === 'connecting') {
        peer.proxy?.setClientCapabilities(message.clientCapabilities);
      }
      await peer.connection?.handleMessage(serialize(message));
    }
  }
  private async routeNativeAnswer(peer: Peer, message: NativeAnswerMessage): Promise<void> {
    const machine = this.machine;
    const key = peer.key;
    try {
      if (!machine || !key) throw new Error('RELAY_NOT_READY');
      await relayV2.verifyNativeAnswer(
        message,
        {
          rid: Buffer.from(this.rid).toString('hex'),
          machinePublicKey: relayV2.b64u(machine.publicKey),
          devicePublicKey: Buffer.from(key, 'base64').toString('base64url'),
        },
        Math.floor(Date.now() / 1000),
      );
    } catch {
      this.sendRaw(
        peer.cid,
        createAnswerResult(message.id, message.sessionId, message.questionId, 'stale'),
      );
      return;
    }
    if (!(await this.waitForAuthority(peer)) || this.machine !== machine || peer.key !== key)
      return;
    let outcome: import('@remi/shared').AnswerResultOutcome = 'uncertain';
    try {
      outcome = (await peer.proxy?.nativeAnswer(message)) ?? 'uncertain';
    } catch {
      // A lost child result never grants permission to send a second answer.
    }
    this.sendRaw(
      peer.cid,
      createAnswerResult(message.id, message.sessionId, message.questionId, outcome),
    );
  }

  private closePeer(peer: Peer, orderly = false): Promise<void> {
    if (peer.closing) return peer.closing;
    if (peer.stage === 'ready' && !peer.cancelled) this.renewPushLease(peer);
    // Stop new work synchronously. The emitter may drain numbered frames before BYE.
    peer.cancelled = true;
    peer.orderlyClosing = orderly;
    clearTimeout(peer.timer);
    peer.step1?.abort();
    peer.step2?.abort();
    peer.terminal?.clear();
    peer.media?.clear();
    peer.proxy?.close();
    for (const [id, resolve] of peer.hubLists) resolve(createSessionListResponse([], id));
    peer.hubLists.clear();
    for (const offer of [...this.offers.values()])
      if (offer.reserved === peer.cid) this.discard(offer);
    peer.closing = (async () => {
      try {
        // The first step is an await, so the `add` below always runs before the `delete`.
        await Promise.resolve();
        let byeSent = false;
        if (orderly && peer.channel) {
          try {
            // Wait for a free queue slot even if all send slots had been occupied.
            await peer.lastSend?.catch(() => {});
            await peer.channel.bye();
            byeSent = true;
          } catch {}
        }
        peer.connection?.close('Relay closed');
        this.peers.delete(peer.cid);
        // After the BYE, leave the close to the far side for a while (#1225): the client closes
        // once it has the BYE, so the pipe ends without this side resetting it.
        if (byeSent) await waitAtMost(peer.gone, ORDERLY_CLOSE_GRACE_MS);
        this.closePipe(
          peer,
          byeSent ? 1000 : relayV2.FAILURE_CLOSE.code,
          byeSent ? '' : relayV2.FAILURE_CLOSE.reason,
        );
        if (peer.channel) await peer.channel.transportClosed();
      } finally {
        this.closingPeers.delete(peer);
      }
    })();
    // The peer leaves `peers` before its grace, so `stop()` finds a closing pipe here. The body
    // removes it in a finally, so nothing else handles this promise: a rejection still reaches
    // the process guard through the callers that `void` it.
    this.closingPeers.add(peer);
    return peer.closing;
  }
  open(id: string, send: (text: string) => void): void {
    this.locals.set(id, send);
  }
  private local(id: string, value: unknown): void {
    this.locals.get(id)?.(JSON.stringify(value));
  }
  message(owner: string, text: string): void {
    void this.localRequest(owner, text).catch(() =>
      this.local(owner, { t: 'error', error: 'RELAY_CONTROL_REFUSED' }),
    );
  }
  private async localRequest(owner: string, text: string): Promise<void> {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (
      !value ||
      typeof value !== 'object' ||
      typeof value['id'] !== 'string' ||
      value['id'].length > 64 ||
      !this.locals.has(owner)
    )
      throw new Error('CONTROL');
    const id = value['id'];
    if (value['t'] === 'pair' && Object.keys(value).length === 2) {
      if (!this.running || !this.control || !this.machine) throw new Error('RELAY_NOT_READY');
      if (this.offers.size >= 8) {
        this.local(owner, { t: 'error', id, error: 'PAIRING_CAPACITY' });
        return;
      }
      const policy = relayV2.createPairingOffer(relayV2.systemRandom, Date.now());
      const offerId = generateId();
      const offer: Offer = {
        id: offerId,
        owner,
        requestId: id,
        policy,
        timer: setTimeout(() => this.discard(offer), 600000),
      };
      this.offers.set(offerId, offer);
      try {
        const hash = await relayV2.admitTagHash(await relayV2.admitTag(policy.secret));
        const ttlSeconds = Math.max(1, Math.floor((policy.expiresAtMs - Date.now()) / 1000));
        if (!(await this.control.command({ t: 'pairing', ticketHash: hash, ttlSeconds })))
          throw new Error('PAIRING_CAPACITY');
        if (
          !this.locals.has(owner) ||
          this.offers.get(offerId) !== offer ||
          !relayV2.isLiveOffer(policy, Date.now())
        )
          return;
        const token = relayV2.encodePairingToken({
          relayUrl: this.cfg.relayUrl,
          machinePublicKey: this.machine.publicKey,
          secret: policy.secret,
          expiresAtSec: Math.floor(policy.expiresAtMs / 1000),
        });
        this.local(owner, { t: 'offer', id, offerId, token });
      } catch {
        this.discard(offer);
        this.local(owner, { t: 'error', id, error: 'PAIRING_REFUSED' });
      }
    } else if (value['t'] === 'confirm' && Object.keys(value).length === 6) {
      const offer = this.offers.get(String(value['offerId']));
      if (
        !offer ||
        offer.owner !== owner ||
        offer.requestId !== id ||
        offer.reserved !== value['connectionId'] ||
        offer.fingerprint !== value['fingerprint'] ||
        typeof value['accept'] !== 'boolean' ||
        !relayV2.isLiveOffer(offer.policy, Date.now())
      )
        throw new Error('CONFIRMATION_REFUSED');
      const confirm = offer.confirmed;
      offer.confirmed = undefined;
      confirm?.(value['accept']);
    } else if (value['t'] === 'devices' && Object.keys(value).length === 2)
      this.local(owner, { t: 'devices', id, devices: this.devices.list() });
    else if (
      value['t'] === 'revoke' &&
      Object.keys(value).length === 3 &&
      typeof value['fingerprint'] === 'string'
    )
      this.local(owner, {
        t: 'revoked',
        id,
        fingerprint: value['fingerprint'],
        ...(await this.revoke(value['fingerprint'])),
      });
    else throw new Error('CONTROL');
  }
  close(owner: string): void {
    this.locals.delete(owner);
    for (const offer of [...this.offers.values()]) if (offer.owner === owner) this.discard(offer);
  }
  private discard(offer: Offer): void {
    if (this.offers.get(offer.id) !== offer) return;
    this.offers.delete(offer.id);
    clearTimeout(offer.timer);
    offer.confirmed?.(false);
    offer.policy.secret.fill(0);
    const peer = offer.reserved ? this.peers.get(offer.reserved) : undefined;
    if (peer && !peer.cancelled && peer.stage !== 'ready') void this.closePeer(peer);
  }
  private async revoke(
    fingerprint: string,
  ): Promise<Pick<RelayDeviceRevokeResponseMessage, 'success' | 'edgeAcknowledged' | 'error'>> {
    if (!/^[0-9a-f]{16}$/.test(fingerprint))
      return { success: false, edgeAcknowledged: false, error: 'NOT_FOUND' };
    const authorized = this.cfg.trust
      .loadAuthorizedKeys()
      .keys.find((key) => key.fingerprint === fingerprint);
    if (!authorized) return { success: false, edgeAcknowledged: false, error: 'NOT_FOUND' };
    this.revisions.set(authorized.publicKey, (this.revisions.get(authorized.publicKey) ?? 0) + 1);
    for (const peer of this.peers.values())
      if (peer.key === authorized.publicKey) void this.closePeer(peer, true);
    return this.serial(async () => {
      try {
        this.cfg.trust.removeAuthorizedKey(fingerprint);
        this.devices.remove(fingerprint);
        this.notificationDevices.remove(fingerprint);
      } catch {
        return { success: false, edgeAcknowledged: false, error: 'STORAGE_ERROR' };
      }
      try {
        if (
          await this.control?.command({
            t: 'revoke',
            key: new Uint8Array(fromBase64(authorized.publicKey)),
          })
        )
          return { success: true, edgeAcknowledged: true };
      } catch {}
      return { success: true, edgeAcknowledged: false, error: 'EDGE_UNVERIFIED' };
    });
  }
  sendMessage(id: string, message: Message): boolean {
    return this.sendRaw(id, createAgentOutput(message));
  }
  sendStatus(id: string, status: AgentStatus, context?: string): boolean {
    return this.sendRaw(id, createSessionUpdate(id, status, context));
  }
  private refuseSemantic(
    peer: Peer,
    message: ProtocolMessage,
    code: 'PAYLOAD_TOO_LARGE' | 'SEND_QUEUE_FULL',
  ): false {
    if ('sessionId' in message && typeof message.sessionId === 'string') {
      if (peer.historyFailed.size < 32 || peer.historyFailed.has(message.sessionId))
        peer.historyFailed.add(message.sessionId);
      else peer.historyOverflow = true;
    }
    peer.sendNotice = code;
    this.log(`Relay semantic send refused: ${code}; delivery uncertain`);
    this.flushNotice(peer);
    return false;
  }
  private flushNotice(peer: Peer): void {
    if (
      !peer.sendNotice ||
      peer.pendingSends >= relayV2.MAX_PENDING_SENDS ||
      !peer.channel ||
      !this.canQueue(peer)
    )
      return;
    const code = peer.sendNotice;
    peer.sendNotice = undefined;
    this.enqueue(
      peer,
      new TextEncoder().encode(
        serialize(createError(code, 'Relay delivery uncertain: semantic message refused')),
      ),
    );
  }
  private enqueue(peer: Peer, bytes: Uint8Array, current?: () => boolean): Promise<void> {
    const channel = peer.channel;
    if (!channel) return Promise.resolve();
    peer.pendingSends++;
    const sending = channel.send(bytes, current);
    peer.lastSend = sending;
    void sending
      .catch(() => {
        this.log('Relay semantic send failed; delivery uncertain');
      })
      .finally(() => {
        peer.pendingSends--;
        if (peer.lastSend === sending) peer.lastSend = undefined;
        this.flushNotice(peer);
      });
    return sending;
  }
  sendRaw(
    id: string,
    message: ProtocolMessage,
    aggregated = false,
    current?: () => boolean,
  ): boolean {
    const peer = this.peers.get(id);
    if (peer && message.type === 'session_list_response' && !aggregated) {
      peer.hubLists.get(message.requestId)?.(message);
      return false;
    }
    if (
      !peer ||
      !peer.channel ||
      message.type === 'raw_pty_output' ||
      message.type.startsWith('session_terminal_')
    )
      return false;
    if (!this.canQueue(peer)) return false;
    if (
      peer.scope === 'notification' &&
      ![
        'secure_push_register_response',
        'secure_push_unregister_response',
        'answer_result',
        'ping',
        'pong',
        'error',
        'ack',
      ].includes(message.type)
    )
      return false;
    if (
      message.type === 'transcript_load_complete' &&
      (peer.historyOverflow || peer.historyFailed.has(message.sessionId))
    )
      return false;
    // This hub's strict ingress decodes the extended composer request and forwards its original bytes.
    let advertised = message;
    if (message.type === 'hello_ack') {
      if (
        message.sessionId === null &&
        peer.scope === 'full' &&
        hubSupport(message, [SESSION_CONTROLS_CAPABILITY, UNIFIED_COMPOSER_CAPABILITY]).supported
      ) {
        advertised = { ...message, composerModelSelection: 'relay' };
      } else if (!peer.modelSelectionAdvertised && message.composerModelSelection !== undefined) {
        const { composerModelSelection: _selection, ...rest } = message;
        advertised = rest;
      }
    }
    const visible = forSessionControlsClient(
      advertised,
      peer.connection?.connectionClientCapabilities ?? [],
    );
    if (!visible) return false;
    const bytes = new TextEncoder().encode(serialize(visible));
    if (bytes.length > relayV2.MAX_PLAINTEXT)
      return this.refuseSemantic(peer, message, 'PAYLOAD_TOO_LARGE');
    if (peer.pendingSends >= relayV2.MAX_PENDING_SENDS)
      return this.refuseSemantic(peer, message, 'SEND_QUEUE_FULL');
    if (message.type === 'hello_ack' && message.sessionId === null && peer.scope === 'full') {
      peer.modelSelectionAdvertised =
        visible.type === 'hello_ack' && visible.composerModelSelection === 'relay';
      peer.terminalAdvertised = hubSupport(message, ['terminal_view_relay']).supported;
      peer.terminalRoutingAck = message;
      peer.mediaAdvertised = hubSupport(message, [CHAT_MEDIA_CAPABILITY]).supported;
    }
    this.enqueue(peer, bytes, current);
    return true;
  }
  broadcast(message: ProtocolMessage): void {
    if (message.type === 'raw_pty_output' || message.type.startsWith('session_terminal_')) return;
    for (const [id, peer] of this.peers) if (peer.scope === 'full') this.sendRaw(id, message);
  }
  hasConnection(id: string): boolean {
    const peer = this.peers.get(id);
    return !!peer && this.connected(peer);
  }
  closeConnection(id: string): boolean {
    const peer = this.peers.get(id);
    if (!peer) return false;
    void this.closePeer(peer, true);
    return true;
  }
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const finish of this.drainingTerminalChildren) finish();
    clearInterval(this.pushLeaseTimer);
    this.pushLeaseTimer = undefined;
    if (this.reconnect) clearTimeout(this.reconnect);
    if (this.stable) clearTimeout(this.stable);
    // Forget the control before closing it: on Bun 1.3.11 its close handler runs inside close(),
    // and while it is still the current control that handler treats the close as a lost control
    // and closes every pipe with the failure close, before the orderly close below (#1225).
    const control = this.control;
    this.control = undefined;
    control?.stop();
    for (const peer of [...this.peers.values()]) void this.closePeer(peer, true);
    // Every close still running, including a pipe that was already in its grace (#1225).
    await Promise.all([...this.closingPeers].map((peer) => peer.closing));
    for (const offer of [...this.offers.values()]) this.discard(offer);
    this.locals.clear();
    await this.stateTail;
  }
}
