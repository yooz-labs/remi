/**
 * Card A3b, M1 with agy ACP: a delegated worker's real `SessionInbox` over `AcpInboxWriter` and a
 * real `AcpAgySession` (the ACP protocol fixture process), the posture rules for agy parents and
 * workers, and a delegated parent's one MCP server reaching `session/new`. Every claim about
 * what reached "agy" reads the fixture's frame log.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Question, UUID } from '@remi/shared';

import { EventEmitter } from 'node:events';
import { parseAcpMcpHostArgs } from '../../src/harness/agy/acp-launch.ts';
import { buildAcpEnv } from '../../src/harness/agy/acp-qualification.ts';
import { AcpAgySession, type AcpMcpServer } from '../../src/harness/agy/acp-session.ts';
import { AgyLaunchRefusal } from '../../src/harness/agy/agy-session.ts';
import { AcpInboxWriter, DelegatedSession, type IpcPort } from '../../src/mcp/delegated-session.ts';
import { AGY_ACP_MCP_FLAG } from '../../src/mcp/subagent-hub.ts';
import {
  AGY_ACP_POSTURE,
  type AgySources,
  policyDigest,
  policyRefusal,
  resolveChildLaunch,
  resolveParentPolicy,
} from '../../src/session/delegation-posture.ts';
import { SessionInbox } from '../../src/session/session-inbox.ts';

const FIXTURE = join(import.meta.dir, '..', 'harness', 'agy', 'fixtures', 'fake-agy-acp.ts');
const ENTRY = join(import.meta.dir, '..', '..', 'src', 'entry.ts');

/** JSON lines from a child's stdout, awaited by predicate. */
function shimLines(stream: ReadableStream<Uint8Array>) {
  const seen: Record<string, unknown>[] = [];
  let buffer = '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) seen.push(JSON.parse(line) as Record<string, unknown>);
        nl = buffer.indexOf('\n');
      }
    }
  })();
  return {
    async until(match: (m: Record<string, unknown>) => boolean, ms = 20_000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const found = seen.find(match);
        if (found) return found;
        await Bun.sleep(20);
      }
      void pump;
      throw new Error(`no matching MCP reply; saw ${JSON.stringify(seen)}`);
    },
  };
}

let root: string;
let home: string;
let workspace: string;
const live: AcpAgySession[] = [];

function frames(): Record<string, unknown>[] {
  const file = join(home, '.fake-agy', 'frames.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const prompts = () =>
  frames()
    .filter((f) => f['method'] === 'session/prompt')
    .map((f) => (f['params'] as { prompt: { text: string }[] }).prompt.map((b) => b.text).join(''));

/** The inbox writer over `session`, with the durable binding equal to its bound ACP session. */
function inboxWriter(
  session: AcpAgySession,
  running: () => boolean = () => true,
  binding: () => string | undefined = () => session.boundSessionId ?? undefined,
): AcpInboxWriter {
  return new AcpInboxWriter({ writer: () => session.writer, running, binding });
}

async function startSession(mcpServers: readonly AcpMcpServer[] = []) {
  const cards: Question[] = [];
  let bound: string | null = null;
  const session = new AcpAgySession({
    sessionId: crypto.randomUUID() as UUID,
    launch: {
      command: process.execPath,
      args: [FIXTURE],
      env: buildAcpEnv(process.env, home, join(root, 'tmp')),
    },
    workingDirectory: workspace,
    loadSessionId: null,
    mcpServers,
    checkPolicy: () => null,
    sessionRegistry: { getQuestion: () => null, removeQuestion: () => true },
    present: (q) => cards.push(q),
    onQuestionResolved: () => {},
    onStatus: () => {},
    emitTranscript: () => {},
    onSystemNotice: () => {},
    onBound: (id) => {
      bound = id;
    },
    readBinding: () => (bound === null ? null : { harness: 'agy', harnessSessionId: bound }),
    onExit: () => {},
    log: () => {},
  });
  live.push(session);
  await session.start();
  return { session, cards };
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await Bun.sleep(10);
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'remi-a3b-m1-')));
  home = join(root, 'home');
  workspace = join(root, 'ws');
  mkdirSync(home);
  mkdirSync(join(root, 'tmp'));
  mkdirSync(join(workspace, '.git'), { recursive: true });
});

