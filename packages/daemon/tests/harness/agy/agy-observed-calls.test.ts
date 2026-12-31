/**
 * Side-effect calls that Remi does not hold, in a real `AgyHarness` session.
 *
 * The program in the PTY is inert: it only prints what a test asks for. The hooks are the commands
 * Remi installed in `.agents/hooks.json`, run as agy runs them, so each call goes through the real
 * bridge script and the real loopback listener.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Question } from '@remi/shared';
import { generateId } from '@remi/shared';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { __resetLoggerForTests, configureLogger } from '../../../src/cli/logger.ts';
import { AGY_INSTANCE_ID_ENV } from '../../../src/harness/agy/agy-hook-bridge.ts';
import type { AgyPermissionCardsSetting } from '../../../src/harness/agy/agy-hooks.ts';
import { AgyHarness } from '../../../src/harness/agy/agy.ts';
import type { HarnessSession } from '../../../src/harness/types.ts';
import type { TurnCompletedEvent } from '../../../src/notifications/turn-events.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';

const CONVERSATION = '019abcde-1111-7222-8333-444455556666';

/** Says which instance it is, then prints each file as it appears. */
const INERT_AGY = [
  '#!/bin/sh',
  'stty raw -echo',
  `printf '%s' "$${AGY_INSTANCE_ID_ENV}" > "$FAKE_AGY_DIR/instance.new"`,
  'mv "$FAKE_AGY_DIR/instance.new" "$FAKE_AGY_DIR/instance"',
  'i=1',
  'while :; do',
  '  while [ ! -f "$FAKE_AGY_DIR/print.$i" ]; do sleep 0.02; done',
  '  cat "$FAKE_AGY_DIR/print.$i"',
  '  i=$((i + 1))',
  'done',
  '',
].join('\n');

interface HookSpec {
  PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
  PostToolUse: Array<{ hooks: Array<{ command: string }> }>;
  PreInvocation: Array<{ command: string }>;
  Stop: Array<{ command: string }>;
}

