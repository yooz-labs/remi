/** Owned real HubRelay/Worker/resumed device, used only for transport fault pins. */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createHello,
  createIdentity,
  deserialize,
  relayV2,
  serialize,
  unlockIdentity,
} from '@remi/shared';
import type { AdapterEvents } from '../../packages/daemon/src/adapters/connection-adapter.ts';
import { IdentityStore } from '../../packages/daemon/src/auth/identity-store.ts';
import { HubRelay } from '../../packages/daemon/src/remote/hub-relay.ts';
import { RelayDeviceStore } from '../../packages/daemon/src/remote/relay-device-store.ts';
import { SessionRegistryFile } from '../../packages/daemon/src/session/session-registry-file.ts';
import { noProfilesRelayPolicy } from '../../packages/daemon/tests/helpers/no-profiles-policy.ts';
import { Socket, admitText, clientUrl } from '../../packages/signaling/tests/e2e/endpoints.ts';
import { startWorker } from '../../packages/signaling/tests/e2e/harness.ts';

/** Per-step message wait budget in relay integration tests; 3 s default flakes on loaded CI runners (#1870). */
export const MESSAGE_WAIT_MS = 10_000;

/** Read the Worker's initial nonce within `timeoutMs` and send the signed admission frame. */
export async function admitWithWait(
  socket: Socket,
  who: { readonly signer: relayV2.Signer; readonly publicKey: Uint8Array },
  role: 'host' | 'client',
  rid: Uint8Array,
  ticket?: Uint8Array,
  timeoutMs = MESSAGE_WAIT_MS,
): Promise<void> {
  const first = await socket.json(timeoutMs);
  if (first['t'] !== 'nonce' || typeof first['n'] !== 'string') {
    throw new Error(`expected a nonce, got ${JSON.stringify(first)}`);
  }
  const nonce = relayV2.fromB64u(first['n']);
  socket.sendText(
    admitText(who.publicKey, await relayV2.signAdmission(who.signer, role, rid, nonce), ticket),
  );
}
export async function resumed(events: Partial<AdapterEvents> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remi-r3-fixture-'));
  chmodSync(dir, 0o700);
  const worker = await startWorker();
  const trust = new IdentityStore(dir);
  await trust.generate();
  const identity = await trust.unlock();
  const device = await unlockIdentity(await createIdentity());
  await trust.addAuthorizedKey(device.publicKeyRaw, 'owned');
  const devices = new RelayDeviceStore(dir, trust);
  await devices.add(device.publicKeyRaw, 'owned');
  const machine = new Uint8Array(Buffer.from(identity.publicKeyRaw, 'base64'));
  const rid = await relayV2.ridOf(machine);
  const signer = await relayV2.signerFromKey(
    device.privateKey,
    new Uint8Array(Buffer.from(device.publicKeyRaw, 'base64')),
  );
  const logs: string[] = [];
  let admitted!: () => void;
  const admission = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  let cid: string | undefined;
  const relay = new HubRelay(
    {
      relayUrl: worker.wsUrl,
      identity,
      trust,
      dir,
      registry: new SessionRegistryFile(join(dir, 'live')),
      remotePolicy: noProfilesRelayPolicy(dir),
      log: (message) => {
        logs.push(message);
        if (message === 'Relay control admitted') admitted();
      },
    },
    {
      ...events,
      onConnect: (id, metadata) => {
        cid = id;
        events.onConnect?.(id, metadata);
      },
    },
  );
  await relay.start();
  await admission;
  const connections: { socket: Socket; channel: relayV2.Channel }[] = [];
  const connect = async () => {
    const socket = await Socket.open(clientUrl(worker, Buffer.from(rid).toString('hex')));
    await admitWithWait(socket, { signer, publicKey: signer.publicKey }, 'client', rid);
    await socket.json(MESSAGE_WAIT_MS);
    await socket.json(MESSAGE_WAIT_MS);
    const start = await relayV2.clientStart(
      { machinePublicKey: machine, device: signer, mode: 'resume', random: relayV2.systemRandom },
      Date.now(),
    );
    socket.sendText(start.hello);
    const auth = await start.onHelloAck(await socket.text(MESSAGE_WAIT_MS), Date.now());
    socket.sendText(auth.auth);
    const channel = await auth.onReady(await socket.text(MESSAGE_WAIT_MS), Date.now(), {
      emit: (bytes) => socket.sendBinary(bytes),
      close: (code) => socket.close(code),
    });
    const hello = createHello('owned-device', '2.0.0');
    await channel.send(new TextEncoder().encode(serialize(hello)));
    const receipt = await channel.receive(await socket.binary(MESSAGE_WAIT_MS));
    if (!receipt || deserialize(new TextDecoder().decode(receipt))?.type !== 'ack')
      throw new Error('MACHINE_HELLO_RECEIPT_MISSING');
    if (!cid) throw new Error('MACHINE_CONNECTION_MISSING');
    connections.push({ socket, channel });
    return { cid, socket, channel };
  };
  const connected = await connect();
  const cleanup = async () => {
    for (const { socket } of connections) socket.close();
    await relay.stop();
    for (const { channel } of connections) await channel.transportClosed();
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { ...connected, dir, worker, trust, devices, device, relay, logs, connect, cleanup };
}
