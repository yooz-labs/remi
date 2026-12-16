#!/usr/bin/env bun
/**
 * A protocol fixture for Card A3b: a real process that speaks ACP v1 over stdio the way agy 1.5.31
 * did in S1 and the A3 run (newline-delimited JSON-RPC, `session/update` notifications,
 * `session/request_permission` requests, `ask_question` as a `pending` tool call that ends the
 * turn and takes the next prompt as its answer).
 *
 * It is not agy: it only replays the observed shapes, driven by the prompt text. It records every
 * frame it receives in `$HOME/.fake-agy/frames.jsonl`, and every hook it "loads" (a
 * `.agents/hooks.json` in the session's cwd at the start of a prompt, as agy 1.5.31 does) in
 * `$HOME/.fake-agy/hook-fired`, so a test counts frames and effects instead of trusting remi.
 *
 * Prompts:
 *   ASK                 a pending ask_question (options Alpha, Beta), then end_turn
 *   ASKSLOW             the same, with end_turn 300 ms later
 *   PERM <path>         request permission; on allow, write <path>
 *   SLOW                run until session/cancel (stopReason cancelled)
 *   SILENT              never answer
 *   EXIT                exit mid-turn
 *   ERROR               a JSON-RPC error
 *   anything else       one agent message `ECHO: <text>`, then end_turn
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env['HOME'] ?? '/nonexistent';
const stateDir = join(home, '.fake-agy');
mkdirSync(join(stateDir, 'sessions'), { recursive: true });
const framesPath = join(stateDir, 'frames.jsonl');

type Id = number | string;
interface Entry {
  role: 'user' | 'assistant' | 'ask';
  text: string;
  toolCallId?: string;
  status?: string;
}
interface SessionState {
  id: string;
  cwd: string;
  history: Entry[];
  pendingQuestion: string | null;
}

const sessions = new Map<string, SessionState>();
let outstanding: { id: Id; sessionId: string; cancel?: () => void } | null = null;
let nextServerId = 1;
const permissionWaiters = new Map<Id, (result: unknown) => void>();

function send(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
}

function update(sessionId: string, u: Record<string, unknown>): void {
  send({ method: 'session/update', params: { sessionId, update: u } });
}

function persist(state: SessionState): void {
  writeFileSync(join(stateDir, 'sessions', `${state.id}.json`), JSON.stringify(state));
}

function hookCheck(state: SessionState): void {
  // agy 1.5.31 reloads workspace hooks at the start of every prompt (A3 H2b).
  if (existsSync(join(state.cwd, '.agents', 'hooks.json'))) {
    appendFileSync(join(stateDir, 'hook-fired'), `${state.id}\n`);
  }
}

function say(state: SessionState, text: string): void {
  update(state.id, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    messageId: `step-${state.history.length}`,
  });
  state.history.push({ role: 'assistant', text });
}

function askTool(status: string, toolCallId: string): Record<string, unknown> {
  const args = {
    questions: [{ is_multi_select: false, options: ['Alpha', 'Beta'], question: 'Pick one?' }],
  };
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    name: 'ask_question',
    args,
    status,
    kind: 'other',
    title: 'Run ask_question',
    rawInput: args,
  };
}

function finish(id: Id, stopReason: string): void {
  if (outstanding?.id === id) outstanding = null;
  send({ id, result: { stopReason, usage: { totalTokens: 1 } } });
}

async function prompt(id: Id, params: Record<string, unknown>): Promise<void> {
  const state = sessions.get(String(params['sessionId']));
  if (!state) {
    send({ id, error: { code: -32602, message: 'unknown session' } });
    return;
  }
  if (outstanding !== null) {
    // agy 1.5.31 settled the running turn early when a second prompt arrived (S1).
    appendFileSync(join(stateDir, 'overlap'), `${outstanding.id}->${id}\n`);
    finish(outstanding.id, 'end_turn');
  }
  outstanding = { id, sessionId: state.id };
  hookCheck(state);
  const blocks = Array.isArray(params['prompt']) ? params['prompt'] : [];
  const text = blocks
    .map((b) =>
      b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : '',
    )
    .join('');
  state.history.push({ role: 'user', text });

  if (state.pendingQuestion !== null) {
    const toolCallId = state.pendingQuestion;
    // Scripted answer endings: an error before the tool call completes, a turn that ends with the
    // question still pending, and a completed question whose turn settles a little later.
    if (text === 'ANSWER_ERROR') {
      outstanding = null;
      send({ id, error: { code: -32603, message: 'model error' } });
      return;
    }
    if (text === 'ANSWER_OPEN') {
      finish(id, 'end_turn');
      return;
    }
    state.pendingQuestion = null;
    update(state.id, askTool('in_progress', toolCallId));
    update(state.id, askTool('completed', toolCallId));
    state.history.push({ role: 'ask', text: 'completed', toolCallId, status: 'completed' });
    say(state, `ANSWERED: ${text}`);
    persist(state);
    if (text === 'ANSWER_SLOW') setTimeout(() => finish(id, 'end_turn'), 300);
    else finish(id, 'end_turn');
    return;
  }

  if (text === 'ASK' || text === 'ASKSLOW') {
    const toolCallId = `call_${Date.now()}`;
    update(state.id, { ...askTool('in_progress', toolCallId), sessionUpdate: 'tool_call' });
    update(state.id, askTool('pending', toolCallId));
    update(state.id, askTool('pending', toolCallId));
    state.pendingQuestion = toolCallId;
    state.history.push({ role: 'ask', text: 'pending', toolCallId, status: 'pending' });
    persist(state);
    // ASKSLOW keeps the asking turn open briefly, so an answer can arrive before it settles.
    if (text === 'ASKSLOW') setTimeout(() => finish(id, 'end_turn'), 300);
    else finish(id, 'end_turn');
    return;
  }
  if (text.startsWith('PERM ')) {
    const marker = text.slice(5).trim();
    const toolCallId = `call_perm_${Date.now()}`;
    const toolCall = {
      sessionUpdate: 'tool_call',
      toolCallId,
      name: 'run_command',
      args: { CommandLine: `touch ${marker}` },
      status: 'pending',
      kind: 'execute',
      title: `touch ${marker}`,
      rawInput: { CommandLine: `touch ${marker}` },
    };
    update(state.id, { ...toolCall, status: 'in_progress' });
    const requestId = `fake-acp:${nextServerId++}`;
    const result = await new Promise<unknown>((resolve) => {
      permissionWaiters.set(requestId, resolve);
      send({
        id: requestId,
        method: 'session/request_permission',
        params: {
          sessionId: state.id,
          toolCall,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    });
    const outcome = (result as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
    if (outcome?.outcome === 'selected' && outcome.optionId === 'allow') {
      writeFileSync(marker, 'allowed\n');
      say(state, 'ALLOWED');
    } else if (outcome?.outcome === 'cancelled') {
      say(state, 'CANCELLED');
    } else {
      say(state, 'DENIED');
    }
    persist(state);
    if (outstanding?.id === id)
      finish(id, outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn');
    return;
  }
  if (text === 'SLOW') {
    say(state, 'working');
    const timer = setTimeout(() => finish(id, 'end_turn'), 30_000);
    outstanding.cancel = () => {
      clearTimeout(timer);
      persist(state);
      finish(id, 'cancelled');
    };
    return;
  }
  if (text === 'SILENT') return;
  if (text === 'EXIT') process.exit(3);
  if (text === 'ERROR') {
    outstanding = null;
    send({ id, error: { code: -32603, message: 'model error' } });
    return;
  }
  say(state, `ECHO: ${text}`);
  persist(state);
  finish(id, 'end_turn');
}

function handle(frame: Record<string, unknown>): void {
  const method = frame['method'];
  const id = frame['id'] as Id | undefined;
  const params = (frame['params'] ?? {}) as Record<string, unknown>;
  if (typeof method !== 'string') {
    if (id !== undefined && permissionWaiters.has(id)) {
      const resolve = permissionWaiters.get(id);
      permissionWaiters.delete(id);
      resolve?.(frame['result']);
    }
    return;
  }
  switch (method) {
    case 'initialize':
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: 'fake-agy-acp', version: '0' },
          authMethods: [],
        },
      });
      return;
    case 'session/new': {
      const sid = crypto.randomUUID();
      const state: SessionState = {
        id: sid,
        cwd: String(params['cwd']),
        history: [],
        pendingQuestion: null,
      };
      sessions.set(sid, state);
      persist(state);
      send({ id, result: { sessionId: sid } });
      return;
    }
    case 'session/load': {
      const sid = String(params['sessionId']);
      const file = join(stateDir, 'sessions', `${sid}.json`);
      if (!existsSync(file)) {
        send({ id, error: { code: -32602, message: 'no such session' } });
        return;
      }
      const state = JSON.parse(readFileSync(file, 'utf8')) as SessionState;
      state.cwd = String(params['cwd']);
      sessions.set(sid, state);
      for (const entry of state.history) {
        if (entry.role === 'user') {
          update(sid, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: entry.text },
          });
        } else if (entry.role === 'assistant') {
          update(sid, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: entry.text },
          });
        } else {
          update(sid, {
            ...askTool(entry.status ?? 'completed', entry.toolCallId ?? 'x'),
            sessionUpdate: 'tool_call',
          });
        }
      }
      send({ id, result: {} });
      return;
    }
    case 'session/prompt':
      void prompt(id as Id, params);
      return;
    case 'session/cancel': {
      for (const [rid, resolve] of permissionWaiters) {
        permissionWaiters.delete(rid);
        resolve({ outcome: { outcome: 'cancelled' } });
      }
      outstanding?.cancel?.();
      return;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'method not found' } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    appendFileSync(framesPath, `${line}\n`);
    try {
      handle(JSON.parse(line) as Record<string, unknown>);
    } catch {
      process.exit(4);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
