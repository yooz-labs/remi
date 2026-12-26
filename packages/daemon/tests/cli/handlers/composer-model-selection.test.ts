import { afterEach, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import {
  SESSION_CONTROLS_CAPABILITY,
  UNIFIED_COMPOSER_CAPABILITY,
  createDetachSession,
} from '@remi/shared';
import { HubRelay } from '../../../src/remote/hub-relay.ts';
import { paste, until } from '../../composer/fixture.ts';
import { connectDirect, connectRelay, newDevice } from '../../helpers/composer-client.ts';
import { type ComposerFixture, startComposerFixture } from '../../helpers/composer-fixture.ts';

const capabilities = [SESSION_CONTROLS_CAPABILITY];
const modelSelection = { model: 'gpt-probe-b' };
const content = 'First line\nSecond line';
const timeout = 30_000;
let fixture: ComposerFixture | undefined;
afterEach(async () => {
  await fixture?.stop();
  fixture = undefined;
}, timeout);

for (const mode of ['direct', 'relay'] as const) {
  test(
    `${mode} admits, correlates and deduplicates a selected send`,
    async () => {
      const device = await newDevice();
      fixture = await startComposerFixture({
        mode,
        harnesses: ['agy'],
        devices: [device.publicKeyRaw],
        modelChoices: true,
      });
      const child = fixture.child('agy');
      const relay =
        mode === 'relay'
          ? await connectRelay(fixture, device, { clientCapabilities: capabilities })
          : undefined;
      if (relay) expect(relay.hubAck?.composerModelSelection).toBe('relay');
      const client = await (relay?.open(child) ??
        connectDirect(fixture, child, { device, clientCapabilities: capabilities }));
      expect(client.ack?.composerModelSelection).toBe('message');
      const request = client.request(content, { modelSelection });
      const pending = client.submit(request);
      const bytes = `${paste(`/model ${modelSelection.model} ${content}`)}\r`;
      const early = await Promise.race([
        until(() => child.launched.bytes() === bytes, 'one selected write').then(() => undefined),
        pending,
      ]);
      if (early)
        throw new Error(
          JSON.stringify({
            early,
            requests: child.requests,
            childResults: child.results,
            hubLog: fixture.hubLog,
          }),
        );
      await child.launched.hook('PreInvocation', {
        invocationNum: 0,
        lastUserInput: content,
        modelName: modelSelection.model,
      });
      const accepted = await pending;
      expect(accepted).toMatchObject({
        outcome: 'accepted',
        delivery: 'started',
        observedModelSelection: modelSelection,
      });
      expect(await client.submit(request)).toEqual(accepted);
      const conflict = { ...request, modelSelection: { model: 'gpt-probe-a' } };
      await client.send(conflict);
      expect(await client.result(request, 2)).toMatchObject({
        outcome: 'uncertain',
        code: 'conflict',
      });
      expect(await child.written()).toBe(bytes);
      await child.launched.ended();

      expect(
        await client.submit(client.request(content, { modelSelection: { model: 'absent' } })),
      ).toMatchObject({ outcome: 'refused', code: 'unavailable' });
      expect(
        await client.submit(
          client.request(content, {
            binding: { ...request.binding, harnessSessionId: 'different' },
            modelSelection,
          }),
        ),
      ).toMatchObject({ outcome: 'refused', code: 'binding_changed' });
      expect(
        await client.submit(
          client.request(content, { modelSelection: { ...modelSelection, effort: 'high' } }),
        ),
      ).toMatchObject({ outcome: 'refused', code: 'unsupported' });
      expect(await child.written()).toBe(bytes);
      await client.close();
    },
    timeout,
  );
}

test(
  'an older Direct client and an auth-disabled route do not get a selected-send writer',
  async () => {
    const device = await newDevice();
    fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
    });
    const child = fixture.child('agy');
    const old = await connectDirect(fixture, child, { device });
    expect(old.ack?.composerModelSelection).toBeUndefined();
    expect(await old.submit(old.request(content, { modelSelection }))).toMatchObject({
      outcome: 'refused',
      code: 'unsupported',
    });
    expect(await child.written()).toBe('');
    await old.close();
    await fixture.stop();

    fixture = await startComposerFixture({
      mode: 'no-auth',
      harnesses: ['agy'],
      modelChoices: true,
    });
    const local = fixture.child('agy');
    const client = await connectDirect(fixture, local, { clientCapabilities: capabilities });
    expect(client.ack?.composerModelSelection).toBeUndefined();
    expect(await client.submit(client.request(content, { modelSelection }))).toMatchObject({
      outcome: 'refused',
      code: 'unsupported',
    });
    expect(await local.written()).toBe('');
    await client.close();
  },
  timeout,
);

