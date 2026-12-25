/**
 * Neutral daemon code learns which harnesses exist from `HARNESS_LAUNCH`, never from a list of its
 * own (card U3c). `helpers/harness-lists.ts` names the forms it finds and the ones it cannot.
 *
 * The scan checks the exact counts of listed matches outside `harness/` and the named feature
 * files. A new match fails as unexpected and a removed one as stale. The two member tables each
 * count as one match, with no fixed member count.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessId } from '@remi/shared';
import { parseArgs } from '../../src/cli/arg-parser.ts';
import { checkHarnessRequest } from '../../src/cli/handlers/create-session-events.ts';
import { harnessResumeUnsupportedMessage } from '../../src/cli/handlers/resume-session-events.ts';
import { formatCommandHelp, harnessChoices } from '../../src/cli/help.ts';
import {
  isSessionLaunch,
  launchSelectionRefusal,
  resolveLaunchHarness,
} from '../../src/cli/launch-harness.ts';
import { validateHarnessTable } from '../../src/config/config.ts';
import {
  HARNESS_LAUNCH,
  type HarnessLaunchRow,
  HarnessRegistry,
  noAdapterRefusal,
} from '../../src/harness/registry.ts';
import { SessionHarnessMismatchError } from '../../src/session/session-store.ts';
import { harnessLists } from '../helpers/harness-lists.ts';

const SRC = join(import.meta.dir, '../../src');

/** Files that are one feature from end to end, and exist only for the harnesses the reason names. */
const featureFiles: ReadonlyArray<{ readonly why: string; readonly files: readonly string[] }> = [
  {
    why: 'account profiles, their sign-in and their usage exist for Claude and Codex accounts',
    files: [
      'profiles/check-scheduler.ts',
      'profiles/cmd-profile.ts',
      'profiles/guides.ts',
      'profiles/login-check.ts',
      'profiles/profile-config.ts',
      'profiles/session-owner.ts',
      'profiles/session-usage.ts',
      'profiles/settings-view.ts',
      'profiles/usage-key.ts',
      'profiles/usage-refresh-mailbox.ts',
      'profiles/usage-refresh.ts',
      'profiles/usage-store.ts',
    ],
  },
  {
    why: 'delegated workers and their permission posture exist for Claude and Codex',
    files: [
      'mcp/delegated-session.ts',
      'mcp/stdio-shim.ts',
      'mcp/subagent-hub.ts',
      'session/delegation-posture.ts',
    ],
  },
];

interface Allowed {
  readonly file: string;
  readonly within: string;
  readonly why: string;
  /** Each match once per occurrence, so the count is exact. */
  readonly matches: readonly string[];
}

