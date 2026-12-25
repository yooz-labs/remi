/** Chat media frames on one connection, over a transport whose queue the test sets (ADR 0054). */
import { afterEach, expect, test } from 'bun:test';
import {
  type ChatMediaIngress,
  type ChatMediaResponse,
  createHello,
  decodeChatMediaFrame,
  serialize,
} from '@remi/shared';
import { Connection } from '../../src/server/connection.ts';

const envelope = () => ({
  id: crypto.randomUUID() as string,
  timestamp: '2026-12-24T12:00:00.000Z',
  sessionId: crypto.randomUUID() as string,
});
const chunk = (): ChatMediaResponse => ({
  type: 'chat_media_fetch_chunk',
  ...envelope(),
  requestId: crypto.randomUUID(),
  transferId: Buffer.alloc(16, 7).toString('base64url'),
  seq: 0,
  data: 'AAAA',
});
const none = (): ChatMediaResponse => ({
  type: 'chat_media_items',
  ...envelope(),
  requestId: null,
  items: [],
  final: true,
  more: false,
});
const list = () => ({ type: 'chat_media_list_request', ...envelope(), before: 'AAAA' });

const open: Connection[] = [];
afterEach(() => {
  for (const connection of open.splice(0)) connection.close();
});
function connect(onChatMedia?: (ingress: ChatMediaIngress) => Promise<void>) {
  const transport = {
    readyState: WebSocket.OPEN as number,
    queued: 0,
    status: 1,
    sent: [] as string[],
    send(text: string) {
      this.sent.push(text);
      return this.status;
    },
    close() {
      this.readyState = WebSocket.CLOSED;
    },
    getBufferedAmount() {
      return this.queued;
    },
  };
  const connection = new Connection(transport, onChatMedia ? { onChatMedia } : {});
  open.push(connection);
  const hello = () => connection.handleMessage(serialize(createHello('device', 'test')));
  return { transport, connection, hello };
}

test('a chunk needs an empty socket, and a small answer does not', () => {
  const { transport, connection, hello } = connect();
  expect(connection.sendChatMediaFrame(none())).toBe(false);
  hello();
  transport.sent.length = 0;
  transport.queued = 1;
  expect(connection.sendChatMediaFrame(chunk())).toBe(false);
  expect(transport.sent).toEqual([]);
  expect(connection.sendChatMediaFrame(none())).toBe(true);
  transport.queued = 0;
  expect(connection.sendChatMediaFrame(chunk())).toBe(true);
  // Bun took the frame and queues it.
  transport.status = -1;
  expect(connection.sendChatMediaFrame(chunk())).toBe(true);
  // Bun dropped it.
  transport.status = 0;
  expect(connection.sendChatMediaFrame(chunk())).toBe(false);
});

test('a request reaches the service, and without one it is refused', () => {
  const seen: ChatMediaIngress[] = [];
  const served = connect(async (ingress) => void seen.push(ingress));
  served.hello();
  const request = list();
  served.connection.handleMessage(JSON.stringify(request));
  served.connection.handleChatMediaFrame(Buffer.from(JSON.stringify(request)));
  expect(seen).toEqual(Array(2).fill({ kind: 'request', request }));

  const other = connect();
  other.hello();
  other.connection.handleMessage(JSON.stringify(request));
  expect(decodeChatMediaFrame(other.transport.sent.at(-1) ?? '')).toMatchObject({
    type: 'chat_media_refused',
    requestId: request.id,
    sessionId: request.sessionId,
    operation: 'chat_media_list_request',
    code: 'unavailable',
  });
  expect(other.transport.readyState).toBe(WebSocket.OPEN);
});

test('before the hello, and when the service fails, the connection ends', async () => {
  const early = connect(async () => {});
  early.connection.handleMessage(JSON.stringify(list()));
  expect(early.transport.readyState).toBe(WebSocket.CLOSED);

  const failing = connect(async () => {
    throw new Error('planted');
  });
  failing.hello();
  failing.connection.handleMessage(JSON.stringify(list()));
  await Bun.sleep(1);
  expect(failing.transport.readyState).toBe(WebSocket.CLOSED);
  expect(failing.transport.sent.join('')).not.toContain('planted');
});
