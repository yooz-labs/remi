import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MESSAGE_DIRECTION,
  createAck,
  createAgentOutput,
  createDetachSessionAck,
  createError,
  createHelloAck,
  createPing,
  createQuestion,
  createQuestionResolved,
  createQuestionSnapshot,
  createRawPtyOutput,
  createRemiStatus,
  createReplayBatch,
  deserialize,
  generateId,
  now,
  serialize,
} from '@remi/shared';
import type {
  Message,
  MessageHandlers,
  ProtocolMessageMap,
  Question,
  RemiStatus,
  UUID,
} from '@remi/shared';
import { formatQuestionBanner, runAttachClient } from '../../src/cli/attach-client.ts';
import { HEARTBEAT_MS } from '../../src/cli/status-bar.ts';
import { childEnv } from '../helpers/child-env.ts';

const TEST_PORT = 9873;

function makeMessage(content: string): Message {
  return {
    id: generateId(),
    sessionId: generateId() as UUID,
    sender: 'agent',
    content,
    createdAt: now(),
    state: 'delivered',
    stateChangedAt: now(),
    isEditing: false,
  };
}

describe('runAttachClient', () => {
  const temporaryDirectories = new Set<string>();
  afterAll(() => {
    expect(
      [...temporaryDirectories].filter((directory) => fs.existsSync(directory)),
      'owned attachment fixture directories must be removed',
    ).toEqual([]);
  });
  let server: ReturnType<typeof Bun.serve> | null = null;
  let outputDirectory: string | null = null;
  let outputPath: string;
  let outputFd = -1;
  let outputClosed = true;

  function setupOutput(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-test-'));
    temporaryDirectories.add(dir);
    outputDirectory = dir;
    outputPath = path.join(dir, 'output.txt');
    fs.writeFileSync(outputPath, '');
    outputFd = fs.openSync(outputPath, 'w');
    outputClosed = false;
  }

  function readOutput(): string {
    if (!outputClosed) {
      fs.closeSync(outputFd);
      outputClosed = true;
    }
    return fs.readFileSync(outputPath, 'utf-8');
  }

  afterEach(() => {
    try {
      if (server) server.stop(true);
    } finally {
      server = null;
      try {
        if (!outputClosed) fs.closeSync(outputFd);
      } finally {
        outputClosed = true;
        outputFd = -1;
        if (outputDirectory !== null) {
          fs.rmSync(outputDirectory, { recursive: true });
          outputDirectory = null;
        }
      }
    }
  });

  test('sends hello with resumeSessionId', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const receivedMessages: string[] = [];

    server = Bun.serve({
      port: TEST_PORT,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          receivedMessages.push(text);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            // Verify resumeSessionId is set
            const hello = msg;
            expect(hello.resumeSessionId).toBe(targetSessionId);

            // Send hello_ack then close after a short delay
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => ws.close(), 100);
          }
        },
        close() {},
      },
    });

    const result = await runAttachClient({
      host: 'localhost',
      port: TEST_PORT,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('[attached to session');
    expect(result.reason).toBe('connection_closed');
  });

  test('suppresses agent_output in replay batch (raw PTY provides full view)', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 1,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));

            // Send a replay batch with agent output
            const replayMsg = createAgentOutput(makeMessage('Hello from replay'));
            ws.send(serialize(createReplayBatch(targetSessionId as UUID, [replayMsg], true)));

            // Close after sending
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 1,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    // agent_output is suppressed in terminal attach mode; raw PTY provides the view
    expect(output).not.toContain('Hello from replay');
  });

  test('returns error when server is not running', async () => {
    setupOutput();
    const unusedPort = 9875;
    const result = await runAttachClient({
      host: 'localhost',
      port: unusedPort,
      sessionId: generateId(),
      timeout: 1000,
      outputFd,
    });
    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('error');
  });

  test('handles SESSION_ENDED with clean exit', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 2,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(serialize(createError('SESSION_ENDED', 'Session ended')));
            }, 50);
          }
        },
        close() {},
      },
    });

    const result = await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 2,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('[session ended]');
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('session_ended');
  });

  test('responds to ping with pong', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const receivedMessages: string[] = [];

    server = Bun.serve({
      port: TEST_PORT + 3,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          receivedMessages.push(text);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            // Send a ping after hello_ack
            setTimeout(() => {
              ws.send(serialize(createPing()));
            }, 50);
            // Close after giving time for pong
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 3,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    // Find the pong response in received messages
    const pongMsg = receivedMessages.find((text) => {
      const msg = deserialize(text);
      return msg?.type === 'pong';
    });
    expect(pongMsg).toBeTruthy();
  });

  function mkRemiStatus(targetSessionId: UUID, overrides: Partial<RemiStatus> = {}): RemiStatus {
    return {
      pid: 1,
      connections: 1,
      sessionStatus: 'idle',
      adapters: ['ws'],
      wsPort: 19924,
      sessionId: targetSessionId,
      repo: 'remi',
      branch: 'develop',
      attached: true,
      queuedCount: 0,
      ...overrides,
    };
  }

  function makeQuestion(text: string, held = true): Question {
    return {
      id: generateId() as UUID,
      text,
      options: [
        { label: 'Yes', value: 'yes', isRecommended: true, isYes: true, isNo: false },
        { label: 'No', value: 'no', isRecommended: false, isYes: false, isNo: true },
      ],
      allowsFreeText: false,
      isAnswered: false,
      ...(held ? { held: true } : {}),
    };
  }

  // #1026: pin the exact byte sequence so the clear-line lead (`\r\x1b[2K`)
  // and the trailing `\r\n` on every line — the shape that keeps the TUI
  // spinner off the cue's row and lets it resume on a fresh row below —
  // can't regress back to a bare `\r\n` lead without this test failing.
  test('formatQuestionBanner clears the current row before the cue text', () => {
    const question = makeQuestion('Allow file edit?');
    const banner = formatQuestionBanner(question);

    expect(banner).toBe(
      '\r\x1b[2K\x1b[36m[remi] pending question: Allow file edit?\x1b[0m\r\n' +
        '\x1b[36m[remi] options: 1) Yes  2) No\x1b[0m\r\n' +
        '\x1b[2m[remi] answer the prompt here or on your phone\x1b[0m\r\n',
    );
  });

  // #1178: a card's text can carry a command (a Codex approval), and the banner writes it to the
  // user's terminal. Terminal escape sequences in it would run there (a clipboard write, a report
  // query whose reply the attach client forwards as keystrokes into the agent's terminal, a line
  // overwrite), and a bidi control reorders what the person reads. The text and the option labels
  // come out escaped; the banner's own sequences are the only ones left.
  test('formatQuestionBanner escapes terminal and bidi controls in the text and the option labels, and changes nothing else', () => {
    const bidiOverride = String.fromCharCode(0x202e);
    const isolate = String.fromCharCode(0x2066);
    const hostile = `ls\x1b]52;c;QUJD\x07 \x1b[2K\r ${bidiOverride}fdp.exe`;
    const question: Question = {
      ...makeQuestion(hostile),
      options: [
        { label: 'Yes\x1b[6n', value: '1', isRecommended: true, isYes: true, isNo: false },
        { label: `No${isolate}`, value: '2', isRecommended: false, isYes: false, isNo: true },
      ],
    };
    const banner = formatQuestionBanner(question);
    expect(banner).toBe(
      '\r\x1b[2K\x1b[36m[remi] pending question: ls\\u001B]52;c;QUJD\\u0007 \\u001B[2K\\u000D \\u202Efdp.exe\x1b[0m\r\n' +
        '\x1b[36m[remi] options: 1) Yes\\u001B[6n  2) No\\u2066\x1b[0m\r\n' +
        '\x1b[2m[remi] answer the prompt here or on your phone\x1b[0m\r\n',
    );
    expect(banner).not.toContain('\x07');
    expect(banner).not.toContain(bidiOverride);
    expect(banner).not.toContain(isolate);
    // Only the banner's own escape sequences remain: the row clear, the colors, the reset.
    expect(banner.match(/\x1b/g)).toHaveLength(7);
  });

  test('formatQuestionBanner omits the options line when there are none', () => {
    const question: Question = { ...makeQuestion('Allow file edit?'), options: [] };
    const banner = formatQuestionBanner(question);

    expect(banner).toBe(
      '\r\x1b[2K\x1b[36m[remi] pending question: Allow file edit?\x1b[0m\r\n' +
        '\x1b[2m[remi] answer the prompt here or on your phone\x1b[0m\r\n',
    );
  });

  // #753: a question pushed through the `held` path is pushed at hook time,
  // before Claude paints anything (built for held permissions, Model B, whose
  // prompts never painted; since #1125 only multi-choice / design escalations
  // use it) — the LIVE question message is the first signal an attached
  // terminal gets, and it must render.
  test('renders a banner for a LIVE held question (held prompts never paint the PTY)', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const question = makeQuestion('Allow file edit?');

    server = Bun.serve({
      port: TEST_PORT + 4,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              // Duplicate delivery (daemon re-send + broadcast): renders once.
              ws.send(serialize(createQuestion(question, targetSessionId as UUID)));
              ws.send(serialize(createQuestion(question, targetSessionId as UUID)));
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 4,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('[remi] pending question: Allow file edit?');
    expect(output).toContain('1) Yes  2) No');
    expect(output).toContain('answer the prompt here or on your phone');
    // Bannered exactly once despite the duplicate delivery.
    expect(output.split('pending question: Allow file edit?').length).toBe(2);
  });

  // #760 review finding 1: the daemon emits multiple `question` messages per
  // VISIBLE prompt cycle (hook bridge + PTY parser, different ids); only held
  // questions — which never render natively — may banner.
  test('does NOT banner a non-held live question (its prompt renders natively in raw PTY)', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const question = makeQuestion('Allow Bash: ls?', /* held */ false);

    server = Bun.serve({
      port: TEST_PORT + 8,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(serialize(createQuestion(question, targetSessionId as UUID)));
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 8,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).not.toContain('Allow Bash: ls?');
    expect(output).not.toContain('pending question');
  });

  test('suppresses questions inside a replay batch (history cannot prove pendingness)', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const question = makeQuestion('Old replayed question?');

    server = Bun.serve({
      port: TEST_PORT + 5,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            ws.send(
              serialize(
                createReplayBatch(
                  targetSessionId as UUID,
                  [createQuestion(question, targetSessionId as UUID)],
                  true,
                ),
              ),
            );
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 5,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    // A replayed question may have been answered long ago (question_resolved
    // is never recorded into history), so no banner.
    expect(output).not.toContain('Old replayed question?');
  });

  test('acknowledges question_resolved only for questions it bannered', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const question = makeQuestion('Allow push?');
    const unrelatedQuestionId = generateId() as UUID;

    server = Bun.serve({
      port: TEST_PORT + 6,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              // A resolved broadcast for a question never bannered: silent.
              ws.send(
                serialize(
                  createQuestionResolved(targetSessionId as UUID, unrelatedQuestionId, 'answered'),
                ),
              );
              ws.send(serialize(createQuestion(question, targetSessionId as UUID)));
              ws.send(
                serialize(createQuestionResolved(targetSessionId as UUID, question.id, 'answered')),
              );
            }, 50);
            setTimeout(() => ws.close(), 250);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 6,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('[remi] pending question: Allow push?');
    expect(output.split('[remi] question answered').length).toBe(2); // exactly once
  });

  // #754: remi_status is display state for the reserved-row bar; on a non-TTY
  // output (piped/tests) the bar never starts and nothing is printed.
  test('consumes remi_status without printing when stdout is not a TTY', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 7,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(targetSessionId as UUID, {
                    pid: 1,
                    connections: 1,
                    sessionStatus: 'thinking',
                    adapters: ['ws'],
                    wsPort: 19924,
                    sessionId: targetSessionId as UUID,
                    repo: 'remi',
                    branch: 'develop',
                    attached: true,
                    queuedCount: 0,
                  }),
                ),
              );
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 7,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    // No bar escapes (reverse video / DECSTBM) and no bar label leaked. (The
    // "[attached to session ...]" header is unrelated and expected.)
    expect(output).not.toContain('| attached');
    expect(output).not.toContain('\x1b[7m');
    expect(output).not.toContain('\x1b[1;');
  });

  // #932: statusBarEligible lets a test force the bar on without a real TTY,
  // proving the positive case the "not a TTY" test above only proves the
  // negative of.
  test('paints the reserved-row bar when statusBarEligible is forced true', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 12,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(targetSessionId as UUID, mkRemiStatus(targetSessionId as UUID)),
                ),
              );
              // #932: the daemon always sends question_snapshot (even empty)
              // right after hello_ack via resendPendingQuestions; the bar's
              // first paint is gated on having observed one.
              ws.send(serialize(createQuestionSnapshot(targetSessionId as UUID, [])));
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 12,
      sessionId: targetSessionId,
      timeout: 6000,
      outputFd,
      statusBarEligible: true,
    });

    const output = readOutput();
    expect(output).toContain('\x1b[7m'); // reverse-video bar paint
    expect(output).toContain('\x1b[1;'); // DECSTBM scroll-region assertion
  });

  // #932: attach-client's own StatusBar (the same class the wrapper draws,
  // #754) had NO hasLiveQuestions wiring at all before this fix -- the
  // ~250ms timer painted straight through a live question on this path.
  // question_snapshot (sent on attach and on every change, #753/#798) is the
  // signal that now drives it, and the bar's first-ever paint is deferred
  // until one has been observed (a second review fix) so it cannot read
  // "no question" for a session that already has one live. Proves the
  // mechanism end to end on the REAL attach-client code path (not a
  // StatusBar unit test): the first live-question paint, and — since #1038
  // removed the freeze — the bar continuing to
  // track status for as long as the question stays open, with raw_pty_output
  // flowing the whole time so the PTY is never quiescent.
  test('the bar keeps tracking status while a question (question_snapshot) stays live', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const questionId = generateId() as UUID;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let spinner: ReturnType<typeof setInterval> | undefined;
    let questionLive = false;
    let sendThinking: (() => void) | undefined;
    let resolveQuestion: (() => void) | undefined;
    let closePeer: (() => void) | undefined;
    const later = (callback: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        callback();
      }, ms);
      timers.add(timer);
    };
    const barsIn = (output: string) =>
      [...output.matchAll(/\x1b\[7m([^\x1b]*)\x1b\[0m/g)].map((m) => m[1]);
    const currentBars = () => barsIn(fs.readFileSync(outputPath, 'utf-8'));
    const observe = async (predicate: () => boolean, boundMs: number) => {
      const deadline = performance.now() + boundMs;
      while (!predicate() && performance.now() < deadline) await Bun.sleep(20);
      return predicate();
    };
    server = Bun.serve({
      port: TEST_PORT + 13,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (msg?.type !== 'hello') return;
          closePeer = () => ws.close();
          // A real delayed response makes a pre-connect fixed peek invalid: the
          // heartbeat belongs to the actual first paint, not the test's start.
          later(() => {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            // Ordered real frames, not delayed setup timers: attach-client's
            // latestStatus is null until the idle frame is consumed, so its
            // first idle paint proves the live snapshot was consumed first.
            questionLive = true;
            ws.send(serialize(createQuestionSnapshot(targetSessionId as UUID, [questionId])));
            ws.send(
              serialize(
                createRemiStatus(
                  targetSessionId as UUID,
                  mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'idle' }),
                ),
              ),
            );
            // Keep the actual PTY forwarder busy while the question is live;
            // quiescence must not be needed for its status heartbeat (#1038).
            spinner = setInterval(() => {
              ws.send(
                serialize(
                  createRawPtyOutput(
                    Buffer.from('\r* Running...').toString('base64'),
                    targetSessionId as UUID,
                  ),
                ),
              );
            }, 150);
            sendThinking = () =>
              ws.send(
                serialize(
                  createRemiStatus(
                    targetSessionId as UUID,
                    mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'thinking' }),
                  ),
                ),
              );
            resolveQuestion = () => {
              questionLive = false;
              ws.send(serialize(createQuestionSnapshot(targetSessionId as UUID, [])));
            };
          }, 600);
        },
        close() {},
      },
    });
    const attaching = runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 13,
      sessionId: targetSessionId,
      timeout: 6000,
      outputFd,
      statusBarEligible: true,
    });
    let onsetObserved = false;
    let thinkingWhileLive = false;
    let midQuestionOutput = '';
    try {
      onsetObserved = await observe(() => {
        const output = fs.readFileSync(outputPath, 'utf-8');
        // Actual forwarded spinner bytes prove the PTY gate has observed
        // activity; the ordered snapshot/status frames prove live onset.
        return (
          questionLive &&
          barsIn(output)[0]?.includes('idle') === true &&
          output.includes('\r* Running...')
        );
      }, 2000);
      if (onsetObserved) {
        if (!sendThinking) throw new Error('thinking sender missing after live onset');
        sendThinking();
        // Heartbeat plus two 250ms render ticks is a bounded scheduling margin,
        // measured from observed onset. Resolution cannot make this pass.
        thinkingWhileLive = await observe(
          () => questionLive && currentBars().at(-1)?.includes('thinking') === true,
          HEARTBEAT_MS + 500,
        );
      }
      midQuestionOutput = fs.readFileSync(outputPath, 'utf-8');
      resolveQuestion?.();
      // Independently retain the resumed paint boundary before closing.
      await observe(() => currentBars().at(-1)?.includes('thinking') === true, 500);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      clearInterval(spinner);
      closePeer?.();
      await attaching;
    }
    const midBars = barsIn(midQuestionOutput);
    expect(onsetObserved).toBe(true);
    expect(thinkingWhileLive).toBe(true);
    expect(midBars[0]).toContain('idle');
    expect(midBars.at(-1)).toContain('thinking');
    const bars = barsIn(readOutput());
    expect(bars.at(-1)).toContain('thinking');
    // The busy-PTY gate also suppresses routine ticks; keep the finite paint
    // count without claiming this alone isolates byte-identical deduplication.
    expect(bars.length).toBeLessThanOrEqual(5);
  });

  // #932: an older daemon that never sends question_snapshot must not lose
  // the bar entirely -- deferring is a bound (createStatusBar()'s 500ms
  // fallback), not a block.
  test('the bar still starts via the fallback timeout when no question_snapshot ever arrives', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 14,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            // Deliberately never sends question_snapshot.
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(targetSessionId as UUID, mkRemiStatus(targetSessionId as UUID)),
                ),
              );
            }, 50);
            setTimeout(() => ws.close(), 900);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 14,
      sessionId: targetSessionId,
      timeout: 6000,
      outputFd,
      statusBarEligible: true,
    });

    const output = readOutput();
    expect(output).toContain('\x1b[7m'); // the bar started anyway, past the fallback bound
  });

  // #932 durable fix: proves the REAL wiring end to end (real
  // `PtyQuiescenceGate`, fed by real `raw_pty_output` messages through
  // `writeRawBytes`), not just StatusBar in isolation. A chunk that leaves
  // the stream mid-escape-sequence must suppress the bar until BOTH gates
  // clear -- and the two checkpoints below prove they are two SEPARATE
  // gates, not one: the boundary clears well before quiescence does, and a
  // routine repaint still waits for both.
  test('a raw_pty_output chunk ending mid-escape-sequence suppresses the bar until the boundary clears AND the PTY goes quiet', async () => {
    setupOutput();
    const targetSessionId = generateId();
    // A CSI introducer with no final byte -- the stream is left inside an
    // unterminated escape sequence, exactly the #932 mode-1 hazard.
    const dirtyChunk = Buffer.from([0x1b, 0x5b]).toString('base64'); // ESC [
    const completingChunk = Buffer.from('31m', 'utf-8').toString('base64'); // ...31m

    server = Bun.serve({
      port: TEST_PORT + 15,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(
                    targetSessionId as UUID,
                    mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'idle' }),
                  ),
                ),
              );
            }, 50);
            // Unblocks the deferred first paint -- status A ("idle"), painted.
            setTimeout(() => {
              ws.send(serialize(createQuestionSnapshot(targetSessionId as UUID, [])));
            }, 100);
            // Leaves the boundary dirty from here on.
            setTimeout(() => {
              ws.send(serialize(createRawPtyOutput(dirtyChunk, targetSessionId as UUID)));
            }, 150);
            // A real status change, stored but must not paint while dirty.
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(
                    targetSessionId as UUID,
                    mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'thinking' }),
                  ),
                ),
              );
            }, 200);
            // Completes the sequence: boundary clears here, but this same
            // chunk also resets the quiescence window from this instant.
            setTimeout(() => {
              ws.send(serialize(createRawPtyOutput(completingChunk, targetSessionId as UUID)));
            }, 550);
            setTimeout(() => ws.close(), 1400);
          }
        },
        close() {},
      },
    });

    let atBoundaryDirty = '';
    setTimeout(() => {
      atBoundaryDirty = fs.readFileSync(outputPath, 'utf-8');
    }, 500); // well after the status change at t=200, boundary still dirty

    let afterBoundaryClearsButNotQuiescent = '';
    setTimeout(() => {
      afterBoundaryClearsButNotQuiescent = fs.readFileSync(outputPath, 'utf-8');
    }, 750); // boundary cleared at t=550, but only 200ms of quiet (< QUIESCENCE_MS)

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 15,
      sessionId: targetSessionId,
      timeout: 6000,
      outputFd,
      statusBarEligible: true,
    });

    const barsIn = (text: string) =>
      [...text.matchAll(/\x1b\[7m([^\x1b]*)\x1b\[0m/g)].map((m) => m[1]);

    const dirtyBars = barsIn(atBoundaryDirty);
    expect(dirtyBars.length).toBe(1); // only the onset paint; status change never landed
    expect(dirtyBars[0]).toContain('idle');

    const cleanNotQuietBars = barsIn(afterBoundaryClearsButNotQuiescent);
    expect(cleanNotQuietBars.length).toBe(1); // boundary alone is not enough
    expect(cleanNotQuietBars[0]).toContain('idle');

    const output = readOutput();
    const finalBars = barsIn(output);
    // Once both the boundary is clean AND the PTY has been quiet for
    // QUIESCENCE_MS, the routine repaint finally lands with the status
    // change that was stored back at t=200.
    expect(finalBars.length).toBe(2);
    expect(finalBars[1]).toContain('thinking');
  });

  // #932 durable fix bonus signal: a bare ESC[r (DECSTBM full-screen
  // scroll-region reset) must trigger an immediate repaint rather than
  // waiting for the normal tick, the quiescence window, or the heartbeat --
  // row N is unprotected until DECSTBM is re-asserted. Timed to land well
  // before the bar's first regular timer tick (~250ms after start()) and
  // far under QUIESCENCE_MS/HEARTBEAT_MS, so the only mechanism that can
  // explain the second paint is the immediate trigger.
  test('a bare ESC[r in raw_pty_output triggers an immediate repaint', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const resetChunk = Buffer.from([0x1b, 0x5b, 0x72]).toString('base64'); // ESC [ r

    server = Bun.serve({
      port: TEST_PORT + 16,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(
                    targetSessionId as UUID,
                    mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'idle' }),
                  ),
                ),
              );
            }, 50);
            // Unblocks the deferred first paint -- status A ("idle"), painted.
            setTimeout(() => {
              ws.send(serialize(createQuestionSnapshot(targetSessionId as UUID, [])));
            }, 100);
            // A real status change, stored but not yet painted.
            setTimeout(() => {
              ws.send(
                serialize(
                  createRemiStatus(
                    targetSessionId as UUID,
                    mkRemiStatus(targetSessionId as UUID, { sessionStatus: 'thinking' }),
                  ),
                ),
              );
            }, 200);
            // Sent well before the first regular ~250ms tick (start() was
            // called at t=100, so the first regular tick lands at ~t=350).
            setTimeout(() => {
              ws.send(serialize(createRawPtyOutput(resetChunk, targetSessionId as UUID)));
            }, 270);
            // Closes before the first regular tick and far under both
            // QUIESCENCE_MS (500) and HEARTBEAT_MS (2000).
            setTimeout(() => ws.close(), 320);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 16,
      sessionId: targetSessionId,
      timeout: 6000,
      outputFd,
      statusBarEligible: true,
    });

    const output = readOutput();
    const barMatches = [...output.matchAll(/\x1b\[7m([^\x1b]*)\x1b\[0m/g)];
    expect(barMatches.length).toBe(2);
    expect(barMatches[0]?.[1]).toContain('idle');
    expect(barMatches[1]?.[1]).toContain('thinking');

    // #932 review finding 2: a paint count alone does not prove ordering --
    // the immediate repaint is worthless (and actively harmful) if it lands
    // on the wire BEFORE the ESC[r that triggered it, since the reset would
    // then immediately undo the correction. The bar's own paints always
    // include DECSTBM with explicit params (`\x1b[1;Nr`), so the first
    // literal bare `\x1b[r` in the raw output can only be our injected
    // reset chunk (the only other source, the teardown clear sequence,
    // writes its own bare `\x1b[r` later still, on WS close).
    const resetIndex = output.indexOf('\x1b[r');
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    const secondBarIndex = barMatches[1]?.index;
    expect(secondBarIndex).toBeDefined();
    expect(secondBarIndex as number).toBeGreaterThan(resetIndex);
  });

  // #898: renderMessage's total-dispatch handler for raw_pty_output was
  // exercised only indirectly before (nothing asserted on decoded bytes).
  test('renders decoded raw_pty_output bytes to output', async () => {
    setupOutput();
    const targetSessionId = generateId();
    const payload = Buffer.from('hello from the pty\n', 'utf-8').toString('base64');

    server = Bun.serve({
      port: TEST_PORT + 9,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(serialize(createRawPtyOutput(payload, targetSessionId as UUID)));
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 9,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('hello from the pty');
  });

  // #898: the generic `error` branch (any code other than the early-return
  // SESSION_ENDED/SESSION_BUSY specials handled before renderMessage is
  // reached) was never exercised by name.
  test('renders a generic error inline without ending the session', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 10,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(serialize(createError('SOME_OTHER_CODE', 'transient glitch')));
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    const result = await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 10,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).toContain('[error: SOME_OTHER_CODE - transient glitch]');
    // Unlike SESSION_ENDED/SESSION_BUSY, a generic error code does not end
    // the attach session; the connection just closes normally afterward.
    expect(result.reason).toBe('connection_closed');
  });

  // #898: `ack` is direction 'both' and genuinely arrives here — the daemon
  // acks messages this client sends (e.g. terminal_resize, user_input) — but
  // attach-client has never rendered acks and must keep not rendering them.
  // Proves the 'ignore' entry for a real (not merely hypothetical) inbound
  // type is correct, not just unreachable code. (Sent right after hello_ack,
  // not gated on a specific client message, since process.stdout.columns/
  // rows are unset in this non-TTY test environment and attach-client skips
  // its own resize sends in that case.)
  test('ignores a real ack reply without printing or crashing', async () => {
    setupOutput();
    const targetSessionId = generateId();

    server = Bun.serve({
      port: TEST_PORT + 11,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, data) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          const msg = deserialize(text);
          if (!msg) return;

          if (msg.type === 'hello') {
            ws.send(serialize(createHelloAck('1.0.0', targetSessionId as UUID)));
            setTimeout(() => {
              ws.send(
                serialize(
                  createAck({ messageId: generateId(), state: 'delivered', timestamp: now() }),
                ),
              );
            }, 50);
            setTimeout(() => ws.close(), 200);
          }
        },
        close() {},
      },
    });

    const result = await runAttachClient({
      host: 'localhost',
      port: TEST_PORT + 11,
      sessionId: targetSessionId,
      timeout: 3000,
      outputFd,
    });

    const output = readOutput();
    expect(output).not.toContain('ack');
    expect(output).not.toContain('[error');
    expect(result.reason).toBe('connection_closed');
  });
});

