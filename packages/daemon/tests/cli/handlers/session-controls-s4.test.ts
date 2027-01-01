import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ProtocolMessage, createSessionChoicesRequest } from '@remi/shared';
import { createCreateSessionHandlers } from '../../../src/cli/handlers/create-session-events.ts';
import { DEFAULT_CLAUDE_MODELS, parseClaudeModels } from '../../../src/config/claude-models.ts';
import { parseConfigText } from '../../../src/config/config.ts';
import { validateAgyRemoteArgs } from '../../../src/harness/agy/agy-args.ts';
import { listAgyModelChoices } from '../../../src/harness/agy/agy-model-choices.ts';
import { validateClaudeRemoteArgs } from '../../../src/harness/claude-args.ts';
import { claudeModelChoices } from '../../../src/harness/claude-model-choices.ts';
import { HarnessRegistry } from '../../../src/harness/registry.ts';
import { createSessionChoices } from '../../../src/profiles/session-choices.ts';
import { SessionRegistryFile } from '../../../src/session/session-registry-file.ts';
import { SessionStore } from '../../../src/session/session-store.ts';

const CLAUDE = `
[[claude.models]]
id = "sonnet"
label = "Claude Sonnet"
efforts = ["low", "high"]
default_effort = "low"
[[claude.models]]
id = "haiku"
label = "Claude Haiku"
`;
const AGY =
  'Fetching available models...\r\ngemini-4-neon-high\tGemini Neon (High)\r\ngemini-pro-orchestrator\tOrchestrator (Carbon)\r\n';

function fixture(config = CLAUDE, timeoutMs = 2000, beforeClaude?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 's4-create-'));
  const command = join(root, 'fixture-agy');
  const ledger = join(root, 'ledger.jsonl');
  const output = join(root, 'output');
  const directories = [join(root, 'work'), join(root, 'lab')];
  for (const directory of directories) mkdirSync(directory);
  writeFileSync(output, AGY);
  writeFileSync(
    command,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
appendFileSync(${JSON.stringify(ledger)}, JSON.stringify({pid: process.pid, args: process.argv.slice(2), home: process.env.HOME, profile: process.env.CLAUDE_CONFIG_DIR}) + '\\n');
const output = readFileSync(${JSON.stringify(output)}, 'utf8');
await Bun.sleep(25);
if (output === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: ['ignore', 'inherit', 'ignore']});
  appendFileSync(${JSON.stringify(ledger)}, JSON.stringify({pid: child.pid}) + '\\n');
  setInterval(() => {}, 1000);
} else if (output === 'nonzero') {
  process.stdout.write(${JSON.stringify(AGY)});
  process.exitCode = 9;
} else if (output === 'stderr') {
  process.stderr.write('private'.repeat(10000));
  process.stdout.write(${JSON.stringify(AGY)});
} else {
  process.stderr.write('Fetching available models...\\n');
  process.stdout.write(output);
}
`,
    { mode: 0o700 },
  );

  const base = (selectable: boolean) =>
    parseConfigText(`${config}
