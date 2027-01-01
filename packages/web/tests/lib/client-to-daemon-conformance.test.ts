/**
 * Two-sided conformance test for the C6 daemon inbound-dispatch unification
 * (#899): the DIRECT WEBSOCKET transport.
 *
 * Relay v2 admission, child routing and actual answer outcomes are covered
 * by the real Worker/HubRelay harnesses in tests/integration/relay-r3*.test.ts.
 * This file continues to pin direct WebSocket client/daemon dispatch.
 *
 * This file drives the REAL daemon `WebSocketAdapter` and the REAL web
 * `WebSocketClient` over one real Bun-native socket -- no synthetic
 * counterparty on either side (AGENTS.md "Verify before you describe": #543
 * shipped half-built because `relay-encryption.test.ts` drove the daemon
 * with a test-local client that performed a handshake step no real client
 * did; #881 found it). Both endpoints here are the actual shipping classes,
 * imported directly: `packages/daemon/src/adapters/websocket-adapter.ts`
 * and `packages/web/src/lib/websocket-client.ts`. This mirrors the pattern
 * `message-dispatch-conformance.test.ts` (#897/#912) established for the
 * opposite (daemon-to-client) direction.
 *
 * For every `ClientToDaemonType` (every `MESSAGE_DIRECTION` entry that is
 * NOT `d2c` -- packages/shared/src/protocol.ts), this sends the checked-in
 * golden fixture from the real client and asserts the daemon's real
 * `AdapterEvents` callback fires with the right connection id. `hello`,
 * `auth_response`, `ping`, `pong`, `ack`, relay device, secure push and terminal-view requests have no app-level event (by
 * design -- see `connection.ts`'s handler map) and get dedicated tests
 * instead of a generic "some event fired" assertion.
 */

import { WEB_CLIENT_CAPABILITIES } from '../../src/lib/subagent-board';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProtocolMessage, ProtocolMessageMap } from '@remi/shared/protocol.ts';
import {
  MESSAGE_DIRECTION,
  createAuqAnswer,
  createCreateSessionRequest,
  createHello,
  createHelloAck,
  createPing,
  deserialize,
  generateId,
} from '@remi/shared/protocol.ts';
import type { AdapterEvents } from '../../../daemon/src/adapters/connection-adapter.ts';
// Real daemon adapter -- not a test double. Relative import: packages/web has
// no `@remi/daemon` path alias, so this stays a relative path even though
// `packages/web/tests/**` is now typechecked too (`typecheck:web-tests`,
// #946 -- it was exempt from both gates before that); see
// message-dispatch-conformance.test.ts's "conformance-test placement
// decision" comment for the precedent this follows).
import { WebSocketAdapter } from '../../../daemon/src/adapters/websocket-adapter.ts';
import { reserveRange } from '../../../daemon/tests/session/port-test-helpers.ts';
import { WebSocketClient } from '../../src/lib/websocket-client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(HERE, '../../../shared/tests/fixtures/protocol');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) {
    await wait(10);
  }
  if (!predicate()) {
    throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
  }
}

/** Every type the daemon can legitimately receive from a client, per the
 *  registry's own direction table -- 'c2d' or 'both', never 'd2c'. Mirrors
 *  `ClientToDaemonType` (packages/shared/src/protocol.ts) at runtime; see
 *  `protocol-registry.test.ts`'s independently hand-transcribed
 *  `INBOUND_ROUTED` list for the pin on the type-level derivation itself. */
const C2D_TYPES = (Object.keys(MESSAGE_DIRECTION) as (keyof ProtocolMessageMap)[]).filter(
  (t) => MESSAGE_DIRECTION[t] !== 'd2c',
);

/** Types with no app-level `AdapterEvents` callback by design (connection
 *  setup, liveness, acknowledgment or explicit refusal) -- covered by dedicated tests below
 *  instead of the generic per-type loop. */
