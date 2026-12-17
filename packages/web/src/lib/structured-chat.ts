/** One explicit submit, one concrete socket generation; never an outbox or automatic retry. */
import type { ConnectionState, StructuredChatPendingTarget, UISession } from '@/types';
import {
  type ChatSubmitOutcome,
  type ChatSubmitRequest,
  type ChatSubmitResult,
  STRUCTURED_CHAT_CAPABILITY,
  STRUCTURED_CHAT_LIMITS,
  generateId,
  hubSupport,
  validChatSubmitText,
} from '@remi/shared';

export interface StructuredChatContext {
  readonly generation: object;
  readonly sessionId: string;
  readonly threadId: string;
}
interface Transport {
  context(sessionId: string, threadId: string): StructuredChatContext | null;
  send(request: ChatSubmitRequest): boolean;
}
interface Pending {
  readonly request: ChatSubmitRequest;
  readonly context: StructuredChatContext;
  readonly resolve: (outcome: ChatSubmitOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Synchronous handoff outcome from attempting a structured chat submission. */
export type ChatSubmitHandoff =
  | {
      readonly started: false;
      readonly outcome: Extract<ChatSubmitOutcome, { readonly outcome: 'refused' }>;
      readonly reason: string;
    }
  | {
      readonly started: true;
      readonly requestId: string;
      readonly seq: number;
      readonly sessionId: string;
      readonly threadId: string;
      readonly result: Promise<ChatSubmitOutcome>;
    };

export type CodexComposerUnavailableReason =
  | 'read_only'
  | 'queued'
  | 'offline'
  | 'unsupported'
  | 'wrong_child'
  | 'binding_mismatch';

/** Projected composer readiness for a Codex session on a concrete connection. */
export type CodexComposerReadiness =
  | { readonly status: 'connecting'; readonly message: string; readonly stalledMessage?: string }
  | {
      readonly status: 'waiting_for_thread';
      readonly message: string;
      readonly stalledMessage: string;
    }
  | {
      readonly status: 'submitting';
      readonly message: string;
      readonly forCurrentSession: boolean;
    }
  | { readonly status: 'ready'; readonly threadId: string }
  | { readonly status: 'needs_reconnect'; readonly message: string }
  | {
      readonly status: 'unavailable';
      readonly reason: CodexComposerUnavailableReason;
      readonly message: string;
      readonly canCheckSession?: boolean;
    };

export type CodexComposerSession = Pick<
  UISession,
  | 'id'
  | 'connectionId'
  | 'harness'
  | 'harnessSessionId'
  | 'acceptsTypedChat'
  | 'attachState'
  | 'connectionStatus'
  | 'source'
>;

export type CodexComposerConnection = Pick<
  ConnectionState,
  | 'connectionId'
  | 'status'
  | 'mode'
  | 'sessionId'
  | 'attachState'
  | 'capabilities'
  | 'protocolVersion'
  | 'signedDirect'
  | 'harness'
  | 'harnessSessionId'
  | 'structuredChatNeedsReconnect'
  | 'structuredChatPending'
  | 'structuredChatRelayResumingSessionId'
  | 'structuredChatRelayChildren'
>;

const unknown = (): ChatSubmitOutcome => ({ outcome: 'uncertain', code: 'delivery_unknown' });
const same = (a: StructuredChatContext, b: StructuredChatContext | null) =>
  !!b && a.generation === b.generation && a.sessionId === b.sessionId && a.threadId === b.threadId;

function refusedHandoff(
  code: Extract<ChatSubmitOutcome, { readonly outcome: 'refused' }>['code'],
  reason = chatSubmissionLabel({ outcome: 'refused', code }),
): Extract<ChatSubmitHandoff, { started: false }> {
  return { started: false, outcome: { outcome: 'refused', code }, reason };
}

/** Keep send-time refusals consistent with the selected composer's projected route. */
export function codexReadinessRefusal(
  readiness: Exclude<CodexComposerReadiness, { status: 'ready' }>,
): Extract<ChatSubmitHandoff, { started: false }> {
  let code: Extract<ChatSubmitOutcome, { outcome: 'refused' }>['code'] = 'unavailable';
  if (readiness.status === 'submitting' || readiness.status === 'needs_reconnect') code = 'busy';
  if (readiness.status === 'unavailable') {
    if (readiness.reason === 'binding_mismatch') code = 'binding_changed';
    if (readiness.reason === 'unsupported' || readiness.reason === 'read_only') code = 'unsupported';
  }
  return refusedHandoff(code, readiness.message);
}

/** Local validation refusal copy for malformed or oversized formatted chat text. */
export function localChatSubmitRefusalReason(content: string, hasReply = false): string {
  if (content.trim().length === 0) return 'Not sent. Enter a message before sending.';
  if (content.includes('\0')) return 'Not sent. Message cannot contain NUL characters.';
  if (new TextEncoder().encode(content).length > STRUCTURED_CHAT_LIMITS.textBytes) {
    return hasReply
      ? 'Not sent. Message with quoted reply exceeds 16 KiB; shorten it or clear the reply.'
      : 'Not sent. Use nonblank text up to 16 KiB.';
  }
  return 'Not sent. Use nonblank valid UTF-8 text up to 16 KiB.';
}

export class StructuredChatController {
  private generation: object | null = null;
  private blockedGeneration: object | null = null;
  private readonly sequences = new Map<string, number>();
  private pending: Pending | null = null;
  private closed = false;
  private readonly transport: Transport;
  private readonly timeoutMs: number;
  constructor(transport: Transport, timeoutMs = 15000) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
  }
  get needsReconnect(): boolean {
    return !this.closed && this.generation !== null && this.blockedGeneration === this.generation;
  }
  get pendingTarget(): StructuredChatPendingTarget | null {
    if (!this.pending) return null;
    return {
      sessionId: this.pending.request.sessionId,
      threadId: this.pending.request.binding.harnessSessionId,
    };
  }

  /** Align controller generation with a freshly connected socket even before a thread binds. */
  syncGeneration(generation: object | null): void {
    if (this.closed || !generation || generation === this.generation) return;
    this.disconnect();
    this.generation = generation;
    this.sequences.clear();
    this.blockedGeneration = null;
  }

  private context(sessionId: string, threadId: string): StructuredChatContext | null {
    if (this.closed) return null;
    const current = this.transport.context(sessionId, threadId);
    if (current) this.syncGeneration(current.generation);
    return current;
  }
  canSubmit(sessionId: string, threadId: string): boolean {
    const current = this.context(sessionId, threadId);
    return (
      !!current &&
      current.sessionId === sessionId &&
      current.threadId === threadId &&
      !this.pending &&
      this.blockedGeneration !== current.generation
    );
  }

  /**
   * Synchronously validate wire text, route context, sequence budget and single-flight
   * ownership before consuming a sequence or invoking transport. Once transport is invoked,
   * returns `{ started: true }` and settles any failure as uncertain on this generation.
   */
  beginSubmit(
    sessionId: string,
    threadId: string,
    content: string,
    id = generateId(),
  ): ChatSubmitHandoff {
    if (!validChatSubmitText(content)) {
      return refusedHandoff('malformed', localChatSubmitRefusalReason(content));
    }
    const context = this.context(sessionId, threadId);
    if (!context || context.sessionId !== sessionId || context.threadId !== threadId) {
      return refusedHandoff('unavailable');
    }
    if (this.pending || this.blockedGeneration === context.generation) {
      return refusedHandoff('busy');
    }
    if (!this.sequences.has(sessionId) && this.sequences.size >= 64) {
      return refusedHandoff('unavailable');
    }
    const seq = (this.sequences.get(sessionId) ?? 0) + 1;
    if (seq > STRUCTURED_CHAT_LIMITS.maxSequence) {
      return refusedHandoff('sequence');
    }
    // Revalidate exact live context before consuming a sequence or invoking transport.
    if (!same(context, this.transport.context(sessionId, threadId))) {
      return refusedHandoff('unavailable');
    }
    const request: ChatSubmitRequest = Object.freeze({
      type: 'chat_submit_request',
      id,
      timestamp: new Date().toISOString(),
      sessionId,
      seq,
      binding: Object.freeze({ harness: 'codex', harnessSessionId: threadId }),
      content,
    });
    this.sequences.set(sessionId, seq);
    let resolveOutcome!: (outcome: ChatSubmitOutcome) => void;
    const result = new Promise<ChatSubmitOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const timer = setTimeout(() => this.finish(unknown()), this.timeoutMs);
    this.pending = { request, context: { ...context }, resolve: resolveOutcome, timer };
    // Once send is invoked, a thrown/false transport result cannot establish non-delivery.
    try {
      if (!this.transport.send(request)) {
        this.finish(unknown());
      }
    } catch {
      this.finish(unknown());
    }
    return { started: true, requestId: id, seq, sessionId, threadId, result };
  }

  async submit(
    sessionId: string,
    threadId: string,
    content: string,
    id = generateId(),
  ): Promise<ChatSubmitOutcome> {
    const handoff = this.beginSubmit(sessionId, threadId, content, id);
    return handoff.started ? handoff.result : handoff.outcome;
  }
  receive(result: ChatSubmitResult): void {
    const pending = this.pending;
    if (
      !pending ||
      result.requestId !== pending.request.id ||
      result.seq !== pending.request.seq ||
      result.sessionId !== pending.request.sessionId
    )
      return;
    this.finish(
      same(
        pending.context,
        this.transport.context(pending.request.sessionId, pending.request.binding.harnessSessionId),
      )
        ? result
        : unknown(),
    );
  }
  private finish(outcome: ChatSubmitOutcome): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (outcome.outcome === 'uncertain') this.blockedGeneration = pending.context.generation;
    pending.resolve(outcome);
  }
  disconnect(): void {
    this.finish(unknown());
  }
  invalidateSession(sessionId: string): void {
    if (this.pending?.request.sessionId === sessionId) this.finish(unknown());
  }
  dispose(): void {
    this.closed = true;
    this.disconnect();
    this.sequences.clear();
  }
}

