/** A remote device chooses a session id; only a live local registry chooses its port. */
import {
  type AnswerMessage,
  type AnswerResultOutcome,
  CHAT_ACCEPTANCE_CAPABILITY,
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaMessage,
  type CompactRequestMessage,
  HANDOFF_BRIEF_CAPABILITY,
  type HandoffBriefRequest,
  type HelloAckMessage,
  MESSAGE_DIRECTION,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  type NativeAnswerMessage,
  type ProtocolMessage,
  SESSION_COMPACTION_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  type SessionControlsUpdateRequestMessage,
  type SessionListResponseMessage,
  TERMINAL_INPUT_CAPABILITY,
  type TerminalReadRequest,
  type TerminalViewRequest,
  UNIFIED_COMPOSER_CAPABILITY,
  createHello,
  createPong,
  createSessionListRequest,
  decodeChatMediaFrame,
  decodeTerminalViewFrame,
  deserialize,
  hasUniqueRootType,
  hubSupport,
  isChatMediaCandidate,
  isTerminalPicture,
  isTerminalRead,
  isTerminalViewCandidate,
  relayV2,
  sanitizeClientCapabilities,
  serialize,
  terminalOperationCapabilities,
  terminalReadCapabilities,
  terminalReadMatches,
} from '@remi/shared';
import {
  RELAY_CHAT_AUTHORITY_HEADER,
  encodeRelayChatAuthority,
} from '../auth/relay-chat-authority';
import { resolveDaemonWsTarget } from '../cli/daemon-target.ts';

type SessionActionRequest =
  | CompactRequestMessage
  | HandoffBriefRequest
  | SessionControlsUpdateRequestMessage;

const SESSION_ACTION_CAPABILITY: Record<SessionActionRequest['type'], string> = {
  compact_request: SESSION_COMPACTION_CAPABILITY,
  handoff_brief_request: HANDOFF_BRIEF_CAPABILITY,
  session_controls_update_request: SESSION_CONTROLS_UPDATE_CAPABILITY,
};

const SESSION_ACTION_RESULT_TYPE: Record<
  SessionActionRequest['type'],
  'compact_result' | 'handoff_brief_result' | 'session_controls_update_result'
> = {
  compact_request: 'compact_result',
  handoff_brief_request: 'handoff_brief_result',
  session_controls_update_request: 'session_controls_update_result',
};
import { log } from '../cli/logger.ts';
import type { SecurePushAuthority } from '../notifications/secure-push-store';
import { ActionRequestIds } from '../session/action-request-ids.ts';
import type { LiveSessionEntry, SessionRegistryFile } from '../session/session-registry-file.ts';
import type { TerminalViewResponse } from '../terminal/relay-view.ts';
import { closeUnanswered } from './unanswered-close.ts';

/** At most this many distinct (child, type) pairs are ever logged per proxy. */
const MAX_LOGGED_UNKNOWN_TYPES = 32;
const TERMINAL_DRAIN_MS = 1000;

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

interface TerminalReceipt {
  read?: TerminalReadRequest | undefined;
  awaitingPong: boolean;
  finish?: () => void;
}

interface TerminalRelay {
  frame(
    socket: WebSocket,
    message: TerminalViewResponse,
    original: string,
    current: () => boolean,
  ): void;
  forgetSession(sessionId: string, code?: 'binding_changed' | 'unavailable'): void;
  drains(): Set<() => void> | undefined;
}