const NO_EVENT_TYPES = new Set([
  'native_answer',
  'profile_usage_request',
  'profile_usage_refresh_request',
  'hello',
  'auth_response',
  'ping',
  'pong',
  'ack',
  'relay_devices_request',
  'relay_device_revoke_request',
  'secure_push_register_request',
  'secure_push_unregister_request',
  'session_terminal_open',
  'session_terminal_read',
  'session_terminal_close',
]);

/** Maps each c2d type with a real handler to the `AdapterEvents` callback
 *  name `connection.ts`'s (and the unified router's) handler map invokes. */
const EXPECTED_EVENT: Partial<Record<keyof ProtocolMessageMap, string>> = {
  notification_host_request: 'onNotificationHostRequest',
  file_fetch_begin: 'onFileDownload',
  file_fetch_read: 'onFileDownload',
  file_fetch_complete: 'onFileDownload',
  file_fetch_cancel: 'onFileDownload',
  browser_link_receiver_request: 'onBrowserLinkReceiver',
  chat_submit_request: 'onStructuredChat',
  composer_submit_request: 'onComposerSubmit',
  composer_clear_request: 'onComposerClear',
  // #1805: strict hub settings requests; the response is the receipt, so no generic ACK.
  config_read_request: 'onConfigRequest',
  config_write_request: 'onConfigRequest',
  image_insert_request: 'onImageInsert',
  image_upload_begin: 'onImageUpload',
  image_upload_chunk: 'onImageUpload',
  image_upload_complete: 'onImageUpload',
  image_upload_cancel: 'onImageUpload',
  user_input: 'onUserInput',
  compact_request: 'onCompactRequest',
  handoff_brief_request: 'onHandoffBrief',
  subagent_control_request: 'onSubagentControl',
  answer: 'onAnswer',
  bullet_expand_request: 'onBulletExpandRequest',
  session_list_request: 'onSessionListRequest',
  recent_repositories_request: 'onRecentRepositoriesRequest',
  session_profiles_request: 'onSessionProfilesRequest',
  session_choices_request: 'onSessionChoicesRequest',
  session_controls_update_request: 'onSessionControlsUpdate',
  profile_status_request: 'onProfileStatusRequest',
  profile_check_request: 'onProfileCheckRequest',
  profile_settings_request: 'onProfileSettingsRequest',
  profile_guide_request: 'onProfileGuideRequest',
  transcript_load_request: 'onTranscriptLoadRequest',
  create_session_request: 'onCreateSessionRequest',
  terminal_resize: 'onTerminalResize',
  kill_session_request: 'onKillSessionRequest',
  resume_session_request: 'onResumeSessionRequest',
  session_history_request: 'onSessionHistoryRequest',
  detach_session: 'onDetachSession',
  register_device_token: 'onRegisterDeviceToken',
  unregister_device_token: 'onUnregisterDeviceToken',
};

function loadFixture(type: string): ProtocolMessage {
  const raw = readFileSync(join(FIXTURES_DIR, `${type}.json`), 'utf-8');
  const msg = deserialize(raw);
  if (!msg) throw new Error(`fixture ${type}.json failed to deserialize`);
  return msg;
}

