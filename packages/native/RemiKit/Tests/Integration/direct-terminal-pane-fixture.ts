/**
 * Real shipping hub + attached child daemon + controlled WSS/relay decode fixture for native T1
 * tests (#1641). All keys, certs, REMI_HOME, HOME and sockets live inside owned scratch folders
 * that are deleted on stop; no installed configuration, Keychain or user session is touched.
 *
 * Usage:
 *   bun direct-terminal-pane-fixture.ts <mode> <clientPublicKeyBase64> [jsonOptions]
 *
 * Modes:
 *   hub-direct    Shipping `entry.ts serve` hub + optional shipping `--daemon` child (`claude` or `codex`),
 *                 with `relay` also over the real signaling Worker (`tls: false` is then plain direct
 *                 beside the relay)
 *   decode-probe  Controlled signed WSS root/child/other + plain WS + unsigned TLS + real relay
 *   old-hub       Signed WSS hub omitting `terminal_view` and/or `protocolVersion`
 *   short-ttl     Signed WSS `TerminalViewService` with clock stepping past 300s TTL for expiry tests
 *   relay         Real signaling Worker + shipping `--daemon` child with `terminal_view=true` over relay
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type ProtocolMessage,
  type UUID,
  createHelloAck,
  createSessionListResponse,
  relayV2,
} from '@remi/shared';
import { WebSocketAdapter } from '../../../../daemon/src/adapters/websocket-adapter';
import { MessageAPI } from '../../../../daemon/src/api/message-api';
import { Authenticator } from '../../../../daemon/src/auth/authenticator';
import { IdentityStore } from '../../../../daemon/src/auth/identity-store';
import { PTYSession } from '../../../../daemon/src/pty/pty-session';
import { RelayDeviceStore } from '../../../../daemon/src/remote/relay-device-store';
import { Connection } from '../../../../daemon/src/server/connection';
import { WebSocketServer } from '../../../../daemon/src/server/websocket-server';
import { SessionBindingStore } from '../../../../daemon/src/session/session-binding-store';
import { SessionRegistry } from '../../../../daemon/src/session/session-registry';
import { SessionRegistryFile } from '../../../../daemon/src/session/session-registry-file';
import { SessionStore } from '../../../../daemon/src/session/session-store';
import { TerminalCaptureHost } from '../../../../daemon/src/terminal/capture-host';
import { TerminalViewService } from '../../../../daemon/src/terminal/view-service';
import {
  commandApprovalRequest,
  threadStartedFrame,
  threadStatusFrame,
} from '../../../../daemon/tests/helpers/codex-threads';
import { installFakeAgents } from '../../../../daemon/tests/helpers/fake-agent-clis';
import { FakeAppServer, socketDir } from '../../../../daemon/tests/helpers/fake-app-server';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const [mode, clientKey, rawOptions] = process.argv.slice(2);
if (!mode || !clientKey) {
  throw new Error('direct-terminal-pane-fixture requires <mode> and <clientPublicKeyBase64>');
}
const opts = (rawOptions ? JSON.parse(rawOptions) : {}) as {
  harness?: 'claude' | 'codex' | 'none';
  terminalView?: boolean;
  tls?: boolean;
  auth?: boolean;
  known?: boolean;
  oldLegacy?: boolean;
  bind?: '127.0.0.1' | '::1';
  fixedSessionId?: string;
  consumerMarker?: string;
  /** `hub-direct`: the hub also reaches the device over a source Worker, where it is enrolled. */
  relay?: boolean;
};

// Redirect child module stdout debug prints to stderr so stdout carries only JSON IPC lines.
console.log = (...args) => console.error(...args);
const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);

function reserveHighPort(host = '127.0.0.1'): number {
  for (let i = 0; i < 64; i++) {
    const server = Bun.serve({ hostname: host, port: 0, fetch: () => new Response('') });
    const port = server.port as number;
    server.stop(true);
    if (port >= 19290 && port + 25 <= 65535) return port;
  }
  throw new Error('Could not reserve high port outside hub range');
}

function createOwnedTls(certsDir: string) {
  fs.mkdirSync(certsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    join(certsDir, 'ca.cnf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=Remi owned pane CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n',
  );
  fs.writeFileSync(
    join(certsDir, 'server.cnf'),
    '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=owned\n',
  );
  fs.writeFileSync(
    join(certsDir, 'server.ext'),
    'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,IP:0:0:0:0:0:0:0:1,DNS:localhost\n',
  );
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: certsDir, stdio: 'pipe' });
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
  for (const name of ['ca.key', 'server.key']) fs.chmodSync(join(certsDir, name), 0o600);
  const caPath = join(certsDir, 'ca.pem');
  return {
    caPath,
    ca: fs.readFileSync(caPath, 'utf8'),
    tls: {
      cert: fs.readFileSync(join(certsDir, 'server.pem'), 'utf8'),
      key: fs.readFileSync(join(certsDir, 'server.key'), 'utf8'),
    },
  };
}

