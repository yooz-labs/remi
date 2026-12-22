/**
 * `App.tsx` copies the daemon's harness onto the session it shows (#1179): from
 * a `hello_ack` (an existing session's patch and a new session's entry) and from
 * each `session_list_response` entry. The handlers apply the updates in
 * `lib/session-list-state` (#1881 P2): a source pin checks each handler calls
 * them, and the updates themselves run on real messages.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { HarnessId } from '@remi/shared';
import type { DiscoverableSession } from '@remi/shared/types.ts';
import { applyHelloAckSession, discoveredSessions } from '../../src/lib/session-list-state';
import type { ConnectionId, UISession } from '../../src/types';

const SOURCE = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
const APP_SOURCE = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');

/** The text of one `case '<type>': {` block, up to the next `case` at the same indent. */
function caseBlock(type: string): string {
  const start = SOURCE.indexOf(`      case '${type}': {`);
  if (start === -1) throw new Error(`no case for ${type}`);
  const next = SOURCE.indexOf('\n      case ', start + 1);
  return SOURCE.slice(start, next === -1 ? undefined : next);
}

const CONN = 'host:18765' as ConnectionId;
const listed = (harness: HarnessId): DiscoverableSession =>
  ({ sessionId: 's1', projectPath: '/p', status: 'idle', lastActivity: '2026-12-15T00:00:00.000Z',
    source: 'daemon', harness }) as DiscoverableSession;
const ack = (prev: UISession[], harness: HarnessId): UISession[] =>
  applyHelloAckSession(prev, {
    connectionId: CONN, sessionId: 's1', relayConnection: false, claudeSessionId: undefined,
    transcriptPath: undefined, profileDisplay: undefined, message: { harness },
  });

describe('App.tsx copies the harness onto the sessions it shows (#1179)', () => {
  test('App installs the harness dispatcher', () => {
    expect(APP_SOURCE).toContain('useProtocolMessageHandler(');
  });

  test('hello_ack: onto an existing session and onto a new one', () => {
    expect(caseBlock('hello_ack')).toContain('applyHelloAckSession(prev, {');
    const created = ack([], 'codex');
    expect(created.map((s) => s.harness)).toEqual(['codex']);
    expect(ack(created, 'claude').map((s) => s.harness)).toEqual(['claude']);
  });

  test('session_list_response: onto every listed session', () => {
    expect(caseBlock('session_list_response')).toContain('discoveredSessions(message.sessions, {');
    const discovered = discoveredSessions([listed('codex'), { ...listed('agy'), sessionId: 's2' }], {
      connectionId: CONN, activeSessionId: null, helloAckSessionId: null, profileDisplay: undefined,
    });
    expect(discovered.map((s) => s.harness).sort()).toEqual(['agy', 'codex']);
  });
});
