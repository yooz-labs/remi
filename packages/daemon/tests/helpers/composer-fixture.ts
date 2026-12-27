/**
 * The composer over real sockets, for the tests of the daemon, the web client and RemiKit (ADR 0053).
 *
 * The services, composers, drivers, harness classes, stores, hub, child proxy and Worker are the
 * product's own. The programs in the terminals are inert (`tests/composer/fixture.ts`). The
 * `opencode` session is the Claude one under another name: only its identity is a test value, no
 * registry offers it. Its composer can queue attachments to exercise client recovery.
 *
 * As a program: `bun composer-fixture.ts MODE DEVICE_PUBLIC_KEY [native-images]` prints one JSON line
 * when it is ready, and then one for each line it reads, `[HARNESS] COMMAND`. It ends with `stop` or
 * with its standard input.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  CHAT_MEDIA_CAPABILITY,
  COMPOSER_CLEAR_CAPABILITY,
  type ComposerSubmitResult,
  type HarnessId,
  type ProtocolMessage,
  SESSION_CONTROLS_CAPABILITY,
  UNIFIED_COMPOSER_CAPABILITY,
  type UUID,
  createDetachSessionAck,
  createSessionListResponse,
  now,
  relayV2,
} from '@remi/shared';
import { startWorker } from '../../../signaling/tests/e2e/harness.ts';
import { AdapterRegistry } from '../../src/adapters/adapter-registry.ts';
import type { AdapterEvents } from '../../src/adapters/connection-adapter.ts';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { DuplicateKeyError, IdentityStore } from '../../src/auth/identity-store.ts';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from '../../src/cli/capabilities.ts';
import { SessionComposerService } from '../../src/cli/handlers/composer-events.ts';
import { createConnectionHello } from '../../src/cli/handlers/connection-events.ts';
import { createImageInsertionHandlers } from '../../src/cli/handlers/image-insertion-events.ts';
import {
  createInputHandlers,
  gateAnswerDeps,
  trackerScreenDeps,
} from '../../src/cli/handlers/input-events.ts';
import { promptUpDeps, promptUpFor } from '../../src/cli/handlers/prompt-up.ts';
import {
  buildSessionList,
  sessionChatMode,
  sessionHasChatWriter,
} from '../../src/cli/handlers/session-list-entries.ts';
import { StructuredChatService } from '../../src/cli/handlers/structured-chat-events.ts';
import {
  createHistoryReader,
  createTranscriptHandlers,
} from '../../src/cli/handlers/transcript-events.ts';
import { createConnectionWiring } from '../../src/cli/session-endpoints.ts';
import type { RemiStatus } from '../../src/cli/status-writer.ts';
import { composerOf } from '../../src/composer/index.ts';
import type { QueuedSend, SessionComposer } from '../../src/composer/index.ts';
import { validateAgyRemoteArgs } from '../../src/harness/agy/agy-args.ts';
import { listAgyModelChoices } from '../../src/harness/agy/agy-model-choices.ts';
import { ClaudeHarness } from '../../src/harness/index.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import type { InputOutcome, RegisteredHarnessSession } from '../../src/harness/types.ts';
import { ChatMediaService } from '../../src/media/service.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { composerCatalogOwner, createSessionChoices } from '../../src/profiles/session-choices.ts';
import { HubRelay } from '../../src/remote/hub-relay.ts';
import { NotificationDeviceStore } from '../../src/remote/notification-device-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptIndex } from '../../src/session/transcript-index.ts';
import { ImageInsertionCoordinator } from '../../src/tunnel/image-insertion-coordinator.ts';
import { ImageStagingService } from '../../src/tunnel/image-staging-service.ts';
import { Fixtures, type HarnessName, type Launched } from '../composer/fixture.ts';
import { directTlsFixture } from './direct-tls-fixture.ts';
import { emptySidecar, noProfiles, noProfilesRelayPolicy, noRecord } from './no-profiles-policy.ts';
import { tapWorker } from './worker-tap.ts';

export const COMPOSER_MODES = ['direct', 'direct-tls', 'relay', 'no-auth'] as const;
export type ComposerMode = (typeof COMPOSER_MODES)[number];
export const COMPOSER_HARNESSES = ['claude', 'codex', 'agy', 'opencode'] as const;
export type ComposerHarness = (typeof COMPOSER_HARNESSES)[number];
export type ComposerCommand =
  | 'idle'
  | 'busy'
  | 'hold'
  | 'release'
  | 'revoke'
  | 'regrant'
  | 'close-child'
  | 'stats';
/** Not a UUID, so that nothing on the way can treat it as one. */
export const OPENCODE_SESSION = 'ses_fixture/One Two';

