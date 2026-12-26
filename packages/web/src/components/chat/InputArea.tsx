/**
 * InputArea component.
 *
 * Chat input with expanding textarea, send button, and quick actions.
 */

import { useStoredDraft } from '@/hooks/useStoredDraft';
import { composerDraftAfterSend } from '@/lib/codex-composer-send';
import { touchDraft } from '@/lib/composer-draft';
import type { ComposerClearOutcome } from '@remi/shared';
import { COMPUTER_DRAFT, type ClearComputerDraft, clearOutcomeText } from '@/lib/unified-composer';
import { hapticImpact } from '@/lib/haptics';
import { type ReplyContext, previewText } from '@/lib/reply-format';
import type { UIQuestion } from '@/types';
import { clsx } from 'clsx';
import { CornerUpLeft, Send, StopCircle, X } from 'lucide-react';
import {
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

interface InputAreaProps {
  readonly modelChip?: React.ReactNode;
  /** Submit the message; returning `false` refuses pre-invocation and preserves the draft. */
  readonly onSend: (message: string) => boolean | void;
  readonly onDraftChange?: () => void;
  readonly clearComputerDraft?: ClearComputerDraft | undefined;
  readonly onCloseClearNotice?: (() => void) | undefined;
  /** Whether the box holds any text, also only a space. */
  readonly onEmptyChange?: (empty: boolean) => void;
  /** Enables Send without text: an image is in the terminal's draft, or waits with this one. */
  readonly hasImageDraft?: boolean;
  /** Typing stays on and Send does nothing: a message or an image is on its way. */
  readonly sendBlocked?: boolean;
  /** Beside the text, for the image picker. */
  readonly leading?: ReactNode;
  /** Filled with this box's own Send, for a button elsewhere that repeats it. */
  readonly submitRef?: RefObject<(() => void) | null>;
  /** Answer the active question (#401). Quick-response chips route here so
   *  tapping Yes/No on a 2-option permission sends `sendAnswer` not the
   *  literal "y"/"n" via `sendInput`. Required when `question` is set
   *  with options (the chips are visible). */
  readonly onAnswer?: (answer: string) => void;
  readonly onCancel?: () => void;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly question?: UIQuestion | null;
  readonly isAgentBusy?: boolean;
  readonly className?: string;
  /** When set, render the reply banner above the input and submit the
   *  message wrapped in a markdown blockquote (#401). The wire-format
   *  wrap happens in App.tsx#handleSend so this component only owns
   *  the visual banner + clear affordance. */
  readonly replyContext?: ReplyContext | null;
  readonly onClearReply?: () => void;
  /**
   * When provided, the typed-but-unsent draft is persisted to localStorage
   * under this key and restored across reloads / app suspensions. Pass a
   * session-scoped value (e.g. `remi-draft-${sessionId}`) so drafts don't
   * leak between sessions. Issue #226: iOS dropped the draft when the app
   * was backgrounded; persistence + hydration fixes that.
   */
  readonly draftKey?: string;
}

/** Quick response button for yes/no and numbered options */
function QuickResponse({
  label,
  onClick,
  variant = 'default',
  buttonRef,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: 'default' | 'primary' | 'danger';
  readonly buttonRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
      onClick={onClick}
      className={clsx(
        'rounded-full px-4 py-2 text-sm font-medium transition-colors',
        variant === 'default' &&
          'bg-[var(--color-surface-elevated)] text-[var(--color-text)] hover:bg-[var(--color-surface-light)]',
        variant === 'primary' &&
          'bg-[var(--color-primary)] text-[var(--color-accent-ink)] hover:bg-[var(--color-primary-dark)]',
        variant === 'danger' &&
          'bg-[var(--color-error)]/10 text-[var(--color-error)] hover:bg-[var(--color-error)]/20',
      )}
    >
      {label}
    </button>
  );
}

type ClearNoticeState =
  | { readonly phase: 'offer' | 'confirm' | 'waiting' | 'closed' }
  | { readonly phase: 'finished'; readonly outcome: ComposerClearOutcome };

export function ClearDraftNotice({
  state,
  keepRef,
  onOffer,
  onConfirm,
  onKeep,
  onClose,
}: {
  readonly state: ClearNoticeState;
  readonly keepRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly onOffer: () => void;
  readonly onConfirm: () => void;
  readonly onKeep: () => void;
  readonly onClose: () => void;
}) {
  if (state.phase === 'closed') return null;
  const outcome = state.phase === 'finished' ? state.outcome : undefined;
  if (outcome?.outcome === 'cleared') return null;
  const retry =
    state.phase === 'offer' ||
    outcome?.outcome === 'uncertain' ||
    (outcome?.outcome === 'refused' &&
      ['busy', 'prompt_up', 'too_soon'].includes(outcome.code));
  const message = outcome ? clearOutcomeText(outcome) :
    state.phase === 'confirm' ? 'Text typed at the computer will be lost.' :
    state.phase === 'waiting' ? 'Clearing the message box at the computer.' : COMPUTER_DRAFT;

  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-xs text-[var(--color-text)]">
      <p role="status" className="mr-auto">{message}</p>
      {state.phase === 'confirm' ? (
        <>
          <QuickResponse label="Clear" onClick={onConfirm} variant="danger" />
          <QuickResponse label="Keep" buttonRef={keepRef} onClick={onKeep} />
        </>
      ) : state.phase !== 'waiting' && (
        <>
          {retry && <QuickResponse label="Clear it..." onClick={onOffer} />}
          <QuickResponse label="Close" onClick={onClose} />
        </>
      )}
    </div>
  );
}

