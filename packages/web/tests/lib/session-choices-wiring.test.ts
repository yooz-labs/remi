import { expect, test } from 'bun:test';
import {
  type ProtocolMessage,
  createCreateSessionResponse,
  createError,
  createHelloAck,
  createSessionChoicesResponse,
  createSessionListResponse,
  createSessionProfilesResponse,
  deserialize,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatHeader } from '../../src/components/chat/ChatHeader';
import { NewSessionModal } from '../../src/components/session/NewSessionModal';
import type { ProfileSheetAction } from '../../src/lib/profile-sheet-state';
import { activeChoicesKey } from '../../src/lib/profile-sheet-state';
import { startAppClient } from '../helpers/app-client';
import { catalog } from '../helpers/session-choices-sheet';

const folder = '/work/atlas';
const profileId = 'work';
const profiles = [
  { id: profileId, label: 'Work', harnesses: ['claude', 'codex'] as const },
  { id: 'personal', label: 'Personal', harnesses: ['codex'] as const },
];

function hub(label: string) {
  const received: ProtocolMessage[] = [];
  let profileLabel = 'Work';
  let client: Bun.ServerWebSocket<undefined> | undefined;
  const send = (message: ProtocolMessage) => {
    if (!client) throw Error('No client on the fixture socket');
    client.send(serialize(message));
  };
  const hello = (harnesses: ('claude' | 'codex')[]) => send(createHelloAck('fixture', null, {
    machine: {
      name: label, id: label, platform: 'fixture', remiVersion: 'fixture', harnesses,
      capabilities: ['session_profiles', 'session_controls', 'profile_usage'],
    },
  }));
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response('Fixture');
    },
    websocket: {
      open(socket: Bun.ServerWebSocket<undefined>) { client = socket; },
      message(_socket, raw) {
        const message = deserialize(String(raw));
        if (!message) return;
        received.push(message);
        if (message.type === 'hello') hello(['claude', 'codex']);
        if (message.type === 'session_profiles_request') {
          send(createSessionProfilesResponse(message.id, profiles.map((profile) =>
            profile.id === profileId ? { ...profile, label: profileLabel } : profile,
          ), { id: profileId, source: 'folder' }));
        }
        if (message.type === 'profile_usage_request') {
          send({
            type: 'profile_usage_response', id: generateId(), timestamp: now(),
            requestId: message.id,
            profiles: [{
              id: profileId, label, billing: 'subscription', refreshSource: 'codex',
              thresholds: { warn: 90, offer: 95 }, windows: [],
            }],
          });
        }
      },
    },
  });
  if (server.port === undefined) throw Error('Fixture is missing its TCP port');
  return {
    port: server.port, send, hello,
    choices: () => received.filter((frame) => frame.type === 'session_choices_request'),
    creates: () => received.filter((frame) => frame.type === 'create_session_request'),
    renameProfile: (name: string) => { profileLabel = name; },
    profilesCount: () => received.filter((frame) => frame.type === 'session_profiles_request').length,
    usageCount: () => received.filter((frame) => frame.type === 'profile_usage_request').length,
    dropSocket: () => client?.close(),
    close: () => server.stop(true),
  };
}

test('a direct child gets model-report support from its hub across acks and live lists', async () => {
  const machine = hub('Studio');
  const id = generateId();
  const row = {
    sessionId: id, projectPath: folder, lastActivity: now(), status: 'idle', source: 'daemon',
    canAttach: true, canResume: false, messageCount: 0,
  } as const;
  let socket: Bun.ServerWebSocket<undefined> | undefined;
  const child = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response('Fixture');
    },
    websocket: {
      open(peer: Bun.ServerWebSocket<undefined>) { socket = peer; },
      message(peer, raw) {
        const message = deserialize(String(raw));
        if (message?.type === 'hello') {
          peer.send(serialize(createHelloAck('fixture', id, {
            harness: 'claude', attachState: 'attached',
          })));
        }
      },
    },
  });
  const app = await startAppClient();
  try {
    const hubId = app.direct(machine.port);
    await app.until(() => app.connections.some((conn) => conn.connectionId === hubId && conn.status === 'connected'), 'hub hello');
    if (child.port === undefined) throw Error('Child fixture is missing its TCP port');
    machine.send(createSessionListResponse([row], generateId(), [child.port]));
    const current = () => app.now().session.sessions.find((session) =>
      session.id === id && session.connectionId !== hubId);
    const attached = await app.until(current, 'child hello', 3000);
    expect(renderToStaticMarkup(createElement(ChatHeader, { session: attached }))).toContain('Model unreported');
    socket?.send(serialize(createSessionListResponse([{
      ...row, controls: { model: { id: 'actual-sonnet' }, effort: 'high' },
    }], generateId())));
    const reported = await app.until(() => current()?.controls && current(), 'child model report');
    expect(renderToStaticMarkup(createElement(ChatHeader, { session: reported }))).toContain('actual-sonnet · High');
    socket?.send(serialize(createSessionListResponse([row], generateId())));
    const cleared = await app.until(() => current()?.controls === undefined && current(), 'cleared report');
    expect(renderToStaticMarkup(createElement(ChatHeader, { session: cleared }))).toContain('Model unreported');
  } finally {
    await app.stop();
    await child.stop(true);
    await machine.close();
  }
});

