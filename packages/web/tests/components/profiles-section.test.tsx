import { describe, expect, test } from 'bun:test';
import { PROFILE_EMAIL_REFUSAL, PROFILE_PATH_MARKER, generateId, hubSupport, now } from '@remi/shared';
import type { ProfileGuideRefusal, ProfileSettingsResponseMessage } from '@remi/shared/protocol.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProfilesSection } from '../../src/components/settings/ProfilesSection';
import { type ProfileStatusMachine, formatProfileGuideRefusal } from '../../src/lib/profile-status';

const FIXED_NOW = Date.parse('2026-12-10T12:10:00.000Z');

function makeMachine(overrides: Partial<ProfileStatusMachine> = {}): ProfileStatusMachine {
  return {
    connectionId: 'studio:18765',
    identity: 'machine-studio',
    label: 'Studio',
    hub: true,
    connected: true,
    capabilityState: 'supported',
    loaded: true,
    profiles: [
      {
        id: 'default',
        label: 'Default sign-in',
        isDefault: false,
        selectable: true,
        harnesses: [],
      },
      {
        id: 'work',
        label: 'Work',
        isDefault: true,
        selectable: true,
        harnesses: [
          {
            harness: 'claude',
            expects: 'subscription',
            login: 'signed_in',
            checkedAt: '2026-12-10T12:09:45.000Z',
          },
          {
            harness: 'codex',
            expects: 'api_key',
            login: 'signed_out',
            checkedAt: '2026-12-10T12:05:00.000Z',
          },
        ],
      },
      {
        id: 'other-login',
        label: 'Client',
        isDefault: false,
        selectable: false,
        harnesses: [
          {
            harness: 'claude',
            expects: 'subscription',
            login: 'not_own_login',
            source: 'ANTHROPIC_API_KEY',
            checkedAt: '2026-12-10T12:00:00.000Z',
          },
        ],
      },
      {
        id: 'future',
        label: 'Future',
        isDefault: false,
        selectable: true,
        harnesses: [
          {
            harness: 'claude',
            expects: 'gateway_key',
            login: 'unknown',
            reason: 'not_checked',
          },
        ],
      },
    ],
    fallbackProfiles: [],
    pendingChecks: {},
    checkErrors: {},
    pendingSettings: {},
    settingsByProfile: {},
    settingsErrors: {},
    guidePending: false,
    ...overrides,
  };
}

const noopHandlers = {
  onCheck: () => {},
  onRefreshStatus: () => {},
  onRequestSettings: () => {},
  onRequestGuide: () => {},
};

