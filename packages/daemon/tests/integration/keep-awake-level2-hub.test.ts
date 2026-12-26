import { expect, test } from 'bun:test';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { CAPABILITY_HEADER } from '../../src/auth/capability-token.ts';
import { LOCAL_KEEP_AWAKE_PATH } from '../../src/cli/handlers/keep-awake-http.ts';
import { LEASE_VERSION, readLease, writeLease } from '../../src/power/level2-lease.ts';
import { readRootDomain } from '../../src/power/readings/root-domain.ts';
import { readLocalDaemonEndpoint } from '../../src/storage/local-daemon-endpoints.ts';
import { directTlsFixture } from '../helpers/direct-tls-fixture.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import { CLI_TS, pollUntil } from './hub-test-utils.ts';

test.skipIf(process.platform !== 'darwin')(
  'a disabled macOS hub reconciles its orphan before binding and protects local control',
  async () => {
    // A clear flag proves that recovery can remove the orphan without running the power switch.
    expect((await readRootDomain()).sleepDisabled).toBe('no');
    const fixture = directTlsFixture();
    const { home } = fixture;
    const stateFile = join(home, 'keep-awake', 'state.json');
    const earlyExitState = join(home, 'before-exit-hook.json');
    const preload = join(fixture.work, 'capture-exit.ts');
    // Register before the CLI's exit hook so shutdownSync cannot mask a missing async shutdown.
    fs.writeFileSync(
      preload,
      `import { copyFileSync } from 'node:fs';
process.on('exit', () => copyFileSync(${JSON.stringify(stateFile)}, ${JSON.stringify(earlyExitState)}));
`,
    );
    const now = Math.floor(Date.now() / 1000);
    const formerHub = Bun.spawn(['/usr/bin/true']);
    await formerHub.exited;
    writeLease(home, {
      version: LEASE_VERSION,
      hubPid: formerHub.pid,
      hubStartTime: 'Tue Dec 22 10:00:00 2026',
      startedAt: now - 300,
      expiresAt: now - 60,
      heartbeatAt: now - 180,
      staleSeconds: 120,
      revertBatteryPercent: 30,
    });
    expect(readLease(home).kind).toBe('valid');
    fs.appendFileSync(
      fixture.configPath,
      '\n[awake]\nlevel2 = false\nlevel2_start_battery_percent = 33\nendpoint_body_max_bytes = 96\nendpoint_read_deadline_ms = 150\n',
    );

    const port = await reserveRange(1, 50, '127.0.0.1');
    const proc = Bun.spawn(
      [
        process.execPath,
        '--preload',
        preload,
        CLI_TS,
        'serve',
        '--port',
        String(port),
        '--no-auth',
        '--no-relay',
        '--no-mdns',
        '--no-telegram',
      ],
      { cwd: fixture.work, env: fixture.env, stdout: 'pipe', stderr: 'pipe' },
    );
    let output = '';
    const stdout = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    const stderr = new Response(proc.stderr).text();
    try {
      await pollUntil(
        () => output.includes('WebSocket adapter listening') || proc.exitCode !== null,
        10_000,
        'hub listener',
      );
      if (proc.exitCode !== null) throw new Error(await stderr);
      const startup = output.indexOf('[Awake2] startup disabled after finding a lease');
      expect(startup).toBeGreaterThanOrEqual(0);
      expect(startup).toBeLessThan(output.indexOf('WebSocket adapter listening'));
      expect(readLease(home).kind).toBe('none');
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).cleanExit).toBe(false);

      const endpoint = readLocalDaemonEndpoint(port, { home, expectedPid: proc.pid });
      if (endpoint.kind !== 'found') throw new Error('Hub did not publish its private endpoint');
      const { privatePort } = endpoint.endpoint;
      const url = `http://127.0.0.1:${privatePort}${LOCAL_KEEP_AWAKE_PATH}`;
      const capability = fs.readFileSync(join(home, 'capability.key'), 'utf8').trim();
      const auth = { [CAPABILITY_HEADER]: capability };
      const post = (headers: Record<string, string>, body = '{"v":1,"action":"status"}') =>
        fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });

      expect((await post({})).status).toBe(403);
      expect((await post({ [CAPABILITY_HEADER]: 'wrong-token' })).status).toBe(403);
      // This origin passes the ordinary listener allowlist and must still be refused here.
      expect((await post({ ...auth, Origin: 'http://localhost:5173' })).status).toBe(403);
      expect((await fetch(url, { headers: auth, signal: AbortSignal.timeout(5000) })).status).toBe(
        405,
      );
      expect(
        (
          await fetch(`https://127.0.0.1:${port}${LOCAL_KEEP_AWAKE_PATH}`, {
            method: 'POST',
            headers: auth,
            body: '{"v":1,"action":"status"}',
            tls: { ca: fixture.ca },
            signal: AbortSignal.timeout(5000),
          })
        ).status,
      ).toBe(403);
      const status = await post(auth);
      expect(status.status).toBe(200);
      expect(status.headers.get('cache-control')).toBe('no-store');
      expect(await status.json()).toMatchObject({
        v: 1,
        ok: true,
        status: {
          allowed: false,
          state: 'disabled',
          sleepDisabled: 'no',
          warnings: [expect.stringContaining('awake.level2_start_battery_percent')],
        },
      });
      const start = await post(auth, '{"v":1,"action":"start","hours":1}');
      expect(await start.json()).toMatchObject({ ok: false, status: { lastRefusal: 'disabled' } });
      for (const body of [
        'not-json',
        '{"v":1,"action":"start","hours":1.5}',
        '{"v":1,"action":"extend"}',
        '{"v":1,"action":"unknown"}',
        '{"v":1,"action":"status","hours":1}',
        '{"v":1,"action":"status","extra":true}',
        `${' '.repeat(96)}{"v":1,"action":"status"}`,
      ]) {
        const invalid = await post(auth, body);
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({ v: 1, ok: false, error: 'invalid' });
      }

      const socket = createConnection({
        host: '127.0.0.1',
        port: privatePort,
        signal: AbortSignal.timeout(3000),
      });
      try {
        await once(socket, 'connect');
        const data = once(socket, 'data');
        socket.write(
          `POST ${LOCAL_KEEP_AWAKE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n${CAPABILITY_HEADER}: ${capability}\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n`,
        );
        const [chunk] = await data;
        expect(String(chunk)).toStartWith('HTTP/1.1 400 ');
      } finally {
        socket.destroy();
      }

      proc.kill('SIGTERM');
      await pollUntil(() => proc.exitCode !== null, 5000, 'clean SIGTERM exit');
      expect(await proc.exited).toBe(0);
      const exitState = JSON.parse(fs.readFileSync(earlyExitState, 'utf8'));
      expect(exitState.cleanExit).toBe(true);
      expect(fs.existsSync(join(home, 'daemon.pid'))).toBe(false);
      expect((await stderr).match(/awake\.level2_start_battery_percent/g)).toHaveLength(1);
      expect((await readRootDomain()).sleepDisabled).toBe('no');
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      await proc.exited;
      await stdout;
      fixture.cleanup();
    }
  },
  20_000,
);
