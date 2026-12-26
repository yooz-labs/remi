/**
 * Frontend types for Remi web app.
 *
 * These types extend the shared protocol types with UI-specific state.
 */

import type { ImageUploadState } from '@/components/chat/ImageUpload';
import type { SessionControls } from '@remi/shared';
import type { HarnessId, SessionChatMode, SessionProfileRef } from '@remi/shared';
import type { QuestionResolvedMessage } from '@remi/shared/protocol.ts';
import type { AgentStatus, MessageState, Timestamp, UUID } from '@remi/shared/types.ts';

export type { AgentStatus } from '@remi/shared/types.ts';

/** Source that produced a UI message */
export type MessageSource = 'optimistic' | 'pty' | 'transcript';

/**
 * How a question resolved on a channel OTHER than this client's own answer
 * (#652). Derived from the wire type so the two can never drift; drives the
 * brief "resolved elsewhere" trace the card shows before it fades, so a
 * lock-screen or terminal answer leaves visible confirmation instead of
 * vanishing. A new wire reason makes `resolveTraceLabel`'s switch non-exhaustive
 * (a compile error), forcing it to be handled here too.
 */
export type UIQuestionResolvedReason = QuestionResolvedMessage['reason'];

/**
 * Client-side delivery state for a message bubble. Extends the wire-level
 * `MessageState` with `'failed'` -- inferred locally when no `ack` arrives
 * within the timeout after one automatic retry (#663). Never sent over the
 * wire; the daemon only ever acks `'delivered'`.
 */
export type UIMessageState = MessageState | 'failed';

/** @deprecated Unused v1 code-room role; v2 roles belong to relayV2 (#1202). */
export type PeerRole = 'host' | 'client';

/** Connection status for the daemon */
export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'error'
  // Terminal: auto-reconnect exhausted AND port rediscovery found no daemon on
  // the host. Distinct from 'disconnected' (idle) and 'error' (transient). The
  // UI offers a Retry that re-runs discovery. (#435 Phase 1 / P3)
  | 'unreachable';

/** Unique identifier for a daemon connection (e.g. "localhost:18765") */
export type ConnectionId = string & { readonly __brand: 'ConnectionId' };

/** Per-child structured chat route state tracked on a relay connection. */
export interface StructuredChatChildRoute {
  readonly sessionId: string;
  readonly harness: string;
  readonly threadId: string | null;
  readonly attachState: 'attached' | 'queued' | undefined;
  readonly capabilitySupported: boolean;
  readonly chatMode?: SessionChatMode;
}

/** Currently in-flight structured chat submission on a connection. */
export interface StructuredChatPendingTarget {
  readonly sessionId: string;
  readonly threadId: string;
}

