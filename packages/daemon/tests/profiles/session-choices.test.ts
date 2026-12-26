import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_IDS, type ProtocolMessage, createSessionChoicesRequest } from '@remi/shared';
import { createCreateSessionHandlers } from '../../src/cli/handlers/create-session-events.ts';
import { CodexHarness } from '../../src/harness/codex/codex.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { createCheckScheduler } from '../../src/profiles/check-scheduler.ts';
import { createSessionChoices } from '../../src/profiles/session-choices.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';

const fake = `
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
appendFileSync(process.env.CODEX_HOME + "/probes", process.pid + "\\n");
const config = await Bun.file(process.env.CODEX_HOME + "/config.toml").text();
if (config === "# hang" || config === "# exit") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] });
  appendFileSync(process.env.CODEX_HOME + "/probes", child.pid + "\\n");
  if (config === "# exit") process.exit(1);
  setInterval(() => {}, 1000);
} else {
  const model = (id, hidden = false) => ({
    id, hidden, displayName: "\\u001b[1m" + id + "\\u001b[0m",
    isDefault: id === "alpha", defaultReasoningEffort: id === "beta" ? "absent" : "one",
    supportedReasoningEfforts: [{ reasoningEffort: "one" }, { reasoningEffort: "two" }],
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    let result;
    if (method === "initialize") {
      result = { userAgent: "fixture/1" };
    } else if (method === "account/read") {
      result = { account: null, requiresOpenaiAuth: config === "# signed-out" };
    } else if (method === "model/list") {
      if (config === "# big" || config === "# endless") {
        const n = Number(params.cursor);
        const late = { ...model("alpha"), defaultReasoningEffort: "last-effort",
          supportedReasoningEfforts: [...Array.from({length: 16}, (_, i) => ({reasoningEffort: "effort-" + i})),
            {reasoningEffort: "-fake"}, {reasoningEffort: "last-effort"}] };
        result = { data: n === 8 ? [late] : Array.from({length: 8}, (_, i) => model("model-" + (n * 8 + i))),
          nextCursor: config === "# big" && n === 8 ? null : String(n + 1) };
        appendFileSync(process.env.CODEX_HOME + "/pages", n + "\\n");
      } else if (config === "# long-line") {
        console.log(" ".repeat(1024 * 1024 + 1) + JSON.stringify({id, result: {data: [model("alpha")]}}));
        continue;
      } else {
        result = params.cursor === null ?
          { data: [model("alpha"), model("hidden", true)], nextCursor: "last" } :
          { data: [model("beta")], nextCursor: null };
      }
    } else continue;
    console.log(JSON.stringify({ id, result }));
  }
}
`;

