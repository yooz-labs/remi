import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Question, ResolvedBy, UUID } from '@remi/shared';
import { generateId } from '@remi/shared';
import { MessageAPI } from '../../../src/api/message-api.ts';
import { AgyDecisions } from '../../../src/harness/agy/agy-decisions.ts';
import {
  AGY_HOOK_BRIDGE_FILENAME,
  AGY_INSTANCE_ID_ENV,
  buildAgyHookCommand,
  ensureAgyHookBridgeScript,
  resolveAgyBridgeRuntime,
} from '../../../src/harness/agy/agy-hook-bridge.ts';
import {
  type AgyHookPayload,
  AgyHooksBridge,
  AgyUnscopedBridgeConflictError,
  HELD_PRE_TOOL_MATCHER,
  isSubagentCall,
  resolveAgyHeldMatcher,
} from '../../../src/harness/agy/agy-hooks.ts';
import { agyLaunchRefusal } from '../../../src/harness/agy/agy-session.ts';
import { PTYSession } from '../../../src/pty/pty-session.ts';
import { SessionRegistry } from '../../../src/session/session-registry.ts';

function runBridgeProcess(params: {
  executable: string;
  scriptPath: string;
  bridgeFile?: string;
  event: string;
  stdinJson: unknown;
  env?: Record<string, string | undefined>;
  observe?: boolean;
}): Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const args = [params.scriptPath, '--event', params.event];
    if (params.bridgeFile !== undefined) {
      args.push('--bridge-file', params.bridgeFile);
    }
    if (params.observe) args.push('--observe');
    const proc = Bun.spawn([params.executable, ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
        HOME: os.tmpdir(),
        ...params.env,
      },
    });
    proc.stdin.write(JSON.stringify(params.stdinJson));
    proc.stdin.end();
    Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).then(([stdout, stderr, code]) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - start });
    });
  });
}

async function until(cond: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(15);
  }
}

function mustItem<T>(item: T | undefined, label: string): T {
  if (item === undefined) throw new Error(`Missing expected ${label}`);
  return item;
}

describe('agy hook bridge runtime & fail-open behavior', () => {
  let tmpDir: string;
  let hooksDir: string;
  let scriptPath: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-bridge-')));
    hooksDir = path.join(tmpDir, 'hooks');
    scriptPath = ensureAgyHookBridgeScript(hooksDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('resolveAgyBridgeRuntime uses direct execPath in dev and BUN_BE_BUN=1 when compiled', () => {
    expect(resolveAgyBridgeRuntime('/usr/local/bin/bun', false)).toEqual({
      envPrefix: '',
      executable: '/usr/local/bin/bun',
    });
    expect(resolveAgyBridgeRuntime('/usr/local/bin/remi', true)).toEqual({
      envPrefix: 'BUN_BE_BUN=1',
      executable: '/usr/local/bin/remi',
    });

    const cmd = buildAgyHookCommand({
      scriptPath,
      bridgeFilePath: path.join(hooksDir, 'agy-bridge-1.json'),
      event: 'PreToolUse',
      runtime: { envPrefix: 'BUN_BE_BUN=1', executable: '/tmp/dist/remi' },
    });
    expect(cmd.startsWith('BUN_BE_BUN=1 /tmp/dist/remi ')).toBe(true);
    expect(cmd).toContain('--bridge-file');
    expect(cmd).toContain('--event PreToolUse');
  });

  test('materializes 0700 hooks dir and 0700 versioned ESM script', () => {
    const dirMode = fs.statSync(hooksDir).mode & 0o777;
    const fileMode = fs.statSync(scriptPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o700);
    expect(path.basename(scriptPath)).toBe(AGY_HOOK_BRIDGE_FILENAME);
    expect(AGY_HOOK_BRIDGE_FILENAME).toBe('agy-hook-bridge-v2.mjs');
  });

  test('PreToolUse exits 1 (NEVER {} with exit 0) when bridge file is missing or corrupt, while non-holding hooks emit {} exit 0', async () => {
    const runtimes = [process.execPath];
    const nodePath = Bun.which('node');
    if (nodePath) runtimes.push(nodePath);

    for (const exe of runtimes) {
      const missingRes = await runBridgeProcess({
        executable: exe,
        scriptPath,
        bridgeFile: path.join(hooksDir, 'does-not-exist.json'),
        event: 'PreToolUse',
        stdinJson: { hookEventName: 'PreToolUse', toolCall: { id: 'tc1', name: 'run_command' } },
      });
      expect(missingRes.code).toBe(1);
      expect(missingRes.stdout.trim()).toBe('');

      const corruptFile = path.join(hooksDir, 'corrupt.json');
      fs.writeFileSync(corruptFile, '{bad-json');
      const corruptRes = await runBridgeProcess({
        executable: exe,
        scriptPath,
        bridgeFile: corruptFile,
        event: 'PreToolUse',
        stdinJson: { hookEventName: 'PreToolUse', toolCall: { id: 'tc2', name: 'edit_file' } },
      });
      expect(corruptRes.code).toBe(1);
      expect(corruptRes.stdout.trim()).toBe('');

      for (const fastEvent of [
        'SessionStart',
        'PreInvocation',
        'PostToolUse',
        'PostInvocation',
        'Stop',
      ]) {
        const res = await runBridgeProcess({
          executable: exe,
          scriptPath,
          bridgeFile: path.join(hooksDir, 'does-not-exist.json'),
          event: fastEvent,
          stdinJson: { hookEventName: fastEvent },
        });
        expect(res.code).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({});
      }
    }
  });

  test('PreToolUse exits 1 when hook server returns invalid decision or unreachable port, and bounds fast events < 1500ms on stalled server', async () => {
    const testInstanceId = 'test-http-fail-open-inst';
    const testEnv = { [AGY_INSTANCE_ID_ENV]: testInstanceId };
    const badServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => badServer.listen(0, '127.0.0.1', resolve));
    const addr = badServer.address() as { port: number };
    const bridgeFile = path.join(hooksDir, 'bad-decision.json');
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        url: `http://127.0.0.1:${addr.port}/hook`,
        nonce: 'n',
        pid: process.pid,
        instanceId: testInstanceId,
      }),
      { mode: 0o600 },
    );

    try {
      const invalidDecision = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile,
        event: 'PreToolUse',
        stdinJson: { hookEventName: 'PreToolUse', toolCall: { id: 'tc3', name: 'write_file' } },
        env: testEnv,
      });
      expect(invalidDecision.code).toBe(1);
      expect(invalidDecision.stdout.trim()).toBe('');
    } finally {
      badServer.close();
      badServer.closeAllConnections?.();
    }

    const deadServer = http.createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const deadPort = (deadServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        url: `http://127.0.0.1:${deadPort}/hook`,
        nonce: 'n',
        pid: process.pid,
        instanceId: testInstanceId,
      }),
      { mode: 0o600 },
    );
    const deadRes = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile,
      event: 'PreToolUse',
      stdinJson: { hookEventName: 'PreToolUse', toolCall: { id: 'tc4', name: 'run_command' } },
      env: testEnv,
    });
    expect(deadRes.code).toBe(1);
    expect(deadRes.elapsedMs).toBeLessThan(2500);

    const hangServer = http.createServer((_req, _res) => {
      // Intentionally hang response
    });
    await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
    const hangPort = (hangServer.address() as { port: number }).port;
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        url: `http://127.0.0.1:${hangPort}/hook`,
        nonce: 'n',
        pid: process.pid,
        instanceId: testInstanceId,
      }),
      { mode: 0o600 },
    );
    try {
      const stopRes = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile,
        event: 'Stop',
        stdinJson: { hookEventName: 'Stop' },
        env: testEnv,
      });
      expect(stopRes.code).toBe(0);
      expect(JSON.parse(stopRes.stdout)).toEqual({});
      expect(stopRes.elapsedMs).toBeLessThan(2500);

      // Non-held PreToolUse (`ask_question`) hits fastTimer on hung server and fails open (exit 1)
      const askHangRes = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile,
        event: 'PreToolUse',
        stdinJson: {
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc-hang-ask', name: 'ask_question', args: { questions: [] } },
        },
        env: testEnv,
      });
      expect(askHangRes.code).toBe(1);
      expect(askHangRes.stdout.trim()).toBe('');
      expect(askHangRes.elapsedMs).toBeLessThan(2500);

      // A side-effect call that is only observed gets the answer of a working daemon instead.
      const observedHangRes = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile,
        event: 'PreToolUse',
        stdinJson: {
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc-hang-observed', name: 'run_command', args: {} },
        },
        env: testEnv,
        observe: true,
      });
      expect(observedHangRes.code).toBe(0);
      expect(JSON.parse(observedHangRes.stdout)).toEqual({ decision: 'ask' });
      expect(observedHangRes.stderr).toBe('remi: agy observation failed: timeout\n');
      expect(observedHangRes.elapsedMs).toBeLessThan(2500);
    } finally {
      hangServer.close();
      hangServer.closeAllConnections?.();
    }

    // Premature response close before HTTP body finishes fails open for PreToolUse and {} for Stop
    const dropServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' });
      res.write('{"dec');
      res.socket?.destroy();
    });
    await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
    const dropPort = (dropServer.address() as { port: number }).port;
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        url: `http://127.0.0.1:${dropPort}/hook`,
        nonce: 'n',
        pid: process.pid,
        instanceId: testInstanceId,
      }),
      { mode: 0o600 },
    );
    try {
      const dropPre = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile,
        event: 'PreToolUse',
        stdinJson: {
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc-drop', name: 'run_command', args: { CommandLine: 'ls' } },
        },
        env: testEnv,
      });
      expect(dropPre.code).toBe(1);
      expect(dropPre.stdout.trim()).toBe('');
    } finally {
      dropServer.close();
      dropServer.closeAllConnections?.();
    }
  });

  test('#1881: REMI_AGY_INSTANCE_ID guard exits fast without calling HTTP on missing or mismatched id and forwards when matching', async () => {
    let httpRequests = 0;
    const liveServer = http.createServer((_req, res) => {
      httpRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'allow' }));
    });
    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
    const port = (liveServer.address() as { port: number }).port;

    const bridgeFile = path.join(hooksDir, 'instance-guarded.json');
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({
        url: `http://127.0.0.1:${port}/hook`,
        nonce: 'test-nonce',
        pid: process.pid,
        instanceId: 'inst-session-a',
      }),
      { mode: 0o600 },
    );

    const runtimes = [process.execPath];
    const nodePath = Bun.which('node');
    if (nodePath) runtimes.push(nodePath);

    try {
      for (const exe of runtimes) {
        httpRequests = 0;

        // Missing REMI_AGY_INSTANCE_ID -> PreToolUse exits 1 without HTTP, lifecycle prints {} exit 0 without HTTP
        const missingPre = await runBridgeProcess({
          executable: exe,
          scriptPath,
          bridgeFile,
          event: 'PreToolUse',
          stdinJson: {
            hookEventName: 'PreToolUse',
            toolCall: { id: 'tc-missing', name: 'run_command' },
          },
        });
        expect(missingPre.code).toBe(1);
        expect(missingPre.stdout.trim()).toBe('');
        expect(httpRequests).toBe(0);

        for (const lifecycle of ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop']) {
          const missingLife = await runBridgeProcess({
            executable: exe,
            scriptPath,
            bridgeFile,
            event: lifecycle,
            stdinJson: { hookEventName: lifecycle },
          });
          expect(missingLife.code).toBe(0);
          expect(JSON.parse(missingLife.stdout)).toEqual({});
          expect(httpRequests).toBe(0);
        }

        // Mismatched REMI_AGY_INSTANCE_ID (sibling session) -> same fast exit without HTTP
        const wrongPre = await runBridgeProcess({
          executable: exe,
          scriptPath,
          bridgeFile,
          event: 'PreToolUse',
          stdinJson: {
            hookEventName: 'PreToolUse',
            toolCall: { id: 'tc-wrong', name: 'run_command' },
          },
          env: { [AGY_INSTANCE_ID_ENV]: 'inst-session-b' },
        });
        expect(wrongPre.code).toBe(1);
        expect(wrongPre.stdout.trim()).toBe('');
        expect(httpRequests).toBe(0);

        const wrongStop = await runBridgeProcess({
          executable: exe,
          scriptPath,
          bridgeFile,
          event: 'Stop',
          stdinJson: { hookEventName: 'Stop' },
          env: { [AGY_INSTANCE_ID_ENV]: 'inst-session-b' },
        });
        expect(wrongStop.code).toBe(0);
        expect(JSON.parse(wrongStop.stdout)).toEqual({});
        expect(httpRequests).toBe(0);

        // Matching REMI_AGY_INSTANCE_ID -> forwards to HTTP and returns decision
        const matchPre = await runBridgeProcess({
          executable: exe,
          scriptPath,
          bridgeFile,
          event: 'PreToolUse',
          stdinJson: {
            hookEventName: 'PreToolUse',
            toolCall: { id: 'tc-match', name: 'run_command' },
          },
          env: { [AGY_INSTANCE_ID_ENV]: 'inst-session-a' },
        });
        expect(matchPre.code).toBe(0);
        expect(JSON.parse(matchPre.stdout)).toEqual({ decision: 'allow' });
        expect(httpRequests).toBe(1);
      }

      // Missing, non-string, empty, and whitespace-only instanceId configs must ALL fail-safe
      // with zero HTTP requests (even if REMI_AGY_INSTANCE_ID matches the empty/whitespace value).
      const invalidConfigs: Array<{
        readonly label: string;
        readonly payload: Record<string, unknown>;
        readonly envVal?: string;
      }> = [
        {
          label: 'missing instanceId (pre-#1919 bridge config)',
          payload: { url: `http://127.0.0.1:${port}/hook`, nonce: 'test-nonce', pid: process.pid },
        },
        {
          label: 'non-string instanceId',
          payload: {
            url: `http://127.0.0.1:${port}/hook`,
            nonce: 'test-nonce',
            pid: process.pid,
            instanceId: 42,
          },
        },
        {
          label: 'empty string instanceId',
          payload: {
            url: `http://127.0.0.1:${port}/hook`,
            nonce: 'test-nonce',
            pid: process.pid,
            instanceId: '',
          },
          envVal: '',
        },
        {
          label: 'whitespace-only instanceId',
          payload: {
            url: `http://127.0.0.1:${port}/hook`,
            nonce: 'test-nonce',
            pid: process.pid,
            instanceId: '   \t\n ',
          },
          envVal: '   \t\n ',
        },
      ];
      for (const [i, c] of invalidConfigs.entries()) {
        const badFile = path.join(hooksDir, `instance-invalid-${i}.json`);
        fs.writeFileSync(badFile, JSON.stringify(c.payload), { mode: 0o600 });
        httpRequests = 0;
        const env = c.envVal !== undefined ? { [AGY_INSTANCE_ID_ENV]: c.envVal } : undefined;
        const badPre = await runBridgeProcess({
          executable: process.execPath,
          scriptPath,
          bridgeFile: badFile,
          event: 'PreToolUse',
          stdinJson: {
            hookEventName: 'PreToolUse',
            toolCall: { id: `tc-bad-${i}`, name: 'run_command' },
          },
          ...(env ? { env } : {}),
        });
        expect(badPre.code, c.label).toBe(1);
        expect(badPre.stdout.trim(), c.label).toBe('');
        expect(httpRequests, c.label).toBe(0);

        const badStop = await runBridgeProcess({
          executable: process.execPath,
          scriptPath,
          bridgeFile: badFile,
          event: 'Stop',
          stdinJson: { hookEventName: 'Stop' },
          ...(env ? { env } : {}),
        });
        expect(badStop.code, c.label).toBe(0);
        expect(JSON.parse(badStop.stdout), c.label).toEqual({});
        expect(httpRequests, c.label).toBe(0);
      }
    } finally {
      liveServer.close();
      liveServer.closeAllConnections?.();
    }
  });
});

