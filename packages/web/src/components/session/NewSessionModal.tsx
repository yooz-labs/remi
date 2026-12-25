/**
 * NewSessionModal component.
 *
 * Bottom-sheet for starting a new agent session. Replaces the old
 * window.prompt path-entry (#638): shows recent project directories (from the
 * daemon's session history) with a one-tap start, plus a custom-path input.
 * Mirrors ConnectModal's sheet styling.
 */

import { activeChoicesKey, createInitialProfileSheetState } from '@/lib/profile-sheet-state';
import type { ProfileSheetAction, ProfileSheetState } from '@/lib/profile-sheet-state';
import type { ProfileStatusMachine } from '@/lib/profile-status';
import { harnessLabel } from '@/lib/session-display';
import { usageAge, usageWindowSummary } from '@/components/settings/UsageSection';
import type { HarnessId } from '@remi/shared';
import type { ProfileUsageRow, RecentDirectory } from '@remi/shared/protocol.ts';
import { X } from 'lucide-react';
import { ModelPicker } from './ModelPicker';
import { ProfilePicker } from './ProfilePicker';
import { RecentProjects } from './RecentProjects';

interface NewSessionModalProps {
  readonly open: boolean;
  /** Recent directories are still being fetched from the daemon. */
  readonly loading?: boolean;
  readonly onClose: () => void;
  readonly directories: readonly RecentDirectory[];
  readonly harnesses?: readonly HarnessId[];
  readonly profilesEnabled?: boolean;
  readonly profileState?: ProfileSheetState;
  readonly profileStatusMachine?: ProfileStatusMachine | undefined;
  readonly onProfileAction?: (action: ProfileSheetAction) => void;
  readonly modelChoicesEnabled?: boolean;
  readonly machineLabel?: string;
  readonly connectionError?: string | undefined;
  readonly profileUsage?: ProfileUsageRow | undefined;
  /** Start a session in the given directory (empty string = home/cwd). */
  readonly onStartSession: (directory: string, profileId?: string) => void;
}

const NOOP_PROFILE_ACTION = (_action: ProfileSheetAction) => {};

function uniqueHarnesses(harnesses: readonly HarnessId[] | undefined): HarnessId[] {
  if (!harnesses || harnesses.length === 0) return [];
  return [...new Set(harnesses)];
}

function harnessOptionLabel(harness: HarnessId): string {
  return harnessLabel(harness) ?? 'Claude Code';
}

