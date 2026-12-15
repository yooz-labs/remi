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
import type { DecisionChannel, HarnessStructuredChat } from '../harness/types.ts';
import type { PTYSession } from '../pty/index.ts';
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
  send?: ((message: unknown) => boolean) | undefined;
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
      if (
        isObject(message) &&
        message['t'] === 'launch' &&
        message['v'] === 1 &&
        typeof message['nonce'] === 'string' &&
        (message['role'] === 'parent' || message['role'] === 'child') &&
        isStringArray(message['hostArgs']) &&
        (message['codexHome'] === undefined || typeof message['codexHome'] === 'string')
      ) {
        finish(message as unknown as LaunchFrame);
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
}

export class DelegatedSession {
  readonly role: DelegationRole;
  readonly inbox: SessionInbox | null;
  readonly mailbox: SessionMailbox | null;
  private state: 'binding' | 'bound' | 'closed' = 'binding';
  private boundIncarnation: string | null = null;
  private lastStatus: string | null = null;
  private readonly waits = new Set<AbortController>();
  private readonly onMessage = (message: unknown): void => {
    void this.receive(message);
  };

  constructor(private readonly deps: DelegatedSessionDeps) {
    this.role = deps.launch.role;
    if (this.role === 'child' && deps.writer) {
      this.mailbox = new SessionMailbox();
      const mailbox = this.mailbox;
      this.inbox = new SessionInbox(deps.writer, {
        onAccepted: (sender, text) => mailbox.append({ kind: 'input', sender: sender.kind, text }),
        onLatchChange: (active) =>
          mailbox.append({ kind: 'status', status: active ? 'human_active' : 'agent_allowed' }),
      });
    } else {
      this.inbox = null;
      this.mailbox = null;
    }
    deps.port.once('disconnect', () => this.close('the hub channel closed'));
  }

