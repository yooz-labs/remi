import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createIdentity } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { runKeyScope } from '../../src/cli/authorize.ts';
import { isKeysSubcommand, runKeysCommand } from '../../src/cli/cmd-keys.ts';

describe('isKeysSubcommand', () => {
  test('returns true for every supported key subcommand', () => {
    expect(isKeysSubcommand('keygen')).toBe(true);
    expect(isKeysSubcommand('export-key')).toBe(true);
    expect(isKeysSubcommand('import-key')).toBe(true);
    expect(isKeysSubcommand('authorize')).toBe(true);
    expect(isKeysSubcommand('keys')).toBe(true);
  });

  test('returns false for unrelated subcommands', () => {
    expect(isKeysSubcommand('attach')).toBe(false);
    expect(isKeysSubcommand('kill')).toBe(false);
    expect(isKeysSubcommand('config')).toBe(false);
    expect(isKeysSubcommand('ls')).toBe(false);
  });

  test('returns false for non-string inputs', () => {
    expect(isKeysSubcommand(undefined)).toBe(false);
    expect(isKeysSubcommand(null)).toBe(false);
    expect(isKeysSubcommand(42)).toBe(false);
    expect(isKeysSubcommand({})).toBe(false);
    expect(isKeysSubcommand([])).toBe(false);
  });

  test('is case-sensitive', () => {
    expect(isKeysSubcommand('Keygen')).toBe(false);
    expect(isKeysSubcommand('KEYGEN')).toBe(false);
    expect(isKeysSubcommand('Export-Key')).toBe(false);
  });

  test('narrows the type for the caller', () => {
    const x: unknown = 'keygen';
    if (isKeysSubcommand(x)) {
      // TS should accept x as KeysSubcommand here
      const sub: 'keygen' | 'export-key' | 'import-key' | 'authorize' | 'keys' = x;
      expect(sub).toBe('keygen');
    } else {
      expect.unreachable();
    }
  });
});

/** Run with console output captured, so a refusal's text can be checked without printing it. */
async function captured<T>(run: () => T | Promise<T>): Promise<{ result: T; text: string }> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    return { result: await run(), text: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe('remi keys grant|revoke <fingerprint> settings (#1805)', () => {
  test('anything but an exact fingerprint and the settings scope is a usage error, before any store is read', async () => {
    for (const args of [
      ['grant'],
      ['grant', '0123456789abcdef'],
      ['grant', '0123456789ABCDEF', 'settings'],
      ['grant', '0123456789abcde', 'settings'],
      ['grant', '0123456789abcdef', 'everything'],
      ['allow', '0123456789abcdef', 'settings'],
      ['grant', '0123456789abcdef', 'settings', 'extra'],
    ]) {
      const { result, text } = await captured(() =>
        runKeysCommand('keys', { subcommandArgs: args }),
      );
      expect(result, args.join(' ')).toBe(2);
      expect(text).toContain('remi keys grant <exact-fingerprint> settings');
    }
  });

  test('grant, repeat, revoke and an unknown key, on a real key store', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-keys-scope-'));
    try {
      const identity = await createIdentity();
      const store = new IdentityStore(directory);
      await store.addAuthorizedKey(identity.publicKey, 'synthetic phone');
      const fp = identity.fingerprint;
      const grant = await captured(() => runKeyScope('grant', fp, directory));
      expect(grant.result).toBe(0);
      expect(grant.text).toContain(`Granted settings to ${fp}`);
      expect(store.hasSettingsGrant(fp)).toBe(true);
      expect((await captured(() => runKeyScope('grant', fp, directory))).text).toContain(
        'already holds settings',
      );
      const revoke = await captured(() => runKeyScope('revoke', fp, directory));
      expect(revoke.result).toBe(0);
      expect(store.hasSettingsGrant(fp)).toBe(false);
      const unknown = await captured(() => runKeyScope('grant', '0123456789abcdef', directory));
      expect(unknown.result).toBe(1);
      expect(unknown.text).toContain('No authorized key with exact fingerprint 0123456789abcdef');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
