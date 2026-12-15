/**
 * M1: a session daemon's side of the hub channel (`DelegatedSession`), driven frame by frame over
 * an in-process channel pair, as the hub's `ChildChannel` drives it over IPC: the authority check,
 * a cancelled wait, a send's required deadline, and a close that is answered once fenced.
 */

import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { LaunchFrame } from '../../src/mcp/child-channel.ts';
import { DelegatedSession, type IpcPort } from '../../src/mcp/delegated-session.ts';
import type { InboxWriter } from '../../src/session/session-inbox.ts';

/** The daemon's end of a channel: what it sends is recorded, what the hub sends is `deliver`ed. */
class Port extends EventEmitter implements IpcPort {
  readonly sent: Array<Record<string, unknown>> = [];
  connected = true;
  send = (message: unknown): boolean => {
    this.sent.push(message as Record<string, unknown>);
    return true;
  };
  disconnect = (): void => {
    this.connected = false;
  };
  deliver(message: Record<string, unknown>): void {
    this.emit('message', message);
  }
  async reply(id: number): Promise<Record<string, unknown>> {
    for (let i = 0; i < 200; i++) {
      const found = this.sent.find((m) => m['t'] === 'res' && m['id'] === id);
      if (found) return found['value'] as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no reply to ${id}`);
  }
}

const launch = (role: 'parent' | 'child'): LaunchFrame => ({
  t: 'launch',
  v: 1,
  nonce: 'launch-nonce',
  role,
  hostArgs: [],
});

async function bound(role: 'parent' | 'child', incarnation: { now: string }, writer?: InboxWriter) {
  const port = new Port();
  const session = new DelegatedSession({
    port,
    launch: launch(role),
    sessionId: 'session-1',
    incarnation: () => incarnation.now,
    writer,
    log: () => {},
  });
  const binding = session.bind(2_000);
  port.deliver({ t: 'ack', nonce: 'launch-nonce' });
  expect(await binding).toBe(true);
  let id = 1;
  const request = (op: string, payload: Record<string, unknown> = {}) => {
    const n = id++;
    port.deliver({ t: 'req', id: n, op, nonce: 'launch-nonce', ...payload });
    return port.reply(n);
  };
  return { port, session, request };
}

describe('DelegatedSession', () => {
  test("the hub's check reads the runtime now, not at the last poll", async () => {
    const incarnation = { now: 'p|r1' };
    const { request, session } = await bound('parent', incarnation);
    expect(await request('check')).toEqual({ current: true });
    incarnation.now = 'p|r2';
    expect(await request('check')).toEqual({ current: false });
    expect(session.active).toBe(false);
  });

  test('a cancelled wait ends now instead of at its timeout', async () => {
    const { request } = await bound('child', { now: 'p|r1' });
    const t0 = Date.now();
    const waiting = request('wait', { waitId: 'w1', timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await request('cancel', { waitId: 'w1' })).toEqual({ cancelled: true });
    expect(await waiting).toEqual({ ready: false, closed: false });
    expect(Date.now() - t0).toBeLessThan(5_000);
    // A wait needs an id the hub can cancel it by.
    expect(await request('wait', { timeoutMs: 10 })).toEqual({ error: 'malformed' });
  });

  test('a send needs the hub deadline; close is answered fenced and drops the channel', async () => {
    let writes = 0;
    const writer: InboxWriter = {
      incarnation: () => 'w',
      readiness: () => 'ready',
      write: async (_text, guard, claim) => {
        if (guard() !== null) return { kind: 'refused', code: 'unavailable' };
        claim();
        writes++;
        return { kind: 'accepted', method: 'test' };
      },
    };
    const { request, port } = await bound('child', { now: 'p|r1' }, writer);
    expect(await request('send', { requestId: 'a', parentSessionId: 'p', text: 'hi' })).toEqual({
      error: 'malformed',
    });
    expect(
      await request('send', {
        requestId: 'b',
        parentSessionId: 'p',
        text: 'hi',
        deadline: Date.now() + 5_000,
      }),
    ).toEqual({ result: { outcome: 'accepted', method: 'test' } });
    expect(writes).toBe(1);
    expect(await request('close')).toEqual({ closed: true, fenced: true });
    expect(port.connected).toBe(false);
  });
});
