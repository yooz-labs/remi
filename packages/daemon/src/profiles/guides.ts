import {
  type HarnessId,
  PROFILE_EMAIL_REFUSAL,
  type ProfileGuideRefusal,
  type ProfileGuideRequestMessage,
  type ProfileGuideResponseMessage,
  type ProfileGuideStep,
  type UUID,
  createProfileGuideResponse,
  escapeUnsafeText,
  validateProfileLabel,
} from '@remi/shared';
import type { SessionRegistryFile } from '../session/session-registry-file.ts';
import type { SessionStore } from '../session/session-store.ts';
import { shellQuote } from '../session/shell-quote.ts';
import type { Profiles } from './profile-config.ts';
import { liveSessionsInProfile } from './profile-sessions.ts';
import { isProfileHidden } from './visibility.ts';

const CONSOLE_LOGIN_WARNING =
  'A Console sign-in without an API key signs out every claude.ai sign-in on this machine and is not kept apart per profile.';

function labelRefusal(label: unknown): 'label_email' | 'label_invalid' | null {
  const error = validateProfileLabel(label);
  if (!error) return null;
  return error === PROFILE_EMAIL_REFUSAL ? 'label_email' : 'label_invalid';
}

function isValidProfileId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id !== 'default' &&
    /^[a-z0-9][a-z0-9-]{0,31}$/.test(id) &&
    /[a-z]/.test(id)
  );
}

function isValidGuideDirectory(dir: unknown): dir is string {
  if (typeof dir !== 'string') return false;
  if (!(dir.startsWith('/') || dir.startsWith('~/'))) return false;
  if (escapeUnsafeText(dir) !== dir) return false;
  for (const ch of dir) {
    const c = ch.codePointAt(0) as number;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return false;
  }
  return true;
}

function loginStepForHarness(id: string, harness: HarnessId, expects: string): ProfileGuideStep {
  const command = `remi profile login ${shellQuote(id)} --harness ${shellQuote(harness)}`;
  if (harness === 'claude' && expects === 'api_key') {
    return {
      text: `Sign in to Claude Code in your terminal. ${CONSOLE_LOGIN_WARNING}`,
      command,
    };
  }
  return {
    text: `Sign in to ${harness === 'claude' ? 'Claude Code' : 'Codex'} in your terminal.`,
    command,
  };
}

function refuse(requestId: UUID, code: ProfileGuideRefusal): ProfileGuideResponseMessage {
  return createProfileGuideResponse(requestId, { refused: code });
}

export function buildProfileGuideResponse(
  requestId: UUID,
  request: Omit<ProfileGuideRequestMessage, 'type' | 'id' | 'timestamp'>,
  profiles: Profiles,
  deps: {
    readonly liveRegistry?: SessionRegistryFile;
    readonly sessionStore?: SessionStore;
  } = {},
): ProfileGuideResponseMessage {
  if ('error' in profiles) return refuse(requestId, 'profiles_invalid');
  if (
    typeof request.action !== 'string' ||
    !['add', 'login', 'rename', 'remove', 'list'].includes(request.action)
  ) {
    return refuse(requestId, 'request_invalid');
  }

  if (request.action === 'list') {
    return createProfileGuideResponse(requestId, {
      steps: [{ text: 'List configured profiles and sign-in state.', command: 'remi profile ls' }],
    });
  }

  if (request.action === 'add') {
    if (!isValidProfileId(request.profileId)) return refuse(requestId, 'id_invalid');
    const id = request.profileId;
    if (Object.hasOwn(profiles.entries, id)) return refuse(requestId, 'id_taken');
    const badLabel = labelRefusal(request.label);
    if (badLabel) return refuse(requestId, badLabel);
    const label = request.label as string;

    if (
      !Array.isArray(request.harnesses) ||
      request.harnesses.length === 0 ||
      request.harnesses.some((h) => h !== 'claude' && h !== 'codex') ||
      new Set(request.harnesses).size !== request.harnesses.length
    ) {
      return refuse(requestId, 'request_invalid');
    }
    const harnesses = (['claude', 'codex'] as const).filter((h) => request.harnesses?.includes(h));
    const expects = request.expects ?? 'subscription';
    if (expects !== 'subscription' && expects !== 'api_key') {
      return refuse(requestId, 'request_invalid');
    }
    if (request.directory !== undefined) {
      if (harnesses.length !== 1) return refuse(requestId, 'request_invalid');
      if (!isValidGuideDirectory(request.directory)) return refuse(requestId, 'directory_invalid');
    }

    const addParts: string[] = [
      'remi',
      'profile',
      'add',
      shellQuote(id),
      '--label',
      shellQuote(label),
    ];
    for (const harness of harnesses) {
      if (request.directory !== undefined) {
        addParts.push(`--${harness}-dir`, shellQuote(request.directory));
      } else {
        addParts.push(`--${harness}`);
      }
    }
    if (expects === 'api_key') addParts.push('--expects', shellQuote(expects));

    const steps: ProfileGuideStep[] = [
      {
        text: 'Create the profile in configuration on this machine.',
        command: addParts.join(' '),
      },
      ...harnesses.map((harness) => loginStepForHarness(id, harness, expects)),
      {
        text: 'Allow devices to see and start sessions in this profile.',
        command: `remi profile remote ${shellQuote(id)} selectable`,
      },
      {
        text: 'Verify the profile and its sign-in status.',
        command: 'remi profile ls',
      },
    ];
    return createProfileGuideResponse(requestId, { steps });
  }

  if (request.profileId === 'default') return refuse(requestId, 'request_invalid');
  if (typeof request.profileId !== 'string' || isProfileHidden(request.profileId, profiles)) {
    return refuse(requestId, 'unknown_profile');
  }
  const id = request.profileId;
  const profile = profiles.entries[id];
  if (!profile) return refuse(requestId, 'unknown_profile');

  if (request.action === 'login') {
    const steps = (['claude', 'codex'] as const).flatMap((harness) =>
      profile[harness] ? [loginStepForHarness(id, harness, profile[harness].expects)] : [],
    );
    return createProfileGuideResponse(requestId, { steps });
  }

  if (request.action === 'rename') {
    const badLabel = labelRefusal(request.label);
    if (badLabel) return refuse(requestId, badLabel);
    const label = request.label as string;
    return createProfileGuideResponse(requestId, {
      steps: [
        {
          text: 'Rename the profile label in configuration. Existing sessions keep the same profile id.',
          command: `remi profile rename ${shellQuote(id)} --label ${shellQuote(label)}`,
        },
      ],
    });
  }

  // request.action === 'remove'
  if (profiles.default === id) return refuse(requestId, 'machine_default');
  const live = liveSessionsInProfile(id, deps.liveRegistry, deps.sessionStore);
  if (!live.ok || live.sessionIds.length > 0) return refuse(requestId, 'in_use');
  return createProfileGuideResponse(requestId, {
    steps: [
      {
        text: "Remove the profile from configuration. The profile's directories stay on disk.",
        command: `remi profile remove ${shellQuote(id)}`,
      },
    ],
  });
}
