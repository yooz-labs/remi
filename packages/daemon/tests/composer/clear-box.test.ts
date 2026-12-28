import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { type ComposerClearRequest, type Question, generateId, now } from '@remi/shared';
import { QuestionPresenceTracker } from '../../src/api/question-presence-tracker.ts';
import {
  type ComposerClient,
  connectDirect,
  connectRelay,
  newDevice,
} from '../helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixture,
  type ComposerFixtureOptions,
  type ComposerHarness,
  startComposerFixture,
} from '../helpers/composer-fixture.ts';
import { paste, report } from './fixture.ts';

let fixture: ComposerFixture | undefined;
afterEach(async () => {
  await fixture?.stop();
  fixture = undefined;
}, 30_000);

async function start(
  mode: 'direct' | 'relay' | 'no-auth',
  beforeClear?: ComposerFixtureOptions['beforeClear'],
  harness: ComposerHarness = 'claude',
) {
  const device = await newDevice();
  const machine = await startComposerFixture({
    mode,
    devices: [device.publicKeyRaw],
    harnesses: [harness],
    ...(beforeClear && { beforeClear }),
  });
  fixture = machine;
  const child = machine.child(harness);
  const client =
    mode === 'relay'
      ? await (await connectRelay(machine, device)).open(child)
      : await connectDirect(machine, child, mode === 'no-auth' ? {} : { device });
  let seq = 0;
  return {
    child,
    device,
    client,
    machine,
    request: (): ComposerClearRequest => ({
      type: 'composer_clear_request',
      id: generateId(),
      timestamp: now(),
      sessionId: child.sessionId,
      seq: ++seq,
      binding: child.binding(),
    }),
  };
}

async function clear(client: ComposerClient, request: ComposerClearRequest) {
  await client.send(request);
  return client.reply(request.id, 'clear result');
}

for (const mode of ['direct', 'relay'] as const) {
  test(`clear terminal text, a partial paste and an image over ${mode}`, async () => {
    const { child, client, request } = await start(mode);
    expect(client.ack?.capabilities).toContain('composer_clear');
    const { launched } = child;
    const drafts = [
      () => launched.type('local draft'),
      () =>
        launched.pty.submitBracketedInput('partial paste', (phase, write) => {
          if (phase === 'enter') return false;
          write();
          return true;
        }),
      () => launched.pty.insertText(' @"image.png" ', () => true),
    ];
    for (const [index, draft] of drafts.entries()) {
      if (index > 0) await Bun.sleep(5_000);
      await launched.print(report('idle'));
      await draft();
      await Bun.sleep(1_000);
      const refused = await client.submit(client.request('phone draft'));
      expect(refused).toMatchObject({ outcome: 'refused', code: 'tui_busy' });
      const before = await child.written();
      const pending = request();
      await client.send(pending);
      await client.send(pending);
      expect(await client.reply(pending.id, 'the original clear')).toMatchObject({
        type: 'composer_clear_result',
        outcome: 'cleared',
      });
      expect(await child.written()).toBe(`${before}\x03`);
      expect(launched.pty.input.mayWrite('exit')).toBe(true);
      const submit = client.submit(client.request('phone draft'));
      await client.until(
        () => launched.bytes().endsWith(`${paste('phone draft')}\r`),
        'new message',
      );
      await launched.took('phone draft');
      expect(await submit).toMatchObject({ outcome: 'accepted', delivery: 'started' });
      await launched.ended();
    }
  }, 45_000);
}

test('the clear checks the prompt, last Ctrl-C, rest and the observation window', async () => {
  const { client, child, request } = await start('direct');
  const { launched } = child;
  await launched.type('draft before any agent report');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.print(report('done:id=subagent'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.type('\x15');
  await launched.print(report('idle'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'not_needed' });
  await launched.type('\x03draft');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'too_soon' });
  await launched.prompt();
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'prompt_up' });
  await launched.promptClosed();
  await Bun.sleep(5_000);
  await launched.print(report('working'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await launched.print(report('idle'));
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  await Bun.sleep(1_000);
  const before = await child.written();
  expect(before).toBe('draft before any agent report\x15\x03draft');
  const pending = clear(client, request());
  await client.until(() => launched.bytes() === `${before}\x03`, 'the clear byte');
  await launched.type('new local draft');
  expect(await pending).toMatchObject({ outcome: 'uncertain' });
  expect(launched.pty.input.mayWrite('message')).toBe(false);
}, 30_000);

