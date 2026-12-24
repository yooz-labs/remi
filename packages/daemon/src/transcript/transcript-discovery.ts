/**
 * TranscriptDiscovery - Discovers Claude Code sessions from transcript files.
 *
 * Scans a primary projects directory and optional profile roots for .jsonl
 * transcripts and extracts session metadata for the discovery feature.
 *
 * READ-ONLY: Never modifies any Claude Code files.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DiscoverableSession } from '@remi/shared';
import { log } from '../cli/logger.ts';
import { queuedCommandEntry } from './queued-command.ts';
import type {
  AssistantEntry,
  ContentBlock,
  TextBlock,
  TranscriptEntry,
  UserEntry,
} from './types.ts';
import { isWrappedNonHumanText } from './user-entry-provenance.ts';

/** Type predicate for TextBlock content blocks */
function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === 'text';
}

const loggedDuplicates = new Set<string>();

/** Default Claude Code projects directory */
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/** Configuration for transcript discovery */
export interface TranscriptDiscoveryConfig {
  /** Directory to scan for transcript files (default: ~/.claude/projects/) */
  readonly projectsDir?: string;

  /** Hub-only roots, read on every scan in configuration order. */
  readonly profileRoots?:
    | (() => readonly {
        readonly profile: string;
        readonly projectsDir: string;
      }[])
    | undefined;
  /** Profile owning the primary root, when this is a profile session. */
  readonly primaryProfile?: string | undefined;

  /** Maximum age in ms before a session is marked 'completed' (default: 1 hour). Sessions modified within 5 minutes are 'active'; between 5 minutes and this threshold are 'idle'. */
  readonly activeThresholdMs?: number;

  /** Maximum number of sessions to return (default: 50) */
  readonly maxResults?: number;
}

/** Info extracted from scanning a transcript file */
interface TranscriptFileInfo {
  readonly filePath: string;
  readonly profile?: string;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly lastModified: Date;
  readonly fileSize: number;
}

/**
 * Discover Claude Code sessions from transcript files on disk.
 *
 * Scans the primary and optional profile roots, reading only each file tail.
 * Within a root all files remain visible; across roots the first root wins for
 * each ID. Duplicate IDs are logged once per ID prefix and root count, without paths.
 * profileOfTranscript identifies the winning root for local resume decisions.
 */
export class TranscriptDiscovery {
  private readonly config: Required<
    Pick<TranscriptDiscoveryConfig, 'projectsDir' | 'activeThresholdMs' | 'maxResults'>
  > &
    Pick<TranscriptDiscoveryConfig, 'primaryProfile' | 'profileRoots'>;

  constructor(config: TranscriptDiscoveryConfig = {}) {
    this.config = {
      projectsDir: config.projectsDir ?? CLAUDE_PROJECTS_DIR,
      primaryProfile: config.primaryProfile,
      profileRoots: config.profileRoots,
      activeThresholdMs: config.activeThresholdMs ?? 60 * 60 * 1000, // 1 hour
      maxResults: config.maxResults ?? 50,
    };
  }

  /**
   * Discover all sessions, sorted by last activity (most recent first).
   * Excludes sessions already managed by the daemon (by session ID).
   */
  discoverSessions(excludeSessionIds: Set<string> = new Set()): DiscoverableSession[] {
    return this.discoverProfiledSessions(excludeSessionIds).map(({ session }) => session);
  }

  /**
   * `discoverSessions`, each with the profile whose root won its ID, all from one scan. Asking
   * `profileOfTranscript` per session instead walks every project directory again each time.
   */
  discoverProfiledSessions(
    excludeSessionIds: Set<string> = new Set(),
  ): { readonly session: DiscoverableSession; readonly profile: string | undefined }[] {
    const files = this.findTranscriptFiles();
    const sessions: { session: DiscoverableSession; profile: string | undefined }[] = [];

    for (const file of files) {
      if (excludeSessionIds.has(file.sessionId)) {
        continue;
      }

      const session = this.fileToDiscoverableSession(file);
      if (session) {
        sessions.push({ session, profile: file.profile });
      }

      if (sessions.length >= this.config.maxResults) {
        break;
      }
    }

    return sessions;
  }

