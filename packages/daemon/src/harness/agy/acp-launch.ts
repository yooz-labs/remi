/**
 * The opt-in Antigravity ACP launch (Card A3b): everything that must hold before `agy acp`
 * starts, and the headless session it produces.
 *
 * Before any process: the caller passed no Antigravity flags (only a resume of a stored ACP
 * session); `[agy] acp_home` names an owner-provisioned, isolated agy home (Q2); a host-local
 * qualification receipt exists, is this user's, private, well formed, pins that home, and still
 * matches the binary, the strict settings and the user configuration; and the workspace has no
 * customization agy would run (Q1). A resume loads only an ACP session remi itself created in
 * this same canonical workspace under the same qualified binary and settings.
 *
 * The launch arguments are fixed (`acp --stdio --process-per-session`), the binary is the
 * receipt's real path, and the environment is the qualified allowlist with `HOME` set to the
 * agy home; remi's secrets, `REMI_*` and `REMI_AGY_INSTANCE_ID` never reach it.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ResolvedBy, UUID } from '@remi/shared';
import { boundedEscape, generateId, now, pushProse } from '@remi/shared';
import type { Message } from '@remi/shared';

import type { HarnessLaunchContext, HeadlessHarnessSession } from '../types.ts';
import {
  AGY_ACP_ARGS,
  AGY_SETTINGS_RELATIVE,
  type AcpQualificationReceipt,
  buildAcpEnv,
  checkAcpSettingsPolicy,
  checkAcpWorkspace,
  readAcpReceipt,
  readUserConfig,
  validateOwnerAgyHome,
  verifyAcpReceipt,
} from './acp-qualification.ts';
import { AcpAgySession, type AcpMcpServer, AcpSetupError } from './acp-session.ts';
import type { AgyLaunchDeps } from './agy-session.ts';
import { AgyLaunchRefusal } from './agy-session.ts';

/** Host configuration for ACP launches. */
export interface AgyAcpOptions {
  /** `[agy] acp_home`; absent keeps ACP unavailable. */
  readonly acpHome: string | undefined;
  /** `<remi state dir>/agy-acp/receipt.json`. */
  readonly receiptPath: string;
  /** `<remi state dir>/agy-acp/sessions.json`: the ACP sessions remi created. */
  readonly ledgerPath: string;
  /** A private directory for agy's TMPDIR, one subdirectory per launch. */
  readonly tmpRoot: string;
  /** The person's everyday home, which an ACP home must be apart from. */
  readonly everydayHome: string;
  /** The parent environment the allowlist reads from. */
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly remiVersion?: string;
  /** Test seam for the prompt deadline; production uses the session default. */
  readonly promptTimeoutMs?: number;
}

export type AcpLaunchCheck =
  | {
      readonly ok: true;
      readonly receipt: AcpQualificationReceipt;
      readonly home: string;
      readonly canonicalCwd: string;
      readonly loadSessionId: string | null;
    }
  | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string };

