/**
 * The relay's aggregate list leaves out hidden children, and, while profiles are in use, children
 * with no record yet, BEFORE its 32-slot cap (#1749, PR 1828 round 1 F3 and L3). The children
 * here are live entries whose ports nothing listens on: a child the relay tries to list fails
 * and marks the list partial, so a partial list means the relay considered that child.
 */
import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type DiscoverableSession,
  SESSION_CONTROLS_CAPABILITY,
  createPong,
  createProfileUsageRequest,
  createSessionChoicesRequest,
  createSessionListRequest,
  createSessionListResponse,
  now,
} from '@remi/shared';
import { createCreateSessionHandlers } from '../../src/cli/handlers/create-session-events.ts';
import { createProfileUsageHandlers } from '../../src/cli/handlers/profile-usage-events.ts';
import { HarnessRegistry } from '../../src/harness/registry.ts';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { RemotePolicyScope, readProfileSidecar } from '../../src/profiles/session-owner.ts';
import { UsageRefreshMailbox } from '../../src/profiles/usage-refresh-mailbox.ts';
import { UsageRefresh } from '../../src/profiles/usage-refresh.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import type { HubRelay } from '../../src/remote/hub-relay.ts';
import { SessionProfilesFile } from '../../src/session/session-profiles-file.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { resumedHub } from './hub-relay-fixture.ts';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

test('hidden and record-less children are left out before the cap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p2b-relay-list-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const profiles = parseProfiles({
    work: { label: 'Work', remote_selectable: true, claude: { expects: 'subscription' } },
    secret: { label: 'Hidden label', remote_visible: false, claude: { expects: 'subscription' } },
  });
  if ('error' in profiles) throw new Error(profiles.error);
  const store = new SessionStore(path.join(root, 'sessions.json'));
  const live = new SessionRegistryFile(path.join(root, 'live'));
  let port = 19600;
  const child = (profile?: string) => {
    const sessionId = crypto.randomUUID();
    port += 2;
    live.register({
      sessionId,
      pid: process.pid,
      wsPort: port,
      hookPort: port + 1,
      projectPath: root,
      name: `child-${port}`,
      startedAt: new Date().toISOString(),
    });
    if (profile) {
      const revision = profiles.entries[profile]?.revision ?? '';
      store.save(
        {
          remiSessionId: sessionId,
          claudeSessionId: null,
          projectPath: root,
          port,
          pid: null,
          startedAt: new Date().toISOString(),
          exitedAt: null,
          exitCode: null,
          profile,
          profileSnapshot: { revision },
        },
        { profile, revision },
      );
    }
  };
  // More hidden children than the cap, and one that has not written its record yet.
  for (let i = 0; i < 33; i++) child('secret');
  child();
  let reads = 0;
  const scope = new RemotePolicyScope(
    () => {
      reads++;
      return profiles;
    },
    () => readProfileSidecar(new SessionProfilesFile(root)),
  );
  // The relay exists once the hub is up; the hub's own list answers through it.
  const holder: { relay?: HubRelay } = {};
  const hub = await resumedHub(
    {
      registry: live,
      remotePolicy: {
        sessionStore: store,
        snapshot: () => ({ profiles: scope.profiles(), sidecar: scope.sidecar() }),
        run: (fn, snapshot) => scope.run(fn, snapshot),
      },
    },
    {
      events: {
        onSessionListRequest: (cid, id) => {
          // The hub's own list reads under the aggregate's snapshot.
          scope.profiles();
          holder.relay?.sendRaw(cid, createSessionListResponse([], id));
        },
      },
    },
  );
  holder.relay = hub.relay;
  cleanup.push(hub.cleanup);

  const first = await hub.exchange(createSessionListRequest(true));
  expect(first).toMatchObject({ type: 'session_list_response', sessions: [] });
  expect(JSON.stringify(first)).not.toContain('secret');
  expect(reads).toBe(1);

  // Positive control: a visible child is considered (its dead port makes the list partial).
  child('work');
  const second = await hub.exchange(createSessionListRequest(true));
  expect(second).toMatchObject({ type: 'error', code: 'CHILD_LIST_PARTIAL' });
}, 20000);

