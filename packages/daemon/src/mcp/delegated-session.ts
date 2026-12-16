/**
 * The session daemon's side of delegation (M1): what a hub-launched parent or child daemon does
 * with its private channel to the hub, and the inbox writers that put a parent's chat line into
 * the child's harness.
 *
 * A daemon is delegated only when the hub spawned it with an IPC channel AND passed
 * `--internal-delegation`; the launch descriptor (role, host-injected harness arguments, a
 * Codex parent's dedicated home) arrives over that channel before the harness starts, so a
 * public create or resume request cannot produce one.
 *
 * Child role: the daemon keeps a `SessionInbox` and a `SessionMailbox`, answers the hub's
 * send/read/wait/close/takeover/hand-back requests, and suppresses only its APNS turn-complete
 * push while the delegation lasts. When the channel goes (hub loss, parent revoked, close), the
 * inbox stops admitting agent input, every waiter is released, and the session carries on as an
 * ordinary session under its human lifecycle.
 *
 * Parent role: the daemon reports its runtime incarnation and every change of it, which revokes
 * the parent's credential at the hub. It has no inbox and accepts no request.
 */

import { randomUUID } from 'node:crypto';
import type { ChatSubmitOutcome, ProtocolMessage } from '@remi/shared';
import type {
  DecisionChannel,
  HarnessPromptWriter,
  HarnessStructuredChat,
} from '../harness/types.ts';
import type { PTYSession } from '../pty/index.ts';
import {
  type AgySources,
  CODEX_MANAGED_PATHS,
  type ChildLaunchResolution,
  type RemiHooks,
  diskClaudeWorkerSources,
  diskCodexWorkerSources,
  resolveChildLaunch,
  verifyWorkerLaunch,
} from '../session/delegation-posture.ts';
import {
  type InboxReadiness,
  type InboxRefusalCode,
  type InboxWriter,
  SessionInbox,
  type WriterOutcome,
} from '../session/session-inbox.ts';
import { MAILBOX_LIMITS, SessionMailbox } from '../session/session-mailbox.ts';
import type { DelegationRole, LaunchFrame } from './child-channel.ts';

/** The IPC surface of `process` this module uses (injectable for tests). */
export interface IpcPort {
  send?: ((message: unknown, callback?: (error: unknown) => void) => boolean) | undefined;
  readonly connected?: boolean | undefined;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'disconnect', listener: () => void): unknown;
  off(event: 'message', listener: (message: unknown) => void): unknown;
  disconnect?: (() => void) | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function splitIncarnation(value: string): [string, string] {
  const bar = value.indexOf('|');
  return bar < 0 ? [value, ''] : [value.slice(0, bar), value.slice(bar + 1)];
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 32 && v.every((s) => typeof s === 'string' && s.length <= 4096);

/**
 * Tell the hub this daemon is listening, then wait for its launch frame; null when it does not
 * come in time or is malformed.
 */
export function awaitLaunchFrame(port: IpcPort, timeoutMs: number): Promise<LaunchFrame | null> {
  return new Promise((resolve) => {
    const finish = (frame: LaunchFrame | null): void => {
      clearTimeout(timer);
      port.off('message', onMessage);
      resolve(frame);
    };
    const onMessage = (message: unknown): void => {
      if (!isObject(message) || message['t'] !== 'launch' || message['v'] !== 1) {
        finish(null);
        return;
      }
      const { nonce, role, hostArgs, codexHome, expect } = message;
      if (
        typeof nonce === 'string' &&
        (role === 'parent' || role === 'child') &&
        isStringArray(hostArgs) &&
        (codexHome === undefined || typeof codexHome === 'string') &&
        (expect === undefined || (typeof expect === 'string' && expect.length <= 65_536))
      ) {
        finish({
          t: 'launch',
          v: 1,
          nonce,
          role,
          hostArgs,
          ...(codexHome !== undefined && { codexHome }),
          ...(expect !== undefined && { expect }),
        });
      } else {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    port.on('message', onMessage);
    try {
      if (port.send?.({ t: 'listening', pid: process.pid }) !== true) finish(null);
    } catch {
      finish(null);
    }
  });
}

/**
 * A worker daemon's own check, right before its harness starts (ADV-M1): what its launch actually
 * reads now (`delegation-posture.ts`, remi's own hooks allowed in `.claude/settings.local.json`)
 * is verified and is exactly the policy and arguments the hub compared. Null for a parent, or
 * when the launch may start; otherwise why it must not.
 */
export function workerLaunchRefusal(
  launch: LaunchFrame,
  harness: string,
  directory: string,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly codexHome: string;
    readonly remiHooks?: RemiHooks | undefined;
    readonly remiStatusLine?: string | undefined;
    readonly claudeManagedPaths?: readonly string[];
    readonly codexManagedPaths?: readonly string[];
    /** A3b: the host's agy ACP qualification, read now (an agy worker only). */
    readonly agy?: (() => AgySources) | undefined;
  },
): string | null {
  if (launch.role !== 'child') return null;
  if (launch.expect === undefined) return 'the hub sent no checked policy for this worker';
  let resolved: ChildLaunchResolution;
  if (harness === 'claude') {
    resolved = resolveChildLaunch('claude', {
      claude: diskClaudeWorkerSources(directory, options.env ?? process.env, {
        managedPaths: options.claudeManagedPaths,
        remiHooks: options.remiHooks,
        remiStatusLine: options.remiStatusLine,
      }),
    });
  } else if (harness === 'codex') {
    resolved = resolveChildLaunch('codex', {
      codex: diskCodexWorkerSources(
        options.codexHome,
        directory,
        options.codexManagedPaths ?? CODEX_MANAGED_PATHS,
      ),
    });
  } else if (harness === 'agy' && options.agy !== undefined) {
    resolved = resolveChildLaunch('agy', { agy: options.agy() });
  } else {
    return `the ${harness} harness cannot be a delegated worker`;
  }
  return verifyWorkerLaunch(resolved, { digest: launch.expect, args: launch.hostArgs });
}

/** Tell the hub this launch is refused, and why; resolves once the frame is sent (bounded). */
export function refuseLaunch(port: IpcPort, launch: LaunchFrame, reason: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const sent = port.send?.({ t: 'refused', nonce: launch.nonce, reason }, done);
      if (sent !== true) done();
    } catch {
      done();
    }
  });
}

