import { validateProfileLabel } from './profile-label.ts';
import {
  type ContextUsage,
  type HandoffBriefRequest,
  type HandoffBriefResult,
  SESSION_CONTEXT_USAGE_CAPABILITY,
  isContextUsage,
  isHandoffMessage,
} from './session-actions.ts';
/**
 * Messaging protocol for Remi.
 *
 * All messages are JSON-encoded with a type discriminator.
 * Binary data (if any) is base64 encoded.
 *
 * Protocol guarantees:
 * - Every message has a unique ID
 * - Messages are acknowledged at the application level (e.g. hello -> hello_ack)
 * - Messages are ordered within a session
 */

import {
  type BrowserLinkCandidate,
  type BrowserLinkReceiverEnded,
  type BrowserLinkReceiverRequest,
  type BrowserLinkReceiverResult,
  decodeBrowserLinkFrame,
  encodeBrowserLinkFrame,
} from './browser-links.ts';
import {
  type ComposerClearRequest,
  type ComposerClearResult,
  type ComposerModelSelectionMode,
  type ComposerSubmitRequest,
  type ComposerSubmitResult,
  type ComposerSupport,
  decodeComposerClearFrame,
  decodeComposerFrame,
  encodeComposerClearFrame,
  encodeComposerFrame,
} from './composer.ts';
import {
  type FileFetchAccepted,
  type FileFetchBegin,
  type FileFetchCancel,
  type FileFetchCancelResult,
  type FileFetchChunk,
  type FileFetchComplete,
  type FileFetchRead,
  type FileFetchRefused,
  type FileFetchResult,
  decodeFileDownloadFrame,
  encodeFileDownloadFrame,
} from './file-download.ts';
import { isHarnessId } from './harness.ts';
import type { HarnessId, ResolvedBy, SessionChatMode, SessionIdentity } from './harness.ts';
import {
  type ImageInsertRequest,
  type ImageInsertResult,
  decodeImageInsertionFrame,
  encodeImageInsertionFrame,
} from './image-insertion.ts';
import {
  isBrowserLinkCandidate,
  isComposerCandidate,
  isComposerClearCandidate,
  isFileDownloadCandidate,
  isImageInsertionCandidate,
  isImageStagingCandidate,
  isStructuredChatCandidate,
  isTerminalViewCandidate,
} from './image-staging-ingress.ts';
import {
  type ImageUploadAccepted,
  type ImageUploadBegin,
  type ImageUploadCancel,
  type ImageUploadCancelResult,
  type ImageUploadChunk,
  type ImageUploadChunkAck,
  type ImageUploadComplete,
  type ImageUploadRefused,
  type ImageUploadResult,
  decodeImageStagingFrame,
  encodeImageStagingFrame,
} from './image-staging.ts';
import {
  type NotificationHostRequest,
  type NotificationHostResponse,
  isValidNotificationHostMessage,
} from './notification-host.ts';
import { PROTOCOL_VERSION } from './protocol-version.ts';
import type {
  AnswerResultMessage,
  RelayDeviceRevokeRequestMessage,
  RelayDeviceRevokeResponseMessage,
  RelayDevicesRequestMessage,
  RelayDevicesResponseMessage,
} from './relay-messages.ts';
import {
  type NativeAnswer,
  decodeNativeAnswer,
  encodeNativeAnswer,
} from './relay/native-answer.ts';
import { parseStrictJson } from './relay/strict-json.ts';
import {
  type SecurePushRegisterRequestMessage,
  type SecurePushRegisterResponseMessage,
  type SecurePushUnregisterRequestMessage,
  type SecurePushUnregisterResponseMessage,
  isValidSecurePushResponse,
} from './secure-push-messages.ts';
import {
  SESSION_CHOICE_MODELS_MAX,
  SESSION_CONTROLS_APPLIED_ON,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CODES,
  SESSION_CONTROLS_UPDATE_OUTCOMES,
  type SessionChoicesStatus,
  type SessionControls,
  type SessionControlsAppliedOn,
  type SessionControlsUpdateCode,
  type SessionControlsUpdateOutcome,
  type SessionModelChoice,
  choiceRecord,
  isSessionChoiceEffort,
  isSessionChoiceText,
  isSessionControls,
  isSessionModelChoice,
} from './session-controls.ts';
import {
  type ChatSubmitRequest,
  type ChatSubmitResult,
  decodeStructuredChatFrame,
  encodeStructuredChatFrame,
} from './structured-chat.ts';
import {
  type SessionTerminalClose,
  type SessionTerminalClosed,
  type SessionTerminalOpen,
  type SessionTerminalOpened,
  type SessionTerminalRead,
  type SessionTerminalRefused,
  type SessionTerminalSnapshot,
  type SessionTerminalUnchanged,
  type TerminalViewMessage,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
} from './terminal-view.ts';
import type {
  Acknowledgment,
  AgentStatus,
  DiscoverableSession,
  MachineDescriptor,
  Message,
  Question,
  RemiStatus,
  Session,
  SessionProfileRef,
  StructuredMessage,
  Timestamp,
  UUID,
} from './types.ts';

/** Generate a UUID v4 (browser and Node compatible) */
export function generateId(): UUID {
  // Use native crypto.randomUUID if available (Node 16+, modern browsers)
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID() as UUID;
  }

  // Fallback for older browsers using crypto.getRandomValues
  // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    // Last resort: Math.random (not cryptographically secure, but works)
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  // Set version (4) and variant bits
  // biome-ignore lint/style/noNonNullAssertion: array is guaranteed 16 elements
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; // Version 4
  // biome-ignore lint/style/noNonNullAssertion: array is guaranteed 16 elements
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // Variant 10

  // Convert to hex string with hyphens
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as UUID;
}

/** Get current timestamp as ISO string */
export function now(): Timestamp {
  return new Date().toISOString();
}

/**
 * Registry mapping each wire `type` discriminant to its message interface —
 * the single source of truth `ProtocolMessage` and the runtime type
 * allowlist in {@link deserialize} derive from (#895). Before this, those
 * were two independently hand-maintained 45-entry lists (a `ProtocolMessage`
 * union and a `validTypes` array inside `isValidMessage`) with nothing
 * checking them against each other: adding a message type meant remembering
 * to edit both, and forgetting `validTypes` failed silently (`deserialize`
 * just returns `null` for the type, repo-wide). See
 * `packages/shared/tests/protocol-registry.test.ts` for the golden-equality
 * test that guards this derivation.
 */
export interface ProtocolMessageMap {
  session_terminal_open: SessionTerminalOpen;
  session_terminal_opened: SessionTerminalOpened;
  session_terminal_read: SessionTerminalRead;
  session_terminal_snapshot: SessionTerminalSnapshot;
  session_terminal_unchanged: SessionTerminalUnchanged;
  session_terminal_close: SessionTerminalClose;
  session_terminal_closed: SessionTerminalClosed;
  session_terminal_refused: SessionTerminalRefused;

  file_fetch_begin: FileFetchBegin;
  file_fetch_accepted: FileFetchAccepted;
  file_fetch_read: FileFetchRead;
  file_fetch_chunk: FileFetchChunk;
  file_fetch_complete: FileFetchComplete;
  file_fetch_result: FileFetchResult;
  file_fetch_cancel: FileFetchCancel;
  file_fetch_cancel_result: FileFetchCancelResult;
  file_fetch_refused: FileFetchRefused;
  browser_link_receiver_request: BrowserLinkReceiverRequest;
  browser_link_receiver_result: BrowserLinkReceiverResult;
  browser_link_receiver_ended: BrowserLinkReceiverEnded;
  browser_link_candidate: BrowserLinkCandidate;
  image_insert_request: ImageInsertRequest;
  chat_submit_request: ChatSubmitRequest;
  chat_submit_result: ChatSubmitResult;
  composer_submit_request: ComposerSubmitRequest;
  composer_submit_result: ComposerSubmitResult;
  composer_clear_request: ComposerClearRequest;
  composer_clear_result: ComposerClearResult;
  image_insert_result: ImageInsertResult;
  image_upload_begin: ImageUploadBegin;
  image_upload_accepted: ImageUploadAccepted;
  image_upload_chunk: ImageUploadChunk;
  image_upload_chunk_ack: ImageUploadChunkAck;
  image_upload_complete: ImageUploadComplete;
  image_upload_result: ImageUploadResult;
  image_upload_cancel: ImageUploadCancel;
  image_upload_cancel_result: ImageUploadCancelResult;
  image_upload_refused: ImageUploadRefused;

  native_answer: NativeAnswerMessage;
  notification_host_request: NotificationHostRequest;
  notification_host_response: NotificationHostResponse;
  secure_push_register_request: SecurePushRegisterRequestMessage;
  secure_push_register_response: SecurePushRegisterResponseMessage;
  secure_push_unregister_request: SecurePushUnregisterRequestMessage;
  secure_push_unregister_response: SecurePushUnregisterResponseMessage;
  hello: HelloMessage;
  hello_ack: HelloAckMessage;
  agent_output: AgentOutputMessage;
  structured_agent_output: StructuredAgentOutputMessage;
  user_input: UserInputMessage;
  ack: AckMessage;
  user_input_result: UserInputResultMessage;
  handoff_brief_request: HandoffBriefRequest;
  handoff_brief_result: HandoffBriefResult;
  compact_request: CompactRequestMessage;
  compact_result: CompactResultMessage;
  subagent_session_state: SubagentSessionStateMessage;
  subagent_control_request: SubagentControlRequestMessage;
  subagent_control_result: SubagentControlResultMessage;
  subagent_attention: SubagentAttentionMessage;
  edit: EditMessage;
  question: QuestionMessage;
  answer: AnswerMessage;
  answer_result: AnswerResultMessage;
  relay_devices_request: RelayDevicesRequestMessage;
  relay_devices_response: RelayDevicesResponseMessage;
  relay_device_revoke_request: RelayDeviceRevokeRequestMessage;
  relay_device_revoke_response: RelayDeviceRevokeResponseMessage;
  session_update: SessionUpdateMessage;
  ping: PingMessage;
  pong: PongMessage;
  error: ErrorMessage;
  replay_batch: ReplayBatchMessage;
  bullet_expand_request: BulletExpandRequestMessage;
  bullet_expand_response: BulletExpandResponseMessage;
  session_list_request: SessionListRequestMessage;
  session_list_response: SessionListResponseMessage;
  recent_repositories_request: RecentRepositoriesRequestMessage;
  recent_repositories_response: RecentRepositoriesResponseMessage;
  session_profiles_request: SessionProfilesRequestMessage;
  session_profiles_response: SessionProfilesResponseMessage;
  session_choices_request: SessionChoicesRequestMessage;
  session_choices_response: SessionChoicesResponseMessage;
  session_controls_update_request: SessionControlsUpdateRequestMessage;
  session_controls_update_result: SessionControlsUpdateResultMessage;
  profile_status_request: ProfileStatusRequestMessage;
  profile_check_request: ProfileCheckRequestMessage;
  profile_status_response: ProfileStatusResponseMessage;
  profile_settings_request: ProfileSettingsRequestMessage;
  profile_settings_response: ProfileSettingsResponseMessage;
  profile_guide_request: ProfileGuideRequestMessage;
  profile_guide_response: ProfileGuideResponseMessage;
  profile_usage_request: ProfileUsageRequestMessage;
  profile_usage_refresh_request: ProfileUsageRefreshRequestMessage;
  profile_usage_response: ProfileUsageResponseMessage;
  profile_usage_update: ProfileUsageUpdateMessage;
  transcript_content: TranscriptContentMessage;
  transcript_load_request: TranscriptLoadRequestMessage;
  transcript_load_complete: TranscriptLoadCompleteMessage;
  create_session_request: CreateSessionRequestMessage;
  create_session_response: CreateSessionResponseMessage;
  terminal_resize: TerminalResizeMessage;
  auth_challenge: AuthChallengeMessage;
  auth_response: AuthResponseMessage;
  auth_result: AuthResultMessage;
  kill_session_request: KillSessionRequestMessage;
  kill_session_response: KillSessionResponseMessage;
  raw_pty_output: RawPtyOutputMessage;
  session_history_request: SessionHistoryRequestMessage;
  session_history_response: SessionHistoryResponseMessage;
  resume_session_request: ResumeSessionRequestMessage;
  resume_session_response: ResumeSessionResponseMessage;
  detach_session: DetachSessionMessage;
  detach_session_ack: DetachSessionAckMessage;
  register_device_token: RegisterDeviceTokenMessage;
  unregister_device_token: UnregisterDeviceTokenMessage;
  daemon_update_available: DaemonUpdateAvailableMessage;
  hub_status: HubStatusMessage;
  config_read_request: ConfigReadRequestMessage;
  config_read_response: ConfigReadResponseMessage;
  config_write_request: ConfigWriteRequestMessage;
  config_write_response: ConfigWriteResponseMessage;
  session_rotated: SessionRotatedMessage;
  session_views: SessionViewsMessage;
  question_resolved: QuestionResolvedMessage;
  remi_status: RemiStatusMessage;
  question_snapshot: QuestionSnapshotMessage;
}

/**
 * Compile-time proof that every {@link ProtocolMessageMap} entry's interface
 * discriminant (`type`) matches the key it is registered under — catches
 * `wrong_key: SomeOtherMessage` typos as a build error.
 *
 * NOTE on the failure sentinel: mapping a mismatch to `never` and indexing
 * the whole object by `keyof ProtocolMessageMap` does NOT work, because
 * TypeScript drops `never` out of unions (`true | never` simplifies to
 * `true`) — a single wrong entry is silently absorbed by the other 44
 * correct ones and the check passes anyway (verified with `tsc --strict`
 * against a deliberately mismatched two-entry registry: zero diagnostics).
 * Mapping the failure branch to `false` instead avoids the collapse, since
 * `true | false` is `boolean`, which is not assignable to the `true`
 * annotation below — so a mismatch is a real compile error.
 */
type _DiscriminantsMatch = {
  [K in keyof ProtocolMessageMap]: ProtocolMessageMap[K] extends { readonly type: K }
    ? true
    : false;
}[keyof ProtocolMessageMap];
// Forces the check above to run; a mismatched discriminant fails this
// assignment (`boolean` is not assignable to `true`) instead of being
// silently unused.
const _discriminantsMatch: true = true as _DiscriminantsMatch;
void _discriminantsMatch;

/**
 * Protocol message types.
 * Discriminated union for type-safe message handling, derived from
 * {@link ProtocolMessageMap} so a new registry entry automatically joins the
 * union.
 */
export type ProtocolMessage = ProtocolMessageMap[keyof ProtocolMessageMap];

/** The signed tuple is the complete wire message; there is no outer choice (#1201). */
export type NativeAnswerMessage = NativeAnswer;

/** The message interface registered for wire discriminant `K`. */
export type MessageOf<K extends keyof ProtocolMessageMap> = ProtocolMessageMap[K];

/**
 * Which side of the wire originates each message type, derived from observed
 * dispatch sites rather than invented (#895):
 * - `c2d` — routed by the daemon's inbound switch
 *   (`packages/daemon/src/server/connection.ts` `handleMessage`).
 * - `d2c` — handled by `packages/web/src/App.tsx`'s `handleMessage` and/or
 *   `packages/daemon/src/cli/attach-client.ts`'s switch, or produced only by
 *   daemon-side broadcast producers.
 * - `both` — genuinely constructed by both sides in current code (`ping` and
 *   `pong` each have a producer on both the daemon and the web client).
 *
 * `ack` and `error` are classified `d2c` rather than `both`: `createAck`/
 * `createError` are only ever called from `packages/daemon/src/server/
 * connection.ts` and its handlers (grep: no web/CLI-client call site
 * constructs either). `connection.ts`'s inbound switch does have a case for
 * `'ack'` (comment: "Client acknowledging our message - just track"), but no
 * current client sends one — it is a defensive/forward-compatibility branch,
 * not an observed producer. `'error'` has no inbound case at all; an inbound
 * `error` message falls through to the `default` branch and gets treated as
 * `UNKNOWN_MESSAGE`.
 */
export const MESSAGE_DIRECTION = {
  session_terminal_open: 'c2d',
  session_terminal_opened: 'd2c',
  session_terminal_read: 'c2d',
  session_terminal_snapshot: 'd2c',
  session_terminal_unchanged: 'd2c',
  session_terminal_close: 'c2d',
  session_terminal_closed: 'd2c',
  session_terminal_refused: 'd2c',
  file_fetch_begin: 'c2d',
  file_fetch_accepted: 'd2c',
  file_fetch_read: 'c2d',
  file_fetch_chunk: 'd2c',
  file_fetch_complete: 'c2d',
  file_fetch_result: 'd2c',
  file_fetch_cancel: 'c2d',
  file_fetch_cancel_result: 'd2c',
  file_fetch_refused: 'd2c',
  browser_link_receiver_request: 'c2d',
  browser_link_receiver_result: 'd2c',
  browser_link_receiver_ended: 'd2c',
  browser_link_candidate: 'd2c',
  image_insert_request: 'c2d',
  chat_submit_request: 'c2d',
  chat_submit_result: 'd2c',
  composer_submit_request: 'c2d',
  composer_submit_result: 'd2c',
  composer_clear_request: 'c2d',
  composer_clear_result: 'd2c',
  image_insert_result: 'd2c',
  image_upload_begin: 'c2d',
  image_upload_accepted: 'd2c',
  image_upload_chunk: 'c2d',
  image_upload_chunk_ack: 'd2c',
  image_upload_complete: 'c2d',
  image_upload_result: 'd2c',
  image_upload_cancel: 'c2d',
  image_upload_cancel_result: 'd2c',
  image_upload_refused: 'd2c',

  native_answer: 'c2d',
  notification_host_request: 'c2d',
  notification_host_response: 'd2c',
  secure_push_register_request: 'c2d',
  secure_push_register_response: 'd2c',
  secure_push_unregister_request: 'c2d',
  secure_push_unregister_response: 'd2c',
  hello: 'c2d',
  hello_ack: 'd2c',
  agent_output: 'd2c',
  structured_agent_output: 'd2c',
  user_input: 'c2d',
  // 'both', not 'd2c'. The daemon is the only side that CONSTRUCTS an ack
  // today, but `connection.ts`'s inbound switch has a real accepting
  // `case 'ack'` — so an ack arriving from a client is routed, not rejected.
  // Every other tag here was derived from dispatch sites; classifying this one
  // by who constructs it instead would make the table disagree with the
  // daemon's own router the moment C6 (#899) uses it to gate inbound messages.
  ack: 'both',
  user_input_result: 'd2c',
  handoff_brief_request: 'c2d',
  handoff_brief_result: 'd2c',
  compact_request: 'c2d',
  compact_result: 'd2c',
  subagent_session_state: 'd2c',
  subagent_control_request: 'c2d',
  subagent_control_result: 'd2c',
  subagent_attention: 'd2c',
  edit: 'd2c',
  question: 'd2c',
  answer: 'c2d',
  answer_result: 'd2c',
  relay_devices_request: 'c2d',
  relay_devices_response: 'd2c',
  relay_device_revoke_request: 'c2d',
  relay_device_revoke_response: 'd2c',
  session_update: 'd2c',
  ping: 'both',
  pong: 'both',
  error: 'd2c',
  replay_batch: 'd2c',
  bullet_expand_request: 'c2d',
  bullet_expand_response: 'd2c',
  session_list_request: 'c2d',
  session_list_response: 'd2c',
  recent_repositories_request: 'c2d',
  recent_repositories_response: 'd2c',
  session_profiles_request: 'c2d',
  session_profiles_response: 'd2c',
  session_choices_request: 'c2d',
  session_choices_response: 'd2c',
  session_controls_update_request: 'c2d',
  session_controls_update_result: 'd2c',
  profile_status_request: 'c2d',
  profile_check_request: 'c2d',
  profile_status_response: 'd2c',
  profile_settings_request: 'c2d',
  profile_settings_response: 'd2c',
  profile_guide_request: 'c2d',
  profile_guide_response: 'd2c',
  profile_usage_request: 'c2d',
  profile_usage_refresh_request: 'c2d',
  profile_usage_response: 'd2c',
  profile_usage_update: 'd2c',
  transcript_content: 'd2c',
  transcript_load_request: 'c2d',
  transcript_load_complete: 'd2c',
  create_session_request: 'c2d',
  create_session_response: 'd2c',
  terminal_resize: 'c2d',
  auth_challenge: 'd2c',
  auth_response: 'c2d',
  auth_result: 'd2c',
  kill_session_request: 'c2d',
  kill_session_response: 'd2c',
  raw_pty_output: 'd2c',
  session_history_request: 'c2d',
  session_history_response: 'd2c',
  resume_session_request: 'c2d',
  resume_session_response: 'd2c',
  detach_session: 'c2d',
  detach_session_ack: 'd2c',
  register_device_token: 'c2d',
  unregister_device_token: 'c2d',
  daemon_update_available: 'd2c',
  hub_status: 'd2c',
  config_read_request: 'c2d',
  config_read_response: 'd2c',
  config_write_request: 'c2d',
  config_write_response: 'd2c',
  session_rotated: 'd2c',
  session_views: 'd2c',
  question_resolved: 'd2c',
  remi_status: 'd2c',
  question_snapshot: 'd2c',
} as const satisfies Record<keyof ProtocolMessageMap, 'c2d' | 'd2c' | 'both'>;

