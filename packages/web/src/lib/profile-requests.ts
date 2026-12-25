import { hubSupport } from '@remi/shared';
import {
  createCreateSessionRequest,
  createSessionProfilesRequest,
} from '@remi/shared/protocol.ts';
import type { ProtocolMessage } from '@remi/shared/protocol.ts';
import { supportsSessionChoices } from '@/lib/session-choices';
import type { HarnessId, SessionChoiceSelection, UUID } from '@remi/shared';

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

export interface NewSessionOptions extends SessionChoiceSelection {
  readonly profile?: string | undefined;
  readonly harness?: HarnessId | undefined;
}

/** Preserve legacy create frames unless the profile capability authorizes a profile choice or a non-Claude harness is selected. */
export function sendNewSessionRequest(
  connection: CapabilitySnapshot,
  send: SendProtocolMessage,
  directory?: string,
  options?: NewSessionOptions,
): UUID | null {
  const supportsProfiles = hubSupport(connection, ['session_profiles']).supported;
  const harness = options?.harness;
  const hasExplicitHarness = harness !== undefined && harness !== 'claude';
  const profile = supportsProfiles ? options?.profile : undefined;
  const choice = profile !== undefined && supportsSessionChoices(connection) && options?.model !== undefined
    ? { model: options.model, effort: options.effort }
    : {};
  const request = createCreateSessionRequest(directory, {
    harness: profile !== undefined ? (harness ?? 'claude') : hasExplicitHarness ? harness : undefined,
    profile,
    ...choice,
  });
  return send(request) ? request.id : null;
}
