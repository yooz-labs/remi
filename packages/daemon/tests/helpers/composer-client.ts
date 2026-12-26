/** A device of the composer fixture: the real wire on a direct socket or through the real Worker. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type ChatMediaFetchAccepted,
  type ChatMediaItem,
  type ChatMediaItems,
  type ChatMediaMessage,
  type ChatMediaRequest,
  type ComposerSubmitRequest,
  type ComposerSubmitResult,
  type HelloAckMessage,
  type ImageUploadResult,
  type ProtocolMessage,
  type UnlockedIdentity,
  createAuthResponse,
  createHello,
  createIdentity,
  createPong,
  createTranscriptLoadRequest,
  decodeChatMediaFrame,
  deserialize,
  encodeChatMediaFrame,
  fromBase64,
  now,
  relayV2,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';
import { Socket, admit, clientUrl } from '../../../signaling/tests/e2e/endpoints.ts';
import type { ComposerChild, ComposerFixture } from './composer-fixture.ts';

const IMAGES = resolve(import.meta.dir, '../../../shared/tests/fixtures/image-staging');
export const PNG = readFileSync(join(IMAGES, 'fixture.png'));
export const JPEG = readFileSync(join(IMAGES, 'fixture.jpg'));
export const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64url');

export const newDevice = async (): Promise<UnlockedIdentity> =>
  unlockIdentity(await createIdentity());

export class ComposerClient {
  readonly received: ProtocolMessage[] = [];
  /** The images of the session's history (ADR 0054). */
  readonly media: ChatMediaMessage[] = [];
  /** Direct only: the frames as they came. */
  readonly texts: string[] = [];
  closed = false;
  /** Null until a `hello_ack` named the session. */
  ack: HelloAckMessage | null = null;
  private seq = 0;
  private binding: ComposerSubmitRequest['binding'] | undefined;

  constructor(
    readonly child: ComposerChild,
    private readonly transmit: (text: string) => unknown,
    private readonly end: () => unknown,
  ) {
    // Read once, as a client does: from its ack and not from the daemon's memory.
    this.binding = child.binding();
  }

  take(message: ProtocolMessage): void {
    this.received.push(message);
    if (message.type === 'ping') void this.send(createPong(message.id));
    if (message.type === 'hello_ack' && message.sessionId !== null) this.ack = message;
  }

  send(message: ProtocolMessage): unknown {
    return this.raw(serialize(message));
  }

  /** Loads the history, and gives the frames that announce its images. */
  async history(): Promise<ChatMediaItems[]> {
    const request = createTranscriptLoadRequest(this.child.sessionId);
    await this.send(request);
    return this.batch(request.id);
  }
  /** Every frame of the answer to `requestId`, once the last one is here. */
  async batch(requestId: string | null): Promise<ChatMediaItems[]> {
    const frames = () =>
      this.media.filter(
        (each): each is ChatMediaItems =>
          each.type === 'chat_media_items' && each.requestId === requestId,
      );
    await this.until(() => frames().some(({ final }) => final), 'the images', 15_000);
    return frames();
  }
  /** Sends a request about an image and gives its answer. */
  async ask(
    fields: Record<string, unknown> & { readonly type: ChatMediaRequest['type'] },
    ms = 15_000,
  ): Promise<ChatMediaMessage> {
    const id = randomUUID() as string;
    await this.raw(
      encodeChatMediaFrame({
        id,
        timestamp: now(),
        sessionId: this.child.sessionId,
        ...fields,
      } as unknown as ChatMediaRequest),
    );
    return this.until(
      () => this.media.find((each) => 'requestId' in each && each.requestId === id),
      `the answer to ${fields.type}`,
      ms,
    );
  }
  beginMedia(ref: string, binding: unknown = this.child.binding()) {
    return this.ask({ type: 'chat_media_fetch_begin', binding, ref });
  }
  async acceptedMedia(ref: string): Promise<ChatMediaFetchAccepted> {
    const answer = await this.retry(() => this.beginMedia(ref));
    if (answer.type !== 'chat_media_fetch_accepted') throw new Error(JSON.stringify(answer));
    return answer;
  }
  readMedia(transferId: string, seq: number, receivedBytes = seq * 32768) {
    return this.ask({ type: 'chat_media_fetch_read', transferId, seq, receivedBytes });
  }
  /** `busy` says to ask again. */
  async retry(ask: () => Promise<ChatMediaMessage>): Promise<ChatMediaMessage> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const answer = await ask();
      const busy = answer.type === 'chat_media_refused' && answer.code === 'busy';
      if (!busy || Date.now() > deadline) return answer;
      await Bun.sleep(20);
    }
  }
  /** A whole image, checked as a client checks it. `each` runs after every chunk. */
  async fetchMedia(item: Pick<ChatMediaItem, 'ref'>, each?: (seq: number) => unknown) {
    const { transferId, byteLength, digest: expected } = await this.acceptedMedia(item.ref);
    const parts: Buffer[] = [];
    let received = 0;
    for (let seq = 0; received < byteLength; seq++) {
      const chunk = await this.retry(() => this.readMedia(transferId, seq, received));
      if (chunk.type !== 'chat_media_fetch_chunk' || chunk.seq !== seq)
        throw new Error(JSON.stringify(chunk).slice(0, 300));
      const part = Buffer.from(chunk.data, 'base64url');
      parts.push(part);
      received += part.length;
      await each?.(seq);
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length !== byteLength || digest(bytes) !== expected)
      throw new Error('The image is not the one that was accepted');
    return bytes;
  }
  raw(text: string): unknown {
    return this.transmit(text);
  }
  close(): unknown {
    return this.end();
  }

  async until<T>(find: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(5);
    }
  }

  request(content: string, more: Partial<ComposerSubmitRequest> = {}): ComposerSubmitRequest {
    this.seq += 1;
    return {
      type: 'composer_submit_request',
      id: randomUUID(),
      timestamp: now(),
      sessionId: this.child.sessionId,
      seq: this.seq,
      binding: this.binding ?? this.child.binding(),
      content,
      ...more,
    };
  }
  results(request: ComposerSubmitRequest): ComposerSubmitResult[] {
    return this.received.filter(
      (message): message is ComposerSubmitResult =>
        message.type === 'composer_submit_result' &&
        message.requestId === request.id &&
        message.seq === request.seq,
    );
  }
  /** Sends the request and waits for one more result than there was. */
  async submit(request: ComposerSubmitRequest): Promise<ComposerSubmitResult> {
    const before = this.results(request).length;
    await this.send(request);
    return this.result(request, before);
  }
  result(request: ComposerSubmitRequest, index: number): Promise<ComposerSubmitResult> {
    return this.until(() => this.results(request)[index], `result ${index} of ${request.content}`);
  }

  async reply(requestId: string, what: string, ms?: number): Promise<ProtocolMessage> {
    return this.until(
      () => this.received.find((each) => 'requestId' in each && each.requestId === requestId),
      what,
      ms,
    );
  }
  uploadEnvelope = () => ({
    id: randomUUID() as string,
    timestamp: now(),
    sessionId: this.child.sessionId,
  });
  begin(bytes: Uint8Array) {
    const binding = this.child.binding();
    return {
      ...this.uploadEnvelope(),
      type: 'image_upload_begin' as const,
      binding: { harness: binding.harness, harnessSessionId: binding.harnessSessionId ?? '' },
      mediaType: bytes[0] === 0x89 ? ('image/png' as const) : ('image/jpeg' as const),
      byteLength: bytes.length,
      digest: digest(bytes),
    };
  }
  /** Begins an upload and gives the transfer that the session accepted. */
  async accepted(bytes: Uint8Array): Promise<string> {
    const begin = this.begin(bytes);
    await this.send(begin);
    const answer = await this.reply(begin.id, 'the upload to begin');
    if (answer.type !== 'image_upload_accepted') throw new Error(JSON.stringify(answer));
    return answer.transferId;
  }
  chunk(bytes: Uint8Array, transferId: string, seq: number) {
    return {
      ...this.uploadEnvelope(),
      type: 'image_upload_chunk' as const,
      transferId,
      seq,
      data: Buffer.from(bytes.subarray(seq * 32768, (seq + 1) * 32768)).toString('base64url'),
    };
  }
  complete(transferId: string) {
    return { ...this.uploadEnvelope(), type: 'image_upload_complete' as const, transferId };
  }
  /** One chunk in flight, as the clients do. `each` runs after every acknowledged chunk. */
  async upload(bytes: Uint8Array, each?: (seq: number) => unknown): Promise<ImageUploadResult> {
    const transferId = await this.accepted(bytes);
    for (let seq = 0; seq * 32768 < bytes.length; seq++) {
      const chunk = this.chunk(bytes, transferId, seq);
      await this.send(chunk);
      const answer = await this.reply(chunk.id, `chunk ${seq}`);
      if (answer.type !== 'image_upload_chunk_ack') throw new Error(JSON.stringify(answer));
      await each?.(seq);
    }
    const complete = this.complete(transferId);
    await this.send(complete);
    // The largest image is read back in 320 steps, and then decoded.
    const staged = await this.reply(complete.id, 'the staged image', 30_000);
    if (staged.type !== 'image_upload_result') throw new Error(JSON.stringify(staged));
    return staged;
  }
}