export interface ComposerFixtureOptions {
  readonly mode: ComposerMode;
  /** The devices' public keys. The first one is what `revoke` and `regrant` mean. */
  readonly devices?: readonly string[];
  readonly harnesses?: readonly ComposerHarness[];
  /** The owner's `[daemon.panes].native_images`. */
  readonly nativeImages?: boolean;
  /** Enroll the devices on the relay for notifications only. */
  readonly notificationOnly?: boolean;
  /** Where the sessions listen. A test of a peer that is not local uses all interfaces. */
  readonly host?: string;
  /** An older hub in front of the sessions, and the capabilities that it lists. */
  readonly hub?: { readonly relay: typeof HubRelay; readonly capabilities: readonly string[] };
  /** Sessions whose harness gave no input driver. */
  readonly driverless?: boolean;
  /** Record every frame between the Worker and its peers. */
  readonly tapWorker?: boolean;
  /** Send what a session's live transcript brings to its clients, as the daemon does. */
  readonly liveHistory?: boolean;
  /** The images of Claude's history, as the daemon wires them (ADR 0054). */
  readonly chatMedia?: boolean;
  /** Exercise the recovery of queued images on a harness other than opencode. */
  readonly queueAttachments?: boolean;
  readonly hasInbox?: boolean | undefined;
  readonly beforeClear?: () => Promise<void>;
  readonly modelChoices?: boolean;
  readonly profiles?: typeof noProfiles;
  readonly sidecar?: (sessionId: UUID) => ReturnType<typeof emptySidecar>;
  readonly agyProfile?: { readonly id: string; readonly revision: string };
  readonly unboundAgy?: boolean;
  readonly beforeModelCatalog?: () => Promise<void>;
}

export type ComposerChild = Awaited<ReturnType<typeof startChild>>;
export type ComposerFixture = Awaited<ReturnType<typeof startComposerFixture>>;

interface Machine {
  readonly options: ComposerFixtureOptions;
  readonly state: string;
  readonly trust: IdentityStore;
  readonly authority: SecurePushStore;
  readonly live: SessionRegistryFile;
  readonly programs: Fixtures;
  readonly authenticator: Authenticator | undefined;
  readonly tls: { readonly cert: string; readonly key: string } | undefined;
}

function portOf(adapter: WebSocketAdapter): number {
  const { port } = (adapter as unknown as { server: { port: number } }).server;
  // 18765 is the owner's own hub.
  if (!port || (port >= 18765 && port <= 18785)) throw new Error('Invalid fixture port');
  return port;
}

