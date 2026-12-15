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
 * children stay live as ordinary sessions).
 *
 * Workers: at most four live or starting children per parent (reservations included), depth
 * one (a child gets no descriptor and has no spawning authority), each in a fresh worktree of the
 * parent's canonical repository, each launched at the host's child posture, which must be at or
 * below both the parent's posture and the host baseline. Every check runs before a port or a
 * worktree is allocated. No tool can answer a permission or clear the human latch.
 */

import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CreateSessionExtra } from '../server/client-message-events.ts';
import {
  type DelegatedHarness,
  HOST_CHILD_POSTURE,
  type PostureResolution,
  containmentRefusal,
  hostChildArgs,
  parseParentArgs,
  resolveParentPosture,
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
  initialTaskWindowMs: 5 * 60_000,
  rememberedSends: 256,
} as const;

/** What the hub hands the spawn path for a delegated launch. */
export interface DelegatedLaunch {
  readonly role: DelegationRole;
  readonly hostArgs: readonly string[];
  readonly codexHome?: string | undefined;
  /** Called right after the daemon process is spawned, with its IPC handle. */
  readonly onSpawn: (child: ChildProcess, pid: number) => void;
}

export type StartDelegated = (
  directory: string | undefined,
  extra: CreateSessionExtra,
  launch: DelegatedLaunch,
) => Promise<
  { ok: true; sessionId: string; port: number; directory?: string } | { ok: false; error: string }
>;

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
  /** The hub's ordinary Codex home (realpath), which a delegated parent's must differ from. */
  readonly ordinaryCodexHome: () => string;
  /** Resolve a directory to its repository's main worktree. */
  readonly resolveRepository: (
    directory: string,
  ) => Promise<{ ok: true; repository: string } | { ok: false; error: string }>;
  readonly log: (message: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly leaseMs?: number;
  /**
   * Whether Codex parents may enroll. Off unless the hub's environment sets
   * `REMI_SUBAGENTS_CODEX_PARENT=verified`: the card requires a live check of the dedicated
   * home (a sibling on the ordinary server, native fork and resume, thread rotation) before the
   * grant is enabled, and that check needs an owner-provisioned home (M1 report).
   */
  readonly codexParents?: boolean;
}

