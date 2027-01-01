import { describe, expect, test } from 'bun:test';
import {
  createError,
  createHelloAck,
  createSessionChoicesResponse,
  createSessionControlsUpdateResult,
  generateId,
  now,
  SESSION_ACTIONS_RELAY_CAPABILITY,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  UNIFIED_COMPOSER_CAPABILITY,
  type ProtocolMessage,
  type SessionControls,
  type SessionControlsUpdateRequestMessage,
  type SessionModelChoice,
} from '@remi/shared';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComposerModelChip } from '../../src/components/chat/ComposerModelChip';
import { ModelPicker } from '../../src/components/session/ModelPicker';
import { useComposerModel } from '../../src/hooks/useComposerModel';
import { ComposerRoutes } from '../../src/lib/composer-routes';
import type { ConnectionId, ConnectionState, UISession } from '../../src/types';
import { installMiniDom } from '../helpers/mini-dom';

const sessionId = generateId();
const threadBinding = { harness: 'claude', harnessSessionId: 'conv-1' };
const messageBinding = { harness: 'agy', harnessSessionId: 'root' };

const threadModels: readonly SessionModelChoice[] = [
  { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', isDefault: true },
  { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: false },
  { id: 'haiku', label: 'Haiku', efforts: [], defaultEffort: null, isDefault: false },
];

const threadChild = createHelloAck('fixture', sessionId, {
  capabilities: [UNIFIED_COMPOSER_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
  attachState: 'attached',
  composer: { input: true, attachments: false },
  composerModelSelection: 'thread',
});

const threadRelayHub = createHelloAck('fixture', null, {
  capabilities: [
    UNIFIED_COMPOSER_CAPABILITY,
    SESSION_CONTROLS_CAPABILITY,
    SESSION_CONTROLS_UPDATE_CAPABILITY,
    SESSION_ACTIONS_RELAY_CAPABILITY,
  ],
  composerModelSelection: 'relay',
});

describe('ComposerRoutes dual Relay and Direct capability gate for thread mode', () => {
  test('Direct thread mode requires session_controls_update capability', () => {
    const direct = new ComposerRoutes('direct');
    direct.hello({ ...threadChild, capabilities: [UNIFIED_COMPOSER_CAPABILITY] }, threadBinding);
    expect(direct.get(sessionId)?.modelSelection).toBeUndefined();
    expect(direct.get(sessionId)?.controlsUpdate).toBe(false);

    direct.hello(threadChild, threadBinding);
    const first = direct.get(sessionId);
    expect(first?.modelSelection?.mode).toBe('thread');
    expect(first?.controlsUpdate).toBe(true);

    // Benign hello_ack refresh preserves both modelSelection.epoch and actionScope.
    direct.hello(threadChild, threadBinding);
    const refreshed = direct.get(sessionId);
    expect(refreshed?.modelSelection?.epoch).toBe(first?.modelSelection?.epoch);
    expect(refreshed?.actionScope).toBe(first?.actionScope);
  });

  test('Relay thread mode requires hub session_actions_relay + session_controls_update + session_controls and child session_controls_update', () => {
    const missingHubCases = [
      { ...threadRelayHub, capabilities: [UNIFIED_COMPOSER_CAPABILITY, SESSION_CONTROLS_CAPABILITY, SESSION_ACTIONS_RELAY_CAPABILITY] },
      { ...threadRelayHub, capabilities: [UNIFIED_COMPOSER_CAPABILITY, SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY] },
      { ...threadRelayHub, capabilities: [UNIFIED_COMPOSER_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY, SESSION_ACTIONS_RELAY_CAPABILITY] },
      { ...threadRelayHub, composerModelSelection: undefined },
    ];
    for (const badHub of missingHubCases) {
      const relay = new ComposerRoutes('relay');
      relay.hello(badHub, threadBinding);
      relay.hello(threadChild, threadBinding);
      expect(relay.get(sessionId)?.modelSelection).toBeUndefined();
      expect(relay.get(sessionId)?.controlsUpdate).toBe(false);
    }

    const relayMissingChild = new ComposerRoutes('relay');
    relayMissingChild.hello(threadRelayHub, threadBinding);
    relayMissingChild.hello({ ...threadChild, capabilities: [UNIFIED_COMPOSER_CAPABILITY] }, threadBinding);
    expect(relayMissingChild.get(sessionId)?.modelSelection).toBeUndefined();
    expect(relayMissingChild.get(sessionId)?.controlsUpdate).toBe(false);

    const relayCapable = new ComposerRoutes('relay');
    relayCapable.hello(threadRelayHub, threadBinding);
    relayCapable.hello(threadChild, threadBinding);
    expect(relayCapable.get(sessionId)?.modelSelection?.mode).toBe('thread');
    expect(relayCapable.get(sessionId)?.controlsUpdate).toBe(true);
  });
});

function mountThreadModel(options?: {
  readonly status?: UISession['status'];
  readonly initialControls?: SessionControls;
  readonly updateTimeoutMs?: number;
  readonly mode?: 'direct' | 'relay';
}) {
  const dom = installMiniDom();
  const root = createRoot(dom.host);
  const routeMode = options?.mode ?? 'relay';
  const routes = new ComposerRoutes(routeMode);
  if (routeMode === 'relay') routes.hello(threadRelayHub, threadBinding);
  routes.hello(threadChild, threadBinding);

  const connectionId = (routeMode === 'relay' ? 'relay:1' : 'session') as ConnectionId;
  const relayPin = routeMode === 'relay' ? { relayUrl: 'wss://relay.example.test', machinePublicKey: 'pk' } : undefined;
  let currentConnection: ConnectionState = {
    connectionId,
    url: routeMode === 'relay' ? 'wss://relay.example.test' : 'ws://fixture',
    status: 'connected',
    mode: routeMode,
    signedDirect: routeMode === 'direct',
    serverFingerprint: 'machine',
    needsPassphrase: false,
    error: null,
    sessionId: routeMode === 'relay' ? null : sessionId,
    attachState: routeMode === 'relay' ? null : 'attached',
    capabilities: routeMode === 'relay' ? [...(threadRelayHub.capabilities ?? [])] : [...(threadChild.capabilities ?? [])],
    protocolVersion: 1,
    ...(relayPin && { relayPin }),
    imageUploadState: { phase: 'idle' },
    imageUploadEnabled: false,
    composerRoutes: routes.all,
  };
  const catalogHub: ConnectionState = routeMode === 'relay'
    ? currentConnection
    : {
        ...currentConnection,
        connectionId: 'hub' as ConnectionId,
        sessionId: null,
        attachState: null,
        capabilities: [...(threadRelayHub.capabilities ?? [])],
        socket: {},
      };
  let currentSession: UISession = {
    id: sessionId,
    connectionId,
    name: 'Thread Session',
    createdAt: now(),
    lastActiveAt: now(),
    status: options?.status ?? 'idle',
    connectionStatus: 'connected',
    unreadCount: 0,
    controls: options?.initialControls ?? { model: { id: 'opus', label: 'Opus' }, effort: 'high' },
  };
  const requests: Parameters<typeof useComposerModel>[0]['requests'] = { current: new Map() };
  const sentChat: unknown[] = [];
  const sentUpdates: { connectionId: ConnectionId; attachment: object; message: SessionControlsUpdateRequestMessage }[] = [];
  let allowActionSend = true;
  let rendered!: ReturnType<typeof useComposerModel>;

  function Capture({ row, conn, hubConn }: { row: UISession; conn: ConnectionState; hubConn: ConnectionState }) {
    rendered = useComposerModel({
      session: row,
      connection: conn,
      connections: routeMode === 'relay' ? [conn] : [conn, hubConn],
      requests,
      usage: [],
      openNewSession: () => {},
      send: (...args) => {
        sentChat.push(args);
        return true;
      },
      sendMessage: (_id, message) => {
        if (message.type !== 'session_choices_request') return false;
        requests.current.get(message.id)?.receive(
          createSessionChoicesResponse(message, {
            status: 'listed',
            models: [...threadModels],
            observedAt: now(),
          }),
        );
        return true;
      },
      sendSessionAction: (id, attachment, message: ProtocolMessage) => {
        if (message.type !== 'session_controls_update_request') return false;
        sentUpdates.push({ connectionId: id, attachment, message });
        return allowActionSend;
      },
      onControlsApplied: (_id, _sid, controls) => {
        currentSession = { ...currentSession, controls };
      },
      ...(options?.updateTimeoutMs !== undefined && { updateTimeoutMs: options.updateTimeoutMs }),
    });
    return null;
  }

  function render() {
    act(() => root.render(createElement(Capture, { row: currentSession, conn: currentConnection, hubConn: catalogHub })));
  }

  return {
    routes,
    connectionId,
    sentUpdates,
    sentChat,
    get model() {
      return rendered;
    },
    get session() {
      return currentSession;
    },
    setAllowActionSend(value: boolean) {
      allowActionSend = value;
    },
    setSession(patch: Partial<UISession>) {
      currentSession = { ...currentSession, ...patch };
      render();
    },
    refreshBenignHello() {
      routes.hello(threadChild, threadBinding);
      currentConnection = { ...currentConnection, composerRoutes: routes.all };
      render();
    },
    rebindConversation() {
      routes.hello(threadChild, { ...threadBinding, harnessSessionId: 'conv-2' });
      currentConnection = { ...currentConnection, composerRoutes: routes.all };
      render();
    },
    render,
    load() {
      act(() => rendered.picker?.load());
    },
    close() {
      act(() => root.unmount());
      dom.restore();
    },
  };
}

describe('useComposerModel standalone thread controls update', () => {
  test('immediate, empty-efforts null clear, next_turn, benign hello refresh, uncertain, and refusal rollback', () => {
    const m = mountThreadModel();
    try {
      m.render();
      m.load();

      // Pre-selected from reported controls.
      expect(m.model.picker?.mode).toBe('thread');
      expect(m.model.picker?.selection).toEqual({ model: 'opus', effort: 'high' });

      // 1. Model switch Opus (high) -> Sonnet reconciles effort to high.
      act(() => m.model.picker?.select({ model: 'sonnet' }));
      expect(m.sentUpdates).toHaveLength(1);
      const first = m.sentUpdates[0];
      if (!first) throw new Error('Expected first update');
      expect(first.message.model).toBe('sonnet');
      expect(first.message.effort).toBe('high');
      expect(m.model.picker?.isUpdating).toBe(true);

      // Benign hello_ack refresh preserves in-flight update and loaded choices.
      m.refreshBenignHello();
      expect(m.model.picker?.isUpdating).toBe(true);
      expect(m.model.picker?.choices?.status).toBe('listed');

      // Accepted immediate omitting model.label preserves display label when model.id matches.
      const firstResult = createSessionControlsUpdateResult(first.message.id, sessionId, 'accepted', {
        appliedOn: 'immediate',
        controls: { model: { id: 'sonnet' }, effort: 'high' },
      });
      act(() => m.model.receiveUpdateResult(m.connectionId, firstResult, m.routes.get(sessionId)?.actionScope));
      m.render();
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.session.controls).toEqual({ model: { id: 'sonnet', label: 'Sonnet' }, effort: 'high' });
      expect(m.model.notice).toBeUndefined();

      // No-op re-selection of current model+effort sends no redundant request.
      act(() => m.model.picker?.select({ model: 'sonnet', effort: 'high' }));
      expect(m.sentUpdates).toHaveLength(1);

      // 2. Empty-efforts model (Haiku) succeeds and encodes explicit effort: null, plus next_turn behavior.
      act(() => m.model.picker?.select({ model: 'haiku' }));
      expect(m.sentUpdates).toHaveLength(2);
      const second = m.sentUpdates[1];
      if (!second) throw new Error('Expected second update');
      expect(second.message.model).toBe('haiku');
      expect(second.message.effort).toBeNull();
      expect(m.model.notice).toBeUndefined();

      const nextTurnResult = createSessionControlsUpdateResult(second.message.id, sessionId, 'accepted', {
        appliedOn: 'next_turn',
        controls: { model: { id: 'haiku', label: 'Haiku' } },
      });
      act(() => m.model.receiveUpdateResult(m.connectionId, nextTurnResult, m.routes.get(sessionId)?.actionScope));
      // Running-turn authoritative controls remain Sonnet while nextTurn displays Haiku.
      expect(m.session.controls?.model.id).toBe('sonnet');
      expect(m.model.picker?.appliedNextTurn).toBe(true);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });

      // Re-selecting Haiku after next_turn (effortless model while running turn has effort 'high') is a no-op.
      act(() => m.model.picker?.select({ model: 'haiku' }));
      expect(m.sentUpdates).toHaveLength(2);

      // Authoritative session.controls update clears nextTurn target.
      m.setSession({ controls: { model: { id: 'haiku', label: 'Haiku' } } });
      expect(m.model.picker?.appliedNextTurn).toBe(false);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });

      // 3. Uncertain outcome clears spinner, never replays, and shows uncertain notice.
      act(() => m.model.picker?.select({ model: 'opus' }));
      expect(m.sentUpdates).toHaveLength(3);
      const third = m.sentUpdates[2];
      if (!third) throw new Error('Expected third update');
      expect(third.message.model).toBe('opus');
      expect(third.message.effort).toBe('high');
      const uncertainResult = createSessionControlsUpdateResult(third.message.id, sessionId, 'uncertain', {
        code: 'failed',
        reason: 'Connection dropped.',
      });
      act(() => m.model.receiveUpdateResult(m.connectionId, uncertainResult, m.routes.get(sessionId)?.actionScope));
      expect(m.sentUpdates).toHaveLength(3);
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.notice).toBe("Could not confirm model change. Check the session's current settings.");

      // 4. Refusal rolls back optimistic chip state and surfaces server reason.
      act(() => m.model.picker?.select({ model: 'sonnet', effort: 'low' }));
      expect(m.sentUpdates).toHaveLength(4);
      const fourth = m.sentUpdates[3];
      if (!fourth) throw new Error('Expected fourth update');
      const refusedResult = createSessionControlsUpdateResult(fourth.message.id, sessionId, 'refused', {
        code: 'busy',
        reason: 'Too many model update requests.',
      });
      act(() => m.model.receiveUpdateResult(m.connectionId, refusedResult, m.routes.get(sessionId)?.actionScope));
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });
      expect(m.model.notice).toBe('Too many model update requests.');

      // 5. Error frame matching requestId settles pending update cleanly.
      act(() => m.model.picker?.select({ model: 'opus', effort: 'xhigh' }));
      expect(m.sentUpdates).toHaveLength(5);
      const fifth = m.sentUpdates[4];
      if (!fifth) throw new Error('Expected fifth update');
      let handled = false;
      act(() => {
        handled = m.model.receiveUpdateError(
          m.connectionId,
          createError('REQUEST_REFUSED', 'Session is busy.', { requestId: fifth.message.id, sessionId }),
          () => m.routes.get(sessionId)?.actionScope,
        );
      });
      expect(handled).toBe(true);
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.notice).toBe('Session is busy.');

      // 6. Send in thread mode never attaches modelSelection to composer_submit_request.
      act(() => {
        expect(m.model.send('Hello world')).toBe(true);
      });
      expect(m.sentChat).toEqual([['Hello world']]);
    } finally {
      m.close();
    }
  });

  test('timeout clears spinner without replaying and route rebind retires pending update as uncertain', async () => {
    const m = mountThreadModel({ updateTimeoutMs: 25 });
    try {
      m.render();
      m.load();
      act(() => m.model.picker?.select({ model: 'sonnet' }));
      expect(m.sentUpdates).toHaveLength(1);
      expect(m.model.picker?.isUpdating).toBe(true);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      m.render();
      expect(m.sentUpdates).toHaveLength(1);
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.notice).toBe("Could not confirm model change. Check the session's current settings.");

      // Start another request and rebind conversation while in flight.
      act(() => m.model.picker?.select({ model: 'haiku' }));
      expect(m.model.picker?.isUpdating).toBe(true);
      m.rebindConversation();
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.notice).toBe("Could not confirm model change. Check the session's current settings.");
    } finally {
      m.close();
    }
  });

  test('send failure, duplicate-in-flight guard, stale mismatch rejection, unavailable/failed, and nextTurn retention', async () => {
    const m = mountThreadModel({ updateTimeoutMs: 25 });
    try {
      m.render();
      m.load();

      // 1. sendSessionAction returning false clears spinner and shows failure notice.
      m.setAllowActionSend(false);
      act(() => m.model.picker?.select({ model: 'haiku' }));
      expect(m.sentUpdates).toHaveLength(1);
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.notice).toBe('Could not update model.');
      m.setAllowActionSend(true);

      // 2. Establish nextTurnUpdate (Haiku).
      act(() => m.model.picker?.select({ model: 'haiku' }));
      expect(m.sentUpdates).toHaveLength(2);
      const r2 = m.sentUpdates[1];
      if (!r2) throw new Error('Expected second update');
      act(() =>
        m.model.receiveUpdateResult(
          m.connectionId,
          createSessionControlsUpdateResult(r2.message.id, sessionId, 'accepted', {
            appliedOn: 'next_turn',
            controls: { model: { id: 'haiku', label: 'Haiku' } },
          }),
          m.routes.get(sessionId)?.actionScope,
        ),
      );
      expect(m.model.picker?.appliedNextTurn).toBe(true);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });

      // 3. Duplicate-in-flight guard blocks concurrent request while pending.
      act(() => m.model.picker?.select({ model: 'sonnet', effort: 'low' }));
      expect(m.sentUpdates).toHaveLength(3);
      act(() => m.model.picker?.select({ model: 'opus', effort: 'max' }));
      expect(m.sentUpdates).toHaveLength(3);

      // 4. Stale/mismatched receiveUpdateResult and receiveUpdateError are ignored.
      const r3 = m.sentUpdates[2];
      if (!r3) throw new Error('Expected third update');
      act(() => {
        m.model.receiveUpdateResult(
          'other-conn' as ConnectionId,
          createSessionControlsUpdateResult(r3.message.id, sessionId, 'refused', { code: 'busy' }),
          m.routes.get(sessionId)?.actionScope,
        );
        m.model.receiveUpdateResult(
          m.connectionId,
          createSessionControlsUpdateResult(r3.message.id, 'other-session', 'refused', { code: 'busy' }),
          m.routes.get(sessionId)?.actionScope,
        );
        m.model.receiveUpdateResult(
          m.connectionId,
          createSessionControlsUpdateResult(r3.message.id, sessionId, 'refused', { code: 'busy' }),
          {},
        );
        expect(
          m.model.receiveUpdateError(
            m.connectionId,
            createError('REQUEST_REFUSED', 'Wrong attachment', { requestId: r3.message.id, sessionId }),
            () => ({}),
          ),
        ).toBe(false);
      });
      expect(m.model.picker?.isUpdating).toBe(true);

      // 5. Unavailable outcome keeps prior nextTurnUpdate (Haiku) and shows fallback notice when reason is omitted.
      act(() =>
        m.model.receiveUpdateResult(
          m.connectionId,
          createSessionControlsUpdateResult(r3.message.id, sessionId, 'unavailable', { code: 'unsupported' }),
          m.routes.get(sessionId)?.actionScope,
        ),
      );
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.picker?.appliedNextTurn).toBe(true);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });
      expect(m.model.notice).toBe('Could not update model.');

      // 6. Failed outcome keeps prior nextTurnUpdate and displays server reason.
      act(() => m.model.picker?.select({ model: 'sonnet', effort: 'low' }));
      const r4 = m.sentUpdates[3];
      if (!r4) throw new Error('Expected fourth update');
      act(() =>
        m.model.receiveUpdateResult(
          m.connectionId,
          createSessionControlsUpdateResult(r4.message.id, sessionId, 'failed', {
            code: 'failed',
            reason: 'RPC failed.',
          }),
          m.routes.get(sessionId)?.actionScope,
        ),
      );
      expect(m.model.picker?.appliedNextTurn).toBe(true);
      expect(m.model.picker?.selection).toEqual({ model: 'haiku' });
      expect(m.model.notice).toBe('RPC failed.');

      // 7. Timeout clears nextTurnUpdate (matching Native uncertain cleanup).
      act(() => m.model.picker?.select({ model: 'sonnet', effort: 'low' }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      m.render();
      expect(m.model.picker?.isUpdating).toBe(false);
      expect(m.model.picker?.appliedNextTurn).toBe(false);
      expect(m.model.notice).toBe("Could not confirm model change. Check the session's current settings.");
    } finally {
      m.close();
    }
  });
});

