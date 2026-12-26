import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  type HandoffBriefOutcome,
  type HandoffBriefRequest,
  type HandoffBriefResult,
  type HandoffOmission,
  type UUID,
  escapeUnsafeText,
  generateId,
  now,
} from '@remi/shared';
import type { BriefHistory, RegisteredHarnessSession } from '../../harness/types.ts';
import type { SessionRegistry } from '../../session/session-registry.ts';
import type { SessionComposerService } from './composer-events.ts';

const SAFE_GIT_PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
const MAX_GIT_BYTES = 64 * 1024;
const EXCERPT_BYTES = 2 * 1024;
const noHistory: BriefHistory = { users: [], truncated: true };
const encoder = new TextEncoder();

function excerpt(text: string, singleLine = false): string {
  const marker = '\n[Truncated]';
  const parts: string[] = [];
  let bytes = 0;
  for (const point of text) {
    const safe =
      singleLine && (point === '\n' || point === '\t')
        ? point === '\n'
          ? '\\n'
          : '\\t'
        : escapeUnsafeText(point.length === 1 && /[\uD800-\uDFFF]/.test(point) ? '\uFFFD' : point);
    bytes += encoder.encode(safe).length;
    if (bytes > EXCERPT_BYTES - marker.length) return parts.join('') + marker;
    parts.push(safe);
  }
  return parts.join('');
}

interface GitBudget {
  readonly signal: AbortSignal;
  usedBytes: number;
}

function git(
  cwd: string,
  args: readonly string[],
  budget: GitBudget,
  env?: Record<string, string>,
): Promise<string | undefined> {
  if (!cwd || budget.signal.aborted || budget.usedBytes >= MAX_GIT_BYTES)
    return Promise.resolve(undefined);
  const executable = Bun.which('git', { PATH: SAFE_GIT_PATH });
  if (!executable) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const child = spawn(
      executable,
      ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
      {
        cwd,
        env: {
          PATH: SAFE_GIT_PATH,
          HOME: process.env['HOME'],
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      },
    );
    const buffers: Buffer[] = [];
    let failed = false;
    const stop = () => {
      failed = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    budget.signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (buffer: Buffer) => {
      budget.usedBytes += buffer.length;
      if (budget.usedBytes > MAX_GIT_BYTES) stop();
      else buffers.push(buffer);
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      budget.signal.removeEventListener('abort', stop);
      resolve(
        code === 0 && !failed && budget.usedBytes <= MAX_GIT_BYTES
          ? Buffer.concat(buffers).toString('utf8')
          : undefined,
      );
    });
  });
}

/**
 * Git can run a repository's clean filters while refreshing status even with optional locks
 * off. Resolve paths and HEAD with read-only Git builtins, then borrow the index, object store
 * and worktree through a scratch Git directory that has no repository-supplied config.
 */
async function gitStatus(directory: string, budget: GitBudget): Promise<string | undefined> {
  const [paths, head] = await Promise.all([
    git(
      directory,
      [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-path',
        'index',
        '--git-path',
        'objects',
        '--show-object-format',
      ],
      budget,
    ),
    git(directory, ['rev-parse', '--verify', '--quiet', 'HEAD'], budget),
  ]);
  const lines = paths?.trimEnd().split('\n');
  if (lines?.length !== 4 || budget.signal.aborted) return undefined;
  const [worktree, index, objects, format] = lines;
  if (
    !worktree ||
    !index ||
    !objects ||
    ![worktree, index, objects].every(isAbsolute) ||
    (format !== 'sha1' && format !== 'sha256')
  )
    return undefined;
  const oid = head?.trimEnd();
  if (oid && (!/^[0-9a-f]+$/.test(oid) || oid.length !== (format === 'sha1' ? 40 : 64)))
    return undefined;
  let scratch: string | undefined;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'remi-brief-git-'));
    const initialized = await git(
      scratch,
      ['init', '--quiet', '--bare', '--template=', `--object-format=${format}`],
      budget,
    );
    if (initialized === undefined) return undefined;
    if (oid) await writeFile(join(scratch, 'HEAD'), `${oid}\n`);
    return await git(
      worktree,
      ['-c', 'core.bare=false', 'status', '--porcelain=v1', '-z', '--ignore-submodules=dirty'],
      budget,
      {
        GIT_DIR: scratch,
        GIT_WORK_TREE: worktree,
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: objects,
      },
    );
  } catch {
    return undefined;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

function changedEntries(output: string | undefined): number | undefined {
  if (output === undefined) return undefined;
  if (!output.length) return 0;
  if (!output.endsWith('\0')) return undefined;
  const entries = output.slice(0, -1).split('\0');
  let count = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4 || entry[2] !== ' ') return undefined;
    if (/[RC]/.test(entry.slice(0, 2)) && !entries[++i]) return undefined;
    count++;
  }
  return count;
}

