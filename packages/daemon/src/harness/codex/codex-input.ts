/** Codex's message box: one request to its app-server per message, through `CodexTextWriter`. */

import type { HarnessInputDriver, InputOutcome } from '../types.ts';
import type { CodexTextContext, CodexTextResult, CodexTextWriter } from './codex-text-writer.ts';

export interface CodexInputDeps {
  readonly writer: CodexTextWriter;
  readonly current: () => CodexTextContext | null;
  readonly blocked: () => boolean;
}

export function createCodexInput(deps: CodexInputDeps): HarnessInputDriver {
  return {
    tier: 'structured',
    steers: true,
    context: () => deps.current()?.epoch ?? null,
    readiness: () => {
      if (deps.current() === null) return 'unavailable';
      return deps.blocked() ? 'prompt_up' : 'ready';
    },
    submit: async ({ id, text }, admission) => {
      const context = deps.current();
      if (context === null) return { outcome: 'refused', code: 'unavailable' };
      return outcomeOf(
        await deps.writer.send(
          { id, threadId: context.threadId, text },
          () => admission.current(),
          (send) => admission.commit(send),
        ),
      );
    },
  };
}

function outcomeOf(result: CodexTextResult): InputOutcome {
  if (result.outcome !== 'accepted') return result;
  return {
    outcome: 'accepted',
    delivery: result.method === 'turn/start' ? 'started' : 'steered',
    turnId: result.turnId,
  };
}
