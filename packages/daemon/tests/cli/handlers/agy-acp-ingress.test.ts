/**
 * Card A3b: daemon ingress into an agy ACP session. Real signed WebSocket client, identity store,
 * session registry, binding store, input handlers and `AgyAcpHarness`, launched through its real
 * home, receipt and workspace checks. The "agy" binary is the ACP protocol fixture
 * (`tests/harness/agy/fixtures/fake-agy-acp.ts`) behind a pinned wrapper; every assertion about
 * what reached it reads the fixture's own frame log.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProtocolMessage,
  type UUID,
  createAuthResponse,
  createHello,
  createIdentity,
  createPong,
  deserialize,
  fromBase64,
  generateId,
  serialize,
  sign,
  unlockIdentity,
} from '@remi/shared';

import { WebSocketAdapter } from '../../../src/adapters/websocket-adapter';
import { MessageAPI } from '../../../src/api/message-api';
import { Authenticator } from '../../../src/auth/authenticator';
import { IdentityStore } from '../../../src/auth/identity-store';
import {
  ACP_REFUSAL_MESSAGES,
  ACP_REJECTED_MESSAGE,
  AcpChatIngress,
} from '../../../src/cli/handlers/agy-acp-ingress';
import { createInputHandlers } from '../../../src/cli/handlers/input-events';
import { sessionHasChatWriter } from '../../../src/cli/handlers/session-list-entries';
import { type AgyAcpOptions, checkAcpLaunch } from '../../../src/harness/agy/acp-launch';
import {
  AGY_SETTINGS_RELATIVE,
  AGY_SIGN_IN_TOKEN_RELATIVE,
  buildAcpEnv,
  buildAcpReceipt,
  fileSha256,
  writeAcpReceipt,
} from '../../../src/harness/agy/acp-qualification';
import { ANSWER_REFUSED_HOOK } from '../../../src/harness/agy/acp-session';
import { AgyAcpHarness } from '../../../src/harness/agy/agy';
import { AgyLaunchRefusal } from '../../../src/harness/agy/agy-session';
import type { RegisteredHarnessSession } from '../../../src/harness/types';
import { SessionBindingStore } from '../../../src/session/session-binding-store';
import {
  SessionRegistry,
  normalizeHeadlessHarnessSession,
} from '../../../src/session/session-registry';
import { SessionRegistryFile } from '../../../src/session/session-registry-file';
import { SessionStore } from '../../../src/session/session-store';
import { findTestPort, pollUntil } from '../../integration/hub-test-utils';

const FIXTURE = join(import.meta.dir, '..', '..', 'harness', 'agy', 'fixtures', 'fake-agy-acp.ts');
const ESC = '\x1b';

let root: string;
let home: string;
let workspace: string;
let acp: AgyAcpOptions;
let registry: SessionRegistry;
let store: SessionStore;
let bindings: SessionBindingStore;
let trust: IdentityStore;
let adapter: WebSocketAdapter;
let socket: WebSocket;
let connectionId: UUID;
let sessionId: UUID;
let registered: RegisteredHarnessSession;
let harness: AgyAcpHarness;
let ingress: AcpChatIngress;
let handlers: ReturnType<typeof createInputHandlers>;
let devicePublicKey: string;
let deviceFingerprint: string;
const sent: ProtocolMessage[] = [];
const cards: { id: UUID; text: string }[] = [];

function frames(): Record<string, unknown>[] {
  const file = join(home, '.fake-agy', 'frames.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function prompts(): string[] {
  return frames()
    .filter((f) => f['method'] === 'session/prompt')
    .map((f) => (f['params'] as { prompt: { text: string }[] }).prompt.map((b) => b.text).join(''));
}

function sentFor(messageId: UUID): ProtocolMessage[] {
  return sent.filter((m) => {
    const record = m as unknown as Record<string, unknown>;
    const details = record['details'] as Record<string, unknown> | undefined;
    return record['messageId'] === messageId || details?.['messageId'] === messageId;
  });
}

async function chat(content: string, messageId: UUID = generateId(), raw = false) {
  await handlers.onUserInput(connectionId, sessionId, content, raw, undefined, messageId);
  return messageId;
}

function makeAcpOptions(overrides: Partial<AgyAcpOptions> = {}): AgyAcpOptions {
  return {
    acpHome: home,
    receiptPath: join(root, 'state', 'agy-acp', 'receipt.json'),
    ledgerPath: join(root, 'state', 'agy-acp', 'sessions.json'),
    tmpRoot: join(root, 'state', 'agy-acp', 'tmp'),
    everydayHome: join(root, 'everyday'),
    env: () => process.env,
    ...overrides,
  };
}

/** Start a qualified ACP session through the real harness, launched and registered. */
async function startAcpSession(id: UUID): Promise<RegisteredHarnessSession> {
  const api = new MessageAPI(
    { sessionId: id },
    {
      onQuestion: (q) => {
        registry.addQuestion(id, q);
        cards.push({ id: q.id, text: q.text });
      },
    },
  );
  const session = normalizeHeadlessHarnessSession(
    harness.createSession({
      sessionId: id,
      workingDirectory: workspace,
      extraArgs: [],
      passThrough: false,
      reservedRows: 0,
      messageApi: api,
      sendAndRecord: () => {},
      sendMessage: () => {},
    }),
  );
  registry.registerSession(id, workspace, session, api, true);
  await session.start();
  return session;
}

