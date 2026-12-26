import { expect, test } from 'bun:test';
import {
  createHelloAck,
  createSessionListResponse,
  deserialize,
  forSessionControlsClient,
  serialize,
} from '@remi/shared';
import briefRequest from './fixtures/protocol/handoff_brief_request.json';
import briefResult from './fixtures/protocol/handoff_brief_result.json';

test('strict handoff frames preserve the goldens and reject duplicate keys', () => {
  for (const golden of [briefRequest, briefResult]) {
    expect(deserialize(JSON.stringify(golden))).toMatchObject(golden);
    expect(deserialize(JSON.stringify({ ...golden, instructions: '/exit' }))).toBeNull();
    expect(
      deserialize(
        JSON.stringify(golden).replace(/"sessionId"/, '"sessionId":"foreign","sessionId"'),
      ),
    ).toBeNull();
  }
  for (const extra of [
    { omitted: ['branch', 'branch'] },
    { omitted: ['unknown'] },
    { code: 'busy' },
    { brief: 'é'.repeat(8193) },
    { outcome: 'refused' },
  ])
    expect(deserialize(JSON.stringify({ ...briefResult, ...extra }))).toBeNull();
  expect(
    deserialize(
      JSON.stringify({
        ...briefResult,
        brief: 'é'.repeat(8192),
      }),
    )?.type,
  ).toBe('handoff_brief_result');
  const { brief, omitted, ...base } = briefResult;
  expect(deserialize(JSON.stringify({ ...base, outcome: 'refused', code: 'busy' }))?.type).toBe(
    'handoff_brief_result',
  );
  expect(deserialize(JSON.stringify({ ...base, outcome: 'refused', code: 'other' }))).toBeNull();
});

test('context usage has independent validation and subscription', () => {
  const contextUsage = { usedTokens: 12, windowTokens: 100, observedAt: 500 };
  const controls = { model: { id: 'test-model' } };
  const ack = createHelloAck('1.0.0', 'session', { contextUsage, controls });
  expect(deserialize(serialize(ack))).toEqual(ack);
  expect(forSessionControlsClient(ack, ['session_controls'])).not.toHaveProperty('contextUsage');
  expect(forSessionControlsClient(ack, ['session_context_usage'])).not.toHaveProperty('controls');
  expect(
    deserialize(JSON.stringify({ ...ack, contextUsage: { ...contextUsage, windowTokens: 0 } })),
  ).toMatchObject({ controls });
  const row = {
    sessionId: 'session',
    projectPath: '/fixture',
    status: 'idle',
    source: 'daemon',
    lastActivity: '2026-01-01T00:00:00.000Z',
    name: 'fixture',
    canAttach: true,
    canResume: false,
    messageCount: 0,
    contextUsage,
    controls,
  } as const;
  const response = createSessionListResponse([row], 'request');
  for (const message of [ack, response]) {
    const valid = serialize(message);
    for (const malformed of [
      valid.replace('"usedTokens":12', '"usedTokens":1,"usedTokens":12'),
      valid.replace('"usedTokens":12', '"usedTokens":12,"extra":0'),
      valid.replace('"contextUsage":', '"contextUsage":null,"contextUsage":'),
    ]) {
      const decoded = deserialize(malformed);
      expect(decoded?.type).toBe(message.type);
      const observation = decoded?.type === 'session_list_response' ? decoded.sessions[0] : decoded;
      expect(observation).toMatchObject({ controls });
      expect(observation).not.toHaveProperty('contextUsage');
    }
  }
  expect(forSessionControlsClient(response, ['session_context_usage'])).toMatchObject({
    sessions: [{ contextUsage }],
  });
});