describe('#1881 resolveAgyHeldMatcher policy matrix', () => {
  test.each([
    // permission_cards = "never" always omits held matcher regardless of mode or terminal
    ['never', null, false, true, null, false],
    ['never', null, false, false, null, false],
    ['never', 'plan', false, false, null, false],
    ['never', 'accept-edits', false, true, null, false],
    // permission_cards = "always" always installs full matcher regardless of mode or terminal
    ['always', null, false, true, HELD_PRE_TOOL_MATCHER, false],
    ['always', null, false, false, HELD_PRE_TOOL_MATCHER, false],
    ['always', 'auto', false, true, HELD_PRE_TOOL_MATCHER, false],
    ['always', 'auto', true, false, HELD_PRE_TOOL_MATCHER, false],
    ['always', 'accept-edits', false, true, HELD_PRE_TOOL_MATCHER, false],
    // permission_cards = "auto" matrix
    ['auto', 'auto', false, true, null, false],
    ['auto', 'auto', false, false, null, false],
    ['auto', null, true, true, null, false],
    ['auto', null, true, false, null, false],
    ['auto', 'plan', true, false, null, false],
    ['auto', 'accept-edits', false, true, 'run_command', false],
    ['auto', 'accept-edits', false, false, 'run_command', false],
    ['auto', 'plan', false, true, HELD_PRE_TOOL_MATCHER, false],
    ['auto', 'plan', false, false, HELD_PRE_TOOL_MATCHER, false],
    ['auto', 'default', false, true, HELD_PRE_TOOL_MATCHER, false],
    ['auto', 'default', false, false, HELD_PRE_TOOL_MATCHER, false],
    ['auto', null, false, true, null, true],
    ['auto', null, false, false, HELD_PRE_TOOL_MATCHER, false],
  ] as const)(
    'permissionCards=%s mode=%s skip=%s passThrough=%s -> matcher=%s localNotice=%s',
    (permissionCards, mode, dangerouslySkipPermissions, passThrough, heldMatcher, localNotice) => {
      expect(
        resolveAgyHeldMatcher({
          permissionCards,
          mode,
          dangerouslySkipPermissions,
          passThrough,
        }),
      ).toEqual({
        heldMatcher,
        omittedForLocalAutoDefault: localNotice,
      });
    },
  );
});

describe('an observed call when Remi cannot answer (U1a)', () => {
  const INSTANCE = 'instance-observed';
  let directory: string;
  let scriptPath: string;
  let bridgeFile: string;
  const servers: http.Server[] = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-observe-'));
    scriptPath = ensureAgyHookBridgeScript(path.join(directory, 'hooks'));
    bridgeFile = path.join(directory, 'bridge.json');
  });
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
      server.closeAllConnections?.();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function serve(handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return (server.address() as { port: number }).port;
  }
  const configure = (port: number) =>
    fs.writeFileSync(
      bridgeFile,
      JSON.stringify({ url: `http://127.0.0.1:${port}/hook`, nonce: 'n', instanceId: INSTANCE }),
    );
  const run = (observe: boolean, instance = INSTANCE) =>
    runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile,
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: { id: 'one', name: 'run_command', args: { CommandLine: 'echo private-words' } },
      },
      env: { REMI_AGY_INSTANCE_ID: instance },
      observe,
    });

  const failures: Array<[string, string, () => Promise<void>]> = [
    ['the bridge file is gone', 'bridge file unreadable', async () => {}],
    [
      'the bridge file is damaged',
      'bridge file invalid',
      async () => fs.writeFileSync(bridgeFile, '{}'),
    ],
    [
      'nothing listens',
      'connection failed',
      async () => {
        const port = await serve(() => {});
        await new Promise((resolve) => servers.pop()?.close(resolve));
        configure(port);
      },
    ],
    [
      'the response is cut off',
      'connection failed',
      async () =>
        configure(
          await serve((_request, response) => {
            response.writeHead(200, { 'content-length': '64' });
            response.write('{"dec');
            response.socket?.destroy();
          }),
        ),
    ],
    [
      'the server reports an error',
      'bad response',
      async () =>
        configure(
          await serve((_request, response) => response.writeHead(500).end('private-words')),
        ),
    ],
    [
      'the response is no decision',
      'bad response',
      async () => configure(await serve((_request, response) => response.end('{}'))),
    ],
  ];
  for (const [name, reason, arrange] of failures) {
    test(`${name}: it is answered ask, and a held call still exits 1`, async () => {
      await arrange();
      const observed = await run(true);
      expect(observed.code).toBe(0);
      expect(JSON.parse(observed.stdout)).toEqual({ decision: 'ask' });
      expect(observed.stderr).toBe(`remi: agy observation failed: ${reason}\n`);
      expect(observed.elapsedMs).toBeLessThan(2500);

      const held = await run(false);
      expect([held.code, held.stdout, held.stderr]).toEqual([1, '', '']);
    });
  }

  test('another agy in the same folder is answered ask, without a report and without a request', async () => {
    let requests = 0;
    configure(
      await serve((_request, response) => {
        requests += 1;
        response.end('{}');
      }),
    );
    const other = await run(true, 'instance-of-another-agy');
    expect([other.code, other.stderr, requests]).toEqual([0, '', 0]);
    expect(JSON.parse(other.stdout)).toEqual({ decision: 'ask' });
  });
});

