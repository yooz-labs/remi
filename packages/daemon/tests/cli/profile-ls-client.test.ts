import { afterEach, describe, expect, test } from 'bun:test';
import {
  type ProfileStatusEntry,
  type ProfileStatusRefusal,
  createHelloAck,
  createProfileStatusResponse,
  deserialize,
  serialize,
} from '@remi/shared';
import {
  RemoteProfileStatusUnsupported,
  fetchRemoteProfileStatus,
  formatRemoteProfileStatus,
} from '../../src/cli/profile-ls-client.ts';
import { runProfileCommand } from '../../src/profiles/cmd-profile.ts';

function startFakeHub(opts: {
  capabilities?: readonly string[];
  profiles?: readonly ProfileStatusEntry[];
  refused?: ProfileStatusRefusal;
  responseDelayMs?: number;
}) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const msg = deserialize(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        if (!msg) return;
        if (msg.type === 'hello') {
          ws.send(
            serialize(
              createHelloAck('0.9.7', null, {
                capabilities: opts.capabilities ?? ['profile_status'],
              }),
            ),
          );
        } else if (msg.type === 'profile_status_request') {
          const reply = serialize(
            createProfileStatusResponse(msg.id, opts.profiles ?? [], opts.refused),
          );
          if (opts.responseDelayMs && opts.responseDelayMs > 0) {
            setTimeout(() => {
              try {
                ws.send(reply);
              } catch {
                // Socket may already be closed by client timeout test.
              }
            }, opts.responseDelayMs);
          } else {
            ws.send(reply);
          }
        }
      },
    },
  });
}

describe('remi profile ls --host', () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop(true);
    }
  });

  test('fetches and formats remote visible profiles over real WebSocket', async () => {
    const server = startFakeHub({
      profiles: [
        {
          id: 'default',
          label: 'Default sign-in',
          isDefault: true,
          selectable: true,
          harnesses: [],
        },
        {
          id: 'sccn',
          label: 'SCCN\x1b[31mWork',
          isDefault: false,
          selectable: true,
          harnesses: [
            { harness: 'claude', expects: 'subscription', login: 'signed_in' },
            { harness: 'codex', expects: 'subscription', login: 'signed_out' },
          ],
        },
        {
          id: 'quiet',
          label: 'Quiet',
          isDefault: false,
          selectable: false,
          harnesses: [
            {
              harness: 'claude',
              expects: 'subscription',
              login: 'not_own_login',
              source: 'ANTHROPIC_API_KEY',
            },
          ],
        },
      ],
    });
    servers.push(server);

    const out: string[] = [];
    const err: string[] = [];
    // Even if local profiles config has an error, remote `profile ls --host` succeeds.
    const code = await runProfileCommand(
      ['ls', '--host', '127.0.0.1', '--port', String(server.port)],
      { error: 'local config broken' },
      { out: (l) => out.push(l), err: (l) => err.push(l), isTerminal: () => false },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([
      'default (built-in) (machine default): your existing sign-ins; remi changes nothing',
      'sccn  SCCN\\u001B[31mWork [selectable]',
      '  claude: signed in',
      '  codex: signed out',
      'quiet  Quiet [view-only]',
      '  claude: not its own sign-in (ANTHROPIC_API_KEY)',
    ]);
  });

  test('fails with exit 2 when remote hub does not advertise profile_status', async () => {
    const server = startFakeHub({ capabilities: [] });
    servers.push(server);

    await expect(fetchRemoteProfileStatus('127.0.0.1', server.port ?? 0)).rejects.toBeInstanceOf(
      RemoteProfileStatusUnsupported,
    );

    const err: string[] = [];
    const code = await runProfileCommand(
      ['ls', '--host=127.0.0.1', `--port=${server.port}`],
      { entries: {}, notices: [] },
      { out: () => {}, err: (l) => err.push(l), isTerminal: () => false },
    );
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('profile');
  });

  test('surfaces profiles_invalid refusal from remote hub', async () => {
    const server = startFakeHub({ refused: 'profiles_invalid' });
    servers.push(server);

    const err: string[] = [];
    const code = await runProfileCommand(
      ['ls', '--host', '127.0.0.1', '--port', String(server.port)],
      { entries: {}, notices: [] },
      { out: () => {}, err: (l) => err.push(l), isTerminal: () => false },
    );
    expect(code).toBe(1);
    expect(err[0]).toContain("This machine's profile settings have an error");
  });

  test('validates --host and --port flags on profile ls', async () => {
    const err: string[] = [];
    const code1 = await runProfileCommand(
      ['ls', '--host'],
      { entries: {}, notices: [] },
      { out: () => {}, err: (l) => err.push(l), isTerminal: () => false },
    );
    expect(code1).toBe(1);
    expect(err[0]).toContain('--host requires a value');

    const err2: string[] = [];
    const code2 = await runProfileCommand(
      ['ls', '--host', '127.0.0.1', '--port', '99999'],
      { entries: {}, notices: [] },
      { out: () => {}, err: (l) => err2.push(l), isTerminal: () => false },
    );
    expect(code2).toBe(1);
    expect(err2[0]).toContain('Invalid port');

    const formatted = formatRemoteProfileStatus([
      {
        id: 'work',
        label: 'Work',
        isDefault: true,
        selectable: true,
        harnesses: [
          { harness: 'claude', expects: 'subscription', login: 'unknown', reason: 'timeout' },
        ],
      },
    ]);
    expect(formatted).toEqual([
      'work  Work (machine default) [selectable]',
      '  claude: unknown (timeout)',
    ]);
  });

  test('uses separate response deadline and diagnostic after profile_status_request is sent', async () => {
    const slowOkHub = startFakeHub({
      responseDelayMs: 150,
      profiles: [
        {
          id: 'default',
          label: 'Default',
          isDefault: true,
          selectable: true,
          harnesses: [],
        },
      ],
    });
    servers.push(slowOkHub);

    // Response takes longer than connect timeout (80ms), but succeeds within response timeout (600ms).
    const result = await fetchRemoteProfileStatus('127.0.0.1', slowOkHub.port ?? 0, 80, 600);
    expect(result.profiles).toHaveLength(1);

    const timedOutHub = startFakeHub({ responseDelayMs: 250 });
    servers.push(timedOutHub);

    // Response exceeds response timeout (80ms) and reports a response-wait diagnostic (not connect).
    await expect(
      fetchRemoteProfileStatus('127.0.0.1', timedOutHub.port ?? 0, 500, 80),
    ).rejects.toThrow(
      `Timed out waiting for profile status from daemon at 127.0.0.1:${timedOutHub.port}`,
    );
  });
});