for (const change of ['revoke', 'binding', 'detach', 'child loss'] as const) {
  test(`${change} before the write leaves the terminal alone`, async () => {
    let arrived = false;
    const resume = Promise.withResolvers<void>();
    const { child, client, machine, request } = await start(
      change === 'child loss' ? 'relay' : 'direct',
      async () => {
        arrived = true;
        await resume.promise;
      },
    );
    await child.launched.print(report('idle'));
    await child.launched.type('draft');
    await Bun.sleep(1_000);
    const pending = request();
    await client.send(pending);
    try {
      await client.until(() => arrived, 'clear admission');
      const [connection] = child.adapter.directConnections();
      if (!connection) throw new Error('No connection at admission');
      if (change === 'revoke') machine.revoke();
      if (change === 'binding') child.bindings.update(child.sessionId, generateId());
      if (change === 'detach') child.launched.registry.detachConnection(connection.id);
      if (change === 'child loss') await child.command('close-child');
    } finally {
      resume.resolve();
    }
    if (change === 'child loss') await client.until(() => client.closed, 'retired relay channel');
    else
      expect(await client.reply(pending.id, change)).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
    expect(await child.written()).toBe('draft');
  }, 30_000);
}

for (const event of [
  'permission',
  'hook',
  'report',
  'legacy',
  'disconnect',
  'tracker-see',
  'tracker-end',
] as const) {
  test(`${event} during the clear window`, async () => {
    const { client, child, request, machine, device } = await start('direct');
    const { launched } = child;
    const tracker = launched.session.decisions.screen;
    if (!(tracker instanceof QuestionPresenceTracker)) throw new Error('No Claude tracker');
    const dialog: Question = {
      id: generateId(),
      text: 'Continue?',
      allowsFreeText: false,
      options: [
        { label: 'Yes', value: 'y', isRecommended: false, isYes: true, isNo: false },
        { label: 'No', value: 'n', isRecommended: false, isYes: false, isNo: true },
      ],
      isAnswered: false,
    };
    if (event === 'tracker-end') tracker.onPTYPromptVisible(dialog);
    await launched.type('draft');
    await launched.print(report('idle'));
    await Bun.sleep(1_000);
    const sent = request();
    await client.send(sent);
    await client.until(() => launched.bytes() === 'draft\x03', 'the clear byte');
    if (event === 'permission') {
      await launched.prompt();
      await launched.promptClosed();
    } else if (event === 'hook') {
      await launched.hook('PreToolUse', {
        tool_name: 'Read',
        tool_input: { file_path: 'example' },
      });
    } else if (event === 'report') {
      await launched.print(report('idle:id=subagent'));
    } else if (event === 'tracker-see') {
      tracker.onPTYPromptVisible(dialog);
    } else if (event === 'tracker-end') {
      tracker.clearPending();
    } else if (event === 'legacy') {
      await launched.legacy('old app text');
      expect(launched.replies).toContainEqual(
        expect.objectContaining({
          type: 'error',
          code: 'PROMPT_WAITING',
        }),
      );
    } else {
      await client.close();
      expect(await child.written()).toBe('draft\x03');
      const next = await connectDirect(machine, child, { device });
      expect(next.received.some((message) => message.type === 'composer_clear_result')).toBe(false);
      return;
    }
    expect(await client.reply(sent.id, 'the clear receipt')).toMatchObject({
      outcome: event === 'legacy' ? 'cleared' : 'uncertain',
    });
    expect(await child.written()).toBe('draft\x03');
  }, 30_000);
}

test('loopback without authentication can clear, with the same cooldown', async () => {
  const { client, child, request } = await start('no-auth');
  expect(client.ack?.capabilities).toContain('composer_clear');
  await child.launched.type('draft');
  await child.launched.print(report('idle'));
  await Bun.sleep(1_000);
  expect(await clear(client, request())).toMatchObject({ outcome: 'cleared' });
  await child.launched.type('another draft');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'too_soon' });
  expect(await child.written()).toBe('draft\x03another draft');
}, 30_000);

