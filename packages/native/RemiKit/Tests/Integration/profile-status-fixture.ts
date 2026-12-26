/**
 * One hub from source for the profile status test (#1789), with a fake `claude`, a profile whose
 * folder, `env` and settings hold planted markers, and a forwarder that keeps every byte the hub sends.
 * Everything lives in the caller's own directory. No account, no real CLI, no port of a real hub.
 */
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Socket } from 'bun';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const root = realpathSync(process.cwd());
if (!basename(root).startsWith('remi-swift-profile-status-'))
  throw new Error('owned launch directory required');
const state = join(root, 'state');
process.env['REMI_HOME'] = state;
const { IdentityStore } = await import('../../../../daemon/src/auth/identity-store.ts');
const { installFakeAgents } = await import('../../../../daemon/tests/helpers/fake-agent-clis.ts');
const lifecycle = createFixtureLifecycle();
const cli = resolve(import.meta.dir, '../../../../daemon/src/cli.ts');
const emit = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);

/** Above every port that a hub or its sessions probe by default. */
function freePort(excluded?: number): number {
  for (let port = 18890; port <= 18989; port++) {
    if (port === excluded) continue;
    try {
      Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true);
      return port;
    } catch {
      // Another test owns this port.
    }
  }
  throw new Error('no owned port available');
}

const hubPort = freePort();
const profileDirectory = join(root, 'S1A-MARKER-DIR', 'claude');
const folder = join(root, 'S1A-MARKER-FOLDER');
for (const path of [state, profileDirectory, folder])
  mkdirSync(path, { recursive: true, mode: 0o700 });
