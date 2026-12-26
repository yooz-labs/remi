import { expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type ProtocolMessage,
  SESSION_CONTROLS_CAPABILITY,
  type SessionControls,
  type UUID,
  createHello,
  createSessionListRequest,
  createSessionListResponse,
  generateId,
  serialize,
} from '@remi/shared';
import { Socket } from '../../../signaling/tests/e2e/endpoints.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { loadOrCreateCapabilityToken } from '../../src/auth/capability-token.ts';
import { parseArgs } from '../../src/cli/arg-parser.ts';
import { createConnectionHello } from '../../src/cli/handlers/connection-events.ts';
import {
  buildSessionList,
  publishSessionControls,
} from '../../src/cli/handlers/session-list-entries.ts';
import { expectedTranscriptPath } from '../../src/cli/transcript-fallback.ts';
import { AgyHarness } from '../../src/harness/agy/agy.ts';
import { claudeArgsWithSelection } from '../../src/harness/claude-args.ts';
import { createClaudeSession } from '../../src/harness/claude-session.ts';
import type { HarnessSession } from '../../src/harness/types.ts';
import { ForeignSessionEscalator } from '../../src/hooks/index.ts';
import { SubagentAlerter } from '../../src/permission-relay/index.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import { ChildProxy } from '../../src/remote/child-proxy.ts';
import { WebSocketServer } from '../../src/server/websocket-server.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptBinder } from '../../src/transcript/transcript-binder.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';
import type { TranscriptWatcher } from '../../src/transcript/transcript-watcher.ts';

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 3000;
  while (!condition()) {
    if (performance.now() >= deadline) throw Error('Fixture condition timed out');
    await Bun.sleep(5);
  }
}

