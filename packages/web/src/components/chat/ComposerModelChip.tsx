import { ModelPicker } from '@/components/session/ModelPicker';
import { choiceText, effortLabel, reportedControlsLabel, type SessionChoices } from '@/lib/session-choices';
import type { SessionChoiceSelection, SessionControls } from '@remi/shared';
import { ChevronDown, Clock, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

export interface ComposerModelPicker {
  readonly mode?: 'message' | 'thread' | undefined;
  readonly profile: string;
  readonly usage?: string | undefined;
  readonly choices: SessionChoices | undefined;
  readonly selection: SessionChoiceSelection;
  readonly label?: string | undefined;
  readonly state?: 'pending' | 'confirmed' | 'unconfirmed' | 'unavailable' | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly appliedNextTurn?: boolean | undefined;
  readonly isWorking?: boolean | undefined;
  readonly notice?: string | undefined;
  readonly load: () => void;
  readonly select: (selection: SessionChoiceSelection) => void;
  readonly newSession: () => void;
}

export function ComposerModelChip({
  controls, picker,
}: {
  readonly controls: SessionControls | undefined;
  readonly picker?: ComposerModelPicker | undefined;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const id = useId();
  const available = picker !== undefined;
  useEffect(() => {
    if (!available) setOpen(false);
  }, [available]);
  useEffect(() => {
    if (!open) return;
    dialog.current?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node &&
        !dialog.current?.contains(event.target) && !button.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const reported = controls ? reportedControlsLabel(controls) : 'Model unreported';
  if (!picker)
    return <span title={reported} className="block min-w-0 max-w-full truncate text-xs text-[var(--color-text-secondary)]">{reported}</span>;

  const isThread = picker.mode === 'thread';
  const effort = picker.selection.effort;
  const selection = picker.selection.model && picker.label && (effort ? `${picker.label} · ${effortLabel(effort)}` : picker.label);
  const label = isThread
    ? picker.isUpdating && selection
      ? selection
      : picker.appliedNextTurn && selection
        ? `Next: ${selection}`
        : reported
    : selection
      ? picker.state === 'pending' ? `Next: ${selection}`
        : picker.state === 'unconfirmed' ? `Unconfirmed: ${selection}`
          : picker.state === 'unavailable' ? `Reselect: ${selection}` : selection
      : reported;
  const showSpinner = isThread && Boolean(picker.isUpdating);
  const showClock = isThread
    ? !showSpinner && Boolean(picker.appliedNextTurn && selection)
    : Boolean(selection && picker.state === 'pending');
  const subtitle = isThread
    ? (picker.isWorking || picker.appliedNextTurn ? 'Applies to next turn' : 'Updates this session')
    : 'Used from your next message.';
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div className="min-w-0">
      <button
        type="button"
        ref={button}
        onClick={() => {
          if (open) close();
          else { picker.load(); setOpen(true); }
        }}
        className="flex min-h-11 max-w-full items-center gap-1 rounded-full px-2 text-xs text-[var(--color-text)] hover:bg-[var(--color-surface-light)]"
        title={label}
        aria-label={`Choose model. ${label}`}
        aria-busy={showSpinner || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
      >
        {showSpinner && <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />}
        {showClock && <Clock className="size-3 shrink-0" aria-hidden="true" />}
        <span className="truncate">{label}</span>
        <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={dialog}
          id={id}
          role="dialog"
          aria-label={isThread ? 'Choose session model' : 'Choose model for the next message'}
          tabIndex={-1}
          onBlur={(event) => {
            const nextFocus = event.relatedTarget;
            if (nextFocus instanceof Node && nextFocus !== button.current && !event.currentTarget.contains(nextFocus))
              setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
          }}
          className="absolute right-3 bottom-full z-20 max-h-[65dvh] w-[min(24rem,calc(100%_-_1.5rem))] overflow-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 break-words text-sm">Profile · {choiceText(picker.profile)}</p>
            <button type="button" className="min-h-11 px-2 text-sm" onClick={close}>Done</button>
          </div>
          {picker.usage && <p className="text-xs text-[var(--color-text-secondary)]">{picker.usage}</p>}
          <p className="text-xs text-[var(--color-text-secondary)]">{subtitle}</p>
          {picker.notice && (
            <p role="status" className="mt-1 text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
              {picker.notice}
            </p>
          )}
          <ModelPicker
            choices={picker.choices}
            machineLabel="the computer"
            selection={picker.selection}
            disabled={showSpinner}
            inSession
            hideDefaultOption={isThread}
            onSelect={(choice) => {
              picker.select(choice);
              if (!isThread && !choice.model) close();
            }}
          />
          <button type="button" className="mt-2 min-h-11 text-sm underline" onClick={() => { close(); picker.newSession(); }}>
            New session on another profile
          </button>
        </div>
      )}
    </div>
  );
}
