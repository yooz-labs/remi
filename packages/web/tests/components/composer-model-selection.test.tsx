import { expect, test } from 'bun:test';
import { createHelloAck, generateId, now, SESSION_CONTROLS_CAPABILITY, UNIFIED_COMPOSER_CAPABILITY, type ComposerSubmitRequest } from '@remi/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComposerModelChip } from '../../src/components/chat/ComposerModelChip';
import { ComposerRoutes } from '../../src/lib/composer-routes';
import { type ComposerOutcome, UnifiedComposerController } from '../../src/lib/unified-composer';

const sessionId = generateId();
const binding = { harness: 'agy', harnessSessionId: 'bound' };
const caps = [UNIFIED_COMPOSER_CAPABILITY];
const child = createHelloAck('fixture', sessionId, {
  capabilities: caps, attachState: 'attached', composer: { input: true, attachments: false },
  composerModelSelection: 'message',
});
const hub = createHelloAck('fixture', null, {
  capabilities: [...caps, SESSION_CONTROLS_CAPABILITY], composerModelSelection: 'relay',
});

test('only attached acknowledgments negotiate model selection for Direct and Relay', () => {
  const direct = new ComposerRoutes('direct');
  direct.hello(child, binding);
  const first = direct.get(sessionId)?.modelSelection?.epoch;
  expect(direct.get(sessionId)?.modelSelection?.mode).toBe('message');
  direct.bind(sessionId, { ...binding, harnessSessionId: 'replacement' });
  expect(direct.get(sessionId)?.modelSelection?.epoch).not.toBe(first);
  direct.hello({ ...child, composerModelSelection: undefined }, binding);
  expect(direct.get(sessionId)?.modelSelection).toBeUndefined();

  const relay = new ComposerRoutes('relay');
  relay.hello(child, binding);
  expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
  relay.hello({ ...hub, composerModelSelection: undefined }, binding);
  expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
  relay.hello(hub, binding);
  expect(relay.get(sessionId)?.modelSelection?.mode).toBe('message');
  relay.hello(hub, binding);
  relay.detach(sessionId);
  expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
});

test('observations need the matching choice, binding and generation, unlike delivery alone', async () => {
  const generation = {};
  let modelEpoch = {};
  let currentBinding = binding;
  let frame: ComposerSubmitRequest | undefined;
  const controller = new UnifiedComposerController({
    target: () => ({ generation, binding: currentBinding, modelEpoch }),
    send: (request) => { frame = request; return true; },
  });
  const selection = { model: 'gpt-probe-b' };
  for (const state of ['match', 'unreported', 'different choice', 'new attachment', 'new conversation', 'plain'] as const) {
    const { promise, resolve } = Promise.withResolvers<ComposerOutcome>();
    const handoff = controller.begin(sessionId, 'hello', [], resolve, generateId(),
      state === 'plain' ? undefined : { selection, epoch: modelEpoch });
    if (!handoff.started || !frame) throw new Error('Expected a request');
    expect(frame.modelSelection).toEqual(state === 'plain' ? undefined : selection);
    if (state === 'new attachment') modelEpoch = {};
    if (state === 'new conversation') currentBinding = { ...binding, harnessSessionId: 'replacement' };
    controller.receive({
      type: 'composer_submit_result', id: generateId(), timestamp: now(), sessionId,
      requestId: generateId(), seq: handoff.seq, outcome: 'accepted', delivery: 'started',
      observedModelSelection: selection,
    });
    expect(controller.pendingSession).toBe(sessionId);
    controller.receive({
      type: 'composer_submit_result', id: generateId(), timestamp: now(), sessionId,
      requestId: handoff.requestId, seq: handoff.seq, outcome: 'accepted', delivery: 'started',
      ...(state !== 'unreported' && {
        observedModelSelection: state === 'different choice' ? { model: 'gpt-probe-a' } : selection,
      }),
    });
    expect(await promise).toMatchObject({ outcome: 'accepted', delivery: 'started' });
    expect((await promise as { observedModelSelection?: unknown }).observedModelSelection)
      .toEqual(state === 'match' ? selection : undefined);
  }
  controller.dispose();
});

test('the read-only model chip has no disclosure, and staged choice has a separate label', () => {
  const controls = { model: { id: 'reported-model' }, effort: 'high' };
  const report = renderToStaticMarkup(<ComposerModelChip controls={controls} />);
  expect(report).toContain('reported-model · High');
  expect(report).not.toContain('<button');
  expect(renderToStaticMarkup(<ComposerModelChip controls={undefined} />)).toContain('Model unreported');
  const staged = renderToStaticMarkup(<ComposerModelChip controls={controls} picker={{
    profile: 'Default profile', choices: undefined, selection: { model: 'next-model' },
    label: 'Next model', state: 'pending', load() {}, select() {}, newSession() {},
  }} />);
  expect(staged).toContain('Next: Next model');
  expect(staged).toContain('aria-haspopup="dialog"');
});
