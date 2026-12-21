import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type HelloAckMessage,
  createAuthResponse,
  createHello,
  createIdentity,
  createUserInput,
  encodeImageInsertionFrame,
  encodeImageStagingFrame,
  fromBase64,
  generateId,
  now,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import {
  DEFAULT_CONFIG,
  applyEnvOverrides,
  assertDaemonPanesConfig,
  formatConfig,
  generateDefaultConfig,
  loadConfig,
  parseConfigText,
} from '../../src/config/config.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';

const TEST_DIR = path.join(os.tmpdir(), `remi-pane-policy-test-${process.pid}`);
const TEST_CONFIG = path.join(TEST_DIR, 'config.toml');
const FIXTURE_PNG = fs.readFileSync(
  path.resolve(import.meta.dir, '../../../shared/tests/fixtures/image-staging/fixture.png'),
);

async function until(check: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

beforeEach(() => {
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('[daemon.panes] configuration (#1641, #1313)', () => {
  test('defaults to terminal_view = false and native_images = false when omitted or empty and round-trips safely', () => {
    expect(DEFAULT_CONFIG.daemon.panes).toBeUndefined();
    expect(loadConfig(path.join(TEST_DIR, 'absent.toml')).daemon.panes).toBeUndefined();

    fs.writeFileSync(TEST_CONFIG, '[daemon.panes]\n');
    expect(loadConfig(TEST_CONFIG).daemon.panes).toEqual({
      terminal_view: false,
      native_images: false,
    });

    const generated = generateDefaultConfig();
    expect(generated).toContain('# [daemon.panes]');
    expect(generated).toContain('# terminal_view = false');
    expect(generated).toContain('# native_images = false');
    fs.writeFileSync(TEST_CONFIG, generated);
    const roundtripped = loadConfig(TEST_CONFIG);
    expect(roundtripped).toEqual(DEFAULT_CONFIG);
    expect(formatConfig(roundtripped, TEST_CONFIG)).toContain('[daemon.panes]');
    expect(formatConfig(roundtripped, TEST_CONFIG)).toContain('terminal_view = false');
    expect(formatConfig(roundtripped, TEST_CONFIG)).toContain('native_images = false');
  });

  test('loads explicit true and false booleans independently and preserves across env overrides', () => {
    for (const terminalView of [true, false]) {
      for (const nativeImages of [true, false]) {
        fs.writeFileSync(
          TEST_CONFIG,
          `[daemon.panes]\nterminal_view = ${terminalView}\nnative_images = ${nativeImages}\n`,
        );
        const cfg = loadConfig(TEST_CONFIG);
        expect(cfg.daemon.panes).toEqual({
          terminal_view: terminalView,
          native_images: nativeImages,
        });
        expect(applyEnvOverrides(cfg).daemon.panes).toEqual({
          terminal_view: terminalView,
          native_images: nativeImages,
        });
        const formatted = formatConfig(cfg, TEST_CONFIG);
        expect(formatted).toContain(`terminal_view = ${terminalView}`);
        expect(formatted).toContain(`native_images = ${nativeImages}`);
      }
    }
  });

  test('rejects invalid tables, unknown keys, non-boolean values and prototype pollution fail closed', () => {
    const badToml = [
      '[daemon]\npanes = true',
      '[daemon]\npanes = "terminal_view"',
      '[daemon]\npanes = []',
      '[daemon.panes]\nunknown_flag = true',
      '[daemon.panes]\nterminal_view = true\nextra = false',
      '[daemon.panes]\nterminal_view = "true"',
      '[daemon.panes]\nterminal_view = 1',
      '[daemon.panes]\nterminal_view = ["true"]',
      '[daemon.panes]\nterminal_view = { value = true }',
      '[daemon.panes]\nnative_images = "true"',
      '[daemon.panes]\nnative_images = 1',
      '[daemon.panes]\nnative_images = ["true"]',
      '[daemon.panes]\nnative_images = { value = true }',
      '[daemon.panes]\nnative_images = true\nextra = false',
    ];
    for (const toml of badToml) {
      fs.writeFileSync(TEST_CONFIG, toml);
      expect(() => loadConfig(TEST_CONFIG)).toThrow(/PANES_CONFIG_INVALID/);
    }

    const polluted = Object.create({ terminal_view: true, native_images: true });
    expect(() => assertDaemonPanesConfig(polluted, TEST_CONFIG)).toThrow(/PANES_CONFIG_INVALID/);
    expect(() =>
      applyEnvOverrides({
        ...DEFAULT_CONFIG,
        daemon: {
          ...DEFAULT_CONFIG.daemon,
          panes: { terminal_view: 'yes', native_images: false } as never,
        },
      }),
    ).toThrow(/PANES_CONFIG_INVALID/);
    expect(() =>
      applyEnvOverrides({
        ...DEFAULT_CONFIG,
        daemon: {
          ...DEFAULT_CONFIG.daemon,
          panes: { terminal_view: false, native_images: 'yes' } as never,
        },
      }),
    ).toThrow(/PANES_CONFIG_INVALID/);
  });

  test('validation errors never leak raw secret strings from malformed values', () => {
    const secret = 'remi-secret-token-should-never-appear-in-error';
    const cases = [
      `[daemon]\npanes = "${secret}"`,
      `[daemon.panes]\nterminal_view = "${secret}"`,
      `[daemon.panes]\nnative_images = "${secret}"`,
      `[daemon.panes]\n${secret} = true`,
    ];
    for (const raw of cases) {
      let message = '';
      try {
        parseConfigText(raw, TEST_CONFIG);
      } catch (err) {
        message = String(err);
      }
      expect(message).toContain('PANES_CONFIG_INVALID');
      expect(message).not.toContain(secret);
    }
  });
});

describe('[daemon.panes].native_images rollback and web compatibility (#1313, CP4)', () => {
  test('toggles native image readiness across restarts, keeps web working when disabled, and preserves startup-only SIGUSR1 behavior', async () => {
    const files = directTlsFixture();
    const agents = installFakeAgents(files.userHome, { claude: true });
    const env = { ...files.env, ...agents.env };
    const reservation = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(''),
    });
    const port = reservation.port as number;
    reservation.stop(true);
    const entry = path.resolve(import.meta.dir, '../../src/entry.ts');
    const trust = new IdentityStore(files.home);
    await trust.generate();
    const clientIdentity = await createIdentity();
    await trust.addAuthorizedKey(clientIdentity.publicKey, 'native-images-rollback-test');
    const unlocked = await unlockIdentity(clientIdentity);
    const sockets: WebSocket[] = [];
    let proc: Bun.Subprocess | undefined;

    async function boot(nativeImages: boolean): Promise<Bun.Subprocess> {
      const config = `${files.config}\n[daemon.panes]\nnative_images = ${nativeImages}\n`;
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
        ],
        { cwd: files.work, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      );
      proc = p;
      const statusPath = path.join(files.home, `status-${port}.json`);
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
      }, `daemon boot native_images=${nativeImages}`);
      return p;
    }

    async function stopDaemon(p: Bun.Subprocess): Promise<void> {
      p.kill('SIGTERM');
      await Promise.race([p.exited, Bun.sleep(5000)]);
      if (p.exitCode === null) p.kill('SIGKILL');
      await p.exited;
    }

    async function connectPeer(clientCapabilities?: readonly string[]) {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { tls: { ca: files.ca } } as never);
      sockets.push(ws);
      const received: Record<string, unknown>[] = [];
      ws.onmessage = async (event) => {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        received.push(msg);
        if (msg['type'] === 'auth_challenge') {
          ws.send(
            serialize(
              createAuthResponse(
                unlocked.publicKeyRaw,
                await sign(unlocked.privateKey, fromBase64(String(msg['challenge']))),
                unlocked.fingerprint,
              ),
            ),
          );
        } else if (msg['type'] === 'auth_result' && msg['success']) {
          ws.send(
            serialize(
              createHello(
                crypto.randomUUID(),
                'native-images-peer',
                clientCapabilities ? { clientCapabilities } : undefined,
              ),
            ),
          );
        }
      };
      await until(() => received.some((m) => m['type'] === 'hello_ack'), 'peer hello_ack', 15_000);
      const ack = received.find((m) => m['type'] === 'hello_ack') as unknown as HelloAckMessage;
      return { ws, received, ack };
    }

    const digest = createHash('sha256').update(FIXTURE_PNG).digest('base64url');
    const makeBegin = (sessionId: string, harnessSessionId: string) => {
      const id = generateId().toLowerCase();
      return {
        id,
        frame: encodeImageStagingFrame({
          type: 'image_upload_begin',
          id,
          timestamp: now(),
          sessionId,
          binding: { harness: 'claude', harnessSessionId },
          mediaType: 'image/png',
          byteLength: FIXTURE_PNG.length,
          digest,
        }),
      };
    };

    try {
      // Phase 1: native_images = true (enabled on signed direct WSS)
      const p1 = await boot(true);
      const nativeOn = await connectPeer(['chat_acceptance', 'native_image_ingress']);
      expect(nativeOn.ack.capabilities).toContain('image_staging');
      expect(nativeOn.ack.capabilities).toContain('image_insertion');
      expect(nativeOn.ack.capabilities).toContain('native_image_ingress');

      const s1 = nativeOn.ack.sessionId as string;
      const b1 = nativeOn.ack.harnessSessionId as string;
      const begin1 = makeBegin(s1, b1);
      nativeOn.ws.send(begin1.frame);
      await until(
        () =>
          nativeOn.received.some(
            (m) => m['type'] === 'image_upload_accepted' && m['requestId'] === begin1.id,
          ),
        'native_images=true begin accepted',
      );

      // SIGUSR1 config edit mid-run must NOT toggle startup-read native_images.
      fs.writeFileSync(
        files.configPath,
        `${files.config}\n[daemon.panes]\nnative_images = false\n`,
      );
      p1.kill('SIGUSR1');
      await Bun.sleep(200);
      const nativeAfterSigusr1 = await connectPeer(['chat_acceptance', 'native_image_ingress']);
      expect(nativeAfterSigusr1.ack.capabilities).toContain('native_image_ingress');
      nativeOn.ws.close();
      nativeAfterSigusr1.ws.close();
      await stopDaemon(p1);

      // Phase 2: rollback to native_images = false and restart
      const p2 = await boot(false);
      const nativeOff = await connectPeer(['chat_acceptance', 'native_image_ingress']);
      expect(nativeOff.ack.capabilities).not.toContain('native_image_ingress');
      expect(nativeOff.ack.capabilities).not.toContain('image_staging');
      expect(nativeOff.ack.capabilities).not.toContain('image_insertion');

      const s2 = nativeOff.ack.sessionId as string;
      const b2 = nativeOff.ack.harnessSessionId as string;
      const refusedBegin = makeBegin(s2, b2);
      nativeOff.ws.send(refusedBegin.frame);
      await until(
        () =>
          nativeOff.received.some(
            (m) =>
              m['type'] === 'image_upload_refused' &&
              m['requestId'] === refusedBegin.id &&
              m['code'] === 'unavailable',
          ),
        'native_images=false begin refused unavailable',
      );
      const insertId = generateId().toLowerCase();
      nativeOff.ws.send(
        encodeImageInsertionFrame({
          type: 'image_insert_request',
          id: insertId,
          timestamp: now(),
          sessionId: s2,
          binding: { harness: 'claude', harnessSessionId: b2 },
          artifactId: 'AAAAAAAAAAAAAAAAAAAAAA',
        }),
      );
      await until(
        () =>
          nativeOff.received.some(
            (m) =>
              m['type'] === 'image_insert_result' &&
              m['requestId'] === insertId &&
              m['outcome'] === 'refused' &&
              m['code'] === 'unavailable',
          ),
        'native_images=false insert refused unavailable',
      );

      // Ordinary chat over WSS still works when native_images is off.
      const chatMsg = createUserInput(s2, 'hello during rollback');
      nativeOff.ws.send(serialize(chatMsg));
      await until(
        () =>
          nativeOff.received.some(
            (m) =>
              m['type'] === 'ack' &&
              (m['ack'] as { messageId?: string } | undefined)?.messageId === chatMsg.id,
          ),
        'chat ack during native_images rollback',
      );

      // Existing web caller (no native_image_ingress) keeps its staging and insertion capabilities.
      const webPeer = await connectPeer();
      expect(webPeer.ack.capabilities).toContain('image_staging');
      expect(webPeer.ack.capabilities).toContain('image_insertion');
      expect(webPeer.ack.capabilities).not.toContain('native_image_ingress');
      const webBegin = makeBegin(s2, b2);
      webPeer.ws.send(webBegin.frame);
      await until(
        () =>
          webPeer.received.some(
            (m) => m['type'] === 'image_upload_accepted' && m['requestId'] === webBegin.id,
          ),
        'web caller begin accepted while native_images=false',
      );

      nativeOff.ws.close();
      webPeer.ws.close();
      await stopDaemon(p2);

      // Phase 3: restore native_images = true and restart; readiness returns with zero replay.
      const p3 = await boot(true);
      const nativeRestored = await connectPeer(['chat_acceptance', 'native_image_ingress']);
      expect(nativeRestored.ack.capabilities).toContain('native_image_ingress');
      expect(nativeRestored.ack.capabilities).toContain('image_staging');
      expect(nativeRestored.ack.capabilities).toContain('image_insertion');
      nativeRestored.ws.close();
      await stopDaemon(p3);
    } finally {
      for (const ws of sockets) ws.close();
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await Promise.race([proc.exited, Bun.sleep(3000)]);
      }
      files.cleanup();
    }
  }, 60_000);
});
