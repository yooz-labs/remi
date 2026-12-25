import { CHOICE_REFUSAL, type SessionChoices, sessionChoicesKey } from '@/lib/session-choices';
import type { HarnessId, SessionChoiceSelection } from '@remi/shared';
import type { SessionChoicesResponseMessage, SessionProfilesResponseMessage } from '@remi/shared/protocol.ts';
import type { UUID } from '@remi/shared/types.ts';

export type ProfileLookupState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'loading';
      readonly directory: string;
      readonly requestId: UUID;
      readonly connectionId: string;
    }
  | {
      readonly status: 'ready';
      readonly directory: string;
      readonly requestId: UUID;
      readonly connectionId: string;
      readonly response: SessionProfilesResponseMessage;
    }
  | { readonly status: 'failed'; readonly directory: string; readonly message: string };

export type ProfileCreateState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'pending';
      readonly requestId: UUID;
      readonly directory: string;
      readonly profileId?: string | undefined;
      readonly connectionId: string;
    };

export interface ProfileSheetState {
  readonly open: boolean;
  readonly connectionId?: string | undefined;
  readonly selectedHarness: HarnessId;
  readonly selectedDirectory: string | null;
  readonly selectedProfile: string | null;
  readonly lookup: ProfileLookupState;
  readonly create: ProfileCreateState;
  readonly createError: string | null;
  readonly choices: Readonly<Record<string, SessionChoices>>;
  readonly selection: SessionChoiceSelection;
}

export type ProfileSheetAction =
  | { readonly type: 'open'; readonly defaultHarness?: HarnessId | undefined; readonly connectionId?: string }
  | { readonly type: 'close' }
  | { readonly type: 'connection-admitted'; readonly connectionId: string; readonly harnesses: readonly HarnessId[] }
  | { readonly type: 'request-error'; readonly connectionId: string; readonly requestId: string; readonly message: string }
  | { readonly type: 'harness-selected'; readonly harness: HarnessId }
  | { readonly type: 'directory-selected'; readonly directory: string }
  | { readonly type: 'path-edited' }
  | {
      readonly type: 'lookup-started';
      readonly directory: string;
      readonly requestId: UUID;
      readonly connectionId: string;
    }
  | { readonly type: 'lookup-failed'; readonly directory: string; readonly message: string }
  | { readonly type: 'lookup-response'; readonly response: SessionProfilesResponseMessage; readonly connectionId?: string }
  | { readonly type: 'profile-selected'; readonly profileId: string }
  | {
      readonly type: 'create-started';
      readonly directory: string;
      readonly profileId?: string | undefined;
      readonly requestId: UUID;
      readonly connectionId: string;
    }
  | { readonly type: 'choices-started'; readonly key: string; readonly choices: SessionChoices }
  | {
      readonly type: 'choices-response';
      readonly connectionId: string;
      readonly response: SessionChoicesResponseMessage;
      readonly receivedAt: number;
    }
  | { readonly type: 'choices-expired'; readonly key: string; readonly requestId: string }
  | { readonly type: 'choice-selected'; readonly selection: SessionChoiceSelection }
  | { readonly type: 'create-start-rejected' }
  | {
      readonly type: 'create-response';
      readonly requestId: UUID;
      readonly success: boolean;
      readonly error?: string | undefined;
      readonly code?: string | undefined;
    }
  | { readonly type: 'connection-lost'; readonly connectionId: string };

export const PROFILE_LOOKUP_FAILURE = 'Unable to load profiles from this machine.';
export const PROFILE_CONNECTION_CLOSED = 'The connection to this machine closed. Try again.';
export const PROFILE_CREATE_FAILURE = 'The machine refused this request.';
export const PROFILE_CHOOSE_REQUIRED = 'Choose a profile first.';

export function createInitialProfileSheetState(
  open = false,
  harness: HarnessId = 'claude',
): ProfileSheetState {
  return {
    open,
    selectedHarness: harness,
    selectedDirectory: null,
    selectedProfile: null,
    lookup: { status: 'idle' },
    create: { status: 'idle' },
    createError: null,
    choices: {},
    selection: {},
  };
}

export function selectableProfileIds(
  response: SessionProfilesResponseMessage,
  harness: HarnessId = 'claude',
): readonly string[] {
  if (!Array.isArray(response.profiles)) return [];
  return response.profiles
    .filter(
      (profile) =>
        profile &&
        typeof profile.id === 'string' &&
        Array.isArray(profile.harnesses) &&
        profile.harnesses.includes(harness),
    )
    .map((profile) => profile.id);
}

export function offeredDefaultProfileId(
  response: SessionProfilesResponseMessage,
  harness: HarnessId = 'claude',
): string | null {
  const id = response.default?.id;
  return id !== undefined && selectableProfileIds(response, harness).includes(id) ? id : null;
}

