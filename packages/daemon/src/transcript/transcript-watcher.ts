/**
 * TranscriptWatcher - Watches a Claude Code JSONL transcript file.
 *
 * Reads new entries as they're appended and emits events.
 * Treats the source file as READ-ONLY; never modifies it.
 *
 * Uses a combination of fs.watch (for immediate notification) and
 * polling (as a reliability fallback) to detect new entries.
 * Deduplicates entries by UUID to handle overlapping reads from
 * the watch/poll combination.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorToString } from '@remi/shared';
import { queuedCommandEntry } from './queued-command.ts';
import type {
  AssistantEntry,
  ContentBlock,
  TextBlock,
  TranscriptEntry,
  TranscriptWatcherConfig,
  TranscriptWatcherEvents,
  UserEntry,
} from './types.ts';

/** Type predicate for TextBlock content blocks */
function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === 'text';
}

const DEFAULT_POLL_INTERVAL_MS = 2000;

/**
 * Attach an error listener to an `FSWatcher` so a watch failure degrades
 * instead of killing the process.
 *
 * An `FSWatcher` that emits `'error'` with no listener throws out of the event
 * loop as an `uncaughtException`. The `try/catch` around `fs.watch()` does NOT
 * cover this: it catches only the synchronous construction throw, while the
 * dangerous case is asynchronous — the watched path vanishing later. Transcript
 * files do vanish in normal use (session rotation, `/clear`, cleanup), so
 * without this an unattended daemon dies over a recoverable fs event.
 *
 * Safe to lose: every caller here arms a poll fallback alongside the watcher,
 * so a dead watcher costs notification latency, not correctness.
 *
 * Same pattern and rationale as `cli/live-sessions-watcher.ts`. (Cast because
 * bun-types' `FSWatcher` omits the EventEmitter surface the runtime object
 * actually has.)
 */
function attachWatcherErrorHandler(
  watcher: fs.FSWatcher,
  what: string,
  events: { onError?: ((err: Error) => void) | undefined },
  onDead?: () => void,
): void {
  (watcher as unknown as import('node:events').EventEmitter).on('error', (err: unknown) => {
    events.onError?.(
      new Error(`fs.watch on ${what} failed, falling back to polling: ${errorToString(err)}`),
    );
    try {
      watcher.close();
    } catch {
      // Already closed or unusable; the listener above is what mattered.
    }
    onDead?.();
  });
}

export class TranscriptWatcher {
  private readonly config: Required<TranscriptWatcherConfig>;
  private readonly events: TranscriptWatcherEvents;

  /** Byte offset of last read position in the file */
  private fileOffset = 0;
  /** Bytes already present on startup are replay, including an incomplete final line. */
  private replayThrough = 0;

  /** All parsed entries (our in-memory copy) */
  private readonly entries: TranscriptEntry[] = [];

  /** Map of entry UUID to index for user/assistant entries (summary and file-history entries lack UUIDs and are not indexed) */
  private readonly entryIndex: Map<string, number> = new Map();

  /** File watcher handle */
  private watcher: fs.FSWatcher | null = null;

  /** Poll timer handle */
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  /** Whether the watcher is currently running */
  private running = false;
  private tailing = false;

  constructor(config: TranscriptWatcherConfig, events: TranscriptWatcherEvents = {}) {
    this.config = {
      filePath: config.filePath,
      pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      readExisting: config.readExisting ?? true,
    };
    this.events = events;
  }

  /** Whether the watcher is active */
  get isRunning(): boolean {
    return this.running;
  }

  /** The initial replay is complete and subsequent reads are live tail reads. */
  get isTailing(): boolean {
    return this.tailing;
  }

  /** The transcript file path being watched */
  get filePath(): string {
    return this.config.filePath;
  }

  /** Number of entries read so far */
  get entryCount(): number {
    return this.entries.length;
  }

  /** Get all entries */
  getEntries(): readonly TranscriptEntry[] {
    return this.entries;
  }

