import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import {
  SESSION_CHOICE_EFFORTS_MAX,
  SESSION_CHOICE_MODELS_MAX,
  type SessionModelChoice,
  choiceRecord,
  isSessionChoiceText,
  sessionChoiceLabel,
} from '@remi/shared';
import type { ListSessionChoices } from '../types.ts';
import { AppServerClient } from './app-server-client.ts';
import { resolveCodexSocketPath } from './codex-socket.ts';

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
  do {
    signal.throwIfAborted();
    const page = choiceRecord(
      await request('model/list', { limit: 8, cursor, includeHidden: false }),
    );
    if (!page || !Array.isArray(page['data'])) throw new Error('Invalid model list page');
    for (const raw of page['data']) {
      if (models.size >= SESSION_CHOICE_MODELS_MAX) break;
      const model = choiceRecord(raw);
      const id = model?.['id'];
      if (!model || model['hidden'] !== false || !isSessionChoiceText(id) || id.startsWith('-'))
        continue;
      const label = model['displayName'];
      const offered = model['supportedReasoningEfforts'];
      const efforts = Array.isArray(offered)
        ? [
            ...new Set(
              offered
                .map((row) => choiceRecord(row)?.['reasoningEffort'])
                .filter(isSessionChoiceText),
            ),
          ]
        : [];
      const defaultEffort = model['defaultReasoningEffort'];
      const boundedEfforts = efforts.slice(0, SESSION_CHOICE_EFFORTS_MAX);
      models.set(id, {
        id,
        label:
          (typeof label === 'string'
            ? sessionChoiceLabel(stripVTControlCharacters(label))
            : undefined) ?? id,
        efforts: boundedEfforts,
        defaultEffort:
          isSessionChoiceText(defaultEffort) && boundedEfforts.includes(defaultEffort)
            ? defaultEffort
            : null,
        isDefault: model['isDefault'] === true,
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
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return { status: 'listed', models: [...models.values()] } as const;
}

async function withStdio(
  command: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof readChoices>>> {
  signal.throwIfAborted();
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], {
    env,
    cwd: env['HOME'],
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  const stopReading = () => lines.close();
  child.on('error', stopReading);
  child.stdin.on('error', stopReading);
  const abort = () => {
    child.kill('SIGKILL');
    stopReading();
  };
  signal.addEventListener('abort', abort, { once: true });
  const input = lines[Symbol.asyncIterator]();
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
    child.stdin.end();
    stopReading();
    const kill = setTimeout(() => child.kill('SIGKILL'), 100);
    await exited;
    clearTimeout(kill);
    signal.removeEventListener('abort', abort);
  }
}

export const listCodexChoices: ListSessionChoices = async ({ env, command, running, signal }) => {
  if (!running) return withStdio(command, env, signal);
  const socket = resolveCodexSocketPath(env);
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
