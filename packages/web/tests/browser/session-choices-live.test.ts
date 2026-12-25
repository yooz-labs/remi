/** Production source hub, fake Codex, and the real web app over both transports. */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { createIdentity, serializeIdentity } from '@remi/shared';
import { IdentityStore } from '../../../daemon/src/auth/identity-store';
import { RelayDeviceStore } from '../../../daemon/src/remote/relay-device-store';
import { findAvailableTcpPort } from '../../../daemon/src/session/port-utils';
import { threadStartedFrame } from '../../../daemon/tests/helpers/codex-threads';
import { FAKE_CODEX, collect, installFakeAgents, waitForRecordedArgv } from '../../../daemon/tests/helpers/fake-agent-clis';
import { FakeAppServer } from '../../../daemon/tests/helpers/fake-app-server';
import { CLI_TS, pollUntil } from '../../../daemon/tests/integration/hub-test-utils';
import { startWorker } from '../../../signaling/tests/e2e/harness';
import { startAppBrowser } from '../helpers/app-browser';
import { catalog } from '../helpers/session-choices-sheet';

const live = process.env['REMI_S3B_LIVE'] === '1' ? test : test.skip;
const threadId = '01950000-0000-7000-8000-0000000000ab';
const modelPage = {
  nextCursor: null,
  data: catalog.map((model) => ({
    id: model.id,
    displayName: model.label,
    hidden: false,
    isDefault: model.isDefault,
    defaultReasoningEffort: model.defaultEffort,
    supportedReasoningEfforts: model.efforts.map((reasoningEffort) => ({ reasoningEffort })),
  })),
};
const account = { account: null, requiresOpenaiAuth: false };

async function stop(proc: Bun.Subprocess | undefined) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  try {
    await pollUntil(() => proc.exitCode !== null || proc.signalCode !== null, 5_000, 'hub shutdown');
  } catch {
    proc.kill('SIGKILL');
  }
  await proc.exited;
}

async function chooseFolder(page: Page, work: string) {
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  const path = page.getByPlaceholder('Custom path...');
  await path.fill(work);
  await path.press('Enter');
  await page.getByLabel('Profile', { exact: true }).waitFor();
}

