/**
 * Loopback HTTP hook listener and atomic `<cwd>/.agents/hooks.json` manager for
 * Antigravity (`agy 1.5.28`, Card A1).
 *
 * - Binds `127.0.0.1` on an ephemeral port (`0`), rejects any `Origin` header,
 *   and checks a per-session `x-remi-bridge-nonce` header (`timingSafeEqual`) stored in
 *   `0600` `<REMI_DIR>/hooks/agy-bridge-<sessionId>.json` (never in `childEnv`).
 * - Always manages `<cwd>/.agents/hooks.json` directly (`--settings` rejects hooks in `agy`)
 *   under an atomic lock, with explicit timeouts, exact `PreToolUse` matchers
 *   (`run_command|write_file|edit_file` always, held or observed; `ask_question` immediate `allow`
 *   + `terminalOnly`),
 *   dead-PID cleanup, and clean file/directory removal on `dispose()` / `uninstallSync()`.
 * - Deduplicates `PreToolUse` / `PostToolUse` by a composite key (normalized `conversationId`,
 *   subagent-vs-main role, tool name, and `toolCall.id`) and `Stop` per turn+execution
 *   so symlink + realpath `workspacePaths` never emit duplicate cards or pushes without
 *   cross-conversation collisions.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { UUID } from '@remi/shared';

import { isProcessAlive } from '../../session/process-alive.ts';
import type { AgyDecisions, AgyPreToolDecision } from './agy-decisions.ts';
import {
  AGY_HOOK_BRIDGE_FILENAME,
  buildAgyHookCommand,
  ensureAgyHookBridgeScript,
  ensurePrivateHooksDir,
} from './agy-hook-bridge.ts';

export const HELD_PRE_TOOL_MATCHER = 'run_command|write_file|edit_file';
const ASK_QUESTION_MATCHER = 'ask_question';
const POST_TOOL_MATCHER = 'run_command|write_file|edit_file|ask_question';
/**
 * The tools Remi installs a side-effect matcher for in every session, held or not. Never add one:
 * agy treats `ask` as neutral only for these. For `ask_question` it added a prompt, or left a
 * question waiting that was never drawn (`docs/unified-composer-characterization.md`, E3).
 */
const SIDE_EFFECT_TOOLS: readonly string[] = HELD_PRE_TOOL_MATCHER.split('|');
const HELD_PRE_TOOL_NAMES: ReadonlySet<string> = new Set(SIDE_EFFECT_TOOLS);

export type AgyPermissionCardsSetting = 'auto' | 'always' | 'never';

export interface ResolveAgyHeldMatcherInput {
  readonly permissionCards: AgyPermissionCardsSetting;
  readonly mode: string | null;
  readonly dangerouslySkipPermissions: boolean;
  readonly passThrough: boolean;
}

export interface ResolvedAgyHeldMatcher {
  readonly heldMatcher: string | null;
  /** True when `permission_cards = "auto"` omits holds on a local terminal without an explicit `--mode`. */
  readonly omittedForLocalAutoDefault: boolean;
}

/**
 * Resolve which `PreToolUse` side-effect tools Remi holds for the phone (#1881).
 *
 * A tool that is not held is observed: the hook answers `ask` at once, which leaves `agy`'s native
 * permission policy untouched instead of spamming phone cards in auto / skip-permissions mode.
 */
export function resolveAgyHeldMatcher(input: ResolveAgyHeldMatcherInput): ResolvedAgyHeldMatcher {
  if (input.permissionCards === 'never') {
    return { heldMatcher: null, omittedForLocalAutoDefault: false };
  }
  if (input.permissionCards === 'always') {
    return { heldMatcher: HELD_PRE_TOOL_MATCHER, omittedForLocalAutoDefault: false };
  }
  if (input.dangerouslySkipPermissions || input.mode === 'auto') {
    return { heldMatcher: null, omittedForLocalAutoDefault: false };
  }
  if (input.mode === 'accept-edits') {
    return { heldMatcher: 'run_command', omittedForLocalAutoDefault: false };
  }
  if (input.mode === 'plan' || input.mode === 'default') {
    return { heldMatcher: HELD_PRE_TOOL_MATCHER, omittedForLocalAutoDefault: false };
  }
  if (input.mode === null && input.passThrough) {
    return { heldMatcher: null, omittedForLocalAutoDefault: true };
  }
  return { heldMatcher: HELD_PRE_TOOL_MATCHER, omittedForLocalAutoDefault: false };
}

/**
 * Normalize an Antigravity conversation id (trimmed, lowercase) or return `null` when absent.
 */
export function normalizeConversationId(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  return trimmed === null ? null : trimmed.toLowerCase();
}