const allowed: readonly Allowed[] = [
  {
    file: 'cli.ts',
    within: 'launchRefusal',
    why: "agy's own entry: which live session holds the conversation a remote request resumes",
    matches: ["s.harness === 'agy'"],
  },
  {
    file: 'cli/arg-parser.ts',
    within: 'parseArgs',
    why: 'the old --agy flag, and its conflict with --harness',
    matches: ["harness !== 'agy'", "nextArg !== 'agy'"],
  },
  {
    file: 'cli/delegation-runtime.ts',
    within: 'delegatedIncarnation',
    why: 'the id of a Claude record is claudeSessionId; every other harness uses harnessSessionId',
    matches: ["harnessId === 'claude'"],
  },
  {
    file: 'cli/delegation-runtime.ts',
    within: 'bindDelegation',
    why: 'the inbox writer of a delegated worker, which only Claude and Codex have',
    matches: ["harnessId === 'claude'", "harnessId === 'codex'"],
  },
  {
    file: 'cli/handlers/resume-session-events.ts',
    within: 'onResumeSessionRequest',
    why: 'the request carries a Claude session id; every other harness gets its app refusal',
    matches: ["harnessId !== 'claude'"],
  },
  {
    file: 'cli/handlers/session-list-entries.ts',
    within: 'pushCodexBindingCommit',
    why: 'pushes the thread id of a Codex session once the app-server has named it',
    matches: ["committed.harness !== 'codex'", "current.identity.harness !== 'codex'"],
  },
  {
    file: 'cli/handlers/session-list-entries.ts',
    within: 'buildSessionList',
    why: 'the limit wait is read from Claude usage; every harness is named in the entry',
    matches: ["harnessName !== 'claude'"],
  },
  {
    file: 'cli/handlers/structured-chat-events.ts',
    within: 'authority',
    why: 'structured_chat is the Codex app-server path',
    matches: ["identity?.harness !== 'codex'"],
  },
  {
    file: 'cli/hub-runtime.ts',
    within: 'registerExitCleanup',
    why: "disposes agy sessions on process exit, which removes agy's workspace hooks",
    matches: ["harnessId === 'agy'"],
  },
  {
    file: 'cli/hub-runtime.ts',
    within: 'registerNetworkAdapters',
    why: 'staged images (Claude and Codex), v0.9 image insertion (Claude), structured chat (Codex)',
    matches: [
      "harnessId === 'claude'",
      "harnessId === 'codex'",
      "harnessId === 'claude'",
      "harnessId === 'codex'",
    ],
  },
  {
    file: 'cli/hub-runtime.ts',
    within: 'startHubOrDaemonRuntime',
    why: "Claude's status line, hook server and delegated input view; CODEX_HOME of a delegated parent",
    matches: [
      "harnessId === 'claude'",
      "harnessId !== 'codex'",
      "harnessId === 'claude'",
      "harnessId === 'claude'",
    ],
  },
  {
    file: 'cli/profile-runtime.ts',
    within: 'selectLaunchProfile',
    why: 'Claude resumes by claudeSessionId and takes profile arguments; profiles hold Claude and Codex settings',
    matches: [
      "harnessId === 'claude'",
      "harnessId !== 'claude'",
      "harnessId !== 'claude'",
      "harnessId !== 'codex'",
      "harnessId === 'claude'",
    ],
  },
  {
    file: 'cli/profile-runtime.ts',
    within: 'usageCandidateGroups',
    why: 'usage is read for Claude and Codex accounts',
    matches: ["harness !== 'codex'", "harness !== 'claude'", "harness === 'codex'"],
  },
  {
    file: 'cli/profile-runtime.ts',
    within: 'tick',
    why: 'usage is read for Claude and Codex accounts',
    matches: [
      "kind === 'codex'",
      "kind === 'claude'",
      "kind !== 'codex'",
      "kind !== 'claude'",
      "kind === 'codex'",
    ],
  },
  {
    file: 'cli/profile-runtime.ts',
    within: 'current',
    why: 'usage is read for Claude and Codex accounts',
    matches: ["kind === 'codex'", "kind === 'codex'", "harnessId === 'claude'"],
  },
  {
    file: 'cli/profile-runtime.ts',
    within: 'pushProfileUsageWarning',
    why: 'usage is read for Claude and Codex accounts',
    matches: ["'claude' | 'codex'"],
  },
  {
    file: 'cli/resume-profile-of.ts',
    within: 'makeResumeProfileOf',
    why: 'finds the profile of a Claude transcript; no other harness keeps one per profile here',
    matches: ["id !== 'claude'"],
  },
  {
    file: 'cli/session-endpoints.ts',
    within: 'canServeNativeImageIngress',
    why: 'image insertion types into a Claude terminal',
    matches: ["harnessId !== 'claude'"],
  },
  {
    file: 'cli/session-endpoints.ts',
    within: 'capabilitiesForConnection',
    why: 'image insertion and chat acceptance (Claude), session compaction (Claude and Codex)',
    matches: [
      "harnessId === 'claude'",
      "harnessId === 'claude'",
      "harnessId === 'codex'",
      "harnessId === 'claude'",
    ],
  },
  {
    file: 'cli/session-endpoints.ts',
    within: 'isLimitWait',
    why: 'usage limits are read from Claude and Codex',
    matches: ["harnessId === 'claude'", "harnessId === 'codex'"],
  },
  {
    file: 'cli/session-launcher.ts',
    within: 'createSessionHosts',
    why: 'browser links are produced through a Claude session',
    matches: ["harnessId === 'claude'"],
  },
  {
    file: 'cli/session-launcher.ts',
    within: 'publishSessionReadiness',
    why: 'avoids a second push of a Codex thread id',
    matches: ["current.identity.harness === 'codex'"],
  },
  {
    file: 'cli/session-runtime.ts',
    within: 'afterHarnessIdentityCommit',
    why: 'queues the push of a Codex thread id',
    matches: ["committedHarness === 'codex'"],
  },
  {
    file: 'cli/wrapper-runtime.ts',
    within: 'startWrapperRuntime',
    why: "Claude's status line and hook server, and Remi's status bar over Claude and agy",
    matches: [
      "harnessId === 'claude'",
      "harnessId === 'claude'",
      "harnessId === 'claude'",
      "harnessId === 'agy'",
    ],
  },
  {
    file: 'notifications/profile-usage-warning.ts',
    within: 'deliverProfileUsageWarning',
    why: 'usage is read for Claude and Codex accounts',
    matches: ["'claude' | 'codex'"],
  },
  {
    file: 'notifications/usage-warning.ts',
    within: 'buildUsageWarningText',
    why: 'usage is read for Claude and Codex accounts',
    matches: ["window.source === 'claude'"],
  },
  {
    file: 'pty/pty-session.ts',
    within: 'DEFAULT_COMMAND',
    why: 'the program a PTY runs when its caller names none, not a harness id',
    matches: ["DEFAULT_COMMAND = 'claude'"],
  },
  {
    file: 'remote/child-proxy.ts',
    within: 'supportsChatAcceptance',
    why: 'only Claude reports chat acceptance; an absent harness means Claude',
    matches: ["(hello.harness ?? 'claude') === 'claude'"],
  },
  {
    file: 'remote/child-proxy.ts',
    within: 'advertiseChatAcceptance',
    why: 'only Claude reports chat acceptance; an absent harness means Claude',
    matches: ["(entry.harness ?? 'claude') !== 'claude'"],
  },
  {
    file: 'remote/hub-relay.ts',
    within: 'sessionList',
    why: 'only Claude reports chat acceptance; an absent harness means Claude',
    matches: ["(session.harness ?? 'claude') === 'claude'"],
  },
  {
    file: 'session/session-binding-store.ts',
    within: 'preAssign',
    why: 'a Claude record keeps its id in claudeSessionId and has its own commit observer',
    matches: ["identity.harness !== 'claude'"],
  },
  {
    file: 'session/session-registry-file.ts',
    within: 'couldBeClaudeEntry',
    why: 'asks whether a live entry could be a Claude session',
    matches: ["entry.harness === 'claude'"],
  },
  {
    file: 'session/session-store.ts',
    within: 'identityOfRecord',
    why: 'a Claude record keeps its id in claudeSessionId',
    matches: ["stored.harness === 'claude'"],
  },
  {
    file: 'terminal/view-service.ts',
    within: 'actor',
    why: 'a closed list: the terminal view serves these three, and a new harness must be added',
    matches: [
      "binding.harness !== 'claude'",
      "binding.harness !== 'codex'",
      "binding.harness !== 'agy'",
    ],
  },
  {
    file: 'tunnel/browser-link-producer.ts',
    within: 'capture',
    why: 'browser links are produced through a Claude session',
    matches: ["context.binding?.harness !== 'claude'"],
  },
  {
    file: 'tunnel/browser-link-service.ts',
    within: 'authority',
    why: 'browser links are produced through a Claude session',
    matches: ["binding?.harness !== 'claude'", "producer.binding.harness !== 'claude'"],
  },
  {
    file: 'tunnel/browser-link-service.ts',
    within: 'offer',
    why: 'browser links are produced through a Claude session',
    matches: [
      "context.binding.harness !== 'claude'",
      "producer.binding.harness !== 'claude'",
      "binding?.harness !== 'claude'",
    ],
  },
  {
    file: 'tunnel/browser-link-session-host.ts',
    within: 'prepare',
    why: 'browser links are produced through a Claude session',
    matches: ["binding?.harness !== 'claude'", "current?.harness !== 'claude'"],
  },
  {
    file: 'tunnel/browser-link-session-host.ts',
    within: 'started',
    why: 'browser links are produced through a Claude session',
    matches: ["current?.harness !== 'claude'"],
  },
  {
    file: 'tunnel/browser-link-session-host.ts',
    within: 'afterBindingCommit',
    why: 'browser links are produced through a Claude session',
    matches: ["binding?.harness !== 'claude'"],
  },
  {
    file: 'tunnel/file-download-service.ts',
    within: 'authority',
    why: 'a closed list: downloads need protected roots, which only Claude and Codex have here',
    matches: ["binding.harness !== 'claude'", "binding.harness !== 'codex'"],
  },
  {
    file: 'tunnel/file-download-session-host.ts',
    within: 'downloadProtectionRoots',
    why: 'the configuration directories that must exist for a Claude or a Codex session',
    matches: ["options.harness === 'claude'", "options.harness === 'codex'"],
  },
  {
    file: 'tunnel/file-download-session-host.ts',
    within: 'afterClaudeCommit',
    why: 'the commit observer of a Claude binding',
    matches: ["identity?.harness === 'claude'"],
  },
];

