#!/usr/bin/env bun
/**
 * Writes `vectors.json`, the ADR 0053 cases that TypeScript and Swift both run. Deterministic.
 * Usage: bun packages/shared/tests/fixtures/composer/generate.ts
 */
import { writeFileSync } from 'node:fs';
import {
  COMPOSER_DELIVERIES,
  COMPOSER_LIMITS,
  COMPOSER_REFUSAL_CODES,
  COMPOSER_UNCERTAIN_CODES,
  type ComposerMessage,
  encodeComposerFrame,
} from '../../../src/composer.ts';
import { b64u } from '../../../src/relay/bytes.ts';

type Fields = Record<string, unknown>;
const positive: { name: string; raw: string; expected: Fields }[] = [];
const negative: { name: string; raw?: string; bytes?: number[] }[] = [];
const bindings: { name: string; left: string; right: string; same: boolean }[] = [];
const paths: { name: string; route: string; hub: unknown; session: unknown; path: string }[] = [];

const envelope = {
  id: '00112233-4455-4677-8899-aabbccddeeff',
  timestamp: '2026-12-23T12:00:00.000Z',
  sessionId: '00112233-4455-7677-8899-aabbccddeeff',
  seq: 1,
};
const artifact = (n: number) => b64u(new Uint8Array(16).fill(n));
const request: Fields = {
  type: 'composer_submit_request',
  ...envelope,
  binding: { harness: 'claude', harnessSessionId: '11112233-4455-7677-8899-aabbccddeeff' },
  content: 'hello',
};
const withImages: Fields = { ...request, attachments: [artifact(1), artifact(2)] };
const result: Fields = {
  type: 'composer_submit_result',
  ...envelope,
  requestId: '22112233-4455-4677-8899-aabbccddeeff',
};
const accepted: Fields = { ...result, outcome: 'accepted', delivery: 'steered', turnId: 'turn 1' };
const refused: Fields = { ...result, outcome: 'refused', code: 'busy' };
const uncertain: Fields = { ...result, outcome: 'uncertain', code: 'partial_input' };

const good = (name: string, expected: Fields) =>
  positive.push({
    name,
    raw: encodeComposerFrame(expected as unknown as ComposerMessage),
    expected,
  });
const bad = (name: string, value: unknown) => negative.push({ name, raw: JSON.stringify(value) });
const bound = (harness: unknown, harnessSessionId: unknown) => ({
  ...request,
  binding: { harness, harnessSessionId },
});

good('request', request);
good('request-attachments', withImages);
good('request-one-attachment', { ...request, attachments: [artifact(1)] });
good('request-four-attachments', { ...request, attachments: [1, 2, 3, 4].map(artifact) });
good('request-empty-text-with-attachments', { ...withImages, content: '' });
good('request-blank-text-with-attachments', { ...withImages, content: ' \n' });
good('request-codex', bound('codex', '019e0000-0000-7000-8000-0000000000aa'));
good('request-agy-null-binding', bound('agy', null));
good('request-opencode-id-not-a-uuid', bound('opencode', 'ses_4f2A/new session'));
good('request-longest-harness', bound(`a${'0_-z'.repeat(7)}012`, 'x'));
good('request-longest-binding-ascii', bound('claude', 'a'.repeat(200)));
good('request-longest-binding-utf8', bound('claude', '🌱'.repeat(50)));
good('request-text-bom-and-spaces', { ...request, content: '\uFEFFa\te\u0301  ' });
good('request-text-shell', { ...request, content: '!ls' });
good('request-last-sequence', { ...request, seq: COMPOSER_LIMITS.maxSequence });
for (const delivery of COMPOSER_DELIVERIES)
  good(`accepted-${delivery}`, { ...result, outcome: 'accepted', delivery });
good('accepted-turn-id', accepted);
for (const code of COMPOSER_REFUSAL_CODES) good(`refused-${code}`, { ...refused, code });
for (const code of COMPOSER_UNCERTAIN_CODES) good(`uncertain-${code}`, { ...uncertain, code });
positive.push({
  name: 'member-order-and-whitespace',
  raw: JSON.stringify(Object.fromEntries(Object.entries(withImages).reverse()), null, 2),
  expected: withImages,
});

