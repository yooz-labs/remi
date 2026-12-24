/**
 * `HarnessRegistry` (#1179): which harnesses a daemon offers. Availability is
 * that the command resolves on the PATH the process has NOW, and the command is
 * never run to find out.
 *
 * Real executables in a temp directory, and the real `process.env.PATH`, which
 * each test points at that directory and restores. Nothing is replaced.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCreateSessionRequest, serialize } from '@remi/shared';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import type { HarnessSpec } from '../../src/harness/registry.ts';
import {
  type HubHandle,
  cleanupHub,
  connectAndHello,
  makeIsolatedDirs,
  pollUntil,
  spawnHub,
} from '../integration/hub-test-utils.ts';

const spec = (command: string): HarnessSpec => ({
  command,
  validateRemoteArgs: () => ({ ok: true, args: [] }),
});

describe('HarnessRegistry.available (#1179)', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-registry-'));
    savedPath = process.env['PATH'];
  });

  afterEach(() => {
    process.env['PATH'] = savedPath ?? '';
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function install(name: string, body = '#!/bin/sh\n', mode = 0o755): void {
    fs.writeFileSync(path.join(dir, name), body);
    fs.chmodSync(path.join(dir, name), mode);
  }

  const registry = () => new HarnessRegistry({ claude: spec('claude'), codex: spec('codex') });

  test('offers each harness whose command is on PATH, in the order HARNESS_IDS names them', () => {
    install('codex');
    install('claude');
    process.env['PATH'] = dir;
    expect(registry().available()).toEqual(['claude', 'codex']);
  });

  test('offers only what is installed', () => {
    install('codex');
    process.env['PATH'] = dir;
    expect(registry().available()).toEqual(['codex']);
    fs.rmSync(path.join(dir, 'codex'));
    install('claude');
    expect(registry().available()).toEqual(['claude']);
    fs.rmSync(path.join(dir, 'claude'));
    expect(registry().available()).toEqual([]);
  });

  test('reads the PATH as it is now, not as the process started with it', () => {
    // `Bun.which` alone ignores a change to process.env.PATH made after startup, and every
    // daemon makes one at boot (`resolveShellPath`).
    process.env['PATH'] = '/usr/bin:/bin';
    const before = registry().available();
    expect(before).not.toContain('codex');
    install('codex');
    process.env['PATH'] = `${dir}:/usr/bin:/bin`;
    expect(registry().available()).toContain('codex');
  });

  test('a file that is not executable, and a directory of that name, are not offered', () => {
    install('codex', '#!/bin/sh\n', 0o644);
    fs.mkdirSync(path.join(dir, 'claude'));
    process.env['PATH'] = dir;
    expect(registry().available()).toEqual([]);
  });

  test('never runs the command to find out', () => {
    const marker = path.join(dir, 'ran');
    install('codex', `#!/bin/sh\necho ran > '${marker}'\n`);
    process.env['PATH'] = dir;
    expect(registry().available()).toEqual(['codex']);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('a harness with no spec is not offered even when its command exists, and has none to get', () => {
    install('codex');
    install('claude');
    install('opencode');
    process.env['PATH'] = dir;
    const claudeOnly = new HarnessRegistry({ claude: spec('claude') });
    expect(claudeOnly.available()).toEqual(['claude']);
    expect(claudeOnly.get('codex')).toBeUndefined();
    expect(claudeOnly.get('opencode')).toBeUndefined();
    expect(claudeOnly.get('claude')?.command).toBe('claude');
  });
});

test('a hub omits OpenCode from hello_ack and refuses create even when it is on PATH', async () => {
  const dirs = makeIsolatedDirs();
  const bin = path.join(dirs.home, 'bin');
  let hub: HubHandle | undefined;
  let socket: WebSocket | undefined;
  try {
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
    for (const command of ['claude', 'codex', 'agy', 'opencode']) {
      fs.writeFileSync(path.join(bin, command), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    }
    hub = await spawnHub(dirs, { PATH: `${bin}:/usr/bin:/bin` });
    const { ws, received } = await connectAndHello(hub.port);
    socket = ws;
    const hello = received.find((message) => message.type === 'hello_ack');
    expect(hello?.harnesses).toEqual(['claude', 'codex', 'agy']);

    const request = createCreateSessionRequest(dirs.work, { harness: 'opencode' });
    ws.send(serialize(request));
    const response = () =>
      received.find(
        (message) => message.type === 'create_session_response' && message.requestId === request.id,
      );
    await pollUntil(() => response() !== undefined, 5000, 'the adapter refusal');
    expect(response()).toMatchObject({
      success: false,
      error: 'This remi has no opencode adapter; the request was not started.',
    });
  } finally {
    socket?.close();
    if (hub) await cleanupHub(hub);
    else {
      fs.rmSync(dirs.home, { recursive: true, force: true });
      fs.rmSync(dirs.work, { recursive: true, force: true });
    }
  }
}, 30_000);
