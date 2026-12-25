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
import type { ChatMediaItem, ProtocolMessage, SessionControls, UUID } from '@remi/shared';

import type { MessageAPI } from '../api/message-api.ts';
import { claudeAnswerControls } from '../transcript/claude-session-controls.ts';
import {
  TranscriptMedia,
  TranscriptMessageBridge,
  TranscriptWatcher,
} from '../transcript/index.ts';
import type { AssistantEntry } from '../transcript/index.ts';
import { log, logError } from './logger.ts';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The start of an entry's id for a log line; a corrupt record can hold any text in that field. */
function entryLabel(uuid: unknown): string {
  return typeof uuid === 'string' && UUID_SHAPE.test(uuid) ? uuid.slice(0, 8) : 'malformed-id';
}

/** Told of new images after the text of the entries that brought them went out (ADR 0054). */
export type TranscriptMediaSink = (
  sessionId: UUID,
  media: TranscriptMedia,
  items: readonly ChatMediaItem[],
) => void;

export type WatcherControls = {
  readonly binding: () => string | null;
  readonly publish: (id: UUID, controls: SessionControls) => void;
};

export interface StartTranscriptWatcherDeps {
  controls?: WatcherControls;
  transcriptWatchers: Map<UUID, TranscriptWatcher>;
  onMedia?: TranscriptMediaSink;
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

  const media = new TranscriptMedia(transcriptPath);
  let fresh: ChatMediaItem[] = [];
  const noteMedia = (items: readonly ChatMediaItem[]) => {
    if (items.length === 0 || !deps.onMedia) return;
    // One read hands over all its entries in one step. What they brought is announced together.
    if (fresh.length === 0)
      queueMicrotask(() => {
        const items = fresh;
        fresh = [];
        deps.onMedia?.(sessionId, media, items);
      });
    fresh.push(...items);
  };

  const bridge = new TranscriptMessageBridge({ sessionId }, messageApi, {
    onTranscriptContent: (message) => {
      media.shown(message.entryUuid);
      log(`[Transcript] Delivering content (${message.type}) to clients`);
      sendAndRecord(message);
    },
  });

  const controls = deps.controls;
  let pendingReport: SessionControls | undefined;
  let reportBinding: string | null = null;
  const watcher = new TranscriptWatcher(
    {
      filePath: transcriptPath,
      readExisting: true,
      pollIntervalMs: 1000,
    },
    {
      onAssistantMessage: (entry: AssistantEntry, line) => {
        const binding = controls?.binding();
        if (controls && binding) {
          const report = claudeAnswerControls(entry, binding);
          if (report) {
            // A replay can contain many answers. Publish the latest in this read.
            if (!pendingReport)
              queueMicrotask(() => {
                const latest = pendingReport;
                pendingReport = undefined;
                if (
                  latest &&
                  deps.transcriptWatchers.get(sessionId) === watcher &&
                  controls.binding() === reportBinding
                )
                  controls.publish(sessionId, latest);
              });
            pendingReport = report;
            reportBinding = binding;
          }
        }
        noteMedia(media.add(entry, line));
        const content: unknown = entry.message?.content;
        const blocks = Array.isArray(content) ? content.length : 0;
        log(`[Transcript] Assistant entry: ${entryLabel(entry.uuid)} (${blocks} blocks)`);
        bridge.handleAssistantEntry(entry);
      },
      onUserMessage: (entry, liveAppend, line) => {
        noteMedia(media.add(entry, line));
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
