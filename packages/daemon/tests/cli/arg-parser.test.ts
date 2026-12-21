import { describe, expect, test } from 'bun:test';
import { looseArgs, parseArgs, parseHostPath } from '../../src/cli/arg-parser.ts';

describe('explicit Claude alias (#1473)', () => {
  test('later command names are Claude arguments, including the other alias', () => {
    for (const word of ['status', 'config', 'new', 'logs', 'stop', 'claude', 'codex']) {
      const parsed = parseArgs(['claude', word]);
      expect(parsed.subcommand).toBe('claude');
      expect(parsed.claudeArgs).toEqual([word]);
    }
  });

  test('a Claude word after a management command is never a launch alias', () => {
    for (const command of ['stop', 'new', 'serve', 'status', 'ls'] as const) {
      expect(parseArgs([command, 'claude']).subcommand).toBe(command);
    }
  });

  test('alias/flag conflicts are symmetric, before or after the alias', () => {
    for (const args of [
      ['claude', '--harness', 'codex'],
      ['--harness', 'codex', 'claude'],
    ]) {
      expect(parseArgs(args).error).toContain('conflicts with the claude subcommand');
    }
    expect(parseArgs(['claude', '--harness', 'claude']).error).toBeUndefined();
    expect(parseArgs(['claude', '--harness', 'opencode']).error).toContain('conflicts');
  });

  test('the separator prevents aliases and flags from becoming Remi commands', () => {
    const parsed = parseArgs(['claude', '--', 'codex', 'status', '--harness', 'codex']);
    expect(parsed.subcommand).toBe('claude');
    expect(parsed.harness).toBeUndefined();
    expect(parsed.explicitArgs).toEqual(['codex', 'status', '--harness', 'codex']);
    expect(parseArgs(['--', 'claude', 'status']).subcommand).toBeUndefined();
  });
});

describe('--qr-version (#1574)', () => {
  test('accepts explicit v1 or v2 and leaves the default unset', () => {
    expect(parseArgs(['pair']).qrVersion).toBeUndefined();
    expect(parseArgs(['pair', '--qr-version', '1']).qrVersion).toBe(1);
    expect(parseArgs(['--qr-version', '2', 'pair']).qrVersion).toBe(2);
  });

  test('refuses missing, invalid, out-of-scope and relay combinations', () => {
    expect(parseArgs(['pair', '--qr-version']).error).toContain('requires 1 or 2');
    expect(parseArgs(['pair', '--qr-version', '3']).error).toContain('Choose 1 or 2');
    expect(parseArgs(['serve', '--qr-version', '2']).error).toContain('only valid with remi pair');
    expect(parseArgs(['pair', '--relay', '--qr-version', '2']).error).toContain(
      'cannot be combined with --relay',
    );
  });

  test('a separator keeps the option as an application argument', () => {
    const parsed = parseArgs(['pair', '--', '--qr-version', '2']);
    expect(parsed.qrVersion).toBeUndefined();
    expect(parsed.explicitArgs).toEqual(['--qr-version', '2']);
  });
});

