/**
 * sharedEvents handler for one-shot transcript reads:
 *   onTranscriptLoadRequest, stream history through a harness chat to the caller,
 *     then send a transcript_load_complete envelope.
 *
 * Separate from the live streaming watchers that createNewSession sets up:
 * this handler serves clients asking for the *history* of an arbitrary
 * session (daemon-owned or external) by its UUID. If the UUID is a Remi
 * session ID, the handler falls back to the live watcher's file path so
 * callers don't need to know which naming scheme the session uses.
 *
 * A session whose harness reads its own history (`HarnessSession.chat`)
 * is answered from that chat by Remi session ID before any
 * file is looked up.
 */

import * as fs from 'node:fs';
import { createError, createTranscriptLoadComplete, errorToString } from '@remi/shared';
import type { StaleSessionErrorDetails, TranscriptContentMessage, UUID } from '@remi/shared';

import type { SubagentViewRegistry } from '../../api/subagent-view-registry.ts';
import type {
  Harness,
  HarnessChat,
  HarnessMedia,
  HistoryEntryOrigin,
  TranscriptFileReader,
} from '../../harness/types.ts';
import type { SessionBindingStore, TranscriptIndex } from '../../session/index.ts';
import type { CurrentOwnedSession } from '../current-session.ts';
import { log, logError } from '../logger.ts';
import type { SendToConnection } from './trivial-events.ts';

export interface TranscriptHandlerDeps {
  /**
   * Whether a session's owner is hidden from devices (#1749 design item 8); a hidden one takes
   * the not-found path. Required with no default, so a caller that forgets it fails to compile.
   */
  isHiddenOwner: (sessionId: string) => boolean;
  transcriptDiscovery: { findTranscriptBySessionId(sessionId: string): string | null };
  /** Rebuilds a transcript path from the durable index's project path and id. */
  harness: Pick<Harness, 'transcriptPath' | 'openTranscriptChat'>;
  /** File reader used when the active harness does not own the transcript format. */
  openTranscriptFile?: TranscriptFileReader;
  /** Live watchers keyed by Remi session ID (for Remi-UUID fallback resolution). */
  transcriptWatchers: Map<UUID, { readonly filePath: string }>;
  /** Authoritative Remi-UUID -> claudeSessionId binding, used as a last-resort
   *  resolver when no live watcher exists (e.g. a wedged/rotated session). */
  bindingStore: SessionBindingStore;
  /** Durable, long-TTL remiUUID -> {claudeSessionId, projectPath} index that
   *  outlives sessions.json's 100-entry cap / 7-day purge, so an old session's
   *  transcript still resolves after the liveness store has dropped it (#577). */
  transcriptIndex: TranscriptIndex;
  /** Resolves the daemon's current owned session, so a stale/unknown request is
   *  redirected to the current session instead of dead-ending on NOT_FOUND (#499). */
  currentOwnedSession: () => CurrentOwnedSession | null;
  /** Resolves a subagent agentId -> its transcript file so the client can load a
   *  subagent view by the agentId it got in `session_views` (#499 phase 3). */
  subagentViews: Pick<SubagentViewRegistry, 'resolvePath'>;
  /**
   * The chat of a session whose harness reads its own history (Codex, #1180), by remi session
   * id; undefined for every other id, which takes the transcript-file path below. Optional so a
   * handler built without it behaves as it always did.
   */
  chatFor?: (remiSessionId: UUID) => HarnessChat | undefined;
  /**
   * M2: rows remi itself keeps for a session (a delegated worker's agent submission rows), merged
   * into the history by creation time and counted with it, for a requester that asked for them.
   * Same entry ids as when they were first sent, so a client shows each once.
   */
  extraRows?: (connectionId: UUID, sessionId: string) => readonly TranscriptContentMessage[];
  /** The whole text of a history went out, so its images may be announced (ADR 0054). */
  onHistoryLoaded?: (
    connectionId: UUID,
    sessionId: UUID,
    requestId: UUID,
    media: HarnessMedia,
  ) => void;
  send: SendToConnection;
}

/** A send to the requester of a history load was refused: its connection is gone. */
class RequesterGone extends Error {
  constructor() {
    super('the requester of the history load went away');
    this.name = 'RequesterGone';
  }
}

export type TranscriptHandlers = ReturnType<typeof createTranscriptHandlers>;

