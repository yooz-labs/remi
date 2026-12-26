/**
 * sharedEvents handler for spawning a new daemon:
 *   onCreateSessionRequest, find a free port, spawn a child remi daemon
 *     with the parent's flags, and acknowledge with its session id + port.
 *   startSession, the same without the acknowledgment: it says how the start
 *     went and sends nothing, so a resume through a hub (#1129) starts its
 *     child through the one path that checks, reserves a port and spawns.
 *
 * One session per daemon is a hard invariant, so "create session" always
 * means "spawn a new daemon process". The in-flight `spawningPorts` set
 * is shared with the parent cli.ts (written by this handler, read by the
 * daemon-mode startup path). A per-instance selection queue makes this
 * handler's live-port snapshot, async probe and reservation atomic for
 * concurrent callers (#1213); it releases before workspace preparation or
 * spawn and does not coordinate with another process binding after the probe.
 */

import {
  DEFAULT_HARNESS,
  createCreateSessionResponse,
  createSessionChoicesResponse,
  errorToString,
  escapeUnsafeText,
  isHarnessId,
} from '@remi/shared';
import type {
  HarnessId,
  SessionChoiceSelection,
  SessionChoicesRequestMessage,
  SessionProfileRef,
  SessionWorkspace,
  UUID,
} from '@remi/shared';
import { noAdapterRefusal } from '../../harness/registry.ts';

import type { HarnessRegistry, StartedSession } from '../../harness/registry.ts';
import type { Profiles } from '../../profiles/profile-config.ts';
import { type ReadSessionChoices, selectionIsListed } from '../../profiles/session-choices.ts';
import type { ProfilePolicySnapshot, ProfileSidecar } from '../../profiles/session-owner.ts';
import { deviceDefault, isProfileHidden, isProfileSelectable } from '../../profiles/visibility.ts';
import type {
  CreateSessionExtra,
  SessionChoiceAuthority,
} from '../../server/client-message-events.ts';
import type { SessionRegistryFile } from '../../session/index.ts';
import { findAvailableTcpPort as defaultFindAvailableTcpPort } from '../../session/port-utils.ts';
import {
  type ParsedWorkspace,
  parseWorkspaceRequest,
  prepareWorkspace,
} from '../../workspace/worktree.ts';
import {
  type DelegatedSpawn,
  DelegationStoppedError,
  ProfileRefusedError,
  spawnRemiDaemon as defaultSpawnRemiDaemon,
} from '../daemon-manager.ts';
import { log, logError } from '../logger.ts';
import { normalizeProjectPath, resolveRequestedSessionDirectory } from '../path-resolver.ts';
import type { SendToConnection } from './trivial-events.ts';

export interface SpawnResult {
  readonly sessionId: string;
  readonly port: number;
  readonly pid: number;
}

/**
 * How starting a child session daemon went (#1129). A refusal's `error` is the text the requester
 * reads: short and free of the host's paths and pids, which only the log gets.
 */
export type StartSessionOutcome =
  | {
      readonly ok: true;
      readonly sessionId: UUID;
      readonly port: number;
      /** What a success does not say, one line each (see `CreateSessionResponseMessage.notice`). */
      readonly notice?: string;
      readonly workspace?: SessionWorkspace;
      readonly profile?: SessionProfileRef;
    }
  | { readonly ok: false; readonly error: string; readonly code?: 'CHOICE_UNAVAILABLE' };

/** Starts a child session daemon for a directory and request, and says how it went. */
export type StartChildSession = (
  directory: string | undefined,
  extra?: CreateSessionExtra,
  policy?: ProfilePolicySnapshot,
  delegated?: DelegatedSpawn,
  allowed?: SessionChoiceAuthority,
) => Promise<StartSessionOutcome>;

/** What a requester is told when the child could not be started: the cause is in the host's log (G8). */
const START_FAILED_TEXT =
  "The session could not be started on the host; the host's remi log has the reason.";
const INVALID_DIRECTORY_TEXT = 'Invalid directory; the request was not started.';
const RESUME_INTO_WORKTREE_TEXT =
  'A resumed session cannot start in a new worktree; the request was not started.';

/**
 * Whether the validated arguments resume a session (Claude's `--resume`/`-r`, Codex's `resume`,
 * or Antigravity's `--conversation`/`--resume`/`-r`).
 * A resume belongs to the directory it ran in; sending it into a new worktree would start it
 * somewhere it never was (#1270 review), so such a request is refused.
 */