/**
 * Every registry key the daemon can legitimately receive from a client:
 * derived as "NOT `d2c`" (i.e. `c2d` or `both`), never as "tagged `c2d`" (#899).
 *
 * The distinction is `ack`: tagged `both` because `connection.ts`'s inbound
 * routing has a real accepting case for it (an ack CAN arrive from a client,
 * even though only the daemon currently constructs one — see the comment on
 * `ack` in {@link MESSAGE_DIRECTION}). A `c2d`-only derivation would silently
 * exclude `ack` and make the daemon reject a message it accepts today,
 * surfacing as a hard-to-trace `UNKNOWN_MESSAGE`. `ping`/`pong` are `both`
 * for the same structural reason (both sides construct and accept them).
 *
 * `packages/shared/tests/protocol-registry.test.ts`'s `INBOUND_ROUTED` list
 * pins the exact 18-member set this type must resolve to, hand-transcribed
 * from `connection.ts` independently of this derivation.
 */
export type ClientToDaemonType = {
  [K in keyof ProtocolMessageMap]: (typeof MESSAGE_DIRECTION)[K] extends 'd2c' ? never : K;
}[keyof ProtocolMessageMap];

/** Client hello - initiates connection */
export interface HelloMessage {
  readonly type: 'hello';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly clientVersion: string;
  readonly clientId: UUID;
  /** Working directory for the Claude Code session (optional) */
  readonly directory?: string;
  /** Session ID to resume (optional, for reconnecting to existing session) */
  readonly resumeSessionId?: UUID | undefined;
  /** Index of last received message (for efficient replay) */
  readonly lastReceivedIndex?: number | undefined;
  /** Connection mode: 'query' for utility clients (ls, kill) that should not auto-attach */
  readonly mode?: 'query' | undefined;
  /**
   * Stable per-device identifier, persisted client-side across app restarts
   * (#662). Historically used by the daemon to reclaim a stale connection's
   * exclusive write lock on reconnect from the same device instead of
   * FIFO-queuing behind it. Any attached connection can write since #795, so
   * there is no more lock to reclaim — current daemons ignore this field.
   * Still sent (and still read) for interop with an OLDER daemon that still
   * implements exclusivity and reclaim.
   */
  readonly deviceId?: string | undefined;
  /**
   * Optional features this client understands that a daemon would otherwise push unasked (#1818):
   * the daemon sends such a message only to a connection whose hello lists its capability
   * (`chat_acceptance` for `user_input_result`). Additive: absent means none, and a daemon that
   * does not know the field ignores it. A hub's child proxy carries its end client's list to the
   * child, so an older hub, which does not, never receives a message it cannot decode.
   */
  readonly clientCapabilities?: readonly string[] | undefined;
}

/**
 * Why a session shows no terminal: `off` (`[daemon.panes].terminal_view` is not set), `not_captured`
 * (its screen was not recorded in full), `no_terminal` (the agent runs without one), `no_place` (every
 * place for a recorded screen in this home was taken when it started), `storage_unavailable` (the
 * reservation ledger could not be verified), `unsupported_screen` (an unrecoverable screen or protocol
 * fault permanently retired capture), or `suspended` (capture is temporarily paused after transient
 * backpressure or out-of-range geometry and resumes on the next verifiable full-viewport reset).
 */
export type TerminalUnavailable =
  | 'off'
  | 'not_captured'
  | 'no_terminal'
  | 'no_place'
  | 'storage_unavailable'
  | 'unsupported_screen'
  | 'suspended';

/** Server hello ack - confirms connection */
export interface HelloAckMessage {
  readonly contextUsage?: ContextUsage | undefined;
  readonly controls?: SessionControls | undefined;
  /** Visible configured profile of the attached session, if any. */
  readonly profile?: SessionProfileRef | undefined;
  readonly type: 'hello_ack';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /**
   * A constant that never versioned anything: the daemon's acks send `'1.0.0'` and a bare
   * `Connection` sends `'0.1.0'`. Kept because the WebView Mac app's `HubProtocol.swift` requires it
   * to decode an ack; read {@link protocolVersion} instead (ADR 0035). It goes only with a protocol
   * version change.
   */
  readonly serverVersion: string;
  /**
   * The wire's version, `PROTOCOL_VERSION` (#1237, ADR 0035). It changes only on a breaking
   * change. Every ack carries it since #1237 (`createHelloAck` stamps it); an ack without it comes
   * from an older daemon, whose wire is the baseline of version 1. Decide with `hubSupport`.
   */
  readonly protocolVersion?: number | undefined;
  /**
   * The additive features this daemon has that a client cannot see in the messages themselves,
   * named in `PROTOCOL_CAPABILITIES` (#1237, ADR 0035), such as `workspaces` (#1236). On every ack
   * since #1237; a name a client does not know is ignored.
   */
  readonly capabilities?: readonly string[] | undefined;
  /** Authenticated hosting machine metadata; absent on older or auth-disabled daemons (#1234). */
  readonly machine?: MachineDescriptor | undefined;
  /**
   * The daemon's primary session (null on a session-less hub daemon, #542):
   * a hub boots with no session of its own, so a connecting client still
   * gets an ack (rather than a NO_SESSION error) while it waits for one to
   * be created via `create_session_request` or `remi new`.
   */
  readonly sessionId: UUID | null;
  /**
   * Claude Code session UUID this daemon's PTY is bound to (#427/#429).
   * Always populated post-phase-1 because the daemon pre-assigns the id
   * before spawning Claude. Null only on the promotion path when the
   * store lookup misses (crashed daemon, store cleared). Clients should
   * key sessions by (connectionId, claudeSessionId) to keep two daemons
   * in the same cwd from cross-contaminating.
   */
  readonly claudeSessionId?: UUID | null;
  /**
   * The harness this daemon's session runs under (#1179, ADR 0032). Sent with
   * the binding, on the acks that carry `claudeSessionId` today; absent on an
   * ack with no session (a hub's) and from an older daemon, which a client
   * reads as the default harness (`claude`).
   */
  readonly harness?: HarnessId | undefined;
  /**
   * The harness's own id for this daemon's session (#1179). For Claude it is
   * {@link claudeSessionId}, null included. For another harness
   * `claudeSessionId` is omitted and this is null until the harness has
   * reported its id (a Codex thread id), so a client must not depend on it
   * being set on the first ack: answers are addressed by `questionId`.
   */
  readonly harnessSessionId?: string | null | undefined;
  /**
   * The harnesses this daemon can start for a `create_session_request` (#1179):
   * those it has an adapter for whose command resolves on its PATH. Sent on
   * every ack, a hub's session-less one included. An OLDER daemon omits it and
   * ignores `create_session_request.harness`, starting a Claude session, so a
   * client must see its harness here before it asks for one.
   */
  readonly harnesses?: readonly HarnessId[] | undefined;
  /**
   * Whether the ack's session has a chat writer (#1881 P2), as on its session-list entry
   * (`DiscoverableSession.acceptsTypedChat`). Sent on an ack that names a session, so a direct
   * client knows before the first `session_list_response`, reconnects included. Absent on a
   * session-less ack and from an older daemon.
   */
  readonly acceptsTypedChat?: boolean | undefined;
  /**
   * Explicit remote chat mode for the ack's session (additive under `protocolVersion = 1`),
   * matching `DiscoverableSession.chatMode`. Sent on an ack that names a session; absent on a
   * session-less ack and from an older daemon.
   */
  readonly chatMode?: SessionChatMode | undefined;
  /**
   * What this connection may send to the session through the composer (ADR 0053). Sent on an ack
   * that names a session; absent on a session-less ack and from an older daemon.
   */
  readonly composer?: ComposerSupport | undefined;
  /** 'relay' is a session-less hub's forwarding support. 'thread' and 'message' describe a session writer. */
  readonly composerModelSelection?: ComposerModelSelectionMode | undefined;
  /**
   * Why the ack's session shows no terminal to anyone (T1b), so a person learns what to do about it
   * from an app. A closed list; a client reads a name that it does not know as absent. It says
   * nothing about this connection's own right to a picture, which only the `terminal_view`
   * capability does. Absent when the session has a picture, on a session-less ack and from an
   * older daemon.
   */
  readonly terminalUnavailable?: TerminalUnavailable | undefined;
  /**
   * The delegating parent of the ack's session, when it is a live hub-delegated worker (M2) and
   * the parent is visible to this device, as on its session-list entry. Absent otherwise.
   */
  readonly parentSessionId?: UUID | undefined;
  /**
   * The worker's `human_active` latch (M2): true while a person has taken it over, so its parent
   * cannot message it. Present only while the ack's session is a live delegated worker.
   */
  readonly humanActive?: boolean | undefined;
  /**
   * Absolute path to the .jsonl transcript file Claude writes to.
   * Pre-assigned alongside claudeSessionId; the file may not yet exist on
   * disk when this ack is sent. Null when claudeSessionId is null.
   */
  readonly transcriptPath?: string | null;
  /** Whether this is a resumed session */
  readonly isResume?: boolean | undefined;
  /** Number of messages to be replayed (if resume) */
  readonly replayCount?: number | undefined;
  /** Next bullet ID for continuation (if resume) */
  readonly nextBulletId?: number | undefined;
  /**
   * A current daemon only ever reports 'attached' here (or omits the field
   * for hello_acks sent outside the attach flow — query-mode clients,
   * NO_SESSION): #795 removed the exclusive write lock, so every attached
   * connection can read and write immediately and there is no more
   * queued/read-only state. 'queued' remains a valid value on the wire
   * purely for interop with an OLDER daemon that still enforces exclusivity
   * (#662) and FIFO-queues a second connection behind the first. Older
   * clients that don't read this field keep behaving as if every hello_ack
   * meant 'attached', which was the pre-#662 (buggy) assumption.
   */
  readonly attachState?: 'attached' | 'queued' | undefined;
  /**
   * The daemon's remi BINARY version (e.g. "0.6.19-dev.2"), distinct from
   * `protocolVersion`, the wire's version (#1237). Lets clients flag a
   * daemon running older code than the installed binary (#539: daemons hold
   * their binary for life; upgrades only affect new daemons). Sent on
   * connection-time and promotion acks; absent on resume acks and from
   * pre-#539 daemons.
   */
  readonly daemonVersion?: string;
}

/** Agent output - message from Claude */
export interface AgentOutputMessage {
  readonly type: 'agent_output';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly message: Message;
}

/** Agent output with structured bullet information */
export interface StructuredAgentOutputMessage {
  readonly type: 'structured_agent_output';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly message: StructuredMessage;
  /** Which bullet IDs changed (for updates) */
  readonly changedBulletIds?: readonly number[] | undefined;
  /** Whether this is an update to an existing message */
  readonly isUpdate: boolean;
}

/** User input - message from user */
export interface UserInputMessage {
  readonly type: 'user_input';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly content: string;
  /** When true, content is raw terminal bytes (no Enter appended) */
  readonly raw?: boolean;
  /**
   * Claude Code session UUID the client believed it was talking to when
   * the user typed this. Daemon rejects with code='STALE_BINDING' when
   * present and != current binding (e.g. the PTY swapped to another
   * session via /resume between the user typing and the message
   * landing). Omitted by pre-#429 clients; daemon accepts without
   * checking in that case.
   */
  readonly claudeSessionId?: UUID | undefined;
}

/** Acknowledgment */
export interface AckMessage {
  readonly type: 'ack';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly ack: Acknowledgment;
}

/**
 * Chat acceptance (#1818): Claude Code itself reported that it submitted the prompt a
 * `user_input` typed (its `UserPromptSubmit` hook carried that exact text). Sent to the
 * connection that sent the `user_input`, once, by a daemon that lists `chat_acceptance`.
 * `messageId` is that `user_input`'s own `id`.
 *
 * For Claude it is a positive signal only: its absence means unconfirmed, never refused, because
 * the daemon matches a prompt only by exact equality and says nothing when it cannot. A client
 * reads any outcome other than `accepted` as not delivered.
 */
export interface UserInputResultMessage {
  readonly type: 'user_input_result';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly messageId: UUID;
  readonly outcome: UserInputResultOutcome;
}

/**
 * The outcomes a `user_input_result` can name: `accepted` (#1818), and `uncertain` (kept on the
 * wire under `protocolVersion = 1` for backward compatibility).
 */
export type UserInputResultOutcome = 'accepted' | 'uncertain';

/** Maximum length of optional compaction instructions (#1751). */
export const MAX_COMPACT_INSTRUCTIONS_LENGTH = 2000;

/** Request compaction of the attached session on its current account (#1751). */
export interface CompactRequestMessage {
  readonly type: 'compact_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  /** Optional bounded single-line instructions (at most 2000 chars); Claude-only (ignored by Codex), never persisted or broadcast. */
  readonly instructions?: string | undefined;
}

/** Possible outcomes of a `compact_request` (#1751). */
export const COMPACT_RESULT_OUTCOMES = ['completed', 'refused', 'not_confirmed', 'failed'] as const;
export type CompactResultOutcome = (typeof COMPACT_RESULT_OUTCOMES)[number];

/** Structured reason codes for refused or failed `compact_result` messages (#1751). */
export const COMPACT_RESULT_CODES = [
  'not_attached',
  'unavailable',
  'already_running',
  'turn_running',
  'prompt_up',
  'limit_wait',
  'stale_binding',
  'input_not_delivered',
  'rejected',
] as const;
export type CompactResultCode = (typeof COMPACT_RESULT_CODES)[number];

/** Outcome of a `compact_request`, delivered only to the requesting connection (#1751). */
export interface CompactResultMessage {
  readonly type: 'compact_result';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly sessionId: UUID;
  readonly outcome: CompactResultOutcome;
  readonly code?: CompactResultCode | undefined;
  readonly reason?: string | undefined;
  readonly summary?: string | undefined;
}

/** Request a mid-session model and/or effort update for the attached session (ADR 0056 amendment). */
export interface SessionControlsUpdateRequestMessage {
  readonly type: 'session_controls_update_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly model?: string | undefined;
  readonly effort?: string | null | undefined;
}

/** Outcome of a `session_controls_update_request`, delivered only to the requesting connection. */
export interface SessionControlsUpdateResultMessage {
  readonly type: 'session_controls_update_result';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly sessionId: UUID;
  readonly outcome: SessionControlsUpdateOutcome;
  readonly code?: SessionControlsUpdateCode | undefined;
  readonly reason?: string | undefined;
  readonly appliedOn?: SessionControlsAppliedOn | undefined;
  readonly controls?: SessionControls | undefined;
}

/**
 * A delegated worker's Board state (M2), pushed to the opted-in (`subagent_board` in
 * `hello.clientCapabilities`) connections of the worker's own daemon: when its delegation binds,
 * when its `human_active` latch changes, and when its delegation ends. Both fields absent means
 * the session is no longer a delegated worker; a client clears what it showed.
 */
export interface SubagentSessionStateMessage {
  readonly type: 'subagent_session_state';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  /** The delegating parent, omitted when it is hidden from this device or the delegation ended. */
  readonly parentSessionId?: UUID | undefined;
  /** The worker's `human_active` latch; omitted once the delegation ended. */
  readonly humanActive?: boolean | undefined;
}

/** What `subagent_control_request` asks of a delegated worker (M2). */
export const SUBAGENT_CONTROL_ACTIONS = ['take_over', 'hand_back'] as const;
export type SubagentControlAction = (typeof SUBAGENT_CONTROL_ACTIONS)[number];

/**
 * Take over a delegated worker (set its `human_active` latch, so its parent cannot message it) or
 * hand it back (M2). Honored only from an owner-authorized device on a signed direct connection
 * attached to that live worker; anything else is refused. The `ack` receipt settles nothing.
 */
export interface SubagentControlRequestMessage {
  readonly type: 'subagent_control_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly action: SubagentControlAction;
}

export const SUBAGENT_CONTROL_OUTCOMES = ['applied', 'refused', 'uncertain'] as const;
export type SubagentControlOutcome = (typeof SUBAGENT_CONTROL_OUTCOMES)[number];

/**
 * The outcome of one `subagent_control_request`, sent only to the connection that asked (M2).
 * `uncertain` means the effect may or may not have happened: a client reads the state again and
 * never retries on its own. `humanActive` is the latch after an applied action.
 */
export interface SubagentControlResultMessage {
  readonly type: 'subagent_control_result';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly requestId: UUID;
  readonly outcome: SubagentControlOutcome;
  readonly humanActive?: boolean | undefined;
}

export const SUBAGENT_ATTENTION_REASONS = ['completed', 'permission'] as const;
export type SubagentAttentionReason = (typeof SUBAGENT_ATTENTION_REASONS)[number];

/**
 * One of a parent's delegated workers needs a look (M2): it finished a turn, or it asks a
 * permission, which is answered on the worker itself. Sent by the parent's daemon to its opted-in
 * connections; an in-app indication only, never a push, chat, or answer. `eventId` is stable, so
 * a client shows a repeat once.
 */
export interface SubagentAttentionMessage {
  readonly type: 'subagent_attention';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly parentSessionId: UUID;
  readonly sessionId: UUID;
  readonly eventId: string;
  readonly reason: SubagentAttentionReason;
}

/** Edit an existing message */
export interface EditMessage {
  readonly type: 'edit';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly messageId: UUID;
  readonly newContent: string;
  readonly isEditing: boolean;
  readonly tool?: string | undefined;
}

/** Question detected */
export interface QuestionMessage {
  readonly type: 'question';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly question: Question;
  /** Remi session that owns this question. Mandatory (#437): the client routes
   *  and keys questions by it and must never fall back to "the active session",
   *  which cross-contaminates when multiple sessions/agents have prompts. The
   *  owning agent is carried inside `question.agentId`. */
  readonly sessionId: UUID;
  /**
   * Claude Code session UUID the question came from. The answer carrying
   * this id back lets the daemon reject the write if the binding has
   * moved (e.g. user ran /resume between the question firing and their
   * tap). Populated when the daemon has a binding; omitted otherwise.
   */
  readonly claudeSessionId?: UUID | undefined;
  /**
   * The harness the question came from (#1179, ADR 0032). Sent by a daemon
   * that knows its harness; absence (an older daemon) reads as the default
   * harness (`claude`).
   */
  readonly harness?: HarnessId | undefined;
  /**
   * The harness's own session id for the question (#1179). For a Claude
   * question it equals {@link claudeSessionId}; for another harness
   * `claudeSessionId` is omitted. Omitted while the id is not known.
   */
  readonly harnessSessionId?: string | undefined;
}

/**
 * One sub-question's answer in a structured AskUserQuestion answer (#627,
 * #1127). `optionIndices` are 0-based into that sub-question's options.
 * A single-select question takes exactly one: one option index, or `text`
 * (free text the user typed instead) with no index. A multi-select question
 * takes one or more option indices and no text. The daemon refuses any other
 * shape and keeps the prompt waiting.
 */
export interface AnswerSelection {
  readonly questionIndex: number;
  readonly optionIndices: readonly number[];
  /** Free text instead of an option, for a single-select question (#1127). */
  readonly text?: string | undefined;
}

/** The non-string parts of an {@link AnswerMessage} (#627), threaded through the
 *  answer event chain so the daemon can answer a structured AskUserQuestion
 *  (`selections`) or cancel the prompt (`cancel`). */
export interface AnswerExtras {
  readonly selections?: readonly AnswerSelection[] | undefined;
  readonly cancel?: boolean | undefined;
  /** See {@link AnswerMessage.message}. */
  readonly message?: string | undefined;
}

/** Answer to a question */
export interface AnswerMessage {
  readonly type: 'answer';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  readonly questionId: UUID;
  readonly answer: string;
  /**
   * Echoes the claudeSessionId from the QuestionMessage. Daemon refuses
   * with code='STALE_BINDING' when present and != current binding.
   * Omitted by pre-#429 clients.
   */
  readonly claudeSessionId?: UUID | undefined;
  /**
   * Structured AskUserQuestion answer (#627): per-sub-question selected option
   * indices, or free text for a single-select question. Present INSTEAD of a
   * meaningful `answer` for a multi-question prompt (`answer` is then ''). Since
   * #1127 the daemon validates them against the tool input (every question
   * answered) and answers the held hook with them; an incomplete answer is
   * refused and the prompt keeps waiting. Nothing is typed.
   */
  readonly selections?: readonly AnswerSelection[] | undefined;
  /**
   * Cancel the active prompt (#627), the universal unstick. A held prompt is
   * cancelled through its hook (#1126, #1127): a "No" for a permission, a
   * dismissal for an AskUserQuestion, "keep planning" for a plan. Any other
   * prompt gets `Esc`. `answer` is '' when this is set.
   */
  readonly cancel?: boolean | undefined;
  /**
   * Optional text sent with a "No" to a held permission prompt (#1126), or
   * with "Keep planning" on a plan (#1127). The daemon passes it to Claude as
   * the denial reason, which Claude receives as the denied tool's result, so
   * the user can say why or what to do instead. Ignored for every other
   * answer.
   */
  readonly message?: string | undefined;
}

