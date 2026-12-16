/**
 * The hub's `config` capability (#1805, ADR 0052): `config_read_request` and
 * `config_write_request`, and which connections may use them.
 *
 * The route is narrow on purpose. A connection qualifies only when all of these hold:
 * - this process is the hub (`remi serve`), with authentication on;
 * - the connection finished hello, is not query mode, and arrived on a public WebSocket listener
 *   (not the private control listener) directly (not a relay or a hub-to-child proxy);
 * - its TCP peer is an actual loopback address (route selection only: loopback is not identity);
 * - it proved a device key in the challenge, and that key is authorized now.
 * Pairing or approval of that key is enough to read. A write also needs the `settings` scope that
 * only `remi keys grant <fingerprint> settings` gives, and the file effect runs under the
 * authorized-keys lock after checking that the same connection, device grant and settings grant
 * are still current, so a write queued behind a revoke or a re-grant is refused.
 *
 * Every refusal is a typed `CONFIG_NOT_PERMITTED`; nothing here returns a path, raw TOML or
 * another table.
 */

import { isIPv4 } from 'node:net';
import type {
  ConfigReadRequestMessage,
  ConfigWriteRequestMessage,
  ProtocolMessage,
  UUID,
} from '@remi/shared';
import {
  KEEP_AWAKE_STATUS_CAPABILITY,
  createConfigReadResponse,
  createConfigWriteResponse,
} from '@remi/shared';
import type { IdentityStore, SettingsAuthority } from '../../auth/identity-store.ts';
import { appendSettingsAudit, settingsAuditLogLines } from '../../config/settings-audit.ts';
import { readSettings, writeProblem, writeSettings } from '../../config/settings-writer.ts';
import type { Connection } from '../../server/connection.ts';
import { HUB_ROUTE_CAPABILITIES } from '../capabilities.ts';

/**
 * Whether `address` is an IP loopback address as the listener reported it: `127.0.0.0/8`, `::1`
 * or an IPv4-mapped `::ffff:127.x.y.z`. A host name never qualifies.
 */
export function isActualLoopbackPeer(address: string | null): boolean {
  if (!address) return false;
  const lower = address.toLowerCase();
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
  const v4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  return v4.startsWith('127.') && isIPv4(v4);
}

type SettingsConnection = Pick<
  Connection,
  | 'isConnected'
  | 'connectionMode'
  | 'connectionListenerTransport'
  | 'structuredChatProxyAuthority'
  | 'connectionPeerAddress'
  | 'connectionClientPublicKey'
  | 'connectionClientFingerprint'
>;

/** The device identity of a structurally qualifying connection, before any grant is read. */
export interface SettingsRoute {
  readonly connection: SettingsConnection;
  readonly publicKey: string;
  readonly fingerprint: string;
}

/** The structural half of the route check (no lock taken); see the module comment. */
export function settingsRoute(
  connection: SettingsConnection | undefined,
  hub: { readonly serveMode: boolean; readonly authEnabled: boolean },
): SettingsRoute | null {
  if (!hub.serveMode || !hub.authEnabled || !connection) return null;
  const publicKey = connection.connectionClientPublicKey;
  const fingerprint = connection.connectionClientFingerprint;
  const listener = connection.connectionListenerTransport;
  if (
    !connection.isConnected ||
    connection.connectionMode === 'query' ||
    (listener !== 'public-plain' && listener !== 'public-tls') ||
    connection.structuredChatProxyAuthority !== null ||
    !isActualLoopbackPeer(connection.connectionPeerAddress) ||
    !publicKey ||
    !fingerprint
  )
    return null;
  return { connection, publicKey, fingerprint };
}

export interface ConfigEventsDeps {
  readonly serveMode: boolean;
  readonly authEnabled: boolean;
  /** The direct `Connection` behind an id; undefined for relay and other virtual connections. */
  readonly connectionFor: (connectionId: UUID) => SettingsConnection | undefined;
  readonly identityStore: Pick<IdentityStore, 'withSettingsAuthority'>;
  readonly configPath: () => string;
  readonly remiDirectory: () => string;
  /** The per-hub-process key of `revision`. */
  readonly revisionKey: Buffer;
  readonly send: (connectionId: UUID, message: ProtocolMessage) => void;
  readonly log: (line: string) => void;
  readonly logError: (line: string) => void;
  readonly now?: () => Date;
}

export type ConfigEventHandlers = ReturnType<typeof createConfigEventHandlers>;

