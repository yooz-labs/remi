/**
 * Interactive subagents at the hub (M1): enrolled parents, their credentials, and the worker
 * sessions they spawn, message, observe and close through the five MCP tools.
 *
 * Enrollment is the machine owner's, through `remi subagents enroll` on the private socket (the
 * local capability proves it). The hub launches the parent as an ordinary session daemon with a
 * host-issued launch descriptor: the owner's allowlisted harness arguments and the MCP wiring
 * (Claude: a per-launch `--mcp-config` file outside the checkout; Codex: a dedicated, owner-
 * provisioned `CODEX_HOME` plus launch-only `-c mcp_servers.remi.*` overrides). The descriptor
 * reaches the daemon over its private IPC channel, never from a public create or resume request.
 *
 * A credential is 32 random bytes per enrolled parent, in an exclusive `0600` file whose path
 * (never its value) is in the shim's argv. It is bound to the exact parent session, harness,
 * launch nonce and runtime incarnation, and this hub's epoch, with an 8-hour lease. It is
 * revoked on parent exit, a runtime or thread change, owner revocation, lease expiry and hub
 * shutdown; revocation deletes the file, drops the shim, and ends every child's delegation (the
 * children stay live as ordinary sessions). The owner's `revoke` and the parent's `close_agent`
 * are answered only once each worker confirmed it is fenced (its queued agent sends and owner
 * controls refused, no agent write running) or could not: a revocation joins every tracked
 * worker's fence, one a concurrent `close_agent` started included, and reports how many were
 * `fenced` and how many stay `unconfirmed`. Right before a worker's worktree is claimed (after
 * every read-only step) and again right before its process is spawned (in the spawn itself, after
 * every asynchronous step), the parent daemon itself confirms its runtime is still the bound one.
 *
 * Workers: at most four live or starting children per parent (reservations included), depth
 * one (a child gets no descriptor and has no spawning authority), each in a fresh worktree of the
 * parent's canonical repository at a commit read beforehand (`child-checkout.ts`). Each worker's
 * whole launch policy (the host's arguments plus every settings file, rule and home it will read,
 * from that commit and the host's environment) must be verified and within the host baseline and
 * within both the policy the parent was launched with and the one it reads now
 * (`delegation-posture.ts`); this runs before the worktree is made, again on the made worktree
 * before a port is chosen, and the worker daemon checks the actual files against the same policy
 * right before its harness starts. Delegated launches run on the built-in default profile only,
 * so no profile's arguments or environment change either side. No tool can answer a permission
 * or clear the human latch.
 *
 * A message needs a stable request id: an accepted or uncertain id is remembered for the whole
 * delegation, so a retry is never written twice. A worker's initial task reports how it ended
 * (`initial_task` in `read_messages` and `wait_agent`); a send already on its way when the worker
 * closes settles on its own and keeps its `accepted` or `uncertain`, and `closed` means closure
 * kept it from being delivered. Closed workers' and revoked parents' records are dropped ten
 * minutes after they end.
 */

import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CreateSessionExtra } from '../server/client-message-events.ts';
import {
  type AgySources,
  CLAUDE_MANAGED_PATHS,
  CODEX_MANAGED_PATHS,
  type ChildLaunchResolution,
  type ClaudeSources,
  type ClaudeWorkerSources,
  type CodexSources,
  type CodexWorkerSources,
  type DelegatedHarness,
  type FileRead,
  type PolicyResolution,
  claudeGlobalConfigPath,
  claudeUserDir,
  diskClaudeSources,
  diskClaudeWorkerSources,
  diskCodexWorkerSources,
  managedState,
  policyDigest,
  policyRefusal,
  readCodexRules,
  readFileSource,
  resolveChildLaunch,
  resolveParentPolicy,
  userExtensionsOf,
  verifyWorkerLaunch,
} from '../session/delegation-posture.ts';
import { agentTextRefusal } from '../session/session-inbox.ts';
import { MAILBOX_LIMITS } from '../session/session-mailbox.ts';
import { ChildChannel, type DelegationRole } from './child-channel.ts';
import { isIdent } from './frames.ts';
import { type AuthenticatedClient, HubSocketServer } from './hub-socket.ts';
import {
  type Credential,
  type RuntimeLayout,
  credentialFileText,
  mintCredential,
  prepareRuntimeLayout,
  sweepRuntimeLayout,
  writePrivateFile,
} from './runtime-dir.ts';

export const SUBAGENT_LIMITS = {
  childrenPerParent: 4,
  leaseMs: 8 * 60 * 60 * 1000,
  bindTimeoutMs: 60_000,
  sendTimeoutMs: 30_000,
  readTimeoutMs: 10_000,
  /** How long the hub waits for a worker to confirm it is fenced. */
  fenceTimeoutMs: 5_000,
  /** How long a parent's authority check may take right before a spawn effect. */
  checkTimeoutMs: 5_000,
  initialTaskWindowMs: 5 * 60_000,
  /**
   * Messages one worker takes over its delegation. Every accepted or uncertain request id is
   * remembered for the delegation's whole life (the replay fence); past this many, a new message
   * is refused `limit` rather than any old id forgotten.
   */
  messagesPerWorker: 1024,
  /** How long a closed worker's or revoked parent's record stays before it is dropped. */
  closedRetentionMs: 10 * 60_000,
  /** Closed handles a parent still answers `close_agent` for after their records are dropped. */
  retiredHandles: 256,
} as const;

/**
 * A3b: the host argument that carries a delegated agy ACP parent's one MCP server (M1's stdio
 * shim) to its daemon, which hands it to `session/new`. Only the hub's private launch channel
 * sets it.
 */
export const AGY_ACP_MCP_FLAG = '--remi-acp-mcp-server';

/** What the hub hands the spawn path for a delegated launch. */
export interface DelegatedLaunch {
  readonly role: DelegationRole;
  readonly hostArgs: readonly string[];
  readonly codexHome?: string | undefined;
  /** A worker's policy digest, which its daemon checks its actual sources against. */
  readonly expect?: string | undefined;
  /** Called right after the daemon process is spawned, with its IPC handle. */
  readonly onSpawn: (child: ChildProcess, pid: number) => void;
  /**
   * Called by the spawn itself after its asynchronous preparation, immediately before the process
   * is spawned; a reason stops the launch there (the parent lost its authority meanwhile).
   */
  readonly beforeSpawn?: (() => Promise<string | null>) | undefined;
}