const TRANSCRIPT_NOT_FOUND_MESSAGE = "This session's history is not available yet.";

/** Where {@link createHistoryLocator} looks. */
export type HistoryLocatorDeps = Pick<
  TranscriptHandlerDeps,
  | 'isHiddenOwner'
  | 'transcriptDiscovery'
  | 'harness'
  | 'transcriptWatchers'
  | 'bindingStore'
  | 'transcriptIndex'
  | 'subagentViews'
>;

/**
 * Which transcript file a history load of a session reads now. `hidden`: a client may not know of
 * it. `unwritten`: a subagent's file that does not exist yet. The images of a history are served
 * only from this same file (ADR 0054).
 */
export function createHistoryLocator(
  deps: HistoryLocatorDeps,
  note: (line: string) => void = log,
  noteError: (line: string) => void = logError,
): (sessionId: string) => { readonly filePath: string } | 'hidden' | 'unwritten' | null {
  const { transcriptDiscovery, harness, transcriptWatchers, bindingStore, transcriptIndex } = deps;
  const { subagentViews } = deps;
  return (sessionId) => {
    if (deps.isHiddenOwner(sessionId)) return 'hidden';

    // First try finding by Claude session ID embedded in the filename.
    let filePath = transcriptDiscovery.findTranscriptBySessionId(sessionId);

    // If not found by Claude session ID, the request may be using a Remi UUID.
    // Daemon sessions are identified by Remi UUID, not Claude session ID.
    // Check if an active watcher exists for this session ID and use its path.
    if (!filePath) {
      const activeWatcher = transcriptWatchers.get(sessionId as UUID);
      if (activeWatcher) {
        filePath = activeWatcher.filePath;
        note(`[TranscriptLoad] Resolved Remi UUID ${sessionId} to path via active watcher`);
      }
    }

    // Last resort: no live watcher (e.g. a session wedged or torn down mid
    // rotation). Resolve through the authoritative store binding, which the
    // rotation handler keeps current (#451), so history loads even when the
    // streaming watcher is absent rather than failing with NOT_FOUND.
    if (!filePath) {
      // A disk hiccup on the binding lookup must not throw out of this void
      // handler (the client would hang with no response). Fail soft: log and
      // fall through to the NOT_FOUND path below.
      try {
        const boundClaudeId = bindingStore.get(sessionId as UUID)?.claudeSessionId;
        if (boundClaudeId) {
          filePath = transcriptDiscovery.findTranscriptBySessionId(boundClaudeId);
          if (filePath) {
            note(
              `[TranscriptLoad] Resolved Remi UUID ${sessionId} to path via store binding ${boundClaudeId.slice(0, 8)}`,
            );
          }
        }
      } catch (err) {
        noteError(
          `[TranscriptLoad] binding lookup failed for ${sessionId}; proceeding without store resolution: ${errorToString(err)}`,
        );
      }
    }

    // Durable index fallback (#577): the session was purged from sessions.json
    // (100-entry cap or 7-day TTL), so bindingStore.get returned null, but the
    // long-TTL transcript-index still holds its claude id + project path. Search
    // every discovery root first, then fall back to the primary-root path. This
    // is what stops the recurring "Transcript for session <id> not found" for an
    // old-but-still-on-disk session.
    if (!filePath) {
      try {
        const indexed = transcriptIndex.get(sessionId as UUID);
        if (indexed) {
          if (deps.isHiddenOwner(indexed.claudeSessionId)) return 'hidden';
          const candidate =
            transcriptDiscovery.findTranscriptBySessionId(indexed.claudeSessionId) ??
            harness.transcriptPath(indexed.projectPath, indexed.claudeSessionId);
          if (candidate === null) {
            // The harness names no file for this binding, so there is nothing to load.
            note(
              `[TranscriptLoad] Durable index hit for ${sessionId} (claude=${indexed.claudeSessionId.slice(0, 8)}) but the harness has no transcript file`,
            );
          } else if (fs.existsSync(candidate)) {
            filePath = candidate;
            note(
              `[TranscriptLoad] Resolved Remi UUID ${sessionId} to path via durable index ${indexed.claudeSessionId.slice(0, 8)}`,
            );
          } else {
            // Indexed but the .jsonl is gone (Claude transcript deleted/moved).
            // Distinct from "never indexed" so the failure is diagnosable: the
            // binding survived but the content did not.
            note(
              `[TranscriptLoad] Durable index hit for ${sessionId} (claude=${indexed.claudeSessionId.slice(0, 8)}) but transcript is absent on disk: ${candidate}`,
            );
          }
        } else {
          note(`[TranscriptLoad] No durable index entry for ${sessionId}`);
        }
      } catch (err) {
        noteError(
          `[TranscriptLoad] transcript-index lookup failed for ${sessionId}; proceeding: ${errorToString(err)}`,
        );
      }
    }

    // A subagent view: the client echoes the agent_id back from session_views;
    // resolve its deterministic <main>/subagents/agent-<id>.jsonl (#499 phase 3).
    if (!filePath) {
      const subPath = subagentViews.resolvePath(sessionId);
      if (subPath) {
        // The path is derived from the hook, not verified: the subagent may not have written its
        // first line yet (tapped right after start).
        if (!fs.existsSync(subPath)) {
          note(`[TranscriptLoad] Subagent ${sessionId} transcript not written yet: ${subPath}`);
          return 'unwritten';
        }
        filePath = subPath;
        note(`[TranscriptLoad] Resolved subagent ${sessionId} to ${subPath}`);
      }
    }

    return filePath ? { filePath } : null;
  };
}

