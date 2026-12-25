import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readUsageFile,
  usageKey,
  withUsageDirectory,
  writeUsageFile,
} from '../../src/profiles/usage-key.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import { NO_AGENT_STATE } from '../helpers/no-agent-state.ts';

const directories: string[] = [];
function scratch(): string {
  const result = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-store-')));
  directories.push(result);
  return result;
}
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('profile usage transactions', () => {
  test('never-observed accounts are unknown, and sources remain independent', () => {
    const home = scratch();
    const store = new UsageStore(home);
    expect(store.read('work')).toEqual({ claudeGeneration: 0, codexGeneration: 0 });
    expect(store.readForProfile('work', {}).claude).toEqual({
      billing: 'unknown',
      availability: 'unknown',
    });
    expect(store.readForProfile('work', { claude: 'other' }).claude).toEqual({
      billing: 'unknown',
      availability: 'not_reported',
    });
    expect(store.compareCodex('work', 'home')).toBeUndefined();
    store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 0, capturedAt: 1 } });
    store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 0, capturedAt: 9 } });
    expect(store.read('work').claude?.fiveHour?.capturedAt).toBe(1);
    const snapshotFile = path.join(home, 'profile-usage', 'snapshots', 'work.json');
    const inode = fs.statSync(snapshotFile).ino;
    store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 0, capturedAt: 9 } });
    expect(fs.statSync(snapshotFile).ino).toBe(inode);
    store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 50, capturedAt: 5 } });
    expect(store.read('work').claude?.fiveHour).toEqual({ usedPercentage: 0, capturedAt: 1 });
    expect(store.readForProfile('work', { claude: 'api_key' }).claude).toEqual({
      billing: 'per_request',
      availability: 'not_applicable',
      changedAt: expect.any(Number),
    });
    expect(
      store.mergeCodexRead('work', 0, 5, 'a'.repeat(64), {
        primary: { usedPercent: { value: 5, observedAt: 5 } },
      }),
    ).toBe(0);
    store.mergeCodexRead('home', 0, 5, 'a'.repeat(64), {});
    expect(store.compareCodex('work', 'home')).toBe(true);
    store.invalidateClaude('work', 10);
    expect(store.read('work').claude).toBeUndefined();
    expect(store.read('work').codex?.primary?.usedPercent?.value).toBe(5);
    expect(store.mergeClaude('work', 0, { fiveHour: { usedPercentage: 4, capturedAt: 11 } })).toBe(
      false,
    );
  });

  test('older fields cannot replace newer ones and account invalidation fences siblings', () => {
    const home = scratch();
    const first = new UsageStore(home);
    const sibling = new UsageStore(home);
    first.mergeCodexRead('work', 0, 10, 'a'.repeat(64), {
      primary: { usedPercent: { value: 20, observedAt: 10 } },
    });
    sibling.mergeCodexUpdate('work', 0, {
      primary: { usedPercent: { value: 25, observedAt: 12 } },
    });
    first.mergeCodexRead('work', 0, 11, 'a'.repeat(64), {
      primary: {
        usedPercent: { value: 21, observedAt: 11 },
        resetsAt: { value: 100, observedAt: 11 },
      },
    });
    expect(first.read('work').codex?.primary).toEqual({
      usedPercent: { value: 25, observedAt: 12 },
      resetsAt: { value: 100, observedAt: 11 },
    });
    expect(sibling.invalidateCodex('work')).toBe(1);
    expect(first.mergeCodexRead('work', 0, 13, 'a'.repeat(64), {})).toBeUndefined();
    expect(first.mergeCodexUpdate('work', 0, {})).toBe(false);
    expect(first.read('work').codex).toBeUndefined();
  });

  test('a later reset alone drops the percentage of the period before', () => {
    const store = new UsageStore(scratch());
    const read = () => store.read('work').codex?.primary;
    store.mergeCodexRead('work', 0, 10, 'a'.repeat(64), {
      primary: {
        usedPercent: { value: 96, observedAt: 10 },
        resetsAt: { value: 100, observedAt: 10 },
      },
    });
    store.mergeCodexUpdate('work', 0, { primary: { resetsAt: { value: 100, observedAt: 11 } } });
    expect(read()?.usedPercent?.value).toBe(96);
    store.mergeCodexUpdate('work', 0, { primary: { resetsAt: { value: 200, observedAt: 12 } } });
    expect(read()).toEqual({ resetsAt: { value: 200, observedAt: 12 } });
    // A read that began before the reset ends after it.
    store.mergeCodexRead('work', 0, 11, 'a'.repeat(64), {
      primary: {
        usedPercent: { value: 96, observedAt: 11 },
        resetsAt: { value: 100, observedAt: 11 },
      },
    });
    expect(read()).toEqual({ resetsAt: { value: 200, observedAt: 12 } });
    store.mergeCodexUpdate('work', 0, {
      primary: {
        usedPercent: { value: 3, observedAt: 13 },
        resetsAt: { value: 300, observedAt: 13 },
      },
    });
    expect(read()?.usedPercent?.value).toBe(3);
  });

  test('two processes merge independent fields without lost writes', async () => {
    const home = scratch();
    const store = new UsageStore(home);
    store.mergeCodexRead('work', 0, 1, 'a'.repeat(64), {});
    const modulePath = path.resolve(import.meta.dir, '../../src/profiles/usage-store.ts');
    const code = `import {UsageStore} from ${JSON.stringify(modulePath)}; const s=new UsageStore(process.argv[1]); const k=process.argv[2]; for(let i=2;i<32;i++) s.mergeCodexUpdate('work',0,{primary:{[k]:{value:i,observedAt:i}}});`;
    const children = ['usedPercent', 'resetsAt'].map((field) =>
      Bun.spawn([process.execPath, '-e', code, home, field], {
        env: {
          ...NO_AGENT_STATE,
          HOME: home,
          PATH: '/opt/homebrew/bin:/usr/bin:/bin',
          TMPDIR: os.tmpdir(),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    for (const child of children) expect(await child.exited).toBe(0);
    expect(store.read('work').codex?.primary).toEqual({
      usedPercent: { value: 31, observedAt: 31 },
      resetsAt: { value: 31, observedAt: 31 },
    });
    const invalidate = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import {UsageStore} from ${JSON.stringify(modulePath)}; const s=new UsageStore(process.argv[1]); process.stdout.write(String(s.invalidateCodex('work')));`,
        home,
      ],
      {
        env: {
          ...NO_AGENT_STATE,
          HOME: home,
          PATH: '/opt/homebrew/bin:/usr/bin:/bin',
          TMPDIR: os.tmpdir(),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const generation = await new Response(invalidate.stdout).text();
    expect(await invalidate.exited).toBe(0);
    expect(generation).toBe('1');
    expect(
      store.mergeCodexUpdate('work', 0, {
        primary: { usedPercent: { value: 99, observedAt: 40 } },
      }),
    ).toBe(false);
    expect(store.read('work').codex).toBeUndefined();
  });

  test('pins the directory through replacement and refuses malformed or linked snapshots', () => {
    const home = scratch();
    const store = new UsageStore(home);
    const snapshots = path.join(home, 'profile-usage', 'snapshots');
    const moved = path.join(home, 'profile-usage', 'moved');
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'work.json'), 'sentinel');
    withUsageDirectory(home, ['profile-usage', 'snapshots'], (dir) => {
      fs.renameSync(snapshots, moved);
      fs.symlinkSync(outside, snapshots);
      writeUsageFile(dir, 'work.json', Buffer.from('owned'));
      expect(readUsageFile(dir, 'work.json', 100)?.toString()).toBe('owned');
      expect(fs.readFileSync(path.join(outside, 'work.json'), 'utf8')).toBe('sentinel');
      expect(() => store.read('work')).toThrow();
      fs.unlinkSync(snapshots);
      fs.renameSync(moved, snapshots);
    });
    expect(() => store.read('work')).toThrow();
    fs.unlinkSync(path.join(snapshots, 'work.json'));
    fs.symlinkSync(path.join(outside, 'work.json'), path.join(snapshots, 'work.json'));
    expect(() => store.read('work')).toThrow();
    expect(fs.readFileSync(path.join(outside, 'work.json'), 'utf8')).toBe('sentinel');
    // The link must be rejected even when its target is a valid private snapshot.
    fs.writeFileSync(
      path.join(outside, 'work.json'),
      JSON.stringify({ version: 1, claudeGeneration: 0, claudeCutoff: 0, codexGeneration: 0 }),
      { mode: 0o600 },
    );
    fs.chmodSync(path.join(outside, 'work.json'), 0o600);
    expect(() => store.read('work')).toThrow();
  });

  test('session commits stay under their originally pinned profile-usage root', () => {
    const home = scratch();
    const original = new UsageStore(home);
    const root = path.join(home, 'profile-usage');
    const moved = path.join(home, 'old-profile-usage');
    withUsageDirectory(home, ['profile-usage'], (fd) => {
      fs.renameSync(root, moved);
      const replacement = new UsageStore(home);
      expect(() => original.read('work')).toThrow();
      expect(() => usageKey(home, original.rootIdentity())).toThrow();
      expect(fs.existsSync(path.join(root, 'account-key'))).toBe(false);
      expect(
        original.mergeClaude('work', 0, { fiveHour: { usedPercentage: 25, capturedAt: 1 } }, fd),
      ).toBe(true);
      expect(replacement.read('work').claude).toBeUndefined();
      const oldSnapshot = JSON.parse(
        fs.readFileSync(path.join(moved, 'snapshots', 'work.json'), 'utf8'),
      );
      expect(oldSnapshot.claude.fiveHour.usedPercentage).toBe(25);
    });
  });
});
