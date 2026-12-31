/** Shipping CLI capture/service composition over signed direct WSS and loopback WS. */
import { expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type HelloAckMessage,
  type TerminalViewRequest,
  createAuthResponse,
  createHello,
  createIdentity,
  createPing,
  decodeTerminalViewFrame,
  encodeTerminalViewFrame,
  fromBase64,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { AdapterRegistry } from '../../src/adapters/adapter-registry.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { createReadinessPublisher } from '../../src/cli/session-launcher.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { isTailscaleAddress } from '../../src/server/peer-helpers.ts';
import { until } from '../helpers/browser-link-service-fixture.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';
import { fileDownloadCliFixture } from '../helpers/file-download-cli-fixture.ts';
import { terminalServiceFixture } from '../helpers/terminal-service-fixture.ts';

function readReservedViews(home: string): unknown[] {
  const ledger = join(home, 'terminal-view', 'reservations.json');
  if (!fs.existsSync(ledger)) return [];
  const parsed = JSON.parse(fs.readFileSync(ledger, 'utf8')) as {
    records?: { kind?: string }[];
  };
  return (parsed.records ?? []).filter((row) => row.kind === 'view');
}

function createCapturePreload(directory: string, marker: string) {
  const preload = join(directory, 'observe.ts');
  const prepared = join(directory, 'prepared');
  const receipt = join(directory, 'frame');
  const retired = join(directory, 'retired');
  fs.writeFileSync(
    preload,
    `import * as fs from 'node:fs';
import {TerminalCaptureHost} from ${JSON.stringify(resolve(import.meta.dir, '../../src/terminal/capture-host.ts'))};
import {encodeTerminalViewFrame} from ${JSON.stringify(resolve(import.meta.dir, '../../../shared/src/terminal-view.ts'))};
const original=TerminalCaptureHost.prototype.prepare;
const retire=TerminalCaptureHost.prototype.retireSession;
TerminalCaptureHost.prototype.prepare=async function(...args){
 const result=await Reflect.apply(original,this,args);
 const id=args[0];
 fs.writeFileSync(${JSON.stringify(`${prepared}.next`)},JSON.stringify({id,disabled:args[2]?.disabled===true,prepared:result,unavailable:this.contextFor(id)===null}),{mode:0o600});
 fs.renameSync(${JSON.stringify(`${prepared}.next`)},${JSON.stringify(prepared)});
 if(result){const timer=setInterval(()=>{
  const frame=this.contextFor(id)?.borrow();if(!frame)return;
  try{if(frame.snapshot.lines[0]!==${JSON.stringify(marker)})return;
   const wire=encodeTerminalViewFrame({type:'session_terminal_snapshot',id:crypto.randomUUID(),timestamp:new Date().toISOString(),sessionId:id,requestId:crypto.randomUUID(),viewId:'AAAAAAAAAAAAAAAAAAAAAA',revision:frame.revision,...frame.snapshot});
   fs.writeFileSync(${JSON.stringify(`${receipt}.next`)},wire,{mode:0o600});fs.renameSync(${JSON.stringify(`${receipt}.next`)},${JSON.stringify(receipt)});clearInterval(timer);
  }finally{frame.release()}
 },5);timer.unref()}
 return result;
};
TerminalCaptureHost.prototype.retireSession=function(id){Reflect.apply(retire,this,[id]);fs.writeFileSync(${JSON.stringify(retired)},JSON.stringify({id,unavailable:this.contextFor(id)===null}),{mode:0o600})};
`,
    { mode: 0o600 },
  );
  return { preload, prepared, receipt, retired };
}

test.each(['claude', 'codex'] as const)(
  'default-off [daemon.panes].terminal_view keeps %s unadvertised and refuses open/read while chat stays alive',
  async (harness) => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'remi-capture-cli-off-'));
    const marker = `capture-off-${randomBytes(8).toString('hex')}`;
    const { preload, prepared, receipt, retired } = createCapturePreload(directory, marker);
    let f: Awaited<ReturnType<typeof fileDownloadCliFixture>> | undefined;
    const failures: unknown[] = [];
    try {
      f = await fileDownloadCliFixture({
        harness,
        consumerOutput: `\x1b[2J\x1b[H${marker}\x1b[6n`,
        command: [
          process.execPath,
          '--no-env-file',
          '--preload',
          preload,
          resolve(import.meta.dir, '../../src/entry.ts'),
        ],
      });
      await until(() => fs.existsSync(prepared), 'actual CLI launch capture preparation');
      const prep = JSON.parse(fs.readFileSync(prepared, 'utf8')) as {
        id: string;
        disabled: boolean;
        prepared: boolean;
        unavailable: boolean;
      };
      expect(prep.disabled).toBe(true);
      expect(prep.prepared).toBe(false);
      expect(prep.unavailable).toBe(true);
      expect(fs.existsSync(receipt)).toBe(false);
      expect(fs.existsSync(join(f.files.home, 'terminal-view'))).toBe(false);
      const peer = await f.peer();
      expect(peer.hello().sessionId).toBe(prep.id);
      expect(peer.hello().capabilities).not.toContain('terminal_view');
      expect(peer.hello().capabilities).not.toContain('terminal_view_styled');
      expect(peer.hello().capabilities).not.toContain('terminal_view_history');
      expect(peer.hello().capabilities).not.toContain('terminal_input');
      expect(peer.hello().terminalUnavailable).toBe('off');
      const requestIds: string[] = [];
      const submit = (request: TerminalViewRequest) => {
        requestIds.push(request.id);
        peer.ws.send(encodeTerminalViewFrame(request));
      };
      submit({
        type: 'session_terminal_open',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: prep.id,
        binding: {
          harness,
          harnessSessionId: peer.hello().harnessSessionId ?? 'owned-unavailable-binding',
        },
      });
      submit({
        type: 'session_terminal_read',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: prep.id,
        viewId: 'AAAAAAAAAAAAAAAAAAAAAA',
        afterRevision: null,
      });
      const ping = createPing();
      peer.ws.send(serialize(ping));
      await until(
        () =>
          peer.received.some((message) => message.type === 'pong' && message.pingId === ping.id),
        'actual CLI remains available when terminal_view flag is off',
      );
      await Bun.sleep(60);
      expect(peer.ws.readyState).toBe(WebSocket.OPEN);
      expect(peer.terminalFrames).toEqual([]);
      expect(peer.received.some((message) => message.type.startsWith('session_terminal_'))).toBe(
        false,
      );
      expect(
        peer.received.some(
          (message) => message.type === 'ack' && requestIds.includes(message.ack.messageId),
        ),
      ).toBe(false);
      expect(fs.existsSync(receipt)).toBe(false);
      expect(fs.existsSync(join(f.files.home, 'terminal-view'))).toBe(false);
      expect(readReservedViews(f.files.home)).toHaveLength(0);
    } catch (error) {
      failures.push(error);
    }
    try {
      const closed = await f?.close();
      if (closed) {
        expect(closed.consumerReaped && closed.daemonReaped && closed.stdinMeasured).toBe(true);
        expect(closed.stdin.byteLength).toBe(0);
        const result = JSON.parse(fs.readFileSync(retired, 'utf8')) as { unavailable: boolean };
        expect(result.unavailable).toBe(true);
      }
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) {
      console.error('Owned default-off CLI capture evidence retained', directory);
      if (failures.length === 1) throw failures[0];
      throw new AggregateError(failures, 'Owned default-off CLI capture test failed');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  },
  30000,
);

