import type { ComposerClearOutcome } from '@remi/shared';
import type { WrapperInputArbitrator } from './input-arbitrator.ts';

export const CLEAR_OBSERVATION_MS = 300;

export const CTRL_C_CLEAR = Object.freeze({
  clearBytes: '\x03',
  retireStaleEnters: false,
  clearAfterOverlay: false,
} as const);
// One write of three CSI-u Escapes, verified on agy 1.6.4 (composer characterization, E6).
export const AGY_ESCAPE_CLEAR = Object.freeze({
  clearBytes: '\x1b[27u\x1b[27u\x1b[27u',
  retireStaleEnters: true,
  // Only context-change keys covered by the agy 1.6.4 overlay probe.
  clearAfterOverlay: true,
} as const);

/** Only these verified sequence and refusal-policy pairs may be used for a remote clear. */
export type BoxClearPolicy = typeof CTRL_C_CLEAR | typeof AGY_ESCAPE_CLEAR;

export type ClearRestBlocker = 'turnActive' | 'unreportedEnters' | '!atRest' | '!cursorVisible';
export type ClearUnavailableReason =
  | 'ptyClosed'
  | 'contextChanged'
  | 'altScreen'
  | 'notStarted'
  | '!bracketedPaste';
type Refused = Extract<ComposerClearOutcome, { outcome: 'refused' }>;
export type BoxClearRefusal = Refused & {
  /** The cursor state when a prompt refusal was decided inside commit. */
  readonly cursorVisible?: boolean;
  readonly reason:
    | ClearRestBlocker
    | ClearUnavailableReason
    | 'admission'
    | 'writesPending'
    | 'clearPending'
    | 'promptUp'
    | 'clearCooldown'
    | 'elsewhere'
    | 'uncounted'
    | 'pendingEnters'
    | 'boxClean'
    | '!boxLive'
    | 'mayComeBack'
    | 'keyPending';
};
export type BoxClearOutcome = Exclude<ComposerClearOutcome, Refused> | BoxClearRefusal;

export interface ClearObservations {
  readonly observed: () => object;
  readonly unavailable: () => ClearUnavailableReason | null;
  readonly restBlocker: () => ClearRestBlocker | null;
  readonly cursorVisible: () => boolean;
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
): BoxClearOutcome | ((observedThroughEnd?: boolean) => BoxClearOutcome) {
  const uncertain = { outcome: 'uncertain' } as const;
  let outcome: BoxClearOutcome = { outcome: 'refused', code: 'unavailable', reason: 'admission' };
  let witnessed: (() => boolean) | undefined;
  let attempted = false;
  try {
    const committed = commit(() => {
      if (attempted) return;
      const unavailable = signals.unavailable();
      if (unavailable !== null) {
        outcome = { outcome: 'refused', code: 'unavailable', reason: unavailable };
        return;
      }
      const refusal = input.clearRefusal(signals.restBlocker(), policy);
      if (refusal !== null) {
        outcome =
          refusal.reason === 'promptUp'
            ? { ...refusal, cursorVisible: signals.cursorVisible() }
            : refusal;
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
        signals.unavailable() === null &&
        signals.restBlocker() === null &&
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
      return input.finishClear(observedThroughEnd && witnessed?.() === true, policy)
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
