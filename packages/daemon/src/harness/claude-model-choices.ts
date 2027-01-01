import type { SessionModelChoice } from '@remi/shared';
import type { ListSessionChoices } from './types.ts';

/**
 * Serves the Claude model catalog loaded from `config.toml` (or the built-in default alias
 * catalog when `[[claude.models]]` is absent). An invalid catalog (`null`) fails closed as
 * `unavailable`.
 */
export function claudeModelChoices(
  models: readonly SessionModelChoice[] | null,
  log: (message: string) => void,
): ListSessionChoices {
  if (models === null) log('[SessionChoices] Invalid [[claude.models]] catalog in config.toml');
  return async () =>
    models === null ? { status: 'unavailable', models: [] } : { status: 'listed', models };
}
