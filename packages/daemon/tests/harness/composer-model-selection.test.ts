import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fixtures, type Launched, paste, report, until } from '../composer/fixture.ts';

let fixtures: Fixtures;
let session: Launched;
const modelSelection = { model: 'gpt-probe-b' };
const prompt = "One line with 'quotes'\nAnother line with /slash.";
beforeEach(async () => {
  fixtures = new Fixtures();
  session = await fixtures.launch('agy');
  await session.start();
  await session.hook('SessionStart');
});
afterEach(() => fixtures.close());

test('two selected messages and a plain message, with a first root model receipt', async () => {
  const settings = join(session.directory, '.agents', 'settings.json');
  mkdirSync(join(session.directory, '.agents'), { recursive: true });
  const original = '{"model":"gpt-probe-a"}\n';
  writeFileSync(settings, original);
  let expected = '';
  const observations = [];
  for (const choice of [modelSelection, modelSelection, undefined]) {
    const sent = session.send(prompt, undefined, choice ? { modelSelection: choice } : {});
    expected += `${paste(choice ? `/model ${choice.model} ${prompt}` : prompt)}\r`;
    await until(() => session.bytes() === expected, 'one paste and one Enter');
    await session.hook('PreInvocation', {
      conversationId: '019abcde-2222-7222-8333-444455556666',
      invocationNum: 0,
      lastUserInput: prompt,
      modelName: 'gpt-probe-a',
    });
    await session.hook('PreInvocation', {
      invocationNum: 0,
      lastUserInput: prompt,
      modelName: choice?.model ?? 'gpt-probe-a',
    });
    const outcome = await sent;
    expect(outcome).toEqual({
      outcome: 'accepted',
      delivery: 'started',
      ...(choice && { observedModelSelection: choice }),
    });
    observations.push(outcome);
    await session.ended();
  }
  expect(await session.settled()).toBe(expected);
  expect(readFileSync(settings, 'utf8')).toBe(original);
  const artifacts = process.env['REMI_S5_ARTIFACTS'];
  if (artifacts)
    writeFileSync(
      join(artifacts, 'agy-pty-root.json'),
      JSON.stringify({ terminal: expected, observations, settingsUnchanged: true }, null, 2),
    );
});

test('refuses unsafe text and refuses text retained by the terminal', async () => {
  for (const text of [
    '',
    '/help',
    '  /model one',
    'one\rtwo',
    'one\u200btwo',
    'one\u2028two',
    'one\u2029two',
    '\nnot on the first line',
    'x'.repeat(16 * 1024),
  ]) {
    expect(await session.send(text, undefined, { modelSelection })).toEqual({
      outcome: 'refused',
      code: 'malformed',
    });
  }
  expect(await session.send('! pwd', undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'shell_text',
  });
  await session.print(report('working'));
  expect(await session.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'busy',
  });
  await session.print(report('idle'));
  await session.type('terminal draft');
  expect(await session.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'tui_busy',
  });
  expect(await session.settled()).toBe('terminal draft');
});

test('a prompt before the paste refuses it and a prompt between writes prevents Enter', async () => {
  await session.print('\x1b[?25l');
  expect(await session.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'prompt_up',
  });
  expect(await session.settled()).toBe('');
  await session.print('\x1b[?25h');
  session.beforeEnter(() => session.print('\x1b[?25l'));
  expect(await session.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'uncertain',
    code: 'partial_input',
  });
  expect(await session.settled()).toBe(paste(`/model ${modelSelection.model} ${prompt}`));
});

test('a wrong reported model never confirms the selection; a pre-Enter hook wins no receipt', async () => {
  const sent = session.send(prompt, undefined, { modelSelection });
  await until(() => session.bytes().endsWith('\r'), 'Enter');
  await session.hook('PreInvocation', {
    invocationNum: 0,
    lastUserInput: prompt,
    modelName: 'gpt-probe-a',
  });
  expect(await sent).toEqual({ outcome: 'accepted', delivery: 'started' });
  await session.ended();
  session.beforeEnter(() =>
    session.hook('PreInvocation', {
      invocationNum: 0,
      lastUserInput: prompt,
      modelName: modelSelection.model,
    }),
  );
  expect(await session.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'uncertain',
    code: 'partial_input',
  });
});

test('a runtime with slash commands disabled has no selected-send mode', async () => {
  const disabled = await fixtures.launch('agy', { extraArgs: ['--disable-slash-commands'] });
  await disabled.start();
  expect(disabled.driver.modelSelectionMode).toBeUndefined();
  expect(await disabled.send(prompt, undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'unsupported',
  });
  expect(await disabled.settled()).toBe('');
});

test('the production Codex composer exposes no selected-send writer', async () => {
  const codex = await fixtures.launch('codex');
  await codex.start();
  expect(codex.composer.modelSelectionMode).toBeUndefined();
  expect(await codex.send('Selected message', undefined, { modelSelection })).toEqual({
    outcome: 'refused',
    code: 'unsupported',
  });
  expect(
    codex.server?.received.filter(
      ({ frame }) => frame['method'] === 'turn/start' || frame['method'] === 'turn/steer',
    ),
  ).toEqual([]);
});

test('a stale root prompt does not confirm a selected send', async () => {
  const sent = session.send(prompt, undefined, { modelSelection });
  await until(() => session.bytes().endsWith('\r'), 'Enter');
  await session.hook('PreInvocation', {
    invocationNum: 0,
    lastUserInput: 'An earlier prompt',
    modelName: modelSelection.model,
  });
  expect(await sent).toEqual({ outcome: 'accepted', delivery: 'pty_submitted' });
});

test('a follow-up root invocation cannot supply the selected model receipt', async () => {
  const sent = session.send(prompt, undefined, { modelSelection });
  await until(() => session.bytes().endsWith('\r'), 'Enter');
  await session.hook('PreInvocation', {
    invocationNum: 1,
    lastUserInput: prompt,
    modelName: modelSelection.model,
  });
  await session.hook('PreInvocation', {
    invocationNum: 0,
    lastUserInput: prompt,
    modelName: 'gpt-probe-a',
  });
  expect(await sent).toEqual({ outcome: 'accepted', delivery: 'started' });
});