export function canStartCreate(
  state: ProfileSheetState,
  directory: string,
  profileId: string,
  harness: HarnessId = state.selectedHarness,
): boolean {
  return (
    state.create.status !== 'pending' &&
    state.lookup.status === 'ready' &&
    state.selectedDirectory === directory &&
    state.selectedProfile === profileId &&
    selectableProfileIds(state.lookup.response, harness).includes(profileId)
  );
}

export function runProfileCreateIfAllowed<T>(
  state: ProfileSheetState,
  directory: string,
  profileId: string,
  request: () => T,
  harness: HarnessId = state.selectedHarness,
): { readonly allowed: false } | { readonly allowed: true; readonly result: T } {
  if (!canStartCreate(state, directory, profileId, harness)) return { allowed: false };
  return { allowed: true, result: request() };
}

export function activeChoicesKey(state: ProfileSheetState): string | undefined {
  if (
    !state.open ||
    state.lookup.status !== 'ready' ||
    state.lookup.response.refused ||
    state.selectedProfile === null
  ) return undefined;
  return sessionChoicesKey(
    state.lookup.connectionId,
    state.selectedHarness,
    state.selectedProfile,
  );
}

export function profileSheetReducer(
  state: ProfileSheetState,
  action: ProfileSheetAction,
): ProfileSheetState {
  switch (action.type) {
    case 'open':
      return { ...createInitialProfileSheetState(true, action.defaultHarness), connectionId: action.connectionId };
    case 'close':
      return createInitialProfileSheetState();
    case 'connection-admitted': {
      if (state.connectionId !== action.connectionId) return state;
      const harness = action.harnesses.length && !action.harnesses.includes(state.selectedHarness)
        ? (action.harnesses[0] ?? state.selectedHarness)
        : state.selectedHarness;
      const next = harness === state.selectedHarness ? state :
        profileSheetReducer({ ...state, create: { status: 'idle' } }, { type: 'harness-selected', harness });
      return {
        ...next,
        choices: {},
        selection: {},
        lookup: next.lookup.status === 'loading' ||
          (next.lookup.status === 'failed' && next.lookup.message === PROFILE_CONNECTION_CLOSED)
          ? { status: 'idle' }
          : next.lookup,
        create: { status: 'idle' },
        createError: state.create.status === 'pending' ? PROFILE_CONNECTION_CLOSED : next.createError,
      };
    }
    case 'request-error': {
      if (state.connectionId !== action.connectionId) return state;
      if (state.create.status === 'pending' && state.create.requestId === action.requestId) {
        return { ...state, create: { status: 'idle' }, createError: action.message || PROFILE_CREATE_FAILURE };
      }
      const key = Object.keys(state.choices).find((id) => {
        const choice = state.choices[id];
        return choice?.status === 'loading' && choice.requestId === action.requestId;
      });
      return key === undefined ? state :
        profileSheetReducer(state, { type: 'choices-expired', key, requestId: action.requestId });
    }
    case 'harness-selected': {
      if (state.create.status === 'pending') return state;
      let nextSelectedProfile = state.selectedProfile;
      if (state.lookup.status === 'ready') {
        const eligible = selectableProfileIds(state.lookup.response, action.harness);
        if (nextSelectedProfile === null || !eligible.includes(nextSelectedProfile)) {
          nextSelectedProfile = offeredDefaultProfileId(state.lookup.response, action.harness);
        }
      }
      return {
        ...state,
        selectedHarness: action.harness,
        selection: action.harness === state.selectedHarness ? state.selection : {},
        selectedProfile: nextSelectedProfile,
        createError: null,
      };
    }
    case 'directory-selected':
      if (state.create.status === 'pending') return state;
      return {
        ...state,
        selectedDirectory: action.directory,
        selectedProfile: null,
        selection: {},
        lookup: { status: 'idle' },
        create: { status: 'idle' },
        createError: null,
      };
    case 'path-edited':
      if (state.create.status === 'pending') return state;
      return {
        ...state,
        selectedDirectory: null,
        selectedProfile: null,
        selection: {},
        lookup: { status: 'idle' },
        createError: null,
      };
    case 'lookup-started':
      if (state.selectedDirectory !== action.directory) return state;
      return {
        ...state,
        selectedProfile: null,
        selection: {},
        lookup: {
          status: 'loading',
          directory: action.directory,
          requestId: action.requestId,
          connectionId: action.connectionId,
        },
        createError: null,
      };
    case 'lookup-failed':
      if (state.selectedDirectory !== action.directory) return state;
      return {
        ...state,
        selectedProfile: null,
        selection: {},
        lookup: { status: 'failed', directory: action.directory, message: action.message },
        create: { status: 'idle' },
        createError: null,
      };
    case 'lookup-response': {
      if (
        state.lookup.status !== 'loading' ||
        state.lookup.requestId !== action.response.requestId ||
        (action.connectionId !== undefined && state.lookup.connectionId !== action.connectionId) ||
        state.selectedDirectory !== state.lookup.directory
      ) {
        return state;
      }
      return {
        ...state,
        selectedProfile: offeredDefaultProfileId(action.response, state.selectedHarness),
        lookup: { ...state.lookup, status: 'ready', response: action.response },
        create: { status: 'idle' },
        createError: null,
      };
    }
    case 'profile-selected':
      if (state.create.status === 'pending' || state.lookup.status !== 'ready') return state;
      if (
        action.profileId !== '' &&
        !selectableProfileIds(state.lookup.response, state.selectedHarness).includes(
          action.profileId,
        )
      ) {
        return state;
      }
      return {
        ...state,
        selectedProfile: action.profileId || null,
        selection: action.profileId === state.selectedProfile ? state.selection : {},
        createError: null,
      };
    case 'choices-started':
      if (activeChoicesKey(state) !== action.key || state.choices[action.key]) return state;
      return { ...state, choices: { ...state.choices, [action.key]: action.choices } };
    case 'choices-response': {
      const { response } = action;
      const key = sessionChoicesKey(action.connectionId, response.harness, response.profileId);
      const pending = state.choices[key];
      if (pending?.status !== 'loading' || pending.requestId !== response.requestId) return state;
      const choice = action.receivedAt < pending.deadline ? response : { status: 'unavailable' } as const;
      return { ...state, choices: { ...state.choices, [key]: choice } };
    }
    case 'choices-expired': {
      const pending = state.choices[action.key];
      if (pending?.status !== 'loading' || pending.requestId !== action.requestId) return state;
      return { ...state, choices: { ...state.choices, [action.key]: { status: 'unavailable' } } };
    }
    case 'choice-selected':
      if (state.create.status === 'pending') return state;
      return { ...state, selection: action.selection, createError: null };
    case 'create-started':
      if (!state.open || state.create.status === 'pending') return state;
      if (action.profileId !== undefined && !canStartCreate(state, action.directory, action.profileId))
        return state;
      return {
        ...state,
        create: {
          status: 'pending',
          requestId: action.requestId,
          directory: action.directory,
          profileId: action.profileId,
          connectionId: action.connectionId,
        },
        createError: null,
      };
    case 'create-start-rejected':
      if (state.create.status === 'pending') return state;
      return { ...state, createError: PROFILE_CHOOSE_REQUIRED };
    case 'create-response': {
      if (state.create.status !== 'pending' || state.create.requestId !== action.requestId)
        return state;
      if (action.success) return createInitialProfileSheetState();
      const key = activeChoicesKey(state);
      if (action.code === 'CHOICE_UNAVAILABLE' && key !== undefined) {
        const choices = { ...state.choices };
        delete choices[key];
        return {
          ...state,
          choices,
          selection: {},
          create: { status: 'idle' },
          createError: CHOICE_REFUSAL,
        };
      }
      return {
        ...state,
        create: { status: 'idle' },
        createError: action.error || PROFILE_CREATE_FAILURE,
      };
    }
    case 'connection-lost': {
      const lookupTracksConnection =
        state.lookup.status === 'loading' || state.lookup.status === 'ready';
      const lookupConnectionId = lookupTracksConnection ? state.lookup.connectionId : null;
      const createTracksConnection = state.create.status === 'pending';
      const createConnectionId = createTracksConnection ? state.create.connectionId : null;
      const lookupLost = lookupConnectionId === action.connectionId;
      const createLost = createConnectionId === action.connectionId;
      if (!lookupLost && !createLost) return state;
      const lookupDirectory = lookupTracksConnection ? state.lookup.directory : null;
      const createDirectory = createTracksConnection ? state.create.directory : null;
      const directory = state.selectedDirectory ?? createDirectory ?? lookupDirectory;
      const createError = createLost && state.selectedDirectory === null
        ? PROFILE_CONNECTION_CLOSED
        : null;
      if (directory === null) {
        return {
          ...state,
          selectedProfile: null,
          choices: {},
          selection: {},
          create: createLost ? { status: 'idle' } : state.create,
          createError,
        };
      }
      return {
        ...state,
        selectedProfile: null,
        choices: {},
        selection: {},
        lookup: { status: 'failed', directory, message: PROFILE_CONNECTION_CLOSED },
        create: createLost ? { status: 'idle' } : state.create,
        createError,
      };
    }
  }
}