for (const route of ['direct', 'relay'] as const) {
  live(`${route} browser starts the requested model and effort and sees live controls`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 's3b-live-')));
    let browser: Awaited<ReturnType<typeof startAppBrowser>> | undefined;
    let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
    let fake: FakeAppServer | undefined;
    let proc: Bun.Subprocess | undefined;
    let agents: ReturnType<typeof installFakeAgents> | undefined;
    try {
      // Start the browser first. A denied headless launch leaves no daemon to clean up.
      browser = await startAppBrowser(root);
      const remiHome = join(root, 'state');
      const work = join(root, 'atlas-web');
      mkdirSync(work);
      mkdirSync(remiHome);
      agents = installFakeAgents(root, { codex: true });
      fake = FakeAppServer.start();
      const appServer = fake;
      const stdio = join(root, 'listing.ts');
      writeFileSync(stdio, `
        import { createInterface } from 'node:readline';
        const results = ${JSON.stringify({ initialize: {}, 'account/read': account, 'model/list': modelPage })};
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method } = JSON.parse(line);
          if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: results[method] ?? {} }) + '\\n');
        }
      `);
      writeFileSync(join(root, 'fake-bin', 'codex'), FAKE_CODEX.replace(
        '#!/bin/sh\n', '#!/bin/sh\nif [ "$1" = app-server ]; then exec bun "$S3B_STDIO"; fi\n',
      ), { mode: 0o755 });
      const identity = await createIdentity();
      const trust = new IdentityStore(remiHome);
      await trust.generate();
      await trust.addAuthorizedKey(identity.publicKey, 'Browser fixture');
      if (route === 'relay') {
        await new RelayDeviceStore(remiHome, trust).add(identity.publicKey, 'Browser fixture');
        worker = await startWorker();
      }
      const port = await findAvailableTcpPort(18790, 100, new Set(), '127.0.0.1');
      if (port === null) throw Error('No available fixture hub port');
      writeFileSync(join(remiHome, 'config.toml'), `[daemon]\nbase_port = ${port}\n`);
      const log = { text: '' };
      const hub = Bun.spawn([
        process.execPath, '--no-env-file', CLI_TS, 'serve', '--port', String(port),
        '--auth', '--no-mdns', '--no-telegram',
        ...(worker ? ['--relay', '--signaling-url', worker.wsUrl] : ['--no-relay']),
      ], {
        cwd: work,
        env: { ...agents.env, HOME: root, TMPDIR: tmpdir(), REMI_HOME: remiHome,
          CODEX_HOME: appServer.codexHome, S3B_STDIO: stdio },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      proc = hub;
      collect(hub.stdout, log);
      collect(hub.stderr, log);
      await pollUntil(() => {
        if (hub.exitCode !== null) throw Error(log.text);
        return worker ? log.text.includes('Relay control admitted') : log.text.includes('WebSocket adapter listening');
      }, 10_000, 'source hub readiness');

      const view = await browser.page({ width: 1280, height: 844 });
      const { page } = view;
      try {
        const url = `ws://127.0.0.1:${port}/ws`;
        const machine = await trust.unlock();
        const pin = worker && {
          relayUrl: worker.wsUrl,
          machinePublicKey: Buffer.from(machine.publicKeyRaw, 'base64').toString('base64url'),
        };
        await page.addInitScript(({ key, url, pin }) => {
          localStorage.setItem('remi-identity', key);
          localStorage.setItem('remi-connections', JSON.stringify(pin ? [] : [url]));
          if (pin) localStorage.setItem('remi-relay-machines-v2', JSON.stringify([pin]));
        }, { key: serializeIdentity(identity), url, pin });
        let legacy = route === 'direct';
        let refuse = route === 'direct';
        const legacyFrames: string[] = [];
        if (route === 'direct') {
          await page.routeWebSocket(url, (client) => {
            const hub = client.connectToServer();
            hub.onMessage((raw) => {
              const message = JSON.parse(String(raw));
              if (legacy && message.type === 'hello_ack') {
                message.capabilities = message.capabilities.filter((capability: string) => capability !== 'session_controls');
                client.send(JSON.stringify(message));
              } else client.send(raw);
            });
            client.onMessage((raw) => {
              const message = JSON.parse(String(raw));
              if (legacy) legacyFrames.push(message.type);
              // Deliver a stale selection to the real hub once, on the original request id.
              if (refuse && message.type === 'create_session_request') {
                refuse = false;
                hub.send(JSON.stringify({ ...message, model: 'retired-model' }));
              } else hub.send(raw);
            });
          });
        }
        await page.goto(browser.origin);
        await chooseFolder(page, work);
        if (legacy) {
          expect(await page.getByRole('group', { name: 'Model', exact: true }).count()).toBe(0);
          expect(legacyFrames).toContain('session_profiles_request');
          expect(legacyFrames).not.toContain('session_choices_request');
          legacy = false;
          await page.reload();
          await chooseFolder(page, work);
        }
        const model = page.getByRole('radio', { name: 'GPT-6 Luna', exact: true });
        await model.check();
        const high = page.getByRole('radio', { name: 'High', exact: true });
        await high.check();
        const start = page.getByRole('button', { name: 'Start', exact: true }).last();
        await start.click();
        if (route === 'direct') {
          await page.getByText('That model is no longer offered. Pick another one.').waitFor();
          expect(await page.getByPlaceholder('Custom path...').inputValue()).toBe(work);
          expect(await page.getByLabel('Profile', { exact: true }).inputValue()).toBe('default');
          await model.check();
          await high.check();
          await start.click();
        }
        const argv = await waitForRecordedArgv(agents.codexDir);
        expect(argv.flatMap((value, index) => value === '--model' ? [argv[index + 1]] : [])).toEqual(['luna']);

        let effort = 'medium';
        const updates: unknown[] = [];
        appServer.onRequest('thread/read', () => ({
          thread: { id: threadId, status: { type: 'idle' }, model: 'luna', reasoningEffort: effort },
        }));
        appServer.onRequest('thread/settings/update', (params) => {
          updates.push(params);
          effort = 'high';
          return {};
        });
        await appServer.waitFor(() => appServer.clientIds().length > 0, 'Codex child app-server connection');
        appServer.createRollout(threadId);
        appServer.emit(threadStartedFrame('tui', {
          id: threadId, cwd: work, createdAtSec: Math.floor(Date.now() / 1000),
        }), { broadcast: true });
        await appServer.waitFor(() => updates.length > 0, 'requested effort applied to the thread');
        expect(updates).toEqual([{ threadId, effort: 'high' }]);
        await page.getByText('atlas-web', { exact: true }).first().click();
        await page.getByText('luna · High', { exact: true }).waitFor();
        appServer.emit({
          method: 'thread/settings/updated',
          params: { threadId, threadSettings: { model: 'sol', effort: 'low' } },
        }, { broadcast: true });
        await page.getByText('sol · Low', { exact: true }).waitFor();
        expect(browser.errors).toEqual([]);
      } finally {
        await view.close();
      }
    } finally {
      try {
        if (agents) writeFileSync(join(agents.codexDir, 'release'), '');
        await Promise.all([browser?.close(), stop(proc)]);
      } finally {
        try {
          await Promise.all([fake?.stop(), worker?.stop()]);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }, 90_000);
}