/**
 * Daemon -> client broadcast: a pending question stopped being pending, so every
 * client should dismiss its card and clear any local/lock-screen notification for
 * it (#585, P7). Sent to ALL connected clients (cross-client dismissal) the moment
 * a question resolves on ANY channel — answered from one device, auto-approved/denied
 * by the gate, or cancelled because Claude advanced past the prompt. Idempotent: a
 * client that no longer holds the question simply ignores it.
 *
 * The daemon also fires a quiet APNS dismissal (apns-collapse-id = questionId,
 * content-available) so a suspended device replaces/clears the lock-screen card; this
 * WebSocket message is the in-app counterpart for connected clients.
 */
export interface QuestionResolvedMessage {
  readonly type: 'question_resolved';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Remi session that owned the question (the id the client keys cards by). */
  readonly sessionId: UUID;
  /** The resolved question's id; clients remove the card carrying it. */
  readonly questionId: UUID;
  /**
   * Why it resolved, coarsely (all dismiss the card the same): `answered` is a phone answer remi
   * applied, `cancelled` anything else (the terminal, the agent, a deadline, a refused answer). A
   * client labels the card from `resolvedBy` when it is present, and from `reason` only otherwise.
   */
  readonly reason: 'answered' | 'cancelled' | DeprecatedQuestionResolvedReason;
  /**
   * What resolved it, when the daemon knows (#1235, ADR 0038): `phone` (an answer from an app
   * over its connection, or Telegram), `lockscreen` (an answer from a notification action, through
   * the answer endpoint), `terminal` (a person at the machine), `harness` (the agent itself decided
   * or moved on: an auto-deny, a session that ended, a new transcript or thread) or `timeout`
   * (remi's own hold deadline). Absent when the cause is not known, which is never guessed: a No
   * or an Esc at the terminal fires no hook, and Codex does not say who answered.
   * `phone` and `lockscreen` mean remi delivered that answer first, not that it decided: after a
   * terminal Yes Claude's hold stays open until the tool finishes, and Codex keeps whichever answer
   * reached it first. `harness` names what ended the prompt, not who caused it: a person's /clear,
   * /exit or Stop ends a session too.
   */
  readonly resolvedBy?: ResolvedBy | undefined;
}

/**
 * Resolution reasons only the removed auto-approve evaluator produced: a
 * late verdict that approved or denied a pushed card.
 *
 * @deprecated #1125: no longer emitted. Kept so a client still parses an
 * older daemon.
 */
export type DeprecatedQuestionResolvedReason = 'auto_approved' | 'auto_denied';

/**
 * Daemon -> client broadcast: the authoritative set of question ids currently
 * pending for a session (#798). Fired from the SAME `SessionRegistry.onQuestionsChanged`
 * wiring that already mirrors the live set into the live-sessions registry file on
 * every add/remove/clear (#786/#787) — this is the WebSocket counterpart, sent to
 * ALL connected clients (never recorded into replay history; a reconnecting client
 * gets a fresh one on the next add/remove/clear, not a stale replayed copy).
 *
 * Backstops the replay-gate fix (#798 part 1): a `question` message replayed from
 * history is not trustworthy for pendingness (`question_resolved` is broadcast-only
 * and never recorded), so a client that reconnects into a quiet session — no new
 * question/resolve event to re-sync it — would otherwise keep a phantom card
 * forever. On receipt, a client drops any displayed card for `sessionId` whose id
 * is not in `questionIds`, while preserving cards in a locally-submitting or
 * already-resolved/answered-trace state (#652/#653 invariants) since those own
 * their own removal timer and a snapshot racing ahead of the resolve broadcast must
 * not rip them out early.
 *
 * Old clients ignore the unknown message type (`isValidMessage` drops it); a new
 * client against an old daemon simply never receives one — no behavior change, the
 * replay gate alone still fixes the reconnect-into-quiet-session case there.
 */
export interface QuestionSnapshotMessage {
  readonly type: 'question_snapshot';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Remi session the snapshot describes. */
  readonly sessionId: UUID;
  /** Every question id currently pending for this session (may be empty). */
  readonly questionIds: readonly UUID[];
}

/**
 * Daemon status snapshot broadcast (#754). Fired on the StatusWriter's
 * debounced flush (and once to each newly attached connection), never
 * recorded into replay history — it is ephemeral display state. The terminal
 * attach client renders it on the same reserved-row status bar the wrapper
 * draws; other clients may ignore it.
 */
export interface RemiStatusMessage {
  readonly type: 'remi_status';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** The daemon's primary session the snapshot describes. */
  readonly sessionId: UUID;
  readonly status: RemiStatus;
}

/** Session state update */
export interface SessionUpdateMessage {
  readonly type: 'session_update';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly session: Session;
}

/** Keep-alive ping */
export interface PingMessage {
  readonly type: 'ping';
  readonly id: UUID;
  readonly timestamp: Timestamp;
}

/** Keep-alive pong */
export interface PongMessage {
  readonly type: 'pong';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly pingId: UUID;
}

/** Error message */
export interface ErrorMessage {
  readonly type: 'error';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown> | undefined;
}

/**
 * Details attached to a `NOT_FOUND` error for a stale transcript/session request
 * (epic #499). When a client asks for a session the daemon no longer owns, the
 * daemon answers with its current authoritative session so the client can
 * self-correct (re-bind + re-fetch) instead of dead-ending on "not found".
 * All fields may be null if the daemon currently has no owned session.
 */
export interface StaleSessionErrorDetails {
  /** The daemon's current Remi session id. Always present (the daemon only
   *  attaches these details when it has a current owned session). */
  readonly currentSessionId: UUID;
  /** The current Claude session id (rotates on /clear); null if unbound. */
  readonly currentClaudeSessionId: UUID | null;
  /** The current transcript file path. */
  readonly currentTranscriptPath: string | null;
}

/**
 * Wire `code` of the `error` the daemon sends when it refuses a structured
 * `user_input` (web chat, Telegram text) because Claude is showing a numbered
 * selection menu (#1140). Typed into that menu, the text is ignored and the
 * Enter that follows confirms the highlighted option, usually "1. Yes", so
 * the daemon types nothing and sends this instead. Raw terminal keystrokes
 * (`raw: true`) are never refused: they are how a person answers the menu.
 *
 * Both ends read this constant: the daemon builds the error with
 * `createPromptWaitingError`, and the web client matches on it to mark the
 * refused bubble failed. The Telegram adapter needs nothing special; it
 * renders every `error` as "Error: <message>".
 */
export const PROMPT_WAITING_ERROR_CODE = 'PROMPT_WAITING';

/** The `message` of a `PROMPT_WAITING` error: what the user is told. */
export const PROMPT_WAITING_MESSAGE =
  'Claude is waiting on a prompt. Answer it from its card or in the terminal (Esc dismisses it).';

/**
 * The `message` of a `PROMPT_WAITING` error sent while a main-agent prompt's
 * hook is held (#1126). It must not claim a dialog is on screen: a Yes
 * answered in the terminal ends the hold only when its tool finishes, so the
 * approved command may already be running (#1144).
 */
export const PROMPT_WAITING_HELD_MESSAGE =
  'Claude is waiting on a prompt or finishing an approved step; answer the card or use the terminal.';

/**
 * The `message` of a `PROMPT_WAITING` error sent while a hook-backed prompt's
 * answer belongs to the terminal (#1155): a hold released at its deadline or
 * handed back early, or a subagent's dialog in a terminal session. Its card
 * is gone, and a No answered at the terminal fires no hook, so the daemon
 * cannot see that dialog close; the message names every way out (lead
 * decision): answering it there, an Esc sent from the app (the web Esc
 * button, Telegram's `/interrupt`), which clears a main-agent prompt at
 * once, and `remi unstick`.
 */
export const PROMPT_WAITING_TERMINAL_MESSAGE =
  'Claude is waiting on a prompt in the terminal. Answer it there, press Esc from the app, or run remi unstick.';

/**
 * Details attached to a `PROMPT_WAITING` error. `messageId` is the refused
 * input's own message id (when the client sent one), so the client can flip
 * that one bubble to failed; the daemon acks `user_input` before it decides
 * whether to type it, exactly as for `SESSION_NOT_FOUND` (#681).
 */
export interface PromptWaitingErrorDetails {
  readonly sessionId: UUID;
  readonly messageId?: UUID | undefined;
}

/**
 * Wire `code` of the `error` the daemon sends when it could not write a raw
 * `user_input` to the terminal (the PTY is not running, or the write failed).
 * Raw input is a person's keystrokes (an attach client, the web client's Escape
 * button, Telegram's `/interrupt`), which the daemon used to drop with a log
 * line only, so the sender could not tell that its Escape never arrived and a
 * client that reports success (Telegram's "Interrupt sent") reported it falsely.
 */
export const INPUT_NOT_DELIVERED_ERROR_CODE = 'INPUT_NOT_DELIVERED';

/** The `message` of an `INPUT_NOT_DELIVERED` error: what the user is told. */
export const INPUT_NOT_DELIVERED_MESSAGE =
  'Input was not delivered: the terminal is not accepting input.';

/** Details attached to an `INPUT_NOT_DELIVERED` error; `messageId` is the
 *  failed input's own message id, when the client sent one. */
export interface InputNotDeliveredErrorDetails {
  readonly sessionId: UUID;
  readonly messageId?: UUID | undefined;
}

/** Batch of messages to replay on session resume */
export interface ReplayBatchMessage {
  readonly type: 'replay_batch';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  /** Messages to replay */
  readonly messages: readonly ProtocolMessage[];
  /** Whether this is the last batch (all messages replayed) */
  readonly isComplete: boolean;
}

/** Request to expand a truncated bullet */
export interface BulletExpandRequestMessage {
  readonly type: 'bullet_expand_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  /** The bullet ID to expand */
  readonly bulletId: number;
}

/** Response with full bullet content */
export interface BulletExpandResponseMessage {
  readonly type: 'bullet_expand_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** The bullet ID this responds to */
  readonly bulletId: number;
  /** Full untruncated content of the bullet */
  readonly fullContent: string;
  /** ID of the request message this responds to */
  readonly requestId: UUID;
}

/** Request list of discoverable sessions */
export interface SessionListRequestMessage {
  readonly type: 'session_list_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Whether to include external sessions from transcript files. When omitted or false, only daemon-managed sessions are returned. */
  readonly includeExternal?: boolean | undefined;
}

