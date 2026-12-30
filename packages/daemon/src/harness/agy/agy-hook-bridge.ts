/**
 * Standalone command-bridge helper installed into `<REMI_DIR>/hooks/` and invoked by
 * `<cwd>/.agents/hooks.json`.
 *
 * Designed as one zero-dependency ESM script so both `bun run` dev launches and compiled
 * `dist/remi` single-file executables (`BUN_BE_BUN=1`) run the exact same file on disk.
 *
 * Invariant (`agy 1.5.28` A0): if `--bridge-file` or the Remi hook server is missing,
 * corrupt, unreachable, or returns a non-decision on `PreToolUse`, exit `1` (fail open),
 * NEVER `{}` with exit `0` (which fails closed and denies all matched tools). Non-holding
 * hooks (`SessionStart`, `PreInvocation`, `PostToolUse`, `PostInvocation`, `Stop`) always
 * write `{}` and exit `0` within <= 500 ms.
 *
 * `--observe` marks a side-effect call that nobody holds. Its outcome never depends on Remi: whatever
 * fails, within the same short limit, it gets the answer that a working daemon gives,
 * `{"decision":"ask"}` with exit `0`. That adds no prompt for the three tools of this matcher
 * (`docs/unified-composer-characterization.md`, E3). One line on stderr then names the failure from a
 * fixed list, without any of the payload.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { shellQuote } from '../../session/shell-quote.ts';
import { resolveStableExecutablePath } from '../../session/stable-executable-path.ts';

export const AGY_HOOK_BRIDGE_FILENAME = 'agy-hook-bridge-v2.mjs';
/** Non-secret per-session environment variable that isolates shared-workspace hooks (#1881). */
export const AGY_INSTANCE_ID_ENV = 'REMI_AGY_INSTANCE_ID';

/**
 * Single source of truth for the on-disk `.agents/hooks.json` command helper.
 * Compatible with Bun, `BUN_BE_BUN=1 dist/remi`, and Node >= 18 using built-in `node:fs` + `node:http`.
 */
export const AGY_HOOK_BRIDGE_SCRIPT = `'use strict';
import fs from 'node:fs';
import http from 'node:http';

const PRE_TOOL_DECISIONS = new Set(['allow', 'deny', 'ask', 'force_ask']);
const CONNECT_TIMEOUT_MS = 400;
const FAST_EVENT_TIMEOUT_MS = 450;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;

function parseCliArgs(argv) {
  let bridgeFile = null;
  let event = null;
  let observe = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--bridge-file' && argv[i + 1]) {
      bridgeFile = argv[i + 1];
      i++;
    } else if (arg === '--event' && argv[i + 1]) {
      event = argv[i + 1];
      i++;
    } else if (arg === '--observe') {
      observe = true;
    }
  }
  return { bridgeFile, event, observe };
}

function readStdin(maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    process.stdin.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.length > maxBytes) {
        settled = true;
        resolve('');
        return;
      }
      total += buf.length;
      chunks.push(buf);
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', () => {
      if (settled) return;
      settled = true;
      resolve('');
    });
  });
}

const cli = parseCliArgs(process.argv.slice(2));

function failSafe(isPreToolUse, reason) {
  if (cli.observe && isPreToolUse) {
    if (reason) process.stderr.write('remi: agy observation failed: ' + reason + '\\n');
    process.stdout.write('{"decision":"ask"}\\n');
    process.exit(0);
  }
  if (isPreToolUse) {
    process.exit(1);
  }
  process.stdout.write('{}\\n');
  process.exit(0);
}

async function main() {
  const { bridgeFile, event, observe } = cli;
  const rawStdin = await readStdin(MAX_STDIN_BYTES);

  let payload = {};
  if (rawStdin.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawStdin);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = {};
    }
  }

  const effectiveEvent = event || (typeof payload.hookEventName === 'string' ? payload.hookEventName : '');
  const isPreToolUse = effectiveEvent === 'PreToolUse';
  const toolName =
    payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall.name : undefined;
  const isHeldCandidate =
    isPreToolUse &&
    !observe &&
    (toolName === 'run_command' || toolName === 'write_file' || toolName === 'edit_file');

  if (!bridgeFile) {
    failSafe(isPreToolUse, 'no bridge file');
    return;
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
  } catch {
    failSafe(isPreToolUse, 'bridge file unreadable');
    return;
  }

  if (
    !config ||
    typeof config.url !== 'string' ||
    typeof config.nonce !== 'string' ||
    typeof config.instanceId !== 'string' ||
    config.instanceId.trim().length === 0
  ) {
    failSafe(isPreToolUse, 'bridge file invalid');
    return;
  }

  if (process.env.REMI_AGY_INSTANCE_ID !== config.instanceId) {
    // Another agy in this folder. That is no failure, so there is nothing to report.
    failSafe(isPreToolUse);
    return;
  }

  let target;
  try {
    target = new URL(config.url);
  } catch {
    failSafe(isPreToolUse, 'bridge file invalid');
    return;
  }

  const body = JSON.stringify({ event: effectiveEvent, payload });
  let done = false;
  let connectTimer = null;
  let fastTimer = null;

  function clearTimers() {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (fastTimer !== null) {
      clearTimeout(fastTimer);
      fastTimer = null;
    }
  }

  const finishFailSafe = (reason) => {
    if (done) return;
    done = true;
    clearTimers();
    failSafe(isPreToolUse, reason);
  };
  const connectionFailed = () => finishFailSafe('connection failed');
  const badResponse = () => finishFailSafe('bad response');

  const req = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-remi-bridge-nonce': config.nonce,
      },
    },
    (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy();
          badResponse();
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (done) return;
        clearTimers();
        if (res.statusCode !== 200) {
          badResponse();
          return;
        }
        let parsedResp;
        try {
          parsedResp = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          badResponse();
          return;
        }
        if (!parsedResp || typeof parsedResp !== 'object' || Array.isArray(parsedResp)) {
          badResponse();
          return;
        }
        if (isPreToolUse && !PRE_TOOL_DECISIONS.has(parsedResp.decision)) {
          badResponse();
          return;
        }
        done = true;
        process.stdout.write(JSON.stringify(parsedResp) + '\\n');
        process.exit(0);
      });
      res.on('close', () => {
        if (!done && !res.complete) {
          connectionFailed();
        }
      });
      res.on('aborted', connectionFailed);
      res.on('error', connectionFailed);
    },
  );

  connectTimer = setTimeout(() => {
    req.destroy();
    finishFailSafe('timeout');
  }, CONNECT_TIMEOUT_MS);
  fastTimer = isHeldCandidate
    ? null
    : setTimeout(() => {
        req.destroy();
        finishFailSafe('timeout');
      }, FAST_EVENT_TIMEOUT_MS);

  req.on('socket', (socket) => {
    if (!socket.connecting) {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      return;
    }
    socket.once('connect', () => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    });
  });

  req.on('error', () => {
    clearTimers();
    connectionFailed();
  });

  req.end(body);
}

main().catch(() => failSafe(true, 'internal error'));
`;