// --- Compile-time totality demonstration (#898 acceptance criterion) ---
//
// attach-client.ts's renderMessage builds a `MessageHandlers<keyof
// ProtocolMessageMap, void>` literal covering every registry key (see the
// doc comment on renderMessage for why the map is sized to the full
// registry rather than a narrower daemon-to-client-only alias). This proves
// the mechanism directly against that same type: a handler map missing one
// key does not satisfy it. Verified live (not just present): removing
// `question_snapshot: 'ignore'` from attach-client.ts's actual handlers
// object and running `bun run typecheck` produced `TS2741: Property
// 'question_snapshot' is missing in type '{...}' but required in type
// 'MessageHandlers<keyof ProtocolMessageMap, void>'` at the object literal;
// restoring the entry made it pass again.
describe('renderMessage handler map is total (compile-time, #898)', () => {
  test('a handler map missing one registry key is rejected by MessageHandlers<keyof ProtocolMessageMap>', () => {
    const registryTypes = Object.keys(MESSAGE_DIRECTION) as (keyof ProtocolMessageMap)[];
    const allButOne = registryTypes.filter((t) => t !== 'question_snapshot');
    const missingOneHandler = Object.fromEntries(
      allButOne.map((t) => [t, 'ignore' as const]),
    ) as MessageHandlers<Exclude<keyof ProtocolMessageMap, 'question_snapshot'>>;

    expect(Object.keys(missingOneHandler).length).toBe(registryTypes.length - 1);

    // @ts-expect-error - deliberately missing 'question_snapshot'; assigning
    // to the full MessageHandlers<keyof ProtocolMessageMap> type must fail.
    // This is the shape attach-client.ts's renderMessage handler map has:
    // forgetting a registry key is a build error here, not a silent runtime
    // no-op (#898's acceptance criterion). Removing this comment to check
    // the assignment is unguarded is how this was verified (see file header
    // note above and the dispatch.ts pattern this mirrors).
    const incomplete: MessageHandlers<keyof ProtocolMessageMap> = missingOneHandler;
    void incomplete;
  });

  test('the same map WITH the key present satisfies the full type', () => {
    const registryTypes = Object.keys(MESSAGE_DIRECTION) as (keyof ProtocolMessageMap)[];
    const complete = Object.fromEntries(
      registryTypes.map((t) => [t, 'ignore' as const]),
    ) as MessageHandlers<keyof ProtocolMessageMap>;

    const total: MessageHandlers<keyof ProtocolMessageMap> = complete;
    expect(Object.keys(total).length).toBe(registryTypes.length);
  });
});