export function createConfigEventHandlers(deps: ConfigEventsDeps) {
  const hub = { serveMode: deps.serveMode, authEnabled: deps.authEnabled };

  /** The route plus the device's current authority, read under the authorized-keys lock. */
  const currentAuthority = (
    connectionId: UUID,
  ): { readonly route: SettingsRoute; readonly authority: SettingsAuthority } | null => {
    const route = settingsRoute(deps.connectionFor(connectionId), hub);
    if (!route) return null;
    const authority = deps.identityStore.withSettingsAuthority(route.publicKey, (current) =>
      current?.authorizationEpoch && current.fingerprint === route.fingerprint ? current : null,
    );
    return authority ? { route, authority } : null;
  };

  /** The hub capabilities this connection's hello lists: both or neither. */
  const capabilitiesFor = (connectionId: UUID): readonly string[] => {
    try {
      return currentAuthority(connectionId) ? HUB_ROUTE_CAPABILITIES : [];
    } catch {
      return [];
    }
  };

  const notPermittedMessage =
    'Settings are served only to an approved device on this Mac, connected directly to its hub.';

  const read = (connectionId: UUID, request: ConfigReadRequestMessage): void => {
    const current = currentAuthority(connectionId);
    if (!current) {
      deps.send(
        connectionId,
        createConfigReadResponse(request.id, {
          ok: false,
          error: { code: 'CONFIG_NOT_PERMITTED', message: notPermittedMessage },
        }),
      );
      return;
    }
    const model = readSettings({
      configPath: deps.configPath(),
      revisionKey: deps.revisionKey,
      canWrite: current.authority.settingsGrant !== null,
    });
    deps.send(
      connectionId,
      createConfigReadResponse(request.id, {
        ok: true,
        ...model,
        canWrite: current.authority.settingsGrant !== null,
      }),
    );
  };

  const write = (connectionId: UUID, request: ConfigWriteRequestMessage): void => {
    const refuse = (message?: string) =>
      deps.send(
        connectionId,
        createConfigWriteResponse(request.id, {
          ok: false,
          errors: [
            message === undefined
              ? writeProblem('CONFIG_NOT_PERMITTED')
              : { code: 'CONFIG_NOT_PERMITTED', message },
          ],
        }),
      );
    const current = currentAuthority(connectionId);
    if (!current) {
      refuse(notPermittedMessage);
      return;
    }
    if (current.authority.settingsGrant === null) {
      refuse();
      return;
    }
    const { route, authority: original } = current;
    const outcome = writeSettings({
      configPath: deps.configPath(),
      revisionKey: deps.revisionKey,
      revision: request.revision,
      dryRun: request.dryRun === true,
      changes: request.changes,
      authorize: (effect) =>
        deps.identityStore.withSettingsAuthority(route.publicKey, (now) => {
          if (
            !now ||
            now.fingerprint !== original.fingerprint ||
            now.authorizationEpoch !== original.authorizationEpoch ||
            now.settingsGrant === null ||
            now.settingsGrant !== original.settingsGrant ||
            deps.connectionFor(connectionId) !== route.connection ||
            !route.connection.isConnected
          )
            return null;
          return effect();
        }),
    });
    if (!outcome.ok) {
      deps.send(connectionId, createConfigWriteResponse(request.id, outcome));
      return;
    }
    if (outcome.committed && outcome.audit.length > 0) {
      const entry = {
        at: (deps.now?.() ?? new Date()).toISOString(),
        device: { label: original.label, fingerprint: original.fingerprint },
        changes: outcome.audit,
      };
      for (const line of settingsAuditLogLines(entry)) deps.log(line);
      try {
        appendSettingsAudit(deps.remiDirectory(), entry);
      } catch (error) {
        // The write is committed; the person still learns of the fault from the hub log.
        deps.logError(
          `[Config] audit fault: the settings change above was written but not recorded in config-changes.log (${error instanceof Error ? error.name : 'error'})`,
        );
      }
    }
    deps.send(
      connectionId,
      createConfigWriteResponse(request.id, {
        ok: true,
        dryRun: outcome.dryRun,
        revision: outcome.revision,
        changes: outcome.changes,
      }),
    );
  };

  return {
    capabilitiesFor,
    /** Whether this connection gets `hub_status.keepAwake`: the same test as the capabilities. */
    isKeepAwakeEligible: (connectionId: UUID): boolean =>
      capabilitiesFor(connectionId).includes(KEEP_AWAKE_STATUS_CAPABILITY),
    onConfigRequest: async (
      connectionId: UUID,
      request: ConfigReadRequestMessage | ConfigWriteRequestMessage,
    ): Promise<void> => {
      if (request.type === 'config_read_request') read(connectionId, request);
      else write(connectionId, request);
    },
  };
}
