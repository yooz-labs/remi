import {
  type HarnessId,
  PROFILE_EMAIL_REFUSAL,
  PROFILE_PATH_MARKER,
  createProfileCheckRequest,
  createProfileGuideRequest,
  createProfileSettingsRequest,
  createProfileStatusRequest,
  createSessionProfilesRequest,
  hubSupport,
} from '@remi/shared';
import type {
  HelloAckMessage,
  ProfileGuideAction,
  ProfileGuideRefusal,
  ProfileGuideResponseMessage,
  ProfileGuideStep,
  ProfileSettingsResponseMessage,
  ProfileStatusEntry,
  ProfileStatusHarness,
  ProfileStatusRefusal,
  ProfileStatusResponseMessage,
  SessionProfilesResponseMessage,
} from '@remi/shared/protocol.ts';

export type ProfileCapabilityState = 'unsupported' | 'status_unavailable' | 'supported';

export interface ProfileGuideView {
  readonly action: ProfileGuideAction;
  readonly profileId?: string;
  readonly steps?: readonly ProfileGuideStep[];
  readonly refused?: ProfileGuideRefusal;
  readonly error?: string;
}

export interface ProfileStatusMachine {
  readonly connectionId: string;
  readonly identity: string;
  readonly label: string;
  readonly hub: boolean;
  readonly connected: boolean;
  readonly capabilityState: ProfileCapabilityState;
  readonly unsupportedMessage?: string;
  readonly loaded: boolean;
  readonly profiles: readonly ProfileStatusEntry[];
  readonly fallbackProfiles: readonly { readonly id: string; readonly label: string }[];
  readonly statusRefused?: ProfileStatusRefusal;
  readonly statusError?: string;
  readonly pendingChecks: Readonly<Record<string, boolean>>;
  readonly checkErrors: Readonly<Record<string, string>>;
  readonly pendingSettings: Readonly<Record<string, boolean>>;
  readonly settingsByProfile: Readonly<Record<string, ProfileSettingsResponseMessage>>;
  readonly settingsErrors: Readonly<Record<string, string>>;
  readonly guidePending: boolean;
  readonly guide?: ProfileGuideView;
}

export interface ProfileGuideRequestInput {
  readonly action: ProfileGuideAction;
  readonly profileId?: string;
  readonly label?: string;
  readonly harnesses?: readonly HarnessId[];
  readonly expects?: string;
  readonly directory?: string;
}

type OutboundProfileStatusMessage =
  | ReturnType<typeof createProfileStatusRequest>
  | ReturnType<typeof createProfileCheckRequest>
  | ReturnType<typeof createProfileSettingsRequest>
  | ReturnType<typeof createProfileGuideRequest>
  | ReturnType<typeof createSessionProfilesRequest>;

type Send = (connectionId: string, message: OutboundProfileStatusMessage) => boolean;

interface PendingRequest {
  readonly id: string;
  readonly epoch: number;
}

interface PendingGuideRequest extends PendingRequest {
  readonly action: ProfileGuideAction;
  readonly profileId?: string;
}

interface Entry {
  epoch: number;
  view: ProfileStatusMachine;
  listRequest: PendingRequest | null;
  fallbackListRequest: PendingRequest | null;
  checkRequests: Map<string, PendingRequest>;
  settingsRequests: Map<string, PendingRequest>;
  guideRequest: PendingGuideRequest | null;
}

/** Relay child hellos share their hub's connection id and do not replace machine status. */
export function shouldTrackProfileStatusHello(
  mode: 'direct' | 'relay' | null | undefined,
  ack: Pick<HelloAckMessage, 'sessionId'>,
): boolean {
  return mode !== 'relay' || ack.sessionId === null;
}

/** Replace every wire path placeholder with a host-scoped display phrase. */
export function replaceProfilePathMarker(text: string, host: string): string {
  return text.split(PROFILE_PATH_MARKER).join(`a path on ${host}`);
}

export function isKnownProfileExpects(expects: string): expects is 'subscription' | 'api_key' {
  return expects === 'subscription' || expects === 'api_key';
}

export function formatProfileExpects(expects: string): string {
  if (expects === 'subscription') return 'Expects a subscription';
  if (expects === 'api_key') return 'Expects an API key';
  return 'Unknown';
}

