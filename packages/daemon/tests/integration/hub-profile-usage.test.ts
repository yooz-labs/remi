import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ProfileUsageResponseMessage,
  type ProtocolMessage,
  createAuthResponse,
  createHello,
  createProfileUsageRefreshRequest,
  createProfileUsageRequest,
  deserialize,
  fromBase64,
  generateId,
  serialize,
  sign,
} from '@remi/shared';
import { createIdentity, unlockIdentity } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { DEFAULT_CONFIG } from '../../src/config/config.ts';
import { UsageRefreshMailbox, refreshNonce } from '../../src/profiles/usage-refresh-mailbox.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { threadStartedFrame } from '../helpers/codex-threads.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';
import { FakeAppServer } from '../helpers/fake-app-server.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import { CLI_TS, makeIsolatedDirs, pollUntil, spawnDaemon } from './hub-test-utils.ts';

test('signed hub usage refresh reuses its children and fences a canceled reply', async () => {
  const { home, work } = makeIsolatedDirs();
  const directory = path.join(home, '.remi');
  fs.mkdirSync(directory, { mode: 0o700 });
  const agents = installFakeAgents(home);
  const app = FakeAppServer.start();
  const sockets: WebSocket[] = [];
  const processes: Bun.Subprocess[] = [];
  let reads = 0;
  let delayed: ((value: unknown) => void) | undefined;
  let hold = false;
  let used = 20;
  const readReply = () => ({
    accountId: 'synthetic-private-account',
    rateLimits: { primary: { usedPercent: used, windowDurationMins: 300 } },
    ordinaryUsageAllowed: false,
  });
  app.onRequest('account/rateLimits/read', () => {
    reads++;
    return hold
      ? new Promise((resolve) => {
          delayed = resolve;
        })
      : readReply();
  });
  app.onRequest('account/read', () => ({
    account: { type: 'chatgpt', planType: 'pro' },
  }));

  try {
    const trust = new IdentityStore(directory);
    await trust.generate();
    const identity = await unlockIdentity(await createIdentity());
    await trust.addAuthorizedKey(identity.publicKeyRaw, 'isolated usage client');
    const config = `[profiles.absent]
label = "Absent"
[profiles.absent.codex]
expects = "subscription"
dir = "${home}/absent-codex"
[profiles.work]
label = "Work"
[profiles.work.claude]
expects = "subscription"
dir = "${home}/work-claude"
`;
    fs.writeFileSync(path.join(directory, 'config.toml'), config);
    fs.mkdirSync(path.join(home, 'work-claude'), { mode: 0o700 });
    const fakeClaude = path.join(home, 'fake-bin', 'claude');
    const original = fs.readFileSync(fakeClaude, 'utf8');
    fs.writeFileSync(
      fakeClaude,
      original.replace(
        '#!/bin/sh\n',
        `#!/bin/sh
if [ "$1 $2 $3" = 'auth status --json' ]; then
  printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
  exit 0
fi
umask 077
printf '{"version":1,"owner":"%s","fiveHour":{"usedPercentage":%s,"capturedAt":%s}}' "$REMI_USAGE_OWNER" "$FAKE_REPORTED_PERCENT" "$FAKE_REPORTED_AT" > "$REMI_USAGE_FILE"
exec 3<&0
(IFS= read -r input <&3 && printf '%s' "$input" >> "$FAKE_CLAUDE_DIR/input") &
`,
      ),
    );
    const port = await reserveRange(3, 50, DEFAULT_CONFIG.daemon.bind);
    const env = {
      ...agents.env,
      HOME: home,
      REMI_HOME: directory,
      CODEX_HOME: app.codexHome,
      TMPDIR: home,
      REMI_PORT: String(port),
    };
    const hub = Bun.spawn(
      [
        process.execPath,
        CLI_TS,
        'serve',
        '--port',
        String(port),
        '--no-relay',
        '--no-mdns',
        '--no-telegram',
      ],
      { cwd: work, env, stdout: 'ignore', stderr: 'ignore' },
    );
    processes.push(hub);
    await pollUntil(
      () => fs.existsSync(path.join(directory, 'daemon-status.json')),
      10000,
      'hub readiness',
    );
    async function connect(atPort: number, mode?: 'query') {
      const ws = new WebSocket(`ws://127.0.0.1:${atPort}/ws`);
      sockets.push(ws);
      const messages: ProtocolMessage[] = [];
      ws.onmessage = async (event) => {
        const frame = deserialize(String(event.data));
        if (!frame) return;
        messages.push(frame);
        if (frame.type === 'auth_challenge')
          ws.send(
            serialize(
              createAuthResponse(
                identity.publicKeyRaw,
                await sign(identity.privateKey, fromBase64(frame.challenge)),
                identity.fingerprint,
              ),
            ),
          );
        if (frame.type === 'auth_result' && frame.success)
          ws.send(serialize(createHello(generateId(), '1.0.0', mode ? { mode } : {})));
      };
      await pollUntil(
        () => messages.some((frame) => frame.type === 'hello_ack'),
        10000,
        'signed hello',
      );
      return { ws, messages };
    }
    type Client = Awaited<ReturnType<typeof connect>>;
    async function ask<T extends ProtocolMessage['type']>(
      client: Client,
      request: ProtocolMessage,
      type: T,
    ): Promise<Extract<ProtocolMessage, { type: T }>> {
      client.ws.send(serialize(request));
      const response = () =>
        client.messages.find(
          (frame) =>
            frame.type === type &&
            (('requestId' in frame && frame.requestId === request.id) ||
              (frame.type === 'error' && frame.details?.['requestId'] === request.id)),
        ) as Extract<ProtocolMessage, { type: T }> | undefined;
      await pollUntil(() => response() !== undefined, 14000, type);
      const frame = response();
      if (!frame) throw new Error('missing correlated frame');
      return frame;
    }
    const first = await connect(port);
    const second = await connect(port);
    const query = await connect(port, 'query');
    expect(await ask(query, createProfileUsageRequest(), 'error')).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(await ask(query, createProfileUsageRefreshRequest('default'), 'error')).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    const live = new SessionRegistryFile(path.join(directory, 'live-sessions'));
    expect(
      await ask(first, createProfileUsageRefreshRequest('absent'), 'profile_usage_response'),
    ).toMatchObject({ refresh: { outcome: 'no_live_session' } });
    expect(live.listLive()).toHaveLength(0);
    expect(reads).toBe(0);

    const codexWork = path.join(work, 'codex');
    fs.mkdirSync(codexWork);
    const child = await spawnDaemon(home, codexWork, env, ['--harness', 'codex']);
    processes.push(child.proc);
    await pollUntil(
      () => {
        if (child.proc.exitCode !== null)
          throw new Error(`owned Codex child exited (${child.proc.exitCode})`);
        return app.clientIds().length === 1;
      },
      10000,
      'owned app-server connection',
    );
    const unsigned = new WebSocket(`ws://127.0.0.1:${child.port}/ws`);
    sockets.push(unsigned);
    const unqualified: ProtocolMessage[] = [];
    unsigned.onopen = () => unsigned.send(serialize(createHello(generateId(), '1.0.0')));
    unsigned.onmessage = (event) => {
      const frame = deserialize(String(event.data));
      if (frame) unqualified.push(frame);
    };
    await pollUntil(
      () => unqualified.some((frame) => frame.type === 'hello_ack'),
      10000,
      'unsigned child hello',
    );
    expect(
      await ask({ ws: unsigned, messages: unqualified }, createProfileUsageRequest(), 'error'),
    ).toMatchObject({ code: 'AUTH_REQUIRED' });

    const thread = crypto.randomUUID();
    app.createRollout(thread);
    app.emit(
      threadStartedFrame('tui', {
        id: thread,
        cwd: codexWork,
        createdAtSec: Math.floor(Date.now() / 1000),
      }),
      { broadcast: true },
    );
    const mailbox = new UsageRefreshMailbox(directory);
    const candidate = () => {
      const entry = live.listLive().find((item) => item.harness === 'codex');
      return entry && mailbox.candidate(entry.sessionId, 'codex');
    };
    await pollUntil(() => candidate() !== undefined, 10000, 'Codex refresh eligibility');
    const originalOwner = candidate()?.owner;
    if (!originalOwner) throw new Error('missing current owner');
    expect(
      mailbox.enqueue(
        { ...originalOwner, epoch: refreshNonce() },
        refreshNonce(),
        Date.now() + 3000,
      ),
    ).toBe(false);
    const base = reads;
    used = 42;
    const earlyRequest = createProfileUsageRefreshRequest('default');
    // Force a gap between the request's local timestamp and the hub's claim.
    await Bun.sleep(Math.max(0, Date.parse(earlyRequest.timestamp) + 600 - Date.now()));
    const replies = await Promise.all([
      ask(first, earlyRequest, 'profile_usage_response'),
      ask(second, createProfileUsageRefreshRequest('default'), 'profile_usage_response'),
    ]);
    expect(replies.map((frame) => frame.refresh?.outcome).sort()).toEqual([
      'refreshed',
      'too_soon',
    ]);
    expect(reads - base).toBe(1);
    await ask(first, createProfileUsageRequest(), 'profile_usage_response');

    const claudeChildren: Bun.Subprocess[] = [];
    const at = Date.now() - 1000;
    const claudeDirs = [path.join(work, 'claude-a'), path.join(work, 'claude-b')];
    for (const [i, claudeDir] of claudeDirs.entries()) {
      fs.mkdirSync(claudeDir);
      const fakeDir = path.join(home, `fake-claude-${i}`);
      fs.mkdirSync(fakeDir);
      const claude = await spawnDaemon(
        home,
        claudeDir,
        {
          ...env,
          FAKE_CLAUDE_DIR: fakeDir,
          FAKE_REPORTED_PERCENT: String(40 + i),
          FAKE_REPORTED_AT: String(at + i),
        },
        ['--remi-profile', 'work'],
      );
      processes.push(claude.proc);
      claudeChildren.push(claude.proc);
    }
    await pollUntil(
      () => {
        if (claudeChildren.some((child) => child.exitCode !== null))
          throw new Error('owned Claude fixture exited before announcing its usage owner');
        return (
          live.listLive().filter((item) => mailbox.candidate(item.sessionId, 'claude')).length === 2
        );
      },
      10000,
      'two Claude owners',
    );
    // Refresh applies to a Claude profile once a status-line window has been reported.
    // Mailbox readiness alone can precede the independent P3A observation tick.
    const usage = new UsageStore(directory);
    await pollUntil(
      () => usage.read('work').claude?.fiveHour?.capturedAt === at + 1,
      4000,
      'latest Claude status-line observation',
    );
    const good = await ask(
      first,
      createProfileUsageRefreshRequest('work'),
      'profile_usage_response',
    );
    expect(good.refresh?.outcome).toBe('reread');
    const row = (response: ProfileUsageResponseMessage, id: string) =>
      response.profiles.find((item) => item.id === id);
    expect(row(good, 'work')?.windows[0]).toMatchObject({ observedAt: at + 1, usedPercent: 41 });
    for (const i of [0, 1]) {
      expect(fs.existsSync(path.join(home, `fake-claude-${i}`, 'input'))).toBe(false);
    }
    expect(reads - base).toBe(1);
    await pollUntil(
      () => first.messages.some((message) => message.type === 'profile_usage_update'),
      3000,
      'subscribed usage update',
    );
    expect(second.messages.some((message) => message.type === 'profile_usage_update')).toBe(false);

    const beforeTimeout = await ask(first, createProfileUsageRequest(), 'profile_usage_response');
    const stagedAt = row(beforeTimeout, 'default')?.refreshedAt;
    if (stagedAt === undefined) throw new Error('missing successful refresh timestamp');
    const snapshotPath = path.join(directory, 'profile-usage', 'snapshots', 'default.json');
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      refresh?: { nonce: string; startedAt: number; completed?: true };
      [key: string]: unknown;
    };
    if (!snapshot.refresh) throw new Error('missing refresh claim in usage snapshot');
    // Backdate only the refresh claim start to clear the 30s production cooldown
    // without altering refreshedAt or waiting 30s of wall clock.
    snapshot.refresh.startedAt = Date.now() - 31_000;
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot), { mode: 0o600 });
    hold = true;
    const since = performance.now();
    const timedReply = ask(
      first,
      createProfileUsageRefreshRequest('default'),
      'profile_usage_response',
    );
    await Promise.race([
      pollUntil(() => delayed !== undefined, 5000, 'pending app-server RPC'),
      timedReply.then((reply) => {
        throw new Error(`Refresh answered before issuing the RPC: ${reply.refresh?.outcome}`);
      }),
    ]);
    const mailPath = path.join(
      directory,
      'profile-usage',
      'sessions',
      originalOwner.sessionId,
      'refresh-request.json',
    );
    const mail = JSON.parse(fs.readFileSync(mailPath, 'utf8')) as {
      nonce: string;
      deadline: number;
    };
    mailbox.cancel(originalOwner, mail.nonce);
    expect(Date.now()).toBeLessThan(mail.deadline - 1000);
    used = 95;
    delayed?.(readReply());
    // The stand-in enqueues the RPC response before this notification on the same socket.
    await Promise.resolve();
    app.emit(
      {
        method: 'account/rateLimits/updated',
        params: { rateLimits: { secondary: { usedPercent: 63, windowDurationMins: 10080 } } },
      },
      { broadcast: true },
    );
    await pollUntil(
      () => usage.read('default').codex?.secondary?.usedPercent?.value === 63,
      3000,
      'child processed the notification after the late reply',
    );
    const after = await ask(first, createProfileUsageRequest(), 'profile_usage_response');
    const primary = (response: ProfileUsageResponseMessage) =>
      row(response, 'default')?.windows.find((window) => window.id === 'codex:primary');
    expect(primary(after)).toEqual(primary(beforeTimeout));
    expect(row(after, 'default')?.refreshedAt).toBe(row(beforeTimeout, 'default')?.refreshedAt);
    expect(JSON.stringify(after)).not.toContain('synthetic-private-account');

    const timed = await timedReply;
    const elapsed = Math.round(performance.now() - since);
    expect(timed.refresh?.outcome).toBe('timeout');
    expect(elapsed).toBeGreaterThanOrEqual(9900);
    expect(elapsed).toBeLessThan(11500);
    expect(reads - base).toBe(2);
    expect(primary(timed)).toEqual(primary(beforeTimeout));
    expect(row(timed, 'default')?.refreshedAt).toBe(row(beforeTimeout, 'default')?.refreshedAt);
    const retiring = live.listLive().find((entry) => entry.pid === claudeChildren[0]?.pid);
    if (!retiring || !claudeChildren[0]) throw new Error('missing owned Claude process');
    const retiringDir = path.join(
      directory,
      'profile-usage',
      'sessions',
      `refresh-${retiring.sessionId}`,
    );
    expect(fs.existsSync(retiringDir)).toBe(true);
    claudeChildren[0].kill();
    await claudeChildren[0].exited;
    expect(fs.existsSync(retiringDir)).toBe(false);
    console.log(
      `Explicit reads: duplicate pair 1, no live 0, Claude reread 0, timeout 1; timeout ${elapsed} ms`,
    );
  } finally {
    for (const socket of sockets) socket.close();
    for (const folder of [
      agents.claudeDir,
      agents.codexDir,
      path.join(home, 'fake-claude-0'),
      path.join(home, 'fake-claude-1'),
    ]) {
      if (fs.existsSync(folder)) fs.writeFileSync(path.join(folder, 'release'), '');
    }
    for (const child of processes.reverse()) if (child.exitCode === null) child.kill();
    await Promise.all(processes.map((child) => child.exited));
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}, 75_000);
