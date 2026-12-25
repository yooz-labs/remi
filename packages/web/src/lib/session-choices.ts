import {
  type HarnessId,
  SESSION_CONTROLS_CAPABILITY,
  type SessionChoiceSelection,
  type SessionControls,
  type SessionModelChoice,
  boundedEscape,
  hubSupport,
} from '@remi/shared';
import type { SessionChoicesResponseMessage } from '@remi/shared/protocol.ts';

export type SessionChoices =
  | { readonly status: 'loading'; readonly requestId: string; readonly deadline: number }
  | { readonly status: 'unavailable' }
  | Pick<SessionChoicesResponseMessage, 'status' | 'models'>;

export const CHOICE_REFUSAL = 'That model is no longer offered. Pick another one.';
export const CHOICE_TIMEOUT_MS = 15_000;

export function supportsSessionChoices(connection: {
  readonly protocolVersion?: unknown;
  readonly capabilities?: readonly string[];
}): boolean {
  return hubSupport(connection, [SESSION_CONTROLS_CAPABILITY]).supported;
}

export function sessionChoicesKey(connectionId: string, harness: HarnessId, profileId: string) {
  return JSON.stringify([connectionId, harness, profileId]);
}

export function selectedModel(
  choices: SessionChoices | undefined,
  selection: SessionChoiceSelection,
): SessionModelChoice | undefined {
  return choices?.status === 'listed'
    ? choices.models.find((model) => model.id === selection.model)
    : undefined;
}

export function launchChoice(
  choices: SessionChoices | undefined,
  selection: SessionChoiceSelection,
): SessionChoiceSelection {
  const model = selectedModel(choices, selection);
  if (model === undefined) return {};
  const effort = selection.effort;
  return {
    model: model.id,
    ...(effort !== undefined &&
      effort !== model.defaultEffort &&
      model.efforts.includes(effort) && { effort }),
  };
}

export function choiceText(text: string): string {
  return boundedEscape(text.replace(/\n/g, '\\u000A').replace(/\t/g, '\\u0009'), 128);
}

export function effortLabel(effort: string): string {
  const text = choiceText(effort);
  return text.replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

export function reportedControlsLabel(controls: SessionControls | undefined): string {
  if (!controls) return 'Model not reported';
  const model = choiceText(controls.model.label || controls.model.id);
  return controls.effort ? `${model} · ${effortLabel(controls.effort)}` : model;
}
