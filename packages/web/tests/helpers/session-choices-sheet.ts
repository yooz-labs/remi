import {
  type SessionModelChoice,
  createSessionChoicesRequest,
  createSessionChoicesResponse,
  createSessionProfilesResponse,
  generateId,
  now,
} from '@remi/shared';
import {
  activeChoicesKey,
  createInitialProfileSheetState,
  profileSheetReducer,
} from '../../src/lib/profile-sheet-state';

export const connectionId = 'studio:18790';
export const directory = '/work/atlas-web';
export const catalog = [
  { id: 'sol', label: 'GPT-6 Sol', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
  { id: 'luna', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: false },
  { id: 'terra', label: 'GPT-6 Terra', efforts: [], defaultEffort: null, isDefault: false },
  { id: 'custom', label: 'Custom model', efforts: ['high'], defaultEffort: null, isDefault: false },
] satisfies SessionModelChoice[];

export function readyChoiceSheet() {
  const state = createInitialProfileSheetState(true, 'codex');
  const requestId = generateId();
  return profileSheetReducer({
    ...state,
    selectedDirectory: directory,
    lookup: { status: 'loading', requestId, directory, connectionId },
  }, {
    type: 'lookup-response',
    response: createSessionProfilesResponse(requestId, [
      { id: 'work', label: 'Work', harnesses: ['claude', 'codex'] },
      { id: 'default', label: 'Default sign-in', harnesses: ['codex'] },
    ], { id: 'work', source: 'folder' }),
  });
}

export function startChoices(state = readyChoiceSheet()) {
  const key = activeChoicesKey(state);
  if (!key || !state.selectedProfile) throw Error('Missing profile selection');
  const request = createSessionChoicesRequest(state.selectedProfile, state.selectedHarness);
  return {
    key,
    request,
    state: profileSheetReducer(state, {
      type: 'choices-started',
      key,
      choices: { status: 'loading', requestId: request.id, deadline: performance.now() + 15_000 },
    }),
  };
}

export function answerChoices(
  pending: ReturnType<typeof startChoices>,
  status: 'listed' | 'signed_out' | 'unavailable' | 'not_offered',
  models: readonly SessionModelChoice[] = catalog,
) {
  return profileSheetReducer(pending.state, {
    type: 'choices-response',
    connectionId,
    receivedAt: performance.now(),
    response: createSessionChoicesResponse(pending.request, {
      status,
      models: status === 'listed' ? models : [],
      observedAt: now(),
    }),
  });
}
