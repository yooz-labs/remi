/**
 * The app without its pictures: the same hooks as `App.tsx`, wired the same way, over real sockets.
 * React runs them for real. The document is a stub, because the component draws nothing.
 */
import type { UnlockedIdentity } from '@remi/shared';
import { composerDraftAfterSend } from '../../src/lib/codex-composer-send';
import { clearSentDraft, draftKeyOf, touchDraft } from '../../src/lib/composer-draft';
import type { ComposerReadiness } from '../../src/lib/composer-readiness';
import type { ComposerImage } from '../../src/lib/unified-composer';
import type { RelayMachinePin } from '../../src/lib/relay-machine-channel';
import type { AppSettings, ConnectionId, ConnectionState, UIMessage, UISession } from '../../src/types';

type Hooks = {
  chat: ReturnType<typeof import('../../src/hooks/useChatActions').useChatActions>;
  state: ReturnType<typeof import('../../src/hooks/useChatActions').useChatState>;
  session: ReturnType<typeof import('../../src/hooks/useSessionLifecycleActions').useSessionState>;
  manager: import('../../src/hooks').UseConnectionManagerReturn;
  settings: AppSettings;
  profile: ReturnType<typeof import('../../src/hooks/useProfilePanelState').useProfilePanelModel>;
  profileView: ReturnType<typeof import('../../src/hooks/useProfilePanelState').useProfilePanelState>;
  usageView: ReturnType<typeof import('../../src/hooks/useProfilePanelState').useProfileSettingsViews>;
  lifecycle: ReturnType<typeof import('../../src/hooks/useSessionLifecycleActions').useSessionLifecycleActions>;
};

export class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear = () => this.values.clear();
  getItem = (key: string) => this.values.get(key) ?? null;
  key = (index: number) => [...this.values.keys()][index] ?? null;
  removeItem = (key: string) => void this.values.delete(key);
  setItem = (key: string, value: string) => void this.values.set(key, value);
}

/** Only what React and the hooks touch when nothing is drawn. Gives the globals back at the end. */
function installWindow(stored: Readonly<Record<string, string>>): { container: Element; restore: () => void } {
  const before = new Map(
    ['window', 'document', 'localStorage'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    nodeName: '#document',
    visibilityState: 'visible',
    activeElement: null,
  });
  const localStorage = new MemoryStorage();
  for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  const window = Object.assign(new EventTarget(), {
    document,
    localStorage,
    location: { protocol: 'http:', hostname: 'localhost' },
    event: undefined,
    HTMLIFrameElement: class {},
  });
  Object.assign(document, { defaultView: window });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document,
    textContent: '',
    firstChild: null,
    lastChild: null,
  });
  for (const [name, value] of Object.entries({ window, document, localStorage }))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return {
    container: container as unknown as Element,
    restore: () => {
      for (const [name, descriptor] of before)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    },
  };
}

export type AppClient = Awaited<ReturnType<typeof startAppClient>>;

