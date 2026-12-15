/**
 * The Agent Client Protocol (ACP) v1 link to one `agy acp --stdio --process-per-session` process
 * (Card A3b): newline-delimited JSON-RPC 2.0 over the child's stdin and stdout, spawned without a
 * shell.
 *
 * What it guarantees, and nothing more:
 * - `request` writes its frame synchronously (the caller's checks and the write run in one tick)
 *   and resolves exactly once: with the response for that id, or `lost` when the process ended,
 *   the link failed or the deadline passed before one arrived. A `lost` request may still have
 *   had its effect; the caller decides what that means and never retries it.
 * - Every incoming frame is checked for shape before it is handed on; a frame that is not JSON,
 *   is too long, or is a response for an id nothing waits on is a protocol fault, reported once,
 *   and the link stops reading.
 * - The child gets its own process group, so `close` can end agy's per-session worker too.
 */

import { type ChildProcess, spawn } from 'node:child_process';

/** The longest single frame accepted from agy (a loaded history can be long). */
export const ACP_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type AcpId = number | string;

export interface AcpError {
  readonly code: number;
  readonly message: string;
}

export type AcpResponse =
  | { readonly kind: 'result'; readonly result: unknown }
  | { readonly kind: 'error'; readonly error: AcpError }
  /** No response came: the process ended, the link failed, or the deadline passed. */
  | { readonly kind: 'lost'; readonly reason: string };

export interface AcpTransportEvents {
  /** A notification from agy (`session/update`). */
  onNotification(method: string, params: unknown): void;
  /** A request from agy (`session/request_permission`); answer with `respond`. */
  onRequest(id: AcpId, method: string, params: unknown): void;
  /** The link broke: a malformed frame, an unknown response id. Reported once. */
  onFault(reason: string): void;
  /** The process ended (after every pending request resolved `lost`). */
  onExit(code: number | null, signal: string | null): void;
  /** Every frame in each direction, for evidence capture; must not throw. */
  onFrame?(direction: 'c2s' | 's2c', frame: unknown): void;
}

export interface AcpTransportOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** The complete child environment (nothing is inherited). */
  readonly env: Readonly<Record<string, string>>;
  readonly events: AcpTransportEvents;
}

interface Pending {
  readonly resolve: (response: AcpResponse) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const isId = (v: unknown): v is AcpId =>
  (typeof v === 'number' && Number.isSafeInteger(v)) ||
  (typeof v === 'string' && v.length > 0 && v.length <= 256);

export class AcpTransport {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<AcpId, Pending>();
  private nextId = 1;
  private buffer = '';
  private faulted = false;
  private exited = false;
  private exitPromise: Promise<void> = Promise.resolve();

  constructor(private readonly options: AcpTransportOptions) {}

