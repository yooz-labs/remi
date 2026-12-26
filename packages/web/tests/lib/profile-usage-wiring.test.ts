import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHelloAck, generateId } from '@remi/shared';
import type { ProfileUsageResponseMessage } from '@remi/shared/protocol.ts';
import { ProfileUsageState, isUsageWarningTap, routeNotificationTap, usageConnectionLabel } from '../../src/lib/profile-usage';
import { dispatchPushDefaultTap, foregroundNotificationTap, foregroundUsageMarker } from '../../src/lib/notifications';

test('capability, pairing, replacement, disconnect and reconnect', () => {
  const sent: any[] = [];
  const state = new ProfileUsageState(
    (id, message) => {
      sent.push({ id, message });
      return true;
    },
    () => {},
  );
  const unsupported = { ...createHelloAck('fixture', null), capabilities: [] };
  state.hello('old', unsupported, 'Old');
  state.setOpen(true);
  expect(sent).toHaveLength(0);
  const ack = { ...createHelloAck('fixture', null), capabilities: ['profile_usage'] };
  state.hello('one', ack, 'One');
  expect(sent).toHaveLength(1);
  expect(sent[0].message.type).toBe('profile_usage_request');
  const profile = {
    id: 'work',
    label: 'Work',
    billing: 'unknown' as const,
    refreshSource: 'codex' as const,
    thresholds: { warn: 90, offer: 95 },
    windows: [],
  };
  const response: ProfileUsageResponseMessage = {
    type: 'profile_usage_response',
    id: generateId(),
    timestamp: new Date().toISOString(),
    requestId: sent[0].message.id,
    profiles: [profile],
  };
  state.receive('one', response);
  expect(state.views().find((m) => m.connectionId === 'one')?.profiles).toHaveLength(1);
  state.refresh('one', 'work');
  const refresh = sent[1].message;
  expect(refresh.type).toBe('profile_usage_refresh_request');
  state.receive('one', { ...response, requestId: generateId(), profiles: [] });
  expect(state.views().find((m) => m.connectionId === 'one')?.profiles).toHaveLength(1);
  state.receive('one', {
    type: 'profile_usage_update',
    id: generateId(),
    timestamp: response.timestamp,
    profiles: [],
  });
  state.receive('one', {
    ...response,
    requestId: refresh.id,
    refresh: { id: 'work', outcome: 'refreshed' },
  });
  expect(state.views().find((m) => m.connectionId === 'one')?.profiles).toHaveLength(0);
  state.disconnect('one');
  state.receive('one', response);
  expect(state.views().find((m) => m.connectionId === 'one')?.profiles).toHaveLength(0);
  state.hello('one', ack, 'One');
  expect(sent).toHaveLength(3);
  state.setOpen(false);
  expect(sent).toHaveLength(3);
});
test('reopening Settings clears refresh outcomes while the form keeps its usage subscription', () => {
  const sent: Array<{ readonly id: string; readonly type: string }> = [];
  const state = new ProfileUsageState((_id, message) => {
    sent.push(message);
    return true;
  }, () => {});
  state.hello('one', createHelloAck('fixture', null, { capabilities: ['profile_usage'] }), 'Studio');
  state.setOpen(true, 'one');
  const response: ProfileUsageResponseMessage = {
    type: 'profile_usage_response', id: generateId(), timestamp: new Date().toISOString(),
    requestId: sent[0]!.id,
    profiles: [{
      id: 'work', label: 'Work', billing: 'unknown', refreshSource: 'codex',
      thresholds: { warn: 90, offer: 95 }, windows: [],
    }],
  };
  state.receive('one', response);
  state.refresh('one', 'work');
  state.receive('one', {
    ...response, requestId: sent[1]!.id, refresh: { id: 'work', outcome: 'refreshed' },
  });
  state.setOpen(false, 'one');
  expect(state.views()[0]?.outcomes).toEqual({ work: 'refreshed' });
  state.setOpen(true, 'one');
  expect(state.views()[0]).toMatchObject({ subscribed: true, profiles: response.profiles });
  expect(state.views()[0]?.outcomes).toEqual({});
  expect(sent.map(({ type }) => type)).toEqual(['profile_usage_request', 'profile_usage_refresh_request']);
});