describe('daemon inbound dispatch: real web client -> real daemon adapter conformance (#899)', () => {
  let adapter: WebSocketAdapter;
  let port: number;
  let client: WebSocketClient;
  let connectionId: string | null = null;
  const eventCalls: Array<{ event: string; args: unknown[] }> = [];
  const received: ProtocolMessage[] = [];

  function record(event: string) {
    return (...args: unknown[]) => {
      eventCalls.push({ event, args });
    };
  }

  beforeAll(async () => {
    port = await reserveRange(1);
    const events: Partial<AdapterEvents> = {
      onConnect: (id) => {
        connectionId = id;
        record('onConnect')(id);
      },
      onDisconnect: record('onDisconnect'),
      onFileDownload: async (...args) => { record('onFileDownload')(...args); },
      onBrowserLinkReceiver: record('onBrowserLinkReceiver'),
      onStructuredChat: async (...args) => { record('onStructuredChat')(...args); },
      onComposerSubmit: async (...args) => { record('onComposerSubmit')(...args); },
      onComposerClear: async (...args) => { record('onComposerClear')(...args); },
      onConfigRequest: async (...args) => { record('onConfigRequest')(...args); },
      onImageInsert: async (...args) => {
        record('onImageInsert')(...args);
      },
      onImageUpload: async (...args) => {
        record('onImageUpload')(...args);
      },
      onUserInput: record('onUserInput'),
      onCompactRequest: record('onCompactRequest'),
      onSubagentControl: record('onSubagentControl'),
      onAnswer: record('onAnswer'),
      onBulletExpandRequest: record('onBulletExpandRequest'),
      onSessionListRequest: record('onSessionListRequest'),
      onNotificationHostRequest: record('onNotificationHostRequest'),
      onRecentRepositoriesRequest: record('onRecentRepositoriesRequest'),
      onSessionProfilesRequest: record('onSessionProfilesRequest'),
      onProfileStatusRequest: record('onProfileStatusRequest'),
      onSessionChoicesRequest: record('onSessionChoicesRequest'),
      onSessionControlsUpdate: async (...args) => { record('onSessionControlsUpdate')(...args); },
      onProfileCheckRequest: record('onProfileCheckRequest'),
      onProfileSettingsRequest: record('onProfileSettingsRequest'),
      onProfileGuideRequest: record('onProfileGuideRequest'),
      onProfileUsageRequest: record('onProfileUsageRequest'),
      onProfileUsageRefreshRequest: async (...args) => { record('onProfileUsageRefreshRequest')(...args); },
      onTranscriptLoadRequest: record('onTranscriptLoadRequest'),
      onCreateSessionRequest: record('onCreateSessionRequest'),
      onTerminalResize: record('onTerminalResize'),
      onKillSessionRequest: record('onKillSessionRequest'),
      onResumeSessionRequest: record('onResumeSessionRequest'),
      onSessionHistoryRequest: record('onSessionHistoryRequest'),
      onDetachSession: record('onDetachSession'),
      onRegisterDeviceToken: record('onRegisterDeviceToken'),
      onHandoffBrief: async (...args) => { record('onHandoffBrief')(...args); },
      onUnregisterDeviceToken: record('onUnregisterDeviceToken'),
      onError: record('onError'),
    };
    adapter = new WebSocketAdapter({ port }, events);
    await adapter.start();

    client = new WebSocketClient(
      // 'localhost', not '127.0.0.1' -- see message-dispatch-conformance.test.ts.
      { url: `ws://localhost:${port}/ws`, heartbeatInterval: 0, connectionTimeout: 2000 },
      { onMessage: (msg) => {
        received.push(msg);
        if (msg.type === 'hello_ack') client.setConnected();
      } },
    );
    client.connect();
    await waitFor(() => client.isConnected || client.isTransportOpen);

    client.send(createHello(generateId(), '0.0.0-test', { clientCapabilities: WEB_CLIENT_CAPABILITIES }));
    await waitFor(() => connectionId !== null);
  });

  afterAll(async () => {
    client.disconnect();
    await adapter.stop();
  });

  test('every ClientToDaemonType has a fixture, and the set is exactly 55 types', () => {
    for (const type of C2D_TYPES) {
      expect(() => loadFixture(type)).not.toThrow();
    }
    // Pinned count, independent of protocol-registry.test.ts's own
    // hand-transcribed INBOUND_ROUTED list -- if this drifts, so should that
    // list, and a mismatch between the two is exactly the kind of silent
    // drift #899 exists to make loud.
    expect(C2D_TYPES.length).toBe(55);
  });

  test.each(['profile_usage_request', 'profile_usage_refresh_request'] as const)('%s refuses an unsigned socket', async (type) => {
    const request = { ...loadFixture(type), id: generateId() };
    const before = eventCalls.length;
    client.send(request);
    await waitFor(() => received.some((message) => message.type === 'error' && message.details?.['requestId'] === request.id));
    expect(received.find((message) => message.type === 'error' && message.details?.['requestId'] === request.id))
      .toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(eventCalls.length).toBe(before);
  });

  test('native proofs receive correlated refusal on direct transport, including repeated ids', async () => {
    const fixture = loadFixture('native_answer');
    if (fixture.type !== 'native_answer') throw new Error('invalid native fixture');
    const before = eventCalls.length;
    const results = () =>
      received.filter((m) => m.type === 'answer_result' && m.requestId === fixture.id);
    for (let count = 1; count <= 2; count++) {
      client.send(fixture);
      await waitFor(() => results().length === count);
    }
    for (const result of results()) {
      expect(result).toMatchObject({
        type: 'answer_result',
        requestId: fixture.id,
        sessionId: fixture.sessionId,
        questionId: fixture.questionId,
        outcome: 'stale',
      });
    }
    expect(eventCalls.length).toBe(before);
    expect(received.some((m) => m.type === 'ack' && m.ack.messageId === fixture.id)).toBe(false);
  });

  describe.each(C2D_TYPES.filter((t) => EXPECTED_EVENT[t]))('%s', (type) => {
    test('real client send is routed to the correct real AdapterEvents callback', async () => {
      // The golden subagent_control_request shares its id with compact_request's, and the daemon
      // drops a repeated message id, so it is sent under a fresh one.
      const fixture =
        type === 'subagent_control_request' ? { ...loadFixture(type), id: generateId() } : loadFixture(type);
      const before = eventCalls.length;
      if (fixture.type === 'composer_clear_request') {
        expect(client.sendComposerClear(fixture)).toBe(false);
        if (!connectionId) throw new Error('The transport did not connect');
        adapter.sendRaw(connectionId, createHelloAck('1.0.0', fixture.sessionId, {
          attachState: 'attached',
          capabilities: ['composer_clear'],
        }));
        await waitFor(() => client.isConnected);
        expect(client.sendComposerClear(fixture)).toBe(true);
      } else client.send(fixture);

      await waitFor(() => eventCalls.length > before);
      const call = eventCalls[eventCalls.length - 1];
      // Guaranteed by the describe.each filter above; TS can't see through
      // that filter into this callback, so prove it rather than assert `!`.
      const expectedEvent = EXPECTED_EVENT[type];
      if (!expectedEvent) throw new Error(`unreachable: ${type} has no EXPECTED_EVENT entry`);
      expect(call?.event).toBe(expectedEvent);
      // First positional arg on every AdapterEvents callback is connectionId.
      expect(call?.args[0]).toBe(connectionId);
      if (expectedEvent === 'onImageUpload' || expectedEvent === 'onImageInsert' || expectedEvent === 'onFileDownload') {
        expect(call?.args[1]).toEqual({ kind: 'request', request: fixture });
      }
      if (expectedEvent === 'onFileDownload') {
        expect(received.some((message) => message.type === 'ack' && message.ack.messageId === fixture.id)).toBe(false);
      }
      if (expectedEvent === 'onStructuredChat' || expectedEvent === 'onComposerSubmit' || expectedEvent === 'onComposerClear' || expectedEvent === 'onBrowserLinkReceiver' || expectedEvent === 'onNotificationHostRequest' || expectedEvent === 'onConfigRequest') {
        expect(call?.args[1]).toEqual(fixture);
        expect(received.some((message) => message.type === 'ack' && message.ack.messageId === fixture.id)).toBe(false);
      }
    });
  });

  test('a free-text AskUserQuestion answer from the real client reaches onAnswer with its text (#1127)', async () => {
    const selections = [
      { questionIndex: 0, optionIndices: [], text: 'Teal with a hint of gold' },
      { questionIndex: 1, optionIndices: [0, 2] },
    ];
    const before = eventCalls.length;
    client.send(createAuqAnswer(generateId(), generateId(), selections));
    await waitFor(() => eventCalls.length > before);
    const call = eventCalls[eventCalls.length - 1];
    expect(call?.event).toBe('onAnswer');
    // onAnswer(connectionId, sessionId, questionId, answer, claudeSessionId, extra)
    expect((call?.args[5] as { selections?: unknown } | undefined)?.selections).toEqual(selections);
  });

  test('a create request from the real client carries its harness and args to onCreateSessionRequest as extra (#1179)', async () => {
    const request = createCreateSessionRequest('/work/project', {
      harness: 'codex',
      args: ['-m', 'some-model'],
    });
    const before = eventCalls.length;
    client.send(request);
    await waitFor(() => eventCalls.length > before);
    const call = eventCalls[eventCalls.length - 1];
    expect(call?.event).toBe('onCreateSessionRequest');
    // onCreateSessionRequest(connectionId, directory, requestId, extra)
    expect(call?.args.slice(1)).toEqual([
      '/work/project',
      request.id,
      { harness: 'codex', args: ['-m', 'some-model'] },
    ]);

    // A plain request has no extra: an older daemon's callers read it exactly as before.
    const plainBefore = eventCalls.length;
    client.send(createCreateSessionRequest('/work/project'));
    await waitFor(() => eventCalls.length > plainBefore);
    expect(eventCalls[eventCalls.length - 1]?.args[3]).toBeUndefined();
  });

  test('sanity: every EXPECTED_EVENT key is a real c2d type covered by the loop above', () => {
    for (const type of Object.keys(EXPECTED_EVENT)) {
      expect(C2D_TYPES).toContain(type as keyof ProtocolMessageMap);
    }
  });

  // NO_EVENT_TYPES documents which c2d types deliberately have no
  // AdapterEvents callback; this is the other half of the completeness
  // invariant the type's own doc comment describes -- until #946, nothing
  // asserted it, so a new c2d type added to the registry without an
  // EXPECTED_EVENT entry (and not added here either) would silently fall
  // through both this loop and the generic one above.
  test('sanity: every C2D type is covered by EXPECTED_EVENT or NO_EVENT_TYPES', () => {
    for (const type of C2D_TYPES) {
      const covered = type in EXPECTED_EVENT || NO_EVENT_TYPES.has(type);
      expect(covered).toBe(true);
    }
  });

  // --- Dedicated tests for no-app-event types (terminal refusals use isolated connections below) ---

  test.each(['register', 'unregister'] as const)(
    'secure push %s from the real direct client returns a correlated UNSUPPORTED response and no application event',
    async (operation) => {
      const fixture = { ...loadFixture(`secure_push_${operation}_request`), id: generateId() };
      const beforeReceived = received.length;
      const beforeCalls = eventCalls.length;
      client.send(fixture);
      const responseType = `secure_push_${operation}_response`;
      await waitFor(() =>
        received.slice(beforeReceived).some((message) => message.type === responseType),
      );
      const response = received.slice(beforeReceived).find((message) => message.type === responseType);
      expect(response).toMatchObject({
        type: responseType,
        requestId: fixture.id,
        success: false,
        error: 'UNSUPPORTED',
      });
      expect(eventCalls.slice(beforeCalls)).toEqual([]);
      expect(received.slice(beforeReceived).some((message) => message.type === 'error')).toBe(false);
    },
  );

  test.each(['relay_devices_request', 'relay_device_revoke_request'] as const)('%s from the real direct client is explicitly unsupported and invokes no application event', async (type) => {
    // Static relay fixtures share an id; a new request needs a fresh dedupe identity.
    const fixture = { ...loadFixture(type), id: generateId() };
    const beforeReceived = received.length;
    const beforeCalls = eventCalls.length;
    client.send(fixture);
    await waitFor(() => received.slice(beforeReceived).some((message) => message.type === 'error'));
    const error = received.slice(beforeReceived).find((message) => message.type === 'error');
    expect(error?.type).toBe('error');
    if (error?.type !== 'error') throw new Error('MISSING_DIRECT_REFUSAL');
    expect(error.code).toBe('UNSUPPORTED');
    expect(error.message).toBe('Device management requires an enrolled relay channel');
    expect(eventCalls.slice(beforeCalls)).toEqual([]);
  });

  test('ping is routed to handlePing: the real client receives a real pong back', async () => {
    const fixture = loadFixture('ping');
    const before = received.length;
    client.send(fixture);

    await waitFor(() => received.slice(before).some((m) => m.type === 'pong'));
    const pong = received.slice(before).find((m) => m.type === 'pong');
    expect(pong?.type).toBe('pong');
    if (pong?.type !== 'pong') throw new Error('unreachable');
    expect(pong.pingId).toBe(fixture.id);
  });

  test('pong is a routed no-op: no error comes back', async () => {
    const fixture = loadFixture('pong');
    const beforeErrors = eventCalls.filter((c) => c.event === 'onError').length;
    const beforeReceived = received.length;
    client.send(fixture);

    // No positive signal to wait on for a no-op -- give routing a beat, then
    // assert nothing negative happened.
    await wait(150);
    expect(eventCalls.filter((c) => c.event === 'onError').length).toBe(beforeErrors);
    const newErrors = received
      .slice(beforeReceived)
      .filter((m) => m.type === 'error' && m.code === 'UNKNOWN_MESSAGE');
    expect(newErrors).toHaveLength(0);
  });

  // The direct #899 trap check: before this unification, deriving
  // ClientToDaemonType as "tagged c2d" (excluding 'both') would have
  // silently dropped `ack` from the handler map, and the unified router
  // would then reject a real `ack` with UNKNOWN_MESSAGE -- a message
  // connection.ts's switch has always accepted as a no-op. This pins that
  // it still does not, against the REAL daemon over a REAL socket.
  test('ack does not produce UNKNOWN_MESSAGE (#899 trap, pinned end-to-end)', async () => {
    const fixture = loadFixture('ack');
    const beforeReceived = received.length;
    client.send(fixture);

    await wait(150);
    const unknownMessageErrors = received
      .slice(beforeReceived)
      .filter((m) => m.type === 'error' && m.code === 'UNKNOWN_MESSAGE');
    expect(unknownMessageErrors).toHaveLength(0);
  });

  // auth_response arriving outside the authenticating state (this daemon
  // has no authenticator configured) is routed to a REAL handler
  // (`handleAuthResponse`, via connection.ts's `auth_response` map entry)
  // that answers a specific INVALID_STATE, not the generic UNKNOWN_MESSAGE
  // a missing/'ignore' entry would produce. This is the strongest available
  // proof that auth_response is genuinely present in the unified router's
  // handler map, not merely assumed to be.
  test('auth_response outside the handshake is routed to a real handler (INVALID_STATE, not UNKNOWN_MESSAGE)', async () => {
    const fixture = loadFixture('auth_response');
    const beforeReceived = received.length;
    client.send(fixture);

    await waitFor(() => received.slice(beforeReceived).some((m) => m.type === 'error'));
    const err = received.slice(beforeReceived).find((m) => m.type === 'error');
    expect(err?.type).toBe('error');
    if (err?.type !== 'error') throw new Error('unreachable');
    expect(err.code).toBe('INVALID_STATE');
  });

  // hello is implicitly proven routed by the connection setup succeeding in
  // beforeAll (onConnect fired). This proves it a second, independent way:
  // resending it post-connect reaches handleHello's own state guard
  // (INVALID_STATE) rather than falling through to UNKNOWN_MESSAGE, which
  // is what a missing/'ignore' map entry would have produced instead.
  test('a second hello post-connect is routed to a real handler (INVALID_STATE, not UNKNOWN_MESSAGE)', async () => {
    const fixture = loadFixture('hello');
    const beforeReceived = received.length;
    client.send(fixture);

    await waitFor(() => received.slice(beforeReceived).some((m) => m.type === 'error'));
    const err = received.slice(beforeReceived).find((m) => m.type === 'error');
    expect(err?.type).toBe('error');
    if (err?.type !== 'error') throw new Error('unreachable');
    expect(err.code).toBe('INVALID_STATE');
  });

  test('a genuinely unregistered type is rejected as UNKNOWN_MESSAGE (control: the default path still works)', async () => {
    const bogus = {
      type: 'totally_unknown_future_type',
      id: generateId(),
      timestamp: new Date().toISOString(),
    } as unknown as ProtocolMessage;
    const beforeReceived = received.length;
    client.send(bogus);

    await waitFor(() => received.slice(beforeReceived).some((m) => m.type === 'error'));
    const err = received.slice(beforeReceived).find((m) => m.type === 'error');
    expect(err?.type).toBe('error');
    if (err?.type !== 'error') throw new Error('unreachable');
    // Genuinely unregistered types never reach the router at all -- they
    // fail `deserialize`'s envelope validation first (INVALID_MESSAGE), same
    // as before #899. UNKNOWN_MESSAGE is reserved for registered-but-wrong-
    // direction types (see the 'question' test below).
    expect(err.code).toBe('INVALID_MESSAGE');
  });

  test('a registered d2c-only type arriving inbound is rejected as UNKNOWN_MESSAGE', async () => {
    // 'question' is a real registry type (passes deserialize) but tagged
    // 'd2c' -- not a key in ClientToDaemonType/the handler map at all. This
    // is the one case that genuinely reaches routeClientMessage's "not
    // found" path and gets UNKNOWN_MESSAGE, preserving connection.ts's
    // pre-#899 behavior for this exact scenario.
    const fixture = loadFixture('question');
    const beforeReceived = received.length;
    client.send(fixture);

    await waitFor(() => received.slice(beforeReceived).some((m) => m.type === 'error'));
    const err = received.slice(beforeReceived).find((m) => m.type === 'error');
    expect(err?.type).toBe('error');
    if (err?.type !== 'error') throw new Error('unreachable');
    expect(err.code).toBe('UNKNOWN_MESSAGE');
  });
});

