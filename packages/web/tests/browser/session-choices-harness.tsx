/// <reference path="../../src/fontsource.d.ts" />
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import { createHelloAck, generateId, now } from '@remi/shared';
import { useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatHeader } from '../../src/components/chat/ChatHeader';
import { sessionControlsHubSupport } from '../../src/lib/session-choices';
import { applyHelloAckSession } from '../../src/lib/session-list-state';
import type { ConnectionId } from '../../src/types';
import { NewSessionModal } from '../../src/components/session/NewSessionModal';
import '../../src/index.css';
import { profileSheetReducer } from '../../src/lib/profile-sheet-state';
import { agyCatalog, answerChoices, catalog, claudeCatalog, connectionId, directory, readyChoiceSheet, startChoices } from '../helpers/session-choices-sheet';

const params = new URLSearchParams(location.search);
const view = params.get('state');
document.documentElement.setAttribute('data-theme', params.get('theme') ?? 'light');

function initialState() {
  if (view === 'agy-choice') return answerChoices(startChoices(readyChoiceSheet('agy')), 'listed', agyCatalog);
  if (view === 'claude-choice') return answerChoices(startChoices(readyChoiceSheet('claude')), 'listed', claudeCatalog);
  if (view === 'claude-default') return answerChoices(startChoices(readyChoiceSheet('claude')), 'listed', []);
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
      harnesses={['claude', 'codex', 'agy']}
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
function Header() {
  const sessionId = generateId();
  const hub = createHelloAck('fixture', null, { capabilities: ['session_controls'] });
  const [session] = applyHelloAckSession([], {
    connectionId: connectionId as ConnectionId,
    sessionId,
    relayConnection: false,
    claudeSessionId: undefined,
    transcriptPath: undefined,
    profileDisplay: 'header',
    reportsModel: sessionControlsHubSupport(hub),
    message: createHelloAck('fixture', sessionId, {
      harness: view === 'agy-report' ? 'agy' : 'claude',
      attachState: 'attached',
      ...(view === 'claude-report' && { controls: { model: { id: 'claude-sonnet-5-6' }, effort: 'high' } }),
      ...(view === 'agy-report' && { controls: { model: { id: 'gemini-4-neon-high' } } }),
    }),
  });
  return session ? <ChatHeader session={{ ...session, cwd: directory }} /> : null;
}
if (root) createRoot(root).render(view?.endsWith('-report') ? <Header /> : <Sheet />);
