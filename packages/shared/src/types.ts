/**
 * Core types for Remi messaging protocol.
 *
 * Design principles:
 * - Every message has a unique ID for deduplication
 * - Every message has delivery states (like WhatsApp)
 * - Messages can be edited (agent updates progressively)
 * - All timestamps are ISO 8601 strings for serialization
 */

import type { ComposerSupport } from './composer.ts';
import type { AnswerPath, HarnessId, SessionChatMode } from './harness.ts';

/** Unique identifier for messages, sessions, etc. */
export type UUID = string;

/** ISO 8601 timestamp string */
export type Timestamp = string;

/** Message delivery states (like WhatsApp checkmarks) */
export type MessageState = 'sending' | 'sent' | 'delivered' | 'read';

/** Who sent the message */
export type MessageSender = 'agent' | 'user' | 'system';

/**
 * Statuses only the removed auto-approve evaluator produced (#576):
 * `evaluating` (deciding a permission) and `approved` (just allowed one).
 * Kept in `AgentStatus` so a client still parses an older daemon.
 *
 * @deprecated #1125: no longer emitted.
 */
export type DeprecatedAgentStatus = 'evaluating' | 'approved';

/**
 * Agent status while working.
 *
 * Hook-sourced lifecycle states (#576):
 *   - `waiting`     — blocked on the user (a permission/question is open).
 *   - `starting`    — the session is spinning up before its first hook fires,
 *                     so clients have a defined pill state from hello_ack.
 *   - `evaluating` / `approved` — see {@link DeprecatedAgentStatus}.
 */
export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'executing'
  | 'waiting'
  | DeprecatedAgentStatus
  | 'starting';

/**
 * Core message type.
 * Immutable after creation except for state transitions and edits.
 */
export interface Message {
  /** Unique message ID (UUID v4) */
  readonly id: UUID;

  /** Session this message belongs to */
  readonly sessionId: UUID;

  /** Who sent this message */
  readonly sender: MessageSender;

  /** Message content (may be updated via edits) */
  content: string;

  /** When the message was created */
  readonly createdAt: Timestamp;

  /** Current delivery state */
  state: MessageState;

  /** When state last changed */
  stateChangedAt: Timestamp;

  /** If edited, when was the last edit */
  editedAt?: Timestamp | undefined;

  /** Is the agent still working on this message */
  isEditing: boolean;

  /** Tool being used (e.g., "Reading file.txt") */
  tool?: string | undefined;
}

/** Bullet point type detected in message content */
export type BulletType = 'dash' | 'asterisk' | 'bullet' | 'numbered';

/**
 * A bullet point extracted from message content.
 * Used for tracking and deduplication across edits.
 */
export interface Bullet {
  /** Session-scoped sequential ID (starts at 1) */
  readonly bulletId: number;

  /** Text content of the bullet (without the marker) */
  readonly content: string;

  /** Type of bullet marker used */
  readonly type: BulletType;

  /** For numbered bullets, the original number (e.g., "1", "2") */
  readonly originalNumber?: string | undefined;

  /** Start line index within the message content (0-based) */
  readonly startLine: number;

  /** End line index inclusive (for multi-line bullets with code blocks) */
  readonly endLine: number;

  /** Whether this bullet contains a code block */
  readonly hasCodeBlock: boolean;

  /** Whether content was truncated (full content available via expand request) */
  readonly isTruncated?: boolean | undefined;

  /** Full content length in bytes (present only if truncated) */
  readonly fullLength?: number | undefined;
}

/**
 * A message with structured bullet information.
 * Extends Message with parsed bullet data for tracking edits.
 */
export interface StructuredMessage extends Message {
  /** Extracted bullets from content */
  readonly bullets: readonly Bullet[];

  /** First bullet ID in this message (for quick reference) */
  readonly firstBulletId?: number | undefined;

  /** Last bullet ID in this message */
  readonly lastBulletId?: number | undefined;
}

/**
 * Acknowledgment sent when message is received/read.
 */
export interface Acknowledgment {
  /** ID of the message being acknowledged */
  readonly messageId: UUID;

  /** New state being acknowledged */
  readonly state: 'delivered' | 'read';

