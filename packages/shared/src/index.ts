/**
 * @remi/shared - Shared types and utilities for Remi
 *
 * This package contains:
 * - Core types (Message, Session, Question, etc.)
 * - Protocol messages and serialization
 * - Utility functions
 *
 * Used by both daemon and client packages.
 */

// Types
export type {
  UUID,
  Timestamp,
  MessageState,
  MessageSender,
  AgentStatus,
  AutoApproveState,
  RemiStatus,
  Message,
  BulletType,
  Bullet,
  StructuredMessage,
  Acknowledgment,
  Question,
  QuestionOption,
  QuestionSource,
  QuestionStep,
  Session,
  ConnectionInfo,
  Result,
  SessionSource,
  DiscoverableSessionStatus,
  DiscoverableSession,
  ProfileLimitWait,
  SessionProfileRef,
  MachineDescriptor,
  SessionGitWorkspace,
} from './types.ts';

export { ok, err, isOk, isErr, MAIN_AGENT_ID } from './types.ts';

// Permission/question defaults shared by daemon and client (#396)
export {
  DEFAULT_PERMISSION_LABELS,
  QUESTION_DEDUP_WINDOW_MS,
} from './permission-defaults.ts';

// Daemon loopback port range — single source of truth for daemon + client (#435)
export { DAEMON_BASE_PORT, DAEMON_PORT_RANGE } from './daemon-ports.ts';

// Harness identity and the cross-harness decision vocabulary (#1162, ADR 0032)
export type {
  HarnessId,
  SessionChatMode,
  SessionIdentity,
  AnswerPath,
  LocalRender,
  ResolvedBy,
  Decision,
} from './harness.ts';
export {
  HARNESS_IDS,
  DEFAULT_HARNESS,
  isHarnessId,
  SESSION_CHAT_MODES,
  isSessionChatMode,
  legacySessionChatMode,
  identityFromClaudeId,
} from './harness.ts';

