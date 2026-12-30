import { expect, test } from 'bun:test';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repoRoot = join(import.meta.dir, '../../..');
const platforms = [
  ['darwin-arm64', '/bin/bash'],
  ['linux-arm64', '/usr/bin/env'],
  ['linux-x64', '/usr/bin/true'],
] as const;
const releaseFiles = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES'];

interface ReleaseStep {
  name: string;
  run?: string;
  with?: { files: string };
}

function run(command: string[], cwd: string): string {
  const result = Bun.spawnSync(command, { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`${command[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

test('release tarballs ship the expected files and the formula hashes each download', async () => {
  const workflow = Bun.YAML.parse(
    await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8'),
  ) as {
    jobs: {
      release: { steps: ReleaseStep[] };
      'update-homebrew': { needs: string[] };
    };
  };
  expect(workflow.jobs['update-homebrew'].needs).toEqual(['release']);
  const { steps } = workflow.jobs.release;
  const packageStep = steps.find((step) => step.name === 'Package Homebrew tarballs')?.run;
  const assets = steps
    .find((step) => step.name === 'Create GitHub Release')
    ?.with?.files.split('\n');
  if (!packageStep || !assets) throw new Error('Missing Homebrew packaging step or GitHub assets');

  const dir = await mkdtemp(join(tmpdir(), 'remi-homebrew-release-'));
  const version = '1.2.3';
  const releasePath = `/releases/download/v${version}`;
  const archiveNames = new Set(
    platforms.map(([platform]) => `${releasePath}/remi-${platform}.tar.gz`),
  );
  let sentEmptyArchive = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (!archiveNames.has(pathname)) return new Response(null, { status: 404 });
      if (pathname.endsWith('/remi-darwin-arm64.tar.gz') && !sentEmptyArchive) {
        sentEmptyArchive = true;
        return new Response(null);
      }
      return new Response(Bun.file(join(dir, pathname.slice(releasePath.length + 1))));
    },
  });
  try {
    await symlink(repoRoot, join(dir, 'source'));
    run(
      [
        process.execPath,
        'scripts/third-party-notices.ts',
        '--out',
        join(dir, 'THIRD_PARTY_NOTICES'),
        '--version',
        version,
      ],
      repoRoot,
    );
    for (const [platform, executable] of platforms) {
      const artifactDir = join(dir, 'artifacts', `remi-${platform}`);
      await mkdir(artifactDir, { recursive: true });
      const artifact = join(artifactDir, `remi-${platform}`);
      await copyFile(executable, artifact);
      await chmod(artifact, 0o644);
    }
    run(['bash', '-c', packageStep], dir);

    const formula = Bun.spawn(['bash', join(repoRoot, 'scripts/update-homebrew.sh'), version], {
      env: {
        ...process.env,
        NO_PROXY: server.hostname,
        REMI_RELEASE_DOWNLOAD_ROOT: `${server.url.origin}${releasePath}`,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [status, ruby, stderr] = await Promise.all([
      formula.exited,
      new Response(formula.stdout).text(),
      new Response(formula.stderr).text(),
    ]);
    if (status !== 0) throw new Error(stderr);
    expect(stderr).toContain('darwin-arm64: attempt 1/5 failed');
    expect(assets).toContain('THIRD_PARTY_NOTICES');

    for (const [platform, executable] of platforms) {
      const archive = `remi-${platform}.tar.gz`;
      expect(assets).toContain(`artifacts/remi-${platform}/remi-${platform}`);
      expect(assets).toContain(archive);
      const members = run(['tar', '-tzf', archive], dir).trim().split('\n').sort();
      expect(members).toEqual([...releaseFiles, 'bin/remi'].sort());

      const extracted = join(dir, platform);
      await mkdir(extracted);
      run(['tar', '-xzf', archive, '-C', extracted], dir);
      const binary = join(extracted, 'bin/remi');
      expect((await stat(binary)).mode & 0o777).toBe(0o755);
      expect((await readFile(binary)).equals(await readFile(executable))).toBe(true);
      for (const file of releaseFiles) {
        const original =
          file === 'THIRD_PARTY_NOTICES'
            ? join(dir, file)
            : join(repoRoot, 'npm', `remi-${platform}`, file);
        expect(await readFile(join(extracted, file), 'utf8')).toBe(
          await readFile(original, 'utf8'),
        );
      }

      const sha = new Bun.CryptoHasher('sha256')
        .update(await readFile(join(dir, archive)))
        .digest('hex');
      const formulaUrl = `https://github.com/yooz-labs/remi${releasePath}/${archive}`;
      expect(
        ruby.match(/url "[^"]+"\s+sha256 "[a-f0-9]+"/g)?.map((pair) => pair.replace(/\s+/g, ' ')),
      ).toContain(`url "${formulaUrl}" sha256 "${sha}"`);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
