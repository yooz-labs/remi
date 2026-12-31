/**
 * Deterministic builders for the golden protocol fixtures (#895).
 *
 * One builder per {@link ProtocolMessageMap} key, each calling that type's
 * own `create*` factory or strict decoder of independently frozen vectors, so the fixture
 * reflects the real wire shape the factory produces. All non-envelope
 * arguments are fixed literals so builders are reproducible; the envelope
 * `id`/`timestamp` (and, for `session_update`, the nested `session.startedAt`
 * — see `EXTRA_VOLATILE_PATHS`) are the only fields that legitimately differ
 * between calls and must be normalized out before comparison.
 *
 * Used by:
 * - `packages/shared/tests/protocol-fixtures.test.ts` (round-trip + drift
 *   detection against the checked-in JSON fixtures)
 * - `packages/shared/tests/fixtures/protocol/generate.ts` (regenerates the
 *   checked-in JSON fixtures from these same builders)
 */

import { readFileSync } from 'node:fs';
import { decodeBrowserLinkFrame } from '../../../src/browser-links.ts';
import { decodeComposerClearFrame, decodeComposerFrame } from '../../../src/composer.ts';
import { decodeFileDownloadFrame } from '../../../src/file-download.ts';
import { identityFromClaudeId } from '../../../src/harness.ts';
import { decodeImageInsertionFrame } from '../../../src/image-insertion.ts';
import { decodeImageStagingFrame } from '../../../src/image-staging.ts';
import {
  createNotificationHostRequest,
  createNotificationHostResponse,
} from '../../../src/notification-host.ts';
import {
  createAck,
  createAgentOutput,
  createAnswer,
  createAuthChallenge,
  createAuthResponse,
  createAuthResult,
  createBulletExpandRequest,
  createBulletExpandResponse,
  createCompactRequest,
  createCompactResult,
  createConfigReadRequest,
  createConfigReadResponse,
  createConfigWriteRequest,
  createConfigWriteResponse,
  createCreateSessionRequest,
  createCreateSessionResponse,
  createDaemonUpdateAvailable,
  createDetachSession,
  createDetachSessionAck,
  createEdit,
  createError,
  createHello,
  createHelloAck,
  createHubStatus,
  createKillSessionRequest,
  createKillSessionResponse,
  createPing,
  createPong,
  createProfileCheckRequest,
  createProfileGuideRequest,
  createProfileGuideResponse,
  createProfileSettingsRequest,
  createProfileSettingsResponse,
  createProfileStatusRequest,
  createProfileStatusResponse,
  createQuestion,
  createQuestionResolved,
  createQuestionSnapshot,
  createRawPtyOutput,
  createRecentRepositoriesRequest,
  createRecentRepositoriesResponse,
  createRegisterDeviceToken,
  createRemiStatus,
  createReplayBatch,
  createResumeSessionRequest,
  createResumeSessionResponse,
  createSessionChoicesRequest,
  createSessionChoicesResponse,
  createSessionControlsUpdateRequest,
  createSessionControlsUpdateResult,
  createSessionHistoryRequest,
  createSessionHistoryResponse,
  createSessionListRequest,
  createSessionListResponse,
  createSessionProfilesRequest,
  createSessionProfilesResponse,
  createSessionRotated,
  createSessionUpdate,
  createSessionViews,
  createStructuredAgentOutput,
  createSubagentAttention,
  createSubagentControlRequest,
  createSubagentControlResult,
  createSubagentSessionState,
  createTerminalResize,
  createTranscriptContent,
  createTranscriptLoadComplete,
  createTranscriptLoadRequest,
  createUnregisterDeviceToken,
  createUserInput,
  createUserInputResult,
  generateId,
  now,
} from '../../../src/protocol.ts';
import type {
  ConfigSetting,
  HubPendingQuestion,
  ProtocolMessageMap,
  RecentDirectory,
  SessionViewMeta,
  TranscriptContentBlock,
} from '../../../src/protocol.ts';
import { decodeNativeAnswer } from '../../../src/relay/native-answer.ts';
import {
  createSecurePushRegisterRequest,
  createSecurePushRegisterResponse,
  createSecurePushUnregisterRequest,
  createSecurePushUnregisterResponse,
} from '../../../src/secure-push-messages.ts';
import { decodeStructuredChatFrame } from '../../../src/structured-chat.ts';
import { decodeTerminalViewFrame } from '../../../src/terminal-view.ts';
import type {
  Acknowledgment,
  Bullet,
  DiscoverableSession,
  MachineDescriptor,
  Message,
  Question,
  QuestionOption,
  RemiStatus,
  StructuredMessage,
} from '../../../src/types.ts';

export const FIXED_MACHINE: MachineDescriptor = {
  id: '00112233445566778899aabbccddeeff',
  name: 'Remi Workstation',
  platform: 'darwin',
  remiVersion: '0.7.4-dev.1',
  harnesses: ['claude', 'codex'],
  capabilities: ['workspaces'],
};

// Fixed IDs shared across builders so fixtures read coherently (all
// referencing "the same" fixture session/question where that matters).
const SESSION_ID = 'fixture-session-id';
const CLIENT_ID = 'fixture-client-id';
const CLAUDE_SESSION_ID = 'fixture-claude-session-id';
const QUESTION_ID = 'fixture-question-id';
const MESSAGE_ID = 'fixture-message-id';
const REQUEST_ID = 'fixture-request-id';
/** A delegating parent's session id (M2). */
const PARENT_SESSION_ID = 'fixture-parent-session-id';
const FIXED_TIME = '2026-01-01T00:00:00.000Z';
const USAGE_REQUEST_ID = '11111111-aaaa-4aaa-aaaa-111111111111';
const USAGE_RESPONSE_ID = '22222222-aaaa-4aaa-aaaa-222222222222';
const USAGE_PROFILES: ProtocolMessageMap['profile_usage_response']['profiles'] = [
  {
    id: 'work',
    label: 'Work',
    refreshSource: 'codex',
    billing: 'subscription',
    windows: [
      {
        id: 'claude:fiveHour',
        source: 'claude',
        lengthMinutes: 300,
        usedPercent: 90,
        resetsAt: 1767236400,
        observedAt: 1767225600000,
      },
      {
        id: 'codex:primary',
        source: 'codex',
        lengthMinutes: 10080,
        usedPercent: 75.25,
        observedAt: 1767225600012.5,
      },
    ],
    buckets: [
      {
        id: 'codex-tool',
        windows: [
          { id: 'codex:bucket:codex-tool:secondary', source: 'codex', observedAt: 1767225600012.5 },
        ],
      },
    ],
    ordinaryUsageAllowed: false,
    limitReached: 'rate_limit_reached',
    plan: 'pro',
    planDeclared: 'subscription',
    thresholds: { warn: 90, offer: 95 },
    sameAccountAs: ['default'],
    sameAccount: true,
    accountChangedAt: 1767225500000,
    refreshedAt: 1767225600030,
  },
  {
    id: 'default',
    label: 'Default sign-in',
    refreshSource: null,
    billing: 'unknown',
    windows: [],
    ordinaryUsageAllowed: null,
    thresholds: { warn: 90, offer: 95 },
  },
];

const FIXED_MESSAGE: Message = {
  id: MESSAGE_ID,
  sessionId: SESSION_ID,
  sender: 'agent',
  content: 'Fixture message content',
  createdAt: FIXED_TIME,
  state: 'delivered',
  stateChangedAt: FIXED_TIME,
  isEditing: false,
  tool: 'Bash',
};

const FIXED_BULLET: Bullet = {
  bulletId: 1,
  content: 'A fixture bullet',
  type: 'dash',
  startLine: 0,
  endLine: 0,
  hasCodeBlock: false,
};

