/**
 * Profile Ls Client - Fetches and formats remotely visible profiles from a daemon.
 *
 * Connects over WebSocket in query mode, authenticates, verifies `profile_status`
 * capability support, sends `profile_status_request`, and returns the daemon's
 * visible profile entries.
 */

import {
  type ProfileStatusEntry,
  type ProfileStatusHarness,
  type ProfileStatusRefusal,
  type ProtocolMessage,
  createHello,
  createProfileStatusRequest,
  deserialize,
  errorToString,
  escapeUnsafeText,
  generateId,
  hubSupport,
  serialize,
} from '@remi/shared';
import { performAuthHandshake } from './auth-helper.ts';
import { resolveDaemonWsTarget } from './daemon-target.ts';

export class RemoteProfileStatusUnsupported extends Error {}

export interface RemoteProfileStatusResult {
  readonly profiles: readonly ProfileStatusEntry[];
  readonly refused?: ProfileStatusRefusal | undefined;
}

function safeText(value: unknown, fallback: string): string {
  return typeof value === 'string' ? escapeUnsafeText(value) : fallback;
}

function formatRemoteHarnessStatus(harness: ProfileStatusHarness): string {
  const name = safeText(harness.harness, 'unknown');
  switch (harness.login) {
    case 'signed_in':
      return `${name}: signed in`;
    case 'signed_out':
      return `${name}: signed out`;
    case 'not_own_login':
      return `${name}: not its own sign-in (${safeText(harness.source, 'other')})`;
    case 'unknown':
      return `${name}: unknown (${safeText(harness.reason, 'error')})`;
  }
}

export function formatRemoteProfileStatus(profiles: readonly ProfileStatusEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of profiles) {
    const id = safeText(entry.id, 'unknown');
    const defaultSuffix = entry.isDefault ? ' (machine default)' : '';
    if (entry.id === 'default') {
      lines.push(
        `default (built-in)${defaultSuffix}: your existing sign-ins; remi changes nothing`,
      );
      continue;
    }
    const label = safeText(entry.label, id);
    const access = entry.selectable ? ' [selectable]' : ' [view-only]';
    lines.push(`${id}  ${label}${defaultSuffix}${access}`);
    for (const harness of entry.harnesses) {
      lines.push(`  ${formatRemoteHarnessStatus(harness)}`);
    }
  }
  return lines;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/**
 * Hub profile login checks default to 10s and may be configured up to 120s
 * (`profile-config.ts`); allow 130s once `profile_status_request` is sent.
 */
const DEFAULT_RESPONSE_TIMEOUT_MS = 130_000;

export async function fetchRemoteProfileStatus(
  host: string,
  port: number,
  timeout = DEFAULT_CONNECT_TIMEOUT_MS,
  responseTimeout = DEFAULT_RESPONSE_TIMEOUT_MS,
): Promise<RemoteProfileStatusResult> {
  return new Promise<RemoteProfileStatusResult>((resolve, reject) => {
    let settled = false;
    let authInProgress = false;
    let pendingRequestId: string | undefined;
    let ws: WebSocket;

    try {
      const target = resolveDaemonWsTarget(host, port);
      ws = new WebSocket(target.url, target.options as never);
    } catch (err) {
      const detail = errorToString(err);
      reject(new Error(`Cannot connect to daemon at ${host}:${port}: ${detail}`));
      return;
    }

    let timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      ws.close();
      if (!settled) {
        settled = true;
        reject(new Error(`Timed out connecting to daemon at ${host}:${port}`));
      }
    }, timeout);

    function done(result?: RemoteProfileStatusResult, err?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (err) reject(err);
      else resolve(result ?? { profiles: [] });
    }

    function sendHello(): void {
      const clientId = generateId();
      ws.send(serialize(createHello(clientId, '1.0.0', { mode: 'query' })));
    }

    function handleMessage(msg: ProtocolMessage): void {
      if (msg.type === 'hello_ack') {
        const support = hubSupport(msg, ['profile_status']);
        if (!support.supported) {
          done(undefined, new RemoteProfileStatusUnsupported(support.message));
          return;
        }
        const request = createProfileStatusRequest();
        pendingRequestId = request.id;
        clearTimeout(timer);
        timer = setTimeout(() => {
          ws.close();
          if (!settled) {
            settled = true;
            reject(
              new Error(`Timed out waiting for profile status from daemon at ${host}:${port}`),
            );
          }
        }, responseTimeout);
        ws.send(serialize(request));
      } else if (msg.type === 'profile_status_response') {
        if (pendingRequestId && msg.requestId !== pendingRequestId) return;
        done({
          profiles: msg.profiles,
          ...(msg.refused !== undefined && { refused: msg.refused }),
        });
      } else if (msg.type === 'error') {
        if (msg.code === 'AUTH_REQUIRED') return;
        if (msg.code === 'NO_SESSION') return;
        done(undefined, new Error(`Daemon error: ${safeText(msg.message, 'no message')}`));
      }
    }

    ws.onopen = () => {
      sendHello();
    };

    ws.onmessage = (event: MessageEvent) => {
      const data = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = deserialize(data);
      if (!msg) return;

      if (msg.type === 'auth_challenge') {
        if (authInProgress) return;
        authInProgress = true;
        performAuthHandshake(ws, msg)
          .then(() => {
            authInProgress = false;
            sendHello();
          })
          .catch((err) => {
            done(undefined, err instanceof Error ? err : new Error(String(err)));
          });
        return;
      }

      if (authInProgress) return;
      handleMessage(msg);
    };

    ws.onerror = (event) => {
      const detail = 'message' in event ? `: ${(event as ErrorEvent).message}` : '';
      done(
        undefined,
        new Error(`WebSocket error connecting to daemon at ${host}:${port}${detail}`),
      );
    };

    ws.onclose = () => {
      if (!settled) {
        done(undefined, new Error('Connection closed before profile status was received'));
      }
    };
  });
}