const tailscaleIPv4 = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && isTailscaleAddress(entry.address))?.address;
test.each([
  { harness: 'claude', route: 'WSS', tls: true },
  { harness: 'codex', route: 'WSS', tls: true },
  { harness: 'claude', route: 'loopback WS', tls: false },
  { harness: 'codex', route: 'loopback WS', tls: false },
  ...(tailscaleIPv4
    ? [{ harness: 'codex', route: 'Tailscale IPv4 WS', tls: false, bind: tailscaleIPv4 } as const]
    : []),
] as const)(
  'enabled Terminal view qualifies signed $route $harness open, read, unchanged and close',
  async (entry) => {
    const { harness, tls } = entry;
    const directory = fs.mkdtempSync(join(tmpdir(), 'remi-capture-cli-on-'));
    const marker = `capture-on-${randomBytes(8).toString('hex')}`;
    const { preload, receipt, retired } = createCapturePreload(directory, marker);
    let f: Awaited<ReturnType<typeof fileDownloadCliFixture>> | undefined;
    const failures: unknown[] = [];
    try {
      f = await fileDownloadCliFixture({
        harness,
        tls,
        ...('bind' in entry && { bind: entry.bind }),
        known: harness === 'claude',
        panes: { terminalView: true },
        consumerOutput: `\x1b[2J\x1b[H${marker}\x1b[6n`,
        command: [
          process.execPath,
          '--no-env-file',
          '--preload',
          preload,
          resolve(import.meta.dir, '../../src/entry.ts'),
        ],
      });
      await until(() => fs.existsSync(receipt), 'actual CLI launch capture receipt');
      const frame = decodeTerminalViewFrame(fs.readFileSync(receipt, 'utf8'));
      expect(frame?.type).toBe('session_terminal_snapshot');
      if (frame?.type !== 'session_terminal_snapshot')
        throw new Error('Owned strict capture frame absent');
      expect(frame.lines[0]).toBe(marker);
      expect([frame.columns, frame.rows]).toEqual([120, 40]);
      expect(frame.cursor).toEqual({ row: 0, column: marker.length });

      const peer = await f.peer();
      expect(peer.hello().sessionId).toBe(frame.sessionId);

      let bindingId = peer.hello().harnessSessionId;
      if (harness === 'codex') {
        expect(bindingId).toBeNull();
        expect(peer.hello().capabilities).not.toContain('terminal_view');
        expect(peer.hello().capabilities).not.toContain('terminal_input');
        const prematureId = randomUUID();
        peer.ws.send(
          encodeTerminalViewFrame({
            type: 'session_terminal_open',
            id: prematureId,
            timestamp: new Date().toISOString(),
            sessionId: frame.sessionId,
            binding: { harness: 'codex', harnessSessionId: randomUUID() },
          }),
        );
        const ping = createPing();
        peer.ws.send(serialize(ping));
        await until(
          () => peer.received.some((m) => m.type === 'pong' && m.pingId === ping.id),
          'premature Codex ping stays alive',
        );
        expect(peer.terminalFrames).toEqual([]);
        bindingId = await f.learnCodexIdentity();
        await until(
          () => peer.hello().capabilities?.includes('terminal_view') === true,
          'Codex thread commit pushes terminal_view readiness hello_ack',
          15000,
        );
        expect(peer.hello().harnessSessionId).toBe(bindingId);
      }

      if (!bindingId) throw new Error('Expected committed harnessSessionId');
      expect(peer.hello().capabilities).toContain('terminal_view');
      expect(peer.hello().capabilities).toContain('terminal_input');
      if (!tls) {
        expect(peer.hello().capabilities).not.toContain('file_download');
        expect(peer.hello().capabilities).not.toContain('browser_links');
      }

      const requestIds: string[] = [];
      const submit = (request: TerminalViewRequest) => {
        requestIds.push(request.id);
        peer.ws.send(encodeTerminalViewFrame(request));
      };
      const openId = randomUUID();
      submit({
        type: 'session_terminal_open',
        id: openId,
        timestamp: new Date().toISOString(),
        sessionId: frame.sessionId,
        binding: { harness, harnessSessionId: bindingId },
      });
      await until(
        () =>
          peer.terminalFrames.some(
            (message) => message.type === 'session_terminal_opened' && message.requestId === openId,
          ),
        'actual CLI signed terminal Open',
      );
      const opened = peer.terminalFrames.find(
        (message) => message.type === 'session_terminal_opened' && message.requestId === openId,
      );
      if (opened?.type !== 'session_terminal_opened') throw new Error('Owned CLI view absent');

      const readId = randomUUID();
      submit({
        type: 'session_terminal_read',
        id: readId,
        timestamp: new Date().toISOString(),
        sessionId: frame.sessionId,
        viewId: opened.viewId,
        afterRevision: null,
      });
      await until(
        () =>
          peer.terminalFrames.some(
            (message) =>
              message.type === 'session_terminal_snapshot' && message.requestId === readId,
          ),
        'actual CLI signed terminal snapshot',
      );
      const snapshot = peer.terminalFrames.find(
        (message) => message.type === 'session_terminal_snapshot' && message.requestId === readId,
      );
      if (snapshot?.type !== 'session_terminal_snapshot')
        throw new Error('Owned CLI snapshot absent');
      expect(snapshot.lines[0]).toBe(marker);

      const busyReadId = randomUUID();
      submit({
        type: 'session_terminal_read',
        id: busyReadId,
        timestamp: new Date().toISOString(),
        sessionId: frame.sessionId,
        viewId: opened.viewId,
        afterRevision: snapshot.revision,
      });
      await until(
        () =>
          peer.terminalFrames.some(
            (message) =>
              message.type === 'session_terminal_refused' && message.requestId === busyReadId,
          ),
        '500ms floor enforces busy refusal',
      );

      await Bun.sleep(510);
      const unchangedId = randomUUID();
      submit({
        type: 'session_terminal_read',
        id: unchangedId,
        timestamp: new Date().toISOString(),
        sessionId: frame.sessionId,
        viewId: opened.viewId,
        afterRevision: snapshot.revision,
      });
      await until(
        () =>
          peer.terminalFrames.some(
            (message) =>
              message.type === 'session_terminal_unchanged' && message.requestId === unchangedId,
          ),
        'actual CLI unchanged read',
      );

      const closeId = randomUUID();
      submit({
        type: 'session_terminal_close',
        id: closeId,
        timestamp: new Date().toISOString(),
        sessionId: frame.sessionId,
        viewId: opened.viewId,
      });
      await until(
        () =>
          peer.terminalFrames.some(
            (message) =>
              message.type === 'session_terminal_closed' && message.requestId === closeId,
          ),
        'actual CLI signed terminal Close',
      );
      expect(
        peer.received.some(
          (message) => message.type === 'ack' && requestIds.includes(message.ack.messageId),
        ),
      ).toBe(false);
    } catch (error) {
      failures.push(error);
    }
    try {
      const closed = await f?.close();
      if (closed) {
        expect(closed.consumerReaped && closed.daemonReaped && closed.stdinMeasured).toBe(true);
        expect(closed.stdin.byteLength).toBe(0);
        const result = JSON.parse(fs.readFileSync(retired, 'utf8')) as { unavailable: boolean };
        expect(result.unavailable).toBe(true);
      }
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) {
      console.error('Owned enabled CLI capture evidence retained', directory);
      if (failures.length === 1) throw failures[0];
      throw new AggregateError(failures, 'Owned enabled CLI capture failed');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  },
  30000,
);

async function withDirectTlsDaemon(
  extraArgs: readonly string[],
  body: (ctx: {
    files: ReturnType<typeof directTlsFixture>;
    boot: (terminalView: boolean) => Promise<Bun.Subprocess>;
    connectPeer: (options?: { auth?: boolean }) => Promise<{
      ws: WebSocket;
      received: Record<string, unknown>[];
      ack: HelloAckMessage;
    }>;
    stopDaemon: (proc: Bun.Subprocess) => Promise<void>;
  }) => Promise<void>,
) {
  const files = directTlsFixture();
  const agents = installFakeAgents(files.userHome, { claude: true });
  const env = { ...files.env, ...agents.env };
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = reservation.port as number;
  reservation.stop(true);
  const entry = resolve(import.meta.dir, '../../src/entry.ts');
  const trust = new IdentityStore(files.home);
  await trust.generate();
  const clientIdentity = await createIdentity();
  await trust.addAuthorizedKey(clientIdentity.publicKey, 'cli-panes-test');
  const unlocked = await unlockIdentity(clientIdentity);
  const sockets: WebSocket[] = [];
  let proc: Bun.Subprocess | undefined;

  async function boot(terminalView: boolean) {
    const config = `${files.config}\n[daemon.panes]\nterminal_view = ${terminalView}\n`;
    fs.writeFileSync(files.configPath, config);
    const p = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        entry,
        '--daemon',
        '--port',
        String(port),
        '--dir',
        files.work,
        '--no-mdns',
        '--no-relay',
        '--no-telegram',
        ...extraArgs,
      ],
      { cwd: files.work, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    proc = p;
    const statusPath = join(files.home, `status-${port}.json`);
    await until(() => {
      if (p.exitCode !== null) throw new Error(`Daemon exited early (${p.exitCode})`);
      try {
        const s = JSON.parse(fs.readFileSync(statusPath, 'utf8')) as {
          wsPort?: number;
          sessionId?: string;
        };
        return s.wsPort === port && typeof s.sessionId === 'string';
      } catch {
        return false;
      }
    }, `daemon boot terminal_view=${terminalView}`);
    return p;
  }

  async function connectPeer(options: { auth?: boolean } = {}) {
    const auth = options.auth ?? true;
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { tls: { ca: files.ca } } as never);
    sockets.push(ws);
    const received: Record<string, unknown>[] = [];
    ws.onopen = () => {
      if (!auth) ws.send(serialize(createHello(crypto.randomUUID(), 'no-auth-peer')));
    };
    ws.onmessage = async (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      received.push(msg);
      if (auth && msg['type'] === 'auth_challenge') {
        ws.send(
          serialize(
            createAuthResponse(
              unlocked.publicKeyRaw,
              await sign(unlocked.privateKey, fromBase64(String(msg['challenge']))),
              unlocked.fingerprint,
            ),
          ),
        );
      } else if (auth && msg['type'] === 'auth_result' && msg['success']) {
        ws.send(serialize(createHello(crypto.randomUUID(), 'cli-panes-peer')));
      }
    };
    await until(() => received.some((m) => m['type'] === 'hello_ack'), 'peer hello_ack', 15000);
    const ack = received.find((m) => m['type'] === 'hello_ack') as unknown as HelloAckMessage;
    return { ws, received, ack };
  }

  async function stopDaemon(p: Bun.Subprocess) {
    p.kill('SIGTERM');
    await Promise.race([p.exited, Bun.sleep(5000)]);
    if (p.exitCode === null) p.kill('SIGKILL');
    await p.exited;
  }

  try {
    await body({ files, boot, connectPeer, stopDaemon });
  } finally {
    for (const ws of sockets) ws.close();
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([proc.exited, Bun.sleep(3000)]);
    }
    files.cleanup();
  }
}