  /** When this ack was created */
  readonly timestamp: Timestamp;
}

/**
 * Question detected in agent output.
 * Parsed from Claude Code's output patterns.
 */
export interface Question {
  /** Unique ID for this question */
  readonly id: UUID;

  /** The question text */
  readonly text: string;

  /** Available options (if any) */
  readonly options: readonly QuestionOption[];

  /** Can user type free-form response */
  readonly allowsFreeText: boolean;

  /** Has this question been answered */
  isAnswered: boolean;

  /** The answer that was given (if answered) */
  answer?: string | undefined;

  /**
   * The Claude agent this prompt belongs to: the hook `agent_id` for a
   * subagent, or undefined (MAIN_AGENT_ID) for the primary agent. Used as the
   * key in QuestionPresenceTracker's pending map and as part of the composite
   * key (`${sessionId}#${agentId}`) in the web client's collection, so a
   * main-agent prompt and a concurrent subagent prompt (#419) coexist instead
   * of overwriting each other (#425). The daemon SessionRegistry keys by
   * question id, so concurrency there holds regardless of this field.
   */
  readonly agentId?: string | undefined;

  /**
   * Where this question came from (#574). The daemon emits two hook-derived
   * questions for one permission cycle: a rich `PermissionRequest` (tool +
   * command + agent context) and a generic `Notification(permission_prompt)`
   * ("Claude needs your permission to use Bash"). The
   * QuestionPresenceTracker's merge policy uses this so a trailing generic
   * notification never overwrites the richer permission-request text/options
   * for the same agent. PTY-parsed prompts are `'pty'`. Optional and
   * ignored on the wire; consumed only by the daemon's notification path.
   */
  readonly source?: QuestionSource | undefined;

  /**
   * Claude Code's `prompt_id` (#887/#885 Q9 candidate): the UUID Claude Code
   * itself stamps on every hook event for the current user turn, present on
   * 100% of hook events observed on this codebase's own capture (Claude Code
   * >= 2.1.196; absent on older installs, see `docs/claude-code-hook-contract.md`).
   * Carried onto a hook-born `Question` at construction time
   * (`HookEventBridge`) and preserved through the PTY-render merge
   * (`QuestionPresenceTracker.consumeAndMerge`). NOT used as this question's
   * own identity — `id` already is, minted once at hook arrival (#887) — this
   * is a same-turn CORRELATION key across the several hook-derived questions
   * (and other hook events entirely) one Claude turn can produce, which `id`
   * cannot express since a fresh `id` is minted per question. Undefined for a
   * genuinely hook-less question (PTY-only: an agent-team native prompt, a
   * subprocess `(y/n)`) — there is no hook event to read it from. Optional
   * and ignored on the wire; consumed only by the daemon's own trace/debug
   * tooling today (`question-trace.ts`).
   */
  readonly promptId?: string | undefined;

  /**
   * Shape discriminator (#626). `'permission'` (the default when omitted) is a
   * single prompt described by `text` + `options`. `'multi_question'` is a
   * structured `AskUserQuestion` tool call: the full set of sub-questions is in
   * `questions`, while `text`/`options` mirror `questions[0]` for back-compat
   * (the lock-screen summary). `'plan_approval'` (#1127) is an `ExitPlanMode`
   * call: the plan is in `detail`, and `options` are the approval choices.
   * The set is open (#1235, ADR 0038): a client that does not know a kind
   * renders `text` + `options` as a generic card, never with a permission's
   * Allow/Deny styling, so a new kind is additive. Sandbox and trust prompts,
   * which Claude draws in the terminal, have no kind: they are `source: 'pty'`
   * cards. The union below lists the kinds this build sends; a client decoding
   * the wire treats any other string as unknown, not as an error.
   */
  readonly kind?: 'permission' | 'multi_question' | 'plan_approval' | undefined;
  /**
   * How a phone answer reaches the harness (#1235, ADR 0038): `structured` (as
   * data, through a held hook or Codex's JSON-RPC), `keystroke` (typed into the
   * terminal behind the screen guards, so it can be refused as stale) or `none`
   * (no phone answer; every `terminalOnly` card). Absent: an older daemon, or a
   * path this daemon did not name; read it as unknown. A `none` card still takes a
   * Cancel: it clears the card, and on a held Claude card it denies the request, so
   * a client keeps its Cancel (the never-stuck floor, #627).
   */
  readonly answerPath?: AnswerPath | undefined;

