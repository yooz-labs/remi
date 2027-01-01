/**
 * Tests for the harness-neutral `session_controls_update_request` handler, ADR 0055 authority,
 * ADR 0056 route eligibility, shared profile `modelCatalog` validation, per-connection rate
 * limiting (8 per 15s), single-requester delivery, and Connection `.catch` authorization guard.
 */

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type ProtocolMessage,
  SESSION_CONTROLS_CAPABILITY,
  SESSION_CONTROLS_UPDATE_CAPABILITY,
  type SessionControlsUpdateResultMessage,
  type SessionModelChoice,
  type UUID,
  createAuthResponse,
  createHello,
  createIdentity,
  createSessionControlsUpdateRequest,
  fromBase64,
  generateId,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter.ts';
import { MessageAPI } from '../../src/api/message-api.ts';
import { Authenticator } from '../../src/auth/authenticator.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { SessionComposerService } from '../../src/cli/handlers/composer-events.ts';
import { createSessionControlsUpdateHandlers } from '../../src/cli/handlers/session-controls-update-events.ts';
import type { RegisteredHarnessSession } from '../../src/harness/types.ts';
import { PTYSession } from '../../src/pty/pty-session.ts';
import { Connection, type ConnectionTransport } from '../../src/server/connection.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistry, normalizeHarnessSession } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { reserveRange } from '../session/port-test-helpers.ts';

const MODELS: readonly SessionModelChoice[] = [
  {
    id: 'sonnet',
    label: 'Claude Sonnet',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    isDefault: false,
  },
  {
    id: 'legacy-haiku',
    label: 'Legacy Haiku',
    efforts: [],
    defaultEffort: null,
    isDefault: false,
  },
];

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for condition');
    await Bun.sleep(10);
  }
}