  /** Get entry by UUID */
  getEntry(uuid: string): TranscriptEntry | undefined {
    const index = this.entryIndex.get(uuid);
    if (index === undefined) return undefined;
    return this.entries[index];
  }

  /** Get all user messages */
  getUserMessages(): UserEntry[] {
    return this.entries.filter((e): e is UserEntry => e.type === 'user');
  }

  /** Get all assistant messages */
  getAssistantMessages(): AssistantEntry[] {
    return this.entries.filter((e): e is AssistantEntry => e.type === 'assistant');
  }

  /**
   * Extract clean text content from an assistant entry.
   * Filters out thinking, tool_use, and tool_result blocks; returns only text content.
   */
  getAssistantText(entry: AssistantEntry): string {
    return entry.message.content
      .filter(isTextBlock)
      .map((b) => b.text)
      .join('\n');
  }

  /**
   * Get the model used for a given assistant entry.
   */
  getModel(entry: AssistantEntry): string | undefined {
    return entry.message.model;
  }

  /**
   * Force an immediate read of new entries.
   * Useful when an external signal (e.g., PTY idle) indicates
   * new transcript data is available without waiting for the poll cycle.
   */
  async forceRead(): Promise<void> {
    if (this.tailing) {
      await this.readNewEntries();
    }
  }

  /**
   * Start watching the transcript file.
   * If readExisting is true, reads all existing entries first.
   */
  async start(): Promise<void> {
    if (this.running) return;

    // Check if file exists
    if (!fs.existsSync(this.config.filePath)) {
      // File doesn't exist yet; wait for it
      this.waitForFile();
      return;
    }

    // Read existing entries if configured
    if (this.config.readExisting) {
      await this.readNewEntries(true);
    } else {
      // Skip to end of file
      const stat = fs.statSync(this.config.filePath);
      this.fileOffset = stat.size;
    }

    this.startWatching();
  }

  /**
   * Stop watching the transcript file.
   */
  stop(): void {
    this.running = false;
    this.tailing = false;

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Wait for the transcript file to be created, then start watching.
   */
  private waitForFile(): void {
    this.running = true;
    const dir = path.dirname(this.config.filePath);

    // Transition from "waiting for file" to "actively watching".
    // Must reset this.running so start() doesn't bail out early.
    const onFileAppeared = (): void => {
      if (!this.running) return;
      this.running = false;
      this.start();
    };

    // Watch the directory for the file to appear
    try {
      const dirWatcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && this.config.filePath.endsWith(filename)) {
          dirWatcher.close();
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          onFileAppeared();
        }
      });
      // The poll fallback below is already armed, so losing this watcher costs
      // latency, not correctness — the file still gets picked up.
      attachWatcherErrorHandler(dirWatcher, `directory ${dir}`, this.events);

