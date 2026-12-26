import { expect, test } from 'bun:test';
import { COMPACT_RESULT_CODES, type HandoffBriefResult, type ProtocolMessage, createCompactResult, createError, createHelloAck, generateId, now } from '@remi/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installMiniDom } from '../helpers/mini-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionActionSheet } from '../../src/components/chat/SessionActionSheet';
import { useConnectModalState, useSessionConnectionEffects, useSessionState } from '../../src/hooks/useSessionLifecycleActions';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';
import { compactNotice, useSessionActions } from '../../src/hooks/useSessionActions';
import { ComposerRoutes } from '../../src/lib/composer-routes';

const binding = { harness: 'codex', harnessSessionId: 'thread' };
test('Direct and Relay actions are independent and require current attached hello', () => {
  for (const mode of ['direct', 'relay'] as const) {
    const routes = new ComposerRoutes(mode);
    routes.hello(createHelloAck('test', 'session'), binding);
    expect(routes.get('session')?.compact).toBeFalsy();
    const attached = (capabilities: string[]) => routes.hello(createHelloAck('test', 'session', {
      attachState: 'attached', capabilities,
    }), binding);
    attached(['session_compaction']);
    expect(!!routes.get('session')?.compact).toBe(mode === 'direct');
    if (mode === 'relay') routes.hello(createHelloAck('test', null, {
      capabilities: ['session_actions_relay'],
    }), binding);
    expect(routes.get('session')).toMatchObject({ compact: true, brief: false });
    attached(['handoff_brief']);
    expect(routes.get('session')).toMatchObject({ compact: false, brief: true });
    routes.bind('session', { ...binding, harnessSessionId: 'replacement' });
    expect(routes.get('session')).toMatchObject({ compact: false, brief: false });
    routes.detach('session');
    expect(routes.get('session')?.actionScope).toBeUndefined();
  }
});

test('compaction outcomes use nine distinct sentences and a safe fallback', () => {
  const notices = COMPACT_RESULT_CODES.map((code) =>
    compactNotice(createCompactResult('request', 'session', 'refused', { code })));
  expect(new Set(notices).size).toBe(9);
  expect(notices).not.toContain('The session could not compact.');
  expect(compactNotice(createCompactResult('request', 'session', 'refused')))
    .toBe('The session could not compact.');
  expect(compactNotice(createCompactResult('request', 'session', 'not_confirmed')))
    .toBe('Compaction could not be confirmed.');
  expect(compactNotice(createCompactResult('request', 'session', 'refused', {
    code: 'prompt_up', reason: 'Some /compact text may remain in the terminal; check it before retrying.',
  }))).toContain('Compaction text may remain in the terminal.');
});

test('handoff content renders as text and dismissal removes it', () => {
  const actions = { compact: undefined, compacting: false, brief: undefined, notice: undefined, dismiss: () => {} };
  const markup = renderToStaticMarkup(<SessionActionSheet actions={{
    ...actions, sheet: {
      requestId: 'request', title: 'Handoff brief',
      text: '<script>sentinel</script>', omissions: ['final_answer'],
    },
  }} />);
  expect(markup).toContain('&lt;script&gt;sentinel&lt;/script&gt;');
  expect(markup).toContain('Latest final answer');
  expect(renderToStaticMarkup(<SessionActionSheet actions={{ ...actions, sheet: undefined }} />)).toBe('');
});

function mountActions() {
  const dom = installMiniDom();
  const root = createRoot(dom.host);
  const sent: ProtocolMessage[] = [];
  const scope = { sessionId: 'session', connectionId: 'socket', attachment: {}, compact: true, brief: true };
  let actions!: ReturnType<typeof useSessionActions>;
  function Capture({ current }: { current: typeof scope | undefined }) {
    actions = useSessionActions(current, (_, _attachment, message) => {
      sent.push(message);
      return true;
    }, scope.sessionId);
    return null;
  }
  return {
    scope, sent,
    get actions() { return actions; },
    show(current: typeof scope | undefined) {
      act(() => root.render(<Capture current={current} />));
    },
    close() {
      act(() => root.unmount());
      dom.restore();
    },
  };
}

function briefResult(request: ProtocolMessage): HandoffBriefResult {
  return {
    type: 'handoff_brief_result', id: generateId(), requestId: request.id, timestamp: now(),
    sessionId: 'session', outcome: 'ready', brief: 'Current brief', omitted: [],
  };
}

test('mounted brief survives an unrelated compact capability change and correlates its result', () => {
  const view = mountActions();
  const { scope, sent } = view;
  try {
    view.show(scope);
    act(() => {
      view.actions.brief?.();
      view.actions.brief?.();
    });
    expect(sent).toHaveLength(1);
    const request = sent[0]!;
    const result = briefResult(request);
    view.show({ ...scope, compact: false });
    expect(view.actions.sheet?.status).toBe('Reading handoff brief…');
    act(() => {
      view.actions.receive(scope.connectionId, { ...result, sessionId: 'another' }, scope.attachment);
      view.actions.receive(scope.connectionId, result, {});
      view.actions.receive('another', result, scope.attachment);
      view.actions.receive(scope.connectionId, createCompactResult(request.id, 'session', 'completed'), scope.attachment);
    });
    expect(view.actions.sheet?.status).toBe('Reading handoff brief…');
    act(() => view.actions.receive(scope.connectionId, result, scope.attachment));
    expect(view.actions.sheet?.text).toBe('Current brief');
    view.show(scope);
    expect(view.actions.sheet?.text).toBe('Current brief');
    view.show({ ...scope, brief: false });
    expect(view.actions.sheet).toBeUndefined();
  } finally {
    view.close();
  }
});