/** Response with list of discoverable sessions */
export interface SessionListResponseMessage {
  readonly type: 'session_list_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /**
   * Discovered sessions. On the relay, chatAcceptance is true only on the attachable
   * child's own row when its verified list socket negotiated chat_acceptance for this peer
   * (#1893). Absent or false means use the short unconfirmed-delivery wait.
   */
  readonly sessions: readonly DiscoverableSession[];
  /** ID of the request this responds to */
  readonly requestId: UUID;
  /** Other daemon ports on this machine (for auto-connect) */
  readonly daemonPorts?: readonly number[];
  /** Hosting machine; every entry's machineId matches it when present (#1234). */
  readonly machine?: MachineDescriptor | undefined;
}

/**
 * The repositories of the machine's recent sessions (#1236 phase C, ADR 0036), for a client to
 * offer "new session in repository X on machine Y". Part of the `workspaces` capability: a daemon
 * that does not list it does not answer, so a client checks `hubSupport(ack, ['workspaces'])` first.
 */
export interface RecentRepositoriesRequestMessage {
  readonly type: 'recent_repositories_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** How many to return: 1 to 20 as asked; above 20 is 20; absent or anything else is 10. */
  readonly limit?: number | undefined;
}

/** One repository a recent session ran in (#1236 phase C). */
export interface RecentRepository {
  /** The repository's main worktree (a submodule or a separate-git-dir checkout is its own). */
  readonly repository: string;
  /** Its directory name, for display. */
  readonly name: string;
  /** The last time a session ran in it: when the session ended, or the time of the answer while one runs. */
  readonly lastUsedAt: Timestamp;
}

/**
 * The answer to a {@link RecentRepositoriesRequestMessage}: most recently used first, each once.
 * A list the deadline cut short is not marked: it is a convenience, and a client can always ask
 * for a path instead.
 */
export interface RecentRepositoriesResponseMessage {
  readonly type: 'recent_repositories_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly repositories: readonly RecentRepository[];
}

/**
 * Which profiles a device may start a session in (#1749, capability `session_profiles`).
 * `directory` is checked as a create checks it; absent means the home directory.
 */
export interface SessionProfilesRequestMessage {
  readonly type: 'session_profiles_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly directory?: string | undefined;
}

/** The answer to a {@link SessionProfilesRequestMessage} (#1749). */
export interface SessionProfilesResponseMessage {
  readonly type: 'session_profiles_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  /** The built-in default first, then every selectable profile in configuration order. */
  readonly profiles: readonly { id: string; label: string; harnesses: readonly HarnessId[] }[];
  /**
   * The profile a create in the directory gets, and why; absent when that profile is not
   * selectable (a hidden one is never named), so the client asks the person to choose.
   */
  readonly default?: { id: string; source: 'folder' | 'machine_default' | 'built_in' } | undefined;
  /** Set, with an empty `profiles`, for a directory a create refuses or a configuration error. */
  readonly refused?: 'directory_invalid' | 'profiles_invalid' | undefined;
}

export type ProfileLoginState = 'signed_in' | 'signed_out' | 'not_own_login' | 'unknown';
export type ProfileLoginSource =
  | 'ANTHROPIC_API_KEY'
  | 'apiKeyHelper'
  | '/login managed key'
  | 'configDirectory'
  | 'other';
export type ProfileLoginReason = 'harness_missing' | 'timeout' | 'not_checked' | 'error';

export interface ProfileStatusHarness {
  readonly harness: HarnessId;
  readonly expects: string;
  readonly login: ProfileLoginState;
  readonly source?: ProfileLoginSource | undefined;
  readonly reason?: ProfileLoginReason | undefined;
  readonly checkedAt?: string | undefined;
}

export interface ProfileStatusEntry {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly selectable: boolean;
  readonly harnesses: readonly ProfileStatusHarness[];
}

export type ProfileStatusRefusal = 'unknown_profile' | 'profiles_invalid';

/** List the reported model and effort choices for a profile (ADR 0056). */
export interface SessionChoicesRequestMessage {
  readonly type: 'session_choices_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly profileId: string;
  readonly harness: HarnessId;
}

export interface SessionChoicesResponseMessage {
  readonly type: 'session_choices_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly profileId: string;
  readonly harness: HarnessId;
  readonly status: SessionChoicesStatus;
  readonly models: readonly SessionModelChoice[];
  readonly observedAt: Timestamp;
}

/** Request sign-in status for every remotely visible profile (#1816 / #1749, capability `profile_status`). */
export interface ProfileStatusRequestMessage {
  readonly type: 'profile_status_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
}

/** Re-run effective-login check for one profile (rate-limited per profile and revision). */
export interface ProfileCheckRequestMessage {
  readonly type: 'profile_check_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly profileId: string;
}

export interface ProfileStatusResponseMessage {
  readonly type: 'profile_status_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly profiles: readonly ProfileStatusEntry[];
  readonly refused?: ProfileStatusRefusal | undefined;
}

export interface ProfileSettingsHarness {
  readonly harness: HarnessId;
  readonly expects: string;
}

export interface ProfileSettingsClaudeRules {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
  readonly hookCounts: Readonly<Record<string, number>>;
}

export interface ProfileSettingsCodexRules {
  readonly approvalPolicy?: string | undefined;
  readonly sandboxMode?: string | undefined;
  readonly modelProvider?: string | undefined;
}

export interface ProfileSettingsRules {
  readonly claude?: ProfileSettingsClaudeRules | undefined;
  readonly codex?: ProfileSettingsCodexRules | undefined;
}

export interface ProfileSettingsRulesError {
  readonly claude?: 'missing' | 'invalid' | undefined;
  readonly codex?: 'missing' | 'invalid' | undefined;
}

/** Request read-only settings and harness rules for one remotely visible profile. */
export interface ProfileSettingsRequestMessage {
  readonly type: 'profile_settings_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly profileId: string;
}

export interface ProfileSettingsResponseMessage {
  readonly type: 'profile_settings_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly profileId: string;
  readonly defaultHarness?: HarnessId | undefined;
  readonly harnesses: readonly ProfileSettingsHarness[];
  readonly args: readonly string[];
  readonly envCount: number;
  readonly folderCount: number;
  readonly isMachineDefault: boolean;
  readonly visible: boolean;
  readonly selectable: boolean;
  readonly rules?: ProfileSettingsRules | undefined;
  readonly rulesError?: ProfileSettingsRulesError | undefined;
  readonly rulesTruncated?: true | undefined;
  readonly refused?: ProfileStatusRefusal | undefined;
}

export type ProfileGuideAction = 'add' | 'login' | 'rename' | 'remove' | 'list';

export interface ProfileGuideStep {
  readonly text: string;
  readonly command?: string | undefined;
}

export type ProfileGuideRefusal =
  | 'id_invalid'
  | 'id_taken'
  | 'label_email'
  | 'label_invalid'
  | 'unknown_profile'
  | 'in_use'
  | 'machine_default'
  | 'directory_invalid'
  | 'request_invalid'
  | 'profiles_invalid';

/** Validate guide inputs and return exact terminal commands without changing configuration. */
export interface ProfileGuideRequestMessage {
  readonly type: 'profile_guide_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly action: ProfileGuideAction;
  readonly profileId?: string | undefined;
  readonly label?: string | undefined;
  readonly harnesses?: readonly HarnessId[] | undefined;
  readonly expects?: string | undefined;
  readonly directory?: string | undefined;
}

export interface ProfileGuideResponseMessage {
  readonly type: 'profile_guide_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly steps?: readonly ProfileGuideStep[] | undefined;
  readonly refused?: ProfileGuideRefusal | undefined;
}

export const PROFILE_USAGE_OUTCOMES = [
  'refreshed',
  'reread',
  'too_soon',
  'no_live_session',
  'not_applicable',
  'timeout',
  'error',
] as const;
export type ProfileUsageOutcome = (typeof PROFILE_USAGE_OUTCOMES)[number];
export interface ProfileUsageWindow {
  readonly id: string;
  readonly lengthMinutes?: number;
  readonly usedPercent?: number;
  /** Unix epoch seconds (matching daemon producers, usage warnings, and protocol fixtures); `observedAt` is Unix ms. */
  readonly resetsAt?: number;
  readonly source: 'claude' | 'codex';
  readonly observedAt: number;
}
export interface ProfileUsageRow {
  readonly id: string;
  readonly label: string;
  readonly refreshSource: 'claude' | 'codex' | null;
  readonly billing: 'subscription' | 'api_key' | 'unknown' | 'unreported';
  readonly windows: readonly ProfileUsageWindow[];
  readonly buckets?: readonly {
    readonly id: string;
    readonly windows: readonly ProfileUsageWindow[];
  }[];
  readonly ordinaryUsageAllowed?: boolean | null;
  readonly limitReached?: string | null;
  readonly plan?: string;
  readonly planDeclared?: 'subscription';
  readonly sameAccountAs?: readonly string[];
  readonly sameAccount?: boolean;
  readonly accountChangedAt?: number;
  readonly refreshedAt?: number;
  readonly thresholds: { readonly warn: number; readonly offer: number };
}
export interface ProfileUsageRequestMessage {
  readonly type: 'profile_usage_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
}
export interface ProfileUsageRefreshRequestMessage {
  readonly type: 'profile_usage_refresh_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly profileId: string;
}
export interface ProfileUsageResponseMessage {
  readonly type: 'profile_usage_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
  readonly profiles: readonly ProfileUsageRow[];
  readonly refresh?: { readonly id: string; readonly outcome: ProfileUsageOutcome };
}
export interface ProfileUsageUpdateMessage {
  readonly type: 'profile_usage_update';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly profiles: readonly ProfileUsageRow[];
}

export function createProfileUsageRequest(): ProfileUsageRequestMessage {
  return { type: 'profile_usage_request', id: generateId(), timestamp: now() };
}
export function createProfileUsageRefreshRequest(
  profileId: string,
): ProfileUsageRefreshRequestMessage {
  return { type: 'profile_usage_refresh_request', id: generateId(), timestamp: now(), profileId };
}

/**
 * One atomic rotation event (#438): the PTY's bound Claude session rotated —
 * the user ran `/clear` or `/resume` inside the PTY, starting a NEW transcript
 * under a new Claude session id. (`/compact` does NOT rotate — it keeps the
 * same id and appends in place — so it never produces this message.)
 *
 * Replaces the former non-atomic pair `session_reset` + `transcript_binding_
 * changed`. On receipt, a client that owns this session clears its messages
 * AND all pending questions for the session (answers to the old session's
 * prompts would be refused as STALE_BINDING anyway), swaps the binding to the
 * new (claudeSessionId, transcriptPath), and re-fetches the new transcript so
 * the next answer carries the new id.
 */
export interface SessionRotatedMessage {
  readonly type: 'session_rotated';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Remi session id whose Claude binding rotated (unchanged across rotation). */
  readonly sessionId: UUID;
  /** Claude session id before the rotation, if known. */
  readonly oldClaudeSessionId?: UUID | undefined;
  /** The new Claude session id Claude is now writing under. */
  readonly newClaudeSessionId: UUID;
  /** Absent when the daemon withholds it (a profile session, #1748). */
  readonly newTranscriptPath?: string | undefined;
  /** Diagnostic: what triggered the rotation. */
  readonly reason: 'clear' | 'resume' | 'restart';
}

/** One selectable view a session exposes: a subagent's chat (epic #499 phase 3). */
export interface SessionViewMeta {
  /** The subagent's agent_id; the client echoes it back to load that view. */
  readonly agentId: string;
  /** e.g. "general-purpose", "Explore", "pr-review-toolkit:code-reviewer". */
  readonly agentType: string;
  /** false once the subagent finished (its transcript stays viewable). */
  readonly active: boolean;
}

/**
 * Daemon -> client push: the subagent conversations a session has spawned, so
 * the client can switch the displayed view to a subagent's chat. The main
 * conversation is always implicitly available; this lists only the subagents.
 */
export interface SessionViewsMessage {
  readonly type: 'session_views';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** The Remi session these views belong to. */
  readonly sessionId: UUID;
  readonly subagents: readonly SessionViewMeta[];
}

/** Token usage information from a transcript entry */
export interface TranscriptUsage {
  readonly input_tokens?: number | undefined;
  readonly output_tokens?: number | undefined;
}

/** Transcript-sourced content message (Phase 2 of two-phase delivery) */
export interface TranscriptContentMessage {
  readonly type: 'transcript_content';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly sessionId: UUID;
  /** Unique transcript entry UUID from Claude Code */
  readonly entryUuid: string;
  /** Message role */
  readonly role: 'user' | 'assistant';
  /** Clean text content (text blocks only, no thinking/tool_use) */
  readonly content: string;
  /** Tool names invoked in this turn */
  readonly tools?: readonly string[] | undefined;
  /** Model used (assistant entries only) */
  readonly model?: string | undefined;
  /** Whether thinking blocks were present */
  readonly hadThinking?: boolean | undefined;
  /** Token usage (if available) */
  readonly usage?: TranscriptUsage | undefined;
  /** Structured message with bullets */
  readonly message: StructuredMessage;
  /** Whether this updates a previously sent entry */
  readonly isUpdate: boolean;
  /** Raw content blocks from the transcript entry (Text, ToolUse, ToolResult) */
  readonly contentBlocks?: readonly TranscriptContentBlock[];
  /**
   * Who submitted a `user` entry (M2): `agent` for input the delegating parent sent through the
   * worker's inbox, `human` for a person's. Absent for unknown or historical provenance; `role`
   * and the nested `message.sender` keep their meaning.
   */
  readonly sender?: 'agent' | 'human' | undefined;
}

/** A content block from the Claude Code transcript */
export interface TranscriptContentBlock {
  readonly type: 'text' | 'tool_use' | 'tool_result';
  /** Text content (for type=text) */
  readonly text?: string;
  /** Tool use ID (for type=tool_use) */
  readonly toolUseId?: string;
  /** Tool name (for type=tool_use or tool_result) */
  readonly toolName?: string;
  /** Tool input as JSON string (for type=tool_use) */
  readonly toolInput?: string;
  /** Tool output (for type=tool_result, truncated) */
  readonly toolOutput?: string;
  /** Whether tool execution failed (for type=tool_result) */
  readonly isError?: boolean;
}

/** Request to load transcript history for an external session */
export interface TranscriptLoadRequestMessage {
  readonly type: 'transcript_load_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID of the external transcript session to load */
  readonly sessionId: string;
}

/** Signals that all transcript content for a load request has been sent */
export interface TranscriptLoadCompleteMessage {
  readonly type: 'transcript_load_complete';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID that was loaded */
  readonly sessionId: string;
  /** Number of messages sent */
  readonly messageCount: number;
  /** ID of the original request */
  readonly requestId: UUID;
}

/** Terminal resize event from attached CLI client */
export interface TerminalResizeMessage {
  readonly type: 'terminal_resize';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** New terminal column count */
  readonly cols: number;
  /** New terminal row count */
  readonly rows: number;
}

/**
 * Where a new session should run (#1236, ADR 0036): a repository on the hub's machine and,
 * optionally, a new worktree the hub creates on a new branch.
 */
export interface WorkspaceRequest {
  /**
   * A directory in a git repository on the hub's machine: its top level, a directory inside it, or
   * one of its linked worktrees. Absolute, or under `~` (the hub's home).
   */
  readonly repository: string;
  /**
   * A new worktree on the new branch `branch`, made from `base` (a branch, tag or commit; default:
   * the main worktree's `HEAD`). Absent: the session starts in the repository's main worktree; to
   * start in an existing worktree, send its path as `directory` with no `workspace`.
   */
  readonly worktree?: { readonly branch: string; readonly base?: string | undefined } | undefined;
}

/**
 * The workspace a session was started in (#1236, ADR 0036), as the hub resolved it when it made
 * it. Not `SessionGitWorkspace` (types.ts), which is what git says about a session's directory now.
 */
export interface SessionWorkspace {
  /** The repository's main worktree, whichever directory the request named. */
  readonly repository: string;
  /** Where the session runs: the main worktree, or the new worktree. */
  readonly directory: string;
  /** For a new worktree: its branch, and the commit it was made from. */
  readonly worktree?: { readonly branch: string; readonly base: string } | undefined;
}

/** Request to create a new session (Claude Code unless `harness` says otherwise) */
export interface CreateSessionRequestMessage {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** Explicit profile choice; requires the session_profiles capability. */
  readonly profile?: string | undefined;
  readonly type: 'create_session_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Working directory for the new session */
  readonly directory?: string;
  /**
   * The harness to start (#1179). Absent means Claude. A daemon older than
   * this field ignores it and starts Claude, so a client checks
   * `HelloAckMessage.harnesses` first. The daemon refuses a harness it does not
   * offer without spawning anything.
   */
  readonly harness?: HarnessId | undefined;
  /**
   * Extra arguments for the harness (#1179), validated by the daemon against
   * that harness's remote allowlist and appended after `--` to the child's
   * command line, so they can never be read as remi flags.
   */
  readonly args?: readonly string[] | undefined;
  /**
   * Where to start the session (#1236): a repository, and optionally a new worktree the hub makes.
   * A daemon older than this field ignores it and starts the session in `directory`, so a client
   * checks for the `workspaces` capability first (`hubSupport`, ADR 0035) and sets `directory` to
   * `workspace.repository`; the daemon refuses a request whose `directory` names another place.
   */
  readonly workspace?: WorkspaceRequest | undefined;
}

/** Response after creating a new session */
export interface CreateSessionResponseMessage {
  readonly code?: string | undefined;
  /** Visible configured profile of the created session, if any. */
  readonly profile?: SessionProfileRef | undefined;
  readonly type: 'create_session_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID of the newly created session (present on success) */
  readonly sessionId?: UUID;
  /** Whether creation succeeded */
  readonly success: boolean;
  /** Error message if creation failed */
  readonly error?: string;
  /** ID of the original request */
  readonly requestId: UUID;
  /** Port of the new daemon (when session was spawned on a new daemon) */
  readonly port?: number;
  /**
   * What a success does not say, one line each: for a harness started without a terminal that may
   * stop at a prompt only a terminal can answer (Codex's Update and Trust prompts, #1179), the
   * daemon cannot know the session reached its prompt, so it says so and what to do; for a workspace
   * (#1236), a worktree git made but then reported an error for (a hook or filter in the repository).
   * `success` means the session daemon was spawned and registered, never that the harness is ready.
   * Absent when there is nothing to add, and for a refusal.
   */
  readonly notice?: string | undefined;
  /** The workspace the session was started in, when the request named one (#1236). */
  readonly workspace?: SessionWorkspace | undefined;
}

/** Request to resume a dead/ended Claude Code session */
export interface ResumeSessionRequestMessage {
  readonly type: 'resume_session_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Remi session ID or Claude session ID of the session to resume */
  readonly sessionId: string;
}

/** Response after attempting to resume a session */
export interface ResumeSessionResponseMessage {
  readonly type: 'resume_session_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID to use (existing if still alive, or newly created). Present on success. */
  readonly sessionId?: UUID;
  /**
   * Port of the child session daemon a HUB started for the resume (#1129), present only on a
   * success from a hub. The session runs in that other process, not in the one that answered, so a
   * client does not open `sessionId` on this connection: it learns of the session through the
   * session list's `daemonPorts` and a direct connection, as it does for a `create_session_response`
   * with a port. Absent when the answering daemon resumed the session itself (a session daemon or a
   * wrapper) and on a failure, so absence means the session is on this connection. Additive: an
   * older hub refuses the request instead (`UNSUPPORTED`), and an older client ignores the field.
   */
  readonly port?: number;
  /** Whether resume succeeded */
  readonly success: boolean;
  /** Error message if resume failed */
  readonly error?: string;
  /**
   * Machine-readable failure code, from the same vocabulary as the `error`
   * frame's `code` (e.g. `'UNSUPPORTED'`). Present only on failures that have
   * a stable code; absent on success and on older daemons, so clients must
   * keep treating `error` as the human-readable fallback (#1124). Today only a
   * daemon that hosts another harness than Claude sets it (`UNSUPPORTED`); a
   * hub used to (#1124) and now starts a child session daemon (#1129).
   *
   * No client reads this field yet: the web client shows `error` only
   * (`App.tsx`, `resume_session_response` case), and the Telegram adapter does
   * the same. It exists so a client can start branching on it without a
   * protocol change.
   */
  readonly errorCode?: string;
  /** ID of the original request */
  readonly requestId: UUID;
}

/** Authentication challenge from server to client */
export interface AuthChallengeMessage {
  readonly type: 'auth_challenge';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Base64-encoded 32-byte random challenge nonce */
  readonly challenge: string;
  /** Server's public key fingerprint for display */
  readonly serverFingerprint: string;
  /** Base64-encoded server Ed25519 public key */
  readonly serverPublicKey: string;
  /**
   * Retired v1 relay key-exchange fields (#1202, ADR 0034 section 14).
   * Retained only for additive wire/read compatibility at PROTOCOL_VERSION 1.
   * Current direct auth never emits them; relay v2 uses its own signed handshake.
   */
  readonly relayEphemeralKey?: string;
  readonly relayKexSignature?: string;
  /**
   * Retired v1 answer-key announcement, retained only for historical wire reads.
   * Current daemon startup neither creates the old key file nor advertises this field.
   */
  readonly answerEncryptionKey?: string;
}

/** Authentication response from client to server */
export interface AuthResponseMessage {
  readonly type: 'auth_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Base64-encoded client Ed25519 public key */
  readonly clientPublicKey: string;
  /** Base64-encoded Ed25519 signature of the challenge */
  readonly signature: string;
  /** Client's fingerprint for display */
  readonly clientFingerprint: string;
  /**
   * Retired v1 relay key-exchange fields: decode/additive compatibility only.
   * They grant no authority and are not used by direct Ed25519 verification.
   */
  readonly relayEphemeralKey?: string;
  readonly relayKexSignature?: string;
  /**
   * The `nonce` of a pairing link the phone scanned (#1275, ADR 0037). It ties this key's first
   * connection to the `remi pair` that showed the code; it authorizes nothing. Not signed: the trust
   * step is the person comparing fingerprints at the machine. Sent only by a key not yet authorized.
   */
  readonly pairingNonce?: string | undefined;
  /**
   * The name the person gave this device, shown at the terminal: 1 to 64 Unicode code points, with
   * nothing `escapeUnsafeText` writes out and no `"` or `\` (`isPlainPairingText`). It names the
   * device; it proves nothing.
   */
  readonly pairingLabel?: string | undefined;
}

/** Authentication result from server to client */
export interface AuthResultMessage {
  readonly type: 'auth_result';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Whether authentication succeeded */
  readonly success: boolean;
  /**
   * Error code if failed: UNKNOWN_KEY (pending local approval, #873), INVALID_SIGNATURE,
   * FINGERPRINT_MISMATCH, NO_PENDING_CHALLENGE, VERIFICATION_ERROR, INVALID_KEY_DATA,
   * PENDING_QUEUE_FULL, AUTH_STORE_ERROR, SERVER_SIGN_ERROR; and for a pairing code (#1275,
   * ADR 0037): PAIRING_PENDING (claimed, the person has not decided: retry), PAIRING_REJECTED,
   * PAIRING_CANCELLED, PAIRING_EXPIRED, PAIRING_USED (another key claimed it), PAIRING_UNKNOWN,
   * PAIRING_MALFORMED.
   */
  readonly error?: string;
  /** Server's signature of the challenge (for mutual authentication) */
  readonly serverSignature?: string;
}

/** Raw PTY output - broadcasts terminal bytes to remote attached clients */
export interface RawPtyOutputMessage {
  readonly type: 'raw_pty_output';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Base64-encoded raw PTY bytes */
  readonly data: string;
  /** Session ID this output belongs to */
  readonly sessionId: UUID;
}

/** Request to kill (terminate) a session by ID */
export interface KillSessionRequestMessage {
  readonly type: 'kill_session_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID to kill */
  readonly sessionId: UUID;
}

/** Response after killing a session */
export interface KillSessionResponseMessage {
  readonly type: 'kill_session_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Whether the kill succeeded */
  readonly success: boolean;
  /** Error message if kill failed */
  readonly error?: string;
  /** ID of the original request */
  readonly requestId: UUID;
}

/** Request to detach from a session without killing it (tmux-style) */
export interface DetachSessionMessage {
  readonly type: 'detach_session';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID to detach from */
  readonly sessionId: UUID;
}

/**
 * Acknowledgment that a detach was processed. The daemon sends it to the requester and, for a
 * successful detach, to every other client that was attached to the session (no request id ties
 * it to a request; M2, RV-M2-r2 #4). It does not close the connection: a client that gets a
 * successful one for its attached session treats that attachment as ended.
 */
export interface DetachSessionAckMessage {
  readonly type: 'detach_session_ack';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Session ID that was detached */
  readonly sessionId: UUID;
  /** Whether the detach succeeded */
  readonly success: boolean;
  /** Error message if detach failed */
  readonly error?: string;
}

/**
 * Per-device push preferences (#968). Which CLASSES of push this device wants;
 * the daemon filters its per-token fan-out by these before sending.
 *
 * The client cannot mute APNS on its own — the push path is daemon -> signaling
 * Worker -> APNS and never consults the client — so a device's preference is
 * only real once the daemon stores and honors it. That is what this carries.
 *
 * Absent (or an absent field) means "wants it": an older client that never
 * sends preferences keeps receiving everything, exactly as before.
 *
 * Deliberately does NOT cover two other push classes:
 *   - subagent alerts, which already have a user-facing control (they fire only
 *     on the user's own `[notifications] subagent_alert` patterns);
 *   - question DISMISSALS, which are quiet `content-available` pushes that clear
 *     an already-delivered card. Muting those would strand a card on the lock
 *     screen of the very device that asked for less noise.
 */
export interface PushPreferences {
  /** Push when Claude needs an answer (permission prompts, escalations). */
  readonly questions?: boolean;
  /** Push the last assistant message when a long turn ends (#914). */
  readonly turnComplete?: boolean;
  /** Push when Claude Code's auto-mode classifier blocks a tool call
   *  (`PermissionDenied`, #1126). Informational: nothing to answer. */
  readonly harnessDenied?: boolean;
  /** Push when a turn ends on an API error (usage or rate limit,
   *  authentication, and similar: Claude Code's `StopFailure`, #1153).
   *  Informational: nothing to answer. Defaults ON, and
   *  `notifications.on_turn_complete = false` does not mute it. */
  readonly turnFailed?: boolean;
  readonly usageWarning?: boolean;
}

/** Register a device token for push notifications */
export interface RegisterDeviceTokenMessage {
  readonly type: 'register_device_token';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** APNS or FCM device token */
  readonly token: string;
  /** Device platform */
  readonly platform: 'ios' | 'android';
  /**
   * Which push classes this device wants (#968). Omitted = all of them.
   *
   * Registration is idempotent and keyed by token, so changing a toggle in the
   * app is just a re-send of this message with new preferences — no separate
   * update message, and no way for the two to drift apart.
   */
  readonly pushPrefs?: PushPreferences;
}

/**
 * Unregister a device token (#690). Sent only on explicit user removal of a
 * server/machine from the app — NOT on ordinary disconnect or app suspension,
 * both of which must keep pushing to a suspended device. See handleDisconnect
 * / handleDisconnectAll in the web client.
 */
export interface UnregisterDeviceTokenMessage {
  readonly type: 'unregister_device_token';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** APNS or FCM device token to remove */
  readonly token: string;
}

/**
 * Daemon notifies attached clients that a newer remi binary is on disk.
 *
 * The running wrapper is locked to its startup-time code and cannot be
 * hot-swapped without disrupting the user's PTY session. This message
 * lets the client surface a "restart this session to pick up vNEW"
 * banner so the user knows their fix landed but is not yet live.
 *
 * Fired at most once per wrapper lifetime by the on-disk binary watcher
 * (cli/update-watcher.ts). Issue #287.
 */
export interface DaemonUpdateAvailableMessage {
  readonly type: 'daemon_update_available';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Version this wrapper is running. */
  readonly currentVersion: string;
  /**
   * Path of the binary detected as updated. Useful for diagnostics if
   * the user has multiple remi installs (Homebrew vs npm vs symlink).
   */
  readonly binaryPath: string;
}

/**
 * One unanswered question surfaced in the hub census (#786/#787): one entry
 * per pending question across every live child session daemon, sourced from
 * each session's live-sessions registry entry (`LiveSessionEntry.pendingQuestions`,
 * packages/daemon/src/session/session-registry-file.ts). Drives the macOS
 * menu-bar app's native notifications (#786) and needs-attention icon state
 * (#787) — the app is a query-mode client with no other way to learn a
 * question is pending.
 */
export interface HubPendingQuestion {
  /** Question id, matching the owning session's `Question.id`. */
  readonly id: UUID;
  /** Session the question belongs to. */
  readonly sessionId: UUID;
  /** The owning session's human-readable name (registry entry's `name`). */
  readonly sessionName: string;
  /** Short human label, e.g. "Permission: Bash" or a truncated question text
   *  (see `buildPendingQuestionLabel` in the daemon package). */
  readonly label: string;
  /** When the question first became pending (ISO8601). */
  readonly createdAt: Timestamp;
}

/**
 * Whether the hub's login-service artifact (`remi --install`'s LaunchAgent
 * plist on macOS, systemd user unit on Linux) exists on disk (#788).
 * `'installed'` means the hub restarts automatically after logout/reboot;
 * `'none'` means it runs only for the lifetime of the process that started
 * it. Omitted entirely on platforms `--install` does not support.
 */
export type HubAutostartState = 'installed' | 'none';

/**
 * Hub connection/session census (#650, epic #648): the daemon half of the
 * menu-bar icon state. Sent by HUB-MODE daemons only — to a connection right
 * after its hello_ack, and broadcast to all connections whenever the counts
 * change (client connect/disconnect, child session registered/removed,
 * autostart install/uninstall). Query-mode clients (remi ls, the menu-bar
 * app itself) receive it but are never counted. Pre-#650 clients drop it via
 * isValidMessage.
 */
export interface HubStatusMessage<Level1 extends string = string> {
  readonly type: 'hub_status';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Non-query clients whose transport peer is a loopback address. */
  readonly localClients: number;
  /** Non-query clients on non-loopback peers, plus relay-attached clients. */
  readonly remoteClients: number;
  /** Live child session daemons (live-sessions registry census). */
  readonly sessions: number;
  /** REMI_VERSION of the hub process. */
  readonly hubVersion: string;
  /**
   * Total pending questions across every live child session (#786/#787).
   * Optional: absent on a hub predating this field, and safely ignored by a
   * pre-#786 client (isValidMessage only checks `type`).
   */
  readonly pendingQuestions?: number;
  /**
   * The pending questions themselves (#786/#787). #787's icon state only
   * needs `pendingQuestions`' count; #786's native notifications need this
   * list to diff by id (new question -> post, disappeared id -> withdraw).
   */
  readonly questions?: readonly HubPendingQuestion[];
  /**
   * Autostart state (#788), OPTIONAL so older hubs (pre-#788) still decode
   * cleanly on newer clients. Absent means "unknown", not "none" — clients
   * should treat it the same as a hub too old to report it.
   */
  readonly autostart?: HubAutostartState;
  /**
   * Level 1 keep-awake on this Mac (#1805 MH4), OPTIONAL and sent only to a connection that the
   * hub listed `keep_awake_status` for: a signed device on an actual loopback, direct, public
   * listener. Every other peer keeps the shape above. Absent means unknown.
   */
  readonly keepAwake?: HubKeepAwakeStatus<Level1>;
}

/** A recent project directory aggregated from session history */
export interface RecentDirectory {
  /** Absolute path */
  readonly directory: string;
  /** ISO timestamp of last use */
  readonly lastUsed: Timestamp;
  /** Number of sessions that used this directory */
  readonly sessionCount: number;
  /** basename(directory) for display */
  readonly displayName: string;
}

/** Request session history (recent directories) */
export interface SessionHistoryRequestMessage {
  readonly type: 'session_history_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** Max number of directories to return */
  readonly limit?: number;
}

/** Response with recent directories */
export interface SessionHistoryResponseMessage {
  readonly type: 'session_history_response';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly directories: readonly RecentDirectory[];
  readonly requestId: UUID;
}

/**
 * Serialize a protocol message to JSON string.
 * Throws if message is invalid.
 */
export function serialize(message: ProtocolMessage): string {
  if (message.type.startsWith('session_terminal_'))
    return encodeTerminalViewFrame(message as TerminalViewMessage);
  if (message.type.startsWith('file_fetch_'))
    return encodeFileDownloadFrame(message as import('./file-download.ts').FileDownloadMessage);
  if (message.type.startsWith('browser_link_'))
    return encodeBrowserLinkFrame(message as import('./browser-links.ts').BrowserLinkMessage);
  if (message.type === 'chat_submit_request' || message.type === 'chat_submit_result')
    return encodeStructuredChatFrame(message);
  if (message.type === 'composer_submit_request' || message.type === 'composer_submit_result')
    return encodeComposerFrame(message);
  if (message.type === 'composer_clear_request' || message.type === 'composer_clear_result')
    return encodeComposerClearFrame(message);
  if (message.type === 'image_insert_request' || message.type === 'image_insert_result')
    return encodeImageInsertionFrame(message);
  if (message.type.startsWith('image_upload_'))
    return encodeImageStagingFrame(message as import('./image-staging.ts').ImageStagingMessage);
  return JSON.stringify(message);
}

/**
 * Deserialize a JSON string to protocol message.
 * Returns null if parsing fails or message is invalid.
 */
export function deserialize(data: string): ProtocolMessage | null {
  if (isTerminalViewCandidate(data)) {
    const terminal = decodeTerminalViewFrame(data);
    // Extended terminal traffic is consumed on the dedicated secure pane path.
    // The legacy protocol dispatch never receives a styled picture or a page.
    if (terminal && terminal.type in MESSAGE_DIRECTION) return terminal as ProtocolMessage;
    return null;
  }
  if (isFileDownloadCandidate(data)) return decodeFileDownloadFrame(data);
  if (isBrowserLinkCandidate(data)) return decodeBrowserLinkFrame(data);
  if (isStructuredChatCandidate(data)) return decodeStructuredChatFrame(data);
  if (isComposerCandidate(data)) return decodeComposerFrame(data);
  if (isComposerClearCandidate(data)) return decodeComposerClearFrame(data);
  // Stage frames never pass through the permissive legacy parser (#1170).
  if (isImageStagingCandidate(data)) return decodeImageStagingFrame(data);
  if (isImageInsertionCandidate(data)) return decodeImageInsertionFrame(data);
  try {
    const parsed: unknown = JSON.parse(data);
    // Inspect the original spelling before choosing a protocol. JSON.parse's
    // last-key-wins behavior must not hide native_answer under legacy answer.
    if (!hasUniqueRootType(data)) return null;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>)['type'] === 'native_answer'
    ) {
      return decodeNativeAnswer(data);
    }
    // Settings requests are decoded strictly from the original text (#1805, ADR 0052).
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      isConfigMessageType((parsed as Record<string, unknown>)['type'])
    ) {
      const type = (parsed as Record<string, unknown>)['type'];
      if (type === 'config_read_request' || type === 'config_write_request')
        return decodeConfigRequest(data);
      return isValidConfigResponse(parsed) ? parsed : null;
    }
    const record = choiceRecord(parsed);
    if (
      record?.['type'] === 'session_choices_request' ||
      record?.['type'] === 'session_choices_response'
    ) {
      parseStrictJson(data, 1024 * 1024, 32768);
    }
    if (
      record?.['type'] === 'session_controls_update_request' ||
      record?.['type'] === 'session_controls_update_result'
    ) {
      parseStrictJson(data, 128 * 1024, 64);
    }
    if (
      record?.['type'] === 'create_session_request' &&
      !hasUniqueRootKeys(data, ['model', 'effort'])
    )
      return null;
    if (record?.['type'] === 'create_session_response' && !hasUniqueRootKeys(data, ['code']))
      return null;
    if (record?.['type'] === 'hello_ack' && !hasUniqueRootKeys(data, ['controls'])) return null;
    if (
      record?.['type'] === 'handoff_brief_request' ||
      record?.['type'] === 'handoff_brief_result'
    ) {
      parseStrictJson(data, 128 * 1024, 64);
      return isHandoffMessage(parsed) ? parsed : null;
    }
    const usageRows =
      record?.['type'] === 'hello_ack'
        ? [record]
        : record?.['type'] === 'session_list_response' && Array.isArray(record['sessions'])
          ? record['sessions'].map(choiceRecord)
          : [];
    if (usageRows.some((row) => row && Object.hasOwn(row, 'contextUsage'))) {
      try {
        parseStrictJson(data, 1024 * 1024, 32768);
      } catch {
        // An ambiguous frame cannot supply context observations. Keep its session metadata.
        for (const row of usageRows) if (row) Reflect.deleteProperty(row, 'contextUsage');
      }
    }
    if (
      record?.['type'] === 'hello_ack' &&
      (!isWireId(record['sessionId']) || !isContextUsage(record['contextUsage']))
    )
      Reflect.deleteProperty(record, 'contextUsage');
    if (
      record?.['type'] === 'compact_result' &&
      typeof record['code'] === 'string' &&
      !(COMPACT_RESULT_CODES as readonly string[]).includes(record['code'])
    )
      Reflect.deleteProperty(record, 'code');
    if (!isValidMessage(parsed)) {
      return null;
    }
    if (parsed.type === 'session_list_response' && Array.isArray(parsed.sessions)) {
      for (const entry of parsed.sessions) {
        const row = choiceRecord(entry);
        if (row && !isContextUsage(row['contextUsage']))
          Reflect.deleteProperty(row, 'contextUsage');
        if (row?.['controls'] !== undefined && !isSessionControls(row['controls']))
          Reflect.deleteProperty(row, 'controls');
      }
    }
    if (
      parsed.type === 'profile_usage_request' ||
      parsed.type === 'profile_usage_refresh_request' ||
      parsed.type === 'profile_usage_response' ||
      parsed.type === 'profile_usage_update'
    )
      return decodeProfileUsage(parsed);
    return parsed;
  } catch {
    return null;
  }
}

