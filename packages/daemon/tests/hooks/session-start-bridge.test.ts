/**
 * The `SessionStart` command hook: its registration beside a person's own hooks, and the command
 * itself, run by a shell as Claude Code runs it, against a real `HookServer`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { HookConfigManager } from '../../src/hooks/hook-config-manager.ts';
import { HookServer } from '../../src/hooks/hook-server.ts';
import {
  REMI_REGISTERED_HOOK_EVENTS,
  type SessionStartHookInput,
} from '../../src/hooks/hook-types.ts';
import {
  SESSION_START_BRIDGE_FILENAME,
  ensureSessionStartBridgeScript,
  sessionStartBridgeCommand,
  sessionStartBridgeUrl,
} from '../../src/hooks/session-start-bridge.ts';
import { shellQuote } from '../../src/session/shell-quote.ts';

interface Matcher {
  matcher?: string;
  hooks: Array<Record<string, unknown>>;
}

let directory: string;
let hooksDir: string;
let settingsPath: string;
const servers: Array<{ stop(): void }> = [];

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "remi session's start-"));
  hooksDir = path.join(directory, 'hooks');
  settingsPath = path.join(directory, '.claude', 'settings.local.json');
});
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  fs.rmSync(directory, { recursive: true, force: true });
});

function start(onSessionStart: (input: SessionStartHookInput) => void = () => {}): HookServer {
  const server = new HookServer({ port: 0 }, { onSessionStart });
  server.start();
  servers.push(server);
  return server;
}
const manage = (url: string, opts: { sessionStart?: boolean } = {}) =>
  new HookConfigManager(directory, url, { permissionRequestTimeout: 600, hooksDir, ...opts });
const settings = () =>
  JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { hooks?: Record<string, Matcher[]> };
const starts = () => (settings().hooks?.['SessionStart'] ?? []).flatMap((m) => m.hooks);
const own = () => starts().filter((h) => sessionStartBridgeUrl(h['command']) !== null);
function write(value: unknown): void {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(value));
}

async function run(
  command: string,
  payload: string,
  env: Record<string, string> = {},
): Promise<{ code: number; output: string; elapsedMs: number }> {
  const began = performance.now();
  const child = Bun.spawn(['/bin/sh', '-c', command], {
    stdin: new Blob([payload]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: '/usr/bin:/bin', ...env },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: out + err, elapsedMs: performance.now() - began };
}
const payload = (source: string) =>
  JSON.stringify({
    session_id: 's1',
    transcript_path: '/tmp/s1.jsonl',
    cwd: '/tmp',
    hook_event_name: 'SessionStart',
    source,
  });

describe('registration', () => {
  test('installs one command entry, with a one-second timeout and its script', async () => {
    const { url } = start();
    const manager = manage(url);
    expect(manager.isInstalled()).toBe(false);
    await manager.install();
    expect(starts()).toEqual([
      { type: 'command', command: sessionStartBridgeCommand(hooksDir, url), timeout: 1 },
    ]);
    expect(sessionStartBridgeUrl(starts()[0]?.['command'])).toBe(url);
    expect(fs.statSync(path.join(hooksDir, SESSION_START_BRIDGE_FILENAME)).mode & 0o777).toBe(
      0o700,
    );
    expect(manager.isInstalled()).toBe(true);
  });

  test('a reinstall keeps one entry and repairs a changed one', async () => {
    const { url } = start();
    const manager = manage(url);
    await manager.install();
    await manager.install();
    expect(own()).toHaveLength(1);

    const old = `/old/bun '${hooksDir}/${SESSION_START_BRIDGE_FILENAME}' --url ${url}`;
    write({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: old, timeout: 9 }] }] },
    });
    expect(manager.isInstalled()).toBe(false);
    await manager.install();
    expect(starts()).toEqual([
      { type: 'command', command: sessionStartBridgeCommand(hooksDir, url), timeout: 1 },
    ]);
  });

  test("a person's hooks stay through install, reinstall and uninstall", async () => {
    const mine = { type: 'command', command: 'echo hello', timeout: 30 };
    const alike = { type: 'command', command: `cat ${SESSION_START_BRIDGE_FILENAME}` };
    const before = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [mine, alike] }] } };
    write(before);
    const manager = manage(start().url);
    await manager.install();
    await manager.install();
    expect(starts()).toContainEqual(mine);
    expect(starts()).toContainEqual(alike);
    expect(own()).toHaveLength(1);
    manager.uninstall();
    expect(settings()).toEqual(before);
  });

  test("an entry inside a person's own matcher is removed alone", async () => {
    const { url } = start();
    const manager = manage(url);
    await manager.install();
    const mine = { type: 'command', command: 'echo hello' };
    const document = settings();
    document.hooks?.['SessionStart']?.[0]?.hooks.push(mine);
    write(document);
    manager.uninstall();
    expect(settings()).toEqual({ hooks: { SessionStart: [{ hooks: [mine] }] } });
  });

  test("another live daemon's entry stays, and a dead one's is purged", async () => {
    const live = start();
    await manage(live.url).install();
    const dead = start();
    const deadUrl = dead.url;
    await manage(deadUrl).install();
    dead.stop();
    expect(own()).toHaveLength(2);

    const third = start();
    const manager = manage(third.url);
    await manager.install();
    const urls = () => own().map((h) => sessionStartBridgeUrl(h['command']));
    expect(urls()).toEqual([live.url, third.url]);
    manager.uninstall();
    expect(urls()).toEqual([live.url]);
  });

  test('an HTTP entry of an older remi, which Claude never ran, is replaced', async () => {
    const { url } = start();
    write({ hooks: { SessionStart: [{ hooks: [{ type: 'http', url, timeout: 5 }] }] } });
    await manage(url).install();
    expect(starts().map((h) => h['type'])).toEqual(['command']);
  });

  test('with sessionStart: false, only the other events are registered, and no script', async () => {
    const manager = manage(start().url, { sessionStart: false });
    await manager.install();
    const others = REMI_REGISTERED_HOOK_EVENTS.filter((event) => event !== 'SessionStart');
    expect(others).toHaveLength(15);
    expect(Object.keys(settings().hooks ?? {}).sort()).toEqual([...others].sort());
    const types = Object.values(settings().hooks ?? {}).flatMap((matchers) =>
      matchers.flatMap((m) => m.hooks.map((h) => h['type'])),
    );
    expect(new Set(types)).toEqual(new Set(['http']));
    expect(fs.existsSync(hooksDir)).toBe(false);
    expect(manager.isInstalled()).toBe(true);
  });

  test("with sessionStart: false, Remi's earlier entry is pruned and a person's stays", async () => {
    const { url } = start();
    await manage(url).install();
    expect(own()).toHaveLength(1);
    const mine = { type: 'command', command: 'echo hello' };
    const document = settings();
    document.hooks?.['SessionStart']?.push({ hooks: [mine] });
    write(document);
    const manager = manage(url, { sessionStart: false });
    await manager.install();
    expect(starts()).toEqual([mine]);
    expect(manager.isInstalled()).toBe(true);
  });

  test('without a usable folder the other hooks are still installed', async () => {
    fs.symlinkSync(directory, hooksDir);
    await manage(start().url).install();
    expect(settings().hooks?.['SessionStart']).toBeUndefined();
    expect(settings().hooks?.['Stop']).toHaveLength(1);
  });
});

describe('the command', () => {
  const installed = async (url: string): Promise<string> => {
    await manage(url).install();
    return String(own()[0]?.['command']);
  };

  test('posts the payload with the port of its Claude, and prints nothing', async () => {
    const seen: SessionStartHookInput[] = [];
    const command = await installed(start((input) => seen.push(input)).url);
    const result = await run(command, payload('startup'), { REMI_PORT: '18790' });
    expect([result.code, result.output]).toEqual([0, '']);
    expect(seen).toMatchObject([{ session_id: 's1', source: 'startup', remi_port: '18790' }]);
    await run(command, payload('clear'));
    expect(seen[1]).toMatchObject({ source: 'clear' });
    expect(seen[1]).not.toHaveProperty('remi_port');
  });

  test('exits 0 within its timeout when the server is gone', async () => {
    const server = start();
    const command = await installed(server.url);
    server.stop();
    const result = await run(command, payload('startup'));
    expect([result.code, result.output]).toEqual([0, '']);
    expect(result.elapsedMs).toBeLessThan(1000);
  });

  test('exits 0 within its timeout when the server never answers', async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    servers.push({ stop: () => silent.close() });
    const { port } = silent.address() as net.AddressInfo;
    const command = await installed(`http://127.0.0.1:${port}/hooks`);
    const result = await run(command, payload('startup'));
    expect([result.code, result.output]).toEqual([0, '']);
    expect(result.elapsedMs).toBeLessThan(1000);
  });

  test('exits 0 on a payload that is not JSON', async () => {
    const result = await run(await installed(start().url), 'not json');
    expect([result.code, result.output]).toEqual([0, '']);
  });

  test('a compiled remi runs the script as Bun', () => {
    const command = sessionStartBridgeCommand('/r/hooks', 'http://127.0.0.1:1/hooks', {
      executable: '/opt/remi',
      compiled: true,
    });
    expect(command).toBe(
      `BUN_BE_BUN=1 /opt/remi /r/hooks/${SESSION_START_BRIDGE_FILENAME} --url http://127.0.0.1:1/hooks`,
    );
    expect(sessionStartBridgeUrl(command)).toBe('http://127.0.0.1:1/hooks');
  });

  test('uses the default Homebrew executable through a keg replacement', async () => {
    const prefix = fs.realpathSync(directory);
    const cellar = path.join(prefix, 'Cellar', 'bun');
    const oldKeg = path.join(cellar, '1.0.0');
    const newKeg = path.join(cellar, '1.0.1');
    const oldExecutable = path.join(oldKeg, 'bin', 'bun');
    const stableExecutable = path.join(prefix, 'bin', 'bun');
    fs.mkdirSync(path.dirname(oldExecutable), { recursive: true });
    fs.mkdirSync(path.dirname(stableExecutable));
    fs.copyFileSync(process.execPath, oldExecutable, fs.constants.COPYFILE_FICLONE);
    fs.symlinkSync(oldExecutable, stableExecutable);

    const received: SessionStartHookInput[] = [];
    const { url } = start((input) => received.push(input));
    const bridgeModule = path.resolve(import.meta.dir, '../../src/hooks/session-start-bridge.ts');
    const child = Bun.spawnSync([
      stableExecutable,
      '--no-env-file',
      '-e',
      `import { sessionStartBridgeCommand } from ${JSON.stringify(bridgeModule)};
       console.log(sessionStartBridgeCommand(${JSON.stringify(hooksDir)}, ${JSON.stringify(url)}));`,
    ]);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const command = child.stdout.toString().trim();
    expect(command).toStartWith(`${shellQuote(stableExecutable)} `);

    fs.renameSync(oldKeg, newKeg);
    fs.unlinkSync(stableExecutable);
    fs.symlinkSync(path.join(newKeg, 'bin', 'bun'), stableExecutable);
    ensureSessionStartBridgeScript(hooksDir);
    const result = await run(command, payload('compact'));
    expect([result.code, result.output]).toEqual([0, '']);
    expect(received.map((input) => input.source)).toEqual(['compact']);
  });
});
