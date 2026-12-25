/**
 * Close a client WebSocket whose peer may never answer the Close frame.
 *
 * Since Bun 1.4.4 a client's `close` event waits for the peer's Close frame, for 20 to 36 s
 * (measured on 1.4.5 and 1.5.0) before it gives up with 1006; on 1.4.2 it came at once. The relay
 * Worker does not answer one (`webSocketClose` in `packages/signaling/src/connection-room.ts`), and
 * a stopped process cannot. Code that acts on the event would wait that long, so this side ends the
 * connection itself: at once with `lingerMs` 0, or after a pause that lets the last frames leave.
 */
export function closeUnanswered(
  ws: WebSocket,
  code: number,
  reason: string,
  lingerMs: number,
): void {
  if (ws.readyState === WebSocket.CLOSED) return;
  // Bun's own method; the shared DOM types do not have it.
  const client = ws as WebSocket & { terminate(): void };
  client.close(code, reason);
  if (lingerMs === 0) {
    client.terminate();
    return;
  }
  const timer = setTimeout(() => client.terminate(), lingerMs);
  timer.unref();
  ws.addEventListener('close', () => clearTimeout(timer), { once: true });
}
