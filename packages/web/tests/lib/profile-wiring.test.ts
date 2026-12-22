import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHelloAck, generateId, hubSupport, now } from '@remi/shared';
import type {
  HelloAckMessage,
  ProtocolMessage,
  SessionProfilesResponseMessage,
} from '@remi/shared/protocol.ts';
import {
  applyRelayHelloAck,
  clearRelaySessionState,
  type RelayChatContext,
} from '../../src/hooks/useConnectionManager';
import { sendNewSessionRequest, sendSessionProfilesRequest } from '../../src/lib/profile-requests';
import {
  canStartCreate,
  createInitialProfileSheetState,
  profileSheetReducer,
  runProfileCreateIfAllowed,
} from '../../src/lib/profile-sheet-state';
import type { ProfileSheetState } from '../../src/lib/profile-sheet-state';
import { applyHelloAckSession, discoveredSessions } from '../../src/lib/session-list-state';
import type { ConnectionId } from '../../src/types';
import type { DiscoverableSession } from '@remi/shared/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_SOURCE = readFileSync(join(HERE, '../../src/App.tsx'), 'utf-8');
const PROTOCOL_SOURCE = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
const PROFILE_SOURCE = readFileSync(new URL('../../src/hooks/useProfilePanelState.ts', import.meta.url), 'utf8');
const LIFECYCLE_SOURCE = readFileSync(new URL('../../src/hooks/useSessionLifecycleActions.ts', import.meta.url), 'utf8');
const HOOK_SOURCE = readFileSync(join(HERE, '../../src/hooks/useConnectionManager.ts'), 'utf-8');

function caseBlock(type: string): string {
  const start = PROTOCOL_SOURCE.indexOf(`      case '${type}': {`);
  if (start === -1) throw new Error(`no case for ${type}`);
  const next = PROTOCOL_SOURCE.indexOf('\n      case ', start + 1);
  return PROTOCOL_SOURCE.slice(start, next === -1 ? undefined : next);
}

function readyProfileState(): ProfileSheetState {
  const requestId = generateId();
  const response: SessionProfilesResponseMessage = {
    type: 'session_profiles_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    profiles: [
      { id: 'default', label: 'Default sign-in', harnesses: ['claude'] },
      { id: 'work', label: 'Work', harnesses: ['claude'] },
      { id: 'codex-only', label: 'Codex only', harnesses: ['codex'] },
    ],
    default: { id: 'work', source: 'folder' },
  };
  const selected = profileSheetReducer(createInitialProfileSheetState(true), {
    type: 'directory-selected',
    directory: '/tmp/project',
  });
  const loading = profileSheetReducer(selected, {
    type: 'lookup-started',
    directory: '/tmp/project',
    requestId,
    connectionId: 'host:19200',
  });
  return profileSheetReducer(loading, { type: 'lookup-response', response });
}

