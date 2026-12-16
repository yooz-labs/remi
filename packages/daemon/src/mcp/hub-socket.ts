/**
 * The hub's private subagent socket (M1): a `0600` Unix socket in an owner-verified `0700`
 * directory, for two kinds of local client:
 * - the MCP stdio shim of an enrolled parent, which proves a per-parent credential;
 * - the machine owner's `remi subagents` command, which proves the local capability.
 *
 * Neither proof crosses the socket: the hub sends a fresh nonce and the client answers with an
 * HMAC-SHA256 over it, keyed by the credential's secret or the capability. Frames are JSON lines
 * of at most 128 KiB; at most 8 requests run at once per connection; closing a connection aborts
 * its pending work.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { type Frame, LineDecoder, SUBAGENT_PROTOCOL, encodeFrame, isIdent } from './frames.ts';

export type ClientKind = 'shim' | 'owner';

export const MAX_INFLIGHT_PER_CONNECTION = 8;
const HANDSHAKE_MS = 5_000;

/** The MAC a client sends: HMAC-SHA256(key, protocol, kind, nonce, credential id). */
export function proofMac(
  key: Buffer | string,
  kind: ClientKind,
  nonce: string,
  credentialId = '',
): string {
  return createHmac('sha256', key)
    .update(`${SUBAGENT_PROTOCOL}\0${kind}\0${nonce}\0${credentialId}`)
    .digest('hex');
}

function macEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface AuthenticatedClient {
  readonly kind: ClientKind;
  /** The credential id, for a shim. */
  readonly credentialId?: string | undefined;
  /** Aborted when the connection closes. */
  readonly signal: AbortSignal;
}

export interface HubSocketHandlers {
  /** The secret for a credential id, or null when there is none or it is revoked. */
  credentialSecret(credentialId: string): Buffer | null;
  /** Called after a shim proved its credential; false refuses the connection. */
  claimShim(credentialId: string, connection: object): boolean;
  releaseShim(credentialId: string, connection: object): void;
  /** The local capability for owner clients, or null when there is none. */
  ownerKey(): string | null;
  handle(
    client: AuthenticatedClient,
    op: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  log(message: string): void;
}

export class HubSocketServer {
  private server: net.Server | null = null;
  private readonly connections = new Set<net.Socket>();

  constructor(
    private readonly socketPath: string,
    private readonly handlers: HubSocketHandlers,
  ) {}

  async start(): Promise<void> {
    fs.rmSync(this.socketPath, { force: true });
    const server = net.createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    fs.chmodSync(this.socketPath, 0o600);
    this.server = server;
  }

  async stop(): Promise<void> {
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(this.socketPath, { force: true });
  }

  /** Close every live shim connection of a credential (revocation). */
  dropShims(predicate: (credentialId: string) => boolean): void {
    for (const socket of this.connections) {
      const id = (socket as net.Socket & { remiCredential?: string }).remiCredential;
      if (id !== undefined && predicate(id)) socket.destroy();
    }
  }

  private accept(socket: net.Socket): void {
    this.connections.add(socket);
    const decoder = new LineDecoder();
    const controller = new AbortController();
    const nonce = randomBytes(24).toString('base64url');
    let phase: 'hello' | 'proof' | 'ready' = 'hello';
    let kind: ClientKind | null = null;
    let credentialId: string | undefined;
    let claimed = false;
    let inflight = 0;
    const tag = socket as net.Socket & { remiCredential?: string };

    const send = (frame: Frame): void => {
      let line = encodeFrame(frame);
      // A result too large for one frame fails that request alone; the connection stays.
      if (line === null && frame['t'] === 'res') {
        line = encodeFrame({
          t: 'res',
          id: frame['id'],
          ok: false,
          error: 'the result is too large',
        });
      }
      if (line === null) {
        socket.destroy();
        return;
      }
      if (!socket.destroyed) socket.write(line);
    };
    const deny = (reason: string): void => {
      send({ t: 'denied', reason });
      socket.end();
    };
    const handshake = setTimeout(() => {
      if (phase !== 'ready') socket.destroy();
    }, HANDSHAKE_MS);

    socket.on('close', () => {
      clearTimeout(handshake);
      controller.abort();
      this.connections.delete(socket);
      if (claimed && credentialId !== undefined) this.handlers.releaseShim(credentialId, socket);
    });
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      const frames = decoder.push(chunk);
      if (frames === 'overflow' || frames === 'malformed') {
        deny(frames === 'overflow' ? 'frame too large' : 'malformed frame');
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (phase === 'hello') {
          if (
            frame['t'] !== 'hello' ||
            frame['proto'] !== SUBAGENT_PROTOCOL ||
            (frame['kind'] !== 'shim' && frame['kind'] !== 'owner')
          ) {
            deny('unsupported client');
            return;
          }
          kind = frame['kind'];
          phase = 'proof';
          send({ t: 'challenge', nonce });
          continue;
        }
        if (phase === 'proof') {
          const mac = frame['mac'];
          if (frame['t'] !== 'proof' || typeof mac !== 'string' || mac.length !== 64) {
            deny('malformed proof');
            return;
          }
          if (kind === 'shim') {
            const offered = frame['credentialId'];
            const id = isIdent(offered, 64) ? offered : null;
            const secret = id === null ? null : this.handlers.credentialSecret(id);
            if (id === null || !secret || !macEqual(mac, proofMac(secret, 'shim', nonce, id))) {
              deny('credential refused');
              return;
            }
            if (!this.handlers.claimShim(id, socket)) {
              deny('credential in use');
              return;
            }
            claimed = true;
            credentialId = id;
            tag.remiCredential = credentialId;
          } else {
            const key = this.handlers.ownerKey();
            if (!key || !macEqual(mac, proofMac(key, 'owner', nonce))) {
              deny('owner proof refused');
              return;
            }
          }
          phase = 'ready';
          clearTimeout(handshake);
          send({ t: 'ready' });
          continue;
        }
        const id = frame['id'];
        const op = frame['op'];
        const args = frame['args'];
        if (
          frame['t'] !== 'req' ||
          typeof id !== 'number' ||
          !Number.isSafeInteger(id) ||
          typeof op !== 'string' ||
          (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args)))
        ) {
          deny('malformed request');
          return;
        }
        if (inflight >= MAX_INFLIGHT_PER_CONNECTION) {
          send({ t: 'res', id, ok: false, error: 'busy' });
          continue;
        }
        inflight++;
        const client: AuthenticatedClient = {
          kind: kind as ClientKind,
          credentialId,
          signal: controller.signal,
        };
        void this.handlers
          .handle(client, op, (args ?? {}) as Record<string, unknown>)
          .then(
            (result) => send({ t: 'res', id, ok: true, result }),
            (error: unknown) =>
              send({
                t: 'res',
                id,
                ok: false,
                error: error instanceof Error ? error.message : 'request failed',
              }),
          )
          .finally(() => {
            inflight--;
          });
      }
    });
  }
}