test('mounted brief never reopens after dismiss, detach, or binding rotation', () => {
  const view = mountActions();
  const routes = new ComposerRoutes('direct');
  const ack = createHelloAck('test', 'session', { attachState: 'attached', capabilities: ['handoff_brief'] });
  const run = () => {
    act(() => view.actions.brief?.());
    return briefResult(view.sent.at(-1)!);
  };
  try {
    routes.hello(ack, binding);
    const beforeScope = routes.get('session')!.actionScope!;
    const scope = { ...view.scope, attachment: beforeScope };
    view.show(scope);
    const dismissed = run();
    act(() => view.actions.dismiss());
    act(() => view.actions.receive(scope.connectionId, dismissed, beforeScope));
    expect(view.actions.sheet).toBeUndefined();

    const rotated = run();
    const nextBinding = { ...binding, harnessSessionId: 'replacement' };
    routes.bind('session', nextBinding);
    routes.hello(ack, nextBinding);
    const afterScope = routes.get('session')!.actionScope!;
    expect(afterScope).toBeDefined();
    expect(beforeScope).not.toBe(afterScope);
    view.show({ ...scope, attachment: afterScope });
    act(() => view.actions.receive(scope.connectionId, rotated, beforeScope));
    expect(view.actions.sheet).toBeUndefined();

    const detached = run();
    routes.detach('session');
    view.show(undefined);
    act(() => view.actions.receive(scope.connectionId, detached, afterScope));
    expect(view.actions.sheet).toBeUndefined();
  } finally {
    view.close();
  }
});

test('mounted handoff timeout settles once and discards a late result', async () => {
  const view = mountActions();
  try {
    view.show(view.scope);
    act(() => view.actions.brief?.());
    const result = briefResult(view.sent[0]!);
    await act(async () => { await Bun.sleep(7100); });
    expect(view.actions.sheet?.status).toBe('The handoff brief is unavailable.');
    act(() => view.actions.receive(view.scope.connectionId, result, view.scope.attachment));
    expect(view.actions.sheet?.text).toBeUndefined();
  } finally {
    view.close();
  }
}, 10_000);

test('a mounted session discards its context report across disconnect and reconnect', () => {
  const dom = installMiniDom();
  const root = createRoot(dom.host);
  const connectionId = 'socket' as ConnectionId;
  const initial: UISession = {
    id: 'session', connectionId, name: 'Session', status: 'idle', connectionStatus: 'connected',
    createdAt: now(), lastActiveAt: now(), unreadCount: 0,
    contextUsage: { usedTokens: 25, windowTokens: 100, observedAt: 1 },
  };
  let model!: ReturnType<typeof useSessionState>;
  const requestSessionList = () => true;
  function Capture({ connections }: { connections: ConnectionState[] }) {
    model = useSessionState();
    const modal = useConnectModalState();
    useSessionConnectionEffects({ manager: { connections, requestSessionList }, session: model, modal });
    return null;
  }
  const show = (status: ConnectionState['status']) => act(() => root.render(<Capture connections={[{
    status, connectionId, url: 'ws://fixture', mode: 'direct', signedDirect: false,
    serverFingerprint: null, needsPassphrase: false, error: null, sessionId: 'session',
    attachState: 'attached', imageUploadState: { phase: 'idle' }, imageUploadEnabled: false,
  }]} />));
  try {
    show('connected');
    act(() => model.setSessions([initial]));
    expect(model.sessions[0]?.contextUsage).toEqual(initial.contextUsage);
    show('disconnected');
    expect(model.sessions[0]?.connectionStatus).toBe('disconnected');
    expect(model.sessions[0]?.contextUsage).toBeUndefined();
    show('connected');
    expect(model.sessions[0]?.connectionStatus).toBe('connected');
    expect(model.sessions[0]?.contextUsage).toBeUndefined();
  } finally {
    act(() => root.unmount());
    dom.restore();
  }
});


test('request errors settle only the action on its original attachment', () => {
  const view = mountActions();
  const { scope } = view;
  const attachment = (sessionId: string) => sessionId === scope.sessionId ? scope.attachment : undefined;
  try {
    view.show(scope);
    for (const kind of ['compact', 'brief'] as const) {
      act(() => view.actions[kind]?.());
      const request = view.sent.at(-1)!;
      const { id: requestId } = request;
      const error = createError('REQUEST_REFUSED', 'Request refused', { requestId });
      act(() => {
        expect(view.actions.receiveError('other-socket', error, attachment)).toBe(false);
        expect(view.actions.receiveError(scope.connectionId, error, () => ({}))).toBe(false);
        expect(view.actions.receiveError(scope.connectionId, createError('REQUEST_REFUSED', 'Refused', {
          requestId, sessionId: 'other-session',
        }), attachment)).toBe(false);
        expect(view.actions.receiveError(scope.connectionId, createError('REQUEST_REFUSED', 'Refused'), attachment)).toBe(false);
      });
      if (kind === 'compact') expect(view.actions.compacting).toBe(true);
      else expect(view.actions.sheet?.status).toBe('Reading handoff brief…');

      act(() => expect(view.actions.receiveError(scope.connectionId, error, attachment)).toBe(true));
      if (kind === 'compact') {
        expect(view.actions.compacting).toBe(false);
        expect(view.actions.notice).toBe('The session could not compact.');
      } else {
        expect(view.actions.sheet?.status).toBe('The handoff brief is unavailable.');
      }
      expect(view.actions.receiveError(scope.connectionId, error, attachment)).toBe(false);
    }
  } finally {
    view.close();
  }
});