async function startChild(machine: Machine, harness: ComposerHarness) {
  const { options, state, trust, authority, live, programs, authenticator, tls } = machine;
  let media: ChatMediaService | undefined;
  let attached: () => Iterable<UUID> = () => [];
  const authEnabled = options.mode !== 'no-auth';
  const program: HarnessName = harness === 'opencode' ? 'claude' : harness;
  const profile = harness === 'agy' ? options.agyProfile : undefined;
  const profileMetadata = profile && {
    profile: profile.id,
    profileSnapshot: { revision: profile.revision },
  };
  const launched: Launched = await programs.launch(
    program,
    options.liveHistory
      ? {
          sendMessage: (_id, message) => {
            for (const id of attached()) adapter.sendRaw(id, message);
          },
          onMedia: (...news) => media?.live(...news),
          agyCatalog: options.modelChoices,
          hasInbox: options.hasInbox,
          ...(profileMetadata && { profileMetadata }),
        }
      : {
          agyCatalog: options.modelChoices,
          hasInbox: options.hasInbox,
          ...(profileMetadata && { profileMetadata }),
        },
  );
  await launched.start();
  if (options.modelChoices && harness === 'agy' && !options.unboundAgy)
    await launched.hook('SessionStart');
  const { sessionId, registry } = launched;
  attached = () => [...(registry.getSession(sessionId)?.attachedConnections ?? [])];
  const session: RegisteredHarnessSession = options.driverless
    ? { ...launched.registered, input: undefined }
    : launched.registered;
  let { bindings } = launched;
  if (harness === 'opencode') {
    const store = new SessionStore(join(state, 'opencode-sessions.json'));
    bindings = new SessionBindingStore(store);
    bindings.preAssign({
      remiSessionId: sessionId,
      claudeSessionId: null,
      harness,
      harnessSessionId: OPENCODE_SESSION,
      projectPath: launched.directory,
      port: 0,
      pid: process.pid,
      startedAt: now(),
      exitedAt: null,
      exitCode: null,
    });
  }
  const queueAttachments = options.queueAttachments ?? harness === 'opencode';
  const composer: SessionComposer =
    queueAttachments && session.input
      ? launched.composerWith({ queueWhenBusy: true, queueAttachments: true })
      : composerOf(session);

  const adapterOf = () => adapter;
  const harnessFor = (id: UUID) => (id === sessionId ? session : undefined);
  const images =
    authEnabled && harness !== 'agy'
      ? await ImageStagingService.open({
          home: state,
          identityStore: trust,
          sessionRegistry: registry,
          bindingStore: bindings,
          directAdapter: adapterOf,
          takesImages: (id) => harnessFor(id)?.input?.takesImages === true,
          relayAuthority: authority,
        })
      : undefined;
  const insertion =
    images && program === 'claude'
      ? new ImageInsertionCoordinator(
          images,
          () => promptUpFor(session.decisions, session.decisions.screen) !== null,
        )
      : undefined;
  const mayUpload = (id: UUID) => {
    const connection = adapter.getDirectConnection(id);
    return (
      connection?.requestsNativeImageIngress !== true ||
      (options.nativeImages === true && connection.allowsNativeImageUpload)
    );
  };
  const shared = {
    identityStore: trust,
    relayAuthority: authority,
    sessions: registry,
    bindings,
    harnessFor,
    directAdapter: adapterOf,
  };
  /** The final outcome of every send that waited, also of one that nobody hears about. */
  const settled: InputOutcome[] = [];
  const waiting: { next: (() => unknown) | undefined } = { next: undefined };
  const catalog = {
    profiles: options.profiles ?? noProfiles,
    sidecar: () => options.sidecar?.(sessionId) ?? emptySidecar(),
    sessions: launched.store,
  };
  const choices = createSessionChoices({
    ...catalog,
    live,
    harnesses: new HarnessRegistry({
      agy: {
        command: join(launched.directory, '..', 'bin', 'agy'),
        validateRemoteArgs: validateAgyRemoteArgs,
        listSessionChoices: async (input) => {
          await options.beforeModelCatalog?.();
          return listAgyModelChoices(input);
        },
      },
    }),
  });
  const service = new SessionComposerService({
    ...shared,
    ...(options.modelChoices && {
      modelCatalog: {
        owner: (id, harness, conversation) =>
          composerCatalogOwner(catalog, id, harness, conversation),
        choices,
      },
    }),
    // Where the daemon puts a delegated worker's inbox. It passes a send on, and sees it wait.
    humanChat: async (effect) => {
      const sent = await effect();
      const { outcome, final } = sent as Partial<QueuedSend>;
      if (outcome === 'queued' && final) {
        void final.then((value) => settled.push(value));
        const { next } = waiting;
        waiting.next = undefined;
        next?.();
      }
      return sent;
    },
    authEnabled,
    images: () => images,
    mayUpload,
    ...(queueAttachments && { composerFor: () => composer }),
    ...(options.beforeClear && {
      humanChat: async (effect) => {
        await options.beforeClear?.();
        return effect();
      },
    }),
  });
  const structured =
    authEnabled && session.structuredChat ? new StructuredChatService(shared) : undefined;
  const send = (id: UUID, message: ProtocolMessage) => adapter.sendRaw(id, message);
  const identity = () => bindings.getIdentity(sessionId);
  const hello = (id: UUID) =>
    createConnectionHello(
      {
        capabilitiesForConnection: () => [
          ...DAEMON_CAPABILITIES,
          ...(service.canClearFor(id) ? [COMPOSER_CLEAR_CAPABILITY] : []),
          ...(harness === 'claude' && images?.isAvailable(id)
            ? ['image_staging', 'image_insertion']
            : []),
          ...(structured?.isAvailable(id) ? ['structured_chat'] : []),
          ...(media?.isAvailable(id) ? [CHAT_MEDIA_CAPABILITY] : []),
        ],
        harnesses: () => [],
        remiVersion: 'fixture',
        acceptsTypedChat: () => sessionHasChatWriter(session),
        chatMode: () => sessionChatMode(session),
        composer: (connectionId, sid) => service.supportFor(connectionId, sid),
        composerModelSelection: (connectionId, sid) => service.modelSelectionFor(connectionId, sid),
      },
      id,
      sessionId,
      {
        attachState: 'attached',
        binding: {
          identity: identity() ?? { harness: harness as HarnessId, harnessSessionId: null },
          transcriptPath: null,
        },
      },
    );
  const rows = () =>
    buildSessionList(
      {
        profiles: noProfiles,
        sidecar: emptySidecar,
        profileOfSession: noRecord,
        withholdTranscriptPaths: false,
        sessionRegistry: registry,
        bindingStore: bindings,
        transcriptDiscovery: { discoverProfiledSessions: () => [] },
        harness: { transcriptPath: () => null },
        acceptsTypedChat: () => sessionHasChatWriter(session),
        chatMode: () => sessionChatMode(session),
        composer: (id) => service.supportOf(id),
      },
      false,
    ).own.map((row) => ({ ...row, wsPort: portOf(adapter) }));
  // The daemon's own handler of a history load, and the service that serves its images.
  const mediaLog: string[] = [];
  const hidden = { value: false };
  const { transcript } = launched;
  const sources = transcript && {
    isHiddenOwner: () => hidden.value,
    transcriptDiscovery: transcript.discovery,
    harness: new ClaudeHarness(transcript.discovery),
    transcriptWatchers: transcript.watchers,
    bindingStore: bindings,
    transcriptIndex: new TranscriptIndex(join(state, 'transcript-index.json')),
    subagentViews: new SubagentViewRegistry(),
  };
  if (options.chatMedia && sources) {
    const readsHistory = createHistoryReader(sources);
    media = new ChatMediaService({
      authEnabled,
      identityStore: trust,
      relayAuthority: authority,
      sessions: registry,
      bindings,
      directAdapter: adapterOf,
      reads: (id, { filePath }) => readsHistory(id, filePath),
      log: (line) => void mediaLog.push(line),
    });
  }
  const loads =
    sources &&
    createTranscriptHandlers({
      ...sources,
      currentOwnedSession: () => null,
      onHistoryLoaded: (...history) => media?.loaded(...history),
      send: (id, message) => adapter.sendRaw(id, message),
    });
  /** Requests of each family that reached this session, before any decision about them. */
  const results: ComposerSubmitResult[] = [];
  const requests = { composer: 0, structured: 0, typed: 0, uploads: 0, inserts: 0 };
  const insert = createImageInsertionHandlers({
    service: () => images,
    coordinator: () => insertion,
    send,
  });
  const input = createInputHandlers({
    sessionRegistry: registry,
    bindingStore: bindings,
    send,
    acceptsTypedChat: () => session.acceptsTypedChat,
    ...gateAnswerDeps(() => session.decisions),
    ...trackerScreenDeps(() => session.decisions.screen),
    ...promptUpDeps(
      () => session.decisions,
      () => session.decisions.screen,
    ),
  });
  // The daemon's own wiring of a disconnect, over this session's services.
  let status: RemiStatus = {
    pid: process.pid,
    connections: 0,
    sessionStatus: 'idle',
    adapters: [],
    wsPort: 0,
    sessionId,
    repo: '',
    branch: '',
  };
  const { connectionHandlers } = createConnectionWiring({
    cancelOrphanTimeout: () => {},
    capabilitiesForConnection: () => DAEMON_CAPABILITIES,
    currentOwnedSession: () => null,
    forgetConnectionToken: () => {},
    harnessId: program,
    harnessRegistry: new HarnessRegistry({}),
    hubClientTracker: null,
    machineDescriptor: () => undefined,
    profileUsageHandlers: {
      forget: () => {},
      tick: () => {},
      onProfileUsageRequest: () => {},
      onProfileUsageRefreshRequest: async () => {},
    },
    registry: new AdapterRegistry(),
    REMI_VERSION: 'fixture',
    get remiStatus() {
      return status;
    },
    sendToConnection: send,
    serveMode: false,
    sessionAcceptsChat: () => sessionHasChatWriter(session),
    sessionChatModeFor: () => sessionChatMode(session),
    sessionRegistry: registry,
    subagentBoard: {
      boardFor: () => undefined,
      publishState: () => {},
      recordAgentInput: () => {},
      agentRowsFor: () => [],
      replayAgentRows: () => {},
      showAttention: () => {},
      controlTarget: () => null,
    },
    subagentBoardFor: () => undefined,
    terminalViewService: {},
    updateRemiStatus: (patch) => {
      status = { ...status, ...patch };
    },
    waitForBrowserStartup: async () => true,
    endpoints: {
      browserLinkService: undefined,
      chatMediaService: media,
      composerService: service,
      fileDownloadSessionHost: undefined,
      imageInsertionCoordinator: insertion,
      imageStagingService: images,
      structuredChatService: structured,
    },
    delegation: { subagentControlService: undefined },
  });
  const adapter: WebSocketAdapter = new WebSocketAdapter(
    {
      host: options.host ?? '127.0.0.1',
      port: 0,
      authenticator,
      ...(tls && { tls }),
      capabilityToken: loadOrCreateCapabilityToken(join(state, 'capability.key')),
      nativeImageIngressEnabled: options.nativeImages === true && authEnabled,
    },
    {
      onConnect(id, metadata) {
        const platform = metadata.platformData;
        if (platform?.kind === 'websocket' && platform.mode === 'query') return;
        registry.attachConnection(sessionId, id);
        send(id, hello(id));
      },
      onDisconnect: (id, reason) => void connectionHandlers.onDisconnect(id, reason),
      onDetachSession: (id, detached) => {
        registry.detachConnection(id);
        send(id, createDetachSessionAck(detached, true));
      },
      ...(media && {
        onChatMedia: (id, ingress) => media?.handle(id, ingress),
      }),
      onTranscriptLoadRequest: (...request) => loads?.onTranscriptLoadRequest(...request),
      onSessionListRequest: (id, request) => {
        send(id, createSessionListResponse(rows(), request));
      },
      onUserInput(...args) {
        requests.typed += 1;
        return input.onUserInput(...args);
      },
      onAnswer: (...args) => input.onAnswer(...args),
      async onStructuredChat(id, request) {
        requests.structured += 1;
        await structured?.handle(id, request, (result) => void send(id, result));
      },
      async onComposerSubmit(id, request) {
        requests.composer += 1;
        await service.handle(id, request, (result) => {
          results.push(result);
          send(id, result);
        });
      },
      async onComposerClear(id, request) {
        await service.handleClear(id, request, (result) => void send(id, result));
      },
      async onImageUpload(id, ingress) {
        requests.uploads += 1;
        if (!images || !mayUpload(id)) throw new Error('No image service');
        if (ingress.kind === 'request')
          await images.handle(id, ingress.request, (result) => void send(id, result));
        else images.refuseMalformed(id, ingress.correlation, (result) => void send(id, result));
      },
      async onImageInsert(...args) {
        requests.inserts += 1;
        await insert.onImageInsert(...args);
      },
    } satisfies Partial<AdapterEvents>,
  );
  await adapter.start();
  const port = portOf(adapter);
  live.register({
    sessionId,
    pid: process.pid,
    wsPort: port,
    hookPort: 1,
    projectPath: launched.directory,
    name: `fixture ${harness}`,
    harness: harness as HarnessId,
    startedAt: now(),
  });

  const turns = () =>
    (launched.server?.received ?? [])
      .filter(({ frame }) => /^turn\/(start|steer)$/.test(String(frame['method'])))
      .map(({ frame }) => ({
        method: String(frame['method']),
        input: (frame['params'] as { input: unknown }).input,
      }));
  return {
    harness,
    sessionId,
    port,
    launched,
    service,
    structured,
    images,
    adapter,
    bindings,
    composer,
    rows,
    requests,
    /** Every composer result this session sent, also into a socket that nobody reads any more. */
    results,
    settled,
    media,
    mediaLog,
    hidden,
    transcript,
    /** Run `effect` once, in the step in which the next send starts to wait. */
    onceWaiting: (effect: () => unknown) => {
      waiting.next = effect;
    },
    /** The binding that a client puts into its request. */
    binding: () => ({ harness, harnessSessionId: identity()?.harnessSessionId ?? null }),
    turns,
    /** Every byte the program in the terminal was sent, once none is on its way. */
    written: () => launched.settled(),
    async command(command: Exclude<ComposerCommand, 'revoke' | 'regrant'>) {
      switch (command) {
        case 'idle':
          return launched.ended();
        case 'busy':
          return launched.took('from the terminal');
        case 'hold':
          return launched.prompt();
        case 'release':
          return launched.promptClosed();
        case 'close-child':
          for (const { id } of adapter.directConnections()) adapter.closeConnection(id, 'fixture');
          return;
        case 'stats':
          return {
            harness,
            requests,
            bytes: await launched.settled(),
            turns: turns(),
            connections: adapter.connectionCount,
          };
      }
    },
    async stop() {
      media?.close();
      service.close();
      structured?.close();
      insertion?.close();
      live.unregister(sessionId);
      await adapter.stop();
      await images?.close();
    },
  };
}