export function NewSessionModal({
  open,
  loading = false,
  onClose,
  directories,
  harnesses,
  profilesEnabled = false,
  profileState = createInitialProfileSheetState(),
  profileStatusMachine,
  onProfileAction = NOOP_PROFILE_ACTION,
  modelChoicesEnabled = false,
  machineLabel = 'this machine',
  connectionError,
  profileUsage,
  onStartSession,
}: NewSessionModalProps) {
  const advertisedHarnesses = uniqueHarnesses(harnesses);

  if (!open) return null;

  const creating = profileState.create.status === 'pending';
  const lookup = profileState.lookup;
  const selectedDirectory = profileState.selectedDirectory;
  const activeHarness = profileState.selectedHarness;

  const choiceKey = activeChoicesKey(profileState);
  const choices = choiceKey === undefined ? undefined : profileState.choices[choiceKey];
  const showProfiles = connectionError ? lookup.status === 'ready' : profilesEnabled;
  const createError = connectionError ? null : profileState.createError;
  const time = Date.now();
  const usage = profileUsage?.windows.find(
    (window) => window.source === activeHarness &&
      window.usedPercent !== undefined &&
      (window.resetsAt === undefined || window.resetsAt * 1000 > time),
  );

  const chooseDirectory = (directory: string) => {
    if (creating || connectionError) return;
    if (!profilesEnabled) {
      onStartSession(directory);
      return;
    }
    onProfileAction({ type: 'directory-selected', directory });
  };

  return (
    <div
      data-testid="new-session-modal-backdrop"
      className="fixed inset-0 z-50 flex items-end justify-center"
    >
      <button
        type="button"
        aria-label="Close new session sheet"
        onClick={onClose}
        className="absolute inset-0 cursor-default border-0 bg-black/60 p-0"
      />
      <div data-testid="new-session-sheet"
        className="relative z-10 max-h-[88vh] w-full max-w-md overflow-y-auto rounded-t-[28px] border border-[var(--color-border)] bg-[var(--color-surface)] pb-[max(env(safe-area-inset-bottom),12px)] shadow-2xl animate-[sheet-up_260ms_cubic-bezier(.2,.8,1)]">
        <div className="mx-auto mb-1 mt-3 h-1 w-9 rounded-full bg-[var(--color-border)]" />
        {/* Header */}
        <div className="flex items-center justify-between px-5 pb-2 pt-1">
          <h2 className="text-[22px] font-bold tracking-tight text-[var(--color-text)]">
            New session
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-1.5 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-light)] hover:text-[var(--color-text)]"
            aria-label="Close"
          >
            <X className="size-5" />
          </button>
        </div>

        {connectionError && (
          <p role="alert" className="px-5 py-2 text-sm text-[var(--color-error)]">{connectionError}</p>
        )}
        {connectionError && !showProfiles && selectedDirectory !== null && (
          <p className="px-5 pb-2 text-xs text-[var(--color-text-muted)]">
            Directory: {selectedDirectory || 'Home folder'}
          </p>
        )}
        <fieldset disabled={Boolean(connectionError)} className="min-w-0">
        <p className="px-5 pb-2 text-[13px] leading-snug text-[var(--color-text-secondary)]">
          Pick a recent project or enter a path to start {harnessOptionLabel(activeHarness)} there.
        </p>

        {advertisedHarnesses.length >= 2 && (
          <div className="px-5 pb-2 pt-1">
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
              Harness
            </p>
            <div
              role="radiogroup"
              aria-label="Harness"
              className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-light)] p-1"
            >
              {advertisedHarnesses.map((item) => {
                const active = item === activeHarness;
                return (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={creating}
                    onClick={() => onProfileAction({ type: 'harness-selected', harness: item })}
                    className={
                      active
                        ? 'flex-1 rounded-md bg-[var(--color-primary)] px-2.5 py-1.5 text-xs font-semibold text-[var(--color-accent-ink)] disabled:opacity-50'
                        : 'flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text)] disabled:opacity-50'
                    }
                  >
                    {harnessOptionLabel(item)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {loading ? (
          <p className="px-5 pt-2 text-[13px] text-[var(--color-text-muted)]">
            Loading recent projects…
          </p>
        ) : (
          directories.length === 0 && (
            <p className="px-5 pt-2 text-[13px] text-[var(--color-text-muted)]">
              No recent projects yet. Enter a directory path below to start your first session.
            </p>
          )
        )}

        <RecentProjects
          directories={directories}
          onStartSession={chooseDirectory}
          disabled={creating}
          onPathEdit={() => onProfileAction({ type: 'path-edited' })}
        />

        {createError && (!showProfiles || selectedDirectory === null) && (
          <p role="alert" className="px-5 py-2 text-xs text-[var(--color-error)]">
            {createError}
          </p>
        )}

        {showProfiles && selectedDirectory !== null && (
          <ProfilePicker
            directory={selectedDirectory}
            harness={activeHarness}
            lookup={lookup}
            selectedProfile={profileState.selectedProfile}
            creating={creating}
            error={createError}
            profileStatusMachine={profileStatusMachine}
            onSelectProfile={(profileId) =>
              onProfileAction({ type: 'profile-selected', profileId })
            }
            usage={usage?.usedPercent !== undefined && (
              <p className="pt-1.5 text-xs text-[var(--color-text-muted)]">
                {usageWindowSummary(usage)} · Checked {usageAge(usage.observedAt, time)} ago
              </p>
            )}
            controls={(modelChoicesEnabled || Boolean(connectionError && choices)) && choiceKey !== undefined && (
              <ModelPicker
                key={choiceKey}
                choices={choices}
                machineLabel={machineLabel}
                selection={profileState.selection}
                disabled={creating}
                onSelect={(selection) => onProfileAction({ type: 'choice-selected', selection })}
              />
            )}
            onStart={(profileId) => onStartSession(selectedDirectory, profileId)}
          />
        )}
        </fieldset>
      </div>
    </div>
  );
}