const FIXED_STRUCTURED_MESSAGE: StructuredMessage = {
  ...FIXED_MESSAGE,
  bullets: [FIXED_BULLET],
  firstBulletId: 1,
  lastBulletId: 1,
};

const FIXED_QUESTION_OPTION: QuestionOption = {
  label: 'Yes',
  value: 'yes',
  isRecommended: true,
  isYes: true,
  isNo: false,
};

const FIXED_NO_OPTION: QuestionOption = {
  label: 'No',
  value: 'no',
  isRecommended: false,
  isYes: false,
  isNo: true,
};

/** Picks with descriptions, for an AskUserQuestion step or a plan approval (#1235). */
const FIXED_PICK_A: QuestionOption = {
  label: 'Option A',
  value: '1',
  description: 'The first approach',
  isRecommended: false,
  isYes: false,
  isNo: false,
};
const FIXED_PICK_B: QuestionOption = {
  label: 'Option B',
  value: '2',
  description: 'The second approach',
  isRecommended: false,
  isYes: false,
  isNo: false,
};

/** A Codex thread id (a UUIDv7) for the Codex cards. */
const CODEX_THREAD_ID = '0199b0a0-0000-7000-8000-000000000000';

const FIXED_QUESTION: Question = {
  id: QUESTION_ID,
  text: 'Allow Bash: ls?',
  options: [FIXED_QUESTION_OPTION],
  allowsFreeText: false,
  isAnswered: false,
};

const FIXED_ACK: Acknowledgment = {
  messageId: MESSAGE_ID,
  state: 'delivered',
  timestamp: FIXED_TIME,
};

const FIXED_DISCOVERABLE_SESSION: DiscoverableSession = {
  sessionId: SESSION_ID,
  name: 'fixture-host/fixture-project/main',
  projectPath: '/Users/fixture/project',
  status: 'active',
  createdAt: FIXED_TIME,
  lastActivity: FIXED_TIME,
  messageCount: 3,
  model: 'yooz-quality',
  lastMessage: 'Last message preview',
  source: 'daemon',
  canAttach: true,
  canResume: false,
  claudeSessionId: CLAUDE_SESSION_ID,
  harness: 'claude',
  harnessSessionId: CLAUDE_SESSION_ID,
  transcriptPath: '/Users/fixture/transcript.jsonl',
  wsPort: 19924,
  daemonHost: 'fixture-host',
};

const FIXED_REMI_STATUS: RemiStatus = {
  pid: 1234,
  connections: 1,
  sessionStatus: 'idle',
  adapters: ['websocket'],
  wsPort: 19924,
  sessionId: SESSION_ID,
  repo: 'remi',
  branch: 'develop',
  // #1125: no `autoApprove` -- a current daemon no longer emits it.
  attached: true,
  queuedCount: 0,
  mode: 'session',
  version: '0.7.4-dev.1',
};

const FIXED_RECENT_DIRECTORY: RecentDirectory = {
  directory: '/Users/fixture/project',
  lastUsed: FIXED_TIME,
  sessionCount: 2,
  displayName: 'project',
};

const FIXED_SESSION_VIEW: SessionViewMeta = {
  agentId: 'fixture-agent-id',
  agentType: 'general-purpose',
  active: true,
};

const FIXED_HUB_PENDING_QUESTION: HubPendingQuestion = {
  id: QUESTION_ID,
  sessionId: SESSION_ID,
  sessionName: 'fixture-session',
  label: 'Permission: Bash',
  createdAt: FIXED_TIME,
};

const FIXED_TRANSCRIPT_BLOCK: TranscriptContentBlock = {
  type: 'text',
  text: 'Fixture transcript text',
};

/**
 * One builder per registry key, using its factory or frozen strict vectors with fixed
 * arguments. Typed against {@link ProtocolMessageMap} so adding a registry
 * key without adding a builder here is a compile error (mirrors the
 * `MessageHandlers` totality property from #896).
 */
/** Copy the independently frozen ADR 0041 vectors, then exercise the strict shipping decoder. */
function imageVector<K extends Extract<keyof ProtocolMessageMap, `image_upload_${string}`>>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../image-staging/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeImageStagingFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict image fixture');
  return message as ProtocolMessageMap[K];
}

function insertionVector<K extends 'image_insert_request' | 'image_insert_result'>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../image-insertion/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeImageInsertionFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict insertion fixture');
  return message as ProtocolMessageMap[K];
}

function browserVector<
  K extends
    | 'browser_link_receiver_request'
    | 'browser_link_receiver_result'
    | 'browser_link_receiver_ended'
    | 'browser_link_candidate',
>(type: K): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../browser-links/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeBrowserLinkFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict browser fixture');
  return message as ProtocolMessageMap[K];
}

function downloadVector<K extends Extract<keyof ProtocolMessageMap, `file_fetch_${string}`>>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../file-download/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeFileDownloadFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict file download fixture');
  return message as ProtocolMessageMap[K];
}

function terminalVector<K extends Extract<keyof ProtocolMessageMap, `session_terminal_${string}`>>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../terminal-view/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeTerminalViewFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict terminal fixture');
  return message as ProtocolMessageMap[K];
}

/** A fixed revision (43 base64url characters); real ones are keyed digests (#1805). */
const CONFIG_REVISION = 'fixture-revision-0123456789abcdefghijklmnop';
const CONFIG_NEXT_REVISION = 'fixture-revision-after-write-0123456789abcd';

/** One setting of each served type, as the hub's registry describes them (#1805, ADR 0052). */
const FIXED_CONFIG_SETTINGS: ConfigSetting[] = [
  {
    key: 'awake.level1',
    title: 'Keep this Mac awake while agents work',
    description:
      'Holds off idle system sleep while a session has real work or a pending question. It does not keep the display on or override lid-close or low-battery sleep.',
    group: 'Keep awake',
    order: 1,
    type: 'boolean',
    default: true,
    appliesAt: 'new-session',
    access: 'app',
    platform: 'macos',
    value: true,
    setInFile: false,
    modified: false,
    writable: true,
  },
  {
    key: 'awake.question_hold_minutes',
    title: 'Question hold',
    description: 'The longest a pending question keeps this Mac awake.',
    group: 'Keep awake',
    order: 2,
    type: 'integer',
    default: 30,
    min: 1,
    max: 1440,
    unit: 'minutes',
    appliesAt: 'new-session',
    access: 'app',
    platform: 'macos',
    value: 45,
    setInFile: true,
    modified: true,
    writable: true,
  },
  {
    key: 'display.max_bullet_length',
    title: 'Bullet length',
    description:
      'The most characters of an agent message shown before it is shortened. 0 shows every message in full.',
    group: 'Display',
    order: 1,
    type: 'integer',
    default: 500,
    min: 0,
    max: 9007199254740991,
    unit: 'characters',
    appliesAt: 'new-session',
    access: 'app',
    platform: 'all',
    value: 500,
    setInFile: false,
    modified: false,
    writable: true,
    overriddenBy: 'environment',
  },
];

const invalidFileSetting = (setting: ConfigSetting): ConfigSetting => ({
  ...setting,
  value: setting.default,
  modified: false,
  writable: false,
});

