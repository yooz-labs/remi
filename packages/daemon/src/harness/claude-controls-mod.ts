/**
 * Audited, session-scoped Claude Code Mod for mid-session model and effort switching (ADR 0057).
 *
 * Loads via `--plugin-dir <private-session-dir>` with zero network access, zero environment
 * secrets, and `0700`/`0600` file IPC verified on read via `O_RDONLY | O_NOFOLLOW`, `fstat`
 * (regular file, uid match, size cap), and `crypto.timingSafeEqual` nonce checks.
 *
 * Fails closed: capability is never advertised until `ready.json` validates, and the mod is
 * skipped when `--bare`, `--safe-mode` (strictly before `--`), or `CLAUDE_CODE_SAFE_MODE=1`
 * disables mods. Never injects `/model` or `/effort` into Claude's PTY.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  constants,
  type FSWatcher,
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type SessionControls,
  type SessionModelChoice,
  type UUID,
  choiceRecord,
  isSessionChoiceEffort,
  isSessionChoiceText,
} from '@remi/shared';

const MOD_DIR_PREFIX = 'claude-mod-';
const MAX_IPC_BYTES = 64 * 1024;
const MAX_AVAILABLE_MODELS = 64;
const POLL_READY_MS = 250;
const POLL_OBSERVED_MS = 500;
const MAX_TRACKED_TURNS = 64;
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

export interface ClaudeControlsModState {
  readonly model?: string | undefined;
  readonly effort?: string | null | undefined;
  readonly clearEffort?: boolean | undefined;
}

export interface ClaudeControlsModReady {
  readonly initialModel: string | null;
  readonly availableModels: readonly string[];
}

export interface ClaudeControlsModDeps {
  readonly hooksDir: string;
  readonly sessionId: UUID;
  readonly onReady?: (ready: ClaudeControlsModReady) => void;
  readonly onObserved?: (controls: SessionControls) => void;
  readonly log?: (message: string) => void;
}

/**
 * Whether Claude CLI arguments (strictly before `--`) or launch environment disable mods.
 * Any `--bare` or `--safe-mode` flag before `--` makes Remi skip installing the mod and fail
 * closed (capability omitted).
 */
