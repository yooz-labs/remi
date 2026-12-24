/** A remote device chooses a session id; only a live local registry chooses its port. */
import {
  type AnswerMessage,
  type AnswerResultOutcome,
  CHAT_ACCEPTANCE_CAPABILITY,
  type HelloAckMessage,
  MESSAGE_DIRECTION,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  type NativeAnswerMessage,
  type ProtocolMessage,
  type SessionListResponseMessage,
  type TerminalViewRequest,
  createHello,
  createPong,
  createSessionListRequest,
  decodeTerminalViewFrame,
  deserialize,
  hasUniqueRootType,
  hubSupport,
  isTerminalViewCandidate,
  relayV2,
  sanitizeClientCapabilities,
  serialize,
} from '@remi/shared';
import {
  RELAY_CHAT_AUTHORITY_HEADER,
  encodeRelayChatAuthority,
} from '../auth/relay-chat-authority';
import { resolveDaemonWsTarget } from '../cli/daemon-target.ts';
import { log } from '../cli/logger.ts';
import type { SecurePushAuthority } from '../notifications/secure-push-store';
import type { LiveSessionEntry, SessionRegistryFile } from '../session/session-registry-file.ts';
import {
  RELAY_TERMINAL_RECEIPT_HEADER,
  RELAY_TERMINAL_RECEIPT_TIMESTAMP,
} from '../terminal/ingress.ts';
import type { TerminalViewResponse } from '../terminal/relay-view.ts';

/** At most this many distinct (child, type) pairs are ever logged per proxy. */
const MAX_LOGGED_UNKNOWN_TYPES = 32;

function incarnation(entry: LiveSessionEntry): string {
  return JSON.stringify([entry.pid, entry.wsPort, entry.startedAt]);
}

function supportsChatAcceptance(hello: HelloAckMessage): boolean {
  return (
    (hello.harness ?? 'claude') === 'claude' &&
    hubSupport(hello, [CHAT_ACCEPTANCE_CAPABILITY]).supported
  );
}

interface ChildList {
  response: SessionListResponseMessage;
  socket: WebSocket;
}

interface TerminalRelay {
  frame(
    socket: WebSocket,
    message: TerminalViewResponse,
    original: string,
    current: () => boolean,
    confirm: () => void,
  ): void;
  nativeReceipt(socket: WebSocket, id: string): void;
  childCancelled(socket: WebSocket, id: string, expired: boolean): void;
  forgetSession(sessionId: string): void;
}

/**
 * The hello this proxy makes for a child: its own device identity and the session to resume, and
 * the end client's `clientCapabilities` (already bounded) when it asked for any (#1818). The
 * child's hello is made here, never forwarded, so this is the only place the list can travel.
 */
export function childHello(
  deviceId: string,
  sessionId: string,
  clientCapabilities: readonly string[],
) {
  return createHello(deviceId, '2.0.0', {
    resumeSessionId: sessionId,
    deviceId,
    ...(clientCapabilities.length > 0 && { clientCapabilities }),
  });
}

/** The root `type` of a frame this build does not register, or null (registered, malformed or not an object). */
function unregisteredType(data: string): string | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null || !hasUniqueRootType(data)) return null;
    const type = (parsed as Record<string, unknown>)['type'];
    if (typeof type !== 'string' || type === '' || Object.hasOwn(MESSAGE_DIRECTION, type))
      return null;
    return type;
  } catch {
    return null;
  }
}