export async function startAppClient(
  identity: UnlockedIdentity | null = null,
  autoReconnect = false,
  /** What the browser kept from an earlier visit. */
  stored: Readonly<Record<string, string>> = {},
  strict = false,
) {
  const { container, restore } = installWindow(stored);
  const { StrictMode, useEffect, useState } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { useConnectionManager } = await import('../../src/hooks');
  const { useChatActions, useChatRefMirrors, useChatState } = await import(
    '../../src/hooks/useChatActions'
  );
  const { useStoredDraft } = await import('../../src/hooks/useStoredDraft');
  const { useProfilePanelModel, useProfilePanelState, useProfileSettingsViews } = await import('../../src/hooks/useProfilePanelState');
  const { useProtocolMessageHandler, useProtocolRefs, useSubagentBoardState } = await import(
    '../../src/hooks/useProtocolMessageHandler'
  );
  const { usePushState, useRelayAnswerOutcome } = await import('../../src/hooks/useSecurePushEffects');
  const { useConnectModalState, useSessionConnectionEffects, useSessionLifecycleActions, useSessionState } = await import(
    '../../src/hooks/useSessionLifecycleActions'
  );

  let hooks: Hooks | null = null;
  let mounted = false;
  let box: ReturnType<typeof useStoredDraft> | null = null;
  let showBox: (draftKey: string) => void = () => {};
  /** The text of `InputArea`, with its own hook. */
  function Box({ draftKey }: { readonly draftKey: string }) {
    box = useStoredDraft(draftKey);
    return null;
  }
  function Client() {
    const session = useSessionState();
    const state = useChatState();
    const profile = useProfilePanelModel();
    const push = usePushState();
    const protocol = useProtocolRefs();
    const modal = useConnectModalState();
    const board = useSubagentBoardState(session.setSessions, protocol.requestSessionListRef);
    const onMessage = useProtocolMessageHandler({ session, protocol, profile, push, chat: state, board });
    const onAnswerOutcome = useRelayAnswerOutcome({ session });
    useChatRefMirrors({ session, chat: state });
    const manager = useConnectionManager({
      onMessage,
      onAnswerOutcome,
      unlockedIdentity: identity,
      autoReconnect,
      imagePreviews: push.settings.imagesInChat === 'previews',
    });
    protocol.connectionModeRef.current = manager.getConnectionMode;
    protocol.directConnectionUrlRef.current = manager.getDirectConnectionUrl;
    protocol.connectDirectRef.current = manager.connectDirect;
    protocol.getSessionIdRef.current = manager.getSessionId;
    session.sessionsRef.current = session.sessions;
    protocol.requestSessionListRef.current = manager.requestSessionList;
    protocol.requestTranscriptLoadRef.current = manager.requestTranscriptLoad;
    protocol.connectionsRef.current = manager.connections;
    const { getActiveConnectionId, connectedIds } = useSessionConnectionEffects({ manager, session, modal });
    const activeSession = session.sessions.find((each) => each.id === session.activeSessionId);
    const activeConnection = manager.connections.find(
      (each) => each.connectionId === activeSession?.connectionId,
    );
    const chat = useChatActions({
      activeSession,
      getActiveConnectionId,
      activeConnection,
      manager,
      session,
      protocol,
      chat: state,
    });
    const profileView = useProfilePanelState({ manager, profile });
    const usageView = useProfileSettingsViews({ manager, profile, usageConnectionId: profileView.choicesHub?.connectionId });
    const lifecycle = useSessionLifecycleActions({
      connectedIds,
      getActiveConnectionId,
      sessionMessages: chat.sessionMessages,
      push,
      manager,
      modal,
      session,
      profile,
      protocol,
      chat: state,
    });
    hooks = { chat, state, session, manager, settings: push.settings, profile, profileView, usageView, lifecycle };
    const [boxKey, setBoxKey] = useState<string | null>(null);
    useEffect(() => {
      mounted = true;
      return () => { mounted = false; };
    }, []);
    showBox = setBoxKey;
    return boxKey ? <Box draftKey={boxKey} /> : null;
  }
  const root = createRoot(container);
  root.render(strict ? <StrictMode><Client /></StrictMode> : <Client />);

  const now = (): Hooks => {
    if (!hooks) throw new Error('Nothing is rendered yet');
    return hooks;
  };
  const until = async <T,>(find: () => T | null | undefined | false, what: string, ms = 8000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = hooks && find();
      if (found) return found;
      if (Date.now() > deadline)
        throw new Error(
          `Timed out waiting for ${what}: ${JSON.stringify({ readiness: hooks?.chat.activeComposerReadiness, connections: hooks?.manager.connections.map(({ status, error, composerRoutes }) => ({ status, error, composerRoutes })) })}`,
        );
      await Bun.sleep(5);
    }
  };
  await until(() => mounted, 'the app to mount');

  const activeId = (): string => {
    const id = now().session.activeSessionId;
    if (!id) throw new Error('No session is open');
    return id;
  };
  const client = {
    until,
    now,
    get connections(): readonly ConnectionState[] {
      return now().manager.connections;
    },
    get readiness(): ComposerReadiness | null {
      return now().chat.activeComposerReadiness;
    },
    get refusal(): string | null {
      const refusal = now().state.sendRefusal;
      return refusal && refusal.sessionId === activeId() ? refusal.message : null;
    },
    get offersSendAgain(): boolean {
      return now().state.sendRefusal?.sendAgain === true;
    },
    /** What the message box holds. The box saves it here, and clears it when a send was taken. */
    get draft(): string {
      return localStorage.getItem(draftKeyOf(activeId())) ?? '';
    },
    get images(): readonly ComposerImage[] {
      return now().manager.composerImages.get(activeId()) ?? [];
    },
    /** The rows that this client sent. */
    get rows(): readonly UIMessage[] {
      return now().session.messages.filter(
        (each) => each.sessionId === activeId() && each.source === 'optimistic',
      );
    },
    direct(port: number): ConnectionId {
      return now().manager.connectDirect(`ws://127.0.0.1:${port}/ws`);
    },
    relay(pin: RelayMachinePin): Promise<ConnectionId> {
      return now().manager.connectRelay(pin);
    },
    /** Open a session from the list, as a tap does. */
    async open(sessionId: string): Promise<void> {
      await until(
        () => now().session.sessions.some((each) => each.id === sessionId),
        'the session in the list',
      );
      now().chat.handleSelectSession(sessionId as UISession['id']);
      await until(() => now().session.activeSessionId === sessionId, 'the session to open');
    },
    async ready(): Promise<void> {
      await until(() => client.readiness?.status === 'ready', 'the message box to be ready');
    },
    /** Type without sending, or clear the box, with what `InputArea` does around it. */
    type(text: string): void {
      const key = draftKeyOf(activeId());
      touchDraft(key);
      if (text) localStorage.setItem(key, text);
      else localStorage.removeItem(key);
    },
    /** Type and press Send, with what `InputArea` does around it. */
    send(text: string): boolean {
      const key = draftKeyOf(activeId());
      client.type(text);
      const taken = now().chat.handleSend(text);
      if (taken) clearSentDraft(key, text);
      return taken;
    },
    /** Put the message box on screen. Without it, `type` and `send` do what it does. */
    async box() {
      const key = draftKeyOf(activeId());
      showBox(key);
      const shown = await until(() => box, 'the message box');
      const current = () => box ?? shown;
      return {
        get text(): string {
          return current().value;
        },
        async type(text: string): Promise<void> {
          touchDraft(key);
          current().change(text);
          await until(() => current().value === text, 'the text to be shown');
        },
        send(): boolean {
          const { value, handOff } = current();
          const next = composerDraftAfterSend(value, now().chat.handleSend(value.trim()));
          if (next.accepted) handOff();
          return next.accepted;
        },
      };
    },
    /** Pick an image. Settles when the upload has ended, one way or the other. */
    async addOnce(name: string, bytes: Uint8Array): Promise<void> {
      const { connectionId } =
        now().session.sessions.find((each) => each.id === activeId()) ?? {};
      if (!connectionId) throw new Error('The session has no connection');
      const type = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
      const file = new File([new Uint8Array(bytes)], name, { type });
      await now().manager.addComposerImage(connectionId, activeId() as UISession['id'], file);
      await until(
        () => client.images.every(({ phase }) => phase !== 'uploading'),
        'the upload to be shown as ended',
      );
    },
    /**
     * The same, and picked again when the host's decoder failed: it is a process with a deadline of
     * its own, which a busy machine misses.
     */
    async add(name: string, bytes: Uint8Array): Promise<void> {
      for (let tries = 0; tries < 4; tries++) {
        await client.addOnce(name, bytes);
        const image = client.images.find((each) => each.filename === name);
        if (!image?.message?.startsWith('The host could not read')) return;
      }
    },
    /** Whether the picker shows for the open session. */
    get picker(): boolean {
      const route = client.connections
        .flatMap((each) => each.composerRoutes ?? [])
        .find((each) => each.sessionId === activeId());
      return client.readiness?.path === 'unified' && route?.composer?.attachments === true;
    },
    async stop(): Promise<void> {
      now().manager.disconnectAll();
      root.unmount();
      await Bun.sleep(20);
      restore();
    },
  };
  return client;
}

