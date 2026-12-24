/**
 * Run by `throwaway-home.test.ts` as `bun test <this file>`, from every folder
 * that has a `bunfig.toml`, with `HOME` set to a stand-in for a real home. Not
 * named `*.test.ts`, so the suite itself never collects it. Prints every way in
 * which a test, the product code or a child process finds the home folder.
 */
import { test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { remiHome } from '../../src/config/remi-home.ts';

test('report the home folder', () => {
  const print = ['-c', 'printf %s "$HOME"'];
  const homes = {
    env: process.env['HOME'],
    homedir: os.homedir(),
    remiHome: remiHome(),
    bunSpawn: Bun.spawnSync(['/bin/sh', ...print]).stdout.toString(),
    nodeSpawn: spawnSync('/bin/sh', print, { encoding: 'utf8' }).stdout,
    claude: process.env['CLAUDE_CONFIG_DIR'] ?? null,
    codex: process.env['CODEX_HOME'] ?? null,
    exists: fs.existsSync(os.homedir()),
    pid: process.pid,
  };
  fs.writeFileSync(process.env['PROBE_REPORT'] as string, JSON.stringify(homes));
  fs.mkdirSync(remiHome(), { recursive: true });
  fs.writeFileSync(`${remiHome()}/daemon.pid`, '999999');
});
