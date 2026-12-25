import { expect, test } from 'bun:test';
import type { SessionControls } from '@remi/shared';
import { AppServerClient } from '../../../src/harness/codex/app-server-client.ts';
import { CodexTextWriter } from '../../../src/harness/codex/codex-text-writer.ts';
import { codexSessionControls } from '../../../src/harness/codex/session-controls.ts';
import { FakeAppServer } from '../../helpers/fake-app-server.ts';

const threadId = '019ce646-7665-7bc3-b088-7db14760ca89';

async function linked(effort: string, waitMs = 2000, start = true) {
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
      if (event.type === 'ready') controls.ready();
      if (event.type === 'disconnected') controls.disconnected();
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
      turns: [],
    },
  }));
  const connect = async () => {
    client.start();
    await server.waitFor(() => client.state === 'ready', 'app-server link');
  };
  try {
    if (start) await connect();
  } catch (error) {
    await close();
    throw error;
  }
  return { server, controls, client, published, notices, close, connect };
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

test('rotation drops the old effort wait and the old failure', async () => {
  const f = await linked('high');
  const next = crypto.randomUUID();
  try {
    f.server.ignore('thread/settings/update');
    f.server.onRequest('account/read', () => ({}));
    f.server.onRequest('thread/read', (params) => ({
      thread: { id: (params as { threadId: string }).threadId, model: 'new-thread' },
    }));
    f.controls.bind(threadId);
    const old = f.controls.beforeInput();
    expect(old).toBeDefined();
    await f.server.waitFor(
      () => f.server.framesFrom(1).some((row) => row['method'] === 'thread/settings/update'),
      'old settings request accepted by fixture',
    );
    f.controls.bind(next);
    expect(f.controls.beforeInput()).toBeUndefined();
    expect(
      await Promise.race([old?.then(() => 'released'), Bun.sleep(100).then(() => 'blocked')]),
    ).toBe('released');
    await f.server.waitFor(() => f.published.at(-1)?.model.id === 'new-thread', 'new controls');
    const request = f.server
      .framesFrom(1)
      .find((row) => row['method'] === 'thread/settings/update');
    f.server.emitTo(1, { id: request?.['id'], error: { code: -32603, message: 'old failure' } });
    await f.client.request('account/read');
    // The later reply shares the socket. Let the settings rejection handler finish.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.notices).toEqual([]);
  } finally {
    await f.close();
  }
});

test('offline binding sets effort on reconnect only if no turn was sent', async () => {
  for (const alreadyStarted of [false, true]) {
    const f = await linked('high', 2000, false);
    try {
      const updates: unknown[] = [];
      f.server.onRequest('account/read', () => ({}));
      f.server.onRequest('thread/read', () => ({
        thread: {
          id: threadId,
          model: 'reported',
          status: { type: 'idle' },
          turns: alreadyStarted ? [{ id: 'prior-turn' }] : [],
        },
      }));
      f.server.onRequest('thread/settings/update', (params) => {
        updates.push(params);
        return {};
      });
      f.controls.bind(threadId);
      expect(f.notices).toEqual([]);
      await f.connect();
      const input = f.controls.beforeInput();
      expect(input).toBeDefined();
      await f.client.request('account/read');
      expect(f.server.framesFrom(1).some((row) => row['method'] === 'thread/read')).toBe(false);
      expect(updates).toEqual([]);
      f.controls.attached();
      await input;
      await f.server.waitFor(
        () => f.published.at(-1)?.model.id === 'reported',
        'reconnected controls',
      );
      expect(updates).toEqual(alreadyStarted ? [] : [{ threadId, effort: 'high' }]);
    } finally {
      await f.close();
    }
  }
});

test('settings timeout reports uncertainty, and a lost link clears the row', async () => {
  const f = await linked('high', 60);
  try {
    f.server.onRequest('thread/settings/update', () => new Promise(() => {}));
    f.controls.bind(threadId);
    await f.controls.beforeInput();
    expect(f.notices).toEqual([
      "Remi could not confirm the requested Codex effort. Check the session's reported settings.",
    ]);
    await f.server.waitFor(
      () => f.published.at(-1)?.model.id === 'selected',
      'reported fallback controls',
    );
    f.server.dropClient(1);
    await f.server.waitFor(() => f.published.length >= 2, 'cleared controls');
    expect(f.published[1]).toBeUndefined();
  } finally {
    await f.close();
  }
});

test('an older read and another thread cannot replace a newer settings report', async () => {
  const f = await linked('high');
  const delayed = Promise.withResolvers<unknown>();
  try {
    f.server.onRequest('thread/settings/update', () => ({}));
    f.server.onRequest('thread/read', () => delayed.promise);
    f.controls.bind(threadId);
    await f.controls.beforeInput();
    await f.server.waitFor(
      () => f.server.framesFrom(1).some((row) => row['method'] === 'thread/read'),
      'old read pending',
    );
    const update = (id: string, model: string) =>
      f.server.emit(
        {
          method: 'thread/settings/updated',
          params: { threadId: id, threadSettings: { model } },
        },
        { broadcast: true },
      );
    update(crypto.randomUUID(), 'other');
    update(threadId, 'latest');
    await f.server.waitFor(() => f.published.at(-1)?.model.id === 'latest', 'new settings');
    delayed.resolve({ thread: { id: threadId, model: 'stale' } });
    await f.client.request('account/read').catch(() => {});
    expect(f.published).toEqual([{ model: { id: 'latest' } }]);
  } finally {
    await f.close();
  }
});
