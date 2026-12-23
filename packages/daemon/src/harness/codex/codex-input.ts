/** Codex's message box: one request to its app-server per message, through `CodexTextWriter`. */

import type { HarnessInputDriver, InputOutcome } from '../types.ts';
import type {
  CodexImagesLost,
  CodexTextContext,
  CodexTextResult,
  CodexTextWriter,
} from './codex-text-writer.ts';

export interface CodexInputDeps {
  readonly writer: CodexTextWriter;
  readonly current: () => CodexTextContext | null;
  readonly blocked: () => boolean;
}

export function createCodexInput(deps: CodexInputDeps): HarnessInputDriver {
  return {
    tier: 'structured',
    steers: true,
    takesImages: true,
    context: () => deps.current()?.epoch ?? null,
    readiness: () => {
      if (deps.current() === null) return 'unavailable';
      return deps.blocked() ? 'prompt_up' : 'ready';
    },
    submit: async ({ id, text, conversationId, attachments }, admission) => {
      // The sender's own thread, so that the writer refuses it when it is not the live one. The live
      // one is never put in its place.
      if (conversationId === undefined) return { outcome: 'refused', code: 'unavailable' };
      return outcomeOf(
        await deps.writer.send(
          { id, threadId: conversationId, text, ...(attachments && { images: attachments }) },
          () => admission.current(),
          (send) => admission.commit(send),
        ),
      );
    },
  };
}

function outcomeOf(result: CodexTextResult | CodexImagesLost): InputOutcome {
  if (result.outcome !== 'accepted') return result;
  return {
    outcome: 'accepted',
    delivery: result.method === 'turn/start' ? 'started' : 'steered',
    turnId: result.turnId,
  };
}