// Protocol
export type {
  ProtocolMessage,
  ProtocolMessageMap,
  MessageOf,
  ClientToDaemonType,
  HelloMessage,
  HelloAckMessage,
  TerminalUnavailable,
  AgentOutputMessage,
  StructuredAgentOutputMessage,
  UserInputMessage,
  AckMessage,
  UserInputResultMessage,
  UserInputResultOutcome,
  CompactRequestMessage,
  CompactResultMessage,
  CompactResultOutcome,
  CompactResultCode,
  SubagentSessionStateMessage,
  SubagentControlAction,
  SubagentControlRequestMessage,
  SubagentControlOutcome,
  SubagentControlResultMessage,
  SubagentAttentionReason,
  SubagentAttentionMessage,
  CreateCompactResultOptions,
  EditMessage,
  QuestionMessage,
  AnswerMessage,
  NativeAnswerMessage,
  AnswerSelection,
  AnswerExtras,
  SessionUpdateMessage,
  PingMessage,
  PongMessage,
  ErrorMessage,
  StaleSessionErrorDetails,
  PromptWaitingErrorDetails,
  InputNotDeliveredErrorDetails,
  ReplayBatchMessage,
  BulletExpandRequestMessage,
  BulletExpandResponseMessage,
  SessionListRequestMessage,
  RecentRepositoriesRequestMessage,
  RecentRepositoriesResponseMessage,
  SessionProfilesRequestMessage,
  SessionProfilesResponseMessage,
  ProfileLoginState,
  ProfileLoginSource,
  ProfileLoginReason,
  ProfileStatusHarness,
  ProfileStatusEntry,
  ProfileStatusRefusal,
  ProfileStatusRequestMessage,
  SessionChoicesRequestMessage,
  SessionChoicesResponseMessage,
  SessionControlsUpdateRequestMessage,
  SessionControlsUpdateResultMessage,
  CreateSessionControlsUpdateRequestOptions,
  CreateSessionControlsUpdateResultOptions,
  ProfileCheckRequestMessage,
  ProfileStatusResponseMessage,
  ProfileSettingsHarness,
  ProfileSettingsClaudeRules,
  ProfileSettingsCodexRules,
  ProfileSettingsRules,
  ProfileSettingsRulesError,
  ProfileSettingsRequestMessage,
  ProfileSettingsResponseMessage,
  ProfileGuideAction,
  ProfileGuideStep,
  ProfileGuideRefusal,
  ProfileGuideRequestMessage,
  ProfileGuideResponseMessage,
  ProfileUsageOutcome,
  ProfileUsageRequestMessage,
  ProfileUsageRefreshRequestMessage,
  ProfileUsageResponseMessage,
  ProfileUsageRow,
  ProfileUsageUpdateMessage,
  ProfileUsageWindow,
  RecentRepository,
  SessionListResponseMessage,
  TranscriptContentMessage,
  TranscriptContentBlock,
  TranscriptLoadRequestMessage,
  TranscriptLoadCompleteMessage,
  TranscriptUsage,
  CreateSessionRequestMessage,
  WorkspaceRequest,
  SessionWorkspace,
  CreateSessionResponseMessage,
  TerminalResizeMessage,
  AuthChallengeMessage,
  AuthResponseMessage,
  AuthResultMessage,
  KillSessionRequestMessage,
  KillSessionResponseMessage,
  RawPtyOutputMessage,
  RecentDirectory,
  SessionHistoryRequestMessage,
  SessionHistoryResponseMessage,
  ResumeSessionRequestMessage,
  ResumeSessionResponseMessage,
  DetachSessionMessage,
  DetachSessionAckMessage,
  PushPreferences,
  RegisterDeviceTokenMessage,
  UnregisterDeviceTokenMessage,
  DaemonUpdateAvailableMessage,
  HubStatusMessage,
  HubKeepAwakeStatus,
  KeepAwakeLevel1State,
  ConfigAppliedChange,
  ConfigChange,
  ConfigFileErrorCode,
  ConfigFileState,
  ConfigProblem,
  ConfigReadErrorCode,
  ConfigReadFailure,
  ConfigReadRequestMessage,
  ConfigReadResponseMessage,
  ConfigReadSuccess,
  ConfigSetting,
  ConfigWriteErrorCode,
  ConfigWriteFailure,
  ConfigWriteRequestMessage,
  ConfigWriteResponseMessage,
  ConfigWriteSuccess,
  HubPendingQuestion,
  HubAutostartState,
  SessionRotatedMessage,
  SessionViewsMessage,
  SessionViewMeta,
  QuestionResolvedMessage,
  RemiStatusMessage,
  QuestionSnapshotMessage,
  CreateHelloAckOptions,
  CreateHelloOptions,
} from './protocol.ts';

