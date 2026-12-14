/**
 * Read-only probe for older `remi` binaries or recorded non-live older writers
 * on this machine (Card C8).
 *
 * `findLegacyWriters` in `legacy-writers.ts` refuses to launch Codex / Agy while
 * a LIVE older `remi` process is running, because a daemon older than
 * `IDENTITY_SHIM_MIN_VERSION` (`0.7.16-dev.7`) drops `harness` and
 * `harnessSessionId` when it rewrites `sessions.json`. That gate cannot block an
 * older binary started later, so the launch warns the user — but only when an
 * older `remi` is actually found on this machine:
 *   (a) the `remi --install` LaunchAgent plist points to another binary whose
 *       version is older, unknown, or unparsable (such as a different PR-stamped build);
 *   (b) another `remi` executable on `PATH` has an older, unknown, or unparsable version; or
 *   (c) a recorded (non-live) writer in `live-sessions/` or `status-*.json` /
 *       `daemon-status.json` has an older, unknown/unparsable, or missing version.
 *
 * Version detection runs `<candidate> --version` rather than scanning a sidecar
 * file because standalone compiled `remi` binaries (`bun build --compile`) carry
 * their version internally with no sidecar version file on disk, and `cli.ts`
 * handles `--version` before loading config, opening `~/.remi`, or spawning any
 * harness. Each probe runs with `stdin: 'ignore'`, Remi secrets stripped, and a
 * short timeout (default 150 ms) so the check stays well under 200 ms and fails
 * quiet on any error without blocking the launch.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { launchAgentPath } from '../cli/service-templates.ts';
import { remiHome } from '../config/remi-home.ts';
import { withoutRemiSecrets } from '../pty/child-env.ts';
import {
  type OlderRemiFinding,
  isOlderOrUnknownRemiVersion,
  readStatusFiles,
} from './legacy-writers.ts';

const DEFAULT_PROBE_TIMEOUT_MS = 150;
const MAX_VERSION_STDOUT_BYTES = 4096;
const RUNTIME_BASENAME_RE = /^(?:bun|node\d*)(?:\.exe)?$/i;
const WRAPPER_BASENAME_RE =
  /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|env|caffeinate|nohup|nice|timeout|sudo|launchctl|osascript|python\d*(?:\.\d+)?)$/i;
const SCRIPT_EXT_RE = /\.(?:ts|mts|cts|js|mjs|cjs)$/i;
const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  apos: "'",
  quot: '"',
};

export interface OlderRemiProbeOptions {
  /** Home directory containing `Library/LaunchAgents/com.yooz.remi.plist`. */
  readonly home?: string | undefined;
  /** Remi state directory (`REMI_DIR`, e.g., `~/.remi`). */
  readonly remiDir?: string | undefined;
  /** `PATH` string to scan; defaults to `env['PATH']` / `process.env['PATH']`. */
  readonly pathEnv?: string | undefined;
  /** Environment passed to `--version` probes (Remi secrets are stripped). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Running binary's own version (exact match counts as same build). */
  readonly ownVersion?: string | undefined;
  /** Caller's PID, ignored when scanning recorded status/live-session files. */
  readonly selfPid?: number | undefined;
  /** Paths representing the running binary/script so it is never flagged as another remi. */
  readonly selfPaths?: readonly string[] | undefined;
  /** Per-binary `--version` timeout in ms (default 150 ms). */
  readonly timeoutMs?: number | undefined;
}

export interface LaunchAgentProgram {
  readonly program: string;
  readonly args: readonly string[];
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|apos|quot);/g,
    (entity, name: string) => XML_ENTITIES[name] ?? entity,
  );
}

/**
 * Parse `ProgramArguments` (falling back to `Program`) from an XML LaunchAgent
 * plist without shelling out to `plutil`. Returns null on missing, binary,
 * unreadable, or malformed plists.
 */