function stalledWaitGuidance(mode: 'direct' | 'relay'): string {
  if (mode === 'relay') {
    return 'Still waiting for Codex thread. Open the terminal on the host machine to check Codex or dismiss any startup prompt.';
  }
  return 'Still waiting for Codex thread. Open the host terminal (or run remi attach) to check Codex or dismiss any startup prompt.';
}

function projectThreadAndControllerState(
  session: CodexComposerSession,
  connection: CodexComposerConnection,
  routeThreadId: string | null,
): CodexComposerReadiness {
  const sessionThreadId = session.harnessSessionId;
  const normalizedRouteThread = routeThreadId && routeThreadId.length > 0 ? routeThreadId : null;
  if (!normalizedRouteThread) {
    if (typeof sessionThreadId === 'string' && sessionThreadId.length > 0) {
      return {
        status: 'unavailable',
        reason: 'binding_mismatch',
        message: 'Codex thread binding is no longer current; refresh before sending.',
      };
    }
    return {
      status: 'waiting_for_thread',
      message: 'Waiting for Codex thread…',
      stalledMessage: stalledWaitGuidance(connection.mode),
    };
  }
  if (sessionThreadId !== undefined && sessionThreadId !== normalizedRouteThread) {
    return {
      status: 'unavailable',
      reason: 'binding_mismatch',
      message:
        sessionThreadId === null
          ? 'Codex thread binding is out of sync; refresh before sending.'
          : 'Codex thread binding changed; refresh before sending.',
    };
  }
  if (connection.structuredChatPending) {
    const forCurrentSession =
      connection.structuredChatPending.sessionId === session.id &&
      connection.structuredChatPending.threadId === normalizedRouteThread;
    return {
      status: 'submitting',
      forCurrentSession,
      message: forCurrentSession
        ? 'Sending to Codex…'
        : 'Another Codex submission is in progress on this connection…',
    };
  }
  if (connection.structuredChatNeedsReconnect === true) {
    return {
      status: 'needs_reconnect',
      message: 'Delivery unknown. Check the session, then reconnect before sending again.',
    };
  }
  return { status: 'ready', threadId: normalizedRouteThread };
}