export async function buildHandoff(
  directory: string,
  history: (signal: AbortSignal) => Promise<BriefHistory>,
  signal: AbortSignal,
): Promise<HandoffBriefOutcome> {
  const gitBudget = { signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]), usedBytes: 0 };
  const historySignal = AbortSignal.any([signal, AbortSignal.timeout(4600)]);
  const [branchText, status, transcript] = await Promise.all([
    git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitBudget),
    gitStatus(directory, gitBudget),
    history(historySignal).catch(() => noHistory),
  ]);
  signal.throwIfAborted();
  const branch = branchText?.trimEnd();
  const changed = changedEntries(status);
  const omitted: HandoffOmission[] = [];
  const lines: string[] = [];
  if (directory) lines.push(`Directory: ${excerpt(directory, true)}`);
  else omitted.push('directory');
  if (branch) lines.push(`Branch: ${excerpt(branch, true)}`);
  else omitted.push('branch');
  if (changed !== undefined) lines.push(`Changed entries: ${changed}`);
  else omitted.push('git_status');
  if (transcript.users.length) {
    lines.push('', 'Recent user messages');
    transcript.users
      .slice(-3)
      .forEach((user, index) => lines.push(`${index + 1}. ${excerpt(user)}`));
  } else omitted.push('user_messages');
  if (transcript.final) lines.push('', 'Latest final answer', excerpt(transcript.final));
  else omitted.push('final_answer');
  if (transcript.truncated) omitted.push('history_truncated');
  return { outcome: 'ready', brief: lines.join('\n'), omitted };
}

export function createHandoffHandler(
  sessions: SessionRegistry,
  harnessFor: (id: UUID) => Pick<RegisteredHarnessSession, 'readBrief'> | undefined,
  capture: SessionComposerService['captureSessionAction'],
  deadlineMs = 5000,
) {
  const reading = new Set<UUID>();
  const connections = new Set<UUID>();
  return async (
    connection: UUID,
    request: HandoffBriefRequest,
    deliver: (result: HandoffBriefResult) => void,
  ) => {
    const { sessionId } = request;
    const reply = (outcome: HandoffBriefOutcome) =>
      deliver({
        type: 'handoff_brief_result',
        id: generateId(),
        timestamp: now(),
        requestId: request.id,
        sessionId,
        ...outcome,
      });
    let authority: ReturnType<typeof capture> = null;
    const refuse = (code: 'unavailable' | 'not_attached' | 'busy') => {
      const result = () => reply({ outcome: 'refused', code });
      if (authority) authority.commit(result);
      else result();
    };
    try {
      authority = capture(connection, sessionId);
      const session = sessions.getSessionForConnection(connection);
      if (!authority || session?.sessionId !== sessionId) return refuse('not_attached');
      const { binding, current, commit } = authority;
      const reader = harnessFor(sessionId)?.readBrief;
      if (!reader) return refuse('unavailable');
      if (connections.has(connection) || reading.has(sessionId)) return refuse('busy');

      connections.add(connection);
      reading.add(sessionId);
      const stop = new AbortController();
      const watch = setInterval(() => {
        if (!current()) stop.abort();
      }, 50);
      const deadline = setTimeout(() => stop.abort(), deadlineMs);
      try {
        const result = await Promise.race([
          buildHandoff(session.workingDirectory, (signal) => reader(binding, signal), stop.signal),
          new Promise<never>((_, reject) => {
            stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true });
          }),
        ]);
        commit(() => reply(result));
      } finally {
        clearTimeout(deadline);
        clearInterval(watch);
        connections.delete(connection);
        reading.delete(sessionId);
      }
    } catch {
      refuse('unavailable');
    }
  };
}