test('a full enrolled relay peer receives usage response, replacement and only visible live waits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-relay-usage-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = { label: 'Work', claude: { expects: 'subscription', dir: path.join(root, 'work') } };
  const hidden = {
    ...work,
    label: 'Hidden',
    remote_visible: false,
    claude: { ...work.claude, dir: path.join(root, 'hidden') },
  };
  let profiles = parseProfiles({ work, hidden });
  if ('error' in profiles) throw new Error('invalid fixture profiles');
  const sessions = new SessionStore(path.join(root, 'sessions.json'));
  const fixtureEntries = ['work', 'hidden'].map((profile) => {
    const sessionId = crypto.randomUUID();
    const binding = crypto.randomUUID();
    const revision = 'entries' in profiles ? (profiles.entries[profile]?.revision ?? '') : '';
    sessions.save(
      {
        remiSessionId: sessionId,
        claudeSessionId: binding,
        projectPath: root,
        port: 19333,
        pid: null,
        startedAt: new Date().toISOString(),
        exitedAt: null,
        exitCode: null,
        profile,
        profileSnapshot: { revision },
      },
      { profile, revision },
    );
    return {
      sessionId,
      harnessSessionId: binding,
      harness: 'claude',
      projectPath: root,
      lastActivity: new Date().toISOString(),
      messageCount: 0,
      status: 'active',
      source: 'daemon',
      canAttach: true,
      canResume: false,
      limitWait: { since: 1767225600000, continuesAt: 1767236400000 },
      profile: { id: profile, label: profile },
    } satisfies DiscoverableSession;
  });
  const store = new UsageStore(root);
  const refresh = new UsageRefresh(new UsageRefreshMailbox(root), store, () => []);
  const holder: { relay?: HubRelay } = {};
  const subscriber = createProfileUsageHandlers({
    profiles: () => profiles,
    store: () => store,
    refresh: () => refresh,
    candidates: () => new Map(),
    send: (id, message) => holder.relay?.sendRaw(id, message) ?? false,
  });
  const scope = new RemotePolicyScope(
    () => profiles,
    () => readProfileSidecar(new SessionProfilesFile(root)),
  );
  const hub = await resumedHub(
    {
      remotePolicy: {
        sessionStore: sessions,
        snapshot: () => ({ profiles: scope.profiles(), sidecar: scope.sidecar() }),
        run: (action, snapshot) => scope.run(action, snapshot),
      },
    },
    {
      events: {
        onProfileUsageRequest: subscriber.onProfileUsageRequest,
        onProfileUsageRefreshRequest: subscriber.onProfileUsageRefreshRequest,
        onDisconnect: subscriber.forget,
        onSessionListRequest: (id, request) => {
          // Deliberately include a stale, now-hidden wait in the upstream list.
          holder.relay?.sendRaw(id, createSessionListResponse(fixtureEntries, request));
        },
      },
    },
  );
  cleanup.push(hub.cleanup);
  holder.relay = hub.relay;
  const request = createProfileUsageRequest();
  expect(await hub.exchange(request)).toMatchObject({
    type: 'ack',
    ack: { messageId: request.id },
  });
  expect(await hub.exchange(createPong(request.id))).toMatchObject({
    type: 'profile_usage_response',
    requestId: request.id,
    profiles: [{ id: 'default' }, { id: 'work' }],
  });
  store.mergeClaude('work', 0, { fiveHour: { capturedAt: Date.now(), usedPercentage: 11 } });
  subscriber.tick();
  expect(await hub.exchange(createPong(request.id))).toMatchObject({
    type: 'profile_usage_update',
    profiles: [{ id: 'default' }, { id: 'work', windows: [{ usedPercent: 11 }] }],
  });
  const list = await hub.exchange(createSessionListRequest());
  expect(list).toMatchObject({
    type: 'session_list_response',
    sessions: [
      { profile: { id: 'work' }, limitWait: { since: 1767225600000, continuesAt: 1767236400000 } },
    ],
  });
  profiles = parseProfiles({ hidden });
  subscriber.tick();
  expect(await hub.exchange(createPong(request.id))).toMatchObject({
    type: 'profile_usage_update',
    profiles: [{ id: 'default' }],
  });
}, 20000);

