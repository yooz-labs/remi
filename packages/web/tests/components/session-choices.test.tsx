import { expect, test } from 'bun:test';
import { type SessionChoiceSelection, createHelloAck, createSessionChoicesResponse, generateId, now } from '@remi/shared';
import type { DiscoverableSession } from '@remi/shared/types.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatHeader } from '../../src/components/chat/ChatHeader';
import { NewSessionModal } from '../../src/components/session/NewSessionModal';
import { sendNewSessionRequest } from '../../src/lib/profile-requests';
import {
  activeChoicesKey,
  profileSheetReducer,
  type ProfileSheetState,
} from '../../src/lib/profile-sheet-state';
import { launchChoice, reportedControlsLabel, sessionControlsHubSupport } from '../../src/lib/session-choices';
import { applyHelloAckSession, discoveredSessions, mergeSessionList } from '../../src/lib/session-list-state';
import type { ConnectionId } from '../../src/types';
import { agyCatalog, answerChoices, catalog, claudeCatalog, connectionId, directory, readyChoiceSheet, startChoices } from '../helpers/session-choices-sheet';

function render(state: ProfileSheetState, modelChoicesEnabled = true) {
  return renderToStaticMarkup(
    <NewSessionModal
      open={state.open}
      directories={[]}
      harnesses={['claude', 'codex', 'agy']}
      onClose={() => {}}
      profilesEnabled
      modelChoicesEnabled={modelChoicesEnabled}
      machineLabel="Studio"
      profileState={state}
      onStartSession={() => {}}
    />,
  );
}

test.each([
  ['loading', 'Asking for the models...'],
  ['signed_out', 'This profile is signed out. Sign in on Studio.'],
  ['unavailable', 'The models could not be read. You can start with the default.'],
  ['listed', 'Default model'],
  ['not_offered', null],
] as const)('model picker status %s permits Start', (status, text) => {
  const pending = startChoices();
  const state = status === 'loading' ? pending.state : answerChoices(pending, status);
  const markup = render(state);
  expect(markup).toMatch(/<button type="button" class="mt-3[^"]*">Start<\/button>/);
  if (text === null) expect(markup).not.toContain('The model this profile starts with');
  else {
    expect(markup).toContain(text);
    expect(markup).toContain('checked=""/><span>Default');
  }
  if (status !== 'listed') expect(markup).not.toContain('GPT-6 Luna');
  else {
    expect(markup).not.toContain('Search models');
    expect(markup.indexOf('GPT-6 Sol')).toBeLessThan(markup.indexOf('GPT-6 Luna'));
    expect(markup.indexOf('GPT-6 Luna')).toBeLessThan(markup.indexOf('GPT-6 Terra'));
  }
});

const launchCases: readonly [string, SessionChoiceSelection, SessionChoiceSelection][] = [
  ['default model', {}, {}],
  ['effort alone', { effort: 'high' }, {}],
  ['catalog default model', { model: 'sol' }, { model: 'sol' }],
  ['default effort', { model: 'luna', effort: 'medium' }, { model: 'luna' }],
  ['picked effort', { model: 'luna', effort: 'high' }, { model: 'luna', effort: 'high' }],
  ['unsupported effort', { model: 'luna', effort: 'other' }, { model: 'luna' }],
  ['model without efforts', { model: 'terra' }, { model: 'terra' }],
  ['model without default effort', { model: 'custom', effort: 'high' }, { model: 'custom', effort: 'high' }],
  ['missing model', { model: 'missing', effort: 'high' }, {}],
];
test.each(launchCases)('%s sends only the selected fields', (_label, selection, expected) => {
  const pending = startChoices();
  const state = answerChoices(pending, 'listed');
  const choice = launchChoice(state.choices[pending.key], selection);
  const send = (capabilities: readonly string[]) => {
    const frames: SessionChoiceSelection[] = [];
    sendNewSessionRequest({ protocolVersion: 1, capabilities }, (message) => {
      if (message.type !== 'create_session_request') throw Error('Expected create');
      frames.push({
        ...('model' in message && { model: message.model }),
        ...('effort' in message && { effort: message.effort }),
      });
      return true;
    }, directory, { profile: 'work', harness: 'codex', ...choice });
    expect(frames).toHaveLength(1);
    return frames[0] ?? {};
  };
  expect(send(['session_profiles', 'session_controls'])).toStrictEqual(expected);
  expect(send(['session_profiles'])).toStrictEqual({});
});