/** Grammar was validated by JSON.parse; scan only root member names, iteratively.
 * Native size/depth limits must not restrict legacy transcripts (#1201). */
export function hasUniqueRootType(data: string): boolean {
  return hasUniqueRootKeys(data, ['type']);
}

function hasUniqueRootKeys(data: string, keys: readonly string[]): boolean {
  let depth = 0;
  let rootKey = false;
  const seen = new Set<string>();
  for (let i = 0; i < data.length; i++) {
    const character = data[i];
    if (character === '"') {
      const start = i;
      for (i++; i < data.length; i++) {
        if (data[i] === '\\') i++;
        else if (data[i] === '"') break;
      }
      if (depth === 1 && rootKey) {
        const key = JSON.parse(data.slice(start, i + 1));
        if (keys.includes(key)) {
          if (seen.has(key)) return false;
          seen.add(key);
        }
        rootKey = false;
      }
    } else if (character === '{' || character === '[') {
      depth++;
      if (depth === 1 && character === '{') rootKey = true;
    } else if (character === '}' || character === ']') {
      depth--;
    } else if (character === ',' && depth === 1) {
      rootKey = true;
    }
  }
  return true;
}

/**
 * The runtime type allowlist {@link isValidMessage} checks incoming messages
 * against, derived from the {@link ProtocolMessageMap} registry (#895)
 * instead of hand-maintained as its own list. Guarded by the golden-equality
 * test in `packages/shared/tests/protocol-registry.test.ts`: if this ever
 * drops a type, `deserialize` silently returns `null` for it repo-wide.
 */
const usageUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const usageId = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/;
const usageWindowId = /^(claude|codex):[a-zA-Z0-9_.:-]{1,82}$/;
const usageBucketId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const usageRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const usageNumber = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;
const usageInteger = (value: unknown): value is number =>
  usageNumber(value) && Number.isSafeInteger(value);
const usageToken = (value: unknown, expression: RegExp): value is string =>
  typeof value === 'string' && expression.test(value);
const usagePlans = new Set([
  'free',
  'go',
  'plus',
  'pro',
  'prolite',
  'promax',
  'team',
  'self_serve_business_prolite',
  'self_serve_business_usage_based',
  'business',
  'ent26',
  'enterprise_cbp_automation',
  'enterprise_cbp_usage_based',
  'enterprise',
  'edu',
  'edu_plus',
  'edu_pro',
  'sci',
  'sci_plus',
  'unknown',
]);
const usageReached = new Set([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);

function decodeUsageWindow(value: unknown): ProfileUsageWindow | undefined {
  if (!usageRecord(value)) return;
  const { id, source, observedAt, usedPercent, lengthMinutes, resetsAt } = value;
  if (
    !usageToken(id, usageWindowId) ||
    (source !== 'claude' && source !== 'codex') ||
    !id.startsWith(`${source}:`) ||
    !usageNumber(observedAt)
  )
    return;
  return {
    id,
    source,
    observedAt,
    ...(usageNumber(usedPercent) && usedPercent <= 100 && { usedPercent }),
    ...(usageInteger(lengthMinutes) && { lengthMinutes }),
    ...(usageInteger(resetsAt) && { resetsAt }),
  };
}
function decodeUsageWindows(value: unknown, max: number): ProfileUsageWindow[] | undefined {
  if (!Array.isArray(value) || value.length > max) return;
  return value.flatMap((item) => {
    const window = decodeUsageWindow(item);
    return window ? [window] : [];
  });
}
function decodeUsageRow(value: unknown): ProfileUsageRow | undefined {
  if (!usageRecord(value)) return;
  const {
    id,
    label,
    billing,
    refreshSource,
    windows,
    buckets,
    thresholds,
    ordinaryUsageAllowed,
    limitReached,
    plan,
    planDeclared,
    sameAccountAs,
    sameAccount,
    accountChangedAt,
    refreshedAt,
  } = value;
  const decoded = decodeUsageWindows(windows, 4);
  if (
    !usageToken(id, usageId) ||
    typeof label !== 'string' ||
    validateProfileLabel(label) ||
    !decoded ||
    !usageRecord(thresholds) ||
    !usageInteger(thresholds['warn']) ||
    !usageInteger(thresholds['offer']) ||
    thresholds['warn'] < 50 ||
    thresholds['warn'] > 99 ||
    thresholds['offer'] < 50 ||
    thresholds['offer'] > 99 ||
    (buckets !== undefined && (!Array.isArray(buckets) || buckets.length > 16))
  )
    return;
  return {
    id,
    label,
    windows: decoded,
    refreshSource: refreshSource === 'claude' || refreshSource === 'codex' ? refreshSource : null,
    billing:
      billing === 'subscription' || billing === 'api_key' || billing === 'unreported'
        ? billing
        : 'unknown',
    thresholds: { warn: thresholds['warn'], offer: thresholds['offer'] },
    ...(Array.isArray(buckets) && {
      buckets: buckets.flatMap((bucket) => {
        if (!usageRecord(bucket) || !usageToken(bucket['id'], usageBucketId)) return [];
        const windows = decodeUsageWindows(bucket['windows'], 2);
        return windows ? [{ id: bucket['id'], windows }] : [];
      }),
    }),
    ...((typeof ordinaryUsageAllowed === 'boolean' || ordinaryUsageAllowed === null) && {
      ordinaryUsageAllowed,
    }),
    ...((limitReached === null ||
      (typeof limitReached === 'string' && usageReached.has(limitReached))) && { limitReached }),
    ...(typeof plan === 'string' && usagePlans.has(plan) && { plan }),
    ...(planDeclared === 'subscription' && { planDeclared }),
    ...(Array.isArray(sameAccountAs) &&
      sameAccountAs.length <= 32 && {
        sameAccountAs: sameAccountAs.filter((related): related is string =>
          usageToken(related, usageId),
        ),
      }),
    ...(typeof sameAccount === 'boolean' && { sameAccount }),
    ...(usageInteger(accountChangedAt) && { accountChangedAt }),
    ...(usageInteger(refreshedAt) && { refreshedAt }),
  };
}
type ProfileUsageMessage =
  | ProfileUsageRequestMessage
  | ProfileUsageRefreshRequestMessage
  | ProfileUsageResponseMessage
  | ProfileUsageUpdateMessage;
function decodeProfileUsage(value: ProfileUsageMessage): ProfileUsageMessage | null {
  const { type, id, timestamp } = value;
  if (!usageToken(id, usageUuid) || timestamp.length > 40) return null;
  const envelope = { id, timestamp };
  if (type === 'profile_usage_request') return { ...envelope, type };
  if (type === 'profile_usage_refresh_request')
    return usageToken(value.profileId, usageId)
      ? { ...envelope, type, profileId: value.profileId }
      : null;
  if (!Array.isArray(value.profiles) || value.profiles.length > 33) return null;
  const profiles = value.profiles.flatMap((raw) => {
    const row = decodeUsageRow(raw);
    return row ? [row] : [];
  });
  if (type === 'profile_usage_update') return { ...envelope, type, profiles };
  if (!usageToken(value.requestId, usageUuid)) return null;
  const { refresh } = value;
  return {
    ...envelope,
    type,
    profiles,
    requestId: value.requestId,
    ...(usageRecord(refresh) &&
      usageToken(refresh.id, usageId) &&
      PROFILE_USAGE_OUTCOMES.includes(refresh.outcome as ProfileUsageOutcome) && {
        refresh: { id: refresh.id, outcome: refresh.outcome },
      }),
  };
}

const VALID_TYPES: ReadonlySet<string> = new Set(Object.keys(MESSAGE_DIRECTION));

/** A non-empty identifier of at most 128 characters (session, request and event ids, M2). */
function isWireId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/**
 * Type guard to check if parsed JSON is a valid protocol message.
 *
 * Exported because `deserialize` validates only the OUTER envelope.
 * `ReplayBatchMessage.messages` is `readonly ProtocolMessage[]` at compile
 * time only, so nested replayed messages reach a consumer's dispatch unchecked
 * and a consumer that recurses into them must validate each one itself (#897).
 * Use this rather than re-deriving the check: a second copy of "what counts as
 * a valid message" is the drift this registry exists to eliminate.
 */
export function isValidMessage(value: unknown): value is ProtocolMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const obj = value as Record<string, unknown>;

  // Must have type, id, timestamp
  if (typeof obj['type'] !== 'string') return false;
  if (typeof obj['id'] !== 'string') return false;
  if (typeof obj['timestamp'] !== 'string') return false;

  if (obj['type'] === 'session_choices_request' || obj['type'] === 'session_choices_response') {
    if (
      !isSessionChoiceText(obj['id']) ||
      typeof obj['profileId'] !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,31}$/.test(obj['profileId']) ||
      !isHarnessId(obj['harness'])
    )
      return false;
    if (obj['type'] === 'session_choices_request') return Object.keys(obj).length === 5;
    const models: unknown = obj['models'];
    return (
      isSessionChoiceText(obj['requestId']) &&
      typeof obj['observedAt'] === 'string' &&
      Array.isArray(models) &&
      models.length <= SESSION_CHOICE_MODELS_MAX &&
      models.every(isSessionModelChoice) &&
      new Set(models.map((model) => model.id)).size === models.length &&
      (obj['status'] === 'listed' ||
        (models.length === 0 &&
          (obj['status'] === 'not_offered' ||
            obj['status'] === 'unavailable' ||
            obj['status'] === 'signed_out')))
    );
  }

  if (
    obj['type'] === 'create_session_request' &&
    ((obj['model'] !== undefined && !isSessionChoiceText(obj['model'])) ||
      (obj['effort'] !== undefined && !isSessionChoiceEffort(obj['effort'])))
  )
    return false;
  if (
    obj['type'] === 'create_session_response' &&
    obj['code'] !== undefined &&
    typeof obj['code'] !== 'string'
  )
    return false;
  if (
    obj['type'] === 'hello_ack' &&
    obj['controls'] !== undefined &&
    (!isWireId(obj['sessionId']) || !isSessionControls(obj['controls']))
  )
    return false;
  if (obj['type'].startsWith('session_terminal_')) {
    if (!(obj['type'] in MESSAGE_DIRECTION)) return false;
    try {
      encodeTerminalViewFrame(obj as unknown as TerminalViewMessage);
      return true;
    } catch {
      return false;
    }
  }

  if (obj['type'] === 'native_answer') {
    try {
      decodeNativeAnswer(encodeNativeAnswer(obj as unknown as NativeAnswer));
      return true;
    } catch {
      return false;
    }
  }

  if (obj['type'] === 'notification_host_request' || obj['type'] === 'notification_host_response')
    return isValidNotificationHostMessage(obj);

  if (obj['type'] === 'config_read_request' || obj['type'] === 'config_write_request')
    return isValidConfigRequest(obj);
  if (obj['type'] === 'config_read_response' || obj['type'] === 'config_write_response')
    return isValidConfigResponse(obj);
  if (obj['type'] === 'hub_status' && obj['keepAwake'] !== undefined)
    return isValidHubKeepAwake(obj['keepAwake']);

  // The subscription responses have no other validator on their way to a client (#1200).
  if (
    obj['type'] === 'secure_push_register_response' ||
    obj['type'] === 'secure_push_unregister_response'
  )
    return isValidSecurePushResponse(obj);

  if (obj['type'] === 'handoff_brief_request' || obj['type'] === 'handoff_brief_result')
    return isHandoffMessage(obj);

  if (obj['type'] === 'session_controls_update_request') {
    if (!isWireId(obj['id']) || !isWireId(obj['sessionId'])) return false;
    if (typeof obj['timestamp'] !== 'string' || !CONFIG_ISO_TIME.test(obj['timestamp']))
      return false;
    for (const key of Object.keys(obj)) {
      if (
        key !== 'type' &&
        key !== 'id' &&
        key !== 'timestamp' &&
        key !== 'sessionId' &&
        key !== 'model' &&
        key !== 'effort'
      )
        return false;
    }
    const hasModel = obj['model'] !== undefined;
    const hasEffort = obj['effort'] !== undefined;
    if (!hasModel && !hasEffort) return false;
    if (hasModel && !isSessionChoiceText(obj['model'])) return false;
    if (hasEffort && obj['effort'] !== null && !isSessionChoiceEffort(obj['effort'])) return false;
    return true;
  }

  if (obj['type'] === 'session_controls_update_result') {
    if (!isWireId(obj['id']) || !isWireId(obj['requestId']) || !isWireId(obj['sessionId']))
      return false;
    if (typeof obj['timestamp'] !== 'string' || !CONFIG_ISO_TIME.test(obj['timestamp']))
      return false;
    if (
      typeof obj['outcome'] !== 'string' ||
      !(SESSION_CONTROLS_UPDATE_OUTCOMES as readonly string[]).includes(obj['outcome'])
    )
      return false;
    if (
      obj['code'] !== undefined &&
      (typeof obj['code'] !== 'string' ||
        !(SESSION_CONTROLS_UPDATE_CODES as readonly string[]).includes(obj['code']))
    )
      return false;
    if (
      obj['reason'] !== undefined &&
      (typeof obj['reason'] !== 'string' || obj['reason'].length > 512)
    )
      return false;
    if (
      obj['appliedOn'] !== undefined &&
      (typeof obj['appliedOn'] !== 'string' ||
        !(SESSION_CONTROLS_APPLIED_ON as readonly string[]).includes(obj['appliedOn']))
    )
      return false;
    if (obj['controls'] !== undefined && !isSessionControls(obj['controls'])) return false;
    return true;
  }

  if (obj['type'] === 'compact_request') {
    if (typeof obj['sessionId'] !== 'string' || obj['sessionId'].length === 0) return false;
    if (obj['instructions'] !== undefined) {
      if (typeof obj['instructions'] !== 'string') return false;
      if (obj['instructions'].length > MAX_COMPACT_INSTRUCTIONS_LENGTH) return false;
      // Reject NUL, tab, C0/C1 control bytes, and Unicode line separators at wire parse; CR/LF are refused by the handler.
      if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/.test(obj['instructions']))
        return false;
    }
    return true;
  }

  if (obj['type'] === 'subagent_session_state') {
    if (!isWireId(obj['sessionId'])) return false;
    if (obj['parentSessionId'] !== undefined && !isWireId(obj['parentSessionId'])) return false;
    if (obj['humanActive'] !== undefined && typeof obj['humanActive'] !== 'boolean') return false;
    return true;
  }

  if (obj['type'] === 'subagent_control_request') {
    return (
      isWireId(obj['sessionId']) &&
      typeof obj['action'] === 'string' &&
      (SUBAGENT_CONTROL_ACTIONS as readonly string[]).includes(obj['action'])
    );
  }

  if (obj['type'] === 'subagent_control_result') {
    if (!isWireId(obj['sessionId']) || !isWireId(obj['requestId'])) return false;
    if (
      typeof obj['outcome'] !== 'string' ||
      !(SUBAGENT_CONTROL_OUTCOMES as readonly string[]).includes(obj['outcome'])
    )
      return false;
    if (obj['humanActive'] !== undefined && typeof obj['humanActive'] !== 'boolean') return false;
    return true;
  }

  if (obj['type'] === 'subagent_attention') {
    return (
      isWireId(obj['parentSessionId']) &&
      isWireId(obj['sessionId']) &&
      isWireId(obj['eventId']) &&
      typeof obj['reason'] === 'string' &&
      (SUBAGENT_ATTENTION_REASONS as readonly string[]).includes(obj['reason'])
    );
  }

  if (
    obj['type'] === 'transcript_content' &&
    obj['sender'] !== undefined &&
    obj['sender'] !== 'agent' &&
    obj['sender'] !== 'human'
  )
    return false;

  if (obj['type'] === 'compact_result') {
    if (typeof obj['requestId'] !== 'string' || obj['requestId'].length === 0) return false;
    if (typeof obj['sessionId'] !== 'string' || obj['sessionId'].length === 0) return false;
    if (
      typeof obj['outcome'] !== 'string' ||
      !(COMPACT_RESULT_OUTCOMES as readonly string[]).includes(obj['outcome'])
    ) {
      return false;
    }
    if (
      obj['code'] !== undefined &&
      (typeof obj['code'] !== 'string' ||
        !(COMPACT_RESULT_CODES as readonly string[]).includes(obj['code']))
    ) {
      return false;
    }
    if (obj['reason'] !== undefined && typeof obj['reason'] !== 'string') return false;
    if (obj['summary'] !== undefined && typeof obj['summary'] !== 'string') return false;
    return true;
  }

  return VALID_TYPES.has(obj['type']);
}

