import { expect, test } from 'bun:test';
import type { SessionControls } from '@remi/shared';
import { AppServerClient } from '../../../src/harness/codex/app-server-client.ts';
import { CodexTextWriter } from '../../../src/harness/codex/codex-text-writer.ts';
import { codexSessionControls } from '../../../src/harness/codex/session-controls.ts';
import { FakeAppServer } from '../../helpers/fake-app-server.ts';

const threadId = '019ce646-7665-7bc3-b088-7db14760ca89';

async function linked(effort: string, waitMs = 2000) {
  const server = FakeAppServer.start();
  const published: (SessionControls | undefined)[] = [];
  const notices: string[] = [];
  const client = new AppServerClient(
    {
      socketPath: () => server.linkPath,
      clientInfo: { name: 'remi', title: null, version: 'test' },
    },
    (event) => {
      if (event.type === 'notification') controls.notification(event.method, event.params);
    },
  );
  const controls = codexSessionControls({
    client,
    effort,
    waitMs,
    publish: (value) => published.push(value),
    notice: (message) => notices.push(message),
  });
  const close = async () => {
    controls.close();
    client.stop();
    await server.stop();
  };
  server.onRequest('thread/read', () => ({
    thread: {
      id: threadId,
      model: 'selected',
      reasoningEffort: 'low',
      ephemeral: false,
      parentThreadId: null,
      status: { type: 'idle' },
    },
  }));
  client.start();
  try {
    await server.waitFor(() => client.state === 'ready', 'app-server link');
  } catch (error) {
    await close();
    throw error;
  }
  return { server, controls, client, published, notices, close };
}

test('first admitted input waits for an effort-only RPC and consumes reported terminal changes', async () => {
  const f = await linked('high');
  try {
    const release = Promise.withResolvers<void>();
    const updates: unknown[] = [];
    f.server.onRequest('thread/settings/update', async (args) => {
      updates.push(args);
      await release.promise;
      return {};
    });
    const starts: unknown[] = [];
    f.server.onRequest('turn/start', (args) => {
      starts.push(args);
      return { turn: { id: crypto.randomUUID() } };
    });
    const writer = new CodexTextWriter({
      client: f.client,
      current: () => ({ threadId, epoch: f.client }),
      blocked: () => false,
      beforeInput: f.controls.beforeInput,
    });
    f.controls.bind(threadId);
    const send = writer.send(
      { threadId, id: crypto.randomUUID(), text: 'First message' },
      () => true,
    );
    await f.server.waitFor(() => updates.length === 1, 'pending settings update');
    expect(updates).toEqual([{ threadId, effort: 'high' }]);
    expect(f.server.framesFrom(1).some((frame) => frame['method'] === 'thread/read')).toBe(false);
    expect(starts).toEqual([]);
    release.resolve();
    expect(await send).toMatchObject({ outcome: 'accepted', method: 'turn/start' });
    expect(starts[0]).not.toHaveProperty('approvalPolicy');
    expect(starts[0]).not.toHaveProperty('sandboxPolicy');

    f.server.emit(
      {
        method: 'thread/settings/updated',
        params: { threadId, threadSettings: { model: 'terminal-choice', effort: 'custom-effort' } },
      },
      { broadcast: true },
    );
    await f.server.waitFor(
      () => f.published.at(-1)?.model.id === 'terminal-choice',
      'settings notification',
    );
    expect(f.published.at(-1)).toEqual({
      model: { id: 'terminal-choice' },
      effort: 'custom-effort',
    });
    expect(f.notices).toEqual([]);
  } finally {
    await f.close();
  }
}, 10000);

test('a rejected update releases input, reports the default and does not retry on rotation', async () => {
  const f = await linked('high');
  try {
    let updates = 0;
    f.server.onRequest('thread/settings/update', () => {
      updates++;
      throw new Error('Fixture rejection');
    });
    f.controls.bind(threadId);
    await f.controls.beforeInput();
    expect(f.controls.beforeInput()).toBeUndefined();
    await f.server.waitFor(() => f.published.length === 1, 'reported default effort');
    f.controls.bind(crypto.randomUUID());
    expect(updates).toBe(1);
    expect(f.notices).toEqual([
      'Codex declined the requested effort. The session is using its default effort.',
    ]);
    expect(f.published[0]?.effort).toBe('low');
  } finally {
    await f.close();
  }
}, 10000);