test('a selected model shows its efforts with the default checked, and search starts at nine models', () => {
  const extra = Array.from({ length: 5 }, (_, i) => ({
    id: `extra-${i}`,
    label: `Extra ${i}`,
    isDefault: false,
    efforts: [],
    defaultEffort: null,
  }));
  const pending = startChoices();
  const models = [...catalog, ...extra];
  const state = answerChoices(pending, 'listed', models);
  expect(render(state, false)).not.toContain('The model this profile starts with');
  expect(render(answerChoices(pending, 'listed', models.slice(0, 8)))).not.toContain('Search models');
  const selected = profileSheetReducer(state, { type: 'choice-selected', selection: { model: 'luna' } });
  const markup = render(selected);
  expect(markup).toContain('aria-label="Search models"');
  expect(markup).toContain('overflow-y-auto');
  expect(markup).toContain('checked=""/><span class="min-w-0">Medium</span>');
  expect(render(state)).not.toContain('>Effort<');
});

test('switching profiles or agents resets the choice and a late answer stays with its pair', () => {
  const work = startChoices();
  const chosen = profileSheetReducer(answerChoices(work, 'listed'), {
    type: 'choice-selected', selection: { model: 'luna', effort: 'high' },
  });
  const changed = profileSheetReducer(chosen, { type: 'profile-selected', profileId: 'default' });
  expect(changed.selection).toEqual({});
  const changedAgent = profileSheetReducer(chosen, { type: 'harness-selected', harness: 'claude' });
  expect(changedAgent.selection).toEqual({});
  expect(activeChoicesKey(changedAgent)).not.toBe(work.key);
  expect(profileSheetReducer(changed, { type: 'profile-selected', profileId: 'work' }).choices[work.key])
    .toEqual(chosen.choices[work.key]);

  const other = startChoices(profileSheetReducer(work.state, { type: 'profile-selected', profileId: 'default' }));
  const late = answerChoices({ ...work, state: other.state }, 'listed');
  expect(late.choices[other.key]).toBe(other.state.choices[other.key]);
  expect(render(late)).toContain('Asking for the models...');
  expect(render(late)).not.toContain('GPT-6 Luna');

  const expired = profileSheetReducer(work.state, { type: 'choices-expired', key: work.key, requestId: work.request.id });
  expect(answerChoices({ ...work, state: expired }, 'listed')).toBe(expired);
  expect(profileSheetReducer(work.state, {
    type: 'choices-started', key: work.key, choices: { status: 'unavailable' },
  })).toBe(work.state);

  const response = createSessionChoicesResponse(work.request, {
    status: 'listed', models: catalog, observedAt: now(),
  });
  const received = {
    type: 'choices-response', connectionId, response, receivedAt: performance.now(),
  } as const;
  expect(profileSheetReducer(work.state, { ...received, connectionId: 'other:18791' })).toBe(work.state);
  expect(profileSheetReducer(work.state, {
    ...received, response: { ...response, requestId: generateId() },
  })).toBe(work.state);
  const tooLate = profileSheetReducer(work.state, { ...received, receivedAt: received.receivedAt + 30_000 });
  expect(tooLate.choices[work.key]?.status).toBe('unavailable');
});

test('a correlated choice refusal preserves the form, clears the rejected choice, and asks again', () => {
  const pending = startChoices();
  const listed = answerChoices(pending, 'listed');
  const selected = profileSheetReducer(listed, { type: 'choice-selected', selection: { model: 'luna', effort: 'high' } });
  const requestId = generateId();
  const creating = profileSheetReducer(selected, {
    type: 'create-started', requestId, directory, connectionId, profileId: 'work',
  });
  const refusal = { type: 'create-response', requestId, success: false, code: 'CHOICE_UNAVAILABLE' } as const;
  expect(profileSheetReducer(creating, { ...refusal, requestId: generateId() })).toBe(creating);
  const refused = profileSheetReducer(creating, refusal);
  expect(refused).toMatchObject({ open: true, selectedDirectory: directory, selectedProfile: 'work', selection: {} });
  expect(refused.choices[pending.key]).toBeUndefined();
  expect(render(refused)).toContain('That model is no longer offered. Pick another one.');
  expect(render(refused)).toContain('Asking for the models...');
});