export {
  generateId,
  now,
  serialize,
  deserialize,
  MESSAGE_DIRECTION,
  createHello,
  createHelloAck,
  createAgentOutput,
  createStructuredAgentOutput,
  createUserInput,
  createAck,
  createUserInputResult,
  hasUniqueRootType,
  sanitizeClientCapabilities,
  forSessionControlsClient,
  createSessionChoicesRequest,
  createSessionChoicesResponse,
  createSessionControlsUpdateRequest,
  createSessionControlsUpdateResult,
  MAX_CLIENT_CAPABILITIES,
  MAX_CLIENT_CAPABILITY_LENGTH,
  COMPACT_RESULT_OUTCOMES,
  COMPACT_RESULT_CODES,
  MAX_COMPACT_INSTRUCTIONS_LENGTH,
  createCompactRequest,
  createCompactResult,
  SUBAGENT_CONTROL_ACTIONS,
  SUBAGENT_CONTROL_OUTCOMES,
  SUBAGENT_ATTENTION_REASONS,
  createSubagentSessionState,
  createSubagentControlRequest,
  createSubagentControlResult,
  createSubagentAttention,
  createEdit,
  createPing,
  createPong,
  createError,
  createPromptWaitingError,
  PROMPT_WAITING_ERROR_CODE,
  PROMPT_WAITING_HELD_MESSAGE,
  PROMPT_WAITING_MESSAGE,
  PROMPT_WAITING_TERMINAL_MESSAGE,
  createInputNotDeliveredError,
  INPUT_NOT_DELIVERED_ERROR_CODE,
  INPUT_NOT_DELIVERED_MESSAGE,
  createQuestion,
  createAnswer,
  createAuqAnswer,
  createCancelQuestion,
  createSessionUpdate,
  createReplayBatch,
  createBulletExpandRequest,
  createBulletExpandResponse,
  createSessionListRequest,
  createSessionListResponse,
  createRecentRepositoriesRequest,
  createRecentRepositoriesResponse,
  createSessionProfilesRequest,
  createProfileStatusRequest,
  createProfileCheckRequest,
  createProfileStatusResponse,
  createProfileSettingsRequest,
  createProfileSettingsResponse,
  createProfileGuideRequest,
  createProfileGuideResponse,
  createProfileUsageRequest,
  createProfileUsageRefreshRequest,
  PROFILE_USAGE_OUTCOMES,
  createSessionProfilesResponse,
  createTranscriptContent,
  createTranscriptLoadRequest,
  createTranscriptLoadComplete,
  createCreateSessionRequest,
  createCreateSessionResponse,
  createTerminalResize,
  createAuthChallenge,
  createAuthResponse,
  createAuthResult,
  createKillSessionRequest,
  createKillSessionResponse,
  createRawPtyOutput,
  createSessionHistoryRequest,
  createSessionHistoryResponse,
  createResumeSessionRequest,
  createResumeSessionResponse,
  createDetachSession,
  createDetachSessionAck,
  createRegisterDeviceToken,
  createUnregisterDeviceToken,
  createDaemonUpdateAvailable,
  createHubStatus,
  CONFIG_WIRE_LIMITS,
  CONFIG_WRITE_ERROR_CODES,
  createConfigReadRequest,
  createConfigReadResponse,
  createConfigWriteRequest,
  createConfigWriteResponse,
  decodeConfigRequest,
  isConfigMessageType,
  isValidConfigRequest,
  isValidConfigResponse,
  isValidHubKeepAwake,
  createSessionRotated,
  createSessionViews,
  createQuestionResolved,
  createRemiStatus,
  createQuestionSnapshot,
  isValidMessage,
  MessageIdTracker,
} from './protocol.ts';

// Total-dispatch helpers over the protocol registry (#896)
export type { MessageHandlers } from './dispatch.ts';
export { dispatchMessage, assertNever } from './dispatch.ts';

// Crypto
export type { Base64, Fingerprint, RawKeyPair, ExportedKeyPair, EncryptedData } from './crypto.ts';
// Relay protocol v2 (ADR 0034); namespaced so no name collides with the v1 modules above.
export * as relayV2 from './relay/index.ts';
export {
  PBKDF2_ITERATIONS,
  SALT_SIZE,
  IV_SIZE,
  CHALLENGE_SIZE,
  FINGERPRINT_LENGTH,
  toBase64,
  fromBase64,
  generateKeyPair,
  exportKeyPair,
  importPublicKey,
  importPrivateKey,
  sign,
  verify,
  deriveKeyFromPassphrase,
  encryptPrivateKey,
  decryptPrivateKey,
  fingerprint,
  generateChallenge,
} from './crypto.ts';

// Identity
export type {
  RemiIdentity,
  AuthorizedKey,
  AuthorizedKeysFile,
  UnlockedIdentity,
  KnownHost,
} from './identity.ts';
export {
  isEncrypted,
  createIdentity,
  unlockIdentity,
  rekeyIdentity,
  serializeIdentity,
  deserializeIdentity,
  createAuthorizedKey,
  createAuthorizedKeysFile,
} from './identity.ts';

// Native lock-screen relay bridge (#591 P2)
export type { NativeIdentityRecord } from './native-bridge.ts';
export { deriveNativeIdentity } from './native-bridge.ts';

// Error helpers
export { errorToString } from './error-utils.ts';

// Async helpers
export { sleep } from './async-utils.ts';