export function formatProfileLoginReason(reason: string | undefined): string {
  switch (reason) {
    case 'not_checked':
      return 'Not checked';
    case 'harness_missing':
      return 'CLI not found on this machine';
    case 'timeout':
      return 'Check timed out';
    case 'error':
      return 'Could not check sign-in';
    default:
      return 'Sign-in unknown';
  }
}

export function formatProfileLoginState(harness: ProfileStatusHarness): {
  readonly text: string;
  readonly isWarning: boolean;
  readonly isUnknown: boolean;
} {
  if (!isKnownProfileExpects(harness.expects)) {
    return {
      text: formatProfileLoginReason(harness.reason),
      isWarning: false,
      isUnknown: true,
    };
  }
  switch (harness.login) {
    case 'signed_in':
      return { text: 'Signed in', isWarning: false, isUnknown: false };
    case 'signed_out':
      return { text: 'Not signed in', isWarning: true, isUnknown: false };
    case 'not_own_login':
      return {
        text: `Another sign-in would be used: ${harness.source ?? 'other'}`,
        isWarning: true,
        isUnknown: false,
      };
    case 'unknown':
      return {
        text: formatProfileLoginReason(harness.reason),
        isWarning: false,
        isUnknown: true,
      };
    default:
      return {
        text: formatProfileLoginReason(harness.reason),
        isWarning: false,
        isUnknown: true,
      };
  }
}