describe('App profile wiring', () => {
  test('copies the profile from hello_ack and session_list_response', () => {
    // The handlers apply the shared updates, which copy the profile (lib/session-list-state).
    expect(caseBlock('hello_ack')).toContain('applyHelloAckSession(prev, {');
    expect(caseBlock('session_list_response')).toContain('discoveredSessions(message.sessions, {');
    expect(caseBlock('session_list_response')).toContain('mergeSessionList(prev, {');
    const profile = { id: 'work', label: 'Work' } as const;
    const connectionId = 'host:19200' as ConnectionId;
    const [acked] = applyHelloAckSession([], {
      connectionId, sessionId: 's1', relayConnection: false, claudeSessionId: undefined,
      transcriptPath: undefined, profileDisplay: 'card', message: { profile },
    });
    expect(acked?.profile).toEqual(profile);
    const [listed] = discoveredSessions([{
      sessionId: 's2', projectPath: '/p', status: 'idle', lastActivity: now(), source: 'daemon', profile,
    } as DiscoverableSession], { connectionId, activeSessionId: null, helloAckSessionId: null, profileDisplay: 'card' });
    expect(listed?.profile).toEqual(profile);
  });

  test('the hook routes both profile requests through the gated senders', () => {
    expect(HOOK_SOURCE).toContain('sendSessionProfilesRequest(');
    expect(HOOK_SOURCE).toContain('sendNewSessionRequest(');
  });

  test('App drops per-connection profile evidence when a connection is removed', () => {
        expect(APP_SOURCE).toContain('useProtocolMessageHandler(');
    expect(APP_SOURCE).toContain('useProfilePanelState(');
    expect(APP_SOURCE).toContain('useSessionLifecycleActions(');
    expect(PROFILE_SOURCE).toContain('removeProfileConnectionState(');
    expect(PROFILE_SOURCE).toContain('profileSharingRef.current.keys()');
    expect(PROFILE_SOURCE).toContain("profileSheetState.lookup.status === 'ready'");
  });

  test('a profile lookup without session_profiles emits no frame', () => {
    const frames: ProtocolMessage[] = [];
    const requestId = sendSessionProfilesRequest(
      { protocolVersion: 1, capabilities: [] },
      (frame) => {
        frames.push(frame);
        return true;
      },
      '/tmp/project',
    );
    expect(requestId).toBeNull();
    expect(frames).toEqual([]);
  });

  test('a profile lookup with session_profiles sends the selected directory', () => {
    const frames: ProtocolMessage[] = [];
    const requestId = sendSessionProfilesRequest(
      { protocolVersion: 1, capabilities: ['session_profiles'] },
      (frame) => {
        frames.push(frame);
        return true;
      },
      '/tmp/project',
    );
    expect(requestId).toBe(frames[0]?.id);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'session_profiles_request', directory: '/tmp/project' });
  });

  test('requestNewSession includes profile and Claude harness only with the capability', () => {
    const frames: ProtocolMessage[] = [];
    const send = (frame: ProtocolMessage) => {
      frames.push(frame);
      return true;
    };
    sendNewSessionRequest({ protocolVersion: 1, capabilities: [] }, send, '/tmp/project', {
      profile: 'work',
    });
    expect(frames[0]).toMatchObject({ type: 'create_session_request', directory: '/tmp/project' });
    expect(frames[0]).not.toHaveProperty('profile');
    expect(frames[0]).not.toHaveProperty('harness');

    frames.length = 0;
    sendNewSessionRequest(
      { protocolVersion: 1, capabilities: ['session_profiles'] },
      send,
      '/tmp/project',
      { profile: 'work' },
    );
    expect(frames[0]).toMatchObject({
      type: 'create_session_request',
      directory: '/tmp/project',
      harness: 'claude',
      profile: 'work',
    });
  });

  test('sendNewSessionRequest sends harness agy with and without profiles enabled', () => {
    const frames: ProtocolMessage[] = [];
    const send = (frame: ProtocolMessage) => {
      frames.push(frame);
      return true;
    };
    sendNewSessionRequest(
      { protocolVersion: 1, capabilities: ['session_profiles'] },
      send,
      '/tmp/project',
      { profile: 'default', harness: 'agy' },
    );
    expect(frames[0]).toMatchObject({
      type: 'create_session_request',
      directory: '/tmp/project',
      harness: 'agy',
      profile: 'default',
    });

    frames.length = 0;
    sendNewSessionRequest({ protocolVersion: 1, capabilities: [] }, send, '/tmp/project', {
      profile: 'default',
      harness: 'agy',
    });
    expect(frames[0]).toMatchObject({
      type: 'create_session_request',
      directory: '/tmp/project',
      harness: 'agy',
    });
    expect(frames[0]).not.toHaveProperty('profile');
  });

  test('App wires hello_ack.harnesses and selectedHarness into NewSessionModal', () => {
    expect(caseBlock('hello_ack')).toContain('message.harnesses');
    expect(APP_SOURCE).toContain('harnesses={newSessionHarnesses}');
    expect(APP_SOURCE).toContain('selectedHarness={profileSheetState.selectedHarness}');
  });

  test('the App validates a profile create before calling requestNewSession', () => {
    const start = LIFECYCLE_SOURCE.slice(
      LIFECYCLE_SOURCE.indexOf('const handleStartSessionInDir = useCallback('),
      LIFECYCLE_SOURCE.indexOf('// Surface a system message in a specific session', LIFECYCLE_SOURCE.indexOf('const handleStartSessionInDir = useCallback(')),
    );
    expect(start).toContain('runProfileCreateIfAllowed(');
    expect(start).toContain("type: 'create-start-rejected'");
    expect(start.indexOf('runProfileCreateIfAllowed(')).toBeLessThan(
      start.indexOf('requestNewSession('),
    );
  });

  test('the create helper accepts only a ready selected profile', () => {
    const state = readyProfileState();
    expect(canStartCreate(state, '/tmp/project', 'work')).toBe(true);
    expect(canStartCreate(state, '/tmp/project', 'codex-only')).toBe(false);
    expect(canStartCreate(state, '/tmp/other-project', 'work')).toBe(false);
  });

  test('an invalid profile create does not call the request sender', () => {
    const state = readyProfileState();
    const frames: ProtocolMessage[] = [];
    const result = runProfileCreateIfAllowed(state, '/tmp/project', 'codex-only', () =>
      sendNewSessionRequest(
        { protocolVersion: 1, capabilities: ['session_profiles'] },
        (frame) => {
          frames.push(frame);
          return true;
        },
        '/tmp/project',
        { profile: 'codex-only' },
      ),
    );
    expect(result).toEqual({ allowed: false });
    expect(frames).toEqual([]);
  });

  test('canStartCreate authorizes agy with default profile when selectedHarness is agy', () => {
    const requestId = generateId();
    const response: SessionProfilesResponseMessage = {
      type: 'session_profiles_response',
      id: generateId(),
      timestamp: now(),
      requestId,
      profiles: [
        { id: 'default', label: 'Default sign-in', harnesses: ['claude', 'codex', 'agy'] },
        { id: 'work', label: 'Work', harnesses: ['claude'] },
      ],
      default: { id: 'default', source: 'built_in' },
    };
    let state = profileSheetReducer(createInitialProfileSheetState(true, 'agy'), {
      type: 'directory-selected',
      directory: '/tmp/project',
    });
    state = profileSheetReducer(state, {
      type: 'lookup-started',
      directory: '/tmp/project',
      requestId,
      connectionId: 'host:19200',
    });
    state = profileSheetReducer(state, { type: 'lookup-response', response });
    expect(state.selectedProfile).toBe('default');
    expect(canStartCreate(state, '/tmp/project', 'default', 'agy')).toBe(true);
    expect(canStartCreate(state, '/tmp/project', 'work', 'agy')).toBe(false);
  });

  test('relay hello_ack populates mc.capabilities and mc.protocolVersion on machine ack and clears on disconnect', () => {
    const mc = {
      capabilities: undefined as readonly string[] | undefined,
      protocolVersion: undefined as unknown,
      sessionAttachments: new Map<string, 'attached' | 'queued'>(),
      relayChatSessions: new Map<string, RelayChatContext>(),
    };

    const machineAck: HelloAckMessage = createHelloAck('1.0.0', null, {
      capabilities: ['session_profiles', 'workspaces'],
      harnesses: ['claude', 'agy'],
    });
    applyRelayHelloAck(mc, machineAck);
    expect(mc.capabilities).toEqual(['session_profiles', 'workspaces']);
    expect(mc.protocolVersion).toBe(machineAck.protocolVersion);
    expect(hubSupport(mc, ['session_profiles']).supported).toBe(true);

    const frames: ProtocolMessage[] = [];
    const send = (frame: ProtocolMessage) => {
      frames.push(frame);
      return true;
    };
    expect(sendSessionProfilesRequest(mc, send, '/tmp/project')).not.toBeNull();
    expect(
      sendNewSessionRequest(mc, send, '/tmp/project', { profile: 'default', harness: 'agy' }),
    ).not.toBeNull();
    expect(frames.map((frame) => frame.type)).toEqual([
      'session_profiles_request',
      'create_session_request',
    ]);
    expect(frames[1]).toMatchObject({ harness: 'agy', profile: 'default' });

    // A child session hello_ack updates relayChatSessions without overwriting machine capabilities.
    const childId = generateId();
    const childAck: HelloAckMessage = createHelloAck('1.0.0', childId, {
      attachState: 'attached',
      binding: {
        identity: { harness: 'agy', harnessSessionId: generateId() },
        transcriptPath: null,
      },
      capabilities: ['structured_chat'],
    });
    applyRelayHelloAck(mc, childAck);
    expect(mc.capabilities).toEqual(['session_profiles', 'workspaces']);
    expect(mc.protocolVersion).toBe(machineAck.protocolVersion);
    expect(mc.sessionAttachments.get(childId)).toBe('attached');
    expect(mc.relayChatSessions.get(childId)?.capabilities).toEqual(['structured_chat']);

    // Non-connected relay state / close clears capabilities and protocolVersion cleanly.
    clearRelaySessionState(mc);
    expect(mc.capabilities).toBeUndefined();
    expect(mc.protocolVersion).toBeUndefined();
    expect(mc.relayChatSessions.size).toBe(0);
    expect(mc.sessionAttachments.size).toBe(0);
    expect(hubSupport(mc, ['session_profiles']).supported).toBe(false);

    expect(HOOK_SOURCE).toContain('applyRelayHelloAck(mc, message)');
    expect(HOOK_SOURCE).toContain('clearRelaySessionState(mc)');
  });
});