/** The most `clientCapabilities` a hello may carry, and the longest name (#1818). */
export const MAX_CLIENT_CAPABILITIES = 16;
export const MAX_CLIENT_CAPABILITY_LENGTH = 64;

/**
 * The part of a hello's `clientCapabilities` a daemon or hub may act on: strings of at most
 * {@link MAX_CLIENT_CAPABILITY_LENGTH} characters, the first {@link MAX_CLIENT_CAPABILITIES} of
 * them. Anything else (not an array, non-strings, long names, the surplus) is dropped. One
 * implementation, so the hub that forwards the list and the daemon that reads it agree.
 */
export function sanitizeClientCapabilities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (name): name is string =>
        typeof name === 'string' && name.length <= MAX_CLIENT_CAPABILITY_LENGTH,
    )
    .slice(0, MAX_CLIENT_CAPABILITIES);
}

/** Optional fields for {@link createHello}. */
export interface CreateHelloOptions {
  /** Working directory for the Claude Code session. */
  readonly directory?: string | undefined;
  /** Session ID to resume (for reconnecting to an existing session). */
  readonly resumeSessionId?: UUID | undefined;
  /** Index of last received message (for efficient replay). */
  readonly lastReceivedIndex?: number | undefined;
  /** Connection mode: 'query' for utility clients (ls, kill) that should not auto-attach. */
  readonly mode?: 'query' | undefined;
  /** Stable per-device identifier for same-device lock reclaim (#662). */
  readonly deviceId?: string | undefined;
  /** Optional push-style features this client understands (#1818). */
  readonly clientCapabilities?: readonly string[] | undefined;
}

/**
 * Create a hello message.
 *
 * Optional fields are passed via the `options` object so adding new optionals
 * never requires threading `undefined` through positional callsites.
 */
export function createHello(
  clientId: UUID,
  clientVersion: string,
  options: CreateHelloOptions = {},
): HelloMessage {
  const { directory, resumeSessionId, lastReceivedIndex, mode, deviceId, clientCapabilities } =
    options;
  return {
    type: 'hello',
    id: generateId(),
    timestamp: now(),
    clientVersion,
    clientId,
    ...(directory !== undefined && { directory }),
    ...(resumeSessionId !== undefined && { resumeSessionId }),
    ...(lastReceivedIndex !== undefined && { lastReceivedIndex }),
    ...(mode !== undefined && { mode }),
    ...(deviceId !== undefined && { deviceId }),
    ...(clientCapabilities !== undefined && { clientCapabilities }),
  };
}

/** Optional fields for {@link createHelloAck} — an options object so adding
 *  new optionals never requires threading `undefined` through positional
 *  callsites (same rationale as {@link CreateHelloOptions}). */
export interface CreateHelloAckOptions {
  contextUsage?: ContextUsage | undefined;
  controls?: SessionControls | undefined;
  /** The connection's session's visible profile (#1749); omitted for the default or a hidden one. */
  profile?: SessionProfileRef | undefined;
  /** One snapshot also supplies daemonVersion, harnesses and capabilities (#1234). */
  machine?: MachineDescriptor | undefined;
  resumeInfo?: { isResume: boolean; replayCount: number; nextBulletId: number } | undefined;
  /**
   * Who the session is and which transcript it writes (#430, #1179). The
   * identity is dual-emitted from this one value: Claude's id rides on
   * `claudeSessionId` AND `harnessSessionId` (null included), so the two cannot
   * differ; another harness's id rides on `harnessSessionId` alone and
   * `claudeSessionId` is omitted.
   */
  binding?: { identity: SessionIdentity; transcriptPath: string | null } | undefined;
  attachState?: 'attached' | 'queued' | undefined;
  /** The daemon's remi binary version (#539). */
  daemonVersion?: string | undefined;
  /** The harnesses this daemon can start (#1179), on every ack. */
  harnesses?: readonly HarnessId[] | undefined;
  /**
   * The daemon's capabilities (#1237, ADR 0035), on every ack it sends; none when omitted. The
   * protocol version needs no option: every ack is stamped with `PROTOCOL_VERSION`.
   */
  capabilities?: readonly string[] | undefined;
  /** Whether the ack's session has a chat writer (#1881 P2); omitted when unknown. */
  acceptsTypedChat?: boolean | undefined;
  /** Explicit remote chat mode for the ack's session; omitted when unknown. */
  chatMode?: SessionChatMode | undefined;
  /** See {@link HelloAckMessage.composer}; ignored on a session-less ack. */
  composer?: ComposerSupport | undefined;
  /** See {@link HelloAckMessage.composerModelSelection}. The mode must match the scope of the ack. */
  composerModelSelection?: ComposerModelSelectionMode | undefined;
  /** See {@link HelloAckMessage.terminalUnavailable}; ignored on a session-less ack. */
  terminalUnavailable?: TerminalUnavailable | undefined;
  /** The ack's session's visible delegating parent (M2); omitted when none or hidden. */
  parentSessionId?: UUID | undefined;
  /** The ack's session's `human_active` latch while it is a delegated worker (M2). */
  humanActive?: boolean | undefined;
  /**
   * The harness this daemon hosts, for an ack with no `binding` (the brief window before its session
   * exists). Ignored when a binding is given, which names the harness itself. A hub hosts none and
   * passes nothing.
   */
  harness?: HarnessId | undefined;
}

/**
 * Create a hello ack message.
 */
export function createHelloAck(
  serverVersion: string,
  sessionId: UUID | null,
  options: CreateHelloAckOptions = {},
): HelloAckMessage {
  const { resumeInfo, binding, attachState, harness, machine } = options;
  const daemonVersion = machine?.remiVersion ?? options.daemonVersion;
  const harnesses = machine?.harnesses ?? options.harnesses;
  const capabilities = machine?.capabilities ?? options.capabilities;
  return {
    type: 'hello_ack',
    id: generateId(),
    timestamp: now(),
    serverVersion,
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    ...(resumeInfo && {
      isResume: resumeInfo.isResume,
      replayCount: resumeInfo.replayCount,
      nextBulletId: resumeInfo.nextBulletId,
    }),
    ...(binding && {
      ...(binding.identity.harness === 'claude' && {
        claudeSessionId: binding.identity.harnessSessionId,
      }),
      harness: binding.identity.harness,
      harnessSessionId: binding.identity.harnessSessionId,
      transcriptPath: binding.transcriptPath,
    }),
    // No binding, but the daemon knows what it hosts: only the harness is named, so a Codex daemon
    // does not read as Claude by the absence of a field.
    ...(binding === undefined && harness !== undefined && { harness }),
    ...(attachState !== undefined && { attachState }),
    ...(daemonVersion !== undefined && { daemonVersion }),
    ...(harnesses !== undefined && { harnesses }),
    ...(sessionId !== null &&
      options.acceptsTypedChat !== undefined && { acceptsTypedChat: options.acceptsTypedChat }),
    ...(sessionId !== null && options.chatMode !== undefined && { chatMode: options.chatMode }),
    ...(sessionId !== null &&
      options.contextUsage !== undefined && { contextUsage: options.contextUsage }),
    ...(sessionId !== null && options.controls !== undefined && { controls: options.controls }),
    ...(sessionId !== null && options.composer !== undefined && { composer: options.composer }),
    ...((sessionId === null
      ? options.composerModelSelection === 'relay'
      : options.composerModelSelection === 'thread' ||
        options.composerModelSelection === 'message') && {
      composerModelSelection: options.composerModelSelection,
    }),
    ...(sessionId !== null &&
      options.terminalUnavailable !== undefined && {
        terminalUnavailable: options.terminalUnavailable,
      }),
    ...(sessionId !== null &&
      options.parentSessionId !== undefined && { parentSessionId: options.parentSessionId }),
    ...(sessionId !== null &&
      options.humanActive !== undefined && { humanActive: options.humanActive }),
    capabilities: capabilities ?? [],
    ...(machine !== undefined && { machine }),
    ...(options.profile !== undefined && { profile: options.profile }),
  };
}

/**
 * Create an agent output message.
 */
export function createAgentOutput(message: Message): AgentOutputMessage {
  return {
    type: 'agent_output',
    id: generateId(),
    timestamp: now(),
    message,
  };
}

/**
 * Create a structured agent output message with bullet information.
 */
export function createStructuredAgentOutput(
  message: StructuredMessage,
  isUpdate: boolean,
  changedBulletIds?: readonly number[],
): StructuredAgentOutputMessage {
  return {
    type: 'structured_agent_output',
    id: generateId(),
    timestamp: now(),
    message,
    isUpdate,
    changedBulletIds,
  };
}

/**
 * Create a user input message.
 *
 * `id` is optional and defaults to a fresh `generateId()`. Callers that need
 * the ack/retry state machine (#663) pass the SAME id back in on a retry so
 * the daemon's `MessageIdTracker` dedups a resend that already landed,
 * making the retry idempotent instead of double-submitting to the PTY.
 */
export function createUserInput(
  sessionId: UUID,
  content: string,
  raw?: boolean,
  claudeSessionId?: UUID,
  id?: UUID,
): UserInputMessage {
  return {
    type: 'user_input',
    id: id ?? generateId(),
    timestamp: now(),
    sessionId,
    content,
    ...(raw && { raw }),
    ...(claudeSessionId !== undefined && { claudeSessionId }),
  };
}

/**
 * Create an acknowledgment message.
 */
export function createAck(ack: Acknowledgment): AckMessage {
  return {
    type: 'ack',
    id: generateId(),
    timestamp: now(),
    ack,
  };
}

/**
 * Create the `user_input_result` that tells a sender its agent accepted its chat message (#1818).
 */
export function createUserInputResult(
  sessionId: UUID,
  messageId: UUID,
  outcome: UserInputResultOutcome = 'accepted',
): UserInputResultMessage {
  return {
    type: 'user_input_result',
    id: generateId(),
    timestamp: now(),
    sessionId,
    messageId,
    outcome,
  };
}

/** Optional fields for {@link createSessionControlsUpdateRequest}. */
export interface CreateSessionControlsUpdateRequestOptions {
  readonly model?: string | undefined;
  readonly effort?: string | null | undefined;
}

/** Create a `session_controls_update_request` for the attached session. */
export function createSessionControlsUpdateRequest(
  sessionId: UUID,
  options: CreateSessionControlsUpdateRequestOptions,
): SessionControlsUpdateRequestMessage {
  return {
    type: 'session_controls_update_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
    ...(options.model !== undefined && { model: options.model }),
    ...(options.effort !== undefined && { effort: options.effort }),
  };
}

/** Optional fields for {@link createSessionControlsUpdateResult}. */
export interface CreateSessionControlsUpdateResultOptions {
  readonly code?: SessionControlsUpdateCode | undefined;
  readonly reason?: string | undefined;
  readonly appliedOn?: SessionControlsAppliedOn | undefined;
  readonly controls?: SessionControls | undefined;
}

/** Create a `session_controls_update_result` for the requesting connection. */
export function createSessionControlsUpdateResult(
  requestId: UUID,
  sessionId: UUID,
  outcome: SessionControlsUpdateOutcome,
  options: CreateSessionControlsUpdateResultOptions = {},
): SessionControlsUpdateResultMessage {
  return {
    type: 'session_controls_update_result',
    id: generateId(),
    timestamp: now(),
    requestId,
    sessionId,
    outcome,
    ...(options.code !== undefined && { code: options.code }),
    ...(options.reason !== undefined && { reason: options.reason }),
    ...(options.appliedOn !== undefined && { appliedOn: options.appliedOn }),
    ...(options.controls !== undefined && { controls: options.controls }),
  };
}

/** Create a `compact_request` for the attached session (#1751). */
export function createCompactRequest(
  sessionId: UUID,
  instructions?: string,
): CompactRequestMessage {
  return {
    type: 'compact_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
    ...(instructions !== undefined && { instructions }),
  };
}

/** Optional fields for {@link createCompactResult}. */
export interface CreateCompactResultOptions {
  readonly code?: CompactResultCode | undefined;
  readonly reason?: string | undefined;
  readonly summary?: string | undefined;
}

/** Create a `compact_result` for the requesting connection (#1751). */
export function createCompactResult(
  requestId: UUID,
  sessionId: UUID,
  outcome: CompactResultOutcome,
  options: CreateCompactResultOptions = {},
): CompactResultMessage {
  return {
    type: 'compact_result',
    id: generateId(),
    timestamp: now(),
    requestId,
    sessionId,
    outcome,
    ...(options.code !== undefined && { code: options.code }),
    ...(options.reason !== undefined && { reason: options.reason }),
    ...(options.summary !== undefined && { summary: options.summary }),
  };
}

/** Create a `subagent_session_state` (M2); both fields omitted clears the delegation state. */
export function createSubagentSessionState(
  sessionId: UUID,
  state: {
    readonly parentSessionId?: UUID | undefined;
    readonly humanActive?: boolean | undefined;
  },
): SubagentSessionStateMessage {
  return {
    type: 'subagent_session_state',
    id: generateId(),
    timestamp: now(),
    sessionId,
    ...(state.parentSessionId !== undefined && { parentSessionId: state.parentSessionId }),
    ...(state.humanActive !== undefined && { humanActive: state.humanActive }),
  };
}

/** Create a `subagent_control_request` for a delegated worker (M2). */
export function createSubagentControlRequest(
  sessionId: UUID,
  action: SubagentControlAction,
): SubagentControlRequestMessage {
  return {
    type: 'subagent_control_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
    action,
  };
}

/** Create a `subagent_control_result` for the requesting connection (M2). */
export function createSubagentControlResult(
  requestId: UUID,
  sessionId: UUID,
  outcome: SubagentControlOutcome,
  humanActive?: boolean,
): SubagentControlResultMessage {
  return {
    type: 'subagent_control_result',
    id: generateId(),
    timestamp: now(),
    sessionId,
    requestId,
    outcome,
    ...(humanActive !== undefined && { humanActive }),
  };
}

/** Create a `subagent_attention` for a parent's opted-in connections (M2). */
export function createSubagentAttention(
  parentSessionId: UUID,
  sessionId: UUID,
  eventId: string,
  reason: SubagentAttentionReason,
): SubagentAttentionMessage {
  return {
    type: 'subagent_attention',
    id: generateId(),
    timestamp: now(),
    parentSessionId,
    sessionId,
    eventId,
    reason,
  };
}

/**
 * Create an edit message.
 */
export function createEdit(
  messageId: UUID,
  newContent: string,
  isEditing: boolean,
  tool?: string,
): EditMessage {
  return {
    type: 'edit',
    id: generateId(),
    timestamp: now(),
    messageId,
    newContent,
    isEditing,
    tool,
  };
}

/**
 * Create a ping message.
 */
export function createPing(): PingMessage {
  return {
    type: 'ping',
    id: generateId(),
    timestamp: now(),
  };
}

/**
 * Create a pong message.
 */
export function createPong(pingId: UUID): PongMessage {
  return {
    type: 'pong',
    id: generateId(),
    timestamp: now(),
    pingId,
  };
}

/**
 * Create an error message.
 */
export function createError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ErrorMessage {
  return {
    type: 'error',
    id: generateId(),
    timestamp: now(),
    code,
    message,
    details,
  };
}

/**
 * Create the `PROMPT_WAITING` error (#1140): the refusal of a structured
 * `user_input` while Claude shows a numbered menu. `messageId` is the refused
 * input's id, when the client sent one. `message` is what the user is told:
 * `PROMPT_WAITING_MESSAGE` by default, `PROMPT_WAITING_HELD_MESSAGE` while a
 * hook is held (#1126).
 */
export function createPromptWaitingError(
  sessionId: UUID,
  messageId?: UUID,
  message: string = PROMPT_WAITING_MESSAGE,
): ErrorMessage {
  const details: PromptWaitingErrorDetails = {
    sessionId,
    ...(messageId !== undefined && { messageId }),
  };
  return createError(PROMPT_WAITING_ERROR_CODE, message, { ...details });
}

/**
 * Create the `INPUT_NOT_DELIVERED` error: a raw `user_input` that could not be
 * written to the terminal. `messageId` is the failed input's id, when the
 * client sent one.
 */
export function createInputNotDeliveredError(sessionId: UUID, messageId?: UUID): ErrorMessage {
  const details: InputNotDeliveredErrorDetails = {
    sessionId,
    ...(messageId !== undefined && { messageId }),
  };
  return createError(INPUT_NOT_DELIVERED_ERROR_CODE, INPUT_NOT_DELIVERED_MESSAGE, { ...details });
}

/**
 * Create a question message. `identity` is the session's harness identity
 * (#1179): the harness is always sent; the session id only once it is known,
 * and for Claude it rides on `claudeSessionId` as well, so the two cannot differ.
 */
export function createQuestion(
  question: Question,
  sessionId: UUID,
  identity?: SessionIdentity | null,
): QuestionMessage {
  return {
    type: 'question',
    id: generateId(),
    timestamp: now(),
    question,
    sessionId,
    ...(identity && {
      harness: identity.harness,
      ...(identity.harnessSessionId !== null && {
        harnessSessionId: identity.harnessSessionId,
        ...(identity.harness === 'claude' && { claudeSessionId: identity.harnessSessionId }),
      }),
    }),
  };
}

/**
 * Create an answer message for a question. `message` rides along with a "No"
 * to a held permission prompt (#1126, see `AnswerMessage.message`).
 */
