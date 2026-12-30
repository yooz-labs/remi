/**
 * The `command` hook that reports Claude Code's `SessionStart` to the hook server.
 *
 * Claude Code drops `http` hooks for `SessionStart` before it runs them (#930, seen again on
 * 2.1.357), and it does run `command` hooks. So for this one event Remi registers a command: a
 * small script in `<remi home>/hooks` that posts the payload it gets on stdin to the hook server
 * every other hook uses.
 *
 * It only reports. It prints nothing, because Claude adds what a `SessionStart` hook prints to the
 * conversation, and it always exits 0. A daemon that is gone refuses the connection at once; one
 * that hangs can delay Claude's start until the script's own limit (`BRIDGE_LIMIT_MS`), and Claude
 * gives the whole command, with the start of its runtime, one second.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { shellQuote } from '../session/shell-quote.ts';
import { resolveStableExecutablePath } from '../session/stable-executable-path.ts';

/** Names the entry as Remi's. A changed script needs no new name; a changed argument list does. */
export const SESSION_START_BRIDGE_FILENAME = 'claude-session-start-bridge-v1.mjs';

/** What the script allows itself, below the one second that Claude gives the hook. */
const BRIDGE_LIMIT_MS = 700;

/** Runs under Bun, a compiled `remi` with `BUN_BE_BUN=1`, and Node. */
const SESSION_START_BRIDGE_SCRIPT = `import http from 'node:http';

const finish = () => process.exit(0);
setTimeout(finish, ${BRIDGE_LIMIT_MS});
process.on('uncaughtException', finish);
process.on('unhandledRejection', finish);

const url = new URL(process.argv[process.argv.indexOf('--url') + 1]);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
if (process.env.REMI_PORT) payload.remi_port = process.env.REMI_PORT;
const body = JSON.stringify(payload);
const request = http.request(
  url,
  {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  },
  (response) => {
    response.resume();
    response.on('close', finish);
  },
);
request.on('error', finish);
request.end(body);
`;

/** Write the script into `hooksDir` when it is missing or differs. Throws on an unsafe folder. */
export function ensureSessionStartBridgeScript(hooksDir: string): void {
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const folder = fs.lstatSync(hooksDir);
  if (folder.isSymbolicLink() || !folder.isDirectory()) {
    throw new Error(`Refusing unsafe hooks directory: ${hooksDir}`);
  }
  const script = path.join(hooksDir, SESSION_START_BRIDGE_FILENAME);
  if (readRegularFile(script) === SESSION_START_BRIDGE_SCRIPT) return;
  const temporary = path.join(hooksDir, `.${SESSION_START_BRIDGE_FILENAME}.tmp-${process.pid}`);
  fs.writeFileSync(temporary, SESSION_START_BRIDGE_SCRIPT, { mode: 0o700 });
  fs.renameSync(temporary, script);
}

/** The shell command registered for `SessionStart`. */
export function sessionStartBridgeCommand(
  hooksDir: string,
  hookUrl: string,
  runtime: { readonly executable: string; readonly compiled: boolean } = {
    executable: resolveStableExecutablePath(process.execPath),
    compiled: Bun.main.startsWith('/$bunfs/'),
  },
): string {
  return [
    ...(runtime.compiled ? ['BUN_BE_BUN=1'] : []),
    shellQuote(runtime.executable),
    shellQuote(path.join(hooksDir, SESSION_START_BRIDGE_FILENAME)),
    '--url',
    shellQuote(hookUrl),
  ].join(' ');
}

const OWN_COMMAND = new RegExp(
  `/${SESSION_START_BRIDGE_FILENAME.replaceAll('.', '\\.')}'? --url '?(http://[^\\s']+)'?$`,
);

/** The hook server a Remi `SessionStart` command posts to, or null when it is not Remi's. */
export function sessionStartBridgeUrl(command: unknown): string | null {
  return typeof command === 'string' ? (OWN_COMMAND.exec(command)?.[1] ?? null) : null;
}

function readRegularFile(file: string): string | null {
  try {
    return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}