afterEach(async () => {
  for (const s of live.splice(0)) await s.runtime.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe('an agy ACP worker behind a real SessionInbox (A3b, M1)', () => {
  test('an agent message is one prompt, accepted only on agy settlement; a repeat id is never rewritten', async () => {
    const { session } = await startSession();
    const inbox = new SessionInbox(inboxWriter(session, () => session.runtime.isRunning));
    expect(await inbox.sendAgent('r1', 'parent-1', 'do the task')).toEqual({
      outcome: 'accepted',
      method: 'session/prompt',
    });
    expect(await inbox.sendAgent('r1', 'parent-1', 'do the task')).toEqual({
      outcome: 'accepted',
      method: 'session/prompt',
    });
    expect(prompts()).toEqual(['do the task']);
  });

  test('busy and a pending question refuse an agent message with zero frames', async () => {
    const { session, cards } = await startSession();
    const inbox = new SessionInbox(inboxWriter(session));
    const slow = session.writer.send('SLOW', 'human', () => true);
    expect(await inbox.sendAgent('r2', 'parent-1', 'while busy')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    session.writer.cancel();
    if (slow.kind === 'sent') await slow.settled;
    const ask = session.writer.send('ASK', 'human', () => true);
    if (ask.kind === 'sent') await ask.settled;
    expect(cards).toHaveLength(1);
    expect(await inbox.sendAgent('r3', 'parent-1', 'while asked')).toEqual({
      outcome: 'refused',
      code: 'prompt_up',
    });
    expect(prompts()).toEqual(['SLOW', 'ASK']);
  });

  test('a second parent message during a parent turn is refused at admission, never written after it', async () => {
    const { session } = await startSession();
    const inbox = new SessionInbox(inboxWriter(session));
    // The first parent turn runs THROUGH the inbox, so it holds the inbox's turn lock.
    const first = inbox.sendAgent('a1', 'parent-1', 'SLOW');
    await waitFor(() => prompts().length === 1);
    expect(session.writer.readiness()).toBe('busy');
    const second = await inbox.sendAgent('a2', 'parent-1', 'queued behind');
    expect(second).toEqual({ outcome: 'refused', code: 'busy' });
    session.writer.cancel();
    expect(await first).toEqual({ outcome: 'accepted', method: 'session/prompt' });
    await Bun.sleep(100);
    // Nothing was written after the first turn settled.
    expect(prompts()).toEqual(['SLOW']);
    // The refused id wrote nothing, so the parent may send it again once idle.
    expect(await inbox.sendAgent('a2', 'parent-1', 'queued behind')).toMatchObject({
      outcome: 'accepted',
    });
    expect(prompts()).toEqual(['SLOW', 'queued behind']);
  });

  test('a writer bound to another ACP session than the durable binding is refused with zero frames', async () => {
    const { session } = await startSession();
    let binding: string | undefined = 'some-other-acp-session';
    const inbox = new SessionInbox(
      inboxWriter(
        session,
        () => true,
        () => binding,
      ),
    );
    expect(await inbox.sendAgent('b1', 'parent-1', 'mismatch')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    binding = undefined;
    expect(await inbox.sendAgent('b2', 'parent-1', 'unbound')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(prompts()).toEqual([]);
    // The effect boundary reads the binding again: a change after admission writes nothing.
    binding = session.boundSessionId ?? undefined;
    const writer = inboxWriter(
      session,
      () => true,
      () => binding,
    );
    expect(writer.incarnation()).not.toBeNull();
    const outcome = await writer.write(
      'changed at the boundary',
      () => {
        binding = 'rebound-meanwhile';
        return null;
      },
      () => {},
    );
    expect(outcome).toEqual({ kind: 'refused', code: 'unavailable' });
    expect(prompts()).toEqual([]);
  });

  test('human input sets human_active before its effect; the parent is refused until hand-back', async () => {
    const { session } = await startSession();
    const inbox = new SessionInbox(inboxWriter(session));
    // The ingress path: latch first, then the human's own prompt through the same writer.
    inbox.noteHumanInput();
    const human = session.writer.send('human turn', 'human', () => true);
    if (human.kind === 'sent') await human.settled;
    expect(await inbox.sendAgent('r4', 'parent-1', 'agent turn')).toEqual({
      outcome: 'refused',
      code: 'human_active',
    });
    expect(prompts()).toEqual(['human turn']);
    expect(await inbox.handBack()).toEqual({ outcome: 'accepted' });
    expect(await inbox.sendAgent('r5', 'parent-1', 'agent turn')).toMatchObject({
      outcome: 'accepted',
    });
    expect(prompts()).toEqual(['human turn', 'agent turn']);
  });

  test('a fenced or gone runtime is unavailable; a lost prompt is uncertain', async () => {
    const { session } = await startSession();
    let running = true;
    const inbox = new SessionInbox(inboxWriter(session, () => running));
    running = false;
    expect(await inbox.sendAgent('r6', 'parent-1', 'x')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    running = true;
    const exit = await inbox.sendAgent('r7', 'parent-1', 'EXIT');
    expect(exit).toEqual({ outcome: 'uncertain' });
    expect(await inbox.sendAgent('r8', 'parent-1', 'after')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
  });
});

/** The daemon's end of the hub channel, in process, as `delegated-session.test.ts` drives it. */
class HubPort extends EventEmitter implements IpcPort {
  readonly sent: Record<string, unknown>[] = [];
  connected = true;
  send = (message: unknown): boolean => {
    this.sent.push(message as Record<string, unknown>);
    return true;
  };
  disconnect = (): void => {
    this.connected = false;
  };
  async reply(id: number): Promise<Record<string, unknown>> {
    for (let i = 0; i < 1000; i++) {
      const found = this.sent.find((m) => m['t'] === 'res' && m['id'] === id);
      if (found) return found['value'] as Record<string, unknown>;
      await Bun.sleep(5);
    }
    throw new Error(`no reply to ${id}`);
  }
}

describe("the hub's send reaches an agy ACP worker (A3b, M1)", () => {
  test('a hub send frame is one prompt, accepted on settlement; a send during it is refused busy', async () => {
    const { session } = await startSession();
    const port = new HubPort();
    const delegated = new DelegatedSession({
      port,
      launch: { t: 'launch', v: 1, nonce: 'n', role: 'child', hostArgs: [] },
      sessionId: 'worker-1',
      incarnation: () => session.writer.incarnation(),
      writer: inboxWriter(session),
      log: () => {},
    });
    const binding = delegated.bind(2_000);
    port.emit('message', { t: 'ack', nonce: 'n' });
    expect(await binding).toBe(true);
    let id = 1;
    const send = (requestId: string, text: string) => {
      const n = id++;
      port.emit('message', {
        t: 'req',
        id: n,
        op: 'send',
        nonce: 'n',
        requestId,
        parentSessionId: 'parent-1',
        text,
        deadline: Date.now() + 10_000,
      });
      return port.reply(n);
    };
    expect(await send('h1', 'from the parent')).toEqual({
      result: { outcome: 'accepted', method: 'session/prompt' },
    });
    expect(prompts()).toEqual(['from the parent']);
    const slow = send('h2', 'SLOW');
    await waitFor(() => prompts().length === 2);
    expect(await send('h3', 'during the turn')).toEqual({
      result: { outcome: 'refused', code: 'busy' },
    });
    session.writer.cancel();
    expect(await slow).toEqual({ result: { outcome: 'accepted', method: 'session/prompt' } });
    await Bun.sleep(50);
    expect(prompts()).toEqual(['from the parent', 'SLOW']);
  });
});

describe('the MCP spawn_agent tool offers agy (A3b, M1)', () => {
  test('a real tools/list from the stdio shim lists agy as a spawn_agent harness', async () => {
    const shim = Bun.spawn(
      [
        process.execPath,
        ENTRY,
        '--internal-mcp-stdio',
        '--socket',
        '/nonexistent/s',
        '--credential',
        '/nonexistent/c',
      ],
      { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env['PATH'] ?? '' } },
    );
    try {
      const lines = shimLines(shim.stdout);
      shim.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`,
      );
      shim.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      );
      shim.stdin.flush();
      const listed = await lines.until((m) => m['id'] === 2);
      const tools = (listed['result'] as { tools: { name: string; inputSchema: unknown }[] }).tools;
      const spawn = tools.find((t) => t.name === 'spawn_agent');
      const harness = (spawn?.inputSchema as { properties: { harness: { enum: string[] } } })
        .properties.harness;
      expect(harness.enum).toEqual(['claude', 'codex', 'agy']);
    } finally {
      shim.kill();
      await shim.exited;
    }
  }, 30_000);
});

describe('a delegated agy ACP parent enrolls only the hub shim (A3b, M1)', () => {
  test('the host arguments become the session/new MCP servers; a worker gets none', async () => {
    const descriptor = {
      name: 'remi',
      command: '/opt/remi/bin/remi',
      args: ['--internal-mcp-stdio', '--socket', '/tmp/s', '--credential', '/tmp/c'],
    };
    const servers = parseAcpMcpHostArgs(
      [AGY_ACP_MCP_FLAG, JSON.stringify(descriptor)],
      AGY_ACP_MCP_FLAG,
    );
    expect(servers).toEqual([{ ...descriptor, env: [] }]);
    expect(parseAcpMcpHostArgs([], AGY_ACP_MCP_FLAG)).toEqual([]);
    expect(parseAcpMcpHostArgs(undefined, AGY_ACP_MCP_FLAG)).toEqual([]);
    for (const bad of [
      ['--model', 'x'],
      [AGY_ACP_MCP_FLAG, '{'],
      [AGY_ACP_MCP_FLAG, JSON.stringify({ ...descriptor, name: 'other' })],
      [AGY_ACP_MCP_FLAG, JSON.stringify({ ...descriptor, command: 'relative' })],
      [AGY_ACP_MCP_FLAG, JSON.stringify({ ...descriptor, env: [{ name: 'X', value: 'y' }] })],
    ]) {
      expect(() => parseAcpMcpHostArgs(bad, AGY_ACP_MCP_FLAG)).toThrow(AgyLaunchRefusal);
    }

    await startSession(servers);
    const created = frames().find((f) => f['method'] === 'session/new');
    expect((created?.['params'] as { mcpServers: unknown }).mcpServers).toEqual(servers);
  });
});

describe('posture for agy ACP parents and workers (A3b, M1)', () => {
  const qualified: AgySources = {
    ok: true,
    binarySha256: 'b'.repeat(64),
    settingsSha256: 's'.repeat(64),
  };

  test('a qualified ACP launch resolves to approval for commands and writes, with no arguments', () => {
    const parent = resolveParentPolicy('agy', [], { agy: qualified });
    expect(parent).toMatchObject({
      ok: true,
      policy: { harness: 'agy', posture: AGY_ACP_POSTURE },
    });
    expect(resolveParentPolicy('agy', ['--model', 'x'], { agy: qualified }).ok).toBe(false);
    expect(
      resolveParentPolicy('agy', [], { agy: { ok: false, reason: 'no receipt' } }),
    ).toMatchObject({ ok: false });
    const child = resolveChildLaunch('agy', { agy: qualified });
    expect(child).toMatchObject({ ok: true, args: [] });
    expect(policyRefusal(parent, child)).toBeNull();
  });

  test('a worker on another qualified setup than its agy parent is refused', () => {
    const parent = resolveParentPolicy('agy', [], { agy: qualified });
    const other = resolveChildLaunch('agy', {
      agy: { ...qualified, settingsSha256: 'x'.repeat(64) },
    });
    expect(policyRefusal(parent, other)).toContain('differs');
    if (!other.ok) throw new Error('expected a resolved launch');
    if (parent.ok) expect(policyDigest(parent.policy)).not.toBe(policyDigest(other.policy));
  });

  test('an unqualified worker is not comparable', () => {
    const parent = resolveParentPolicy('agy', [], { agy: qualified });
    const child = resolveChildLaunch('agy', { agy: { ok: false, reason: 'drifted' } });
    expect(policyRefusal(parent, child)).toContain('not comparable');
  });
});