/**
 * Effective conversation id for foreign-conversation checks: normalized `conversationId`,
 * falling back to normalized `rootConversationId` when `conversationId` is absent.
 */
export function effectiveConversationId(payload: AgyHookPayload): string | null {
  return (
    normalizeConversationId(payload.conversationId) ??
    normalizeConversationId(payload.rootConversationId)
  );
}

/**
 * True when a hook payload comes from an agy subagent rather than the main agent (#1881).
 *
 * Verified live against agy 1.5.30 (2026-12-13, headless `-p` probe with a subagent): every
 * main-agent hook carries `conversationId === rootConversationId`, and every hook a
 * subagent fires (SessionStart, PreToolUse, PostToolUse, Stop) carries its own
 * `conversationId` with `rootConversationId` set to the main conversation. The rule is
 * deliberately conservative: only both ids present, non-empty after trimming, and
 * case-insensitively different count as a subagent, unless `conversationId` matches an
 * explicit `resumeConversationId` (`remi agy -r <id>`, whose persisted `rootConversationId`
 * may point to an earlier parent conversation). A payload missing either id stays classified
 * as a main-agent call (and is held when the resolved held matcher covers the tool); a real
 * main-agent prompt is never dropped by a field an older or newer agy omits.
 */
export function isSubagentCall(
  payload: AgyHookPayload,
  resumeConversationId?: string | null,
): boolean {
  const conversationId = normalizeConversationId(payload.conversationId);
  const rootConversationId = normalizeConversationId(payload.rootConversationId);
  if (conversationId === null || rootConversationId === null) {
    return false;
  }
  const resumed = normalizeConversationId(resumeConversationId);
  if (resumed !== null && conversationId === resumed) {
    return false;
  }
  return conversationId !== rootConversationId;
}
const REMI_HOOK_KEY_PREFIX = 'remi-bridge-';
const HOOKS_LOCK_NAME = '.remi-hooks.lock';
const BRIDGE_FILE_PREFIX = 'agy-bridge-';
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const DEDUP_MEMORY_MAX = 256;
const STALE_LOCK_AGE_MS = 5000;
const LOCK_WAIT_BUDGET_MS = 2000;

export interface AgyHookPayload {
  readonly conversationId?: string;
  readonly rootConversationId?: string;
  readonly workspacePaths?: readonly string[];
  readonly transcriptPath?: string;
  readonly artifactDirectoryPath?: string;
  readonly modelName?: string;
  readonly lastUserInput?: string;
  readonly hookEventName?: string;
  readonly cwd?: string;
  readonly stepIdx?: number;
  readonly invocationNum?: number;
  readonly initialNumSteps?: number;
  readonly executionNum?: number;
  readonly terminationReason?: string;
  readonly error?: string;
  readonly result?: string;
  readonly fullyIdle?: boolean;
  readonly continuationActive?: boolean;
  readonly toolCall?: {
    readonly id?: string;
    readonly name?: string;
    readonly args?: Readonly<Record<string, unknown>>;
  };
}

export class AgyUnscopedBridgeConflictError extends Error {
  constructor(readonly conflictingKeys: readonly string[]) {
    super(
      `Refusing to share workspace .agents/hooks.json with live unscoped remi agy hook ${conflictingKeys.length === 1 ? 'entry' : 'entries'} (${conflictingKeys.join(', ')}): an older remi agy session without instance isolation is still running in this directory. Stop the older remi agy session in this workspace first, or start this session in a separate worktree.`,
    );
    this.name = 'AgyUnscopedBridgeConflictError';
  }
}

export interface AgyHooksBridgeDeps {
  readonly sessionId: UUID;
  readonly workingDirectory: string;
  readonly hooksDir: string;
  readonly permissionTimeoutSec: number;
  /** Per-session `REMI_AGY_INSTANCE_ID` written to the bridge file for shared-workspace isolation (#1881). */
  readonly instanceId?: string;
  /**
   * The side-effect tools to hold for the phone (#1881). `undefined` defaults to
   * `HELD_PRE_TOOL_MATCHER`; `null` holds none. The others are observed.
   */
  readonly heldPreToolMatcher?: string | null;
  readonly resumeConversationId?: string | null;
  /**
   * Optional bound conversation id for this session. When it returns a non-empty id,
   * any non-subagent (foreign main) hook carrying a different `conversationId` (or
   * `rootConversationId` when `conversationId` is absent) is rejected before `onAnyHook`
   * or event dispatch (#1881).
   */
  readonly getBoundConversationId?: () => string | null;
  readonly decisions: AgyDecisions;
  readonly onAnyHook: (payload: AgyHookPayload) => void;
  readonly onSessionStart: (payload: AgyHookPayload) => void;
  readonly onPreInvocation: (payload: AgyHookPayload) => void;
  readonly onPostInvocation: (payload: AgyHookPayload) => void;
  readonly onPostToolUse: (payload: AgyHookPayload) => void;
  readonly onStop: (payload: AgyHookPayload) => void;
  readonly log: (message: string) => void;
  /** Test seam to customize runtime command prefixing. */
  readonly runtime?: { readonly envPrefix: string; readonly executable: string };
}

