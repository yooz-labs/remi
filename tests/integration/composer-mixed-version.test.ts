/**
 * v0.9.7 and this build together (ADR 0053): older clients read the same bytes, and a client takes the
 * new contract only where both ends speak it. The v0.9.7 side is its own source, from its release
 * commit. A shallow clone, as in CI, lacks that commit and fetches it from `origin`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ProtocolMessage, UnlockedIdentity } from '@remi/shared';
import { composerPath } from '@remi/shared';
import { IdentityStore } from '../../packages/daemon/src/auth/identity-store.ts';
import {
  type LiveSessionEntry,
  SessionRegistryFile,
} from '../../packages/daemon/src/session/session-registry-file.ts';
import { SessionStore } from '../../packages/daemon/src/session/session-store.ts';
import { paste } from '../../packages/daemon/tests/composer/fixture.ts';
import {
  type ComposerClient,
  type DirectOptions,
  connectDirect,
  connectRelay,
  newDevice,
} from '../../packages/daemon/tests/helpers/composer-client.ts';
import {
  type ComposerChild,
  type ComposerFixtureOptions,
  startComposerFixture,
} from '../../packages/daemon/tests/helpers/composer-fixture.ts';
import { NO_AGENT_STATE } from '../../packages/daemon/tests/helpers/no-agent-state.ts';
import { reserveRange } from '../../packages/daemon/tests/session/port-test-helpers.ts';

type Shared = typeof import('@remi/shared');
const TIMEOUT = 60_000;
const ROOT = resolve(import.meta.dir, '../..');
const RELEASE = 'b063acf9378105e3ac6f83fd3855cfcd7d73bc4f'; // v0.9.7
const cleanups: Array<() => unknown> = [];
let unpacked = '';
let legacy = '';

beforeAll(() => {
  unpacked = mkdtempSync(join(tmpdir(), 'remi-097-'));
  // Coverage leaves out what is under a node_modules folder, and this is not our source.
  legacy = join(unpacked, 'node_modules/remi-097');
  mkdirSync(legacy, { recursive: true });
  if (spawnSync('git', ['cat-file', '-e', `${RELEASE}^{commit}`], { cwd: ROOT }).status !== 0)
    execFileSync('git', ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', RELEASE], {
      cwd: ROOT,
      timeout: 45_000,
    });
  const archive = execFileSync(
    'git',
    ['archive', RELEASE, 'package.json', 'packages/daemon', 'packages/shared'],
    { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 },
  );
  execFileSync('tar', ['-xf', '-', '-C', legacy], { input: archive });
  symlinkSync(join(ROOT, 'node_modules'), join(legacy, 'node_modules'));
  const own = join(legacy, 'packages/daemon/node_modules');
  mkdirSync(join(own, '@remi'), { recursive: true });
  // Its own shared package, not the one of this build.
  symlinkSync('../../../shared', join(own, '@remi/shared'));
  const current = join(ROOT, 'packages/daemon/node_modules');
  for (const name of existsSync(current) ? readdirSync(current) : [])
    if (name !== '@remi') symlinkSync(join(current, name), join(own, name));
}, TIMEOUT);
afterAll(() => {
  if (unpacked) rmSync(unpacked, { recursive: true, force: true });
}, TIMEOUT);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, TIMEOUT);

const CURRENT_CLI = join(ROOT, 'packages/daemon/src/cli.ts');
const legacyCli = () => join(legacy, 'packages/daemon/src/cli.ts');

/** The real command-line daemon of one version, with a program that only records its input. */
async function daemon(script: string, devices: readonly UnlockedIdentity[], state?: string) {
  const root = mkdtempSync(join(tmpdir(), 'remi-mixed-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const home = state ?? join(root, 'state');
  const [bin, work] = [join(root, 'bin'), join(root, 'work')];
  for (const each of [bin, work]) mkdirSync(each);
  if (!state) {
    mkdirSync(home, { mode: 0o700 });
    const trust = new IdentityStore(home);
    await trust.generate();
    for (const device of devices) await trust.addAuthorizedKey(device.publicKeyRaw, 'mixed');
  }
  const input = join(root, 'input');
  writeFileSync(input, '');
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh\nstty raw -echo\nprintf '\\033[?2004h'\nexec cat >> "${input}"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'opencode'), '#!/bin/sh\n', { mode: 0o755 });
  const port = await reserveRange(1, 50, '127.0.0.1');
  const args = ['--daemon', '--port', String(port), '--no-relay', '--no-mdns', '--no-telegram'];
  if (devices.length === 0) args.push('--no-auth');
  const child = Bun.spawn([process.execPath, '--no-env-file', script, ...args], {
    cwd: work,
    env: {
      ...NO_AGENT_STATE,
      HOME: root,
      REMI_HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      TMPDIR: tmpdir(),
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  cleanups.push(async () => {
    child.kill('SIGTERM');
    await Promise.race([child.exited, Bun.sleep(4000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  });
  const live = new SessionRegistryFile(join(home, 'live-sessions'));
  const records = new SessionStore(join(home, 'sessions.json'));
  let entry: LiveSessionEntry | undefined;
  let conversation: string | null | undefined;
  const deadline = Date.now() + 20_000;
  while (!entry?.hookPort || !conversation) {
    if (child.exitCode !== null || Date.now() > deadline)
      throw new Error('The daemon did not start');
    await Bun.sleep(20);
    entry = live.listLive().find(({ pid }) => pid === child.pid);
    conversation = entry && records.findByRemiSessionId(entry.sessionId)?.claudeSessionId;
  }
  const { sessionId, hookPort } = entry;
  const binding = { harness: 'claude', harnessSessionId: conversation };
  const session = { sessionId, port, binding: () => binding } as unknown as ComposerChild;
  return {
    session,
    connect: (options: DirectOptions) => connectDirect({ ca: undefined }, session, options),
    bytes: () => readFileSync(input, 'utf8'),
    async hook(event: string, fields: Record<string, unknown> = {}) {
      const response = await fetch(`http://127.0.0.1:${hookPort}/hooks`, {
        method: 'POST',
        body: JSON.stringify({
          hook_event_name: event,
          session_id: conversation,
          cwd: work,
          transcript_path: join(work, 'transcript.jsonl'),
          permission_mode: 'default',
          ...fields,
        }),
      });
      await response.text();
    },
  };
}
type Daemon = Awaited<ReturnType<typeof daemon>>;

const plain = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
const typeOf = (text: string) => (JSON.parse(text) as ProtocolMessage).type;

/** What a session tells everybody at its own times. One that names a request is still an answer. */
const BROADCASTS = ['ping', 'raw_pty_output', 'remi_status', 'session_update'];

/**
 * What a v0.9.7 client sends, and every byte that it gets back for it: each frame that names one of
 * its requests, and each of a type that is no broadcast, whatever it is.
 */
async function typedChat(it: Daemon, client: ComposerClient) {
  const from = client.texts.length;
  const sent: string[] = [];
  const answers = () =>
    client.texts
      .slice(from)
      .map((text) => sent.reduce((all, id, at) => all.replaceAll(id, `<request ${at + 1}>`), text))
      .filter((text) => text.includes('<request ') || !BROADCASTS.includes(typeOf(text)));
  const type = async (content: string, more = {}) => {
    const before = answers().length;
    const id = crypto.randomUUID();
    sent.push(id);
    await client.send({
      type: 'user_input',
      id,
      timestamp: new Date().toISOString(),
      sessionId: it.session.sessionId,
      content,
      raw: false,
      ...more,
    });
    await client.until(() => answers().length > before, `the answer to ${content}`);
  };
  await type('one');
  await client.until(() => it.bytes().endsWith('one\r'), 'the first message');
  await it.hook('UserPromptSubmit', { prompt: 'one' });
  await client.until(() => answers().some((text) => typeOf(text) === 'user_input_result'), 'it');
  // The turn runs. An older client's message is typed into it, and never queued.
  await type('two');
  await client.until(() => it.bytes().endsWith('two\r'), 'the second message');
  await type('\x1b', { raw: true });
  await type('three', { sessionId: crypto.randomUUID() });
  await it.hook('Stop', { stop_hook_active: false });
  await Bun.sleep(300);
  return { answers: answers().map(plain), bytes: it.bytes() };
}

describe('an older client of this daemon', () => {
  test(
    'keeps v0.9.7 typed chat receipts across the start of a turn',
    async () => {
      const device = await newDevice();
      const [before, now] = await Promise.all([
        daemon(legacyCli(), [device]),
        daemon(CURRENT_CLI, [device]),
      ]);
      const options = { device, clientCapabilities: ['chat_acceptance'] };
      const [old, current] = await Promise.all([before.connect(options), now.connect(options)]);
      const [expected, actual] = await Promise.all([
        typedChat(before, old),
        typedChat(now, current),
      ]);
      expect(expected.answers.map(typeOf)).toEqual([
        'ack',
        'user_input_result',
        'ack',
        'ack',
        'ack',
        'error',
      ]);
      for (const answer of expected.answers) expect(answer).toMatch(/"messageId":"<request \d>"/);
      expect(actual.answers).toEqual(expected.answers);
      expect(expected.bytes).toBe('one\rtwo\r\x1b');
      expect(actual.bytes).toMatch(/^\x7f?one\rtwo\r\x1b$/u);
      expect(
        current.received.some(
          ({ type }) => type === 'composer_submit_result' || type === 'composer_clear_result',
        ),
      ).toBe(false);

      // Its decoder ignores the new field and name, and decides as before.
      const shared: Shared = await import(join(legacy, 'packages/shared/src/index.ts'));
      const text = current.texts.find((each) => typeOf(each) === 'hello_ack') ?? '';
      const ack = shared.deserialize(text);
      expect(ack).toMatchObject({ type: 'hello_ack', acceptsTypedChat: true });
      if (ack?.type !== 'hello_ack') throw new Error('No ack');
      for (const need of ['image_staging', 'image_insertion', 'chat_acceptance'])
        expect(shared.hubSupport(ack, [need])).toEqual({ supported: true });
      // Nothing but the additions differs.
      const { composer, terminalUnavailable, capabilities = [], ...rest } = JSON.parse(plain(text));
      const previous = JSON.parse(
        plain(old.texts.find((each) => typeOf(each) === 'hello_ack') ?? ''),
      );
      expect(composer).toEqual({ input: true, attachments: true });
      expect(terminalUnavailable).toBe('off');
      expect(capabilities).toContain('composer_clear');
      expect(capabilities).toContain('handoff_brief');
      const added = ['unified_composer', 'chat_media', 'composer_clear', 'handoff_brief'];
      expect(capabilities.filter((name: string) => !added.includes(name))).toEqual(
        previous.capabilities,
      );
      expect(Object.keys(rest).sort()).toEqual(
        Object.keys(previous)
          .filter((key) => key !== 'capabilities')
          .sort(),
      );
    },
    TIMEOUT,
  );

  // Recorded from v0.9.7: its own structured chat fixture, with these seven requests.
  const RECORDED = [
    '{"outcome":"accepted","method":"turn/start","turnId":"<uuid>","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":1,"requestId":"<uuid>"}',
    '{"outcome":"accepted","method":"turn/steer","turnId":"<uuid>","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":2,"requestId":"<uuid>"}',
    '{"outcome":"accepted","method":"turn/steer","turnId":"<uuid>","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":2,"requestId":"<uuid>"}',
    '{"outcome":"uncertain","code":"conflict","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":2,"requestId":"<uuid>"}',
    '{"outcome":"refused","code":"sequence","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":9,"requestId":"<uuid>"}',
    '{"outcome":"refused","code":"binding_changed","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":3,"requestId":"<uuid>"}',
    '{"outcome":"refused","code":"prompt_up","type":"chat_submit_result","id":"<uuid>","timestamp":"<time>","sessionId":"<uuid>","seq":4,"requestId":"<uuid>"}',
  ];
  test(
    'gets the bytes of v0.9.7 for structured chat',
    async () => {
      const device = await newDevice();
      const fixture = await startComposerFixture({
        mode: 'direct',
        harnesses: ['codex'],
        devices: [device.publicKeyRaw],
      });
      cleanups.push(fixture.stop);
      const child = fixture.child('codex');
      const client = await connectDirect(fixture, child, { device });
      const from = client.texts.length;
      const answers = () => client.texts.slice(from).filter((text) => typeOf(text) !== 'ping');
      const harnessSessionId = child.binding().harnessSessionId ?? '';
      const request = (seq: number, content: string, thread = harnessSessionId) => ({
        type: 'chat_submit_request' as const,
        id: crypto.randomUUID() as string,
        timestamp: new Date().toISOString(),
        sessionId: child.sessionId,
        seq,
        binding: { harness: 'codex' as const, harnessSessionId: thread },
        content,
      });
      const send = async (message: ReturnType<typeof request>) => {
        const before = answers().length;
        await client.send(message);
        await client.until(() => answers().length > before, `the answer to ${message.seq}`);
        await Bun.sleep(50);
      };
      await send(request(1, 'one'));
      await child.command('busy');
      const two = request(2, 'two');
      await send(two);
      await send(two);
      await send({ ...two, content: 'other' });
      await send(request(9, 'x'));
      await send(request(3, 'x', crypto.randomUUID()));
      await child.command('hold');
      await send(request(4, 'x'));
      expect(answers().map(plain)).toEqual(RECORDED);
      expect(child.turns()).toHaveLength(2);
    },
    TIMEOUT,
  );
});

test(
  'the command-line daemon serves the composer, and offers no harness it has no adapter for',
  async () => {
    const device = await newDevice();
    const [signed, open] = await Promise.all([
      daemon(CURRENT_CLI, [device]),
      daemon(CURRENT_CLI, []),
    ]);
    for (const [it, options, attachments] of [
      [signed, { device }, true],
      [open, {}, false],
    ] as const) {
      const client = await it.connect(options);
      expect(client.ack?.composer).toEqual({ input: true, attachments });
      expect(client.ack?.harnesses).toEqual(['claude']);
      expect(await client.submit(client.request('early'))).toMatchObject({
        outcome: 'refused',
        code: 'starting',
      });
      await it.hook('SessionStart', { source: 'startup' });
      expect(await client.submit(client.request('hello'))).toMatchObject({
        outcome: 'accepted',
        delivery: 'pty_submitted',
      });
      expect(it.bytes()).toBe(`${paste('hello')}\r`);
    }
  },
  TIMEOUT,
);

test(
  'a new hub passes an older session on as it is, and the client keeps the older path',
  async () => {
    const device = await newDevice();
    const fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: [],
      devices: [device.publicKeyRaw],
    });
    cleanups.push(fixture.stop);
    const older = await daemon(legacyCli(), [device], fixture.state);
    const channel = await connectRelay(fixture, device);
    expect(channel.hubAck?.capabilities).toContain('unified_composer');
    expect(channel.hubAck).not.toHaveProperty('composer');
    const client = await channel.open(older.session);
    expect(client.ack?.capabilities).not.toContain('unified_composer');
    expect(client.ack).not.toHaveProperty('composer');
    expect(composerPath('relay', channel.hubAck, client.ack)).toBe('legacy');

    await channel.send({
      type: 'session_list_request',
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      includeExternal: false,
    });
    const { sessionId } = older.session;
    const row = await client.until(
      () =>
        channel.messages
          .flatMap((each) => (each.type === 'session_list_response' ? each.sessions : []))
          .find((each) => each.sessionId === sessionId),
      'the row of the older session',
    );
    expect(row).toMatchObject({ sessionId, acceptsTypedChat: true });
    expect(row).not.toHaveProperty('composer');
  },
  TIMEOUT,
);

test(
  'behind a v0.9.7 hub a new session is reached on the older path, and never with a new frame',
  async () => {
    const device = await newDevice();
    const source = join(legacy, 'packages/daemon/src');
    const { HubRelay } = await import(join(source, 'remote/hub-relay.ts'));
    const { DAEMON_CAPABILITIES } = await import(join(source, 'cli/capabilities.ts'));
    const fixture = await startComposerFixture({
      mode: 'relay',
      harnesses: ['claude'],
      devices: [device.publicKeyRaw],
      hub: { relay: HubRelay, capabilities: DAEMON_CAPABILITIES } as NonNullable<
        ComposerFixtureOptions['hub']
      >,
    });
    cleanups.push(fixture.stop);
    const child = fixture.child('claude');
    const channel = await connectRelay(fixture, device);
    const client = await channel.open(child);
    // The session speaks the contract, and the hub does not.
    expect(client.ack?.capabilities).toContain('unified_composer');
    expect(channel.hubAck?.capabilities).not.toContain('unified_composer');
    expect(composerPath('relay', channel.hubAck, client.ack)).toBe('legacy');
    const id = crypto.randomUUID();
    await client.send({
      type: 'user_input',
      id,
      timestamp: new Date().toISOString(),
      sessionId: child.sessionId,
      content: 'hello',
      raw: false,
    });
    await client.until(() => child.launched.bytes().endsWith('\r'), 'the typed message');
    expect(child.launched.bytes()).toMatch(/^\x7f?hello\r$/u);
    expect(child.requests).toMatchObject({ typed: 1, composer: 0, uploads: 0 });
    expect(channel.ended).toBe(false);
    // Why the rule exists: this hub ends the channel at a type it does not know.
    await client.send(client.request('no'));
    await client.until(() => channel.ended, 'the channel to end');
    expect(child.requests.composer).toBe(0);
  },
  TIMEOUT,
);
