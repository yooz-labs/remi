import { hubSupport } from '@remi/shared';
import {
  createCreateSessionRequest,
  createSessionProfilesRequest,
} from '@remi/shared/protocol.ts';
import type { ProtocolMessage } from '@remi/shared/protocol.ts';
import type { HarnessId, UUID } from '@remi/shared';

type CapabilitySnapshot = {
  readonly protocolVersion?: unknown;
  readonly capabilities?: readonly string[];
};

type SendProtocolMessage = (message: ProtocolMessage) => boolean;

/** Send a profile lookup only when the connection advertises the request capability. */
export function sendSessionProfilesRequest(
  connection: CapabilitySnapshot,
  send: SendProtocolMessage,
  directory?: string,
): UUID | null {
  if (!hubSupport(connection, ['session_profiles']).supported) return null;
  const request = createSessionProfilesRequest(directory);
  return send(request) ? request.id : null;
}

/** Preserve legacy create frames unless the profile capability authorizes a profile choice or a non-Claude harness is selected. */
export function sendNewSessionRequest(
  connection: CapabilitySnapshot,
  send: SendProtocolMessage,
  directory?: string,
  options?: { readonly profile?: string | undefined; readonly harness?: HarnessId | undefined },
): UUID | null {
  const supportsProfiles = hubSupport(connection, ['session_profiles']).supported;
  const harness = options?.harness;
  const hasExplicitHarness = harness !== undefined && harness !== 'claude';
  const request = createCreateSessionRequest(
    directory,
    supportsProfiles && options?.profile !== undefined
      ? { harness: harness ?? 'claude', profile: options.profile }
      : hasExplicitHarness
        ? { harness }
        : {},
  );
  return send(request) ? request.id : null;
}