describe('ComposerModelChip and ModelPicker thread UI copy and empty efforts', () => {
  test('hideDefaultOption hides Use session model and hides Effort when model has empty efforts', () => {
    const listed = { status: 'listed' as const, models: [...threadModels], observedAt: now() };
    const haikuMarkup = renderToStaticMarkup(
      createElement(ModelPicker, {
        choices: listed,
        machineLabel: 'the computer',
        selection: { model: 'haiku' },
        disabled: false,
        inSession: true,
        hideDefaultOption: true,
        onSelect: () => {},
      }),
    );
    expect(haikuMarkup).not.toContain('Use session model');
    expect(haikuMarkup).not.toContain('Send without a model choice');
    expect(haikuMarkup).not.toContain('Effort');
    expect(haikuMarkup).toContain('Haiku');

    const opusMarkup = renderToStaticMarkup(
      createElement(ModelPicker, {
        choices: listed,
        machineLabel: 'the computer',
        selection: { model: 'opus', effort: 'high' },
        disabled: false,
        inSession: true,
        hideDefaultOption: true,
        onSelect: () => {},
      }),
    );
    expect(opusMarkup).toContain('Effort');
    expect(opusMarkup).toContain('Xhigh');
  });

  test('ComposerModelChip shows pending spinner, Next: label on next_turn, and unchanged message mode', () => {
    const controls: SessionControls = { model: { id: 'opus', label: 'Opus' }, effort: 'high' };
    const pendingChip = renderToStaticMarkup(
      createElement(ComposerModelChip, {
        controls,
        picker: {
          mode: 'thread',
          profile: 'Default profile',
          choices: undefined,
          selection: { model: 'sonnet', effort: 'medium' },
          label: 'Sonnet',
          isUpdating: true,
          load() {},
          select() {},
          newSession() {},
        },
      }),
    );
    expect(pendingChip).toContain('aria-busy="true"');
    expect(pendingChip).toContain('Sonnet · Medium');

    const nextTurnChip = renderToStaticMarkup(
      createElement(ComposerModelChip, {
        controls,
        picker: {
          mode: 'thread',
          profile: 'Default profile',
          choices: undefined,
          selection: { model: 'haiku' },
          label: 'Haiku',
          appliedNextTurn: true,
          load() {},
          select() {},
          newSession() {},
        },
      }),
    );
    expect(nextTurnChip).toContain('Next: Haiku');
    expect(nextTurnChip).toContain('lucide-clock');

    // Message mode unchanged.
    const messageChip = renderToStaticMarkup(
      createElement(ComposerModelChip, {
        controls,
        picker: {
          mode: 'message',
          profile: 'Default profile',
          choices: undefined,
          selection: { model: 'haiku' },
          label: 'Haiku',
          state: 'pending',
          load() {},
          select() {},
          newSession() {},
        },
      }),
    );
    expect(messageChip).toContain('Next: Haiku');
    expect(messageChip).not.toContain('aria-busy="true"');
  });

  test('ComposerRoutes message mode remains unchanged for per-message harnesses', () => {
    const relay = new ComposerRoutes('relay');
    const hub = createHelloAck('fixture', null, {
      capabilities: [UNIFIED_COMPOSER_CAPABILITY, SESSION_CONTROLS_CAPABILITY],
      composerModelSelection: 'relay',
    });
    const child = createHelloAck('fixture', sessionId, {
      capabilities: [UNIFIED_COMPOSER_CAPABILITY],
      attachState: 'attached',
      composer: { input: true, attachments: false },
      composerModelSelection: 'message',
    });
    relay.hello(hub, messageBinding);
    relay.hello(child, messageBinding);
    expect(relay.get(sessionId)?.modelSelection?.mode).toBe('message');
    expect(relay.get(sessionId)?.controlsUpdate).toBe(false);
  });

  test('open ComposerModelChip thread dialog renders mode copy, hides Use session model, and disables fieldset while updating', () => {
    const dom = installMiniDom();
    const root = createRoot(dom.host);
    const listed = { status: 'listed' as const, models: [...threadModels], observedAt: now() };
    const controls: SessionControls = { model: { id: 'opus', label: 'Opus' }, effort: 'high' };
    try {
      // Idle thread dialog: "Updates this session", enabled fieldset, no "Use session model".
      act(() =>
        root.render(
          createElement(ComposerModelChip, {
            controls,
            picker: {
              mode: 'thread',
              profile: 'Default profile',
              choices: listed,
              selection: { model: 'opus', effort: 'high' },
              label: 'Opus',
              isWorking: false,
              appliedNextTurn: false,
              isUpdating: false,
              load() {},
              select() {},
              newSession() {},
            },
          }),
        ),
      );
      const trigger = dom.host.querySelector('button');
      if (!trigger) throw new Error('Expected trigger button');
      act(() => {
        trigger.click();
      });
      const dialog = dom.host.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute('aria-label')).toBe('Choose session model');
      expect(dialog?.textContent).toContain('Updates this session');
      expect(dialog?.textContent).not.toContain('Use session model');
      const fieldsetsIdle = dialog?.querySelectorAll('fieldset') ?? [];
      expect(fieldsetsIdle.length).toBeGreaterThan(0);
      for (const fs of fieldsetsIdle) expect(fs.hasAttribute('disabled')).toBe(false);

      // Working + updating thread dialog: "Applies to next turn" and disabled fieldsets.
      act(() =>
        root.render(
          createElement(ComposerModelChip, {
            controls,
            picker: {
              mode: 'thread',
              profile: 'Default profile',
              choices: listed,
              selection: { model: 'sonnet', effort: 'low' },
              label: 'Sonnet',
              isWorking: true,
              appliedNextTurn: true,
              isUpdating: true,
              notice: 'Too many model update requests.',
              load() {},
              select() {},
              newSession() {},
            },
          }),
        ),
      );
      const updatedDialog = dom.host.querySelector('[role="dialog"]');
      expect(updatedDialog?.textContent).toContain('Applies to next turn');
      expect(updatedDialog?.textContent).toContain('Too many model update requests.');
      const fieldsetsUpdating = updatedDialog?.querySelectorAll('fieldset') ?? [];
      expect(fieldsetsUpdating.length).toBeGreaterThan(0);
      for (const fs of fieldsetsUpdating) expect(fs.hasAttribute('disabled')).toBe(true);
    } finally {
      act(() => root.unmount());
      dom.restore();
    }
  });
});
