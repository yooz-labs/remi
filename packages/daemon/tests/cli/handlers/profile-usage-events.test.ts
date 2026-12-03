import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ProtocolMessage, deserialize, generateId, relayV2, serialize } from '@remi/shared';
import { createProfileUsageHandlers } from '../../../src/cli/handlers/profile-usage-events.ts';
import { parseProfiles } from '../../../src/profiles/profile-config.ts';
import { ClaudeSessionUsage, readProfileLimitWait } from '../../../src/profiles/session-usage.ts';
import { UsageRefreshMailbox } from '../../../src/profiles/usage-refresh-mailbox.ts';
import { UsageRefresh } from '../../../src/profiles/usage-refresh.ts';
import { UsageStore } from '../../../src/profiles/usage-store.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-usage-handler-'));
  dirs.push(root);
  const store = new UsageStore(root);
  const refresh = new UsageRefresh(new UsageRefreshMailbox(root), store, () => []);
  const sent: { id: string; message: ProtocolMessage }[] = [];
  let profiles = parseProfiles(undefined);
  const failures: unknown[] = [];
  const reads = { policy: 0, candidates: 0 };
  const handler = createProfileUsageHandlers({
    profiles: () => {
      reads.policy++;
      return profiles;
    },
    store: () => store,
    refresh: () => refresh,
    candidates: (current) => {
      expect(current).toBe(profiles);
      reads.candidates++;
      return new Map();
    },
    logFailure: (error) => failures.push(error),
    send: (id, message) => {
      sent.push({ id, message });
      return true;
    },
  });
  function setProfiles(raw: Record<string, unknown>) {
    profiles = parseProfiles(raw);
  }
  const spec = (id: string, expects = 'subscription') => ({ expects, dir: path.join(root, id) });
  return { root, store, handler, sent, setProfiles, spec, failures, reads };
}

test('usage response and unicast replacement obey current visibility and recheck after refresh', async () => {
  const { store, handler, sent, setProfiles, spec } = fixture();
  const work = { label: 'Work', claude: spec('work-claude'), codex: spec('work-codex') };
  setProfiles({
    work,
    other: { label: 'Other', codex: spec('other') },
    hidden: { label: 'private_hidden_label', remote_visible: false, codex: spec('hidden') },
    metered: { label: 'Metered', codex: spec('metered', 'api_key') },
  });
  const at = 1767225600123;
  const key = 'b'.repeat(64);
  store.mergeCodexRead('work', 0, at, key, {
    ordinaryUsageAllowed: { value: false, observedAt: at },
  });
  store.mergeCodexRead('other', 0, at, key, {
    ordinaryUsageAllowed: { value: null, observedAt: at },
  });
  store.mergeCodexRead('hidden', 0, at, key, {});
  store.mergeClaude('work', 0, { fiveHour: { capturedAt: at, usedPercentage: 12 } });
  const client = generateId();
  const second = generateId();
  const request = generateId();
  let admitted = true;
  try {
    handler.onProfileUsageRequest(second, request, () => false);
    handler.onProfileUsageRequest(client, request, () => admitted);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: client,
      message: {
        type: 'profile_usage_response',
        requestId: request,
        profiles: [
          { id: 'default', billing: 'unknown', refreshSource: null },
          {
            id: 'work',
            windows: [{ source: 'claude' }],
            sameAccountAs: ['other'],
            ordinaryUsageAllowed: false,
          },
          { id: 'other', sameAccountAs: ['work'], ordinaryUsageAllowed: null },
          { id: 'metered', billing: 'api_key', refreshSource: null, windows: [] },
        ],
      },
    });
    expect(JSON.stringify(sent)).not.toContain('hidden');
    expect(JSON.stringify(sent)).not.toContain(key);
    await handler.onProfileUsageRefreshRequest(client, request, 'hidden', () => true);
    await handler.onProfileUsageRefreshRequest(client, request, 'missing', () => true);
    const normalize = (message: ProtocolMessage | undefined) => {
      if (message?.type !== 'error') throw new Error('missing correlated refusal');
      return {
        requestId: message.details?.['requestId'],
        code: message.code,
        message: message.message,
      };
    };
    expect(normalize(sent[1]?.message)).toEqual(normalize(sent[2]?.message));
    expect(normalize(sent[1]?.message).requestId).toBe(request);
    handler.onProfileUsageRequest(second, generateId(), () => true);
    handler.forget(second);
    setProfiles({ work });
    handler.tick();
    expect(sent.at(-1)).toMatchObject({
      id: client,
      message: { type: 'profile_usage_update', profiles: [{ id: 'default' }, { id: 'work' }] },
    });
    expect(JSON.stringify(sent.at(-1))).not.toContain('sameAccountAs');
    const count = sent.length;
    handler.tick();
    expect(sent).toHaveLength(count);
    const pending = handler.onProfileUsageRefreshRequest(client, request, 'work', () => true);
    setProfiles({});
    await pending;
    expect(normalize(sent.at(-1)?.message)).toEqual(normalize(sent[1]?.message));
    handler.tick();
    expect(sent.at(-1)?.message).toMatchObject({
      type: 'profile_usage_update',
      profiles: [{ id: 'default' }],
    });
    setProfiles({ work: { ...work, warn_percent: 100 } });
    const beforePolicyError = sent.length;
    handler.tick();
    expect(sent).toHaveLength(beforePolicyError);
    admitted = false;
    const untilRevocation = sent.length;
    setProfiles({ work });
    handler.tick();
    expect(sent).toHaveLength(untilRevocation);
  } finally {
    handler.forget(client);
    handler.forget(second);
  }
});