for (const [name, seed] of Object.entries({ request, withImages, accepted, refused, uncertain })) {
  bad(`${name}:unknown-member`, { ...seed, raw: false });
  for (const key of Object.keys(seed)) {
    // Both are optional. Without them the frame is another valid one.
    if (key !== 'attachments' && key !== 'turnId')
      bad(
        `${name}:missing:${key}`,
        Object.fromEntries(Object.entries(seed).filter(([each]) => each !== key)),
      );
    for (const value of [null, 7, {}])
      bad(`${name}:${key}:${JSON.stringify(value)}`, {
        ...seed,
        [key]: key === 'seq' && value === 7 ? '1' : value,
      });
  }
}
for (const id of [
  '',
  'not-a-uuid',
  envelope.id.toUpperCase(),
  envelope.sessionId,
  `${envelope.id} `,
]) {
  bad(`bad-id:${id}`, { ...request, id });
  bad(`bad-request-id:${id}`, { ...refused, requestId: id });
}
for (const sessionId of ['', 'x', envelope.sessionId.toUpperCase()])
  bad(`bad-session:${sessionId}`, { ...request, sessionId });
for (const timestamp of [
  '',
  '2026-12-23',
  '2026-02-30T12:00:00.000Z',
  '2026-12-23T12:00:00Z',
  '2026-12-23T12:00:00.000+00:00',
])
  bad(`bad-timestamp:${timestamp}`, { ...request, timestamp });
for (const seq of [0, -1, 1.5, COMPOSER_LIMITS.maxSequence + 1, true])
  bad(`bad-sequence:${seq}`, { ...request, seq });
for (const harness of ['', 'Claude', '1a', '-a', 'a b', 'é', `a${'b'.repeat(32)}`, null])
  bad(`bad-harness:${harness}`, bound(harness, 'x'));
for (const [name, id] of [
  ['empty', ''],
  ['long-ascii', 'a'.repeat(201)],
  ['long-utf8', '🌱'.repeat(51)],
  ['nul', 'a\0'],
  ['newline', 'a\n'],
  ['delete', '\u007f'],
  ['c1', '\u0085'],
  ['lone-surrogate', '\ud800'],
] as const) {
  bad(`bad-binding:${name}`, bound('claude', id));
  bad(`bad-turn:${name}`, { ...accepted, turnId: id });
}
bad('binding-extra', { ...request, binding: { ...(request['binding'] as Fields), port: 1 } });
bad('binding-without-id', { ...request, binding: { harness: 'claude' } });
bad('binding-without-harness', { ...request, binding: { harnessSessionId: null } });
for (const [name, content] of [
  ['empty', ''],
  ['blank', ' \n\t'],
  ['blank-bom', '\uFEFF\u2029'],
  ['nul', 'a\0b'],
  ['lone-surrogate', 'a\udfff'],
  ['long-ascii', 'x'.repeat(16385)],
  ['long-utf8', '界'.repeat(5462)],
] as const)
  bad(`bad-text:${name}`, { ...request, content });
bad('bad-text:nul-with-attachments', { ...withImages, content: '\0' });
bad('bad-text:long-blank-with-attachments', { ...withImages, content: ' '.repeat(16385) });
for (const [name, attachments] of [
  ['none', []],
  ['five', [1, 2, 3, 4, 5].map(artifact)],
  ['twice', [artifact(1), artifact(1)]],
  ['short', [b64u(new Uint8Array(15))]],
  ['padded', [`${artifact(1)}==`]],
  ['not-canonical', [`${artifact(0).slice(0, -1)}B`]],
  ['path', ['/etc/passwd']],
  ['number', [1]],
  ['text', artifact(1)],
] as const)
  bad(`bad-attachments:${name}`, { ...request, attachments });
for (const outcome of ['done', 'queued', 'Accepted', ''])
  bad(`bad-outcome:${outcome}`, { ...refused, outcome });
for (const delivery of ['turn/start', 'delivered', 'Queued', ''])
  bad(`bad-delivery:${delivery}`, { ...accepted, delivery });
bad('accepted-with-code', { ...accepted, code: 'busy' });
bad('refused-with-delivery', { ...refused, delivery: 'started' });
bad('refused-with-turn', { ...refused, turnId: 'x' });
bad('refused-partial-input', { ...refused, code: 'partial_input' });
bad('uncertain-busy', { ...uncertain, code: 'busy' });
bad('uncertain-with-turn', { ...uncertain, turnId: 'x' });
bad('unknown-code', { ...refused, code: 'rate_limited' });
bad('unknown-type', { ...request, type: 'composer_submit_cancel' });