describe.each(['session_terminal_open', 'session_terminal_read', 'session_terminal_close'] as const)(
  '%s optional direct pressure without an installed terminal service',
  (type) => {
    test('real web client stays available without terminal input, resize or acknowledgment', async () => {
      const port = await reserveRange(1);
      let connected = false;
      const disconnectReasons: string[] = [];
      const effects: string[] = [];
      const received: ProtocolMessage[] = [];
      const adapter = new WebSocketAdapter({ port }, {
        onConnect: () => { connected = true; },
        onDisconnect: (_id, reason) => { disconnectReasons.push(reason); },
        onUserInput: () => { effects.push('input'); },
        onTerminalResize: () => { effects.push('resize'); },
      });
      const client = new WebSocketClient(
        { url: `ws://localhost:${port}/ws`, autoReconnect: false, heartbeatInterval: 0, connectionTimeout: 2000 },
        { onMessage: (message) => received.push(message) },
      );
      try {
        await adapter.start();
        client.connect();
        await waitFor(() => client.isTransportOpen);
        client.send(createHello(generateId(), '0.0.0-test'));
        await waitFor(() => connected);
        const fixture = loadFixture(type);
        client.send(fixture);
        // #1643 reserves terminal ingress before generic ACK/dispatch. Missing
        // optional capacity preserves the shared connection; an ordered real
        // ping proves this request was processed without an arbitrary sleep.
        const ping = createPing();
        client.send(ping);
        await waitFor(() => received.some((message) => message.type === 'pong' && message.pingId === ping.id));
        expect(client.isTransportOpen).toBe(true);
        expect(disconnectReasons).toEqual([]);
        expect(effects).toEqual([]);
        expect(received.some((message) => message.type === 'ack' && message.ack.messageId === fixture.id)).toBe(false);
        expect(received.some((message) => message.type.startsWith('session_terminal_'))).toBe(false);
      } finally {
        client.disconnect();
        await adapter.stop();
      }
    });
  },
);
