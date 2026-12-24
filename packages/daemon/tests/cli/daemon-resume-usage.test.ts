/**
 * #1810: a session daemon launches its harness with only the arguments after `--`, so a
 * top-level `--resume` given to `--daemon` is refused before the session-store lookup.
 * Real Remi subprocess in an owned REMI_HOME; PATH holds no harness binary, so nothing can launch.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { parseArgs } from '../../src/cli/arg-parser.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';

const cli = path.resolve(import.meta.dir, '../../src/cli.ts');
const CLAUDE_FORM = 'remi --daemon -- --resume <Claude-session-UUID>';

function listTree(root: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[]).sort();
}

async function run(args: readonly string[], setup?: (home: string) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'remi-daemon-resume-')));
  // REMI_HOME is the snapshotted tree; HOME is a sibling so Bun's own cache stays out of it.
  const home = path.join(root, 'remi');
  const userHome = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.mkdirSync(userHome);
  try {
    setup?.(home);
    const before = listTree(home);
    const sessionsBefore = fs.existsSync(path.join(home, 'sessions.json'))
      ? fs.readFileSync(path.join(home, 'sessions.json'), 'utf8')
      : null;
    const child = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {
      cwd: home,
      env: {
        ...NO_AGENT_STATE,
        HOME: userHome,
        REMI_HOME: home,
        PATH: '/usr/bin:/bin',
        REMI_HUB_AUTOSTART: '0',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const sessionsAfter = fs.existsSync(path.join(home, 'sessions.json'))
        ? fs.readFileSync(path.join(home, 'sessions.json'), 'utf8')
        : null;
      return {
        code,
        stdout,
        stderr,
        before,
        after: listTree(home),
        sessionsBefore,
        sessionsAfter,
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function expectRefused(result: Awaited<ReturnType<typeof run>>, form: string): void {
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('only the arguments after --');
  expect(result.stderr).toContain(form);
  // Refused before the lookup: neither of the lookup's own messages appears.
  expect(result.stderr).not.toContain('No sessions to resume');
  expect(result.stderr).not.toContain('Session not found');
  expect(result.stdout + result.stderr).not.toContain('Resuming session');
  // No startup side effects in the owned home: no status, log, registry or store writes.
  expect(result.after).toEqual(result.before);
  expect(result.sessionsAfter).toBe(result.sessionsBefore);
}

function storedClaudeSession(home: string, remiSessionId: string): void {
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          remiSessionId,
          claudeSessionId: crypto.randomUUID(),
          projectPath: project,
          port: 19200,
          pid: null,
          startedAt: new Date().toISOString(),
          exitedAt: new Date().toISOString(),
          exitCode: 0,
        },
      ],
    }),
    { mode: 0o600 },
  );
}

describe('remi --daemon with a top-level --resume (#1810)', () => {
  test('the bare form is refused with exit 2 and the Claude form, with no stored session', async () => {
    expectRefused(await run(['--daemon', '--resume']), CLAUDE_FORM);
  });

  test('the valued form is refused with exit 2 and the Claude form, with no stored session', async () => {
    expectRefused(await run(['--daemon', '--resume', crypto.randomUUID()]), CLAUDE_FORM);
  });

  test('a valued form naming a stored session is refused before the lookup', async () => {
    const id = crypto.randomUUID();
    expectRefused(
      await run(['--daemon', '--resume', id], (home) => storedClaudeSession(home, id)),
      CLAUDE_FORM,
    );
  });

  test('the new and claude launch forms are refused the same way', async () => {
    expectRefused(await run(['new', '--daemon', '--resume', 'x']), CLAUDE_FORM);
    expectRefused(await run(['claude', '--daemon', '--resume']), CLAUDE_FORM);
  });

  test('Codex and Antigravity daemons name their own harness resume form', async () => {
    expectRefused(
      await run(['codex', '--daemon', '--resume', 'x']),
      'remi codex --daemon -- resume <thread id>',
    );
    expectRefused(
      await run(['agy', '--daemon', '--resume', 'x']),
      'remi agy --daemon -- -r <conversation id>',
    );
  });

  test('--host keeps its own usage path', async () => {
    const result = await run(['--daemon', '--host', '127.0.0.1', '--resume', 'x']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--resume is not sent to a remote host');
    expect(result.stderr).not.toContain('only the arguments after --');
  });

  test('without --daemon, a missing session keeps the interactive lookup message', async () => {
    const result = await run(['--resume', crypto.randomUUID()]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Session not found');
  });

  test('the supported form stays after --, where the daemon launches it from', () => {
    const id = crypto.randomUUID();
    const parsed = parseArgs(['--daemon', '--', '--resume', id]);
    expect(parsed.daemonMode).toBe(true);
    expect(parsed.resume).toBeUndefined();
    expect(parsed.explicitArgs).toEqual(['--resume', id]);
  });
});