  /** True while the delegation holds (bound, not closed). */
  get active(): boolean {
    return this.state === 'bound';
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
        this.deps.port.on('message', this.onMessage);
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

  /** Report a runtime change (parent: its credential is revoked; child: agent input stops). */
  noteIncarnation(): void {
    if (this.state !== 'bound' || this.current()) return;
    this.post({ t: 'incarnation', incarnation: this.deps.incarnation() ?? 'none' });
    this.close('the session runtime changed');
  }

  /** Semantic status for the mailbox (consecutive repeats are dropped). */
  observeMessage(message: ProtocolMessage): void {
    if (!this.mailbox || this.state === 'closed') return;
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
  }

  close(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.deps.port.off('message', this.onMessage);
    this.inbox?.close();
    for (const wait of this.waits) wait.abort();
    this.waits.clear();
    this.mailbox?.close(reason);
    this.deps.log(`[Delegation] ${this.role} delegation ended: ${reason}`);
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

  private async receive(message: unknown): Promise<void> {
    if (this.state !== 'bound' || !isObject(message) || message['t'] !== 'req') return;
    const id = message['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return;
    // Every request names this launch; anything else is not from the hub that launched us.
    if (message['nonce'] !== this.deps.launch.nonce) return;
    // The runtime must still be the one the hub bound to.
    if (!this.current()) {
      this.reply(id, { error: 'stale' });
      this.noteIncarnation();
      return;
    }
    const inbox = this.inbox;
    const mailbox = this.mailbox;
    if (!inbox || !mailbox) {
      this.reply(id, { error: 'unsupported' });
      return;
    }
    switch (message['op']) {
      case 'send': {
        const requestId = message['requestId'];
        const parent = message['parentSessionId'];
        const text = message['text'];
        if (
          typeof requestId !== 'string' ||
          typeof parent !== 'string' ||
          typeof text !== 'string'
        ) {
          this.reply(id, { error: 'malformed' });
          return;
        }
        const result = await inbox.sendAgent(requestId, parent, text);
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
        const controller = new AbortController();
        this.waits.add(controller);
        const ready = await mailbox.wait(
          typeof cursor === 'string' ? cursor : undefined,
          typeof timeoutMs === 'number' ? timeoutMs : 0,
          controller.signal,
        );
        this.waits.delete(controller);
        this.reply(id, { ready, closed: mailbox.closed });
        return;
      }
      case 'takeover': {
        this.reply(id, { result: await inbox.takeOver() });
        return;
      }
      case 'handback': {
        this.reply(id, { result: await inbox.handBack() });
        return;
      }
      case 'close': {
        this.reply(id, { closed: true });
        this.close('the delegating parent closed this worker');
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
 * startup). Ready only when the output has been quiet for 1.5 s and the latest frame shows the
 * input view's footer after any dialog it showed ("Enter to confirm", "Esc to cancel" and the
 * like): a folder-trust or import dialog is never mistaken for the prompt.
 */
export class ClaudeInputView {
  private tail = '';
  private lastOutputAt = 0;
  private static readonly READY = ['forshortcuts', 'modeon', 'editson', 'permissionson'];
  private static readonly DIALOG = [
    'toconfirm',
    'esctocancel',
    'esctodisable',
    'entertoselect',
    'doyouwant',
  ];

  note(text: string, now = Date.now()): void {
    const flat = text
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
    return ready >= 0 && ready > last(ClaudeInputView.DIALOG);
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
 * Claude: the existing guarded `submitInput` path. Ready only after a positive observation that
 * came after this writer's last claimed turn: a hook-reported `idle` status, or, for the first
 * turn only, Claude's input view on screen (`ClaudeInputView`). A hook prompt open or the shared
 * `promptUp` set refuses. The guard checks the same, and the PTY and the binding, before the
 * text and again before the Enter. Text without its Enter is `partial`.
 */
export class ClaudeInboxWriter implements InboxWriter {
  private idleEpoch = 0;
  private claimedEpoch = 0;
  private claims = 0;

  constructor(private readonly deps: ClaudeWriterDeps) {}

  /** Feed every status the session reports. */
  noteStatus(status: string): void {
    if (status === 'idle') this.idleEpoch++;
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

  readiness(): InboxReadiness {
    if (this.incarnation() === null) return 'unavailable';
    if (this.promptOpen()) return 'prompt_up';
    if (this.idleEpoch > this.claimedEpoch) return 'ready';
    if (this.claims === 0 && this.idleEpoch === 0 && this.deps.inputView?.ready() === true) {
      return 'ready';
    }
    return 'busy';
  }

  async write(
    text: string,
    guard: () => InboxRefusalCode | null,
    claim: () => void,
  ): Promise<WriterOutcome> {
    const pty = this.deps.pty();
    if (!pty) return { kind: 'refused', code: 'unavailable' };
    let refusal: InboxRefusalCode | null = null;
    let textWritten = false;
    let enterAllowed = false;
    const check = (): InboxRefusalCode | null => {
      const outer = guard();
      if (outer !== null) return outer;
      if (this.deps.pty() !== pty || !pty.isRunning) return 'unavailable';
      if (this.promptOpen()) return 'prompt_up';
      return null;
    };
    try {
      await pty.submitInput(text, (phase) => {
        const now = check();
        if (now !== null) {
          refusal = now;
          return false;
        }
        if (phase === 'text') {
          // Claim the turn at the write boundary, before any other send can see the old idle.
          this.claimedEpoch = this.idleEpoch;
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
  readonly writer: () => HarnessStructuredChat | undefined;
  /** The bound Codex thread id, read fresh; throws when it cannot be read. */
  readonly threadId: () => string | undefined;
  readonly running: () => boolean;
}

/**
 * Codex: the session's structured writer (`HarnessStructuredChat`) on its exact bound thread,
 * with the writer's own `turn/start`/`turn/steer` arbitration, prompt guard and synchronous
 * commit. Nothing is typed into the TUI.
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
    if (outcome.outcome === 'accepted') return { kind: 'accepted', method: outcome.method };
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