test('disabling [daemon.panes].terminal_view and restarting withdraws Hello capability and retires views cleanly (CP4)', async () => {
  await withDirectTlsDaemon([], async ({ files, boot, connectPeer, stopDaemon }) => {
    const p1 = await boot(true);
    const peer1 = await connectPeer();
    expect(peer1.ack.capabilities).toContain('terminal_view');
    expect(peer1.ack.capabilities).toContain('terminal_input');
    const sessionId = peer1.ack.sessionId as string;
    const harnessSessionId = peer1.ack.harnessSessionId as string;
    const openId = randomUUID();
    peer1.ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: openId,
        timestamp: new Date().toISOString(),
        sessionId,
        binding: { harness: 'claude', harnessSessionId },
      }),
    );
    await until(
      () =>
        peer1.received.some(
          (m) => m['type'] === 'session_terminal_opened' && m['requestId'] === openId,
        ),
      'cp4 enabled open',
    );
    const opened = peer1.received.find(
      (m) => m['type'] === 'session_terminal_opened' && m['requestId'] === openId,
    ) as { viewId: string };
    const oldViewId = opened.viewId;
    peer1.ws.close();
    await stopDaemon(p1);
    await until(() => readReservedViews(files.home).length === 0, 'views retired across restart');

    const p2 = await boot(false);
    const peer2 = await connectPeer();
    expect(peer2.ack.capabilities).not.toContain('terminal_view');
    expect(peer2.ack.capabilities).not.toContain('terminal_input');
    peer2.ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_read',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: peer2.ack.sessionId as string,
        viewId: oldViewId,
        afterRevision: null,
      }),
    );
    peer2.ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: peer2.ack.sessionId as string,
        binding: {
          harness: 'claude',
          harnessSessionId: peer2.ack.harnessSessionId as string,
        },
      }),
    );
    const ping = createPing();
    peer2.ws.send(serialize(ping));
    await until(
      () => peer2.received.some((m) => m['type'] === 'pong' && m['pingId'] === ping.id),
      'cp4 disabled ping stays responsive',
    );
    await Bun.sleep(60);
    expect(peer2.received.some((m) => String(m['type']).startsWith('session_terminal_'))).toBe(
      false,
    );
    expect(readReservedViews(files.home)).toHaveLength(0);
    peer2.ws.close();
    await stopDaemon(p2);
  });
}, 45000);

