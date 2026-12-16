/**
 * The hub settings wire (#1805, ADR 0052): requests decode strictly, responses and
 * `hub_status.keepAwake` decode tolerantly, and the golden fixtures are what the factories build.
 */

import { describe, expect, expectTypeOf, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONFIG_CAPABILITY,
  KEEP_AWAKE_STATUS_CAPABILITY,
  PROTOCOL_CAPABILITIES,
  hubSupport,
} from '../src/protocol-version.ts';
import {
  CONFIG_WIRE_LIMITS,
  MESSAGE_DIRECTION,
  createConfigReadRequest,
  createConfigWriteRequest,
  createHubStatus,
  decodeConfigRequest,
  deserialize,
  isValidConfigResponse,
  isValidMessage,
  serialize,
} from '../src/protocol.ts';

const FIXTURES = join(import.meta.dir, 'fixtures', 'protocol');
const fixture = (name: string): string => readFileSync(join(FIXTURES, `${name}.json`), 'utf8');
const REVISION = 'a'.repeat(43);
const envelope = {
  id: 'b4b5f1c8-55c8-4f4e-9b0e-2c8f0f6f2a10',
  timestamp: '2026-12-16T00:00:00.000Z',
};

describe('config requests decode strictly', () => {
  test('the factories round-trip through deserialize', () => {
    const read = createConfigReadRequest();
    expect(deserialize(serialize(read))).toEqual(read);
    const write = createConfigWriteRequest(REVISION, [
      { key: 'awake.level1', value: false },
      { key: 'display.max_bullet_length', reset: true },
    ]);
    expect(deserialize(serialize(write))).toEqual(write);
    const dry = createConfigWriteRequest(REVISION, [{ key: 'awake.ttl_minutes', value: 30 }], {
      dryRun: true,
    });
    expect(deserialize(serialize(dry))).toEqual(dry);
  });

  test('extra members, wrong types and out-of-bound shapes are refused', () => {
    const base = {
      type: 'config_write_request',
      ...envelope,
      revision: REVISION,
      changes: [{ key: 'awake.ttl_minutes', value: 30 }],
    };
    expect(decodeConfigRequest(JSON.stringify(base))).not.toBeNull();
    const refused: unknown[] = [
      { ...base, extra: 1 },
      { ...base, revision: 'short' },
      { ...base, revision: `${REVISION}=` },
      { ...base, dryRun: 'yes' },
      { ...base, changes: [] },
      {
        ...base,
        changes: Array.from({ length: CONFIG_WIRE_LIMITS.maxChanges + 1 }, () => ({
          key: 'awake.ttl_minutes',
          value: 30,
        })),
      },
      { ...base, changes: [{ key: 'awake.ttl_minutes' }] },
      { ...base, changes: [{ key: 'awake.ttl_minutes', reset: false }] },
      { ...base, changes: [{ key: 'awake.ttl_minutes', value: 30, reset: true }] },
      { ...base, changes: [{ key: 'awake.ttl_minutes', value: '30' }] },
      { ...base, changes: [{ key: 'awake.ttl_minutes', value: null }] },
      { ...base, changes: [{ key: 'x'.repeat(CONFIG_WIRE_LIMITS.keyLength + 1), value: 1 }] },
      { ...base, changes: [{ key: '', value: 1 }] },
      { type: 'config_read_request', ...envelope, extra: true },
      { type: 'config_read_request', id: envelope.id },
      { type: 'config_read_request', ...envelope, timestamp: 'yesterday' },
    ];
    for (const value of refused) {
      expect(decodeConfigRequest(JSON.stringify(value)), JSON.stringify(value)).toBeNull();
      expect(deserialize(JSON.stringify(value))).toBeNull();
    }
  });

  test('a duplicated member name or an oversized frame is refused before any field is read', () => {
    const duplicate = `{"type":"config_read_request","id":"${envelope.id}","id":"${envelope.id}","timestamp":"${envelope.timestamp}"}`;
    expect(decodeConfigRequest(duplicate)).toBeNull();
    expect(deserialize(duplicate)).toBeNull();
    const padded = JSON.stringify({
      type: 'config_write_request',
      ...envelope,
      revision: REVISION,
      changes: [{ key: 'awake.ttl_minutes', value: 30 }],
    }).replace('{', `{${' '.repeat(CONFIG_WIRE_LIMITS.requestBytes)}`);
    expect(decodeConfigRequest(padded)).toBeNull();
  });

  test('requests travel client to daemon, responses daemon to client', () => {
    expect(MESSAGE_DIRECTION.config_read_request).toBe('c2d');
    expect(MESSAGE_DIRECTION.config_write_request).toBe('c2d');
    expect(MESSAGE_DIRECTION.config_read_response).toBe('d2c');
    expect(MESSAGE_DIRECTION.config_write_response).toBe('d2c');
  });
});