/** Objects with one member per harness, exempt by name, so a new harness adds its member and no more. */
const memberTables: ReadonlyArray<{ readonly name: string; readonly why: string }> = [
  {
    name: 'cli.ts harnessEntries',
    why: 'how each harness is built and checked; its type requires a member for every row',
  },
  {
    name: 'cli/help.ts harnessHelp',
    why: 'help pages written by hand; a row without one gets a page made from the table',
  },
];

const read = (file: string) => readFileSync(join(SRC, file), 'utf8');

/** The matches of `source` that no entry covers, and the entries it no longer matches. */
function compare(file: string, source: string): { unexpected: string[]; stale: string[] } {
  const stale = allowed
    .filter((entry) => entry.file === file)
    .flatMap(({ within, matches }) => matches.map((text) => `${file} ${within}: ${text}`));
  for (const { name } of memberTables) if (name.startsWith(`${file} `)) stale.push(name);
  const unexpected: string[] = [];
  for (const { within, text } of harnessLists(file, source)) {
    const name = `${file} ${within}`;
    const isTable = text.startsWith('{') && memberTables.some((table) => table.name === name);
    const found = isTable ? name : `${name}: ${text}`;
    const at = stale.indexOf(found);
    if (at < 0) unexpected.push(found);
    else stale.splice(at, 1);
  }
  return { unexpected, stale };
}

