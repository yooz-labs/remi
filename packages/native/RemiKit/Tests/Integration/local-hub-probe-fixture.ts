/** Owned loopback-only hub and HTTP boundary controls for MH1. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const root = realpathSync(process.cwd());
if (!basename(root).startsWith('remi-swift-local-hub-'))
  throw new Error('owned launch directory required');
const directory = mkdtempSync(join(root, 'hub-'));
const state = join(directory, 'state');
process.env['REMI_HOME'] = state;
const { IdentityStore } = await import('../../../../daemon/src/auth/identity-store.ts');
const lifecycle = createFixtureLifecycle();
const settingsMode = process.argv.includes('--settings');
const cli = resolve(import.meta.dir, '../../../../daemon/src/cli.ts');
const environment = {
  HOME: directory,
  REMI_HOME: state,
  NODE_ENV: 'test',
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
};
const configPath = join(state, 'config.toml');
const unrelated =
  '# Preserve the spelling and spacing here.\n[display]\nfuture_option = "fixture"\n\n[awake]\n# Keep this comment.\n';
const handEdit = '# Edited in Terminal.\n';
if (settingsMode) {
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(configPath, `${unrelated}question_hold_minutes = 45\n`, { mode: 0o600 });
}
const emit = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);

function freePort(excluded?: number): number {
  for (let port = 18790; port <= 18799; port++) {
    if (port === excluded) continue;
    try {
      const reservation = Bun.listen({
        hostname: '127.0.0.1',
        port,
        socket: {
          data() {},
          open(socket) {
            socket.end();
          },
        },
      });
      reservation.stop(true);
      return port;
    } catch {
      // Another test or local service owns this port.
    }
  }
  throw new Error('no owned development port available');
}

const port = freePort();
const hub = lifecycle.spawnTracked(() =>
  Bun.spawn(
    [
      process.execPath,
      cli,
      'serve',
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--no-mdns',
      '--no-relay',
      '--no-telegram',
    ],
    {
      cwd: directory,
      env: environment,
      stdout: 'ignore',
      stderr: 'inherit',
    },
  ),
);

const store = new IdentityStore(state);
let mode = 'redirect';
let redirectsFollowed = 0;
let unexpectedRequests = 0;
const boundary = Bun.serve({
  hostname: '127.0.0.1',
  port: freePort(port),
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/redirect-target') {
      redirectsFollowed++;
      return Response.json({ authRequired: true, fingerprint: '0123456789abcdef' });
    }
    if (
      url.pathname !== '/auth-info' ||
      request.method !== 'GET' ||
      ['authorization', 'cookie', 'upgrade'].some((header) => request.headers.has(header))
    ) {
      unexpectedRequests++;
      return new Response(null, { status: 400 });
    }
    switch (mode) {
      case 'redirect':
        return Response.redirect(new URL('/redirect-target', url), 302);
      case 'off':
        return Response.json({ authRequired: false, fingerprint: null });
      case 'missing':
        return Response.json({ authRequired: true, fingerprint: null });
      case 'slow':
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([123]));
            },
          }),
        );
      default:
        return Response.json({ authRequired: true, fingerprint: '0123456789abcdef' });
    }
  },
});
lifecycle.addCleanup(() => boundary.stop(true));

try {
  const until = Date.now() + 10_000;
  let fingerprint: string | undefined;
  while (!fingerprint && Date.now() < until) {
    if (hub.exitCode !== null || lifecycle.isStopping())
      throw new Error('owned hub stopped before readiness');
    const identity = store.load();
    if (identity) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/auth-info`, {
          redirect: 'error',
          signal: AbortSignal.timeout(250),
        });
        const info = (await response.json()) as { authRequired: boolean; fingerprint?: string };
        if (info.authRequired && info.fingerprint === identity.fingerprint)
          fingerprint = info.fingerprint;
      } catch {
        // The identity can exist before the listener binds.
      }
    }
    if (!fingerprint) await Bun.sleep(25);
  }
  if (!fingerprint) throw new Error('owned listener did not become ready on its assigned port');
  emit({ port, fingerprint, boundaryPort: boundary.port });

  lifecycle.markInCommandLoop();
  for (;;) {
    const line = await lifecycle.nextLine();
    if (line === null || line === 'stop') break;
    const [command, value] = line.split(' ');
    switch (command) {
      case 'pending':
        emit({ count: store.listPendingKeys().length });
        break;
      case 'approve':
        if (!value) throw new Error('missing app fingerprint');
        await store.authorizePendingKey(value, 'Remi for Mac');
        emit({ approved: true });
        break;
      case 'grant-settings': {
        if (!settingsMode || !value || !/^[a-f0-9]{16}$/.test(value))
          throw new Error('owned settings fingerprint required');
        const grant = lifecycle.spawnTracked(() =>
          Bun.spawn([process.execPath, cli, 'keys', 'grant', value, 'settings'], {
            cwd: directory,
            env: environment,
            stdout: 'ignore',
            stderr: 'inherit',
          }),
        );
        emit({ granted: (await grant.exited) === 0 });
        break;
      }
      case 'hand-edit': {
        if (!settingsMode) throw new Error('owned settings fixture required');
        const prior = readFileSync(configPath, 'utf8');
        if (prior !== `${unrelated}question_hold_minutes = 63\n`)
          throw new Error('settings write altered unrelated bytes or did not commit');
        writeFileSync(configPath, handEdit + prior);
        emit({ edited: true });
        break;
      }
      case 'check-reset':
        if (!settingsMode) throw new Error('owned settings fixture required');
        emit({ bytesPreserved: readFileSync(configPath, 'utf8') === handEdit + unrelated });
        break;
      case 'pause-hub':
        if (!settingsMode) throw new Error('owned settings fixture required');
        hub.kill('SIGSTOP');
        emit({ paused: true });
        break;
      case 'resume-hub':
        if (!settingsMode) throw new Error('owned settings fixture required');
        hub.kill('SIGCONT');
        emit({ resumed: true });
        break;
      case 'mode':
        if (!value) throw new Error('missing HTTP mode');
        mode = value;
        emit({ redirectsFollowed, unexpectedRequests });
        break;
      case 'stop-hub':
        await lifecycle.stopSubprocess(hub);
        emit({ stopped: hub.exitCode !== null });
        break;
      default:
        throw new Error('unknown fixture command');
    }
  }
  lifecycle.markNormalExit();
} finally {
  if (settingsMode && hub.exitCode === null) hub.kill('SIGCONT');
  await lifecycle.cleanup();
}
