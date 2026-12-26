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
 *
 * A file that is shorter than the last read position was cut or rewritten in
 * place, and is read again from its start. A rewrite that is already as long
 * as that position when it is first seen cannot be told from an append.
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
  TranscriptLine,
  TranscriptWatcherConfig,
  TranscriptWatcherEvents,
  UserEntry,
} from './types.ts';

/** Type predicate for TextBlock content blocks */
function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === 'text';
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
/** Reads tried in one step while the file keeps shrinking. The next poll goes on from there. */
const MAX_READ_ATTEMPTS = 3;

/** User and assistant entries have a UUID. Summary and file-history entries do not. */
function entryUuid(entry: TranscriptEntry): string | undefined {
  return entry.type === 'user' || entry.type === 'assistant' ? entry.uuid : undefined;
}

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
  isCurrent: () => boolean,
  onDead?: () => void,
): void {
  (watcher as unknown as import('node:events').EventEmitter).on('error', (err: unknown) => {
    if (!isCurrent()) return;
    events.onError?.(
      new Error(`fs.watch on ${what} failed, falling back to polling: ${errorToString(err)}`),
    );
    if (!isCurrent()) return;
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
  /**
   * Bytes already present on startup are replay, including an incomplete final line. So are those
   * present when a cut file is read again: `rewind` sets Infinity, and the next read sets the size.
   */
  private replayThrough = 0;

  /** All parsed entries (our in-memory copy) */
  private readonly entries: TranscriptEntry[] = [];

  /** Map of entry UUID to index for user/assistant entries (summary and file-history entries lack UUIDs and are not indexed) */
  private readonly entryIndex: Map<string, number> = new Map();

  /** Entries without a UUID that were read before a rewind, as JSON, so none is given twice */
  private readonly rewoundEntries: Set<string> = new Set();

  /** File watcher handle, or that of the directory while waiting for the file */
  private watcher: fs.FSWatcher | null = null;

  /** Poll timer handle */
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  /** Whether the watcher is currently running */
  private running = false;
  /** Goes up with each stop, so that work begun before it can tell, even after a new start */
  private stops = 0;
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

    this.running = true;
    const { stops } = this;
    try {
      // Read existing entries if configured
      if (this.config.readExisting) {
        await this.readNewEntries(true);
      } else {
        // Skip to end of file
        const stat = fs.statSync(this.config.filePath);
        this.fileOffset = stat.size;
      }
    } catch (error) {
      if (stops === this.stops) this.stop();
      throw error;
    }

    // A callback of the replay may have stopped the watcher.
    if (stops === this.stops) this.startWatching();
  }

  /**
   * Stop watching the transcript file. No callback runs after this, also when a callback calls it.
   */
  stop(): void {
    this.stops++;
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
    const { stops } = this;
    const dir = path.dirname(this.config.filePath);

    // Transition from "waiting for file" to "actively watching".
    // Must reset this.running so start() doesn't bail out early.
    const onFileAppeared = (): void => {
      if (stops !== this.stops || !this.running) return;
      this.running = false;
      this.start();
    };

    // Watch the directory for the file to appear
    try {
      const dirWatcher = fs.watch(dir, (_eventType, filename) => {
        if (stops !== this.stops) return;
        if (filename && this.config.filePath.endsWith(filename)) {
          dirWatcher.close();
          if (this.watcher === dirWatcher) this.watcher = null;
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          onFileAppeared();
        }
      });
      this.watcher = dirWatcher;
      // The poll fallback below is already armed, so losing this watcher costs
      // latency, not correctness — the file still gets picked up.
      attachWatcherErrorHandler(
        dirWatcher,
        `directory ${dir}`,
        this.events,
        () => stops === this.stops,
        () => {
          if (this.watcher === dirWatcher) this.watcher = null;
        },
      );

      // Also poll in case fs.watch misses it
      this.pollTimer = setInterval(() => {
        if (stops !== this.stops) return;
        if (fs.existsSync(this.config.filePath)) {
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          dirWatcher.close();
          if (this.watcher === dirWatcher) this.watcher = null;
          onFileAppeared();
        }
      }, this.config.pollIntervalMs);
    } catch (watchErr) {
      // If directory watching fails, fall back to polling only
      this.events.onError?.(
        new Error(`fs.watch on directory failed, using polling: ${errorToString(watchErr)}`),
      );
      if (stops !== this.stops) return;
      this.pollTimer = setInterval(() => {
        if (stops !== this.stops) return;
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
    const { stops } = this;
    this.tailing = true;

    // Use fs.watch for immediate notifications.
    // Listen for both 'change' (in-place append) and 'rename' (atomic write)
    // since macOS FSEvents may emit either depending on how the file is written.
    try {
      const watcher = fs.watch(this.config.filePath, (eventType) => {
        if (
          stops === this.stops &&
          (eventType === 'change' || eventType === 'rename') &&
          this.running
        ) {
          this.readNewEntries();
        }
      });
      this.watcher = watcher;
      attachWatcherErrorHandler(
        watcher,
        `file ${this.config.filePath}`,
        this.events,
        () => stops === this.stops,
        () => {
          if (this.watcher === watcher) this.watcher = null;
        },
      );
    } catch (error) {
      // fs.watch not available on this platform; fall back to polling only
      this.events.onError?.(
        new Error(`fs.watch unavailable, using polling: ${errorToString(error)}`),
      );
      if (stops !== this.stops) return;
    }

    // Also poll as a reliability fallback
    this.pollTimer = setInterval(() => {
      if (stops === this.stops && this.running) {
        this.readNewEntries();
      }
    }, this.config.pollIntervalMs);
  }

  /** Go back to the start of a file that was cut. What was given before is not given again. */
  private rewind(): void {
    this.fileOffset = 0;
    this.replayThrough = Number.POSITIVE_INFINITY;
    for (const entry of this.entries) {
      if (!entryUuid(entry)) this.rewoundEntries.add(JSON.stringify(entry));
    }
  }

  /** The bytes after the last read position, or null when there are none. */
  private readNewBytes(replay: boolean): Buffer | null {
    for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
      const { size } = fs.statSync(this.config.filePath);
      if (size < this.fileOffset) this.rewind();
      if (replay || this.replayThrough === Number.POSITIVE_INFINITY) this.replayThrough = size;

      // No new data
      if (size === this.fileOffset) return null;

      // Read only the new bytes
      const buffer = Buffer.alloc(size - this.fileOffset);
      const fd = fs.openSync(this.config.filePath, 'r');
      try {
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, this.fileOffset);
        // A short read of a file that did not shrink is good as far as it goes.
        if (bytesRead === buffer.length || fs.fstatSync(fd).size >= size) {
          return buffer.subarray(0, bytesRead);
        }
      } finally {
        fs.closeSync(fd);
      }
      // The file was cut after its size was taken, so these bytes may be from two versions of it.
      this.rewind();
    }
    return null;
  }

  /**
   * Read new entries from the file since last read position.
   * Handles incomplete final lines by retaining them for the next read.
   */
  private async readNewEntries(replay = false): Promise<void> {
    const { stops } = this;
    try {
      const buffer = this.readNewBytes(replay);
      if (!buffer) return;

      // Split on newline bytes, so offsets stay exact even where the text is not valid UTF-8.
      // An incomplete final line is not consumed; the next read starts with it.
      const readStart = this.fileOffset;
      const consumed = buffer.lastIndexOf(0x0a) + 1;

      for (let start = 0, end = 0; start < consumed; start = end + 1) {
        // A callback stopped the watcher. A later start goes on with this line.
        if (stops !== this.stops) return;
        end = buffer.indexOf(0x0a, start);
        this.fileOffset = readStart + end + 1;
        const lineStart = readStart + start;
        const lineBytes = end - start;
        const liveAppend = lineStart >= this.replayThrough;
        const trimmed = buffer.toString('utf-8', start, end).trim();
        if (!trimmed) continue;

        // Callers log these messages, so they carry no text from the line. A `JSON.parse` message
        // can quote its input, and a thrown error's name and message can hold anything, so none of
        // them is passed on.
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
          this.processEntry(queuedCommandEntry(raw) ?? (raw as TranscriptEntry), liveAppend, {
            start: lineStart,
            bytes: lineBytes,
            raw: () => buffer.subarray(start, end),
          });
        } catch {
          if (stops !== this.stops) continue;
          this.events.onError?.(
            new Error(`Failed to handle transcript line at byte ${lineStart} (${lineBytes} bytes)`),
          );
        }
      }
    } catch (error) {
      if (stops !== this.stops) throw error;
      this.events.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Process a single parsed transcript entry.
   */
  private processEntry(entry: TranscriptEntry, liveAppend: boolean, line: TranscriptLine): void {
    // Check for duplicate (by UUID for user/assistant entries)
    const uuid = entryUuid(entry);
    if (uuid) {
      if (this.entryIndex.has(uuid)) {
        return; // Already have this entry
      }
      this.entryIndex.set(uuid, this.entries.length);
    } else if (this.rewoundEntries.size > 0 && this.rewoundEntries.has(JSON.stringify(entry))) {
      return; // Already given before the file was cut
    }

    this.entries.push(entry);

    // Emit appropriate event
    switch (entry.type) {
      case 'user':
        this.events.onUserMessage?.(entry, liveAppend, line);
        break;
      case 'assistant':
        this.events.onAssistantMessage?.(entry, line);
        break;
      case 'summary':
        this.events.onSummary?.(entry);
        break;
    }
  }
}
