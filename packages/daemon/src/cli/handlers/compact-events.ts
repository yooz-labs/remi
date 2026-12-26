/**
 * Session compaction handler (`compact_request` -> `compact_result`, #1751).
 *
 * Harness-neutral: checks attachment, session liveness, concurrent compaction,
 * pending prompts/approvals, usage-limit waits, idle status, and binding
 * continuity before invoking `HarnessSession.compact`, and re-runs the same
 * synchronous guard inside the harness right before typing text and before
 * typing Enter (or sending the Codex RPC). Delivers `compact_result` ONLY to
 * the requesting connection and never broadcasts or records it in replay state.
 */

import {
  MAX_COMPACT_INSTRUCTIONS_LENGTH,
  type ProtocolMessage,
  type UUID,
  createCompactResult,
} from '@remi/shared';

import type { CompactionGuardResult, RegisteredHarnessSession } from '../../harness/types.ts';
import type { SessionBindingStore, SessionRegistry } from '../../session/index.ts';
import type { PromptUp } from './prompt-up.ts';

export interface CompactEventDeps {
  sessionRegistry: SessionRegistry;
  bindingStore: Pick<SessionBindingStore, 'get' | 'getIdentity'>;
  harnessSessionFor: (sessionId: UUID) => RegisteredHarnessSession | undefined;
  promptUp?: (sessionId: UUID) => PromptUp | null;
  isLimitWait?: (sessionId: UUID) => boolean;
  send: (connectionId: UUID, message: ProtocolMessage) => void;
  timeoutMs?: number;
  capture?: import('./composer-events.ts').SessionComposerService['captureSessionAction'];
}

export interface CompactEventHandlers {
  onCompactRequest: (
    connectionId: UUID,
    sessionId: UUID,
    requestId: UUID,
    instructions?: string,
  ) => Promise<void>;
}

function readBindingId(
  bindingStore: Pick<SessionBindingStore, 'get' | 'getIdentity'>,
  sessionId: UUID,
): { ok: true; value: string | undefined } | { ok: false } {
  try {
    const identity = bindingStore.getIdentity(sessionId)?.harnessSessionId;
    if (identity !== undefined && identity !== null) return { ok: true, value: identity };
    return { ok: true, value: bindingStore.get(sessionId)?.claudeSessionId ?? undefined };
  } catch {
    return { ok: false };
  }
}

