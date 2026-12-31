import {
  SESSION_CHOICE_MODELS_MAX,
  type SessionModelChoice,
  choiceRecord,
  isSessionModelChoice,
} from '@remi/shared';
import { isModelArg } from '../harness/model-args.ts';

const ROW_KEYS = new Set(['id', 'label', 'efforts', 'default_effort']);

/** Effort levels verified on installed Claude Code 2.1.358 for built-in aliases. */
export const DEFAULT_CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Built-in, config-overridable Claude Code fallback catalog used when `[[claude.models]]` is not
 * configured in `config.toml` (Q3 Option A). An explicit `[claude] models = []` overrides this
 * with an empty list; explicit `[[claude.models]]` rows replace it completely.
 */
export const DEFAULT_CLAUDE_MODELS: readonly SessionModelChoice[] = [
  {
    id: 'sonnet',
    label: 'Claude Sonnet',
    efforts: DEFAULT_CLAUDE_EFFORTS,
    defaultEffort: 'medium',
    isDefault: false,
  },
  {
    id: 'opus',
    label: 'Claude Opus',
    efforts: DEFAULT_CLAUDE_EFFORTS,
    defaultEffort: 'medium',
    isDefault: false,
  },
  {
    id: 'haiku',
    label: 'Claude Haiku',
    efforts: DEFAULT_CLAUDE_EFFORTS,
    defaultEffort: 'medium',
    isDefault: false,
  },
];

/** Whether `models` is the built-in alias fallback rather than an explicit config catalog. */
export function isDefaultClaudeCatalog(models: readonly SessionModelChoice[] | null): boolean {
  return models === DEFAULT_CLAUDE_MODELS;
}

/** Null marks an invalid catalog. Configuration outside this table can still load. */
export function parseClaudeModels(table: unknown): readonly SessionModelChoice[] | null {
  if (table === undefined) return DEFAULT_CLAUDE_MODELS;
  const claude = choiceRecord(table);
  if (!claude) return null;
  const prototype = Object.getPrototypeOf(claude);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(claude).some((key) => key !== 'models')) return null;
  const rows = claude['models'];
  if (rows === undefined) return DEFAULT_CLAUDE_MODELS;
  if (!Array.isArray(rows) || rows.length > SESSION_CHOICE_MODELS_MAX) return null;

  const models: SessionModelChoice[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const model = choiceRecord(row);
    if (!model || Object.keys(model).some((key) => !ROW_KEYS.has(key))) return null;
    const choice = {
      id: model['id'],
      label: model['label'],
      efforts: Object.hasOwn(model, 'efforts') ? model['efforts'] : [],
      defaultEffort: Object.hasOwn(model, 'default_effort') ? model['default_effort'] : null,
      isDefault: false,
    };
    if (
      !isSessionModelChoice(choice) ||
      !isModelArg(choice.id) ||
      !choice.efforts.every(isModelArg) ||
      ids.has(choice.id)
    )
      return null;
    ids.add(choice.id);
    models.push(choice);
  }
  return models;
}
