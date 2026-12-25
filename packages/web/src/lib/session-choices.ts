import {
  type HarnessId,
  SESSION_CONTROLS_CAPABILITY,
  type SessionChoiceSelection,
  type SessionControls,
  type SessionModelChoice,
  escapeUnsafeText,
  hubSupport,
} from '@remi/shared';
import type { HelloAckMessage, SessionChoicesResponseMessage } from '@remi/shared/protocol.ts';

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

/** Only the machine channel advertises this capability. Child acks carry the report. */
export function sessionControlsHubSupport(ack: HelloAckMessage): boolean | undefined {
  return ack.sessionId === null ? supportsSessionChoices(ack) : undefined;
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
  const limit = 128;
  const escaped: string[] = [];
  let length = 0;
  for (const character of text) {
    const piece = character === '\n' ? '\\u000A' : character === '\t' ? '\\u0009' :
      escapeUnsafeText(character);
    if (length + piece.length > limit) {
      if (length === limit) escaped.pop();
      return `${escaped.join('')}…`;
    }
    escaped.push(piece);
    length += piece.length;
  }
  return escaped.join('');
}

export function effortLabel(effort: string): string {
  const text = choiceText(effort);
  return text.replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

export function reportedControlsLabel(controls: SessionControls): string {
  const model = choiceText(controls.model.label || controls.model.id);
  return controls.effort ? `${model} · ${effortLabel(controls.effort)}` : model;
}
