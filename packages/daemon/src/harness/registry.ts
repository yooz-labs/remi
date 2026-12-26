/**
 * Which harnesses this daemon can start for a `create_session_request`
 * (#1179, epic #1175 phase 5), and the trust-boundary rules for each.
 *
 * A harness is offered when this build has an adapter for it AND its command
 * resolves on this process's PATH. The command is never run to find out
 * (running `codex` or `claude` to probe it would start the very thing the
 * check guards). The list rides on every `hello_ack` as `harnesses`, so a
 * client asks for a harness only after it sees it there; an OLDER hub omits the
 * field and ignores `create_session_request.harness`, which would start Claude.
 *
 * `cli.ts` builds the registry because each harness's validator lives behind
 * the import boundary (`harness-boundary.test.ts`): only `cli.ts` may import
 * `harness/codex/`. This file stays neutral.
 */

import { HARNESS_IDS } from '@remi/shared';
import type { HarnessId } from '@remi/shared';

interface LaunchFacts<Id extends string, Alias extends string> {
  readonly id: Id;
  readonly subcommand: Alias;
  readonly command: string;
  readonly label: string;
  readonly configurableDefault: boolean;
  /** Texts for this harness's own `remote.launchRefusal` in `cli.ts`; no shared code reads them. */
  readonly remoteRefusal?: {
    readonly held: string;
    readonly legacyWriter?: string;
    readonly ambiguous?: string;
  };
}

interface ResumeFacts {
  readonly hostRefusal: string;
  readonly daemonForm: string;
}

/** `remi --resume` and the app's resume request are Claude's, so its row refuses neither. */
interface ClaudeLaunchRow<Alias extends string> extends LaunchFacts<'claude', Alias> {
  readonly resume: ResumeFacts & {
    readonly wrapperRefusal?: undefined;
    readonly appRefusal?: undefined;
    readonly argument?: undefined;
  };
}

/** Every other harness must say why both are refused: with no text, a launch would go on as Claude's. */
interface AdapterLaunchRow<Id extends string, Alias extends string> extends LaunchFacts<Id, Alias> {
  readonly resume: ResumeFacts & {
    readonly wrapperRefusal: string;
    readonly appRefusal: string;
    /** The word between `remi <subcommand>` and the session id that resumes it in a terminal. */
    readonly argument: string;
  };
}

/** Static launch facts, usable before the daemon has constructed its adapters. */
export type HarnessLaunchRow<Id extends string = string, Alias extends string = string> =
  | ClaudeLaunchRow<Alias>
  | AdapterLaunchRow<Id, Alias>;

const LEGACY_HOST_RESUME_REFUSAL =
  'remi: --resume is not sent to a remote host; put it after --: -- --resume <uuid>';

export const HARNESS_LAUNCH = [
  {
    id: 'claude',
    subcommand: 'claude',
    command: 'claude',
    label: 'Claude',
    configurableDefault: true,
    remoteRefusal: {
      held: 'That Claude session is already open in a live remi session on the host.',
    },
    resume: {
      hostRefusal: LEGACY_HOST_RESUME_REFUSAL,
      daemonForm: 'remi --daemon -- --resume <Claude-session-UUID>',
    },
  },
  {
    id: 'codex',
    subcommand: 'codex',
    command: 'codex',
    label: 'Codex',
    configurableDefault: true,
    remoteRefusal: {
      held: 'That Codex thread is already open in a live remi session on the host.',
      legacyWriter:
        "An older remi is running on the host and would erase the Codex session id from its sessions file, so a Codex session was not started. Update or stop that remi on the host, then try again; the host's remi log names it.",
      ambiguous:
        "That Codex thread cannot be resumed from here: the host's records of it are ambiguous.",
    },
    resume: {
      hostRefusal:
        'remi: --resume is not sent to a remote host; for Codex put the resume after --: remi codex --host <host> -- resume <thread id>',
      daemonForm: 'remi codex --daemon -- resume <thread id>',
      wrapperRefusal:
        "--resume is remi's flag for Claude sessions; resume a Codex thread with `remi codex resume <thread id>` (`remi --sessions` lists the ids).",
      argument: 'resume',
      appRefusal:
        "Resuming a session from the app is not supported for Codex yet. Run 'remi codex resume <thread id>' from a terminal on the host machine ('remi --sessions' lists the ids).",
    },
  },
  {
    id: 'agy',
    subcommand: 'agy',
    command: 'agy',
    label: 'Antigravity',
    configurableDefault: true,
    remoteRefusal: {
      held: 'That Antigravity conversation is already open in a live remi session on the host.',
      legacyWriter:
        "An older remi is running on the host and would erase the Antigravity session id from its sessions file, so an Antigravity session was not started. Update or stop that remi on the host, then try again; the host's remi log names it.",
      ambiguous:
        "That Antigravity conversation cannot be resumed from here: the host's records of it are ambiguous.",
    },
    resume: {
      hostRefusal:
        'remi: --resume is not sent to a remote host; for Antigravity put -r after --: remi agy --host <host> -- -r <conversation id>',
      daemonForm: 'remi agy --daemon -- -r <conversation id>',
      wrapperRefusal:
        "--resume is remi's flag for Claude sessions; resume an Antigravity session with `remi agy -r <conversation id>` (`remi --sessions` lists the ids).",
      argument: '-r',
      appRefusal:
        "Resuming a session from the app is not supported for Antigravity yet. Run 'remi agy -r <conversation id>' from a terminal on the host machine ('remi --sessions' lists the ids).",
    },
  },
] as const satisfies readonly HarnessLaunchRow<HarnessId>[];