/** `file` with `from` replaced, which must be there once, so an edit cannot silently do nothing. */
function edited(file: string, from: string, to: string): string {
  const source = read(file);
  expect(source.split(from), `${file}: ${from}`).toHaveLength(2);
  return source.replace(from, () => to);
}

describe('neutral daemon code names no harness outside the listed places', () => {
  const features = new Set(featureFiles.flatMap(({ files }) => files));

  test('every match is listed and every listed match is there', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (file) => file.endsWith('.ts') && !file.startsWith('harness/'),
    );
    expect(files.length).toBeGreaterThan(150);
    for (const { file } of allowed) expect(files).toContain(file);
    const results = files
      .filter((file) => !features.has(file))
      .map((file) => compare(file, read(file)));
    expect(results.flatMap(({ unexpected }) => unexpected)).toEqual([]);
    expect(results.flatMap(({ stale }) => stale)).toEqual([]);
  }, 30_000);

  test('every feature file still names a harness, and none is listed twice', () => {
    for (const file of features) {
      expect(harnessLists(file, read(file)).length, file).toBeGreaterThan(0);
      expect(allowed.some((entry) => entry.file === file)).toBe(false);
    }
  }, 30_000);
});

describe('a closed list put back into the real source is found', () => {
  test('the argument chain of hub-runtime.ts', () => {
    const chain = `harnessId === 'codex'
          ? codexLaunchArgs
          : harnessId === 'agy'
            ? agyLaunchArgs
            : [`;
    const source = edited('cli/hub-runtime.ts', 'launchArgs ?? [', chain);
    expect(compare('cli/hub-runtime.ts', source).unexpected).toEqual([
      "cli/hub-runtime.ts startHubOrDaemonRuntime: harnessId === 'codex'",
      "cli/hub-runtime.ts startHubOrDaemonRuntime: harnessId === 'agy'",
    ]);
  });

  test('the argument chain of wrapper-runtime.ts, though its function already names agy', () => {
    const chain =
      "harnessId === 'codex' ? codexLaunchArgs : harnessId === 'agy' ? agyLaunchArgs : claudeArgs";
    const source = edited('cli/wrapper-runtime.ts', 'launchArgs ?? claudeArgs', chain);
    expect(compare('cli/wrapper-runtime.ts', source).unexpected).toEqual([
      "cli/wrapper-runtime.ts startWrapperRuntime: harnessId === 'codex'",
      "cli/wrapper-runtime.ts startWrapperRuntime: harnessId === 'agy'",
    ]);
  });

  test('the agy resume branch of profile-runtime.ts', () => {
    const next = "    if (!resumeRecord && harnessId !== 'claude') {";
    const branch = `    if (!resumeRecord && harnessId === 'agy') {
      resumeRecord = new SessionStore().list().find((s) => s.harness === 'agy') ?? null;
    }\n${next}`;
    const source = edited('cli/profile-runtime.ts', next, branch);
    expect(compare('cli/profile-runtime.ts', source).unexpected).toEqual([
      "cli/profile-runtime.ts selectLaunchProfile: harnessId === 'agy'",
      "cli/profile-runtime.ts selectLaunchProfile: s.harness === 'agy'",
    ]);
  });

  test('a comparison in launch-harness.ts and the picker list of session-profiles-events.ts', () => {
    const launch = edited(
      'cli/launch-harness.ts',
      "args.subcommand === 'new' ||",
      "args.subcommand === 'new' || args.subcommand === 'codex' ||",
    );
    expect(compare('cli/launch-harness.ts', launch).unexpected).toHaveLength(1);
    const picker = 'cli/handlers/session-profiles-events.ts';
    const list = edited(
      picker,
      'harnesses: defaultHarnesses }',
      "harnesses: ['claude', 'codex', 'agy'] }",
    );
    expect(compare(picker, list).unexpected).toHaveLength(1);
  });

  test('a lookup by harness inside the entries of cli.ts, which are exempt as one object', () => {
    const lookup = 'const harnessEntries: Record<LaunchHarnessId, HarnessEntry> = {';
    const more = edited('cli.ts', lookup, `${lookup}\n  ...{ claude: one, codex: two }[pick],`);
    expect(compare('cli.ts', more)).toEqual({ unexpected: ['cli.ts harnessEntries'], stale: [] });
    const member = edited('cli.ts', lookup, `${lookup}\n  opencode: entry,`);
    expect(compare('cli.ts', member)).toEqual({ unexpected: [], stale: [] });
  });

  test('a removed comparison leaves its entry stale', () => {
    const source = edited('cli/hub-runtime.ts', "harnessId === 'agy'", 'disposesOnExit');
    expect(compare('cli/hub-runtime.ts', source).stale).toEqual([
      "cli/hub-runtime.ts registerExitCleanup: harnessId === 'agy'",
    ]);
  });
});