const builders: { [K in keyof ProtocolMessageMap]: () => ProtocolMessageMap[K] } = {
  notification_host_request: () => createNotificationHostRequest('enable'),
  notification_host_response: () =>
    createNotificationHostResponse('fixture-request-id', {
      success: true,
      state: 'registration_required',
      relayUrl: 'wss://relay.example',
      expiresAt: null,
    }),
  session_terminal_open: () => terminalVector('session_terminal_open'),
  session_terminal_opened: () => terminalVector('session_terminal_opened'),
  session_terminal_read: () => terminalVector('session_terminal_read'),
  session_terminal_snapshot: () => terminalVector('session_terminal_snapshot'),
  session_terminal_unchanged: () => terminalVector('session_terminal_unchanged'),
  session_terminal_close: () => terminalVector('session_terminal_close'),
  session_terminal_closed: () => terminalVector('session_terminal_closed'),
  session_terminal_refused: () => terminalVector('session_terminal_refused'),
  file_fetch_begin: () => downloadVector('file_fetch_begin'),
  file_fetch_accepted: () => downloadVector('file_fetch_accepted'),
  file_fetch_read: () => downloadVector('file_fetch_read'),
  file_fetch_chunk: () => downloadVector('file_fetch_chunk'),
  file_fetch_complete: () => downloadVector('file_fetch_complete'),
  file_fetch_result: () => downloadVector('file_fetch_result'),
  file_fetch_cancel: () => downloadVector('file_fetch_cancel'),
  file_fetch_cancel_result: () => downloadVector('file_fetch_cancel_result'),
  file_fetch_refused: () => downloadVector('file_fetch_refused'),
  browser_link_receiver_request: () => browserVector('browser_link_receiver_request'),
  browser_link_receiver_result: () => browserVector('browser_link_receiver_result'),
  browser_link_receiver_ended: () => browserVector('browser_link_receiver_ended'),
  browser_link_candidate: () => browserVector('browser_link_candidate'),
  chat_submit_request: () => chatVector('chat_submit_request'),
  chat_submit_result: () => chatVector('chat_submit_result'),
  composer_submit_request: () => composerVector('composer_submit_request'),
  composer_submit_result: () => composerVector('composer_submit_result'),
  composer_clear_request: () => composerClearVector('composer_clear_request'),
  composer_clear_result: () => composerClearVector('composer_clear_result'),
  image_insert_request: () => insertionVector('image_insert_request'),
  image_insert_result: () => insertionVector('image_insert_result'),
  image_upload_begin: () => imageVector('image_upload_begin'),
  image_upload_accepted: () => imageVector('image_upload_accepted'),
  image_upload_chunk: () => imageVector('image_upload_chunk'),
  image_upload_chunk_ack: () => imageVector('image_upload_chunk_ack'),
  image_upload_complete: () => imageVector('image_upload_complete'),
  image_upload_result: () => imageVector('image_upload_result'),
  image_upload_cancel: () => imageVector('image_upload_cancel'),
  image_upload_cancel_result: () => imageVector('image_upload_cancel_result'),
  image_upload_refused: () => imageVector('image_upload_refused'),

  // Signed native answers have no unsigned create* factory. Parse the
  // independently signed codec vector through the shipping strict decoder.
  native_answer: () => {
    const vectors = JSON.parse(
      readFileSync(new URL('../relay-v2/native-answer-vectors.json', import.meta.url), 'utf8'),
    ) as { cases: { message: unknown }[] };
    return decodeNativeAnswer(JSON.stringify(vectors.cases[0]?.message));
  },
  secure_push_register_request: () =>
    createSecurePushRegisterRequest({
      token: 'ab'.repeat(32),
      environment: 'sandbox',
      pushPublicKey:
        'BI5TO2-gv3tGJbswZnwB-2B--fi4qsDCdnpguoDXWXsjc-sdgUMxZGXmpOplO6BcUwjUEIEVV3tDyhqEwxthALQ',
      keyVersion: 3,
      pushPrefs: { questions: true },
    }),
  secure_push_register_response: () =>
    createSecurePushRegisterResponse(REQUEST_ID, { success: true, keyVersion: 3 }),
  secure_push_unregister_request: () => createSecurePushUnregisterRequest(),
  secure_push_unregister_response: () =>
    createSecurePushUnregisterResponse(REQUEST_ID, { success: true }),
  user_input_result: () => createUserInputResult(SESSION_ID, MESSAGE_ID, 'accepted'),
  handoff_brief_request: () => ({
    type: 'handoff_brief_request',
    id: REQUEST_ID,
    timestamp: FIXED_TIME,
    sessionId: SESSION_ID,
  }),
  handoff_brief_result: () => ({
    type: 'handoff_brief_result',
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
    sessionId: SESSION_ID,
    requestId: REQUEST_ID,
    outcome: 'ready',
    brief: 'Directory: /fixture',
    omitted: ['branch'],
  }),
  compact_request: () => ({
    ...createCompactRequest(SESSION_ID, 'Focus on remaining test failures'),
    id: REQUEST_ID,
    timestamp: FIXED_TIME,
  }),
  compact_result: () => ({
    ...createCompactResult(REQUEST_ID, SESSION_ID, 'completed', {
      summary: 'Compacted earlier build output and kept current tasks.',
    }),
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
  }),
  subagent_session_state: () => ({
    ...createSubagentSessionState(SESSION_ID, {
      parentSessionId: PARENT_SESSION_ID,
      humanActive: false,
    }),
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
  }),
  subagent_control_request: () => ({
    ...createSubagentControlRequest(SESSION_ID, 'take_over'),
    id: REQUEST_ID,
    timestamp: FIXED_TIME,
  }),
  subagent_control_result: () => ({
    ...createSubagentControlResult(REQUEST_ID, SESSION_ID, 'applied', true),
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
  }),
  subagent_attention: () => ({
    ...createSubagentAttention(PARENT_SESSION_ID, SESSION_ID, 'fixture-event-id', 'permission'),
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
  }),
  answer_result: () => ({
    type: 'answer_result',
    id: MESSAGE_ID,
    timestamp: FIXED_MESSAGE.createdAt,
    requestId: MESSAGE_ID,
    sessionId: SESSION_ID,
    questionId: QUESTION_ID,
    outcome: 'stale',
  }),
  relay_devices_request: () => ({
    type: 'relay_devices_request',
    id: MESSAGE_ID,
    timestamp: FIXED_MESSAGE.createdAt,
  }),
  relay_devices_response: () => ({
    type: 'relay_devices_response',
    id: MESSAGE_ID,
    timestamp: FIXED_MESSAGE.createdAt,
    requestId: MESSAGE_ID,
    devices: [],
  }),
  relay_device_revoke_request: () => ({
    type: 'relay_device_revoke_request',
    id: MESSAGE_ID,
    timestamp: FIXED_MESSAGE.createdAt,
    fingerprint: '0123456789abcdef',
  }),
  relay_device_revoke_response: () => ({
    type: 'relay_device_revoke_response',
    id: MESSAGE_ID,
    timestamp: FIXED_MESSAGE.createdAt,
    requestId: MESSAGE_ID,
    fingerprint: '0123456789abcdef',
    success: true,
    edgeAcknowledged: false,
    error: 'EDGE_UNVERIFIED',
  }),
  hello: () =>
    createHello(CLIENT_ID, '1.0.0', {
      directory: '/Users/fixture/project',
    }),
  hello_ack: () =>
    createHelloAck('1.0.0', SESSION_ID, {
      resumeInfo: { isResume: false, replayCount: 0, nextBulletId: 1 },
      binding: {
        identity: identityFromClaudeId(CLAUDE_SESSION_ID),
        transcriptPath: '/Users/fixture/transcript.jsonl',
      },
      attachState: 'attached',
      daemonVersion: '0.7.4-dev.1',
      harnesses: ['claude', 'codex'],
      capabilities: ['workspaces'],
    }),
  agent_output: () => createAgentOutput(FIXED_MESSAGE),
  structured_agent_output: () => createStructuredAgentOutput(FIXED_STRUCTURED_MESSAGE, false, [1]),
  user_input: () => createUserInput(SESSION_ID, 'echo hi', false, CLAUDE_SESSION_ID),
  ack: () => createAck(FIXED_ACK),
  edit: () => createEdit(MESSAGE_ID, 'Updated content', true, 'Edit'),
  question: () =>
    createQuestion(FIXED_QUESTION, SESSION_ID, identityFromClaudeId(CLAUDE_SESSION_ID)),
  answer: () => createAnswer(SESSION_ID, QUESTION_ID, 'yes', CLAUDE_SESSION_ID),
  session_update: () => createSessionUpdate(SESSION_ID, 'thinking'),
  ping: () => createPing(),
  pong: () => createPong('fixture-ping-id'),
  error: () => createError('FIXTURE_ERROR', 'Fixture error message', { detail: 'extra info' }),
  replay_batch: () => createReplayBatch(SESSION_ID, [], true),
  bullet_expand_request: () => createBulletExpandRequest(SESSION_ID, 1),
  bullet_expand_response: () =>
    createBulletExpandResponse(1, 'Full bullet content here', REQUEST_ID),
  session_list_request: () => createSessionListRequest(true),
  recent_repositories_request: () => createRecentRepositoriesRequest(10),
  profile_usage_request: () => ({
    type: 'profile_usage_request',
    id: USAGE_REQUEST_ID,
    timestamp: FIXED_TIME,
  }),
  profile_usage_refresh_request: () => ({
    type: 'profile_usage_refresh_request',
    id: USAGE_REQUEST_ID,
    timestamp: FIXED_TIME,
    profileId: 'work',
  }),
  profile_usage_response: () => ({
    type: 'profile_usage_response',
    id: USAGE_RESPONSE_ID,
    timestamp: FIXED_TIME,
    requestId: USAGE_REQUEST_ID,
    profiles: USAGE_PROFILES,
  }),
  profile_usage_update: () => ({
    type: 'profile_usage_update',
    id: USAGE_RESPONSE_ID,
    timestamp: FIXED_TIME,
    profiles: USAGE_PROFILES.slice(1),
  }),
  session_profiles_request: () => createSessionProfilesRequest('/Users/fixture/project'),
  session_profiles_response: () =>
    createSessionProfilesResponse(
      REQUEST_ID,
      [{ id: 'default', label: 'Default sign-in', harnesses: ['claude', 'codex', 'agy'] }],
      { id: 'default', source: 'built_in' },
    ),
  session_choices_request: () => createSessionChoicesRequest('work', 'codex'),
  session_choices_response: () =>
    createSessionChoicesResponse(
      { id: REQUEST_ID, profileId: 'work', harness: 'codex' },
      {
        status: 'listed',
        observedAt: FIXED_TIME,
        models: [
          {
            id: 'fixture-model',
            label: 'Fixture model',
            efforts: ['low', 'xhigh'],
            defaultEffort: 'low',
            isDefault: true,
          },
        ],
      },
    ),
  session_controls_update_request: () => ({
    ...createSessionControlsUpdateRequest(SESSION_ID, {
      model: 'fixture-model',
      effort: 'high',
    }),
    id: REQUEST_ID,
    timestamp: FIXED_TIME,
  }),
  session_controls_update_result: () => ({
    ...createSessionControlsUpdateResult(REQUEST_ID, SESSION_ID, 'accepted', {
      appliedOn: 'immediate',
      controls: { model: { id: 'fixture-model' }, effort: 'high' },
    }),
    id: MESSAGE_ID,
    timestamp: FIXED_TIME,
  }),
  profile_status_request: () => createProfileStatusRequest(),
  profile_check_request: () => createProfileCheckRequest('work'),
  profile_status_response: () =>
    createProfileStatusResponse(REQUEST_ID, [
      {
        id: 'default',
        label: 'Default sign-in',
        isDefault: false,
        selectable: true,
        harnesses: [],
      },
      {
        id: 'work',
        label: 'Work',
        isDefault: true,
        selectable: true,
        harnesses: [
          {
            harness: 'claude',
            expects: 'subscription',
            login: 'signed_in',
            checkedAt: FIXED_TIME,
          },
          {
            harness: 'codex',
            expects: 'subscription',
            login: 'signed_in',
            checkedAt: FIXED_TIME,
          },
        ],
      },
    ]),
  profile_settings_request: () => createProfileSettingsRequest('work'),
  profile_settings_response: () =>
    createProfileSettingsResponse(REQUEST_ID, {
      profileId: 'work',
      defaultHarness: 'claude',
      harnesses: [
        { harness: 'claude', expects: 'subscription' },
        { harness: 'codex', expects: 'api_key' },
      ],
      args: ['--model', 'sonnet'],
      envCount: 1,
      folderCount: 2,
      isMachineDefault: true,
      visible: true,
      selectable: true,
    }),
  profile_guide_request: () =>
    createProfileGuideRequest({
      action: 'add',
      profileId: 'work',
      label: 'Work',
      harnesses: ['claude'],
      expects: 'subscription',
    }),
  profile_guide_response: () =>
    createProfileGuideResponse(REQUEST_ID, {
      steps: [
        { text: 'Add profile work.', command: 'remi profile add work --label Work --claude' },
        {
          text: 'Sign in to Claude Code for profile work.',
          command: 'remi profile login work --harness claude',
        },
        {
          text: 'Allow devices to start sessions in profile work.',
          command: 'remi profile remote work selectable',
        },
        { text: 'Verify the profile and its sign-in status.', command: 'remi profile ls' },
      ],
    }),
  recent_repositories_response: () =>
    createRecentRepositoriesResponse(
      [
        {
          repository: '/Users/fixture/project',
          name: 'project',
          lastUsedAt: '2026-10-07T10:00:00.000Z',
        },
      ],
      REQUEST_ID,
    ),
  session_list_response: () =>
    createSessionListResponse([FIXED_DISCOVERABLE_SESSION], REQUEST_ID, [19924, 19925]),
  transcript_content: () =>
    createTranscriptContent(
      SESSION_ID,
      'fixture-entry-uuid',
      'assistant',
      'Fixture transcript content',
      FIXED_STRUCTURED_MESSAGE,
      false,
      {
        tools: ['Bash'],
        model: 'yooz-quality',
        hadThinking: true,
        usage: { input_tokens: 10, output_tokens: 20 },
        contentBlocks: [FIXED_TRANSCRIPT_BLOCK],
      },
    ),
  transcript_load_request: () => createTranscriptLoadRequest(SESSION_ID),
  transcript_load_complete: () => createTranscriptLoadComplete(SESSION_ID, 5, REQUEST_ID),
  create_session_request: () =>
    createCreateSessionRequest('/Users/fixture/project', {
      harness: 'codex',
      args: ['-m', 'fixture-model'],
    }),
  create_session_response: () =>
    createCreateSessionResponse(
      true,
      REQUEST_ID,
      SESSION_ID,
      undefined,
      19924,
      'Fixture notice: the session was started without a terminal.',
    ),
  terminal_resize: () => createTerminalResize(120, 40),
  auth_challenge: () =>
    createAuthChallenge(
      'base64-challenge',
      'AA:BB:CC:DD',
      'base64-server-pubkey',
      {
        ephemeralKey: 'base64-ephemeral-key',
        signature: 'base64-kex-signature',
      },
      'base64-answer-encryption-key',
    ),
  auth_response: () =>
    createAuthResponse('base64-client-pubkey', 'base64-signature', 'EE:FF:00:11', {
      ephemeralKey: 'base64-client-ephemeral-key',
      signature: 'base64-client-kex-signature',
    }),
  auth_result: () => createAuthResult(true, 'base64-server-signature'),
  kill_session_request: () => createKillSessionRequest(SESSION_ID),
  kill_session_response: () => createKillSessionResponse(true, REQUEST_ID),
  raw_pty_output: () => createRawPtyOutput('base64-pty-bytes', SESSION_ID),
  session_history_request: () => createSessionHistoryRequest(10),
  session_history_response: () =>
    createSessionHistoryResponse([FIXED_RECENT_DIRECTORY], REQUEST_ID),
  resume_session_request: () => createResumeSessionRequest(SESSION_ID),
  resume_session_response: () => createResumeSessionResponse(true, REQUEST_ID, SESSION_ID),
  detach_session: () => createDetachSession(SESSION_ID),
  detach_session_ack: () => createDetachSessionAck(SESSION_ID, true),
  register_device_token: () => createRegisterDeviceToken('fixture-device-token', 'ios'),
  unregister_device_token: () => createUnregisterDeviceToken('fixture-device-token'),
  daemon_update_available: () =>
    createDaemonUpdateAvailable('0.7.4-dev.1', '/opt/homebrew/bin/remi'),
  hub_status: () =>
    createHubStatus({
      localClients: 1,
      remoteClients: 0,
      sessions: 2,
      hubVersion: '0.7.4-dev.1',
      pendingQuestions: 1,
      questions: [FIXED_HUB_PENDING_QUESTION],
      autostart: 'installed',
    }),
  session_rotated: () =>
    createSessionRotated(
      SESSION_ID,
      CLAUDE_SESSION_ID,
      '/Users/fixture/transcript.jsonl',
      'resume',
      'fixture-old-claude-session-id',
    ),
  session_views: () => createSessionViews(SESSION_ID, [FIXED_SESSION_VIEW]),
  question_resolved: () => createQuestionResolved(SESSION_ID, QUESTION_ID, 'answered'),
  remi_status: () => createRemiStatus(SESSION_ID, FIXED_REMI_STATUS),
  question_snapshot: () => createQuestionSnapshot(SESSION_ID, [QUESTION_ID]),
  config_read_request: () => createConfigReadRequest(),
  config_read_response: () =>
    createConfigReadResponse(REQUEST_ID, {
      ok: true,
      file: { exists: true, valid: true },
      revision: CONFIG_REVISION,
      settings: FIXED_CONFIG_SETTINGS,
      unknownKeys: ['future_option'],
      canWrite: true,
    }),
  config_write_request: () =>
    createConfigWriteRequest(CONFIG_REVISION, [
      { key: 'awake.question_hold_minutes', value: 45 },
      { key: 'awake.level1', value: false },
    ]),
  config_write_response: () =>
    createConfigWriteResponse(REQUEST_ID, {
      ok: true,
      dryRun: false,
      revision: CONFIG_NEXT_REVISION,
      changes: [
        { key: 'awake.question_hold_minutes', value: 45, appliesAt: 'new-session' },
        { key: 'awake.level1', value: false, appliesAt: 'new-session' },
      ],
    }),
};

