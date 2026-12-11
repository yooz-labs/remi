import {
  type ProfileGuideRequestInput,
  type ProfileStatusMachine,
  formatCheckedAge,
  formatProfileExpects,
  formatProfileGuideRefusal,
  formatProfileLoginState,
  formatProfileStatusRefusal,
  replaceProfilePathMarker,
} from '@/lib/profile-status';
import type { HarnessId } from '@remi/shared';
import type {
  ProfileSettingsResponseMessage,
  ProfileStatusEntry,
} from '@remi/shared/protocol.ts';
import { Copy } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';

const PICK_PROFILE_DOC_URL =
  'https://docs.yooz.live/tools/remi/guides/profiles#how-a-new-session-picks-a-profile';

interface ProfilesSectionProps {
  readonly machines: readonly ProfileStatusMachine[];
  readonly onCheck: (connectionId: string, profileId: string) => void;
  readonly onRefreshStatus: (connectionId: string) => void;
  readonly onRequestSettings: (connectionId: string, profileId: string) => void;
  readonly onRequestGuide: (connectionId: string, input: ProfileGuideRequestInput) => void;
  readonly onClearGuide?: (connectionId: string) => void;
  readonly now?: number;
  readonly initialExpandedProfiles?: Readonly<Record<string, boolean>>;
}

function harnessDisplayName(harness: HarnessId | string): string {
  if (harness === 'claude') return 'Claude Code';
  if (harness === 'codex') return 'Codex';
  return harness;
}

function sortProfileEntries(entries: readonly ProfileStatusEntry[]): readonly ProfileStatusEntry[] {
  const defaults = entries.filter((entry) => entry.id === 'default');
  const others = entries.filter((entry) => entry.id !== 'default');
  return [...defaults, ...others];
}