describe('the detector', () => {
  const found = (source: string) => harnessLists('some-file.ts', source).map(({ text }) => text);

  test.each([
    ['a comparison', "if (id === 'codex') run();", ["id === 'codex'"]],
    ['a loose comparison, reversed', "if ('agy' != id) run();", ["'agy' != id"]],
    ['a switch', "switch (id) { case 'codex': break; }", ["case 'codex'"]],
    ['a union', "type Id = 'claude' | 'agy';", ["'claude' | 'agy'"]],
    ['a list', "const all = ['claude', 'codex'];", ['[claude, codex]']],
    [
      'a named list of one',
      "const only = ['codex'] as const; only.some(x => x === id);",
      ['[codex]'],
    ],
    ['an object lookup', 'const run = { claude: a, codex: b }[id];', ['{ claude, codex }']],
    ['an object lookup with one key', 'const action = { codex: run }[id];', ['{ codex }']],
    ['quoted and computed keys', "const m = { 'codex': a, ['agy']: b };", ["{ codex, ['agy'] }"]],
    ['shorthand and method keys', 'const m = { claude, codex() {} };', ['{ claude, codex }']],
    ['a Map', "const m = new Map([['claude', 1], ['codex', 2]]);", ['new Map[claude, codex]']],
    ['a Map of one', "const m = new Map([['codex', 2]]);", ['new Map[codex]']],
    [
      'a Map from a named list of one',
      "const entries = [['codex', 2]] as const; const m = new Map(entries);",
      ['[codex]'],
    ],
    ['a Set of one', "if (new Set(['codex']).has(id)) run();", ['new Set[codex]']],
    ['a typed Set', "const s = new Set<string>(['codex'] as const);", ['new Set[codex]']],
    ['a list of one, asked', "if (['codex'].includes(id)) run();", ['[codex]']],
    ['a const list of one, asked', "if ((['codex'] as const).includes(id)) run();", ['[codex]']],
    ['as', "if (id === ('codex' as HarnessId)) run();", ["id === ('codex' as HarnessId)"]],
    ['satisfies', "if (id === ('agy' satisfies Id)) run();", ["id === ('agy' satisfies Id)"]],
    ['non-null', "if (id === 'codex'!) run();", ["id === 'codex'!"]],
    ['a type assertion', "if (id === <Id>'codex') run();", ["id === <Id>'codex'"]],
    ['as in a case', "switch (id) { case 'codex' as Id: run(); }", ["case 'codex' as Id"]],
    [
      'satisfies in a case',
      "switch (id) { case ('agy' satisfies Id): }",
      ["case ('agy' satisfies Id)"],
    ],
    ['non-null in a case', "switch (id) { case 'codex'!: run(); }", ["case 'codex'!"]],
    ['a template', 'if (id === `codex`) run();', ['id === `codex`']],
    [
      'a constant, and its use',
      "const CODEX = 'codex'; if (id === CODEX) run();",
      ["CODEX = 'codex'", 'id === CODEX'],
    ],
    [
      'a constant in a case and a Set',
      "const AGY = 'agy' as const; switch (id) { case AGY: } new Set([AGY]).has(id);",
      ["AGY = 'agy' as const", 'case AGY', 'new Set[AGY]'],
    ],
    ['an exported constant', "export const CODEX = 'codex';", ["CODEX = 'codex'"]],
  ])('finds %s', (_form, source, expected) => {
    expect(found(source)).toEqual(expected);
  });

  test('leaves alone what decides nothing', () => {
    const source = `
      // if (id === 'codex') run();
      const note = "id === 'codex'";
      const DEFAULT = DEFAULT_HARNESS;
      const label = { harness: 'claude', id };
      const one = ['--harness', 'claude'];
      const id = harness ?? 'claude';
      if (id === DEFAULT_HARNESS || word === 'new') run('codex');
      let current = 'claude';
      type Rest = Exclude<HarnessId, 'claude'>;
      const row = { codex: 1 };
    `;
    expect(found(source)).toEqual([]);
  });

  test('names the function a match is in', () => {
    const where = (source: string) => harnessLists('some-file.ts', source)[0]?.within;
    const body = "{ list.find((s) => s.harness === 'agy'); }";
    expect(where(`function outer() ${body}`)).toBe('outer');
    expect(where(`const outer = () => ${body}`)).toBe('outer');
    expect(where(`const table = { outer: () => ${body} };`)).toBe('outer');
    expect(where(`class A { outer() ${body} }`)).toBe('outer');
    expect(where("const names = ['claude', 'codex'];")).toBe('names');
    expect(where("if (id === 'codex') run();")).toBe('<module>');
  });
});