test.each([false, true] as const)(
  'SIGUSR1 config reload leaves startup [daemon.panes].terminal_view=%s unchanged mid-run',
  async (initialFlag) => {
    await withDirectTlsDaemon([], async ({ files, boot, connectPeer, stopDaemon }) => {
      const p = await boot(initialFlag);
      const peer1 = await connectPeer();
      expect(Boolean(peer1.ack.capabilities?.includes('terminal_view'))).toBe(initialFlag);

      // Flip config on disk and trigger SIGUSR1 reload; running daemon keeps startup posture.
      fs.writeFileSync(
        files.configPath,
        `${files.config}\n[daemon.panes]\nterminal_view = ${!initialFlag}\n`,
      );
      p.kill('SIGUSR1');
      await Bun.sleep(150);

      const peer2 = await connectPeer();
      expect(Boolean(peer2.ack.capabilities?.includes('terminal_view'))).toBe(initialFlag);
      const openId = randomUUID();
      peer2.ws.send(
        encodeTerminalViewFrame({
          type: 'session_terminal_open',
          id: openId,
          timestamp: new Date().toISOString(),
          sessionId: peer2.ack.sessionId as string,
          binding: {
            harness: 'claude',
            harnessSessionId: peer2.ack.harnessSessionId as string,
          },
        }),
      );
      if (initialFlag) {
        await until(
          () =>
            peer2.received.some(
              (m) => m['type'] === 'session_terminal_opened' && m['requestId'] === openId,
            ),
          'SIGUSR1 keeps initially enabled terminal_view active until restart',
        );
      } else {
        const ping = createPing();
        peer2.ws.send(serialize(ping));
        await until(
          () => peer2.received.some((m) => m['type'] === 'pong' && m['pingId'] === ping.id),
          'SIGUSR1 keeps initially disabled terminal_view inactive',
        );
        await Bun.sleep(60);
        expect(peer2.received.some((m) => String(m['type']).startsWith('session_terminal_'))).toBe(
          false,
        );
        expect(readReservedViews(files.home)).toHaveLength(0);
      }
      peer1.ws.close();
      peer2.ws.close();
      await stopDaemon(p);
    });
  },
  30000,
);

