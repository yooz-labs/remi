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

  test('discards stale responses from previous connection epochs or mismatched requestIds', () => {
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
    expect(sent).toHaveLength(1);
    const firstRequestId = sent[0]!.id;

    // Disconnect increments epoch and clears pending request.
    state.disconnect('studio:18765');
    const staleResponse: ProfileStatusResponseMessage = {
      type: 'profile_status_response',
      id: generateId(),
      timestamp: now(),
      requestId: firstRequestId,
      profiles: [
        { id: 'work', label: 'Stale Work', isDefault: false, selectable: true, harnesses: [] },
      ],
    };
    state.receiveStatus('studio:18765', staleResponse);
    expect(state.forConnection('studio:18765')?.profiles).toEqual([]);

    // Reconnect starts a new epoch and sends a fresh request; old requestId is still rejected.
    state.hello('studio:18765', makeAck(), 'Studio');
    expect(sent).toHaveLength(2);
    const secondRequestId = sent[1]!.id;

    state.receiveStatus('studio:18765', staleResponse);
    expect(state.forConnection('studio:18765')?.profiles).toEqual([]);

    // Matching the current epoch's requestId updates the state.
    state.receiveStatus('studio:18765', {
      ...staleResponse,
      requestId: secondRequestId,
      profiles: [
        { id: 'work', label: 'Fresh Work', isDefault: false, selectable: true, harnesses: [] },
      ],
    });
    expect(state.forConnection('studio:18765')?.profiles.map((p) => p.label)).toEqual([
      'Fresh Work',
    ]);
  });

  test('ignores relay child hello_ack and ranks hub over child per machine identity', () => {
    expect(shouldTrackProfileStatusHello('relay', { sessionId: 'child-1' })).toBe(false);
    expect(shouldTrackProfileStatusHello('relay', { sessionId: null })).toBe(true);
    expect(shouldTrackProfileStatusHello('direct', { sessionId: 'child-1' })).toBe(true);

    const state = new ProfileStatusState(() => true, () => {});
    state.hello(
      'studio:45001',
      makeAck({
        sessionId: 'sess-1',
        machine: {
          id: 'm1',
          name: 'Studio Child',
          platform: 'darwin',
          remiVersion: '0.9.2',
          harnesses: ['claude'],
          capabilities: ['session_profiles', 'profile_status'],
        },
      }),
      'Studio Child',
    );
    state.hello(
      'studio:18765',
      makeAck({
        sessionId: null,
        machine: {
          id: 'm1',
          name: 'Studio Hub',
          platform: 'darwin',
          remiVersion: '0.9.2',
          harnesses: ['claude'],
          capabilities: ['session_profiles', 'profile_status'],
        },
      }),
      'Studio Hub',
    );
    const views = state.views();
    expect(views).toHaveLength(1);
    expect(views[0]?.connectionId).toBe('studio:18765');
    expect(views[0]?.hub).toBe(true);
  });

  test('App.tsx wires profile_status responses, relay child guard, and SettingsPanel/NewSessionModal props', () => {
    const appPath = path.resolve(import.meta.dir, '../../src/App.tsx');
    const source = fs.readFileSync(appPath, 'utf8');
    expect(source).toContain('shouldTrackProfileStatusHello(');
    expect(source).toContain("case 'profile_status_response':");
    expect(source).toContain('profileStatusRef.current?.receiveStatus(connectionId, message)');
    expect(source).toContain("case 'profile_settings_response':");
    expect(source).toContain('profileStatusRef.current?.receiveSettings(connectionId, message)');
    expect(source).toContain("case 'profile_guide_response':");
    expect(source).toContain('profileStatusRef.current?.receiveGuide(connectionId, message)');
    expect(source).toContain('profileMachines={profileStatusMachines}');
    expect(source).toContain('profileStatusMachine={newSessionProfileStatus}');
  });
});