test(
  'a revoked Direct grant after catalog wait cannot reach the PTY',
  async () => {
    const device = await newDevice();
    const catalog = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      beforeModelCatalog: () => {
        catalog.resolve();
        return release.promise;
      },
    });
    const child = fixture.child('agy');
    const client = await connectDirect(fixture, child, {
      device,
      clientCapabilities: capabilities,
    });
    const request = client.request(content, { modelSelection });
    const pending = client.submit(request);
    try {
      await catalog.promise;
      fixture.revoke();
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject({ outcome: 'refused', code: 'unavailable' });
    expect(await child.written()).toBe('');
    await client.close();
  },
  timeout,
);

test(
  'an attached relay child without model negotiation receives no selected frame',
  async () => {
    const device = await newDevice();
    fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      hub: { relay: HubRelay, capabilities: ['unified_composer', SESSION_CONTROLS_CAPABILITY] },
    });
    const child = fixture.child('agy');
    const relay = await connectRelay(fixture, device, { clientCapabilities: capabilities });
    expect(relay.hubAck?.composerModelSelection).toBe('relay');
    const client = await relay.open(child);
    expect(client.ack?.composerModelSelection).toBeUndefined();
    expect(await client.submit(client.request(content, { modelSelection }))).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(child.requests.composer).toBe(0);
    expect(await child.written()).toBe('');
    await client.close();
  },
  timeout,
);

test(
  'a binding replaced during the catalog read cannot be retargeted',
  async () => {
    const device = await newDevice();
    const catalog = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      beforeModelCatalog: () => {
        catalog.resolve();
        return release.promise;
      },
    });
    const child = fixture.child('agy');
    const client = await connectDirect(fixture, child, {
      device,
      clientCapabilities: capabilities,
    });
    const pending = client.submit(client.request(content, { modelSelection }));
    try {
      await catalog.promise;
      child.bindings.updateHarnessIdentity(
        child.sessionId,
        'agy',
        '019abcde-3333-7222-8333-444455556666',
      );
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject({ outcome: 'refused', code: 'unavailable' });
    expect(await child.written()).toBe('');
    await client.close();
  },
  timeout,
);

for (const older of ['client', 'hub'] as const) {
  test(
    `an older Relay ${older} cannot forward a raw selected submit`,
    async () => {
      const device = await newDevice();
      fixture = await startComposerFixture({
        mode: 'relay',
        harnesses: ['agy'],
        devices: [device.publicKeyRaw],
        modelChoices: true,
        ...(older === 'hub' && {
          hub: { relay: HubRelay, capabilities: [UNIFIED_COMPOSER_CAPABILITY] },
        }),
      });
      const child = fixture.child('agy');
      const relay = await connectRelay(fixture, device, {
        clientCapabilities: older === 'hub' ? capabilities : [],
      });
      expect(relay.hubAck).not.toHaveProperty('composerModelSelection');
      const client = await relay.open(child);
      expect(client.ack).not.toHaveProperty('composerModelSelection');
      const request = client.request(content, { modelSelection });
      await relay.raw(JSON.stringify(request));
      expect(await client.result(request, 0)).toMatchObject({
        outcome: 'refused',
        code: 'unavailable',
      });
      expect(child.requests.composer).toBe(0);
    },
    timeout,
  );
}

test(
  'a selected Relay send that loses its grant while listing never reaches the PTY',
  async () => {
    const device = await newDevice();
    const catalog = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      beforeModelCatalog: () => {
        catalog.resolve();
        return release.promise;
      },
    });
    const child = fixture.child('agy');
    const relay = await connectRelay(fixture, device, { clientCapabilities: capabilities });
    const client = await relay.open(child);
    const request = client.request(content, { modelSelection });
    await client.send(request);
    try {
      await catalog.promise;
      fixture.revoke();
    } finally {
      release.resolve();
    }
    await until(
      () => child.results.some((result) => result.requestId === request.id),
      'child refusal',
    );
    expect(child.results.find((result) => result.requestId === request.id)).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(await child.written()).toBe('');
  },
  timeout,
);