test('codex does not offer clear', async () => {
  const { client, child, request } = await start('direct', undefined, 'codex');
  expect(client.ack?.capabilities).not.toContain('composer_clear');
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'unsupported' });
  expect(await child.written()).toBe('');
}, 30_000);

const agyClear = '\x1b[27u\x1b[27u\x1b[27u';

for (const [harness, blocker, reason] of [
  ['claude', 'elsewhere', 'elsewhere'],
  ['claude', 'pending', 'pending'],
  ['claude', 'uncounted', 'unsent'],
  ['agy', 'external editor', 'elsewhere'],
  ['agy', 'uncounted', 'unsent'],
] as const) {
  test(`${harness} refuses composer clear with ${blocker} even after idle`, async () => {
    const { client, child, request } = await start('direct', undefined, harness);
    const { launched } = child;
    await launched.start();
    if (blocker === 'elsewhere') await launched.type('draft\x0f');
    else if (blocker === 'external editor') await launched.type('draft\x07');
    else if (blocker === 'pending') await launched.type('draft\r');
    else launched.pty.input.noteUnsent('possibly entered', 'message', true);
    expect(launched.pty.input.refusalReason('message')).toBe(reason);
    await launched.print(report('idle'));
    await Bun.sleep(1_000);
    expect(launched.pty.agentState.restingAfter(launched.pty.input.lastEnterAt, 0)).toBe(true);
    const before = await child.written();
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    expect(await child.written()).toBe(before);
  }, 30_000);
}

test.each([
  ['an overlay shortcut at the idle prompt', '\x1bb'],
  ['an empty Enter followed by a draft', '\rdraft'],
  ['a non-turn slash command', '/clear\r'],
] as const)(
  'agy recovers from %s without a new idle report',
  async (_, raw) => {
    const { client, child, request } = await start('direct', undefined, 'agy');
    const { launched } = child;
    await launched.start();
    const includesEnter = raw.includes('\r');
    if (includesEnter) await Bun.sleep(1_000);
    await launched.type(raw);
    if (includesEnter) {
      expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
      expect(await child.written()).toBe(raw);
    }
    await Bun.sleep(1_000);
    expect(await client.submit(client.request('phone message'))).toMatchObject({
      outcome: 'refused',
      code: 'tui_busy',
    });
    expect(await clear(client, request())).toMatchObject({ outcome: 'cleared' });
    expect(await child.written()).toBe(raw + agyClear);
    expect(launched.pty.input.mayWrite('exit')).toBe(true);
    const submit = client.submit(client.request('phone message'));
    await client.until(
      () => launched.bytes() === `${raw}${agyClear}${paste('phone message')}\r`,
      'one new agy message',
    );
    await launched.took('phone message');
    expect(await submit).toMatchObject({ outcome: 'accepted', delivery: 'started' });
  },
  30_000,
);

for (const mode of ['direct', 'relay'] as const) {
  test(`agy clear retires a stale Enter after fresh idle over ${mode}`, async () => {
    const { client, child, request } = await start(mode, undefined, 'agy');
    const { launched } = child;
    expect(client.ack?.capabilities).toContain('composer_clear');
    await launched.start();
    await Bun.sleep(1_000);
    const stale = 'terminal message\r';
    await launched.type(stale);
    expect(launched.pty.input.refusalReason('message')).toBe('pending');
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    await Bun.sleep(1_000);
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    expect(await child.written()).toBe(stale);
    await launched.print(report('idle'));
    await Bun.sleep(1_000);
    expect(await client.submit(client.request('phone draft'))).toMatchObject({
      outcome: 'refused',
      code: 'tui_busy',
    });
    expect(await clear(client, request())).toMatchObject({ outcome: 'cleared' });
    const cleared = `${stale}${agyClear}`;
    expect(await child.written()).toBe(cleared);
    expect(launched.pty.input.mayWrite('exit')).toBe(true);
    const submit = client.submit(client.request('phone draft'));
    await client.until(
      () => launched.bytes() === `${cleared}${paste('phone draft')}\r`,
      'one new agy message',
    );
    await launched.took('phone draft');
    expect(await submit).toMatchObject({ outcome: 'accepted', delivery: 'started' });
  }, 30_000);
}