/** Per-connection state tracked by the connection manager */
export interface ConnectionState {
  /** Own public identity after manual-approval refusal (#873). */
  readonly relayPin?: import('@/lib/relay-machine-channel').RelayMachinePin;
  readonly relayConfirmation?: string;
  readonly approval?: import('@/lib/connection-approval').ClientApproval | null;
  readonly connectionId: ConnectionId;
  readonly url: string;
  readonly status: ConnectionStatus;
  readonly mode: 'direct' | 'relay';
  readonly needsPassphrase: boolean;
  readonly serverFingerprint: string | null;
  readonly error: string | null;
  /** The session ID from hello_ack (the directly attached session) */
  readonly sessionId: string | null;
  /**
   * Whether this connection holds the session's exclusive write lock
   * ('attached') or is read-only, queued behind another connection
   * ('queued') (#662). `null` before the first hello_ack or when the daemon
   * didn't send the field. A follow-up (#663) renders this as a
   * read-only/waiting state in the UI.
   */
  readonly attachState: 'attached' | 'queued' | null;
  /** Capabilities on this connection's latest hello_ack; absent until then. */
  readonly capabilities?: readonly string[];
  /** Harness binding on this connection's latest hello_ack. */
  readonly harness?: HarnessId;
  readonly harnessSessionId?: string | null;
  /** Explicit remote chat mode on this connection's latest hello_ack, if sent. */
  readonly chatMode?: SessionChatMode;
  /** Ephemeral browser receiver owned by this concrete connection. */
  readonly browserLinks?: import('@/lib/browser-links').BrowserLinksState;
  /** Independently owned child browser receivers on the encrypted machine channel. */
  readonly relayBrowserLinks?: readonly {
    readonly sessionId: string;
    readonly state: import('@/lib/browser-links').BrowserLinksState;
  }[];
  /** Private local download state; available only from this connection's scoped hello. */
  readonly fileDownloadState?: import('@/lib/file-download').FileDownloadState;
  readonly fileDownloadSessionId?: UUID | null;
  readonly fileDownloadAvailable?: boolean;
  readonly relayFileDownloadSessions?: readonly string[];
  readonly relayFileDownloadBusySessionId?: string | null;
  readonly fileDownloadCanCancel?: boolean;
  readonly fileDownloadSaveMessage?: string | null;
  /** Direct image staging UI state owned by this concrete connection. */
  readonly imageUploadState: ImageUploadState;
  /** Session whose upload status should be displayed, retained across reconnects. */
  readonly imageUploadSessionId?: UUID | null;
  /** True only while its exact direct socket/session context can start an upload. */
  readonly imageUploadEnabled: boolean;
  readonly structuredChatNeedsReconnect?: boolean;
  /** In-flight structured chat submission target on this connection's controller, if any. */
  readonly structuredChatPending?: StructuredChatPendingTarget | null;
  /** Relay session currently awaiting its child attach `hello_ack`, if any. */
  readonly structuredChatRelayResumingSessionId?: string | null;
  /** Per-child structured chat route snapshots observed on a relay connection. */
  readonly structuredChatRelayChildren?: readonly StructuredChatChildRoute[];
  /** Every session an ack of this socket named, and the way its messages go (ADR 0053). */
  readonly composerRoutes?: readonly import('@/lib/composer-routes').ComposerRoute[];
  /** The session whose composer message waits for its first result on this connection. */
  readonly composerPending?: string | null;
  /** An outcome left this socket unusable for another composer message. */
  readonly composerNeedsReconnect?: boolean;
  /** Protocol version on this connection's latest hello_ack, for `hubSupport` (M2). */
  readonly protocolVersion?: unknown;
  /**
   * A direct connection whose daemon challenge this client answered with its signing key (M2).
   * Taking over a delegated worker needs it; a relay or an unauthenticated socket is refused.
   */
  readonly signedDirect?: boolean;
  /**
   * The current direct attachment (M2): set by an attaching hello_ack, kept across a readiness
   * refresh of the same attachment, null after a detach, the session's end or a socket drop.
   * Takeover controls need it.
   */
  readonly boardAttachment?: object | null;
  /**
   * The identity of the open, authenticated WebSocket (M2): it changes only when a new socket
   * opens, never on another hello_ack on the same socket. Null while not connected.
   */
  readonly socket?: object | null;
}

/** Message sender type */
export type MessageSender = 'user' | 'agent' | 'system';

/** UI bullet representation */
export interface UIBullet {
  readonly bulletId: number;
  readonly type: 'dash' | 'asterisk' | 'numbered' | 'bullet';
  readonly content: string;
  readonly originalNumber?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly hasCodeBlock?: boolean;
  /** Whether content was truncated */
  readonly isTruncated?: boolean;
  /** Full content length if truncated */
  readonly fullLength?: number;
  /** Full content after expansion (populated on demand) */
  readonly fullContent?: string;
  /** Whether expansion is in progress */
  readonly isExpanding?: boolean;
}

