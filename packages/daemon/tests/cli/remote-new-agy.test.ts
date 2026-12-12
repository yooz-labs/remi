/**
 * Remote session creation tests for Antigravity (`remi agy --host` and `remi new --host --harness agy`),
 * kept separate from `remote-new-client.test.ts` whose source SHA-256 is pinned by CI contract.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HarnessId, UUID } from '@remi/shared';
import { createCreateSessionResponse, createHelloAck } from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { createRemoteSession, runRemoteNew } from '../../src/cli/remote-new-client.ts';
import type { CreateSessionExtra } from '../../src/server/client-message-events.ts';
import { CLI_TS } from '../integration/hub-test-utils.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const SESSION = '66666666-6666-4666-8666-666666666666' as UUID;

describe('createRemoteSession and runRemoteNew for Antigravity (agy)', () => {
  let adapter: WebSocketAdapter;
  let port: number;
  let stateDir: string;
  let savedHome: string | undefined;
  let offered: readonly HarnessId[] | undefined;
  let notice: string | undefined;
  let requests: Array<{ directory: string | undefined; extra: CreateSessionExtra | undefined }>;

  beforeAll(async () => {
    port = await reserveRange(1);
    adapter = new WebSocketAdapter(
      { port },
      {
        onConnect: (connectionId) => {
          adapter.sendRaw(
            connectionId,
            createHelloAck('1.0.0', null, offered === undefined ? {} : { harnesses: offered }),
          );
        },
        onCreateSessionRequest: (connectionId, directory, requestId, extra) => {
          requests.push({ directory, extra });
          adapter.sendRaw(
            connectionId,
            createCreateSessionResponse(true, requestId, SESSION, undefined, port, notice),
          );
        },
      },
    );
    await adapter.start();
  });

  afterAll(async () => {
    await adapter.stop();
  });

  beforeEach(() => {
    requests = [];
    offered = undefined;
    notice = undefined;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-remote-new-agy-'));
    savedHome = process.env['REMI_HOME'];
    process.env['REMI_HOME'] = stateDir;
  });

  afterEach(() => {
    if (savedHome === undefined) Reflect.deleteProperty(process.env, 'REMI_HOME');
    else process.env['REMI_HOME'] = savedHome;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const create = (harness?: HarnessId, args: readonly string[] = []) =>
    createRemoteSession('localhost', port, '/work/project', 5000, harness, args);

  test('an agy request reaches a daemon that lists agy and is refused otherwise', async () => {
    offered = ['claude', 'agy'];
    const result = await create('agy', ['--model', 'gemini-2.5-pro', '--mode', 'plan']);
    expect(result).toEqual({ sessionId: SESSION, port });
    expect(requests).toEqual([
      {
        directory: '/work/project',
        extra: { harness: 'agy', args: ['--model', 'gemini-2.5-pro', '--mode', 'plan'] },
      },
    ]);

    requests = [];
    offered = ['claude', 'codex'];
    await expect(create('agy')).rejects.toThrow('does not offer agy');
    expect(requests).toEqual([]);

    offered = undefined;
    await expect(create('agy')).rejects.toThrow('does not offer agy');
    expect(requests).toEqual([]);
  });

  test('runRemoteNew prints Antigravity headless notice condition without duplicating remi attach', async () => {
    offered = ['claude', 'agy'];
    notice = [
      'Antigravity was started without a terminal; it may be waiting at a prompt.',
      `If it does not respond, \`remi attach <host>:${port}/66666666\` shows it.`,
    ].join('\n');

    const lines: string[] = [];
    const attached: unknown[] = [];
    const result = await runRemoteNew(
      { host: 'localhost', port, directory: '/work/project', timeout: 5000, harness: 'agy' },
      {
        attach: async (options) => {
          attached.push(options);
          return { exitCode: 0, reason: 'detached' as const };
        },
        err: (line) => lines.push(line),
      },
    );
    expect(lines).toEqual([
      `Creating session on localhost:${port}...`,
      'Session created: 66666666',
      'Antigravity was started without a terminal; it may be waiting at a prompt.',
      'Attaching...',
    ]);
    expect(lines.join('\n')).not.toContain('remi attach');
    expect(attached).toEqual([{ host: 'localhost', port, sessionId: SESSION }]);
    expect(result.exitCode).toBe(0);
  });

  test('CLI remi agy --host exits 1 cleanly when the daemon does not offer agy', async () => {
    offered = ['claude'];
    const proc = Bun.spawn(
      [process.execPath, CLI_TS, 'agy', '--host', 'localhost', '--port', String(port)],
      {
        env: { ...process.env, HOME: stateDir, REMI_HOME: stateDir },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stderr, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exit).toBe(1);
    expect(stderr).toContain('does not offer agy');
    expect(requests).toEqual([]);
  }, 60000);
});