test('agy clear waits for the terminal to leave an active alternate screen', async () => {
  const { client, child, request } = await start('direct', undefined, 'agy');
  const { launched } = child;
  await launched.start();
  await launched.type('\x1bb');
  await Bun.sleep(1_000);
  await launched.print('\x1b[?1049h');
  expect(launched.pty.modes.alternateScreen).toBe(true);
  expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'unavailable' });
  expect(await child.written()).toBe('\x1bb');
  await launched.type('\x1b[27u');
  await launched.print('\x1b[?1049l');
  expect(await clear(client, request())).toMatchObject({ outcome: 'cleared' });
  expect(await child.written()).toBe(`\x1bb\x1b[27u${agyClear}`);
}, 30_000);

test.each(['PostInvocation', 'PostToolUse'] as const)(
  'agy clear requires fresh rest after %s and becomes uncertain if it fires during clear',
  async (event) => {
    const { client, child, request } = await start('direct', undefined, 'agy');
    const { launched } = child;
    await launched.hook('SessionStart');
    await launched.start();
    await launched.type('draft');
    await Bun.sleep(1_000);
    const hook = (id: string) =>
      launched.hook(event, { toolCall: { id, name: 'run_command', args: { CommandLine: 'ls' } } });
    await hook('before');
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    expect(await child.written()).toBe('draft');
    await launched.print(report('idle'));
    await Bun.sleep(1_000);

    const pending = clear(client, request());
    await client.until(() => launched.bytes() === `draft${agyClear}`, 'agy clear sequence');
    await hook('during');
    expect(await pending).toMatchObject({ outcome: 'uncertain' });
    expect(launched.pty.input.mayWrite('message')).toBe(false);
    expect(await child.written()).toBe(`draft${agyClear}`);
  },
  30_000,
);

test.each(['typing', 'agent report', 'alternate screen'] as const)(
  'agy clear refuses a prompt and returns uncertain on %s during the clear',
  async (interference) => {
    const { client, child, request } = await start('direct', undefined, 'agy');
    const { launched } = child;
    await launched.start();
    await launched.type('draft\r');
    await launched.print(report('idle'));
    await Bun.sleep(1_000);
    await launched.print('\x1b[?25l');
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'prompt_up' });
    expect(await child.written()).toBe('draft\r');
    await launched.print('\x1b[?25h');
    const pending = clear(client, request());
    await client.until(() => launched.bytes() === `draft\r${agyClear}`, 'agy clear sequence');
    if (interference === 'typing') await launched.type('keep this');
    else if (interference === 'agent report') await launched.print(report('working'));
    else await launched.print('\x1b[?1049h\x1b[?1049l');
    expect(await pending).toMatchObject({ outcome: 'uncertain' });
    launched.pty.input.noteHarnessSubmit();
    expect(launched.pty.input.mayWrite('message')).toBe(false);
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'too_soon' });
  },
  30_000,
);

test('clear refuses while a send holds the write boundary', async () => {
  const { client, child, request } = await start('direct');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  child.launched.beforeEnter(async () => {
    entered.resolve();
    await resume.promise;
  });
  const send = client.submit(client.request('message'));
  try {
    await entered.promise;
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
  } finally {
    resume.resolve();
  }
  expect(await send).toMatchObject({ outcome: 'accepted' });
  expect(await child.written()).toBe(`${paste('message')}\r`);
}, 30_000);

test('at the arrival limit a new clear is busy and a pending clear is uncertain', async () => {
  let arrived = false;
  const resume = Promise.withResolvers<void>();
  const { client, child, request } = await start('direct', async () => {
    arrived = true;
    await resume.promise;
  });
  await child.launched.type('draft');
  await child.launched.print(report('idle'));
  await Bun.sleep(1_000);
  const first = request();
  await client.send(first);
  try {
    await client.until(() => arrived, 'the first clear at the write lane');
    for (let index = 0; index < 31; index++) await client.send(first);
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    expect(await clear(client, first)).toMatchObject({ outcome: 'uncertain' });
  } finally {
    resume.resolve();
  }
  await client.until(
    () =>
      client.received.some(
        (message) =>
          message.type === 'composer_clear_result' &&
          message.requestId === first.id &&
          message.outcome === 'cleared',
      ),
    'the original result',
  );
  expect(await child.written()).toBe('draft\x03');
}, 30_000);

