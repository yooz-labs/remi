import { expect, test } from 'bun:test';
import { createError, createHelloAck, createSessionChoicesResponse, generateId, now, SESSION_CONTROLS_CAPABILITY, UNIFIED_COMPOSER_CAPABILITY, type ComposerSubmitRequest } from '@remi/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComposerModelChip } from '../../src/components/chat/ComposerModelChip';
import { useComposerModel } from '../../src/hooks/useComposerModel';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';
import { installMiniDom } from '../helpers/mini-dom';
import { agyCatalog } from '../helpers/session-choices-sheet';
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

test('an unstaged model chip does not show a pending clock', () => {
  const chip = renderToStaticMarkup(<ComposerModelChip controls={{ model: { id: 'reported-model' } }} picker={{
    profile: 'Default profile', choices: undefined, selection: {},
    label: 'Stale choice label', state: 'pending', load() {}, select() {}, newSession() {},
  }} />);
  expect(chip).toContain('Choose model. reported-model');
  expect(chip).not.toContain('lucide-clock');
  expect(chip).not.toContain('Next:');
});

test('live Relay downgrade and session loss retire the model epoch', () => {
  const relay = new ComposerRoutes('relay');
  relay.hello(hub, binding);
  relay.hello(child, binding);
  const first = relay.get(sessionId)?.modelSelection?.epoch;
  expect(first).toBeDefined();
  relay.hello({ ...hub, capabilities: caps }, binding);
  expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
  relay.hello(hub, binding);
  expect(relay.get(sessionId)?.modelSelection?.epoch).toBeDefined();
  expect(relay.get(sessionId)?.modelSelection?.epoch).not.toBe(first);
  relay.lost(createError('SESSION_NOT_FOUND', 'Session left', { sessionId }));
  relay.hello(hub, binding);
  expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
});

function mountModel() {
  const dom = installMiniDom();
  const root = createRoot(dom.host);
  const routes = new ComposerRoutes('direct');
  routes.hello(child, binding);
  const connection: ConnectionState = {
    connectionId: 'session' as ConnectionId, url: 'ws://fixture', status: 'connected',
    mode: 'direct', signedDirect: true, serverFingerprint: 'machine', needsPassphrase: false,
    error: null, sessionId, attachState: 'attached', imageUploadState: { phase: 'idle' },
    imageUploadEnabled: false, composerRoutes: routes.all,
  };
  const catalogHub: ConnectionState = {
    ...connection, connectionId: 'hub' as ConnectionId, sessionId: null, attachState: null,
    capabilities: hub.capabilities ?? [], protocolVersion: hub.protocolVersion, socket: {},
  };
  const session: UISession = {
    id: sessionId, connectionId: connection.connectionId, name: 'A', createdAt: now(),
    lastActiveAt: now(), status: 'idle', connectionStatus: 'connected', unreadCount: 0,
  };
  const requests: Parameters<typeof useComposerModel>[0]['requests'] = { current: new Map() };
  const sends: Parameters<Parameters<typeof useComposerModel>[0]['send']>[] = [];
  let rendered!: ReturnType<typeof useComposerModel>;
  let catalogStatus: 'listed' | 'unavailable' = 'listed';
  function Capture({ row, route, catalog }: {
    row: UISession; route: ConnectionState; catalog: ConnectionState;
  }) {
    rendered = useComposerModel({
      session: row, connection: route, connections: [route, catalog], requests, usage: [],
      openNewSession: () => {},
      send: (...args) => { sends.push(args); return true; },
      sendMessage: (_id, message) => {
        if (message.type !== 'session_choices_request') return false;
        requests.current.get(message.id)?.receive(createSessionChoicesResponse(message, {
          status: catalogStatus, models: catalogStatus === 'listed' ? [...agyCatalog] : [], observedAt: now(),
        }));
        return true;
      },
    });
    return null;
  }
  return {
    session, connection, catalogHub, sends,
    get model() { return rendered; },
    show(row = session, route = connection, catalog = catalogHub) {
      act(() => root.render(<Capture row={row} route={route} catalog={catalog} />));
    },
    stage() {
      act(() => rendered.picker?.load());
      const model = agyCatalog[1]?.id;
      if (!model) throw new Error('Missing model fixture');
      act(() => rendered.picker?.select({ model }));
      return model;
    },
    removeChoices() {
      catalogStatus = 'unavailable';
      act(() => rendered.picker?.load());
    },
    close() {
      act(() => root.unmount());
      dom.restore();
    },
  };
}

test('switching sessions or connections preserves each draft and scopes its notice', () => {
  const mounted = mountModel();
  try {
    mounted.show();
    const model = mounted.stage();
    const other = { ...mounted.session, id: generateId() };
    mounted.show(other);
    expect(mounted.model.notice).toBeUndefined();
    const otherConnection = { ...mounted.connection, connectionId: 'other' as ConnectionId };
    mounted.show({ ...mounted.session, connectionId: otherConnection.connectionId }, otherConnection);
    expect(mounted.model.picker?.selection).toEqual({});
    expect(mounted.model.notice).toBeUndefined();
    mounted.show();
    expect(mounted.model.picker?.selection.model).toBe(model);
    const replacementHub = { ...mounted.catalogHub, socket: {} };
    mounted.show(mounted.session, mounted.connection, replacementHub);
    expect(mounted.model.notice).toContain('was cleared');
    expect(mounted.model.picker?.selection).toEqual({});
    mounted.show(other);
    expect(mounted.model.notice).toBeUndefined();
    mounted.show(mounted.session, mounted.connection, replacementHub);
    expect(mounted.model.notice).toContain('was cleared');
    act(() => mounted.model.dismissNotice());
    expect(mounted.model.notice).toBeUndefined();
  } finally {
    mounted.close();
  }
});

test('a model epoch or profile change clears the choice on that session', () => {
  const mounted = mountModel();
  try {
    mounted.show();
    mounted.stage();
    const routes = new ComposerRoutes('direct');
    routes.hello(child, { ...binding, harnessSessionId: 'new' });
    const rebound = { ...mounted.connection, composerRoutes: routes.all };
    mounted.show(mounted.session, rebound);
    expect(mounted.model.notice).toContain('was cleared');
    expect(mounted.model.picker?.selection).toEqual({});
    mounted.stage();
    const changed = { ...mounted.session, profile: { id: 'work', label: 'Workshop' } };
    mounted.show(changed, rebound);
    expect(mounted.model.notice).toContain('was cleared');
    expect(mounted.model.picker?.selection).toEqual({});
  } finally {
    mounted.close();
  }
});

test('an unavailable staged model refuses Send with a recovery notice', () => {
  const mounted = mountModel();
  try {
    mounted.show();
    mounted.stage();
    mounted.removeChoices();
    expect(mounted.model.picker?.state).toBe('unavailable');
    act(() => { expect(mounted.model.send('Keep this draft')).toBe(false); });
    expect(mounted.sends).toEqual([]);
    expect(mounted.model.notice).toContain('no longer available');
    expect(mounted.model.notice).toContain('Use session model');
    act(() => mounted.model.picker?.select({}));
    expect(mounted.model.notice).toBeUndefined();
    expect(mounted.model.send('Keep this draft')).toBe(true);
    expect(mounted.sends).toEqual([['Keep this draft']]);
  } finally {
    mounted.close();
  }
});