test('App routes observed frames, preferences and warning taps', () => {
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const protocolSource = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
  const profileSource = readFileSync(new URL('../../src/hooks/useProfilePanelState.ts', import.meta.url), 'utf8');
  const pushSource = readFileSync(new URL('../../src/hooks/useSecurePushEffects.ts', import.meta.url), 'utf8');
  expect(app).toContain('useProtocolMessageHandler(');
  expect(app).toContain('useProfileSettingsViews(');
  expect(app).toContain('useSecurePushEffects(');
  expect(protocolSource).toContain('usageRef.current?.hello');
  expect(protocolSource).toContain('usageRef.current?.receive');
  expect(app).toContain('usageRef.current?.refresh');
  expect(pushSource.replace(/\s+/g, '')).toContain('legacyPushPreferences(next');
  expect(pushSource).toMatch(/routeNotificationTap\(\s*data,/);
  expect(profileSource).toContain('usageRef.current?.disconnect');
});

test('foreground mirror retains only a fixed warning route', () => {
  expect(foregroundUsageMarker({ kind: 'usage_warning', profile: 'ignored' })).toEqual({
    route: 'usage',
  });
  expect(foregroundUsageMarker({ kind: 'turn_complete' })).toBeUndefined();
  expect(isUsageWarningTap({ kind: 'usage_warning' })).toBe(true);
  expect(isUsageWarningTap({ kind: 'usage_warning_extra' })).toBe(false);
});

test('hello re-registers a connected token once when usage support is learned', async () => {
  const { helloUsageRegistration, pushPreferencesFromSettings, legacyPushPreferences } = await import('../../src/lib/push-preferences');
  const { DEFAULT_SETTINGS } = await import('../../src/types');
  const capabilities = new Map<string, boolean>();
  const prefs = pushPreferencesFromSettings(DEFAULT_SETTINGS);
  const registrations: { token: string; prefs: typeof prefs }[] = [];
  const send = (token: string, value: typeof prefs) => { registrations.push({ token, prefs: value }); };
  const token = 'fixture-token';
  send(token, legacyPushPreferences(prefs, capabilities.get('one') === true));
  expect(registrations[0]?.prefs.usageWarning).toBeUndefined();
  helloUsageRegistration(capabilities, 'one', true, token, prefs, send);
  expect(registrations).toHaveLength(2);
  expect(registrations[1]?.prefs.usageWarning).toBe(true);
  helloUsageRegistration(capabilities, 'one', true, token, prefs, send);
  expect(registrations).toHaveLength(2);
  helloUsageRegistration(capabilities, 'old', false, token, prefs, send);
  capabilities.delete('old');
  helloUsageRegistration(capabilities, 'old', false, token, prefs, send);
  expect(registrations).toHaveLength(2);
  expect(registrations.filter((item) => item.prefs.usageWarning !== undefined)).toHaveLength(1);
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const protocolSource = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
  expect(app).toContain('useProtocolMessageHandler(');
  expect(protocolSource.replace(/\s+/g, '')).toContain('helloUsageRegistration(usageCapabilitiesRef.current,connectionId');
});

test('refresh refusal affects its row; list and auth refusals clear the machine', () => {
  const sent: any[] = [];
  const state = new ProfileUsageState((_id, message) => { sent.push(message); return true; }, () => {});
  const ack = createHelloAck('test', null, { capabilities: ['profile_usage'] });
  const row = { id: 'work', label: 'Work', billing: 'unknown' as const, refreshSource: 'codex' as const, windows: [], thresholds: { warn: 90, offer: 95 } };
  state.hello('one', ack, 'One'); state.setOpen(true);
  const response: ProfileUsageResponseMessage = { type: 'profile_usage_response', id: generateId(), timestamp: new Date().toISOString(), requestId: sent[0].id, profiles: [row] };
  state.receive('one', response); state.refresh('one', 'work');
  state.refuse('one', sent[1].id, 'PROFILE_UNAVAILABLE');
  expect(state.views()[0]).toMatchObject({ supported: true, subscribed: true, pending: {}, outcomes: { work: 'refused' }, profiles: [row] });
  state.hello('one', ack, 'One'); state.refuse('one', sent[2].id, 'PROFILE_UNAVAILABLE');
  expect(state.views()[0]).toMatchObject({ supported: false, subscribed: false, profiles: [] });
  state.hello('two', ack, 'Two'); state.receive('two', { ...response, requestId: sent[3].id });
  state.refresh('two', 'work');
  state.refuse('two', sent[4].id, 'AUTH_REQUIRED');
  expect(state.views().find((item) => item.connectionId === 'two')).toMatchObject({ supported: false, subscribed: false, profiles: [] });
});

test('missing refresh result and deadline clear only the matching pending row', async () => {
  const sent: any[] = []; const state = new ProfileUsageState((_id, message) => { sent.push(message); return true; }, () => {}, 15);
  const ack = createHelloAck('test', null, { capabilities: ['profile_usage'] });
  const row = { id: 'work', label: 'Work', billing: 'unknown' as const, refreshSource: 'codex' as const, windows: [], thresholds: { warn: 90, offer: 95 } };
  state.hello('one', ack, 'One'); state.setOpen(true);
  const response: ProfileUsageResponseMessage = { type: 'profile_usage_response', id: generateId(), timestamp: new Date().toISOString(), requestId: sent[0].id, profiles: [row] };
  state.receive('one', response); state.refresh('one', 'work');
  state.receive('one', { ...response, requestId: sent[1].id });
  expect(state.views()[0]).toMatchObject({ pending: {}, outcomes: { work: 'error' } });
  state.hello('two', ack, 'Two'); state.receive('two', { ...response, requestId: sent[2].id }); state.refresh('two', 'work');
  await Bun.sleep(40);
  expect(state.views().find((item) => item.connectionId === 'two')).toMatchObject({ pending: {}, outcomes: { work: 'error' } });
});

test('mismatched and pre-reconnect refresh replies cannot replace current data', () => {
  const sent: any[] = []; const state = new ProfileUsageState((_id, message) => { sent.push(message); return true; }, () => {});
  const ack = createHelloAck('test', null, { capabilities: ['profile_usage'] });
  const row = { id: 'work', label: 'Work', billing: 'unknown' as const, refreshSource: 'codex' as const, windows: [], thresholds: { warn: 90, offer: 95 } };
  state.hello('one', ack, 'One'); state.setOpen(true);
  const response: ProfileUsageResponseMessage = { type: 'profile_usage_response', id: generateId(), timestamp: new Date().toISOString(), requestId: sent[0].id, profiles: [row] };
  state.receive('one', response); state.refresh('one', 'work'); const oldId = sent[1].id;
  state.receive('one', { ...response, requestId: generateId(), refresh: { id: 'work', outcome: 'refreshed' }, profiles: [] });
  expect(state.views()[0]).toMatchObject({ profiles: [row], pending: { work: oldId } });
  state.disconnect('one'); state.hello('one', ack, 'One'); state.receive('one', { ...response, requestId: sent[2].id });
  state.receive('one', { ...response, requestId: oldId, refresh: { id: 'work', outcome: 'refreshed' }, profiles: [] });
  expect(state.views()[0]).toMatchObject({ profiles: [row], pending: {} });
  state.setOpen(false);
});

test('foreground and background usage taps open Usage without selection or sending', () => {
  const events: string[] = [];
  const openUsage = () => events.push('Settings > Usage');
  const selectSession = (id: string) => events.push(`select:${id}`);
  const foreground = foregroundNotificationTap(foregroundUsageMarker({ kind: 'usage_warning', sessionId: 'ignored' }));
  routeNotificationTap(foreground, openUsage, selectSession);
  dispatchPushDefaultTap({ kind: 'usage_warning', sessionId: 'ignored' }, (payload) => routeNotificationTap(payload, openUsage, selectSession));
  expect(events).toEqual(['Settings > Usage', 'Settings > Usage']);
  expect(foregroundNotificationTap({ route: 'other' })).toBeNull();
});

test('usage warning docs describe the shipped registration routes', () => {
  for (const relative of ['../../../../.context/decisions/0019-push-kind-mutability-asymmetry.md', '../../../../docs/agent-reference/profiles.md']) {
    const content = readFileSync(new URL(relative, import.meta.url), 'utf8');
    expect(content).toContain('plaintext legacy registrations');
    expect(content).toContain('native receiver (A3)');
    expect(content).not.toContain('No shipped client sends `usageWarning` yet');
  }
});

test('older machine hello uses the host label and never a relay key', () => {
  const state = new ProfileUsageState(() => true, () => {});
  const ack = createHelloAck('old', null);
  state.hello('192.0.2.1:18900', ack, usageConnectionLabel('direct', 'ws://studio.example:18900/ws?private=ignored', '192.0.2.1:18900'));
  state.hello('relay:public-key', ack, usageConnectionLabel('relay', null, 'relay:public-key'));
  expect(state.views().map((view) => view.label)).toEqual(['studio.example', 'Relay machine']);
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const protocolSource = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
  expect(app).toContain('useProtocolMessageHandler(');
  expect(protocolSource.replace(/\s+/g, '')).toContain('usageConnectionLabel(connectionModeRef.current');
});
