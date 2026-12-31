import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  deserialize,
  forSessionControlsClient,
  serialize,
} from '../src/index.ts';
import { createHelloAck } from '../src/protocol.ts';
import { FIXTURE_BUILDERS, FIXTURE_VARIANTS } from './fixtures/protocol/builders.ts';

const listed = FIXTURE_BUILDERS.session_choices_response();
const [model] = listed.models;
if (!model) throw new Error('Expected a model fixture');

describe('session controls decoding', () => {
  test('daemon refuses malformed or ambiguous request fields', () => {
    const request = FIXTURE_BUILDERS.session_choices_request();
    for (const edits of [
      { profileId: '' },
      { profileId: 'work\u2028profile' },
      { harness: 'unknown' },
      { timestamp: null },
      { selector: 'work' },
    ])
      expect(deserialize(JSON.stringify({ ...request, ...edits }))).toBeNull();
    const create = FIXTURE_VARIANTS['create_session_request_controls']?.build();
    for (const edits of [
      { model: null },
      { effort: 1 },
      { effort: 'a'.repeat(129) },
      { effort: '-high' },
    ])
      expect(deserialize(JSON.stringify({ ...create, ...edits }))).toBeNull();
    expect(
      deserialize(JSON.stringify(create).replace('"model":', '"model":"other","model":')),
    ).toBeNull();
  });

  test('client refuses malformed responses and fields', () => {
    for (const edits of [
      { status: 'unsupported' },
      { status: 'signed_out' },
      { requestId: null },
      { observedAt: null },
      { models: Array.from({ length: 65 }, (_, n) => ({ ...model, id: `model-${n}` })) },
      { models: [model, model] },
      { models: [{ ...model, efforts: Array.from({ length: 17 }, (_, i) => `effort-${i}`) }] },
      { models: [{ ...model, defaultEffort: 'unknown' }] },
      { models: [{ ...model, id: 'a'.repeat(129) }] },
      { models: [{ ...model, label: 'line\nline' }] },
      { models: [{ ...model, id: 'model\u202Efoo' }] },
    ])
      expect(deserialize(JSON.stringify({ ...listed, ...edits }))).toBeNull();
    const duplicate = serialize(listed).replace('"label":', '"label":"duplicate","label":');
    expect(deserialize(duplicate)).toBeNull();
    const hello = FIXTURE_VARIANTS['hello_ack_controls']?.build();
    expect(deserialize(JSON.stringify({ ...hello, controls: { model: { id: ' ' } } }))).toBeNull();
    expect(deserialize(JSON.stringify({ ...hello, sessionId: null }))).toBeNull();
    const list = FIXTURE_VARIANTS['session_list_response_controls']?.build();
    if (list?.type !== 'session_list_response') throw new Error('Expected a list fixture');
    const [row] = list.sessions;
    if (!row) throw new Error('Expected a row fixture');
    const sessions = [
      { ...row, controls: { effort: 'high' } },
      { ...row, sessionId: 'usable', controls: { model: { id: 'selected' }, serviceTier: 'fast' } },
      ...Array.from({ length: 1800 }, (_, n) => ({
        ...row,
        sessionId: `session-${n}`,
        description: 'a'.repeat(700),
        controls: undefined,
      })),
    ];
    const decoded = deserialize(JSON.stringify({ ...list, sessions }));
    expect(decoded?.type).toBe('session_list_response');
    if (decoded?.type !== 'session_list_response') return;
    expect(decoded.sessions).toHaveLength(sessions.length);
    expect(decoded.sessions[0]?.sessionId).toBe(row.sessionId);
    expect(decoded.sessions[0]).not.toHaveProperty('controls');
    expect(decoded.sessions[1]?.controls?.model.id).toBe('selected');
  });

  test('additive fields, open refusal codes and ordinary timestamps are reader-compatible', () => {
    const timestamp = '2026-12-25T06:51:06Z';
    expect(
      deserialize(
        JSON.stringify({
          ...listed,
          timestamp,
          observedAt: timestamp,
          models: [{ ...model, modalities: ['text'] }],
          implementation: 'future',
        }),
      ),
    ).toHaveProperty('status', 'listed');
    const hello = FIXTURE_VARIANTS['hello_ack_controls']?.build();
    expect(
      deserialize(
        JSON.stringify({
          ...hello,
          controls: {
            model: { id: 'selected', provider: 'future' },
            serviceTier: 'fast',
          },
        }),
      ),
    ).toHaveProperty('controls.model.id', 'selected');
    const refusal = FIXTURE_VARIANTS['create_session_response_choice_unavailable']?.build();
    expect(deserialize(JSON.stringify({ ...refusal, code: 'FUTURE_REFUSAL' }))).toHaveProperty(
      'code',
      'FUTURE_REFUSAL',
    );
  });

  test('old peers get the original envelopes', () => {
    const ack = FIXTURE_VARIANTS['hello_ack_controls']?.build();
    const list = FIXTURE_VARIANTS['session_list_response_controls']?.build();
    if (ack?.type !== 'hello_ack' || list?.type !== 'session_list_response')
      throw new Error('Expected controls fixtures');
    expect(forSessionControlsClient(listed, [])).toBeUndefined();
    expect(forSessionControlsClient(listed, [SESSION_CONTROLS_CAPABILITY])).toBe(listed);
    const selectedAck = { ...ack, composerModelSelection: 'message' as const };
    expect(forSessionControlsClient(selectedAck, [SESSION_CONTROLS_CAPABILITY])).toBe(selectedAck);
    const oldAck = forSessionControlsClient(selectedAck, []);
    expect(oldAck).not.toHaveProperty('composerModelSelection');
    expect(oldAck).not.toHaveProperty('controls');
    const refusal = FIXTURE_VARIANTS['create_session_response_choice_unavailable']?.build();
    if (!refusal) throw new Error('Expected a create failure fixture');
    expect(forSessionControlsClient(refusal, [])).not.toHaveProperty('code');
    const oldList = forSessionControlsClient(list, []);
    expect(oldList?.type === 'session_list_response' && oldList.sessions[0]).not.toHaveProperty(
      'controls',
    );
    expect(deserialize(serialize(FIXTURE_BUILDERS.hello_ack()))).not.toHaveProperty('controls');
  });
});