writeFileSync(
  join(profileDirectory, 'settings.json'),
  JSON.stringify({
    env: { SECRET_SETTING: 'S1A-MARKER-SETTING' },
    apiKeyHelper: 'S1A-MARKER-HELPER',
    permissions: { allow: [`Read(${root}/S1A-MARKER-RULE/x)`], deny: ['Bash(rm *)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'S1A-MARKER-HOOK' }] }] },
  }),
);
writeFileSync(
  join(state, 'config.toml'),
  `[daemon]
base_port = ${hubPort}
[profiles]
default = "work"
check_interval_seconds = 3600
check_timeout_seconds = 60
[profiles.work]
label = "Work"
remote_selectable = true
args = ["--add-dir=${root}/S1A-MARKER-ARG"]
folders = [${JSON.stringify(folder)}]
env = { WORK_ENV = "S1A-MARKER-ENV" }
[profiles.work.claude]
dir = ${JSON.stringify(profileDirectory)}
expects = "subscription"
`,
  { mode: 0o600 },
);

const agents = installFakeAgents(root);
const probes = join(root, 'probes');
writeFileSync(probes, '');
writeFileSync(
  join(dirname(agents.env['SHELL'] as string), 'claude'),
  `#!/bin/sh
if [ "$1 $2" = 'auth login' ]; then
  if [ -n "$CLAUDE_CONFIG_DIR" ]; then
    mkdir -p "$CLAUDE_CONFIG_DIR"
    touch "$CLAUDE_CONFIG_DIR/.fake-logged-in"
  fi
  exit 0
fi
[ "$1 $2 $3" = 'auth status --json' ] || exit 1
echo probe >> '${probes}'
if [ "$CLAUDE_CONFIG_DIR" = '${profileDirectory}' ] || [ -f "$CLAUDE_CONFIG_DIR/.fake-logged-in" ]; then
  printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"s1a-marker@example.invalid","orgName":"S1A-MARKER-ORG"}'
else
  printf '%s' '{"loggedIn":false}'
fi
`,
  { mode: 0o700 },
);
writeFileSync(
  join(dirname(agents.env['SHELL'] as string), 'remi'),
  `#!/bin/sh
exec '${process.execPath}' '${cli}' "$@"
`,
  { mode: 0o700 },
);

const hub = lifecycle.spawnTracked(() =>
  Bun.spawn(
    [
      process.execPath,
      cli,
      'serve',
      '--port',
      String(hubPort),
      '--bind',
      '127.0.0.1',
      '--no-mdns',
      '--no-relay',
      '--no-telegram',
    ],
    {
      cwd: root,
      env: { ...agents.env, HOME: root, REMI_HOME: state, NODE_ENV: 'test' },
      stdout: 'ignore',
      stderr: 'inherit',
    },
  ),
);

// Forwards one app connection to the hub. A direct connection is a plain, unmasked WebSocket towards the
// app, so what the hub sends can be read in the file as it is.
const received = join(root, 'received');
writeFileSync(received, '');
interface Link {
  peer?: Socket<Link>;
  waiting: Uint8Array[];
}
const flush = (socket: Socket<Link>) => {
  while (socket.data.waiting.length > 0) {
    const next = socket.data.waiting[0] as Uint8Array;
    const written = socket.write(next);
    if (written < next.length) {
      socket.data.waiting[0] = next.subarray(Math.max(written, 0));
      return;
    }
    socket.data.waiting.shift();
  }
};
const forward = (to: Socket<Link> | undefined, data: Uint8Array) => {
  if (!to) return;
  to.data.waiting.push(new Uint8Array(data));
  flush(to);
};
/** What an app sent before the connection to the hub was open. */
const toHub = new Map<Socket<Link>, Uint8Array[]>();
const proxyPort = freePort(hubPort);
const proxy = Bun.listen<Link>({
  hostname: '127.0.0.1',
  port: proxyPort,
  socket: {
    async open(app) {
      app.data = { waiting: [] };
      try {
        app.data.peer = await Bun.connect<Link>({
          hostname: '127.0.0.1',
          port: hubPort,
          data: { peer: app, waiting: [] },
          socket: {
            data(_hub, data) {
              appendFileSync(received, data);
              forward(app, data);
            },
            drain: flush,
            close() {
              app.end();
            },
          },
        });
        for (const data of toHub.get(app) ?? []) forward(app.data.peer, data);
        toHub.delete(app);
      } catch {
        app.end();
      }
    },
    data(app, data) {
      if (app.data.peer) forward(app.data.peer, data);
      else toHub.set(app, [...(toHub.get(app) ?? []), new Uint8Array(data)]);
    },
    drain: flush,
    close(app) {
      app.data.peer?.end();
    },
  },
});
lifecycle.addCleanup(() => proxy.stop(true));

try {
  const store = new IdentityStore(state);
  const until = Date.now() + 60_000;
  let ready = false;
  while (!ready && Date.now() < until) {
    if (hub.exitCode !== null || lifecycle.isStopping()) throw new Error('owned hub stopped early');
    try {
      ready = (await fetch(`http://127.0.0.1:${hubPort}/healthz`, { redirect: 'error' })).ok;
    } catch {
      await Bun.sleep(50);
    }
  }
  if (!ready) throw new Error('owned hub did not become ready');
  emit({ port: proxyPort });

  lifecycle.markInCommandLoop();
  for (;;) {
    const line = await lifecycle.nextLine();
    if (line === null || line === 'stop') break;
    if (line.startsWith('run-guide ')) {
      const command = line.slice('run-guide '.length);
      const child = Bun.spawn(['/usr/bin/script', '-q', '/dev/null', '/bin/sh', '-c', command], {
        cwd: root,
        env: { ...agents.env, HOME: root, REMI_HOME: state, NODE_ENV: 'test' },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const exitCode = await child.exited;
      const stderr = await new Response(child.stderr).text();
      emit({ ran: true, exitCode, stderr });
      continue;
    }
    const [command, value] = line.split(' ');
    if (command !== 'approve' || !value) throw new Error('unknown fixture command');
    await store.authorizePendingKey(value, 'owned profile status test');
    emit({ approved: true });
  }
  lifecycle.markNormalExit();
} finally {
  await lifecycle.cleanup();
}
