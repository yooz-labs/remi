#!/usr/bin/env bun
/**
 * Writes `vectors.json`, the ADR 0054 cases that TypeScript and Swift both run. Deterministic.
 * Usage: bun packages/shared/tests/fixtures/chat-media/generate.ts
 */
import { writeFileSync } from 'node:fs';
import {
  CHAT_MEDIA_LIMITS,
  CHAT_MEDIA_OPERATIONS,
  CHAT_MEDIA_ORIGINS,
  CHAT_MEDIA_REFUSAL_CODES,
  type ChatMediaMessage,
  encodeChatMediaFrame,
} from '../../../src/chat-media.ts';
import { b64u } from '../../../src/relay/bytes.ts';

type Fields = Record<string, unknown>;
const positive: { name: string; raw: string; expected: Fields }[] = [];
const negative: { name: string; raw?: string; bytes?: number[] }[] = [];

const envelope = {
  id: '00112233-4455-4677-8899-aabbccddeeff',
  timestamp: '2026-12-24T12:00:00.000Z',
  sessionId: '00112233-4455-7677-8899-aabbccddeeff',
};
const requestId = '22112233-4455-4677-8899-aabbccddeeff';
const transferId = b64u(new Uint8Array(16).fill(7));
const digest = b64u(new Uint8Array(32).fill(9));
const ref = 'ABEiM0RVZneImaq7zN3u_wAAAAE';
const entry = (n: number) => `${String(n).padStart(8, '0')}-4455-4677-8899-aabbccddeeff`;

const small: Fields = {
  ref,
  entryUuid: entry(2),
  at: '2026-12-24T11:59:59.123Z',
  origin: 'tool',
  mediaType: 'image/png',
  byteLength: 42000,
};
const full: Fields = {
  ...small,
  width: 1280,
  height: 720,
  toolUseId: 'toolu_01AbCdEf',
  afterEntryUuid: entry(1),
};
const items: Fields = {
  type: 'chat_media_items',
  ...envelope,
  requestId,
  items: [small, full],
  final: true,
  more: false,
};
const list: Fields = { type: 'chat_media_list_request', ...envelope, before: ref };
const begin: Fields = {
  type: 'chat_media_fetch_begin',
  ...envelope,
  binding: { harness: 'claude', harnessSessionId: '11112233-4455-7677-8899-aabbccddeeff' },
  ref,
};
const accepted: Fields = {
  type: 'chat_media_fetch_accepted',
  ...envelope,
  requestId,
  transferId,
  mediaType: 'image/jpeg',
  byteLength: 42000,
  width: 1280,
  height: 720,
  digest,
  expiresAt: '2026-12-24T12:05:00.000Z',
};
const read: Fields = {
  type: 'chat_media_fetch_read',
  ...envelope,
  transferId,
  seq: 1,
  receivedBytes: 32768,
};
const chunk: Fields = {
  type: 'chat_media_fetch_chunk',
  ...envelope,
  requestId,
  transferId,
  seq: 1,
  data: b64u(new Uint8Array([0, 1, 254, 255])),
};
const cancel: Fields = { type: 'chat_media_fetch_cancel', ...envelope, beginId: requestId };
const refused: Fields = {
  type: 'chat_media_refused',
  ...envelope,
  requestId,
  operation: 'chat_media_fetch_begin',
  code: 'gone',
};

const good = (name: string, expected: Fields) =>
  positive.push({
    name,
    raw: encodeChatMediaFrame(expected as unknown as ChatMediaMessage),
    expected,
  });
const bad = (name: string, value: unknown) => negative.push({ name, raw: JSON.stringify(value) });
const withItem = (changes: Fields) => ({ ...items, items: [{ ...full, ...changes }] });

good('items', items);
good('items-live', { ...items, requestId: null, items: [full] });
good('items-none', { ...items, items: [] });
good('items-not-the-last-frame', { ...items, final: false });
good('items-more', { ...items, more: true });
good('items-most', {
  ...items,
  items: Array.from({ length: CHAT_MEDIA_LIMITS.itemsPerFrame }, (_, at) => ({
    ...full,
    entryUuid: entry(at),
  })),
});
for (const origin of CHAT_MEDIA_ORIGINS) good(`item-${origin}`, withItem({ origin }));
good('item-over-every-limit', withItem({ byteLength: 2147483647, width: 40000, height: 40000 }));
good('item-longest-ref', withItem({ ref: 'a'.repeat(CHAT_MEDIA_LIMITS.refBytes) }));
good('item-ids-not-uuids', withItem({ entryUuid: 'msg_1/é', toolUseId: '🌱'.repeat(50) }));
good('list', list);
good('begin', begin);
good('begin-another-harness', {
  ...begin,
  binding: { harness: 'opencode', harnessSessionId: 's' },
});
good('accepted', accepted);
good('accepted-largest', {
  ...accepted,
  byteLength: CHAT_MEDIA_LIMITS.imageBytes,
  width: CHAT_MEDIA_LIMITS.imageSide,
  height: 3906,
});
good('read', read);
good('read-first', { ...read, seq: 0, receivedBytes: 0 });
good('read-last', { ...read, seq: CHAT_MEDIA_LIMITS.maxSequence, receivedBytes: 10452992 });
good('chunk', chunk);
good('chunk-full', {
  ...chunk,
  data: b64u(new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes).fill(251)),
});
good('cancel', cancel);
for (const code of CHAT_MEDIA_REFUSAL_CODES) good(`refused-${code}`, { ...refused, code });
for (const operation of CHAT_MEDIA_OPERATIONS)
  good(`refused-${operation}`, { ...refused, operation });