function chatVector<K extends 'chat_submit_request' | 'chat_submit_result'>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../structured-chat/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeStructuredChatFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict chat fixture');
  return message as ProtocolMessageMap[K];
}

function composerVector<K extends 'composer_submit_request' | 'composer_submit_result'>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../composer/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeComposerFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing strict composer fixture');
  return message as ProtocolMessageMap[K];
}

function composerClearVector<K extends 'composer_clear_request' | 'composer_clear_result'>(
  type: K,
): ProtocolMessageMap[K] {
  const vectors = JSON.parse(
    readFileSync(new URL('../composer-clear/vectors.json', import.meta.url), 'utf8'),
  ) as { positive: { raw: string; expected: { type: string } }[] };
  const vector = vectors.positive.find((entry) => entry.expected.type === type);
  const message = vector && decodeComposerClearFrame(vector.raw);
  if (!message || message.type !== type) throw new Error('Missing composer clear fixture');
  return message as ProtocolMessageMap[K];
}

/**
 * A second golden for a message type whose wire shape grew: the shape an older peer still sends
 * (#1179 review, G16). `FIXTURE_BUILDERS` holds one current shape per registry type; a variant is
 * named `<type>_<variant>` and written to `<name>.json` beside it, so both shapes are pinned.
 */