  /**
   * Get the transcript directory path for a given project.
   * Encodes the project's absolute path into the Claude Code projects directory structure.
   *
   * NOTE: Claude Code's encoding (replacing `/` with `-`) is lossy. Paths containing
   * dashes cannot be reliably decoded back (e.g., `/Users/my-project` and `/Users/my/project`
   * produce the same encoded form). The `projectPath` on discovered sessions may be inaccurate.
   */
  getProjectTranscriptDir(projectPath: string): string {
    const encodedPath = projectPath.replace(/\//g, '-');
    return path.join(this.config.projectsDir, encodedPath);
  }

  /**
   * Find a transcript file path by its session ID (the UUID filename without .jsonl).
   * Returns the file path if found, null otherwise.
   */
  findTranscriptBySessionId(sessionId: string): string | null {
    const files = this.findTranscriptFiles();
    const match = files.find((f) => f.sessionId === sessionId);
    return match?.filePath ?? null;
  }

  profileOfTranscript(sessionId: string): string | undefined {
    return this.findTranscriptFiles().find((file) => file.sessionId === sessionId)?.profile;
  }

  /**
   * The directory a transcript was recorded in: the `cwd` of the first entry that names one, read
   * from the first 64 KiB of the file (#1129). A project directory's name is a lossy encoding of
   * the path (every `/` became `-`), so a project with a dash in its name cannot be decoded from
   * it; the transcript's own `cwd` is the truth. Null when the file is gone, unreadable, or no
   * entry in the part read names one. READ-ONLY.
   */
  readTranscriptCwd(filePath: string): string | null {
    const HEAD_BYTES = 64 * 1024;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0);
      // A file longer than the part read ends mid-line; that last piece is not JSON and is skipped
      // like any other line that is not.
      for (const line of buffer.toString('utf-8', 0, read).split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as { cwd?: unknown };
          if (typeof entry.cwd === 'string' && entry.cwd !== '') return entry.cwd;
        } catch {
          // Not JSON: skipped, like the tail reader skips a partial line.
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Nothing to do about a failed close of a read-only descriptor.
        }
      }
    }
  }

  /**
   * Find all .jsonl transcript files across all projects.
   * Sorted by last modification time (most recent first).
   */
  private findTranscriptFiles(): TranscriptFileInfo[] {
    const roots = [
      { projectsDir: this.config.projectsDir, profile: this.config.primaryProfile },
      ...(this.config.profileRoots?.() ?? []),
    ];
    const winners: TranscriptFileInfo[] = [];
    const earlierIds = new Set<string>();
    const rootCounts = new Map<string, number>();
    const scanned = new Set<string>();
    for (const root of roots) {
      const idsInRoot = new Set<string>();
      try {
        // Profiles may link to one projects directory. The first root wins every ID in it, so
        // reading it again could add nothing.
        const real = fs.realpathSync(root.projectsDir);
        if (scanned.has(real)) continue;
        scanned.add(real);
        for (const dirName of fs.readdirSync(root.projectsDir)) {
          const dirPath = path.join(root.projectsDir, dirName);
          try {
            if (!fs.statSync(dirPath).isDirectory()) continue;
          } catch {
            continue;
          }
          for (const file of this.listJsonlFiles(dirPath)) {
            idsInRoot.add(file.sessionId);
            if (!earlierIds.has(file.sessionId))
              winners.push({
                ...file,
                ...(root.profile !== undefined && { profile: root.profile }),
              });
          }
        }
      } catch {
        continue;
      }
      for (const id of idsInRoot) {
        earlierIds.add(id);
        rootCounts.set(id, (rootCounts.get(id) ?? 0) + 1);
      }
    }
    for (const [id, count] of rootCounts) {
      const key = `${id.slice(0, 8)}:${count}`;
      if (count > 1 && !loggedDuplicates.has(key)) {
        loggedDuplicates.add(key);
        // Avoid retaining an unbounded history of duplicate IDs in a long-lived hub.
        if (loggedDuplicates.size > 1000) loggedDuplicates.clear();
        log(`[TranscriptDiscovery] Duplicate ${id.slice(0, 8)} in ${count} roots`);
      }
    }
    return winners.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
  }

  /**
   * List all .jsonl files in a directory with metadata.
   */
  private listJsonlFiles(dirPath: string): TranscriptFileInfo[] {
    const files: TranscriptFileInfo[] = [];

    try {
      const entries = fs.readdirSync(dirPath);

      for (const entry of entries) {
        if (!entry.endsWith('.jsonl')) continue;

        const filePath = path.join(dirPath, entry);
        try {
          const stat = fs.statSync(filePath);

          // Extract session ID from filename (UUID.jsonl)
          const sessionId = entry.replace('.jsonl', '');

          // Decode project path from directory name
          const dirName = path.basename(dirPath);
          const projectPath = dirName.replace(/-/g, '/');

          files.push({
            filePath,
            sessionId,
            projectPath,
            lastModified: stat.mtime,
            fileSize: stat.size,
          });
        } catch {
          // Skip files that can't be stat'd
        }
      }
    } catch {
      // Can't read directory
    }

    return files;
  }

  /**
   * Convert a transcript file info to a DiscoverableSession.
   * Reads the tail of the file (last 8KB) to extract metadata.
   */
  private fileToDiscoverableSession(file: TranscriptFileInfo): DiscoverableSession | null {
    const now = Date.now();
    const age = now - file.lastModified.getTime();

    // Determine status based on last modification time
    let status: 'active' | 'idle' | 'completed';
    if (age < 5 * 60 * 1000) {
      // Modified in last 5 minutes
      status = 'active';
    } else if (age < this.config.activeThresholdMs) {
      status = 'idle';
    } else {
      status = 'completed';
    }

    // Try to get the last message and message count from the file tail
    const tailInfo = this.readFileTail(file.filePath);
    if (!tailInfo) {
      return null; // Could not read file
    }

    return {
      sessionId: file.sessionId,
      projectPath: file.projectPath,
      status,
      lastActivity: file.lastModified.toISOString(),
      messageCount: tailInfo.messageCount,
      model: tailInfo.model,
      lastMessage: tailInfo.lastMessage,
      source: 'transcript',
      canAttach: false, // External sessions can't be attached to via daemon
      canResume: status !== 'active', // Only offer resume for idle/completed sessions, not actively running ones
      // For external entries the filename UUID IS the Claude session id;
      // path comes from the same disk scan.
      // No `harness` here, on purpose (#1179): absence means Claude by construction, because the only
      // discovery is of Claude's transcript files under ~/.claude/projects, and a #1162 test pins
      // that these entries name none. This rule must flip, so that a discovered entry names its
      // harness, the day a non-Claude discovery exists.
      claudeSessionId: file.sessionId,
      ...(file.profile === undefined && { transcriptPath: file.filePath }),
    };
  }

  /**
   * Read the tail of a transcript file to extract metadata.
   * Only reads the last 8KB to avoid loading large files.
   * Returns null if the file cannot be read.
   */
  private readFileTail(filePath: string): {
    messageCount: number;
    model?: string;
    lastMessage?: string;
  } | null {
    const MAX_TAIL_BYTES = 8192;
    let fd: number | null = null;

    try {
      const stat = fs.statSync(filePath);
      const readOffset = Math.max(0, stat.size - MAX_TAIL_BYTES);
      const readSize = Math.min(stat.size, MAX_TAIL_BYTES);

      const buffer = Buffer.alloc(readSize);
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buffer, 0, readSize, readOffset);
      fs.closeSync(fd);
      fd = null;

      const content = buffer.toString('utf-8');
      const lines = content.split('\n').filter((l) => l.trim());

      // If we started mid-line (offset > 0), skip the first partial line
      const startIdx = readOffset > 0 ? 1 : 0;

      let messageCount = 0;
      let model: string | undefined;
      let lastMessage: string | undefined;

      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          const entry = queuedCommandEntry(parsed) ?? (parsed as TranscriptEntry);

          if (entry.type === 'user' || entry.type === 'assistant') {
            messageCount++;
          }

          if (entry.type === 'assistant') {
            const assistantEntry = entry as AssistantEntry;
            model = assistantEntry.message.model ?? model;

            const textBlocks = assistantEntry.message.content.filter(isTextBlock);
            const firstText = textBlocks[0]?.text;
            if (firstText) {
              lastMessage = firstText.length > 100 ? `${firstText.slice(0, 97)}...` : firstText;
            }
          }

          if (entry.type === 'user') {
            const userEntry = entry as UserEntry;
            // #936: never surface a Claude Code-injected entry (isMeta:
            // true — e.g. a subagent's `<agent-message from="...">` report)
            // or the residual non-isMeta wrapper cohort (`<command-name>`,
            // `<local-command-stdout>`) as the session-list preview. Same
            // filter as `TranscriptMessageBridge.handleUserEntry`, imported
            // from `./user-entry-provenance.ts` so both stay in lockstep.
            if (userEntry.isMeta !== true) {
              let msgContent: string;
              if (typeof userEntry.message.content === 'string') {
                msgContent = isWrappedNonHumanText(userEntry.message.content)
                  ? ''
                  : userEntry.message.content;
              } else if (Array.isArray(userEntry.message.content)) {
                const textBlocks = userEntry.message.content.filter(isTextBlock);
                msgContent = textBlocks[0]?.text || '';
              } else {
                msgContent = '';
              }
              if (msgContent) {
                lastMessage =
                  msgContent.length > 100 ? `${msgContent.slice(0, 97)}...` : msgContent;
              }
            }
          }
        } catch {
          // Skip unparsable lines in tail
        }
      }

      // If we only read the tail, the message count is approximate
      if (readOffset > 0) {
        const ratio = stat.size / readSize;
        messageCount = Math.round(messageCount * ratio);
      }

      const result: { messageCount: number; model?: string; lastMessage?: string } = {
        messageCount,
      };
      if (model) result.model = model;
      if (lastMessage) result.lastMessage = lastMessage;
      return result;
    } catch {
      return null;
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
}