  /**
   * True when no phone answer can be applied to this card (#1127 review S7):
   * an AskUserQuestion whose input does not parse exactly, so its option
   * numbers cannot be trusted to name the input's options. Every answer to
   * it is refused; it is answered in the terminal, or cancelled from the
   * phone. Clients show no answer controls but Cancel, and the push gets no
   * actionable category.
   */
  readonly terminalOnly?: boolean | undefined;

  /**
   * On a `terminalOnly` card: Cancel only clears the card from the apps (#1178). The agent's own
   * prompt stays open where it is waiting, and nothing is answered, so the card must not say the
   * call is declined. Set by Codex, whose app-server request stays pending after a phone Cancel;
   * absent on Claude's terminal-only cards, whose Cancel denies the call. Clients read it for
   * the Cancel label.
   */
  readonly cancelDismissesOnly?: boolean | undefined;

  /**
   * Long-form text the prompt is about (#1127): the plan of a
   * `'plan_approval'` card, verbatim (markdown). The app shows it in full;
   * the push shows its start; a text-only surface may shorten it. `text`
   * stays a short ask.
   */
  readonly detail?: string | undefined;

  /**
   * The sub-questions for `kind === 'multi_question'` (#626): each carries its
   * own `header`, `text`, `multiSelect`, and `options` (with authored
   * `description`s). Authored by Claude in `AskUserQuestion.tool_input`; the
   * daemon surfaces them verbatim instead of collapsing to the first question.
   */
  readonly questions?: readonly QuestionStep[] | undefined;

  /** Submit-button label for a multi-question form (#626); defaults to "Submit". */
  readonly submitLabel?: string | undefined;

  /**
   * A one-sentence, lock-screen-friendly restatement of what the user is approving
   * (#628), e.g. "Force-push to main?" instead of "Allow Bash: git push --force …".
   * Produced by the auto-approve LLM on an escalate verdict; the daemon no longer
   * reads or writes it.
   *
   * @deprecated #1125: no longer emitted (the LLM that wrote it was removed).
   */
  readonly summary?: string | undefined;

  /**
   * True when `options` is the daemon's honest Yes/No fallback (#718): Claude
   * Code sent no USABLE `permission_suggestions` (none at all, or every entry
   * was filtered out — deny/ask-behavior, an unsupported type), so the daemon
   * substituted the plain binary set instead of a real suggestion-derived
   * card. Consumed by the daemon's question dedup and the web client's
   * richer-wins guard, which treat a fallback set as the bland default. The
   * daemon's PTY merge no longer reads it: since #1134 a PTY parse's options
   * replace a hook record's whether or not they are the fallback.
   * Absent/false for every other question, including the legacy
   * plain-string suggestion path.
   */
  readonly optionsAreFallback?: boolean | undefined;

  /**
   * #753: true when the question was pushed by id through the load-bearing
   * `held` path (`QuestionPresenceTracker.pushHeldHook`): a binary permission
   * prompt whose hook is held for the phone's answer (#1126; Claude's dialog
   * renders during the hold), or a card pushed before its render
   * (AskUserQuestion, ExitPlanMode, a multi-choice permission). The daemon's
   * answer path refuses free text on such a card (#1134), and the terminal
   * attach client banners it. Stamped once at question emission
   * (message-api-setup), so live messages, registry entries, and attach-time
   * re-sends all carry it.
   */
  readonly held?: boolean | undefined;

  /**
   * A fixed label for the places that keep only a flat label of a pending question: the
   * live-sessions registry file (`pendingQuestions`), the hub census and the macOS menu-bar
   * notifications (#1178). Set by a harness whose card text must not leave memory: a Codex card's
   * text is the command Codex asks to run, and it would otherwise be written to disk as the
   * label. When set, `buildPendingQuestionLabel` returns it as it is. Daemon-side; clients ignore it.
   */
  readonly pendingLabel?: string | undefined;

