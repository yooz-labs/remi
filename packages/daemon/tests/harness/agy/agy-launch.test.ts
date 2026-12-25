import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Question, TranscriptContentMessage } from '@remi/shared';
import { generateId } from '@remi/shared';
import { MessageAPI } from '../../../src/api/message-api.ts';
import {
  sessionChatMode,
  sessionHasChatWriter,
} from '../../../src/cli/handlers/session-list-entries.ts';
import type { DeviceTokenEntry } from '../../../src/cli/handlers/trivial-events.ts';
import { buildLaunchAgentPlist, launchAgentPath } from '../../../src/cli/service-templates.ts';
import { HEARTBEAT_MS, childRows } from '../../../src/cli/status-bar.ts';
import {
  __resetWrapperStateForTests,
  setPtyStdoutFd,
  setWrapperDetached,
} from '../../../src/cli/wrapper-state.ts';
import { AGY_INSTANCE_ID_ENV } from '../../../src/harness/agy/agy-hook-bridge.ts';
import type { AgyPermissionCardsSetting } from '../../../src/harness/agy/agy-hooks.ts';
import {
  AgyLaunchRefusal,
  agyLaunchRefusal,
  agyOlderRemiNotice,
  agyResumeCommand,
  checkAgyLaunch,
} from '../../../src/harness/agy/agy-session.ts';
import { AgyHarness } from '../../../src/harness/agy/agy.ts';
import type { HarnessSession } from '../../../src/harness/types.ts';
import { NotificationDispatcher } from '../../../src/notifications/notification-dispatcher.ts';
import { sendPushTrigger } from '../../../src/notifications/push-client.ts';
import { createTurnEventSink } from '../../../src/notifications/turn-events.ts';
import { IDENTITY_SHIM_MIN_VERSION } from '../../../src/session/legacy-writers.ts';
import { SessionBindingStore } from '../../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../../src/session/session-registry.ts';
import { SessionStore } from '../../../src/session/session-store.ts';

const CONV_ID = '019abcde-1111-7222-8333-444455556666';
const SUB_CONV_ID = '019abcde-9999-7222-8333-444455557777';
const CHILD_CONV_ID = '019abcde-cccc-7222-8333-444455558888';
const CLI_PATH = path.resolve(import.meta.dir, '../../../src/cli.ts');

function mustItem<T>(item: T | undefined, label: string): T {
  if (item === undefined) throw new Error(`Missing expected ${label}`);
  return item;
}

async function freeLoopbackPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

const AMBIENT_CLAUDE_ENV_VARS = [
  'REMI_PORT',
  'REMI_STATUS_BAR',
  'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN',
] as const;

function scrubAmbientClaudeEnv(): () => void {
  const saved = AMBIENT_CLAUDE_ENV_VARS.map((key) => [key, process.env[key]] as const);
  for (const key of AMBIENT_CLAUDE_ENV_VARS) {
    Reflect.deleteProperty(process.env, key);
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  };
}