function resumes(spawnArgs: readonly string[]): boolean {
  const at = spawnArgs.indexOf('--');
  if (at < 0) return false;
  return spawnArgs
    .slice(at + 1)
    .some(
      (a) =>
        a === '--resume' ||
        a === '-r' ||
        a === 'resume' ||
        a === '--conversation' ||
        a.startsWith('--resume=') ||
        a.startsWith('--conversation='),
    );
}

const DIRECTORY_MISMATCH_TEXT =
  'The directory and the workspace repository differ; the request was not started.';

/**
 * The workspace a create request names (#1236, ADR 0036), checked as text before a port is probed:
 * none, a refusal, or the parsed workspace. A request with a workspace may leave `directory` empty
 * or set it to the same place; one that names another directory is refused, so it is never
 * ambiguous where the session runs.
 */
function checkWorkspaceRequest(
  directory: string | undefined,
  extra: CreateSessionExtra | undefined,
): { ok: true; workspace?: ParsedWorkspace } | { ok: false; error: string } {
  if (extra?.workspace === undefined) return { ok: true };
  const parsed = parseWorkspaceRequest(extra.workspace);
  if (!parsed.ok) return parsed;
  const named = directory?.trim() ?? '';
  if (named !== '' && normalizeProjectPath(named) !== parsed.workspace.repository) {
    return { ok: false, error: DIRECTORY_MISMATCH_TEXT };
  }
  return { ok: true, workspace: parsed.workspace };
}

/**
 * Why a requested directory is refused, or null (#1179 review, G7). The directory reaches the
 * child as the value of `--dir`: one that starts with a hyphen is left unconsumed by the child's
 * parser and read as a flag (`--no-auth`), one with a NUL cannot be an argument at all, and one with
 * a terminal escape sequence would reach the owner's terminal through the log. The
 * wire carries whatever JSON the peer sent, so a value that is not a string is refused too, not
 * left to throw. No directory, an empty one and white space all mean home. The refusal names no
 * part of the value. It covers every create request, Claude's included: no real client sends such
 * a value, so nothing a person does changes.
 */
export function directoryRefusal(directory: unknown): string | null {
  if (directory === undefined) return null;
  if (typeof directory !== 'string') return INVALID_DIRECTORY_TEXT;
  if (directory.trim().startsWith('-')) return INVALID_DIRECTORY_TEXT;
  // Any C0 control (NUL, tab, newline, carriage return, escape) or C1 control (U+0080 to U+009F,
  // which includes the single-character CSI) or DEL. Bidi and zero-width characters are allowed in
  // a path, so they are written out wherever the directory is logged.
  for (const ch of directory) {
    const c = ch.codePointAt(0) as number;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return INVALID_DIRECTORY_TEXT;
  }
  return null;
}

/**
 * What a create request may ask of a harness, checked before a port is probed or anything is
 * spawned (#1179): the harness must be one this build has an adapter for whose command resolves
 * on PATH, its `args` must pass that harness's remote allowlist, and nothing may stand in the way
 * of a launch (the older-daemon gate, for Codex). On success, the arguments to append to the
 * child's command line: `--harness <id>` and then `-- <args>`, last, so no remote argument can be
 * read as a remi flag (`--no-auth`). An omitted wire harness explicitly selects Claude so
 * the child CLI configuration cannot change the legacy/native request meaning. `noticeFor` builds what a success
 * does not say for a harness that may stop at a prompt nobody can answer headless, once the spawn
 * has said which session and port it started. A refusal's `error` is for the client; its `detail`,
 * when there is one, is the host-local reason only the log gets.
 */
