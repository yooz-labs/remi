import * as fs from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import testWeights from './daemon-test-weights.json';
import {
  type SourceSnapshot,
  lineSummary,
  parseLineCoverage,
  serializeLineCoverage,
  sourceIdentity,
  unionLineCoverage,
} from './merge-bun-line-coverage';

const WORKERS = 12;
const TIMEOUT_MS = 12 * 60_000;
// Only source extensions Bun can instrument may enter the coverage snapshot.
const EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const TEST_SUFFIX = /(?:\.test|_test|\.spec|_spec)$/;
const weights: Record<string, number> = testWeights;

function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** Mirror the pinned Bun scanner, including untracked tests. */
export function discoverTests(root: string): string[] {
  const config = Bun.TOML.parse(fs.readFileSync(path.join(root, 'bunfig.toml'), 'utf8')) as {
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
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      const lower = item.name.toLowerCase();
      const excluded = lower.startsWith('.') || lower === 'node_modules';
      if (
        excluded &&
        (item.isDirectory() || (item.isSymbolicLink() && fs.statSync(file).isDirectory()))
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

function balanceTests(files: string[], workerCount: number): string[][] {
  files.sort((a, b) => (weights[b] ?? 1) - (weights[a] ?? 1) || compare(a, b));
  const balanced = Array.from({ length: workerCount }, () => ({
    files: [] as string[],
    seconds: 0,
  }));
  for (const file of files) {
    const lightest = balanced.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    lightest.files.push(file);
    lightest.seconds += weights[file] ?? 1;
  }
  return balanced.map((shard) => shard.files);
}

export function partitionTests(files: string[]): string[][] {
  const daemon: string[] = [];
  const sharedWeb: string[] = [];
  const remaining: string[] = [];
  for (const file of files) {
    if (file.startsWith('packages/daemon/')) daemon.push(file);
    else if (/^packages\/(shared|web)\//.test(file)) sharedWeb.push(file);
    else remaining.push(file);
  }
  const shards = [
    ...balanceTests(daemon, 7),
    ...balanceTests(sharedWeb, 2),
    ...balanceTests(remaining, 3),
  ];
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
  if (args.length === 1 && arg === '--aggregate') return 'aggregate';
  const match = /^--worker=(0|[1-9][0-9]*)$/.exec(arg);
  const worker = Number(match?.[1]);
  requireValue(
    args.length === 1 && worker < WORKERS,
    `Expected --worker=0..${WORKERS - 1} or --aggregate`,
  );
  return worker;
}

async function runWorker(root: string, workerIndex: number, files: string[]): Promise<void> {
  const output = path.join(root, 'coverage/test-lanes');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.mkdirSync(output);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'remi-ci-home-')));
  const started = performance.now();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let terminate: ((signal: NodeJS.Signals) => void) | undefined;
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
      // The tests' temporary folders, the throwaway home among them (#1998), go away with this one
      // also when the timeout kills them.
      env: { ...process.env, HOME: home, TMPDIR: home },
      detached: true,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    const deadline = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), TIMEOUT_MS);
    });
    const killGroup = () => {
      // A negative PID targets the detached group, including ordinary child subprocesses.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    let signalExitCode: number | undefined;
    terminate = (signal) => {
      signalExitCode ??= 128 + constants.signals[signal];
      process.exitCode = signalExitCode;
      killGroup();
    };
    process.on('SIGINT', terminate);
    process.on('SIGTERM', terminate);
    const result = await Promise.race([child.exited, deadline]);
    if (result === null) {
      killGroup();
      await child.exited;
    }
    const exitCode = signalExitCode ?? result ?? 124;
    const elapsedMs = performance.now() - started;
    const receipt = { workerIndex, files, exitCode, runtime: Bun.revision, elapsedMs };
    fs.writeFileSync(path.join(output, 'shard-result.json'), JSON.stringify(receipt, null, 2), {
      flag: 'wx',
    });
    requireValue(exitCode === 0, `Worker ${workerIndex} exited ${exitCode}`);
  } finally {
    if (terminate) {
      process.off('SIGINT', terminate);
      process.off('SIGTERM', terminate);
    }
    clearTimeout(timeout);
    fs.rmSync(home, { recursive: true, force: true });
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
  requireValue(!fs.existsSync(summary), 'Refusing existing threshold summary');
  const names = shards.map((_, index) => `worker-${index}`);
  requireValue(
    JSON.stringify(fs.readdirSync(input).sort(compare)) === JSON.stringify(names.toSorted(compare)),
    'Missing or unexpected test worker',
  );
  const reports = names.map((name, index) => {
    const directory = path.join(input, name);
    const result = JSON.parse(fs.readFileSync(path.join(directory, 'shard-result.json'), 'utf8'));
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
    const junit = path.join(directory, 'junit.xml');
    requireValue(fs.statSync(junit).size > 0, `Empty JUnit for ${name}`);
    return fs.readFileSync(path.join(directory, 'lcov.info'), 'utf8');
  });
  const sources = coverageSources(root, reports);
  const merged = unionLineCoverage(
    reports.map((report) => parseLineCoverage(report, root, sources)),
  );
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, 'lcov.info'), serializeLineCoverage(merged), { flag: 'wx' });
  const temporary = path.join(output, 'threshold-summary.txt');
  fs.writeFileSync(temporary, lineSummary(merged), { flag: 'wx' });
  try {
    fs.linkSync(temporary, summary);
  } finally {
    fs.unlinkSync(temporary);
  }
}

if (import.meta.main) {
  try {
    const command = parseWorkerArgs(process.argv.slice(2));
    const root = fs.realpathSync(process.cwd());
    const files = discoverTests(root);
    const shards = partitionTests(files);
    if (command === 'aggregate') aggregateWorkers(root, shards);
    else await runWorker(root, command, shards[command] as string[]);
  } catch (error) {
    console.error(error);
    process.exitCode ||= 1;
  }
}