test('a maximum 33-row snapshot with 16 two-window buckets per row fits the relay frame', () => {
  const { store, handler, sent, setProfiles, spec } = fixture();
  const names = Array.from(
    { length: 32 },
    (_, index) => `profile-${String(index).padStart(2, '0')}-${'x'.repeat(21)}`,
  );
  setProfiles(
    Object.fromEntries(
      names.map((id) => [
        id,
        {
          label: '\u{20BB7}'.repeat(64),
          claude: spec(`${id}-claude`),
          codex: spec(id),
        },
      ]),
    ),
  );
  const at = 1767225600123;
  const window = {
    usedPercent: { value: 99.99, observedAt: at },
    resetsAt: { value: 1767236400, observedAt: at },
    windowDurationMins: { value: 10080, observedAt: at },
  };
  const buckets = Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => [
      `bucket${index.toString().padStart(2, '0')}${'X'.repeat(56)}`,
      { primary: window, secondary: window },
    ]),
  );
  for (const id of ['default', ...names]) {
    store.mergeClaude(id, 0, {
      fiveHour: { capturedAt: at, usedPercentage: 25, resetsAt: 1767236400 },
      sevenDay: { capturedAt: at, usedPercentage: 30, resetsAt: 1767236400 },
    });
    store.mergeCodexRead(id, 0, at, 'a'.repeat(64), {
      primary: window,
      secondary: window,
      buckets,
    });
  }
  const client = generateId();
  try {
    handler.onProfileUsageRequest(client, generateId(), () => true);
    const frame = sent[0]?.message;
    if (frame?.type !== 'profile_usage_response') throw new Error('missing usage fixture');
    expect(frame.profiles).toHaveLength(33);
    expect(
      frame.profiles.every((row) => row.buckets?.length === 16 && row.windows.length === 4),
    ).toBe(true);
    const wire = serialize(frame);
    const bytes = Buffer.byteLength(wire);
    expect(bytes).toBeLessThan(relayV2.MAX_PLAINTEXT);
    expect(deserialize(wire)).toEqual(frame);
    console.log(`Maximum profile usage snapshot: ${bytes} bytes of ${relayV2.MAX_PLAINTEXT}`);
  } finally {
    handler.forget(client);
  }
});

test('a wait is projected only for its current binding, profile and writer', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-live-wait-'));
  dirs.push(root);
  const store = new UsageStore(root);
  const sessionId = generateId();
  const binding = generateId();
  const before = new ClaudeSessionUsage(root, 'work', sessionId, store);
  const wait = { since: 1767225600000, continuesAt: 1767236400000 };
  before.setWait({ ...wait, binding });
  expect(readProfileLimitWait(root, sessionId, 'work', binding)).toEqual(wait);
  expect(readProfileLimitWait(root, sessionId, 'work', generateId())).toBeUndefined();
  expect(readProfileLimitWait(root, sessionId, 'other', binding)).toBeUndefined();
  const after = new ClaudeSessionUsage(root, 'work', sessionId, store);
  before.setWait({ ...wait, binding });
  expect(readProfileLimitWait(root, sessionId, 'work', binding)).toBeUndefined();
  after.close();
  before.close();
});

test('a corrupt row is isolated and bad policy refuses a request without broadcasting', async () => {
  const { root, handler, sent, setProfiles, spec, failures } = fixture();
  const work = { label: 'Work', claude: spec('work') };
  setProfiles({ work, broken: { label: 'Broken', codex: spec('broken') } });
  fs.writeFileSync(path.join(root, 'profile-usage', 'snapshots', 'broken.json'), '{', {
    mode: 0o600,
  });
  const client = generateId();
  try {
    handler.onProfileUsageRequest(client, generateId(), () => true);
    expect(sent.at(-1)?.message).toMatchObject({
      type: 'profile_usage_response',
      profiles: [{ id: 'default' }, { id: 'work' }],
    });
    const count = sent.length;
    setProfiles({ work: { ...work, warn_percent: 100 } });
    handler.tick();
    expect(sent).toHaveLength(count);
    const requestId = generateId();
    handler.onProfileUsageRequest(client, requestId, () => true);
    expect(sent.at(-1)?.message).toMatchObject({
      type: 'error',
      code: 'PROFILE_UNAVAILABLE',
      details: { requestId },
    });
    const refreshId = generateId();
    await handler.onProfileUsageRefreshRequest(client, refreshId, 'work', () => true);
    expect(sent.at(-1)?.message).toMatchObject({
      type: 'error',
      code: 'PROFILE_UNAVAILABLE',
      details: { requestId: refreshId },
    });
    expect(failures).toHaveLength(1);
  } finally {
    handler.forget(client);
  }
});

test('one profile snapshot reads policy and groups candidates once at any row count', () => {
  const { handler, reads, setProfiles, spec, sent } = fixture();
  const client = generateId();
  try {
    for (const count of [1, 8, 32]) {
      setProfiles(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `work-${i}`,
            { label: 'Work', claude: spec(`work-${i}`) },
          ]),
        ),
      );
      reads.policy = 0;
      reads.candidates = 0;
      handler.onProfileUsageRequest(client, generateId(), () => true);
      expect(reads).toEqual({ policy: 1, candidates: 1 });
      const response = sent.at(-1)?.message;
      if (response?.type !== 'profile_usage_response') throw new Error('missing usage response');
      expect(response.profiles).toHaveLength(count + 1);
    }
  } finally {
    handler.forget(client);
  }
});
