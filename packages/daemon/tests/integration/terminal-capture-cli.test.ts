/** Shipping CLI capture/service composition; default-off refusal and enabled WSS capture (#1641). */
import { expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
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
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { until } from '../helpers/browser-link-service-fixture.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';
import { fileDownloadCliFixture } from '../helpers/file-download-cli-fixture.ts';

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

test.each(['claude', 'codex'] as const)(
  'enabled [daemon.panes].terminal_view qualifies signed direct WSS %s open, read, unchanged and close',
  async (harness) => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'remi-capture-cli-on-'));
    const marker = `capture-on-${randomBytes(8).toString('hex')}`;
    const { preload, receipt, retired } = createCapturePreload(directory, marker);
    let f: Awaited<ReturnType<typeof fileDownloadCliFixture>> | undefined;
    const failures: unknown[] = [];
    try {
      f = await fileDownloadCliFixture({
        harness,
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

test('enabled [daemon.panes].terminal_view still withholds capability and refuses terminal ingress on plain WS', async () => {
  const f = await fileDownloadCliFixture({
    harness: 'claude',
    tls: false,
    panes: { terminalView: true },
    consumerOutput: '\x1b[2J\x1b[HPLAIN_CONTROL\x1b[6n',
  });
  try {
    const peer = await f.peer();
    expect(peer.hello().capabilities).not.toContain('terminal_view');
    peer.ws.send(
      encodeTerminalViewFrame({
        type: 'session_terminal_open',
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        sessionId: peer.hello().sessionId ?? randomUUID(),
        binding: {
          harness: 'claude',
          harnessSessionId: peer.hello().harnessSessionId ?? randomUUID(),
        },
      }),
    );
    const ping = createPing();
    peer.ws.send(serialize(ping));
    await until(
      () => peer.received.some((message) => message.type === 'pong' && message.pingId === ping.id),
      'plain WS stays alive without terminal',
    );
    await Bun.sleep(60);
    expect(peer.terminalFrames).toEqual([]);
    expect(readReservedViews(f.files.home)).toHaveLength(0);
  } finally {
    const closed = await f.close();
    expect(closed.stdin.byteLength).toBe(0);
  }
}, 30000);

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
