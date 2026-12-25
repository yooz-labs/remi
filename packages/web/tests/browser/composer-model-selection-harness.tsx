/// <reference path="../../src/fontsource.d.ts" />
import '@fontsource-variable/inter-tight';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionChoiceSelection } from '@remi/shared';
import { ComposerModelChip } from '../../src/components/chat/ComposerModelChip';
import { InputArea } from '../../src/components/chat/InputArea';
import '../../src/index.css';
import { agyCatalog } from '../helpers/session-choices-sheet';

const params = new URLSearchParams(location.search);
const state = params.get('state');
const model = params.get('model');
document.documentElement.setAttribute('data-theme', params.get('theme') ?? 'light');

function Fixture() {
  const [selection, setSelection] = useState<SessionChoiceSelection>(
    ['pending', 'refused', 'uncertain'].includes(state ?? '') ? { model: agyCatalog[1]?.id } : {},
  );
  const [present, setPresent] = useState(state);
  const controls = state === 'unreported'
    ? undefined
    : { model: { id: model ?? (state === 'claude' ? 'claude-sonnet-5-6' : 'gemini-4-neon-high') } };
  const readOnly = state === 'claude' || state === 'unreported';
  return (
    <main className="mx-auto flex h-dvh max-w-4xl flex-col justify-end">
      {controls && <header className="px-3 py-2">Reported model · {controls.model.id}</header>}
      {present === 'refused' && <p role="status" className="px-3 py-2">That model is no longer offered. Pick another one.</p>}
      <InputArea
        onSend={() => false}
        modelChip={<ComposerModelChip controls={controls} picker={readOnly ? undefined : {
          profile: 'Workshop profile', usage: 'Five-hour window · 24% used',
          choices: { status: 'listed', models: agyCatalog },
          selection, label: agyCatalog.find(({ id }) => selection.model === id)?.label,
          state: selection.model ? present === 'uncertain' ? 'unconfirmed' : present === 'refused' ? 'unavailable' : 'pending' : undefined,
          load() {}, select(choice) { setSelection(choice); setPresent('pending'); }, newSession() {},
        }} />}
        leading={<button type="button" className="min-h-11 px-2">Attach</button>}
      />
    </main>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<Fixture />);