async function until(cond: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const FAKE_AGY_SCRIPT = `#!/usr/bin/env bun
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const d = process.env.FAKE_AGY_DIR;
if (d) {
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'argv.json'), JSON.stringify(process.argv.slice(2)));
  fs.writeFileSync(
    path.join(d, 'env.json'),
    JSON.stringify({
      REMI_PASSPHRASE: process.env.REMI_PASSPHRASE ?? null,
      REMI_PUSH_SECRET: process.env.REMI_PUSH_SECRET ?? null,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN ?? null,
      REMI_AGY_INSTANCE_ID: process.env.REMI_AGY_INSTANCE_ID ?? null,
      KEYS: Object.keys(process.env),
    }),
  );
}

const mode = process.env.FAKE_AGY_MODE || 'fast-exit';
if (mode === 'lifecycle') {
  const cwd = process.cwd();
  const hooksFile = path.join(cwd, '.agents', 'hooks.json');
  const doc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  const remiKey = Object.keys(doc).find((k) => k.startsWith('remi-bridge-'));
  const spec = doc[remiKey];
  const convId = ${JSON.stringify(CONV_ID)};
  const transcriptPath = path.join(d, 'transcript_full.jsonl');

  const runCmd = (cmd, payload) => {
    const res = spawnSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return { status: res.status, stdout: (res.stdout || '').trim() };
  };

  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-10T12:00:00Z',
      content: '<USER_REQUEST>\\nBuild it cleanly\\n</USER_REQUEST>',
    }) + '\\n',
  );

  runCmd(spec.SessionStart[0].command, {
    hookEventName: 'SessionStart',
    conversationId: convId,
    transcriptPath,
    cwd,
  });

  runCmd(spec.PreInvocation[0].command, {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    transcriptPath,
    invocationNum: 1,
  });

  const preRun = runCmd(spec.PreToolUse[0].hooks[0].command, {
    hookEventName: 'PreToolUse',
    conversationId: convId,
    transcriptPath,
    toolCall: {
      id: 'fake-tc-run',
      name: 'run_command',
      args: { CommandLine: 'echo ok', toolSummary: 'Echo ok' },
    },
  });
  fs.writeFileSync(path.join(d, 'pre_run.json'), JSON.stringify(preRun));

  const preAsk = runCmd(spec.PreToolUse[1].hooks[0].command, {
    hookEventName: 'PreToolUse',
    conversationId: convId,
    transcriptPath,
    toolCall: {
      id: 'fake-tc-ask',
      name: 'ask_question',
      args: { questions: [{ question: 'Proceed with deploy?', options: ['Yes', 'No'] }] },
    },
  });
  fs.writeFileSync(path.join(d, 'pre_ask.json'), JSON.stringify(preAsk));

  runCmd(spec.PostToolUse[0].hooks[0].command, {
    hookEventName: 'PostToolUse',
    conversationId: convId,
    transcriptPath,
    toolCall: { id: 'fake-tc-ask', name: 'ask_question' },
  });

  fs.appendFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-10T12:00:02Z',
      model: 'gemini-2.5-pro',
      content: 'All builds succeeded.',
    }) + '\\n',
  );

  runCmd(spec.Stop[0].command, {
    hookEventName: 'Stop',
    conversationId: convId,
    transcriptPath,
    executionNum: 0,
    terminationReason: 'NONE',
  });

  runCmd(spec.PreInvocation[0].command, {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    transcriptPath,
    invocationNum: 2,
  });
  runCmd(spec.Stop[0].command, {
    hookEventName: 'Stop',
    conversationId: convId,
    transcriptPath,
    executionNum: 0,
    terminationReason: 'ERROR',
    error: 'Upstream model quota exhausted',
  });

  // Third turn tests #1226 dedup: PreInvocation -> Stop(ERROR) twice without PostInvocation must only alert once,
  // then PostInvocation clears turnSucceeded so a later Stop(ERROR) fires again.
  runCmd(spec.PreInvocation[0].command, {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    transcriptPath,
    invocationNum: 3,
  });
  runCmd(spec.Stop[0].command, {
    hookEventName: 'Stop',
    conversationId: convId,
    transcriptPath,
    executionNum: 0,
    terminationReason: 'ERROR',
    error: 'Upstream model quota exhausted',
  });

  // Fourth turn: continuationActive=true reentry preserves turn & does not complete turn yet
  runCmd(spec.PostInvocation[0].command, {
    hookEventName: 'PostInvocation',
    conversationId: convId,
    transcriptPath,
    invocationNum: 3,
  });
  runCmd(spec.Stop[0].command, {
    hookEventName: 'Stop',
    conversationId: convId,
    transcriptPath,
    executionNum: 1,
    continuationActive: true,
    terminationReason: 'NONE',
  });

  // Fifth turn ends cleanly with empty transcript reply after USER_INPUT (must not reuse prior turn prose)
  runCmd(spec.PreInvocation[0].command, {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    transcriptPath,
    invocationNum: 4,
  });
  runCmd(spec.Stop[0].command, {
    hookEventName: 'Stop',
    conversationId: convId,
    transcriptPath,
    executionNum: 0,
    terminationReason: 'ERROR',
    error: 'Upstream model quota exhausted',
  });

  fs.writeFileSync(path.join(d, 'lifecycle-done'), '1');
} else if (mode === 'subagent') {
  // #1883: the id shapes the live agy 1.5.30 probe showed. The main agent's hooks carry
  // conversationId === rootConversationId; the subagent's carry its own conversationId
  // and transcriptPath, with rootConversationId set to the main conversation.
  const { spawn } = await import('node:child_process');
  const cwd = process.cwd();
  const doc = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'hooks.json'), 'utf8'));
  const spec = doc[Object.keys(doc).find((k) => k.startsWith('remi-bridge-'))];
  const root = ${JSON.stringify(CONV_ID)};
  const subConv = ${JSON.stringify(SUB_CONV_ID)};
  const mainT = path.join(d, 'transcript_full.jsonl');
  const subT = path.join(d, 'sub_transcript_full.jsonl');
  const main = { conversationId: root, rootConversationId: root, transcriptPath: mainT };
  const sub = { conversationId: subConv, rootConversationId: root, transcriptPath: subT };
  const step = (file, i, source, type, content) =>
    fs.appendFileSync(file, JSON.stringify({ step_index: i, source, type, status: 'DONE', created_at: '2026-12-13T00:00:00Z', content }) + '\\n');
  const runCmd = (cmd, payload) => {
    const res = spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(payload), encoding: 'utf8' });
    return { status: res.status, stdout: (res.stdout || '').trim() };
  };
  const runAsync = (cmd, payload) => new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', cmd]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('close', (status) => resolve({ status, stdout: out.trim() }));
    p.stdin.end(JSON.stringify(payload));
  });

  step(mainT, 1, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\\nDelegate it\\n</USER_REQUEST>');
  step(subT, 1, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\\nSUBAGENT TASK\\n</USER_REQUEST>');
  runCmd(spec.SessionStart[0].command, { hookEventName: 'SessionStart', ...main });
  runCmd(spec.PreInvocation[0].command, { hookEventName: 'PreInvocation', ...main, invocationNum: 1 });
  const held = runAsync(spec.PreToolUse[0].hooks[0].command, {
    hookEventName: 'PreToolUse', ...main,
    toolCall: { id: 'main-tc-run', name: 'run_command', args: { CommandLine: 'make release' } },
  });
  while (!fs.existsSync(path.join(d, 'card-seen'))) await Bun.sleep(20);

  runCmd(spec.SessionStart[0].command, { hookEventName: 'SessionStart', ...sub });
  runCmd(spec.PreInvocation[0].command, { hookEventName: 'PreInvocation', ...sub, invocationNum: 1 });
  const subRun = runCmd(spec.PreToolUse[0].hooks[0].command, {
    hookEventName: 'PreToolUse', ...sub,
    toolCall: { id: 'sub-tc-run', name: 'run_command', args: { CommandLine: 'echo SUB_RAN' } },
  });
  fs.writeFileSync(path.join(d, 'sub_run.json'), JSON.stringify(subRun));
  runCmd(spec.PostToolUse[0].hooks[0].command, { hookEventName: 'PostToolUse', ...sub, toolCall: { id: 'sub-tc-run', name: 'run_command' } });
  step(subT, 2, 'MODEL', 'PLANNER_RESPONSE', 'SUBAGENT REPLY');
  runCmd(spec.PostInvocation[0].command, { hookEventName: 'PostInvocation', ...sub, invocationNum: 1 });
  runCmd(spec.Stop[0].command, { hookEventName: 'Stop', ...sub, executionNum: 0, terminationReason: 'NONE' });
  fs.writeFileSync(path.join(d, 'sub-done'), '1');

  fs.writeFileSync(path.join(d, 'main_run.json'), JSON.stringify(await held));
  runCmd(spec.PostToolUse[0].hooks[0].command, { hookEventName: 'PostToolUse', ...main, toolCall: { id: 'main-tc-run', name: 'run_command' } });
  step(mainT, 2, 'MODEL', 'PLANNER_RESPONSE', 'Main turn finished.');
  runCmd(spec.Stop[0].command, { hookEventName: 'Stop', ...main, executionNum: 0, terminationReason: 'NONE' });
  fs.writeFileSync(path.join(d, 'lifecycle-done'), '1');
} else if (mode === 'resume-subagent-root') {
  const { spawn } = await import('node:child_process');
  const cwd = process.cwd();
  const doc = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'hooks.json'), 'utf8'));
  const spec = doc[Object.keys(doc).find((k) => k.startsWith('remi-bridge-'))];
  const parentRoot = ${JSON.stringify(CONV_ID)};
  const resumedUpper = ${JSON.stringify(SUB_CONV_ID.toUpperCase())};
  const childConv = ${JSON.stringify(CHILD_CONV_ID)};
  const mainT = path.join(d, 'transcript_full.jsonl');
  const childT = path.join(d, 'child_transcript_full.jsonl');
  const resumed = { conversationId: resumedUpper, rootConversationId: parentRoot, transcriptPath: mainT };
  const child = { conversationId: childConv, rootConversationId: parentRoot, transcriptPath: childT };
  const step = (file, i, source, type, content) =>
    fs.appendFileSync(file, JSON.stringify({ step_index: i, source, type, status: 'DONE', created_at: '2026-12-13T00:00:00Z', content }) + '\\n');
  const runCmd = (cmd, payload) => {
    const res = spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(payload), encoding: 'utf8' });
    return { status: res.status, stdout: (res.stdout || '').trim() };
  };
  const runAsync = (cmd, payload) => new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', cmd]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('close', (status) => resolve({ status, stdout: out.trim() }));
    p.stdin.end(JSON.stringify(payload));
  });

  runCmd(spec.SessionStart[0].command, { hookEventName: 'SessionStart', ...resumed });
  runCmd(spec.PreInvocation[0].command, { hookEventName: 'PreInvocation', ...resumed, invocationNum: 1 });
  step(mainT, 2, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\\nContinue here\\n</USER_REQUEST>');

  const held = runAsync(spec.PreToolUse[0].hooks[0].command, {
    hookEventName: 'PreToolUse', ...resumed,
    toolCall: { id: 'resumed-tc-run', name: 'run_command', args: { CommandLine: 'npm test' } },
  });
  while (!fs.existsSync(path.join(d, 'card-seen'))) await Bun.sleep(20);

  const childRun = runCmd(spec.PreToolUse[0].hooks[0].command, {
    hookEventName: 'PreToolUse', ...child,
    toolCall: { id: 'resumed-tc-run', name: 'run_command', args: { CommandLine: 'echo CHILD' } },
  });
  fs.writeFileSync(path.join(d, 'child_run.json'), JSON.stringify(childRun));
  runCmd(spec.Stop[0].command, { hookEventName: 'Stop', ...child, executionNum: 0, terminationReason: 'NONE' });
  fs.writeFileSync(path.join(d, 'child-done'), '1');

  fs.writeFileSync(path.join(d, 'resumed_run.json'), JSON.stringify(await held));
  runCmd(spec.PostToolUse[0].hooks[0].command, { hookEventName: 'PostToolUse', ...resumed, toolCall: { id: 'resumed-tc-run', name: 'run_command' } });
  step(mainT, 3, 'MODEL', 'PLANNER_RESPONSE', 'Resumed turn finished.');
  runCmd(spec.Stop[0].command, { hookEventName: 'Stop', ...resumed, executionNum: 0, terminationReason: 'NONE' });
  fs.writeFileSync(path.join(d, 'lifecycle-done'), '1');
} else if (mode === 'hold-until-release') {
  while (!fs.existsSync(path.join(d, 'release'))) {
    await Bun.sleep(25);
  }
} else if (mode === 'status-bar-pty') {
  const readSize = () => {
    const res = spawnSync('stty', ['size'], { stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8' });
    return (res.stdout || '').trim() || \`\${process.stdout.rows ?? ''} \${process.stdout.columns ?? ''}\`.trim();
  };
  const writeAtomic = (name, text) => {
    const tmp = path.join(d, \`\${name}.\${process.pid}.tmp\`);
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, path.join(d, name));
  };
  const sizes = [];
  const recordSize = () => {
    sizes.push(readSize());
    writeAtomic('sizes.json', JSON.stringify(sizes));
  };
  // Register resize/exit listeners before publishing readiness (size and stdout) so an immediate
  // resize or SIGHUP detach from the caller cannot beat the SIGWINCH listener.
  process.stdout.on('resize', recordSize);
  process.on('SIGTERM', () => {
    recordSize();
    process.exit(0);
  });
  sizes.push(readSize());
  writeAtomic('sizes.json', JSON.stringify(sizes));
  writeAtomic('size', sizes[0]);
  process.stdout.write('hello-from-fake-agy\\n');
  let sentReset = false;
  let sentAltEnter = false;
  let sentAltExit = false;
  while (!fs.existsSync(path.join(d, 'release'))) {
    if (!sentReset && fs.existsSync(path.join(d, 'emit-reset'))) {
      sentReset = true;
      process.stdout.write('\\x1b[r');
    }
    if (!sentAltEnter && fs.existsSync(path.join(d, 'emit-alt-enter'))) {
      sentAltEnter = true;
      process.stdout.write('\\x1b[?1049h');
    }
    if (!sentAltExit && fs.existsSync(path.join(d, 'emit-alt-exit'))) {
      sentAltExit = true;
      process.stdout.write('\\x1b[?1049l');
    }
    await Bun.sleep(20);
  }
}
process.exit(0);
`;

async function runCli(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', CLI_PATH, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 10000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

describe('AgyHarness descriptors and preflight gates', () => {
  let tmpDir: string;
  let workDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-preflight-')));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    store = new SessionStore(path.join(tmpDir, 'sessions.json'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('reports Antigravity harness descriptors and throws without launchDeps', () => {
    const bare = new AgyHarness();
    expect(bare.gracefulExitInput).toBeNull();
    expect(bare.resumeArgs(CONV_ID)).toEqual(['--conversation', CONV_ID]);
    expect(bare.transcriptPath()).toBeNull();
    expect(() => bare.preflight([], workDir)).toThrow('without launch dependencies');
    expect(() =>
      bare.createSession({
        sessionId: generateId(),
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: false,
        reservedRows: 0,
        messageApi: {} as MessageAPI,
        sendMessage: () => {},
        sendAndRecord: () => {},
      }),
    ).toThrow('without launch dependencies');

    expect(agyResumeCommand('/tmp/my app', CONV_ID)).toBe(
      `cd '/tmp/my app' && remi agy -r ${CONV_ID}`,
    );
    expect(agyOlderRemiNotice()).toContain(IDENTITY_SHIM_MIN_VERSION);
    const withFindings = agyOlderRemiNotice([
      { source: 'path', path: '/tmp/old/remi', version: '0.7.15' },
      { source: 'launch-agent', path: '/usr/local/bin/remi', version: null },
    ]);
    expect(withFindings).toContain(IDENTITY_SHIM_MIN_VERSION);
    expect(withFindings).toContain('/tmp/old/remi');
    expect(withFindings).toContain('0.7.15');
    expect(withFindings).toContain('/usr/local/bin/remi');
    expect(withFindings).toContain('unknown version');
    expect(agyLaunchRefusal(new AgyLaunchRefusal('bad', 2))).toEqual({
      message: 'bad',
      exitCode: 2,
    });
  });

  test('checkAgyLaunch enforces legacy-writer gate, cwd validation, and active conversation holds', () => {
    const legacy = checkAgyLaunch(
      {
        sessionStore: store,
        legacyWriters: () => [
          {
            pid: 4321,
            source: 'live-session',
            version: '0.7.10',
            file: 'sessions-4321.json',
            pidIdentity: 'verified',
          },
        ],
      },
      [],
      workDir,
    );
    expect(legacy.ok).toBe(false);
    if (!legacy.ok) {
      expect(legacy.exitCode).toBe(1);
      expect(legacy.message).toContain('remi stop --all');
      expect(legacy.message).toContain(IDENTITY_SHIM_MIN_VERSION);
    }

    const activeId = generateId();
    store.save({
      remiSessionId: activeId,
      claudeSessionId: null,
      harness: 'agy',
      harnessSessionId: CONV_ID,
      projectPath: workDir,
      port: 19200,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
    });

    const held = checkAgyLaunch(
      { sessionStore: store, legacyWriters: () => [] },
      ['-r', CONV_ID],
      workDir,
    );
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.exitCode).toBe(1);
      expect(held.message).toContain(`localhost:19200/${activeId.slice(0, 8)}`);
    }

    store.markExited(activeId, 0);
    const exited = checkAgyLaunch(
      { sessionStore: store, legacyWriters: () => [] },
      ['-r', CONV_ID],
      workDir,
    );
    expect(exited).toEqual({
      ok: true,
      args: ['-r', CONV_ID],
      resumeConversationId: CONV_ID,
      mode: null,
      dangerouslySkipPermissions: false,
      directory: workDir,
    });
  });
});

