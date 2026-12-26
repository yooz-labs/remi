import {
  SESSION_CHOICE_MODELS_MAX,
  type SessionModelChoice,
  choiceRecord,
  isSessionModelChoice,
} from '@remi/shared';
import { isModelArg } from '../harness/model-args.ts';

const ROW_KEYS = new Set(['id', 'label', 'efforts', 'default_effort']);

/** Null marks an invalid catalog. Configuration outside this table can still load. */
export function parseClaudeModels(table: unknown): readonly SessionModelChoice[] | null {
  if (table === undefined) return [];
  const claude = choiceRecord(table);
  if (!claude) return null;
  const prototype = Object.getPrototypeOf(claude);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(claude).some((key) => key !== 'models')) return null;
  const rows = claude['models'];
  if (rows === undefined) return [];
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
