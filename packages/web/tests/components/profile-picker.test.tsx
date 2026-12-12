import { describe, expect, test } from 'bun:test';
import { generateId, now } from '@remi/shared';
import type { RecentDirectory, SessionProfilesResponseMessage } from '@remi/shared/protocol.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { NewSessionModal } from '../../src/components/session/NewSessionModal';
import { ProfilePicker } from '../../src/components/session/ProfilePicker';
import { createInitialProfileSheetState } from '../../src/lib/profile-sheet-state';
import type { ProfileLookupState, ProfileSheetState } from '../../src/lib/profile-sheet-state';

function profilesResponse(
  overrides: Partial<SessionProfilesResponseMessage> = {},
): SessionProfilesResponseMessage {
  return {
    type: 'session_profiles_response',
    id: generateId(),
    timestamp: now(),
    requestId: generateId(),
    profiles: [
      { id: 'default', label: 'Default sign-in', harnesses: ['claude', 'codex'] },
      { id: 'work', label: 'Work', harnesses: ['claude'] },
      { id: 'codex-only', label: 'Codex only', harnesses: ['codex'] },
    ],
    default: { id: 'work', source: 'folder' },
    ...overrides,
  };
}

function readyLookup(
  response: SessionProfilesResponseMessage,
  directory = '/tmp/project',
): ProfileLookupState {
  return {
    status: 'ready',
    directory,
    requestId: response.requestId,
    connectionId: 'host:19200',
    response,
  };
}

const render = (
  response: SessionProfilesResponseMessage,
  selectedProfile: string | null = null,
  error: string | null = null,
  directory = '/tmp/project',
) =>
  renderToStaticMarkup(
    <ProfilePicker
      directory={directory}
      lookup={readyLookup(response, directory)}
      selectedProfile={selectedProfile}
      creating={false}
      error={error}
      onSelectProfile={() => {}}
      onStart={() => {}}
    />,
  );

