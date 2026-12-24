import * as os from 'node:os';
import * as path from 'node:path';
import type { HarnessId } from '@remi/shared';
import type { ProtocolMessage, UUID } from '@remi/shared';
import type { AdapterRegistry } from '../adapters/adapter-registry.ts';
import { WebSocketAdapter } from '../adapters/index.ts';
import type { RemiConfig } from '../config/config.ts';
import type { HarnessRegistry } from '../harness/registry.ts';
import type { RegisteredHarnessSession } from '../harness/types.ts';
import type { LaunchFrame } from '../mcp/child-channel.ts';
import { makeChildWorktree, readChildCheckout } from '../mcp/child-checkout.ts';
import {
  ClaudeInboxWriter,
  type ClaudeInputView,
  CodexInboxWriter,
  DelegatedSession,
  type IpcPort,
} from '../mcp/delegated-session.ts';
import { SubagentHub } from '../mcp/subagent-hub.ts';
import { makeIsHiddenSessionOwner } from '../profiles/session-owner.ts';
import type { RemotePolicyScope } from '../profiles/session-owner.ts';
import type { SessionBindingStore } from '../session/session-binding-store.ts';
import type { InboxWriter } from '../session/session-inbox.ts';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import { pinnedLaunch } from '../session/session-registry.ts';
import type { SessionRegistry } from '../session/session-registry.ts';
import type { SessionStore } from '../session/session-store.ts';
import type { TranscriptDiscovery } from '../transcript/transcript-discovery.ts';
import { findGit, resolveRepository as resolveGitRepository } from '../workspace/git.ts';
import type { CreateSessionHandlers } from './handlers/create-session-events.ts';
import type { PromptUpDeps } from './handlers/prompt-up.ts';
import type { PtyMessageFanout } from './handlers/pty-message-fanout.ts';
import type { SubagentBoardFields } from './handlers/session-list-entries.ts';
import { createSubagentBoard } from './handlers/subagent-board-events.ts';
import type { SubagentControlService } from './handlers/subagent-control-events.ts';
import { log, logError } from './logger.ts';

interface CreateDelegationRuntimeDeps {
  readonly bindingStore: SessionBindingStore;
  readonly harnessId: HarnessId;
  readonly harnessSessions: Map<string, RegisteredHarnessSession>;
  readonly promptUpWiring: PromptUpDeps;
  readonly ptyMessageFanout: PtyMessageFanout;
  readonly registry: AdapterRegistry;
  readonly remotePolicy: RemotePolicyScope;
  readonly sendToConnection: (connectionId: string, message: ProtocolMessage) => boolean;
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly transcriptDiscovery: TranscriptDiscovery;
}

