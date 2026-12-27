/**
 * One launched session per harness, for the composer's conformance suite.
 *
 * The harness, hook server, stores, app-server client and PTY are the daemon's own. Only the program
 * in the terminal is inert: it records every byte it receives and prints what a test asks for.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ProtocolMessage, type UUID, createIdentity, generateId } from '@remi/shared';
import type { ComposerModelSelection } from '@remi/shared';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { createInputHandlers } from '../../src/cli/handlers/input-events.ts';
import { promptUpDeps } from '../../src/cli/handlers/prompt-up.ts';
import { createSessionHandlers } from '../../src/cli/handlers/session-events.ts';
import { __resetLoggerForTests, configureLogger } from '../../src/cli/logger.ts';
import { createMessageApiForSession } from '../../src/cli/session-phases/message-api-setup.ts';
import type { TranscriptMediaSink } from '../../src/cli/transcript-watcher-setup.ts';
import {
  SessionComposer,
  type SessionComposerOptions,
  composerOf,
} from '../../src/composer/index.ts';
import { AGY_INSTANCE_ID_ENV } from '../../src/harness/agy/agy-hook-bridge.ts';
import { AgyHarness } from '../../src/harness/agy/agy.ts';
import { ClaudeHarness } from '../../src/harness/claude.ts';
import { CodexHarness } from '../../src/harness/codex/codex.ts';
import type {
  HarnessInputDriver,
  HarnessLaunchContext,
  HarnessSession,
  InputAdmission,
  InputOutcome,
  InputRefusal,
  RegisteredHarnessSession,
} from '../../src/harness/types.ts';
import { ForeignSessionEscalator, HookServer } from '../../src/hooks/index.ts';
import { SubagentAlerter } from '../../src/permission-relay/index.ts';
import type { PTYSession } from '../../src/pty/index.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery, type TranscriptWatcher } from '../../src/transcript/index.ts';
import { FakeAppServer } from '../helpers/fake-app-server.ts';
import { emptySidecar, noProfiles, noRecord } from '../helpers/no-profiles-policy.ts';

export type HarnessName = 'claude' | 'codex' | 'agy';

export const refused = (code: InputRefusal): InputOutcome => ({ outcome: 'refused', code });
export const uncertain = (code: 'delivery_unknown' | 'partial_input'): InputOutcome => ({
  outcome: 'uncertain',
  code,
});
/** Exact composer paste bytes before Enter. Set reset to false during a normal running turn. */
export const paste = (text: string, reset = true) =>
  `${reset ? '\x7f' : ''}\x1b[200~${text}\x1b[201~`;
/** What Codex is sent for one message, as `written` shows it. */
export const turn = (method: 'turn/start' | 'turn/steer', text: string) =>
  `${method} ${JSON.stringify([{ type: 'text', text }])}`;
export const report = (state: string) => `\x1b]7501;state=${state}\x1b\\`;
const PASTE_ON = '\x1b[?2004h';

/** Records its input, says who it is, and prints whatever is written into its pipe. */
const INERT = [
  '#!/bin/sh',
  'd="$INERT_DIR"',
  // As under the Swift tests: a closed terminal ends nothing, so the fixture has to.
  "trap '' HUP",
  'exec 3<&0',
  'stty raw -echo <&3',
  `printf '%s' "$${AGY_INSTANCE_ID_ENV}" > "$d/instance"`,
  `printf '%s' "$AGY_CLI_OSC7501" > "$d/osc"`,
  ': > "$d/input"',
  'cat <&3 >> "$d/input" &',
  ': > "$d/ready"',
  'while :; do cat "$d/print"; done',
  '',
].join('\n');

