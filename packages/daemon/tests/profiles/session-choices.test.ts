import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_IDS, type ProtocolMessage, createSessionChoicesRequest } from '@remi/shared';
import { createCreateSessionHandlers } from '../../src/cli/handlers/create-session-events.ts';
import { CodexHarness } from '../../src/harness/codex/codex.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { createSessionChoices } from '../../src/profiles/session-choices.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';

const fake = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.env.CODEX_HOME + "/probes", process.pid + "\\n");
const config = await Bun.file(process.env.CODEX_HOME + "/config.toml").text();
if (config === "# hang") {
  setInterval(() => {}, 1000);
} else {
  const model = (id, hidden = false) => ({
    id, hidden, displayName: "\\u001b[1m" + id + "\\u001b[0m",
    isDefault: id === "alpha", defaultReasoningEffort: "one",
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
      result = params.cursor === null ?
        { data: [model("alpha"), model("hidden", true)], nextCursor: "last" } :
        { data: [model("beta")], nextCursor: null };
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
  const hub = () => createSessionChoices({ profiles, harnesses, live, sessions, timeoutMs });
  return {
    home,
    config,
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

  test('a hanging program is killed and the profile can answer again', async () => {
    const f = fixture('hang', 1000);
    try {
      const first = await f.hub()('work', 'codex');
      expect(first.status).toBe('unavailable');
      const pid = Number(readFileSync(join(f.home, 'probes'), 'utf8').trim());
      const deadline = Date.now() + 3000;
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        if (Date.now() >= deadline) throw new Error('Hanging app-server survived its deadline');
        await Bun.sleep(10);
      }
      writeFileSync(f.config, '# gateway');
      expect(
        (
          await createSessionChoices({
            profiles: f.profiles,
            harnesses: f.harnesses,
            live: f.live,
            sessions: new SessionStore(join(f.home, 'sessions.json')),
          })('work', 'codex')
        ).status,
      ).toBe('listed');
    } finally {
      f.close();
    }
  }, 12000);

  test('unknown choices are refused before probing or spawning', async () => {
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
    } finally {
      f.close();
    }
  }, 8000);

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
      const literal = new RegExp(`['"]${harness}['"]`);
      expect(catalog).not.toMatch(literal);
      expect(creation).not.toMatch(literal);
    }
  });
});
