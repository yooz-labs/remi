/**
 * Take over / Hand back for a hub-delegated worker (M2), shared by the session tile and the chat
 * header. The view comes from `subagentControlView`: a ready control sends one request and is
 * disabled while it is in flight; a route the daemon would refuse renders disabled with its reason.
 */

import type { SubagentControlView } from '@/lib/subagent-board';
import type { SubagentControlAction } from '@remi/shared';
import { clsx } from 'clsx';

interface SubagentControlProps {
  readonly view: SubagentControlView;
  readonly onControl?: ((action: SubagentControlAction) => void) | undefined;
  /** The short message after a refused, uncertain, timed-out or lost request. */
  readonly notice?: string | null | undefined;
  readonly className?: string;
}

export function SubagentControl({ view, onControl, notice, className }: SubagentControlProps) {
  if (view.kind === 'none') return null;
  const ready = view.kind === 'ready' && onControl !== undefined;
  const pending = view.kind === 'ready' && view.pending;
  const reason = view.kind === 'read_only' ? view.reason : undefined;
  return (
    // A span, so a click on the (possibly disabled) control never opens the tile behind it.
    <span
      className={clsx('inline-flex min-w-0 flex-wrap items-center gap-1.5', className)}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        disabled={!ready || pending}
        aria-busy={pending || undefined}
        title={reason}
        aria-label={reason !== undefined ? `${view.label} unavailable: ${reason}` : view.label}
        data-subagent-control={view.kind === 'ready' ? view.action : 'read_only'}
        onClick={() => {
          if (view.kind === 'ready' && !view.pending) onControl?.(view.action);
        }}
        className={clsx(
          'shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
          ready && !pending
            ? 'border-[var(--color-primary)] text-[var(--color-primary)] hover:bg-[var(--color-accent-soft)]'
            : 'cursor-not-allowed border-[var(--color-border)] text-[var(--color-text-muted)]',
        )}
      >
        {pending ? `${view.label}…` : view.label}
      </button>
      {notice && (
        <span role="status" className="text-[11px] text-[var(--color-text-muted)]">
          {notice}
        </span>
      )}
    </span>
  );
}