export type StartDelegated = (
  directory: string | undefined,
  extra: CreateSessionExtra,
  launch: DelegatedLaunch,
) => Promise<
  { ok: true; sessionId: string; port: number; directory?: string } | { ok: false; error: string }
>;

/**
 * What a new worker's checkout will hold, read from git before anything is allocated: the commit
 * its worktree is made at, the Claude project settings files at that commit, and whether it has a
 * project `.codex` directory.
 */
export type ChildCheckout =
  | {
      readonly ok: true;
      readonly commit: string;
      /** Where the worktree will be made. */
      readonly directory: string;
      readonly project: FileRead;
      readonly local: FileRead;
      readonly mcpJson: FileRead;
      /** The names directly under `.claude/` at the commit. */
      readonly projectEntries: readonly string[];
      readonly projectCodex: boolean | 'error';
    }
  | { readonly ok: false; readonly error: string };

/** A made worker worktree, or why none was made (`revoked`: the parent lost its authority). */
export type ChildWorktree =
  | { readonly ok: true; readonly repository: string; readonly directory: string }
  | {
      readonly ok: false;
      readonly error: string;
      readonly revoked?: boolean;
      readonly detail?: string;
    };

export interface SubagentHubDeps {
  readonly remiHome: string;
  readonly startDelegated: StartDelegated;
  readonly availableHarnesses: () => readonly string[];
  /** The live-sessions entry for a session id: its daemon pid, or null when not live. */
  readonly liveSession: (sessionId: string) => { pid: number } | null;
  /** The local capability, the owner's key. */
  readonly ownerKey: () => string | null;
  /** How the harness starts the shim: the host-resolved remi executable. */
  readonly shimCommand: () => { command: string; args: readonly string[] };
  /** The Codex home an ordinary Codex worker runs on (the hub's own, inherited by its children). */
  readonly ordinaryCodexHome: () => string;
  /**
   * Every Codex home an ordinary session may use: the built-in one, `CODEX_HOME`, and every
   * configured profile's. A delegated parent's home must be none of them, nor inside or around one.
   * Null when the profile settings cannot be read (then no home can be shown to be apart).
   */
  readonly ordinaryCodexHomes: () => readonly string[] | null;
  /** Resolve a directory to its checkout's top level and its repository's main worktree. */
  readonly resolveRepository: (
    directory: string,
  ) => Promise<{ ok: true; repository: string; top: string } | { ok: false; error: string }>;
  /** Read what a new worker's checkout of `repository` on `branch` will hold (`ChildCheckout`). */
  readonly childCheckout: (repository: string, branch: string) => Promise<ChildCheckout>;
  /**
   * Make that checkout: `recheck` runs after the read-only steps, immediately before the
   * directory is claimed and Git runs.
   */
  readonly makeChildWorktree: (
    repository: string,
    commit: string,
    branch: string,
    directory: string,
    recheck: () => Promise<string | null>,
  ) => Promise<ChildWorktree>;
  /** remi's own status-line script, the one user-settings command a worker may carry. */
  readonly remiStatusLine?: string | undefined;
  /** Managed-settings paths to check (tests); the platform's by default. */
  readonly claudeManagedPaths?: readonly string[];
  readonly codexManagedPaths?: readonly string[];
  readonly log: (message: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly leaseMs?: number;
  /**
   * The one Codex home a delegated Codex parent may use, once its isolation has been verified live
   * (a sibling on the ordinary server, native fork and resume, thread rotation; M1 evidence).
   * Absent, Codex parents cannot enroll: the hub enables them for no home it has not been given.
   */
  readonly codexParentHome?: string | undefined;
  /**
   * A3b: the host's agy ACP qualification, read now. Present only when the host chose
   * `[agy] hub_backend = "acp"`; absent, agy can be neither a delegating parent nor a worker
   * (the PTY backend has no inbox writer).
   */
  readonly agyAcp?: (() => AgySources) | undefined;
  readonly closedRetentionMs?: number;
  readonly initialTaskWindowMs?: number;
}

type InitialTask = 'none' | 'pending' | 'accepted' | 'uncertain' | 'expired' | 'refused' | 'closed';

/** How a revocation's fences ended: every tracked worker is `fenced` or `unconfirmed`. */
export interface RevocationResult {
  readonly workers: number;
  readonly fenced: number;
  readonly unconfirmed: number;
}

interface ParentRecord {
  readonly credential: Credential;
  readonly harness: DelegatedHarness;
  readonly directory: string;
  readonly repository: string;
  readonly args: readonly string[];
  /** The policy the parent was launched with. */
  readonly policy: PolicyResolution;
  readonly codexHome?: string | undefined;
  readonly files: readonly string[];
  readonly expiresAt: number;
  sessionId: string | null;
  channel: ChildChannel | null;
  revoked: string | null;
  /** Resolves once every worker of a revoked parent is fenced (or could not confirm it). */
  revocation: Promise<RevocationResult> | null;
  shim: object | null;
  reservations: number;
  readonly children: Set<string>;
  /** Handles whose records were dropped after they closed, with whether they were fenced. */
  readonly retired: Map<string, boolean>;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ChildRecord {
  readonly handle: string;
  readonly parent: ParentRecord;
  readonly harness: DelegatedHarness;
  readonly sessionId: string;
  readonly channel: ChildChannel;
  closed: string | null;
  /** Set when the hub ended the delegation: resolves true once the worker confirmed its fence. */
  fenced: Promise<boolean> | null;
  initialTask: InitialTask;
  /** True while the initial task's send is on its way: closure does not decide its outcome. */
  initialSending: boolean;
  /** Settles once the initial task's outcome is decided. */
  initialDelivery: Promise<void>;
  /** Sends the hub is waiting on, so a fence can let their replies land before the channel goes. */
  readonly inflight: Set<Promise<unknown>>;
  /**
   * Request id to result, for deduplication. Never evicted: a refused result is dropped (it wrote
   * nothing); every other one stays for the delegation, so no id can be written twice.
   */
  readonly sends: Map<string, Promise<Record<string, unknown>>>;
}

class ToolError extends Error {}

const refused = (code: string, reason?: string): Record<string, unknown> => ({
  outcome: 'refused',
  code,
  ...(reason !== undefined && { reason }),
});

/** Codes a retry may clear (nothing was written, and the worker may become ready). */
const RETRYABLE = new Set(['busy', 'prompt_up', 'human_active', 'unavailable']);

function realpathOr(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/** `a` equals, contains or is inside `b`. */
function overlaps(a: string, b: string): boolean {
  const inside = (x: string, y: string) => x === y || x.startsWith(`${y}${path.sep}`);
  return inside(a, b) || inside(b, a);
}

function existence(file: string): boolean | 'error' {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'error';
  }
}

export class SubagentHub {
  readonly epoch = randomBytes(12).toString('base64url');
  private layout: RuntimeLayout | null = null;
  private server: HubSocketServer | null = null;
  private readonly parents = new Map<string, ParentRecord>();
  private readonly children = new Map<string, ChildRecord>();
  private stopped = false;

