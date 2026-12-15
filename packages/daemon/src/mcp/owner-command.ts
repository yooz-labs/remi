/**
 * `remi subagents` (M1): the machine owner's local control of interactive subagents, over the
 * running hub's private socket, proved with the local capability (`~/.remi/capability.key`).
 *
 *   remi subagents enroll [--harness claude|codex|agy] [--dir <repo>] [--codex-home <dir>] [-- <args>]
 *   remi subagents ls
 *   remi subagents takeover <session-id>    pause agent input to a worker (human_active)
 *   remi subagents handback <session-id>    let the parent message the worker again
 *   remi subagents revoke <session-id>      end a parent's delegation
 *
 * `enroll` asks the hub to launch a delegating parent session (attach to it with `remi attach`).
 * Its harness arguments are limited to the model and permission posture (see
 * `session/delegation-posture.ts`).
 */

import * as path from 'node:path';
import { readCapabilityToken } from '../auth/capability-token.ts';
import { connectHub } from './hub-client.ts';
import { readPrivateFile } from './runtime-dir.ts';

export const SUBAGENTS_USAGE = `Usage:
  remi subagents enroll [--harness claude|codex|agy] [--dir <repo>] [--codex-home <dir>] [-- <args>]
  remi subagents ls
  remi subagents takeover <session-id>
  remi subagents handback <session-id>
  remi subagents revoke <session-id>`;

export interface OwnerCommandDeps {
  readonly remiHome: string;
  readonly cwd: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

type Parsed =
  | { verb: 'enroll'; harness: string; directory: string; codexHome?: string; args: string[] }
  | { verb: 'ls' }
  | { verb: 'takeover' | 'handback' | 'revoke'; sessionId: string };

export function parseSubagentsArgs(words: readonly string[], cwd: string): Parsed | string {
  const [verb, ...rest] = words;
  if (verb === 'ls' && rest.length === 0) return { verb: 'ls' };
  if (verb === 'takeover' || verb === 'handback' || verb === 'revoke') {
    if (rest.length !== 1 || !/^[0-9a-f-]{36}$/i.test(rest[0] as string)) {
      return `remi subagents ${verb} takes one session id`;
    }
    return { verb, sessionId: (rest[0] as string).toLowerCase() };
  }
  if (verb !== 'enroll') return SUBAGENTS_USAGE;
  let harness = 'claude';
  let directory = cwd;
  let codexHome: string | undefined;
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i] as string;
    if (word === '--') {
      args.push(...rest.slice(i + 1));
      break;
    }
    const value = rest[i + 1];
    if (value === undefined) return `${word} needs a value`;
    if (word === '--harness') harness = value;
    else if (word === '--dir') directory = path.resolve(cwd, value);
    else if (word === '--codex-home') codexHome = path.resolve(cwd, value);
    else return `unknown option ${word}`;
    i++;
  }
  return {
    verb: 'enroll',
    harness,
    directory,
    args,
    ...(codexHome !== undefined && { codexHome }),
  };
}

export async function runSubagentsCommand(
  words: readonly string[],
  deps: OwnerCommandDeps,
): Promise<number> {
  const parsed = parseSubagentsArgs(words, deps.cwd);
  if (typeof parsed === 'string') {
    deps.err(parsed);
    return 2;
  }
  let socketPath: string;
  try {
    socketPath = readPrivateFile(path.join(deps.remiHome, 'subagents', 'socket')).trim();
  } catch {
    deps.err('No remi hub with subagents is running. Start one with: remi start');
    return 1;
  }
  const key = readCapabilityToken(path.join(deps.remiHome, 'capability.key'));
  if (key === null) {
    deps.err('The local capability is missing; start the hub once to create it.');
    return 1;
  }
  let connection: Awaited<ReturnType<typeof connectHub>>;
  try {
    connection = await connectHub(socketPath, 'owner', key);
  } catch (error) {
    deps.err(`The hub refused: ${error instanceof Error ? error.message : 'unknown reason'}`);
    return 1;
  }
  try {
    const reply =
      parsed.verb === 'enroll'
        ? await connection.request(
            'enroll',
            {
              harness: parsed.harness,
              directory: parsed.directory,
              args: parsed.args,
              ...(parsed.codexHome !== undefined && { codex_home: parsed.codexHome }),
            },
            120_000,
          )
        : parsed.verb === 'ls'
          ? await connection.request('list', {}, 10_000)
          : await connection.request(parsed.verb, { session_id: parsed.sessionId }, 35_000);
    if (!reply.ok) {
      deps.err(reply.error);
      return 1;
    }
    deps.out(JSON.stringify(reply.result, null, 2));
    return 0;
  } finally {
    connection.close();
  }
}