export function readLaunchAgentProgram(plistPath: string): LaunchAgentProgram | null {
  let content: string;
  try {
    content = fs.readFileSync(plistPath, 'utf8');
  } catch {
    return null;
  }
  if (content.startsWith('bplist')) return null;

  const stripped = content.replace(/<!--[\s\S]*?-->/g, '');
  const progArgsMatch =
    /<key\b[^>]*>\s*ProgramArguments\s*<\/key>\s*<array\b[^>]*>([\s\S]*?)<\/array>/.exec(stripped);
  if (progArgsMatch) {
    const items: string[] = [];
    const stringRe = /<string\b[^>]*>([\s\S]*?)<\/string>/g;
    for (const m of (progArgsMatch[1] ?? '').matchAll(stringRe)) {
      items.push(decodeXmlEntities(m[1] ?? ''));
    }
    const program = items[0];
    if (program && program.trim().length > 0) {
      return { program, args: items.slice(1) };
    }
  }

  const programMatch =
    /<key\b[^>]*>\s*Program\s*<\/key>\s*<string\b[^>]*>([\s\S]*?)<\/string>/.exec(stripped);
  if (programMatch) {
    const program = decodeXmlEntities(programMatch[1] ?? '');
    if (program.trim().length > 0) {
      return { program, args: [] };
    }
  }

  return null;
}

/**
 * Parse the first non-empty line of `<binary> --version` output.
 * Accepts `remi <version>` (the shipped CLI output) and bare semver strings
 * (`X.Y.Z` or `X.Y.Z-...`). Returns `{ version: null }` when the binary exited
 * 0 without a recognizable version (e.g. `remi unknown`).
 */
export function parseRemiVersionOutput(stdout: string): { readonly version: string | null } {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return { version: null };

  const prefixed = /^remi\s+(\S+)/i.exec(firstLine);
  if (prefixed) {
    const raw = prefixed[1] as string;
    return { version: raw.toLowerCase() === 'unknown' ? null : raw };
  }

  const bare = /^(\d+\.\d+\.\d+(?:-[^\s]+)?)$/.exec(firstLine);
  if (bare) {
    return { version: bare[1] as string };
  }

  return { version: null };
}

function defaultSelfPaths(): string[] {
  const paths: string[] = [];
  if (process.execPath) paths.push(process.execPath);
  const argv0 = process.argv[0];
  if (argv0 && (argv0.endsWith('/remi') || argv0.endsWith('\\remi'))) {
    paths.push(argv0);
  }
  // When running from source (not a compiled $bunfs binary), argv[1] is entry.ts / cli.ts.
  const isBundled = import.meta.path.startsWith('/$bunfs/');
  if (!isBundled && process.argv[1]) {
    paths.push(process.argv[1]);
  }
  return paths;
}

function resolveSelfRealPaths(selfPaths: readonly string[]): Set<string> {
  const resolved = new Set<string>();
  for (const p of selfPaths) {
    try {
      resolved.add(fs.realpathSync(p));
    } catch {
      // ignore unresolvable self path candidates
    }
  }
  return resolved;
}

function resolveExecutableRealPath(candidatePath: string): string | null {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return null;
    fs.accessSync(candidatePath, fs.constants.X_OK);
    return fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
}

function readSourceRepoPackageVersion(entrypointPath: string): string | null {
  try {
    const pkgPath = path.resolve(path.dirname(entrypointPath), '..', '..', '..', 'package.json');
    const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const pkg = parsed as { name?: unknown; version?: unknown };
    if (pkg.name === 'remi' && typeof pkg.version === 'string') return pkg.version;
    return null;
  } catch {
    return null;
  }
}