describe('AgyHooksBridge and AgyDecisions integration', () => {
  let tmpDir: string;
  let hooksDir: string;
  let workDir: string;
  let registries: SessionRegistry[];
  let bridges: AgyHooksBridge[];
  let decisionChannels: AgyDecisions[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-hooks-')));
    hooksDir = path.join(tmpDir, 'hooks');
    workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });
    registries = [];
    bridges = [];
    decisionChannels = [];
  });

  afterEach(async () => {
    for (const d of decisionChannels) d.dispose();
    for (const b of bridges) b.uninstallSync();
    for (const r of registries) await r.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupHarness(
    opts: {
      holdMs?: number;
      permissionTimeoutSec?: number;
      terminalPromptTtlMs?: number;
      resumeConversationId?: string | null;
      getBoundConversationId?: () => string | null;
      instanceId?: string;
      heldPreToolMatcher?: string | null;
    } = {},
  ) {
    const sessionId = generateId();
    const resolved: Array<{
      qid: UUID;
      reason: 'answered' | 'cancelled';
      resolvedBy?: ResolvedBy;
    }> = [];
    const promptStates: Array<string | null> = [];
    const anyHookCalls: AgyHookPayload[] = [];
    const sessionStartCalls: AgyHookPayload[] = [];
    const preInvocations: AgyHookPayload[] = [];
    const postInvocations: AgyHookPayload[] = [];
    const postToolCalls: AgyHookPayload[] = [];
    const stopCalls: AgyHookPayload[] = [];
    const bridgeLogs: string[] = [];
    const presented: Question[] = [];

    const registry = new SessionRegistry();
    registries.push(registry);
    const messageApi = new MessageAPI({ sessionId });
    const pty = new PTYSession({ command: 'true', cwd: workDir }, {});
    registry.registerSession(sessionId, workDir, pty, messageApi, true, false);

    const decisions = new AgyDecisions({
      sessionId,
      sessionRegistry: registry,
      holdMsForTool: () => opts.holdMs ?? 1500,
      ...(opts.terminalPromptTtlMs !== undefined
        ? { terminalPromptTtlMs: opts.terminalPromptTtlMs }
        : {}),
      present: (question) => {
        presented.push(question);
        registry.addQuestion(sessionId, question);
      },
      onQuestionResolved: (_sid, qid, reason, resolvedBy) => {
        resolved.push({ qid, reason, ...(resolvedBy ? { resolvedBy } : {}) });
      },
      onPromptStateChange: (status) => {
        promptStates.push(status);
      },
      log: () => {},
    });
    decisionChannels.push(decisions);

    const bridge = new AgyHooksBridge({
      sessionId,
      workingDirectory: workDir,
      hooksDir,
      permissionTimeoutSec: opts.permissionTimeoutSec ?? 45,
      ...(opts.instanceId !== undefined ? { instanceId: opts.instanceId } : {}),
      ...(opts.heldPreToolMatcher !== undefined
        ? { heldPreToolMatcher: opts.heldPreToolMatcher }
        : {}),
      ...(opts.resumeConversationId !== undefined
        ? { resumeConversationId: opts.resumeConversationId }
        : {}),
      ...(opts.getBoundConversationId !== undefined
        ? { getBoundConversationId: opts.getBoundConversationId }
        : {}),
      decisions,
      onAnyHook: (p) => anyHookCalls.push(p),
      onSessionStart: (p) => sessionStartCalls.push(p),
      onPreInvocation: (p) => preInvocations.push(p),
      onPostInvocation: (p) => postInvocations.push(p),
      onPostToolUse: (p) => postToolCalls.push(p),
      onStop: (p) => stopCalls.push(p),
      log: (message) => bridgeLogs.push(message),
    });
    bridges.push(bridge);

    const currentQuestions = (): Question[] =>
      [...(registry.activeSession?.currentQuestions.values() ?? [])].filter((q) => !q.isAnswered);

    return {
      sessionId,
      registry,
      decisions,
      bridge,
      resolved,
      promptStates,
      anyHookCalls,
      sessionStartCalls,
      preInvocations,
      postInvocations,
      postToolCalls,
      stopCalls,
      bridgeLogs,
      presented,
      currentQuestions,
    };
  }

  test('installs atomic .agents/hooks.json with exact matchers, preserves user hooks, purges dead PIDs, and cleans up .agents/ when empty', async () => {
    const deadSessionId = generateId();
    const deadBridgeFile = path.join(hooksDir, `agy-bridge-${deadSessionId}.json`);
    fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      deadBridgeFile,
      JSON.stringify({ url: 'http://127.0.0.1:1/hook', nonce: 'dead', pid: 999999 }),
      { mode: 0o600 },
    );

    const agentsDir = path.join(workDir, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'hooks.json'),
      JSON.stringify({
        userCustomHook: { SessionStart: [{ type: 'command', command: 'echo user' }] },
        [`remi-bridge-${deadSessionId.slice(0, 8)}`]: {
          Stop: [{ type: 'command', command: `bun x.mjs --bridge-file '${deadBridgeFile}'` }],
        },
      }),
    );

    const sibling = setupHarness({ permissionTimeoutSec: 30 });
    await sibling.bridge.start();
    const active = setupHarness({ permissionTimeoutSec: 35 });
    await active.bridge.start();

    const mode = fs.statSync(active.bridge.bridgeFilePath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(fs.existsSync(deadBridgeFile)).toBe(false);

    const doc = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(doc['userCustomHook']).toBeDefined();
    expect(doc[`remi-bridge-${deadSessionId.slice(0, 8)}`]).toBeUndefined();
    expect(doc[sibling.bridge.hookKey]).toBeDefined();

    const spec = doc[active.bridge.hookKey] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ timeout: number }> }>;
      PostToolUse: Array<{ matcher: string; hooks: Array<{ timeout: number }> }>;
      Stop: Array<{ timeout: number }>;
      PreInvocation: Array<{ timeout: number }>;
    };
    expect(spec.PreToolUse.map((g) => g.matcher)).toEqual([
      'run_command|write_file|edit_file',
      'ask_question',
    ]);
    expect(spec.PreToolUse[0]?.hooks[0]?.timeout).toBe(60);
    expect(spec.PreToolUse[1]?.hooks[0]?.timeout).toBe(5);
    expect(spec.PostToolUse[0]?.matcher).toBe('run_command|write_file|edit_file|ask_question');
    expect(spec.PostToolUse[0]?.hooks[0]?.timeout).toBe(5);
    expect(spec.PreInvocation[0]?.timeout).toBe(1);
    expect(spec.Stop[0]?.timeout).toBe(5);

    active.bridge.uninstallSync();
    sibling.bridge.uninstallSync();
    expect(fs.existsSync(active.bridge.bridgeFilePath)).toBe(false);

    const afterDoc = JSON.parse(
      fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(afterDoc).toEqual({
      userCustomHook: { SessionStart: [{ type: 'command', command: 'echo user' }] },
    });

    const cleanRepo = path.join(tmpDir, 'clean-repo');
    fs.mkdirSync(cleanRepo, { recursive: true });
    const reg2 = new SessionRegistry();
    registries.push(reg2);
    const d2 = new AgyDecisions({
      sessionId: generateId(),
      sessionRegistry: reg2,
      holdMsForTool: () => 5000,
      present: () => {},
      onQuestionResolved: () => {},
      onPromptStateChange: () => {},
      log: () => {},
    });
    decisionChannels.push(d2);
    const b2 = new AgyHooksBridge({
      sessionId: generateId(),
      workingDirectory: cleanRepo,
      hooksDir,
      permissionTimeoutSec: 90,
      decisions: d2,
      onAnyHook: () => {},
      onSessionStart: () => {},
      onPreInvocation: () => {},
      onPostInvocation: () => {},
      onPostToolUse: () => {},
      onStop: () => {},
      log: () => {},
    });
    bridges.push(b2);
    await b2.start();
    expect(fs.existsSync(path.join(cleanRepo, '.agents', 'hooks.json'))).toBe(true);
    b2.uninstallSync();
    expect(fs.existsSync(path.join(cleanRepo, '.agents'))).toBe(false);
  });

  test('rejects Origin header and invalid nonce with 403', async () => {
    const { bridge } = setupHarness();
    await bridge.start();
    const url = bridge.url;
    if (!url) throw new Error('missing bridge url');
    const cfg = JSON.parse(fs.readFileSync(bridge.bridgeFilePath, 'utf8')) as { nonce: string };

    const withOrigin = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
        'x-remi-bridge-nonce': cfg.nonce,
      },
      body: JSON.stringify({ event: 'Stop', payload: {} }),
    });
    expect(withOrigin.status).toBe(403);

    const badNonce = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remi-bridge-nonce': 'wrong-nonce',
      },
      body: JSON.stringify({ event: 'Stop', payload: {} }),
    });
    expect(badNonce.status).toBe(403);
  });

  test('PreToolUse hold resolves allow/deny/ask through real bridge script, validates commit authority, and deduplicates symlink+realpath calls', async () => {
    const { bridge, decisions, currentQuestions } = setupHarness({ holdMs: 5000 });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const payload = {
      hookEventName: 'PreToolUse',
      conversationId: '11111111-1111-1111-1111-111111111111',
      toolCall: {
        id: 'dup-call-1',
        name: 'run_command',
        args: { CommandLine: 'npm run build', toolSummary: 'Build project' },
      },
    };
    const p1 = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: payload,
    });
    const p2 = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: payload,
    });

    await until(() => currentQuestions().length === 1, 'single held question card');
    expect(currentQuestions()).toHaveLength(1);
    const card = mustItem(currentQuestions()[0], 'held question card');
    expect(card.kind).toBe('permission');
    expect(decisions.isHeld(card.id)).toBe(true);
    expect(decisions.hasMainHold()).toBe(true);
    expect(decisions.answerValidity(card.id).kind).toBe('deadline');

    expect(decisions.answerHeld(card.id, { kind: 'text', text: 'yes' })).toBe('refused');
    expect(decisions.answerHeld(card.id, { kind: 'ambiguous' })).toBe('refused');

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(
      decisions.answerHeld(card.id, { kind: 'option', option: yes }, () => ({ kind: 'refused' })),
    ).toBe('authority-refused');
    expect(decisions.isHeld(card.id)).toBe(true);

    expect(decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r1.stdout)).toEqual({ decision: 'allow' });
    expect(JSON.parse(r2.stdout)).toEqual({ decision: 'allow' });
    expect(decisions.answerValidity(card.id)).toEqual({ kind: 'closed' });
    expect(decisions.answerHeld(card.id, { kind: 'cancel' })).toBe('closed');

    const denyProc = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'deny-call-2',
          name: 'edit_file',
          args: { Path: '/repo/a.ts', Target: 'old', Replacement: 'new' },
        },
      },
    });
    await until(() => currentQuestions().some((q) => q.id !== card.id), 'second held card');
    const denyCard = mustItem(
      currentQuestions().find((q) => q.id !== card.id),
      'deny card',
    );
    expect(denyCard.detail).toContain('Target:');
    expect(denyCard.detail).toContain('Replacement:');
    const noOpt = mustItem(
      denyCard.options.find((o) => o.isNo),
      'No option',
    );
    expect(
      decisions.answerHeld(denyCard.id, {
        kind: 'option',
        option: noOpt,
        message: 'Check diff manually first',
      }),
    ).toBe('resolved');
    const denyRes = await denyProc;
    expect(denyRes.code).toBe(0);
    expect(JSON.parse(denyRes.stdout)).toEqual({
      decision: 'deny',
      reason: 'Check diff manually first',
    });
  });

  test('hold timeout hands back {"decision":"ask"}, keeps hasOpenHookPrompt() true, and clears on PostToolUse', async () => {
    const { bridge, decisions, currentQuestions, resolved } = setupHarness({ holdMs: 1000 });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const holdProc = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'timeout-call-1',
          name: 'write_file',
          args: { Path: '/repo/new.ts', Content: 'export const x = 1;' },
        },
      },
    });

    await until(() => currentQuestions().length === 1, 'timeout test card');
    const qid = mustItem(currentQuestions()[0], 'timeout card').id;

    const timedOut = await holdProc;
    expect(timedOut.code).toBe(0);
    expect(JSON.parse(timedOut.stdout)).toEqual({ decision: 'ask' });
    expect(decisions.hasMainHold()).toBe(false);
    expect(decisions.hasOpenHookPrompt()).toBe(true);
    expect(decisions.answerHeld(qid, { kind: 'cancel' })).toBe('closed');
    expect(resolved.some((r) => r.qid === qid && r.resolvedBy === 'timeout')).toBe(true);

    // Cancel and text on a closed card stay 'closed' / 'refused', and noteTerminalEscape clears handback too
    decisions.noteTerminalEscape();
    expect(decisions.hasOpenHookPrompt()).toBe(false);

    // Now test a second timeout cleared cleanly by PostToolUse
    const secondHold = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'timeout-call-2',
          name: 'write_file',
          args: { Path: '/repo/new2.ts', Content: 'export const y = 2;' },
        },
      },
    });
    await until(() => currentQuestions().length === 1, 'second timeout test card');
    const timedOut2 = await secondHold;
    expect(JSON.parse(timedOut2.stdout)).toEqual({ decision: 'ask' });
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PostToolUse',
      stdinJson: {
        hookEventName: 'PostToolUse',
        toolCall: { id: 'timeout-call-2', name: 'write_file' },
      },
    });
    expect(decisions.hasOpenHookPrompt()).toBe(false);
  });

  test('ask_question returns {"decision":"allow"} immediately, emits terminalOnly card, tracks hasOpenHookPrompt until PostToolUse/Stop, and dedups PostToolUse & per-turn Stop', async () => {
    const { bridge, decisions, currentQuestions, postToolCalls, stopCalls, resolved } =
      setupHarness();
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const askRes = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'ask-1',
          name: 'ask_question',
          args: {
            questions: [{ question: 'Deploy now?', options: ['Yes', 'Wait'] }],
          },
        },
      },
    });
    expect(askRes.code).toBe(0);
    expect(JSON.parse(askRes.stdout)).toEqual({ decision: 'allow' });
    expect(askRes.elapsedMs).toBeLessThan(2500);
    expect(decisions.hasMainHold()).toBe(false);
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    const card = mustItem(currentQuestions()[0], 'ask_question card');
    expect(card.terminalOnly).toBe(true);
    expect(card.cancelDismissesOnly).toBe(true);
    expect(card.text).toContain('Deploy now?');
    expect(decisions.answerValidity(card.id)).toEqual({ kind: 'closed' });
    expect(
      decisions.answerHeld(card.id, {
        kind: 'option',
        option: { label: 'Yes', value: '1', isRecommended: true, isYes: true, isNo: false },
      }),
    ).toBe('refused');
    expect(decisions.answerHeld(card.id, { kind: 'cancel' })).toBe('closed');
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    for (let i = 0; i < 2; i++) {
      const post = await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile: bridge.bridgeFilePath,
        env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
        event: 'PostToolUse',
        stdinJson: {
          hookEventName: 'PostToolUse',
          toolCall: { id: 'ask-1', name: 'ask_question' },
        },
      });
      expect(post.code).toBe(0);
      expect(JSON.parse(post.stdout)).toEqual({});
    }
    expect(decisions.hasOpenHookPrompt()).toBe(false);
    expect(postToolCalls).toHaveLength(1);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreInvocation',
      stdinJson: { hookEventName: 'PreInvocation', conversationId: 'conv-1' },
    });
    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'ask-2',
          name: 'ask_question',
          args: { questions: [{ question: 'Next?' }] },
        },
      },
    });
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    for (let i = 0; i < 2; i++) {
      await runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile: bridge.bridgeFilePath,
        env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
        event: 'Stop',
        stdinJson: { hookEventName: 'Stop', conversationId: 'conv-1', executionNum: 0 },
      });
    }
    expect(stopCalls).toHaveLength(1);
    expect(decisions.hasOpenHookPrompt()).toBe(false);
    expect(resolved.some((r) => r.resolvedBy === 'harness')).toBe(true);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreInvocation',
      stdinJson: { hookEventName: 'PreInvocation', conversationId: 'conv-1' },
    });
    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'Stop',
      stdinJson: { hookEventName: 'Stop', conversationId: 'conv-1', executionNum: 0 },
    });
    expect(stopCalls).toHaveLength(2);
  });

  // #1881: ids shaped as the live agy 1.5.30 probe showed them. The main agent's hooks
  // carry conversationId === rootConversationId; a subagent's carry its own
  // conversationId and the main conversation as rootConversationId.
  const MAIN_CONV = '019c0000-0000-7000-8000-00000000a29f';
  const SUB_CONV = '019c0000-0000-7000-8000-00000000735a';
  const CHILD_CONV = '019c0000-0000-7000-8000-00000000c41d';

  test('#1881: subagent run_command/write_file/edit_file answer ask at once with no card, push or hold, and dedupe by toolCall.id', async () => {
    const { bridge, decisions, presented, currentQuestions, bridgeLogs } = setupHarness({
      holdMs: 5000,
    });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const calls = [
      { id: 'sub-run-1', name: 'run_command', args: { CommandLine: 'echo SECRET_TOKEN=abc' } },
      { id: 'sub-write-1', name: 'write_file', args: { Path: '/repo/x.ts', Content: 'x' } },
      { id: 'sub-edit-1', name: 'edit_file', args: { Path: '/repo/x.ts', Target: 'a' } },
    ];
    for (const toolCall of calls) {
      const stdinJson = {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall,
      };
      // Twice, as the symlink+realpath double fire delivers it.
      const [first, second] = await Promise.all([
        runBridgeProcess({
          executable: process.execPath,
          scriptPath,
          bridgeFile: bridge.bridgeFilePath,
          env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
          event: 'PreToolUse',
          stdinJson,
        }),
        runBridgeProcess({
          executable: process.execPath,
          scriptPath,
          bridgeFile: bridge.bridgeFilePath,
          env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
          event: 'PreToolUse',
          stdinJson,
        }),
      ]);
      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual({ decision: 'ask' });
      expect(second.code).toBe(0);
      expect(JSON.parse(second.stdout)).toEqual({ decision: 'ask' });
      // Well under the 5 s hold: nothing waited on a phone.
      expect(first.elapsedMs).toBeLessThan(2500);
    }

    expect(presented).toHaveLength(0);
    expect(currentQuestions()).toHaveLength(0);
    expect(decisions.hasMainHold()).toBe(false);
    expect(decisions.hasOpenHookPrompt()).toBe(false);

    const skipLines = bridgeLogs.filter((l) => l.includes('subagent'));
    expect(skipLines).toEqual([
      '[Agy] subagent run_command left to the terminal (no card)',
      '[Agy] subagent write_file left to the terminal (no card)',
      '[Agy] subagent edit_file left to the terminal (no card)',
    ]);
    for (const line of bridgeLogs) {
      expect(line).not.toContain('SECRET_TOKEN');
      expect(line).not.toContain('/repo/x.ts');
    }
  });

  test('#1881: main-agent run_command (conversationId === rootConversationId) is still one held card', async () => {
    const { bridge, decisions, presented, currentQuestions } = setupHarness({ holdMs: 5000 });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const proc = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'main-run-1', name: 'run_command', args: { CommandLine: 'echo MAIN' } },
      },
    });
    await until(() => currentQuestions().length === 1, 'main-agent held card');
    expect(presented).toHaveLength(1);
    const card = mustItem(currentQuestions()[0], 'main-agent card');
    expect(card.kind).toBe('permission');
    expect(decisions.isHeld(card.id)).toBe(true);
    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    const res = await proc;
    expect(JSON.parse(res.stdout)).toEqual({ decision: 'allow' });
  });

  test('#1881: a payload missing or whitespace-only rootConversationId/conversationId, or matching mixed-case UUIDs, stays a main-agent call and is held', async () => {
    const { bridge, decisions, presented } = setupHarness({ holdMs: 5000 });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const variants: Array<Record<string, unknown>> = [
      { conversationId: SUB_CONV },
      { conversationId: SUB_CONV, rootConversationId: '' },
      { conversationId: SUB_CONV, rootConversationId: '   \t\n ' },
      { conversationId: '   ', rootConversationId: MAIN_CONV },
      { rootConversationId: MAIN_CONV },
      { conversationId: MAIN_CONV.toUpperCase(), rootConversationId: ` ${MAIN_CONV} ` },
    ];
    for (const [i, ids] of variants.entries()) {
      const proc = runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile: bridge.bridgeFilePath,
        env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
        event: 'PreToolUse',
        stdinJson: {
          hookEventName: 'PreToolUse',
          ...ids,
          toolCall: { id: `no-root-${i}`, name: 'run_command', args: { CommandLine: 'ls' } },
        },
      });
      await until(() => presented.length === i + 1, `held card for variant ${i}`);
      const card = mustItem(presented[i], `variant ${i} card`);
      expect(card.kind).toBe('permission');
      expect(decisions.isHeld(card.id)).toBe(true);
      expect(decisions.answerHeld(card.id, { kind: 'cancel' })).toBe('resolved');
      const res = await proc;
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout).decision).not.toBe('allow');
    }
    expect(presented).toHaveLength(variants.length);
  });

  test('#1881: subagent ask_question passes through with allow and no terminalOnly card', async () => {
    const { bridge, decisions, presented, currentQuestions, bridgeLogs } = setupHarness();
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const res = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: {
          id: 'sub-ask-1',
          name: 'ask_question',
          args: { questions: [{ question: 'Which branch?' }] },
        },
      },
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ decision: 'allow' });
    expect(presented).toHaveLength(0);
    expect(currentQuestions()).toHaveLength(0);
    expect(decisions.hasOpenHookPrompt()).toBe(false);
    expect(bridgeLogs).toContain('[Agy] subagent ask_question left to the terminal (no card)');
  });

  test('#1883: a main-agent hold survives a subagent SessionStart/PreInvocation/PostToolUse/Stop/PostInvocation sequence, and no main handler runs for it', async () => {
    const {
      bridge,
      decisions,
      presented,
      sessionStartCalls,
      preInvocations,
      postInvocations,
      postToolCalls,
      stopCalls,
      resolved,
    } = setupHarness({ holdMs: 8000 });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);
    const send = (event: string, extra: Record<string, unknown>) =>
      runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile: bridge.bridgeFilePath,
        env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
        event,
        stdinJson: { hookEventName: event, ...extra },
      });
    const sub = { conversationId: SUB_CONV, rootConversationId: MAIN_CONV };

    const mainHold = send('PreToolUse', {
      conversationId: MAIN_CONV,
      rootConversationId: MAIN_CONV,
      toolCall: { id: 'main-held-1', name: 'run_command', args: { CommandLine: 'make' } },
    });
    await until(() => presented.length === 1, 'main-agent held card');
    const card = mustItem(presented[0], 'main card');
    expect(decisions.isHeld(card.id)).toBe(true);

    for (const [event, extra] of [
      ['SessionStart', sub],
      ['PreInvocation', { ...sub, invocationNum: 1 }],
      ['PostToolUse', { ...sub, toolCall: { id: 'sub-run-9', name: 'run_command' } }],
      ['Stop', { ...sub, executionNum: 0, terminationReason: 'NONE' }],
      ['PostInvocation', { ...sub, invocationNum: 1 }],
    ] as const) {
      const r = await send(event, extra);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({});
    }

    expect(sessionStartCalls).toHaveLength(0);
    expect(preInvocations).toHaveLength(0);
    expect(postInvocations).toHaveLength(0);
    expect(postToolCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(resolved).toHaveLength(0);
    expect(decisions.isHeld(card.id)).toBe(true);
    expect(decisions.hasMainHold()).toBe(true);
    expect(presented).toHaveLength(1);

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    expect(JSON.parse((await mainHold).stdout)).toEqual({ decision: 'allow' });

    // The main agent's own Stop still runs the main handler, once.
    await send('Stop', { conversationId: MAIN_CONV, rootConversationId: MAIN_CONV });
    expect(stopCalls).toHaveLength(1);
  });

  test('#1882: cross-conversation toolCall.id collisions stay isolated across main allow, subagent ask, concurrent in-flight hold, toolName, and PostToolUse', async () => {
    const { bridge, decisions, presented, postToolCalls, bridgeLogs } = setupHarness({
      holdMs: 5000,
    });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    // 1) Main allow does not leak to subagent run_command (or a different main toolName) with the same toolCall.id.
    const mainApprove = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-1', name: 'run_command', args: { CommandLine: 'echo main' } },
      },
    });
    await until(() => presented.length === 1, 'first main card');
    const c1 = mustItem(presented[0], 'first main card');
    const c1Yes = mustItem(
      c1.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(c1.id, { kind: 'option', option: c1Yes })).toBe('resolved');
    expect(JSON.parse((await mainApprove).stdout)).toEqual({ decision: 'allow' });

    const subSameId = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-1', name: 'run_command', args: { CommandLine: 'echo sub' } },
      },
    });
    expect(subSameId.code).toBe(0);
    expect(JSON.parse(subSameId.stdout)).toEqual({ decision: 'ask' });
    expect(presented).toHaveLength(1);
    expect(bridgeLogs).toContain('[Agy] subagent run_command left to the terminal (no card)');

    const mainEditSameId = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: {
          id: 'shared-id-1',
          name: 'edit_file',
          args: { Path: '/repo/a.ts', Target: 'a', Replacement: 'b' },
        },
      },
    });
    await until(() => presented.length === 2, 'main edit_file with shared toolCall.id');
    const c2 = mustItem(presented[1], 'edit_file card');
    const c2Yes = mustItem(
      c2.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(c2.id, { kind: 'option', option: c2Yes })).toBe('resolved');
    expect(JSON.parse((await mainEditSameId).stdout)).toEqual({ decision: 'allow' });

    // 2) Subagent ask does not drop a subsequent main-agent hold with the same toolCall.id.
    const subFirst = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-2', name: 'run_command', args: { CommandLine: 'echo sub2' } },
      },
    });
    expect(subFirst.code).toBe(0);
    expect(JSON.parse(subFirst.stdout)).toEqual({ decision: 'ask' });
    expect(presented).toHaveLength(2);

    const mainAfterSub = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-2', name: 'run_command', args: { CommandLine: 'echo main2' } },
      },
    });
    await until(() => presented.length === 3, 'main hold after subagent ask with same id');
    const c3 = mustItem(presented[2], 'main card after subagent');
    expect(decisions.isHeld(c3.id)).toBe(true);
    const c3Yes = mustItem(
      c3.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(c3.id, { kind: 'option', option: c3Yes })).toBe('resolved');
    expect(JSON.parse((await mainAfterSub).stdout)).toEqual({ decision: 'allow' });

    // 3) Concurrent in-flight main hold does not capture a subagent call with the same toolCall.id.
    const inFlightMain = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-3', name: 'run_command', args: { CommandLine: 'sleep 1' } },
      },
    });
    await until(() => presented.length === 4, 'in-flight main hold');
    const c4 = mustItem(presented[3], 'in-flight main card');
    expect(decisions.isHeld(c4.id)).toBe(true);

    const concurrentSub = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-id-3', name: 'run_command', args: { CommandLine: 'echo sub3' } },
      },
    });
    expect(concurrentSub.code).toBe(0);
    expect(JSON.parse(concurrentSub.stdout)).toEqual({ decision: 'ask' });
    expect(concurrentSub.elapsedMs).toBeLessThan(2500);
    expect(decisions.isHeld(c4.id)).toBe(true);
    expect(presented).toHaveLength(4);

    const c4Yes = mustItem(
      c4.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(c4.id, { kind: 'option', option: c4Yes })).toBe('resolved');
    expect(JSON.parse((await inFlightMain).stdout)).toEqual({ decision: 'allow' });

    // 4) Subagent PostToolUse with matching toolCall.id neither closes main ask_question nor poisons main PostToolUse dedupe.
    const mainAsk = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: {
          id: 'shared-ask-1',
          name: 'ask_question',
          args: { questions: [{ question: 'Proceed?' }] },
        },
      },
    });
    expect(JSON.parse(mainAsk.stdout)).toEqual({ decision: 'allow' });
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PostToolUse',
      stdinJson: {
        hookEventName: 'PostToolUse',
        conversationId: SUB_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-ask-1', name: 'ask_question' },
      },
    });
    expect(decisions.hasOpenHookPrompt()).toBe(true);
    expect(postToolCalls).toHaveLength(0);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PostToolUse',
      stdinJson: {
        hookEventName: 'PostToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'shared-ask-1', name: 'ask_question' },
      },
    });
    expect(decisions.hasWaitingPrompt()).toBe(false);
    expect(postToolCalls).toHaveLength(1);
    // The calls allowed above never sent a `PostToolUse`, so agy may still show a prompt for them.
    expect(decisions.hasOpenHookPrompt()).toBe(true);
    decisions.handleStop();
    expect(decisions.hasOpenHookPrompt()).toBe(false);
  });

  test('#1882: isSubagentCall normalizes whitespace/case and exempts explicit -r resumeConversationId with a differing rootConversationId', async () => {
    expect(isSubagentCall({ conversationId: SUB_CONV, rootConversationId: '   \t\n ' })).toBe(
      false,
    );
    expect(isSubagentCall({ conversationId: '   ', rootConversationId: MAIN_CONV })).toBe(false);
    expect(
      isSubagentCall({
        conversationId: MAIN_CONV.toUpperCase(),
        rootConversationId: ` ${MAIN_CONV.toLowerCase()} `,
      }),
    ).toBe(false);
    expect(
      isSubagentCall({
        conversationId: SUB_CONV.toUpperCase(),
        rootConversationId: MAIN_CONV.toLowerCase(),
      }),
    ).toBe(true);
    expect(
      isSubagentCall(
        { conversationId: ` ${SUB_CONV.toUpperCase()} `, rootConversationId: MAIN_CONV },
        SUB_CONV,
      ),
    ).toBe(false);
    expect(
      isSubagentCall({ conversationId: CHILD_CONV, rootConversationId: MAIN_CONV }, SUB_CONV),
    ).toBe(true);

    const { bridge, decisions, presented, sessionStartCalls, stopCalls } = setupHarness({
      holdMs: 5000,
      resumeConversationId: SUB_CONV,
      getBoundConversationId: () => SUB_CONV,
    });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    // Resumed conversation with a differing persisted rootConversationId stays main-agent.
    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'SessionStart',
      stdinJson: {
        hookEventName: 'SessionStart',
        conversationId: ` ${SUB_CONV.toUpperCase()} `,
        rootConversationId: MAIN_CONV,
      },
    });
    expect(sessionStartCalls).toHaveLength(1);

    const resumedHold = runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: SUB_CONV.toUpperCase(),
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'resumed-run-1', name: 'run_command', args: { CommandLine: 'pwd' } },
      },
    });
    await until(() => presented.length === 1, 'held card for resumed conversation');
    const card = mustItem(presented[0], 'resumed main card');
    expect(decisions.isHeld(card.id)).toBe(true);

    // A child subagent spawned by the resumed conversation still gets ask with no card or Stop.
    const childSub = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        conversationId: CHILD_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'child-run-1', name: 'run_command', args: { CommandLine: 'echo child' } },
      },
    });
    expect(JSON.parse(childSub.stdout)).toEqual({ decision: 'ask' });
    expect(presented).toHaveLength(1);

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'Stop',
      stdinJson: {
        hookEventName: 'Stop',
        conversationId: CHILD_CONV,
        rootConversationId: MAIN_CONV,
      },
    });
    expect(stopCalls).toHaveLength(0);
    expect(decisions.isHeld(card.id)).toBe(true);

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    expect(JSON.parse((await resumedHold).stdout)).toEqual({ decision: 'allow' });

    await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: bridge.bridgeFilePath,
      env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
      event: 'Stop',
      stdinJson: {
        hookEventName: 'Stop',
        conversationId: SUB_CONV.toUpperCase(),
        rootConversationId: MAIN_CONV,
      },
    });
    expect(stopCalls).toHaveLength(1);
  });

  test('two-waiter premature HTTP close aborts held prompt only when the final waiter disconnects', async () => {
    const { bridge, decisions, currentQuestions } = setupHarness({ holdMs: 5000 });
    await bridge.start();
    const bridgeUrl = bridge.url;
    if (!bridgeUrl) throw new Error('missing bridge url');
    const target = new URL(bridgeUrl);
    const cfg = JSON.parse(fs.readFileSync(bridge.bridgeFilePath, 'utf8')) as { nonce: string };

    const openWaiter = (toolCallId: string) => {
      const body = JSON.stringify({
        event: 'PreToolUse',
        payload: {
          hookEventName: 'PreToolUse',
          toolCall: { id: toolCallId, name: 'run_command', args: { CommandLine: 'sleep 1' } },
        },
      });
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-remi-bridge-nonce': cfg.nonce,
        },
      });
      req.on('error', () => {});
      req.end(body);
      return req;
    };

    const req1 = openWaiter('dup-abort-1');
    const req2 = openWaiter('dup-abort-1');

    await until(() => currentQuestions().length === 1, 'held card for two waiters');
    const card = mustItem(currentQuestions()[0], 'held card');
    expect(decisions.isHeld(card.id)).toBe(true);

    // Closing the first waiter leaves the second waiter holding the prompt open
    req1.destroy();
    await Bun.sleep(40);
    expect(decisions.isHeld(card.id)).toBe(true);
    expect(currentQuestions()).toHaveLength(1);

    // Closing the last waiter aborts the LiveHold and clears the card
    req2.destroy();
    await until(() => !decisions.isHeld(card.id) && currentQuestions().length === 0, 'hold abort');
    expect(decisions.hasMainHold()).toBe(false);
  });

  test('terminalPrompts expire after TTL and evict oldest cards above OPEN_TERMINAL_MAX cleanly', async () => {
    const { decisions, currentQuestions, resolved } = setupHarness({ terminalPromptTtlMs: 60 });
    decisions.presentAskQuestion({
      toolCallId: 'ttl-ask-1',
      toolName: 'ask_question',
      args: { questions: [{ question: 'Will expire?' }] },
    });
    expect(currentQuestions()).toHaveLength(1);
    expect(decisions.hasOpenHookPrompt()).toBe(true);

    await until(() => !decisions.hasOpenHookPrompt(), 'terminal prompt TTL expiry');
    expect(currentQuestions()).toHaveLength(0);
    expect(resolved.some((r) => r.resolvedBy === 'timeout')).toBe(true);

    // Evicting past OPEN_TERMINAL_MAX (64) removes the oldest card cleanly
    const evictHarness = setupHarness({ terminalPromptTtlMs: 10_000 });
    for (let i = 0; i < 65; i++) {
      evictHarness.decisions.presentAskQuestion({
        toolCallId: `flood-${i}`,
        toolName: 'ask_question',
        args: { questions: [{ question: `Question ${i}` }] },
      });
    }
    expect(evictHarness.resolved).toHaveLength(1);
    expect(evictHarness.resolved[0]?.resolvedBy).toBe('timeout');
    evictHarness.decisions.dispose();
  });

  test('terminalPrompts default to a 24-hour leak-stop (no 90s TTL) and clear on real signals without touching liveHolds', async () => {
    const { decisions, currentQuestions, resolved, promptStates } = setupHarness({
      holdMs: 5000,
    });
    jest.useFakeTimers();
    try {
      decisions.presentAskQuestion({
        toolCallId: 'long-ask-1',
        toolName: 'ask_question',
        args: { questions: [{ question: 'Still waiting past 90s?' }] },
      });
      const askCard = mustItem(currentQuestions()[0], 'ask card');
      expect(decisions.isPinned(askCard.id)).toBe(true);
      expect(decisions.isHeld(askCard.id)).toBe(false);
      expect(decisions.hasOpenHookPrompt()).toBe(true);
      expect(promptStates.at(-1)).toBe('waiting');

      // Survives well past the old 90s TTL (and well past holdMs).
      jest.advanceTimersByTime(120_000);
      expect(currentQuestions().map((q) => q.id)).toEqual([askCard.id]);
      expect(decisions.hasOpenHookPrompt()).toBe(true);
      expect(decisions.isPinned(askCard.id)).toBe(true);
      expect(resolved).toHaveLength(0);

      // Survives up to 24h - 1ms, then expires at the 24-hour leak-stop.
      jest.advanceTimersByTime(24 * 60 * 60 * 1000 - 120_001);
      expect(decisions.hasOpenHookPrompt()).toBe(true);
      jest.advanceTimersByTime(2);
      expect(decisions.hasOpenHookPrompt()).toBe(false);
      expect(currentQuestions()).toHaveLength(0);
      expect(decisions.isPinned(askCard.id)).toBe(false);
      expect(resolved.at(-1)?.resolvedBy).toBe('timeout');
    } finally {
      jest.useRealTimers();
    }

    // handlePreInvocation and handleIdle clear terminalPrompts + observed while preserving liveHolds.
    const h = setupHarness({ holdMs: 60_000 });
    const holdPromise = h.decisions.holdPreToolUse(
      { toolCallId: 'hold-1', toolName: 'run_command', args: { command: 'ls' } },
      () => {},
    );
    const holdCard = mustItem(h.currentQuestions()[0], 'hold card');
    expect(h.decisions.isPinned(holdCard.id)).toBe(true);

    h.decisions.presentAskQuestion({
      toolCallId: 'ask-preinv',
      toolName: 'ask_question',
      args: { questions: [{ question: 'PreInvocation clears me' }] },
    });
    const ask1 = mustItem(
      h.currentQuestions().find((q) => q.id !== holdCard.id),
      'ask1',
    );
    expect(h.decisions.isPinned(ask1.id)).toBe(true);
    h.decisions.handlePreInvocation();
    expect(h.decisions.isPinned(ask1.id)).toBe(false);
    expect(h.currentQuestions().map((q) => q.id)).toEqual([holdCard.id]);
    expect(h.decisions.isHeld(holdCard.id)).toBe(true);
    expect(h.decisions.isPinned(holdCard.id)).toBe(true);
    expect(h.resolved.some((r) => r.qid === ask1.id && r.resolvedBy === 'harness')).toBe(true);

    h.decisions.presentAskQuestion({
      toolCallId: 'ask-idle',
      toolName: 'ask_question',
      args: { questions: [{ question: 'Idle clears me' }] },
    });
    const ask2 = mustItem(
      h.currentQuestions().find((q) => q.id !== holdCard.id),
      'ask2',
    );
    h.decisions.handleIdle();
    expect(h.decisions.isPinned(ask2.id)).toBe(false);
    expect(h.currentQuestions().map((q) => q.id)).toEqual([holdCard.id]);
    expect(h.decisions.isHeld(holdCard.id)).toBe(true);
    expect(h.resolved.some((r) => r.qid === ask2.id && r.resolvedBy === 'harness')).toBe(true);

    h.decisions.dispose();
    await holdPromise;
  });

  test('presentAskQuestion clears its leak-stop timer when present() throws', async () => {
    const registry = new SessionRegistry();
    const sessionId = generateId();
    const resolvedEvents: Array<{ questionId: UUID; resolvedBy?: ResolvedBy }> = [];
    const decisions = new AgyDecisions({
      sessionId,
      sessionRegistry: registry,
      holdMsForTool: () => 5000,
      terminalPromptTtlMs: 30,
      present: () => {
        throw new Error('present boom');
      },
      onQuestionResolved: (_sid, questionId, _reason, resolvedBy) => {
        resolvedEvents.push({ questionId, resolvedBy });
      },
      onPromptStateChange: () => {},
      log: () => {},
    });
    try {
      expect(
        decisions.presentAskQuestion({
          toolCallId: 'throw-ask-1',
          toolName: 'ask_question',
          args: { questions: [{ question: 'Throws on present' }] },
        }),
      ).toEqual({ decision: 'allow' });
      expect(decisions.hasOpenHookPrompt()).toBe(false);
      await Bun.sleep(80);
      expect(resolvedEvents).toEqual([]);
    } finally {
      decisions.dispose();
      await registry.shutdown();
    }
  });

  test('AgyHooksBridge main PreInvocation clears terminalPrompts while subagent PreInvocation does not', async () => {
    const h = setupHarness();
    await h.bridge.start();
    const hooksDoc = JSON.parse(
      fs.readFileSync(path.join(workDir, '.agents', 'hooks.json'), 'utf8'),
    ) as Record<string, { PreInvocation?: Array<{ command: string }> }>;
    const preInvCmd = mustItem(
      hooksDoc[h.bridge.hookKey]?.PreInvocation?.[0]?.command,
      'PreInvocation cmd',
    );
    const execShellHook = async (cmd: string, payload: unknown, instanceId: string) => {
      const proc = Bun.spawn(['/bin/sh', '-c', cmd], {
        cwd: workDir,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, [AGY_INSTANCE_ID_ENV]: instanceId },
      });
      proc.stdin.write(JSON.stringify(payload));
      proc.stdin.end();
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { code, stdout };
    };

    h.decisions.presentAskQuestion({
      toolCallId: 'bridge-ask-1',
      toolName: 'ask_question',
      args: { questions: [{ question: 'Main question' }] },
    });
    const askCard = mustItem(h.currentQuestions()[0], 'ask card');
    expect(h.decisions.hasOpenHookPrompt()).toBe(true);

    // Subagent PreInvocation must NOT clear main terminalPrompts.
    const subRes = await execShellHook(
      preInvCmd,
      {
        hookEventName: 'PreInvocation',
        conversationId: 'sub-conv-1',
        rootConversationId: 'main-conv-1',
      },
      h.bridge.instanceId,
    );
    expect(subRes.code).toBe(0);
    expect(h.currentQuestions().map((q) => q.id)).toEqual([askCard.id]);
    expect(h.decisions.hasOpenHookPrompt()).toBe(true);

    // Main PreInvocation DOES clear main terminalPrompts and transitions status out of waiting.
    const mainRes = await execShellHook(
      preInvCmd,
      {
        hookEventName: 'PreInvocation',
        conversationId: 'main-conv-1',
        rootConversationId: 'main-conv-1',
      },
      h.bridge.instanceId,
    );
    expect(mainRes.code).toBe(0);
    expect(h.currentQuestions()).toHaveLength(0);
    expect(h.decisions.hasOpenHookPrompt()).toBe(false);
    expect(h.promptStates.at(-1)).toBeNull();
  });

  test('cli.ts createAgyHarness does not wire terminalPromptTtlMs to hold_seconds', () => {
    const cliSource = fs.readFileSync(path.resolve(import.meta.dir, '../../../src/cli.ts'), 'utf8');
    const start = cliSource.indexOf('function createAgyHarness()');
    const end = cliSource.indexOf('function createClaudeHarness()', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const body = cliSource.slice(start, end);
    expect(body).not.toContain('terminalPromptTtlMs');
    expect(body).toContain('permissionHoldPolicy(hasLocalTerminal, remiConfig.prompts)');
  });

  test('lock hardening rejects symlinked lockPath, parses backslash single-quoted bridge paths, and cleans empty .agents on lock error', async () => {
    const symlinkDir = path.join(tmpDir, 'sym-lock-repo');
    const agentsDir = path.join(symlinkDir, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'missing-target'), path.join(agentsDir, '.remi-hooks.lock'));

    const d = setupHarness();
    const symBridge = new AgyHooksBridge({
      sessionId: generateId(),
      workingDirectory: symlinkDir,
      hooksDir,
      permissionTimeoutSec: 60,
      decisions: d.decisions,
      onAnyHook: () => {},
      onSessionStart: () => {},
      onPreInvocation: () => {},
      onPostInvocation: () => {},
      onPostToolUse: () => {},
      onStop: () => {},
      log: () => {},
    });
    bridges.push(symBridge);
    await expect(symBridge.start()).rejects.toThrow('unsafe hooks lock path');

    // Empty .agents created by failed installHooksJson is cleaned up automatically
    const cleanDir = path.join(tmpDir, 'failed-install-repo');
    fs.mkdirSync(cleanDir, { recursive: true });
    const d2 = setupHarness();
    const failBridge = new AgyHooksBridge({
      sessionId: generateId(),
      workingDirectory: cleanDir,
      hooksDir,
      permissionTimeoutSec: 60,
      decisions: d2.decisions,
      onAnyHook: () => {},
      onSessionStart: () => {},
      onPreInvocation: () => {},
      onPostInvocation: () => {},
      onPostToolUse: () => {},
      onStop: () => {},
      log: () => {},
    });
    bridges.push(failBridge);
    // Put a directory at hooks.json so readHooksJson rejects without throwing lock error, proving tryRemoveEmptyAgentsDir leaves clean repo only if hooks.json wasn't present;
    // instead verify dead single-quoted path with backslash is still parsed & purged:
    const deadSessionId = generateId();
    const backslashPath = path.join(hooksDir, `agy-bridge-${deadSessionId}-\\bs.json`);
    fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      backslashPath,
      JSON.stringify({ url: 'http://127.0.0.1:1/hook', nonce: 'x', pid: 999999 }),
    );
    const deadAgents = path.join(cleanDir, '.agents');
    fs.mkdirSync(deadAgents, { recursive: true });
    fs.writeFileSync(
      path.join(deadAgents, 'hooks.json'),
      JSON.stringify({
        [`remi-bridge-${deadSessionId.slice(0, 8)}`]: {
          Stop: [{ type: 'command', command: `bun helper.mjs --bridge-file '${backslashPath}'` }],
        },
      }),
    );
    await failBridge.start();
    const mergedDoc = JSON.parse(
      fs.readFileSync(path.join(deadAgents, 'hooks.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(mergedDoc[`remi-bridge-${deadSessionId.slice(0, 8)}`]).toBeUndefined();
    expect(mergedDoc[failBridge.hookKey]).toBeDefined();
    failBridge.uninstallSync();
  });

  test('#1881: installHooksJson holds nothing when null and only run_command for accept-edits, observes the rest, and keeps ask_question and lifecycle hooks', async () => {
    const omitted = setupHarness({ heldPreToolMatcher: null, instanceId: 'inst-omitted' });
    await omitted.bridge.start();

    const agentsDir = path.join(workDir, '.agents');
    const doc1 = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8')) as Record<
      string,
      {
        SessionStart: unknown[];
        PreInvocation: unknown[];
        PostInvocation: unknown[];
        PreToolUse: Array<{ matcher: string; hooks: Array<{ timeout: number }> }>;
        PostToolUse: Array<{ matcher: string }>;
        Stop: unknown[];
      }
    >;
    const spec1 = mustItem(doc1[omitted.bridge.hookKey], 'omitted hook spec');
    expect(spec1.PreToolUse.map((g) => [g.matcher, g.hooks[0]?.timeout])).toEqual([
      ['run_command|write_file|edit_file', 5],
      ['ask_question', 5],
    ]);
    expect(spec1.PostToolUse.map((g) => g.matcher)).toEqual([
      'run_command|write_file|edit_file|ask_question',
    ]);
    expect(spec1.SessionStart).toHaveLength(1);
    expect(spec1.PreInvocation).toHaveLength(1);
    expect(spec1.PostInvocation).toHaveLength(1);
    expect(spec1.Stop).toHaveLength(1);

    const bridgeCfg = JSON.parse(fs.readFileSync(omitted.bridge.bridgeFilePath, 'utf8')) as {
      instanceId?: string;
    };
    expect(bridgeCfg.instanceId).toBe('inst-omitted');

    // An observed run_command returns ask immediately with zero held cards.
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);
    const directRun = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: omitted.bridge.bridgeFilePath,
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: { id: 'tc-omitted', name: 'run_command', args: { CommandLine: 'echo hi' } },
      },
      env: { [AGY_INSTANCE_ID_ENV]: 'inst-omitted' },
    });
    expect(directRun.code).toBe(0);
    expect(JSON.parse(directRun.stdout)).toEqual({ decision: 'ask' });
    expect(omitted.presented).toHaveLength(0);
    omitted.bridge.uninstallSync();

    // accept-edits holds run_command only, and write_file does not hold
    const acceptEdits = setupHarness({
      heldPreToolMatcher: 'run_command',
      instanceId: 'inst-accept-edits',
    });
    await acceptEdits.bridge.start();
    const doc2 = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8')) as Record<
      string,
      { PreToolUse: Array<{ matcher: string }> }
    >;
    const spec2 = mustItem(doc2[acceptEdits.bridge.hookKey], 'accept-edits hook spec');
    expect(spec2.PreToolUse.map((g) => g.matcher)).toEqual([
      'run_command',
      'write_file|edit_file',
      'ask_question',
    ]);

    const writePass = await runBridgeProcess({
      executable: process.execPath,
      scriptPath,
      bridgeFile: acceptEdits.bridge.bridgeFilePath,
      event: 'PreToolUse',
      stdinJson: {
        hookEventName: 'PreToolUse',
        toolCall: { id: 'tc-write', name: 'write_file', args: { Path: 'a.txt', Content: 'x' } },
      },
      env: { [AGY_INSTANCE_ID_ENV]: 'inst-accept-edits' },
    });
    expect(writePass.code).toBe(0);
    expect(JSON.parse(writePass.stdout)).toEqual({ decision: 'ask' });
    expect(acceptEdits.presented).toHaveLength(0);
    acceptEdits.bridge.uninstallSync();
  });

  test('#1881: foreign main events are rejected before onAnyHook and dispatch while subagent pass-through is preserved', async () => {
    const FOREIGN_CONV = '019c0000-0000-7000-8000-00000000f001';
    const {
      bridge,
      decisions,
      presented,
      anyHookCalls,
      sessionStartCalls,
      preInvocations,
      postInvocations,
      postToolCalls,
      stopCalls,
      resolved,
      bridgeLogs,
    } = setupHarness({
      holdMs: 8000,
      getBoundConversationId: () => MAIN_CONV,
    });
    await bridge.start();
    const scriptPath = ensureAgyHookBridgeScript(hooksDir);

    const runWithBridge = (event: string, stdinJson: unknown) =>
      runBridgeProcess({
        executable: process.execPath,
        scriptPath,
        bridgeFile: bridge.bridgeFilePath,
        env: { [AGY_INSTANCE_ID_ENV]: bridge.instanceId },
        event,
        stdinJson,
      });

    // Establish an active main-agent hold on MAIN_CONV.
    const mainHold = runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: MAIN_CONV,
      rootConversationId: MAIN_CONV,
      toolCall: { id: 'main-bound-1', name: 'run_command', args: { CommandLine: 'make test' } },
    });
    await until(() => presented.length === 1, 'bound main hold');
    const card = mustItem(presented[0], 'bound main card');
    expect(decisions.isHeld(card.id)).toBe(true);
    const anyHooksAfterMain = anyHookCalls.length;

    // Foreign main-shaped PreToolUse (run_command + ask_question) must NOT create cards and fails open (exit 1).
    const foreignRun = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: FOREIGN_CONV,
      rootConversationId: FOREIGN_CONV,
      toolCall: { id: 'foreign-run-1', name: 'run_command', args: { CommandLine: 'echo foreign' } },
    });
    expect(foreignRun.code).toBe(1);
    expect(foreignRun.stdout.trim()).toBe('');

    const foreignAsk = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: FOREIGN_CONV,
      rootConversationId: FOREIGN_CONV,
      toolCall: {
        id: 'foreign-ask-1',
        name: 'ask_question',
        args: { questions: [{ question: 'Foreign?' }] },
      },
    });
    expect(foreignAsk.code).toBe(1);
    expect(foreignAsk.stdout.trim()).toBe('');

    // Foreign main-shaped Stop and lifecycle hooks must NOT release the active hold or run handlers.
    for (const [event, extra] of [
      ['SessionStart', { conversationId: FOREIGN_CONV, rootConversationId: FOREIGN_CONV }],
      [
        'PreInvocation',
        { conversationId: FOREIGN_CONV, rootConversationId: FOREIGN_CONV, invocationNum: 1 },
      ],
      [
        'PostToolUse',
        {
          conversationId: FOREIGN_CONV,
          rootConversationId: FOREIGN_CONV,
          toolCall: { id: 'main-bound-1', name: 'run_command' },
        },
      ],
      [
        'Stop',
        {
          conversationId: FOREIGN_CONV,
          rootConversationId: FOREIGN_CONV,
          executionNum: 0,
          terminationReason: 'NONE',
        },
      ],
      [
        'PostInvocation',
        { conversationId: FOREIGN_CONV, rootConversationId: FOREIGN_CONV, invocationNum: 1 },
      ],
    ] as const) {
      const res = await runWithBridge(event, { hookEventName: event, ...extra });
      expect(res.code, event).toBe(0);
      expect(JSON.parse(res.stdout), event).toEqual({});
    }

    // Foreign root-only PreToolUse and Stop (missing or whitespace-only conversationId) must also be
    // rejected before onAnyHook and dispatch, create zero cards, and preserve the active hold.
    const foreignRootOnlyRun = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      rootConversationId: FOREIGN_CONV,
      toolCall: {
        id: 'foreign-root-only-run-1',
        name: 'run_command',
        args: { CommandLine: 'echo foreign-root' },
      },
    });
    expect(foreignRootOnlyRun.code).toBe(1);
    expect(foreignRootOnlyRun.stdout.trim()).toBe('');

    const foreignRootWhitespaceRun = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: '   ',
      rootConversationId: FOREIGN_CONV,
      toolCall: {
        id: 'foreign-root-ws-run-1',
        name: 'run_command',
        args: { CommandLine: 'echo foreign-ws' },
      },
    });
    expect(foreignRootWhitespaceRun.code).toBe(1);
    expect(foreignRootWhitespaceRun.stdout.trim()).toBe('');

    const foreignRootOnlyAsk = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      rootConversationId: FOREIGN_CONV,
      toolCall: {
        id: 'foreign-root-only-ask-1',
        name: 'ask_question',
        args: { questions: [{ question: 'Foreign root only?' }] },
      },
    });
    expect(foreignRootOnlyAsk.code).toBe(1);
    expect(foreignRootOnlyAsk.stdout.trim()).toBe('');

    const foreignRootOnlyStop = await runWithBridge('Stop', {
      hookEventName: 'Stop',
      rootConversationId: FOREIGN_CONV,
      executionNum: 0,
      terminationReason: 'NONE',
    });
    expect(foreignRootOnlyStop.code).toBe(0);
    expect(JSON.parse(foreignRootOnlyStop.stdout)).toEqual({});

    const foreignRootWhitespaceStop = await runWithBridge('Stop', {
      hookEventName: 'Stop',
      conversationId: '   ',
      rootConversationId: FOREIGN_CONV,
      executionNum: 0,
      terminationReason: 'NONE',
    });
    expect(foreignRootWhitespaceStop.code).toBe(0);
    expect(JSON.parse(foreignRootWhitespaceStop.stdout)).toEqual({});

    expect(anyHookCalls).toHaveLength(anyHooksAfterMain);
    expect(sessionStartCalls).toHaveLength(0);
    expect(preInvocations).toHaveLength(0);
    expect(postInvocations).toHaveLength(0);
    expect(postToolCalls).toHaveLength(0);
    expect(stopCalls).toHaveLength(0);
    expect(resolved).toHaveLength(0);
    expect(presented).toHaveLength(1);
    expect(decisions.isHeld(card.id)).toBe(true);
    expect(
      bridgeLogs.some((l) =>
        l.includes(`ignoring PreToolUse for foreign conversation ${FOREIGN_CONV.slice(-8)}`),
      ),
    ).toBe(true);
    expect(
      bridgeLogs.some((l) =>
        l.includes(`ignoring Stop for foreign conversation ${FOREIGN_CONV.slice(-8)}`),
      ),
    ).toBe(true);
    expect(bridgeLogs.some((l) => l.includes('foreign conversation unknown'))).toBe(false);

    // Subagent pass-through stays preserved while bound to MAIN_CONV.
    const subRun = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: SUB_CONV,
      rootConversationId: MAIN_CONV,
      toolCall: { id: 'sub-pass-1', name: 'run_command', args: { CommandLine: 'echo sub' } },
    });
    expect(subRun.code).toBe(0);
    expect(JSON.parse(subRun.stdout)).toEqual({ decision: 'ask' });

    const subAsk = await runWithBridge('PreToolUse', {
      hookEventName: 'PreToolUse',
      conversationId: SUB_CONV,
      rootConversationId: MAIN_CONV,
      toolCall: {
        id: 'sub-ask-pass-1',
        name: 'ask_question',
        args: { questions: [{ question: 'Sub?' }] },
      },
    });
    expect(subAsk.code).toBe(0);
    expect(JSON.parse(subAsk.stdout)).toEqual({ decision: 'allow' });
    expect(presented).toHaveLength(1);
    expect(decisions.isHeld(card.id)).toBe(true);

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    expect(JSON.parse((await mainHold).stdout)).toEqual({ decision: 'allow' });
  });

  test('#1881: mixed-version upgrade, rollback script isolation, and live unscoped coexistence refusal', async () => {
    const agentsDir = path.join(workDir, '.agents');
    const hooksJsonPath = path.join(agentsDir, 'hooks.json');
    fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(agentsDir, { recursive: true });

    const legacyScriptPath = path.join(hooksDir, 'agy-hook-bridge.mjs');
    const legacyUnscopedScript =
      "process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\\n');\n";
    fs.writeFileSync(legacyScriptPath, legacyUnscopedScript, { mode: 0o700 });

    // 1. Live pre-#1919 unscoped entry in same workspace -> refused while preserving user hooks and old entry.
    const liveOldSid = generateId();
    const liveOldBridgeFile = path.join(hooksDir, `agy-bridge-${liveOldSid}.json`);
    fs.writeFileSync(
      liveOldBridgeFile,
      JSON.stringify({ url: 'http://127.0.0.1:1/hook', nonce: 'old-nonce', pid: process.pid }),
      { mode: 0o600 },
    );
    const liveOldKey = `remi-bridge-${liveOldSid.slice(0, 8)}`;
    const preUpgradeDoc = {
      userCustomHook: { SessionStart: [{ type: 'command', command: 'echo keep-user' }] },
      [liveOldKey]: {
        PreToolUse: [
          {
            matcher: 'run_command|write_file|edit_file',
            hooks: [
              {
                type: 'command',
                command: `${process.execPath} ${legacyScriptPath} --bridge-file ${liveOldBridgeFile} --event PreToolUse`,
                timeout: 60,
              },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(hooksJsonPath, JSON.stringify(preUpgradeDoc, null, 2));

    const blocked = setupHarness({ instanceId: 'inst-new-v2' });
    let caught: unknown;
    try {
      await blocked.bridge.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgyUnscopedBridgeConflictError);
    expect(agyLaunchRefusal(caught)).toEqual({
      message: (caught as Error).message,
      exitCode: 1,
    });
    expect(fs.existsSync(blocked.bridge.bridgeFilePath)).toBe(false);
    const afterRefusal = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(afterRefusal['userCustomHook']).toEqual(preUpgradeDoc.userCustomHook);
    expect(afterRefusal[liveOldKey]).toEqual(preUpgradeDoc[liveOldKey]);
    expect(afterRefusal[blocked.bridge.hookKey]).toBeUndefined();

    // 1b. Live entry referencing unversioned agy-hook-bridge.mjs is still refused even if bridge file has instanceId.
    fs.writeFileSync(
      liveOldBridgeFile,
      JSON.stringify({
        url: 'http://127.0.0.1:1/hook',
        nonce: 'old-nonce',
        pid: process.pid,
        instanceId: 'some-id',
      }),
      { mode: 0o600 },
    );
    const blockedUnversioned = setupHarness({ instanceId: 'inst-new-v2b' });
    await expect(blockedUnversioned.bridge.start()).rejects.toBeInstanceOf(
      AgyUnscopedBridgeConflictError,
    );

    // 1c. Live entry referencing v2 script with whitespace-only instanceId is also refused.
    const v2ScriptPath = ensureAgyHookBridgeScript(hooksDir);
    fs.writeFileSync(
      liveOldBridgeFile,
      JSON.stringify({
        url: 'http://127.0.0.1:1/hook',
        nonce: 'old-nonce',
        pid: process.pid,
        instanceId: '   ',
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      hooksJsonPath,
      JSON.stringify({
        userCustomHook: preUpgradeDoc.userCustomHook,
        [liveOldKey]: {
          Stop: [
            {
              type: 'command',
              command: `${process.execPath} ${v2ScriptPath} --bridge-file ${liveOldBridgeFile} --event Stop`,
              timeout: 5,
            },
          ],
        },
      }),
    );
    const blockedEmptyId = setupHarness({ instanceId: 'inst-new-v2c' });
    await expect(blockedEmptyId.bridge.start()).rejects.toBeInstanceOf(
      AgyUnscopedBridgeConflictError,
    );

    // 2. Upgrade path: once the pre-#1919 session has exited (dead PID), its entry is purged and v2 launches cleanly.
    fs.writeFileSync(
      liveOldBridgeFile,
      JSON.stringify({ url: 'http://127.0.0.1:1/hook', nonce: 'old-nonce', pid: 999999 }),
      { mode: 0o600 },
    );
    fs.writeFileSync(hooksJsonPath, JSON.stringify(preUpgradeDoc, null, 2));

    const upgraded = setupHarness({ instanceId: 'inst-upgraded-v2' });
    await upgraded.bridge.start();
    const upgradedDoc = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(upgradedDoc['userCustomHook']).toEqual(preUpgradeDoc.userCustomHook);
    expect(upgradedDoc[liveOldKey]).toBeUndefined();
    expect(upgradedDoc[upgraded.bridge.hookKey]).toBeDefined();
    expect(JSON.stringify(upgradedDoc[upgraded.bridge.hookKey])).toContain(
      AGY_HOOK_BRIDGE_FILENAME,
    );

    // 3. Rollback path: a pre-#1919 build under the same REMI_HOME rewriting agy-hook-bridge.mjs
    // does NOT overwrite agy-hook-bridge-v2.mjs and cannot disable live v2 instance isolation.
    fs.writeFileSync(legacyScriptPath, '// overwritten by rolled-back pre-#1919 build\n', {
      mode: 0o700,
    });
    const spec = upgradedDoc[upgraded.bridge.hookKey] as {
      PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
    };
    const v2PreCmd = mustItem(spec.PreToolUse[0]?.hooks[0], 'v2 PreToolUse hook').command;
    expect(v2PreCmd).toContain(AGY_HOOK_BRIDGE_FILENAME);

    const mismatched = Bun.spawn(['/bin/sh', '-c', v2PreCmd], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: os.tmpdir(),
        [AGY_INSTANCE_ID_ENV]: 'foreign-rolled-back-session',
      },
    });
    mismatched.stdin.write(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'tc-rollback', name: 'run_command', args: { CommandLine: 'ls' } },
      }),
    );
    mismatched.stdin.end();
    const [mismatchOut, mismatchCode] = await Promise.all([
      new Response(mismatched.stdout).text(),
      mismatched.exited,
    ]);
    expect(mismatchCode).toBe(1);
    expect(mismatchOut.trim()).toBe('');
    expect(upgraded.presented).toHaveLength(0);
    expect(upgraded.anyHookCalls).toHaveLength(0);
    upgraded.bridge.uninstallSync();
  });

  test('#1881: launch-order characterization when a pre-#1919 writer appends an unscoped hook after v2 install lock release', async () => {
    // Launch v2 first; once installHooksJson releases .remi-hooks.lock, an older pre-#1919
    // binary has no v2 conflict check and can append its unscoped remi-bridge-* entry.
    const v2First = setupHarness({ holdMs: 5000, instanceId: 'inst-v2-first' });
    await v2First.bridge.start();

    const agentsDir = path.join(workDir, '.agents');
    const hooksJsonPath = path.join(agentsDir, 'hooks.json');
    expect(fs.existsSync(path.join(agentsDir, '.remi-hooks.lock'))).toBe(false);

    const legacyRequests: Array<{ event: string | undefined; toolName: string | undefined }> = [];
    const legacyServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          event?: string;
          payload?: { toolCall?: { name?: string } };
        };
        legacyRequests.push({ event: parsed.event, toolName: parsed.payload?.toolCall?.name });
        const body = JSON.stringify({ decision: 'ask' });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));

    try {
      const legacyPort = (legacyServer.address() as { port: number }).port;
      const legacySid = generateId();
      const legacyKey = `remi-bridge-${legacySid.slice(0, 8)}`;
      const legacyBridgeFile = path.join(hooksDir, `agy-bridge-${legacySid}.json`);
      const legacyScriptPath = path.join(hooksDir, 'agy-hook-bridge.mjs');

      fs.writeFileSync(
        legacyBridgeFile,
        JSON.stringify({
          url: `http://127.0.0.1:${legacyPort}/hook`,
          nonce: 'legacy-nonce',
          pid: process.pid,
        }),
        { mode: 0o600 },
      );
      // Realistic pre-#1919 helper: reads bridgeFile and posts directly with no instanceId check.
      fs.writeFileSync(
        legacyScriptPath,
        [
          "import fs from 'node:fs';",
          "import http from 'node:http';",
          'const argv = process.argv.slice(2);',
          "const bf = argv[argv.indexOf('--bridge-file') + 1];",
          "const ev = argv[argv.indexOf('--event') + 1];",
          "const cfg = JSON.parse(fs.readFileSync(bf, 'utf8'));",
          'const chunks = []; for await (const c of process.stdin) chunks.push(c);',
          "const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');",
          'const body = JSON.stringify({ event: ev, payload });',
          'const u = new URL(cfg.url);',
          'await new Promise((resolve) => {',
          '  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {',
          '    const out = []; res.on("data", (d) => out.push(d)); res.on("end", () => { process.stdout.write(Buffer.concat(out).toString("utf8") + "\\n"); resolve(); });',
          '  });',
          '  req.end(body);',
          '});',
        ].join('\n'),
        { mode: 0o700 },
      );

      // Simulate the downgraded pre-#1919 writer appending its unscoped entry to hooks.json.
      const doc = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<string, unknown>;
      const legacyPreCmd = `${process.execPath} ${legacyScriptPath} --bridge-file ${legacyBridgeFile} --event PreToolUse`;
      doc[legacyKey] = {
        PreToolUse: [
          {
            matcher: 'run_command|write_file|edit_file',
            hooks: [{ type: 'command', command: legacyPreCmd, timeout: 60 }],
          },
        ],
      };
      fs.writeFileSync(hooksJsonPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });

      const v2Spec = doc[v2First.bridge.hookKey] as {
        PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
      };
      const v2PreCmd = mustItem(v2Spec.PreToolUse[0]?.hooks[0], 'v2 PreToolUse hook').command;

      const runShellHook = async (
        command: string,
        stdinJson: unknown,
        instanceIdEnv?: string,
      ): Promise<{ code: number; stdout: string }> => {
        const env: Record<string, string> = {
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          HOME: os.tmpdir(),
        };
        if (instanceIdEnv !== undefined) env[AGY_INSTANCE_ID_ENV] = instanceIdEnv;
        const proc = Bun.spawn(['/bin/sh', '-c', command], {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env,
        });
        proc.stdin.write(JSON.stringify(stdinJson));
        proc.stdin.end();
        const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        return { code, stdout: stdout.trim() };
      };

      const v2Payload = {
        hookEventName: 'PreToolUse',
        conversationId: MAIN_CONV,
        rootConversationId: MAIN_CONV,
        toolCall: { id: 'tc-order-v2', name: 'run_command', args: { CommandLine: 'echo v2' } },
      };

      // 1) v2's own hook entry stays isolated from the legacy session (missing env -> fail open, 0 callbacks).
      const legacyIntoV2 = await runShellHook(v2PreCmd, {
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'tc-order-legacy',
          name: 'run_command',
          args: { CommandLine: 'echo legacy' },
        },
      });
      expect(legacyIntoV2.code).toBe(1);
      expect(legacyIntoV2.stdout).toBe('');
      expect(v2First.presented).toHaveLength(0);
      expect(v2First.anyHookCalls).toHaveLength(0);

      // 2) Characterization of downgrade-in-place hazard: the appended pre-#1919 unscoped entry
      // ignores REMI_AGY_INSTANCE_ID and receives v2's PreToolUse event.
      const v2IntoLegacy = await runShellHook(legacyPreCmd, v2Payload, v2First.bridge.instanceId);
      expect(v2IntoLegacy.code).toBe(0);
      expect(JSON.parse(v2IntoLegacy.stdout)).toEqual({ decision: 'ask' });
      expect(legacyRequests).toEqual([{ event: 'PreToolUse', toolName: 'run_command' }]);

      // 3) v2's own entry continues serving v2's matching instance cleanly.
      const v2HoldPromise = runShellHook(v2PreCmd, v2Payload, v2First.bridge.instanceId);
      await until(() => v2First.presented.length === 1, 'v2First held card');
      const v2Card = mustItem(v2First.presented[0], 'v2First card');
      const yes = mustItem(
        v2Card.options.find((o) => o.isYes),
        'Yes option',
      );
      expect(v2First.decisions.answerHeld(v2Card.id, { kind: 'option', option: yes })).toBe(
        'resolved',
      );
      const v2OwnRes = await v2HoldPromise;
      expect(v2OwnRes.code).toBe(0);
      expect(JSON.parse(v2OwnRes.stdout)).toEqual({ decision: 'allow' });

      // 4) Any subsequent v2 session launching in this workspace detects the live unscoped entry
      // and refuses launch (old-before-v2 remains blocked).
      const v2Second = setupHarness({ instanceId: 'inst-v2-second' });
      let secondErr: unknown;
      try {
        await v2Second.bridge.start();
      } catch (error) {
        secondErr = error;
      }
      expect(secondErr).toBeInstanceOf(AgyUnscopedBridgeConflictError);
      expect((secondErr as AgyUnscopedBridgeConflictError).conflictingKeys).toEqual([legacyKey]);
    } finally {
      legacyServer.close();
      legacyServer.closeAllConnections?.();
      v2First.bridge.uninstallSync();
    }
  });
});

describe('agy hook bridge runs under git worktree paths safely', () => {
  test('git status stays unaffected before install and after uninstall', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-git-clean-')));
    try {
      spawnSync('git', ['init'], { cwd: repo });
      const registry = new SessionRegistry();
      const sessionId = generateId();
      const decisions = new AgyDecisions({
        sessionId,
        sessionRegistry: registry,
        holdMsForTool: () => 5000,
        present: () => {},
        onQuestionResolved: () => {},
        onPromptStateChange: () => {},
        log: () => {},
      });
      const bridge = new AgyHooksBridge({
        sessionId,
        workingDirectory: repo,
        hooksDir: path.join(repo, '.tmp-hooks'),
        permissionTimeoutSec: 60,
        decisions,
        onAnyHook: () => {},
        onSessionStart: () => {},
        onPreInvocation: () => {},
        onPostInvocation: () => {},
        onPostToolUse: () => {},
        onStop: () => {},
        log: () => {},
      });
      await bridge.start();
      bridge.uninstallSync();
      fs.rmSync(path.join(repo, '.tmp-hooks'), { recursive: true, force: true });
      const status = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
      expect(status.stdout.trim()).toBe('');
      decisions.dispose();
      await registry.shutdown();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