  constructor(private readonly deps: SubagentHubDeps) {}

  get socketPath(): string | null {
    return this.layout?.socketPath ?? null;
  }

  /** Records held, for tests and diagnostics. */
  get records(): { parents: number; children: number } {
    return { parents: this.parents.size, children: this.children.size };
  }

  private get env(): Readonly<Record<string, string | undefined>> {
    return this.deps.env ?? process.env;
  }

  async start(): Promise<void> {
    const layout = prepareRuntimeLayout(this.deps.remiHome, this.epoch);
    // A restart revokes everything an earlier hub minted.
    sweepRuntimeLayout(layout);
    this.layout = layout;
    this.server = new HubSocketServer(layout.socketPath, {
      credentialSecret: (id) => {
        const parent = this.parents.get(id);
        return parent && this.authority(parent) === null ? parent.credential.secret : null;
      },
      claimShim: (id, connection) => {
        const parent = this.parents.get(id);
        if (!parent || parent.shim !== null || this.authority(parent) !== null) return false;
        parent.shim = connection;
        return true;
      },
      releaseShim: (id, connection) => {
        const parent = this.parents.get(id);
        if (parent?.shim === connection) parent.shim = null;
      },
      ownerKey: this.deps.ownerKey,
      handle: (client, op, args) => this.handle(client, op, args),
      log: this.deps.log,
    });
    await this.server.start();
    // The pointer file lets `remi subagents` find this hub's socket.
    const pointer = path.join(this.deps.remiHome, 'subagents', 'socket');
    fs.rmSync(pointer, { force: true });
    writePrivateFile(pointer, `${layout.socketPath}\n`);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const revocations = [...this.parents.values()].map((p) => this.revoke(p, 'the hub stopped'));
    // Best effort: the workers drop their delegation on their own when the channel goes.
    await Promise.race([
      Promise.all(revocations),
      new Promise((resolve) => setTimeout(resolve, SUBAGENT_LIMITS.fenceTimeoutMs).unref?.()),
    ]);
    await this.server?.stop();
    if (this.layout) {
      sweepRuntimeLayout(this.layout);
      // The per-home /tmp fallback is this hub's alone; the home directory stays.
      if (this.layout.dir !== path.join(this.deps.remiHome, 'subagents')) {
        fs.rmSync(this.layout.dir, { recursive: true, force: true });
      }
    }
    fs.rmSync(path.join(this.deps.remiHome, 'subagents', 'socket'), { force: true });
  }

  // ------------------------------------------------------------------------------------------
  // Authority
  // ------------------------------------------------------------------------------------------

  /** Why a parent has no authority now, or null when it has. Checked before every effect. */
  private authority(parent: ParentRecord): string | null {
    if (this.stopped) return 'the hub is stopping';
    if (parent.revoked !== null) return parent.revoked;
    if (Date.now() >= parent.expiresAt) {
      void this.revoke(parent, 'the lease expired');
      return 'the lease expired';
    }
    const binding = parent.channel?.current ?? null;
    if (parent.sessionId === null || binding === null) return 'the parent is not running';
    const live = this.deps.liveSession(parent.sessionId);
    if (live === null || live.pid !== binding.pid) {
      void this.revoke(parent, 'the parent session ended');
      return 'the parent session ended';
    }
    return null;
  }

  /**
   * The parent's authority confirmed by the parent daemon itself: its runtime is still the one the
   * hub bound (no rotation the timer has not reported yet). Called right before a spawn's effects.
   */
  private async confirmParent(parent: ParentRecord): Promise<string | null> {
    const why = this.authority(parent);
    if (why !== null) return why;
    const channel = parent.channel;
    if (channel === null) return 'the parent is not running';
    const reply = await channel.request('check', {}, SUBAGENT_LIMITS.checkTimeoutMs);
    if (!reply.ok || reply.value['current'] !== true) {
      void this.revoke(parent, 'the parent runtime changed');
      return 'the parent runtime changed';
    }
    return this.authority(parent);
  }

  /**
   * End a parent's delegation: its credential files go, its shim is dropped and every worker's
   * delegation ends. Resolves once every worker confirmed it is fenced or could not.
   */
  private revoke(parent: ParentRecord, reason: string): Promise<RevocationResult> {
    if (parent.revocation !== null) return parent.revocation;
    parent.revoked = reason;
    if (parent.timer) clearTimeout(parent.timer);
    for (const file of parent.files) fs.rmSync(file, { force: true });
    this.server?.dropShims((id) => id === parent.credential.id);
    // Every tracked worker's fence: an existing one (a concurrent `close_agent`, or one already
    // closed) is joined, and one is started where none exists.
    const fences: Promise<boolean>[] = [];
    for (const handle of parent.children) {
      const child = this.children.get(handle);
      if (child) fences.push(this.endChild(child, `the parent's delegation ended: ${reason}`));
    }
    this.deps.log(
      `[Subagents] parent ${parent.sessionId?.slice(0, 8) ?? 'pending'} revoked: ${reason}`,
    );
    parent.revocation = Promise.all(fences).then((results) => {
      const fenced = results.filter(Boolean).length;
      return { workers: results.length, fenced, unconfirmed: results.length - fenced };
    });
    void parent.revocation.then(() => this.later(() => this.dropParent(parent)));
    return parent.revocation;
  }