/** Resolve the runtime invocation prefix so hooks work from both `bun run` and compiled `dist/remi`. */
export function resolveAgyBridgeRuntime(
  execPath: string = process.execPath,
  isCompiled: boolean = typeof Bun !== 'undefined' && Bun.main.startsWith('/$bunfs/'),
): { readonly envPrefix: string; readonly executable: string } {
  return {
    envPrefix: isCompiled ? 'BUN_BE_BUN=1' : '',
    executable: resolveStableExecutablePath(execPath),
  };
}

/** Ensure `<hooksDir>` exists with mode `0700` (not symlinked) and materialize `agy-hook-bridge-v2.mjs` (`0700`). */
export function ensureAgyHookBridgeScript(hooksDir: string): string {
  ensurePrivateHooksDir(hooksDir);
  const scriptPath = path.join(hooksDir, AGY_HOOK_BRIDGE_FILENAME);
  const existing = safeReadFile(scriptPath);
  if (existing !== AGY_HOOK_BRIDGE_SCRIPT) {
    const tmpPath = path.join(
      hooksDir,
      `.${AGY_HOOK_BRIDGE_FILENAME}.tmp-${process.pid}-${Date.now()}`,
    );
    fs.writeFileSync(tmpPath, AGY_HOOK_BRIDGE_SCRIPT, { mode: 0o700 });
    fs.chmodSync(tmpPath, 0o700);
    fs.renameSync(tmpPath, scriptPath);
  }
  return scriptPath;
}

/** Create or tighten `<REMI_DIR>/hooks` to `0o700`, refusing symlinks. */
export function ensurePrivateHooksDir(hooksDir: string): void {
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(hooksDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing unsafe hooks directory: ${hooksDir}`);
  }
  fs.chmodSync(hooksDir, 0o700);
}

function safeReadFile(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Build the shell-quoted hook command string placed inside `<cwd>/.agents/hooks.json`. */
export function buildAgyHookCommand(params: {
  readonly scriptPath: string;
  readonly bridgeFilePath: string;
  readonly event: string;
  /** The hook only reports the call; it never waits for a decision. */
  readonly observe?: boolean;
  readonly runtime?: { readonly envPrefix: string; readonly executable: string };
}): string {
  const runtime = params.runtime ?? resolveAgyBridgeRuntime();
  const parts = [
    ...(runtime.envPrefix ? [runtime.envPrefix] : []),
    shellQuote(runtime.executable),
    shellQuote(params.scriptPath),
    '--bridge-file',
    shellQuote(params.bridgeFilePath),
    '--event',
    shellQuote(params.event),
    ...(params.observe ? ['--observe'] : []),
  ];
  return parts.join(' ');
}