test(
  'a combined attachment and model choice is refused before catalog or attachment work',
  async () => {
    const device = await newDevice();
    let catalogReads = 0;
    fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      beforeModelCatalog: async () => {
        catalogReads += 1;
      },
    });
    const child = fixture.child('agy');
    const client = await connectDirect(fixture, child, {
      device,
      clientCapabilities: capabilities,
    });
    expect(
      await client.submit(
        client.request(content, {
          modelSelection,
          attachments: [Buffer.alloc(16).toString('base64url')],
        }),
      ),
    ).toMatchObject({ outcome: 'refused', code: 'unsupported' });
    expect(catalogReads).toBe(0);
    expect(await child.written()).toBe('');
    await client.close();
  },
  timeout,
);

for (const change of ['revision', 'hidden'] as const) {
  test(
    `a named Antigravity profile that becomes ${change === 'hidden' ? 'hidden' : 'stale'} during listing cannot write`,
    async () => {
      const device = await newDevice();
      const catalog = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let profile = {
        label: 'Workshop',
        revision: 'revision-one',
        remoteVisible: true,
        remoteSelectable: true,
        args: [],
        folders: [],
        env: {},
        agy: { dir: tmpdir(), expects: 'subscription' },
      };
      const agyProfile = { id: 'work', revision: profile.revision };
      fixture = await startComposerFixture({
        mode: 'direct',
        harnesses: ['agy'],
        devices: [device.publicKeyRaw],
        modelChoices: true,
        agyProfile,
        profiles: () => ({ entries: { work: profile }, notices: [] }),
        sidecar: (id) => ({
          ok: true,
          entries: { [id]: { profile: 'work', revision: agyProfile.revision } },
        }),
        beforeModelCatalog: () => {
          catalog.resolve();
          return release.promise;
        },
      });
      const child = fixture.child('agy');
      const client = await connectDirect(fixture, child, {
        device,
        clientCapabilities: capabilities,
      });
      expect(client.ack?.composerModelSelection).toBe('message');
      const pending = client.submit(client.request(content, { modelSelection }));
      try {
        await catalog.promise;
        profile =
          change === 'revision'
            ? { ...profile, revision: 'revision-two' }
            : { ...profile, remoteVisible: false };
      } finally {
        release.resolve();
      }
      expect(await pending).toMatchObject({ outcome: 'refused', code: 'unavailable' });
      expect(await child.written()).toBe('');
      await client.close();
    },
    timeout,
  );
}

test(
  'an unbound session acknowledgment does not advertise a model writer',
  async () => {
    const device = await newDevice();
    fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      unboundAgy: true,
    });
    const child = fixture.child('agy');
    const client = await connectDirect(fixture, child, {
      device,
      clientCapabilities: capabilities,
    });
    expect(client.ack?.composer?.input).toBe(true);
    expect(client.ack).not.toHaveProperty('composerModelSelection');
    await client.close();
  },
  timeout,
);

test(
  'Relay refuses an unbound child even if its acknowledgment advertises a model writer',
  async () => {
    const device = await newDevice();
    fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
      unboundAgy: true,
    });
    const child = fixture.child('agy');
    const relay = await connectRelay(fixture, device, { clientCapabilities: capabilities });
    const client = await relay.open(child);
    const ack = client.ack;
    if (!ack) throw new Error('Missing child acknowledgment');
    expect(ack.harnessSessionId).toBeNull();
    const active = child.launched.registry.getSession(child.sessionId);
    if (!active) throw new Error('Missing attached child');
    for (const id of active.attachedConnections)
      child.adapter.sendRaw(id, { ...ack, composerModelSelection: 'message' });
    await client.until(
      () => client.ack?.composerModelSelection === 'message',
      'older child advertisement',
    );
    expect(await client.submit(client.request(content, { modelSelection }))).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(child.requests.composer).toBe(0);
  },
  timeout,
);

test(
  'a Relay detach drops model selection before the next raw submit',
  async () => {
    const device = await newDevice();
    fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: ['agy'],
      devices: [device.publicKeyRaw],
      modelChoices: true,
    });
    const child = fixture.child('agy');
    const relay = await connectRelay(fixture, device, { clientCapabilities: capabilities });
    const client = await relay.open(child);
    expect(client.ack?.composerModelSelection).toBe('message');
    await client.send(createDetachSession(child.sessionId));
    await client.until(
      () => client.received.find((frame) => frame.type === 'detach_session_ack' && frame.success),
      'detach acknowledgment',
    );
    expect(await client.submit(client.request(content, { modelSelection }))).toMatchObject({
      outcome: 'refused',
      code: 'unavailable',
    });
    expect(child.requests.composer).toBe(0);
  },
  timeout,
);