describe('runAttachClient outer OPOST lifecycle on real PTY', () => {
  test('disables OPOST after attach banner, passes bare LF verbatim, and restores OPOST before exit newline', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-opost-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');
    const rawOutputMod = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');

    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                const payload = Buffer.from('AGY_L1\nAGY_L2\x1b[3C\n', 'utf8').toString('base64');
                ws.send(serialize(createRawPtyOutput(payload, targetSessionId)));
              }, 30);
              setTimeout(() => {
                ws.send(serialize(createError('SESSION_ENDED', 'Session ended')));
              }, 80);
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};
        import { parseOpostEnabled } from ${JSON.stringify(rawOutputMod)};

        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
        });
        const stty = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        const finalOpost = parseOpostEnabled(Buffer.from(stty.stdout).toString('utf8'));
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ res, finalOpost }));
      `;

      const chunks: Buffer[] = [];
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(_term, chunk) {
            chunks.push(Buffer.from(chunk));
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        finalOpost: boolean | null;
      };
      expect(saved.res).toEqual({ exitCode: 0, reason: 'session_ended' });
      expect(saved.finalOpost).toBe(true);

      const text = Buffer.concat(chunks).toString('latin1');
      expect(text).toContain('(Ctrl+B d to detach)\r\n');
      expect(text).toContain('AGY_L1\nAGY_L2\x1b[3C\n');
      expect(text).not.toContain('AGY_L1\r\n');
      expect(text).toContain('\r\n[session ended]\r\n');
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restores OPOST before printing [detached] and final newline on Ctrl+B d', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-detach-opost-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');
    const rawOutputMod = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');

    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                const payload = Buffer.from('RAW_DETACH\n', 'utf8').toString('base64');
                ws.send(serialize(createRawPtyOutput(payload, targetSessionId)));
              }, 30);
            } else if (msg.type === 'detach_session') {
              ws.send(serialize(createDetachSessionAck(targetSessionId, true)));
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};
        import { parseOpostEnabled } from ${JSON.stringify(rawOutputMod)};

        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
        });
        const stty = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        const finalOpost = parseOpostEnabled(Buffer.from(stty.stdout).toString('utf8'));
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ res, finalOpost }));
      `;

      const chunks: Buffer[] = [];
      let seen = '';
      let sentDetach = false;
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(term, chunk) {
            chunks.push(Buffer.from(chunk));
            seen += Buffer.from(chunk).toString('latin1');
            if (!sentDetach && seen.includes('RAW_DETACH\n')) {
              sentDetach = true;
              term.write('\x02d');
            }
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(sentDetach).toBe(true);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        finalOpost: boolean | null;
      };
      expect(saved.res).toEqual({ exitCode: 0, reason: 'detached' });
      expect(saved.finalOpost).toBe(true);

      const text = Buffer.concat(chunks).toString('latin1');
      expect(text).toContain('RAW_DETACH\n');
      expect(text).not.toContain('RAW_DETACH\r\n');
      expect(text).toContain('[detached]\r\n');
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restores OPOST and raw mode and removes listeners on SIGTERM while attached', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-sigterm-opost-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');
    const rawOutputMod = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');

    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                const payload = Buffer.from('SIGTERM_RAW\n', 'utf8').toString('base64');
                ws.send(serialize(createRawPtyOutput(payload, targetSessionId)));
              }, 30);
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};
        import { parseOpostEnabled } from ${JSON.stringify(rawOutputMod)};

        const beforeCounts = {
          sigint: process.listenerCount('SIGINT'),
          sigterm: process.listenerCount('SIGTERM'),
          sighup: process.listenerCount('SIGHUP'),
          exit: process.listenerCount('exit'),
        };
        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
        });
        const afterCounts = {
          sigint: process.listenerCount('SIGINT'),
          sigterm: process.listenerCount('SIGTERM'),
          sighup: process.listenerCount('SIGHUP'),
          exit: process.listenerCount('exit'),
        };
        const stty = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        const sttyText = Buffer.from(stty.stdout).toString('utf8');
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
          res,
          beforeCounts,
          afterCounts,
          finalOpost: parseOpostEnabled(sttyText),
          hasIcanon: /(?:^|\\s)icanon(?:\\s|$)/.test(sttyText),
          hasEcho: /(?:^|\\s)echo(?:\\s|$)/.test(sttyText),
        }));
      `;

      const chunks: Buffer[] = [];
      let seen = '';
      let sentTerm = false;
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(_term, chunk) {
            chunks.push(Buffer.from(chunk));
            seen += Buffer.from(chunk).toString('latin1');
            if (!sentTerm && seen.includes('SIGTERM_RAW\n')) {
              sentTerm = true;
              proc?.kill('SIGTERM');
            }
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(sentTerm).toBe(true);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        beforeCounts: Record<string, number>;
        afterCounts: Record<string, number>;
        finalOpost: boolean | null;
        hasIcanon: boolean;
        hasEcho: boolean;
      };
      expect(saved.res).toEqual({ exitCode: 143, reason: 'error' });
      expect(saved.afterCounts).toEqual(saved.beforeCounts);
      expect(saved.finalOpost).toBe(true);
      expect(saved.hasIcanon).toBe(true);
      expect(saved.hasEcho).toBe(true);

      const text = Buffer.concat(chunks).toString('latin1');
      expect(text).toContain('SIGTERM_RAW\n');
      expect(text).not.toContain('SIGTERM_RAW\r\n');
      expect(text.endsWith('\r\n')).toBe(true);
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restores OPOST before printing [connection lost] on ws.onclose after hello_ack', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-onclose-opost-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');
    const rawOutputMod = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');

    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                const payload = Buffer.from('CLOSE_RAW\n', 'utf8').toString('base64');
                ws.send(serialize(createRawPtyOutput(payload, targetSessionId)));
              }, 30);
              setTimeout(() => {
                ws.close();
              }, 80);
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};
        import { parseOpostEnabled } from ${JSON.stringify(rawOutputMod)};

        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
        });
        const stty = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        const finalOpost = parseOpostEnabled(Buffer.from(stty.stdout).toString('utf8'));
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ res, finalOpost }));
      `;

      const chunks: Buffer[] = [];
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(_term, chunk) {
            chunks.push(Buffer.from(chunk));
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        finalOpost: boolean | null;
      };
      expect(saved.res).toEqual({ exitCode: 1, reason: 'connection_closed' });
      expect(saved.finalOpost).toBe(true);

      const text = Buffer.concat(chunks).toString('latin1');
      expect(text).toContain('CLOSE_RAW\n');
      expect(text).not.toContain('CLOSE_RAW\r\n');
      expect(text).toContain('\r\n[connection lost]\r\n');
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('restores OPOST before printing error on post-hello_ack ws.onerror', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-onerror-opost-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');
    const rawOutputMod = path.resolve(import.meta.dir, '../../src/cli/tty-raw-output.ts');

    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                const payload = Buffer.from('ERR_RAW\n', 'utf8').toString('base64');
                ws.send(serialize(createRawPtyOutput(payload, targetSessionId)));
              }, 30);
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};
        import { parseOpostEnabled } from ${JSON.stringify(rawOutputMod)};

        let socket: WebSocket | null = null;
        let triggered = false;
        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
          onWebSocket: (ws) => {
            socket = ws;
            ws.addEventListener('message', (event) => {
              if (!triggered && String(event.data).includes('raw_pty_output')) {
                triggered = true;
                setTimeout(() => {
                  ws.dispatchEvent(new Event('error'));
                }, 20);
              }
            });
          },
        });
        // Dispatch a second error event after teardown to verify the resolved guard suppresses duplicate writes.
        socket?.dispatchEvent(new Event('error'));
        const stty = Bun.spawnSync(['stty', '-a'], {
          stdin: Bun.file(1),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { LC_ALL: 'C' },
        });
        const finalOpost = parseOpostEnabled(Buffer.from(stty.stdout).toString('utf8'));
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ res, finalOpost }));
      `;

      const chunks: Buffer[] = [];
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(_term, chunk) {
            chunks.push(Buffer.from(chunk));
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        finalOpost: boolean | null;
      };
      expect(saved.res).toEqual({ exitCode: 1, reason: 'error' });
      expect(saved.finalOpost).toBe(true);

      const text = Buffer.concat(chunks).toString('latin1');
      expect(text).toContain('ERR_RAW\n');
      expect(text).not.toContain('ERR_RAW\r\n');
      const errorBanner = `\r\n[cannot connect to daemon at 127.0.0.1:${server.port}]\r\n`;
      expect(text).toContain(errorBanner);
      expect(text.indexOf(errorBanner)).toBe(text.lastIndexOf(errorBanner));
      expect(text).not.toContain('[connection lost]');
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refreshed hello_ack does not register duplicate stdin listeners or double keystrokes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-attach-double-hello-'));
    const resultPath = path.join(dir, 'result.json');
    const targetSessionId = generateId() as UUID;
    const rotatedSessionId = generateId() as UUID;
    const attachMod = path.resolve(import.meta.dir, '../../src/cli/attach-client.ts');

    const receivedInputs: Array<{ sessionId: string; content: string }> = [];
    let server: ReturnType<typeof Bun.serve> | null = null;
    let proc: Bun.Subprocess | null = null;
    try {
      server = Bun.serve({
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response('Not found', { status: 404 });
        },
        websocket: {
          open() {},
          message(ws, data) {
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const msg = deserialize(text);
            if (!msg) return;
            if (msg.type === 'hello') {
              // Initial attach hello_ack, followed by live refreshed hello_acks
              // (matching harness binding / session controls broadcasts).
              ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
              setTimeout(() => {
                ws.send(serialize(createHelloAck('1.0.0', targetSessionId)));
                ws.send(serialize(createHelloAck('1.0.0', rotatedSessionId)));
              }, 30);
            } else if (msg.type === 'user_input') {
              receivedInputs.push({ sessionId: msg.sessionId, content: msg.content });
              if (
                receivedInputs
                  .map((i) => i.content)
                  .join('')
                  .includes('/resume')
              ) {
                ws.close();
              }
            }
          },
          close() {},
        },
      });

      const script = `
        import * as fs from 'node:fs';
        import { runAttachClient } from ${JSON.stringify(attachMod)};

        let stdinListenersDuringAttach = -1;
        let resizeListenersDuringAttach = -1;
        let ackCount = 0;
        const res = await runAttachClient({
          host: '127.0.0.1',
          port: ${server.port},
          sessionId: ${JSON.stringify(targetSessionId)},
          timeout: 3000,
          outputFd: 1,
          onWebSocket: (ws) => {
            ws.addEventListener('message', (event) => {
              if (String(event.data).includes('"hello_ack"')) {
                ackCount += 1;
                if (ackCount === 3) {
                  setTimeout(() => {
                    stdinListenersDuringAttach = process.stdin.listenerCount('data');
                    resizeListenersDuringAttach = process.stdout.listenerCount('resize');
                    process.stdin.emit('data', Buffer.from('/resume'));
                  }, 20);
                }
              }
            });
          },
        });
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
          res,
          stdinListenersDuringAttach,
          resizeListenersDuringAttach,
          stdinListenersAfterDetach: process.stdin.listenerCount('data'),
          resizeListenersAfterDetach: process.stdout.listenerCount('resize'),
        }));
      `;

      const chunks: Buffer[] = [];
      proc = Bun.spawn([process.execPath, '-e', script], {
        env: childEnv({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(_term, chunk) {
            chunks.push(Buffer.from(chunk));
          },
        },
      });

      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
        res: { exitCode: number; reason: string };
        stdinListenersDuringAttach: number;
        resizeListenersDuringAttach: number;
        stdinListenersAfterDetach: number;
        resizeListenersAfterDetach: number;
      };
      expect(saved.stdinListenersDuringAttach).toBe(1);
      expect(saved.resizeListenersDuringAttach).toBe(1);
      expect(saved.stdinListenersAfterDetach).toBe(0);
      expect(saved.resizeListenersAfterDetach).toBe(0);
      expect(receivedInputs).toEqual([{ sessionId: rotatedSessionId, content: '/resume' }]);
      const bannerCount =
        Buffer.concat(chunks).toString('latin1').split('[attached to session ').length - 1;
      expect(bannerCount).toBe(1);
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      server?.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
