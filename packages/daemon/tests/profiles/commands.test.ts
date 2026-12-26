import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runProfileCommand } from '../../src/profiles/cmd-profile.ts';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';

const cli = path.resolve(import.meta.dir, '../../src/cli.ts');
const bun = process.execPath;
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-commands-'));
  const bin = path.join(root, 'bin');
  const remi = path.join(root, 'remi');
  fs.mkdirSync(bin);
  fs.mkdirSync(remi);
  const log = path.join(root, 'invocations');
  const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_LOG"\ncase "$*" in\n  'auth status --json') printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"planted@example.com"}';;\nesac\n`;
  for (const name of ['claude', 'codex'])
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o700 });
  const env = {
    ...NO_AGENT_STATE,
    HOME: root,
    REMI_HOME: remi,
    PATH: `${bin}:/usr/bin:/bin`,
    FAKE_LOG: log,
  };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([bun, cli, 'profile', ...args], {
      cwd: root,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  };
  return { root, bin, remi, log, run, config: path.join(remi, 'config.toml') };
}

test('real CLI appends safely and refuses without changing config bytes', () => {
  const f = fixture();
  try {
    const prefix = '# retained exactly\n[daemon]\nbind = "127.0.0.2"\n';
    fs.writeFileSync(f.config, prefix);
    expect(f.run('add', 'work', '--label', 'Work', '--claude', '--codex').code).toBe(0);
    const result = fs.readFileSync(f.config, 'utf8');
    expect(result.startsWith(prefix)).toBe(true);
    expect(result.match(/\[profiles\.work\]/g)).toHaveLength(1);
    for (const name of ['claude', 'codex'])
      expect(fs.statSync(path.join(f.remi, 'p', 'work', name)).mode & 0o777).toBe(0o700);
    const digest = () => createHash('sha256').update(fs.readFileSync(f.config)).digest('hex');
    const before = digest();
    for (const args of [
      ['bad', '--label', 'a@b.com', '--claude'],
      ['work', '--label', 'Other', '--claude'],
      ['missing', '--label', 'Missing', '--claude-dir', path.join(f.root, 'absent')],
    ]) {
      expect(f.run('add', ...args).code).toBe(1);
      expect(digest()).toBe(before);
    }
    const occupied = path.join(f.remi, 'p', 'occupied', 'claude');
    fs.mkdirSync(occupied, { recursive: true });
    fs.writeFileSync(path.join(occupied, 'data'), 'fixture');
    expect(f.run('add', 'occupied', '--label', 'Occupied', '--claude').err).toContain(
      'is occupied',
    );
    expect(digest()).toBe(before);
    expect(f.run('show', 'work').out).toContain('label: Work');
    expect(f.run('login', 'work', '--harness', 'claude').err).toContain('own terminal');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('real CLI refuses a 33rd profile without modifying the file', () => {
  const f = fixture();
  try {
    const config = Array.from(
      { length: 32 },
      (_, i) => `[profiles.p${i}]\nlabel="Work"\n[profiles.p${i}.claude]\nexpects="subscription"\n`,
    ).join('');
    fs.writeFileSync(f.config, config);
    const digest = () => createHash('sha256').update(fs.readFileSync(f.config)).digest('hex');
    const before = digest();
    expect(f.run('add', 'extra', '--label', 'Extra', '--claude').code).toBe(1);
    expect(digest()).toBe(before);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('real CLI reports states without identity or environment values', () => {
  const f = fixture();
  try {
    const script = `#!/bin/sh\ncase "$CLAUDE_CONFIG_DIR" in\n  */signed) printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"planted@example.com"}';;\n  */out) printf '%s' '{"loggedIn":false}';;\n  */other) printf '%s' '{"loggedIn":true,"authMethod":"api_key","apiKeySource":"apiKeyHelper","email":"planted@example.com"}';;\n  *) printf 'invalid';;\nesac\n`;
    fs.writeFileSync(path.join(f.bin, 'claude'), script, { mode: 0o700 });
    for (const name of ['signed', 'out', 'other', 'unknown']) fs.mkdirSync(path.join(f.root, name));
    const config = ['signed', 'out', 'other', 'unknown']
      .map(
        (name) =>
          `[profiles.${name}]\nlabel="${name}"\nenv={MY_TOOL_MODE="planted-value"}\n[profiles.${name}.claude]\ndir=${JSON.stringify(path.join(f.root, name))}\nexpects="subscription"\n`,
      )
      .join('');
    fs.writeFileSync(f.config, config);
    const listing = f.run('ls');
    expect(listing.code).toBe(0);
    expect(listing.out.startsWith('default (built-in):')).toBe(true);
    for (const state of [
      'signed in',
      'signed out',
      'not its own sign-in (apiKeyHelper)',
      'unknown (error)',
    ])
      expect(listing.out).toContain(state);
    const show = f.run('show', 'signed');
    expect(show.out).toContain('MY_TOOL_MODE');
    for (const output of [listing.out, listing.err, show.out, show.err]) {
      expect(output).not.toContain('planted@example.com');
      expect(output).not.toContain('planted-value');
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('real CLI checks Codex with default, keyring and file stores', () => {
  const f = fixture();
  try {
    const codexDir = path.join(f.root, 'codex');
    fs.mkdirSync(codexDir);
    fs.writeFileSync(
      f.config,
      `[profiles.work]\nlabel="Work"\n[profiles.work.codex]\ndir=${JSON.stringify(codexDir)}\nexpects="subscription"\n`,
    );
    for (const store of [undefined, 'keyring']) {
      if (store)
        fs.writeFileSync(
          path.join(codexDir, 'config.toml'),
          `cli_auth_credentials_store = "${store}"\n`,
        );
      expect(f.run('ls').out).toContain('codex: signed in');
    }
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    expect(f.run('ls').out).toContain('codex: signed in');
    expect(fs.readFileSync(f.log, 'utf8')).toBe('login status\nlogin status\nlogin status\n');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('login requires a terminal and accepts Codex stores', async () => {
  const f = fixture();
  const savedPath = process.env['PATH'];
  const savedLog = process.env['FAKE_LOG'];
  process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
  process.env['FAKE_LOG'] = f.log;
  try {
    const claudeDir = path.join(f.root, 'claude');
    const codexDir = path.join(f.root, 'codex');
    fs.mkdirSync(claudeDir);
    fs.mkdirSync(codexDir);
    const apiDir = path.join(f.root, 'api');
    fs.mkdirSync(apiDir);
    const profiles = parseProfiles({
      work: {
        label: 'Work',
        claude: { dir: claudeDir, expects: 'subscription' },
        codex: { dir: codexDir, expects: 'subscription' },
      },
      api: { label: 'API', claude: { dir: apiDir, expects: 'api_key' } },
    });
    const lines: string[] = [];
    const io = {
      out: (s: string) => lines.push(s),
      err: (s: string) => lines.push(s),
      isTerminal: () => false,
    };
    expect(await runProfileCommand(['login', 'work', '--harness', 'claude'], profiles, io)).toBe(1);
    expect(fs.existsSync(f.log)).toBe(false);
    const terminal = { ...io, isTerminal: () => true };
    expect(
      await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, terminal),
    ).toBe(0);
    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      'cli_auth_credentials_store = "keyring"\n',
    );
    expect(
      await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, terminal),
    ).toBe(0);
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    expect(
      await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, terminal),
    ).toBe(0);
    expect(
      await runProfileCommand(['login', 'work', '--harness', 'claude'], profiles, terminal),
    ).toBe(0);
    expect(await runProfileCommand(['login', 'api'], profiles, terminal)).toBe(0);
    expect(fs.readFileSync(f.log, 'utf8')).toBe(
      'login\nlogin\nlogin\nauth login --claudeai\nauth login --console\n',
    );
    expect(lines.join('\n')).toContain(
      'A Console sign-in without an API key signs out every claude.ai sign-in',
    );
    const missingDir = path.join(f.root, 'missing-adopted');
    const missing = parseProfiles({
      missing: { label: 'Missing', claude: { dir: missingDir, expects: 'subscription' } },
    });
    expect(await runProfileCommand(['login', 'missing'], missing, terminal)).toBe(1);
    expect(fs.existsSync(missingDir)).toBe(false);
  } finally {
    if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
    else process.env['PATH'] = savedPath;
    if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_LOG');
    else process.env['FAKE_LOG'] = savedLog;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('checks and Codex login use configured directories even with unvalidated env', async () => {
  const f = fixture();
  const savedPath = process.env['PATH'];
  const savedLog = process.env['FAKE_LOG'];
  process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
  process.env['FAKE_LOG'] = f.log;
  try {
    const claudeDir = path.join(f.root, 'claude');
    const codexDir = path.join(f.root, 'codex');
    const wrong = path.join(f.root, 'wrong');
    for (const dir of [claudeDir, codexDir, wrong]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    fs.writeFileSync(path.join(wrong, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh\nprintf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","configDirectory":"%s"}' "$CLAUDE_CONFIG_DIR"\n`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(f.bin, 'codex'),
      `#!/bin/sh\nprintf '%s\n' "$CODEX_HOME" >> "$FAKE_LOG"\n`,
      { mode: 0o700 },
    );
    const parsed = parseProfiles({
      work: {
        label: 'Work',
        claude: { dir: claudeDir, expects: 'subscription' },
        codex: { dir: codexDir, expects: 'subscription' },
      },
    });
    if (!('entries' in parsed) || !parsed.entries['work']) throw new Error('invalid fixture');
    const profiles = {
      ...parsed,
      entries: {
        work: { ...parsed.entries['work'], env: { CLAUDE_CONFIG_DIR: wrong, CODEX_HOME: wrong } },
      },
    };
    const lines: string[] = [];
    const io = {
      out: (s: string) => lines.push(s),
      err: (s: string) => lines.push(s),
      isTerminal: () => true,
    };
    expect(await runProfileCommand(['ls'], profiles, io, { cwd: f.root })).toBe(0);
    expect(lines.join('\n')).toContain('claude: signed in');
    expect(lines.join('\n')).toContain('codex: signed in');
    expect(
      await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, io, {
        cwd: f.root,
      }),
    ).toBe(0);
    expect(fs.readFileSync(f.log, 'utf8')).toBe(`${codexDir}\n${codexDir}\n`);
  } finally {
    if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
    else process.env['PATH'] = savedPath;
    if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_LOG');
    else process.env['FAKE_LOG'] = savedLog;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('add preserves permissions, accepts adopted directories, and keeps symlinks', () => {
  const f = fixture();
  try {
    expect(f.run('add', 'first', '--label', 'First', '--claude').code).toBe(0);
    expect(fs.statSync(f.config).mode & 0o777).toBe(0o600);
    const target = path.join(f.root, 'shared-config');
    fs.renameSync(f.config, target);
    fs.chmodSync(target, 0o640);
    fs.symlinkSync(target, f.config);
    const claude = path.join(f.root, 'adopt-claude');
    const codex = path.join(f.root, 'adopt-codex');
    fs.mkdirSync(claude);
    fs.mkdirSync(codex);
    expect(
      f.run(
        'add',
        'second',
        '--label',
        'Second',
        '--expects',
        'api_key',
        '--claude-dir',
        claude,
        '--codex-dir',
        codex,
      ).code,
    ).toBe(0);
    expect(fs.lstatSync(f.config).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(target, 'utf8')).toContain('expects = "api_key"');
    expect(f.run('add', 'bad', '--label', 'bad@example.com', '--claude').code).toBe(1);
    expect(fs.existsSync(path.join(f.remi, 'p', 'bad'))).toBe(false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('ls marks the machine default and show renders warnings without values', () => {
  const f = fixture();
  try {
    const dir = path.join(f.root, 'claude');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"apiKeyHelper":"DO_NOT_ECHO"}');
    fs.writeFileSync(
      f.config,
      `[profiles]\ndefault="work"\n[profiles.work]\nlabel="Work"\n[profiles.work.claude]\ndir=${JSON.stringify(dir)}\nexpects="subscription"\n`,
    );
    const list = f.run('ls');
    expect(list.out).toContain('work  Work (machine default)');
    const show = f.run('show', 'work');
    expect(show.out).toContain('user_settings: apiKeyHelper');
    expect(show.out).not.toContain('DO_NOT_ECHO');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('profile help is available through the real CLI', () => {
  const f = fixture();
  try {
    const result = f.run('--help');
    expect(result.code).toBe(0);
    for (const option of [
      '--label',
      '--claude',
      '--codex',
      '--expects',
      '--claude-dir',
      '--codex-dir',
      '--harness',
    ])
      expect(result.out).toContain(option);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('concurrent adds do not lose either profile', async () => {
  const f = fixture();
  try {
    const env = {
      ...NO_AGENT_STATE,
      HOME: f.root,
      REMI_HOME: f.remi,
      PATH: `${f.bin}:/usr/bin:/bin`,
      FAKE_LOG: f.log,
    };
    const children = ['one', 'two'].map((id) =>
      Bun.spawn([bun, cli, 'profile', 'add', id, '--label', id, '--claude'], {
        cwd: f.root,
        env,
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    );
    expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
    const text = fs.readFileSync(f.config, 'utf8');
    expect(text).toContain('[profiles.one]');
    expect(text).toContain('[profiles.two]');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('real commands discard managed-key and gateway identity fields throughout fixture tree', () => {
  const f = fixture();
  try {
    const managed = path.join(f.root, 'managed');
    const gateway = path.join(f.root, 'gateway');
    const codex = path.join(f.root, 'codex');
    for (const dir of [managed, gateway, codex]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(codex, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh\n: > "$REMI_HOME/claude-visited"\nidentity="planted"'@example.com'\ncase "$CLAUDE_CONFIG_DIR" in\n*/managed) printf '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty","apiKeySource":"/login managed key","email":"%s"}' "$identity";;\n*/gateway) printf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"gateway","email":"%s"}' "$identity";;\nesac\n`,
      { mode: 0o700 },
    );
    fs.writeFileSync(path.join(f.bin, 'codex'), '#!/bin/sh\n: > "$REMI_HOME/codex-visited"\n', {
      mode: 0o700,
    });
    fs.writeFileSync(
      f.config,
      `[profiles.managed]\nlabel="Managed"\n[profiles.managed.claude]\ndir=${JSON.stringify(managed)}\nexpects="subscription"\n[profiles.gateway]\nlabel="Gateway"\n[profiles.gateway.claude]\ndir=${JSON.stringify(gateway)}\nexpects="subscription"\n[profiles.gateway.codex]\ndir=${JSON.stringify(codex)}\nexpects="subscription"\n`,
    );
    const listing = f.run('ls');
    expect(listing.out).toContain('not its own sign-in (/login managed key)');
    expect(listing.out).toContain('not its own sign-in (other)');
    const show = f.run('show', 'gateway');
    const add = f.run('add', 'new', '--label', 'New', '--claude');
    expect(add.code).toBe(0);
    for (const result of [listing, show, add])
      expect(result.out + result.err).not.toContain('planted@example.com');
    expect(fs.existsSync(path.join(f.remi, 'claude-visited'))).toBe(true);
    expect(fs.existsSync(path.join(f.remi, 'codex-visited'))).toBe(true);
    for (const relative of fs.readdirSync(f.root, { recursive: true })) {
      const filename = path.join(f.root, String(relative));
      if (fs.statSync(filename).isFile())
        expect(fs.readFileSync(filename, 'utf8')).not.toContain('planted@example.com');
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('profile status and login omit dynamic Codex credential names and refuse invalid config', async () => {
  const f = fixture();
  const oldPath = process.env['PATH'];
  const oldLog = process.env['FAKE_LOG'];
  const oldKey = process.env['MY_PROVIDER_KEY'];
  process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
  process.env['FAKE_LOG'] = f.log;
  process.env['MY_PROVIDER_KEY'] = 'placeholder';
  try {
    const dir = path.join(f.root, 'codex');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(f.bin, 'codex'),
      '#!/bin/sh\nenv | cut -d= -f1 | sort >> "$FAKE_LOG"\n',
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(dir, 'config.toml'),
      '[model_providers.test]\nenv_key = "MY_PROVIDER_KEY"\n',
    );
    const profiles = parseProfiles({
      work: { label: 'Work', codex: { dir, expects: 'subscription' } },
    });
    const lines: string[] = [];
    const io = {
      out: (line: string) => lines.push(line),
      err: (line: string) => lines.push(line),
      isTerminal: () => true,
    };
    expect(await runProfileCommand(['ls'], profiles, io)).toBe(0);
    expect(await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, io)).toBe(0);
    expect(fs.readFileSync(f.log, 'utf8')).not.toContain('MY_PROVIDER_KEY');
    fs.rmSync(f.log);
    fs.writeFileSync(path.join(dir, 'config.toml'), 'invalid = [');
    lines.length = 0;
    expect(await runProfileCommand(['ls'], profiles, io)).toBe(0);
    expect(lines.join('\n')).toContain(
      'Could not read the Codex configuration of profile work (config.toml).',
    );
    expect(await runProfileCommand(['login', 'work', '--harness', 'codex'], profiles, io)).toBe(1);
    expect(fs.existsSync(f.log)).toBe(false);
  } finally {
    if (oldPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
    else process.env['PATH'] = oldPath;
    if (oldLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_LOG');
    else process.env['FAKE_LOG'] = oldLog;
    if (oldKey === undefined) Reflect.deleteProperty(process.env, 'MY_PROVIDER_KEY');
    else process.env['MY_PROVIDER_KEY'] = oldKey;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('add shares eligible setup by default and show detects drift', () => {
  const f = fixture();
  try {
    const claude = path.join(f.root, '.claude');
    const codex = path.join(f.root, '.codex');
    fs.mkdirSync(claude);
    fs.mkdirSync(codex);
    for (const name of ['CLAUDE.md', 'settings.json', 'history.jsonl'])
      fs.writeFileSync(path.join(claude, name), '{}');
    for (const name of ['skills', 'plugins', 'hooks', 'plans', 'projects'])
      fs.mkdirSync(path.join(claude, name));
    fs.writeFileSync(path.join(codex, 'AGENTS.md'), '');
    fs.mkdirSync(path.join(codex, 'prompts'));
    for (const name of [
      '.claude.json',
      '.credentials.json',
      'backups',
      'cache',
      'sessions',
      'session-env',
      'todos',
      'file-history',
      'statsig',
    ])
      fs.writeFileSync(path.join(claude, name), 'excluded');
    fs.writeFileSync(path.join(codex, 'auth.json'), 'excluded');
    expect(f.run('add', 'work', '--claude', '--codex').code).toBe(0);
    for (const [name, names] of [
      [
        'claude',
        [
          'CLAUDE.md',
          'settings.json',
          'history.jsonl',
          'skills',
          'plugins',
          'hooks',
          'plans',
          'projects',
        ],
      ],
      ['codex', ['AGENTS.md', 'prompts']],
    ] as const) {
      const dir = path.join(f.remi, 'p', 'work', name);
      expect(fs.readdirSync(dir).sort()).toEqual([...names, '.remi-shared-entries.json'].sort());
      for (const entry of names)
        expect(fs.readlinkSync(path.join(dir, entry))).toBe(path.join(f.root, `.${name}`, entry));
    }
    const show = f.run('show', 'work');
    expect(show.out).toContain('label: work');
    expect(show.out).toContain('shared claude: CLAUDE.md');
    const link = path.join(f.remi, 'p', 'work', 'claude', 'CLAUDE.md');
    fs.unlinkSync(link);
    fs.writeFileSync(link, 'local content');
    const drift = f.run('show', 'work');
    expect(drift.out).toContain('shared claude: CLAUDE.md (replaced)');
    expect(drift.out).not.toContain('local content');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('sharing skips ineligible sources and reports only tracked drift', () => {
  const f = fixture();
  try {
    const source = path.join(f.root, '.claude');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(f.root, 'stand-in'), 'do not print');
    fs.symlinkSync(path.join(f.root, 'stand-in'), path.join(source, 'CLAUDE.md'));
    fs.mkdirSync(path.join(source, 'settings.json'));
    fs.writeFileSync(path.join(source, 'history.jsonl'), 'history');
    fs.mkdirSync(path.join(source, 'skills'));
    const result = f.run('add', 'work', '--claude', '--codex');
    expect(result.code).toBe(0);
    const dir = path.join(f.remi, 'p', 'work', 'claude');
    expect(fs.readdirSync(dir).sort()).toEqual([
      '.remi-shared-entries.json',
      'history.jsonl',
      'skills',
    ]);
    expect(fs.readdirSync(path.join(f.remi, 'p', 'work', 'codex'))).toEqual([]);
    expect(fs.statSync(path.join(dir, '.remi-shared-entries.json')).mode & 0o777).toBe(0o600);
    fs.unlinkSync(path.join(dir, 'history.jsonl'));
    fs.symlinkSync(path.join(f.root, 'stand-in'), path.join(dir, 'history.jsonl'));
    fs.unlinkSync(path.join(dir, 'skills'));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'ordinary local file');
    const show = f.run('show', 'work');
    expect(show.out).toContain('shared claude: history.jsonl (retargeted)');
    expect(show.out).toContain('shared claude: skills (missing)');
    expect(show.out).not.toContain('shared claude: CLAUDE.md');
    expect(show.out).not.toContain('do not print');
    expect(show.out).not.toContain(path.join(f.root, 'stand-in'));
    expect(fs.readlinkSync(path.join(dir, 'history.jsonl'))).toBe(path.join(f.root, 'stand-in'));
    fs.unlinkSync(path.join(dir, 'history.jsonl'));
    fs.symlinkSync(path.join(source, 'history.jsonl'), path.join(dir, 'history.jsonl'));
    fs.unlinkSync(path.join(source, 'history.jsonl'));
    expect(f.run('show', 'work').out).toContain('shared claude: history.jsonl (dangling)');
    fs.writeFileSync(path.join(dir, '.remi-shared-entries.json'), '["../stand-in"]');
    expect(f.run('show', 'work').out).toContain('tracking record unreadable or invalid');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('fresh and adoption preserve existing directories and permit mixed mode', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.writeFileSync(path.join(f.root, '.claude', 'CLAUDE.md'), 'source');
    const adopted = path.join(f.root, 'adopted');
    fs.mkdirSync(adopted);
    fs.writeFileSync(path.join(adopted, 'AGENTS.md'), 'local');
    expect(
      f.run('add', 'mixed', '--claude', '--codex-dir', adopted, '--codex', '--fresh').code,
    ).toBe(0);
    expect(fs.readdirSync(path.join(f.remi, 'p', 'mixed', 'claude'))).toEqual([]);
    expect(fs.readFileSync(path.join(adopted, 'AGENTS.md'), 'utf8')).toBe('local');
    expect(f.run('show', 'mixed').out).not.toContain('(replaced)');
    expect(f.run('add', 'only', '--codex-dir', adopted, '--fresh').code).toBe(1);
    const occupied = path.join(f.remi, 'p', 'occupied', 'claude');
    fs.mkdirSync(occupied, { recursive: true });
    const before = fs.readFileSync(f.config);
    expect(f.run('add', 'occupied', '--claude', '--fresh').code).toBe(1);
    expect(fs.readdirSync(occupied)).toEqual([]);
    expect(fs.readFileSync(f.config)).toEqual(before);
    expect(f.run('add', 'occupied', '--claude').code).toBe(0);
    expect(fs.readlinkSync(path.join(occupied, 'CLAUDE.md'))).toBe(
      path.join(f.root, '.claude', 'CLAUDE.md'),
    );
    const manual = path.join(adopted, 'prompts');
    fs.mkdirSync(path.join(f.root, '.codex'));
    fs.mkdirSync(path.join(f.root, '.codex', 'prompts'));
    fs.symlinkSync(path.join(f.root, '.codex', 'prompts'), manual);
    expect(f.run('show', 'mixed').out).toContain('shared codex: prompts');
    expect(f.run('add', 'empty', '--label', '', '--claude').code).toBe(1);
    expect(f.run('add', 'none').err).toContain('Select --claude or --codex');
    expect(f.run('--help').out).toContain('--fresh');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('failed sharing rolls back created links and permits retry', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.writeFileSync(path.join(f.root, '.claude', 'CLAUDE.md'), 'source');
    fs.mkdirSync(path.join(f.root, '.codex'));
    fs.writeFileSync(path.join(f.root, '.codex', 'AGENTS.md'), 'source');
    const codexDir = path.join(f.remi, 'p', 'work', 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.chmodSync(codexDir, 0o500);
    fs.writeFileSync(f.config, '# retained\n');
    fs.chmodSync(f.config, 0o640);
    expect(f.run('add', 'work', '--claude', '--codex').code).toBe(1);
    expect(fs.readFileSync(f.config, 'utf8')).toBe('# retained\n');
    expect(fs.statSync(f.config).mode & 0o777).toBe(0o640);
    expect(fs.existsSync(path.join(f.remi, 'p', 'work', 'claude'))).toBe(false);
    expect(fs.readdirSync(codexDir)).toEqual([]);
    expect(fs.readFileSync(path.join(f.root, '.claude', 'CLAUDE.md'), 'utf8')).toBe('source');
    fs.chmodSync(codexDir, 0o700);
    expect(f.run('add', 'work', '--claude', '--codex').code).toBe(0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('generated setup contains the eligible links', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.writeFileSync(path.join(f.root, '.claude', 'CLAUDE.md'), 'fixture');
    expect(f.run('add', 'work', '--label', 'Work', '--claude').code).toBe(0);
    expect(
      fs.lstatSync(path.join(f.remi, 'p', 'work', 'claude', 'CLAUDE.md')).isSymbolicLink(),
    ).toBe(true);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('show warns when a recorded link is replaced', () => {
  const f = fixture();
  try {
    const dir = path.join(f.root, 'adopted');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.remi-shared-entries.json'), '["CLAUDE.md"]');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'local');
    expect(f.run('add', 'work', '--label', 'Work', '--claude-dir', dir).code).toBe(0);
    expect(f.run('show', 'work').out).toContain('shared claude: CLAUDE.md (replaced)');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('implicit symlink requires adoption and is preserved', () => {
  const f = fixture();
  try {
    const target = path.join(f.root, 'existing');
    fs.mkdirSync(target);
    const parent = path.join(f.remi, 'p', 'work');
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(target, path.join(parent, 'claude'));
    expect(f.run('add', 'work', '--claude').code).toBe(1);
    expect(fs.lstatSync(path.join(parent, 'claude')).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(f.run('add', 'work', '--claude-dir', path.join(parent, 'claude')).code).toBe(0);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('unavailable built-in roots are reported without absolute paths', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, '.claude'), 'not a directory');
    const result = f.run('add', 'work', '--claude');
    expect(result.code).toBe(0);
    expect(result.out).toContain('~/.claude');
    expect(result.out).not.toContain(f.root);
    expect(fs.readdirSync(path.join(f.remi, 'p', 'work', 'claude'))).toEqual([]);
    const codex = path.join(f.root, '.codex');
    fs.mkdirSync(codex);
    fs.writeFileSync(path.join(codex, 'AGENTS.md'), 'fixture');
    fs.chmodSync(codex, 0o000);
    try {
      const denied = f.run('add', 'other', '--codex');
      expect(denied.code).toBe(0);
      expect(denied.out).toContain('~/.codex');
      expect(denied.out).not.toContain(f.root);
      expect(fs.readdirSync(path.join(f.remi, 'p', 'other', 'codex'))).toEqual([]);
      fs.chmodSync(codex, 0o111);
      const searchOnly = f.run('add', 'search-only', '--codex');
      expect(searchOnly.code).toBe(0);
      expect(searchOnly.out).toContain('~/.codex');
      expect(fs.readdirSync(path.join(f.remi, 'p', 'search-only', 'codex'))).toEqual([]);
    } finally {
      fs.chmodSync(codex, 0o700);
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('show bounds tracking records and distinguishes link problems', () => {
  const f = fixture();
  try {
    const source = path.join(f.root, '.claude');
    fs.mkdirSync(source);
    for (const name of ['CLAUDE.md', 'settings.json', 'history.jsonl'])
      fs.writeFileSync(path.join(source, name), '{}');
    fs.mkdirSync(path.join(source, 'projects'));
    expect(f.run('add', 'work', '--claude').code).toBe(0);
    const dir = path.join(f.remi, 'p', 'work', 'claude');
    fs.unlinkSync(path.join(dir, 'CLAUDE.md'));
    fs.unlinkSync(path.join(dir, 'settings.json'));
    fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
    fs.unlinkSync(path.join(dir, 'history.jsonl'));
    fs.symlinkSync(path.join(source, 'settings.json'), path.join(dir, 'history.jsonl'));
    fs.rmSync(path.join(source, 'projects'), { recursive: true });
    const show = f.run('show', 'work');
    expect(show.out).toContain('shared claude: CLAUDE.md (missing)');
    expect(show.out).toContain('shared claude: settings.json (replaced)');
    expect(show.out).toContain('shared claude: history.jsonl (retargeted)');
    expect(show.out).toContain('shared claude: projects (dangling)');
    fs.writeFileSync(path.join(dir, '.remi-shared-entries.json'), ' '.repeat(16385));
    expect(f.run('show', 'work').out).toContain('tracking record too large');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('hidden shared projects warn about remote recordless transcripts', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.claude', 'projects'), { recursive: true });
    expect(f.run('add', 'work', '--claude').code).toBe(0);
    const text = fs
      .readFileSync(f.config, 'utf8')
      .replace('label = "work"', 'label = "work"\nremote_visible = false');
    fs.writeFileSync(f.config, text);
    expect(f.run('show', 'work').out).toContain(
      'recordless transcripts are visible remotely under profile default',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('show warns about shared settings selectors without values', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.writeFileSync(
      path.join(f.root, '.claude', 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: 'fixture-value' },
        apiKeyHelper: 'fixture-helper',
      }),
    );
    expect(f.run('add', 'work', '--claude').code).toBe(0);
    const show = f.run('show', 'work');
    expect(show.out).toContain('user_settings: env');
    expect(show.out).toContain('user_settings: apiKeyHelper');
    expect(show.out).not.toContain('fixture-value');
    expect(show.out).not.toContain('fixture-helper');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('hidden profiles warn about the visible owner of shared projects', () => {
  const f = fixture();
  try {
    const shared = path.join(f.root, 'shared-projects');
    const hidden = path.join(f.root, 'hidden');
    const visible = path.join(f.root, 'visible');
    const other = path.join(f.root, 'other');
    for (const dir of [shared, hidden, visible, other]) fs.mkdirSync(dir);
    for (const dir of [hidden, visible, other]) fs.symlinkSync(shared, path.join(dir, 'projects'));
    expect(f.run('add', 'hidden', '--claude-dir', hidden).code).toBe(0);
    expect(f.run('add', 'visible', '--claude-dir', visible).code).toBe(0);
    expect(f.run('add', 'other', '--claude-dir', other).code).toBe(0);
    const text = fs
      .readFileSync(f.config, 'utf8')
      .replace('label = "hidden"', 'label = "hidden"\nremote_visible = false');
    fs.writeFileSync(f.config, text);
    const show = f.run('show', 'hidden');
    expect(show.out).toContain('recordless transcripts are visible remotely under profile visible');
    expect(show.out).not.toContain('under profile other');
    expect(f.run('show', 'visible').out).not.toContain(
      'recordless transcripts are visible remotely',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