  /**
   * The untruncated signature a human answer was recorded under as session
   * precedent (#990, ADR 0015). Historical: precedent and the code that read
   * this field were removed with the auto-approve judgment.
   *
   * @deprecated #1125: no longer emitted (session precedent was removed).
   */
  readonly precedentSignature?: string | undefined;
}

/**
 * One sub-question of a `kind === 'multi_question'` {@link Question} (#626),
 * mirroring an `AskUserQuestion` entry: a short topic `header`, the `text`, a
 * `multiSelect` flag (pick one vs many), and `options` each with an authored
 * `description`.
 */
export interface QuestionStep {
  /** Short topic chip shown above the question (AskUserQuestion `header`). */
  readonly header?: string | undefined;
  /** The sub-question text. */
  readonly text: string;
  /** True when the user may select MORE THAN ONE option. */
  readonly multiSelect: boolean;
  /** Options for this sub-question. */
  readonly options: readonly QuestionOption[];
}

/**
 * Provenance of a {@link Question} (#574). Drives the daemon's
 * QuestionPresenceTracker merge policy (richer hook text must win over the
 * generic notification fallback) and is otherwise inert on the wire.
 *
 * `'elicitation'` (#889/Q4): an MCP `Elicitation` hook dialog, surfaced as a
 * first-class card instead of a PTY orphan. Deliberately NOT routed through
 * `QuestionPresenceTracker.recordPendingHook` (the `hook-bridge-setup.ts`
 * `onQuestion` callback only stashes `'permission_request'` there — the ONLY
 * source it stashes since #890/Q5 deleted the `'notification'` synthesis) —
 * like any other source-less question, it emits directly, since it is not
 * part of the permission-escalation PTY-arbiter funnel (ADR 0004 scopes that
 * to permission hooks specifically).
 */
export type QuestionSource = 'permission_request' | 'notification' | 'pty' | 'elicitation';

/** Sentinel agent key for the primary (main) agent, whose questions carry no
 *  `agentId`. Normalize `agentId ?? MAIN_AGENT_ID` when building collection keys. */
export const MAIN_AGENT_ID = 'main';

/**
 * Option for a question (e.g., Yes/No, numbered choices).
 */
export interface QuestionOption {
  /** Display label */
  readonly label: string;

  /** Value to send to agent */
  readonly value: string;

  /** Is this the recommended option */
  readonly isRecommended: boolean;

  /** Is this a "yes" type answer */
  readonly isYes: boolean;

  /** Is this a "no" type answer */
  readonly isNo: boolean;

  /**
   * Authored per-option explanation (#626). Present for `AskUserQuestion`
   * options, whose `tool_input` carries a `description` for each choice; this is
   * the text that lets the user understand a choice without seeing the terminal.
   * Absent for plain permission options (Yes / Yes, always / No).
   */
  readonly description?: string | undefined;

  /**
   * Index into the ORIGINAL `permission_suggestions` array this option was
   * derived from (#718). Present only for a structured-suggestion-derived
   * "yes" option (e.g. "Yes, always allow: rm -rf ..."); absent for the
   * plain Yes/No options and for the legacy plain-string suggestion path.
   * Since #1126 a phone answer naming such an option resolves the held hook
   * with `{behavior:"allow", updatedPermissions:[<that suggestion>]}`: a
   * `setMode` or an allow `addRules`, both echoed with
   * `destination: "session"`; both kinds verified live on Claude Code
   * 2.1.287.
   */
  readonly suggestionIndex?: number | undefined;

  /**
   * What a standing option grants (#1126), set with `suggestionIndex`:
   * `'addRules'` allows a rule for this session, `'setMode'` switches the
   * session's permission mode. The lock screen's static "Yes, always" button
   * (REMI_YNA) is offered only for `'addRules'`, where its title is true; a
   * card whose standing option is a `'setMode'` gets no actionable category
   * and is answered in the app. Ignored on the wire otherwise.
   *
   * `'session'` (#1178) is Codex's `acceptForSession`: remi writes no rule or
   * settings file, and sends the decision the request itself listed. Whether
   * Codex accepts it and remembers the command for the session is unknown:
   * none of 7 real command approvals on Codex 0.160.0 listed
   * `acceptForSession` (live step LV-3 (f)). It carries
   * no `suggestionIndex` (there is no suggestion to echo), and like `'setMode'`
   * it gets no lock-screen category.
   */
  readonly standingGrant?: 'addRules' | 'setMode' | 'session' | undefined;