export function createAnswer(
  sessionId: UUID,
  questionId: UUID,
  answer: string,
  claudeSessionId?: UUID,
  message?: string,
): AnswerMessage {
  return {
    type: 'answer',
    id: generateId(),
    timestamp: now(),
    sessionId,
    questionId,
    answer,
    ...(claudeSessionId !== undefined && { claudeSessionId }),
    ...(message !== undefined && { message }),
  };
}

/** Structured AskUserQuestion answer (#627): the daemon answers the held hook
 *  with the per-sub-question selections once every question is answered
 *  (#1127). */
export function createAuqAnswer(
  sessionId: UUID,
  questionId: UUID,
  selections: readonly AnswerSelection[],
  claudeSessionId?: UUID,
): AnswerMessage {
  return {
    type: 'answer',
    id: generateId(),
    timestamp: now(),
    sessionId,
    questionId,
    answer: '',
    selections,
    ...(claudeSessionId !== undefined && { claudeSessionId }),
  };
}

/** Cancel the active prompt (#627): through its held hook (#1127), or `Esc`
 *  where no hook stands behind it. The universal unstick when the user changes
 *  their mind. */
export function createCancelQuestion(
  sessionId: UUID,
  questionId: UUID,
  claudeSessionId?: UUID,
): AnswerMessage {
  return {
    type: 'answer',
    id: generateId(),
    timestamp: now(),
    sessionId,
    questionId,
    answer: '',
    cancel: true,
    ...(claudeSessionId !== undefined && { claudeSessionId }),
  };
}

/**
 * Create a question-resolved broadcast (#585, P7). Fired by the daemon to ALL
 * clients when a pending question stops being pending so every client dismisses
 * its card; `reason` records how it resolved (all clients dismiss identically).
 */
export function createQuestionResolved(
  sessionId: UUID,
  questionId: UUID,
  reason: QuestionResolvedMessage['reason'],
  resolvedBy?: ResolvedBy,
): QuestionResolvedMessage {
  return {
    type: 'question_resolved',
    id: generateId(),
    timestamp: now(),
    sessionId,
    questionId,
    reason,
    ...(resolvedBy !== undefined && { resolvedBy }),
  };
}

/**
 * Create a question-snapshot broadcast (#798). `questionIds` is copied into a
 * new array so a later in-place mutation of the caller's live set cannot
 * retroactively change a message already queued for serialization.
 */
export function createQuestionSnapshot(
  sessionId: UUID,
  questionIds: readonly UUID[],
): QuestionSnapshotMessage {
  return {
    type: 'question_snapshot',
    id: generateId(),
    timestamp: now(),
    sessionId,
    questionIds: [...questionIds],
  };
}

/**
 * Create a daemon status snapshot broadcast (#754). The status object is
 * copied shallowly (plus the deprecated `autoApprove`, when present, one level
 * deep) so a later in-place mutation of the daemon's live status cannot
 * retroactively change a message already queued for serialization.
 */
export function createRemiStatus(sessionId: UUID, status: RemiStatus): RemiStatusMessage {
  return {
    type: 'remi_status',
    id: generateId(),
    timestamp: now(),
    sessionId,
    status:
      status.autoApprove === undefined
        ? { ...status }
        : { ...status, autoApprove: { ...status.autoApprove } },
  };
}

/**
 * Create a session update message.
 */
export function createSessionUpdate(
  sessionId: UUID,
  status: AgentStatus,
  _statusContext?: string,
): SessionUpdateMessage {
  // Create minimal session object for status update
  const session: Session = {
    id: sessionId,
    name: '',
    startedAt: now(),
    status,
    isActive: status !== 'idle',
  };
  return {
    type: 'session_update',
    id: generateId(),
    timestamp: now(),
    session,
  };
}

/**
 * Create a replay batch message for session resume.
 */
export function createReplayBatch(
  sessionId: UUID,
  messages: readonly ProtocolMessage[],
  isComplete: boolean,
): ReplayBatchMessage {
  return {
    type: 'replay_batch',
    id: generateId(),
    timestamp: now(),
    sessionId,
    messages,
    isComplete,
  };
}

/**
 * Create a bullet expand request message.
 */
export function createBulletExpandRequest(
  sessionId: UUID,
  bulletId: number,
): BulletExpandRequestMessage {
  return {
    type: 'bullet_expand_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
    bulletId,
  };
}

/**
 * Create a bullet expand response message.
 */
export function createBulletExpandResponse(
  bulletId: number,
  fullContent: string,
  requestId: UUID,
): BulletExpandResponseMessage {
  return {
    type: 'bullet_expand_response',
    id: generateId(),
    timestamp: now(),
    bulletId,
    fullContent,
    requestId,
  };
}

/**
 * Create a session list request. When includeExternal is true, the response
 * will include sessions discovered from transcript files in addition to daemon-managed sessions.
 */
export function createSessionListRequest(includeExternal?: boolean): SessionListRequestMessage {
  return {
    type: 'session_list_request',
    id: generateId(),
    timestamp: now(),
    ...(includeExternal !== undefined && { includeExternal }),
  };
}

/** Create a recent-repositories request (#1236 phase C). */
export function createRecentRepositoriesRequest(limit?: number): RecentRepositoriesRequestMessage {
  return {
    type: 'recent_repositories_request',
    id: generateId(),
    timestamp: now(),
    ...(limit !== undefined && { limit }),
  };
}

export function createSessionProfilesRequest(directory?: string): SessionProfilesRequestMessage {
  return {
    type: 'session_profiles_request',
    id: generateId(),
    timestamp: now(),
    ...(directory !== undefined && { directory }),
  };
}

export function createSessionProfilesResponse(
  requestId: UUID,
  profiles: SessionProfilesResponseMessage['profiles'],
  defaultProfile?: SessionProfilesResponseMessage['default'],
  refused?: SessionProfilesResponseMessage['refused'],
): SessionProfilesResponseMessage {
  return {
    type: 'session_profiles_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    profiles,
    ...(defaultProfile !== undefined && { default: defaultProfile }),
    ...(refused !== undefined && { refused }),
  };
}

export function createSessionChoicesRequest(
  profileId: string,
  harness: HarnessId,
): SessionChoicesRequestMessage {
  return {
    type: 'session_choices_request',
    id: generateId(),
    timestamp: now(),
    profileId,
    harness,
  };
}

export function createSessionChoicesResponse(
  request: Pick<SessionChoicesRequestMessage, 'id' | 'profileId' | 'harness'>,
  observation: Pick<SessionChoicesResponseMessage, 'status' | 'models' | 'observedAt'>,
): SessionChoicesResponseMessage {
  return {
    type: 'session_choices_response',
    id: generateId(),
    timestamp: now(),
    requestId: request.id,
    profileId: request.profileId,
    harness: request.harness,
    ...observation,
  };
}

export function createProfileStatusRequest(): ProfileStatusRequestMessage {
  return {
    type: 'profile_status_request',
    id: generateId(),
    timestamp: now(),
  };
}

export function createProfileCheckRequest(profileId: string): ProfileCheckRequestMessage {
  return {
    type: 'profile_check_request',
    id: generateId(),
    timestamp: now(),
    profileId,
  };
}

export function createProfileStatusResponse(
  requestId: UUID,
  profiles: readonly ProfileStatusEntry[],
  refused?: ProfileStatusRefusal,
): ProfileStatusResponseMessage {
  return {
    type: 'profile_status_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    profiles,
    ...(refused !== undefined && { refused }),
  };
}

export function createProfileSettingsRequest(profileId: string): ProfileSettingsRequestMessage {
  return {
    type: 'profile_settings_request',
    id: generateId(),
    timestamp: now(),
    profileId,
  };
}

export function createProfileSettingsResponse(
  requestId: UUID,
  fields: Omit<ProfileSettingsResponseMessage, 'type' | 'id' | 'timestamp' | 'requestId'>,
): ProfileSettingsResponseMessage {
  return {
    type: 'profile_settings_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    profileId: fields.profileId,
    ...(fields.defaultHarness !== undefined && { defaultHarness: fields.defaultHarness }),
    harnesses: fields.harnesses,
    args: fields.args,
    envCount: fields.envCount,
    folderCount: fields.folderCount,
    isMachineDefault: fields.isMachineDefault,
    visible: fields.visible,
    selectable: fields.selectable,
    ...(fields.rules !== undefined && { rules: fields.rules }),
    ...(fields.rulesError !== undefined && { rulesError: fields.rulesError }),
    ...(fields.rulesTruncated !== undefined && { rulesTruncated: fields.rulesTruncated }),
    ...(fields.refused !== undefined && { refused: fields.refused }),
  };
}

export function createProfileGuideRequest(
  options: Omit<ProfileGuideRequestMessage, 'type' | 'id' | 'timestamp'>,
): ProfileGuideRequestMessage {
  return {
    type: 'profile_guide_request',
    id: generateId(),
    timestamp: now(),
    action: options.action,
    ...(options.profileId !== undefined && { profileId: options.profileId }),
    ...(options.label !== undefined && { label: options.label }),
    ...(options.harnesses !== undefined && { harnesses: options.harnesses }),
    ...(options.expects !== undefined && { expects: options.expects }),
    ...(options.directory !== undefined && { directory: options.directory }),
  };
}

export function createProfileGuideResponse(
  requestId: UUID,
  outcome:
    | { readonly steps: readonly ProfileGuideStep[] }
    | { readonly refused: ProfileGuideRefusal },
): ProfileGuideResponseMessage {
  return {
    type: 'profile_guide_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    ...('steps' in outcome ? { steps: outcome.steps } : { refused: outcome.refused }),
  };
}

/** Create the answer to a recent-repositories request (#1236 phase C). */
export function createRecentRepositoriesResponse(
  repositories: readonly RecentRepository[],
  requestId: UUID,
): RecentRepositoriesResponseMessage {
  return {
    type: 'recent_repositories_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    repositories,
  };
}

/**
 * Create a session list response containing discovered sessions for a given request.
 */
export function createSessionListResponse(
  sessions: readonly DiscoverableSession[],
  requestId: UUID,
  daemonPorts?: readonly number[],
  machine?: MachineDescriptor,
): SessionListResponseMessage {
  return {
    type: 'session_list_response',
    id: generateId(),
    timestamp: now(),
    sessions: machine
      ? sessions.map((session) => ({ ...session, machineId: machine.id }))
      : sessions,
    requestId,
    ...(daemonPorts && daemonPorts.length > 0 && { daemonPorts }),
    ...(machine !== undefined && { machine }),
  };
}

/**
 * Create a transcript content message (Phase 2 content delivery).
 */
export function createTranscriptContent(
  sessionId: UUID,
  entryUuid: string,
  role: 'user' | 'assistant',
  content: string,
  message: StructuredMessage,
  isUpdate: boolean,
  options?: {
    tools?: readonly string[];
    model?: string;
    hadThinking?: boolean;
    usage?: TranscriptUsage;
    contentBlocks?: readonly TranscriptContentBlock[];
    /** Who submitted a `user` entry (M2); omitted when unknown. */
    sender?: 'agent' | 'human';
  },
): TranscriptContentMessage {
  return {
    type: 'transcript_content',
    id: generateId(),
    timestamp: now(),
    sessionId,
    entryUuid,
    role,
    content,
    message,
    isUpdate,
    ...(options?.tools != null && options.tools.length > 0 && { tools: options.tools }),
    ...(options?.model != null && options.model !== '' && { model: options.model }),
    ...(options?.hadThinking != null && { hadThinking: options.hadThinking }),
    ...(options?.usage != null && { usage: options.usage }),
    ...(options?.contentBlocks != null &&
      options.contentBlocks.length > 0 && { contentBlocks: options.contentBlocks }),
    ...(options?.sender !== undefined && { sender: options.sender }),
  };
}

/**
 * Create a transcript load request for an external session.
 */
export function createTranscriptLoadRequest(sessionId: string): TranscriptLoadRequestMessage {
  return {
    type: 'transcript_load_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
  };
}

/**
 * Create a transcript load complete message.
 */
export function createTranscriptLoadComplete(
  sessionId: string,
  messageCount: number,
  requestId: UUID,
): TranscriptLoadCompleteMessage {
  return {
    type: 'transcript_load_complete',
    id: generateId(),
    timestamp: now(),
    sessionId,
    messageCount,
    requestId,
  };
}

/**
 * Create a request to spawn a new session: Claude Code, or the `harness` named
 * with its `args` (#1179).
 */
export function createCreateSessionRequest(
  directory?: string,
  options: {
    harness?: HarnessId | undefined;
    args?: readonly string[] | undefined;
    workspace?: WorkspaceRequest | undefined;
    profile?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
  } = {},
): CreateSessionRequestMessage {
  const { harness, args, workspace, profile, model, effort } = options;
  return {
    type: 'create_session_request',
    id: generateId(),
    timestamp: now(),
    ...(directory !== undefined && { directory }),
    ...(harness !== undefined && { harness }),
    ...(args !== undefined && { args }),
    ...(workspace !== undefined && { workspace }),
    ...(profile !== undefined && { profile }),
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
  };
}

/**
 * Create a response for a create session request.
 */
export function createCreateSessionResponse(
  success: boolean,
  requestId: UUID,
  sessionId?: UUID,
  error?: string,
  port?: number,
  notice?: string,
  workspace?: SessionWorkspace,
  profile?: SessionProfileRef,
  code?: CreateSessionResponseMessage['code'],
): CreateSessionResponseMessage {
  return {
    type: 'create_session_response',
    ...(code !== undefined && { code }),
    id: generateId(),
    timestamp: now(),
    success,
    requestId,
    ...(sessionId !== undefined && { sessionId }),
    ...(error !== undefined && { error }),
    ...(port !== undefined && { port }),
    ...(notice !== undefined && { notice }),
    ...(workspace !== undefined && { workspace }),
    ...(profile !== undefined && { profile }),
  };
}

/**
 * Create a terminal resize message.
 */
export function createTerminalResize(cols: number, rows: number): TerminalResizeMessage {
  return {
    type: 'terminal_resize',
    id: generateId(),
    timestamp: now(),
    cols,
    rows,
  };
}

/**
 * Create an auth challenge message. Optional legacy arguments retain their wire positions
 * for additive compatibility only; they do not implement key exchange or answer sealing.
 */
export function createAuthChallenge(
  challenge: string,
  serverFingerprint: string,
  serverPublicKey: string,
  relayKex?: { readonly ephemeralKey: string; readonly signature: string },
  answerEncryptionKey?: string,
): AuthChallengeMessage {
  return {
    type: 'auth_challenge',
    id: generateId(),
    timestamp: now(),
    challenge,
    serverFingerprint,
    serverPublicKey,
    ...(relayKex && {
      relayEphemeralKey: relayKex.ephemeralKey,
      relayKexSignature: relayKex.signature,
    }),
    ...(answerEncryptionKey !== undefined && { answerEncryptionKey }),
  };
}

/**
 * Create an auth response message. The optional legacy relayKex position is retained
 * for additive compatibility only; direct verification still signs only the challenge.
 */
export function createAuthResponse(
  clientPublicKey: string,
  signature: string,
  clientFingerprint: string,
  relayKex?: { readonly ephemeralKey: string; readonly signature: string },
  pairing?: { readonly nonce: string; readonly label?: string | undefined },
): AuthResponseMessage {
  return {
    type: 'auth_response',
    id: generateId(),
    timestamp: now(),
    clientPublicKey,
    signature,
    clientFingerprint,
    ...(relayKex && {
      relayEphemeralKey: relayKex.ephemeralKey,
      relayKexSignature: relayKex.signature,
    }),
    ...(pairing && {
      pairingNonce: pairing.nonce,
      ...(pairing.label !== undefined && { pairingLabel: pairing.label }),
    }),
  };
}

/**
 * Create an auth result message.
 */
export function createAuthResult(
  success: boolean,
  serverSignature?: string,
  error?: string,
): AuthResultMessage {
  return {
    type: 'auth_result',
    id: generateId(),
    timestamp: now(),
    success,
    ...(serverSignature !== undefined && { serverSignature }),
    ...(error !== undefined && { error }),
  };
}

/**
 * Create a kill session request message.
 */
export function createKillSessionRequest(sessionId: UUID): KillSessionRequestMessage {
  return {
    type: 'kill_session_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
  };
}

/**
 * Create a kill session response message.
 */
export function createKillSessionResponse(
  success: boolean,
  requestId: UUID,
  error?: string,
): KillSessionResponseMessage {
  return {
    type: 'kill_session_response',
    id: generateId(),
    timestamp: now(),
    success,
    requestId,
    ...(error !== undefined && { error }),
  };
}

/**
 * Create a raw PTY output message.
 */
export function createRawPtyOutput(data: string, sessionId: UUID): RawPtyOutputMessage {
  return {
    type: 'raw_pty_output',
    id: generateId(),
    timestamp: now(),
    data,
    sessionId,
  };
}

/**
 * Create a session history request.
 */
export function createSessionHistoryRequest(limit?: number): SessionHistoryRequestMessage {
  return {
    type: 'session_history_request',
    id: generateId(),
    timestamp: now(),
    ...(limit !== undefined && { limit }),
  };
}

/**
 * Create a session history response with recent directories.
 */
export function createSessionHistoryResponse(
  directories: readonly RecentDirectory[],
  requestId: UUID,
): SessionHistoryResponseMessage {
  return {
    type: 'session_history_response',
    id: generateId(),
    timestamp: now(),
    directories,
    requestId,
  };
}

/**
 * Create a request to resume a dead/ended Claude Code session.
 */
export function createResumeSessionRequest(sessionId: string): ResumeSessionRequestMessage {
  return {
    type: 'resume_session_request',
    id: generateId(),
    timestamp: now(),
    sessionId,
  };
}

/**
 * Create a response for a resume session request.
 */
export function createResumeSessionResponse(
  success: boolean,
  requestId: UUID,
  sessionId?: UUID,
  error?: string,
  errorCode?: string,
  port?: number,
): ResumeSessionResponseMessage {
  return {
    type: 'resume_session_response',
    id: generateId(),
    timestamp: now(),
    success,
    requestId,
    ...(sessionId !== undefined && { sessionId }),
    ...(error !== undefined && { error }),
    ...(errorCode !== undefined && { errorCode }),
    ...(port !== undefined && { port }),
  };
}

/**
 * Create a detach session request (tmux-style detach without killing).
 */
export function createDetachSession(sessionId: UUID): DetachSessionMessage {
  return {
    type: 'detach_session',
    id: generateId(),
    timestamp: now(),
    sessionId,
  };
}

/**
 * Create a detach session acknowledgment.
 */
export function createDetachSessionAck(
  sessionId: UUID,
  success: boolean,
  error?: string,
): DetachSessionAckMessage {
  return {
    type: 'detach_session_ack',
    id: generateId(),
    timestamp: now(),
    sessionId,
    success,
    ...(error !== undefined && { error }),
  };
}

/** Create a device token registration message. `pushPrefs` omitted = this
 *  device wants every push class (#968). */
export function createRegisterDeviceToken(
  token: string,
  platform: 'ios' | 'android',
  pushPrefs?: PushPreferences,
): RegisterDeviceTokenMessage {
  return {
    type: 'register_device_token',
    id: generateId(),
    timestamp: now(),
    token,
    platform,
    ...(pushPrefs !== undefined && { pushPrefs }),
  };
}

/** Create a device token unregistration message (#690) */
export function createUnregisterDeviceToken(token: string): UnregisterDeviceTokenMessage {
  return {
    type: 'unregister_device_token',
    id: generateId(),
    timestamp: now(),
    token,
  };
}

/**
 * Create a daemon-update-available notification. Daemon fires this once
 * when its on-disk binary has been replaced (issue #287); the client
 * surfaces a "restart to pick up update" prompt.
 */
export function createDaemonUpdateAvailable(
  currentVersion: string,
  binaryPath: string,
): DaemonUpdateAvailableMessage {
  return {
    type: 'daemon_update_available',
    id: generateId(),
    timestamp: now(),
    currentVersion,
    binaryPath,
  };
}

/**
 * Create a hub connection/session census message (#650). See
 * {@link HubStatusMessage} for emit rules and counting semantics.
 */
export function createHubStatus(counts: {
  localClients: number;
  remoteClients: number;
  sessions: number;
  hubVersion: string;
  pendingQuestions?: number;
  questions?: readonly HubPendingQuestion[];
  autostart?: HubAutostartState;
  keepAwake?: HubKeepAwakeStatus;
}): HubStatusMessage<KeepAwakeLevel1State> {
  return {
    type: 'hub_status',
    id: generateId(),
    timestamp: now(),
    localClients: counts.localClients,
    remoteClients: counts.remoteClients,
    sessions: counts.sessions,
    hubVersion: counts.hubVersion,
    ...(counts.pendingQuestions !== undefined && { pendingQuestions: counts.pendingQuestions }),
    ...(counts.questions !== undefined && { questions: counts.questions }),
    ...(counts.autostart !== undefined && { autostart: counts.autostart }),
    ...(counts.keepAwake !== undefined && { keepAwake: { ...counts.keepAwake } }),
  };
}

