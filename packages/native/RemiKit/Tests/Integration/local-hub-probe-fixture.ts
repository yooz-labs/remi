/** Owned loopback-only hub and HTTP boundary controls for MH1. */
import { mkdtempSync, realpathSync } from 'node:fs';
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
      resolve(import.meta.dir, '../../../../daemon/src/cli.ts'),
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
      env: {
        HOME: directory,
        REMI_HOME: state,
        NODE_ENV: 'test',
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      },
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
  await lifecycle.cleanup();
}
