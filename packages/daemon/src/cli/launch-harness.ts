import { DEFAULT_HARNESS, type HarnessId } from '@remi/shared';
import {
  HARNESS_LAUNCH,
  type HarnessLaunchRow,
  harnessSubcommand,
  hostResumeRefusal,
  noAdapterRefusal,
} from '../harness/registry.ts';
import type { ParsedArgs } from './arg-parser.ts';

type LaunchArgs = Pick<
  ParsedArgs<string>,
  'subcommand' | 'harness' | 'install' | 'uninstall' | 'showSessions'
>;

/** #1473: the configured default belongs to CLI session launches, not hub/management commands. */
export function isSessionLaunch(
  args: LaunchArgs,
  table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH,
): boolean {
  if (args.install || args.uninstall || args.showSessions) return false;
  return (
    args.subcommand === undefined ||
    args.subcommand === 'new' ||
    harnessSubcommand(args.subcommand, table) !== undefined
  );
}

/** Keep legacy remote omission for implicit Claude; every explicit choice is named. */
export function resolveLaunchHarness(
  args: LaunchArgs,
  configuredDefault: HarnessId,
): { harnessId: HarnessId; remoteHarness: HarnessId | undefined };
export function resolveLaunchHarness<Id extends string>(
  args: LaunchArgs,
  configuredDefault: Id,
  table: readonly HarnessLaunchRow<Id>[],
): { harnessId: HarnessId | Id; remoteHarness: HarnessId | Id | undefined };
export function resolveLaunchHarness(
  args: LaunchArgs,
  configuredDefault: string,
  table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH,
): { harnessId: string; remoteHarness: string | undefined } {
  const explicit = explicitLaunchHarness(args, table);
  const harnessId =
    explicit ?? (isSessionLaunch(args, table) ? configuredDefault : DEFAULT_HARNESS);
  return {
    harnessId,
    remoteHarness: explicit ?? (harnessId === DEFAULT_HARNESS ? undefined : harnessId),
  };
}

export function explicitLaunchHarness<Id extends string>(
  args: LaunchArgs,
  table: readonly HarnessLaunchRow<Id>[],
): HarnessId | Id | undefined {
  return args.harness ?? harnessSubcommand(args.subcommand, table)?.id;
}

/** The ordering preserves which refusal wins when more than one flag is incompatible. */
export function launchSelectionRefusal(
  args: LaunchArgs,
  harnessId: string,
  mode: {
    readonly resumeWithHost: boolean;
    readonly resumeWithDaemon: boolean;
    readonly serve: boolean;
    readonly resume: boolean;
    readonly configuredProfiles: boolean;
  },
  table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH,
): string | null {
  const row = table.find((entry) => entry.id === harnessId);
  if (mode.resumeWithHost) return hostResumeRefusal(row);
  if (!row) return noAdapterRefusal(harnessId);
  if (mode.serve && harnessId !== DEFAULT_HARNESS) {
    return 'The hub hosts no session of its own, so it takes no --harness.';
  }
  if (mode.resumeWithDaemon) {
    return `remi: --daemon launches its harness with only the arguments after --, so a --resume before -- would be dropped; put the harness resume after --: ${row.resume.daemonForm}`;
  }
  if (
    mode.resume &&
    (args.harness === harnessId || args.subcommand === row.subcommand || !mode.configuredProfiles)
  ) {
    return row.resume.wrapperRefusal ?? null;
  }
  return null;
}
