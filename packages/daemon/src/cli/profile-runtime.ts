import * as path from 'node:path';
import { type UUID, errorToString } from '@remi/shared';
import type { RemiConfig } from '../config/config.ts';
import { CONFIG_PATH } from '../config/index.ts';
import type { CodexUsageSink, RegisteredHarnessSession } from '../harness/types.ts';
import type { NotificationDispatcher } from '../notifications/notification-dispatcher.ts';
import { deliverProfileUsageWarning } from '../notifications/profile-usage-warning.ts';
import type { SecurePushRuntime } from '../notifications/secure-push-contexts.ts';
import { ClaudeLimitWait } from '../profiles/claude-limit-wait.ts';
import { configWarnings } from '../profiles/config-warnings.ts';
import { currentProfilesStrict } from '../profiles/current-profiles.ts';
import { checkLogin } from '../profiles/login-check.ts';
import {
  type Profile,
  type Profiles,
  profileCheckTimeoutSeconds,
} from '../profiles/profile-config.ts';
import { profileLaunchEnvironment } from '../profiles/profile-env.ts';
import { resolveProfile } from '../profiles/resolve-profile.ts';
import { resumeProfile as validateResumeProfile } from '../profiles/resume-profile.ts';
import { readProfileSidecar, sessionProfileOwner } from '../profiles/session-owner.ts';
import type { ProfileSidecar } from '../profiles/session-owner.ts';
import { ClaudeSessionUsage, readProfileLimitWait } from '../profiles/session-usage.ts';
import { UsageHomeSymlinkError, usageFingerprint, usageKey } from '../profiles/usage-key.ts';
import {
  type RefreshOwner,
  UsageRefreshMailbox,
  refreshNonce,
} from '../profiles/usage-refresh-mailbox.ts';
import {
  type RefreshCandidate,
  UsageRefresh,
  createRefreshDiscoveryPolicy,
} from '../profiles/usage-refresh.ts';
import { UsageStore } from '../profiles/usage-store.ts';
import { isProfileHidden } from '../profiles/visibility.ts';
import { SessionStore, type StoredSession, claudeChildLooksAlive } from '../session/index.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import { SessionProfilesFile } from '../session/session-profiles-file.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import type { StoredSession as StoredSessionType } from '../session/session-store.ts';
import type { SessionStore as SessionStoreType } from '../session/session-store.ts';
import type { TerminalCaptureHost } from '../terminal/capture-host.ts';
import type { ParsedArgs } from './arg-parser.ts';
import { PROFILE_REFUSED_EXIT_CODE } from './daemon-manager.ts';
import { isSessionLaunch } from './launch-harness.ts';
import { log, logError } from './logger.ts';
import { detectGitInfo } from './startup-env.ts';
import type { RemiStatus } from './status-writer.ts';

interface SelectLaunchProfileDeps {
  readonly AGY_RESUME_ONLY: string;
  readonly CLAUDE_RESUME_ONLY: string;
  readonly claudeArgs: string[];
  readonly cliDaemonMode: boolean;
  readonly cliResume: string | true | undefined;
  readonly explicitHarness: 'codex' | 'claude' | 'agy' | 'opencode' | undefined;
  readonly harnessId: 'codex' | 'claude' | 'agy' | 'opencode';
  readonly hasConfiguredProfiles: boolean;
  readonly parsedArgs: ParsedArgs;
  readonly REMI_DIR: string;
  readonly remiConfig: RemiConfig;
  readonly remiProfileEnv: string | undefined;
  readonly resumeRecord: StoredSessionType | null;
  readonly serveMode: boolean;
  readonly updateRemiStatus: (patch: Partial<RemiStatus>) => void;
  readonly validateAgyArgs: (
    args: readonly string[],
  ) =>
    | { readonly ok: true; readonly resumeConversationId: string | null }
    | { readonly ok: false; readonly error: string };
  readonly validateCodexArgs: (
    args: readonly string[],
  ) =>
    | { readonly ok: true; readonly resumeThreadId: string | null }
    | { readonly ok: false; readonly error: string };
}