test('the relay counts a catalog application until its wait has finished', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hub = await resumedHub(
    {},
    {
      clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
      events: {
        async onSessionChoicesRequest() {
          entered.resolve();
          await release.promise;
        },
      },
    },
  );
  try {
    // Read the real application's accounting while the owned handler is paused.
    const relay = hub.relay as unknown as {
      peers: ReadonlyMap<string, { pendingApplications: number }>;
    };
    const request = createSessionChoicesRequest('default', 'codex');
    await hub.send(request);
    await entered.promise;
    expect(await hub.receive()).toMatchObject({ type: 'ack' });
    expect([...relay.peers.values()].map((peer) => peer.pendingApplications)).toEqual([1]);
    release.resolve();
    const deadline = performance.now() + 2000;
    while ([...relay.peers.values()].some((peer) => peer.pendingApplications !== 0)) {
      if (performance.now() >= deadline) throw new Error('Relay did not release the application');
      await Bun.sleep(5);
    }
  } finally {
    release.resolve();
    await hub.cleanup();
  }
}, 15000);

for (const revoke of [false, true]) {
  test(`a later Relay catalog check ${revoke ? 'observes revocation' : 'waits while grants are unreadable'}`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const hub = await resumedHub(
      {},
      {
        clientCapabilities: [SESSION_CONTROLS_CAPABILITY],
        events: {
          async onSessionChoicesRequest(...args) {
            try {
              await onSessionChoicesRequest?.(...args);
            } finally {
              finished.resolve();
            }
          },
        },
      },
    );
    let sends = 0;
    const { onSessionChoicesRequest } = createCreateSessionHandlers({
      harnesses: new HarnessRegistry({}),
      choices: Object.assign(
        async () => {
          entered.resolve();
          await release.promise;
          return { status: 'listed' as const, models: [], observedAt: now() };
        },
        { noteProfileCheck() {} },
      ),
      liveSessionsRegistry: new SessionRegistryFile(path.join(hub.dir, 'owned-live')),
      spawningPorts: new Set(),
      basePort: 19820,
      portRange: 10,
      bindHost: '127.0.0.1',
      inheritedArgs: () => [],
      profiles: () => ({ entries: {}, notices: [] }),
      sidecar: () => ({ ok: true, entries: {} }),
      resumeOwner: () => null,
      send: (cid, frame) => {
        sends++;
        return hub.relay.sendRaw(cid, frame);
      },
    });
    try {
      const request = createSessionChoicesRequest('default', 'codex');
      await hub.send(request);
      await entered.promise;
      expect(await hub.receive()).toMatchObject({ type: 'ack', ack: { messageId: request.id } });
      if (revoke) {
        expect(hub.trust.removeAuthorizedKey(hub.device.fingerprint)).toBe(true);
        release.resolve();
        await finished.promise;
        expect(sends).toBe(0);
        await hub.closed;
      } else {
        const grants = path.join(hub.dir, 'authorized_keys.json');
        const original = fs.readFileSync(grants);
        fs.writeFileSync(grants, '{');
        release.resolve();
        const deadline = performance.now() + 1000;
        while (!hub.logs.some((line) => line.includes('store unreadable; waiting'))) {
          if (performance.now() >= deadline)
            throw new Error('Later check did not see the unreadable grant store');
          await Bun.sleep(5);
        }
        fs.writeFileSync(grants, original);
        expect(await hub.receive()).toMatchObject({
          type: 'session_choices_response',
          requestId: request.id,
          status: 'listed',
        });
      }
    } finally {
      release.resolve();
      await hub.cleanup();
    }
  }, 15000);
}
