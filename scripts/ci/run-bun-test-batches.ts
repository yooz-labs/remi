import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import daemonWeights from './daemon-test-weights.json';
import {
  type SourceSnapshot,
  lineSummary,
  parseLineCoverage,
  serializeLineCoverage,
  sourceIdentity,
  unionLineCoverage,
} from './merge-bun-line-coverage';

const WORKERS = 6;
const TIMEOUT_MS = 12 * 60_000;
// Only source extensions Bun can instrument may enter the coverage snapshot.
const EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TEST_SUFFIX = /(?:\.test|_test|\.spec|_spec)$/;
const weights: Record<string, number> = daemonWeights;

function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** Mirror the pinned Bun scanner, including untracked tests. */
export function discoverTests(root: string): string[] {
  const config = Bun.TOML.parse(readFileSync(path.join(root, 'bunfig.toml'), 'utf8')) as {
    test?: Record<string, unknown>;
  };
  requireValue(
    Object.keys(config).every((key) => key === 'test') &&
      config.test &&
      Object.keys(config.test).every((key) => key === 'preload'),
    'Unsupported Bun discovery/coverage settings',
  );
  const files: string[] = [];
  function walk(directory: string): void {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      const lower = item.name.toLowerCase();
      const excluded = lower.startsWith('.') || lower === 'node_modules';
      if (
        excluded &&
        (item.isDirectory() || (item.isSymbolicLink() && statSync(file).isDirectory()))
      )
        continue;
      requireValue(!item.isSymbolicLink(), 'Undeclared source symlink during discovery');
      if (item.isDirectory()) walk(file);
      else {
        requireValue(item.isFile(), 'Nonregular discovery input');
        const extension = path.extname(lower);
        if (EXTENSIONS.has(extension) && TEST_SUFFIX.test(lower.slice(0, -extension.length)))
          files.push(path.relative(root, file));
      }
    }
  }
  walk(root);
  return files.sort(compare);
}

export function partitionTests(files: string[]): string[][] {
  const daemon = files.filter((file) => file.startsWith('packages/daemon/'));
  daemon.sort((a, b) => (weights[b] ?? 1) - (weights[a] ?? 1) || compare(a, b));
  const balanced = Array.from({ length: 4 }, () => ({ files: [] as string[], seconds: 0 }));
  for (const file of daemon) {
    const lightest = balanced.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    lightest.files.push(file);
    lightest.seconds += weights[file] ?? 1;
  }
  const sharedWeb: string[] = [];
  const remaining: string[] = [];
  for (const file of files) {
    if (file.startsWith('packages/daemon/')) continue;
    const shard = /^packages\/(shared|web)\//.test(file) ? sharedWeb : remaining;
    shard.push(file);
  }
  const shards = [...balanced.map((shard) => shard.files), sharedWeb, remaining];
  const flat = shards.flat();
  const assigned = new Set(flat);
  requireValue(
    shards.length === WORKERS &&
      shards.every((shard) => shard.length > 0) &&
      flat.length === files.length &&
      assigned.size === files.length &&
      files.every((file) => assigned.has(file)),
    'Test shards must be nonempty and cover every discovered file exactly once',
  );
  return shards.map((shard) => shard.sort(compare));
}

export function parseWorkerArgs(args: string[]): number | 'aggregate' {
  const arg = args[0] ?? '';
  requireValue(
    args.length === 1 && (arg === '--aggregate' || /^--worker=[0-5]$/.test(arg)),
    'Expected --worker=0..5 or --aggregate',
  );
  return arg === '--aggregate' ? 'aggregate' : Number(arg.slice('--worker='.length));
}