export async function selectLaunchProfile(deps: SelectLaunchProfileDeps) {
  const {
    AGY_RESUME_ONLY,
    CLAUDE_RESUME_ONLY,
    claudeArgs,
    cliDaemonMode,
    cliResume,
    explicitHarness,
    hasConfiguredProfiles,
    parsedArgs,
    REMI_DIR,
    remiConfig,
    remiProfileEnv,
    serveMode,
    updateRemiStatus,
    validateAgyArgs,
    validateCodexArgs,
  } = deps;
  let harnessId = deps.harnessId;
  let resumeRecord = deps.resumeRecord;
  let selectedProfile: Profile | undefined;
  let launchEnvironment: Record<string, string | undefined> | undefined;
  let profileMetadata: Pick<StoredSession, 'profile' | 'profileSnapshot'> | undefined;
  if (isSessionLaunch(parsedArgs) && !serveMode) {
    function refuseProfile(message: string): never {
      console.error(message);
      log(message);
      process.exit(cliDaemonMode ? PROFILE_REFUSED_EXIT_CODE : 1);
    }
    if (!resumeRecord && harnessId === 'claude') {
      const args = cliDaemonMode ? parsedArgs.explicitArgs : claudeArgs;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const id =
          arg === '--resume' || arg === '-r'
            ? args[i + 1]
            : arg?.startsWith('--resume=')
              ? arg.slice(9)
              : undefined;
        if (id && uuid.test(id)) {
          try {
            resumeRecord = new SessionStore().findResumableByClaudeSessionId(id.toLowerCase());
          } catch (error) {
            if (hasConfiguredProfiles) refuseProfile(errorToString(error));
            log(`Could not read resume records: ${errorToString(error)}`);
          }
          break;
        }
      }
    }
    if (!resumeRecord && harnessId === 'codex') {
      const args = validateCodexArgs(
        cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.passthroughArgs,
      );
      if (args.ok && args.resumeThreadId) {
        try {
          resumeRecord =
            new SessionStore()
              .list()
              .find(
                (s) =>
                  s.harness === 'codex' &&
                  s.harnessSessionId?.toLowerCase() === args.resumeThreadId,
              ) ?? null;
        } catch (error) {
          if (hasConfiguredProfiles) refuseProfile(errorToString(error));
          log(`Could not read resume records: ${errorToString(error)}`);
        }
      }
    }
    if (!resumeRecord && harnessId === 'agy') {
      const args = validateAgyArgs(cliDaemonMode ? parsedArgs.explicitArgs : parsedArgs.claudeArgs);
      if (args.ok && args.resumeConversationId) {
        try {
          resumeRecord =
            new SessionStore()
              .list()
              .find(
                (s) =>
                  s.harness === 'agy' &&
                  s.harnessSessionId?.toLowerCase() === args.resumeConversationId,
              ) ?? null;
        } catch (error) {
          if (hasConfiguredProfiles) refuseProfile(errorToString(error));
          log(`Could not read resume records: ${errorToString(error)}`);
        }
      }
    }
    let resumeProfile: string | undefined;
    if (resumeRecord) {
      const checked = validateResumeProfile(
        resumeRecord,
        remiConfig.profiles,
        new SessionProfilesFile(REMI_DIR),
      );
      if ('error' in checked) refuseProfile(checked.error);
      resumeProfile = checked.id;
      const recordedProfile = checked.id;
      if (
        (parsedArgs.remiProfile && parsedArgs.remiProfile !== recordedProfile) ||
        (!cliDaemonMode && remiProfileEnv && remiProfileEnv !== recordedProfile)
      )
        refuseProfile(
          `This session belongs to profile ${recordedProfile}. Resume it without --remi-profile, or with --remi-profile ${recordedProfile}.`,
        );
    }
    const resolution = resolveProfile({
      profiles: remiConfig.profiles,
      cwd: process.cwd(),
      ...(resumeRecord
        ? { flag: resumeProfile as string }
        : {
            ...(parsedArgs.remiProfile !== undefined && { flag: parsedArgs.remiProfile }),
            ...(remiProfileEnv !== undefined && { envValue: remiProfileEnv }),
          }),
    });
    if ('error' in resolution) refuseProfile(resolution.error);
    if (resolution.warning) {
      console.error(resolution.warning);
      log(resolution.warning);
    }
    if (resolution.id !== 'default') {
      if ('error' in remiConfig.profiles) refuseProfile(remiConfig.profiles.error);
      try {
        new SessionProfilesFile().assertReadable();
      } catch {
        refuseProfile(
          `Could not read ${path.join(REMI_DIR, 'session-profiles.json')}, which records session profiles; a profile session cannot start until it is repaired or moved aside.`,
        );
      }
      selectedProfile = remiConfig.profiles.entries[resolution.id];
      if (!selectedProfile) refuseProfile(`Unknown profile ${resolution.id}. Run remi profile ls.`);
      harnessId =
        cliResume !== undefined
          ? 'claude'
          : (explicitHarness ?? selectedProfile.harness ?? remiConfig.harness.default);
      if (harnessId === 'agy') refuseProfile(`Profile ${resolution.id} does not configure agy.`);
      if (harnessId !== 'claude' && harnessId !== 'codex')
        refuseProfile(`This build has no ${harnessId} adapter.`);
      const spec = selectedProfile[harnessId];
      if (!spec) refuseProfile(`Profile ${resolution.id} does not configure ${harnessId}.`);
      if (spec.expects !== 'subscription' && spec.expects !== 'api_key')
        refuseProfile(
          `Profile ${resolution.id} expects ${spec.expects}, which this build does not support.`,
        );
      try {
        launchEnvironment = profileLaunchEnvironment(process.env, resolution.id, selectedProfile);
      } catch (error) {
        refuseProfile(errorToString(error));
      }
      const status = await checkLogin({
        harness: harnessId,
        expects: spec.expects,
        env: launchEnvironment,
        cwd: process.cwd(),
        timeoutMs: profileCheckTimeoutSeconds(remiConfig.profiles) * 1000,
        log,
      });
      if (status.login === 'signed_out')
        refuseProfile(
          `Profile ${resolution.id} is not signed in to ${harnessId}. Run: remi profile login ${resolution.id} --harness ${harnessId}`,
        );
      if (status.login === 'not_own_login')
        refuseProfile(
          `This profile's login is not what will be used (${status.source ?? 'other'}).`,
        );
      if (status.login === 'unknown')
        refuseProfile(
          `Could not confirm the sign-in of profile ${resolution.id} (${status.reason ?? 'error'}). Run: remi profile ls`,
        );
      if (selectedProfile.claude) {
        for (const warning of configWarnings({
          claudeDir: selectedProfile.claude.dir,
          expects: selectedProfile.claude.expects,
          cwd: process.cwd(),
        })) {
          const message = `Profile warning: ${warning.source}: ${warning.key}`;
          console.error(message);
          log(message);
        }
      }
      profileMetadata = {
        profile: resolution.id,
        profileSnapshot: {
          revision: selectedProfile.revision,
          label: selectedProfile.label,
          ...(selectedProfile.claude && {
            claudeDir: selectedProfile.claude.dir,
            claudeExpects: selectedProfile.claude.expects,
          }),
          ...(selectedProfile.codex && {
            codexDir: selectedProfile.codex.dir,
            codexExpects: selectedProfile.codex.expects,
          }),
        },
      };
      updateRemiStatus({ profileLabel: selectedProfile.label });
      if (harnessId === 'claude') claudeArgs.unshift(...selectedProfile.args);
    } else if (cliResume !== undefined && (harnessId === 'codex' || harnessId === 'agy')) {
      console.error(harnessId === 'codex' ? CLAUDE_RESUME_ONLY : AGY_RESUME_ONLY);
      process.exit(2);
    }
  }

  // #1025: `gitInfo` above was computed from process.cwd() at module load,
  // before args were parsed — a hub-spawned child inherits the hub's cwd, so
  // that snapshot named the hub's repo/branch. The --resume/--recent/--dir
  // chdirs above (if any) have now settled process.cwd() on the real session
  // directory; refresh the status snapshot from it. `remi serve` never chdirs
  // here, so this is a no-op and the hub keeps reporting its own cwd.
  updateRemiStatus(detectGitInfo());
  return { selectedProfile, profileMetadata, launchEnvironment, harnessId };
}

