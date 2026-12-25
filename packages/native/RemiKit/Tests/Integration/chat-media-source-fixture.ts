/**
 * Real daemon, hub, and relay Worker fixture for RemiKit chat media integration tests (ADR 0054).
 *
 * `bun chat-media-source-fixture.ts MODE DEVICE_PUBLIC_KEY [old-hub] [old-session]`
 *
 * Modes: `direct-tls`, `relay`.
 * Flags:
 * - `old-hub`: strips `chat_media` from the relay hub's `hello_ack` capabilities.
 * - `old-session`: strips `chat_media` from the session's `hello_ack` capabilities.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  CHAT_MEDIA_CAPABILITY,
  type ChatMediaMessage,
  type HelloAckMessage,
  type ProtocolMessage,
  type UUID,
  relayV2,
} from '@remi/shared';
import { DAEMON_CAPABILITIES, HUB_CAPABILITIES } from '../../../../daemon/src/cli/capabilities.ts';
import { HubRelay } from '../../../../daemon/src/remote/hub-relay.ts';
import { Connection } from '../../../../daemon/src/server/connection.ts';
import { History, imageBlock, pngOf } from '../../../../daemon/tests/helpers/chat-media-history.ts';
import {
  type ComposerMode,
  startComposerFixture,
} from '../../../../daemon/tests/helpers/composer-fixture.ts';
import { createFixtureLifecycle } from './owned-fixture-lifecycle.ts';

const [mode, device, ...flags] = process.argv.slice(2);
if ((mode !== 'direct-tls' && mode !== 'relay') || !device) {
  throw new Error(
    'Usage: chat-media-source-fixture.ts (direct-tls|relay) DEVICE_PUBLIC_KEY [old-hub] [old-session]',
  );
}

const lifecycle = createFixtureLifecycle();
console.log = (...args) => console.error(...args);
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

const IMAGE_MARKER = 'REMI_IMAGE_PRIVACY_MARKER_94721';

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const buf = Buffer.alloc(body.length + 8);
  buf.writeUInt32BE(data.length, 0);
  body.copy(buf, 4);
  buf.writeUInt32BE(crc32(body), body.length + 4);
  return buf;
}

/** Builds a valid RGB PNG containing an identifiable ASCII marker in a tEXt chunk. */
function validPng(width: number, height: number, seed: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let state = seed >>> 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let i = 1; i < stride; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[rowStart + i] = (state >>> 24) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from(`Comment\0${IMAGE_MARKER}`, 'utf8')),
    pngChunk('IDAT', deflateSync(raw, { level: 0 })),
    pngChunk('IEND', new Uint8Array()),
  ]);
}

function sha256b64u(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('base64url');
}

const withoutChatMedia = (names: readonly string[] | undefined) =>
  (names ?? []).filter((name) => name !== CHAT_MEDIA_CAPABILITY);

const oldHub = flags.includes('old-hub');
const oldSession = flags.includes('old-session');

// Delay chat_media_fetch_chunk right where chunks really leave (`Connection.sendChatMediaFrame`).
let chunkDelayMs = 0;
const originalSendChatMediaFrame = Connection.prototype.sendChatMediaFrame;
Connection.prototype.sendChatMediaFrame = function (message: ChatMediaMessage): boolean {
  if (message.type === 'chat_media_fetch_chunk' && chunkDelayMs > 0) {
    const delay = chunkDelayMs;
    setTimeout(() => {
      try {
        originalSendChatMediaFrame.call(this, message);
      } catch {
        // connection already closed
      }
    }, delay);
    return true;
  }
  return originalSendChatMediaFrame.call(this, message);
};
lifecycle.addCleanup(() => {
  Connection.prototype.sendChatMediaFrame = originalSendChatMediaFrame;
});

const fixture = await startComposerFixture({
  mode: mode as ComposerMode,
  harnesses: ['claude'],
  devices: [device],
  liveHistory: true,
  chatMedia: true,
  ...(oldHub && {
    hub: {
      relay: HubRelay,
      capabilities: withoutChatMedia([...DAEMON_CAPABILITIES, ...HUB_CAPABILITIES]),
    },
  }),
});
lifecycle.addCleanup(fixture.stop);
if (fixture.ca) writeFileSync(join(fixture.state, 'ca.pem'), fixture.ca);

