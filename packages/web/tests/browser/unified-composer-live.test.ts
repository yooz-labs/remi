/**
 * The message box against the real command-line programs (ADR 0053). CP1-UNIFIED runs it, and nothing
 * else does: it spends up to three turns of each installed harness's account.
 *
 *   REMI_LIVE_COMPOSER=1 bun test packages/web/tests/browser/unified-composer-live.test.ts
 *
 * It starts its own hub from source, with its state, its key and the sessions' folders in one new
 * folder under `$TMPDIR`, on the first free port from 18790, and stops all of it.
 *
 * WHAT IT REACHES: the hub and the agents get the real home folder, unlike in every other test
 * (#1998), because the agents need the sign-in in it. They can read and write the real `~/.claude`,
 * `~/.codex` and `~/.gemini`, and leave their transcripts there. `REMI_HOME` keeps only Remi's own state
 * out of `~/.remi`. Nothing of this runs without `REMI_LIVE_COMPOSER=1`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import {
  type HarnessId,
  type RemiIdentity,
  createCreateSessionRequest,
  createIdentity,
  createKillSessionRequest,
  createUserInput,
  unlockIdentity,
} from '@remi/shared';
import { IdentityStore } from '../../../daemon/src/auth/identity-store.ts';
import { type ComposerClient, connectDirect } from '../../../daemon/tests/helpers/composer-client.ts';
import type { ComposerChild } from '../../../daemon/tests/helpers/composer-fixture.ts';
import { readAccountHome } from '../../../daemon/tests/helpers/test-process.ts';
import { type AppBrowser, messageBox, startAppBrowser } from '../helpers/app-browser';

const enabled = process.env['REMI_LIVE_COMPOSER'] === '1';
const FIRST_PORT = 18_790;
const TURN = 180_000;

/**
 * What each program does with a text during its turn, and the kind of image it gets. U0 measured only
 * PNG, so Codex gets the JPEG. The app itself knows none of this.
 */
const EXPECTED: ReadonlyArray<{
  readonly harness: HarnessId;
  readonly during: string;
  readonly image: 'image/png' | 'image/jpeg' | null;
}> = [
  { harness: 'claude', during: 'Typed into Claude', image: 'image/png' },
  { harness: 'codex', during: 'Added to the current turn', image: 'image/jpeg' },
  { harness: 'agy', during: 'The agent is working. Your message was not sent.', image: null },
];
const installed = (command: string) => Bun.which(command) !== null;

let root: string;
let state: string;
let identity: RemiIdentity;
let hub: ReturnType<typeof Bun.spawn> | undefined;
let hubPort: number;
let control: ComposerClient | undefined;
let browser: AppBrowser;
const sessions: string[] = [];

/** A port and the ones after it that the hub gives to its sessions. */
async function freePort(from: number): Promise<number> {
  const free = (port: number) =>
    new Promise<boolean>((done) => {
      const server = createServer();
      server.once('error', () => done(false));
      server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
    });
  for (let port = from; port < from + 1000; port++) if (await free(port)) return port;
  throw new Error('No free port');
}

/** The environment of this process without its own Remi, and without an agent that runs the test. */
function cleanEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !/^(REMI_|CLAUDECODE$|CLAUDE_CODE_|CODEX_|AGY_)/.test(entry[0]),
    ),
  );
}