// Text a peer controls, made safe to show (#1178, #1211)
export { boundedEscape, escapeUnsafeText, pushProse } from './display-text.ts';
// The pairing link a machine shows as a QR (#1275, ADR 0037)
export type {
  DecodedPairingLink,
  PairingCode,
  PairingCodeError,
  PairingCodeV1,
  PairingCodeV2,
  PairingHostClass,
} from './pairing.ts';
export {
  PAIRING_CODE_VERSION,
  PAIRING_CODE_V2_VERSION,
  PAIRING_CANDIDATE_HOSTS_MAX,
  PAIRING_NAME_MAX_CODE_POINTS,
  PAIRING_LINK_PREFIX,
  PAIRING_NONCE_BYTES,
  PAIRING_TTL_SECONDS,
  decodePairingLink,
  encodePairingLink,
  classifyPairingHost,
  generatePairingNonce,
  isPairingCandidateHost,
  isPairingHost,
  isPairingNonce,
  isPlainPairingText,
  normalizePairingHost,
} from './pairing.ts';
// The protocol version and capabilities on hello_ack (#1237, ADR 0035)
export type { HubSupport, HubSupportAck } from './protocol-version.ts';
export {
  CHAT_ACCEPTANCE_CAPABILITY,
  CONFIG_CAPABILITY,
  KEEP_AWAKE_STATUS_CAPABILITY,
  NATIVE_IMAGE_INGRESS_CAPABILITY,
  SESSION_COMPACTION_CAPABILITY,
  SUBAGENT_BOARD_CAPABILITY,
  hubSupport,
  PROTOCOL_CAPABILITIES,
  PROTOCOL_VERSION,
} from './protocol-version.ts';

// Ed25519 admission defense shared by direct auth and relay (#873).
export { isSmallOrderPublicKey } from './ed25519-public-key.ts';
export * from './relay-messages.ts';

export * from './secure-push-messages.ts';
export * from './notification-host.ts';

// Authenticated direct image staging (#1170, ADR 0041).
export * from './image-staging.ts';
// Accepted structural vocabulary; availability still requires the insertion caller gates.
export * from './image-insertion.ts';
export {
  isChatMediaCandidate,
  isFileDownloadCandidate,
  isTerminalViewCandidate,
  isBrowserLinkCandidate,
  isImageStagingCandidate,
  isImageInsertionCandidate,
  isComposerCandidate,
  isComposerClearCandidate,
  isStructuredChatCandidate,
  extractImageStagingRefusalCorrelation,
  extractImageInsertionRefusalCorrelation,
  type BoundedImageStagingRefusalCorrelation,
  type BoundedImageInsertionRefusalCorrelation,
} from './image-staging-ingress.ts';
export * from './structured-chat.ts';
export * from './composer.ts';
export * from './session-controls.ts';
// Browser-link vocabulary; service availability is scoped to the current connection.
export * from './browser-links.ts';
// Structural file-download vocabulary; host admission and HTTPS/WSS release gates remain required.
export * from './file-download.ts';
export * from './file-download-ingress.ts';
// The images of a session's chat history (ADR 0054). Its messages are outside ProtocolMessageMap.
export * from './chat-media.ts';

// Structural terminal view contract; no capability or runtime availability implied.
export type {
  SessionTerminalOpen,
  SessionTerminalOpened,
  SessionTerminalRead,
  SessionTerminalSnapshot,
  SessionTerminalUnchanged,
  SessionTerminalInput,
  SessionTerminalInputResult,
  SessionTerminalClose,
  SessionTerminalClosed,
  SessionTerminalRefused,
  TerminalViewMessage,
  TerminalViewRequest,
  TerminalViewBinding,
  TerminalPictureRow,
  TerminalHistoryPosition,
  TerminalReadRequest,
  TerminalReadReply,
  SessionTerminalReadStyled,
  SessionTerminalReadHistory,
  SessionTerminalStyledSnapshot,
  SessionTerminalHistoryPage,
  TerminalViewOperation,
  TerminalViewRefusalCode,
} from './terminal-view.ts';
export {
  TERMINAL_VIEW_LIMITS,
  TERMINAL_STYLED_CAPABILITY,
  TERMINAL_HISTORY_CAPABILITY,
  TERMINAL_INPUT_CAPABILITY,
  isTerminalRead,
  isTerminalPicture,
  terminalReadCapabilities,
  terminalOperationCapabilities,
  terminalReadMatches,
  TERMINAL_VIEW_OPERATIONS,
  TERMINAL_VIEW_REFUSAL_CODES,
  decodeTerminalInputData,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
} from './terminal-view.ts';

export { PROFILE_EMAIL_REFUSAL, validateProfileLabel } from './profile-label.ts';
export { PROFILE_PATH_MARKER, replaceLocalPaths } from './profile-paths.ts';

export * from './session-actions.ts';