describe('ProfilesSection (P2E)', () => {
  test('renders nothing when no connections exist', () => {
    const html = renderToStaticMarkup(
      <ProfilesSection machines={[]} {...noopHandlers} now={FIXED_NOW} />,
    );
    expect(html).toBe('');
  });

  test('renders the three capability states cleanly', () => {
    const noProfilesMsg = hubSupport({ protocolVersion: 1, capabilities: [] }, ['session_profiles']);
    const noStatusMsg = hubSupport(
      { protocolVersion: 1, capabilities: ['session_profiles'] },
      ['profile_status'],
    );
    const machines: ProfileStatusMachine[] = [
      makeMachine({
        connectionId: 'old:18765',
        identity: 'old',
        label: 'OldMac',
        capabilityState: 'unsupported',
        unsupportedMessage: !noProfilesMsg.supported ? noProfilesMsg.message : undefined,
        profiles: [],
      }),
      makeMachine({
        connectionId: 'mid:18765',
        identity: 'mid',
        label: 'MidMac',
        capabilityState: 'status_unavailable',
        unsupportedMessage: !noStatusMsg.supported ? noStatusMsg.message : undefined,
        profiles: [],
        fallbackProfiles: [
          { id: 'default', label: 'Default sign-in' },
          { id: 'work', label: 'Work' },
        ],
      }),
      makeMachine(),
    ];

    const html = renderToStaticMarkup(
      <ProfilesSection machines={machines} {...noopHandlers} now={FIXED_NOW} />,
    );
    expect(html).toContain('id="settings-profiles"');
    expect(html).toContain('OldMac');
    expect(html).toContain('list profiles and start a session in a chosen profile');
    expect(html).toContain('MidMac');
    expect(html).toContain('Status unavailable');
    expect(html).toContain('show or check the sign-in of its profiles');
    expect(html).toContain('Studio');
    expect(html).toContain('How a new session picks a profile');
    expect(html).toContain('remi profile ls');
    expect(html).toContain(
      'https://docs.yooz.live/tools/remi/guides/profiles#how-a-new-session-picks-a-profile',
    );
  });

  test('renders every login state, relative age, default/selectable notices, and A8 unknown expects safely', () => {
    const html = renderToStaticMarkup(
      <ProfilesSection machines={[makeMachine()]} {...noopHandlers} now={FIXED_NOW} />,
    );
    // Default sign-in appears before Work.
    expect(html.indexOf('Default sign-in')).toBeLessThan(html.indexOf('>Work<'));
    expect(html).toContain('This machine&#x27;s default');
    expect(html).toContain('Only the machine can start sessions in this profile');
    expect(html).toContain('Signed in');
    expect(html).toContain('Not signed in');
    expect(html).toContain('Another sign-in would be used: ANTHROPIC_API_KEY');
    expect(html).toContain('Checked just now');
    expect(html).toContain('Checked 5 min ago');
    expect(html).toContain('Checked 10 min ago');

    // A8 fixture: unknown expects + unknown login renders as unknown, never Signed in or Expects a subscription.
    const futureHtml = renderToStaticMarkup(
      <ProfilesSection
        machines={[
          makeMachine({
            profiles: [
              {
                id: 'future',
                label: 'Future',
                isDefault: false,
                selectable: true,
                harnesses: [
                  {
                    harness: 'claude',
                    expects: 'gateway_key',
                    login: 'unknown',
                    reason: 'not_checked',
                  },
                ],
              },
            ],
          }),
        ]}
        {...noopHandlers}
        now={FIXED_NOW}
      />,
    );
    expect(futureHtml).toContain('Not checked');
    expect(futureHtml).toContain('(Unknown)');
    expect(futureHtml).not.toContain('Signed in');
    expect(futureHtml).not.toContain('Expects a subscription');

    // Even if a future daemon sends signed_in with an unknown expects, never render Signed in.
    const unknownExpectsSignedIn = renderToStaticMarkup(
      <ProfilesSection
        machines={[
          makeMachine({
            profiles: [
              {
                id: 'future2',
                label: 'Future2',
                isDefault: false,
                selectable: true,
                harnesses: [
                  {
                    harness: 'claude',
                    expects: 'gateway_key',
                    login: 'signed_in',
                  },
                ],
              },
            ],
          }),
        ]}
        {...noopHandlers}
        now={FIXED_NOW}
      />,
    );
    expect(unknownExpectsSignedIn).toContain('Sign-in unknown');
    expect(unknownExpectsSignedIn).not.toContain('Signed in');
    expect(unknownExpectsSignedIn).not.toContain('Expects a subscription');
  });

  test('renders read-only settings with path marker substitution, rulesError, rulesTruncated, and zero edit controls', () => {
    const settings: ProfileSettingsResponseMessage = {
      type: 'profile_settings_response',
      id: generateId(),
      timestamp: now(),
      requestId: generateId(),
      profileId: 'work',
      defaultHarness: 'claude',
      harnesses: [
        { harness: 'claude', expects: 'subscription' },
        { harness: 'codex', expects: 'api_key' },
      ],
      args: [`--add-dir=${PROFILE_PATH_MARKER}`],
      envCount: 2,
      folderCount: 3,
      isMachineDefault: true,
      visible: true,
      selectable: true,
      rules: {
        claude: {
          allow: [`Read(${PROFILE_PATH_MARKER})`],
          ask: ['Bash(git push*)'],
          deny: [`Write(${PROFILE_PATH_MARKER})`],
          hookCounts: { PermissionRequest: 1 },
        },
        codex: {
          approvalPolicy: 'on-request',
          sandboxMode: 'workspace-write',
          modelProvider: 'openai',
        },
      },
      rulesError: {
        claude: 'invalid',
        codex: 'missing',
      },
      rulesTruncated: true,
    };

    const html = renderToStaticMarkup(
      <ProfilesSection
        machines={[
          makeMachine({
            settingsByProfile: { work: settings },
          }),
        ]}
        {...noopHandlers}
        now={FIXED_NOW}
        initialExpandedProfiles={{ 'studio:18765:work': true }}
      />,
    );

    expect(html).toContain('Default harness: Claude Code');
    expect(html).toContain('--add-dir=a path on Studio');
    expect(html).toContain('Read(a path on Studio)');
    expect(html).toContain('Write(a path on Studio)');
    expect(html).not.toContain(PROFILE_PATH_MARKER);
    expect(html).toContain('Environment variables: 2');
    expect(html).toContain('Mapped folders: 3');
    expect(html).toContain('PermissionRequest: 1');
    expect(html).toContain('Approval policy: on-request');
    expect(html).toContain('Sandbox mode: workspace-write');
    expect(html).toContain('Model provider: openai');
    expect(html).toContain('Claude Code settings file could not be read.');
    expect(html).toContain('Codex config file not found.');
    expect(html).toContain('Some rules were omitted because the settings response exceeded the size limit.');
    expect(html).toContain('Per-profile remi settings are planned (#1157) and not built.');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('<textarea');
  });

  test('renders guide steps with Copy buttons, Check now, and all seven exact refusal mappings', () => {
    const htmlSteps = renderToStaticMarkup(
      <ProfilesSection
        machines={[
          makeMachine({
            guide: {
              action: 'login',
              profileId: 'work',
              steps: [
                {
                  text: 'Sign in to Claude Code in your terminal.',
                  command: "remi profile login 'work' --harness 'claude'",
                },
              ],
            },
          }),
        ]}
        {...noopHandlers}
        now={FIXED_NOW}
      />,
    );
    expect(htmlSteps).toContain('<ol');
    expect(htmlSteps).toContain('Sign in to Claude Code in your terminal.');
    expect(htmlSteps).toContain('Copy');
    expect(htmlSteps).toContain('Check now');

    const expectedRefusals: ReadonlyArray<readonly [ProfileGuideRefusal, string]> = [
      ['label_email', PROFILE_EMAIL_REFUSAL],
      ['id_taken', 'That id is taken'],
      ['id_invalid', 'Use lowercase letters, digits and hyphens, up to 32 characters'],
      ['in_use', 'A session is running in this profile'],
      [
        'machine_default',
        "This is the machine's default profile; change that at the machine first",
      ],
      ['directory_invalid', 'Use an absolute path or one starting with ~/'],
      ['unknown_profile', 'This profile was not found on Studio'],
    ];

    for (const [code, expected] of expectedRefusals) {
      expect(formatProfileGuideRefusal(code, 'Studio')).toBe(expected);
      const htmlRefusal = renderToStaticMarkup(
        <ProfilesSection
          machines={[makeMachine({ guide: { action: 'add', refused: code } })]}
          {...noopHandlers}
          now={FIXED_NOW}
        />,
      );
      expect(htmlRefusal).toContain('role="alert"');
      expect(htmlRefusal).toContain(expected.replaceAll("'", '&#x27;'));
    }
  });

  test('renders offline, loading, statusError/statusRefused with Try again, pending states, errors, and Dismiss', () => {
    const htmlOfflineLoading = renderToStaticMarkup(
      <ProfilesSection
        machines={[
          makeMachine({
            connected: false,
            loaded: true,
            statusError: 'Request timed out.',
            statusRefused: 'profiles_invalid',
            pendingChecks: { work: true },
            checkErrors: { 'other-login': 'Failed to check profile' },
            pendingSettings: { work: true },
            settingsErrors: { 'other-login': 'Could not read settings' },
            guide: {
              action: 'remove',
              profileId: 'work',
              steps: [{ text: 'Remove the profile.', command: "remi profile rm 'work'" }],
            },
          }),
          makeMachine({
            connectionId: 'loading:18765',
            identity: 'loading-machine',
            label: 'Laptop',
            connected: true,
            loaded: false,
            profiles: [],
          }),
        ]}
        {...noopHandlers}
        onClearGuide={() => {}}
        now={FIXED_NOW}
        initialExpandedProfiles={{
          'studio:18765:work': true,
          'studio:18765:other-login': true,
        }}
      />,
    );

    expect(htmlOfflineLoading).toContain('Offline; showing the last known status.');
    expect(htmlOfflineLoading).toContain('Loading profiles…');
    expect(htmlOfflineLoading).toContain('Request timed out.');
    expect(htmlOfflineLoading).toContain('Try again');
    expect(htmlOfflineLoading).toContain('Checking…');
    expect(htmlOfflineLoading).toContain('Failed to check profile');
    expect(htmlOfflineLoading).toContain('Loading settings…');
    expect(htmlOfflineLoading).toContain('Could not read settings');
    expect(htmlOfflineLoading).toContain('Dismiss');
    expect(htmlOfflineLoading).toContain('title="Unavailable offline"');
  });
});