export class ChildProxy {
  private readonly children = new Map<
    string,
    {
      ws: WebSocket;
      port: number;
      generation: string;
      ready: Promise<void>;
      hello: HelloAckMessage | undefined;
      stateOwner: boolean;
      helloDelivered: boolean;
      optedInToChatAcceptance: boolean;
      /** Whether this child was told, in its one hello, that the end client is a native caller. */
      nativeImages: boolean;
      advertisedChatAcceptance: boolean;
    }
  >();
  private closed = false;
  /**
   * What this channel's end client asked for in its own hello (#1818). The child's hello is made
   * here, not forwarded, so the list is carried explicitly; an older hub does not, so its children
   * never send the opt-in messages it cannot decode.
   */
  private clientCapabilities: readonly string[] = [];
  /**
   * Whether any hello of this end client asked for `native_image_ingress`. It never turns back: the
   * owner's opt-in is for native callers, and a later hello must not make this one another kind.
   */
  private nativeImages = false;
  /** What this proxy will put in the hello of every child it opens for its end client (#1818). */
  get forwardedClientCapabilities(): readonly string[] {
    return this.clientCapabilities;
  }
  /** Remember the end client's bounded requested capabilities from its hello (#1818, #1838). */
  setClientCapabilities(capabilities: readonly string[] | undefined): void {
    if (capabilities !== undefined) {
      this.clientCapabilities = sanitizeClientCapabilities(capabilities);
      this.nativeImages ||= this.clientCapabilities.includes(NATIVE_IMAGE_INGRESS_CAPABILITY);
    }
  }
  /** `child:type` pairs already logged as dropped, so one noisy child cannot flood the log. */
  private readonly loggedUnknownTypes = new Set<string>();
  /** A consumed child sequence must never move to a replacement socket on this channel. */
  private retireStateOwner(sessionId: string, ws?: WebSocket): boolean {
    const child = this.children.get(sessionId);
    if (!child?.stateOwner || (ws && child.ws !== ws)) return false;
    this.close();
    this.failed(sessionId, true);
    return true;
  }
  private readonly lists = new Map<
    string,
    {
      sessionId: string;
      ws?: WebSocket;
      resolve: (result: ChildList) => void;
      reject: (error: Error) => void;
    }
  >();
  /** Recent issued replies are correlations, never child invalidations (#1285). */
  private readonly issuedLists = new Set<string>();
  async list(sessionId: string, includeExternal: boolean): Promise<ChildList> {
    const request = createSessionListRequest(includeExternal);
    this.issuedLists.add(request.id);
    if (this.issuedLists.size > 128) {
      const oldest = this.issuedLists.values().next().value;
      if (oldest !== undefined) this.issuedLists.delete(oldest);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<ChildList>((resolve, reject) => {
      this.lists.set(request.id, { sessionId, resolve, reject });
      timer = setTimeout(() => reject(new Error('CHILD_LIST_UNCERTAIN')), 5000);
    });
    // A connection refusal can race the result timeout; observe both promises immediately.
    void result.catch(() => {});
    try {
      await this.send(sessionId, request);
      return await result;
    } finally {
      if (timer) clearTimeout(timer);
      this.lists.delete(request.id);
    }
  }

  /** The hub calls this at aggregate emission, after re-reading the live registry. */
  advertiseChatAcceptance(entry: LiveSessionEntry, list: ChildList): boolean {
    const child = this.children.get(entry.sessionId);
    if (
      this.closed ||
      !this.authorized() ||
      (entry.harness ?? 'claude') !== 'claude' ||
      !child ||
      child.ws !== list.socket ||
      child.ws.readyState !== WebSocket.OPEN ||
      child.generation !== incarnation(entry) ||
      !child.optedInToChatAcceptance ||
      !child.hello ||
      !supportsChatAcceptance(child.hello)
    )
      return false;
    child.advertisedChatAcceptance = true;
    return true;
  }

  private readonly answers = new Map<
    string,
    {
      sessionId: string;
      questionId: string;
      ws?: WebSocket;
      resolve: (outcome: AnswerResultOutcome) => void;
      result: Promise<AnswerResultOutcome>;
      nativeDigest?: string;
    }
  >();
  async answer(message: AnswerMessage): Promise<AnswerResultOutcome> {
    return this.forwardAnswer(message);
  }
  async nativeAnswer(input: NativeAnswerMessage): Promise<AnswerResultOutcome> {
    try {
      const message = relayV2.decodeNativeAnswer(relayV2.encodeNativeAnswer(input));
      const digest = await relayV2.nativeAnswerDigest(message);
      if (Date.now() >= message.expiresAt * 1000) return 'stale';
      return this.forwardAnswer(message, digest);
    } catch {
      return 'stale';
    }
  }
  private async forwardAnswer(
    message: AnswerMessage | NativeAnswerMessage,
    nativeDigest?: string,
  ): Promise<AnswerResultOutcome> {
    if (this.closed || !this.authorized()) return 'uncertain';
    const previous = this.answers.get(message.id);
    if (previous) {
      // Register only one waiter for an id. Ordinary request collisions cannot
      // overwrite a native proof's correlation; an exact proof shares its wait.
      return nativeDigest !== undefined &&
        previous.nativeDigest === nativeDigest &&
        previous.sessionId === message.sessionId &&
        previous.questionId === message.questionId
        ? previous.result
        : 'conflict';
    }
    if (this.answers.size >= 32) return 'busy';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let complete!: (outcome: AnswerResultOutcome) => void;
    const result = new Promise<AnswerResultOutcome>((resolve) => {
      complete = resolve;
    });
    const entry = {
      sessionId: message.sessionId,
      questionId: message.questionId,
      resolve: complete,
      result,
      ...(nativeDigest !== undefined ? { nativeDigest } : {}),
    };
    this.answers.set(message.id, entry);
    const remaining =
      message.type === 'native_answer' ? Math.max(0, message.expiresAt * 1000 - Date.now()) : 10000;
    timer = setTimeout(() => complete('uncertain'), Math.min(10000, remaining));
    let outcome: AnswerResultOutcome;
    try {
      await this.send(message.sessionId, message);
      outcome = await result;
    } catch (error) {
      outcome =
        error instanceof Error && error.message === 'SESSION_NOT_FOUND'
          ? 'session-not-found'
          : 'uncertain';
    } finally {
      if (timer) clearTimeout(timer);
      if (this.answers.get(message.id) === entry) this.answers.delete(message.id);
    }
    // Every coalesced waiter shares `result` (#1201). A send that fails before any child
    // answer_result leaves it unsettled, and its timer is cleared above, so settle it with
    // the first caller's outcome on every exit path. Settling an already settled result is a no-op.
    complete(outcome);
    return outcome;
  }
  private refuseAnswers(sessionId?: string, ws?: WebSocket): void {
    for (const entry of this.answers.values())
      if ((!sessionId || entry.sessionId === sessionId) && (!ws || entry.ws === ws))
        entry.resolve('uncertain');
  }

  constructor(
    private readonly registry: SessionRegistryFile,
    private readonly deviceId: string,
    private readonly receive: (message: ProtocolMessage) => void,
    private readonly failed: (sessionId: string, stateOwnerLost?: boolean) => void,
    private readonly authorized: () => boolean,
    private readonly relayAuthority?: SecurePushAuthority,
    private readonly listChanged?: () => void,
    private readonly localHome?: string,
    private readonly terminal?: TerminalRelay,
  ) {}

  /** A terminal request never opens a child or takes ownership of a chat sequence. */
  sendTerminal(request: TerminalViewRequest, original: string): WebSocket | null {
    const live = this.registry.listLive().find((entry) => entry.sessionId === request.sessionId);
    const child = this.children.get(request.sessionId);
    if (
      !this.terminal ||
      !this.relayAuthority ||
      this.closed ||
      !this.authorized() ||
      !live ||
      !child?.helloDelivered ||
      child.generation !== incarnation(live) ||
      child.ws.readyState !== WebSocket.OPEN ||
      child.ws.bufferedAmount !== 0 ||
      !child.hello ||
      child.hello.attachState !== 'attached' ||
      !hubSupport(child.hello, ['terminal_view']).supported
    )
      return null;
    child.ws.send(original);
    return child.ws;
  }
  async send(sessionId: string, message: ProtocolMessage): Promise<void> {
    // The peer's own list is untrusted input: bound it before it is stored, as the child will.
    if (message.type === 'hello') this.setClientCapabilities(message.clientCapabilities);
    return this.sendToChild(sessionId, { kind: 'message', message });
  }
  /**
   * The original decrypted text of a strict family (file download, image upload, composer). The
   * child's own service decides about it, and from here on owns the state of this channel's sends.
   */
  async sendOriginal(
    sessionId: string,
    original: string,
    options: { readonly image?: boolean } = {},
  ): Promise<void> {
    return this.sendToChild(sessionId, {
      kind: 'original',
      original,
      image: options.image === true,
    });
  }
  private async sendToChild(
    sessionId: string,
    input:
      | { readonly kind: 'message'; readonly message: ProtocolMessage }
      | { readonly kind: 'original'; readonly original: string; readonly image: boolean },
  ): Promise<void> {
    // B2 is structural only; do not allocate/attach a child for this new family.
    if (input.kind === 'message' && input.message.type.startsWith('session_terminal_'))
      throw new Error('TERMINAL_VIEW_UNAVAILABLE');
    const live = this.registry.listLive().find((entry) => entry.sessionId === sessionId);
    if (
      this.closed ||
      !this.authorized() ||
      !live ||
      !Number.isInteger(live.wsPort) ||
      live.wsPort < 1 ||
      live.wsPort > 65535
    ) {
      this.retireStateOwner(sessionId);
      throw new Error('SESSION_NOT_FOUND');
    }
    const generation = incarnation(live);
    const matches = () => {
      const entry = this.registry.listLive().find((entry) => entry.sessionId === sessionId);
      return entry && incarnation(entry) === generation;
    };
    let child = this.children.get(sessionId);
    if (child && child.generation !== generation) {
      if (this.retireStateOwner(sessionId, child.ws)) throw new Error('CHILD_OWNER_RETIRED');
      this.terminal?.forgetSession(sessionId);
      child.ws.close();
      this.children.delete(sessionId);
      if (child.advertisedChatAcceptance) this.listChanged?.();
      child = undefined;
    }
    if (!child) {
      if (this.children.size >= 32) throw new Error('CHILD_CAPACITY');
      const target = resolveDaemonWsTarget('127.0.0.1', live.wsPort, {
        ...(this.localHome !== undefined && { home: this.localHome }),
        expectedPid: live.pid,
      });
      const options = target.options;
      if (!options) throw new Error('LOCAL_CAPABILITY_REQUIRED');
      if (this.relayAuthority)
        options.headers[RELAY_CHAT_AUTHORITY_HEADER] = encodeRelayChatAuthority(
          this.relayAuthority,
        );
      if (this.terminal && this.relayAuthority)
        options.headers[RELAY_TERMINAL_RECEIPT_HEADER] = '1';
      const ws = new WebSocket(target.url, options as never);
      let verified = false;
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('CHILD_UNVERIFIED'));
          ws.close();
        }, 10000);
        ws.onopen = () => {
          if (this.closed || !this.authorized() || !matches()) {
            ws.close();
            return;
          }
          const hello = childHello(this.deviceId, sessionId, this.clientCapabilities);
          const current = this.children.get(sessionId);
          if (current?.ws !== ws) {
            ws.close();
            return;
          }
          current.optedInToChatAcceptance =
            hello.clientCapabilities?.includes(CHAT_ACCEPTANCE_CAPABILITY) === true;
          current.nativeImages =
            hello.clientCapabilities?.includes(NATIVE_IMAGE_INGRESS_CAPABILITY) === true;
          ws.send(serialize(hello));
        };
        ws.onmessage = (event) => {
          if (
            this.closed ||
            !this.authorized() ||
            !matches() ||
            this.children.get(sessionId)?.ws !== ws
          ) {
            this.retireStateOwner(sessionId, ws);
            reject(new Error('CHILD_UNAVAILABLE'));
            ws.close();
            return;
          }
          const original: unknown = event.data;
          if (typeof original === 'string' && isTerminalViewCandidate(original)) {
            const current = this.children.get(sessionId);
            if (!verified || !current?.helloDelivered || !this.terminal || !this.relayAuthority)
              return;
            const message = decodeTerminalViewFrame(original);
            if (!message || !('requestId' in message) || message.sessionId !== sessionId) return;
            const receiptId = message.id;
            const hello = current.hello;
            const canSend = () =>
              !this.closed &&
              this.children.get(sessionId) === current &&
              ws.readyState === WebSocket.OPEN &&
              !!matches() &&
              current.hello?.harnessSessionId === hello?.harnessSessionId &&
              current.hello?.harness === hello?.harness &&
              current.hello?.attachState === 'attached' &&
              hubSupport(current.hello, ['terminal_view']).supported;
            this.terminal.frame(ws, message, original, canSend, () => {
              try {
                ws.send(serialize(createPong(receiptId)));
              } catch {
                // Uncertain proof stays charged at the child until its terminal timeout.
              }
            });
            return;
          }
          const incoming = typeof original === 'string' ? deserialize(original) : null;
          // A verified child may speak a newer protocol: one whose single root `type` is not in this
          // build's registry cannot be a frame of any family this proxy tracks state for (those
          // are registered), so it is dropped with one line instead of closing the child (#1818).
          // A registered type that fails to decode, a duplicate `type` key, an unverified child
          // and non-text frames still close it as before.
          if (!incoming && verified && typeof event.data === 'string') {
            const unknownType = unregisteredType(event.data);
            if (unknownType !== null) {
              const logKey = `${sessionId}:${unknownType.slice(0, 64)}`;
              if (
                !this.loggedUnknownTypes.has(logKey) &&
                this.loggedUnknownTypes.size < MAX_LOGGED_UNKNOWN_TYPES
              ) {
                this.loggedUnknownTypes.add(logKey);
                log(
                  `[ChildProxy] dropped child frames of unknown type ${unknownType.slice(0, 64)} (logged once)`,
                );
              }
              return;
            }
          }
          if (!incoming || incoming.type === 'auth_challenge' || incoming.type === 'auth_result') {
            this.retireStateOwner(sessionId, ws);
            reject(new Error('CHILD_UNVERIFIED'));
            ws.close();
            return;
          }
          if (!verified) {
            if (incoming.type !== 'hello_ack') return;
            if (incoming.sessionId !== sessionId || !incoming.attachState) {
              reject(new Error('CHILD_UNVERIFIED'));
              ws.close();
              return;
            }
            if (this.closed || !this.authorized() || !matches()) {
              reject(new Error('CHILD_UNVERIFIED'));
              ws.close();
              return;
            }
            const child = this.children.get(sessionId);
            if (child) child.hello = incoming;
            verified = true;
            clearTimeout(timer);
            resolve();
          }
          if (incoming.type === 'hello_ack') {
            if (incoming.sessionId !== sessionId || !incoming.attachState) {
              this.retireStateOwner(sessionId, ws);
              reject(new Error('CHILD_UNVERIFIED'));
              ws.close();
              return;
            }
            const current = this.children.get(sessionId);
            if (current) {
              const previous = current.hello;
              current.hello = incoming;
              if (
                current.optedInToChatAcceptance &&
                previous &&
                supportsChatAcceptance(previous) !== supportsChatAcceptance(incoming)
              ) {
                current.advertisedChatAcceptance = false;
                this.listChanged?.();
              }
              if (current.helloDelivered && previous !== incoming) this.receive(incoming);
            }
            return;
          }
          if (incoming.type === 'ping') {
            if (incoming.timestamp === RELAY_TERMINAL_RECEIPT_TIMESTAMP) {
              this.terminal?.nativeReceipt(ws, incoming.id);
              return;
            }
            // The hub is this child's peer. A sessionless remote Pong would
            // reach the machine Connection, not this verified socket (#1202).
            try {
              if (ws.readyState !== WebSocket.OPEN) throw new Error('CHILD_UNAVAILABLE');
              ws.send(serialize(createPong(incoming.id)));
            } catch {
              reject(new Error('CHILD_UNAVAILABLE'));
              ws.close();
            }
            return;
          }
          if (incoming.type === 'pong') {
            this.terminal?.childCancelled(ws, incoming.pingId, incoming.id === incoming.pingId);
            return;
          }
          if (incoming.type === 'detach_session_ack' && incoming.success) {
            this.terminal?.forgetSession(sessionId);
            const child = this.children.get(sessionId);
            if (child?.hello) {
              child.hello = {
                ...child.hello,
                capabilities: child.hello.capabilities?.filter((name) => name !== 'terminal_view'),
              };
            }
          }
          if (incoming.type === 'session_list_response') {
            const list = this.lists.get(incoming.requestId);
            if (list?.sessionId === sessionId && list.ws === ws)
              list.resolve({ response: incoming, socket: ws });
            // Verified current children may invalidate the hub's aggregate, but their
            // unsolicited payload must never bypass its filtering/routing boundary.
            else if (!list && !this.issuedLists.has(incoming.requestId)) this.listChanged?.();
            return;
          }
          if (incoming.type === 'answer_result') {
            const answer = this.answers.get(incoming.requestId);
            if (
              answer?.sessionId === incoming.sessionId &&
              answer.ws === ws &&
              answer.questionId === incoming.questionId &&
              [
                'delivered',
                'session-not-found',
                'stale-binding',
                'stale',
                'uncertain',
                'conflict',
                'busy',
              ].includes(incoming.outcome)
            )
              answer.resolve(incoming.outcome);
            return;
          }
          // Defense before forwarding: the remote relay never receives raw terminal bytes.
          if (
            incoming.type !== 'raw_pty_output' &&
            !incoming.type.startsWith('session_terminal_') &&
            !this.closed
          )
            this.receive(incoming);
        };
        ws.onerror = () => {
          clearTimeout(timer);
          this.retireStateOwner(sessionId, ws);
          reject(new Error('CHILD_UNAVAILABLE'));
        };
        ws.onclose = () => {
          clearTimeout(timer);
          this.retireStateOwner(sessionId, ws);
          reject(new Error('CHILD_UNAVAILABLE'));
          const current = this.children.get(sessionId);
          if (current?.ws === ws) {
            this.children.delete(sessionId);
            this.terminal?.forgetSession(sessionId);
            if (current.advertisedChatAcceptance) this.listChanged?.();
          }
          this.refuseAnswers(sessionId, ws);
          for (const list of this.lists.values())
            if (list.sessionId === sessionId && list.ws === ws)
              list.reject(new Error('CHILD_UNAVAILABLE'));
          if (!this.closed && current?.ws === ws) this.failed(sessionId);
        };
      });
      child = {
        ws,
        port: live.wsPort,
        generation,
        ready,
        hello: undefined,
        stateOwner: false,
        helloDelivered: false,
        optedInToChatAcceptance: false,
        nativeImages: false,
        advertisedChatAcceptance: false,
      };
      this.children.set(sessionId, child);
    }
    await child.ready;
    if (
      this.closed ||
      !this.authorized() ||
      !matches() ||
      this.children.get(sessionId)?.ws !== child.ws ||
      child.ws.readyState !== WebSocket.OPEN
    ) {
      this.retireStateOwner(sessionId, child.ws);
      throw new Error('CHILD_UNAVAILABLE');
    }
    if (input.kind === 'original') {
      // The child applies the owner's opt-in by the one hello it got, perhaps before this client's
      // own. A child that was told otherwise takes no image on this channel.
      if (input.image && child.nativeImages !== this.nativeImages)
        throw new Error('CHILD_IMAGE_POLICY');
      // Consume before the possible raw send, including correlatable malformed/uncertain input.
      child.stateOwner = true;
      try {
        child.ws.send(input.original);
      } catch (error) {
        this.retireStateOwner(sessionId, child.ws);
        throw error;
      }
      return;
    }
    const message = input.message;
    const pendingAnswer = this.answers.get(message.id);
    if (pendingAnswer) pendingAnswer.ws = child.ws;
    const pendingList = this.lists.get(message.id);
    if (pendingList) pendingList.ws = child.ws;
    if (message.type === 'hello') {
      child.helloDelivered = true;
      if (child.hello) this.receive(child.hello);
    } else {
      if (message.type === 'native_answer' && Date.now() >= message.expiresAt * 1000)
        throw new Error('CHILD_PROOF_EXPIRED');
      // Mark before the possible send, including a refused/unavailable writer.
      // A failed send cannot establish non-delivery or grant a replacement counter.
      if (
        message.type === 'chat_submit_request' ||
        message.type === 'browser_link_receiver_request'
      )
        child.stateOwner = true;
      try {
        child.ws.send(serialize(message));
      } catch (error) {
        this.retireStateOwner(sessionId, child.ws);
        throw error;
      }
    }
  }
  close(): void {
    this.closed = true;
    this.refuseAnswers();
    for (const list of this.lists.values()) list.reject(new Error('CHILD_UNAVAILABLE'));
    this.lists.clear();
    this.issuedLists.clear();
    for (const child of this.children.values()) child.ws.close();
    this.children.clear();
  }
}
