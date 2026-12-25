import { describe, expect, test } from 'bun:test';
import {
  SESSION_CONTROLS_CAPABILITY,
  deserialize,
  forSessionControlsClient,
  serialize,
} from '../src/index.ts';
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
      { timestamp: 'yesterday' },
      { selector: 'work' },
    ])
      expect(deserialize(JSON.stringify({ ...request, ...edits }))).toBeNull();
    const create = FIXTURE_VARIANTS['create_session_request_controls']?.build();
    for (const edits of [{ model: null }, { effort: 1 }, { effort: 'a'.repeat(129) }])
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
      { observedAt: 'never' },
      { models: Array(65).fill(model) },
      { models: [model, model] },
      { models: [{ ...model, efforts: Array.from({ length: 17 }, (_, i) => `effort-${i}`) }] },
      { models: [{ ...model, defaultEffort: 'unknown' }] },
      { models: [{ ...model, id: 'a'.repeat(129) }] },
      { models: [{ ...model, label: 'line\nline' }] },
      { models: [{ ...model, id: 'model\u202Efoo' }] },
      { models: [{ ...model, hidden: true }] },
    ])
      expect(deserialize(JSON.stringify({ ...listed, ...edits }))).toBeNull();
    const duplicate = serialize(listed).replace('"label":', '"label":"duplicate","label":');
    expect(deserialize(duplicate)).toBeNull();
    const hello = FIXTURE_VARIANTS['hello_ack_controls']?.build();
    expect(deserialize(JSON.stringify({ ...hello, controls: { model: { id: ' ' } } }))).toBeNull();
    expect(deserialize(JSON.stringify({ ...hello, sessionId: null }))).toBeNull();
    const list = FIXTURE_VARIANTS['session_list_response_controls']?.build();
    if (list?.type !== 'session_list_response') throw new Error('Expected a list fixture');
    const sessions = list.sessions.map((row) => ({ ...row, controls: { effort: 'high' } }));
    expect(deserialize(JSON.stringify({ ...list, sessions }))).toBeNull();
  });

  test('old peers get the original envelopes', () => {
    const ack = FIXTURE_VARIANTS['hello_ack_controls']?.build();
    const list = FIXTURE_VARIANTS['session_list_response_controls']?.build();
    if (ack?.type !== 'hello_ack' || list?.type !== 'session_list_response')
      throw new Error('Expected controls fixtures');
    expect(forSessionControlsClient(listed, [])).toBeUndefined();
    expect(forSessionControlsClient(listed, [SESSION_CONTROLS_CAPABILITY])).toBe(listed);
    const oldAck = forSessionControlsClient(ack, []);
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