const child = fixture.child('claude');
if (!child.transcript) throw new Error('Expected transcript on claude child');
const transcriptFile = child.transcript.file;

interface WireRecord {
  readonly type: string;
  readonly seq?: number;
  readonly answer?: string;
  readonly pingId?: string;
}
const sessionFrames: WireRecord[] = [];
const hubFrames: WireRecord[] = [];
const relaySentPings: string[] = [];

function recordFrame(target: WireRecord[], raw: string | Uint8Array): void {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const type = String(parsed['type'] ?? '');
  const entry: WireRecord = {
    type,
    ...(typeof parsed['seq'] === 'number' && { seq: parsed['seq'] }),
    ...(typeof parsed['answer'] === 'string' && { answer: parsed['answer'] }),
    ...(typeof parsed['pingId'] === 'string' && { pingId: parsed['pingId'] }),
  };
  target.push(entry);
}

if (fixture.relay) {
  const hub = fixture.relay as unknown as {
    route(peer: unknown, message: ProtocolMessage): Promise<void>;
    routeStrict(peer: unknown, frame: unknown, original: string): Promise<void>;
    routeMedia(peer: unknown, bytes: Uint8Array): void;
    enqueueLane(
      peer: unknown,
      original: string,
      lane: 'terminal' | 'media',
      childCurrent?: () => boolean,
    ): Promise<void> | undefined;
  };
  const [route, routeStrict, routeMedia, enqueueLane] = [
    hub.route.bind(hub),
    hub.routeStrict.bind(hub),
    hub.routeMedia.bind(hub),
    hub.enqueueLane.bind(hub),
  ];
  hub.route = (peer, message) => {
    recordFrame(hubFrames, JSON.stringify(message));
    return route(peer, message);
  };
  hub.routeStrict = (peer, frame, original) => {
    recordFrame(hubFrames, original);
    return routeStrict(peer, frame, original);
  };
  hub.routeMedia = (peer, bytes) => {
    recordFrame(hubFrames, bytes);
    return routeMedia(peer, bytes);
  };
  hub.enqueueLane = (peer, original, lane, childCurrent) => {
    if (lane === 'media') {
      try {
        const parsed = JSON.parse(original) as { type?: string; id?: string };
        if (parsed.type === 'ping' && typeof parsed.id === 'string') {
          relaySentPings.push(parsed.id);
        }
      } catch {
        // ignore
      }
    }
    return enqueueLane(peer, original, lane, childCurrent);
  };
}

const server = Reflect.get(child.adapter, 'server') as {
  handleMessage(ws: unknown, message: string | Buffer): void;
  broadcast(message: ProtocolMessage): void;
};
const originalHandle = server.handleMessage.bind(server);
server.handleMessage = (ws, message) => {
  recordFrame(sessionFrames, message);
  originalHandle(ws, message);
};

// Strip chat_media from session hello_ack when testing an older session.
const originalSendRaw = child.adapter.sendRaw.bind(child.adapter);
child.adapter.sendRaw = (id: UUID, message: ProtocolMessage) => {
  if (message.type === 'hello_ack' && oldSession) {
    const stripped = {
      ...message,
      capabilities: withoutChatMedia(message.capabilities),
    } as HelloAckMessage;
    return originalSendRaw(id, stripped);
  }
  return originalSendRaw(id, message);
};

// Write initial history with two real decodable PNG images:
// 1) small person image (32x24)
// 2) larger multi-chunk tool image (280x220, ~185 KiB -> 6 chunks at 32 KiB)
const history = new History();
const historyImg1 = validPng(32, 24, 101);
const historyImg2 = validPng(280, 220, 202);
const liveImg = validPng(40, 30, 303);

const userEntry = history.user([
  { type: 'text', text: 'Check these images' },
  imageBlock(pngOf(historyImg1)),
]);
history.step([pngOf(historyImg2)]);
history.says('Done inspecting');

