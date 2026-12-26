import type { SessionModelChoice } from '@remi/shared';
import type { ListSessionChoices } from './types.ts';

export function claudeModelChoices(
  models: readonly SessionModelChoice[] | null,
  log: (message: string) => void,
): ListSessionChoices {
  if (models === null) log('[SessionChoices] Invalid [[claude.models]] catalog in config.toml');
  return async () =>
    models === null ? { status: 'unavailable', models: [] } : { status: 'listed', models };
}