  /**
   * End one worker's delegation. Resolves true once the worker confirmed that no agent input it
   * queued or is writing can take effect any more, false when it could not confirm (it is gone,
   * or did not answer; its channel is closed either way, which ends its delegation on its side).
   */
  private endChild(child: ChildRecord, reason: string): Promise<boolean> {
    if (child.fenced !== null) return child.fenced;
    if (child.closed === null) child.closed = reason;
    if (child.initialTask === 'pending' && !child.initialSending) child.initialTask = 'closed';
    child.fenced = (async () => {
      const reply = await child.channel.request('close', {}, SUBAGENT_LIMITS.fenceTimeoutMs);
      // The worker answers a send it was writing before it answers the fence, but the replies
      // may cross: let those still on their way land before the channel goes.
      if (reply.ok && child.inflight.size > 0) {
        await Promise.race([
          Promise.allSettled([...child.inflight]),
          new Promise((resolve) => setTimeout(resolve, SUBAGENT_LIMITS.fenceTimeoutMs).unref?.()),
        ]);
      }
      child.channel.close(reason);
      return reply.ok && reply.value['fenced'] === true;
    })();
    void child.fenced.then(() => this.later(() => this.dropChild(child)));
    return child.fenced;
  }

  private later(fn: () => void): void {
    const timer = setTimeout(fn, this.deps.closedRetentionMs ?? SUBAGENT_LIMITS.closedRetentionMs);
    timer.unref?.();
  }

  /** Forget a closed worker's record; its parent still knows the handle was closed. */
  private dropChild(child: ChildRecord): void {
    if (this.children.get(child.handle) !== child) return;
    this.children.delete(child.handle);
    child.parent.children.delete(child.handle);
    void child.fenced?.then((fenced) => {
      const retired = child.parent.retired;
      retired.set(child.handle, fenced);
      while (retired.size > SUBAGENT_LIMITS.retiredHandles) {
        const oldest = retired.keys().next();
        if (oldest.done) break;
        retired.delete(oldest.value);
      }
    });
  }

  /** Forget a revoked parent once its workers' records are gone. */
  private dropParent(parent: ParentRecord): void {
    for (const handle of [...parent.children]) {
      const child = this.children.get(handle);
      if (child) this.dropChild(child);
    }
    if (this.parents.get(parent.credential.id) === parent) {
      this.parents.delete(parent.credential.id);
    }
  }

  // ------------------------------------------------------------------------------------------
  // Dispatch
  // ------------------------------------------------------------------------------------------

  private async handle(
    client: AuthenticatedClient,
    op: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      if (client.kind === 'owner') return await this.handleOwner(op, args);
      const parent = client.credentialId ? this.parents.get(client.credentialId) : undefined;
      if (!parent) throw new ToolError('this credential is not known');
      const why = this.authority(parent);
      if (why !== null) throw new ToolError(`delegation is not available: ${why}`);
      switch (op) {
        case 'spawn_agent':
          return await this.spawnAgent(parent, args);
        case 'send_message':
          return await this.sendMessage(parent, args);
        case 'read_messages':
          return await this.readMessages(parent, args);
        case 'wait_agent':
          return await this.waitAgent(parent, args, client.signal);
        case 'close_agent':
          return await this.closeAgent(parent, args);
        default:
          throw new ToolError('unknown tool');
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
      this.deps.log(`[Subagents] ${op} failed: ${error instanceof Error ? error.name : 'error'}`);
      throw new ToolError('the request failed on the host');
    }
  }

  /** The parent's worker for `agent_id`: live, or a closed one whose record was dropped. */
  private ownedChild(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): ChildRecord | { readonly retired: true; readonly fenced: boolean } {
    const handle = args['agent_id'];
    if (!isIdent(handle, 64)) throw new ToolError('no such agent');
    const child = this.children.get(handle);
    if (child && child.parent === parent) return child;
    const retired = parent.retired.get(handle);
    if (retired !== undefined) return { retired: true, fenced: retired };
    throw new ToolError('no such agent');
  }

  // ------------------------------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------------------------------

  /** What a launch by this parent reads now, from disk. */
  private parentSources(
    harness: DelegatedHarness,
    directory: string,
    codexHome: string | undefined,
  ): { claude?: ClaudeSources; codex?: CodexSources; agy?: AgySources } {
    if (harness === 'agy') return { agy: this.agySources() };
    if (harness === 'claude') return { claude: diskClaudeSources(directory, this.env) };
    return {
      codex: {
        rules: codexHome === undefined ? 'error' : readCodexRules(codexHome),
        config:
          codexHome === undefined
            ? { kind: 'error' }
            : readFileSource(path.join(codexHome, 'config.toml')),
        projectCodex: existence(path.join(directory, '.codex')),
      },
    };
  }

  /** A3b: the host's agy ACP qualification, or why there is none. */
  private agySources(): AgySources {
    const read = this.deps.agyAcp;
    if (read === undefined) {
      return { ok: false, reason: 'agy ACP is not enabled on this host ([agy] hub_backend)' };
    }
    try {
      return read();
    } catch {
      return { ok: false, reason: 'the agy ACP qualification could not be read' };
    }
  }

  /** What a worker's launch reads, from its pinned commit and the host's directories. */
  private plannedChildSources(
    home: string,
    checkout: Extract<ChildCheckout, { ok: true }>,
  ): { claude: ClaudeWorkerSources; codex: CodexWorkerSources } {
    const userDir = claudeUserDir(this.env);
    return {
      claude: {
        user: readFileSource(path.join(userDir, 'settings.json')),
        project: checkout.project,
        local: checkout.local,
        extras: {
          mcpJson: checkout.mcpJson,
          globalConfig: readFileSource(claudeGlobalConfigPath(this.env)),
          directory: checkout.directory,
          projectEntries: checkout.projectEntries,
          userExtensions: userExtensionsOf(userDir),
          managed: managedState(this.deps.claudeManagedPaths ?? CLAUDE_MANAGED_PATHS),
          ...(this.deps.remiStatusLine !== undefined && {
            remiStatusLine: this.deps.remiStatusLine,
          }),
        },
      },
      codex: {
        rules: readCodexRules(home),
        config: readFileSource(path.join(home, 'config.toml')),
        projectCodex: checkout.projectCodex,
        managed: managedState(this.deps.codexManagedPaths ?? CODEX_MANAGED_PATHS),
      },
    };
  }