const variants: Record<
  string,
  { type: keyof ProtocolMessageMap; build: () => ProtocolMessageMap[keyof ProtocolMessageMap] }
> = {
  create_session_request_controls: {
    type: 'create_session_request',
    build: () =>
      createCreateSessionRequest('/Users/fixture/project', {
        profile: 'work',
        harness: 'codex',
        model: 'fixture-model',
        effort: 'xhigh',
      }),
  },
  create_session_response_choice_unavailable: {
    type: 'create_session_response',
    build: () =>
      createCreateSessionResponse(
        false,
        REQUEST_ID,
        undefined,
        'Choice unavailable',
        undefined,
        undefined,
        undefined,
        undefined,
        'CHOICE_UNAVAILABLE',
      ),
  },
  hello_ack_controls: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        harness: 'codex',
        controls: { model: { id: 'fixture-model', label: 'Fixture model' }, effort: 'xhigh' },
      }),
  },
  session_list_response_controls: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [{ ...FIXED_DISCOVERABLE_SESSION, controls: { model: { id: 'fixture-model' } } }],
        REQUEST_ID,
      ),
  },
  session_choices_response_signed_out: {
    type: 'session_choices_response',
    build: () =>
      createSessionChoicesResponse(
        { id: REQUEST_ID, profileId: 'work', harness: 'codex' },
        { status: 'signed_out', models: [], observedAt: FIXED_TIME },
      ),
  },
  session_choices_response_not_offered: {
    type: 'session_choices_response',
    build: () =>
      createSessionChoicesResponse(
        { id: REQUEST_ID, profileId: 'work', harness: 'agy' },
        { status: 'not_offered', models: [], observedAt: FIXED_TIME },
      ),
  },
  session_choices_response_unavailable: {
    type: 'session_choices_response',
    build: () =>
      createSessionChoicesResponse(
        { id: REQUEST_ID, profileId: 'work', harness: 'codex' },
        { status: 'unavailable', models: [], observedAt: FIXED_TIME },
      ),
  },
  create_session_request_profile: {
    type: 'create_session_request',
    build: () => createCreateSessionRequest('/Users/fixture/project', { profile: 'work' }),
  },
  create_session_response_profile: {
    type: 'create_session_response',
    build: () =>
      createCreateSessionResponse(
        true,
        REQUEST_ID,
        SESSION_ID,
        undefined,
        19924,
        undefined,
        undefined,
        { id: 'work', label: 'Work', state: 'current' },
      ),
  },
  config_read_response_invalid_file: {
    type: 'config_read_response',
    build: () =>
      createConfigReadResponse(REQUEST_ID, {
        ok: true,
        file: {
          exists: true,
          valid: false,
          error: {
            code: 'CONFIG_SETTING_INVALID',
            message: 'A listed setting in config.toml has a value it does not accept.',
            key: 'awake.ttl_minutes',
          },
        },
        revision: CONFIG_REVISION,
        settings: [
          ...FIXED_CONFIG_SETTINGS.slice(0, 2).map(invalidFileSetting),
          {
            key: 'awake.ttl_minutes',
            title: 'Holder lifetime',
            description: 'The longest each caffeinate holder runs before it is renewed.',
            group: 'Keep awake',
            order: 5,
            type: 'integer',
            default: 20,
            min: 1,
            max: 120,
            unit: 'minutes',
            appliesAt: 'new-session',
            access: 'app',
            platform: 'macos',
            value: 20,
            setInFile: true,
            invalidInFile: true,
            modified: false,
            writable: false,
          },
          ...FIXED_CONFIG_SETTINGS.slice(2).map(invalidFileSetting),
        ],
        unknownKeys: [],
        canWrite: false,
      }),
  },
  config_write_request_reset: {
    type: 'config_write_request',
    build: () =>
      createConfigWriteRequest(
        CONFIG_REVISION,
        [{ key: 'awake.question_hold_minutes', reset: true }],
        { dryRun: true },
      ),
  },
  config_write_response_error: {
    type: 'config_write_response',
    build: () =>
      createConfigWriteResponse(REQUEST_ID, {
        ok: false,
        errors: [
          {
            code: 'CONFIG_CONFLICT',
            message: 'config.toml changed since it was read. Read the settings again.',
          },
        ],
      }),
  },
  hello_ack_config: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', null, {
        daemonVersion: '0.9.5-dev.1',
        harnesses: ['claude', 'codex'],
        capabilities: [
          'workspaces',
          'session_profiles',
          'profile_usage',
          'subagent_board',
          'profile_status',
          'config',
          'keep_awake_status',
        ],
      }),
  },
  hub_status_keep_awake: {
    type: 'hub_status',
    build: () =>
      createHubStatus({
        localClients: 1,
        remoteClients: 0,
        sessions: 2,
        hubVersion: '0.9.5-dev.1',
        pendingQuestions: 0,
        questions: [],
        autostart: 'installed',
        keepAwake: { level1: 'holding', level1Sessions: 1 },
      }),
  },
  hello_ack_profile: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        profile: { id: 'work', label: 'Work', state: 'current' },
      }),
  },
  session_list_response_profile: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [
          {
            ...FIXED_DISCOVERABLE_SESSION,
            profile: { id: 'work', label: 'Work', state: 'current' },
          },
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'changed',
            profile: { id: 'work', label: 'Work', state: 'changed' },
          },
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'removed',
            profile: { id: 'old', label: 'Old', state: 'removed' },
          },
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'external',
            source: 'transcript',
            profile: { id: 'work', label: 'Work', state: 'current' },
          },
        ],
        REQUEST_ID,
      ),
  },
  // M2: a delegated worker's parent and latch on an ack and on list entries, the cleared state,
  // a refused control, and an agent-attributed transcript row.
  hello_ack_subagent: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        binding: {
          identity: { harness: 'claude', harnessSessionId: CLAUDE_SESSION_ID },
          transcriptPath: '/Users/fixture/transcript.jsonl',
        },
        acceptsTypedChat: true,
        parentSessionId: PARENT_SESSION_ID,
        humanActive: true,
      }),
  },
  session_list_response_subagent: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: PARENT_SESSION_ID },
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'worker-visible-parent',
            parentSessionId: PARENT_SESSION_ID,
            humanActive: false,
          },
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: 'worker-hidden-parent', humanActive: true },
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: 'ordinary-session' },
        ],
        REQUEST_ID,
      ),
  },
  subagent_session_state_cleared: {
    type: 'subagent_session_state',
    build: () => ({
      ...createSubagentSessionState(SESSION_ID, {}),
      id: MESSAGE_ID,
      timestamp: FIXED_TIME,
    }),
  },
  subagent_control_result_refused: {
    type: 'subagent_control_result',
    build: () => ({
      ...createSubagentControlResult(REQUEST_ID, SESSION_ID, 'refused'),
      id: MESSAGE_ID,
      timestamp: FIXED_TIME,
    }),
  },
  transcript_content_agent: {
    type: 'transcript_content',
    build: () => ({
      ...createTranscriptContent(
        SESSION_ID,
        'remi-agent-fixture-entry',
        'user',
        'Run the failing test again',
        FIXED_STRUCTURED_MESSAGE,
        false,
        { sender: 'agent' },
      ),
      id: MESSAGE_ID,
      timestamp: FIXED_TIME,
    }),
  },
  // #1881 P2: the static chat-writer flag, on an ack and on list entries (false, true, absent).
  hello_ack_accepts_typed_chat: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        binding: {
          identity: { harness: 'agy', harnessSessionId: null },
          transcriptPath: null,
        },
        acceptsTypedChat: false,
      }),
  },
  session_list_response_accepts_typed_chat: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'agy-pty',
            harness: 'agy',
            harnessSessionId: 'fixture-agy-conversation-id',
            claudeSessionId: undefined,
            transcriptPath: undefined,
            acceptsTypedChat: false,
          },
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: 'claude-chat', acceptsTypedChat: true },
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: 'older-daemon' },
        ],
        REQUEST_ID,
      ),
  },
  hello_ack_composer: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        binding: {
          identity: { harness: 'agy', harnessSessionId: null },
          transcriptPath: null,
        },
        acceptsTypedChat: false,
        chatMode: 'read_only',
        capabilities: ['workspaces', 'unified_composer'],
        composer: { input: true, attachments: false },
      }),
  },
  hello_ack_terminal_unavailable: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        binding: {
          identity: { harness: 'codex', harnessSessionId: 'fixture-codex-thread-id' },
          transcriptPath: null,
        },
        capabilities: ['workspaces'],
        terminalUnavailable: 'off',
      }),
  },
  hello_ack_composer_clear: {
    type: 'hello_ack',
    build: () =>
      createHelloAck('1.0.0', SESSION_ID, {
        binding: {
          identity: { harness: 'claude', harnessSessionId: null },
          transcriptPath: null,
        },
        chatMode: 'pty_guarded',
        capabilities: ['workspaces', 'unified_composer', 'composer_clear'],
        composer: { input: true, attachments: false },
      }),
  },
  session_list_response_composer: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [
          {
            ...FIXED_DISCOVERABLE_SESSION,
            acceptsTypedChat: true,
            chatMode: 'pty_guarded',
            composer: { input: true, attachments: true },
          },
          { ...FIXED_DISCOVERABLE_SESSION, sessionId: 'older-daemon' },
        ],
        REQUEST_ID,
      ),
  },
  session_list_response_chat_acceptance: {
    type: 'session_list_response',
    build: () => {
      const { wsPort: _port, daemonHost: _host, ...relaySession } = FIXED_DISCOVERABLE_SESSION;
      return createSessionListResponse(
        [
          { ...relaySession, chatAcceptance: true },
          { ...relaySession, sessionId: 'hookless-claude' },
          { ...relaySession, sessionId: 'explicitly-unsupported', chatAcceptance: false },
        ],
        REQUEST_ID,
      );
    },
  },
  ...Object.fromEntries(
    [
      'refreshed',
      'reread',
      'too_soon',
      'no_live_session',
      'not_applicable',
      'timeout',
      'error',
    ].map(
      (outcome) =>
        [
          `profile_usage_response_${outcome}`,
          {
            type: 'profile_usage_response',
            build: () => ({
              ...FIXTURE_BUILDERS.profile_usage_response(),
              refresh: {
                id: 'work',
                outcome: outcome as NonNullable<
                  ProtocolMessageMap['profile_usage_response']['refresh']
                >['outcome'],
              },
            }),
          },
        ] as const,
    ),
  ),
  session_list_response_limit_wait: {
    type: 'session_list_response',
    build: () => ({
      ...createSessionListResponse(
        [
          { ...FIXED_DISCOVERABLE_SESSION, limitWait: { since: 1767225600000 } },
          {
            ...FIXED_DISCOVERABLE_SESSION,
            sessionId: 'another-live-fixture',
            limitWait: { since: 1767225600000, continuesAt: 1767236400000 },
          },
        ],
        REQUEST_ID,
      ),
      id: USAGE_RESPONSE_ID,
      timestamp: FIXED_TIME,
    }),
  },
  session_profiles_response_no_default: {
    type: 'session_profiles_response',
    build: () =>
      createSessionProfilesResponse(REQUEST_ID, [
        { id: 'default', label: 'Default sign-in', harnesses: ['claude', 'codex', 'agy'] },
      ]),
  },
  session_profiles_response_refused: {
    type: 'session_profiles_response',
    build: () => createSessionProfilesResponse(REQUEST_ID, [], undefined, 'profiles_invalid'),
  },
  profile_status_response_states: {
    type: 'profile_status_response',
    build: () =>
      createProfileStatusResponse(REQUEST_ID, [
        {
          id: 'default',
          label: 'Default sign-in',
          isDefault: false,
          selectable: true,
          harnesses: [],
        },
        {
          id: 'work',
          label: 'Work',
          isDefault: true,
          selectable: true,
          harnesses: [
            {
              harness: 'claude',
              expects: 'subscription',
              login: 'signed_in',
              checkedAt: FIXED_TIME,
            },
            {
              harness: 'codex',
              expects: 'subscription',
              login: 'signed_out',
              checkedAt: FIXED_TIME,
            },
          ],
        },
        {
          id: 'helper',
          label: 'Helper',
          isDefault: false,
          selectable: false,
          harnesses: [
            {
              harness: 'claude',
              expects: 'subscription',
              login: 'not_own_login',
              source: 'apiKeyHelper',
              checkedAt: FIXED_TIME,
            },
            {
              harness: 'codex',
              expects: 'subscription',
              login: 'unknown',
              reason: 'harness_missing',
              checkedAt: FIXED_TIME,
            },
          ],
        },
        {
          id: 'slow',
          label: 'Slow',
          isDefault: false,
          selectable: true,
          harnesses: [
            {
              harness: 'claude',
              expects: 'subscription',
              login: 'unknown',
              reason: 'timeout',
              checkedAt: FIXED_TIME,
            },
          ],
        },
        {
          id: 'custom',
          label: 'Custom',
          isDefault: false,
          selectable: true,
          harnesses: [
            {
              harness: 'claude',
              expects: 'gateway_key',
              login: 'unknown',
              reason: 'not_checked',
              checkedAt: FIXED_TIME,
            },
            {
              harness: 'codex',
              expects: 'subscription',
              login: 'unknown',
              reason: 'error',
              checkedAt: FIXED_TIME,
            },
          ],
        },
      ]),
  },
  profile_status_response_unknown_expects: {
    type: 'profile_status_response',
    build: () =>
      createProfileStatusResponse(REQUEST_ID, [
        {
          id: 'default',
          label: 'Default sign-in',
          isDefault: true,
          selectable: true,
          harnesses: [],
        },
        {
          id: 'gateway',
          label: 'Gateway',
          isDefault: false,
          selectable: true,
          harnesses: [
            {
              harness: 'claude',
              expects: 'gateway_key',
              login: 'unknown',
              reason: 'not_checked',
            },
          ],
        },
      ]),
  },
  profile_status_response_refused: {
    type: 'profile_status_response',
    build: () => createProfileStatusResponse(REQUEST_ID, [], 'profiles_invalid'),
  },
  profile_settings_response_rules: {
    type: 'profile_settings_response',
    build: () =>
      createProfileSettingsResponse(REQUEST_ID, {
        profileId: 'work',
        defaultHarness: 'claude',
        harnesses: [
          { harness: 'claude', expects: 'subscription' },
          { harness: 'codex', expects: 'subscription' },
        ],
        args: ['--add-dir=<path>'],
        envCount: 1,
        folderCount: 2,
        isMachineDefault: true,
        visible: true,
        selectable: true,
        rules: {
          claude: {
            allow: ['Read(<path>)', 'Bash(npm run test)'],
            ask: ['Bash(cat <path>)'],
            deny: ['Edit(<path>)'],
            hookCounts: { PreToolUse: 2, Stop: 1 },
          },
          codex: {
            approvalPolicy: 'on-request',
            sandboxMode: 'workspace-write',
            modelProvider: 'openai',
          },
        },
      }),
  },
  profile_settings_response_rules_error: {
    type: 'profile_settings_response',
    build: () =>
      createProfileSettingsResponse(REQUEST_ID, {
        profileId: 'work',
        harnesses: [
          { harness: 'claude', expects: 'subscription' },
          { harness: 'codex', expects: 'subscription' },
        ],
        args: [],
        envCount: 0,
        folderCount: 0,
        isMachineDefault: false,
        visible: true,
        selectable: false,
        rulesError: { claude: 'invalid', codex: 'missing' },
      }),
  },
  profile_settings_response_default: {
    type: 'profile_settings_response',
    build: () =>
      createProfileSettingsResponse(REQUEST_ID, {
        profileId: 'default',
        harnesses: [],
        args: [],
        envCount: 0,
        folderCount: 0,
        isMachineDefault: true,
        visible: true,
        selectable: true,
      }),
  },
  profile_guide_response_refused: {
    type: 'profile_guide_response',
    build: () => createProfileGuideResponse(REQUEST_ID, { refused: 'in_use' }),
  },
  // A client that asks for optional pushed messages (#1818). The registry `hello` golden stays the
  // older client's hello without the field, which every daemon must keep accepting.
  hello_client_capabilities: {
    type: 'hello',
    build: () => createHello(CLIENT_ID, '1.0.0', { clientCapabilities: ['chat_acceptance'] }),
  },
  hello_ack_machine: {
    type: 'hello_ack',
    build: () => createHelloAck('1.0.0', null, { machine: FIXED_MACHINE }),
  },
  session_list_response_machine: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse([FIXED_DISCOVERABLE_SESSION], REQUEST_ID, [18766], FIXED_MACHINE),
  },
  // Before Phase 5 the request named a directory and nothing else; the registry golden now names
  // a harness and arguments too, and an older client still sends this.
  create_session_request_plain: {
    type: 'create_session_request',
    build: () => createCreateSessionRequest('/Users/fixture/project'),
  },
  // A session's list entry with its workspace (#1236 phase B): a session in a worktree the hub made.
  session_list_response_workspace: {
    type: 'session_list_response',
    build: () =>
      createSessionListResponse(
        [
          {
            ...FIXED_DISCOVERABLE_SESSION,
            projectPath: '/Users/fixture/remi-worktrees/project-feature-fixture',
            workspace: {
              repository: '/Users/fixture/project',
              directory: '/Users/fixture/remi-worktrees/project-feature-fixture',
              branch: 'feature/fixture',
            },
          },
        ],
        REQUEST_ID,
      ),
  },
  // A session in a new worktree (#1236, ADR 0036): the request a client sends to a hub that lists
  // the `workspaces` capability, and the response that says where the session runs.
  create_session_request_workspace: {
    type: 'create_session_request',
    build: () =>
      createCreateSessionRequest('/Users/fixture/project', {
        workspace: {
          repository: '/Users/fixture/project',
          worktree: { branch: 'feature/fixture', base: 'main' },
        },
      }),
  },
  create_session_response_workspace: {
    type: 'create_session_response',
    build: () =>
      createCreateSessionResponse(true, REQUEST_ID, SESSION_ID, undefined, 19924, undefined, {
        repository: '/Users/fixture/project',
        directory: '/Users/fixture/remi-worktrees/project-feature-fixture',
        worktree: { branch: 'feature/fixture', base: '0123456789abcdef0123456789abcdef01234567' },
      }),
  },
  // A resume through a hub (#1129): the hub started a child session daemon for it, so the response
  // says which port the session runs on. A session daemon resumes in its own process and sends none.
  resume_session_response_child: {
    type: 'resume_session_response',
    build: () =>
      createResumeSessionResponse(true, REQUEST_ID, SESSION_ID, undefined, undefined, 19924),
  },
  // A phone's first answer after scanning a pairing link (#1275, ADR 0037): the ordinary signed
  // answer, plus the link's nonce and the name the person gave the phone.
  auth_response_pairing: {
    type: 'auth_response',
    build: () =>
      createAuthResponse('base64-client-pubkey', 'base64-signature', 'EE:FF:00:11', undefined, {
        nonce: 'oKGio6SlpqeoqaqrrK2urw',
        label: 'Fixture phone',
      }),
  },
  // The ack of a daemon before #1237 (ADR 0035), written out field by field rather than derived
  // from the registry golden: a field added to `hello_ack` later must not appear in the ack of a
  // daemon that predates it. A client must accept it.
  hello_ack_legacy: {
    type: 'hello_ack',
    build: () => ({
      type: 'hello_ack',
      id: generateId(),
      timestamp: now(),
      serverVersion: '1.0.0',
      sessionId: SESSION_ID,
      isResume: false,
      replayCount: 0,
      nextBulletId: 1,
      claudeSessionId: CLAUDE_SESSION_ID,
      harness: 'claude',
      harnessSessionId: CLAUDE_SESSION_ID,
      transcriptPath: '/Users/fixture/transcript.jsonl',
      attachState: 'attached',
      daemonVersion: '0.7.4-dev.1',
      harnesses: ['claude', 'codex'],
    }),
  },
  // The "agent needs you" object, frozen (#1235, ADR 0038): one card per kind and answer path,
  // for Claude and Codex. `kind` is an open set: a client renders one it does not know as a
  // generic card.
  question_claude_permission: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          options: [FIXED_QUESTION_OPTION, FIXED_NO_OPTION],
          source: 'permission_request',
          kind: 'permission',
          held: true,
          answerPath: 'structured',
        },
        SESSION_ID,
        identityFromClaudeId(CLAUDE_SESSION_ID),
      ),
  },
  question_claude_ask_user_question: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'Which approach?',
          options: [FIXED_PICK_A, FIXED_PICK_B],
          source: 'permission_request',
          kind: 'multi_question',
          questions: [
            {
              header: 'Approach',
              text: 'Which approach?',
              multiSelect: false,
              options: [FIXED_PICK_A, FIXED_PICK_B],
            },
          ],
          held: true,
          answerPath: 'structured',
        },
        SESSION_ID,
        identityFromClaudeId(CLAUDE_SESSION_ID),
      ),
  },
  question_claude_plan_approval: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'Approve this plan?',
          detail: '# Plan\n1. Read the code\n2. Change it',
          options: [FIXED_PICK_A, FIXED_PICK_B],
          source: 'permission_request',
          kind: 'plan_approval',
          held: true,
          answerPath: 'structured',
        },
        SESSION_ID,
        identityFromClaudeId(CLAUDE_SESSION_ID),
      ),
  },
  // A prompt Claude draws in the terminal with no hook (sandbox network, trust): no kind, typed.
  question_claude_terminal_prompt: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'Allow network access to example.com?',
          options: [FIXED_QUESTION_OPTION, FIXED_NO_OPTION],
          source: 'pty',
          answerPath: 'keystroke',
        },
        SESSION_ID,
        identityFromClaudeId(CLAUDE_SESSION_ID),
      ),
  },
  question_claude_terminal_only: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'mcp__custom__ask wants to ask you something',
          options: [],
          source: 'permission_request',
          kind: 'permission',
          held: true,
          terminalOnly: true,
          answerPath: 'none',
        },
        SESSION_ID,
        identityFromClaudeId(CLAUDE_SESSION_ID),
      ),
  },
  question_codex_command: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'Allow Codex to run: ls',
          options: [FIXED_QUESTION_OPTION, FIXED_NO_OPTION],
          kind: 'permission',
          held: true,
          answerPath: 'structured',
        },
        SESSION_ID,
        { harness: 'codex', harnessSessionId: CODEX_THREAD_ID },
      ),
  },
  question_codex_terminal_only: {
    type: 'question',
    build: () =>
      createQuestion(
        {
          ...FIXED_QUESTION,
          text: 'Codex wants to change files',
          options: [],
          kind: 'permission',
          held: true,
          terminalOnly: true,
          answerPath: 'none',
        },
        SESSION_ID,
        { harness: 'codex', harnessSessionId: CODEX_THREAD_ID },
      ),
  },
  question_resolved_terminal: {
    type: 'question_resolved',
    build: () => createQuestionResolved(SESSION_ID, QUESTION_ID, 'cancelled', 'terminal'),
  },
};

