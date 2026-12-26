import { spawn } from 'node:child_process';
import {
  SESSION_CHOICE_MODELS_MAX,
  type SessionModelChoice,
  isSessionChoiceText,
} from '@remi/shared';
import { isModelArg } from '../model-args.ts';
import type { ListSessionChoices } from '../types.ts';

// Enough for a full catalog at the protocol's UTF-8 text bounds.
const MAX_STDOUT = 64 * 1024;
const MAX_STDERR = 16 * 1024;
const PREAMBLE = 'Fetching available models...';

function parseModels(output: string): SessionModelChoice[] | undefined {
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  if (lines.pop() !== '') return undefined;
  if (lines[0] === PREAMBLE) lines.shift();
  if (lines.length === 0 || lines.length > SESSION_CHOICE_MODELS_MAX) return undefined;
  const ids = new Set<string>();
  const models: SessionModelChoice[] = [];
  for (const line of lines) {
    const [id, label, extra] = line.split('\t');
    if (extra !== undefined || !isModelArg(id) || !isSessionChoiceText(label) || ids.has(id))
      return undefined;
    ids.add(id);
    models.push({ id, label, efforts: [], defaultEffort: null, isDefault: false });
  }
  return models;
}

export const listAgyModelChoices: ListSessionChoices = async ({ command, env, signal }) => {
  signal.throwIfAborted();
  const child = spawn(command, ['models'], {
    cwd: env['HOME'],
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let failed = false;
  let groupEnded = false;
  const killGroup = () => {
    if (groupEnded || child.pid === undefined) return;
    groupEnded = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  const abort = () => {
    failed = true;
    killGroup();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDOUT) abort();
    else stdout.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR) abort();
  });
  child.stdout.on('error', abort);
  child.stderr.on('error', abort);
  child.once('exit', killGroup);
  child.once('error', abort);
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  signal.addEventListener('abort', abort, { once: true });
  try {
    const code = await closed;
    if (!failed && !signal.aborted && code === 0) {
      try {
        const input = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdout));
        const models = parseModels(input);
        if (models) return { status: 'listed', models };
      } catch {
        // Invalid UTF-8 cannot be represented on the wire.
      }
    }
    return { status: 'unavailable', models: [] };
  } finally {
    signal.removeEventListener('abort', abort);
    killGroup();
  }
};