interface BridgeConfigFile {
  readonly url: string;
  readonly nonce: string;
  readonly pid: number;
  readonly instanceId: string;
}

interface AgyHookEntry {
  readonly type: 'command';
  readonly command: string;
  readonly timeout: number;
}

interface AgyMatcherGroup {
  readonly matcher: string;
  readonly hooks: AgyHookEntry[];
}

interface AgyNamedHookSpec {
  SessionStart?: AgyHookEntry[];
  PreInvocation?: AgyHookEntry[];
  PostInvocation?: AgyHookEntry[];
  PreToolUse?: AgyMatcherGroup[];
  PostToolUse?: AgyMatcherGroup[];
  Stop?: AgyHookEntry[];
}

export class AgyHooksBridge {
  readonly hookKey: string;
  readonly bridgeFilePath: string;
  readonly instanceId: string;
  private readonly heldPreToolMatcher: string | null;
  private readonly heldPreToolNames: ReadonlySet<string>;
  private readonly agentsDir: string;
  private readonly hooksJsonPath: string;
  private readonly lockPath: string;
  private readonly nonce: string;
  private server: http.Server | null = null;
  private bridgeScriptPath: string | null = null;
  private installed = false;
  private createdAgentsDir = false;
  private disposed = false;

  private turnSeq = 0;
  private lastSessionStartConversationId: string | null = null;
  private readonly inFlightPreToolUse = new Map<
    string,
    {
      readonly promise: Promise<AgyPreToolDecision>;
      waiters: number;
      abortTarget?: () => void;
    }
  >();
  private readonly completedPreToolUse = new Map<string, AgyPreToolDecision>();
  private readonly seenPostToolUseKeys = new Set<string>();
  private readonly seenStopKeys = new Set<string>();

  constructor(private readonly deps: AgyHooksBridgeDeps) {
    this.hookKey = `${REMI_HOOK_KEY_PREFIX}${deps.sessionId.slice(0, 8)}`;
    this.bridgeFilePath = path.join(deps.hooksDir, `${BRIDGE_FILE_PREFIX}${deps.sessionId}.json`);
    if (deps.instanceId !== undefined && deps.instanceId.trim().length === 0) {
      throw new Error('AgyHooksBridge instanceId must be a non-empty string');
    }
    this.instanceId = deps.instanceId ?? randomBytes(16).toString('hex');
    const rawMatcher =
      deps.heldPreToolMatcher === undefined ? HELD_PRE_TOOL_MATCHER : deps.heldPreToolMatcher;
    this.heldPreToolMatcher = rawMatcher !== null && rawMatcher.length > 0 ? rawMatcher : null;
    this.heldPreToolNames = new Set(
      this.heldPreToolMatcher === null ? [] : this.heldPreToolMatcher.split('|').filter(Boolean),
    );
    this.agentsDir = path.join(deps.workingDirectory, '.agents');
    this.hooksJsonPath = path.join(this.agentsDir, 'hooks.json');
    this.lockPath = path.join(this.agentsDir, HOOKS_LOCK_NAME);
    this.nonce = randomBytes(32).toString('hex');
  }

  get url(): string | null {
    const addr = this.server?.address();
    if (!addr || typeof addr === 'string') return null;
    return `http://127.0.0.1:${addr.port}/hook`;
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error('AgyHooksBridge is disposed');
    if (this.server !== null) return;

    ensurePrivateHooksDir(this.deps.hooksDir);
    purgeDeadBridgeFiles(this.deps.hooksDir);
    this.bridgeScriptPath = ensureAgyHookBridgeScript(this.deps.hooksDir);

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    try {
      const bridgeUrl = this.url;
      if (bridgeUrl === null) {
        throw new Error('Failed to bind Agy loopback hook server');
      }
      this.writeBridgeFile(bridgeUrl);
      this.installHooksJson();
    } catch (error) {
      if (this.createdAgentsDir && !this.installed) {
        this.tryRemoveEmptyAgentsDir();
      }
      this.uninstallSync();
      throw error;
    }
  }