export interface DelegatedSessionDeps {
  readonly port: IpcPort;
  readonly launch: LaunchFrame;
  readonly sessionId: string;
  /**
   * The runtime incarnation, `<process>|<runtime>`: the harness process and its session or
   * thread id (empty while not yet known, as for a Codex thread at startup). A new process, or a
   * runtime id that replaces a known one, is a change; learning the first runtime id is not.
   */
  readonly incarnation: () => string | null;
  /** The child's inbox writer (child role only). */
  readonly writer?: InboxWriter | undefined;
  readonly log: (message: string) => void;
  /**
   * M2: the worker's Board state may have changed (its delegation bound, its `human_active`
   * latch changed, or its delegation ended); read {@link DelegatedSession.boardState} again.
   */
  readonly onStateChange?: (() => void) | undefined;
  /** M2: the parent's text the worker's inbox accepted, with how the writer delivered it. */
  readonly onAgentInput?: ((text: string, method: string | undefined) => void) | undefined;
  /** M2 (parent role): the hub says one of this parent's workers needs a look. */
  readonly onAttention?: ((event: SubagentAttentionEvent) => void) | undefined;
}

/** M2: one attention event the hub forwards from a worker to its current parent. */
export interface SubagentAttentionEvent {
  /** The worker's Remi session id. */
  readonly sessionId: string;
  readonly reason: 'completed' | 'permission';
  /** Stable per event, so a repeat is shown once. */
  readonly eventId: string;
}

/** M2: a delegated worker's state on the Board while its delegation lasts. */
export interface SubagentBoardState {
  /** The delegating parent's Remi session id, as the hub supplied it at bind. */
  readonly parentSessionId: string | null;
  readonly humanActive: boolean;
}

/** Questions a worker remembers having reported, so a re-sent card wakes its parent once (M2). */
const ATTENTION_MEMORY = 256;

const isAttentionReason = (v: unknown): v is 'completed' | 'permission' =>
  v === 'completed' || v === 'permission';
const isShortId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 128;