export function createProfileSidecarReader({ REMI_DIR }: { readonly REMI_DIR: string }) {
  return () => readProfileSidecar(new SessionProfilesFile(REMI_DIR));
}

interface CreateProfileRuntimeDeps {
  readonly bindingStore: SessionBindingStore;
  readonly harnessId: 'codex' | 'claude' | 'agy' | 'opencode';
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly profileMetadata: Pick<StoredSessionType, 'profile' | 'profileSnapshot'> | undefined;
  readonly REMI_DIR: string;
  readonly remoteProfileSidecar: () => ProfileSidecar;
  readonly securePushRuntimes: Map<string, SecurePushRuntime>;
  readonly selectedProfile: Profile | undefined;
  readonly sessionNotifiers: Map<string, NotificationDispatcher>;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStoreType;
  readonly terminalCaptureHost: TerminalCaptureHost;
}

export function createProfileRuntime(deps: CreateProfileRuntimeDeps) {
  const {
    bindingStore,
    harnessId,
    harnessSessions,
    liveSessionsRegistry,
    profileMetadata,
    REMI_DIR,
    remoteProfileSidecar,
    securePushRuntimes,
    selectedProfile,
    sessionNotifiers,
    sessionRegistry,
    sessionStore,
    terminalCaptureHost,
  } = deps;

  const usageRefreshClosers = new Map<UUID, () => void>();
  function disposeUsageRefresh(sessionId: UUID): void {
    const close = usageRefreshClosers.get(sessionId);
    usageRefreshClosers.delete(sessionId);
    close?.();
  }

  // One daemon hosts one session, so the harness is a per-daemon singleton, built
  // once here and handed to the handler factories (epic #1161, phase 2). It is
  // built this late because launching a session (`createNewSession` ->
  // `harness.createSession`, phase 3) reads daemon-wide services declared above.
  // `hookServer`, `PORT`, the websocket port and `[prompts]` are read when a
  // session launches, not when the harness is built, so they are passed as
  // getters.
  const claudeUsageOwners = new Map<UUID, object>();
  let usageHomeSymlinkReported = false;
  let profileUsageStore: UsageStore | undefined;
  function getProfileUsageStore(): UsageStore {
    profileUsageStore ??= new UsageStore(REMI_DIR);
    return profileUsageStore;
  }
  const usageMailbox = new UsageRefreshMailbox(REMI_DIR);
  let profileUsageRefresh: UsageRefresh | undefined;
  function getProfileUsageRefresh(): UsageRefresh {
    profileUsageRefresh ??= new UsageRefresh(usageMailbox, getProfileUsageStore(), usageCandidates);
    return profileUsageRefresh;
  }

  function usageCandidates(profile: string): readonly RefreshCandidate[] {
    return (
      usageCandidateGroups(currentProfilesStrict(), logUsageFailure, profile).get(profile) ?? []
    );
  }

  function usageCandidateGroups(
    profiles: Profiles,
    onError: (error: unknown) => void,
    requested?: string,
  ): Map<string, RefreshCandidate[]> {
    const groups = new Map<string, RefreshCandidate[]>();
    if ('error' in profiles || (requested && isProfileHidden(requested, profiles))) return groups;
    const sidecar = remoteProfileSidecar();
    for (const live of liveSessionsRegistry.listLive()) {
      try {
        const harness = live.harness ?? 'claude';
        if (
          (harness !== 'codex' && harness !== 'claude') ||
          !live.notificationRuntime ||
          !claudeChildLooksAlive(live)
        )
          continue;
        const record = sessionStore.findByRemiSessionId(live.sessionId as UUID);
        if (!record || record.exitedAt !== null) continue;
        const owner = sessionProfileOwner(record, sidecar, profiles);
        if (owner.owner === 'hidden') continue;
        const profile = owner.owner === 'profile' ? owner.id : 'default';
        if (requested && requested !== profile) continue;
        const candidate = usageMailbox.candidate(live.sessionId, harness);
        const binding = harness === 'codex' ? record.harnessSessionId : record.claudeSessionId;
        if (
          !candidate ||
          candidate.owner.profile !== profile ||
          candidate.owner.harness !== harness ||
          candidate.owner.runtime !== live.notificationRuntime ||
          candidate.owner.binding !== binding
        )
          continue;
        const startedAt = Date.parse(live.startedAt);
        if (!Number.isFinite(startedAt)) continue;
        const group = groups.get(profile);
        const current = { ...candidate, startedAt };
        if (group) group.push(current);
        else groups.set(profile, [current]);
      } catch (error) {
        onError(error);
      }
    }
    return groups;
  }

  const refreshDiscoveryPolicy = createRefreshDiscoveryPolicy(CONFIG_PATH, currentProfilesStrict);

  function startUsageRefreshTick(
    id: UUID,
    session: RegisteredHarnessSession,
    runtime: string,
  ): void {
    let published: RefreshOwner | undefined;
    let publishedContext: object | undefined;
    const profile = profileMetadata?.profile ?? 'default';
    // Once selected, a Claude read stays on the process whose session writer keeps the auth fence.
    const readClaude = session.usage;
    const tick = (): void => {
      try {
        if (harnessSessions.get(id) !== session) {
          disposeUsageRefresh(id);
          return;
        }
        const billing = session.usage?.billing?.();
        const binding = bindingStore.getIdentity(id);
        const kind = binding?.harness;
        const context =
          kind === 'codex' && billing?.mode === 'subscription'
            ? billing
            : kind === 'claude' && selectedProfile?.claude?.expects !== 'api_key'
              ? readClaude
              : undefined;
        const managed = sessionRegistry.getSession(id);
        if (
          !context ||
          !managed ||
          !session.runtime.isRunning ||
          (kind !== 'codex' && kind !== 'claude') ||
          !binding?.harnessSessionId
        ) {
          if (published) usageMailbox.retire(published);
          published = undefined;
          publishedContext = undefined;
          return;
        }
        if (
          !published ||
          publishedContext !== context ||
          published.binding !== binding.harnessSessionId
        ) {
          published = {
            sessionId: id,
            runtime,
            binding: binding.harnessSessionId,
            epoch: refreshNonce(),
            profile,
            harness: kind,
          };
          publishedContext = context;
        }
        const owner = published;
        const current = (freshPolicy: boolean) => {
          if (
            published !== owner ||
            harnessSessions.get(id) !== session ||
            !session.runtime.isRunning ||
            securePushRuntimes.get(id)?.instance !== runtime ||
            (kind === 'codex' && session.usage?.billing?.() !== context)
          )
            return false;
          const live = liveSessionsRegistry.findBySessionId(id);
          if (live?.pid !== process.pid || live.notificationRuntime !== runtime) return false;
          const record = sessionStore.findByRemiSessionId(id);
          const binding = kind === 'codex' ? record?.harnessSessionId : record?.claudeSessionId;
          if (!record || record.exitedAt !== null || binding !== owner.binding) return false;
          const policy = freshPolicy ? currentProfilesStrict() : refreshDiscoveryPolicy();
          if ('error' in policy) return false;
          const currentOwner = sessionProfileOwner(record, remoteProfileSidecar(), policy);
          return (
            currentOwner.owner !== 'hidden' &&
            (currentOwner.owner === 'profile' ? currentOwner.id : 'default') === profile
          );
        };
        void getProfileUsageRefresh()
          .tick(owner, Date.parse(managed.lastActivityAt), current, (deadline, guard) =>
            kind === 'codex'
              ? (session.usage?.read(deadline, guard) ?? false)
              : (readClaude?.read(deadline, guard).then(() => guard()) ?? false),
          )
          .catch(logUsageFailure);
      } catch (error) {
        logUsageFailure(error);
      }
    };
    const timer = setInterval(tick, 1000);
    timer.unref();
    usageRefreshClosers.set(id, () => {
      clearInterval(timer);
      const owner = published;
      published = undefined;
      if (owner) {
        try {
          usageMailbox.retire(owner);
        } catch (error) {
          logUsageFailure(error);
        }
      }
    });
  }

  function currentProfileLimitWait(id: UUID, profile: string, binding: string) {
    if (!harnessSessions.get(id)?.runtime.isRunning) return;
    try {
      return readProfileLimitWait(REMI_DIR, id, profile, binding);
    } catch {
      return;
    }
  }

  function pushProfileUsageWarning(id: UUID, source: 'claude' | 'codex'): void {
    const dispatcher = sessionNotifiers.get(id);
    if (!dispatcher) return;
    void deliverProfileUsageWarning(profileMetadata?.profile ?? 'default', source, {
      profiles: currentProfilesStrict,
      store: getProfileUsageStore,
      key: (store) => usageKey(REMI_DIR, store.rootIdentity()),
      dispatcher,
    }).catch(logUsageFailure);
  }

  function logUsageFailure(error: unknown): void {
    if (error instanceof UsageHomeSymlinkError) {
      if (usageHomeSymlinkReported) return;
      usageHomeSymlinkReported = true;
      logError('[Profiles] Usage recording disabled: remi home has a symlinked ancestor');
    } else logError('[Profiles] Usage observation unavailable');
  }
  function createClaudeUsage(sessionId: UUID) {
    const profile = profileMetadata?.profile ?? 'default';
    const store = getProfileUsageStore();
    const session = new ClaudeSessionUsage(REMI_DIR, profile, sessionId, store);
    const runtime = {};
    claudeUsageOwners.set(sessionId, runtime);
    let wait = new ClaudeLimitWait();
    let waitSince: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const ownsRuntime = () => !closed && claudeUsageOwners.get(sessionId) === runtime;
    const current = () =>
      ownsRuntime() &&
      harnessId === 'claude' &&
      harnessSessions.get(sessionId)?.runtime.isRunning === true;
    const observeWait = () => {
      if (!current()) return;
      const context = terminalCaptureHost.contextFor(sessionId);
      const frame = context?.borrow() ?? null;
      let observation: { since: number } | undefined;
      if (frame) {
        try {
          observation = wait.observe(frame.snapshot, frame.revision, Date.now());
        } finally {
          frame.release();
        }
      } else observation = wait.observe(null, context?.revision ?? 0, Date.now());
      if (observation?.since !== waitSince) {
        const binding = bindingStore.getIdentity(sessionId)?.harnessSessionId;
        session.setWait(observation && binding ? { ...observation, binding } : undefined);
        waitSince = observation?.since;
      }
    };
    const reread = (): boolean => {
      if (!current() || selectedProfile?.claude?.expects === 'api_key') return false;
      return session.reread() !== undefined;
    };
    const safely = (action: () => void): void => {
      try {
        action();
      } catch (error) {
        logUsageFailure(error);
      }
    };
    return {
      get destination() {
        return session.destination;
      },
      get owner() {
        return session.owner;
      },
      hooks: {
        notification(type: string): void {
          if (!current()) return;
          safely(() => {
            if (type === 'auth_success') session.authSuccess(Date.now());
            if (
              type === 'quota_auto_resume_fired' ||
              type === 'quota_auto_resume_stale' ||
              type === 'quota_auto_resume_disabled'
            ) {
              wait.clear(terminalCaptureHost.contextFor(sessionId)?.revision ?? 0);
              session.setWait(undefined);
              waitSince = undefined;
            }
          });
        },
        stop(): void {
          safely(() => {
            if (!current()) return;
            reread();
            pushProfileUsageWarning(sessionId, 'claude');
          });
        },
        rateLimit(): void {
          safely(observeWait);
        },
        rotate(): void {
          if (!ownsRuntime()) return;
          safely(() => {
            wait.retire();
            wait = new ClaudeLimitWait();
            wait.clear(terminalCaptureHost.contextFor(sessionId)?.revision ?? 0);
            waitSince = undefined;
            session.rotate();
          });
        },
      },
      start(): void {
        if (timer) return;
        timer = setInterval(
          () =>
            safely(() => {
              reread();
              observeWait();
            }),
          1000,
        );
        timer.unref();
      },
      reread(): boolean {
        try {
          return reread();
        } catch (error) {
          logUsageFailure(error);
          return false;
        }
      },
      dispose(): void {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        wait.retire();
        if (claudeUsageOwners.get(sessionId) === runtime) {
          claudeUsageOwners.delete(sessionId);
        }
        safely(() => session.close());
      },
    };
  }

  function prepareClaudeUsage(sessionId: UUID) {
    try {
      return createClaudeUsage(sessionId);
    } catch (error) {
      logUsageFailure(error);
      return undefined;
    }
  }

  function codexUsageSink(): CodexUsageSink | undefined {
    try {
      const profile = profileMetadata?.profile ?? 'default';
      const store = getProfileUsageStore();
      const key = usageKey(REMI_DIR, store.rootIdentity());
      return {
        generation: () => store.read(profile).codexGeneration,
        onTurnReadSettled: (id) => {
          if (harnessSessions.get(id)?.usage?.billing?.()?.mode === 'subscription')
            pushProfileUsageWarning(id, 'codex');
        },
        invalidate: () => store.invalidateCodex(profile),
        fingerprint: (id) => usageFingerprint(key, 'codex', id),
        read: (generation, at, fingerprint, patch, current) =>
          getProfileUsageRefresh().commitCodexRead((nonce) =>
            store.mergeCodexRead(profile, generation, at, fingerprint, patch, current, nonce),
          ),
        update: (generation, patch) => store.mergeCodexUpdate(profile, generation, patch),
      };
    } catch (error) {
      logUsageFailure(error);
      return undefined;
    }
  }
  return {
    currentProfileLimitWait,
    disposeUsageRefresh,
    startUsageRefreshTick,
    prepareClaudeUsage,
    codexUsageSink,
    getProfileUsageStore,
    getProfileUsageRefresh,
    usageCandidateGroups,
    logUsageFailure,
  };
}
