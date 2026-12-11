import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ProfileUsageWindow, createIdentity, generateId, relayV2 } from '@remi/shared';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.ts';
import { deliverProfileUsageWarning } from '../../src/notifications/profile-usage-warning.ts';
import { DEFAULT_PUSH_PREFERENCES } from '../../src/notifications/push-preferences.ts';
import { SecurePushContexts } from '../../src/notifications/secure-push-contexts.ts';
import { SecurePushService } from '../../src/notifications/secure-push-service.ts';
import { SecurePushStore } from '../../src/notifications/secure-push-store.ts';
import { SecurePushTransport } from '../../src/notifications/secure-push-transport.ts';
import { usageWarningCollapseId, warningWindow } from '../../src/notifications/usage-warning.ts';
import type { Profiles } from '../../src/profiles/profile-config.ts';
import { usageKey } from '../../src/profiles/usage-key.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';

const base = {
  id: 'codex:bucket:private_bucket_marker:primary',
  source: 'codex' as const,
  observedAt: 1767225600000,
  lengthMinutes: 300,
  usedPercent: 97,
};

test('both actual push senders carry identical informational text and keyed collapse bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-usage-warning-'));
  const secureDir = path.join(root, 'secure');
  const legacyDir = path.join(root, 'legacy');
  for (const directory of [secureDir, legacyDir]) fs.mkdirSync(directory, { mode: 0o700 });
  const logs: string[] = [];
  const legacy: Record<string, unknown>[] = [];
  const sealed: relayV2.PushSubmit[] = [];
  const { signer } = await relayV2.generateIdentity();
  const rid = Buffer.from(await relayV2.ridOf(signer.publicKey)).toString('hex');
  const recipient = await relayV2.generateEcPair(true);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === '/push') {
        legacy.push((await request.json()) as Record<string, unknown>);
        return Response.json({ success: true });
      }
      const submitted = relayV2.decodePushSubmit(await request.text());
      const { requestDigest } = await relayV2.verifyPushSubmit(
        submitted,
        { rid, audience: server.url.origin },
        Math.floor(Date.now() / 1000),
      );
      sealed.push(submitted);
      return new Response(
        relayV2.encodePushSubmitResult({ v: 2, requestDigest, outcome: 'accepted' }),
      );
    },
  });
  const registry = new SessionRegistry({ orphanTimeoutMs: 4000 });
  try {
    const trust = new IdentityStore(secureDir);
    const device = await createIdentity();
    await trust.addAuthorizedKey(device.publicKey, 'isolated recipient');
    await new RelayDeviceStore(secureDir, trust).add(device.publicKey, 'isolated recipient');
    const subscriptions = new SecurePushStore(secureDir, trust);
    const authority = subscriptions.captureAuthority(device.publicKey);
    if (!authority) throw new Error('missing isolated enrollment');
    const registration = {
      token: 'ab'.repeat(32),
      environment: 'sandbox' as const,
      keyVersion: 1,
      pushPublicKey: relayV2.b64u(recipient.publicKey),
    };
    await subscriptions.register(authority, registration);
    const contexts = new SecurePushContexts({
      questionFor: () => null,
      validityFor: () => ({ kind: 'closed' }),
    });
    const service = new SecurePushService({
      store: subscriptions,
      contexts,
      transport: SecurePushTransport.forOwnedLoopbackTest({
        store: subscriptions,
        signer,
        audience: server.url.origin,
        ownedOrigin: server.url.origin,
      }),
      machinePublicKey: relayV2.b64u(signer.publicKey),
      rid,
      log: (line) => logs.push(line),
    });
    const id = generateId();
    const newDispatcher = (legacyOnly: boolean) =>
      new NotificationDispatcher(
        {
          sessionRegistry: registry,
          deviceTokens: new Map(
            legacyOnly
              ? [
                  [
                    'synthetic-device',
                    {
                      token: 'synthetic-device',
                      platform: 'ios',
                      connectionId: id,
                      registeredAt: Date.now(),
                      pushPrefs: { ...DEFAULT_PUSH_PREFERENCES, usageWarning: true },
                    },
                  ],
                ]
              : [],
          ),
          pushConfig: () => ({
            signalingUrl: server.url.origin,
            legacyEnabled: legacyOnly,
            pushSecret: 'isolated-test-placeholder',
            authorityDirectory: legacyDir,
          }),
          getPrimarySessionId: () => id,
          ...(!legacyOnly && { securePush: service.forRuntime(contexts.begin(id)) }),
        },
        id,
      );
    const store = new UsageStore(legacyDir);
    const key = usageKey(legacyDir, store.rootIdentity());
    const profile = 'private-profile-marker';
    const window = { ...base, resetsAt: 1767243600 };
    const collapseId = usageWarningCollapseId(key, profile, window.id);
    const claim = (reading: typeof window) =>
      store.claimWarning(profile, () => ({
        windows: [reading],
        winner: reading,
        warn: 90,
      }));
    const first = claim(window);
    if (!first) throw new Error('missing first warning claim');
    const input = { ...first, label: 'Work', collapseId };
    expect(await newDispatcher(false).pushUsageWarning(input)).toBe('no_channel');
    await subscriptions.register(authority, { ...registration, pushPrefs: { usageWarning: true } });
    expect(await newDispatcher(true).pushUsageWarning(input)).toBe('pushed');
    expect(await newDispatcher(false).pushUsageWarning(input)).toBe('pushed');
    const expected = {
      title: 'Work: usage warning',
      body: 'Codex 5-hour window 97% used; resets 2026-01-01 05:00:00 UTC',
    };
    expect(legacy).toEqual([
      {
        token: 'synthetic-device',
        kind: 'usage_warning',
        questionId: collapseId,
        ...expected,
      },
    ]);
    const opened = async (index: number) => {
      const submitted = sealed[index];
      if (!submitted) throw new Error('missing local sealed submission');
      return relayV2.openPushContent(
        recipient,
        {
          v: 2,
          rid,
          collapseId: submitted.collapseId,
          sealed: submitted.sealed,
        },
        {
          machinePublicKey: submitted.machinePublicKey,
          devicePublicKey: submitted.devicePublicKey,
          pushPublicKey: registration.pushPublicKey,
          keyVersion: 1,
        },
        Math.floor(Date.now() / 1000),
      );
    };
    expect(await opened(0)).toMatchObject({
      content: { kind: 'usage_warning', revision: 1, collapseId },
      payload: { type: 'informational', actionable: false, sessionId: null, ...expected },
    });
    expect((await opened(0)).payload).toEqual({
      type: 'informational',
      actionable: false,
      sessionId: null,
      ...expected,
    });
    expect(claim(window)).toBeUndefined();
    const later = claim({
      ...window,
      observedAt: window.observedAt + 10,
      resetsAt: window.resetsAt + 18000,
    });
    if (!later) throw new Error('missing next reset claim');
    expect(
      await newDispatcher(false).pushUsageWarning({ ...later, label: 'Work', collapseId }),
    ).toBe('pushed');
    expect((await opened(1)).content).toMatchObject({ revision: 2, collapseId });
    await subscriptions.register(authority, {
      ...registration,
      pushPrefs: { usageWarning: false },
    });
    expect(await newDispatcher(false).pushUsageWarning({ ...input, revision: 3 })).toBe(
      'no_channel',
    );
    expect(legacy).toHaveLength(1);
    expect(sealed).toHaveLength(2);
    expect(relayV2.fromB64u(collapseId)).toHaveLength(16);
    expect(
      new Set([
        collapseId,
        usageWarningCollapseId(key, 'other', window.id),
        usageWarningCollapseId(key, profile, 'codex:secondary'),
        usageWarningCollapseId(new Uint8Array(32), profile, window.id),
      ]).size,
    ).toBe(4);
    const privacy = JSON.stringify({
      legacy,
      opened: await opened(0),
      logs,
      projected: store.read(profile),
    });
    for (const marker of [profile, 'private_bucket_marker', id, 'isolated-test-placeholder'])
      expect(privacy).not.toContain(marker);
    const dispatcher = fs.readFileSync(
      new URL('../../src/notifications/notification-dispatcher.ts', import.meta.url),
      'utf8',
    );
    expect(dispatcher.match(/buildUsageWarningText\(/g)).toHaveLength(1);
    console.log('Local legacy and decrypted sealed warning text and collapse IDs are equal');
  } finally {
    server.stop(true);
    await registry.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test('a persisted unknown stretch rearms below threshold; revisions survive retries and restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-warning-claims-'));
  try {
    const claim = (window: ProfileUsageWindow, second?: ProfileUsageWindow) => {
      const windows = second ? [window, second] : [window];
      return new UsageStore(dir).claimWarning('work', () => ({
        windows,
        winner: warningWindow(windows, 90, 1),
        warn: 90,
      }));
    };
    expect(claim(base)?.revision).toBe(1);
    expect(claim({ ...base, observedAt: base.observedAt + 1 })).toBeUndefined();
    expect(claim({ ...base, observedAt: base.observedAt + 2, usedPercent: 89 })).toBeUndefined();
    expect(claim(base)).toBeUndefined();
    expect(claim({ ...base, observedAt: base.observedAt + 3 })?.revision).toBe(2);
    new UsageStore(dir).releaseWarning('work', base.id, 2);
    expect(claim({ ...base, observedAt: base.observedAt + 3 })?.revision).toBe(3);
    expect(
      claim(
        { ...base, observedAt: base.observedAt + 4 },
        {
          ...base,
          id: 'codex:alpha',
          resetsAt: 2,
        },
      )?.window.id,
    ).toBe('codex:alpha');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('different processes contend for one warning and a known period stays claimed through an unknown dip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-warning-contention-'));
  const worker = path.join(dir, 'claim.ts');
  const module = new URL('../../src/profiles/usage-store.ts', import.meta.url).pathname;
  const window = { ...base, resetsAt: 1767243600 };
  fs.writeFileSync(
    worker,
    `
import { UsageStore } from ${JSON.stringify(module)};
import { writeFileSync } from 'node:fs';
const dir = process.argv[2]!;
const store = new UsageStore(dir);
writeFileSync(dir + '/' + process.argv[3], '');
await new Response(Bun.stdin.stream()).text();
const window = ${JSON.stringify(window)};
console.log(store.claimWarning('work', () => ({ windows: [window], winner: window, warn: 90 }))?.revision ?? 0);
`,
  );
  const children = ['first', 'second'].map((id) =>
    Bun.spawn([process.execPath, worker, dir, id], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  );
  try {
    const deadline = Date.now() + 3000;
    while (!['first', 'second'].every((id) => fs.existsSync(path.join(dir, id)))) {
      if (Date.now() >= deadline) throw new Error('warning workers did not reach the barrier');
      await Bun.sleep(10);
    }
    for (const child of children) child.stdin.end();
    const results = await Promise.all(
      children.map(async (child) => {
        const result = (await new Response(child.stdout).text()).trim();
        expect(await child.exited).toBe(0);
        return result;
      }),
    );
    expect(results.sort()).toEqual(['0', '1']);
    const store = new UsageStore(dir);
    const claim = (reading: ProfileUsageWindow) =>
      store.claimWarning('work', () => ({
        windows: [reading],
        winner: warningWindow([reading], 90, 1),
        warn: 90,
      }));
    expect(claim({ ...base, observedAt: base.observedAt + 1, usedPercent: 75 })).toBeUndefined();
    expect(claim({ ...window, observedAt: base.observedAt + 2 })).toBeUndefined();
    expect(
      claim({ ...window, observedAt: base.observedAt + 3, resetsAt: window.resetsAt + 100 })
        ?.revision,
    ).toBe(2);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('warning delivery retains accepted or uncertain claims and releases refusals or changed policy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-warning-delivery-'));
  const registry = new SessionRegistry({ orphanTimeoutMs: 4000 });
  const store = new UsageStore(root);
  let calls = 0;
  let status = 200;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      await request.json();
      calls++;
      return Response.json({}, { status });
    },
  });
  try {
    const id = generateId();
    for (const [name, response, recipients, change, sent, retained] of [
      ['accepted', 200, true, null, 1, true],
      ['rejected', 400, true, null, 1, false],
      ['uncertain', 503, true, null, 1, true],
      ['empty', 200, false, null, 0, false],
      ['raised', 200, true, 'threshold', 0, false],
      ['hidden', 200, true, 'hidden', 0, false],
    ] as const) {
      calls = 0;
      status = response;
      store.mergeClaude(name, 0, { fiveHour: { usedPercentage: 97, capturedAt: Date.now() } });
      const dispatcher = new NotificationDispatcher(
        {
          sessionRegistry: registry,
          deviceTokens: new Map(
            recipients
              ? [
                  [
                    id,
                    {
                      token: 'owned-fixture',
                      platform: 'ios',
                      connectionId: id,
                      registeredAt: Date.now(),
                      pushPrefs: { ...DEFAULT_PUSH_PREFERENCES, usageWarning: true },
                    },
                  ],
                ]
              : [],
          ),
          pushConfig: () => ({
            signalingUrl: server.url.origin,
            legacyEnabled: true,
            pushSecret: 'fixture-placeholder',
            authorityDirectory: root,
          }),
          getPrimarySessionId: () => id,
        },
        id,
      );
      let reads = 0;
      const profiles = (): Profiles => {
        const recheck = ++reads > 1;
        return {
          notices: [],
          entries: {
            [name]: {
              label: 'Work',
              args: [],
              env: {},
              folders: [],
              revision: 'fixture',
              remoteSelectable: false,
              remoteVisible: !recheck || change !== 'hidden',
              thresholds: { warn: recheck && change === 'threshold' ? 98 : 90, offer: 99 },
            },
          },
        };
      };
      await deliverProfileUsageWarning(name, 'claude', {
        profiles,
        store: () => store,
        key: () => usageKey(root, store.rootIdentity()),
        dispatcher,
      });
      expect(calls, name).toBe(sent);
      const capturedAt = store.read(name).claude?.fiveHour?.capturedAt ?? 0;
      const window = { id: 'claude:fiveHour', usedPercent: 97, observedAt: capturedAt };
      const retry = store.claimWarning(name, () => ({
        windows: [window],
        winner: window,
        warn: 90,
      }));
      expect(retry?.revision, name).toBe(retained ? undefined : 2);
    }
  } finally {
    server.stop(true);
    await registry.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
