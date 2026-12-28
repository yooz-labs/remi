/**
 * The settings writer (#1805, ADR 0052) on real files: the read model, the keyed revision, the
 * table-scoped line editor and the strict config transaction. The real loader, smol-toml and
 * `editConfigFile` run in every case; `authorize` passes straight through unless a test is about
 * authority.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigChange, ConfigFileErrorCode } from '@remi/shared';
import { generateDefaultConfig, parseConfigText } from '../../src/config/config.ts';
import { SETTING_KEYS, settingDefinition } from '../../src/config/settings-registry.ts';
import {
  buildCandidate,
  configRevision,
  newRevisionKey,
  readSettings,
  validateChanges,
  writeSettings,
} from '../../src/config/settings-writer.ts';
import { LEVEL2_DEFAULTS, LEVEL2_SETTING_KEYS } from '../../src/power/level2-settings.ts';
import { editConfigFile } from '../../src/profiles/config-edit.ts';

const SENTINEL = 'sentinel-not-a-token';
let directory: string;
let configPath: string;
const key = newRevisionKey();

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-settings-writer-'));
  configPath = path.join(directory, 'config.toml');
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const pass = <T>(effect: () => T): T | null => effect();
const put = (text: string) => fs.writeFileSync(configPath, text, { mode: 0o600 });
const bytes = () => fs.readFileSync(configPath, 'utf8');
const read = (canWrite = true, env: Record<string, string | undefined> = {}) =>
  readSettings({ configPath, revisionKey: key, canWrite, env });
const write = (
  changes: readonly ConfigChange[],
  options: { revision?: string; dryRun?: boolean; authorize?: typeof pass } = {},
) =>
  writeSettings({
    configPath,
    revisionKey: key,
    revision: options.revision ?? read().revision,
    dryRun: options.dryRun ?? false,
    changes,
    authorize: options.authorize ?? pass,
  });
const loaded = () => parseConfigText(bytes(), 'config.toml').config;
const setting = (name: string) => read().settings.find((s) => s.key === name);
const codes = (outcome: ReturnType<typeof write>) =>
  outcome.ok ? [] : outcome.errors.map((e) => ({ code: e.code, key: e.key }));
const leftovers = () =>
  fs.readdirSync(directory).filter((n) => n.endsWith('.tmp') || n.endsWith('.lock'));

describe('read model', () => {
  test('a missing file serves every registry key at its default', () => {
    const model = read();
    expect(model.file).toEqual({ exists: false, valid: true });
    expect(model.settings.map((s) => s.key)).toEqual([...SETTING_KEYS]);
    for (const s of model.settings) {
      expect(s.value).toBe(s.default);
      expect(s.setInFile).toBe(false);
      expect(s.modified).toBe(false);
      expect(s.writable).toBe(true);
    }
    expect(model.unknownKeys).toEqual([]);
  });

  test('revisions: absent, empty and other-key digests all differ; the same bytes give the same one', () => {
    const absent = read().revision;
    put('');
    const empty = read().revision;
    expect(absent).not.toBe(empty);
    expect(read().revision).toBe(empty);
    expect(configRevision(newRevisionKey(), { kind: 'present', bytes: Buffer.from('') })).not.toBe(
      empty,
    );
    expect(empty).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('writable follows the grant and the file loading', () => {
    put('[awake]\nttl_minutes = 25\n');
    expect(read(false).settings.every((s) => !s.writable)).toBe(true);
    expect(read(true).settings.every((s) => s.writable)).toBe(true);
    put('[awake]\nttl_minutes = 0\n');
    expect(read(true).settings.every((s) => !s.writable)).toBe(true);
    expect(setting('awake.ttl_minutes')).toMatchObject({
      setInFile: true,
      invalidInFile: true,
      writable: false,
    });
  });

  test('configured values, setInFile and modified', () => {
    put('[awake]\nttl_minutes = 20\nquestion_hold_minutes = 45\n');
    expect(setting('awake.ttl_minutes')).toMatchObject({
      value: 20,
      setInFile: true,
      modified: false,
    });
    expect(setting('awake.question_hold_minutes')).toMatchObject({
      value: 45,
      setInFile: true,
      modified: true,
    });
  });

  test('REMI_MAX_BULLET_LENGTH is reported by name only, and only when the loader would use it', () => {
    const value = '98765';
    const model = read(true, { REMI_MAX_BULLET_LENGTH: value });
    expect(model.settings.find((s) => s.key === 'display.max_bullet_length')?.overriddenBy).toBe(
      'environment',
    );
    expect(JSON.stringify(model)).not.toContain(value);
    for (const env of [{}, { REMI_MAX_BULLET_LENGTH: 'abc' }, { REMI_MAX_BULLET_LENGTH: '-1' }]) {
      const s = read(true, env).settings.find((s) => s.key === 'display.max_bullet_length');
      expect(s?.overriddenBy).toBeUndefined();
    }
  });

  test('invalid files map to fixed codes without loader text, file content or the path', () => {
    const cases: Array<[string, { code: ConfigFileErrorCode; key?: string }]> = [
      [`this is = not [toml ${SENTINEL}`, { code: 'CONFIG_PARSE_FAILED' }],
      [
        `[awake]\nttl_minutes = 0\n[x]\ny = "${SENTINEL}"\n`,
        { code: 'CONFIG_SETTING_INVALID', key: 'awake.ttl_minutes' },
      ],
      [`[awake]\n${SENTINEL.replaceAll('-', '_')} = 1\n`, { code: 'CONFIG_UNKNOWN_SETTING' }],
      [`[auth]\nenabled = "${SENTINEL}"\n`, { code: 'CONFIG_INVALID' }],
    ];
    for (const [text, error] of cases) {
      put(text);
      const model = read();
      expect(model.file.exists).toBe(true);
      expect(model.file.valid).toBe(false);
      expect(model.file.error?.code).toBe(error.code);
      expect(model.file.error?.key).toBe(error.key);
      const json = JSON.stringify(model);
      expect(json).not.toContain(SENTINEL);
      expect(json).not.toContain(SENTINEL.replaceAll('-', '_'));
      expect(json).not.toContain(directory);
      expect(model.settings.every((s) => s.value === s.default && !s.writable)).toBe(true);
    }
  });

  test('a symlinked config.toml is unsupported and its target is not read into the model', () => {
    const target = path.join(directory, 'real.toml');
    fs.writeFileSync(target, `[display]\n${SENTINEL.replaceAll('-', '_')} = 1\n`);
    fs.symlinkSync(target, configPath);
    const model = read();
    expect(model.file).toMatchObject({ valid: false, error: { code: 'CONFIG_UNSUPPORTED_FILE' } });
    expect(model.unknownKeys).toEqual([]);
    expect(JSON.stringify(model)).not.toContain(directory);
  });

  test.each(['invalid UTF-8', 'directory'])(
    '%s config.toml is refused on read and write',
    (kind) => {
      if (kind === 'invalid UTF-8') fs.writeFileSync(configPath, Buffer.from([0xff]));
      else fs.mkdirSync(configPath);
      const model = read();
      expect(model.file).toMatchObject({
        exists: true,
        valid: false,
        error: { code: 'CONFIG_UNSUPPORTED_FILE' },
      });
      const changes = [{ key: 'awake.ttl_minutes', value: 30 }];
      for (const dryRun of [false, true]) {
        expect(codes(write(changes, { revision: model.revision, dryRun }))).toEqual([
          { code: 'CONFIG_UNSUPPORTED_FORM', key: undefined },
        ]);
      }
      if (kind === 'invalid UTF-8')
        expect(fs.readFileSync(configPath)).toEqual(Buffer.from([0xff]));
      else expect(fs.readdirSync(configPath)).toEqual([]);
      expect(leftovers()).toEqual([]);
    },
  );

  test('unknown [display] keys: safe names only, never values, at most sixteen', () => {
    const extra = Array.from({ length: 20 }, (_, i) => `extra_${i} = "${SENTINEL}"`).join('\n');
    put(
      `[display]\nmax_bullet_length = 200\n"bad key" = "${SENTINEL}"\n${'l'.repeat(65)} = 1\n${extra}\n`,
    );
    const model = read();
    expect(model.unknownKeys).toHaveLength(16);
    expect(model.unknownKeys[0]).toBe('extra_0');
    expect(model.unknownKeys).not.toContain('bad key');
    expect(model.unknownKeys.some((n) => n.length > 64)).toBe(false);
    expect(JSON.stringify(model)).not.toContain(SENTINEL);
  });

  test('secrets and profiles never reach the read model', () => {
    put(
      [
        '[telegram]',
        `bot_token = "${SENTINEL}"`,
        '[profiles.work]',
        `label = "Work ${SENTINEL}"`,
        '[profiles.work.claude]',
        'expects = "subscription"',
        '[daemon]',
        'bind = "127.0.0.1"',
        '[awake]',
        'ttl_minutes = 25',
        '',
      ].join('\n'),
    );
    const json = JSON.stringify(read());
    for (const forbidden of [SENTINEL, 'telegram', 'profiles.work', 'bind', directory]) {
      expect(json).not.toContain(forbidden);
    }
  });
});

describe('validation before the file', () => {
  test('Level 2 settings are absent from reads and unwritable', () => {
    const original = [
      '[awake]',
      'ttl_minutes = 25',
      ...LEVEL2_SETTING_KEYS.map((name) => `${name} = ${JSON.stringify(LEVEL2_DEFAULTS[name])}`),
      '',
    ].join('\n');
    put(original);
    const model = read();
    expect(model.file).toEqual({ exists: true, valid: true });
    expect(model.unknownKeys).toEqual([]);
    for (const name of LEVEL2_SETTING_KEYS) {
      const key = `awake.${name}`;
      expect(model.settings.some((setting) => setting.key === key)).toBe(false);
      expect(codes(write([{ key, reset: true }], { revision: model.revision }))).toEqual([
        { code: 'CONFIG_KEY_NOT_WRITABLE', key: undefined },
      ]);
    }
    expect(bytes()).toBe(original);
  });

  test('registry keys, distinct keys, typed values, at most sixteen', () => {
    expect(validateChanges([{ key: 'awake.ttl_minutes', value: 30 }]).ok).toBe(true);
    const outside = validateChanges([{ key: 'telegram.bot_token', value: 1 }]);
    expect(outside).toMatchObject({ ok: false, errors: [{ code: 'CONFIG_KEY_NOT_WRITABLE' }] });
    if (!outside.ok) expect(outside.errors[0]?.key).toBeUndefined();
    expect(
      validateChanges([
        { key: 'awake.ttl_minutes', value: 30 },
        { key: 'awake.ttl_minutes', reset: true },
      ]),
    ).toMatchObject({
      ok: false,
      errors: [{ code: 'CONFIG_VALUE_INVALID', key: 'awake.ttl_minutes' }],
    });
    expect(validateChanges([{ key: 'awake.level1', value: 1 }])).toMatchObject({
      ok: false,
      errors: [{ code: 'CONFIG_VALUE_INVALID', key: 'awake.level1' }],
    });
    const many = Array.from({ length: 17 }, () => ({ key: 'awake.ttl_minutes', value: 30 }));
    expect(validateChanges(many).ok).toBe(false);
  });
});

describe('dry run, no-op and creation', () => {
  test('a dry run validates and leaves bytes, mtime and revision as they were', () => {
    put('[awake]\nttl_minutes = 25\n');
    const before = read().revision;
    const mtime = fs.statSync(configPath).mtimeMs;
    const outcome = write([{ key: 'awake.ttl_minutes', value: 30 }], { dryRun: true });
    expect(outcome).toMatchObject({ ok: true, dryRun: true, committed: false, revision: before });
    expect(bytes()).toBe('[awake]\nttl_minutes = 25\n');
    expect(fs.statSync(configPath).mtimeMs).toBe(mtime);
    expect(codes(write([{ key: 'awake.ttl_minutes', value: 0 }], { dryRun: true }))).toEqual([
      { code: 'CONFIG_VALUE_INVALID', key: 'awake.ttl_minutes' },
    ]);
  });

  test('a dry run on a stale revision refuses with no file effect', () => {
    put('[awake]\nttl_minutes = 25\n');
    const revision = read().revision;
    const current = '[awake]\nttl_minutes = 30\n';
    put(current);
    const mtime = fs.statSync(configPath).mtimeMs;
    expect(
      codes(write([{ key: 'awake.ttl_minutes', value: 40 }], { revision, dryRun: true })),
    ).toEqual([{ code: 'CONFIG_CONFLICT', key: undefined }]);
    expect(bytes()).toBe(current);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtime);
  });

  test('setting an equivalent parsed value preserves bytes, revision and mtime', () => {
    const original = '[display]\nmax_bullet_length = 1_000 # keep\n';
    put(original);
    const revision = read().revision;
    const mtime = fs.statSync(configPath).mtimeMs;
    expect(write([{ key: 'display.max_bullet_length', value: 1000 }], { revision })).toMatchObject({
      ok: true,
      committed: false,
      revision,
      audit: [],
    });
    expect(bytes()).toBe(original);
    expect(read().revision).toBe(revision);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtime);
    expect(leftovers()).toEqual([]);
  });

  test('a dry run on a missing file leaves it absent and never asks for authority', () => {
    let asked = 0;
    const outcome = write([{ key: 'awake.ttl_minutes', value: 30 }], {
      dryRun: true,
      authorize: (effect) => {
        asked += 1;
        return effect();
      },
    });
    expect(outcome.ok).toBe(true);
    expect(asked).toBe(0);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  test('a reset with no assignment changes nothing, present or absent', () => {
    const resetOnMissing = write([{ key: 'awake.ttl_minutes', reset: true }]);
    expect(resetOnMissing).toMatchObject({ ok: true, committed: false });
    expect(fs.existsSync(configPath)).toBe(false);
    put('# mine\n[awake]\nlevel1 = true\n');
    const mtime = fs.statSync(configPath).mtimeMs;
    expect(write([{ key: 'awake.ttl_minutes', reset: true }])).toMatchObject({
      ok: true,
      committed: false,
    });
    expect(bytes()).toBe('# mine\n[awake]\nlevel1 = true\n');
    expect(fs.statSync(configPath).mtimeMs).toBe(mtime);
    expect(leftovers()).toEqual([]);
  });

  test('a set on a missing file creates the template at 0600 with the key under its commented default', () => {
    const outcome = write([{ key: 'awake.question_hold_minutes', value: 45 }]);
    expect(outcome).toMatchObject({ ok: true, committed: true });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    const lines = bytes().split('\n');
    const at = lines.indexOf('# question_hold_minutes = 30');
    expect(lines[at + 1]).toBe('question_hold_minutes = 45');
    expect(bytes()).toBe(
      generateDefaultConfig().replace(
        '# question_hold_minutes = 30\n',
        '# question_hold_minutes = 30\nquestion_hold_minutes = 45\n',
      ),
    );
    expect(loaded().awake.question_hold_minutes).toBe(45);
    if (outcome.ok) expect(outcome.revision).toBe(read().revision);
  });
});

describe('all or none', () => {
  const original = '[awake]\nttl_minutes = 25\n';
  test('one bad operation refuses the whole batch and leaves the bytes', () => {
    put(original);
    expect(
      codes(
        write([
          { key: 'awake.question_hold_minutes', value: 45 },
          { key: 'awake.ttl_minutes', value: 0 },
        ]),
      ),
    ).toEqual([{ code: 'CONFIG_VALUE_INVALID', key: 'awake.ttl_minutes' }]);
    expect(bytes()).toBe(original);

    put(`${original}[display]\n"max_bullet_length" = 10\n`);
    const quoted = bytes();
    expect(
      codes(
        write([
          { key: 'awake.ttl_minutes', value: 30 },
          { key: 'display.max_bullet_length', value: 0 },
        ]),
      ),
    ).toEqual([{ code: 'CONFIG_UNSUPPORTED_FORM', key: 'display.max_bullet_length' }]);
    expect(bytes()).toBe(quoted);
    expect(leftovers()).toEqual([]);
  });

  test('several operations commit together', () => {
    put(original);
    const outcome = write([
      { key: 'awake.ttl_minutes', reset: true },
      { key: 'awake.level1', value: false },
      { key: 'display.max_bullet_length', value: 0 },
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      committed: true,
      changes: [
        { key: 'awake.ttl_minutes', value: 20, reset: true, appliesAt: 'new-session' },
        { key: 'awake.level1', value: false, appliesAt: 'new-session' },
        { key: 'display.max_bullet_length', value: 0, appliesAt: 'new-session' },
      ],
      audit: [
        { key: 'awake.ttl_minutes', from: 25, to: 20, reset: true },
        { key: 'awake.level1', from: true, to: false, reset: false },
        { key: 'display.max_bullet_length', from: 500, to: 0, reset: false },
      ],
    });
    expect(bytes()).toBe('[awake]\nlevel1 = false\n\n[display]\nmax_bullet_length = 0\n');
  });
});

describe('byte identity', () => {
  test('writing an awake setting preserves comments and its siblings byte for byte', () => {
    const original =
      '[awake]\n# keep this note\nlevel1 = false # mine\nttl_minutes   = 25  # keep\nidle_grace_seconds = 90\n# end\n';
    put(original);
    expect(write([{ key: 'awake.ttl_minutes', value: 30 }])).toMatchObject({
      ok: true,
      committed: true,
    });
    expect(bytes()).toBe(original.replace('25  # keep', '30  # keep'));
  });

  test('CRLF: only the edited line changes and keeps its CRLF', () => {
    put('# top\r\n[awake]\r\nttl_minutes = 25\r\nlevel1 = true\r\n# end\r\n');
    expect(write([{ key: 'awake.ttl_minutes', value: 30 }]).ok).toBe(true);
    expect(bytes()).toBe('# top\r\n[awake]\r\nttl_minutes = 30\r\nlevel1 = true\r\n# end\r\n');
    expect(write([{ key: 'awake.idle_grace_seconds', value: 60 }]).ok).toBe(true);
    expect(bytes()).toBe(
      '# top\r\n[awake]\r\nttl_minutes = 30\r\nlevel1 = true\r\nidle_grace_seconds = 60\r\n# end\r\n',
    );
  });

  test('no final newline: a set keeps it absent, and a reset removes exactly one line', () => {
    put('[awake]\nlevel1 = true\nttl_minutes = 25');
    expect(write([{ key: 'awake.ttl_minutes', value: 30 }]).ok).toBe(true);
    expect(bytes()).toBe('[awake]\nlevel1 = true\nttl_minutes = 30');
    expect(write([{ key: 'awake.level1', reset: true }]).ok).toBe(true);
    expect(bytes()).toBe('[awake]\nttl_minutes = 30');
  });

  test('an inline comment on an edited assignment survives, as do comments above a reset', () => {
    put(
      '[display]\n# why I chose this\nmax_bullet_length = 200 # keep\nfuture = "x" # mine\n[awake]\n# above\nttl_minutes = 25\n# below\n',
    );
    expect(write([{ key: 'display.max_bullet_length', value: 0 }]).ok).toBe(true);
    expect(bytes()).toBe(
      '[display]\n# why I chose this\nmax_bullet_length = 0 # keep\nfuture = "x" # mine\n[awake]\n# above\nttl_minutes = 25\n# below\n',
    );
    expect(write([{ key: 'awake.ttl_minutes', reset: true }]).ok).toBe(true);
    expect(bytes()).toBe(
      '[display]\n# why I chose this\nmax_bullet_length = 0 # keep\nfuture = "x" # mine\n[awake]\n# above\n# below\n',
    );
  });

  test('editing display.max_bullet_length preserves unrelated display subtables byte for byte', () => {
    const subtable = '[display.experimental] # mine\r\n  value = "untouched"\r\n\r\n';
    const original = `${subtable}[display]\r\nmax_bullet_length = 200 # keep\r\n`;
    put(original);
    expect(write([{ key: 'display.max_bullet_length', value: 1000 }]).ok).toBe(true);
    expect(bytes()).toBe(original.replace('200', '1000'));
    put(subtable);
    expect(write([{ key: 'display.max_bullet_length', value: 1000 }]).ok).toBe(true);
    expect(bytes().startsWith(subtable)).toBe(true);
    expect(loaded().display.max_bullet_length).toBe(1000);
  });

  const corpus: Record<string, string> = {
    template: generateDefaultConfig(),
    'hand-edited': [
      '# my config',
      '',
      '[awake]   # trailing comment on the header',
      '  ttl_minutes   =   25   # spaced',
      '',
      '[display]',
      `unknown_thing = "${SENTINEL}"`,
      '',
      '[telegram]',
      `bot_token = "${SENTINEL}"`,
      '',
      '[profiles.work]',
      'label = "Work"',
      '[profiles.work.claude]',
      'expects = "subscription"',
      '',
    ].join('\n'),
    crlf: '[telegram]\r\nbot_token = "x"\r\n[awake]\r\nlevel1 = true\r\n[display]\r\nmax_bullet_length = 300\r\n',
    'no final newline': `[telegram]\nbot_token = "${SENTINEL}"\n[display]\nmax_bullet_length = 300`,
  };

  for (const [name, text] of Object.entries(corpus)) {
    test(`corpus "${name}": for every key, set then reset leaves every other byte identical`, () => {
      for (const settingKey of SETTING_KEYS) {
        const definition = settingDefinition(settingKey);
        if (!definition) throw new Error('missing definition');
        const value =
          definition.type === 'boolean' ? !definition.default : (definition.min as number) + 3;
        put(text);
        const before = text.split(/(?<=\n)/);
        expect(write([{ key: settingKey, value }]).ok).toBe(true);
        const afterSet = bytes();
        const setLines = afterSet.split(/(?<=\n)/);
        const assignment = new RegExp(`^[ \\t]*${definition.name}[ \\t]*=`);
        const kept = setLines.filter((l) => !assignment.test(l));
        const original = before.filter((l) => !assignment.test(l));
        if (before.some((line) => line.startsWith(`[${definition.table}]`))) {
          expect(kept).toEqual(original);
        } else {
          // The new table needs its own header and a separator from the old text.
          expect(kept.join('')).toBe(
            `${text}${text.endsWith('\n') ? '\n' : '\n\n'}[${definition.table}]\n`,
          );
        }
        expect(setLines.filter((l) => assignment.test(l))).toHaveLength(1);
        if (name === 'hand-edited' && settingKey === 'awake.ttl_minutes')
          expect(setLines.find((line) => assignment.test(line))).toBe(
            '  ttl_minutes   =   4   # spaced\n',
          );
        const loadedSet = parseConfigText(afterSet, 'config.toml').config as unknown as Record<
          string,
          Record<string, unknown>
        >;
        expect(loadedSet[definition.table]?.[definition.name]).toBe(value);
        expect(write([{ key: settingKey, reset: true }]).ok).toBe(true);
        const afterReset = bytes();
        expect(afterReset.split(/(?<=\n)/).some((l) => assignment.test(l))).toBe(false);
        // Removing the one assignment line from what the set produced gives the reset's bytes.
        expect(
          afterSet
            .split(/(?<=\n)/)
            .filter((l) => !assignment.test(l))
            .join(''),
        ).toBe(afterReset);
      }
    });
  }

  test('an existing assignment is edited in place: the set changes one line, the reset removes it', () => {
    const text = `# a\n[telegram]\nbot_token = "${SENTINEL}"\n[awake]\n# b\nttl_minutes = 25 # c\n# d\n`;
    put(text);
    expect(write([{ key: 'awake.ttl_minutes', value: 30 }]).ok).toBe(true);
    const lines = bytes().split('\n');
    const original = text.split('\n');
    expect(lines.length).toBe(original.length);
    const differing = lines.map((l, i) => (l === original[i] ? -1 : i)).filter((i) => i >= 0);
    expect(differing).toEqual([5]);
    expect(lines[5]).toBe('ttl_minutes = 30 # c');
    expect(write([{ key: 'awake.ttl_minutes', reset: true }]).ok).toBe(true);
    expect(bytes()).toBe(`# a\n[telegram]\nbot_token = "${SENTINEL}"\n[awake]\n# b\n# d\n`);
  });
});

describe('forms the editor refuses', () => {
  const refused: Record<string, string> = {
    'root dotted key': 'awake.ttl_minutes = 20\n',
    'inline table': 'awake = { ttl_minutes = 20 }\n',
    'quoted key in the table': '[awake]\n"ttl_minutes" = 20\n',
    'subtable at the target key': '[display.max_bullet_length]\nx = 1\n',
    'quoted header': '["awake"]\nlevel1 = true\n',
    'multi-line value': '[display]\nmax_bullet_length = [\n  1,\n]\n',
  };
  for (const [name, text] of Object.entries(refused)) {
    test(`${name}: CONFIG_UNSUPPORTED_FORM and no byte change`, () => {
      put(text);
      const target = text.includes('display')
        ? 'display.max_bullet_length'
        : text.includes('level1')
          ? 'awake.level1'
          : 'awake.ttl_minutes';
      const value = target === 'awake.level1' ? false : 30;
      const outcome = write([{ key: target, value }]);
      // Each form loads, so the refusal is the editor's, not the loader's.
      expect(() => parseConfigText(text, 'config.toml')).not.toThrow();
      expect(codes(outcome)).toEqual([{ code: 'CONFIG_UNSUPPORTED_FORM', key: target }]);
      expect(bytes()).toBe(text);
      expect(leftovers()).toEqual([]);
    });
  }

  test('a symlinked config.toml is refused and the link target is untouched', () => {
    const target = path.join(directory, 'real.toml');
    fs.writeFileSync(target, '[awake]\nttl_minutes = 25\n');
    fs.symlinkSync(target, configPath);
    const outcome = write([{ key: 'awake.ttl_minutes', value: 30 }], {
      revision: configRevision(key, { kind: 'unsupported' }),
    });
    expect(codes(outcome)[0]?.code).toBe('CONFIG_UNSUPPORTED_FORM');
    expect(fs.readFileSync(target, 'utf8')).toBe('[awake]\nttl_minutes = 25\n');
    expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
  });
});

describe('concurrency and authority', () => {
  test('a busy lock refuses the write and leaves the lock owner’s file intact', () => {
    const original = '[awake]\nttl_minutes = 25\n';
    put(original);
    const lock = `${configPath}.lock`;
    fs.writeFileSync(lock, 'existing edit', { mode: 0o600 });
    expect(codes(write([{ key: 'awake.ttl_minutes', value: 30 }]))).toEqual([
      { code: 'CONFIG_WRITE_FAILED', key: undefined },
    ]);
    expect(bytes()).toBe(original);
    expect(fs.readFileSync(lock, 'utf8')).toBe('existing edit');
  });

  test('two writers from one read: the first wins, the second is a conflict', () => {
    put('[awake]\nttl_minutes = 25\n');
    const revision = read().revision;
    expect(write([{ key: 'awake.ttl_minutes', value: 30 }], { revision }).ok).toBe(true);
    expect(codes(write([{ key: 'awake.ttl_minutes', value: 40 }], { revision }))).toEqual([
      { code: 'CONFIG_CONFLICT', key: undefined },
    ]);
    expect(bytes()).toBe('[awake]\nttl_minutes = 30\n');
  });

  test('an editor that changes the file before the locked read makes the write a conflict', () => {
    put('[awake]\nttl_minutes = 25\n');
    const revision = read().revision;
    const outcome = write([{ key: 'awake.ttl_minutes', value: 30 }], {
      revision,
      authorize: (effect) => {
        put('[awake]\nttl_minutes = 26\n');
        return effect();
      },
    });
    expect(codes(outcome)).toEqual([{ code: 'CONFIG_CONFLICT', key: undefined }]);
    expect(bytes()).toBe('[awake]\nttl_minutes = 26\n');
  });

  test('authority gone: CONFIG_NOT_PERMITTED and no file effect', () => {
    put('[awake]\nttl_minutes = 25\n');
    const outcome = write([{ key: 'awake.ttl_minutes', value: 30 }], { authorize: () => null });
    expect(codes(outcome)).toEqual([{ code: 'CONFIG_NOT_PERMITTED', key: undefined }]);
    expect(bytes()).toBe('[awake]\nttl_minutes = 25\n');
  });

  test('strict commit: a file replaced after the locked read refuses "changed" and keeps the replacer', () => {
    put('[awake]\nttl_minutes = 25\n');
    const outcome = editConfigFile({
      configPath,
      strict: true,
      plan: () => ({
        ok: true,
        tx: {
          nextText: '[awake]\nttl_minutes = 30\n',
          value: null,
          beforeRename: () => {
            const replacement = path.join(directory, 'replacement');
            fs.writeFileSync(replacement, '[awake]\nttl_minutes = 99\n');
            fs.renameSync(replacement, configPath);
          },
        },
      }),
    });
    expect(outcome).toMatchObject({ ok: false, code: 'changed' });
    expect(bytes()).toBe('[awake]\nttl_minutes = 99\n');
    expect(leftovers()).toEqual([]);
  });

  test('strict commit: a file that appears after an absent read refuses "exists" and is not clobbered', () => {
    const outcome = editConfigFile({
      configPath,
      strict: true,
      createParent: true,
      plan: ({ exists }) => {
        expect(exists).toBe(false);
        return {
          ok: true,
          tx: {
            nextText: '[awake]\nttl_minutes = 30\n',
            value: null,
            beforeRename: () => fs.writeFileSync(configPath, '# appeared\n'),
          },
        };
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(['changed', 'exists']).toContain(outcome.code as string);
    expect(bytes()).toBe('# appeared\n');
    expect(leftovers()).toEqual([]);
  });

  test('the profile mode (not strict) still follows a symlinked config', () => {
    const target = path.join(directory, 'real.toml');
    fs.writeFileSync(target, '[awake]\nttl_minutes = 25\n');
    fs.symlinkSync(target, configPath);
    const outcome = editConfigFile({
      configPath,
      plan: ({ existing }) => ({
        ok: true,
        tx: { nextText: existing.replace('25', '26'), value: 'done' },
      }),
    });
    expect(outcome).toEqual({ ok: true, value: 'done' });
    expect(fs.readFileSync(target, 'utf8')).toBe('[awake]\nttl_minutes = 26\n');
    expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
  });
});

describe('buildCandidate', () => {
  test('refuses a current file that does not load, and changes nothing for an absent reset', () => {
    const change = validateChanges([{ key: 'awake.ttl_minutes', value: 30 }]);
    if (!change.ok) throw new Error('invalid');
    expect(
      buildCandidate({ exists: true, text: '[awake]\nttl_minutes = 0\n' }, change.changes),
    ).toMatchObject({ ok: false, error: { code: 'CONFIG_FILE_INVALID' } });
    const reset = validateChanges([{ key: 'awake.ttl_minutes', reset: true }]);
    if (!reset.ok) throw new Error('invalid');
    expect(buildCandidate({ exists: false, text: '' }, reset.changes)).toEqual({
      ok: true,
      text: '',
    });
  });

  test('the whole candidate must load: a change that skipped the registry check is still refused', () => {
    const definition = settingDefinition('awake.ttl_minutes');
    if (!definition) throw new Error('missing registry entry');
    // Constructed directly, as if validateChanges had been bypassed: only the loader stops it.
    const unchecked = [{ definition, change: { key: definition.key, value: 0 } }];
    expect(
      buildCandidate({ exists: true, text: '[awake]\nttl_minutes = 20\n' }, unchecked),
    ).toMatchObject({
      ok: false,
      error: { code: 'CONFIG_VALUE_INVALID', key: 'awake.ttl_minutes' },
    });
  });
});

describe('the registry check is load-bearing where the loader is tolerant', () => {
  test('[display] values the loader would accept are refused by the registry and never written', () => {
    put('[display]\nmax_bullet_length = 200\n');
    const before = bytes();
    // The loader keeps old [display] files loading, whatever the value.
    expect(
      parseConfigText('[display]\nmax_bullet_length = -1\n', 'config.toml').config.display
        .max_bullet_length,
    ).toBe(-1);
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      const outcome = write([{ key: 'display.max_bullet_length', value }]);
      expect(outcome, String(value)).toMatchObject({
        ok: false,
        errors: [{ code: 'CONFIG_VALUE_INVALID', key: 'display.max_bullet_length' }],
      });
    }
    expect(bytes()).toBe(before);
  });
});