/** UI message representation */
export interface UIMessage {
  readonly id: UUID;
  readonly sessionId: UUID;
  /** Which daemon connection this message arrived from */
  readonly connectionId?: ConnectionId;
  readonly sender: MessageSender;
  readonly content: string;
  readonly timestamp: Timestamp;
  readonly state: UIMessageState;
  /** Text may be in the terminal but Enter was withheld; never retry blindly (#1488). */
  readonly inputMayBePartial?: boolean;
  /** Images that went out with this message through the composer. */
  readonly imageCount?: number;
  /**
   * This waited for its history entry together with another message with the same text, and one of
   * them had images. Which entry is whose is not known, so its entry shows no image and no count.
   */
  readonly entryInDoubt?: boolean;
  /**
   * The time of the newest history entry that the session showed when this was sent, on the host's
   * clock. An entry that is not later is older than this message.
   */
  readonly sentAfter?: Timestamp;
  /** Structured submission is distinct from a transport receipt or model completion. */
  readonly chatSubmission?: {
    readonly outcome: 'pending' | 'queued' | 'accepted' | 'refused' | 'uncertain';
    readonly label: string;
  };
  /** A refused message that is nowhere but on this row. A person can put it back into the box. */
  readonly unsent?: import('@/lib/composer-draft').UnsentMessage;
  readonly isEditing: boolean;
  readonly editedAt?: Timestamp;
  readonly tool?: string;
  /** Transcript entry UUID for deduplication */
  readonly entryUuid?: string;
  /** Conversation binding (`harnessSessionId` / `claudeSessionId`) when this transcript row arrived. */
  readonly conversationId?: string;
  /** Source that produced this message (pty stream or transcript file) */
  readonly source?: MessageSource;
  /** Whether this message is currently being streamed */
  readonly isStreaming?: boolean;
  /** Partial content during streaming */
  readonly streamedContent?: string;
  /** Structured bullets (if available) */
  readonly bullets?: readonly UIBullet[];
  /** First bullet ID in this message */
  readonly firstBulletId?: number;
  /** Last bullet ID in this message */
  readonly lastBulletId?: number;
  /** Raw content blocks from transcript (Text, ToolUse, ToolResult) */
  readonly contentBlocks?: readonly import('@remi/shared/protocol.ts').TranscriptContentBlock[];
  /**
   * For a `sender: 'system'` note describing a failed send (e.g. "Failed to
   * send message"): the `id` of the user message it describes. Lets a
   * resync merge (#687) keep the note attached to its send -- both survive
   * together, or neither does. Client-only bookkeeping; never sent over the
   * wire.
   */
  readonly relatedMessageId?: UUID;
  /**
   * Who submitted a `user` transcript row, when the daemon says it was the delegating parent
   * agent (M2, `transcript_content.sender: 'agent'`). Absent for a person's input and for unknown
   * or historical provenance, which render as before.
   */
  readonly attribution?: SenderAttribution;
}

/**
 * The sender label of an agent-submitted user row (M2): `agent` once the harness accepted it,
 * `agent_submitted` while it was only typed into a Claude PTY (`message.state: 'sent'`).
 */
export type SenderAttribution = 'agent' | 'agent_submitted';

/**
 * A live hub-delegated worker's Board state (M2), from `parentSessionId` / `humanActive` on the
 * session list, the session-bearing `hello_ack` and `subagent_session_state`. Distinct from a
 * Claude subagent view (`UISession.isSubagent` / `parentSessionId`, #499).
 */
export interface UIDelegation {
  /** The delegating parent, absent when it is hidden from this device. */
  readonly parentSessionId?: string;
  /** The worker's `human_active` latch: true while a person has taken it over. */
  readonly humanActive?: boolean;
}