describe('a harness that is only a row of the table', () => {
  const fixture = {
    id: 'test-harness',
    subcommand: 'test-alias',
    command: 'test-executable',
    label: 'Test harness',
    configurableDefault: true,
    resume: {
      hostRefusal: 'Test host refusal',
      daemonForm: 'remi test-alias --daemon -- resume',
      wrapperRefusal: 'Test wrapper refusal',
      appRefusal: 'Test app refusal',
      argument: '--continue-from',
    },
  } as const satisfies HarnessLaunchRow;
  const table = [...HARNESS_LAUNCH, fixture];
  const notDefault = [...HARNESS_LAUNCH, { ...fixture, configurableDefault: false }];

  test('is parsed, launched and refused by its row', () => {
    const args = parseArgs(['test-alias', 'stop', '--resume', 'some-id'], table);
    expect(args.error).toBeUndefined();
    expect(args.subcommand).toBe('test-alias');
    expect(args.passthroughArgs).toEqual(['stop']);
    expect(isSessionLaunch(args, table)).toBe(true);
    expect(resolveLaunchHarness(args, 'claude', table)).toEqual({
      harnessId: fixture.id,
      remoteHarness: fixture.id,
    });
    expect(resolveLaunchHarness(parseArgs([]), fixture.id, table)).toEqual({
      harnessId: fixture.id,
      remoteHarness: fixture.id,
    });
    const mode = {
      resumeWithHost: false,
      resumeWithDaemon: false,
      serve: false,
      resume: true,
      configuredProfiles: true,
    };
    expect(launchSelectionRefusal(args, fixture.id, mode, table)).toBe(
      fixture.resume.wrapperRefusal,
    );
    expect(launchSelectionRefusal(args, fixture.id, { ...mode, resumeWithHost: true }, table)).toBe(
      fixture.resume.hostRefusal,
    );
    expect(
      launchSelectionRefusal(args, fixture.id, { ...mode, resumeWithDaemon: true }, table),
    ).toEndWith(fixture.resume.daemonForm);
    expect(launchSelectionRefusal(args, fixture.id, mode)).toBe(
      'This build has no test-harness adapter.',
    );
  });

  test('may be harness.default only when its row says so', () => {
    const config = { default: fixture.id };
    const claude = HARNESS_LAUNCH[0];
    const noDefault = { ...fixture, configurableDefault: false };
    expect(() => validateHarnessTable(config, 'c.toml', [claude, fixture])).not.toThrow();
    expect(() => validateHarnessTable({ default: 'nope' }, 'c.toml', [claude, fixture])).toThrow(
      'Invalid harness.default in c.toml: expected "claude" or "test-harness"',
    );
    expect(() => validateHarnessTable(config, 'c.toml', [claude, noDefault])).toThrow(
      'Invalid harness.default in c.toml: expected "claude"',
    );
    expect(() => validateHarnessTable(config, 'c.toml')).toThrow('Invalid harness.default');
  });

  test('gets its own app resume refusal, and its resume command in the hint of its records', () => {
    for (const rows of [table, notDefault]) {
      expect(harnessResumeUnsupportedMessage(fixture.id, rows)).toBe('Test app refusal');
    }
    expect(harnessResumeUnsupportedMessage(fixture.id)).toBe(
      'Resuming a session from the app is not supported for test-harness yet.',
    );
    const record = {
      remiSessionId: '11111111-1111-4111-8111-111111111111' as const,
      claudeSessionId: null,
      harness: fixture.id,
      harnessSessionId: "it's",
      projectPath: '/w',
      port: 18790,
      pid: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      exitedAt: null,
      exitCode: null,
    };
    expect(new SessionHarnessMismatchError(record, table).message).toBe(
      "this session ran under test-harness; resume it with `remi test-alias --continue-from 'it'\\''s'`",
    );
    expect(new SessionHarnessMismatchError(record).message).toBe(
      'this session ran under test-harness; this build cannot resume it',
    );
  });

  test('gets a help page and its place in the --harness list', () => {
    expect(formatCommandHelp('test-alias', table)).toContain(
      'remi test-alias --continue-from <id>',
    );
    expect(formatCommandHelp('test-alias')).toContain("No help available for 'test-alias'");
    const [claude, codex] = HARNESS_LAUNCH;
    expect(harnessChoices([claude, codex, fixture])).toBe('claude, codex, or test-harness');
  });

  test('is refused to a remote request by the registry of adapters, not by a list of names', () => {
    // A request may name only an id the protocol knows, so the harness without an adapter here is a
    // known one that this registry was not given.
    const registry = new HarnessRegistry({
      claude: { command: 'claude', validateRemoteArgs: () => ({ ok: true, args: [] }) },
    });
    const absent: HarnessId = 'agy';
    expect(checkHarnessRequest(registry, { harness: absent })).toEqual({
      ok: false,
      error: 'This remi has no agy adapter; the request was not started.',
    });
    expect(noAdapterRefusal(fixture.id, true)).toBe(
      'This remi has no test-harness adapter; the request was not started.',
    );
    expect(checkHarnessRequest(registry, { harness: fixture.id as HarnessId })).toEqual({
      ok: false,
      error: 'Unknown harness; the request was not started.',
    });
  });

  test('does not compile without its refusals', () => {
    const { wrapperRefusal: _wrapper, ...noWrapper } = fixture.resume;
    const { appRefusal: _app, ...noApp } = fixture.resume;
    // @ts-expect-error every harness but Claude says why `remi <alias> --resume` is refused
    const first: HarnessLaunchRow = { ...fixture, resume: noWrapper };
    // @ts-expect-error every harness but Claude says why the app cannot resume it
    const second: HarnessLaunchRow = { ...fixture, resume: noApp };
    expect([first.id, second.id]).toEqual([fixture.id, fixture.id]);
  });
});
