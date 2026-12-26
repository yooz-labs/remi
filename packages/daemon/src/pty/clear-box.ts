import type { ComposerClearOutcome } from '@remi/shared';
import type { WrapperInputArbitrator } from './input-arbitrator.ts';

export const CLEAR_OBSERVATION_MS = 300;

export const CTRL_C_CLEAR = Object.freeze({
  clearBytes: '\x03',
  retireStaleEnters: false,
} as const);
// One write of three CSI-u Escapes, verified on agy 1.6.4 (composer characterization, E6).
export const AGY_ESCAPE_CLEAR = Object.freeze({
  clearBytes: '\x1b[27u\x1b[27u\x1b[27u',
  retireStaleEnters: true,
} as const);

/** Only these verified sequence and refusal-policy pairs may be used for a remote clear. */
export type BoxClearPolicy = typeof CTRL_C_CLEAR | typeof AGY_ESCAPE_CLEAR;

export interface ClearObservations {
  readonly observed: () => object;
  readonly available: () => boolean;
  readonly atRest: () => boolean;
  /** Includes terminal input, OSC reports and terminal mode changes other than cursor redraws. */
  readonly activity: () => number;
}

/**
 * Runs at the serialized write boundary. The caller holds that boundary until it calls the
 * returned completion. Human keystrokes bypass the boundary while the box is clearing.
 */
export function beginBoxClear(
  input: WrapperInputArbitrator,
  signals: ClearObservations,
  policy: BoxClearPolicy,
  commit: (effect: () => void) => boolean,
  /** Throws unless the whole clear sequence was written. */
  write: (bytes: BoxClearPolicy['clearBytes']) => void,
): ComposerClearOutcome | ((observedThroughEnd?: boolean) => ComposerClearOutcome) {
  const uncertain = { outcome: 'uncertain' } as const;
  let outcome: ComposerClearOutcome = { outcome: 'refused', code: 'unavailable' };
  let witnessed: (() => boolean) | undefined;
  let attempted = false;
  try {
    const committed = commit(() => {
      if (attempted || !signals.available()) return;
      const code = input.clearRefusal(signals.atRest(), policy.retireStaleEnters);
      if (code !== null) {
        outcome = { outcome: 'refused', code };
        return;
      }
      const prompt = signals.observed();
      input.markDraft(false);
      input.clearing = true;
      attempted = true;
      outcome = uncertain;
      const before = signals.activity();
      write(policy.clearBytes);
      witnessed = () =>
        signals.activity() === before + 1 &&
        signals.observed() === prompt &&
        signals.available() &&
        signals.atRest() &&
        !input.isPromptUp();
    });
    if (!committed) witnessed = undefined;
  } catch {
    witnessed = undefined;
  }
  if (!attempted) return outcome;
  // Even an attempted write with an unknown result holds the boundary for the window.
  return (observedThroughEnd = true) => {
    try {
      return input.finishClear(
        observedThroughEnd && witnessed?.() === true,
        policy.retireStaleEnters,
      )
        ? { outcome: 'cleared' }
        : uncertain;
    } catch {
      input.finishClear(false);
      return uncertain;
    } finally {
      input.clearing = false;
    }
  };
}
