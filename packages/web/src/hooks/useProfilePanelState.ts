import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import { removeProfileConnectionState } from '@/lib/profile-sharing';
import type { ProfileSharingSources } from '@/lib/profile-sharing';
import {
  activeChoicesKey,
  createInitialProfileSheetState,
  profileSheetReducer,
  type ProfileSheetAction,
} from '@/lib/profile-sheet-state';
import { ProfileStatusState } from '@/lib/profile-status';
import { ProfileUsageState, usageConnectionLabel } from '@/lib/profile-usage';
import { CHOICE_TIMEOUT_MS, choiceText, supportsSessionChoices } from '@/lib/session-choices';
import type { ConnectionId } from '@/types';
import { type HarnessId, createSessionChoicesRequest, hubSupport } from '@remi/shared';
import type { ProtocolMessage, RecentDirectory, SessionChoicesResponseMessage } from '@remi/shared/protocol.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export function useProfilePanelModel() {
  // New-session sheet (#638): recent project directories from the daemon.
  const [profileSheetState, publishProfileSheet] = useState(createInitialProfileSheetState);
  const profileSheetRef = useRef(profileSheetState);
  const composerChoicesRef = useRef(new Map<string, {
    readonly connectionId: ConnectionId;
    readonly receive: (response: SessionChoicesResponseMessage) => void;
  }>());
  const choicesRequestsRef = useRef(new Map<string, ConnectionId>());
  // Request ownership is recorded before another click, frame, or effect can run.
  const dispatchProfileSheet = useCallback((action: ProfileSheetAction): boolean => {
    const previous = profileSheetRef.current;
    const next = profileSheetReducer(previous, action);
    if (next === previous) return false;
    profileSheetRef.current = next;
    publishProfileSheet(next);
    return true;
  }, []);
  const [connectionHarnesses, setConnectionHarnesses] = useState<
    Readonly<Record<string, readonly HarnessId[]>>
  >({});
  const connectionProtocolVersionsRef = useRef<Map<ConnectionId, unknown>>(new Map());
  const [recentDirectories, setRecentDirectories] = useState<readonly RecentDirectory[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [showSettings, setShowSettings] = useState(false);
  const [usageRevision, setUsageRevision] = useState(0);
  const usageSendRef = useRef<(id: string, message: ProtocolMessage) => boolean>(() => false);
  const usageRef = useRef<ProfileUsageState | null>(null);
  if (!usageRef.current)
    usageRef.current = new ProfileUsageState(
      (id, message) => usageSendRef.current(id, message),
      () => setUsageRevision((revision) => revision + 1),
    );
  const [profileStatusRevision, setProfileStatusRevision] = useState(0);
  const profileStatusRef = useRef<ProfileStatusState | null>(null);
  if (!profileStatusRef.current)
    profileStatusRef.current = new ProfileStatusState(
      (id, message) => usageSendRef.current(id, message),
      () => setProfileStatusRevision((revision) => revision + 1),
    );
  const usageCapabilitiesRef = useRef(new Map<string, boolean>());

  const profileCapabilitiesRef = useRef<Map<ConnectionId, boolean>>(new Map());
  const profileSharingRef = useRef<Map<ConnectionId, ProfileSharingSources>>(new Map());
  const profileAckCarriesRef = useRef<Map<ConnectionId, boolean>>(new Map());

  // Fallback timer so the new-session sheet leaves its loading state even if the
  // daemon never answers session_history_request (#638 review).
  const historyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    clearTimeout(historyTimeoutRef.current ?? undefined);
    historyTimeoutRef.current = null;
  }, []);

  return {
    profileSheetState,
    profileSheetRef,
    choicesRequestsRef,
    composerChoicesRef,
    dispatchProfileSheet,
    connectionHarnesses,
    setConnectionHarnesses,
    connectionProtocolVersionsRef,
    recentDirectories,
    setRecentDirectories,
    historyLoading,
    setHistoryLoading,
    showSettings,
    setShowSettings,
    usageRevision,
    setUsageRevision,
    usageSendRef,
    usageRef,
    profileStatusRevision,
    setProfileStatusRevision,
    profileStatusRef,
    usageCapabilitiesRef,
    profileCapabilitiesRef,
    profileSharingRef,
    profileAckCarriesRef,
    historyTimeoutRef,
  };
}

