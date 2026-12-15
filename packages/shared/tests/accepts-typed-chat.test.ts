/**
 * The static chat-writer flag on the wire (#1881 P2): additive and optional on `hello_ack` and on
 * session-list entries. An ack names it only for a session, never on a session-less hub ack.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION, createHelloAck, deserialize } from '../src/index.ts';
import type { UUID } from '../src/index.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'protocol');
const SESSION = '11111111-1111-4111-8111-111111111111' as UUID;

describe('createHelloAck acceptsTypedChat', () => {
  test('carries false and true for an ack that names a session', () => {
    expect(createHelloAck('1.0.0', SESSION, { acceptsTypedChat: false }).acceptsTypedChat).toBe(
      false,
    );
    expect(createHelloAck('1.0.0', SESSION, { acceptsTypedChat: true }).acceptsTypedChat).toBe(
      true,
    );
  });

  test('omits the field when unknown, and on a session-less ack', () => {
    expect('acceptsTypedChat' in createHelloAck('1.0.0', SESSION)).toBe(false);
    expect('acceptsTypedChat' in createHelloAck('1.0.0', null, { acceptsTypedChat: false })).toBe(
      false,
    );
  });

  test('does not change the protocol version (additive, ADR 0035)', () => {
    expect(createHelloAck('1.0.0', SESSION, { acceptsTypedChat: false }).protocolVersion).toBe(
      PROTOCOL_VERSION,
    );
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe('golden fixtures', () => {
  const load = (name: string) => deserialize(readFileSync(join(FIXTURES, `${name}.json`), 'utf-8'));

  test('the ack fixture decodes with acceptsTypedChat false', () => {
    const ack = load('hello_ack_accepts_typed_chat');
    expect(ack?.type).toBe('hello_ack');
    if (ack?.type !== 'hello_ack') return;
    expect(ack.acceptsTypedChat).toBe(false);
    expect(ack.harness).toBe('agy');
  });

  test('the list fixture holds false, true and absent', () => {
    const list = load('session_list_response_accepts_typed_chat');
    expect(list?.type).toBe('session_list_response');
    if (list?.type !== 'session_list_response') return;
    expect(list.sessions.map((s) => s.acceptsTypedChat)).toEqual([false, true, undefined]);
    expect(list.sessions.map((s) => 'acceptsTypedChat' in s)).toEqual([true, true, false]);
  });
});