  /**
   * Public marker for an explicit, scoped session action. The grant's
   * repository, working directory, expiry, and lineage remain daemon-private;
   * this marker only tells the client which deliberate action it is selecting.
   *
   * @deprecated #1125: no longer emitted (session workflow grants were removed).
   */
  readonly sessionGrant?: 'github-issue-planning' | undefined;
}

/**
 * Claude Code session being monitored.
 */
export interface Session {
  /** Unique session ID */
  readonly id: UUID;

  /** Session name (derived from command or project) */
  name: string;

  /** When session started */
  readonly startedAt: Timestamp;

  /** When session ended (if ended) */
  endedAt?: Timestamp | undefined;

  /** Current agent status */
  status: AgentStatus;

  /** Is session still active */
  isActive: boolean;
}

/**
 * Connection info for establishing peer connection.
 */
export interface ConnectionInfo {
  /** Connection code (e.g., "AXBY-1234") */
  readonly code: string;

  /** Direct addresses if available */
  readonly directAddresses: readonly string[];

  /** When this connection info expires */
  readonly expiresAt: Timestamp;
}

/**
 * Result type for operations that can fail.
 * Prefer this over throwing exceptions for expected failures.
 */
export type Result<T, E = Error> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** Create a successful result */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

/** Create a failed result */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

/** Check if result is successful */
export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok;
}

/** Check if result is failed */
export function isErr<T, E>(result: Result<T, E>): result is { ok: false; error: E } {
  return !result.ok;
}

/** How a session was discovered */
export type SessionSource = 'daemon' | 'transcript';

/** Session status for discovery. Daemon sessions use 'active'/'idle'/'orphaned'/'detached'; transcript sessions use 'active'/'idle'/'completed'. */
export type DiscoverableSessionStatus = 'active' | 'idle' | 'orphaned' | 'detached' | 'completed';

/**
 * The git workspace a session runs in (#1236 phase B, ADR 0036), as git reports it for the
 * session's directory: read, not remembered, so a session a person started in a worktree is
 * described too and a branch checked out later shows (a list can be one read behind). Not
 * `SessionWorkspace` (protocol.ts), which is what a create request made and when.
 */
export interface SessionGitWorkspace {
  /** The repository's main worktree (a bare repository's own directory). */
  readonly repository: string;
  /** The top level of the worktree the session is in: `repository`, or a linked worktree. */
  readonly directory: string;
  /** The branch checked out there; null when HEAD is detached. */
  readonly branch: string | null;
}

/** Display metadata for the authenticated machine hosting this connection (#1234, ADR 0039).
 * The ID is the relay room ID, not a trust grant. Capabilities apply only to this connection. */
export interface MachineDescriptor {
  readonly id: string;
  readonly name: string;
  /** Open set: clients must accept future platforms. */
  readonly platform: string;
  readonly remiVersion: string;
  readonly harnesses: readonly HarnessId[];
  readonly capabilities: readonly string[];
}

/**
 * The visible profile associated with a session (#1749); absent means the built-in default, or
 * a daemon without the `session_profiles` capability. A hidden profile's sessions carry none.
 */
export interface SessionProfileRef {
  readonly id: string;
  /** The profile's current label. */
  readonly label: string;
  /**
   * `changed`: the profile's configuration differs from the one the session started with.
   * Absent reads as `current`. `removed` is reserved (ADR 0051 A15): a profile that is no
   * longer configured is hidden, so this build never sends it.
   */
  readonly state?: 'current' | 'changed' | 'removed';
}

/** Verified live Claude wait. Both timestamps are Unix milliseconds. */
export interface ProfileLimitWait {
  readonly since: number;
  readonly continuesAt?: number;
}

/**
 * A session visible through the discovery mechanism.
 * Combines daemon-managed sessions and externally-discovered transcript files.
 */