  /** Spawn the process. Throws when the spawn itself fails synchronously. */
  start(): void {
    if (this.child !== null) throw new Error('the ACP process was already started');
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd,
      env: { ...this.options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
    this.child = child;
    this.exitPromise = new Promise((resolve) => {
      let reported = false;
      const report = (code: number | null, signal: string | null): void => {
        if (reported) return;
        reported = true;
        this.exited = true;
        this.failPending('the Antigravity process ended');
        try {
          this.options.events.onExit(code, signal);
        } finally {
          resolve();
        }
      };
      child.once('exit', (code, signal) => report(code, signal));
      child.once('error', () => report(null, null));
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.read(chunk));
    // agy's own diagnostics: drained, never parsed, never logged (they can name paths).
    child.stderr?.resume();
    child.stdin?.on('error', () => this.fault('the link to the Antigravity process failed'));
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.exited;
  }

  get isUsable(): boolean {
    return this.isRunning && !this.faulted;
  }

  /**
   * Send a request. The frame is written before this returns; the promise resolves once, with
   * the response for its id or `lost`. `timeoutMs` (absent: none) bounds the wait.
   */
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): { readonly id: AcpId; readonly response: Promise<AcpResponse> } {
    const id = this.nextId++;
    let resolve!: (response: AcpResponse) => void;
    const response = new Promise<AcpResponse>((r) => {
      resolve = r;
    });
    const entry: Pending = { resolve, timer: undefined };
    if (!this.isUsable) {
      resolve({ kind: 'lost', reason: 'the link is not usable' });
      return { id, response };
    }
    this.pending.set(id, entry);
    if (!this.write({ jsonrpc: '2.0', id, method, params })) {
      this.settle(id, { kind: 'lost', reason: 'the frame could not be written' });
      return { id, response };
    }
    if (timeoutMs !== undefined) {
      entry.timer = setTimeout(
        () => this.settle(id, { kind: 'lost', reason: 'no response in time' }),
        timeoutMs,
      );
      entry.timer.unref?.();
    }
    return { id, response };
  }

  /** Send a notification (`session/cancel`); false when the frame could not be written. */
  notify(method: string, params: unknown): boolean {
    return this.isUsable && this.write({ jsonrpc: '2.0', method, params });
  }

  /** Answer a request agy sent; false when the frame could not be written. */
  respond(id: AcpId, result: unknown): boolean {
    return this.isUsable && this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: AcpId, code: number, message: string): boolean {
    return this.isUsable && this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /**
   * End the process: close stdin, then SIGTERM to its process group, then SIGKILL after
   * `graceMs`. Resolves once it has exited. Safe to call more than once.
   */
  async close(graceMs = 3000): Promise<void> {
    const child = this.child;
    if (child === null) return;
    if (!this.exited) {
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      this.signalGroup('SIGTERM');
      const killer = setTimeout(() => this.signalGroup('SIGKILL'), graceMs);
      killer.unref?.();
      await this.exitPromise;
      clearTimeout(killer);
    }
    // The per-session worker is in the same group; end anything left in it.
    this.signalGroup('SIGKILL');
  }

  /** Resolves when the process has exited. */
  get exited_(): Promise<void> {
    return this.exitPromise;
  }

  private signalGroup(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // the group is gone
    }
  }

  private write(frame: Record<string, unknown>): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    let line: string;
    try {
      line = `${JSON.stringify(frame)}\n`;
    } catch {
      return false;
    }
    try {
      stdin.write(line);
    } catch {
      return false;
    }
    try {
      this.options.events.onFrame?.('c2s', frame);
    } catch {
      // evidence capture never breaks the link
    }
    return true;
  }

  private read(chunk: string): void {
    if (this.faulted) return;
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      this.handleLine(line);
      if (this.faulted) return;
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > ACP_MAX_FRAME_BYTES) {
      this.fault('a frame from Antigravity was too long');
    }
  }

  private handleLine(line: string): void {
    if (Buffer.byteLength(line, 'utf8') > ACP_MAX_FRAME_BYTES) {
      this.fault('a frame from Antigravity was too long');
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.fault('a frame from Antigravity was not JSON');
      return;
    }
    if (!isObject(frame) || frame['jsonrpc'] !== '2.0') {
      this.fault('a frame from Antigravity was not JSON-RPC 2.0');
      return;
    }
    try {
      this.options.events.onFrame?.('s2c', frame);
    } catch {
      // evidence capture never breaks the link
    }
    const method = frame['method'];
    const hasId = 'id' in frame;
    if (typeof method === 'string') {
      if (hasId) {
        if (!isId(frame['id'])) {
          this.fault('a request from Antigravity had an invalid id');
          return;
        }
        this.options.events.onRequest(frame['id'], method, frame['params']);
      } else {
        this.options.events.onNotification(method, frame['params']);
      }
      return;
    }
    if (!hasId || !isId(frame['id'])) {
      this.fault('a response from Antigravity had no valid id');
      return;
    }
    const id = frame['id'];
    if (!this.pending.has(id)) {
      this.fault('a response from Antigravity answered no pending request');
      return;
    }
    if ('error' in frame) {
      const error = frame['error'];
      const code = isObject(error) && typeof error['code'] === 'number' ? error['code'] : -32603;
      const message =
        isObject(error) && typeof error['message'] === 'string'
          ? error['message'].slice(0, 500)
          : 'error';
      this.settle(id, { kind: 'error', error: { code, message } });
      return;
    }
    if (!('result' in frame)) {
      this.fault('a response from Antigravity had neither result nor error');
      return;
    }
    this.settle(id, { kind: 'result', result: frame['result'] });
  }

  private settle(id: AcpId, response: AcpResponse): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.resolve(response);
  }

  private failPending(reason: string): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { kind: 'lost', reason });
  }

  private fault(reason: string): void {
    if (this.faulted) return;
    this.faulted = true;
    this.failPending(reason);
    try {
      this.options.events.onFault(reason);
    } catch {
      // the fault is already recorded
    }
  }
}