const livePids = () => {
  try {
    return readdirSync(join(state, 'live-sessions'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(state, 'live-sessions', name), 'utf8')).pid);
  } catch {
    return [];
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(find: () => T | undefined | false, what: string, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

beforeAll(async () => {
  if (!enabled) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'remi-live-composer-')));
  state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  identity = await createIdentity();
  const trust = new IdentityStore(state);
  await trust.generate();
  await trust.addAuthorizedKey(identity.publicKey, 'live composer test');
  hubPort = await freePort(FIRST_PORT);
  // Its sessions take the ports after its own, far from the owner's hub.
  writeFileSync(join(state, 'config.toml'), `[daemon]\nbase_port = ${hubPort}\n`);
  const entry = resolve(import.meta.dir, '../../../daemon/src/entry.ts');
  hub = Bun.spawn(
    [
      ...[process.execPath, '--no-env-file', entry, 'serve', '--port', String(hubPort)],
      ...['--auth', '--no-relay', '--no-mdns', '--no-telegram'],
    ],
    {
      cwd: root,
      env: { ...cleanEnvironment(), HOME: readAccountHome(), REMI_HOME: state },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    },
  );
  const status = () => {
    try {
      return JSON.parse(readFileSync(join(state, 'daemon-status.json'), 'utf8')).wsPort as number;
    } catch {
      return undefined;
    }
  };
  // The hub takes the next port when this one was taken meanwhile.
  hubPort = await until(status, 'the hub', 20_000);
  const device = await unlockIdentity(identity);
  // The hub hosts no session, so it names none in its ack.
  control = await connectDirect({ ca: undefined }, sessionAt(hubPort), { device, silent: true });
  await control.until(
    () => control?.received.some(({ type }) => type === 'hello_ack'),
    'the ack of the hub',
    20_000,
  );
  browser = await startAppBrowser(join(root));
}, 90_000);

afterAll(async () => {
  if (!enabled) return;
  const pids: number[] = livePids();
  for (const id of sessions) await control?.send(createKillSessionRequest(id as never));
  const gone = () => pids.every((pid) => !alive(pid));
  await until(gone, 'the sessions to stop', 20_000).catch(() => {
    // Only processes that this test's own state names.
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGTERM');
  });
  await browser?.close();
  control?.close();
  if (hub && hub.exitCode === null) hub.kill('SIGTERM');
  await hub?.exited;
  await until(gone, 'the sessions to exit', 20_000);
  rmSync(root, { recursive: true, force: true });
}, 90_000);

const sessionAt = (port: number, sessionId = '') =>
  ({
    sessionId,
    port,
    binding: () => ({ harness: 'claude', harnessSessionId: null }),
  }) as unknown as ComposerChild;

/** One session in a new, empty Git folder. */
async function startSession(harness: HarnessId): Promise<{ sessionId: string; port: number }> {
  const directory = join(root, `work-${harness}`);
  mkdirSync(directory);
  execFileSync('git', ['init', '--quiet'], { cwd: directory });
  const create = createCreateSessionRequest(directory, { harness });
  await control?.send(create);
  const answer = await control?.reply(create.id, `${harness} to start`, 60_000);
  if (answer?.type !== 'create_session_response' || !answer.success || !answer.port || !answer.sessionId)
    throw new Error(`${harness} did not start: ${JSON.stringify(answer)}`);
  sessions.push(answer.sessionId);
  await trustFolder(answer.sessionId, answer.port, `work-${harness}`);
  return { sessionId: answer.sessionId, port: answer.port };
}

/** The marked answer of the last list on the screen. */
const marked = (screen: string) =>
  [...screen.matchAll(/^\s*[❯›>]\s+(?:\d\.\s*)?(\S.*)$/gmu)].at(-1)?.[1] ?? '';

/**
 * Answer the program's question about the new folder with yes, and leave an offered update out, as a
 * person would in the terminal. The test reads the screen for that. Remi never does. What is marked at
 * first differs between programs and versions: "No, exit" in Claude Code 2.1.358, "Update now" in
 * Codex. So Enter goes only to a marked yes, and only about the test's own folder. Any other question
 * is left alone, and the test fails.
 */
