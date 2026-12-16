/**
 * SessionCard component.
 *
 * A single session row in the session list. Shows host/project, the branch,
 * a status pill, a two-line preview, and the time + unread badge. Sessions
 * that need the user (a pending question) get an accent attention stripe.
 */

import { StatusPill } from '@/components/StatusPill';
import { SenderAttributionLabel } from '@/components/chat/SenderAttributionLabel';
import { ProfileBadge } from '@/components/session/ProfileBadge';
import { SubagentControl } from '@/components/session/SubagentControl';
import { formatRelativeTime } from '@/lib/format-time';
import { harnessLabel, sessionPillState, splitSessionName } from '@/lib/session-display';
import type { SubagentControlView } from '@/lib/subagent-board';
import type { ConnectionId, UISession } from '@/types';
import type { SubagentControlAction } from '@remi/shared';
import type { UUID } from '@remi/shared/types.ts';
import { clsx } from 'clsx';
import { GitBranch, Link2Off, Power, RotateCcw } from 'lucide-react';

interface SessionCardProps {
  readonly session: UISession;
  readonly isActive: boolean;
  readonly onClick: () => void;
  readonly onResume?: ((sessionId: string) => void) | undefined;
  readonly onDisconnect?: ((connectionId: ConnectionId) => void) | undefined;
  /** Stop (kill) the session's Claude process + daemon (#637). */
  readonly onKill?:
    | ((sessionId: UUID, connectionId: ConnectionId, label?: string) => void)
    | undefined;
  readonly isResuming?: boolean;
  /** When true, the bottom hairline divider is omitted (last row in a group). */
  readonly last?: boolean;
  /** A delegated worker's badge (M2, `delegationBadge`): its parent's name or "Delegated worker". */
  readonly delegationLabel?: string | null | undefined;
  /** A delegated worker's Take over / Hand back (M2, `subagentControlView`). */
  readonly subagentControl?: SubagentControlView | undefined;
  readonly onSubagentControl?: ((action: SubagentControlAction) => void) | undefined;
  readonly subagentNotice?: string | null | undefined;
  /** A parent's in-app indication that one of its workers needs a look (M2). */
  readonly attention?: string | null | undefined;
}