export function createCompactEventHandlers(deps: CompactEventDeps): CompactEventHandlers {
  const inFlight = new Set<UUID>();

  return {
    onCompactRequest: async (
      connectionId: UUID,
      sessionId: UUID,
      requestId: UUID,
      instructions?: string,
    ): Promise<void> => {
      let authority: ReturnType<NonNullable<CompactEventDeps['capture']>>;
      const send = (message: ProtocolMessage): void => {
        if (authority) authority.commit(() => deps.send(connectionId, message));
        else deps.send(connectionId, message);
      };
      const replyRefused = (
        code: NonNullable<Parameters<typeof createCompactResult>[3]>['code'],
        reason: string,
      ): void => {
        send(createCompactResult(requestId, sessionId, 'refused', { code, reason }));
      };

      try {
        authority = deps.capture?.(connectionId, sessionId) ?? null;
        if (instructions !== undefined) {
          if (instructions.length > MAX_COMPACT_INSTRUCTIONS_LENGTH) {
            replyRefused('rejected', 'Compaction instructions exceed the 2000-character limit.');
            return;
          }
          if (/[\r\n]/.test(instructions)) {
            replyRefused('rejected', 'Compaction instructions must be a single line.');
            return;
          }
          if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(instructions)) {
            replyRefused(
              'rejected',
              'Compaction instructions contain unsupported control characters.',
            );
            return;
          }
        }

        const attached = deps.sessionRegistry.getSessionForConnection(connectionId);
        const session = deps.sessionRegistry.getSession(sessionId);
        if (!attached || !session || attached !== session || session.sessionId !== sessionId) {
          replyRefused('not_attached', 'This connection is not attached to the requested session.');
          return;
        }

        if (deps.capture && !authority) {
          replyRefused('not_attached', 'The current attachment is unavailable.');
          return;
        }
        const harnessSession = deps.harnessSessionFor(sessionId);
        // One launch with a live terminal (A3a): the registry's runtime and terminal are the
        // harness session's, compared by reference.
        if (
          !harnessSession ||
          harnessSession.terminal === undefined ||
          !harnessSession.runtime.isRunning ||
          session.runtime !== harnessSession.runtime ||
          session.terminal !== harnessSession.terminal ||
          harnessSession.compactAvailable?.() === false ||
          !harnessSession.compact
        ) {
          replyRefused('unavailable', 'Compaction is not available for this session.');
          return;
        }

        if (inFlight.has(sessionId)) {
          replyRefused('already_running', 'A compaction is already in progress for this session.');
          return;
        }

        const initialBinding = readBindingId(deps.bindingStore, sessionId);
        if (!initialBinding.ok) {
          replyRefused('stale_binding', 'The session binding could not be verified.');
          return;
        }
        const capturedBinding = initialBinding.value;

        const checkPreconditions = (): CompactionGuardResult => {
          if (authority && !authority.current())
            return { ok: false, code: 'not_attached', reason: 'Session authorization changed.' };
          if (
            session.sessionId !== sessionId ||
            deps.sessionRegistry.getSessionForConnection(connectionId) !== session ||
            deps.sessionRegistry.getSession(sessionId) !== session ||
            session.runtime !== harnessSession.runtime ||
            session.terminal !== harnessSession.terminal
          ) {
            return {
              ok: false,
              code: 'not_attached',
              reason: 'This connection is no longer attached to the session.',
            };
          }
          if (!harnessSession.runtime.isRunning || harnessSession.compactAvailable?.() === false) {
            return {
              ok: false,
              code: 'unavailable',
              reason: 'Session is no longer running.',
            };
          }
          const currentBinding = readBindingId(deps.bindingStore, sessionId);
          if (!currentBinding.ok || currentBinding.value !== capturedBinding) {
            return {
              ok: false,
              code: 'stale_binding',
              reason: 'The session changed; compaction was not started.',
            };
          }
          const prompt = deps.promptUp?.(sessionId) ?? null;
          if (
            prompt !== null ||
            harnessSession.decisions.hasMainHold() ||
            harnessSession.decisions.hasOpenHookPrompt() ||
            session.currentQuestions.size > 0
          ) {
            return {
              ok: false,
              code: 'prompt_up',
              reason:
                'A prompt or approval is waiting in this session; answer or dismiss it before compacting.',
            };
          }
          if (deps.isLimitWait?.(sessionId) === true) {
            return {
              ok: false,
              code: 'limit_wait',
              reason:
                'Session is waiting on a usage limit; compaction is not available until the limit clears.',
            };
          }
          if (session.currentStatus !== 'idle') {
            return {
              ok: false,
              code: 'turn_running',
              reason:
                'A turn is currently running; wait for the session to become idle before compacting.',
            };
          }
          return { ok: true };
        };

        const precheck = checkPreconditions();
        if (!precheck.ok) {
          replyRefused(precheck.code, precheck.reason);
          return;
        }

        inFlight.add(sessionId);
        try {
          const result = await harnessSession.compact(
            {
              ...(authority && { commit: authority.commit }),
              ...(instructions !== undefined && { instructions }),
              ...(deps.timeoutMs !== undefined && { timeoutMs: deps.timeoutMs }),
            },
            () => checkPreconditions(),
          );
          send(
            createCompactResult(requestId, sessionId, result.outcome, {
              code: result.code,
              reason: result.reason,
              summary: result.summary,
            }),
          );
        } finally {
          inFlight.delete(sessionId);
        }
      } catch {
        send(
          createCompactResult(requestId, sessionId, 'failed', {
            code: 'unavailable',
            reason: 'Compaction failed unexpectedly.',
          }),
        );
      }
    },
  };
}