test.each([
  ['default', undefined, undefined],
  ['model', 'sonnet', undefined],
  ['model and effort', 'sonnet', 'high'],
] as const)(
  'Claude %s preserves launch posture and the literal prompt tail',
  async (_label, model, effort) => {
    const profile = ['--model=previous', '--effort', 'low', '--permission-mode', 'default'];
    const prompt = ['--', '--model=literal', '--effort', 'literal'];
    const requested = ['--model', 'older', '--effort=medium', ...prompt];
    const parsed = parseArgs([
      '--daemon',
      ...(model ? ['--internal-session-model', model] : []),
      ...(effort ? ['--internal-session-effort', effort] : []),
      '--harness',
      'claude',
      '--',
      ...requested,
    ]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.explicitArgs).toEqual(requested);
    expect(() =>
      claudeArgsWithSelection(['--system-prompt', '--model=literal'], { model: 'sonnet' }),
    ).toThrow('missing an argument');

    const dir = mkdtempSync(join(tmpdir(), 's4-claude-argv-'));
    const settings = join(dir, 'settings.json');
    const ledger = join(dir, 'argv');
    const settingsContent = '{"fixture": true}\n';
    writeFileSync(settings, settingsContent);
    writeFileSync(
      join(dir, 'claude'),
      [
        '#!/bin/sh',
        '/bin/cat "$CLAUDE_CONFIG_DIR/settings.json" >/dev/null || exit 2',
        'printf "%s\\n" "$@" > "$S4_LEDGER.new"',
        '/bin/mv "$S4_LEDGER.new" "$S4_LEDGER"',
        'exec /bin/sleep 30',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const id = generateId();
    const registry = new SessionRegistry();
    const store = new SessionStore(join(dir, 'sessions.json'));
    const bindings = new SessionBindingStore(store);
    const live = new SessionRegistryFile(join(dir, 'live'));
    const messageApi = new MessageAPI({ sessionId: id });
    const originalPath = process.env['PATH'];
    let session: HarnessSession | undefined;
    // Resolve the installed agent name to the fixture only, even if launch fails.
    process.env['PATH'] = dir;
    try {
      session = await createClaudeSession(
        {
          sessionRegistry: registry,
          sessionStore: store,
          bindingStore: bindings,
          liveSessionsRegistry: live,
          transcriptDiscovery: new TranscriptDiscovery({ projectsDir: dir }),
          transcriptWatchers: new Map(),
          transcriptFallbackTimers: new Map(),
          subagentViews: new SubagentViewRegistry(),
          foreignSessionEscalator: new ForeignSessionEscalator({
            liveSessionsRegistry: live,
            bindingStore: bindings,
            deviceTokens: new Map(),
            pushConfig: () => ({ enabled: false, signalingUrl: '' }),
            currentPort: () => 19821,
          }),
          subagentAlerts: { alerter: new SubagentAlerter([]), deliver: () => {} },
          onQuestionResolved: () => {},
          onHarnessDenied: () => {},
          pushTurnFailed: () => {},
          dismissTurnFailed: () => {},
          prompts: () => ({ hold_seconds: 90, daemon_hold_seconds: 600 }),
          hookServer: () => null,
          currentPort: () => 19821,
          wsPort: () => 19821,
          cleanup: () => new Promise<void>(() => {}),
          observeLocalPtyOutput: () => {},
          sessionNotifiers: new Map(),
          profileEnv: { ...process.env, CLAUDE_CONFIG_DIR: dir, S4_LEDGER: ledger },
          selection: { model: parsed.sessionModel, effort: parsed.sessionEffort },
        },
        {
          sessionId: id,
          workingDirectory: dir,
          extraArgs: [...profile, ...parsed.explicitArgs],
          passThrough: false,
          reservedRows: 0,
          messageApi,
          sendMessage: () => {},
          sendAndRecord: () => {},
        },
        new Map(),
      );
      registry.registerSession(id, dir, session.pty, messageApi);
      await session.start();
      await until(() => existsSync(ledger));
      const expectedOptions = model
        ? [
            '--permission-mode',
            'default',
            '--model',
            model,
            ...(effort ? ['--effort', effort] : []),
          ]
        : [...profile, '--model', 'older', '--effort=medium'];
      const claudeId = bindings.get(id)?.claudeSessionId;
      if (!claudeId) throw Error('The fixture session has no Claude binding');
      expect(readFileSync(ledger, 'utf8').trimEnd().split('\n')).toEqual([
        ...expectedOptions,
        '--session-id',
        claudeId,
        '-n',
        'remi:19821',
        ...prompt,
      ]);
      expect(readFileSync(settings, 'utf8')).toBe(settingsContent);
    } finally {
      if (originalPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = originalPath;
      if (session?.pty.isRunning) session.pty.signal('SIGKILL');
      session?.dispose();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

function claudeTranscriptFixture() {
  const dir = mkdtempSync(join(tmpdir(), 's4-claude-answer-'));
  const id = generateId();
  const resumed = generateId();
  const rotated = generateId();
  const store = new SessionStore(join(dir, 'sessions.json'));
  const bindings = new SessionBindingStore(store);
  const registry = new SessionRegistry();
  const messageApi = new MessageAPI({ sessionId: id });
  const watchers = new Map<UUID, TranscriptWatcher>();
  const discovery = new TranscriptDiscovery({ projectsDir: dir });
  const reports: (SessionControls | undefined)[] = [];
  registry.registerSession(id, dir, new PTYSession(), messageApi);
  bindings.preAssign({
    remiSessionId: id,
    claudeSessionId: resumed,
    projectPath: dir,
    port: 19821,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    exitedAt: null,
    exitCode: null,
  });
  const binder = new TranscriptBinder(
    {
      sessionRegistry: registry,
      bindingStore: bindings,
      liveSessionsRegistry: new SessionRegistryFile(join(dir, 'live')),
      transcriptDiscovery: discovery,
      transcriptWatchers: watchers,
      transcriptFallbackTimers: new Map(),
      messageApi,
      sendAndRecord: () => {},
      currentPort: () => 19821,
      withholdTranscriptPath: false,
      onRotation: () => {},
      onControlsChanged: (_id, controls) => reports.push(controls),
    },
    { sessionId: id, workingDirectory: dir },
    'drive',
  );
  const answer = (sessionId: UUID, model: string, rest: Record<string, unknown> = {}) =>
    `${JSON.stringify({
      type: 'assistant',
      uuid: generateId(),
      parentUuid: null,
      sessionId,
      isSidechain: false,
      timestamp: new Date().toISOString(),
      requestedModel: 'requested-alias',
      message: { role: 'assistant', model, content: [{ type: 'text', text: 'Fixture reply' }] },
      ...rest,
    })}\n`;
  const close = async () => {
    binder.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  };
  const firstFile = expectedTranscriptPath(discovery, dir, resumed);
  mkdirSync(dirname(firstFile), { recursive: true });
  return { dir, id, resumed, rotated, watchers, reports, binder, answer, firstFile, close };
}

test('Claude reads resumed answers, ignores foreign and synthetic entries, and clears on rotation', async () => {
  const { dir, id, resumed, rotated, watchers, reports, binder, answer, firstFile, close } =
    claudeTranscriptFixture();
  try {
    writeFileSync(
      firstFile,
      answer(resumed, 'earlier-answer') +
        answer(resumed, 'actual-sonnet', {
          agentId: null,
          agent_id: null,
          perTurnEffort: 'high',
          effort: 'low',
        }) +
        answer(resumed, 'sidechain', { isSidechain: true }) +
        answer(resumed, 'meta', { isMeta: true }) +
        answer(resumed, 'subagent-camel', { agentId: 'sub-1' }) +
        answer(resumed, 'subagent-snake', { agent_id: 'sub-1' }) +
        answer(resumed, 'synthetic-answer', { isSynthetic: true }) +
        answer(resumed, 'empty-answer', {
          message: { role: 'assistant', model: 'empty-answer', content: [] },
        }) +
        answer(resumed, '<synthetic>') +
        answer(resumed, 'ignored-error', { isApiErrorMessage: true }) +
        answer(resumed, 'bad\u202evalue') +
        answer(rotated, 'foreign'),
    );
    expect(reports).toEqual([]);
    binder.start(resumed);
    await until(() => reports.length > 0);
    binder.onHookEvent({
      session_id: resumed,
      hook_event_name: 'SessionStart',
      transcript_path: firstFile,
    });
    expect(reports).toEqual([{ model: { id: 'actual-sonnet' }, effort: 'high' }]);

    appendFileSync(
      firstFile,
      answer(resumed, 'actual-opus', { perTurnEffort: {}, effort: 'medium' }),
    );
    await watchers.get(id)?.forceRead();
    await until(() => reports.at(-1)?.model.id === 'actual-opus');
    expect(reports.at(-1)).toEqual({ model: { id: 'actual-opus' }, effort: 'medium' });
    appendFileSync(firstFile, answer(resumed, 'actual-haiku'));
    await watchers.get(id)?.forceRead();
    await until(() => reports.at(-1)?.model.id === 'actual-haiku');
    expect(reports.at(-1)).toEqual({ model: { id: 'actual-haiku' } });

    appendFileSync(firstFile, answer(resumed, 'stale'));
    const staleRead = watchers.get(id)?.forceRead();
    const nextFile = join(dir, `${rotated}.jsonl`);
    writeFileSync(nextFile, '');
    binder.onSessionEnd({ session_id: resumed });
    binder.onHookEvent({
      session_id: rotated,
      hook_event_name: 'SessionStart',
      transcript_path: nextFile,
    });
    expect(reports.at(-1)).toBeUndefined();
    await staleRead;
    expect(reports.at(-1)).toBeUndefined();
    expect(reports.some((report) => report?.model.id === 'stale')).toBe(false);
    appendFileSync(nextFile, answer(rotated, 'new-answer'));
    await watchers.get(id)?.forceRead();
    await until(() => reports.at(-1)?.model.id === 'new-answer');
    binder.close();
    expect(reports.at(-1)).toBeUndefined();
  } finally {
    await close();
  }
});

test('Claude fallback cannot publish the old transcript after a path-less rotation', async () => {
  const { id, resumed, rotated, watchers, reports, binder, answer, firstFile, close } =
    claudeTranscriptFixture();
  try {
    binder.start(resumed);
    binder.onHookEvent({ session_id: resumed, hook_event_name: 'SessionStart' });
    expect(binder.snapshot().claudeSessionId).toBe(resumed);
    binder.onSessionEnd({ session_id: resumed });
    binder.onHookEvent({ session_id: rotated, hook_event_name: 'SessionStart' });
    expect(binder.snapshot().claudeSessionId).toBeNull();
    expect(reports).toEqual([undefined]);

    writeFileSync(firstFile, answer(resumed, 'stale-fallback'));
    await until(() => watchers.get(id)?.getEntries().length === 1);
    expect(reports).toEqual([undefined]);
  } finally {
    await close();
  }
});

test.each([
  ['default', undefined],
  ['atomic effort', 'gemini-4-neon-high'],
  ['without effort', 'gemini-pro-orchestrator'],
] as const)(
  'Antigravity %s launches in the same posture and reports only root invocations',
  async (_label, model) => {
    const dir = mkdtempSync(join(tmpdir(), 's4-agy-invocation-'));
    const id = generateId();
    const root = generateId();
    const foreign = generateId();
    const registry = new SessionRegistry();
    const store = new SessionStore(join(dir, 'sessions.json'));
    const hooksDir = join(dir, 'hooks');
    const command = join(dir, 'fixture-agy');
    const ledger = join(dir, 'argv');
    const settings = join(dir, 'settings.json');
    const settingsContent = '{"fixture": true}\n';
    writeFileSync(settings, settingsContent);
    writeFileSync(
      command,
      [
        '#!/bin/sh',
        '/bin/cat "$S4_SETTINGS" >/dev/null || exit 2',
        'printf "%s\\n" "$@" > "$S4_LEDGER.new"',
        '/bin/mv "$S4_LEDGER.new" "$S4_LEDGER"',
        'exec /bin/sleep 30',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const reports: (SessionControls | undefined)[] = [];
    const messageApi = new MessageAPI({ sessionId: id });
    const extraArgs = [
      '--mode',
      'plan',
      '--sandbox',
      '--model=profile-model',
      '--effort',
      'low',
      '-i',
      'fixture prompt',
    ];
    const session = new AgyHarness({
      command,
      hooksDir,
      sessionRegistry: registry,
      sessionStore: store,
      bindingStore: new SessionBindingStore(store),
      liveSessionsRegistry: new SessionRegistryFile(join(dir, 'live')),
      currentPort: () => 19821,
      wsPort: () => 19821,
      cleanup: () => new Promise<void>(() => {}),
      completeEnv: true,
      env: () => ({ ...process.env, S4_LEDGER: ledger, S4_SETTINGS: settings }),
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 5000,
      maxBulletLength: () => 200,
      onQuestionResolved: () => {},
      log: () => {},
      ...(model !== undefined && { selection: { model } }),
      onControlsChanged: (_id, controls) => reports.push(controls),
    }).createSession({
      sessionId: id,
      workingDirectory: dir,
      extraArgs,
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendMessage: () => {},
      sendAndRecord: () => {},
    });
    registry.registerSession(id, dir, session.pty, messageApi);
    try {
      await session.start();
      await until(() => existsSync(ledger));
      expect(readFileSync(ledger, 'utf8').trimEnd().split('\n')).toEqual(
        model
          ? ['--mode', 'plan', '--sandbox', '-i', 'fixture prompt', '--model', model]
          : extraArgs,
      );
      expect(readFileSync(settings, 'utf8')).toBe(settingsContent);
      expect(reports).toEqual([]);

      const filename = readdirSync(hooksDir).find(
        (name) => name.startsWith('agy-bridge-') && name.endsWith('.json'),
      );
      if (!filename) throw Error('Missing fixture bridge');
      const { url, nonce } = JSON.parse(readFileSync(join(hooksDir, filename), 'utf8')) as {
        url: string;
        nonce: string;
      };
      const endpoint = new URL(url);
      expect(endpoint.hostname).toBe('127.0.0.1');
      expect(Number(endpoint.port)).toBeGreaterThanOrEqual(18790);
      const hook = async (
        event: string,
        conversationId: UUID,
        rootConversationId: UUID,
        modelName: string,
      ) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'x-remi-bridge-nonce': nonce },
          body: JSON.stringify({
            event,
            payload: { conversationId, rootConversationId, modelName, invocationNum: 0 },
          }),
        });
        expect(response.ok).toBe(true);
      };
      await hook('SessionStart', root, root, 'saved-default');
      expect(reports).toEqual([]);
      await hook('PreInvocation', root, root, 'gemini-4-neon-high');
      await hook('PreInvocation', foreign, root, 'subagent');
      await hook('PreInvocation', foreign, foreign, 'foreign');
      await hook('PreInvocation', root, root, 'invalid model');
      expect(reports).toEqual([{ model: { id: 'gemini-4-neon-high' } }]);
      expect(readFileSync(settings, 'utf8')).toBe(settingsContent);
      session.dispose();
      expect(reports.at(-1)).toBeUndefined();
    } finally {
      if (session.pty.isRunning) session.pty.signal('SIGKILL');
      session.dispose();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  ['claude', { model: { id: 'claude-sonnet-5-6' }, effort: 'high' }],
  ['agy', { model: { id: 'gemini-4-neon-high' } }],
] as const)(
  '%s row changes and fresh acks reach direct and relay peers',
  async (harness, controls) => {
    const dir = mkdtempSync(join(tmpdir(), 's4-routing-'));
    const id = generateId();
    const registry = new SessionRegistry();
    const store = new SessionStore(join(dir, 'sessions.json'));
    const bindings = new SessionBindingStore(store);
    const live = new SessionRegistryFile(join(dir, 'live'));
    registry.registerSession(id, dir, new PTYSession(), new MessageAPI({ sessionId: id }));
    const listDeps = {
      sessionRegistry: registry,
      bindingStore: bindings,
      profiles: () => ({ entries: {}, notices: [] }),
      sidecar: () => ({ ok: true, entries: {} }) as const,
      profileOfSession: (sessionId: UUID) => store.findByRemiSessionId(sessionId),
      withholdTranscriptPaths: true,
      transcriptDiscovery: new TranscriptDiscovery({ projectsDir: dir }),
      harness: { transcriptPath: () => null },
    };
    const server = new WebSocketServer(
      {
        port: 0,
        host: '127.0.0.1',
        connection: { skipHelloAck: true },
        capabilityToken: loadOrCreateCapabilityToken(join(dir, 'capability.key')),
      },
      {
        onClientConnect: (conn) =>
          conn.send(
            createConnectionHello(
              {
                controls: (sessionId) => registry.getSession(sessionId)?.controls,
                harnesses: () => [harness],
                remiVersion: 'fixture',
              },
              conn.id,
              id,
              { harness, attachState: 'attached' },
            ),
          ),
        onSessionListRequest: (cid, requestId) =>
          server.sendTo(
            cid,
            createSessionListResponse(buildSessionList(listDeps, false).own, requestId),
          ),
      },
    );
    const devices: Socket[] = [];
    const received: ProtocolMessage[] = [];
    let changes = 0;
    const proxy = new ChildProxy(
      live,
      'fixture',
      (frame) => received.push(frame),
      () => {},
      () => true,
      undefined,
      () => {
        changes++;
      },
      dir,
    );
    const open = async (capable: boolean) => {
      const socket = await Socket.open(`ws://127.0.0.1:${server.port}/ws`);
      devices.push(socket);
      socket.sendText(
        serialize(
          createHello('fixture-direct', 'fixture', {
            clientCapabilities: capable ? [SESSION_CONTROLS_CAPABILITY] : [],
          }),
        ),
      );
      const ack = await socket.json();
      expect(ack['type']).toBe('ack');
      return { socket, hello: await socket.json() };
    };
    const publish = (report: SessionControls | undefined) =>
      publishSessionControls(
        { ...listDeps, currentPort: () => server.port, getLivePorts: () => [] },
        id,
        report,
        server,
      );
    try {
      await server.start();
      expect(server.port).toBeGreaterThanOrEqual(18790);
      bindings.preAssign({
        remiSessionId: id,
        claudeSessionId: harness === 'claude' ? generateId() : null,
        harness,
        harnessSessionId: generateId(),
        projectPath: dir,
        port: server.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        exitedAt: null,
        exitCode: null,
      });
      live.register({
        sessionId: id,
        pid: process.pid,
        wsPort: server.port,
        hookPort: 0,
        projectPath: dir,
        name: 'fixture',
        startedAt: new Date().toISOString(),
        harness,
      });
      const { socket, hello } = await open(true);
      expect(hello).toMatchObject({ type: 'hello_ack', sessionId: id, harness });
      expect(hello).not.toHaveProperty('controls');
      const relayHello = createHello('fixture-relay', 'fixture', {
        clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
      });
      await proxy.send(id, relayHello);
      expect(received.at(-1)).toMatchObject({ type: 'hello_ack', sessionId: id, harness });
      expect(received.at(-1)).not.toHaveProperty('controls');

      const old = await open(false);
      publish(controls);
      expect(await socket.json()).toMatchObject({
        type: 'session_list_response',
        sessions: [{ sessionId: id, controls }],
      });
      expect(await old.socket.quiet()).toBe(true);
      await until(() => changes === 1);
      expect((await proxy.list(id, false)).response.sessions[0]).toMatchObject({
        sessionId: id,
        controls,
      });
      await proxy.send(id, relayHello);
      expect(received.at(-1)).toMatchObject({ type: 'hello_ack', sessionId: id, controls });
      expect((await open(true)).hello).toMatchObject({
        type: 'hello_ack',
        sessionId: id,
        controls,
      });
      expect(old.hello).not.toHaveProperty('controls');
      old.socket.sendText(serialize(createSessionListRequest(false)));
      expect(await old.socket.json()).toMatchObject({ type: 'ack' });
      const oldList = await old.socket.json();
      expect(oldList).toMatchObject({
        type: 'session_list_response',
        sessions: [{ sessionId: id }],
      });
      expect(oldList).not.toHaveProperty('sessions.0.controls');

      publish(undefined);
      const clearedList = await socket.json();
      expect(clearedList).toMatchObject({
        type: 'session_list_response',
        sessions: [{ sessionId: id }],
      });
      expect(clearedList).not.toHaveProperty('sessions.0.controls');
      expect(await old.socket.quiet()).toBe(true);
      await until(() => changes === 2);
      expect((await proxy.list(id, false)).response.sessions[0]).not.toHaveProperty('controls');
      await proxy.send(id, relayHello);
      expect(received.at(-1)).not.toHaveProperty('controls');
    } finally {
      proxy.close();
      for (const socket of devices) socket.close();
      await server.stop();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
