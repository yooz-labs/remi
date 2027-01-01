/**
 * Multi-daemon connection manager hook.
 *
 * Manages N simultaneous WebSocket connections to different daemons.
 * Each connection has its own auth state, session, and message routing.
 * WebSocketClient instances are created per connection and stored in a Map.
 * Connections are keyed by host:port; connecting to the same endpoint replaces any existing connection.
 */

import type { NewSessionOptions } from '@/lib/profile-requests';
import {
  checkKnownHost,
  ensureIdentity,
  getIdentityRevision,
  hasIdentity,
  loadIdentity,
  trustHost,
  unlockStoredIdentity,
} from '@/lib/identity-client';
import { ConnectionApproval } from '@/lib/connection-approval';
import { errorToString, hubSupport, isSessionChatMode, type SessionChatMode, type relayV2 } from '@remi/shared';
import type {
  RelayDevicesResponseMessage,
  RelayDeviceRevokeResponseMessage,
  SecurePushRegisterResponseMessage,
  SecurePushRegistration,
  SecurePushUnregisterResponseMessage,
} from '@remi/shared';
import { WebSocketClient, type WebSocketClientConfig } from '@/lib/websocket-client';
import { ImageUploadController, type ImageUploadContext } from '@/lib/image-upload';
import { BrowserLinkController, hasBrowserLinks } from '@/lib/browser-links';
import { RelayBrowserLinks } from '@/lib/relay-browser-links';
import { RelayFileDownloads } from '@/lib/relay-file-download';
import { FileDownloadController, fileDownloadBinding } from '@/lib/file-download';
import { FileDownloadSave } from '@/lib/file-download-save';
import type { FileDownloadBinding } from '../../../shared/src/file-download.ts';
import {
  type ChatSubmitHandoff,
  StructuredChatController,
  chatSubmissionLabel,
} from '@/lib/structured-chat';
import { type ComposerSession, projectComposerReadiness } from '@/lib/composer-readiness';
import { ComposerRoutes } from '@/lib/composer-routes';
import {
  canSendTypedInputWithConnection,
  harnessBindingOf,
  legacyImageContext,
  submitStructuredChatWithConnection,
  usesStructuredChat,
} from '@/lib/legacy-composer';
import {
  type ClearComputerDraft,
  type ComposerHandoff,
  type ComposerImage,
  ComposerImages,
  type ComposerOutcome,
  type TakenImages,
  UnifiedComposerController,
} from '@/lib/unified-composer';
import { type SentImage, SentImages } from '@/lib/sent-images';
import { ChatMediaClient } from '@/lib/chat-media-client';
import { ChatMediaStore, type ChatMediaView, type SessionChatMedia } from '@/lib/chat-media-store';
import { STRUCTURED_CHAT_CAPABILITY } from '@remi/shared';
import type { ConnectionId, ConnectionState, ConnectionStatus } from '@/types';
import { type ClientSigningIdentity, signClient } from '@/lib/client-signer';
import { currentNativeIdentity, usesNativeIdentity } from '@/lib/native-identity';
import { isNative } from '@/lib/platform';
import { RelayMachineChannel, type RelayMachinePin } from '@/lib/relay-machine-channel';
import { RelayTransport, type ConnectionTransport } from '@/lib/relay-transport';
import { rememberRelayPin } from '@/lib/relay-pins';
import { beginNativePairingTrust, cancelNativePairingTrust, commitNativePairingTrust, type NativePairingAttempt } from '@/lib/native-push-trust';
import { RelayRequests, type RelayAnswerStatus } from '@/lib/relay-requests';
import {
  allocateStaggerSlot,
  collectPendingChallengeConnections,
  type ForceReconnectCandidate,
  getOrCreateDeviceId,
  isConnectionReplaceable,
  planForceReconnect,
} from './connection-manager-helpers';
import { childDaemonUrl, parseConnectionId } from '@/lib/connection-id';
import { resolveDaemonPort } from '@/lib/port-discovery';
import { sendNewSessionRequest, sendSessionProfilesRequest } from '@/lib/profile-requests';
import { WEB_CLIENT_CAPABILITIES, nextBoardAttachment } from '@/lib/subagent-board';
export { parseConnectionId } from '@/lib/connection-id';
import { createAuthResponse, fingerprint, fromBase64, importPublicKey, isEncrypted, isSmallOrderPublicKey, toBase64, verify } from '@remi/shared';
import type { AnswerSelection, ErrorMessage, HelloAckMessage, ProtocolMessage } from '@remi/shared/protocol.ts';
import {
  createAnswer,
  createAuqAnswer,
  createBulletExpandRequest,
  createCancelQuestion,
  createHello,
  createResumeSessionRequest,
  createSessionHistoryRequest,
  createSessionListRequest,
  createTranscriptLoadRequest,
  createUserInput,
} from '@remi/shared/protocol.ts';
import type { UUID } from '@remi/shared/types.ts';
import type { HarnessId } from '@remi/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

function makeConnectionId(raw: string): ConnectionId {
  return raw as ConnectionId;
}

/**
 * Stagger tuning shared by both reconnect-stampede fixes: fixed spacing per
 * connection slot, so N daemons don't all visibly drop and reconnect in the
 * same instant -- whether triggered by an explicit app-force-reconnect sweep
 * (#664, `staggerStepMs` below) or by each connection's own heartbeat
 * independently detecting staleness (#685, `reconnectStaggerMs` below).
 */
const CONNECTION_STAGGER_STEP_MS = 300;
const FORCE_RECONNECT_STAGGER_JITTER_MS = 2000;

export type RelayChatContext = {
  harness: string;
  threadId: string | null;
  chatMode?: SessionChatMode;
  capabilities: readonly string[];
  protocolVersion: unknown;
  attachState: 'attached' | 'queued' | undefined;
  readonly helloId: string;
  readonly attachment: object;
};

export interface RelayHelloAckTarget {
  capabilities?: readonly string[];
  protocolVersion?: unknown;
  sessionAttachments?: Map<string, 'attached' | 'queued'>;
  relayChatSessions?: Map<string, RelayChatContext>;
  structuredChatController?: { invalidateSession: (sessionId: string) => void };
}

export function applyMachineHelloAckCapabilities(
  mc: { capabilities?: readonly string[]; protocolVersion?: unknown },
  message: Pick<HelloAckMessage, 'capabilities' | 'protocolVersion'>,
): boolean {
  const rawCapabilities: unknown = message.capabilities;
  const nextCapabilities = Array.isArray(rawCapabilities)
    ? rawCapabilities.filter((capability): capability is string => typeof capability === 'string')
    : [];
  const nextProtocolVersion: unknown = message.protocolVersion;
  const changed =
    (mc.capabilities?.length ?? 0) !== nextCapabilities.length ||
    (mc.capabilities ?? []).some((capability, index) => capability !== nextCapabilities[index]) ||
    !Object.is(mc.protocolVersion, nextProtocolVersion);
  mc.capabilities = nextCapabilities;
  mc.protocolVersion = nextProtocolVersion;
  return changed;
}

export function clearConnectionCapabilities(mc: {
  capabilities?: readonly string[];
  protocolVersion?: unknown;
}): void {
  mc.capabilities = undefined;
  mc.protocolVersion = undefined;
}

export function clearRelaySessionState(
  mc: Pick<
    RelayHelloAckTarget,
    'capabilities' | 'protocolVersion' | 'relayChatSessions' | 'sessionAttachments'
  >,
): void {
  clearConnectionCapabilities(mc);
  mc.relayChatSessions?.clear();
  mc.sessionAttachments?.clear();
}

export function relayResumeAfterError(
  sessionId: string | undefined,
  error: ErrorMessage,
): string | undefined {
  return error.code === 'SESSION_NOT_FOUND' && error.details?.sessionId === sessionId
    ? undefined
    : sessionId;
}

export function applyRelayHelloAck(mc: RelayHelloAckTarget, message: HelloAckMessage): void {
  if (message.sessionId && message.attachState) {
    mc.sessionAttachments?.set(message.sessionId, message.attachState);
  }
  if (!message.sessionId) {
    applyMachineHelloAckCapabilities(mc, message);
    return;
  }
  const previous = mc.relayChatSessions?.get(message.sessionId);
  const binding = harnessBindingOf(message);
  const next: RelayChatContext = {
    helloId: message.id,
    // Selecting an already attached child returns its cached verified hello.
    // Only a new source hello establishes a new file attachment lifetime.
    attachment: previous?.helloId === message.id ? previous.attachment : {},
    harness: binding.harness,
    threadId: binding.harnessSessionId,
    ...(isSessionChatMode(message.chatMode) ? { chatMode: message.chatMode } : {}),
    capabilities: Array.isArray(message.capabilities)
      ? message.capabilities.filter((c): c is string => typeof c === 'string')
      : [],
    protocolVersion: message.protocolVersion as unknown,
    attachState: message.attachState,
  };
  if (
    previous &&
    (previous.threadId !== next.threadId ||
      previous.harness !== next.harness ||
      previous.chatMode !== next.chatMode ||
      previous.attachState !== next.attachState ||
      previous.protocolVersion !== next.protocolVersion ||
      JSON.stringify(previous.capabilities) !== JSON.stringify(next.capabilities))
  ) {
    mc.structuredChatController?.invalidateSession(message.sessionId);
  }
  const contexts = mc.relayChatSessions;
  if (contexts && (contexts.has(message.sessionId) || contexts.size < 64)) {
    contexts.set(message.sessionId, next);
  }
}

/** Internal per-connection state */
interface ManagedConnection {
  relayChatSessions?: Map<string, RelayChatContext>;
  /** Explicit session selection to reattach after a fresh verified machine channel. */
  relayResumeSessionId?: string;
  client: ConnectionTransport;
  connectionId: ConnectionId;
  url: string;
  mode: 'direct' | 'relay';
  status: ConnectionStatus;
  error: Error | null;
  sessionId: UUID | null;
  harness?: HarnessId;
  harnessSessionId?: string | null;
  chatMode?: SessionChatMode;
  capabilities?: readonly string[];
  protocolVersion?: unknown;
  imageUploadAuthenticated: boolean;
  /** Direct only: the key that signed the challenge of the open socket. Null: none did. */
  signedWith: string | null;
  /**
   * Direct only: a socket of this connection signed with this device's key once, so any later one is
   * a reconnect. Removing the key ends that too, also while none is open.
   */
  provedKey: boolean;
  imageUploadController?: ImageUploadController;
  structuredChatController?: StructuredChatController;
  /** The acks of this socket: which session goes which way (ADR 0053). */
  readonly composerRoutes: ComposerRoutes;
  composer?: UnifiedComposerController;
  chatMedia?: ChatMediaClient;
  /** Priority release handles keyed by requestId/questionId while answers are in flight. */
  priorityReleases?: Map<string, () => void>;
  browserLinkController?: BrowserLinkController;
  relayBrowserLinks?: RelayBrowserLinks;
  relayFileDownloads?: RelayFileDownloads;
  fileDownloadController?: FileDownloadController;
  fileDownloadSave?: FileDownloadSave;
  fileDownloadBinding?: FileDownloadBinding;
  fileDownloadSessionId?: UUID | null;
  fileDownloadSaveMessage?: string | null;
  browserAttachment?: object;
  /**
   * M2: the current direct attachment, for Board takeover controls. A new object when a hello_ack
   * attaches a session this socket was not already attached to; kept across a readiness refresh
   * of the same attachment; cleared on detach, session end, a stop, and a socket drop.
   */
  boardAttachment?: object;
  browserStopRequests?: Map<string, { readonly sessionId: string; readonly attachment: object }>;
  browserStopSaturatedSession?: string;
  browserIdentity?: { readonly revision: number; readonly key: string };
  imageUploadState: ConnectionState['imageUploadState'];
  imageUploadSessionId?: UUID | null;
  imageStopRequest?: { readonly id: string; readonly sessionId: string };
  /**
   * Whether this connection holds the session's exclusive write lock
   * ('attached') or is read-only, queued behind another connection
   * ('queued') (#662). `undefined` before the first hello_ack, or when the
   * daemon didn't send the field (older daemon, or a hello_ack sent outside
   * the attach flow). Surfaced so a follow-up (#663) can render a
   * read-only/waiting state instead of the user believing their input sent.
   */
  attachState?: 'attached' | 'queued';
  relayPin?: RelayMachinePin;
  relayCancel?: () => void;
  relayConfirmation?: string;
  relayRequests?: RelayRequests;
  sessionAttachments?: Map<string, 'attached' | 'queued'>;
  helloSent: boolean;
  pendingChallenge: {
    challenge: string;
    serverPublicKey: string;
    serverFingerprint: string;
    /** Pinned alongside the fingerprint so answers can be sealed later (#875). */
    answerEncryptionKey?: string;
  } | null;
  approval: ConnectionApproval;
  authAttempt: Awaited<ReturnType<ConnectionApproval['begin']>>;
  needsPassphrase: boolean;
  serverFingerprint: string | null;
  directory?: string;
  /** True while escalateReconnect is probing; prevents concurrent escalations
   *  racing reconnectWithUrl against themselves (#435). */
  escalating?: boolean;
  /** Heartbeat-reconnect stagger slot allocated to this connection's
   *  `WebSocketClient` (#685, `allocateStaggerSlot`). Released back to
   *  `usedStaggerSlotsRef` when this connection is torn down, so a later
   *  connection can reuse it instead of growing the offset forever. */
  staggerSlot: number;
}

/** Invalidate owned bytes and a pending browser handoff at every observed lifetime boundary. */
function invalidateFileDownload(mc: ManagedConnection) {
  mc.fileDownloadSave?.clear();
  mc.fileDownloadSaveMessage = null;
  if (mc.relayFileDownloads) mc.relayFileDownloads.disconnect();
  else mc.fileDownloadController?.disconnect();
}

function disposeFileDownload(mc: ManagedConnection | undefined) {
  mc?.fileDownloadSave?.dispose();
  if (mc?.relayFileDownloads) mc.relayFileDownloads.dispose();
  else mc?.fileDownloadController?.dispose();
}