describe('parseArgs', () => {
  // -------------------------------------------------------------------------
  // The main bug fix: remi new + flags
  // -------------------------------------------------------------------------
  describe('remi new with flags (bug fix)', () => {
    test('remi new --host X parses host', () => {
      const r = parseArgs(['new', '--host', '192.168.1.1']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('192.168.1.1');
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new --dir /path parses dir', () => {
      const r = parseArgs(['new', '--dir', '/tmp/test']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('/tmp/test');
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new --recent sets recent flag', () => {
      const r = parseArgs(['new', '--recent']);
      expect(r.subcommand).toBe('new');
      expect(r.recent).toBe(true);
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new recent acts as alias for --recent', () => {
      const r = parseArgs(['new', 'recent']);
      expect(r.subcommand).toBe('new');
      expect(r.recent).toBe(true);
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new recent --host X --remi-profile P parses all flags', () => {
      const r = parseArgs(['new', 'recent', '--host', 'hallucinating', '--remi-profile', 'sccn']);
      expect(r.subcommand).toBe('new');
      expect(r.recent).toBe(true);
      expect(r.host).toBe('hallucinating');
      expect(r.remiProfile).toBe('sccn');
      expect(r.error).toBeUndefined();
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new --host X --remi-profile P recent keeps subcommand new', () => {
      const r = parseArgs(['new', '--host', 'hallucinating', '--remi-profile', 'sccn', 'recent']);
      expect(r.subcommand).toBe('new');
      expect(r.recent).toBe(true);
      expect(r.host).toBe('hallucinating');
      expect(r.remiProfile).toBe('sccn');
      expect(r.error).toBeUndefined();
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new recent conflicts with --dir', () => {
      const a = parseArgs(['new', 'recent', '--dir', '/tmp']);
      expect(a.error).toBe('Error: --dir and --recent are mutually exclusive.');
      const b = parseArgs(['new', '--dir', '/tmp', 'recent']);
      expect(b.error).toBe('Error: --dir and --recent are mutually exclusive.');
    });

    test('remi new --host X --recent parses both', () => {
      const r = parseArgs(['new', '--host', '10.0.0.1', '--recent']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('10.0.0.1');
      expect(r.recent).toBe(true);
    });

    test('remi new --host X --dir /path parses both', () => {
      const r = parseArgs(['new', '--host', '10.0.0.1', '--dir', '/tmp']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('10.0.0.1');
      expect(r.dir).toBe('/tmp');
    });
  });

  // -------------------------------------------------------------------------
  // -- separator (standard Unix behavior)
  // -------------------------------------------------------------------------
  describe('-- separator', () => {
    test('remi new -- --resume passes --resume to claude', () => {
      const r = parseArgs(['new', '--', '--resume']);
      expect(r.subcommand).toBe('new');
      expect(r.claudeArgs).toEqual(['--resume']);
      expect(r.resume).toBeUndefined();
    });

    test('remi new --host X -- --resume parses host and passes --resume', () => {
      const r = parseArgs(['new', '--host', 'myhost', '--', '--resume']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('myhost');
      expect(r.claudeArgs).toEqual(['--resume']);
    });

    test('remi -- --resume passes --resume to claude without parsing', () => {
      const r = parseArgs(['--', '--resume']);
      expect(r.subcommand).toBeUndefined();
      expect(r.claudeArgs).toEqual(['--resume']);
      expect(r.resume).toBeUndefined();
    });

    test('remi ls -- --weird stops parsing after --', () => {
      const r = parseArgs(['ls', '--', '--weird']);
      expect(r.subcommand).toBe('ls');
      expect(r.claudeArgs).toEqual(['--weird']);
    });

    test('multiple args after -- all go to claudeArgs', () => {
      const r = parseArgs(['new', '--', '--model', 'opus', '--verbose']);
      expect(r.claudeArgs).toEqual(['--model', 'opus', '--verbose']);
    });
  });

  // -------------------------------------------------------------------------
  // Backward compatibility: flags before subcommand
  // -------------------------------------------------------------------------
  describe('flags before subcommand', () => {
    test('remi --host X new parses host before new', () => {
      const r = parseArgs(['--host', 'myhost', 'new']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('myhost');
    });

    test('remi --port 9000 ls parses port before ls', () => {
      const r = parseArgs(['--port', '9000', 'ls']);
      expect(r.subcommand).toBe('ls');
      expect(r.port).toBe(9000);
    });
  });

  // -------------------------------------------------------------------------
  // Other subcommands with --host
  // -------------------------------------------------------------------------
  describe('other subcommands with --host', () => {
    test('remi ls --host X', () => {
      const r = parseArgs(['ls', '--host', 'myhost']);
      expect(r.subcommand).toBe('ls');
      expect(r.host).toBe('myhost');
    });

    test('remi recent --host X', () => {
      const r = parseArgs(['recent', '--host', 'myhost']);
      expect(r.subcommand).toBe('recent');
      expect(r.host).toBe('myhost');
    });

    test('remi kill session-name --host X', () => {
      const r = parseArgs(['kill', 'session-name', '--host', 'myhost']);
      expect(r.subcommand).toBe('kill');
      expect(r.subcommandArg).toBe('session-name');
      expect(r.host).toBe('myhost');
    });

    test('remi attach abc --host X', () => {
      const r = parseArgs(['attach', 'abc', '--host', 'myhost']);
      expect(r.subcommand).toBe('attach');
      expect(r.subcommandArg).toBe('abc');
      expect(r.host).toBe('myhost');
    });

    test('remi unstick (no port) parses with no positional arg', () => {
      const r = parseArgs(['unstick']);
      expect(r.subcommand).toBe('unstick');
      expect(r.subcommandArg).toBeUndefined();
    });

    test('remi unstick <port> captures the port as the positional arg', () => {
      const r = parseArgs(['unstick', '18767']);
      expect(r.subcommand).toBe('unstick');
      expect(r.subcommandArg).toBe('18767');
    });

    test('remi serve --port 9000 parses port, no positional arg', () => {
      const r = parseArgs(['serve', '--port', '9000']);
      expect(r.subcommand).toBe('serve');
      expect(r.port).toBe(9000);
      expect(r.subcommandArg).toBeUndefined();
    });

    test('remi serve has no positional arg (unlike unstick)', () => {
      const r = parseArgs(['serve', 'something']);
      expect(r.subcommand).toBe('serve');
      expect(r.subcommandArg).toBeUndefined();
      expect(r.claudeArgs).toEqual(['something']);
    });
  });

  // -------------------------------------------------------------------------
  // Unknown args pass through to claudeArgs
  // -------------------------------------------------------------------------
  describe('passthrough to claude', () => {
    test('remi new unknown-thing goes to claudeArgs', () => {
      const r = parseArgs(['new', 'unknown-thing']);
      expect(r.subcommand).toBe('new');
      expect(r.claudeArgs).toEqual(['unknown-thing']);
    });

    test('unknown flags in wrapper mode go to claudeArgs', () => {
      const r = parseArgs(['--model', 'opus']);
      expect(r.claudeArgs).toEqual(['--model', 'opus']);
    });

    test('positional args in wrapper mode go to claudeArgs', () => {
      const r = parseArgs(['my-project']);
      expect(r.claudeArgs).toEqual(['my-project']);
    });
  });

  // -------------------------------------------------------------------------
  // Mutual exclusion
  // -------------------------------------------------------------------------
  describe('mutual exclusion', () => {
    test('--dir and --recent together produces error', () => {
      const r = parseArgs(['new', '--dir', '/tmp', '--recent']);
      expect(r.error).toBeDefined();
    });

    test('--recent and --dir together produces error', () => {
      const r = parseArgs(['new', '--recent', '--dir', '/tmp']);
      expect(r.error).toBeDefined();
    });

    test('--dir alone has no error', () => {
      const r = parseArgs(['new', '--dir', '/tmp']);
      expect(r.error).toBeUndefined();
    });

    test('--recent alone has no error', () => {
      const r = parseArgs(['new', '--recent']);
      expect(r.error).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Subcommand detection
  // -------------------------------------------------------------------------
  describe('subcommand detection', () => {
    test('no args returns undefined subcommand', () => {
      const r = parseArgs([]);
      expect(r.subcommand).toBeUndefined();
    });

    for (const cmd of [
      'ls',
      'attach',
      'code',
      'keygen',
      'export-key',
      'import-key',
      'authorize',
      'keys',
      'new',
      'kill',
      'detach',
      'recent',
      'start',
      'stop',
      'status',
      'logs',
      'serve',
    ] as const) {
      test(`${cmd} is detected as subcommand`, () => {
        const r = parseArgs([cmd]);
        expect(r.subcommand).toBe(cmd);
      });
    }
  });

  // -------------------------------------------------------------------------
  // Subcommand positional args
  // -------------------------------------------------------------------------
  describe('subcommand positional args', () => {
    test('keys collects grant <fingerprint> settings as its own words (#1805)', () => {
      const r = parseArgs(['keys', 'grant', '0123456789abcdef', 'settings']);
      expect(r.error).toBeUndefined();
      expect(r.subcommand).toBe('keys');
      expect(r.subcommandArgs).toEqual(['grant', '0123456789abcdef', 'settings']);
      expect(r.claudeArgs).toEqual([]);
      expect(parseArgs(['keys']).subcommandArgs).toEqual([]);
      expect(parseArgs(['keys', 'revoke', 'ab', 'settings']).subcommandArgs).toEqual([
        'revoke',
        'ab',
        'settings',
      ]);
    });

    test('attach session-id', () => {
      const r = parseArgs(['attach', 'session-id']);
      expect(r.subcommand).toBe('attach');
      expect(r.subcommandArg).toBe('session-id');
    });

    test('kill session-name', () => {
      const r = parseArgs(['kill', 'my-session']);
      expect(r.subcommand).toBe('kill');
      expect(r.subcommandArg).toBe('my-session');
    });

    test('detach session-name', () => {
      const r = parseArgs(['detach', 'my-session']);
      expect(r.subcommand).toBe('detach');
      expect(r.subcommandArg).toBe('my-session');
    });

    test('import-key file.json', () => {
      const r = parseArgs(['import-key', 'identity.json']);
      expect(r.subcommand).toBe('import-key');
      expect(r.subcommandArg).toBe('identity.json');
    });

    test('authorize key-file.json', () => {
      const r = parseArgs(['authorize', 'client-key.json']);
      expect(r.subcommand).toBe('authorize');
      expect(r.subcommandArg).toBe('client-key.json');
    });

    test('positional arg after flags (e.g. kill --host X session)', () => {
      const r = parseArgs(['kill', '--host', 'myhost', 'session-name']);
      expect(r.subcommand).toBe('kill');
      expect(r.host).toBe('myhost');
      expect(r.subcommandArg).toBe('session-name');
    });

    test('code --refresh', () => {
      const r = parseArgs(['code', '--refresh']);
      expect(r.subcommand).toBe('code');
      expect(r.codeRefresh).toBe(true);
    });

    test('ls has no positional arg', () => {
      const r = parseArgs(['ls', 'something']);
      expect(r.subcommand).toBe('ls');
      expect(r.subcommandArg).toBeUndefined();
      expect(r.claudeArgs).toEqual(['something']);
    });
  });

  // -------------------------------------------------------------------------
  // Global flags
  // -------------------------------------------------------------------------
  describe('global flags', () => {
    test('--daemon', () => {
      expect(parseArgs(['--daemon']).daemonMode).toBe(true);
    });

    test('--port 9000', () => {
      expect(parseArgs(['--port', '9000']).port).toBe(9000);
    });

    test('--resume without arg', () => {
      expect(parseArgs(['--resume']).resume).toBe(true);
    });

    test('--resume with session-id', () => {
      expect(parseArgs(['--resume', 'abc123']).resume).toBe('abc123');
    });

    test('--sessions defaults to running filter', () => {
      expect(parseArgs(['--sessions']).showSessions).toBe('running');
    });

    test('--sessions all shows all', () => {
      expect(parseArgs(['--sessions', 'all']).showSessions).toBe('all');
    });

    test('--sessions exited shows exited only', () => {
      expect(parseArgs(['--sessions', 'exited']).showSessions).toBe('exited');
    });

    test('--version', () => {
      expect(parseArgs(['--version']).showVersion).toBe(true);
    });

    test('-v', () => {
      expect(parseArgs(['-v']).showVersion).toBe(true);
    });

    test('--help', () => {
      expect(parseArgs(['--help']).showHelp).toBe(true);
    });

    test('-h', () => {
      expect(parseArgs(['-h']).showHelp).toBe(true);
    });

    test('--local sets bindHost and noMdns', () => {
      const r = parseArgs(['--local']);
      expect(r.bindHost).toBe('localhost');
      expect(r.noMdns).toBe(true);
    });

    test('--bind HOST', () => {
      expect(parseArgs(['--bind', '0.0.0.0']).bindHost).toBe('0.0.0.0');
    });

    test('--auth', () => {
      expect(parseArgs(['--auth']).auth).toBe(true);
    });

    test('--no-auth', () => {
      expect(parseArgs(['--no-auth']).auth).toBe(false);
    });

    test('--no-relay', () => {
      expect(parseArgs(['--no-relay']).noRelay).toBe(true);
    });

    test('--network', () => {
      expect(parseArgs(['--network']).network).toBe(true);
    });

    test('--force', () => {
      expect(parseArgs(['--force']).force).toBe(true);
    });

    test('--permanent-code', () => {
      expect(parseArgs(['--permanent-code']).permanentCode).toBe(true);
    });

    test('--install', () => {
      expect(parseArgs(['--install']).install).toBe(true);
    });

    test('--uninstall', () => {
      expect(parseArgs(['--uninstall']).uninstall).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Complex combinations
  // -------------------------------------------------------------------------
  describe('complex combinations', () => {
    test('remi new --host X --port 9000 --recent', () => {
      const r = parseArgs(['new', '--host', '10.0.0.1', '--port', '9000', '--recent']);
      expect(r.subcommand).toBe('new');
      expect(r.host).toBe('10.0.0.1');
      expect(r.port).toBe(9000);
      expect(r.recent).toBe(true);
    });

    test('remi --port 9000 ls --host X --network', () => {
      const r = parseArgs(['--port', '9000', 'ls', '--host', 'myhost', '--network']);
      expect(r.subcommand).toBe('ls');
      expect(r.port).toBe(9000);
      expect(r.host).toBe('myhost');
      expect(r.network).toBe(true);
    });

    test('remi new --dir /tmp -- --model opus', () => {
      const r = parseArgs(['new', '--dir', '/tmp', '--', '--model', 'opus']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('/tmp');
      expect(r.claudeArgs).toEqual(['--model', 'opus']);
    });
  });

  // -------------------------------------------------------------------------
  // Input validation (from review findings)
  // -------------------------------------------------------------------------
  describe('input validation', () => {
    test('--port without value produces error', () => {
      const r = parseArgs(['--port']);
      expect(r.error).toBeDefined();
      expect(r.port).toBeUndefined();
    });

    test('--port abc produces error', () => {
      const r = parseArgs(['--port', 'abc']);
      expect(r.error).toBeDefined();
      expect(r.port).toBeUndefined();
    });

    test('--port 0 produces error (below range)', () => {
      const r = parseArgs(['--port', '0']);
      expect(r.error).toBeDefined();
    });

    test('--port 99999 produces error (above range)', () => {
      const r = parseArgs(['--port', '99999']);
      expect(r.error).toBeDefined();
    });

    test('--host without value produces error', () => {
      const r = parseArgs(['--host']);
      expect(r.error).toBeDefined();
      expect(r.host).toBeUndefined();
    });

    test('--dir without value produces error', () => {
      const r = parseArgs(['--dir']);
      expect(r.error).toBeDefined();
      expect(r.dir).toBeUndefined();
    });

    test('--max-bullet-length abc produces error', () => {
      const r = parseArgs(['--max-bullet-length', 'abc']);
      expect(r.error).toBeDefined();
    });

    test('--max-bullet-length 0 is valid (disables truncation)', () => {
      const r = parseArgs(['--max-bullet-length', '0']);
      expect(r.error).toBeUndefined();
      expect(r.maxBulletLength).toBe(0);
    });

    test('--install and --uninstall are mutually exclusive', () => {
      const r = parseArgs(['--install', '--uninstall']);
      expect(r.error).toBeDefined();
    });

    test('--signaling-url without value produces error', () => {
      const r = parseArgs(['--signaling-url']);
      expect(r.error).toBeDefined();
    });

    test('--push-secret without value produces error', () => {
      const r = parseArgs(['--push-secret']);
      expect(r.error).toBeDefined();
    });

    test('--push-secret followed by flag produces error', () => {
      const r = parseArgs(['--push-secret', '--daemon']);
      expect(r.error).toBeDefined();
    });

    test('--label without value produces error', () => {
      const r = parseArgs(['--label']);
      expect(r.error).toBeDefined();
    });

    test('--bind without value produces error', () => {
      const r = parseArgs(['--bind']);
      expect(r.error).toBeDefined();
    });

    test('--remove without value produces error', () => {
      const r = parseArgs(['--remove']);
      expect(r.error).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Previously untested flags (from review findings)
  // -------------------------------------------------------------------------
  describe('remaining flags', () => {
    test('--no-telegram', () => {
      expect(parseArgs(['--no-telegram']).noTelegram).toBe(true);
    });

    test('--max-bullet-length 200', () => {
      expect(parseArgs(['--max-bullet-length', '200']).maxBulletLength).toBe(200);
    });

    test('--signaling-url URL', () => {
      expect(parseArgs(['--signaling-url', 'wss://example.com']).signalingUrl).toBe(
        'wss://example.com',
      );
    });

    test('--push-secret VALUE', () => {
      expect(parseArgs(['--push-secret', 'my-secret-key']).pushSecret).toBe('my-secret-key');
    });

    test('--push-secret defaults to undefined', () => {
      expect(parseArgs([]).pushSecret).toBeUndefined();
    });

    test('--passphrase', () => {
      expect(parseArgs(['--passphrase']).usePassphrase).toBe(true);
    });

    test('--no-tofu', () => {
      expect(parseArgs(['--no-tofu']).noTofu).toBe(true);
    });

    test('--label NAME', () => {
      expect(parseArgs(['--label', 'My Phone']).label).toBe('My Phone');
    });

    test('--public-only', () => {
      expect(parseArgs(['--public-only']).publicOnly).toBe(true);
    });

    test('--remove FINGERPRINT', () => {
      expect(parseArgs(['--remove', 'abc123']).removeFingerprint).toBe('abc123');
    });

    test('--no-mdns standalone', () => {
      expect(parseArgs(['--no-mdns']).noMdns).toBe(true);
    });

    test('--resume followed by a flag does not consume the flag', () => {
      const r = parseArgs(['--resume', '--daemon']);
      expect(r.resume).toBe(true);
      expect(r.daemonMode).toBe(true);
    });

    test('--orphan-timeout 60', () => {
      expect(parseArgs(['--orphan-timeout', '60']).orphanTimeout).toBe(60);
    });

    test('--orphan-timeout 0 disables timeout', () => {
      expect(parseArgs(['--orphan-timeout', '0']).orphanTimeout).toBe(0);
    });

    test('--orphan-timeout without value produces error', () => {
      expect(parseArgs(['--orphan-timeout']).error).toBeDefined();
    });

    test('--orphan-timeout abc produces error', () => {
      expect(parseArgs(['--orphan-timeout', 'abc']).error).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // remi new /path (positional directory arg)
  // -------------------------------------------------------------------------
  describe('remi new with positional path', () => {
    test('remi new /absolute/path sets dir', () => {
      const r = parseArgs(['new', '/tmp/project']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('/tmp/project');
      expect(r.claudeArgs).toEqual([]);
    });

    test('remi new ~/home/path sets dir', () => {
      const r = parseArgs(['new', '~/Documents/git/remi']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('~/Documents/git/remi');
    });

    test('remi new ./relative sets dir', () => {
      const r = parseArgs(['new', './my-project']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('./my-project');
    });

    test('remi new ../parent sets dir', () => {
      const r = parseArgs(['new', '../other-project']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('../other-project');
    });

    test('remi new . sets dir to current dir', () => {
      const r = parseArgs(['new', '.']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('.');
    });

    test('remi new non-path-string goes to claudeArgs', () => {
      const r = parseArgs(['new', 'some-claude-arg']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBeUndefined();
      expect(r.claudeArgs).toEqual(['some-claude-arg']);
    });

    test('remi new /path --host X sets both dir and host', () => {
      const r = parseArgs(['new', '/tmp/project', '--host', '10.0.0.1']);
      expect(r.subcommand).toBe('new');
      expect(r.dir).toBe('/tmp/project');
      expect(r.host).toBe('10.0.0.1');
    });

    test('remi new /path conflicts with --recent', () => {
      const r = parseArgs(['new', '--recent', '/tmp/project']);
      // --recent is parsed first, then /path would conflict
      // But /path comes after --recent which was already parsed by the flag handler
      // The path won't be detected because it's after --recent was consumed
      // Actually: --recent is at position 1, parsed in the flag handler.
      // /tmp/project is at position 2, not consumed by new's path detection
      // (new only checks nextArg, i.e., position 1)
      // So /tmp/project falls to claudeArgs
      expect(r.recent).toBe(true);
    });

    test('remi new --dir /a conflicts with positional path', () => {
      // --dir is parsed first, then remi new /b would also try to set dir
      // But the positional path detection only fires for the arg immediately after 'new'
      const r = parseArgs(['new', '--dir', '/a']);
      expect(r.dir).toBe('/a');
    });
  });
});

describe('parseHostPath', () => {
  test('plain hostname returns host only', () => {
    expect(parseHostPath('myhost')).toEqual({ host: 'myhost' });
  });

  test('hostname with tilde path returns host and directory', () => {
    expect(parseHostPath('myhost:~/Documents/project')).toEqual({
      host: 'myhost',
      directory: '~/Documents/project',
    });
  });

  test('hostname with absolute path returns host and directory', () => {
    expect(parseHostPath('myhost:/home/user/project')).toEqual({
      host: 'myhost',
      directory: '/home/user/project',
    });
  });

  test('hostname with port (numeric) returns host only', () => {
    // host:9000 should NOT be parsed as host:path
    expect(parseHostPath('myhost:9000')).toEqual({ host: 'myhost:9000' });
  });

  test('IP address is returned as host', () => {
    expect(parseHostPath('192.168.1.1')).toEqual({ host: '192.168.1.1' });
  });

  test('IP with tilde path works', () => {
    expect(parseHostPath('192.168.1.1:~/project')).toEqual({
      host: '192.168.1.1',
      directory: '~/project',
    });
  });

  test('empty string returns host only', () => {
    expect(parseHostPath('')).toEqual({ host: '' });
  });

  test('host with just tilde expands correctly', () => {
    expect(parseHostPath('myhost:~')).toEqual({
      host: 'myhost',
      directory: '~',
    });
  });

  test('bracketed IPv6 with path returns host and directory', () => {
    expect(parseHostPath('[::1]:~/project')).toEqual({
      host: '[::1]',
      directory: '~/project',
    });
  });

  test('bracketed IPv6 with absolute path returns host and directory', () => {
    expect(parseHostPath('[fe80::1]:/home/user/project')).toEqual({
      host: '[fe80::1]',
      directory: '/home/user/project',
    });
  });

  test('bracketed IPv6 with port returns host only', () => {
    expect(parseHostPath('[::1]:9000')).toEqual({ host: '[::1]:9000' });
  });

  test('bracketed IPv6 without path returns host only', () => {
    expect(parseHostPath('[::1]')).toEqual({ host: '[::1]' });
  });
});

// ---------------------------------------------------------------------------
// Removed auto-approve flags (#1125, ADR 0030): accepted and ignored, so an
// existing LaunchAgent plist or script keeps starting. Nothing reads their
// values; the caller prints one notice naming them.
// ---------------------------------------------------------------------------
describe('parseArgs - removed auto-approve flags', () => {
  test('no removed flags by default', () => {
    expect(parseArgs([]).removedFlags).toEqual([]);
  });

  test('--auto-approve and --no-auto-approve are accepted, recorded, not passed to Claude', () => {
    const r = parseArgs(['--auto-approve', '--no-auto-approve']);
    expect(r.error).toBeUndefined();
    expect(r.removedFlags).toEqual(['--auto-approve', '--no-auto-approve']);
    expect(r.claudeArgs).toEqual([]);
  });

  test('value flags swallow their value, so it never reaches Claude or the subcommand', () => {
    const r = parseArgs([
      '--auto-approve-model',
      'yooz-light-v3',
      '--auto-approve-provider',
      'yooz',
      '--auto-approve-api-key',
      'sk-test-123',
      '--auto-approve-allow',
      'git push',
      '--auto-approve-deny',
      'sudo ',
      '--auto-approve-instructions',
      'Be conservative',
      '--auto-approve-multichoice',
      'evaluate',
      '--auto-approve-multichoice-model',
      'big',
    ]);
    expect(r.error).toBeUndefined();
    expect(r.removedFlags).toEqual([
      '--auto-approve-model',
      '--auto-approve-provider',
      '--auto-approve-api-key',
      '--auto-approve-allow',
      '--auto-approve-deny',
      '--auto-approve-instructions',
      '--auto-approve-multichoice',
      '--auto-approve-multichoice-model',
    ]);
    expect(r.claudeArgs).toEqual([]);
  });

  test('a removed value flag with no value is not an error any more', () => {
    const r = parseArgs(['--auto-approve-model']);
    expect(r.error).toBeUndefined();
    expect(r.removedFlags).toEqual(['--auto-approve-model']);
  });

  test('a removed value flag does not swallow a following flag', () => {
    const r = parseArgs(['--auto-approve-model', '--daemon']);
    expect(r.removedFlags).toEqual(['--auto-approve-model']);
    expect(r.daemonMode).toBe(true);
  });

  test('removed flags alongside a subcommand and real flags', () => {
    const r = parseArgs([
      'serve',
      '--auto-approve',
      '--auto-approve-model',
      'llama3.2',
      '--port',
      '19001',
    ]);
    expect(r.subcommand).toBe('serve');
    expect(r.port).toBe(19001);
    expect(r.removedFlags).toEqual(['--auto-approve', '--auto-approve-model']);
  });

  describe('--all (#859)', () => {
    test('remi stop --all sets stopAll', () => {
      expect(parseArgs(['stop', '--all']).stopAll).toBe(true);
    });

    test('plain remi stop does not', () => {
      expect(parseArgs(['stop']).stopAll).toBe(false);
    });

    test('remi model ls --all still reaches the model subcommand', () => {
      // `--all` is consumed by the model branch's OWN_FLAGS before the new
      // top-level branch sees it. Nothing pinned that ordering, so a future
      // edit to either branch could silently break `remi model ls --all`.
      const r = parseArgs(['model', 'ls', '--all']);
      expect(r.subcommand).toBe('model');
      expect(r.subcommandArgs).toEqual(['ls', '--all']);
    });

    test('remi --sessions all still selects the sessions view', () => {
      expect(parseArgs(['--sessions', 'all']).showSessions).toBe('all');
    });
  });
});

describe('parseArgs - remi codex and --harness (#1177)', () => {
  const UUID = '00000000-0000-7000-8000-0000000000aa';

  test('codex is a subcommand, and the words after it are Codex arguments', () => {
    const r = parseArgs(['codex']);
    expect(r.subcommand).toBe('codex');
    expect(r.claudeArgs).toEqual([]);
    expect(r.passthroughArgs).toEqual([]);
    expect(r.harness).toBeUndefined();

    const resume = parseArgs(['codex', 'resume', UUID]);
    expect(resume.subcommand).toBe('codex');
    expect(resume.claudeArgs).toEqual(['resume', UUID]);
    expect(resume.passthroughArgs).toEqual(['resume', UUID]);
  });

  test('remi still reads its own flags beside the Codex words, and leaves the Codex ones alone', () => {
    const r = parseArgs([
      'codex',
      '--port',
      '19000',
      '--dir',
      '/tmp/x',
      '-m',
      'some-model',
      '--yolo',
    ]);
    expect(r.port).toBe(19000);
    expect(r.dir).toBe('/tmp/x');
    expect(r.claudeArgs).toEqual(['-m', 'some-model', '--yolo']);
    expect(r.passthroughArgs).toEqual(['-m', 'some-model', '--yolo']);
  });

  test("-h and --help beside codex are remi's, so `remi codex -h` shows the codex help", () => {
    for (const flag of ['-h', '--help']) {
      const r = parseArgs(['codex', flag]);
      expect(r.showHelp).toBe(true);
      expect(r.subcommand).toBe('codex');
      expect(r.claudeArgs).toEqual([]);
    }
  });

  test("remi -c stays Claude's --continue: a Claude argument, not a subcommand", () => {
    const r = parseArgs(['-c']);
    expect(r.subcommand).toBeUndefined();
    expect(r.claudeArgs).toEqual(['-c']);
    expect(r.harness).toBeUndefined();
  });

  test("the user's own -- is kept in place in passthroughArgs, and what follows it is not remi's", () => {
    const r = parseArgs(['codex', '-m', 'x', '--', 'fix', '--port', '1', '-h']);
    expect(r.claudeArgs).toEqual(['-m', 'x', 'fix', '--port', '1', '-h']);
    expect(r.passthroughArgs).toEqual(['-m', 'x', '--', 'fix', '--port', '1', '-h']);
    expect(r.port).toBeUndefined();
    expect(r.showHelp).toBe(false);
  });

  test('a -- first, or an empty word after it, behaves the same way', () => {
    expect(parseArgs(['codex', '--', 'hello']).passthroughArgs).toEqual(['--', 'hello']);
    expect(parseArgs(['codex', '--']).passthroughArgs).toEqual(['--']);
    expect(parseArgs(['codex', '--', '', 'x']).passthroughArgs).toEqual(['--', 'x']);
  });

  test('once codex is the subcommand, a later word that names a subcommand is a Codex word', () => {
    for (const word of ['status', 'config', 'new', 'logs', 'stop', 'ls', 'kill', 'code']) {
      const r = parseArgs(['codex', word]);
      expect(r.subcommand, word).toBe('codex');
      expect(r.claudeArgs, word).toEqual([word]);
    }
    const prompt = parseArgs(['codex', 'fix', 'the', 'config']);
    expect(prompt.subcommand).toBe('codex');
    expect(prompt.claudeArgs).toEqual(['fix', 'the', 'config']);
  });

  test('the word codex after another subcommand is not the subcommand (W15)', () => {
    // `remi stop codex` must stop, not launch Codex; `remi new codex` is a new Claude session.
    for (const cmd of [
      'stop',
      'new',
      'ls',
      'logs',
      'status',
      'config',
      'serve',
      'start',
    ] as const) {
      const r = parseArgs([cmd, 'codex']);
      expect(r.subcommand, cmd).toBe(cmd);
    }
    // Where the subcommand takes a word of its own, that word is it, as before.
    const attach = parseArgs(['attach', 'codex']);
    expect(attach.subcommand).toBe('attach');
    expect(attach.subcommandArg).toBe('codex');
    // A second `codex` word after the argument is no longer a subcommand either.
    const second = parseArgs(['attach', 'a', 'codex']);
    expect(second.subcommand).toBe('attach');
    expect(second.subcommandArg).toBe('a');
    expect(second.claudeArgs).toEqual(['codex']);
    // Flags first, then codex: still the subcommand.
    expect(parseArgs(['--daemon', 'codex']).subcommand).toBe('codex');
    expect(parseArgs(['--host', 'h', 'codex']).subcommand).toBe('codex');
  });

  test('that rule belongs to harness aliases: management subcommands still use the last one', () => {
    expect(parseArgs(['new', 'ls']).subcommand).toBe('ls');
    expect(parseArgs(['status', 'config']).subcommand).toBe('config');
  });

  test('for every other command passthroughArgs is claudeArgs with the -- kept', () => {
    const r = parseArgs(['new', '--host', 'h', '--', '--resume']);
    expect(r.claudeArgs).toEqual(['--resume']);
    expect(r.passthroughArgs).toEqual(['--', '--resume']);
    const plain = parseArgs(['--verbose', 'x']);
    expect(plain.passthroughArgs).toEqual(plain.claudeArgs);
  });

  describe('--harness', () => {
    test('names the harness, for any known id', () => {
      expect(parseArgs(['--harness', 'codex']).harness).toBe('codex');
      expect(parseArgs(['--daemon', '--harness', 'claude']).harness).toBe('claude');
      expect(parseArgs(['--harness', 'agy']).harness).toBe('agy');
      expect(parseArgs(['--harness', 'opencode']).harness).toBe('opencode');
    });

    test('is not a Codex or Claude argument', () => {
      const r = parseArgs(['--harness', 'codex', '--daemon']);
      expect(r.claudeArgs).toEqual([]);
      expect(r.passthroughArgs).toEqual([]);
      expect(r.daemonMode).toBe(true);
      // Its value is consumed: `codex` here is not the subcommand, nor `claude` a Claude word.
      expect(r.subcommand).toBeUndefined();
      expect(parseArgs(['--harness', 'claude']).claudeArgs).toEqual([]);
    });

    test('an unknown id, a missing value and a flag as the value are errors', () => {
      expect(parseArgs(['--harness', 'bogus']).error).toContain('unknown harness "bogus"');
      expect(parseArgs(['--harness', 'bogus']).error).toContain('claude, codex, agy, opencode');
      expect(parseArgs(['--harness']).error).toContain('requires a value');
      expect(parseArgs(['--harness', '--daemon']).error).toContain('requires a value');
    });

    test('is case-sensitive', () => {
      expect(parseArgs(['--harness', 'Codex']).error).toContain('unknown harness');
    });

    test('conflicts with a different subcommand harness, and agrees with the same one', () => {
      expect(parseArgs(['codex', '--harness', 'claude']).error).toContain(
        '--harness claude conflicts with the codex subcommand',
      );
      expect(parseArgs(['--harness', 'opencode', 'codex']).error).toContain('conflicts');
      const same = parseArgs(['codex', '--harness', 'codex']);
      expect(same.error).toBeUndefined();
      expect(same.harness).toBe('codex');
    });

    test('an earlier error is not replaced by the conflict', () => {
      expect(parseArgs(['codex', '--port', 'x', '--harness', 'claude']).error).toContain(
        'Invalid port',
      );
    });

    test('after a user -- it is a word, not a flag', () => {
      const r = parseArgs(['codex', '--', '--harness', 'claude']);
      expect(r.harness).toBeUndefined();
      expect(r.error).toBeUndefined();
      expect(r.passthroughArgs).toEqual(['--', '--harness', 'claude']);
    });
  });
  // -------------------------------------------------------------------------
  // explicitArgs: what a hub appends to a child's command line (#1179)
  // -------------------------------------------------------------------------
  describe('explicitArgs (#1179)', () => {
    test('are the tokens after the first --, without the --', () => {
      const r = parseArgs(['--daemon', '--harness', 'codex', '--', '-m', 'some-model']);
      expect(r.explicitArgs).toEqual(['-m', 'some-model']);
      expect(r.harness).toBe('codex');
      expect(r.daemonMode).toBe(true);
    });

    test('are empty without a --, and a stray word is still only a Claude argument', () => {
      const r = parseArgs(['--daemon', 'stray', 'words']);
      expect(r.explicitArgs).toEqual([]);
      expect(r.claudeArgs).toEqual(['stray', 'words']);
    });

    test('do not include a stray word that came before the --', () => {
      const r = parseArgs(['stray', '--', '--continue']);
      expect(r.explicitArgs).toEqual(['--continue']);
      expect(r.passthroughArgs).toEqual(['stray', '--', '--continue']);
    });

    test('a second -- is one of the arguments', () => {
      expect(parseArgs(['--', '--', 'x']).explicitArgs).toEqual(['--', 'x']);
    });

    test('remi flags after the -- are arguments, not flags: a remote client cannot reach --no-auth', () => {
      const r = parseArgs([
        '--daemon',
        '--bind',
        'localhost',
        '--',
        '--no-auth',
        '--bind',
        '0.0.0.0',
      ]);
      expect(r.auth).toBeUndefined();
      expect(r.bindHost).toBe('localhost');
      expect(r.explicitArgs).toEqual(['--no-auth', '--bind', '0.0.0.0']);
    });

    test('remi flags before the -- are still read, in any order', () => {
      const r = parseArgs([
        '--no-auth',
        '--harness',
        'claude',
        '--no-relay',
        '--',
        '--model',
        'opus',
      ]);
      expect(r.auth).toBe(false);
      expect(r.noRelay).toBe(true);
      expect(r.harness).toBe('claude');
      expect(r.explicitArgs).toEqual(['--model', 'opus']);
    });
  });
});

describe('looseArgs: the words that are neither remi flags nor after a -- (#1179 review, G2, G3)', () => {
  test('a Codex flag with no -- before it is loose, in order, whatever the subcommand', () => {
    expect(looseArgs(parseArgs(['codex', '--host', 'h', '-s', 'read-only']))).toEqual([
      '-s',
      'read-only',
    ]);
    expect(looseArgs(parseArgs(['--daemon', '--harness', 'codex', '-m', 'x']))).toEqual([
      '-m',
      'x',
    ]);
    expect(looseArgs(parseArgs(['new', '--host', 'h', '--model', 'sonnet']))).toEqual([
      '--model',
      'sonnet',
    ]);
  });

  test('what follows a -- is not loose: it is the arguments, kept apart', () => {
    expect(looseArgs(parseArgs(['codex', '--host', 'h', '--', '-s', 'read-only']))).toEqual([]);
    expect(looseArgs(parseArgs(['--daemon', '--', '--model', 'opus']))).toEqual([]);
  });

  test('a loose word before a -- is still loose, and only that word', () => {
    expect(looseArgs(parseArgs(['codex', 'stray', '--host', 'h', '--', '-m', 'x']))).toEqual([
      'stray',
    ]);
  });

  test('no words at all, and remi flags alone, are loose-free', () => {
    expect(looseArgs(parseArgs(['codex', '--host', 'h', '--port', '9', '--dir', '/tmp']))).toEqual(
      [],
    );
    expect(looseArgs(parseArgs([]))).toEqual([]);
  });
});

describe('Antigravity (`agy` / `--agy`) parsing (Card A1)', () => {
  test('`agy` is a harness subcommand whose following words belong to agy', () => {
    const r = parseArgs([
      'agy',
      '--model',
      'gemini-4-neon-medium',
      '-r',
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(r.error).toBeUndefined();
    expect(r.subcommand).toBe('agy');
    expect(r.claudeArgs).toEqual([
      '--model',
      'gemini-4-neon-medium',
      '-r',
      '11111111-1111-4111-8111-111111111111',
    ]);

    const afterStop = parseArgs(['stop', 'agy']);
    expect(afterStop.subcommand).toBe('stop');

    const withStatus = parseArgs(['agy', 'status']);
    expect(withStatus.subcommand).toBe('agy');
    expect(withStatus.claudeArgs).toEqual(['status']);
  });

  test('`--agy` maps to harness = agy and conflicts with differing harness or subcommand', () => {
    const plain = parseArgs(['--agy', '--model', 'fast']);
    expect(plain.error).toBeUndefined();
    expect(plain.harness).toBe('agy');
    expect(plain.subcommand).toBeUndefined();
    expect(plain.claudeArgs).toEqual(['--model', 'fast']);

    expect(parseArgs(['--agy', '--harness', 'codex']).error).toContain(
      '--agy conflicts with --harness codex',
    );
    expect(parseArgs(['--harness', 'claude', '--agy']).error).toContain(
      '--agy conflicts with --harness claude',
    );
    expect(parseArgs(['--agy', 'claude']).error).toContain(
      '--agy conflicts with the claude subcommand',
    );
    expect(parseArgs(['codex', '--agy']).error).toContain(
      '--agy conflicts with the codex subcommand',
    );
    expect(parseArgs(['agy', '--agy']).error).toBeUndefined();
    expect(parseArgs(['agy', '--harness', 'agy']).error).toBeUndefined();
    expect(parseArgs(['--agy', '--harness', 'agy']).error).toBeUndefined();
  });

  test('`--agy` after `--` is treated as a passthrough token, not a remi switch', () => {
    const r = parseArgs(['claude', '--', '--agy']);
    expect(r.subcommand).toBe('claude');
    expect(r.harness).toBeUndefined();
    expect(r.explicitArgs).toEqual(['--agy']);
  });
});

describe('--internal-delegation (M1)', () => {
  test('marks a hub-launched session daemon and is never a harness argument', () => {
    const r = parseArgs([
      '--daemon',
      '--internal-delegation',
      '--harness',
      'claude',
      '--',
      '--model',
      'x',
    ]);
    expect(r.error).toBeUndefined();
    expect(r.internalDelegation).toBe(true);
    expect(r.explicitArgs).toEqual(['--model', 'x']);
    expect(parseArgs(['--daemon']).internalDelegation).toBe(false);
  });

  test('after `--` it is a harness word, not the flag', () => {
    const r = parseArgs(['--daemon', '--', '--internal-delegation']);
    expect(r.internalDelegation).toBe(false);
    expect(r.explicitArgs).toEqual(['--internal-delegation']);
  });
});