const raw = JSON.stringify(request);
for (const [name, text] of [
  ['duplicate-member', raw.replace('"seq":1', '"seq":1,"seq":1')],
  ['escaped-duplicate-member', raw.replace('"seq":1', '"seq":1,"s\\u0065q":1')],
  [
    'duplicate-binding-member',
    raw.replace('"harness":"claude"', '"harness":"claude","harness":"codex"'),
  ],
  ['duplicate-type', raw.replace('{', '{"type":"answer",')],
  ['trailing-data', `${raw}{}`],
  ['truncated', raw.slice(0, -1)],
  ['leading-bom', `\uFEFF${raw}`],
  ['not-a-number', raw.replace('"seq":1', '"seq":NaN')],
  ['array', `[${raw}]`],
  ['empty', ''],
  ['null', 'null'],
  ['oversized-frame', raw + ' '.repeat(COMPOSER_LIMITS.frameBytes)],
] as const)
  negative.push({ name, raw: text });
const cut = raw.indexOf('hello');
for (const bytes of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80]])
  negative.push({
    name: `invalid-utf8:${bytes.join('-')}`,
    bytes: [...Buffer.from(raw.slice(0, cut)), ...bytes, ...Buffer.from(raw.slice(cut))],
  });

// Which requests name the same conversation: byte for byte, also where two texts look alike.
for (const [name, left, right, same] of [
  ['one-id', ['claude', 'one'], ['claude', 'one'], true],
  ['another-id', ['claude', 'one'], ['claude', 'two'], false],
  ['another-harness', ['claude', 'one'], ['codex', 'one'], false],
  ['no-id-yet', ['agy', null], ['agy', null], true],
  ['no-id-yet-and-an-id', ['agy', null], ['agy', 'one'], false],
  ['one-accented-id', ['opencode', 'id \u00e9'], ['opencode', 'id \u00e9'], true],
  ['composed-and-decomposed', ['opencode', 'id \u00e9'], ['opencode', 'id e\u0301'], false],
  ['kelvin-sign-and-letter', ['opencode', '\u212a'], ['opencode', 'K'], false],
  ['order-of-marks', ['opencode', 'a\u0323\u0307'], ['opencode', 'a\u0307\u0323'], false],
] as const)
  bindings.push({
    name,
    left: encodeComposerFrame(bound(left[0], left[1]) as unknown as ComposerMessage),
    right: encodeComposerFrame(bound(right[0], right[1]) as unknown as ComposerMessage),
    same,
  });

const speaks = { protocolVersion: 1, capabilities: ['workspaces', 'unified_composer'] };
const older = { protocolVersion: 1, capabilities: ['workspaces', 'structured_chat'] };
const oldest = {};
const later = { protocolVersion: 2, capabilities: ['unified_composer'] };
for (const [name, route, hub, session, path] of [
  ['direct', 'direct', null, speaks, 'unified'],
  ['direct-older-daemon', 'direct', null, older, 'legacy'],
  ['direct-daemon-without-capabilities', 'direct', null, oldest, 'legacy'],
  ['direct-other-protocol-version', 'direct', null, later, 'legacy'],
  ['direct-no-ack', 'direct', null, null, 'wait'],
  ['relay', 'relay', speaks, speaks, 'unified'],
  ['relay-older-hub', 'relay', older, speaks, 'legacy'],
  ['relay-older-child', 'relay', speaks, older, 'legacy'],
  ['relay-both-older', 'relay', older, older, 'legacy'],
  ['relay-hub-of-another-version', 'relay', later, speaks, 'legacy'],
  ['relay-no-session-ack', 'relay', speaks, null, 'wait'],
  ['relay-no-hub-ack', 'relay', null, speaks, 'wait'],
  ['relay-no-acks', 'relay', null, null, 'wait'],
  ['relay-older-hub-no-session-ack', 'relay', older, null, 'legacy'],
  ['relay-no-hub-ack-older-child', 'relay', null, older, 'legacy'],
] as const)
  paths.push({ name, route, hub, session, path });

writeFileSync(
  new URL('vectors.json', import.meta.url),
  `${JSON.stringify({ version: 1, positive, negative, bindings, paths }, null, 1)}\n`,
);
console.log(
  `${positive.length} positive, ${negative.length} negative, ${bindings.length} binding, ${paths.length} path cases`,
);
