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
          : undefined;
    const session = new DelegatedSession({
      port,
      launch,
      sessionId,
      incarnation: () => fs.readFileSync(incarnationFile, 'utf8').trim() || null,
      writer,
      log: () => {},
    });
    if (!(await session.bind())) process.exit(4);
    // Written whole, then renamed, so a reader never sees a partial file.
    fs.writeFileSync(`${incarnationFile}.hostArgs.tmp`, JSON.stringify(launch.hostArgs));
    fs.renameSync(`${incarnationFile}.hostArgs.tmp`, `${incarnationFile}.hostArgs`);
    setInterval(() => {
      if (mode !== 'slow-poll') session.noteIncarnation();
    }, 50);
  }
}
