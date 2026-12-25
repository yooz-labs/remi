/**
 * M1 SessionInbox: the admission point for a delegating parent's chat lines, against the REAL
 * harness writers.
 *
 * Claude: a real `PTYSession` running a shell that records every submitted line, driven by the
 * real `ClaudeInboxWriter` (the existing guarded `submitInput` path). The decision channel and
 * the shared `promptUp` signal are the inputs a real session would compute; the tests set them.
 * The text-to-Enter pause is the PTY's own injectable dependency, used to change state at the
 * exact effect boundary between the two guard phases.
 *
 * Codex: the real `CodexTextWriter` and `AppServerClient` over a Unix WebSocket to the shared
 * `FakeAppServer` fixture, through the session's real start-only client (`startOnlyClient`) and
 * the real `CodexInboxWriter`, so `turn/start` versus a `busy` refusal is the writer's own
 * arbitration.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AppServerClient } from '../../src/harness/codex/app-server-client.ts';
import { startOnlyClient } from '../../src/harness/codex/codex-session.ts';
import { CodexTextWriter } from '../../src/harness/codex/codex-text-writer.ts';
import type { DecisionChannel, HarnessStructuredChat } from '../../src/harness/types.ts';
import {
  ClaudeInboxWriter,
  ClaudeInputView,
  CodexInboxWriter,
} from '../../src/mcp/delegated-session.ts';
import { PTYSession } from '../../src/pty/index.ts';
import {
  INBOX_LIMITS,
  type InboxResult,
  SessionInbox,
  agentTextRefusal,
} from '../../src/session/session-inbox.ts';
import { FakeAppServer } from '../helpers/fake-app-server.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// A Ctrl-C drops the line that was typed, as it clears a message box, and ends nothing.
const RECORDER =
  'trap "" INT; stty -echo; printf "\\033[?2004h"; while IFS= read -r line; do printf "%s\\n" "$line" >> "$OUT"; done';

interface ClaudeRig {
  pty: PTYSession;
  inbox: SessionInbox;
  writer: ClaudeInboxWriter;
  state: { hookOpen: boolean; promptUp: unknown; binding: string };
  lines: () => string[];
  accepted: Array<{ sender: string; text: string }>;
}

async function claudeRig(
  onBoundary?: (rig: ClaudeRig) => void | Promise<void>,
  inputView?: ClaudeInputView,
): Promise<ClaudeRig> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-inbox-'));
  const out = path.join(dir, 'stdin.log');
  const holder: { rig?: ClaudeRig } = {};
  const state = { hookOpen: false, promptUp: null as unknown, binding: 'claude-session-1' };
  const pty = new PTYSession(
    {
      command: '/bin/sh',
      args: ['-c', RECORDER],
      env: { OUT: out },
      cwd: dir,
      promptUp: () => state.hookOpen || state.promptUp !== null,
      atRest: () => true,
    },
    {},
    {
      submitDelay: async () => {
        if (holder.rig) await onBoundary?.(holder.rig);
        await sleep(20);
      },
    },
  );
  await pty.start();
  await until(() => pty.modes.bracketedPaste, 'the recorder to enable bracketed paste');
  const decisions: DecisionChannel = {
    answerValidity: () => ({ kind: 'closed' }) as ReturnType<DecisionChannel['answerValidity']>,
    answerHeld: () => 'unknown' as never,
    retireQuestion: () => {},
    isHeld: () => false,
    hasMainHold: () => false,
    hasOpenHookPrompt: () => state.hookOpen,
    noteTerminalEscape: () => {},
    forceRelease: () => ({ resolved: 0 }),
  };
  const writer = new ClaudeInboxWriter({
    sessionId: 'remi-session',
    pty: () => pty,
    decisions: () => decisions,
    promptUp: () => state.promptUp,
    binding: () => state.binding,
    inputView,
  });
  const accepted: Array<{ sender: string; text: string }> = [];
  const inbox = new SessionInbox(writer, {
    onAccepted: (sender, text) => accepted.push({ sender: sender.kind, text }),
  });
  const rig: ClaudeRig = {
    pty,
    inbox,
    writer,
    state,
    accepted,
    lines: () =>
      fs.existsSync(out)
        ? fs
            .readFileSync(out, 'utf8')
            .split('\n')
            .filter((l) => l !== '')
        : [],
  };
  holder.rig = rig;
  cleanups.push(async () => {
    await pty.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return rig;
}

const accepted = (method = 'pty'): InboxResult => ({ outcome: 'accepted', method });

describe('agent text', () => {
  test('only a single plain line is an agent message', () => {
    expect(agentTextRefusal('please run the tests')).toBeNull();
    for (const bad of [
      '',
      '   ',
      'two\nlines',
      'carriage\rreturn',
      'tab\there',
      'escape\u001b[31m',
      'c1\u009b',
      '/clear',
      '  /compact now',
      '!rm -rf .',
      '# remember this',
      '& background',
      'x'.repeat(INBOX_LIMITS.textBytes + 1),
      42,
    ]) {
      expect(agentTextRefusal(bad)).not.toBeNull();
    }
  });
});

describe('Claude worker through the guarded PTY path', () => {
  test('no write before a positive idle observation; one write after it', async () => {
    const rig = await claudeRig();
    expect(await rig.inbox.sendAgent('r1', 'parent', 'first task')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('r2', 'parent', 'first task')).toEqual(accepted());
    await until(() => rig.lines().length === 1, 'the submitted line');
    expect(rig.lines()).toEqual(['first task']);
    expect(rig.accepted).toEqual([{ sender: 'agent', text: 'first task' }]);
  });

  test("first turn: Claude's input view on screen is the readiness, a dialog never is", async () => {
    const view = new ClaudeInputView();
    const rig = await claudeRig(undefined, view);
    const quiet = Date.now() - 5_000;
    // The shapes of Claude 2.1.347's startup: the folder-trust dialog, then the input view.
    view.note(
      '\u001b[2mQuick safety check: Is this a project you created or one you trust?\u001b[0m\r\n\u276f No, exit\r\n  Yes, I trust this folder\r\nEnter to confirm \u00b7 Esc to cancel',
      quiet,
    );
    expect(view.ready()).toBe(false);
    expect(await rig.inbox.sendAgent('v1', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    view.note('\u276f \r\n\u001b[2m\u23f8 manual mode on \u00b7 \u2190 for agents\u001b[0m');
    expect(view.ready()).toBe(false); // not quiet yet
    // A dialog drawn after the footer (an import or MCP prompt over the input view) is not ready.
    const late = new ClaudeInputView();
    late.note('\u23f8 manual mode on \u00b7 ? for shortcuts', quiet);
    late.note(
      'Allow external CLAUDE.md file imports?\r\n\u276f No\r\nEnter to confirm \u00b7 Esc to disable',
      quiet,
    );
    expect(late.ready()).toBe(false);
    view.note('', quiet);
    expect(view.ready()).toBe(true);
    expect(await rig.inbox.sendAgent('v2', 'parent', 'first')).toEqual(accepted());
    // Only the first turn: after it, a hook-reported idle is required.
    expect(await rig.inbox.sendAgent('v3', 'parent', 'second')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('v4', 'parent', 'second')).toEqual(accepted());
    await until(() => rig.lines().length === 2, 'both lines');
  });

  test('the turn is claimed at the write: the next send is busy until a new idle', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    const [a, b] = await Promise.all([
      rig.inbox.sendAgent('a', 'parent', 'one'),
      rig.inbox.sendAgent('b', 'parent', 'two'),
    ]);
    expect(a).toEqual(accepted());
    expect(b).toEqual({ outcome: 'refused', code: 'busy' });
    rig.writer.noteStatus('thinking');
    expect(await rig.inbox.sendAgent('c', 'parent', 'three')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('d', 'parent', 'three')).toEqual(accepted());
    await until(() => rig.lines().length === 2, 'two lines');
    expect(rig.lines()).toEqual(['one', 'three']);
  });

  test('an open hook prompt or a prompt on screen refuses prompt_up and writes nothing', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    rig.state.hookOpen = true;
    expect(await rig.inbox.sendAgent('h', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'prompt_up',
    });
    rig.state.hookOpen = false;
    rig.state.promptUp = 'screen-menu';
    expect(await rig.inbox.sendAgent('s', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'prompt_up',
    });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
  });

  test('a prompt that opens between the text and its Enter fences agent input', async () => {
    let arm = true;
    const rig = await claudeRig((r) => {
      if (arm) r.state.hookOpen = true;
    });
    rig.writer.noteStatus('idle');
    // Text typed, Enter refused by the second guard phase: possibly partial input.
    expect(await rig.inbox.sendAgent('p', 'parent', 'half')).toEqual({ outcome: 'uncertain' });
    expect(rig.inbox.isFenced).toBe(true);
    arm = false;
    rig.state.hookOpen = false;
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('q', 'parent', 'after')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
    // Only the owner's hand-back clears the fence; readiness is then observed afresh.
    expect(await rig.inbox.handBack()).toEqual({ outcome: 'accepted' });
    rig.writer.noteStatus('idle');
    // It does not empty the message box, so the message waits as it does behind a prompt.
    const waits = { outcome: 'refused', code: 'prompt_up' } as const;
    expect(await rig.inbox.sendAgent('r', 'parent', 'after')).toEqual(waits);
    // A key that went to a prompt does not empty it either.
    rig.state.hookOpen = true;
    await rig.pty.write('\x03', undefined, 'local');
    rig.state.hookOpen = false;
    expect(await rig.inbox.sendAgent('r', 'parent', 'after')).toEqual(waits);
    await sleep(100);
    expect(rig.lines()).toEqual([]);
    // The person clears it at the terminal, and the same request goes.
    await rig.pty.write('\x03', undefined, 'local');
    expect(await rig.inbox.sendAgent('r', 'parent', 'after')).toEqual(accepted());
    await until(() => rig.lines().length === 1, 'the line after hand-back');
    expect(rig.lines()).toEqual(['after']);
  });

  test('text that a person left without its Enter holds a message that was already queued', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    // Not through the inbox, so that only the terminal itself knows of it.
    const left = rig.pty.submitInput('from the app', (phase) => phase === 'text');
    const queued = rig.inbox.sendAgent('q', 'parent', 'after');
    await left;
    expect(await queued).toEqual({ outcome: 'refused', code: 'prompt_up' });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
  });

  test("a person's own draft holds it too, before and after a hand-back", async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    await rig.pty.write('mine', undefined, 'local');
    const waits = { outcome: 'refused', code: 'prompt_up' } as const;
    expect(rig.writer.readiness()).toBe('prompt_up');
    expect(await rig.inbox.sendAgent('a', 'parent', 'after')).toEqual(waits);
    await rig.inbox.handBack();
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('b', 'parent', 'after')).toEqual(waits);
    await sleep(100);
    expect(rig.lines()).toEqual([]);
    // Once the person has cleared it, the message is the only one in the box.
    await rig.pty.write('\x03', undefined, 'local');
    await rig.inbox.handBack();
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('c', 'parent', 'after')).toEqual(accepted());
    await until(() => rig.lines().length === 1, 'the line after the draft');
    expect(rig.lines()).toEqual(['after']);
  });

  test('a status between the text and its Enter refuses the Enter and fences agent input', async () => {
    let arm = true;
    const rig = await claudeRig((r) => {
      // Claude reports something other than idle after the turn was claimed.
      if (arm) r.writer.noteStatus('working');
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('g1', 'parent', 'half')).toEqual({ outcome: 'uncertain' });
    expect(rig.inbox.isFenced).toBe(true);
    await sleep(100);
    // The text is there without its Enter.
    expect(rig.lines()).toEqual([]);
    arm = false;
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('g2', 'parent', 'after')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    // An idle report between the text and its Enter is no new status generation: the write
    // goes through (readiness, consumed by the claim, is not read again at the Enter).
    expect(await rig.inbox.handBack()).toEqual({ outcome: 'accepted' });
    const idleRig = await claudeRig((r) => r.writer.noteStatus('idle'));
    idleRig.writer.noteStatus('idle');
    expect(await idleRig.inbox.sendAgent('g3', 'parent', 'whole')).toEqual(accepted());
    await until(() => idleRig.lines().length === 1, 'the whole line');
    expect(idleRig.lines()).toEqual(['whole']);
  });

  test('a raw human keystroke at the effect boundary sets the latch before the Enter', async () => {
    let arm = true;
    const rig = await claudeRig((r) => {
      if (arm) r.inbox.noteHumanInput();
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('k', 'parent', 'typed')).toEqual({ outcome: 'uncertain' });
    expect(rig.inbox.isHumanActive).toBe(true);
    arm = false;
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('l', 'parent', 'more')).toEqual({
      outcome: 'refused',
      code: 'human_active',
    });
  });

  test('parent and human writes are serialized; the human latch stops later agent sends', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    const order: string[] = [];
    const agent1 = rig.inbox.sendAgent('a1', 'parent', 'agent one').then((r) => {
      order.push('agent1');
      return r;
    });
    const human = rig.inbox.runHuman(async () => {
      order.push('human-start');
      await rig.pty.submitInput('human line');
      order.push('human-end');
    });
    const agent2 = rig.inbox.sendAgent('a2', 'parent', 'agent two');
    expect(await agent1).toEqual(accepted());
    await human;
    expect(await agent2).toEqual({ outcome: 'refused', code: 'human_active' });
    expect(order).toEqual(['agent1', 'human-start', 'human-end']);
    await until(() => rig.lines().length === 2, 'both lines');
    expect(rig.lines()).toEqual(['agent one', 'human line']);
  });

  test('takeover and hand-back take effect in queue order', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    const before = rig.inbox.sendAgent('t1', 'parent', 'before takeover');
    const take = rig.inbox.takeOver();
    const during = rig.inbox.sendAgent('t2', 'parent', 'during takeover');
    const back = rig.inbox.handBack();
    expect(await before).toEqual(accepted());
    expect(await take).toEqual({ outcome: 'accepted' });
    expect(await during).toEqual({ outcome: 'refused', code: 'human_active' });
    expect(await back).toEqual({ outcome: 'accepted' });
    expect(rig.inbox.isHumanActive).toBe(false);
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('t3', 'parent', 'after hand-back')).toEqual(accepted());
  });

  test('a repeated request id never writes twice; a refused one may be retried', async () => {
    const rig = await claudeRig();
    const refusedFirst = await rig.inbox.sendAgent('same', 'parent', 'once');
    expect(refusedFirst).toEqual({ outcome: 'refused', code: 'busy' });
    rig.writer.noteStatus('idle');
    const [x, y] = await Promise.all([
      rig.inbox.sendAgent('same', 'parent', 'once'),
      rig.inbox.sendAgent('same', 'parent', 'once'),
    ]);
    expect(x).toEqual(accepted());
    expect(y).toEqual(accepted());
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('same', 'parent', 'once')).toEqual(accepted());
    await sleep(150);
    expect(rig.lines()).toEqual(['once']);
  });

  test('a stale runtime (binding changed or PTY gone) is unavailable and writes nothing', async () => {
    let flip = false;
    const rig = await claudeRig((r) => {
      if (flip) r.state.binding = 'claude-session-2';
    });
    rig.writer.noteStatus('idle');
    flip = true;
    // The binding changes after the text: the Enter is refused, the text may sit in the input.
    expect(await rig.inbox.sendAgent('s1', 'parent', 'stale')).toEqual({ outcome: 'uncertain' });
    flip = false;
    await rig.inbox.handBack();
    rig.writer.noteStatus('idle');
    await rig.pty.close?.();
    await until(() => !rig.pty.isRunning, 'the PTY to end');
    expect(await rig.inbox.sendAgent('s2', 'parent', 'gone')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
  });

  test('the FIFO holds at most 16 admissions', async () => {
    const rig = await claudeRig();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = rig.inbox.runHuman(() => gate);
    const queued = Array.from({ length: INBOX_LIMITS.queue - 1 }, (_, i) =>
      rig.inbox.sendAgent(`q${i}`, 'parent', `line ${i}`),
    );
    expect(rig.inbox.pending).toBe(INBOX_LIMITS.queue);
    expect(await rig.inbox.sendAgent('overflow', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    expect(await rig.inbox.takeOver()).toEqual({ outcome: 'refused', code: 'busy' });
    release();
    await holder;
    for (const r of await Promise.all(queued)) {
      expect(r).toEqual({ outcome: 'refused', code: 'human_active' });
    }
  });

  test('a closed inbox refuses agent input', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    rig.inbox.close();
    expect(await rig.inbox.sendAgent('c', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
  });
});

describe('fencing, admission snapshots and the replay fence', () => {
  test('close refuses queued agent sends and owner controls, and resolves after the running write', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let hold = true;
    const rig = await claudeRig(async () => {
      if (hold) await gate;
    });
    rig.writer.noteStatus('idle');
    const running = rig.inbox.sendAgent('f1', 'parent', 'in flight');
    await until(() => rig.inbox.pending === 1 && rig.lines().length === 0, 'the write to start');
    await sleep(50);
    const queued = rig.inbox.sendAgent('f2', 'parent', 'queued');
    const take = rig.inbox.takeOver();
    const back = rig.inbox.handBack();
    let fenced = false;
    const closing = rig.inbox.close().then(() => {
      fenced = true;
    });
    // Queued agent work and controls are refused at once, without running.
    expect(await queued).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(await take).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(await back).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(rig.inbox.isHumanActive).toBe(false);
    await sleep(50);
    expect(fenced).toBe(false);
    hold = false;
    release();
    // The running write was stopped at its next boundary (the Enter): text only, so uncertain.
    expect(await running).toEqual({ outcome: 'uncertain' });
    await closing;
    expect(fenced).toBe(true);
    expect(await rig.inbox.sendAgent('f3', 'parent', 'late')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    // A person's input still runs after the delegation closed.
    let ran = false;
    await rig.inbox.runHuman(async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  test('a send captures the runtime at admission: a rotation while it waits refuses it', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = rig.inbox.runHuman(() => gate);
    // The latch from the human op would refuse it anyway; hand back first so only the rotation can.
    const back = rig.inbox.handBack();
    const waiting = rig.inbox.sendAgent('a1', 'parent', 'for the old runtime');
    rig.state.binding = 'claude-session-rotated';
    release();
    await holder;
    await back;
    rig.writer.noteStatus('idle');
    expect(await waiting).toEqual({ outcome: 'refused', code: 'unavailable' });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
    // A send admitted against the new runtime goes through.
    expect(await rig.inbox.sendAgent('a2', 'parent', 'for the new runtime')).toEqual(accepted());
  });

  test("a send past the hub's deadline writes nothing", async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('d1', 'parent', 'too late', Date.now() - 1)).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
    expect(await rig.inbox.sendAgent('d2', 'parent', 'in time', Date.now() + 10_000)).toEqual(
      accepted(),
    );
  });

  test('accepted ids are never forgotten: a full memory refuses new ids, old ones replay', async () => {
    const rig = await claudeRig();
    for (let i = 0; i < INBOX_LIMITS.rememberedRequests; i++) {
      rig.writer.noteStatus('idle');
      expect(await rig.inbox.sendAgent(`id-${i}`, 'parent', `line ${i}`)).toEqual(accepted());
    }
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('one-more', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'unavailable',
    });
    // The very first id still answers with its first result and is not written again.
    expect(await rig.inbox.sendAgent('id-0', 'parent', 'line 0')).toEqual(accepted());
    await until(() => rig.lines().length === INBOX_LIMITS.rememberedRequests, 'every line', 20_000);
    await sleep(100);
    expect(rig.lines()).toHaveLength(INBOX_LIMITS.rememberedRequests);
  }, 60_000);
});

describe('Claude readiness stays current', () => {
  test('a busy status after an idle one makes the old idle stale', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    rig.writer.noteStatus('working');
    expect(await rig.inbox.sendAgent('b1', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('b2', 'parent', 'x')).toEqual(accepted());
  });

  test('human input makes an idle stale, and hand-back does not restore it', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    await rig.inbox.runHuman(async () => {});
    await rig.inbox.handBack();
    expect(await rig.inbox.sendAgent('h1', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('h2', 'parent', 'x')).toEqual(accepted());
  });

  test('a status that arrives between the turn check and the text refuses the text', async () => {
    let arm = false;
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    // `readiness()` passes; the status lands right before the guard's text phase.
    const original = rig.writer.readiness.bind(rig.writer);
    rig.writer.readiness = () => {
      const r = original();
      if (arm) rig.writer.noteStatus('working');
      return r;
    };
    arm = true;
    expect(await rig.inbox.sendAgent('s1', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    await sleep(100);
    expect(rig.lines()).toEqual([]);
  });

  test('the startup screen read: a cleared screen or a running turn is not the input view', () => {
    const quiet = Date.now() - 5_000;
    const cleared = new ClaudeInputView();
    cleared.note('\u23f8 manual mode on \u00b7 ? for shortcuts', quiet);
    expect(cleared.ready()).toBe(true);
    // The screen is cleared and something else drawn: the earlier footer is gone.
    cleared.note('\u001b[2J\u001b[HLoading your workspace', quiet);
    expect(cleared.ready()).toBe(false);
    const alt = new ClaudeInputView();
    alt.note('? for shortcuts', quiet);
    alt.note('\u001b[?1049hsomething else', quiet);
    expect(alt.ready()).toBe(false);
    const working = new ClaudeInputView();
    working.note('? for shortcuts', quiet);
    working.note('\u2733 Thinking\u2026 (esc to interrupt)', quiet);
    expect(working.ready()).toBe(false);
    // A clear in the same chunk keeps only what follows it.
    const redrawn = new ClaudeInputView();
    redrawn.note('Do you want to continue?\u001b[2J\u276f \r\n? for shortcuts', quiet);
    expect(redrawn.ready()).toBe(true);
  });

  test('the startup screen read is rechecked at the text, not only at the turn', async () => {
    const view = new ClaudeInputView();
    const quiet = Date.now() - 5_000;
    view.note('? for shortcuts', quiet);
    let arm = true;
    const rig = await claudeRig(undefined, view);
    const original = rig.writer.readiness.bind(rig.writer);
    rig.writer.readiness = () => {
      const r = original();
      // A dialog draws over the input view right after the turn's readiness read.
      if (arm) view.note('Do you trust this folder? Enter to confirm', quiet);
      return r;
    };
    expect(await rig.inbox.sendAgent('v1', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    arm = false;
    await sleep(100);
    expect(rig.lines()).toEqual([]);
  });
});

describe('Codex worker through the structured writer', () => {
  const threadId = '019ce646-7665-7bc3-b088-7db14760ca89';
  const turnId = '019ce646-9999-7bc3-b088-7db14760ca89';

  async function codexRig() {
    const server = FakeAppServer.start();
    const client = new AppServerClient(
      {
        socketPath: () => fs.readlinkSync(server.linkPath),
        clientInfo: { name: 'remi', title: null, version: 'test' },
      },
      () => {},
    );
    cleanups.push(async () => {
      client.stop();
      await server.stop();
    });
    client.start();
    await until(() => client.state === 'ready', 'the app-server client');
    const thread = { status: { type: 'idle' } as Record<string, unknown> };
    server.onRequest('thread/read', () => ({
      thread: { id: threadId, ephemeral: false, parentThreadId: null, status: thread.status },
    }));
    server.onRequest('thread/turns/list', () => ({ data: [{ id: turnId, status: 'inProgress' }] }));
    let startGate: Promise<void> | null = null;
    server.onRequest('turn/start', async () => {
      if (startGate) await startGate;
      return { turn: { id: '019ce646-aaaa-7bc3-b088-7db14760ca89' } };
    });
    server.onRequest('turn/steer', () => ({ turnId }));
    const context = { threadId, epoch: {} };
    const textWriter = new CodexTextWriter({
      client: startOnlyClient(client),
      current: () => context,
      blocked: () => false,
    });
    const structured: HarnessStructuredChat = {
      context: () => context.epoch,
      submit: (request, guard, commit) =>
        textWriter.send(
          { id: request.id, threadId: request.binding.harnessSessionId, text: request.content },
          guard,
          commit,
        ),
    };
    const writer = new CodexInboxWriter({
      sessionId: 'remi-session',
      writer: () => structured,
      threadId: () => threadId,
      running: () => true,
    });
    const inbox = new SessionInbox(writer);
    const sent = (method: string) =>
      server.received.filter((r) => (r.frame as { method?: string }).method === method).length;
    return {
      server,
      client,
      inbox,
      thread,
      sent,
      holdStart: (gate: Promise<void>) => {
        startGate = gate;
      },
    };
  }

  test('an idle thread starts a turn; an active one is busy and never steered', async () => {
    const rig = await codexRig();
    expect(await rig.inbox.sendAgent('c1', 'parent', 'start please')).toEqual({
      outcome: 'accepted',
      method: 'turn/start',
    });
    rig.thread.status = { type: 'active', activeFlags: [] };
    expect(await rig.inbox.sendAgent('c2', 'parent', 'and steer')).toEqual({
      outcome: 'refused',
      code: 'busy',
    });
    expect(rig.sent('turn/start')).toBe(1);
    expect(rig.sent('turn/steer')).toBe(0);
    // The app-server was never even asked which turn to steer.
    expect(rig.sent('thread/turns/list')).toBe(0);
  });

  test('the human path on the same connection still steers an active turn', async () => {
    const rig = await codexRig();
    rig.thread.status = { type: 'active', activeFlags: [] };
    const context = { threadId, epoch: {} };
    const human = new CodexTextWriter({
      client: rig.client,
      current: () => context,
      blocked: () => false,
    });
    const steered = await human.send(
      { id: '019ce646-bbbb-7bc3-b088-7db14760ca89', threadId, text: 'human steer' },
      () => true,
    );
    expect(steered).toMatchObject({ outcome: 'accepted', method: 'turn/steer' });
  });

  test('a thread waiting on an approval refuses prompt_up and sends nothing', async () => {
    const rig = await codexRig();
    rig.thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] };
    expect(await rig.inbox.sendAgent('c3', 'parent', 'x')).toEqual({
      outcome: 'refused',
      code: 'prompt_up',
    });
    expect(rig.sent('turn/start') + rig.sent('turn/steer')).toBe(0);
  });

  test('a human latch set while the request is in flight stops the RPC at the commit', async () => {
    const rig = await codexRig();
    let releaseRead!: () => void;
    const held = new Promise<void>((r) => {
      releaseRead = r;
    });
    rig.server.onRequest('thread/read', async () => {
      await held;
      return {
        thread: { id: threadId, ephemeral: false, parentThreadId: null, status: { type: 'idle' } },
      };
    });
    const pending = rig.inbox.sendAgent('c4', 'parent', 'racing the human');
    await sleep(50);
    rig.inbox.noteHumanInput();
    releaseRead();
    expect(await pending).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(rig.sent('turn/start')).toBe(0);
  });

  test('a lost response is uncertain and the same request id is never sent again', async () => {
    const rig = await codexRig();
    rig.holdStart(new Promise<void>(() => {}));
    const pending = rig.inbox.sendAgent('c5', 'parent', 'lost reply');
    await until(() => rig.sent('turn/start') === 1, 'the turn/start frame');
    rig.client.stop();
    expect(await pending).toEqual({ outcome: 'uncertain' });
    expect(await rig.inbox.sendAgent('c5', 'parent', 'lost reply')).toEqual({
      outcome: 'uncertain',
    });
    expect(rig.sent('turn/start')).toBe(1);
  });
});

describe('owner control with an effect-time commit (M2)', () => {
  test('the commit runs at the control turn, not at admission, and gates the latch', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    let authorized = true;
    const order: string[] = [];
    const agent = rig.inbox.sendAgent('c1', 'parent', 'queued first');
    const take = rig.inbox.takeOver((effect) => {
      order.push('commit');
      if (!authorized) return false;
      effect();
      return true;
    });
    // The authority ends while the control waits behind the agent write.
    authorized = false;
    expect(await agent).toEqual(accepted());
    expect(await take).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(order).toEqual(['commit']);
    expect(rig.inbox.isHumanActive).toBe(false);
  });

  test('a commit that holds runs the latch change inside it, for both actions', async () => {
    const rig = await claudeRig();
    rig.writer.noteStatus('idle');
    const seen: boolean[] = [];
    const commit = (effect: () => void): boolean => {
      seen.push(rig.inbox.isHumanActive);
      effect();
      seen.push(rig.inbox.isHumanActive);
      return true;
    };
    expect(await rig.inbox.takeOver(commit)).toEqual({ outcome: 'accepted' });
    expect(await rig.inbox.sendAgent('c2', 'parent', 'during')).toEqual({
      outcome: 'refused',
      code: 'human_active',
    });
    expect(await rig.inbox.handBack(commit)).toEqual({ outcome: 'accepted' });
    expect(seen).toEqual([false, true, true, false]);
    rig.writer.noteStatus('idle');
    expect(await rig.inbox.sendAgent('c3', 'parent', 'after')).toEqual(accepted());
  });

  test('a throwing commit that ran the effect reports what happened; one that did not refuses', async () => {
    const rig = await claudeRig();
    expect(
      await rig.inbox.takeOver((effect) => {
        effect();
        throw new Error('lost after the effect');
      }),
    ).toEqual({ outcome: 'accepted' });
    expect(rig.inbox.isHumanActive).toBe(true);
    expect(
      await rig.inbox.handBack(() => {
        throw new Error('lost before the effect');
      }),
    ).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(rig.inbox.isHumanActive).toBe(true);
  });

  test('a closed inbox refuses without calling the commit', async () => {
    const rig = await claudeRig();
    await rig.inbox.close();
    let called = false;
    expect(
      await rig.inbox.takeOver(() => {
        called = true;
        return true;
      }),
    ).toEqual({ outcome: 'refused', code: 'unavailable' });
    expect(called).toBe(false);
  });
});
