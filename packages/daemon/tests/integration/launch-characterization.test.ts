/**
 * Black-box characterization of how a session daemon launches Claude (#1164).
 *
 * `createNewSession` in `cli.ts` was moved behind the harness seam (#1164) with
 * zero behavior change, and no existing test drove it end to end: the unit
 * tests build its parts one at a time. This spawns the REAL `cli.ts
 * --daemon` in an isolated $HOME (`isolatedEnv` also drops `REMI_HOME`), with
 * a real executable fake `claude` first on PATH (a real process, nothing
 * mocked) that records its argv, selected environment, working directory and
 * pid, then waits. Every assertion below reads what that process or the daemon left on
 * disk or on the wire, so it holds for any implementation of the launch.
 *
 * Written and passed against the unmodified source BEFORE the extraction, and
 * kept passing after it. It pins the things a move could silently break: the
 * argv (`--session-id <uuid> -n remi:<port>`), the child environment, the
 * binding persisted before spawn, the child pid recorded in live-sessions, the
 * hook registration in the working directory, the `hello_ack` binding, the
 * daemon exiting when Claude exits (#641), and the hooks being removed on
 * SIGTERM.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  HelloAckMessage,
  ProtocolMessage,
  ReplayBatchMessage,
  SessionUpdateMessage,
} from '@remi/shared/protocol.ts';
import { DEFAULT_CONFIG } from '../../src/config/config.ts';
import { PROFILE_CREDENTIAL_ENV } from '../../src/profiles/profile-env.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import {
  CLI_TS,
  cleanupHub,
  connectAndHello,
  isolatedEnv,
  makeIsolatedDirs,
  pollUntil,
  spawnDaemon,
} from './hub-test-utils.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface RunningDaemon {
  proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  home: string;
  work: string;
  port: number;
  /** Where the fake `claude` records what it saw; `release` ends it. */
  fakeDir: string;
  /** Everything the daemon has written to stdout and stderr so far. */
  output: { text: string };
}

const running: RunningDaemon[] = [];

afterEach(async () => {
  for (const d of running.splice(0)) {
    await cleanupHub({ proc: d.proc, home: d.home, work: d.work, port: d.port });
  }
});

/**
 * A fake `claude` that records `$*`, `$REMI_PORT`,
 * `$CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`, its cwd and its pid, writes the
 * (empty) transcript Claude would write for its `--session-id` under
 * `$HOME/.claude/projects/<cwd with / replaced by ->/`, then waits until
 * `release` exists (60 s at most, so a failed run cannot leave it looping) and
 * exits 0.
 */
const FAKE_CLAUDE = `#!/bin/sh
d="$FAKE_CLAUDE_DIR"
printf '%s' "$*" > "$d/argv"
printf '%s' "$REMI_PORT" > "$d/remi_port"
printf '%s' "$CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN" > "$d/alt_screen"
printf '%s' "$CLAUDE_CONFIG_DIR" > "$d/claude_config_dir"
printf '%s' "$CODEX_HOME" > "$d/codex_home"
env | cut -d= -f1 | sort > "$d/env_names"
pwd -P > "$d/cwd"
echo $$ > "$d/pid"
project="$HOME/.claude/projects/$(pwd -P | sed 's#/#-#g')"
mkdir -p "$project"
: > "$project/$2.jsonl"
i=0
while [ ! -e "$d/release" ] && [ $i -lt 600 ]; do
  sleep 0.1
  i=$((i + 1))
done
`;

function read(file: string): string {
  return fs.readFileSync(file, 'utf-8').trim();
}

