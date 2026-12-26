import { type SessionChoiceSelection, isSessionChoiceText } from '@remi/shared';

export function isModelArg(value: unknown): value is string {
  return isSessionChoiceText(value) && !value.startsWith('-') && !/\s/u.test(value);
}

/**
 * Replace launch-only model settings. A separated value cannot consume another flag.
 * Joined values are removed as options, and the separator and tail are copied verbatim.
 */
export function applyModelSelection(
  args: readonly string[],
  selection: SessionChoiceSelection | undefined,
  requiredValues?: ReadonlySet<string>,
): string[] {
  if (selection?.model === undefined && selection?.effort === undefined) return [...args];
  if (
    !isModelArg(selection.model) ||
    (selection.effort !== undefined && !isModelArg(selection.effort))
  ) {
    throw new Error('Invalid internal session model or effort');
  }
  const separator = args.indexOf('--');
  const end = separator === -1 ? args.length : separator;
  const options: string[] = [];
  for (let i = 0; i < end; i++) {
    const token = args[i] as string;
    const equals = token.indexOf('=');
    const flag = equals === -1 ? token : token.slice(0, equals);
    const replace = flag === '--model' || flag === '--effort';
    if (equals === -1 && (replace || requiredValues?.has(flag))) {
      const value = args[i + 1];
      // Removing a flag beside an ambiguous value could make a different
      // option active. Require a joined value for an option-looking word.
      if (value === undefined || i + 1 >= end || (value.length > 1 && value.startsWith('-'))) {
        throw new Error('A launch option is missing an argument before the model selection');
      }
      if (!replace) options.push(token, value);
      i++;
    } else if (!replace) {
      options.push(token);
    }
  }
  options.push('--model', selection.model);
  if (selection.effort !== undefined) options.push('--effort', selection.effort);
  return [...options, ...args.slice(end)];
}