/**
 * Whether a history load of a session reads `filePath` now. It throws when a store could not be
 * read and no file was found without it: that says nothing about the history.
 */
export function createHistoryReader(
  deps: HistoryLocatorDeps,
): (sessionId: string, filePath: string | undefined) => boolean {
  let isUnread = false;
  // Its lines name sessions and files, and this one is asked for every chunk of an image.
  const locate = createHistoryLocator(
    deps,
    () => {},
    () => {
      isUnread = true;
    },
  );
  return (sessionId, filePath) => {
    isUnread = false;
    const located = locate(sessionId);
    if (located === null && isUnread) throw new Error('The history could not be located');
    return typeof located === 'object' && located !== null && located.filePath === filePath;
  };
}

export function createTranscriptHandlers(deps: TranscriptHandlerDeps) {
  const { harness, currentOwnedSession, chatFor, openTranscriptFile, send } = deps;
  const locate = createHistoryLocator(deps);

  /**
   * The kept extra rows of one load, merged into its history by creation time (M2): each row goes
   * out just before the first history entry created at or after it, the rest after the history.
   * A client keeps the replay's order, so appending them all would move an old parent instruction
   * after the reply it triggered. An entry whose time is not its own (unreadable, or a harness's
   * stand-in such as Codex's reload time for an untimed item, `timed: false`) releases nothing, and
   * a row without a time goes after the history. The history read is asynchronous, so the rows
   * captured at the request are asked for again at each release: a row goes out only while it is
   * still one the requester may receive (its grant, opt-in and the session's visibility still
   * hold, read as the provider returning rows at all), and the rest of a load whose requester lost
   * that are dropped unsent. Rows keep the entry ids they were first sent with, and `sent` counts
   * only the rows whose send went through.
   */
  function extraRowMerger(connectionId: UUID, sessionId: string) {
    const createdAt = (row: TranscriptContentMessage): number => Date.parse(row.message.createdAt);
    const order = (row: TranscriptContentMessage): number => {
      const at = createdAt(row);
      return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
    };
    const rows = [...(deps.extraRows?.(connectionId, sessionId) ?? [])].sort(
      (a, b) => order(a) - order(b),
    );
    let sent = 0;
    const release = (until: number): void => {
      if (rows.length === 0) return;
      const due: TranscriptContentMessage[] = [];
      while (rows.length > 0) {
        const at = createdAt(rows[0] as TranscriptContentMessage);
        if (until !== Number.POSITIVE_INFINITY && !(at <= until)) break;
        due.push(rows.shift() as TranscriptContentMessage);
      }
      if (due.length === 0) return;
      // Checked again at delivery, not only at the request (RV-M2-r2 #1): the provider gives a
      // requester that may no longer receive them no rows, and this load's rows then stay unsent.
      if ((deps.extraRows?.(connectionId, sessionId) ?? []).length === 0) {
        rows.length = 0;
        return;
      }
      for (const row of due) if (send(connectionId, row)) sent++;
    };
    return {
      /**
       * Release the rows created no later than `entry`, before it is sent. `timed: false` says the
       * entry's time is a stand-in, not its own, so it releases nothing.
       */
      before(entry: TranscriptContentMessage, origin?: HistoryEntryOrigin): void {
        if (origin?.timed === false) return;
        const at = createdAt(entry);
        if (Number.isFinite(at)) release(at);
      },
      /** Release the rest; returns how many rows went in all. */
      finish(): number {
        release(Number.POSITIVE_INFINITY);
        return sent;
      },
    };
  }

  function notFound(connectionId: UUID, sessionId: string): void {
    const current = currentOwnedSession();
    const details: Record<string, unknown> = current
      ? {
          sessionId,
          ...({
            currentSessionId: current.sessionId,
            currentClaudeSessionId: current.claudeSessionId,
            currentTranscriptPath: current.transcriptPath,
          } satisfies StaleSessionErrorDetails),
        }
      : { sessionId };
    send(connectionId, createError('NOT_FOUND', TRANSCRIPT_NOT_FOUND_MESSAGE, details));
  }

  /**
   * Stream a harness chat's history to the requester and complete the load, or tell it the read
   * failed. What was sent before a failure stays sent. A chat that throws before it returns a
   * promise is the same failure, not a throw out of this void handler.
   */
  function loadFromChat(
    chat: HarnessChat,
    connectionId: UUID,
    sessionId: string,
    requestId: UUID,
  ): void {
    const extras = extraRowMerger(connectionId, sessionId);
    void (async () => {
      const count = await chat.readHistory((message, origin) => {
        extras.before(message, origin);
        // A send that is refused means the requester's connection is gone: the read stops here,
        // so no page more is asked for on its behalf.
        if (!send(connectionId, message)) throw new RequesterGone();
      });
      const extra = extras.finish();
      log(`Chat history load complete for ${sessionId}: ${count} messages`);
      send(connectionId, createTranscriptLoadComplete(sessionId, count + extra, requestId));
      if (chat.media)
        deps.onHistoryLoaded?.(connectionId, sessionId as UUID, requestId, chat.media);
    })().catch((error: unknown) => {
      if (error instanceof RequesterGone) {
        log(`Chat history load for ${sessionId} stopped: the requester went away`);
        return;
      }
      logError(`[TranscriptLoad] Failed to read the chat of ${sessionId}:`, error);
      send(
        connectionId,
        createError('LOAD_FAILED', `Failed to load transcript: ${errorToString(error)}`),
      );
    });
  }

  return {
    onTranscriptLoadRequest: (connectionId: UUID, sessionId: string, requestId: UUID): void => {
      log(`Transcript load request from ${connectionId} for session ${sessionId}`);
      if (deps.isHiddenOwner(sessionId)) {
        notFound(connectionId, sessionId);
        return;
      }

      // A harness that reads its own history answers first: its session id is a remi id, which no
      // transcript file carries, and a file that happens to bear the same name is not its chat.
      const chat = chatFor?.(sessionId as UUID);
      if (chat !== undefined) {
        loadFromChat(chat, connectionId, sessionId, requestId);
        return;
      }

      const located = locate(sessionId);
      if (located === 'hidden') {
        notFound(connectionId, sessionId);
        return;
      }
      if (located === 'unwritten') {
        // Send a plain NOT_FOUND (no current-session redirect, which would wrongly bounce the user
        // to the main session); the client clears its loaded marker on the error so a re-tap
        // retries once it's written.
        send(connectionId, createError('NOT_FOUND', TRANSCRIPT_NOT_FOUND_MESSAGE, { sessionId }));
        return;
      }
      if (!located) {
        // Don't dead-end: tell the client the daemon's current authoritative
        // session so it can re-bind + re-fetch instead of getting stuck on a
        // stale id (the "Transcript for session X not found" screenshot) (#499).
        notFound(connectionId, sessionId);
        return;
      }

      try {
        const fileChat =
          openTranscriptFile?.(sessionId as UUID, located.filePath) ??
          harness.openTranscriptChat?.(sessionId as UUID, located.filePath);
        if (!fileChat) throw new Error('No transcript file reader is configured.');
        loadFromChat(fileChat, connectionId, sessionId, requestId);
      } catch (error) {
        logError(`[TranscriptLoad] Failed to open the chat of ${sessionId}:`, error);
        send(
          connectionId,
          createError('LOAD_FAILED', `Failed to load transcript: ${errorToString(error)}`),
        );
      }
    },
  };
}