export function checkHarnessRequest(
  registry: HarnessRegistry,
  extra: CreateSessionExtra | undefined,
):
  | {
      ok: true;
      spawnArgs: string[];
      resumeId: string | null;
      noticeFor?: (session: StartedSession) => string;
    }
  | { ok: false; error: string; detail?: string } {
  const { harness, args } = extra ?? {};
  if (harness === undefined && args === undefined) {
    return { ok: true, spawnArgs: ['--harness', DEFAULT_HARNESS], resumeId: null };
  }

  if (harness !== undefined && !isHarnessId(harness)) {
    return { ok: false, error: 'Unknown harness; the request was not started.' };
  }
  const id = harness ?? DEFAULT_HARNESS;
  const spec = registry.get(id);
  if (spec === undefined) {
    return { ok: false, error: noAdapterRefusal(id, true) };
  }
  // A request that names no harness keeps Claude's old behavior, a spawn that fails inside the
  // child if there is no `claude`; one that names a harness is held to what is installed.
  if (harness !== undefined && !registry.available().includes(id)) {
    return {
      ok: false,
      error: `${id} is not available on this machine (no ${spec.command} on the daemon's PATH); nothing was started.`,
    };
  }
  const checked = spec.validateRemoteArgs(args ?? []);
  if (!checked.ok) return { ok: false, error: checked.error };
  // Every request that reaches here has a harness or arguments, a Claude resume with no harness
  // named included: a resume of a session a live one holds must be refused whichever way it is asked.
  const refusal =
    spec.launchRefusal?.({
      args: checked.args,
      resumeThreadId: checked.resumeThreadId ?? null,
    }) ?? null;
  if (refusal !== null) return { ok: false, error: refusal.client, detail: refusal.detail };
  return {
    ok: true,
    spawnArgs: ['--harness', id, ...(checked.args.length > 0 ? ['--', ...checked.args] : [])],
    resumeId: checked.resumeThreadId?.toLowerCase() ?? null,
    ...(spec.headlessNotice !== undefined && { noticeFor: spec.headlessNotice }),
  };
}

/** The harness's notice and the workspace's, one per line; none when neither has one. */
function joinNotices(...notices: readonly (string | undefined)[]): string | undefined {
  const present = notices.filter((n): n is string => n !== undefined);
  return present.length > 0 ? present.join('\n') : undefined;
}

export interface CreateSessionHandlerDeps {
  /** The harnesses a request may name, and what each allows (`cli.ts` builds it). */
  harnesses: HarnessRegistry;
  choices?: ReadSessionChoices;
  liveSessionsRegistry: SessionRegistryFile;
  /** In-flight spawn ports; shared with cli.ts daemon-mode startup. */
  spawningPorts: Set<number>;
  /** Range start for port probing (from remiConfig.daemon.base_port). */
  basePort: number;
  portRange: number;
  /**
   * The host the spawned child will listen on -- the hub forwards its own
   * `--bind` to every child, so this is the hub's bind host. The port probe
   * must use it: probing a different host reports "free" for a port the child
   * then fails to bind (#880).
   */
  bindHost: string;
  /**
   * CLI flags inherited by the spawned child so it has matching config.
   * Getter so the caller can populate the array after handler construction.
   */
  inheritedArgs: () => readonly string[];
  /**
   * Remote profile policy (#1749): the strict configuration and the sidecar, read once per request,
   * and the owner of a resumed id. Required with no default, so a composition root that forgets
   * one fails to compile instead of failing open.
   */
  profiles: () => Profiles;
  sidecar: () => ProfileSidecar;
  remiProfileEnv?: string | undefined;
  resumeOwner: (
    harness: HarnessId,
    resumeId: string,
    sidecar: ProfileSidecar,
    profiles: Profiles,
  ) => { record: boolean; profile?: string | undefined; hidden?: boolean } | null;
  send: SendToConnection;
  /** Best-effort history, installed only in hub mode (#1284); successful spawns only. */
  rememberRepository?: (directory: string, repository?: string) => Promise<void>;
  /** Injectable for tests; defaults to the real port probe. */
  findAvailableTcpPort?: typeof defaultFindAvailableTcpPort;
  /** Injectable for tests; defaults to the real daemon spawner. */
  spawnDaemon?: (
    port: number,
    directory: string | undefined,
    extraArgs: string[],
    delegated?: DelegatedSpawn,
    selection?: SessionChoiceSelection,
    allowed?: () => boolean,
  ) => Promise<SpawnResult>;
}

export type CreateSessionHandlers = ReturnType<typeof createCreateSessionHandlers>;

