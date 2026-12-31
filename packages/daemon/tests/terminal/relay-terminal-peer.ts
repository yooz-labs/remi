/** An owned device process the integration test can stop without stopping the Worker or hub. */
import {
  type ProtocolMessage,
  type TerminalViewMessage,
  type TerminalViewRequest,
  decodeTerminalViewFrame,
  deserialize,
  encodeTerminalViewFrame,
  relayV2,
  serialize,
} from '@remi/shared';
import { Socket, admit } from '../../../signaling/tests/e2e/endpoints.ts';
import { IdentityStore } from '../../src/auth/identity-store.ts';

export type ExtendedTerminal = Exclude<TerminalViewMessage, ProtocolMessage>;
export type TerminalPeerMessage = ProtocolMessage | ExtendedTerminal;
export async function openTerminalPeer(
  url: string,
  deviceHome: string,
  machineKey: Uint8Array,
  receive: (message: ProtocolMessage) => void,
  failed: (error: unknown) => void,
  receiveExtension?: (message: ExtendedTerminal) => void,
) {
  const endpoint = new URL(url);
  const port = Number(endpoint.port);
  if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || port < 18790)
    throw new Error('Expected an owned source Worker endpoint');
  const device = await new IdentityStore(deviceHome).unlock();
  const rid = await relayV2.ridOf(machineKey);
  const signer = await relayV2.signerFromKey(
    device.privateKey,
    Buffer.from(device.publicKeyRaw, 'base64'),
  );
  const socket = await Socket.open(url);
  try {
    await admit(socket, { signer, publicKey: signer.publicKey }, 'client', rid);
    await socket.json();
    await socket.json();
    const start = await relayV2.clientStart(
      {
        machinePublicKey: machineKey,
        device: signer,
        mode: 'resume',
        random: relayV2.systemRandom,
      },
      Date.now(),
    );
    socket.sendText(start.hello);
    const auth = await start.onHelloAck(await socket.text(), Date.now());
    socket.sendText(auth.auth);
    const channel = await auth.onReady(await socket.text(), Date.now(), {
      emit: (bytes) => socket.sendBinary(bytes),
      close: (code) => socket.close(code),
    });
    let inbound = Promise.resolve();
    socket.tap((frame) => {
      inbound = inbound
        .then(async () => {
          if (typeof frame === 'string') throw new Error('Unexpected relay text');
          const decoded = await channel.receive(frame);
          if (decoded === null) return socket.close();
          const original = new TextDecoder().decode(decoded);
          const terminal = decodeTerminalViewFrame(original);
          if (
            terminal?.type === 'session_terminal_read_styled' ||
            terminal?.type === 'session_terminal_read_history' ||
            terminal?.type === 'session_terminal_styled_snapshot' ||
            terminal?.type === 'session_terminal_history_page' ||
            terminal?.type === 'session_terminal_input' ||
            terminal?.type === 'session_terminal_input_result'
          )
            receiveExtension?.(terminal);
          else {
            const message = terminal ?? deserialize(original);
            if (message) receive(message);
          }
        })
        .catch(failed);
    });
    return {
      socket,
      sendOriginal: (original: string) => channel.send(Buffer.from(original)),
      send: (message: ProtocolMessage | TerminalViewRequest) =>
        channel.send(
          Buffer.from(
            message.type === 'session_terminal_read_styled' ||
              message.type === 'session_terminal_read_history' ||
              message.type === 'session_terminal_input'
              ? encodeTerminalViewFrame(message)
              : serialize(message),
          ),
        ),
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export type PeerCommand =
  | {
      readonly kind: 'send';
      readonly message: ProtocolMessage | TerminalViewRequest;
      readonly stop: boolean;
    }
  | { readonly kind: 'close' };
export type PeerEvent =
  | { readonly kind: 'ready' | 'closed' }
  | { readonly kind: 'received'; readonly message: TerminalPeerMessage }
  | { readonly kind: 'stopping'; readonly id: string }
  | { readonly kind: 'failed'; readonly reason: string };

if (import.meta.main) {
  const [url, home, encodedKey] = process.argv.slice(2);
  if (!url || !home || !encodedKey) throw new Error('Expected owned device arguments');
  const report = (event: PeerEvent) => process.send?.(event);
  const fail = (error: unknown) => report({ kind: 'failed', reason: String(error) });
  const peer = await openTerminalPeer(
    url,
    home,
    Buffer.from(encodedKey, 'base64'),
    (message) => report({ kind: 'received', message }),
    fail,
    (message) => report({ kind: 'received', message }),
  );
  process.on('message', (command: PeerCommand) => {
    if (command.kind === 'close') {
      peer.socket.close();
      return;
    }
    void peer
      .send(command.message)
      .then(() => {
        if (command.stop) {
          report({ kind: 'stopping', id: command.message.id });
          process.kill(process.pid, 'SIGSTOP');
        }
      })
      .catch(fail);
  });
  void peer.socket.closed.then(() => {
    report({ kind: 'closed' });
    process.disconnect?.();
  });
  report({ kind: 'ready' });
}