/** Stop a captured identity context and publish that close synchronously. */
function invalidateIdentityConnection(mc: ManagedConnection, message = 'Identity changed. Reconnect with the current identity.') {
  mc.relayBrowserLinks?.disconnect();
  mc.imageUploadAuthenticated = false;
  invalidateFileDownload(mc);
  mc.browserStopRequests?.clear();
  mc.browserStopSaturatedSession = undefined;
  mc.relayCancel?.(); mc.relayRequests?.closed(); mc.client.disconnect();
  mc.status = 'disconnected'; mc.helloSent = false; mc.pendingChallenge = null; mc.authAttempt = null;
  mc.composer?.disconnect(); mc.composerRoutes.clear();
  mc.chatMedia?.disconnect();
  clearRelaySessionState(mc); mc.error = new Error(message);
}

/**
 * This device's key was replaced or removed. A connection that proved the old one ends here, so
 * that no caller of any kind can send through it. With `reconnect`, a direct one opens a new socket
 * once, and the ordinary handshake proves the new key there. Without it, a reconnect that waits or
 * is under way ends as well: its handshake would make a new key in place of the removed one. A relay
 * channel only closes: whoever owns its saved pin opens the next one.
 */
function retireIdentity(mc: ManagedConnection, reconnect: boolean): void {
  if (mc.mode === 'relay') invalidateIdentityConnection(mc);
  else if (reconnect) {
    if (mc.signedWith !== null) mc.client.forceReconnect();
  } else if (mc.provedKey) {
    mc.provedKey = false;
    invalidateIdentityConnection(mc);
  }
}

/** The identity of the socket or relay channel that is open and authenticated now. */
function liveGeneration(mc: ManagedConnection): object | null {
  if (mc.mode === 'relay') return mc.client.structuredChatGeneration ?? null;
  return mc.client instanceof WebSocketClient ? mc.client.imageUploadGeneration : null;
}

/** Where an image for the older insertion flow could be uploaded now (ADR 0042). */
function legacyImageUpload(mc: ManagedConnection): ImageUploadContext | null {
  const generation = liveGeneration(mc);
  if (mc.mode !== 'direct' || mc.status !== 'connected' || !mc.imageUploadAuthenticated ||
    mc.attachState !== 'attached' || !mc.sessionId || !mc.harness || !mc.harnessSessionId || !generation ||
    mc.composerRoutes.path(mc.sessionId) !== 'legacy') return null;
  const context: ImageUploadContext = {
    transport: 'direct',
    connection: mc,
    generation,
    sessionId: mc.sessionId,
    binding: { harness: mc.harness, harnessSessionId: mc.harnessSessionId },
    capabilities: mc.capabilities ?? [],
    protocolVersion: mc.protocolVersion,
  };
  return legacyImageContext(context) ? context : null;
}

/** Where an image for the composer could be uploaded now. The route is not a condition. */
function composerImageUpload(mc: ManagedConnection | undefined, sessionId: string): ImageUploadContext | null {
  const route = mc?.composerRoutes.get(sessionId);
  const generation = mc && liveGeneration(mc);
  if (!mc || !generation || mc.status !== 'connected' || route?.path !== 'unified' ||
    route.attachState !== 'attached' || !route.composer?.attachments || !route.binding.harnessSessionId ||
    mc.composer?.needsReconnect) return null;
  return {
    transport: mc.mode,
    connection: mc,
    generation,
    sessionId,
    binding: { harness: route.binding.harness, harnessSessionId: route.binding.harnessSessionId },
    capabilities: mc.capabilities ?? [],
    protocolVersion: undefined,
  };
}

/** The composer's messages on one connection. `send` is the route's own strict frame sender. */
function createComposer(
  mc: ManagedConnection,
  alive: () => boolean,
  send: ConstructorParameters<typeof UnifiedComposerController>[0]['send'],
  sendClear: NonNullable<ConstructorParameters<typeof UnifiedComposerController>[0]['sendClear']>,
): UnifiedComposerController {
  return new UnifiedComposerController({
    send: (request) => alive() && send(request),
    sendClear: (request) => alive() && sendClear(request),
    target: (sessionId) => {
      const route = mc.composerRoutes.get(sessionId);
      const generation = liveGeneration(mc);
      const attachment = route?.clear ? mc.composerRoutes.attachment(sessionId) : undefined;
      return alive() && generation && mc.status === 'connected' && route?.path === 'unified' &&
        route.attachState === 'attached' && route.composer?.input
        ? { generation, binding: route.binding, ...(attachment && { clearAttachment: attachment }),
          ...(route.modelSelection && { modelEpoch: route.modelSelection.epoch }) } : null;
    },
  });
}

/** Create the ADR 0054 chat media protocol client for one connection. */
function createChatMedia(
  mc: ManagedConnection,
  alive: () => boolean,
  mediaStore: ChatMediaStore,
): ChatMediaClient {
  const client = new ChatMediaClient(
    {
      mode: mc.mode,
      send: (request) => (alive() ? mc.client.sendChatMedia(request) : false),
    },
    {
      onItems: (sessionId, update) => {
        if (alive()) mediaStore.applyItems(mc.connectionId, sessionId, update);
      },
      onLoadRefused: (sessionId, requestId, code) => {
        if (alive()) mediaStore.applyLoadRefused(mc.connectionId, sessionId, requestId, code);
      },
      onListState: (sessionId, state) => {
        if (alive()) mediaStore.applyListState(mc.connectionId, sessionId, state);
      },
      onFetchStatus: (sessionId, ref, status) => {
        if (alive()) mediaStore.applyFetchStatus(mc.connectionId, sessionId, ref, status);
      },
      onFetched: (sessionId, fetched) => {
        if (alive()) void mediaStore.applyFetched(mc.connectionId, sessionId, fetched);
      },
      onSessionReset: (sessionId) => {
        if (alive()) mediaStore.handleSessionReset(mc.connectionId, sessionId);
      },
      onDisconnected: () => {
        if (alive()) mediaStore.disconnectConnection(mc.connectionId);
      },
      onSessionReady: (sessionId) => {
        if (alive()) mediaStore.sessionReady(mc.connectionId, sessionId);
      },
    },
  );
  mediaStore.attachClient(mc.connectionId, client);
  return client;
}

/** Release a tracked priority handle (e.g. when an answer or question resolves). */
function releasePriority(mc: ManagedConnection, ...keys: readonly (string | undefined)[]): void {
  const map = mc.priorityReleases;
  if (!map) return;
  for (const key of keys) {
    if (!key) continue;
    const release = map.get(key);
    if (release) {
      map.delete(key);
      release();
    }
  }
}

/** Hook options */
export interface UseConnectionManagerOptions {
  /** Message handler: receives connectionId and the protocol message */
  onMessage?: (connectionId: ConnectionId, message: ProtocolMessage) => void;
  onAnswerOutcome?: (connectionId: ConnectionId, status: RelayAnswerStatus) => void;
  /** Pre-unlocked identity (shared across all connections) */
  unlockedIdentity?: ClientSigningIdentity | null;
  /** Client ID for identification */
  clientId?: string;
  /** Client version */
  clientVersion?: string;
  /** Whether to automatically reconnect on connection drop (default: true) */
  autoReconnect?: boolean;
  /** Whether the chat shows previews of sent images without a tap (default: true) */
  imagePreviews?: boolean;
}

/** Hook return value */
export interface UseConnectionManagerReturn {
  /** All active connections (reactive) */
  connections: readonly ConnectionState[];
  /** Add a new direct connection. Returns connectionId. */
  connectDirect: (url: string, directory?: string) => ConnectionId;
  connectRelay: (tokenOrPin: string | RelayMachinePin, signal?: AbortSignal) => Promise<ConnectionId>;
  requestSessionAttach: (connectionId: ConnectionId, sessionId: string) => boolean;
  listRelayDevices: (connectionId: ConnectionId) => Promise<RelayDevicesResponseMessage>;
  revokeRelayDevice: (connectionId: ConnectionId, fingerprint: string) => Promise<RelayDeviceRevokeResponseMessage>;
  registerRelayPush: (connectionId: ConnectionId, registration: SecurePushRegistration) => Promise<SecurePushRegisterResponseMessage>;
  unregisterRelayPush: (connectionId: ConnectionId) => Promise<SecurePushUnregisterResponseMessage>;
  /** Disconnect a specific connection */
  disconnect: (connectionId: ConnectionId) => void;
  /** Retry a connection by re-running port discovery against its host (#435). */
  reconnect: (connectionId: ConnectionId) => void;
  reconnectChat: (connectionId: ConnectionId) => void;
  /** Disconnect all connections */
  disconnectAll: () => void;
  /**
   * Send user input routed to the correct connection. `id`, when passed,
   * is used as the wire message id instead of generating a fresh one --
   * callers retrying a timed-out send (#663) pass the ORIGINAL id back in
   * so the daemon's dedup makes the retry idempotent.
   */
  sendInput: (
    connectionId: ConnectionId,
    sessionId: UUID,
    content: string,
    claudeSessionId?: UUID,
    id?: UUID,
    session?: ComposerSession,
  ) => boolean;
  downloadFile: (connectionId: ConnectionId, sessionId: UUID, relativePath: string) => void;
  cancelFileDownload: (connectionId: ConnectionId, sessionId: UUID) => void;
  dismissFileDownload: (connectionId: ConnectionId, sessionId: UUID) => void;
  saveDownloadedFile: (connectionId: ConnectionId, sessionId: UUID) => void;
  releaseFileDownloadSave: (connectionId: ConnectionId) => void;
  receiveBrowserLinks: (connectionId: ConnectionId, sessionId?: UUID) => void;
  stopBrowserLinks: (connectionId: ConnectionId, sessionId?: UUID) => void;
  openBrowserLink: (connectionId: ConnectionId, id: string, sessionId?: UUID) => void;
  /** The images on every draft, by session (ADR 0053). */
  composerImages: ReadonlyMap<string, readonly ComposerImage[]>;
  canAddComposerImage: (connectionId: ConnectionId, sessionId: UUID) => boolean;
  addComposerImage: (connectionId: ConnectionId, sessionId: UUID, file: File) => Promise<void>;
  removeComposerImage: (sessionId: UUID, imageId: string) => void;
  /** The session is reached over this connection now: images from another one expire. */
  routeComposerImages: (connectionId: ConnectionId, sessionId: UUID) => void;
  /** Previews of the images that this page sent, by the request ID of their message. */
  sentImages: ReadonlyMap<string, readonly SentImage[]>;
  /** Make the previews of one message, when that waited for a person. */
  loadSentImages: (requestId: string) => void;
  /** A message, or a session with all of them, is gone from this page. */
  forgetSentImages: (
    gone: { readonly requestId: string } | { readonly sessionId: string },
  ) => void;
  /** Chat history images (ADR 0054) by session id (updates on structure changes only). */
  chatMedia: ReadonlyMap<string, SessionChatMedia>;
  /** Read the latest phase/URL for one history image without subscribing to whole-list updates. */
  getChatMediaItem: (sessionId: string, ref: string) => ChatMediaView | undefined;
  /** Subscribe to phase/URL changes for one history image without re-rendering MessageList. */
  subscribeChatMediaItem: (sessionId: string, ref: string, listener: () => void) => () => void;
  /** Report whether a history image tile is on or near screen. */
  setChatMediaVisible: (sessionId: string, ref: string, visible: boolean) => void;
  /** Report which history image is currently open in the full-screen dialog (null when closed). */
  setChatMediaDialogOpen: (sessionId: string, ref: string | null) => void;
  /** Explicitly load one idle history image (One line tap, opening, or dialog navigation). */
  loadChatMedia: (sessionId: string, ref: string) => void;
  /** Explicitly retry one failed history image ("Try again"). */
  retryChatMedia: (sessionId: string, ref: string) => void;
  /** Request one page of older history images for a session. */
  loadOlderChatMedia: (sessionId: string) => boolean;
  /** Re-enter a previously left session so live updates and fetches resume. */
  enterChatMediaSession: (sessionId: string) => void;
  /** Cancel active transfers and drop previews when leaving a session. */
  leaveChatMediaSession: (sessionId: string) => void;
  /** Hide currently known history images when Clear Messages removes their rows. */
  clearChatMediaMessages: (sessionId: string) => void;
  /** Forget all history images for a session that ended or was removed. */
  forgetChatMediaSession: (sessionId: string) => void;
  /**
   * Send the text and every image of the draft in one request, on the unified path only. `report`
   * gets each outcome, and the images that went out with it.
   */
  submitComposer: (
    connectionId: ConnectionId,
    session: ComposerSession,
    content: string,
    id: UUID,
    report: (outcome: ComposerOutcome, images: TakenImages) => void,
    model?: Parameters<UnifiedComposerController['begin']>[5],
  ) => ComposerHandoff;
  clearComputerDraft: (connectionId: ConnectionId, sessionId: string) => ClearComputerDraft | undefined;
  /** Validate resolved chatMode and readiness on the live connection before starting a structured send. */
  submitStructuredChat: (
    connectionId: ConnectionId,
    session: ComposerSession,
    content: string,
    id: UUID,
  ) => ChatSubmitHandoff;
  /** Send a bare Esc keystroke to the session (interrupt / escape any prompt). */
  sendEscape: (connectionId: ConnectionId, sessionId: UUID, claudeSessionId?: UUID) => boolean;
  /** Send answer to a question via the correct connection */
  sendAnswer: (
    connectionId: ConnectionId,
    sessionId: UUID,
    questionId: UUID,
    answer: string,
    claudeSessionId?: UUID,
  ) => boolean;
  /** #627: send a structured AskUserQuestion answer (per-sub-question selections). */
  sendAuqAnswer: (
    connectionId: ConnectionId,
    sessionId: UUID,
    questionId: UUID,
    selections: readonly AnswerSelection[],
    claudeSessionId?: UUID,
  ) => boolean;
  /** #627: cancel the active prompt (through its held hook, #1127, or Esc). */
  sendCancelQuestion: (
    connectionId: ConnectionId,
    sessionId: UUID,
    questionId: UUID,
    claudeSessionId?: UUID,
  ) => boolean;
  /** Send a raw protocol message to a specific connection */
  sendMessage: (connectionId: ConnectionId, message: ProtocolMessage) => boolean;
  sessionActionScope: (connectionId: ConnectionId, sessionId: string) => object | undefined;
  sendSessionAction: (connectionId: ConnectionId, attachment: object, message: ProtocolMessage) => boolean;
  /** Request bullet expand via a specific connection */
  requestBulletExpand: (connectionId: ConnectionId, sessionId: UUID, bulletId: number) => boolean;
  /** Request session list from a specific connection */
  requestSessionList: (connectionId: ConnectionId, includeExternal?: boolean) => boolean;
  /** Request transcript load via a specific connection */
  requestTranscriptLoad: (connectionId: ConnectionId, sessionId: string) => boolean;
  /** Request new session via a specific connection */
  requestNewSession: (
    connectionId: ConnectionId,
    directory?: string,
    options?: NewSessionOptions,
  ) => UUID | null;
  requestSessionProfiles: (connectionId: ConnectionId, directory?: string) => UUID | null;
  /** Request resume session via a specific connection */
  requestResumeSession: (connectionId: ConnectionId, sessionId: string) => boolean;
  /** Request session history via a specific connection */
  requestSessionHistory: (connectionId: ConnectionId, limit?: number) => boolean;
  /** Provide unlocked identity for a connection needing passphrase */
  provideIdentity: (connectionId: ConnectionId, identity: ClientSigningIdentity) => void;
  /** Get the hello_ack session ID for a connection (reads from live state, not React state) */
  getOwnFingerprint: () => string | null;
  getConnectionMode: (connectionId: ConnectionId) => 'direct' | 'relay' | null;
  /** Current connected direct URL from live state, preserving its TLS hostname. */
  getDirectConnectionUrl: (connectionId: ConnectionId) => string | null;
  getSessionId: (connectionId: ConnectionId) => string | null;
  uploadImage: (connectionId: ConnectionId, sessionId: UUID, file: File) => Promise<void>;
  cancelImageUpload: (connectionId: ConnectionId, sessionId: UUID) => Promise<void>;
  takeImageDraftForSend: (connectionId: ConnectionId, sessionId: UUID, messageId: UUID) => boolean;
  addImageToDraft: (connectionId: ConnectionId, sessionId: UUID) => void;
  dismissImageUpload: (connectionId: ConnectionId, sessionId: UUID, abandonDraft?: boolean) => void;
  /** Whether any connection needs a passphrase */
  needsPassphrase: boolean;
  /** The connectionId that needs a passphrase (if any) */
  passphraseConnectionId: ConnectionId | null;
  /** Server fingerprint for the connection needing passphrase */
  passphraseServerFingerprint: string | null;
}

