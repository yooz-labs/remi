import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HelloAckMessage } from '@remi/shared/protocol.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';
import {
  cleanupHub,
  connectAndHello,
  makeIsolatedDirs,
  pollUntil,
  spawnDaemon,
} from './hub-test-utils.ts';

test('an agy session does not advertise session compaction', async () => {
  const { home, work } = makeIsolatedDirs();
  const agents = installFakeAgents(home, {});
  const fakeAgy = path.join(home, 'fake-bin', 'agy');
  const pidFile = path.join(home, 'agy-pid');
  fs.writeFileSync(fakeAgy, `#!/bin/sh\necho $$ > "$HOME/agy-pid"\nexec sleep 60\n`, {
    mode: 0o755,
  });
  const daemon = await spawnDaemon(home, work, agents.env, ['--harness', 'agy']);
  try {
    await pollUntil(
      () => {
        if (daemon.proc.exitCode !== null) throw new Error('Daemon exited early');
        return fs.existsSync(pidFile);
      },
      20000,
      'the fake agy to start',
    );
    const client = await connectAndHello(daemon.port);
    try {
      const ack = client.received.find(
        (message): message is HelloAckMessage => message.type === 'hello_ack',
      );
      expect(ack?.harness).toBe('agy');
      expect(ack?.capabilities).not.toContain('session_compaction');
    } finally {
      client.ws.close();
    }
  } finally {
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch {}
    }
    await cleanupHub({ ...daemon, home, work });
  }
}, 60000);
