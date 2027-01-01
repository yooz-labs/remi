import { ComposerModelChip } from '@/components/chat/ComposerModelChip';
import { useComposerModel } from '@/hooks/useComposerModel';
import { type SessionActionResult, useSessionActions } from '@/hooks/useSessionActions';
/**
 * Remi App - Claude Code Session Monitor
 *
 * Main application component wired to real daemon data.
 */

import { ChatView } from '@/components/chat';
import { chatReconnectAvailable, chatUnavailableReason } from '@/components/chat/ChatView';
import { AppLayout } from '@/components/layout';
import { ConnectModal, NewSessionModal, SessionList } from '@/components/session';
import { RelayDevicesPanel } from '@/components/session/RelayDevicesPanel';
import { SettingsPanel } from '@/components/settings';
import { NativeIdentityPanel } from '@/components/settings/NativeIdentityPanel';
import { useConnectionManager } from '@/hooks';
import { useChatActions, useChatRefMirrors, useChatState } from '@/hooks/useChatActions';
import {
  useProfilePanelModel,
  useProfilePanelState,
  useProfileSettingsViews,
} from '@/hooks/useProfilePanelState';
import {
  useProtocolMessageHandler,
  useProtocolRefs,
  useSubagentBoard,
  useSubagentBoardState,
} from '@/hooks/useProtocolMessageHandler';
import {
  usePushState,
  useRelayAnswerOutcome,
  useRelayIdentity,
  useSecurePushEffects,
  useSettingsAppearance,
} from '@/hooks/useSecurePushEffects';
import {
  useConnectModalState,
  useDirectConnectionRestore,
  useSessionConnectionEffects,
  useSessionLifecycleActions,
  useSessionState,
} from '@/hooks/useSessionLifecycleActions';
import { dismissCodexSessionNotice, selectVisibleCodexNotice } from '@/lib/codex-startup-notice';
import { composerRouteOf } from '@/lib/composer-routes';
import { deriveConnectionBannerError } from '@/lib/connection-banner';
import { hasIdentity } from '@/lib/identity-client';
import {
  currentNativeIdentity,
  inspectNativeIdentity,
  unlockNativeIdentity,
  usesNativeIdentity,
} from '@/lib/native-identity';
import { enableNativeSecurePush } from '@/lib/native-push-registration';
import { forgetNativeRelayPin } from '@/lib/native-push-trust';
import { forgetRelayPin } from '@/lib/relay-pins';
import { delegationBadge } from '@/lib/subagent-board';
import type { ConnectionId } from '@/types';
import {
  type ErrorMessage,
  type SessionControlsUpdateResultMessage,
  type SubagentControlAction,
} from '@remi/shared';
import { useCallback, useMemo, useRef, useState } from 'react';