async function trustFolder(sessionId: string, port: number, folder: string): Promise<void> {
  const client = await connectDirect({ ca: undefined }, sessionAt(port, sessionId), {
    device: await unlockIdentity(identity),
  });
  let from = 0;
  const screen = () =>
    client.received
      .slice(from)
      .map((each) => (each.type === 'raw_pty_output' ? Buffer.from(each.data, 'base64') : ''))
      .join('')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal sequences
      .replace(/\x1b\[[0-9;]*H|\x1b\[\d*[BE]|\r/g, '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal sequences
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, ' ');
  const press = (key: string) => client.send(createUserInput(sessionId as never, key, true));
  try {
    const start = Date.now();
    let quiet = start;
    let keys = 0;
    while (Date.now() - quiet < 12_000) {
      await Bun.sleep(750);
      // One look decides, and the key follows at once.
      const now = screen();
      const update = /\bUpdate now\b/i.test(now);
      // The terminal may break the path anywhere.
      const ours = /\btrust\b/i.test(now) && now.replace(/\s/g, '').includes(`/${folder}`);
      if (!update && !ours) continue;
      if (++keys > 8 || Date.now() - start > 60_000)
        throw new Error(`The questions of the program do not end: ${now.slice(-600)}`);
      quiet = Date.now();
      const yes = !update && /^(Yes|Trust)\b/i.test(marked(now));
      // After an answer only what comes next counts. After a move the question still stands.
      if (update || yes) from = client.received.length;
      await press(update ? '\x1b' : yes ? '\r' : '\x1b[B');
    }
  } finally {
    client.close();
    await until(() => client.closed, 'the socket to close', 5_000);
  }
}

/** A solid color, drawn by the browser itself. */
async function solid(page: Page, type: string): Promise<Buffer> {
  const url = await page.evaluate((type) => {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, 256, 256);
    return canvas.toDataURL(type, 0.95);
  }, type);
  expect(url).toStartWith(`data:${type};base64,`);
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

describe.if(enabled)('the installed programs', () => {
  test('at least one is there', () => {
    expect(EXPECTED.some(({ harness }) => installed(harness))).toBe(true);
  });

  for (const { harness, during, image } of EXPECTED)
    test.if(installed(harness))(
      harness,
      async () => {
        const { port } = await startSession(harness);
        const app = await browser.open({ identity, port, viewport: { width: 1440, height: 900 } });
        const { page } = app;
        const box = messageBox(page);
        const said = (text: string) => page.getByText(text, { exact: true }).last();
        const answered = (text: RegExp) =>
          page.getByText(text).first().waitFor({ timeout: TURN });
        try {
          await page.getByText(`work-${harness}`, { exact: true }).first().click();
          const enabledBox = box.text.and(page.locator(':enabled'));
          await enabledBox.waitFor({ timeout: 60_000 });

          // At idle. A program that still starts refuses, and the text stays for another try.
          // The answers are not in the questions, so that only the program can have written them.
          const first =
            'Count from 1 to 60, one number per line. Then write FIRST, a dash and the sum of 3 and 4.';
          const accepted = page.getByText(/^(Accepted by|Typed into) /).first();
          const refused = page.getByRole('alert').filter({ hasText: 'was not sent.' });
          await box.text.fill(first);
          for (let tries = 0; (await accepted.count()) === 0; tries++) {
            if (tries === 20) throw new Error(`Refused: ${await refused.first().innerText()}`);
            if (tries > 0) await page.waitForTimeout(3_000);
            expect(await box.text.inputValue()).toBe(first);
            await box.send.click();
            await accepted.or(refused).first().waitFor({ timeout: 30_000 });
          }
          expect(await box.text.inputValue()).toBe('');

          // During the turn.
          await page.waitForTimeout(2_000);
          const second = 'After that, also write SECOND, a dash and the sum of 4 and 4.';
          await box.write(second);
          await said(during).waitFor({ timeout: 30_000 });
          if (await refused.count()) {
            expect(await box.text.inputValue()).toBe(second);
            await box.text.fill('');
          } else {
            expect(await box.text.inputValue()).toBe('');
            await answered(/SECOND\s*[-\u2013\u2014]\s*8/);
          }
          await answered(/FIRST\s*[-\u2013\u2014]\s*7/);

          const picker = page.getByRole('button', { name: 'Add image' });
          expect(await picker.count()).toBe(image ? 1 : 0);
          if (!image) return;
          await box.addImage(`solid.${image === 'image/png' ? 'png' : 'jpg'}`, await solid(page, image));
          await box.write('Which one color fills this image? Answer with that word only.');
          await said('1 image').waitFor();
          await answered(/^\s*red\.?\s*$/i);
        } finally {
          await app.close();
        }
      },
      3 * TURN + 120_000,
    );
});