export function SessionCard({
  session,
  isActive,
  onClick,
  onResume,
  onDisconnect,
  onKill,
  isResuming,
  last = false,
  delegationLabel,
  subagentControl,
  onSubagentControl,
  subagentNotice,
  attention,
}: SessionCardProps) {
  const { host, project, branch } = splitSessionName(session);
  // Daemon-owned sessions have a live Claude process that can be stopped;
  // transcript-only rows do not.
  const canKill = onKill && session.source === 'daemon';
  const state = sessionPillState(session);
  const harness = harnessLabel(session.harness);
  const isAsking = state === 'asking';
  const isConnected = session.connectionStatus === 'connected';
  const showResume = onResume && session.canResume && session.connectionStatus === 'disconnected';
  const preview = session.preview || getStatusText(state);
  // The preview's sender label comes from the same attribution the transcript shows (M2).
  const previewAttribution = session.preview ? session.previewAttribution : undefined;

  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        'relative flex w-full items-start gap-3 py-3.5 pl-[22px] pr-[18px] text-left',
        'transition-colors active:bg-[var(--color-surface-light)]',
        isActive && 'bg-[var(--color-surface-light)]',
        !last && 'border-b border-[var(--color-border)]',
      )}
    >
      {/* Attention stripe for sessions that need the user */}
      {isAsking && (
        <span className="absolute inset-y-3.5 left-0 w-[3px] rounded-sm bg-[var(--color-primary)]" />
      )}

      <div className="min-w-0 flex-1">
        {/* host / project */}
        <div className="mb-1 flex items-center gap-2">
          <span className="truncate font-mono text-xs text-[var(--color-text-secondary)]">
            {host}
            <span className="text-[var(--color-text-muted)]">/</span>
            {project}
          </span>
        </div>

        {/* branch + status pill */}
        <div className="mb-1.5 flex min-w-0 items-center gap-2">
          <GitBranch className="size-3 shrink-0 text-[var(--color-text-muted)]" />
          <span className="truncate font-mono text-[13px] font-medium text-[var(--color-text)]">
            {branch || project}
          </span>
          <StatusPill state={state} className="shrink-0" />
          {harness !== null && (
            <span className="shrink-0 rounded border border-[var(--color-border)] px-1.5 py-px font-mono text-[10px] uppercase tracking-wide text-[var(--color-text-muted)]">
              {harness}
            </span>
          )}
          {session.profileDisplay === 'card' && <ProfileBadge profile={session.profile} />}
        </div>

        {/* Delegated worker (M2): its parent, and Take over / Hand back */}
        {delegationLabel && (
          <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-2">
            <span
              className="truncate rounded border border-[var(--color-border)] px-1.5 py-px text-[11px] text-[var(--color-text-secondary)]"
              data-delegation-badge=""
            >
              {delegationLabel}
            </span>
            {session.delegation?.humanActive === true && (
              <span className="text-[11px] text-[var(--color-text-muted)]">You have control</span>
            )}
            {subagentControl && (
              <SubagentControl
                view={subagentControl}
                onControl={onSubagentControl}
                notice={subagentNotice}
              />
            )}
          </div>
        )}

        {/* A worker of this parent finished or asks permission (M2) */}
        {attention && (
          <div className="mb-1 text-[11px] font-semibold text-[var(--color-accent-text)]" role="status">
            {attention}
          </div>
        )}

        {/* preview (two lines) */}
        <div className="line-clamp-2 text-[13px] leading-snug text-[var(--color-text-secondary)]">
          {isAsking && <span className="font-semibold text-[var(--color-accent-text)]">· </span>}
          {previewAttribution !== undefined && (
            <SenderAttributionLabel attribution={previewAttribution} className="mr-1.5 align-middle" />
          )}
          {preview}
        </div>
      </div>

      {/* right column: time + unread + per-row actions */}
      <div className="flex shrink-0 flex-col items-end gap-1.5 pt-0.5">
        <span className="text-[11px] tabular-nums text-[var(--color-text-muted)]">
          {formatRelativeTime(session.lastActiveAt)}
        </span>
        {session.unreadCount > 0 && (
          <span
            className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-[5px] text-[11px] font-bold"
            style={{
              background: isAsking ? 'var(--color-primary)' : 'var(--color-surface-elevated)',
              color: isAsking ? 'var(--color-accent-ink)' : 'var(--color-text)',
            }}
          >
            {session.unreadCount > 9 ? '9+' : session.unreadCount}
          </span>
        )}
        {isConnected && onDisconnect && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDisconnect(session.connectionId);
            }}
            className="rounded-full p-1 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-elevated)] hover:text-[var(--color-error)]"
            aria-label="Disconnect"
          >
            <Link2Off className="size-3.5" />
          </button>
        )}
        {showResume && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onResume(session.id);
            }}
            disabled={isResuming}
            className={clsx(
              'rounded-full p-1 transition-colors',
              isResuming
                ? 'cursor-wait text-[var(--color-text-muted)]'
                : 'text-[var(--color-primary)] hover:bg-[var(--color-accent-soft)]',
            )}
            aria-label="Resume"
          >
            <RotateCcw className={clsx('size-3.5', isResuming && 'animate-spin')} />
          </button>
        )}
        {canKill && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onKill(session.id, session.connectionId, project);
            }}
            className="rounded-full p-1 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-elevated)] hover:text-[var(--color-error)]"
            aria-label="Exit session"
            title="Exit session"
          >
            <Power className="size-3.5" />
          </button>
        )}
      </div>
    </button>
  );
}

/** Fallback preview text when the session has no last-output preview. */
function getStatusText(state: ReturnType<typeof sessionPillState>): string {
  switch (state) {
    case 'asking':
      return 'Waiting for your answer';
    case 'working':
      return 'Working...';
    case 'connecting':
      return 'Connecting...';
    case 'offline':
      return 'Disconnected. Reattach to resume.';
    case 'idle':
      return 'Idle';
  }
}