test('--no-auth with TLS and [daemon.panes].terminal_view = true refuses terminal_view and ingress', async () => {
  await withDirectTlsDaemon(['--no-auth'], async ({ files, boot, connectPeer, stopDaemon }) => {
    const p = await boot(true);
    const peer = await connectPeer({ auth: false });
    expect(peer.ack.capabilities).not.toContain('terminal_view');
    expect(peer.ack.capabilities).not.toContain('terminal_input');
    peer.ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: peer.ack.sessionId as string,
        binding: {
          harness: 'claude',
          harnessSessionId: peer.ack.harnessSessionId ?? 'noauth-binding',
        },
      }),
    );
    const ping = createPing();
    peer.ws.send(serialize(ping));
    await until(
      () => peer.received.some((m) => m['type'] === 'pong' && m['pingId'] === ping.id),
      'no-auth TLS peer stays alive without terminal_view',
    );
    await Bun.sleep(60);
    expect(peer.received.some((m) => String(m['type']).startsWith('session_terminal_'))).toBe(
      false,
    );
    expect(readReservedViews(files.home)).toHaveLength(0);
    peer.ws.close();
    await stopDaemon(p);
  });
}, 30000);

test('authenticated LAN direct connection receives terminalUnavailable hello_ack refresh without terminal_view capability', async () => {
  const f = await terminalServiceFixture({ tls: false, auth: true });
  try {
    const peer = await f.client();
    const connection = peer.connection();
    const identity = f.bindings.getIdentity(f.sessionId);
    if (!connection || !identity) throw new Error('Expected attached session with binding');
    expect(Reflect.set(connection, '_peerAddress', '192.168.1.20')).toBe(true);

    const registry = new AdapterRegistry();
    registry.register(f.adapter);
    const readiness = createReadinessPublisher({
      authEnabled: true,
      bindingStore: f.bindings,
      capabilitiesForConnection: (_id, options) =>
        options?.terminalView
          ? ['terminal_view', 'terminal_view_styled', 'terminal_view_history', 'terminal_input']
          : [],
      currentOwnedSession: () => ({
        sessionId: f.sessionId,
        claudeSessionId: identity.harnessSessionId,
        transcriptPath: null,
        identity,
      }),
      daemonTls: undefined,
      harnessRegistry: new HarnessRegistry({}),
      machineDescriptor: () => undefined,
      pendingHarnessBindingPush: new Map(),
      registry,
      relayChildAuthority: new SecurePushStore(join(f.files.home, 'push'), f.trust),
      relayTrust: f.trust,
      REMI_VERSION: 'test',
      sendToConnection: (id, message) => f.server.sendTo(id, message),
      serveMode: false,
      sessionAcceptsChat: () => undefined,
      sessionChatModeFor: () => undefined,
      sessionRegistry: f.registry,
      subagentBoardFor: () => undefined,
      terminalCaptureHost: f.capture,
      terminalViewEnabled: true,
      terminalViewService: { current: f.service },
      endpoints: {
        composerService: undefined,
        browserSessionHost: undefined,
        fileDownloadSessionHost: undefined,
      },
    });

    // Capture is live: LAN peer must never receive terminal_view capability.
    readiness.publishSessionReadiness(f.sessionId, 'terminal_view');
    const ping1 = createPing();
    peer.ws.send(serialize(ping1));
    await until(
      () =>
        peer.received.some((message) => message.type === 'pong' && message['pingId'] === ping1.id),
      'LAN peer remains live while capture is active',
    );
    expect(peer.received.filter((message) => message.type === 'hello_ack')).toHaveLength(0);

    // Trigger unsupported_screen retirement on the real PTY output path.
    fs.writeFileSync(
      `${f.prefix}.next`,
      JSON.stringify({
        sequence: 1,
        kind: 'output',
        output: Buffer.from('\x1bPqgraphic\x1b\\').toString('base64'),
      }),
    );
    fs.renameSync(`${f.prefix}.next`, `${f.prefix}.command`);
    await until(
      () => f.service.whyUnavailable(f.sessionId) === 'unsupported_screen',
      'real capture retires with unsupported_screen',
    );
    readiness.publishSessionReadiness(f.sessionId, 'terminal_view');
    await until(
      () => peer.received.some((message) => message.type === 'hello_ack'),
      'authenticated LAN peer receives failure-metadata hello_ack refresh',
    );
    const ack = peer.received.find((message) => message.type === 'hello_ack');
    expect(ack?.['terminalUnavailable']).toBe('unsupported_screen');
    expect(ack?.['capabilities']).not.toContain('terminal_view');
    expect(ack?.['capabilities']).not.toContain('terminal_view_styled');
    expect(ack?.['capabilities']).not.toContain('terminal_view_history');
    expect(ack?.['capabilities']).not.toContain('terminal_input');
  } finally {
    await f.close();
  }
});