writeFileSync(transcriptFile, history.text);
await child.launched.hook('PreToolUse', {
  tool_name: 'Read',
  tool_input: {},
  tool_use_id: 'toolu_init',
});
const deadline = Date.now() + 8000;
while ((child.launched.transcriptRead() ?? 0) < history.entries.length) {
  if (Date.now() > deadline) throw new Error('Timed out waiting for initial transcript read');
  await Bun.sleep(5);
}

let liveAppended = false;
let liveEntryUuid: string | null = null;

out({
  ready: true,
  publicKey: fixture.identity.publicKeyRaw,
  machinePublicKey: relayV2.b64u(
    new Uint8Array(Buffer.from(fixture.identity.publicKeyRaw, 'base64')),
  ),
  relayUrl: fixture.worker?.wsUrl ?? null,
  hubPort: fixture.hubPort,
  caPath: fixture.ca ? join(fixture.state, 'ca.pem') : null,
  sessionId: child.sessionId,
  sessionPort: child.port,
  binding: child.binding(),
  userEntryUuid: userEntry.uuid,
  imageMarker: IMAGE_MARKER,
  historyImg1Sha: sha256b64u(historyImg1),
  historyImg1Bytes: historyImg1.length,
  historyImg2Sha: sha256b64u(historyImg2),
  historyImg2Bytes: historyImg2.length,
  liveImgSha: sha256b64u(liveImg),
  liveImgBytes: liveImg.length,
});

for await (const rawLine of lifecycle.lines) {
  const line = rawLine.trim();
  if (!line) continue;
  if (line === 'stop') break;
  const [command, arg] = line.split(' ');
  try {
    let value: unknown;
    switch (command) {
      case 'append-live': {
        if (!liveAppended) {
          liveAppended = true;
          const entry = history.user([
            { type: 'text', text: 'Live follow-up image' },
            imageBlock(pngOf(liveImg)),
          ]);
          liveEntryUuid = entry.uuid;
          appendFileSync(transcriptFile, `${JSON.stringify(entry)}\n`);
          const waitUntil = Date.now() + 8000;
          while ((child.launched.transcriptRead() ?? 0) < history.entries.length) {
            if (Date.now() > waitUntil)
              throw new Error('Timed out waiting for live transcript read');
            await Bun.sleep(5);
          }
        }
        value = { entryUuid: liveEntryUuid };
        break;
      }
      case 'chunk-delay': {
        chunkDelayMs = Math.max(0, Number(arg ?? 0));
        value = { chunkDelayMs };
        break;
      }
      case 'hold-question': {
        await child.command('hold');
        value = { held: true };
        break;
      }
      case 'send-unsolicited': {
        // Push an unsolicited chat_media_items frame to verify a default-off client ignores it.
        const msg = {
          type: 'chat_media_items',
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          sessionId: child.sessionId,
          items: [],
          final: true,
          more: false,
        } as unknown as ProtocolMessage;
        server.broadcast(msg);
        value = { sent: true };
        break;
      }
      case 'wait-hub-read': {
        const targetSeq = Number(arg ?? 0);
        const waitUntil = Date.now() + 10_000;
        while (!hubFrames.some((f) => f.type === 'chat_media_fetch_read' && f.seq === targetSeq)) {
          if (Date.now() > waitUntil) {
            throw new Error(`Timed out waiting for hub read seq ${targetSeq}`);
          }
          await Bun.sleep(5);
        }
        value = { seenSeq: targetSeq };
        break;
      }
      case 'stats': {
        value = {
          sessionFrames,
          hubFrames,
          relaySentPings,
          mediaLog: child.mediaLog,
          hubLog: fixture.hubLog,
        };
        break;
      }
      default:
        throw new Error(`Unknown command ${command}`);
    }
    out({ command: line, ok: true, ...(value !== undefined && { value }) });
  } catch (error) {
    out({ command: line, ok: false, error: String(error) });
  }
}

lifecycle.markNormalExit();
await lifecycle.cleanup();
process.exit(0);