async function probeBinaryVersion(
  binaryPath: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<{ readonly version: string | null } | null> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([binaryPath, '--version'], {
      cwd: os.tmpdir(),
      env: withoutRemiSecrets(env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
  } catch {
    return null;
  }

  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const readStdout = async (): Promise<string> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < MAX_VERSION_STDOUT_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, MAX_VERSION_STDOUT_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
    await reader.cancel().catch(() => {});
    return Buffer.concat(chunks).toString('utf8');
  };

  const childDone = Promise.all([proc.exited, readStdout()])
    .then(([exitCode, stdout]) => ({
      timedOut: false as const,
      exitCode,
      stdout,
    }))
    .catch(() => ({
      timedOut: false as const,
      exitCode: -1,
      stdout: '',
    }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      childDone,
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already exited
          }
          reader.cancel().catch(() => {});
          resolve({ timedOut: true });
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (outcome.timedOut) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
      return null;
    }
    if (outcome.exitCode !== 0) return null;
    return parseRemiVersionOutput(outcome.stdout);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Read-only scan of recorded writers in `remiDir` (`live-sessions/*.json`,
 * `daemon-status.json`, and `status-<PORT>.json`) whose version is older than
 * `IDENTITY_SHIM_MIN_VERSION` or missing/unknown.
 */
export function scanRecordedOlderWriters(
  remiDir: string,
  options: { readonly ownVersion?: string | undefined; readonly selfPid?: number | undefined } = {},
): OlderRemiFinding[] {
  const { ownVersion, selfPid } = options;
  const findings: OlderRemiFinding[] = [];

  const liveDir = path.join(remiDir, 'live-sessions');
  try {
    const names = fs
      .readdirSync(liveDir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'))
      .sort();
    for (const name of names) {
      const file = path.join(liveDir, name);
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null) continue;
        const pid = (parsed as { pid?: unknown }).pid;
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue;
        if (selfPid !== undefined && pid === selfPid) continue;
        const rawVersion = (parsed as { version?: unknown }).version;
        const version = typeof rawVersion === 'string' ? rawVersion : null;
        if (isOlderOrUnknownRemiVersion(version, ownVersion)) {
          findings.push({ source: 'live-session', path: file, version });
        }
      } catch {
        // corrupt or unreadable live-session entry: fail quiet
      }
    }
  } catch {
    // missing or unreadable live-sessions directory: fail quiet
  }

  for (const status of readStatusFiles(remiDir)) {
    const validPid = status.pid !== undefined && Number.isInteger(status.pid) && status.pid > 0;
    if (!validPid && status.version === undefined) continue;
    if (validPid && selfPid !== undefined && status.pid === selfPid) continue;
    const version = status.version ?? null;
    if (!isOlderOrUnknownRemiVersion(version, ownVersion)) continue;
    const source =
      path.basename(status.file) === 'daemon-status.json' ? 'hub-status' : 'session-status';
    findings.push({ source, path: status.file, version });
  }

  return findings;
}

interface BinaryProbeCandidate {
  readonly source: 'launch-agent' | 'path';
  /** Original path on PATH or in LaunchAgent plist (used for display). */
  readonly path: string;
  /** Canonical realpath (used for spawning `--version`). */
  readonly realPath: string;
}

function findRuntimeScriptArg(args: readonly string[]): string | null {
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    return SCRIPT_EXT_RE.test(arg) ? arg : null;
  }
  return null;
}

function resolveProbeTimeoutMs(
  explicitTimeoutMs: number | undefined,
  env: Readonly<Record<string, string | undefined>>,
): number {
  if (explicitTimeoutMs !== undefined) return explicitTimeoutMs;
  if (env['REMI_TEST_HARNESS'] === '1') {
    const override = Number(env['REMI_OLDER_PROBE_TIMEOUT_MS']);
    if (Number.isFinite(override) && override >= 10 && override <= 10_000) {
      return override;
    }
  }
  return DEFAULT_PROBE_TIMEOUT_MS;
}

/**
 * Probe for an older (or unknown/unparsable-version) remi installation or
 * recorded writer on this machine. Never throws and fails quiet on probe errors.
 */
