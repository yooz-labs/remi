/**
 * Types for Claude Code transcript (.jsonl) entries.
 *
 * These represent the structure of entries in Claude Code's
 * transcript files at ~/.claude/projects/<path>/<session-id>.jsonl
 *
 * We treat these files as READ-ONLY and sync their contents
 * into Remi's own in-memory store.
 */

/** A text content block */
export interface TextBlock {
  readonly type: 'text';
  readonly text: string;
}

/** A thinking content block */
export interface ThinkingBlock {
  readonly type: 'thinking';
  readonly thinking: string;
  readonly signature?: string;
}

/** A tool use content block */
export interface ToolUseBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

/** A tool result content block */
export interface ToolResultBlock {
  readonly type: 'tool_result';
  readonly tool_use_id: string;
  readonly content: string | readonly ContentBlock[];
  readonly is_error?: boolean;
  readonly tool_name?: string;
}

/** An image content block */
export interface ImageBlock {
  readonly type: 'image';
  readonly source?: unknown;
}

/** Union of all content block types */
export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

/** Base fields shared by all transcript entries */
interface TranscriptEntryBase {
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly isSidechain?: boolean;
  readonly cwd?: string;
  readonly version?: string;
  readonly gitBranch?: string;
  /**
   * Top-level flag (sibling of `type`/`message`, NOT inside `message`),
   * confirmed present on real `role: "user"` entries by direct inspection of
   * live `~/.claude/projects/*\/*.jsonl` files (#893 review correction). True
   * on entries Claude Code itself injected into a "user"-role slot rather
   * than genuine human keystrokes: an `<agent-message from="...">`-carrying
   * cross-session message, a `<local-command-caveat>` notice, a scheduled/
   * heartbeat task prompt, and a `<system-reminder>`. These are STRUCTURALLY
   * indistinguishable from a real prompt by content shape alone (plain
   * string, `role: "user"`) — `isMeta` is the only discriminator.
   *
   * This is GENERAL shared infrastructure, not specific to any one consumer.
   * It was added for the auto-approve authority trust boundary (#893, deleted
   * in #1125) and is the fix for a second bug (#936): without it, the same
   * `isMeta: true` cohort — notably a subagent's own
   * `<agent-message from="...">` text — renders as the USER's own chat
   * bubble in agent-team sessions (`TranscriptMessageBridge.handleUserEntry`,
   * `user-entry-provenance.ts`).
   */
  readonly isMeta?: boolean;
}

/** A user message entry */
export interface UserEntry extends TranscriptEntryBase {
  readonly type: 'user';
  /** Present only for a converted human queued command; used for replay-safe acceptance. */
  readonly queuedCommandTimestamp?: unknown;
  readonly message: {
    readonly role: 'user';
    readonly content: string | readonly ContentBlock[];
  };
}

/** An assistant message entry */
export interface AssistantEntry extends TranscriptEntryBase {
  readonly type: 'assistant';
  readonly message: {
    readonly model?: string;
    readonly id?: string;
    readonly role: 'assistant';
    readonly content: readonly ContentBlock[];
    readonly stop_reason?: string | null;
    readonly usage?: {
      readonly input_tokens?: number;
      readonly output_tokens?: number;
    };
  };
  readonly requestId?: string;
}

/** A summary entry (conversation summaries for context management) */
export interface SummaryEntry {
  readonly type: 'summary';
  readonly summary: string;
  readonly leafUuid: string;
}

/** A file history snapshot entry */
export interface FileHistoryEntry {
  readonly type: 'file-history-snapshot';
  readonly [key: string]: unknown;
}

/** Union of all transcript entry types */
export type TranscriptEntry = UserEntry | AssistantEntry | SummaryEntry | FileHistoryEntry;

/** Where an entry's line is in its file, in bytes and without its newline. */
export interface TranscriptLine {
  readonly start: number;
  readonly bytes: number;
  /** Its bytes as they were read. Only while the entry is handled: they hold the whole read. */
  readonly raw: () => Uint8Array;
}

/** Events emitted by the transcript watcher */
export interface TranscriptWatcherEvents {
  /** New user message entry */
  onUserMessage?: (entry: UserEntry, liveAppend: boolean, line: TranscriptLine) => void;

  /** New assistant message entry */
  onAssistantMessage?: (entry: AssistantEntry, line: TranscriptLine) => void;

  /** New summary entry */
  onSummary?: (entry: SummaryEntry) => void;

  /** Error reading or parsing transcript */
  onError?: (error: Error) => void;
}

/** Configuration for transcript watcher */
export interface TranscriptWatcherConfig {
  /** Path to the JSONL transcript file */
  readonly filePath: string;

  /** Poll interval in ms for file changes (fallback if fs.watch is unreliable) */
  readonly pollIntervalMs?: number;

  /** Whether to read existing entries on start (vs only new ones) */
  readonly readExisting?: boolean;
}
