/**
 * Tests for the daemon port discovery helper used by Connect (#393).
 *
 * Real Bun HTTP servers on dynamic ports; no mocks.
 */

import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_BASE_PORT,
  DEFAULT_PORT_RANGE,
  buildWsUrl,
  discoverDaemonPort,
  parseHostInput,
  resolveDaemonPort,
} from '../../src/lib/port-discovery';
import { NO_AGENT_STATE } from '../../../daemon/tests/helpers/no-agent-state.ts';

/** `Bun.serve()`'s `.port` is typed `number | undefined` (a unix-socket
 *  server has none). Every server bound in this file passes a numeric TCP
 *  `port`, so it is always defined in practice; narrow once at the bind
 *  site instead of asserting at each of the many later reads. */
function requirePort<T extends { port: number | undefined }>(server: T): T & { port: number } {
  if (server.port === undefined) throw new Error('server bound without a TCP port');
  return server as T & { port: number };
}

function authInfoServer(beforeReply?: Promise<void>) {
  return requirePort(
    Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/auth-info') {
          await beforeReply;
          return new Response(JSON.stringify({ authRequired: false, fingerprint: null }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    }),
  );
}

const MAX_PORT = 65535;

/**
 * Bind a server adjacent to `anchorPort`. Walks +1, +2, ... until it finds
 * a free port (most attempts succeed in 1–3 tries), or -1, -2, ... when
 * fewer than 49 ports remain above the anchor: the OS can hand a port-0
 * server 65535 itself (#1228). The direction is chosen up front; there is no
 * fallback to the other side when every port tried is busy. Used by tests
 * that need a tight scan range; CI runners allocate random ports thousands
 * apart, so we cannot rely on `Bun.serve({ port: 0 })` placing two servers
 * near each other. Returns the bound server, which may sit BELOW the anchor:
 * scan with `scanRange`.
 */
function bindNear(
  anchorPort: number,
  fetch: (req: Request) => Response | Promise<Response>,
): { port: number; stop(): void } {
  const step = anchorPort + 49 <= MAX_PORT ? 1 : -1;
  for (let offset = 1; offset < 50; offset++) {
    try {
      return requirePort(Bun.serve({ port: anchorPort + step * offset, fetch }));
    } catch {
      // Port in use; try next.
    }
  }
  throw new Error(`bindNear: could not bind any port within 49 of ${anchorPort}`);
}

/** The scan range covering two ports, whichever is lower. */
function scanRange(a: number, b: number): { basePort: number; portRange: number } {
  return { basePort: Math.min(a, b), portRange: Math.abs(a - b) + 1 };
}

describe('bindNear (test helper)', () => {
  test('stays in the valid range when the anchor is the last port (#1228)', () => {
    // The OS can hand a port-0 server 65535 itself; the helper used to walk
    // only upward from it and throw.
    const server = bindNear(MAX_PORT, () => new Response('ok'));
    try {
      expect(server.port).toBeLessThan(MAX_PORT);
      expect(MAX_PORT - server.port).toBeLessThan(50);
    } finally {
      server.stop();
    }
  });
});

