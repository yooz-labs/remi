/**
 * What agy tells Remi about its message box, for `ManagedPtyWrapperDriver`.
 *
 * agy runs no hook before the first message, and its trust dialog came with no earlier signal, so a
 * message is sent only while agy waits for one (the owner's choice, Q5). The signals are its own
 * reports in the terminal stream (OSC 7501, forced on by `AGY_CLI_OSC7501`), and for the prompt
 * signal also the cursor, which it hides while it draws a dialog. The evidence is in `docs/unified-composer-characterization.md`.
 */

import { ManagedPtyWrapperDriver } from '../managed-pty-driver.ts';
import type { ManagedPtyOptions } from '../managed-pty-driver.ts';
import { isModelArg } from '../model-args.ts';

/** Makes agy report its state although no terminal answered its query. */
export const AGY_STATE_REPORTS_ENV = { AGY_CLI_OSC7501: 'on' } as const;

export function createAgyInput(
  options: Pick<ManagedPtyOptions, 'pty' | 'decisions' | 'conversation'>,
  slashCommands = true,
): ManagedPtyWrapperDriver {
  const { pty } = options;
  let idleReported = false;
  // Both are read at the report itself: leaving the alternate screen later proves nothing about it.
  pty.onAgentState((report) => {
    if (report.state === 'idle' && !pty.modes.alternateScreen) idleReported = true;
  });
  return new ManagedPtyWrapperDriver({
    ...options,
    ...(slashCommands && {
      modelPrompt: ({ model, effort }, text) =>
        effort === undefined &&
        isModelArg(model) &&
        !text.trimStart().startsWith('/') &&
        !/[\r\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
        text.split('\n', 1)[0]?.trim() !== ''
          ? `/model ${model} ${text}`
          : undefined,
      modelPromptIdle: () => pty.agentState.state === 'idle' || pty.agentState.state === 'done',
    }),
    // The trust dialog is drawn on the alternate screen (E2), where an `idle` does not count.
    started: () => idleReported && !pty.modes.alternateScreen,
    blocked: (phase) => {
      // After the paste, only a dialog holds the Enter back (`reportsBlocked` in the prompt signal).
      if (phase === 'enter') return null;
      const { state } = pty.agentState;
      if (state === 'idle' || state === 'done') return null;
      return state === 'working' ? 'busy' : 'unavailable';
    },
    // `sameText` stays exact: the first report of a turn can carry the message before it (E4).
  });
}