export interface DiscoverableSession {
  readonly contextUsage?: import('./session-actions.ts').ContextUsage | undefined;
  readonly controls?: import('./session-controls.ts').SessionControls | undefined;
  readonly limitWait?: ProfileLimitWait;
  /** The session's visible configured profile, when it has one. */
  readonly profile?: SessionProfileRef;
  /** Session ID (daemon UUID or Claude Code session ID from transcript path) */
  readonly sessionId: string;

  /** Human-readable session name (e.g. "hostname/project/branch") */
  readonly name?: string | undefined;

  /** Project path this session is working in. For transcript sessions, this is decoded from Claude Code's lossy path encoding and may be inaccurate for paths containing dashes. */
  readonly projectPath: string;

  /** Current session status */
  readonly status: DiscoverableSessionStatus;

  /** When the session was created. For daemon sessions: registration time. For transcript sessions: file creation time. */
  readonly createdAt?: Timestamp | undefined;

  /** When the session was last active. For daemon sessions: last disconnection time (or creation time if still connected). For transcript sessions: file modification time. */
  readonly lastActivity: Timestamp;

  /** Number of messages in the session */
  readonly messageCount: number;

  /** Model being used (if known) */
  readonly model?: string | undefined;

  /** Preview of the last message (truncated) */
  readonly lastMessage?: string | undefined;

  /** How this session was discovered */
  readonly source: SessionSource;

  /** Whether this session can be attached to (daemon-managed only) */
  readonly canAttach: boolean;

  /** True when the relay hub verified chat acceptance on this attachable child for this peer. */
  readonly chatAcceptance?: boolean;

  /**
   * Whether this session has a chat writer at all (#1881 P2): typed chat, or a structured writer
   * (Codex). A static property of the session: `false` means remote chat is refused for the
   * session's lifetime (an `agy` PTY session), so a client disables its composer and says to reply
   * in the terminal. Sent for the daemon's own sessions. Absent means an older daemon: a client
   * keeps its earlier behavior (Claude and Codex as before).
   */
  readonly acceptsTypedChat?: boolean | undefined;

  /**
   * Explicit remote chat mode for this session (additive under `protocolVersion = 1`):
   * `'pty_guarded'`, `'structured'`, or `'read_only'`. Absent from older daemons; clients fall
   * back via `legacySessionChatMode`.
   */
  readonly chatMode?: SessionChatMode | undefined;
  /**
   * What the session takes through the composer (ADR 0053), as a fact about the session and not
   * about a connection. Absent from an older daemon and on a session that no daemon hosts.
   */
  readonly composer?: ComposerSupport | undefined;

  /**
   * The Remi session id of the parent that delegated this live worker (M2, hub-delegated
   * subagents). Sent by the worker's own daemon while its delegation lasts, and only when the
   * parent is visible to this device under session and profile visibility. Absent for an ordinary
   * session, a worker whose delegation ended, a hidden parent, and an older daemon.
   */
  readonly parentSessionId?: string | undefined;

  /**
   * A delegated worker's `human_active` latch (M2): true while a person has taken it over, so its
   * parent cannot message it. Present only while the session is a live delegated worker.
   */
  readonly humanActive?: boolean | undefined;

  /** Whether this dead session can be resumed via Claude Code --resume */
  readonly canResume: boolean;

  /**
   * Claude Code session UUID this entry's Claude is bound to (#427/#429).
   * For daemon-sourced entries, this is the pre-assigned binding from
   * SessionStore. For transcript-sourced entries it equals sessionId.
   * Optional because the SessionStore lookup may miss on the daemon-list
   * path (e.g. a daemon entry whose sessions.json record was lost across
   * a crash before the client requested the list).
   */
  readonly claudeSessionId?: string | undefined;

  /**
   * Absolute path to the .jsonl transcript Claude writes to. Populated
   * for all entries where the binding is known. Omitted in the same
   * lookup-miss case described above.
   */
  readonly transcriptPath?: string | undefined;

  /**
   * The harness this session runs under (#1179, ADR 0032), sent for the
   * daemon's own session. The Claude transcripts a daemon finds on disk
   * (`source: 'transcript'`) carry none. A reader treats absence (an older
   * daemon, or a transcript entry) as the default harness (`claude`).
   */
  readonly harness?: HarnessId | undefined;