positive.push({
  name: 'member-order-and-whitespace',
  raw: JSON.stringify(Object.fromEntries(Object.entries(begin).reverse()), null, 2),
  expected: begin,
});

/** The same message with spaces in it, `bytes` long. */
const padded = (message: Fields, bytes: number) => {
  const raw = JSON.stringify(message);
  return `{${' '.repeat(bytes - raw.length)}${raw.slice(1)}`;
};
for (const [name, message, most] of [
  ['items', items, CHAT_MEDIA_LIMITS.itemsBytes],
  ['frame', begin, CHAT_MEDIA_LIMITS.frameBytes],
] as const) {
  positive.push({ name: `${name}-longest`, raw: padded(message, most), expected: message });
  negative.push({ name: `${name}-one-byte-too-long`, raw: padded(message, most + 1) });
}

const seeds = { items, list, begin, accepted, read, chunk, cancel, refused };
for (const [name, seed] of Object.entries(seeds)) {
  bad(`${name}:unknown-member`, { ...seed, path: '/etc/passwd' });
  for (const key of Object.keys(seed)) {
    bad(
      `${name}:missing:${key}`,
      Object.fromEntries(Object.entries(seed).filter(([each]) => each !== key)),
    );
    for (const value of [null, -1, {}])
      if (!(name === 'items' && key === 'requestId' && value === null))
        bad(`${name}:${key}:${JSON.stringify(value)}`, { ...seed, [key]: value });
  }
  for (const id of ['', 'x', envelope.id.toUpperCase(), envelope.sessionId])
    bad(`${name}:bad-id:${id}`, { ...seed, id });
  for (const timestamp of ['', '2026-12-24', '2026-02-30T12:00:00.000Z', '2026-12-24T12:00:00Z'])
    bad(`${name}:bad-timestamp:${timestamp}`, { ...seed, timestamp });
  // Any version may name a session, and only version 4 a request.
  for (const sessionId of ['', 'x', envelope.sessionId.toUpperCase(), `${envelope.sessionId}0`])
    bad(`${name}:bad-session:${sessionId}`, { ...seed, sessionId });
  for (const key of ['requestId', 'beginId'])
    if (key in seed)
      for (const value of ['', 'x', requestId.toUpperCase(), envelope.sessionId])
        bad(`${name}:bad-${key}:${value}`, { ...seed, [key]: value });
}
for (const expiresAt of ['', '2026-12-24', '2026-02-30T12:00:00.000Z', '2026-12-24T12:05:00Z'])
  bad(`accepted-bad-expiry:${expiresAt}`, { ...accepted, expiresAt });

for (const [name, value] of [
  ['empty', ''],
  ['long', 'a'.repeat(CHAT_MEDIA_LIMITS.refBytes + 1)],
  ['path', '/etc/passwd'],
  ['relative-path', '../a'],
  ['dot', 'a.b'],
  ['padded', `${ref}=`],
  ['newline', `${ref}\n`],
  ['utf8', 'é'],
] as const) {
  bad(`bad-ref:${name}`, { ...begin, ref: value });
  bad(`bad-before:${name}`, { ...list, before: value });
  bad(`bad-item-ref:${name}`, withItem({ ref: value }));
}
for (const key of Object.keys(small))
  bad(`item:missing:${key}`, {
    ...items,
    items: [Object.fromEntries(Object.entries(full).filter(([each]) => each !== key))],
  });
for (const [key, values] of Object.entries({
  entryUuid: ['', 'a'.repeat(201), 'a\n', 7],
  at: ['', '2026-12-24T11:59:59Z', 0],
  origin: ['user', 'Tool', ''],
  mediaType: ['image/gif', 'image/svg+xml', 'IMAGE/PNG', ''],
  byteLength: [0, -1, 1.5, '1', 2147483648],
  width: [0, 1.5, '1', null],
  height: [0, 1.5, '1', null],
  toolUseId: ['', 'a'.repeat(201), null],
  afterEntryUuid: ['', 'a\0', null],
}))
  for (const value of values)
    bad(`item:${key}:${JSON.stringify(value).slice(0, 24)}`, withItem({ [key]: value }));