/**
 * Mount the real ChatMediaStrip (with an auto-intersecting IntersectionObserver firing visibility
 * on mount) and real QuestionCard on the existing test document, wired through the exact callbacks
 * that `App.tsx` hands down to `ChatView` (`handleAnswer`, `setChatMediaVisible`, `loadChatMedia`,
 * `retryChatMedia`, `setChatMediaDialogOpen`, `getChatMediaItem`, `subscribeChatMediaItem`).
 */
export async function mountAppChatMediaAndQuestion(
  app: AppClient,
  sessionId: string,
  question: import('../../src/types').UIQuestion,
): Promise<{ readonly clickNo: () => void; readonly unmount: () => void }> {
  const [{ act }, { createRoot }, { ChatMediaStrip }, { QuestionCard }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../../src/components/chat/ChatMediaStrip'),
    import('../../src/components/chat/QuestionCard'),
  ]);
  const prevAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  const prevCreate = Object.getOwnPropertyDescriptor(document, 'createElement');
  const prevCreateNs = Object.getOwnPropertyDescriptor(document, 'createElementNS');
  const prevCreateText = Object.getOwnPropertyDescriptor(document, 'createTextNode');
  const prevIO = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  const prevRO = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  class NodeStub extends EventTarget {
    readonly nodeType: number;
    readonly nodeName: string;
    parentNode: NodeStub | null = null;
    readonly childNodes: NodeStub[] = [];
    ownerDocument: unknown = document;
    nodeValue: string | null = null;
    constructor(nodeType: number, nodeName: string) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get isConnected() {
      return true;
    }
    appendChild(child: NodeStub) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: NodeStub, ref: NodeStub | null) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: NodeStub) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    get textContent(): string {
      return this.nodeType === 3
        ? (this.nodeValue ?? '')
        : this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this.childNodes.length = 0;
      if (v) this.appendChild(new TextStub(v));
    }
  }
  class TextStub extends NodeStub {
    constructor(text: string) {
      super(3, '#text');
      this.nodeValue = text;
    }
  }
  class ElemStub extends NodeStub {
    readonly tagName: string;
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    clientWidth = 600;
    tabIndex = 0;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    closest() {
      return null;
    }
    click() {
      const ev = new Event('click', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'target', { value: this, configurable: true });
      let cur: NodeStub | null = this;
      while (cur) {
        cur.dispatchEvent(ev);
        cur = cur.parentNode;
      }
    }
    buttons(): ElemStub[] {
      const out: ElemStub[] = [];
      const walk = (n: NodeStub) => {
        for (const c of n.childNodes) {
          if (c instanceof ElemStub) {
            if (c.tagName === 'BUTTON') out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
  }
  class ImmediateIO {
    private readonly cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      this.cb(
        [{ isIntersecting: true, target } as unknown as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
    readonly root = null;
    readonly rootMargin = '';
    readonly thresholds: readonly number[] = [];
  }
  class NoopRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const withAct = (fn: () => void) => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    });
    try {
      act(fn);
    } finally {
      if (prevAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', prevAct);
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    }
  };
  Object.defineProperty(document, 'createElement', {
    value: (tag: string) => new ElemStub(tag),
    configurable: true,
  });
  Object.defineProperty(document, 'createElementNS', {
    value: (_ns: string, tag: string) => new ElemStub(tag),
    configurable: true,
  });
  Object.defineProperty(document, 'createTextNode', {
    value: (t: string) => new TextStub(t),
    configurable: true,
  });
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    value: ImmediateIO,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: NoopRO,
    configurable: true,
    writable: true,
  });

  // Wire the exact callbacks that `App.tsx` hands down to `ChatView`.
  const { manager, chat } = app.now();
  const items = manager.chatMedia.get(sessionId)?.items ?? [];
  const host = new ElemStub('div');
  const root = createRoot(host as unknown as Element);
  withAct(() => {
    root.render(
      <div>
        <ChatMediaStrip
          items={items}
          mode="previews"
          getItem={(ref) => manager.getChatMediaItem(sessionId, ref)}
          subscribeItem={(ref, listener) => manager.subscribeChatMediaItem(sessionId, ref, listener)}
          onVisible={(ref, visible) => manager.setChatMediaVisible(sessionId, ref, visible)}
          onDialogOpen={(ref) => manager.setChatMediaDialogOpen(sessionId, ref)}
          onLoad={(ref) => manager.loadChatMedia(sessionId, ref)}
          onRetry={(ref) => manager.retryChatMedia(sessionId, ref)}
        />
        <QuestionCard question={question} onAnswer={(ans) => chat.handleAnswer(question, ans)} />
      </div>,
    );
  });
  const noBtn = host.buttons().find((b) => b.textContent.includes('No'));
  if (!noBtn) throw new Error('Expected QuestionCard to render a No button');
  return {
    clickNo: () => {
      withAct(() => {
        noBtn.click();
      });
    },
    unmount: () => {
      withAct(() => root.unmount());
      if (prevCreate) Object.defineProperty(document, 'createElement', prevCreate);
      else Reflect.deleteProperty(document, 'createElement');
      if (prevCreateNs) Object.defineProperty(document, 'createElementNS', prevCreateNs);
      else Reflect.deleteProperty(document, 'createElementNS');
      if (prevCreateText) Object.defineProperty(document, 'createTextNode', prevCreateText);
      else Reflect.deleteProperty(document, 'createTextNode');
      if (prevIO) Object.defineProperty(globalThis, 'IntersectionObserver', prevIO);
      else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
      if (prevRO) Object.defineProperty(globalThis, 'ResizeObserver', prevRO);
      else Reflect.deleteProperty(globalThis, 'ResizeObserver');
    },
  };
}