  /**
   * The harness's own id for this session (#1179). For a Claude entry it equals
   * {@link claudeSessionId}, and for another harness `claudeSessionId` is omitted.
   * Omitted while the id is not known.
   */
  readonly harnessSessionId?: string | undefined;

  /** WebSocket port of the daemon hosting this session (for auto-connect) */
  readonly wsPort?: number;

  /** Stable ID of the hosting machine, matching the enclosing list's machine (#1234). */
  readonly machineId?: string | undefined;

  /** Legacy version-1 routing field; retained for older clients. Use machine for display (#1234). */
  readonly daemonHost?: string;

  /**
   * The git workspace the session runs in (#1236 phase B), on a daemon's own entry. Absent outside
   * a repository, before git has first answered (shortly after the session starts), from a daemon
   * older than phase B, and on transcript entries.
   */
  readonly workspace?: SessionGitWorkspace | undefined;
}

/**
 * Auto-approve eval state surfaced in status displays (#560). Driven by a
 * COUNT (inc on eval start, dec on every end path), not a boolean spinner —
 * a count cannot get "stuck" when concurrent evals interleave start/stop.
 * Times are epoch SECONDS so the statusline shell script can compute elapsed
 * with `date +%s`.
 *
 * @deprecated #1125: no longer emitted (`RemiStatus.autoApprove` is absent
 * from a current daemon's status). Kept so a client still parses an older one.
 */
export interface AutoApproveState {
  /** Evals in flight on this daemon. 0 = idle. */
  inFlight: number;
  /** Epoch seconds the current in-flight batch began (set on 0->1, cleared on
   *  1->0). Status displays show `evaluating <now-sinceS>s`. */
  sinceS: number;
  /** Last settled verdict, for a post-eval cue. */
  lastVerdict: 'approved' | 'escalated' | 'none';
  /** Epoch seconds of the last verdict; displays fade 'approved' after a few
   *  seconds and keep 'escalated' (needs-you) until the next eval. */
  lastVerdictAtS: number;
}

/**
 * The daemon's status snapshot: written (debounced) to the per-port status
 * file the Claude statusline script reads, rendered on the wrapper's
 * reserved-row status bar, and broadcast to clients as `remi_status` (#754)
 * so an attach client can render the same bar.
 */
export interface RemiStatus {
  pid: number;
  connections: number;
  sessionStatus: AgentStatus;
  adapters: string[];
  wsPort: number;
  sessionId: UUID | null;
  repo: string;
  branch: string;
  /** @deprecated #1125: no longer emitted. Present only from an older daemon. */
  autoApprove?: AutoApproveState;
  /**
   * #755: true when at least one connection is attached to the session
   * (#795: any number can be, not just one) — the status label reads
   * "attached". Unlike `connections`, this never counts query-mode utility
   * clients (`remi ls` / `remi kill` / phone session-list polls). Optional so
   * an older writer/reader pair degrades gracefully.
   */
  attached?: boolean;
  /** Always 0 from a current daemon (#795: no more exclusive write lock or
   *  FIFO queue to wait behind). Kept on the wire so a NEWER client reading
   *  this status from an OLDER daemon still renders a sensible "+N waiting"
   *  label. */
  queuedCount?: number;
  /**
   * Distinguishes a session-less hub daemon (`remi serve`, #542) from an
   * ordinary single-session daemon/wrapper process. Optional so an older
   * writer/reader pair (mixed-version upgrade window) degrades gracefully
   * rather than failing a strict shape check.
   */
  mode?: 'hub' | 'session';
  /**
   * The remi binary version this process runs (#539). A daemon holds its
   * binary for life; `remi status`/`ls` compare this against the installed
   * binary to flag stale daemons. Optional for the same mixed-version
   * reasons as `mode`.
   */
  version?: string;
  /**
   * The address the hub listens on and whether it authenticates clients (#1275), so `remi pair`
   * can refuse a hub no phone could reach or pair with. Written by a hub; absent from a session
   * daemon and from a hub older than `remi pair`.
   */
  bind?: string;
  auth?: boolean;
}