describe('secure discovery never selects a plaintext responder', () => {
  test('legacy WS discovery retains its existing HTTP redirect behavior', async () => {
    let effects = 0;
    const destination = requirePort(
      Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          effects++;
          return Response.json({ authRequired: true });
        },
      }),
    );
    const source = requirePort(
      Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          return Response.redirect(`http://127.0.0.1:${destination.port}/auth-info`, 302);
        },
      }),
    );
    try {
      expect(await resolveDaemonPort('127.0.0.1', source.port, { portRange: 0 })).toBe(source.port);
      expect(effects).toBe(1);
    } finally {
      source.stop(true);
      destination.stop(true);
    }
  });

  test('WSS hint and range use HTTPS exclusively; WS keeps its existing HTTP behavior', async () => {
    let calls = 0;
    const server = requirePort(
      Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          calls++;
          return Response.json({ authRequired: true });
        },
      }),
    );
    try {
      expect(
        await resolveDaemonPort('127.0.0.1', server.port, {
          protocol: 'wss',
          basePort: server.port,
          portRange: 1,
          timeoutMs: 500,
        }),
      ).toBeNull();
      expect(calls).toBe(0);
      expect(
        await discoverDaemonPort('127.0.0.1', {
          protocol: 'wss',
          basePort: server.port,
          portRange: 1,
          timeoutMs: 500,
        }),
      ).toBeNull();
      expect(calls).toBe(0);
      expect(await resolveDaemonPort('127.0.0.1', server.port, { portRange: 0 })).toBe(server.port);
      expect(calls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test('real HTTPS discovery retains CA and hostname validation in isolated processes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'remi-discovery-tls-'));
    const environment: Record<string, string> = { ...NO_AGENT_STATE,
      HOME: directory,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      NO_COLOR: '1',
    };
    const run = async (command: string[], env = environment): Promise<string> => {
      const child = Bun.spawn(command, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        const [exit, output] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (exit !== 0) throw new Error('Owned TLS discovery fixture process failed');
        return output;
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null) {
          child.kill('SIGKILL');
          await child.exited;
        }
      }
    };
    const file = (name: string) => join(directory, name);
    try {
      await run([
        'openssl',
        'ecparam',
        '-name',
        'prime256v1',
        '-genkey',
        '-noout',
        '-out',
        file('ca.key'),
      ]);
      chmodSync(file('ca.key'), 0o600);
      await run([
        'openssl',
        'req',
        '-new',
        '-x509',
        '-key',
        file('ca.key'),
        '-subj',
        '/CN=Remi discovery fixture CA',
        '-days',
        '1',
        '-out',
        file('ca.pem'),
      ]);
      await run([
        'openssl',
        'ecparam',
        '-name',
        'prime256v1',
        '-genkey',
        '-noout',
        '-out',
        file('leaf.key'),
      ]);
      chmodSync(file('leaf.key'), 0o600);
      await run([
        'openssl',
        'req',
        '-new',
        '-key',
        file('leaf.key'),
        '-subj',
        '/CN=tls-fixture.invalid',
        '-out',
        file('leaf.csr'),
      ]);
      for (const [name, san] of [
        ['ip', 'IP:127.0.0.1'],
        ['dns', 'DNS:tls-fixture.invalid'],
      ]) {
        writeFileSync(
          file(`${name}.ext`),
          `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
        );
        await run([
          'openssl',
          'x509',
          '-req',
          '-in',
          file('leaf.csr'),
          '-CA',
          file('ca.pem'),
          '-CAkey',
          file('ca.key'),
          '-CAcreateserial',
          '-days',
          '1',
          '-extfile',
          file(`${name}.ext`),
          '-out',
          file(`${name}.pem`),
        ]);
      }
      const module = JSON.stringify(resolve(import.meta.dir, '../../src/lib/port-discovery.ts'));
      const script = `
        import {resolveDaemonPort, discoverDaemonPort} from ${module};
        const directory = ${JSON.stringify(directory)};
        const trusted = process.argv[1] === 'trusted';
        const rows = [];
        for (const certificate of ['ip', 'dns']) {
          let effects = 0;
          const server = Bun.serve({hostname:'127.0.0.1',port:0,
            tls:{key:Bun.file(directory+'/leaf.key'),cert:Bun.file(directory+'/'+certificate+'.pem')},
            fetch(request){effects++; if(new URL(request.url).protocol!=='https:') throw new Error('PLAINTEXT'); return Response.json({authRequired:true});}});
          try {
            const hint = await resolveDaemonPort('127.0.0.1',server.port,{protocol:'wss',portRange:0,timeoutMs:1000});
            const scan = await discoverDaemonPort('127.0.0.1',{protocol:'wss',basePort:server.port,portRange:1,timeoutMs:1000});
            const success = trusted && certificate==='ip';
            if(hint!==(success?server.port:null) || scan!==(success?server.port:null) || effects!==(success?2:0)) throw new Error('TLS_CONTROL_FAILED');
            rows.push({certificate,success,effects});
          } finally {server.stop(true);}
        }
        let plaintextEffects = 0, redirectEffects = 0;
        const plaintext = Bun.serve({hostname:'127.0.0.1',port:0,
          fetch(){plaintextEffects++; return Response.json({authRequired:true});}});
        const redirect = Bun.serve({hostname:'127.0.0.1',port:0,
          tls:{key:Bun.file(directory+'/leaf.key'),cert:Bun.file(directory+'/ip.pem')},
          fetch(){redirectEffects++; return Response.redirect('http://127.0.0.1:'+plaintext.port+'/auth-info',302);}});
        try {
          const hint = await resolveDaemonPort('127.0.0.1',redirect.port,{protocol:'wss',portRange:0,timeoutMs:1000});
          const scan = await discoverDaemonPort('127.0.0.1',{protocol:'wss',basePort:redirect.port,portRange:1,timeoutMs:1000});
          if(hint!==null || scan!==null || plaintextEffects!==0 || redirectEffects!==(trusted?2:0)) throw new Error('WSS_PLAINTEXT_REDIRECT');
          rows.push({certificate:'redirect',success:false,effects:plaintextEffects,redirectEffects});
        } finally {redirect.stop(true); plaintext.stop(true);}
        console.log(JSON.stringify(rows));
      `;
      for (const trusted of [false, true]) {
        // Trust only our generated CA in this disposable child. Verification stays
        // enabled; neither the test runner nor the OS/browser trust store changes.
        const env = trusted ? { ...environment, NODE_EXTRA_CA_CERTS: file('ca.pem') } : environment;
        const result = await run(
          [process.execPath, '--no-env-file', '--eval', script, trusted ? 'trusted' : 'untrusted'],
          env,
        );
        expect(JSON.parse(result)).toEqual([
          { certificate: 'ip', success: trusted, effects: trusted ? 2 : 0 },
          { certificate: 'dns', success: false, effects: 0 },
          { certificate: 'redirect', success: false, effects: 0, redirectEffects: trusted ? 2 : 0 },
        ]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('discoverDaemonPort from the top of the port range (#1228)', () => {
  test('finds a daemon that bindNear placed below its anchor', async () => {
    // The case the fix exists for: the second server sits BELOW the first,
    // so the scan must start from the lower port. Anchoring at the last port
    // forces it every run instead of once in a few hundred.
    const daemon = bindNear(MAX_PORT, (req) =>
      new URL(req.url).pathname === '/auth-info'
        ? Response.json({ authRequired: false, fingerprint: null })
        : new Response('Not found', { status: 404 }),
    );
    try {
      const found = await discoverDaemonPort('127.0.0.1', {
        ...scanRange(MAX_PORT, daemon.port),
        timeoutMs: 800,
      });
      expect(found).toBe(daemon.port);
    } finally {
      daemon.stop();
    }
  });
});

describe('parseHostInput', () => {
  test('plain hostname has no explicit port', () => {
    expect(parseHostInput('localhost')).toEqual({
      kind: 'host',
      hostname: 'localhost',
      explicitPort: null,
    });
  });

  test('hostname with port surfaces the explicit port', () => {
    expect(parseHostInput('192.168.1.5:18770')).toEqual({
      kind: 'host',
      hostname: '192.168.1.5',
      explicitPort: 18770,
    });
  });

  test('trims surrounding whitespace', () => {
    expect(parseHostInput('  myhost:18765  ')).toEqual({
      kind: 'host',
      hostname: 'myhost',
      explicitPort: 18765,
    });
  });

  test('treats invalid port suffix as no explicit port', () => {
    expect(parseHostInput('host:abc')).toEqual({
      kind: 'host',
      hostname: 'host',
      explicitPort: null,
    });
    expect(parseHostInput('host:99999')).toEqual({
      kind: 'host',
      hostname: 'host',
      explicitPort: null,
    });
    expect(parseHostInput('host:0')).toEqual({
      kind: 'host',
      hostname: 'host',
      explicitPort: null,
    });
  });

  test('passes ws:// URLs through unchanged', () => {
    expect(parseHostInput('ws://foo:18765/ws')).toEqual({
      kind: 'wsurl',
      url: 'ws://foo:18765/ws',
    });
    expect(parseHostInput('wss://foo/ws')).toEqual({
      kind: 'wsurl',
      url: 'wss://foo/ws',
    });
  });

  test('bare IPv6 literal has no explicit port', () => {
    // Without brackets we can't tell which colon delimits the port, so
    // we never infer one. Users can supply `[::1]:18770` to force one.
    expect(parseHostInput('::1')).toEqual({
      kind: 'host',
      hostname: '::1',
      explicitPort: null,
    });
    expect(parseHostInput('fe80::1')).toEqual({
      kind: 'host',
      hostname: 'fe80::1',
      explicitPort: null,
    });
  });

  test('bracketed IPv6 with optional port', () => {
    expect(parseHostInput('[::1]')).toEqual({
      kind: 'host',
      hostname: '::1',
      explicitPort: null,
    });
    expect(parseHostInput('[::1]:18770')).toEqual({
      kind: 'host',
      hostname: '::1',
      explicitPort: 18770,
    });
  });
});

describe('buildWsUrl', () => {
  test('builds ws://host:port/ws for plain host', () => {
    const parsed = parseHostInput('localhost');
    expect(buildWsUrl(parsed, 18765)).toBe('ws://localhost:18765/ws');
  });

  test('brackets bare IPv6 hosts', () => {
    const parsed = parseHostInput('::1');
    expect(buildWsUrl(parsed, 18765)).toBe('ws://[::1]:18765/ws');
  });

  test('does not double-bracket already-bracketed hosts', () => {
    const parsed = parseHostInput('[::1]');
    expect(buildWsUrl(parsed, 18770)).toBe('ws://[::1]:18770/ws');
  });

  test('passes wsurl through verbatim', () => {
    const parsed = parseHostInput('ws://foo/ws');
    expect(buildWsUrl(parsed, 12345)).toBe('ws://foo/ws');
  });
});

describe('discoverDaemonPort', () => {
  test('finds the only daemon in the range', async () => {
    const server = authInfoServer();
    try {
      const found = await discoverDaemonPort('127.0.0.1', {
        basePort: server.port,
        portRange: 5,
        timeoutMs: 800,
      });
      expect(found).toBe(server.port);
    } finally {
      server.stop();
    }
  });

  test('finds a daemon when it sits past the base port', async () => {
    // Sibling daemons usually sit at base+1/base+2 in real life; the
    // scan must not stop at the first refused-connection.
    const server = authInfoServer();
    try {
      const basePort = server.port - 3;
      const found = await discoverDaemonPort('127.0.0.1', {
        basePort,
        portRange: 6,
        timeoutMs: 800,
      });
      expect(found).toBe(server.port);
    } finally {
      server.stop();
    }
  });

  test('returns one of the responding ports when multiple daemons answer', async () => {
    // Two adjacent siblings; whoever wins the race is fine.
    const a = authInfoServer();
    const b = bindNear(a.port, (req) => {
      const u = new URL(req.url);
      if (u.pathname === '/auth-info') {
        return new Response(JSON.stringify({ authRequired: false, fingerprint: null }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not found', { status: 404 });
    });
    try {
      const found = await discoverDaemonPort('127.0.0.1', {
        ...scanRange(a.port, b.port),
        timeoutMs: 800,
      });
      if (found === null) throw new Error('expected one of the two daemons to answer');
      expect([a.port, b.port]).toContain(found);
    } finally {
      a.stop();
      b.stop();
    }
  });

  test('returns null when no daemon answers in the range', async () => {
    // High-port range that should be empty on the test box.
    const found = await discoverDaemonPort('127.0.0.1', {
      basePort: 49100,
      portRange: 4,
      timeoutMs: 200,
    });
    expect(found).toBeNull();
  });

  test('returns null when the abort signal is already aborted', async () => {
    const server = authInfoServer();
    const ctl = new AbortController();
    ctl.abort();
    try {
      const found = await discoverDaemonPort('127.0.0.1', {
        basePort: server.port,
        portRange: 1,
        timeoutMs: 800,
        signal: ctl.signal,
      });
      expect(found).toBeNull();
    } finally {
      server.stop();
    }
  });

  test('returns null when portRange is zero', async () => {
    const found = await discoverDaemonPort('127.0.0.1', {
      basePort: 18765,
      portRange: 0,
    });
    expect(found).toBeNull();
  });

  test('default range constants match the daemon defaults', () => {
    // These are duplicated client-side; if the daemon ever changes them,
    // this test should fail to remind us to update both.
    expect(DEFAULT_BASE_PORT).toBe(18765);
    expect(DEFAULT_PORT_RANGE).toBe(20);
  });

  test('aborts loser fetches when one port wins the race', async () => {
    // Track whether the slow server's request handler observed an abort.
    // If `winner.abort()` does not propagate through the per-probe
    // controller, the handler hangs forever (no setTimeout success path)
    // and `slowAborted` stays false even though the fast port wins.
    let slowAborted = false;
    const slowStarted = Promise.withResolvers<void>();
    const fast = authInfoServer(slowStarted.promise);
    const slow = bindNear(fast.port, async (req) => {
      slowStarted.resolve();
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) {
          slowAborted = true;
          resolve();
          return;
        }
        req.signal.addEventListener(
          'abort',
          () => {
            slowAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      // The abort fired; the client already saw AbortError on its fetch
      // and will not read this response.
      return new Response('aborted', { status: 499 });
    });
    try {
      const found = await discoverDaemonPort('127.0.0.1', {
        ...scanRange(fast.port, slow.port),
        timeoutMs: 2000,
      });
      expect(found).toBe(fast.port);
      // Allow the abort event loop to flush.
      await new Promise((r) => setTimeout(r, 50));
      expect(slowAborted).toBe(true);
    } finally {
      slowStarted.resolve();
      slow.stop();
      fast.stop();
    }
  });

  test('per-probe timeout fires against a hung server', async () => {
    // Server accepts the connection but never replies. Without the
    // per-probe timer, the scan would hang indefinitely.
    const hung = requirePort(
      Bun.serve({
        port: 0,
        fetch: () => new Promise<Response>(() => {}),
      }),
    );
    try {
      const start = Date.now();
      const found = await discoverDaemonPort('127.0.0.1', {
        basePort: hung.port,
        portRange: 1,
        timeoutMs: 150,
      });
      const elapsed = Date.now() - start;
      expect(found).toBeNull();
      // Generous upper bound; the point is "didn't hang for 1.5s default".
      expect(elapsed).toBeLessThan(1000);
    } finally {
      hung.stop();
    }
  });

  test('outer signal aborted mid-flight cancels the scan promptly', async () => {
    const hung = requirePort(
      Bun.serve({
        port: 0,
        fetch: () => new Promise<Response>(() => {}),
      }),
    );
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    try {
      const start = Date.now();
      const found = await discoverDaemonPort('127.0.0.1', {
        basePort: hung.port,
        portRange: 1,
        timeoutMs: 5000,
        signal: ctl.signal,
      });
      const elapsed = Date.now() - start;
      expect(found).toBeNull();
      expect(elapsed).toBeLessThan(800);
    } finally {
      hung.stop();
    }
  });
});

describe('resolveDaemonPort', () => {
  test('hint-hit: returns the hinted port without scanning', async () => {
    const server = authInfoServer();
    try {
      // basePort points at an empty range; the hint must short-circuit it.
      const found = await resolveDaemonPort('127.0.0.1', server.port, {
        basePort: 49100,
        portRange: 3,
        timeoutMs: 800,
      });
      expect(found).toBe(server.port);
    } finally {
      server.stop();
    }
  });

  test('hint-miss: falls back to a range scan and finds the moved daemon', async () => {
    const server = authInfoServer();
    try {
      // Dead hint (nothing on 49201); the scan over the range finds the live
      // server. basePort = server.port so the live server is in-range and is
      // the only responder (a freshly-allocated port has no stale neighbours).
      const found = await resolveDaemonPort('127.0.0.1', 49201, {
        basePort: server.port,
        portRange: 3,
        timeoutMs: 800,
      });
      expect(found).toBe(server.port);
    } finally {
      server.stop();
    }
  });

  test('no daemon anywhere: returns null', async () => {
    const found = await resolveDaemonPort('127.0.0.1', 49202, {
      basePort: 49100,
      portRange: 4,
      timeoutMs: 200,
    });
    expect(found).toBeNull();
  });

  test('no hint: behaves like a plain range scan', async () => {
    const server = authInfoServer();
    try {
      const found = await resolveDaemonPort('127.0.0.1', null, {
        basePort: server.port,
        portRange: 3,
        timeoutMs: 800,
      });
      expect(found).toBe(server.port);
    } finally {
      server.stop();
    }
  });

  test('already-aborted signal returns null', async () => {
    const server = authInfoServer();
    const ctl = new AbortController();
    ctl.abort();
    try {
      const found = await resolveDaemonPort('127.0.0.1', server.port, {
        timeoutMs: 800,
        signal: ctl.signal,
      });
      expect(found).toBeNull();
    } finally {
      server.stop();
    }
  });
});