  /** Idempotent synchronous cleanup of hooks.json, bridge auth file, and HTTP listener. */
  uninstallSync(): void {
    this.disposed = true;
    this.removeBridgeFile();

    if (this.installed) {
      try {
        this.removeHooksJsonKey();
      } catch (error) {
        this.deps.log(
          `[Agy] failed to remove .agents/hooks.json entry (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      this.installed = false;
    }

    if (this.server) {
      try {
        this.server.close();
        this.server.closeAllConnections?.();
      } catch {
        // Server may already be closed
      }
      this.server = null;
    }
  }

  private writeBridgeFile(url: string): void {
    const payload: BridgeConfigFile = {
      url,
      nonce: this.nonce,
      pid: process.pid,
      instanceId: this.instanceId,
    };
    const tmpPath = path.join(
      this.deps.hooksDir,
      `.${BRIDGE_FILE_PREFIX}${this.deps.sessionId}.tmp-${process.pid}`,
    );
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.bridgeFilePath);
  }

  private removeBridgeFile(): void {
    try {
      const stat = fs.lstatSync(this.bridgeFilePath);
      if (stat.isFile() || stat.isSymbolicLink()) {
        fs.unlinkSync(this.bridgeFilePath);
      }
    } catch {
      // Already deleted
    }
  }

  private installHooksJson(): void {
    const scriptPath = this.bridgeScriptPath;
    if (scriptPath === null) {
      throw new Error('Hook bridge script is not materialized');
    }

    const hadAgentsDir = fs.existsSync(this.agentsDir);
    if (!hadAgentsDir) {
      fs.mkdirSync(this.agentsDir, { recursive: true });
      this.createdAgentsDir = true;
    } else {
      const stat = fs.lstatSync(this.agentsDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing unsafe .agents path: ${this.agentsDir}`);
      }
    }

    let locked = false;
    try {
      this.withHooksLock(() => {
        const hooksDoc = this.readHooksJson();
        this.purgeDeadHookKeys(hooksDoc);

        const unscopedKeys = this.findLiveUnscopedHookKeys(hooksDoc);
        if (unscopedKeys.length > 0) {
          throw new AgyUnscopedBridgeConflictError(unscopedKeys);
        }

        const cmd = (event: string, observe = false): string =>
          buildAgyHookCommand({
            scriptPath,
            bridgeFilePath: this.bridgeFilePath,
            event,
            observe,
            ...(this.deps.runtime !== undefined ? { runtime: this.deps.runtime } : {}),
          });

        const heldTimeout = Math.max(this.deps.permissionTimeoutSec, 60);
        const preToolUseGroups: AgyMatcherGroup[] = [];
        if (this.heldPreToolMatcher !== null) {
          preToolUseGroups.push({
            matcher: this.heldPreToolMatcher,
            hooks: [{ type: 'command', command: cmd('PreToolUse'), timeout: heldTimeout }],
          });
        }
        const observedTools = SIDE_EFFECT_TOOLS.filter((tool) => !this.heldPreToolNames.has(tool));
        if (observedTools.length > 0) {
          preToolUseGroups.push({
            matcher: observedTools.join('|'),
            hooks: [{ type: 'command', command: cmd('PreToolUse', true), timeout: 5 }],
          });
        }
        preToolUseGroups.push({
          matcher: ASK_QUESTION_MATCHER,
          hooks: [{ type: 'command', command: cmd('PreToolUse'), timeout: 5 }],
        });
        const spec: AgyNamedHookSpec = {
          SessionStart: [{ type: 'command', command: cmd('SessionStart'), timeout: 5 }],
          PreInvocation: [{ type: 'command', command: cmd('PreInvocation'), timeout: 1 }],
          PostInvocation: [{ type: 'command', command: cmd('PostInvocation'), timeout: 1 }],
          PreToolUse: preToolUseGroups,
          PostToolUse: [
            {
              matcher: POST_TOOL_MATCHER,
              hooks: [{ type: 'command', command: cmd('PostToolUse'), timeout: 5 }],
            },
          ],
          Stop: [{ type: 'command', command: cmd('Stop'), timeout: 5 }],
        };

        hooksDoc[this.hookKey] = spec;
        this.writeHooksJson(hooksDoc);
        this.installed = true;
        locked = true;
      });
    } catch (error) {
      if (!locked && this.createdAgentsDir) {
        this.tryRemoveEmptyAgentsDir();
      }
      throw error;
    }
  }