test('a live session row replaces or clears the attached model and effort report', () => {
  const id = generateId();
  const connection = connectionId as ConnectionId;
  const hub = createHelloAck('fixture', null, { capabilities: ['session_controls'] });
  const reportsModel = sessionControlsHubSupport(hub);
  const ack = createHelloAck('fixture', id, {
    harness: 'codex', attachState: 'attached',
    controls: { model: { id: 'luna', label: 'GPT-6 Luna' }, effort: 'high' },
  });
  expect(sessionControlsHubSupport(ack)).toBeUndefined();
  const updateFromAck = {
    connectionId: connection, sessionId: id, relayConnection: true, profileDisplay: 'header',
    claudeSessionId: undefined, transcriptPath: undefined,
  } as const;
  const attached = applyHelloAckSession([], { ...updateFromAck, reportsModel, message: ack });
  const absent = applyHelloAckSession([], {
    ...updateFromAck, reportsModel, message: createHelloAck('fixture', id, { harness: 'codex', attachState: 'attached' }),
  });
  expect(renderToStaticMarkup(<ChatHeader session={absent[0]} />)).toContain('Model unreported');
  const session = attached[0];
  if (!session) throw Error('Missing attached session');
  expect(renderToStaticMarkup(<ChatHeader session={session} />)).toContain('GPT-6 Luna · High');
  expect(renderToStaticMarkup(<ChatHeader session={{ ...session, controls: undefined }} />))
    .toContain('Model unreported');
  const legacy = applyHelloAckSession(attached, {
    ...updateFromAck, reportsModel: sessionControlsHubSupport(createHelloAck('legacy', null)),
    message: createHelloAck('legacy', id),
  })[0];
  if (!legacy) throw Error('Missing legacy session');
  expect(renderToStaticMarkup(<ChatHeader session={legacy} />)).not.toContain('Model unreported');
  expect(renderToStaticMarkup(<ChatHeader session={{ ...session, connectionStatus: 'disconnected' }} />))
    .not.toContain('GPT-6 Luna');
  const offline = renderToStaticMarkup(<ChatHeader session={{ ...session, connectionStatus: 'unreachable' }} />);
  expect(offline).toContain('Offline');
  expect(offline).toContain('GPT-6 Luna · High');
  const row: DiscoverableSession = {
    sessionId: id, projectPath: directory, lastActivity: now(), status: 'idle', source: 'daemon',
    canAttach: true, canResume: false, messageCount: 0,
  };
  const update = (controls?: DiscoverableSession['controls']) => mergeSessionList(attached, {
    connectionId: connection,
    helloAckSessionId: id,
    reportsModel,
    evicted: new Set(),
    discovered: discoveredSessions([{ ...row, controls }], {
      connectionId: connection, activeSessionId: id, helloAckSessionId: id, profileDisplay: 'header', reportsModel,
    }),
  });
  const changed = update({ model: { id: 'sol' }, effort: 'medium' })[0];
  const cleared = update()[0];
  if (!changed || !cleared) throw Error('Missing updated session');
  expect(renderToStaticMarkup(<ChatHeader session={changed} />)).toContain('sol · Medium');
  expect(cleared.controls).toBeUndefined();
  expect(renderToStaticMarkup(<ChatHeader session={cleared} />)).toContain('Model unreported');
  expect(renderToStaticMarkup(<ChatHeader session={cleared} />)).not.toContain('GPT-6 Luna');
  const [retained] = mergeSessionList(absent, {
    connectionId: connection, discovered: [], evicted: new Set(), helloAckSessionId: id, reportsModel: false,
  });
  expect(renderToStaticMarkup(<ChatHeader session={retained} />)).not.toContain('Model unreported');
  expect(reportedControlsLabel({ model: { id: 's\u202eol\n' } })).toBe('s\\u202Eol\\u000A');
  expect(reportedControlsLabel({ model: { id: 's'.repeat(200) } })).toHaveLength(128);
  expect(reportedControlsLabel({ model: { id: 's'.repeat(125) + '\tmore' } })).toBe('s'.repeat(125) + '…');
});


test('Claude offers a separate effort and Antigravity offers atomic model ids', () => {
  const claudePending = startChoices(readyChoiceSheet('claude'));
  const claude = answerChoices(claudePending, 'listed', claudeCatalog);
  const claudeSelection = { model: 'sonnet', effort: 'high' };
  const selectedClaude = profileSheetReducer(claude, { type: 'choice-selected', selection: claudeSelection });
  const claudePicker = render(selectedClaude);
  expect(claudePicker).toContain('Claude Sonnet');
  expect(claudePicker).toContain('>Effort</legend>');
  expect(launchChoice(claude.choices[claudePending.key], claudeSelection)).toEqual(claudeSelection);
  const agyPending = startChoices(readyChoiceSheet('agy'));
  const agy = answerChoices(agyPending, 'listed', agyCatalog);
  const choice = { model: 'gemini-4-neon-high' };
  const selected = profileSheetReducer(agy, { type: 'choice-selected', selection: choice });
  expect(render(selected)).toContain('Gemini Neon (High)');
  expect(render(selected)).not.toContain('>Effort</legend>');
  expect(launchChoice(agy.choices[agyPending.key], choice)).toEqual(choice);
});