export function claudeArgsBlockControlsMod(
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (env?.['CLAUDE_CODE_SAFE_MODE'] === '1') return true;
  for (const token of args) {
    if (token === '--') break;
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (flag === '--bare' || flag === '--safe-mode') return true;
  }
  return false;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isOwnedDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

function isOwnedPrivateDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if ((stat.mode & 0o077) !== 0) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove `dirPath` recursively only if it is absent or an actual directory owned by this user
 * (never follows symlinks and never deletes non-directories or foreign-owned directories).
 */
function safeRemoveOwnedDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    rmSync(dirPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Sweep stale `claude-mod-*` directories left by crashed daemons whose recorded PID is dead.
 * Never removes directories owned by a live PID or missing a valid numeric `pid` marker created
 * recently (protects concurrent startups).
 */
export function sweepStaleClaudeControlsMods(hooksDir: string): void {
  if (!isOwnedPrivateDir(hooksDir)) return;
  let entries: string[];
  try {
    entries = readdirSync(hooksDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(MOD_DIR_PREFIX)) continue;
    const dir = join(hooksDir, name);
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) continue;
      const pidPath = join(dir, 'pid');
      let pidText: string | null = null;
      try {
        const fd = openSync(pidPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const pstat = fstatSync(fd);
          if (pstat.isFile() && pstat.size <= 32 && (uid === undefined || pstat.uid === uid)) {
            pidText = readFileSync(fd, 'utf8').trim();
          }
        } finally {
          closeSync(fd);
        }
      } catch {
        // If pid file is missing and dir is older than 60s, clean it up.
        if (Date.now() - stat.mtimeMs > 60_000) {
          safeRemoveOwnedDir(dir);
        }
        continue;
      }
      if (pidText === null) continue;
      const pid = Number(pidText);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
        safeRemoveOwnedDir(dir);
      }
    } catch {
      // Best-effort sweep; ignore transient races with sibling sessions.
    }
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Safely read and validate an IPC JSON file written by the mod.
 * Uses `O_RDONLY | O_NOFOLLOW` + `fstat` (regular file, uid match, size cap) + constant-time
 * nonce verification. Returns null on any anomaly (fail closed).
 */
export function readVerifiedModJson(
  filePath: string,
  expectedNonce: string,
): Record<string, unknown> | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IPC_BYTES) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return null;
    raw = readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
  try {
    const parsed = choiceRecord(JSON.parse(raw));
    if (!parsed) return null;
    const nonce = parsed['nonce'];
    if (typeof nonce !== 'string' || !timingSafeStringEqual(nonce, expectedNonce)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePrivateFileAtomic(dir: string, filename: string, content: string, seq: number): void {
  if (!isOwnedPrivateDir(dir)) {
    throw new Error('Claude controls mod directory is unavailable or untrusted');
  }
  const tmpName = `${filename}.tmp.${process.pid}.${seq}`;
  const tmpPath = join(dir, tmpName);
  const finalPath = join(dir, filename);
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, finalPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

/**
 * Fixed, audited Remi Claude Code Mod source (ADR 0057).
 *
 * Strictly obeys Claude Code's static `$` validator (every call spelled `$.noun.method(...)` at
 * the call site), registers only `session.start`, `turn.start`, and `turn.step`, never touches
 * user settings, environment variables, or the network, and skips subagents (`e.agentId !== undefined`).
 */
export function buildClaudeControlsModSource(ipcDir: string, nonce: string): string {
  const dirLit = JSON.stringify(ipcDir);
  const nonceLit = JSON.stringify(nonce);
  return [
    `const DIR = ${dirLit};`,
    `const NONCE = ${nonceLit};`,
    `const MAX_TURNS = ${MAX_TRACKED_TURNS};`,
    'const chosen = new Map();',
    'let writeSeq = 0;',
    'async function writeAtomic($, name, data) {',
    '  writeSeq += 1;',
    '  const tmp = DIR + "/" + name + ".tmp." + String(writeSeq);',
    '  const dst = DIR + "/" + name;',
    '  const body = JSON.stringify({ ...data, nonce: NONCE });',
    '  try {',
    '    await $.fs.write(tmp, body);',
    '    await $.fs.rename(tmp, dst);',
    '  } catch {}',
    '}',
    'async function readControl($) {',
    '  try {',
    '    const parsed = JSON.parse(await $.fs.read(DIR + "/control.json"));',
    '    if (!parsed || typeof parsed !== "object" || parsed.nonce !== NONCE) return null;',
    '    return parsed;',
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    'export function register(on) {',
    '  on("session.start", async ($, e, next) => {',
    '    let initialModel = null;',
    '    try {',
    '      const m = await $.session.model();',
    '      if (typeof m === "string" && m.length > 0) initialModel = m;',
    '    } catch {}',
    '    let availableModels = [];',
    '    try {',
    '      const rows = await $.config.list();',
    '      if (Array.isArray(rows)) {',
    '        const modelRow = rows.find((r) => r && r.key === "model" && Array.isArray(r.options));',
    '        if (modelRow) {',
    '          availableModels = modelRow.options',
    '            .filter((opt) => typeof opt === "string" && opt.length > 0)',
    '            .slice(0, 64);',
    '        }',
    '      }',
    '    } catch {}',
    '    await writeAtomic($, "ready.json", { initialModel, availableModels });',
    '    return next(e);',
    '  });',
    '  on("turn.start", async ($, e, next) => {',
    '    if (e && e.agentId === undefined && typeof e.turnId === "string" && e.turnId.length > 0) {',
    '      const ctrl = await readControl($);',
    '      if (ctrl) {',
    '        if (chosen.size >= MAX_TURNS) {',
    '          const oldest = chosen.keys().next().value;',
    '          if (oldest !== undefined) chosen.delete(oldest);',
    '        }',
    '        chosen.set(e.turnId, {',
    '          model: typeof ctrl.model === "string" && ctrl.model.length > 0 ? ctrl.model : undefined,',
    '          effort: typeof ctrl.effort === "string" && ctrl.effort.length > 0 ? ctrl.effort : undefined,',
    '          clearEffort: ctrl.clearEffort === true,',
    '        });',
    '      }',
    '    }',
    '    return next(e);',
    '  });',
    '  on("turn.step", async function* ($, e, next) {',
    '    if (!e || e.agentId !== undefined) return yield* next(e);',
    '    const c = typeof e.turnId === "string" ? chosen.get(e.turnId) : undefined;',
    '    const nextEvent = { ...e };',
    '    if (c) {',
    '      if (c.model !== undefined) nextEvent.model = c.model;',
    '      if (c.clearEffort) delete nextEvent.effort;',
    '      else if (c.effort !== undefined) nextEvent.effort = c.effort;',
    '    }',
    '    const r = yield* next(nextEvent);',
    '    const observedModel = typeof r?.usage?.model === "string" && r.usage.model.length > 0 ? r.usage.model : null;',
    '    const observedEffort = typeof nextEvent.effort === "string" && nextEvent.effort.length > 0 ? nextEvent.effort : null;',
    '    if (observedModel !== null) {',
    '      await writeAtomic($, "observed.json", {',
    '        turnId: typeof e.turnId === "string" ? e.turnId : null,',
    '        model: observedModel,',
    '        effort: observedEffort,',
    '      });',
    '    }',
    '    if (c && (c.model !== undefined || c.effort !== undefined || c.clearEffort)) {',
    '      const label = c.model || observedModel || "";',
    '      const text = label ? (observedEffort ? label + " (" + observedEffort + ")" : label) : "";',
    '      if (text) {',
    '        try { await $.ui.status(text); } catch {}',
    '      }',
    '    }',
    '    return r;',
    '  });',
    '}',
    '',
  ].join('\n');
}

export interface ClaudeControlsModHandle {
  readonly pluginDir: string;
  readonly ipcDir: string;
  readonly nonce: string;
  isReady(): boolean;
  readyInfo(): ClaudeControlsModReady | null;
  filterBuiltinModels(models: readonly SessionModelChoice[]): readonly SessionModelChoice[];
  writeControl(
    update: ClaudeControlsModState,
    options?: { readonly currentModel?: string | undefined },
  ): boolean;
  currentControl(): ClaudeControlsModState | null;
  startWatching(): void;
  pollNow(): void;
  dispose(): void;
}

/**
 * Create a private, session-scoped Remi Claude Code Mod directory under `hooksDir`.
 * Returns `null` if directory preparation fails (fail closed).
 */
export function createClaudeControlsMod(
  deps: ClaudeControlsModDeps,
): ClaudeControlsModHandle | null {
  if (!SAFE_SESSION_ID.test(deps.sessionId)) return null;

  try {
    mkdirSync(deps.hooksDir, { recursive: true, mode: 0o700 });
    if (!isOwnedDir(deps.hooksDir)) return null;
    chmodSync(deps.hooksDir, 0o700);
    if (!isOwnedPrivateDir(deps.hooksDir)) return null;
  } catch {
    return null;
  }

  sweepStaleClaudeControlsMods(deps.hooksDir);

  const sessionDir = join(deps.hooksDir, `${MOD_DIR_PREFIX}${deps.sessionId}`);
  const manifestDir = join(sessionDir, '.claude-plugin');
  const hooksSubdir = join(sessionDir, 'hooks');
  const nonce = randomBytes(32).toString('hex');

  try {
    if (!safeRemoveOwnedDir(sessionDir)) return null;
    mkdirSync(sessionDir, { mode: 0o700 });
    chmodSync(sessionDir, 0o700);
    if (!isOwnedPrivateDir(sessionDir)) return null;

    mkdirSync(manifestDir, { mode: 0o700 });
    chmodSync(manifestDir, 0o700);
    mkdirSync(hooksSubdir, { mode: 0o700 });
    chmodSync(hooksSubdir, 0o700);

    writePrivateFileAtomic(sessionDir, 'pid', `${process.pid}\n`, 0);
    writePrivateFileAtomic(
      manifestDir,
      'plugin.json',
      `${JSON.stringify(
        {
          name: 'remi-session-controls',
          version: '0.1.0',
          description: 'Remi session-scoped model and effort controls',
          author: { name: 'Remi' },
        },
        null,
        2,
      )}\n`,
      1,
    );
    writePrivateFileAtomic(
      hooksSubdir,
      'hooks.json',
      `${JSON.stringify({ modules: ['./mod.js'] }, null, 2)}\n`,
      2,
    );
    writePrivateFileAtomic(
      hooksSubdir,
      'mod.js',
      buildClaudeControlsModSource(sessionDir, nonce),
      3,
    );
  } catch {
    safeRemoveOwnedDir(sessionDir);
    return null;
  }

  let disposed = false;
  let ready: ClaudeControlsModReady | null = null;
  let lastObservedKey: string | null = null;
  let controlState: ClaudeControlsModState | null = null;
  let writeSeq = 10;
  let watcher: FSWatcher | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const readyPath = join(sessionDir, 'ready.json');
  const observedPath = join(sessionDir, 'observed.json');

  function checkReady(): void {
    if (disposed || ready !== null) return;
    const record = readVerifiedModJson(readyPath, nonce);
    if (!record) return;
    const rawInitial = record['initialModel'];
    const initialModel = isSessionChoiceText(rawInitial) ? rawInitial : null;
    const rawAvailable = record['availableModels'];
    const availableModels: string[] = [];
    if (Array.isArray(rawAvailable)) {
      const seen = new Set<string>();
      for (const item of rawAvailable) {
        if (availableModels.length >= MAX_AVAILABLE_MODELS) break;
        if (isSessionChoiceText(item) && !seen.has(item)) {
          seen.add(item);
          availableModels.push(item);
        }
      }
    }
    ready = { initialModel, availableModels };
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = setInterval(pollNow, POLL_OBSERVED_MS);
      pollTimer.unref?.();
    }
    deps.onReady?.(ready);
  }

  function checkObserved(): void {
    if (disposed) return;
    const record = readVerifiedModJson(observedPath, nonce);
    if (!record) return;
    const model = record['model'];
    if (!isSessionChoiceText(model)) return;
    const rawEffort = record['effort'];
    const effort = isSessionChoiceEffort(rawEffort) ? rawEffort : undefined;
    const turnId = typeof record['turnId'] === 'string' ? record['turnId'] : '';
    const key = `${turnId}|${model}|${effort ?? ''}`;
    if (key === lastObservedKey) return;
    lastObservedKey = key;
    deps.onObserved?.({ model: { id: model }, ...(effort !== undefined && { effort }) });
  }

  function pollNow(): void {
    if (disposed) return;
    checkReady();
    checkObserved();
  }

  function startWatching(): void {
    if (disposed) return;
    pollNow();
    if (watcher === null) {
      try {
        watcher = watch(sessionDir, () => pollNow());
        watcher.unref?.();
      } catch {
        // Fallback poll timer below still runs.
      }
    }
    if (pollTimer === null) {
      pollTimer = setInterval(pollNow, ready ? POLL_OBSERVED_MS : POLL_READY_MS);
      pollTimer.unref?.();
    }
  }

  function writeControl(
    update: ClaudeControlsModState,
    options?: { readonly currentModel?: string | undefined },
  ): boolean {
    if (disposed || ready === null) return false;
    const effectivePrevModel =
      controlState?.model ?? options?.currentModel ?? ready.initialModel ?? undefined;
    const modelChanged = update.model !== undefined && update.model !== effectivePrevModel;
    const nextModel = update.model !== undefined ? update.model : controlState?.model;
    const clearEffort =
      update.clearEffort === true || update.effort === null
        ? true
        : update.effort !== undefined
          ? false
          : modelChanged
            ? false
            : controlState?.clearEffort === true;
    const nextEffort = clearEffort
      ? undefined
      : update.effort !== undefined
        ? update.effort
        : modelChanged
          ? undefined
          : controlState?.effort;
    const payload: Record<string, unknown> = { nonce };
    if (nextModel !== undefined) payload['model'] = nextModel;
    if (clearEffort) payload['clearEffort'] = true;
    else if (nextEffort !== undefined) payload['effort'] = nextEffort;
    try {
      writeSeq += 1;
      writePrivateFileAtomic(sessionDir, 'control.json', JSON.stringify(payload), writeSeq);
      controlState = {
        ...(nextModel !== undefined && { model: nextModel }),
        ...(clearEffort ? { clearEffort: true, effort: null } : {}),
        ...(!clearEffort && nextEffort !== undefined ? { effort: nextEffort } : {}),
      };
      return true;
    } catch {
      return false;
    }
  }

  function filterBuiltinModels(
    models: readonly SessionModelChoice[],
  ): readonly SessionModelChoice[] {
    if (!ready || ready.availableModels.length === 0) return models;
    const allowed = new Set(ready.availableModels);
    return models.filter((choice) => allowed.has(choice.id));
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    ready = null;
    if (watcher !== null) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    safeRemoveOwnedDir(sessionDir);
  }

  return {
    pluginDir: sessionDir,
    ipcDir: sessionDir,
    nonce,
    isReady: () => !disposed && ready !== null,
    readyInfo: () => ready,
    filterBuiltinModels,
    writeControl,
    currentControl: () => controlState,
    startWatching,
    pollNow,
    dispose,
  };
}