describe('AgyHarness end-to-end session launch with fake agy executable', () => {
  let tmpDir: string;
  let workDir: string;
  let fakeDir: string;
  let hooksDir: string;
  let originalPath: string | undefined;
  let restoreAmbientEnv: (() => void) | undefined;
  let registry: SessionRegistry;
  let launched: HarnessSession[];
  let servers: ReturnType<typeof createServer>[];

  beforeEach(() => {
    restoreAmbientEnv = scrubAmbientClaudeEnv();
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-e2e-')));
    workDir = path.join(tmpDir, 'repo');
    fakeDir = path.join(tmpDir, 'fake');
    hooksDir = path.join(tmpDir, 'hooks');
    const fakeBin = path.join(tmpDir, 'bin');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'agy'), FAKE_AGY_SCRIPT);
    fs.chmodSync(path.join(fakeBin, 'agy'), 0o755);
    fs.symlinkSync(process.execPath, path.join(fakeBin, 'bun'));

    originalPath = process.env['PATH'];
    process.env['PATH'] = `${fakeBin}:/usr/bin:/bin`;
    process.env['FAKE_AGY_DIR'] = fakeDir;
    process.env['REMI_PASSPHRASE'] = 'secret-passphrase';
    process.env['REMI_PUSH_SECRET'] = 'secret-push-token';
    process.env['TELEGRAM_BOT_TOKEN'] = 'secret-telegram-token';

    registry = new SessionRegistry();
    launched = [];
    servers = [];
  });

  afterEach(async () => {
    for (const s of launched) {
      if (s.pty.isRunning) s.pty.signal('SIGKILL');
      s.dispose();
    }
    for (const srv of servers) {
      srv.close();
      srv.closeAllConnections?.();
    }
    await registry.shutdown();
    __resetWrapperStateForTests();
    process.env['PATH'] = originalPath ?? '/usr/bin:/bin';
    Reflect.deleteProperty(process.env, 'FAKE_AGY_DIR');
    Reflect.deleteProperty(process.env, 'FAKE_AGY_MODE');
    Reflect.deleteProperty(process.env, 'REMI_PASSPHRASE');
    Reflect.deleteProperty(process.env, 'REMI_PUSH_SECRET');
    Reflect.deleteProperty(process.env, 'TELEGRAM_BOT_TOKEN');
    restoreAmbientEnv?.();
    restoreAmbientEnv = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('executes full hook/permission/ask_question/transcript/TurnEventSink/cleanup lifecycle and strips Remi secrets from childEnv', async () => {
    process.env['FAKE_AGY_MODE'] = 'lifecycle';

    const pushRequests: Array<{ kind?: string; title?: string; body?: string }> = [];
    const pushServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      pushRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200);
      res.end('{}');
    });
    servers.push(pushServer);
    await new Promise<void>((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
    const pushPort = (pushServer.address() as { port: number }).port;
    const signalingUrl = `http://127.0.0.1:${pushPort}`;

    const sessionId = generateId();
    const deviceTokens = new Map<string, DeviceTokenEntry>([
      [
        'a'.repeat(64),
        {
          token: 'a'.repeat(64),
          platform: 'ios',
          registeredAt: Date.now(),
          connectionId: generateId(),
        },
      ],
    ]);
    const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl,
          legacyEnabled: true,
          authorityDirectory: tmpDir,
          pushSecret: 'test-push-secret',
        }),
        getPrimarySessionId: () => sessionId,
      },
      sessionId,
    );
    const turnEvents = createTurnEventSink({
      config: () => ({ onTurnComplete: true, turnCompleteMinSeconds: 0 }),
      deviceTokens: () => deviceTokens.values(),
      sessionName: () => 'repo',
      notifiers: new Map([[sessionId, dispatcher]]),
      signalingUrl: () => signalingUrl,
      pushSecret: () => 'test-push-secret',
      legacyPolicy: () => ({ legacyEnabled: true, authorityDirectory: tmpDir }),
      send: sendPushTrigger,
      log: () => {},
      onError: () => {},
    });

    const sentMessages: string[] = [];
    const recordedTranscript: TranscriptContentMessage[] = [];
    const statuses: string[] = [];
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onQuestion: (question, opts) => {
          const answerPath = question.terminalOnly === true ? 'none' : opts?.answerPath;
          registry.addQuestion(sessionId, {
            ...question,
            ...(opts?.held === true ? { held: true } : {}),
            ...(answerPath !== undefined ? { answerPath } : {}),
          });
        },
        onStatusChange: (status) => statuses.push(status),
      },
    );

    const harness = new AgyHarness({
      hooksDir,
      sessionRegistry: registry,
      sessionStore,
      bindingStore,
      liveSessionsRegistry: liveRegistry,
      currentPort: () => 19300,
      wsPort: () => 19300,
      cleanup: () => new Promise<void>(() => {}),
      env: () => process.env,
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 5000,
      maxBulletLength: () => 200,
      onQuestionResolved: () => {},
      log: () => {},
      turnEvents,
      trustNoticeDelayMs: 5000,
    });

    const session = harness.createSession({
      sessionId,
      workingDirectory: workDir,
      extraArgs: ['--model', 'gemini-2.5-pro'],
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendMessage: (msg) => sentMessages.push(msg),
      sendAndRecord: (msg) => {
        if (msg.type === 'transcript_content') {
          recordedTranscript.push(msg as TranscriptContentMessage);
        }
      },
    });
    launched.push(session);
    expect(session.acceptsTypedChat).toBe(false);
    expect(sessionHasChatWriter(session)).toBe(false);
    expect(sessionChatMode(session)).toBe('read_only');
    expect(session.chat).toBeDefined();

    // Normalized once and registered before start(), as cli.ts does (A3a).
    const registered = normalizeHarnessSession(session);
    registry.registerSession(sessionId, workDir, registered, messageApi, true, false);
    expect(registry.getSession(sessionId)?.runtime).toBe(registered.runtime);
    expect(registry.getSession(sessionId)?.terminal).toBe(session.pty);
    expect(registered.acceptsTypedChat).toBe(false);
    expect(registered.chat).toBe(session.chat);
    expect(registered.runtime.childPid).toBeNull();

    await registered.start();
    expect(registered.runtime.childPid).not.toBeNull();
    expect(registered.runtime.childPid).toBe(session.pty.childPid);

    const currentQuestions = (): Question[] =>
      [...(registry.activeSession?.currentQuestions.values() ?? [])].filter((q) => !q.isAnswered);

    await until(() => currentQuestions().length === 1, 'held run_command question');
    const heldCard = mustItem(currentQuestions()[0], 'held card');
    expect(heldCard.text).toBe('Allow run_command: echo ok');
    const yesOpt = mustItem(
      heldCard.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(session.decisions.answerHeld(heldCard.id, { kind: 'option', option: yesOpt })).toBe(
      'resolved',
    );

    await until(
      () => fs.existsSync(path.join(fakeDir, 'lifecycle-done')),
      'fake agy lifecycle completion',
    );
    await until(() => !registered.runtime.isRunning, 'fake agy exit');
    session.dispose();
    await Promise.all([registered.runtime.close(), registered.runtime.close()]);
    expect(registered.runtime.isRunning).toBe(false);

    const childEnv = JSON.parse(fs.readFileSync(path.join(fakeDir, 'env.json'), 'utf8')) as {
      REMI_PASSPHRASE: string | null;
      REMI_PUSH_SECRET: string | null;
      TELEGRAM_BOT_TOKEN: string | null;
      KEYS: string[];
    };
    expect(childEnv.REMI_PASSPHRASE).toBeNull();
    expect(childEnv.REMI_PUSH_SECRET).toBeNull();
    expect(childEnv.TELEGRAM_BOT_TOKEN).toBeNull();
    expect(childEnv.KEYS.some((k) => k.includes('NONCE') || k.includes('BRIDGE'))).toBe(false);

    expect(JSON.parse(fs.readFileSync(path.join(fakeDir, 'argv.json'), 'utf8'))).toEqual([
      '--model',
      'gemini-2.5-pro',
    ]);

    const preRun = JSON.parse(fs.readFileSync(path.join(fakeDir, 'pre_run.json'), 'utf8')) as {
      status: number;
      stdout: string;
    };
    expect(preRun.status).toBe(0);
    expect(JSON.parse(preRun.stdout)).toEqual({ decision: 'allow' });

    const preAsk = JSON.parse(fs.readFileSync(path.join(fakeDir, 'pre_ask.json'), 'utf8')) as {
      status: number;
      stdout: string;
    };
    expect(preAsk.status).toBe(0);
    expect(JSON.parse(preAsk.stdout)).toEqual({ decision: 'allow' });

    expect(sessionStore.findByRemiSessionId(sessionId)?.harness).toBe('agy');
    expect(sessionStore.findByRemiSessionId(sessionId)?.harnessSessionId).toBe(CONV_ID);
    expect(recordedTranscript.length).toBeGreaterThanOrEqual(2);

    const history: TranscriptContentMessage[] = [];
    const chat = mustItem(session.chat, 'session.chat');
    const count = await chat.readHistory((m) => history.push(m));
    expect(count).toBe(2);
    expect(history.map((h) => h.content)).toEqual(['Build it cleanly', 'All builds succeeded.']);

    await until(
      () => pushRequests.filter((r) => r.kind === 'turn_failed').length >= 2,
      'second turn_failed push after PostInvocation reset',
    );
    // Stop #2 sent turn_failed #1; retry PreInvocation + Stop(ERROR) #3 stayed deduped (#1226) = still 1;
    // only after PostInvocation reset did Stop(ERROR) #5 send turn_failed #2!
    const failedPushes = pushRequests.filter((r) => r.kind === 'turn_failed');
    expect(failedPushes).toHaveLength(2);
    expect(
      pushRequests.filter(
        (r) => r.kind === 'turn_complete' && r.body?.includes('All builds succeeded.'),
      ),
    ).toHaveLength(1);
    expect(failedPushes.every((r) => r.body?.includes('Upstream model quota exhausted'))).toBe(
      true,
    );

    expect(statuses).toContain('thinking');
    expect(statuses).toContain('idle');
    expect(fs.existsSync(path.join(workDir, '.agents'))).toBe(false);
    expect(fs.existsSync(path.join(hooksDir, `agy-bridge-${sessionId}.json`))).toBe(false);
  }, 15000);

  test('#1881/#1883: a subagent leaves the main hold, the root binding and transcript, and one turn-complete per main turn untouched', async () => {
    process.env['FAKE_AGY_MODE'] = 'subagent';

    const pushRequests: Array<{ kind?: string; body?: string }> = [];
    const pushServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      pushRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200);
      res.end('{}');
    });
    servers.push(pushServer);
    await new Promise<void>((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
    const signalingUrl = `http://127.0.0.1:${(pushServer.address() as { port: number }).port}`;

    const sessionId = generateId();
    const deviceTokens = new Map<string, DeviceTokenEntry>([
      [
        'b'.repeat(64),
        {
          token: 'b'.repeat(64),
          platform: 'ios',
          registeredAt: Date.now(),
          connectionId: generateId(),
        },
      ],
    ]);
    const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl,
          legacyEnabled: true,
          authorityDirectory: tmpDir,
          pushSecret: 'test-push-secret',
        }),
        getPrimarySessionId: () => sessionId,
      },
      sessionId,
    );
    const turnEvents = createTurnEventSink({
      config: () => ({ onTurnComplete: true, turnCompleteMinSeconds: 0 }),
      deviceTokens: () => deviceTokens.values(),
      sessionName: () => 'repo',
      notifiers: new Map([[sessionId, dispatcher]]),
      signalingUrl: () => signalingUrl,
      pushSecret: () => 'test-push-secret',
      legacyPolicy: () => ({ legacyEnabled: true, authorityDirectory: tmpDir }),
      send: sendPushTrigger,
      log: () => {},
      onError: () => {},
    });

    const presented: Question[] = [];
    const recordedTranscript: TranscriptContentMessage[] = [];
    const logs: string[] = [];
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onQuestion: (question, opts) => {
          presented.push(question);
          registry.addQuestion(sessionId, {
            ...question,
            ...(opts?.held === true ? { held: true } : {}),
          });
        },
      },
    );

    const harness = new AgyHarness({
      hooksDir,
      sessionRegistry: registry,
      sessionStore,
      bindingStore,
      liveSessionsRegistry: liveRegistry,
      currentPort: () => 19302,
      wsPort: () => 19302,
      cleanup: () => new Promise<void>(() => {}),
      env: () => process.env,
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 8000,
      maxBulletLength: () => 200,
      onQuestionResolved: () => {},
      log: (line) => logs.push(line),
      turnEvents,
      trustNoticeDelayMs: 5000,
    });
    const session = harness.createSession({
      sessionId,
      workingDirectory: workDir,
      extraArgs: [],
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendMessage: () => {},
      sendAndRecord: (msg) => {
        if (msg.type === 'transcript_content') {
          recordedTranscript.push(msg as TranscriptContentMessage);
        }
      },
    });
    launched.push(session);
    registry.registerSession(sessionId, workDir, session.pty, messageApi, true, false);
    await session.start();

    await until(() => presented.length === 1, 'main-agent held card');
    const card = mustItem(presented[0], 'main card');
    expect(card.text).toBe('Allow run_command: make release');
    expect(session.decisions.isHeld(card.id)).toBe(true);
    fs.writeFileSync(path.join(fakeDir, 'card-seen'), '1');

    await until(() => fs.existsSync(path.join(fakeDir, 'sub-done')), 'subagent sequence');
    // The whole subagent sequence ran while the main card was held.
    expect(session.decisions.isHeld(card.id)).toBe(true);
    expect(presented).toHaveLength(1);
    expect(sessionStore.findByRemiSessionId(sessionId)?.harnessSessionId).toBe(CONV_ID);
    const subRun = JSON.parse(fs.readFileSync(path.join(fakeDir, 'sub_run.json'), 'utf8')) as {
      status: number;
      stdout: string;
    };
    expect(subRun.status).toBe(0);
    expect(JSON.parse(subRun.stdout)).toEqual({ decision: 'ask' });

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(session.decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    await until(() => fs.existsSync(path.join(fakeDir, 'lifecycle-done')), 'main turn end');
    const mainRun = JSON.parse(fs.readFileSync(path.join(fakeDir, 'main_run.json'), 'utf8')) as {
      stdout: string;
    };
    expect(JSON.parse(mainRun.stdout)).toEqual({ decision: 'allow' });

    await until(
      () => pushRequests.some((r) => r.kind === 'turn_complete'),
      'main turn_complete push',
    );
    await until(() => !session.pty.isRunning, 'fake agy exit');
    await Bun.sleep(100);
    const completes = pushRequests.filter((r) => r.kind === 'turn_complete');
    expect(completes).toHaveLength(1);
    expect(completes[0]?.body).toContain('Main turn finished.');
    expect(pushRequests.some((r) => r.body?.includes('SUBAGENT'))).toBe(false);

    expect(sessionStore.findByRemiSessionId(sessionId)?.harnessSessionId).toBe(CONV_ID);
    expect(recordedTranscript.some((m) => m.content.includes('SUBAGENT'))).toBe(false);
    const history: TranscriptContentMessage[] = [];
    await mustItem(session.chat, 'session.chat').readHistory((m) => history.push(m));
    expect(history.map((h) => h.content)).toEqual(['Delegate it', 'Main turn finished.']);
    expect(
      logs.filter((l) => l.includes('subagent run_command left to the terminal')),
    ).toHaveLength(1);
    session.dispose();
  }, 20000);

  test('#1882: remi agy -r <id> stays main-agent when persisted rootConversationId points to an earlier parent, while its own child subagent still gets ask', async () => {
    process.env['FAKE_AGY_MODE'] = 'resume-subagent-root';

    const pushRequests: Array<{ kind?: string; body?: string }> = [];
    const pushServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      pushRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200);
      res.end('{}');
    });
    servers.push(pushServer);
    await new Promise<void>((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
    const signalingUrl = `http://127.0.0.1:${(pushServer.address() as { port: number }).port}`;

    const sessionId = generateId();
    const deviceTokens = new Map<string, DeviceTokenEntry>([
      [
        'c'.repeat(64),
        {
          token: 'c'.repeat(64),
          platform: 'ios',
          registeredAt: Date.now(),
          connectionId: generateId(),
        },
      ],
    ]);
    const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
    const dispatcher = new NotificationDispatcher(
      {
        sessionRegistry: registry,
        deviceTokens,
        pushConfig: () => ({
          signalingUrl,
          legacyEnabled: true,
          authorityDirectory: tmpDir,
          pushSecret: 'test-push-secret',
        }),
        getPrimarySessionId: () => sessionId,
      },
      sessionId,
    );
    const turnEvents = createTurnEventSink({
      config: () => ({ onTurnComplete: true, turnCompleteMinSeconds: 0 }),
      deviceTokens: () => deviceTokens.values(),
      sessionName: () => 'repo',
      notifiers: new Map([[sessionId, dispatcher]]),
      signalingUrl: () => signalingUrl,
      pushSecret: () => 'test-push-secret',
      legacyPolicy: () => ({ legacyEnabled: true, authorityDirectory: tmpDir }),
      send: sendPushTrigger,
      log: () => {},
      onError: () => {},
    });

    const presented: Question[] = [];
    const resolved: Array<{ reason: string }> = [];
    const recordedTranscript: TranscriptContentMessage[] = [];
    const messageApi = new MessageAPI(
      { sessionId },
      {
        onQuestion: (question, opts) => {
          presented.push(question);
          registry.addQuestion(sessionId, {
            ...question,
            ...(opts?.held === true ? { held: true } : {}),
          });
        },
      },
    );

    const harness = new AgyHarness({
      hooksDir,
      sessionRegistry: registry,
      sessionStore,
      bindingStore,
      liveSessionsRegistry: liveRegistry,
      currentPort: () => 19303,
      wsPort: () => 19303,
      cleanup: () => new Promise<void>(() => {}),
      env: () => process.env,
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 8000,
      maxBulletLength: () => 200,
      onQuestionResolved: (_sid, _qid, reason) => resolved.push({ reason }),
      log: () => {},
      turnEvents,
      trustNoticeDelayMs: 5000,
    });
    const session = harness.createSession({
      sessionId,
      workingDirectory: workDir,
      extraArgs: ['-r', SUB_CONV_ID.toUpperCase()],
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendMessage: () => {},
      sendAndRecord: (msg) => {
        if (msg.type === 'transcript_content') {
          recordedTranscript.push(msg as TranscriptContentMessage);
        }
      },
    });
    launched.push(session);
    registry.registerSession(sessionId, workDir, session.pty, messageApi, true, false);
    await session.start();

    await until(() => presented.length === 1, 'resumed session held card');
    const card = mustItem(presented[0], 'resumed main card');
    expect(card.text).toBe('Allow run_command: npm test');
    expect(session.decisions.isHeld(card.id)).toBe(true);
    fs.writeFileSync(path.join(fakeDir, 'card-seen'), '1');

    await until(() => fs.existsSync(path.join(fakeDir, 'child-done')), 'child subagent completion');
    // Child subagent got ask with no card and did not release the resumed session's hold.
    expect(session.decisions.isHeld(card.id)).toBe(true);
    expect(presented).toHaveLength(1);
    expect(resolved).toHaveLength(0);
    const childRun = JSON.parse(fs.readFileSync(path.join(fakeDir, 'child_run.json'), 'utf8')) as {
      status: number;
      stdout: string;
    };
    expect(childRun.status).toBe(0);
    expect(JSON.parse(childRun.stdout)).toEqual({ decision: 'ask' });

    const yes = mustItem(
      card.options.find((o) => o.isYes),
      'Yes option',
    );
    expect(session.decisions.answerHeld(card.id, { kind: 'option', option: yes })).toBe('resolved');
    await until(() => fs.existsSync(path.join(fakeDir, 'lifecycle-done')), 'resumed turn end');
    const resumedRun = JSON.parse(
      fs.readFileSync(path.join(fakeDir, 'resumed_run.json'), 'utf8'),
    ) as { stdout: string };
    expect(JSON.parse(resumedRun.stdout)).toEqual({ decision: 'allow' });

    await until(
      () => pushRequests.some((r) => r.kind === 'turn_complete'),
      'resumed turn_complete push',
    );
    await until(() => !session.pty.isRunning, 'fake agy exit');
    expect(pushRequests.filter((r) => r.kind === 'turn_complete')).toHaveLength(1);
    expect(pushRequests[0]?.body).toContain('Resumed turn finished.');
    expect(sessionStore.findByRemiSessionId(sessionId)?.harnessSessionId).toBe(SUB_CONV_ID);
    expect(recordedTranscript.some((m) => m.content.includes('Resumed turn finished.'))).toBe(true);
    session.dispose();
  }, 20000);

  test('emits folder-trust startup notice when hooks have not fired before trustNoticeDelayMs', async () => {
    process.env['FAKE_AGY_MODE'] = 'hold-until-release';

    const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const bindingStore = new SessionBindingStore(sessionStore);
    const liveRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
    const sessionId = generateId();
    const notices: string[] = [];
    const logs: string[] = [];

    const messageApi = new MessageAPI(
      { sessionId },
      {
        onStructuredMessage: (structured) => {
          notices.push(structured.content);
        },
      },
    );

    const harness = new AgyHarness({
      hooksDir,
      sessionRegistry: registry,
      sessionStore,
      bindingStore,
      liveSessionsRegistry: liveRegistry,
      currentPort: () => 19301,
      wsPort: () => 19301,
      cleanup: () => new Promise<void>(() => {}),
      env: () => process.env,
      legacyWriters: () => [],
      permissionTimeoutSec: () => 90,
      holdMsForTool: () => 5000,
      maxBulletLength: () => 200,
      onQuestionResolved: () => {},
      log: (line) => logs.push(line),
      trustNoticeDelayMs: 60,
    });

    const session = harness.createSession({
      sessionId,
      workingDirectory: workDir,
      extraArgs: [],
      passThrough: false,
      reservedRows: 0,
      messageApi,
      sendMessage: () => {},
      sendAndRecord: () => {},
    });
    launched.push(session);

    await session.start();
    await until(
      () => notices.some((n) => n.includes('Yes, I trust this folder')),
      'folder-trust deferral notice',
    );
    expect(logs.some((l) => l.includes('Yes, I trust this folder'))).toBe(true);

    fs.writeFileSync(path.join(fakeDir, 'release'), '1');
    await until(() => !session.pty.isRunning, 'held fake agy release exit');
  }, 10000);

  test('#1884: forwards reservedRows (rows - 1 in passThrough, 120x40 headless) and invokes observeLocalPtyOutput on local PTY output', async () => {
    process.env['FAKE_AGY_MODE'] = 'status-bar-pty';

    const original = {
      rows: Object.getOwnPropertyDescriptor(process.stdout, 'rows'),
      columns: Object.getOwnPropertyDescriptor(process.stdout, 'columns'),
    };
    Object.defineProperty(process.stdout, 'rows', {
      value: 33,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdout, 'columns', {
      value: 77,
      configurable: true,
      writable: true,
    });

    const terminalPath = path.join(tmpDir, 'terminal.out');
    const terminalFd = fs.openSync(terminalPath, 'w');
    try {
      setPtyStdoutFd(terminalFd);
      setWrapperDetached(false);

      const sessionStore = new SessionStore(path.join(tmpDir, 'sessions.json'));
      const bindingStore = new SessionBindingStore(sessionStore);
      const liveRegistry = new SessionRegistryFile(path.join(tmpDir, 'live.json'));
      const observed: string[] = [];

      const harness = new AgyHarness({
        hooksDir,
        sessionRegistry: registry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry: liveRegistry,
        currentPort: () => 19304,
        wsPort: () => 19304,
        cleanup: () => new Promise<void>(() => {}),
        env: () => process.env,
        legacyWriters: () => [],
        permissionTimeoutSec: () => 90,
        holdMsForTool: () => 5000,
        maxBulletLength: () => 200,
        onQuestionResolved: () => {},
        observeLocalPtyOutput: (data) => {
          observed.push(Buffer.from(data).toString('utf8'));
        },
        log: () => {},
        trustNoticeDelayMs: 5000,
      });

      const makeMessageApi = (sid: ReturnType<typeof generateId>) =>
        new MessageAPI({ sessionId: sid }, {});

      // 1. passThrough: true + reservedRows: 1 -> child gets (rows - 1) x cols and observeLocalPtyOutput fires
      const sid1 = generateId();
      const s1 = harness.createSession({
        sessionId: sid1,
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: true,
        reservedRows: 1,
        messageApi: makeMessageApi(sid1),
        sendMessage: () => {},
        sendAndRecord: () => {},
      });
      launched.push(s1);
      await s1.start();

      await until(
        () =>
          fs.existsSync(path.join(fakeDir, 'size')) &&
          fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim() !== '',
        'fake agy passThrough reserved size',
      );
      expect(fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim()).toBe(
        `${childRows(33, true)} 77`,
      );
      await until(
        () => observed.join('').includes('hello-from-fake-agy'),
        'observeLocalPtyOutput to see agy PTY output',
      );
      expect(fs.readFileSync(terminalPath, 'utf8')).toContain('hello-from-fake-agy');

      const childEnv = JSON.parse(fs.readFileSync(path.join(fakeDir, 'env.json'), 'utf8')) as {
        KEYS: string[];
      };
      expect(childEnv.KEYS).not.toContain('REMI_PORT');
      expect(childEnv.KEYS).not.toContain('REMI_STATUS_BAR');
      expect(childEnv.KEYS).not.toContain('CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN');

      fs.writeFileSync(path.join(fakeDir, 'release'), '1');
      await until(() => !s1.pty.isRunning, 'fake agy exit (reservedRows=1)');
      s1.dispose();

      // 2. passThrough: true + reservedRows: 0 -> child gets full 33x77
      fs.rmSync(path.join(fakeDir, 'size'), { force: true });
      fs.rmSync(path.join(fakeDir, 'release'), { force: true });
      const sid2 = generateId();
      const s2 = harness.createSession({
        sessionId: sid2,
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: true,
        reservedRows: 0,
        messageApi: makeMessageApi(sid2),
        sendMessage: () => {},
        sendAndRecord: () => {},
      });
      launched.push(s2);
      await s2.start();
      await until(
        () =>
          fs.existsSync(path.join(fakeDir, 'size')) &&
          fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim() !== '',
        'fake agy passThrough unreserved size',
      );
      expect(fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim()).toBe('33 77');
      fs.writeFileSync(path.join(fakeDir, 'release'), '1');
      await until(() => !s2.pty.isRunning, 'fake agy exit (reservedRows=0)');
      s2.dispose();

      // 3. passThrough: false + reservedRows: 1 -> headless stays deterministic 40x120 and observer is idle
      fs.rmSync(path.join(fakeDir, 'size'), { force: true });
      fs.rmSync(path.join(fakeDir, 'release'), { force: true });
      const observedBeforeHeadless = observed.length;
      const sid3 = generateId();
      const s3 = harness.createSession({
        sessionId: sid3,
        workingDirectory: workDir,
        extraArgs: [],
        passThrough: false,
        reservedRows: 1,
        messageApi: makeMessageApi(sid3),
        sendMessage: () => {},
        sendAndRecord: () => {},
      });
      launched.push(s3);
      await s3.start();
      await until(
        () =>
          fs.existsSync(path.join(fakeDir, 'size')) &&
          fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim() !== '',
        'fake agy headless size',
      );
      expect(fs.readFileSync(path.join(fakeDir, 'size'), 'utf8').trim()).toBe('40 120');
      expect(observed.length).toBe(observedBeforeHeadless);
      fs.writeFileSync(path.join(fakeDir, 'release'), '1');
      await until(() => !s3.pty.isRunning, 'fake agy exit (headless)');
      s3.dispose();
    } finally {
      fs.closeSync(terminalFd);
      for (const key of ['rows', 'columns'] as const) {
        const descriptor = original[key];
        if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
        else Reflect.deleteProperty(process.stdout, key);
      }
    }
  }, 15000);

  test('#1881: permission_cards policy resolves held matcher at launch and emits local-terminal startup notice', async () => {
    process.env['FAKE_AGY_MODE'] = 'hold-until-release';

    const cases: Array<{
      readonly label: string;
      readonly permissionCards: AgyPermissionCardsSetting;
      readonly extraArgs: string[];
      readonly passThrough: boolean;
      readonly expectedMatchers: string[];
      /** The matcher whose calls are only observed; every other one but `ask_question` holds. */
      readonly observed?: string;
      readonly expectLocalNotice: boolean;
    }> = [
      {
        label: 'auto + local + no mode observes all three with startup notice',
        permissionCards: 'auto',
        extraArgs: [],
        passThrough: true,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        observed: 'run_command|write_file|edit_file',
        expectLocalNotice: true,
      },
      {
        label: 'auto + headless + no mode holds full matcher',
        permissionCards: 'auto',
        extraArgs: [],
        passThrough: false,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        expectLocalNotice: false,
      },
      {
        label: 'auto + headless + --mode auto observes all three without local notice',
        permissionCards: 'auto',
        extraArgs: ['--mode', 'auto'],
        passThrough: false,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        observed: 'run_command|write_file|edit_file',
        expectLocalNotice: false,
      },
      {
        label: 'auto + headless + --mode=auto observes all three',
        permissionCards: 'auto',
        extraArgs: ['--mode=auto'],
        passThrough: false,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        observed: 'run_command|write_file|edit_file',
        expectLocalNotice: false,
      },
      {
        label: 'auto + headless + --dangerously-skip-permissions observes all three',
        permissionCards: 'auto',
        extraArgs: ['--dangerously-skip-permissions'],
        passThrough: false,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        observed: 'run_command|write_file|edit_file',
        expectLocalNotice: false,
      },
      {
        label: 'auto + local + --mode accept-edits holds run_command only',
        permissionCards: 'auto',
        extraArgs: ['--mode', 'accept-edits'],
        passThrough: true,
        expectedMatchers: ['run_command', 'write_file|edit_file', 'ask_question'],
        observed: 'write_file|edit_file',
        expectLocalNotice: false,
      },
      {
        label: 'auto + local + duplicate --mode auto --mode plan uses last-wins plan',
        permissionCards: 'auto',
        extraArgs: ['--mode', 'auto', '--mode', 'plan'],
        passThrough: true,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        expectLocalNotice: false,
      },
      {
        label: 'always + local + --mode auto still installs full held matcher',
        permissionCards: 'always',
        extraArgs: ['--mode', 'auto'],
        passThrough: true,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        expectLocalNotice: false,
      },
      {
        label: 'never + headless + --mode plan observes all three',
        permissionCards: 'never',
        extraArgs: ['--mode', 'plan'],
        passThrough: false,
        expectedMatchers: ['run_command|write_file|edit_file', 'ask_question'],
        observed: 'run_command|write_file|edit_file',
        expectLocalNotice: false,
      },
    ];

    for (const c of cases) {
      const subWork = path.join(tmpDir, `case-${generateId().slice(0, 8)}`);
      const subFake = path.join(tmpDir, `fake-${generateId().slice(0, 8)}`);
      fs.mkdirSync(subWork, { recursive: true });
      fs.mkdirSync(subFake, { recursive: true });
      process.env['FAKE_AGY_DIR'] = subFake;

      const sessionStore = new SessionStore(path.join(subFake, 'sessions.json'));
      const bindingStore = new SessionBindingStore(sessionStore);
      const liveRegistry = new SessionRegistryFile(path.join(subFake, 'live.json'));
      const logs: string[] = [];
      const systemMessages: string[] = [];
      const sessionId = generateId();
      const messageApi = new MessageAPI(
        { sessionId },
        {
          onStructuredMessage: (m) => {
            if (m.sender === 'system') systemMessages.push(m.content);
          },
        },
      );

      const harness = new AgyHarness({
        hooksDir,
        sessionRegistry: registry,
        sessionStore,
        bindingStore,
        liveSessionsRegistry: liveRegistry,
        currentPort: () => 19310,
        wsPort: () => 19310,
        cleanup: () => new Promise<void>(() => {}),
        env: () => process.env,
        legacyWriters: () => [],
        permissionCards: () => c.permissionCards,
        permissionTimeoutSec: () => 90,
        holdMsForTool: () => 5000,
        maxBulletLength: () => 200,
        onQuestionResolved: () => {},
        log: (msg) => logs.push(msg),
        trustNoticeDelayMs: 60_000,
      });

      const session = harness.createSession({
        sessionId,
        workingDirectory: subWork,
        extraArgs: c.extraArgs,
        passThrough: c.passThrough,
        reservedRows: 0,
        messageApi,
        sendMessage: () => {},
        sendAndRecord: () => {},
      });
      launched.push(session);
      await session.start();
      await until(() => fs.existsSync(path.join(subFake, 'env.json')), `${c.label} start`);

      const hooksDoc = JSON.parse(
        fs.readFileSync(path.join(subWork, '.agents', 'hooks.json'), 'utf8'),
      ) as Record<
        string,
        {
          PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
          PostToolUse: Array<{ matcher: string }>;
          SessionStart: unknown[];
          PreInvocation: unknown[];
          PostInvocation: unknown[];
          Stop: unknown[];
        }
      >;
      const spec = mustItem(hooksDoc[`remi-bridge-${sessionId.slice(0, 8)}`], c.label);
      expect(
        spec.PreToolUse.map((g) => g.matcher),
        c.label,
      ).toEqual(c.expectedMatchers);
      expect(
        spec.PreToolUse.filter((g) => g.hooks[0]?.command.endsWith(' --observe')).map(
          (g) => g.matcher,
        ),
        c.label,
      ).toEqual(c.observed === undefined ? [] : [c.observed]);
      expect(spec.PostToolUse.map((g) => g.matcher)).toEqual([
        'run_command|write_file|edit_file|ask_question',
      ]);
      expect(spec.SessionStart).toHaveLength(1);
      expect(spec.PreInvocation).toHaveLength(1);
      expect(spec.PostInvocation).toHaveLength(1);
      expect(spec.Stop).toHaveLength(1);

      const hasNotice = logs.some((l) => l.includes('permission_cards = "always"'));
      const hasSystemNotice = systemMessages.some((m) => m.includes('permission_cards = "always"'));
      expect(hasNotice, c.label).toBe(c.expectLocalNotice);
      expect(hasSystemNotice, c.label).toBe(c.expectLocalNotice);

      fs.writeFileSync(path.join(subFake, 'release'), '1');
      await until(() => !session.pty.isRunning, `${c.label} exit`);
      session.dispose();
    }
  }, 20000);

  test('#1881: sibling sessions in the same workspace isolate hooks via REMI_AGY_INSTANCE_ID (even with inherited env) and refuse foreign conversation rotation', async () => {
    process.env['FAKE_AGY_MODE'] = 'hold-until-release';
    const prevInstanceEnv = process.env[AGY_INSTANCE_ID_ENV];
    // Simulate launching a nested `remi agy` from inside an outer `agy` shell.
    process.env[AGY_INSTANCE_ID_ENV] = 'outer-shell-inherited-id';

    const extraRegistries: SessionRegistry[] = [];
    try {
      const fakeA = path.join(tmpDir, 'fake-a');
      const fakeB = path.join(tmpDir, 'fake-b');
      fs.mkdirSync(fakeA, { recursive: true });
      fs.mkdirSync(fakeB, { recursive: true });

      const makeSession = (label: string, port: number, dir: string) => {
        const sid = generateId();
        const sessionReg = new SessionRegistry();
        extraRegistries.push(sessionReg);
        const store = new SessionStore(path.join(dir, 'sessions.json'));
        const bindingStore = new SessionBindingStore(store);
        const liveRegistry = new SessionRegistryFile(path.join(dir, 'live.json'));
        const presented: Question[] = [];
        const logs: string[] = [];
        const recorded: TranscriptContentMessage[] = [];
        const api = new MessageAPI(
          { sessionId: sid },
          {
            onQuestion: (q, opts) => {
              presented.push(q);
              sessionReg.addQuestion(sid, {
                ...q,
                ...(opts?.held === true ? { held: true } : {}),
              });
            },
          },
        );
        const h = new AgyHarness({
          hooksDir,
          sessionRegistry: sessionReg,
          sessionStore: store,
          bindingStore,
          liveSessionsRegistry: liveRegistry,
          currentPort: () => port,
          wsPort: () => port,
          cleanup: () => new Promise<void>(() => {}),
          env: () => process.env,
          // completeEnv intentionally omitted (false) so childEnv must still override inherited REMI_AGY_INSTANCE_ID
          legacyWriters: () => [],
          permissionCards: () => 'always',
          permissionTimeoutSec: () => 90,
          holdMsForTool: () => 5000,
          maxBulletLength: () => 200,
          onQuestionResolved: () => {},
          log: (m) => logs.push(`[${label}] ${m}`),
          trustNoticeDelayMs: 60_000,
        });
        process.env['FAKE_AGY_DIR'] = dir;
        const sess = h.createSession({
          sessionId: sid,
          workingDirectory: workDir,
          extraArgs: [],
          passThrough: false,
          reservedRows: 0,
          messageApi: api,
          sendMessage: () => {},
          sendAndRecord: (msg) => {
            if (msg.type === 'transcript_content') {
              recorded.push(msg as TranscriptContentMessage);
            }
          },
        });
        launched.push(sess);
        sessionReg.registerSession(sid, workDir, sess.pty, api, true, false);
        return { sid, store, sess, presented, logs, recorded };
      };

      const a = makeSession('A', 19320, fakeA);
      await a.sess.start();
      await until(() => fs.existsSync(path.join(fakeA, 'env.json')), 'session A env');

      const b = makeSession('B', 19321, fakeB);
      await b.sess.start();
      await until(() => fs.existsSync(path.join(fakeB, 'env.json')), 'session B env');

      const envA = JSON.parse(fs.readFileSync(path.join(fakeA, 'env.json'), 'utf8')) as {
        REMI_AGY_INSTANCE_ID: string | null;
      };
      const envB = JSON.parse(fs.readFileSync(path.join(fakeB, 'env.json'), 'utf8')) as {
        REMI_AGY_INSTANCE_ID: string | null;
      };
      expect(typeof envA.REMI_AGY_INSTANCE_ID).toBe('string');
      expect(typeof envB.REMI_AGY_INSTANCE_ID).toBe('string');
      expect(envA.REMI_AGY_INSTANCE_ID).not.toBe('outer-shell-inherited-id');
      expect(envB.REMI_AGY_INSTANCE_ID).not.toBe('outer-shell-inherited-id');
      expect(envA.REMI_AGY_INSTANCE_ID).not.toBe(envB.REMI_AGY_INSTANCE_ID);

      const bridgeFileA = path.join(hooksDir, `agy-bridge-${a.sid}.json`);
      const bridgeFileB = path.join(hooksDir, `agy-bridge-${b.sid}.json`);
      const cfgA = JSON.parse(fs.readFileSync(bridgeFileA, 'utf8')) as {
        url: string;
        nonce: string;
        instanceId: string;
      };
      const cfgB = JSON.parse(fs.readFileSync(bridgeFileB, 'utf8')) as {
        url: string;
        nonce: string;
        instanceId: string;
      };
      expect(cfgA.instanceId).toBe(envA.REMI_AGY_INSTANCE_ID as string);
      expect(cfgB.instanceId).toBe(envB.REMI_AGY_INSTANCE_ID as string);

      // Fire BOTH hook entries from .agents/hooks.json under Session A's environment (simulating real agy).
      const hooksDoc = JSON.parse(
        fs.readFileSync(path.join(workDir, '.agents', 'hooks.json'), 'utf8'),
      ) as Record<
        string,
        {
          SessionStart: Array<{ command: string }>;
          PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
        }
      >;
      const specA = mustItem(hooksDoc[`remi-bridge-${a.sid.slice(0, 8)}`], 'spec A');
      const specB = mustItem(hooksDoc[`remi-bridge-${b.sid.slice(0, 8)}`], 'spec B');

      const runHookAs = async (
        cmd: string,
        payload: unknown,
        instanceId: string | undefined,
      ): Promise<{ code: number; stdout: string }> => {
        const proc = Bun.spawn(['/bin/sh', '-c', cmd], {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            PATH: process.env['PATH'] ?? '/usr/bin:/bin',
            HOME: tmpDir,
            ...(instanceId !== undefined ? { [AGY_INSTANCE_ID_ENV]: instanceId } : {}),
          },
        });
        proc.stdin.write(JSON.stringify(payload));
        proc.stdin.end();
        const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        return { code, stdout: stdout.trim() };
      };

      const transcriptA = path.join(fakeA, 'transcript_full.jsonl');
      const foreignTranscript = path.join(fakeB, 'foreign_transcript_full.jsonl');
      // Seed both transcripts with distinct messages before any foreign hook fires so
      // session.chat.readHistory() deterministically proves which transcript is bound.
      fs.writeFileSync(
        transcriptA,
        `${JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-14T00:00:00Z',
          content: 'SESSION A ORIGINAL REPLY',
        })}\n`,
      );
      fs.writeFileSync(
        foreignTranscript,
        `${JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-14T00:00:00Z',
          content: 'FOREIGN SECRET REPLY',
        })}\n`,
      );

      // SessionStart fired from A hits A and skips B cleanly
      const startAOnA = await runHookAs(
        mustItem(specA.SessionStart[0], 'A start').command,
        {
          hookEventName: 'SessionStart',
          conversationId: CONV_ID,
          rootConversationId: CONV_ID,
          transcriptPath: transcriptA,
        },
        cfgA.instanceId,
      );
      const startAOnB = await runHookAs(
        mustItem(specB.SessionStart[0], 'B start').command,
        {
          hookEventName: 'SessionStart',
          conversationId: CONV_ID,
          rootConversationId: CONV_ID,
          transcriptPath: transcriptA,
        },
        cfgA.instanceId,
      );
      expect(startAOnA.code).toBe(0);
      expect(startAOnB.code).toBe(0);
      expect(JSON.parse(startAOnB.stdout)).toEqual({});
      expect(a.store.findByRemiSessionId(a.sid)?.harnessSessionId).toBe(CONV_ID);
      expect(b.store.findByRemiSessionId(b.sid)?.harnessSessionId).toBeNull();

      // PreToolUse fired from A hits A (creates held card) and fails open (exit 1, no card) on B
      const preCmdA = mustItem(specA.PreToolUse[0]?.hooks[0], 'A PreToolUse').command;
      const preCmdB = mustItem(specB.PreToolUse[0]?.hooks[0], 'B PreToolUse').command;
      const holdPromiseA = runHookAs(
        preCmdA,
        {
          hookEventName: 'PreToolUse',
          conversationId: CONV_ID,
          rootConversationId: CONV_ID,
          toolCall: { id: 'tc-iso-a', name: 'run_command', args: { CommandLine: 'echo A' } },
        },
        cfgA.instanceId,
      );
      const leakedToB = await runHookAs(
        preCmdB,
        {
          hookEventName: 'PreToolUse',
          conversationId: CONV_ID,
          rootConversationId: CONV_ID,
          toolCall: { id: 'tc-iso-a', name: 'run_command', args: { CommandLine: 'echo A' } },
        },
        cfgA.instanceId,
      );
      expect(leakedToB.code).toBe(1);
      expect(leakedToB.stdout).toBe('');
      await until(() => a.presented.length === 1, 'Session A held card');
      expect(b.presented).toHaveLength(0);

      const cardA = mustItem(a.presented[0], 'Session A card');
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      // Defense-in-depth: even direct HTTP hooks to Session A with a foreign main
      // conversationId (SessionStart, Stop, PreToolUse) must be rejected before dispatch:
      // they must NOT rotate boundConversationId, overwrite SessionStore, rebind transcript,
      // create cards, or release Session A's open hold.
      const postDirectA = (event: string, payload: Record<string, unknown>) =>
        fetch(cfgA.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-remi-bridge-nonce': cfgA.nonce,
          },
          body: JSON.stringify({ event, payload }),
        });

      const foreignStartResp = await postDirectA('SessionStart', {
        hookEventName: 'SessionStart',
        conversationId: CHILD_CONV_ID,
        rootConversationId: CHILD_CONV_ID,
        transcriptPath: foreignTranscript,
      });
      expect(foreignStartResp.status).toBe(200);
      expect(await foreignStartResp.json()).toEqual({});

      const foreignStopResp = await postDirectA('Stop', {
        hookEventName: 'Stop',
        conversationId: CHILD_CONV_ID,
        rootConversationId: CHILD_CONV_ID,
        transcriptPath: foreignTranscript,
        executionNum: 0,
        terminationReason: 'NONE',
      });
      expect(foreignStopResp.status).toBe(200);
      expect(await foreignStopResp.json()).toEqual({});
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      const foreignPreResp = await postDirectA('PreToolUse', {
        hookEventName: 'PreToolUse',
        conversationId: CHILD_CONV_ID,
        rootConversationId: CHILD_CONV_ID,
        toolCall: {
          id: 'tc-foreign-main',
          name: 'run_command',
          args: { CommandLine: 'echo foreign' },
        },
      });
      expect(foreignPreResp.status).toBe(200);
      expect(await foreignPreResp.json()).toEqual({});
      expect(a.presented).toHaveLength(1);
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      // Through the versioned bridge script, a foreign main PreToolUse fails open (exit 1) with no card.
      const foreignPreViaScript = await runHookAs(
        preCmdA,
        {
          hookEventName: 'PreToolUse',
          conversationId: CHILD_CONV_ID,
          rootConversationId: CHILD_CONV_ID,
          toolCall: {
            id: 'tc-foreign-script',
            name: 'run_command',
            args: { CommandLine: 'echo foreign-script' },
          },
        },
        cfgA.instanceId,
      );
      expect(foreignPreViaScript.code).toBe(1);
      expect(foreignPreViaScript.stdout).toBe('');
      expect(a.presented).toHaveLength(1);
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      // Foreign root-only hooks (missing conversationId, foreign rootConversationId) must also
      // be rejected without creating cards, releasing cardA, or rebinding transcriptA.
      const foreignRootStartResp = await postDirectA('SessionStart', {
        hookEventName: 'SessionStart',
        rootConversationId: CHILD_CONV_ID,
        transcriptPath: foreignTranscript,
      });
      expect(foreignRootStartResp.status).toBe(200);
      expect(await foreignRootStartResp.json()).toEqual({});

      const foreignRootStopResp = await postDirectA('Stop', {
        hookEventName: 'Stop',
        rootConversationId: CHILD_CONV_ID,
        transcriptPath: foreignTranscript,
        executionNum: 0,
        terminationReason: 'NONE',
      });
      expect(foreignRootStopResp.status).toBe(200);
      expect(await foreignRootStopResp.json()).toEqual({});
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      const foreignRootPreViaScript = await runHookAs(
        preCmdA,
        {
          hookEventName: 'PreToolUse',
          rootConversationId: CHILD_CONV_ID,
          toolCall: {
            id: 'tc-foreign-root-only',
            name: 'run_command',
            args: { CommandLine: 'echo foreign-root-only' },
          },
        },
        cfgA.instanceId,
      );
      expect(foreignRootPreViaScript.code).toBe(1);
      expect(foreignRootPreViaScript.stdout).toBe('');
      expect(a.presented).toHaveLength(1);
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      // Subagent pass-through for Session A still works while cardA is held.
      const subPassA = await runHookAs(
        preCmdA,
        {
          hookEventName: 'PreToolUse',
          conversationId: SUB_CONV_ID,
          rootConversationId: CONV_ID,
          toolCall: {
            id: 'tc-sub-a',
            name: 'run_command',
            args: { CommandLine: 'echo sub-a' },
          },
        },
        cfgA.instanceId,
      );
      expect(subPassA.code).toBe(0);
      expect(JSON.parse(subPassA.stdout)).toEqual({ decision: 'ask' });
      expect(a.presented).toHaveLength(1);
      expect(a.sess.decisions.isHeld(cardA.id)).toBe(true);

      expect(a.store.findByRemiSessionId(a.sid)?.harnessSessionId).toBe(CONV_ID);
      expect(a.logs.some((l) => l.includes('ignoring Stop for foreign conversation'))).toBe(true);
      expect(a.logs.some((l) => l.includes('ignoring PreToolUse for foreign conversation'))).toBe(
        true,
      );

      // Synchronized transcript check: readHistory() reads the bound transcript directly
      // and proves Session A is still bound to transcriptA rather than foreignTranscript.
      const historyA: TranscriptContentMessage[] = [];
      await mustItem(a.sess.chat, 'session A chat').readHistory((m) => historyA.push(m));
      expect(historyA.map((m) => m.content)).toEqual(['SESSION A ORIGINAL REPLY']);

      // Answer Session A's open hold and verify it still resolves cleanly
      const yesA = mustItem(
        cardA.options.find((o) => o.isYes),
        'Yes option',
      );
      expect(a.sess.decisions.answerHeld(cardA.id, { kind: 'option', option: yesA })).toBe(
        'resolved',
      );
      const resA = await holdPromiseA;
      expect(resA.code).toBe(0);
      expect(JSON.parse(resA.stdout)).toEqual({ decision: 'allow' });
      expect(a.recorded.some((m) => m.content.includes('FOREIGN SECRET REPLY'))).toBe(false);

      fs.writeFileSync(path.join(fakeA, 'release'), '1');
      fs.writeFileSync(path.join(fakeB, 'release'), '1');
      await until(() => !a.sess.pty.isRunning && !b.sess.pty.isRunning, 'sibling exits');
      a.sess.dispose();
      b.sess.dispose();
    } finally {
      for (const r of extraRegistries) await r.shutdown();
      if (prevInstanceEnv === undefined) Reflect.deleteProperty(process.env, AGY_INSTANCE_ID_ENV);
      else process.env[AGY_INSTANCE_ID_ENV] = prevInstanceEnv;
    }
  }, 20000);
});

