/**
 * Transcript-watcher helper used during session creation.
 *
 * `startTranscriptWatcher` wires a `TranscriptMessageBridge` +
 * `TranscriptWatcher` for the given file and registers the watcher in the
 * shared `transcriptWatchers` map so other code (status refresh, cleanup,
 * fallback teardown) can find it by session id.
 *
 * Pure over its inputs — no module-level singletons — so tests can supply
 * tmpdir-backed stores and an in-memory Map. (The deprecated
 * `extractClaudeSessionId` filename-inference helper was removed in #469;
 * the daemon pre-assigns the Claude session id via `resolveClaudeBinding`
 * before spawn, so no runtime inference is needed.)
 */

import * as fs from 'node:fs';
import type { ProtocolMessage, UUID } from '@remi/shared';

import type { MessageAPI } from '../api/message-api.ts';
import { TranscriptMessageBridge, TranscriptWatcher } from '../transcript/index.ts';
import type { AssistantEntry } from '../transcript/index.ts';
import { log, logError } from './logger.ts';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The start of an entry's id for a log line; a corrupt record can hold any text in that field. */
function entryLabel(uuid: unknown): string {
  return typeof uuid === 'string' && UUID_SHAPE.test(uuid) ? uuid.slice(0, 8) : 'malformed-id';
}

export interface StartTranscriptWatcherDeps {
  transcriptWatchers: Map<UUID, TranscriptWatcher>;
  onQueuedCommand?: (sessionId: UUID, prompt: string, timestamp: unknown, uuid: string) => void;
}

/**
 * Start watching a transcript file for a session. Registers the watcher in
 * the shared map so other callers can look it up, stop it, or force a reread.
 */
export function startTranscriptWatcher(
  deps: StartTranscriptWatcherDeps,
  sessionId: UUID,
  transcriptPath: string,
  messageApi: MessageAPI,
  sendAndRecord: (message: ProtocolMessage) => void,
): void {
  log(`[Transcript] Watching: ${transcriptPath}`);
  log(`[Transcript] File exists: ${fs.existsSync(transcriptPath)}`);

  const bridge = new TranscriptMessageBridge({ sessionId }, messageApi, {
    onTranscriptContent: (message) => {
      log(`[Transcript] Delivering content (${message.type}) to clients`);
      sendAndRecord(message);
    },
  });

  const watcher = new TranscriptWatcher(
    {
      filePath: transcriptPath,
      readExisting: true,
      pollIntervalMs: 1000,
    },
    {
      onAssistantMessage: (entry: AssistantEntry) => {
        const content: unknown = entry.message?.content;
        const blocks = Array.isArray(content) ? content.length : 0;
        log(`[Transcript] Assistant entry: ${entryLabel(entry.uuid)} (${blocks} blocks)`);
        bridge.handleAssistantEntry(entry);
      },
      onUserMessage: (entry, liveAppend) => {
        log(`[Transcript] User entry: ${entryLabel(entry.uuid)}`);
        if (
          liveAppend &&
          entry.queuedCommandTimestamp !== undefined &&
          typeof entry.message.content === 'string'
        ) {
          deps.onQueuedCommand?.(
            sessionId,
            entry.message.content,
            entry.queuedCommandTimestamp,
            entry.uuid,
          );
        }
        bridge.handleUserEntry(entry);
      },
      onError: (error) => {
        logError(`[Transcript] Error for session ${sessionId}:`, error.message);
      },
    },
  );

  deps.transcriptWatchers.set(sessionId, watcher);
  watcher.start().catch((error) => {
    logError(`[Transcript] Failed to start watcher for session ${sessionId}:`, error);
  });
  log(`[Transcript] Watcher started for session ${sessionId}`);
}
