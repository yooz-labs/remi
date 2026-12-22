import type { UseConnectionManagerReturn } from '@/hooks/useConnectionManager';
import { removeProfileConnectionState } from '@/lib/profile-sharing';
import type { ProfileSharingSources } from '@/lib/profile-sharing';
import { createInitialProfileSheetState, profileSheetReducer } from '@/lib/profile-sheet-state';
import { ProfileStatusState } from '@/lib/profile-status';
import { ProfileUsageState } from '@/lib/profile-usage';
import type { ConnectionId } from '@/types';
import { type HarnessId, hubSupport } from '@remi/shared';
import type { ProtocolMessage, RecentDirectory } from '@remi/shared/protocol.ts';
import { useEffect, useMemo, useReducer, useRef, useState } from 'react';

export function useProfilePanelModel() {
  // New-session sheet (#638): recent project directories from the daemon.
  const [profileSheetState, dispatchProfileSheet] = useReducer(profileSheetReducer, undefined, () =>
    createInitialProfileSheetState(),
  );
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

  return {
    profileSheetState,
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
}: {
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
    usageRef.current?.setOpen(showSettings);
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

  return { usageMachines, profileStatusMachines };
}

export function useProfilePanelState({
  manager,
  profile,
}: {
  manager: Pick<UseConnectionManagerReturn, 'connections'>;
  profile: Pick<
    ReturnType<typeof useProfilePanelModel>,
    | 'connectionHarnesses'
    | 'profileStatusRef'
    | 'profileStatusRevision'
    | 'profileSheetState'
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
    connectionProtocolVersionsRef,
    setConnectionHarnesses,
    profileCapabilitiesRef,
    profileSharingRef,
    profileAckCarriesRef,
    dispatchProfileSheet,
  } = profile;

  const newSessionConnection = connections.find((connection) => connection.status === 'connected');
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

  useEffect(() => {
    const pendingConnectionId =
      profileSheetState.lookup.status === 'loading' || profileSheetState.lookup.status === 'ready'
        ? profileSheetState.lookup.connectionId
        : profileSheetState.create.status === 'pending'
          ? profileSheetState.create.connectionId
          : null;
    if (pendingConnectionId === null) return;
    if (
      connections.some(
        (connection) =>
          connection.connectionId === pendingConnectionId && connection.status === 'connected',
      )
    ) {
      return;
    }
    dispatchProfileSheet({ type: 'connection-lost', connectionId: pendingConnectionId });
  }, [connections, profileSheetState.create, profileSheetState.lookup]);

  return { newSessionHarnesses, newSessionProfilesEnabled, newSessionProfileStatus };
}