const RESUME_FLAGS = new Set(['-r', '--resume', '--conversation']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The only caller arguments an ACP launch takes: nothing, or one resume of a stored session. */
export function parseAcpArgs(
  args: readonly string[],
): { ok: true; resume: string | null } | { ok: false; message: string } {
  if (args.length === 0) return { ok: true, resume: null };
  let flag: string | undefined;
  let value: string | undefined;
  if (args.length === 1) {
    const eq = (args[0] as string).indexOf('=');
    if (eq > 0) {
      flag = (args[0] as string).slice(0, eq);
      value = (args[0] as string).slice(eq + 1);
    }
  } else if (args.length === 2) {
    flag = args[0];
    value = args[1];
  }
  if (flag !== undefined && RESUME_FLAGS.has(flag) && value !== undefined && UUID_RE.test(value)) {
    return { ok: true, resume: value.toLowerCase() };
  }
  return {
    ok: false,
    message:
      'remi agy --backend acp takes no Antigravity arguments (the launch is fixed); only `-r <ACP session id>` of a session remi started over ACP.',
  };
}

// ---------------------------------------------------------------------------
// The ledger of ACP sessions remi created

export interface AcpLedgerEntry {
  readonly acpSessionId: string;
  readonly cwd: string;
  readonly binarySha256: string;
  readonly settingsSha256: string;
  readonly createdAt: string;
}

const LEDGER_MAX = 200;

/** Read the ledger; a missing file is empty, anything malformed or not private is a refusal. */
export function readAcpLedger(path: string): AcpLedgerEntry[] | { refused: string } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? [] : { refused: `the ACP session ledger is unreadable (${code})` };
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) {
      return { refused: 'the ACP session ledger is not a private file of this user' };
    }
    text = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return { refused: 'the ACP session ledger is malformed' };
    const entries = parsed.filter(
      (e): e is AcpLedgerEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof e.acpSessionId === 'string' &&
        typeof e.cwd === 'string' &&
        typeof e.binarySha256 === 'string' &&
        typeof e.settingsSha256 === 'string' &&
        typeof e.createdAt === 'string',
    );
    if (entries.length !== parsed.length) return { refused: 'the ACP session ledger is malformed' };
    return entries;
  } catch {
    return { refused: 'the ACP session ledger is malformed' };
  }
}