/** The real Worker and its Durable Object in a local workerd. */
const startRelayWorker = async (): Promise<{
  wsUrl: string;
  stop(): Promise<void>;
}> => {
  const { startWorker } = await import('../../../../signaling/tests/e2e/harness');
  try {
    return await startWorker();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== 'ERR_VALIDATION') throw error;
    const signalingRoot = resolve(import.meta.dir, '../../../../signaling');
    const cfg = Bun.TOML.parse(await Bun.file(join(signalingRoot, 'wrangler.toml')).text()) as {
      compatibility_date: string;
      vars?: Record<string, string>;
      durable_objects: { bindings: { name: string; class_name: string }[] };
      migrations: { new_sqlite_classes?: string[] }[];
    };
    const sqlite = new Set(cfg.migrations.flatMap((m) => m.new_sqlite_classes ?? []));
    const built = await Bun.build({
      entrypoints: [join(signalingRoot, 'tests/e2e/test-entry.ts')],
      target: 'browser',
      format: 'esm',
    });
    const output = built.outputs[0];
    if (!built.success || !output) throw new Error(built.logs.join('\n'));
    const script = await output.text();
    const durableObjects = Object.fromEntries(
      cfg.durable_objects.bindings.map((b) => [
        b.name,
        { className: b.class_name, useSQLite: sqlite.has(b.class_name) },
      ]),
    );
    let mfSpecifier = 'miniflare';
    try {
      mfSpecifier = Bun.resolveSync('miniflare', signalingRoot);
    } catch {
      // Fall back to bare specifier when Bun auto-installs miniflare outside signaling/node_modules.
    }
    const mfMod = (await import(mfSpecifier)) as unknown as {
      Miniflare: new (
        opts: Record<string, unknown>,
      ) => {
        ready: Promise<URL>;
        dispose(): Promise<void>;
      };
      convertV4MiniflareOptions?: (opts: Record<string, unknown>) => Record<string, unknown>;
    };
    const mfOptions =
      typeof mfMod.convertV4MiniflareOptions === 'function'
        ? mfMod.convertV4MiniflareOptions({
            modules: true,
            script,
            compatibilityDate: cfg.compatibility_date,
            bindings: { ...cfg.vars },
            durableObjects,
            port: 0,
          })
        : {
            port: 0,
            workers: [
              {
                config: {
                  name: '',
                  compatibilityDate: cfg.compatibility_date,
                  manifest: {
                    mainModule: 'index.mjs',
                    modulesRoot: signalingRoot,
                    modules: { 'index.mjs': { type: 'esm', contents: script } },
                  },
                  env: {
                    ...Object.fromEntries(
                      Object.entries(cfg.vars ?? {}).map(([k, v]) => [
                        k,
                        { type: 'text', value: v },
                      ]),
                    ),
                    ...Object.fromEntries(
                      cfg.durable_objects.bindings.map((b) => [
                        b.name,
                        { type: 'durable-object', worker: '', exportName: b.class_name },
                      ]),
                    ),
                  },
                  exports: Object.fromEntries(
                    cfg.durable_objects.bindings.map((b) => [
                      b.class_name,
                      {
                        type: 'durable-object',
                        storage: sqlite.has(b.class_name) ? 'sqlite' : 'kv',
                      },
                    ]),
                  ),
                },
              },
            ],
          };
    const mf = new mfMod.Miniflare(mfOptions);
    const url = String(await mf.ready).replace(/\/$/, '');
    return {
      wsUrl: url.replace(/^http/, 'ws'),
      stop: () => mf.dispose(),
    };
  }
};

const protocolFixture = (name: string) =>
  JSON.parse(
    fs.readFileSync(
      new URL(`../../../../shared/tests/fixtures/protocol/${name}.json`, import.meta.url),
      'utf8',
    ),
  ) as Record<string, unknown>;

