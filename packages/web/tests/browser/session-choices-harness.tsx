/// <reference path="../../src/fontsource.d.ts" />
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import { generateId, now } from '@remi/shared';
import { useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { NewSessionModal } from '../../src/components/session/NewSessionModal';
import '../../src/index.css';
import { profileSheetReducer } from '../../src/lib/profile-sheet-state';
import { answerChoices, catalog, connectionId, directory, startChoices } from '../helpers/session-choices-sheet';

const params = new URLSearchParams(location.search);
const view = params.get('state');
document.documentElement.setAttribute('data-theme', params.get('theme') ?? 'light');

function initialState() {
  const pending = startChoices();
  if (view === 'signed-out') return answerChoices(pending, 'signed_out');
  if (view === 'unavailable') return answerChoices(pending, 'unavailable');
  if (view === 'many') return answerChoices(pending, 'listed', [
    ...catalog,
    ...Array.from({ length: 8 }, (_, i) => ({
      ...catalog[1],
      id: `luna-${i + 1}`,
      label: `GPT-6 Luna variant ${i + 1}`,
    })),
  ]);
  const listed = answerChoices(pending, 'listed');
  if (view !== 'refused') return listed;
  const requestId = generateId();
  return profileSheetReducer(profileSheetReducer(listed, {
    type: 'create-started', requestId, connectionId, directory, profileId: 'work',
  }), { type: 'create-response', requestId, success: false, code: 'CHOICE_UNAVAILABLE' });
}

function Sheet() {
  const [state, dispatch] = useReducer(profileSheetReducer, undefined, initialState);
  return (
    <NewSessionModal
      open={state.open}
      onClose={() => dispatch({ type: 'close' })}
      onStartSession={() => {}}
      directories={[{ directory, lastUsed: now(), sessionCount: 1, displayName: 'atlas-web' }]}
      harnesses={['claude', 'codex']}
      selectedHarness={state.selectedHarness}
      onSelectHarness={(harness) => dispatch({ type: 'harness-selected', harness })}
      profilesEnabled
      profileState={state}
      onProfileAction={dispatch}
      modelChoicesEnabled
      machineLabel="Studio"
      profileUsage={{
        id: 'work',
        label: 'Work',
        billing: 'subscription',
        refreshSource: 'codex',
        thresholds: { warn: 90, offer: 95 },
        windows: [{ id: 'primary', source: 'codex', lengthMinutes: 300, usedPercent: 62, observedAt: Date.now() - 180_000 }],
      }}
    />
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Sheet />);
