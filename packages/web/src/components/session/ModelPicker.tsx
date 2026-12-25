import { type SessionChoices, choiceText, effortLabel, selectedModel } from '@/lib/session-choices';
import type { SessionChoiceSelection } from '@remi/shared';
import { useId, useState } from 'react';

const LABEL = 'text-sm text-[var(--color-text-secondary)]';
const ROW = 'flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-sm [overflow-wrap:anywhere]';
const RADIO = 'shrink-0 accent-[var(--color-primary)]';
const PANEL = 'min-w-0 rounded-lg border border-[var(--color-border)]';

interface ModelPickerProps {
  readonly choices?: SessionChoices | undefined;
  readonly machineLabel: string;
  readonly selection: SessionChoiceSelection;
  readonly disabled: boolean;
  readonly onSelect: (selection: SessionChoiceSelection) => void;
}

export function ModelPicker({ choices, machineLabel, selection, disabled, onSelect }: ModelPickerProps) {
  const name = useId();
  const [search, setSearch] = useState('');
  if (choices?.status === 'not_offered') return null;
  const models = choices?.status === 'listed' ? choices.models : [];
  const model = selectedModel(choices, selection);
  const effort = selection.effort ?? model?.defaultEffort;
  const searchable = models.length > 8;
  const visibleModels = searchable
    ? models.filter(({ label }) => label.toLowerCase().includes(search.trim().toLowerCase()))
    : models;
  const status = choices?.status ?? 'loading';
  const message = {
    loading: 'Asking for the models...',
    signed_out: `This profile is signed out. Sign in on ${choiceText(machineLabel)}.`,
    unavailable: 'The models could not be read. You can start with the default.',
    listed: null,
  }[status];

  return (
    <div className="mt-3 space-y-2">
      <fieldset disabled={disabled} className="min-w-0">
        <legend className={LABEL}>Model</legend>
        {message && <p role="status" className="mt-1.5 text-sm [overflow-wrap:anywhere]">{message}</p>}
        {searchable && (
          <input
            type="search"
            aria-label="Search models"
            placeholder="Search models"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
            className={`${PANEL} mt-1.5 min-h-11 w-full bg-[var(--color-surface)] px-3 py-2 text-sm`}
          />
        )}
        <div className={`${PANEL} mt-1.5`}>
          <label className={ROW}>
            <input className={RADIO} type="radio" name={name} checked={!model} onChange={() => onSelect({})} />
            <span>
              Default
              <span className="block text-xs text-[var(--color-text-muted)]">
                The model this profile starts with
              </span>
            </span>
          </label>
          <div className={searchable ? 'max-h-44 overflow-y-auto' : undefined}>
            {visibleModels.map((item) => (
              <label key={item.id} className={`${ROW} border-t border-[var(--color-border)]`}>
                <input
                  className={RADIO}
                  type="radio"
                  name={name}
                  checked={model?.id === item.id}
                  onChange={() => onSelect({ model: item.id })}
                />
                <span className="min-w-0 flex-1">{choiceText(item.label)}</span>
                {item.isDefault && <span className="text-xs text-[var(--color-text-muted)]">Default model</span>}
              </label>
            ))}
            {searchable && visibleModels.length === 0 && <p className="px-3 py-2 text-sm">No matching models.</p>}
          </div>
        </div>
      </fieldset>
      {model && model.efforts.length > 0 && (
        <fieldset disabled={disabled} className="min-w-0">
          <legend className={LABEL}>Effort</legend>
          <div className={`${PANEL} mt-1.5 flex flex-wrap`}>
            {model.efforts.map((item) => (
              <label key={item} className={ROW}>
                <input
                  className={RADIO}
                  type="radio"
                  name={`${name}-effort`}
                  checked={effort === item}
                  onChange={() => onSelect({ model: model.id, effort: item })}
                />
                <span className="min-w-0">{effortLabel(item)}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  );
}
