import { afterEach, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  discoverTests,
  parseWorkerArgs,
  partitionTests,
} from '../../../../scripts/ci/run-bun-test-batches';

const root = realpathSync(path.resolve(import.meta.dir, '../../../..'));
const runner = path.join(root, 'scripts/ci/run-bun-test-batches.ts');
const fixtures: string[] = [];

function fixture(): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'remi-ci-batches-')));
  fixtures.push(directory);
  for (const file of [
    'bunfig.toml',
    'packages/daemon/tests/debug/test-harness-marker.ts',
    'packages/daemon/tests/unset-remi-home.ts',
  ]) {
    const dest = path.join(directory, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(root, file), dest);
  }
  return directory;
}

function write(directory: string, file: string, text: string): void {
  const dest = path.join(directory, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, text);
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
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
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

test('the checkout partitions completely and deterministically into six nonempty shards', () => {
  const files = discoverTests(root);
  const shards = partitionTests(files);
  expect(shards).toHaveLength(6);
  expect(shards.every((shard) => shard.length > 0)).toBe(true);
  expect(shards.flat().sort()).toEqual([...files].sort());
  expect(new Set(shards.flat()).size).toBe(files.length);
  expect(partitionTests([...files].reverse())).toEqual(shards);
  expect(
    shards
      .slice(0, 4)
      .flat()
      .every((file) => file.startsWith('packages/daemon/')),
  ).toBe(true);
  expect(shards.slice(0, 4).flat()).toContain(
    'packages/daemon/tests/cli/remote-new-client.test.ts',
  );
  expect(shards[4]).toEqual(files.filter((file) => /^packages\/(shared|web)\//.test(file)));
  expect(shards[5]).toEqual(files.filter((file) => !/^packages\/(daemon|shared|web)\//.test(file)));
  expect(() => partitionTests([...files, files[0] as string])).toThrow('exactly once');
  expect(() => partitionTests(files.filter((file) => !shards[5]?.includes(file)))).toThrow(
    'nonempty',
  );
});

test('the largest timing weights place daemon files before new files with the default weight', () => {
  const slow = 'packages/daemon/tests/tunnel/browser-link-service.test.ts';
  const medium = 'packages/daemon/tests/integration/file-download-cli.test.ts';
  const fast = 'packages/daemon/tests/authority-nonblocking.test.ts';
  const added = 'packages/daemon/tests/new.test.ts';
  const secondNew = 'packages/daemon/tests/newer.test.ts';
  const shared = 'packages/shared/tests/shared.test.ts';
  const integration = 'tests/integration/other.test.ts';
  expect(partitionTests([added, shared, medium, fast, integration, slow, secondNew])).toEqual([
    [slow],
    [medium],
    [fast],
    [added, secondNew],
    [shared],
    [integration],
  ]);
});

test('CLI selection requires a known worker or aggregate', () => {
  for (const index of [0, 1, 2, 3, 4, 5])
    expect(parseWorkerArgs([`--worker=${index}`])).toBe(index);
  expect(parseWorkerArgs(['--aggregate'])).toBe('aggregate');
  for (const args of [[], ['--worker=6'], ['--worker=-1'], ['--worker=3', '--aggregate']])
    expect(() => parseWorkerArgs(args)).toThrow('Expected --worker=0..5 or --aggregate');
});

test('real Bun workers contribute both covered branches only through the complete aggregate', async () => {
  const directory = fixture();
  write(
    directory,
    'covered.ts',
    'export function first() {\n  return 10;\n}\nexport function second() {\n  return 20;\n}\n',
  );
  const daemon = 'packages/daemon';
  const directories = [daemon, daemon, daemon, daemon, 'packages/web', 'tests/integration'];
  for (const [index, folder] of directories.entries()) {
    const branch = index % 2 === 0 ? 'first' : 'second';
    write(
      directory,
      `${folder}/case-${index}.test.ts`,
      `import { expect, test } from 'bun:test';
import { ${branch} } from '../../covered.ts';
test('branch', () => expect(${branch}()).toBe(${branch === 'first' ? 10 : 20}));\n`,
    );
  }
  const summary = path.join(directory, 'test-output.txt');
  const shards = partitionTests(discoverTests(directory));
  const input = path.join(directory, 'coverage/test-workers');
  const lane = path.join(directory, 'coverage/test-lanes');
  mkdirSync(input, { recursive: true });
  for (const [index, files] of shards.entries()) {
    const result = await run(directory, runner, `--worker=${index}`);
    expect(result.output).toContain('0 fail');
    expect(result.code).toBe(0);
    expect(existsSync(summary)).toBe(false);
    expect(existsSync(path.join(lane, 'junit.xml'))).toBe(true);
    const receipt = JSON.parse(readFileSync(path.join(lane, 'shard-result.json'), 'utf8'));
    expect(receipt).toMatchObject({ workerIndex: index, files, exitCode: 0 });
    expect(receipt.runtime).toBe(Bun.revision);
    const lcov = readFileSync(path.join(lane, 'lcov.info'), 'utf8');
    expect(lcov).toMatch(/^DA:[14],0$/m);
    renameSync(lane, path.join(input, `worker-${index}`));
  }

  const last = path.join(input, 'worker-5');
  renameSync(last, lane);
  const missing = await run(directory, runner, '--aggregate');
  expect(missing.code).toBe(1);
  expect(missing.output).toContain('Missing or unexpected test worker');
  expect(existsSync(summary)).toBe(false);
  renameSync(lane, last);

  const receiptPath = path.join(last, 'shard-result.json');
  const original = readFileSync(receiptPath, 'utf8');
  for (const [change, error] of [
    [{ exitCode: 1 }, 'Invalid result for worker-5'],
    [{ runtime: 'other-revision' }, 'Invalid result for worker-5'],
    [{ files: shards[4] }, 'Test partition mismatch for worker-5'],
  ] as const) {
    writeFileSync(receiptPath, JSON.stringify({ ...JSON.parse(original), ...change }));
    const invalid = await run(directory, runner, '--aggregate');
    expect(invalid.code).toBe(1);
    expect(invalid.output).toContain(error);
    expect(existsSync(summary)).toBe(false);
  }
  writeFileSync(receiptPath, original);
  const result = await run(directory, runner, '--aggregate');
  expect(result.code).toBe(0);
  const merged = readFileSync(path.join(directory, 'coverage/test-aggregate/lcov.info'), 'utf8');
  expect(merged).toMatch(/DA:1,1\nDA:2,1\nDA:4,1\n/);
  expect(readFileSync(summary, 'utf8')).toBe('All files | N/A | 100.00 |\n');
}, 30_000);
