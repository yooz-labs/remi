/**
 * An owned real HubRelay, Worker/Durable Object and resumed enrolled device for the secure
 * subscription branch (#1200). Same shape as the root `relay-r3-fixture.ts`, with the HubRelay
 * configuration overridable so the sender-availability gate can be exercised.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  createHello,
  createIdentity,
  deserialize,
  relayV2,
  serialize,
  unlockIdentity,
} from '@remi/shared';
import { Socket, admit, clientUrl } from '../../../signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../../signaling/tests/e2e/harness.ts';
import type { AdapterEvents } from '../../src/adapters/connection-adapter.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';
import { HubRelay, type HubRelayConfig } from '../../src/remote/hub-relay.ts';
import { NotificationDeviceStore } from '../../src/remote/notification-device-store.ts';
import { RelayDeviceStore } from '../../src/remote/relay-device-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { noProfilesRelayPolicy } from '../helpers/no-profiles-policy.ts';

export async function resumedHub(
  config: Partial<HubRelayConfig> = {},
  options: {
    notificationOnly?: boolean;
    clientCapabilities?: readonly string[];
    prepareDirectory?: (directory: string) => void;
    events?: Partial<AdapterEvents>;
    /** Puts something between the hub and the Worker: gets the Worker's URL, gives the hub's. */
    between?: (workerUrl: string) => string;
  } = {},
) {
  const { notificationOnly = false, prepareDirectory } = options;
  const dir = mkdtempSync(join(tmpdir(), 'remi-hub-secure-push-'));
  chmodSync(dir, 0o700);
  const worker = await startWorker();
  const trust = new IdentityStore(dir);
  await trust.generate();
  const identity = await trust.unlock();
  const device = await unlockIdentity(await createIdentity());
  await trust.addAuthorizedKey(device.publicKeyRaw, 'owned');
  if (notificationOnly) {
    const epoch = trust.captureAuthorizationEpoch(device.publicKeyRaw);
    if (!epoch) throw new Error('OWNED_GRANT_MISSING');
    await new NotificationDeviceStore(dir, trust).add(
      device.publicKeyRaw,
      epoch,
      'owned notifications',
    );
  } else await new RelayDeviceStore(dir, trust).add(device.publicKeyRaw, 'owned');
  const machine = new Uint8Array(Buffer.from(identity.publicKeyRaw, 'base64'));
  const rid = await relayV2.ridOf(machine);
  const signer = await relayV2.signerFromKey(
    device.privateKey,
    new Uint8Array(Buffer.from(device.publicKeyRaw, 'base64')),
  );
  let admitted!: () => void;
  const admission = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const logs: string[] = [];
  const relay = new HubRelay(
    {
      relayUrl: options.between?.(worker.wsUrl) ?? worker.wsUrl,
      identity,
      trust,
      dir,
      registry: new SessionRegistryFile(join(dir, 'live')),
      remotePolicy: noProfilesRelayPolicy(dir),
      log: (message) => {
        logs.push(message);
        if (message === 'Relay control admitted') admitted();
      },
      ...config,
    },
    options.events,
  );
  prepareDirectory?.(dir);
  await relay.start();
  let admissionTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      admission,
      new Promise<never>((_, reject) => {
        admissionTimer = setTimeout(
          () => reject(new Error('OWNED_RELAY_ADMISSION_DEADLINE')),
          5000,
        );
      }),
    ]);
  } catch (error) {
    await relay.stop();
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    clearTimeout(admissionTimer);
  }
  const connections: Array<{ socket: Socket; channel: relayV2.Channel }> = [];
  const connect = async () => {
    const socket = await Socket.open(clientUrl(worker, Buffer.from(rid).toString('hex')));
    await admit(socket, { signer, publicKey: signer.publicKey }, 'client', rid);
    await socket.json();
    await socket.json();
    const start = await relayV2.clientStart(
      { machinePublicKey: machine, device: signer, mode: 'resume', random: relayV2.systemRandom },
      Date.now(),
    );
    socket.sendText(start.hello);
    const auth = await start.onHelloAck(await socket.text(), Date.now());
    socket.sendText(auth.auth);
    const channel = await auth.onReady(await socket.text(), Date.now(), {
      emit: (bytes) => socket.sendBinary(bytes),
      close: (code) => socket.close(code),
    });
    if (!notificationOnly) {
      await channel.send(
        new TextEncoder().encode(
          serialize(
            createHello('owned-device', '2.0.0', {
              clientCapabilities: options.clientCapabilities,
            }),
          ),
        ),
      );
      const receipt = await channel.receive(await socket.binary());
      if (!receipt || deserialize(new TextDecoder().decode(receipt))?.type !== 'ack')
        throw new Error('MACHINE_HELLO_RECEIPT_MISSING');
    }
    const receive = async () => {
      const bytes = await channel.receive(await socket.binary(10_000));
      return bytes ? deserialize(new TextDecoder().decode(bytes)) : null;
    };
    const send = (request: ProtocolMessage) =>
      channel.send(new TextEncoder().encode(serialize(request)));
    connections.push({ socket, channel });
    return {
      socket,
      channel,
      sendApplication: (bytes: Uint8Array) => channel.send(bytes),
      closed: socket.closed,
      quiet: (milliseconds = 100) => socket.quiet(milliseconds),
      disconnect: () => socket.close(),
      send,
      receive,
      exchange: async (request: ProtocolMessage) => {
        await send(request);
        return receive();
      },
    };
  };
  const initial = await connect();
  return {
    ...initial,
    connect,
    dir,
    trust,
    device,
    logs,
    relay,
    signer,
    pin: { relayUrl: worker.wsUrl, machinePublicKey: relayV2.b64u(machine) },
    cleanup: async () => {
      for (const { socket } of connections) socket.close();
      await relay.stop();
      for (const { channel } of connections) await channel.transportClosed();
      await worker.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