/** Session information for the UI */
export interface UISession {
  readonly id: UUID;
  readonly name: string;
  /** Which daemon connection this session belongs to */
  readonly connectionId: ConnectionId;
  readonly createdAt: Timestamp;
  readonly lastActiveAt: Timestamp;
  readonly status: AgentStatus;
  readonly connectionStatus: ConnectionStatus;
  readonly unreadCount: number;
  /** Current working directory of the agent */
  readonly cwd?: string;
  /** Last agent output preview */
  readonly preview?: string;
  /** Source of this session */
  readonly source?: 'daemon' | 'transcript';
  /** Whether transcript history is loading */
  readonly isLoadingTranscript?: boolean;
  /** Whether the session has a pending question requiring user input */
  readonly questionPending?: boolean;
  /** Whether this dead session can be resumed via Claude Code --resume */
  readonly canResume?: boolean;
  /**
   * Claude Code session UUID this entry's Claude is writing under (#430).
   * Carried in outbound answer/input so the daemon can refuse stale
   * routing when the binding has rotated (e.g. user ran /resume). Shown
   * to the user in the chat header so the binding is verifiable by eye.
   */
  readonly claudeSessionId?: UUID;
  /** Absolute path to the bound .jsonl transcript (#430). */
  readonly transcriptPath?: string;
  /**
   * The harness this session runs under (#1179). Absent means Claude (an older daemon names none);
   * only a harness other than Claude is labeled (`harnessLabel`).
   */
  readonly harness?: HarnessId;
  /** Visible configured profile associated with this session, when present. */
  readonly profile?: SessionProfileRef;
  readonly contextUsage?: import('@remi/shared').ContextUsage | undefined;
  readonly controls?: SessionControls | undefined;
  readonly reportsModel?: boolean;
  /** Whether the profile identity belongs on the card, header, or neither. */
  readonly profileDisplay?: 'hidden' | 'header' | 'card';
  /** Current harness thread, kept separate from the Claude-specific identity. */
  readonly harnessSessionId?: string | null;
  /**
   * Whether the session has a chat writer (#1881 P2), from `hello_ack` and the session list.
   * `false` disables the composer with a read-only notice; absent is an older daemon, read as
   * before for Claude and Codex (`chatUnavailableReason`).
   */
  readonly acceptsTypedChat?: boolean;
  /**
   * Explicit remote chat mode from `hello_ack` and the session list (`'pty_guarded' | 'structured' |
   * 'read_only'`). Absent from older daemons; projected via `projectComposerReadiness`.
   */
  readonly chatMode?: SessionChatMode;
  /**
   * This entry is a subagent view spawned by a parent session, not a
   * top-level session (epic #499 phase 3). Its `id` is the subagent's
   * `agentId`; tapping it loads `agent-<id>.jsonl` via the normal flow.
   */
  readonly isSubagent?: boolean;
  /** For a subagent view: the parent session's id. */
  readonly parentSessionId?: UUID;
  /** For a subagent view: e.g. "Explore", "pr-review-toolkit:code-reviewer". */
  readonly agentType?: string;
  /** For a subagent view: false once it finished (transcript stays viewable). */
  readonly subagentActive?: boolean;
  /**
   * Present while this session is a live hub-delegated worker (M2). Not the Claude subagent view
   * above: a delegated worker is an ordinary, openable session with its own daemon.
   */
  readonly delegation?: UIDelegation;
  /** The attribution of the row the `preview` text came from (M2), shared with the transcript. */
  readonly previewAttribution?: SenderAttribution;
  /**
   * Whether this session's connection holds the exclusive write lock
   * ('attached') or is read-only, queued behind another client
   * ('queued') (#662/#663). Patched from `hello_ack.attachState` and
   * refreshed by a `NOT_ACTIVE_CONNECTION` error. `undefined` (older
   * daemon, or a hello_ack sent outside the attach flow) is treated as
   * attached -- the pre-#662 assumption every hello_ack held the lock.
   */
  readonly attachState?: 'attached' | 'queued';
}

/** Structured option for a question */
export interface UIQuestionOption {
  readonly label: string;
  readonly value: string;
  readonly isYes?: boolean;
  readonly isNo?: boolean;
  readonly isRecommended?: boolean;
  /** Authored per-option explanation (AskUserQuestion `description`, #626). */
  readonly description?: string;
  /** Public marker for an explicit, daemon-scoped session action. */
  readonly sessionGrant?: 'github-issue-planning';
  /** What a standing option grants, by the daemon's meaning (#1126):
   *  `'addRules'` allows a rule for this session, `'setMode'` switches the
   *  session's permission mode. Absent for a one-time Yes, a No, and every
   *  option read off the screen (a hook-less prompt). `'session'` (#1178) is
   *  Codex's `acceptForSession`: remi writes nothing and sends the decision the
   *  request listed; none of 7 real command approvals on Codex 0.160.0 listed
   *  it, so what Codex does with it is unknown (LV-3 (f)). */
  readonly standingGrant?: 'addRules' | 'setMode' | 'session';
}

/** One sub-question of a multi-question (AskUserQuestion) prompt (#626). */
export interface UIQuestionStep {
  readonly header?: string;
  readonly text: string;
  readonly multiSelect: boolean;
  readonly options: readonly UIQuestionOption[];
}