export interface DirectOptions {
  readonly device?: UnlockedIdentity | undefined;
  readonly host?: string;
  readonly headers?: Record<string, string>;
  readonly clientCapabilities?: readonly string[];
  /** Do not answer the challenge, and do not wait for an ack. */
  readonly silent?: boolean;
}

export async function connectDirect(
  fixture: Pick<ComposerFixture, 'ca'>,
  child: ComposerChild,
  options: DirectOptions = {},
): Promise<ComposerClient> {
  const { device, headers = {}, clientCapabilities = [] } = options;
  const url = `${fixture.ca ? 'wss' : 'ws'}://${options.host ?? '127.0.0.1'}:${child.port}/ws`;
  const socket = new WebSocket(url, {
    headers,
    ...(fixture.ca && { tls: { ca: fixture.ca } }),
  } as unknown as string[]);
  const client = new ComposerClient(
    child,
    (text) => socket.send(text),
    () => socket.close(),
  );
  const hello = () =>
    client.send(
      createHello(randomUUID(), 'fixture client', {
        ...(clientCapabilities.length > 0 && { clientCapabilities }),
      }),
    );
  socket.onclose = () => {
    client.closed = true;
  };
  socket.onmessage = async (event) => {
    client.texts.push(String(event.data));
    const media = decodeChatMediaFrame(String(event.data));
    if (media) {
      client.media.push(media);
      return;
    }
    const message = deserialize(String(event.data));
    if (!message) return;
    client.take(message);
    if (message.type === 'auth_challenge' && device) {
      const signature = await sign(device.privateKey, fromBase64(message.challenge));
      client.send(createAuthResponse(device.publicKeyRaw, signature, device.fingerprint));
    } else if (message.type === 'auth_result' && message.success) hello();
  };
  await client.until(() => socket.readyState === WebSocket.OPEN || client.closed, 'the socket');
  if (options.silent) return client;
  // A device waits for its challenge. Any other peer is let in, or is challenged and stays so.
  if (!device) hello();
  await client.until(() => client.ack !== null || client.closed, 'the hello_ack');
  return client;
}