export function createDelegationRuntime(deps: CreateDelegationRuntimeDeps) {
  const {
    bindingStore,
    harnessId,
    harnessSessions,
    remotePolicy,
    sessionRegistry,
    sessionStore,
    transcriptDiscovery,
  } = deps;

  // parent or a delegated worker (`--internal-delegation`). Null for every other session and the hub.
  let delegatedSession: DelegatedSession | null = null;
  let delegatedClaudeWriter: ClaudeInboxWriter | null = null;
  /** A delegated Claude worker's screen read for its first turn, fed from launch on (M1). */
  let delegatedInputView: ClaudeInputView | null = null;

  /** Whether a session's owner is hidden from devices (#1749): the transcript handler's rule. */
  function isHiddenSessionOwner(id: string): boolean {
    return makeIsHiddenSessionOwner({ sessionStore, discovery: transcriptDiscovery }, () => ({
      profiles: remotePolicy.profiles(),
      sidecar: remotePolicy.sidecar(),
    }))(id);
  }

  const subagentBoard = createSubagentBoard({
    delegation: () => delegatedSession,
    connections: () => {
      const adapter = deps.registry.getAdapter('websocket');
      return adapter instanceof WebSocketAdapter ? adapter.directConnections() : [];
    },
    sessionOfConnection: (id) => sessionRegistry.getSessionForConnection(id)?.sessionId,
    isHidden: isHiddenSessionOwner,
    send: (id, message) => {
      deps.sendToConnection(id, message);
    },
  });

  /** The list entry's and ack's Board fields of this daemon's delegated worker (M2). */
  function subagentBoardFor(sessionId: UUID): SubagentBoardFields | undefined {
    return subagentBoard.boardFor(sessionId);
  }

  let subagentControlService: SubagentControlService | undefined;

  // ---------------------------------------------------------------------------
  // Interactive subagents (M1): a delegated session daemon's side
  // ---------------------------------------------------------------------------

  /** The session's messages, with a delegated daemon's mailbox and Claude writer fed first. */
  function delegatedMessageFanout(sessionId: UUID, message: ProtocolMessage): void {
    try {
      if (message.type === 'session_update')
        delegatedClaudeWriter?.noteStatus(message.session.status);
      delegatedSession?.observeMessage(message);
    } catch {
      logError('[Delegation] mailbox bookkeeping failed');
    }
    deps.ptyMessageFanout(sessionId, message);
  }

  /**
   * The runtime incarnation: the harness process and its bound session or thread id. Read through
   * the launch pinned at bind (A3a review), so a replacement launch is no incarnation at all, even
   * with the same pid and binding; the wire format is unchanged.
   */
  function delegatedIncarnation(
    sessionId: UUID,
    current: () => RegisteredHarnessSession | undefined,
  ): string | null {
    const runtime = current()?.runtime;
    if (!runtime?.isRunning || runtime.childPid === null) return null;
    let bound: string | null | undefined;
    try {
      const identity = bindingStore.getIdentity(sessionId);
      bound =
        harnessId === 'claude'
          ? bindingStore.get(sessionId)?.claudeSessionId
          : identity?.harnessSessionId;
    } catch {
      return null;
    }
    return `${runtime.childPid}|${bound ?? ''}`;
  }

  /** Bind this daemon's delegation over the hub's channel; false leaves an ordinary session. */
  async function bindDelegation(sessionId: UUID, launch: LaunchFrame): Promise<boolean> {
    // The launch this delegation belongs to, pinned now (A3a review): the incarnation and the
    // writer reads resolve through it, and refuse once the per-session map or the registry holds
    // another runtime. A missing launch leaves nothing pinned, so the bind fails as before.
    const pinned = harnessSessions.get(sessionId)?.runtime;
    const current = (): RegisteredHarnessSession | undefined =>
      pinned === undefined
        ? undefined
        : pinnedLaunch(harnessSessions, sessionRegistry, sessionId, pinned);
    let writer: InboxWriter | undefined;
    if (launch.role === 'child') {
      if (harnessId === 'claude') {
        delegatedClaudeWriter = new ClaudeInboxWriter({
          sessionId,
          pty: () => current()?.terminal,
          decisions: () => current()?.decisions,
          promptUp: () => deps.promptUpWiring.promptUp?.(sessionId) ?? null,
          binding: () => bindingStore.get(sessionId)?.claudeSessionId ?? undefined,
          inputView: delegatedInputView ?? undefined,
        });
        writer = delegatedClaudeWriter;
      } else if (harnessId === 'codex') {
        writer = new CodexInboxWriter({
          sessionId,
          writer: () => current()?.agentChat,
          threadId: () => bindingStore.getIdentity(sessionId)?.harnessSessionId ?? undefined,
          running: () => current()?.runtime.isRunning === true,
        });
      } else {
        return false;
      }
    }
    // M2: the delegation's Board callbacks act only while it is this daemon's current delegation.
    let self: DelegatedSession | null = null;
    const session = new DelegatedSession({
      port: process as unknown as IpcPort,
      launch,
      sessionId,
      incarnation: () => delegatedIncarnation(sessionId, current),
      writer,
      log,
      onStateChange: () => {
        if (self !== null) subagentBoard.publishState(self);
      },
      onAgentInput: (text, method) => {
        if (self !== null) subagentBoard.recordAgentInput(self, text, method);
      },
      onAttention: (event) => {
        if (self !== null) subagentBoard.showAttention(self, event);
      },
    });
    self = session;
    delegatedSession = session;
    if (!(await session.bind())) return false;
    // A runtime change (a new Claude session id, a new Codex thread) ends the delegation. The
    // binding store's commit observers report it at once; this poll is the backstop for a change
    // no commit announces (a harness process replaced in place).
    const watch = setInterval(() => {
      if (!session.active) {
        clearInterval(watch);
        return;
      }
      session.noteIncarnation();
    }, 1_000);
    watch.unref?.();
    log(`[Delegation] bound as ${launch.role}`);
    return true;
  }
  return {
    subagentBoardFor,
    get delegatedSession() {
      return delegatedSession;
    },
    set delegatedSession(value: DelegatedSession | null) {
      delegatedSession = value;
    },
    subagentBoard,
    get subagentControlService() {
      return subagentControlService;
    },
    set subagentControlService(value: SubagentControlService | undefined) {
      subagentControlService = value;
    },
    get delegatedInputView() {
      return delegatedInputView;
    },
    set delegatedInputView(value: ClaudeInputView | null) {
      delegatedInputView = value;
    },
    delegatedMessageFanout,
    bindDelegation,
  };
}