test('a commit that throws after Ctrl-C leaves the box uncertain', async () => {
  const { child } = await start('direct');
  const { launched } = child;
  const context = launched.driver.context();
  if (!context || !launched.driver.clear) throw new Error('No clear driver');
  await launched.type('draft');
  await launched.print(report('idle'));
  await Bun.sleep(1_000);
  const result = await launched.driver.clear(context, {
    current: () => true,
    commit: (effect) => {
      effect();
      throw new Error('grant release failed');
    },
  });
  expect(result).toEqual({ outcome: 'uncertain' });
  expect(launched.pty.input.mayWrite('message')).toBe(false);
  expect(await child.written()).toBe('draft\x03');
}, 30_000);

function deferFirstBinding(child: ComposerChild): string {
  const id = child.binding().harnessSessionId;
  const record = id && child.bindings.getByClaudeSessionId(id);
  if (!id || !record) throw new Error('No fixture binding');
  child.bindings.preAssign({ ...record, claudeSessionId: null });
  return id;
}

test('a busy grant lock refuses before writing Ctrl-C', async () => {
  let inLane = false;
  const resume = Promise.withResolvers<void>();
  const { client, child, machine, request } = await start('direct', async () => {
    inLane = true;
    await resume.promise;
  });
  const firstId = deferFirstBinding(child);
  await child.launched.type('draft');
  await child.launched.print(report('idle'));
  await Bun.sleep(1_000);
  const sent = request();
  await client.send(sent);
  const lock = join(machine.state, 'authorized_keys.json.lock');
  try {
    await client.until(() => inLane, 'the clear to capture its grant');
    writeFileSync(
      lock,
      JSON.stringify({
        version: 1,
        ownerId: generateId(),
        pid: process.pid,
        host: hostname(),
        acquiredAt: Date.now(),
      }),
      { flag: 'wx', mode: 0o600 },
    );
    child.bindings.update(child.sessionId, firstId);
    resume.resolve();
    expect(await client.reply(sent.id, 'the busy result')).toMatchObject({
      outcome: 'refused',
      code: 'busy',
    });
    expect(await child.written()).toBe('draft');
  } finally {
    resume.resolve();
    rmSync(lock, { force: true });
  }
}, 30_000);

test('a transient report does not poison the next clear', async () => {
  const { client, child, request } = await start('direct');
  const { launched } = child;
  await launched.print(report('idle'));
  await launched.type('draft');
  await Bun.sleep(1_000);
  const pending = clear(client, request());
  await client.until(() => launched.bytes().endsWith('\x03'), 'the first clear byte');
  await launched.print(report('idle:id=subagent'));
  expect(await pending).toMatchObject({ outcome: 'uncertain' });
  await Bun.sleep(5_000);
  expect(await clear(client, request())).toMatchObject({ outcome: 'cleared' });
  expect(launched.pty.input.mayWrite('exit')).toBe(true);
}, 15_000);

test('overflow can return a cached receipt after learning the first binding', async () => {
  let pause = false;
  let arrived = false;
  const resume = Promise.withResolvers<void>();
  const { client, child, request } = await start('direct', async () => {
    if (!pause) return;
    arrived = true;
    await resume.promise;
  });
  const firstId = deferFirstBinding(child);
  const cached = request();
  expect(await clear(client, cached)).toMatchObject({ outcome: 'refused', code: 'not_needed' });
  pause = true;
  const waiting = request();
  await client.send(waiting);
  try {
    await client.until(() => arrived, 'clear at the write lane');
    for (let index = 0; index < 31; index++) await client.send(waiting);
    expect(await clear(client, request())).toMatchObject({ outcome: 'refused', code: 'busy' });
    child.bindings.update(child.sessionId, firstId);
    await client.send(cached);
    const duplicate = await client.until(
      () =>
        client.received.filter(
          (message) => message.type === 'composer_clear_result' && message.requestId === cached.id,
        )[1],
      'the cached receipt at the limit',
    );
    expect(duplicate).toMatchObject({ outcome: 'refused', code: 'not_needed' });
  } finally {
    resume.resolve();
  }
}, 30_000);