  private removeHooksJsonKey(): void {
    try {
      const dirStat = fs.lstatSync(this.agentsDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Refusing unsafe .agents path: ${this.agentsDir}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    let deletedHooksFile = false;
    this.withHooksLock(() => {
      const hooksDoc = this.readHooksJson();
      if (!Object.hasOwn(hooksDoc, this.hookKey)) return;
      delete hooksDoc[this.hookKey];
      if (Object.keys(hooksDoc).length === 0) {
        fs.unlinkSync(this.hooksJsonPath);
        deletedHooksFile = true;
      } else {
        this.writeHooksJson(hooksDoc);
      }
    });

    if (deletedHooksFile && this.createdAgentsDir) {
      this.tryRemoveEmptyAgentsDir();
    }
  }

  private tryRemoveEmptyAgentsDir(): void {
    try {
      const dirStat = fs.lstatSync(this.agentsDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const remaining = fs.readdirSync(this.agentsDir);
      if (remaining.length === 0) {
        fs.rmdirSync(this.agentsDir);
      }
    } catch {
      // Best-effort repo cleanliness
    }
  }

  private withHooksLock(fn: () => void): void {
    const deadline = Date.now() + LOCK_WAIT_BUDGET_MS;
    const ownerId = randomBytes(12).toString('hex');
    const noFollow = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    let lockIdentity: { readonly ino: number; readonly dev: number } | null = null;

    while (lockIdentity === null) {
      try {
        const fd = fs.openSync(
          this.lockPath,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | noFollow,
          0o600,
        );
        try {
          lockIdentity = fs.fstatSync(fd);
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, owner: ownerId, at: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for ${this.lockPath}`);
        }
        if (this.tryBreakStaleLock()) continue;
        sleepSync(20);
      }
    }
    try {
      fn();
    } finally {
      try {
        const cur = fs.lstatSync(this.lockPath);
        if (
          !cur.isSymbolicLink() &&
          cur.isFile() &&
          cur.ino === lockIdentity.ino &&
          cur.dev === lockIdentity.dev
        ) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // Best effort
      }
    }
  }

  private tryBreakStaleLock(): boolean {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.lockPath);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing unsafe hooks lock path: ${this.lockPath}`);
    }

    let stale = Date.now() - stat.mtimeMs > STALE_LOCK_AGE_MS;
    try {
      const content = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(content) as { pid?: unknown; at?: unknown };
      const ownerPid = typeof parsed.pid === 'number' ? parsed.pid : null;
      const lockedAt = typeof parsed.at === 'number' ? parsed.at : stat.mtimeMs;
      const deadOwner = ownerPid !== null && !isProcessAlive(ownerPid);
      stale = deadOwner || Date.now() - lockedAt > STALE_LOCK_AGE_MS;
    } catch {
      // Malformed/incomplete lock file falls back to mtimeMs staleness window above
    }
    if (!stale) return false;

    try {
      const cur = fs.lstatSync(this.lockPath);
      if (cur.isSymbolicLink() || !cur.isFile()) {
        throw new Error(`Refusing unsafe hooks lock path: ${this.lockPath}`);
      }
      if (cur.ino !== stat.ino || cur.dev !== stat.dev) return false;
      fs.unlinkSync(this.lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
  }

  private readHooksJson(): Record<string, unknown> {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.hooksJsonPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing unsafe hooks.json path: ${this.hooksJsonPath}`);
    }
    const raw = fs.readFileSync(this.hooksJsonPath, 'utf8').trim();
    if (raw === '') return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${this.hooksJsonPath} must contain a JSON object`);
    }
    return parsed as Record<string, unknown>;
  }

  private writeHooksJson(doc: Record<string, unknown>): void {
    const tmpPath = path.join(this.agentsDir, `.hooks.json.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(tmpPath, this.hooksJsonPath);
  }

  private purgeDeadHookKeys(hooksDoc: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(hooksDoc)) {
      if (!key.startsWith(REMI_HOOK_KEY_PREFIX) || key === this.hookKey) continue;
      if (isHookSpecAlive(value)) continue;
      delete hooksDoc[key];
      this.deps.log(`[Agy] purged stale hook entry ${key}`);
    }
  }

  private findLiveUnscopedHookKeys(hooksDoc: Record<string, unknown>): string[] {
    const conflicting: string[] = [];
    for (const [key, value] of Object.entries(hooksDoc)) {
      if (!key.startsWith(REMI_HOOK_KEY_PREFIX) || key === this.hookKey) continue;
      if (!isHookSpecScoped(value)) {
        conflicting.push(key);
      }
    }
    return conflicting;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (this.disposed) {
      writeJson(res, 503, { error: 'bridge disposed' });
      return;
    }

    if (req.headers['origin'] !== undefined) {
      writeJson(res, 403, { error: 'Origin header rejected' });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const requestPath = (req.url ?? '').split('?')[0];
    if (requestPath !== '/hook') {
      writeJson(res, 404, { error: 'Not found' });
      return;
    }

    const headerNonce = req.headers['x-remi-bridge-nonce'];
    if (typeof headerNonce !== 'string' || !verifyNonce(this.nonce, headerNonce)) {
      writeJson(res, 403, { error: 'Unauthorized' });
      return;
    }

    let parsedBody: { event?: unknown; payload?: unknown };
    try {
      const raw = await readHttpBody(req, MAX_HTTP_BODY_BYTES);
      parsedBody = JSON.parse(raw) as { event?: unknown; payload?: unknown };
    } catch (error) {
      const status = error instanceof BodyTooLargeError ? 413 : 400;
      writeJson(res, status, { error: 'Invalid request body' });
      return;
    }

    const payload =
      parsedBody.payload &&
      typeof parsedBody.payload === 'object' &&
      !Array.isArray(parsedBody.payload)
        ? (parsedBody.payload as AgyHookPayload)
        : ({} as AgyHookPayload);
    const event =
      typeof parsedBody.event === 'string' && parsedBody.event.length > 0
        ? parsedBody.event
        : (payload.hookEventName ?? '');

    if (this.isForeignMainPayload(payload)) {
      const convId = effectiveConversationId(payload) ?? 'unknown';
      const boundConvId =
        normalizeConversationId(this.deps.getBoundConversationId?.()) ?? 'unknown';
      this.deps.log(
        `[Agy] ignoring ${event || 'hook'} for foreign conversation ${convId.slice(-8)} (bound to ${boundConvId.slice(-8)})`,
      );
      writeJson(res, 200, {});
      return;
    }

    try {
      this.deps.onAnyHook(payload);
    } catch (error) {
      this.deps.log(
        `[Agy] onAnyHook failed (${error instanceof Error ? error.name : typeof error})`,
      );
    }

    if (event === 'PreToolUse') {
      const decision = await this.dispatchPreToolUse(payload, res);
      if (!res.writableEnded && !res.destroyed) {
        writeJson(res, 200, decision);
      }
      return;
    }

    // #1883: a subagent's lifecycle hooks (verified live: agy 1.5.30 fires SessionStart,
    // PostToolUse and Stop for a subagent, with its own conversationId) describe the
    // subagent's turn, not the main session's. None of them may run a main-session
    // handler: a subagent Stop would release main holds (`handleStop`) and push a
    // turn-complete, a subagent SessionStart would set the session idle mid-turn, and
    // its PreInvocation/PostInvocation would restart the turn clock or bump `turnSeq`.
    // `onAnyHook` above still saw the payload (activity, and proof the hooks loaded);
    // the session itself refuses to bind a subagent's identity or transcript.
    if (this.isSubagentPayload(payload)) {
      if (event === 'SessionStart') {
        this.deps.log('[Agy] subagent conversation started; its hooks do not drive the session');
      }
      writeJson(res, 200, {});
      return;
    }

    if (event === 'PostToolUse') {
      this.dispatchPostToolUse(payload);
      writeJson(res, 200, {});
      return;
    }

    if (event === 'SessionStart') {
      const convId = normalizeConversationId(payload.conversationId);
      if (convId === null || convId !== this.lastSessionStartConversationId) {
        if (convId !== null) this.lastSessionStartConversationId = convId;
        this.safeNotify(() => this.deps.onSessionStart(payload));
      }
      writeJson(res, 200, {});
      return;
    }

    if (event === 'PreInvocation') {
      this.turnSeq += 1;
      this.deps.decisions.handlePreInvocation();
      this.safeNotify(() => this.deps.onPreInvocation(payload));
      writeJson(res, 200, {});
      return;
    }

    if (event === 'PostInvocation') {
      this.turnSeq += 1;
      this.safeNotify(() => this.deps.onPostInvocation(payload));
      writeJson(res, 200, {});
      return;
    }

    if (event === 'Stop') {
      const convId = normalizeConversationId(payload.conversationId) ?? 'default';
      const execNum = typeof payload.executionNum === 'number' ? payload.executionNum : 0;
      const stopKey = `${convId}:${this.turnSeq}:${execNum}`;
      if (!this.seenStopKeys.has(stopKey)) {
        rememberBounded(this.seenStopKeys, stopKey, DEDUP_MEMORY_MAX);
        this.deps.decisions.handleStop();
        this.safeNotify(() => this.deps.onStop(payload));
      }
      writeJson(res, 200, {});
      return;
    }

    writeJson(res, 200, {});
  }

  private isSubagentPayload(payload: AgyHookPayload): boolean {
    return isSubagentCall(payload, this.deps.resumeConversationId);
  }

  private isForeignMainPayload(payload: AgyHookPayload): boolean {
    if (this.isSubagentPayload(payload)) return false;
    const boundConvId = normalizeConversationId(this.deps.getBoundConversationId?.());
    if (boundConvId === null) return false;
    const convId = effectiveConversationId(payload);
    return convId !== null && convId !== boundConvId;
  }

  private dispatchPostToolUse(payload: AgyHookPayload): void {
    const toolCallId = nonEmptyString(payload.toolCall?.id);
    if (toolCallId !== null) {
      const toolName = nonEmptyString(payload.toolCall?.name) ?? '';
      const cacheKey = toolCallCacheKey({
        payload,
        isSubagent: this.isSubagentPayload(payload),
        toolName,
        toolCallId,
      });
      if (this.seenPostToolUseKeys.has(cacheKey)) return;
      rememberBounded(this.seenPostToolUseKeys, cacheKey, DEDUP_MEMORY_MAX);
      this.deps.decisions.handlePostToolUse(toolCallId);
    }
    this.safeNotify(() => this.deps.onPostToolUse(payload));
  }

  private async dispatchPreToolUse(
    payload: AgyHookPayload,
    res: http.ServerResponse,
  ): Promise<AgyPreToolDecision> {
    const toolName = nonEmptyString(payload.toolCall?.name) ?? '';
    const toolCallId = nonEmptyString(payload.toolCall?.id);
    const rawArgs = payload.toolCall?.args;
    const args: Readonly<Record<string, unknown>> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const subagent = this.isSubagentPayload(payload);
    const cacheKey =
      toolCallId !== null
        ? toolCallCacheKey({ payload, isSubagent: subagent, toolName, toolCallId })
        : null;

    if (cacheKey !== null) {
      const cached = this.completedPreToolUse.get(cacheKey);
      if (cached !== undefined) return cached;

      const existing = this.inFlightPreToolUse.get(cacheKey);
      if (existing !== undefined) {
        existing.waiters += 1;
        this.watchResponseClose(res, () => {
          existing.waiters -= 1;
          if (existing.waiters <= 0) existing.abortTarget?.();
        });
        return existing.promise;
      }
    }

    // A subagent's call never becomes a card (#1881), the agy counterpart of ADR 0004
    // "subagent permissions follow the terminal": agy fires PreToolUse before its own
    // permission policy, so a held card here would ask the phone about calls agy may
    // never prompt for. A held tool gets `ask` at once (agy applies its own policy at the
    // terminal); ask_question gets `allow` with no terminalOnly card, the same pass-through
    // the main agent's question gets minus the card. Cached under the scoped key so a
    // symlink+realpath double fire logs and answers once.
    if (subagent && (toolName === 'ask_question' || HELD_PRE_TOOL_NAMES.has(toolName))) {
      const decision: AgyPreToolDecision =
        toolName === 'ask_question' ? { decision: 'allow' } : { decision: 'ask' };
      if (cacheKey !== null) {
        rememberMapBounded(this.completedPreToolUse, cacheKey, decision, DEDUP_MEMORY_MAX);
      }
      this.deps.log(`[Agy] subagent ${toolName} left to the terminal (no card)`);
      return decision;
    }

    if (toolName === 'ask_question') {
      const decision = this.deps.decisions.presentAskQuestion({
        toolCallId: toolCallId ?? '',
        toolName,
        args,
      });
      if (cacheKey !== null) {
        rememberMapBounded(this.completedPreToolUse, cacheKey, decision, DEDUP_MEMORY_MAX);
      }
      return decision;
    }

    if (!this.heldPreToolNames.has(toolName)) {
      if (!HELD_PRE_TOOL_NAMES.has(toolName)) return { decision: 'ask' };
      const decision = this.deps.decisions.observePreToolUse({
        toolCallId: toolCallId ?? '',
        toolName,
        args,
      });
      // A second delivery of the same call must not reopen it after its `PostToolUse`.
      if (cacheKey !== null) {
        rememberMapBounded(this.completedPreToolUse, cacheKey, decision, DEDUP_MEMORY_MAX);
      }
      return decision;
    }

    let abortHold: (() => void) | undefined;
    let trackedEntry:
      | {
          promise: Promise<AgyPreToolDecision>;
          waiters: number;
          abortTarget?: () => void;
        }
      | undefined;

    const decisionPromise = this.deps.decisions.holdPreToolUse(
      { toolCallId: toolCallId ?? '', toolName, args },
      (onAbort) => {
        abortHold = onAbort;
        if (trackedEntry) {
          trackedEntry.abortTarget = onAbort;
        }
        this.watchResponseClose(res, () => {
          if (!trackedEntry) {
            onAbort();
            return;
          }
          trackedEntry.waiters -= 1;
          if (trackedEntry.waiters <= 0) {
            (trackedEntry.abortTarget ?? abortHold)?.();
          }
        });
      },
    );

    if (cacheKey !== null) {
      trackedEntry = {
        promise: decisionPromise,
        waiters: 1,
        ...(abortHold !== undefined ? { abortTarget: abortHold } : {}),
      };
      this.inFlightPreToolUse.set(cacheKey, trackedEntry);
    }

    try {
      const decision = await decisionPromise;
      if (cacheKey !== null) {
        rememberMapBounded(this.completedPreToolUse, cacheKey, decision, DEDUP_MEMORY_MAX);
      }
      return decision;
    } finally {
      if (cacheKey !== null) {
        this.inFlightPreToolUse.delete(cacheKey);
      }
    }
  }

  private watchResponseClose(res: http.ServerResponse, onPrematureClose: () => void): void {
    res.once('close', () => {
      if (!res.writableEnded) {
        onPrematureClose();
      }
    });
  }

  private safeNotify(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.deps.log(
        `[Agy] hook listener failed (${error instanceof Error ? error.name : typeof error})`,
      );
    }
  }
}

class BodyTooLargeError extends Error {}

function readHttpBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(new BodyTooLargeError('Body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.once('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function verifyNonce(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toolCallCacheKey(params: {
  readonly payload: AgyHookPayload;
  readonly isSubagent: boolean;
  readonly toolName: string;
  readonly toolCallId: string;
}): string {
  const convId = normalizeConversationId(params.payload.conversationId) ?? '';
  const role = params.isSubagent ? 'subagent' : 'main';
  return JSON.stringify([convId, role, params.toolName, params.toolCallId]);
}

function rememberBounded(set: Set<string>, value: string, max: number): void {
  set.add(value);
  if (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function rememberMapBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function collectCommandsFromSpec(spec: unknown): string[] {
  const commands: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec['command'] === 'string') commands.push(rec['command']);
    for (const val of Object.values(rec)) visit(val);
  };
  visit(spec);
  return commands;
}

function tokenizeShellCommand(cmd: string): string[] {
  const matches = cmd.match(/'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"|\S+/g);
  if (!matches) return [];
  return matches.map((token) => unquoteShellToken(token));
}

function parseBridgeCommandTarget(
  cmd: string,
): { readonly scriptPath: string; readonly bridgeFilePath: string } | null {
  const tokens = tokenizeShellCommand(cmd);
  const flagIdx = tokens.indexOf('--bridge-file');
  if (flagIdx < 1 || flagIdx + 1 >= tokens.length) return null;
  const scriptPath = tokens[flagIdx - 1];
  const bridgeFilePath = tokens[flagIdx + 1];
  if (!scriptPath || !bridgeFilePath) return null;
  return { scriptPath, bridgeFilePath };
}

function extractBridgeFilesFromSpec(spec: unknown): string[] {
  const found = new Set<string>();
  for (const cmd of collectCommandsFromSpec(spec)) {
    const target = parseBridgeCommandTarget(cmd);
    if (target) found.add(target.bridgeFilePath);
  }
  return [...found];
}

function unquoteShellToken(token: string): string {
  if (token.startsWith("'") && token.endsWith("'")) {
    return token.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return token;
}

function readLiveBridgeConfig(bridgePath: string): { pid: number; instanceId?: unknown } | null {
  try {
    const stat = fs.lstatSync(bridgePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(bridgePath, 'utf8')) as {
      pid?: unknown;
      instanceId?: unknown;
    };
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      !isProcessAlive(parsed.pid)
    ) {
      return null;
    }
    return { pid: parsed.pid, instanceId: parsed.instanceId };
  } catch {
    return null;
  }
}

function isBridgeFileAlive(bridgePath: string): boolean {
  return readLiveBridgeConfig(bridgePath) !== null;
}

function isBridgeFileScopedAndAlive(bridgePath: string): boolean {
  const cfg = readLiveBridgeConfig(bridgePath);
  return cfg !== null && typeof cfg.instanceId === 'string' && cfg.instanceId.trim().length > 0;
}

function isHookSpecAlive(spec: unknown): boolean {
  const bridgeFiles = extractBridgeFilesFromSpec(spec);
  if (bridgeFiles.length === 0) return false;
  return bridgeFiles.some((file) => isBridgeFileAlive(file));
}

function isHookSpecScoped(spec: unknown): boolean {
  const commands = collectCommandsFromSpec(spec);
  if (commands.length === 0) return false;
  for (const cmd of commands) {
    const target = parseBridgeCommandTarget(cmd);
    if (target === null) return false;
    if (path.basename(target.scriptPath) !== AGY_HOOK_BRIDGE_FILENAME) return false;
    if (!isBridgeFileScopedAndAlive(target.bridgeFilePath)) return false;
  }
  return true;
}

function purgeDeadBridgeFiles(hooksDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(hooksDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(BRIDGE_FILE_PREFIX) || !name.endsWith('.json')) continue;
    const filePath = path.join(hooksDir, name);
    if (!isBridgeFileAlive(filePath)) {
      try {
        const stat = fs.lstatSync(filePath);
        if (stat.isFile()) fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup races
      }
    }
  }
}