export interface RelayChannel {
  readonly socket: Socket;
  readonly messages: ProtocolMessage[];
  /** What the hub sent, decrypted and in its order. */
  readonly texts: string[];
  hubAck: HelloAckMessage | null;
  ended: boolean;
  send(message: ProtocolMessage): Promise<void>;
  raw(bytes: string | Uint8Array): Promise<void>;
  /** The child's own `hello_ack`, on this channel. */
  open(child: ComposerChild): Promise<ComposerClient>;
  close(): void;
}

export async function connectRelay(
  fixture: ComposerFixture,
  device: UnlockedIdentity,
  options: { readonly clientCapabilities?: readonly string[]; readonly hello?: boolean } = {},
): Promise<RelayChannel> {
  if (!fixture.worker) throw new Error('The fixture has no relay');
  const machine = new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64'));
  const rid = await relayV2.ridOf(machine);
  const signer = await relayV2.signerFromKey(
    device.privateKey,
    new Uint8Array(Buffer.from(device.publicKeyRaw, 'base64')),
  );
  const socket = await Socket.open(clientUrl(fixture.worker, Buffer.from(rid).toString('hex')));
  await admit(socket, { signer, publicKey: signer.publicKey }, 'client', rid);
  await socket.json(10_000);
  await socket.json(10_000);
  const start = await relayV2.clientStart(
    { machinePublicKey: machine, device: signer, mode: 'resume', random: relayV2.systemRandom },
    Date.now(),
  );
  socket.sendText(start.hello);
  const auth = await start.onHelloAck(await socket.text(10_000), Date.now());
  socket.sendText(auth.auth);
  const channel = await auth.onReady(await socket.text(10_000), Date.now(), {
    emit: (bytes) => socket.sendBinary(bytes),
    close: (code) => socket.close(code),
  });
  const clients = new Map<string, ComposerClient>();
  const messages: ProtocolMessage[] = [];
  const texts: string[] = [];
  const raw = (bytes: string | Uint8Array) =>
    channel.send(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
  // Every hello of a client names the same ones.
  const capabilities = options.clientCapabilities && {
    clientCapabilities: options.clientCapabilities,
  };
  const relay: RelayChannel = {
    socket,
    messages,
    texts,
    hubAck: null,
    ended: false,
    raw,
    send: (message) => raw(serialize(message)),
    async open(child) {
      const client = new ComposerClient(child, raw, () => socket.close());
      clients.set(child.sessionId, client);
      await relay.send(
        createHello('fixture-device', 'fixture client', {
          resumeSessionId: child.sessionId,
          ...capabilities,
        }),
      );
      await client.until(() => client.ack !== null, 'the child hello_ack');
      return client;
    },
    close: () => socket.close(),
  };
  const end = () => {
    relay.ended = true;
    for (const client of clients.values()) client.closed = true;
  };
  void socket.closed.then(end);
  let inbound: Promise<unknown> = Promise.resolve();
  socket.tap((bytes) => {
    inbound = inbound
      .then(async () => {
        if (typeof bytes === 'string') return;
        const opened = await channel.receive(bytes);
        if (!opened) return end();
        const text = new TextDecoder().decode(opened);
        texts.push(text);
        const media = decodeChatMediaFrame(text);
        if (media) {
          clients.get(media.sessionId)?.media.push(media);
          return;
        }
        const message = deserialize(text);
        if (!message) return;
        messages.push(message);
        const { sessionId } = message as { sessionId?: string | null };
        const client = sessionId ? clients.get(sessionId) : undefined;
        if (client) client.take(message);
        else if (message.type === 'hello_ack') relay.hubAck = message;
        else if (message.type === 'ping') await relay.send(createPong(message.id));
      })
      .catch(end);
  });
  if (options.hello === false) return relay;
  await relay.send(createHello('fixture-device', 'fixture client', { ...capabilities }));
  const deadline = Date.now() + 10_000;
  while (relay.hubAck === null) {
    if (Date.now() > deadline || relay.ended) throw new Error('The hub sent no hello_ack');
    await Bun.sleep(5);
  }
  return relay;
}