[profiles.work]
label = "Work"
remote_selectable = ${selectable}
[profiles.work.claude]
dir = ${JSON.stringify(directories[0])}
expects = "subscription"
[profiles.lab]
label = "Lab"
remote_selectable = true
[profiles.lab.claude]
dir = ${JSON.stringify(directories[1])}
expects = "subscription"
`).config;
  const loaded = base(true);
  let currentProfiles = loaded.profiles;
  const profiles = () => currentProfiles;
  const diagnostics: string[] = [];
  const profileEnvironments: (string | undefined)[] = [];
  const listClaude = claudeModelChoices(loaded.claudeModels, (message) =>
    diagnostics.push(message),
  );
  const harnesses = new HarnessRegistry({
    claude: {
      command,
      validateRemoteArgs: validateClaudeRemoteArgs,
      listSessionChoices: async (context) => {
        await beforeClaude?.();
        profileEnvironments.push(context.env['CLAUDE_CONFIG_DIR']);
        return listClaude(context);
      },
    },
    agy: {
      command,
      validateRemoteArgs: validateAgyRemoteArgs,
      listSessionChoices: listAgyModelChoices,
    },
  });
  const live = new SessionRegistryFile(join(root, 'live'));
  const sessions = new SessionStore(join(root, 'sessions.json'));
  const choices = createSessionChoices({ profiles, harnesses, live, sessions, timeoutMs });
  const responses: ProtocolMessage[] = [];
  const spawned: unknown[] = [];
  let probes = 0;
  const handlers = createCreateSessionHandlers({
    harnesses,
    choices,
    liveSessionsRegistry: live,
    spawningPorts: new Set(),
    basePort: 19820,
    portRange: 10,
    bindHost: '127.0.0.1',
    inheritedArgs: () => [],
    profiles,
    sidecar: () => ({ ok: true, entries: {} }),
    resumeOwner: () => null,
    send: (_id, msg) => {
      responses.push(msg);
      return true;
    },
    findAvailableTcpPort: async () => {
      probes++;
      return 19821;
    },
    spawnDaemon: async (port, _directory, args, _delegated, selection) => {
      spawned.push({ args, selection });
      return { port, pid: process.pid, sessionId: 'fixture-session' };
    },
  });
  return {
    root,
    ledger,
    output,
    directories,
    choices,
    diagnostics,
    handlers,
    responses,
    spawned,
    profileEnvironments,
    probes: () => probes,
    revokeProfile: () => {
      currentProfiles = base(false).profiles;
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('absent Claude config serves built-in defaults, empty override lists none, and invalid rows fail closed', async () => {
  {
    const f = fixture('');
    try {
      expect(await f.choices('work', 'claude')).toMatchObject({
        status: 'listed',
        models: DEFAULT_CLAUDE_MODELS,
      });
      expect(existsSync(f.ledger)).toBe(false);
    } finally {
      f.close();
    }
  }
  {
    const f = fixture('[claude]\nmodels = []');
    try {
      expect(await f.choices('work', 'claude')).toMatchObject({ status: 'listed', models: [] });
      expect(existsSync(f.ledger)).toBe(false);
    } finally {
      f.close();
    }
  }
  for (const config of [
    '[[claude.model]]\nid = "sonnet"\nlabel = "Claude Sonnet"',
    '[claude]\nmodels = "private-value"',
    CLAUDE.replace('id = "haiku"', 'id = "sonnet"'),
    CLAUDE.replace('"low", "high"', '"low", "low"'),
    CLAUDE.replace('default_effort = "low"', 'default_effort = "private-value"'),
    CLAUDE.replace('id = "sonnet"', 'id = "-private-value"'),
    CLAUDE.replace('"low", "high"', '"low", "two words"'),
    CLAUDE.replace('Claude Sonnet', 'bad\\u202Elabel'),
  ]) {
    const f = fixture(config);
    try {
      expect(await f.choices('work', 'claude')).toMatchObject({
        status: 'unavailable',
        models: [],
      });
      expect(f.diagnostics).toEqual([
        '[SessionChoices] Invalid [[claude.models]] catalog in config.toml',
      ]);
    } finally {
      f.close();
    }
  }
});

test('Claude catalog rejects a parent with a non-plain prototype', () => {
  expect(parseClaudeModels(Object.create({ models: [] }))).toBeNull();
});

test('Agy lists complete atomic rows from argv and selected environment, and shares the read', async () => {
  const f = fixture();
  try {
    const [first, second] = await Promise.all([
      f.choices('default', 'agy'),
      f.choices('default', 'agy'),
    ]);
    expect(first).toBe(second);
    expect(first).toMatchObject({
      status: 'listed',
      models: [
        {
          id: 'gemini-4-neon-high',
          label: 'Gemini Neon (High)',
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: 'gemini-pro-orchestrator',
          label: 'Orchestrator (Carbon)',
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
      ],
    });
    expect(
      readFileSync(f.ledger, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        args: ['models'],
        pid: expect.any(Number),
        home: process.env['HOME'],
        profile: process.env['CLAUDE_CONFIG_DIR'],
      },
    ]);
    expect(await f.choices('work', 'claude')).toMatchObject({
      status: 'listed',
      models: [
        {
          id: 'sonnet',
          label: 'Claude Sonnet',
          efforts: ['low', 'high'],
          defaultEffort: 'low',
          isDefault: false,
        },
        { id: 'haiku', label: 'Claude Haiku', efforts: [], defaultEffort: null, isDefault: false },
      ],
    });
    expect((await f.choices('lab', 'claude')).status).toBe('listed');
    expect(f.profileEnvironments).toEqual(f.directories);
    expect(readFileSync(f.output, 'utf8')).toBe(AGY);
  } finally {
    f.close();
  }
});

test.each(['\n', '\r\n'])('agy parses stdout rows with stderr progress (%j)', async (newline) => {
  const f = fixture();
  try {
    writeFileSync(
      f.output,
      `gemini-4-neon-high\tGemini Neon (High)${newline}gemini-pro-orchestrator\tOrchestrator (Carbon)${newline}`,
    );
    expect(await f.choices('default', 'agy')).toMatchObject({
      status: 'listed',
      models: [
        {
          id: 'gemini-4-neon-high',
          label: 'Gemini Neon (High)',
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: 'gemini-pro-orchestrator',
          label: 'Orchestrator (Carbon)',
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
      ],
    });
  } finally {
    f.close();
  }
});

test.each([
  '',
  'Fetching available models...\n',
  'private preamble\nx\tLabel\n',
  AGY.trimEnd(),
  `${AGY}gemini-4-neon-high\tDuplicate\n`,
  'Fetching available models...\n-invalid\tLabel\n',
  'Fetching available models...\nx\tLabel\tExtra\n',
  AGY + 'x'.repeat(66_000),
  'stderr',
  'nonzero',
])('malformed or bounded output is unavailable (%#.0s)', async (output) => {
  const f = fixture();
  try {
    writeFileSync(f.output, output);
    expect(await f.choices('default', 'agy')).toMatchObject({ status: 'unavailable', models: [] });
  } finally {
    f.close();
  }
});

test('timeout kills and reaps the fixture process group', async () => {
  const f = fixture(CLAUDE, 500);
  try {
    writeFileSync(f.output, 'hang');
    expect(await f.choices('default', 'agy')).toMatchObject({ status: 'unavailable', models: [] });
    const pids = readFileSync(f.ledger, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).pid as number);
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      const deadline = performance.now() + 2000;
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        if (performance.now() > deadline) throw Error('Listing process survived cancellation');
        await Bun.sleep(10);
      }
    }
  } finally {
    f.close();
  }
});

test('create validates model and effort before ports, workspace creation, or spawn', async () => {
  const f = fixture();
  try {
    const create = (harness: 'claude' | 'agy', profile: string, model?: string, effort?: string) =>
      f.handlers.onCreateSessionRequest(
        'peer',
        f.root,
        createSessionChoicesRequest(profile, harness).id,
        {
          harness,
          profile,
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
          args: harness === 'agy' ? ['--mode', 'plan'] : [],
        },
      );
    await f.handlers.onCreateSessionRequest(
      'peer',
      f.root,
      createSessionChoicesRequest('work', 'claude').id,
      {
        harness: 'claude',
        profile: 'work',
        model: 'unknown',
        workspace: { repository: f.root, worktree: { branch: 'unavailable-choice' } },
      },
    );
    await create('claude', 'work', 'sonnet', 'max');
    await create('claude', 'work', undefined, 'high');
    await create('agy', 'default', 'gemini-4-neon-high', 'high');
    expect(f.responses).toHaveLength(4);
    for (const response of f.responses)
      expect(response).toMatchObject({ code: 'CHOICE_UNAVAILABLE' });
    expect(f.probes()).toBe(0);
    expect(f.spawned).toEqual([]);

    await create('claude', 'work');
    await create('claude', 'work', 'sonnet', 'high');
    await create('claude', 'lab', 'haiku');
    await create('agy', 'default', 'gemini-4-neon-high');
    await create('agy', 'default', 'gemini-pro-orchestrator');
    expect(f.spawned).toEqual([
      { args: ['--remi-profile', 'work', '--harness', 'claude'], selection: undefined },
      {
        args: ['--remi-profile', 'work', '--harness', 'claude'],
        selection: { model: 'sonnet', effort: 'high' },
      },
      { args: ['--remi-profile', 'lab', '--harness', 'claude'], selection: { model: 'haiku' } },
      {
        args: ['--remi-profile', 'default', '--harness', 'agy', '--', '--mode', 'plan'],
        selection: { model: 'gemini-4-neon-high' },
      },
      {
        args: ['--remi-profile', 'default', '--harness', 'agy', '--', '--mode', 'plan'],
        selection: { model: 'gemini-pro-orchestrator' },
      },
    ]);
  } finally {
    f.close();
  }
});

test('profile revision and request authority changes invalidate a choice during listing', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture(CLAUDE, 2000, async () => {
    entered.resolve();
    await release.promise;
  });
  try {
    const read = f.choices('work', 'claude');
    await entered.promise;
    f.revokeProfile();
    release.resolve();
    expect(await read).toMatchObject({ status: 'unavailable' });
    let allowed = true;
    const create = f.handlers.onCreateSessionRequest(
      'peer',
      f.root,
      createSessionChoicesRequest('default', 'agy').id,
      {
        harness: 'agy',
        profile: 'default',
        model: 'gemini-4-neon-high',
      },
      { wait: () => allowed, current: () => allowed },
    );
    const deadline = performance.now() + 1000;
    while (!existsSync(f.ledger) && performance.now() < deadline) await Bun.sleep(1);
    expect(existsSync(f.ledger)).toBe(true);
    allowed = false;
    await create;
    expect(f.probes()).toBe(0);
    expect(f.spawned).toEqual([]);
    expect(f.responses).toEqual([]);
  } finally {
    release.resolve();
    f.close();
  }
});