export async function startComposerFixture(options: ComposerFixtureOptions) {
  const { mode, devices = [], harnesses = COMPOSER_HARNESSES } = options;
  const cleanups: Array<() => unknown> = [];
  const stop = async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Composer fixture cleanup failed');
  };
  try {
    const root = mkdtempSync(join(tmpdir(), 'remi-composer-wire-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, 'state');
    mkdirSync(state, { mode: 0o700 });
    chmodSync(root, 0o700);
    // A capability file and the live registry are looked up here, never in the owner's own state.
    const home = process.env['REMI_HOME'];
    process.env['REMI_HOME'] = state;
    cleanups.push(() => {
      if (home === undefined) Reflect.deleteProperty(process.env, 'REMI_HOME');
      else process.env['REMI_HOME'] = home;
    });
    // Before the programs: they change PATH.
    const worker = mode === 'relay' ? await startWorker() : undefined;
    if (worker) cleanups.push(() => worker.stop());
    const tap = worker && options.tapWorker ? tapWorker(worker.wsUrl) : undefined;
    if (tap) cleanups.push(tap.stop);
    const certificate = mode === 'direct-tls' ? directTlsFixture() : undefined;
    if (certificate) cleanups.push(certificate.cleanup);

    const trust = new IdentityStore(state);
    await trust.generate();
    const identity = await trust.unlock();
    const enrolled = new RelayDeviceStore(state, trust);
    const grant = async (key: string) => {
      const { fingerprint } = await trust.addAuthorizedKey(key, 'composer fixture');
      if (mode !== 'relay') return fingerprint;
      if (options.notificationOnly) {
        const epoch = trust.captureAuthorizationEpoch(key);
        if (!epoch) throw new Error('The grant is missing');
        await new NotificationDeviceStore(state, trust).add(key, epoch, 'composer fixture');
      } else await enrolled.add(key, 'composer fixture');
      return fingerprint;
    };
    const fingerprints: string[] = [];
    for (const key of devices) fingerprints.push(await grant(key));

    const programs = new Fixtures();
    cleanups.push(() => programs.close());
    const authority = new SecurePushStore(state, trust);
    const live = new SessionRegistryFile(join(state, 'live-sessions'));
    mkdirSync(live.dirPath, { recursive: true });
    const machine: Machine = {
      options,
      state,
      trust,
      authority,
      live,
      programs,
      authenticator:
        mode === 'no-auth' ? undefined : new Authenticator({ identity, identityStore: trust }),
      tls: certificate?.tls,
    };
    const children: ComposerChild[] = [];
    for (const harness of harnesses) {
      const child = await startChild(machine, harness);
      cleanups.push(child.stop);
      children.push(child);
    }

    // The machine itself: on the relay the real hub, otherwise a listener that names the sessions.
    const hubEvents = (send: (id: UUID, message: ProtocolMessage) => void) => ({
      onConnect: (id: UUID) =>
        send(
          id,
          createConnectionHello(
            {
              harnesses: () => [],
              capabilities: options.hub?.capabilities ?? [
                ...DAEMON_CAPABILITIES,
                ...(options.chatMedia ? HUB_CAPABILITIES : []),
                ...(options.modelChoices && !options.chatMedia
                  ? [SESSION_CONTROLS_CAPABILITY]
                  : []),
                ...(mode === 'relay' && !options.chatMedia ? [COMPOSER_CLEAR_CAPABILITY] : []),
              ],
              remiVersion: 'fixture',
            },
            id,
            null,
          ),
        ),
      onSessionListRequest: (id: UUID, request: UUID) =>
        send(
          id,
          createSessionListResponse(
            children.flatMap((child) => child.rows()),
            request,
            children.map(({ port }) => port),
          ),
        ),
    });
    let hubPort: number | null = null;
    let relay: HubRelay | undefined;
    const hubLog: string[] = [];
    if (worker) {
      const admitted = Promise.withResolvers<void>();
      const owned: HubRelay = new (options.hub?.relay ?? HubRelay)(
        {
          relayUrl: worker.wsUrl,
          identity,
          trust,
          dir: state,
          registry: live,
          remotePolicy: noProfilesRelayPolicy(state),
          log: (line) => {
            hubLog.push(line);
            if (line === 'Relay control admitted') admitted.resolve();
          },
        },
        hubEvents((id, message) => owned.sendRaw(id, message)),
      );
      relay = owned;
      cleanups.push(() => owned.stop());
      await owned.start();
      await admitted.promise;
    } else {
      const hub: WebSocketAdapter = new WebSocketAdapter(
        {
          host: '127.0.0.1',
          port: 0,
          authenticator: machine.authenticator,
          ...(machine.tls && { tls: machine.tls }),
        },
        hubEvents((id, message) => hub.sendRaw(id, message)),
      );
      cleanups.push(() => hub.stop());
      await hub.start();
      hubPort = portOf(hub);
    }

    const child = (harness: ComposerHarness): ComposerChild => {
      const found = children.find((each) => each.harness === harness);
      if (!found) throw new Error(`The fixture has no ${harness} session`);
      return found;
    };
    const [device] = devices;
    const [fingerprint] = fingerprints;
    return {
      mode,
      state,
      identity,
      trust,
      worker,
      /** With `tapWorker`: the frames at both ends of the Worker so far. */
      workerFrames: tap?.frames ?? [],
      relay,
      /** What the hub logged. */
      hubLog,
      hubPort,
      ca: certificate?.ca,
      children,
      child,
      revoke: () => {
        if (!fingerprint || !trust.removeAuthorizedKey(fingerprint))
          throw new Error('Nothing to revoke');
      },
      /** The same key again, with new epochs for what was taken away. */
      regrant: async () => {
        if (!device) return;
        try {
          await grant(device);
        } catch (error) {
          // Only the enrollment had ended.
          if (!(error instanceof DuplicateKeyError)) throw error;
          await enrolled.add(device, 'composer fixture');
        }
      },
      /** Only the relay enrollment, which leaves the device's own grant as it is. */
      unenroll: () => {
        if (fingerprint) enrolled.remove(fingerprint);
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (import.meta.main) {
  const [mode, device, more] = process.argv.slice(2);
  if (!COMPOSER_MODES.includes(mode as ComposerMode) || !device)
    throw new Error('Usage: composer-fixture.ts MODE DEVICE_PUBLIC_KEY [native-images]');
  console.log = (...args) => console.error(...args);
  const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const fixture = await startComposerFixture({
    mode: mode as ComposerMode,
    devices: [device],
    nativeImages: more === 'native-images',
  });
  if (fixture.ca) writeFileSync(join(fixture.state, 'ca.pem'), fixture.ca);
  out({
    ready: true,
    mode,
    capability: UNIFIED_COMPOSER_CAPABILITY,
    publicKey: fixture.identity.publicKeyRaw,
    machinePublicKey: relayV2.b64u(
      new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
    ),
    relayUrl: fixture.worker?.wsUrl ?? null,
    hubPort: fixture.hubPort,
    caPath: fixture.ca ? join(fixture.state, 'ca.pem') : null,
    sessions: fixture.children.map((child) => ({
      harness: child.harness,
      sessionId: child.sessionId,
      port: child.port,
      binding: child.binding(),
    })),
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const words = line.trim().split(/\s+/);
    const command = words.pop();
    if (command === 'stop') break;
    try {
      const targets = words[0]
        ? [fixture.child(words[0] as ComposerHarness)]
        : [...fixture.children];
      let value: unknown;
      if (command === 'revoke') fixture.revoke();
      else if (command === 'regrant') await fixture.regrant();
      else
        value = await Promise.all(
          targets.map((child) => child.command(command as Parameters<typeof child.command>[0])),
        );
      out({ command: line.trim(), ok: true, ...(command === 'stats' && { stats: value }) });
    } catch (error) {
      out({ command: line.trim(), ok: false, error: String(error) });
    }
  }
  await fixture.stop();
  process.exit(0);
}