/** The lane of the images of all sessions on this channel (ADR 0054). */
interface MediaRelay {
  frame(
    socket: WebSocket,
    message: ChatMediaMessage,
    original: string,
    current: () => boolean,
  ): void;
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

/** Whether the child counts this family, and refuses a number that does not follow the last one. */
function numbered(
  input:
    | { readonly kind: 'original' }
    | { readonly kind: 'message'; readonly message: ProtocolMessage },
): boolean {
  return (
    input.kind === 'original' ||
    input.message.type === 'chat_submit_request' ||
    input.message.type === 'browser_link_receiver_request'
  );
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
      actionEpoch: object;
      actionDetached: boolean;
      optedInToChatAcceptance: boolean;
      /** Whether this child was told, in its one hello, that the end client is a native caller. */
      nativeImages: boolean;
      advertisedChatAcceptance: boolean;
      receipt: TerminalReceipt;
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
    const deadline = performance.now() + 5000;
    const { promise: result, resolve, reject } = Promise.withResolvers<ChildList>();
    const entry: NonNullable<ReturnType<typeof this.lists.get>> = { sessionId, resolve, reject };
    this.lists.set(request.id, entry);
    const timer = setTimeout(() => reject(new Error('CHILD_LIST_UNCERTAIN')), 5000);
    void this.sendToChild(sessionId, {
      kind: 'message',
      message: request,
      stillPending: () => this.lists.get(request.id) === entry && performance.now() < deadline,
    }).catch(reject);
    try {
      return await result;
    } finally {
      clearTimeout(timer);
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
    if (this.closed || !this.authorized(true)) return 'uncertain';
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
    const { promise: result, resolve } = Promise.withResolvers<AnswerResultOutcome>();
    let pending = true;
    const complete = (outcome: AnswerResultOutcome) => {
      pending = false;
      resolve(outcome);
    };
    const entry: NonNullable<ReturnType<typeof this.answers.get>> = {
      sessionId: message.sessionId,
      questionId: message.questionId,
      resolve: complete,
      result,
      ...(nativeDigest !== undefined ? { nativeDigest } : {}),
    };
    this.answers.set(message.id, entry);
    const remaining =
      message.type === 'native_answer' ? Math.max(0, message.expiresAt * 1000 - Date.now()) : 10000;
    const timeout = Math.min(10000, remaining);
    const deadline = performance.now() + timeout;
    const timer = setTimeout(() => complete('uncertain'), timeout);
    void this.sendToChild(message.sessionId, {
      kind: 'message',
      message,
      stillPending: () =>
        pending && this.answers.get(message.id) === entry && performance.now() < deadline,
    }).catch((error: unknown) =>
      complete(
        error instanceof Error && error.message === 'SESSION_NOT_FOUND'
          ? 'session-not-found'
          : 'uncertain',
      ),
    );
    try {
      return await result;
    } finally {
      clearTimeout(timer);
      if (this.answers.get(message.id) === entry) this.answers.delete(message.id);
    }
  }
  private refuseAnswers(sessionId?: string, ws?: WebSocket): void {
    for (const entry of this.answers.values())
      if ((!sessionId || entry.sessionId === sessionId) && (!ws || entry.ws === ws))
        entry.resolve('uncertain');
  }

  constructor(
    private readonly registry: SessionRegistryFile,
    private readonly deviceId: string,
    private readonly receive: (message: ProtocolMessage, current?: () => boolean) => void,
    private readonly failed: (sessionId: string, stateOwnerLost?: boolean) => void,
    private readonly authorized: (lifecycleOnly?: boolean) => boolean,
    private readonly relayAuthority?: SecurePushAuthority,
    private readonly listChanged?: () => void,
    private readonly localHome?: string,
    private readonly terminal?: TerminalRelay,
    private readonly waitForAuthorization?: (
      use: () => void,
      budget: { remainingMs?: number },
    ) => Promise<boolean>,
    private readonly media?: MediaRelay,
  ) {}

  /** The child of a session that this device is attached to and that lists `capability`. */
  private attachedChild(sessionId: string, ...capabilities: string[]) {
    const live = this.registry.listLive().find((entry) => entry.sessionId === sessionId);
    const child = this.children.get(sessionId);
    return this.relayAuthority &&
      !this.closed &&
      this.authorized(true) &&
      live &&
      child?.helloDelivered &&
      child.generation === incarnation(live) &&
      child.ws.readyState === WebSocket.OPEN &&
      child.hello?.attachState === 'attached' &&
      hubSupport(child.hello, capabilities).supported
      ? child
      : null;
  }
  private readonly actionIds = new ActionRequestIds(512);
  private readonly actions = new Map<
    string,
    {
      request: SessionActionRequest;
      ws: WebSocket;
      binding: string;
      epoch: object;
      capability: string;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  /** Actions use only the existing verified attachment, without taking sequence ownership. */
  async sendSessionAction(request: SessionActionRequest): Promise<boolean> {
    const { id, sessionId } = request;
    const capability = SESSION_ACTION_CAPABILITY[request.type];
    const child = this.attachedChild(sessionId, capability);
    const binding = child?.hello?.harnessSessionId ?? child?.hello?.claudeSessionId;
    const epoch = child?.actionEpoch;
    if (
      !child ||
      child.actionDetached ||
      !binding ||
      !epoch ||
      !this.waitForAuthorization ||
      !this.actionIds.claim(id)
    )
      return false;
    let sent = false;
    try {
      await this.waitForAuthorization(() => {
        const current = this.attachedChild(sessionId, capability);
        if (
          current !== child ||
          current.actionDetached ||
          current.actionEpoch !== epoch ||
          (current.hello?.harnessSessionId ?? current.hello?.claudeSessionId) !== binding
        )
          return;
        const timer = setTimeout(() => this.forgetAction(id), 80_000);
        this.actions.set(id, { request, ws: child.ws, binding, epoch, capability, timer });
        try {
          child.ws.send(serialize(request));
          sent = true;
        } catch {
          this.forgetAction(id);
        }
      }, {});
      return sent;
    } finally {
      if (!sent) this.actionIds.settle(id);
    }
  }

  private forgetAction(id: string): void {
    const action = this.actions.get(id);
    if (action) clearTimeout(action.timer);
    this.actions.delete(id);
    this.actionIds.settle(id);
  }

  /** A terminal request never opens a child or takes ownership of a chat sequence. */
  sendTerminal(request: TerminalViewRequest, original: string): WebSocket | 'busy' | 'unavailable' {
    const child =
      this.terminal &&
      this.attachedChild(
        request.sessionId,
        'terminal_view',
        ...terminalOperationCapabilities(request.type),
      );
    if (!child) return 'unavailable';
    if (child.ws.bufferedAmount !== 0) return 'busy';
    child.ws.send(original);
    if (isTerminalRead(request.type)) child.receipt.read = request as TerminalReadRequest;
    return child.ws;
  }
  /**
   * Nor does a request for an image. While a message to the session waits for its authority or for
   * the child, this one is `busy`: it goes neither ahead of that message nor behind it. An answer
   * whose result is still open is no such message, because it left when it was written.
   */
  sendMedia(sessionId: string, original: string): WebSocket | 'busy' | 'unavailable' {
    if (this.sendTails.has(sessionId)) return 'busy';
    const child = this.media && this.attachedChild(sessionId, CHAT_MEDIA_CAPABILITY);
    if (!child) return 'unavailable';
    if (child.ws.bufferedAmount !== 0) return 'busy';
    child.ws.send(original);
    return child.ws;
  }
  private forgetSession(sessionId: string, code?: 'binding_changed' | 'unavailable'): void {
    const child = this.children.get(sessionId);
    if (child) child.actionEpoch = {};
    for (const [id, action] of this.actions)
      if (action.request.sessionId === sessionId) this.forgetAction(id);
    this.terminal?.forgetSession(sessionId, code);
    // A new conversation is no lost session: the child says what is gone.
    if (code !== 'binding_changed') this.media?.forgetSession(sessionId);
  }
  async send(sessionId: string, message: ProtocolMessage): Promise<void> {
    // The peer's own list is untrusted input: bound it before it is stored, as the child will.
    if (message.type === 'hello') this.setClientCapabilities(message.clientCapabilities);
    if (message.type === 'detach_session') {
      this.forgetSession(sessionId);
      const child = this.children.get(sessionId);
      if (child) {
        child.helloDelivered = false;
        child.actionDetached = true;
      }
    }
    return this.sendToChild(sessionId, { kind: 'message', message });
  }
  /**
   * The original decrypted text of a strict family (file download, image upload, composer). The
   * child's own service decides about it, and from here on owns the state of this channel's sends.
   */
  async sendOriginal(
    sessionId: string,
    original: string,
    options: { readonly image?: boolean; readonly modelSelection?: boolean } = {},
  ): Promise<void> {
    return this.sendToChild(sessionId, {
      kind: 'original',
      original,
      image: options.image === true,
      modelSelection: options.modelSelection === true,
    });
  }
  private readonly sendTails = new Map<string, Promise<void>>();

  private sendToChild(
    sessionId: string,
    input:
      | {
          readonly kind: 'message';
          readonly message: ProtocolMessage;
          readonly stillPending?: () => boolean;
        }
      | {
          readonly kind: 'original';
          readonly original: string;
          readonly image: boolean;
          readonly modelSelection: boolean;
        },
  ): Promise<void> {
    const before = this.sendTails.get(sessionId) ?? Promise.resolve();
    // Charge authority waits during both the hello and the request to one budget.
    const budget: { remainingMs?: number } = {};
    const useAuthority = async (effect: () => void) => {
      if (this.closed || !this.authorized(true)) return false;
      const use = () => {
        if (this.closed) throw new Error('CHILD_UNAVAILABLE');
        effect();
      };
      if (this.waitForAuthorization) return this.waitForAuthorization(use, budget);
      if (!this.authorized()) return false;
      use();
      return true;
    };
    const sent = before.then(() => this.sendOrdered(sessionId, input, useAuthority));
    const tail = sent.then(
      () => undefined,
      () => undefined,
    );
    this.sendTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.sendTails.get(sessionId) === tail) this.sendTails.delete(sessionId);
    });
    return sent;
  }

  private async sendOrdered(
    sessionId: string,
    input:
      | {
          readonly kind: 'message';
          readonly message: ProtocolMessage;
          readonly stillPending?: () => boolean;
        }
      | {
          readonly kind: 'original';
          readonly original: string;
          readonly image: boolean;
          readonly modelSelection: boolean;
        },
    useAuthority: (effect: () => void) => Promise<boolean>,
  ): Promise<void> {
    if (input.kind === 'message' && input.stillPending?.() === false) return;
    // B2 is structural only; do not allocate/attach a child for this new family.
    if (input.kind === 'message' && input.message.type.startsWith('session_terminal_'))
      throw new Error('TERMINAL_VIEW_UNAVAILABLE');
    const live = this.registry.listLive().find((entry) => entry.sessionId === sessionId);
    if (
      this.closed ||
      !this.authorized(true) ||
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
      this.forgetSession(sessionId);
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
      const ws = new WebSocket(target.url, options as never);
      const receipt: TerminalReceipt = { awaitingPong: false };
      ws.addEventListener('ping', () => {
        if (!receipt.awaitingPong) return;
        // Bun answers with the native pong itself. Up to 1.4.2 it does so only after this event,
        // and a close in the same turn drops it. So the receipt counts from the next turn on.
        setImmediate(() => {
          receipt.awaitingPong = false;
          if (!receipt.read) receipt.finish?.();
        });
      });
      let verified = false;
      /** Whether this very socket still has the conversation that it has now. */
      const stillAttached = (...capabilities: string[]) => {
        const current = this.children.get(sessionId);
        const hello = current?.hello;
        return () =>
          !this.closed &&
          !!current &&
          this.children.get(sessionId) === current &&
          ws.readyState === WebSocket.OPEN &&
          !!matches() &&
          current.hello?.harnessSessionId === hello?.harnessSessionId &&
          current.hello?.harness === hello?.harness &&
          current.hello?.attachState === 'attached' &&
          hubSupport(current.hello, capabilities).supported;
      };
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('CHILD_UNVERIFIED'));
          // A stopped child answers no Close; the next request must not find this one still listed.
          closeUnanswered(ws, 1000, '', 0);
        }, 10000);
        ws.onopen = async () => {
          try {
            const sent = await useAuthority(() => {
              const current = this.children.get(sessionId);
              if (current?.ws !== ws || !matches() || ws.readyState !== WebSocket.OPEN)
                throw new Error('CHILD_UNAVAILABLE');
              const hello = childHello(this.deviceId, sessionId, this.clientCapabilities);
              current.optedInToChatAcceptance =
                hello.clientCapabilities?.includes(CHAT_ACCEPTANCE_CAPABILITY) === true;
              current.nativeImages =
                hello.clientCapabilities?.includes(NATIVE_IMAGE_INGRESS_CAPABILITY) === true;
              ws.send(serialize(hello));
            });
            if (!sent) throw new Error('CHILD_UNAVAILABLE');
          } catch (error) {
            reject(error);
            ws.close();
          }
        };
        ws.onmessage = (event) => {
          if (!receipt.finish) {
            const current =
              !this.closed &&
              this.authorized(true) &&
              matches() &&
              this.children.get(sessionId)?.ws === ws;
            if (!current) {
              this.retireStateOwner(sessionId, ws);
              // The authority and state-owner checks can both start draining this socket.
              if (!receipt.finish) {
                reject(new Error('CHILD_UNAVAILABLE'));
                ws.close();
                return;
              }
            }
          }
          const draining = receipt.finish !== undefined;
          const original: unknown = event.data;
          if (typeof original === 'string' && isTerminalViewCandidate(original)) {
            const current = this.children.get(sessionId);
            if (
              !this.terminal ||
              !this.relayAuthority ||
              (!draining && (!verified || !current?.helloDelivered))
            )
              return;
            const message = decodeTerminalViewFrame(original);
            if (!message || !('requestId' in message) || message.sessionId !== sessionId) return;
            const read = receipt.read;
            if (
              read &&
              (message.type === 'session_terminal_closed'
                ? message.viewId === read.viewId
                : message.type !== 'session_terminal_opened' &&
                  message.type !== 'session_terminal_input_result' &&
                  terminalReadMatches(read, message))
            ) {
              receipt.read = undefined;
              if (isTerminalPicture(message.type) || message.type === 'session_terminal_unchanged')
                receipt.awaitingPong = true;
            }
            if (draining && !receipt.read && !receipt.awaitingPong) receipt.finish?.();
            if (draining || !current) return;
            this.terminal.frame(
              ws,
              message,
              original,
              message.type === 'session_terminal_input_result'
                ? stillAttached('terminal_view', TERMINAL_INPUT_CAPABILITY)
                : stillAttached(
                    'terminal_view',
                    ...(read ? terminalReadCapabilities(read.type) : []),
                  ),
            );
            return;
          }
          if (draining) return;
          if (typeof original === 'string' && this.media && isChatMediaCandidate(original)) {
            // Only a session that this device asked for them sends these frames.
            const message = decodeChatMediaFrame(original);
            if (
              this.relayAuthority &&
              this.children.get(sessionId)?.helloDelivered &&
              message?.sessionId === sessionId
            )
              this.media.frame(ws, message, original, stillAttached(CHAT_MEDIA_CAPABILITY));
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
            if (this.closed || !this.authorized(true) || !matches()) {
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
                incoming.attachState === 'attached' &&
                (incoming.harnessSessionId ?? incoming.claudeSessionId)
              )
                current.actionDetached = false;
              if (
                previous &&
                (previous.harness !== incoming.harness ||
                  previous.harnessSessionId !== incoming.harnessSessionId)
              ) {
                this.forgetSession(sessionId, 'binding_changed');
              } else if (
                incoming.attachState !== 'attached' ||
                !hubSupport(incoming, ['terminal_view']).supported
              ) {
                this.terminal?.forgetSession(sessionId);
              }
              if (incoming.attachState !== 'attached') this.forgetSession(sessionId);
              if (
                incoming.attachState !== 'attached' ||
                !hubSupport(incoming, [CHAT_MEDIA_CAPABILITY]).supported
              )
                this.media?.forgetSession(sessionId);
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
          if (incoming.type === 'pong') return;
          if (incoming.type === 'detach_session_ack' && incoming.success) {
            // The hub's detach route also ends the read before forwarding the detach.
            this.forgetSession(sessionId);
            const child = this.children.get(sessionId);
            if (child?.hello) {
              child.actionDetached = true;
              const {
                composerModelSelection: _selection,
                contextUsage: _usage,
                ...hello
              } = child.hello;
              child.hello = {
                ...hello,
                capabilities: child.hello.capabilities?.filter(
                  (name) =>
                    name !== 'terminal_view' &&
                    name !== TERMINAL_INPUT_CAPABILITY &&
                    !terminalReadCapabilities('session_terminal_read_history').includes(name) &&
                    name !== CHAT_MEDIA_CAPABILITY &&
                    name !== SESSION_COMPACTION_CAPABILITY &&
                    name !== HANDOFF_BRIEF_CAPABILITY &&
                    name !== SESSION_CONTROLS_UPDATE_CAPABILITY,
                ),
              };
            }
          }
          if (incoming.type === 'session_rotated') {
            if (incoming.sessionId !== sessionId) return;
            this.forgetSession(sessionId, 'binding_changed');
            const child = this.children.get(sessionId);
            if (child?.hello) {
              const {
                contextUsage: _usage,
                harnessSessionId: _binding,
                claudeSessionId: _claudeBinding,
                transcriptPath: _path,
                composerModelSelection: _selection,
                ...hello
              } = child.hello;
              child.hello = {
                ...hello,
                capabilities: child.hello.capabilities?.filter(
                  (name) =>
                    name !== SESSION_COMPACTION_CAPABILITY &&
                    name !== HANDOFF_BRIEF_CAPABILITY &&
                    name !== SESSION_CONTROLS_UPDATE_CAPABILITY,
                ),
              };
            }
          }
          if (incoming.type === 'session_list_response') {
            // The saved hello is replayed when the client opens the session, so it follows the
            // child's own row: a model changed since the handshake must not come back.
            const child = this.children.get(sessionId);
            const row = incoming.sessions.find((session) => session.sessionId === sessionId);
            if (child?.ws === ws && child.hello) {
              const changedBinding =
                !!row?.harnessSessionId && child.hello.harnessSessionId !== row.harnessSessionId;
              if (changedBinding) this.forgetSession(sessionId, 'binding_changed');
              const {
                controls: _saved,
                contextUsage: _usage,
                composerModelSelection: savedSelection,
                ...hello
              } = child.hello;
              child.hello = {
                ...hello,
                ...(!changedBinding &&
                  savedSelection !== undefined && {
                    composerModelSelection: savedSelection,
                  }),
                ...(changedBinding && {
                  capabilities: hello.capabilities?.filter(
                    (name) =>
                      name !== SESSION_COMPACTION_CAPABILITY &&
                      name !== HANDOFF_BRIEF_CAPABILITY &&
                      name !== SESSION_CONTROLS_UPDATE_CAPABILITY,
                  ),
                }),
                ...(row?.controls && { controls: row.controls }),
                ...(!child.actionDetached &&
                  !changedBinding &&
                  row?.contextUsage && {
                    contextUsage: row.contextUsage,
                  }),
              };
            }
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
          const actionResult =
            incoming.type === 'compact_result' ||
            incoming.type === 'handoff_brief_result' ||
            incoming.type === 'session_controls_update_result';
          const actionErrorId =
            incoming.type === 'error' ? incoming.details?.['requestId'] : undefined;
          const actionId = actionResult ? incoming.requestId : actionErrorId;
          if (typeof actionId === 'string' && (actionResult || this.actionIds.has(actionId))) {
            const action = this.actions.get(actionId);
            if (
              !action ||
              action.ws !== ws ||
              action.request.sessionId !== sessionId ||
              (actionResult &&
                (incoming.sessionId !== sessionId ||
                  SESSION_ACTION_RESULT_TYPE[action.request.type] !== incoming.type)) ||
              (incoming.type === 'error' &&
                incoming.details?.['sessionId'] !== undefined &&
                incoming.details['sessionId'] !== sessionId)
            )
              return;
            void this.waitForAuthorization?.(() => {
              if (this.actions.get(actionId) !== action) return;
              this.forgetAction(actionId);
              const current = () => {
                const child = this.attachedChild(sessionId, action.capability);
                return (
                  child?.ws === ws &&
                  !child.actionDetached &&
                  child.actionEpoch === action.epoch &&
                  (child.hello?.harnessSessionId ?? child.hello?.claudeSessionId) === action.binding
                );
              };
              if (current()) this.receive(incoming, current);
            }, {}).catch(() => {
              if (this.actions.get(actionId) === action) this.forgetAction(actionId);
            });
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
          if (receipt.finish) return receipt.finish();
          this.retireStateOwner(sessionId, ws);
          reject(new Error('CHILD_UNAVAILABLE'));
        };
        ws.onclose = () => {
          clearTimeout(timer);
          if (receipt.finish) return receipt.finish();
          this.retireStateOwner(sessionId, ws);
          reject(new Error('CHILD_UNAVAILABLE'));
          const current = this.children.get(sessionId);
          if (current?.ws === ws) {
            this.children.delete(sessionId);
            // failed() below ends terminal work too, or retires the channel for a state owner.
            if (current.advertisedChatAcceptance) this.listChanged?.();
          }
          this.refuseAnswers(sessionId, ws);
          for (const [id, action] of this.actions) if (action.ws === ws) this.forgetAction(id);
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
        actionEpoch: {},
        actionDetached: false,
        optedInToChatAcceptance: false,
        nativeImages: false,
        advertisedChatAcceptance: false,
        receipt,
      };
      this.children.set(sessionId, child);
    }
    try {
      await child.ready;
    } catch (error) {
      if (this.children.get(sessionId) === child) {
        this.children.delete(sessionId);
        child.ws.close();
      }
      throw error;
    }
    const readyChild = child;
    const sent = await useAuthority(() => {
      if (input.kind === 'message' && input.stillPending?.() === false) return;
      const child = readyChild;
      if (
        this.closed ||
        !matches() ||
        this.children.get(sessionId)?.ws !== child.ws ||
        child.ws.readyState !== WebSocket.OPEN
      ) {
        this.retireStateOwner(sessionId, child.ws);
        throw new Error('CHILD_UNAVAILABLE');
      }
      if (input.kind === 'original') {
        if (
          input.modelSelection &&
          (!child.helloDelivered ||
            child.hello?.attachState !== 'attached' ||
            !child.hello.harnessSessionId ||
            child.hello.composer?.input !== true ||
            (child.hello.composerModelSelection !== 'thread' &&
              child.hello.composerModelSelection !== 'message') ||
            !hubSupport(child.hello, [UNIFIED_COMPOSER_CAPABILITY]).supported)
        )
          throw new Error('CHILD_MODEL_SELECTION_UNAVAILABLE');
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
        if (numbered(input)) child.stateOwner = true;
        try {
          child.ws.send(serialize(message));
        } catch (error) {
          this.retireStateOwner(sessionId, child.ws);
          throw error;
        }
      }
    });
    if (!sent) {
      // The child takes no later number after a missing one, so a new channel has to begin again.
      if (numbered(input)) this.retireStateOwner(sessionId, readyChild.ws);
      throw new Error('CHILD_UNAVAILABLE');
    }
  }
  close(): void {
    this.closed = true;
    for (const id of this.actions.keys()) this.forgetAction(id);
    this.refuseAnswers();
    for (const list of this.lists.values()) list.reject(new Error('CHILD_UNAVAILABLE'));
    this.lists.clear();
    this.issuedLists.clear();
    const children = [...this.children.values()];
    this.children.clear();
    const drains = this.terminal?.drains();
    for (const { ws, receipt } of children) {
      if (drains && ws.readyState === WebSocket.OPEN && (receipt.read || receipt.awaitingPong)) {
        const finish = () => {
          if (!drains.delete(finish)) return;
          clearTimeout(timer);
          if (ws.readyState === WebSocket.OPEN) closeUnanswered(ws, 1000, '', 1000);
        };
        const timer = setTimeout(finish, TERMINAL_DRAIN_MS);
        timer.unref();
        receipt.finish = finish;
        drains.add(finish);
        // A stopped child answers no Close: end its connection after a second.
      } else closeUnanswered(ws, 1000, '', 1000);
    }
  }
}