      // Also poll in case fs.watch misses it
      this.pollTimer = setInterval(() => {
        if (fs.existsSync(this.config.filePath)) {
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          dirWatcher.close();
          onFileAppeared();
        }
      }, this.config.pollIntervalMs);
    } catch (watchErr) {
      // If directory watching fails, fall back to polling only
      this.events.onError?.(
        new Error(`fs.watch on directory failed, using polling: ${errorToString(watchErr)}`),
      );
      this.pollTimer = setInterval(() => {
        if (fs.existsSync(this.config.filePath)) {
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          onFileAppeared();
        }
      }, this.config.pollIntervalMs);
    }
  }

  /**
   * Start watching for changes to the transcript file.
   */
  private startWatching(): void {
    this.running = true;
    this.tailing = true;

    // Use fs.watch for immediate notifications.
    // Listen for both 'change' (in-place append) and 'rename' (atomic write)
    // since macOS FSEvents may emit either depending on how the file is written.
    try {
      this.watcher = fs.watch(this.config.filePath, (eventType) => {
        if ((eventType === 'change' || eventType === 'rename') && this.running) {
          this.readNewEntries();
        }
      });
      attachWatcherErrorHandler(this.watcher, `file ${this.config.filePath}`, this.events, () => {
        this.watcher = null;
      });
    } catch (error) {
      // fs.watch not available on this platform; fall back to polling only
      this.events.onError?.(
        new Error(`fs.watch unavailable, using polling: ${errorToString(error)}`),
      );
    }

    // Also poll as a reliability fallback
    this.pollTimer = setInterval(() => {
      if (this.running) {
        this.readNewEntries();
      }
    }, this.config.pollIntervalMs);
  }

  /**
   * Read new entries from the file since last read position.
   * Handles incomplete final lines by retaining them for the next read.
   */
  private async readNewEntries(replay = false): Promise<void> {
    let fd: number | null = null;
    try {
      const stat = fs.statSync(this.config.filePath);
      if (replay) this.replayThrough = stat.size;

      // No new data
      if (stat.size <= this.fileOffset) return;

      // Read only the new bytes
      const bufferSize = stat.size - this.fileOffset;
      const buffer = Buffer.alloc(bufferSize);
      fd = fs.openSync(this.config.filePath, 'r');
      fs.readSync(fd, buffer, 0, bufferSize, this.fileOffset);
      fs.closeSync(fd);
      fd = null;

      // Parse the new data line by line
      const newData = buffer.toString('utf-8');
      const lines = newData.split('\n');

      // If the data doesn't end with a newline, the last element is incomplete;
      // don't advance offset past it so it's included in the next read.
      const hasTrailingNewline = newData.endsWith('\n');
      const lastIncomplete = !hasTrailingNewline ? (lines.pop() ?? '') : '';
      const bytesConsumed = bufferSize - Buffer.byteLength(lastIncomplete, 'utf-8');
      let lineOffset = this.fileOffset;
      this.fileOffset += bytesConsumed;

      for (const line of lines) {
        const lineStart = lineOffset;
        const lineBytes = Buffer.byteLength(line, 'utf-8');
        const liveAppend = lineStart >= this.replayThrough;
        lineOffset += lineBytes + 1;
        const trimmed = line.trim();
        if (!trimmed) continue;

        // Callers log these messages, so they carry no text from the line. A `JSON.parse` message
        // can quote its input, and a callback's message can hold anything, so neither is passed on.
        let raw: unknown;
        try {
          raw = JSON.parse(trimmed);
        } catch {
          this.events.onError?.(
            new Error(`Failed to parse transcript line at byte ${lineStart} (${lineBytes} bytes)`),
          );
          continue;
        }
        try {
          this.processEntry(queuedCommandEntry(raw) ?? (raw as TranscriptEntry), liveAppend);
        } catch (error) {
          const name = error instanceof Error ? error.name : typeof error;
          this.events.onError?.(
            new Error(
              `Failed to handle transcript line at byte ${lineStart} (${lineBytes} bytes): ${name}`,
            ),
          );
        }
      }
    } catch (error) {
      this.events.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed or invalid */
        }
      }
    }
  }

  /**
   * Process a single parsed transcript entry.
   */
  private processEntry(entry: TranscriptEntry, liveAppend: boolean): void {
    // Check for duplicate (by UUID for user/assistant entries)
    const uuid = entry.type === 'user' || entry.type === 'assistant' ? entry.uuid : undefined;
    if (uuid) {
      if (this.entryIndex.has(uuid)) {
        return; // Already have this entry
      }
      this.entryIndex.set(uuid, this.entries.length);
    }

    this.entries.push(entry);

    // Emit appropriate event
    switch (entry.type) {
      case 'user':
        this.events.onUserMessage?.(entry, liveAppend);
        break;
      case 'assistant':
        this.events.onAssistantMessage?.(entry);
        break;
      case 'summary':
        this.events.onSummary?.(entry);
        break;
    }
  }
}