export function formatCheckedAge(checkedAt: string | undefined, now: number): string | null {
  if (!checkedAt) return null;
  const parsed = Date.parse(checkedAt);
  if (Number.isNaN(parsed)) return null;
  const elapsedMs = Math.max(0, now - parsed);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return 'Checked just now';
  if (minutes < 60) return `Checked ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Checked ${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `Checked ${days} d ago`;
}

export function formatProfileGuideRefusal(refused: ProfileGuideRefusal | string, host: string): string {
  switch (refused) {
    case 'label_email':
      return PROFILE_EMAIL_REFUSAL;
    case 'id_taken':
      return 'That id is taken';
    case 'id_invalid':
      return 'Use lowercase letters, digits and hyphens, up to 32 characters';
    case 'in_use':
      return 'A session is running in this profile';
    case 'machine_default':
      return "This is the machine's default profile; change that at the machine first";
    case 'directory_invalid':
      return 'Use an absolute path or one starting with ~/';
    case 'unknown_profile':
      return `This profile was not found on ${host}`;
    case 'label_invalid':
      return 'Use a label between 1 and 64 characters';
    case 'profiles_invalid':
      return "This machine's profile settings have an error";
    default:
      return 'This request could not be completed';
  }
}

export function formatProfileStatusRefusal(
  refused: ProfileStatusRefusal | string,
  host: string,
): string {
  switch (refused) {
    case 'profiles_invalid':
      return "This machine's profile settings have an error. Run remi profile ls on the machine.";
    case 'unknown_profile':
      return `This profile was not found on ${host}`;
    default:
      return 'The machine refused this request.';
  }
}

/**
 * Return a picker warning when the target machine supports `profile_status` and
 * reports that the chosen profile's Claude harness is signed out or uses another sign-in.
 * Unknown sign-in states and hubs without `profile_status` never block starting a session.
 */
export function claudeProfileSignInWarning(
  machine: ProfileStatusMachine | undefined,
  profileId: string | null,
): string | null {
  if (!machine || machine.capabilityState !== 'supported' || !profileId || profileId === 'default') {
    return null;
  }
  const entry = machine.profiles.find((profile) => profile.id === profileId);
  if (!entry) return null;
  const claude = entry.harnesses.find((harness) => harness.harness === 'claude');
  if (!claude || !isKnownProfileExpects(claude.expects)) return null;
  if (claude.login === 'signed_out') {
    return 'This profile is not signed in to Claude Code. Open Settings > Profiles to sign in.';
  }
  if (claude.login === 'not_own_login') {
    return `Another sign-in would be used (${claude.source ?? 'other'}). Open Settings > Profiles to sign in.`;
  }
  return null;
}

function pendingFlags(map: Map<string, PendingRequest>): Readonly<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  for (const key of map.keys()) result[key] = true;
  return result;
}

/**
 * Tracks per-connection profile status, read-only settings and CLI guides across
 * connection epochs so stale or disconnected responses are discarded cleanly.
 */
export class ProfileStatusState {
  private readonly entries = new Map<string, Entry>();
  private open = false;
  private readonly send: Send;
  private readonly changed: () => void;

  constructor(send: Send, changed: () => void) {
    this.send = send;
    this.changed = changed;
  }

  all(): ProfileStatusMachine[] {
    return [...this.entries.values()].map(({ view }) => view);
  }

  forConnection(connectionId: string): ProfileStatusMachine | undefined {
    return this.entries.get(connectionId)?.view;
  }

  views(): ProfileStatusMachine[] {
    const selected = new Map<string, ProfileStatusMachine>();
    const rank = (view: ProfileStatusMachine) => (view.connected ? 2 : 0) + (view.hub ? 1 : 0);
    for (const item of this.all()) {
      const previous = selected.get(item.identity);
      if (!previous || rank(item) > rank(previous)) selected.set(item.identity, item);
    }
    return [...selected.values()];
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    if (open) {
      for (const entry of this.entries.values()) {
        if (!entry.view.connected) continue;
        if (entry.view.capabilityState === 'supported') {
          this.sendStatusRequest(entry);
        } else if (entry.view.capabilityState === 'status_unavailable') {
          this.sendFallbackProfilesRequest(entry);
        }
      }
    }
    this.changed();
  }

  hello(connectionId: string, ack: HelloAckMessage, fallbackLabel: string): void {
    const sessionProfilesSupport = hubSupport(ack, ['session_profiles']);
    const profileStatusSupport = hubSupport(ack, ['profile_status']);
    const capabilityState: ProfileCapabilityState = !sessionProfilesSupport.supported
      ? 'unsupported'
      : !profileStatusSupport.supported
        ? 'status_unavailable'
        : 'supported';
    const unsupportedMessage = !sessionProfilesSupport.supported
      ? sessionProfilesSupport.message
      : !profileStatusSupport.supported
        ? profileStatusSupport.message
        : undefined;
    const identity = ack.machine?.id ?? connectionId;
    const previous = this.entries.get(connectionId);
    const epoch = (previous?.epoch ?? 0) + 1;
    const keepCached = previous?.view.identity === identity;
    const entry: Entry = {
      epoch,
      listRequest: null,
      fallbackListRequest: null,
      checkRequests: new Map(),
      settingsRequests: new Map(),
      guideRequest: null,
      view: {
        connectionId,
        identity,
        label: ack.machine?.name ?? fallbackLabel,
        hub: ack.sessionId === null,
        connected: true,
        capabilityState,
        ...(unsupportedMessage !== undefined && { unsupportedMessage }),
        loaded: keepCached && capabilityState === 'supported' ? previous.view.loaded : false,
        profiles: keepCached && capabilityState === 'supported' ? previous.view.profiles : [],
        fallbackProfiles:
          keepCached && capabilityState === 'status_unavailable'
            ? previous.view.fallbackProfiles
            : [],
        pendingChecks: {},
        checkErrors: {},
        pendingSettings: {},
        settingsByProfile:
          keepCached && capabilityState === 'supported' ? previous.view.settingsByProfile : {},
        settingsErrors: {},
        guidePending: false,
      },
    };
    this.entries.set(connectionId, entry);
    if (this.open) {
      if (capabilityState === 'supported') this.sendStatusRequest(entry);
      else if (capabilityState === 'status_unavailable') this.sendFallbackProfilesRequest(entry);
    }
    this.changed();
  }

  ensureLoaded(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (
      !entry ||
      !entry.view.connected ||
      entry.view.capabilityState !== 'supported' ||
      entry.view.loaded ||
      entry.listRequest !== null
    ) {
      return;
    }
    this.sendStatusRequest(entry);
  }

  refreshStatus(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'supported') return;
    this.sendStatusRequest(entry);
  }

  check(connectionId: string, profileId: string): void {
    const entry = this.entries.get(connectionId);
    if (
      !entry ||
      !entry.view.connected ||
      entry.view.capabilityState !== 'supported' ||
      entry.checkRequests.has(profileId)
    ) {
      return;
    }
    const request = createProfileCheckRequest(profileId);
    if (!this.send(connectionId, request)) return;
    entry.checkRequests.set(profileId, { id: request.id, epoch: entry.epoch });
    const nextErrors = { ...entry.view.checkErrors };
    delete nextErrors[profileId];
    entry.view = {
      ...entry.view,
      pendingChecks: pendingFlags(entry.checkRequests),
      checkErrors: nextErrors,
    };
    this.changed();
  }

  requestSettings(connectionId: string, profileId: string): void {
    const entry = this.entries.get(connectionId);
    if (
      !entry ||
      !entry.view.connected ||
      entry.view.capabilityState !== 'supported' ||
      entry.settingsRequests.has(profileId)
    ) {
      return;
    }
    const request = createProfileSettingsRequest(profileId);
    if (!this.send(connectionId, request)) return;
    entry.settingsRequests.set(profileId, { id: request.id, epoch: entry.epoch });
    const nextErrors = { ...entry.view.settingsErrors };
    delete nextErrors[profileId];
    entry.view = {
      ...entry.view,
      pendingSettings: pendingFlags(entry.settingsRequests),
      settingsErrors: nextErrors,
    };
    this.changed();
  }

  requestGuide(connectionId: string, input: ProfileGuideRequestInput): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'supported') return;
    const request = createProfileGuideRequest(input);
    if (!this.send(connectionId, request)) return;
    entry.guideRequest = {
      id: request.id,
      epoch: entry.epoch,
      action: input.action,
      ...(input.profileId !== undefined && { profileId: input.profileId }),
    };
    entry.view = {
      ...entry.view,
      guidePending: true,
    };
    this.changed();
  }

  clearGuide(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry) return;
    entry.guideRequest = null;
    const { guide: _removed, ...rest } = entry.view;
    entry.view = { ...rest, guidePending: false };
    this.changed();
  }

  disconnect(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected) return;
    entry.epoch += 1;
    entry.listRequest = null;
    entry.fallbackListRequest = null;
    entry.checkRequests.clear();
    entry.settingsRequests.clear();
    entry.guideRequest = null;
    entry.view = {
      ...entry.view,
      connected: false,
      pendingChecks: {},
      pendingSettings: {},
      guidePending: false,
    };
    this.changed();
  }

  forget(connectionId: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry) return;
    entry.epoch += 1;
    this.entries.delete(connectionId);
    this.changed();
  }

  receiveStatus(connectionId: string, message: ProfileStatusResponseMessage): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'supported') return;

    if (
      entry.listRequest &&
      entry.listRequest.id === message.requestId &&
      entry.listRequest.epoch === entry.epoch
    ) {
      entry.listRequest = null;
      const { statusRefused: _oldRefused, statusError: _oldErr, ...rest } = entry.view;
      entry.view = {
        ...rest,
        loaded: true,
        profiles: message.refused ? [] : message.profiles,
        ...(message.refused !== undefined && { statusRefused: message.refused }),
      };
      this.changed();
      return;
    }

    const matchedCheck = [...entry.checkRequests.entries()].find(
      ([, pending]) => pending.id === message.requestId && pending.epoch === entry.epoch,
    );
    if (!matchedCheck) return;
    const [profileId] = matchedCheck;
    entry.checkRequests.delete(profileId);

    const nextCheckErrors = { ...entry.view.checkErrors };
    let nextProfiles = entry.view.profiles;
    if (message.refused) {
      nextCheckErrors[profileId] = formatProfileStatusRefusal(message.refused, entry.view.label);
    } else {
      delete nextCheckErrors[profileId];
      if (message.profiles.length > 0) {
        const byId = new Map(message.profiles.map((profile) => [profile.id, profile]));
        const seen = new Set<string>();
        nextProfiles = entry.view.profiles.map((existing) => {
          const updated = byId.get(existing.id);
          if (updated) {
            seen.add(existing.id);
            return updated;
          }
          return existing;
        });
        for (const incoming of message.profiles) {
          if (!seen.has(incoming.id)) nextProfiles = [...nextProfiles, incoming];
        }
      }
    }
    entry.view = {
      ...entry.view,
      loaded: true,
      profiles: nextProfiles,
      pendingChecks: pendingFlags(entry.checkRequests),
      checkErrors: nextCheckErrors,
    };
    this.changed();
  }

  receiveSettings(connectionId: string, message: ProfileSettingsResponseMessage): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'supported') return;
    const matched = [...entry.settingsRequests.entries()].find(
      ([, pending]) => pending.id === message.requestId && pending.epoch === entry.epoch,
    );
    if (!matched) return;
    const [profileId] = matched;
    entry.settingsRequests.delete(profileId);
    const nextErrors = { ...entry.view.settingsErrors };
    delete nextErrors[profileId];
    entry.view = {
      ...entry.view,
      pendingSettings: pendingFlags(entry.settingsRequests),
      settingsByProfile: {
        ...entry.view.settingsByProfile,
        [profileId]: message,
      },
      settingsErrors: nextErrors,
    };
    this.changed();
  }

  receiveGuide(connectionId: string, message: ProfileGuideResponseMessage): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'supported') return;
    if (
      !entry.guideRequest ||
      entry.guideRequest.id !== message.requestId ||
      entry.guideRequest.epoch !== entry.epoch
    ) {
      return;
    }
    const { action, profileId } = entry.guideRequest;
    entry.guideRequest = null;
    entry.view = {
      ...entry.view,
      guidePending: false,
      guide: {
        action,
        ...(profileId !== undefined && { profileId }),
        ...(message.steps !== undefined && { steps: message.steps }),
        ...(message.refused !== undefined && { refused: message.refused }),
      },
    };
    this.changed();
  }

  receiveFallbackProfiles(connectionId: string, message: SessionProfilesResponseMessage): void {
    const entry = this.entries.get(connectionId);
    if (!entry || !entry.view.connected || entry.view.capabilityState !== 'status_unavailable') {
      return;
    }
    if (
      !entry.fallbackListRequest ||
      entry.fallbackListRequest.id !== message.requestId ||
      entry.fallbackListRequest.epoch !== entry.epoch
    ) {
      return;
    }
    entry.fallbackListRequest = null;
    entry.view = {
      ...entry.view,
      loaded: true,
      fallbackProfiles: message.refused
        ? []
        : message.profiles.map((profile) => ({ id: profile.id, label: profile.label })),
    };
    this.changed();
  }

  refuse(connectionId: string, requestId: string, errorMessage?: string): void {
    const entry = this.entries.get(connectionId);
    if (!entry) return;
    const text = errorMessage || 'The machine refused this request.';

    if (entry.listRequest?.id === requestId && entry.listRequest.epoch === entry.epoch) {
      entry.listRequest = null;
      entry.view = { ...entry.view, loaded: true, statusError: text };
      this.changed();
      return;
    }

    if (
      entry.fallbackListRequest?.id === requestId &&
      entry.fallbackListRequest.epoch === entry.epoch
    ) {
      entry.fallbackListRequest = null;
      entry.view = { ...entry.view, loaded: true };
      this.changed();
      return;
    }

    const matchedCheck = [...entry.checkRequests.entries()].find(
      ([, pending]) => pending.id === requestId && pending.epoch === entry.epoch,
    );
    if (matchedCheck) {
      const [profileId] = matchedCheck;
      entry.checkRequests.delete(profileId);
      entry.view = {
        ...entry.view,
        pendingChecks: pendingFlags(entry.checkRequests),
        checkErrors: { ...entry.view.checkErrors, [profileId]: text },
      };
      this.changed();
      return;
    }

    const matchedSettings = [...entry.settingsRequests.entries()].find(
      ([, pending]) => pending.id === requestId && pending.epoch === entry.epoch,
    );
    if (matchedSettings) {
      const [profileId] = matchedSettings;
      entry.settingsRequests.delete(profileId);
      entry.view = {
        ...entry.view,
        pendingSettings: pendingFlags(entry.settingsRequests),
        settingsErrors: { ...entry.view.settingsErrors, [profileId]: text },
      };
      this.changed();
      return;
    }

    if (entry.guideRequest?.id === requestId && entry.guideRequest.epoch === entry.epoch) {
      const { action, profileId } = entry.guideRequest;
      entry.guideRequest = null;
      entry.view = {
        ...entry.view,
        guidePending: false,
        guide: {
          action,
          ...(profileId !== undefined && { profileId }),
          error: text,
        },
      };
      this.changed();
    }
  }

  private sendStatusRequest(entry: Entry): void {
    const request = createProfileStatusRequest();
    if (!this.send(entry.view.connectionId, request)) return;
    entry.listRequest = { id: request.id, epoch: entry.epoch };
  }

  private sendFallbackProfilesRequest(entry: Entry): void {
    const request = createSessionProfilesRequest();
    if (!this.send(entry.view.connectionId, request)) return;
    entry.fallbackListRequest = { id: request.id, epoch: entry.epoch };
  }
}
