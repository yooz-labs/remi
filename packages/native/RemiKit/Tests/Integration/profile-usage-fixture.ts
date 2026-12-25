/** A source hub with the same stand-in app-server as hub-profile-usage.test.ts (#1790). */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store.ts';
import { UsageRefreshMailbox } from '../../../../daemon/src/profiles/usage-refresh-mailbox.ts';
import { UsageStore } from '../../../../daemon/src/profiles/usage-store.ts';
import { SessionRegistryFile } from '../../../../daemon/src/session/session-registry-file.ts';
import { threadStartedFrame } from '../../../../daemon/tests/helpers/codex-threads.ts';
import { installFakeAgents } from '../../../../daemon/tests/helpers/fake-agent-clis.ts';
import { FakeAppServer } from '../../../../daemon/tests/helpers/fake-app-server.ts';
import { CLI_TS } from '../../../../daemon/tests/integration/hub-test-utils.ts';
import { reserveRange } from '../../../../daemon/tests/session/port-test-helpers.ts';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const root = realpathSync(process.cwd());
if (!basename(root).startsWith('remi-swift-profile-usage-'))
  throw new Error('owned launch directory required');
process.env['HOME'] = root;

const emit = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
const lifecycle = createFixtureLifecycle();
const state = join(root, 'state');
const codexWork = join(root, 'codex-work');
const claudeWork = join(root, 'claude-work');
const claudeHome = join(root, 'work-claude');
for (const directory of [state, codexWork, claudeWork, claudeHome])
  mkdirSync(directory, { mode: 0o700 });

const agents = installFakeAgents(root);
const app = FakeAppServer.start();
lifecycle.addCleanup(() => app.stop());
lifecycle.addCleanup(() => {
  for (const directory of [agents.claudeDir, agents.codexDir])
    writeFileSync(join(directory, 'release'), '');
});
let reads = 0;
let used = 20;
let hold = false;
app.onRequest('account/rateLimits/read', () => {
  reads++;
  if (hold) return new Promise(() => {});
  return { rateLimits: { primary: { usedPercent: used, windowDurationMins: 300 } } };
});
app.onRequest('account/read', () => ({ account: { type: 'chatgpt', planType: 'pro' } }));

const fakeClaude = join(root, 'fake-bin', 'claude');
writeFileSync(
  fakeClaude,
  readFileSync(fakeClaude, 'utf8').replace(
    '#!/bin/sh\n',
    `#!/bin/sh
if [ "$1 $2 $3" = 'auth status --json' ]; then
  printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
  exit 0
fi
umask 077
printf '{"version":1,"owner":"%s","fiveHour":{"usedPercentage":41,"capturedAt":%s}}' "$REMI_USAGE_OWNER" "$FAKE_REPORTED_AT" > "$REMI_USAGE_FILE"
`,
  ),
);
const host = '127.0.0.1';
const port = await reserveRange(3, 50, host);
writeFileSync(
  join(state, 'config.toml'),
  `[daemon]
base_port = ${port}
[profiles.absent]
label = "Absent"
[profiles.absent.codex]
expects = "subscription"
dir = "${root}/absent-codex"
[profiles.work]
label = "Work"
[profiles.work.claude]
expects = "subscription"
dir = "${claudeHome}"
`,
  { mode: 0o600 },
);
const observedAt = Date.now();
const usage = new UsageStore(state);
usage.mergeCodexRead('absent', 0, observedAt, undefined, {
  primary: {
    usedPercent: { value: 19, observedAt },
    windowDurationMins: { value: 300, observedAt },
  },
});
const env = {
  ...agents.env,
  HOME: root,
  REMI_HOME: state,
  TMPDIR: process.env['TMPDIR'],
  CODEX_HOME: app.codexHome,
  FAKE_REPORTED_AT: String(observedAt),
};
function spawn(cwd: string, args: string[]) {
  return lifecycle.spawnTracked(() =>
    Bun.spawn(
      [
        process.execPath,
        CLI_TS,
        ...args,
        '--bind',
        host,
        '--no-relay',
        '--no-mdns',
        '--no-telegram',
      ],
      { cwd, env, stdout: 'ignore', stderr: 'inherit' },
    ),
  );
}

try {
  const hub = spawn(root, ['serve', '--port', String(port)]);
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (lifecycle.isStopping() || hub.exitCode !== null || Date.now() >= deadline)
      throw new Error('owned usage hub did not start');
    const ready = await fetch(`http://${host}:${port}/healthz`, { redirect: 'error' }).catch(
      () => undefined,
    );
    if (ready?.ok) break;
    await Bun.sleep(50);
  }
  const trust = new IdentityStore(state);
  const codex = spawn(codexWork, ['--daemon', '--port', String(port + 1), '--harness', 'codex']);
  const claude = spawn(claudeWork, [
    '--daemon',
    '--port',
    String(port + 2),
    '--remi-profile',
    'work',
  ]);
  await lifecycle.until(() => app.clientIds().length === 1, 'Codex app-server connection');
  const thread = crypto.randomUUID();
  app.createRollout(thread);
  app.emit(
    threadStartedFrame('tui', {
      id: thread,
      cwd: codexWork,
      createdAtSec: Math.floor(Date.now() / 1_000),
    }),
    { broadcast: true },
  );
  const live = new SessionRegistryFile(join(state, 'live-sessions'));
  const mailbox = new UsageRefreshMailbox(state);
  await lifecycle.until(
    () => {
      if (codex.exitCode !== null || claude.exitCode !== null)
        throw new Error('owned usage child exited');
      return (
        live.listLive().some((entry) => mailbox.candidate(entry.sessionId, 'codex')) &&
        usage.read('default').codex?.primary?.usedPercent?.value === 20 &&
        usage.read('work').claude?.fiveHour?.capturedAt === observedAt
      );
    },
    'usage observations and refresh owner',
    30_000,
  );
  emit({ port });

  for await (const line of lifecycle.lines) {
    const [command, value] = line.split(' ');
    if (command === 'stop') break;
    if (command === 'approve' && value) {
      await trust.authorizePendingKey(value, 'owned profile usage test');
    } else if (command === 'new-reading') {
      used = 42;
    } else if (command === 'hold') {
      const file = join(state, 'profile-usage', 'snapshots', 'default.json');
      const snapshot = JSON.parse(readFileSync(file, 'utf8'));
      // Advance only the claim age. The last successful reading and its age stay intact.
      snapshot.refresh.startedAt = Date.now() - 31_000;
      writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
      hold = true;
    } else if (command !== 'reads') {
      throw new Error('unknown usage fixture command');
    }
    emit({ reads });
  }
  lifecycle.markNormalExit();
} finally {
  await lifecycle.cleanup();
}
