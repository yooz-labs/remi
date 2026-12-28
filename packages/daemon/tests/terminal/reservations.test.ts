import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TerminalReservations } from '../../src/terminal/reservations.ts';
import { runTerminalBudgetMigrationProof } from '../helpers/terminal-budget-migration-proof';
import {
  runCrashedTerminalLockProof,
  runTerminalReservationProof,
} from '../helpers/terminal-reservations-proof';

function withDeviceDrift(
  run: (home: string, directory: string, ledger: string, model?: string) => void,
  reserveLive = false,
): void {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'remi-terminal-reboot-')));
  try {
    const directory = join(home, 'terminal-view');
    const marker = join(home, '.terminal-view-namespace');
    const ledger = join(directory, 'reservations.json');
    const original = TerminalReservations.open(home);
    const model = reserveLive ? original.reserveModel(randomUUID()) : undefined;
    const { dev, ino } = fs.lstatSync(directory, { bigint: true });
    // Use the reported pre-reboot device and the real fixture inode. If the
    // current volume already has that device number, use the other reported ID.
    const oldDev = dev === 16777231n ? 16777233n : 16777231n;
    const namespace = `${oldDev}:${ino}`;
    fs.writeFileSync(marker, `${namespace}\n`);
    const value = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    fs.writeFileSync(ledger, JSON.stringify({ ...value, namespace }));
    expect(() => original.owns(model ?? 'unused')).toThrow('terminal reservation unavailable');
    run(home, directory, ledger, model);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== 'darwin').each([false, true])(
  'recovers an APFS device renumber on open (live charge: %s)',
  (reserveLive) => {
    withDeviceDrift((home, _directory, ledger, model) => {
      const before = fs.readFileSync(ledger, 'utf8');
      const reopened = TerminalReservations.open(home);
      expect(fs.readFileSync(ledger, 'utf8')).toBe(before);

      const newModel = reopened.reserveModel(randomUUID());
      expect(reopened.owns(newModel)).toBe(true);
      expect(reopened.release(newModel)).toBe(true);
      expect(
        JSON.parse(fs.readFileSync(ledger, 'utf8')).records.map((row: { id: string }) => row.id),
      ).toEqual(model ? [model] : []);
    }, reserveLive);
  },
);

test
  .skipIf(process.platform !== 'darwin')
  .each([
    'inode swap',
    'directory symlink',
    'wrong directory mode',
    'ledger mismatch',
    'legacy ledger',
  ] as const)('device drift refuses %s', (change) => {
  withDeviceDrift((home, directory, ledger) => {
    if (change === 'inode swap' || change === 'directory symlink') {
      const original = join(home, 'old-terminal-view');
      fs.renameSync(directory, original);
      if (change === 'inode swap') {
        fs.mkdirSync(directory, { mode: 0o700 });
        fs.copyFileSync(join(original, 'reservations.json'), ledger);
      } else {
        fs.symlinkSync(original, directory);
      }
    } else if (change === 'wrong directory mode') {
      fs.chmodSync(directory, 0o755);
    } else {
      const value = JSON.parse(fs.readFileSync(ledger, 'utf8'));
      const invalid =
        change === 'legacy ledger'
          ? { version: 1, namespace: value.namespace, records: [] }
          : { ...value, namespace: '0:0' };
      fs.writeFileSync(ledger, JSON.stringify(invalid));
    }
    expect(() => TerminalReservations.open(home)).toThrow('terminal reservation unavailable');
  });
});

test.skipIf(process.platform === 'darwin')('device drift refuses recovery outside macOS', () => {
  withDeviceDrift((home) => {
    expect(() => TerminalReservations.open(home)).toThrow('terminal reservation unavailable');
  });
});

test('actual terminal reservations: files, quotas, process ownership and corruption', async () => {
  const groups = await runTerminalReservationProof([
    process.execPath,
    '--no-env-file',
    resolve(import.meta.dir, '../helpers/terminal-reservations-child.ts'),
  ]);
  expect(groups.length).toBe(29);
}, 30000);

test('actual killed terminal lock owner stays blocked until explicit repair', async () => {
  expect(
    await runCrashedTerminalLockProof([
      process.execPath,
      '--no-env-file',
      resolve(import.meta.dir, '../helpers/terminal-reservations-child.ts'),
    ]),
  ).toBe('real crashed owner requires explicit lock repair');
}, 40000);

test('the actual legacy reservation fixture preserves its published source', () => {
  const fixture = resolve(import.meta.dir, '../fixtures/terminal-reservations-v1.ts');
  const receipt = JSON.parse(fs.readFileSync(fixture.replace(/\.ts$/u, '.json'), 'utf8'));
  const archived = fs
    .readFileSync(fixture, 'utf8')
    .split('\n')
    .slice(1)
    .join('\n')
    .replaceAll("'../../src/storage/", "'../storage/");
  expect(createHash('sha256').update(archived).digest('hex')).toBe(receipt.sha256);
});

test('actual old and current terminal budget writers preserve mixed-policy ownership', async () => {
  const groups = await runTerminalBudgetMigrationProof([
    process.execPath,
    '--no-env-file',
    resolve(import.meta.dir, '../helpers/terminal-reservations-child.ts'),
  ]);
  expect(groups.length).toBe(5);
}, 30000);