/** Sign an auth challenge with the given identity */
async function signChallenge(
  identity: ClientSigningIdentity,
  challenge: string,
): Promise<ProtocolMessage> {
  const challengeData = fromBase64(challenge);
  const signature = await signClient(identity, challengeData);
  return createAuthResponse(identity.publicKeyRaw, signature, identity.fingerprint);
}

/** Derive ConnectionState from ManagedConnection (for React state and send-time admission) */
function toConnectionState(mc: ManagedConnection): ConnectionState {
  const generation = liveGeneration(mc);
  mc.structuredChatController?.syncGeneration(generation);
  mc.composer?.syncGeneration(generation);
  const relayChildren =
    mc.mode === 'relay'
      ? [...(mc.relayChatSessions ?? [])].map(([sessionId, value]) => ({
          sessionId,
          harness: value.harness,
          threadId: value.threadId,
          attachState: value.attachState,
          ...(value.chatMode !== undefined && { chatMode: value.chatMode }),
          capabilitySupported: hubSupport(
            { protocolVersion: value.protocolVersion, capabilities: value.capabilities },
            [STRUCTURED_CHAT_CAPABILITY],
          ).supported,
        }))
      : undefined;
  return {
    connectionId: mc.connectionId,
    url: mc.url,
    status: mc.status,
    mode: mc.mode,
    needsPassphrase: mc.needsPassphrase,
    serverFingerprint: mc.serverFingerprint,
    error: mc.error?.message ?? null,
    sessionId: mc.sessionId,
    attachState: mc.attachState ?? null,
    capabilities: mc.capabilities,
    protocolVersion: mc.protocolVersion,
    signedDirect: mc.mode === 'direct' && mc.imageUploadAuthenticated,
    boardAttachment: mc.mode === 'direct' ? (mc.boardAttachment ?? null) : null,
    socket: mc.client instanceof WebSocketClient ? mc.client.imageUploadGeneration : null,
    harness: mc.harness,
    harnessSessionId: mc.harnessSessionId,
    ...(mc.chatMode !== undefined && { chatMode: mc.chatMode }),
    browserLinks: mc.browserLinkController?.state,
    relayBrowserLinks: mc.relayBrowserLinks?.states,
    fileDownloadState: mc.fileDownloadController?.state,
    fileDownloadSessionId: mc.fileDownloadSessionId,
    fileDownloadAvailable: mc.fileDownloadController?.available ?? false,
    relayFileDownloadSessions: mc.relayFileDownloads?.availableSessions,
    relayFileDownloadBusySessionId: mc.relayFileDownloads?.busySessionId,
    fileDownloadCanCancel: mc.fileDownloadController?.canCancel ?? false,
    fileDownloadSaveMessage: mc.fileDownloadSaveMessage,
    imageUploadState: mc.imageUploadState,
    imageUploadSessionId: mc.imageUploadSessionId,
    imageUploadEnabled: mc.imageUploadController?.canUpload ?? false,
    composerRoutes: mc.composerRoutes.all,
    composerPending: mc.composer?.pendingSession ?? null,
    composerNeedsReconnect: mc.composer?.needsReconnect ?? false,
    structuredChatNeedsReconnect: mc.structuredChatController?.needsReconnect ?? false,
    structuredChatPending: mc.structuredChatController?.pendingTarget ?? null,
    structuredChatRelayResumingSessionId:
      mc.mode === 'relay' ? (mc.relayResumeSessionId ?? null) : null,
    ...(relayChildren !== undefined && { structuredChatRelayChildren: relayChildren }),
    approval: mc.approval.snapshot,
    relayPin: mc.relayPin,
    relayConfirmation: mc.relayConfirmation,
  };
}