/**
 * Dotted paths, per message type, to fields that are legitimately volatile
 * beyond the universal envelope `id`/`timestamp` (every message has those
 * two; see `generateId()`/`now()` call sites in `protocol.ts`). Only
 * `session_update` has one: `createSessionUpdate` calls `now()` again for
 * the nested `session.startedAt` (protocol.ts, `createSessionUpdate`).
 */
const EXTRA_VOLATILE_PATHS: Partial<Record<keyof ProtocolMessageMap, readonly string[]>> = {
  session_update: ['session.startedAt'],
};

/** A plain JSON-shaped object, as produced by `JSON.parse`. */
type JsonRecord = Record<string, unknown>;

/** Returns a shallow copy of `obj` without `keys` (non-mutating). */
function omitKeys(obj: JsonRecord, keys: readonly string[]): JsonRecord {
  const drop = new Set(keys);
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !drop.has(key)));
}

/** Returns a copy of `obj` with the dotted `path` removed (non-mutating). */
function omitPath(obj: JsonRecord, path: string): JsonRecord {
  const dot = path.indexOf('.');
  if (dot === -1) {
    return omitKeys(obj, [path]);
  }
  const head = path.slice(0, dot);
  const rest = path.slice(dot + 1);
  const child = obj[head];
  if (typeof child !== 'object' || child === null) {
    return obj;
  }
  return { ...obj, [head]: omitPath(child as JsonRecord, rest) };
}

