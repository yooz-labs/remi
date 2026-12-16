/**
 * The Board's delegated-worker wire (M2): additive and optional fields on `hello_ack`, session
 * rows and `transcript_content`, and four strictly validated messages, all under protocol version 1.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MESSAGE_DIRECTION,
  PROTOCOL_CAPABILITIES,
  PROTOCOL_VERSION,
  SUBAGENT_BOARD_CAPABILITY,
  createHelloAck,
  createSubagentAttention,
  createSubagentControlRequest,
  createSubagentControlResult,
  createSubagentSessionState,
  deserialize,
  isValidMessage,
} from '../src/index.ts';
import type { UUID } from '../src/index.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'protocol');
const SESSION = '11111111-1111-4111-8111-111111111111' as UUID;
const PARENT = '22222222-2222-4222-8222-222222222222' as UUID;
const load = (name: string) => deserialize(readFileSync(join(FIXTURES, `${name}.json`), 'utf-8'));

describe('subagent_board capability', () => {
  test('is documented and keeps protocol version 1', () => {
    expect(SUBAGENT_BOARD_CAPABILITY).toBe('subagent_board');
    expect(PROTOCOL_CAPABILITIES['subagent_board']).toBeDefined();
    expect(PROTOCOL_VERSION).toBe(1);
  });

  test('registers the four messages with their directions', () => {
    expect(MESSAGE_DIRECTION.subagent_session_state).toBe('d2c');
    expect(MESSAGE_DIRECTION.subagent_control_request).toBe('c2d');
    expect(MESSAGE_DIRECTION.subagent_control_result).toBe('d2c');
    expect(MESSAGE_DIRECTION.subagent_attention).toBe('d2c');
  });
});

describe('hello_ack parent and latch', () => {
  test('carries both for an ack that names a session, never for a session-less ack', () => {
    const ack = createHelloAck('1.0.0', SESSION, { parentSessionId: PARENT, humanActive: false });
    expect(ack.parentSessionId).toBe(PARENT);
    expect(ack.humanActive).toBe(false);
    const hub = createHelloAck('1.0.0', null, { parentSessionId: PARENT, humanActive: true });
    expect('parentSessionId' in hub).toBe(false);
    expect('humanActive' in hub).toBe(false);
  });

  test('keeps the legacy shape when both are absent', () => {
    const ack = createHelloAck('1.0.0', SESSION);
    expect('parentSessionId' in ack).toBe(false);
    expect('humanActive' in ack).toBe(false);
  });
});

describe('validators', () => {
  test('a state with both fields omitted is valid (it clears the delegation)', () => {
    const cleared = createSubagentSessionState(SESSION, {});
    expect(isValidMessage(cleared)).toBe(true);
    expect(Object.keys(cleared).sort()).toEqual(['id', 'sessionId', 'timestamp', 'type']);
  });

  test('a state with a non-boolean latch or empty parent is refused', () => {
    const state = createSubagentSessionState(SESSION, {
      parentSessionId: PARENT,
      humanActive: true,
    });
    expect(isValidMessage(state)).toBe(true);
    expect(isValidMessage({ ...state, humanActive: 'yes' })).toBe(false);
    expect(isValidMessage({ ...state, parentSessionId: '' })).toBe(false);
    expect(isValidMessage({ ...state, sessionId: 'x'.repeat(129) })).toBe(false);
  });

  test('a control request names a known action', () => {
    const request = createSubagentControlRequest(SESSION, 'hand_back');
    expect(isValidMessage(request)).toBe(true);
    expect(isValidMessage({ ...request, action: 'answer' })).toBe(false);
    expect(isValidMessage({ ...request, action: undefined })).toBe(false);
    expect(isValidMessage({ ...request, sessionId: 7 })).toBe(false);
  });

  test('a control result names a known outcome and an optional boolean latch', () => {
    const result = createSubagentControlResult(SESSION, SESSION, 'uncertain');
    expect(isValidMessage(result)).toBe(true);
    expect('humanActive' in result).toBe(false);
    expect(isValidMessage({ ...result, outcome: 'accepted' })).toBe(false);
    expect(isValidMessage({ ...result, humanActive: 1 })).toBe(false);
    expect(isValidMessage({ ...result, requestId: '' })).toBe(false);
  });

  test('an attention names parent, worker, event and a known reason', () => {
    const event = createSubagentAttention(PARENT, SESSION, 'permission:q1', 'permission');
    expect(isValidMessage(event)).toBe(true);
    expect(isValidMessage({ ...event, reason: 'turn' })).toBe(false);
    expect(isValidMessage({ ...event, eventId: '' })).toBe(false);
    expect(isValidMessage({ ...event, parentSessionId: undefined })).toBe(false);
  });

  test('transcript_content takes only agent or human as sender', () => {
    const row = load('transcript_content_agent');
    expect(row?.type).toBe('transcript_content');
    expect(isValidMessage({ ...row, sender: 'parent' })).toBe(false);
    expect(isValidMessage({ ...row, sender: 'human' })).toBe(true);
    const { sender: _sender, ...legacy } = row as unknown as Record<string, unknown>;
    expect(isValidMessage(legacy)).toBe(true);
  });
});

describe('golden fixtures', () => {
  test('the list fixture holds a visible parent, a hidden parent and an ordinary session', () => {
    const list = load('session_list_response_subagent');
    if (list?.type !== 'session_list_response') throw new Error('wrong type');
    expect(list.sessions.map((s) => s.parentSessionId)).toEqual([
      undefined,
      'fixture-parent-session-id',
      undefined,
      undefined,
    ]);
    expect(list.sessions.map((s) => s.humanActive)).toEqual([undefined, false, true, undefined]);
  });

  test('the ack fixture decodes the parent and latch', () => {
    const ack = load('hello_ack_subagent');
    if (ack?.type !== 'hello_ack') throw new Error('wrong type');
    expect(ack.parentSessionId).toBe('fixture-parent-session-id');
    expect(ack.humanActive).toBe(true);
  });

  test('the cleared state and the refused result decode', () => {
    const cleared = load('subagent_session_state_cleared');
    expect(cleared?.type).toBe('subagent_session_state');
    const refused = load('subagent_control_result_refused');
    if (refused?.type !== 'subagent_control_result') throw new Error('wrong type');
    expect(refused.outcome).toBe('refused');
    expect(refused.humanActive).toBeUndefined();
  });

  test('the agent transcript row keeps role user and the agent sender', () => {
    const row = load('transcript_content_agent');
    if (row?.type !== 'transcript_content') throw new Error('wrong type');
    expect(row.role).toBe('user');
    expect(row.sender).toBe('agent');
  });
});