function copyText(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

function ReadOnlyProfileSettings({
  settings,
  host,
}: {
  readonly settings: ProfileSettingsResponseMessage;
  readonly host: string;
}) {
  if (settings.refused) {
    return (
      <div className="mt-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs">
        <p role="alert" className="text-[var(--color-error)]">
          {formatProfileStatusRefusal(settings.refused, host)}
        </p>
      </div>
    );
  }

  const claudeRules = settings.rules?.claude;
  const codexRules = settings.rules?.codex;
  const claudeHooks = claudeRules ? Object.entries(claudeRules.hookCounts) : [];

  return (
    <div className="mt-2 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs text-[var(--color-text-secondary)]">
      {settings.defaultHarness && (
        <p>Default harness: {harnessDisplayName(settings.defaultHarness)}</p>
      )}
      {settings.harnesses.length > 0 && (
        <div>
          <p className="font-medium text-[var(--color-text)]">Harnesses</p>
          <ul className="mt-0.5 space-y-0.5">
            {settings.harnesses.map((item) => (
              <li key={item.harness}>
                {harnessDisplayName(item.harness)}: {formatProfileExpects(item.expects)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {settings.args.length > 0 && (
        <div>
          <p className="font-medium text-[var(--color-text)]">Arguments</p>
          <ul className="mt-0.5 space-y-0.5 font-mono">
            {settings.args.map((arg, index) => (
              <li key={`${index}-${arg}`}>{replaceProfilePathMarker(arg, host)}</li>
            ))}
          </ul>
        </div>
      )}
      <p>Environment variables: {settings.envCount}</p>
      <p>Mapped folders: {settings.folderCount}</p>
      <p>Machine default: {settings.isMachineDefault ? 'Yes' : 'No'}</p>
      <p>Visible on devices: {settings.visible ? 'Yes' : 'No'}</p>
      <p>Selectable from devices: {settings.selectable ? 'Yes' : 'No'}</p>

      {claudeRules && (
        <div className="space-y-1">
          <p className="font-medium text-[var(--color-text)]">Claude Code rules</p>
          {claudeRules.allow.length > 0 && (
            <div>
              <p>Allow:</p>
              <ul className="space-y-0.5 font-mono">
                {claudeRules.allow.map((rule, index) => (
                  <li key={`allow-${index}`}>{replaceProfilePathMarker(rule, host)}</li>
                ))}
              </ul>
            </div>
          )}
          {claudeRules.ask.length > 0 && (
            <div>
              <p>Ask:</p>
              <ul className="space-y-0.5 font-mono">
                {claudeRules.ask.map((rule, index) => (
                  <li key={`ask-${index}`}>{replaceProfilePathMarker(rule, host)}</li>
                ))}
              </ul>
            </div>
          )}
          {claudeRules.deny.length > 0 && (
            <div>
              <p>Deny:</p>
              <ul className="space-y-0.5 font-mono">
                {claudeRules.deny.map((rule, index) => (
                  <li key={`deny-${index}`}>{replaceProfilePathMarker(rule, host)}</li>
                ))}
              </ul>
            </div>
          )}
          {claudeHooks.length > 0 && (
            <div>
              <p>Hooks:</p>
              <ul className="space-y-0.5">
                {claudeHooks.map(([event, count]) => (
                  <li key={event}>
                    {event}: {count}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {codexRules && (
        <div className="space-y-0.5">
          <p className="font-medium text-[var(--color-text)]">Codex rules</p>
          {codexRules.approvalPolicy !== undefined && (
            <p>Approval policy: {replaceProfilePathMarker(codexRules.approvalPolicy, host)}</p>
          )}
          {codexRules.sandboxMode !== undefined && (
            <p>Sandbox mode: {replaceProfilePathMarker(codexRules.sandboxMode, host)}</p>
          )}
          {codexRules.modelProvider !== undefined && (
            <p>Model provider: {replaceProfilePathMarker(codexRules.modelProvider, host)}</p>
          )}
        </div>
      )}

      {settings.rulesError?.claude && (
        <p role="alert" className="text-[var(--color-warning)]">
          {settings.rulesError.claude === 'missing'
            ? 'Claude Code settings file not found.'
            : 'Claude Code settings file could not be read.'}
        </p>
      )}
      {settings.rulesError?.codex && (
        <p role="alert" className="text-[var(--color-warning)]">
          {settings.rulesError.codex === 'missing'
            ? 'Codex config file not found.'
            : 'Codex config file could not be read.'}
        </p>
      )}
      {settings.rulesTruncated && (
        <p className="text-[var(--color-warning)]">
          Some rules were omitted because the settings response exceeded the size limit.
        </p>
      )}

      <p className="text-[var(--color-text-muted)]">
        Per-profile remi settings are planned (#1157) and not built.
      </p>
    </div>
  );
}

function AddProfileGuideForm({
  disabled,
  onSubmit,
  onCancel,
}: {
  readonly disabled: boolean;
  readonly onSubmit: (input: ProfileGuideRequestInput) => void;
  readonly onCancel: () => void;
}) {
  const [profileId, setProfileId] = useState('');
  const [label, setLabel] = useState('');
  const [useClaude, setUseClaude] = useState(true);
  const [useCodex, setUseCodex] = useState(false);
  const [expects, setExpects] = useState<'subscription' | 'api_key'>('subscription');
  const [directory, setDirectory] = useState('');

  const selectedHarnesses: HarnessId[] = [
    ...(useClaude ? (['claude'] as const) : []),
    ...(useCodex ? (['codex'] as const) : []),
  ];

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedDir = directory.trim();
    onSubmit({
      action: 'add',
      profileId: profileId.trim(),
      label: label.trim(),
      harnesses: selectedHarnesses,
      expects,
      ...(trimmedDir.length > 0 && selectedHarnesses.length === 1 && { directory: trimmedDir }),
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-light)] p-3 text-xs"
    >
      <p className="font-medium text-[var(--color-text)]">Add a profile</p>
      <label className="flex flex-col gap-1 text-[var(--color-text-secondary)]">
        Profile id
        <input
          type="text"
          value={profileId}
          onChange={(event) => setProfileId(event.currentTarget.value)}
          placeholder="work"
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-text)]"
        />
      </label>
      <label className="flex flex-col gap-1 text-[var(--color-text-secondary)]">
        Label
        <input
          type="text"
          value={label}
          onChange={(event) => setLabel(event.currentTarget.value)}
          placeholder="Work"
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-text)]"
        />
      </label>
      <div className="flex items-center gap-3 text-[var(--color-text-secondary)]">
        <label className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={useClaude}
            onChange={(event) => setUseClaude(event.currentTarget.checked)}
          />
          Claude Code
        </label>
        <label className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={useCodex}
            onChange={(event) => setUseCodex(event.currentTarget.checked)}
          />
          Codex
        </label>
      </div>
      <label className="flex flex-col gap-1 text-[var(--color-text-secondary)]">
        Sign-in type
        <select
          value={expects}
          onChange={(event) =>
            setExpects(event.currentTarget.value === 'api_key' ? 'api_key' : 'subscription')
          }
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-text)]"
        >
          <option value="subscription">Subscription</option>
          <option value="api_key">API key</option>
        </select>
      </label>
      {selectedHarnesses.length === 1 && (
        <label className="flex flex-col gap-1 text-[var(--color-text-secondary)]">
          Config directory (optional)
          <input
            type="text"
            value={directory}
            onChange={(event) => setDirectory(event.currentTarget.value)}
            placeholder="~/.claude-work"
            className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-text)]"
          />
        </label>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={disabled || selectedHarnesses.length === 0}
          className="rounded bg-[var(--color-primary)] px-2.5 py-1 font-medium text-[var(--color-accent-ink)] disabled:opacity-50"
        >
          Show commands
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-[var(--color-border)] px-2.5 py-1 text-[var(--color-text-secondary)]"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function RenameProfileGuideForm({
  profileId,
  currentLabel,
  disabled,
  onSubmit,
  onCancel,
}: {
  readonly profileId: string;
  readonly currentLabel: string;
  readonly disabled: boolean;
  readonly onSubmit: (label: string) => void;
  readonly onCancel: () => void;
}) {
  const [label, setLabel] = useState(currentLabel);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit(label.trim());
  };
  return (
    <form
      onSubmit={handleSubmit}
      className="mt-2 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs"
    >
      <label className="flex flex-col gap-1 text-[var(--color-text-secondary)]">
        New label for <code className="font-mono">{profileId}</code>
        <input
          type="text"
          value={label}
          onChange={(event) => setLabel(event.currentTarget.value)}
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface-light)] px-2 py-1 text-[var(--color-text)]"
        />
      </label>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={disabled}
          className="rounded bg-[var(--color-primary)] px-2.5 py-1 font-medium text-[var(--color-accent-ink)] disabled:opacity-50"
        >
          Show command
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-[var(--color-border)] px-2.5 py-1 text-[var(--color-text-secondary)]"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

export function ProfilesSection({
  machines,
  onCheck,
  onRefreshStatus,
  onRequestSettings,
  onRequestGuide,
  onClearGuide,
  now: fixedNow,
  initialExpandedProfiles = {},
}: ProfilesSectionProps) {
  const [now, setNow] = useState(fixedNow ?? Date.now());
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>(
    initialExpandedProfiles,
  );
  const [addingMachine, setAddingMachine] = useState<string | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);

  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [fixedNow]);

  if (machines.length === 0) return null;

  const toggleSettings = (connectionId: string, profileId: string) => {
    const key = `${connectionId}:${profileId}`;
    const nextOpen = !expanded[key];
    setExpanded((prev) => ({ ...prev, [key]: nextOpen }));
    if (nextOpen) {
      onRequestSettings(connectionId, profileId);
    }
  };

  return (
    <section id="settings-profiles" className="min-w-0 space-y-3 break-words">
      <h3 className="text-sm font-medium text-[var(--color-text-secondary)]">Profiles</h3>

      {machines.map((machine) => {
        const sortedProfiles = sortProfileEntries(machine.profiles);
        return (
          <div
            key={machine.connectionId}
            className="min-w-0 space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-light)]/40 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-[var(--color-text)]">{machine.label}</h4>
              {machine.capabilityState === 'supported' && (
                <button
                  type="button"
                  disabled={!machine.connected}
                  onClick={() =>
                    setAddingMachine((prev) =>
                      prev === machine.connectionId ? null : machine.connectionId,
                    )
                  }
                  className="rounded border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                >
                  Add
                </button>
              )}
            </div>

            {machine.capabilityState === 'unsupported' && machine.unsupportedMessage && (
              <p className="text-xs text-[var(--color-text-secondary)]">
                {machine.unsupportedMessage}
              </p>
            )}

            {machine.capabilityState === 'status_unavailable' && (
              <div className="space-y-2 text-xs text-[var(--color-text-secondary)]">
                <p className="font-medium text-[var(--color-text)]">Status unavailable</p>
                {machine.unsupportedMessage && <p>{machine.unsupportedMessage}</p>}
                {machine.fallbackProfiles.length > 0 && (
                  <ul className="space-y-1">
                    {machine.fallbackProfiles.map((profile) => (
                      <li key={profile.id} className="flex items-center gap-2">
                        <span className="font-medium text-[var(--color-text)]">
                          {profile.label}
                        </span>
                        <code className="font-mono text-[11px] text-[var(--color-text-muted)]">
                          {profile.id}
                        </code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {machine.capabilityState === 'supported' && (
              <>
                {!machine.connected && (
                  <p className="text-xs text-[var(--color-text-muted)]">
                    Offline; showing the last known status.
                  </p>
                )}
                {machine.connected && !machine.loaded && (
                  <p className="text-xs text-[var(--color-text-muted)]">Loading profiles…</p>
                )}
                {machine.statusRefused && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p role="alert" className="text-xs text-[var(--color-error)]">
                      {formatProfileStatusRefusal(machine.statusRefused, machine.label)}
                    </p>
                    <button
                      type="button"
                      disabled={!machine.connected}
                      onClick={() => onRefreshStatus(machine.connectionId)}
                      className="rounded border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-text)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                    >
                      Try again
                    </button>
                  </div>
                )}
                {machine.statusError && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p role="alert" className="text-xs text-[var(--color-error)]">
                      {machine.statusError}
                    </p>
                    <button
                      type="button"
                      disabled={!machine.connected}
                      onClick={() => onRefreshStatus(machine.connectionId)}
                      className="rounded border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-text)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                    >
                      Try again
                    </button>
                  </div>
                )}

                {addingMachine === machine.connectionId && (
                  <AddProfileGuideForm
                    disabled={!machine.connected || machine.guidePending}
                    onSubmit={(input) => onRequestGuide(machine.connectionId, input)}
                    onCancel={() => setAddingMachine(null)}
                  />
                )}

                <div className="space-y-2.5">
                  {sortedProfiles.map((entry) => {
                    const rowKey = `${machine.connectionId}:${entry.id}`;
                    const isConfigured = entry.id !== 'default';
                    const isExpanded = Boolean(expanded[rowKey]);
                    const isChecking = Boolean(machine.pendingChecks[entry.id]);
                    const checkError = machine.checkErrors[entry.id];
                    const settings = machine.settingsByProfile[entry.id];
                    const settingsPending = Boolean(machine.pendingSettings[entry.id]);
                    const settingsError = machine.settingsErrors[entry.id];

                    return (
                      <article
                        key={entry.id}
                        className="min-w-0 space-y-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5"
                      >
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <div className="flex flex-wrap items-baseline gap-1.5">
                            <h5 className="text-sm font-semibold text-[var(--color-text)]">
                              {entry.label}
                            </h5>
                            <code className="font-mono text-[11px] text-[var(--color-text-muted)]">
                              {entry.id}
                            </code>
                          </div>
                          {isConfigured && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                disabled={!machine.connected || isChecking}
                                onClick={() => onCheck(machine.connectionId, entry.id)}
                                className="rounded border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-text)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                              >
                                {isChecking ? 'Checking…' : 'Check'}
                              </button>
                              <button
                                type="button"
                                aria-expanded={isExpanded}
                                disabled={!machine.connected && !settings}
                                title={!machine.connected && !settings ? 'Unavailable offline' : undefined}
                                onClick={() => toggleSettings(machine.connectionId, entry.id)}
                                className="rounded border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                              >
                                {isExpanded ? 'Hide settings' : 'Settings'}
                              </button>
                            </div>
                          )}
                        </div>

                        {entry.isDefault && (
                          <p className="text-xs text-[var(--color-text-secondary)]">
                            This machine&apos;s default
                          </p>
                        )}
                        {!entry.selectable && (
                          <p className="text-xs text-[var(--color-text-muted)]">
                            Only the machine can start sessions in this profile
                          </p>
                        )}

                        {entry.harnesses.length > 0 && (
                          <ul className="space-y-1 text-xs">
                            {entry.harnesses.map((harness) => {
                              const login = formatProfileLoginState(harness);
                              const checkedAge = formatCheckedAge(harness.checkedAt, now);
                              return (
                                <li key={harness.harness} className="space-y-0.5">
                                  <p className="text-[var(--color-text)]">
                                    <span className="font-medium">
                                      {harnessDisplayName(harness.harness)}:
                                    </span>{' '}
                                    <span
                                      className={
                                        login.isWarning
                                          ? 'text-[var(--color-error)]'
                                          : 'text-[var(--color-text-secondary)]'
                                      }
                                    >
                                      {login.text}
                                    </span>{' '}
                                    <span className="text-[var(--color-text-muted)]">
                                      ({formatProfileExpects(harness.expects)})
                                    </span>
                                  </p>
                                  {checkedAge && (
                                    <p className="text-[11px] text-[var(--color-text-muted)]">
                                      {checkedAge}
                                    </p>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        {checkError && (
                          <p role="alert" className="text-xs text-[var(--color-error)]">
                            {checkError}
                          </p>
                        )}

                        {isConfigured && (
                          <div className="flex flex-wrap gap-1.5 pt-1 text-xs">
                            <button
                              type="button"
                              disabled={!machine.connected || machine.guidePending}
                              onClick={() =>
                                onRequestGuide(machine.connectionId, {
                                  action: 'login',
                                  profileId: entry.id,
                                })
                              }
                              className="rounded border border-[var(--color-border)] px-2 py-0.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                            >
                              Sign in
                            </button>
                            <button
                              type="button"
                              disabled={!machine.connected || machine.guidePending}
                              onClick={() =>
                                setRenamingKey((prev) => (prev === rowKey ? null : rowKey))
                              }
                              className="rounded border border-[var(--color-border)] px-2 py-0.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              disabled={!machine.connected || machine.guidePending}
                              onClick={() =>
                                onRequestGuide(machine.connectionId, {
                                  action: 'remove',
                                  profileId: entry.id,
                                })
                              }
                              className="rounded border border-[var(--color-border)] px-2 py-0.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-light)] disabled:opacity-50"
                            >
                              Remove
                            </button>
                          </div>
                        )}

                        {renamingKey === rowKey && (
                          <RenameProfileGuideForm
                            profileId={entry.id}
                            currentLabel={entry.label}
                            disabled={!machine.connected || machine.guidePending}
                            onSubmit={(nextLabel) => {
                              onRequestGuide(machine.connectionId, {
                                action: 'rename',
                                profileId: entry.id,
                                label: nextLabel,
                              });
                              setRenamingKey(null);
                            }}
                            onCancel={() => setRenamingKey(null)}
                          />
                        )}

                        {isExpanded && (
                          <>
                            {settingsPending && (
                              <p className="pt-1 text-xs text-[var(--color-text-muted)]">
                                Loading settings…
                              </p>
                            )}
                            {settingsError && (
                              <p role="alert" className="pt-1 text-xs text-[var(--color-error)]">
                                {settingsError}
                              </p>
                            )}
                            {settings && (
                              <ReadOnlyProfileSettings settings={settings} host={machine.label} />
                            )}
                          </>
                        )}
                      </article>
                    );
                  })}
                </div>

                {machine.guide && (
                  <div className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-medium text-[var(--color-text)]">Terminal steps</p>
                      {onClearGuide && (
                        <button
                          type="button"
                          onClick={() => onClearGuide(machine.connectionId)}
                          className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                    {machine.guide.refused && (
                      <p role="alert" className="text-[var(--color-error)]">
                        {formatProfileGuideRefusal(machine.guide.refused, machine.label)}
                      </p>
                    )}
                    {machine.guide.error && (
                      <p role="alert" className="text-[var(--color-error)]">
                        {machine.guide.error}
                      </p>
                    )}
                    {machine.guide.steps && machine.guide.steps.length > 0 && (
                      <ol className="list-decimal space-y-2 pl-4 text-[var(--color-text-secondary)]">
                        {machine.guide.steps.map((step, index) => (
                          <li key={`${index}-${step.text}`} className="space-y-1">
                            <p>{step.text}</p>
                            {step.command && (
                              <div className="flex items-center justify-between gap-2 rounded bg-[var(--color-surface-light)] px-2 py-1">
                                <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-[var(--color-text)]">
                                  {step.command}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => copyText(step.command ?? '')}
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] text-[var(--color-text)] hover:bg-[var(--color-surface-elevated)]"
                                >
                                  <Copy className="size-3" />
                                  Copy
                                </button>
                              </div>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                    <button
                      type="button"
                      disabled={!machine.connected}
                      onClick={() => {
                        const action = machine.guide?.action;
                        const targetId = machine.guide?.profileId;
                        if (
                          action !== 'remove' &&
                          action !== 'list' &&
                          targetId &&
                          targetId !== 'default' &&
                          machine.profiles.some((profile) => profile.id === targetId)
                        ) {
                          onCheck(machine.connectionId, targetId);
                        } else {
                          onRefreshStatus(machine.connectionId);
                        }
                      }}
                      className="rounded bg-[var(--color-primary)] px-2.5 py-1 font-medium text-[var(--color-accent-ink)] disabled:opacity-50"
                    >
                      Check now
                    </button>
                  </div>
                )}

                <div className="space-y-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs text-[var(--color-text-secondary)]">
                  <p className="font-medium text-[var(--color-text)]">
                    How a new session picks a profile
                  </p>
                  <p>
                    A new session checks folder mappings first, then the machine default, and falls
                    back to Default sign-in. Run{' '}
                    <code className="font-mono text-[var(--color-text)]">remi profile ls</code> on
                    the machine to inspect configured profiles and mappings.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => copyText('remi profile ls')}
                      className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] text-[var(--color-text)] hover:bg-[var(--color-surface-light)]"
                    >
                      <Copy className="size-3" />
                      Copy remi profile ls
                    </button>
                    <a
                      href={PICK_PROFILE_DOC_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-[var(--color-text)]"
                    >
                      Learn how a new session picks a profile
                    </a>
                  </div>
                </div>
              </>
            )}
          </div>
        );
      })}
    </section>
  );
}