describe('config responses decode tolerantly', () => {
  test('every golden response fixture decodes, including the error and invalid-file variants', () => {
    for (const name of [
      'config_read_response',
      'config_read_response_invalid_file',
      'config_write_response',
      'config_write_response_error',
    ]) {
      const decoded = deserialize(fixture(name));
      expect(decoded, name).not.toBeNull();
      expect(isValidConfigResponse(JSON.parse(fixture(name))), name).toBe(true);
    }
    for (const name of [
      'config_read_request',
      'config_write_request',
      'config_write_request_reset',
    ]) {
      expect(deserialize(fixture(name)), name).not.toBeNull();
    }
  });

  test('a newer hub’s extra fields, codes and setting types reach an older client', () => {
    const read = JSON.parse(fixture('config_read_response')) as Record<string, unknown>;
    const settings = read['settings'] as Record<string, unknown>[];
    const newer = {
      ...read,
      futureField: { nested: true },
      settings: [{ ...settings[0], type: 'duration', access: 'app-after-gate', hint: 'x' }],
    };
    expect(isValidConfigResponse(newer)).toBe(true);
    const error = JSON.parse(fixture('config_write_response_error')) as Record<string, unknown>;
    const unknownCode = { ...error, errors: [{ code: 'CONFIG_SOMETHING_NEW', message: 'later' }] };
    const write = deserialize(JSON.stringify(unknownCode));
    if (write?.type !== 'config_write_response' || write.ok) throw new Error('expected refusal');
    expect(write.errors[0]?.code).toBe('CONFIG_SOMETHING_NEW');
    expectTypeOf<(typeof write.errors)[number]['code']>().toEqualTypeOf<string>();

    const refusedRead = { ...read, ok: false, error: unknownCode.errors[0] };
    const refusal = deserialize(JSON.stringify(refusedRead));
    if (refusal?.type !== 'config_read_response' || refusal.ok) throw new Error('expected refusal');
    expect(refusal.error.code).toBe('CONFIG_SOMETHING_NEW');
    expectTypeOf(refusal.error.code).toEqualTypeOf<string>();

    const file = { exists: true, valid: false, error: unknownCode.errors[0] };
    const invalid = deserialize(JSON.stringify({ ...read, file }));
    if (invalid?.type !== 'config_read_response' || !invalid.ok) throw new Error('expected read');
    expect(invalid.file.error?.code).toBe('CONFIG_SOMETHING_NEW');
    expectTypeOf(invalid.file.error?.code).toEqualTypeOf<string | undefined>();
  });

  test('the invalid-file fixture includes the setting named by its diagnostic', () => {
    const invalid = deserialize(fixture('config_read_response_invalid_file'));
    if (invalid?.type !== 'config_read_response' || !invalid.ok) throw new Error('expected read');
    expect(invalid.file.error?.key).toBe('awake.ttl_minutes');
    expect(invalid.settings.find((s) => s.key === invalid.file.error?.key)).toMatchObject({
      setInFile: true,
      invalidInFile: true,
      writable: false,
    });
  });

  test('a response missing a required field, or with oversized text, is dropped', () => {
    const read = JSON.parse(fixture('config_read_response')) as Record<string, unknown>;
    const { canWrite: _canWrite, ...missing } = read;
    expect(isValidConfigResponse(missing)).toBe(false);
    const long = {
      ...read,
      file: { exists: true, valid: false, error: { code: 'X', message: 'y'.repeat(5000) } },
    };
    expect(isValidConfigResponse(long)).toBe(false);
    const tooMany = { ...read, unknownKeys: Array.from({ length: 17 }, (_, i) => `k${i}`) };
    expect(isValidConfigResponse(tooMany)).toBe(false);
  });

  test('no golden settings frame carries a path or a value outside the registry tables', () => {
    for (const name of ['config_read_response', 'config_read_response_invalid_file']) {
      const text = fixture(name);
      expect(text).not.toContain('/Users/');
      expect(text).not.toContain('telegram');
      expect(text).not.toContain('bot_token');
    }
  });
});

describe('hub_status.keepAwake', () => {
  test('the baseline hub_status stays without keepAwake; the variant carries only codes and a count', () => {
    expect(JSON.parse(fixture('hub_status'))).not.toHaveProperty('keepAwake');
    const status = JSON.parse(fixture('hub_status_keep_awake')) as Record<string, unknown>;
    expect(status['keepAwake']).toEqual({ level1: 'holding', level1Sessions: 1 });
    expect(deserialize(fixture('hub_status_keep_awake'))).not.toBeNull();
  });

  test('an unknown level1 value is kept for the client; malformed values are dropped', () => {
    const base = createHubStatus({
      localClients: 1,
      remoteClients: 0,
      sessions: 0,
      hubVersion: '1',
    });
    const newer = deserialize(
      JSON.stringify({ ...base, keepAwake: { level1: 'lid-closed-later' } }),
    );
    if (newer?.type !== 'hub_status') throw new Error('expected hub status');
    expect(newer.keepAwake?.level1).toBe('lid-closed-later');
    expectTypeOf(newer.keepAwake?.level1).toEqualTypeOf<string | undefined>();
    for (const keepAwake of [
      { level1: 'holding', level1Sessions: -1 },
      { level1: 'holding', level1Sessions: 1.5 },
      { level1: '' },
      { level1Sessions: 1 },
      'holding',
    ]) {
      expect(isValidMessage({ ...base, keepAwake }), JSON.stringify(keepAwake)).toBe(false);
    }
  });
});

describe('the capabilities', () => {
  test('both are documented, and a client needing them is told which side to update', () => {
    expect(PROTOCOL_CAPABILITIES[CONFIG_CAPABILITY]).toBe(
      'change keep-awake and display settings on this machine',
    );
    expect(PROTOCOL_CAPABILITIES[KEEP_AWAKE_STATUS_CAPABILITY]).toBe(
      'show whether this Mac is kept awake',
    );
    const ack = JSON.parse(fixture('hello_ack_config'));
    expect(hubSupport(ack, [CONFIG_CAPABILITY, KEEP_AWAKE_STATUS_CAPABILITY])).toEqual({
      supported: true,
    });
    const older = JSON.parse(fixture('hello_ack'));
    const support = hubSupport(older, [CONFIG_CAPABILITY]);
    expect(support.supported).toBe(false);
    if (!support.supported) expect(support.missing).toEqual([CONFIG_CAPABILITY]);
  });
});
