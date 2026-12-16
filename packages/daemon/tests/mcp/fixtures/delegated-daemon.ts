/**
 * A session daemon's delegation side, alone: the real `awaitLaunchFrame` and `DelegatedSession`
 * over this process's real IPC channel, with the runtime incarnation read from a file the test
 * writes. `mode` makes it misbehave the ways a binding must refuse.
 *
 *   bun delegated-daemon.ts <sessionId> <incarnationFile> [normal|slow-poll|wrong-pid|wrong-nonce|silent]
 *
 * `slow-poll` reads the incarnation file only when asked (the hub's `check`), as a daemon whose
 * binding changed and whose poll has not run yet. `never-ready` gives a worker an inbox whose
 * harness never reports ready (a worker held at a dialog), so nothing is ever written.
 * `slow-write` gives a worker a ready inbox whose every write takes 1.5 s and is then accepted,
 * so a close or a revocation can arrive while a write is running. `refuse-launch` makes a worker
 * refuse its launch the way a worker daemon whose sources fail its own check does (`refuseLaunch`).
 *
 * M2: mode `board` gives a worker a ready inbox; every daemon writes its Board state (`<incarnationFile>.board-<sessionId>`) and the attention
 * it hears (`.attention-<sessionId>`, one JSON line each), and a worker turns each line the test
 * appends to `.emit-<sessionId>` (`question:<id>`, `completed`, `failed`) into what its session
 * would observe.
 */
import * as fs from 'node:fs';
import {
  DelegatedSession,
  type IpcPort,
  awaitLaunchFrame,
  refuseLaunch,
} from '../../../src/mcp/delegated-session.ts';
import type { InboxWriter } from '../../../src/session/session-inbox.ts';

const [sessionId = '', incarnationFile = '', mode = 'normal'] = process.argv.slice(2);
const port = process as unknown as IpcPort;

if (mode === 'silent') {
  // Never says it is listening.
  setInterval(() => {}, 1000);
} else {
  const launch = await awaitLaunchFrame(port, 5_000);
  if (!launch) process.exit(3);
  if (mode === 'refuse-launch' && launch.role === 'child') {
    await refuseLaunch(port, launch, 'the user Claude settings carry hooks');
    process.exit(2);
  }
  if (mode === 'wrong-pid' || mode === 'wrong-nonce') {
    process.send?.({
      t: 'bound',
      nonce: mode === 'wrong-nonce' ? 'not-the-nonce' : launch.nonce,
      pid: mode === 'wrong-pid' ? process.pid + 1 : process.pid,
      sessionId,
      incarnation: 'p|r',
    });
    setInterval(() => {}, 1000);
  } else {
    const writer: InboxWriter | undefined =
      mode === 'never-ready'
        ? {
            incarnation: () => 'never-ready',
            readiness: () => 'busy',
            write: async () => ({ kind: 'refused', code: 'busy' }),
          }
        : mode === 'slow-write'
          ? {
              incarnation: () => 'slow-write',
              readiness: () => 'ready',
              write: async (_text, guard, claim) => {
                if (guard() !== null) return { kind: 'refused', code: 'unavailable' };
                claim();
                await new Promise((resolve) => setTimeout(resolve, 1_500));
                return { kind: 'accepted', method: 'test' };
              },
            }
          : mode === 'board'
            ? {
                // M2: a worker that is always ready and accepts at once, so it has an inbox.
                incarnation: () => 'board',
                readiness: () => 'ready',
                write: async (_text, guard, claim) => {
                  if (guard() !== null) return { kind: 'refused', code: 'unavailable' };
                  claim();
                  return { kind: 'accepted', method: 'test' };
                },
              }
            : undefined;
    // M2: the Board state and the attention this daemon hears, written where the test reads them.
    const board = `${incarnationFile}.board-${sessionId}`;
    const attention = `${incarnationFile}.attention-${sessionId}`;
    const session: DelegatedSession = new DelegatedSession({
      port,
      launch,
      sessionId,
      incarnation: () => fs.readFileSync(incarnationFile, 'utf8').trim() || null,
      writer,
      log: () => {},
      onStateChange: () => {
        fs.writeFileSync(`${board}.tmp`, JSON.stringify(session.boardState()));
        fs.renameSync(`${board}.tmp`, board);
      },
      onAttention: (event) => fs.appendFileSync(attention, `${JSON.stringify(event)}\n`),
    });
    if (!(await session.bind())) process.exit(4);
    // M2: the test asks a worker to see a permission card or a completed turn, one line each.
    const emit = `${incarnationFile}.emit-${sessionId}`;
    let emitted = 0;
    setInterval(() => {
      let lines: string[] = [];
      try {
        lines = fs.readFileSync(emit, 'utf8').split('\n').filter(Boolean);
      } catch {
        return;
      }
      for (const line of lines.slice(emitted)) {
        if (line === 'completed') session.observeTurn('completed', 'done');
        else if (line === 'failed') session.observeTurn('failed', 'error');
        else if (line.startsWith('question:')) {
          session.observeMessage({
            type: 'question',
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            sessionId,
            question: { id: line.slice('question:'.length) },
          } as never);
        }
      }
      emitted = lines.length;
    }, 20);
    // Written whole, then renamed, so a reader never sees a partial file.
    fs.writeFileSync(`${incarnationFile}.hostArgs.tmp`, JSON.stringify(launch.hostArgs));
    fs.renameSync(`${incarnationFile}.hostArgs.tmp`, `${incarnationFile}.hostArgs`);
    setInterval(() => {
      if (mode !== 'slow-poll') session.noteIncarnation();
    }, 50);
  }
}
