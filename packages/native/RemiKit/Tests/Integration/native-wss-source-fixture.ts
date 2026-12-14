/**
 * Owned source WSS root and session child for #1641. The root and child are the daemon's
 * real `WebSocketServer` with its TLS listener and real `Authenticator` (signed device auth),
 * using an owned short-lived CA. No hub process, harness, PTY or provider runs; no user state,
 * installed trust, Keychain or real port is read. Loopback only, OS-assigned ports.
 *
 * Modes:
 *   matching     root and child share one generated machine identity
 *   wrong-child  the child authenticates with a different machine identity
 *   unsigned     the root runs without an authenticator, so its Hello is unsigned
 *   prehello     the root is a raw TLS peer that sends an application frame before any Hello
 *   wrong-name   the certificate names only another host
 *   pane-bound   a plain legacy peer: a 200 KiB transcript frame, then an oversized pane frame
 * Arguments: <mode> <client public key, base64> <bind host: 127.0.0.1 or ::1> [root port]
 * All key and certificate material lives under the caller's TMPDIR (an owned scratch folder) and
 * is removed on `stop`.
 * Stdout: one metadata line, then one stats line per `stats` request on stdin.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHelloAck, createSessionListResponse } from '@remi/shared';
import { Authenticator } from '../../../../daemon/src/auth/authenticator';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { WebSocketServer } from '../../../../daemon/src/server/websocket-server';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const lifecycle = createFixtureLifecycle();

const [mode, clientKey, bindHost, rootPortArgument] = process.argv.slice(2);
const requestedRootPort = rootPortArgument === undefined ? 0 : Number(rootPortArgument);
if (!Number.isSafeInteger(requestedRootPort) || requestedRootPort < 0 || requestedRootPort > 65535)
  throw new Error('owned root port required');
if (
  !['matching', 'wrong-child', 'unsigned', 'prehello', 'wrong-name', 'pane-bound'].includes(
    mode ?? '',
  ) ||
  !clientKey ||
  !['127.0.0.1', '::1'].includes(bindHost ?? '')
)
  throw new Error('owned arguments required');
const host = bindHost as string;
// Metadata only on stdout; source logger output goes to stderr.
console.log = (...args) => console.error(...args);

const directory = mkdtempSync(join(tmpdir(), 'remi-native-wss-'));
lifecycle.addCleanup(() => rmSync(directory, { recursive: true, force: true }));
const certs = join(directory, 'certs');
mkdirSync(certs, { mode: 0o700 });
const names =
  mode === 'wrong-name'
    ? 'DNS:wrong-name.invalid'
    : 'IP:127.0.0.1,IP:0:0:0:0:0:0:0:1,DNS:localhost';
writeFileSync(
  join(certs, 'ca.cnf'),
  '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=Remi owned native WSS CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n',
);
writeFileSync(
  join(certs, 'server.cnf'),
  '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=owned\n',
);
writeFileSync(
  join(certs, 'server.ext'),
  `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${names}\n`,
);
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: certs, stdio: 'pipe' });
openssl(
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-days',
  '1',
  '-config',
  'ca.cnf',
  '-keyout',
  'ca.key',
  '-out',
  'ca.pem',
);
openssl(
  'req',
  '-new',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-config',
  'server.cnf',
  '-keyout',
  'server.key',
  '-out',
  'server.csr',
);
openssl(
  'x509',
  '-req',
  '-days',
  '1',
  '-in',
  'server.csr',
  '-CA',
  'ca.pem',
  '-CAkey',
  'ca.key',
  '-CAcreateserial',
  '-extfile',
  'server.ext',
  '-out',
  'server.pem',
);
const tls = {
  cert: readFileSync(join(certs, 'server.pem'), 'utf8'),
  key: readFileSync(join(certs, 'server.key'), 'utf8'),
};

async function identity(name: string) {
  const store = new IdentityStore(join(directory, name));
  await store.generate();
  await store.addAuthorizedKey(clientKey as string, 'owned-native-wss-test');
  return { store, unlocked: await store.unlock() };
}
const machine = await identity('machine');
const other = mode === 'wrong-child' ? await identity('other') : machine;

const sessionId = crypto.randomUUID();
const golden = JSON.parse(
  readFileSync(
    new URL(
      '../../../../shared/tests/fixtures/protocol/session_list_response.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const listed = { ...golden.sessions[0], sessionId, source: 'daemon', wsPort: undefined };
const stats = {
  rootAdmitted: 0,
  childAdmitted: 0,
  rootLists: 0,
  childLists: 0,
  rawOpens: 0,
  plainRequests: 0,
};

let childPort = 0;
function server(role: 'root' | 'child', signer: typeof machine | null) {
  const instance: WebSocketServer = new WebSocketServer(
    {
      port: role === 'root' ? requestedRootPort : 0,
      host,
      tls,
      connection: {
        ...(signer && {
          authenticator: new Authenticator({
            identity: signer.unlocked,
            identityStore: signer.store,
          }),
        }),
        skipHelloAck: true,
      },
    },
    {
      onClientConnect(connection) {
        if (role === 'root') stats.rootAdmitted++;
        else stats.childAdmitted++;
        connection.send(createHelloAck('owned-native-wss', role === 'root' ? null : sessionId));
      },
      onSessionListRequest(id, requestId) {
        if (role === 'root') {
          stats.rootLists++;
          instance.sendTo(id, createSessionListResponse([], requestId, [childPort]));
        } else {
          stats.childLists++;
          instance.sendTo(id, createSessionListResponse([listed], requestId));
        }
      },
    },
  );
  return instance;
}

let rootPort: number;
const stops: Array<() => Promise<void> | void> = [];
const protocolFixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../shared/tests/fixtures/protocol/${name}.json`, import.meta.url),
      'utf8',
    ),
  );
if (mode === 'pane-bound') {
  // Plain and unauthenticated on purpose: this checks the receive bound, not trust.
  const transcript = { ...protocolFixture('transcript_content'), content: 'x'.repeat(200 * 1024) };
  const pane = {
    ...protocolFixture('session_terminal_snapshot'),
    padding: 'y'.repeat(70 * 1024),
  };
  const raw = Bun.serve({
    hostname: host,
    port: 0,
    fetch(request, bunServer) {
      return bunServer.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 400 });
    },
    websocket: {
      open() {
        stats.rawOpens++;
      },
      message(ws, bytes) {
        if (JSON.parse(String(bytes)).type !== 'hello') return;
        ws.send(JSON.stringify(protocolFixture('hello_ack_legacy')));
        ws.send(JSON.stringify(transcript));
        ws.send(JSON.stringify(pane));
      },
    },
  });
  rootPort = raw.port as number;
  stops.push(() => raw.stop(true));
} else if (mode === 'prehello') {
  const raw = Bun.serve({
    hostname: host,
    port: 0,
    tls,
    fetch(request, bunServer) {
      return bunServer.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 400 });
    },
    websocket: {
      open(ws) {
        stats.rawOpens++;
        ws.send(JSON.stringify({ ...golden, sessions: [], daemonPorts: [] }));
      },
      message() {},
    },
  });
  rootPort = raw.port as number;
  stops.push(() => raw.stop(true));
} else {
  const root = server('root', mode === 'unsigned' ? null : machine);
  await root.start();
  rootPort = root.port;
  stops.push(() => root.stop());
}
const child = server('child', other);
await child.start();
childPort = child.port;
stops.push(() => child.stop());
// A plaintext companion on the same host: a secure profile must never complete a request here.
const plain = Bun.serve({
  hostname: host,
  port: 0,
  fetch() {
    stats.plainRequests++;
    return new Response('owned plaintext companion', { status: 400 });
  },
});
stops.push(() => plain.stop(true));

process.stdout.write(
  `${JSON.stringify({
    rootPort,
    childPort,
    plainPort: plain.port,
    publicKey: machine.unlocked.publicKeyRaw,
    otherKey: other.unlocked.publicKeyRaw,
    sessionId,
    caPath: join(certs, 'ca.pem'),
  })}\n`,
);
lifecycle.addCleanup(async () => {
  for (const stop of stops) await stop();
});
try {
  for await (const line of lifecycle.lines) {
    if (line === 'stats') process.stdout.write(`${JSON.stringify(stats)}\n`);
    if (line === 'stop') break;
  }
} finally {
  await lifecycle.cleanup();
  lifecycle.markNormalExit();
}