test('authenticated LAN direct connection receives suspended and metadata-only recovery hello_ack without terminal_view', async () => {
  const f = await terminalServiceFixture({ tls: false, auth: true });
  try {
    const lanPeer = await f.client();
    const lanConnection = lanPeer.connection();
    const protectedPeer = await f.client(true);
    const identity = f.bindings.getIdentity(f.sessionId);
    if (!lanConnection || !identity) throw new Error('Expected attached session with binding');
    expect(Reflect.set(lanConnection, '_peerAddress', '192.168.1.20')).toBe(true);

    const registry = new AdapterRegistry();
    registry.register(f.adapter);
    const readiness = createReadinessPublisher({
      authEnabled: true,
      bindingStore: f.bindings,
      capabilitiesForConnection: (_id, options) =>
        options?.terminalView
          ? ['terminal_view', 'terminal_view_styled', 'terminal_view_history', 'terminal_input']
          : [],
      currentOwnedSession: () => ({
        sessionId: f.sessionId,
        claudeSessionId: identity.harnessSessionId,
        transcriptPath: null,
        identity,
      }),
      daemonTls: undefined,
      harnessRegistry: new HarnessRegistry({}),
      machineDescriptor: () => undefined,
      pendingHarnessBindingPush: new Map(),
      registry,
      relayChildAuthority: new SecurePushStore(join(f.files.home, 'push'), f.trust),
      relayTrust: f.trust,
      REMI_VERSION: 'test',
      sendToConnection: (id, message) => f.server.sendTo(id, message),
      serveMode: false,
      sessionAcceptsChat: () => undefined,
      sessionChatModeFor: () => undefined,
      sessionRegistry: f.registry,
      subagentBoardFor: () => undefined,
      terminalCaptureHost: f.capture,
      terminalViewEnabled: true,
      terminalViewService: { current: f.service },
      endpoints: {
        composerService: undefined,
        browserSessionHost: undefined,
        fileDownloadSessionHost: undefined,
      },
    });

    // Suspend capture via out-of-range geometry resize on the real PTY.
    f.pty.resize({ cols: 240, rows: 80 });
    await until(
      () => f.service.whyUnavailable(f.sessionId) === 'suspended',
      'real capture suspends on out-of-range geometry',
    );
    readiness.publishSessionReadiness(f.sessionId, 'terminal_view');
    await until(
      () =>
        lanPeer.received.filter((message) => message.type === 'hello_ack').length === 1 &&
        protectedPeer.received.filter((message) => message.type === 'hello_ack').length === 1,
      'both LAN and protected peers receive suspended hello_ack metadata',
    );
    const suspendedLanAck = lanPeer.received.find((message) => message.type === 'hello_ack');
    expect(suspendedLanAck?.['terminalUnavailable']).toBe('suspended');
    expect(suspendedLanAck?.['capabilities']).not.toContain('terminal_view');
    expect(suspendedLanAck?.['capabilities']).not.toContain('terminal_input');
    const suspendedProtectedAck = protectedPeer.received.find(
      (message) => message.type === 'hello_ack',
    );
    expect(suspendedProtectedAck?.['terminalUnavailable']).toBe('suspended');
    expect(suspendedProtectedAck?.['capabilities']).not.toContain('terminal_view');
    expect(suspendedProtectedAck?.['capabilities']).not.toContain('terminal_input');

    // Recover capture via resize back to valid geometry + ESC c full reset.
    f.pty.resize({ cols: 40, rows: 4 });
    fs.writeFileSync(
      `${f.prefix}.next`,
      JSON.stringify({
        sequence: 1,
        kind: 'output',
        output: Buffer.from('\x1bcLAN_RECOVERED').toString('base64'),
      }),
    );
    fs.renameSync(`${f.prefix}.next`, `${f.prefix}.command`);
    await until(
      () =>
        f.service.whyUnavailable(f.sessionId) === undefined &&
        f.capture.contextFor(f.sessionId) !== null,
      'real capture recovers after valid resize + ESC c',
    );

    readiness.publishSessionReadiness(f.sessionId, 'terminal_view');
    await until(
      () =>
        lanPeer.received.filter((message) => message.type === 'hello_ack').length === 2 &&
        protectedPeer.received.filter((message) => message.type === 'hello_ack').length === 2,
      'LAN peer clears terminalUnavailable and protected peer re-advertises terminal_view',
    );
    const recoveryLanAck = lanPeer.received.filter((message) => message.type === 'hello_ack')[1];
    expect(recoveryLanAck).not.toHaveProperty('terminalUnavailable');
    expect(recoveryLanAck?.['capabilities']).not.toContain('terminal_view');
    expect(recoveryLanAck?.['capabilities']).not.toContain('terminal_view_styled');
    expect(recoveryLanAck?.['capabilities']).not.toContain('terminal_view_history');
    expect(recoveryLanAck?.['capabilities']).not.toContain('terminal_input');

    const recoveryProtectedAck = protectedPeer.received.filter(
      (message) => message.type === 'hello_ack',
    )[1];
    expect(recoveryProtectedAck).not.toHaveProperty('terminalUnavailable');
    expect(recoveryProtectedAck?.['capabilities']).toContain('terminal_view');
    expect(recoveryProtectedAck?.['capabilities']).toContain('terminal_input');
  } finally {
    await f.close();
  }
});
