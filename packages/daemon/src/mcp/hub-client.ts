/**
 * A client of the hub's private subagent socket (M1), shared by the MCP stdio shim and the
 * owner's `remi subagents` command. It performs the challenge handshake (the proof is an HMAC,
 * so the key itself never crosses the socket) and then sends numbered requests.
 */

import * as net from 'node:net';
import { type Frame, LineDecoder, SUBAGENT_PROTOCOL, encodeFrame } from './frames.ts';
import { type ClientKind, proofMac } from './hub-socket.ts';

export type HubReply =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

export class HubConnection {
  private nextId = 1;
  private readonly pending = new Map<number, (reply: HubReply) => void>();
  private closedReason: string | null = null;
  private readonly closeListeners = new Set<(reason: string) => void>();

  constructor(private readonly socket: net.Socket) {}

  /** @internal Called by `connectHub` with each frame after the handshake. */
  deliver(frame: Frame): void {
    if (frame['t'] !== 'res' || typeof frame['id'] !== 'number') return;
    const settle = this.pending.get(frame['id']);
    if (!settle) return;
    this.pending.delete(frame['id']);
    if (frame['ok'] === true) {
      const result = frame['result'];
      settle({
        ok: true,
        result:
          result && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : {},
      });
    } else {
      settle({ ok: false, error: typeof frame['error'] === 'string' ? frame['error'] : 'failed' });
    }
  }

  /** @internal */
  ended(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const settle of this.pending.values()) settle({ ok: false, error: 'hub connection lost' });
    this.pending.clear();
    for (const listener of this.closeListeners) listener(reason);
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.add(listener);
  }

  request(op: string, args: Record<string, unknown>, timeoutMs: number): Promise<HubReply> {
    if (this.closedReason !== null)
      return Promise.resolve({ ok: false, error: 'hub connection lost' });
    const id = this.nextId++;
    const line = encodeFrame({ t: 'req', id, op, args });
    if (line === null) return Promise.resolve({ ok: false, error: 'request too large' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, error: 'hub did not answer in time' });
      }, timeoutMs);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      this.socket.write(line);
    });
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
    this.ended('closed');
  }
}

/** Connect and prove; rejects with a short reason when the hub refuses. */
export function connectHub(
  socketPath: string,
  kind: ClientKind,
  key: Buffer | string,
  credentialId?: string,
  timeoutMs = 5_000,
): Promise<HubConnection> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const decoder = new LineDecoder();
    const connection = new HubConnection(socket);
    let ready = false;
    const fail = (reason: string): void => {
      clearTimeout(timer);
      socket.destroy();
      if (!ready) reject(new Error(reason));
    };
    const timer = setTimeout(() => fail('the hub did not answer'), timeoutMs);
    const write = (frame: Frame): void => {
      const line = encodeFrame(frame);
      if (line !== null) socket.write(line);
    };
    socket.on('connect', () => write({ t: 'hello', proto: SUBAGENT_PROTOCOL, kind }));
    socket.on('error', () => fail('the hub socket is not reachable'));
    socket.on('close', () => {
      clearTimeout(timer);
      if (!ready) reject(new Error('the hub closed the connection'));
      connection.ended('the hub closed the connection');
    });
    socket.on('data', (chunk) => {
      const frames = decoder.push(chunk);
      if (frames === 'overflow' || frames === 'malformed') {
        fail('the hub sent a malformed frame');
        return;
      }
      for (const frame of frames) {
        if (ready) {
          connection.deliver(frame);
          continue;
        }
        if (frame['t'] === 'challenge' && typeof frame['nonce'] === 'string') {
          write({
            t: 'proof',
            mac: proofMac(key, kind, frame['nonce'], credentialId ?? ''),
            ...(credentialId !== undefined && { credentialId }),
          });
        } else if (frame['t'] === 'ready') {
          ready = true;
          clearTimeout(timer);
          resolve(connection);
        } else if (frame['t'] === 'denied') {
          fail(typeof frame['reason'] === 'string' ? frame['reason'] : 'refused');
        }
      }
    });
  });
}