export async function until(condition: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** An admission that always holds, counting its commits. */
export function open(): InputAdmission & { commits: number } {
  return {
    commits: 0,
    current: () => true,
    commit(effect) {
      this.commits += 1;
      effect();
      return true;
    },
  };
}

export interface Launched {
  readonly name: HarnessName;
  readonly sessionId: UUID;
  readonly session: HarnessSession;
  /** The launch as the daemon registers it. */
  readonly registered: RegisteredHarnessSession;
  readonly pty: PTYSession;
  readonly driver: HarnessInputDriver;
  readonly registry: SessionRegistry;
  readonly bindings: SessionBindingStore;
  readonly store: SessionStore;
  readonly composer: SessionComposer;
  readonly directory: string;
  readonly server: FakeAppServer | null;
  /** Every byte that the program in the terminal has received. */
  bytes(): string;
  /** The bytes, once no write is on its way. */
  settled(): Promise<string>;
  /** Let the program print this, and wait until the daemon has read it. */
  print(text: string): Promise<void>;
  /** The harness's own proof that it is past its startup. */
  start(): Promise<void>;
  /** The harness reports that it took a message. */
  took(text: string): Promise<void>;
  /** The harness reports that its turn ended. */
  ended(): Promise<void>;
  /** Open a real prompt. */
  prompt(): Promise<void>;
  /** The prompt is answered in the terminal, so the harness closes its request. */
  promptClosed(): Promise<void>;
  /**
   * Run `effect` once in the gap before the message is submitted: between the paste and its Enter,
   * or for Codex, which takes both in one request, in the read of the thread before that request.
   * What it throws is lost, so assert nothing in it.
   */
  beforeEnter(effect: () => unknown): void;
  /** A person types into the session's own terminal. */
  type(text: string): Promise<void>;
  send(
    text: string,
    admission?: InputAdmission,
    more?: {
      id?: string;
      refuseKnownId?: boolean;
      conversationId?: string;
      modelSelection?: ComposerModelSelection;
    },
  ): ReturnType<SessionComposer['send']>;
  /** A composer of its own over the same driver, with explicit options. */
  composerWith(options: SessionComposerOptions): SessionComposer;
  /** Claude only: one hook of this session, over HTTP. */
  hook(event: string, fields?: Record<string, unknown>): Promise<void>;
  readonly transcript: Transcript | null;
  /** Claude only: how many entries of the transcript the daemon has read, null until it reads live. */
  transcriptRead(): number | null;
  /** An older client's `user_input` with `raw: false`, through the real handler. */
  legacy(text: string): Promise<void>;
  /** What the older client was sent back. */
  readonly replies: ProtocolMessage[];
  /** A client's Stop, through the real handler with the harness's own exit input. */
  stop(): void;
}

interface LaunchOptions {
  readonly hasInbox?: boolean | undefined;
  readonly composerOptions?: SessionComposerOptions;
  readonly profileMetadata?: Pick<
    import('../../src/session/session-store.ts').StoredSession,
    'profile' | 'profileSnapshot'
  >;
  readonly agyCatalog?: boolean | undefined;
  readonly extraArgs?: string[];
  readonly localTerminal?: boolean;
  /** Claude only: a program with a real shell mode. */
  readonly shellBox?: boolean;
  /** Where the session's own messages go. */
  readonly sendMessage?: HarnessLaunchContext['sendMessage'];
  /** Claude only: the images that its live transcript brings. */
  readonly onMedia?: TranscriptMediaSink;
}

/** Claude's transcript, which the inert program never writes, and what finds it. */
export interface Transcript {
  readonly file: string;
  readonly discovery: TranscriptDiscovery;
  readonly watchers: Map<UUID, TranscriptWatcher>;
}

/**
 * End the `cat` of a program that ended by itself. It waits for a writer, so nothing else ends it:
 * without this each session left one behind, thousands of them on one Mac.
 */
function letGo(pipe: string): void {
  try {
    fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
  } catch (error) {
    // Nobody waits, or the launch failed before the FIFO was made.
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENXIO' && code !== 'ENOENT') throw error;
  }
}

export class Fixtures {
  private readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-composer-')));
  private readonly cleanups: Array<() => unknown> = [];
  private readonly sessions: HarnessSession[] = [];
  private readonly pipes: string[] = [];
  private readonly env = { PATH: process.env['PATH'], INERT_DIR: process.env['INERT_DIR'] };
  private count = 0;

  constructor() {
    configureLogger({ writeLog: () => {} });
  }

  async close(): Promise<void> {
    for (const session of this.sessions) {
      // The program leads a group of its own, with the `cat` that it may have started just now.
      const pid = session.pty.childPid;
      if (session.pty.isRunning && pid) process.kill(-pid, 'SIGKILL');
      session.dispose();
    }
    for (const cleanup of this.cleanups) await cleanup();
    await until(() => this.sessions.every((s) => !s.pty.isRunning), 'the programs to exit');
    for (const pipe of this.pipes) letGo(pipe);
    for (const [key, value] of Object.entries(this.env)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    __resetLoggerForTests();
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  /** A device key in a real store, and an admission that holds its grant as the services do. */
  async grant() {
    const store = new IdentityStore(path.join(this.root, `identity-${this.count++}`));
    const identity = await createIdentity();
    await store.addAuthorizedKey(identity.publicKey, 'phone');
    const admissionFor = (granted: string | null): InputAdmission => {
      const commit = (effect: () => void): boolean => {
        try {
          return store.withAuthorizationEpochNonblocking(identity.publicKey, (epoch) => {
            if (epoch === null || epoch !== granted) return false;
            effect();
            return true;
          });
        } catch {
          return false;
        }
      };
      return { current: () => commit(() => {}), commit };
    };
    return {
      admission: admissionFor(store.captureAuthorizationEpoch(identity.publicKey)),
      /** A new admission, against the grant that the device has now. */
      admitAgain: () => admissionFor(store.captureAuthorizationEpoch(identity.publicKey)),
      lockFile: path.join(this.root, `identity-${this.count - 1}`, 'authorized_keys.json'),
      revoke: () => store.removeAuthorizedKey(identity.fingerprint),
      grantAgain: () => store.addAuthorizedKey(identity.publicKey, 'phone'),
    };
  }

  /** A session whose program runs and takes a paste, but has not said that it is ready. */
  async launch(name: HarnessName, options: LaunchOptions = {}): Promise<Launched> {
    const directory = path.join(this.root, `s${this.count++}`);
    const work = path.join(directory, 'work');
    const inert = path.join(directory, 'inert');
    const bin = path.join(directory, 'bin');
    for (const each of [work, inert, bin]) fs.mkdirSync(each, { recursive: true });
    let program = INERT;
    if (options.shellBox) {
      fs.symlinkSync(process.execPath, path.join(inert, 'bun'));
      fs.copyFileSync(
        path.join(import.meta.dir, 'shell-box-fixture.ts'),
        path.join(inert, 'box.ts'),
      );
      program = INERT.replace('cat <&3 >> "$d/input" &', `"$d/bun" "$d/box.ts" "$d" ${name} <&3 &`);
    }
    if (name === 'agy' && options.agyCatalog) {
      program = program.replace(
        '#!/bin/sh',
        [
          '#!/bin/sh',
          'if [ "$1" = models ]; then',
          "  printf 'Fetching available models...\\ngpt-probe-a\\tProbe A\\ngpt-probe-b\\tProbe B\\n'",
          '  exit 0',
          'fi',
        ].join('\n'),
      );
    }
    fs.writeFileSync(path.join(bin, name), program, { mode: 0o755 });
    const pipe = path.join(inert, 'print');
    Bun.spawnSync(['/usr/bin/mkfifo', pipe]);
    this.pipes.push(pipe);
    process.env['PATH'] = `${bin}:/usr/bin:/bin`;
    process.env['INERT_DIR'] = inert;

    let closed: (sessionId: UUID) => void = () => {};
    const registry = new SessionRegistry(
      { orphanTimeoutMs: 60_000 },
      { onSessionClosed: (id) => closed(id) },
    );
    this.cleanups.push(() => registry.shutdown());
    const store = new SessionStore(path.join(directory, 'sessions.json'));
    const bindings = new SessionBindingStore(store);
    const live = new SessionRegistryFile(path.join(directory, 'live'));
    fs.mkdirSync(live.dirPath, { recursive: true });
    const sessionId = generateId();
    const { messageApi, sendAndRecord } = createMessageApiForSession(
      {
        sessionRegistry: registry,
        transcriptWatchers: new Map(),
        deviceTokens: new Map(),
        pushConfig: () => ({ signalingUrl: 'http://127.0.0.1:1' }),
        updateRemiStatus: () => {},
        maxBulletLength: 500,
        sendMessage: options.sendMessage ?? (() => {}),
      },
      sessionId,
    );
    const context: HarnessLaunchContext = {
      sessionId,
      workingDirectory: work,
      extraArgs: options.extraArgs ?? [],
      passThrough: options.localTerminal ?? false,
      reservedRows: 0,
      messageApi,
      sendAndRecord,
      sendMessage: () => {},
    };
    const common = {
      sessionRegistry: registry,
      sessionStore: store,
      bindingStore: bindings,
      liveSessionsRegistry: live,
      currentPort: () => 18_790,
      wsPort: () => 18_790,
      cleanup: () => new Promise<void>(() => {}),
      onQuestionResolved: () => {},
    };
    const parts =
      name === 'claude'
        ? await this.claude(context, common, directory, options.onMedia)
        : name === 'codex'
          ? this.codex(context, common)
          : this.agy(context, common, directory, inert, options.profileMetadata);
    const { session } = parts;
    this.sessions.push(session);
    const launch = normalizeHarnessSession({ ...session, hasInbox: options.hasInbox ?? false });
    registry.registerSession(sessionId, work, launch, messageApi, true, false);
    await session.start();
    await until(() => fs.existsSync(path.join(inert, 'ready')), 'the program to start');

    const { pty } = session;
    if (session.input === undefined) throw new Error('The session has no input driver');
    const driver = session.input;
    const bytes = () => fs.readFileSync(path.join(inert, 'input'), 'utf8');
    let seen = '';
    const observer = pty.modes.observe.bind(pty.modes);
    pty.modes.observe = (data) => {
      observer(data);
      seen += new TextDecoder().decode(data);
    };
    const print = async (text: string) => {
      const mark = `<${generateId()}>`;
      await fs.promises.appendFile(path.join(inert, 'print'), text + mark);
      await until(() => seen.includes(mark), 'the printed text');
    };
    const settled = async () => {
      await pty.write('', undefined);
      let last = bytes();
      for (let same = 0; same < 6; ) {
        await Bun.sleep(5);
        const next = bytes();
        same = next === last ? same + 1 : 0;
        last = next;
      }
      return last;
    };

    const connection = generateId() as UUID;
    const replies: ProtocolMessage[] = [];
    registry.attachConnection(sessionId, connection);
    const handlers = createInputHandlers({
      sessionRegistry: registry,
      bindingStore: bindings,
      send: (_id, message) => {
        replies.push(message);
        return true;
      },
      acceptsTypedChat: () => session.acceptsTypedChat,
      ...promptUpDeps(
        () => session.decisions,
        () => session.decisions.screen,
      ),
    });
    const discovery = new TranscriptDiscovery({ projectsDir: path.join(directory, 'projects') });
    const stops = createSessionHandlers({
      profiles: noProfiles,
      sidecar: emptySidecar,
      profileOfSession: noRecord,
      visibleLivePorts: () => [],
      sessionRegistry: registry,
      bindingStore: bindings,
      transcriptDiscovery: discovery,
      harness: { gracefulExitInput: parts.exitInput, transcriptPath: () => null },
      liveSessionsRegistry: live,
      currentPort: common.currentPort,
      untrackConnection: () => {},
      onConnectionRemoved: () => {},
      send: (_id, message) => {
        replies.push(message);
        return true;
      },
      ...promptUpDeps(
        () => session.decisions,
        () => session.decisions.screen,
      ),
    });
    closed = stops.resolveStopOnClose;
    const composer = options.composerOptions
      ? new SessionComposer(driver, options.composerOptions)
      : composerOf(launch);
    if (name !== 'codex') await print(PASTE_ON);

    return {
      ...parts,
      name,
      sessionId,
      pty,
      driver,
      registered: launch,
      registry,
      bindings,
      store,
      composer,
      directory: work,
      bytes,
      settled,
      print,
      start: () => parts.start(print),
      took: (text) => parts.took(text, print),
      ended: () => parts.ended(print),
      beforeEnter: (effect) => {
        if (parts.beforeTurn !== undefined) {
          parts.beforeTurn(effect);
          return;
        }
        // The pause between the text and its Enter is the session's own seam for tests.
        const pause = Reflect.get(pty, 'submitDelay');
        Reflect.set(pty, 'submitDelay', async () => {
          Reflect.set(pty, 'submitDelay', pause);
          await effect();
        });
      },
      type: (text) => pty.write(text, undefined, 'local'),
      send: (text, admission = open(), more = {}) =>
        composer.send({
          id: more.id ?? generateId(),
          text,
          context: driver.context() ?? {},
          // As the services do: the id in the binding, which is not read from the harness.
          conversationId:
            more.conversationId ?? bindings.getIdentity(sessionId)?.harnessSessionId ?? '',
          admission,
          ...(more.modelSelection && { modelSelection: more.modelSelection }),
          ...(more.refuseKnownId !== undefined && { refuseKnownId: more.refuseKnownId }),
        }),
      composerWith: (more) => new SessionComposer(driver, more),
      legacy: (text) =>
        handlers.onUserInput(connection, sessionId, text, false, undefined, generateId() as UUID),
      replies,
      stop: () => stops.onKillSessionRequest(connection, sessionId, generateId()),
    };
  }

  private async claude(
    context: HarnessLaunchContext,
    common: Common,
    directory: string,
    onMedia?: TranscriptMediaSink,
  ) {
    const server = new HookServer({ port: 0 });
    server.start();
    this.cleanups.push(() => server.stop());
    const discovery = new TranscriptDiscovery({ projectsDir: path.join(directory, 'projects') });
    const timers = new Map<UUID, ReturnType<typeof setInterval>>();
    const watchers = new Map<UUID, TranscriptWatcher>();
    this.cleanups.push(() => {
      for (const timer of timers.values()) clearInterval(timer);
    });
    const harness = new ClaudeHarness(discovery, {
      ...common,
      transcriptDiscovery: discovery,
      transcriptWatchers: watchers,
      transcriptFallbackTimers: timers,
      subagentViews: new SubagentViewRegistry(),
      foreignSessionEscalator: new ForeignSessionEscalator({
        liveSessionsRegistry: common.liveSessionsRegistry,
        bindingStore: common.bindingStore,
        deviceTokens: new Map(),
        pushConfig: () => ({ signalingUrl: 'http://127.0.0.1:1' }),
        currentPort: common.currentPort,
      }),
      subagentAlerts: { alerter: new SubagentAlerter([]), deliver: () => {} },
      onHarnessDenied: () => {},
      pushTurnFailed: () => {},
      dismissTurnFailed: () => {},
      prompts: () => ({ hold_seconds: 90, daemon_hold_seconds: 3540 }),
      hookServer: () => server,
      observeLocalPtyOutput: () => {},
      sessionNotifiers: new Map(),
      ...(onMedia && { onMedia }),
    });
    const session = await harness.createSession(context);
    const claudeId = common.bindingStore.get(context.sessionId)?.claudeSessionId;
    const transcript = path.join(directory, 'transcript.jsonl');
    const post = (
      event: string,
      fields: Record<string, unknown> = {},
      signal: AbortSignal | null = null,
    ) =>
      fetch(server.url, {
        method: 'POST',
        signal,
        body: JSON.stringify({
          hook_event_name: event,
          session_id: claudeId,
          transcript_path: transcript,
          cwd: context.workingDirectory,
          permission_mode: 'default',
          ...fields,
        }),
      });
    const hook = async (event: string, fields?: Record<string, unknown>) => {
      await (await post(event, fields)).text();
    };
    let held = new AbortController();
    return {
      session,
      exitInput: harness.gracefulExitInput,
      server: null,
      beforeTurn: undefined,
      transcript: { file: transcript, discovery, watchers },
      transcriptRead: () => {
        const watcher = watchers.get(context.sessionId);
        return watcher?.isTailing ? watcher.entryCount : null;
      },
      hook,
      start: () => hook('SessionStart', { source: 'startup' }),
      took: (prompt: string) => hook('UserPromptSubmit', { prompt }),
      ended: () => hook('Stop', { stop_hook_active: false }),
      prompt: async () => {
        // Held until the session ends, as Claude holds it.
        held = new AbortController();
        const fields = { tool_name: 'Bash', tool_input: { command: 'ls' } };
        void post('PermissionRequest', fields, held.signal).catch(() => {});
        await until(() => session.decisions.hasMainHold(), 'the prompt to be held');
      },
      promptClosed: async () => {
        held.abort();
        await until(() => !session.decisions.hasMainHold(), 'the prompt to close');
      },
    };
  }

  private codex(context: HarnessLaunchContext, common: Common) {
    const server = FakeAppServer.start();
    this.cleanups.push(() => server.stop());
    const thread = '019e0000-0000-7000-8000-0000000000aa';
    const turn = '019e0000-0000-7000-8000-0000000000bb';
    let active = false;
    let beforeTurn: (() => unknown) | null = null;
    let approval = 0;
    server.createRollout(thread);
    server.onRequest('thread/read', async () => {
      const effect = beforeTurn;
      beforeTurn = null;
      await effect?.();
      return {
        thread: {
          id: thread,
          ephemeral: false,
          parentThreadId: null,
          status: active ? { type: 'active', activeFlags: [] } : { type: 'idle' },
        },
      };
    });
    server.onRequest('thread/turns/list', () => ({
      data: active ? [{ id: turn, status: 'inProgress' }] : [],
    }));
    server.onRequest('turn/start', () => ({ turn: { id: turn } }));
    server.onRequest('turn/steer', () => ({ turnId: turn }));
    const harness = new CodexHarness({
      ...common,
      env: () => ({ CODEX_HOME: server.codexHome }),
      legacyWriters: () => [],
      remiVersion: 'test',
      log: () => {},
      appServer: { backoff: { initialMs: 10, maxMs: 40 } },
    });
    const session = harness.createSession({ ...context, extraArgs: ['resume', thread] });
    return {
      session,
      exitInput: harness.gracefulExitInput,
      server,
      beforeTurn: (effect: () => unknown) => {
        beforeTurn = effect;
      },
      transcript: null,
      transcriptRead: () => null,
      promptClosed: async () => {
        server.resolve(thread, approval);
        await until(() => session.input?.readiness() !== 'prompt_up', 'the approval to end');
      },
      hook: () => Promise.reject(new Error('Codex has no hooks')),
      start: () => until(() => session.input?.context() != null, 'the thread to be attached'),
      took: async () => {
        active = true;
      },
      ended: async () => {
        active = false;
      },
      prompt: async () => {
        approval = server.request(
          {
            method: 'item/commandExecution/requestApproval',
            params: { threadId: thread, turnId: turn, itemId: 'item', command: 'ls', cwd: '/' },
          },
          thread,
        );
        await until(() => session.input?.readiness() === 'prompt_up', 'the approval');
      },
    };
  }

  private agy(
    context: HarnessLaunchContext,
    common: Common,
    directory: string,
    inert: string,
    profileMetadata: LaunchOptions['profileMetadata'],
  ) {
    const harness = new AgyHarness({
      ...common,
      hooksDir: path.join(directory, 'hooks'),
      ...(profileMetadata && { profileMetadata }),
      env: () => process.env,
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 60_000,
      maxBulletLength: () => 200,
      log: () => {},
      trustNoticeDelayMs: 60_000,
    });
    const session = harness.createSession({ ...context, passThrough: true });
    const conversation = '019abcde-1111-7222-8333-444455556666';
    /** Runs the command that Remi installed for this hook, as agy does. */
    const run = async (event: string, payload: Record<string, unknown>) => {
      const file = path.join(context.workingDirectory, '.agents', 'hooks.json');
      const [spec] = Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))) as Array<
        Record<string, Array<{ matcher?: string; command?: string; hooks?: [{ command: string }] }>>
      >;
      const entry = spec?.[event]?.find((each) => each.matcher?.includes('run_command') ?? true);
      const command = entry?.command ?? entry?.hooks?.[0].command;
      if (command === undefined) throw new Error(`No ${event} hook is installed`);
      const child = Bun.spawn(['/bin/sh', '-c', command], {
        stdin: new Blob([
          JSON.stringify({
            conversationId: conversation,
            rootConversationId: conversation,
            ...payload,
          }),
        ]),
        stdout: 'ignore',
        env: {
          ...process.env,
          [AGY_INSTANCE_ID_ENV]: fs.readFileSync(path.join(inert, 'instance'), 'utf8'),
        },
      });
      await child.exited;
    };
    return {
      session,
      exitInput: harness.gracefulExitInput,
      server: null,
      beforeTurn: undefined,
      transcript: null,
      transcriptRead: () => null,
      promptClosed: async () => {
        await run('PostToolUse', {
          toolCall: { id: 'call', name: 'run_command', args: { CommandLine: 'ls' } },
        });
        await until(() => !session.decisions.hasOpenHookPrompt(), 'the prompt to close');
      },
      hook: run,
      start: (print: Print) => print(report('idle')),
      took: async (lastUserInput: string, print: Print) => {
        await run('PreInvocation', { invocationNum: 0, lastUserInput });
        await print(report('working'));
      },
      ended: async (print: Print) => {
        await run('Stop', { executionNum: 0, terminationReason: 'NONE' });
        await print(report('done'));
      },
      prompt: async () => {
        await run('PreToolUse', {
          toolCall: { id: 'call', name: 'run_command', args: { CommandLine: 'ls' } },
        });
        if (!session.decisions.hasOpenHookPrompt()) throw new Error('No prompt is open');
      },
    };
  }
}

type Print = (text: string) => Promise<void>;
interface Common {
  readonly sessionRegistry: SessionRegistry;
  readonly sessionStore: SessionStore;
  readonly bindingStore: SessionBindingStore;
  readonly liveSessionsRegistry: SessionRegistryFile;
  readonly currentPort: () => number;
  readonly wsPort: () => number;
  readonly cleanup: () => Promise<void>;
  readonly onQuestionResolved: () => void;
}