test('hello acknowledges model selection only at the corresponding scope', () => {
  for (const mode of ['relay', 'thread', 'message'] as const) {
    for (const sessionId of [null, '00112233-4455-7677-8899-aabbccddeeff']) {
      const ack = createHelloAck('fixture', sessionId, { composerModelSelection: mode });
      if ((sessionId === null) === (mode === 'relay'))
        expect(ack.composerModelSelection).toBe(mode);
      else expect(ack).not.toHaveProperty('composerModelSelection');
    }
  }
});

describe('session_controls_update golden vectors and legacy suppression', () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL('./fixtures/session-controls/update-vectors.json', import.meta.url),
      'utf8',
    ),
  ) as {
    positive: Array<{ name: string; raw: string; expected: Record<string, unknown> }>;
    negative: Array<{ name: string; raw: string }>;
  };

  test('exports the session_controls_update capability', () => {
    expect(SESSION_CONTROLS_UPDATE_CAPABILITY).toBe('session_controls_update');
  });

  test.each(vectors.positive)('positive vector: $name', ({ raw, expected }) => {
    const decoded = deserialize(raw);
    expect(decoded as unknown).toEqual(expected);
    if (!decoded) throw new Error('expected decoded message');
    expect(deserialize(serialize(decoded)) as unknown).toEqual(expected);
  });

  test.each(vectors.negative)('negative vector: $name', ({ raw }) => {
    expect(deserialize(raw)).toBeNull();
  });

  test('rejects non-ISO-8601 timestamps on session_controls_update messages', () => {
    const badReq = JSON.stringify({
      type: 'session_controls_update_request',
      id: '00000000-0000-4000-8000-000000000001',
      timestamp: 'not-a-timestamp',
      sessionId: '00000000-0000-4000-8000-000000000002',
      model: 'sonnet',
    });
    const badRes = JSON.stringify({
      type: 'session_controls_update_result',
      id: '00000000-0000-4000-8000-000000000003',
      timestamp: '2026-12-31 00:00:00',
      requestId: '00000000-0000-4000-8000-000000000001',
      sessionId: '00000000-0000-4000-8000-000000000002',
      outcome: 'accepted',
    });
    expect(deserialize(badReq)).toBeNull();
    expect(deserialize(badRes)).toBeNull();
  });

  test('forSessionControlsClient suppresses session_controls_update_result without session_controls', () => {
    const result = FIXTURE_BUILDERS.session_controls_update_result();
    expect(forSessionControlsClient(result, [])).toBeUndefined();
    expect(forSessionControlsClient(result, [SESSION_CONTROLS_CAPABILITY])).toBe(result);
  });
});