async function run() {
  const lifecycle = createFixtureLifecycle();
  const until = (check: () => boolean, label: string, timeoutMs = 15000) =>
    lifecycle.until(check, label, timeoutMs);

  const directory = fs.mkdtempSync(join(tmpdir(), 'remi-pane-src-'));
  fs.chmodSync(directory, 0o700);
  lifecycle.addCleanup(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'state');
  const userHome = join(directory, 'user');
  const work = join(directory, 'work');
  const certs = join(home, 'certs');
  for (const dir of [home, userHome, work, certs])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tlsBundle = createOwnedTls(certs);

  try {
    if (mode === 'hub-direct') {
      const bind = opts.bind ?? '127.0.0.1';
      const harness = opts.harness ?? 'claude';
      const useTls = opts.tls !== false;
      const useAuth = opts.auth !== false;
      const initialFlag = opts.terminalView !== false;
      const rootPort = reserveHighPort(bind);
      let childPort = 0;

      const trust = new IdentityStore(home);
      await trust.generate();
      const grant = await trust.addAuthorizedKey(clientKey, 'owned-pane-client');
      const unlocked = await trust.unlock();
      let worker: Awaited<ReturnType<typeof startRelayWorker>> | undefined;
      if (opts.relay) {
        await new RelayDeviceStore(home, trust).add(clientKey, 'owned-pane-client');
        worker = await startRelayWorker();
        lifecycle.addCleanup(() => Promise.race([worker?.stop(), Bun.sleep(10000)]).then(() => {}));
      }

      if (harness === 'claude' || harness === 'codex') {
        fs.mkdirSync(join(userHome, harness === 'claude' ? '.claude' : '.codex'), { mode: 0o700 });
      }
      const agents = installFakeAgents(directory, {
        claude: harness === 'claude',
        codex: harness === 'codex',
      });
      const bin = agents.env['PATH']?.split(':')[0];
      if (!bin) throw new Error('Owned agent bin missing');

      const ctrlDir = socketDir('remi-pane-ctrl-', 'c.sock');
      lifecycle.addCleanup(() => fs.rmSync(ctrlDir, { recursive: true, force: true }));
      const daemonTmp = socketDir('remi-pane-tmp-', 's.sock');
      lifecycle.addCleanup(() => fs.rmSync(daemonTmp, { recursive: true, force: true }));
      const consumerSock = join(ctrlDir, 'c.sock');
      const daemonCtrlSock = join(ctrlDir, 'd.sock');
      const rawInputFile = join(directory, 'consumer-stdin.bin');
      const readyFile = join(directory, 'consumer-ready');
      const consumerPidFile = join(directory, 'consumer-pid');
      const marker = opts.consumerMarker ?? `PANE_READY_${randomUUID().slice(0, 8)}`;

      const consumerScript = join(directory, 'pane-consumer.ts');
      fs.writeFileSync(
        consumerScript,
        `import * as fs from 'node:fs';
import { createInterface } from 'node:readline';
if (!process.stdin.isTTY) throw new Error('Owned consumer requires real PTY');
fs.writeFileSync(${JSON.stringify(rawInputFile)}, '', { mode: 0o600 });
process.stdin.setRawMode(true);
process.stdin.on('data', (bytes) => fs.appendFileSync(${JSON.stringify(rawInputFile)}, bytes));
process.stdin.resume();
process.stdout.write('\\x1b[2J\\x1b[H' + ${JSON.stringify(marker)} + '\\x1b[6n');
${
  harness === 'codex'
    ? `const d = ${JSON.stringify(agents.codexDir)};
fs.writeFileSync(d + '/cwd', process.cwd(), { mode: 0o600 });
fs.writeFileSync(d + '/pid', String(process.pid), { mode: 0o600 });
fs.writeFileSync(d + '/argv.tmp', process.argv.slice(2).join('\\n') + '\\n', { mode: 0o600 });
fs.renameSync(d + '/argv.tmp', d + '/argv');`
    : ''
}
const sock = Bun.serve({
  unix: ${JSON.stringify(consumerSock)},
  async fetch(req) {
    if (req.method === 'POST') {
      const body = await req.json() as { text?: string };
      if (typeof body.text === 'string') process.stdout.write(body.text);
      return Response.json({ ok: true });
    }
    return new Response('ok');
  },
});
fs.writeFileSync(${JSON.stringify(consumerPidFile)}, String(process.pid), { mode: 0o600 });
fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready', { mode: 0o600 });
await new Promise<void>((resolve) => {
  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    sock.stop(true);
    try { process.stdin.destroy(); } catch {}
    resolve();
  };
  process.on('SIGTERM', done);
  process.on('SIGINT', done);
  process.on('SIGHUP', done);
  process.stdin.on('end', done);
  process.stdin.on('close', done);
});
process.exit(0);
`,
        { mode: 0o600 },
      );
      if (harness === 'claude' || harness === 'codex') {
        fs.writeFileSync(
          join(bin, harness),
          `#!/bin/sh\nexec '${process.execPath}' '${consumerScript}' "$@"\n`,
          {
            mode: 0o700,
          },
        );
      }

      let appServer: FakeAppServer | undefined;
      if (harness === 'codex') {
        appServer = FakeAppServer.start();
        appServer.onRequest('thread/items/list', () => ({ data: [], nextCursor: null }));
        lifecycle.addCleanup(() => appServer?.stop());
      }

      // Tiny preload strictly observes remote resize frames / fixes optional test sessionId / invokes real Pty.resize.
      const preloadPath = join(directory, 'child-preload.ts');
      const resizeWitnessPath = join(directory, 'resize-witness.json');
      fs.writeFileSync(
        resizeWitnessPath,
        JSON.stringify({ remoteResizes: 0, localResizes: 0, plainTerminals: 0 }),
        {
          mode: 0o600,
        },
      );
      fs.writeFileSync(
        preloadPath,
        `import * as fs from 'node:fs';
import { PTYSession } from ${JSON.stringify(resolve(import.meta.dir, '../../../../daemon/src/pty/pty-session.ts'))};
import { Connection } from ${JSON.stringify(resolve(import.meta.dir, '../../../../daemon/src/server/connection.ts'))};
import { SessionRegistry } from ${JSON.stringify(resolve(import.meta.dir, '../../../../daemon/src/session/session-registry.ts'))};
interface Witness { remoteResizes: number; localResizes: number; plainTerminals: number }
const witnessPath = ${JSON.stringify(resizeWitnessPath)};
const readWitness = () => JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as Witness;
const writeWitness = (v: Witness) => fs.writeFileSync(witnessPath, JSON.stringify(v), { mode: 0o600 });
${
  opts.fixedSessionId
    ? `const fixedId = ${JSON.stringify(opts.fixedSessionId)};
let usedFixed = false;
const origCreateId = SessionRegistry.prototype.createSessionId;
SessionRegistry.prototype.createSessionId = function(...args) {
  if (!usedFixed) { usedFixed = true; return fixedId as any; }
  return Reflect.apply(origCreateId, this, args);
};`
    : ''
}
const startedPtys: PTYSession[] = [];
const origStart = PTYSession.prototype.start;
PTYSession.prototype.start = function(...args) {
  startedPtys.push(this);
  return Reflect.apply(origStart, this, args);
};
// Whatever a plain connection brings of this family is counted, before the daemon refuses it.
const countPlain = (connection: Connection) => {
  if (connection.terminalRelayChild || connection.connectionListenerTransport === 'public-tls') return;
  const w = readWitness(); w.plainTerminals++; writeWitness(w);
};
const origHandleTerminal = Connection.prototype.handleTerminalViewFrame;
Connection.prototype.handleTerminalViewFrame = function(...args) {
  countPlain(this);
  return Reflect.apply(origHandleTerminal, this, args);
};
const origHandleMessage = Connection.prototype.handleMessage;
Connection.prototype.handleMessage = function(raw: string) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.type === 'terminal_resize') {
      const w = readWitness(); w.remoteResizes++; writeWitness(w);
    }
    if (parsed?.type?.startsWith?.('session_terminal_')) countPlain(this);
  } catch {}
  return Reflect.apply(origHandleMessage, this, [raw]);
};
Bun.serve({
  unix: ${JSON.stringify(daemonCtrlSock)},
  async fetch(req) {
    if (req.method === 'POST') {
      const body = await req.json() as { cols?: number; rows?: number };
      const target = startedPtys[startedPtys.length - 1];
      if (!target || typeof body.cols !== 'number' || typeof body.rows !== 'number') {
        return Response.json({ ok: false }, { status: 400 });
      }
      target.resize({ cols: body.cols, rows: body.rows });
      const w = readWitness(); w.localResizes++; writeWitness(w);
      return Response.json({ ok: true });
    }
    return new Response('ok');
  },
});
`,
        { mode: 0o600 },
      );

      const entryPath = resolve(import.meta.dir, '../../../../daemon/src/entry.ts');
      const writeConfig = (terminalView: boolean) => {
        const tlsBlock = useTls
          ? `[daemon.tls]\ncertificate_file="certs/server.pem"\nprivate_key_file="certs/server.key"\n`
          : '';
        fs.writeFileSync(
          join(home, 'config.toml'),
          `[daemon]\nbind=${JSON.stringify(bind)}\nbase_port=${rootPort}\n${tlsBlock}[daemon.panes]\nterminal_view=${terminalView}\n[network]\nmdns=false\nrelay=${!!worker}\n${worker ? `signaling_url=${JSON.stringify(worker.wsUrl)}\n` : ''}[telegram]\nenabled=false\n`,
        );
      };
      writeConfig(initialFlag);

      const daemonEnv = {
        ...agents.env,
        HOME: userHome,
        REMI_HOME: home,
        TMPDIR: daemonTmp,
        NODE_ENV: 'test',
        ...(appServer && { CODEX_HOME: appServer.codexHome }),
      };

      const hubLogs = { text: '' };
      const childLogs = { text: '' };
      const capture = async (stream: ReadableStream<Uint8Array> | null, sink: { text: string }) => {
        if (!stream) return;
        const dec = new TextDecoder();
        for await (const chunk of stream) sink.text += dec.decode(chunk, { stream: true });
        sink.text += dec.decode();
      };

      let hubProc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
      let childProc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
      const startHub = async () => {
        hubLogs.text = '';
        const hubArgs = [
          process.execPath,
          '--no-env-file',
          entryPath,
          'serve',
          '--no-mdns',
          ...(worker ? [] : ['--no-relay']),
          '--no-telegram',
          ...(useAuth ? [] : ['--no-auth']),
        ];
        hubProc = lifecycle.spawnTracked(() =>
          Bun.spawn(hubArgs, {
            cwd: work,
            env: daemonEnv,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
        );
        void capture(hubProc.stdout, hubLogs);
        void capture(hubProc.stderr, hubLogs);
        const statusFile = join(home, 'daemon-status.json');
        await until(() => {
          if (hubProc?.exitCode !== null)
            throw new Error(`Owned hub exited (${hubProc?.exitCode}): ${hubLogs.text}`);
          try {
            const parsed = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as { wsPort?: number };
            return parsed.wsPort === rootPort;
          } catch {
            return false;
          }
        }, 'hub status ready');
        if (worker) {
          await until(
            () => hubLogs.text.includes('Relay control admitted'),
            'hub admitted by the Worker',
            30000,
          );
        }
      };

      let codexThreadSeq = 1;
      let activeSessionId: string | null = null;
      let activeHarnessSessionId: string | null = null;
      let currentCodexThread: string | undefined;

      const emitCodexThread = async () => {
        if (!appServer) throw new Error('FakeAppServer absent');
        if (currentCodexThread) {
          appServer.emit(threadStatusFrame(currentCodexThread, { type: 'idle' }), {
            broadcast: true,
          });
        }
        const id = `01950000-0000-7000-8000-${(codexThreadSeq++).toString(16).padStart(12, '0')}`;
        appServer.emit(
          threadStartedFrame('tui', {
            id,
            cwd: fs.realpathSync(work),
            createdAtSec: Math.floor(Date.now() / 1000),
          }),
          { broadcast: true },
        );
        appServer.createRollout(id);
        await until(
          () => childLogs.text.includes(`attached to thread ${id.slice(-8)}`),
          'codex thread commit',
        );
        currentCodexThread = id;
        activeHarnessSessionId = id;
        return id;
      };

      const startChild = async () => {
        if (harness === 'none') return;
        fs.rmSync(readyFile, { force: true });
        fs.rmSync(consumerPidFile, { force: true });
        fs.rmSync(daemonCtrlSock, { force: true });
        fs.rmSync(consumerSock, { force: true });
        childPort = reserveHighPort(bind);
        const childArgs = [
          process.execPath,
          '--no-env-file',
          '--preload',
          preloadPath,
          entryPath,
          '--daemon',
          '--harness',
          harness,
          '--port',
          String(childPort),
          '--dir',
          work,
          '--no-mdns',
          '--no-relay',
          '--no-telegram',
          ...(useAuth ? [] : ['--no-auth']),
        ];
        childProc = lifecycle.spawnTracked(() =>
          Bun.spawn(childArgs, {
            cwd: work,
            env: daemonEnv,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
        );
        void capture(childProc.stdout, childLogs);
        void capture(childProc.stderr, childLogs);
        const childStatusFile = join(home, `status-${childPort}.json`);
        await until(
          () => {
            if (childProc?.exitCode !== null) {
              throw new Error(`Owned child exited (${childProc?.exitCode}): ${childLogs.text}`);
            }
            try {
              const readyConsumer = fs.existsSync(readyFile);
              const s = JSON.parse(fs.readFileSync(childStatusFile, 'utf8')) as {
                wsPort?: number;
                sessionId?: string;
                claudeSessionId?: string | null;
              };
              if (!readyConsumer || s.wsPort !== childPort || !s.sessionId) return false;
              if (harness === 'codex') {
                return !!appServer
                  ?.clientIds()
                  .some((id) =>
                    appServer?.framesFrom(id).some((f) => f['method'] === 'initialized'),
                  );
              }
              const registry = new SessionRegistryFile(join(home, 'live-sessions')).listLive();
              return registry.some((entry) => entry.wsPort === childPort);
            } catch {
              return false;
            }
          },
          'child daemon status and consumer ready',
          20000,
        );
        const s = JSON.parse(fs.readFileSync(childStatusFile, 'utf8')) as {
          sessionId: string;
          claudeSessionId?: string | null;
        };
        activeSessionId = s.sessionId;
        const storedBinding = new SessionBindingStore(
          new SessionStore(join(home, 'sessions.json')),
        ).get(s.sessionId as UUID);
        activeHarnessSessionId = storedBinding?.claudeSessionId ?? s.claudeSessionId ?? null;
        if (harness === 'codex' && opts.known !== false) {
          await emitCodexThread();
        }
        // Ensure live-sessions entry shows the current child before returning ready.
        await until(
          () =>
            new SessionRegistryFile(join(home, 'live-sessions'))
              .listLive()
              .some((e) => e.wsPort === childPort),
          'live-sessions registered',
        );
      };

      lifecycle.addCleanup(async () => {
        await lifecycle.stopTrackedSubprocesses();
      });

      await startHub();
      await startChild();

      const reservedCount = () => {
        const p = join(home, 'terminal-view', 'reservations.json');
        if (!fs.existsSync(p)) return 0;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { records?: { kind?: string }[] };
        return (parsed.records ?? []).filter((r) => r.kind === 'view').length;
      };

      const scanPersistedForMarkers = (markers: string[]) => {
        const leaks: string[] = [];
        const visit = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) visit(full);
            else if (entry.isFile() && !entry.name.endsWith('.bin')) {
              try {
                const text = fs.readFileSync(full, 'utf8');
                for (const m of markers) if (m && text.includes(m)) leaks.push(entry.name);
              } catch {}
            }
          }
        };
        visit(home);
        return leaks;
      };

      const emitText = (text: string) =>
        fetch('http://localhost/emit', {
          unix: consumerSock,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        } as never);
      let steadyOutput: ReturnType<typeof setInterval> | undefined;

      /** Where the session's own settings send this hook of Claude. */
      const claudeHook = (event: string): string => {
        const settings = JSON.parse(
          fs.readFileSync(join(work, '.claude', 'settings.local.json'), 'utf8'),
        ) as { hooks?: Record<string, { hooks?: { url?: string }[] }[]> };
        const url = settings.hooks?.[event]?.[0]?.hooks?.find((hook) => hook.url)?.url;
        if (!url) throw new Error(`Claude ${event} hook URL missing`);
        return url;
      };

      let heldNoResult: { decision: string; ms: number } | null = null;
      let pendingHeld: Promise<void> | null = null;

      out({
        kind: 'ready',
        rootPort,
        childPort,
        publicKey: unlocked.publicKeyRaw,
        sessionId: activeSessionId,
        harnessSessionId: activeHarnessSessionId,
        caPath: tlsBundle.caPath,
        marker,
        home,
        ...(worker && {
          relayURL: worker.wsUrl,
          machinePublicKey: relayV2.b64u(
            new Uint8Array(Buffer.from(unlocked.publicKeyRaw, 'base64')),
          ),
        }),
      });

      for await (const rawLine of lifecycle.lines) {
        if (!rawLine.trim()) continue;
        const req = JSON.parse(rawLine) as Record<string, unknown>;
        const cmd = req['cmd'];
        if (cmd === 'stop') {
          clearInterval(steadyOutput);
          break;
        }
        if (cmd === 'emit') {
          const text = String(req['text'] ?? '');
          const res = await emitText(text);
          out({ kind: 'emitted', ok: res.ok });
        } else if (cmd === 'emit_all_the_time') {
          // The agent writes without a pause, so that every read of the terminal is a new picture.
          clearInterval(steadyOutput);
          let line = 0;
          if (req['on'])
            steadyOutput = setInterval(
              () => void emitText(`\x1b[5;1HSTEADY_${++line}`).catch(() => {}),
              100,
            );
          out({ kind: 'steady', ok: true });
        } else if (cmd === 'resize_local') {
          const cols = Number(req['cols']);
          const rows = Number(req['rows']);
          const res = await fetch('http://localhost/resize', {
            unix: daemonCtrlSock,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cols, rows }),
          } as never);
          out({ kind: 'resized', ok: res.ok });
        } else if (cmd === 'commit_codex_thread') {
          const threadId = await emitCodexThread();
          out({ kind: 'codex_thread', harnessSessionId: threadId });
        } else if (cmd === 'hold_question') {
          heldNoResult = null;
          if (harness === 'claude') {
            const url = claudeHook('PermissionRequest');
            const startedAt = performance.now();
            pendingHeld = fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                hook_event_name: 'PermissionRequest',
                session_id: activeHarnessSessionId,
                tool_name: 'Bash',
                tool_input: { command: 'echo owned-held-no-check' },
                cwd: fs.realpathSync(work),
                transcript_path: '',
              }),
            }).then(async (res) => {
              const payload = (await res.json()) as {
                hookSpecificOutput?: { decision?: { behavior?: string } };
              };
              const elapsed = performance.now() - startedAt;
              heldNoResult = {
                decision: payload.hookSpecificOutput?.decision?.behavior ?? 'unknown',
                ms: Math.round(elapsed * 100) / 100,
              };
            });
            out({ kind: 'held_armed' });
          } else if (harness === 'codex' && appServer && currentCodexThread) {
            const startedAt = performance.now();
            const server = appServer;
            const requestId = server.request(
              commandApprovalRequest(currentCodexThread, 'echo owned-codex-held-no', {
                cwd: fs.realpathSync(work),
              }),
              currentCodexThread,
            );
            pendingHeld = (async () => {
              const deadline = performance.now() + 5000;
              let resolved: { result?: { decision?: string } } | undefined;
              while (performance.now() < deadline) {
                for (const clientId of server.clientIds()) {
                  const match = server.framesFrom(clientId).find((f) => f['id'] === requestId);
                  if (match) {
                    resolved = match as { result?: { decision?: string } };
                    break;
                  }
                }
                if (resolved) break;
                await Bun.sleep(5);
              }
              const elapsed = performance.now() - startedAt;
              heldNoResult = {
                decision: resolved?.result?.decision ?? 'missing',
                ms: Math.round(elapsed * 100) / 100,
              };
            })();
            out({ kind: 'held_armed' });
          } else {
            throw new Error('Cannot arm held question for current harness');
          }
        } else if (cmd === 'wait_held_no') {
          if (pendingHeld) await pendingHeld;
          out({ kind: 'held_result', ...(heldNoResult ?? { decision: 'none', ms: -1 }) });
        } else if (cmd === 'rotate_host_key') {
          await lifecycle.stopSubprocess(childProc);
          await lifecycle.stopSubprocess(hubProc);
          fs.rmSync(join(home, 'identity.json'), { force: true });
          await trust.generate();
          const nextUnlocked = await trust.unlock();
          await startHub();
          await startChild();
          out({ kind: 'rotated_host_key', publicKey: nextUnlocked.publicKeyRaw, childPort });
        } else if (cmd === 'restart_hub') {
          // The session's daemon lives on, as after an update of the hub.
          await lifecycle.stopSubprocess(hubProc);
          if (req['pauseMs']) await Bun.sleep(Number(req['pauseMs']));
          await startHub();
          out({ kind: 'restarted_hub' });
        } else if (cmd === 'stop_hub') {
          await lifecycle.stopSubprocess(hubProc);
          out({ kind: 'stopped_hub' });
        } else if (cmd === 'revoke') {
          trust.removeAuthorizedKey(grant.fingerprint);
          out({ kind: 'revoked' });
        } else if (cmd === 'idle') {
          // What Claude does when it waits for a message: its box takes a paste, and its turn ended.
          await fetch('http://localhost/emit', {
            unix: consumerSock,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '\x1b[?2004h' }),
          } as never);
          const res = await fetch(claudeHook('Stop'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              hook_event_name: 'Stop',
              session_id: activeHarnessSessionId,
              cwd: fs.realpathSync(work),
              transcript_path: '',
            }),
          });
          out({ kind: 'idle', ok: res.ok });
        } else if (cmd === 'typed') {
          out({ kind: 'typed', text: fs.readFileSync(rawInputFile, 'utf8') });
        } else if (cmd === 'restart_with_flag') {
          const nextFlag = Boolean(req['terminalView']);
          await lifecycle.stopSubprocess(childProc);
          await lifecycle.stopSubprocess(hubProc);
          await until(() => reservedCount() === 0, 'views retired before restart');
          writeConfig(nextFlag);
          await startHub();
          await startChild();
          out({
            kind: 'restarted',
            terminalView: nextFlag,
            rootPort,
            childPort,
            sessionId: activeSessionId,
          });
        } else if (cmd === 'stats') {
          const markers = Array.isArray(req['markers']) ? (req['markers'] as string[]) : [marker];
          const w = JSON.parse(fs.readFileSync(resizeWitnessPath, 'utf8')) as {
            remoteResizes: number;
            localResizes: number;
            plainTerminals: number;
          };
          const stdinBytes = fs.existsSync(rawInputFile) ? fs.statSync(rawInputFile).size : -1;
          out({
            kind: 'stats',
            stdinBytes,
            remoteResizes: w.remoteResizes,
            localResizes: w.localResizes,
            plainTerminals: w.plainTerminals,
            reservedViews: reservedCount(),
            leaks: scanPersistedForMarkers(markers),
          });
        } else {
          throw new Error(`Unknown command: ${String(cmd)}`);
        }
      }
    } else if (mode === 'decode-probe') {
      const trust = new IdentityStore(directory);
      await trust.generate();
      await trust.addAuthorizedKey(clientKey, 'owned-decode-probe');
      const unlocked = await trust.unlock();
      const otherStore = new IdentityStore(join(directory, 'other'));
      await otherStore.generate();
      await otherStore.addAuthorizedKey(clientKey, 'owned-decode-probe-other');
      const otherUnlocked = await otherStore.unlock();

      const sessionId = randomUUID();
      const probeRefusedExpiredOnce = false;
      const counters = {
        wssTerminals: 0,
        wssFiles: 0,
        wssUnqualifiedBytes: 0,
        wsTerminals: 0,
        wsFiles: 0,
        unsignedTerminals: 0,
        relayTerminals: 0,
        relayFiles: 0,
      };
      const sockets = new Map<
        string,
        { send(msg: ProtocolMessage | Record<string, unknown>): void; sendRaw(text: string): void }
      >();
      const roleByConnection = new WeakMap<
        Connection,
        'rootA' | 'rootB' | 'childA' | 'childB' | 'plain' | 'unsigned' | 'unsignedPlain'
      >();
      const origHandleMessage = Connection.prototype.handleMessage;
      const origHandleTerminal = Connection.prototype.handleTerminalViewFrame;
      const origHandleFile = Connection.prototype.handleFileDownloadFrame;
      const observeIncoming = (conn: Connection, raw: string | Uint8Array) => {
        const role = roleByConnection.get(conn);
        if (!role) return;
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        try {
          const obj = JSON.parse(text) as { type?: string };
          const t = String(obj.type ?? '');
          if (t.startsWith('session_terminal_')) {
            if (role === 'childA') counters.wssTerminals++;
            else if (role === 'plain') counters.wsTerminals++;
            else if (role === 'unsigned' || role === 'unsignedPlain') counters.unsignedTerminals++;
          } else if (t.startsWith('file_fetch_')) {
            if (role === 'childA') {
              counters.wssFiles++;
              counters.wssUnqualifiedBytes += Buffer.byteLength(text);
            } else if (role === 'plain') counters.wsFiles++;
          }
        } catch {}
      };
      Connection.prototype.handleMessage = function (raw: string) {
        observeIncoming(this, raw);
        return Reflect.apply(origHandleMessage, this, [raw]);
      };
      Connection.prototype.handleTerminalViewFrame = function (raw: string | Uint8Array) {
        observeIncoming(this, raw);
        return Reflect.apply(origHandleTerminal, this, [raw]);
      };
      Connection.prototype.handleFileDownloadFrame = function (raw: string | Uint8Array) {
        observeIncoming(this, raw);
        return Reflect.apply(origHandleFile, this, [raw]);
      };
      lifecycle.addCleanup(() => {
        Connection.prototype.handleMessage = origHandleMessage;
        Connection.prototype.handleTerminalViewFrame = origHandleTerminal;
        Connection.prototype.handleFileDownloadFrame = origHandleFile;
      });

      const makeServer = (
        role: 'rootA' | 'rootB' | 'childA' | 'childB' | 'plain' | 'unsigned' | 'unsignedPlain',
        signer: { store: IdentityStore; unlocked: typeof unlocked } | null,
        withTls: boolean,
        listedChildPort?: () => number,
      ) => {
        const instance: WebSocketServer = new WebSocketServer(
          {
            port: 0,
            host: '127.0.0.1',
            ...(withTls && { tls: tlsBundle.tls }),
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
              roleByConnection.set(connection, role);
              const rawWs = Reflect.get(connection, 'ws') as { send(text: string): void };
              sockets.set(role, {
                send: (msg) => connection.send(msg as ProtocolMessage),
                sendRaw: (text) => rawWs.send(text),
              });
              const isRoot = role === 'rootA' || role === 'rootB';
              connection.send(
                createHelloAck('owned-decode-probe', isRoot ? null : sessionId, {
                  ...(isRoot
                    ? {}
                    : {
                        attachState: 'attached',
                        binding: {
                          identity: { harness: 'claude', harnessSessionId: sessionId },
                          transcriptPath: null,
                        },
                      }),
                  capabilities: isRoot ? ['workspaces'] : ['workspaces', 'terminal_view'],
                }),
              );
            },
            onSessionListRequest(id, requestId) {
              if (role === 'rootA' || role === 'rootB') {
                const port = listedChildPort?.();
                instance.sendTo(id, createSessionListResponse([], requestId, port ? [port] : []));
                return;
              }
              const listed = {
                ...(
                  protocolFixture('session_list_response')['sessions'] as Record<string, unknown>[]
                )[0],
                sessionId,
                harness: 'claude',
                harnessSessionId: sessionId,
                claudeSessionId: sessionId,
                source: 'daemon',
                wsPort: undefined,
              };
              instance.sendTo(id, createSessionListResponse([listed as never], requestId));
            },
            onTerminalView(id, ingress) {
              // Do not close the connection when probes send valid or malformed terminal requests.
              void id;
              void ingress;
            },
            onFileDownload(id, ingress) {
              void id;
              void ingress;
            },
          },
        );
        lifecycle.addCleanup(() => instance.stop());
        return instance;
      };

      const childA = makeServer('childA', { store: trust, unlocked }, true);
      const childB = makeServer('childB', { store: otherStore, unlocked: otherUnlocked }, true);
      const rootA = makeServer('rootA', { store: trust, unlocked }, true, () => childA.port);
      const rootB = makeServer(
        'rootB',
        { store: otherStore, unlocked: otherUnlocked },
        true,
        () => childB.port,
      );
      const plain = makeServer('plain', { store: trust, unlocked }, false);
      const unsigned = makeServer('unsigned', null, true);
      const unsignedPlain = makeServer('unsignedPlain', null, false);
      await Promise.all([
        rootA.start(),
        rootB.start(),
        childA.start(),
        childB.start(),
        plain.start(),
        unsigned.start(),
        unsignedPlain.start(),
      ]);

      out({
        kind: 'ready',
        rootAPort: rootA.port,
        rootBPort: rootB.port,
        childAPort: childA.port,
        childBPort: childB.port,
        plainPort: plain.port,
        unsignedPort: unsigned.port,
        unsignedPlainPort: unsignedPlain.port,
        publicKey: unlocked.publicKeyRaw,
        otherKey: otherUnlocked.publicKeyRaw,
        sessionId,
        caPath: tlsBundle.caPath,
      });

      for await (const rawLine of lifecycle.lines) {
        if (!rawLine.trim()) continue;
        const req = JSON.parse(rawLine) as Record<string, unknown>;
        const cmd = req['cmd'];
        if (cmd === 'stop') break;
        if (cmd === 'send_inbound') {
          const target = String(req['target'] ?? 'childA');
          const sock = sockets.get(target);
          if (!sock) throw new Error(`Target socket ${target} not connected`);
          if (typeof req['raw'] === 'string') {
            sock.sendRaw(req['raw']);
          } else {
            sock.send(req['frame'] as Record<string, unknown>);
          }
          out({ kind: 'sent_inbound' });
        } else if (cmd === 'stats') {
          out({ kind: 'stats', ...counters, probeRefusedExpiredOnce });
        }
      }
    } else if (mode === 'short-ttl') {
      // Real shipping TerminalViewService + WebSocketAdapter + CaptureHost + PTY with view expiry advance trigger.
      const trust = new IdentityStore(home);
      await trust.generate();
      await trust.addAuthorizedKey(clientKey, 'owned-short-ttl');
      const unlocked = await trust.unlock();
      const sessionId = randomUUID() as UUID;
      const harnessSessionId = randomUUID();
      const registry = new SessionRegistry();
      const bindings = new SessionBindingStore(new SessionStore(join(home, 'sessions.json')));
      const capture = new TerminalCaptureHost(home);
      const runtimeObj = {};

      const pty = new PTYSession(
        {
          command: process.execPath,
          args: [
            '-e',
            'process.stdout.write("\\x1b[2J\\x1b[HSHORT_TTL_SCREEN");setInterval(()=>{},1000)',
          ],
          cwd: work,
          env: { HOME: userHome, PATH: '/usr/bin:/bin', TMPDIR: directory },
          size: { cols: 80, rows: 24 },
        },
        {},
      );
      lifecycle.addCleanup(async () => {
        await pty.close(2000);
      });
      await capture.prepare(sessionId, pty);
      await pty.start();
      await until(() => {
        const frame = capture.contextFor(sessionId)?.borrow();
        if (!frame) return false;
        const ok = frame.snapshot.lines[0]?.includes('SHORT_TTL_SCREEN') ?? false;
        frame.release();
        return ok;
      }, 'short-ttl capture ready');

      const messageApi = new MessageAPI({ sessionId });
      registry.registerSession(sessionId, work, pty, messageApi, true);
      bindings.preAssign({
        remiSessionId: sessionId,
        harness: 'claude',
        claudeSessionId: harnessSessionId,
        projectPath: work,
        port: 1,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        exitedAt: null,
        exitCode: null,
      });
      lifecycle.addCleanup(() => {
        void capture.closeAll();
      });

      const boundIdentity = bindings.getIdentity(sessionId);
      if (boundIdentity?.harnessSessionId !== harnessSessionId)
        throw new Error('Missing short-TTL session binding');
      let service: TerminalViewService | undefined;
      const adapter = new WebSocketAdapter(
        {
          port: 0,
          host: '127.0.0.1',
          tls: tlsBundle.tls,
          authenticator: new Authenticator({ identity: unlocked, identityStore: trust }),
        },
        {
          onConnect(id) {
            registry.attachConnection(sessionId, id);
            const server = Reflect.get(adapter, 'server') as WebSocketServer;
            server.sendTo(
              id,
              createHelloAck('owned-short-ttl', sessionId, {
                binding: { identity: boundIdentity, transcriptPath: null },
                attachState: 'attached',
                capabilities: ['workspaces', 'terminal_view'],
              }),
            );
          },
          onDisconnect(id) {
            registry.detachConnection(id);
            service?.forgetConnection(id);
          },
          onSessionListRequest(id, requestId) {
            const listed = {
              ...(
                protocolFixture('session_list_response')['sessions'] as Record<string, unknown>[]
              )[0],
              sessionId,
              harness: 'claude',
              harnessSessionId,
              claudeSessionId: harnessSessionId,
              source: 'daemon',
              wsPort: undefined,
            };
            const server = Reflect.get(adapter, 'server') as WebSocketServer;
            server.sendTo(id, createSessionListResponse([listed as never], requestId));
          },
          onTerminalView(id, ingress) {
            service?.handle(id, ingress);
          },
        },
      );
      service = new TerminalViewService({
        enabled: () => true,
        identityStore: trust,
        sessions: registry,
        bindings,
        capture,
        directAdapter: () => adapter,
        runtimeFor: (id) => (id === sessionId ? runtimeObj : undefined),
      });
      lifecycle.addCleanup(() => {
        service?.close();
      });
      lifecycle.addCleanup(() => adapter.stop());
      await adapter.start();
      const port = (Reflect.get(adapter, 'server') as WebSocketServer).port;
      const shortTtlRoot = new WebSocketServer(
        {
          port: 0,
          host: '127.0.0.1',
          tls: tlsBundle.tls,
          connection: {
            authenticator: new Authenticator({ identity: unlocked, identityStore: trust }),
            skipHelloAck: true,
          },
        },
        {
          onClientConnect(connection) {
            connection.send(
              createHelloAck('owned-short-ttl', null, {
                capabilities: ['workspaces'],
              }),
            );
          },
          onSessionListRequest(id, requestId) {
            shortTtlRoot.sendTo(id, createSessionListResponse([], requestId, [port]));
          },
        },
      );
      lifecycle.addCleanup(() => shortTtlRoot.stop());
      await shortTtlRoot.start();

      out({
        kind: 'ready',
        rootPort: shortTtlRoot.port,
        childPort: port,
        publicKey: unlocked.publicKeyRaw,
        sessionId,
        harnessSessionId,
        caPath: tlsBundle.caPath,
      });

      for await (const rawLine of lifecycle.lines) {
        if (!rawLine.trim()) continue;
        const req = JSON.parse(rawLine) as Record<string, unknown>;
        const cmd = req['cmd'];
        if (cmd === 'stop') break;
        if (cmd === 'expire_now' && service) {
          const recs = Reflect.get(service, 'records') as Map<
            object,
            { until: number; expiresAt: string; state: string; reason: string }
          >;
          let expiredCount = 0;
          for (const rec of Array.from(recs.values())) {
            if (rec.state === 'open') {
              // Put the view in its expired receipt state with a generous test-only retention window
              // so `maintain()` does not retire the receipt before the client's 1s `readInterval`
              // read arrives on a loaded CI runner.
              rec.state = 'receipt';
              rec.reason = 'expired';
              rec.until = performance.now() + 15_000;
              rec.expiresAt = new Date(Date.now() - 1000).toISOString();
              expiredCount++;
            }
          }
          out({ kind: 'expired_now', count: expiredCount });
        }
      }
    } else if (mode === 'old-hub') {
      const trust = new IdentityStore(directory);
      await trust.generate();
      await trust.addAuthorizedKey(clientKey, 'owned-old-hub');
      const unlocked = await trust.unlock();
      const sessionId = randomUUID();
      const wss = new WebSocketServer(
        {
          port: 0,
          host: '127.0.0.1',
          tls: tlsBundle.tls,
          connection: {
            authenticator: new Authenticator({ identity: unlocked, identityStore: trust }),
            skipHelloAck: true,
          },
        },
        {
          onClientConnect(connection) {
            if (opts.oldLegacy) {
              const legacy = protocolFixture('hello_ack_legacy');
              connection.send({
                ...legacy,
                id: randomUUID(),
                timestamp: new Date().toISOString(),
                sessionId,
                claudeSessionId: sessionId,
                harnessSessionId: sessionId,
              } as unknown as ProtocolMessage);
            } else {
              connection.send(
                createHelloAck('0.8.0', sessionId, {
                  binding: {
                    identity: { harness: 'claude', harnessSessionId: sessionId },
                    transcriptPath: null,
                  },
                  attachState: 'attached',
                  capabilities: ['workspaces'],
                }),
              );
            }
          },
          onSessionListRequest(id, requestId) {
            const listed = {
              ...(
                protocolFixture('session_list_response')['sessions'] as Record<string, unknown>[]
              )[0],
              sessionId,
              harness: 'claude',
              harnessSessionId: sessionId,
              claudeSessionId: sessionId,
              source: 'daemon',
            };
            wss.sendTo(id, createSessionListResponse([listed as never], requestId));
          },
        },
      );
      lifecycle.addCleanup(() => wss.stop());
      await wss.start();
      out({
        kind: 'ready',
        rootPort: wss.port,
        publicKey: unlocked.publicKeyRaw,
        sessionId,
        harnessSessionId: sessionId,
        caPath: tlsBundle.caPath,
      });
      for await (const rawLine of lifecycle.lines) {
        if (rawLine.trim() === 'stop' || rawLine.includes('"stop"')) break;
      }
    } else if (mode === 'relay') {
      // Real Cloudflare Worker harness + shipping HubRelay + live session with terminal_view = true configured.
      const worker = await startRelayWorker();
      lifecycle.addCleanup(() => Promise.race([worker.stop(), Bun.sleep(10000)]));
      const trust = new IdentityStore(home);
      await trust.generate();
      await trust.addAuthorizedKey(clientKey, 'owned-relay-client');
      await new RelayDeviceStore(home, trust).add(clientKey, 'owned-relay-client');
      const identity = await trust.unlock();
      const sessionId = randomUUID();
      const { HubRelay } = await import('../../../../daemon/src/remote/hub-relay');
      const { noProfilesRelayPolicy } = await import(
        '../../../../daemon/tests/helpers/no-profiles-policy'
      );
      let admissions = 0;
      const counters = { relayTerminals: 0, relayFiles: 0, relayInputs: 0 };
      const relay = new HubRelay(
        {
          relayUrl: worker.wsUrl,
          identity,
          trust,
          dir: home,
          registry: new SessionRegistryFile(join(home, 'live-sessions')),
          remotePolicy: noProfilesRelayPolicy(home),
          log: (m) => {
            if (m === 'Relay control admitted') admissions++;
            if (m.includes('RELAY_TERMINAL_VIEW_UNAVAILABLE')) counters.relayTerminals++;
          },
        },
        {
          onConnect: (id) => {
            relay.sendRaw(
              id,
              createHelloAck('owned-relay-terminal-test', sessionId, {
                harness: 'claude',
                harnessSessionId: sessionId,
                capabilities: ['workspaces'],
              }),
            );
          },
          onSessionListRequest: (id, requestId) => {
            const listed = {
              ...(
                protocolFixture('session_list_response')['sessions'] as Record<string, unknown>[]
              )[0],
              sessionId,
              harness: 'claude',
              harnessSessionId: sessionId,
              claudeSessionId: sessionId,
              source: 'daemon',
            };
            relay.sendRaw(id, createSessionListResponse([listed as never], requestId));
          },
        },
      );
      const observable = relay as unknown as {
        route(peer: unknown, message: ProtocolMessage & { type: string }): Promise<void>;
      };
      const origRoute = observable.route.bind(relay);
      observable.route = async (peer, message) => {
        if (message.type.startsWith('session_terminal_')) counters.relayTerminals++;
        if (message.type.startsWith('file_fetch_')) counters.relayFiles++;
        if (message.type === 'user_input') counters.relayInputs++;
        await origRoute(peer, message);
      };
      lifecycle.addCleanup(() => relay.stop());
      await relay.start();
      await until(() => admissions > 0, 'relay control admitted');
      out({
        kind: 'ready',
        relayURL: worker.wsUrl,
        machinePublicKey: relayV2.b64u(
          new Uint8Array(Buffer.from(identity.publicKeyRaw, 'base64')),
        ),
        sessionId,
      });
      for await (const rawLine of lifecycle.lines) {
        if (!rawLine.trim()) continue;
        const req = JSON.parse(rawLine) as Record<string, unknown>;
        if (req['cmd'] === 'stop') break;
        if (req['cmd'] === 'stats') out({ kind: 'stats', ...counters });
      }
    } else {
      throw new Error(`Unknown fixture mode: ${mode}`);
    }
  } finally {
    await lifecycle.cleanup();
    lifecycle.markNormalExit();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
