import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateId } from '@remi/shared';
import { SessionStore } from '../../src/session/session-store.ts';
import {
  CLI_TS,
  cleanupHub,
  isolatedEnv,
  makeIsolatedDirs,
  pollUntil,
  spawnHub,
} from './hub-test-utils.ts';
import { connectAndHelloRaw } from './profile-frame-helpers.ts';

test('hub filters questions for loopback clients while local status remains unfiltered', async () => {
  const dirs = makeIsolatedDirs();
  const home = path.join(dirs.home, '.remi');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    '[profiles.secret]\nlabel = "Secret"\nremote_visible = false\n[profiles.secret.claude]\nexpects = "subscription"\n[profiles.work]\nlabel = "Work"\n[profiles.work.claude]\nexpects = "subscription"\n',
  );
  const store = new SessionStore(path.join(home, 'sessions.json'));
  const ids = [generateId(), generateId(), generateId()] as const;
  const live = path.join(home, 'live-sessions');
  fs.mkdirSync(live, { recursive: true });
  for (const [index, id] of ids.entries()) {
    const profile = ['secret', 'work', undefined][index];
    const record = {
      remiSessionId: id,
      claudeSessionId: null,
      projectPath: dirs.work,
      port: 19300 + index,
      pid: null,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
    };
    store.save(
      profile ? { ...record, profile, profileSnapshot: { revision: 'r' } } : record,
      profile ? { profile, revision: 'r' } : undefined,
    );
    fs.writeFileSync(
      path.join(live, `${id}.json`),
      JSON.stringify({
        sessionId: id,
        pid: index === 0 ? process.ppid : process.pid,
        wsPort: 19300 + index,
        hookPort: 0,
        projectPath: dirs.work,
        name: `census-name-${index}`,
        startedAt: record.startedAt,
        pendingQuestions: [
          { id: `question-${index}`, label: `census-label-${index}`, createdAt: record.startedAt },
        ],
      }),
    );
  }
  const hub = await spawnHub(dirs);
  try {
    const client = await connectAndHelloRaw(hub.port);
    try {
      await pollUntil(
        () => client.received.some((m) => m.type === 'hub_status'),
        5000,
        'hub status',
      );
      const status = client.received.find((m) => m.type === 'hub_status');
      expect(status?.type === 'hub_status' && status.sessions).toBe(3);
      const serialized = JSON.stringify(status);
      for (const secret of [ids[0], 'census-name-0', 'census-label-0', 'question-0'])
        expect(serialized).not.toContain(secret);
      for (const visible of [ids[1], ids[2], 'census-label-1', 'census-label-2'])
        expect(serialized).toContain(visible);
      const proc = Bun.spawn([process.execPath, CLI_TS, 'status'], {
        env: isolatedEnv(dirs.home),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(output).toContain('census-name-0');
      fs.writeFileSync(path.join(home, 'session-profiles.json'), '{');
      const damaged = await connectAndHelloRaw(hub.port);
      try {
        await pollUntil(
          () => damaged.received.some((m) => m.type === 'hub_status'),
          5000,
          'damaged status',
        );
        const frame = damaged.received.find((m) => m.type === 'hub_status');
        expect(frame?.type === 'hub_status' && frame.questions).toEqual([]);
      } finally {
        damaged.ws.close();
      }
    } finally {
      client.ws.close();
    }
  } finally {
    await cleanupHub(hub);
  }
}, 30000);