const { height: _height, ...noHeight } = full;
const { width: _width, ...noWidth } = full;
bad('item-width-alone', { ...items, items: [noHeight] });
bad('item-height-alone', { ...items, items: [noWidth] });
for (const extra of ['path', 'fileName', 'digest', 'data'])
  bad(`item-with-${extra}`, withItem({ [extra]: 'x' }));
bad('items-too-many', {
  ...items,
  items: Array.from({ length: CHAT_MEDIA_LIMITS.itemsPerFrame + 1 }, () => small),
});
// A quotation mark takes two bytes in a frame.
const longest = { entryUuid: 'e'.repeat(200), toolUseId: '"'.repeat(200) };
bad('items-over-32-kib', {
  ...items,
  items: Array.from({ length: CHAT_MEDIA_LIMITS.itemsPerFrame }, () => ({
    ...full,
    ...longest,
    ref: 'r'.repeat(200),
    afterEntryUuid: 'a'.repeat(200),
  })),
});
bad('items-not-a-list', { ...items, items: full });
bad('items-more-before-the-last-frame', { ...items, final: false, more: true });
bad('items-final-text', { ...items, final: 'true' });
for (const value of [
  { harness: 'claude', harnessSessionId: null },
  { harness: 'claude', harnessSessionId: '' },
  { harness: 'Claude', harnessSessionId: 'x' },
  { harness: 'claude' },
  { harness: 'claude', harnessSessionId: 'x', port: 1 },
])
  bad(`bad-binding:${JSON.stringify(value)}`, { ...begin, binding: value });
for (const [name, changes] of Object.entries({
  'media-type': { mediaType: 'image/gif' },
  empty: { byteLength: 0 },
  'too-long': { byteLength: CHAT_MEDIA_LIMITS.imageBytes + 1 },
  'too-wide': { width: CHAT_MEDIA_LIMITS.imageSide + 1 },
  'too-high': { height: CHAT_MEDIA_LIMITS.imageSide + 1 },
  'too-many-pixels': { width: 8192, height: 3907 },
  'short-digest': { digest: b64u(new Uint8Array(31)) },
  'padded-digest': { digest: `${digest}=` },
}))
  bad(`accepted-${name}`, { ...accepted, ...changes });
for (const seq of [-1, 1.5, CHAT_MEDIA_LIMITS.maxSequence + 1, '1']) {
  bad(`read-bad-sequence:${seq}`, { ...read, seq });
  bad(`chunk-bad-sequence:${seq}`, { ...chunk, seq });
}
for (const [seq, receivedBytes] of [
  [0, 1],
  [0, 32768],
  [1, 0],
  [1, 32767],
  [2, 32768],
  [CHAT_MEDIA_LIMITS.maxSequence, CHAT_MEDIA_LIMITS.imageBytes],
])
  bad(`read-bad-pair:${seq}-${receivedBytes}`, { ...read, seq, receivedBytes });
bad('read-too-many-bytes', { ...read, receivedBytes: CHAT_MEDIA_LIMITS.imageBytes + 1 });
for (const value of [
  '',
  b64u(new Uint8Array(15)),
  `${transferId}==`,
  `${transferId.slice(0, -1)}x`,
])
  bad(`bad-transfer:${value}`, { ...read, transferId: value });
bad('chunk-empty', { ...chunk, data: '' });
bad('chunk-too-long', { ...chunk, data: b64u(new Uint8Array(CHAT_MEDIA_LIMITS.chunkBytes + 1)) });
bad('chunk-padded', { ...chunk, data: 'AA==' });
bad('chunk-not-canonical', { ...chunk, data: 'AB' });
bad('unknown-code', { ...refused, code: 'integrity' });
bad('unknown-operation', { ...refused, operation: 'chat_media_items' });
bad('unknown-type', { ...cancel, type: 'chat_media_fetch_complete' });

const raw = JSON.stringify(begin);
for (const [name, text] of [
  ['duplicate-member', raw.replace('"ref":', '"ref":"a","ref":')],
  ['escaped-duplicate-member', raw.replace('"ref":', '"ref":"a","r\\u0065f":')],
  ['duplicate-type', raw.replace('{', '{"type":"answer",')],
  ['lone-surrogate', raw.replace('11112233', '\\ud800')],
  ['trailing-data', `${raw}{}`],
  ['truncated', raw.slice(0, -1)],
  ['leading-bom', `\uFEFF${raw}`],
  ['array', `[${raw}]`],
  ['empty', ''],
  ['null', 'null'],
  ['oversized-frame', raw + ' '.repeat(CHAT_MEDIA_LIMITS.frameBytes)],
] as const)
  negative.push({ name, raw: text });
const cut = raw.indexOf('claude');
negative.push({
  name: 'invalid-utf8',
  bytes: [...Buffer.from(raw.slice(0, cut)), 0xff, ...Buffer.from(raw.slice(cut))],
});

writeFileSync(
  new URL('./vectors.json', import.meta.url),
  `${JSON.stringify({ version: 1, positive, negative }, null, 1)}\n`,
);