/** Question from the agent requiring user response */
export interface UIQuestion {
  readonly id: UUID;
  readonly sessionId: UUID;
  readonly type: 'yes_no' | 'multi_option' | 'numbered' | 'permission' | 'free_text';
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly structuredOptions?: readonly UIQuestionOption[];
  readonly timestamp: Timestamp;
  /** The answer that was selected (set after answering) */
  readonly answeredWith?: string;
  /** #652: the prompt resolved on another channel (lock screen / terminal /
   *  another client). Set by the `question_resolved` handler when the card was
   *  NOT answered locally, so the card shows a brief trace then fades instead of
   *  vanishing with no confirmation. Mutually exclusive with `answeredWith`. */
  readonly resolvedReason?: UIQuestionResolvedReason;
  /** The Claude agent this prompt belongs to ('main' default). Keys the
   *  collection so a main + subagent prompt coexist rather than overwrite. */
  readonly agentId?: string;
  /** #626: 'multi_question' for an AskUserQuestion with structured sub-questions;
   *  #1127: 'plan_approval' for an ExitPlanMode (its plan in `detail`). The wire set is open
   *  (ADR 0038): a kind this build does not list renders as a generic card. */
  readonly kind?: 'permission' | 'multi_question' | 'plan_approval';
  /** #1127: the long text the prompt is about (an ExitPlanMode's plan), shown in full. */
  readonly detail?: string;
  /** #1127 review S7: no phone answer can be applied (an AskUserQuestion that
   *  did not parse exactly); answer in the terminal, or Cancel. */
  readonly terminalOnly?: boolean;
  /** On a terminal-only card: Cancel only clears the card, the agent's prompt stays open (#1178). */
  readonly cancelDismissesOnly?: boolean;
  /** #626: the full sub-question set (AskUserQuestion), rendered as an interactive
   *  form in #627. */
  readonly questions?: readonly UIQuestionStep[];
  /** #626: submit-button label for the multi-question form. */
  readonly submitLabel?: string;
  /** #627: the answer was submitted and is being applied ("Answering…"). Set on
   *  submit, cleared when the question resolves or fails. */
  readonly submitting?: boolean;
  readonly awaitingRelayOutcome?: boolean;
  readonly submittedAnswer?: string;
  readonly deliveryOutcome?: import('@remi/shared').AnswerResultOutcome;
  /** #627: a daemon older than #1127 could not auto-answer; the card invites
   *  Cancel / terminal. */
  readonly autoAnswerFailed?: boolean;
  /** #718: mirrors `Question.optionsAreFallback` — true when `structuredOptions`
   *  is the daemon's honest Yes/No fallback rather than a real PTY/suggestion-
   *  derived set. Lets the #396 richer-wins guard (`question-merge.ts`)
   *  distinguish the fallback from a genuine 2-option Yes/No question that
   *  happens to share the same labels. */
  readonly optionsAreFallback?: boolean;
}

/** App settings */
export interface AppSettings {
  readonly theme: 'light' | 'dark' | 'system';
  readonly fontSize: 'small' | 'medium' | 'large';
  /**
   * Push when Claude needs an answer (#968).
   *
   * Replaces the single `notifications` flag, which was written by the settings
   * panel and read by nothing — and could not have worked where it mattered
   * anyway: APNS pushes travel daemon -> signaling Worker -> APNS and never
   * consult the client. These two flags are sent up on `register_device_token`
   * and enforced by the daemon at its per-token fan-out.
   */
  readonly notifyQuestions: boolean;
  /** Push the last assistant message when a long turn ends (#914). */
  readonly notifyTurnComplete: boolean;
  /** Push when Claude Code's auto mode blocks a tool call (#1126). */
  readonly notifyHarnessDenied: boolean;
  /** Push when a turn ends on an API error such as a usage or rate limit
   *  (#1153). On by default; independent of "Turn complete". */
  readonly notifyTurnFailed: boolean;
  readonly notifyUsageWarnings: boolean;
  readonly sound: boolean;
  readonly autoReconnect: boolean;
  readonly showTimestamps: boolean;
  /** The images in the chat: small previews, or one line that opens them. */
  readonly imagesInChat: 'previews' | 'line';
}

/** @deprecated Unused v1 code-room configuration (#1202). */
export interface ConnectionConfig {
  /** Direct connection URL (local daemon) */
  readonly directUrl?: string;
  /** Legacy v1 signaling URL */
  readonly signalingUrl?: string;
  /** Connection code for remote access */
  readonly connectionCode?: string;
  /** Peer role (host or client) */
  readonly role: PeerRole;
}

/** Default settings */
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  fontSize: 'medium',
  notifyQuestions: true,
  notifyTurnComplete: true,
  notifyHarnessDenied: true,
  notifyTurnFailed: true,
  notifyUsageWarnings: true,
  sound: true,
  autoReconnect: true,
  showTimestamps: true,
  imagesInChat: 'previews',
};