/** Collect a daemon stream into `sink` as it is written. */
function collect(stream: ReadableStream<Uint8Array>, sink: { text: string }): void {
  const decoder = new TextDecoder();
  void (async () => {
    for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
}

function track(
  home: string,
  work: string,
  fakeDir: string,
  spawned: { proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; port: number },
): RunningDaemon {
  const output = { text: '' };
  collect(spawned.proc.stdout, output);
  collect(spawned.proc.stderr, output);
  const daemon: RunningDaemon = { ...spawned, home, work, fakeDir, output };
  running.push(daemon);
  return daemon;
}

const plantedCredentials = Object.fromEntries(
  PROFILE_CREDENTIAL_ENV.map((name) => [name, 'planted']),
);

async function startDaemon(wrapper = false): Promise<RunningDaemon> {
  const { home, work } = makeIsolatedDirs();
  const fakeDir = path.join(home, 'fake-claude');
  const fakeBin = path.join(home, 'fake-bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeClaude = path.join(fakeBin, 'claude');
  fs.writeFileSync(fakeClaude, FAKE_CLAUDE);
  fs.chmodSync(fakeClaude, 0o755);

  const fakeShell = path.join(fakeBin, 'sh-path');
  fs.writeFileSync(fakeShell, '#!/bin/sh\necho "$PATH"\n', { mode: 0o755 });
  const overrides = {
    ...plantedCredentials,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    SHELL: fakeShell,
    FAKE_CLAUDE_DIR: fakeDir,
    CLAUDE_CONFIG_DIR: path.join(home, 'inherited-claude'),
    CODEX_HOME: path.join(home, 'inherited-codex'),
  };
  const spawned = wrapper
    ? await (async () => {
        const port = await reserveRange(1, 50, DEFAULT_CONFIG.daemon.bind);
        const proc = Bun.spawn(
          [
            process.execPath,
            CLI_TS,
            '--port',
            String(port),
            '--no-relay',
            '--no-telegram',
            '--no-mdns',
            '--no-auth',
          ],
          {
            cwd: work,
            env: isolatedEnv(home, overrides),
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        return { proc, port };
      })()
    : await spawnDaemon(home, work, overrides);
  const daemon = track(home, work, fakeDir, spawned);
  const { proc } = daemon;

  // `claudeChildPid` is written once the PTY is up: the last step of
  // createNewSession, so everything else below is already in place.
  await pollUntil(
    () => {
      if (proc.exitCode !== null) throw new Error(`Daemon exited early (${proc.exitCode})`);
      const entry = liveEntry(daemon);
      return entry?.claudeChildPid !== undefined && fs.existsSync(path.join(fakeDir, 'pid'));
    },
    20000,
    'live-sessions claudeChildPid and the fake claude to start',
  );
  return daemon;
}

interface LiveEntry {
  sessionId: string;
  pid: number;
  wsPort: number;
  hookPort: number;
  projectPath: string;
  claudeChildPid?: number;
  claudeChildExited?: boolean;
}

function liveEntry(d: RunningDaemon): LiveEntry | null {
  const dir = path.join(d.home, '.remi', 'live-sessions');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (files.length !== 1) return null;
  try {
    return JSON.parse(read(path.join(dir, files[0] as string))) as LiveEntry;
  } catch {
    return null;
  }
}

interface StoredRecord {
  remiSessionId: string;
  claudeSessionId: string;
  projectPath: string;
  port: number;
  pid: number | null;
  startedAt: string;
  exitedAt: string | null;
  exitCode: number | null;
}

function storedSessions(d: RunningDaemon): StoredRecord[] {
  const file = path.join(d.home, '.remi', 'sessions.json');
  return (JSON.parse(read(file)) as { sessions: StoredRecord[] }).sessions;
}

function helloAck(received: ProtocolMessage[]): HelloAckMessage {
  const ack = received.find((m): m is HelloAckMessage => m.type === 'hello_ack');
  if (!ack) throw new Error('no hello_ack received');
  return ack;
}

describe('unconfigured profile launch characterization', () => {
  for (const wrapper of [false, true]) {
    test(`${wrapper ? 'wrapper' : 'daemon'} preserves the inherited profile environment`, async () => {
      const d = await startDaemon(wrapper);
      expect(read(path.join(d.fakeDir, 'argv'))).toMatch(
        /^--session-id \S+ -n remi:\d+ --plugin-dir \S+\/claude-mod-\S+$/,
      );
      expect(read(path.join(d.fakeDir, 'claude_config_dir'))).toBe(
        path.join(d.home, 'inherited-claude'),
      );
      expect(read(path.join(d.fakeDir, 'codex_home'))).toBe(path.join(d.home, 'inherited-codex'));
      const names = read(path.join(d.fakeDir, 'env_names')).split('\n');
      for (const name of PROFILE_CREDENTIAL_ENV) expect(names).toContain(name);
    }, 40000);
  }
});

describe('daemon launch of Claude (black-box characterization, #1164)', () => {
  test('spawns claude with the bound session id and wires the session around it', async () => {
    const d = await startDaemon();
    const entry = liveEntry(d);
    if (!entry) throw new Error('no live-sessions entry');

    // argv: `--session-id <uuid> -n remi:<port> --plugin-dir <hooksDir>/claude-mod-<id>`.
    const argv = read(path.join(d.fakeDir, 'argv'));
    const match = /^--session-id (\S+) -n remi:(\d+) --plugin-dir \S+\/claude-mod-\S+$/.exec(argv);
    expect(match).not.toBeNull();
    const argvSessionId = match?.[1] as string;
    expect(argvSessionId).toMatch(UUID_RE);
    expect(Number(match?.[2])).toBe(d.port);

    // The child's environment and working directory.
    expect(read(path.join(d.fakeDir, 'remi_port'))).toBe(String(d.port));
    expect(read(path.join(d.fakeDir, 'alt_screen'))).toBe('1');
    expect(read(path.join(d.fakeDir, 'cwd'))).toBe(fs.realpathSync(d.work));

    // sessions.json: exactly one record, bound to the argv uuid, still live.
    const stored = storedSessions(d);
    expect(stored).toHaveLength(1);
    const record = stored[0] as StoredRecord;
    expect(record.claudeSessionId).toBe(argvSessionId);
    expect(record.remiSessionId).toBe(entry.sessionId);
    expect(record.exitedAt).toBeNull();
    expect(record.exitCode).toBeNull();
    expect(record.port).toBe(d.port);
    expect(record.pid).toBe(d.proc.pid);
    expect(record.projectPath).toBe(fs.realpathSync(d.work));

    // live-sessions: this daemon, with the spawned child's real pid.
    expect(entry.pid).toBe(d.proc.pid);
    expect(entry.wsPort).toBe(d.port);
    expect(entry.hookPort).toBeGreaterThan(0);
    expect(entry.claudeChildPid).toBe(Number(read(path.join(d.fakeDir, 'pid'))));

    // The hook URL for THIS daemon's hook port is registered in the working
    // directory's settings.local.json.
    const settingsPath = path.join(d.work, '.claude', 'settings.local.json');
    const settings = fs.readFileSync(settingsPath, 'utf-8');
    expect(settings).toContain(`http://127.0.0.1:${entry.hookPort}/hooks`);

    // hello_ack carries the same binding, and the transcript path derived
    // from it.
    const { ws, received } = await connectAndHello(d.port);
    try {
      const ack = helloAck(received);
      expect(ack.sessionId).toBe(entry.sessionId);
      expect(ack.claudeSessionId).toBe(argvSessionId);
      expect(ack.transcriptPath).toEndWith(`/${argvSessionId}.jsonl`);

      // #576: a client gets a defined pill state from its first hello_ack. The
      // `starting` status the shell records before spawning is replayed.
      await pollUntil(
        () => received.some((m) => m.type === 'replay_batch'),
        5000,
        'the replay_batch after hello_ack',
      );
      const replayed = received
        .filter((m): m is ReplayBatchMessage => m.type === 'replay_batch')
        .flatMap((batch) => [...batch.messages]);
      const statuses = replayed
        .filter((m): m is SessionUpdateMessage => m.type === 'session_update')
        .map((m) => m.session.status);
      expect(statuses).toContain('starting');
    } finally {
      ws.close();
    }

    // The binding was persisted before the hook bridge read it: the binder
    // armed its fallback poll (every 2 s), which finds the transcript the fake
    // wrote, and never logged that it had nothing to arm with.
    await pollUntil(
      () => d.output.text.includes('[Fallback] Bound transcript appeared'),
      10000,
      'the binder to bind the transcript the fake claude wrote',
    );
    expect(d.output.text).not.toContain('fallback poll + dir-watch not armed');

    // `remi unstick` sends SIGUSR2: the daemon force-releases its one session
    // (nothing is held, so no card resolves) and keeps running.
    process.kill(d.proc.pid, 'SIGUSR2');
    await pollUntil(
      () => d.output.text.includes('[unstick] Force-released 1 session(s): 0 card(s) resolved'),
      5000,
      'the unstick log line',
    );
    expect(d.proc.exitCode).toBeNull();

    // SIGTERM: the daemon shuts down and takes its hook registration with it.
    d.proc.kill('SIGTERM');
    await d.proc.exited;
    const after = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf-8') : '';
    expect(after).not.toContain(`http://127.0.0.1:${entry.hookPort}`);
  }, 40000);

  test('remi unstick releases a held prompt: the log counts the card and the hook gets an empty response', async () => {
    const d = await startDaemon();
    const entry = liveEntry(d);
    if (!entry) throw new Error('no live-sessions entry');
    const claudeSessionId = (storedSessions(d)[0] as StoredRecord).claudeSessionId;

    // A client is attached, so the held prompt reaches it as a question card.
    const { ws, received } = await connectAndHello(d.port);
    try {
      // Claude Code POSTs a PermissionRequest to the hook port and waits.
      const response = fetch(`http://127.0.0.1:${entry.hookPort}/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hook_event_name: 'PermissionRequest',
          session_id: claudeSessionId,
          cwd: fs.realpathSync(d.work),
          permission_mode: 'default',
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
          permission_suggestions: [],
        }),
      }).then((r) => r.text());
      await pollUntil(
        () => received.some((m) => m.type === 'question'),
        8000,
        'the held prompt to reach the client as a question',
      );

      // `remi unstick` (SIGUSR2): the session's one open card is released to
      // the terminal, which the log counts, and the hook gets no decision.
      process.kill(d.proc.pid, 'SIGUSR2');
      await pollUntil(
        () => d.output.text.includes('[unstick] Force-released 1 session(s): 1 card(s) resolved'),
        8000,
        'the unstick log line for the held card',
      );
      expect(JSON.parse(await response)).toEqual({});
      expect(d.proc.exitCode).toBeNull();
    } finally {
      ws.close();
    }
  }, 40000);

  test('the daemon exits once claude exits, and the session is marked exited (#641)', async () => {
    const d = await startDaemon();
    const before = storedSessions(d);
    expect(before).toHaveLength(1);
    expect((before[0] as StoredRecord).exitedAt).toBeNull();

    fs.writeFileSync(path.join(d.fakeDir, 'release'), '');
    const code = await Promise.race([
      d.proc.exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 15000)),
    ]);
    expect(code).toBe(0);

    const after = storedSessions(d);
    expect(after).toHaveLength(1);
    const record = after[0] as StoredRecord;
    expect(record.claudeSessionId).toBe((before[0] as StoredRecord).claudeSessionId);
    expect(record.exitedAt).not.toBeNull();
    expect(record.exitCode).toBe(0);
  }, 40000);

  test('a failed spawn marks the session exited, unregisters it, removes the hooks and exits 1', async () => {
    const { home, work } = makeIsolatedDirs();
    // PATH holds no `claude` at all, and a stand-in login shell reports that
    // same PATH, so the daemon's own PATH resolution cannot find a real one.
    const fakeBin = path.join(home, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeShell = path.join(fakeBin, 'sh-path');
    fs.writeFileSync(fakeShell, '#!/bin/sh\necho "$PATH"\n');
    fs.chmodSync(fakeShell, 0o755);
    const d = track(
      home,
      work,
      path.join(home, 'unused'),
      await spawnDaemon(home, work, { PATH: fakeBin, SHELL: fakeShell }),
    );

    const code = await Promise.race([
      d.proc.exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 15000)),
    ]);
    expect(code).toBe(1);
    expect(d.output.text).toContain('Failed to create session');

    // The pre-saved record is closed, not left as a phantom live session.
    const stored = storedSessions(d);
    expect(stored).toHaveLength(1);
    expect((stored[0] as StoredRecord).exitedAt).not.toBeNull();
    expect((stored[0] as StoredRecord).exitCode).toBeNull();

    // Unregistered from live-sessions, hooks gone from the project settings.
    const liveDir = path.join(d.home, '.remi', 'live-sessions');
    expect(fs.existsSync(liveDir) ? fs.readdirSync(liveDir) : []).toEqual([]);
    const settingsPath = path.join(d.work, '.claude', 'settings.local.json');
    const settings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf-8') : '';
    expect(settings).not.toContain('http://127.0.0.1:');
  }, 40000);
});