interface ParentRecord {
  readonly credential: Credential;
  readonly harness: DelegatedHarness;
  readonly directory: string;
  readonly repository: string;
  readonly posture: PostureResolution;
  readonly codexHome?: string | undefined;
  readonly files: readonly string[];
  readonly expiresAt: number;
  sessionId: string | null;
  channel: ChildChannel | null;
  revoked: string | null;
  shim: object | null;
  reservations: number;
  readonly children: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ChildRecord {
  readonly handle: string;
  readonly parent: ParentRecord;
  readonly harness: DelegatedHarness;
  readonly sessionId: string;
  readonly channel: ChildChannel;
  closed: string | null;
  /** Request id to result, for deduplication; a lost reply is remembered as `uncertain`. */
  readonly sends: Map<string, Promise<Record<string, unknown>>>;
}

class ToolError extends Error {}

const refused = (code: string, reason?: string): Record<string, unknown> => ({
  outcome: 'refused',
  code,
  ...(reason !== undefined && { reason }),
});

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
    for (const parent of this.parents.values()) this.revoke(parent, 'the hub stopped');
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
      this.revoke(parent, 'the lease expired');
      return 'the lease expired';
    }
    const binding = parent.channel?.current ?? null;
    if (parent.sessionId === null || binding === null) return 'the parent is not running';
    const live = this.deps.liveSession(parent.sessionId);
    if (live === null || live.pid !== binding.pid) {
      this.revoke(parent, 'the parent session ended');
      return 'the parent session ended';
    }
    return null;
  }

  private revoke(parent: ParentRecord, reason: string): void {
    if (parent.revoked !== null) return;
    parent.revoked = reason;
    if (parent.timer) clearTimeout(parent.timer);
    for (const file of parent.files) fs.rmSync(file, { force: true });
    this.server?.dropShims((id) => id === parent.credential.id);
    for (const handle of parent.children) {
      const child = this.children.get(handle);
      if (child) this.endChild(child, `the parent's delegation ended: ${reason}`);
    }
    this.deps.log(
      `[Subagents] parent ${parent.sessionId?.slice(0, 8) ?? 'pending'} revoked: ${reason}`,
    );
  }

  private endChild(child: ChildRecord, reason: string): void {
    if (child.closed !== null) return;
    child.closed = reason;
    // Best effort: the child ends its own delegation when the channel goes.
    void child.channel.request('close', {}, 2_000).finally(() => child.channel.close(reason));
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

  private ownedChild(parent: ParentRecord, args: Record<string, unknown>): ChildRecord {
    const handle = args['agent_id'];
    const child = isIdent(handle, 64) ? this.children.get(handle) : undefined;
    if (!child || child.parent !== parent) throw new ToolError('no such agent');
    return child;
  }

  // ------------------------------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------------------------------

  private async spawnAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const harness = args['harness'] ?? 'claude';
    if (harness !== 'claude' && harness !== 'codex') {
      return refused('unsupported', 'the harness must be claude or codex');
    }
    const task = args['task'];
    if (task !== undefined && agentTextRefusal(task) !== null) {
      return refused('malformed', agentTextRefusal(task) as string);
    }
    if (!this.deps.availableHarnesses().includes(harness)) {
      return refused('unavailable', `${harness} is not available on this machine`);
    }
    const live = [...parent.children].filter((h) => this.children.get(h)?.closed === null).length;
    if (live + parent.reservations >= SUBAGENT_LIMITS.childrenPerParent) {
      return refused('limit', `at most ${SUBAGENT_LIMITS.childrenPerParent} workers per parent`);
    }
    // Posture before any allocation (port, worktree, process).
    const posture = containmentRefusal(parent.posture, HOST_CHILD_POSTURE);
    if (posture !== null) return refused('posture', posture);

    parent.reservations++;
    let channel: ChildChannel | null = null;
    try {
      const branch = `remi-agent-${(parent.sessionId ?? 'x').slice(0, 8)}-${randomBytes(4).toString('hex')}`;
      const outcome = await this.deps.startDelegated(
        undefined,
        { harness, workspace: { repository: parent.repository, worktree: { branch } } },
        {
          role: 'child',
          hostArgs: hostChildArgs(harness),
          onSpawn: (process, pid) => {
            channel = new ChildChannel(
              process,
              pid,
              { role: 'child', hostArgs: hostChildArgs(harness) },
              {},
              (sessionId, p) => this.deps.liveSession(sessionId)?.pid === p,
            );
          },
        },
      );
      const opened = channel as ChildChannel | null;
      if (!outcome.ok) {
        opened?.close('the worker did not start');
        return refused('unavailable', outcome.error);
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
        sends: new Map(),
      };
      this.children.set(handle, child);
      parent.children.add(handle);
      opened.events.onClosed = (reason) => {
        if (child.closed === null) child.closed = reason;
      };
      // The parent may have lost its authority while the worker started.
      const why = this.authority(parent);
      if (why !== null) {
        this.endChild(child, why);
        return refused('revoked', why);
      }
      if (typeof task === 'string') void this.deliverInitialTask(child, task);
      this.deps.log(
        `[Subagents] worker ${handle} (${harness}) spawned for parent ${parent.sessionId?.slice(0, 8)}`,
      );
      return {
        outcome: 'accepted',
        agent_id: handle,
        session_id: binding.sessionId,
        harness,
        ...(outcome.directory !== undefined && { directory: outcome.directory }),
        initial_task: typeof task === 'string' ? 'pending' : 'none',
      };
    } finally {
      parent.reservations--;
    }
  }

  /** The initial task goes through the inbox like any message, once the worker is ready. */
  private async deliverInitialTask(child: ChildRecord, task: string): Promise<void> {
    const deadline = Date.now() + SUBAGENT_LIMITS.initialTaskWindowMs;
    const requestId = `initial-${child.handle}`;
    while (Date.now() < deadline && child.closed === null) {
      const result = await this.send(child, requestId, task);
      // Only a refusal wrote nothing; anything else (accepted, uncertain) is final. A worker that
      // is starting (no thread or input view yet), shows a dialog (folder trust), or is in a
      // person's hands keeps the task pending until the window ends.
      if (
        result['outcome'] !== 'refused' ||
        !['busy', 'prompt_up', 'human_active', 'unavailable'].includes(String(result['code']))
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  private send(
    child: ChildRecord,
    requestId: string,
    text: string,
  ): Promise<Record<string, unknown>> {
    const known = child.sends.get(requestId);
    if (known) return known;
    const result = (async (): Promise<Record<string, unknown>> => {
      const why = this.authority(child.parent);
      if (why !== null) return refused('revoked', why);
      if (child.closed !== null) return refused('closed', child.closed);
      const reply = await child.channel.request(
        'send',
        { requestId, parentSessionId: child.parent.sessionId, text },
        SUBAGENT_LIMITS.sendTimeoutMs,
      );
      if (!reply.ok) return { outcome: 'uncertain', reason: 'the worker channel was lost' };
      const value = reply.value['result'];
      if (!value || typeof value !== 'object') return { outcome: 'uncertain' };
      return value as Record<string, unknown>;
    })();
    child.sends.set(requestId, result);
    // A refusal wrote nothing, so the same request id may be tried again.
    void result.then((value) => {
      if (value['outcome'] === 'refused' && child.sends.get(requestId) === result) {
        child.sends.delete(requestId);
      }
    });
    while (child.sends.size > SUBAGENT_LIMITS.rememberedSends) {
      child.sends.delete(child.sends.keys().next().value as string);
    }
    return result;
  }

  private async sendMessage(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    const text = args['message'];
    const refusal = agentTextRefusal(text);
    if (refusal !== null) return refused('malformed', refusal);
    const requestId = args['request_id'];
    if (requestId !== undefined && !isIdent(requestId, 64)) {
      return refused('malformed', 'request_id must be up to 64 letters, digits, or ._:-');
    }
    return this.send(
      child,
      typeof requestId === 'string' ? `p-${requestId}` : `h-${randomBytes(9).toString('hex')}`,
      text as string,
    );
  }

  private async readMessages(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (child.closed !== null) return { closed: true, reason: child.closed, entries: [] };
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
    if (!reply.ok)
      return { closed: true, reason: child.closed ?? 'the worker channel was lost', entries: [] };
    const read = reply.value['read'] as Record<string, unknown> | undefined;
    if (!read) return refused('unavailable');
    if (read['kind'] === 'expired') return { expired: true, cursor: read['cursor'] };
    if (read['kind'] === 'invalid_cursor') return refused('malformed', 'unknown cursor');
    return { entries: read['entries'], cursor: read['cursor'], closed: read['closed'] === true };
  }

  private async waitAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    if (child.closed !== null) return { ready: true, closed: true, reason: child.closed };
    const cursor = args['cursor'];
    if (cursor !== undefined && typeof cursor !== 'string') return refused('malformed', 'cursor');
    const seconds = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 30;
    const timeoutMs = Math.max(0, Math.min(MAILBOX_LIMITS.waitMs, Math.floor(seconds * 1000)));
    const reply = await Promise.race([
      child.channel.request(
        'wait',
        { ...(cursor !== undefined && { cursor }), timeoutMs },
        timeoutMs + 5_000,
      ),
      new Promise<null>((resolve) =>
        signal.addEventListener('abort', () => resolve(null), { once: true }),
      ),
    ]);
    if (reply === null) return { ready: false, cancelled: true };
    if (!reply.ok)
      return { ready: true, closed: true, reason: child.closed ?? 'the worker channel was lost' };
    return { ready: reply.value['ready'] === true, closed: reply.value['closed'] === true };
  }

  private async closeAgent(
    parent: ParentRecord,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const child = this.ownedChild(parent, args);
    this.endChild(child, 'closed by the parent');
    return { closed: true };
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
        this.revoke(parent, 'revoked by the owner');
        return { revoked: true };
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
    if (harness !== 'claude' && harness !== 'codex')
      throw new ToolError('harness must be claude or codex');
    if (!this.deps.availableHarnesses().includes(harness)) {
      throw new ToolError(`${harness} is not available on this machine`);
    }
    const directory = args['directory'];
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw new ToolError('directory must be an absolute path');
    }
    const launchArgs = args['args'] ?? [];
    if (!Array.isArray(launchArgs) || !launchArgs.every((a) => typeof a === 'string')) {
      throw new ToolError('args must be a list of strings');
    }
    const parsed = parseParentArgs(harness, launchArgs as string[]);
    if (!parsed.ok) throw new ToolError(parsed.reason);
    const posture = resolveParentPosture(harness, launchArgs as string[], directory, this.deps.env);
    if (!posture.ok)
      throw new ToolError(`the parent's posture is not comparable: ${posture.reason}`);
    const repo = await this.deps.resolveRepository(directory);
    if (!repo.ok) throw new ToolError(repo.error);

    let codexHome: string | undefined;
    if (harness === 'codex') {
      if (this.deps.codexParents !== true) {
        throw new ToolError(
          'Codex parents are not enabled on this hub until their isolation is verified live; enroll a Claude parent (Codex workers are supported)',
        );
      }
      codexHome = this.checkCodexHome(args['codex_home']);
    }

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
    const hostArgs = [...(launchArgs as string[])];
    if (harness === 'claude') {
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
      posture,
      codexHome,
      files,
      expiresAt: Date.now() + (this.deps.leaseMs ?? SUBAGENT_LIMITS.leaseMs),
      sessionId: null,
      channel: null,
      revoked: null,
      shim: null,
      reservations: 0,
      children: new Set(),
      timer: null,
    };
    this.parents.set(credential.id, parent);
    parent.timer = setTimeout(
      () => this.revoke(parent, 'the lease expired'),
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
              onIncarnation: () => this.revoke(parent, 'the parent runtime changed'),
              onClosed: (reason) => this.revoke(parent, reason),
            },
            (sessionId, p) => this.deps.liveSession(sessionId)?.pid === p,
          );
        },
      },
    );
    if (!outcome.ok) {
      this.revoke(parent, 'the parent did not start');
      throw new ToolError(outcome.error);
    }
    const channel = parent.channel as ChildChannel | null;
    const binding = channel
      ? await Promise.race([
          channel.bound,
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), SUBAGENT_LIMITS.bindTimeoutMs),
          ),
        ])
      : null;
    if (binding === null || binding.sessionId !== outcome.sessionId) {
      this.revoke(parent, 'the parent did not bind');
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

  /** A delegated Codex parent's home: owner-provisioned, private, not the ordinary one, unshared. */
  private checkCodexHome(value: unknown): string {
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
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new ToolError('the Codex home must be a directory only you can use (chmod 700)');
    }
    let ordinary: string;
    try {
      ordinary = fs.realpathSync(this.deps.ordinaryCodexHome());
    } catch {
      ordinary = this.deps.ordinaryCodexHome();
    }
    if (real === ordinary) throw new ToolError('the Codex home must not be the ordinary one');
    // Its own app-server starts with this parent: one already listening (or a stale socket) is
    // shared with something else, or left by an earlier parent, so it is not this launch's own.
    try {
      fs.lstatSync(path.join(real, 'app-server-control', 'app-server-control.sock'));
      throw new ToolError(
        'the Codex home already has an app-server control socket; stop that app-server first',
      );
    } catch (error) {
      if (error instanceof ToolError) throw error;
    }
    for (const parent of this.parents.values()) {
      if (parent.revoked === null && parent.codexHome === real) {
        throw new ToolError('that Codex home is already reserved by a live parent');
      }
    }
    return real;
  }
}
