import type { UUID } from '@remi/shared';
import { MessageAPI } from '../api/message-api.ts';
import { logError } from '../cli/logger.ts';
import {
  TranscriptMedia,
  TranscriptMessageBridge,
  TranscriptWatcher,
} from '../transcript/index.ts';
import type { HarnessChat } from './types.ts';

export function createClaudeTranscriptChat(sessionId: UUID, filePath: string): HarnessChat {
  const media = new TranscriptMedia(filePath);
  return {
    media,
    async readHistory(emit) {
      const messageApi = new MessageAPI({ sessionId });
      let count = 0;
      let aborted: { error: unknown } | undefined;
      const bridge = new TranscriptMessageBridge({ sessionId }, messageApi, {
        onTranscriptContent(message) {
          try {
            emit(message);
            media.shown(message.entryUuid);
            count++;
          } catch (error) {
            aborted = { error };
            throw error;
          }
        },
      });
      const watcher = new TranscriptWatcher(
        { filePath, readExisting: true, pollIntervalMs: 0 },
        {
          onAssistantMessage: (entry, line) => {
            media.add(entry, line);
            bridge.handleAssistantEntry(entry);
          },
          onUserMessage: (entry, _live, line) => {
            media.add(entry, line);
            bridge.handleUserEntry(entry);
          },
          onError(error) {
            // The watcher reports a callback throw here without its details. Propagate the original
            // error through its error callback so replay stops before the next entry.
            if (aborted) throw aborted.error;
            logError(`[TranscriptLoad] Error reading ${sessionId}:`, error.message);
          },
        },
      );
      try {
        await watcher.start();
        return count;
      } finally {
        watcher.stop();
      }
    },
  };
}