let directory: string;
let registry: SessionRegistry;
let sessions: HarnessSession[];

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-observed-')));
  registry = new SessionRegistry();
  sessions = [];
});
afterEach(async () => {
  jest.useRealTimers();
  for (const session of sessions) {
    if (session.pty.isRunning) session.pty.signal('SIGKILL');
    session.dispose();
  }
  await registry.shutdown();
  Reflect.deleteProperty(process.env, 'FAKE_AGY_DIR');
  fs.rmSync(directory, { recursive: true, force: true });
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

async function launch(options: { cards?: AgyPermissionCardsSetting } = {}) {
  const work = path.join(directory, 'repo');
  const fake = path.join(directory, 'fake');
  fs.mkdirSync(work);
  fs.mkdirSync(fake);
  const command = path.join(directory, 'agy');
  fs.writeFileSync(command, INERT_AGY, { mode: 0o755 });
  process.env['FAKE_AGY_DIR'] = fake;

  const sessionId = generateId();
  const statuses: string[] = [];
  const cards: Question[] = [];
  const completed: TurnCompletedEvent[] = [];
  const store = new SessionStore(path.join(directory, 'sessions.json'));
  const messageApi = new MessageAPI(
    { sessionId },
    {
      onQuestion: (question) => {
        cards.push(question);
        registry.addQuestion(sessionId, question);
      },
      onStatusChange: (status) => statuses.push(status),
    },
  );
  const session = new AgyHarness({
    command,
    hooksDir: path.join(directory, 'hooks'),
    sessionRegistry: registry,
    sessionStore: store,
    bindingStore: new SessionBindingStore(store),
    liveSessionsRegistry: new SessionRegistryFile(path.join(directory, 'live.json')),
    currentPort: () => 18791,
    wsPort: () => 18791,
    cleanup: () => new Promise<void>(() => {}),
    env: () => process.env,
    legacyWriters: () => [],
    permissionCards: () => options.cards ?? 'auto',
    permissionTimeoutSec: () => 90,
    holdMsForTool: () => 5000,
    maxBulletLength: () => 200,
    onQuestionResolved: () => {},
    turnEvents: {
      turnCompleted: (event) => completed.push(event),
      turnFailed: () => {},
      turnSucceeded: () => {},
    },
    log: () => {},
    trustNoticeDelayMs: 60_000,
  }).createSession({
    sessionId,
    workingDirectory: work,
    // A local session without a mode: with `auto` cards, nothing is held.
    extraArgs: [],
    passThrough: true,
    reservedRows: 0,
    messageApi,
    sendMessage: () => {},
    sendAndRecord: () => {},
  });
  sessions.push(session);
  registry.registerSession(sessionId, work, session.pty, messageApi, true, false);
  await session.start();
  const instanceFile = path.join(fake, 'instance');
  await until(() => fs.existsSync(instanceFile), 'the program to start');
  const instance = fs.readFileSync(instanceFile, 'utf8');
  const document = JSON.parse(fs.readFileSync(path.join(work, '.agents', 'hooks.json'), 'utf8'));
  const spec = document[`remi-bridge-${sessionId.slice(0, 8)}`] as HookSpec;

  const run = async (
    hookCommand: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<unknown> => {
    if (hookCommand === undefined) throw new Error('No hook is installed for this call');
    const input = { conversationId: CONVERSATION, rootConversationId: CONVERSATION, ...payload };
    const child = Bun.spawn(['/bin/sh', '-c', hookCommand], {
      stdin: new Blob([JSON.stringify(input)]),
      stdout: 'pipe',
      env: { ...process.env, [AGY_INSTANCE_ID_ENV]: instance },
    });
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return JSON.parse(text);
  };
  const call = (name: string, id: string) => ({
    toolCall: { id, name, args: { CommandLine: 'ls' } },
  });

  let prints = 0;
  return {
    session,
    decisions: session.decisions,
    statuses,
    cards,
    completed,
    preToolUse: (name: string, id: string) => {
      const group = spec.PreToolUse.find((each) => each.matcher.split('|').includes(name));
      return run(group?.hooks[0]?.command, call(name, id));
    },
    postToolUse: (name: string, id: string) =>
      run(spec.PostToolUse[0]?.hooks[0]?.command, call(name, id)),
    preInvocation: (invocationNum: number, lastUserInput?: string) =>
      run(spec.PreInvocation[0]?.command, { invocationNum, lastUserInput }),
    stop: () => run(spec.Stop[0]?.command, { executionNum: 0, terminationReason: 'NONE' }),
    print: (text: string) => {
      fs.writeFileSync(path.join(fake, 'print.new'), text);
      fs.renameSync(path.join(fake, 'print.new'), path.join(fake, `print.${++prints}`));
    },
  };
}

describe('an observed agy call, in the local auto policy', () => {
  test('is answered at once, keeps the terminal guarded, and shows no waiting and no card', async () => {
    const agy = await launch();
    await agy.preInvocation(0);
    for (const tool of ['run_command', 'write_file', 'edit_file']) {
      expect(await agy.preToolUse(tool, `call-${tool}`)).toEqual({ decision: 'ask' });
      expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
      expect(agy.decisions.hasMainHold()).toBe(false);
      await agy.postToolUse(tool, `call-${tool}`);
      expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
    }
    expect(agy.statuses).toContain('thinking');
    expect(agy.statuses).not.toContain('waiting');
    expect(agy.cards).toEqual([]);
  });

  test('each call ends with its own PostToolUse, and a second delivery does not reopen it', async () => {
    const agy = await launch();
    await agy.preToolUse('run_command', 'one');
    await agy.preToolUse('run_command', 'two');
    await agy.postToolUse('run_command', 'one');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
    await agy.postToolUse('run_command', 'two');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
    expect(await agy.preToolUse('run_command', 'two')).toEqual({ decision: 'ask' });
    expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
  });

  test('an auto-mode call without a dialog leaves a typed digit as a draft', async () => {
    const agy = await launch();
    const { pty } = agy.session;
    await agy.preToolUse('run_command', 'one');
    await pty.write('1', undefined, 'local');
    expect(pty.input.state).toBe('draft');
    await agy.postToolUse('run_command', 'unrelated');
    expect(pty.input.state).toBe('draft');
    await agy.postToolUse('run_command', 'one');
    expect(pty.input.state).toBe('draft');
  });

  test.each([
    [
      'OSC blocked',
      '\x1b]7501;state=blocked:kind=permission:app=antigravity\x1b\\',
      '\x1b]7501;state=working:app=antigravity\x1b\\',
    ],
    ['hidden cursor', '\x1b[?25l', '\x1b[?25h'],
  ])('only the matching PostToolUse clears a digit after %s', async (signal, opened, closed) => {
    const agy = await launch();
    const { pty } = agy.session;
    await agy.preToolUse('run_command', 'one');
    const dialog = () =>
      signal === 'OSC blocked' ? pty.agentState.state === 'blocked' : !pty.modes.cursorVisible;
    agy.print(opened);
    await until(dialog, 'the dialog');
    await pty.write('1', undefined, 'local');
    expect(pty.input.state).toBe('draft');
    agy.print(closed);
    await until(() => !dialog(), 'the dialog to close');
    await agy.postToolUse('run_command', 'unrelated');
    expect(pty.input.state).toBe('draft');
    await agy.postToolUse('run_command', 'one');
    expect(pty.input.state).toBe('clean');
  });

  type Launched = Awaited<ReturnType<typeof launch>>;
  const waysOut: Array<[string, (agy: Launched) => unknown]> = [
    ['Stop', (agy) => agy.stop()],
    ['the next PreInvocation', (agy) => agy.preInvocation(1)],
    [
      'a bare Escape at the local terminal',
      (agy) => agy.session.pty.write('\x1b', undefined, 'local'),
    ],
    [
      'a bare Escape in its kitty form, from an attached terminal',
      (agy) => agy.session.pty.write('\x1b[27u', undefined, 'attach'),
    ],
    ['an OSC 7501 idle report', (agy) => agy.print('\x1b]7501;state=idle:app=antigravity\x1b\\')],
    ['forceRelease', (agy) => agy.decisions.forceRelease('unstick')],
  ];
  for (const [name, leave] of waysOut) {
    test(`ends on ${name}`, async () => {
      const agy = await launch();
      await agy.preToolUse('run_command', 'one');
      expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
      await leave(agy);
      await until(() => !agy.decisions.hasOpenHookPrompt(), name);
    });
  }

  test('does not end on an arrow key or on another reported state', async () => {
    const agy = await launch();
    await agy.preToolUse('run_command', 'one');
    await agy.session.pty.write('\x1b[A', undefined, 'local');
    agy.print('\x1b]7501;state=blocked:kind=permission:app=antigravity\x1b\\');
    await until(() => agy.session.pty.agentState.state === 'blocked', 'the report');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
  });

  test('is still open after the 24-hour leak-stop that ends a prompt tracked in the terminal', async () => {
    const agy = await launch();
    // From here timers and `Date` only move when told to. The hooks still run as real processes
    // that post to the real loopback listener.
    jest.useFakeTimers();
    expect(await agy.preToolUse('ask_question', 'question')).toEqual({ decision: 'allow' });
    expect(await agy.preToolUse('run_command', 'one')).toEqual({ decision: 'ask' });
    // ask_question stays waiting past the old 90 s window and up to the 24-hour leak-stop.
    jest.advanceTimersByTime(90_001);
    expect(agy.statuses.at(-1)).toBe('waiting');
    jest.advanceTimersByTime(24 * 60 * 60_000 - 90_002);
    expect(agy.statuses.at(-1)).toBe('waiting');
    jest.advanceTimersByTime(2);
    expect(agy.statuses.at(-1)).not.toBe('waiting');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
    jest.advanceTimersByTime(24 * 60 * 60_000);
    expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
    await agy.postToolUse('run_command', 'one');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
  });

  test('ask_question is still answered allow, with its card', async () => {
    const agy = await launch();
    expect(await agy.preToolUse('ask_question', 'question')).toEqual({ decision: 'allow' });
    expect(agy.cards.map((card) => card.terminalOnly)).toEqual([true]);
    expect(agy.statuses).toContain('waiting');
  });
});

describe('a held agy call', () => {
  const answered = async (choice: 'isYes' | 'isNo') => {
    const agy = await launch({ cards: 'always' });
    await agy.preInvocation(0);
    const held = agy.preToolUse('run_command', 'one');
    await until(() => agy.cards.length === 1, 'the card');
    const card = agy.cards[0] as Question;
    expect(agy.statuses.at(-1)).toBe('waiting');
    const option = card.options.find((candidate) => candidate[choice]);
    if (!option) throw new Error(`The card has no ${choice} option`);
    expect(
      agy.decisions.answerHeld(card.id, { kind: 'option', option }, (effect) => {
        const value = effect();
        expect(agy.decisions.hasMainHold()).toBe(false);
        expect(agy.decisions.hasOpenHookPrompt()).toBe(choice === 'isYes');
        return { kind: 'committed', value };
      }),
    ).toBe('resolved');
    return { agy, decision: await held };
  };

  test('after a phone Yes stays open until PostToolUse, because agy may still prompt', async () => {
    const { agy, decision } = await answered('isYes');
    expect(decision).toEqual({ decision: 'allow' });
    expect(agy.decisions.hasMainHold()).toBe(false);
    expect(agy.decisions.hasOpenHookPrompt()).toBe(true);
    // The card is settled as before, so nothing says `waiting` any more.
    expect(agy.statuses.at(-1)).toBe('executing');
    const { pty } = agy.session;
    agy.print('\x1b]7501;state=blocked:kind=permission:app=antigravity\x1b\\');
    await until(() => pty.agentState.state === 'blocked', 'the blocked report');
    await pty.write('1', undefined, 'local');
    expect(pty.input.state).toBe('draft');
    await agy.postToolUse('run_command', 'one');
    expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
    expect(pty.input.state).toBe('draft');
  });

  test('after a phone No is over', async () => {
    const { agy, decision } = await answered('isNo');
    expect(decision).toMatchObject({ decision: 'deny' });
    expect(agy.decisions.hasOpenHookPrompt()).toBe(false);
  });
});

test('the first PreInvocation of a turn takes the draft; a later one keeps a new draft', async () => {
  const agy = await launch();
  const { pty } = agy.session;
  await pty.write('hello', undefined, 'local');
  await pty.write('\r', undefined, 'local');
  expect(pty.input.state).toBe('draft');
  await agy.preInvocation(0);
  expect(pty.input.state).toBe('clean');
  await pty.write('next', undefined, 'local');
  await agy.preInvocation(1);
  expect(pty.input.state).toBe('draft');
});

test('OSC idle after Escape lets the next invocation retire a submitted draft without Stop', async () => {
  const agy = await launch();
  const { pty } = agy.session;
  await agy.preInvocation(0);
  agy.print('\x1b]7501;state=working:app=antigravity\x1b\\');
  await until(() => pty.agentState.state === 'working', 'the working report');
  await pty.write('\x1b', undefined, 'local');
  agy.print('\x1b]7501;state=idle:app=antigravity\x1b\\');
  await until(() => pty.agentState.state === 'idle', 'the idle report');
  await pty.write('next\r', undefined, 'local');
  expect(pty.input.state).toBe('draft');
  await agy.preInvocation(1);
  expect(pty.input.state).toBe('draft');
  expect(agy.session.input?.turn?.()).toBe('idle');
  await agy.preInvocation(1, 'previous next');
  expect(pty.input.state).toBe('draft');
  expect(agy.session.input?.turn?.()).toBe('idle');
  await agy.preInvocation(1, 'next');
  expect(pty.input.state).toBe('clean');
  expect(agy.session.input?.turn?.()).toBe('running');
});

test('a stale invocation after OSC idle preserves the original elapsed time for Stop', async () => {
  const agy = await launch();
  const { pty } = agy.session;
  await agy.preInvocation(0, 'previous');
  agy.print('\x1b]7501;state=working:app=antigravity\x1b\\');
  await until(() => pty.agentState.state === 'working', 'the working report');
  await Bun.sleep(400);
  agy.print('\x1b]7501;state=idle:app=antigravity\x1b\\');
  await until(() => pty.agentState.state === 'idle', 'the idle report');
  await agy.preInvocation(1, 'previous');
  await agy.stop();
  expect(agy.completed).toHaveLength(1);
  expect(agy.completed[0]?.elapsedMs).toBeGreaterThanOrEqual(400);
});

test('refused send and clear log only the fixed guard reasons', async () => {
  const agy = await launch();
  const { pty, input } = agy.session;
  if (!input?.clear) throw new Error('The session has no composer clear driver');
  const logs: string[] = [];
  let inCommit = false;
  const loggedInCommit: string[] = [];
  configureLogger({ writeLog: (line) => (inCommit ? loggedInCommit : logs).push(line) });
  const admission = {
    current: () => true,
    commit: (write: () => void) => {
      inCommit = true;
      try {
        write();
      } finally {
        inCommit = false;
      }
      return true;
    },
  };
  try {
    // Enable bracketed paste and send an idle report through the real terminal parser.
    agy.print('\x1b[?2004h\x1b]7501;state=idle:app=antigravity\x1b\\');
    await until(() => pty.agentState.state === 'idle', 'the idle report');
    await pty.write('private draft', undefined, 'local');
    const outcome = await input.submit({ id: 'send', text: 'private message' }, admission);
    expect(outcome).toEqual({ outcome: 'refused', code: 'tui_busy' });
    pty.input.noteUnsent('private text with an uncertain Enter', 'message', true);
    const context = input.context();
    if (!context) throw new Error('The session has no composer context');
    expect(await input.clear(context, admission)).toEqual({ outcome: 'refused', code: 'busy' });
    expect(logs).toEqual([
      '[composer] tui_busy: current',
      '[composer] clear refused (busy): uncounted',
    ]);
    expect(loggedInCommit).toEqual([]);
  } finally {
    __resetLoggerForTests();
  }
});