export function InputArea({
  onSend,
  modelChip,
  onDraftChange,
  clearComputerDraft,
  onCloseClearNotice,
  onEmptyChange,
  hasImageDraft = false,
  sendBlocked: otherSendBlocked = false,
  leading,
  submitRef,
  onAnswer,
  onCancel,
  disabled = false,
  placeholder = 'Type a message...',
  question,
  isAgentBusy = false,
  className,
  replyContext,
  onClearReply,
  draftKey,
}: InputAreaProps) {
  const { value, change, handOff } = useStoredDraft(draftKey);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  // Long-press on the send button opens the Stop dialog (#624 review): hold to
  // confirm sending Esc to the session. `longPressedRef` suppresses the click
  // that follows the release so the long-press doesn't also send the message.
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressedRef = useRef(false);
  const [stopDialogOpen, setStopDialogOpen] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const clearInFlight = useRef(false);
  const [clearNotice, setClearNotice] = useState<
    ClearNoticeState & { readonly action: ClearComputerDraft }
  >();
  const notice = clearNotice?.action === clearComputerDraft ? clearNotice : undefined;
  const sendBlocked = otherSendBlocked || notice?.phase === 'waiting';
  useEffect(() => {
    if (notice?.phase === 'confirm') keepRef.current?.focus();
  }, [notice?.phase]);

  const closeClear = () => {
    if (!clearComputerDraft) return;
    setClearNotice({ action: clearComputerDraft, phase: 'closed' });
    onCloseClearNotice?.();
    textareaRef.current?.focus();
  };

  const keepDraft = () => {
    setClearNotice(undefined);
    textareaRef.current?.focus();
  };

  const confirmClear = async () => {
    if (!clearComputerDraft || notice?.phase !== 'confirm' || clearInFlight.current) return;
    const action = clearComputerDraft;
    clearInFlight.current = true;
    setClearNotice({ action, phase: 'waiting' });
    let outcome: Awaited<ReturnType<ClearComputerDraft>>;
    try {
      outcome = await action();
    } catch {
      outcome = { outcome: 'uncertain' };
    } finally {
      clearInFlight.current = false;
    }
    setClearNotice((current) => current?.action === action
      ? { action, phase: 'finished', outcome }
      : current);
    textareaRef.current?.focus();
  };

  const empty = value === '';
  useEffect(() => onEmptyChange?.(empty), [empty, onEmptyChange]);

  // Scroll input into view when focused on iOS (keyboard pushes content up)
  const handleFocus = useCallback(() => {
    requestAnimationFrame(() => {
      containerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }, []);

  // Auto-resize textarea
  const adjustHeight = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    textarea.style.height = 'auto';
    const newHeight = Math.min(textarea.scrollHeight, 150);
    textarea.style.height = `${newHeight}px`;
  }, []);

  useEffect(() => {
    adjustHeight();
  }, [value, adjustHeight]);

  // Handle input change - ignore if we're in the process of clearing a started send
  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    if (sendingRef.current) {
      return;
    }
    onDraftChange?.();
    if (draftKey) touchDraft(draftKey);
    change(e.target.value);
  };

  // Handle key press - send on Enter, allow Shift+Enter for newlines
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();

      const trimmed = value.trim();
      if ((!trimmed && !hasImageDraft) || disabled || sendBlocked) {
        return;
      }

      // Set flag to block onChange only while clearing an accepted handoff
      sendingRef.current = true;
      const next = composerDraftAfterSend(value, onSend(trimmed));
      if (!next.accepted) {
        sendingRef.current = false;
        return;
      }

      hapticImpact('light');
      handOff();

      // Reset textarea height
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }

      // Let the keyboard's trailing Enter input event pass before accepting changes again.
      setTimeout(() => {
        sendingRef.current = false;
      }, 50);
    }
  };

  // Handle send (for button click)
  const handleSend = () => {
    // Suppress the click that follows a long-press (which fired the escape).
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    const trimmed = value.trim();
    if ((!trimmed && !hasImageDraft) || disabled || sendBlocked) {
      return;
    }

    const next = composerDraftAfterSend(value, onSend(trimmed));
    if (!next.accepted) {
      return;
    }

    hapticImpact('light');
    handOff();

    // Reset height
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  useEffect(() => {
    if (submitRef) submitRef.current = handleSend;
  });

  // #624 review: the escape — send Esc to the session (interrupt running work /
  // cancel an on-screen prompt). Confirmed via the Stop dialog so it can never
  // fire accidentally.
  const confirmStop = useCallback(() => {
    setStopDialogOpen(false);
    if (!onCancel) return;
    hapticImpact('medium');
    onCancel();
  }, [onCancel]);

  // Long-press the send button (the one button) opens the Stop dialog. Works
  // whether or not there is text, so it's available exactly when Claude is busy
  // and the input is empty.
  const startLongPress = useCallback(() => {
    longPressedRef.current = false;
    if (!onCancel || disabled) return;
    longPressTimer.current = setTimeout(() => {
      longPressedRef.current = true;
      hapticImpact('medium');
      setStopDialogOpen(true);
    }, 450);
  }, [onCancel, disabled]);

  const cancelLongPress = useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  // Clear any pending long-press timer on unmount.
  useEffect(() => () => cancelLongPress(), [cancelLongPress]);

  // Quick-response chips for an active question. Route through onAnswer so
  // a tap on Yes/No/option-N is a real `sendAnswer`, not the literal value
  // sent as a regular user input (#401 / #402 review). When onAnswer is
  // not provided (e.g. consumer hasn't migrated yet), fall back to onSend
  // to preserve the prior behavior; this branch is only reachable when the
  // chips are rendered, which itself requires `question` to be set.
  const handleQuickResponse = (response: string) => {
    (onAnswer ?? onSend)(response);
  };

  // Determine if we should show quick responses
  const showQuickResponses = question && !isAgentBusy;

  return (
    <div
      ref={containerRef}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && notice?.phase === 'confirm') {
          event.preventDefault();
          event.stopPropagation();
          keepDraft();
        }
      }}
      className={clsx(
        'relative border-t border-[var(--color-border)] bg-[var(--color-surface)]',
        'safe-area-bottom',
        className,
      )}
    >
      {/* Quick responses for questions */}
      {showQuickResponses && (
        <div className="border-b border-[var(--color-border)] px-4 py-3">
          <p className="mb-2 text-sm text-[var(--color-text-secondary)]">{question.prompt}</p>
          <div className="flex flex-wrap gap-2">
            {question.structuredOptions && question.structuredOptions.length > 0
              ? question.structuredOptions.map((opt, index) => (
                  <QuickResponse
                    key={index}
                    label={opt.label}
                    onClick={() => handleQuickResponse(opt.value)}
                    variant={opt.isYes ? 'primary' : opt.isNo ? 'danger' : 'default'}
                  />
                ))
              : question.type === 'yes_no' && (
                  <>
                    <QuickResponse
                      label="Yes"
                      onClick={() => handleQuickResponse('y')}
                      variant="primary"
                    />
                    <QuickResponse
                      label="No"
                      onClick={() => handleQuickResponse('n')}
                      variant="danger"
                    />
                  </>
                )}
          </div>
        </div>
      )}

      {/* Reply banner: shown when long-press set a reply context (#401). */}
      {replyContext && (
        <div className="flex items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-light)] px-4 py-2">
          <CornerUpLeft className="size-4 shrink-0 text-[var(--color-primary)]" />
          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
              Replying to
            </p>
            <p className="truncate text-xs text-[var(--color-text-secondary)]">
              {previewText(replyContext.content)}
            </p>
          </div>
          {onClearReply && (
            <button
              type="button"
              onClick={onClearReply}
              className="rounded-full p-1 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-elevated)] hover:text-[var(--color-text)]"
              aria-label="Cancel reply"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      )}

      {clearComputerDraft && (
        <ClearDraftNotice
          state={notice ?? { phase: 'offer' }}
          keepRef={keepRef}
          onOffer={() => setClearNotice({ action: clearComputerDraft, phase: 'confirm' })}
          onConfirm={() => void confirmClear()}
          onKeep={keepDraft}
          onClose={closeClear}
        />
      )}
      {/* Input row */}
      <div className={clsx("flex gap-2 p-3", modelChip ? "flex-wrap items-center" : "items-end")}>
        {leading}
        {/* Text input */}
        <div className={clsx("relative min-w-0", modelChip ? "order-first basis-full" : "flex-1")}>
          <textarea
            ref={textareaRef}
            data-message-box
            value={value}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onFocus={handleFocus}
            placeholder={placeholder}
            disabled={disabled}
            rows={1}
            className={clsx(
              'w-full resize-none rounded-[20px] border border-[var(--color-border)] bg-[var(--color-surface-light)] px-4 py-2.5',
              'text-sm text-[var(--color-text)] placeholder:text-[var(--color-text-muted)]',
              'outline-none transition-colors',
              'focus:ring-2 focus:ring-[var(--color-primary)]/40',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          />
        </div>

        {modelChip && <div className="min-w-0 flex-1">{modelChip}</div>}
        {/* The one button: tap sends, long-press opens the Stop dialog (#624
            review). Not HTML-`disabled` when the text is empty — only when the
            whole input is disabled — so the long-press escape stays reachable
            while Claude is busy and the field is empty. Without a confirmed image draft, the empty-state tap is a
            no-op (handled in handleSend); the greyed style signals it. */}
        <button
          onClick={handleSend}
          onPointerDown={startLongPress}
          onPointerUp={cancelLongPress}
          onPointerLeave={cancelLongPress}
          onPointerCancel={cancelLongPress}
          disabled={disabled}
          aria-disabled={sendBlocked || undefined}
          className={clsx(
            'flex size-10 shrink-0 select-none items-center justify-center rounded-full transition-all',
            (value.trim() || hasImageDraft) && !sendBlocked
              ? 'bg-[var(--color-primary)] text-[var(--color-accent-ink)] hover:bg-[var(--color-primary-dark)] active:scale-95'
              : 'bg-[var(--color-surface-light)] text-[var(--color-text-muted)]',
            disabled && 'cursor-not-allowed opacity-50',
          )}
          aria-label={
            !value.trim() && hasImageDraft
              ? 'Send image draft'
              : onCancel
                ? 'Send message (long-press to stop)'
                : 'Send message'
          }
        >
          <Send className="size-5" />
        </button>
      </div>

      {/* Stop dialog (#624 review): the single confirmation surface for the
          escape, reached by long-pressing the send button. Confirming sends a
          bare Esc to interrupt Claude's running work or dismiss a prompt. The
          card is anchored to the input area (absolute, bottom-full) so it rides
          up with the send button when the keyboard pushes the input up; only the
          dim backdrop is fixed to the viewport. */}
      {stopDialogOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/40"
            onClick={() => setStopDialogOpen(false)}
            role="presentation"
          />
          <div className="absolute inset-x-0 bottom-full z-50 flex justify-center px-4 pb-2">
            <div
              className="w-full max-w-sm rounded-2xl bg-[var(--color-surface-elevated)] p-4 shadow-xl"
              role="dialog"
              aria-modal="true"
              aria-label="Stop the current action"
            >
              <p className="mb-1 text-base font-semibold text-[var(--color-text)]">
                Stop the current action?
              </p>
              <p className="mb-4 text-sm text-[var(--color-text-secondary)]">
                Sends Esc to interrupt Claude's running work or dismiss an on-screen prompt.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setStopDialogOpen(false)}
                  className="flex-1 rounded-full bg-[var(--color-surface-light)] py-2.5 text-sm font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-surface)] active:scale-95"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmStop}
                  className="flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--color-error)] py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-90 active:scale-95"
                >
                  <StopCircle className="size-4" />
                  Stop
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