export class DelegatedSession {
  readonly role: DelegationRole;
  readonly inbox: SessionInbox | null;
  readonly mailbox: SessionMailbox | null;
  private state: 'binding' | 'bound' | 'closed' = 'binding';
  private boundIncarnation: string | null = null;
  private lastStatus: string | null = null;
  private parent: string | null = null;
  /** Question ids already reported to the parent (M2), oldest first. */
  private readonly attended: string[] = [];
  private fenced: Promise<void> = Promise.resolve();
  /** Pending mailbox waits by the hub's wait id, so the hub can cancel one it no longer needs. */
  private readonly waits = new Map<string, AbortController>();
  private readonly onMessage = (message: unknown): void => {
    void this.receive(message);
  };

  constructor(private readonly deps: DelegatedSessionDeps) {
    this.role = deps.launch.role;
    const mailbox = this.role === 'child' ? new SessionMailbox() : null;
    this.mailbox = mailbox;
    this.inbox =
      mailbox && deps.writer
        ? new SessionInbox(deps.writer, {
            onAccepted: (sender, text, method) => {
              mailbox.append({ kind: 'input', sender: sender.kind, text });
              if (sender.kind === 'agent') this.notify(() => deps.onAgentInput?.(text, method));
            },
            onLatchChange: (active) => {
              mailbox.append({ kind: 'status', status: active ? 'human_active' : 'agent_allowed' });
              this.notify(() => deps.onStateChange?.());
            },
          })
        : null;
    deps.port.once('disconnect', () => this.close('the hub channel closed'));
  }

  /** The session this delegation belongs to. */
  get sessionId(): string {
    return this.deps.sessionId;
  }

  /** True while the delegation holds (bound, not closed). */
  get active(): boolean {
    return this.state === 'bound';
  }

  /**
   * M2: the worker's Board state, while it is a bound delegated worker; null for a parent, before
   * bind, and once the delegation ended (the session is then an ordinary one).
   */
  boardState(): SubagentBoardState | null {
    if (this.role !== 'child' || this.state !== 'bound' || !this.inbox) return null;
    return { parentSessionId: this.parent, humanActive: this.inbox.isHumanActive };
  }