interface CreateSubagentHubDeps {
  readonly createSessionHandlers_: CreateSessionHandlers;
  readonly harnessRegistry: HarnessRegistry;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly localCapabilityToken: string;
  readonly REMI_DIR: string;
  readonly remiConfig: RemiConfig;
  readonly serveMode: boolean;
}

export function createSubagentHub(deps: CreateSubagentHubDeps) {
  const {
    createSessionHandlers_,
    harnessRegistry,
    liveSessionsRegistry,
    REMI_DIR,
    remiConfig,
    serveMode,
  } = deps;

  /**
   * Interactive subagents (M1): the hub's private socket for enrolled parents' MCP shims and the
   * owner's `remi subagents` command. Delegated launches reuse the create path's checks, port
   * reservation, workspace resolver and spawn, with the hub's own launch descriptor.
   */
  const subagentHub: SubagentHub | null = serveMode
    ? new SubagentHub({
        remiHome: REMI_DIR,
        startDelegated: async (directory, extra, launch) => {
          const outcome = await createSessionHandlers_.startSession(directory, extra, undefined, {
            onSpawn: launch.onSpawn,
            ...(launch.beforeSpawn !== undefined && { beforeSpawn: launch.beforeSpawn }),
          });
          return outcome.ok
            ? { ok: true, sessionId: outcome.sessionId, port: outcome.port }
            : outcome;
        },
        availableHarnesses: () => harnessRegistry.available(),
        liveSession: (id) => {
          const entry = liveSessionsRegistry.listLive().find((e) => e.sessionId === id);
          return entry ? { pid: entry.pid } : null;
        },
        ownerKey: () => deps.localCapabilityToken || null,
        // One host-resolved remi executable; the entry point when running from source.
        shimCommand: () =>
          import.meta.path.startsWith('/$bunfs/')
            ? { command: process.execPath, args: [] }
            : {
                command: process.execPath,
                args: ['--no-env-file', path.resolve(import.meta.dir, '..', 'entry.ts')],
              },
        ordinaryCodexHome: () =>
          process.env['CODEX_HOME']
            ? path.resolve(process.env['CODEX_HOME'])
            : path.join(os.homedir(), '.codex'),
        ordinaryCodexHomes: () => {
          if ('error' in remiConfig.profiles) return null;
          const homes = [path.join(os.homedir(), '.codex')];
          if (process.env['CODEX_HOME']) homes.push(path.resolve(process.env['CODEX_HOME']));
          for (const profile of Object.values(remiConfig.profiles.entries)) {
            if (profile.codex) homes.push(profile.codex.dir);
          }
          return homes;
        },
        // Codex parents stay disabled in this build: native fork, resume and thread rotation have
        // not qualified on a dedicated home yet (M1 evidence), so no verified home is passed.
        codexParentHome: undefined,
        resolveRepository: async (directory) => {
          const git = findGit();
          if (git === null) return { ok: false, error: 'git is not available on this machine' };
          const found = await resolveGitRepository(git, directory, Date.now() + 60_000);
          return found.kind === 'repository' && !found.mainIsBare
            ? { ok: true, repository: found.repository, top: found.top }
            : { ok: false, error: 'the directory is not in a checkout of a git repository' };
        },
        childCheckout: (repository, branch) => readChildCheckout(repository, branch),
        remiStatusLine: path.join(REMI_DIR, 'statusline.sh'),
        makeChildWorktree: (repository, commit, branch, directory, recheck) =>
          makeChildWorktree(repository, commit, branch, directory, recheck),
        log,
      })
    : null;
  return { subagentHub };
}
