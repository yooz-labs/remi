import { describe, expect, test } from 'bun:test';
import {
  CHAT_MEDIA_OPERATIONS,
  type ChatMediaFetchBegin,
  type ChatMediaMessage,
  decodeChatMediaFrame,
  decodeChatMediaIngress,
  encodeChatMediaFrame,
} from '../src/chat-media.ts';
import { isChatMediaCandidate } from '../src/image-staging-ingress.ts';
import { MESSAGE_DIRECTION, deserialize } from '../src/protocol.ts';
import vectors from './fixtures/chat-media/vectors.json';

const bytes = (text: string) => new TextEncoder().encode(text);
const isRequest = (type: string) => CHAT_MEDIA_OPERATIONS.some((operation) => operation === type);

describe('the chat media corpus', () => {
  test('is large enough, covers every message, and no case has the name of another', () => {
    expect(vectors.positive.length).toBeGreaterThanOrEqual(30);
    expect(vectors.negative.length).toBeGreaterThanOrEqual(200);
    for (const list of [vectors.positive, vectors.negative])
      expect(new Set(list.map(({ name }) => name)).size).toBe(list.length);
    expect([...new Set(vectors.positive.map(({ expected }) => expected.type))].sort()).toEqual([
      'chat_media_fetch_accepted',
      'chat_media_fetch_begin',
      'chat_media_fetch_cancel',
      'chat_media_fetch_chunk',
      'chat_media_fetch_read',
      'chat_media_items',
      'chat_media_list_request',
      'chat_media_refused',
    ]);
  });
  for (const { name, raw, expected } of vectors.positive)
    test(name, () => {
      const message = expected as unknown as ChatMediaMessage;
      expect(decodeChatMediaFrame(raw)).toEqual(message);
      expect(decodeChatMediaFrame(bytes(raw))).toEqual(message);
      expect(decodeChatMediaFrame(encodeChatMediaFrame(message))).toEqual(message);
      expect(decodeChatMediaIngress(raw)).toEqual(
        isRequest(message.type)
          ? { kind: 'request', request: message as ChatMediaFetchBegin }
          : null,
      );
    });
  for (const vector of vectors.negative)
    test(`rejects ${vector.name}`, () => {
      const input = 'bytes' in vector ? Uint8Array.from(vector.bytes ?? []) : (vector.raw ?? '');
      expect(decodeChatMediaFrame(input)).toBeNull();
      expect(decodeChatMediaIngress(input)?.kind).not.toBe('request');
    });
});

const begin = vectors.positive.find(({ name }) => name === 'begin')
  ?.expected as unknown as ChatMediaFetchBegin;

test('a bad request with a good envelope can be refused, and any other cannot', () => {
  const { id: requestId, sessionId, type: operation } = begin;
  expect(decodeChatMediaIngress(JSON.stringify({ ...begin, ref: '/etc/passwd' }))).toEqual({
    kind: 'malformed',
    correlation: { operation, requestId, sessionId },
  });
  for (const changes of [{ id: 'x' }, { sessionId: 'x' }, { timestamp: 'x' }])
    expect(decodeChatMediaIngress(JSON.stringify({ ...begin, ...changes }))).toBeNull();
});

test('an invalid value gives one error, which holds nothing of it', () => {
  expect(() => encodeChatMediaFrame({ ...begin, ref: '/secret' })).toThrow(
    /^Invalid chat media frame$/,
  );
  const accessor = Object.defineProperty({ ...begin }, 'ref', { enumerable: false });
  expect(() => encodeChatMediaFrame(accessor)).toThrow('Invalid chat media frame');
});

test('the family has its own route, and the ordinary decoder never takes one', () => {
  for (const { raw } of vectors.positive) {
    expect(isChatMediaCandidate(raw)).toBe(true);
    expect(isChatMediaCandidate(bytes(raw))).toBe(true);
    expect(deserialize(raw)).toBeNull();
  }
  expect(isChatMediaCandidate('{"ty\\u0070e":"chat_media_x"')).toBe(true);
  for (const other of ['{"type":"chat_submit_request"}', '{"a":{"type":"chat_media_items"}}'])
    expect(isChatMediaCandidate(other)).toBe(false);
  expect(Object.keys(MESSAGE_DIRECTION).filter((type) => type.startsWith('chat_media'))).toEqual(
    [],
  );
});