async function createDirectHarnessFixture(options: {
  authEnabled: boolean;
  canUpdate?: () => boolean;
  beforeCatalog?: () => Promise<void>;
  catalogModels?: readonly SessionModelChoice[];
  filterChoices?: (models: readonly SessionModelChoice[]) => readonly SessionModelChoice[];
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-ctrl-update-'));
  const identityStore = new IdentityStore(path.join(dir, 'auth'));
  await identityStore.generate();
  const serverIdentity = await identityStore.unlock();
  const device = await createIdentity();
  const unlockedDevice = await unlockIdentity(device);
  await identityStore.addAuthorizedKey(device.publicKey, 'test-device');

  const sessionId = generateId();
  const bindingId = generateId();
  const registry = new SessionRegistry();
  const store = new SessionStore(path.join(dir, 'sessions.json'));
  const bindings = new SessionBindingStore(store);
  bindings.preAssign({
    remiSessionId: sessionId,
    claudeSessionId: bindingId,
    projectPath: dir,
    port: 19840,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    exitedAt: null,
    exitCode: null,
  });

  const pty = new PTYSession();
  Object.defineProperty(pty, 'isRunning', { get: () => true });
  const updateCalls: Array<{ model?: string | undefined; effort?: string | null | undefined }> = [];
  const harnessSession: RegisteredHarnessSession = normalizeHarnessSession({
    pty,
    decisions: {
      answerValidity: () => ({ kind: 'closed' }),
      answerHeld: () => 'unknown',
      retireQuestion: () => {},
      isHeld: () => false,
      hasMainHold: () => false,
      hasOpenHookPrompt: () => false,
      noteTerminalEscape: () => {},
      forceRelease: () => ({ resolved: 0 }),
    },
    canUpdateSessionControls: options.canUpdate ?? (() => true),
    ...(options.filterChoices && { filterSessionControlsChoices: options.filterChoices }),
    updateSessionControls: async (req, guard) => {
      if (!guard()) return { outcome: 'refused', code: 'not_attached' };
      let ran = false;
      let ok = false;
      if (req.commit) {
        ok = req.commit(() => {
          ran = true;
          updateCalls.push({ model: req.model, effort: req.effort });
        });
      } else {
        ran = true;
        updateCalls.push({ model: req.model, effort: req.effort });
        ok = true;
      }
      if (!ok || !ran) return { outcome: 'refused', code: 'not_attached' };
      return {
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: {
          model: { id: req.model ?? 'sonnet' },
          ...(typeof req.effort === 'string' && { effort: req.effort }),
        },
      };
    },
    start: async () => {},
    dispose: () => {},
  });
  registry.registerSession(sessionId, dir, harnessSession, new MessageAPI({ sessionId }));

  let nowMs = 1000;
  let ownerRevision = 'rev-1';
  const adapterRef: { current?: WebSocketAdapter } = {};

  const composerService = new SessionComposerService({
    authEnabled: options.authEnabled,
    modelCatalog: {
      owner: (sid, _harness, conversation) =>
        sid === sessionId && conversation === bindingId
          ? { id: 'default', revision: ownerRevision }
          : undefined,
      choices: Object.assign(
        async () => {
          await options.beforeCatalog?.();
          return {
            status: 'listed' as const,
            observedAt: new Date().toISOString(),
            models: options.catalogModels ?? MODELS,
          };
        },
        { noteProfileCheck: () => {} },
      ),
    },
    identityStore,
    sessions: registry,
    bindings,
    harnessFor: (sid) => (sid === sessionId ? harnessSession : undefined),
    directAdapter: () => adapterRef.current,
  });

  const sentByConn = new Map<UUID, ProtocolMessage[]>();
  const handlers = createSessionControlsUpdateHandlers({
    sessionRegistry: registry,
    bindingStore: bindings,
    harnessSessionFor: (sid) => (sid === sessionId ? harnessSession : undefined),
    capture: (connId, sid) => composerService.captureControlsUpdate(connId, sid),
    send: (connId, msg) => {
      const list = sentByConn.get(connId) ?? [];
      list.push(msg);
      sentByConn.set(connId, list);
      adapterRef.current?.sendRaw(connId, msg);
    },
    monotonicNow: () => nowMs,
  });

  const port = await reserveRange(1);
  const connectedIds: UUID[] = [];
  const adapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port,
      ...(options.authEnabled && {
        authenticator: new Authenticator({ identity: serverIdentity, identityStore }),
      }),
    },
    {
      onConnect: (id) => {
        connectedIds.push(id);
        registry.attachConnection(sessionId, id);
      },
      onDisconnect: (id) => {
        handlers.forgetConnection(id);
        registry.detachConnection(id);
      },
      onSessionControlsUpdate: (id, req) => handlers.onSessionControlsUpdate(id, req),
    },
  );
  adapterRef.current = adapter;
  await adapter.start();

  async function openClient(clientCapabilities: readonly string[]) {
    const received: ProtocolMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const beforeCount = connectedIds.length;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws connect timeout')), 4000);
      ws.addEventListener('open', () => {
        if (!options.authEnabled) {
          ws.send(serialize(createHello(generateId(), '0.0.0-test', { clientCapabilities })));
        }
      });
      ws.addEventListener('message', async (event) => {
        const msg = JSON.parse(String(event.data)) as ProtocolMessage;
        received.push(msg);
        if (msg.type === 'auth_challenge') {
          const sig = await sign(unlockedDevice.privateKey, fromBase64(msg.challenge));
          ws.send(
            serialize(
              createAuthResponse(unlockedDevice.publicKeyRaw, sig, unlockedDevice.fingerprint),
            ),
          );
        } else if (msg.type === 'auth_result' && msg.success) {
          ws.send(serialize(createHello(generateId(), '0.0.0-test', { clientCapabilities })));
        }
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('ws error'));
      });
      void waitFor(() => connectedIds.length > beforeCount).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const connectionId = connectedIds[connectedIds.length - 1] as UUID;
    return {
      ws,
      connectionId,
      received,
      sendUpdate: async (opts: { model?: string; effort?: string | null }) => {
        const req = createSessionControlsUpdateRequest(sessionId, opts);
        ws.send(serialize(req));
        await waitFor(() =>
          received.some(
            (m) => m.type === 'session_controls_update_result' && m.requestId === req.id,
          ),
        );
        return received.find(
          (m): m is SessionControlsUpdateResultMessage =>
            m.type === 'session_controls_update_result' && m.requestId === req.id,
        );
      },
    };
  }

  return {
    dir,
    sessionId,
    bindingId,
    identityStore,
    unlockedDevice,
    registry,
    bindings,
    composerService,
    handlers,
    updateCalls,
    sentByConn,
    openClient,
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
    rotateProfileRevision: () => {
      ownerRevision = 'rev-2';
    },
    cleanup: async () => {
      await adapter?.stop();
      await registry.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('session_controls_update_events handler', () => {
  test('signed direct with session_controls opts in, validates catalog, enforces rate limit (8/15s), and delivers only to requester', async () => {
    const f = await createDirectHarnessFixture({ authEnabled: true });
    const requester = await f.openClient([SESSION_CONTROLS_CAPABILITY]);
    const bystander = await f.openClient([SESSION_CONTROLS_CAPABILITY]);
    const noOptIn = await f.openClient([]);
    try {
      expect(f.composerService.canUpdateControlsFor(requester.connectionId, f.sessionId)).toBe(
        true,
      );
      expect(f.composerService.modelSelectionFor(requester.connectionId, f.sessionId)).toBe(
        'thread',
      );
      expect(f.composerService.canUpdateControlsFor(noOptIn.connectionId, f.sessionId)).toBe(false);
      expect(
        f.composerService.modelSelectionFor(noOptIn.connectionId, f.sessionId),
      ).toBeUndefined();

      // Valid update (count 1)
      const ok = await requester.sendUpdate({ model: 'sonnet', effort: 'high' });
      expect(ok).toMatchObject({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'sonnet' }, effort: 'high' },
      });
      // Single-requester delivery: bystander never receives requester's result.
      expect(bystander.received.some((m) => m.type === 'session_controls_update_result')).toBe(
        false,
      );

      // Invalid model -> refused/invalid_selection (count 2)
      expect(await requester.sendUpdate({ model: 'unknown' })).toMatchObject({
        outcome: 'refused',
        code: 'invalid_selection',
      });

      // Invalid effort for sonnet -> refused/invalid_selection (count 3)
      expect(await requester.sendUpdate({ model: 'sonnet', effort: 'ultra' })).toMatchObject({
        outcome: 'refused',
        code: 'invalid_selection',
      });

      // null effort on effort-bearing model -> refused/invalid_selection (count 4)
      expect(await requester.sendUpdate({ model: 'sonnet', effort: null })).toMatchObject({
        outcome: 'refused',
        code: 'invalid_selection',
      });

      // null effort on effort-less model -> accepted (count 5)
      expect(await requester.sendUpdate({ model: 'legacy-haiku', effort: null })).toMatchObject({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'legacy-haiku' } },
      });

      // Exhaust remaining 3 of 8 quota (counts 6, 7, 8)
      for (let i = 0; i < 3; i++) {
        expect(await requester.sendUpdate({ model: 'sonnet', effort: 'low' })).toMatchObject({
          outcome: 'accepted',
        });
      }

      // 9th request within 15s -> refused/busy!
      expect(await requester.sendUpdate({ model: 'sonnet', effort: 'medium' })).toMatchObject({
        outcome: 'refused',
        code: 'busy',
      });

      // Advance clock past 15s window -> accepted again!
      f.advanceTime(15_001);
      expect(await requester.sendUpdate({ model: 'sonnet', effort: 'medium' })).toMatchObject({
        outcome: 'accepted',
      });
    } finally {
      requester.ws.close();
      bystander.ws.close();
      noOptIn.ws.close();
      await f.cleanup();
    }
  });

  test('--no-auth local route is refused as unsupported and never gets thread capability (ADR 0056)', async () => {
    const f = await createDirectHarnessFixture({ authEnabled: false });
    const localClient = await f.openClient([SESSION_CONTROLS_CAPABILITY]);
    try {
      expect(f.composerService.canUpdateControlsFor(localClient.connectionId, f.sessionId)).toBe(
        false,
      );
      expect(
        f.composerService.modelSelectionFor(localClient.connectionId, f.sessionId),
      ).toBeUndefined();
      const res = await localClient.sendUpdate({ model: 'sonnet', effort: 'high' });
      expect(res).toMatchObject({ outcome: 'refused', code: 'unsupported' });
      expect(f.updateCalls).toEqual([]);
    } finally {
      localClient.ws.close();
      await f.cleanup();
    }
  });

  test('revoking grant or changing profile revision during async catalog read prevents side effect and reply', async () => {
    let releaseCatalog!: () => void;
    const enteredCatalog = Promise.withResolvers<void>();
    const holdCatalog = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const f = await createDirectHarnessFixture({
      authEnabled: true,
      beforeCatalog: async () => {
        enteredCatalog.resolve();
        await holdCatalog;
      },
    });
    const client = await f.openClient([SESSION_CONTROLS_CAPABILITY]);
    try {
      const req = createSessionControlsUpdateRequest(f.sessionId, {
        model: 'sonnet',
        effort: 'high',
      });
      client.ws.send(serialize(req));
      await enteredCatalog.promise;
      // Revoke the device's grant while catalog read is in flight.
      f.identityStore.removeAuthorizedKey(f.unlockedDevice.fingerprint);
      releaseCatalog();
      await Bun.sleep(100);
      // Zero side effects AND zero reply delivered to revoked device (ADR 0055).
      expect(f.updateCalls).toEqual([]);
      expect(
        client.received.some(
          (m) => m.type === 'session_controls_update_result' && m.requestId === req.id,
        ),
      ).toBe(false);
    } finally {
      client.ws.close();
      await f.cleanup();
    }
  });

  test('profile revision change during async catalog read refuses with binding_changed', async () => {
    let releaseCatalog!: () => void;
    const enteredCatalog = Promise.withResolvers<void>();
    const holdCatalog = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const f = await createDirectHarnessFixture({
      authEnabled: true,
      beforeCatalog: async () => {
        enteredCatalog.resolve();
        await holdCatalog;
      },
    });
    const client = await f.openClient([SESSION_CONTROLS_CAPABILITY]);
    try {
      const pending = client.sendUpdate({ model: 'sonnet', effort: 'high' });
      await enteredCatalog.promise;
      f.rotateProfileRevision();
      releaseCatalog();
      expect(await pending).toMatchObject({ outcome: 'refused', code: 'binding_changed' });
      expect(f.updateCalls).toEqual([]);
    } finally {
      client.ws.close();
      await f.cleanup();
    }
  });

  test('Connection.handleSessionControlsUpdateRequest suppresses .catch reply if grant was revoked', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-conn-catch-'));
    try {
      const store = new IdentityStore(dir);
      await store.generate();
      const serverIdentity = await store.unlock();
      const client = await createIdentity();
      await store.addAuthorizedKey(client.publicKey, 'device');
      const unlocked = await unlockIdentity(client);
      const sent: Record<string, unknown>[] = [];
      const transport: ConnectionTransport = {
        readyState: WebSocket.OPEN,
        send: (data: string) => sent.push(JSON.parse(data) as Record<string, unknown>),
        close: () => {},
      };
      let markEntered!: () => void;
      let markThrew!: () => void;
      let markErrorObserved!: (err: Error) => void;
      const entered = new Promise<void>((r) => {
        markEntered = r;
      });
      const threw = new Promise<void>((r) => {
        markThrew = r;
      });
      const errorObserved = new Promise<Error>((r) => {
        markErrorObserved = r;
      });
      const conn = new Connection(
        transport,
        {
          onSessionControlsUpdate: async () => {
            markEntered();
            store.removeAuthorizedKey(unlocked.fingerprint);
            markThrew();
            throw new Error('simulated failure after revocation');
          },
          onError: (err) => {
            markErrorObserved(err);
          },
        },
        {
          skipHelloAck: true,
          authenticator: new Authenticator({ identity: serverIdentity, identityStore: store }),
        },
      );
      const challenge = sent.find((m) => m['type'] === 'auth_challenge') as { challenge: string };
      conn.handleMessage(
        serialize(
          createAuthResponse(
            unlocked.publicKeyRaw,
            await sign(unlocked.privateKey, fromBase64(challenge.challenge)),
            unlocked.fingerprint,
          ),
        ),
      );
      await waitFor(() => conn.connectionState === 'connecting');
      conn.handleMessage(
        serialize(
          createHello(generateId(), '0.0.0-test', {
            clientCapabilities: [SESSION_CONTROLS_CAPABILITY, SESSION_CONTROLS_UPDATE_CAPABILITY],
          }),
        ),
      );
      const req = createSessionControlsUpdateRequest(generateId(), { model: 'sonnet' });
      conn.handleMessage(serialize(req));
      await entered;
      await threw;
      const observedError = await errorObserved;
      expect(observedError.message).toBe('simulated failure after revocation');
      expect(sent.some((m) => m['type'] === 'session_controls_update_result')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('handler suppresses replies silently when capture returns suppress or throws', async () => {
    const sent: ProtocolMessage[] = [];
    const sessionId = generateId();
    const connId = generateId();
    const registry = new SessionRegistry();
    const store = new SessionStore(
      path.join(os.tmpdir(), `p2-suppress-${sessionId.slice(0, 6)}.json`),
    );
    const bindings = new SessionBindingStore(store);

    const suppressed = createSessionControlsUpdateHandlers({
      sessionRegistry: registry,
      bindingStore: bindings,
      harnessSessionFor: () => undefined,
      capture: () => ({ kind: 'suppress' }),
      send: (_cid, msg) => sent.push(msg),
    });
    await suppressed.onSessionControlsUpdate(
      connId,
      createSessionControlsUpdateRequest(sessionId, { model: 'sonnet' }),
    );
    expect(sent).toEqual([]);

    const throwing = createSessionControlsUpdateHandlers({
      sessionRegistry: registry,
      bindingStore: bindings,
      harnessSessionFor: () => undefined,
      capture: () => {
        throw new Error('store unreadable');
      },
      send: (_cid, msg) => sent.push(msg),
    });
    await throwing.onSessionControlsUpdate(
      connId,
      createSessionControlsUpdateRequest(sessionId, { model: 'sonnet' }),
    );
    expect(sent).toEqual([]);
  });

  test('switching to an effort-less model with effort omitted passes effort: null to updateSessionControls', async () => {
    const f = await createDirectHarnessFixture({ authEnabled: true });
    const client = await f.openClient([
      SESSION_CONTROLS_CAPABILITY,
      SESSION_CONTROLS_UPDATE_CAPABILITY,
    ]);
    try {
      const res = await client.sendUpdate({ model: 'legacy-haiku' });
      expect(res).toMatchObject({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'legacy-haiku' } },
      });
      expect(f.updateCalls).toEqual([{ model: 'legacy-haiku', effort: null }]);
    } finally {
      client.ws.close();
      await f.cleanup();
    }
  });
});
