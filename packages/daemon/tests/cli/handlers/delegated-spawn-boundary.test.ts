/**
 * M1 (ADV-M1): the hub's last authority check for a delegated launch runs inside the real
 * `spawnRemiDaemon`, after its asynchronous preparation (the log file is open and written) and
 * immediately before `spawn()`. A refusal spawns nothing and raises `DelegationStoppedError`; a
 * pass spawns the daemon with its private IPC channel.
 *
 * A probe process is both the launcher and the spawned "daemon" (as in `daemon-push-env.test.ts`),
 * under its own `HOME` and `REMI_HOME`, so nothing touches the real `~/.remi`.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NO_AGENT_STATE } from '../../helpers/no-agent-state.ts';

async function runProbe(stop: boolean): Promise<Record<string, unknown>> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'remi-delegated-spawn-')));
  try {
    const state = join(home, 'state');
    mkdirSync(state, { mode: 0o700 });
    const manager = resolve(import.meta.dir, '../../../src/cli/daemon-manager.ts');
    const registry = resolve(import.meta.dir, '../../../src/session/session-registry-file.ts');
    const probe = join(home, 'probe.ts');
    writeFileSync(
      probe,
      [
        `import { DelegationStoppedError, spawnRemiDaemon } from ${JSON.stringify(manager)};`,
        `import { SessionRegistryFile } from ${JSON.stringify(registry)};`,
        "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const home=process.env.HOME, state=process.env.REMI_HOME;',
        "if(process.argv.includes('--daemon')) {",
        "writeFileSync(join(home,'daemon.json'),JSON.stringify({delegation:process.argv.includes('--internal-delegation'),ipc:typeof process.send==='function'}));",
        "const port=Number(process.argv[process.argv.indexOf('--port')+1]);",
        "new SessionRegistryFile(join(state,'live-sessions')).register({sessionId:crypto.randomUUID(),pid:process.pid,wsPort:port,hookPort:0,projectPath:home,name:'probe',startedAt:new Date().toISOString()});",
        'setTimeout(()=>process.exit(0),3000);',
        '} else {',
        `const stop=${JSON.stringify(stop)};`,
        'const seen={spawned:false,logBeforeCheck:false,error:null};',
        'try {',
        'const started=await spawnRemiDaemon(20999,home,[],10000,{',
        'onSpawn:()=>{seen.spawned=true;},',
        "beforeSpawn:async()=>{seen.logBeforeCheck=existsSync(join(state,'daemon.log'))&&readFileSync(join(state,'daemon.log'),'utf8').includes('Spawning daemon on port 20999');return stop?'the parent runtime changed':null;},",
        '});',
        'seen.pid=started.pid;',
        '} catch(e) { seen.error=e instanceof DelegationStoppedError?e.message:String(e); }',
        "writeFileSync(join(home,'launcher.json'),JSON.stringify(seen));",
        'process.exit(0);',
        '}',
      ].join('\n'),
    );
    const child = Bun.spawn([process.execPath, '--no-env-file', probe], {
      cwd: home,
      env: {
        ...NO_AGENT_STATE,
        HOME: home,
        REMI_HOME: state,
        TMPDIR: tmpdir(),
        PATH: process.env['PATH'] ?? '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await child.exited).toBe(0);
    const launcher = JSON.parse(readFileSync(join(home, 'launcher.json'), 'utf8'));
    let daemon: unknown = null;
    try {
      daemon = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8'));
    } catch {
      daemon = null;
    }
    return { ...launcher, daemon };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('a refused last check spawns nothing, after the asynchronous preparation', async () => {
  const seen = await runProbe(true);
  expect(seen['error']).toBe(
    'The delegating parent lost its authority: the parent runtime changed',
  );
  expect(seen['logBeforeCheck']).toBe(true);
  expect(seen['spawned']).toBe(false);
  expect(seen['daemon']).toBeNull();
}, 30_000);

test('a passed last check spawns the daemon with its private channel', async () => {
  const seen = await runProbe(false);
  expect(seen['error']).toBeNull();
  expect(seen['spawned']).toBe(true);
  expect(seen['daemon']).toEqual({ delegation: true, ipc: true });
}, 30_000);