export function appendAcpLedger(path: string, entry: AcpLedgerEntry): void {
  const current = readAcpLedger(path);
  const entries = Array.isArray(current) ? current : [];
  const next = [...entries.filter((e) => e.acpSessionId !== entry.acpSessionId), entry].slice(
    -LEDGER_MAX,
  );
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.sessions.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // never created
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The checks

/** Everything before the process. Fails closed with the reason; never changes the workspace. */
export function checkAcpLaunch(
  opts: AgyAcpOptions,
  userArgs: readonly string[],
  workingDirectory: string,
): AcpLaunchCheck {
  const refuse = (message: string, exitCode: 1 | 2 = 1): AcpLaunchCheck => ({
    ok: false,
    exitCode,
    message: `remi agy --backend acp: ${message}`,
  });
  const args = parseAcpArgs(userArgs);
  if (!args.ok) return { ok: false, exitCode: 2, message: args.message };
  if (opts.acpHome === undefined) {
    return refuse('set [agy] acp_home to an owner-provisioned, signed-in agy home first.', 2);
  }
  const home = validateOwnerAgyHome(opts.acpHome, { everydayHome: opts.everydayHome });
  if (!home.ok) return refuse(`[agy] acp_home is not usable: ${home.reason}.`);
  const receipt = readAcpReceipt(opts.receiptPath);
  if ('refused' in receipt) {
    return refuse(
      `no usable qualification receipt (${receipt.refused}); run the ACP policy qualification for this home first.`,
    );
  }
  if (receipt.home !== home.home) return refuse('the qualification receipt is for another home.');
  const verified = verifyAcpReceipt(receipt, { binaryPath: receipt.binary.path, home: home.home });
  if (!verified.ok) {
    return refuse(`the qualified setup changed (${verified.reason}); qualify it again.`);
  }
  const workspace = checkAcpWorkspace(workingDirectory);
  if (!workspace.ok) {
    return refuse(
      `the workspace has Antigravity customization remi does not allow (${workspace.reason}: ${boundedEscape(workspace.detail, 120)}); nothing was changed.`,
    );
  }
  if (args.resume !== null) {
    const ledger = readAcpLedger(opts.ledgerPath);
    if (!Array.isArray(ledger)) return refuse(`${ledger.refused}.`);
    const entry = ledger.find((e) => e.acpSessionId === args.resume);
    if (entry === undefined) {
      return refuse('that id is not an Antigravity ACP session remi started; it was not loaded.');
    }
    if (entry.cwd !== workspace.canonicalCwd) {
      return refuse('that ACP session belongs to another workspace; it was not loaded.');
    }
    if (
      entry.binarySha256 !== receipt.binary.sha256 ||
      entry.settingsSha256 !== receipt.settings.sha256
    ) {
      return refuse('that ACP session was started under another qualified setup; not loaded.');
    }
  }
  return {
    ok: true,
    receipt,
    home: home.home,
    canonicalCwd: workspace.canonicalCwd,
    loadSessionId: args.resume,
  };
}

/**
 * The per-prompt policy recheck: cheap enough for every send. The settings bytes and policy and
 * the user configuration are re-read; the binary is compared by identity and size and time
 * (a full re-hash runs at launch). Returns the reason when anything differs.
 */
export function makeAcpPolicyCheck(receipt: AcpQualificationReceipt): () => string | null {
  let binaryStat: { ino: number; size: number; mtimeMs: number } | null = null;
  try {
    const st = statSync(receipt.binary.path);
    binaryStat = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    binaryStat = null;
  }
  return () => {
    try {
      if (binaryStat === null) return 'binary missing';
      const st = statSync(receipt.binary.path);
      if (
        st.ino !== binaryStat.ino ||
        st.size !== binaryStat.size ||
        st.mtimeMs !== binaryStat.mtimeMs
      ) {
        return 'binary changed';
      }
      const settingsPath = join(receipt.home, AGY_SETTINGS_RELATIVE);
      if (lstatSync(settingsPath).isSymbolicLink()) return 'settings is a link';
      // One read: the bytes parsed are the bytes hashed.
      const bytes = readFileSync(settingsPath);
      const policy = checkAcpSettingsPolicy(JSON.parse(bytes.toString('utf8')));
      if (policy !== null) return policy;
      if (createHash('sha256').update(bytes).digest('hex') !== receipt.settings.sha256) {
        return 'settings differ';
      }
      const userConfig = readUserConfig(receipt.home);
      if ('refused' in userConfig) return String(userConfig.refused);
      const names = Object.keys(userConfig);
      if (
        names.length !== Object.keys(receipt.userConfig).length ||
        names.some((n) => userConfig[n] !== receipt.userConfig[n])
      ) {
        return 'user config differs';
      }
      return null;
    } catch {
      return 'the qualified setup could not be read';
    }
  };
}

// ---------------------------------------------------------------------------
// The session

export interface AgyAcpLaunchDeps
  extends Pick<
    AgyLaunchDeps,
    | 'sessionRegistry'
    | 'sessionStore'
    | 'bindingStore'
    | 'liveSessionsRegistry'
    | 'currentPort'
    | 'cleanup'
    | 'legacyWriters'
    | 'maxBulletLength'
    | 'onQuestionResolved'
    | 'log'
    | 'turnEvents'
    | 'profileMetadata'
  > {
  readonly acp: AgyAcpOptions;
  /** The MCP servers to enroll for a qualified ACP parent (M1); empty otherwise. */
  readonly mcpServers?: (ctx: HarnessLaunchContext) => readonly AcpMcpServer[];
  /** End the daemon once the ACP process ended (default `process.exit`). */
  readonly exitProcess?: (code: number) => void;
}

const AGENT_NAME = 'Antigravity';

export function createAgyAcpSession(
  deps: AgyAcpLaunchDeps,
  ctx: HarnessLaunchContext,
): HeadlessHarnessSession {
  const { sessionId, messageApi } = ctx;
  const log = (message: string): void => deps.log(`[AgyAcp] ${message}`);
  if (ctx.passThrough) {
    throw new AgyLaunchRefusal(
      'remi agy --backend acp runs without a terminal; start it with --daemon (or from the hub).',
      2,
    );
  }
  const checked = checkAcpLaunch(deps.acp, ctx.extraArgs, ctx.workingDirectory);
  if (!checked.ok) throw new AgyLaunchRefusal(checked.message, checked.exitCode);
  const writers = deps.legacyWriters();
  if (writers.length > 0) {
    throw new AgyLaunchRefusal(
      'remi agy will not start: an older remi is running that would erase the Antigravity session id from sessions.json. Run `remi stop --all`, then start again.',
      1,
    );
  }

  deps.bindingStore.preAssign({
    remiSessionId: sessionId,
    claudeSessionId: null,
    harness: 'agy',
    harnessSessionId: checked.loadSessionId,
    projectPath: ctx.workingDirectory,
    port: deps.currentPort(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    exitedAt: null,
    exitCode: null,
    ...deps.profileMetadata,
  });

  const tmpDir = join(deps.acp.tmpRoot, sessionId);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  let disposed = false;
  let turnStartedAt: number | null = null;

  const sendSystemMessage = (content: string): void => {
    if (disposed) return;
    const stamp = now();
    const message: Message = {
      id: generateId(),
      sessionId,
      sender: 'system',
      content,
      createdAt: stamp,
      state: 'sent',
      stateChangedAt: stamp,
      isEditing: false,
    };
    try {
      messageApi.handleMessage(message);
    } catch {
      log('could not send a notice');
    }
  };

  const session = new AcpAgySession({
    sessionId,
    launch: {
      command: checked.receipt.binary.path,
      args: AGY_ACP_ARGS,
      env: buildAcpEnv(deps.acp.env(), checked.home, tmpDir),
    },
    workingDirectory: ctx.workingDirectory,
    loadSessionId: checked.loadSessionId,
    mcpServers: deps.mcpServers?.(ctx) ?? [],
    checkPolicy: makeAcpPolicyCheck(checked.receipt),
    readBinding: () => deps.bindingStore.getIdentity(sessionId),
    sessionRegistry: deps.sessionRegistry,
    present: (question, opts) => messageApi.handleQuestion(question, opts),
    onQuestionResolved: (sid: UUID, qid: UUID, reason, resolvedBy?: ResolvedBy) =>
      deps.onQuestionResolved(sid, qid, reason, resolvedBy),
    onStatus: (status) => {
      if (status === 'thinking' && turnStartedAt === null) turnStartedAt = Date.now();
      try {
        messageApi.handleStatusChange(status);
      } catch {
        log('could not report status');
      }
    },
    emitTranscript: (message) => {
      if (!disposed) ctx.sendAndRecord(message);
    },
    onSystemNotice: sendSystemMessage,
    onBound: (acpSessionId) => {
      try {
        deps.bindingStore.updateHarnessIdentity(sessionId, 'agy', acpSessionId);
      } catch {
        log('could not record the ACP session id');
      }
      if (checked.loadSessionId === null) {
        try {
          appendAcpLedger(deps.acp.ledgerPath, {
            acpSessionId: acpSessionId.toLowerCase(),
            cwd: checked.canonicalCwd,
            binarySha256: checked.receipt.binary.sha256,
            settingsSha256: checked.receipt.settings.sha256,
            createdAt: new Date().toISOString(),
          });
        } catch {
          log('could not record the ACP session in the ledger; it cannot be resumed');
        }
      }
    },
    onTurnEnd: ({ stopReason, lastAssistantMessage }) => {
      const elapsedMs = turnStartedAt === null ? undefined : Date.now() - turnStartedAt;
      turnStartedAt = null;
      const turnEvents = deps.turnEvents;
      if (!turnEvents) return;
      if (stopReason === 'cancelled') {
        turnEvents.turnSucceeded(sessionId);
        return;
      }
      const prose =
        lastAssistantMessage !== undefined && lastAssistantMessage.trim().length > 0
          ? pushProse(lastAssistantMessage)
          : undefined;
      turnEvents.turnCompleted({
        sessionId,
        eventId: `agy-acp:${session.boundSessionId ?? sessionId}:${Date.now()}`,
        elapsedMs,
        lastAssistantMessage: prose && prose.trim().length > 0 ? prose : undefined,
        reentry: false,
      });
      turnEvents.turnSucceeded(sessionId);
    },
    onTurnFailed: (reason) => {
      turnStartedAt = null;
      deps.turnEvents?.turnFailed({
        sessionId,
        error: reason === 'uncertain' ? 'UNCERTAIN' : 'ERROR',
        errorDetails: boundedEscape(reason, 140),
        agentName: AGENT_NAME,
      });
    },
    onExit: (code) => {
      log(`the Antigravity ACP process exited (${code ?? 'signal'})`);
      deps.sessionRegistry.handlePTYExit(sessionId);
      try {
        deps.sessionStore.markExited(sessionId, code);
      } catch {
        log('could not record the exit');
      }
      try {
        deps.liveSessionsRegistry.markClaudeChildExited(sessionId);
      } catch {
        log('could not record the child exit');
      }
      const exit = deps.exitProcess ?? ((c: number) => process.exit(c));
      deps
        .cleanup()
        .then(() => exit(0))
        .catch(() => exit(1));
    },
    log: deps.log,
    maxBulletLength: deps.maxBulletLength(),
    ...(deps.acp.remiVersion !== undefined && { clientVersion: deps.acp.remiVersion }),
    ...(deps.acp.promptTimeoutMs !== undefined && { promptTimeoutMs: deps.acp.promptTimeoutMs }),
  });

  deps.sessionRegistry.setQuestionEvictionGuard(sessionId, (id) => session.decisions.isHeld(id));

  return {
    runtime: session.runtime,
    decisions: session.decisions,
    chat: session.chat,
    // A capability: busy, a held decision and the route are enforced at the send.
    acceptsTypedChat: true,
    promptWriter: session.writer,
    start: async () => {
      try {
        await session.start();
      } catch (error) {
        if (error instanceof AcpSetupError) throw new AgyLaunchRefusal(error.message, 1);
        throw error;
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      session.dispose();
    },
  };
}

/**
 * The host's ACP qualification alone (no workspace, no arguments), for M1's posture comparison:
 * the hub and a delegated worker read it the same way. The settings and binary hashes are the
 * receipt's, once the receipt still matches what is on disk.
 */
export function acpQualification(
  opts: AgyAcpOptions,
):
  | { readonly ok: true; readonly binarySha256: string; readonly settingsSha256: string }
  | { readonly ok: false; readonly reason: string } {
  if (opts.acpHome === undefined) return { ok: false, reason: '[agy] acp_home is not set' };
  const home = validateOwnerAgyHome(opts.acpHome, { everydayHome: opts.everydayHome });
  if (!home.ok) return { ok: false, reason: home.reason };
  const receipt = readAcpReceipt(opts.receiptPath);
  if ('refused' in receipt) return { ok: false, reason: receipt.refused };
  if (receipt.home !== home.home) return { ok: false, reason: 'the receipt is for another home' };
  const verified = verifyAcpReceipt(receipt, { binaryPath: receipt.binary.path, home: home.home });
  if (!verified.ok) return { ok: false, reason: verified.reason };
  return { ok: true, binarySha256: receipt.binary.sha256, settingsSha256: receipt.settings.sha256 };
}

/** A3b: the MCP server a delegated ACP parent enrolls, from the hub's host arguments, or none. */
export function parseAcpMcpHostArgs(
  hostArgs: readonly string[] | undefined,
  flag: string,
): AcpMcpServer[] {
  if (hostArgs === undefined || hostArgs.length === 0) return [];
  if (hostArgs.length !== 2 || hostArgs[0] !== flag) {
    throw new AgyLaunchRefusal('the hub sent host arguments an ACP launch does not take', 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(hostArgs[1] as string);
  } catch {
    throw new AgyLaunchRefusal('the hub sent an unreadable MCP descriptor', 2);
  }
  const value = parsed as { name?: unknown; command?: unknown; args?: unknown };
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Object.keys(parsed).sort().join(',') !== 'args,command,name' ||
    value.name !== 'remi' ||
    typeof value.command !== 'string' ||
    !value.command.startsWith('/') ||
    !Array.isArray(value.args) ||
    !value.args.every((a) => typeof a === 'string')
  ) {
    throw new AgyLaunchRefusal('the hub sent a malformed MCP descriptor', 2);
  }
  return [{ name: 'remi', command: value.command, args: value.args as string[], env: [] }];
}
