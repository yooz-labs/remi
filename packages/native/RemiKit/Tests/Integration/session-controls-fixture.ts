/**
 * Production hub from source + FakeAppServer + fake Codex CLI for native S3c integration tests.
 * Supports both `direct` and `relay` (real Worker/DO) modes over throwaway REMI_HOME and ports >= 18790.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { relayV2 } from '@remi/shared';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store.ts';
import { RelayDeviceStore } from '../../../../daemon/src/remote/relay-device-store.ts';
import { threadStartedFrame } from '../../../../daemon/tests/helpers/codex-threads.ts';
import {
  FAKE_CODEX,
  installFakeAgents,
  waitForRecordedArgv,
} from '../../../../daemon/tests/helpers/fake-agent-clis.ts';
import { FakeAppServer } from '../../../../daemon/tests/helpers/fake-app-server.ts';
import { CLI_TS } from '../../../../daemon/tests/integration/hub-test-utils.ts';
import { reserveRange } from '../../../../daemon/tests/session/port-test-helpers.ts';
import { startWorker } from '../../../../signaling/tests/e2e/harness.ts';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const mode = process.argv[2] ?? 'direct';
const relayClientKeys = process.argv.slice(3);
const root = realpathSync(process.cwd());
if (!basename(root).startsWith('remi-swift-session-controls-'))
  throw new Error('owned launch directory required');
process.env['HOME'] = root;
console.log = (...args) => console.error(...args);

const emit = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
const lifecycle = createFixtureLifecycle();
const state = join(root, 'state');
const work = join(root, 'work');
for (const directory of [state, work]) mkdirSync(directory, { mode: 0o700 });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: work });
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: work });
writeFileSync(join(work, 'README.md'), 'fixture\n');
execFileSync('git', ['add', 'README.md'], { cwd: work });
execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: work });

const catalogModels = [
  {
    id: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
    ],
  },
  {
    id: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
    ],
  },
];

const agents = installFakeAgents(root);
const app = FakeAppServer.start();
lifecycle.addCleanup(() => app.stop());
lifecycle.addCleanup(() => {
  for (const directory of [agents.claudeDir, agents.codexDir])
    try {
      writeFileSync(join(directory, 'release'), '');
    } catch {
      // Directory may already be cleaned.
    }
});

// Handle `codex app-server --listen stdio://` for catalog listing, and record argv for PTY launches.
const stdioServer = join(root, 'fake-codex-stdio.ts');
writeFileSync(
  stdioServer,
  `import { createInterface } from 'node:readline';
const models = ${JSON.stringify(catalogModels)};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    console.log(JSON.stringify({ id, result: { userAgent: 'fixture/1' } }));
  } else if (method === 'account/read') {
    console.log(JSON.stringify({ id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: false } }));
  } else if (method === 'model/list') {
    console.log(JSON.stringify({ id, result: { data: models, nextCursor: null } }));
  }
}
`,
  { mode: 0o700 },
);
const fakeCodexPath = join(root, 'fake-bin', 'codex');
const bodyWithoutShebang = FAKE_CODEX.replace(/^#!\/bin\/sh\n/, '');
writeFileSync(
  fakeCodexPath,
  `#!/bin/sh
if [ "$1" = "app-server" ]; then
  exec bun "${stdioServer}"
fi
if [ "$1 $2" = "login status" ]; then
  printf 'Logged in using ChatGPT\\n'
  exit 0
fi
${bodyWithoutShebang}`,
  { mode: 0o700 },
);

let currentModel = 'gpt-6-luna';
let currentEffort = 'medium';
const effortUpdates: Array<{ threadId?: string; effort?: string }> = [];
let activeThreadId: string | undefined;

app.onRequest('account/read', () => ({
  account: { type: 'chatgpt', planType: 'pro' },
  requiresOpenaiAuth: false,
}));
app.onRequest('model/list', () => ({ data: catalogModels, nextCursor: null }));
app.onRequest('thread/settings/update', (params) => {
  const rec = (params ?? {}) as { threadId?: string; effort?: string };
  effortUpdates.push({ threadId: rec.threadId, effort: rec.effort });
  if (typeof rec.effort === 'string') currentEffort = rec.effort;
  return {};
});
app.onRequest('thread/read', (params) => {
  const rec = (params ?? {}) as { threadId?: string };
  return {
    thread: {
      id: rec.threadId ?? activeThreadId ?? 'missing',
      model: currentModel,
      reasoningEffort: currentEffort,
      ephemeral: false,
      parentThreadId: null,
      status: { type: 'idle' },
      turns: [],
    },
  };
});

const host = '127.0.0.1';
const port = await reserveRange(20, 50, host);
writeFileSync(
  join(state, 'config.toml'),
  `[daemon]
base_port = ${port}
[profiles.work]
label = "Work"
remote_visible = true
remote_selectable = true
[profiles.work.codex]
expects = "subscription"
dir = "${app.codexHome}"
`,
  { mode: 0o600 },
);

let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
let relayAdmitted = false;
let machinePublicKey: string | undefined;

const trust = new IdentityStore(state);
if (mode === 'relay') {
  await trust.generate();
  const relayDevices = new RelayDeviceStore(state, trust);
  for (const key of relayClientKeys) {
    await trust.addAuthorizedKey(key, 'owned-session-controls-relay');
    await relayDevices.add(key, 'owned-session-controls-relay');
  }
  const unlocked = await trust.unlock();
  machinePublicKey = relayV2.b64u(new Uint8Array(Buffer.from(unlocked.publicKeyRaw, 'base64')));
  const startedWorker = await startWorker();
  worker = startedWorker;
  lifecycle.addCleanup(() => Promise.race([startedWorker.stop(), Bun.sleep(10_000)]));
}

const env = {
  ...agents.env,
  HOME: root,
  REMI_HOME: state,
  REMI_PORT: String(port),
  TMPDIR: process.env['TMPDIR'],
};

const hubArgs =
  mode === 'relay' && worker
    ? [
        'serve',
        '--relay',
        '--signaling-url',
        worker.wsUrl,
        '--port',
        String(port),
        '--bind',
        host,
        '--no-mdns',
        '--no-telegram',
      ]
    : ['serve', '--port', String(port), '--bind', host, '--no-relay', '--no-mdns', '--no-telegram'];

try {
  const hub = lifecycle.spawnTracked(() =>
    Bun.spawn([process.execPath, CLI_TS, ...hubArgs], {
      cwd: root,
      env,
      stdout: 'ignore',
      stderr: 'pipe',
    }),
  );
  void (async () => {
    for await (const chunk of hub.stderr) {
      const text = new TextDecoder().decode(chunk);
      if (text.includes('Relay control admitted')) relayAdmitted = true;
      process.stderr.write(text);
    }
  })();

  const deadline = Date.now() + 30_000;
  for (;;) {
    if (lifecycle.isStopping() || hub.exitCode !== null || Date.now() >= deadline)
      throw new Error('owned session-controls hub did not start');
    const ready = await fetch(`http://${host}:${port}/healthz`, { redirect: 'error' }).catch(
      () => undefined,
    );
    if (ready?.ok && (mode !== 'relay' || relayAdmitted)) break;
    await Bun.sleep(50);
  }

  emit({
    port,
    directory: work,
    ...(worker ? { relayURL: worker.wsUrl, machinePublicKey } : {}),
  });

  for await (const line of lifecycle.lines) {
    const parts = line.trim().split(/\s+/);
    const command = parts[0];
    if (command === 'stop') break;
    if (command === 'approve' && parts[1]) {
      await trust.authorizePendingKey(parts[1], 'owned session controls test');
      emit({ ok: true });
    } else if (command === 'bind-thread') {
      const argv = await waitForRecordedArgv(agents.codexDir, {
        timeoutMs: 20_000,
        stillRunning: () => hub.exitCode === null,
      });
      await lifecycle.until(() => app.clientIds().length >= 1, 'Codex child app-server connection');
      const threadId = crypto.randomUUID();
      activeThreadId = threadId;
      app.createRollout(threadId);
      const modelArg = argv.find((a) => a.startsWith('--model='));
      const modelIndex = argv.indexOf('--model');
      const nextArg = modelIndex >= 0 ? argv[modelIndex + 1] : undefined;
      if (modelArg) currentModel = modelArg.slice('--model='.length);
      else if (nextArg) currentModel = nextArg;
      app.emit(
        threadStartedFrame('tui', {
          id: threadId,
          cwd: work,
          createdAtSec: Math.floor(Date.now() / 1_000),
        }),
        { broadcast: true },
      );
      await lifecycle.until(
        () => effortUpdates.some((u) => u.threadId === threadId),
        'Codex thread/settings/update effort',
        15_000,
      );
      emit({ ok: true, argv, effortUpdates, threadId });
    } else if (command === 'terminal-change' && parts[1] && parts[2]) {
      if (!activeThreadId) throw new Error('no active thread');
      currentModel = parts[1];
      currentEffort = parts[2];
      app.emit(
        {
          method: 'thread/settings/updated',
          params: {
            threadId: activeThreadId,
            threadSettings: { model: currentModel, effort: currentEffort },
          },
        },
        { broadcast: true },
      );
      emit({ ok: true, model: currentModel, effort: currentEffort });
    } else {
      throw new Error(`unknown session-controls fixture command: ${line}`);
    }
  }
  lifecycle.markNormalExit();
} finally {
  if (existsSync(agents.codexDir)) {
    try {
      writeFileSync(join(agents.codexDir, 'release'), '');
    } catch {
      // Ignore cleanup race.
    }
  }
  await lifecycle.cleanup();
}