/**
 * Shared projection of Codex composer readiness for the selected session, concrete
 * connection/child route, and current thread binding.
 */
export function projectCodexComposerReadiness(
  session: CodexComposerSession,
  connection: CodexComposerConnection | null | undefined,
): CodexComposerReadiness {
  if (session.harness !== 'codex') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Selected session is not a Codex session.',
    };
  }
  if (session.acceptsTypedChat === false) {
    return {
      status: 'unavailable',
      reason: 'read_only',
      message: 'This Codex session is read-only from Remi; reply in the terminal.',
    };
  }
  if (session.source === 'transcript') {
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'This Codex session is not attached to a live daemon.',
    };
  }
  if (!connection || (connection.connectionId && session.connectionId !== connection.connectionId)) {
    if (
      session.connectionStatus === 'connecting' ||
      session.connectionStatus === 'authenticating' ||
      session.connectionStatus === 'reconnecting'
    ) {
      return { status: 'connecting', message: 'Connecting to Codex…' };
    }
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'Codex connection is offline. Reconnect the host connection to send.',
    };
  }
  if (
    connection.status === 'connecting' ||
    connection.status === 'authenticating' ||
    connection.status === 'reconnecting'
  ) {
    return { status: 'connecting', message: 'Connecting to Codex…' };
  }
  if (connection.status !== 'connected') {
    return {
      status: 'unavailable',
      reason: 'offline',
      message: 'Codex connection is offline. Reconnect the host connection to send.',
    };
  }
  if (connection.mode === 'relay') {
    const child = connection.structuredChatRelayChildren?.find(
      (entry) => entry.sessionId === session.id,
    );
    if (!child) {
      if (connection.structuredChatRelayResumingSessionId === session.id) {
        return {
          status: 'connecting',
          message: 'Connecting to Codex session…',
          stalledMessage:
            'Still connecting to Codex. Open the terminal on the host machine to check whether the session is running.',
        };
      }
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Not attached to this Codex session over the relay.',
        canCheckSession: true,
      };
    }
    if (child.attachState === 'queued' || session.attachState === 'queued') {
      return {
        status: 'unavailable',
        reason: 'queued',
        message: 'Read-only: another device is attached to this session.',
      };
    }
    if (child.attachState !== 'attached') {
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Not attached to this Codex session over the relay.',
      };
    }
    if (child.harness !== 'codex') {
      return {
        status: 'unavailable',
        reason: 'wrong_child',
        message: 'Connected child harness does not match Codex.',
      };
    }
    if (!child.capabilitySupported) {
      return {
        status: 'unavailable',
        reason: 'unsupported',
        message: 'Codex structured chat is not available for this child; reply in the host terminal.',
      };
    }
    return projectThreadAndControllerState(session, connection, child.threadId);
  }

  if (connection.capabilities === undefined) {
    return { status: 'connecting', message: 'Connecting to Codex…' };
  }
  if (connection.sessionId !== session.id) {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'This connection is not attached to this Codex session.',
    };
  }
  if (connection.attachState === 'queued' || session.attachState === 'queued') {
    return {
      status: 'unavailable',
      reason: 'queued',
      message: 'Read-only: another device is attached to this session.',
    };
  }
  if (connection.attachState !== 'attached') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Not attached to this Codex session.',
    };
  }
  if (connection.signedDirect !== true) {
    return {
      status: 'unavailable',
      reason: 'unsupported',
      message: 'Codex chat requires an authenticated direct connection.',
    };
  }
  if (connection.harness !== undefined && connection.harness !== 'codex') {
    return {
      status: 'unavailable',
      reason: 'wrong_child',
      message: 'Connected session harness does not match Codex.',
    };
  }
  if (
    !hubSupport(
      { protocolVersion: connection.protocolVersion, capabilities: connection.capabilities },
      [STRUCTURED_CHAT_CAPABILITY],
    ).supported
  ) {
    return {
      status: 'unavailable',
      reason: 'unsupported',
      message: 'Codex structured chat is not available on this daemon; reply in the host terminal.',
    };
  }
  return projectThreadAndControllerState(
    session,
    connection,
    connection.harnessSessionId ?? null,
  );
}

export function chatSubmissionLabel(outcome: ChatSubmitOutcome): string {
  if (outcome.outcome === 'accepted')
    return outcome.method === 'turn/steer' ? 'Added to current turn' : 'Accepted by Codex';
  if (outcome.outcome === 'uncertain')
    return 'Delivery unknown. Check the session, then reconnect before sending again.';
  switch (outcome.code) {
    case 'prompt_up':
      return 'Not sent. Answer the pending prompt first.';
    case 'binding_changed':
      return 'Not sent. The session moved to another thread.';
    case 'malformed':
      return 'Not sent. Use nonblank text up to 16 KiB.';
    case 'busy':
      return 'Not sent. Wait for the pending submission or reconnect after an uncertain delivery.';
    case 'sequence':
    case 'conflict':
      return 'Not sent. Reconnect before sending again.';
    default:
      return 'Not sent. Reconnect to a machine that supports Codex chat.';
  }
}