test('real form hooks own one catalog per admitted hub and keep errors out of chat', async () => {
  const first = hub('Studio');
  const second = hub('Laptop');
  const app = await startAppClient(null, false, {}, true);
  const sheet = () => app.now().profile.profileSheetState;
  const dispatch = (action: ProfileSheetAction) => app.now().profile.dispatchProfileSheet(action);
  const currentChoices = () => {
    const state = sheet();
    const key = activeChoicesKey(state);
    return key ? state.choices[key] : undefined;
  };
  const render = () => {
    const { profileView, lifecycle } = app.now();
    return renderToStaticMarkup(createElement(NewSessionModal, {
      open: sheet().open,
      onClose: () => {},
      directories: [],
      profileState: sheet(),
      profilesEnabled: profileView.newSessionProfilesEnabled,
      modelChoicesEnabled: profileView.choicesHub !== undefined,
      machineLabel: profileView.machineLabel,
      connectionError: profileView.connectionError,
      onStartSession: lifecycle.handleStartSessionInDir,
    }));
  };
  const choose = (directory = folder) => dispatch({ type: 'directory-selected', directory });

  try {
    const studio = app.direct(first.port);
    await app.until(
      () => app.connections.some((entry) => entry.connectionId === studio && entry.status === 'connected'),
      'Studio connected',
    );
    const laptop = app.direct(second.port);
    await app.until(
      () => app.connections.filter((connection) => connection.status === 'connected').length === 2,
      'both hubs connected',
    );
    app.now().lifecycle.handleOpenNewSession();
    await app.until(() => sheet().open && sheet().connectionId === studio, 'form pinned to Studio');
    expect(first.choices()).toHaveLength(0);
    await app.until(() => app.now().usageView.formUsage?.subscribed, 'form usage');
    expect(app.now().usageView.formUsage).toMatchObject({ connectionId: studio, label: 'Studio' });

    choose();
    const old = await app.until(() => first.choices()[0], 'initial catalog');
    expect(old.harness).toBe('claude');
    expect(first.usageCount()).toBe(1);
    expect(second.usageCount()).toBe(0);

    // Settings adds a subscription to the other hub and leaves the open form subscribed.
    app.now().profile.setShowSettings(true);
    await app.until(
      () => app.now().usageView.usageMachines.find((entry) => entry.connectionId === laptop)?.subscribed,
      'Settings subscribed to the other hub',
    );
    expect(second.usageCount()).toBe(1);
    expect(first.usageCount()).toBe(1);
    expect(app.now().usageView.formUsage?.subscribed).toBe(true);
    app.now().profile.setShowSettings(false);
    await app.until(
      () => app.now().usageView.usageMachines.find((entry) => entry.connectionId === laptop)?.subscribed === false,
      'other subscription ended',
    );
    expect(first.usageCount()).toBe(1);
    expect(app.now().usageView.usageMachines.find((entry) => entry.connectionId === laptop)?.subscribed)
      .toBe(false);

    // A correlated protocol error settles immediately and the request is remembered as unavailable.
    first.send(createError('BUSY', 'Catalog busy.', { requestId: old.id }));
    await app.until(() => currentChoices()?.status === 'unavailable', 'catalog error in form');
    expect(app.now().session.messages).toHaveLength(0);
    choose('/work/other');
    await app.until(() => sheet().lookup.status === 'ready', 'second folder');
    expect(first.choices()).toHaveLength(1);
    expect(first.usageCount()).toBe(1);

    // An unsolicited re-hello on the same socket replaces the omitted harness and asks once.
    first.hello(['codex']);
    const retired = await app.until(() => first.choices()[1], 'fresh catalog after hello');
    first.hello(['codex']);
    const request = await app.until(() => first.choices()[2], 'catalog after same-socket re-hello');
    first.send(createError('BUSY', 'Previous catalog was refused.', { requestId: retired.id }));
    expect(sheet().selectedHarness).toBe('codex');
    expect(request.harness).toBe('codex');
    second.send(createSessionChoicesResponse(request, { status: 'signed_out', models: [], observedAt: now() }));
    first.send(createSessionChoicesResponse(old, { status: 'signed_out', models: [], observedAt: now() }));
    first.send(createSessionChoicesResponse(request, { status: 'listed', models: catalog, observedAt: now() }));
    await app.until(() => currentChoices()?.status === 'listed', 'current catalog wins');

    const start = app.now().lifecycle.handleStartSessionInDir;
    dispatch({ type: 'choice-selected', selection: { model: 'luna', effort: 'high' } });
    start('/work/other', profileId);
    start('/work/other', profileId);
    const create = await app.until(() => first.creates()[0], 'first create request');
    expect(create).toMatchObject({ harness: 'codex', model: 'luna', effort: 'high', profile: profileId });
    expect(first.creates()).toHaveLength(1);
    expect(dispatch({ type: 'profile-selected', profileId: 'personal' })).toBe(false);
    first.send(createError('BUSY', 'Please try Start again.', { requestId: create.id }));
    await app.until(() => sheet().createError === 'Please try Start again.', 'create error in form');
    expect(sheet()).toMatchObject({
      open: true, selectedDirectory: '/work/other', selectedProfile: profileId,
      selection: { model: 'luna', effort: 'high' }, create: { status: 'idle' },
    });
    expect(app.now().session.messages).toHaveLength(0);

    app.now().lifecycle.handleStartSessionInDir('/work/other', profileId);
    const retry = await app.until(() => first.creates()[1], 'retry after generic error');
    first.send({
      ...createCreateSessionResponse(false, retry.id),
      code: 'CHOICE_UNAVAILABLE',
    });
    await app.until(() => first.choices().length === 4, 'catalog requested again after refusal');
    expect(sheet().createError).toBe('That model is no longer offered. Pick another one.');
    expect(sheet().selection).toEqual({});
    expect(app.now().session.messages).toHaveLength(0);

    dispatch({ type: 'path-edited' });
    await app.until(() => sheet().lookup.status === 'idle', 'path editing');
    first.hello(['codex']);
    await app.until(() => Object.keys(sheet().choices).length === 0, 'idle cache invalidated');
    choose(folder);
    const afterIdleHello = await app.until(() => first.choices()[4], 'catalog requested after idle hello');
    first.send(createSessionChoicesResponse(afterIdleHello, { status: 'listed', models: catalog, observedAt: now() }));
    await app.until(() => currentChoices()?.status === 'listed', 'catalog before socket replacement');
    const beforeReconnect = first.profilesCount();
    app.now().lifecycle.handleStartSessionInDir(folder, profileId);
    await app.until(() => first.creates().length === 3, 'start interrupted by socket loss');
    first.dropSocket();
    await app.until(
      () => app.connections.some((entry) => entry.connectionId === studio && entry.status !== 'connected'),
      'original socket closed',
    );
    const lost = 'The connection to Studio was lost.';
    await app.until(() => sheet().createError === lost, 'interrupted Start ended');
    expect(sheet()).toMatchObject({ selectedDirectory: folder, selectedProfile: profileId, create: { status: 'idle' } });
    expect(render()).toContain(lost);
    expect(render()).toMatch(/<fieldset disabled=""/);
    expect(render()).toContain('value="work" selected=""');
    first.renameProfile('Renamed Work');
    expect(app.direct(first.port)).toBe(studio);
    const afterReconnect = await app.until(() => first.choices()[5], 'catalog requested on replacement socket');
    expect(first.profilesCount()).toBe(beforeReconnect + 1);
    expect(sheet().connectionId).toBe(studio);
    expect(app.connections[0]?.connectionId).toBe(laptop);
    expect(second.choices()).toHaveLength(0);

    first.send(createSessionChoicesResponse(afterReconnect, { status: 'signed_out', models: [], observedAt: now() }));
    await app.until(() => currentChoices()?.status === 'signed_out', 'signed-out catalog');
    expect(render()).toContain('This profile is signed out. Sign in on Studio.');
    expect(render()).toContain('Renamed Work');

    const chatId = generateId();
    second.send(createHelloAck('fixture', chatId));
    await app.until(() => app.now().session.sessions.some((session) => session.id === chatId), 'chat to receive errors');
    app.now().session.setActiveSessionId(chatId);
    await app.until(() => app.now().session.activeSessionIdRef.current === chatId, 'chat active');
    first.send(createError('INTERNAL_ERROR', 'An unrelated operation failed.', { requestId: generateId() }));
    await app.until(() => app.now().session.messages.some((message) =>
      message.content.includes('An unrelated operation failed.')), 'unrelated error remains in chat');
    dispatch({ type: 'close' });
    await app.until(
      () => app.now().usageView.usageMachines.find((entry) => entry.connectionId === studio)?.subscribed === false,
      'closing the form ends the last subscription',
    );
  } finally {
    try {
      await app.stop();
    } finally {
      first.close();
      second.close();
    }
  }
}, 15_000);