function App() {
  const [deviceConnectionId, setDeviceConnectionId] = useState<ConnectionId | null>(null);
  const [relayForgetError, setRelayForgetError] = useState<string | null>(null);
  const session = useSessionState();
  const chat = useChatState();
  const profile = useProfilePanelModel();
  const push = usePushState();
  const protocol = useProtocolRefs();
  const modal = useConnectModalState();
  useSettingsAppearance({ push });
  const board = useSubagentBoardState(session.setSessions, protocol.requestSessionListRef);
  const handleMessage = useProtocolMessageHandler({
    session,
    protocol,
    profile,
    push,
    chat,
    board,
  });
  useChatRefMirrors({ session, chat });
  const handleRelayAnswerOutcome = useRelayAnswerOutcome({ session });

  const { settings, unlockedIdentity } = push;
  const sessionActionResult = useRef<(id: string, result: SessionActionResult) => void>(() => {});
  const sessionActionError = useRef<(id: string, error: ErrorMessage) => boolean>(() => false);
  const sessionControlsUpdateResult = useRef<(id: ConnectionId, result: SessionControlsUpdateResultMessage) => void>(() => {});
  const sessionControlsUpdateError = useRef<(id: ConnectionId, error: ErrorMessage) => boolean>(() => false);
  const manager = useConnectionManager({
    onMessage: (id, message) => {
      if (message.type === 'compact_result' || message.type === 'handoff_brief_result') {
        sessionActionResult.current(id, message);
        return;
      }
      if (message.type === 'session_controls_update_result') {
        sessionControlsUpdateResult.current(id, message);
        return;
      }
      if (message.type === 'error' && (sessionActionError.current(id, message) || sessionControlsUpdateError.current(id, message)))
        return;
      handleMessage(id, message);
    },
    onAnswerOutcome: handleRelayAnswerOutcome,
    unlockedIdentity,
    clientId: 'remi-web',
    clientVersion: '0.0.1',
    autoReconnect: settings.autoReconnect,
    imagePreviews: settings.imagesInChat === 'previews',
  });
  const {
    connections,
    connectRelay,
    requestSessionAttach,
    listRelayDevices,
    revokeRelayDevice,
    unregisterRelayPush,
    disconnect: disconnectConnection,
    reconnect: reconnectConnection,
    reconnectChat: reconnectChatConnection,
    requestSessionList,
    needsPassphrase,
    passphraseServerFingerprint,
    receiveBrowserLinks,
    stopBrowserLinks,
    openBrowserLink,
    downloadFile,
    cancelFileDownload,
    dismissFileDownload,
    saveDownloadedFile,
    releaseFileDownloadSave,
    uploadImage,
    cancelImageUpload,
    dismissImageUpload,
    addImageToDraft,
    composerImages,
    sentImages,
    loadSentImages,
    chatMedia,
    getChatMediaItem,
    subscribeChatMediaItem,
    setChatMediaVisible,
    setChatMediaDialogOpen,
    loadChatMedia,
    retryChatMedia,
    loadOlderChatMedia,
    canAddComposerImage,
    addComposerImage,
    removeComposerImage,
    getOwnFingerprint,
    getConnectionMode,
    getDirectConnectionUrl,
    getSessionId,
    requestTranscriptLoad,
  } = manager;
  const { sessions, activeSessionId, resumingSession, codexNotices, setCodexNotices } = session;
  const { sendRefusal, setSendRefusal } = chat;
  const {
    profileSheetState,
    dispatchProfileSheet,
    recentDirectories,
    historyLoading,
    showSettings,
    setShowSettings,
    usageRef,
    profileStatusRef,
  } = profile;
  const { showConnectModal, setShowConnectModal, setModalConnectionId, openConnectModal } = modal;

  protocol.connectionModeRef.current = getConnectionMode;
  protocol.directConnectionUrlRef.current = getDirectConnectionUrl;
  protocol.getSessionIdRef.current = getSessionId;
  session.sessionsRef.current = sessions;
  protocol.requestSessionListRef.current = requestSessionList;
  protocol.requestTranscriptLoadRef.current = requestTranscriptLoad;
  protocol.connectionsRef.current = connections;

  const { boardView, handleSubagentControl } = useSubagentBoard({
    board,
    manager,
    session,
    protocol,
  });
  const { getActiveConnectionId, modalConnection, connectedIds, hasAnyConnected } =
    useSessionConnectionEffects({ manager, session, modal });
  const handleNativeIdentityReady = useRelayIdentity({ manager, push });
  useDirectConnectionRestore({ connectedIds, manager, protocol });
  const { handleSettingsChange, nativeIdentity, hasRelayMachine } = useSecurePushEffects({
    connectedIds,
    profile,
    session,
    manager,
    protocol,
    push,
  });
  const { newSessionHarnesses, newSessionProfilesEnabled, newSessionProfileStatus, choicesHub, connectionError, machineLabel } =
    useProfilePanelState({ manager, profile });
  const { usageMachines, profileStatusMachines, formUsage: hubUsage } = useProfileSettingsViews({
    profile,
    manager,
    usageConnectionId: profileSheetState.open ? choicesHub?.connectionId : undefined,
  });

  // Get active session. Derive connectionStatus from live connection state
  // at render time to avoid stale status from session_list_response merge timing.
  const rawActiveSession = sessions.find((s) => s.id === activeSessionId);
  const activeSession = rawActiveSession
    ? (() => {
        const conn = connections.find((c) => c.connectionId === rawActiveSession.connectionId);
        const connIsLive = conn?.status === 'connected';
        if (connIsLive && rawActiveSession.connectionStatus !== 'connected') {
          return { ...rawActiveSession, connectionStatus: 'connected' as const };
        }
        return rawActiveSession;
      })()
    : undefined;
  const activeConnection = activeSession
    ? connections.find((connection) => connection.connectionId === activeSession.connectionId)
    : undefined;
  const activeImageUploadState =
    activeSession && activeConnection?.imageUploadSessionId === activeSession.id
      ? activeConnection.imageUploadState
      : { phase: 'idle' as const };

  const {
    sessionMessages,
    sessionQuestions,
    sessionReplyContext,
    activeComposerReadiness,
    handleSelectSession,
    handleBack,
    handleAnswer,
    handleAuqAnswer,
    handleCancelQuestion,
    handleEscape,
    handleSend,
    handleRetryMessage,
    handlePutBackMessage,
    handleReply,
    handleClearReply,
  } = useChatActions({
    activeSession,
    getActiveConnectionId,
    activeConnection,
    manager,
    session,
    protocol,
    chat,
  });
  const {
    handlePassphraseSubmit,
    handleConnectDirect,
    handleDisconnect,
    handleDisconnectAll,
    handleBulletExpand,
    handleResumeSession,
    handleOpenNewSession,
    handleStartSessionInDir,
    handleKillSession,
    handleEndSession,
    handleCopyConversation,
    handleClearMessages,
    handleDetach,
    handleExportText,
  } = useSessionLifecycleActions({
    connectedIds,
    getActiveConnectionId,
    sessionMessages,
    push,
    manager,
    modal,
    session,
    profile,
    protocol,
    chat,
  });

  // Connect feedback belongs only to this sheet's submitted attempt (#873).
  const error = modalConnection?.error ?? null;
  const approvalConnection = modalConnection?.approval ? modalConnection : undefined;

  // Chat-view banner (#682): scoped to the connection serving the ACTIVE
  // session, so an unrelated errored/duplicate connection can't pin a
  // "Connection error" banner (and, via the same session.connectionStatus
  // path the InputArea reads, disable the chat input) while the session on
  // screen is healthy and attached.
  const chatError = deriveConnectionBannerError(connections, activeSession?.connectionId ?? null);

  const effectiveStatus = modalConnection?.status ?? 'disconnected';

  // M2: the open worker's badge and Take over / Hand back in the chat header.
  const activeDelegationLabel = activeSession ? delegationBadge(activeSession, sessions) : null;
  const activeDelegation =
    activeSession && activeDelegationLabel !== null
      ? {
          label: activeDelegationLabel,
          control: boardView.control(activeSession),
          notice: boardView.notice(activeSession.id),
          onControl: (action: SubagentControlAction) =>
            handleSubagentControl(activeSession, action),
        }
      : undefined;

  // Sidebar content
  const sidebar = (
    <SessionList
      sessions={sessions}
      activeSessionId={activeSessionId}
      connections={connections}
      onSelectSession={handleSelectSession}
      onResumeSession={hasAnyConnected ? handleResumeSession : undefined}
      resumingSessionId={resumingSession}
      onConnect={openConnectModal}
      onAddConnection={openConnectModal}
      onDisconnect={handleDisconnect}
      onReconnect={reconnectConnection}
      onManageRelay={setDeviceConnectionId}
      onDisconnectAll={handleDisconnectAll}
      onOpenNewSession={handleOpenNewSession}
      onKillSession={handleKillSession}
      onSettings={() => setShowSettings(true)}
      board={boardView}
    />
  );

  // Compute total unread across non-active sessions
  const totalUnread = sessions.reduce(
    (sum, s) => sum + (s.id === activeSessionId ? 0 : s.unreadCount),
    0,
  );

  const activeCodexNotice = selectVisibleCodexNotice(
    codexNotices,
    activeSession,
    activeConnection?.mode === 'relay' ? 'relay' : 'direct',
  );

  const activeSessionKey = activeSession?.id ?? null;
  const activeConversationId = activeSession?.harnessSessionId ?? activeSession?.claudeSessionId ?? null;
  const activeChatMediaSession = activeSessionKey ? chatMedia.get(activeSessionKey) : undefined;
  const handleChatMediaGetItem = useCallback(
    (ref: string) => (activeSessionKey ? getChatMediaItem(activeSessionKey, ref) : undefined),
    [activeSessionKey, getChatMediaItem],
  );
  const handleChatMediaSubscribeItem = useCallback(
    (ref: string, listener: () => void) =>
      activeSessionKey ? subscribeChatMediaItem(activeSessionKey, ref, listener) : () => {},
    [activeSessionKey, subscribeChatMediaItem],
  );
  const handleChatMediaVisible = useCallback(
    (ref: string, visible: boolean) => {
      if (activeSessionKey) setChatMediaVisible(activeSessionKey, ref, visible);
    },
    [activeSessionKey, setChatMediaVisible],
  );
  const handleChatMediaDialogOpen = useCallback(
    (ref: string | null) => {
      if (activeSessionKey) setChatMediaDialogOpen(activeSessionKey, ref);
    },
    [activeSessionKey, setChatMediaDialogOpen],
  );
  const handleChatMediaLoad = useCallback(
    (ref: string) => {
      if (activeSessionKey) loadChatMedia(activeSessionKey, ref);
    },
    [activeSessionKey, loadChatMedia],
  );
  const handleChatMediaRetry = useCallback(
    (ref: string) => {
      if (activeSessionKey) retryChatMedia(activeSessionKey, ref);
    },
    [activeSessionKey, retryChatMedia],
  );
  const handleChatMediaLoadOlder = useCallback(() => {
    if (activeSessionKey) loadOlderChatMedia(activeSessionKey);
  }, [activeSessionKey, loadOlderChatMedia]);
  const activeChatMediaProps = useMemo(
    () => ({
      view: settings.imagesInChat,
      session: activeChatMediaSession,
      conversationId: activeConversationId,
      getItem: handleChatMediaGetItem,
      subscribeItem: handleChatMediaSubscribeItem,
      onVisible: handleChatMediaVisible,
      onDialogOpen: handleChatMediaDialogOpen,
      onLoad: handleChatMediaLoad,
      onRetry: handleChatMediaRetry,
      onLoadOlder: handleChatMediaLoadOlder,
    }),
    [
      settings.imagesInChat,
      activeChatMediaSession,
      activeConversationId,
      handleChatMediaGetItem,
      handleChatMediaSubscribeItem,
      handleChatMediaVisible,
      handleChatMediaDialogOpen,
      handleChatMediaLoad,
      handleChatMediaRetry,
      handleChatMediaLoadOlder,
    ],
  );

  const actionRoute = activeSession && composerRouteOf(activeConnection, activeSession.id);
  const actionScope =
    activeSession &&
    activeConnection?.status === 'connected' &&
    actionRoute?.actionScope &&
    (actionRoute.compact || actionRoute.brief)
      ? {
          sessionId: activeSession.id,
          connectionId: activeSession.connectionId,
          attachment: actionRoute.actionScope,
          compact: !!actionRoute.compact,
          brief: !!actionRoute.brief,
        }
      : undefined;
  const sessionActions = useSessionActions(
    actionScope,
    (id, attachment, message) => manager.sendSessionAction(id as ConnectionId, attachment, message),
    activeSession?.id,
  );
  sessionActionResult.current = (id, result) =>
    sessionActions.receive(id, result, manager.sessionActionScope(id as ConnectionId, result.sessionId));
  sessionActionError.current = (id, error) =>
    sessionActions.receiveError(id, error, (sessionId) => manager.sessionActionScope(id as ConnectionId, sessionId));

  const composerModel = useComposerModel({
    session: activeSession,
    connection: activeConnection,
    connections,
    sendMessage: manager.sendMessage,
    sendSessionAction: manager.sendSessionAction,
    onControlsApplied: (connectionId, sessionId, controls) => {
      session.setSessions((prev) =>
        prev.map((row) =>
          row.connectionId === connectionId && row.id === sessionId
            ? { ...row, controls }
            : row,
        ),
      );
    },
    requests: profile.composerChoicesRef,
    usage: usageMachines,
    send: handleSend,
    openNewSession: handleOpenNewSession,
  });
  sessionControlsUpdateResult.current = (id, result) =>
    composerModel.receiveUpdateResult(id, result, manager.sessionActionScope(id, result.sessionId));
  sessionControlsUpdateError.current = (id, error) =>
    composerModel.receiveUpdateError(id, error, (sessionId) => manager.sessionActionScope(id, sessionId));

  // Main content
  const main = activeSession ? (
    <ChatView
      session={activeSession}
      sessionActions={sessionActions}
      messages={sessionMessages}
      questions={sessionQuestions}
      error={chatError}
      onSend={composerModel.send}
      modelChip={<ComposerModelChip key={JSON.stringify([activeSession.connectionId, activeSession.id])} controls={activeSession.controls} picker={composerModel.picker} />}
      modelNotice={composerModel.notice}
      onDismissModelNotice={composerModel.dismissNotice}
      composerReadiness={activeComposerReadiness}
      codexNotice={activeCodexNotice}
      onDismissCodexNotice={() =>
        setCodexNotices((prev) =>
          dismissCodexSessionNotice(prev, activeSession.connectionId, activeSession.id),
        )
      }
      sendRefusal={sendRefusal?.sessionId === activeSession.id ? sendRefusal.message : null}
      clearComputerDraft={sendRefusal?.sessionId === activeSession.id ? sendRefusal.clear : undefined}
      offerSendAgain={sendRefusal?.sendAgain}
      onDismissSendRefusal={() => setSendRefusal(null)}
      onDraftChange={() =>
        setSendRefusal((prev) => (prev?.sessionId === activeSession.id && !prev.clear ? null : prev))
      }
      onRefreshSession={() => {
        if (activeConnection?.mode === 'relay') {
          requestSessionAttach(activeSession.connectionId, activeSession.id);
        }
        requestSessionList(activeSession.connectionId, true);
      }}
      chatUnavailable={chatUnavailableReason(activeSession, activeConnection)}
      onReconnectChat={
        activeConnection && chatReconnectAvailable(activeSession, activeConnection)
          ? () => reconnectChatConnection(activeConnection.connectionId)
          : undefined
      }
      onAnswer={handleAnswer}
      onAuqAnswer={handleAuqAnswer}
      onCancelQuestion={handleCancelQuestion}
      onCancel={handleEscape}
      onReply={handleReply}
      onRetryMessage={handleRetryMessage}
      onPutBackMessage={handlePutBackMessage}
      replyContext={sessionReplyContext}
      onClearReply={handleClearReply}
      onBack={handleBack}
      totalUnread={totalUnread}
      onCopyConversation={handleCopyConversation}
      onClearMessages={handleClearMessages}
      onExportText={handleExportText}
      onBulletExpand={handleBulletExpand}
      onDetach={handleDetach}
      onEndSession={activeSession?.source === 'daemon' ? handleEndSession : undefined}
      delegation={activeDelegation}
      showTimestamps={settings.showTimestamps}
      sentImages={{ view: settings.imagesInChat, all: sentImages, onLoad: loadSentImages }}
      chatMedia={activeChatMediaProps}
      browserLinks={{
        state:
          activeConnection?.mode === 'relay'
            ? (activeConnection.relayBrowserLinks?.find(
                (entry) => entry.sessionId === activeSession.id,
              )?.state ?? { phase: 'unavailable', candidates: [] })
            : activeConnection?.sessionId === activeSession.id
              ? (activeConnection.browserLinks ?? { phase: 'unavailable', candidates: [] })
              : { phase: 'unavailable', candidates: [] },
        onReceive: () => receiveBrowserLinks(activeSession.connectionId, activeSession.id),
        onStop: () => stopBrowserLinks(activeSession.connectionId, activeSession.id),
        onOpen: (id) => openBrowserLink(activeSession.connectionId, id, activeSession.id),
      }}
      fileDownload={{
        available:
          activeConnection?.mode === 'relay'
            ? !!activeConnection.relayFileDownloadSessions?.includes(activeSession.id)
            : activeConnection?.sessionId === activeSession.id &&
              !!activeConnection.fileDownloadAvailable,
        unavailableMessage:
          activeConnection?.mode === 'relay' &&
          activeConnection.relayFileDownloadBusySessionId &&
          activeConnection.relayFileDownloadBusySessionId !== activeSession.id
            ? 'A download is active in another session. Finish or discard it there.'
            : undefined,
        canCancel:
          activeConnection?.fileDownloadSessionId === activeSession.id &&
          !!activeConnection.fileDownloadCanCancel,
        state:
          activeConnection?.fileDownloadSessionId === activeSession.id
            ? (activeConnection.fileDownloadState ?? { phase: 'idle' })
            : { phase: 'idle' },
        saveMessage:
          activeConnection?.fileDownloadSessionId === activeSession.id
            ? activeConnection.fileDownloadSaveMessage
            : null,
        onDownload: (path) => downloadFile(activeSession.connectionId, activeSession.id, path),
        onCancel: () => cancelFileDownload(activeSession.connectionId, activeSession.id),
        onDismiss: () => dismissFileDownload(activeSession.connectionId, activeSession.id),
        onSave: () => saveDownloadedFile(activeSession.connectionId, activeSession.id),
        onReleaseSave: () => releaseFileDownloadSave(activeSession.connectionId),
      }}
      composerImages={
        // On the older path only for images that are on the draft already.
        activeComposerReadiness?.path || composerImages.has(activeSession.id)
          ? {
              available:
                activeComposerReadiness?.path !== undefined &&
                composerRouteOf(activeConnection, activeSession.id)?.composer?.attachments === true,
              canAdd: canAddComposerImage(activeSession.connectionId, activeSession.id),
              images: composerImages.get(activeSession.id) ?? [],
              onAdd: (file) => {
                void addComposerImage(activeSession.connectionId, activeSession.id, file);
              },
              onRemove: (id) => removeComposerImage(activeSession.id, id),
            }
          : undefined
      }
      imageUpload={activeComposerReadiness?.path ? undefined : {
        enabled:
          activeConnection?.mode === 'direct' &&
          activeConnection.sessionId === activeSession.id &&
          activeConnection.imageUploadEnabled,
        state: activeImageUploadState,
        onSelect: (file) => {
          void uploadImage(activeSession.connectionId, activeSession.id, file).catch(() => {});
        },
        onCancel: () => {
          void cancelImageUpload(activeSession.connectionId, activeSession.id).catch(() => {});
        },
        onDismiss: () => dismissImageUpload(activeSession.connectionId, activeSession.id),
        onAddToDraft: () => addImageToDraft(activeSession.connectionId, activeSession.id),
        onAbandonDraft: () =>
          dismissImageUpload(activeSession.connectionId, activeSession.id, true),
      }}
    />
  ) : (
    <div className="flex h-full items-center justify-center text-[var(--color-text-muted)]">
      <p>Select a session or connect to a daemon</p>
    </div>
  );

  return (
    <>
      {usesNativeIdentity() && <NativeIdentityPanel gate onReady={handleNativeIdentityReady} />}
      <AppLayout sidebar={sidebar} main={main} showSidebar={!activeSessionId} />
      {relayForgetError && (
        <div
          role="alert"
          className="fixed inset-x-3 top-12 z-50 rounded-xl bg-[var(--color-surface)] p-4 shadow-lg"
        >
          <p>{relayForgetError}</p>
          <button type="button" onClick={() => setRelayForgetError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <SettingsPanel
        open={showSettings}
        settings={settings}
        usageMachines={usageMachines}
        onUsageRefresh={(connectionId, profileId) =>
          usageRef.current?.refresh(connectionId, profileId)
        }
        profileMachines={profileStatusMachines}
        onProfileCheck={(connectionId, profileId) =>
          profileStatusRef.current?.check(connectionId, profileId)
        }
        onProfileRefreshStatus={(connectionId) =>
          profileStatusRef.current?.refreshStatus(connectionId)
        }
        onProfileRequestSettings={(connectionId, profileId) =>
          profileStatusRef.current?.requestSettings(connectionId, profileId)
        }
        onProfileRequestGuide={(connectionId, input) =>
          profileStatusRef.current?.requestGuide(connectionId, input)
        }
        onProfileClearGuide={(connectionId) => profileStatusRef.current?.clearGuide(connectionId)}
        onClose={() => setShowSettings(false)}
        onChange={handleSettingsChange}
        onEnableSecurePush={
          nativeIdentity && hasRelayMachine
            ? () => enableNativeSecurePush(nativeIdentity)
            : undefined
        }
      />

      {deviceConnectionId &&
        (() => {
          const connection = connections.find((item) => item.connectionId === deviceConnectionId);
          return connection?.relayPin ? (
            <RelayDevicesPanel
              key={deviceConnectionId}
              connection={connection}
              ownFingerprint={getOwnFingerprint() ?? undefined}
              list={() => listRelayDevices(deviceConnectionId)}
              revoke={(fingerprint) => revokeRelayDevice(deviceConnectionId, fingerprint)}
              onClose={() => setDeviceConnectionId(null)}
              forget={async () => {
                const machine = connection.relayPin?.machinePublicKey ?? '';
                setRelayForgetError(null);
                // Best effort: the machine stops sealing pushes to this device. The frame
                // is queued before the close; its outcome is not awaited (#1200).
                if (usesNativeIdentity() && connection.status === 'connected')
                  void unregisterRelayPush(deviceConnectionId).catch(() => {});
                // Forget intent ends the actual reconnect/READY lifetime synchronously.
                // Durable removal follows; a storage refusal remains visible afterward.
                disconnectConnection(deviceConnectionId);
                setDeviceConnectionId(null);
                try {
                  if (usesNativeIdentity()) {
                    const identity = currentNativeIdentity();
                    if (!identity)
                      throw new Error('Unlock your identity before forgetting this machine.');
                    await forgetNativeRelayPin(identity, machine);
                  } else forgetRelayPin(machine);
                } catch {
                  setRelayForgetError(
                    'Machine disconnected, but its saved trust could not be removed. Unlock your identity and try forgetting it again.',
                  );
                }
              }}
            />
          ) : null;
        })()}

      <ConnectModal
        isOpen={showConnectModal || needsPassphrase}
        onClose={() => {
          if (modalConnection?.mode === 'relay' && modalConnection.status !== 'connected')
            disconnectConnection(modalConnection.connectionId);
          setShowConnectModal(false);
        }}
        onConnectDirect={handleConnectDirect}
        onConnectRelay={async (token, signal) => {
          const id = await connectRelay(token, signal);
          if (!signal.aborted) setModalConnectionId(id);
          else disconnectConnection(id);
        }}
        onUnlockNative={async () => {
          const state = await inspectNativeIdentity();
          const unlocked =
            state.kind === 'locked' ? await unlockNativeIdentity(state.native) : state;
          if (unlocked.kind !== 'ready') throw new Error('Native identity requires setup.');
          handleNativeIdentityReady(unlocked.identity);
        }}
        relayConnection={modalConnection?.mode === 'relay' ? modalConnection : undefined}
        connectionStatus={effectiveStatus}
        approvalConnection={approvalConnection}
        onRetryApproval={
          approvalConnection
            ? () => reconnectConnection(approvalConnection.connectionId)
            : undefined
        }
        error={error}
        needsPassphrase={
          showConnectModal ? Boolean(modalConnection?.needsPassphrase) : needsPassphrase
        }
        hasIdentity={usesNativeIdentity() ? unlockedIdentity != null : hasIdentity()}
        hasUnlockedIdentity={unlockedIdentity != null}
        serverFingerprint={
          showConnectModal ? modalConnection?.serverFingerprint : passphraseServerFingerprint
        }
        onPassphraseSubmit={handlePassphraseSubmit}
      />

      <NewSessionModal
        open={profileSheetState.open}
        loading={historyLoading}
        onClose={() => dispatchProfileSheet({ type: 'close' })}
        directories={recentDirectories}
        harnesses={newSessionHarnesses}
        profilesEnabled={newSessionProfilesEnabled}
        profileState={profileSheetState}
        profileStatusMachine={newSessionProfileStatus}
        modelChoicesEnabled={choicesHub !== undefined}
        machineLabel={machineLabel}
        connectionError={connectionError}
        profileUsage={hubUsage?.subscribed
          ? hubUsage.profiles.find((row) => row.id === profileSheetState.selectedProfile)
          : undefined}
        onProfileAction={dispatchProfileSheet}
        onStartSession={handleStartSessionInDir}
      />
    </>
  );
}

export default App;