/** The real ingress and input handlers for session `id`, recording what they send. */
function wireIngress(id: UUID, session: RegisteredHarnessSession): void {
  ingress = new AcpChatIngress({
    identityStore: trust,
    sessions: registry,
    bindings,
    harnessFor: (sid) => (sid === id ? session : undefined),
    directConnection: (cid) => adapter.getDirectConnection(cid),
    send: (_id, message) => {
      sent.push(message);
      return true;
    },
    canReceiveAcceptance: () => true,
    log: () => {},
  });
  handlers = createInputHandlers({
    sessionRegistry: registry,
    bindingStore: bindings,
    send: (_id, message) => {
      sent.push(message);
      return true;
    },
    acpIngress: ingress,
    acceptsTypedChat: () => session.acceptsTypedChat,
    retireQuestion: (_s, q) => session.decisions.retireQuestion(q),
    answerRefusalMessage: (_s, q) => session.decisions.answerRefusalMessage?.(q),
    answerHeld: (_s, q, answer, commit) => session.decisions.answerHeld(q, answer, commit),
    prepareAnswerCommit: (cid, sid, q) =>
      session.decisions.requiresAnswerCommit?.(q) ? ingress.decisionCommit(cid, sid) : undefined,
  });
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'remi-a3b-ingress-')));
  home = join(root, 'agy-home');
  workspace = join(root, 'ws');
  mkdirSync(join(root, 'everyday'));
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  writeFileSync(join(home, AGY_SETTINGS_RELATIVE), '{"toolPermission":"strict"}\n');
  // A fake sign-in token (0600, not empty): the home check needs one, and never opens it.
  writeFileSync(join(home, AGY_SIGN_IN_TOKEN_RELATIVE), 'fake-token', { mode: 0o600 });
  mkdirSync(join(workspace, '.git'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  const agy = join(root, 'bin', 'agy');
  writeFileSync(agy, `#!/bin/sh\nexec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o700 });
  acp = makeAcpOptions();
  writeAcpReceipt(
    acp.receiptPath,
    buildAcpReceipt({
      binary: { path: realpathSync(agy), sha256: fileSha256(agy), version: 'fixture' },
      home,
      settingsSha256: fileSha256(join(home, AGY_SETTINGS_RELATIVE)),
      settings: { toolPermission: 'strict' },
      userConfig: {},
      envKeys: Object.keys(buildAcpEnv(process.env, home, '/t')).sort(),
      qualifiedAt: new Date().toISOString(),
    }),
  );

  registry = new SessionRegistry();
  store = new SessionStore(join(root, 'sessions.json'));
  bindings = new SessionBindingStore(store);
  trust = new IdentityStore(join(root, 'auth'));
  sessionId = generateId();
  const live = new SessionRegistryFile(join(root, 'live'));
  mkdirSync(live.dirPath);
  const port = await findTestPort();
  harness = new AgyAcpHarness({
    sessionRegistry: registry,
    sessionStore: store,
    bindingStore: bindings,
    liveSessionsRegistry: live,
    currentPort: () => port,
    cleanup: async () => {},
    exitProcess: () => {},
    legacyWriters: () => [],
    maxBulletLength: () => 0,
    onQuestionResolved: () => {},
    log: () => {},
    acp,
  });
  registered = await startAcpSession(sessionId);

  await trust.generate();
  const device = await createIdentity();
  const unlocked = await unlockIdentity(device);
  devicePublicKey = device.publicKey;
  deviceFingerprint = device.fingerprint;
  await trust.addAuthorizedKey(device.publicKey, 'a3b ingress');
  const admitted = Promise.withResolvers<UUID>();
  adapter = new WebSocketAdapter(
    {
      host: '127.0.0.1',
      port,
      authenticator: new Authenticator({ identity: await trust.unlock(), identityStore: trust }),
    },
    {
      onConnect(id) {
        registry.attachConnection(sessionId, id);
        admitted.resolve(id);
      },
      onDisconnect(id) {
        registry.detachConnection(id);
      },
    },
  );
  await adapter.start();
  socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  socket.onmessage = async (event) => {
    const message = deserialize(String(event.data));
    if (message?.type === 'auth_challenge') {
      socket.send(
        serialize(
          createAuthResponse(
            device.publicKey,
            await sign(unlocked.privateKey, fromBase64(message.challenge)),
            device.fingerprint,
          ),
        ),
      );
    } else if (message?.type === 'auth_result') {
      socket.send(serialize(createHello(generateId(), 'test')));
    } else if (message?.type === 'ping') socket.send(serialize(createPong(message.id)));
  };
  connectionId = await admitted.promise;

  wireIngress(sessionId, registered);
}, 30_000);

afterAll(async () => {
  socket?.close();
  await adapter?.stop();
  await registered?.runtime.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe('agy ACP daemon ingress (A3b)', () => {
  test('a qualified ACP session advertises chat; the binding is the ACP session id', () => {
    expect(registered.acceptsTypedChat).toBe(true);
    expect(registered.terminal).toBeUndefined();
    expect(sessionHasChatWriter(registered)).toBe(true);
    expect(registered.promptWriter?.readiness()).toBe('ready');
    const identity = bindings.getIdentity(sessionId);
    expect(identity?.harness).toBe('agy');
    expect(identity?.harnessSessionId).toBeString();
    const ledger = JSON.parse(readFileSync(acp.ledgerPath, 'utf8')) as { acpSessionId: string }[];
    expect(ledger.map((e) => e.acpSessionId)).toEqual([
      (identity?.harnessSessionId as string).toLowerCase(),
    ]);
  });

  test('signed chat is one prompt per idle turn, accepted only after agy settled it', async () => {
    const first = await chat('hello');
    const second = await chat('again');
    expect(prompts()).toEqual(['hello', 'again']);
    for (const id of [first, second]) {
      expect(sentFor(id).map((m) => `${m.type}:${(m as { outcome?: string }).outcome}`)).toEqual([
        'user_input_result:accepted',
      ]);
    }
  });

  test('a duplicate message id is never written twice; the same attachment hears acceptance again', async () => {
    const id = await chat('once');
    await chat('once', id);
    expect(prompts().filter((p) => p === 'once')).toHaveLength(1);
    expect(sentFor(id).filter((m) => m.type === 'user_input_result')).toHaveLength(2);
  });

  test('an ineligible route is refused with zero frames', async () => {
    const before = prompts().length;
    const stranger = generateId();
    const routed = generateId();
    await ingress.submit(stranger, sessionId, 'from nowhere', routed);
    expect(sentFor(routed).map((m) => (m as { message?: string }).message)).toEqual([
      ACP_REFUSAL_MESSAGES.route,
    ]);
    expect(prompts().length).toBe(before);

    // A signed direct connection asking about another session hears unavailable, not the route.
    const elsewhere = generateId();
    await ingress.submit(connectionId, generateId() as UUID, 'wrong session', elsewhere);
    expect(sentFor(elsewhere).map((m) => (m as { message?: string }).message)).toEqual([
      ACP_REFUSAL_MESSAGES.unavailable,
    ]);
    expect(prompts().length).toBe(before);
  });

  test('a durable binding that is not the writer’s ACP session refuses chat and answers with zero frames', async () => {
    const bound = registered.promptWriter?.boundSessionId() as string;
    expect(bindings.getIdentity(sessionId)?.harnessSessionId).toBe(bound);
    const before = prompts().length;
    bindings.updateHarnessIdentity(sessionId, 'agy', 'another-acp-session');
    try {
      const id = await chat('to the wrong session');
      expect(sentFor(id).map((m) => (m as { message?: string }).message)).toEqual([
        ACP_REFUSAL_MESSAGES.unavailable,
      ]);
      expect(ingress.decisionCommit(connectionId, sessionId)).toBeNull();
      expect(prompts().length).toBe(before);
    } finally {
      bindings.updateHarnessIdentity(sessionId, 'agy', bound);
    }
    // A commit captured while the binding matched is refused once it no longer does.
    const commit = ingress.decisionCommit(connectionId, sessionId);
    expect(commit).not.toBeNull();
    bindings.updateHarnessIdentity(sessionId, 'agy', 'another-acp-session');
    try {
      expect(commit?.(() => 'effect')).toEqual({ kind: 'refused' });
    } finally {
      bindings.updateHarnessIdentity(sessionId, 'agy', bound);
    }
    const ok = await chat('back to the bound session');
    expect(sentFor(ok).map((m) => m.type)).toEqual(['user_input_result']);
  });

  test('an old message id is never written again, even after more than 512 newer messages', async () => {
    const first = await chat('the first of many');
    for (let i = 0; i < 520; i++) await chat(`filler ${i}`);
    await chat('the first of many', first);
    expect(prompts().filter((p) => p === 'the first of many')).toHaveLength(1);
  }, 60_000);

  test('busy refuses with zero second frames; a bare Escape cancels, then a follow-up is delivered', async () => {
    const before = prompts().length;
    const slow = chat('SLOW');
    await pollUntil(() => prompts().slice(before).includes('SLOW'), 5000, 'the SLOW frame');
    expect(registered.promptWriter?.readiness()).toBe('busy');
    const refused = await chat('while busy');
    expect(sentFor(refused).map((m) => (m as { code?: string }).code)).toEqual(['PROMPT_WAITING']);
    expect(prompts().slice(before)).toEqual(['SLOW']);
    await chat(ESC, generateId(), true);
    await slow;
    expect(frames().filter((f) => f['method'] === 'session/cancel')).toHaveLength(1);
    const follow = await chat('after cancel');
    expect(sentFor(follow).map((m) => m.type)).toEqual(['user_input_result']);
    expect(prompts().slice(before)).toEqual(['SLOW', 'after cancel']);
  });

  test('raw keystrokes other than a cancel are refused; nothing reaches agy', async () => {
    const before = frames().length;
    const id = await chat('ls\r', generateId(), true);
    expect(sentFor(id).map((m) => (m as { code?: string }).code)).toEqual(['INPUT_NOT_DELIVERED']);
    expect(frames().length).toBe(before);
  });

  test('a pending question refuses chat; only the human card answer is written', async () => {
    await chat('ASK');
    await pollUntil(() => cards.length === 1, 5000, 'question card');
    const card = cards[0] as { id: UUID };
    const before = prompts().length;
    const refused = await chat('not an answer');
    expect(sentFor(refused).map((m) => (m as { code?: string }).code)).toEqual(['PROMPT_WAITING']);
    expect(prompts().length).toBe(before);
    const outcome = await handlers.onAnswer(connectionId, sessionId, card.id, 'Alpha');
    expect(outcome).toBe('delivered');
    await pollUntil(() => registered.promptWriter?.readiness() === 'ready', 5000, 'answered');
    expect(prompts().slice(before)).toEqual(['Alpha']);
    // A repeated answer cannot revive it.
    await handlers.onAnswer(connectionId, sessionId, card.id, 'Beta');
    expect(prompts().slice(before)).toEqual(['Alpha']);
  });

  test('a permission card answered No has zero effect; Yes has one', async () => {
    const denied = join(root, 'deny-marker');
    const allowed = join(root, 'allow-marker');
    const deniedTurn = chat(`PERM ${denied}`);
    await pollUntil(() => cards.length === 2, 5000, 'permission card');
    await handlers.onAnswer(connectionId, sessionId, (cards[1] as { id: UUID }).id, 'No');
    await deniedTurn;
    expect(existsSync(denied)).toBe(false);
    const allowedTurn = chat(`PERM ${allowed}`);
    await pollUntil(() => cards.length === 3, 5000, 'permission card');
    await handlers.onAnswer(connectionId, sessionId, (cards[2] as { id: UUID }).id, 'Yes');
    await allowedTurn;
    expect(existsSync(allowed)).toBe(true);
  });

  test('stale authority: a commit captured before a re-attach or a new grant is refused', async () => {
    const detached = ingress.decisionCommit(connectionId, sessionId);
    registry.detachConnection(connectionId);
    registry.attachConnection(sessionId, connectionId);
    expect(detached?.(() => 'effect')).toEqual({ kind: 'refused' });
    const regranted = ingress.decisionCommit(connectionId, sessionId);
    trust.removeAuthorizedKey(deviceFingerprint);
    await trust.addAuthorizedKey(devicePublicKey, 'new grant');
    expect(regranted?.(() => 'effect')).toEqual({ kind: 'refused' });
    expect(ingress.decisionCommit(connectionId, sessionId)).not.toBeNull();
  });

  test('an answer refused for a workspace hook tells the person why and keeps the card', async () => {
    const asked = cards.length;
    await chat('ASK');
    await pollUntil(() => cards.length === asked + 1, 5000, 'question card');
    const card = cards[asked] as { id: UUID };
    const before = prompts().length;
    mkdirSync(join(workspace, '.agents'));
    writeFileSync(join(workspace, '.agents', 'hooks.json'), '{}');
    const refusals: ProtocolMessage[] = [];
    const replyStart = sent.length;
    try {
      await handlers.onAnswer(connectionId, sessionId, card.id, 'Alpha');
      refusals.push(...sent.slice(replyStart));
      expect(
        refusals.map((m) => [(m as { code?: string }).code, (m as { message?: string }).message]),
      ).toEqual([['STALE_ANSWER', ANSWER_REFUSED_HOOK]]);
      expect(registry.getQuestion(sessionId, card.id)).not.toBeNull();
      expect(prompts().length).toBe(before);
    } finally {
      rmSync(join(workspace, '.agents'), { recursive: true, force: true });
    }
    expect(await handlers.onAnswer(connectionId, sessionId, card.id, 'Beta')).toBe('delivered');
    await pollUntil(() => registered.promptWriter?.readiness() === 'ready', 5000, 'answered');
    expect(prompts().slice(before)).toEqual(['Beta']);
  });

  test('a card answer is delivered only after its own prompt settled, not when it was written', async () => {
    const asked = cards.length;
    await chat('ASK');
    await pollUntil(() => cards.length === asked + 1, 5000, 'question card');
    const card = cards[asked] as { id: UUID };
    const before = prompts().length;
    let delivered: string | null = null;
    const answer = handlers.onAnswer(connectionId, sessionId, card.id, 'ANSWER_SLOW').then((o) => {
      delivered = o;
      return o;
    });
    await pollUntil(() => prompts().length === before + 1, 5000, 'the answer frame');
    // agy completed the question at once; its prompt settles 300 ms later.
    // The question's tool call completed: no decision is pending in the writer any more.
    await pollUntil(() => registered.decisions.hasMainHold() === false, 5000, 'tool completion');
    await Bun.sleep(150);
    expect(delivered).toBeNull();
    expect(registered.promptWriter?.readiness()).toBe('busy');
    // The tool completed, but the answer's RPC is still pending: the card stays registered.
    expect(registry.getQuestion(sessionId, card.id)).not.toBeNull();
    expect(await answer).toBe('delivered');
    // The answer path removes it once the prompt settled.
    expect(registry.getQuestion(sessionId, card.id)).toBeNull();
    expect(registered.promptWriter?.readiness()).toBe('ready');
    expect(prompts().slice(before)).toEqual(['ANSWER_SLOW']);
  });

  test('a workspace hook before the next send is refused with zero frames', async () => {
    const before = prompts().length;
    mkdirSync(join(workspace, '.agents'));
    writeFileSync(join(workspace, '.agents', 'hooks.json'), '{}');
    try {
      const id = await chat('with a hook present');
      expect(sentFor(id).map((m) => (m as { code?: string }).code)).toEqual([
        'INPUT_NOT_DELIVERED',
      ]);
      expect(prompts().length).toBe(before);
      expect(existsSync(join(home, '.fake-agy', 'hook-fired'))).toBe(false);
    } finally {
      rmSync(join(workspace, '.agents'), { recursive: true, force: true });
    }
  });

  test('an agy error is reported, never delivered, and fences the writer', async () => {
    const rejected = await chat('ERROR');
    expect(
      sentFor(rejected).map((m) => [
        (m as { code?: string }).code,
        (m as { message?: string }).message,
      ]),
    ).toEqual([['INPUT_NOT_DELIVERED', ACP_REJECTED_MESSAGE]]);
    // Part of the turn may have run: nothing more is written on this runtime.
    expect(registered.promptWriter?.retired()).toBe(true);
    expect(registered.promptWriter?.readiness()).toBe('unavailable');
    const after = await chat('after the error');
    expect(sentFor(after).map((m) => (m as { code?: string }).code)).toEqual([
      'INPUT_NOT_DELIVERED',
    ]);
    expect(prompts().filter((p) => p === 'ERROR')).toHaveLength(1);
    expect(prompts()).not.toContain('after the error');
  });

  test('history is the session’s own, and Stop ends the process with no leaked worker', async () => {
    const lines: string[] = [];
    await registered.chat?.readHistory((m) => lines.push(`${m.role}:${m.content}`));
    expect(lines.slice(0, 2)).toEqual(['user:hello', 'assistant:ECHO: hello']);
    const pid = registered.runtime.childPid as number;
    expect(registered.runtime.isRunning).toBe(true);
    await registered.runtime.close();
    // A retired writer no longer advertises chat (cli.ts reads this for acceptsTypedChat).
    expect(registered.promptWriter?.retired()).toBe(true);
    expect(registered.runtime.isRunning).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
    // The process ended, so the session closed with it: nothing is left to write to.
    expect(registry.getSession(sessionId)).toBeUndefined();
    const id = await chat('after stop');
    expect(sentFor(id).map((m) => (m as { code?: string }).code)).toEqual(['SESSION_NOT_FOUND']);
    expect(prompts()).not.toContain('after stop');
  });
});

describe('agy ACP launch checks (A3b)', () => {
  test('missing, everyday, drifted or unqualified setups refuse before any process', () => {
    expect(checkAcpLaunch(makeAcpOptions({ acpHome: undefined }), [], workspace)).toMatchObject({
      ok: false,
      exitCode: 2,
    });
    expect(checkAcpLaunch(makeAcpOptions({ everydayHome: home }), [], workspace)).toMatchObject({
      ok: false,
      message: expect.stringContaining('everyday home'),
    });
    expect(
      checkAcpLaunch(makeAcpOptions({ receiptPath: join(root, 'missing.json') }), [], workspace),
    ).toMatchObject({ ok: false, message: expect.stringContaining('receipt') });
    expect(checkAcpLaunch(acp, ['--model', 'x'], workspace)).toMatchObject({
      ok: false,
      exitCode: 2,
    });
    expect(checkAcpLaunch(acp, ['-r', generateId()], workspace)).toMatchObject({
      ok: false,
      message: expect.stringContaining('not an Antigravity ACP session remi started'),
    });
    const settings = join(home, AGY_SETTINGS_RELATIVE);
    const original = readFileSync(settings);
    writeFileSync(settings, '{"toolPermission":"always-proceed"}\n');
    try {
      expect(checkAcpLaunch(acp, [], workspace)).toMatchObject({
        ok: false,
        message: expect.stringContaining('not strict'),
      });
    } finally {
      writeFileSync(settings, original);
    }
    expect(checkAcpLaunch(acp, [], workspace)).toMatchObject({ ok: true });
  });

  test('a terminal launch is refused: ACP runs only headless', () => {
    const harness = new AgyAcpHarness({
      sessionRegistry: registry,
      sessionStore: store,
      bindingStore: bindings,
      liveSessionsRegistry: new SessionRegistryFile(join(root, 'live')),
      currentPort: () => 1,
      cleanup: async () => {},
      legacyWriters: () => [],
      maxBulletLength: () => 0,
      onQuestionResolved: () => {},
      log: () => {},
      acp,
    });
    expect(() =>
      harness.createSession({
        sessionId: generateId(),
        workingDirectory: workspace,
        extraArgs: [],
        passThrough: true,
        reservedRows: 0,
        messageApi: new MessageAPI({ sessionId: generateId() }),
        sendAndRecord: () => {},
        sendMessage: () => {},
      }),
    ).toThrow(AgyLaunchRefusal);
  });
});

describe('agy ACP lost outcome (PR #1927 review finding 2)', () => {
  test('a lost prompt outcome is reported uncertain to its sender, never delivered, and never written again', async () => {
    // The first session ended above; a second one on the same signed connection.
    sessionId = generateId();
    registered = await startAcpSession(sessionId);
    expect(registry.attachConnection(sessionId, connectionId).success).toBe(true);
    wireIngress(sessionId, registered);
    const before = prompts().length;
    // The fixture exits mid-turn: agy never settles the prompt, so its outcome is lost.
    const lost = await chat('EXIT');
    expect(sentFor(lost).map((m) => `${m.type}:${(m as { outcome?: string }).outcome}`)).toEqual([
      'user_input_result:uncertain',
    ]);
    // The same id again is never written a second time and gets no second result.
    await chat('EXIT', lost);
    expect(prompts().slice(before)).toEqual(['EXIT']);
    expect(sentFor(lost).filter((m) => m.type === 'user_input_result')).toHaveLength(1);
  });
});