export async function findOlderRemi(
  options: OlderRemiProbeOptions = {},
): Promise<OlderRemiFinding[]> {
  try {
    const env = options.env ?? process.env;
    const home = options.home ?? os.homedir();
    const remiDir = options.remiDir ?? remiHome(env, home);
    const pathEnv = options.pathEnv !== undefined ? options.pathEnv : env['PATH'];
    const ownVersion = options.ownVersion;
    const selfPid = options.selfPid ?? process.pid;
    const timeoutMs = resolveProbeTimeoutMs(options.timeoutMs, env);
    const selfRealPaths = resolveSelfRealPaths(options.selfPaths ?? defaultSelfPaths());

    const seenRealPaths = new Set<string>();
    const candidates: BinaryProbeCandidate[] = [];
    const findings: OlderRemiFinding[] = [];

    // (a) LaunchAgent plist installed by `remi --install`
    const plistEntry = readLaunchAgentProgram(launchAgentPath(home));
    if (plistEntry && path.isAbsolute(plistEntry.program)) {
      const realProg = resolveExecutableRealPath(plistEntry.program);
      if (realProg !== null) {
        const progBase = path.basename(plistEntry.program);
        const realBase = path.basename(realProg);
        if (RUNTIME_BASENAME_RE.test(progBase) || RUNTIME_BASENAME_RE.test(realBase)) {
          // Checked before `!selfRealPaths.has(realProg)` because running from source
          // places the bun/node runtime itself in `selfRealPaths`.
          const scriptArg = findRuntimeScriptArg(plistEntry.args);
          if (scriptArg !== null && path.isAbsolute(scriptArg)) {
            let realScript: string | null = null;
            try {
              realScript = fs.realpathSync(scriptArg);
            } catch {
              realScript = null;
            }
            if (realScript !== null && !selfRealPaths.has(realScript)) {
              const pkgVersion = readSourceRepoPackageVersion(realScript);
              if (pkgVersion !== null && isOlderOrUnknownRemiVersion(pkgVersion, ownVersion)) {
                findings.push({ source: 'launch-agent', path: scriptArg, version: pkgVersion });
              }
            }
          }
        } else if (!WRAPPER_BASENAME_RE.test(progBase) && !WRAPPER_BASENAME_RE.test(realBase)) {
          if (!selfRealPaths.has(realProg)) {
            seenRealPaths.add(realProg);
            candidates.push({
              source: 'launch-agent',
              path: plistEntry.program,
              realPath: realProg,
            });
          }
        }
      }
    }

    // (b) Other `remi` executables on PATH (absolute entries only)
    if (pathEnv) {
      for (const dir of pathEnv.split(path.delimiter)) {
        if (!dir || !path.isAbsolute(dir)) continue;
        const candidate = path.join(dir, 'remi');
        const real = resolveExecutableRealPath(candidate);
        if (real === null || selfRealPaths.has(real) || seenRealPaths.has(real)) continue;
        seenRealPaths.add(real);
        candidates.push({ source: 'path', path: candidate, realPath: real });
      }
    }

    // Probe all candidate binaries concurrently so total time stays well below 200 ms.
    const binaryResults = await Promise.all(
      candidates.map(async (candidate): Promise<OlderRemiFinding | null> => {
        const probed = await probeBinaryVersion(candidate.realPath, env, timeoutMs);
        if (probed === null) return null;
        if (!isOlderOrUnknownRemiVersion(probed.version, ownVersion)) return null;
        return { source: candidate.source, path: candidate.path, version: probed.version };
      }),
    );
    for (const hit of binaryResults) {
      if (hit !== null) findings.push(hit);
    }

    // (c) Recorded non-live older writers under `remiDir`
    findings.push(...scanRecordedOlderWriters(remiDir, { ownVersion, selfPid }));

    return findings;
  } catch {
    return [];
  }
}
