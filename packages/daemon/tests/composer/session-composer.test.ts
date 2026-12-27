/** The queue, the ids and the older paths beside the composer, on a real Claude session. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type UUID, generateId } from '@remi/shared';
import {
  QUEUE_LIMITS,
  type QueuedSend,
  type SessionComposer,
  composerOf,
} from '../../src/composer/index.ts';
import type { InputAdmission } from '../../src/harness/types.ts';
import { ClaudeInboxWriter } from '../../src/mcp/delegated-session.ts';
import { SessionInbox } from '../../src/session/session-inbox.ts';
import { written } from './conformance.ts';
import {
  Fixtures,
  type Launched,
  open,
  paste,
  refused,
  report,
  uncertain,
  until,
} from './fixture.ts';

let fixtures: Fixtures;
let it: Launched;
beforeEach(async () => {
  fixtures = new Fixtures();
  it = await fixtures.launch('claude');
  await it.start();
});
afterEach(() => fixtures.close());

describe('5. the turn queue', () => {
  let composer: SessionComposer;
  beforeEach(async () => {
    composer = it.composer;
    await it.took('from the terminal');
  });

  const send = (text: string, more: { id?: string; admission?: InputAdmission } = {}) =>
    composer.send({
      id: more.id ?? generateId(),
      text,
      context: it.driver.context() ?? {},
      admission: more.admission ?? open(),
      refuseKnownId: true,
    });
  const queue = async (text: string, more: Parameters<typeof send>[1] = {}) => {
    const result = await send(text, more);
    if (result.outcome !== 'queued') throw new Error(`Not queued: ${JSON.stringify(result)}`);
    return result as QueuedSend;
  };
  const enters = () => it.bytes().split('\r').length - 1;

  test('is written after the turn, in order, one per turn, exactly once', async () => {
    const first = await queue('first');
    const second = await queue('second');
    await Bun.sleep(250);
    expect(await written(it)).toEqual([]);
    await it.ended();
    await until(() => enters() === 1, 'the first message');
    await it.took('first');
    expect(await first.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    await Bun.sleep(250);
    expect(await written(it)).toEqual([`${paste('first')}\r`]);
    await it.ended();
    await until(() => enters() === 2, 'the second message');
    await it.took('second');
    expect(await second.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    await it.ended();
    await Bun.sleep(250);
    expect(await written(it)).toEqual([`${paste('first')}\r${paste('second')}\r`]);
  });

  test('a later direct send waits behind it', async () => {
    const first = await queue('first');
    await it.type('mine'); // Holds the queue back after the turn.
    await it.ended();
    await it.type('\x03');
    const second = await queue('second');
    second.cancel('unavailable');
    await until(() => enters() === 1, 'the first message');
    await it.took('first');
    expect(await first.final).toMatchObject({ outcome: 'accepted' });
  });

  test('a Claude image send is refused before it can overtake queued text', async () => {
    const waiting = await queue('first');
    expect(it.driver.readiness()).toBe('ready');
    const image = path.join(it.directory, 'staged.png');
    fs.copyFileSync(
      path.resolve(import.meta.dir, '../../../shared/tests/fixtures/image-staging/fixture.png'),
      image,
    );
    const outcome = await composer.send({
      id: generateId(),
      text: 'look',
      context: it.driver.context() ?? {},
      admission: open(),
      attachments: {
        paths: [image],
        retire: () => {
          fs.renameSync(image, path.join(it.directory, 'retired.png'));
          return true;
        },
      },
    });
    expect(outcome).toEqual(refused('busy'));
    expect(fs.existsSync(image)).toBe(true);
    expect(await written(it)).toEqual([]);

    await it.ended();
    await until(() => enters() === 1, 'the queued Enter');
    await it.took('first');
    expect(await waiting.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('first')}\r`]);
  });

  test('a draft delays it', async () => {
    const waiting = await queue('hello');
    await it.type('mine');
    await it.ended();
    await Bun.sleep(250);
    expect(await written(it)).toEqual(['mine']);
    await it.type('\x03');
    await until(() => enters() === 1, 'the message');
    await it.took('hello');
    expect(await waiting.final).toMatchObject({ outcome: 'accepted' });
  });

  test('a prompt that opens while it waits delays it, also after the turn', async () => {
    const waiting = await queue('hello');
    await it.prompt();
    // Not `Stop`, which would end the prompt as well.
    await it.print(report('working') + report('idle'));
    expect(it.driver.turn?.()).toBe('idle');
    expect(it.driver.readiness()).toBe('prompt_up');
    await Bun.sleep(300);
    expect(await written(it)).toEqual([]);
    await it.promptClosed();
    await until(() => enters() === 1, 'the message');
    await it.took('hello');
    expect(await waiting.final).toEqual({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test('a cancelled one is never written', async () => {
    const waiting = await queue('hello');
    waiting.cancel('unavailable');
    expect(await waiting.final).toEqual(refused('unavailable'));
    await it.ended();
    await Bun.sleep(250);
    expect(await written(it)).toEqual([]);
  });

  test('a cancel between the paste and the Enter stops the Enter', async () => {
    const waiting = await queue('hello');
    it.beforeEnter(() => waiting.cancel('unavailable'));
    await it.ended();
    expect(await waiting.final).toEqual(uncertain('partial_input'));
    expect(await written(it)).toEqual([paste('hello')]);
  });

  test('a cancel while the release waits for the terminal means zero bytes', async () => {
    const waiting = await queue('hello');
    const seen: string[] = [];
    const written_ = it.pty.write('', () => {
      seen.push('first in line');
      waiting.cancel('unavailable');
      return false;
    });
    await it.ended();
    await written_;
    expect(await waiting.final).toEqual(refused('unavailable'));
    expect([seen, await written(it)]).toEqual([['first in line'], []]);
  });

  test('is never written after its device was revoked', async () => {
    const grant = await fixtures.grant();
    const waiting = await queue('hello', { admission: grant.admission });
    grant.revoke();
    await grant.grantAgain();
    await it.ended();
    expect(await waiting.final).toEqual(refused('unavailable'));
    expect(await written(it)).toEqual([]);
  });

  test('is never written into another conversation, or after the program has exited', async () => {
    const first = await queue('hello');
    await it.hook('SessionStart', { source: 'clear' });
    expect(await first.final).toEqual(refused('binding_changed'));
    expect(await written(it)).toEqual([]);
    await it.took('from the terminal');
    const second = await queue('hello');
    it.pty.signal('SIGKILL');
    expect(await second.final).toEqual(refused('unavailable'));
  });

  test('ends as expired', async () => {
    composer = it.composerWith({ queueWhenBusy: true, queueLifetimeMs: 50 });
    const waiting = await queue('hello');
    expect(await waiting.final).toEqual(refused('queue_expired'));
    await it.ended();
    await Bun.sleep(150);
    expect(await written(it)).toEqual([]);
    expect(QUEUE_LIMITS.lifetimeMs).toBe(30 * 60_000);
  });

  test('expires while its release waits for the terminal, with zero bytes', async () => {
    composer = it.composerWith({ queueWhenBusy: true, queueLifetimeMs: 600 });
    const waiting = await queue('hello');
    // Another write holds the terminal until the message has expired. It is no message itself.
    it.beforeEnter(() => Bun.sleep(900));
    const holding = it.pty.submitInput('', undefined, 'dialog');
    await it.ended();
    await holding;
    expect(await waiting.final).toEqual(refused('queue_expired'));
    expect(await written(it)).toEqual(['\r']);
    expect(it.pty.input.state).toBe('clean');
  });

  test('expires before a write that the grant lock then denies, with zero bytes', async () => {
    composer = it.composerWith({ queueWhenBusy: true, queueLifetimeMs: 600 });
    const grant = await fixtures.grant();
    const lock = `${grant.lockFile}.lock`;
    let admitted = false;
    const current = () => {
      admitted = grant.admission.current();
      return admitted;
    };
    const waiting = await queue('hello', { admission: { ...grant.admission, current } });
    // The release is admitted, and then waits for the terminal while another process takes the lock.
    it.beforeEnter(async () => {
      await until(() => admitted, 'the release');
      fs.writeFileSync(lock, String(process.ppid));
      await Bun.sleep(700);
    });
    const holding = it.pty.submitInput('', undefined, 'dialog');
    await it.ended();
    await holding;
    expect(await waiting.final).toEqual(refused('queue_expired'));
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(lock);
    expect(await written(it)).toEqual(['\r']);
    expect(it.pty.input.state).toBe('clean');
  });

  test('expires while the authority holds up the write, with zero bytes', async () => {
    composer = it.composerWith({ queueWhenBusy: true, queueLifetimeMs: 600 });
    const slow = open();
    const commit = slow.commit.bind(slow);
    slow.commit = (effect) => {
      Bun.sleepSync(700);
      return commit(effect);
    };
    const waiting = await queue('hello', { admission: slow });
    await it.ended();
    expect(await waiting.final).toEqual(refused('queue_expired'));
    expect(slow.commits).toBe(1);
    expect(await written(it)).toEqual([]);
  });

  test('expires between the paste and the Enter, which is then not written', async () => {
    composer = it.composerWith({ queueWhenBusy: true, queueLifetimeMs: 600 });
    const waiting = await queue('hello');
    it.beforeEnter(() => Bun.sleep(900));
    await it.ended();
    expect(await waiting.final).toEqual(uncertain('partial_input'));
    expect(await written(it)).toEqual([paste('hello')]);
    expect(it.pty.input.state).toBe('draft');
  });

  test('holds 8 messages and 64 KiB', async () => {
    const all = [];
    for (let i = 0; i < 8; i++) all.push(await queue(`message ${i}`));
    expect(await send('one more')).toEqual(refused('queue_full'));
    for (const each of all) each.cancel('unavailable');
    const big = await queue('x'.repeat(60 * 1024));
    expect(await send('é'.repeat(3 * 1024))).toEqual(refused('queue_full'));
    big.cancel('unavailable');
  });

  test('9. the id of a waiting message is refused, and the message is written once', async () => {
    const id = generateId();
    const waiting = await queue('hello', { id });
    expect(await send('hello', { id })).toEqual(refused('conflict'));
    await it.ended();
    await until(() => enters() === 1, 'the message');
    await it.took('hello');
    await waiting.final;
    expect(await send('hello', { id })).toEqual(refused('conflict'));
    expect(await written(it)).toEqual([`${paste('hello')}\r`]);
  });

  test('9. an id that two sends share is known until both have ended', async () => {
    const id = generateId();
    const context = it.driver.context() ?? {};
    // A caller that does not refuse a known id, as `chat_submit_request`.
    const share = async (text: string) => {
      const sent = await composer.send({ id, text, context, admission: open() });
      if (sent.outcome !== 'queued') throw new Error('Not queued');
      return sent;
    };
    const first = await share('first');
    const second = await share('second');
    first.cancel('unavailable');
    await first.final;
    for (let i = 0; i < 65; i++) {
      const other = await queue(`other ${i}`);
      other.cancel('unavailable');
      await other.final;
    }
    expect(await send('replay', { id })).toEqual(refused('conflict'));
    second.cancel('unavailable');
    await second.final;
    expect(await send('replay', { id })).toEqual(refused('conflict'));
  });

  test('11. two seconds of silence after an Escape release no queued message', async () => {
    const file = path.join(path.dirname(it.directory), 'transcript.jsonl');
    const at = new Date(Date.now() + 5).toISOString();
    const answer = { type: 'assistant', timestamp: at, message: { content: [{ type: 'text' }] } };
    fs.writeFileSync(file, `${JSON.stringify(answer)}\n`);
    const waiting = await queue('hello');
    await it.type('\x1b');
    await until(() => it.driver.turn?.() === 'interrupted', 'two seconds of silence', 3_000);
    expect(it.driver.readiness()).toBe('ready');
    await Bun.sleep(300);
    expect(await written(it)).toEqual(['\x1b']);
    waiting.cancel('unavailable');
    expect(await waiting.final).toEqual(refused('unavailable'));
  });

  test('7. a delegated worker never queues', async () => {
    composer = it.composerWith({ queueWhenBusy: true, hasInbox: () => true });
    await it.ended();
    await send('hello'); // Claimed, and never reported.
    expect(await send('again')).toEqual(refused('busy'));
  });
});

test('7. a delegated worker: its inbox keeps the order, and both see each other', async () => {
  it = await fixtures.launch('claude', { hasInbox: true });
  await it.start();
  const writer = new ClaudeInboxWriter({
    sessionId: it.sessionId,
    pty: () => it.pty,
    decisions: () => it.session.decisions,
    promptUp: () => null,
    binding: () => it.bindings.get(it.sessionId)?.claudeSessionId ?? undefined,
  });
  const inbox = new SessionInbox(writer);
  writer.noteStatus('idle');
  await it.type('!ls\x15');
  expect(await inbox.sendAgent('shell', 'parent', '\u200b!ls')).toEqual({
    outcome: 'refused',
    code: 'unavailable',
  });
  const agent = inbox.sendAgent('agent-1', 'parent', 'from the parent');
  const human = inbox.runHuman(() => it.send('from a person'));
  expect(await agent).toMatchObject({ outcome: 'accepted' });
  // The parent's Enter is a turn that nobody has reported yet, so the composer refuses.
  expect(await human).toEqual(refused('busy'));
  expect(await inbox.sendAgent('agent-2', 'parent', 'next')).toEqual({
    outcome: 'refused',
    code: 'human_active',
  });
  expect(await written(it)).toEqual(['!ls\x15\x7ffrom the parent\r']);
});

test('the last 64 finished ids are known', async () => {
  await it.type('draft');
  const ids = Array.from({ length: 65 }, () => generateId());
  for (const id of ids) await it.send('hello', open(), { id });
  const again = (id = '') => it.send('hello', open(), { id, refuseKnownId: true });
  expect(await again(ids[1])).toEqual(refused('conflict'));
  expect(await again(ids[0])).toEqual(refused('tui_busy'));
});

test("an older client's image reference is a draft with one reset", async () => {
  const reference = ' @"/private/some directory/image" ';
  expect(await it.pty.insertText(reference, () => false)).toBe(false);
  expect(it.pty.input.state).toBe('clean');
  expect(await it.pty.insertText(reference, () => true)).toBe(true);
  expect(await it.send('hello')).toEqual(refused('tui_busy'));
  expect(await written(it)).toEqual([`\x7f${reference}`]);
  // The person's own message takes it along, and the box is empty again.
  await it.legacy('look');
  await it.took(`${reference}look`);
  await it.ended();
  expect(it.driver.readiness()).toBe('ready');
});

describe('an older client beside the composer', () => {
  test('its message during a turn is typed at once, without interrupting the earlier input', async () => {
    await it.took('from the terminal');
    await it.legacy('hello\nthere');
    expect(await written(it)).toEqual(['hello\nthere\r']);
    expect(it.replies).toEqual([]);
  });

  test('neither a draft, a claimed turn nor a missing start signal refuses it', async () => {
    const fresh = await fixtures.launch('claude');
    await fresh.legacy('early');
    await fresh.type('mine');
    await fresh.legacy('hello');
    expect(await written(fresh)).toEqual(['\x7fearly\rminehello\r']);
    expect(fresh.replies).toEqual([]);
  });

  test('it never lands inside a composer send, nor a composer send inside it', async () => {
    let legacy: Promise<void> | undefined;
    it.beforeEnter(() => {
      legacy = it.legacy('typed');
    });
    await it.send('pasted');
    await legacy;
    await it.took('pasted');
    await it.took('typed');
    const other = it.legacy('typed again');
    const next = await it.send('pasted again');
    if (next.outcome !== 'queued') throw new Error(JSON.stringify(next));
    await other;
    expect(await written(it)).toEqual([`${paste('pasted')}\rtyped\rtyped again\r`]);
    await it.took('typed again');
    await it.ended();
    await until(() => it.bytes().endsWith(`${paste('pasted again')}\r`), 'the queued Enter');
    await it.took('pasted again');
    expect(await next.final).toMatchObject({ outcome: 'accepted', delivery: 'started' });
    expect(await written(it)).toEqual([
      `${paste('pasted')}\rtyped\rtyped again\r${paste('pasted again')}\r`,
    ]);
  });

  test('its Enter claims the turn, and text left without one is a draft', async () => {
    await it.legacy('hello');
    expect(it.driver.turn?.()).toBe('running');
    await it.took('hello');
    await it.ended();
    it.beforeEnter(() => it.prompt());
    await it.legacy('half');
    expect(it.replies).toMatchObject([{ type: 'error', code: 'PROMPT_WAITING' }]);
    expect(it.pty.input.state).toBe('draft');
    expect(await written(it)).toEqual(['\x7fhello\r\x7fhalf']);
  });
});

describe('13. what production does with it', () => {
  const src = path.resolve(import.meta.dir, '..', '..', 'src');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((file) =>
    file.endsWith('.ts'),
  );
  const naming = (what: RegExp) =>
    files.filter((file) => what.test(fs.readFileSync(path.join(src, file), 'utf8'))).sort();

  test('only the composer itself names the queue option, and a session has one composer', async () => {
    expect(files.length).toBeGreaterThan(150);
    expect(naming(/queueWhenBusy/)).toEqual(['composer/session-composer.ts']);
    expect(naming(/new SessionComposer\(/)).toEqual(['composer/session-composer.ts']);
    expect(composerOf(it.session)).toBe(it.composer);
  });

  test('composerOf reuses a driver only when its inbox policy agrees', () => {
    const { driver } = it;
    expect(composerOf({ input: driver, hasInbox: false })).toBe(it.composer);
    expect(composerOf({ input: driver })).toBe(it.composer);
    expect(() => composerOf({ input: driver, hasInbox: true })).toThrow(/hasInbox/);
  });

  test('a session without a driver refuses every send', async () => {
    const composer = composerOf({});
    expect(composer.context()).toBeNull();
    const id = generateId() as UUID;
    expect(await composer.send({ id, text: 'x', context: {}, admission: open() })).toEqual(
      refused('unavailable'),
    );
  });
});