function fixture(configuration = 'gateway', timeoutMs = 4000) {
  const home = mkdtempSync(join(tmpdir(), 's3a-choices-'));
  const command = join(home, 'fake-app-server');
  writeFileSync(command, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  const config = join(home, 'config.toml');
  writeFileSync(config, `# ${configuration}`);
  const profiles = () => ({
    entries: {
      work: {
        codex: { dir: home, expects: 'subscription' },
        label: 'Work',
        remoteVisible: true,
        remoteSelectable: true,
        revision: home,
        args: [],
        folders: [],
        env: {},
      },
    },
    notices: [],
  });
  const harnesses = new HarnessRegistry({
    codex: {
      command,
      listSessionChoices: new CodexHarness().listSessionChoices,
      validateRemoteArgs: () => ({ ok: true, args: [] }),
    },
  });
  const live = new SessionRegistryFile(join(home, 'live'));
  const sessions = new SessionStore(join(home, 'sessions.json'));
  let time = 0;
  const hub = () =>
    createSessionChoices({
      profiles,
      harnesses,
      live,
      sessions,
      timeoutMs,
      monotonicNow: () => time,
    });
  return {
    home,
    command,
    config,
    advance: (ms: number) => {
      time += ms;
    },
    profiles,
    harnesses,
    live,
    hub,
    close: () => rmSync(home, { recursive: true }),
  };
}

describe('hub session choices', () => {
  test('two simultaneous clients share one paginated observation and a new hub reads again', async () => {
    const f = fixture();
    try {
      const read = f.hub();
      const [first, second] = await Promise.all([read('work', 'codex'), read('work', 'codex')]);
      expect(first).toBe(second);
      expect(first.models.map(({ id, label, efforts }) => [id, label, efforts])).toEqual([
        ['alpha', 'alpha', ['one', 'two']],
        ['beta', 'beta', ['one', 'two']],
      ]);
      expect(first.models[1]?.defaultEffort).toBeNull();
      expect(await read('work', 'codex')).toBe(first);
      expect(await f.hub()('work', 'codex')).not.toBe(first);
      expect(readFileSync(join(f.home, 'probes'), 'utf8').trim().split('\n')).toHaveLength(2);
      expect(readFileSync(f.config, 'utf8')).toBe('# gateway');
      expect((await read('work', 'agy')).status).toBe('not_offered');
      expect((await read('hidden', 'codex')).status).toBe('unavailable');
    } finally {
      f.close();
    }
  }, 12000);

  test('signed-out profiles are reported without using the built-in catalog', async () => {
    const f = fixture('signed-out');
    try {
      expect(await f.hub()('work', 'codex')).toMatchObject({ status: 'signed_out', models: [] });
    } finally {
      f.close();
    }
  }, 8000);

  test.each(['hang', 'exit'] as const)(
    'ends the listing group on %s',
    async (behavior) => {
      const f = fixture(behavior, behavior === 'hang' ? 1000 : 10_000);
      try {
        const read = f.hub();
        const pending = read('work', 'codex');
        expect(await Promise.race([pending, read('work', 'agy')])).toMatchObject({
          status: 'not_offered',
        });
        const first = await Promise.race([
          pending,
          Bun.sleep(3500).then(() => {
            throw new Error('Listing did not finish');
          }),
        ]);
        expect(first.status).toBe('unavailable');
        const pids = readFileSync(join(f.home, 'probes'), 'utf8').trim().split('\n').map(Number);
        expect(pids).toHaveLength(2);
        const deadline = performance.now() + 3000;
        for (const pid of pids) {
          for (;;) {
            try {
              process.kill(pid, 0);
            } catch {
              break;
            }
            if (performance.now() >= deadline)
              throw new Error('Hanging process group member survived');
            await Bun.sleep(10);
          }
        }
        writeFileSync(f.config, '# gateway');
        f.advance(14_999);
        expect(await read('work', 'codex')).toBe(first);
        f.advance(1);
        expect((await read('work', 'codex')).status).toBe('listed');
      } finally {
        f.close();
      }
    },
    12000,
  );

  test('creation validates choices and rechecks authority through workspace preparation', async () => {
    const f = fixture();
    try {
      const replies: ProtocolMessage[] = [];
      const selections: unknown[] = [];
      let probes = 0;
      const handlers = createCreateSessionHandlers({
        harnesses: f.harnesses,
        choices: f.hub(),
        liveSessionsRegistry: f.live,
        spawningPorts: new Set(),
        basePort: 19820,
        portRange: 10,
        bindHost: '127.0.0.1',
        inheritedArgs: () => [],
        profiles: f.profiles,
        sidecar: () => ({ ok: true, entries: {} }),
        resumeOwner: () => null,
        send: (_id, frame) => {
          replies.push(frame);
          return true;
        },
        findAvailableTcpPort: async () => {
          probes++;
          return 19821;
        },
        spawnDaemon: async (port, _directory, _args, _delegated, selection) => {
          selections.push(selection);
          return { port, pid: 1, sessionId: 'fixture-session' };
        },
      });
      const request = createSessionChoicesRequest('work', 'codex');
      for (const [model, effort] of [
        ['missing', 'one'],
        ['alpha', 'missing'],
        [undefined, 'one'],
      ]) {
        await handlers.onCreateSessionRequest('fixture-peer', undefined, request.id, {
          harness: 'codex',
          profile: 'work',
          model,
          effort,
        });
        expect(replies.at(-1)).toMatchObject({ success: false, code: 'CHOICE_UNAVAILABLE' });
      }
      expect(probes).toBe(0);
      expect(selections).toEqual([]);
      await handlers.onCreateSessionRequest('fixture-peer', undefined, request.id, {
        harness: 'codex',
        profile: 'work',
        model: 'alpha',
        effort: 'two',
      });
      expect(probes).toBe(1);
      expect(selections).toEqual([{ model: 'alpha', effort: 'two' }]);
      expect(replies.at(-1)).toMatchObject({ success: true });

      replies.length = 0;
      let allowed = true;
      const authority = { wait: () => allowed, current: () => allowed };
      const denied = handlers.onCreateSessionRequest(
        'fixture-peer',
        undefined,
        request.id,
        { harness: 'codex', profile: 'work', model: 'alpha', effort: 'two' },
        authority,
      );
      const deniedList = handlers.onSessionChoicesRequest?.('fixture-peer', request, authority);
      allowed = false;
      await Promise.all([denied, deniedList]);
      expect(probes).toBe(1);
      expect(replies).toEqual([]);

      const repository = join(f.home, 'repo');
      mkdirSync(repository);
      const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository });
      git('init', '-qb', 'main');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty',
      );
      const marker = join(f.home, 'workspace-prepared');
      writeFileSync(
        join(repository, '.git/hooks/post-checkout'),
        `#!/bin/sh\ntouch '${marker}'\n`,
        {
          mode: 0o700,
        },
      );
      await handlers.onCreateSessionRequest(
        'fixture-peer',
        undefined,
        request.id,
        {
          harness: 'codex',
          profile: 'work',
          model: 'alpha',
          effort: 'two',
          workspace: { repository, worktree: { branch: 'owned-workspace' } },
        },
        { wait: () => !existsSync(marker), current: () => true },
      );
      expect(existsSync(marker)).toBe(true);
      expect(selections).toHaveLength(1);
      expect(replies).toEqual([]);
    } finally {
      f.close();
    }
  }, 8000);

  test('a spawn error releases the same profile queue after the short cooldown', async () => {
    const f = fixture();
    try {
      const original = readFileSync(f.command);
      writeFileSync(f.command, `#!${join(f.home, 'missing-interpreter')}\n`);
      const read = f.hub();
      expect((await read('work', 'codex')).status).toBe('unavailable');
      writeFileSync(f.command, original);
      f.advance(15_000);
      expect((await read('work', 'codex')).status).toBe('listed');
    } finally {
      f.close();
    }
  });

  test('listing keeps the default model and effort past the wire caps, and stops after 20 pages', async () => {
    const f = fixture('big');
    try {
      const read = f.hub();
      const first = await read('work', 'codex');
      expect(first.models).toHaveLength(64);
      expect(first.models.at(-1)).toMatchObject({
        id: 'alpha',
        isDefault: true,
        defaultEffort: 'last-effort',
      });
      expect(first.models.at(-1)?.efforts).toEqual([
        ...Array.from({ length: 15 }, (_, i) => `effort-${i}`),
        'last-effort',
      ]);
      f.advance(599_999);
      expect(await read('work', 'codex')).toBe(first);
      f.advance(1);
      rmSync(join(f.home, 'pages'));
      writeFileSync(f.config, '# endless');
      expect((await read('work', 'codex')).status).toBe('unavailable');
      expect(readFileSync(join(f.home, 'pages'), 'utf8').trim().split('\n')).toHaveLength(20);
    } finally {
      f.close();
    }
  });

  test('a profile without its folder never reaches the listing process', async () => {
    const f = fixture();
    try {
      const profiles = f.profiles();
      const missing = join(f.home, 'missing');
      const read = createSessionChoices({
        profiles: () => ({
          ...profiles,
          entries: {
            work: { ...profiles.entries.work, codex: { dir: missing, expects: 'subscription' } },
          },
        }),
        harnesses: f.harnesses,
        live: f.live,
        sessions: new SessionStore(join(f.home, 'sessions.json')),
      });
      expect((await read('work', 'codex')).status).toBe('signed_out');
      expect(existsSync(missing)).toBe(false);
      expect(existsSync(join(f.home, 'probes'))).toBe(false);
    } finally {
      f.close();
    }
  });

  test('a changed profile check expires choices without waiting for their TTL', async () => {
    const f = fixture();
    try {
      const read = f.hub();
      let login: 'signed_in' | 'signed_out' = 'signed_in';
      const scheduler = createCheckScheduler({
        runCheckLogin: async () => ({ login }),
        onChanged: read.noteProfileCheck,
      });
      const profile = f.profiles().entries.work;
      const check = () => scheduler.check('work', profile, { intervalMs: 0, timeoutMs: 1000 });
      await check();
      const first = await read('work', 'codex');
      expect(first.status).toBe('listed');
      await check();
      expect(await read('work', 'codex')).toBe(first);
      login = 'signed_out';
      writeFileSync(f.config, '# signed-out');
      await check();
      expect((await read('work', 'codex')).status).toBe('signed_out');
    } finally {
      f.close();
    }
  });

  test('only a subsequent check change for the listing harness aborts an in-flight listing', async () => {
    const f = fixture();
    const entered = Promise.withResolvers<AbortSignal>();
    const release = new AbortController();
    let calls = 0;
    try {
      const profile = {
        ...f.profiles().entries.work,
        claude: { dir: f.home, expects: 'subscription' },
      };
      const read = createSessionChoices({
        profiles: () => ({ entries: { work: profile }, notices: [] }),
        live: f.live,
        sessions: new SessionStore(join(f.home, 'sessions.json')),
        harnesses: new HarnessRegistry({
          codex: {
            command: process.execPath,
            validateRemoteArgs: () => ({ ok: true, args: [] }),
            listSessionChoices: async ({ signal }) => {
              if (++calls === 1) {
                entered.resolve(signal);
                await new Promise<void>((done) => {
                  AbortSignal.any([signal, release.signal]).addEventListener(
                    'abort',
                    () => done(),
                    {
                      once: true,
                    },
                  );
                });
              }
              return { status: 'listed', models: [] };
            },
          },
        }),
      });
      const login = { codex: 'signed_in', claude: 'signed_in' } as Record<
        'codex' | 'claude',
        'signed_in' | 'signed_out'
      >;
      const scheduler = createCheckScheduler({
        runCheckLogin: async ({ harness }) => ({ login: login[harness] }),
        onChanged: read.noteProfileCheck,
      });
      const check = () => scheduler.check('work', profile, { intervalMs: 0, timeoutMs: 1000 });
      const first = read('work', 'codex');
      const signal = await entered.promise;
      await check();
      expect(signal.aborted).toBe(false);
      login.claude = 'signed_out';
      await check();
      expect(signal.aborted).toBe(false);
      login.codex = 'signed_out';
      await check();
      expect(signal.aborted).toBe(true);
      expect((await first).status).toBe('unavailable');
      expect((await read('work', 'codex')).status).toBe('listed');
    } finally {
      release.abort();
      f.close();
    }
  });

  test('an oversized stdio line fails and a missing running socket falls back to stdio', async () => {
    const f = fixture('long-line');
    try {
      const list = new CodexHarness().listSessionChoices;
      const context = {
        env: { ...process.env, CODEX_HOME: f.home },
        command: f.command,
        running: true,
        signal: AbortSignal.timeout(4000),
      };
      await expect(list(context)).rejects.toThrow('line too large');
      writeFileSync(f.config, '# gateway');
      expect((await list(context)).status).toBe('listed');
    } finally {
      f.close();
    }
  });

  test('only two profile programs can list at once', async () => {
    const f = fixture();
    const release = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const entered = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let count = 0;
    try {
      const profiles = f.profiles();
      const read = createSessionChoices({
        profiles: () => ({
          ...profiles,
          entries: {
            first: profiles.entries.work,
            second: profiles.entries.work,
            third: profiles.entries.work,
          },
        }),
        live: f.live,
        sessions: new SessionStore(join(f.home, 'sessions.json')),
        harnesses: new HarnessRegistry({
          codex: {
            command: process.execPath,
            validateRemoteArgs: () => ({ ok: true, args: [] }),
            listSessionChoices: async () => {
              const n = count++;
              entered[n]?.resolve();
              await release[n]?.promise;
              return { status: 'listed', models: [] };
            },
          },
        }),
      });
      const work = ['first', 'second', 'third'].map((id) => read(id, 'codex'));
      await Promise.all([entered[0]?.promise, entered[1]?.promise]);
      expect(count).toBe(2);
      release[0]?.resolve();
      await entered[2]?.promise;
      expect(count).toBe(3);
      for (const gate of release) gate.resolve();
      expect((await Promise.all(work)).map((result) => result.status)).toEqual([
        'listed',
        'listed',
        'listed',
      ]);
    } finally {
      for (const gate of release) gate.resolve();
      f.close();
    }
  });

  test('the hub catalog service depends on the harness seam and names no agent', () => {
    const catalog = readFileSync(
      new URL('../../src/profiles/session-choices.ts', import.meta.url),
      'utf8',
    );
    const creation = readFileSync(
      new URL('../../src/cli/handlers/create-session-events.ts', import.meta.url),
      'utf8',
    );
    expect(catalog).toContain('spec?.listSessionChoices');
    for (const harness of HARNESS_IDS) {
      const literal = new RegExp(`['"\`]${harness}['"\`]`);
      expect(catalog).not.toMatch(literal);
      expect(creation.replace(/\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm, '')).not.toMatch(literal);
    }
  });
});
