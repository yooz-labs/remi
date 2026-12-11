import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROFILE_EMAIL_REFUSAL, type ProtocolMessage, generateId } from '@remi/shared';
import { createProfileStatusHandlers } from '../../src/cli/handlers/profile-status-events.ts';
import { runProfileCommand } from '../../src/profiles/cmd-profile.ts';
import { currentProfilesStrict } from '../../src/profiles/current-profiles.ts';
import { buildProfileGuideResponse } from '../../src/profiles/guides.ts';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { CLI_TS, isolatedEnv } from '../integration/hub-test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function mkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-guides-'));
  const remi = path.join(root, '.remi');
  const bin = path.join(root, 'bin');
  const liveDir = path.join(remi, 'live-sessions');
  const sessionsPath = path.join(remi, 'sessions.json');
  fs.mkdirSync(remi, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    remi,
    bin,
    configPath: path.join(remi, 'config.toml'),
    liveRegistry: new SessionRegistryFile(liveDir),
    sessionStore: new SessionStore(sessionsPath),
  };
}

describe('buildProfileGuideResponse', () => {
  test('validates add, non-add, hidden profiles, machine_default, and in_use refusals', () => {
    const f = mkFixture();
    const visibleDir = path.join(f.root, 'visible');
    const hiddenDir = path.join(f.root, 'hidden');
    fs.mkdirSync(visibleDir);
    fs.mkdirSync(hiddenDir);

    const profiles = parseProfiles({
      default: 'work',
      work: { label: 'Work', claude: { dir: visibleDir, expects: 'subscription' } },
      secret: {
        label: 'Secret',
        remote_visible: false,
        claude: { dir: hiddenDir, expects: 'subscription' },
      },
    });

    const guide = (req: Parameters<typeof buildProfileGuideResponse>[1]) =>
      buildProfileGuideResponse(generateId(), req, profiles, {
        liveRegistry: f.liveRegistry,
        sessionStore: f.sessionStore,
      });

    // add refusals
    expect(
      guide({
        action: 'add',
        profileId: 'personal',
        label: 'me@example.com',
        harnesses: ['claude'],
      }),
    ).toMatchObject({ refused: 'label_email' });
    expect(
      guide({ action: 'add', profileId: 'personal', label: '   ', harnesses: ['claude'] }),
    ).toMatchObject({ refused: 'label_invalid' });
    expect(
      guide({ action: 'add', profileId: 'work', label: 'Dup', harnesses: ['claude'] }),
    ).toMatchObject({ refused: 'id_taken' });
    expect(
      guide({ action: 'add', profileId: 'secret', label: 'DupHidden', harnesses: ['claude'] }),
    ).toMatchObject({ refused: 'id_taken' });
    for (const badId of ['default', '123', 'Bad', 'my_id']) {
      expect(
        guide({ action: 'add', profileId: badId, label: 'Ok', harnesses: ['claude'] }),
      ).toMatchObject({ refused: 'id_invalid' });
    }
    expect(
      guide({
        action: 'add',
        profileId: 'personal',
        label: 'Personal',
        harnesses: ['claude', 'codex'],
        directory: '/tmp/one-dir',
      }),
    ).toMatchObject({ refused: 'request_invalid' });
    expect(
      guide({ action: 'add', profileId: 'personal', label: 'Personal', harnesses: [] }),
    ).toMatchObject({ refused: 'request_invalid' });
    expect(
      guide({
        action: 'add',
        profileId: 'personal',
        label: 'Personal',
        harnesses: ['claude'],
        expects: 'gateway_key',
      }),
    ).toMatchObject({ refused: 'request_invalid' });
    for (const badDir of ['relative/dir', '/bad\nline', '~/bad\tdir']) {
      expect(
        guide({
          action: 'add',
          profileId: 'personal',
          label: 'Personal',
          harnesses: ['claude'],
          directory: badDir,
        }),
      ).toMatchObject({ refused: 'directory_invalid' });
    }

    // default and hidden profile checks
    for (const action of ['login', 'rename', 'remove'] as const) {
      expect(guide({ action, profileId: 'default', label: 'X' })).toMatchObject({
        refused: 'request_invalid',
      });
      expect(guide({ action, profileId: 'secret', label: 'X' })).toMatchObject({
        refused: 'unknown_profile',
      });
    }

    // Claude api_key guide carries the Console warning
    const apiKeyGuide = guide({
      action: 'add',
      profileId: 'api-work',
      label: 'API Work',
      harnesses: ['claude'],
      expects: 'api_key',
    });
    expect(
      apiKeyGuide.steps?.some((s) => s.text.includes('Console sign-in without an API key')),
    ).toBe(true);

    // remove refusals: machine_default, in_use (live session), in_use (unreadable store)
    expect(guide({ action: 'remove', profileId: 'work' })).toMatchObject({
      refused: 'machine_default',
    });

    const removableProfiles = parseProfiles({
      work: { label: 'Work', claude: { dir: visibleDir, expects: 'subscription' } },
    });
    const sessionId = generateId();
    f.sessionStore.save({
      remiSessionId: sessionId,
      claudeSessionId: null,
      projectPath: f.root,
      port: 46100,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      profile: 'work',
    });
    f.liveRegistry.register({
      sessionId,
      pid: process.pid,
      wsPort: 46100,
      hookPort: 46101,
      projectPath: f.root,
      name: 'live-work',
      startedAt: new Date().toISOString(),
    });
    expect(
      buildProfileGuideResponse(
        generateId(),
        { action: 'remove', profileId: 'work' },
        removableProfiles,
        {
          liveRegistry: f.liveRegistry,
          sessionStore: f.sessionStore,
        },
      ),
    ).toMatchObject({ refused: 'in_use' });

    f.liveRegistry.unregister(sessionId);
    const okRemove = buildProfileGuideResponse(
      generateId(),
      { action: 'remove', profileId: 'work' },
      removableProfiles,
      { liveRegistry: f.liveRegistry, sessionStore: f.sessionStore },
    );
    expect(okRemove.steps?.[0]?.text).toContain("The profile's directories stay on disk.");
    expect(okRemove.steps?.[0]?.command).toBe('remi profile remove work');

    fs.writeFileSync(path.join(f.remi, 'sessions.json'), '{not-json');
    expect(
      buildProfileGuideResponse(
        generateId(),
        { action: 'remove', profileId: 'work' },
        removableProfiles,
        {
          liveRegistry: f.liveRegistry,
          sessionStore: f.sessionStore,
        },
      ),
    ).toMatchObject({ refused: 'in_use' });

    // list, login, rename, add with directory, and profiles_invalid
    const listGuide = guide({ action: 'list' });
    expect(listGuide.refused).toBeUndefined();
    expect(listGuide.steps).toEqual([
      { text: 'List configured profiles and sign-in state.', command: 'remi profile ls' },
    ]);

    const multiProfiles = parseProfiles({
      dual: {
        label: 'Dual',
        claude: { dir: visibleDir, expects: 'api_key' },
        codex: { dir: hiddenDir, expects: 'subscription' },
      },
    });
    const loginGuide = buildProfileGuideResponse(
      generateId(),
      { action: 'login', profileId: 'dual' },
      multiProfiles,
    );
    expect(loginGuide.refused).toBeUndefined();
    expect(loginGuide.steps).toHaveLength(2);
    expect(loginGuide.steps?.[0]?.command).toBe('remi profile login dual --harness claude');
    expect(loginGuide.steps?.[0]?.text).toContain('Console sign-in without an API key');
    expect(loginGuide.steps?.[1]?.command).toBe('remi profile login dual --harness codex');

    const renameGuide = guide({ action: 'rename', profileId: 'work', label: "Work 'Two'" });
    expect(renameGuide.refused).toBeUndefined();
    expect(renameGuide.steps).toEqual([
      {
        text: 'Rename the profile label in configuration. Existing sessions keep the same profile id.',
        command: `remi profile rename work --label 'Work '\\''Two'\\'''`,
      },
    ]);

    const claudeDirGuide = guide({
      action: 'add',
      profileId: 'personal',
      label: 'Personal Space',
      harnesses: ['claude'],
      directory: '~/my claude',
    });
    expect(claudeDirGuide.refused).toBeUndefined();
    expect(claudeDirGuide.steps?.[0]?.command).toBe(
      `remi profile add personal --label 'Personal Space' --claude-dir '~/my claude'`,
    );

    const codexDirGuide = guide({
      action: 'add',
      profileId: 'codex-only',
      label: 'CodexOnly',
      harnesses: ['codex'],
      directory: '/tmp/codex-dir',
    });
    expect(codexDirGuide.refused).toBeUndefined();
    expect(codexDirGuide.steps?.[0]?.command).toBe(
      'remi profile add codex-only --label CodexOnly --codex-dir /tmp/codex-dir',
    );

    expect(
      buildProfileGuideResponse(generateId(), { action: 'list' }, { error: 'broken config' }),
    ).toEqual({
      type: 'profile_guide_response',
      id: expect.any(String),
      timestamp: expect.any(String),
      requestId: expect.any(String),
      refused: 'profiles_invalid',
    });
  });

  test('executing returned add guide commands with a remi shim makes the profile selectable in profile_status', async () => {
    const f = mkFixture();
    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh
printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(f.bin, 'remi'),
      `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_TS)} "$@"
`,
      { mode: 0o700 },
    );

    const guide = buildProfileGuideResponse(
      generateId(),
      {
        action: 'add',
        profileId: 'team-two',
        label: 'Team Two',
        harnesses: ['claude'],
      },
      currentProfilesStrict(f.configPath),
    );
    expect(guide.refused).toBeUndefined();
    expect(guide.steps?.length).toBeGreaterThanOrEqual(4);

    const env = isolatedEnv(f.root, { PATH: `${f.bin}:/usr/bin:/bin`, REMI_HOME: f.remi });
    for (const step of guide.steps ?? []) {
      if (!step.command || step.command.startsWith('remi profile login ')) continue;
      const run = Bun.spawnSync(['/bin/sh', '-c', step.command], {
        cwd: f.root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(run.exitCode, `${step.command}: ${run.stderr.toString()}`).toBe(0);
    }

    const savedPath = process.env['PATH'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    cleanups.push(() => {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
    });

    const replies: ProtocolMessage[] = [];
    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(f.configPath),
      liveRegistry: f.liveRegistry,
      sessionStore: f.sessionStore,
      send: (_id, m) => {
        replies.push(m);
        return true;
      },
    });
    await handlers.onProfileStatusRequest(generateId(), generateId());
    const status = replies[0];
    if (status?.type !== 'profile_status_response') throw new Error('expected status response');
    expect(status.profiles.find((p) => p.id === 'team-two')).toMatchObject({
      id: 'team-two',
      label: 'Team Two',
      selectable: true,
    });
  });

  test('CLI remi profile add refuses email-shaped labels with PROFILE_EMAIL_REFUSAL', async () => {
    const f = mkFixture();
    const errors: string[] = [];
    const code = await runProfileCommand(
      ['add', 'work', '--label', 'user@example.com', '--claude'],
      parseProfiles(undefined),
      { out: () => {}, err: (line) => errors.push(line), isTerminal: () => false },
      { configPath: f.configPath },
    );
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain(PROFILE_EMAIL_REFUSAL);
  });
});