export function useConnectionManager(
  options: UseConnectionManagerOptions = {},
): UseConnectionManagerReturn {
  const {
    onMessage,
    onAnswerOutcome,
    unlockedIdentity,
    clientId = 'remi-web',
    clientVersion = '0.0.1',
    autoReconnect = true,
    imagePreviews = true,
  } = options;

  const connectionsMapRef = useRef<Map<ConnectionId, ManagedConnection>>(new Map());
  const [connectionsState, setConnectionsState] = useState<readonly ConnectionState[]>([]);
  const [composerImages, setComposerImages] = useState<ReadonlyMap<string, readonly ComposerImage[]>>(
    new Map(),
  );
  const [sentImages, setSentImages] = useState<ReadonlyMap<string, readonly SentImage[]>>(new Map());
  const previewsRef = useRef<SentImages | null>(null);
  previewsRef.current ??= new SentImages(() => setSentImages(previewsRef.current?.all ?? new Map()));
  const previews = previewsRef.current;
  const [chatMedia, setChatMedia] = useState<ReadonlyMap<string, SessionChatMedia>>(new Map());
  const retryTranscriptLoadRef = useRef<((connectionId: ConnectionId, sessionId: string) => boolean) | null>(
    null,
  );
  const mediaStoreRef = useRef<ChatMediaStore | null>(null);
  mediaStoreRef.current ??= new ChatMediaStore(
    () => setChatMedia(mediaStoreRef.current?.snapshot ?? new Map()),
    {
      onRetryLoad: (connId, sid) => retryTranscriptLoadRef.current?.(connId, sid) ?? false,
    },
  );
  const mediaStore = mediaStoreRef.current;
  /** The sessions that a person asked to stop, by request. */
  const stopsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    previews.eager = imagePreviews;
    mediaStore.eager = imagePreviews;
  }, [previews, mediaStore, imagePreviews]);
  // The identity was removed, here or in another tab.
  useEffect(() => {
    const signedOut = (event: Event) => {
      if ((event as CustomEvent<string | null>).detail === null) {
        previews.clear();
        mediaStore.clear();
      }
    };
    window.addEventListener('remi:identity-changed', signedOut);
    return () => window.removeEventListener('remi:identity-changed', signedOut);
  }, [previews, mediaStore]);
  const imagesRef = useRef<ComposerImages | null>(null);
  imagesRef.current ??= new ComposerImages({
    context: (connectionId, sessionId) =>
      composerImageUpload(connectionsMapRef.current.get(connectionId), sessionId),
    send: (connectionId, request) => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc) return false;
      return mc.client instanceof WebSocketClient
        ? mc.client.sendImageStaging(request) : mc.client.send(request);
    },
    changed: () => setComposerImages(imagesRef.current?.all ?? new Map()),
    previews,
  });
  const images = imagesRef.current;
  const onMessageRef = useRef(onMessage);
  const answerOutcomeRef = useRef(onAnswerOutcome);
  useEffect(() => { answerOutcomeRef.current = onAnswerOutcome; }, [onAnswerOutcome]);
  const identityRef = useRef<ClientSigningIdentity | null>(unlockedIdentity ?? null);
  const autoReconnectRef = useRef(autoReconnect);
  /** Stagger slots currently held by live connections (#685,
   *  `allocateStaggerSlot`). Each new WebSocketClient claims the smallest
   *  free slot for its heartbeat-reconnect offset (`slot *
   *  CONNECTION_STAGGER_STEP_MS`); a connection's slot is released back to
   *  this set when it's torn down, so a long session that repeatedly
   *  recreates a still-unreachable connection can't grow offsets forever or
   *  collide with a stable sibling. */
  const usedStaggerSlotsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    autoReconnectRef.current = autoReconnect;
  }, [autoReconnect]);

  /** Re-derive React state from the Map */
  const syncState = useCallback(() => {
    images.sync();
    const states = Array.from(connectionsMapRef.current.values()).map(toConnectionState);
    setConnectionsState(states);
  }, [images]);

  useEffect(() => {
    if (usesNativeIdentity() && !unlockedIdentity) {
      identityRef.current = null;
      previews.clear();
      mediaStore.clear();
      for (const mc of connectionsMapRef.current.values()) {
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc); mc.chatMedia?.disconnect();
        retireIdentity(mc, false);
      }
      syncState();
    }
    if (unlockedIdentity) {
      if (identityRef.current?.publicKeyRaw !== unlockedIdentity.publicKeyRaw) {
        for (const mc of connectionsMapRef.current.values()) {
          // provideIdentity installs this same identity synchronously before
          // React commits the matching prop update. Keep a proof that completed
          // in that window; only a real key transition invalidates it.
          mc.imageUploadAuthenticated = false;
          mc.browserStopRequests?.clear();
          mc.browserStopSaturatedSession = undefined;
          mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
          mc.approval.reset();
          mc.authAttempt = null;
          mc.pendingChallenge = null;
          if (mc.signedWith !== unlockedIdentity.publicKeyRaw) retireIdentity(mc, true);
        }
      }
      identityRef.current = unlockedIdentity;
      syncState();
    }
  }, [unlockedIdentity, syncState]);

  useEffect(() => {
    const changed = () => {
      identityRef.current = null;
      // A reconnect without a stored key would make a new one that nobody asked for.
      const stored = hasIdentity();
      for (const mc of connectionsMapRef.current.values()) {
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
        mc.approval.reset();
        mc.authAttempt = null;
        if (usesNativeIdentity()) invalidateIdentityConnection(mc);
        else retireIdentity(mc, stored);
      }
      syncState();
    };
    window.addEventListener('remi:identity-changed', changed);
    return () => window.removeEventListener('remi:identity-changed', changed);
  }, [syncState]);

  useEffect(() => {
    const locked = () => {
      const identity = identityRef.current;
      if (!identity || !('kind' in identity) || !identity.requiresAppUnlock) return;
      identityRef.current = null;
      mediaStore.clear();
      for (const mc of connectionsMapRef.current.values()) {
        invalidateIdentityConnection(mc, 'Unlock Identity in the foreground before reconnecting.');
      }
      syncState();
    };
    const hidden = () => { if (document.visibilityState !== 'visible') locked(); };
    window.addEventListener('remi:native-identity-locked', locked);
    document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('remi:native-identity-locked', locked); document.removeEventListener('visibilitychange', hidden); };
  }, [syncState]);

  /** Get a managed connection by ID */
  const getMc = useCallback((connectionId: ConnectionId): ManagedConnection | undefined => {
    return connectionsMapRef.current.get(connectionId);
  }, []);

  /** Send hello to a specific connection's client */
  const sendHello = useCallback(
    (mc: ManagedConnection) => {
      if (mc.helloSent) return;
      mc.helloSent = true;
      const resumeId = mc.sessionId ?? undefined;
      mc.client.send(
        createHello(clientId, clientVersion, {
          directory: mc.directory,
          resumeSessionId: resumeId,
          // Same-device lock reclaim (#662): lets the daemon recognize this
          // hello as the same physical client reconnecting after a dead
          // connection, instead of queuing it behind a socket that will
          // never come back.
          deviceId: getOrCreateDeviceId(window.localStorage),
          clientCapabilities: WEB_CLIENT_CAPABILITIES,
        }),
      );
    },
    [clientId, clientVersion],
  );

  /** Handle auth_challenge for a specific connection */
  const handleAuthChallenge = useCallback(
    async (
      mc: ManagedConnection,
      challenge: string,
      srvFingerprint: string,
      srvPublicKey: string,
      answerEncryptionKey?: string,
    ) => {
      if (connectionsMapRef.current.get(mc.connectionId) !== mc) return;
      mc.imageUploadAuthenticated = false;
      mc.browserStopRequests?.clear();
      mc.browserStopSaturatedSession = undefined;
      const pending = {
        challenge,
        serverPublicKey: srvPublicKey,
        serverFingerprint: srvFingerprint,
        // Preserve an older daemon's v1 metadata; v2 answers do not use it (#1202).
        ...(answerEncryptionKey !== undefined && { answerEncryptionKey }),
      };
      mc.authAttempt = null;
      mc.pendingChallenge = pending;
      const currentChallenge = () =>
        connectionsMapRef.current.get(mc.connectionId) === mc && mc.pendingChallenge === pending;
      const challengeRevision = getIdentityRevision();
      let derivedFingerprint: string;
      try {
        const raw = fromBase64(srvPublicKey);
        if (raw.byteLength !== 32 || toBase64(raw) !== srvPublicKey ||
            isSmallOrderPublicKey(new Uint8Array(raw))) {
          throw new Error('Server public key is invalid');
        }
        derivedFingerprint = await fingerprint(raw);
        if (!currentChallenge() || getIdentityRevision() !== challengeRevision) return;
        if (derivedFingerprint !== srvFingerprint) {
          throw new Error('Server public key fingerprint does not match its claim');
        }
        const tofuResult = checkKnownHost(mc.url, derivedFingerprint, srvPublicKey);
        if (tofuResult === 'mismatch') {
          throw new Error(`Server identity changed for ${mc.url}. Connection rejected.`);
        }
        mc.serverFingerprint = derivedFingerprint;
      } catch (err) {
        if (!currentChallenge() || getIdentityRevision() !== challengeRevision) return;
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.approval.reset();
        mc.error = new Error(errorToString(err));
        mc.client.disconnect();
        syncState();
        return;
      }

      let identity = identityRef.current;
      if (usesNativeIdentity()) {
        identity = currentNativeIdentity();
        identityRef.current = identity;
        if (!identity) {
          mc.error = new Error('Set up or unlock the durable native identity before connecting.');
          mc.client.disconnect(); syncState(); return;
        }
      }
      if (!identity) {
        const revision = getIdentityRevision();
        const storedBefore = loadIdentity();
        // First-use creation legitimately emits ONE save event. All other
        // identity revisions cancel setup, including removal/re-import of the same key.
        const expectedRevision = revision + (storedBefore ? 0 : 1);
        const currentSetup = (publicKey: string) => currentChallenge() &&
          getIdentityRevision() === expectedRevision && loadIdentity()?.publicKey === publicKey;
        try {
          const stored = await ensureIdentity();
          if (!currentSetup(stored.publicKey)) return;
          if (!isEncrypted(stored)) {
            identity = await unlockStoredIdentity();
            if (!currentSetup(stored.publicKey) || identity.publicKeyRaw !== stored.publicKey) return;
            identityRef.current = identity;
          } else {
            mc.needsPassphrase = true;
            syncState();
            return;
          }
        } catch (err) {
          // An unrelated identity change must not let an obsolete rejection
          // tear down a replacement attempt, or restore its old signer (#873).
          if (!currentChallenge() || (getIdentityRevision() !== revision &&
              getIdentityRevision() !== expectedRevision)) return;
          mc.error = new Error(`Identity setup failed: ${errorToString(err)}`);
          mc.client.disconnect();
          syncState();
          return;
        }
      }

      try {
        if (connectionsMapRef.current.get(mc.connectionId) !== mc || mc.pendingChallenge !== pending || identityRef.current !== identity) return;
        const attempt = await mc.approval.begin(identity, mc.url);
        if (connectionsMapRef.current.get(mc.connectionId) !== mc || mc.pendingChallenge !== pending || identityRef.current !== identity || !attempt) return;
        const response = await signChallenge(identity, challenge);
        if (connectionsMapRef.current.get(mc.connectionId) !== mc || mc.pendingChallenge !== pending || identityRef.current !== identity || !mc.approval.isCurrent(attempt)) return;
        mc.authAttempt = attempt;
        mc.signedWith = identity.publicKeyRaw;
        mc.provedKey = true;
        mc.client.send(response);
      } catch (err) {
        if (connectionsMapRef.current.get(mc.connectionId) !== mc || mc.pendingChallenge !== pending) return;
        mc.error = new Error(`Auth failed: ${errorToString(err)}`);
        mc.client.disconnect();
        syncState();
      }
    },
    [syncState],
  );

  /** Handle auth_result for a specific connection */
  const handleAuthResult = useCallback(
    async (
      mc: ManagedConnection,
      success: boolean,
      authError: string | undefined,
      srvSignature: string | undefined,
    ) => {
      const pending = mc.pendingChallenge;
      const attempt = mc.authAttempt;
      const isCurrent = () =>
        connectionsMapRef.current.get(mc.connectionId) === mc &&
        mc.pendingChallenge === pending && mc.approval.isCurrent(attempt);
      if (!isCurrent()) return;
      mc.imageUploadAuthenticated = false;
      mc.browserStopRequests?.clear();
      mc.browserStopSaturatedSession = undefined;
      if (!success) {
        mc.approval.refuse(attempt, authError);
        mc.error = new Error(`Authentication failed: ${authError ?? 'unknown error'}`);
        mc.client.disconnect();
        syncState();
        return;
      }

      if (!srvSignature || !pending) {
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.approval.reset();
        mc.error = new Error('Server did not provide mutual authentication signature');
        mc.client.disconnect();
        syncState();
        return;
      }

      try {
        const serverPubKey = await importPublicKey(fromBase64(pending.serverPublicKey));
        const challengeData = fromBase64(pending.challenge);
        const valid = await verify(serverPubKey, challengeData, srvSignature);
        if (!isCurrent()) return;
        if (!valid) {
          mc.imageUploadAuthenticated = false;
          mc.browserStopRequests?.clear();
          mc.browserStopSaturatedSession = undefined;
          mc.approval.reset();
          mc.error = new Error('Server signature verification failed');
          mc.client.disconnect();
          syncState();
          return;
        }
      } catch (err) {
        if (!isCurrent()) return;
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.approval.reset();
        mc.error = new Error(
          `Server verification error: ${errorToString(err)}`,
        );
        mc.client.disconnect();
        syncState();
        return;
      }

      // TOFU: trust on first use
      if (!isCurrent() || !pending || !attempt) return;
      mc.approval.verified(attempt);
      mc.imageUploadAuthenticated = true;
      mc.browserIdentity = { revision: getIdentityRevision(), key: attempt.publicKey };
      mc.error = null;
      trustHost(
        mc.url,
        pending.serverFingerprint,
        pending.serverPublicKey,
        pending.answerEncryptionKey,
      );

      mc.pendingChallenge = null;
      mc.needsPassphrase = false;

      // Auth complete; reset helloSent flag so sendHello dispatches the authenticated hello
      mc.helloSent = false;
      mc.client.setConnected();
      sendHello(mc);
      syncState();
    },
    [sendHello, syncState],
  );

  /** Create message handler for a specific connectionId */
  const createMessageHandler = useCallback(
    (mc: ManagedConnection) => {
      const connectionId = mc.connectionId;
      return (message: ProtocolMessage) => {
        if (connectionsMapRef.current.get(connectionId) !== mc) {
          console.debug(
            `[ConnectionManager] Dropping message for disconnected connection "${connectionId}":`,
            message.type,
          );
          return;
        }

        if (mc.mode === 'relay' && !mc.relayRequests?.receive(message)) return;
        // Intercept auth messages
        if (message.type === 'auth_challenge') {
          handleAuthChallenge(
            mc,
            message.challenge,
            message.serverFingerprint,
            message.serverPublicKey,
            message.answerEncryptionKey,
          ).catch((err) => {
            mc.error = err instanceof Error ? err : new Error(String(err));
            mc.client.disconnect();
            syncState();
          });
          return;
        }

        if (message.type === 'auth_result') {
          handleAuthResult(mc, message.success, message.error, message.serverSignature).catch(
            (err) => {
              mc.error = err instanceof Error ? err : new Error(String(err));
              mc.client.disconnect();
              syncState();
            },
          );
          return;
        }

        // Track session ID + attach state from hello_ack
        if (message.type === 'hello_ack') {
          const binding = harnessBindingOf(message);
          mc.composerRoutes.hello(message, binding, mc);
          if (mc.mode === 'relay') {
            applyRelayHelloAck(mc, message);
          } else {
            // Every observed attached hello starts a fresh client attachment scope.
            // A stop confirms the Remi session lifetime, including across a same-session hello.
            if (mc.sessionId !== message.sessionId) {
              mc.browserStopRequests?.clear();
              mc.browserStopSaturatedSession = undefined;
            }
            mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
            mc.browserAttachment = message.sessionId && message.attachState === 'attached' &&
              mc.browserStopSaturatedSession !== message.sessionId ? {} : undefined;
            const nextHarness = binding.harness as HarnessId;
            const nextHarnessSessionId = binding.harnessSessionId;
            const capabilitiesChanged = applyMachineHelloAckCapabilities(mc, message);
            if (
              mc.sessionId !== message.sessionId ||
              mc.attachState !== message.attachState ||
              mc.harness !== nextHarness ||
              mc.harnessSessionId !== nextHarnessSessionId ||
              capabilitiesChanged
            ) {
              mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
            }
            mc.boardAttachment = nextBoardAttachment(
              { attachment: mc.boardAttachment, sessionId: mc.sessionId, attachState: mc.attachState },
              message,
            );
            mc.sessionId = message.sessionId;
            mc.attachState = message.attachState;
            mc.harness = nextHarness;
            mc.harnessSessionId = nextHarnessSessionId;
            mc.chatMode =
              message.sessionId !== null && isSessionChatMode(message.chatMode)
                ? message.chatMode
                : undefined;
            mc.fileDownloadBinding = message.sessionId ? fileDownloadBinding(binding) : undefined;
          }
          if (mc.client && !mc.client.isConnected) {
            mc.client.setConnected();
          }
          mc.chatMedia?.hello(
            message,
            binding.harnessSessionId
              ? { harness: binding.harness, harnessSessionId: binding.harnessSessionId }
              : null,
            liveGeneration(mc),
          );
          syncState();
        }

        if (message.type === 'question_resolved') {
          releasePriority(mc, message.questionId);
        }
        if (message.type === 'answer_result') {
          releasePriority(mc, message.requestId, message.questionId);
        }
        if (message.type === 'transcript_load_complete') {
          mediaStore.noteTranscriptLoadComplete(
            mc.connectionId,
            message.sessionId,
            message.requestId,
          );
        }

        if (message.type === 'session_rotated') {
          const known = mc.composerRoutes.get(message.sessionId);
          if (known) {
            const rotatedBinding = { ...known.binding, harnessSessionId: message.newClaudeSessionId };
            mc.composerRoutes.bind(message.sessionId, rotatedBinding);
          }
          mc.chatMedia?.rotateSession(
            message.sessionId,
            message.newClaudeSessionId,
            known?.binding.harness ?? mc.harness,
          );
          if (mc.mode === 'relay') syncState();
        }
        if (message.type === 'detach_session_ack' && message.success) {
          mc.composerRoutes.detach(message.sessionId);
          mc.chatMedia?.forgetSession(message.sessionId);
          syncState();
        }
        if (message.type === 'error' && mc.mode === 'relay') mc.composerRoutes.lost(message);
        if (message.type === 'error' && message.code === 'SESSION_ENDED' && mc.mode === 'direct' && mc.sessionId) {
          mc.composerRoutes.detach(mc.sessionId);
          mc.chatMedia?.forgetSession(mc.sessionId);
          syncState();
        }
        if (message.type === 'error' && message.code === 'SESSION_ENDED' && mc.mode === 'relay') {
          const endedId = message.details?.['sessionId'];
          if (typeof endedId === 'string') mc.chatMedia?.forgetSession(endedId);
        }

        if (
          message.type === 'session_rotated' &&
          mc.mode === 'direct' &&
          mc.sessionId === message.sessionId
        ) {
          mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
          mc.harnessSessionId = message.newClaudeSessionId;
          syncState();
        }

        if (message.type === 'kill_session_response') {
          const stopped = stopsRef.current.get(message.requestId);
          stopsRef.current.delete(message.requestId);
          if (message.success && stopped) {
            previews.forgetSession(stopped);
            mediaStore.forgetSession(stopped);
          }
        }
        const browserStop = message.type === 'kill_session_response'
          ? mc.browserStopRequests?.get(message.requestId) : undefined;
        if (message.type === 'kill_session_response') mc.browserStopRequests?.delete(message.requestId);
        // These observed lifecycle signals remain authoritative if best-effort ended is lost.
        if ((message.type === 'detach_session_ack' && message.success && message.sessionId === mc.sessionId) ||
          (message.type === 'session_update' && message.session.id === mc.sessionId && message.session.endedAt !== undefined) ||
          (message.type === 'error' && message.code === 'SESSION_ENDED' && mc.sessionId) ||
          (message.type === 'kill_session_response' && message.success && browserStop?.sessionId === mc.sessionId)) {
          mc.browserAttachment = undefined;
          mc.boardAttachment = undefined;
          mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
          if (message.type !== 'detach_session_ack') mc.browserStopRequests?.clear();
          syncState();
        }

        mc.imageUploadController?.receiveInputReceipt(message);

        if (mc.mode === 'relay' && message.type === 'error' && mc.relayResumeSessionId) {
          const nextResume = relayResumeAfterError(mc.relayResumeSessionId, message);
          if (nextResume !== mc.relayResumeSessionId) {
            mc.relayResumeSessionId = nextResume;
            syncState();
          }
        }

        if (message.type === 'session_update' && message.session.endedAt !== undefined) {
          mc.imageUploadController?.endSession(message.session.id);
          mc.structuredChatController?.invalidateSession(message.session.id);
          mc.composer?.disconnect(message.session.id);
          mc.composerRoutes.detach(message.session.id);
          mc.chatMedia?.forgetSession(message.session.id);
          images.forget(message.session.id);
          mc.relayChatSessions?.delete(message.session.id);
          if (mc.relayResumeSessionId === message.session.id) mc.relayResumeSessionId = undefined;
        }

        if (
          message.type === 'kill_session_response' &&
          mc.imageStopRequest?.id === message.requestId
        ) {
          if (message.success) mc.imageUploadController?.endSession(mc.imageStopRequest.sessionId);
          mc.imageStopRequest = undefined;
        }

        if (message.type === 'session_list_response') {
          // A row can say which conversation the session is in now. It decides nothing else here.
          for (const entry of message.sessions)
            if (entry.source === 'daemon' && entry.harness !== undefined) {
              const rowBinding = harnessBindingOf(entry);
              mc.composerRoutes.bind(entry.sessionId, rowBinding);
              if (entry.status === 'orphaned') mc.chatMedia?.forgetSession(entry.sessionId);
              else
                mc.chatMedia?.bind(
                  entry.sessionId,
                  rowBinding.harnessSessionId
                    ? { harness: rowBinding.harness, harnessSessionId: rowBinding.harnessSessionId }
                    : null,
                );
            }
          if (mc.mode === 'relay') {
            for (const entry of message.sessions) {
              if (entry.source !== 'daemon') continue;
              const context = mc.relayChatSessions?.get(entry.sessionId);
              if (!context) continue;
              const { harness, harnessSessionId: threadId } = harnessBindingOf(entry);
              if (context.harness !== harness || context.threadId !== threadId || entry.status === 'orphaned')
                mc.structuredChatController?.invalidateSession(entry.sessionId);
              context.harness = harness;
              context.threadId = entry.status === 'orphaned' ? null : threadId;
            }
            syncState();
          }
          const own = message.sessions.find((entry) => entry.sessionId === mc.sessionId && entry.source === 'daemon');
          if (mc.mode === 'direct' && own) {
            const { harness: name, harnessSessionId: thread } = harnessBindingOf(own);
            const harness = name as HarnessId;
            if (mc.harness !== harness || mc.harnessSessionId !== thread) {
              mc.structuredChatController?.disconnect();
              invalidateFileDownload(mc);
              // A list can invalidate an owned hello, but cannot establish a download binding.
              mc.fileDownloadBinding = undefined;
            }
            mc.harness = harness; mc.harnessSessionId = thread;
            if (isSessionChatMode(own.chatMode)) mc.chatMode = own.chatMode;
            syncState();
          }
          for (const session of message.sessions) {
            if (session.source === 'daemon' && session.status === 'orphaned') {
              mc.imageUploadController?.endSession(session.sessionId);
            }
          }
        }

        if (message.type === 'error' && message.code === 'SESSION_ENDED' && mc.sessionId) {
          mc.imageUploadController?.endSession(mc.sessionId);
        }

        if (mc.mode === 'relay' && mc.relayFileDownloads?.receive(message)) return;
        if (mc.mode === 'relay' && mc.relayBrowserLinks?.receive(message)) return;

        // Forward to app handler with connectionId context
        onMessageRef.current?.(connectionId, message);
      };
    },
    [handleAuthChallenge, handleAuthResult, syncState],
  );

  // Reconnect escalation: auto-reconnect exhausted the ceiling on the current
  // port. Re-resolve the daemon's port from the host (the old port is hinted
  // first, then the full range is scanned). Reconnect on the winner, or fall
  // to a terminal 'unreachable' state if nothing answers. (#435 Phase 1 / P3)
  //
  // Self-contained error handling: callers dispatch this as `void
  // escalateReconnect(mc)`, so any throw must NOT become an unhandled rejection
  // (which would freeze the connection in 'reconnecting'). The re-entry guard
  // prevents a concurrent probe from racing reconnectWithUrl against itself.
  const escalateReconnect = useCallback(
    async (mc: ManagedConnection): Promise<void> => {
      if (mc.escalating) return;
      mc.escalating = true;

      // Set 'reconnecting' directly (the client emits onReconnectExhausted,
      // not a status). The client's own keep-alive already stopped itself
      // when the transport closed (WebSocketClient#handleClose).
      mc.status = 'reconnecting';
      mc.error = null;
      syncState();

      try {
        const source = new URL(mc.url);
        if (source.protocol !== 'ws:' && source.protocol !== 'wss:')
          throw new Error('Invalid direct WebSocket transport');
        const protocol = source.protocol === 'wss:' ? 'wss' : 'ws';
        const host = source.hostname;
        const port = Number(source.port || (protocol === 'wss' ? 443 : 80));
        const resolved = await resolveDaemonPort(host, port, { protocol });
        // Bail if the connection was torn down (or replaced) while probing, or ended with its key.
        if (connectionsMapRef.current.get(mc.connectionId) !== mc || mc.status !== 'reconnecting') return;

        if (resolved === null) {
          console.warn(`[ConnectionManager] no daemon on ${host}; marking unreachable`);
          mc.status = 'unreachable';
          mc.error = new Error(`No daemon answered on ${host}`);
          syncState();
          return;
        }

        const newUrl = childDaemonUrl(source.href, resolved);
        if (!newUrl) throw new Error('Invalid resolved direct endpoint');
        if (mc.url !== newUrl) {
          mc.imageUploadAuthenticated = false;
          mc.browserStopRequests?.clear();
          mc.browserStopSaturatedSession = undefined;
          mc.approval.reset();
        }
        mc.url = newUrl;
        console.debug(`[ConnectionManager] resolved ${host}:${resolved}; reconnecting`);
        // status flows back to 'connecting'/'authenticating' via onStatusChange.
        mc.client.reconnectWithUrl(newUrl);
      } catch (err) {
        // resolveDaemonPort is reject-proof today, but a runtime fault here must
        // not freeze the connection. Surface it as the terminal state.
        if (connectionsMapRef.current.get(mc.connectionId) === mc) {
          console.error(`[ConnectionManager] escalateReconnect failed on ${mc.connectionId}:`, err);
          mc.status = 'unreachable';
          mc.error = err instanceof Error ? err : new Error(String(err));
          syncState();
        }
      } finally {
        mc.escalating = false;
      }
    },
    [syncState],
  );

  // Connect to a daemon (direct WebSocket)
  const connectDirect = useCallback(
    (url: string, directory?: string): ConnectionId => {
      const connectionId = parseConnectionId(url);

      // If already connected/connecting to this host:port, skip
      const existing = connectionsMapRef.current.get(connectionId);
      if (existing) {
        if (!isConnectionReplaceable(existing.status)) {
          return connectionId;
        }
        // Tear down the rest (error / disconnected / unreachable) before reconnecting.
        existing.imageUploadController?.dispose(); existing?.structuredChatController?.dispose(); existing.composer?.dispose(); existing?.browserLinkController?.dispose(); existing?.relayBrowserLinks?.dispose(); disposeFileDownload(existing); existing.chatMedia?.dispose(); mediaStore.detachClient(connectionId);
        existing.client.disconnect();
        connectionsMapRef.current.delete(connectionId);
        // Free its stagger slot: this connection may be recreated repeatedly
        // (e.g. App.tsx's session_list_response handler re-calling
        // connectDirect for a still-unreachable sibling port on every
        // reconnect / app resume) -- without releasing the slot here, a
        // monotonic-counter design would hand it a fresh, ever-growing
        // offset each time (#685 review).
        usedStaggerSlotsRef.current.delete(existing.staggerSlot);
      }

      // Each connection gets a distinct offset so that if several daemons'
      // heartbeats independently detect staleness at ~the same wall-clock
      // tick, their automatic reconnects don't cluster within the same
      // few-hundred-ms window (#685). The slot is reused from the pool of
      // currently-free slots (not a monotonic counter), so it stays bounded
      // by how many connections are live RIGHT NOW and never collides with
      // a live sibling no matter how many connect/disconnect cycles a long
      // session goes through.
      const staggerSlot = allocateStaggerSlot(usedStaggerSlotsRef.current);
      usedStaggerSlotsRef.current.add(staggerSlot);
      const reconnectStaggerMs = staggerSlot * CONNECTION_STAGGER_STEP_MS;

      const mc: ManagedConnection = {
        // client is initialized after this object because WebSocketClient callbacks
        // reference mc. The client is assigned on the next line after new WebSocketClient().
        // No callbacks fire synchronously during construction, so this is safe.
        client: null as unknown as WebSocketClient,
        connectionId,
        url,
        mode: 'direct',
        status: 'disconnected',
        error: null,
        sessionId: null,
        imageUploadAuthenticated: false,
        signedWith: null,
        provedKey: false,
        imageUploadState: { phase: 'idle' },
        imageUploadSessionId: null,
        composerRoutes: new ComposerRoutes('direct'),
        helloSent: false,
        pendingChallenge: null,
        approval: existing?.url === url ? existing.approval : new ConnectionApproval(),
        authAttempt: null,
        needsPassphrase: false,
        serverFingerprint: null,
        directory,
        staggerSlot,
      };

      const config: WebSocketClientConfig = {
        url,
        autoReconnect: autoReconnectRef.current,
        reconnectStaggerMs,
      };

      const messageHandler = createMessageHandler(mc);

      const client = new WebSocketClient(config, {
        onStatusChange: (newStatus) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.status = newStatus;

          if (newStatus === 'authenticating') {
            // Clear previous errors on successful transport open
            if (!mc.approval.snapshot) mc.error = null;
            sendHello(mc);
          }

          if (newStatus === 'connected') {
            mc.error = null;
          }

          if (
            newStatus === 'disconnected' ||
            newStatus === 'reconnecting' ||
            newStatus === 'connecting' ||
            newStatus === 'authenticating' ||
            newStatus === 'error'
          ) {
            mc.imageUploadAuthenticated = false;
            mc.browserStopRequests?.clear();
            mc.browserStopSaturatedSession = undefined;
            mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.composer?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc); mc.chatMedia?.disconnect();
            mc.sessionId = null;
            mc.attachState = undefined;
            mc.boardAttachment = undefined;
            mc.harness = undefined;
            mc.harnessSessionId = undefined;
            mc.chatMode = undefined;
            mc.composerRoutes.clear();
            clearConnectionCapabilities(mc);
          }

          // Not on 'error', which can leave the socket open.
          if (newStatus === 'disconnected' || newStatus === 'reconnecting' || newStatus === 'connecting')
            mc.signedWith = null;

          if (newStatus === 'disconnected' || newStatus === 'reconnecting') {
            mc.helloSent = false;
            mc.pendingChallenge = null;
            mc.authAttempt = null;
            mc.approval.disconnected();
          }

          syncState();
        },
        onMessage: messageHandler,
        onFileDownloadMessage: (raw) => {
          if (connectionsMapRef.current.get(connectionId) === mc) mc.fileDownloadController?.receive(raw);
        },
        onBrowserLinkMessage: (message) => {
          if (connectionsMapRef.current.get(connectionId) === mc) mc.browserLinkController?.receive(message);
        },
        onStructuredChatResult: (message) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.structuredChatController?.receive(message);
        },
        onComposerResult: (message) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.composer?.receive(message);
        },
        onChatMedia: (message) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.chatMedia?.receive(message);
        },
        onComposerClearResult: (message) => {
          if (connectionsMapRef.current.get(connectionId) === mc) mc.composer?.receiveClear(message);
        },
        onImageInsertionMessage: (message) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.imageUploadController?.receiveInsertion(message);
        },
        onImageStagingMessage: (message) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.imageUploadController?.receive(message);
          images.receive(connectionId, message);
        },
        onError: (err) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          console.error(`[ConnectionManager] Error on ${connectionId}:`, err);
          mc.error = err;
          syncState();
        },
        onReconnectExhausted: () => {
          void escalateReconnect(mc);
        },
      });

      mc.client = client;
      mc.fileDownloadSave = new FileDownloadSave();
      mc.fileDownloadController = new FileDownloadController({
        send: (request, generation) => connectionsMapRef.current.get(connectionId) === mc &&
          mc.mode === 'direct' && client.sendFileDownload(request, generation),
        context: () => {
          const identity = mc.browserIdentity;
          const binding = mc.fileDownloadBinding;
          const generation = client.imageUploadGeneration;
          if (connectionsMapRef.current.get(connectionId) !== mc || mc.mode !== 'direct' ||
            new URL(mc.url).protocol !== 'wss:' || isNative() || usesNativeIdentity() ||
            mc.status !== 'connected' || !mc.imageUploadAuthenticated || mc.attachState !== 'attached' ||
            !mc.sessionId || !mc.browserAttachment || !identity || !generation || !binding ||
            binding.harness !== mc.harness || binding.harnessSessionId !== mc.harnessSessionId ||
            getIdentityRevision() !== identity.revision || identityRef.current?.publicKeyRaw !== identity.key)
            return null;
          return {connection: mc, generation, attachment: mc.browserAttachment,
            identityRevision: identity.revision, identityKey: identity.key, authenticated: true,
            webSocketUrl: mc.url, sessionId: mc.sessionId, binding,
            protocolVersion: mc.protocolVersion, capabilities: mc.capabilities ?? []};
        },
      }, (state) => {
        if (connectionsMapRef.current.get(connectionId) !== mc) return;
        mc.fileDownloadSaveMessage = null;
        if (state.phase !== 'ready') mc.fileDownloadSave?.clear();
        syncState();
      });
      mc.browserLinkController = new BrowserLinkController({
        send: (request, generation) => connectionsMapRef.current.get(connectionId) === mc &&
          client.sendBrowserLink(request, generation),
        context: () => {
          const identity = mc.browserIdentity;
          if (connectionsMapRef.current.get(connectionId) !== mc || mc.mode !== 'direct' ||
            new URL(mc.url).protocol !== 'wss:' || isNative() || usesNativeIdentity() ||
            mc.status !== 'connected' || !mc.imageUploadAuthenticated || mc.attachState !== 'attached' ||
            !hasBrowserLinks(mc.harness) || !mc.sessionId || !mc.harnessSessionId || !mc.browserAttachment || !identity ||
            getIdentityRevision() !== identity.revision || identityRef.current?.publicKeyRaw !== identity.key ||
            !hubSupport({protocolVersion: mc.protocolVersion, capabilities: mc.capabilities}, ['browser_links']).supported)
            return null;
          const generation = client.imageUploadGeneration;
          return generation ? {connection: mc, generation, attachment: mc.browserAttachment, identityRevision: identity.revision,
            identityKey: identity.key, sessionId: mc.sessionId, bindingId: mc.harnessSessionId} : null;
        },
      }, () => { if (connectionsMapRef.current.get(connectionId) === mc) syncState(); });
      mc.structuredChatController = new StructuredChatController({
        send: (request) => connectionsMapRef.current.get(connectionId) === mc && mc.mode === 'direct'
          ? client.sendStructuredChat(request) : false,
        context: () => {
          if (connectionsMapRef.current.get(connectionId) !== mc || mc.mode !== 'direct' ||
            mc.status !== 'connected' || !mc.imageUploadAuthenticated || mc.attachState !== 'attached' ||
            !usesStructuredChat(mc) || !mc.sessionId || !mc.harnessSessionId ||
            mc.composerRoutes.path(mc.sessionId) !== 'legacy' ||
            !hubSupport({protocolVersion: mc.protocolVersion, capabilities: mc.capabilities}, ['structured_chat']).supported)
            return null;
          const generation = client.imageUploadGeneration;
          return generation ? {generation, sessionId: mc.sessionId, threadId: mc.harnessSessionId} : null;
        },
      });
      mc.composer = createComposer(
        mc,
        () => connectionsMapRef.current.get(connectionId) === mc,
        (request) => client.sendComposer(request),
        (request) => client.sendComposerClear(request),
      );
      mc.chatMedia = createChatMedia(
        mc,
        () => connectionsMapRef.current.get(connectionId) === mc,
        mediaStore,
      );
      mc.imageUploadController = new ImageUploadController(
        {
          send: (request) =>
            connectionsMapRef.current.get(connectionId) === mc && mc.mode === 'direct'
              ? client.sendImageStaging(request)
              : false,
          sendInsertion: (request) =>
            connectionsMapRef.current.get(connectionId) === mc && mc.mode === 'direct'
              ? client.sendImageInsertion(request)
              : false,
          context: () =>
            connectionsMapRef.current.get(connectionId) === mc ? legacyImageUpload(mc) : null,
        },
        (state) => {
          if (connectionsMapRef.current.get(connectionId) !== mc) return;
          mc.imageUploadState = state;
          syncState();
        },
      );
      connectionsMapRef.current.set(connectionId, mc);
      client.connect();
      syncState();

      return connectionId;
    },
    [createMessageHandler, sendHello, syncState, escalateReconnect],
  );

  const connectRelay = useCallback(async (input: string | RelayMachinePin, signal?: AbortSignal): Promise<ConnectionId> => {
    // #1199: native relay identities must stay in a platform provider, including cached keys.
    if (isNative() && !usesNativeIdentity()) throw new Error('Relay pairing is unavailable in the Android app until its native identity provider is supported.');
    let tokenOrPin = input;
    let identity = identityRef.current;
    if (!identity) {
      const revision = getIdentityRevision();
      if (usesNativeIdentity()) identity = await currentNativeIdentity();
      else {
        const stored = await ensureIdentity();
        if (signal?.aborted || loadIdentity()?.publicKey !== stored.publicKey) throw new Error('Identity changed during relay setup.');
        if (isEncrypted(stored)) throw new Error('Unlock your identity before pairing.');
        const setupRevision = getIdentityRevision();
        const unlocked = await unlockStoredIdentity();
        if (signal?.aborted || getIdentityRevision() !== setupRevision || loadIdentity()?.publicKey !== stored.publicKey || unlocked.publicKeyRaw !== stored.publicKey) throw new Error('Identity changed during relay setup.');
        identity = unlocked;
      }
      if (!identity || (usesNativeIdentity() && getIdentityRevision() !== revision)) throw new Error('Identity unavailable or replaced.');
      if (signal?.aborted) throw new Error('Pairing canceled.');
      identityRef.current = identity;
    }
    const signedIdentity = identity;
    const revision = getIdentityRevision();
    const currentIdentity = () => {
      const live = identityRef.current;
      return live?.publicKeyRaw === signedIdentity.publicKeyRaw && getIdentityRevision() === revision &&
        (!('kind' in signedIdentity) || (live && 'kind' in live && live.revision === signedIdentity.revision && live.requiresAppUnlock === signedIdentity.requiresAppUnlock));
    };
    const signer: relayV2.Signer = {
      publicKey: new Uint8Array(fromBase64(signedIdentity.publicKeyRaw)),
      sign: async bytes => new Uint8Array(fromBase64(await signClient(signedIdentity, new Uint8Array(bytes).buffer))),
    };
    let first: RelayMachineChannel | null = null;
    let pin: RelayMachinePin;
    if (typeof tokenOrPin === 'string') {
      first = await RelayMachineChannel.pair(tokenOrPin, signer, currentIdentity);
      pin = first.pin;
    } else pin = tokenOrPin;
    if (signal?.aborted || !currentIdentity()) { await first?.close(); throw new Error('Identity changed during pairing.'); }
    const connectionId = makeConnectionId(`relay:${pin.machinePublicKey}`);
    const existing = connectionsMapRef.current.get(connectionId);
    if (existing && !isConnectionReplaceable(existing.status)) { await first?.close(); return connectionId; }
    existing?.imageUploadController?.dispose(); existing?.structuredChatController?.dispose(); existing?.composer?.dispose(); existing?.browserLinkController?.dispose(); existing?.relayBrowserLinks?.dispose(); disposeFileDownload(existing); existing?.chatMedia?.dispose(); mediaStore.detachClient(connectionId);
    existing?.relayCancel?.(); existing?.relayRequests?.closed(); existing?.client.disconnect();
    const mc: ManagedConnection = {
      client: null as unknown as ConnectionTransport, connectionId, url: pin.relayUrl, mode: 'relay',
      status: 'connecting', error: null, sessionId: null, imageUploadAuthenticated: false, signedWith: null, provedKey: false, imageUploadState: { phase: 'idle' }, imageUploadSessionId: null, helloSent: false, pendingChallenge: null,
      approval: new ConnectionApproval(), authAttempt: null, needsPassphrase: false,
      serverFingerprint: null, staggerSlot: -1, relayPin: pin, sessionAttachments: new Map(), relayChatSessions: new Map(),
      composerRoutes: new ComposerRoutes('relay'),
    };
    const alive = () => currentIdentity() && connectionsMapRef.current.get(connectionId) === mc;
    let nativeAttempt: NativePairingAttempt | null = null;
    const cancelNativeAttempt = () => {
      const pending = nativeAttempt; nativeAttempt = null;
      // A failed cancel cannot authorize a later commit: native attempts also bind
      // document, identity, generation and deadline, and this channel is closed.
      if (pending) void cancelNativePairingTrust(pending).catch(() => {});
    };
    const messages = createMessageHandler(mc);
    mc.relayRequests = new RelayRequests(message => mc.client.send(message), status => {
      if (connectionsMapRef.current.get(connectionId) === mc) {
        releasePriority(mc, status.requestId, status.questionId);
        answerOutcomeRef.current?.(connectionId, status);
      }
    });
    mc.client = new RelayTransport(async (events, resume) => {
      cancelNativeAttempt();
      if ('kind' in signedIdentity) {
        const pending = await beginNativePairingTrust(signedIdentity);
        if (!alive()) { await cancelNativePairingTrust(pending); throw new Error('Pairing canceled or identity changed.'); }
        nativeAttempt = pending;
      }
      // The initial unconfirmed token is used once. No retry retains it or its secret.
      if (!resume && first) {
        const initialPin = first.pin;
        await first.close(); first = null;
        // Build with the real event callbacks only once, then release token text.
        if (typeof tokenOrPin !== 'string') throw new Error('Pairing token unavailable.');
        const text = tokenOrPin; tokenOrPin = initialPin;
        return RelayMachineChannel.pair(text, signer, alive, events);
      }
      return RelayMachineChannel.resume(pin, signer, alive, events);
    }, alive, autoReconnectRef.current, {
      onMessage: message => {
        if (!alive()) return;
        if (message.type === 'chat_submit_result') {
          mc.structuredChatController?.receive(message);
          return;
        }
        if (message.type === 'composer_submit_result') {
          mc.composer?.receive(message);
          return;
        }
        if (message.type === 'composer_clear_result') {
          mc.composer?.receiveClear(message);
          return;
        }
        if (message.type === 'image_upload_accepted' || message.type === 'image_upload_chunk_ack' ||
          message.type === 'image_upload_result' || message.type === 'image_upload_cancel_result' ||
          message.type === 'image_upload_refused') {
          images.receive(connectionId, message);
          return;
        }
        messages(message);
      },
      onChatMedia: message => {
        if (!alive()) return;
        mc.chatMedia?.receive(message);
      },
      onPhase: (phase, fingerprint) => {
        if (!alive()) return;
        mc.relayConfirmation = phase === 'confirmation' ? fingerprint : undefined; syncState();
      },
      onReady: async verifiedPin => {
        if (!alive()) throw new Error('Pairing canceled or identity changed.');
        if ('kind' in signedIdentity) {
          const pending = nativeAttempt;
          if (!pending) throw new Error('Native pairing attempt is no longer available.');
          await commitNativePairingTrust(pending, verifiedPin);
          if (!alive() || nativeAttempt !== pending) throw new Error('Pairing canceled or identity changed.');
          nativeAttempt = null;
        } else rememberRelayPin(verifiedPin);
        if (!alive()) throw new Error('Pairing canceled or identity changed.');
        mc.relayCancel?.(); mc.relayPin = verifiedPin;
      },
      onError: error => { if (alive()) { mc.error = error; syncState(); } },
      onClose: () => {
        cancelNativeAttempt();
        if (connectionsMapRef.current.get(connectionId) === mc) {
          mc.relayRequests?.closed(); mc.structuredChatController?.disconnect();
          mc.composer?.disconnect(); mc.composerRoutes.clear();
          mc.relayBrowserLinks?.disconnect();
          invalidateFileDownload(mc);
          mc.chatMedia?.disconnect();
          clearRelaySessionState(mc);
        }
      },
      onStatus: status => {
        if (!alive()) return;
        mc.status = status;
        if (status === 'connected') {
          mc.error = null; mc.relayConfirmation = undefined; mc.helloSent = false; sendHello(mc);
          if (mc.relayResumeSessionId) mc.client.send(createHello(clientId, clientVersion, {
            resumeSessionId: mc.relayResumeSessionId, deviceId: getOrCreateDeviceId(window.localStorage),
            clientCapabilities: WEB_CLIENT_CAPABILITIES,
          }));
        }
        if (status !== 'connected') {
          mc.structuredChatController?.disconnect();
          mc.composer?.disconnect(); mc.composerRoutes.clear();
          mc.relayBrowserLinks?.disconnect();
          invalidateFileDownload(mc);
          mc.chatMedia?.disconnect();
          clearRelaySessionState(mc);
        }
        if (status === 'disconnected') { mc.helloSent = false; clearRelaySessionState(mc); }
        syncState();
      },
    }, typeof tokenOrPin !== 'string');
    mc.structuredChatController = new StructuredChatController({
      send: request => alive() ? mc.client.send(request) : false,
      context: (sessionId, threadId) => {
        const context = mc.relayChatSessions?.get(sessionId);
        const generation = mc.client.structuredChatGeneration;
        if (!alive() || mc.status !== 'connected' || !generation ||
          !context || !usesStructuredChat(context) || context.threadId !== threadId || context.attachState !== 'attached' ||
          mc.composerRoutes.path(sessionId) !== 'legacy' ||
          !hubSupport({protocolVersion:context.protocolVersion,capabilities:context.capabilities},['structured_chat']).supported) return null;
        return {generation,sessionId,threadId};
      },
    });
    mc.composer = createComposer(mc, alive, (request) => mc.client.send(request), (request) => mc.client.send(request));
    mc.chatMedia = createChatMedia(mc, alive, mediaStore);
    mc.relayBrowserLinks = new RelayBrowserLinks({
      context: () => {
        const generation = mc.client.structuredChatGeneration;
        if (!alive() || isNative() || usesNativeIdentity() || 'kind' in signedIdentity ||
          mc.status !== 'connected' || !generation) return null;
        return { connection: mc, generation, identityRevision: revision,
          identityKey: signedIdentity.publicKeyRaw };
      },
      send: (request, generation) => alive() && generation === mc.client.structuredChatGeneration &&
        mc.client.send(request),
    }, syncState);
    mc.fileDownloadSave = new FileDownloadSave();
    mc.relayFileDownloads = new RelayFileDownloads({
      context: () => {
        const generation = mc.client.structuredChatGeneration;
        if (!alive() || isNative() || usesNativeIdentity() || 'kind' in signedIdentity ||
          mc.status !== 'connected' || !generation) return null;
        return { connection: mc, generation, identityRevision: revision,
          identityKey: signedIdentity.publicKeyRaw };
      },
      proof: (sessionId) => mc.relayChatSessions?.get(sessionId)?.attachment,
      proofs: () => [...mc.relayChatSessions ?? []].map(([id, value]) => [id, value.attachment] as const),
      webSocketUrl: pin.relayUrl,
      send: (request, generation) => alive() && generation === mc.client.structuredChatGeneration &&
        mc.client.send(request),
    }, () => {
      mc.fileDownloadSaveMessage = null;
      if (mc.fileDownloadController?.state.phase !== 'ready') mc.fileDownloadSave?.clear();
      syncState();
    });
    mc.fileDownloadController = mc.relayFileDownloads.controller;
    connectionsMapRef.current.set(connectionId, mc);
    if (signal && typeof tokenOrPin === 'string') {
      const cancel = () => {
        cancelNativeAttempt();
        mc.relayCancel?.();
        mc.relayBrowserLinks?.dispose();
        disposeFileDownload(mc);
        mc.chatMedia?.dispose();
        mediaStore.detachClient(connectionId);
        mc.relayRequests?.closed(); mc.client.disconnect();
        void first?.close(); first = null; tokenOrPin = pin;
        if (connectionsMapRef.current.get(connectionId) === mc) connectionsMapRef.current.delete(connectionId);
        syncState();
      };
      mc.relayCancel = () => { signal.removeEventListener('abort', cancel); mc.relayCancel = undefined; };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) { cancel(); throw new Error('Pairing canceled.'); }
    }
    void (mc.client as RelayTransport).connect(); syncState(); return connectionId;
  }, [clientId, clientVersion, createMessageHandler, sendHello, syncState]);

  const requestSessionAttach = useCallback((connectionId: ConnectionId, sessionId: string): boolean => {
    const mc = connectionsMapRef.current.get(connectionId);
    if (!mc || mc.mode !== 'relay') return false;
    mc.relayResumeSessionId = sessionId;
    const sent = mc.client.send(createHello(clientId, clientVersion, { resumeSessionId: sessionId,
      deviceId: getOrCreateDeviceId(window.localStorage), clientCapabilities: WEB_CLIENT_CAPABILITIES }));
    syncState();
    return sent;
  }, [clientId, clientVersion, syncState]);
  const listRelayDevices = useCallback((connectionId: ConnectionId) => {
    const requests = connectionsMapRef.current.get(connectionId)?.relayRequests;
    return requests ? requests.devices() : Promise.reject(new Error('Relay connection unavailable.'));
  }, []);
  const revokeRelayDevice = useCallback((connectionId: ConnectionId, fingerprint: string) => {
    const mc = connectionsMapRef.current.get(connectionId);
    const requests = mc?.relayRequests;
    if (mc && identityRef.current?.fingerprint === fingerprint) (mc.client as RelayTransport).suspendResume();
    return requests ? requests.revoke(fingerprint) : Promise.reject(new Error('Relay connection unavailable.'));
  }, []);
  // Secure push subscription for this device on one relay machine (#1200).
  const registerRelayPush = useCallback((connectionId: ConnectionId, registration: SecurePushRegistration) => {
    const requests = connectionsMapRef.current.get(connectionId)?.relayRequests;
    return requests ? requests.registerPush(registration) : Promise.reject(new Error('Relay connection unavailable.'));
  }, []);
  const unregisterRelayPush = useCallback((connectionId: ConnectionId) => {
    const requests = connectionsMapRef.current.get(connectionId)?.relayRequests;
    return requests ? requests.unregisterPush() : Promise.reject(new Error('Relay connection unavailable.'));
  }, []);

  // Retry a connection that gave up ('unreachable'/'error'/'disconnected') by
  // re-running port discovery against its host. Ignored while a connection is
  // live or already (re)connecting, so a stray tap can't disrupt it. (#435)
  const reconnect = useCallback(
    (connectionId: ConnectionId) => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc) return;
      if (
        mc.status === 'connected' ||
        mc.status === 'connecting' ||
        mc.status === 'authenticating' ||
        mc.status === 'reconnecting'
      ) {
        return;
      }
      if (mc.mode === 'relay' && mc.relayPin) {
        void connectRelay(mc.relayPin).catch(error => { mc.error = error instanceof Error ? error : new Error('Relay reconnect failed.'); syncState(); });
      }
      else void escalateReconnect(mc);
    },
    [connectRelay, escalateReconnect, syncState],
  );

  /** Explicit recovery of uncertain chat, including an otherwise healthy socket. */
  const reconnectChat = useCallback((connectionId: ConnectionId) => {
    const mc = connectionsMapRef.current.get(connectionId);
    if (!mc || !(mc.structuredChatController?.needsReconnect || mc.composer?.needsReconnect) ||
      mc.status === 'connecting' || mc.status === 'authenticating' || mc.status === 'reconnecting') return;
    mc.structuredChatController?.disconnect();
    mc.composer?.disconnect();
    mc.relayRequests?.closed();
    mc.client.forceReconnect();
  }, []);

  // Disconnect a specific connection
  const disconnect = useCallback(
    (connectionId: ConnectionId) => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc) return;
      mc.imageUploadController?.dispose(); mc?.structuredChatController?.dispose(); mc.composer?.dispose(); mc.browserLinkController?.dispose(); mc.relayBrowserLinks?.dispose(); disposeFileDownload(mc); mc.chatMedia?.dispose();
      mc.relayCancel?.();
      mc.relayRequests?.closed();
      mc.client.disconnect();
      connectionsMapRef.current.delete(connectionId);
      // Free the stagger slot (#685) so a later connection can reuse it.
      usedStaggerSlotsRef.current.delete(mc.staggerSlot);
      previews.forgetConnection(connectionId);
      mediaStore.detachClient(connectionId);
      syncState();
    },
    [previews, mediaStore, syncState],
  );

  // Disconnect all
  const disconnectAll = useCallback(() => {
    for (const mc of connectionsMapRef.current.values()) {
      mc.imageUploadController?.dispose(); mc?.structuredChatController?.dispose(); mc.composer?.dispose(); mc.browserLinkController?.dispose(); mc.relayBrowserLinks?.dispose(); disposeFileDownload(mc); mc.chatMedia?.dispose();
      mc.relayCancel?.();
      mc.relayRequests?.closed();
      mc.client.disconnect();
    }
    connectionsMapRef.current.clear();
    usedStaggerSlotsRef.current.clear();
    previews.clear();
    mediaStore.detachAll();
    syncState();
  }, [previews, mediaStore, syncState]);

  const sendToConnection = useCallback(
    (connectionId: ConnectionId, message: ProtocolMessage): boolean => {
      const mc = getMc(connectionId);
      if (!mc) {
        console.warn(
          `[ConnectionManager] Cannot send ${message.type}: connection "${connectionId}" not found`,
        );
        return false;
      }
      if (message.type === 'answer') {
        const release = mc.chatMedia?.beginPriority();
        if (release) {
          const map = (mc.priorityReleases ??= new Map());
          map.set(message.id, release);
          map.set(message.questionId, release);
        }
      } else if (message.type === 'user_input') {
        mc.chatMedia?.yieldPriority(100);
      }
      if (mc.mode === 'relay' && message.type === 'answer') {
        const ok = mc.relayRequests?.answer(message) ?? false;
        if (!ok) releasePriority(mc, message.id, message.questionId);
        return ok;
      }
      if (mc.mode === 'relay') {
        mc.relayBrowserLinks?.beforeSend(message);
        mc.relayFileDownloads?.beforeSend(message);
      }
      const sent = mc.client.send(message);
      if (!sent && message.type === 'answer') {
        releasePriority(mc, message.id, message.questionId);
      }
      if (sent && message.type === 'kill_session_request' &&
        message.sessionId === mc.sessionId && mc.browserAttachment) {
        const pending = mc.browserStopRequests ??= new Map();
        if (!pending.has(message.id) && pending.size >= 8) {
          // No eviction can forget an effectful stop while leaving URLs available.
          pending.clear();
          mc.browserStopSaturatedSession = message.sessionId;
          mc.browserAttachment = undefined;
          mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
          syncState();
        } else {
          pending.set(message.id, { sessionId: message.sessionId, attachment: mc.browserAttachment });
        }
      }
      if (sent && message.type === 'kill_session_request')
        stopsRef.current.set(message.id, message.sessionId);
      if (
        sent &&
        message.type === 'kill_session_request' &&
        message.sessionId === mc.imageUploadSessionId
      ) {
        mc.imageStopRequest = { id: message.id, sessionId: message.sessionId };
      }
      return sent;
    },
    [getMc, syncState],
  );

  const sendInput = useCallback(
    (
      connectionId: ConnectionId,
      sessionId: UUID,
      content: string,
      claudeSessionId?: UUID,
      id?: UUID,
      session?: ComposerSession,
    ): boolean => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc || !canSendTypedInputWithConnection(toConnectionState(mc), sessionId, session)) {
        return false;
      }
      return sendToConnection(
        connectionId,
        createUserInput(sessionId, content, undefined, claudeSessionId, id),
      );
    },
    [sendToConnection],
  );

  // Send a bare Esc keystroke (raw, no Enter) to the session's PTY — the
  // persistent escape: interrupts Claude's running work AND cancels/escapes an
  // on-screen prompt, available any time (not tied to a question card).
  const sendEscape = useCallback(
    (connectionId: ConnectionId, sessionId: UUID, claudeSessionId?: UUID): boolean => {
      return sendToConnection(
        connectionId,
        createUserInput(sessionId, '\x1b', true, claudeSessionId),
      );
    },
    [sendToConnection],
  );

  const sendAnswer = useCallback(
    (
      connectionId: ConnectionId,
      sessionId: UUID,
      questionId: UUID,
      answer: string,
      claudeSessionId?: UUID,
    ): boolean => {
      return sendToConnection(
        connectionId,
        createAnswer(sessionId, questionId, answer, claudeSessionId),
      );
    },
    [sendToConnection],
  );

  // #627: a structured AskUserQuestion answer (per-sub-question selections).
  // Since #1127 the daemon validates it and answers through the held hook;
  // an older daemon drove the interactive TUI instead.
  const sendAuqAnswer = useCallback(
    (
      connectionId: ConnectionId,
      sessionId: UUID,
      questionId: UUID,
      selections: readonly AnswerSelection[],
      claudeSessionId?: UUID,
    ): boolean => {
      return sendToConnection(
        connectionId,
        createAuqAnswer(sessionId, questionId, selections, claudeSessionId),
      );
    },
    [sendToConnection],
  );

  // #627: cancel the active prompt, the universal unstick. A held card is
  // cancelled through its hook (#1127); any other prompt gets Esc.
  const sendCancelQuestion = useCallback(
    (
      connectionId: ConnectionId,
      sessionId: UUID,
      questionId: UUID,
      claudeSessionId?: UUID,
    ): boolean => {
      return sendToConnection(
        connectionId,
        createCancelQuestion(sessionId, questionId, claudeSessionId),
      );
    },
    [sendToConnection],
  );

  const sendMessage = useCallback(
    (connectionId: ConnectionId, message: ProtocolMessage): boolean => {
      return sendToConnection(connectionId, message);
    },
    [sendToConnection],
  );

  const submitStructuredChat = useCallback((
    connectionId: ConnectionId,
    session: ComposerSession,
    content: string,
    id: UUID,
  ): ChatSubmitHandoff => {
    const mc = connectionsMapRef.current.get(connectionId);
    if (!mc?.structuredChatController) {
      const outcome = { outcome: 'refused', code: 'unsupported' } as const;
      return { started: false, outcome, reason: chatSubmissionLabel(outcome) };
    }
    const release = mc.chatMedia?.beginPriority();
    const handoff = submitStructuredChatWithConnection(
      toConnectionState(mc),
      mc.structuredChatController,
      session,
      content,
      id,
    );
    syncState();
    if (handoff.started) {
      void handoff.result.finally(() => {
        release?.();
        syncState();
      });
    } else {
      release?.();
    }
    return handoff;
  }, [syncState]);

  const submitComposer = useCallback((
    connectionId: ConnectionId,
    session: ComposerSession,
    content: string,
    id: UUID,
    report: (outcome: ComposerOutcome, taken: TakenImages) => void,
    model?: Parameters<UnifiedComposerController['begin']>[5],
  ): ComposerHandoff => {
    const mc = connectionsMapRef.current.get(connectionId);
    if (!mc?.composer) return { started: false, code: 'unavailable', message: 'Not connected.' };
    const readiness = projectComposerReadiness(session, toConnectionState(mc));
    if (readiness.path !== 'unified' || readiness.status !== 'ready')
      return {
        started: false,
        code: 'unavailable',
        message: 'message' in readiness ? readiness.message : 'Not connected.',
      };
    const taken = images.take(connectionId, session.id, id);
    if (!taken)
      return {
        started: false,
        code: 'attachment_unavailable',
        message: 'Wait until every image is uploaded, or remove it. Your message was not sent.',
      };
    const release = mc.chatMedia?.beginPriority();
    const bound = mc.composerRoutes.get(session.id)?.binding.harnessSessionId != null;
    const handoff = mc.composer.begin(session.id, content, taken.artifactIds, (outcome) => {
      release?.();
      // The session is in a conversation that this client does not know yet. A row names it.
      if ((outcome.outcome === 'refused' && outcome.code === 'binding_changed') ||
        (outcome.outcome === 'accepted' && !bound))
        sendToConnection(connectionId, createSessionListRequest(true));
      syncState();
      report(outcome, taken);
    }, id, model);
    if (!handoff.started) {
      release?.();
      taken.giveBack(false);
    }
    syncState();
    return handoff;
  }, [images, sendToConnection, syncState]);

  const clearComputerDraft = useCallback((id: ConnectionId, sessionId: string) =>
    connectionsMapRef.current.get(id)?.composer?.clearAction(sessionId), []);

  const requestBulletExpand = useCallback(
    (connectionId: ConnectionId, sessionId: UUID, bulletId: number): boolean => {
      return sendToConnection(connectionId, createBulletExpandRequest(sessionId, bulletId));
    },
    [sendToConnection],
  );

  const requestSessionList = useCallback(
    (connectionId: ConnectionId, includeExternal?: boolean): boolean => {
      return sendToConnection(connectionId, createSessionListRequest(includeExternal));
    },
    [sendToConnection],
  );

  const requestTranscriptLoad = useCallback(
    (connectionId: ConnectionId, sessionId: string): boolean => {
      const request = createTranscriptLoadRequest(sessionId);
      connectionsMapRef.current
        .get(connectionId)
        ?.chatMedia?.noteTranscriptLoad(sessionId, request.id);
      return sendToConnection(connectionId, request);
    },
    [sendToConnection],
  );
  retryTranscriptLoadRef.current = requestTranscriptLoad;

  const requestNewSession = useCallback(
    (
      connectionId: ConnectionId,
      directory?: string,
      options?: NewSessionOptions,
    ): UUID | null => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc) return null;
      return sendNewSessionRequest(
        mc,
        (message) => sendToConnection(connectionId, message),
        directory,
        options,
      );
    },
    [sendToConnection],
  );

  const requestSessionProfiles = useCallback(
    (connectionId: ConnectionId, directory?: string): UUID | null => {
      const mc = connectionsMapRef.current.get(connectionId);
      if (!mc) return null;
      return sendSessionProfilesRequest(
        mc,
        (message) => sendToConnection(connectionId, message),
        directory,
      );
    },
    [sendToConnection],
  );

  const requestResumeSession = useCallback(
    (connectionId: ConnectionId, sessionId: string): boolean => {
      return sendToConnection(connectionId, createResumeSessionRequest(sessionId));
    },
    [sendToConnection],
  );

  const requestSessionHistory = useCallback(
    (connectionId: ConnectionId, limit?: number): boolean => {
      return sendToConnection(connectionId, createSessionHistoryRequest(limit));
    },
    [sendToConnection],
  );

  // Provide identity for connections waiting on passphrase, and seed the
  // identity ref synchronously for any future auto-connect (#257).
  //
  // After the user unlocks once, ALL connections with a pending challenge
  // get signed silently — including sibling daemons we auto-discovered or
  // restored from localStorage on launch. Without this, the modal would
  // re-prompt for every sibling port even though the same identity unlocks
  // all of them. The pre-flight modal path also calls this with no pending
  // connection (empty connectionId) so the WebSocket opened just after gets
  // a populated identity ref before the daemon's challenge arrives.
  const provideIdentity = useCallback(
    (connectionId: ConnectionId, identity: ClientSigningIdentity) => {
      // Invalidate synchronously: the prop effect runs after this setter and
      // otherwise sees the replacement as already current (#873).
      for (const mc of connectionsMapRef.current.values()) {
        mc.imageUploadAuthenticated = false;
        mc.browserStopRequests?.clear();
        mc.browserStopSaturatedSession = undefined;
        mc.imageUploadController?.disconnect(); mc?.structuredChatController?.disconnect(); mc.browserLinkController?.disconnect(); mc.relayBrowserLinks?.disconnect(); invalidateFileDownload(mc);
      }
      if (identityRef.current?.publicKeyRaw !== identity.publicKeyRaw) {
        if (identityRef.current) {
          previews.clear();
          mediaStore.clear();
        }
        for (const mc of connectionsMapRef.current.values()) {
          mc.approval.reset();
          mc.authAttempt = null;
          if (mc.signedWith !== identity.publicKeyRaw) retireIdentity(mc, true);
        }
      }
      identityRef.current = identity;

      const pending = collectPendingChallengeConnections(connectionsMapRef.current.values());
      if (pending.length === 0) {
        // No-op when called as a pre-flight seed (empty connectionId).
        // Warn only if a real connectionId was passed, since that means
        // the caller expected a pending challenge and there was none.
        if (connectionId) {
          console.warn(
            `[ConnectionManager] No pending auth challenge for "${connectionId}" or any sibling`,
          );
        }
        syncState();
        return;
      }

      for (const mc of pending) {
        // Type guard already established by collectPendingChallengeConnections
        const pendingChallenge = mc.pendingChallenge;
        if (!pendingChallenge) continue;
        const challenge = pendingChallenge.challenge;
        mc.needsPassphrase = false;
        handleAuthChallenge(mc, challenge, pendingChallenge.serverFingerprint, pendingChallenge.serverPublicKey, pendingChallenge.answerEncryptionKey)
          .catch((err) => {
            mc.error = new Error(`Auth failed: ${errorToString(err)}`);
            mc.client.disconnect();
            syncState();
          });
      }
      syncState();
    },
    [handleAuthChallenge, syncState],
  );

  // Get hello_ack session ID directly from mutable state (avoids React state timing issues)
  const getSessionId = useCallback(
    (connectionId: ConnectionId): string | null => {
      return getMc(connectionId)?.sessionId ?? null;
    },
    [getMc],
  );

  const uploadImage = useCallback(
    async (connectionId: ConnectionId, sessionId: UUID, file: File): Promise<void> => {
      const mc = getMc(connectionId);
      if (
        !mc ||
        mc.mode !== 'direct' ||
        mc.sessionId !== sessionId ||
        connectionsMapRef.current.get(connectionId) !== mc
      ) {
        return;
      }
      mc.imageUploadSessionId = sessionId;
      syncState();
      await mc.imageUploadController?.upload(file);
    },
    [getMc, syncState],
  );

  const cancelImageUpload = useCallback(
    async (connectionId: ConnectionId, sessionId: UUID): Promise<void> => {
      const mc = getMc(connectionId);
      if (!mc || mc.sessionId !== sessionId || !legacyImageUpload(mc)) return;
      await mc.imageUploadController?.cancel();
    },
    [getMc],
  );

  const routeComposerImages = useCallback(
    (connectionId: ConnectionId, sessionId: UUID) => images.route(connectionId, sessionId),
    [images],
  );

  const loadSentImages = useCallback((requestId: string) => previews.load(requestId), [previews]);
  const forgetSentImages = useCallback(
    (gone: { readonly requestId: string } | { readonly sessionId: string }) =>
      'requestId' in gone
        ? previews.forgetMessage(gone.requestId)
        : previews.forgetSession(gone.sessionId),
    [previews],
  );
  const getChatMediaItem = useCallback(
    (sessionId: string, ref: string) => mediaStore.getItem(sessionId, ref),
    [mediaStore],
  );
  const subscribeChatMediaItem = useCallback(
    (sessionId: string, ref: string, listener: () => void) =>
      mediaStore.subscribeItem(sessionId, ref, listener),
    [mediaStore],
  );
  const setChatMediaVisible = useCallback(
    (sessionId: string, ref: string, visible: boolean) =>
      mediaStore.setVisible(sessionId, ref, visible),
    [mediaStore],
  );
  const setChatMediaDialogOpen = useCallback(
    (sessionId: string, ref: string | null) => mediaStore.setDialogOpen(sessionId, ref),
    [mediaStore],
  );
  const loadChatMedia = useCallback(
    (sessionId: string, ref: string) => mediaStore.loadNow(sessionId, ref),
    [mediaStore],
  );
  const retryChatMedia = useCallback(
    (sessionId: string, ref: string) => mediaStore.loadNow(sessionId, ref, { retry: true }),
    [mediaStore],
  );
  const loadOlderChatMedia = useCallback(
    (sessionId: string) => mediaStore.loadOlder(sessionId),
    [mediaStore],
  );
  const enterChatMediaSession = useCallback(
    (sessionId: string) => mediaStore.enterSession(sessionId),
    [mediaStore],
  );
  const leaveChatMediaSession = useCallback(
    (sessionId: string) => mediaStore.leaveSession(sessionId),
    [mediaStore],
  );
  const clearChatMediaMessages = useCallback(
    (sessionId: string) => mediaStore.clearShownItems(sessionId),
    [mediaStore],
  );
  const forgetChatMediaSession = useCallback(
    (sessionId: string) => mediaStore.forgetSession(sessionId),
    [mediaStore],
  );

  const takeImageDraftForSend = useCallback(
    (connectionId: ConnectionId, sessionId: UUID, messageId: UUID): boolean => {
      const mc = getMc(connectionId);
      return (
        !!mc &&
        mc.mode === 'direct' &&
        mc.sessionId === sessionId &&
        mc.imageUploadSessionId === sessionId &&
        connectionsMapRef.current.get(connectionId) === mc &&
        !!mc.imageUploadController?.takeImageDraftForSend(messageId)
      );
    },
    [getMc],
  );

  const addImageToDraft = useCallback(
    (connectionId: ConnectionId, sessionId: UUID): void => {
      const mc = getMc(connectionId);
      if (
        !mc ||
        mc.mode !== 'direct' ||
        mc.sessionId !== sessionId ||
        mc.imageUploadSessionId !== sessionId ||
        connectionsMapRef.current.get(connectionId) !== mc
      ) return;
      mc.imageUploadController?.addToDraft();
    },
    [getMc],
  );

  const dismissImageUpload = useCallback(
    (connectionId: ConnectionId, sessionId: UUID, abandonDraft = false): void => {
      const mc = getMc(connectionId);
      if (
        !mc ||
        mc.imageUploadSessionId !== sessionId ||
        connectionsMapRef.current.get(connectionId) !== mc
      ) {
        return;
      }
      mc.imageUploadController?.dismiss(abandonDraft);
    },
    [getMc],
  );

  // Derived: passphrase state (from React state, not mutable ref)
  const passphraseConnection = connectionsState.find((c) => c.needsPassphrase);
  const needsPassphrase = passphraseConnection != null;
  const passphraseConnectionId = passphraseConnection?.connectionId ?? null;
  const passphraseServerFingerprint = passphraseConnection?.serverFingerprint ?? null;

  // Force reconnect on network change or app resume (iOS, main.tsx). Before
  // #664 this unconditionally force-closed EVERY connected/authenticating
  // connection at once: with ~5 daemons, foregrounding the phone guaranteed a
  // full simultaneous reconnect cycle even when every socket was still
  // perfectly healthy. planForceReconnect (#664) decides per-connection
  // whether a reconnect is even needed, and staggers the ones that are.
  useEffect(() => {
    const handleForceReconnect = () => {
      const mcs: ManagedConnection[] = [];
      const candidates: ForceReconnectCandidate<ConnectionId>[] = [];
      for (const mc of connectionsMapRef.current.values()) {
        if (mc.status !== 'connected' && mc.status !== 'authenticating') continue;
        mcs.push(mc);
        candidates.push({
          connectionId: mc.connectionId,
          isOpen: mc.client.isTransportOpen,
          isHealthy: mc.client.isHealthy,
        });
      }
      if (candidates.length === 0) return;

      const plan = planForceReconnect(candidates, {
        staggerStepMs: CONNECTION_STAGGER_STEP_MS,
        staggerJitterMs: FORCE_RECONNECT_STAGGER_JITTER_MS,
      });
      const byId = new Map(mcs.map((mc) => [mc.connectionId, mc]));

      for (const decision of plan) {
        if (!decision.shouldReconnect) continue;
        const mc = byId.get(decision.connectionId);
        if (!mc) continue;

        if (decision.delayMs <= 0) {
          mc.client.forceReconnect();
          continue;
        }
        setTimeout(() => {
          // Re-check both connection identity (it may have been replaced or
          // torn down during the delay) and current health (isHealthy already
          // implies the transport is open) -- a connection that self-healed
          // during its stagger delay (e.g. its own heartbeat probe finally
          // got a reply) should be left alone, not torn down anyway.
          if (connectionsMapRef.current.get(decision.connectionId) === mc && !mc.client.isHealthy) {
            mc.client.forceReconnect();
          }
        }, decision.delayMs);
      }
    };
    document.addEventListener('app-force-reconnect', handleForceReconnect);
    return () => document.removeEventListener('app-force-reconnect', handleForceReconnect);
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      for (const mc of connectionsMapRef.current.values()) {
        mc.imageUploadController?.dispose(); mc?.structuredChatController?.dispose(); mc.composer?.dispose(); mc.browserLinkController?.dispose(); mc.relayBrowserLinks?.dispose(); disposeFileDownload(mc); mc.chatMedia?.dispose();
        mc.relayCancel?.();
        mc.relayRequests?.closed();
        mc.client.disconnect();
      }
      connectionsMapRef.current.clear();
      usedStaggerSlotsRef.current.clear();
      images.dispose();
      previews.clear();
      mediaStore.detachAll();
    };
  }, [images, previews, mediaStore]);

  return {
    connections: connectionsState,
    connectDirect,
    connectRelay,
    requestSessionAttach,
    listRelayDevices,
    revokeRelayDevice,
    registerRelayPush,
    unregisterRelayPush,
    disconnect,
    reconnect,
    reconnectChat,
    disconnectAll,
    sendInput,
    sendEscape,
    sendAnswer,
    sendAuqAnswer,
    sendCancelQuestion,
    sendMessage,
    sessionActionScope: (id, sessionId) => getMc(id)?.composerRoutes.get(sessionId)?.actionScope,
    sendSessionAction: (id: ConnectionId, attachment: object, message: ProtocolMessage) => {
      if (
        message.type !== 'compact_request' &&
        message.type !== 'handoff_brief_request' &&
        message.type !== 'session_controls_update_request'
      )
        return false;
      const mc = getMc(id);
      const route = mc?.composerRoutes.get(message.sessionId);
      if (route?.actionScope !== attachment) return false;
      if (message.type === 'compact_request' && !route.compact) return false;
      if (message.type === 'handoff_brief_request' && !route.brief) return false;
      if (message.type === 'session_controls_update_request' && !route.controlsUpdate) return false;
      return sendToConnection(id, message);
    },
    downloadFile: (id, sessionId, relativePath) => {
      const mc = connectionsMapRef.current.get(id);
      if (!mc || (mc.mode === 'direct' && mc.sessionId !== sessionId)) return;
      if (mc.mode === 'relay') {
        if (!mc.relayFileDownloads?.availableSessions.includes(sessionId)) return;
        if (mc.relayFileDownloads.start(sessionId, relativePath)) {
          mc.fileDownloadSave?.clear();
          mc.fileDownloadSessionId = sessionId;
          syncState();
        }
        return;
      }
      if (!mc.fileDownloadController?.canDownload) return;
      mc.fileDownloadSave?.clear();
      mc.fileDownloadSessionId = sessionId;
      mc.fileDownloadController.start(relativePath);
    },
    cancelFileDownload: (id, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (!mc || mc.fileDownloadSessionId !== sessionId) return;
      mc.fileDownloadSave?.clear();
      mc.fileDownloadController?.cancel();
    },
    dismissFileDownload: (id, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (!mc || mc.fileDownloadSessionId !== sessionId) return;
      mc.fileDownloadSave?.clear();
      mc.fileDownloadController?.dismiss();
    },
    saveDownloadedFile: (id, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (!mc || (mc.mode === 'direct' && mc.sessionId !== sessionId) || mc.fileDownloadSessionId !== sessionId ||
        !mc.fileDownloadController || !mc.fileDownloadSave) return;
      mc.fileDownloadSaveMessage = mc.fileDownloadSave.request(mc.fileDownloadController)
        ? 'Download requested. Check your browser’s downloads.'
        : 'The browser download could not be requested. Check the connection and try Save again.';
      syncState();
    },
    releaseFileDownloadSave: (id) => connectionsMapRef.current.get(id)?.fileDownloadSave?.clear(),
    receiveBrowserLinks: (id, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (mc?.mode === 'relay') { if (sessionId) mc.relayBrowserLinks?.receiveHere(sessionId); }
      else mc?.browserLinkController?.receiveHere();
    },
    stopBrowserLinks: (id, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (mc?.mode === 'relay') { if (sessionId) mc.relayBrowserLinks?.stop(sessionId); }
      else mc?.browserLinkController?.stop();
    },
    openBrowserLink: (id, candidateId, sessionId) => {
      const mc = connectionsMapRef.current.get(id);
      if (mc?.mode === 'relay') { if (sessionId) mc.relayBrowserLinks?.open(sessionId, candidateId); }
      else mc?.browserLinkController?.open(candidateId);
    },
    submitStructuredChat,
    composerImages,
    canAddComposerImage: (id, sessionId) => images.canAdd(id, sessionId),
    addComposerImage: (id, sessionId, file) => images.add(id, sessionId, file),
    removeComposerImage: (sessionId, imageId) => images.remove(sessionId, imageId),
    routeComposerImages,
    sentImages,
    loadSentImages,
    forgetSentImages,
    chatMedia,
    getChatMediaItem,
    subscribeChatMediaItem,
    setChatMediaVisible,
    setChatMediaDialogOpen,
    loadChatMedia,
    retryChatMedia,
    loadOlderChatMedia,
    enterChatMediaSession,
    leaveChatMediaSession,
    clearChatMediaMessages,
    forgetChatMediaSession,
    submitComposer,
    clearComputerDraft,
    requestBulletExpand,
    requestSessionList,
    requestTranscriptLoad,
    requestNewSession,
    requestSessionProfiles,
    requestResumeSession,
    requestSessionHistory,
    provideIdentity,
    getSessionId,
    uploadImage,
    cancelImageUpload,
    dismissImageUpload,
    addImageToDraft,
    takeImageDraftForSend,
    getOwnFingerprint: () => identityRef.current?.fingerprint ?? null,
    getConnectionMode: connectionId => connectionsMapRef.current.get(connectionId)?.mode ?? null,
    getDirectConnectionUrl: connectionId => {
      const connection = connectionsMapRef.current.get(connectionId);
      return connection?.mode === 'direct' && connection.status === 'connected'
        ? connection.url : null;
    },
    needsPassphrase,
    passphraseConnectionId,
    passphraseServerFingerprint,
  };
}
