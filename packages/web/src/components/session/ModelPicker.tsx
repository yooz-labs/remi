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
  readonly inSession?: boolean;
  readonly hideDefaultOption?: boolean | undefined;
  readonly onSelect: (selection: SessionChoiceSelection) => void;
}

export function ModelPicker({
  choices,
  machineLabel,
  selection,
  disabled,
  inSession = false,
  hideDefaultOption = false,
  onSelect,
}: ModelPickerProps) {
  const name = useId();
  const [search, setSearch] = useState('');
  if (!inSession && choices?.status === 'not_offered') return null;
  const models = choices?.status === 'listed' ? choices.models : [];
  const model = selectedModel(choices, selection);
  const effort = selection.effort ?? model?.defaultEffort;
  const searchable = models.length > 8;
  const query = search.trim().toLowerCase();
  const matches = searchable
    ? models.filter(({ label }) => label.toLowerCase().includes(query))
    : models;
  const visibleModels = searchable && model
    ? [model, ...matches.filter(({ id }) => id !== model.id)]
    : matches;
  const status = choices?.status ?? 'loading';
  const message = {
    loading: 'Asking for the models...',
    signed_out: `This profile is signed out. Sign in on ${choiceText(machineLabel)}.`,
    unavailable: inSession ? 'The models could not be read.' : 'The models could not be read. You can start with the default.',
    not_offered: 'No choices are offered for this profile.',
    listed: searchable && matches.length === 0 ? 'No matching models.' : null,
  }[status];

  return (
    <div className="session-model-picker mt-3 space-y-2">
      <fieldset disabled={disabled} className="min-w-0">
        <legend className={LABEL}>Model</legend>
        <p role="status" className="text-sm empty:sr-only [overflow-wrap:anywhere]">{message}</p>
        {searchable && (
          <input
            type="search"
            aria-label="Search models"
            placeholder="Search models"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
            className={`${PANEL} session-model-search mt-1.5 min-h-11 w-full bg-[var(--color-surface)] px-3 py-2 text-sm`}
          />
        )}
        <div className={`${PANEL} mt-1.5`}>
          {!hideDefaultOption && (
            <label className={ROW}>
              <input
                className={RADIO}
                type="radio"
                name={name}
                aria-label={inSession ? 'Use session model' : 'Default'}
                aria-describedby={`${name}-default`}
                checked={inSession ? !selection.model : !model}
                onChange={() => onSelect({})}
              />
              <span>
                {inSession ? 'Use session model' : 'Default'}
                <span id={`${name}-default`} className="block text-xs text-[var(--color-text-muted)]">
                  {inSession ? 'Send without a model choice' : 'The model this profile starts with'}
                </span>
              </span>
            </label>
          )}
          <div className={searchable ? 'max-h-44 overflow-y-auto' : undefined}>
            {visibleModels.map((item, index) => (
              <label
                key={item.id}
                className={`${ROW}${!hideDefaultOption || index > 0 ? ' border-t border-[var(--color-border)]' : ''}`}
              >
                <input
                  className={RADIO}
                  type="radio"
                  name={name}
                  aria-label={choiceText(item.label)}
                  aria-describedby={item.isDefault ? `${name}-default-model-${index}` : undefined}
                  checked={model?.id === item.id}
                  onChange={() => onSelect({ model: item.id })}
                />
                <span className="min-w-0 flex-1">
                  {choiceText(item.label)}
                  {item.isDefault && (
                    <span id={`${name}-default-model-${index}`} className="block text-xs text-[var(--color-text-muted)]">
                      Default model
                    </span>
                  )}
                </span>
              </label>
            ))}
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
