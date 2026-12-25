import { describe, expect, test } from 'bun:test';
import {
  COMPOSER_LIMITS,
  type ComposerMessage,
  type ComposerSubmitRequest,
  composerPath,
  decodeComposerFrame,
  encodeComposerFrame,
  sameComposerBinding,
} from '../src/composer.ts';
import { isComposerCandidate } from '../src/image-staging-ingress.ts';
import { deserialize, serialize } from '../src/protocol.ts';
import vectors from './fixtures/composer/vectors.json';

describe('the composer corpus', () => {
  test('is large enough, and no case has the name of another', () => {
    expect(vectors.positive.length).toBeGreaterThanOrEqual(20);
    expect(vectors.negative.length).toBeGreaterThanOrEqual(150);
    for (const list of [vectors.positive, vectors.negative, vectors.bindings, vectors.paths])
      expect(new Set(list.map(({ name }) => name)).size).toBe(list.length);
  });
  for (const { name, raw, expected } of vectors.positive)
    test(name, () => {
      const message = expected as unknown as ComposerMessage;
      expect(decodeComposerFrame(raw)).toEqual(message);
      expect(decodeComposerFrame(new TextEncoder().encode(raw))).toEqual(message);
      expect(deserialize(raw)).toEqual(message);
      expect(decodeComposerFrame(serialize(message))).toEqual(message);
    });
  for (const vector of vectors.negative)
    test(`rejects ${vector.name}`, () => {
      const input = 'bytes' in vector ? Uint8Array.from(vector.bytes ?? []) : (vector.raw ?? '');
      expect(decodeComposerFrame(input)).toBeNull();
      if (typeof input === 'string') expect(deserialize(input)).toBeNull();
    });
  for (const { name, left, right, same } of vectors.bindings)
    test(`${name}: ${same ? 'one binding' : 'two bindings'}`, () => {
      const [one, other] = [left, right].map((raw) => {
        const message = decodeComposerFrame(raw);
        if (message?.type !== 'composer_submit_request') throw new Error('No request');
        return message.binding;
      });
      if (!one || !other) throw new Error('No bindings');
      expect(sameComposerBinding(one, other)).toBe(same);
      expect(sameComposerBinding(other, one)).toBe(same);
    });
  for (const { name, route, hub, session, path } of vectors.paths)
    test(`the path for ${name} is ${path}`, () => {
      expect(composerPath(route as 'direct' | 'relay', hub, session)).toBe(path as 'wait');
    });
});

const request = vectors.positive[0]?.expected as unknown as ComposerSubmitRequest;

test('the longest valid text fits a frame, also when every byte is escaped', () => {
  for (const content of ['x'.repeat(16384), '\u0001'.repeat(16384), '🌱'.repeat(4096)]) {
    const frame = encodeComposerFrame({ ...request, content });
    expect(new TextEncoder().encode(frame).length).toBeLessThanOrEqual(COMPOSER_LIMITS.frameBytes);
    expect(decodeComposerFrame(frame)).toEqual({ ...request, content });
  }
});

test('an invalid value gives one error, which never holds the text', () => {
  expect(() => encodeComposerFrame({ ...request, content: 'secret\0' })).toThrow(
    'Invalid composer frame',
  );
});

test('a frame of this family never reaches another decoder', () => {
  const raw = encodeComposerFrame(request);
  expect(isComposerCandidate(raw)).toBe(true);
  expect(isComposerCandidate(new TextEncoder().encode(`  ${raw}`))).toBe(true);
  expect(isComposerCandidate('{"ty\\u0070e":"composer_submit_x"')).toBe(true);
  for (const other of [
    '{"type":"chat_submit_request"}',
    '{"a":{"type":"composer_submit_request"}}',
  ])
    expect(isComposerCandidate(other)).toBe(false);
});

test('model selection is bounded and strict at both levels of the frame', () => {
  const selected = { ...request, modelSelection: { model: 'gpt-probe-b', effort: 'high' } };
  const frame = encodeComposerFrame(selected);
  expect(decodeComposerFrame(frame)).toEqual(selected);
  expect(
    decodeComposerFrame(frame.replace('"model":"gpt-probe-b"', '"model":"one","model":"two"')),
  ).toBeNull();
  for (const modelSelection of [
    { model: 'one', profileId: 'other' },
    { model: 'one', effort: null },
    { model: 'one\n' },
    { model: 'x'.repeat(129) },
    { effort: 'high' },
    null,
  ])
    expect(decodeComposerFrame(JSON.stringify({ ...request, modelSelection }))).toBeNull();
  const result = {
    type: 'composer_submit_result',
    id: request.id,
    timestamp: request.timestamp,
    sessionId: request.sessionId,
    seq: request.seq,
    requestId: request.id,
    outcome: 'accepted',
    delivery: 'started',
    observedModelSelection: { model: 'gpt-probe-b' },
  } as const;
  expect(decodeComposerFrame(encodeComposerFrame(result))).toEqual(result);
  expect(decodeComposerFrame(JSON.stringify({ ...result, delivery: 'pty_submitted' }))).toBeNull();
  const { delivery: _delivery, ...withoutDelivery } = result;
  for (const outcome of [
    { outcome: 'refused', code: 'unavailable' },
    { outcome: 'uncertain', code: 'conflict' },
  ]) {
    const { observedModelSelection, ...base } = withoutDelivery;
    expect(decodeComposerFrame(JSON.stringify({ ...base, ...outcome }))).not.toBeNull();
    expect(
      decodeComposerFrame(JSON.stringify({ ...base, ...outcome, observedModelSelection })),
    ).toBeNull();
  }
  for (const effort of [null, '-high', 'x'.repeat(129)]) {
    const observedModelSelection = { ...result.observedModelSelection, effort };
    expect(decodeComposerFrame(JSON.stringify({ ...result, observedModelSelection }))).toBeNull();
  }
  const duplicated = encodeComposerFrame(result).replace(
    '"model":"gpt-probe-b"',
    '"model":"gpt-probe-a","model":"gpt-probe-b"',
  );
  expect(decodeComposerFrame(duplicated)).toBeNull();
});
