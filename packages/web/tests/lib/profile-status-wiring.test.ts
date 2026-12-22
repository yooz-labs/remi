import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROTOCOL_VERSION, generateId, now } from '@remi/shared';
import type {
  HelloAckMessage,
  ProfileStatusResponseMessage,
  ProtocolMessage,
} from '@remi/shared/protocol.ts';
import {
  ProfileStatusState,
  shouldTrackProfileStatusHello,
} from '../../src/lib/profile-status';

function makeAck(overrides: Partial<HelloAckMessage> = {}): HelloAckMessage {
  return {
    type: 'hello_ack',
    id: generateId(),
    timestamp: now(),
    daemonVersion: '0.9.2',
    serverVersion: '0.9.2',
    protocolVersion: PROTOCOL_VERSION,
    capabilities: ['session_profiles', 'profile_status'],
    sessionId: null,
    machine: {
      id: 'machine-1',
      name: 'Studio',
      platform: 'darwin',
      remiVersion: '0.9.2',
      harnesses: ['claude'],
      capabilities: ['session_profiles', 'profile_status'],
    },
    ...overrides,
  };
}

describe('ProfileStatusState wiring and epoch gating (P2E)', () => {
  test('sends no requests to connections lacking session_profiles', () => {
    const sent: ProtocolMessage[] = [];
    const state = new ProfileStatusState(
      (_id, message) => {
        sent.push(message);
        return true;
      },
      () => {},
    );
    state.setOpen(true);
    state.hello('legacy:18765', makeAck({ capabilities: [] }), 'Legacy');
    state.check('legacy:18765', 'work');
    state.requestSettings('legacy:18765', 'work');
    state.requestGuide('legacy:18765', { action: 'login', profileId: 'work' });
    state.ensureLoaded('legacy:18765');

    expect(sent).toHaveLength(0);
    expect(state.forConnection('legacy:18765')?.capabilityState).toBe('unsupported');
  });

  test('sends only session_profiles_request when session_profiles is present without profile_status', () => {
    const sent: ProtocolMessage[] = [];
    const state = new ProfileStatusState(
      (_id, message) => {
        sent.push(message);
        return true;
      },
      () => {},
    );
    state.hello('mid:18765', makeAck({ capabilities: ['session_profiles'] }), 'Mid');
    state.setOpen(true);
    state.check('mid:18765', 'work');
    state.requestSettings('mid:18765', 'work');
    state.requestGuide('mid:18765', { action: 'list' });

    expect(sent.map((m) => m.type)).toEqual(['session_profiles_request']);
    expect(state.forConnection('mid:18765')?.capabilityState).toBe('status_unavailable');

    const requestId = sent[0]!.id;
    state.receiveFallbackProfiles('mid:18765', {
      type: 'session_profiles_response',
      id: generateId(),
      timestamp: now(),
      requestId,
      profiles: [
        { id: 'default', label: 'Default sign-in', harnesses: ['claude'] },
        { id: 'work', label: 'Work', harnesses: ['claude'] },
      ],
    });
    expect(state.forConnection('mid:18765')?.fallbackProfiles.map((p) => p.label)).toEqual([
      'Default sign-in',
      'Work',
    ]);
  });

  test('discards stale responses from previous connection epochs on list, check, settings, and guide', () => {
    const sent: ProtocolMessage[] = [];
    const state = new ProfileStatusState(
      (_id, message) => {
        sent.push(message);
        return true;
      },
      () => {},
    );
    state.setOpen(true);
    state.hello('studio:18765', makeAck(), 'Studio');
    const firstListId = sent[0]!.id;

    state.check('studio:18765', 'work');
    const firstCheckId = sent[1]!.id;
    state.requestSettings('studio:18765', 'work');
    const firstSettingsId = sent[2]!.id;
    state.requestGuide('studio:18765', { action: 'login', profileId: 'work' });
    const firstGuideId = sent[3]!.id;

    // Disconnect increments epoch and clears all pending requests.
    state.disconnect('studio:18765');
    const staleStatus: ProfileStatusResponseMessage = {
      type: 'profile_status_response',
      id: generateId(),
      timestamp: now(),
      requestId: firstListId,
      profiles: [
        { id: 'work', label: 'Stale Work', isDefault: false, selectable: true, harnesses: [] },
      ],
    };
    state.receiveStatus('studio:18765', staleStatus);
    expect(state.forConnection('studio:18765')?.profiles).toEqual([]);

    // Reconnect starts a new epoch; all old requestIds are discarded.
    state.hello('studio:18765', makeAck(), 'Studio');
    const secondListId = sent[4]!.id;

    state.receiveStatus('studio:18765', staleStatus);
    state.receiveStatus('studio:18765', { ...staleStatus, requestId: firstCheckId });
    state.receiveSettings('studio:18765', {
      type: 'profile_settings_response',
      id: generateId(),
      timestamp: now(),
      requestId: firstSettingsId,
      profileId: 'work',
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: false,
      visible: true,
      selectable: true,
    });
    state.receiveGuide('studio:18765', {
      type: 'profile_guide_response',
      id: generateId(),
      timestamp: now(),
      requestId: firstGuideId,
      steps: [{ text: 'Stale guide' }],
    });
    expect(state.forConnection('studio:18765')?.profiles).toEqual([]);
    expect(state.forConnection('studio:18765')?.settingsByProfile).toEqual({});
    expect(state.forConnection('studio:18765')?.guide).toBeUndefined();

    // Matching the current epoch's requestId updates the state.
    state.receiveStatus('studio:18765', {
      ...staleStatus,
      requestId: secondListId,
      profiles: [
        { id: 'work', label: 'Fresh Work', isDefault: false, selectable: true, harnesses: [] },
      ],
    });
    expect(state.forConnection('studio:18765')?.profiles.map((p) => p.label)).toEqual([
      'Fresh Work',
    ]);
  });

  test('refuse() returns true for all 5 pending buckets and false for unknown or stale requestIds', () => {
    const sent: ProtocolMessage[] = [];
    const state = new ProfileStatusState(
      (_id, message) => {
        sent.push(message);
        return true;
      },
      () => {},
    );
    state.setOpen(true);

    // 1. listRequest
    state.hello('studio:18765', makeAck(), 'Studio');
    const listId = sent[0]!.id;
    expect(state.refuse('studio:18765', 'unknown-id', 'nope')).toBe(false);
    expect(state.refuse('studio:18765', listId, 'List failed')).toBe(true);
    expect(state.forConnection('studio:18765')?.statusError).toBe('List failed');
    // Second refuse on already-cleared request returns false.
    expect(state.refuse('studio:18765', listId, 'List failed')).toBe(false);

    // 2. checkRequests
    state.check('studio:18765', 'work');
    const checkId = sent[1]!.id;
    expect(state.refuse('studio:18765', checkId, 'Check failed')).toBe(true);
    expect(state.forConnection('studio:18765')?.checkErrors['work']).toBe('Check failed');
    expect(state.forConnection('studio:18765')?.pendingChecks['work']).toBeUndefined();

    // 3. settingsRequests
    state.requestSettings('studio:18765', 'work');
    const settingsId = sent[2]!.id;
    expect(state.refuse('studio:18765', settingsId, 'Settings failed')).toBe(true);
    expect(state.forConnection('studio:18765')?.settingsErrors['work']).toBe('Settings failed');
    expect(state.forConnection('studio:18765')?.pendingSettings['work']).toBeUndefined();

    // 4. guideRequest
    state.requestGuide('studio:18765', { action: 'login', profileId: 'work' });
    const guideId = sent[3]!.id;
    expect(state.refuse('studio:18765', guideId, 'Guide failed')).toBe(true);
    expect(state.forConnection('studio:18765')?.guide?.error).toBe('Guide failed');
    expect(state.forConnection('studio:18765')?.guidePending).toBe(false);

    // 5. fallbackListRequest
    state.hello('mid:18765', makeAck({ capabilities: ['session_profiles'] }), 'Mid');
    const fallbackId = sent[4]!.id;
    expect(state.refuse('mid:18765', fallbackId, 'Fallback failed')).toBe(true);
    expect(state.forConnection('mid:18765')?.loaded).toBe(true);
  });

  test('forget() removes machine completely, setOpen(false) clears pending flags, and send() === false surfaces errors', () => {
    let allowSend = true;
    const state = new ProfileStatusState(() => allowSend, () => {});
    state.setOpen(true);
    state.hello('studio:18765', makeAck(), 'Studio');
    state.check('studio:18765', 'work');
    state.requestSettings('studio:18765', 'work');
    state.requestGuide('studio:18765', { action: 'login', profileId: 'work' });
    expect(state.forConnection('studio:18765')?.pendingChecks['work']).toBe(true);
    expect(state.forConnection('studio:18765')?.pendingSettings['work']).toBe(true);
    expect(state.forConnection('studio:18765')?.guidePending).toBe(true);

    // Closing Settings clears pending flags.
    state.setOpen(false);
    expect(state.forConnection('studio:18765')?.pendingChecks).toEqual({});
    expect(state.forConnection('studio:18765')?.pendingSettings).toEqual({});
    expect(state.forConnection('studio:18765')?.guidePending).toBe(false);

    // send() === false surfaces errors rather than staying pending.
    allowSend = false;
    state.refreshStatus('studio:18765');
    expect(state.forConnection('studio:18765')?.statusError).toBe(
      'Could not send request to this machine.',
    );
    state.check('studio:18765', 'work');
    expect(state.forConnection('studio:18765')?.checkErrors['work']).toBe(
      'Could not send request to this machine.',
    );

    // forget() removes the machine from views().
    state.forget('studio:18765');
    expect(state.forConnection('studio:18765')).toBeUndefined();
    expect(state.views()).toHaveLength(0);
  });

  test('per-request timeout clears pending state and reconnect marks loaded false while keeping cached rows', async () => {
    const sent: ProtocolMessage[] = [];
    const state = new ProfileStatusState(
      (_id, message) => {
        sent.push(message);
        return true;
      },
      () => {},
      20,
    );
    state.hello('studio:18765', makeAck(), 'Studio');
    state.ensureLoaded('studio:18765');
    expect(sent).toHaveLength(1);
    state.receiveStatus('studio:18765', {
      type: 'profile_status_response',
      id: generateId(),
      timestamp: now(),
      requestId: sent[0]!.id,
      profiles: [{ id: 'work', label: 'Work', isDefault: false, selectable: true, harnesses: [] }],
    });
    expect(state.forConnection('studio:18765')?.loaded).toBe(true);

    // Reconnect while closed keeps cached profiles but marks loaded: false so ensureLoaded refreshes.
    state.hello('studio:18765', makeAck(), 'Studio');
    expect(state.forConnection('studio:18765')?.loaded).toBe(false);
    expect(state.forConnection('studio:18765')?.profiles.map((p) => p.id)).toEqual(['work']);
    state.ensureLoaded('studio:18765');
    expect(sent).toHaveLength(2);

    // Timeout clears pending list request and records timeout error.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(state.forConnection('studio:18765')?.statusError).toBe('Request timed out.');
    expect(state.forConnection('studio:18765')?.loaded).toBe(true);
  });

  test('ignores relay child hello_ack, never lets child outrank hub, and resolves hubForConnection only to hubs', () => {
    expect(shouldTrackProfileStatusHello('relay', { sessionId: 'child-1' })).toBe(false);
    expect(shouldTrackProfileStatusHello('relay', { sessionId: null })).toBe(true);
    expect(shouldTrackProfileStatusHello('direct', { sessionId: 'child-1' })).toBe(true);

    const state = new ProfileStatusState(() => true, () => {});
    const machineDesc = {
      id: 'm1',
      name: 'Studio',
      platform: 'darwin',
      remiVersion: '0.9.2',
      harnesses: ['claude'] as const,
      capabilities: ['session_profiles', 'profile_status'],
    };
    state.hello('studio:18765', makeAck({ sessionId: null, machine: machineDesc }), 'Studio Hub');
    state.disconnect('studio:18765');
    state.hello(
      'studio:45001',
      makeAck({ sessionId: 'sess-1', machine: machineDesc }),
      'Studio Child',
    );

    // Even when hub is disconnected and child is connected, hub wins in views().
    const views = state.views();
    expect(views).toHaveLength(1);
    expect(views[0]?.connectionId).toBe('studio:18765');
    expect(views[0]?.hub).toBe(true);

    // hubForConnection resolves child connectionId to its machine's hub.
    expect(state.hubForConnection('studio:45001')?.connectionId).toBe('studio:18765');
    expect(state.hubForConnection('studio:18765')?.connectionId).toBe('studio:18765');

    // A standalone child with no hub resolves to undefined.
    state.hello(
      'other:45002',
      makeAck({ sessionId: 'sess-2', machine: { ...machineDesc, id: 'm2' } }),
      'Other Child',
    );
    expect(state.hubForConnection('other:45002')).toBeUndefined();
  });

  test('App.tsx wires profile_status responses, forget(), hubForConnection, and error refuse break', () => {
    const appPath = path.resolve(import.meta.dir, '../../src/App.tsx');
    const app = fs.readFileSync(appPath, 'utf8');
    const protocol = fs.readFileSync(path.resolve(import.meta.dir, '../../src/hooks/useProtocolMessageHandler.ts'), 'utf8');
    const profile = fs.readFileSync(path.resolve(import.meta.dir, '../../src/hooks/useProfilePanelState.ts'), 'utf8');
    expect(app).toContain('useProtocolMessageHandler(');
    expect(app).toContain('useProfileSettingsViews(');
    expect(app).toContain('useProfilePanelState(');
    expect(protocol).toContain('shouldTrackProfileStatusHello(');
    expect(protocol).toContain("case 'profile_status_response':");
    expect(protocol).toContain('profileStatusRef.current?.receiveStatus(connectionId, message)');
    expect(protocol).toContain("case 'profile_settings_response':");
    expect(protocol).toContain('profileStatusRef.current?.receiveSettings(connectionId, message)');
    expect(protocol).toContain("case 'profile_guide_response':");
    expect(protocol).toContain('profileStatusRef.current?.receiveGuide(connectionId, message)');
    expect(profile).toContain('profileStatusRef.current?.forget(view.connectionId)');
    expect(profile).toContain('profileStatusRef.current?.hubForConnection(');
    expect(protocol).toContain('profileStatusRef.current?.refuse(');
    expect(app).toContain('profileMachines={profileStatusMachines}');
    expect(app).toContain('profileStatusMachine={newSessionProfileStatus}');
  });
});