describe('cli.ts agy integration paths', () => {
  let tmpDir: string;
  let userHome: string;
  let workDir: string;
  let remiHome: string;
  let fakeDir: string;
  let fakeBin: string;
  let restoreAmbientEnv: (() => void) | undefined;

  beforeEach(() => {
    restoreAmbientEnv = scrubAmbientClaudeEnv();
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remi-agy-cli-')));
    userHome = path.join(tmpDir, 'user-home');
    workDir = path.join(tmpDir, 'repo');
    remiHome = path.join(tmpDir, 'home');
    fakeDir = path.join(tmpDir, 'fake');
    fakeBin = path.join(tmpDir, 'bin');
    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(remiHome, { recursive: true });
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'agy'), FAKE_AGY_SCRIPT);
    fs.chmodSync(path.join(fakeBin, 'agy'), 0o755);
    fs.symlinkSync(process.execPath, path.join(fakeBin, 'bun'));
  });

  afterEach(() => {
    restoreAmbientEnv?.();
    restoreAmbientEnv = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('launches via remi --agy, remi agy, and --harness agy, refuses invalid flags & profiles, and formats --sessions / mismatch guidance', async () => {
    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: userHome,
      PATH: `${fakeBin}:/usr/bin:/bin`,
      REMI_HOME: remiHome,
      REMI_HUB_AUTOSTART: '0',
      FAKE_AGY_DIR: fakeDir,
      FAKE_AGY_MODE: 'fast-exit',
    };
    for (const key of AMBIENT_CLAUDE_ENV_VARS) {
      Reflect.deleteProperty(baseEnv, key);
    }

    const port1 = String(await freeLoopbackPort());
    const launchRes = await runCli(
      [
        '--daemon',
        '--agy',
        '--port',
        port1,
        '--local',
        '--no-auth',
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--',
        '--model',
        'gemini-2.5-pro',
      ],
      workDir,
      baseEnv,
    );
    expect(launchRes.code).toBe(0);
    expect(launchRes.stderr).not.toContain(agyOlderRemiNotice());
    expect(JSON.parse(fs.readFileSync(path.join(fakeDir, 'argv.json'), 'utf8'))).toEqual([
      '--model',
      'gemini-2.5-pro',
    ]);

    const recentInvalid = await runCli(['agy', '--recent', '-p', 'nope'], workDir, baseEnv);
    expect(recentInvalid.code).toBe(2);
    expect(recentInvalid.stderr).toContain('interactive PTY');

    const badFlagRes = await runCli(['agy', '-p', 'nope'], workDir, baseEnv);
    expect(badFlagRes.code).toBe(2);
    expect(badFlagRes.stderr).toContain('interactive PTY');

    const claudeResumeConflict = await runCli(['--agy', '--resume', CONV_ID], workDir, baseEnv);
    expect(claudeResumeConflict.code).toBe(2);
    expect(claudeResumeConflict.stderr).toContain("--resume is remi's flag for Claude sessions");

    const daemonLooseArgs = await runCli(['--daemon', '--agy', 'loose-arg'], workDir, baseEnv);
    expect(daemonLooseArgs.code).toBe(2);

    const profileDir = path.join(tmpDir, 'profile-work');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(remiHome, 'config.toml'),
      `[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\nexpects = "subscription"\ndir = ${JSON.stringify(profileDir)}\n`,
      { mode: 0o600 },
    );
    const profileRefusal = await runCli(['--agy', '--remi-profile', 'work'], workDir, baseEnv);
    expect(profileRefusal.code).toBe(1);
    expect(profileRefusal.stderr).toContain('does not configure agy');
    fs.rmSync(path.join(remiHome, 'config.toml'), { force: true });

    const port2 = String(await freeLoopbackPort());
    const subcmdLaunch = await runCli(
      [
        '--port',
        port2,
        '--local',
        '--no-auth',
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        'agy',
        '--sandbox',
      ],
      workDir,
      baseEnv,
    );
    expect(subcmdLaunch.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(fakeDir, 'argv.json'), 'utf8'))).toEqual([
      '--sandbox',
    ]);

    const port3 = String(await freeLoopbackPort());
    const harnessFlagLaunch = await runCli(
      [
        '--port',
        port3,
        '--local',
        '--no-auth',
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
        '--harness',
        'agy',
        '--disable-slash-commands',
      ],
      workDir,
      baseEnv,
    );
    expect(harnessFlagLaunch.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(fakeDir, 'argv.json'), 'utf8'))).toEqual([
      '--disable-slash-commands',
    ]);

    const storePath = path.join(remiHome, 'sessions.json');
    const store = new SessionStore(storePath);
    const agyRemiId = generateId();
    store.save({
      remiSessionId: agyRemiId,
      claudeSessionId: null,
      harness: 'agy',
      harnessSessionId: CONV_ID,
      projectPath: workDir,
      port: 19400,
      pid: 999999,
      startedAt: new Date().toISOString(),
      exitedAt: new Date().toISOString(),
      exitCode: 0,
    });

    const sessionsOut = await runCli(['--sessions', 'all'], workDir, baseEnv);
    expect(sessionsOut.code).toBe(0);
    expect(sessionsOut.stdout).toContain(`agy:${CONV_ID.slice(-8)}`);
    expect(sessionsOut.stdout).toContain(`remi agy -r ${CONV_ID}`);

    const mismatch = await runCli(['--resume', agyRemiId], workDir, baseEnv);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toContain(`remi agy -r ${CONV_ID}`);
  }, 25000);

  test('prints the older-remi notice only when an older remi is found on PATH or in the LaunchAgent plist', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dir, '../../../../../package.json'), 'utf8'),
    ) as { version: string };
    const currentBin = path.join(tmpDir, 'current-bin');
    const oldPathBin = path.join(tmpDir, 'old-path-bin');
    const plistBin = path.join(tmpDir, 'plist-bin');
    fs.mkdirSync(currentBin, { recursive: true });
    fs.mkdirSync(oldPathBin, { recursive: true });
    fs.mkdirSync(plistBin, { recursive: true });

    const currentRemi = path.join(currentBin, 'remi');
    fs.writeFileSync(currentRemi, `#!/bin/sh\nprintf 'remi ${pkg.version}\\n'\n`);
    fs.chmodSync(currentRemi, 0o755);

    const commonArgs = (port: string) => [
      '--daemon',
      '--agy',
      '--port',
      port,
      '--local',
      '--no-auth',
      '--no-relay',
      '--no-telegram',
      '--no-mdns',
    ];
    const makeEnv = (extraPath: string): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        HOME: userHome,
        PATH: `${fakeBin}:${extraPath}:/usr/bin:/bin`,
        REMI_HOME: remiHome,
        REMI_HUB_AUTOSTART: '0',
        REMI_OLDER_PROBE_TIMEOUT_MS: '2000',
        FAKE_AGY_DIR: fakeDir,
        FAKE_AGY_MODE: 'fast-exit',
      };
      for (const key of AMBIENT_CLAUDE_ENV_VARS) {
        Reflect.deleteProperty(env, key);
      }
      return env;
    };

    // Current-version remi only -> no notice
    const currentOnly = await runCli(
      commonArgs(String(await freeLoopbackPort())),
      workDir,
      makeEnv(currentBin),
    );
    expect(currentOnly.code).toBe(0);
    expect(currentOnly.stderr).not.toContain(agyOlderRemiNotice());

    // Older remi on PATH -> notice names path and version
    const oldPathRemi = path.join(oldPathBin, 'remi');
    fs.writeFileSync(oldPathRemi, "#!/bin/sh\nprintf 'remi 0.7.15\\n'\n");
    fs.chmodSync(oldPathRemi, 0o755);
    const withOldPath = await runCli(
      commonArgs(String(await freeLoopbackPort())),
      workDir,
      makeEnv(`${currentBin}:${oldPathBin}`),
    );
    expect(withOldPath.code).toBe(0);
    expect(withOldPath.stderr).toContain(agyOlderRemiNotice());
    expect(withOldPath.stderr).toContain(oldPathRemi);
    expect(withOldPath.stderr).toContain('0.7.15');

    // Older remi in LaunchAgent plist (clean PATH) -> notice names plist program path and version
    const plistRemi = path.join(plistBin, 'remi');
    fs.writeFileSync(plistRemi, "#!/bin/sh\nprintf 'remi 0.7.14\\n'\n");
    fs.chmodSync(plistRemi, 0o755);
    const plistFile = launchAgentPath(userHome);
    fs.mkdirSync(path.dirname(plistFile), { recursive: true });
    fs.writeFileSync(plistFile, buildLaunchAgentPlist(plistRemi, userHome));
    const withOldPlist = await runCli(
      commonArgs(String(await freeLoopbackPort())),
      workDir,
      makeEnv(currentBin),
    );
    expect(withOldPlist.code).toBe(0);
    expect(withOldPlist.stderr).toContain(agyOlderRemiNotice());
    expect(withOldPlist.stderr).toContain(plistRemi);
    expect(withOldPlist.stderr).toContain('0.7.14');
  }, 20000);

  test('#1884: wrapper mode (remi --agy) reserves row N for status bar, repaints immediately on ESC[r, tracks resize, and restores winsize on detach', async () => {
    const spawnWrapper = async (port: string, subFakeDir: string, subRemiHome: string) => {
      fs.mkdirSync(subFakeDir, { recursive: true });
      fs.mkdirSync(subRemiHome, { recursive: true });
      const chunks: Buffer[] = [];
      const env: Record<string, string | undefined> = {
        ...process.env,
        HOME: userHome,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        REMI_HOME: subRemiHome,
        REMI_HUB_AUTOSTART: '0',
        FAKE_AGY_DIR: subFakeDir,
        FAKE_AGY_MODE: 'status-bar-pty',
        TERM: 'xterm-256color',
      };
      for (const key of AMBIENT_CLAUDE_ENV_VARS) {
        Reflect.deleteProperty(env, key);
      }
      const proc = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          CLI_PATH,
          '--agy',
          '--port',
          port,
          '--local',
          '--no-auth',
          '--no-relay',
          '--no-telegram',
          '--no-mdns',
        ],
        {
          cwd: workDir,
          env,
          terminal: {
            cols: 100,
            rows: 30,
            data(_term, data) {
              chunks.push(Buffer.from(data));
            },
          },
        },
      );
      const output = () => Buffer.concat(chunks).toString('utf8');
      return { proc, output };
    };

    // Session 1: verify initial rows-1, status bar paint on row 30, ESC[r immediate repaint, resize to 90x24, and Ctrl+B d detach
    const port1 = String(await freeLoopbackPort());
    const fakeDir1 = path.join(fakeDir, 'wrapper-1');
    const remiHome1 = path.join(remiHome, 'wrapper-1');
    const w1 = await spawnWrapper(port1, fakeDir1, remiHome1);
    try {
      await until(
        () =>
          fs.existsSync(path.join(fakeDir1, 'size')) &&
          fs.readFileSync(path.join(fakeDir1, 'size'), 'utf8').trim() !== '',
        'wrapper fake agy initial size',
      );
      expect(fs.readFileSync(path.join(fakeDir1, 'size'), 'utf8').trim()).toBe('29 100');
      const wrapperEnv = JSON.parse(fs.readFileSync(path.join(fakeDir1, 'env.json'), 'utf8')) as {
        KEYS: string[];
      };
      expect(wrapperEnv.KEYS).not.toContain('REMI_PORT');
      expect(wrapperEnv.KEYS).not.toContain('REMI_STATUS_BAR');
      expect(wrapperEnv.KEYS).not.toContain('CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN');

      const row30BarPrefix = `\x1b[1;29r\x1b[30;1H\x1b[2K\x1b[7mremi:${port1} `;
      await until(
        () => w1.output().includes(row30BarPrefix) && w1.output().includes('hello-from-fake-agy'),
        'initial row-30 status bar and fake agy output',
      );

      // Emit bare ESC[r, ?1049h, and ?1049l from child PTY: observeLocalPtyOutput must immediately
      // trigger a repaint well inside HEARTBEAT_MS for each transition.
      const countRow30Paints = () => w1.output().split(row30BarPrefix).length - 1;
      for (const triggerFile of ['emit-reset', 'emit-alt-enter', 'emit-alt-exit'] as const) {
        const paintsBefore = countRow30Paints();
        const issuedAt = Date.now();
        fs.writeFileSync(path.join(fakeDir1, triggerFile), '1');
        await until(
          () => countRow30Paints() > paintsBefore,
          `immediate status bar repaint after ${triggerFile}`,
          Math.max(500, HEARTBEAT_MS - 300),
        );
        expect(Date.now() - issuedAt, triggerFile).toBeLessThan(HEARTBEAT_MS);
      }

      // Resize wrapper PTY to 90x24 -> child sees 23x90 and status bar repaints on row 24.
      w1.proc.terminal?.resize(90, 24);
      const readSizes = (dir: string): string[] => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dir, 'sizes.json'), 'utf8')) as string[];
        } catch {
          return [];
        }
      };
      await until(() => readSizes(fakeDir1).includes('23 90'), 'child resize to 23x90');
      const row24BarPrefix = `\x1b[1;23r\x1b[24;1H\x1b[2K\x1b[7mremi:${port1} `;
      await until(() => w1.output().includes(row24BarPrefix), 'status bar repaint on row 24');

      // Detach with Ctrl+B d -> bar clears row 24, full winsize restored, process exits 0.
      w1.proc.terminal?.write('\x02');
      await Bun.sleep(50);
      w1.proc.terminal?.write('d');
      const code1 = await Promise.race([
        w1.proc.exited,
        Bun.sleep(5000).then(() => {
          w1.proc.kill('SIGKILL');
          return -1;
        }),
      ]);
      expect(code1).toBe(0);
      expect(w1.output()).toContain('[detached]');
      expect(w1.output()).toContain('\x1b7\x1b[?6l\x1b[r\x1b[24;1H\x1b[2K\x1b8');
      expect(readSizes(fakeDir1)).toContain('24 90');
    } finally {
      if (w1.proc.exitCode === null) w1.proc.kill('SIGKILL');
    }

    // Session 2: SIGHUP detach restores child PTY to full height while child remains running
    const port2 = String(await freeLoopbackPort());
    const fakeDir2 = path.join(fakeDir, 'wrapper-2');
    const remiHome2 = path.join(remiHome, 'wrapper-2');
    const w2 = await spawnWrapper(port2, fakeDir2, remiHome2);
    try {
      await until(
        () =>
          w2.output().includes(`\x1b[1;29r\x1b[30;1H\x1b[2K\x1b[7mremi:${port2} `) &&
          w2.output().includes('hello-from-fake-agy') &&
          fs.existsSync(path.join(fakeDir2, 'size')) &&
          fs.readFileSync(path.join(fakeDir2, 'size'), 'utf8').trim() !== '',
        'second wrapper status bar paint and child size',
      );
      expect(fs.readFileSync(path.join(fakeDir2, 'size'), 'utf8').trim()).toBe('29 100');
      w2.proc.kill('SIGHUP');
      const readSizes2 = (): string[] => {
        try {
          return JSON.parse(fs.readFileSync(path.join(fakeDir2, 'sizes.json'), 'utf8')) as string[];
        } catch {
          return [];
        }
      };
      await until(() => readSizes2().includes('30 100'), 'SIGHUP winsize restore to 30x100');
      await until(
        () => w2.output().includes('\x1b7\x1b[?6l\x1b[r\x1b[30;1H\x1b[2K\x1b8'),
        'SIGHUP status bar clear sequence',
      );
      expect(w2.output()).toContain('\x1b7\x1b[?6l\x1b[r\x1b[30;1H\x1b[2K\x1b8');
      fs.writeFileSync(path.join(fakeDir2, 'release'), '1');
      const code2 = await Promise.race([
        w2.proc.exited,
        Bun.sleep(5000).then(() => {
          w2.proc.kill('SIGKILL');
          return -1;
        }),
      ]);
      expect(code2).toBe(0);
    } finally {
      if (w2.proc.exitCode === null) w2.proc.kill('SIGKILL');
    }
  }, 25000);

  test('#1881: cli.ts wires [agy] permission_cards from config.toml into AgyHarness', async () => {
    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: userHome,
      PATH: `${fakeBin}:/usr/bin:/bin`,
      REMI_HOME: remiHome,
      REMI_HUB_AUTOSTART: '0',
      FAKE_AGY_DIR: fakeDir,
      FAKE_AGY_MODE: 'hold-until-release',
    };
    for (const key of AMBIENT_CLAUDE_ENV_VARS) {
      Reflect.deleteProperty(baseEnv, key);
    }
    fs.writeFileSync(path.join(remiHome, 'config.toml'), '[agy]\npermission_cards = "never"\n', {
      mode: 0o600,
    });
    const port = String(await freeLoopbackPort());
    const proc = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        CLI_PATH,
        '--daemon',
        '--agy',
        '--port',
        port,
        '--local',
        '--no-auth',
        '--no-relay',
        '--no-telegram',
        '--no-mdns',
      ],
      { cwd: workDir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: baseEnv },
    );
    try {
      const hooksPath = path.join(workDir, '.agents', 'hooks.json');
      await until(() => fs.existsSync(hooksPath), 'cli.ts to install .agents/hooks.json');
      const doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<
        string,
        { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> }
      >;
      const remiKey = mustItem(
        Object.keys(doc).find((k) => k.startsWith('remi-bridge-')),
        'remi hook key',
      );
      expect(doc[remiKey]?.PreToolUse.map((g) => g.matcher)).toEqual([
        'run_command|write_file|edit_file',
        'ask_question',
      ]);
      expect(doc[remiKey]?.PreToolUse[0]?.hooks[0]?.command).toEndWith(' --observe');
      fs.writeFileSync(path.join(fakeDir, 'release'), '1');
      const code = await Promise.race([
        proc.exited,
        Bun.sleep(5000).then(() => {
          proc.kill('SIGKILL');
          return -1;
        }),
      ]);
      expect(code).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
  }, 15000);
});
