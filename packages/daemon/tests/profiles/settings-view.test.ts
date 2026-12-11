import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROFILE_PATH_MARKER, generateId, serialize } from '@remi/shared';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { buildProfileSettingsResponse } from '../../src/profiles/settings-view.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function mkWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-settings-view-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

describe('buildProfileSettingsResponse', () => {
  test('projects allow/ask/deny with path replacement, hook counts, args, counts, and Codex values without reading secret keys', () => {
    const root = mkWorkspace();
    const claudeDir = path.join(root, 'claude');
    const codexDir = path.join(root, 'codex');
    fs.mkdirSync(claudeDir);
    fs.mkdirSync(codexDir);

    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_API_KEY: 'P2C-MARKER-SETENV' },
        apiKeyHelper: 'P2C-MARKER-HELPER',
        statusLine: { type: 'command', command: 'P2C-MARKER-STATUS' },
        permissions: {
          allow: ['Read(/private/tmp/P2C-MARKER-RULE/x)', 'Bash(npm run test)'],
          ask: ['Edit(~/notes.txt)'],
          deny: ['Write(//abs/P2C-MARKER-RULE/y)'],
        },
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'P2C-MARKER-HOOK-1' }] },
            {
              matcher: 'Read',
              hooks: [
                { type: 'command', command: 'P2C-MARKER-HOOK-2' },
                { type: 'command', command: 'P2C-MARKER-HOOK-3' },
              ],
            },
          ],
          Stop: [{ hooks: [{ type: 'command', command: 'P2C-MARKER-STOP' }] }],
        },
      }),
    );

    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      `approval_policy = "on-request"
sandbox_mode = "workspace-write"
model_provider = "openai"
model_providers = { custom = { env_key = "P2C-MARKER-CODEX-SECRET" } }
`,
    );

    const profiles = parseProfiles({
      default: 'work',
      work: {
        label: 'Work',
        harness: 'codex',
        remote_selectable: true,
        args: ['--add-dir=/private/tmp/P2C-MARKER-DIR/proj', '--model', 'sonnet'],
        folders: [path.join(root, 'repo-a'), path.join(root, 'repo-b')],
        env: { MY_VAR: 'P2C-MARKER-ENV', ANOTHER: 'val2' },
        claude: { dir: claudeDir, expects: 'gateway_key' },
        codex: { dir: codexDir, expects: 'subscription' },
      },
    });

    const response = buildProfileSettingsResponse(generateId(), 'work', profiles);
    expect(response).toMatchObject({
      type: 'profile_settings_response',
      profileId: 'work',
      defaultHarness: 'codex',
      harnesses: [
        { harness: 'claude', expects: 'gateway_key' },
        { harness: 'codex', expects: 'subscription' },
      ],
      args: [`--add-dir=${PROFILE_PATH_MARKER}`, '--model', 'sonnet'],
      envCount: 2,
      folderCount: 2,
      isMachineDefault: true,
      visible: true,
      selectable: true,
      rules: {
        claude: {
          allow: [`Read(${PROFILE_PATH_MARKER})`, 'Bash(npm run test)'],
          ask: [`Edit(${PROFILE_PATH_MARKER})`],
          deny: [`Write(${PROFILE_PATH_MARKER})`],
          hookCounts: { PreToolUse: 3, Stop: 1 },
        },
        codex: {
          approvalPolicy: 'on-request',
          sandboxMode: 'workspace-write',
          modelProvider: 'openai',
        },
      },
    });
    expect(response.rulesError).toBeUndefined();
    expect(response.rulesTruncated).toBeUndefined();

    const text = serialize(response);
    for (const marker of [
      'P2C-MARKER-SETENV',
      'P2C-MARKER-HELPER',
      'P2C-MARKER-STATUS',
      'P2C-MARKER-RULE',
      'P2C-MARKER-HOOK',
      'P2C-MARKER-STOP',
      'P2C-MARKER-CODEX-SECRET',
      'P2C-MARKER-DIR',
      'P2C-MARKER-ENV',
      root,
    ]) {
      expect(text).not.toContain(marker);
    }
  });

  test('reports missing and invalid rules without partial harness rules', () => {
    const root = mkWorkspace();
    const missingDir = path.join(root, 'missing-claude');
    const invalidDir = path.join(root, 'invalid-claude');
    const wrongTypeDir = path.join(root, 'wrong-type-claude');
    const badCodexDir = path.join(root, 'bad-codex');
    for (const dir of [invalidDir, wrongTypeDir, badCodexDir]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(invalidDir, 'settings.json'), '{not json');
    fs.writeFileSync(
      path.join(wrongTypeDir, 'settings.json'),
      JSON.stringify({ permissions: { allow: 'Read(*)' } }),
    );
    fs.writeFileSync(path.join(badCodexDir, 'config.toml'), 'approval_policy = 123\n');

    const missingProfiles = parseProfiles({
      work: { label: 'Work', claude: { dir: missingDir, expects: 'subscription' } },
    });
    expect(buildProfileSettingsResponse(generateId(), 'work', missingProfiles)).toMatchObject({
      rulesError: { claude: 'missing' },
    });
    expect(
      buildProfileSettingsResponse(generateId(), 'work', missingProfiles).rules,
    ).toBeUndefined();

    for (const dir of [invalidDir, wrongTypeDir]) {
      const invalidProfiles = parseProfiles({
        work: {
          label: 'Work',
          claude: { dir, expects: 'subscription' },
          codex: { dir: badCodexDir, expects: 'subscription' },
        },
      });
      const res = buildProfileSettingsResponse(generateId(), 'work', invalidProfiles);
      expect(res.rulesError).toEqual({ claude: 'invalid', codex: 'invalid' });
      expect(res.rules).toBeUndefined();
    }
  });

  test('truncates longest rule lists from the end under 65536 bytes with rulesTruncated: true', () => {
    const root = mkWorkspace();
    const claudeDir = path.join(root, 'large-claude');
    fs.mkdirSync(claudeDir);
    const allow = Array.from({ length: 1200 }, (_, i) => `Bash(echo rule-${i}-${'x'.repeat(50)})`);
    const ask = ['Read(foo)'];
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ permissions: { allow, ask, deny: [] } }),
    );
    const profiles = parseProfiles({
      work: { label: 'Work', claude: { dir: claudeDir, expects: 'subscription' } },
    });
    const res = buildProfileSettingsResponse(generateId(), 'work', profiles);
    expect(res.rulesTruncated).toBe(true);
    expect(Buffer.byteLength(serialize(res), 'utf8')).toBeLessThanOrEqual(65536);
    expect(res.rules?.claude?.allow.length).toBeLessThan(allow.length);
    expect(res.rules?.claude?.ask).toEqual(['Read(foo)']);
  });

  test('answers built-in default, refuses hidden profiles, and fails closed on invalid profiles', () => {
    const root = mkWorkspace();
    const profiles = parseProfiles({
      work: {
        label: 'Work',
        remote_visible: false,
        claude: { dir: path.join(root, 'work-claude'), expects: 'subscription' },
      },
    });
    const defaultRes = buildProfileSettingsResponse(generateId(), 'default', profiles);
    expect(defaultRes).toMatchObject({
      profileId: 'default',
      harnesses: [],
      args: [],
      envCount: 0,
      folderCount: 0,
      isMachineDefault: true,
      visible: true,
      selectable: true,
    });
    expect(defaultRes.rules).toBeUndefined();

    expect(buildProfileSettingsResponse(generateId(), 'work', profiles)).toMatchObject({
      profileId: 'work',
      refused: 'unknown_profile',
    });
    expect(
      buildProfileSettingsResponse(generateId(), 'default', { error: 'broken config' }),
    ).toMatchObject({
      refused: 'profiles_invalid',
    });
  });
});
