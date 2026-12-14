/**
 * Owned source hub/child and actual workerd Durable Object for X2 (#1242).
 * The inert CLI process is the existing R6 test driver: it keeps a PTY alive;
 * the real HookServer, permission gate, registry, ChildProxy and answer core run.
 * Only pipe messages cross to the Swift test. No owner state or services are used.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const lifecycle = createFixtureLifecycle();
const reference = resolve(process.argv[2] ?? '');
for (const base of ['8fb5b88b', '1d800273']) {
  const check = Bun.spawnSync(['git', 'merge-base', '--is-ancestor', base, 'HEAD'], {
    cwd: reference,
  });
  if (check.exitCode !== 0) throw new Error(`Expected source composite containing ${base}`);
}
const { startWorker } = await import(`${reference}/packages/signaling/tests/e2e/harness.ts`);
const { reserveRange } = await import(
  `${reference}/packages/daemon/tests/session/port-test-helpers.ts`
);
const { CAPABILITY_HEADER } = await import(
  `${reference}/packages/daemon/src/auth/capability-token.ts`
);
const own = mkdtempSync(join(tmpdir(), 'remi-swift-relay-'));
chmodSync(own, 0o700);
lifecycle.addCleanup(() => rmSync(own, { recursive: true, force: true }));
for (const name of ['bin', 'state', 'work', 'driver']) mkdirSync(join(own, name), { mode: 0o700 });
writeFileSync(
  join(own, 'bin/claude'),
  `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'owned-claude-fixture\\n'; exit 0; fi
trap 'exit 0' INT TERM HUP
d="$FAKE_CLAUDE_DIR"
echo $$ > "$d/pid"
project="$HOME/.claude/projects/$(pwd -P | sed 's#/#-#g')"
mkdir -p "$project"
: > "$project/$2.jsonl"
i=0
while [ ! -e "$d/release" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
`,
  { mode: 0o700 },
);
let control: WebSocket | undefined;
let censusPeer: WebSocket | undefined;
let hookAbort: AbortController | undefined;
let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
let ended = false;
let admitted = false;
let receivedOffer: Record<string, unknown> | undefined;
let comparison: Record<string, unknown> | undefined;
const out = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const until = (check: () => boolean, name: string, milliseconds = 20000) =>
  lifecycle.until(check, name, milliseconds);
function launch(args: string[]) {
  const child = lifecycle.spawnTracked(() =>
    Bun.spawn([process.execPath, `${reference}/packages/daemon/src/cli.ts`, ...args], {
      cwd: join(own, 'work'),
      env: {
        HOME: own,
        REMI_HOME: join(own, 'state'),
        PATH: `${join(own, 'bin')}:/usr/bin:/bin`,
        NODE_ENV: 'test',
        TERM: 'xterm-256color',
        FAKE_CLAUDE_DIR: join(own, 'driver'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    }),
  );
  void (async () => {
    for await (const chunk of child.stderr) {
      const text = new TextDecoder().decode(chunk);
      if (text.includes('Relay control admitted')) admitted = true;
    }
  })();
  void new Response(child.stdout).text();
  return child;
}
lifecycle.addCleanup(async () => {
  ended = true;
  hookAbort?.abort();
  control?.close();
  censusPeer?.close();
  try {
    writeFileSync(join(own, 'driver/release'), '');
  } catch {
    // Scratch directory may already be removed.
  }
  await lifecycle.stopTrackedSubprocesses();
  // Wait briefly for any hub-spawned child daemon to exit naturally after `driver/release`
  // terminates its PTY driver (`bin/claude`), before `rmSync(own)` removes `driver/release`.
  const liveDir = join(own, 'state/live-sessions');
  const waitDeadline = Date.now() + 3000;
  while (Date.now() < waitDeadline) {
    try {
      const remaining = existsSync(liveDir)
        ? readdirSync(liveDir).filter((name) => name.endsWith('.json'))
        : [];
      if (remaining.length === 0) break;
    } catch {
      break;
    }
    await Bun.sleep(25);
  }
  if (worker) {
    await Promise.race([worker.stop(), Bun.sleep(10000)]);
  }
});
const deadline = setTimeout(() => {
  void lifecycle.cleanup().then(() => process.exit(1));
}, 180000);
deadline.unref();
try {
  worker = await startWorker();
  const port = await reserveRange(1, 50, '127.0.0.1');
  const hubArguments = [
    'serve',
    '--relay',
    '--signaling-url',
    worker.wsUrl,
    '--port',
    String(port),
    '--no-mdns',
    '--no-telegram',
  ];
  let hub = launch(hubArguments);
  await until(() => {
    if (hub.exitCode !== null) throw new Error('Source hub exited');
    return admitted;
  }, 'source hub admission');
  const capability = readFileSync(join(own, 'state/capability.key'), 'utf8').trim();
  control = new WebSocket(`ws://127.0.0.1:${port}/relay-control`, {
    headers: { [CAPABILITY_HEADER]: capability },
  } as never);
  control.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (message['t'] === 'offer') {
      receivedOffer = message;
      out({ kind: 'offer', token: message['token'], directory: join(own, 'work') });
    } else if (message['t'] === 'compare') {
      comparison = message;
      out({ kind: 'compare', fingerprint: message['fingerprint'] });
    }
  };
  await new Promise<void>((done, reject) => {
    if (!control) return reject(new Error('Missing local control'));
    control.onopen = () => done();
    control.onerror = () => reject(new Error('Local control refused'));
  });
  control.send(JSON.stringify({ t: 'pair', id: 'swift-pair' }));
  for await (const rawLine of lifecycle.lines) {
    if (!rawLine.trim()) continue;
    const command = JSON.parse(rawLine) as Record<string, unknown>;
    if (command['kind'] === 'confirm') {
      if (!receivedOffer || !comparison || command['fingerprint'] !== comparison['fingerprint']) {
        throw new Error('Swift and source hub fingerprints differ');
      }
      if (!control) throw new Error('Missing local control');
      control.send(
        JSON.stringify({
          t: 'confirm',
          id: 'swift-pair',
          offerId: receivedOffer['offerId'],
          connectionId: comparison['connectionId'],
          fingerprint: comparison['fingerprint'],
          accept: true,
        }),
      );
    } else if (command['kind'] === 'broadcast-before-hello') {
      censusPeer?.close();
      const peer = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { [CAPABILITY_HEADER]: capability },
      } as never);
      censusPeer = peer;
      await new Promise<void>((done, reject) => {
        const timeout = setTimeout(() => reject(new Error('Census broadcast timed out')), 5000);
        peer.onopen = () =>
          peer.send(
            JSON.stringify({
              type: 'hello',
              id: crypto.randomUUID(),
              timestamp: new Date().toISOString(),
              clientVersion: 'owned-census',
              clientId: 'owned-census',
            }),
          );
        peer.onerror = () => {
          clearTimeout(timeout);
          reject(new Error('Owned census peer refused'));
        };
        peer.onmessage = (event) => {
          const frame = JSON.parse(String(event.data));
          if (frame.type === 'hub_status' && frame.localClients >= 1) {
            clearTimeout(timeout);
            done();
          }
        };
      });
      out({ kind: 'broadcast-before-hello' });
    } else if (command['kind'] === 'end-broadcast-control') {
      censusPeer?.close();
      await until(
        () => !censusPeer || censusPeer.readyState === WebSocket.CLOSED,
        'census peer cleanup',
        5000,
      );
      censusPeer = undefined;
      out({ kind: 'end-broadcast-control' });
    } else if (command['kind'] === 'question') {
      let entry: Record<string, unknown> | undefined;
      await until(() => {
        const folder = join(own, 'state/live-sessions');
        const files = readdirSync(folder).filter((name) => name.endsWith('.json'));
        if (files.length !== 1) return false;
        entry = JSON.parse(readFileSync(join(folder, files[0] ?? ''), 'utf8')) as Record<
          string,
          unknown
        >;
        return typeof entry['claudeChildPid'] === 'number' && existsSync(join(own, 'driver/pid'));
      }, 'actual child session');
      const store = JSON.parse(readFileSync(join(own, 'state/sessions.json'), 'utf8')) as {
        sessions: { remiSessionId: string; claudeSessionId: string }[];
      };
      const record = store.sessions.find((item) => item.remiSessionId === entry?.['sessionId']);
      if (!record || !entry) throw new Error('Missing source binding');
      hookAbort = new AbortController();
      void fetch(`http://127.0.0.1:${entry['hookPort']}/hooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: hookAbort.signal,
        body: JSON.stringify({
          hook_event_name: 'PermissionRequest',
          session_id: record.claudeSessionId,
          cwd: join(own, 'work'),
          permission_mode: 'default',
          tool_name: 'Bash',
          tool_input: { command: 'printf OWNED_SWIFT_RELAY' },
          permission_suggestions: [],
        }),
      })
        .then((response) => response.json())
        .then((body) => out({ kind: 'effect', body }))
        .catch(() => {
          if (!ended) out({ kind: 'hook-aborted' });
        });
    } else if (command['kind'] === 'restart') {
      control?.close();
      control = undefined;
      await lifecycle.stopSubprocess(hub);
      admitted = false;
      hub = launch(hubArguments);
      await until(() => admitted, 'restarted source hub admission');
      out({ kind: 'restarted' });
    } else if (command['kind'] === 'stop') {
      break;
    }
  }
} finally {
  clearTimeout(deadline);
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
