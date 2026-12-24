/**
 * Run by `throwaway-home.test.ts` as `bun test <this file>` with stand-ins for
 * a real home and real state folders. Not named `*.test.ts`, so the suite
 * itself never collects it. The report shows how this process and its children
 * find those folders. No report means that the body did not run.
 */
import { test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { childEnv } from '../helpers/child-env.ts';

const NAMES = ['HOME', 'REMI_HOME', 'REMI_HUB_AUTOSTART', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];

test('report the home folder', () => {
  const print = [
    '-c',
    'printf "%s|%s|%s|%s|%s" "$HOME" "$REMI_HOME" "$REMI_HUB_AUTOSTART" "$CLAUDE_CONFIG_DIR" "$CODEX_HOME"',
  ];
  // Bun reads the `.env` of the folder that it starts in; CONTROL shows that it did.
  const program = `console.log([...${JSON.stringify(NAMES)}, 'CONTROL'].map((name) => process.env[name] ?? '').join('|'))`;
  const inCheckout = (env?: Record<string, string>) =>
    Bun.spawnSync([process.execPath, '-e', program], {
      cwd: process.env['PROBE_CHECKOUT'] ?? '.',
      ...(env && { env }),
    })
      .stdout.toString()
      .trim();
  const report = {
    homedir: os.homedir(),
    exists: fs.existsSync(os.homedir()),
    environment: NAMES.map((name) => process.env[name] ?? '').join('|'),
    bunChild: Bun.spawnSync(['/bin/sh', ...print]).stdout.toString(),
    bunInCheckout: inCheckout(),
    ownEnvironmentInCheckout: inCheckout(childEnv()),
    nodeChild: spawnSync('/bin/sh', print, { encoding: 'utf8' }).stdout,
  };
  fs.writeFileSync(process.env['PROBE_REPORT'] as string, JSON.stringify(report));
});