export function useProfileSettingsViews({
  profile,
  manager,
  usageConnectionId,
}: {
  usageConnectionId?: ConnectionId | undefined;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    | 'usageSendRef'
    | 'usageRef'
    | 'showSettings'
    | 'profileStatusRef'
    | 'usageCapabilitiesRef'
    | 'usageRevision'
    | 'profileStatusRevision'
  >;
  manager: Pick<UseConnectionManagerReturn, 'sendMessage' | 'connections'>;
}) {
  const {
    usageSendRef,
    usageRef,
    showSettings,
    profileStatusRef,
    usageCapabilitiesRef,
    usageRevision,
    profileStatusRevision,
  } = profile;
  const { sendMessage: cmSendMessage, connections } = manager;

  usageSendRef.current = (id, message) => cmSendMessage(id as ConnectionId, message);
  useEffect(() => {
    usageRef.current?.setOpen(
      showSettings,
      usageConnectionId,
    );
  }, [showSettings, usageConnectionId]);
  useEffect(() => {
    profileStatusRef.current?.setOpen(showSettings);
  }, [showSettings]);
  useEffect(() => {
    for (const view of usageRef.current?.all() ?? []) {
      const connection = connections.find((c) => c.connectionId === view.connectionId);
      if (!connection) {
        usageRef.current?.disconnect(view.connectionId);
        usageCapabilitiesRef.current.delete(view.connectionId);
      } else if (connection.status !== 'connected') {
        usageRef.current?.disconnect(view.connectionId);
        usageCapabilitiesRef.current.delete(view.connectionId);
      }
    }
    for (const view of profileStatusRef.current?.all() ?? []) {
      const connection = connections.find((c) => c.connectionId === view.connectionId);
      if (!connection) {
        profileStatusRef.current?.forget(view.connectionId);
      } else if (connection.status !== 'connected') {
        profileStatusRef.current?.disconnect(view.connectionId);
      }
    }
  }, [connections]);
  const usageMachines = useMemo(() => usageRef.current?.views() ?? [], [usageRevision]);
  const profileStatusMachines = useMemo(
    () => profileStatusRef.current?.views() ?? [],
    [profileStatusRevision],
  );

  const formUsage = useMemo(
    () => usageRef.current?.all().find((view) => view.connectionId === usageConnectionId),
    [usageConnectionId, usageRevision],
  );
  return { usageMachines, profileStatusMachines, formUsage };
}