export function createCreateSessionHandlers(deps: CreateSessionHandlerDeps) {
  const {
    harnesses,
    liveSessionsRegistry,
    spawningPorts,
    basePort,
    portRange,
    bindHost,
    inheritedArgs,
    send,
    findAvailableTcpPort = defaultFindAvailableTcpPort,
    spawnDaemon = (port, directory, extraArgs, delegated, selection, allowed) =>
      defaultSpawnRemiDaemon(port, directory, extraArgs, undefined, delegated, selection, allowed),
  } = deps;

  // Only serialize the snapshot/probe/reserve step. Child preparation and startup can take much
  // longer, and must be allowed to proceed concurrently once each port is reserved.
  let portSelectionTail: Promise<void> = Promise.resolve();
  const reserveChildPort = async (
    allowed?: SessionChoiceAuthority,
  ): Promise<number | null | undefined> => {
    let releaseSelection!: () => void;
    const previousSelection = portSelectionTail;
    portSelectionTail = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    await previousSelection;
    try {
      if (allowed && !(await allowed.wait())) return undefined;
      // Take this snapshot only after the previous caller reserved its candidate.
      const liveUsed = new Set([
        ...liveSessionsRegistry.listLive().map((entry) => entry.wsPort),
        ...spawningPorts,
        basePort,
      ]);
      const freePort = await findAvailableTcpPort(basePort, portRange, liveUsed, bindHost);
      if (allowed && !(await allowed.wait())) return undefined;
      if (freePort !== null) spawningPorts.add(freePort);
      return freePort;
    } finally {
      releaseSelection();
    }
  };

  /**
   * Check a request, reserve a port, make the worktree it names and spawn the child daemon. Sends
   * nothing: the caller answers its requester with the outcome (`onCreateSessionRequest`, or a
   * resume through a hub, #1129). Never throws: a failure is a refusal with the generic text, and
   * the host's log has the cause.
   */
  /**
   * `delegated` is the hub's own launch descriptor for interactive subagents (M1): it adds the
   * private IPC channel, and only the hub's subagent code passes it. A public create or resume
   * request reaches this function without it, so it can never produce a delegated launch.
   */
  const startSession: StartChildSession = async (directory, extra, policy, delegated, allowed) => {
    // A worktree made for this request, so a failed spawn can say where it was left.
    let made: SessionWorkspace | undefined;
    try {
      // The trust boundary (#1179): refuse before a port is chosen or anything is spawned.
      // The client gets a short text; the host's log gets the reason, escaped (the arguments in
      // it came off the wire).
      const badDirectory = directoryRefusal(directory);
      if (badDirectory !== null) {
        log('Session start refused: the directory is not acceptable; nothing spawned');
        return { ok: false, error: badDirectory };
      }
      const workspaceRequest = checkWorkspaceRequest(directory, extra);
      if (!workspaceRequest.ok) {
        log('Session start refused: the workspace is not acceptable; nothing spawned');
        return { ok: false, error: workspaceRequest.error };
      }
      const request = checkHarnessRequest(harnesses, extra);
      if (!request.ok) {
        log(
          `Session start refused: ${escapeUnsafeText(request.detail ?? request.error)}; nothing spawned`,
        );
        return { ok: false, error: request.error };
      }
      const profiles = policy?.profiles ?? deps.profiles();
      const sidecar = policy?.sidecar ?? deps.sidecar();
      const owner =
        request.resumeId === null
          ? null
          : deps.resumeOwner(
              isHarnessId(extra?.harness) ? extra.harness : DEFAULT_HARNESS,
              request.resumeId,
              sidecar,
              profiles,
            );
      if ('error' in profiles && owner === null)
        return {
          ok: false,
          error:
            "This machine's profile settings have an error. Run remi profile ls on the machine.",
        };
      const explicit = extra?.profile;
      let chosen: string;
      if (owner !== null) {
        if (owner.hidden)
          return { ok: false, error: 'That session was not found on this machine.' };
        chosen = owner.profile ?? 'default';
        if (isProfileHidden(chosen, profiles))
          return { ok: false, error: 'That session was not found on this machine.' };
        if (
          chosen !== 'default' &&
          'entries' in profiles &&
          profiles.entries[chosen] &&
          !isProfileSelectable(chosen, profiles)
        )
          return {
            ok: false,
            error: `This session's profile ${chosen} does not accept sessions from your devices. Resume it on that machine with remi --resume, or add remote_selectable = true to [profiles.${chosen}] in config.toml there.`,
          };
        if (explicit !== undefined && explicit !== chosen)
          return {
            ok: false,
            error: 'This session belongs to another profile; resume it without choosing a profile.',
          };
      } else if (explicit !== undefined) {
        if (
          typeof explicit !== 'string' ||
          isProfileHidden(explicit, profiles) ||
          (explicit !== 'default' &&
            ('error' in profiles || !Object.hasOwn(profiles.entries, explicit)))
        )
          return {
            ok: false,
            error:
              'This profile is not available for new sessions from your devices. Run remi profile ls on the machine.',
          };
        chosen = explicit;
        if (!isProfileSelectable(chosen, profiles))
          return {
            ok: false,
            error: `Profile ${chosen} does not accept sessions from your devices. To allow them, add remote_selectable = true to [profiles.${chosen}] in config.toml on that machine.`,
          };
      } else {
        const directoryForProfile =
          workspaceRequest.workspace?.repository ?? resolveRequestedSessionDirectory(directory);
        const resolved = deviceDefault(directoryForProfile, profiles, deps.remiProfileEnv);
        if ('error' in resolved)
          return {
            ok: false,
            error:
              "This machine's profile settings have an error. Run remi profile ls on the machine.",
          };
        chosen = resolved.id;
        if (isProfileHidden(chosen, profiles))
          return {
            ok: false,
            error:
              'New sessions in this folder use a profile that does not accept sessions from your devices.',
          };
        if (!isProfileSelectable(chosen, profiles))
          return {
            ok: false,
            error: `New sessions in this folder use profile ${chosen}, which does not accept sessions from your devices. To allow them, add remote_selectable = true to [profiles.${chosen}] in config.toml on that machine.`,
          };
      }
      const configured = 'entries' in profiles ? profiles.entries[chosen] : undefined;
      const harness = isHarnessId(extra?.harness) ? extra.harness : DEFAULT_HARNESS;
      if (
        chosen !== 'default' &&
        configured &&
        !Object.entries(configured).some(([key, value]) => key === harness && Boolean(value))
      )
        return { ok: false, error: 'This profile does not configure that harness.' };
      // M1: a delegated launch's policy was resolved without a profile's arguments or environment,
      // so it runs only on the built-in default profile; anything else is refused before a port.
      // A delegated worker's worktree is made by the hub's pinned-checkout path, so a delegated
      // launch never carries a workspace request of its own.
      if (delegated !== undefined && workspaceRequest.workspace !== undefined) {
        log('Session start refused: a delegated launch with a workspace request; nothing spawned');
        return { ok: false, error: START_FAILED_TEXT };
      }
      if (delegated !== undefined && (chosen !== 'default' || configured !== undefined)) {
        log(
          'Session start refused: a delegated launch needs the built-in default profile; nothing spawned',
        );
        return {
          ok: false,
          error: `Interactive subagents run only on the built-in default profile; this folder uses profile ${chosen}.`,
        };
      }
      if (
        workspaceRequest.workspace?.worktree !== undefined &&
        (request.resumeId !== null || resumes(request.spawnArgs))
      ) {
        log('Session start refused: a resume into a new worktree; nothing spawned');
        return { ok: false, error: RESUME_INTO_WORKTREE_TEXT };
      }

      const { model, effort } = extra ?? {};
      const selection = model !== undefined || effort !== undefined ? { model, effort } : undefined;
      if (
        selection &&
        (!deps.choices ||
          delegated !== undefined ||
          request.resumeId !== null ||
          resumes(request.spawnArgs) ||
          !selectionIsListed(selection, await deps.choices(chosen, harness, profiles)))
      ) {
        return {
          ok: false,
          code: 'CHOICE_UNAVAILABLE',
          error: 'The requested model or effort is unavailable for this profile.',
        };
      }

      // Reserve before yielding to workspace preparation or child startup. The per-handler queue
      // keeps concurrent requests from selecting the same probed candidate (#1213).
      const freePort = await reserveChildPort(allowed);
      if (freePort === undefined) return { ok: false, error: START_FAILED_TEXT };
      if (freePort === null) {
        const rangeEnd = basePort + portRange - 1;
        return {
          ok: false,
          error: `All ports in range ${basePort}-${rangeEnd} are in use.`,
        };
      }

      try {
        // The worktree is made only once a port is held, so a request that cannot start makes
        // none (#1236). The port stays reserved while git runs.
        if (allowed && !(await allowed.wait())) return { ok: false, error: START_FAILED_TEXT };
        let workspace: SessionWorkspace | undefined;
        let workspaceNotice: string | undefined;
        if (workspaceRequest.workspace !== undefined) {
          const prepared = await prepareWorkspace(workspaceRequest.workspace);
          if (!prepared.ok) {
            log(`Session start refused: ${prepared.detail}; nothing spawned`);
            return { ok: false, error: prepared.error };
          }
          workspace = prepared.workspace;
          if (workspace.worktree !== undefined) made = workspace;
          if (prepared.notice !== undefined) {
            workspaceNotice = prepared.notice;
            log(`Workspace made with a warning: ${prepared.detail ?? ''}`);
          }
        }
        // #1025: no/empty/whitespace directory means "home", never the
        // hub's own cwd (an accident of where `remi serve` was started);
        // see resolveRequestedSessionDirectory for the full rationale.
        const resolvedDirectory =
          workspace?.directory ?? resolveRequestedSessionDirectory(directory);
        log(
          `Spawning new daemon on port ${freePort} for directory ${escapeUnsafeText(resolvedDirectory)}`,
        );
        const profile = owner?.record
          ? undefined
          : owner
            ? owner.profile
            : 'entries' in profiles && Object.keys(profiles.entries).length > 0
              ? chosen
              : undefined;
        if (allowed && !(await allowed.wait())) return { ok: false, error: START_FAILED_TEXT };
        const launchOptions: [
          delegated?: DelegatedSpawn | undefined,
          selection?: SessionChoiceSelection,
          allowed?: (() => boolean) | undefined,
        ] = selection ? [undefined, selection, allowed?.current] : delegated ? [delegated] : [];
        const result = await spawnDaemon(
          freePort,
          resolvedDirectory,
          [
            ...inheritedArgs(),
            ...(profile === undefined ? [] : ['--remi-profile', profile]),
            ...request.spawnArgs,
          ],
          ...launchOptions,
        );
        try {
          await deps.rememberRepository?.(resolvedDirectory, workspace?.repository);
        } catch {
          // History is a convenience: a write failure must not report a real child as failed.
          logError('[RecentRepositories] could not remember the started session repository');
        }
        const notice = joinNotices(
          request.noticeFor?.({ sessionId: result.sessionId, port: result.port }),
          workspaceNotice,
        );
        log(
          `New daemon spawned: port=${result.port}, session=${result.sessionId}, pid=${result.pid}`,
        );
        return {
          ok: true,
          sessionId: result.sessionId as UUID,
          port: result.port,
          ...(notice !== undefined && { notice }),
          ...(workspace !== undefined && { workspace }),
          ...(configured !== undefined && {
            profile: { id: chosen, label: configured.label, state: 'current' as const },
          }),
        };
      } finally {
        spawningPorts.delete(freePort);
      }
    } catch (err) {
      // The failure is the host's business: it can hold a path, a pid or a log file name. The
      // requester is told only that the session did not start (G8).
      logError(
        `Failed to spawn daemon: ${escapeUnsafeText(errorToString(err))}${
          made === undefined
            ? ''
            : `; the worktree it was made for stays at ${escapeUnsafeText(made.directory)} (nothing deletes a worktree, #1236)`
        }`,
      );
      if (err instanceof DelegationStoppedError) {
        log('Session start refused at the spawn: the delegation is no longer authorized');
        return { ok: false, error: err.message };
      }
      return {
        ok: false,
        error:
          err instanceof ProfileRefusedError
            ? "The session's profile could not start. Run remi profile ls on the machine."
            : START_FAILED_TEXT,
      };
    }
  };

  const readChoices = deps.choices;
  return {
    startSession,
    ...(readChoices && {
      onSessionChoicesRequest: async (
        connectionId: UUID,
        request: SessionChoicesRequestMessage,
        allowed: SessionChoiceAuthority,
      ): Promise<void> => {
        const observation = await readChoices(request.profileId, request.harness);
        if (await allowed.wait())
          send(connectionId, createSessionChoicesResponse(request, observation));
      },
      noteChoiceProfileCheck: readChoices.noteProfileCheck,
    }),
    onCreateSessionRequest: async (
      connectionId: UUID,
      directory: string | undefined,
      requestId: UUID,
      extra?: CreateSessionExtra,
      allowed?: SessionChoiceAuthority,
    ): Promise<void> => {
      log(`Create session request from ${connectionId}, spawning new daemon`);
      const outcome = await startSession(directory, extra, undefined, undefined, allowed);
      if (allowed && !(await allowed.wait())) return;
      send(
        connectionId,
        outcome.ok
          ? createCreateSessionResponse(
              true,
              requestId,
              outcome.sessionId,
              undefined,
              outcome.port,
              outcome.notice,
              outcome.workspace,
              outcome.profile,
            )
          : outcome.code === undefined
            ? createCreateSessionResponse(false, requestId, undefined, outcome.error)
            : createCreateSessionResponse(
                false,
                requestId,
                undefined,
                outcome.error,
                undefined,
                undefined,
                undefined,
                undefined,
                outcome.code,
              ),
      );
    },
  };
}