/**
 * Strips the fields that are expected to differ between two otherwise
 * identical messages of `type` (the envelope `id`/`timestamp`, plus any
 * type-specific volatile field from {@link EXTRA_VOLATILE_PATHS}) so the
 * remainder can be compared for wire-shape drift.
 */
export function normalizeForComparison(
  type: keyof ProtocolMessageMap,
  obj: JsonRecord,
): JsonRecord {
  let result = omitKeys(obj, ['id', 'timestamp']);
  for (const path of EXTRA_VOLATILE_PATHS[type] ?? []) {
    result = omitPath(result, path);
  }
  return result;
}

/**
 * Preserve legacy volatile values on regeneration so a wire change does not rewrite
 * unrelated fixtures or their byte-for-byte native preview copies. Every structural
 * field still comes from its own builder, and new fixtures supply their own stable ids.
 */
function preserveFixtureVolatility<T extends ProtocolMessageMap[keyof ProtocolMessageMap]>(
  name: string,
  built: T,
): T {
  let prior: JsonRecord;
  try {
    prior = JSON.parse(
      readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8'),
    ) as JsonRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return built;
    throw error;
  }
  if (prior['type'] !== built.type) return built;
  const result = {
    ...built,
    ...(typeof prior['id'] === 'string' && { id: prior['id'] }),
    ...(typeof prior['timestamp'] === 'string' && { timestamp: prior['timestamp'] }),
  };
  if (result.type === 'session_update' && built.type === 'session_update') {
    const session = prior['session'] as JsonRecord | undefined;
    if (typeof session?.['startedAt'] === 'string')
      return { ...result, session: { ...built.session, startedAt: session['startedAt'] } };
  }
  return result;
}

export const FIXTURE_BUILDERS = Object.fromEntries(
  Object.entries(builders).map(([name, build]) => [
    name,
    () => preserveFixtureVolatility(name, build()),
  ]),
) as typeof builders;

export const FIXTURE_VARIANTS: typeof variants = Object.fromEntries(
  Object.entries(variants).map(([name, variant]) => [
    name,
    {
      type: variant.type,
      build: () => preserveFixtureVolatility(name, variant.build()),
    },
  ]),
);