describe('profile picker', () => {
  test('the sheet has no profile picker without the capability', () => {
    const directory: RecentDirectory = {
      directory: '/tmp/project',
      lastUsed: now(),
      sessionCount: 1,
      displayName: 'project',
    };
    const markup = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[directory]}
        onClose={() => {}}
        onStartSession={() => {}}
        profileState={createInitialProfileSheetState(true)}
      />,
    );
    expect(markup).not.toContain('Profile');
    expect(markup).toContain('Start session in project');
  });

  test('directory choices and path controls are disabled while a create is pending', () => {
    const directory: RecentDirectory = {
      directory: '/tmp/project',
      lastUsed: now(),
      sessionCount: 1,
      displayName: 'project',
    };
    const profileState: ProfileSheetState = {
      ...createInitialProfileSheetState(true),
      selectedDirectory: '/tmp/project',
      selectedProfile: 'work',
      lookup: readyLookup(profilesResponse()),
      create: {
        status: 'pending',
        requestId: generateId(),
        directory: '/tmp/project',
        profileId: 'work',
        connectionId: 'host:19200',
      },
    };
    const markup = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[directory]}
        onClose={() => {}}
        onStartSession={() => {}}
        profilesEnabled
        profileState={profileState}
      />,
    );
    const recentChoice = markup.match(
      /<button\b(?=[^>]*aria-label="Start session in project")[^>]*>/,
    )?.[0];
    const pathInput = markup.match(/<input\b(?=[^>]*placeholder="Custom path\.\.\.")[^>]*>/)?.[0];
    const startButtons = [...markup.matchAll(/<button\b[^>]*>Start<\/button>/g)].map(
      ([button]) => button,
    );
    const profileStart = [...markup.matchAll(/<button\b[^>]*>Starting…<\/button>/g)].map(
      ([button]) => button,
    );

    expect(recentChoice).toContain('disabled=""');
    expect(pathInput).toContain('disabled=""');
    expect(startButtons).toHaveLength(1);
    expect(startButtons.every((button) => button.includes('disabled=""'))).toBe(true);
    expect(profileStart).toHaveLength(1);
    expect(profileStart[0]).toContain('disabled=""');
  });

  test('a profile start precondition error is visible before a directory is selected', () => {
    const markup = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[]}
        onClose={() => {}}
        onStartSession={() => {}}
        profilesEnabled
        profileState={{
          ...createInitialProfileSheetState(true),
          createError: 'Choose a profile first.',
        }}
      />,
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Choose a profile first.');
  });

  test('offers only Claude profiles and preselects the mapped profile with its reason', () => {
    const markup = render(profilesResponse());
    expect(markup).toContain('Directory: /tmp/project');
    expect(markup).toContain('<option value="default">Default sign-in</option>');
    expect(markup).toContain('<option value="work" selected="">Work</option>');
    expect(markup).not.toContain('Codex only');
    expect(markup).toContain('From this folder&#x27;s mapping');
    expect(markup).not.toMatch(/<button\b[^>]*disabled=""/);
  });

  test.each([
    ['folder', 'From this folder&#x27;s mapping'],
    ['machine_default', 'This machine&#x27;s default'],
    ['built_in', 'Built-in default sign-in'],
  ] as const)('shows the reason for source %s', (source, reason) => {
    const markup = render(profilesResponse({ default: { id: 'work', source } }));
    expect(markup).toContain(reason);
  });

  test('an unknown resolution source uses machine wording', () => {
    const markup = render(
      profilesResponse({ default: { id: 'work', source: 'future' as 'folder' } }),
    );
    expect(markup).toContain('This machine&#x27;s resolution');
  });

  test('without a default it asks the person to choose and disables Start', () => {
    const markup = render(profilesResponse({ default: undefined }));
    expect(markup).toContain(
      'This folder&#x27;s own profile does not accept sessions from your devices. Choose a profile.',
    );
    expect(markup).toContain('<option value="" disabled="" selected="">Choose a profile</option>');
    expect(markup).not.toContain('<option value="default" selected="">');
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });

  test.each([
    ['missing from the response', 'missing'],
    ['listed without Claude support', 'codex-only'],
  ] as const)('a default %s asks the person to choose', (_description, defaultId) => {
    const response = profilesResponse({ default: { id: defaultId, source: 'folder' } });
    const markup = render(response);
    expect(markup).toContain(
      'This folder&#x27;s profile cannot start a Claude session here. Choose a profile.',
    );
    if (defaultId === 'codex-only') expect(markup).not.toContain('Codex only');
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });

  test('a person can choose a Claude profile when the listed default is not offered', () => {
    const markup = render(
      profilesResponse({ default: { id: 'codex-only', source: 'folder' } }),
      'work',
    );
    expect(markup).toContain('<option value="work" selected="">Work</option>');
    expect(markup).toContain('Chosen by you');
    expect(markup).not.toMatch(/<button\b[^>]*disabled=""/);
  });

  test.each([
    ['directory_invalid', 'That folder is not a valid directory on this machine.'],
    [
      'profiles_invalid',
      'This machine&#x27;s profile settings have an error. Run remi profile ls on the machine.',
    ],
  ] as const)('renders the %s refusal and disables Start', (refused, text) => {
    const markup = render(profilesResponse({ profiles: [], default: undefined, refused }));
    expect(markup).toContain(text);
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });

  test('an unknown refusal displays the safe fallback and disables Start', () => {
    const markup = render(
      profilesResponse({
        profiles: [],
        default: undefined,
        refused: 'future_refusal' as SessionProfilesResponseMessage['refused'],
      }),
    );
    expect(markup).toContain('The machine refused this request.');
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });

  test('a failed lookup shows its text and keeps Start disabled', () => {
    const markup = renderToStaticMarkup(
      <ProfilePicker
        directory="/tmp/project"
        lookup={{
          status: 'failed',
          directory: '/tmp/project',
          message: 'The connection to this machine closed. Try again.',
        }}
        selectedProfile={null}
        creating={false}
        error={null}
        onSelectProfile={() => {}}
        onStart={() => {}}
      />,
    );
    expect(markup).toContain('The connection to this machine closed. Try again.');
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });

  test('Start stays disabled through a retry and is enabled only after a new lookup succeeds', () => {
    const failed = renderToStaticMarkup(
      <ProfilePicker
        directory="/tmp/project"
        lookup={{ status: 'failed', directory: '/tmp/project', message: 'Lookup failed.' }}
        selectedProfile={null}
        creating={false}
        error={null}
        onSelectProfile={() => {}}
        onStart={() => {}}
      />,
    );
    const loading = renderToStaticMarkup(
      <ProfilePicker
        directory="/tmp/project"
        lookup={{
          status: 'loading',
          directory: '/tmp/project',
          requestId: generateId(),
          connectionId: 'host:19200',
        }}
        selectedProfile={null}
        creating={false}
        error={null}
        onSelectProfile={() => {}}
        onStart={() => {}}
      />,
    );
    expect(failed).toMatch(/<button\b[^>]*disabled=""/);
    expect(loading).toMatch(/<button\b[^>]*disabled=""/);
    expect(render(profilesResponse())).not.toMatch(/<button\b[^>]*disabled=""/);
  });

  test('a create refusal stays visible with the chosen profile still selected', () => {
    const markup = render(profilesResponse(), 'work', 'Profile Work was refused.');
    expect(markup).toContain('<option value="work" selected="">Work</option>');
    expect(markup).toContain('Profile Work was refused.');
  });

  test('a changed selection shows that it was chosen by the person', () => {
    const markup = render(profilesResponse(), 'default');
    expect(markup).toContain('Chosen by you');
  });

  test('NewSessionModal shows harness selector only when 2+ harnesses are advertised and updates subtitle', () => {
    const directory: RecentDirectory = {
      directory: '/tmp/project',
      lastUsed: now(),
      sessionCount: 1,
      displayName: 'project',
    };
    const singleHarness = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[directory]}
        harnesses={['claude']}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    );
    expect(singleHarness).not.toContain('role="radiogroup"');
    expect(singleHarness).toContain('start Claude Code there.');

    const multiDefault = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[directory]}
        harnesses={['claude', 'codex', 'agy']}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    );
    expect(multiDefault).toContain('role="radiogroup"');
    expect(multiDefault).toContain('Claude Code');
    expect(multiDefault).toContain('Codex');
    expect(multiDefault).toContain('Antigravity');
    expect(multiDefault).toContain('start Claude Code there.');

    const agySelected = renderToStaticMarkup(
      <NewSessionModal
        open
        directories={[directory]}
        harnesses={['claude', 'codex', 'agy']}
        selectedHarness="agy"
        profilesEnabled
        profileState={{
          ...createInitialProfileSheetState(true, 'agy'),
          selectedDirectory: '/tmp/project',
          lookup: readyLookup(
            profilesResponse({
              profiles: [
                { id: 'default', label: 'Default sign-in', harnesses: ['claude', 'codex', 'agy'] },
                { id: 'work', label: 'Work', harnesses: ['claude'] },
              ],
            }),
          ),
        }}
        onClose={() => {}}
        onStartSession={() => {}}
      />,
    );
    expect(agySelected).toContain('start Antigravity there.');
    expect(agySelected).toContain('<option value="default">Default sign-in</option>');
    expect(agySelected).not.toContain('<option value="work"');
    expect(agySelected).toContain(
      'This folder&#x27;s profile cannot start an Antigravity session here. Choose a profile.',
    );
  });

  test('ProfilePicker shows no-eligible message for agy when no selectable profile offers agy', () => {
    const markup = renderToStaticMarkup(
      <ProfilePicker
        directory="/tmp/project"
        harness="agy"
        lookup={readyLookup(
          profilesResponse({
            profiles: [{ id: 'work', label: 'Work', harnesses: ['claude'] }],
            default: { id: 'work', source: 'folder' },
          }),
        )}
        selectedProfile={null}
        creating={false}
        error={null}
        onSelectProfile={() => {}}
        onStart={() => {}}
      />,
    );
    expect(markup).toContain(
      'No profile this machine offers can start an Antigravity session here.',
    );
    expect(markup).toMatch(/<button\b[^>]*disabled=""/);
  });
});
