/** Model choices and reported session settings (ADR 0056). */
export const SESSION_CONTROLS_CAPABILITY = 'session_controls';
export const SESSION_CHOICE_MODELS_MAX = 64;
export const SESSION_CHOICE_EFFORTS_MAX = 16;
const TEXT_MAX = 128;

export interface SessionModelChoice {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly string[];
  readonly defaultEffort: string | null;
  readonly isDefault: boolean;
}

export type SessionChoicesStatus = 'listed' | 'not_offered' | 'unavailable' | 'signed_out';

export interface SessionControls {
  readonly model: { readonly id: string; readonly label?: string };
  readonly effort?: string;
}

export interface SessionChoiceSelection {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function isSessionChoiceText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= TEXT_MAX &&
    value.trim() === value &&
    !unsafeText.test(value)
  );
}

export function sessionChoiceLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const bounded = clean.slice(0, TEXT_MAX).trimEnd();
  return isSessionChoiceText(bounded) ? bounded : undefined;
}

export function choiceRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isSessionControls(value: unknown): value is SessionControls {
  const controls = choiceRecord(value);
  const model = choiceRecord(controls?.['model']);
  return (
    controls !== undefined &&
    model !== undefined &&
    Object.keys(controls).every((key) => key === 'model' || key === 'effort') &&
    Object.keys(model).every((key) => key === 'id' || key === 'label') &&
    isSessionChoiceText(model['id']) &&
    (model['label'] === undefined || isSessionChoiceText(model['label'])) &&
    (controls['effort'] === undefined || isSessionChoiceText(controls['effort']))
  );
}

export function isSessionModelChoice(value: unknown): value is SessionModelChoice {
  const model = choiceRecord(value);
  if (model === undefined || Object.keys(model).length !== 5) return false;
  const efforts: unknown = model['efforts'];
  return (
    isSessionChoiceText(model['id']) &&
    isSessionChoiceText(model['label']) &&
    typeof model['isDefault'] === 'boolean' &&
    Array.isArray(efforts) &&
    efforts.length <= SESSION_CHOICE_EFFORTS_MAX &&
    efforts.every(isSessionChoiceText) &&
    new Set(efforts).size === efforts.length &&
    (model['defaultEffort'] === null ||
      (isSessionChoiceText(model['defaultEffort']) && efforts.includes(model['defaultEffort'])))
  );
}