  /** A host callback must never break the delegation's own bookkeeping. */
  private notify(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.deps.log(`[Delegation] a host callback failed: ${String(error)}`);
    }
  }

  /** Delegated children do not push turn-complete over APNS while delegated. */
  suppressesTurnCompletePush(): boolean {
    return this.role === 'child' && this.state !== 'closed';
  }

  /** Tell the hub this session is up; resolves true once the hub acknowledged. */
  bind(timeoutMs = 10_000): Promise<boolean> {
    const incarnation = this.deps.incarnation();
    if (
      incarnation === null ||
      !this.post({
        t: 'bound',
        nonce: this.deps.launch.nonce,
        pid: process.pid,
        sessionId: this.deps.sessionId,
        incarnation,
      })
    ) {
      this.close('the session could not bind');
      return Promise.resolve(false);
    }
    this.boundIncarnation = incarnation;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.deps.port.off('message', onAck);
        this.close('the hub did not acknowledge');
        resolve(false);
      }, timeoutMs);
      const onAck = (message: unknown): void => {
        if (!isObject(message) || message['t'] !== 'ack') return;
        clearTimeout(timer);
        this.deps.port.off('message', onAck);
        if (message['nonce'] !== this.deps.launch.nonce || this.state !== 'binding') {
          this.close('the hub acknowledged another launch');
          resolve(false);
          return;
        }
        this.state = 'bound';
        // M2: the hub names a worker's parent at bind, over this launch's own channel.
        const parent = message['parentSessionId'];
        if (this.role === 'child' && isShortId(parent)) this.parent = parent;
        this.deps.port.on('message', this.onMessage);
        this.notify(() => this.deps.onStateChange?.());
        resolve(true);
      };
      this.deps.port.on('message', onAck);
    });
  }

  /** Is the runtime still the bound one? Adopts a first-learned runtime id. */
  private current(): boolean {
    const now = this.deps.incarnation();
    const bound = this.boundIncarnation;
    if (now === null || bound === null) return false;
    if (now === bound) return true;
    const [boundProcess, boundRuntime] = splitIncarnation(bound);
    const [nowProcess, nowRuntime] = splitIncarnation(now);
    if (boundProcess === nowProcess && boundRuntime === '' && nowRuntime !== '') {
      this.boundIncarnation = now;
      return true;
    }
    return false;
  }

  /**
   * M2: the runtime incarnation while the delegation is bound and its runtime is still the bound
   * one; null otherwise. A remote takeover pins this and checks it again at its effect.
   */
  currentIncarnation(): string | null {
    if (this.state !== 'bound' || !this.current()) return null;
    return this.boundIncarnation;
  }

  /** Report a runtime change (parent: its credential is revoked; child: agent input stops). */
  noteIncarnation(): void {
    if (this.state !== 'bound' || this.current()) return;
    this.post({ t: 'incarnation', incarnation: this.deps.incarnation() ?? 'none' });
    this.close('the session runtime changed');
  }

  /** Semantic status for the mailbox (consecutive repeats are dropped). */
  observeMessage(message: ProtocolMessage): void {
    if (!this.mailbox || this.state === 'closed') return;
    if (message.type === 'question') {
      this.attendPermission(message.question.id);
      return;
    }
    if (message.type === 'session_update') {
      const status = message.session.status;
      if (status !== this.lastStatus) {
        this.lastStatus = status;
        this.mailbox.append({ kind: 'status', status });
      }
    }
  }

  /** How a turn ended, with the agent's final message. */
  observeTurn(outcome: 'completed' | 'failed', text: string | undefined): void {
    if (!this.mailbox || this.state === 'closed') return;
    this.mailbox.append({ kind: 'turn', outcome, ...(text && { text }) });
    // M2: the parent's Board hears that a turn completed (the mailbox entry already wakes a wait).
    if (outcome === 'completed' && this.state === 'bound') {
      this.post({ t: 'attention', reason: 'completed', eventId: `completed:${randomUUID()}` });
    }
  }

  /**
   * M2: a new permission card on this worker wakes its parent once per question: one mailbox
   * record (identity and kind only) and one attention event to the hub. A re-sent card is not new.
   */
  private attendPermission(questionId: string): void {
    if (!this.mailbox || this.state !== 'bound' || this.attended.includes(questionId)) return;
    this.attended.push(questionId);
    if (this.attended.length > ATTENTION_MEMORY) this.attended.shift();
    this.mailbox.append({ kind: 'attention', reason: 'permission' });
    this.post({ t: 'attention', reason: 'permission', eventId: `permission:${questionId}` });
  }

  /** End the delegation and drop the hub's channel. */
  close(reason: string): void {
    void this.fence(reason);
    this.disconnect();
  }

  /**
   * End the delegation without dropping the channel yet: no request is taken any more, queued
   * agent sends and owner controls are refused, waiters are released, and the mailbox closes.
   * Resolves once no agent write or owner control is running, i.e. once the worker is fenced.
   */
  private fence(reason: string): Promise<void> {
    if (this.state === 'closed') return this.fenced;
    this.state = 'closed';
    this.deps.port.off('message', this.onMessage);
    this.fenced = this.inbox?.close() ?? Promise.resolve();
    for (const wait of this.waits.values()) wait.abort();
    this.waits.clear();
    this.mailbox?.close(reason);
    this.deps.log(`[Delegation] ${this.role} delegation ended: ${reason}`);
    // M2: the worker leaves the Board's delegated state; it stays an ordinary session.
    this.notify(() => this.deps.onStateChange?.());
    return this.fenced;
  }

  private disconnect(): void {
    try {
      if (this.deps.port.connected) this.deps.port.disconnect?.();
    } catch {
      // Already disconnected.
    }
  }

  private post(frame: Record<string, unknown>): boolean {
    try {
      return this.deps.port.send?.(frame) === true;
    } catch {
      return false;
    }
  }

  private reply(id: number, value: Record<string, unknown>): void {
    this.post({ t: 'res', id, value });
  }

  /**
   * M2 (parent role): a one-way hub notice about one of this parent's workers. It must name this
   * launch; it confers no authority and is shown, never acted on.
   */
  private receiveNotify(message: Record<string, unknown>): void {
    if (this.role !== 'parent' || message['nonce'] !== this.deps.launch.nonce) return;
    if (!this.current()) return;
    const { kind, sessionId, reason, eventId } = message;
    if (kind !== 'attention' || !isShortId(sessionId) || !isShortId(eventId)) return;
    if (!isAttentionReason(reason)) return;
    this.notify(() => this.deps.onAttention?.({ sessionId, reason, eventId }));
  }

  private async receive(message: unknown): Promise<void> {
    if (this.state !== 'bound' || !isObject(message)) return;
    if (message['t'] === 'notify') {
      this.receiveNotify(message);
      return;
    }
    if (message['t'] !== 'req') return;
    const id = message['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return;
    // Every request names this launch; anything else is not from the hub that launched us.
    if (message['nonce'] !== this.deps.launch.nonce) return;
    // The runtime must still be the one the hub bound to.
    if (!this.current()) {
      this.reply(id, message['op'] === 'check' ? { current: false } : { error: 'stale' });
      this.noteIncarnation();
      return;
    }
    // The hub's authority check right before it spawns or makes a worktree (both roles).
    if (message['op'] === 'check') {
      this.reply(id, { current: true });
      return;
    }
    if (message['op'] === 'close') {
      // Acknowledge only once fenced: nothing the delegation queued can take effect after this.
      await this.fence('the delegating parent closed this worker');
      this.reply(id, { closed: true, fenced: true });
      this.disconnect();
      return;
    }
    const inbox = this.inbox;
    const mailbox = this.mailbox;
    if (!mailbox) {
      this.reply(id, { error: 'unsupported' });
      return;
    }
    switch (message['op']) {
      case 'send': {
        if (!inbox) {
          this.reply(id, { error: 'unsupported' });
          return;
        }
        const requestId = message['requestId'];
        const parent = message['parentSessionId'];
        const text = message['text'];
        const deadline = message['deadline'];
        if (
          typeof requestId !== 'string' ||
          typeof parent !== 'string' ||
          typeof text !== 'string' ||
          typeof deadline !== 'number'
        ) {
          this.reply(id, { error: 'malformed' });
          return;
        }
        const result = await inbox.sendAgent(requestId, parent, text, deadline);
        this.reply(id, { result });
        return;
      }
      case 'read': {
        const cursor = message['cursor'];
        const limit = message['limit'];
        const read = mailbox.read(
          typeof cursor === 'string' ? cursor : undefined,
          typeof limit === 'number' ? limit : MAILBOX_LIMITS.pageEntries,
        );
        this.reply(id, { read });
        return;
      }
      case 'wait': {
        const cursor = message['cursor'];
        const timeoutMs = message['timeoutMs'];
        const waitId = message['waitId'];
        if (typeof waitId !== 'string' || this.waits.has(waitId)) {
          this.reply(id, { error: 'malformed' });
          return;
        }
        const controller = new AbortController();
        this.waits.set(waitId, controller);
        try {
          const ready = await mailbox.wait(
            typeof cursor === 'string' ? cursor : undefined,
            typeof timeoutMs === 'number' ? timeoutMs : 0,
            controller.signal,
          );
          this.reply(id, { ready, closed: mailbox.closed });
        } finally {
          this.waits.delete(waitId);
        }
        return;
      }
      case 'cancel': {
        // The hub's caller went away: its wait ends now instead of at its timeout.
        const waitId = message['waitId'];
        if (typeof waitId === 'string') this.waits.get(waitId)?.abort();
        this.reply(id, { cancelled: true });
        return;
      }
      case 'takeover': {
        this.reply(id, inbox ? { result: await inbox.takeOver() } : { error: 'unsupported' });
        return;
      }
      case 'handback': {
        this.reply(id, inbox ? { result: await inbox.handBack() } : { error: 'unsupported' });
        return;
      }
      default:
        this.reply(id, { error: 'unsupported' });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Inbox writers
// ---------------------------------------------------------------------------------------------

/**
 * Claude's main input view, read from its terminal output: the positive readiness observation
 * for a worker's FIRST turn, before any hook has reported a status (Claude fires no idle hook at
 * startup). Ready only when the output has been quiet for 1.5 s and, in what was drawn since the
 * screen was last cleared or switched, the input view's footer comes after every dialog marker
 * ("Enter to confirm", "Esc to cancel" and the like) and every working marker ("esc to
 * interrupt"): a folder-trust or import dialog, a running turn, or a footer from a screen that has
 * since been cleared is never mistaken for the prompt.
 */
export class ClaudeInputView {
  private tail = '';
  private lastOutputAt = 0;
  private static readonly READY = ['forshortcuts', 'modeon', 'editson', 'permissionson'];
  private static readonly NOT_READY = [
    'toconfirm',
    'esctocancel',
    'esctodisable',
    'entertoselect',
    'doyouwant',
    'esctointerrupt',
  ];
  /** Erase the whole display, reset, or switch screens: what came before is no longer shown. */
  private static readonly NEW_SCREEN = /\u001b\[[23]J|\u001bc|\u001b\[\?(?:1049|1047|47)[hl]/g;

  note(text: string, now = Date.now()): void {
    let chunk = text;
    let last = -1;
    for (const match of chunk.matchAll(ClaudeInputView.NEW_SCREEN)) {
      last = (match.index ?? 0) + match[0].length;
    }
    if (last >= 0) {
      this.tail = '';
      chunk = chunk.slice(last);
    }
    const flat = chunk
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
      .replace(/\u001b\[[0-9;?<>=]*[ -/]*[@-~]/g, ' ')
      .replace(/\u001b[@-_]/g, ' ')
      .toLowerCase()
      .replace(/[\s\u0000-\u001f\u007f]+/g, '');
    this.tail = (this.tail + flat).slice(-4000);
    this.lastOutputAt = now;
  }

  ready(now = Date.now(), quietMs = 1_500): boolean {
    if (this.lastOutputAt === 0 || now - this.lastOutputAt < quietMs) return false;
    const last = (markers: readonly string[]) =>
      Math.max(...markers.map((m) => this.tail.lastIndexOf(m)));
    const ready = last(ClaudeInputView.READY);
    return ready >= 0 && ready > last(ClaudeInputView.NOT_READY);
  }
}

export interface ClaudeWriterDeps {
  readonly sessionId: string;
  readonly pty: () => PTYSession | undefined;
  readonly decisions: () => DecisionChannel | undefined;
  /** The shared "a prompt is up" signal (`promptUpDeps`); null when nothing is up. */
  readonly promptUp: () => unknown | null;
  /** The bound Claude session id, read fresh; throws when it cannot be read. */
  readonly binding: () => string | undefined;
  /** The first turn's readiness read (absent: only a hook-reported idle counts). */
  readonly inputView?: ClaudeInputView | undefined;
}

/**
 * Claude: the existing guarded `submitInput` path. Ready only on a positive observation that is
 * still current: a hook-reported `idle` status not yet consumed by a claimed turn and not followed
 * by any other status or by human input, or, for the first turn only (no status but `starting`
 * seen yet, nothing claimed), Claude's input view on screen (`ClaudeInputView`). A hook prompt
 * open or the shared `promptUp` set refuses. Before the text AND before the Enter the guard
 * checks the inbox's guard, the PTY, no prompt up, no human input since the write began, and the
 * status generation the turn was claimed at (no status other than idle since). Readiness is
 * checked before the text only: claiming the turn consumes it. Text whose Enter is then refused
 * is `partial`, which fences agent input in the inbox until the owner hands back (ADV-M1).
 */
export class ClaudeInboxWriter implements InboxWriter {
  /** An idle observation that no claim, status or human input has made stale. */
  private idle = false;
  /** Bumped by every status that is not idle: a readiness read before it is stale. */
  private statusGeneration = 0;
  /** Bumped by human input: a claimed turn from before it is not this writer's any more. */
  private humanGeneration = 0;
  /** A status other than `starting` was seen: the startup screen read no longer applies. */
  private statusSeen = false;
  private claims = 0;

  constructor(private readonly deps: ClaudeWriterDeps) {}

  /** Feed every status the session reports. */
  noteStatus(status: string): void {
    if (status === 'idle') {
      this.idle = true;
      this.statusSeen = true;
      return;
    }
    this.idle = false;
    this.statusGeneration++;
    if (status !== 'starting') this.statusSeen = true;
  }

  noteHuman(): void {
    this.idle = false;
    this.humanGeneration++;
  }

  incarnation(): string | null {
    const pty = this.deps.pty();
    if (!pty?.isRunning) return null;
    let binding: string | undefined;
    try {
      binding = this.deps.binding();
    } catch {
      return null;
    }
    return `claude:${pty.childPid ?? 'none'}:${binding ?? 'unbound'}`;
  }

  private promptOpen(): boolean {
    const decisions = this.deps.decisions();
    if (!decisions) return true;
    return (
      decisions.hasOpenHookPrompt() || decisions.hasMainHold() || this.deps.promptUp() !== null
    );
  }

  /** A positive observation that is current right now. */
  private observedReady(): boolean {
    if (this.idle) return true;
    return this.claims === 0 && !this.statusSeen && this.deps.inputView?.ready() === true;
  }

  readiness(): InboxReadiness {
    if (this.incarnation() === null) return 'unavailable';
    if (this.promptOpen()) return 'prompt_up';
    return this.observedReady() ? 'ready' : 'busy';
  }

  async write(
    text: string,
    guard: () => InboxRefusalCode | null,
    claim: () => void,
  ): Promise<WriterOutcome> {
    const pty = this.deps.pty();
    if (!pty) return { kind: 'refused', code: 'unavailable' };
    const statusAt = this.statusGeneration;
    const humanAt = this.humanGeneration;
    let refusal: InboxRefusalCode | null = null;
    let textWritten = false;
    let enterAllowed = false;
    const check = (phase: 'text' | 'enter'): InboxRefusalCode | null => {
      const outer = guard();
      if (outer !== null) return outer;
      if (this.deps.pty() !== pty || !pty.isRunning) return 'unavailable';
      if (this.promptOpen()) return 'prompt_up';
      // The claimed turn stays this write's only while no person has typed meanwhile and no
      // status but idle arrived since the generation it was claimed at.
      if (this.humanGeneration !== humanAt) return 'busy';
      if (this.statusGeneration !== statusAt) return 'busy';
      // Claiming consumes readiness, so it is read before the text only.
      if (phase === 'text' && !this.observedReady()) return 'busy';
      return null;
    };
    try {
      await pty.submitInput(text, (phase) => {
        const now = check(phase);
        if (now !== null) {
          refusal = now;
          return false;
        }
        if (phase === 'text') {
          // Claim the turn at the write boundary, before any other send can see the old idle.
          this.idle = false;
          this.claims++;
          claim();
          textWritten = true;
        } else {
          enterAllowed = true;
        }
        return true;
      });
    } catch {
      return textWritten ? { kind: 'uncertain' } : { kind: 'refused', code: 'unavailable' };
    }
    if (!textWritten) return { kind: 'refused', code: refusal ?? 'unavailable' };
    if (!enterAllowed) return { kind: 'partial' };
    return { kind: 'accepted', method: 'pty' };
  }
}

export interface CodexWriterDeps {
  readonly sessionId: string;
  /**
   * The session's start-only structured writer (`HarnessSession.agentChat`): it refuses `busy`
   * when its read finds the thread active, and otherwise sends `turn/start`, never `turn/steer`.
   */
  readonly writer: () => HarnessStructuredChat | undefined;
  /** The bound Codex thread id, read fresh; throws when it cannot be read. */
  readonly threadId: () => string | undefined;
  readonly running: () => boolean;
}

/**
 * Codex: the session's start-only structured writer on its exact bound thread, with the writer's
 * prompt guard and synchronous commit. An agent send is refused `busy` when the writer's
 * `thread/read` observes a turn running, and otherwise sends `turn/start`; steering stays a
 * human's, on the human path with its grant checks. Nothing is typed into the TUI.
 *
 * Known race (ADV-M1, not closed): the busy check is a read, not an admission. Codex 0.177.4's
 * `turn/start` has no idle-only precondition, and the app-server appends its input to a turn
 * that started after remi's read (a person at the TUI, say). Such an agent message lands in that
 * turn and is still reported `accepted` with that turn's id. Closing it needs an atomic
 * idle-only start upstream.
 */
export class CodexInboxWriter implements InboxWriter {
  constructor(private readonly deps: CodexWriterDeps) {}

  incarnation(): string | null {
    if (!this.deps.running()) return null;
    const writer = this.deps.writer();
    const context = writer?.context();
    let thread: string | undefined;
    try {
      thread = this.deps.threadId();
    } catch {
      return null;
    }
    if (!writer || !context || !thread) return null;
    return `codex:${thread}:${contextKey(context)}`;
  }

  /** The writer reads the thread's own state at the write; an active turn there is `busy`. */
  readiness(): InboxReadiness {
    return this.incarnation() === null ? 'unavailable' : 'ready';
  }

  async write(
    text: string,
    guard: () => InboxRefusalCode | null,
    claim: () => void,
  ): Promise<WriterOutcome> {
    const writer = this.deps.writer();
    let thread: string | undefined;
    try {
      thread = this.deps.threadId();
    } catch {
      thread = undefined;
    }
    if (!writer || !thread) return { kind: 'refused', code: 'unavailable' };
    let outcome: ChatSubmitOutcome;
    try {
      outcome = await writer.submit(
        {
          type: 'chat_submit_request',
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          sessionId: this.deps.sessionId,
          seq: 1,
          binding: { harness: 'codex', harnessSessionId: thread },
          content: text,
        },
        () => guard() === null,
        (send) => {
          if (guard() !== null) return false;
          claim();
          send();
          return true;
        },
      );
    } catch {
      return { kind: 'uncertain' };
    }
    if (outcome.outcome === 'accepted') {
      // Belt and braces: a start-only writer never steers; if one did, the delivery is not what
      // an agent send may do, so it is not reported accepted.
      return outcome.method === 'turn/steer'
        ? { kind: 'uncertain' }
        : { kind: 'accepted', method: outcome.method };
    }
    if (outcome.outcome === 'uncertain') return { kind: 'uncertain' };
    switch (outcome.code) {
      case 'busy':
        return { kind: 'refused', code: 'busy' };
      case 'prompt_up':
        return { kind: 'refused', code: 'prompt_up' };
      default:
        return { kind: 'refused', code: 'unavailable' };
    }
  }
}

export interface AcpWriterDeps {
  /** The session's one idle-gated ACP prompt writer (`HarnessSession.promptWriter`). */
  readonly writer: () => HarnessPromptWriter | undefined;
  readonly running: () => boolean;
  /** The session's durable agy binding (its ACP session id), read fresh; undefined when none. */
  readonly binding: () => string | undefined;
}

/**
 * A3b, agy ACP: a parent's message is a `session/prompt` through the session's one writer, the
 * same writer human chat and card answers use, so its synchronous reservation decides between
 * them. Busy (a prompt outstanding), a held permission or a pending question refuse before any
 * frame; the inbox's guard runs inside the writer's synchronous check-and-write. The outcome is
 * agy's own settlement of that exact prompt: `accepted` with its stop reason, or `uncertain`
 * (lost, or agy answered with an error after which part of the turn may have run; either fences
 * the writer), never retried. The writer's bound ACP session must be the durable binding, both
 * for the incarnation and at the effect boundary.
 */
export class AcpInboxWriter implements InboxWriter {
  /** A parent's message never waits behind a running turn; it is refused at admission. */
  readonly immediateAdmission = true;

  constructor(private readonly deps: AcpWriterDeps) {}

  incarnation(): string | null {
    if (!this.deps.running()) return null;
    const writer = this.deps.writer();
    const key = writer?.incarnation() ?? null;
    if (key === null || writer === undefined || !this.boundToBinding(writer)) return null;
    return `agy-acp:${key}`;
  }

  /** Does the writer send to the session's durable binding (never to another ACP session)? */
  private boundToBinding(writer: HarnessPromptWriter): boolean {
    let binding: string | undefined;
    try {
      binding = this.deps.binding();
    } catch {
      return false;
    }
    const bound = writer.boundSessionId();
    return bound !== null && binding !== undefined && bound === binding;
  }

  readiness(): InboxReadiness {
    if (this.incarnation() === null) return 'unavailable';
    return this.deps.writer()?.readiness() ?? 'unavailable';
  }

  async write(
    text: string,
    guard: () => InboxRefusalCode | null,
    claim: () => void,
  ): Promise<WriterOutcome> {
    const writer = this.deps.writer();
    if (!writer) return { kind: 'refused', code: 'unavailable' };
    let refusal: InboxRefusalCode | null = null;
    const start = writer.send(text, 'agent', () => {
      refusal = guard();
      if (refusal === null && !this.boundToBinding(writer)) refusal = 'unavailable';
      if (refusal !== null) return false;
      claim();
      return true;
    });
    if (start.kind === 'refused') {
      if (refusal !== null) return { kind: 'refused', code: refusal };
      switch (start.code) {
        case 'busy':
          return { kind: 'refused', code: 'busy' };
        case 'prompt_up':
          return { kind: 'refused', code: 'prompt_up' };
        default:
          return { kind: 'refused', code: 'unavailable' };
      }
    }
    const outcome = await start.settled;
    return outcome.kind === 'accepted'
      ? { kind: 'accepted', method: 'session/prompt' }
      : { kind: 'uncertain' };
  }
}

const contextKeys = new WeakMap<object, string>();
/** A stable key per writer context object (it is replaced on runtime, link or thread change). */
function contextKey(context: object): string {
  let key = contextKeys.get(context);
  if (key === undefined) {
    key = randomUUID();
    contextKeys.set(context, key);
  }
  return key;
}
