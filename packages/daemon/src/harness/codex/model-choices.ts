import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  SESSION_CHOICE_EFFORTS_MAX,
  SESSION_CHOICE_MODELS_MAX,
  type SessionModelChoice,
  choiceRecord,
  isSessionChoiceEffort,
  isSessionChoiceText,
  sessionChoiceLabel,
} from '@remi/shared';
import type { ListSessionChoices } from '../types.ts';
import { AppServerClient } from './app-server-client.ts';
import { MissingCodexSocketError, resolveCodexSocketPath } from './codex-socket.ts';

const MAX_PAGES = 20;
const MAX_LINE_LENGTH = 1024 * 1024;

type Request = (method: string, params: object) => Promise<unknown>;

async function readChoices(request: Request, signal: AbortSignal) {
  const account = choiceRecord(await request('account/read', { refreshToken: false }));
  if (!account || typeof account['requiresOpenaiAuth'] !== 'boolean')
    throw new Error('Invalid account report');
  if (account['requiresOpenaiAuth'] && account['account'] === null)
    return { status: 'signed_out', models: [] } as const;

  const models = new Map<string, SessionModelChoice>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let index = 0; index < MAX_PAGES; index++) {
    signal.throwIfAborted();
    const page = choiceRecord(
      await request('model/list', { limit: 8, cursor, includeHidden: false }),
    );
    if (!page || !Array.isArray(page['data'])) throw new Error('Invalid model list page');
    for (const raw of page['data']) {
      const model = choiceRecord(raw);
      const id = model?.['id'];
      if (!model || model['hidden'] !== false || !isSessionChoiceText(id) || id.startsWith('-'))
        continue;
      const isDefault = model['isDefault'] === true;
      if (models.size === SESSION_CHOICE_MODELS_MAX && !models.has(id)) {
        if (!isDefault) continue;
        const last = [...models.values()].reverse().find((entry) => !entry.isDefault);
        if (!last) continue;
        models.delete(last.id);
      }
      const label = model['displayName'];
      const offered = model['supportedReasoningEfforts'];
      const efforts = Array.isArray(offered)
        ? [
            ...new Set(
              offered
                .map((row) => choiceRecord(row)?.['reasoningEffort'])
                .filter(isSessionChoiceEffort),
            ),
          ]
        : [];
      const declared = model['defaultReasoningEffort'];
      const defaultEffort = isSessionChoiceEffort(declared) ? declared : null;
      const boundedEfforts = efforts.slice(0, SESSION_CHOICE_EFFORTS_MAX);
      if (defaultEffort !== null && !boundedEfforts.includes(defaultEffort)) {
        if (boundedEfforts.length === SESSION_CHOICE_EFFORTS_MAX) boundedEfforts.pop();
        boundedEfforts.push(defaultEffort);
      }
      models.set(id, {
        id,
        label:
          (typeof label === 'string'
            ? sessionChoiceLabel(stripVTControlCharacters(label))
            : undefined) ?? id,
        efforts: boundedEfforts,
        defaultEffort,
        isDefault,
      });
    }
    const next = page['nextCursor'];
    if (
      next !== null &&
      next !== undefined &&
      (typeof next !== 'string' || next.length === 0 || next.length > 4096 || seen.has(next))
    )
      throw new Error('Invalid model list cursor');
    cursor = typeof next === 'string' ? next : null;
    if (cursor === null) return { status: 'listed', models: [...models.values()] } as const;
    seen.add(cursor);
  }
  // An unfinished catalog might hide its default beyond the budget.
  throw new Error('Codex model list exceeded its page limit');
}

async function* boundedLines(stream: import('node:stream').Readable) {
  let line = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const parts = (chunk as string).split('\n');
    for (const part of parts.slice(0, -1)) {
      if (line.length + part.length > MAX_LINE_LENGTH) throw new Error('Codex RPC line too large');
      yield line + part;
      line = '';
    }
    line += parts.at(-1) ?? '';
    if (line.length > MAX_LINE_LENGTH) throw new Error('Codex RPC line too large');
  }
  if (line) yield line;
}

async function withStdio(
  command: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof readChoices>>> {
  signal.throwIfAborted();
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], {
    env,
    cwd: env['HOME'] || homedir(),
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const { promise: exited, resolve: finished } = Promise.withResolvers<void>();
  child.once('exit', () => finished());
  child.once('error', () => {
    finished();
    child.stdout.destroy();
  });
  child.stdin.on('error', () => child.stdout.destroy());
  let groupEnded = false;
  const killGroup = () => {
    if (groupEnded || child.pid === undefined) return;
    groupEnded = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The process group may already have ended.
    }
  };
  const abort = () => {
    killGroup();
    child.stdout.destroy();
  };
  signal.addEventListener('abort', abort, { once: true });
  const input = boundedLines(child.stdout);
  let id = 0;
  const request: Request = async (method, params) => {
    signal.throwIfAborted();
    const requestId = ++id;
    child.stdin.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    for (;;) {
      const { value, done } = await input.next();
      if (done) throw new Error('Codex stdio app-server closed');
      signal.throwIfAborted();
      const frame = choiceRecord(JSON.parse(value));
      if (frame?.['id'] !== requestId) continue;
      if (frame['error'] !== undefined) throw new Error('Codex listing RPC failed');
      return frame['result'];
    }
  };
  try {
    await request('initialize', { clientInfo: { name: 'remi', version: '1' } });
    child.stdin.write('{"method":"initialized"}\n');
    return await readChoices(request, signal);
  } finally {
    signal.removeEventListener('abort', abort);
    killGroup();
    child.stdin.destroy();
    child.stdout.destroy();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000);
      }),
    ]);
    clearTimeout(timer);
  }
}

export const listCodexChoices: ListSessionChoices = async ({ env, command, running, signal }) => {
  if (!existsSync(env['CODEX_HOME'] || join(env['HOME'] || homedir(), '.codex')))
    return { status: 'signed_out', models: [] };
  if (!running) return withStdio(command, env, signal);
  let socket: string;
  try {
    socket = resolveCodexSocketPath(env, { homedir: env['HOME'] || homedir() });
  } catch (error) {
    if (!(error instanceof MissingCodexSocketError)) throw error;
    return withStdio(command, env, signal);
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const client = new AppServerClient(
    { socketPath: () => socket, clientInfo: { name: 'remi', title: null, version: '1' } },
    (event) => {
      if (event.type === 'ready') resolve();
    },
  );
  const abort = () => {
    client.stop();
    reject(signal.reason);
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    client.start();
    await promise;
    return await readChoices((method, params) => client.request(method, params), signal);
  } finally {
    signal.removeEventListener('abort', abort);
    client.stop();
  }
};
