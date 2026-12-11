import { describe, expect, test } from 'bun:test';
import { generateId, now } from '@remi/shared';
import type { ProfileLoginState, SessionProfilesResponseMessage } from '@remi/shared/protocol.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProfilePicker } from '../../src/components/session/ProfilePicker';
import type { ProfileLookupState } from '../../src/lib/profile-sheet-state';
import type { ProfileStatusMachine } from '../../src/lib/profile-status';

function makeLookup(): ProfileLookupState {
  const requestId = generateId();
  const response: SessionProfilesResponseMessage = {
    type: 'session_profiles_response',
    id: generateId(),
    timestamp: now(),
    requestId,
    profiles: [
      { id: 'default', label: 'Default sign-in', harnesses: ['claude'] },
      { id: 'work', label: 'Work', harnesses: ['claude'] },
    ],
    default: { id: 'work', source: 'folder' },
  };
  return {
    status: 'ready',
    directory: '/tmp/project',
    requestId,
    connectionId: 'studio:18765',
    response,
  };
}

function makeStatusMachine(
  login: ProfileLoginState,
  overrides: Partial<ProfileStatusMachine> = {},
): ProfileStatusMachine {
  return {
    connectionId: 'studio:18765',
    identity: 'studio',
    label: 'Studio',
    hub: true,
    connected: true,
    capabilityState: 'supported',
    loaded: true,
    profiles: [
      {
        id: 'work',
        label: 'Work',
        isDefault: false,
        selectable: true,
        harnesses: [
          {
            harness: 'claude',
            expects: 'subscription',
            login,
            ...(login === 'not_own_login' && { source: 'ANTHROPIC_API_KEY' as const }),
            ...(login === 'unknown' && { reason: 'not_checked' as const }),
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

function renderPicker(machine: ProfileStatusMachine | undefined): string {
  return renderToStaticMarkup(
    <ProfilePicker
      directory="/tmp/project"
      lookup={makeLookup()}
      selectedProfile="work"
      creating={false}
      error={null}
      profileStatusMachine={machine}
      onSelectProfile={() => {}}
      onStart={() => {}}
    />,
  );
}

describe('ProfilePicker sign-in warning (P2E)', () => {
  test('disables Start and shows Settings > Profiles alert when signed_out', () => {
    const html = renderPicker(makeStatusMachine('signed_out'));
    expect(html).toContain('role="alert"');
    expect(html).toContain('Settings &gt; Profiles');
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*>Start<\/button>/);
  });

  test('disables Start and shows Settings > Profiles alert when not_own_login', () => {
    const html = renderPicker(makeStatusMachine('not_own_login'));
    expect(html).toContain('role="alert"');
    expect(html).toContain('ANTHROPIC_API_KEY');
    expect(html).toContain('Settings &gt; Profiles');
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*>Start<\/button>/);
  });

  test('keeps Start enabled when login is unknown', () => {
    const html = renderPicker(makeStatusMachine('unknown'));
    expect(html).not.toContain('role="alert"');
    expect(html).toMatch(/<button\b(?![^>]*\sdisabled=)[^>]*>Start<\/button>/);
  });

  test('keeps Start enabled when profile_status capability is absent', () => {
    const html = renderPicker(
      makeStatusMachine('signed_out', { capabilityState: 'status_unavailable' }),
    );
    expect(html).not.toContain('role="alert"');
    expect(html).toMatch(/<button\b(?![^>]*\sdisabled=)[^>]*>Start<\/button>/);

    const htmlAbsent = renderPicker(undefined);
    expect(htmlAbsent).not.toContain('role="alert"');
    expect(htmlAbsent).toMatch(/<button\b(?![^>]*\sdisabled=)[^>]*>Start<\/button>/);
  });

  test('keeps Start enabled when signed_in or when expects is unknown (A8)', () => {
    const htmlSignedIn = renderPicker(makeStatusMachine('signed_in'));
    expect(htmlSignedIn).not.toContain('role="alert"');
    expect(htmlSignedIn).toMatch(/<button\b(?![^>]*\sdisabled=)[^>]*>Start<\/button>/);

    const htmlUnknownExpects = renderPicker(
      makeStatusMachine('signed_out', {
        profiles: [
          {
            id: 'work',
            label: 'Work',
            isDefault: false,
            selectable: true,
            harnesses: [
              {
                harness: 'claude',
                expects: 'gateway_key',
                login: 'signed_out',
              },
            ],
          },
        ],
      }),
    );
    expect(htmlUnknownExpects).not.toContain('role="alert"');
    expect(htmlUnknownExpects).toMatch(/<button\b(?![^>]*\sdisabled=)[^>]*>Start<\/button>/);
  });

  test('warns and disables Start for a preselected default profile even when selectedProfile is null', () => {
    const html = renderToStaticMarkup(
      <ProfilePicker
        directory="/tmp/project"
        lookup={makeLookup()}
        selectedProfile={null}
        creating={false}
        error={null}
        profileStatusMachine={makeStatusMachine('signed_out')}
        onSelectProfile={() => {}}
        onStart={() => {}}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Settings &gt; Profiles');
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*>Start<\/button>/);
  });
});