  /**
   * A worker launch within the parent: within the policy it was launched with and the one it
   * reads now. Null when contained, or the reason.
   */
  private containment(parent: ParentRecord, launch: ChildLaunchResolution): string | null {
    const current = resolveParentPolicy(
      parent.harness,
      parent.args,
      this.parentSources(parent.harness, parent.directory, parent.codexHome),
    );
    return policyRefusal(parent.policy, launch) ?? policyRefusal(current, launch);
  }

  private async spawnAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const harness = args['harness'] ?? 'claude';
    if (harness !== 'claude' && harness !== 'codex' && harness !== 'agy') {
      return refused('unsupported', 'the harness must be claude, codex or agy');
    }
    if (harness === 'agy' && this.deps.agyAcp === undefined) {
      return refused('unavailable', 'agy workers need [agy] hub_backend = "acp" on this host');
    }
    const task = args['task'];
    const taskRefusal = task === undefined ? null : agentTextRefusal(task);
    if (taskRefusal !== null) return refused('malformed', taskRefusal);
    if (!this.deps.availableHarnesses().includes(harness)) {
      return refused('unavailable', `${harness} is not available on this machine`);
    }
    const live = [...parent.children].filter((h) => this.children.get(h)?.closed === null).length;
    if (live + parent.reservations >= SUBAGENT_LIMITS.childrenPerParent) {
      return refused('limit', `at most ${SUBAGENT_LIMITS.childrenPerParent} workers per parent`);
    }
    // Reserved from here, so concurrent spawns waiting on the checks below count against the cap.
    parent.reservations++;
    const spawned: { channel: ChildChannel | null } = { channel: null };
    try {
      // Policy before any allocation (port, worktree, process): the worker's whole launch,
      // resolved from what it will read at its pinned commit, within the parent's launch policy
      // and its current one.
      const branch = `remi-agent-${(parent.sessionId ?? 'x').slice(0, 8)}-${randomBytes(4).toString('hex')}`;
      const checkout = await this.deps.childCheckout(parent.repository, branch);
      if (!checkout.ok) return refused('unavailable', checkout.error);
      const home = this.deps.ordinaryCodexHome();
      const planned = resolveChildLaunch(
        harness,
        harness === 'agy' ? { agy: this.agySources() } : this.plannedChildSources(home, checkout),
      );
      const contained = this.containment(parent, planned);
      if (contained !== null || !planned.ok) {
        return refused('posture', contained ?? 'the worker policy is not comparable');
      }
      const why = await this.confirmParent(parent);
      if (why !== null) return refused('revoked', why);

      // The worktree, at the compared commit; the parent's authority is rechecked after the
      // read-only steps, immediately before the directory is claimed.
      const made = await this.deps.makeChildWorktree(
        parent.repository,
        checkout.commit,
        branch,
        checkout.directory,
        () => this.confirmParent(parent),
      );
      if (!made.ok) {
        if (made.detail !== undefined) this.deps.log(`[Subagents] worktree: ${made.detail}`);
        return refused(made.revoked === true ? 'revoked' : 'unavailable', made.error);
      }
      // The checkout as made (a checkout filter or hook can change it), before any port.
      const actual = resolveChildLaunch(
        harness,
        harness === 'agy'
          ? { agy: this.agySources() }
          : harness === 'claude'
            ? {
                claude: diskClaudeWorkerSources(made.directory, this.env, {
                  managedPaths: this.deps.claudeManagedPaths,
                  remiStatusLine: this.deps.remiStatusLine,
                }),
              }
            : {
                codex: diskCodexWorkerSources(
                  home,
                  made.directory,
                  this.deps.codexManagedPaths ?? CODEX_MANAGED_PATHS,
                ),
              },
      );
      const drift =
        this.containment(parent, actual) ??
        verifyWorkerLaunch(actual, { digest: policyDigest(planned.policy), args: planned.args });
      if (drift !== null || !actual.ok) {
        this.deps.log('[Subagents] the made worktree differs from its commit; it stays, unused');
        return refused('posture', drift ?? 'the worker policy is not comparable');
      }
      const expect = policyDigest(actual.policy);
      const outcome = await this.deps.startDelegated(
        made.directory,
        { harness },
        {
          role: 'child',
          hostArgs: actual.args,
          expect,
          beforeSpawn: () => this.confirmParent(parent),
          onSpawn: (process, pid) => {
            spawned.channel = new ChildChannel(
              process,
              pid,
              { role: 'child', hostArgs: actual.args, expect },
              {},
              (sessionId, p) => this.deps.liveSession(sessionId)?.pid === p,
              // M2: the worker learns its parent at bind, over its own launch channel.
              { parentSessionId: parent.sessionId ?? undefined },
            );
          },
        },
      );
      const opened = spawned.channel;
      if (!outcome.ok) {
        // The worker daemon's own check of its actual sources, if that is what stopped it.
        const refusal = opened?.launchRefusal ?? null;
        opened?.close('the worker did not start');
        return refusal !== null
          ? refused('posture', refusal)
          : refused('unavailable', outcome.error);
      }
      if (opened === null) return refused('unavailable', 'the worker has no private channel');
      const binding = await Promise.race([
        opened.bound,
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), SUBAGENT_LIMITS.bindTimeoutMs),
        ),
      ]);
      if (binding === null || binding.sessionId !== outcome.sessionId) {
        opened.close('the worker did not bind');
        return refused(
          'unavailable',
          'the worker started but did not bind; it stays a plain session',
        );
      }
      const handle = `agt_${randomBytes(9).toString('base64url')}`;
      const child: ChildRecord = {
        handle,
        parent,
        harness,
        sessionId: binding.sessionId,
        channel: opened,
        closed: null,
        fenced: null,
        initialTask: typeof task === 'string' ? 'pending' : 'none',
        initialSending: false,
        initialDelivery: Promise.resolve(),
        inflight: new Set(),
        sends: new Map(),
      };
      this.children.set(handle, child);
      parent.children.add(handle);
      opened.events.onClosed = (reason) => {
        if (child.closed === null) child.closed = reason;
        if (child.initialTask === 'pending' && !child.initialSending) child.initialTask = 'closed';
        // A worker whose channel went without the hub ending it is gone: nothing to fence.
        if (child.fenced === null) {
          child.fenced = Promise.resolve(false);
          this.later(() => this.dropChild(child));
        }
      };
      // M2: a worker's attention goes to its current parent only, while both hold.
      opened.events.onAttention = (reason, eventId) =>
        this.forwardAttention(child, reason, eventId);
      // The parent may have lost its authority while the worker started.
      const lost = this.authority(parent);
      if (lost !== null) {
        await this.endChild(child, lost);
        return refused('revoked', lost);
      }
      if (typeof task === 'string') child.initialDelivery = this.deliverInitialTask(child, task);
      this.deps.log(
        `[Subagents] worker ${handle} (${harness}) spawned for parent ${parent.sessionId?.slice(0, 8)}`,
      );
      return {
        outcome: 'accepted',
        agent_id: handle,
        session_id: binding.sessionId,
        harness,
        directory: made.directory,
        initial_task: child.initialTask,
      };
    } finally {
      parent.reservations--;
    }
  }

  /**
   * The initial task goes through the inbox like any message, once the worker is ready. Its
   * outcome is the worker's `initial_task`, which `read_messages` and `wait_agent` report:
   * `accepted`, `uncertain`, `refused`, `closed`, or `expired` when the worker never became ready
   * within the window (a folder-trust dialog, or a person holding it). A send already on its way
   * settles on its own: closing the worker meanwhile does not turn its `accepted` or `uncertain`
   * into `closed`, which means only that closure kept the task from being delivered.
   */
  private async deliverInitialTask(child: ChildRecord, task: string): Promise<void> {
    const deadline =
      Date.now() + (this.deps.initialTaskWindowMs ?? SUBAGENT_LIMITS.initialTaskWindowMs);
    const requestId = `initial-${child.handle}`;
    while (child.initialTask === 'pending') {
      if (child.closed !== null) {
        child.initialTask = 'closed';
        return;
      }
      if (Date.now() >= deadline) {
        child.initialTask = 'expired';
        this.deps.log(`[Subagents] worker ${child.handle}: the initial task expired unsent`);
        return;
      }
      child.initialSending = true;
      let result: Record<string, unknown>;
      try {
        result = await this.send(child, requestId, task);
      } finally {
        child.initialSending = false;
      }
      if (result['outcome'] === 'accepted') {
        child.initialTask = 'accepted';
        return;
      }
      if (result['outcome'] !== 'refused') {
        child.initialTask = 'uncertain';
        return;
      }
      if (child.closed !== null) {
        child.initialTask = 'closed';
        return;
      }
      if (!RETRYABLE.has(String(result['code']))) {
        child.initialTask = 'refused';
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, deadline - Date.now())));
    }
  }

  /** The initial task's outcome once a send on its way has settled (bounded). */
  private async settledInitialTask(child: ChildRecord): Promise<InitialTask> {
    if (child.initialTask === 'pending' && child.initialSending) {
      await Promise.race([
        child.initialDelivery,
        new Promise((resolve) => setTimeout(resolve, SUBAGENT_LIMITS.sendTimeoutMs).unref?.()),
      ]);
    }
    return child.initialTask;
  }

  private send(
    child: ChildRecord,
    requestId: string,
    text: string,
  ): Promise<Record<string, unknown>> {
    const known = child.sends.get(requestId);
    if (known) return known;
    if (child.sends.size >= SUBAGENT_LIMITS.messagesPerWorker) {
      return Promise.resolve(
        refused('limit', 'this worker took its last message; close it and spawn another'),
      );
    }
    const result = (async (): Promise<Record<string, unknown>> => {
      const why = this.authority(child.parent);
      if (why !== null) return refused('revoked', why);
      if (child.closed !== null) return refused('closed', child.closed);
      // The worker writes nothing past this: the parent's lease, or this request's own deadline.
      const deadline = Math.min(child.parent.expiresAt, Date.now() + SUBAGENT_LIMITS.sendTimeoutMs);
      const reply = await child.channel.request(
        'send',
        { requestId, parentSessionId: child.parent.sessionId, text, deadline },
        SUBAGENT_LIMITS.sendTimeoutMs,
      );
      if (!reply.ok) return { outcome: 'uncertain', reason: 'the worker channel was lost' };
      const value = reply.value['result'];
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { outcome: 'uncertain' };
      }
      return { ...value };
    })();
    child.sends.set(requestId, result);
    child.inflight.add(result);
    void result.finally(() => child.inflight.delete(result));
    // A refusal wrote nothing, so the same request id may be tried again.
    void result.then((value) => {
      if (value['outcome'] === 'refused' && child.sends.get(requestId) === result) {
        child.sends.delete(requestId);
      }
    });
    return result;
  }

  private async sendMessage(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (!('handle' in child)) return refused('closed', 'the worker is closed');
    const text = args['message'];
    const refusal = agentTextRefusal(text);
    if (refusal !== null || typeof text !== 'string') {
      return refused('malformed', refusal ?? 'the message must be text');
    }
    // A stable id is what makes a retry safe: the same id is never written twice.
    const requestId = args['request_id'];
    if (!isIdent(requestId, 64)) {
      return refused(
        'malformed',
        'request_id is required: up to 64 letters, digits, or ._:-, the same on a retry',
      );
    }
    return this.send(child, `p-${requestId}`, text);
  }

  private async readMessages(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (!('handle' in child)) return { closed: true, reason: 'the worker is closed', entries: [] };
    if (child.closed !== null) {
      const initialTask = await this.settledInitialTask(child);
      return { closed: true, reason: child.closed, entries: [], initial_task: initialTask };
    }
    const initial = { initial_task: child.initialTask };
    const cursor = args['cursor'];
    const limit = args['limit'];
    if (cursor !== undefined && typeof cursor !== 'string') return refused('malformed', 'cursor');
    const reply = await child.channel.request(
      'read',
      {
        ...(cursor !== undefined && { cursor }),
        limit:
          typeof limit === 'number'
            ? Math.max(1, Math.min(MAILBOX_LIMITS.pageEntries, Math.floor(limit)))
            : MAILBOX_LIMITS.pageEntries,
      },
      SUBAGENT_LIMITS.readTimeoutMs,
    );
    if (!reply.ok) {
      return {
        closed: true,
        reason: child.closed ?? 'the worker channel was lost',
        entries: [],
        initial_task: await this.settledInitialTask(child),
      };
    }
    const read = reply.value['read'];
    if (!read || typeof read !== 'object' || Array.isArray(read)) return refused('unavailable');
    const page = read as Record<string, unknown>;
    if (page['kind'] === 'expired') return { expired: true, cursor: page['cursor'], ...initial };
    if (page['kind'] === 'invalid_cursor') return refused('malformed', 'unknown cursor');
    return {
      entries: page['entries'],
      cursor: page['cursor'],
      closed: page['closed'] === true,
      ...initial,
    };
  }

  private async waitAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (!('handle' in child)) return { ready: true, closed: true, reason: 'the worker is closed' };
    if (child.closed !== null) {
      const initialTask = await this.settledInitialTask(child);
      return { ready: true, closed: true, reason: child.closed, initial_task: initialTask };
    }
    const cursor = args['cursor'];
    if (cursor !== undefined && typeof cursor !== 'string') return refused('malformed', 'cursor');
    const seconds = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 30;
    const timeoutMs = Math.max(0, Math.min(MAILBOX_LIMITS.waitMs, Math.floor(seconds * 1000)));
    const waitId = randomBytes(9).toString('base64url');
    let onAbort: (() => void) | null = null;
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const reply = await Promise.race([
        child.channel.request(
          'wait',
          { ...(cursor !== undefined && { cursor }), timeoutMs, waitId },
          timeoutMs + 5_000,
        ),
        cancelled,
      ]);
      if (reply === null) {
        // The caller went away: end the worker's wait now rather than at its timeout.
        void child.channel.request('cancel', { waitId }, SUBAGENT_LIMITS.checkTimeoutMs);
        return { ready: false, cancelled: true };
      }
      if (!reply.ok) {
        return {
          ready: true,
          closed: true,
          reason: child.closed ?? 'the worker channel was lost',
          initial_task: await this.settledInitialTask(child),
        };
      }
      return {
        ready: reply.value['ready'] === true,
        closed: reply.value['closed'] === true,
        initial_task: child.initialTask,
      };
    } finally {
      if (onAbort !== null) signal.removeEventListener('abort', onAbort);
    }
  }

  private async closeAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (!('handle' in child)) return { closed: true, fenced: child.fenced };
    // Answered once the worker is fenced, so nothing the parent sent before can land after this.
    const fenced = await this.endChild(child, 'closed by the parent');
    return { closed: true, fenced };
  }

  // ------------------------------------------------------------------------------------------
  // Owner
  // ------------------------------------------------------------------------------------------

  private async handleOwner(
    op: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (op) {
      case 'enroll':
        return this.enroll(args);
      case 'list':
        return this.list();
      case 'revoke': {
        const parent = this.parentBySession(args['session_id']);
        if (!parent) throw new ToolError('no enrolled parent with that session id');
        // Answered once every worker is fenced (or could not confirm it).
        const { workers, fenced, unconfirmed } = await this.revoke(parent, 'revoked by the owner');
        return { revoked: true, workers, fenced, unconfirmed };
      }
      case 'takeover':
      case 'handback': {
        const child = [...this.children.values()].find(
          (c) => c.sessionId === args['session_id'] && c.closed === null,
        );
        if (!child) throw new ToolError('no delegated worker with that session id');
        const reply = await child.channel.request(op, {}, SUBAGENT_LIMITS.sendTimeoutMs);
        if (!reply.ok) throw new ToolError('the worker channel was lost');
        return { result: reply.value['result'] ?? null };
      }
      default:
        throw new ToolError('unknown owner command');
    }
  }

  /**
   * M2: tell a worker's current parent daemon that the worker needs a look. Dropped when the
   * worker's delegation ended, the parent was revoked or replaced, or its channel is not bound.
   */
  private forwardAttention(
    child: ChildRecord,
    reason: 'completed' | 'permission',
    eventId: string,
  ): void {
    const parent = child.parent;
    if (child.closed !== null || this.children.get(child.handle) !== child) return;
    if (this.authority(parent) !== null || parent.channel === null) return;
    parent.channel.notify({ kind: 'attention', sessionId: child.sessionId, reason, eventId });
  }

  private parentBySession(sessionId: unknown): ParentRecord | undefined {
    return [...this.parents.values()].find((p) => p.sessionId === sessionId && p.revoked === null);
  }

  private list(): Record<string, unknown> {
    return {
      parents: [...this.parents.values()]
        .filter((p) => p.revoked === null)
        .map((p) => ({
          session_id: p.sessionId,
          harness: p.harness,
          expires_at: new Date(p.expiresAt).toISOString(),
          children: [...p.children]
            .map((h) => this.children.get(h))
            .filter((c): c is ChildRecord => c !== undefined && c.closed === null)
            .map((c) => ({ agent_id: c.handle, session_id: c.sessionId, harness: c.harness })),
        })),
    };
  }

  private async enroll(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.layout) throw new ToolError('the subagent socket is not running');
    const harness = args['harness'] ?? 'claude';
    if (harness !== 'claude' && harness !== 'codex' && harness !== 'agy')
      throw new ToolError('harness must be claude, codex or agy');
    if (harness === 'agy' && this.deps.agyAcp === undefined) {
      throw new ToolError('an agy parent needs [agy] hub_backend = "acp" on this host');
    }
    if (!this.deps.availableHarnesses().includes(harness)) {
      throw new ToolError(`${harness} is not available on this machine`);
    }
    const directory = args['directory'];
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw new ToolError('directory must be an absolute path');
    }
    const rawArgs = args['args'] ?? [];
    if (!Array.isArray(rawArgs) || !rawArgs.every((a) => typeof a === 'string')) {
      throw new ToolError('args must be a list of strings');
    }
    const launchArgs: string[] = [...rawArgs];
    const repo = await this.deps.resolveRepository(directory);
    if (!repo.ok) throw new ToolError(repo.error);
    // Claude reads its project settings in the directory it starts in; the comparison reads the
    // same files only when that is the checkout's top level.
    if (realpathOr(directory) !== realpathOr(repo.top)) {
      throw new ToolError('enroll a parent at the top level of its checkout');
    }
    const codexHome = harness === 'codex' ? this.checkCodexHome(args['codex_home']) : undefined;
    const policy = resolveParentPolicy(
      harness,
      launchArgs,
      this.parentSources(harness, directory, codexHome),
    );
    if (!policy.ok) throw new ToolError(`the parent's policy is not comparable: ${policy.reason}`);

    const credential = mintCredential();
    const credentialPath = path.join(this.layout.credentialDir, `${credential.id}.cred`);
    writePrivateFile(credentialPath, credentialFileText(credential));
    const files = [credentialPath];
    const shim = this.deps.shimCommand();
    const shimArgs = [
      ...shim.args,
      '--internal-mcp-stdio',
      '--socket',
      this.layout.socketPath,
      '--credential',
      credentialPath,
    ];
    const hostArgs = [...launchArgs];
    if (harness === 'agy') {
      // A3b: the ACP launch is fixed, so the shim reaches it as the session's only MCP server,
      // passed to `session/new` (never as an agy argument or a file in the workspace).
      hostArgs.push(
        AGY_ACP_MCP_FLAG,
        JSON.stringify({ name: 'remi', command: shim.command, args: shimArgs }),
      );
    } else if (harness === 'claude') {
      const descriptor = path.join(this.layout.launchDir, `${credential.id}.json`);
      writePrivateFile(
        descriptor,
        `${JSON.stringify({ mcpServers: { remi: { type: 'stdio', command: shim.command, args: shimArgs } } })}\n`,
      );
      files.push(descriptor);
      hostArgs.push('--mcp-config', descriptor);
    } else {
      hostArgs.push(
        '-c',
        `mcp_servers.remi.command=${JSON.stringify(shim.command)}`,
        '-c',
        `mcp_servers.remi.args=${JSON.stringify(shimArgs)}`,
      );
    }

    const parent: ParentRecord = {
      credential,
      harness,
      directory,
      repository: repo.repository,
      args: launchArgs,
      policy,
      codexHome,
      files,
      expiresAt: Date.now() + (this.deps.leaseMs ?? SUBAGENT_LIMITS.leaseMs),
      sessionId: null,
      channel: null,
      revoked: null,
      revocation: null,
      shim: null,
      reservations: 0,
      children: new Set(),
      retired: new Map(),
      timer: null,
    };
    this.parents.set(credential.id, parent);
    parent.timer = setTimeout(
      () => void this.revoke(parent, 'the lease expired'),
      Math.max(0, parent.expiresAt - Date.now()),
    );

    const outcome = await this.deps.startDelegated(
      directory,
      { harness },
      {
        role: 'parent',
        hostArgs,
        codexHome,
        onSpawn: (process, pid) => {
          parent.channel = new ChildChannel(
            process,
            pid,
            { role: 'parent', hostArgs, ...(codexHome !== undefined && { codexHome }) },
            {
              onIncarnation: () => void this.revoke(parent, 'the parent runtime changed'),
              onClosed: (reason) => void this.revoke(parent, reason),
            },
            (sessionId, p) => this.deps.liveSession(sessionId)?.pid === p,
          );
        },
      },
    );
    if (!outcome.ok) {
      void this.revoke(parent, 'the parent did not start');
      throw new ToolError(outcome.error);
    }
    const channel: ChildChannel | null = parent.channel;
    const binding = channel
      ? await Promise.race([
          channel.bound,
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), SUBAGENT_LIMITS.bindTimeoutMs),
          ),
        ])
      : null;
    if (binding === null || binding.sessionId !== outcome.sessionId) {
      void this.revoke(parent, 'the parent did not bind');
      throw new ToolError('the parent started but did not bind; it has no delegation');
    }
    parent.sessionId = binding.sessionId;
    this.deps.log(`[Subagents] parent ${binding.sessionId.slice(0, 8)} enrolled (${harness})`);
    return {
      session_id: binding.sessionId,
      port: outcome.port,
      harness,
      expires_at: new Date(parent.expiresAt).toISOString(),
    };
  }

  /**
   * A delegated Codex parent's home: the one home the hub was told is verified, owner-provisioned
   * and private, apart from every ordinary home (not one of them, nor inside or around one), with
   * no app-server of its own yet, and reserved by no other live parent.
   */
  private checkCodexHome(value: unknown): string {
    const verified = this.deps.codexParentHome;
    if (verified === undefined) {
      throw new ToolError(
        'Codex parents are not enabled on this hub until their isolation is verified live; enroll a Claude parent (Codex workers are supported)',
      );
    }
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new ToolError('a Codex parent needs --codex-home, an owner-provisioned dedicated home');
    }
    let real: string;
    let stat: fs.Stats;
    try {
      real = fs.realpathSync(value);
      stat = fs.statSync(real);
    } catch {
      throw new ToolError('the Codex home does not exist');
    }
    if (real !== realpathOr(verified)) {
      throw new ToolError('that Codex home is not the one verified for delegated parents');
    }
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new ToolError('the Codex home must be a directory only you can use (chmod 700)');
    }
    const ordinaryHomes = this.deps.ordinaryCodexHomes();
    if (ordinaryHomes === null) {
      throw new ToolError(
        'the profile settings cannot be read, so the Codex home cannot be checked',
      );
    }
    for (const ordinary of ordinaryHomes) {
      if (overlaps(real, realpathOr(ordinary))) {
        throw new ToolError('the Codex home must be apart from every ordinary or profile home');
      }
    }
    // Its own app-server starts with this parent: one already listening (or a stale socket) is
    // shared with something else, or left by an earlier parent, so it is not this launch's own.
    if (existence(path.join(real, 'app-server-control', 'app-server-control.sock')) !== false) {
      throw new ToolError(
        'the Codex home already has an app-server control socket; stop that app-server first',
      );
    }
    for (const parent of this.parents.values()) {
      if (parent.revoked === null && parent.codexHome === real) {
        throw new ToolError('that Codex home is already reserved by a live parent');
      }
    }
    return real;
  }
}