async function runWorker(root: string, workerIndex: number, files: string[]): Promise<void> {
  const output = path.join(root, 'coverage/test-lanes');
  mkdirSync(path.dirname(output), { recursive: true });
  mkdirSync(output);
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'remi-ci-home-')));
  const started = performance.now();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const argv = [
      process.execPath,
      '--no-env-file',
      'test',
      ...files.map((file) => `./${file}`),
      '--coverage',
      '--coverage-reporter=lcov',
      '--coverage-dir',
      output,
      '--reporter=junit',
      `--reporter-outfile=${path.join(output, 'junit.xml')}`,
    ];
    const child = Bun.spawn(argv, {
      cwd: root,
      env: { ...process.env, HOME: home },
      detached: true,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    const deadline = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), TIMEOUT_MS);
    });
    const result = await Promise.race([child.exited, deadline]);
    if (result === null) {
      // A negative PID targets the detached group, including ordinary child subprocesses.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await child.exited;
    }
    const exitCode = result ?? 124;
    const receipt = {
      workerIndex,
      files,
      exitCode,
      runtime: Bun.revision,
      elapsedMs: performance.now() - started,
    };
    writeFileSync(path.join(output, 'shard-result.json'), JSON.stringify(receipt, null, 2), {
      flag: 'wx',
    });
    requireValue(exitCode === 0, `Worker ${workerIndex} exited ${exitCode}`);
  } finally {
    clearTimeout(timeout);
    rmSync(home, { recursive: true, force: true });
  }
}

function coverageSources(root: string, reports: string[]): SourceSnapshot {
  const names = new Set<string>();
  for (const report of reports) {
    for (const [line] of report.matchAll(/^SF:.+$/gm)) names.add(line.slice(3));
  }
  return Object.fromEntries(
    [...names].map((name) => {
      requireValue(
        !path.isAbsolute(name) &&
          !name.includes('\\') &&
          EXTENSIONS.has(path.extname(name)) &&
          name.split('/').every((part) => part && !part.startsWith('.')),
        'Unsafe LCOV source path',
      );
      return [name, sourceIdentity(path.join(root, name))];
    }),
  );
}

function aggregateWorkers(root: string, shards: string[][]): void {
  const input = path.join(root, 'coverage/test-workers');
  const output = path.join(root, 'coverage/test-aggregate');
  const summary = path.join(root, 'test-output.txt');
  requireValue(!existsSync(summary), 'Refusing existing threshold summary');
  const names = shards.map((_, index) => `worker-${index}`);
  requireValue(
    JSON.stringify(readdirSync(input).sort(compare)) === JSON.stringify(names),
    'Missing or unexpected test worker',
  );
  const reports = names.map((name, index) => {
    const directory = path.join(input, name);
    const result = JSON.parse(readFileSync(path.join(directory, 'shard-result.json'), 'utf8'));
    requireValue(
      result.workerIndex === index &&
        result.exitCode === 0 &&
        result.runtime === Bun.revision &&
        Number.isFinite(result.elapsedMs) &&
        result.elapsedMs >= 0,
      `Invalid result for ${name}`,
    );
    requireValue(
      JSON.stringify(result.files) === JSON.stringify(shards[index]),
      `Test partition mismatch for ${name}`,
    );
    requireValue(statSync(path.join(directory, 'junit.xml')).size > 0, `Empty JUnit for ${name}`);
    return readFileSync(path.join(directory, 'lcov.info'), 'utf8');
  });
  const sources = coverageSources(root, reports);
  const merged = unionLineCoverage(
    reports.map((report) => parseLineCoverage(report, root, sources)),
  );
  mkdirSync(output);
  writeFileSync(path.join(output, 'lcov.info'), serializeLineCoverage(merged), { flag: 'wx' });
  const temporary = path.join(output, 'threshold-summary.txt');
  writeFileSync(temporary, lineSummary(merged), { flag: 'wx' });
  try {
    linkSync(temporary, summary);
  } finally {
    unlinkSync(temporary);
  }
}

if (import.meta.main) {
  try {
    const command = parseWorkerArgs(process.argv.slice(2));
    const root = realpathSync(process.cwd());
    const files = discoverTests(root);
    const shards = partitionTests(files);
    if (command === 'aggregate') aggregateWorkers(root, shards);
    else await runWorker(root, command, shards[command] as string[]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