/**
 * Create an atomic session-rotated notification (#438): the PTY's bound Claude
 * session rotated to a new transcript (`/clear` or `/resume`). Replaces the
 * former session_reset + transcript_binding_changed pair. `reason` is `'clear'`
 * / `'resume'` when the triggering command is known; the hook-detection path
 * currently can't distinguish them and passes `'restart'`.
 */
export function createSessionRotated(
  sessionId: UUID,
  newClaudeSessionId: UUID,
  newTranscriptPath: string | undefined,
  reason: 'clear' | 'resume' | 'restart' = 'restart',
  oldClaudeSessionId?: UUID,
): SessionRotatedMessage {
  return {
    type: 'session_rotated',
    id: generateId(),
    timestamp: now(),
    sessionId,
    ...(oldClaudeSessionId !== undefined && { oldClaudeSessionId }),
    newClaudeSessionId,
    ...(newTranscriptPath !== undefined && { newTranscriptPath }),
    reason,
  };
}

/** Create a session_views push listing the session's subagent views. */
export function createSessionViews(
  sessionId: UUID,
  subagents: readonly SessionViewMeta[],
): SessionViewsMessage {
  return {
    type: 'session_views',
    id: generateId(),
    timestamp: now(),
    sessionId,
    subagents,
  };
}

/**
 * Message ID tracker for deduplication.
 * Uses an LRU-style approach with max capacity.
 */
export class MessageIdTracker {
  private readonly seen: Set<UUID> = new Set();
  private readonly order: UUID[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 1000) {
    this.maxSize = maxSize;
  }

  /**
   * Check if we've seen this ID before.
   * If not seen, marks it as seen and returns false.
   * If seen, returns true (duplicate).
   */
  checkAndMark(id: UUID): boolean {
    if (this.seen.has(id)) {
      return true; // Duplicate
    }

    // Add to tracker
    this.seen.add(id);
    this.order.push(id);

    // Evict oldest if over capacity
    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift();
      if (oldest) {
        this.seen.delete(oldest);
      }
    }

    return false; // Not a duplicate
  }

  /** Get current count of tracked IDs */
  get size(): number {
    return this.seen.size;
  }

  /** Clear all tracked IDs */
  clear(): void {
    this.seen.clear();
    this.order.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Hub settings (#1805, ADR 0052): `config_read_*` and `config_write_*`.
//
// A device reads and changes the registry-listed `[awake]` and `[display]` settings of the
// machine's `config.toml` through its local hub. Requests are decoded strictly (exact members,
// no duplicate names, bounded sizes); responses are decoded tolerantly, so a newer hub's extra
// fields, codes and values reach an older client as unknown rather than as a dropped frame.
// Nothing here carries a path, raw TOML, a loader message or any other table.
// ---------------------------------------------------------------------------

/** The bounds of the settings wire. */
export const CONFIG_WIRE_LIMITS = {
  /** A request frame's most UTF-8 bytes. */
  requestBytes: 16 * 1024,
  /** The most set or reset operations in one write. */
  maxChanges: 16,
  /** The longest setting key a request may name. */
  keyLength: 64,
  /** The most settings and unknown key names a read reports. */
  maxSettings: 64,
  maxUnknownKeys: 16,
  /** The longest text field (titles, descriptions, messages), in code points. */
  textCodePoints: 400,
} as const;

/** Reasons this hub may give for refusing a read. */
export type ConfigReadErrorCode =
  | 'CONFIG_NOT_PERMITTED'
  | 'CONFIG_UNSUPPORTED'
  | 'CONFIG_READ_FAILED';

/** Reasons this hub may give for refusing a write. */
export type ConfigWriteErrorCode =
  | 'CONFIG_NOT_PERMITTED'
  | 'CONFIG_UNSUPPORTED'
  | 'CONFIG_KEY_NOT_WRITABLE'
  | 'CONFIG_VALUE_INVALID'
  | 'CONFIG_CONFLICT'
  | 'CONFIG_FILE_INVALID'
  | 'CONFIG_UNSUPPORTED_FORM'
  | 'CONFIG_WRITE_FAILED';

export const CONFIG_WRITE_ERROR_CODES: readonly ConfigWriteErrorCode[] = [
  'CONFIG_NOT_PERMITTED',
  'CONFIG_UNSUPPORTED',
  'CONFIG_KEY_NOT_WRITABLE',
  'CONFIG_VALUE_INVALID',
  'CONFIG_CONFLICT',
  'CONFIG_FILE_INVALID',
  'CONFIG_UNSUPPORTED_FORM',
  'CONFIG_WRITE_FAILED',
];

/**
 * Why the file does not load, as a code with fixed text. `key` is set only for a registry key.
 * `CONFIG_PARSE_FAILED`: not valid TOML. `CONFIG_SETTING_INVALID`: a listed setting's value is out
 * of range or the wrong type. `CONFIG_UNKNOWN_SETTING`: `[awake]` names a key this remi does not
 * know. `CONFIG_INVALID`: another part of the file does not load. `CONFIG_UNSUPPORTED_FILE`: a
 * symbolic link, not a regular file, not owned by this user, or not UTF-8. `CONFIG_UNREADABLE`:
 * the file could not be read.
 */
export type ConfigFileErrorCode =
  | 'CONFIG_PARSE_FAILED'
  | 'CONFIG_SETTING_INVALID'
  | 'CONFIG_UNKNOWN_SETTING'
  | 'CONFIG_INVALID'
  | 'CONFIG_UNSUPPORTED_FILE'
  | 'CONFIG_UNREADABLE';

export interface ConfigProblem<Code extends string> {
  readonly code: Code;
  /** Fixed text the hub chose for the code; never a loader message or file content. */
  readonly message: string;
  /** A registry key, when the problem is about one. */
  readonly key?: string;
}

export interface ConfigFileState<Code extends string = ConfigFileErrorCode> {
  readonly exists: boolean;
  /** Whether the file loads with the hub's own loader (an absent file is valid). */
  readonly valid: boolean;
  readonly error?: ConfigProblem<Code>;
}

/**
 * One registry setting with its value. `type`, `access`, `appliesAt`, `unit` and `platform` are
 * open strings on the wire: a client draws a row whose `type` or `access` it does not know read
 * only.
 */
export interface ConfigSetting {
  /** The TOML path, for example `awake.question_hold_minutes`. */
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  readonly order: number;
  /** `boolean` or `integer` today. */
  readonly type: string;
  readonly default: boolean | number;
  readonly min?: number;
  readonly max?: number;
  /** `seconds`, `minutes` or `characters` today. */
  readonly unit?: string;
  /** `new-session` today: a change applies to sessions started afterwards. */
  readonly appliesAt: string;
  /** `app` today; `app-after-gate` and `terminal` are reserved. */
  readonly access: string;
  /** `macos` or `all`. */
  readonly platform: string;
  /** The file's value, or the default when the file does not set it (or does not load). */
  readonly value: boolean | number;
  /** Whether the file has an assignment for this key. */
  readonly setInFile: boolean;
  /** Whether `value` differs from `default`. */
  readonly modified: boolean;
  /** Whether this connection may change it now (access, grant and a loadable file). */
  readonly writable: boolean;
  /** Set when the file's assignment is not a value this setting accepts; `value` is the default. */
  readonly invalidInFile?: boolean;
  /** `environment`: a variable in the hub's environment overrides the file (its value is never sent). */
  readonly overriddenBy?: string;
}

export interface ConfigReadRequestMessage {
  readonly type: 'config_read_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
}

interface ConfigResponseEnvelope<T extends string> {
  readonly type: T;
  readonly id: UUID;
  readonly timestamp: Timestamp;
  readonly requestId: UUID;
}

export interface ConfigReadSuccess<FileCode extends string = ConfigFileErrorCode> {
  readonly ok: true;
  readonly file: ConfigFileState<FileCode>;
  /**
   * An opaque digest of the file's exact bytes, keyed per hub process; an absent file has its own
   * value. A write names the revision it was made from.
   */
  readonly revision: string;
  readonly settings: readonly ConfigSetting[];
  /** Names in `[display]` this remi does not know (ignored by it); never their values. */
  readonly unknownKeys: readonly string[];
  /** Whether this connection holds the `settings` grant (`remi keys grant <fp> settings`). */
  readonly canWrite: boolean;
}

export interface ConfigReadFailure<Code extends string = ConfigReadErrorCode> {
  readonly ok: false;
  readonly error: ConfigProblem<Code>;
}

/** Decoded responses preserve codes from newer hubs. */
export type ConfigReadResponseMessage<
  Code extends string = string,
  FileCode extends string = string,
> = ConfigResponseEnvelope<'config_read_response'> &
  (ConfigReadSuccess<FileCode> | ConfigReadFailure<Code>);

/** One operation of a write: set `key` to `value`, or remove its assignment (`reset: true`). */
export type ConfigChange =
  | { readonly key: string; readonly value: boolean | number }
  | { readonly key: string; readonly reset: true };

export interface ConfigWriteRequestMessage {
  readonly type: 'config_write_request';
  readonly id: UUID;
  readonly timestamp: Timestamp;
  /** The `revision` of the read the change was made from. */
  readonly revision: string;
  /** Validate only: nothing is written and the revision stays the same. */
  readonly dryRun?: boolean;
  /** One to sixteen operations on distinct keys, applied all or none. */
  readonly changes: readonly ConfigChange[];
}

/** What a successful operation left: the key's value now, and when it applies. */
export interface ConfigAppliedChange {
  readonly key: string;
  readonly value: boolean | number;
  /** Present on a reset: the assignment was removed, so the default applies. */
  readonly reset?: true;
  readonly appliesAt: string;
}

export interface ConfigWriteSuccess {
  readonly ok: true;
  readonly dryRun: boolean;
  /** The file's revision after the write (unchanged by a dry run or a no-op). */
  readonly revision: string;
  readonly changes: readonly ConfigAppliedChange[];
}

export interface ConfigWriteFailure<Code extends string = ConfigWriteErrorCode> {
  readonly ok: false;
  readonly errors: readonly ConfigProblem<Code>[];
}

export type ConfigWriteResponseMessage<Code extends string = string> =
  ConfigResponseEnvelope<'config_write_response'> & (ConfigWriteSuccess | ConfigWriteFailure<Code>);

/** Level 1 keep-awake on this Mac, as observed by its hub (`hub_status.keepAwake.level1`). */
export type KeepAwakeLevel1State = 'holding' | 'idle' | 'off' | 'unknown' | 'unsupported';

/**
 * `hub_status.keepAwake` (#1805 MH4), sent only to the hub's local, signed, settings-eligible
 * route. Codes and counts only: no process, session or path.
 */
export interface HubKeepAwakeStatus<Level1 extends string = KeepAwakeLevel1State> {
  /** Open on the wire: a client treats a value it does not know as `unknown`. */
  readonly level1: Level1;
  /** Sessions holding now, present only when the count is known. */
  readonly level1Sessions?: number;
}

const CONFIG_REQUEST_TYPES: ReadonlySet<string> = new Set([
  'config_read_request',
  'config_write_request',
]);
const CONFIG_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'config_read_response',
  'config_write_response',
]);
const CONFIG_REVISION = /^[A-Za-z0-9_-]{43}$/;
const CONFIG_ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function boundedText(value: unknown, max: number = CONFIG_WIRE_LIMITS.textCodePoints): boolean {
  return typeof value === 'string' && [...value].length <= max;
}

function isConfigEnvelopeId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function isConfigChange(value: unknown): value is ConfigChange {
  if (!isPlainRecord(value)) return false;
  const key = value['key'];
  if (typeof key !== 'string' || key.length === 0 || key.length > CONFIG_WIRE_LIMITS.keyLength)
    return false;
  if (hasExactlyKeys(value, ['key', 'value'])) {
    const v = value['value'];
    return typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
  }
  return hasExactlyKeys(value, ['key', 'reset']) && value['reset'] === true;
}

/** Exact-shape check of a config request (direct ingress); shape grants no authority. */
export function isValidConfigRequest(
  value: unknown,
): value is ConfigReadRequestMessage | ConfigWriteRequestMessage {
  if (!isPlainRecord(value)) return false;
  const envelope =
    isConfigEnvelopeId(value['id']) &&
    typeof value['timestamp'] === 'string' &&
    CONFIG_ISO_TIME.test(value['timestamp']);
  if (!envelope) return false;
  if (value['type'] === 'config_read_request')
    return hasExactlyKeys(value, ['type', 'id', 'timestamp']);
  if (value['type'] !== 'config_write_request') return false;
  if (!hasExactlyKeys(value, ['type', 'id', 'timestamp', 'revision', 'changes'], ['dryRun']))
    return false;
  if (typeof value['revision'] !== 'string' || !CONFIG_REVISION.test(value['revision']))
    return false;
  if (value['dryRun'] !== undefined && typeof value['dryRun'] !== 'boolean') return false;
  const changes = value['changes'];
  return (
    Array.isArray(changes) &&
    changes.length >= 1 &&
    changes.length <= CONFIG_WIRE_LIMITS.maxChanges &&
    changes.every(isConfigChange)
  );
}

function isConfigProblem(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value['code'] === 'string' &&
    value['code'].length > 0 &&
    value['code'].length <= 64 &&
    boundedText(value['message']) &&
    (value['key'] === undefined || boundedText(value['key'], CONFIG_WIRE_LIMITS.keyLength))
  );
}

function isSettingValue(value: unknown): value is boolean | number {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function isConfigSetting(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const text = ['key', 'title', 'description', 'group', 'type', 'appliesAt', 'access', 'platform'];
  return (
    text.every((field) => boundedText(value[field])) &&
    typeof value['order'] === 'number' &&
    isSettingValue(value['default']) &&
    isSettingValue(value['value']) &&
    typeof value['setInFile'] === 'boolean' &&
    typeof value['modified'] === 'boolean' &&
    typeof value['writable'] === 'boolean' &&
    (value['min'] === undefined || typeof value['min'] === 'number') &&
    (value['max'] === undefined || typeof value['max'] === 'number') &&
    (value['unit'] === undefined || boundedText(value['unit'])) &&
    (value['invalidInFile'] === undefined || typeof value['invalidInFile'] === 'boolean') &&
    (value['overriddenBy'] === undefined || boundedText(value['overriddenBy']))
  );
}

/** Tolerant check of a config response: required fields typed, extra fields and codes allowed. */
export function isValidConfigResponse(
  value: unknown,
): value is ConfigReadResponseMessage | ConfigWriteResponseMessage {
  if (!isPlainRecord(value) || !CONFIG_RESPONSE_TYPES.has(value['type'] as string)) return false;
  if (!isConfigEnvelopeId(value['id']) || typeof value['timestamp'] !== 'string') return false;
  if (!isConfigEnvelopeId(value['requestId']) || typeof value['ok'] !== 'boolean') return false;
  if (value['type'] === 'config_read_response') {
    if (!value['ok']) return isConfigProblem(value['error']);
    const file = value['file'];
    return (
      isPlainRecord(file) &&
      typeof file['exists'] === 'boolean' &&
      typeof file['valid'] === 'boolean' &&
      (file['error'] === undefined || isConfigProblem(file['error'])) &&
      typeof value['revision'] === 'string' &&
      value['revision'].length <= 128 &&
      Array.isArray(value['settings']) &&
      value['settings'].length <= CONFIG_WIRE_LIMITS.maxSettings &&
      value['settings'].every(isConfigSetting) &&
      Array.isArray(value['unknownKeys']) &&
      value['unknownKeys'].length <= CONFIG_WIRE_LIMITS.maxUnknownKeys &&
      value['unknownKeys'].every((name) => boundedText(name, CONFIG_WIRE_LIMITS.keyLength)) &&
      typeof value['canWrite'] === 'boolean'
    );
  }
  if (!value['ok']) {
    const errors = value['errors'];
    return (
      Array.isArray(errors) &&
      errors.length >= 1 &&
      errors.length <= CONFIG_WIRE_LIMITS.maxChanges + 1 &&
      errors.every(isConfigProblem)
    );
  }
  const changes = value['changes'];
  return (
    typeof value['dryRun'] === 'boolean' &&
    typeof value['revision'] === 'string' &&
    value['revision'].length <= 128 &&
    Array.isArray(changes) &&
    changes.length <= CONFIG_WIRE_LIMITS.maxChanges &&
    changes.every(
      (change) =>
        isPlainRecord(change) &&
        boundedText(change['key'], CONFIG_WIRE_LIMITS.keyLength) &&
        isSettingValue(change['value']) &&
        (change['reset'] === undefined || change['reset'] === true) &&
        boundedText(change['appliesAt']),
    )
  );
}

/** Tolerant check of `hub_status.keepAwake`; an unknown `level1` string is kept for the client. */
export function isValidHubKeepAwake(value: unknown): value is HubKeepAwakeStatus<string> {
  return (
    isPlainRecord(value) &&
    typeof value['level1'] === 'string' &&
    value['level1'].length > 0 &&
    value['level1'].length <= 32 &&
    (value['level1Sessions'] === undefined ||
      (typeof value['level1Sessions'] === 'number' &&
        Number.isSafeInteger(value['level1Sessions']) &&
        value['level1Sessions'] >= 0))
  );
}

/**
 * Strict decoding of a config request frame: bounded UTF-8, no duplicate member names, exact
 * members. Null for anything else.
 */
export function decodeConfigRequest(
  data: string,
): ConfigReadRequestMessage | ConfigWriteRequestMessage | null {
  try {
    if (data.length > CONFIG_WIRE_LIMITS.requestBytes) return null;
    const value = parseStrictJson(data, CONFIG_WIRE_LIMITS.requestBytes);
    return isValidConfigRequest(value) ? value : null;
  } catch {
    return null;
  }
}

/** Whether a parsed frame's type belongs to the settings family. */
export function isConfigMessageType(type: unknown): boolean {
  return (
    typeof type === 'string' && (CONFIG_REQUEST_TYPES.has(type) || CONFIG_RESPONSE_TYPES.has(type))
  );
}

export function createConfigReadRequest(): ConfigReadRequestMessage {
  return { type: 'config_read_request', id: generateId(), timestamp: now() };
}

export function createConfigWriteRequest(
  revision: string,
  changes: readonly ConfigChange[],
  options: { readonly dryRun?: boolean } = {},
): ConfigWriteRequestMessage {
  return {
    type: 'config_write_request',
    id: generateId(),
    timestamp: now(),
    revision,
    ...(options.dryRun !== undefined && { dryRun: options.dryRun }),
    changes,
  };
}

export function createConfigReadResponse(
  requestId: UUID,
  result: ConfigReadSuccess | ConfigReadFailure,
): ConfigReadResponseMessage<ConfigReadErrorCode, ConfigFileErrorCode> {
  return { type: 'config_read_response', id: generateId(), timestamp: now(), requestId, ...result };
}

export function createConfigWriteResponse(
  requestId: UUID,
  result: ConfigWriteSuccess | ConfigWriteFailure,
): ConfigWriteResponseMessage<ConfigWriteErrorCode> {
  return {
    type: 'config_write_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    ...result,
  };
}

/** Keep session controls off connections that did not opt into the contract. */
export function forSessionControlsClient(
  original: ProtocolMessage,
  capabilities: readonly string[],
): ProtocolMessage | undefined {
  let message = original;
  if (!capabilities.includes(SESSION_CONTEXT_USAGE_CAPABILITY)) {
    if (message.type === 'hello_ack' && message.contextUsage !== undefined) {
      const { contextUsage: _usage, ...rest } = message;
      message = rest;
    }
    if (
      message.type === 'session_list_response' &&
      message.sessions.some((row) => row.contextUsage !== undefined)
    ) {
      message = {
        ...message,
        sessions: message.sessions.map(({ contextUsage: _usage, ...row }) => row),
      };
    }
  }
  if (capabilities.includes(SESSION_CONTROLS_CAPABILITY)) return message;
  if (
    message.type === 'session_choices_response' ||
    message.type === 'session_controls_update_result'
  )
    return undefined;
  if (message.type === 'create_session_response' && message.code !== undefined) {
    const { code: _code, ...rest } = message;
    return rest;
  }
  if (
    message.type === 'hello_ack' &&
    (message.controls !== undefined || message.composerModelSelection !== undefined)
  ) {
    const { controls: _controls, composerModelSelection: _selection, ...rest } = message;
    return rest;
  }
  if (
    message.type === 'session_list_response' &&
    message.sessions.some((row) => row.controls !== undefined)
  ) {
    return {
      ...message,
      sessions: message.sessions.map(({ controls: _controls, ...row }) => row),
    };
  }
  return message;
}
