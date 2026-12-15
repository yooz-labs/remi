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

import { parseAcpMcpHostArgs } from '../../src/harness/agy/acp-launch.ts';
import { buildAcpEnv } from '../../src/harness/agy/acp-qualification.ts';
import { AcpAgySession, type AcpMcpServer } from '../../src/harness/agy/acp-session.ts';
import { AgyLaunchRefusal } from '../../src/harness/agy/agy-session.ts';
import { AcpInboxWriter } from '../../src/mcp/delegated-session.ts';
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

async function startSession(mcpServers: readonly AcpMcpServer[] = []) {
  const cards: Question[] = [];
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
    onBound: () => {},
    onExit: () => {},
    log: () => {},
  });
  live.push(session);
  await session.start();
  return { session, cards };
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
    const inbox = new SessionInbox(
      new AcpInboxWriter({
        writer: () => session.writer,
        running: () => session.runtime.isRunning,
      }),
    );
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
    const inbox = new SessionInbox(
      new AcpInboxWriter({ writer: () => session.writer, running: () => true }),
    );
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

  test('human input sets human_active before its effect; the parent is refused until hand-back', async () => {
    const { session } = await startSession();
    const inbox = new SessionInbox(
      new AcpInboxWriter({ writer: () => session.writer, running: () => true }),
    );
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
    const inbox = new SessionInbox(
      new AcpInboxWriter({ writer: () => session.writer, running: () => running }),
    );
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
