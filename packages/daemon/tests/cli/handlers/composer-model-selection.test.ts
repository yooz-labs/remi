import { afterEach, expect, test } from 'bun:test';
import { SESSION_CONTROLS_CAPABILITY } from '@remi/shared';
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
    const { HubRelay } = await import('../../../src/remote/hub-relay.ts');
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
