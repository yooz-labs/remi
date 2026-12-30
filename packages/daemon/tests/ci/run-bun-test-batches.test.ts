import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import testWeights from '../../../../scripts/ci/daemon-test-weights.json';
import {
  discoverTests,
  parseWorkerArgs,
  partitionTests,
} from '../../../../scripts/ci/run-bun-test-batches';

const root = fs.realpathSync(path.resolve(import.meta.dir, '../../../..'));
const runner = path.join(root, 'scripts/ci/run-bun-test-batches.ts');
const fixtures: string[] = [];
const folders = [
  ...Array.from({ length: 7 }, () => 'packages/daemon'),
  'packages/shared',
  'packages/web',
  ...Array.from({ length: 3 }, () => 'tests/integration'),
];
const workerFiles = folders.map((folder, index) => `${folder}/case-${index}.test.ts`);
const weights: Record<string, number> = testWeights;

function fixture(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'remi-ci-batches-')));
  fixtures.push(directory);
  for (const file of ['bunfig.toml', 'packages/daemon/tests/debug/test-harness-marker.ts']) {
    write(directory, file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  // The fixture's runs inherit this process's throwaway home (#1998), and the preload that makes
  // one would add its own lines to the coverage that these tests count.
  const config = fs.readFileSync(path.join(directory, 'bunfig.toml'), 'utf8');
  const homePreload = '  "./packages/daemon/tests/throwaway-home.ts",\n';
  expect(config).toContain(homePreload);
  write(directory, 'bunfig.toml', config.replace(homePreload, ''));
  return directory;
}

function write(directory: string, file: string, text: string): void {
  const dest = path.join(directory, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
}

async function run(cwd: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, '--no-env-file', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, output: stdout + stderr };
}

afterEach(() => {
  for (const directory of fixtures.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

test('discovery matches actual Bun headers across supported suffixes and extensions', async () => {
  const directory = fixture();
  const body =
    "import { expect, test } from 'bun:test'; test('entry', () => expect(true).toBe(true));";
  for (const suffix of ['.test', '_test', '.spec', '_spec']) {
    for (const extension of ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'])
      write(directory, `nested/case${suffix}.${extension}`, body);
  }
  write(directory, '.hidden.test.ts', body);
  for (const file of ['.hidden/no.test.ts', 'node_modules/no.test.ts', 'nested/.hidden/no.test.ts'])
    write(directory, file, "throw new Error('Excluded test ran');");
  write(directory, 'ordinary.ts', "throw new Error('Non-test ran');");
  const result = await run(directory, 'test');
  expect(result.code).toBe(0);
  const headers = result.output.matchAll(/^(?:::group::)?([^:\r\n][^\r\n]*):$/gm);
  expect(Array.from(headers, (row) => row[1]).sort()).toEqual(discoverTests(directory).sort());
  write(directory, 'bunfig.toml', '[test]\nroot = "nested"\n');
  expect(() => discoverTests(directory)).toThrow('Unsupported Bun discovery/coverage settings');
});

test('the checkout partitions completely and deterministically into twelve nonempty shards', () => {
  const files = discoverTests(root);
  const shards = partitionTests(files);
  expect(shards).toHaveLength(12);
  expect(shards.every((shard) => shard.length > 0)).toBe(true);
  expect(shards.flat().sort()).toEqual([...files].sort());
  expect(new Set(shards.flat()).size).toBe(files.length);
  expect(partitionTests([...files].reverse())).toEqual(shards);
  const daemon = shards.slice(0, 7).flat();
  expect(daemon.every((file) => file.startsWith('packages/daemon/'))).toBe(true);
  expect(daemon).toContain('packages/daemon/tests/cli/remote-new-client.test.ts');
  const sharedWeb = files.filter((file) => /^packages\/(shared|web)\//.test(file));
  expect(shards.slice(7, 9).flat().sort()).toEqual([...sharedWeb].sort());
  expect(shards.slice(9).flat().sort()).toEqual(
    files.filter((file) => !/^packages\/(daemon|shared|web)\//.test(file)).sort(),
  );
  expect(() => partitionTests([...files, files[0] as string])).toThrow('exactly once');
  expect(() => partitionTests(files.filter((file) => !sharedWeb.includes(file)))).toThrow(
    'nonempty',
  );
});

test('timing weights balance all shard groups and separate slow suites', () => {
  const shards = partitionTests(discoverTests(root));
  const sharedWeb = shards.slice(7, 9);
  const remaining = shards.slice(9);
  for (const group of [shards.slice(0, 7), sharedWeb, remaining]) {
    const totals = group.map((shard) => shard.reduce((sum, file) => sum + (weights[file] ?? 1), 0));
    expect(Math.max(...totals)).toBeLessThan(Math.min(...totals) * 1.1);
  }
  const unifiedComposer = sharedWeb.find((shard) =>
    shard.includes('packages/web/tests/integration/unified-composer.test.ts'),
  );
  expect(unifiedComposer).toBeDefined();
  expect(unifiedComposer).not.toContain('packages/web/tests/relay-client-outcomes.test.ts');
  const terminalRelay = remaining.find((shard) =>
    shard.includes('tests/integration/terminal-relay-view.test.ts'),
  );
  expect(terminalRelay).toBeDefined();
  expect(terminalRelay).not.toContain('packages/signaling/tests/e2e/hibernation.e2e.test.ts');
  expect(terminalRelay).not.toContain('packages/signaling/tests/e2e/push.e2e.test.ts');
});

test('CLI selection requires a known worker or aggregate', () => {
  for (let index = 0; index < 12; index++)
    expect(parseWorkerArgs([`--worker=${index}`])).toBe(index);
  expect(parseWorkerArgs(['--aggregate'])).toBe('aggregate');
  for (const args of [
    [],
    ['--worker=12'],
    ['--worker=-1'],
    ['--worker=01'],
    ['--worker=1.0'],
    ['--worker=3', '--aggregate'],
  ])
    expect(() => parseWorkerArgs(args)).toThrow('Expected --worker=0..11 or --aggregate');
});

test('a real failing Bun worker writes a failed receipt and no threshold summary', async () => {
  const directory = fixture();
  const failing =
    "import { expect, test } from 'bun:test'; test('fixture', () => expect(1).toBe(0));";
  for (const file of workerFiles) write(directory, file, failing);
  const result = await run(directory, runner, '--worker=8');
  expect(result.code).toBeGreaterThan(0);
  expect(result.output).toContain('1 fail');
  const receiptPath = path.join(directory, 'coverage/test-lanes/shard-result.json');
  expect(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).exitCode).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(directory, 'test-output.txt'))).toBe(false);
});

test('real Bun workers contribute both covered branches only through the complete aggregate', async () => {
  const directory = fixture();
  write(
    directory,
    'covered.ts',
    'export function first() {\n  return 10;\n}\nexport function second() {\n  return 20;\n}\n',
  );
  for (const [index, file] of workerFiles.entries()) {
    const branch = index % 2 === 0 ? 'first' : 'second';
    write(
      directory,
      file,
      `import { expect, test } from 'bun:test';
import { ${branch} } from '../../covered.ts';
test('branch', () => expect(${branch}()).toBe(${branch === 'first' ? 10 : 20}));\n`,
    );
  }
  const summary = path.join(directory, 'test-output.txt');
  const shards = partitionTests(discoverTests(directory));
  const input = path.join(directory, 'coverage/test-workers');
  const lane = path.join(directory, 'coverage/test-lanes');
  fs.mkdirSync(input, { recursive: true });
  for (const [index, files] of shards.entries()) {
    const result = await run(directory, runner, `--worker=${index}`);
    expect(result.output).toContain('0 fail');
    expect(result.code).toBe(0);
    expect(fs.existsSync(summary)).toBe(false);
    expect(fs.existsSync(path.join(lane, 'junit.xml'))).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(path.join(lane, 'shard-result.json'), 'utf8'));
    expect(receipt).toMatchObject({ workerIndex: index, files, exitCode: 0 });
    expect(receipt.runtime).toBe(Bun.revision);
    const lcov = fs.readFileSync(path.join(lane, 'lcov.info'), 'utf8');
    expect(lcov).toMatch(/^DA:[14],0$/m);
    fs.renameSync(lane, path.join(input, `worker-${index}`));
  }

  const last = path.join(input, 'worker-11');
  fs.renameSync(last, lane);
  const missing = await run(directory, runner, '--aggregate');
  expect(missing.code).toBe(1);
  expect(missing.output).toContain('Missing or unexpected test worker');
  expect(fs.existsSync(summary)).toBe(false);
  fs.renameSync(lane, last);

  const receiptPath = path.join(last, 'shard-result.json');
  const original = fs.readFileSync(receiptPath, 'utf8');
  for (const [change, error] of [
    [{ exitCode: 1 }, 'Invalid result for worker-11'],
    [{ runtime: 'other-revision' }, 'Invalid result for worker-11'],
    [{ files: shards[10] }, 'Test partition mismatch for worker-11'],
  ] as const) {
    fs.writeFileSync(receiptPath, JSON.stringify({ ...JSON.parse(original), ...change }));
    const invalid = await run(directory, runner, '--aggregate');
    expect(invalid.code).toBe(1);
    expect(invalid.output).toContain(error);
    expect(fs.existsSync(summary)).toBe(false);
  }
  fs.writeFileSync(receiptPath, original);
  const result = await run(directory, runner, '--aggregate');
  expect(result.code).toBe(0);
  const merged = fs.readFileSync(path.join(directory, 'coverage/test-aggregate/lcov.info'), 'utf8');
  expect(merged).toMatch(/DA:1,1\nDA:2,1\nDA:4,1\n/);
  expect(fs.readFileSync(summary, 'utf8')).toBe('All files | N/A | 100.00 |\n');
}, 30_000);