type LaunchRow = (typeof HARNESS_LAUNCH)[number];
export type LaunchHarnessId = LaunchRow['id'];
export type HarnessSubcommand = LaunchRow['subcommand'];
export type ConfiguredHarnessDefault = Extract<LaunchRow, { configurableDefault: true }>['id'];

/** The row of `id`, or undefined when `table` (this build's, by default) has none. */
export function launchRow(
  id: string,
  table: readonly HarnessLaunchRow[] = HARNESS_LAUNCH,
): HarnessLaunchRow | undefined {
  return table.find((row) => row.id === id);
}

export function isLaunchHarnessId(id: string): id is LaunchHarnessId {
  return launchRow(id) !== undefined;
}

/** The row of a harness named in the source, with its exact texts. */
export function exactLaunchRow<Id extends LaunchHarnessId>(id: Id): Extract<LaunchRow, { id: Id }> {
  return HARNESS_LAUNCH.find((row) => row.id === id) as Extract<LaunchRow, { id: Id }>;
}

export function harnessSubcommand<Row extends HarnessLaunchRow>(
  subcommand: string | undefined,
  table: readonly Row[],
): Row | undefined {
  return table.find((row) => row.subcommand === subcommand);
}

export function hostResumeRefusal(row: HarnessLaunchRow | undefined): string {
  return row?.resume.hostRefusal ?? LEGACY_HOST_RESUME_REFUSAL;
}

export function noAdapterRefusal(id: string, remote = false): string {
  return remote
    ? `This remi has no ${id} adapter; the request was not started.`
    : `This build has no ${id} adapter.`;
}

export type RemoteArgsResult =
  | {
      readonly ok: true;
      readonly args: readonly string[];
      /**
       * The id a `resume` names, lowercased: a Codex thread (`resume <uuid>`) or a Claude session
       * (`--resume <uuid>`); null or absent when the request resumes none.
       */
      readonly resumeThreadId?: string | null;
    }
  | { readonly ok: false; readonly error: string };

/** A request's arguments after the allowlist passed them: what the launch check looks at. */
export interface CheckedRemoteArgs {
  readonly args: readonly string[];
  readonly resumeThreadId: string | null;
}

/**
 * Why a launch cannot happen right now (#1179 review, G8). `client` is what the requester is
 * told: what is refused and the next step, never a host path or a pid. `detail` is the whole
 * reason, for the host's own log.
 */
export interface LaunchRefusal {
  readonly client: string;
  readonly detail: string;
}

/** The session a successful create started, as far as the hub knows it: what a notice may name. */
export interface StartedSession {
  readonly sessionId: string;
  readonly port: number;
}

export interface HarnessSpec {
  readonly listSessionChoices?: import('./types.ts').ListSessionChoices;
  /** The executable a session of this harness runs; availability is that it resolves on PATH. */
  readonly command: string;
  /**
   * The default-deny allowlist for a request's `args` (`create_session_request`).
   * Total: any input that is not an array of allowed strings is a refusal, never a throw.
   */
  readonly validateRemoteArgs: (args: unknown) => RemoteArgsResult;
  /**
   * Why a session of this harness cannot start right now (the older-daemon gate, a thread a live
   * session already holds), or null. It sees the arguments the allowlist passed.
   */
  readonly launchRefusal?: (checked: CheckedRemoteArgs) => LaunchRefusal | null;
  /**
   * What a successful create does not tell the client (#1179): this harness is started with no
   * terminal and may stop at a prompt only a terminal can answer, which the daemon cannot see. Built
   * from the session the spawn returned, so it can name `remi attach` exactly (G11), and sent as the
   * response's `notice`: the first line says the condition, any later line what to do about it. Absent
   * for a harness with no such prompt.
   */
  readonly headlessNotice?: (session: StartedSession) => string;
}

/**
 * The path of `command` on the PATH this process has NOW, or null. `Bun.which`
 * reads the PATH the process started with and ignores a later change to
 * `process.env.PATH` (checked on Bun 1.3.11 and 1.4.2), and every daemon
 * changes it at boot (`resolveShellPath`), so the PATH is passed explicitly.
 */
function whichOnCurrentPath(command: string): string | null {
  return Bun.which(command, { PATH: process.env['PATH'] ?? '' });
}

export class HarnessRegistry {
  constructor(private readonly specs: Readonly<Partial<Record<HarnessId, HarnessSpec>>>) {}

  /** The spec of a harness this build has an adapter for, or undefined. */
  get(id: HarnessId): HarnessSpec | undefined {
    return this.specs[id];
  }

  /** Every harness with an adapter whose command resolves, in the order `HARNESS_IDS` names them. */
  available(): HarnessId[] {
    return HARNESS_IDS.filter((id) => {
      const spec = this.specs[id];
      return spec !== undefined && whichOnCurrentPath(spec.command) !== null;
    });
  }
}