export function useProfilePanelState({
  manager,
  profile,
}: {
  manager: Pick<UseConnectionManagerReturn, 'connections' | 'sendMessage'>;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    | 'connectionHarnesses'
    | 'profileStatusRef'
    | 'profileStatusRevision'
    | 'profileSheetState'
    | 'profileSheetRef'
    | 'choicesRequestsRef'
    | 'usageRef'
    | 'connectionProtocolVersionsRef'
    | 'setConnectionHarnesses'
    | 'profileCapabilitiesRef'
    | 'profileSharingRef'
    | 'profileAckCarriesRef'
    | 'dispatchProfileSheet'
  >;
}) {
  const { connections } = manager;
  const {
    connectionHarnesses,
    profileStatusRef,
    profileStatusRevision,
    profileSheetState,
    profileSheetRef,
    choicesRequestsRef,
    usageRef,
    connectionProtocolVersionsRef,
    setConnectionHarnesses,
    profileCapabilitiesRef,
    profileSharingRef,
    profileAckCarriesRef,
    dispatchProfileSheet,
  } = profile;

  const newSessionConnection = connections.find(
    (connection) => connection.connectionId === profileSheetState.connectionId,
  );
  const newSessionProfilesEnabled = newSessionConnection
    ? hubSupport(newSessionConnection, ['session_profiles']).supported
    : false;
  const newSessionHarnesses = newSessionConnection
    ? (connectionHarnesses[newSessionConnection.connectionId] ?? [])
    : [];
  const newSessionProfileStatus = useMemo(
    () =>
      newSessionConnection
        ? profileStatusRef.current?.hubForConnection(newSessionConnection.connectionId)
        : undefined,
    [newSessionConnection, profileStatusRevision],
  );
  useEffect(() => {
    if (profileSheetState.open && newSessionProfileStatus) {
      profileStatusRef.current?.ensureLoaded(newSessionProfileStatus.connectionId);
    }
  }, [profileSheetState.open, newSessionProfileStatus]);

  useEffect(() => {
    const currentConnectionIds = new Set(connections.map((connection) => connection.connectionId));
    for (const connectionId of connectionProtocolVersionsRef.current.keys()) {
      if (!currentConnectionIds.has(connectionId)) {
        connectionProtocolVersionsRef.current.delete(connectionId);
      }
    }
    setConnectionHarnesses((prev) => {
      let changed = false;
      const next: Record<string, readonly HarnessId[]> = {};
      for (const [connectionId, harnesses] of Object.entries(prev)) {
        if (currentConnectionIds.has(connectionId as ConnectionId)) {
          next[connectionId] = harnesses;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    const profileConnectionIds = new Set<ConnectionId>([
      ...profileCapabilitiesRef.current.keys(),
      ...profileSharingRef.current.keys(),
      ...profileAckCarriesRef.current.keys(),
    ]);
    for (const connectionId of profileConnectionIds) {
      if (!currentConnectionIds.has(connectionId)) {
        removeProfileConnectionState(
          connectionId,
          profileCapabilitiesRef.current,
          profileSharingRef.current,
          profileAckCarriesRef.current,
        );
      }
    }
  }, [connections]);

  const hubId = profileSheetState.connectionId;
  const machineLabel = hubId === undefined ? 'this machine' :
    usageRef.current?.all().find((view) => view.connectionId === hubId)?.label ??
    usageConnectionLabel(newSessionConnection?.mode, newSessionConnection?.url, hubId);
  const connectionError = hubId !== undefined &&
    (newSessionConnection?.status !== 'connected' || newSessionConnection.capabilities === undefined)
    ? `The connection to ${choiceText(machineLabel)} was lost.`
    : undefined;
  useEffect(() => {
    if (!connectionError || hubId === undefined) return;
    const { create, lookup } = profileSheetRef.current;
    // Keep a ready picker visible while offline. A new hello invalidates its lookup before reuse.
    if (create.status === 'pending') {
      dispatchProfileSheet({ type: 'request-error', connectionId: hubId, requestId: create.requestId, message: connectionError });
    } else if (lookup.status === 'loading') {
      dispatchProfileSheet({ type: 'connection-lost', connectionId: hubId });
    }
  }, [connectionError, hubId, profileSheetState.create, profileSheetState.lookup]);

  const choicesHub = newSessionConnection?.status === 'connected' &&
    newSessionConnection.sessionId === null &&
    supportsSessionChoices({
      protocolVersion: connectionProtocolVersionsRef.current.get(newSessionConnection.connectionId),
      capabilities: newSessionConnection.capabilities ?? [],
    })
    ? newSessionConnection
    : undefined;
  const choicesConnectionId = choicesHub?.connectionId;
  const key = choicesConnectionId === undefined ? undefined : activeChoicesKey(profileSheetState);
  const choices = key === undefined ? undefined : profileSheetState.choices[key];
  const { selectedProfile, selectedHarness } = profileSheetState;
  const { sendMessage } = manager;
  useEffect(() => {
    if (
      choicesConnectionId === undefined ||
      key === undefined ||
      choices ||
      selectedProfile === null
    ) return;
    const request = createSessionChoicesRequest(selectedProfile, selectedHarness);
    if (!dispatchProfileSheet({
      type: 'choices-started',
      key,
      choices: { status: 'loading', requestId: request.id, deadline: performance.now() + CHOICE_TIMEOUT_MS },
    })) return;
    if (sendMessage(choicesConnectionId, request)) {
      const requests = choicesRequestsRef.current;
      requests.set(request.id, choicesConnectionId);
      if (requests.size > 128) {
        const oldest = requests.keys().next().value;
        if (oldest !== undefined) requests.delete(oldest);
      }
    } else {
      dispatchProfileSheet({ type: 'choices-expired', key, requestId: request.id });
    }
  }, [choicesConnectionId, key, choices, selectedProfile, selectedHarness, sendMessage, dispatchProfileSheet]);

  useEffect(() => {
    if (key === undefined || choices?.status !== 'loading') return;
    const timer = setTimeout(() => {
      dispatchProfileSheet({ type: 'choices-expired', key, requestId: choices.requestId });
    }, Math.max(0, choices.deadline - performance.now()));
    return () => clearTimeout(timer);
  }, [key, choices, dispatchProfileSheet]);

  return { newSessionHarnesses, newSessionProfilesEnabled, newSessionProfileStatus, choicesHub, connectionError, machineLabel };
}
